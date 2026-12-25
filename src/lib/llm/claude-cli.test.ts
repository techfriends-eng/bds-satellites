import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  LimitReached,
  spawnRun,
  CLI_DEFAULTS,
  createClaudeCli,
  parseStream,
  subscriptionAllows,
  windowsOf,
  worstStatus,
  type CliRun,
  type Limits,
} from "./claude-cli.ts";

const NOW = 1_794_800_000;
const H = 3600;

/** Вывод `claude -p --output-format stream-json --verbose`, как его дал CLI 2.1.326 (17.11). */
function stream(o: {
  five?: number;
  week?: number;
  weekLeftH?: number;
  text?: string;
  stop?: string;
}) {
  const lines = [
    { type: "system", subtype: "init" },
    { type: "assistant", message: {} },
    {
      type: "rate_limit_event",
      rate_limit_info: {
        status: "allowed",
        unifiedWindows: {
          five_hour: { utilization: o.five ?? 0.1, resetsAt: NOW + 2 * H, status: "allowed" },
          seven_day: {
            utilization: o.week ?? 0.1,
            resetsAt: NOW + (o.weekLeftH ?? 100) * H,
            status: "allowed",
          },
        },
      },
    },
    {
      type: "result",
      subtype: "success",
      is_error: false,
      result: o.text ?? "ответ",
      stop_reason: o.stop ?? "end_turn",
      total_cost_usd: 0.09,
      usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 600,
        cache_read_input_tokens: 0,
        output_tokens: 4,
      },
      modelUsage: { "claude-sonnet-5-5": {} },
    },
  ];
  return lines.map((l) => JSON.stringify(l)).join("\n") + "\n";
}

test("parseStream: текст, модель, токены, лимиты; max_tokens — обрезан; ошибка — исключение", () => {
  const r = parseStream(stream({ five: 0.41, week: 0.18 }), "sonnet", NOW);
  assert.equal(r.text, "ответ");
  assert.equal(r.model, "claude-sonnet-5-5");
  assert.equal(r.usage.promptTokens, 602);
  assert.equal(r.usage.completionTokens, 4);
  assert.equal(r.usage.costUsd, 0);
  assert.equal(r.truncated, false);
  assert.equal(r.limits?.fiveHour?.utilization, 0.41);
  assert.equal(r.limits?.sevenDay?.utilization, 0.18);
  assert.equal(parseStream(stream({ stop: "max_tokens" }), "sonnet", NOW).truncated, true);
  const err = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: true,
    result: "лимит",
  });
  assert.throws(() => parseStream(err, "sonnet", NOW), /лимит/);
  assert.throws(() => parseStream("мусор\n", "sonnet", NOW), /нет result/);
});

function limits(five: number, week: number, weekLeftH: number, status = "allowed"): Limits {
  return {
    status,
    fiveHour: { utilization: five, resetsAt: NOW + H },
    sevenDay: { utilization: week, resetsAt: NOW + weekLeftH * H },
    at: NOW,
  };
}

test("подписка: порог 5 ч, темп недели, последние сутки — порог выше", () => {
  const o = CLI_DEFAULTS;
  assert.equal(subscriptionAllows(undefined, NOW, o).ok, false);
  assert.equal(subscriptionAllows(limits(0.1, 0.1, 100, "rejected"), NOW, o).ok, false);
  assert.equal(subscriptionAllows(limits(0.29, 0.1, 100), NOW, o).ok, true);
  assert.match(subscriptionAllows(limits(0.41, 0.1, 100), NOW, o).why, /41 %, порог 30 %/);
  // Прошло 68 ч из 168 — темп ≈ 40 %: неделя 50 % его опережает
  assert.match(subscriptionAllows(limits(0.1, 0.5, 100), NOW, o).why, /темп 40 %/);
  assert.equal(subscriptionAllows(limits(0.1, 0.35, 100), NOW, o).ok, true);
  // Последние сутки: порог 5 ч 60 %, темп недели не проверяется
  assert.equal(subscriptionAllows(limits(0.5, 0.99, 20), NOW, o).ok, true);
  assert.equal(subscriptionAllows(limits(0.65, 0.5, 20), NOW, o).ok, false);
});

