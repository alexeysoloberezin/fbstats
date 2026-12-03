# Деплой на https://95.179.159.48 (фронт и API на одном хосте)

- Фронт: `https://95.179.159.48/fbstat/` (статика из /opt/fbstat/web, отдаёт nginx)
- API: `https://95.179.159.48/api/fbstat/...` -> nginx -> node на 127.0.0.1:3107 (systemd, сервис `fbstat`)
- Токены Meta/Binom хранятся в браузере и идут заголовками, поэтому нужен HTTPS.

## Установка
1. Залить проект на VPS: `scp -r server.js index.html .env.vps.example .batches.json deploy user@95.179.159.48:~/fbstat/`
   (`.batches.json` — чтобы перенести ваши пачки; без него начнёте с пустых.)
2. На VPS: `cd ~/fbstat && sudo bash deploy/install.sh` (нужен Node 18+). Скрипт трогает только /opt/fbstat, юнит fbstat и пользователя fbstat.
3. Вставить `deploy/nginx-fbstat.conf` в существующий `server {}` на 443; `sudo nginx -t && sudo systemctl reload nginx`.
4. Проверка: `curl -k https://95.179.159.48/api/fbstat/health` -> `ok`, затем открыть `/fbstat/`.
   При первом входе фронт спросит ACCESS_KEY: `sudo grep ACCESS_KEY /opt/fbstat/.env`.

## Обновление
Залить новые `server.js` и `index.html`, снова `sudo bash deploy/install.sh` (.env и data не перезаписываются).

Логи: `journalctl -u fbstat -f`. Данные: `/opt/fbstat/data`. Порт 3107 меняется в .env и в nginx-конфиге.
