# F09 / SI-10 — Интеграционные, E2E и нагрузочные проверки

Статус: Завершена и принята пользователем (03.12.2026; PR #15, merge SHA `e7f59a59dded5bda4fee5097d1be8c9eef6ee8f0`, CI `47036869491` PASS, review `APPROVED` `d6054c33-5a62-414b-a8fe-133386a3c0ee`).  
Jira: SI-10  
Связанные правила: `D01–D08`, `docs/rules/d01-d08-architecture.md` §4, `PLANS.md` §6–7.

## 1. Цель

Закрыть сквозную матрицу проверок `D01–D08` на реальных изолированных PostgreSQL (`main-test-db`, `emulator-test-db`), добавить недостающие кросс-сервисные тесты рестартов и полный браузерный E2E с работающим `Worker`, а также реализовать воспроизводимый нагрузочный прогон на **5000 записях** и **20 одновременных виртуальных пользователях (`k6`)** с документированием фактических метрик (`p50/p95/p99`, RPS, ошибки) и честных выводов в `docs/performance.md`.

## 2. Аудит текущего покрытия и закрываемые пробелы

Существующая база тестов (F00–F08): 16 Jest unit, 41 integration на PostgreSQL, 12 Web Vitest, 19 Playwright E2E, `compose-smoke`. Уже покрыты: конкурентное создание 20x, конфликт payload 409, разные ключи, ACK != execution, дубли/stale/out-of-order, конфликты протокола, backoff/retry, 20x конкурентный manual retry, retry vs close, закрытие инцидента без исполнения + поздний результат, 20x конкурентная и batch сверка, RBAC/ownership/CSRF/Origin, независимая БД эмулятора.

Выявленные пробелы для закрытия в F09:

1. **Кросс-сервисные рестарты и «результат до ACK» (`tests/integration/f09-resilience.test.ts`):** сейчас рестарт `Worker` проверен на HTTP-фикстуре, рестарт `Emulator` — изолированно, а гонка «результат v2 до HTTP ACK» — на уровне Inbox без живого цикла `Worker + Emulator`.
2. **Полный сквозной браузерный E2E с живым `Worker` (`tests/e2e-fullstack/full-stack-exchange.spec.ts`):** в `scripts/test-environment.mjs` функция `runPlaywright()` запускает только `api + emulator + web` без `apps/worker` (чтобы не создавать гонки в тестах F02/F06/F07/F08, проверяющих начальный `PENDING`).
3. **Трассируемая матрица `D01–D08` (`docs/test-matrix.md`) и замер coverage бизнес-сервисов `apps/api/src`** (проектный ориентир ≥ 80% по `d01-d08-architecture.md` §4).
4. **Seed 5000 записей и нагрузка 20 VU (`k6`):** воспроизводимый изолированный стенд, скрипт сидирования, скрипт `k6`, пост-проверка инвариантов БД и отчёт `docs/performance.md`.

## 3. Критерии приёмки

- Все 17 обязательных сценариев `d01-d08-architecture.md` §4 и свойства `D01–D08` сведены в `docs/test-matrix.md` со ссылками на реальные тесты и фактическими результатами прогона.
- Новые кросс-сервисные integration-тесты (`f09-resilience.test.ts`) и full-stack Playwright E2E (`tests/e2e-fullstack/`) стабильно проходят на реальных изолированных PostgreSQL и включены в `pnpm run test:all` и CI.
- Измерено и зафиксировано покрытие unit-тестами бизнес-сервисов `apps/api/src` (цель ≥ 80%; при дефиците — закрывается целевыми тестами без ослабления порогов).
- Команда `pnpm run test:load` воспроизводимо поднимает изолированный Docker Compose стенд, сидирует ровно 5000 записей в `main-db` (+ выборку в `emulator-db`), выполняет `k6` на 20 VU, проверяет пост-инварианты БД (`execution_records <= 1`, отсутствие дублей по `Idempotency-Key`) и гарантированно очищает контейнеры и тома.
- В `docs/performance.md` задокументированы: железо/ОС/версии, профиль и длительность, seed, `p50/p95/p99` по операциям, RPS, доля ошибок, пост-инварианты и честные выводы/ограничения.

## 4. Архитектурные решения и контракты

### 4.1. Кросс-сервисные тесты устойчивости (`tests/integration/f09-resilience.test.ts`)

Все сценарии работают на реальных `main-test-db` и `emulator-test-db` через реальный HTTP-обмен (`API ↔ Worker ↔ Emulator`):

- **T01 (Worker `SIGKILL` mid-flight + `DROP_RESPONSE`):** отдельный child-процесс `apps/worker/dist/main.js` захватывает задачу, отправляет в реальный `Emulator` (`DROP_RESPONSE`), убивается (`SIGKILL`) при активном lease. Второй экземпляр `worker` после истечения lease (короткий тестовый интервал или перевод `lease_until` в прошлое в БД) восстанавливает доставку с тем же `operationId` и новым `attemptId`. Итог: `executionStatus = SUCCEEDED`, `deliveryStatus = DELIVERED`, в `emulator-db` ровно **1** `execution_records`.
- **T02 (Рестарт `API` при доставке событий из `Emulator`):** задача принята, `Emulator` исполняет операцию в момент, когда `API` остановлен (`app.close()`); `Emulator` получает сетевую ошибку и планирует retry доставки события; `API` стартует повторно на том же порту и той же БД → `Emulator` доставляет `v1/v2` → `SUCCEEDED`, `execution_records = 1`.
- **T03 (Рестарт `Emulator` в процессе обработки):** `Emulator` принимает операцию с `DELAY_RESULT` (или до доставки `v2`), останавливается и запускается снова на той же `emulator-db` → состояние сохраняется, событие доставляется в `API Inbox` → `SUCCEEDED`, `execution_records = 1`.
- **T04 (Результат `v2` до HTTP ACK в связке `Worker + Emulator + Inbox`):** `Emulator` в режиме `DROP_RESPONSE` исполняет операцию и доставляет `v2 SUCCEEDED` в `API Inbox`, пока первая попытка `Worker` не завершилась ACK (задержка/обрыв ответа). Затем `Worker` завершает повтор и получает HTTP 202 ACK. Итог: `executionStatus = SUCCEEDED` не откатывается, `deliveryStatus = DELIVERED`, `execution_records = 1`.

### 4.2. Полный сквозной Playwright E2E (`tests/e2e-fullstack/`)

- Существующие 19 Playwright-спеков в `tests/e2e/` остаются детерминированными без фонового `Worker`.
- В `playwright.config.ts` (через флаг/env `SI_E2E_SUITE=fullstack`) и `scripts/test-environment.mjs` добавляется второй проход `runPlaywrightFullStack(signal)` на той же изолированной тестовой PostgreSQL: одновременно запускаются `api + worker + emulator + web` с включёнными `INBOX_ENABLED=true`, `WORKER_DELIVERY_ENABLED=true`, `EMULATOR_EVENT_URL`, `RECONCILIATION_ENABLED=true`, `EMULATOR_CONTROL_ENABLED=true`.
- Сценарии `tests/e2e-fullstack/full-stack-exchange.spec.ts`:
  - **E01 (Happy path через весь стек):** инициатор создаёт задание в UI → `Worker → Emulator → Inbox` → UI через автообновление отображает `Выполнено` и полный timeline (`TASK_CREATED`, `EXTERNAL_ACCEPTED`, `EXECUTION_SUCCEEDED`); оператор в панели D08 видит рост `Исполнения (emulator-db)` на `+1`.
  - **E02 (`REJECT_OPERATION` через панель D08):** оператор применяет `REJECT_OPERATION` в UI → инициатор создаёт задание → UI показывает `Отклонено`, счётчик исполнений в `emulator-db` не меняется (`+0`).
  - **E03 (`DROP_RESPONSE` через панель D08):** оператор применяет `DROP_RESPONSE` → инициатор создаёт задание → `Worker` повторяет доставку после обрыва ответа → UI показывает `Выполнено`, при этом независимый счётчик исполнений в `emulator-db` вырос ровно на `+1` (доказательство D03/D08 через реальный браузер).

### 4.3. Изолированный стенд нагрузки, seed 5000 и `k6` (20 VU)

- **Изоляция:** `scripts/load-test.mjs` (`pnpm run test:load`) поднимает отдельный Compose-проект `system-integration-load-<hex>` (`compose.yaml` + `compose.load.yaml`) со случайными паролями, эфемерными портами/томами и гарантированным `down --volumes --rmi local` в `finally`. Dev/prod базы и тома не затрагиваются.
- **Конфигурация пула БД (обратно совместимая):** в `packages/main-db/src/index.ts` и `packages/emulator-db/src/index.ts` добавить опциональную переменную `MAIN_DB_POOL_MAX` / `EMULATOR_DB_POOL_MAX` (валидация целого `1..50`, **по умолчанию `4`** — текущее поведение не меняется). Это позволит честно измерить baseline (`max=4`) и, при выявлении очереди пула под 20 VU, сравнительный прогон с `max=16` без изменения схемы Prisma и HTTP-контрактов.
- **Seed 5000 записей (`scripts/load-seed.mjs`):**
  - Требует явный `SI_LOAD_MODE=true` и проверку имени БД (`si_main`) в изолированном контейнере/проекте; иначе падает до записи.
  - Создаёт 20 нагрузочных аккаунтов (`load-init-01..16` с ролью `INITIATOR`, `load-op-01..04` с ролью `OPERATOR`) и батчами вставляет ровно **5000 заданий** (+ согласованные `task_history`, `outbox`, `inbox_events`, `incident_audit_logs`):
    - 3500 (`70%`) `SUCCEEDED` / `DELIVERED` / `NONE`;
    - 500 (`10%`) `REJECTED` / `DELIVERED` / `NONE`;
    - 500 (`10%`) `NOT_CONFIRMED` / `FAILED` / `OPEN` (`DELIVERY_FAILED`);
    - 250 (`5%`) `NOT_CONFIRMED` / `FAILED` / `CLOSED`;
    - 250 (`5%`) `SUCCEEDED` / `DELIVERED` / `RESOLVED`.
  - Предзагруженные 5000 записей имеют терминальные статусы `outbox` (`DELIVERED`/`FAILED`), чтобы `Worker` не разгребал искусственный backlog старых записей, а доставлял живой поток новых заданий, создаваемых 20 VU (ограничение явно фиксируется в `docs/performance.md`). В `emulator-db` сидируется контрольная выборка (100 записей) для реалистичного объёма.
- **Скрипт `tests/load/k6-load.js`:**
  - Запускается через закреплённый Docker-образ `grafana/k6:0.56.0` (или локальный `k6`, если доступен) в сети `edge` изолированного Compose-проекта против `http://web:8080` (полный продовый путь через nginx с `Origin`, cookies и `X-CSRF-Token`).
  - **Аутентификация в `setup()`:** последовательный логин 20 пользователей (`load-init-01..16`, `load-op-01..04`) с паузой 200 мс. Не ослабляет `LoginThrottle` (`capacity = 20`, `maxConcurrent = 2`) и исключает ложные `429`.
  - **Профиль (по умолчанию: 15s ramp-up → 90s steady 20 VU → 15s ramp-down; настраивается `LOAD_STEADY_DURATION`):**
    - 16 VU `INITIATOR`: 55% `GET /api/tasks` (пагинация 1..5, фильтры, `search`), 25% `GET /api/tasks/:id` + `/history` + `/attempts`, 15% `POST /api/tasks` (новый UUID `Idempotency-Key`), 5% идемпотентный повтор `POST /api/tasks` (ожидание `200`).
    - 4 VU `OPERATOR`: 50% `GET /api/tasks` (все 5000+ записей, фильтры, `search`), 35% `GET /api/operator/incidents` + `:id`, 15% `GET /api/operator/emulator/status`.
  - **Метрики и пост-проверки:** `p50/p95/p99` (общий и по группам эндпоинтов), RPS, `http_req_failed`, распределение кодов ответа. После завершения `k6` скрипт `scripts/load-test.mjs` проверяет в БД: `tasks_count == 5000 + unique_created`, отсутствие дублей `operation_id`, `COUNT(execution_records) <= 1` на каждую операцию (и `== 1` для всех подтверждённых `SUCCEEDED`).

## 5. Безопасность, риски и ограничения

- **Защита данных и dev-БД:** нагрузочный seed и тесты работают только с эфемерными Compose-контейнерами и случайными паролями; `.env` и локальные dev-тома не используются и не очищаются.
- **Без ослабления защиты:** `LoginThrottle`, CSRF, Origin, `X-Expected-Session`/`X-Expected-Role`, `HMAC-SHA256` на Inbox/Reconciliation и блокировка `/api/inbox/*` в nginx остаются активными в нагрузочном прогоне.
- **Известные архитектурные ограничения (проверяются замером и честно фиксируются в `docs/performance.md`):**
  - `WorkerService` работает в одном цикле `pollMs = 1000` (1 операция на цикл), что ограничивает throughput асинхронной доставки.
  - Поиск `search` использует `ILIKE '%...%'` без `pg_trgm`, выполняя seq/filter scan по 5000 строкам.
  - `packages/main-db` по умолчанию имеет `max: 4` соединения в пуле (`RepeatableRead` в `list()` держит соединение на 2 запроса).
  - Локальный Docker на Windows/WSL2 даёт накладные расходы виртуализации; результаты валидны для указанного стенда, а не как SLA продакшена.

## 6. План тестов (TDD) и затрагиваемые файлы

| Файл                                                                                              | Назначение                                                                                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `packages/main-db/src/index.ts`, `packages/emulator-db/src/index.ts`                              | Опциональный `MAIN_DB_POOL_MAX` / `EMULATOR_DB_POOL_MAX` (валидация `1..50`, default `4`) + unit-тест |
| `tests/unit/database-pool.test.ts`                                                                | Unit-тесты валидации размера пула БД + добор coverage `apps/api/src` при необходимости                |
| `tests/integration/f09-resilience.test.ts`                                                        | Кросс-сервисные T01–T04 (Worker `SIGKILL`, рестарты API/Emulator, результат до ACK)                   |
| `tests/e2e-fullstack/full-stack-exchange.spec.ts`                                                 | Сквозные браузерные E01–E03 с живым `Worker + Emulator + Inbox`                                       |
| `playwright.config.ts`, `scripts/test-environment.mjs`                                            | Поддержка второго прохода `fullstack` в `test:e2e` / `test:all` без влияния на 19 существующих E2E    |
| `compose.load.yaml`, `scripts/load-seed.mjs`, `scripts/load-test.mjs`, `tests/load/k6-load.js`    | Изолированный нагрузочный стенд, seed 5000 записей, `k6` 20 VU, пост-проверка инвариантов             |
| `package.json`                                                                                    | Скрипты `test:load`, `test:coverage` (проверка покрытия бизнес-сервисов API)                          |
| `docs/test-matrix.md`, `docs/performance.md`, `docs/features/F09-testing-and-load.md`, `PLANS.md` | Матрица D01–D08, фактические замеры нагрузки, статусы и выводы                                        |

## 7. Границы (Out of Scope)

- Не меняются схема Prisma, миграции, публичные HTTP-контракты и UI-функциональность F01–F08.
- Не добавляются Redis/Kafka/новые очереди или внешние облачные сервисы.
- Финальная документация сдачи, очистка/сборка `agent-sessions.zip` и финальный clean-run аудит относятся к `F10 / SI-11`.

## 8. Утверждённые решения

1. **Запуск `k6` через Docker (утверждено):** использовать закреплённый образ `grafana/k6:0.56.0` (с поддержкой локального бинарника `k6`, если установлен), чтобы `pnpm run test:load` воспроизводился без ручной установки `k6` на Windows/Linux.
2. **Границы CI (утверждено):** включить `f09-resilience.test.ts` и `tests/e2e-fullstack/` в стандартные `pnpm run test:all` и GitHub Actions CI, а тяжёлый 2-минутный `pnpm run test:load` (5000 записей / 20 VU) оставить отдельной воспроизводимой командой.
3. **Пул БД `max: 4` (утверждено):** оставить дефолт `4` в коде и сделать настраиваемым через `MAIN_DB_POOL_MAX`/`EMULATOR_DB_POOL_MAX` (`1..50`), замерив в `docs/performance.md` честный baseline (`max=4`) и, при наличии узкого места, сравнительный прогон (`max=16`).
