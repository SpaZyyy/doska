import cors from 'cors';
import express, { type Express } from 'express';
import http, { type Server as HttpServer } from 'node:http';
import { attachSocketServer } from './socketHandler.ts';
import { createAdminRouter } from './admin.ts';

export interface BackendServerContext {
  app: Express;
  httpServer: HttpServer;
}

export function createBackendServer(): BackendServerContext {
  const app = express();
  const httpServer = http.createServer(app);

  const configuredOrigin = process.env.CLIENT_ORIGIN?.trim();
  const allowedOrigins: string[] | boolean = configuredOrigin
    ? configuredOrigin.split(',').map((item) => item.trim()).filter(Boolean)
    : true;

  const { store } = attachSocketServer(httpServer, allowedOrigins);
  app.use('/api/admin', createAdminRouter(store));

  app.use(
    cors({
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
    })
  );

  app.use(express.json({ limit: '1mb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, runtime: 'python3', timestamp: Date.now() });
  });

  return { app, httpServer };
}
