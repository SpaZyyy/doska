import cors from 'cors';
import express, { type Express } from 'express';
import http, { type Server as HttpServer } from 'node:http';
import { attachSocketServer } from './socketHandler.ts';

export interface BackendServerContext {
  app: Express;
  httpServer: HttpServer;
}

export function createBackendServer(): BackendServerContext {
  const app = express();

  const configuredOrigin = process.env.CLIENT_ORIGIN?.trim();
  const allowedOrigins: string[] | boolean = configuredOrigin
    ? configuredOrigin.split(',').map((item) => item.trim()).filter(Boolean)
    : true;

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

  const httpServer = http.createServer(app);
  attachSocketServer(httpServer, allowedOrigins);

  return { app, httpServer };
}
