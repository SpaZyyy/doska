import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import express, { type CookieOptions, type ErrorRequestHandler } from 'express';
import { isValidRoomId } from '../shared/protocol.ts';
import type { RoomStore } from './roomStore.ts';

const SESSION_COOKIE = 'doska_admin';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;
const ACCESS_KEY_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export function createAdminRouter(store: RoomStore) {
  const router = express.Router();
  const rawDigest = process.env.ADMIN_ACCESS_KEY_SHA256?.trim() ?? '';
  const accessKeyDigest = /^[a-f0-9]{64}$/i.test(rawDigest) ? Buffer.from(rawDigest, 'hex') : null;
  const sessions = new Map<string, number>();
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
    if (!accessKeyDigest) {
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

  router.post('/login', (req, res) => {
    const key: unknown = req.body?.key;
    if (!accessKeyDigest || typeof key !== 'string' || !ACCESS_KEY_PATTERN.test(key) ||
        !timingSafeEqual(createHash('sha256').update(key).digest(), accessKeyDigest)) {
      res.status(401).json({ message: 'Неверный ключ доступа.' });
      return;
    }

    const now = Date.now();
    for (const [token, expiresAt] of sessions) {
      if (expiresAt <= now) sessions.delete(token);
    }
    const previousToken = getSessionToken(req.headers.cookie);
    if (previousToken) sessions.delete(previousToken);
    if (sessions.size >= MAX_SESSIONS) {
      const [oldest] = sessions.keys();
      sessions.delete(oldest);
    }

    const token = randomBytes(32).toString('base64url');
    sessions.set(token, now + SESSION_DURATION_MS);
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
  return token && ACCESS_KEY_PATTERN.test(token) ? token : null;
}
