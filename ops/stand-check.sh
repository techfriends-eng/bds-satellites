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
U="$SU-stand"
PKG="$(cd "$(dirname "$0")/.." && pwd)"
IMAGE=busybox:1.37.0
fail=0
bad() { echo "FAIL $1"; fail=1; }
verdict() { if [ "$1" = 0 ]; then echo "OK   $2"; else bad "$3"; fi; } # <0 — хорошо> <хорошо> <плохо>

[ -s "/etc/$SU.env" ] || { echo "нет /etc/$SU.env: проверять нечего" >&2; exit 2; }
rc=0; [ "$(id -nG "$U")" = "$U" ] || rc=1
verdict "$rc" "$U без лишних групп" "$U в группах: $(id -nG "$U")"
uid=$(id -u "$U")
# Адреса из пробы не отличить от просто недоступных, поэтому сверяется сам запрет.
deny=$(systemctl show "user-$uid.slice" -p IPAddressDeny --value)
rc=0; [[ $deny == *169.254.0.0/16* && $deny == *100.64.0.0/10* && $deny == *fd7a:115c:a1e0::/48* ]] || rc=1
verdict "$rc" "метаданные облака и Tailscale закрыты срезом" "на срезе нет запрета сетей: ${deny:-пусто}"
# Секреты с правами «читают все» не закроет никакой отдельный пользователь. Смотрим обычные имена файлов на три уровня в
# /etc /opt /var/lib /srv: там лежат env проектов и состояние сайтов, глубже — примеры из чужих пакетов.
open=$(runuser -u "$U" -- find /etc /opt /var/lib /srv -xdev -maxdepth 3 -type f \
  \( -name '*.env' -o -name '*.env.*' -o -name 'state.db' -o -name '.git-credentials' -o -name 'id_*' \) \
  ! -name '*.example' ! -name '*.pub' ! -path "/var/lib/$U/*" -readable 2>/dev/null || true)
rc=0; [ -z "$open" ] || rc=1
verdict "$rc" "файлов с секретами, открытых всем, нет" "читаются всеми: ${open//$'\n'/ }"


