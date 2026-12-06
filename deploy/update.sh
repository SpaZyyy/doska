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
pm2 startOrRestart ecosystem.config.cjs --only koddoska-platform --update-env
pm2 save

echo "[deploy] Done! Updated to $(git rev-parse --short HEAD)"
