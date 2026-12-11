#!/usr/bin/env bash
# Перевод боевого потока на отдельный аккаунт Claude (токен `claude setup-token`).
# Запускает владелец на своём Mac (bash 3.2 подходит). Цели:
#   kafka, offers — auto08 (/etc/bds-sat-kafka.env, /etc/bds-offers.env), модели claude-cli:;
#   spark, python — progon через wsa100;
#   wsa100 — боевые сессии Claude Code (Wiki, Blog, scout): обёртка claude-prod и каталог
#     /usr/local/lib/claude-prod/bin с `claude`, который берёт токен боевого аккаунта (он старше /login). Секретов в аргументах и выводе нет: токен идёт в ssh только через stdin, в выводе —
# отпечаток sha256 (8 символов).
#
#   claude-account.sh save                    токен из буфера обмена → ~/.config/sat/claude-prod.token (600)
#   claude-account.sh check    [сайты]        что стоит сейчас: отпечаток токена, кэш лимитов, таймер
#   claude-account.sh apply    [сайты]        бэкап env, замена токена, сброс кэша лимитов, проба подписки
#   claude-account.sh rollback [сайты]        вернуть env из последнего бэкапа, сбросить кэш лимитов
# Цели: kafka spark python offers wsa100 (по умолчанию все).
# START_PROGON=1 — включить progon через stand_progon.sh up на wsa100, если он спит (гасит сторож простоя).
#
# Идемпотентно: apply при уже стоящем новом токене только пробует подписку. Идущий такт (юнит active)
# не трогается: сайт пропускается с кодом 1, повторить после такта.
# Защита квоты (src/lib/llm/claude-cli.ts) смотрит на лимиты того аккаунта, чей токен в env:
# сведения берутся из rate_limit_event ответа CLI и кэшируются в $SAT_STATE_DIR/claude-limits.json.
# apply и rollback убирают кэш, следующий такт делает пробу уже на нужном аккаунте.
set -euo pipefail

TOKEN_FILE="${TOKEN_FILE:-$HOME/.config/sat/claude-prod.token}"
AUTO08="${AUTO08:-auto08}"
WSA="${WSA:-wsa100}"
STAND="${STAND:-~/work/bds-wiki-articles/stand_progon.sh}"
TS=$(date -u +%Y%m%dT%H%M%SZ)

fp() { if command -v shasum >/dev/null; then shasum -a 256; else sha256sum; fi | cut -c1-8; }
die() { echo "ошибка: $*" >&2; exit 2; }

host_of() {
  case "$1" in
    kafka | offers) echo auto08 ;;
    spark | python) echo progon ;;
    wsa100) echo wsa100 ;;
    *) die "неизвестная цель $1 (есть kafka spark python offers wsa100)" ;;
  esac
}

# Удалённый вызов: скрипт и токен только в stdin.
remote() { # host, затем stdin
  if [ "$1" = auto08 ]; then
    ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$AUTO08" bash -s
  elif [ "$1" = wsa100 ]; then
    ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$WSA" bash -s
  else
    ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$WSA" ssh -T -o BatchMode=yes -o ConnectTimeout=10 progon bash -s
  fi
}

progon_ready() {
  ssh -T -o BatchMode=yes -o ConnectTimeout=10 "$WSA" \
    "ssh -o BatchMode=yes -o ConnectTimeout=5 progon true" </dev/null >/dev/null 2>&1
}

ensure_progon() {
  progon_ready && return 0
  if [ "${START_PROGON:-0}" = 1 ]; then
    echo "progon спит — включаю ($STAND up на $WSA)"
    ssh -T -o BatchMode=yes "$WSA" "$STAND up" </dev/null | tail -1
    progon_ready || die "progon не отвечает по ssh"
  else
    echo "progon спит. Повторить с START_PROGON=1 или после включения по расписанию." >&2
    return 1
  fi
}

