import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { io, type Socket } from 'socket.io-client';
import { createBackendServer } from './index.ts';
import { hashAdminKey, loadAdminKeyVerifier } from './adminKey.ts';

test('admin access is private and can restrict new connections to an existing room', async (t) => {
  const key = randomBytes(16).toString('base64url');
  const pepper = randomBytes(32);
  const directory = await mkdtemp(join(tmpdir(), 'doska-admin-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pepperFile = join(directory, 'pepper');
  await writeFile(pepperFile, pepper.toString('hex'), { mode: 0o600 });
  const hash = await hashAdminKey(key, pepper);
  const previousHash = process.env.ADMIN_ACCESS_KEY_SCRYPT;
  const previousPepperFile = process.env.ADMIN_ACCESS_KEY_PEPPER_FILE;
  process.env.ADMIN_ACCESS_KEY_SCRYPT = hash;
  process.env.ADMIN_ACCESS_KEY_PEPPER_FILE = pepperFile;
  const { httpServer } = createBackendServer();
  if (previousHash === undefined) delete process.env.ADMIN_ACCESS_KEY_SCRYPT;
  else process.env.ADMIN_ACCESS_KEY_SCRYPT = previousHash;
  if (previousPepperFile === undefined) delete process.env.ADMIN_ACCESS_KEY_PEPPER_FILE;
  else process.env.ADMIN_ACCESS_KEY_PEPPER_FILE = previousPepperFile;

  const listening = once(httpServer, 'listening');
  httpServer.listen(0, '127.0.0.1');
  await listening;
  const address = httpServer.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const clients: Socket[] = [];
  t.after(async () => {
    for (const client of clients) client.disconnect();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  });

  const admin = (path: string, request?: RequestInit) => fetch(baseUrl + '/api/admin' + path, request);
  const jsonHeaders = { 'Content-Type': 'application/json', 'X-Doska-Admin': '1' };
  const login = (accessKey: string) => admin('/login', {
    method: 'POST',
    headers: jsonHeaders,
    body: JSON.stringify({ key: accessKey }),
  });

  assert.equal((await admin('/rooms')).status, 401);
  assert.equal((await login('x'.repeat(43))).status, 401);
  const malformed = await admin('/login', { method: 'POST', headers: jsonHeaders, body: '{' });
  assert.equal(malformed.status, 400);
  assert.deepEqual(await malformed.json(), { message: 'Некорректное тело запроса.' });
  const loggedIn = await login(key);
  assert.equal(loggedIn.status, 204);
  const session = loggedIn.headers.get('set-cookie');
  assert.ok(session);
  assert.match(session, /HttpOnly/);
  assert.match(session, /SameSite=Strict/);
  assert.match(session, /Path=\/api\/admin/);
  const cookie = session.split(';')[0];

  const preflight = await admin('/rooms/test_room', {
    method: 'OPTIONS',
    headers: {
      Origin: 'https://example.com',
      'Access-Control-Request-Method': 'PATCH',
      'Access-Control-Request-Headers': 'X-Doska-Admin',
    },
  });
  assert.equal(preflight.status, 403);
  assert.equal(preflight.headers.get('access-control-allow-origin'), null);

  async function openClient() {
    const client = io(baseUrl, { autoConnect: false, transports: ['websocket'] });
    clients.push(client);
    const connected = waitFor(client, 'connect');
    client.connect();
    await connected;
    return client;
  }

  const first = await openClient();
  const firstState = waitFor(first, 'room-state');
  first.emit('join-room', { roomId: 'test_room', name: 'Анна' });
  await firstState;
  const list = await admin('/rooms', { headers: { Cookie: cookie } });
  assert.equal(list.status, 200);
  assert.equal(list.headers.get('Cache-Control'), 'no-store');
  const { rooms } = await list.json() as { rooms: Array<{ admissionLocked: boolean; participants: Array<{ name: string }> }> };
  assert.equal(rooms[0].admissionLocked, false);
  assert.equal(rooms[0].participants[0].name, 'Анна');

  const setLocked = (admissionLocked: boolean, headers: Record<string, string>) => admin('/rooms/test_room', {
    method: 'PATCH',
    headers,
    body: JSON.stringify({ admissionLocked }),
  });
  assert.equal((await setLocked(true, jsonHeaders)).status, 401);
  assert.equal((await setLocked(true, { Cookie: cookie })).status, 403);
  assert.equal((await setLocked(true, { ...jsonHeaders, Cookie: cookie })).status, 204);

  const second = await openClient();
  const denied = waitFor(second, 'room-error');
  second.emit('join-room', 'test_room');
  assert.match(await denied, /закрыл вход/);

  const stillJoined = waitFor(first, 'room-state');
  first.emit('join-room', 'test_room');
  await stillJoined;

  assert.equal((await setLocked(false, { ...jsonHeaders, Cookie: cookie })).status, 204);
  const admitted = waitFor(second, 'room-state');
  second.emit('join-room', 'test_room');
  await admitted;

  assert.equal((await admin('/logout', { method: 'POST', headers: { ...jsonHeaders, Cookie: cookie } })).status, 204);
  assert.equal((await admin('/rooms', { headers: { Cookie: cookie } })).status, 401);

  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await login('incorrect fixture key')).status, 401);
  }
  const limited = await login(key);
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('retry-after')) > 0);
});

test('legacy keys still work when scrypt is unset, and a broken rotation fails closed', async () => {
  const key = randomBytes(32).toString('base64url');
  const legacy = { ADMIN_ACCESS_KEY_SHA256: createHash('sha256').update(key).digest('hex') };
  assert.equal(await loadAdminKeyVerifier(legacy)?.(key), true);
  assert.equal(loadAdminKeyVerifier({ ...legacy, ADMIN_ACCESS_KEY_SCRYPT: 'invalid' }), null);
});

function waitFor(client: Socket, eventName: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ${eventName}`)), 3000);
    client.once(eventName, (payload) => {
      clearTimeout(timer);
      resolve(payload?.message ?? '');
    });
  });
}
