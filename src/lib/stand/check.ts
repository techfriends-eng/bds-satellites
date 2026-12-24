import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArticle, setFile, setOutputs } from "../article/html.ts";
import type { SiteConfig } from "../config/site.ts";
import { draftPaths } from "../generate/draft.ts";
import { parseJson, type Llm } from "../llm/client.ts";
import { render } from "../prompts/render.ts";
import type { Db } from "../store/db.ts";
import type { StandRunner } from "./serve.ts";
import { failed, runProblem, runStand, shellExec, type Exec, type RunResults } from "./runner.ts";

/** Шаг прогона: код статьи на стенде, до stand.maxFixes починок через LLM, настоящий вывод в статью. */

const TAIL = 4000;

// Потолок ответа fix. Рассуждения модели (effort: medium) идут в тот же потолок: за 14 дней до 04.12 они
// доходили до 23 535 из 24 000, и 2 из 7 вызовов fix обрезались без ответа (spark 249). Потолок не расход:
// обычный вызов дороже не становится.
export const FIX_MAX_TOKENS = 48_000;

export type StandDeps = {
  db: Db;
  cfg: SiteConfig;
  llm: Llm;
  promptDirs: string[];
  exec?: Exec;
  /** Прогон на хосте стенда на progon (ADR 0010); без него — локально в cfg.stand.base. */
  stand?: StandRunner;
};
type LogEntry = {
  attempt: number;
  rc?: Record<string, number>;
  warning?: string;
  error?: string;
  cause?: string;
};

function brief(results: RunResults): string {
  return Object.entries(results)
    .map(([k, v]) => `### ${k}: rc=${v.rc}, ${v.seconds} с\n${v.out.slice(-TAIL)}`)
    .join("\n\n");
}

/**
 * Строки run.sh, которые запускают файл с собственным местом вывода, убираются: такой файл запускает раннер
 * сам, один раз, после run.sh. Комментарии не трогаем.
 */
export function runOnce(runSh: string, outputs: string[]): { body: string; removed: string[] } {
  const names = outputs.filter((n) => n !== "run.sh");
  const removed = new Set<string>();
  const lines = runSh.split("\n").filter((line) => {
    if (line.trim().startsWith("#")) return true;
    const hit = names.find((n) =>
      new RegExp(`(^|[\\s/'"])${n.replace(/[.]/g, "\\.")}($|[\\s'";|&)])`).test(line),
    );
    if (hit) removed.add(hit);
    return !hit;
  });
  return { body: lines.join("\n"), removed: [...removed] };
}

/**
 * Сколько починок осталось теме после последней правки текста: три прогона по stand.maxFixes. Без предела
 * тема с упавшим стендом платила за починку каждый такт: счётчик правок стоит, и снять её нечем.
 */
export function fixesLeft(db: Db, cfg: SiteConfig, id: number): number {
  const { n } = db
    .prepare(
      `SELECT count(*) AS n FROM llm_calls WHERE stage = 'fix' AND candidate_id = ?
         AND id > coalesce((SELECT max(id) FROM llm_calls WHERE stage = 'revise' AND candidate_id = ?), 0)`,
    )
    .get(id, id) as { n: number };
  return Math.max(0, cfg.stand.maxFixes * 3 - n);
}

export async function checkDraft(
  deps: StandDeps,
  draft: { candidate_id: number; dir: string },
  slug: string,
): Promise<boolean> {
  const { db, cfg, llm, promptDirs } = deps;
  const paths = draftPaths(draft.dir, slug);
  let html = readFileSync(paths.html, "utf8");
  const project = `sat-${cfg.siteId}-${draft.candidate_id}`;
  const log: LogEntry[] = [];
  let results: RunResults = {};
  let outputs: string[] = [];
  for (let attempt = 0; attempt <= cfg.stand.maxFixes; attempt++) {
    const parsed = parseArticle(html);
    outputs = parsed.outputs;
    const problem = runProblem(parsed.files);
    if (problem) {
      log.push({ attempt, error: problem });
      break;
    }
    // Файл с собственным местом вывода запускает раннер. Если run.sh тоже его зовёт, файл идёт дважды
    // на одних данных: kafka 659 (26 записей → 52 в партициях), 654, 746, 562 (прогоны 26.11–02.12).
    // Такие строки убираем из run.sh до прогона, и в статье run.sh тоже без них.
    const once = runOnce(parsed.files.get("run.sh")!, outputs);
    if (once.removed.length) {
      html = setFile(html, "run.sh", once.body);
      parsed.files.set("run.sh", once.body);
      log.push({ attempt, warning: `из run.sh убран запуск ${once.removed.join(", ")}` });
    }
    results = deps.stand
      ? deps.stand(project, parsed.files, outputs, cfg.stand.pyRun)
      : runStand(
          join(cfg.stand.base, project),
          project,
          parsed.files,
          outputs,
          deps.exec ?? shellExec,
          cfg.stand.pyRun,
        );
    log.push({
      attempt,
      rc: Object.fromEntries(Object.entries(results).map(([k, v]) => [k, v.rc])),
    });
    const bad2 = failed(results);
    if (Object.keys(bad2).length === 0 || attempt === cfg.stand.maxFixes) break;
    if (fixesLeft(db, cfg, draft.candidate_id) === 0) break;
    const { system, user } = render(promptDirs, "fix", cfg, {
      files: [...parsed.files].map(([n, b]) => `### ${n}\n\`\`\`\n${b}\`\`\``).join("\n\n"),
      results: brief(bad2),
    });
    const fix = parseJson<{ cause?: string; files?: Record<string, string> }>(
      await llm.ask("fix", system, user, FIX_MAX_TOKENS, draft.candidate_id),
    );
    log[log.length - 1].cause = fix.cause ?? "";
    for (const [name, body] of Object.entries(fix.files ?? {})) {
      if (parsed.files.has(name)) html = setFile(html, name, body);
    }
    // Починка оплачена и списана с fixesLeft: если следующий прогон прервётся (стенд занят, пропала связь), новый такт
    // начнёт с исправленного кода. Статус темы и run.json прежние, без прогона этот код не принят.
    writeFileSync(paths.html, html);
  }
  const ok = Object.keys(results).length > 0 && Object.keys(failed(results)).length === 0;
  if (ok) {
    html = setOutputs(
      html,
      Object.fromEntries(outputs.filter((n) => results[n]).map((n) => [n, results[n].out])),
    );
  }
  writeFileSync(paths.html, html);
  writeFileSync(join(paths.work, "run.json"), JSON.stringify({ ok, log, results }, null, 1));
  db.prepare("UPDATE candidates SET status = ? WHERE id = ?").run(
    ok ? "ran" : "run_failed",
    draft.candidate_id,
  );
  return ok;
}
