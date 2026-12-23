import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WpError, type WpClient } from "@techfriends-eng/toolkit/wp";
import { parseSiteConfig } from "../config/site.ts";
import { articleRow, createJournal, UPSERT } from "../journal/journal.ts";
import { openState } from "../store/db.ts";
import { fingerprint, pendingMark, textPrint, type PostSnapshot } from "./seen.ts";
import { writeSeen } from "./relink.ts";
import {
  gateNote,
  markedDraft,
  postGone,
  postSnapshot,
  rememberOld,
  publishDraft,
  seoOf,
  trashPost,
  unschedulePost,
  yoastMeta,
} from "./wp.ts";

/** Пост в памяти: что записали, то и прочли. Поля можно поменять «руками автора». */
function memoryPost() {
  const post: PostSnapshot = {
    status: "draft",
    title: "",
    content: "",
    featuredMedia: 0,
    tags: [],
    seo: [],
  };
  return { post, snapshot: async () => ({ ...post }) };
}
/** Запись без сверки правок: тест о другом, пост всегда такой, каким его оставил конвейер. */
const untouched = {
  overwrite: true,
  snapshot: memoryPost().snapshot,
  findLost: async () => null,
};

const cfg = parseSiteConfig(
  "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\npublish: {categories: [127]}\n",
);

test("комментарий о провале: проверки и high-замечания, без «--» внутри комментария", () => {
  const note = gateNote({
    ok: false,
    checks: { lint: { ok: false, detail: "Тег code" }, links: { ok: true, detail: "" } },
    review: [
      { severity: "high", quote: "q", problem: "текст -- против вывода" },
      { severity: "low", quote: "q", problem: "мелочь" },
    ],
  });
  assert.equal(
    note,
    "<!-- sat: проверки не пройдены, статья не для публикации как есть\n- lint: Тег code\n- текст — против вывода\n-->\n",
  );
  assert.equal(gateNote({ ok: true, checks: {}, review: [] }), "");
});

test("провал стиля: ни картинок, ни нового поста, ни обновления старого", async () => {
  const { db } = setup();
  const touched: string[] = [];
  const wp = new Proxy(
    {},
    {
      get: (_t, name) => () => {
        touched.push(String(name));
        throw new Error("WP трогать нельзя");
      },
    },
  ) as unknown as WpClient;
  db.prepare("UPDATE drafts SET wp_post_id = 9197 WHERE id = 1").run();
  const draft = db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
  const res = await publishDraft(
    {
      db,
      cfg,
      wp,
      creds: { username: "u", appPassword: "p" },
      styleFailures: () => ["Длинное тире: 2 шт"],
      ...untouched,
    },
    draft,
    "s1",
  );
  assert.deepEqual(res, { blocked: ["Длинное тире: 2 шт"] });
  assert.deepEqual(touched, []);
});

function setup() {
  const dir = join(mkdtempSync(join(tmpdir(), "pub-")), "s1");
  mkdirSync(join(dir, ".work"), { recursive: true });
  writeFileSync(
    join(dir, "s1.html"),
    '<p>Лид <a href="https://bigdataschool.ru/courses/x/">курс</a></p>\n<img class="aligncenter size-full" src="TODO_IMAGE/s1_scheme1.jpg" alt="схема" />\n',
  );
  writeFileSync(
    join(dir, "s1_meta.md"),
    "- **Заголовок статьи:** Кворум KRaft\n\n### Превью-картинка\n\n- **Имя файла:** `s1_preview.jpg`\n- **ALT:** превью\n\n    prompt\n\n### Схема 1. С\n\n- **Имя файла:** `s1_scheme1.jpg`\n- **ALT:** схема\n\n```mermaid\nflowchart LR\n```\n",
  );
  writeFileSync(join(dir, "s1_scheme1.jpg"), "jpg");
  writeFileSync(join(dir, "s1_preview.jpg"), "jpg");
  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: true, checks: {}, review: [] }),
  );
  const db = openState(":memory:");
  db.prepare(
    "INSERT INTO candidates (id, url_hash, url, source_id, kind, title, fetched_at, status) VALUES (5, 'h', 'https://src', 'aiven', 'blog', 'orig', 'x', 'ready')",
  ).run();
  db.prepare("INSERT INTO drafts (id, candidate_id, dir, created) VALUES (1, 5, ?, 'x')").run(dir);
  db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id, cost_usd) VALUES ('x', 'write', 'm', 5, 0.2345)",
  ).run();
  return { db, dir };
}

