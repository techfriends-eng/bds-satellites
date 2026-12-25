# RUNBOOK — bds-satellites

handbook: v0.1. Общая часть конвейера сайтов-спутников. То, что относится к конкретному сайту (день,
секреты, WP), — RUNBOOK репо `bds-sat-<site>`.

## 1. Назначение

Раз в неделю на сайт 1–2 статьи из второстепенных источников: разбор, свой материал с таблицей и схемой,
практика с кодом, прогнанным на стенде, 2–3 задания с решениями. Участие автора — оценка черновиков в WP.
Telegram не используется.

Работа идёт тактами (ADR 0002 §3): таймер сайта три раза в сутки запускает `sat tick`. За такт у темы не больше
одного шага (статья, стенд, проверки, правка); превью, схемы и публикация готового — в том же такте. Новые темы
выбираются первым тактом недели сайта (с 00:00 МСК `schedule.day`). Расход за неделю — не больше
`llm.maxCostPerWeekUsd`, за запуск — не больше `maxCostPerRunUsd`. Полный прогон всех шагов — `sat run`
(`SAT_FORCE=1` в юните, RUNBOOK сайта §9).

Этап, у которого в списке моделей только `claude-cli:`, при занятой подписке не откатывается в OpenRouter:
прогон останавливает платные шаги, как на потолке (`подписка Claude занята: …` в журнале), а готовое уходит
в WP. Тема ждёт следующего такта. `llm.queueMax` держит очередь: пока черновиков на стенде, сверке,
проверке и правке не меньше предела, draft новых тем не пишет (`stats.queue_full`).

## 2. Архитектура

```mermaid
flowchart LR
  feeds[Ленты сайта] --> collect
  subgraph host["auto08 (таймер сайта)"]
    collect[сбор] --> dedup[дедуп: URL, simhash,<br/>bigdataschool.ru, Stack Radar]
    dedup --> pre[предотбор] --> sel[отбор LLM]
    sel --> draft[план → статья WP-HTML]
    draft --> stand[шаг stand:<br/>отправка кода]
    stand --> gates[линтер sat +<br/>смысловая проверка]
    gates -->|провал| revise[переписывание<br/>по выводу] --> gates
    gates --> vis[схемы и превью] --> pub[черновик WP]
  end
  stand <-->|ssh| run["progon: прогон кода<br/>docker compose (ADR 0010)"]
  pub --> wp[(WordPress сайта)]
  host --> sat[(база sat, auto08)]
  sat -. FDW, supan8n .-> hub[BDS Хаб]
  sr[(Stack Radar)] -. sat_reader .-> dedup
```

Статусы кандидата: `new → (dup|bds|radar|skip) → picked → drafted → ran|run_failed → ready|gate_failed → published`
(`published` — пост вышел на сайте, статья принята автором: конвейер её больше не проверяет, не правит,
не обновляет в WP и не шлёт о ней ошибок, переделка только `sat adopt`; `rejected` — план сказал «не брать», пост удалён в WP вручную или проверки не пройдены за
`gates.maxRevisionsTotal` правок, ADR 0004; `unreadable` — текст исходника не получен, см. §5).

**Где стоит WordPress (ToDo 18, со слов автора 17.11).** bigdataschool.ru — Timeweb Cloud (5.42.103.133);
kafka-school.ru, spark-school.ru, python-school.ru — один VDS Timeweb (213.171.3.125, там же babok-school.ru).
Доступ к файлам — файловый менеджер панели Timeweb и ssh, у нас доступа нет. Плагины и mu-плагины выкладывает
и правит webmaster: передать ему файл из репо и путь назначения `wp-content/mu-plugins/`. Проверка после
выкладки — запрос `OPTIONS` к REST (`curl -s -X OPTIONS https://<домен>/wp-json/wp/v2/posts`, в `schema.properties.meta` есть `_yoast_wpseo_title`). На 17.11 mu-плагины SEO стоят на всех четырёх сайтах.

**UTM со спутника на BDS (решение автора 2026-12-16).** `wp/mu-plugins/bds-sat-utm.php` выкладывается так же,
в `wp-content/mu-plugins/`. Метит все ссылки на bigdataschool.ru при отдаче страницы, базу не трогает. После
выкладки сбросить страничный кэш. Проверка: `curl -s https://<домен>/ | grep -o 'bigdataschool.ru/?utm_source=[^"]*'`
показывает домен спутника. Редирект старых страниц курсов включается строкой
`define( 'BDS_SAT_COURSE_REDIRECT', true );` в `wp-config.php`, карта путей — константа `BDS_SAT_COURSE_MAP` в
плагине (сейчас только spark-school.ru).