# Тело, которое выполняется на хосте (Linux, bash 5, sudo без пароля у ubuntu).
remote_body() { # site mode token
  cat <<'EOS'
set -euo pipefail
case "$SITE" in offers) U=bds-offers ;; *) U="bds-sat-$SITE" ;; esac
ENV="/etc/$U.env"
fp() { sha256sum | cut -c1-8; }
val() { sudo sed -n "s/^$1=\"\{0,1\}\([^\"]*\)\"\{0,1\}\$/\1/p" "$ENV" | tail -1; }
[ -f "$ENV" ] || { echo "$SITE@$(hostname): нет $ENV"; exit 3; }
STATE=$(val SAT_STATE_DIR); STATE=${STATE:-/var/lib/$U}
LIM="$STATE/claude-limits.json"
cur=$(val CLAUDE_CODE_OAUTH_TOKEN)
curfp=$( [ -n "$cur" ] && printf %s "$cur" | fp || echo "нет")
unit=$(systemctl is-active "$U.service" 2>/dev/null || true)
timer=$(systemctl is-active "$U.timer" 2>/dev/null || true)
next=$(systemctl list-timers "$U.timer" --no-pager --no-legend 2>/dev/null | awk '{print $1,$2,$3}')
pause=$(sudo test -e "$STATE/PAUSE" && echo " PAUSE" || true)

limits() { # краткая строка из кэша лимитов
  sudo test -f "$LIM" || { echo "кэша лимитов нет"; return; }
  sudo cat "$LIM" | python3 -c 'import json,sys,datetime as d
l=json.load(sys.stdin); f=l.get("fiveHour") or {}; s=l.get("sevenDay") or {}
t=lambda x: d.datetime.fromtimestamp(x, d.timezone.utc).strftime("%d.%m %H:%M UTC") if x else "?"
print("кэш: статус %s, 5 ч %d %%, неделя %d %% (сброс %s), снят %s" % (l.get("status"), round(f.get("utilization",0)*100), round(s.get("utilization",0)*100), t(s.get("resetsAt")), t(l.get("at"))))'
}

probe() { # проба подписки от имени пользователя сайта, токен из env сайта
  local out
  out=$(sudo -u "$U" -H bash -c "set -a; . '$ENV'; set +a; cd /tmp; timeout 180 \"\${SAT_CLAUDE_BIN:-claude}\" -p 'Ответь одним словом: ok' --model haiku --output-format stream-json --verbose" 2>&1) || true
  printf %s "$out" | python3 -c 'import json,sys,datetime as d
lim=None; res=None
for line in sys.stdin:
    line=line.strip()
    if not line.startswith("{"): continue
    try: e=json.loads(line)
    except Exception: continue
    if e.get("type")=="rate_limit_event": lim=e.get("rate_limit_info") or {}
    elif e.get("type")=="result": res=e
t=lambda x: d.datetime.fromtimestamp(x, d.timezone.utc).strftime("%d.%m %H:%M UTC") if x else "?"
if not res or res.get("is_error"):
    msg=str((res or {}).get("result") or "нет result")[:200]
    print("ПРОБА: ОШИБКА —", msg); sys.exit(1)
if not lim: print("ПРОБА: ответ есть, событий лимитов нет"); sys.exit(1)
w=lim.get("unifiedWindows") or {}; f=w.get("five_hour") or {}; s=w.get("seven_day") or {}
print("ПРОБА: ok, статус %s, 5 ч %d %%, неделя %d %% (сброс %s)" % (lim.get("status"), round(f.get("utilization",0)*100), round(s.get("utilization",0)*100), t(s.get("resetsAt"))))'
}

echo "== $SITE@$(hostname): токен $curfp, таймер $timer (след. $next), юнит $unit$pause"
echo "   $(limits)"

