import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Бэкенд `claude-cli:<alias>` (ADR 0002, п. 2): вызов модели по подписке Claude через `claude -p`.
 * Подписка общая с работой автора, поэтому перед вызовом смотрим загрузку окон из `rate_limit_event`
 * (его выдаёт `--output-format stream-json`): окно 5 часов занято меньше порога и недельное окно не
 * опережает равномерный темп до сброса. Последние 24 часа перед недельным сбросом порог 5 часов выше:
 * остаток недели всё равно сгорит. Нет события или порог превышен — этап уходит на запасную модель.
 *
 * Вызов изолирован: пустой временный каталог, `--setting-sources ""` (без CLAUDE.md, хуков и плагинов
 * машины), `--tools ""`, без сохранения сессии. Системный промпт — файлом: он бывает длиннее лимита
 * аргумента. Токен подписки — `CLAUDE_CODE_OAUTH_TOKEN` (`claude setup-token`), RUNBOOK §12.
 */

export type Window = { utilization: number; resetsAt: number; status?: string };
export type Limits = {
  status: string;
  fiveHour?: Window;
  sevenDay?: Window;
  /** Когда событие получено, unix-секунды. */
  at: number;
  /** true — `sevenDay` из общего окна `seven_day`, а не из разновидности. */
  sevenDayGeneral?: boolean;
  /** Последний `rate_limit_info` как есть — для разбора, когда окна не распознаны. */
  raw?: Record<string, unknown>;
};

export type CliRun = (
  args: string[],
  input: string,
  opts: { cwd: string; timeoutMs: number; env: NodeJS.ProcessEnv },
) => Promise<{ code: number | null; stdout: string; stderr: string }>;

export type CliResult = {
  text: string;
  model: string;
  truncated: boolean;
  usage: { promptTokens: number; completionTokens: number; reasoningTokens: number; costUsd: 0 };
  limits?: Limits;
};

export type CliOptions = {
  /** Порог окна 5 часов, доля: по умолчанию 0.3 — остальное автору. */
  fiveHourMax: number;
  /** Порог окна 5 часов в последние 24 часа перед недельным сбросом. */
  lastDayFiveHourMax: number;
  /** Сведения о лимитах старше этого — сначала дешёвая проба. */
  maxAgeMin: number;
  /** Модель пробы: самая дешёвая по лимитам. */
  probeModel: string;
};

export const CLI_DEFAULTS: CliOptions = {
  fiveHourMax: 0.3,
  lastDayFiveHourMax: 0.6,
  maxAgeMin: 15,
  probeModel: "haiku",
};

const WEEK = 7 * 24 * 3600;
const KILL_GRACE_MS = 10_000;
/**
 * Потолок ответа не ниже этого: статья с рассуждением занимает до 50 000 токенов, а на обрыве CLI сам просит
 * продолжить и тратит подписку ещё раз. Токены подписки отдельно не оплачиваются, занижать потолок незачем.
 */
const MIN_OUTPUT_TOKENS = 64_000;
/** На 64 000 токенов 10 минут — впритык. */
const ASK_TIMEOUT_MS = 20 * 60_000;

export const spawnRun: CliRun = (args, input, { cwd, timeoutMs, env }) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.env.SAT_CLAUDE_BIN ?? "claude", args, { cwd, env });
    let stdout = "";
    let stderr = "";
    // Не ушёл по SIGTERM за 10 с — SIGKILL: иначе такт держал бы замок сайта до таймаута юнита (8 ч).
    let hard: NodeJS.Timeout | undefined;
    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      hard = setTimeout(() => child.kill("SIGKILL"), KILL_GRACE_MS);
    }, timeoutMs);
    const stop = () => {
      clearTimeout(timer);
      clearTimeout(hard);
    };
    // Кодировка на потоке, а не toString() куска: кириллица на границе кусков превращалась в U+FFFD.
    child.stdout.setEncoding("utf8").on("data", (s: string) => (stdout += s));
    child.stderr.setEncoding("utf8").on("data", (s: string) => (stderr += s));
    // CLI вышел, не дочитав промпт (EPIPE): итог даст close, а не падение процесса.
    child.stdin.on("error", () => {});
    child.on("error", (err) => {
      stop();
      reject(err);
    });
    child.on("close", (code) => {
      stop();
      resolve({ code, stdout, stderr });
    });
    child.stdin.end(input);
  });