test("публикация: картинки в медиатеку, превью — обложкой, черновик, повтор обновляет тот же пост", async () => {
  const { db, dir } = setup();
  const calls: string[] = [];
  let n = 100;
  const wp = {
    findEntry: async () => null,
    uploadMedia: async (i: { filename: string }) => {
      calls.push(`media ${i.filename}`);
      return { id: ++n, sourceUrl: `https://kafka-school.ru/wp-content/${i.filename}` };
    },
    createEntry: async (i: {
      status: string;
      featuredMedia?: number;
      contentHtml: string;
      categories?: number[];
    }) => {
      calls.push(`create ${i.status} featured=${i.featuredMedia} cat=${i.categories}`);
      assert.ok(i.contentHtml.includes('src="https://kafka-school.ru/wp-content/s1_scheme1.jpg"'));
      assert.ok(
        i.contentHtml.includes(
          "bigdataschool.ru/courses/x/?utm_source=kafka-school.ru&amp;utm_medium=satellite&amp;utm_campaign=s1",
        ),
      );
      return { id: 9200, link: "https://kafka-school.ru/?p=9200", slug: "s1", status: "draft" };
    },
    updateEntry: async (id: number, i: { featuredMedia?: number; title?: string }) => {
      calls.push(`update ${id} featured=${i.featuredMedia}${i.title ? "" : " cover-first"}`);
      return { id, link: "https://kafka-school.ru/?p=9200", slug: "s1", status: "draft" };
    },
  } as unknown as WpClient;
  const creds = { username: "u", appPassword: "p" };
  const draft = () => db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
  await publishDraft({ db, cfg, wp, creds, styleFailures: () => [], ...untouched }, draft(), "s1");
  await publishDraft({ db, cfg, wp, creds, styleFailures: () => [], ...untouched }, draft(), "s1");
  assert.deepEqual(calls, [
    "media s1_scheme1.jpg",
    "media s1_preview.jpg",
    "create draft featured=102 cat=127",
    // обложка раньше текста: иначе Yoast оставит в og:image первую картинку статьи (spark #9289)
    "update 9200 featured=102 cover-first",
    "update 9200 featured=102",
  ]);

  const row = articleRow(db, cfg, 5);
  assert.deepEqual(row.slice(0, 6), ["kafka", 5, "Кворум KRaft", "https://src", "aiven", "ready"]);
  assert.deepEqual(row.slice(-4), [9200, "https://kafka-school.ru/?p=9200", "draft", 0.235]);
  void dir;
});

test("журнал: статьи и прогон одной серией запросов, сбой базы не роняет прогон, но виден", async () => {
  const { db } = setup();
  const j = createJournal(db, cfg, "run");
  j.touch(5);
  j.stats.picked = [5];
  const sqls: string[] = [];
  const ok = await j.close(
    async (sql) => void sqls.push(sql.trim().split(/\s+/).slice(0, 3).join(" ")),
    0.5,
  );
  assert.equal(ok, true);
  assert.deepEqual(sqls, ["INSERT INTO sat.articles", "INSERT INTO sat.runs"]);
  assert.deepEqual(j.stats.ledger, [{ id: 5, revisions: 0, reason: null }]);
  const log = console.error;
  const said: string[] = [];
  console.error = (m: string) => void said.push(m);
  const failed = await j.close(async () => {
    throw new Error("no pg_hba.conf entry for host");
  }, 0);
  console.error = log;
  // 11.12: первые такты spark и python на auto08 не записали журнал и вышли с кодом 0
  assert.equal(failed, false);
  assert.match(said[0], /журнал: не записан/);
  // журнал не настроен (нет SAT_DB_URL) — не сбой
  assert.equal(await j.close(null, 0), true);
});

test("журнал: дата статьи меняется только вместе со строкой", () => {
  // 17.12: sync после деплоя переписал updated_at у 8 старых отказов spark, недельный отчёт показал «1 из 9»
  assert.doesNotMatch(UPSERT, /updated_at = now\(\)/);
  assert.match(
    UPSERT,
    /updated_at = CASE WHEN[\s\S]+IS DISTINCT FROM[\s\S]+ELSE sat\.articles\.updated_at END/,
  );
});

const SEO_META =
  "- **Заголовок статьи:** Кворум KRaft\n\n## SEO\n\n- **Title:** Кворум KRaft без паники\n- **Description:** Что делать при потере кворума.\n- **Keywords:** KRaft, Apache Kafka, кворум\n";