## 3. Карта файлов на хосте

На auto08 (ADR 0007, 0010) у каждого сайта своё (RUNBOOK сайта §3): `/opt/bds-sat-<site>` (пакет — `node_modules/bds-satellites`),
`/etc/bds-sat-<site>.env`, `/var/lib/bds-sat-<site>/{state.db,drafts,runs}` (`runs` — прогоны стенда, только без `SAT_STAND_HOST`). Общий для сайтов —
только образ Docker `bds-sat-visuals:<версия>` на том же хосте. На progon (ADR 0010) только запуск кода статей: `/opt/bds-sat-stand` (общее), `/var/lib/bds-sat-<site>-stand` (образы), вход `bds-sat-<site>`; секретов сайта там нет. Каталог черновика: `<slug>.html`, `<slug>_meta.md`, картинки
`<slug>_schemeN.jpg`, `<slug>_preview.jpg`, служебное в `.work/` (`research.json`, `run.json`, `gates.json`,
`media.json`).

## 4. Секреты

Список — `templates/site/deploy/bds-sat-__SITE__.env.example`: ключ OpenRouter сайта, WP-логин и
Application Password, `SAT_DB_URL` (sat_writer), `STACKRADAR_RO_URL` (sat_reader). Роли и сеть на auto08 —
RUNBOOK stack-radar §5. `DOCS_DB_URL` (docs_reader через пулер supan8n) и `DOCS_OLLAMA_URL` — индекс документации
bds-docs-index по Tailscale; секция `docs_index` в `site.yaml` перечисляет продукты и версии стенда. Нет переменных или
supan8n недоступен — план и статья идут без фрагментов индекса, в `fetchLog` строка `docs-index`.

Подписка Claude для моделей `claude-cli:<alias>` (с v0.1.35): `CLAUDE_CODE_OAUTH_TOKEN` — токен из
`claude setup-token` (год, вход автора), бинарь `claude` в PATH пользователя сайта или `SAT_CLAUDE_BIN`. Пороги —
`llm.claudeCli` в `site.yaml`: `fiveHourMax` 0.3, `lastDayFiveHourMax` 0.6, `maxAgeMin` 15, `probeModel` haiku.
Нет токена, бинаря или порог занят — этап уходит на следующую модель списка, а если её нет, ждёт следующего такта.
Так настроены все текстовые этапы сайтов (ADR 0002, 2026-12-25). Последние сведения о лимитах —
`$SAT_STATE_DIR/claude-limits.json`.

## 5. Данные и БД

Текст от автора: кандидат в статусе `unreadable` (хаб, `sat.runs.stats.need_author_text`, причина в
`candidates.skip_reason`) ждёт файл `/var/lib/bds-sat-<site>/source-text/<id кандидата>.md`, от 300 слов,
владелец — пользователь сайта. Следующий шаг `draft` вернёт кандидата в работу. Исключение — Medium (с 0.1.57):
платная статья текста от автора не ждёт, получает `skip` / `medium_paywall`, вместо неё берётся следующий
кандидат (`stats.medium_paywall`).

Видео YouTube: текст исходника пишет модель этапа `video` по ссылке (YouTube серверам AWS субтитров не
отдаёт). Ответ лежит в `<drafts>/.video/<id видео>.md`; удалить файл — следующий шаг посмотрит видео заново.
Видео длиннее часа может не влезть в контекст модели — тогда текст от автора.
Предотбор берёт из лент YouTube только технические доклады: Shorts (ссылка `/shorts/`) получают
`skip_reason = shorts`, записи митапов, созвонов (и рабочих «… sync <дата>»), куски «Session N», трансляции, вебинары, анонсы конференций и разговоры со
спонсорами — `org_video` (слова в названии, `ORG_VIDEO` в `src/lib/select/prefilter.ts`). Доклад отсеян
зря — поправить список слов, релиз пакета.

- `state.db` сайта (SQLite, `node:sqlite`): миграции в `src/lib/state/db.ts`, только добавление.
- База `sat` на auto08: `sat.articles`, `sat.runs`, `sat.bds_offers`. Хаб читает через FDW на supan8n.

