# F07 / SI-8 — Сверка состояний систем (Reconciliation)

Статус: завершена (02.12.2026), PR #12 (`1225f7f3b04927b4b026fb93508cd0fcfd54ea32`). Jira: SI-8.

## 1. Цель

Реализовать защищённый механизм сверки состояний между основным приложением (`apps/api`) и независимым эмулятором внешней системы (`apps/emulator`) по HTTP API: чтение фактического внешнего статуса по `operationId`, обнаружение и классификация расхождений, идемпотентное восстановление подтверждённого результата без повторного бизнес-исполнения и неизменяемый аудит каждой сверки.

## 2. Релевантные инварианты (D01–D08)

- **D02 (фактический результат):** `ACCEPTED` во внешней системе продвигает только факт приёма (`lastEventVersion = 1`, `EXTERNAL_ACCEPTED`), но сохраняет `executionStatus = NOT_CONFIRMED`. Переход в `SUCCEEDED` / `REJECTED` допускается исключительно по подтверждённому терминальному состоянию (`v2`).
- **D03 (отсутствие повторного эффекта):** запрос сверки строго read-only (`GET /api/operations/:operationId`), не создаёт операций, не запускает повторное исполнение в эмуляторе и останавливает лишние ретраи `Outbox`, когда приём внешней системой подтверждён.
- **D04 (порядок и дедупликация):** сверка и `Inbox` используют единые идентификаторы `eventId`, версии (`v1`, `v2`) и канонический `payloadHash` (`normalizeExternalEvent` + `canonicalEventHash`). Запоздавший webhook после сверки распознаётся как `200 duplicate`, а не как ложный конфликт. Противоречие внешнего ответа уже подтверждённому состоянию или `payloadHash` не перетирает данные, фиксируется как `CONFLICT` и открывает инцидент `PROTOCOL_CONFLICT`.
- **D06 (закрытый инцидент не блокирует сверку):** сверка доступна при любом `incidentStatus` (`NONE | OPEN | RESOLVED | CLOSED`). При `incidentStatus = CLOSED` восстановление `SUCCEEDED`/`REJECTED` сохраняет `incidentStatus = CLOSED`, автора, время и причину закрытия; при `OPEN` с `DELIVERY_FAILED` терминальный результат переводит инцидент в `RESOLVED`.
- **D07/D08 (изоляция БД, транзакции и RBAC):** `apps/api` не обращается к `emulator-db` напрямую и не держит транзакцию PostgreSQL во время внешнего HTTP-вызова. Все операторские маршруты сверки защищены серверным RBAC (`OPERATOR`), CSRF/Origin на мутациях и `X-Expected-Session`/`X-Expected-Role` на чтении.

## 3. Критерии приёмки

1. Эмулятор предоставляет аутентифицированный read-only endpoint `GET /api/operations/:operationId`, возвращающий согласованный снимок операции из `emulator-db` без побочных эффектов (`executionCount` не изменяется).
2. При потерянном результате (например, `DROP_RESPONSE` и/или недошедший callback эмулятора при `deliveryStatus` в `DELIVERED | FAILED | RETRY_WAIT`) сверка обнаруживает расхождение и атомарно восстанавливает `SUCCEEDED`/`REJECTED`, `inbox_events`, `task_history` и `deliveryStatus = DELIVERED` без повторной отправки операции.
3. Повторный запуск сверки (включая 20 конкурентных запросов) и приход запоздавшего webhook после сверки идемпотентны: дублей в `task_history`, ложных `VERSION_CONFLICT` и второго исполнения в эмуляторе нет.
4. Сверка работает для задач с `incidentStatus = NONE` (потеря callback после `DELIVERED`), `OPEN` (`DELIVERY_FAILED` -> `RESOLVED`) и `CLOSED` (статус `CLOSED` и атрибуты закрытия сохраняются).
5. Несовпадение `payloadHash`, исчезновение ранее принятой операции (`EXTERNAL_MISSING`) или конфликт терминального результата/события не перетирают локальное состояние, записываются в журнал сверки с `outcome = CONFLICT` и открывают/эскалируют инцидент `OPEN` (`PROTOCOL_CONFLICT`).
6. Каждая сверка сохраняет неизменяемую запись аудита (автор `OPERATOR`, время, внешнее состояние, исход, код расхождения, снимки статусов до/после). Доступ `INITIATOR` отклонён (`403`), без сессии — `401`.

