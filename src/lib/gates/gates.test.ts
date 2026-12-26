import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import { BudgetExceeded, type Llm, type Stage } from "../llm/client.ts";
import { sweepExhausted, standStuck } from "../pipeline.ts";
import { checkDraft, fixesLeft } from "../stand/check.ts";
import { openState } from "../store/db.ts";
import { loadStyle } from "../style/rules.ts";
import { images, links, sourceLinked, sourceNumbers, sourceUse, uniqueness } from "./checks.ts";
import {
  align,
  aligned,
  finish,
  gate,
  issuesOf,
  REWORK_ISSUE,
  reviseOnce,
  revisionsDone,
  rework,
  selfDismissed,
  type GateDeps,
} from "./run.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const cfg = parseSiteConfig(
  "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\nstand: {images: [apache/kafka:4.3.2]}\n",
);
cfg.stand.base = mkdtempSync(join(tmpdir(), "stand-")); // на хосте автопроверок /var/lib недоступен
const pre = (lang: string, body: string) =>
  `<pre class="EnlighterJSRAW" data-enlighter-language="${lang}">${body}</pre>`;

test("образы: тег не из кэша и latest — провал, свой репозиторий без кэша — ок", () => {
  const files = new Map([
    [
      "compose.yaml",
      "# compose.yaml\nservices:\n  k:\n    image: apache/kafka:4.0.0\n  p:\n    image: postgres:16.4\n  r:\n    image: redis:latest\n",
    ],
  ]);
  const r = images(files, cfg);
  assert.equal(r.ok, false);
  assert.match(r.detail, /apache\/kafka:4\.0\.0 вместо apache\/kafka:4\.3\.2/);
  assert.match(r.detail, /redis:latest без точного тега/);
  assert.ok(!r.detail.includes("postgres"));
});

test("образы: комментарий после тега не прячет образ от проверки", () => {
  const r = images(new Map([["compose.yaml", "    image: apache/kafka:latest  # брокер\n"]]), cfg);
  assert.equal(r.ok, false);
});

test("ссылки: исходник обязателен, мёртвая внешняя — провал, свои не проверяются", async () => {
  const html =
    '<a href="https://src/a">о</a><a href="https://dead/x">д</a><a href="https://kafka-school.ru/courses/x/">к</a>';
  const seen: string[] = [];
  const r = await links(html, "https://src/a", "kafka-school.ru", async (u) => {
    seen.push(u);
    return u.includes("dead") ? 404 : 200;
  });
  assert.equal(r.ok, false);
  assert.equal(r.detail, "https://dead/x → 404");
  assert.deepEqual(seen, ["https://src/a", "https://dead/x"]);
});

test("уникальность: копия исходника — провал, другой текст — ок", () => {
  const text = "раз два три четыре пять шесть семь восемь девять десять";
  assert.equal(uniqueness(`<p>${text}</p>`, { src: text }, 0.15).ok, false);
  assert.equal(
    uniqueness(`<p>${text}</p>`, { src: "совсем другой текст про spark без общих слов" }, 0.15).ok,
    true,
  );
});

function setup(html: string) {
  const base = mkdtempSync(join(tmpdir(), "sat-"));
  const dir = join(base, "s1");
  mkdirSync(join(dir, ".work"), { recursive: true });
  writeFileSync(join(dir, "s1.html"), html);
  writeFileSync(join(dir, "s1_meta.md"), "# m\n");
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: true, results: {} }));
  writeFileSync(
    join(dir, ".work", "research.json"),
    JSON.stringify({ source: "", docs: "док", plan: { key: "KRaft" } }),
  );
  const db = openState(":memory:");
  db.prepare(
    "INSERT INTO candidates (id, url_hash, url, source_id, kind, title, fetched_at, status) VALUES (5, 'h', 'https://src/a', 's', 'blog', 't', 'x', 'ran')",
  ).run();
  db.prepare("INSERT INTO drafts (candidate_id, dir, created) VALUES (5, ?, 'x')").run(dir);
  return { db, dir };
}

function deps(db: ReturnType<typeof openState>, answers: Partial<Record<Stage, string>>): GateDeps {
  const llm: Llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async (stage) => answers[stage] ?? "",
  };
  return {
    db,
    cfg,
    llm,
    style: loadStyle(join(ROOT, "style")),
    promptDirs: [join(ROOT, "prompts")],
    lintPy: join(ROOT, "lint", "sat_lint.py"),
    head: async () => 200,
  };
}