Предложения BDS (ADR 0005, с 0.1.56): отбор после оценки отдаёт кандидатов от `select.bdsMinRelevance` /
`bdsMinDepth` (8/6 с 0.1.59, было 9/7) в `sat.bds_offers` (статус кандидата `bds_offer`), карточку с кнопками шлёт Stack Radar
(RUNBOOK stack-radar §8, трек «Лонгрид BDS»). Решения сверяются в начале каждого отбора: `approved` —
`radar`, `taken` — тоже `radar`, `rejected`/`expired` и оставшееся без ответа 14 дней (от показа карточки, без карточки — от предложения) — `new`. Счётчики — `sat.runs.stats.bds_offers`
(`offered`, `queued`, `pending`, `bds`, `returned`), сбой базы — `stats.bds_offers_error` (темы в этот отбор
не добираются). Таблицу и роль `sat_radar` ставит `ops/bds_offers_setup.sh` (автор, с wsa100). Очередь:
`sudo -u postgres psql -d sat -c "select id, site, status, score_relevance, score_depth, left(title,60) from sat.bds_offers order by offered_at desc limit 20"`.
Статус `taken` («занято»): bigdataschool.ru сослался на материал раньше решения по карточке. Ставит его отбор любого
сайта (`stats.bds_offers.taken`), тема не достаётся никому. Одобренную (`approved`) и занятую тему снимает у себя каждый
сайт, с любой своей оценкой, и ниже порога предложений тоже (`stats.bds_offers.bds`). `expired` для этого не годится: он отдаёт тему спутнику.
Включается один раз и последним, `bash /home/ubuntu/work/bds-satellites/ops/bds_offers_taken.sh` с wsa100, когда на
auto08 уже стоят этот пакет на всех сайтах и в bds-offers, вид `flow.snapshot` из bds-overseer и Stack Radar. До
этого в сводке `stats.bds_offers.taken_error`, остальное работает. Откат — тот же скрипт с `rollback`,
до возврата прежнего пакета на сайты.
Кандидат `radar` со `skip_reason = stack_radar` снят из-за новости Stack Radar и вернётся, если её отклонят.
Вернуть предложение спутнику руками: `update sat.bds_offers set status = 'rejected', decided_at = now() where id = …`.

Режим «только предложения» (ADR 0005 п. 5, с 0.1.59): `mode: offers` в `config/site.yaml`. Это конфиг `bds`,
темы BDS без спутника, каналы в `docs/bds-channels.md`. Каждый такт делает только `collect` и `select`: оценка,
лучшее в `sat.bds_offers`, без черновиков, стенда и WP. `SAT_DB_URL` обязателен, без него такт падает
(`sat.runs.error`). Отказ и срок без ответа дают `skip` / `bds_declined`. `draft`, `rework` и прочие команды
черновика дают код 2. Секреты WP и стенда этому сайту не нужны.
С 0.1.60 ему не нужны и Docker, и блок `brand`: `selfcheck.sh` и `deploy-site.sh` смотрят `sat mode` и пропускают
образ визуализации и WP. Конфиг `bds` живёт в репо `techfriends-eng/bds-offers` на auto08 (cron пользователя ubuntu
через `runjob.sh`, деплой — `ops_run deploy-bds-offers`), установка и разбор — RUNBOOK того репо.

## 6. Деплой

Пакет: ветка → гейт → merge в `main` → тег `vX.Y.Z`. Сайт поднимает тег в своём `package.json` и
деплоится на auto08 по RUNBOOK сайта §6 (`ops/deploy-site.sh`: ff-only, npm install со сборкой, образ визуализации,
selfcheck, smoke). Откат — прежний тег в `package.json` сайта.

Код статьи идёт на progon (ADR 0010), раннер приезжает туда с каждым запросом: деплой сайта progon не трогает и не
включает. Сторону стенда обновляют, только когда изменились `ops/sat-remote.sh`, `ops/sat-stand.sh` или `ops/stand*`
(признак: «договор стенда …» в `sat.runs.error`). С wsa100, progon включён, из клона пакета после `npm ci`:

```bash
ops/deploy-stand.sh kafka      # по одному сайту: spark, python
ssh progon 'sudo /opt/bds-sat-stand/stand-check.sh kafka'
```

## 7. Мониторинг и алерты