## 4. Модель данных и миграция (`packages/main-db`)

Новые enum в `packages/main-db/prisma/schema.prisma`:

- `ReconciliationExternalState`: `NOT_FOUND`, `ACCEPTED`, `SUCCEEDED`, `REJECTED`
- `ReconciliationOutcome`: `RESTORED_TERMINAL`, `SYNCED_ACCEPTED`, `SYNCED_DELIVERY`, `NO_CHANGE`, `CONFLICT`
- `ReconciliationDiscrepancyCode`: `LOST_TERMINAL_RESULT`, `LOST_ACCEPTANCE`, `LOST_DELIVERY_ACK`, `PAYLOAD_MISMATCH`, `EXTERNAL_MISSING`, `EXTERNAL_STATE_REGRESSED`, `TERMINAL_RESULT_CONFLICT`, `EVENT_CONFLICT`

Новая append-only таблица `reconciliation_runs`:

- Поля: `id` (`Uuid` PK), `task_id` (`Uuid` FK -> `tasks.id`, `Restrict`), `operation_id` (`Uuid`), `actor_id` (`Uuid` FK -> `users.id`, `Restrict`), `external_state` (`ReconciliationExternalState`), `outcome` (`ReconciliationOutcome`), `discrepancy_code` (`ReconciliationDiscrepancyCode?`), `execution_status_before` / `execution_status_after` (`ExecutionStatus`), `delivery_status_before` / `delivery_status_after` (`DeliveryStatus`), `incident_status_before` / `incident_status_after` (`IncidentStatus`), `external_execution_id` (`Uuid?`), `external_error_code` (`VarChar(64)?`), `reason` (`VarChar(500)?`), `created_at` (`Timestamptz(3)`).
- Индексы: `(task_id, created_at DESC, id DESC)`, `(created_at DESC, id DESC)`.
- SQL `CHECK`-ограничения в миграции:
  - `reconciliation_runs_discrepancy_check`: `(outcome::text = 'NO_CHANGE') = (discrepancy_code IS NULL)`
  - `reconciliation_runs_reason_check`: `reason IS NULL OR char_length(reason) BETWEEN 1 AND 500`

Схема `packages/emulator-db` миграций не требует: все необходимые данные уже хранятся в `external_operations`, `execution_records` и `external_events`.

## 5. Контракты (`packages/contracts`), API эмулятора и основного сервиса

### 5.1. Межсервисный контракт `GET /api/operations/:operationId` (`apps/emulator`)

- Конфигурация эмулятора: `EMULATOR_RECONCILIATION_SECRET` (печатный ASCII `>= 32` символов; при отсутствии маршрут отключён и возвращает `404`, сохраняя обратную совместимость F00–F06; при невалидном формате — ошибка старта).
- Аутентификация `API -> Emulator`: заголовки `X-Reconciliation-Timestamp` (Unix сек, окно `±300` с) и `X-Reconciliation-Signature` (`sha256=<hex>` от `${timestamp}.GET./api/operations/${operationId.toLowerCase()}` по `HMAC-SHA256`, сравнение через `timingSafeEqual`). Неверная/просроченная подпись -> `401`; невалидный UUID после проверки подписи -> `400`.
- Чтение в транзакции `RepeatableRead`, ответ `200 OK` (`Cache-Control: no-store`), валидируемый `externalOperationStateSchema`:
  - `{ operationId, state: 'NOT_FOUND' }` — операция отсутствует в `external_operations` (отличие от HTTP `404` исключает путаницу между отсутствием операции и ошибкой маршрутизации).
  - `{ operationId, state: 'ACCEPTED', payloadHash, acceptedEvent }` — статус `ACCEPTED`/`PROCESSING`, `v1 ACCEPTED`.
  - `{ operationId, state: 'SUCCEEDED', payloadHash, acceptedEvent, terminalEvent }` — статус `SUCCEEDED`, `v1` + `v2 SUCCEEDED` (`executionId` сверен с `execution_records`).
  - `{ operationId, state: 'REJECTED', payloadHash, acceptedEvent, terminalEvent }` — статус `REJECTED`, `v1` + `v2 REJECTED`.

### 5.2. Операторские маршруты сверки (`apps/api/src/reconciliation`, `@Roles('OPERATOR')`)

