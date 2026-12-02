# КодДоска — Инструкция по запуску и деплою на VPS

## 1. Локальный запуск (разработка)

Для запуска нужны **Node.js 22.12+**, **Python 3**, **Bubblewrap** и **util-linux** на Linux с доступными непривилегированными пользовательскими пространствами имён. На Debian 13 установите системные зависимости командой `sudo apt install python3 bubblewrap util-linux`. Python выполняется в отдельной среде без сетевого доступа и доступа к каталогу приложения.

```bash
npm install
npm run dev
```

Приложение откроется на `http://localhost:3000` (Express + Socket.io + Vite dev middleware на одном порту).
При открытии корневой страницы автоматически создаётся комната `/?room=<ROOM_ID>`. Скопируйте ссылку и откройте во второй вкладке для проверки синхронизации.

## 2. Продакшн-сборка и запуск на VPS через PM2

```bash
# 1. Установка зависимостей и сборка клиента
npm install
npm run build

# 2. Установка PM2 глобально
npm install -g pm2

# 3. Запуск через ecosystem.config.cjs (1 инстанс для in-memory состояния комнат Socket.io)
pm2 start ecosystem.config.cjs
pm2 save
pm2 startup
```

## 3. Запуск через systemd (альтернатива PM2)

Создайте `/etc/systemd/system/koddoska.service`:

```ini
[Unit]
Description=KodDoska Collaborative Python Platform
After=network.target

[Service]
Type=simple
User=www-data
WorkingDirectory=/var/www/koddoska
Environment=NODE_ENV=production
Environment=PORT=3000
ExecStart=/usr/bin/npx tsx /var/www/koddoska/server.ts
Restart=always
RestartSec=3
PrivateTmp=true
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
```

Активация сервиса:

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now koddoska
sudo systemctl status koddoska
```

## 4. Nginx Reverse Proxy (WebSocket / Socket.io)

```nginx
server {
    listen 80;
    server_name lessons.example.com;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_read_timeout 86400;
    }
}
```

## 5. Доступ к админ-панели

Админ-панель доступна по пути `/admin` после запуска приложения. Она показывает комнаты, подключённых участников и запуски Python. Можно остановить текущий запуск или временно запретить вход новым подключениям. Текущие подключения и данные комнаты сохраняются при запрете входа. Комнаты и их настройки хранятся в памяти процесса.

Создайте личный ключ из 32 случайных байт в формате base64url и храните его в менеджере паролей. В серверный файл `.env` запишите его SHA-256 в шестнадцатеричном формате под именем `ADMIN_ACCESS_KEY_SHA256`. Для смены ключа замените хеш и перезапустите приложение. В продакшене для входа нужен HTTPS.