- Юнит сайта с `OnFailure=alert@%n.service`. С v0.1.79 код 1 — упал сам прогон, ошибка этапа по статье
  (LLM, стенд, WP, схема; то же, что в `sat.runs.error`) или журнал `sat.runs` не записан (сеть, `pg_hba`).
  Код 0 — чистый такт, потолок бюджета, `PAUSE`, занятый lock. Тревога alert@ по юниту сайта — не чаще раза в
  сутки (`ALERT_REPEAT_HOURS=24` в drop-in, ставит `install-site.sh`; без него штатные 6 ч дают до 3 тревог
  в сутки при тактах раз в 8 ч). До v0.1.79 такт с ошибкой этапа выходил с 0 (kafka 11.12 23:00 UTC).
- `ops/checks.d/bds-satellites.sh` на auto08: `sat_run:<site>` (нет прогона без ошибки 26/50 ч),
  `sat_last:<site>` (последний прогон с ошибкой), `sat_stuck` (черновики без прохода проверок > 14 суток), `sat_db`
  (база не отвечает; каждый из трёх запросов до 20 с, `MONITORING_DB_TIMEOUT`, и ещё 5 с до принудительной остановки;
  причина в логе `check.sh`). Пока `sat_db` crit, остальные ключи `sat_*` не обновляются: в `health.check_state` стоит
  их последний уровень со старым `seen_at`, после возврата базы они появятся со следующим тактом.
- Баланс OpenRouter — общий сторож toolkit `openrouter_credits` на auto08 (≥ toolkit 0.16.0): warn меньше $5,
  crit меньше $1. Видит пустой баланс раньше, чем `sat_run` — по тишине прогонов через двое суток.
- Хаб: «Спутники» — статьи и прогоны, расход, ошибки.
- Общий журнал расхода LLM: каждый вызов модели и картинка — строка в `llm.calls` на supan8n (project
  `bds-satellites`, site, этап, модель ответа, токены, $, ref = id кандидата). DSN `LLM_LEDGER_DB_URL` в env
  сайта (пишет bds-content `ops/llm_ledger_setup.sh`). Сбой журнала — строка `[llm-ledger]` в логе, прогон идёт.
  Расход за неделю: `select * from llm.weekly where project = 'bds-satellites' order by week desc;` (pg-mcp).
- Кэш промпта (review, revise): строки `<!-- cache-break -->` в блоке «## user» шаблона делят сообщение на
  три части: общую для сайта (одна строка; вместе с ней в кэш идёт весь system), стабильную часть темы
  (факты, исходник, документация) и изменяемую. Моделям `anthropic/` через OpenRouter первые две уходят с
  `cache_control` (запись 1.25 цены входа, чтение 0.1, живёт 5 минут). Первую читают разные темы сайта в
  одном такте на том же этапе, вторую — повторные вызовы темы. В system шаблонов review и revise нельзя
  ставить поля темы: общий кэш перестанет читаться (тест `render.test.ts`). Включается только в запросе
  конвейера, в настройках OpenRouter такого переключателя нет. Эффект виден по `cost_usd` вызовов в
  `llm.calls`: второй и следующие вызовы этапа в такте дешевле первого; число кэшированных токенов
  журнал пока не пишет (нет в toolkit).

## 8. Ежедневное сопровождение

После прогонов сайтов: хаб → «Спутники»; расход OpenRouter против лимита ключа. В WP уходит только `ready`
(ADR 0004, v0.1.52): провал любых проверок пост не создаёт и не обновляет, в журнале `stats.gate_held`;
провал стиля дополнительно — `stats.style_blocked`. Тема, не прошедшая проверки за
`gates.maxRevisionsTotal` правок, снимается сама (`rejected`), вместо неё берётся тема из пула:
`stats.dropped` (id, причина, замена). Невышедший пост снятой темы уходит в корзину WP (`stats.wp_trashed`); если роль WP не даёт удалить (author и расписание, 403), пост снимается в черновик (`stats.wp_trash_denied`). Вернуть снятую тему: `sat rework <id> --force` (без флага rework откажет теме с выбранным потолком). Раз в неделю отчёт stack-radar шлёт отдельным
сообщением «Спутники: брак и круги»: сколько денег ушло на снятые темы и почему, с какого круга правок
статьи проходят проверки. Данные — `sat.articles` и `sat.runs.stats.ledger` (правки и причина по теме).
Вышедший пост
(статус берётся с сайта в начале прогона: по расписанию, руками автора, из `sat adopt`) — тема `published`, в журнале `stats.accepted`. Жирный в лиде ставит код
по строке meta «Главные термины» (`article/html.ts` `leadTerms`), модель его не трогает.

