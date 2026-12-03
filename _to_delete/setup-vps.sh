#!/usr/bin/env bash
# Запускать на VPS (Ubuntu/Debian) из папки с проектом: bash deploy/setup-vps.sh
set -euo pipefail
if ! command -v docker >/dev/null; then
  curl -fsSL https://get.docker.com | sh
fi
[ -f .env ] || { echo "Нет .env — скопируйте .env.production.example в .env и заполните"; exit 1; }
if command -v ufw >/dev/null; then ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw --force enable; fi
docker compose up -d --build
docker compose ps
