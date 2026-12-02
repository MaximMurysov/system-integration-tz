# F05 / SI-6 — Приём результатов (Inbox)

Статус: реализация, независимое ревью-02 (`APPROVED`), финальные автоматические проверки и ручная приёмка (`M01–M08` на стенде `system-integration-f05-acceptance`) пройдены (02.12.2026). База `main`: `0f372bc41237567a31173bb614fa3d094436f2eb`, ветка `feat/SI-6-F05-inbox`. Jira: SI-6.

## 1. Цель и контекст

Реализовать в основном приложении (`apps/api` и `packages/main-db`) защищённый идемпотентный приём асинхронных событий внешней системы (`Inbox`), атомарное обновление состояния бизнес-исполнения задания с монотонной проверкой версий и отображение подтверждённого результата в существующем веб-интерфейсе (`apps/web`).

После завершения F05 замыкается сквозной асинхронный контур `Web → API → Outbox/Worker → Emulator → API Inbox → Web`:

```mermaid
sequenceDiagram
    participant W as Worker (apps/worker)
    participant E as Emulator (apps/emulator)
    participant A as API Inbox (apps/api)
    participant DB as Main PostgreSQL

    W->>E: POST /api/operations (operationId, attemptId, payload)
    E-->>W: 202/200 ACK (deliveryStatus = DELIVERED, executionStatus = NOT_CONFIRMED)
    E->>A: POST /api/inbox/events (v1 ACCEPTED + HMAC-SHA256)
    A->>DB: Tx: lock Task, insert InboxEvent(v1), lastEventVersion=1, TaskHistory(EXTERNAL_ACCEPTED)
    A-->>E: 200 { status: "applied" }
    E->>A: POST /api/inbox/events (v2 SUCCEEDED/REJECTED + HMAC-SHA256)
    A->>DB: Tx: lock Task, insert InboxEvent(v2), executionStatus=SUCCEEDED/REJECTED, lastEventVersion=2, TaskHistory
    A-->>E: 200 { status: "applied" }
```

## 2. Применимые бизнес-инварианты (D02–D05, D07, D08)

- **D02 — фактический результат отдельно от доставки.** Ни HTTP ACK при отправке (`deliveryStatus = DELIVERED`), ни событие версии 1 (`ACCEPTED`) не переводят задание в состояние «Выполнено». `executionStatus` становится `SUCCEEDED` исключительно при получении подтверждённого события версии 2 `SUCCEEDED` с `result.executionId`, либо `REJECTED` при событии версии 2 `REJECTED` с `result.code`. Поле `deliveryStatus` остаётся в зоне ответственности `Outbox`/`Worker` и не смешивается с `executionStatus`.
- **D03/D04 — дедупликация по `eventId` и монотонные версии.** Повторная доставка того же `eventId` с идентичным каноническим содержимым идемпотентна (`200 OK`, без повторного изменения `Task` и `TaskHistory`). Устаревшее событие с версией `version <= task.lastEventVersion` (например, задержанный `v1 ACCEPTED` после уже применённого `v2 SUCCEEDED` в режиме `OUT_OF_ORDER`) сохраняется в `inbox_events` со статусом обработки `STALE`, возвращает `200 OK` для прекращения повторов и **не откатывает** `Task` или `lastEventVersion`.
- **D04 — результат раньше подтверждения приёма и наблюдаемость конфликтов.** `Inbox` принимает валидные события независимо от текущего `Task.deliveryStatus` (`PENDING`, `SENDING`, `RETRY_WAIT`, `DELIVERED`, `FAILED`), в том числе когда callback пришёл раньше HTTP ACK у `Worker` (сценарий `DROP_RESPONSE` или медленный ответ). Конфликт идентификаторов или версий (`eventId` с иным содержимым либо новый `eventId` для уже зафиксированной пары `(operationId, version)`) не перетирает данные молча: фиксируется запись в таблице протокольных ошибок `inbox_protocol_errors`, пишется структурированный лог без секретов и возвращается `409 Conflict`.
- **D05 — классификация ошибок для отправителя.** Невалидные, неаутентифицированные, неизвестные по `operationId` и конфликтные сообщения получают детерминированные ответы `4xx` (`400`/`401`/`404`/`409`/`413`/`415`), которые `EventDispatcher` эмулятора трактует как постоянные и не повторяет бесконечно. Временные отказы основной БД возвращают `503 Service Unavailable`, сохраняя автоматический retry со стороны эмулятора.
- **D07 — атомарность и RBAC.** Запись в `inbox_events`, условное продвижение `tasks` и добавление записи в `task_history` выполняются в одной транзакции PostgreSQL под строчной блокировкой `FOR UPDATE`. Чтение обновлённых статусов и истории в пользовательском API сохраняет серверный RBAC и фильтрацию владения из F01/F02 (`404` на чужой и отсутствующий ресурс).
- **D08 — реальный межсервисный HTTP.** Обмен идёт только по HTTP между `apps/emulator` и `apps/api`; основное приложение не обращается к БД эмулятора.