Переделка старого поста (`sat adopt`, с v0.1.41): кандидат идёт обычными тактами, публикация обновляет
этот пост. Опубликованный пост меняет только версия без провала проверок; пока провал — `stats.gate_held`.

Курсы (с v0.1.62, решение автора 2026-12-01): CTA ведёт только на живые курсы bigdataschool.ru из `courses`
конфига (`url`), UTM `utm_source=<домен>&utm_medium=satellite&utm_campaign=<slug>` ставит публикация. Проверка
`courses` проваливает курс не из списка, линтер — курс не на bigdataschool.ru. Курс BDS ушёл в архив — убрать из
`courses`, его путь BDS дописать в `replaces` замены и запустить `sat relink`. Посты конвейера со старыми
ссылками: `sat relink` — отчёт (пост, было → стало, неизвестные курсы), `sat relink --apply` — запись тела поста
(заголовок и статус не трогает), итог в журнале хаба `stats.relinked`. Только посты из `drafts.wp_post_id` и
`sat adopt`: старые посты сайта не трогаются. Пост аккаунта конвейера вне state.db — `sat relink --post <id,…>`.

A/B моделей черновика (секция `llm.ab` в `site.yaml`, ADR 0002 §2): раз в неделю `sat ab-report` на каждом
сайте. Темы делятся поровну, вариант темы не меняется. Откат на запасную модель виден в `llm_calls.model`.

## 9. Ручная проверка step-by-step

На wsa100, без сети к сервисам сайта:

```bash
npm run gate                                                   # всё зелёное
SAT_SITE_DIR=../bds-sat-kafka SAT_STATE_DIR=/tmp/sat scripts/sat.mjs collect   # JSON: feeds, added, prefilter
```

Полный прогон сайта — RUNBOOK сайта §9.

## 10. Новый хост

Пакет на хост не ставится отдельно: его ставит `npm install` сайта. Нужны Node 22, python3, Docker, git;
образ визуализации собирает `deploy-site.sh`. Первая установка сайта — одной командой автора на wsa100:
`ops/bootstrap-site.sh <site>` (скрипт написан под progon и после ADR 0007 не обновлён: хост в нём
заменить на auto08; установщик сайта, deploy key, секреты из `~/.config/sat/` через stdin,
деплой). Мне эти шаги классификатор не даёт: создание пользователей, `sudo` и секреты на хосте.

Модели `claude-cli:` (с v0.1.35) — ещё Claude Code на хосте, общий для сайтов, версия как на wsa100:
`sudo npm install -g --no-audit --no-fund @anthropic-ai/claude-code@2.1.326` (хост сайта — auto08).
Токен и `DISABLE_AUTOUPDATER=1` — в env каждого сайта (§4): обновляется CLI только этой командой, с новой версией.
`~/.claude` пишется в дом пользователя сайта, это его каталог состояния.

### Код статей на progon (ADR 0010)

Код запускает `bds-sat-<site>-stand` в своём Docker без прав root. Docker живёт только внутри вызова: systemd поднимает юнит
на подключение и снимает его вместе с контейнерами. Между вызовами остаются образы и слои сборок. Docker, rootlesskit и node
на progon уже есть, их ставят attestor BigDataSchool и `stand_progon_bootstrap.sh`.

1. auto08, ключ входа и ключ AWS пользователя сайта (IAM `bds-sat-progon-start`: включить только progon, видеть состояние серверов региона.
   Ключ `ec2-scheduler` с wsa100 не брать, он умеет и выключать):

```sh
sudo -u bds-sat-<site> ssh-keygen -q -t ed25519 -N '' -C 'bds-sat-<site>@auto08' -f /var/lib/bds-sat-<site>/.ssh/progon
# ~bds-sat-<site>/.ssh/config: Host progon-sat-<site>, HostName, User bds-sat-<site>, IdentityFile, IdentitiesOnly yes
# known_hosts: ключ хоста progon сверить с тем, что знает wsa100
```

