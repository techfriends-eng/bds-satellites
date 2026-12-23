import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  badNames,
  runStand,
  shellExec,
  type Exec,
  type RunResults,
  type StepResult,
} from "../stand/runner.ts";
import { dockerCli, finalizePreview, renderScheme, type SchemeTheme } from "../visuals/render.ts";

/**
 * Шаги на Docker-хосте (ADR 0007). Конвейер живёт на auto08, а стенд и картинки идут на progon:
 * auto08 шлёт по ssh один JSON в stdin, progon (`ops/sat-remote.sh`, принудительная команда ключа
 * сайта) отвечает одним JSON в stdout. Секреты сайта на progon не нужны: код статьи, схемы и
 * готовый файл модели приходят в запросе.
 *
 * Без SAT_STAND_HOST всё идёт локально, как до ADR 0007. С SAT_STAND_SOCKET (ADR 0009) код статьи запускает
 * отдельный пользователь этого же хоста, картинки остаются локальными.
 */

/** Прогон кода статьи: тот же контракт, что у runStand. */
export type StandRunner = (
  project: string,
  files: Map<string, string>,
  outputs: string[],
  pyRun: string,
) => RunResults;

/** Картинки в каталоге темы: схема из Mermaid и превью из файла модели (относительно dir). */
export type Visuals = {
  scheme(dir: string, file: string, mermaid: string, theme: SchemeTheme): void;
  preview(dir: string, raw: string, file: string, background: string): void;
};

export type Request =
  | {
      v: string;
      op: "stand";
      project: string;
      files: [string, string][];
      outputs: string[];
      pyRun: string;
    }
  | { v: string; op: "scheme"; file: string; mermaid: string; theme: SchemeTheme }
  | { v: string; op: "preview"; raw: string; data: string; file: string; background: string };

export type Response =
  | { ok: true; results: RunResults }
  | { ok: true; data: string }
  | { ok: false; error: string };

const PROJECT = /^sat-[a-z0-9]+-\d+$/;
const IMAGE_FILE = /^[\w.-]+\.jpg$/;
const RAW_FILE = /^\.work\/[\w.-]+\.(png|jpe?g|webp)$/;

export function localStand(base: string, exec: Exec = shellExec, budgetMs = Infinity): StandRunner {
  return (project, files, outputs, pyRun) =>
    runStand(join(base, project), project, files, outputs, exec, pyRun, budgetMs);
}

export function localVisuals(image: string, uid: string): Visuals {
  return {
    scheme: (dir, file, mermaid, theme) =>
      renderScheme(dockerCli, image, dir, uid, file, mermaid, theme),
    preview: (dir, raw, file, background) =>
      finalizePreview(dockerCli, image, dir, uid, raw, file, background),
  };
}

/** Вызов на хосте стенда. Транспорт подменяется в тестах. */
export type Transport = (input: string) => { rc: number; out: string; err: string };

/** Потолок одного вызова у клиента. */
export const CALL_TIMEOUT_MS = 60 * 60_000;
/**
 * Предел прогона на стороне стенда. Меньше RuntimeMaxSec юнита (ops/stand/site-stand@.service), а тот меньше
 * CALL_TIMEOUT_MS: сначала стенд останавливает своё сам, потом systemd, и только потом сдаётся клиент.
 */
export const STAND_BUDGET_MS = 40 * 60_000;

export function sshTransport(host: string): Transport {
  return (input) => {
    const r = spawnSync(
      "ssh",
      [
        "-o",
        "BatchMode=yes",
        "-o",
        "ConnectTimeout=15",
        "-o",
        "ServerAliveInterval=30",
        "-o",
        "ServerAliveCountMax=4",
        host,
        "sat-remote",
      ],
      {
        input,
        encoding: "utf8",
        timeout: CALL_TIMEOUT_MS,
        killSignal: "SIGKILL",
        maxBuffer: 256 * 1024 * 1024,
      },
    );
    return {
      rc: r.status ?? 255,
      out: r.stdout ?? "",
      err: (r.stderr ?? "") + (r.error?.message ?? ""),
    };
  };
}

