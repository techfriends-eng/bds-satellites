#!/usr/bin/env bash
# Деплой сайта-спутника и конфига offers на auto08 (ADR 0007, 0010; handbook standards/07). Обычный путь —
# ops-MCP auto08: ops_run deploy-bds-sat-<site> (kafka, spark, python) и deploy-bds-offers. Вручную, в клоне сайта
# от его пользователя:
#   ssh auto08 'sudo -u bds-sat-<site> -H bash -lc "cd /opt/bds-sat-<site> && node_modules/bds-satellites/ops/deploy-site.sh"'
# На progon сайты не живут, там запускается только код статей: раннер приезжает с запросом, деплой туда не ходит.
# Первый деплой — ops/install-site.sh сайта. Шаги: чистое дерево → ff-only → npm install (сборка пакета
# по prepare) → образ визуализации → selfcheck → smoke (sat sync пишет журнал хаба).
set -euo pipefail
site_dir=$(pwd)
# Деплой и такт не идут вместе: npm install посреди такта подменил бы его код и промпты. Замок — flock на каталоге
# сайта: деплой берёт исключительный, run-site.sh общий. bds-ops (deploy-bds-sat-*) держит его сам, ещё до своего
# npm install, и передаёт SAT_DEPLOY_LOCKED=1. Такт бывает долгим, поэтому отказ, а не ожидание до конца.
if [ "${SAT_DEPLOY_LOCKED:-}" != 1 ]; then
  exec 8<"$site_dir"
  flock -x -w "${SAT_LOCK_WAIT:-300}" 8 || { echo "такт сайта ещё идёт — отказ без изменений, повторить после него" >&2; exit 1; }
fi
[ -z "$(git status --porcelain)" ] || { echo "грязное дерево в $site_dir — отказ без изменений" >&2; exit 1; }
git fetch -q
git merge -q --ff-only '@{u}' || { echo "fast-forward невозможен — отказ" >&2; exit 1; }
npm install --no-audit --no-fund
set -a
# shellcheck source=/dev/null  # env сайта на хосте, имя по каталогу клона
. "/etc/$(basename "$site_dir").env"
set +a
# mode offers (ADR 0005 п. 5): схем и превью нет — образ визуализации не нужен, Docker на хосте тоже.
# Схемы и превью рисуются здесь и тогда, когда код статьи идёт на progon (SAT_STAND_HOST).
if [ "$(SAT_SITE_DIR="$site_dir" node node_modules/bds-satellites/dist/cli.js mode)" != offers ]; then
  node_modules/bds-satellites/ops/build-visuals.sh
fi
node_modules/bds-satellites/ops/selfcheck.sh
node node_modules/bds-satellites/dist/cli.js sync
echo "деплой: $(git log --oneline -1), bds-satellites $(cat node_modules/bds-satellites/VERSION)"