2. progon, остатки ADR 0007: `id bds-sat-<site>` должен ответить «no such user» или одной своей группой. Иначе убрать группу
   `docker` (`sudo gpasswd -d bds-sat-<site> docker`), старые `/opt/bds-sat-<site>` и `~bds-sat-<site>/.ssh/*` в архив.
   Затем с wsa100, progon включён: `ops/deploy-stand.sh <site> <файл .pub>`, затем `stand-check.sh <site>` на progon: все пробы
   «закрыто», после вызова пусто, код 0. Место: `df -h /var/lib`, до 12 ГБ образов на сайт, свободно не меньше 12 ГБ.
3. auto08, в `/etc/bds-sat-<site>.env` (копия до правки): `SAT_STAND_HOST`, `SAT_STAND_UP`, `PROGON_ID`, `PROGON_REGION`
   (`deploy/bds-sat.env.example`), затем `ops/selfcheck.sh` и один такт со стендом. Начать с одного сайта.

Откат на auto08: убрать `SAT_STAND_HOST`, следующий такт запустит код там же (образы скачаются, если удалены).

Убрать стенд сайта с progon совсем. **Только на progon** (`ssh progon`): на auto08 по пути `/var/lib/bds-sat-<site>` лежат
`state.db` и черновики сайта. Первая строка закрывает сессию на любом другом хосте:

```sh
test -d /etc/bds-attest && ! test -e /etc/bds-sat-<site>.env || exit 1             # это progon, а не хост сайта
sudo systemctl disable --now bds-sat-<site>-stand.socket
sudo systemctl stop 'bds-sat-<site>-stand@*.service'
ps -u bds-sat-<site>-stand                                                        # пусто
uid=$(id -u bds-sat-<site>-stand)
sudo rm -rf /var/lib/bds-sat-<site>-stand /var/lib/bds-sat-<site> "/etc/systemd/system/user-$uid.slice.d"
sudo rm -f /etc/systemd/system/bds-sat-<site>-stand.socket /etc/systemd/system/bds-sat-<site>-stand@.service
sudo systemctl daemon-reload
sudo userdel bds-sat-<site>-stand && sudo userdel bds-sat-<site>                  # вместе с диапазонами subuid и subgid
```

Журнал на progon: `journalctl -u 'bds-sat-<site>-stand@*'`. Свои образы стенд стирает сам перед следующим вызовом, если их больше 12 ГБ или на диске свободно меньше 12 ГБ;
внутри вызова предела на диск нет. Общий `docker image prune` их не видит. `stand-check.sh` повторять после обновления
Docker или systemd.

## 11. Аварии

