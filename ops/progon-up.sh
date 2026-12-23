#!/usr/bin/env bash
# Включить progon (ADR 0010). Зовёт конвейер на auto08 через SAT_STAND_UP, когда стенд ответил кодом 255: хост выключен
# или гаснет. Логика та же, что у bds-wiki-articles/stand_progon.sh up. Выключает progon его сторож простоя.
# Окружение (/etc/bds-sat-<site>.env): PROGON_ID, PROGON_REGION (eu-north-1), SAT_STAND_HOST (алиас ssh).
# Ключ AWS — профиль пользователя сайта (IAM bds-sat-progon-start): включить только progon и видеть состояние серверов.
set -euo pipefail
: "${PROGON_ID:?нет PROGON_ID}" "${SAT_STAND_HOST:?нет SAT_STAND_HOST}"
region=${PROGON_REGION:-eu-north-1}
# Срок сверяется в начале витка, виток длится до 200 с. Вместе меньше 10 минут, после которых конвейер убивает скрипт
# (shellUp) и причина теряется.
limit=${PROGON_UP_TIMEOUT:-380} pause=${PROGON_UP_PAUSE:-5}
command -v aws >/dev/null || { echo "нет AWS CLI" >&2; exit 2; }

ec2() { timeout -k 5 60 aws ec2 "$@" --region "$region" --instance-ids "$PROGON_ID"; }
state() { ec2 describe-instances --query 'Reservations[0].Instances[0].State.Name' --output text; }

# Состояние читается заново на каждом шаге: на гаснущем хосте ssh ещё отвечает, а start на stopping AWS отклоняет.
known=0 fails=0 st=''
while [ "$SECONDS" -lt "$limit" ]; do
  if ! st=$(state); then
    fails=$((fails + 1))
    # Ни разу не прочитано (нет прав, нет сети) — отказ сразу; короткий сбой потом терпим до срока.
    [ "$known" = 1 ] || [ "$fails" -lt 3 ] || { echo "состояние progon не читается (AWS)" >&2; exit 1; }
    sleep "$pause"
    continue
  fi
  known=1
  case $st in
    running)
      # running ещё не значит, что sshd поднялся. На гаснущем хосте sat-remote.sh отвечает 255.
      if timeout -k 5 20 ssh -n -o ConnectTimeout=5 -o BatchMode=yes "$SAT_STAND_HOST" ping >/dev/null 2>&1; then
        echo "progon готов"
        exit 0
      fi ;;
    stopped)
      # Отказ start не конец: хост мог включить кто-то другой. Настоящая ошибка повторится на том же состоянии.
      if ! ec2 start-instances >/dev/null; then
        st=$(state) || st=''
        [ "$st" != stopped ] || { echo "AWS не включил progon" >&2; exit 1; }
      fi ;;
    pending | stopping) ;;
    *) echo "progon в состоянии «$st», включить нельзя" >&2; exit 1 ;;
  esac
  sleep "$pause"
done
echo "progon не готов за $limit с, состояние ${st:-неизвестно}; если он включён и ssh не отвечает, проверить его и выключить" >&2
exit 1
