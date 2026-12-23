# AGENTS.md — bds-satellites

Правила для ИИ-агентов в этом репо. Общие стандарты — [handbook](https://github.com/techfriends-eng/handbook):
перед изменением прочитай `principles.md` и нужный `gotchas/` (особенно `llm.md`, `wordpress.md`).

## Гейт

```sh
npm run gate
```

Работает без `/etc/bds-sat-*.env`, без сети и без БД. Без пайпов, которые прячут код возврата.

## Правила проекта

- План ночи (решение владельца 2026-12-23): готов к 21:00 по Мадриду и строится от фактических лимитов Claude, Codex,
  Grok и Antigravity (окно, недельный остаток, время сброса), которые отдают сами платформы
  (`bds-overseer/ops/agent_limits.py` на wsa100), а не от замеров журнала; чего платформа не отдала — спросить у
  владельца к 20:00, без ответа в план не ставить. Работу, включая очереди wsa100, Progon и gittest01, распределять
  равномерно по окнам, а после сброса — до конца следующего периода. Порядок: handbook `agents/README.md`, «План ночи».
- Перед новым модулем проверь `@techfriends-eng/toolkit`: ingest, filter, llm, wp, db, config уже там.
  Расширение toolkit — отдельный релиз toolkit с тестами, затем подъём тега здесь.
- Изменение поведения в том же коммите обновляет CHANGELOG, RUNBOOK и, если затронуто,
  `templates/site/` (тонкие репо сайтов получают это через `ops/new-site.sh` или ручной перенос).
- Секреты — только в `/etc/bds-sat-<site>.env` на auto08 (ADR 0007). В коде — `readSecret`.
- Релиз: CHANGELOG, `VERSION` и `package.json`, тег `vX.Y.Z`. Сайты поднимают тег сами.
- Публикация в WP только черновиком (`publish.status: draft`) до решения автора.
- Конвейер не пишет в Telegram: итоги — журнал хаба, сбои — тревоги мониторинга в LOGS.

## Чего не трогать

- `style/content-rules.md` — копия общих правил R1–R6 `bds-content/rules/content-rules.md`, идёт в промпты plan,
  write и revise блоком `{content_rules}`. Здесь не правится: правка в bds-content, сюда новая копия целиком.
- `style/upstream/` — копия правил bds-article. Обновление — новая копия с коммитом исходника в шапке,
  отличия спутников — только в `style/sat-delta.md`.
- `lint/sat_lint.py`, `lint/wiki_unwrap.py` — копии общего линтера `techfriends-eng/bds-content`
  (`lint/content_lint.py`, `lint/wiki_unwrap.py`, bds-content ADR 0001, п. 2). Здесь не правятся, даже профиль
  `sat`: правка идёт в bds-content, сюда приходит новая копия целиком с новым `@sha` в шапке.
- `visuals/*.json`, `visuals/Dockerfile` — параметры рендера из wiki_visualizer с причинами в исходнике.
- Код bds-article, wiki_lint, wiki_visualizer, Stack Radar — рабочие системы: форк да, правка на месте — нет.
