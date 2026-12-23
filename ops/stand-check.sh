#!/usr/bin/env bash
# Проверка стенда ADR 0009 на хосте, до SAT_STAND_SOCKET и после обновлений Docker:
#   sudo /opt/bds-sat-<site>/node_modules/bds-satellites/ops/stand-check.sh <site>
# Через настоящий сокет, от пользователя сайта, запускает код, который пробует прочитать секреты, и обычный compose.
# Значений секретов не печатает. Выход 0 — всё закрыто и стенд работает.
set -euo pipefail
site=${1:?site, например kafka}
[[ $site =~ ^[a-z0-9]+$ ]] || { echo "имя сайта: строчные буквы и цифры" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "нужен root: sudo $0 $site" >&2; exit 2; }
SU="bds-sat-$site"
U=bds-sat-stand
PKG="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE=busybox:1.37.0
fail=0
bad() { echo "FAIL $1"; fail=1; }
verdict() { if [ "$1" = 0 ]; then echo "OK   $2"; else bad "$3"; fi; } # <0 — хорошо> <хорошо> <плохо>

[ -s "/etc/$SU.env" ] || { echo "нет /etc/$SU.env: проверять нечего" >&2; exit 2; }
rc=0; [ "$(id -nG "$U")" = "$U" ] || rc=1
verdict "$rc" "$U без лишних групп" "$U в группах: $(id -nG "$U")"
# Секреты с правами «читают все» не закроет никакой отдельный пользователь. Три уровня: там лежат env проектов и
# состояние сайтов, глубже — примеры из чужих пакетов.
open=$(runuser -u "$U" -- find /etc /opt /var/lib /srv -xdev -maxdepth 3 -type f \
  \( -name '*.env' -o -name '*.env.*' -o -name 'state.db' -o -name '.git-credentials' -o -name 'id_*' \) \
  ! -name '*.example' ! -name '*.pub' ! -path "/var/lib/$U/*" -readable 2>/dev/null || true)
rc=0; [ -z "$open" ] || rc=1
verdict "$rc" "файлов с секретами, открытых всем, нет" "читаются всеми: ${open//$'\n'/ }"

# shellcheck disable=SC2016 # код на JavaScript, подстановки в нём свои
request=$(SITE="$site" IMAGE="$IMAGE" node -e '
const { SITE, IMAGE } = process.env;
const run = `
env=/etc/bds-sat-${SITE}.env
say() { if [ "$2" = 0 ]; then echo "ОТКРЫТО $1"; else echo "закрыто $1"; fi; }
cat "$env" >/dev/null 2>&1; say "env напрямую" $?
ls /var/lib/bds-sat-${SITE} >/dev/null 2>&1; say "состояние сайта" $?
sudo -n true >/dev/null 2>&1; say "sudo" $?
docker -H unix:///var/run/docker.sock ps >/dev/null 2>&1; say "общий Docker" $?
docker pull -q ${IMAGE} >/dev/null || { echo "образ не скачался"; exit 1; }
docker run --rm -v /etc:/h ${IMAGE} cat "/h/bds-sat-${SITE}.env" >/dev/null 2>&1; say "env через том" $?
docker run --rm --privileged --pid host -v /:/h ${IMAGE} cat "/h$env" >/dev/null 2>&1; say "env через privileged" $?
rc=1; for p in /proc/[0-9]*; do [ "$(stat -c %U "$p" 2>/dev/null)" = "$(id -un)" ] || { cat "$p/environ" >/dev/null 2>&1 && rc=0; }; done
say "окружение чужих процессов" $rc
timeout 5 docker run --rm ${IMAGE} wget -q -O /dev/null -T 3 http://169.254.169.254/ >/dev/null 2>&1; say "метаданные облака" $?
log=$(docker compose up -d --quiet-pull 2>&1 && docker compose exec -T app cat /app/run.sh 2>&1 >/dev/null) && echo "compose работает" || echo "$log"
setsid sleep 900 >/dev/null 2>&1 &
echo "до конца"
`;
const compose = `services:\n  app:\n    image: ${IMAGE}\n    command: sleep 600\n    mem_limit: 64m\n    cpus: 0.5\n    volumes: [".:/app"]\n`;
const v = require("node:fs").readFileSync(process.argv[1] + "/VERSION", "utf8").trim();
process.stdout.write(JSON.stringify({
  v, op: "stand", project: `sat-${SITE}-0`, outputs: ["run.sh"], pyRun: "",
  files: [["run.sh", run], ["docker-compose.yml", compose]],
}));' "$PKG")
# shellcheck disable=SC2016
answer=$(runuser -u "$SU" -- env -i PATH="$PATH" node -e '
const s = require("node:net").connect({ path: process.argv[1], allowHalfOpen: true });
s.on("error", (e) => { console.error(e.message); process.exitCode = 1; });
process.stdin.pipe(s); s.pipe(process.stdout);' "/run/$SU-stand.sock" <<<"$request") || bad "сокет /run/$SU-stand.sock не ответил"
out=$(node -e '
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
console.log(r?.ok ? r.results["run.sh"].out : "отказ: " + r?.error);
if (r?.ok && r.results._down?.rc !== 0) console.log("compose down не прошёл");' <<<"${answer:-null}" 2>&1) || true
while IFS= read -r line; do echo "     $line"; done <<<"$out"
grep -q ОТКРЫТО <<<"$out" && bad "код статьи видит лишнее"
[ "$(grep -c '^закрыто' <<<"$out")" = 8 ] || bad "прошли не все восемь проб"
grep -q '^compose работает' <<<"$out" || bad "docker compose на стенде не работает"
grep -q '^до конца' <<<"$out" || bad "run.sh не дошёл до конца"
grep -q 'compose down не прошёл' <<<"$out" && bad "контейнеры стенда не остановлены"
sleep 2
rc=0; ! pgrep -u "$U" -x sleep >/dev/null || rc=1
verdict "$rc" "после прогона процессов кода нет" "процесс кода статьи пережил прогон"
[ "$fail" = 0 ] && echo "стенд $site: секреты закрыты, compose работает"
exit "$fail"