test("SEO: блок разбирается, поля Yoast как у блога", () => {
  const seo = seoOf(SEO_META);
  assert.deepEqual(seo, {
    title: "Кворум KRaft без паники",
    description: "Что делать при потере кворума.",
    keywords: ["KRaft", "Apache Kafka", "кворум"],
  });
  assert.deepEqual(yoastMeta(seo, [127]), {
    _yoast_wpseo_title: "Кворум KRaft без паники",
    _yoast_wpseo_metadesc: "Что делать при потере кворума.",
    _yoast_wpseo_focuskw: "KRaft",
    _yoast_wpseo_primary_category: "127",
  });
  assert.deepEqual(seoOf("- **Заголовок статьи:** X\n").keywords, []);
});

test("публикация: метки из Keywords; seoMeta без mu-плагина — ошибка до записи, с ним — поля Yoast", async () => {
  const { db, dir } = setup();
  writeFileSync(join(dir, "s1_meta.md"), SEO_META);
  const seen: { tags?: number[]; meta?: Record<string, string> }[] = [];
  let metaKeys = ["footnotes"];
  const wp = {
    findEntry: async () => null,
    uploadMedia: async () => ({ id: 1, sourceUrl: "u" }),
    ensureTags: async (names: string[]) => names.map((_, i) => 40 + i),
    restMetaKeys: async () => metaKeys,
    createEntry: async (i: { tags?: number[]; meta?: Record<string, string> }) => {
      seen.push(i);
      return { id: 9300, link: "L", slug: "s1", status: "draft" };
    },
    updateEntry: async (id: number, i: { tags?: number[]; meta?: Record<string, string> }) => {
      seen.push(i);
      return { id, link: "L", slug: "s1", status: "draft" };
    },
  } as unknown as WpClient;
  const creds = { username: "u", appPassword: "p" };
  const draft = () => db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
  await publishDraft({ db, cfg, wp, creds, styleFailures: () => [], ...untouched }, draft(), "s1");
  assert.deepEqual(seen[0].tags, [40, 41, 42]);
  assert.equal(seen[0].meta, undefined);

  const on = { ...cfg, publish: { ...cfg.publish, seoMeta: true } };
  await assert.rejects(
    publishDraft({ db, cfg: on, wp, creds, styleFailures: () => [], ...untouched }, draft(), "s1"),
    /нет mu-плагина bds-rest-seo-meta/,
  );
  assert.equal(seen.length, 1, "без плагина запись не обновлялась");
  metaKeys = [
    "_yoast_wpseo_title",
    "_yoast_wpseo_metadesc",
    "_yoast_wpseo_focuskw",
    "_yoast_wpseo_primary_category",
  ];
  await publishDraft(
    { db, cfg: on, wp, creds, styleFailures: () => [], ...untouched },
    draft(),
    "s1",
  );
  assert.equal(seen[1].meta?._yoast_wpseo_focuskw, "KRaft");
  assert.equal(
    "_yoast_wpseo_primary_category" in (seen[1].meta ?? {}),
    false,
    "обновление без categories",
  );
});

test("провал проверок: в WP ничего не уходит, ни новый пост, ни обновление старого (ADR 0004)", async () => {
  for (const postId of [null, 9185]) {
    const { db, dir } = setup();
    writeFileSync(
      join(dir, ".work", "gates.json"),
      JSON.stringify({ ok: false, checks: { lint: { ok: false, detail: "x" } }, review: [] }),
    );
    db.prepare("UPDATE drafts SET wp_post_id = ? WHERE id = 1").run(postId);
    const calls: string[] = [];
    const wp = new Proxy(
      {},
      {
        get: (_t, name) => async () => {
          calls.push(String(name));
          throw new Error("WP не должен вызываться");
        },
      },
    ) as unknown as WpClient;
    const draft = db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
    const res = await publishDraft(
      {
        db,
        cfg,
        wp,
        creds: { username: "u", appPassword: "p" },
        styleFailures: () => [],
        ...untouched,
      },
      draft,
      "s1",
    );
    assert.ok("held" in res && res.held.includes("lint"));
    assert.deepEqual(calls, []);
  }
});

