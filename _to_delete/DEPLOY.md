# Деплой FB DevStats на VPS

Что нужно: VPS (Ubuntu/Debian) с доступом по SSH и домен, A-запись которого указывает на IP VPS.
HTTPS обязателен: токен Meta и ключ Binom браузер шлёт в заголовках каждого запроса.

1. Локально собрать архив (из папки проекта):
   `tar czf fb_devstats.tar.gz --exclude=node_modules --exclude=.env --exclude="Claude outputs" --exclude=.token.json --exclude=.binom.json .`
2. Залить: `scp fb_devstats.tar.gz user@VPS:~/` и на VPS: `mkdir fb_devstats && tar xzf fb_devstats.tar.gz -C fb_devstats && cd fb_devstats`
3. `cp .env.production.example .env`, заполнить DOMAIN и AUTH_PASS (`openssl rand -base64 24`).
4. `bash deploy/setup-vps.sh`
5. Открыть https://DOMAIN — логин/пароль из .env.

Обновление: залить новые server.js / index.html, `docker compose up -d --build`.
Логи: `docker compose logs -f app`. Пачки и привязки Binom живут в volume `appdata` и переживают пересборку.
