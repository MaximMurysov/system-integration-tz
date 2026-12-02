# F08 — Пользовательский интерфейс (`SI-9`)

- **Jira:** SI-9
- **Статус:** Завершена и принята пользователем (02.12.2026; PR #14, merge SHA `3685d1f79a64813b132689fd2e5c009095e081da`, CI `46948479475` PASS, review `APPROVED` `e6429fa7-8c4c-4236-9637-c13ba8973caa`)
- **Связанные требования:** D01–D08 (`docs/rules/d01-d08-architecture.md`), стек F00 (`React 19`, `TypeScript strict`, `Vite`, `TanStack Query 5`, `Ant Design 6`, `NestJS`, `Zod`).
- **Изменения БД / миграций:** Не требуются. Все таблицы `main-db` и `emulator-db` готовы по итогам F01–F07.

## 1. Цель и объём

Завершить пользовательский интерфейс (`apps/web`) и защищённый серверный мост управления эмулятором (`apps/api` → `apps/emulator`), чтобы инициатор и оператор выполняли все основные сценарии из единого веб-интерфейса без прямых вызовов API и без передачи административных секретов эмулятора в браузер:

1. **Кабинеты инициатора и оператора:** адаптивная раскладка (`1440 / 768 / 390 px`, без горизонтального переполнения), чёткая шапка кабинета с ролью, управлением автообновлением (polling) и состоянием системы.
2. **Ясная модель статусов (D02, D06):** раздельная визуализация `deliveryStatus`, `executionStatus` и `incidentStatus` с текстовыми метками, семантическими `Tag` и контекстной подсказкой «Что происходит / нужное действие» («Доставлено» не выглядит как «Выполнено»; «Закрыт оператором» явно предупреждает об отсутствии подтверждённого исполнения).
3. **Единый хронологический Timeline:** в карточках задания и инцидента — объединённая хронология истории задания (`TASK_CREATED`, `EXTERNAL_ACCEPTED`, `EXECUTION_SUCCEEDED`, `EXECUTION_REJECTED`), попыток доставки (`AUTOMATIC` / `MANUAL`, HTTP-статус, код ошибки), а для оператора — аудита инцидента, ошибок протокола и сверок.
4. **Полные фильтры и пустые состояния:** добор серверных фильтров в реестре заданий (`incidentStatus`, валидация UUID для `ownerId`, кнопка «Сбросить фильтры») и очереди проблем (`search`, `executionStatus`, `deliveryStatus`, «Сбросить фильтры»), различимые пустые состояния («нет записей» vs «по фильтрам ничего не найдено»).
5. **Панель управления сбоями эмулятора (только `OPERATOR`, D08):** выбор режима отказа (`NORMAL`, `UNAVAILABLE`, `DROP_RESPONSE`, `DUPLICATE_EVENT`, `DELAYED_EVENT`, `OUT_OF_ORDER`, `REJECT_OPERATION`), `count` (`1..100`), `delayMs` (`0..3600000`), сброс в `NORMAL`, просмотр независимых счётчиков `emulator-db` (`operations`, `executions`, `events`), активного сценария и последних операций с `executionCount`.
6. **Управляемый Polling и обработка ошибок:** фоновое обновление через TanStack Query `refetchInterval` с паузой при неактивной вкладке, переключателем «Автообновление», ручным обновлением и понятными сообщениями об ошибках (`400/401/403/404/409/429/502/503`/сетевой сбой).

## 2. Критерии приёмки

1. Инициатор в своём кабинете создаёт задания (с сохранением намерения D01), фильтрует и просматривает только свои задания, видит различие «Ожидает / Доставлено / Не подтверждено / Выполнено / Отклонено» и полный timeline своей задачи. Доступ к очереди проблем, сверке и панели эмулятора скрыт в UI и закрыт сервером (`403`).
2. Оператор в своём кабинете работает с очередью проблем (все фильтры, ручной retry, закрытие с обязательной причиной без подмены исполнения, пакетная и точечная сверка), реестром всех заданий и панелью управления эмулятором.
3. Из панели эмулятора оператор задаёт режимы отказа (например `DROP_RESPONSE`, `UNAVAILABLE`, `REJECT_OPERATION`, `DELAYED_EVENT`) и видит независимые счётчики `emulator-db` и `executionCount` по операциям. При выключенном `EMULATOR_CONTROL_ENABLED=false` кабинет оператора продолжает работать, а панель показывает диагностику отключения.
4. Автообновление (polling) подхватывает изменения статуса без ручного перезапроса страницы, останавливается при выключении переключателя и не выполняет лишних запросов в фоне (`refetchIntervalInBackground: false`).
5. Карточки заданий и инцидентов показывают единый хронологический timeline, причины ошибок и контекстную подсказку следующего действия.
6. Нет горизонтального переполнения на ширинах `1440`, `768`, `390 px`; браузерные E2E (Playwright), Web unit (Vitest/MSW), API/Emulator unit и PostgreSQL integration проверки проходят.

## 3. Архитектура и контракты

### 3.1. Новые общие контракты (`packages/contracts/src/emulator-control.ts`)

- `emulatorFaultModeSchema`: `NORMAL | UNAVAILABLE | DROP_RESPONSE | DUPLICATE_EVENT | DELAYED_EVENT | OUT_OF_ORDER | REJECT_OPERATION`.
- `setEmulatorScenarioInputSchema`: `strictObject({ mode, count: int 1..100, delayMs: int 0..3600000 })`.
- `setEmulatorScenarioResponseSchema`: `strictObject({ configured: true })`.
- `emulatorControlStateSchema`:
  - `totals`: `{ operations: number, executions: number, events: number }`
  - `activeScenario`: `nullable({ id, mode, remaining, delayMs, createdAt })`
  - `recentScenarios` (до 20): `[{ id, mode, remaining, delayMs, createdAt }]`
  - `recentOperations` (до 25): `[{ operationId, title, status, scenario, executionCount, createdAt }]`
  - `recentExecutions` (до 25): `[{ executionId, operationId, executedAt }]`
  - `recentEvents` (до 25): `[{ eventId, operationId, version, status, occurredAt, deliveries: [{ id, status, attempts }] }]`

### 3.2. Серверный мост управления эмулятором (`apps/emulator` + `apps/api`)

Основное приложение не обращается к `emulator-db` напрямую (D08), а браузер не получает секреты эмулятора и не ходит напрямую на порт `3001`:

1. **`apps/emulator/src/control.ts` (service-to-service HMAC):**
   - Включается только при заданном `EMULATOR_CONTROL_SECRET` (≥ 32 печатных ASCII-символа); без него возвращает `404`.
   - `GET /api/control/state` — проверка `X-Control-Timestamp` (±300 с) и `X-Control-Signature` (`sha256=HMAC(secret, "${ts}.GET./api/control/state")`, `timingSafeEqual`). Читает `totals` и последние 20/25 записей в одной `RepeatableRead`-транзакции.
   - `POST /api/control/scenarios` — проверка `Content-Type: application/json`, запрет `Content-Encoding`, `raw-body` лимит `4096` байт, подпись `sha256=HMAC(secret, "${ts}.POST./api/control/scenarios.${rawBody}")`, валидация `setEmulatorScenarioInputSchema`, атомарная замена сценария через существующий `AdminService.setScenario` (`pg_advisory_xact_lock(57898234)`).
   - Существующие маршруты `/admin`, `/admin/api/state`, `/admin/api/scenarios` (F04) не изменяются.
2. **`apps/api/src/emulator-control/` (BFF proxy, только `OPERATOR`):**
   - Конфигурация `EMULATOR_CONTROL_ENABLED` (по умолчанию `false`), `EMULATOR_CONTROL_URL` (строгий `http(s)` URL с точным путём `/api/control`, без логина/query/hash), `EMULATOR_CONTROL_SECRET` (≥ 32 печатных ASCII).
   - `@Controller('operator/emulator')` + `@Roles('OPERATOR')`:
     - `GET /api/operator/emulator/state` (`@RequireExpectedSession()`, проверяет `X-Expected-Session`/`X-Expected-Role`).
     - `POST /api/operator/emulator/scenarios` (CSRF + Origin через глобальный `AuthGuard`, `raw-body` ≤ 4096 байт, `setEmulatorScenarioInputSchema`).
   - Исходящий HTTP-клиент: таймаут `3000 мс`, `redirect: 'manual'`, лимит ответа `128 KiB`, строгий парсинг через `emulatorControlStateSchema` / `setEmulatorScenarioResponseSchema`.
   - Коды ошибок: выключено → `503 { code: 'EMULATOR_CONTROL_DISABLED' }`; таймаут/сеть/5xx эмулятора → `503 { code: 'EXTERNAL_UNAVAILABLE' }`; некорректный ответ/4xx → `502 { code: 'EXTERNAL_BAD_RESPONSE' }`. Секреты не логируются и не возвращаются клиенту.

### 3.3. Фронтенд-архитектура FSD (`apps/web/src/`, файлы ≤ 300 строк)

- `app/main.tsx`: `ConfigProvider` (Ant Design theme tokens) → `App` (`App.useApp()`) → `QueryClientProvider` → `HomePage`.
- `shared/polling/index.ts`: константы интервалов (`LIST_POLL_MS = 5000`, `ACTIVE_CARD_POLL_MS = 3000`, `TERMINAL_CARD_POLL_MS = 10000`, `EMULATOR_POLL_MS = 5000`) и контекст `PollingProvider` / `usePolling()`.
- `entities/task/`:
  - `index.ts`: добавление управляемого `refetchInterval` в `taskListQuery`, `taskDetailQuery`, `taskHistoryQuery`, `taskAttemptsQuery`.
  - `status.ts`: семантические цвета `Tag`, подписи статусов попыток, чистая функция `describeTaskGuidance(task)` (объяснение текущего состояния и следующего действия без смешивания ACK и исполнения).
  - `timeline.ts`: чистая функция `buildTaskTimeline(...)`, объединяющая `history`, `attempts`, `auditLog`, `protocolErrors`, `reconciliations` в единую хронологию с детерминированной сортировкой по времени и стабильным tie-breaker.
- `entities/incident/` и `entities/reconciliation/`: поддержка `refetchInterval`, русские подписи кодов `protocolErrors`.
- `entities/emulator/index.ts`: query keys (`emulatorKey`), `emulatorStateQuery`, `setEmulatorScenario`, `EmulatorControlError`, русские названия/описания всех 7 режимов отказа и обработчик ошибок.
- `features/emulator-scenario/index.tsx`: форма настройки сценария эмулятора (`mode`, `count`, `delayMs`, быстрый сброс `NORMAL`), инвалидация `emulatorKey`, обработка `401` (`recheckSession`) и ошибок.
- `widgets/task-timeline/index.tsx`: отображение объединённой хронологии на `Ant Design <Timeline>` с тегами источников, деталями (HTTP-код, ошибка, оператор, причина, ID исполнения) и кнопками повтора при частичных сбоях чтения.
- `widgets/emulator-panel/index.tsx`: панель эмулятора для `OPERATOR` (счётчики D08, активный сценарий, форма настройки, компактные вкладки «Операции и исполнения» / «События» / «Сценарии», диагностика при `DISABLED`/`UNAVAILABLE`).
- `widgets/tasks/`: добавление фильтра `incidentStatus`, UUID-валидации `ownerId`, «Сбросить фильтры», семантических `Tag`, обновленной `TaskCard` с подсказкой действия и `<TaskTimeline>`.
- `widgets/operator-incidents/`: добавление фильтров `search` («Поиск по инцидентам»), `executionStatus`, `deliveryStatus`, «Сбросить фильтры», загрузка `taskHistoryQuery` в `IncidentCard` для полного `<TaskTimeline>`.
- `widgets/auth-panel/` и `pages/home/`: адаптивная ширина (`544px` до входа, `min(100%, 1160px)` после входа), шапка с переключателем «Автообновление» и «Обновить всё», сохранение всех действующих доступных меток и контрактов существующих тестов.

## 4. Сбои, конкурентность и безопасность

- **RBAC и изоляция:** `INITIATOR` не видит UI оператора и получает `403` от `/api/operator/emulator/*`; неавторизованный запрос получает `401`; мутации защищены CSRF-токеном и проверкой Origin (`AuthGuard`), чтение — `X-Expected-Session` / `X-Expected-Role`.
- **Смена аккаунта / истечение сессии:** при `401` или `409` любой query/mutation вызывает `recheckSession`, очищает `privateQueryKey` (включая `emulatorKey`) и отменяет устаревшие запросы.
- **Сбои сети и частичная деградация:** отказ эмулятора (`503`) изолирован внутри `EmulatorPanel` и не мешает работе с реестром и очередью проблем; отказ отдельной подзагрузки в карточке (`history`, `attempts`, `reconciliations`) показывает локальный `Alert` с кнопкой повтора без потери остальных данных.
- **Polling:** TanStack Query автоматически дедуплицирует запросы, ставит polling на паузу при скрытой вкладке и не сбрасывает пользовательский ввод в формах и фильтрах; при отключении переключателя таймеры останавливаются полностью.
- **Конкурентность эмулятора:** `POST /api/control/scenarios` использует существующую транзакционную блокировку `pg_advisory_xact_lock(57898234)` в `emulator-db`.

## 5. План тестов (TDD)

### Unit и Integration (Backend: Jest + Supertest + реальные PostgreSQL)

- **T01** `EmulatorControlConfig` / `EmulatorControlClient` unit: валидация env (enabled/disabled, неверный URL/путь/секрет), HMAC-подпись, таймаут → `EXTERNAL_UNAVAILABLE`, лимит `128 KiB` / невалидный JSON → `EXTERNAL_BAD_RESPONSE`, запрет редиректов.
- **T02** `EmulatorControl` integration (реальный `apps/api` + реальный `apps/emulator` + обе PostgreSQL):
  - `OPERATOR` читает `GET /api/operator/emulator/state` и настраивает сценарий через `POST /api/operator/emulator/scenarios`; проверка сохранения в `emulator-db` и `totals`/`activeScenario`/`executionCount`.
  - `INITIATOR` → `403`, без сессии → `401`, без CSRF / неверный Origin → `403`, невалидный payload (`count=0`, лишнее поле) → `400`.
  - Неподписанный / просроченный / с неверной подписью запрос прямо на `/api/control/*` эмулятора → `401`/`403`; без `EMULATOR_CONTROL_SECRET` → `404`.
  - При `EMULATOR_CONTROL_ENABLED=false` → `503 { code: 'EMULATOR_CONTROL_DISABLED' }`.

### Frontend Unit / Component (Vitest + Testing Library + MSW)

- **T03** Чистые unit-тесты `buildTaskTimeline` (порядок событий, стабильный tie-breaking, все 5 источников) и `describeTaskGuidance` (различение ACK/доставлено, выполнено, отклонено, открытый/закрытый инцидент).
- **T04** `EmulatorPanel`: рендер счётчиков D08, переключение режима и отправка сценария с CSRF, сброс в `NORMAL`, отображение `EMULATOR_CONTROL_DISABLED` / `EXTERNAL_UNAVAILABLE` + retry, скрытие для `INITIATOR`.
- **T05** Фильтры и пустые состояния: `incidentStatus` + сброс фильтров + невалидный UUID `ownerId` в `Tasks`; `search`, `executionStatus`, `deliveryStatus` + сброс в `OperatorIncidents`; раздельные тексты пустых состояний.
- **T06** Polling: управляемый `refetchInterval` обновляет статус задачи по таймеру (`vi.useFakeTimers` / управляемый интервал) и прекращает запросы при выключении «Автообновление».
- **T07** Единый Timeline в `TaskCard` и `IncidentCard`: отображение событий истории, попыток доставки, аудита инцидента, ошибок протокола и сверок в хронологическом порядке; сохранение локального retry при частичной ошибке.

### Браузерные E2E (Playwright Chromium на реальных API + Emulator + PostgreSQL)

- **T08** Сквозной сценарий F08 в Chromium: `operator1` открывает панель эмулятора, задаёт сценарий (например `REJECT_OPERATION` или `NORMAL`), видит обновление активного сценария и независимых счётчиков `emulator-db`; проверяет фильтры очереди и реестра (`incidentStatus`, сброс), единый timeline в карточке, переключатель «Автообновление» и отсутствие горизонтального переполнения на `1440 / 768 / 390 px` для обоих кабинетов.
- **T09** Все существующие E2E-сценарии (`auth`, `smoke`, `tasks`, `tasks-session`, `inbox-results`, `operator-incidents`, `reconciliation`) остаются зелёными.

## 6. Границы и стенд

- Вне рамок F08: WebSocket/SSE (используется согласованный polling), нагрузочные измерения `5000/20` (F09), финальный README/архив сдачи (F10).
- Добавить `compose.f08-acceptance.yaml` (расширение `compose.yaml` с включёнными `INBOX_*`, `WORKER_DELIVERY_*`, `RECONCILIATION_*`, `EMULATOR_CONTROL_*`) и обновить `.env.example` закомментированными переменными `EMULATOR_CONTROL_*`.
- Обновить `scripts/test-environment.mjs` для проброса `EMULATOR_CONTROL_*` в Playwright E2E-стенд.

## 7. Открытые вопросы для подтверждения

1. **Проксирование панели эмулятора через `apps/api` (`/api/operator/emulator/*` → HMAC `/api/control/*` на `apps/emulator`):** подтверждаешь такой подход (браузер не видит секрет эмулятора; при `EMULATOR_CONTROL_ENABLED=false` панель мягко показывает отключение)?
2. **Polling по умолчанию:** включён сразу после входа (`5 с` для списков и панели эмулятора, `3 с` для открытой незавершённой карточки, `10 с` для завершённой) с тумблером «Автообновление» в шапке — ок?
