#!/usr/bin/env bash
# Собирает фронт: bash deploy/build-web.sh   ->  web/index.html
# По умолчанию API на том же хосте: /api/fbstat. Для другого хоста: bash deploy/build-web.sh https://host/api/fbstat
set -euo pipefail
BASE="${1:-/api/fbstat}"
mkdir -p web
sed "s#''/\*API_BASE\*/#'${BASE%/}'#" index.html > web/index.html
grep -q "const API_BASE='${BASE%/}'" web/index.html && echo "web/index.html готов (API: ${BASE%/})"