test("серьёзность ставит код по типу замечания, оценка модели не учитывается", async () => {
  const html = `<p>лид</p>\n${pre("bash", "# run.sh\necho")}\n<!-- output run.sh -->\n${pre("generic", "ok")}`;
  const { db, dir } = setup(html);
  const issues = [
    { kind: "broader_than_measured", severity: "high", quote: "q", problem: "шире замера" },
    { kind: "outdated", severity: "high", quote: "q", problem: "старая версия" },
    { kind: "prep_mention", severity: "high", quote: "q", problem: "подготовка статьи" },
    { kind: "source_detail", severity: "high", quote: "q", problem: "деталь исходника" },
    { kind: "minor", quote: "q", problem: "мелочь" },
  ];
  const rep = await gate(
    deps(db, { review: JSON.stringify({ issues }) }),
    { candidate_id: 5, dir },
    "s1",
  );
  assert.deepEqual(
    rep.review.map((i) => i.severity),
    ["medium", "medium", "medium", "medium", "low"],
  );
  assert.equal(rep.checks.review.ok, true);
  assert.equal(rep.checks.review.detail, "замечаний 5, high 0");

  const bad = [
    { kind: "output_mismatch", quote: "q", problem: "против вывода" },
    { kind: "other", severity: "low", quote: "q", problem: "чужой тип" },
  ];
  const rep2 = await gate(
    deps(db, { review: JSON.stringify({ issues: bad }) }),
    { candidate_id: 5, dir },
    "s1",
  );
  assert.deepEqual(
    rep2.review.map((i) => i.severity),
    ["high", "high"],
  );
  assert.equal(rep2.checks.review.ok, false);
});

test("проверка: подписка занята на переспросе — потолок наверх, а не ложные high", async () => {
  const html = `<p>лид</p>\n${pre("bash", "# run.sh\necho")}\n<!-- output run.sh -->\n${pre("generic", "ok")}`;
  const { db, dir } = setup(html);
  const first = { issues: [{ quote: "q", problem: "без типа" }] };
  const d = deps(db, {});
  let n = 0;
  d.llm.ask = async () => {
    if (n++ === 0) return JSON.stringify(first);
    throw new BudgetExceeded("подписка Claude занята: неделя");
  };
  await assert.rejects(gate(d, { candidate_id: 5, dir }, "s1"), BudgetExceeded);
});

test("проверка: verdict ok и «оставить как есть» не валят, без типа — переспрос", async () => {
  const html = `<p>лид</p>\n${pre("bash", "# run.sh\necho")}\n<!-- output run.sh -->\n${pre("generic", "ok")}`;
  const { db, dir } = setup(html);
  rmSync(join(dir, ".work", "run.json")); // без листа фактов: первый вызов модели — сама проверка
  const first = {
    issues: [
      { kind: "output_mismatch", verdict: "ok", quote: "q", problem: "это согласуется с выводом" },
      { kind: "unsupported_fact", quote: "q", problem: "верно", fix: "Оставить как есть." },
      { quote: "q", problem: "скорее нюанс про один клиент" },
      { quote: "q", problem: "в тексте 24 кадра, в выводе 25" },
      { kind: "output_mismatch", verdict: "error", quote: "q", problem: "в тексте 3, в выводе 5" },
    ],
  };
  const second = {
    issues: [
      { i: 2, kind: "broader_than_measured", verdict: "ok" },
      { i: 3, kind: "output_mismatch", verdict: "error" },
    ],
  };
  const answers = [JSON.stringify(first), JSON.stringify(second)];
  const d = deps(db, {});
  const asked: string[] = [];
  d.llm.ask = async (_stage, _system, user) => {
    asked.push(String(user));
    return answers.shift() ?? "";
  };
  const rep = await gate(d, { candidate_id: 5, dir }, "s1", true);
  assert.equal(asked.length, 2, "один переспрос");
  assert.match(asked[1], /скорее нюанс/);
  assert.ok(!asked[1].includes("в тексте 3"), "замечание с типом не переспрашивается");
  assert.deepEqual(
    rep.review.map((i) => i.severity),
    ["none", "none", "none", "high", "high"],
  );
  assert.equal(rep.checks.review.detail, "замечаний 5, high 2, снято самой проверкой 3");
});

