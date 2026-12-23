#!/usr/bin/env bash
# Поставить или обновить сторону стенда на progon (ADR 0010). Запуск на wsa100 из клона пакета, progon включён:
#   ops/deploy-stand.sh kafka [файл с открытым ключом bds-sat-kafka@auto08]
# Нужен при первой установке сайта и при правке ops/sat-remote.sh, ops/sat-stand.sh, ops/stand*. Обычный деплой сайта его
# не требует: раннер приезжает с каждым запросом. Секретов на progon не кладёт.
set -euo pipefail
site=${1:?site, например kafka}
key=${2:+$(cat "$2")}
cd "$(dirname "$0")/.."
[ -z "$(git status --porcelain -- ops src)" ] || { echo "правки в ops или src не закоммичены: отказ" >&2; exit 1; }
# Раннер нужен здесь только пробе stand-check.sh: статьи привозят свой.
npm run -s build
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
mkdir "$tmp/ops" "$tmp/ops/runner"
cp -R ops/sat-remote.sh ops/sat-stand.sh ops/stand-setup.sh ops/stand-check.sh ops/stand "$tmp/ops/"
cp dist/lib/stand/runner.js dist/lib/stand/serve.js "$tmp/ops/runner/"
dir=$(ssh "${PROGON_SSH:-progon}" mktemp -d /tmp/bds-sat-stand.XXXXXX)
# shellcheck disable=SC2029 # путь раскрывается здесь
cleanup() { rm -rf "$tmp"; ssh "${PROGON_SSH:-progon}" "rm -rf '$dir'"; }
trap cleanup EXIT
# shellcheck disable=SC2029
tar -C "$tmp" -cf - ops | ssh "${PROGON_SSH:-progon}" "tar -C '$dir' -xf -"
# shellcheck disable=SC2029
ssh "${PROGON_SSH:-progon}" "sudo '$dir/ops/stand-setup.sh' $(printf '%q ' "$site" "$key" "$(git rev-parse --short HEAD)")"