## 3. Критерии приёмки

1. **AC-01 (Подлинность и защита маршрута):** `POST /api/inbox/events` выключен по умолчанию (`404`, когда `INBOX_ENABLED !== 'true'`), закрыт на внешнем Nginx-прокси `web` (`404` для `/api/inbox/`) и при включении принимает только запросы с валидной константно-временной подписью `HMAC-SHA256` по сырым байтам тела и свежим `X-Event-Timestamp`.
2. **AC-02 (Строгая валидация):** Повреждённый JSON, неверный `Content-Type`/`Content-Encoding`, превышение лимита тела (`16 KiB`), лишние поля и несоответствие версии/статуса/результата схеме `externalEventSchema` отклоняются с `400`/`413`/`415` без записи в бизнес-таблицы.
3. **AC-03 (Разделение ACK и выполнения — D02):** Событие `v1 ACCEPTED` продвигает `lastEventVersion` до `1` и добавляет `EXTERNAL_ACCEPTED` в историю, но оставляет `executionStatus = NOT_CONFIRMED`. Только `v2 SUCCEEDED` переводит `executionStatus` в `SUCCEEDED` (с сохранением `executionId`), а `v2 REJECTED` — в `REJECTED` (с сохранением кода отказа).
4. **AC-04 (Идемпотентность при дублях и гонках):** 20 конкурентных доставок одного и того же события возвращают `200 OK`, создают ровно одну запись `inbox_events` и ровно одну запись `task_history`, без дублирования переходов.
5. **AC-05 (Монотонность при перестановке и задержке — D04):** Если `v2 SUCCEEDED` или `v2 REJECTED` обработан раньше `v1 ACCEPTED` (включая конкурентный приход `v1` и `v2`), итоговое состояние остаётся на версии `2` (`SUCCEEDED`/`REJECTED`), а запоздавший `v1` фиксируется как `STALE` и не откатывает состояние.
6. **AC-06 (Результат до HTTP ACK Worker — D04):** Приход `v2 SUCCEEDED` пока `Task.deliveryStatus` находится в `PENDING`, `SENDING`, `RETRY_WAIT` или `FAILED` корректно подтверждает `executionStatus = SUCCEEDED`, а последующее завершение попытки `Worker` обновляет только `deliveryStatus`, не затирая `executionStatus`.
7. **AC-07 (Наблюдаемые конфликты протокола — D04/D05):** Повтор `eventId` с изменённым содержимым, второй `eventId` для уже занятой пары `(operationId, version)` и событие для несуществующего `operationId` не изменяют `Task`, сохраняют диагностическую запись в `inbox_protocol_errors` и возвращают `409` / `404` (прекращая повторы в эмуляторе).
8. **AC-08 (Отображение в UI):** Реестр, фильтр `executionStatus` и карточка задания в `apps/web` отображают `Не подтверждено`, `Выполнено` и `Отклонено внешней системой`, а история карточки показывает события внешнего контура без поломки существующих проверок F00–F04.

## 4. Архитектура, HTTP-контракт и аутентификация сервиса

### 4.1 Маршрут приёма `POST /api/inbox/events`

Модуль `apps/api/src/inbox/` (`InboxController → InboxService → InboxRepository`), помеченный `@Public()` для обхода браузерных `AuthGuard`/`CsrfGuard`, но защищённый собственной сервисной аутентификацией:

- **Конфигурация `apps/api`:**
  - `INBOX_ENABLED`: `'true'` включает приёмник; любое иное значение или отсутствие переменной оставляет маршрут закрытым (`404 Not Found` до чтения тела).
  - `INBOX_WEBHOOK_SECRET`: обязателен при `INBOX_ENABLED=true`, минимум 32 печатных ASCII-символа без крайних пробелов; при нарушении `createApi` завершается с ошибкой на старте (`fail-fast`).
