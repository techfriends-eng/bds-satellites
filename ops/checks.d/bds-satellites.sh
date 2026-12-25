# shellcheck shell=bash
# Доменные сторожа сайтов-спутников для общего /opt/monitoring/check.sh (toolkit ops/monitoring) на auto08.
# Подключается через source; доступны note и grade. Данные — база sat на auto08 (журнал, пишут такты сайтов).
# Установка на auto08:
#   sudo install -m 640 -g monitoring ops/checks.d/bds-satellites.sh /opt/monitoring/checks.d/
# Тишина — сбой (handbook standards/08 M8): пропущенный прогон изнутри не виден — его видит только
# этот сторож снаружи.

# Предел времени на запрос — свой и у базы: зависшая sat иначе держит весь check.sh, а с ним тревоги всех проектов.
# Ошибка psql остаётся в stderr: в логе check.sh видно, таймаут это, доступ или нет таблицы.
# PG_DOWN ставит check.sh (toolkit с 0.30.0), когда кластер уже не ответил: ждать его второй раз незачем.
psql_sat() { # [ключи psql...] <запрос>
  [ -z "${PG_DOWN:-}" ] || return 1
  timeout -k 5 "${MONITORING_DB_TIMEOUT:-20}" sudo -u postgres psql -qtAX -v ON_ERROR_STOP=1 -d sat \
    "${@:1:$#-1}" -c "set statement_timeout = '15s'; ${!#}"
}

# Где смотреть лог такта. Сайты kafka, spark, python — юниты systemd на auto08 (ADR 0007/0008, не progon);
# bds (сборщик предложений bds-offers) — cron на auto08 с логом в файле, юнита у него нет.
# Имя сайта приходит из базы и попадает в команду, которую человек выполнит руками: чужие символы — без команды.
sat_log_hint() { # <site> <строк>
  case "$1" in
    '' | *[!a-zA-Z0-9_-]*)
      printf 'на auto08: журнал такта сайта (имя сайта в sat.runs нестандартное)'
      return 0
      ;;
  esac
  if [ "$1" = bds ]; then
    printf "ssh auto08 'tail -n %s /home/ubuntu/bds-offers.log'" "$2"
  else
    printf "ssh auto08 'journalctl -u bds-sat-%s.service -n %s --no-pager'" "$1" "$2"
  fi
}

# Все запросы заранее и до первого сбоя: пустой ответ зависшей базы выглядел бы как «застрявших статей нет».
if ! {
  sat_runs=$(psql_sat -F'|' "
    select site, round(extract(epoch from now() - max(finished_at)) / 3600)::int,
           round(extract(epoch from now() - max(finished_at) filter (where error is null)) / 3600)::int
      from sat.runs where error is null or error like 'подписка Claude занята:%' group by site order by site") &&
    sat_last=$(psql_sat -F'|' "
    select distinct on (site) site,
           to_char(finished_at at time zone 'Europe/Moscow', 'YYYY-MM-DD HH24:MI'),
           coalesce(replace(replace(error, '|', '/'), E'\n', ' '), '')
      from sat.runs order by site, finished_at desc") &&
    sat_stuck=$(psql_sat "select count(*) from sat.articles
      where status in ('gate_failed', 'run_failed') and updated_at < now() - interval '14 days'")
}; then
  note sat_db crit "база sat недоступна или не отвечает" "sudo -u postgres psql -d sat -c '\\dt sat.*'"
  return 0
fi
# Без этой строки sat_db оставался бы crit в истории и после возврата базы: снять уровень может только новая запись.
note sat_db ok "база sat отвечает"

# Возраст последнего прогона без ошибки по каждому сайту. Такты (ADR 0002 §3) в 02, 10 и 18 МСК,
# каждый пишет строку и без работы: между тактами 8 ч. warn — пропущены три такта подряд (26 ч),
# crit — шесть, двое суток (50 ч). Строка в sat.runs пишется только в конце прогона, поэтому упавший
# целиком прогон виден здесь только тишиной.
# Такт, который ждёт подписку, — прошёл. Но в последние сутки перед недельным сбросом подписка открывается, поэтому
# больше 8 суток подряд без такта, прошедшего до конца, — уже тревога (sat_wait).
while IFS='|' read -r site age_h clean_h; do
  [ -n "$site" ] || continue
  note "sat_wait:$site" "$(grade "${clean_h:-9999}" 192 336)" "${clean_h:-?} ч без такта, прошедшего до конца" \
    "$(sat_log_hint "$site" 50)"
  note "sat_run:$site" "$(grade "$age_h" 26 50)" "${age_h} ч назад" \
    "$(sat_log_hint "$site" 50)"
done <<<"$sat_runs"

# Последний прогон сайта закончился ошибкой: сообщаем сразу, не дожидаясь порога давности sat_run.
# Дополняет OnFailure юнитов на auto08: смотрит журнал, поэтому видит и такт bds из cron, у которого юнита нет.
while IFS='|' read -r site at err; do
  [ -n "$site" ] || continue
  if [[ $err == 'подписка Claude занята:'* ]]; then
    # Не сбой: платного отката нет (ADR 0002, 2026-12-25), тема ждёт следующего такта. «недоступна» — сбой, ниже.
    note "sat_last:$site" ok "последний прогон $at ждёт такта: ${err:0:120}"
  elif [ -n "$err" ]; then
    note "sat_last:$site" warn "последний прогон $at с ошибкой: ${err:0:120}" \
      "$(sat_log_hint "$site" 80)"
  else
    note "sat_last:$site" ok "последний прогон $at без ошибки"
  fi
done <<<"$sat_last"

# Статьи, которые проверки отклонили два прогона подряд и дольше 14 суток лежат черновиками:
# конвейер работает, а на сайт ничего не выходит.
note sat_stuck "$(grade "$sat_stuck" 3 8)" "$sat_stuck черновиков без прохода проверок > 14 сут" \
  "BDS Хаб, раздел «Спутники»"