Конфигурация API: `RECONCILIATION_ENABLED` (`true|false`, по умолчанию `false`), `RECONCILIATION_URL` (строгий `http(s)` URL с `pathname === '/api/operations'`), `RECONCILIATION_SECRET` (ASCII `>= 32`). При `RECONCILIATION_ENABLED !== 'true'` мутации возвращают `503 { code: 'RECONCILIATION_DISABLED' }`.

1. `POST /api/operator/tasks/:taskId/reconcile` (CSRF + trusted `Origin`, `@HttpCode(200)`):
   - Тело (лимит 16 KiB, строгий JSON): `{ reason?: string }` (1..500 символов после NFC/LF/trim или `{}`).
   - Ответ `200 OK`: `{ record: ReconciliationRecord, detail: IncidentDetail }` (в `IncidentDetail` добавляется поле `reconciliations: ReconciliationRecord[]`, последние 50 записей).
   - Ошибки: `400` (UUID/body), `401`/`403` (auth/RBAC/CSRF), `404` (задача не найдена), `502 { code: 'EXTERNAL_BAD_RESPONSE' }` (4xx/невалидный контракт эмулятора), `503 { code: 'EXTERNAL_UNAVAILABLE' | 'RECONCILIATION_DISABLED' }` (таймаут 3 с / сеть / 5xx / временная ошибка БД).
2. `GET /api/operator/tasks/:taskId/reconciliations` (`@RequireExpectedSession()`):
   - Возвращает последние 50 записей `ReconciliationRecord` по задаче (`createdAt DESC, id DESC`); `404`, если задачи нет.
3. `POST /api/operator/reconciliation/run` (роль `OPERATOR`, CSRF и доверенный `Origin`).
   - Тело `{ "scanId": "59d870cf-776a-4631-81c1-3d5e8eb4887a", "limit": 20 }`. Клиент создаёт UUID один раз на запуск. `limit` задаёт размер страницы от 1 до 50 и по умолчанию равен 20.
   - Ответ `202 Accepted` содержит сохранённое состояние сверки. Один оператор может иметь одну активную сверку. Повтор с тем же `scanId` и тем же эффективным `limit` возвращает её текущее состояние, в том числе после завершения. Новый идентификатор при активной сверке или повтор с другим размером страницы возвращает `409`.
4. `GET /api/operator/reconciliation/:scanId` читает состояние сверки владельца. Неизвестный или чужой идентификатор возвращает `404`. `GET /api/operator/reconciliation/latest` возвращает `{ scan }`, где `scan` равен `null`, если у оператора ещё не было сверок. Для обоих запросов нужна ожидаемая сессия.
   - Состояния `QUEUED`, `RUNNING` и `COMPLETED`. Прогресс включает `id`, `checkedCount`, `restoredCount`, `syncedCount`, `unchangedCount`, `conflictCount`, `failedCount` и до 20 элементов `errors` с `taskId` и `errorCode`. Счётчики и ошибки читаются из одного снимка.
   - Закрытие вкладки не прерывает сверку. После открытия интерфейс запрашивает `/latest`, а при потере ответа на запуск клиент может повторить `POST` с исходным `scanId`.

Сверка сохраняет верхнюю границу при запуске и продвигается страницами по ключу `(created_at, id)`. Результат задания и курсор записываются атомарно. Сервер выбирает доступные сверки по времени доступности. После сегмента незавершённая сверка возвращается в очередь, а просроченную аренду можно получить снова. Внешние запросы и операции PostgreSQL используют общий бюджет сегмента 3500 мс. При исчерпании бюджета транзакция текущего задания откатывается, если запись ещё не завершена. Продолжение использует последний сохранённый курсор. При таймауте PostgreSQL сервер сохраняет время попытки и откладывает повтор. Лимит составляет пять попыток с задержками около 2, 4, 8 и 16 секунд. После последней попытки ошибка `DB_TIMEOUT` и новый курсор сохраняются атомарно. В итоговом статусе оператор видит время каждой попытки проблемного задания.

## 6. Трёхфазное выполнение, матрица переходов и конкурентность

