import { spawnSync, type SpawnSyncOptionsWithStringEncoding } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

/**
 * Прогон кода статьи на стенде (progon, локально): run.sh поднимает стенд и запускает основной
 * пример, затем по одному запускаются файлы с местом для вывода, и всегда — docker compose down -v.
 * Проект compose — sat-<site>-<id> (карточка стенда progon).
 */
export type StepResult = {
  rc: number;
  out: string;
  seconds: number;
  /** Группа процессов шага; в результат прогона не попадает. */
  group?: number;
};
export type RunResults = Record<string, StepResult>;
export type Exec = (
  cmd: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
) => StepResult;

const TIMEOUT_MS: Record<string, number> = { "run.sh": 25 * 60_000 };
const DEFAULT_TIMEOUT_MS = 5 * 60_000;
const DOWN_TIMEOUT_MS = 2 * 60_000;
// ESC-последовательности цвета из вывода docker и pip; ESC собирается кодом, а не литералом в регулярке.
const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;?]*[A-Za-z]`, "g");
const SAFE_NAME = /^(?!.*\.\.)[\w.-]+(\/[\w.-]+)*$/;

/** Выход и ошибки одним потоком в порядке появления; таймаут — код 124, как у coreutils timeout. */
export const shellExec: Exec = (cmd, cwd, env, timeoutMs) => {
  const started = Date.now();
  const r = spawnSync("bash", ["-c", `exec 2>&1; ${cmd}`], {
    cwd,
    env,
    timeout: timeoutMs,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    // Своя группа: иначе таймаут убивает только bash, а запущенное из него живёт дальше и держит порты.
    detached: true,
  } as SpawnSyncOptionsWithStringEncoding);
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  const timedOut = code === "ETIMEDOUT";
  if (timedOut) killGroup(r.pid);
  const out =
    (r.stdout ?? "").replace(ANSI, "") +
    (timedOut ? `\n[таймаут ${timeoutMs / 1000} с]` : "") +
    (code === "ENOBUFS" ? "\n[вывод больше 32 МБ, прогон остановлен]" : "");
  return {
    rc: timedOut ? 124 : (r.status ?? 1),
    out,
    seconds: Math.round((Date.now() - started) / 100) / 10,
    group: r.pid,
  };
};

/** Всё, что осталось от шага. Группы уже нет — нечего и делать. */
function killGroup(pid: number | undefined): void {
  if (!pid) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: процессы завершились сами
  }
}

/** pyRun — команда сайта для *.py с {file} (Spark: spark-submit в контейнере, Java на хосте нет). */
export function commandFor(name: string, work: string, pyRun = ""): string {
  if (name.endsWith(".sh")) return `bash ${name}`;
  if (name.endsWith(".py") && pyRun) return pyRun.replaceAll("{file}", name);
  if (name.endsWith(".py")) {
    const py = existsSync(join(work, ".venv", "bin", "python")) ? ".venv/bin/python" : "python3";
    return `${py} ${name}`;
  }
  throw new Error(`не знаю, как запустить ${name}`);
}

export function badNames(files: Map<string, string>): string[] {
  return [...files.keys()].filter((n) => !SAFE_NAME.test(n) || normalize(n).startsWith(".."));
}

/** Почему набор файлов нельзя запустить: нет run.sh или негодные имена. null — запускать можно. */
export function runProblem(files: Map<string, string>): string | null {
  const bad = badNames(files);
  if (bad.length) return `плохие имена файлов: ${bad.join(", ")}`;
  return files.has("run.sh") ? null : "нет блока run.sh";
}

const CLEANUP_IMAGE = "busybox:1.37.0";

/**
 * Каталог прогона с нуля. Код статьи с bind-mount в compose (`.:/app`) оставляет файлы root, а у
 * пользователя сайта нет sudo: такие файлы стирает контейнер, docker пользователю сайта доступен.
 */
export function clearWork(work: string, exec: Exec): void {
  try {
    rmSync(work, { recursive: true, force: true });
    return;
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code !== "EACCES" && code !== "EPERM") throw e;
  }
  const r = exec(
    `docker run --rm -v "${work}:/w" ${CLEANUP_IMAGE} sh -c 'rm -rf /w/* /w/.[!.]* /w/..?*'`,
    dirname(work),
    process.env,
    120_000,
  );
  if (r.rc !== 0) throw new Error(`не удалось очистить ${work}: ${r.out.trim().slice(-300)}`);
  rmSync(work, { recursive: true, force: true });
}

/**
 * Окружение кода статьи: его пишет модель по чужому тексту, а вывод уходит в промпты и в статью.
 * Поэтому не process.env целиком (там WP_APP_PASSWORD, ключи моделей, DSN баз), а только нужное.
 */
const STAND_ENV =
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|TMPDIR|JAVA_HOME|XDG_RUNTIME_DIR)$/;
const STAND_ENV_NET =
  /^(DOCKER_(HOST|CONFIG|CONTEXT)|(HTTPS?|NO|ALL)_PROXY|PIP_(INDEX_URL|CACHE_DIR))$/i;

export function standEnv(project: string, from: NodeJS.ProcessEnv = process.env) {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(from))
    if (STAND_ENV.test(k) || STAND_ENV_NET.test(k)) env[k] = v;
  return { ...env, COMPOSE_PROJECT_NAME: project, KEEP: "1", PYTHONUNBUFFERED: "1" };
}

/** Имена, которые `docker compose` находит сам: стенд с любым из них надо остановить. */
const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"];

export function hasCompose(files: Map<string, string>): boolean {
  return COMPOSE_FILES.some((f) => files.has(f));
}

/**
 * budgetMs — предел на весь прогон вместе с остановкой compose. Без него run.sh и десяток зависших примеров длятся больше
 * часа, и вызов снаружи обрывают раньше, чем стенд остановлен.
 */
export function runStand(
  work: string,
  project: string,
  files: Map<string, string>,
  outputs: string[],
  exec: Exec = shellExec,
  pyRun = "",
  budgetMs = Infinity,
): RunResults {
  const deadline = Date.now() + budgetMs - DOWN_TIMEOUT_MS;
  clearWork(work, exec);
  mkdirSync(work, { recursive: true });
  for (const [name, body] of files) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), body, { mode: name.endsWith(".sh") ? 0o755 : 0o644 });
  }
  const env = standEnv(project);
  const results: RunResults = {};
  const groups: (number | undefined)[] = [];
  try {
    for (const name of ["run.sh", ...outputs.filter((n) => n !== "run.sh")]) {
      const left = deadline - Date.now();
      if (left <= 0) {
        results[name] = { rc: 124, out: "[время прогона вышло, файл не запускался]", seconds: 0 };
        continue;
      }
      const { group, ...result } = exec(
        commandFor(name, work, pyRun),
        work,
        env,
        Math.min(TIMEOUT_MS[name] ?? DEFAULT_TIMEOUT_MS, left),
      );
      groups.push(group);
      results[name] = result;
      if (name === "run.sh" && results[name].rc !== 0) break; // без стенда задания не имеют смысла
    }
  } finally {
    if (hasCompose(files)) {
      const { group: _, ...down } = exec(
        "docker compose down -v --remove-orphans",
        work,
        env,
        DOWN_TIMEOUT_MS,
      );
      results._down = down;
    }
    // Фоновый процесс run.sh нужен следующим файлам, поэтому остаток снимается в самом конце.
    groups.forEach(killGroup);
  }
  return results;
}

export function failed(results: RunResults): RunResults {
  return Object.fromEntries(Object.entries(results).filter(([, r]) => r.rc !== 0));
}
