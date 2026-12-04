import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArticle } from "../article/html.ts";
import { draftPaths } from "../generate/draft.ts";
import { BudgetExceeded, parseJson } from "../llm/client.ts";
import { render } from "../prompts/render.ts";
import type { StandDeps } from "../stand/check.ts";

/**
 * Лист фактов (ADR 0006): после удачного стенда отдельный вызов LLM выписывает, что прогон реально
 * показал (число, исход, версия), и чего не показал. Правка текста (align, revise) утверждает о
 * результате только это, проверка сверяет текст с листом. Лист действителен для одного прогона:
 * `.work/facts.json` хранит отпечаток `run.json`, новый прогон — новый лист.
 */
export type Fact = {
  id: string;
  file: string;
  what: string;
  value: string;
  how?: string;
  version?: string;
};
export type FactSheet = {
  run: string;
  ok: boolean;
  facts: Fact[];
  not_shown: string[];
  detail?: string;
};

/** Вывод одного файла в промпте: голова и хвост, середина длинного лога обычно повторяется. */
const HEAD = 6000;
const TAIL = 6000;

function clip(s: string): string {
  return s.length <= HEAD + TAIL
    ? s
    : `${s.slice(0, HEAD)}\n…[пропущено ${s.length - HEAD - TAIL} знаков]…\n${s.slice(-TAIL)}`;
}

export function runHash(dir: string): string {
  const p = join(dir, ".work", "run.json");
  return existsSync(p)
    ? createHash("sha256").update(readFileSync(p)).digest("hex").slice(0, 16)
    : "";
}

type RunJson = { ok?: boolean; results?: Record<string, { rc: number; out: string }> };

function readRun(dir: string): RunJson {
  const p = join(dir, ".work", "run.json");
  return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as RunJson) : {};
}

/** Лист текущего прогона из `.work/facts.json`; null — листа нет или он от прошлого прогона. */
export function cachedFacts(dir: string): FactSheet | null {
  const p = join(dir, ".work", "facts.json");
  if (!existsSync(p)) return null;
  const sheet = JSON.parse(readFileSync(p, "utf8")) as FactSheet;
  const run = runHash(dir);
  return run !== "" && sheet.run === run ? sheet : null;
}

/**
 * Лист фактов текущего прогона: из кэша или один вызов LLM (этап `facts`). Стенд не прошёл —
 * листа нет (ok false), вызова нет. Ответ не разобрался — лист пустой с ok false: правка и проверка
 * идут, как до ADR 0006, по самому выводу.
 */
export async function factSheet(
  deps: StandDeps,
  draft: { candidate_id: number; dir: string },
  slug: string,
): Promise<FactSheet> {
  const have = cachedFacts(draft.dir);
  if (have) return have;
  const paths = draftPaths(draft.dir, slug);
  const run = runHash(draft.dir);
  const save = (s: Omit<FactSheet, "run">): FactSheet => {
    const sheet = { run, ...s };
    if (run) writeFileSync(join(paths.work, "facts.json"), JSON.stringify(sheet, null, 1));
    return sheet;
  };
  const rj = readRun(draft.dir);
  if (rj.ok !== true || !rj.results) {
    return save({ ok: false, facts: [], not_shown: [], detail: "стенд не прошёл" });
  }
  const files = parseArticle(readFileSync(paths.html, "utf8")).files;
  const { system, user } = render(deps.promptDirs, "facts", deps.cfg, {
    files: [...files].map(([n, b]) => `### ${n}\n\`\`\`\n${b}\n\`\`\``).join("\n\n"),
    results: Object.entries(rj.results)
      .map(([n, r]) => `### ${n}: rc=${r.rc}\n\`\`\`\n${clip(r.out)}\n\`\`\``)
      .join("\n\n"),
  });
  try {
    const ans = parseJson<{ facts?: Partial<Fact>[]; not_shown?: unknown[] }>(
      await deps.llm.ask("facts", system, user, 16_000, draft.candidate_id),
    );
    const facts = (ans.facts ?? [])
      .filter((f) => f && f.what && f.value !== undefined)
      .map((f, n) => ({
        id: f.id || `F${n + 1}`,
        file: String(f.file ?? ""),
        what: String(f.what),
        value: String(f.value),
        ...(f.how ? { how: String(f.how) } : {}),
        ...(f.version ? { version: String(f.version) } : {}),
      }));
    const notShown = (ans.not_shown ?? []).map(String).filter(Boolean);
    return save({ ok: facts.length > 0, facts, not_shown: notShown });
  } catch (err) {
    // Потолок или занятая подписка: листа нет, а не «лист пуст» — тема ждёт такта.
    if (err instanceof BudgetExceeded) throw err;
    return save({
      ok: false,
      facts: [],
      not_shown: [],
      detail: (err as Error).message.slice(0, 200),
    });
  }
}

/** Лист для промптов align, revise и review: строка на факт, затем чего прогон не показал. */
export function formatFacts(sheet: FactSheet | null): string {
  if (!sheet || !sheet.ok) return "(листа фактов нет: опирайся на сам вывод прогона)";
  const cell = (s: string) => s.replace(/\s*\n\s*/g, " ").replace(/\|/g, "/");
  const rows = sheet.facts.map(
    (f) =>
      `${f.id} | ${cell(f.file)} | ${cell(f.what)} | ${cell(f.value)}` +
      `${f.how ? ` | как: ${cell(f.how)}` : ""}${f.version ? ` | версия: ${cell(f.version)}` : ""}`,
  );
  const gaps = sheet.not_shown.length
    ? `\n\nПрогон НЕ показал:\n${sheet.not_shown.map((s) => `- ${cell(s)}`).join("\n")}`
    : "";
  return `id | файл | что | значение\n${rows.join("\n")}${gaps}`;
}
