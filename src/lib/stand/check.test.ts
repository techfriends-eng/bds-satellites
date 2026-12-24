import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseSiteConfig } from "../config/site.ts";
import type { Llm } from "../llm/client.ts";
import { StandBusy } from "../remote/remote.ts";
import { openState } from "../store/db.ts";
import { checkDraft, runOnce } from "./check.ts";
import {
  clearWork,
  commandFor,
  runStand,
  shellExec,
  standEnv,
  type Exec,
  type RunResults,
} from "./runner.ts";
import type { StandRunner } from "./serve.ts";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const pre = (lang: string, body: string) =>
  `<pre class="EnlighterJSRAW" data-enlighter-language="${lang}">${body}</pre>`;

test("раннер по-настоящему: run.sh, затем файл с выводом; падение задания видно по коду", () => {
  const work = mkdtempSync(join(tmpdir(), "stand-"));
  const files = new Map([
    ["run.sh", "# run.sh\necho stand up\n"],
    ["t.py", "# t.py\nimport sys\nprint('task')\nsys.exit(3)\n"],
  ]);
  const res = runStand(join(work, "p"), "sat-test-1", files, ["t.py"], shellExec);
  assert.equal(res["run.sh"].out.trim(), "stand up");
  assert.equal(res["t.py"].rc, 3);
  assert.equal(res["t.py"].out.trim(), "task");
  assert.equal(res._down, undefined, "без compose.yaml стенд не гасится");
});

test("код статьи не видит секретов конвейера, а нужное окружение видит", () => {
  const work = mkdtempSync(join(tmpdir(), "stand-"));
  process.env.WP_APP_PASSWORD = "secret-wp";
  try {
    const files = new Map([
      ["run.sh", 'echo "pw=$WP_APP_PASSWORD keep=$KEEP path=${PATH:+есть}"\n'],
    ]);
    const res = runStand(join(work, "p"), "sat-test-2", files, [], shellExec);
    assert.equal(res["run.sh"].out.trim(), "pw= keep=1 path=есть");
  } finally {
    delete process.env.WP_APP_PASSWORD;
  }
  assert.deepEqual(
    Object.keys(
      standEnv("p", { SAT_DB_URL: "x", DOCKER_HOST: "d", https_proxy: "h", LC_ALL: "C" }),
    ),
    ["DOCKER_HOST", "https_proxy", "LC_ALL", "COMPOSE_PROJECT_NAME", "KEEP", "PYTHONUNBUFFERED"],
  );
});

test("раннер: каталог с недоступными файлами чистит контейнер", () => {
  const work = join(mkdtempSync(join(tmpdir(), "stand-")), "p");
  mkdirSync(join(work, ".venv"), { recursive: true });
  writeFileSync(join(work, ".venv", "x"), "root");
  chmodSync(join(work, ".venv"), 0o555);
  const cmds: string[] = [];
  const exec: Exec = (cmd) => {
    cmds.push(cmd);
    if (cmd.startsWith("docker run")) chmodSync(join(work, ".venv"), 0o755);
    return { rc: 0, out: "", seconds: 0 };
  };
  clearWork(work, exec);
  assert.equal(existsSync(work), false);
  assert.match(cmds[0], /^docker run --rm -v ".*\/p:\/w" busybox:1\.37\.0 /);
});

function setup() {
  const base = mkdtempSync(join(tmpdir(), "sat-"));
  const cfg = parseSiteConfig(
    `site: {id: kafka, domain: kafka-school.ru}\nbrand: {primary: '#2F6F73', accent: '#A9CBD4', background: '#F4F8F9', text: '#232C3D'}\nselect: {keywords: [kafka]}\nstand: {base: ${base}/runs, maxFixes: 2}\n`,
  );
  const dir = join(base, "drafts", "s1");
  mkdirSync(join(dir, ".work"), { recursive: true });
  const html = [
    "<p>Лид.</p>",
    pre("bash", "# run.sh · Kafka 4.3.2\nexit 1"),
    pre("generic", "[[output run.sh]]"),
    pre("python", "# t.py\nprint(1 &lt; 2)"),
    pre("generic", "[[output t.py]]"),
  ].join("\n");
  writeFileSync(join(dir, "s1.html"), html);
  const db = openState(":memory:");
  db.prepare(
    "INSERT INTO candidates (id, url_hash, url, source_id, kind, title, fetched_at, status) VALUES (5, 'h', 'u', 's', 'blog', 't', 'x', 'drafted')",
  ).run();
  return { cfg, db, dir };
}