| Симптом | Причина | Действие |
|---|---|---|
| в такте `feed_errors` > 0, в `feed_error_codes` `503` у всех лент YouTube | YouTube RSS отвечает 503 разом на все ленты (bds-offers, такт 10:45 МСК 28.11–12.12) | с v0.1.78 упавшие на 5xx/429/сети ленты повторяются через 30 и 90 с (`collect.retryDelaysMs`); лента хранит 15 последних видео, следующий такт догонит; такты не на круглых минутах |
| `write: ответ обрезан по maxTokens` | рассуждение Claude 5 съело ответ | с v0.1.14 потолок 64k; повторяется — `llm.reasoning` в конфиге сайта (effort ниже); handbook gotchas/llm.md#claude5-reasoning |
| `plan: ответ обрезан по maxTokens` (или `select:`) | рассуждение модели (qwen, deepseek в A/B) съело ответ | с v0.1.61 потолок 32k; повторяется — `llm.reasoning` в конфиге сайта или модель варианта |
| `SyntaxError` разбора JSON | код с ``` внутри ответа | `parseJson` уже это учитывает; если всё равно падает — `.work/` и ответ модели |
| линтер: «Двоеточия в заголовках», «Тег code» | модель отошла от Style Guide | переписывание закрывает это само; повторяется — правка `prompts/write.md` |
| `правка не принята: … фрагмента нет в статье дословно` (или «встречается N раз», «нет пар») | правка шлёт пары «было → стало» (с v0.1.33), модель дважды процитировала фрагмент не дословно | статья не тронута, следующий прогон правит снова; ответ модели — `.work/revise.rejected.txt`; повторяется — `prompts/revise.md`, раздел «Правила пар» |
| превью: «в ответе нет картинки» | модель ответила текстом три раза подряд, причина в скобках | следующий прогон попробует снова; повторяется — `llm.models.image`; основная gemini-2.5-flash-image, откат — вторая модель пары (gemini-3-pro-image-preview), с v0.1.34 |
| превью: HTTP 402, «requires at least $1.00 in balance» | баланс OpenRouter меньше $1 (порог для картинок, текст ещё идёт) | пополнить баланс; превью догенерирует следующий прогон |
| `OpenRouter: нет кредитов (HTTP 402: …)` в `sat.runs.error` | баланс OpenRouter кончился (с v0.1.58; раньше — «модель не ответила после повторов», 24–26.11) | пополнить баланс; до того такт делает только шаги на `claude-cli:` и публикацию готового, платные шаги стоят как при потолке. Сторож `openrouter_credits` на auto08 |
| превью: «потолок прогона» | расход дошёл до `llm.maxCostPerRunUsd` раньше конца прогона | ничего: следующий прогон начинает с `visuals`, обложка появится и у поста в WP |
| превью: `delegate failed 'ufraw-batch'` | сырой файл с расширением `.raw` (до v0.1.11) | пакет ≥ v0.1.11; превью догенерирует следующий прогон или `sat visuals <id>` |
| журнал: `stand <id>: код не прошёл стенд, починки кончились` | после последней правки текста стенд не прошёл, починок было три прогона по `stand.maxFixes`; платных вызовов у темы больше нет, стенд каждый второй такт пробуется снова | сбой окружения чинится сам после ремонта стенда; иначе `sat rework <id>`, при выбранном потолке правок с `--force` |
| `хост стенда: код 1: connect ENOENT` или `ECONNREFUSED` на `/run/bds-sat-<site>-stand.sock` | сокет стенда на progon не поднят | на progon `sudo systemctl start bds-sat-<site>-stand.socket`, затем `stand-check.sh <site>`. Срочно нужен такт: откат из §10 |
| `договор стенда …, в запросе …` | изменились оболочки в `ops/`, progon не обновлён | `ops/deploy-stand.sh <site>` (§6) |
| `на progon свободно … МБ, нужно …` | диск progon занят чужими файлами, свои образы стенд уже стёр. Около порога образы стираются и между кругами одной темы | освободить место на progon: `sudo du -xsh /home/*/* /var/lib/*`, владельца файлов спросить |
| `Docker стенда не поднялся` | rootless Docker дважды завершился при старте или не ответил за минуту | журнал юнита на progon (§10); разовый сбой пройдёт в следующий такт |
| `не включился хост стенда: …` | нет прав AWS, или progon включён, а ssh не отвечает | проверить `stand_progon.sh status` с wsa100; включён и молчит: выключить и повторить такт |
| `stats.stand_waiting` в журнале | на progon дольше 20 минут шёл чужой прогон | ничего: следующий такт повторит. Три такта подряд: причина в записи. «Замок занят»: развести расписание. «Чужие контейнеры» или «прошлый вызов ещё идёт»: на progon `pgrep -a containerd-shim` и `systemctl list-units 'bds-sat-*-stand@*'`, найти зависший прогон |
| `run.json` или проверка `code_ran`: «нет блока run.sh», «плохие имена файлов: …» | в черновике нет блока `run.sh` или имя файла негодное (kafka 596, spark 462/520/627, python 1848, ночь 12.12) | ничего: тема сама идёт в правку, которая добавляет `run.sh`; не вышло за `gates.maxRevisionsTotal` правок, снимается (`stats.dropped`). До этой версии стояла молча |
| `stats.author_edited` в журнале | пост в WP правил человек (или снял с расписания, отправил в корзину), конвейер его больше не обновляет | ничего, если правки нужны; правок не было или вернуть версию конвейера (правки пропадут, останутся в ревизиях WP) — `sat publish <id> --force`. Пост в корзине: `sat rework <id> --force` создаст новый |
| `run.json` warning «из run.sh убран запуск X» | `run.sh` звал файл, у которого есть своё место вывода; раньше файл шёл дважды и данные удваивались (kafka 659: 26 → 52) | ничего: с v0.1.64 раннер убирает такую строку, файл идёт один раз после `run.sh`; правило — `style/sat-delta.md`, «Код и стенд» |
| `gates.json`: замечание с `severity: "none"`, в detail «снято самой проверкой N» | проверка сама написала `verdict: ok` («согласуется», «верно», «оставить как есть») | ничего: такие замечания не валят тему и не идут в правку (v0.1.64); замечание без `kind` код один раз переспрашивает (`prompts/review-kind.md`), после переспроса без типа — high |
| задания `*.py` падают без JVM/рантайма на хосте | раннер зовёт `.venv/bin/python` | `stand.pyRun` в конфиге сайта (spark — `spark-submit` в контейнере) |
| схема не рендерится, Parse error | ошибка Mermaid в метаданных | черновик остаётся с `TODO_IMAGE`, правка в `_meta.md` и `sat visuals <id>` |
| `run-site.sh` из ssh отвечает «запуск только через юнит» | вне юнита lock попал бы в `/tmp` и не защищал от второго прогона | только через юнит, RUNBOOK сайта §9 |
| `pull access denied for bds-sat-visuals:<версия>` в `sat.runs.error` | образа под версию пакета на auto08 нет: деплой не дошёл до сборки или образ стёрла чистка Docker (17.12 на progon — `docker system prune -af`) | деплой сайта (§6) или от пользователя сайта `node_modules/bds-satellites/ops/build-visuals.sh` в `/opt/bds-sat-<site>` |
| прогон убит `status=15/TERM`, следом «пропуск» | unattended-upgrades + needrestart перезапустили юнит | `/etc/needrestart/conf.d/bds-sat.conf` ставит установщик сайта с v0.1.10; повторить §9 сайта |
| в `fetchLog` «адрес вне разделов документации», `docs` в промпте «(нет)» | модель назвала страницу вне `docs` в `site.yaml`, нужной страницы нет в списке | добавить страницу или раздел в `docs`, проверить чтением (её текст, а не оглавление) |
| видео YouTube в `unreadable` | модель `video` упала или видео длиннее часа; причина в `skip_reason` (шаг «видео») | §5, текст от автора |
| кандидаты уходят в `unreadable` | сайт закрыт роботу, r.jina.ai ограничил анонимный доступ | §5, текст от автора; цепочка — `.work/research.json`, `fetchLog` |
| `brand обязателен`, `brand: … цвет палитры bigdataschool.ru` при запуске или в гейте сайта | блок `brand` не заполнен или в нём цвет BDS | `sat brand-suggest` печатает предложение, автор подтверждает, блок в `config/site.yaml` |
| selfcheck: FAIL `brand сходится с главной сайта` | сайт сменил стиль, палитра с другим оттенком или главная недоступна | `sat brand-check` печатает цвета главной и причину, поправить `brand`; уже готовые картинки сами не обновятся |
| `<этап>: claude-cli:… — окно 5 ч занято на N %, порог 30 %` (или «неделя … темп») | подписку тратит автор, конвейер уступает | ничего: этап сделала следующая модель списка, а если её нет, тема ждёт такта; часто — `llm.claudeCli` в `site.yaml` |
| `<этап>: claude-cli:… — подписка: статус allowed_warning` | подписка близка к лимиту по данным CLI | ничего: этап сделала следующая модель или тема ждёт такта; что пришло от CLI — поле `raw` в `$SAT_STATE_DIR/claude-limits.json` |
| `<этап>: claude-cli:… — проба подписки не удалась: … stderr: …` | нет `claude`, токен просрочен или неверен | §4: `claude setup-token`, токен в env сайта; в `sat.runs.error` «подписка Claude недоступна», до починки текст стоит |
| `<этап>: <модель> — модель не ответила после повторов, дальше …` | сбой провайдера на одной модели | ничего, если ответила следующая; все упали — ошибка этапа, следующий прогон повторит |
| `журнал: не записан` | sat на auto08 недоступна | статьи не теряются, `sat sync` после восстановления |

## 12. Шпаргалка

```bash
npm run gate                                  # гейт
ops/new-site.sh python python-school.ru fri ../bds-sat-python   # тонкий репо нового сайта
scripts/sat.mjs gates 13                      # шаг по одному кандидату (id из state.db)
scripts/sat.mjs sync                          # переписать журнал хаба по всем черновикам
scripts/sat.mjs adopt 9183 https://… Заголовок  # старый пост WP переделать по новым правилам (ToDo 97)
scripts/sat.mjs relink [--apply] [--post id,…]           # курсы в постах конвейера → bigdataschool.ru с UTM
scripts/sat.mjs ab-report                     # итог A/B моделей черновика по вариантам
scripts/sat.mjs brand-check                   # brand против цветов главной сайта
scripts/sat.mjs brand-suggest --domain x.ru   # предложение палитры нового сайта
# brand: { primary: "#RRGGBB", accent: "#RRGGBB", background: "#RRGGBB", text: "#RRGGBB" }
```