1. **Фаза 1 (вне транзакции):** чтение `(id, operationId)` задачи из `main-db` (`404` при отсутствии).
2. **Фаза 2 (вне транзакции):** подписанный `GET` в эмулятор с таймаутом `3000` мс (`redirect: 'manual'`, лимит ответа `16 KiB`, `externalOperationStateSchema`).
3. **Фаза 3 (короткая транзакция `ReadCommitted`, глобальный порядок блокировок `outbox FOR UPDATE` -> `tasks FOR UPDATE`):**
   - **Проверка целостности и конфликтов (`CONFLICT`):**
     - `external.state != 'NOT_FOUND'` и `external.payloadHash !== task.payload_hash` -> `PAYLOAD_MISMATCH`.
     - `external.state = 'NOT_FOUND'` при `lastEventVersion >= 1`, `deliveryStatus = 'DELIVERED'` или `executionStatus != 'NOT_CONFIRMED'` -> `EXTERNAL_MISSING`.
     - `external.state = 'ACCEPTED'` при `executionStatus != 'NOT_CONFIRMED'` -> `EXTERNAL_STATE_REGRESSED`.
     - `external.state` терминальный, но противоречит уже подтверждённому `executionStatus` / `externalExecutionId` / `externalErrorCode` -> `TERMINAL_RESULT_CONFLICT`.
     - В `inbox_events` уже есть `v1`/`v2` для задачи с иным `eventId` или `payloadHash` -> `EVENT_CONFLICT`.
     - При любом `CONFLICT`: локальный результат не перетирается; задача переводится/эскалируется в `incident_status = 'OPEN'`, `incident_reason_code = 'PROTOCOL_CONFLICT'` (с записью `INCIDENT_OPENED`, если ранее не `OPEN + PROTOCOL_CONFLICT`) и сохраняется строка `reconciliation_runs` (`outcome = 'CONFLICT'`).
   - **Восстановление и синхронизация без конфликта:**
     - `NOT_FOUND` при `NOT_CONFIRMED`, `v0`, `deliveryStatus != 'DELIVERED'` -> без изменений (`NO_CHANGE`).
     - Если внешний статус `ACCEPTED | SUCCEEDED | REJECTED` и `outbox.status IN ('PENDING', 'RETRY_WAIT', 'FAILED')`, `outbox` переводится в `DELIVERED` (`delivered_at = COALESCE(delivered_at, clock_timestamp())`, `next_attempt_at = NULL`, `last_error_code = NULL`), `tasks.delivery_status = 'DELIVERED'`. При `outbox.status = 'SENDING'` активный lease Worker не прерывается, чтобы попытка `IN_PROGRESS` завершилась штатно.
     - Отсутствующие `v1` (`EXTERNAL_ACCEPTED`) и `v2` (`EXECUTION_SUCCEEDED` / `EXECUTION_REJECTED`) вставляются в `inbox_events` (`outcome = 'APPLIED'`) и `task_history`.
     - При переходе `NOT_CONFIRMED -> SUCCEEDED | REJECTED`: обновляются `execution_status`, `last_event_version = 2`, `confirmed_at`, `external_execution_id`/`external_error_code` (`outcome = 'RESTORED_TERMINAL'`, `LOST_TERMINAL_RESULT`). Если `incident_status = 'OPEN'` и `incident_reason_code = 'DELIVERY_FAILED'`, инцидент переходит в `RESOLVED` с записью `INCIDENT_RESOLVED` (`actor_id = NULL`); если `CLOSED` — остаётся `CLOSED`.
     - Если продвинут только `v1` (`0 -> 1`) -> `SYNCED_ACCEPTED` (`LOST_ACCEPTANCE`); если обновлён только `deliveryStatus -> DELIVERED` -> `SYNCED_DELIVERY` (`LOST_DELIVERY_ACK`); иначе -> `NO_CHANGE`.

Порядок блокировок `outbox -> tasks` совпадает с Worker и F06, а `InboxRepository` блокирует только `tasks`, поэтому дедлоки при гонках `reconcile` vs `Inbox` / `Worker` / `manualRetry` / `closeIncident` исключены.

## 7. Минимальный UI оператора (`apps/web`)

- `entities/reconciliation`: типы, метки исходов/расхождений, `taskReconciliationsQuery`, мутации `reconcileTask` и `runBatchReconciliation` с `X-CSRF-Token` и инвалидацией `incidentKey` + `taskKey` + `reconciliationKey`.
- `features/reconcile-task`: компактный блок для `OPERATOR` (кнопка «Сверить с внешней системой», опциональный комментарий, защита от двойного клика, отображение результата сверки и списка записей журнала сверки), встраиваемый в `IncidentCard` и (только для `OPERATOR`) в `TaskCard`.
- `widgets/operator-incidents`: кнопка пакетной сверки «Сверить неподтверждённые» с кратким отчётом по итогам запуска.

