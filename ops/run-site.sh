#!/usr/bin/env bash
# Такт сайта (ADR 0002 §3) на auto08 (ADR 0007), схемы и превью там же. Код статьи идёт на progon (SAT_STAND_HOST,
# ADR 0010); без этой переменной он запускается здесь, это откат. ExecStart юнита bds-sat-<site>.service (окружение — /etc/bds-sat-<site>.env).
#   - таймер срабатывает несколько раз в сутки; `sat tick` делает у каждой темы не больше одного шага,
#     новые темы выбирает первым тактом недели сайта (с 00:00 МСК schedule.day), расход — в потолке недели;
#   - SAT_FORCE=1 — полный прогон всех шагов (`sat run`), вручную через юнит;
#   - пауза: файл $SAT_STATE_DIR/PAUSE;
#   - память (только без SAT_STAND_HOST): чужие контейнеры с лимитами больше 6 ГБ — ждём час, до 3 раз, затем пропуск с записью в журнал;
#   - lock $RUNTIME_DIRECTORY/run.lock: второй такт того же сайта не стартует, пока lock держит живой процесс
#     (пока сайт жил на progon, до ADR 0007, по нему же сторож простоя считал сервер занятым);
#   - общий flock на каталоге сайта: пока идёт деплой (он берёт исключительный), такт ждёт до 20 минут.
# Код 1 (с 0.1.79) — упал прогон, ошибка этапа по статье (LLM, стенд, WP) или журнал не записан: юнит failed,
# OnFailure шлёт alert@ (не чаще раза в сутки, RUNBOOK §7). PAUSE и занятый lock — 0.
set -euo pipefail
PKG="$(cd "$(dirname "$0")/.." && pwd)"
sat() { node --no-warnings=ExperimentalWarning "$PKG/dist/cli.js" "$@"; }

if [ -e "$SAT_STATE_DIR/PAUSE" ]; then
  echo "PAUSE — пропуск"
  exit 0
fi

# Вне юнита lock попал бы в /tmp мимо $RUNTIME_DIRECTORY: такт юнита его не увидит и пойдёт параллельно
# (а пока сайт жил на progon, сторож простоя не видел такой lock и выключал сервер посреди прогона).
if [ -z "${RUNTIME_DIRECTORY:-}" ]; then
  echo "запуск только через юнит: RUNBOOK сайта §9 (bds-prompts/ops/sat_run.sh)" >&2
  exit 2
fi
exec 9>"$RUNTIME_DIRECTORY/run.lock"
flock -n 9 || { echo "прогон уже идёт"; exit 0; }
exec 8<"${SAT_SITE_DIR:-$PWD}"
flock -s -w "${SAT_LOCK_WAIT:-1200}" 8 || { echo "деплой держит каталог сайта дольше ${SAT_LOCK_WAIT:-1200} с" >&2; exit 1; }

others_mb() {
  local total=0 id mem
  for id in $(docker ps -q); do
    mem=$(docker inspect -f '{{.HostConfig.Memory}}' "$id")
    total=$((total + mem / 1048576))
  done
  echo "$total"
}
# Код статьи на progon (SAT_STAND_HOST): здесь его контейнеров нет, очередь держит ops/sat-stand.sh там.
for try in 1 2 3 4; do
  [ -n "${SAT_STAND_HOST:-}" ] && break
  used=$(others_mb)
  [ "$used" -le 6144 ] && break
  if [ "$try" = 4 ]; then
    echo "память: чужие контейнеры ${used} МБ > 6144 — пропуск"
    sat note "пропуск: чужие контейнеры ${used} МБ"
    exit 0
  fi
  echo "память: чужие контейнеры ${used} МБ, жду час ($try/3)"
  sleep 3600
done

# SAT_COMMAND — команда автора над черновиками через тот же юнит и lock: «rework 636», «rerender 11 15».
# Без кавычек намеренно: команда и id разделяются пробелами.
default=tick
[ "${SAT_FORCE:-0}" = 1 ] && default=run
# shellcheck disable=SC2086
sat ${SAT_COMMAND:-$default}
