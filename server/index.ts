import cors from 'cors';
import express, { type Express } from 'express';
import { join } from 'node:path';
import http, { type Server as HttpServer } from 'node:http';
import { attachSocketServer } from './socketHandler.ts';
import { createAdminRouter } from './admin.ts';
import { ModerationStore } from './moderation.ts';
import { isValidRoomId, type RoomBootstrap } from '../shared/protocol.ts';
import { roomLimits } from '../shared/roomLimits.ts';
import { BoardAssets } from './boardAssets.ts';
import { roomStorageDirectory, RoomStorage } from './roomStorage.ts';
import { RoomStore } from './roomStore.ts';

export interface BackendServerContext {
  app: Express;
  httpServer: HttpServer;
  disposeBoardAssets: () => void;
  shutdown: () => Promise<void>;
  readRoomBootstrap: (roomId: unknown, cookie?: string) => RoomBootstrap | undefined;
}

export function createBackendServer(): BackendServerContext {
  const app = express();
  const httpServer = http.createServer(app);

  const configuredOrigin = process.env.CLIENT_ORIGIN?.trim();
  const allowedOrigins: string[] | boolean = configuredOrigin
    ? configuredOrigin.split(',').map((item) => item.trim()).filter(Boolean)
    : true;

  const moderation = new ModerationStore();
  const isPremium = (roomId: string) => moderation.isPremiumRoom(roomId);
  const directory = roomStorageDirectory();
  const limitsFor = (roomId: string) => roomLimits(isPremium(roomId));
  const storage = new RoomStorage(directory, (roomId) => limitsFor(roomId).idleMs, (room) => {
    const media = Object.values(room.boardRecords).flatMap((record) =>
      record.typeName === 'asset' && (record.type === 'image' || record.type === 'video') ? [record.props.src] : [],
    );
    boardAssets.archiveRoomAssets(room.roomId, media);
  }, (roomId) => boardAssets.removeRoomArchive(roomId));
  const boardAssets = new BoardAssets(limitsFor, {
    directory: join(directory, 'media'),
    hasSavedRoom: (roomId) => storage.hasSavedRoom(roomId),
  });
  const store = new RoomStore(isPremium, storage);
  const disposeBoardAssets = () => boardAssets.dispose();
  const { io, notifications } = attachSocketServer(httpServer, allowedOrigins, moderation, boardAssets, store);
  let shutdownPromise: Promise<void> | undefined;
  const shutdown = () => shutdownPromise ??= (async () => {
    io.disconnectSockets(true);
    await store.settleRuns();
    await storage.flush();
    disposeBoardAssets();
  })();
  httpServer.once('close', () => { void shutdown(); });
  app.use('/api/admin', createAdminRouter(store, moderation, notifications));

  app.use(
    cors({
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
    })
  );

  app.use('/api/board-assets', boardAssets.router());
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, runtime: 'python3', timestamp: Date.now() });
  });

  const readRoomBootstrap = (roomId: unknown, cookie?: string) => {
    if (!isValidRoomId(roomId)) return;
    const userId = moderation.readIdentity(cookie);
    if (userId && moderation.isBanned(userId)) return;

    try {
      const room = store.restoreRoom(roomId);
      if (room && !room.admissionLocked) return store.serializeRoomContent(room);
    } catch (error) {
      console.error('Could not preload saved room:', roomId, error);
    }
  };

  return { app, httpServer, disposeBoardAssets, shutdown, readRoomBootstrap };
}