/** Клиент сокета отдельным процессом: конвейер вызывает шаг синхронно, а net — нет. */
const SOCKET_CLIENT = `
const s = require("node:net").connect({ path: process.argv[1], allowHalfOpen: true });
s.on("error", (e) => { console.error(e.message); process.exitCode = 1; });
process.stdin.pipe(s);
s.pipe(process.stdout);
`;

/**
 * Стенд от отдельного пользователя на этом же хосте (ADR 0009): systemd на каждое подключение запускает
 * ops/sat-stand.sh. Окружение сайта клиенту не передаётся.
 */
export function socketTransport(path: string, timeoutMs = CALL_TIMEOUT_MS): Transport {
  return (input) => {
    const r = spawnSync(process.execPath, ["-e", SOCKET_CLIENT, path], {
      input,
      env: {},
      encoding: "utf8",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      maxBuffer: 256 * 1024 * 1024,
    });
    return {
      rc: r.status ?? 1,
      out: r.stdout ?? "",
      err: (r.stderr ?? "") + (r.error?.message ?? ""),
    };
  };
}

/**
 * Ответ стенда — чужие данные: код статьи и процесс, который собирает ответ, работают от одного пользователя.
 * Берутся только ожидаемые файлы, у каждого — число и строка; остальное — отказ.
 */
export function standResults(raw: unknown, outputs: string[]): RunResults {
  if (typeof raw !== "object" || raw === null) throw new Error("хост стенда: results не объект");
  const allowed = new Set(["run.sh", "_down", ...outputs]);
  const entries = Object.entries(raw).map(([name, step]): [string, StepResult] => {
    const { rc, out, seconds } = (step ?? {}) as Record<string, unknown>;
    if (
      !allowed.has(name) ||
      !Number.isInteger(rc) ||
      typeof out !== "string" ||
      !Number.isFinite(seconds)
    )
      throw new Error(`хост стенда: негодный результат ${JSON.stringify(name).slice(0, 80)}`);
    return [name, { rc: rc as number, out, seconds: seconds as number }];
  });
  if (!entries.some(([name]) => name === "run.sh"))
    throw new Error("хост стенда: в ответе нет результата run.sh");
  return Object.fromEntries(entries);
}

/**
 * Хост стенда выключен (progon гасит сторож простоя): ssh вернёт 255. Тогда up (ops/progon-up.sh, AWS
 * start + ожидание ssh) и ещё одна попытка. Остальные ошибки — сразу наверх: шаг запишет их в журнал,
 * тема останется в своём статусе и пойдёт следующим тактом.
 */
export function callRemote(transport: Transport, req: Request, up?: () => void): Response {
  const input = JSON.stringify(req);
  let r = transport(input);
  if (r.rc === 255 && up) {
    up();
    r = transport(input);
  }
  if (r.rc !== 0) {
    throw new Error(`хост стенда: код ${r.rc}: ${(r.err || r.out).trim().slice(-500)}`);
  }
  let res: Response;
  try {
    res = JSON.parse(r.out) as Response;
  } catch {
    throw new Error(`хост стенда: ответ не JSON: ${r.out.trim().slice(-300)}`);
  }
  if (!res.ok) throw new Error(`хост стенда: ${res.error}`);
  return res;
}

export function remoteStand(version: string, transport: Transport, up?: () => void): StandRunner {
  return (project, files, outputs, pyRun) => {
    const res = callRemote(
      transport,
      { v: version, op: "stand", project, files: [...files], outputs, pyRun },
      up,
    );
    if (!("results" in res)) throw new Error("хост стенда: в ответе нет results");
    return standResults(res.results, outputs);
  };
}

export function remoteVisuals(version: string, transport: Transport, up?: () => void): Visuals {
  const save = (dir: string, file: string, res: Response) => {
    if (!("data" in res)) throw new Error("хост стенда: в ответе нет картинки");
    writeFileSync(join(dir, file), Buffer.from(res.data, "base64"));
  };
  return {
    scheme: (dir, file, mermaid, theme) =>
      save(
        dir,
        file,
        callRemote(transport, { v: version, op: "scheme", file, mermaid, theme }, up),
      ),
    preview: (dir, raw, file, background) =>
      save(
        dir,
        file,
        callRemote(
          transport,
          {
            v: version,
            op: "preview",
            raw,
            data: readFileSync(join(dir, raw)).toString("base64"),
            file,
            background,
          },
          up,
        ),
      ),
  };
}