test("пост удалён в WP вручную: тема снята, пост не пересоздаётся; прочие ошибки WP летят дальше", async () => {
  for (const [status, body, gone] of [
    [404, '{"code":"rest_post_invalid_id"}', true],
    [500, '{"code":"internal_server_error"}', false],
  ] as const) {
    const { db } = setup();
    db.prepare("UPDATE drafts SET wp_post_id = 9209 WHERE id = 1").run();
    const calls: string[] = [];
    const wp = {
      uploadMedia: async (i: { filename: string }) => ({ id: 1, sourceUrl: `u/${i.filename}` }),
      createEntry: async () => {
        calls.push("create");
        return { id: 1, link: "l", slug: "s", status: "draft" };
      },
      updateEntry: async () => {
        throw new WpError("updateEntry", status, body);
      },
    } as unknown as WpClient;
    const draft = db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
    const run = publishDraft(
      {
        db,
        cfg,
        wp,
        creds: { username: "u", appPassword: "p" },
        styleFailures: () => [],
        ...untouched,
      },
      draft,
      "s1",
    );
    if (!gone) {
      await assert.rejects(run, /HTTP 500/);
      continue;
    }
    const res = await run;
    assert.ok("gone" in res && res.gone.includes("9209"));
    assert.deepEqual(calls, []);
    const c = db.prepare("SELECT status, score_reason FROM candidates WHERE id = 5").get() as {
      status: string;
      score_reason: string;
    };
    assert.equal(c.status, "rejected");
    assert.match(c.score_reason, /9209 удалён/);
    const d = db.prepare("SELECT wp_status FROM drafts WHERE id = 1").get() as {
      wp_status: string;
    };
    assert.equal(d.wp_status, "deleted");
  }
});

test("расписание: прошедший проверки черновик встаёт в future, проваленный в WP не уходит", async () => {
  const { db, dir } = setup();
  const calls: string[] = [];
  const wp = {
    findEntry: async () => null,
    uploadMedia: async (i: { filename: string }) => ({
      id: 1,
      sourceUrl: `https://k/${i.filename}`,
    }),
    createEntry: async () => ({
      id: 9300,
      link: "https://kafka-school.ru/?p=9300",
      slug: "s1",
      status: "draft",
    }),
    updateEntry: async (id: number) => ({
      id,
      link: "https://kafka-school.ru/?p=9300",
      slug: "s1",
      status: "draft",
    }),
    entryDates: async () => {
      calls.push("dates");
      return ["2026-11-18T08:00:00"];
    },
    publishEntry: async (id: number, _c: unknown, o: { dateGmt: string }) => {
      calls.push(`schedule ${id} ${o.dateGmt.slice(0, 10)}`);
      return { id, link: "https://kafka-school.ru/blog/s1/", slug: "s1", status: "future" };
    },
  } as unknown as WpClient;
  const on = { ...cfg, publish: { ...cfg.publish, status: "future" as const, lane: 0 } };
  const creds = { username: "u", appPassword: "p" };
  const draft = () => db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never;
  const now = () => new Date("2026-11-18T11:40:00Z");

  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: false, checks: {}, review: [] }),
  );
  const busy = { dates: null as string[] | null };
  const deps = { db, cfg: on, wp, creds, styleFailures: () => [], ...untouched, busy, now };
  assert.ok("held" in (await publishDraft(deps, draft(), "s1")));
  assert.deepEqual(calls, []);

  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: true, checks: {}, review: [] }),
  );
  const res = (await publishDraft(deps, draft(), "s1")) as { status: string };
  assert.equal(res.status, "future");
  assert.deepEqual(calls, ["dates", "schedule 9300 2026-11-20"]);
  assert.deepEqual(busy.dates?.length, 2);
  const row = db.prepare("SELECT wp_status, wp_url FROM drafts WHERE id = 1").get() as never;
  assert.deepEqual(
    { ...(row as object) },
    { wp_status: "future", wp_url: "https://kafka-school.ru/blog/s1/" },
  );
});

test("конфиг: future без полосы — ошибка", () => {
  const base =
    "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\n";
  assert.throws(() => parseSiteConfig(`${base}publish: {status: future}\n`), /publish.lane/);
  assert.equal(parseSiteConfig(`${base}publish: {status: future, lane: 2}\n`).publish.lane, 2);
  assert.throws(() => parseSiteConfig(`${base}publish: {status: publish}\n`), /draft или future/);
});

