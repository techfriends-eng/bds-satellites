#!/usr/bin/env bash
# С ADR 0008 (2026-12-18) спутники это не используют: стенд и картинки идут на auto08 локально. Файл оставлен
# в пакете для отката на схему ADR 0007.
# Включить хост стенда (ADR 0007), вызывает конвейер на auto08 через SAT_STAND_UP, когда ssh до progon не отвечает.
# Как bds-wiki-articles/stand_progon.sh up: AWS start-instances, ожидание running и ssh. Выключает сторож простоя progon.
# Окружение (/etc/bds-sat-<site>.env): PROGON_ID, PROGON_REGION (eu-north-1), SAT_STAND_HOST (алиас ssh).
# Ключ AWS — профиль пользователя сайта, права только ec2:StartInstances и ec2:DescribeInstances на этот инстанс.
set -euo pipefail
: "${PROGON_ID:?нет PROGON_ID}" "${SAT_STAND_HOST:?нет SAT_STAND_HOST}"
REGION=${PROGON_REGION:-eu-north-1}
command -v aws >/dev/null || { echo "нет AWS CLI" >&2; exit 2; }
state=$(aws ec2 describe-instances --region "$REGION" --instance-ids "$PROGON_ID" \
  --query 'Reservations[0].Instances[0].State.Name' --output text)
# stopping: start отклоняется, пока инстанс не встал.
[ "$state" = stopping ] && aws ec2 wait instance-stopped --region "$REGION" --instance-ids "$PROGON_ID"
[ "$state" = running ] || aws ec2 start-instances --region "$REGION" --instance-ids "$PROGON_ID" >/dev/null
aws ec2 wait instance-running --region "$REGION" --instance-ids "$PROGON_ID"
# running ещё не значит, что sshd поднялся. Ключ с command=: sat-remote на пустой запрос отвечает JSON и кодом 0.
for _ in $(seq 40); do
  ssh -o ConnectTimeout=5 -o BatchMode=yes "$SAT_STAND_HOST" sat-remote </dev/null >/dev/null 2>&1 && { echo "progon готов"; exit 0; }
  sleep 5
done
echo "progon запущен, но ssh не отвечает" >&2
exit 1
