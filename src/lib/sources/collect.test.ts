import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { urlHash } from "../dedup/keys.ts";
import { openState } from "../store/db.ts";
import { collect, errorCode, feedErrorStats, retryable } from "./collect.ts";

const cfg = parseSiteConfig(`
site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}
sources:
  - {id: a, kind: blog, url: "https://a/rss"}
  - {id: b, kind: blog, url: "https://b/rss"}
  - {id: bad, kind: blog, url: "https://bad/rss"}
select: {keywords: [kafka]}
`);

const TEXT =
  "Kafka consumer group rebalance moves partitions between members when one joins or leaves, " +
  "and the new protocol in KIP-848 makes the broker drive assignment instead of the client";

const rss = (items: [string, string, string][]) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>t</title>${items
    .map(
      ([t, l, d]) =>
        `<item><title>${t}</title><link>${l}</link><description>${d}</description></item>`,
    )
    .join("")}</channel></rss>`;

const FEEDS: Record<string, string> = {
  "https://a/rss": rss([
    ["A", "https://ex.com/a/?utm_source=rss", TEXT],
    ["B", "https://ex.com/b", "short"],
  ]),
  "https://b/rss": rss([["copy", "https://mirror.org/x", TEXT]]),
};
const fetchFeed = async (url: string) => {
  if (!FEEDS[url]) throw new Error(`HTTP 404 ${url}\nподробности`);
  return FEEDS[url];
};

test("сбор: повтор не плодит, почти-дубль из другой ленты помечен, ошибка ленты не валит сбор", async () => {
  const db = openState(":memory:");
  const sleeps: number[] = [];
  const first = await collect(db, cfg, fetchFeed, undefined, {
    sleep: async (ms) => void sleeps.push(ms),
  });
  assert.deepEqual(sleeps, [], "404 не повторяется");
  assert.deepEqual(
    first.map((r) => [r.sourceId, r.total, r.added, r.dups, r.error ?? ""]),
    [
      ["a", 2, 2, 0, ""],
      ["b", 1, 1, 1, ""],
      ["bad", 0, 0, 0, "HTTP 404 https://bad/rss"],
    ],
  );
  const again = await collect(db, cfg, fetchFeed, new Set(["a"]));
  assert.equal(again[0].added, 0);
  const copy = db.prepare("SELECT status, dup_of FROM candidates WHERE source_id = 'b'").get() as {
    status: string;
    dup_of: number;
  };
  assert.equal(copy.status, "dup");
  assert.ok(copy.dup_of);
});

test("сбор: 503 и сеть повторяются одним проходом по упавшим лентам, в журнале итог", async () => {
  const db = openState(":memory:");
  const calls: string[] = [];
  const sleeps: number[] = [];
  let outage = 2; // первые два прохода источник отвечает 503
  const flaky = async (url: string) => {
    calls.push(url);
    if (url === "https://bad/rss") throw new Error(`fetch ${url}: getaddrinfo EAI_AGAIN`);
    if (url === "https://b/rss" && outage > 0) {
      outage--;
      throw new Error(`HTTP 503 ${url}`);
    }
    return fetchFeed(url);
  };
  const res = await collect(db, cfg, flaky, undefined, {
    sleep: async (ms) => void sleeps.push(ms),
  });
  assert.deepEqual(sleeps, [30_000, 90_000]);
  assert.deepEqual(
    res.map((r) => [r.sourceId, r.attempts, r.error ?? ""]),
    [
      ["a", 1, ""],
      ["b", 3, ""],
      ["bad", 3, "fetch https://bad/rss: getaddrinfo EAI_AGAIN"],
    ],
  );
  assert.equal(calls.filter((u) => u === "https://a/rss").length, 1);
  const logged = db.prepare("SELECT source_id, error FROM feed_runs ORDER BY id").all() as {
    source_id: string;
    error: string | null;
  }[];
  assert.deepEqual(
    logged.map((r) => [r.source_id, r.error !== null]),
    [
      ["a", false],
      ["b", false],
      ["bad", true],
    ],
  );
  assert.deepEqual(feedErrorStats(res), {
    feed_errors: 1,
    feed_error_codes: { net: 1 },
    feed_retried_ok: 1,
    feed_failed: ["bad"],
  });
});

test("сбор: retryDelaysMs [] выключает повторы", async () => {
  const db = openState(":memory:");
  const noRetry = { ...cfg, collect: { ...cfg.collect, retryDelaysMs: [] } };
  let n = 0;
  const res = await collect(
    db,
    noRetry,
    async (url) => {
      n++;
      throw new Error(`HTTP 503 ${url}`);
    },
    undefined,
    { sleep: async () => assert.fail("пауза без повторов") },
  );
  assert.equal(n, 3);
  assert.deepEqual(feedErrorStats(res).feed_error_codes, { "503": 3 });
  // Упавшие ленты названы поимённо и отсортированы: по этому списку разбирают, бьётся ли
  // отказ по конкретным источникам или по всем сразу.
  assert.deepEqual(feedErrorStats(res).feed_failed, ["a", "b", "bad"]);
});

test("сбор: второй паузы нет, если после первого повтора повторять нечего", async () => {
  const db = openState(":memory:");
  const sleeps: number[] = [];
  const seen = new Map<string, number>();
  const res = await collect(
    db,
    cfg,
    async (url) => {
      const n = (seen.get(url) ?? 0) + 1;
      seen.set(url, n);
      if (url === "https://b/rss" && n === 1) throw new Error(`HTTP 503 ${url}`);
      if (url === "https://bad/rss")
        throw new Error(n === 1 ? `HTTP 502 ${url}` : `HTTP 404 ${url}`);
      return fetchFeed(url);
    },
    undefined,
    { sleep: async (ms) => void sleeps.push(ms) },
  );
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(
    res.map((r) => [r.sourceId, r.attempts, r.error ?? ""]),
    [
      ["a", 1, ""],
      ["b", 2, ""],
      ["bad", 2, "HTTP 404 https://bad/rss"],
    ],
  );
});

test("повтор и код ошибки ленты", () => {
  assert.ok(retryable("HTTP 503 https://x"));
  assert.ok(retryable("HTTP 429 https://x"));
  assert.ok(retryable("fetch https://x: The operation was aborted due to timeout"));
  assert.ok(!retryable("HTTP 404 https://x"));
  assert.ok(!retryable("Unexpected close tag"));
  assert.equal(errorCode("HTTP 503 https://x"), "503");
  assert.equal(errorCode("fetch https://x: reset"), "net");
  assert.equal(errorCode("Unexpected close tag"), "parse");
});

test("состояние: миграции идемпотентны", () => {
  const db = openState(":memory:");
  const n = db.prepare("SELECT count(*) AS n FROM _migrations").get() as { n: number };
  assert.equal(n.n, 8);
});

test("сбор: статья, сохранённая с «&amp;» в адресе, второй раз не приходит", async () => {
  const db = openState(":memory:");
  const atom = async () =>
    `<feed><entry><title>A</title><link href="https://ex.com/p?a=1&amp;b=2"/><summary>${TEXT}</summary></entry>` +
    `<entry><title>B</title><link href="https://ex.com/p?a=1&amp;b=3"/><summary>другое</summary></entry></feed>`;
  await collect(db, cfg, atom, new Set(["a"]));
  // Так адрес и ключ выглядели до toolkit 0.29.
  const old = "https://ex.com/p?a=1&amp;b=2";
  db.prepare("UPDATE candidates SET url = ?, url_hash = ? WHERE url LIKE '%b=2'").run(
    old,
    urlHash(old),
  );
  const again = await collect(db, cfg, atom, new Set(["a"]));
  assert.equal(again[0].total, 2);
  assert.equal(again[0].added, 0);
});
