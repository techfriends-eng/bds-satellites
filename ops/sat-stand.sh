#!/usr/bin/env bash
# Стенд от отдельного пользователя (ADR 0009). Запускает systemd на подключение к /run/bds-sat-<site>-stand.sock
# (ops/stand/, ставит ops/stand-setup.sh): запрос — JSON в stdin, ответ — JSON в stdout, протокол src/lib/remote/remote.ts.
set -euo pipefail
PKG="$(cd "$(dirname "$0")/.." && pwd)"

# Чужой пользователь или лишняя группа (docker, группа сайта) вернули бы коду статьи секреты: лучше не запускать ничего.
if [ "$(id -un) $(id -nG)" != "bds-sat-stand bds-sat-stand" ]; then
  printf '{"ok":false,"error":"стенд идёт от %s с группами «%s», нужен bds-sat-stand без лишних групп"}' "$(id -un)" "$(id -nG)"
  exit 0
fi
# cat с обеих сторон: сокет для node неблокирующий, длинный ответ обрывался бы на выходе процесса.
cat | node --no-warnings=ExperimentalWarning "$PKG/dist/cli.js" remote | cat
