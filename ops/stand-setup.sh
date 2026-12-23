#!/usr/bin/env bash
# Сторона стенда на progon (ADR 0010), по одному сайту. Зовёт ops/deploy-stand.sh от root:
#   stand-setup.sh <site> [открытый ключ bds-sat-<site>@auto08] [коммит]
# Идемпотентно. Без ключа обновляет файлы и юниты, вход не трогает.
#   bds-sat-<site>        вход по ssh: только принудительная команда sat-remote.sh, без Docker и секретов
#   bds-sat-<site>-stand  код статьи: свой rootless Docker внутри юнита
set -euo pipefail
site=${1:?site, например kafka}
key=${2:-}
# 18 знаков: с приставкой и -stand имя пользователя упирается в 32.
[[ $site =~ ^[a-z0-9]{1,18}$ ]] || { echo "имя сайта: строчные буквы и цифры, до 18" >&2; exit 2; }
[[ -z $key || $key =~ ^ssh-ed25519\ [A-Za-z0-9+/]+={0,2}(\ [A-Za-z0-9@._-]+)?$ ]] || { echo "ключ не ssh-ed25519" >&2; exit 2; }
[ "$(id -u)" = 0 ] || { echo "нужен root: sudo $0 $site" >&2; exit 2; }
SU="bds-sat-$site"
U="$SU-stand"
src="$(cd "$(dirname "$0")" && pwd)"
DEST=/opt/bds-sat-stand

# Docker и rootlesskit на progon ставит attestor (bds-content-grok, ops/attest/install_progon.sh). Здесь их не ставим:
# обновление docker.io перезапустило бы Docker посреди чужого прогона.
for c in docker node dockerd-rootless.sh rootlesskit slirp4netns newuidmap; do
  command -v "$c" >/dev/null || { echo "нет $c" >&2; exit 1; }
done
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 22 ] || { echo "нужен node 22+" >&2; exit 1; }
# Без dbus.socket systemd стенда не даёт шину, и Docker стенда не ставит лимиты.
[ -e /usr/lib/systemd/user/dbus.socket ] || DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends dbus-user-session

# --add-subids-for-system: системному пользователю диапазон subuid сам не выдаётся, без него rootless Docker не стартует.
id "$SU" >/dev/null 2>&1 || useradd --system --user-group --no-create-home --home-dir "/var/lib/$SU" --shell /bin/bash "$SU"
id "$U" >/dev/null 2>&1 || useradd --system --user-group --add-subids-for-system \
  --no-create-home --home-dir "/var/lib/$U" --shell /usr/sbin/nologin "$U"
for u in "$SU" "$U"; do
  [ "$(id -nG "$u")" = "$u" ] || { echo "$u состоит в лишних группах: $(id -nG "$u")" >&2; exit 1; }
done
# sshd ищет ключи в доме из passwd: у пользователя, оставшегося от прежней схемы, он мог быть другим.
[ "$(getent passwd "$SU" | cut -d: -f6)" = "/var/lib/$SU" ] || { echo "дом $SU не /var/lib/$SU" >&2; exit 1; }
for f in /etc/subuid /etc/subgid; do
  grep -q "^$U:" "$f" || { echo "нет диапазона $U в $f" >&2; exit 1; }
done

# Замок attestor-а: он создаёт файл сам при первом задании, а стенду файл нужен сразу после загрузки.
cat >/etc/tmpfiles.d/bds-sat-stand.conf <<'CONF'
d /run/bds-sat-attest 0755 root root -
f /run/bds-sat-attest/run.lock 0644 root root -
CONF
systemd-tmpfiles --create /etc/tmpfiles.d/bds-sat-stand.conf

# Файлы общие для всех сайтов, пишет только root. mv: идущий прогон дочитывает прежний скрипт.
install -d -m 755 "$DEST" "$DEST/stand" "$DEST/runner"
for f in sat-remote.sh sat-stand.sh stand-check.sh stand/boot.mjs stand/client.mjs runner/runner.js runner/serve.js; do
  mode=755; [[ $f == *js ]] && mode=644
  install -m "$mode" "$src/$f" "$DEST/$f.new"
  mv -fT "$DEST/$f.new" "$DEST/$f"
done
echo "${3:-неизвестно}" >"$DEST/COMMIT"

uid=$(id -u "$U")
install -D -m 644 "$src/stand/user.slice.conf" "/etc/systemd/system/user-$uid.slice.d/50-bds-sat-stand.conf"
for unit in .socket @.service; do
  sed -e "s/__SITE__/$site/g" -e "s/__UID__/$uid/g" "$src/stand/site-stand$unit" | install -m 644 /dev/stdin "/etc/systemd/system/$U$unit"
done
systemctl daemon-reload
systemctl enable --now "$U.socket"

# Дом и ключи принадлежат root: пользователь входа не может ни добавить себе ключ, ни снять принудительную команду.
if [ -n "$key" ]; then
  install -d -o root -g root -m 755 "/var/lib/$SU" "/var/lib/$SU/.ssh"
  printf 'restrict,command="%s" %s\n' "$DEST/sat-remote.sh" "$key" | install -m 644 /dev/stdin "/var/lib/$SU/.ssh/authorized_keys"
fi
echo "готово: /run/$U.sock, коммит $(cat "$DEST/COMMIT"). Дальше: sudo $DEST/stand-check.sh $site"
