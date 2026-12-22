# AGENTS.md — инструкции для агентов в WorkAnalytics

## О проекте

**ГестAPPо** (WorkAnalytics) — локальный веб-дашборд руководителя техподдержки Saby: чаты,
МПСП, отсутствия и график, сотрудники, планирование/распределение, негативы, проработки,
телефония.

- Стек: **React 19** (JSX, без TypeScript), **Vite 8**, Node.js `^20.19.0 || >=22.12.0`.
- Маршрутизация hash-адресами: `#overview`, `#chats`, `#violations`, `#employees`,
  `#planning`, `#planning-distribution`, `#telephony`, `#negatives` (алиас `#tasks`),
  `#works`, `#logs`.
- Dev-сервер: `http://localhost:5173`, слушает `host: true`, **без авторизации** — только
  для локальной разработки, не выставлять в интернет.

## Источники истины и документация

- `docs/TECHNICAL.md` — главный источник по источникам данных, формулам, API и ограничениям.
  Перед изменением логики читать нужный раздел (не весь файл: он большой).
- `README.md` — обзор продукта, команды, структура папок.
- `CHANGELOG.md` — Keep a Changelog, актуальные изменения в `## [Unreleased]` сверху.
- `docs/PRIVACY.md` — что нельзя публиковать и коммитить.
- **Правило:** при изменении поведения обновлять в том же коммите `docs/TECHNICAL.md` и
  `CHANGELOG.md` (`[Unreleased]`); при изменении инвариантов — этот файл; при изменении
  пользовательских команд/разделов — `README.md`.

## Команды

| Команда | Назначение |
| --- | --- |
| `npm run dev` | `predev` пересобирает датасет и запускает dev-сервер с dev-API |
| `npm run build` | `prebuild` пересобирает датасет + production-сборка в `dist/` (как в CI) |
| `npm run sync` | пересобрать `public/data/dataset.json` из локальной истории |
| `npm run saby:sync` | синхронизация отсутствий/реестра/нарушений графика (`-- --full`, `-- --months=YYYY-MM,...`) |
| `npm run kpi:sync` | месячный KPI FG/CSAT (схема 4893) и фиксация снимков МПСП |
| `npm run chats:sync` | один ручной цикл сбора срезов чатов |
| `npm run chats:client-response` | дозаполнить `clientResponse*` в исторических импортах (`-- --days=YYYY-MM-DD,...` или `-- --all`), затем `npm run sync` |
| `npm run schedule:sync` | анализ нарушений графика за день/период |
| `npm run preview` | просмотр production-сборки |

Автотестов пока нет. Минимальная проверка перед коммитом — `npm run build`; для изменений
логики/UI дополнительно проверять затронутую страницу/API в браузере или скриптом
(Playwright/node fetch), как это делалось в предыдущих задачах.

## Карта кода

- `src/App.jsx` — загрузка датасета, hash-роутинг, фоновые статусы, тосты.
- `src/pages/` — разделы: `OverviewPage`, `ChatsPage`, `ViolationsPage`,
  `ScheduleViolationsPage`, `EmployeesPage`, `PlanningPage`,
  `PlanningDistributionPage`, `TelephonyPage`, `TasksPage`, `WorksPage`, `LogsPage`.
- `src/lib/` — расчёты и фильтры: `mpsp.js`, `analytics.js`, `overviewScope.js`,
  `chatFilters.js`, `planning.js`, `distribution.js`, `works.js`,
  `negativityRegulations.js`, `persistentState.js`, `constants.js`, `format.js`.
- `src/components/` — `ui.jsx` (Card, StatCard, Badge, ChartTooltip и т.д. — переиспользовать),
  `Sidebar.jsx`, `PeriodRangePicker.jsx`, `MonthPeriodPicker.jsx`, `ChatOpenLink.jsx`,
  `WorkEditor.jsx`, `NegativityReport.jsx`, `EscalationAnalysisPanel.jsx` (вкладка «Эскалация»).
- `scripts/` — сбор и обработка данных: `sync-data.mjs` (сборка `dataset.json`),
  `history.mjs` (история и чтение JSONL), `mpsp.mjs`, `kpi-sync.mjs`, `saby-*.mjs`,
  `chats-*.mjs`, `chat-timings.mjs`, `chat-arrivals.mjs`, `shifts.mjs`,
  `upload-history.mjs`, `printed-chat-list.mjs`, `works-api.mjs`, `escalation-analysis.mjs`,
  `escalation-api.mjs`, `tasks-*.mjs`, `negativity-analysis.mjs`, `telephony-*.mjs`,
  `sabydoc-builder.mjs`, `chats-report.mjs`.
- `vite.config.js` — dev-API (`/api/*`), флаги фоновых задач, запуск синхронизаций и отчётов.
  При правке конфига Vite автоматически перезапускает dev-сервер.
