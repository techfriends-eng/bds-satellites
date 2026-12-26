import assert from "node:assert/strict";
import { test } from "node:test";
import { BudgetExceeded } from "./llm/client.ts";
import { parseSiteConfig } from "./config/site.ts";
import {
  errorOf,
  acceptLive,
  syncLive,
  sweepExhausted,
  trashRejected,
  returnPost,
  dropExhausted,
  draftRoom,
  exitCode,
  queueLength,
  imageModels,
  RUN_STEPS,
  runSteps,
  tickSteps,
  offerSteps,
  OFFER_STEPS,
  type Step,
} from "./pipeline.ts";
import { StandBusy } from "./remote/remote.ts";
import { openState } from "./store/db.ts";

async function play(failAt: Step, err: Error): Promise<{ done: Step[]; error: string | null }> {
  const done: Step[] = [];
  const log = console.error;
  console.error = () => {};
  const error = await runSteps(
    RUN_STEPS,
    async (step) => {
      done.push(step);
      if (step === failAt) throw err;
    },
    "run",
  );
  console.error = log;
  process.exitCode = 0;
  return { done, error };
}

test("прогон начинает с visuals: ждущие обложки платят раньше новых статей", () => {
  assert.equal(RUN_STEPS[0], "visuals");
  assert.equal(RUN_STEPS.at(-1), "publish");
});

test("потолок: платные шаги стоят, схемы и публикация идут", async () => {
  const { done, error } = await play("gates", new BudgetExceeded("потолок"));
  assert.deepEqual(done, [
    "visuals",
    "collect",
    "select",
    "draft",
    "stand",
    "align",
    "gates",
    "visuals",
    "publish",
  ]);
  assert.equal(error, "потолок");
});

test("другая ошибка останавливает прогон", async () => {
  const { done, error } = await play("gates", new Error("сбой"));
  assert.equal(done.at(-1), "gates");
  assert.equal(error, "сбой");
});

test("код выхода: ошибка этапа и незаписанный журнал — 1, чистый такт и потолок — 0", async () => {
  const clean = { fatal: false, stageErrors: 0, journaled: true };
  assert.equal(exitCode(clean), 0);
  // такт kafka 11.12 23:00 UTC: «visuals 755: схема 1: на хосте стенда 0.1.74, в запросе 0.1.76»
  assert.equal(exitCode({ ...clean, stageErrors: 1 }), 1);
  // первые такты spark/python на auto08: журнал отвергнут pg_hba
  assert.equal(exitCode({ ...clean, journaled: false }), 1);
  assert.equal(exitCode({ ...clean, fatal: true }), 1);

  // потолок бюджета не сбой: runSteps не ставит process.exitCode
  const log = console.error;
  console.error = () => {};
  const ceiling = await runSteps(
    RUN_STEPS,
    async (s) => {
      if (s === "gates") throw new BudgetExceeded("потолок");
    },
    "run",
  );
  const ceilingFatal = ceiling !== null && process.exitCode === 1;
  const broken = await runSteps(
    RUN_STEPS,
    async (s) => {
      if (s === "gates") throw new Error("сбой");
    },
    "run",
  );
  const brokenFatal = broken !== null && process.exitCode === 1;
  console.error = log;
  process.exitCode = 0;
  assert.equal(exitCode({ ...clean, fatal: ceilingFatal }), 0);
  assert.equal(exitCode({ ...clean, fatal: brokenFatal }), 1);
});

test("превью: откат — вторая модель пары, без повтора основной", () => {
  assert.deepEqual(imageModels(["google/gemini-2.5-flash-image"]), [
    "google/gemini-2.5-flash-image",
    "google/gemini-3-pro-image-preview",
  ]);
  assert.deepEqual(imageModels(["google/gemini-3-pro-image-preview"]), [
    "google/gemini-3-pro-image-preview",
    "google/gemini-2.5-flash-image",
  ]);
  // Список в конфиге — как есть, без пары; префикс openrouter: снимается
  assert.deepEqual(imageModels(["openrouter:a/img", "b/img"]), ["a/img", "b/img"]);
});

test("tickSteps: новые темы только первым тактом недели", () => {
  assert.deepEqual(tickSteps(true), RUN_STEPS);
  const t = tickSteps(false);
  assert.ok(!t.includes("collect") && !t.includes("select"));
  assert.deepEqual(t, [
    "visuals",
    "draft",
    "stand",
    "align",
    "gates",
    "revise",
    "visuals",
    "publish",
  ]);
});