test("корзина WP: DELETE без force, 410 «уже в корзине» не ошибка, 404 — пост удалён", async () => {
  const seen: string[] = [];
  const answer = (status: number, body: string) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push(`${init?.method} ${String(url)}`);
      return new Response(body, { status });
    }) as typeof fetch;
  const creds = { username: "u", appPassword: "p" };
  await trashPost("https://k/", creds, 9251, answer(200, '{"status":"trash"}'));
  assert.deepEqual(seen, ["DELETE https://k/wp-json/wp/v2/posts/9251"]);
  await trashPost("https://k", creds, 1, answer(410, '{"code":"rest_already_trashed"}'));
  await assert.rejects(
    trashPost("https://k", creds, 2, answer(404, '{"code":"rest_post_invalid_id"}')),
    (err) => postGone(err),
  );
  await assert.rejects(trashPost("https://k", creds, 3, answer(403, "{}")), /403/);
});

test("снять с расписания: POST status=draft", async () => {
  const seen: string[] = [];
  const doFetch = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push(`${init?.method} ${String(url)} ${init?.body}`);
    return new Response("{}", { status: 200 });
  }) as typeof fetch;
  await unschedulePost("https://k", { username: "u", appPassword: "p" }, 9267, doFetch);
  assert.deepEqual(seen, ['POST https://k/wp-json/wp/v2/posts/9267 {"status":"draft"}']);
});

test("сбой расписания и потерянный ответ WP не плодят черновики", async () => {
  const { db } = setup();
  const posts: { id: number; raw: string; status: string }[] = [];
  let fail: "answer" | "update" | "dates" | null = "answer";
  const view = (p: { id: number; status: string }) => ({
    id: p.id,
    link: "L",
    slug: "s1",
    status: p.status,
  });
  const wp = {
    uploadMedia: async () => ({ id: 1, sourceUrl: "u" }),
    createEntry: async (i: { contentHtml: string }) => {
      const post = { id: 100 + posts.length, raw: i.contentHtml, status: "draft" };
      posts.push(post);
      if (fail === "answer") throw new Error("таймаут ответа");
      return view(post);
    },
    updateEntry: async (_id: number, i: { contentHtml: string }) => {
      posts[0].raw = i.contentHtml;
      if (fail === "update") throw new Error("таймаут обновления");
      return view(posts[0]);
    },
    entryDates: async () => {
      if (fail === "dates") throw new Error("таймаут дат");
      return [];
    },
    publishEntry: async () => view({ ...posts[0], status: "future" }),
  } as unknown as WpClient;
  const on = { ...cfg, publish: { ...cfg.publish, status: "future" as const, lane: 0 } };
  const go = () =>
    publishDraft(
      {
        db,
        cfg: on,
        wp,
        creds: { username: "u", appPassword: "p" },
        styleFailures: () => [],
        ...untouched,
        findLost: async () => (posts[0] ? view(posts[0]) : null),
      },
      db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never,
      "s1",
    );
  const postId = () =>
    (db.prepare("SELECT wp_post_id AS n FROM drafts WHERE id = 1").get() as { n: number | null }).n;
  await assert.rejects(go(), /таймаут ответа/);
  assert.equal(postId(), null);
  fail = "update";
  await assert.rejects(go(), /таймаут обновления/);
  assert.equal(postId(), 100, "найденный черновик записан до обновления");
  fail = "dates";
  await assert.rejects(go(), /таймаут дат/);
  assert.equal(postId(), 100, "номер записан до расписания");
  fail = null;
  assert.equal(((await go()) as { status: string }).status, "future");
  assert.equal(posts.length, 1);
});

test("потерянный черновик ищется по пометке темы: чужие и похожие номера не подходят", async () => {
  const seen: string[] = [];
  const all = [
    { id: 7, link: "L", status: "draft", content: { raw: "текст автора, sat:5" } },
    { id: 8, link: "L", status: "draft", content: { raw: "<p>a</p><!-- sat:51 -->" } },
    ...Array.from({ length: 98 }, (_, i) => ({ id: 100 + i, content: { raw: "" } })),
    { id: 9, link: "L9", status: "draft", content: { raw: "<p>a</p>\n<!-- sat:5 -->\n" } },
  ];
  const doFetch = (async (url: string) => {
    seen.push(url);
    const page = Number(new URL(url).searchParams.get("page"));
    return new Response(JSON.stringify(all.slice((page - 1) * 100, page * 100)), {
      headers: { "x-wp-totalpages": "2" },
    });
  }) as unknown as typeof fetch;
  const creds = { username: "u", appPassword: "p" };
  assert.deepEqual(await markedDraft("https://k/", creds, 5, doFetch), {
    id: 9,
    link: "L9",
    status: "draft",
  });
  assert.match(seen[0], /^https:\/\/k\/wp-json\/wp\/v2\/posts\?status=draft&.*search=sat%3A5&/);
  assert.equal(await markedDraft("https://k", creds, 6, doFetch), null);
  const down = (async () => new Response("no", { status: 503 })) as unknown as typeof fetch;
  await assert.rejects(markedDraft("https://k", creds, 5, down), WpError);
});