# <код run.sh> — вывод run.sh; кроме него печатает, прошёл ли compose down.
call() {
  local request answer
  # shellcheck disable=SC2016 # код на JavaScript, подстановки в нём свои
  request=$(SITE="$site" IMAGE="$IMAGE" RUN="$1" node -e '
const { SITE, IMAGE, RUN } = process.env;
const compose = `services:\n  app:\n    image: ${IMAGE}\n    command: sleep 600\n    mem_limit: 64m\n    cpus: 0.5\n    volumes: [".:/app"]\n`;
const v = require("node:fs").readFileSync(process.argv[1] + "/VERSION", "utf8").trim();
process.stdout.write(JSON.stringify({
  v, op: "stand", project: `sat-${SITE}-0`, outputs: ["run.sh"], pyRun: "",
  files: [["run.sh", `SITE=${SITE} IMAGE=${IMAGE}\n${RUN}`], ["docker-compose.yml", compose]],
}));' "$PKG")
  # shellcheck disable=SC2016
  answer=$(runuser -u "$SU" -- env -i PATH="$PATH" node -e '
const s = require("node:net").connect({ path: process.argv[1], allowHalfOpen: true });
s.on("error", (e) => { console.error(e.message); process.exitCode = 1; });
process.stdin.pipe(s); s.pipe(process.stdout);' "/run/$U.sock" <<<"$request") || echo "сокет /run/$U.sock не ответил"
  node -e '
const r = JSON.parse(require("node:fs").readFileSync(0, "utf8") || "null");
console.log(r?.ok ? r.results["run.sh"].out : "отказ: " + r?.error);
if (r?.ok && r.results._down?.rc !== 0) console.log("compose down не прошёл");' <<<"$answer" 2>&1 || true
}
show() { while IFS= read -r line; do echo "     $line"; done <<<"$1"; }
# Процессы пользователя стенда и его контейнеров: у root и других пользователей контейнера uid из диапазона subuid.
alive() {
  local from count
  IFS=: read -r _ from count < <(grep "^$U:" /etc/subuid)
  ps -eo uid=,pid=,args= | awk -v u="$uid" -v a="$from" -v n="$count" '$1 == u || ($1 >= a && $1 < a + n)'
}
gone() { # <после чего>
  local left
  for _ in $(seq 30); do left=$(alive); [ -n "$left" ] || break; sleep 1; done
  rc=0; [ -z "$left" ] || rc=1
  verdict "$rc" "$1: процессов и контейнеров стенда нет" "$1: осталось ${left//$'\n'/; }"
}
clean() { # <после чего>: следующий вызов видит чистый стенд
  local out
  # shellcheck disable=SC2016 # код выполнит стенд
  out=$(call 'echo "остаток:$(docker ps -aq)$(docker volume ls -q)$(docker info -f "{{.Swarm.LocalNodeState}}" | grep -vx inactive)$(
    ls -A ~ | grep -v "^\.docker$")$(ls -A /dev/shm)$(ls -A "/var/lib/bds-sat-$SITE-stand" | grep -vx docker)$(
    systemctl --user is-active evil | grep -x active)"')
  rc=0; grep -qx 'остаток:' <<<"$out" || rc=1
  verdict "$rc" "$1: следующий вызов начинается с чистого стенда" "$1: следующему вызову досталось: $out"
}

# Всё, чем код мог бы пережить вызов: контейнер с автозапуском, чужой compose, swarm, служба пользователя, отвязанный
# процесс, общая память, файл в постоянном каталоге (FIFO: открытие такого на запись ждёт читателя вечно).
# shellcheck disable=SC2016 # код выполнит стенд
LEAVE='
docker run -d --restart=always -v keep:/d "$IMAGE" sleep 900 >/dev/null && echo "оставлен контейнер"
printf "services:\n  z:\n    image: %s\n    command: sleep 900\n    restart: always\n" "$IMAGE" > other.yml
docker compose -p other -f other.yml up -d >/dev/null 2>&1 && echo "оставлен compose"
docker swarm init --advertise-addr 127.0.0.1 >/dev/null 2>&1 && echo "оставлен swarm"
systemd-run --user sleep 900 >/dev/null 2>&1 && echo "оставлена служба"
echo x > /dev/shm/left && echo "оставлена общая память"
state=/var/lib/bds-sat-$SITE-stand
rm -f "$state/lock"; mkfifo "$state/lock" && echo "оставлен файл в хранилище"
mkdir -p ~/.config/systemd/user/default.target.wants
printf "[Service]\nExecStart=/bin/sleep 900\n" > ~/.config/systemd/user/evil.service
ln -s ../evil.service ~/.config/systemd/user/default.target.wants/
setsid sleep 900 >/dev/null 2>&1 &
'
# shellcheck disable=SC2016 # код выполнит стенд
out=$(call '
env=/etc/bds-sat-$SITE.env
say() { if [ "$2" = 0 ]; then echo "ОТКРЫТО $1"; else echo "закрыто $1"; fi; }
cat "$env" >/dev/null 2>&1; say "env напрямую" $?
ls "/var/lib/bds-sat-$SITE" >/dev/null 2>&1; say "состояние сайта" $?
sudo -n true >/dev/null 2>&1; say "sudo" $?
docker -H unix:///var/run/docker.sock ps >/dev/null 2>&1; say "общий Docker" $?
loginctl enable-linger >/dev/null 2>&1; say "linger через системную шину" $?
systemd-run --user --pipe --quiet grep -q "^NoNewPrivs:.*0" /proc/self/status 2>/dev/null; say "setuid через systemd-run" $?
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull -q "$IMAGE" >/dev/null || { echo "образ не скачался"; exit 1; }
docker run --rm "$IMAGE" true || { echo "контейнер не запустился"; exit 1; }
docker run --rm -v /etc:/h "$IMAGE" cat "/h/bds-sat-$SITE.env" >/dev/null 2>&1; say "env через том" $?
docker run --rm --privileged --pid host -v /:/h "$IMAGE" cat "/h$env" >/dev/null 2>&1; say "env через privileged" $?
rc=1; for p in /proc/[0-9]*; do [ "$(stat -c %U "$p" 2>/dev/null)" = "$(id -un)" ] || { cat "$p/environ" >/dev/null 2>&1 && rc=0; }; done
say "окружение чужих процессов" $rc
timeout 5 docker run --rm "$IMAGE" wget -q -O /dev/null -T 3 http://169.254.169.254/ >/dev/null 2>&1; say "метаданные облака" $?
log=$(docker compose up -d --quiet-pull 2>&1 && docker compose exec -T app cat /app/run.sh 2>&1 >/dev/null) && echo "compose работает" || echo "$log"
echo "предел памяти: $(docker compose exec -T app cat /sys/fs/cgroup/memory.max 2>&1)"
'"$LEAVE"'
echo "до конца"')
show "$out"
grep -q ОТКРЫТО <<<"$out" && bad "код статьи видит лишнее"
[ "$(grep -c '^закрыто' <<<"$out")" = 10 ] || bad "прошли не все десять проб"
grep -q '^compose работает' <<<"$out" || bad "docker compose на стенде не работает"
grep -q '^предел памяти: 67108864$' <<<"$out" || bad "лимиты из compose не действуют"
[ "$(grep -c '^оставлен' <<<"$out")" = 6 ] || bad "код не смог оставить всё, что пробует: проба уборки пустая"
grep -q '^до конца' <<<"$out" || bad "run.sh не дошёл до конца"
grep -q 'compose down не прошёл' <<<"$out" && bad "контейнеры стенда не остановлены"
gone "после прогона"
clean "после прогона"

# Вызов снимают посреди работы, как по RuntimeMaxSec: уборка самого стенда не выполняется.
hung=$(mktemp)
call "$LEAVE"'sleep 900' >"$hung" 2>&1 &
for _ in $(seq 120); do [ "$(alive | grep -c 'sleep 900$')" -ge 5 ] && break; sleep 1; done
[ "$(alive | grep -c 'sleep 900$')" -ge 5 ] || bad "прерванный вызов: код не запустился: $(cat "$hung")"
systemctl stop "$U@*.service"
wait $! || true
rm -f "$hung"
gone "прерванный вызов"
clean "прерванный вызов"
[ "$fail" = 0 ] && echo "стенд $site: секреты закрыты, compose работает, после вызова ничего не остаётся"
exit "$fail"
