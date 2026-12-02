# F06 / SI-7 — Кабинет оператора и инциденты

Статус: утверждён (02.12.2026). Jira: SI-7.

## 1. Цель

Реализовать защищённый контур оператора для работы с проблемными заданиями: очередь инцидентов, детальный аудит и историю попыток, безопасный при конкуренции ручной retry без создания новой бизнес-операции и закрытие инцидента с обязательной причиной и аудитом при строгом разделении состояний исполнения, доставки и инцидента.

## 2. Релевантные инварианты (D01–D08)

- **D02 (фактический результат):** ортогональные статусы `executionStatus` (`NOT_CONFIRMED | SUCCEEDED | REJECTED`), `deliveryStatus` (`PENDING | SENDING | RETRY_WAIT | DELIVERED | FAILED`) и `incidentStatus` (`NONE | OPEN | RESOLVED | CLOSED`). Закрытие инцидента или ручной retry не подтверждают выполнение.
- **D03/D05 (ручной retry):** сохраняется исходный `operationId`, каждая попытка получает новый `attemptId` и следующий `attemptNumber` (`trigger = MANUAL`). Повтор не порождает второго фактического эффекта в эмуляторе и не допускает параллельных запусков.
- **D06 (управление инцидентом):** закрытие требует непустой причины, фиксирует автора, время и снимки статусов в неизменяемом аудите, не переписывает `executionStatus`/`deliveryStatus`, не блокирует поздний подтверждённый результат в Inbox и не исключает сверку (F07).
- **D07 (доступ и долговечность):** серверный RBAC `OPERATOR` для всех операторских API; `INITIATOR` получает `403`. Переходы состояний, блокировки и аудит выполняются атомарно в транзакциях PostgreSQL.

## 3. Критерии приёмки

1. При остановке доставки (`deliveryStatus -> FAILED`, если `executionStatus = NOT_CONFIRMED`) или конфликте протокола Inbox (`EVENT_ID_CONFLICT` / `VERSION_CONFLICT` по известной задаче) атомарно открывается инцидент (`OPEN`) с записью в аудит.
2. Оператор видит очередь проблем с фильтрацией и пагинацией, карточку инцидента, историю попыток (авто/ручные), ошибки протокола и журнал аудита.
3. Конкурентные вызовы ручного retry (например, 20 одновременно) и гонка retry vs close / retry vs late Inbox сериализуются в БД: выполняется не более одного перехода, остальные получают `409 Conflict` без дублей попыток, аудита и смены `operationId`.
4. Закрытие инцидента требует причину (1–500 символов после нормализации), сохраняет `executionStatus = NOT_CONFIRMED` и аудит (автор, причина, время, снимки статусов).
5. Поздний подтверждённый результат (`v2 SUCCEEDED` / `v2 REJECTED`) для закрытого инцидента обновляет `executionStatus`, сохраняя `incidentStatus = CLOSED` и запись закрытия; для открытого `DELIVERY_FAILED` переводит инцидент в `RESOLVED`.
6. Все маршруты `/api/operator/*` доступны только `OPERATOR`: без сессии — `401`, `INITIATOR` — `403`, неверный CSRF/Origin — `403`, несовпадение `X-Expected-Session`/`X-Expected-Role` на GET — `409`.

## 4. Модель данных и миграция (`packages/main-db`)

Новые enum:

- `IncidentStatus`: `NONE`, `OPEN`, `RESOLVED`, `CLOSED`
- `IncidentReasonCode`: `DELIVERY_FAILED`, `PROTOCOL_CONFLICT`
- `IncidentAuditAction`: `INCIDENT_OPENED`, `MANUAL_RETRY`, `INCIDENT_CLOSED`, `INCIDENT_RESOLVED`
- `DeliveryAttemptTrigger`: `AUTOMATIC`, `MANUAL`

Изменения таблиц:

- **`tasks`:** добавить `incident_status` (`IncidentStatus`, default `NONE`), `incident_reason_code` (`IncidentReasonCode?`), `incident_opened_at` (`Timestamptz(3)?`), `incident_resolved_at` (`Timestamptz(3)?`), `incident_closed_at` (`Timestamptz(3)?`), `incident_closed_by_id` (`Uuid?`, FK -> `users.id`, `Restrict`), `incident_close_reason` (`VarChar(500)?`). Индекс `(incident_status, incident_opened_at DESC, id DESC)`.
- **`outbox`:** добавить `max_attempts` (`Int`, default `5`), `next_attempt_trigger` (`DeliveryAttemptTrigger`, default `AUTOMATIC`).
- **`delivery_attempts`:** добавить `trigger` (`DeliveryAttemptTrigger`, default `AUTOMATIC`).
- **Новая таблица `incident_audit_logs` (append-only):** `id` (UUID PK), `task_id` (FK -> `tasks.id`, `Restrict`), `action`, `actor_id` (`Uuid?`, FK -> `users.id`, `Restrict`), `reason` (`VarChar(500)?`), `delivery_status_before`, `delivery_status_after`, `execution_status_snapshot`, `incident_status_before`, `incident_status_after`, `created_at` (`Timestamptz(3)`). Индекс `(task_id, created_at, id)`.

