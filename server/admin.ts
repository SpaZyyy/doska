import { randomBytes } from 'node:crypto';
import express, { type CookieOptions, type ErrorRequestHandler } from 'express';
import { isValidRoomId } from '../shared/protocol.ts';
import { loadAdminKeyVerifier } from './adminKey.ts';
import type { RoomStore } from './roomStore.ts';

const SESSION_COOKIE = 'doska_admin';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_WINDOW_MS = 60_000;
const MAX_LOGIN_ATTEMPTS = 8;
const MAX_CONCURRENT_VERIFICATIONS = 2;

export function createAdminRouter(store: RoomStore) {
  const router = express.Router();
  const verifyKey = loadAdminKeyVerifier();
  const sessions = new Map<string, number>();
  const loginAttempts: number[] = [];
  let activeVerifications = 0;
  const cookieOptions: CookieOptions = {
    httpOnly: true,
    secure: process.env.NODE_ENV === 'production',
    sameSite: 'strict',
    path: '/api/admin',
  };

  // Mount this router before the public API's CORS middleware. Custom
  // headers on mutations block submissions from pages on other origins.
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    if (!verifyKey) {
      res.status(503).json({ message: 'Доступ к админ-панели ещё не настроен.' });
      return;
    }
    if (req.method !== 'GET' && req.get('X-Doska-Admin') !== '1') {
      res.status(403).json({ message: 'Запрос отклонён.' });
      return;
    }
    next();
  });
  router.use(express.json({ limit: '2kb' }));
  const invalidJson: ErrorRequestHandler = (error, _req, res, next) => {
    if (error.type === 'entity.parse.failed' || error.type === 'entity.too.large') {
      res.status(error.status).json({ message: 'Некорректное тело запроса.' });
    } else {
      next(error);
    }
  };
  router.use(invalidJson);

  router.post('/login', async (req, res, next) => {
    const key: unknown = req.body?.key;
    if (!verifyKey || typeof key !== 'string' || key.length === 0 || Buffer.byteLength(key, 'utf8') > 128) {
      res.status(401).json({ message: 'Неверный ключ доступа.' });
      return;
    }

    const now = Date.now();
    while (loginAttempts.length && loginAttempts[0] <= now - LOGIN_WINDOW_MS) loginAttempts.shift();
    if (loginAttempts.length >= MAX_LOGIN_ATTEMPTS || activeVerifications >= MAX_CONCURRENT_VERIFICATIONS) {
      const retryAfter = loginAttempts.length >= MAX_LOGIN_ATTEMPTS
        ? Math.max(1, Math.ceil((loginAttempts[0] + LOGIN_WINDOW_MS - now) / 1000))
        : 1;
      res.set('Retry-After', String(retryAfter));
      res.status(429).json({ message: `Слишком много попыток входа. Повторите через ${retryAfter} сек.` });
      return;
    }

    loginAttempts.push(now);
    activeVerifications++;
    try {
      if (!await verifyKey(key)) {
        res.status(401).json({ message: 'Неверный ключ доступа.' });
        return;
      }
    } catch (error) {
      next(error);
      return;
    } finally {
      activeVerifications--;
    }
    loginAttempts.length = 0;

    const verifiedAt = Date.now();
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= verifiedAt) sessions.delete(token);
    }
    const previousToken = getSessionToken(req.headers.cookie);
    if (previousToken) sessions.delete(previousToken);
    if (sessions.size >= MAX_SESSIONS) {
      const [oldest] = sessions.keys();
      sessions.delete(oldest);
    }

    const token = randomBytes(32).toString('base64url');
    sessions.set(token, verifiedAt + SESSION_DURATION_MS);
    res.cookie(SESSION_COOKIE, token, { ...cookieOptions, maxAge: SESSION_DURATION_MS });
    res.sendStatus(204);
  });

  router.use((req, res, next) => {
    const token = getSessionToken(req.headers.cookie);
    const expiresAt = token && sessions.get(token);
    if (!token || !expiresAt || expiresAt <= Date.now()) {
      if (token) sessions.delete(token);
      res.status(401).json({ message: 'Войдите в админ-панель.' });
      return;
    }
    res.locals.adminToken = token;
    next();
  });

  router.post('/logout', (_req, res) => {
    sessions.delete(res.locals.adminToken);
    res.clearCookie(SESSION_COOKIE, cookieOptions);
    res.sendStatus(204);
  });

  router.get('/rooms', (_req, res) => {
    res.json({ rooms: store.listRoomsForAdmin() });
  });

  router.patch('/rooms/:roomId', (req, res) => {
    const roomId = req.params.roomId;
    if (!isValidRoomId(roomId)) {
      res.status(400).json({ message: 'Некорректный идентификатор комнаты.' });
      return;
    }
    const locked: unknown = req.body?.admissionLocked;
    if (typeof locked !== 'boolean') {
      res.status(400).json({ message: 'Укажите, открыт ли вход в комнату.' });
      return;
    }
    if (!store.setAdmissionLocked(roomId, locked)) {
      res.status(404).json({ message: 'Комната уже закрылась.' });
      return;
    }
    res.sendStatus(204);
  });

  router.post('/rooms/:roomId/stop', (req, res) => {
    const roomId = req.params.roomId;
    const room = isValidRoomId(roomId) ? store.getRoom(roomId) : undefined;
    if (!room) {
      res.status(404).json({ message: 'Комната уже закрылась.' });
      return;
    }
    room.activeRun?.cancel();
    res.sendStatus(204);
  });

  router.use((_req, res) => {
    res.status(404).json({ message: 'Действие не найдено.' });
  });

  return router;
}

function getSessionToken(cookieHeader: string | undefined): string | null {
  const prefix = `${SESSION_COOKIE}=`;
  const cookie = cookieHeader?.split(';').map((value) => value.trim()).find((value) => value.startsWith(prefix));
  const token = cookie?.slice(prefix.length);
  return token && SESSION_TOKEN_PATTERN.test(token) ? token : null;
}
