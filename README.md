# System Integration

System Integration готовит обмен заданиями с независимым эмулятором. На главной доступны вход в кабинет и диагностика API и основной PostgreSQL. API, worker и эмулятор запускаются отдельными процессами.

## Запуск из чистого окружения

Для контейнерного запуска нужны Docker с Compose v2 или новее и доступ к официальным реестрам образов и npm. Для локальной разработки и тестов нужны Node.js 24.22.3 или более новый патч ветки 24 и pnpm 11.9.0.

```powershell
Copy-Item .env.example .env
```

Задайте в `.env` разные локальные `MAIN_DB_PASSWORD` и `EMULATOR_DB_PASSWORD`. Для Compose используйте URL-безопасные символы, например буквы, цифры, дефис и подчёркивание. При конфликте портов измените соответствующее значение в `.env`.

Для локальной демонстрации задайте `AUTH_SEED_DEMO=true` и `AUTH_ALLOW_INSECURE_LOCAL_HTTP=true`, как в `.env.example`. При включённом локальном HTTP доверенный origin формируется из `WEB_PORT` и адреса `127.0.0.1`. Для `WEB_PORT=80` браузер использует `http://127.0.0.1`. При открытии по другому имени укажите точный origin в `AUTH_ORIGIN`, включая схему и нестандартный порт. Если обе настройки авторизации `AUTH_ORIGIN` и `AUTH_ALLOW_INSECURE_LOCAL_HTTP` отсутствуют, Compose и `dev` запускают сервисы с доступной диагностикой, а форма входа получает HTTP 403. Явный HTTP origin требует `AUTH_ALLOW_INSECURE_LOCAL_HTTP=true` и loopback-адрес.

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

`dev` запускает watch-сборку серверов и Vite с proxy к API. Миграции применяются через `prisma migrate deploy`. Seed создаёт или обновляет строку `foundation` таблицы `service_metadata`. Повторный запуск сохраняет единственную строку и её исходное время создания. При `AUTH_SEED_DEMO=true` основной seed также создаёт отсутствующие демо-аккаунты и сохраняет ID, пароли и роли существующих пользователей.

## Авторизация

| Логин        | Пароль          | Роль      |
| ------------ | --------------- | --------- |
| `initiator1` | `demo-password` | INITIATOR |
| `initiator2` | `demo-password` | INITIATOR |
| `operator1`  | `demo-password` | OPERATOR  |

Для недемонстрационного развёртывания используйте отдельную БД, `AUTH_SEED_DEMO=false`, `AUTH_ALLOW_INSECURE_LOCAL_HTTP=false` и точный публичный HTTPS origin в `AUTH_ORIGIN`. Обслуживайте web и `/api` через один HTTPS origin. При выключении демо-seed ранее созданные аккаунты остаются в использованной БД.