БД-инварианты (SQL `CHECK`) и backfill в миграции:

- `tasks`: если `incident_status = 'CLOSED'`, то `incident_closed_at`, `incident_closed_by_id` и непустой `incident_close_reason` (1..500) обязательны; если `incident_status = 'OPEN'`, то `incident_opened_at` и `incident_reason_code` обязательны.
- `outbox`: `max_attempts >= 1`.
- `incident_audit_logs`: для `MANUAL_RETRY` и `INCIDENT_CLOSED` `actor_id IS NOT NULL`; для `INCIDENT_CLOSED` `reason` длиной 1..500.
- Backfill: для существующих `tasks` с `delivery_status = 'FAILED' AND execution_status = 'NOT_CONFIRMED'` выставить `incident_status = 'OPEN'`, `incident_reason_code = 'DELIVERY_FAILED'`, `incident_opened_at = updated_at` и добавить запись `INCIDENT_OPENED`; для `outbox` выставить `max_attempts = GREATEST(5, attempt_count)`.

## 5. Контракты (`packages/contracts`) и API (`apps/api`)

Изменения существующих контрактов:

- `taskSchema`: добавить `incidentStatus`.
- `taskListQuerySchema`: добавить опциональный фильтр `incidentStatus`.
- `deliveryAttemptsSchema`: добавить `trigger` (`AUTOMATIC | MANUAL`).

Новые маршруты `OperatorIncidentsController` (`@Controller('operator/incidents')`, `@Roles('OPERATOR')`):

1. `GET /api/operator/incidents` (`@RequireExpectedSession()`):
   - Query: `page` (1..100000, default 1), `pageSize` (1..100, default 20), `incidentStatus` (`OPEN | RESOLVED | CLOSED`, default `OPEN`), `reasonCode?`, `executionStatus?`, `deliveryStatus?`, `search?` (литеральная подстрока по `title`).
   - Транзакция `RepeatableRead`, сортировка `incidentOpenedAt DESC NULLS LAST, id DESC`.
   - Элемент: `taskId`, `operationId`, `ownerId`, `title`, `executionStatus`, `deliveryStatus`, `incidentStatus`, `incidentReasonCode`, `attemptCount`, `lastErrorCode`, `incidentOpenedAt`, `incidentResolvedAt`, `incidentClosedAt`, `incidentClosedById`, `incidentCloseReason`, `confirmedAt`, `createdAt`, `updatedAt`.
2. `GET /api/operator/incidents/:taskId` (`@RequireExpectedSession()`):
   - Возвращает `{ incident, auditLog, protocolErrors }` (`400` на невалидный UUID, `404` если задачи нет).
   - `incident` включает `description`, `externalExecutionId`, `externalErrorCode`, `canManualRetry`, `canCloseIncident`.
   - `auditLog`: по `createdAt ASC, id ASC`, включая `actorLogin` (если `actorId != null`).
   - `protocolErrors`: последние 50 записей по `receivedAt DESC, id DESC`.
3. `POST /api/operator/incidents/:taskId/retry` (CSRF + trusted Origin):
   - Тело: строгий JSON (`application/json`, лимит 16 KiB) `{ reason?: string }` (после NFC/LF/trim: 1..500 символов при наличии).
   - Ответ `200 OK` с актуальным `{ incident, auditLog, protocolErrors }` или `409 Conflict` с кодом причины (`EXECUTION_ALREADY_CONFIRMED`, `INCIDENT_CLOSED`, `INCIDENT_NOT_OPEN`, `DELIVERY_ALREADY_ACTIVE`, `ALREADY_DELIVERED`).
4. `POST /api/operator/incidents/:taskId/close` (CSRF + trusted Origin):
   - Тело: строгий JSON (`application/json`, лимит 16 KiB) `{ reason: string }` (обязательно, NFC/LF/trim, 1..500 символов, без NUL и непарных суррогатов).
   - Ответ `200 OK` с актуальным `{ incident, auditLog, protocolErrors }` или `409 Conflict` (`INCIDENT_ALREADY_CLOSED`, `INCIDENT_NOT_OPEN`, `DELIVERY_ALREADY_ACTIVE`).

