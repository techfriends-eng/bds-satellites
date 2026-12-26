import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { markBds } from "../dedup/bds.ts";
import { urlHash } from "../dedup/keys.ts";
import { OFFER_INSERT_SQL, OFFER_PENDING_SQL, OFFER_SELECT_SQL } from "../dedup/offers.ts";
import { markRadar } from "../dedup/radar.ts";
import { BudgetExceeded, type Llm } from "../llm/client.ts";
import { pickFree, selectStep } from "../pipeline.ts";
import { openState } from "../store/db.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");

const cfg = (mode: string) =>
  parseSiteConfig(`
site: {id: spark, domain: spark-school.ru}
mode: ${mode}
brand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
sources:
  - {id: yt, kind: youtube, channel_id: UC1}
select: {keywords: [spark], perRun: 1, bdsPerRun: 2, bdsMinRelevance: 8, bdsMinDepth: 6}
`);

/** Кандидаты: url, статус, оценка (null — ещё не оценён). */
function pool(rows: [string, string, number | null][]) {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, summary, published, fetched_at, status,
       score_relevance, score_depth) VALUES (?, ?, 'yt', 'youtube', 't', '', null, 'x', ?, ?, ?)`,
  );
  for (const [url, status, s] of rows) ins.run(urlHash(url), url, status, s, s);
  const status = (url: string) =>
    (db.prepare("SELECT status FROM candidates WHERE url = ?").get(url) as { status: string })
      .status;
  return { db, status };
}

function ctxOf(mode: string, db: ReturnType<typeof openState>, ask: Llm["ask"], site?: string) {
  return {
    db,
    cfg: cfg(mode),
    stateDir: mkdtempSync(join(tmpdir(), "sat-select-")),
    journal: { stats: {} as Record<string, unknown> },
    gateDeps: {
      llm: { ask } as Llm,
      promptDirs: [join(ROOT, "prompts"), ...(site ? [site] : [])],
    },
  };
}

/** Пустая таблица sat.bds_offers: что в неё записали. */
function sat() {
  const inserted: string[] = [];
  const query = async (sql: string, params: unknown[]) => {
    if (sql === OFFER_INSERT_SQL) inserted.push(String(params[2]));
    return { rows: [] };
  };
  return { query, inserted };
}

test("отбор читает prompts/site/select.md сайта", async () => {
  const site = mkdtempSync(join(tmpdir(), "sat-prompts-"));
  writeFileSync(join(site, "select.md"), "Исходник только о Spark: релевантность не выше 3.\n");
  const { db } = pool([["https://y/a", "new", null]]);
  let system = "";
  const ask: Llm["ask"] = async (_stage, s) => {
    system = s;
    return '[{"id": 1, "relevance": 3, "depth": 5, "reason": "r"}]';
  };
  await selectStep(ctxOf("site", db, ask, site), sat().query);
  assert.match(system, /Оцени каждого кандидата/);
  assert.match(system, /релевантность не выше 3\.$/);
});

for (const [name, err] of [
  ["потолок расхода", new BudgetExceeded("потолок недели")],
  ["сбой модели", new Error("HTTP 500")],
] as const) {
  test(`${name} при оценке: уже оценённое предложено BDS, ошибка не потеряна`, async () => {
    const { db, status } = pool([
      ["https://y/scored", "new", 9],
      ["https://y/fresh", "new", null],
    ]);
    const s = sat();
    const ctx = ctxOf("offers", db, () => Promise.reject(err));
    await assert.rejects(selectStep(ctx, s.query), err);
    assert.deepEqual(s.inserted, ["https://y/scored"]);
    assert.equal(status("https://y/scored"), "bds_offer");
    assert.equal(status("https://y/fresh"), "new");
  });
}

test("спутник: оценка сорвалась — темы не добираются, новых предложений нет", async () => {
  const { db, status } = pool([
    ["https://y/scored", "new", 7],
    ["https://y/best", "new", 9],
    ["https://y/fresh", "new", null],
  ]);
  const ctx = ctxOf("site", db, () => Promise.reject(new BudgetExceeded("потолок")));
  const s = sat();
  await assert.rejects(selectStep(ctx, s.query), BudgetExceeded);
  assert.deepEqual(s.inserted, []);
  assert.equal(status("https://y/best"), "bds_offer");
  assert.equal(status("https://y/scored"), "new");
  assert.equal(ctx.journal.stats.picked, undefined);
});

test("тема в очереди предложений снова сверяется с BDS и Stack Radar", async () => {
  const { db, status } = pool([
    ["https://y/on-bds", "bds_offer", 9],
    ["https://y/on-radar", "bds_offer", 9],
    ["https://y/free", "bds_offer", 9],
  ]);
  db.prepare("INSERT INTO bds_links (url_hash, post_link) VALUES (?, 'https://b/p')").run(
    urlHash("https://y/on-bds"),
  );
  assert.equal(markBds(db), 1);
  assert.equal((await markRadar(db, async () => ["https://y/on-radar"])).radar, 1);
  const s = sat();
  await selectStep(
    ctxOf("offers", db, async () => "[]"),
    s.query,
  );
  assert.deepEqual(s.inserted, ["https://y/free"]);
  assert.equal(status("https://y/on-bds"), "bds");
  assert.equal(status("https://y/on-radar"), "radar");
});

test("сбой и модели, и базы: в журнале обе причины", async () => {
  const { db } = pool([
    ["https://y/scored", "new", 9],
    ["https://y/fresh", "new", null],
  ]);
  const ctx = ctxOf("offers", db, () => Promise.reject(new Error("модель")));
  await assert.rejects(
    selectStep(ctx, () => Promise.reject(new Error("база"))),
    /база/,
  );
  assert.equal(ctx.journal.stats.select_error, "модель");
  assert.equal(ctx.journal.stats.bds_offers_error, "база");
});

/** Таблица с предложением чужого сайта: `rows` меняет тест. */
function satWith(rows: Map<string, string>, on: (sql: string) => void = () => {}) {
  return async (sql: string, params: unknown[]) => {
    on(sql);
    if (sql === OFFER_INSERT_SQL) rows.set(String(params[3]), "pending");
    if (sql !== OFFER_SELECT_SQL) return { rows: [] };
    return {
      rows: (params[0] as string[])
        .filter((h) => rows.has(h))
        .map((h) => ({ url_hash: h, status: rows.get(h), offered_at: new Date() })),
    };
  };
}

test("карточка другого сайта появилась, пока шёл отбор: тема не уходит в черновик", async () => {
  const { db, status } = pool([
    ["https://y/best", "new", 9],
    ["https://y/low", "new", 7],
    ["https://y/own", "new", 7],
  ]);
  const rows = new Map<string, string>();
  const query = satWith(rows, (sql) => {
    if (sql === OFFER_PENDING_SQL) rows.set(urlHash("https://y/low"), "pending");
  });
  const ctx = ctxOf("site", db, async () => "[]");
  await selectStep(ctx, query);
  assert.equal(status("https://y/low"), "bds_offer");
  assert.equal(status("https://y/own"), "picked");
  assert.equal((ctx.journal.stats.bds_offers as { offered: number }).offered, 1);
});

test("замена посреди недели сверяет предложения; без базы замены нет", async () => {
  const { db, status } = pool([["https://y/low", "new", 7]]);
  const rows = new Map([[urlHash("https://y/low"), "pending"]]);
  const ctx = ctxOf("site", db, async () => "[]");
  assert.equal(await pickFree(ctx, () => Promise.reject(new Error("база")), 1), null);
  assert.equal(ctx.journal.stats.bds_offers_error, "база");
  assert.equal(status("https://y/low"), "new");
  assert.deepEqual(await pickFree(ctx, satWith(rows), 1), []);
  assert.equal(status("https://y/low"), "bds_offer");
  rows.set(urlHash("https://y/low"), "rejected");
  assert.equal((await pickFree(ctx, satWith(rows), 1))?.length, 1);
  assert.equal(status("https://y/low"), "picked");
});

test("режим offers: тему ниже порога предложений чужая карточка не трогает", async () => {
  const { db, status } = pool([["https://y/low", "new", 7]]);
  const rows = new Map([[urlHash("https://y/low"), "expired"]]);
  await selectStep(
    ctxOf("offers", db, async () => "[]"),
    satWith(rows),
  );
  assert.equal(status("https://y/low"), "new");
});

test("база отказала посреди отбора: повтор не предлагает BDS вторую порцию сверх лимита", async () => {
  // Сбой на каждом запросе отбора по очереди, следующий такт с живой базой доводит его до конца.
  for (let failAt = 1; ; failAt++) {
    const { db } = pool(
      Array.from({ length: 6 }, (_, i) => [`https://y/${i}`, "new", 9] as [string, string, number]),
    );
    const rows = new Map<string, string>();
    let n = 0;
    let broken = false;
    let sentBefore = 0;
    const query = satWith(rows, () => {
      if (++n === failAt) {
        broken = true;
        sentBefore = rows.size;
        throw new Error("база");
      }
    });
    const ctx = ctxOf("site", db, async () => "[]");
    await selectStep(ctx, query);
    if (!broken) break;
    assert.equal(ctx.journal.stats.bds_offers_error, "база");
    await selectStep(ctx, query);
    // Прерваться могла только сама отправка: тогда лишними выйдут лишь уже ушедшие до сбоя.
    assert.equal(rows.size, 2 + sentBefore);
    assert.ok(sentBefore < 2, `сбой на запросе ${failAt}: порция уже ушла целиком`);
  }
});
