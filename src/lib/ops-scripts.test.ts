import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";

/** Скрипты ops/ на подставных командах: замок деплоя и такта, пароль sat_radar вне аргументов. */
const OPS = fileURLToPath(new URL("../../ops/", import.meta.url));
const dirs: string[] = [];
after(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function stand(bin: Record<string, string>) {
  const fix = mkdtempSync(join(tmpdir(), "sat-ops-"));
  dirs.push(fix);
  for (const d of ["bin", "run", "state", "etc/postgresql/16/main"])
    mkdirSync(join(fix, d), { recursive: true });
  for (const [name, body] of Object.entries(bin)) {
    writeFileSync(join(fix, "bin", name), `#!/usr/bin/env bash\n${body}\n`);
    chmodSync(join(fix, "bin", name), 0o755);
  }
  const env = {
    ...process.env,
    FIX: fix,
    PATH: `${join(fix, "bin")}:${process.env.PATH}`,
    SAT_SITE_DIR: fix,
    SAT_STATE_DIR: join(fix, "state"),
    RUNTIME_DIRECTORY: join(fix, "run"),
    SAT_LOCK_WAIT: "1",
  };
  const run = (script: string, extra: Record<string, string> = {}) => {
    const r = spawnSync("bash", [join(OPS, script)], {
      cwd: fix,
      encoding: "utf8",
      env: { ...env, ...extra },
    });
    return { status: r.status, out: r.stdout + r.stderr };
  };
  const read = (f: string) => (existsSync(join(fix, f)) ? readFileSync(join(fix, f), "utf8") : "");
  return { fix, run, read };
}

/** Держит flock на каталоге, пока идёт `body`. */
async function held(dir: string, mode: "-s" | "-x", body: () => void) {
  const p = spawn("flock", [mode, dir, "sh", "-c", "echo up; exec sleep 30"], { detached: true });
  await new Promise((r) => p.stdout!.once("data", r));
  try {
    body();
  } finally {
    process.kill(-p.pid!);
  }
}

// Деплой останавливается сразу после замка: git status отвечает «грязным деревом».
const DEPLOY = { git: 'echo git >> "$FIX/calls"; echo " M x"' };

test("деплой не начинается, пока идёт такт; bds-ops со своим замком проходит", async () => {
  const s = stand(DEPLOY);
  await held(s.fix, "-s", () => {
    const r = s.run("deploy-site.sh");
    assert.equal(r.status, 1);
    assert.match(r.out, /такт сайта ещё идёт/);
    assert.equal(s.read("calls"), "");
  });
  await held(s.fix, "-x", () => {
    assert.match(s.run("deploy-site.sh", { SAT_DEPLOY_LOCKED: "1" }).out, /грязное дерево/);
  });
  assert.match(s.run("deploy-site.sh").out, /грязное дерево/);
});

test("такт ждёт деплой и не стартует поверх него; без деплоя держит общий замок", async () => {
  const s = stand({
    docker: ":",
    node: 'flock -n -x "$FIX" true && echo free >> "$FIX/calls" || echo locked >> "$FIX/calls"',
  });
  await held(s.fix, "-x", () => {
    const r = s.run("run-site.sh");
    assert.equal(r.status, 1);
    assert.match(r.out, /деплой держит каталог/);
    assert.equal(s.read("calls"), "");
  });
  assert.equal(s.run("run-site.sh").status, 0);
  assert.equal(s.read("calls"), "locked\n");
});

test("пароль sat_radar не попадает в аргументы команд и вывод", () => {
  const log = `printf '%s ' "$(basename "$0")" "$@" >> "$FIX/argv"; echo >> "$FIX/argv"\n`;
  const s = stand({
    ssh: `${log}shift; exec bash -c "$*"`,
    sudo: `${log}[ "$1" = -u ] && shift 2; a=(); for x in "$@"; do a+=("\${x//\\/etc\\//$FIX/etc/}"); done; exec "\${a[@]}"`,
    psql: `${log}echo "$PGPASSWORD" >> "$FIX/pgpassword"; cat >> "$FIX/sql"; echo 3`,
    openssl: "echo radarsecret",
    systemctl: "echo active",
    curl: "echo 200",
    sleep: ":",
  });
  writeFileSync(join(s.fix, "etc/stack-radar.env"), "A=1\n");
  writeFileSync(join(s.fix, "etc/postgresql/16/main/pg_hba.conf"), "");
  const r = s.run("bds_offers_setup.sh");
  assert.equal(r.status, 0, r.out);
  assert.match(
    s.read("etc/stack-radar.env"),
    /^SAT_OFFERS_DB_URL=postgresql:\/\/sat_radar:radarsecret@127\.0\.0\.1:5432\/sat$/m,
  );
  assert.match(s.read("sql"), /^\\set pw 'radarsecret'\nSET log_statement = 'none';$/m);
  assert.match(s.read("pgpassword"), /^radarsecret$/m);
  assert.match(s.read("argv"), /^psql postgresql:\/\/sat_radar@127\.0\.0\.1:5432\/sat /m);
  assert.doesNotMatch(s.read("argv") + r.out, /radarsecret/);
});

test("bds_offers_taken.sh: проверка CHECK доходит до psql целиком и стоит до COMMIT", () => {
  const s = stand({ ssh: 'cat > "$FIX/sql"' });
  for (const args of ["", "rollback"]) {
    const r = spawnSync("bash", [join(OPS, "bds_offers_taken.sh"), ...(args ? [args] : [])], {
      encoding: "utf8",
      env: { ...process.env, FIX: s.fix, PATH: `${join(s.fix, "bin")}:${process.env.PATH}` },
    });
    assert.equal(r.status, 0, r.stderr);
    const sql = s.read("sql");
    assert.match(sql, /DO \$\$\n[\s\S]+~ '\\mstatus\\M';[\s\S]+END \$\$;\n[\s\S]+COMMIT;/);
    assert.equal(/'taken'\)\)/.test(sql), args === "");
  }
});

