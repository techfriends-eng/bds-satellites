import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import type { Llm } from "../llm/client.ts";
import { openState } from "../store/db.ts";
import { score, SCORE_TRIES } from "./rank.ts";

const PROMPTS = join(import.meta.dirname, "..", "..", "..", "prompts");
const cfg = parseSiteConfig(`
site: {id: bds, domain: bigdataschool.ru}
mode: offers
select: {keywords: [airflow]}
`);

test("оценка без числа не уходит модели бесконечно, готовая принимается сразу", async () => {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (id, url_hash, url, source_id, kind, title, fetched_at) VALUES (?, ?, 'u', 'a', 'blog', 't', 'x')`,
  );
  for (const id of [1, 2, 3, 4, 5]) ins.run(id, String(id));
  const asked: number[][] = [];
  const ask: Llm["ask"] = async (_stage, system, user) => {
    const text = system + user;
    asked.push([1, 2, 3, 4, 5].filter((id) => text.includes(`"id":${id},`)));
    // 3 — без depth, 4 — слово вместо числа, 5 модель пропустила.
    return '[{"id":1,"relevance":8,"depth":7},{"id":2,"relevance":"6","depth":5.6},{"id":3,"relevance":9},{"id":4,"relevance":null,"depth":"high"}]';
  };
  const row = (id: number) => ({
    ...(db
      .prepare("SELECT score_relevance r, score_depth d FROM candidates WHERE id = ?")
      .get(id) as object),
  });
  await score(db, cfg, { ask } as Llm, PROMPTS);
  assert.deepEqual(
    [row(1), row(2)],
    [
      { r: 8, d: 7 },
      { r: 6, d: 6 },
    ],
  );
  assert.deepEqual(row(3), { r: null, d: null });
  for (let i = 1; i < SCORE_TRIES + 2; i++) await score(db, cfg, { ask } as Llm, PROMPTS);
  assert.deepEqual(asked, [
    [1, 2, 3, 4, 5],
    [3, 4, 5],
    [3, 4, 5],
  ]);
  for (const id of [3, 4, 5]) assert.deepEqual(row(id), { r: 0, d: 0 });
});
