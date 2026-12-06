import 'dotenv/config';
import express from 'express';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackendServer } from './server/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const HASHED_ASSET = /^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|ttf)$/;

async function startServer() {
  const PORT = Number(process.env.PORT ?? 3000);
  const isProd = process.env.NODE_ENV === 'production';

  const { app, httpServer, disposeBoardAssets, shutdown } = createBackendServer();
  process.once('exit', disposeBoardAssets);
  const stop = () => {
    httpServer.close();
    void shutdown().then(() => process.exit(0), (error) => {
      console.error('Could not close the board server:', error);
      process.exit(1);
    });
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);

  if (!isProd) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: {
        middlewareMode: true,
        hmr: process.env.DISABLE_HMR !== 'true',
      },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    const assetsDir = path.join(distDir, 'assets');
    app.use('/assets', (req, res, next) => {
      const file = req.path.slice(1);
      if ((req.method !== 'GET' && req.method !== 'HEAD') || !HASHED_ASSET.test(file) ||
          !/\.(?:js|css)$/.test(file)) {
        next();
        return;
      }

      res.vary('Accept-Encoding');
      const compressed = path.join(assetsDir, file + '.gz');
      if (req.acceptsEncodings('gzip', 'identity') !== 'gzip' || !existsSync(compressed)) {
        next();
        return;
      }

      res.type(path.extname(file)).set('Content-Encoding', 'gzip');
      res.sendFile(compressed, { maxAge: '1y', immutable: true });
    });
    app.use(express.static(distDir, {
      setHeaders(res, filename) {
        if (path.dirname(filename) === assetsDir && HASHED_ASSET.test(path.basename(filename))) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(`КодДоска server running on http://0.0.0.0:${PORT} (${isProd ? 'production' : 'development'})`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
