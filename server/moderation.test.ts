import assert from 'node:assert/strict';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_ROOM_PERMISSIONS } from '../shared/protocol.ts';
import { ModerationStore } from './moderation.ts';

test('moderation, signed browser identities and premium rooms survive a restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'doska-moderation-'));
  const before = process.env.MODERATION_STATE_FILE;
  const filename = join(directory, 'moderation.json');
  process.env.MODERATION_STATE_FILE = filename;
  t.after(async () => {
    if (before === undefined) delete process.env.MODERATION_STATE_FILE;
    else process.env.MODERATION_STATE_FILE = before;
    await rm(directory, { recursive: true, force: true });
  });

  const first = new ModerationStore();
  const id = first.createParticipantId();
  const other = first.createParticipantId();
  const cookie = first.identityCookie(id).split(';')[0];
  assert.equal(first.readIdentity(cookie), id);
  assert.equal(first.readIdentity(cookie.replace(id, other)), null);

  first.changePermission('test_room', id, 'Гость', 'draw', false);
  first.changePermission('test_room', id, 'Гость', 'runCode', false);
  first.ban(id, 'Гость');
  first.setPremiumRoom('premium_lesson', true);
  assert.equal((await stat(filename)).mode & 0o777, 0o600);

  const second = new ModerationStore();
  assert.equal(second.readIdentity(cookie), id);
  assert.equal(second.isBanned(id), true);
  assert.equal(second.isBanned(other), false);
  assert.deepEqual(second.listPremiumRooms(), ['premium_lesson']);
  assert.deepEqual(second.permissionsFor('test_room', id), { draw: false, editCode: true, runCode: false });
  assert.deepEqual(second.permissionsFor('other_room', id), DEFAULT_ROOM_PERMISSIONS);
  assert.equal(second.unban(id), true);
  second.setPremiumRoom('premium_lesson', false);
  second.changePermission('test_room', id, 'Гость', 'draw', true);
  second.changePermission('test_room', id, 'Гость', 'runCode', true);

  const third = new ModerationStore();
  assert.equal(third.isBanned(id), false);
  assert.deepEqual(third.listRestrictions(), []);
  assert.equal(third.isPremiumRoom('premium_lesson'), false);
});
