#!/usr/bin/env bash
set -euo pipefail

if [ "$(id -u)" -ne 0 ]; then
  echo "Запустите скрипт от root: sudo bash deploy/setup.sh <REPO_URL> <DOMAIN>"
  exit 1
fi

REPO_URL="${1:-}"
DOMAIN="${2:-}"
APP_DIR="/var/www/app"
APP_USER="appuser"

if [ -z "$REPO_URL" ] || [ -z "$DOMAIN" ]; then
  echo "Использование: sudo bash setup.sh https://github.com/USER/REPO.git your-domain.com"
  exit 1
fi

echo "==> 1/5 Установка системных пакетов (Node.js, Python 3, Bubblewrap, Git, PM2)..."
apt update
apt install -y curl git python3 bubblewrap util-linux ca-certificates

if ! command -v node >/dev/null 2>&1 || ! node -e 'const [major, minor] = process.versions.node.split(".").map(Number); process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1)'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  npm install -g pm2
fi

echo "==> 2/5 Создание непривилегированного пользователя ${APP_USER}..."
if ! id -u "$APP_USER" >/dev/null 2>&1; then
  adduser --disabled-password --gecos "" "$APP_USER"
fi

echo "==> 3/5 Клонирование репозитория в ${APP_DIR}..."
mkdir -p "$APP_DIR"
chown -R "$APP_USER:$APP_USER" "$APP_DIR"

if [ ! -d "$APP_DIR/.git" ]; then
  if ! su - "$APP_USER" -c "git clone '$REPO_URL' '$APP_DIR'"; then
    echo ""
    echo "ОШИБКА: не удалось подключиться к GitHub."
    echo "Если у вас IPv6-only VPS без NAT64, добавьте DNS64 в /etc/resolv.conf:"
    echo "  echo 'nameserver 2a00:1098:2b::1' >> /etc/resolv.conf"
    echo "и запустите setup.sh ещё раз."
    exit 1
  fi
fi

echo "==> 4/5 Создание .env (если ещё не создан)..."
if [ ! -f "$APP_DIR/.env" ]; then
  cat << EOF > "$APP_DIR/.env"
NODE_ENV=production
PORT=3000
CLIENT_ORIGIN=https://${DOMAIN}
EOF
  chown "$APP_USER:$APP_USER" "$APP_DIR/.env"
fi

chmod +x "$APP_DIR/deploy/update.sh"

echo "==> 5/5 Сборка проекта и запуск PM2..."
su - "$APP_USER" -c "cd '$APP_DIR' && ./deploy/update.sh"
env PATH="$PATH:/usr/bin" pm2 startup systemd -u "$APP_USER" --hp "/home/$APP_USER" >/dev/null || true

echo ""
echo "ГОТОВО! Сервер запущен на http://127.0.0.1:3000"
echo "Проверьте: curl http://127.0.0.1:3000/api/health"
