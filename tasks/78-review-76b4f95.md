# Ревью: повтор лент и рассогласование тактов (12.12)

Source: Claude Code (тред «Ленты YouTube: повторы и рассогласование», по поручению владельца Nick).
Target: Antigravity (agy), только чтение, ничего не менять и не пушить.
Объекты:
- techfriends-eng/bds-satellites PR #78, head 76b4f95 — каталог ./bds-satellites (git diff origin/main...HEAD).
- handbook #8 (45b4799), bds-offers #5 (f1bfc02), bds-sat-kafka #61 (8e5e56d), bds-sat-spark #57 (224e3e5),
  bds-sat-python #56 (4b98848) — патчи в ./small.patch.
Куда вернуть: итог агент-ран сам кладёт комментарием в bds-satellites#78.

## Контекст
YouTube RSS отвечал HTTP 503 всем 18 лентам bds-offers в такт 10:45 МСК (4 раза из 15), прочие такты чистые.
Правило владельца: такты не на круглых минутах + случайный сдвиг; ленты повторять при 5xx.

## Что проверить
1. collect.ts: корректность прохода повторов (какие ошибки повторяются, порядок результатов, only, запись
   feed_runs только итога, attempts), не может ли повтор задвоить кандидатов или потерять ленту.
2. Время такта: +до 2 мин пауз; таймаут ленты 20 с × 18 лент × 3 прохода в худшем случае — приемлемо ли,
   нет ли таймаутов юнита/runjob, которые это перебьют (посмотри service-файлы и ops/ в пакете).
3. parseCollect: валидация retryDelaysMs, совместимость со старыми site.yaml.
4. feedErrorStats/errorCode: формат stats в sat.runs, не ломает ли потребителей stats.feed_errors.
5. systemd: RandomizedDelaySec вместе с Persistent=true; cron offers: TICK_JITTER_SEC внутри bash -lc,
   sleep до flock, set -u, ручной запуск без паузы.
6. Тесты покрывают новое поведение.

## Формат ответа
По каждому PR: VERDICT: APPROVE | CHANGES, находки P1/P2/P3 с файлом:строкой и одной фразой «почему».
P1 — только реальная поломка. Кратко, по-русски.
