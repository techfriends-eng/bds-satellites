#!/usr/bin/env bash
# Деплой сайта-спутника и конфига offers на auto08 (ADR 0007, 0008; handbook standards/07). Обычный путь —
# ops-MCP auto08: ops_run deploy-bds-sat-<site> (kafka, spark, python) и deploy-bds-offers. Вручную, в клоне сайта
# от его пользователя:
#   ssh auto08 'sudo -u bds-sat-<site> -H bash -lc "cd /opt/bds-sat-<site> && node_modules/bds-satellites/ops/deploy-site.sh"'
# На progon сайты не живут и деплой туда не ходит.
# Первый деплой — ops/install-site.sh сайта. Шаги: чистое дерево → ff-only → npm install (сборка пакета
# по prepare) → образ визуализации → selfcheck → smoke (sat sync пишет журнал хаба).
set -euo pipefail
site_dir=$(pwd)
[ -z "$(git status --porcelain)" ] || { echo "грязное дерево в $site_dir — отказ без изменений" >&2; exit 1; }
git fetch -q
git merge -q --ff-only '@{u}' || { echo "fast-forward невозможен — отказ" >&2; exit 1; }
npm install --no-audit --no-fund
set -a
# shellcheck source=/dev/null  # env сайта на хосте, имя по каталогу клона
. "/etc/$(basename "$site_dir").env"
set +a
# mode offers (ADR 0005 п. 5): схем и превью нет — образ визуализации не нужен, Docker на хосте тоже.
# SAT_STAND_HOST (ADR 0007): образ собирается на хосте стенда его деплоем, здесь не нужен.
if [ -z "${SAT_STAND_HOST:-}" ] && [ "$(SAT_SITE_DIR="$site_dir" node node_modules/bds-satellites/dist/cli.js mode)" != offers ]; then
  node_modules/bds-satellites/ops/build-visuals.sh
fi
node_modules/bds-satellites/ops/selfcheck.sh
node node_modules/bds-satellites/dist/cli.js sync
echo "деплой: $(git log --oneline -1), bds-satellites $(cat node_modules/bds-satellites/VERSION)"