/** Сторож базы sat, как его подключает check.sh: `source` при готовых note и grade; `psql` подставной. */
function satChecks(psql: string, env: NodeJS.ProcessEnv = {}) {
  const s = stand({ sudo: 'shift 2; exec "$@"', psql });
  writeFileSync(
    join(s.fix, "host.sh"),
    `exec 2>&1
note() { echo "$1|$2|$3"; }
grade() { [[ $1 =~ ^[0-9]+$ ]] || { echo warn; return; }; if (( $1 >= $3 )); then echo crit; elif (( $1 >= $2 )); then echo warn; else echo ok; fi; }
load() { . "$1"; }
load "${join(OPS, "checks.d/bds-satellites.sh")}"
echo дальше`,
  );
  const r = spawnSync("bash", [join(s.fix, "host.sh")], {
    encoding: "utf8",
    timeout: 15_000,
    env: {
      ...process.env,
      PATH: `${join(s.fix, "bin")}:${process.env.PATH}`,
      MONITORING_DB_TIMEOUT: "1",
      ...env,
    },
  });
  return r.stdout.trim().split("\n");
}

const SAT_ROWS = `case "$*" in
  *"distinct on"*) printf 'kafka|2026-12-23 10:00|\\nspark|2026-12-23 10:00|нет сети\\n' ;;
  *"from sat.runs"*) printf 'kafka|3|3\\nspark|51|200\\n' ;;
  *"select 1"*) echo 1 ;;`;

test("сторож sat: возраст прогонов, последняя ошибка и застрявшие черновики", () => {
  assert.deepEqual(satChecks(`${SAT_ROWS}\n  *) echo 4 ;;\nesac`), [
    "sat_db|ok|база sat отвечает",
    "sat_wait:kafka|ok|3 ч без такта, прошедшего до конца",
    "sat_run:kafka|ok|3 ч назад",
    "sat_wait:spark|warn|200 ч без такта, прошедшего до конца",
    "sat_run:spark|crit|51 ч назад",
    "sat_last:kafka|ok|последний прогон 2026-12-23 10:00 без ошибки",
    "sat_last:spark|warn|последний прогон 2026-12-23 10:00 с ошибкой: нет сети",
    "sat_stuck|warn|4 черновиков без прохода проверок > 14 сут",
    "дальше",
  ]);
});

