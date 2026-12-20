#!/usr/bin/env bash
# С ADR 0008 (2026-12-18) спутники это не используют: стенд и картинки идут на auto08 локально. Файл оставлен
# в пакете для отката на схему ADR 0007.
# Сторона progon для стенда и картинок (ADR 0007). Принудительная команда ключа сайта в
# ~bds-sat-<site>/.ssh/authorized_keys на progon:
#   command="/opt/bds-sat-<site>/node_modules/bds-satellites/ops/sat-remote.sh",no-pty,no-port-forwarding,no-agent-forwarding,no-X11-forwarding ssh-ed25519 AAAA... bds-sat-<site>@auto08
# Запрос — JSON в stdin, ответ — JSON в stdout (src/lib/remote/remote.ts). SSH_ORIGINAL_COMMAND не исполняется.
# Сторож простоя progon считает занятостью саму ssh-сессию (sshd: bds-sat-<site>@notty), lock не нужен.
set -euo pipefail
PKG="$(cd "$(dirname "$0")/.." && pwd)"
export SAT_STAND_BASE="${SAT_STAND_BASE:-/var/lib/$(id -un)/stand}"

# Память: чужие контейнеры с лимитами больше 6 ГБ — отказ, тема пойдёт следующим тактом (раньше это ждал run-site.sh).
total=0
for id in $(docker ps -q); do
  mem=$(docker inspect -f '{{.HostConfig.Memory}}' "$id")
  total=$((total + mem / 1048576))
done
if [ "$total" -gt 6144 ]; then
  printf '{"ok":false,"error":"память: чужие контейнеры %s МБ > 6144, ждёт следующий такт"}' "$total"
  exit 0
fi
exec node --no-warnings=ExperimentalWarning "$PKG/dist/cli.js" remote
