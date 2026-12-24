#!/usr/bin/env bash
# Статус `taken` («занято») в sat.bds_offers: BDS сослался на материал сам, карточка не нужна (ADR 0005).
# Запуск автором с wsa100 в обычном терминале, один раз, повтор безвреден:
#   bash /home/ubuntu/work/bds-satellites/ops/bds_offers_taken.sh
# Ставится последним. Пока его нет, пакет предложений не закрывает и пишет stats.bds_offers.taken_error. До него:
#   1. этот пакет на всех сайтах и в bds-offers: прежняя версия приняла бы `taken` за отказ и отдала тему спутнику;
#   2. bds-overseer, вид flow.snapshot: журнал flow.events статуса `taken` не знает, сбор надзора упал бы;
#   3. Stack Radar: снимает кнопки с уже показанной карточки.
# Откат, до возврата прежнего пакета на сайты (занятые темы станут одобренными, статус `taken` снова запрещён):
#   bash /home/ubuntu/work/bds-satellites/ops/bds_offers_taken.sh rollback
set -euo pipefail
case "${1:-on}" in
  on)
    fill="" allowed="'pending', 'approved', 'rejected', 'expired', 'taken'"
    msg="sat.bds_offers принимает статус taken" ;;
  rollback)
    fill="UPDATE sat.bds_offers SET status = 'approved' WHERE status = 'taken';" allowed="'pending', 'approved', 'rejected', 'expired'"
    msg="статус taken убран, занятые темы записаны как approved" ;;
  *) echo "использование: bds_offers_taken.sh [rollback]" >&2; exit 2 ;;
esac
# shellcheck disable=SC2087  # подстановка здесь, на wsa100, намеренно
# Одна транзакция: ALTER держит таблицу, и между переводом строк и новым CHECK `taken` записать некому.
ssh auto08 "sudo -u postgres psql -d sat -v ON_ERROR_STOP=1 -q" <<SQL
SET lock_timeout = '10s';
BEGIN;
ALTER TABLE sat.bds_offers DROP CONSTRAINT IF EXISTS bds_offers_status_check;
$fill
ALTER TABLE sat.bds_offers ADD CONSTRAINT bds_offers_status_check CHECK (status IN ($allowed));
-- DROP выше снимает CHECK по имени. Остался второй, под другим именем: он запрещал бы \`taken\` дальше, откатываем всё.
DO \$\$
DECLARE names text;
BEGIN
  SELECT string_agg(conname, ', ' ORDER BY conname) INTO names FROM pg_constraint
   WHERE conrelid = 'sat.bds_offers'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) ~ '\mstatus\M';
  IF names IS DISTINCT FROM 'bds_offers_status_check' THEN
    RAISE EXCEPTION 'на sat.bds_offers.status не один CHECK: %. Лишний снять руками и повторить', names;
  END IF;
END \$\$;
-- Спутнику нужны только решение и его время, а не вся чужая строка.
REVOKE UPDATE ON sat.bds_offers FROM sat_writer;
GRANT UPDATE (status, decided_at) ON sat.bds_offers TO sat_writer;
COMMIT;
SQL
echo "готово: $msg"