| Маршрут                 | Назначение                                                                                                                        |
| ----------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/auth/login`  | Вход с JSON `{ login, password }`, доверенным Origin и телом до 8 KiB. Возвращает пользователя и CSRF-токен, устанавливает cookie |
| `GET /api/auth/me`      | Возвращает текущего пользователя и CSRF-токен действующей сессии                                                                  |
| `POST /api/auth/logout` | Требует действующей сессии, доверенного Origin и `X-CSRF-Token`. Очищает cookie после отзыва сессии                               |

Если ответ выхода или ротации потерялся после записи в БД, войдите через обычную форму. При конфликте форма проверяет текущую сессию. Она открывает действующий кабинет или повторяет вход, если сервер подтвердил, что прежняя сессия недействительна.

API проверяет до двух запросов входа одновременно на процесс. Каждый источник имеет бюджет 20 попыток с пополнением на одну попытку за три секунды. HTTP 429 содержит `Retry-After` в секундах. Прямое подключение учитывается по адресу TCP-соединения. В Compose API принимает `X-SI-Client-IP` только от прокси `web`. В `web` по умолчанию используется адрес TCP-соединения. Клиенты за общим NAT делят один бюджет. При перезапуске API бюджеты сбрасываются.

Сессия действует 8 часов с момента входа. Cookie host-only с `HttpOnly`, `SameSite=Strict` и путём `/api` использует `Secure` на HTTPS. PostgreSQL хранит SHA-256 токена сессии. CSRF у web хранится в памяти. Сервер проверяет роль и ownership. Реестр собственных заданий и операторские операции входят в F02 и F06 соответственно.

### Compose с отдельным HTTPS-прокси

В этой схеме внешний Nginx принимает TLS-соединения клиентов на порту 443 через сеть `ingress-frontend`. Он пересылает HTTP в `web:8080` по внутренней сети `ingress-upstream`, к которой подключены только `tls-ingress` и `web`. Порты базового Compose остаются доступны только на loopback.

Создайте `compose.https.yaml` рядом с `compose.yaml`. Выберите свободную подсеть для `ingress-upstream`. При замене адресов поменяйте IP прокси и в `deployment/trusted-ingress.conf`. Укажите точный публичный HTTPS origin в `AUTH_ORIGIN`, задайте `AUTH_ALLOW_INSECURE_LOCAL_HTTP=false` и `AUTH_SEED_DEMO=false`.

```yaml
services:
  web:
    networks:
      edge: {}
      ingress-upstream: { ipv4_address: 172.31.252.3 }
    volumes:
      - type: bind
        source: ./deployment/trusted-ingress.conf
        target: /etc/nginx/si-trusted-ingress.conf
        read_only: true
        bind:
          create_host_path: false
  tls-ingress:
    image: nginx:1.28-alpine@sha256:a8b39bd9cf0f83869a2162827a0caf6137ddf759d50a171451b335cecc87d236
    restart: unless-stopped
    depends_on:
      web: { condition: service_healthy }
    ports: ['443:443']
    volumes:
      - type: bind
        source: ./deployment/tls-ingress.conf
        target: /etc/nginx/conf.d/default.conf
        read_only: true
        bind:
          create_host_path: false
      - type: bind
        source: '${TLS_CERT_DIR:?Set TLS_CERT_DIR to an absolute directory outside the checkout}'
        target: /etc/nginx/tls
        read_only: true
        bind:
          create_host_path: false
    networks:
      ingress-frontend: {}
      ingress-upstream: { ipv4_address: 172.31.252.2 }
networks:
  ingress-frontend:
    driver: bridge
  ingress-upstream:
    internal: true
    ipam:
      config:
        - subnet: 172.31.252.0/28
