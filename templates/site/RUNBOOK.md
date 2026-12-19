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
  t[bds-sat-__SITE__.timer на auto08] --> r[run-site.sh → sat tick]
  r --> st[стенд и картинки:<br/>Docker на auto08]
  r --> wp[(WordPress __DOMAIN__)]
  r --> sat[(база sat на auto08)]
  sat -. FDW .-> hub[BDS Хаб]
```

Схема шагов конвейера — RUNBOOK bds-satellites §2. На progon сайт не ходит (bds-satellites ADR 0008).

## 3. Карта файлов на хосте (auto08)

| Путь | Что |
|---|---|
| `/opt/bds-sat-__SITE__` | клон репо, владелец `bds-sat-__SITE__`; пакет — `node_modules/bds-satellites` |
| `/etc/bds-sat-__SITE__.env` | секреты, `640 root:bds-sat-__SITE__` |
| `/var/lib/bds-sat-__SITE__/` | состояние: `state.db`, `drafts/<slug>/`, `runs/` (прогоны стенда, `SAT_STAND_BASE`), `PAUSE` |
| образ Docker `bds-sat-visuals:<версия>` | схемы и превью; общий для сайтов, собирает деплой (§6) |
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

Сайт живёт на auto08 (bds-satellites ADR 0007): код, секреты, состояние и таймер. С 2026-12-18 там же идут
стенд и картинки (ADR 0008): в `/etc/bds-sat-__SITE__.env` нет `SAT_STAND_HOST`, образ `bds-sat-visuals:<версия>`
собирает тот же деплой. На progon сайт не ходит, отдельного деплоя стенда нет.

Деплой — `ops_run deploy-bds-sat-__SITE__` в ops-MCP auto08, если действие заведено (есть у kafka), иначе по ssh с wsa100:

```bash
ssh auto08 'sudo -u bds-sat-__SITE__ -H bash -lc "cd /opt/bds-sat-__SITE__ && node_modules/bds-satellites/ops/deploy-site.sh"'
```

Отказ при грязном дереве или без fast-forward. Откат: `git checkout <тег>` в `/opt/bds-sat-__SITE__`,
`npm install`. Подъём версии пакета — правка тега в `package.json` отдельным коммитом. Возврат стенда на
progon — bds-satellites ADR 0008 п. 5.

**SEO в WordPress (ToDo 99).** Метки из Keywords пишутся всегда (`publish.tags: true` по умолчанию). Поля Yoast
пишутся только при `publish.seoMeta: true` и только после установки mu-плагина на сайт:
`node_modules/bds-satellites/wp/mu-plugins/bds-rest-seo-meta.php` → `wp-content/mu-plugins/` сайта: выкладывает
webmaster (файловый менеджер Timeweb или ssh, у нас доступа нет; RUNBOOK bds-satellites §2). Проверка: `curl -s -X OPTIONS https://__DOMAIN__/wp-json/wp/v2/posts` — в
`schema.properties.meta` есть `_yoast_wpseo_title`. Без плагина при `seoMeta: true` публикация останавливается
с ошибкой в журнале хаба, а не пишет SEO мимо.

## 7. Мониторинг и алерты

- Тревоги шлёт auto08: `OnFailure=alert@%n.service` юнита (bds-satellites RUNBOOK §7) и сторож ниже.
  Таймер стоит под общим мониторингом хоста, `unit:bds-sat-__SITE__.timer`.
- Сторож на auto08 `checks.d/bds-satellites.sh` (toolkit `check.sh`, раз в 15 минут, тема 620):
  `sat_last:__SITE__` — последний прогон закончился с ошибкой, сразу;
  `sat_run:__SITE__` — нет прогона без ошибки 26/50 ч (упавший целиком прогон строки в `sat.runs` не оставляет и виден только так);
  `sat_stuck` — черновики без прохода проверок дольше 14 суток.
- BDS Хаб, раздел «Спутники»: статьи, статусы, расход, ошибки за 7 дней.

## 8. Ежедневное сопровождение

Раз в неделю, когда черновики дошли до WP: хаб → «Спутники» → черновики в WP (ссылка из таблицы), решение по каждому.

## 9. Ручная проверка step-by-step

```bash
ssh auto08 'sudo -u bds-sat-__SITE__ -H bash -lc "set -a; . /etc/bds-sat-__SITE__.env; set +a; /opt/bds-sat-__SITE__/node_modules/bds-satellites/ops/selfcheck.sh"'   # все OK, включая Docker и образ bds-sat-visuals
ssh auto08 'sudo systemctl start bds-sat-__SITE__.service; journalctl -u bds-sat-__SITE__ -n 5 --no-pager'  # не в свой день — «пропуск»
ssh auto08 'sudo systemctl set-environment SAT_FORCE=1 && sudo systemctl start --no-block bds-sat-__SITE__.service && sudo systemctl unset-environment SAT_FORCE'   # полный прогон всех шагов (sat run)
ssh auto08 'systemctl is-active bds-sat-__SITE__; journalctl -u bds-sat-__SITE__ -n 30 --no-pager -o cat'   # inactive — готово, JSON итога в конце
```

Прогон — только через юнит: lock в `/run/bds-sat-__SITE__/` не даёт двум прогонам идти разом, из ssh напрямую
`run-site.sh` откажется. Без env сайта selfcheck о стенде ничего не скажет.

Ожидаемо: в хабе новая строка «Прогоны», статьи в «Спутниках», черновики в WP.

## 10. Новый хост

`ops/install-site.sh` на auto08 (пользователь в группе `docker`, ключи, клон, env, юниты) → заполнить env,
`SAT_STAND_HOST` не задавать → §6 → §9.

## 11. Аварии

| Симптом | Причина | Действие |
|---|---|---|
| `sat_run` crit | таймер не сработал или такт падает до записи в журнал | `ssh auto08 'systemctl list-timers bds-sat-__SITE__.timer --no-pager; journalctl -u bds-sat-__SITE__ -n 50 --no-pager'`, затем §9 |
| прогон «пропуск: чужие контейнеры» | на auto08 идут чужие контейнеры с лимитами больше 6 ГБ | ничего: следующий такт через 8 часов |
| `pull access denied for bds-sat-visuals:<версия>` | образ не собран под версию пакета или стёрт чисткой Docker | §6: деплой собирает образ |
| WP 401 `rest_not_logged_in` | Wordfence или логин не тот | handbook gotchas/wordpress.md#app-password-401 |
| статья обрезана, `finishReason=length` | рассуждение модели съело ответ | handbook gotchas/llm.md#claude5-reasoning |

## 12. Шпаргалка

```bash
ssh auto08 'sudo -u bds-sat-__SITE__ touch /var/lib/bds-sat-__SITE__/PAUSE'    # пауза прогонов
ssh auto08 'systemctl list-timers bds-sat-__SITE__.timer --no-pager'           # следующий прогон
ssh auto08 'journalctl -u bds-sat-__SITE__ -n 100 --no-pager'                  # лог последнего прогона
```
