import { tmpdir } from "node:os";
import { join } from "node:path";
import { badNames, runStand, shellExec, type Exec, type RunResults } from "./runner.ts";

/**
 * Сторона стенда (ADR 0010). Этот файл и runner.ts уходят на progon вместе с каждым запросом, поэтому код раннера на
 * обоих хостах всегда один. Импортировать здесь и в runner.ts можно только модули Node и друг друга.
 */

/** Прогон кода статьи: тот же контракт, что у runStand. */
export type StandRunner = (
  project: string,
  files: Map<string, string>,
  outputs: string[],
  pyRun: string,
) => RunResults;

export type Request = {
  project: string;
  files: [string, string][];
  outputs: string[];
  pyRun: string;
};

/** busy — стенд занят или гаснет: не сбой, тема ждёт следующего такта. */
export type Response =
  | { ok: true; results: RunResults }
  | { ok: false; error: string; busy?: boolean };

/**
 * Предел прогона на стороне стенда. Меньше RuntimeMaxSec юнита (ops/stand/site-stand@.service), а тот меньше
 * CALL_TIMEOUT_MS клиента: сначала стенд останавливает своё сам, потом systemd, и только потом сдаётся клиент.
 */
export const STAND_BUDGET_MS = 40 * 60_000;

const PROJECT = /^sat-[a-z0-9]+-\d+$/;

export function localStand(base: string, exec: Exec = shellExec, budgetMs = Infinity): StandRunner {
  return (project, files, outputs, pyRun) =>
    runStand(join(base, project), project, files, outputs, exec, pyRun, budgetMs);
}

/** Выполнить запрос. Ошибка тоже ответ: ненулевой код бывает только у ssh и у сбоя самого процесса. */
export function serve(
  req: Request,
  stand: StandRunner = localStand(
    process.env.SAT_STAND_BASE ?? join(tmpdir(), "bds-sat-stand"),
    shellExec,
    STAND_BUDGET_MS,
  ),
): Response {
  try {
    if (!PROJECT.test(req.project))
      return { ok: false, error: `плохое имя проекта ${req.project}` };
    const files = new Map(req.files);
    const bad = badNames(files);
    if (bad.length) return { ok: false, error: `плохие имена файлов: ${bad.join(", ")}` };
    return { ok: true, results: stand(req.project, files, req.outputs, req.pyRun) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