- **Конфигурация `apps/emulator` (`EventDispatcher`):**
  - Добавляется опциональная переменная `EMULATOR_EVENT_SECRET`.
  - Если `EMULATOR_EVENT_SECRET` задан (минимум 32 символа, иначе `fail-fast` на старте), `EventDispatcher` при каждой попытке HTTP-отправки формирует свежий `timestamp = Math.floor(Date.now() / 1000)` и заголовки `X-Event-Timestamp` + `X-Event-Signature`. Свежий расчёт на каждой попытке гарантирует прохождение окна времени как для отложенных событий (`DELAYED_EVENT` до 1 часа), так и для повторных доставок после простоя API.
  - Если `EMULATOR_EVENT_SECRET` не задан, `EventDispatcher` работает идентично F04 — все существующие изолированные тесты F04 сохраняют совместимость без правок.
- **Изоляция на уровне reverse proxy (`apps/web/nginx.conf`):**
  - Добавляется `location ^~ /api/inbox/` с ответом `404` (`{"status":404,"title":"Not Found"}`), чтобы внешний браузерный контур не проксировал запросы во внутренний межсервисный endpoint. Эмулятор в Docker-сети обращается напрямую к `http://api:3000/api/inbox/events`.

### 4.2 Порядок проверки входящего запроса

1. Если `INBOX_ENABLED !== 'true'` → `404 Not Found`.
2. Проверка заголовков подписи **до чтения потока тела**:
   - `X-Event-Timestamp`: строка из цифр `/^(?:0|[1-9]\d{0,11})$/`, отклонение от серверного времени `Math.abs(nowSec - ts) <= 300` секунд (окно 5 минут).
   - `X-Event-Signature`: формат `/^sha256=([0-9a-f]{64})$/`.
   - При отсутствии, неверном формате или выходе за окно времени → `request.resume()` и `401 Unauthorized`.
3. Проверка заголовков представления:
   - `Content-Type`: `application/json` (опционально `; charset=utf-8`), `Content-Encoding` отсутствует или `identity`; иначе → `request.resume()` и `415 Unsupported Media Type`.
4. Ограниченное чтение сырых байтов через `raw-body` с лимитом `16384` байт (`16 KiB`):
   - Превышение размера → `413 Payload Too Large`.
   - Обрыв соединения клиентом до чтения конца тела → `400 Bad Request` без необработанных исключений.
5. Константно-временная проверка `HMAC-SHA256`:
   - `expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBytes).digest()`.
   - Сравнение с `Buffer.from(signatureHex, 'hex')` через `timingSafeEqual`; при несовпадении → `401 Unauthorized` (до `JSON.parse` и обращения к БД).
6. Строгий разбор `TextDecoder('utf-8', { fatal: true })` → `JSON.parse` → `externalEventSchema.safeParse(body)`:
   - Ошибка UTF-8, JSON или схемы → `400 Bad Request`.

### 4.3 Коды ответов и поведение ретраев эмулятора

| Ситуация                                                         | HTTP-код              | Тело ответа              | Реакция `EventDispatcher` эмулятора                                    |
| ---------------------------------------------------------------- | --------------------- | ------------------------ | ---------------------------------------------------------------------- |
| Новое событие применено к `Task`                                 | `200`                 | `{"status":"applied"}`   | `DELIVERED` (повторы прекращены)                                       |
| Точный повтор ранее принятого `eventId`                          | `200`                 | `{"status":"duplicate"}` | `DELIVERED` (повторы прекращены)                                       |
| Устаревшая версия (`version <= lastEventVersion`)                | `200`                 | `{"status":"stale"}`     | `DELIVERED` (повторы прекращены, отката нет)                           |
| Нет/неверна подпись или истёк `X-Event-Timestamp`                | `401`                 | Problem JSON             | Постоянная ошибка `FAILED` (без бесконечного цикла)                    |
| Неверный JSON / схема / кодировка / размер                       | `400` / `413` / `415` | Problem JSON             | Постоянная ошибка `FAILED`                                             |
| Inbox выключен или `operationId` не найден                       | `404`                 | Problem JSON             | Постоянная ошибка `FAILED` + запись `UNKNOWN_OPERATION` (если включён) |
| Конфликт содержимого `eventId` или пары `(operationId, version)` | `409`                 | Problem JSON             | Постоянная ошибка `FAILED` + запись в `inbox_protocol_errors`          |
| Временная недоступность / таймаут PostgreSQL                     | `503`                 | Problem JSON             | Временная ошибка `RETRY_WAIT` с backoff и jitter                       |

## 5. Модель данных и миграция `packages/main-db`

Создаётся новая версионируемая миграция Prisma (существующие миграции F00–F03 не редактируются):