test("потолок правок выбран, проверки не пройдены: тема снята, взята одна замена (ADR 0004)", async () => {
  const cfg = parseSiteConfig(`
site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
sources:
  - {id: aiven, kind: blog, url: "https://aiven/rss"}
select: {keywords: [kafka], perRun: 2}
gates: {maxRevisionsTotal: 2}
`);
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status,
     score_relevance, score_depth) VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?, 9, 9)`,
  );
  for (const [i, st] of ["gate_failed", "run_failed", "new", "new", "new"].entries())
    ins.run(`h${i}`, `https://x/${i}`, st);
  const revise = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', ?)",
  );
  const ctx = { db, cfg, ids: undefined, journal: { stats: {} as Record<string, unknown> } };
  const status = (id: number) =>
    (db.prepare("SELECT status FROM candidates WHERE id = ?").get(id) as { status: string }).status;

  revise.run(1);
  await dropExhausted(ctx, 1, null); // одна правка из двух: ещё не снята
  assert.equal(status(1), "gate_failed");
  revise.run(1);
  revise.run(2);
  revise.run(2);
  await dropExhausted(ctx, 2, null); // стенд не прошёл — не провал текста
  assert.equal(status(2), "run_failed");
  await dropExhausted(ctx, 1, null);
  assert.equal(status(1), "rejected");
  const dropped = ctx.journal.stats.dropped as { id: number; replacement: number[] }[];
  assert.equal(dropped.length, 1);
  assert.equal(dropped[0].replacement.length, 1);
  assert.equal(status(dropped[0].replacement[0]), "picked");
});

test("очередь на подписку: draft берёт новые темы, только пока очередь меньше queueMax", () => {
  const yaml = (q: string) => `
site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
select: {keywords: [kafka]}
gates: {maxRevisionsTotal: 2}
llm: {models: {review: [claude-cli:sonnet]}${q}}
`;
  const cfg = parseSiteConfig(yaml(", queueMax: 4"));
  assert.equal(parseSiteConfig(yaml("")).llm.queueMax, 0);
  assert.throws(() => parseSiteConfig(yaml(", queueMax: -1")), /llm.queueMax/);
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?)`,
  );
  const dr = db.prepare("INSERT INTO drafts (candidate_id, dir, created) VALUES (?, 'd', 'x')");
  const statuses = ["drafted", "ran", "gate_failed", "gate_failed", "ready", "picked"];
  for (const [i, st] of statuses.entries()) {
    ins.run(`h${i}`, `https://x/${i}`, st);
    if (st !== "picked") dr.run(i + 1);
  }
  const revise = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', ?)",
  );
  revise.run(4);
  revise.run(4); // правки темы 4 кончились: в очереди не числится
  assert.equal(queueLength(db, cfg), 3);
  assert.equal(draftRoom(db, cfg), 1);
  revise.run(3);
  ins.run("h9", "https://x/9", "run_failed");
  dr.run(7);
  assert.equal(draftRoom(db, cfg), 0, "очередь полна: новых черновиков нет");
  assert.equal(draftRoom(db, cfg, [6]), Infinity, "команда автора по id — вне очереди");
  assert.equal(draftRoom(db, parseSiteConfig(yaml(""))), Infinity, "без queueMax — без предела");
});

test("вышедший пост — тема принята: published, конвейер её не берёт; adopt без вышедшей версии идёт дальше", () => {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?)`,
  );
  const dr = db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created, wp_post_id, wp_status) VALUES (?, 'd', 'x', ?, ?)",
  );
  const rows: [string, number | null, string | null][] = [
    ["gate_failed", 724, "publish"], // kafka 724: вышел, проверки не прошёл — всё равно принят
    ["ready", 9300, "publish"],
    ["ready", 9301, "future"],
    ["picked", null, null],
    ["drafted", 9185, null], // adopt: пост привязан, новая версия ещё не опубликована
    ["rejected", 9209, "publish"],
  ];
  for (const [i, [st, post, wp]] of rows.entries()) {
    ins.run(`h${i}`, `https://x/${i}`, st);
    if (st !== "picked") dr.run(i + 1, post, wp);
  }
  assert.deepEqual(acceptLive(db), [1, 2]);
  assert.deepEqual(acceptLive(db), []);
  const st = db.prepare("SELECT status FROM candidates ORDER BY id").all() as { status: string }[];
  assert.deepEqual(
    st.map((r) => r.status),
    ["published", "published", "ready", "picked", "drafted", "rejected"],
  );
});

