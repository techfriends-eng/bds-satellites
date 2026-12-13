# RUNBOOK — bds-sat-__SITE__

handbook: v0.1. Общая часть конвейера (шаги, проверки, стенд, журнал) — RUNBOOK bds-satellites; здесь —
то, что относится к __DOMAIN__.

## 1. Назначение

Раз в неделю 1–2 статьи для __DOMAIN__ из лент сайта: задача своими словами, свой материал,
практика с кодом, прогнанным на стенде, задания. Черновики в WordPress сайта, итоги в BDS Хабе.
Конвейер идёт тактами (ADR 0002 §3 bds-satellites): таймер в 02, 10 и 18 МСК, за такт у темы один
шаг; новые темы — первым тактом недели сайта (день `schedule.day`), расход — в потолке недели.

## 2. Архитектура

```mermaid
flowchart LR
  eb[EventBridge: старт progon] --> t[bds-sat-__SITE__.timer]
  t --> r[run-site.sh → sat tick]
  r --> wp[(WordPress __DOMAIN__)]
  r --> sat[(база sat на auto08)]
  sat -. FDW .-> hub[BDS Хаб]
```

Схема шагов конвейера — RUNBOOK bds-satellites §2.

## 3. Карта файлов на хосте (progon)

| Путь | Что |
|---|---|
| `/opt/bds-sat-__SITE__` | клон репо, владелец `bds-sat-__SITE__`; пакет — `node_modules/bds-satellites` |
| `/etc/bds-sat-__SITE__.env` | секреты, `640 root:bds-sat-__SITE__` |
| `/var/lib/bds-sat-__SITE__/` | состояние: `state.db`, `drafts/<slug>/`, `runs/`, `PAUSE` |
| `/var/lib/bds-sat-__SITE__/.ssh/` | read-only deploy keys: репо сайта, bds-satellites |
| `/etc/systemd/system/bds-sat-__SITE__.{service,timer}` | из `deploy/` |
| `/etc/systemd/system/alert@bds-sat-__SITE__.service.service.d/repeat.conf` | тревога OnFailure не чаще раза в сутки (`install-site.sh`) |

## 4. Секреты

`deploy/bds-sat-__SITE__.env.example` — список с комментариями. Ротация: новый ключ OpenRouter или
Application Password WP → правка `/etc/bds-sat-__SITE__.env` → `ops/selfcheck.sh` пакета (§9).

## 5. Данные и БД

Локально — `state.db` (SQLite, миграции в пакете). Журнал для хаба — база `sat` на auto08 (RUNBOOK
stack-radar §5). Бэкап: `state.db` восстановим заново (пул собирается из лент), черновики — в WP.

## 6. Деплой

```bash
stand_progon.sh up                                                   # на wsa100: включить progon
ssh progon 'sudo -u bds-sat-__SITE__ -H bash -lc "cd /opt/bds-sat-__SITE__ && node_modules/bds-satellites/ops/deploy-site.sh"'
```

Отказ при грязном дереве или без fast-forward. Откат: `git checkout <тег>` в `/opt/bds-sat-__SITE__`,
`npm install`. Подъём версии пакета — правка тега в `package.json` отдельным коммитом.

**SEO в WordPress (ToDo 99).** Метки из Keywords пишутся всегда (`publish.tags: true` по умолчанию). Поля Yoast
пишутся только при `publish.seoMeta: true` и только после установки mu-плагина на сайт:
`node_modules/bds-satellites/wp/mu-plugins/bds-rest-seo-meta.php` → `wp-content/mu-plugins/` сайта: выкладывает
webmaster (файловый менеджер Timeweb или ssh, у нас доступа нет; RUNBOOK bds-satellites §2). Проверка: `curl -s -X OPTIONS https://__DOMAIN__/wp-json/wp/v2/posts` — в
`schema.properties.meta` есть `_yoast_wpseo_title`. Без плагина при `seoMeta: true` публикация останавливается
с ошибкой в журнале хаба, а не пишет SEO мимо.

## 7. Мониторинг и алерты

- Тревоги шлёт auto08, а не progon: у progon нет токена бота и он включается по требованию.
  `OnFailure=alert@%n.service` в юните оставлен по handbook R1, но `alert@.service` на progon не ставится.
- Сторож на auto08 `checks.d/bds-satellites.sh` (toolkit `check.sh`, раз в 15 минут, тема 620):
  `sat_last:__SITE__` — последний прогон закончился с ошибкой, сразу;
  `sat_run:__SITE__` — нет прогона без ошибки 180/348 ч (сутки без такта — уже сбой, пороги пока недельные;
  упавший целиком прогон строки в `sat.runs` не оставляет и виден только так);
  `sat_stuck` — черновики без прохода проверок дольше 14 суток.
- BDS Хаб, раздел «Спутники»: статьи, статусы, расход, ошибки за 7 дней.

## 8. Ежедневное сопровождение

Раз в неделю, когда черновики дошли до WP: хаб → «Спутники» → черновики в WP (ссылка из таблицы), решение по каждому.

## 9. Ручная проверка step-by-step

```bash
stand_progon.sh up
ssh progon 'sudo -u bds-sat-__SITE__ -H bash -lc "set -a; . /etc/bds-sat-__SITE__.env; set +a; /opt/bds-sat-__SITE__/node_modules/bds-satellites/ops/selfcheck.sh"'   # все OK
ssh progon 'sudo systemctl start bds-sat-__SITE__.service; journalctl -u bds-sat-__SITE__ -n 5 --no-pager'  # не в свой день — «пропуск»
ssh progon 'sudo systemctl set-environment SAT_FORCE=1 && sudo systemctl start --no-block bds-sat-__SITE__.service && sudo systemctl unset-environment SAT_FORCE'   # полный прогон всех шагов (sat run)
ssh progon 'systemctl is-active bds-sat-__SITE__; journalctl -u bds-sat-__SITE__ -n 30 --no-pager -o cat'   # inactive — готово, JSON итога в конце
```

Полный прогон — только через юнит: lock в `/run/bds-sat-__SITE__/` держит progon включённым. Из ssh напрямую
`run-site.sh` откажется, иначе сторож простоя выключил бы сервер через 30 минут.

Ожидаемо: в хабе новая строка «Прогоны», статьи в «Спутниках», черновики в WP.

## 10. Новый хост

`ops/install-site.sh` (пользователь, ключи, клон, env, юниты, сторож простоя) → заполнить env → §6 → §9.

## 11. Аварии

| Симптом | Причина | Действие |
|---|---|---|
| `sat_run` crit, progon выключен | EventBridge не стартовал инстанс | консоль AWS → расписание; разово `stand_progon.sh up` и §9 |
| прогон «пропуск: чужие контейнеры» | на стенде идёт статья блога | ничего: следующий такт через 8 часов |
| WP 401 `rest_not_logged_in` | Wordfence или логин не тот | handbook gotchas/wordpress.md#app-password-401 |
| статья обрезана, `finishReason=length` | рассуждение модели съело ответ | handbook gotchas/llm.md#claude5-reasoning |

## 12. Шпаргалка

```bash
ssh progon 'sudo -u bds-sat-__SITE__ touch /var/lib/bds-sat-__SITE__/PAUSE'    # пауза прогонов
ssh progon 'systemctl list-timers bds-sat-__SITE__.timer --no-pager'           # следующий прогон
ssh progon 'journalctl -u bds-sat-__SITE__ -n 100 --no-pager'                  # лог последнего прогона
```
