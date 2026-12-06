import cors from 'cors';
import express, { type Express } from 'express';
import http, { type Server as HttpServer } from 'node:http';
import { attachSocketServer } from './socketHandler.ts';
import { createAdminRouter } from './admin.ts';
import { ModerationStore } from './moderation.ts';
import { roomLimits } from '../shared/roomLimits.ts';
import { BoardAssets } from './boardAssets.ts';

export interface BackendServerContext {
  app: Express;
  httpServer: HttpServer;
  disposeBoardAssets: () => void;
}

export function createBackendServer(): BackendServerContext {
  const app = express();
  const httpServer = http.createServer(app);

  const configuredOrigin = process.env.CLIENT_ORIGIN?.trim();
  const allowedOrigins: string[] | boolean = configuredOrigin
    ? configuredOrigin.split(',').map((item) => item.trim()).filter(Boolean)
    : true;

  const moderation = new ModerationStore();
  const boardAssets = new BoardAssets((roomId) => roomLimits(moderation.isPremiumRoom(roomId)));
  const disposeBoardAssets = () => boardAssets.dispose();
  httpServer.once('close', disposeBoardAssets);
  const { store, notifications } = attachSocketServer(httpServer, allowedOrigins, moderation, boardAssets);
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

  return { app, httpServer, disposeBoardAssets };
}