test("подписка без окна 5 ч (Ultra): проверяется только темп недели", () => {
  const o = CLI_DEFAULTS;
  const week = (u: number, weekLeftH: number): Limits => ({
    status: "allowed",
    sevenDay: { utilization: u, resetsAt: NOW + weekLeftH * H },
    at: NOW,
  });
  assert.equal(subscriptionAllows(week(0.03, 100), NOW, o).ok, true);
  assert.match(subscriptionAllows(week(0.5, 100), NOW, o).why, /темп 40 %/);
  // Событие без окон (kafka 11.12 18:00, offers 12.12 02:29): решает статус
  const none: Limits = { status: "allowed", at: NOW };
  assert.deepEqual(subscriptionAllows(none, NOW, o), { ok: true, why: "" });
  assert.equal(subscriptionAllows({ status: "allowed_warning", at: NOW }, NOW, o).ok, false);
  // Только окно 5 ч: проверяется порог 5 ч
  const five = (u: number): Limits => ({
    status: "allowed",
    fiveHour: { utilization: u, resetsAt: NOW + H },
    at: NOW,
  });
  assert.equal(subscriptionAllows(five(0.1), NOW, o).ok, true);
  assert.match(subscriptionAllows(five(0.5), NOW, o).why, /50 %, порог 30 %/);
});

test("windowsOf: плоская форма SDKRateLimitInfo, недельные разновидности, проценты", () => {
  const flat = windowsOf({
    status: "allowed",
    rateLimitType: "seven_day",
    utilization: 0.2,
    resetsAt: NOW + H,
  });
  assert.equal(flat.sevenDay?.utilization, 0.2);
  assert.equal(flat.fiveHour, undefined);
  const sonnet = windowsOf({
    rateLimitType: "seven_day_sonnet",
    utilization: 17,
    resetsAt: NOW + H,
  });
  assert.equal(sonnet.sevenDay?.utilization, 0.17);
  const five = windowsOf({ rateLimitType: "five_hour", utilization: 0.3, resetsAt: NOW + H });
  assert.equal(five.fiveHour?.utilization, 0.3);
  assert.equal(
    windowsOf({ rateLimitType: "overage", utilization: 0.9, resetsAt: NOW }).sevenDay,
    undefined,
  );
  const nested = windowsOf({
    unifiedWindows: { seven_day_opus: { utilization: 0.4, resetsAt: NOW + H } },
  });
  assert.equal(nested.sevenDay?.utilization, 0.4);
});

test("parseStream: окна из нескольких событий копятся", () => {
  const ev = (info: object) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  const out = [
    ev({
      status: "allowed",
      rateLimitType: "seven_day",
      utilization: 0.2,
      resetsAt: NOW + 100 * H,
    }),
    ev({ status: "allowed", rateLimitType: "five_hour", utilization: 0.1, resetsAt: NOW + H }),
    res,
  ].join("\n");
  const l = parseStream(out, "haiku", NOW).limits;
  assert.equal(l?.sevenDay?.utilization, 0.2);
  assert.equal(l?.fiveHour?.utilization, 0.1);
  assert.equal(l?.raw?.rateLimitType, "five_hour");
});

test("claude-cli: успешный ответ без события лимитов — статус allowed, повторной пробы нет", async () => {
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  let n = 0;
  const run: CliRun = async () => {
    n++;
    return { code: 0, stdout: res + "\n", stderr: "" };
  };
  const cli = createClaudeCli(CLI_DEFAULTS, null, {}, run, () => NOW);
  assert.deepEqual(await cli.allowed(), { ok: true, why: "" });
  await cli.allowed();
  assert.equal(n, 1);
});

test("claude-cli: проба при пустых сведениях, лимиты в файл, вызов изолирован", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sat-cli-test-"));
  const file = join(dir, "claude-limits.json");
  const calls: { args: string[]; input: string; cwd: string; max?: string }[] = [];
  const run: CliRun = async (args, input, { cwd, env }) => {
    calls.push({ args, input, cwd, max: env.CLAUDE_CODE_MAX_OUTPUT_TOKENS });
    return { code: 0, stdout: stream({ five: 0.1, week: 0.1 }), stderr: "" };
  };
  let now = NOW;
  const cli = createClaudeCli(CLI_DEFAULTS, file, {}, run, () => now);
  assert.deepEqual(await cli.allowed(), { ok: true, why: "" });
  assert.equal(calls.length, 1, "проба");
  assert.equal(calls[0].args[calls[0].args.indexOf("--model") + 1], "haiku");
  assert.equal((JSON.parse(readFileSync(file, "utf8")) as Limits).fiveHour?.utilization, 0.1);
  // Свежие сведения — без пробы
  await cli.allowed();
  assert.equal(calls.length, 1);
  const r = await cli.ask("sonnet", "система", "вопрос", "medium", 64_000);
  assert.equal(r.text, "ответ");
  const a = calls[1].args;
  for (const flag of ["--tools", "--setting-sources"]) assert.equal(a[a.indexOf(flag) + 1], "");
  assert.ok(a.includes("--no-session-persistence"));
  assert.equal(a[a.indexOf("--effort") + 1], "medium");
  assert.equal(calls[1].input, "вопрос");
  assert.equal(calls[1].max, "64000", "статья длиннее умолчания CLI (32 000 с рассуждением)");
  assert.equal(calls[0].max, undefined, "пробе потолок не нужен");
  // Новый процесс читает файл: проба не нужна, пока сведения моложе 15 мин
  now += 10 * 60;
  const again = createClaudeCli(CLI_DEFAULTS, file, {}, run, () => now);
  await again.allowed();
  assert.equal(calls.length, 2);
  now += 10 * 60;
  await again.allowed();
  assert.equal(calls.length, 3, "устарело — проба");
});