test("сторож sat: такт ждёт подписку — не тревога, возраст прогона его учитывает", () => {
  const rows = satChecks(`case "$*" in
  *"distinct on"*) printf 'kafka|2026-12-29 10:00|подписка Claude занята: неделя занята на 50 %%, равномерный темп 40 %%\\nspark|2026-12-29 10:00|подписка Claude недоступна: проба подписки не удалась: 401\\n' ;;
  *"error is null or error like 'подписка Claude занята:%'"*) printf 'kafka|3|200\\nspark|3|\\n' ;;
  *) echo 0 ;;
esac`);
  assert.ok(rows.includes("sat_run:kafka|ok|3 ч назад"));
  assert.ok(
    rows.includes("sat_wait:kafka|warn|200 ч без такта, прошедшего до конца"),
    "ждёт долго",
  );
  assert.ok(rows.includes("sat_wait:spark|crit|? ч без такта, прошедшего до конца"));
  assert.ok(
    rows.some((r) => r.startsWith("sat_last:spark|warn|")),
    "токен просрочен — тревога",
  );
  assert.ok(
    rows.includes(
      "sat_last:kafka|ok|последний прогон 2026-12-29 10:00 ждёт такта: подписка Claude занята: неделя занята на 50 %, равномерный темп 40 %",
    ),
    rows.join("\n"),
  );
});

test("сторож sat: база зависла или отказала на любом запросе — sat_db crit, остальные проверки идут", () => {
  const down = ["sat_db|crit|база sat недоступна или не отвечает", "дальше"];
  assert.deepEqual(satChecks("exec sleep 60"), down);
  assert.deepEqual(satChecks("echo 'FATAL: нет доступа' >&2; exit 2"), [
    "FATAL: нет доступа",
    ...down,
  ]); // причина в логе
  assert.deepEqual(satChecks(`${SAT_ROWS}\n  *) exec sleep 60 ;;\nesac`), down);
  // Прежний скрипт на этом отказе писал «0 черновиков»: `select 1` и запросы к sat.runs проходят.
  assert.deepEqual(satChecks(`${SAT_ROWS}\n  *) exit 1 ;;\nesac`), down);
});

test("сторож sat: отказ базы, затем восстановление — следующий такт снимает sat_db", () => {
  const level = (rows: string[]) => rows.find((r) => r.startsWith("sat_db|"))?.split("|")[1];
  assert.equal(level(satChecks("exit 2")), "crit");
  assert.equal(level(satChecks(`${SAT_ROWS}\n  *) echo 0 ;;\nesac`)), "ok");
});

test("сторож sat: у каждого запроса предел времени и остановка на ошибке; кластер уже лежит — запросов нет", () => {
  const dir = mkdtempSync(join(tmpdir(), "sat-argv-"));
  dirs.push(dir);
  const log = join(dir, "argv");
  const psql = `printf '%s\\0' "$*" >>"${log}"; ${SAT_ROWS}\n  *) echo 0 ;;\nesac`;
  satChecks(psql);
  const calls = readFileSync(log, "utf8").split("\0").slice(0, -1);
  assert.equal(calls.length, 3);
  for (const c of calls) {
    assert.match(c, /-v ON_ERROR_STOP=1 /);
    assert.match(c, /-c set statement_timeout = '15s'; /);
  }
  writeFileSync(log, "");
  assert.deepEqual(satChecks(psql, { PG_DOWN: "1" }), [
    "sat_db|crit|база sat недоступна или не отвечает",
    "дальше",
  ]);
  assert.equal(readFileSync(log, "utf8"), "");
});