test("прогон: упал → починка через LLM меняет код в статье → вывод на метки, статус ran", async () => {
  const { cfg, db, dir } = setup();
  const calls: string[] = [];
  const exec: Exec = (cmd) => {
    calls.push(cmd);
    if (cmd === "bash run.sh") {
      return calls.filter((c) => c === "bash run.sh").length === 1
        ? { rc: 1, out: "boom", seconds: 1 }
        : { rc: 0, out: "stand ok", seconds: 1 };
    }
    return { rc: 0, out: "True", seconds: 1 };
  };
  const llm: Llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async (stage, _s, user) => {
      assert.equal(stage, "fix");
      assert.match(String(user), /boom/);
      return JSON.stringify({
        cause: "exit 1",
        files: { "run.sh": "# run.sh · Kafka 4.3.2\necho ok\n" },
      });
    },
  };
  const ok = await checkDraft(
    { db, cfg, llm, promptDirs: [join(ROOT, "prompts")], exec },
    { candidate_id: 5, dir },
    "s1",
  );
  assert.equal(ok, true);
  const html = readFileSync(join(dir, "s1.html"), "utf8");
  assert.ok(html.includes("# run.sh · Kafka 4.3.2\necho ok"));
  assert.ok(html.includes("<!-- output run.sh -->"));
  assert.ok(html.includes('generic">stand ok</pre>'));
  assert.ok(html.includes('generic">True</pre>'));
  const run = JSON.parse(readFileSync(join(dir, ".work", "run.json"), "utf8"));
  assert.equal(run.log[0].cause, "exit 1");
  const st = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string };
  assert.equal(st.status, "ran");
});

test("прогон: стенд занят после починки — исправленный код сохранён, но не принят", async () => {
  const { cfg, db, dir } = setup();
  const seen: string[] = [];
  let fixes = 0;
  const llm: Llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async () => {
      fixes++;
      return JSON.stringify({ files: { "run.sh": "# run.sh · Kafka 4.3.2\necho ok\n" } });
    },
  };
  const step = (rc: number, out: string) => ({ rc, out, seconds: 1 });
  let free = false;
  const stand: StandRunner = (_project, files): RunResults => {
    seen.push(files.get("run.sh")!);
    if (seen.length === 1) return { "run.sh": step(1, "boom") };
    if (!free) throw new StandBusy("хост стенда: занят");
    return { "run.sh": step(0, "stand ok"), "t.py": step(0, "True") };
  };
  const run = () =>
    checkDraft(
      { db, cfg, llm, promptDirs: [join(ROOT, "prompts")], stand },
      { candidate_id: 5, dir },
      "s1",
    );
  const status = () =>
    (db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string }).status;
  await assert.rejects(run(), StandBusy);
  assert.equal(status(), "drafted");
  assert.equal(existsSync(join(dir, ".work", "run.json")), false);
  const html = readFileSync(join(dir, "s1.html"), "utf8");
  assert.ok(html.includes("echo ok") && html.includes("[[output run.sh]]"));
  free = true;
  assert.equal(await run(), true);
  assert.equal(status(), "ran");
  assert.match(seen[2], /echo ok/);
  assert.equal(fixes, 1, "вторая починка не покупается");
});

test("прогон: починки кончились — run_failed, вывод не вставлен", async () => {
  const { cfg, db, dir } = setup();
  const exec: Exec = () => ({ rc: 1, out: "boom", seconds: 1 });
  const llm: Llm = {
    spent: () => 0,
    exhausted: () => false,
    ceiling: () => null,
    charge: () => {},
    flush: async () => {},
    ask: async () => '{"cause": "?", "files": {}}',
  };
  const ok = await checkDraft(
    { db, cfg, llm, promptDirs: [join(ROOT, "prompts")], exec },
    { candidate_id: 5, dir },
    "s1",
  );
  assert.equal(ok, false);
  assert.ok(readFileSync(join(dir, "s1.html"), "utf8").includes("[[output run.sh]]"));
  const st = db.prepare("SELECT status FROM candidates WHERE id = 5").get() as { status: string };
  assert.equal(st.status, "run_failed");
});

test("раннер: *.py командой сайта stand.pyRun, без неё — .venv или python3", () => {
  const work = mkdtempSync(join(tmpdir(), "stand-"));
  assert.equal(
    commandFor("t.py", work, "docker compose exec -T spark spark-submit /work/{file}"),
    "docker compose exec -T spark spark-submit /work/t.py",
  );
  assert.equal(commandFor("t.py", work), "python3 t.py");
  assert.equal(commandFor("run.sh", work, "x {file}"), "bash run.sh");
});