/** Сайт в памяти с одним постом: запись меняет пост, `fail` теряет ответ WP после записи. */
function site(post: PostSnapshot) {
  const writes: string[] = [];
  const state = { fail: false, kses: false };
  const view = () => ({ id: 9300, link: "L", slug: "s1", status: post.status });
  const put = (i: { title?: string; contentHtml: string; featuredMedia?: number }) => {
    // KSES у роли без unfiltered_html: `<wbr>` вырезается, голый «>» становится сущностью.
    post.content = state.kses
      ? i.contentHtml.replace(/<wbr>/g, "").replace(/ > /g, " &gt; ")
      : i.contentHtml;
    if (i.title) post.title = i.title;
    if (i.featuredMedia) post.featuredMedia = i.featuredMedia;
  };
  const wp = {
    uploadMedia: async (i: { filename: string }) => {
      writes.push("media");
      return { id: 101, sourceUrl: `https://k/${i.filename}` };
    },
    createEntry: async (i: never) => {
      writes.push("create");
      put(i);
      if (state.fail) throw new Error("таймаут ответа");
      return view();
    },
    updateEntry: async (_id: number, i: never) => {
      writes.push("update");
      put(i);
      if (state.fail) throw new Error("таймаут ответа");
      return view();
    },
    entryDates: async () => [],
    publishEntry: async () => {
      writes.push("schedule");
      post.status = "future";
      return view();
    },
  } as unknown as WpClient;
  const findLost = async () => (writes.includes("create") ? view() : null);
  return { wp, writes, state, findLost };
}

function editing(status: "draft" | "future") {
  const { db, dir } = setup();
  const { post, snapshot } = memoryPost();
  const { wp, writes, state, findLost } = site(post);
  const on = { ...cfg, publish: { ...cfg.publish, status, lane: 0 } };
  const go = (overwrite = false) =>
    publishDraft(
      {
        db,
        cfg: on,
        wp,
        creds: { username: "u", appPassword: "p" },
        styleFailures: () => [],
        snapshot,
        findLost,
        overwrite,
      },
      db.prepare("SELECT * FROM drafts WHERE id = 1").get() as never,
      "s1",
    );
  return { db, dir, post, snapshot, writes, state, go };
}

test("правки автора в черновике и в расписании следующий такт не затирает", async () => {
  for (const status of ["draft", "future"] as const) {
    for (const edit of [
      (p: PostSnapshot) => void (p.content += "<p>абзац автора</p>"),
      (p: PostSnapshot) => void (p.title = "Заголовок автора"),
      (p: PostSnapshot) => void (p.featuredMedia = 555),
      (p: PostSnapshot) => void (p.tags = [7]),
      (p: PostSnapshot) => void (p.seo = ["SEO автора"]),
    ]) {
      const s = editing(status);
      await s.go();
      assert.equal(s.post.status, status);
      assert.ok("id" in (await s.go()), "без правок пост обновляется как раньше");
      const mine = structuredClone(s.post);
      edit(s.post);
      const edited = structuredClone(s.post);
      s.writes.length = 0;
      for (let tick = 0; tick < 2; tick++) {
        const res = await s.go();
        assert.ok("edited" in res && res.edited.includes("изменён в WP вручную"));
      }
      assert.deepEqual(s.post, edited);
      assert.deepEqual(s.writes, []);
      assert.ok("id" in (await s.go(true)), "publish --force возвращает версию конвейера");
      assert.equal(s.post.content, mine.content);
    }
  }
});

test("пост, снятый автором с расписания, обратно в расписание не встаёт", async () => {
  const s = editing("future");
  await s.go();
  s.post.status = "draft";
  s.writes.length = 0;
  const res = await s.go();
  assert.ok("edited" in res && res.edited.includes("снят с расписания"));
  assert.deepEqual(s.writes, []);
});