case "$MODE" in
  check) exit 0 ;;
  apply)
    newfp=$(printf %s "$NEW" | fp)
    if [ "$curfp" = "$newfp" ]; then
      echo "   уже новый токен $newfp — только проба"
    else
      [ "$unit" = active ] || [ "$unit" = activating ] && { echo "   идёт такт — пропуск, повторить позже"; exit 1; }
      sudo cp -p "$ENV" "$ENV.bak-claude-$TS"; sudo chmod 600 "$ENV.bak-claude-$TS"
      own=$(sudo stat -c '%U:%G' "$ENV"); mode=$(sudo stat -c '%a' "$ENV")
      tmp=$(mktemp -p /dev/shm); trap 'shred -u "$tmp" 2>/dev/null || rm -f "$tmp"' EXIT
      sudo cat "$ENV" | T="$NEW" awk 'BEGIN{d=0} /^#?CLAUDE_CODE_OAUTH_TOKEN=/{ if(!d){print "CLAUDE_CODE_OAUTH_TOKEN=\"" ENVIRON["T"] "\""; d=1}; next } {print} END{ if(!d) print "CLAUDE_CODE_OAUTH_TOKEN=\"" ENVIRON["T"] "\"" }' >"$tmp"
      sudo install -m "$mode" -o "${own%:*}" -g "${own#*:}" "$tmp" "$ENV"
      chk=$(printf %s "$(val CLAUDE_CODE_OAUTH_TOKEN)" | fp)
      [ "$chk" = "$newfp" ] || { sudo cp -p "$ENV.bak-claude-$TS" "$ENV"; echo "   запись не сошлась — env возвращён"; exit 1; }
      echo "   токен $curfp → $newfp, бэкап $ENV.bak-claude-$TS"
    fi
    sudo test -f "$LIM" && sudo mv "$LIM" "$LIM.prev-$TS" && echo "   кэш лимитов убран (следующий такт сделает пробу)"
    probe
    ;;
  rollback)
    bak=$(sudo sh -c "ls -1t '$ENV'.bak-claude-* 2>/dev/null | head -1")
    [ -n "$bak" ] || { echo "   бэкапа нет — нечего откатывать"; exit 1; }
    [ "$unit" = active ] || [ "$unit" = activating ] && { echo "   идёт такт — пропуск, повторить позже"; exit 1; }
    sudo cp -p "$bak" "$ENV"
    sudo test -f "$LIM" && sudo mv "$LIM" "$LIM.rb-$TS"
    echo "   env из $bak, токен $(printf %s "$(val CLAUDE_CODE_OAUTH_TOKEN)" | fp), кэш лимитов убран"
    probe
    ;;
esac
EOS
}

# wsa100: токен в ~/.config/claude-prod/token пользователя ubuntu, обёртки в /usr/local.
wsa_body() {
  cat <<'EOS'
set -euo pipefail
fp() { sha256sum | cut -c1-8; }
D="$HOME/.config/claude-prod"; F="$D/token"; BIN=/usr/local/lib/claude-prod/bin
cur=$( [ -s "$F" ] && fp <"$F" || echo "нет")
shim=$( [ -x "$BIN/claude" ] && echo "есть" || echo "нет")
echo "== wsa100: токен $cur, обёртка $shim, обычный claude: $(PATH="$PATH:$HOME/.npm-global/bin:$HOME/.local/bin" command -v claude || echo нет)"
probe() {
  timeout 180 /usr/local/bin/claude-prod -p 'Ответь одним словом: ok' --model haiku --output-format stream-json --verbose 2>&1 |
  python3 -c 'import json,sys,datetime as d
lim=None; res=None
for line in sys.stdin:
    line=line.strip()
    if not line.startswith("{"): continue
    try: e=json.loads(line)
    except Exception: continue
    if e.get("type")=="rate_limit_event": lim=e.get("rate_limit_info") or {}
    elif e.get("type")=="result": res=e
t=lambda x: d.datetime.fromtimestamp(x, d.timezone.utc).strftime("%d.%m %H:%M UTC") if x else "?"
if not res or res.get("is_error"):
    print("ПРОБА: ОШИБКА —", str((res or {}).get("result") or "нет result")[:200]); sys.exit(1)
if not lim: print("ПРОБА: ответ есть, событий лимитов нет"); sys.exit(1)
w=lim.get("unifiedWindows") or {}; f=w.get("five_hour") or {}; s=w.get("seven_day") or {}
print("ПРОБА: ok, статус %s, 5 ч %d %%, неделя %d %% (сброс %s)" % (lim.get("status"), round(f.get("utilization",0)*100), round(s.get("utilization",0)*100), t(s.get("resetsAt"))))'
}
case "$MODE" in
  check) exit 0 ;;
  apply)
    install -d -m 700 "$D"
    newfp=$(printf %s "$NEW" | fp)
    if [ "$cur" != "$newfp" ]; then
      [ -s "$F" ] && cp -p "$F" "$F.bak-$TS"
      (umask 077; printf %s "$NEW" >"$F.tmp" && mv "$F.tmp" "$F")
      echo "   токен $cur → $newfp"
    fi
    tmp=$(mktemp)
    cat >"$tmp" <<'SH'