## 6. Переходы, конкурентность, Worker и Inbox

Единый порядок блокировок во всей системе: **`outbox` -> `tasks`** (исключает взаимные блокировки между Worker, API оператора и Inbox).

- **Worker (`apps/worker/src/outbox-repository.ts`, `worker-service.ts`):**
  - `claim()` читает `max_attempts` и `next_attempt_trigger`, записывает `trigger` в `delivery_attempts`, сбрасывает `outbox.next_attempt_trigger = 'AUTOMATIC'`.
  - `fail()` и `recoverExpired()` сравнивают попытку с `outbox.max_attempts` (а не жёсткой константой `5`). При переходе в `FAILED` блокируют `tasks FOR UPDATE`: если `execution_status = 'NOT_CONFIRMED'`, выставляют `incident_status = 'OPEN'`, `incident_reason_code = 'DELIVERY_FAILED'` и пишут `INCIDENT_OPENED` (если задача ранее не была `OPEN`). Если исполнение уже подтверждено — инцидент не открывается.
- **Ручной retry (транзакция `ReadCommitted`, `outbox FOR UPDATE` -> `tasks FOR UPDATE`):**
  - Проверяет `executionStatus = NOT_CONFIRMED`, `incidentStatus = OPEN`, `outbox.status = FAILED`.
  - Атомарно переводит `outbox` в `PENDING` (`next_attempt_at = NULL`, `lease_until = NULL`, `lease_token = NULL`, `max_attempts = attempt_count + 1`, `next_attempt_trigger = 'MANUAL'`), `tasks.delivery_status = 'PENDING'` и вставляет `MANUAL_RETRY` в `incident_audit_logs`.
  - Один клик = 1 контролируемая ручная попытка (`max_attempts = attempt_count + 1`) для быстрого предсказуемого фидбэка без скрытой 60-секундной серии.
- **Закрытие инцидента (`ReadCommitted`, `outbox FOR UPDATE` -> `tasks FOR UPDATE`):**
  - Проверяет `incidentStatus = OPEN` и (для `DELIVERY_FAILED`) что `outbox.status` не в `('PENDING', 'SENDING', 'RETRY_WAIT')`.
  - Выставляет `incident_status = 'CLOSED'`, `incident_closed_at`, `incident_closed_by_id`, `incident_close_reason` и пишет `INCIDENT_CLOSED`. Не изменяет `execution_status`, `delivery_status`, `confirmed_at` и `outbox`.
- **Inbox (`apps/api/src/inbox/inbox-repository.ts`):**
  - При `APPLIED` события `v2 SUCCEEDED` / `v2 REJECTED`: всегда обновляет `execution_status` (в том числе при `incident_status = 'CLOSED'`, не трогая поля закрытия). Если `incident_status = 'OPEN'` и `incident_reason_code = 'DELIVERY_FAILED'`, переводит в `RESOLVED`, выставляет `incident_resolved_at` и пишет `INCIDENT_RESOLVED`. Конфликт `PROTOCOL_CONFLICT` автоматически не снимается.
  - В `recordProtocolError()` при `taskId != null` в транзакции (`tasks FOR UPDATE`) вставляет `inbox_protocol_errors` и открывает/эскалирует инцидент (`OPEN`, `PROTOCOL_CONFLICT`) с записью `INCIDENT_OPENED` (сохраняя прежнюю историю в `incident_audit_logs`).

## 7. Минимальный UI оператора (`apps/web`)

- `entities/incident`: TanStack Query (`incidentListQuery`, `incidentDetailQuery` с `privateQueryKey`, `X-Expected-Session`, `X-Expected-Role`, recheck на 401/409) и мутации (`retryIncident`, `closeIncident` с `X-CSRF-Token` и инвалидацией `incidentKey` + `taskKey`).
- `widgets/operator-incidents`: рендерится только при `session.user.role === 'OPERATOR'`.
  - Очередь проблем: фильтры (`incidentStatus` по умолчанию `OPEN`, `reasonCode`), пагинация, обновление, состояния загрузки/ошибки/пустого списка.
  - Карточка инцидента: раздельные статусы исполнения, доставки и инцидента; кнопка «Повторить доставку» (опциональный комментарий, защита от двойного клика, обработка `409`); форма «Закрыть инцидент» с обязательной причиной и явной пометкой «Закрытие инцидента не подтверждает выполнение»; блок аудита, попыток (`Авто`/`Ручной`) и ошибок протокола.
- `widgets/tasks/task-card.tsx`: отображение `incidentStatus` отдельно от `deliveryStatus` и `executionStatus`, плюс метка `Авто`/`Ручной` в списке попыток.

## 8. План тестов (TDD)