test("selfDismissed: «оставить» без поворота — снято, с «однако» — нет", () => {
  assert.equal(
    selfDismissed({ severity: "", quote: "", problem: "Формулировка допустима." }),
    true,
  );
  assert.equal(
    selfDismissed({
      severity: "",
      quote: "",
      problem: "Это согласуется, однако в тексте 24, а в выводе 25.",
      fix: "Оставить как есть первую часть",
    }),
    false,
  );
  assert.equal(
    selfDismissed({ severity: "", quote: "", problem: "в тексте 24, в выводе 25" }),
    false,
  );
});

test("проверки: линтер оформления и смысловая проверка дают провал, отчёт в .work, статус gate_failed", async () => {
  const html = `<p>KRaft — лид: <code>x y</code> <a href="https://src/a">исходник</a></p>\n${pre("bash", "# run.sh\necho")}\n<!-- output run.sh -->\n${pre("generic", "ok")}`;
  const { db, dir } = setup(html);
  const rep = await gate(
    deps(db, { review: '{"issues": [{"quote": "q", "problem": "p"}]}' }),
    { candidate_id: 5, dir },
    "s1",
  );
  assert.equal(rep.ok, false);
  assert.equal(rep.checks.lint.ok, false);
  assert.match(rep.checks.lint.detail, /Тег code/);
  assert.equal(rep.checks.code_ran.ok, true);
  assert.equal(rep.review[0].severity, "high", "без оценки — high");
  assert.ok(readFileSync(join(dir, ".work", "gates.json"), "utf8").includes('"lint"'));
  const st = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string };
  assert.equal(st.status, "gate_failed");
});

test("правка: вывод возвращается настоящий, смена кода распознаётся", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "настоящий вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: false, checks: {}, review: [] }),
  );
  const fake = `=====FIND ARTICLE=====\n<p>a</p>\n=====REPLACE=====\n<p>b</p>\n=====FIND ARTICLE=====\nнастоящий вывод\n=====REPLACE=====\nвыдуманный\n=====FIND META=====\n# m\n=====REPLACE=====\n# m2`;
  const changed = await reviseOnce(deps(db, { revise: fake }), { candidate_id: 5, dir }, "s1");
  assert.equal(changed, false);
  const out = readFileSync(join(dir, "s1.html"), "utf8");
  assert.ok(out.includes("настоящий вывод") && !out.includes("выдуманный"));
  assert.ok(out.startsWith("<p>b</p>"));
  assert.equal(readFileSync(join(dir, "s1_meta.md"), "utf8"), "# m2\n");
  const code = "=====FIND ARTICLE=====\necho real\n=====REPLACE=====\necho new";
  assert.equal(await reviseOnce(deps(db, { revise: code }), { candidate_id: 5, dir }, "s1"), true);
});

test("правка: потерянная пометка вывода — повтор с замечанием, второй провал виден в ошибке", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: false, checks: {}, review: [] }),
  );
  const lost = `=====FIND ARTICLE=====\n<p>a</p>\n=====REPLACE=====\n<p>b</p>\n=====FIND ARTICLE=====\n<!-- output run.sh -->\n=====REPLACE=====\n`;
  const good = `=====FIND ARTICLE=====\n<p>a</p>\n=====REPLACE=====\n<p>c</p>`;
  const users: string[] = [];
  const d = deps(db, {});
  const answers = [lost, good];
  d.llm.ask = async (_stage, _system, user) => {
    users.push(String(user));
    return answers.shift() ?? lost;
  };
  assert.equal(await reviseOnce(d, { candidate_id: 5, dir }, "s1"), false);
  assert.equal(users.length, 2);
  assert.match(users[1], /места вывода пропали run\.sh/);
  assert.ok(readFileSync(join(dir, "s1.html"), "utf8").startsWith("<p>c</p>"));
  assert.ok(readFileSync(join(dir, ".work", "revise.rejected.html"), "utf8").includes("<p>b</p>"));
  d.llm.ask = async () => lost.replace("<p>a</p>", "<p>c</p>");
  await assert.rejects(
    reviseOnce(d, { candidate_id: 5, dir }, "s1"),
    /места вывода пропали run\.sh/,
  );
});