function window(w: unknown): Window | undefined {
  const x = w as { utilization?: unknown; resetsAt?: unknown; status?: unknown } | undefined;
  if (typeof x?.utilization !== "number" || typeof x.resetsAt !== "number") return undefined;
  if (!Number.isFinite(x.utilization) || !Number.isFinite(x.resetsAt)) return undefined;
  // Доля 0..1; если CLI отдал проценты (>1) — переводим в долю.
  const u = x.utilization > 1 ? x.utilization / 100 : x.utilization;
  return { utilization: u, resetsAt: x.resetsAt, status: x.status as string };
}

/**
 * Окна из `rate_limit_info` в двух формах CLI: `unifiedWindows.{five_hour,seven_day}` (2.1.326, 17.11)
 * и плоская `{rateLimitType, utilization, resetsAt}` (тип SDKRateLimitInfo). Недельные разновидности
 * (`seven_day_sonnet`, `seven_day_opus` …) идут в недельное окно, только если нет общего `seven_day`.
 */
export function windowsOf(info: Record<string, unknown>): {
  fiveHour?: Window;
  sevenDay?: Window;
  /** true — недельное окно общее (`seven_day`), а не разновидность. */
  sevenDayGeneral: boolean;
} {
  const win = (info.unifiedWindows ?? {}) as Record<string, unknown>;
  const type = typeof info.rateLimitType === "string" ? info.rateLimitType : "";
  const flat = window(info);
  let fiveHour = window(win.five_hour);
  let sevenDay = window(win.seven_day);
  if (!sevenDay && flat && type === "seven_day") sevenDay = flat;
  const sevenDayGeneral = sevenDay !== undefined;
  const variant = (k: string) => k.startsWith("seven_day_") && k !== "seven_day_overage_included";
  if (!sevenDay) {
    for (const [k, v] of Object.entries(win)) if (variant(k)) sevenDay ??= window(v);
  }
  if (flat && type === "five_hour") fiveHour ??= flat;
  else if (flat && variant(type)) sevenDay ??= flat;
  return { fiveHour, sevenDay, sevenDayGeneral };
}

const STATUS_RANK: Record<string, number> = { allowed: 0, allowed_warning: 2, rejected: 3 };

/** Наихудший статус из двух: rejected > allowed_warning > прочий не-allowed > allowed. */
export function worstStatus(a: string | undefined, b: string): string {
  if (a === undefined) return b;
  const r = (x: string) => STATUS_RANK[x] ?? 1;
  return r(b) > r(a) ? b : a;
}

/** Вызов отклонён лимитом подписки (429): это ожидание, а не сбой CLI. */
export class LimitReached extends Error {
  readonly limits: Limits;
  constructor(message: string, limits: Limits) {
    super(message);
    this.limits = limits;
  }
}

