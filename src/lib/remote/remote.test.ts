import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { serve, STAND_BUDGET_MS, type Request, type StandRunner } from "../stand/serve.ts";
import {
  CALL_TIMEOUT_MS,
  callRemote,
  envelope,
  remoteStand,
  StandBusy,
  standFromEnv,
  standResults,
  type Transport,
} from "./remote.ts";

const base = () => mkdtempSync(join(tmpdir(), "sat-remote-"));
const request: Request = {
  project: "sat-kafka-562",
  files: [
    ["run.sh", "echo ok\n"],
    ["app/main.sh", "echo пример\n"],
  ],
  outputs: ["run.sh", "app/main.sh"],
  pyRun: "",
};

/** Настоящая сторона стенда без ssh, сокета и Docker: boot.mjs с раннером из запроса. */
const boot =
  (runs = base()): Transport =>
  (input) => {
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--no-warnings", join("ops", "stand", "boot.mjs")],
      { input, encoding: "utf8", env: { ...process.env, SAT_STAND_BASE: runs, TMPDIR: base() } },
    );
    return { rc: r.status ?? 1, out: r.stdout, err: r.stderr };
  };

test("stand: раннер едет с запросом, выполняется на стенде, результаты возвращаются", () => {
  const { project, files, outputs, pyRun } = request;
  const res = remoteStand(boot())(project, new Map(files), outputs, pyRun);
  assert.deepEqual(Object.keys(res), outputs);
  assert.equal(res["run.sh"].out, "ok\n");
  assert.equal(res["app/main.sh"].out, "пример\n");
});

