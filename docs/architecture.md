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

## Авторизация F01

Пользовательская авторизация действует в основном API. AuthController вызывает AuthService, который обращается к AuthRepository. AuthRepository и готовность API используют один Prisma-клиент основной БД. Health-модуль завершает его на остановке приложения. Worker и Emulator используют свои существующие подключения и healthchecks.

В API глобальные guards проверяют действующую сессию, CSRF для изменяющих запросов и объявленные роли. Публичные маршруты — healthchecks и login. Login проверяет доверенный Origin и разбирает JSON до 8 KiB. Остальные сервисы сохраняют отключённый разбор HTTP-тела. Формат HTTP-ошибок остаётся общим.

Сессия хранится в PostgreSQL и привязана к актуальной роли пользователя. Токен в cookie заменяется транзакционно, а сервер хранит его хеш. Отдельный CSRF-токен связан с сессией. Web подтверждает сессию через `me` при загрузке, возврате фокуса и каждые 15 секунд в активном кабинете. Смена пользователя, роли или CSRF-токена удаляет приватный кеш и прерывает незавершённые запросы под префиксом `private`. Будущие приватные запросы используют ключи вида `['private', user.id, user.role, ...]` и передают `AbortSignal` в транспорт.

[Техдизайн F01](features/F01-auth.md) · [ADR 0002](adr/0002-postgresql-sessions.md)