test("статус поста берётся с сайта: вышедший по расписанию, руками или из adopt — тема принята", async () => {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?)`,
  );
  const dr = db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created, wp_post_id, wp_status) VALUES (?, 'd', 'x', ?, ?)",
  );
  const rows: [string, number, string | null][] = [
    ["gate_failed", 9185, null], // adopt, пост на сайте
    ["ready", 9240, "future"], // вышел по расписанию
    ["gate_failed", 9270, "draft"], // черновик, не вышел
    ["gate_failed", 9999, "draft"], // WP ответил ошибкой
  ];
  for (const [i, [st, post, wp]] of rows.entries()) {
    ins.run(`h${i}`, `https://x/${i}`, st);
    dr.run(i + 1, post, wp);
  }
  const asked: number[] = [];
  const log = console.error;
  console.error = () => {};
  const got = await syncLive(db, async (id) => {
    asked.push(id);
    if (id === 9999) throw new Error("500");
    return { status: id === 9270 ? "draft" : "publish", link: `https://k/${id}` };
  });
  console.error = log;
  assert.deepEqual(asked, [9185, 9240, 9270, 9999]);
  assert.deepEqual(got, [1, 2]);
  const st = db.prepare("SELECT status FROM candidates ORDER BY id").all() as { status: string }[];
  assert.deepEqual(
    st.map((r) => r.status),
    ["published", "published", "gate_failed", "gate_failed"],
  );
});

test("такт снимает все темы с выбранным потолком, не только правленые в этом такте", async () => {
  const cfg = parseSiteConfig(`
site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
sources:
  - {id: aiven, kind: blog, url: "https://aiven/rss"}
select: {keywords: [kafka], perRun: 2}
gates: {maxRevisionsTotal: 2}
`);
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status,
     score_relevance, score_depth) VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?, 9, 9)`,
  );
  for (const [i, st] of ["gate_failed", "gate_failed", "new"].entries())
    ins.run(`h${i}`, `https://x/${i}`, st);
  db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created) VALUES (1, 'a', 'x'), (2, 'b', 'x')",
  ).run();
  const revise = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', ?)",
  );
  for (const id of [1, 1, 1, 2]) revise.run(id); // 1 — сверх потолка (ручной rework), 2 — ещё нет
  const journal = { stats: {} as Record<string, unknown> };
  await sweepExhausted({ db, cfg, ids: [], journal }, null);
  const st = db.prepare("SELECT status FROM candidates ORDER BY id").all() as { status: string }[];
  assert.deepEqual(
    st.map((r) => r.status),
    ["rejected", "gate_failed", "picked"],
  );
});

test("снятая тема: невышедший пост в корзину WP, вышедший принят, удалённый отмечен", async () => {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', ?)`,
  );
  const dr = db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created, wp_post_id, wp_status) VALUES (?, 'd', 'x', ?, ?)",
  );
  const rows: [string, number | null, string | null][] = [
    ["rejected", 1, "draft"], // в корзину
    ["rejected", 2, "future"], // в корзину: расписание с ошибками
    ["rejected", 3, "future"], // вышел, пока висел: принят
    ["rejected", 4, "draft"], // удалён вручную
    ["rejected", 5, "deleted"], // уже отмечен: не спрашиваем
    ["rejected", null, null], // поста нет
    ["gate_failed", 7, "draft"], // тема в работе: не трогаем
  ];
  for (const [i, [st, post, wp]] of rows.entries()) {
    ins.run(`h${i}`, `https://x/${i}`, st);
    dr.run(i + 1, post, wp);
  }
  const trashed: number[] = [];
  const got = await trashRejected(db, {
    status: async (id) => {
      if (id === 4) {
        const { WpError } = await import("@techfriends-eng/toolkit/wp");
        throw new WpError("GET", 404, '{"code":"rest_post_invalid_id"}');
      }
      return { status: id === 3 ? "publish" : "draft", link: `https://k/${id}` };
    },
    trash: async (id) => {
      trashed.push(id);
    },
    unschedule: async () => {},
  });
  assert.deepEqual(trashed, [1, 2]);
  assert.deepEqual(got, { trashed: [1, 2], denied: [] });
  const wp = db
    .prepare(
      "SELECT c.status, d.wp_status FROM candidates c JOIN drafts d ON d.candidate_id = c.id ORDER BY c.id",
    )
    .all() as { status: string; wp_status: string | null }[];
  assert.deepEqual(
    wp.map((r) => `${r.status}/${r.wp_status}`),
    [
      "rejected/trash",
      "rejected/trash",
      "published/publish",
      "rejected/deleted",
      "rejected/deleted",
      "rejected/null",
      "gate_failed/draft",
    ],
  );
});