1. **Перечисления:**
   - `ExecutionStatus`: расширяется до `NOT_CONFIRMED | SUCCEEDED | REJECTED`.
   - `TaskEventType`: расширяется до `TASK_CREATED | EXTERNAL_ACCEPTED | EXECUTION_SUCCEEDED | EXECUTION_REJECTED`.
   - `ExternalEventStatus`: `ACCEPTED | SUCCEEDED | REJECTED`.
   - `InboxOutcome`: `APPLIED | STALE`.
   - `InboxConflictReason`: `EVENT_ID_CONFLICT | VERSION_CONFLICT | UNKNOWN_OPERATION`.
2. **Таблица `tasks`:**
   - Добавляются поля `last_event_version INTEGER NOT NULL DEFAULT 0`, `external_execution_id UUID NULL`, `external_error_code VARCHAR(64) NULL`, `confirmed_at TIMESTAMPTZ(3) NULL`.
   - SQL `CHECK`-ограничение в миграции связывает `execution_status`, `last_event_version` и атрибуты результата:
     - `NOT_CONFIRMED`: `last_event_version IN (0, 1) AND external_execution_id IS NULL AND external_error_code IS NULL AND confirmed_at IS NULL`;
     - `SUCCEEDED`: `last_event_version = 2 AND external_execution_id IS NOT NULL AND external_error_code IS NULL AND confirmed_at IS NOT NULL`;
     - `REJECTED`: `last_event_version = 2 AND external_execution_id IS NULL AND external_error_code IS NOT NULL AND confirmed_at IS NOT NULL`.
   - Все существующие записи F02/F03 автоматически получают `last_event_version = 0` и `NULL` для полей внешнего результата без потери данных.
3. **Таблица `inbox_events`:**
   - `event_id UUID PRIMARY KEY`, `task_id UUID NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT`, `operation_id UUID NOT NULL`, `version INTEGER NOT NULL`, `status ExternalEventStatus NOT NULL`, `payload_hash CHAR(64) NOT NULL`, `payload JSONB NOT NULL`, `outcome InboxOutcome NOT NULL`, `occurred_at TIMESTAMPTZ(3) NOT NULL`, `received_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()`.
   - Ограничения БД: `UNIQUE (operation_id, version)`, индекс `(task_id, version)` и `CHECK ((version = 1 AND status = 'ACCEPTED') OR (version = 2 AND status IN ('SUCCEEDED', 'REJECTED')))`.
4. **Таблица `inbox_protocol_errors`:**
   - `id UUID PRIMARY KEY`, `task_id UUID NULL REFERENCES tasks(id) ON DELETE RESTRICT`, `event_id UUID NOT NULL`, `operation_id UUID NOT NULL`, `version INTEGER NOT NULL`, `reason_code InboxConflictReason NOT NULL`, `payload_hash CHAR(64) NOT NULL`, `received_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp()`.
   - Индексы `(operation_id, received_at DESC)` и `(task_id, received_at DESC)` для последующего аудита и операторской консоли (F06/F07).
5. **Таблица `task_history`:**
   - `author_id` становится `UUID NULL` (для внешних системных событий пользователь-автор отсутствует).
   - Добавляются `external_event_id UUID NULL UNIQUE REFERENCES inbox_events(event_id) ON DELETE RESTRICT`, `event_version INTEGER NULL`, `occurred_at TIMESTAMPTZ(3) NULL`, `execution_id UUID NULL`, `error_code VARCHAR(64) NULL`.
   - SQL `CHECK` гарантирует, что для `TASK_CREATED` заполнен `author_id` и пусты внешние поля, а для внешних событий `author_id IS NULL`, заполнены `external_event_id`, `event_version`, `occurred_at` и строго одно профильное поле результата (`execution_id` для `EXECUTION_SUCCEEDED`, `error_code` для `EXECUTION_REJECTED`).

## 6. Канонический хеш, транзакция и конкурентность