test("parseStream: CLI продолжил обрезанный ответ — весь текст и truncated, а не последний кусок", () => {
  const part = (id: string, text: string) =>
    JSON.stringify({ type: "assistant", message: { id, content: [{ type: "text", text }] } });
  const more = JSON.stringify({ type: "user", message: { role: "user", content: [] } });
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "конец",
    stop_reason: "end_turn",
  });
  const cut = parseStream(
    [part("a", "начало "), more, part("b", "конец"), res].join("\n"),
    "sonnet",
    NOW,
  );
  assert.equal(cut.truncated, true);
  assert.equal(cut.text, "начало конец");
  // Одно сообщение несколькими событиями (рассуждение, потом текст) — целый ответ.
  const whole = parseStream(
    [part("retry", ""), part("a", ""), part("a", "конец"), res].join("\n"),
    "sonnet",
    NOW,
  );
  assert.equal(whole.truncated, false);
  assert.equal(whole.text, "конец");
});

test("claude-cli: лимит исчерпан (429) — ожидание, а не сбой: broken нет, лимиты запомнены", async () => {
  const out = [
    JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected" } }),
    JSON.stringify({
      type: "result",
      subtype: "success",
      is_error: true,
      result: "You've hit your weekly limit",
    }),
  ].join("\n");
  let n = 0;
  const run: CliRun = async () => {
    n++;
    return { code: 1, stdout: out, stderr: "" };
  };
  const cli = createClaudeCli(CLI_DEFAULTS, null, {}, run, () => NOW);
  const res = await cli.allowed();
  assert.equal(res.ok, false);
  assert.equal(res.broken, undefined);
  assert.match(res.why, /лимит подписки исчерпан: .*weekly limit/);
  assert.match((await cli.allowed()).why, /статус rejected/);
  assert.equal(n, 1, "вторая проба не нужна");
  await assert.rejects(cli.ask("sonnet", "s", "u"), LimitReached);
});

test("claude-cli: проба упала — отказ с причиной, а не исключение", async () => {
  const run: CliRun = async () => ({ code: 1, stdout: "", stderr: "Invalid API key\n" });
  const cli = createClaudeCli(CLI_DEFAULTS, null, {}, run, () => NOW);
  const res = await cli.allowed();
  assert.equal(res.ok, false);
  assert.equal(res.broken, true);
  assert.match(res.why, /проба подписки не удалась: .*нет result; код 1; stderr: Invalid API key/);
});

test("parseStream: пустой или отсутствующий статус в первом событии не перебивает allowed (#76)", () => {
  const ev = (info: object) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  const allowed = ev({
    status: "allowed",
    rateLimitType: "five_hour",
    utilization: 0.2,
    resetsAt: NOW + H,
  });
  for (const first of [
    { rateLimitType: "seven_day" },
    { status: "", rateLimitType: "seven_day" },
  ]) {
    assert.equal(
      parseStream([ev(first), allowed, res].join("\n"), "haiku", NOW).limits?.status,
      "allowed",
    );
    // Обратный порядок: пустой статус после allowed тоже ничего не меняет
    assert.equal(
      parseStream([allowed, ev(first), res].join("\n"), "haiku", NOW).limits?.status,
      "allowed",
    );
  }
  // Только пустые статусы: статус остаётся пустым (подписка не считается разрешённой)
  assert.equal(parseStream([ev({ status: "" }), res].join("\n"), "haiku", NOW).limits?.status, "");
  // Предупреждение и неизвестный статус после пустого сохраняются
  const warn = ev({
    status: "allowed_warning",
    rateLimitType: "five_hour",
    utilization: 0.9,
    resetsAt: NOW + H,
  });
  assert.equal(
    parseStream([ev({ status: "" }), warn, res].join("\n"), "haiku", NOW).limits?.status,
    "allowed_warning",
  );
  const odd = ev({
    status: "throttled",
    rateLimitType: "five_hour",
    utilization: 0.9,
    resetsAt: NOW + H,
  });
  assert.equal(
    parseStream([ev({ status: "" }), odd, allowed, res].join("\n"), "haiku", NOW).limits?.status,
    "throttled",
  );
  // rejected после пустого по-прежнему побеждает
  const rejected = ev({
    status: "rejected",
    rateLimitType: "five_hour",
    utilization: 1,
    resetsAt: NOW + H,
  });
  assert.equal(
    parseStream([ev({ status: "" }), rejected, res].join("\n"), "haiku", NOW).limits?.status,
    "rejected",
  );
});