test("корзину не дала роль WP: пост из расписания снят в черновик, брак не выходит", async () => {
  const db = openState(":memory:");
  db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES ('h', 'https://x', 'aiven', 'blog', 't', '', null, 'x', 'rejected')`,
  ).run();
  db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created, wp_post_id, wp_status) VALUES (1, 'd', 'x', 9267, 'future')",
  ).run();
  const { WpError } = await import("@techfriends-eng/toolkit/wp");
  const unscheduled: number[] = [];
  const got = await trashRejected(db, {
    status: async () => ({ status: "future", link: "l" }),
    trash: async () => {
      throw new WpError("DELETE", 403, '{"code":"rest_cannot_delete"}');
    },
    unschedule: async (id) => {
      unscheduled.push(id);
    },
  });
  assert.deepEqual(got, { trashed: [], denied: [1] });
  assert.deepEqual(unscheduled, [9267]);
  const row = db.prepare("SELECT wp_status FROM drafts").get() as { wp_status: string };
  assert.equal(row.wp_status, "draft");
});

test("offerSteps: режим offers — только сбор и отбор, каждым тактом", () => {
  assert.deepEqual(offerSteps("tick"), OFFER_STEPS);
  assert.deepEqual(offerSteps("run"), ["collect", "select"]);
  assert.deepEqual(offerSteps("select"), ["select"]);
  for (const c of ["draft", "publish", "rework", "visuals"]) assert.equal(offerSteps(c), null);
});

test("rework --force: пост удалён или в корзине — отвязан, возвращён автором — остаётся", async () => {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status)
     VALUES (?, ?, 'aiven', 'blog', 't', '', null, 'x', 'rejected')`,
  );
  const dr = db.prepare(
    "INSERT INTO drafts (candidate_id, dir, created, wp_post_id, wp_url, wp_status) VALUES (?, 'd', 'x', ?, 'u', ?)",
  );
  const c1 = Number(ins.run("h1", "u1").lastInsertRowid);
  const c2 = Number(ins.run("h2", "u2").lastInsertRowid);
  const d1 = Number(dr.run(c1, 9225, "deleted").lastInsertRowid);
  const d2 = Number(dr.run(c2, 9226, "trash").lastInsertRowid);
  const at = (status: string) => async () => ({ status, link: "new" });
  const draft = (id: number) =>
    db.prepare("SELECT * FROM drafts WHERE id = ?").get(id) as Parameters<typeof returnPost>[1];
  const row = (id: number) => ({
    ...(db
      .prepare("SELECT wp_post_id, wp_url, wp_status FROM drafts WHERE id = ?")
      .get(id) as object),
  });
  const none = { wp_post_id: null, wp_url: null, wp_status: null };
  assert.equal(
    await returnPost(db, draft(d1), async () => assert.fail("спрашивать нечего")),
    "forgotten",
  );
  assert.deepEqual(row(d1), none);
  // Автор достал пост из корзины: тема его сохраняет, а сорвись переделка, пост не удаляется снова.
  assert.equal(await returnPost(db, draft(d2), at("draft")), "kept");
  const trashed: number[] = [];
  await trashRejected(db, {
    status: at("draft"),
    trash: async (id) => void trashed.push(id),
    unschedule: async () => {},
  });
  assert.deepEqual(trashed, []);
  assert.deepEqual(row(d2), { wp_post_id: 9226, wp_url: "u", wp_status: "trash" });
  // Автор сам отправил в корзину пост из расписания: в базе об этом ничего нет.
  db.prepare("UPDATE drafts SET wp_status = 'future' WHERE id = ?").run(d2);
  assert.equal(await returnPost(db, draft(d2), at("trash")), "forgotten");
  assert.deepEqual(row(d2), none);
  const d3 = Number(
    dr.run(Number(ins.run("h3", "u3").lastInsertRowid), 9227, "trash").lastInsertRowid,
  );
  assert.equal(await returnPost(db, draft(d3), at("publish")), "live");
});

test("занятый стенд не ошибка: тема ждёт в stand_waiting, такт выходит с 0", () => {
  const journal = { stats: {} as Record<string, unknown> };
  errorOf({ journal }, "stand", 7, new StandBusy("хост стенда: стенд занят"));
  assert.deepEqual(Object.entries(journal.stats), [
    ["stand_waiting", ["stand 7: хост стенда: стенд занят"]],
  ]);
  errorOf({ journal }, "stand", 8, new Error("упал"));
  assert.deepEqual(journal.stats.errors, ["stand 8: упал"]);
});