- **Канонизация события перед хешированием:** `eventId`, `operationId` и `result.executionId` приводятся к нижнему регистру (согласованно с каноническим форматом `uuid` в PostgreSQL), `occurredAt` нормализуется к UTC ISO-мгновению `new Date(occurredAt).toISOString()`. От стабильного JSON-объекта вычисляется `SHA-256` (`payload_hash`).
- **Алгоритм `InboxRepository.ingest` (`READ COMMITTED`):**
  1. Быстрая проверка `SELECT event_id, task_id, payload_hash FROM inbox_events WHERE event_id = $1::uuid`:
     - если запись уже зафиксирована и `payload_hash` совпадает → `{ kind: 'duplicate' }`;
     - если `payload_hash` отличается → возврат дескриптора конфликта `EVENT_ID_CONFLICT` без модификации `tasks`/`inbox_events`.
  2. В транзакции: захват строки задания `SELECT id, execution_status, last_event_version FROM tasks WHERE operation_id = $1::uuid FOR UPDATE`.
     - Если задание не найдено → выход из транзакции и запись `UNKNOWN_OPERATION` в `inbox_protocol_errors` + `404`.
     - Блокировка `FOR UPDATE` на строке `tasks` строго сериализует все конкурирующие события для одной `operationId` и исключает взаимоблокировки (всегда захватывается сначала строка `tasks`, затем `inbox_events`).
  3. Вычисление `outcome = event.version > task.last_event_version ? 'APPLIED' : 'STALE'` и попытка `INSERT INTO inbox_events (...) VALUES (...) ON CONFLICT DO NOTHING RETURNING event_id`.
  4. Если `INSERT` вернул `0` строк (конфликт по `event_id` или по `(operation_id, version)`):
     - отдельный `SELECT` по `event_id` в `READ COMMITTED` видит зафиксированного победителя: при совпадении `payload_hash` → `{ kind: 'duplicate' }`, при расхождении → `{ kind: 'conflict', reason: 'EVENT_ID_CONFLICT' }`;
     - если `event_id` отсутствует в `inbox_events`, значит пара `(operation_id, version)` уже занята другим `event_id` → `{ kind: 'conflict', reason: 'VERSION_CONFLICT' }`.
  5. Если `INSERT` вернул `1` строку и `outcome === 'APPLIED'`:
     - для `v1 ACCEPTED`: `UPDATE tasks SET last_event_version = 1, updated_at = clock_timestamp() WHERE id = $1::uuid AND last_event_version = 0` + вставка `EXTERNAL_ACCEPTED` в `task_history`;
     - для `v2 SUCCEEDED`: `UPDATE tasks SET execution_status = 'SUCCEEDED', last_event_version = 2, external_execution_id = $2::uuid, confirmed_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1::uuid AND last_event_version < 2` + вставка `EXECUTION_SUCCEEDED` в `task_history`;
     - для `v2 REJECTED`: `UPDATE tasks SET execution_status = 'REJECTED', last_event_version = 2, external_error_code = $2, confirmed_at = clock_timestamp(), updated_at = clock_timestamp() WHERE id = $1::uuid AND last_event_version < 2` + вставка `EXECUTION_REJECTED` в `task_history`.
     - Если `UPDATE tasks` затронул `0` строк (защитная проверка инварианта) — выбрасывается ошибка и вся транзакция откатывается.
  6. При результате `conflict` сервис вне откатившейся/завершённой проверки записывает строку в `inbox_protocol_errors`, пишет структурированный `warn`-лог и выбрасывает `ConflictException` (`409`).

## 7. Контракты `packages/contracts` и обновления `apps/web`

- **`packages/contracts`:**
  - `executionStatusSchema = z.enum(['NOT_CONFIRMED', 'SUCCEEDED', 'REJECTED'])`.
  - `inboxAckSchema = z.strictObject({ status: z.enum(['applied', 'duplicate', 'stale']) })`.
  - `taskHistorySchema`: расширяется в `z.discriminatedUnion('eventType', [...])`, где ветка `TASK_CREATED` сохраняет **точно прежнюю структуру** `{ id, taskId, eventType: 'TASK_CREATED', authorId, createdAt }`, а новые ветки описывают `EXTERNAL_ACCEPTED`, `EXECUTION_SUCCEEDED` (с `executionId`) и `EXECUTION_REJECTED` (с `errorCode`) и общими полями `externalEventId`, `version`, `occurredAt`, `createdAt`. Публичная схема `taskSchema` сохраняет существующий набор полей с расширенным `executionStatus`, не ломая фикстуры F02–F04.
- **`apps/web` (компактное обновление в рамках существующих виджетов, без полномасштабного UI этапа F08):**
  - Выделение карточки задания из `apps/web/src/widgets/tasks/index.tsx` в приватный модуль слайса `apps/web/src/widgets/tasks/task-card.tsx` (чтобы оба файла оставались существенно меньше лимита 300 строк при сохранении публичного API `widgets/tasks`).
  - Словарь статусов исполнения: `NOT_CONFIRMED → 'Не подтверждено'`, `SUCCEEDED → 'Выполнено'`, `REJECTED → 'Отклонено внешней системой'`.
  - Обновление отображения статуса исполнения в списке `Tasks`, карточке `TaskCard` (`Исполнение: <статус>`) и выпадающем фильтре `executionStatus`.
  - Отрисовка новых элементов `TaskHistory` в карточке (`Принято внешней системой`, `Выполнено · ID исполнения: …`, `Отклонено внешней системой · Код: …`).
  - Кнопка `Обновить доставку` сохраняет своё имя (для обратной совместимости существующих тестов) и дополнительно вызывает `void history.refetch()`.