## 8. План тестов (TDD)

1. **Unit (`tests/unit/`):**
   - Подпись/верификация `X-Reconciliation-Signature` и окна `±300` с, валидация `readReconciliationConfig` и схем `packages/contracts`.
   - `ReconciliationService` и `ReconciliationClient`: маппинг таймаутов/`5xx` -> `503`, невалидного ответа/`4xx` -> `502`, `RECONCILIATION_DISABLED` -> `503`.
2. **Integration на реальных PostgreSQL (`tests/integration/`):**
   - Эмулятор `GET /api/operations/:operationId`: `404` при выключенном секрете, `401` без/с неверной подписью или старым timestamp, `400` на невалидный UUID, `200` для `NOT_FOUND`, `ACCEPTED`, `SUCCEEDED`, `REJECTED`; отсутствие роста `execution_records`.
   - Сквозное восстановление потерянного результата (`SUCCEEDED` и `REJECTED`) при `DELIVERED` с потерянным webhook (`incidentStatus = NONE`), при `DROP_RESPONSE` + `FAILED` (`OPEN -> RESOLVED`) и при `RETRY_WAIT`/`PENDING` (остановка ретраев Worker без второго HTTP-вызова и с `executionCount = 1` в БД эмулятора).
   - **D06:** сверка закрытого инцидента (`CLOSED`) восстанавливает `SUCCEEDED`, сохраняя `incidentStatus = CLOSED` и атрибуты закрытия.
   - **D04 и конкурентность:** приход запоздавшего webhook после сверки возвращает `200 duplicate`; 20 параллельных `POST .../reconcile` дают 1 `RESTORED_TERMINAL` и 19 `NO_CHANGE` без ошибок и дублей истории; гонка `reconcile` vs `manualRetry` и `reconcile` vs `SENDING` lease у Worker.
   - **Конфликты:** `PAYLOAD_MISMATCH`, `EXTERNAL_MISSING` (после `DELIVERED`/`SUCCEEDED`), `TERMINAL_RESULT_CONFLICT`, `EVENT_CONFLICT` -> сохраняют подтверждённые данные, пишут `CONFLICT` и открывают `OPEN` (`PROTOCOL_CONFLICT`).
   - **Пакетная сверка и RBAC:** `POST /api/operator/reconciliation/run` по смешанному набору задач; `401` без сессии, `403` для `INITIATOR`, `403` без CSRF/Origin, `GET /api/operator/reconciliation/latest` возвращает `409` при неверных `X-Expected-Session`/`X-Expected-Role`.
3. **Web unit (`apps/web`, Vitest + MSW):** запуск сверки в `IncidentCard`/`TaskCard` и пакетной сверки для `OPERATOR`, скрытие для `INITIATOR`, отображение исходов (`RESTORED_TERMINAL`, `NO_CHANGE`, `CONFLICT`) и ошибок `502`/`503`.
4. **Playwright E2E (`tests/e2e/reconciliation.spec.ts`):** реальные `api` + `emulator` + две тестовые PostgreSQL: создание задания -> исполнение в эмуляторе без доставки callback -> сверка оператором в Chromium -> переход в «Выполнено», запись в журнале сверки и проверка сверки для закрытого инцидента.

## 9. Границы и решения

- **Вне F07:** автоматический фоновый cron-планировщик сверки (достаточно ручного по задаче и пакетного запуска оператором в рамках MVP), полноформатный редизайн кабинетов/таймлайна и polling (F08), нагрузочное тестирование `5000/20` (F09).
- **Принятые архитектурные решения:**
  1. Отсутствие операции в эмуляторе кодируется как `200 { state: 'NOT_FOUND' }`, чтобы сетевые/конфигурационные `404` никогда не трактовались как бизнес-факт отсутствия операции.
  2. Сверка переиспользует канонические `acceptedEvent`/`terminalEvent` эмулятора в `inbox_events`, обеспечивая полную совместимость с запоздавшими событиями `Inbox`.
  3. Дополнительно подготовить `compose.f07-acceptance.yaml` для воспроизводимой ручной приёмки полного контура (`web + api + worker + emulator`).
