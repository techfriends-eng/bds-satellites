import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { markBds } from "../dedup/bds.ts";
import { urlHash } from "../dedup/keys.ts";
import { OFFER_CLOSE_SQL, OFFER_INSERT_SQL } from "../dedup/offers.ts";
import { markRadar } from "../dedup/radar.ts";
import { BudgetExceeded, type Llm } from "../llm/client.ts";
import { selectStep } from "../pipeline.ts";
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
  const closed: unknown[] = [];
  const query = async (sql: string, params: unknown[]) => {
    if (sql === OFFER_INSERT_SQL) inserted.push(String(params[2]));
    if (sql === OFFER_CLOSE_SQL) closed.push(...(params[0] as string[]));
    return { rows: [] };
  };
  return { query, inserted, closed };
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
  assert.equal(await markRadar(db, async () => ["https://y/on-radar"]), 1);
  const s = sat();
  await selectStep(
    ctxOf("offers", db, async () => "[]"),
    s.query,
  );
  assert.deepEqual(s.inserted, ["https://y/free"]);
  // Строка, что ещё ждёт карточки, закрывается: иначе карточка пришла бы на разобранный материал.
  assert.deepEqual(s.closed, ["https://y/on-bds", "https://y/on-radar"].map(urlHash));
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