## 8. Пошаговый план реализации

1. **Контракты и миграция БД** — файлы: `packages/contracts/src/index.ts`, `packages/main-db/prisma/schema.prisma`, `packages/main-db/prisma/migrations/<timestamp>_f05_inbox/migration.sql` — проверка: `pnpm run db:generate`, применение миграции на чистой тестовой PostgreSQL и проверка сохранения существующих данных F02/F03.
2. **Аутентификация и модуль Inbox в API + подпись в Emulator + защита Nginx** — файлы: `apps/api/src/inbox/inbox-config.ts`, `inbox-signature.ts`, `inbox-body.ts`, `inbox-repository.ts`, `inbox-service.ts`, `inbox-controller.ts`, `inbox-module.ts`, `apps/api/src/app.ts`, `apps/api/src/tasks/tasks-repository.ts`, `apps/emulator/src/event-dispatcher.ts`, `apps/emulator/src/app.ts`, `apps/web/nginx.conf` — проверка: unit-тесты подписи/валидации (TDD Red → Green) и интеграционные тесты Inbox на реальной PostgreSQL.
3. **Обновление отображения и фильтров во frontend** — файлы: `apps/web/src/widgets/tasks/index.tsx`, `apps/web/src/widgets/tasks/task-card.tsx` — проверка: Vitest + Testing Library с MSW на состояния `NOT_CONFIRMED`, `SUCCEEDED`, `REJECTED` и историю событий.
4. **Сквозные интеграционные и браузерные проверки + стенд приёмки** — файлы: `tests/integration/inbox-*.test.ts`, `tests/e2e/inbox-results.spec.ts` (или расширение E2E), `compose.f05-acceptance.yaml`, `.env.example`, `docs/architecture.md`, `docs/product-rules.md`, `docs/requirements.md`, `docs/assumptions.md`, `docs/features/F05-inbox-results.md` — проверка: адресные прогоны, независимое read-only ревью субагентом `inherit`, затем финальные `pnpm run test:all` и `pnpm run test:compose`.

## 9. Матрица обязательных проверок (TDD)