test("правка: фрагмент не найден дословно — повтор с замечанием, статья не тронута до удачной пары", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\necho real")}`;
  const { db, dir } = setup(html);
  writeFileSync(
    join(dir, ".work", "gates.json"),
    JSON.stringify({ ok: false, checks: {}, review: [] }),
  );
  const miss = "=====FIND ARTICLE=====\n<p>а</p>\n=====REPLACE=====\n<p>b</p>";
  const users: string[] = [];
  const d = deps(db, {});
  const answers = [miss, "=====ARTICLE=====\n<p>b</p>"];
  d.llm.ask = async (_stage, _system, user) => (users.push(String(user)), answers.shift() ?? miss);
  await assert.rejects(reviseOnce(d, { candidate_id: 5, dir }, "s1"), /нет пар/);
  assert.match(users[1], /фрагмента нет в статье дословно/);
  assert.equal(readFileSync(join(dir, "s1.html"), "utf8"), html);
  assert.ok(
    readFileSync(join(dir, ".work", "revise.rejected.txt"), "utf8").includes("=====ARTICLE====="),
  );
});

test("доводка: стенд с прошлого раза не прошёл — прогон заново до правки; потолок правок за все прогоны", async () => {
  const html = `<p>KRaft — лид <a href="https://src/a">исходник</a></p>\n${pre("bash", "# run.sh\necho fixed")}\n${pre("generic", "[[output run.sh]]")}`;
  const { db, dir } = setup(html);
  writeFileSync(
    join(dir, ".work", "run.json"),
    JSON.stringify({ ok: false, log: [], results: {} }),
  );
  const stages: string[] = [];
  const d = deps(db, {});
  d.cfg = parseSiteConfig(
    `site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\nstand: {base: ${join(dir, "runs")}}\n`,
  );
  d.llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async (stage) => (
      stages.push(stage),
      stage === "review" ? '{"issues": [{"severity": "high", "quote": "q", "problem": "p"}]}' : ""
    ),
  };
  const add = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id, cost_usd) VALUES ('x', 'revise', 'm', 5, 0)",
  );
  for (let i = 0; i < cfg.gates.maxRevisionsTotal; i++) add.run();
  assert.equal(await finish(d, { candidate_id: 5, dir }, "s1"), false);
  const run = JSON.parse(readFileSync(join(dir, ".work", "run.json"), "utf8"));
  assert.equal(run.ok, true, "стенд прогнан заново");
  assert.ok(readFileSync(join(dir, "s1.html"), "utf8").includes("fixed"));
  assert.ok(!stages.includes("revise"), "потолок правок исчерпан — переписывания нет");
});

test("ссылки: исходник с utm и слэшем совпадает с чистой ссылкой, 403 робота — не мёртвая", async () => {
  const src =
    "https://habr.com/ru/articles/1101266/?utm_campaign=1101266&utm_source=habrahabr&utm_medium=rss";
  assert.ok(sourceLinked('<a href="https://habr.com/ru/articles/1101266/">x</a>', src));
  assert.ok(sourceLinked('<a href="https://habr.com/ru/articles/1101266">x</a>', src));
  assert.ok(!sourceLinked('<a href="https://habr.com/ru/articles/1101267/">x</a>', src));
  const r = await links(
    '<a href="https://habr.com/ru/articles/1101266/">и</a><a href="https://medium.com/@a">m</a>',
    src,
    "python-school.ru",
    async (u) => (u.includes("medium") ? 403 : 200),
  );
  assert.equal(r.ok, true, r.detail);
});

