import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { RunResults } from "../stand/runner.ts";
import {
  callRemote,
  remoteStand,
  remoteVisuals,
  serve,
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