#!/usr/bin/env bash
# Claude Code на боевом аккаунте (bds-satellites ops/claude-account.sh). CLAUDE_CODE_OAUTH_TOKEN
# старше входа /login, поэтому сессия идёт на боевой аккаунт, а обычный `claude` — на аккаунт разработки.
set -euo pipefail
f="${CLAUDE_PROD_TOKEN_FILE:-$HOME/.config/claude-prod/token}"
[ -r "$f" ] || { echo "claude-prod: нет $f" >&2; exit 2; }
unset ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN
CLAUDE_CODE_OAUTH_TOKEN=$(cat "$f"); export CLAUDE_CODE_OAUTH_TOKEN
export BDS_CLAUDE_ACCOUNT=prod
p=$(printf %s "$PATH" | tr ':' '
' | grep -vx /usr/local/lib/claude-prod/bin | paste -sd: -)
real=$(PATH="$p:$HOME/.npm-global/bin:$HOME/.local/bin:/usr/local/bin:/usr/bin" command -v claude) ||
  { echo "claude-prod: claude не найден" >&2; exit 2; }
PATH="$p" exec "$real" "$@"
SH
    sudo install -d -m 755 "$BIN"
    sudo install -m 755 "$tmp" "$BIN/claude"; sudo ln -sf "$BIN/claude" /usr/local/bin/claude-prod; rm -f "$tmp"
    echo "   обёртка: /usr/local/bin/claude-prod и $BIN/claude"
    probe
    ;;
  rollback)
    sudo rm -f /usr/local/bin/claude-prod "$BIN/claude"
    echo "   обёртка снята, токен оставлен в $F (удалить: rm $F)"
    ;;
esac
EOS
}

run_site() { # site mode
  local site=$1 mode=$2 host new=""
  host=$(host_of "$site")
  if [ "$mode" = apply ]; then new=$(cat "$TOKEN_FILE"); fi
  if [ "$host" = progon ]; then ensure_progon || return 1; fi
  {
    printf 'SITE=%q\nMODE=%q\nTS=%q\nNEW=%q\n' "$site" "$mode" "$TS" "$new"
    if [ "$host" = wsa100 ]; then wsa_body; else remote_body; fi
  } | remote "$host"
}

cmd=${1:-}; shift || true
sites="${*:-kafka offers wsa100 spark python}"

case "$cmd" in
  save)
    mkdir -p "$(dirname "$TOKEN_FILE")"; chmod 700 "$(dirname "$TOKEN_FILE")"
    tok=$( (pbpaste 2>/dev/null || cat) | tr -d ' \r\n')
    printf %s "$tok" | grep -Eq '^sk-ant-oat01-[A-Za-z0-9_-]{20,}$' \
      || die "в буфере не токен setup-token (ожидается sk-ant-oat01-…). Скопируйте его из вывода claude setup-token"
    (umask 077; printf %s "$tok" >"$TOKEN_FILE")
    command -v pbcopy >/dev/null && pbcopy </dev/null
    echo "сохранён $TOKEN_FILE, отпечаток $(printf %s "$tok" | fp). Буфер обмена очищен."
    ;;
  check | apply | rollback)
    if [ "$cmd" = apply ]; then
      [ -s "$TOKEN_FILE" ] || die "нет $TOKEN_FILE: сначала save"
      echo "новый токен: $(fp <"$TOKEN_FILE")"
      # Предпроверка на Mac: отозванный или чужой токен не должен попасть на хосты.
      cb=$(command -v "${CLAUDE_BIN:-claude}" || echo "$HOME/.local/bin/claude")
      if [ -x "$cb" ]; then
        pre=$(cd /tmp && CLAUDE_CODE_OAUTH_TOKEN=$(cat "$TOKEN_FILE") "$cb" -p 'Ответь одним словом: ok' \
          --model haiku --output-format stream-json --verbose 2>&1 | grep '"type":"result"' | tail -1 || true)
        case "$pre" in
          *'"is_error":false'*) echo "предпроверка токена на Mac: ok" ;;
          *) die "токен не принят Claude ($(printf %s "$pre" | sed -E 's/.*"result":"([^"]{0,160}).*/\1/')). Повторите claude setup-token и save" ;;
        esac
      fi
    fi
    rc=0
    for s in $sites; do run_site "$s" "$cmd" || rc=1; done
    exit $rc
    ;;
  *) sed -n '2,20p' "$0"; exit 2 ;;
esac