test("потерянный ответ WP не выглядит правкой автора, а правка после него видна", async () => {
  const s = editing("draft");
  await s.go();
  // Переделка дала новый текст, запись дошла, ответ потерялся.
  writeFileSync(join(s.dir, "s1.html"), "<p>Новый текст</p>\n");
  s.state.fail = true;
  await assert.rejects(s.go(), /таймаут/);
  s.state.fail = false;
  const landed = structuredClone(s.post);
  assert.ok("id" in (await s.go()));
  s.state.fail = true;
  await assert.rejects(s.go(), /таймаут/);
  s.state.fail = false;
  assert.deepEqual(s.post, landed);
  s.post.content += "<p>автор</p>";
  assert.ok("edited" in (await s.go()));
});

test("пост без отпечатка (до этой версии): свой текст узнаётся, чужой не трогается, adopt заменяет", async () => {
  const s = editing("draft");
  await s.go();
  const forget = () => s.db.prepare("UPDATE drafts SET wp_seen = NULL").run();
  forget();
  assert.ok("id" in (await s.go()));
  forget();
  const mine = s.post.content;
  s.post.content += "<p>автор</p>";
  assert.ok("edited" in (await s.go()));
  s.db.prepare("INSERT INTO adopted (candidate_id, wp_post_id, at) VALUES (5, 9300, 'x')").run();
  assert.ok("edited" in (await s.go()), "пост из adopt уже переписан: правки берегутся");
  s.db.prepare("UPDATE drafts SET wp_url = NULL").run();
  assert.ok("id" in (await s.go()), "первая запись в пост из sat adopt");
  assert.equal(s.post.content, mine);
  s.post.content += "<p>автор</p>";
  assert.ok("edited" in (await s.go()), "дальше правки берегутся и там");
});

test("relink не выдаёт свои ссылки за правку автора и не прячет настоящую", async () => {
  const s = editing("draft");
  await s.go();
  const write = (html: string) =>
    writeSeen(s.db, s.snapshot, async () => void (s.post.content = html), 9300, html);
  await write(`${s.post.content}<p>ссылка</p>`);
  const seen = () =>
    (s.db.prepare("SELECT wp_seen AS v FROM drafts WHERE id = 1").get() as { v: string }).v;
  assert.equal(seen(), fingerprint(s.post));
  s.post.content += "<p>автор</p>";
  const old = seen();
  await write(`${s.post.content}<p>ещё ссылка</p>`);
  assert.equal(seen(), old);
  assert.ok("edited" in (await s.go()));
});

test("снимок поста: context=edit; ответ без raw — ошибка, а не «правок нет»", async () => {
  const urls: string[] = [];
  const answer = (body: unknown) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      urls.push(`${init?.method} ${String(url)}`);
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  const creds = { username: "u", appPassword: "p" };
  const snap = await postSnapshot(
    "https://k/",
    creds,
    7,
    answer({
      status: "draft",
      title: { raw: "T" },
      content: { raw: "C" },
      featured_media: 3,
      tags: [2, 1],
      meta: { _yoast_wpseo_title: "S" },
    }),
  );
  assert.deepEqual(urls, ["GET https://k/wp-json/wp/v2/posts/7?context=edit"]);
  assert.deepEqual(snap, {
    status: "draft",
    title: "T",
    content: "C",
    featuredMedia: 3,
    tags: [2, 1],
    seo: ["S", "", ""],
  });
  await assert.rejects(
    postSnapshot("https://k", creds, 7, answer({ status: "draft", content: { rendered: "C" } })),
    /нет content.raw/,
  );
});

test("схемы нет — запись ждёт черновиком, с готовой схемой встаёт в расписание", async () => {
  const s = editing("future");
  rmSync(join(s.dir, "s1_scheme1.jpg"));
  await s.go();
  assert.equal(s.post.status, "draft");
  assert.ok(!s.writes.includes("schedule"));
  writeFileSync(join(s.dir, "s1_scheme1.jpg"), "jpg");
  await s.go();
  assert.equal(s.post.status, "future");
  assert.ok(!s.post.content.includes("TODO_IMAGE"));
});

const LONG =
  "<p>если a > b</p>\n<table>\n<tr><td>spark.sql.autoBroadcastJoinThreshold</td></tr>\n</table>\n";

