# Локальное развёртывание и GitHub Actions

Команды ниже выполняются в PowerShell из корня репозитория. Нужен запущенный Docker Desktop
в режиме Linux containers и Docker Compose v2. Node.js, Java и Android SDK на хосте для запуска
backend и симулятора в контейнерах не требуются. Android устанавливается отдельно на устройство
или эмулятор.

## Первоначальный запуск

Создайте локальную конфигурацию один раз:

```powershell
Copy-Item .env.example .env
notepad .env
```

Замените `DB_PASSWORD` на свой пароль. `.env` исключён из Git. Не перезаписывайте существующий
`.env` при обновлениях. `BACKEND_PORT` задаёт порт Windows, например `3000` или `3001`.

```powershell
docker compose config --quiet
docker compose up -d --build --wait --wait-timeout 180 backend
docker compose ps -a
Invoke-RestMethod http://127.0.0.1:3000/ready
```

Compose ждёт готовности PostgreSQL, выполняет миграции отдельным контейнером `migrate`
и запускает backend только при их успешном завершении. Завершённый `migrate` со статусом
`Exited (0)` — нормальное состояние. Если изменён `BACKEND_PORT`, используйте его и в URL.

- API: `http://127.0.0.1:3000/api/v1`.
- Swagger: `http://127.0.0.1:3000/docs/`.
- Готовность приложения и БД: `http://127.0.0.1:3000/ready`.

PostgreSQL доступен только внутри Docker-сети. Backend опубликован на loopback Windows;
его порт не открывается другим компьютерам в локальной сети.

Корневой `compose.yaml` — основной контур. Старый `backend/docker-compose.yml` оставлен для
разработки с backend на хосте; он запускает только PostgreSQL. Это другой Compose-проект и
другой том БД: старые данные автоматически не переносятся. Не запускайте оба контура для одной
демонстрации и не меняйте пароль существующей базы простым редактированием `.env` — пароль
PostgreSQL задаётся при первом создании тома.

## Регистрация устройства и владельца

После первого запуска backend:

```powershell
docker compose exec backend node dist/provisioning/device-provisioning.cli.js provision --name 'Local simulator'
```

Сохраните выданные `device_id` и `device_token`. Затем подставьте UUID устройства:

```powershell
docker compose exec backend node dist/provisioning/user-provisioning.cli.js provision-owner --device-id '<device_id>'
```

Вторая команда выдаст `user_token` для Android. Токены показываются один раз; не добавляйте
их в Git, скриншоты и публичные логи. Повторная регистрация создаёт другое устройство.

## Симулятор Linux в Docker

В корневом `.env` заполните `DEVICE_ID` и `DEVICE_TOKEN` значениями из регистрации устройства.
Для симулятора нужен токен с префиксом `dvc_`, а не пользовательский `usr_`.

```powershell
docker compose --profile simulator up -d --build --wait --wait-timeout 180
docker compose --profile simulator logs --tail 50 simulator
docker compose exec simulator node dist/simulator/cli.js status
```

Симулятор использует сетевое пространство backend и обращается к нему через
`http://127.0.0.1:3000`. Это соответствует существующему ограничению Linux-клиента:
HTTP допустим только на loopback в режиме разработки. Его SQLite хранится в отдельном томе.
Для обновления backend при работающем симуляторе используйте команду с профилем, чтобы
Compose также обновил зависимый контейнер.

Сценарии ручного кормления и автономного расписания описаны в [linux/README.md](../linux/README.md).
Контейнер симулятора имитирует механизм и датчик; физические GPIO в этот контур не включены.

## Android

В debug-приложении Android Studio Emulator укажите:

- сервер: `http://10.0.2.2:3000` (либо выбранный `BACKEND_PORT`);
- UUID зарегистрированного устройства;
- пользовательский `user_token` с префиксом `usr_`.

Release-сборка требует HTTPS. Подключение физического телефона к loopback Windows этим Compose
не настраивается: для него потребуется отдельно доступный HTTPS-адрес.

## Остановка, обновление и диагностика

```powershell
docker compose --profile simulator logs --tail 100 backend migrate postgres simulator
docker compose --profile simulator down
```

`down` сохраняет PostgreSQL и SQLite. Не добавляйте `--volumes`, если данные нужны.
Для обновления получите проверенную версию `main` при чистой рабочей директории и пересоберите:

```powershell
git switch main
git pull --ff-only origin main
docker compose --profile simulator up -d --build --wait --wait-timeout 180
```

Без настроенного симулятора используйте `docker compose up -d --build --wait backend`.
Миграции применяются автоматически и повторно не меняют уже применённую схему.
Перед обновлением важной БД сохраните резервную копию PostgreSQL; откат Docker-образа сам
по себе не откатывает SQL-миграции.

## Workflow для main

`.github/workflows/ci.yml` запускается при push в `main`, для PR в `dev`/`main` и вручную
через Actions после включения workflow в основную ветку.

Проверки:

1. Backend и Linux: Node.js 24, установка обеих групп зависимостей, typecheck, тесты и сборка.
   Благодаря установленным зависимостям backend Linux-тесты проверяют реальные маршруты API.
2. Android: JDK 17, SDK 35, JVM-тесты, lint, debug и release APK.
   APK и отчёты сохраняются в артефактах Actions на семь дней. Release APK не подписан
   релизным ключом и не предназначен для публикации в магазине.
3. После успешных проверок: сборка обоих Docker-образов, старт PostgreSQL, миграций и backend,
   проверка `/ready`, повтор миграций и проверка heartbeat симулятора с реальными токенами.
   Временные контейнеры и данные CI удаляются после проверки.

Workflow работает на GitHub-hosted runner. Он не запускает Docker на вашем компьютере
и не публикует образы в registry; локальный запуск выполняется командами выше.
GitHub Secrets и self-hosted runner для этого варианта не нужны.

Docker-файлы и эту инструкцию сначала включите в `dev`, затем создайте PR `dev` → `main`
вместе со всем кодом компонентов. Сам workflow добавляется отдельно только в `main`
после переноса приложений. До его добавления проверки выполняются локально.
Не переносите один workflow в старый `main` без каталогов приложений.