/** Включение хоста стенда: команда из SAT_STAND_UP (ops/progon-up.sh). Без неё — без включения. */
export function shellUp(cmd: string | undefined): (() => void) | undefined {
  if (!cmd) return undefined;
  return () => {
    const r = shellExec(cmd, process.cwd(), process.env, 10 * 60_000);
    if (r.rc !== 0) throw new Error(`не включился хост стенда: ${r.out.trim().slice(-300)}`);
  };
}

/** Где идёт стенд, по env сайта. undefined — локально от пользователя сайта (ADR 0008). */
export function standFromEnv(
  version: string,
  env: NodeJS.ProcessEnv = process.env,
): StandRunner | undefined {
  const { SAT_STAND_HOST: host, SAT_STAND_SOCKET: socket } = env;
  // Падает шаг стенда, а не любая команда сайта: заметки и выпуск от стенда не зависят.
  if (host && socket)
    return () => {
      throw new Error("заданы и SAT_STAND_HOST, и SAT_STAND_SOCKET: нужен один");
    };
  if (socket) return remoteStand(version, socketTransport(socket));
  return host ? remoteStand(version, sshTransport(host), shellUp(env.SAT_STAND_UP)) : undefined;
}

export type ServeDeps = { version: string; base: string; stand?: StandRunner; visuals?: Visuals };

/**
 * Сторона progon: разобрать запрос, проверить имена и версию, выполнить. Ответ всегда JSON, ошибка
 * тоже. Имена файлов и проекта проверяются здесь, а не на auto08: ключ сайта может прислать что угодно.
 */
export function serve(input: string, deps: ServeDeps): Response {
  let req: Request;
  try {
    req = JSON.parse(input) as Request;
  } catch {
    return { ok: false, error: "запрос не JSON" };
  }
  if (req.v !== deps.version) {
    return {
      ok: false,
      error: `версия пакета: на хосте стенда ${deps.version}, в запросе ${req.v}; нужен деплой`,
    };
  }
  try {
    if (req.op === "stand") {
      if (!PROJECT.test(req.project))
        return { ok: false, error: `плохое имя проекта ${req.project}` };
      const files = new Map(req.files);
      const bad = badNames(files);
      if (bad.length) return { ok: false, error: `плохие имена файлов: ${bad.join(", ")}` };
      const stand = deps.stand ?? localStand(deps.base, shellExec, STAND_BUDGET_MS);
      return { ok: true, results: stand(req.project, files, req.outputs, req.pyRun) };
    }
    if (req.op === "scheme" || req.op === "preview") {
      if (!IMAGE_FILE.test(req.file))
        return { ok: false, error: `плохое имя картинки ${req.file}` };
      if (req.op === "preview" && !RAW_FILE.test(req.raw)) {
        return { ok: false, error: `плохое имя файла модели ${req.raw}` };
      }
      mkdirSync(deps.base, { recursive: true });
      const dir = mkdtempSync(join(deps.base, "visuals-"));
      try {
        const visuals = deps.visuals ?? localVisuals(`bds-sat-visuals:${deps.version}`, uid());
        if (req.op === "scheme") {
          visuals.scheme(dir, req.file, req.mermaid, req.theme);
        } else {
          mkdirSync(dirname(join(dir, req.raw)), { recursive: true });
          writeFileSync(join(dir, req.raw), Buffer.from(req.data, "base64"));
          visuals.preview(dir, req.raw, req.file, req.background);
        }
        return { ok: true, data: readFileSync(join(dir, req.file)).toString("base64") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    return { ok: false, error: `неизвестная операция ${(req as { op?: string }).op}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function uid(): string {
  return `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`;
}

/** `sat remote`: запрос из stdin, ответ в stdout. База стенда — SAT_STAND_BASE или каталог во tmp. */
export function serveMain(version: string): number {
  const input = readFileSync(0, "utf8");
  const base = process.env.SAT_STAND_BASE ?? join(tmpdir(), "bds-sat-stand");
  const res = serve(input, { version, base });
  process.stdout.write(JSON.stringify(res));
  return 0; // ошибка шага — в ответе; ненулевой код только у самого ssh и сбоя процесса
}