1. **Unit (`tests/unit/`):**
   - `OperatorIncidentsService`: маппинг всех конфликтных кодов (`409`), `404`, классификация временных ошибок БД (`503`).
   - Валидация контрактов `packages/contracts` (`closeIncidentSchema`, `manualRetrySchema`, `incidentListQuerySchema`).
   - `WorkerService`: передача `maxAttempts` из `claim`, корректная работа с `max_attempts > 5`.
2. **Integration на реальной PostgreSQL (`tests/integration/`):**
   - Автооткрытие инцидента при `FAILED` (исчерпание 5 попыток, постоянный `4xx`, просроченный lease на 5-й попытке) и при `EVENT_ID_CONFLICT`/`VERSION_CONFLICT`; отсутствие инцидента, если `executionStatus` уже подтверждён.
   - Очередь проблем: фильтры, пагинация, сортировка, `RepeatableRead`, backfill существующей `FAILED`-задачи.
   - **Конкурентность:** 20 параллельных `POST .../retry` -> ровно 1 успех (`200`), 19 `409`, 1 запись `MANUAL_RETRY`, неизменный `operationId`; гонка `retry` vs `close` -> ровно 1 победитель; гонка `retry` vs `v2 SUCCEEDED` в Inbox.
   - Сквозной сценарий с реальным Worker + Emulator: сбой -> `FAILED`/`OPEN` -> ручной retry (`attemptNumber = 6`, `trigger = MANUAL`) -> `DELIVERED` -> `v2 SUCCEEDED` -> `RESOLVED`, независимый счётчик исполнений в БД эмулятора = `1` (в том числе при `drop_response` до ручного retry!).
   - Закрытие инцидента: не меняет `executionStatus` (`NOT_CONFIRMED`) и `deliveryStatus`; пустая причина -> `400`; повторное закрытие -> `409`; ручной retry после закрытия -> `409`; **поздний `v2 SUCCEEDED`** обновляет `executionStatus = SUCCEEDED`, сохраняя `incidentStatus = CLOSED` и аудит закрытия.
   - RBAC/безопасность: `401` без сессии, `403` для `INITIATOR`, `403` без CSRF/Origin, `409` при неверных `X-Expected-Session`/`X-Expected-Role`, лимит тела и некорректный `Content-Type`.
3. **Web unit (`apps/web`, Vitest + MSW):** скрытие панели для `INITIATOR`, очередь проблем, валидация причины закрытия, обработка `409`, отображение раздельных статусов и аудита.
4. **Playwright E2E (`tests/e2e/operator-incidents.spec.ts`):** сбой доставки через эмулятор -> вход оператором -> просмотр очереди и попыток -> ручной retry до `SUCCEEDED`/`RESOLVED` и отдельный кейс закрытия инцидента с проверкой `Не подтверждено` + позднего результата.

## 9. Границы и пункты на согласование

- **Вне F06:** сверка через внешний API эмулятора (F07), polling/панель сбоев/финальный UX-дизайн (F08), нагрузка 5000/20 (F09).
- **Утверждённые решения:**
  1. Бюджет ручного retry: `max_attempts = attempt_count + 1` (1 контролируемая попытка на клик).
  2. Четыре состояния инцидента (`NONE | OPEN | RESOLVED | CLOSED`): `RESOLVED` выставляется автоматически при подтверждении `v2` для `DELIVERY_FAILED`, `CLOSED` — только явное закрытие оператором; `PROTOCOL_CONFLICT` автоматически не снимается.
  3. Закрытый инцидент (`CLOSED`) блокирует ручной retry (`409 INCIDENT_CLOSED`), но принимает поздние подтверждённые события Inbox и доступен для сверки F07.

## 10. Итоги реализации и приёмки

- **PR:** [#10](https://github.com/MaximMurysov/system-integration/pull/10), commit `3832c89392d7b07d3249154232964996dc90fac4`, merge в `main`: `19ccb34096761b1c0ae6eea428e0555c4333e8d8`.
- **Проверки:** `db:generate`, `lint`, `typecheck`, `build`, Jest unit (`14/14`), Web Vitest (`8/8`, `31/31`), PostgreSQL integration (`38/38`, `193/193`), Playwright Chromium E2E (`17/17`), GitHub Actions CI `foundation` (`pass`, `5m11s`).
- **Независимое ревью (`8d3b8d44-ca54-45d4-8abd-329f9c419a81`):** Round 1 `CHANGES REQUESTED` (2 P1, 4 P2, 3 P3) → Round 2 `APPROVED`.
- **Приёмка и Jira:** подтверждена пользователем 02.12.2026; `SI-7` переведена в `Готово`.