- `src/styles.css` — тёмная тема и вся компонентная вёрстка.
- `data/` — локальные данные, целиком в `.gitignore`; `public/data/` и `dist/` — генерируемые,
  тоже в `.gitignore`. Никогда не коммитить.

## Поток данных

`Saby API` / импорт файлов → `scripts/*` → `data/history/*` (JSONL/JSON) → `sync-data.mjs`
→ `public/data/dataset.json` → React-дашборд. Записи пользователя (проработки, задачи,
отчёты, файлы) идут через dev-API в `data/works/`, `data/tasks/`, `data/reports/`.

- Живой день чатов пишется в `data/history/chats/<day>.jsonl`; свежий срез для страницы
  отдаёт лёгкий `GET /api/chats/live?lineKey=&day=` (без пересборки `dataset.json`).
- После изменения скриптов пересобирать датасет: `npm run sync` (или `npm run build`).

## Ключевые инварианты (не ломать без явного запроса)

### МПСП

- 8 показателей и веса: решение 20% (≤20 мин), итерация 15% (≤5 мин), реакция 15% (≤1 мин),
  возобновлённые 10% (≤10% уник. чатов), сообщения 15% (≤3), эскалация на 2л 10%
  (≤5% уник. чатов), FG 10% (≥90), CSAT 5% (≥4,5).
- FG: ≥90 → 100%, 80–90 → 50%, <80 → 0%. CSAT: доля сотрудников с оценкой ≥4,5;
  подтверждённый негатив снижает оценку на 1 балл из 5.
- FG/CSAT и чатовые показатели считаются только по сотрудникам, обрабатывавшим чаты в этот
  день (есть тайминги). Сотрудники без чатов не входят в расчёт и детализацию; группы без
  чатов получают `hasData: false` и не участвуют в среднем.
- Схема снимков МПСП — **10**; закрытые дни фиксируются снимками; дни без снимка не
  участвуют в среднем за период.
- KPI-схема Saby 4893 покрывает только **1л ЭДО (5 групп)**; для остальных линий FG/CSAT
  честно показывают «нет данных».
- Реопен в детализации относится к оператору последнего сегмента предыдущей сессии чата.
- Подробности: `docs/TECHNICAL.md` → «Сводка», «KPI FG/CSAT и снимки МПСП», «Ограничения».

### Чаты

- Три линии (`scripts/chats-line.mjs`): «1-я линия ЭДО» (`channel,334073`), «2л ЭДО и БП»
  (`channel,2834849`), «2л ЭДО Ир» (`channel,2834853`).
- Тайминги, сессии, сегменты, передачи (`transfer`/`return`/`resume`/`retake`) —
  `scripts/chat-timings.mjs`; эскалация на 2л — по таймингам 2-й ступени.
- **Не читать большие JSONL целиком** (`fs.readFileSync(..., 'utf8')`): дневные файлы бывают
  >512 МБ (V8 `ERR_STRING_TOO_LONG`). Использовать `forEachJsonlLine` из `scripts/history.mjs`.
- `/api/chats/live` кэшируется по `(lineKey, day)` + отпечатку файла `size:mtimeMs`.
- Флаги `CHATS_BACKGROUND_ENABLED` и `SABY_BACKGROUND_ENABLED` в `vite.config.js` сейчас
  `true`: таймеры запускаются с dev-сервером (`/api/chats/status`, `/api/saby/status`
  отдают `backgroundEnabled: true`), `/api/chats/refresh` работает; ручные `chats:sync` /
  `saby:sync` и `POST /api/saby/refresh` тоже доступны.
- «Итерации» в интерфейсе называются «Сообщения».
- Среднее время ответа клиента (`clientResponseSec/Count/TotalSec/max`) считается и в
  живых (`chat-timings.mjs`), и в импортированных таймингах (`printed-chat-list.mjs`);
  для старых импортов без этих полей — `npm run chats:client-response -- --days=...`
  (или `--all`) + `npm run sync`. Карточка «Время решения» показывает
  `ср. ответ клиента` только при наличии замеров, fallback-строки без анализа — «—».

### Планирование и «Распределение»

- Планирование (`src/lib/planning.js`): нормы 3/3+ = 3,5 чата/ч, 2/2+ = 4, 1/1+ = 4,5;
  прогноз спроса: предыдущий день 40%, те же дни недели 35%, история 25%.
- «Планирование → Распределение» (`src/lib/distribution.js`) — симулятор гипотетического бота
  (в Saby его нет) на фактических таймингах за 17–21.12.2026; датасет не меняет.
- Сотрудники «Премиум поддержка ЭДО, ЭПД и EDI» исключаются из пула и подсчёта, их чаты
  остаются в потоке.
- Свободен = на смене (не перерыв/обед) и нет выданного, но неотвеченного чата. Баланс
  выдачи: меньше обработанных (отвеченных) чатов → ниже среднее время первого ответа →
  меньше чатов в работе → дольше без выдачи.
