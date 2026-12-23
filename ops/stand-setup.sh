#!/usr/bin/env bash
# Стенд от отдельного пользователя с rootless Docker (ADR 0009). Ставит владелец на auto08, по одному сайту:
#   sudo /opt/bds-sat-<site>/node_modules/bds-satellites/ops/stand-setup.sh <site>
# Идемпотентно. Ничего не включает: такт пойдёт этим путём после SAT_STAND_SOCKET в env сайта и stand-check.sh.
set -euo pipefail
site=${1:?site, например kafka}
# 18 знаков: с приставкой и -stand имя пользователя упирается в 32.
[[ $site =~ ^[a-z0-9]{1,18}$ ]] || { echo "имя сайта: строчные буквы и цифры, до 18" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "нужен root: sudo $0 $site" >&2; exit 2; }
SU="bds-sat-$site"
U="$SU-stand"
UNITS="$(cd "$(dirname "$0")" && pwd)/stand"
id "$SU" >/dev/null 2>&1 || { echo "нет пользователя сайта $SU" >&2; exit 1; }

# dbus.socket из dbus-user-session: без него systemd стенда не даёт шину, и Docker стенда не ставит лимиты.
if ! { command -v newuidmap && command -v slirp4netns && command -v dockerd-rootless.sh &&
  ls /usr/lib/systemd/user/dbus.socket; } >/dev/null 2>&1; then
  # Версия ровно та, что у общего Docker: более новый пакет потянул бы обновление docker-ce, а с ним перезапуск всех
  # контейнеров хоста. У docker.io из Ubuntu такого пакета нет, скрипты rootless там лежат иначе.
  ver=$(dpkg-query -W -f '${Version}' docker-ce 2>/dev/null) || { echo "Docker на хосте не из пакета docker-ce: отказ" >&2; exit 1; }
  apt-get update -qq
  apt-get install -y -qq uidmap slirp4netns dbus-user-session "docker-ce-rootless-extras=$ver"
  [ "$(dpkg-query -W -f '${Version}' docker-ce)" = "$ver" ] || echo "ВНИМАНИЕ: docker-ce обновился, проверь контейнеры хоста" >&2
fi

# --add-subids-for-system: системному пользователю диапазон subuid сам не выдаётся, без него rootless Docker не стартует.
id "$U" >/dev/null 2>&1 || useradd --system --user-group --add-subids-for-system \
  --no-create-home --home-dir "/var/lib/$U" --shell /usr/sbin/nologin "$U"
[ "$(id -nG "$U")" = "$U" ] || { echo "$U состоит в лишних группах: $(id -nG "$U")" >&2; exit 1; }
for f in /etc/subuid /etc/subgid; do
  grep -q "^$U:" "$f" || { echo "нет диапазона $U в $f" >&2; exit 1; }
done

uid=$(id -u "$U")
install -D -m 644 "$UNITS/user.slice.conf" "/etc/systemd/system/user-$uid.slice.d/50-bds-sat-stand.conf"
for unit in .socket @.service; do
  sed -e "s/__SITE__/$site/g" -e "s/__UID__/$uid/g" "$UNITS/site-stand$unit" | install -m 644 /dev/stdin "/etc/systemd/system/$U$unit"
done
systemctl daemon-reload
systemctl enable --now "$U.socket"
echo "готово: /run/$U.sock. Дальше: $(dirname "$0")/stand-check.sh $site, потом SAT_STAND_SOCKET в /etc/$SU.env"
