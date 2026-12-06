import { randomBytes } from 'node:crypto';
import express, { type CookieOptions, type ErrorRequestHandler } from 'express';
import {
  isValidRoomId,
  ROOM_PERMISSIONS,
  type AdminParticipantSummary,
  type AdminRoomSummary,
  type RoomPermission,
} from '../shared/protocol.ts';
import { loadAdminKeyVerifier } from './adminKey.ts';
import type { RoomStore } from './roomStore.ts';
import { PARTICIPANT_ID_PATTERN, type ModerationStore } from './moderation.ts';
import type { ModerationNotifications } from './socketHandler.ts';

const SESSION_COOKIE = 'doska_admin';
const SESSION_DURATION_MS = 8 * 60 * 60 * 1000;
const MAX_SESSIONS = 8;
const SESSION_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const LOGIN_WINDOW_MS = 60_000;
const MAX_LOGIN_ATTEMPTS = 8;
const MAX_CONCURRENT_VERIFICATIONS = 2;

export function createAdminRouter(
  store: RoomStore,
  moderation: ModerationStore,
  notifications: ModerationNotifications,
) {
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
    res.json({ rooms: listAdminRooms(store, moderation), bans: moderation.listBans() });
  });

  const findName = (roomId: string, userId: string) =>
    Array.from(store.getRoom(roomId)?.participants.values() ?? [])
      .find((participant) => participant.userId === userId)?.name ??
    moderation.listRestrictions().find((rule) => rule.roomId === roomId && rule.userId === userId)?.name;

  router.patch('/rooms/:roomId/participants/:userId', (req, res) => {
    const { roomId, userId } = req.params;
    const { permission, allowed } = req.body ?? {};
    if (!isValidRoomId(roomId) || !isParticipantId(userId) ||
        !ROOM_PERMISSIONS.includes(permission as RoomPermission) || typeof allowed !== 'boolean') {
      res.status(400).json({ message: 'Некорректное ограничение участника.' });
      return;
    }
    const name = findName(roomId, userId);
    if (!name) {
      res.status(404).json({ message: 'Участник уже покинул комнату.' });
      return;
    }
    moderation.changePermission(roomId, userId, name, permission as RoomPermission, allowed);
    notifications.permissionsChanged(roomId, userId);
    res.sendStatus(204);
  });

  router.post('/bans', (req, res) => {
    const { roomId, userId } = req.body ?? {};
    if (!isValidRoomId(roomId) || !isParticipantId(userId)) {
      res.status(400).json({ message: 'Некорректный идентификатор участника.' });
      return;
    }
    const name = findName(roomId, userId);
    if (!name) {
      res.status(404).json({ message: 'Участник уже покинул комнату.' });
      return;
    }
    moderation.ban(userId, name);
    notifications.participantBanned(userId);
    res.sendStatus(204);
  });

  router.delete('/bans/:userId', (req, res) => {
    if (!isParticipantId(req.params.userId) || !moderation.unban(req.params.userId)) {
      res.status(404).json({ message: 'Блокировка не найдена.' });
      return;
    }
    res.sendStatus(204);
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
    store.restoreRoom(roomId);
    if (!store.setAdmissionLocked(roomId, locked)) {
      res.status(404).json({ message: 'Комната уже закрылась.' });
      return;
    }
    res.sendStatus(204);
  });

  router.patch('/rooms/:roomId/premium', (req, res) => {
    const { roomId } = req.params;
    const premium: unknown = req.body?.premium;
    if (!isValidRoomId(roomId) || typeof premium !== 'boolean') {
      res.status(400).json({ message: 'Укажите корректный идентификатор комнаты и режим.' });
      return;
    }
    if (!premium && moderation.isPremiumRoom(roomId)) store.restoreRoom(roomId);
    moderation.setPremiumRoom(roomId, premium);
    notifications.roomPremiumChanged(roomId, premium);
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

function isParticipantId(value: unknown): value is string {
  return typeof value === 'string' && PARTICIPANT_ID_PATTERN.test(value);
}

function listAdminRooms(store: RoomStore, moderation: ModerationStore): AdminRoomSummary[] {
  const rooms = new Map<string, AdminRoomSummary>();
  const participantsByRoom = new Map<string, Map<string, AdminParticipantSummary>>();

  const getParticipants = (roomId: string) => {
    let participants = participantsByRoom.get(roomId);
    if (!participants) {
      participants = new Map();
      participantsByRoom.set(roomId, participants);
    }
    return participants;
  };

  for (const room of store.listRooms()) {
    const participants = getParticipants(room.roomId);
    for (const member of room.participants.values()) {
      const existing = participants.get(member.userId);
      if (existing) {
        existing.connectionCount++;
      } else {
        participants.set(member.userId, {
          userId: member.userId,
          name: member.name,
          connectionCount: 1,
          permissions: moderation.permissionsFor(room.roomId, member.userId),
        });
      }
    }
    rooms.set(room.roomId, {
      roomId: room.roomId,
      hasRoom: true,
      premium: moderation.isPremiumRoom(room.roomId),
      admissionLocked: room.admissionLocked,
      isRunning: room.isRunning,
      lastActivityAt: room.lastActivityAt,
      participants: [],
    });
  }

  for (const rule of moderation.listRestrictions()) {
    if (moderation.isBanned(rule.userId)) continue;
    const participants = getParticipants(rule.roomId);
    if (!participants.has(rule.userId)) {
      participants.set(rule.userId, { userId: rule.userId, name: rule.name, permissions: rule.permissions, connectionCount: 0 });
    }
    if (!rooms.has(rule.roomId)) {
      rooms.set(rule.roomId, {
        roomId: rule.roomId,
        hasRoom: false,
        premium: moderation.isPremiumRoom(rule.roomId),
        admissionLocked: false,
        isRunning: false,
        lastActivityAt: rule.updatedAt,
        participants: [],
      });
    }
  }

  for (const roomId of moderation.listPremiumRooms()) {
    if (rooms.has(roomId)) continue;
    rooms.set(roomId, {
      roomId,
      hasRoom: false,
      premium: true,
      admissionLocked: false,
      isRunning: false,
      lastActivityAt: 0,
      participants: [],
    });
  }

  for (const room of rooms.values()) {
    room.participants = Array.from(getParticipants(room.roomId).values())
      .sort((first, second) => second.connectionCount - first.connectionCount);
  }
  return Array.from(rooms.values()).sort((first, second) => second.lastActivityAt - first.lastActivityAt);
}