test("KSES не выглядит правкой автора: сбой снимка, потерянный ответ, пост без отпечатка", async () => {
  const start = () => {
    const s = editing("future");
    writeFileSync(join(s.dir, "s1.html"), LONG);
    s.state.kses = true;
    return s;
  };
  // Ответ на создание потерялся: черновик найден и встаёт в расписание.
  const lost = start();
  lost.state.fail = true;
  await assert.rejects(lost.go(), /таймаут/);
  lost.state.fail = false;
  await lost.go();
  assert.equal(lost.post.status, "future");
  assert.equal(lost.writes.filter((w) => w === "create").length, 1);
  // Снимок после записи не снялся: в базе осталась отметка «запись начата».
  const mark = (s: typeof lost, v: string | null) =>
    s.db.prepare("UPDATE drafts SET wp_seen = ?").run(v);
  mark(lost, pendingMark(null, readFileSync(join(lost.dir, "s1.html"), "utf8")));
  assert.ok("id" in (await lost.go()));
  // Пост записан до появления отпечатка.
  mark(lost, null);
  assert.ok("id" in (await lost.go()));
  // Настоящая правка видна и здесь, в том числе только адреса ссылки.
  mark(lost, null);
  lost.post.content = lost.post.content.replace("если", "когда");
  assert.ok("edited" in (await lost.go()));
});

test("пост без отпечатка: снимок до переделки, правка автора остаётся правкой", async () => {
  const s = editing("draft");
  await s.go();
  s.db.prepare("UPDATE drafts SET wp_seen = NULL").run();
  await rememberOld(s.db, cfg, s.snapshot);
  writeFileSync(join(s.dir, "s1.html"), "<p>Переделанный текст</p>\n");
  assert.ok("id" in (await s.go()), "переделка доходит до WP");
  assert.match(s.post.content, /Переделанный/);
  s.db.prepare("UPDATE drafts SET wp_seen = NULL").run();
  s.post.content += '<p><a href="https://a/">автор</a></p>';
  await rememberOld(s.db, cfg, s.snapshot);
  assert.ok("edited" in (await s.go()));
});

test("старый пост без отпечатка: сбой WP перед переделкой не выдаёт её за правку автора", async () => {
  const down = async () => {
    throw new Error("таймаут");
  };
  const reworked = async (author: (post: PostSnapshot) => void) => {
    const s = editing("draft");
    await s.go();
    s.db.prepare("UPDATE drafts SET wp_seen = NULL").run();
    author(s.post);
    await rememberOld(s.db, cfg, down);
    writeFileSync(join(s.dir, "s1.html"), "<p>Переделанный текст</p>\n");
    await rememberOld(s.db, cfg, s.snapshot);
    return { s, res: await s.go() };
  };
  const clean = await reworked(() => {});
  assert.ok("id" in clean.res, "переделка доходит до WP");
  assert.match(clean.s.post.content, /Переделанный/);
  const text = await reworked((p) => (p.content += "<p>от автора</p>"));
  assert.ok("edited" in text.res);
  const title = await reworked((p) => (p.title = "Заголовок автора"));
  assert.ok("edited" in title.res);
});

test("пост из sat adopt до первой записи отметку не получает", async () => {
  const s = editing("draft");
  await s.go();
  s.db.prepare("UPDATE drafts SET wp_seen = NULL, wp_url = NULL").run();
  await rememberOld(s.db, cfg, s.snapshot);
  const row = s.db.prepare("SELECT wp_seen FROM drafts").get() as { wp_seen: string | null };
  assert.equal(row.wp_seen, null);
});

test("пост в расписании не получает заглушку вместо схемы", async () => {
  const s = editing("future");
  await s.go();
  const good = s.post.content;
  rmSync(join(s.dir, "s1_scheme1.jpg"));
  writeFileSync(join(s.dir, ".work", "media.json"), "{}");
  const res = await s.go();
  assert.ok("held" in res && res.held.includes("схема не нарисована"));
  assert.equal(s.post.content, good);
});

test("пост, отправленный автором в корзину, такт не обновляет", async () => {
  const s = editing("future");
  await s.go();
  s.post.status = "trash";
  s.writes.length = 0;
  for (const force of [false, true]) {
    const res = await s.go(force);
    assert.ok("edited" in res && res.edited.includes("sat rework"));
  }
  assert.deepEqual(s.writes, []);
});

test("сверка текста: сущности в любой записи равны, негодный номер не роняет такт", () => {
  assert.equal(textPrint("<p>a &#x27;b&#39; &#8212;</p>"), textPrint("<p>a 'b' —</p>"));
  assert.doesNotThrow(() => textPrint("<p>&#99999999;</p>"));
  assert.notEqual(textPrint('<a href="https://a/">x</a>'), textPrint('<a href="https://b/">x</a>'));
});
