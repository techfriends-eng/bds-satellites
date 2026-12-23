#!/usr/bin/env bash
# Стенд от отдельного пользователя с rootless Docker (ADR 0009). Ставит владелец на auto08, по одному сайту:
#   sudo /opt/bds-sat-<site>/node_modules/bds-satellites/ops/stand-setup.sh <site>
# Идемпотентно. Ничего не включает: такт пойдёт этим путём после SAT_STAND_SOCKET в env сайта и stand-check.sh.
set -euo pipefail
site=${1:?site, например kafka}
[[ $site =~ ^[a-z0-9]+$ ]] || { echo "имя сайта: строчные буквы и цифры" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "нужен root: sudo $0 $site" >&2; exit 2; }
SU="bds-sat-$site"
U=bds-sat-stand
HOME_U="/var/lib/$U"
UNITS="$(cd "$(dirname "$0")" && pwd)/stand"
id "$SU" >/dev/null 2>&1 || { echo "нет пользователя сайта $SU" >&2; exit 1; }

if ! { command -v newuidmap && command -v slirp4netns && command -v dockerd-rootless-setuptool.sh; } >/dev/null; then
  apt-get update -qq
  # Пакет есть только в репозитории Docker; у docker.io из Ubuntu скрипты rootless лежат иначе.
  apt-cache show docker-ce-rootless-extras >/dev/null 2>&1 || {
    echo "нет пакета docker-ce-rootless-extras: на хосте нужен репозиторий download.docker.com" >&2
    exit 1
  }
  apt-get install -y -qq uidmap slirp4netns docker-ce-rootless-extras
fi

# --add-subids-for-system: системному пользователю диапазон subuid сам не выдаётся, без него rootless Docker не стартует.
id "$U" >/dev/null 2>&1 || useradd --system --user-group --add-subids-for-system \
  --create-home --home-dir "$HOME_U" --shell /usr/sbin/nologin "$U"
[ "$(id -nG "$U")" = "$U" ] || { echo "$U состоит в лишних группах: $(id -nG "$U")" >&2; exit 1; }
for f in /etc/subuid /etc/subgid; do
  grep -q "^$U:" "$f" || { echo "нет диапазона $U в $f" >&2; exit 1; }
done
chmod 750 "$HOME_U"
install -d -o "$U" -g "$U" -m 750 "$HOME_U/runs"

uid=$(id -u "$U")
install -D -m 644 "$UNITS/user.slice.conf" "/etc/systemd/system/user-$uid.slice.d/50-bds-sat-stand.conf"
install -D -m 644 "$UNITS/user@.service.conf" "/etc/systemd/system/user@$uid.service.d/50-bds-sat-stand.conf"
for unit in .socket @.service; do
  sed -e "s/__SITE__/$site/g" -e "s/__UID__/$uid/g" "$UNITS/site-stand$unit" \
    | install -m 644 /dev/stdin "/etc/systemd/system/$SU-stand$unit"
done
systemctl daemon-reload
# linger: менеджер пользователя, а с ним Docker, живёт без входа в систему и поднимается при загрузке.
loginctl enable-linger "$U"
for _ in $(seq 20); do [ -S "/run/user/$uid/bus" ] && break; sleep 1; done

as() { (cd "$HOME_U" && runuser -u "$U" -- env HOME="$HOME_U" PATH=/usr/sbin:/usr/bin:/sbin:/bin \
  XDG_RUNTIME_DIR="/run/user/$uid" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$uid/bus" "$@"); }
as systemctl --user cat docker.service >/dev/null 2>&1 || as dockerd-rootless-setuptool.sh install
as systemctl --user enable --now docker.service
systemctl enable --now "$SU-stand.socket"
echo "готово: /run/$SU-stand.sock. Дальше: $(dirname "$0")/stand-check.sh $site, потом SAT_STAND_SOCKET в /etc/$SU.env"
