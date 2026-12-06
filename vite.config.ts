import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import fs from 'fs';
import path from 'path';
import { promisify } from 'node:util';
import { gzip } from 'node:zlib';
import {defineConfig} from 'vite';

const gzipFile = promisify(gzip);

export default defineConfig(() => {
  return {
    plugins: [
      react(),
      tailwindcss(),
      // Copies src/assets into dist/ so root-relative URLs like
      // "/src/assets/images/..." (e.g. generate_image output) still resolve
      // in production builds. Do not remove.
      {
        name: 'copy-unbundled-src-assets',
        apply: 'build',
        closeBundle(error?: Error): void {
          if (error) {
            return;
          }
          const distDir = path.resolve(__dirname, 'dist');
          const srcAssets = path.resolve(__dirname, 'src/assets');
          const distAssets = path.resolve(distDir, 'src/assets');
          if (fs.existsSync(distDir) && fs.existsSync(srcAssets)) {
            fs.cpSync(srcAssets, distAssets, {recursive: true, force: true});
          }
        },
      },
      {
        name: 'compress-production-assets',
        apply: 'build',
        async closeBundle(error?: Error) {
          if (error) return;
          const directory = path.resolve(__dirname, 'dist', 'assets');
          const files = await fs.promises.readdir(directory);
          await Promise.all(files.filter((file) => /\.(?:js|css)$/.test(file)).map(async (file) => {
            const filename = path.join(directory, file);
            const content = await fs.promises.readFile(filename);
            await fs.promises.writeFile(filename + '.gz', await gzipFile(content));
          }));
        },
      },
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
  };
});
