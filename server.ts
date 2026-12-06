import 'dotenv/config';
import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBackendServer } from './server/index.ts';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const gzipPage = promisify(gzip);
const HASHED_ASSET = /^[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(?:js|css|woff2?|ttf)$/;

interface BuildAsset {
  file: string;
  isEntry?: boolean;
  imports?: string[];
  css?: string[];
}

function boardPreloads(distDir: string): string {
  const manifestPath = path.join(distDir, '.vite', 'manifest.json');
  if (!existsSync(manifestPath)) return '';

  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as Record<string, BuildAsset>;
  const tags = new Set<string>();
  const visited = new Set<string>();
  const visit = (entry: string) => {
    const asset = manifest[entry];
    if (!asset || asset.isEntry || visited.has(entry)) return;
    visited.add(entry);

    tags.add(`<link rel="modulepreload" href="/${asset.file}" crossorigin fetchpriority="high">`);
    for (const css of asset.css ?? []) {
      tags.add(`<link rel="preload" as="style" href="/${css}" crossorigin fetchpriority="high">`);
    }
    for (const dependency of asset.imports ?? []) visit(dependency);
  };
  visit('src/components/Whiteboard.tsx');
  return Array.from(tags).join('\n');
}

async function startServer() {
  const PORT = Number(process.env.PORT ?? 3000);
  const isProd = process.env.NODE_ENV === 'production';

  const { app, httpServer, disposeBoardAssets, shutdown, readRoomBootstrap } = createBackendServer();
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
      const encoding = req.acceptsEncodings('br') ? 'br' : req.acceptsEncodings('gzip');
      const compressed = path.join(assetsDir, file + (encoding === 'br' ? '.br' : '.gz'));
      if (!encoding || !existsSync(compressed)) {
        next();
        return;
      }

      res.type(path.extname(file)).set('Content-Encoding', encoding);
      res.sendFile(compressed, { maxAge: '1y', immutable: true });
    });
    const indexPath = path.join(distDir, 'index.html');
    const pageTemplate = readFileSync(indexPath, 'utf8').replace('</head>', () =>
      `${boardPreloads(distDir)}\n</head>`,
    );
    app.get('/', async (req, res, next) => {
      res.vary('Cookie').vary('Accept-Encoding').set('Cache-Control', 'private, no-store');
      const room = readRoomBootstrap(req.query.room, req.headers.cookie);
      if (!room) {
        res.type('html').send(pageTemplate);
        return;
      }

      try {
        const json = JSON.stringify(room).replace(/[<>&]/g, (char) =>
          '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'),
        );
        const html = pageTemplate.replace('</body>', () =>
          `<script type="application/json" id="room-bootstrap">${json}</script></body>`,
        );
        res.type('html');
        if (req.acceptsEncodings('gzip', 'identity') === 'gzip') {
          const compressed = await gzipPage(html, { level: 3 });
          res.set('Content-Encoding', 'gzip').send(compressed);
        } else {
          res.send(html);
        }
      } catch (error) {
        next(error);
      }
    });
    app.use(express.static(distDir, {
      setHeaders(res, filename) {
        if (path.dirname(filename) === assetsDir && HASHED_ASSET.test(path.basename(filename))) {
          res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        }
      },
    }));
    app.get('*', (_req, res) => {
      res.sendFile(indexPath);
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
