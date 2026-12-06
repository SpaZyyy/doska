import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import express from 'express';
import { BOARD_ASSET_PREFIX } from '../shared/protocol.ts';
import { roomLimits } from '../shared/roomLimits.ts';
import { BoardAssets } from './boardAssets.ts';

test('room images are fetched independently of board messages and require write access to upload', async (t) => {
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

  const largeFile = new Blob([fragment, fragment], { type: 'image/png' });
  assert.equal((await upload(largeFile, 'test_room', token)).status, 413);
  premium = true;
  const largeUpload = await upload(largeFile, 'test_room', token);
  assert.equal(largeUpload.status, 201);
  const largeAsset = await largeUpload.json() as { src: string };
  premium = false;
  assert.equal((await upload(largeFile, 'test_room', token)).status, 413);
  const existingFile = await fetch(base + largeAsset.src, { method: 'HEAD' });
  assert.equal(Number(existingFile.headers.get('Content-Length')), largeFile.size);

  const smallSources = await Promise.all([1, 2, 3].map(async (value) => {
    const file = new Blob([new Uint8Array(100 * 1024).fill(value)], { type: 'image/png' });
    const result = await upload(file, 'test_room', token);
    assert.equal(result.status, 201);
    return ((await result.json()) as { src: string }).src;
  }));
  const previews = assets.imagePreviews([src, smallSources[0], ...smallSources]);
  assert.deepEqual(previews.map((preview) => preview.src), smallSources.slice(0, 2));
  assert.equal(Buffer.from(previews[0].dataUrl.split(',')[1], 'base64').length, 100 * 1024);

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
