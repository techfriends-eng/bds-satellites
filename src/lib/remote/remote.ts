import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { hasCompose, shellExec, type RunResults, type StepResult } from "../stand/runner.ts";
import type { Request, Response, StandRunner } from "../stand/serve.ts";

/**
 * Прогон кода статьи на progon (ADR 0010). Конвейер, схемы и превью остаются на auto08; туда уходит только код.
 * auto08 шлёт по ssh один JSON в stdin, принудительная команда ключа сайта (`ops/sat-remote.sh`) передаёт его стенду,
 * стенд (`ops/sat-stand.sh`) отвечает одним JSON в stdout. Секретов сайта на progon нет.
 *
 * Вместе с запросом едет и сам раннер, поэтому его версии на двух хостах не расходятся. На progon заранее стоят только
 * оболочки из ops/, их договор с пакетом — номер PROTOCOL.
 */
export const PROTOCOL = 1;

/** Вызов на хосте стенда. Транспорт подменяется в тестах. */
export type Transport = (input: string) => { rc: number; out: string; err: string };

/** Стенд занят статьёй другого сайта или BigDataSchool: шаг не упал, тема идёт следующим тактом. */
export class StandBusy extends Error {}

/** Потолок одного вызова у клиента: ожидание очереди на стенде, прогон и уборка (ops/stand/site-stand@.service). */
export const CALL_TIMEOUT_MS = 80 * 60_000;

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
        "run",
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
      // Обрыв по нашему пределу — не «хост выключен»: включать и повторять ещё на час незачем.
      rc: r.status ?? (r.error ? 1 : 255),
      out: r.stdout ?? "",
      err: (r.stderr ?? "") + (r.error?.message ?? ""),
    };
  };
}

/** Запрос вместе с раннером. Расширение своё: .js в сборке пакета, .ts при запуске из исходников. */
export function envelope(request: Request): string {
  const ext = extname(fileURLToPath(import.meta.url));
  const files = Object.fromEntries(
    ["runner", "serve"].map((name) => [
      name + ext,
      readFileSync(new URL(`../stand/${name}${ext}`, import.meta.url), "utf8"),
    ]),
  );
  return JSON.stringify({ v: PROTOCOL, entry: `serve${ext}`, files, request });
}

/**
 * Ответ стенда — чужие данные: код статьи и процесс, который собирает ответ, работают от одного пользователя.
 * Берутся только ожидаемые файлы, у каждого — число и строка; остальное — отказ. После удачного run.sh раннер отдаёт
 * результат каждого файла и остановки compose: без них прогон не засчитывается, иначе в статье остался бы старый вывод.
 */
export function standResults(
  raw: unknown,
  outputs: string[],
  files: Map<string, string> = new Map(),
): RunResults {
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
  const results = Object.fromEntries(entries);
  if (results["run.sh"].rc === 0) {
    const missing = [...outputs, ...(hasCompose(files) ? ["_down"] : [])].filter(
      (name) => !Object.hasOwn(results, name),
    );
    if (missing.length)
      throw new Error(`хост стенда: в ответе нет результатов ${missing.join(", ")}`.slice(0, 300));
  }
  return results;
}

/**
 * Хост стенда выключен или гаснет (progon гасит сторож простоя): код 255 от ssh или от sat-remote.sh. Тогда up
 * (ops/progon-up.sh, AWS start + ожидание ssh) и ещё одна попытка. Остальные ошибки — сразу наверх: шаг запишет их в
 * журнал, тема останется в своём статусе и пойдёт следующим тактом.
 */
export function callRemote(transport: Transport, input: string, up?: () => void): RunResults {
  let r = transport(input);
  if (r.rc === 255 && up) {
    up();
    r = transport(input);
  }
  if (r.rc !== 0) {
    throw new Error(`хост стенда: код ${r.rc}: ${(r.err || r.out).trim().slice(-500)}`);
  }
  let res: Response | null;
  try {
    res = JSON.parse(r.out) as Response | null;
  } catch {
    throw new Error(`хост стенда: ответ не JSON: ${(r.out.trim() || r.err.trim()).slice(-300)}`);
  }
  if (res?.ok) return res.results;
  const reason = `хост стенда: ${String(res?.error ?? "ответ без результата").slice(0, 500)}`;
  throw res?.busy === true ? new StandBusy(reason) : new Error(reason);
}

export function remoteStand(transport: Transport, up?: () => void): StandRunner {
  return (project, files, outputs, pyRun) =>
    standResults(
      callRemote(transport, envelope({ project, files: [...files], outputs, pyRun }), up),
      outputs,
      files,
    );
}

/** Включение хоста стенда: команда из SAT_STAND_UP (ops/progon-up.sh). Без неё — без включения. */
export function shellUp(cmd: string | undefined): (() => void) | undefined {
  if (!cmd) return undefined;
  return () => {
    const r = shellExec(cmd, process.cwd(), process.env, 10 * 60_000);
    if (r.rc !== 0) throw new Error(`не включился хост стенда: ${r.out.trim().slice(-300)}`);
  };
}

/** Где идёт код статьи, по env сайта. undefined — локально от пользователя сайта (ADR 0008, только откат). */
export function standFromEnv(env: NodeJS.ProcessEnv = process.env): StandRunner | undefined {
  const host = env.SAT_STAND_HOST;
  return host ? remoteStand(sshTransport(host), shellUp(env.SAT_STAND_UP)) : undefined;
}
