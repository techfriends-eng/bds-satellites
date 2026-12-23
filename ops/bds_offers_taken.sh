#!/usr/bin/env bash
# Статус `taken` («занято») в sat.bds_offers: BDS сослался на материал сам, карточка не нужна (ADR 0005).
# Запуск автором с wsa100 в обычном терминале, один раз, повтор безвреден:
#   bash /home/ubuntu/work/bds-satellites/ops/bds_offers_taken.sh
# Ставится последним. Пока его нет, пакет предложений не закрывает и пишет stats.bds_offers.taken_error. До него:
#   1. этот пакет на всех сайтах и в bds-offers: прежняя версия приняла бы `taken` за отказ и отдала тему спутнику;
#   2. bds-overseer, вид flow.snapshot: журнал flow.events статуса `taken` не знает, сбор надзора упал бы;
#   3. Stack Radar: снимает кнопки с уже показанной карточки.
# Откат: пакет на сайты не возвращать раньше, чем
#   sudo -u postgres psql -d sat -c "update sat.bds_offers set status = 'approved' where status = 'taken'"
set -euo pipefail
ssh auto08 "sudo -u postgres psql -d sat -v ON_ERROR_STOP=1 -q" <<'SQL'
SET lock_timeout = '10s';
BEGIN;
ALTER TABLE sat.bds_offers DROP CONSTRAINT IF EXISTS bds_offers_status_check;
ALTER TABLE sat.bds_offers ADD CONSTRAINT bds_offers_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'expired', 'taken'));
COMMIT;
SQL
echo "готово: sat.bds_offers принимает статус taken"