test("переделка: правка идёт и при чистых проверках, исходник в промпте, потолок за все прогоны не мешает", async () => {
  const html = `<p>KRaft лид <a href="https://src/a">исходник</a></p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "настоящий вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(
    join(dir, ".work", "research.json"),
    JSON.stringify({ source: "ТЕКСТ ИСХОДНИКА", docs: "док", plan: { key: "KRaft" } }),
  );
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: true, log: [], results: {} }));
  const add = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id, cost_usd) VALUES ('x', 'revise', 'm', 5, 0)",
  );
  for (let i = 0; i < cfg.gates.maxRevisionsTotal; i++) add.run();
  const prompts: string[] = [];
  const d = deps(db, {});
  d.llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async (stage, _system, user) => {
      if (stage !== "revise") return '{"issues": []}';
      prompts.push(String(user));
      const n = prompts.length; // каждый круг правит то, что оставил прошлый
      return `=====FIND ARTICLE=====\nлид${"!".repeat(n - 1)} <a\n=====REPLACE=====\nлид${"!".repeat(n)} <a`;
    },
  };
  await rework(d, { candidate_id: 5, dir }, "s1");
  assert.ok(prompts.length >= 1, "правка была, хотя потолок правок исчерпан");
  assert.ok(prompts[0].includes("ТЕКСТ ИСХОДНИКА"));
  assert.ok(prompts[0].includes(REWORK_ISSUE.problem));
  assert.ok(prompts[0].includes("https://src/a"), "адрес исходника в промпте");
  assert.ok(readFileSync(join(dir, "s1.html"), "utf8").includes("настоящий вывод"));
});

test("ссылки: 5xx — повтор, потом пометка без провала; 404 — провал", async () => {
  const seen: string[] = [];
  const head = async (u: string) => {
    seen.push(u);
    return u.includes("busy") ? 503 : u.includes("dead") ? 404 : 200;
  };
  const html = '<p><a href="https://src/a">src</a> <a href="https://github.com/busy">b</a></p>';
  const r = await links(html, "https://src/a", "kafka-school.ru", head);
  assert.equal(r.ok, true, r.detail);
  assert.match(r.detail, /не провал.*busy → 503/);
  assert.equal(seen.filter((u) => u.includes("busy")).length, 2, "один повтор");
  const dead = await links(
    `${html}<a href="https://dead">d</a>`,
    "https://src/a",
    "kafka-school.ru",
    head,
  );
  assert.equal(dead.ok, false);
});

test("ссылки: только идея из исходника — ссылка не нужна, цифры исходника в тексте её требуют", async () => {
  const head = async () => 200;
  assert.equal(sourceUse({}), "facts");
  assert.equal(sourceUse({ source_use: "idea" }), "idea");
  const noLink = "<p>Своя статья о KRaft на Kafka 4.3.2, замер 2026 года.</p>";
  const src = "В посте автор получил 1840 сообщений в секунду и задержку 37 мс на Kafka 4.3.2.";
  assert.equal((await links(noLink, "https://src/a", "kafka-school.ru", head)).ok, false);
  const idea = await links(noLink, "https://src/a", "kafka-school.ru", head, {
    use: "idea",
    text: src,
  });
  assert.equal(idea.ok, true, idea.detail);
  const taken = "<p>Автор получил 1840 сообщений в секунду и 37 мс.</p>";
  const bad = await links(taken, "https://src/a", "kafka-school.ru", head, {
    use: "idea",
    text: src,
  });
  assert.equal(bad.ok, false);
  assert.match(bad.detail, /1840, 37/);
  // Число из своего вывода стенда или из документации — не из исходника.
  const ours =
    '<p>У нас 1840 и 37.</p><pre class="EnlighterJSRAW" data-enlighter-language="generic">1840 msg/s 37 ms</pre>';
  assert.deepEqual(sourceNumbers(ours, src, ""), []);
  assert.deepEqual(sourceNumbers(taken, src, "1840"), ["37"]);
});

test("сверка (ADR 0003): текст правится по выводу, вывод и код заморожены, новый прогон — сверка заново", async () => {
  const html = `<p>Ждём смещение около 30.</p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "offset=1")}`;
  const { db, dir } = setup(html);
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: true, log: [], results: {} }));
  const fix = `=====FIND ARTICLE=====\n<p>Ждём смещение около 30.</p>\n=====REPLACE=====\n<p>Смещение равно 1.</p>\n=====FIND ARTICLE=====\noffset=1\n=====REPLACE=====\noffset=30`;
  const r = await align(deps(db, { align: fix }), { candidate_id: 5, dir }, "s1");
  assert.equal(r.ok, true, r.detail);
  const out = readFileSync(join(dir, "s1.html"), "utf8");
  assert.ok(out.startsWith("<p>Смещение равно 1.</p>"));
  assert.ok(out.includes("offset=1") && !out.includes("offset=30"), "вывод только настоящий");
  assert.equal(aligned(dir), true);
  writeFileSync(
    join(dir, ".work", "run.json"),
    JSON.stringify({ ok: true, log: [1], results: {} }),
  );
  assert.equal(aligned(dir), false, "новый прогон стенда — сверка заново");
});

test("сверка: правка кода не применяется, статья идёт в проверки как есть", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: true, log: [], results: {} }));
  const code = `=====FIND ARTICLE=====\n<p>a</p>\n=====REPLACE=====\n<p>b</p>\n=====FIND ARTICLE=====\necho real\n=====REPLACE=====\necho new`;
  const r = await align(deps(db, { align: code }), { candidate_id: 5, dir }, "s1");
  assert.equal(r.ok, false);
  assert.match(r.detail, /меняет код run\.sh/);
  assert.equal(readFileSync(join(dir, "s1.html"), "utf8"), html);
  assert.equal(aligned(dir), true, "отказ тоже итог: проверки не ждут");
  const none = await align(deps(db, { align: "всё сходится" }), { candidate_id: 5, dir }, "s1");
  assert.deepEqual([none.ok, none.edits], [true, 0]);
});

test("сверка: без своей строки в конфиге — модели и effort правки", () => {
  const c = parseSiteConfig(
    "site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\nllm: {models: {revise: [claude-cli:sonnet, anthropic/claude-sonnet-5.5]}, reasoning: {revise: {effort: medium}}}\n",
  );
  assert.deepEqual(c.llm.models.align, ["claude-cli:sonnet", "anthropic/claude-sonnet-5.5"]);
  assert.deepEqual(c.llm.reasoning.align, { effort: "medium" });
});

test("код упал на стенде, а в статье остался вывод прошлого прогона — провал", async () => {
  const html = `<p>лид</p>\n${pre("bash", "# run.sh\nexit 7")}\n<!-- output run.sh -->\n${pre("generic", "старый вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: false, results: {} }));
  const rep = await gate(deps(db, { review: '{"issues": []}' }), { candidate_id: 5, dir }, "s1");
  assert.deepEqual(rep.checks.code_ran, { ok: false, detail: "код не прошёл стенд" });
  assert.equal(rep.ok, false);
});

