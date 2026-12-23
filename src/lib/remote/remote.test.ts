import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunResults } from "../stand/runner.ts";
import {
  CALL_TIMEOUT_MS,
  STAND_BUDGET_MS,
  callRemote,
  remoteStand,
  remoteVisuals,
  serve,
  socketTransport,
  standFromEnv,
  standResults,
  type Request,
  type StandRunner,
  type Transport,
  type Visuals,
} from "./remote.ts";

const V = "0.1.73";
const base = () => mkdtempSync(join(tmpdir(), "sat-remote-"));
const theme = {
  brand: { primary: "#2F6F73", accent: "#A9CBD4", background: "#F4F8F9", text: "#232C3D" },
  base: {},
};

/** Транспорт без ssh: запрос сразу в serve, как сделал бы sat-remote на progon. */
function loopback(stand?: StandRunner, visuals?: Visuals): Transport {
  const b = base();
  return (input) => ({
    rc: 0,
    out: JSON.stringify(serve(input, { version: V, base: b, stand, visuals })),
    err: "",
  });
}

test("stand: файлы и выходы доходят до раннера, результаты возвращаются", () => {
  let seen: {
    project: string;
    files: Map<string, string>;
    outputs: string[];
    pyRun: string;
  } | null = null;
  const results: RunResults = { "run.sh": { rc: 0, out: "ok", seconds: 1 } };
  const stand = remoteStand(
    V,
    loopback((project, files, outputs, pyRun) => {
      seen = { project, files, outputs, pyRun };
      return results;
    }),
  );
  const files = new Map([
    ["run.sh", "echo ok\n"],
    ["app/main.py", "print(1)\n"],
  ]);
  assert.deepEqual(stand("sat-kafka-562", files, ["run.sh", "app/main.py"], "py {file}"), results);
  assert.equal(seen!.project, "sat-kafka-562");
  assert.deepEqual([...seen!.files], [...files]);
  assert.deepEqual(seen!.outputs, ["run.sh", "app/main.py"]);
  assert.equal(seen!.pyRun, "py {file}");
});

test("serve: другая версия пакета — отказ с подсказкой про деплой", () => {
  const res = serve(JSON.stringify({ v: "0.1.1", op: "stand" }), { version: V, base: base() });
  assert.equal(res.ok, false);
  assert.match((res as { error: string }).error, /нужен деплой/);
});

test("serve: имена проекта, файлов и картинок проверяются на хосте стенда", () => {
  const never: StandRunner = () => {
    throw new Error("раннер не должен запускаться");
  };
  const ask = (req: Record<string, unknown>) =>
    serve(JSON.stringify({ v: V, ...req }), { version: V, base: base(), stand: never });
  const bad = [
    ask({ op: "stand", project: "../etc", files: [["run.sh", ""]], outputs: [], pyRun: "" }),
    ask({ op: "stand", project: "sat-kafka-1", files: [["../x.sh", ""]], outputs: [], pyRun: "" }),
    ask({ op: "scheme", file: "../a.jpg", mermaid: "", theme }),
    ask({ op: "preview", raw: "/etc/passwd", data: "", file: "a_preview.jpg", background: "#fff" }),
    ask({ op: "rm" }),
  ];
  for (const r of bad) assert.equal(r.ok, false, JSON.stringify(r));
});

test("visuals: схема и превью возвращаются файлом в каталог темы", () => {
  const visuals: Visuals = {
    scheme: (dir, file, mermaid) => writeFileSync(join(dir, file), `png:${mermaid}`),
    preview: (dir, raw, file) =>
      writeFileSync(join(dir, file), `jpg:${readFileSync(join(dir, raw), "utf8")}`),
  };
  const remote = remoteVisuals(V, loopback(undefined, visuals));
  const dir = base();
  remote.scheme(dir, "x_scheme1.jpg", "graph LR; a-->b", theme);
  assert.equal(readFileSync(join(dir, "x_scheme1.jpg"), "utf8"), "png:graph LR; a-->b");
  mkdirSync(join(dir, ".work"));
  writeFileSync(join(dir, ".work", "x_preview.jpg.png"), "модель");
  remote.preview(dir, ".work/x_preview.jpg.png", "x_preview.jpg", "#F4F8F9");
  assert.equal(readFileSync(join(dir, "x_preview.jpg"), "utf8"), "jpg:модель");
});

