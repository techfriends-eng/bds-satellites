#!/usr/bin/env bash
# Готовность окружения сайта-спутника на auto08 (ADR 0007, 0008). Выход 0 — всё готово. Запуск от пользователя сайта:
#   sudo -u bds-sat-<site> -H bash -lc 'set -a; . /etc/bds-sat-<site>.env; set +a; /opt/bds-sat-<site>/node_modules/bds-satellites/ops/selfcheck.sh'
set -euo pipefail

PKG="$(cd "$(dirname "$0")/.." && pwd)"
fail=0
check() {
  local name=$1
  shift
  if "$@" >/dev/null 2>&1; then
    echo "OK   $name"
  else
    echo "FAIL $name"
    fail=1
  fi
}

# mode offers (ADR 0005 п. 5): только сбор и отбор — без Docker, образа визуализации, WP и линтера.
mode=$(node "$PKG/dist/cli.js" mode 2>/dev/null || echo site)
echo "mode $mode"
check "node 22+" node -e 'process.exit(+process.versions.node.split(".")[0] >= 22 ? 0 : 1)'
[ "$mode" = offers ] || check "python3 (линтер)" python3 -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)'
# Git-зависимость не двигается в lock сайта вместе с пином пакета: сайты жили на toolkit 0.6.0 при пине v0.6.2.
check "toolkit той версии, что требует пакет" node -e '
  const { existsSync, readFileSync } = require("node:fs");
  const pkg = process.argv[1];
  const read = (p) => JSON.parse(readFileSync(p, "utf8"));
  const want = read(pkg + "/package.json").dependencies["@techfriends-eng/toolkit"].split("#v")[1];
  const near = pkg + "/node_modules/@techfriends-eng/toolkit/package.json";
  const got = read(existsSync(near) ? near : pkg + "/../@techfriends-eng/toolkit/package.json").version;
  process.exit(got === want ? 0 : 1);' "$PKG"
# Пин toolkit отстаёт от последнего тега не больше чем на 2 версии (bds-content ADR 0001, п. 7).
TK="$PKG/node_modules/@techfriends-eng/toolkit"
[ -d "$TK" ] || TK="$PKG/../@techfriends-eng/toolkit"
check "пин toolkit отстаёт не больше чем на 2 версии" bash "$TK/ops/pin_lag.sh" "$PKG/package.json"
need=(SAT_SITE_DIR SAT_STATE_DIR OPENROUTER_API_KEY SAT_DB_URL)
if [ "$mode" != offers ]; then
  if [ -n "${SAT_STAND_HOST:-}" ]; then
    # Схема ADR 0007 (с ADR 0008 не используется, оставлена для отката): Docker и образ на хосте стенда, здесь —
    # ssh до него. progon может спать: это не провал.
    if ssh -o BatchMode=yes -o ConnectTimeout=10 "$SAT_STAND_HOST" sat-remote </dev/null >/dev/null 2>&1; then
      echo "OK   хост стенда $SAT_STAND_HOST"
    else
      echo "INFO хост стенда $SAT_STAND_HOST не отвечает (выключен?), его включит SAT_STAND_UP на шаге"
    fi
  else
    check "docker доступен" docker info
    check "образ bds-sat-visuals:$(cat "$PKG/VERSION")" docker image inspect "bds-sat-visuals:$(cat "$PKG/VERSION")"
  fi
  # ADR 0009: код статьи запускает отдельный пользователь. Полная проверка изоляции — ops/stand-check.sh от root.
  if [ -n "${SAT_STAND_SOCKET:-}" ]; then
    check "сокет стенда $SAT_STAND_SOCKET" test -S "$SAT_STAND_SOCKET" -a -w "$SAT_STAND_SOCKET"
  fi
  need+=(WP_URL WP_USER WP_APP_PASSWORD)
fi
for v in "${need[@]}"; do
  check "$v задан" test -n "${!v:-}"
done
if grep -q 'claude-cli:' "${SAT_SITE_DIR:-/nonexistent}/config/site.yaml" 2>/dev/null; then
  check "claude-cli: бинарь ${SAT_CLAUDE_BIN:-claude}" command -v "${SAT_CLAUDE_BIN:-claude}"
  check "claude-cli: CLAUDE_CODE_OAUTH_TOKEN задан" test -n "${CLAUDE_CODE_OAUTH_TOKEN:-}${CLAUDE_CODE_OAUTH_TOKEN_FILE:-}"
fi
check "каталог состояния пишется" test -w "${SAT_STATE_DIR:-/nonexistent}"
check "конфиг сайта читается" node "$PKG/dist/cli.js" sync --check-config
check "brand сходится с главной сайта" node "$PKG/dist/cli.js" brand-check
# Ключи читает node из окружения: в команде их нет ни в виде аргументов, ни в истории оболочки.
check "OpenRouter: ключ принят" node -e '
  fetch("https://openrouter.ai/api/v1/key", { headers: { authorization: "Bearer " + process.env.OPENROUTER_API_KEY } })
    .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'
[ "$mode" = offers ] || check "WordPress: вход пользователя" node -e '
  const auth = Buffer.from(process.env.WP_USER + ":" + process.env.WP_APP_PASSWORD).toString("base64");
  fetch(process.env.WP_URL + "/wp-json/wp/v2/users/me", { headers: { authorization: "Basic " + auth } })
    .then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))'

exit "$fail"
