#!/usr/bin/env bash
# Вход сайта на progon (ADR 0010). Принудительная команда ключа bds-sat-<site>@auto08 в authorized_keys пользователя
# bds-sat-<site>, ставит ops/stand-setup.sh. Пользователь сам ничего не запускает: ни Docker, ни секретов у него нет,
# запрос уходит в сокет стенда. SSH_ORIGINAL_COMMAND не исполняется, различается только слово ping (ops/progon-up.sh).
# Сторож простоя progon считает занятостью саму ssh-сессию.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
# Хост гаснет, а ssh ещё отвечает: тот же код, что у недоступного хоста, клиент включит его заново.
if [ -e "${SAT_STOPPING:-/run/progon-idle.stopping}" ]; then
  echo "progon выключается" >&2
  exit 255
fi
[ "${SSH_ORIGINAL_COMMAND:-}" != ping ] || { echo "стенд отвечает"; exit 0; }
exec node "$here/stand/client.mjs" "/run/$(id -un)-stand.sock"