/** Разбор вывода `claude -p --output-format stream-json --verbose`: ответ и последнее событие лимитов. */
export function parseStream(stdout: string, alias: string, now: number): CliResult {
  let limits: Limits | undefined;
  let result: Record<string, unknown> | undefined;
  // Ответ упёрся в потолок — CLI сам пишет модели «продолжай» (событие user) и в result кладёт только
  // последний кусок. Инструментов у вызова нет, поэтому любое событие user или второе сообщение — обрыв.
  const parts = new Map<string, string>();
  let continued = false;
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (ev.type === "rate_limit_event") {
      const info = (ev.rate_limit_info ?? {}) as Record<string, unknown>;
      const w = windowsOf(info);
      // Событий бывает несколько (по бакетам), и не в каждом все окна: окна копятся, статус — наихудший.
      // Общее seven_day не заменяется разновидностью (seven_day_sonnet …) из следующего события.
      const prev = limits;
      const keepWeek = prev?.sevenDayGeneral === true && !w.sevenDayGeneral;
      limits = {
        status:
          typeof info.status === "string" && info.status !== ""
            ? worstStatus(prev?.status || undefined, info.status)
            : (prev?.status ?? ""),
        fiveHour: w.fiveHour ?? prev?.fiveHour,
        sevenDay: keepWeek || !w.sevenDay ? prev?.sevenDay : w.sevenDay,
        sevenDayGeneral: keepWeek || !w.sevenDay ? prev?.sevenDayGeneral : w.sevenDayGeneral,
        at: now,
        raw: info,
      };
    } else if (ev.type === "assistant") {
      const m = (ev.message ?? {}) as { id?: string; content?: { type?: string; text?: string }[] };
      const text = (m.content ?? []).map((c) => (c.type === "text" ? (c.text ?? "") : "")).join("");
      // Без текста — рассуждение или повтор запроса после обрыва связи, а не продолжение ответа.
      if (text) parts.set(m.id ?? "", (parts.get(m.id ?? "") ?? "") + text);
    } else if (ev.type === "user") continued = true;
    else if (ev.type === "result") result = ev;
  }
  if (!result) throw new Error("claude-cli: в выводе нет result");
  if (result.is_error || result.subtype !== "success") {
    const why = `claude-cli: ${String(result.result ?? result.subtype).slice(0, 300)}`;
    if (limits?.status === "rejected") throw new LimitReached(why, limits);
    throw new Error(why);
  }
  const u = (result.usage ?? {}) as Record<string, number>;
  const model = Object.keys((result.modelUsage ?? {}) as object)[0] ?? alias;
  const cut = continued || parts.size > 1;
  return {
    text: cut ? [...parts.values()].join("") : String(result.result ?? ""),
    model,
    truncated: cut || result.stop_reason === "max_tokens",
    usage: {
      promptTokens:
        (u.input_tokens ?? 0) +
        (u.cache_creation_input_tokens ?? 0) +
        (u.cache_read_input_tokens ?? 0),
      completionTokens: u.output_tokens ?? 0,
      reasoningTokens: 0,
      costUsd: 0,
    },
    limits,
  };
}

/** Решение по подписке. `broken` — не лимит, а сбой (нет CLI, просрочен токен): ждать нечего, нужен человек. */
export type Gate = { ok: boolean; why: string; broken?: boolean };

/** Можно ли тратить подписку сейчас. `why` — причина отказа по-русски, для журнала. */
export function subscriptionAllows(l: Limits | undefined, now: number, o: CliOptions): Gate {
  if (!l) return { ok: false, why: "нет сведений о лимитах подписки", broken: true };
  if (l.status !== "allowed") return { ok: false, why: `подписка: статус ${l.status}` };
  const fh = l.fiveHour;
  const sd = l.sevenDay;
  // Правило владельца 11.12: сначала подписка. Проверяем те окна, что пришли: у Ultra бывает только
  // seven_day, а бывает событие вовсе без окон. Без окон решает статус: allowed — можно,
  // allowed_warning и rejected отсечены выше.
  if (!sd && !fh) return { ok: true, why: "" };
  const weekLeft = sd ? sd.resetsAt - now : WEEK;
  const lastDay = sd !== undefined && weekLeft <= 24 * 3600;
  const fhMax = lastDay ? o.lastDayFiveHourMax : o.fiveHourMax;
  const pct = (x: number) => `${Math.round(x * 100)} %`;
  if (fh && fh.utilization >= fhMax) {
    return { ok: false, why: `окно 5 ч занято на ${pct(fh.utilization)}, порог ${pct(fhMax)}` };
  }
  const pace = Math.min(1, Math.max(0, 1 - weekLeft / WEEK));
  if (sd && !lastDay && sd.utilization > pace) {
    return {
      ok: false,
      why: `неделя занята на ${pct(sd.utilization)}, равномерный темп ${pct(pace)}`,
    };
  }
  return { ok: true, why: "" };
}