test("раннер и serve импортируют только модули Node и друг друга: больше на стенд ничего не едет", () => {
  for (const name of ["runner.ts", "serve.ts"]) {
    const src = readFileSync(join("src", "lib", "stand", name), "utf8");
    for (const [, from] of src.matchAll(/(?:from|import\()\s*"([^"]+)"/g))
      assert.match(from, /^node:|^\.\/runner\.ts$/, `${name}: ${from}`);
  }
});

test("стенд с другим договором отказывает и говорит, что обновить; не JSON — тоже ответ", () => {
  const old = JSON.stringify({ ...JSON.parse(envelope(request)), v: 0 });
  assert.throws(() => callRemote(boot(), old), /deploy-stand/);
  assert.throws(() => callRemote(boot(), "{"), /запрос не JSON/);
});

test("serve: имена проекта и файлов проверяются на хосте стенда", () => {
  const never: StandRunner = () => {
    throw new Error("раннер не должен запускаться");
  };
  const bad = [
    serve({ ...request, project: "../etc" }, never),
    serve({ ...request, files: [["../x.sh", ""]] }, never),
  ];
  for (const r of bad) assert.match((r as { error: string }).error, /плохое имя|плохие имена/);
  assert.match((serve(request, never) as { error: string }).error, /не должен запускаться/);
});

const okAnswer = JSON.stringify({
  ok: true,
  results: { "run.sh": { rc: 0, out: "", seconds: 1 } },
});

test("callRemote: хост выключен или гаснет (код 255) — включить и повторить один раз", () => {
  let calls = 0;
  let ups = 0;
  const t: Transport = () =>
    ++calls === 1
      ? { rc: 255, out: "", err: "Connection timed out" }
      : { rc: 0, out: okAnswer, err: "" };
  callRemote(t, "{}", () => ups++);
  assert.deepEqual([ups, calls], [1, 2]);
});

test("callRemote: ошибка стенда, сбой ssh и мусор — исключение с причиной; занятый стенд отличается", () => {
  const says =
    (out: string, rc = 0, err = "") =>
    () =>
      callRemote(() => ({ rc, out, err }), "{}");
  assert.throws(says('{"ok":false,"error":"Docker не поднялся"}'), /Docker не поднялся/);
  assert.throws(says("", 255, "no route"), /код 255: no route/);
  assert.throws(says("<html>"), /не JSON/);
  assert.throws(says("null"), /без результата/);
  assert.throws(says('{"ok":false,"error":"стенд занят","busy":true}'), StandBusy);
  assert.throws(
    says('{"ok":false,"error":"упал"}'),
    (e: unknown) => e instanceof Error && !(e instanceof StandBusy),
  );
});

test("ответ стенда — чужие данные: лишние имена и не те типы не проходят", () => {
  const ok = { "run.sh": { rc: 0, out: "ok", seconds: 1 } };
  const bad: unknown[] = [
    null,
    [],
    {},
    { "main.py": ok["run.sh"] },
    { ...ok, "../run.json": ok["run.sh"] },
    { "run.sh": { rc: "0", out: "ok", seconds: 1 } },
    { "run.sh": { rc: 0, out: ["ok"], seconds: 1 } },
    { "run.sh": null },
  ];
  for (const raw of bad)
    assert.throws(
      () => standResults(raw, ["run.sh", "main.py"]),
      /хост стенда/,
      JSON.stringify(raw),
    );
  const extra = { ...ok, _down: { rc: 0, out: "", seconds: 1, group: 7, html: "<b>" } };
  assert.deepEqual(standResults(extra, ["run.sh"]), {
    ...ok,
    _down: { rc: 0, out: "", seconds: 1 },
  });
});

test("ответ стенда без части результатов не засчитывается; упавший run.sh остальных и не запускал", () => {
  const step = (rc: number) => ({ rc, out: "", seconds: 1 });
  const compose = new Map([["docker-compose.yml", ""]]);
  const names = ["run.sh", "main.py"];
  const full = { "run.sh": step(0), "main.py": step(1), _down: step(0) };
  const { _down, ...noDown } = full;
  assert.throws(() => standResults({ "run.sh": step(0) }, names), /нет результатов main\.py/);
  assert.throws(() => standResults(noDown, names, compose), /нет результатов _down/);
  assert.deepEqual(standResults(full, names, compose), full);
  assert.deepEqual(standResults(noDown, names), noDown);
  const fell = { "run.sh": step(1), _down };
  assert.deepEqual(standResults(fell, names, compose), fell);
  const answer = JSON.stringify({ ok: true, results: noDown });
  const stand = remoteStand(() => ({ rc: 0, out: answer, err: "" }));
  assert.throws(() => stand("sat-kafka-1", compose, names, ""), /нет результатов _down/);
});

test("standFromEnv: без SAT_STAND_HOST локально, с ним только по ssh", () => {
  assert.equal(standFromEnv({}), undefined);
  assert.equal(typeof standFromEnv({ SAT_STAND_HOST: "progon" }), "function");
});

test("client.mjs: большой запрос и ответ проходят через сокет целиком, нет сокета — код 1", async () => {
  const path = join(base(), "stand.sock");
  // Сервер отдельным процессом: клиент ниже синхронный и занял бы цикл событий теста.
  const server = spawn(
    process.execPath,
    [
      "-e",
      `require("node:net").createServer({ allowHalfOpen: true }, (c) => {
         const parts = [];
         c.on("data", (d) => parts.push(d));
         c.on("end", () => c.end(Buffer.concat(parts).toString().toUpperCase()));
       }).listen(process.argv[1], () => console.log("up"));`,
      path,
    ],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const client = (socket: string, input: string) =>
    spawnSync(process.execPath, [join("ops", "stand", "client.mjs"), socket], {
      input,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
  try {
    await new Promise((up) => server.stdout.once("data", up));
    assert.equal(client(path, "ы".repeat(3_000_000)).stdout, "Ы".repeat(3_000_000));
  } finally {
    server.kill();
  }
  const gone = client(join(base(), "нет.sock"), "{}");
  assert.equal(gone.status, 1);
  assert.match(gone.stderr, /ENOENT/);
});

test("sat-remote.sh: гаснущий хост отвечает 255, ping не трогает стенд", () => {
  const mark = join(base(), "stopping");
  const run = (env: NodeJS.ProcessEnv) =>
    spawnSync("bash", [join("ops", "sat-remote.sh")], {
      input: "",
      encoding: "utf8",
      env: { ...process.env, SAT_STOPPING: mark, SAT_LOCK: tmpdir(), ...env },
    });
  assert.equal(run({ SSH_ORIGINAL_COMMAND: "ping" }).status, 0);
  assert.equal(run({ SSH_ORIGINAL_COMMAND: "run" }).status, 1); // сокета на этой машине нет
  writeFileSync(mark, "");
  assert.equal(run({ SSH_ORIGINAL_COMMAND: "ping" }).status, 255);
  assert.equal(run({ SSH_ORIGINAL_COMMAND: "run" }).status, 255);
});

test("sat-remote.sh: одновременный вызов сайта ждёт замка и отвечает «занято»", async () => {
  const lock = base();
  const holder = spawn("flock", [lock, "bash", "-c", "echo held; exec sleep 30"], {
    stdio: ["ignore", "pipe", "inherit"],
    detached: true,
  });
  try {
    await new Promise((held) => holder.stdout.once("data", held));
    const r = spawnSync("bash", [join("ops", "sat-remote.sh")], {
      input: "{}",
      encoding: "utf8",
      env: { ...process.env, SAT_STOPPING: join(lock, "нет"), SAT_LOCK: lock, SAT_PREV_WAIT: "1" },
    });
    assert.equal(r.status, 0);
    assert.equal(JSON.parse(r.stdout).busy, true);
  } finally {
    process.kill(-holder.pid!, "SIGKILL");
  }
});

test("progon-up.sh: ждёт остановки, включает, ждёт ssh; без прав AWS отказывает сразу", () => {
  const up = (states: string[], start = 0) => {
    const dir = base();
    writeFileSync(join(dir, "states"), states.join("\n") + "\n");
    const bin = (name: string, body: string) => {
      writeFileSync(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(join(dir, name), 0o755);
    };
    // Состояния по одному на вызов, последнее повторяется.
    bin(
      "aws",
      `cd "${dir}"; echo "$2" >>calls
if [ "$2" = start-instances ]; then exit ${start}; fi
s=$(head -1 states); [ "$(wc -l <states)" = 1 ] || sed -i 1d states
[ "$s" != deny ] || exit 254; echo "$s"`,
    );
    bin("ssh", `echo ssh >>"${dir}/calls"`);
    const r = spawnSync("bash", [join("ops", "progon-up.sh")], {
      encoding: "utf8",
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        PROGON_ID: "i-1",
        SAT_STAND_HOST: "progon",
        PROGON_UP_PAUSE: "0",
        PROGON_UP_TIMEOUT: "20",
      },
    });
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8") : "";
    return {
      rc: r.status,
      starts: calls.split("start-instances").length - 1,
      ssh: /ssh/.test(calls),
    };
  };
  assert.deepEqual(up(["running"]), { rc: 0, starts: 0, ssh: true });
  assert.deepEqual(up(["stopping", "stopped", "pending", "running"]), {
    rc: 0,
    starts: 1,
    ssh: true,
  });
  assert.deepEqual(up(["deny"]), { rc: 1, starts: 0, ssh: false });
  assert.deepEqual(up(["stopped"], 1), { rc: 1, starts: 1, ssh: false });
  assert.deepEqual(up(["terminated"]), { rc: 1, starts: 0, ssh: false });
});

test("пределы времени вложены: очередь и прогон < юнит стенда < клиент", () => {
  const unit = readFileSync(join("ops", "stand", "site-stand@.service"), "utf8");
  const unitMs = Number(/^RuntimeMaxSec=(\d+)min$/m.exec(unit)?.[1]) * 60_000;
  const script = readFileSync(join("ops", "sat-stand.sh"), "utf8");
  const sec = (name: string) => Number(new RegExp(`^${name}=(\\d+)$`, "m").exec(script)?.[1]);
  // До прогона: очередь, уборка хранилища, 10 с на systemd и две попытки Docker с последней проверкой до 5 с. После: минута на уборку и минута запаса.
  const around =
    (sec("WAIT_S") + sec("CLEAN_S") + 10 + 2 * (sec("DOCKER_S") + 6) + 5 + 60 + 60) * 1000;
  assert.ok(STAND_BUDGET_MS + around < unitMs, `${STAND_BUDGET_MS} + ${around} и ${unitMs}`);
  assert.ok(unitMs < CALL_TIMEOUT_MS);
});

test("Docker стенда упал при старте сети: второй запуск, третьего нет", () => {
  const script = readFileSync(join("ops", "sat-stand.sh"), "utf8");
  const loop = /^for _ in 1 2; do\n[\s\S]*?^timeout 5 docker version [^\n]*$/m.exec(script)?.[0];
  assert.ok(loop);
  const start = (fails: number) => {
    const dir = mkdtempSync(join(tmpdir(), "sat-dockerd-"));
    const bin = (name: string, body: string) =>
      writeFileSync(join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
    bin(
      "dockerd-rootless.sh",
      `echo x >>"${dir}/n"; [ "$(wc -l <"${dir}/n")" -gt ${fails} ] || exit 1; touch "${dir}/up"; exec sleep 2`,
    );
    bin("docker", `[ -e "${dir}/up" ]`);
    const out = execFileSync(
      "bash",
      [
        "-c",
        `set -euo pipefail; data=x; DOCKER_S=60; refuse() { echo refuse; exit 0; }; exec 9</dev/null\n${loop}\necho ok`,
      ],
      {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        encoding: "utf8",
        stdio: "pipe",
      },
    );
    const starts = readFileSync(join(dir, "n"), "utf8").trim().split("\n").length;
    rmSync(dir, { recursive: true, force: true });
    return { out: out.trim(), starts };
  };
  assert.deepEqual(start(0), { out: "ok", starts: 1 });
  assert.deepEqual(start(1), { out: "ok", starts: 2 });
  assert.deepEqual(start(2), { out: "refuse", starts: 2 });
});