- **T01 — Выключенный Inbox и защита Nginx:** `POST /api/inbox/events` возвращает `404` при `INBOX_ENABLED !== 'true'`; запрос через Nginx `web` к `/api/inbox/events` получает `404`.
- **T02 — Аутентификация HMAC и окно повтора:** отсутствие заголовков, неверный секрет, изменённый байт сырого JSON при прежней подписи и `X-Event-Timestamp` старше/новее 300 с возвращают `401` до записи в БД; `fail-fast` при коротком секрете (`< 32`).
- **T03 — Повреждённые и невалидные сообщения:** неверный `Content-Type`/`Content-Encoding` (`415`), тело `> 16 KiB` (`413`), оборванный поток, битый UTF-8/JSON, лишние поля и неверные пары `(version, status, result)` (`400`).
- **T04 — Разделение `ACCEPTED` и выполнения (D02):** `v1 ACCEPTED` записывает `inbox_events` и `EXTERNAL_ACCEPTED`, обновляет `lastEventVersion = 1`, но оставляет `executionStatus = NOT_CONFIRMED`.
- **T05 — Подтверждение успешного выполнения:** `v2 SUCCEEDED` переводит `executionStatus` в `SUCCEEDED`, сохраняет `externalExecutionId`, `confirmedAt` и запись `EXECUTION_SUCCEEDED` в `task_history`.
- **T06 — Подтверждение отказа внешней системы:** `v2 REJECTED` переводит `executionStatus` в `REJECTED`, сохраняет `externalErrorCode = 'REJECTED_BY_SCENARIO'` и запись `EXECUTION_REJECTED` без создания признака успешного исполнения.
- **T07 — Точные дубли и 20 конкурентных запросов:** 20 одновременных доставок одного `eventId` (включая регистровые варианты UUID) все возвращают `200`, создают ровно одну строку `inbox_events` и одну запись истории (`applied` у победителя, `duplicate` у остальных).
- **T08 — Перестановка `OUT_OF_ORDER` и конкурентные `v1`/`v2`:** при приходе `v2` раньше `v1` (последовательно и конкурентно) состояние остаётся `SUCCEEDED`/`REJECTED` с `lastEventVersion = 2`; запоздавший `v1` получает `200 {"status":"stale"}` и не откатывает `Task`.
- **T09 — Результат раньше HTTP ACK Worker:** приход `v2 SUCCEEDED`, пока `Outbox`/`Task` в `PENDING`, `SENDING`, `RETRY_WAIT` или `FAILED`, устанавливает `executionStatus = SUCCEEDED`; последующий `acknowledge`/`fail` у `Worker` меняет только `deliveryStatus`.
- **T10 — Конфликт `eventId` с разным содержимым:** повтор того же `eventId` с изменённым полем возвращает `409`, не меняет `Task`/`inbox_events` и создаёт запись `EVENT_ID_CONFLICT` в `inbox_protocol_errors`.
- **T11 — Конфликт версий `(operationId, version)`:** новый `eventId` для уже обработанной версии (например, `v2 REJECTED` после `v2 SUCCEEDED`) возвращает `409`, сохраняет исходный результат и пишет `VERSION_CONFLICT` в `inbox_protocol_errors`.
- **T12 — Неизвестный `operationId`:** валидно подписанное событие для несуществующей операции возвращает `404` и фиксирует `UNKNOWN_OPERATION` в `inbox_protocol_errors`.
- **T13 — Атомарность и временный сбой PostgreSQL:** при ошибке внутри транзакции или `statement_timeout` откатываются все три таблицы (`inbox_events`, `tasks`, `task_history`), API возвращает `503`, а повтор после восстановления БД успешно применяет событие.
- **T14 — Миграция существующих данных:** применение миграции поверх заполненных таблиц F02/F03 сохраняет задания, историю `TASK_CREATED` и попытки доставки.
- **T15 — RBAC и фильтрация реестра:** `GET /api/tasks?executionStatus=SUCCEEDED|REJECTED|NOT_CONFIRMED`, карточка и история соблюдают изоляцию владельца (`404` чужому инициатору, полный обзор оператору) и проверку `X-Expected-Session`/`X-Expected-Role`.
- **T16 — Реальный сквозной контур `Worker → Emulator → API Inbox`:** на двух изолированных PostgreSQL сценарии `NORMAL`, `DROP_RESPONSE`, `DUPLICATE_EVENT`, `DELAYED_EVENT`, `OUT_OF_ORDER`, `REJECT_OPERATION` и временная ошибка `503` на приёмнике сходятся к верному `executionStatus` и `executionCount` без бесконечных ретраев на `4xx`.
- **T17 — Frontend unit (Vitest/MSW):** отображение трёх статусов исполнения в списке и карточке, фильтрация по `executionStatus`, рендер всех типов событий истории и обновление по кнопке `Обновить доставку`.
- **T18 — Браузерный E2E (Playwright):** создание задания инициатором в Chromium, реальная доставка через Worker и Emulator с возвратом подписанных событий в API, переход в `Выполнено` и сценарий `REJECT_OPERATION` → `Отклонено внешней системой`, проверка вёрстки на 1440 и 390 px.

## 10. Сценарии ручной приёмки (стенд `compose.f05-acceptance.yaml`)

1. **M01 — Штатное выполнение (`NORMAL`):** создать задание под `initiator1`, обновить карточку → `Доставка: Доставлено`, `Исполнение: Выполнено`, в истории видны `Задание создано`, `Принято внешней системой` и `Выполнено` с `executionId`, совпадающим с панелью эмулятора (`executionCount: 1`).
2. **M02 — ACK не подтверждает выполнение (`DELAYED_EVENT`, 15 000 мс):** создать задание; сразу после отправки убедиться, что доставка `Доставлено`, но исполнение остаётся `Не подтверждено` до истечения задержки; после прихода события v2 статус меняется на `Выполнено`.
3. **M03 — Дубликат результата (`DUPLICATE_EVENT`):** создать задание; в панели эмулятора видны две доставки одного `eventId` со статусом `200`, а в карточке задания — ровно одна запись `Выполнено`.
4. **M04 — Нарушение порядка (`OUT_OF_ORDER`):** создать задание; эмулятор доставляет `v2 SUCCEEDED` раньше `v1 ACCEPTED`, статус задания становится и остаётся `Выполнено` без отката на `Не подтверждено`.
5. **M05 — Отказ внешней системы (`REJECT_OPERATION`):** создать задание; карточка показывает `Отклонено внешней системой` и код `REJECTED_BY_SCENARIO`, в панели эмулятора `executionCount: 0`.
6. **M06 — Потеря ответа при отправке (`DROP_RESPONSE`):** создать задание; несмотря на сбой первой попытки Worker, результат из эмулятора и повторная доставка сходятся к `Доставлено` и `Выполнено` при `executionCount: 1`.
7. **M07 — Фильтрация и изоляция ролей:** проверить фильтр `Исполнение` (`Выполнено`, `Отклонено внешней системой`, `Не подтверждено`) под `initiator1`, отсутствие доступа у `initiator2` и чтение всех записей под `operator1`.
8. **M08 — Отклонение неподписанного вызова:** отправить `POST` без валидной подписи на локальный порт API `/api/inbox/events` → получить `401`, убедиться в неизменности состояния заданий.

