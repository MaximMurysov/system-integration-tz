# Архитектура

Система разделена на web, основной API, worker и независимый эмулятор. На F00 процессы предоставляют HTTP healthchecks. Источник состояния подключения — запрос Prisma к служебной строке в соответствующей PostgreSQL.

```mermaid
flowchart LR
    Browser --> Web["Web / same-origin proxy"]
    Web --> API["NestJS API"]
    API --> Main[("Main PostgreSQL")]
    Worker["NestJS Worker"] --> Main
    Emulator["NestJS Emulator"] --> External[("Emulator PostgreSQL")]
```

| Компонент                                  | Ответственность F00                                                                              |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------ |
| `apps/web`                                 | React, Vite, Ant Design, TanStack Query. Слои FSD от `app` до `shared`                           |
| `apps/api`                                 | Публичный для web HTTP-контракт и healthchecks основной БД                                       |
| `apps/worker`                              | Отдельный процесс с healthchecks основной БД                                                     |
| `apps/emulator`                            | Отдельный процесс с healthchecks собственной БД                                                  |
| `packages/contracts`                       | Типы и схемы валидации HTTP healthchecks                                                         |
| `packages/main-db`, `packages/emulator-db` | Prisma-клиент, независимые схема, миграции и seed                                                |
| `packages/service-runtime`                 | Общий запуск NestJS, безопасные HTTP-ошибки и Controller → Service → Repository для healthchecks |

Каждый сервис передаёт в общий health-модуль фабрику своего Prisma-клиента. Health Repository запрашивает метаданные, Service переводит результат в состояние готовности, Controller назначает HTTP-статус. Liveness обрабатывается в процессе. На завершении NestJS закрывает Prisma-клиент и связанный пул.

В F00 HTTP-маршруты используют только GET, глобальный разбор тела запроса отключён. Docker и CI закреплены на Node.js 24.22.3. Локальные и тестовые серверные процессы получают только URL БД своего владельца. Vite, команды сборки и тестов web, сборщик в режиме разработки и Playwright запускаются с окружением без реквизитов БД.

PostgreSQL работают на отдельных внутренних сетях и именованных volumes. Init-задачи применяют миграции к одной БД каждая. У web есть доступ к API по HTTP. Будущий обмен между основными сервисами и эмулятором пойдёт через HTTP.

[ADR 0001](adr/0001-stack-and-service-boundaries.md)