test("смысловая проверка: массив без обёртки принимается, другая форма — ошибка, а не PASS", () => {
  const one = { severity: "", quote: "q", problem: "p" };
  assert.deepEqual(issuesOf([one]), [one]);
  assert.deepEqual(issuesOf({ issues: [] }), []);
  for (const bad of [one, { error: "лимит" }, {}, null, { issues: "нет" }])
    assert.throws(() => issuesOf(bad), /нет списка issues/);
});

test("проверка прервана после правки: следующий такт начинает с неё, тема не снимается", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\necho real")}\n<!-- output run.sh -->\n${pre("generic", "вывод")}`;
  const { db, dir } = setup(html);
  const status = () =>
    (db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string }).status;
  const stop = async (from: string, to: string) => {
    db.prepare("UPDATE candidates SET status = 'gate_failed' WHERE id = 5").run();
    writeFileSync(
      join(dir, ".work", "gates.json"),
      JSON.stringify({ ok: false, checks: {}, review: [] }),
    );
    const d = deps(db, {});
    d.exec = () => {
      throw new BudgetExceeded("потолок");
    };
    d.llm.ask = async (stage) => {
      if (stage !== "revise") throw new BudgetExceeded("потолок");
      return `=====FIND ARTICLE=====\n${from}\n=====REPLACE=====\n${to}`;
    };
    await assert.rejects(finish(d, { candidate_id: 5, dir }, "s1"), BudgetExceeded);
    return status();
  };
  assert.equal(await stop("<p>a</p>", "<p>b</p>"), "ran", "текст: сразу к проверкам");
  assert.equal(await stop("echo real", "echo new"), "drafted", "код: сначала стенд");
  let runs = 0;
  const d = deps(db, { review: '{"issues": []}', revise: "" });
  d.exec = () => ({ rc: ++runs ? 7 : 0, out: "boom", seconds: 1 });
  d.llm.ask = async (stage) => {
    if (stage === "fix") return '{"cause": "?", "files": {}}';
    if (stage === "review") return '{"issues": []}';
    throw new BudgetExceeded("потолок");
  };
  await assert.rejects(rework(d, { candidate_id: 5, dir }, "s1"), BudgetExceeded);
  assert.ok(runs > 0, "переделка не верит прогону прежнего кода");
});