## 11. Границы этапа и вопросы на согласование

### Не входит в F05 (остаётся в следующих этапах)

- Операторская очередь проблемных заданий, ручной retry доставки и закрытие инцидентов с причиной — **F06 / SI-7**.
- Активная сверка состояния по внешнему HTTP API эмулятора и восстановление потерянных событий, когда все попытки callback исчерпаны — **F07 / SI-8**.
- Полноценное разделение операторского/инициаторского кабинетов, расширенная карточка и автоматический polling во frontend — **F08 / SI-9**.

### Решения на подтверждение пользователем

1. **Схема аутентификации callback (`HMAC-SHA256` по `${timestamp}.${rawBody}` с окном `±300` с и опциональным `EMULATOR_EVENT_SECRET` в `apps/emulator`):** подтверждаете такой контракт между эмулятором и API?
2. **Набор значений `ExecutionStatus` (`NOT_CONFIRMED | SUCCEEDED | REJECTED`):** подтверждаете, что `v1 ACCEPTED` фиксируется в `lastEventVersion = 1` и истории `EXTERNAL_ACCEPTED`, оставляя `executionStatus = NOT_CONFIRMED` строго по D02?
3. **Запись артефактов и Jira после утверждения:** после вашего согласования сохранить этот техдизайн в `docs/features/F05-inbox-results.md` (в новой ветке `feat/SI-6-F05-inbox`) и перевести задачу `SI-6` в статус «В работе» с привязкой плана?

## 12. Фактические проверки и независимое ревью

- **Независимое ревью раунд 1** (`SI-6-F05-review-01-47906640`, read-only субагент `inherit`, `Gemini 4 Neon Medium`): `CHANGES REQUESTED` — `R01` (P1, регистронезависимая блокировка `/api/inbox/` в `nginx.conf` + smoke-проверка), `R02`–`R04` (P2, явный assert `STALE`, реальный тест `401` retry-stop, кейс `REJECTED` в Playwright E2E), `R05`–`R06` (P3, проверка формата `X-Event-Signature` до чтения тела, доп. тесты и документация). Все `R01–R06` согласованы пользователем и исправлены.
- **Независимое ревью раунд 2** (`SI-6-F05-review-02-adaf318a`, read-only субагент `inherit`, `Gemini 4 Neon Medium`): **`APPROVED`**, замечаний P0–P3 нет.
- **Финальные автоматические проверки (Node v24.11.1 / pnpm 11.9.0, в Docker — Node 24.22.3):**
  - `pnpm run db:generate`, `pnpm run lint`, `pnpm run typecheck`, `pnpm run build` — passed (0).
  - Jest unit: `13/13` наборов, `72/72` тестов passed; node fixtures: passed.
  - Vitest web: `7/7` наборов, `28/28` тестов passed (`--maxWorkers=2`; при 7 параллельных jsdom-воркерах на Windows `delivery-status.test.tsx` ловил 1000ms CPU-таймаут рендера, ограничение параллельности без правки конфига устранило таймаут).
  - PostgreSQL integration (`node scripts/test-environment.mjs all`): `34/34` наборов, `180/180` тестов passed (включая `inbox-security`, `inbox-idempotency`, `inbox-end-to-end`).
  - Playwright E2E (Chromium): `15/15` тестов passed (`42.9s`), включая `inbox-results.spec.ts` (`ACCEPTED`, `SUCCEEDED`, `REJECTED`, 1440px/390px).
  - `pnpm run test:compose`: passed (0), включая проверку `404` на `/api/inbox/events` и `/api/INBOX/events` через Nginx `web`.