test("parseStream: статус наихудший по событиям, общее seven_day не вытесняется разновидностью", () => {
  const ev = (info: object) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  const out = [
    ev({
      status: "allowed_warning",
      rateLimitType: "seven_day",
      utilization: 0.9,
      resetsAt: NOW + H,
    }),
    ev({
      status: "allowed",
      rateLimitType: "seven_day_sonnet",
      utilization: 0.1,
      resetsAt: NOW + H,
    }),
    ev({
      status: "allowed",
      rateLimitType: "seven_day_overage_included",
      utilization: 0.0,
      resetsAt: NOW + H,
    }),
    res,
  ].join("\n");
  const l = parseStream(out, "haiku", NOW).limits;
  assert.equal(l?.status, "allowed_warning");
  assert.equal(l?.sevenDay?.utilization, 0.9);
  assert.equal(l?.sevenDayGeneral, true);
  // Разновидность раньше общего: общее её заменяет
  const out2 = [
    ev({ status: "allowed", rateLimitType: "seven_day_opus", utilization: 0.1, resetsAt: NOW + H }),
    ev({ status: "allowed", rateLimitType: "seven_day", utilization: 0.6, resetsAt: NOW + H }),
    res,
  ].join("\n");
  assert.equal(parseStream(out2, "haiku", NOW).limits?.sevenDay?.utilization, 0.6);
  assert.equal(worstStatus("allowed", "rejected"), "rejected");
  assert.equal(worstStatus("rejected", "allowed"), "rejected");
  assert.equal(worstStatus("allowed", "allowed"), "allowed");
  assert.equal(
    windowsOf({ rateLimitType: "seven_day", utilization: NaN, resetsAt: NOW }).sevenDay,
    undefined,
  );
});

test("claude-cli: ответ без события лимитов не стирает свежие окна", async () => {
  const empty = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  let n = 0;
  const run: CliRun = async () => {
    n++;
    return {
      code: 0,
      stdout: n === 1 ? stream({ five: 0.1, week: 0.9 }) : empty + "\n",
      stderr: "",
    };
  };
  let now = NOW;
  const cli = createClaudeCli(CLI_DEFAULTS, null, {}, run, () => now);
  assert.equal((await cli.allowed()).ok, false, "неделя 90 % при темпе 40 %");
  now += 60;
  await cli.ask("haiku", "s", "u");
  // Окна остались — решение по-прежнему по ним, а не «allowed без окон»
  now += 60;
  assert.match((await cli.allowed()).why, /неделя занята на 90 %/);
  assert.equal(n, 2);
});

test("parseStream: повторное общее seven_day обновляет окно; событие без статуса статус не меняет", () => {
  const ev = (info: object) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: info });
  const res = JSON.stringify({
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    usage: {},
  });
  const out = [
    ev({ status: "allowed", rateLimitType: "seven_day", utilization: 0.1, resetsAt: NOW + H }),
    ev({ rateLimitType: "seven_day", utilization: 0.3, resetsAt: NOW + H }),
    res,
  ].join("\n");
  const l = parseStream(out, "haiku", NOW).limits;
  assert.equal(l?.sevenDay?.utilization, 0.3);
  assert.equal(l?.status, "allowed");
});

/** Настоящий запуск подставного CLI через SAT_CLAUDE_BIN. */
async function withBin(script: string, input: string, timeoutMs: number) {
  const dir = mkdtempSync(join(tmpdir(), "cli-"));
  const bin = join(dir, "claude");
  writeFileSync(bin, `#!${process.execPath}\n${script}`, { mode: 0o755 });
  const prev = process.env.SAT_CLAUDE_BIN;
  process.env.SAT_CLAUDE_BIN = bin;
  try {
    return await spawnRun([], input, { cwd: dir, timeoutMs, env: process.env });
  } finally {
    if (prev === undefined) delete process.env.SAT_CLAUDE_BIN;
    else process.env.SAT_CLAUDE_BIN = prev;
  }
}

test("ответ CLI: буква на границе кусков не портится", async () => {
  const r = await withBin(
    `const b = Buffer.from("Кафка");
     process.stdout.write(b.subarray(0, 3));
     setTimeout(() => process.stdout.write(b.subarray(3)), 100);`,
    "",
    10_000,
  );
  assert.equal(r.stdout, "Кафка");
});

test("CLI вышел, не дочитав промпт: код возврата, а не падение процесса", async () => {
  const r = await withBin("process.exit(3);", "x".repeat(5_000_000), 10_000);
  assert.equal(r.code, 3);
});