```

В `deployment/trusted-ingress.conf` укажите только точный IP TLS-прокси. Используйте выделенный адрес контейнера. Адрес Docker-шлюза, общий NAT и диапазоны подсетей здесь недопустимы.

```nginx
set_real_ip_from 172.31.252.2;
```

Создайте `deployment/tls-ingress.conf`. Замените `app.example.com` своим доменом и направьте его DNS на HTTPS-вход.

```nginx
server {
    listen 443 ssl;
    server_name app.example.com;
    ssl_certificate /etc/nginx/tls/fullchain.pem;
    ssl_certificate_key /etc/nginx/tls/privkey.pem;
    ssl_protocols TLSv1.2 TLSv1.3;

    location / {
        proxy_set_header Host $host;
        proxy_set_header X-SI-Ingress-Client-IP $remote_addr;
        proxy_pass http://web:8080;
    }
}
```

На Linux-хосте Docker поместите цепочку `fullchain.pem` и ключ `privkey.pem` в выделенный каталог вне checkout, например `/etc/system-integration/tls`. Используйте обычные файлы и абсолютный путь без символических ссылок. Если файлы уже лежат в `deployment/tls/`, перенесите их во внешний каталог. Уберите все копии ключа из checkout до сборки, включая файлы, игнорируемые Git. Docker отправляет checkout как контекст сборки. Внешний каталог монтируется только в `tls-ingress` и доступен контейнеру только для чтения.

Укажите фактический путь и выполните проверку и запуск из корня checkout в Bash на этом хосте.

```bash
export TLS_CERT_DIR=/etc/system-integration/tls
```

```bash
(
  set -eu
  fail() {
    printf '%s\n' "$1" >&2
    exit 1
  }

  checkout=$(pwd -P)
  [[ ${TLS_CERT_DIR:-} == /* ]] || fail 'Укажите абсолютный TLS_CERT_DIR.'
  tls_dir=$(realpath -e -- "$TLS_CERT_DIR" 2>/dev/null) ||
    fail 'Каталог TLS_CERT_DIR должен существовать.'
  [[ $TLS_CERT_DIR == "$tls_dir" && -d $tls_dir ]] ||
    fail 'Укажите канонический путь к каталогу без символических ссылок.'
  if [[ ${tls_dir%/}/ == "${checkout%/}/"* || ${checkout%/}/ == "${tls_dir%/}/"* ]]; then
    fail 'TLS_CERT_DIR должен быть отдельным каталогом вне checkout.'
  fi
  [[ ! -e deployment/tls/privkey.pem && ! -L deployment/tls/privkey.pem ]] ||
    fail 'Перенесите deployment/tls/privkey.pem за пределы checkout.'
  for pem in fullchain.pem privkey.pem; do
    [[ -f $tls_dir/$pem && ! -L $tls_dir/$pem ]] || fail "В TLS_CERT_DIR нужен обычный файл $pem."
  done

  docker compose -f compose.yaml -f compose.https.yaml config --quiet
  docker compose -f compose.yaml -f compose.https.yaml up -d --build
  curl --fail --retry 10 --retry-connrefused --retry-delay 1 --retry-max-time 15 --max-time 3 \
    https://app.example.com/
  curl --fail --retry 10 --retry-connrefused --retry-delay 1 --retry-max-time 15 --max-time 3 \
    https://app.example.com/api/health/ready
)
```

Для независимых лимитов входа путь до опубликованного порта 443 должен сохранять исходный TCP-адрес клиента. Перед открытием доступа выполните HTTPS-проверку на целевой площадке через этот порт с двух источников, которые выходят с разными IP. Команда `docker compose -f compose.yaml -f compose.https.yaml logs --tail 20 tls-ingress` покажет TCP-адреса в первом поле записей журнала доступа Nginx. Сверьте их с адресами обоих источников. Если Docker Desktop, NAT или промежуточный прокси подставляет один адрес, клиенты делят бюджет. Для этой схемы используйте публикацию с подтверждённым сохранением адреса. [Сетевой режим Docker Desktop](https://docs.docker.com/desktop/features/networking/#how-exposed-ports-work)

Для login контейнер `web` принимает `X-SI-Ingress-Client-IP` только от фиксированного IP `tls-ingress` в `ingress-upstream`, перезаписывает `X-SI-Client-IP` и отправляет его в API. Прямые запросы к `web` по-прежнему учитываются по адресу TCP-соединения. В базовом образе доверенный IP отсутствует, поэтому входящие заголовки с адресом клиента игнорируются.

### Ручная проверка F01

1. Войдите как `initiator1`. Появится кабинет инициатора с логином и ролью INITIATOR.
2. Обновите страницу. Кабинет восстановится с тем же логином. Нажмите «Выйти». Откроется форма входа.
3. Войдите как `initiator2`. Кабинет покажет новый логин и роль INITIATOR. Выйдите.
4. Войдите как `operator1`. Появится кабинет оператора с ролью OPERATOR и обозначением будущего управления обменом. Выйдите.
5. Введите неверный пароль. Форма сообщит об ошибке и останется доступной.
6. Нажмите «Проверить снова» в диагностике. На исправном стенде API доступен и PostgreSQL подключён.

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
