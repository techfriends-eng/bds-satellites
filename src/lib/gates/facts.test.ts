import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { BudgetExceeded, type Llm } from "../llm/client.ts";
import { render } from "../prompts/render.ts";
import { openState } from "../store/db.ts";
import { cachedFacts, factSheet, formatFacts } from "./facts.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const HEAD =
  "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\n";
const cfg = parseSiteConfig(`${HEAD}stand: {images: [apache/kafka:4.3.2]}\n`);
const pre = (lang: string, body: string) =>
  `<pre class="EnlighterJSRAW" data-enlighter-language="${lang}">${body}</pre>`;

function setup(run: object) {
  const dir = join(mkdtempSync(join(tmpdir(), "sat-")), "s1");
  mkdirSync(join(dir, ".work"), { recursive: true });
  writeFileSync(join(dir, "s1.html"), `<p>лид</p>\n${pre("bash", "# run.sh\necho 24")}`);
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify(run));
  return dir;
}

function deps(answer: string) {
  const calls: string[] = [];
  const llm: Llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async (stage, _s, user) => (calls.push(`${stage}:${user}`), answer),
  };
  return { calls, d: { db: openState(":memory:"), cfg, llm, promptDirs: [join(ROOT, "prompts")] } };
}

const ANSWER = JSON.stringify({
  facts: [
    {
      id: "F1",
      file: "run.sh",
      what: "кадров в stacktrace",
      value: "24",
      how: "сосчитал строки at",
    },
    { file: "run.sh", what: "версия Kafka", value: "4.3.2", version: "apache/kafka:4.3.2" },
  ],
  not_shown: ["сжатие ISR не зафиксировано"],
});

test("лист фактов: один вызов на прогон, кэш до нового прогона", async () => {
  const dir = setup({ ok: true, results: { "run.sh": { rc: 0, out: "frames=24" } } });
  const { calls, d } = deps(ANSWER);
  const a = await factSheet(d, { candidate_id: 5, dir }, "s1");
  assert.equal(a.ok, true);
  assert.deepEqual(
    a.facts.map((f) => [f.id, f.value]),
    [
      ["F1", "24"],
      ["F2", "4.3.2"],
    ],
  );
  assert.equal(calls.length, 1);
  assert.match(calls[0], /^facts:/);
  assert.match(calls[0], /frames=24/);
  assert.match(calls[0], /# run\.sh/);
  await factSheet(d, { candidate_id: 5, dir }, "s1");
  assert.equal(calls.length, 1, "второй раз из кэша");
  writeFileSync(
    join(dir, ".work", "run.json"),
    JSON.stringify({ ok: true, results: { "run.sh": { rc: 0, out: "frames=25" } } }),
  );
  assert.equal(cachedFacts(dir), null, "новый прогон — лист устарел");
  await factSheet(d, { candidate_id: 5, dir }, "s1");
  assert.equal(calls.length, 2);
});

test("лист фактов: стенд не прошёл — без вызова; мусор в ответе — пустой лист", async () => {
  const failed = setup({ ok: false, results: {} });
  const one = deps(ANSWER);
  const s = await factSheet(one.d, { candidate_id: 5, dir: failed }, "s1");
  assert.equal(s.ok, false);
  assert.equal(one.calls.length, 0);
  const dir = setup({ ok: true, results: { "run.sh": { rc: 0, out: "x" } } });
  const bad = await factSheet(deps("не json").d, { candidate_id: 5, dir }, "s1");
  assert.equal(bad.ok, false);
  assert.match(formatFacts(bad), /листа фактов нет/);
  assert.ok(JSON.parse(readFileSync(join(dir, ".work", "facts.json"), "utf8")).run);
});

test("лист фактов: подписка занята — потолок наверх, лист не пишется", async () => {
  const dir = setup({ ok: true, results: { "run.sh": { rc: 0, out: "x" } } });
  const { d } = deps(ANSWER);
  d.llm.ask = async () => {
    throw new BudgetExceeded("подписка Claude занята: неделя");
  };
  await assert.rejects(factSheet(d, { candidate_id: 5, dir }, "s1"), BudgetExceeded);
  assert.equal(existsSync(join(dir, ".work", "facts.json")), false);
});

test("лист фактов: формат для промптов и подстановка в align, revise, review", async () => {
  const dir = setup({ ok: true, results: { "run.sh": { rc: 0, out: "frames=24" } } });
  const text = formatFacts(await factSheet(deps(ANSWER).d, { candidate_id: 5, dir }, "s1"));
  assert.match(text, /^F1 \| run\.sh \| кадров в stacktrace \| 24 \| как: сосчитал строки at$/m);
  assert.match(text, /версия: apache\/kafka:4\.3\.2/);
  assert.match(text, /Прогон НЕ показал:\n- сжатие ISR не зафиксировано/);
  for (const name of ["align", "revise", "review"]) {
    const { user } = render([join(ROOT, "prompts")], name, cfg, { facts: text });
    assert.ok(user.includes("F1 | run.sh"), name);
  }
});

test("лист фактов: без своей строки в конфиге — модели и effort проверки", () => {
  const c = parseSiteConfig(
    `${HEAD}llm: {models: {review: [claude-cli:sonnet, anthropic/claude-sonnet-5.5]}, reasoning: {review: {effort: medium}}}\n`,
  );
  assert.deepEqual(c.llm.models.facts, ["claude-cli:sonnet", "anthropic/claude-sonnet-5.5"]);
  assert.deepEqual(c.llm.reasoning.facts, { effort: "medium" });
});