test("callRemote: хост выключен (ssh 255) — включить и повторить один раз", () => {
  const calls: number[] = [];
  let ups = 0;
  const t: Transport = () => {
    calls.push(1);
    return calls.length === 1
      ? { rc: 255, out: "", err: "Connection timed out" }
      : { rc: 0, out: JSON.stringify({ ok: true, data: "" }), err: "" };
  };
  callRemote(t, { v: V, op: "scheme", file: "a.jpg", mermaid: "", theme }, () => ups++);
  assert.equal(ups, 1);
  assert.equal(calls.length, 2);
});

test("callRemote: ошибка шага и сбой ssh — исключение с причиной", () => {
  const req: Request = { v: V, op: "scheme", file: "a.jpg", mermaid: "", theme };
  assert.throws(
    () =>
      callRemote(
        () => ({ rc: 0, out: JSON.stringify({ ok: false, error: "mmdc упал" }), err: "" }),
        req,
      ),
    /mmdc упал/,
  );
  assert.throws(
    () => callRemote(() => ({ rc: 255, out: "", err: "no route" }), req),
    /код 255: no route/,
  );
  assert.throws(() => callRemote(() => ({ rc: 0, out: "<html>", err: "" }), req), /не JSON/);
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

test("сокет: большой запрос и ответ доходят целиком", async () => {
  const path = join(base(), "stand.sock");
  // Сервер отдельным процессом: клиент синхронный и занял бы цикл событий теста.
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
  try {
    await new Promise((up) => server.stdout.once("data", up));
    const input = "ы".repeat(3_000_000);
    const r = socketTransport(path)(input);
    assert.equal(r.rc, 0, r.err);
    assert.equal(r.out, "Ы".repeat(3_000_000));
  } finally {
    server.kill();
  }
  const gone = socketTransport(join(base(), "нет.sock"))("{}");
  assert.notEqual(gone.rc, 0);
  assert.match(gone.err, /ENOENT/);
});

test("standFromEnv: по умолчанию локально; сокет недоступен — ошибка, а не запуск от пользователя сайта", () => {
  assert.equal(standFromEnv(V, {}), undefined);
  const socket = join(base(), "нет.sock");
  const stand = standFromEnv(V, { SAT_STAND_SOCKET: socket })!;
  const mark = join(base(), "ran");
  assert.throws(
    () => stand("sat-kafka-1", new Map([["run.sh", `touch ${mark}`]]), ["run.sh"], ""),
    /ENOENT/,
  );
  assert.equal(existsSync(mark), false);
  const both = standFromEnv(V, { SAT_STAND_SOCKET: socket, SAT_STAND_HOST: "progon" })!;
  assert.throws(() => both("sat-kafka-1", new Map(), [], ""), /нужен один/); // падает шаг стенда, а не весь такт
});

test("пределы времени вложены: прогон < юнит стенда < клиент", () => {
  const unit = readFileSync(join("ops", "stand", "site-stand@.service"), "utf8");
  const unitMs = Number(/^RuntimeMaxSec=(\d+)min$/m.exec(unit)?.[1]) * 60_000;
  const script = readFileSync(join("ops", "sat-stand.sh"), "utf8");
  const clean = Number(/^CLEAN_S=(\d+)$/m.exec(script)?.[1]);
  // До прогона: минута на прошлый вызов, 5 минут на стенд другого сайта, уборка хранилища, 10 с на systemd и минута
  // на Docker. После: минута на уборку. Сверху минута запаса.
  const around = (60 + 300 + clean + 10 + 60 + 60 + 60) * 1000;
  assert.ok(STAND_BUDGET_MS + around < unitMs, `${STAND_BUDGET_MS} и ${unitMs}`);
  assert.ok(unitMs < CALL_TIMEOUT_MS);
});
