#!/usr/bin/env bash
# С ADR 0008 (2026-12-18) спутники это не используют: стенд и картинки идут на auto08 локально. Файл оставлен
# в пакете для отката на схему ADR 0007.
# Деплой стороны стенда сайта на progon (ADR 0007 п. 2 и 4): только пакет для sat-remote и образ визуализации.
# На progon нет секретов сайта, deploy key и git: package.json и package-lock.json приходят tar-ом в stdin из клона
# сайта на auto08. Запуск с хоста, у которого есть ssh к обоим (wsa100):
#   ssh auto08 'sudo tar -C /opt/bds-sat-<site> -cf - package.json package-lock.json' \
#     | ssh progon 'sudo -u bds-sat-<site> -H bash -c "cd /opt/bds-sat-<site> && node_modules/bds-satellites/ops/deploy-stand.sh"'
# Шаги: файлы из stdin → npm ci (сборка пакета по prepare) → образ визуализации → версия. Без env, selfcheck и sync:
# они нужны конвейеру на auto08 (ops/deploy-site.sh), а не стенду.
set -euo pipefail
site_dir=$(pwd)
case "$site_dir" in
  /opt/bds-sat-*) ;;
  *) echo "запуск из /opt/bds-sat-<site>, а не из $site_dir" >&2; exit 1 ;;
esac
[ -t 0 ] && { echo "нет tar в stdin: package.json и package-lock.json из клона сайта на auto08" >&2; exit 1; }

tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
tar -C "$tmp" -xf - package.json package-lock.json
for f in package.json package-lock.json; do
  node -e 'JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"))' "$tmp/$f"
done
cp "$tmp/package.json" "$tmp/package-lock.json" "$site_dir/"

npm ci --no-audit --no-fund
node_modules/bds-satellites/ops/build-visuals.sh
echo "деплой стенда: $(basename "$site_dir"), bds-satellites $(cat node_modules/bds-satellites/VERSION)"
