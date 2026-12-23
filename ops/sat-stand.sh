#!/usr/bin/env bash
# Стенд на progon от отдельного пользователя (ADR 0010). Запускает systemd на подключение к /run/bds-sat-<site>-stand.sock
# (ops/stand/, ставит ops/stand-setup.sh): запрос — JSON в stdin, ответ — JSON в stdout, договор src/lib/remote/remote.ts.
# Поднимает свой rootless Docker на время вызова. Между вызовами остаются только образы.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# Образы копятся у каждого из трёх сайтов отдельно, диск один на всех, вместе с attestor-ом: своё стирается и по размеру,
# и когда на диске мало места.
DISK_MAX_MB=12288
FREE_MIN_MB=12288
CLEAN_S=180
DOCKER_S=60
# Сколько ждать чужой прогон. Вместе с самим прогоном и уборкой меньше RuntimeMaxSec юнита.
WAIT_S=1200
ATTEST_LOCK=/run/bds-sat-attest/run.lock
# Запрос дочитывается, иначе клиент вместо причины видит обрыв соединения.
refuse() { cat >/dev/null; printf '{"ok":false,"error":"%s"%s}' "$1" "${2:-}"; exit 0; }
# Занятый стенд — не сбой: тема ждёт следующего такта без тревоги.
busy() { refuse "$1" ',"busy":true'; }

# Чужой пользователь или лишняя группа (docker, группа сайта) вернули бы коду статьи секреты: лучше не запускать ничего.
me=$(id -un)
[[ $me =~ ^bds-sat-[a-z0-9]+-stand$ && $(id -nG) = "$me" ]] ||
  refuse "стенд идёт от $me с группами «$(id -nG)», нужен bds-sat-<site>-stand без лишних групп"

data="$STATE_DIRECTORY/docker"
mkdir -p /tmp/home /tmp/runs
export HOME=/tmp/home XDG_RUNTIME_DIR="$RUNTIME_DIRECTORY" DOCKER_HOST="unix://$RUNTIME_DIRECTORY/docker.sock" \
  SAT_STAND_BASE=/tmp/runs
# Один прогон на весь progon. Замок тот же, что держит attestor статей BigDataSchool на время задания: стороны ждут
# друг друга, а сайты между собой. Attestor открывает файл сам, здесь хватает чтения.
exec 9<"$ATTEST_LOCK" || refuse "нет замка $ATTEST_LOCK, нужен ops/stand-setup.sh"
while :; do
  left=$((WAIT_S - SECONDS))
  [ "$left" -gt 0 ] || busy "на progon чужие контейнеры или selfcheck: containerd-shim $(pgrep -cx containerd-shim || true)"
  flock -w "$left" 9 || busy "замок стенда занят другим прогоном"
  # Прогон BigDataSchool по ssh замка не берёт, его видно по процессам и контейнерам: своих сейчас ещё нет.
  pgrep -x containerd-shim >/dev/null || pgrep -f 'selfcheck\.(py|sh)' >/dev/null || break
  # Ждём без замка, иначе attestor терял бы на этом своё время.
  flock -u 9
  sleep 10
done

# Каталог писал код прошлой статьи. Остаётся только хранилище образов: контейнеры с --restart, swarm и плагины поднялись бы
# вместе с Docker, а посторонние файлы копились бы мимо предела.
# Файлы контейнеров принадлежат диапазону subuid, поэтому уборка идёт из того же пространства пользователей.
# shellcheck disable=SC2016 # раскрывает внутренний bash
timeout -k 5 "$CLEAN_S" rootlesskit bash -ec '
  find "$1" -mindepth 1 -maxdepth 1 ! \( -name docker -type d \) -exec rm -rf {} +
  mkdir -p "$1/docker"
  find "$1/docker" -mindepth 1 -maxdepth 1 ! \( \( -name image -o -name overlay2 -o -name containerd \) -type d \) -exec rm -rf {} +
  # Сбой du или df останавливает уборку: без числа образы стирались бы на каждом вызове.
  set -o pipefail
  size=$(du -sm "$1/docker" | cut -f1)
  avail=$(df -m --output=avail "$1" | tail -1)
  if [ "$size" -ge "$2" ] || [ "$avail" -lt "$3" ]; then rm -rf "$1"/docker/*; fi
  ' _ "$STATE_DIRECTORY" "$DISK_MAX_MB" "$FREE_MIN_MB" </dev/null >&2 9>&- ||
  refuse "хранилище стенда не убралось, следующий вызов продолжит; причина в журнале юнита"
free=$(df -m --output=avail "$STATE_DIRECTORY" | tail -1) || refuse "df на progon не ответил, причина в журнале юнита"
[ "$free" -ge "$FREE_MIN_MB" ] ||
  refuse "на progon свободно $((free)) МБ, нужно $FREE_MIN_MB: своё стенд стёр, место занято чужим"

# Лимиты cpu и памяти из compose rootless Docker умеет только через systemd: свой экземпляр, в cgroup этого же вызова.
export DBUS_SESSION_BUS_ADDRESS="unix:path=$XDG_RUNTIME_DIR/bus"
setpriv --no-new-privs /usr/lib/systemd/systemd --user </dev/null >&2 9>&- &
for _ in $(seq 20); do [ -S "$XDG_RUNTIME_DIR/bus" ] && break; sleep 0.5; done
[ -S "$XDG_RUNTIME_DIR/bus" ] || refuse "systemd стенда не поднялся, причина в журнале юнита"
# Старт сети в rootlesskit изредка падает с «nsenter: cannot open /proc/<pid>/ns/net», демон тогда завершается сам.
# Помогает второй запуск. Живого, но не ответившего демона не трогаем: рядом с ним второй не поднять.
for _ in 1 2; do
  dockerd-rootless.sh --data-root "$data" --exec-opt native.cgroupdriver=systemd \
    </dev/null >&2 9>&- &
  dockerd=$!
  deadline=$((SECONDS + DOCKER_S))
  while [ "$SECONDS" -lt "$deadline" ]; do
    timeout 5 docker version >/dev/null 2>&1 && break 2
    kill -0 "$dockerd" 2>/dev/null || break
    sleep 1
  done
  if kill -0 "$dockerd" 2>/dev/null; then break; fi
  echo "Docker стенда завершился при старте" >&2
done
timeout 5 docker version >/dev/null 2>&1 || refuse "Docker стенда не поднялся, причина в журнале юнита"

# cat с обеих сторон: сокет для node неблокирующий, длинный ответ обрывался бы на выходе процесса.
cat | setpriv --no-new-privs node "$here/stand/boot.mjs" 9>&- | cat

# Всё живое снимет systemd вместе с юнитом; здесь освобождается место на диске.
timeout 60 bash -c 'docker ps -aq | xargs -r docker rm -fv; docker volume prune -af; docker network prune -f' >&2 </dev/null 9>&- || true
