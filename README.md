# KodDoska

[Читать по-русски](README.ru.md)

KodDoska is a browser workspace for live Python lessons. A tutor and student can share a whiteboard, edit the same Python script, and see the program output in a shared terminal.

- Draw on a multi-page tldraw whiteboard and paste images from the clipboard. Participants see one another’s cursors on the board and in the editor, including code selections.
- Edit Python together in Monaco and run it on the server. Standard output and errors stream to everyone in the room. Each run has its own temporary directory and runs in Bubblewrap without network access.
- Resize the board, editor, and terminal. On portrait tablets, the board and editor stack vertically.

## Quick start

Use Node.js 22.12 or later. The Python runner requires Linux with unprivileged user namespaces enabled, Python 3, Bubblewrap, and `prlimit` from util-linux. On Debian, install the system packages with `sudo apt install python3 bubblewrap util-linux`.

```bash
git clone https://github.com/SpaZyyy/doska.git
cd doska
npm install
cp .env.example .env
npm run dev
```

Open [localhost:3000](http://localhost:3000). Visiting the home page creates a room. Copy its invite link and open it in a second browser tab to try live collaboration. Press **Ctrl+Enter** (**Cmd+Enter** on macOS) in the editor to run Python. Undo and redo apply to the pane that has focus.

## Room retention and limits

The server saves the board, uploaded files, Python code, and terminal history to disk. A standard room expires after seven days of inactivity. A premium room has no expiration while premium is enabled.

| Limit | Standard | Premium |
| --- | ---: | ---: |
| Inactivity before expiration | 7 days | No expiration |
| Maximum upload size | 10 MiB | 40 MiB |
| Total uploads per room | 64 MiB | 256 MiB |
| Board pages | 40 | 160 |
| Shapes per page | 4,000 | 16,000 |
| Python source size | 100 KiB | 500 KiB |
| Python run time | 10 seconds | 45 seconds |
| Python address space | 64 MiB | 128 MiB |
| Terminal output per run | 50 KiB | 256 KiB |

## Administration

Open `/admin` after configuring an access key. An administrator can close a room to new participants, stop a Python run, and control drawing, code editing, and Python execution separately for each participant. A browser profile can be banned or unbanned across rooms. The premium switch works for existing rooms and can also be set by room ID before anyone joins.

To create a key, run the following from the repository root after installing dependencies. Save the login key privately and copy the two environment assignments into `.env`. The pepper goes in a separate private file.

```bash
node --import tsx --input-type=module <<'JS'
import { randomBytes } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { hashAdminKey } from './server/adminKey.ts'

const key = randomBytes(32).toString('base64url')
const pepper = randomBytes(32)
writeFileSync('.env.admin-pepper', pepper.toString('hex'), { mode: 0o600, flag: 'wx' })
console.log('Admin login key', key)
console.log('ADMIN_ACCESS_KEY_SCRYPT=' + await hashAdminKey(key, pepper))
console.log('ADMIN_ACCESS_KEY_PEPPER_FILE=.env.admin-pepper')
JS
```

## Configuration and hosting

Start with [`.env.example`](.env.example). Keep `.env`, the pepper, and room data outside the web root.

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port. Defaults to `3000`. |
| `MODERATION_STATE_FILE` | Path to the file storing browser identity signing data, moderation rules, and premium room settings. Its parent directory must exist and be writable. Set this variable to preserve moderation and premium settings across restarts. |
| `PREMIUM_ROOMS_DIR` | Optional storage directory for **both** room types. It defaults to `premium-rooms/` next to `MODERATION_STATE_FILE`, or to `data/premium-rooms/` when that variable is unset. |
| `BOARD_ASSET_TMP_DIR` | Optional directory for temporary uploads. It must exist and be writable if set. |
| `CLIENT_ORIGIN` | Optional comma-separated browser origins for a frontend served separately from the backend. |
| `VITE_SOCKET_URL` | Build-time backend URL for the separately hosted frontend. Defaults to the page’s origin. |

For a production build, run `npm run build` and start the server with `NODE_ENV=production node --import tsx server.ts`. Use a single application process with writable persistent storage. The reverse proxy should terminate HTTPS, forward WebSocket upgrades, and accept request bodies up to at least 40 MiB if premium uploads are enabled. The production admin session cookie requires HTTPS. `GET /api/health` checks that the HTTP server is up. See the [PM2 example](ecosystem.config.cjs).

## Checks

```bash
npm run lint
npm run build
node --import tsx --test --test-concurrency=1 server/*.test.ts src/utils/*.test.ts
```

The Python tests require the same Linux tools and namespace support as the server.
