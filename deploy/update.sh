#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
BRANCH="${DEPLOY_BRANCH:-main}"

cd "$APP_DIR"

echo "[deploy] Fetching origin/${BRANCH}..."
git fetch origin "$BRANCH"
git reset --hard "origin/${BRANCH}"

echo "[deploy] Installing dependencies..."
if [ -f package-lock.json ]; then
  npm ci
else
  npm install
fi

echo "[deploy] Building frontend..."
npm run build

echo "[deploy] Restarting PM2 process..."
if pm2 describe koddoska-platform >/dev/null 2>&1; then
  pm2 restart koddoska-platform --update-env
else
  pm2 start ecosystem.config.cjs
fi
pm2 save

echo "[deploy] Done! Updated to $(git rev-parse --short HEAD)"
