import assert from "node:assert/strict";
import { test } from "node:test";
import { openState } from "../store/db.ts";
import { urlHash } from "./keys.ts";
import { markRadar } from "./radar.ts";

function pool(rows: [string, string, string | null][]) {
  const db = openState(":memory:");
  const ins = db.prepare(
    `INSERT INTO candidates (url_hash, url, source_id, kind, title, fetched_at, status, skip_reason)
     VALUES (?, ?, 'a', 'blog', 't', 'x', ?, ?)`,
  );
  for (const [url, status, reason] of rows) ins.run(urlHash(url), url, status, reason);
  const row = (url: string) => ({
    ...(db.prepare("SELECT status, skip_reason FROM candidates WHERE url = ?").get(url) as {
      status: string;
      skip_reason: string | null;
    }),
  });
  return { db, row };
}

test("предложенную новость отклонили: тема возвращается спутнику, одобренная остаётся снятой", async () => {
  const { db, row } = pool([
    ["https://y/offered", "new", null],
    ["https://y/published", "bds_offer", null],
    ["https://y/longread", "radar", null], // одобренное предложение BDS
  ]);
  const both = ["https://y/offered", "https://y/published"];
  assert.deepEqual(await markRadar(db, async () => both), { radar: 2, bds: 0 });
  assert.equal(row("https://y/offered").status, "radar");

  assert.deepEqual(await markRadar(db, async () => ["https://y/published"]), { radar: 0, bds: 0 });
  assert.deepEqual(row("https://y/offered"), { status: "new", skip_reason: null });
  assert.equal(row("https://y/published").status, "radar");
  assert.equal(row("https://y/longread").status, "radar");
});

test("пока тема ждала, BDS разобрал материал: спутнику она не возвращается", async () => {
  const { db, row } = pool([["https://y/linked", "new", null]]);
  await markRadar(db, async () => ["https://y/linked"]);
  db.prepare("INSERT INTO bds_links (url_hash, post_link) VALUES (?, 'https://bds/p')").run(
    urlHash("https://y/linked"),
  );
  assert.deepEqual(await markRadar(db, async () => ["https://y/other"]), { radar: 0, bds: 1 });
  assert.equal(row("https://y/linked").status, "bds");
});

test("пустой ответ Stack Radar тем не возвращает", async () => {
  const { db, row } = pool([["https://y/a", "new", null]]);
  await markRadar(db, async () => ["https://y/a"]);
  await markRadar(db, async () => []);
  assert.equal(row("https://y/a").status, "radar");
});