test("правка сломала код: число платных вызовов конечно, тема не молчит", async () => {
  const html = `<p>a</p>\n${pre("bash", "# run.sh\nexit 7")}\n<!-- output run.sh -->\n${pre("generic", "вывод")}`;
  const { db, dir } = setup(html);
  writeFileSync(join(dir, ".work", "run.json"), JSON.stringify({ ok: false, results: {} }));
  db.prepare("UPDATE candidates SET status = 'run_failed' WHERE id = 5").run();
  const asked: string[] = [];
  const d = deps(db, {});
  d.exec = () => ({ rc: 7, out: "boom", seconds: 1 });
  d.llm.ask = async (stage) => {
    asked.push(stage);
    db.prepare(
      "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', ?, 'm', 5)",
    ).run(stage);
    return stage === "review" ? '{"issues": []}' : '{"cause": "?", "files": {}}';
  };
  const journal = { stats: {} as Record<string, unknown> };
  const draft = { candidate_id: 5, dir };
  const revised = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', 5)",
  );
  for (let i = 0; i < cfg.gates.maxRevisionsTotal; i++) revised.run();
  for (let tick = 0; tick < 20; tick++) {
    await sweepExhausted({ db, cfg, ids: [], journal }, null);
    if (tick % 2 === 0) await gate(d, draft, "s1");
    else {
      await finish(d, draft, "s1");
      journal.stats = {};
      standStuck({ db, cfg, journal }, 5);
    }
  }
  assert.equal(asked.filter((s) => s === "fix").length, cfg.stand.maxFixes * 3);
  assert.equal(asked.filter((s) => s === "review").length, 0);
  assert.match(String(journal.stats.errors), /починки кончились/);
  const st = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string };
  assert.equal(st.status, "run_failed", "потолок правок выбран, но упал стенд: тема не снята");
  revised.run();
  assert.equal(fixesLeft(db, cfg, 5), cfg.stand.maxFixes * 3, "новая правка даёт новые починки");
});

test("последняя правка прервалась на повторе: тема не снимается, правку доделает такт, но не без конца", async () => {
  const { db, dir, d, draft } = await withoutRunSh("");
  const add = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', 5)",
  );
  for (let i = 0; i < cfg.gates.maxRevisionsTotal - 1; i++) add.run();
  let calls = 0;
  d.llm.ask = async () => {
    if (++calls % 2 === 0) throw new BudgetExceeded("подписка Claude занята: неделя");
    add.run();
    return "не пары замен";
  };
  const journal = { stats: {} as Record<string, unknown> };
  const status = () =>
    (db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string }).status;
  await assert.rejects(finish(d, draft, "s1"), BudgetExceeded);
  await sweepExhausted({ db, cfg, ids: [], journal }, null);
  assert.equal(status(), "gate_failed", "потолок выбран оборванной правкой");
  assert.ok(existsSync(join(dir, ".work", "revise.cut")));
  for (let i = 0; i < 5 && status() !== "rejected"; i++) {
    await assert.rejects(finish(d, draft, "s1"), BudgetExceeded);
    await sweepExhausted({ db, cfg, ids: [], journal }, null);
  }
  assert.equal(status(), "rejected");
  assert.equal(revisionsDone(db, 5), cfg.gates.maxRevisionsTotal + 2);
});

test("черновик без run.sh с выбранным потолком правок снимается: чинить на стенде нечего", async () => {
  const html = `<p>a</p>\n${pre("bash", "# demo.sh\necho real")}\n<!-- output demo.sh -->\n${pre("generic", "вывод")}`;
  const { db, dir } = setup(html);
  assert.equal(await checkDraft(deps(db, {}), { candidate_id: 5, dir }, "s1"), false);
  const revised = db.prepare(
    "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', 'revise', 'm', 5)",
  );
  for (let i = 0; i < cfg.gates.maxRevisionsTotal; i++) revised.run();
  assert.equal(await gate(deps(db, {}), { candidate_id: 5, dir }, "s1").then((r) => r.ok), false);
  const journal = { stats: {} as Record<string, unknown> };
  await sweepExhausted({ db, cfg, ids: [], journal }, null);
  const st = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string };
  assert.equal(st.status, "rejected");
  assert.equal((journal.stats.dropped as unknown[]).length, 1);
});

