import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { AssetRecordType, PageRecordType, type TLImageAsset, type TLPage } from '@tldraw/tlschema';
import { io, type Socket } from 'socket.io-client';
import { createBackendServer } from './index.ts';
import { RoomStorage } from './roomStorage.ts';
import { roomLimits, STANDARD_IDLE_MS } from '../shared/roomLimits.ts';
import { RoomStore } from './roomStore.ts';
import { DEFAULT_PYTHON_CODE, type RoomStatePayload } from '../shared/protocol.ts';

function next<T>(socket: Socket, event: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const receive = (payload: T) => {
      clearTimeout(timer);
      resolve(payload);
    };
    const timer = setTimeout(() => {
      socket.off(event, receive);
      reject(new Error('Missing socket event: ' + event));
    }, 4000);
    socket.once(event, receive);
  });
}

test('ordinary and premium rooms restore board content and media until their retention expires', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'doska-permanent-test-'));
  const key = randomBytes(32).toString('base64url');
  const config = {
    ADMIN_ACCESS_KEY_SHA256: createHash('sha256').update(key).digest('hex'),
    PREMIUM_ROOMS_DIR: join(directory, 'saved'),
    MODERATION_STATE_FILE: join(directory, 'moderation.json'),
  };
  const previous = Object.keys(config).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, config);

  let finish: (() => Promise<void>) | undefined;
  async function stop() {
    const close = finish;
    finish = undefined;
    await close?.();
  }
  t.after(async () => {
    await stop();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(directory, { recursive: true, force: true });
  });

  async function start() {
    const backend = createBackendServer();
    const connectedSockets: Socket[] = [];
    finish = async () => {
      for (const socket of connectedSockets) socket.disconnect();
      await backend.shutdown();
      await new Promise<void>((resolve) => backend.httpServer.close(() => resolve()));
    };
    const listening = once(backend.httpServer, 'listening');
    backend.httpServer.listen(0, '127.0.0.1');
    await listening;
    const address = backend.httpServer.address();
    assert.ok(address && typeof address === 'object');
    const base = `http://127.0.0.1:${address.port}`;
    return {
      base,
      readRoomBootstrap: backend.readRoomBootstrap,
      async connect() {
        const socket = io(base, { autoConnect: false, transports: ['websocket'] });
        connectedSockets.push(socket);
        const connected = next(socket, 'connect');
        socket.connect();
        await connected;
        return socket;
      },
      async authenticate() {
        const headers = { 'Content-Type': 'application/json', 'X-Doska-Admin': '1' };
        const login = await fetch(base + '/api/admin/login', {
          method: 'POST', headers, body: JSON.stringify({ key }),
        });
        assert.equal(login.status, 204);
        return (path: string, value: object) => fetch(base + '/api/admin/rooms/' + path, {
          method: 'PATCH',
          headers: { ...headers, Cookie: login.headers.get('set-cookie')!.split(';')[0] },
          body: JSON.stringify(value),
        });
      },
    };
  }

  async function joinRoom(client: Socket, roomId: string) {
    const state = next<RoomStatePayload>(client, 'room-state');
    client.emit('join-room', roomId);
    return state;
  }

  const roomId = 'permanent_lesson';
  const standardId = 'ordinary_lesson';
  const before = await start();
  const writer = await before.connect();
  const reader = await before.connect();
  const writerState = await joinRoom(writer, roomId);
  const readerState = await joinRoom(reader, roomId);
  assert.match(writerState.boardUploadToken ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(writerState.boardUploadToken, readerState.boardUploadToken);

  async function uploadImage(room: string, content: Buffer): Promise<string> {
    const token = await writer.timeout(3000).emitWithAck('board-upload-token');
    assert.equal(typeof token, 'string');
    const upload = await fetch(before.base + '/api/board-assets/' + room, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'image/png' },
      body: Uint8Array.from(content),
    });
    assert.equal(upload.status, 201);
    return ((await upload.json()) as { src: string }).src;
  }

  const bytes = Buffer.from('premium image');
  const src = await uploadImage(roomId, bytes);
  const page = PageRecordType.create({ id: PageRecordType.createId('lesson'), index: 'a1' as TLPage['index'], name: 'Lesson' });
  const image = AssetRecordType.create({
    type: 'image',
    props: { src, name: 'lesson.png', w: 1, h: 1, mimeType: 'image/png', isAnimated: false },
  }) as TLImageAsset;
  const boardUpdate = next(reader, 'board-change');
  writer.emit('board-change', { changes: { added: { [page.id]: page, [image.id]: image } } });
  await boardUpdate;

  const save = await before.authenticate();
  assert.equal((await save(roomId + '/premium', { premium: true })).status, 204);
  const code = 'print("saved lesson")';
  const codeUpdate = next(reader, 'code-change');
  writer.emit('code-change', { code });
  await codeUpdate;
  await joinRoom(writer, standardId);
  await joinRoom(reader, standardId);
  const standardBytes = Buffer.from('ordinary image');
  const standardSrc = await uploadImage(standardId, standardBytes);
  const standardImage = AssetRecordType.create({
    type: 'image',
    props: { ...image.props, src: standardSrc },
  }) as TLImageAsset;
  const standardBoardUpdate = next(reader, 'board-change');
  writer.emit('board-change', { changes: { added: { [standardImage.id]: standardImage, [image.id]: image } } });
  await standardBoardUpdate;
  const standardCodeUpdate = next(reader, 'code-change');
  writer.emit('code-change', { code: 'print("ordinary")' });
  await standardCodeUpdate;
  await stop();

  const ordinarySnapshot = join(config.PREMIUM_ROOMS_DIR, standardId + '.json');
  const sixDaysAgo = new Date(Date.now() - 6 * 24 * 60 * 60 * 1000);
  await utimes(ordinarySnapshot, sixDaysAgo, sixDaysAgo);
  const after = await start();
  const boot = after.readRoomBootstrap(standardId);
  assert.equal(boot?.code, 'print("ordinary")');
  assert.ok(boot?.snapshotRevision);
  const fastJoin = io(after.base, {
    autoConnect: false,
    transports: ['websocket'],
    auth: { roomId: standardId, name: 'Участник', bootstrapRevision: boot.snapshotRevision },
  });
  const joined = next<RoomStatePayload>(fastJoin, 'room-state');
  fastJoin.connect();
  try {
    const saved = await joined;
    assert.equal(saved.roomId, standardId);
    assert.equal(saved.reuseBootstrap, true);
    assert.deepEqual(saved.boardRecords, {});
    assert.equal(saved.self.name, 'Участник');
  } finally {
    fastJoin.disconnect();
  }
  const returning = await after.connect();
  const state = await joinRoom(returning, roomId);
  assert.equal(state.premium, true);
  assert.deepEqual(state.boardRecords, { [page.id]: page, [image.id]: image });
  assert.equal(state.code, code);
  const restoredImage = await fetch(after.base + src);
  assert.equal(restoredImage.status, 200);
  assert.deepEqual(Buffer.from(await restoredImage.arrayBuffer()), bytes);
  const restoredStandardRoom = await joinRoom(returning, standardId);
  assert.equal(restoredStandardRoom.premium, false);
  assert.equal(restoredStandardRoom.code, 'print("ordinary")');
  assert.deepEqual(restoredStandardRoom.boardRecords, { [image.id]: image, [standardImage.id]: standardImage });
  const restoredStandardImage = await fetch(after.base + standardSrc);
  assert.equal(restoredStandardImage.status, 200);
  assert.deepEqual(Buffer.from(await restoredStandardImage.arrayBuffer()), standardBytes);

  const admin = await after.authenticate();
  assert.equal((await admin(roomId, { admissionLocked: true })).status, 204);
  await stop();
  const olderThanOneWeek = new Date(Date.now() - STANDARD_IDLE_MS - 60_000);
  await utimes(ordinarySnapshot, olderThanOneWeek, olderThanOneWeek);
  const third = await start();
  assert.equal(third.readRoomBootstrap(roomId), undefined);
  const locked = await third.connect();
  const denied = next<{ message: string }>(locked, 'room-error');
  locked.emit('join-room', roomId);
  assert.match((await denied).message, /закрыл вход/);
  const expiredRoom = await joinRoom(locked, standardId);
  assert.equal(expiredRoom.code, DEFAULT_PYTHON_CODE);
  assert.deepEqual(expiredRoom.boardRecords, {});
  assert.equal((await fetch(third.base + standardSrc)).status, 404);
  assert.equal((await fetch(third.base + src, { method: 'HEAD' })).status, 200);
});

test('idle premium rooms can leave memory and restore their last saved content years later', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'doska-permanent-idle-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const isPremium = (id: string) => id === 'premium_lesson';
  const storage = new RoomStorage(directory, (id) => roomLimits(isPremium(id)).idleMs, () => {}, () => {});
  const store = new RoomStore(isPremium, storage);
  store.updateCode('premium_lesson', 'print("keep")');
  store.updateCode('standard_lesson', 'print("expire")');
  await storage.flush();

  const twentyYears = 20 * 365 * 24 * 60 * 60 * 1000;
  const now = Date.now();
  assert.equal(store.pruneIdleRooms(now + STANDARD_IDLE_MS - 60_000), 2);
  assert.equal(store.restoreRoom('standard_lesson')?.code, 'print("expire")');
  store.pruneIdleRooms(now + twentyYears);
  assert.equal(store.getRoom('premium_lesson'), undefined);
  assert.equal(store.restoreRoom('premium_lesson')?.code, 'print("keep")');
  assert.equal(store.restoreRoom('standard_lesson'), undefined);
});
