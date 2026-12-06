import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { setTimeout as pause } from 'node:timers/promises';
import test from 'node:test';
import express from 'express';
import { BOARD_ASSET_PREFIX } from '../shared/protocol.ts';
import { roomLimits } from '../shared/roomLimits.ts';
import { BoardAssets } from './boardAssets.ts';

test('room images stream over HTTP and premium uploads can exceed the old file quota', async (t) => {
  let premium = false;
  const assets = new BoardAssets((roomId) => roomLimits(premium && roomId === 'test_room'));
  t.after(() => assets.dispose());
  const app = express();
  app.use('/api/board-assets', assets.router());
  const http = app.listen(0, '127.0.0.1');
  t.after(() => new Promise<void>((resolve) => http.close(() => resolve())));
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const base = `http://127.0.0.1:${address.port}`;
  const token = assets.allowUploads((roomId) => roomId === 'test_room');

  const upload = (body: Blob, roomId: string, credential?: string) =>
    fetch(base + BOARD_ASSET_PREFIX + roomId, {
      method: 'POST',
      headers: credential ? { Authorization: `Bearer ${credential}` } : {},
      body,
    });

  const fragment = new Uint8Array(8 * 1024 * 1024);
  const firstFile = new Blob([fragment], { type: 'image/png' });
  assert.equal((await upload(firstFile, 'test_room')).status, 403);
  assert.equal((await upload(firstFile, 'other_room', token)).status, 403);
  const uploaded = await upload(firstFile, 'test_room', token);
  assert.equal(uploaded.status, 201);
  const { src } = await uploaded.json() as { src: string };
  assert.match(src, /^\/api\/board-assets\/[a-f0-9]{32}$/);
  assert.deepEqual(await (await upload(firstFile, 'test_room', token)).json(), { src });

  fragment[0] = 1;
  const secondFile = new Blob([fragment, 'more'], { type: 'image/png' });
  const second = await upload(secondFile, 'test_room', token);
  assert.equal(second.status, 201);
  assert.notEqual((await second.json() as { src: string }).src, src);
  const downloaded = await fetch(base + src);
  assert.equal(downloaded.status, 200);
  assert.equal(downloaded.headers.get('Content-Type'), 'image/png');
  assert.equal((await downloaded.arrayBuffer()).byteLength, firstFile.size);

  const largeFile = new Blob(Array.from({ length: 6 }, () => fragment), { type: 'image/png' });
  assert.equal((await upload(largeFile, 'test_room', token)).status, 413);
  premium = true;
  const largeUpload = await upload(largeFile, 'test_room', token);
  assert.equal(largeUpload.status, 201);
  const largeAsset = await largeUpload.json() as { src: string };
  premium = false;
  assert.equal((await upload(largeFile, 'test_room', token)).status, 413);
  const existingFile = await fetch(base + largeAsset.src, { method: 'HEAD' });
  assert.equal(Number(existingFile.headers.get('Content-Length')), largeFile.size);

  assets.retain('other_room', src);
  assets.prune((roomId) => roomId === 'other_room');
  const retained = await fetch(base + src);
  assert.equal(retained.status, 200);
  await retained.body?.cancel();
  assets.prune(() => false);
  assert.equal((await fetch(base + src)).status, 404);

  assets.revokeUploads(token);
  assert.equal((await upload(firstFile, 'test_room', token)).status, 403);
});

test('premium uploads can start while standard upload slots are occupied', async (t) => {
  const ordinary = 'ordinary_room';
  const premium = 'premium_room';
  const assets = new BoardAssets((roomId) => roomLimits(roomId === premium));
  const app = express();
  app.use('/api/board-assets', assets.router());
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  const address = http.address();
  assert.ok(address && typeof address === 'object');
  const port = address.port;
  const token = assets.allowUploads((id) => id === ordinary || id === premium);
  const started: ReturnType<typeof request>[] = [];
  t.after(() => {
    for (const upload of started) upload.destroy();
    return new Promise<void>((resolve) => http.close(() => {
      assets.dispose();
      resolve();
    }));
  });

  function openUpload(roomId: string) {
    const upload = request(`http://127.0.0.1:${port}${BOARD_ASSET_PREFIX}${roomId}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'image/png' },
    });
    let completed = false;
    const finished = new Promise<number | undefined>((resolve) => {
      upload.once('response', (res) => {
        completed = true;
        res.resume();
        resolve(res.statusCode);
      });
      upload.once('error', () => resolve(undefined));
    });
    started.push(upload);
    upload.write('first chunk');
    return { upload, finished, completed: () => completed };
  }

  const standard = Array.from({ length: 4 }, () => openUpload(ordinary));
  await pause(40);
  const declined = openUpload(ordinary);
  declined.upload.end('end');
  assert.equal(await declined.finished, 429);
  const preferred = openUpload(premium);
  await pause(40);
  for (const item of standard) item.upload.end('last chunk');
  await pause(40);
  assert.ok(standard.every((item) => !item.completed()));
  preferred.upload.end('priority finished');
  assert.equal(await preferred.finished, 201);
  assert.deepEqual(await Promise.all(standard.map((item) => item.finished)), [201, 201, 201, 201]);
});
