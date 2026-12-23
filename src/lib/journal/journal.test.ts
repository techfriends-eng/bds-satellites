import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { openState } from "../store/db.ts";
import { createJournal } from "./journal.ts";

const cfg = parseSiteConfig(`
site: {id: bds, domain: bigdataschool.ru}
mode: offers
select: {keywords: [airflow]}
`);

/** Что записано в sat.runs.error при такой сводке такта. */
async function runError(stats: Record<string, unknown>, error: string | null = null) {
  const journal = createJournal(openState(":memory:"), cfg, "tick");
  Object.assign(journal.stats, stats);
  let written: unknown;
  await journal.close(async (_sql, params) => void (written = params[4]), 0, error);
  return written;
}

test("упали все ленты: такт в sat.runs с ошибкой, её видит сторож sat_last", async () => {
  const down = { feeds: 18, feed_errors: 18, feed_error_codes: { "503": 18 } };
  assert.equal(await runError(down), 'сбор: упали все ленты (18), коды {"503":18}');
  assert.match(String(await runError(down, "потолок")), /все ленты .*; потолок$/);
});

test("часть лент упала или сбора в такте не было: ошибки нет", async () => {
  assert.equal(await runError({ feeds: 18, feed_errors: 17 }), null);
  assert.equal(await runError({ feeds: 0, feed_errors: 0 }), null);
  assert.equal(await runError({}), null);
  assert.equal(await runError({}, "сбой"), "сбой");
});
