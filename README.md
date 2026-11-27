# System Integration

F00 / SI-1 подготавливает монорепозиторий для обмена с независимым эмулятором. Страница проверяет доступность API и основной PostgreSQL по реальным HTTP-ответам. API, worker и эмулятор запускаются отдельными процессами.

## Запуск из чистого окружения

Для контейнерного запуска нужны Docker с Compose v2 или новее и доступ к официальным реестрам образов и npm. Для локальной разработки и тестов нужны Node.js 24.22.3 или более новый патч ветки 24 и pnpm 11.9.0.

```powershell
Copy-Item .env.example .env
```

Задайте в `.env` разные локальные `MAIN_DB_PASSWORD` и `EMULATOR_DB_PASSWORD`. Для Compose используйте URL-безопасные символы, например буквы, цифры, дефис и подчёркивание. При конфликте портов измените соответствующее значение в `.env`.

```powershell
docker compose up --build -d
docker compose ps --all
```

Откройте `http://127.0.0.1:15173` либо выбранный `WEB_PORT`. Фактическую привязку frontend можно проверить командой `docker compose port web 8080`. Compose запускает две PostgreSQL, применяет миграции и выполняет seed через `main-init` и `emulator-init`. Задачи инициализации завершаются с кодом 0. Сервисы ожидают успешной инициализации своей БД.

| Параметр                                     | Значение по умолчанию | Назначение                                                            |
| -------------------------------------------- | --------------------- | --------------------------------------------------------------------- |
| `WEB_PORT`                                   | 15173                 | Web и same-origin proxy к API                                         |
| `API_PORT`                                   | 3000                  | API на loopback                                                       |
| `EMULATOR_PORT`                              | 3001                  | Эмулятор на loopback                                                  |
| `WORKER_PORT`                                | 3002                  | Worker на loopback                                                    |
| `MAIN_DB_HOST_PORT`                          | 5432                  | Локальная основная БД с `compose.dev.yaml`                            |
| `EMULATOR_DB_HOST_PORT`                      | 5433                  | Локальная БД эмулятора с `compose.dev.yaml`                           |
| `MAIN_TEST_DB_PORT`, `EMULATOR_TEST_DB_PORT` | 55432, 55433          | Порты тестовых БД, сохраняются между остановкой и запуском контейнера |
| `SI_E2E_WEB_PORT`, `SI_E2E_API_PORT`         | 15180, 13080          | Локальные сервисы браузерного теста                                   |

API и worker используют `MAIN_DATABASE_URL`, эмулятор использует `EMULATOR_DATABASE_URL`. Compose и локальные команды формируют эти URL из параметров соответствующей БД. Локальные команды допускают явный URL с именем ожидаемой БД `si_main` или `si_emulator`. Контейнерные порты и привязка процессов задаются через `PORT` и `HOST`. Строки подключения передавайте через окружение или исключённый из Git `.env`. Порты PostgreSQL в базовом Compose доступны только в Docker-сетях.

## Локальная разработка

Остановите приложения базового стека этого проекта через `docker compose stop web api worker emulator`, если они занимают те же HTTP-порты. Поднимите две БД через dev-оверлей.

```powershell
pnpm install --frozen-lockfile
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait main-db emulator-db
pnpm run db:generate
pnpm run db:migrate
pnpm run db:seed
pnpm run dev
```

`dev` запускает watch-сборку серверов и Vite с proxy к API. Миграции применяются через `prisma migrate deploy`. Seed создаёт или обновляет строку `foundation` таблицы `service_metadata`. Повторный запуск сохраняет единственную строку и её исходное время создания.

## Проверки

| Команда                     | Проверка                                                   |
| --------------------------- | ---------------------------------------------------------- |
| `pnpm run lint`             | ESLint                                                     |
| `pnpm run format:check`     | Prettier                                                   |
| `pnpm run typecheck`        | TypeScript strict для приложений, пакетов и тестов         |
| `pnpm run build`            | Серверные пакеты, три NestJS-сервиса и браузерная сборка   |
| `pnpm run test:unit`        | Jest и Vitest с Testing Library и MSW                      |
| `pnpm run test:integration` | Jest, Supertest и две реальные PostgreSQL 16               |
| `pnpm run test:e2e`         | Playwright через Vite proxy и реальный API                 |
| `pnpm run test:all`         | Генерация, lint, typecheck, build, unit, integration и E2E |
| `pnpm run test:compose`     | Чистая сборка и HTTP smoke test полного Compose стека      |

Перед E2E установите Chromium через `pnpm exec playwright install chromium`. На Linux для установки системных библиотек доступен вариант `pnpm exec playwright install --with-deps chromium`. Тестовый запуск создаёт отдельный Compose-проект с уникальным именем, тестовыми пользователями, случайными паролями и собственными volumes. При SIGINT или SIGTERM он завершает группу выполняющейся команды. Удаление ресурсов своего проекта запускается отдельно от группы терминала. Допустимые тестовые URL привязаны к локальному порту тестового контейнера, отдельному имени базы и тестовой роли.

## Ручная проверка

1. Убедитесь, что web, API, worker, эмулятор и обе PostgreSQL отмечены как healthy в `docker compose ps --all`.
2. В браузере проверьте «API доступен» и «PostgreSQL подключён». Нажмите «Проверить снова».
3. Выполните `docker compose stop main-db`. API `/api/health/live` должен вернуть 200, а `/api/health/ready` — 503. После повторной проверки браузер покажет недоступность PostgreSQL. Эмулятор сохранит readiness 200.
4. Выполните `docker compose up -d --wait main-db`. После повторной проверки API и worker вернут readiness 200. Для проверки независимости повторите сценарий с `emulator-db`. У worker и эмулятора маршруты `/health/live` и `/health/ready`.
5. Остановите стек через `docker compose down`. Именованные volumes сохраняются, а следующий запуск снова проверяет миграции и seed.

[Архитектура](docs/architecture.md) · [Требования](docs/requirements.md) · [Техдизайн F00](docs/features/F00-foundation.md)