test("runOnce: run.sh не запускает файлы со своим местом вывода, комментарии и прочее остаются", () => {
  const runSh = [
    "#!/usr/bin/env bash",
    "# run.sh · Kafka 4.3.2 · producer.py и consumer.py запускает раннер",
    "docker compose up -d",
    ".venv/bin/pip install -q -r requirements.txt",
    ".venv/bin/python producer.py",
    "python3 setup_topics.py",
    "docker compose exec -T spark spark-submit /work/consumer.py",
    "echo done",
  ].join("\n");
  const r = runOnce(runSh, ["run.sh", "producer.py", "consumer.py", "requirements.txt.py"]);
  assert.deepEqual(r.removed, ["producer.py", "consumer.py"]);
  assert.ok(r.body.includes("producer.py и consumer.py запускает раннер"));
  assert.ok(r.body.includes("setup_topics.py"));
  assert.ok(!r.body.includes(".venv/bin/python producer.py"));
  assert.ok(!r.body.includes("/work/consumer.py"));
  assert.equal(runOnce("echo x", ["run.sh"]).removed.length, 0);
});

/** Жив ли процесс; зомби и тот, кого init прямо сейчас прибирает (X), считаются завершёнными. */
function alive(pid: number): boolean {
  try {
    return !/^State:\s+[ZX]/m.test(readFileSync(`/proc/${pid}/status`, "utf8"));
  } catch {
    return false;
  }
}

/** SIGKILL доставляется не мгновенно: ждём завершения, но недолго. */
async function gone(pid: number): Promise<boolean> {
  assert.ok(pid > 0);
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 20));
  return !alive(pid);
}

test("раннер: фоновый процесс статьи живёт до конца прогона и не переживает его", async () => {
  const work = mkdtempSync(join(tmpdir(), "bg-"));
  const res = runStand(
    work,
    "sat-t",
    new Map([
      ["run.sh", "# run.sh\nsleep 60 >/dev/null 2>&1 &\necho $!\n"],
      ["next.sh", "# next.sh\npgrep -x sleep >/dev/null && echo есть\n"],
    ]),
    ["next.sh"],
  );
  assert.equal(res["next.sh"].out.trim(), "есть");
  assert.ok(await gone(Number(res["run.sh"].out.trim())));
  assert.equal("group" in res["run.sh"], false);
});

test("раннер: таймаут снимает и то, что запустил скрипт", async () => {
  const r = shellExec("bash -c 'sleep 60 & echo $!; wait'", tmpdir(), process.env, 500);
  assert.equal(r.rc, 124);
  assert.ok(await gone(Number(r.out.split("\n")[0])));
});

test("раннер: предел прогона делится на все файлы, compose down остаётся время", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  const calls: [string, number][] = [];
  const exec: Exec = (cmd, _cwd, _env, timeoutMs) => {
    calls.push([cmd, timeoutMs / 60_000]);
    t.mock.timers.tick(cmd.startsWith("docker") ? 0 : timeoutMs); // каждый шаг висит до своего предела
    return { rc: cmd === "bash run.sh" ? 0 : 124, out: "", seconds: 0 };
  };
  const names = Array.from({ length: 9 }, (_, i) => `ex${i}.sh`);
  const files = new Map(["run.sh", ...names, "compose.yml"].map((n) => [n, ""]));
  const work = mkdtempSync(join(tmpdir(), "stand-"));
  const r = runStand(work, "sat-kafka-1", files, names, exec, "", 45 * 60_000);
  assert.deepEqual(calls, [
    ["bash run.sh", 25],
    ["bash ex0.sh", 5],
    ["bash ex1.sh", 5],
    ["bash ex2.sh", 5],
    ["bash ex3.sh", 3],
    ["docker compose down -v --remove-orphans", 2],
  ]);
  assert.equal(r["ex8.sh"].rc, 124);
  assert.match(r["ex8.sh"].out, /время прогона вышло/);
});

test("раннер: compose под любым именем останавливается", () => {
  for (const name of ["compose.yaml", "compose.yml", "docker-compose.yaml", "docker-compose.yml"]) {
    const cmds: string[] = [];
    const exec: Exec = (cmd) => {
      cmds.push(cmd);
      return { rc: 0, out: "", seconds: 0 };
    };
    const files = new Map([
      ["run.sh", "# run.sh\n"],
      [name, `# ${name}\n`],
    ]);
    runStand(mkdtempSync(join(tmpdir(), "down-")), "sat-t", files, [], exec);
    assert.ok(
      cmds.some((c) => c.startsWith("docker compose down")),
      name,
    );
  }
});