/** Тема без run.sh, как её видит такт: стенд запускать нечего, проверки не пройдены. */
async function withoutRunSh(answer: string) {
  const html = `<p>a</p>\n${pre("python", "# demo.py\nprint(1)")}\n<p>b</p>`;
  const { db, dir } = setup(html);
  const draft = { candidate_id: 5, dir };
  const asked: string[] = [];
  const d = deps(db, {});
  d.exec = () => ({ rc: 0, out: "stand ok", seconds: 1 });
  d.llm.ask = async (stage, _system, user) => {
    asked.push(`${stage} ${String(user).includes("нет блока run.sh")}`);
    db.prepare(
      "INSERT INTO llm_calls (at, stage, model, candidate_id) VALUES ('x', ?, 'm', 5)",
    ).run(stage);
    return stage === "revise" ? answer : '{"issues": []}';
  };
  await checkDraft(d, draft, "s1");
  const report = await gate(d, draft, "s1");
  assert.equal(report.checks.code_ran.detail, "нет блока run.sh");
  return { db, dir, d, draft, asked };
}

test("тема без run.sh: правка добавляет его, код идёт на стенд", async () => {
  const add = `=====FIND ARTICLE=====\n<p>b</p>\n=====REPLACE=====\n${pre("bash", "# run.sh\npython demo.py")}\n${pre("generic", "[[output run.sh]]")}\n<p>b</p>\n`;
  const { dir, d, draft, asked } = await withoutRunSh(add);
  await finish(d, draft, "s1");
  assert.equal(asked[0], "revise true", "модель видит, чего не хватает");
  const run = JSON.parse(readFileSync(join(dir, ".work", "run.json"), "utf8")) as { ok: boolean };
  assert.equal(run.ok, true);
  assert.match(
    readFileSync(join(dir, "s1.html"), "utf8"),
    /<!-- output run.sh -->\n<pre[^>]*>stand ok/,
  );
});

test("тема без run.sh: правка без него не принимается, счётчик растёт, тема снимается", async () => {
  const { db, dir, d, draft, asked } = await withoutRunSh(
    "=====FIND ARTICLE=====\n<p>b</p>\n=====REPLACE=====\n<p>c</p>\n",
  );
  const before = readFileSync(join(dir, "s1.html"), "utf8");
  const journal = { stats: {} as Record<string, unknown> };
  for (let tick = 0; tick < 10; tick++) {
    await sweepExhausted({ db, cfg, ids: [], journal }, null);
    const { status } = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as {
      status: string;
    };
    if (status === "rejected") break;
    await assert.rejects(finish(d, draft, "s1"), /правка не принята.*нет блока run\.sh/);
  }
  assert.equal((journal.stats.dropped as unknown[]).length, 1);
  assert.ok(asked.length <= cfg.gates.maxRevisionsTotal + 1);
  assert.equal(readFileSync(join(dir, "s1.html"), "utf8"), before);
});

test("правка, которая добавляет run.sh, не вправе потерять остальной код", async () => {
  const swap = `=====FIND ARTICLE=====\n${pre("python", "# demo.py\nprint(1)")}\n=====REPLACE=====\n${pre("bash", "# run.sh\necho 1")}\n`;
  const { d, draft } = await withoutRunSh(swap);
  await assert.rejects(reviseOnce(d, draft, "s1"), /пропали demo\.py/);
});

test("ссылки: адрес с & запрашивается настоящим, таймаут не считается мёртвой ссылкой", async () => {
  const html = '<a href="https://src/a">и</a><a href="https://x/?a=1&amp;b=2">x</a>';
  const seen: string[] = [];
  const timeout = Object.assign(new Error("timed out"), { name: "TimeoutError" });
  const slow = await links(html, "https://src/a", "kafka-school.ru", async (u) => {
    seen.push(u);
    if (u.includes("x/")) throw timeout;
    return 200;
  });
  assert.deepEqual(seen, ["https://src/a", "https://x/?a=1&b=2", "https://x/?a=1&b=2"]);
  assert.equal(slow.ok, true);
  assert.match(slow.detail, /не провал.*timed out/);
  const gone = await links(html, "https://src/a", "kafka-school.ru", async (u) => {
    if (u.includes("x/")) throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    return 200;
  });
  assert.equal(gone.ok, false, "домена нет — ссылка мёртвая");
});