- Возврат клиента закрепляется за прежним сотрудником на 60 с
  (`DISTRIBUTION_PRIORITY_TIMEOUT_MS`), затем снимается с приоритета (другому свободному или
  общая очередь FIFO). Регламентные перерывы — 10 мин в каждый полный час смены, кроме
  первого/последнего часа и часа до/после обеда (минута 20/30/40/50 по `hashString(opId)`).
- В журнале `logs[]` есть `short`, `chatUuid`, `queueNew`, `queueReturned`, `answeredBefore`;
  блок «Проверка корректности логики бота» должен показывать 0 нарушений.

### Отсутствия, график, сотрудники

- Категории: `vacation` ← `evVacation*`/`evPVS`; `sick_leave` ← `evAllowance`;
  `timeoff` ← `evTimeoff`; `downtime` ← `evIdletime`; служебные события игнорируются.
  Дубликаты схлопываются по ключу `ФИО_начало_конец_категория`.
- Группа — ближайшее подразделение с руководителем; стажёрские подразделения не выделяются.
  В реестр попадают только активные сотрудники.
- Операторы: UUID → ФИО из API и `data/operator-directory.json`; пустые/«сломанные» имена
  не затирают сохранённые.

### Негативы и проработки

- Проработки хранятся в `data/works/works.json` (API `/api/works`); по чату, аудиту FG или
  оценке CSAT повторная проработка не создаёт дубль — обновляется существующая.
- «Проработки → вкладка Эскалация» (`EscalationAnalysisPanel.jsx`,
  `POST /api/escalation/analyze`, `scripts/escalation-analysis.mjs`): разбор обращения
  `online.saby.ru/doc/<uuid>` (поля «С чем обратился клиент», «Вид обращения», «Решение»,
  «Дополнительные рекомендации», «Лента», чат `consultations/<uuid>`), скрипта
  `ScriptRoute.Read` и диалога 1л до `line_transfer` на 2л; шаги берутся из поля
  «Дополнительные рекомендации» (приоритет), иначе из обращения/ответа 2л. Анализ
  локальный (без LLM), вердикт — «Не дошёл до решения по скрипту + рекомендации согласно
  тексту взаимодействия 1л с клиентом».
- Задачи «Негативы» — в `data/tasks/` (`scripts/tasks-service.mjs`,
  `negativity-analysis.mjs`, фоновый `chat-task-runner.mjs` для чатов >20 мин).

### Телефония

- Только живые данные Saby (`CallCenter.EmplList`, `CallCenter.GetWaitingClients`) через
  `GET /api/telephony`; кэш 30 с, `?force=1` — мимо кэша.

## Dev-API и логи

- Все обработчики — в `vite.config.js`; полный список — `docs/TECHNICAL.md` → «Dev-API».
- Основные: `/api/saby/status|refresh`, `/api/sync`, `/api/chats/status|live|refresh`,
  `/api/works*`, `/api/collect/upload|report`, `/api/logs`, `/api/upload-logs`,
  `/api/chat-logs`, `/api/telephony`, `/api/tasks*`.
- Логи: `data/api-logs.jsonl`, `data/upload-logs.jsonl`, `data/chat-logs.jsonl`.
  Cookies, токены и содержимое сессии Saby не выводить в UI, логи и сообщения.

## Секреты и приватность

- `data/` (включая `data/saby-session.json`, историю, ФИО, чаты), `public/data/`, `dist/`,
  `.env.local` не коммитить.
- Cookies Saby берутся из `data/saby-session.json` или env `SABY_COOKIES`; см. `docs/PRIVACY.md`.
- Внутренние регламенты (`src/lib/negativityRegulations.js`) и ID линий — внутренние материалы.

## Конвенции

- Интерфейс, документация, комментарии и сообщения коммитов — по-русски.
- Коммиты в стиле Conventional Commits: `feat(scope): ...`, `fix(scope): ...`,
  `chore(...)`, `perf(...)`, `docs(...)`.
- Фильтры страниц сохраняются в `sessionStorage` (`src/lib/persistentState.js`); не сбрасывать
  их без причины.
- Переиспользовать компоненты `src/components/ui.jsx` и существующие CSS-классы; сохранять
  тёмную тему и адаптивность.
- Не переписывать старые записи `CHANGELOG.md` и не менять исторические снимки/схему снимков
  без явного запроса (пересчёт — только осознанно, с записью в CHANGELOG/TECHNICAL).

## Проверка перед коммитом

1. `npm run build` (как в CI: Node 22, `npm ci` + `npm run build`).
2. Для UI — проверить затронутую страницу в браузере (можно скриншотом/Playwright-скриптом);
   для API — запросом через `curl`/`node fetch`.
3. Убедиться, что в `git status` нет `data/`, `public/data/`, `dist/`, `.env.local` и секретов.

## После компакции / в длинной сессии

- Не додумывать механику по памяти: перечитать этот файл, затем нужный раздел
  `docs/TECHNICAL.md` и актуальный код.
- Если механика или инвариант изменились — сразу обновить этот файл и `docs/TECHNICAL.md`.
