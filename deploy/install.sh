#!/usr/bin/env bash
# Запуск на VPS от root из папки с проектом: bash deploy/install.sh
# Трогает только /opt/fbstat, юнит fbstat.service и пользователя fbstat. nginx, файрвол и другие сервисы не меняет.
set -euo pipefail
command -v node >/dev/null || { echo "Нужен Node 18+ (node не найден)"; exit 1; }
[ "$(node -p 'process.versions.node.split(".")[0]')" -ge 18 ] || { echo "Нужен Node 18+, сейчас $(node -v)"; exit 1; }
id fbstat >/dev/null 2>&1 || useradd --system --home /opt/fbstat --shell /usr/sbin/nologin fbstat
mkdir -p /opt/fbstat/data /opt/fbstat/web
bash deploy/build-web.sh
install -m 644 web/index.html /opt/fbstat/web/index.html
install -m 644 server.js /opt/fbstat/server.js
if [ ! -f /opt/fbstat/.env ]; then
  install -m 600 .env.vps.example /opt/fbstat/.env
  sed -i "s/^ACCESS_KEY=.*/ACCESS_KEY=$(openssl rand -hex 24)/" /opt/fbstat/.env
  echo ">>> Создан /opt/fbstat/.env — ключ ACCESS_KEY сгенерирован, посмотреть: grep ACCESS_KEY /opt/fbstat/.env"
fi
# сохраняем пачки/привязки, если переносите со своего компьютера
[ -f .batches.json ] && [ ! -f /opt/fbstat/data/.batches.json ] && install -m 600 .batches.json /opt/fbstat/data/.batches.json || true
[ -f .binom-map.json ] && [ ! -f /opt/fbstat/data/.binom-map.json ] && install -m 600 .binom-map.json /opt/fbstat/data/.binom-map.json || true
chown -R fbstat:fbstat /opt/fbstat/data; chown fbstat:fbstat /opt/fbstat/.env
install -m 644 deploy/fbstat.service /etc/systemd/system/fbstat.service
systemctl daemon-reload && systemctl enable --now fbstat && systemctl restart fbstat
sleep 1; curl -fsS http://127.0.0.1:3107/api/health && echo " <- сервис отвечает"
echo "Дальше: добавьте deploy/nginx-fbstat.conf в server{} с 443, затем: nginx -t && systemctl reload nginx"