export type ClaudeCli = {
  /** Решение по подписке; при устаревших сведениях сначала проба. */
  allowed(): Promise<Gate>;
  /** `maxTokens` — потолок ответа вместе с рассуждением (не ниже 64 000); без него — умолчание CLI для модели. */
  ask(
    alias: string,
    system: string,
    user: string,
    effort?: string,
    maxTokens?: number,
  ): Promise<CliResult>;
};

/**
 * `limitsFile` — последние сведения о лимитах между прогонами (state/claude-limits.json):
 * у прогонов разные процессы, а проба тоже тратит подписку.
 */
export function createClaudeCli(
  opts: CliOptions,
  limitsFile: string | null,
  env: NodeJS.ProcessEnv,
  run: CliRun = spawnRun,
  clock: () => number = () => Math.floor(Date.now() / 1000),
): ClaudeCli {
  let limits: Limits | undefined;
  if (limitsFile) {
    try {
      limits = JSON.parse(readFileSync(limitsFile, "utf8")) as Limits;
    } catch {
      /* файла нет или испорчен — будет проба */
    }
  }
  const remember = (l: Limits | undefined) => {
    if (!l) return;
    limits = l;
    if (limitsFile) {
      try {
        writeFileSync(limitsFile, JSON.stringify(l));
      } catch {
        /* не записали — в следующем прогоне будет проба */
      }
    }
  };

  async function call(
    alias: string,
    system: string,
    user: string,
    effort: string | undefined,
    timeoutMs: number,
    maxTokens?: number,
  ): Promise<CliResult> {
    const dir = mkdtempSync(join(tmpdir(), "sat-claude-"));
    try {
      const sys = join(dir, "system.txt");
      writeFileSync(sys, system);
      const args = [
        "-p",
        "--model",
        alias,
        "--system-prompt-file",
        sys,
        "--tools",
        "",
        "--setting-sources",
        "",
        "--no-session-persistence",
        "--output-format",
        "stream-json",
        "--verbose",
        ...(effort ? ["--effort", effort] : []),
      ];
      const r = await run(args, user, {
        cwd: dir,
        timeoutMs,
        env: maxTokens
          ? {
              ...env,
              CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(Math.max(maxTokens, MIN_OUTPUT_TOKENS)),
            }
          : env,
      });
      let res: CliResult;
      try {
        res = parseStream(r.stdout, alias, clock());
      } catch (err) {
        if (err instanceof LimitReached) {
          remember(err.limits);
          throw err;
        }
        const tail = r.stderr.trim().split("\n").slice(-3).join(" | ");
        throw new Error(
          `${(err as Error).message}; код ${r.code}${tail ? `; stderr: ${tail.slice(0, 300)}` : ""}`,
        );
      }
      // Успешный ответ по подписке без события лимитов: сам CLI пустил вызов, считаем статус allowed,
      // чтобы не тратить пробу на каждый этап. Свежие окна прошлого события остаются со своим `at`
      // (устареют вовремя), устаревшие не переносятся.
      if (res.limits) remember(res.limits);
      else if (limits && clock() - limits.at <= opts.maxAgeMin * 60) remember(limits);
      else remember({ status: "allowed", at: clock() });
      return res;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  return {
    async allowed() {
      if (!limits || clock() - limits.at > opts.maxAgeMin * 60) {
        try {
          await call(opts.probeModel, "Ответь одним словом: ok", "ok", undefined, 120_000);
        } catch (err) {
          if (err instanceof LimitReached)
            return { ok: false, why: `лимит подписки исчерпан: ${err.message}` };
          return {
            ok: false,
            why: `проба подписки не удалась: ${(err as Error).message}`,
            broken: true,
          };
        }
      }
      return subscriptionAllows(limits, clock(), opts);
    },
    ask: (alias, system, user, effort, maxTokens) =>
      call(alias, system, user, effort, ASK_TIMEOUT_MS, maxTokens),
  };
}
