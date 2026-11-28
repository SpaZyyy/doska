import assert from 'node:assert/strict';
import test from 'node:test';
import { isValidRoomId, sanitizeUserName } from '../shared/protocol';
import { MAX_TERMINAL_ENTRIES, RoomStore } from './roomStore';

test('validates room IDs and sanitizes user names', () => {
  assert.equal(isValidRoomId('abc123XYZ_'), true);
  assert.equal(isValidRoomId('room-42'), true);
  assert.equal(isValidRoomId('ab'), false);
  assert.equal(isValidRoomId('../etc/passwd'), false);
  assert.equal(isValidRoomId('room with spaces'), false);
  assert.equal(isValidRoomId('a'.repeat(40)), false);

  assert.equal(sanitizeUserName('  Анна   Иванова  '), 'Анна Иванова');
  assert.equal(sanitizeUserName('   '), null);
  assert.equal(sanitizeUserName('a'.repeat(40))?.length, 24);
});

test('assigns sequential default names Пользователь 1 / Пользователь 2 and honors saved custom names', () => {
  const store = new RoomStore();

  const first = store.addParticipant('lesson_01', 'sock-1', 'uid-1', null);
  assert.equal(first.participant.name, 'Пользователь 1');

  const second = store.addParticipant('lesson_01', 'sock-2', 'uid-2', null);
  assert.equal(second.participant.name, 'Пользователь 2');
  assert.notEqual(first.participant.color, second.participant.color);

  const third = store.addParticipant('lesson_01', 'sock-3', 'uid-3', 'Алексей');
  assert.equal(third.participant.name, 'Алексей');

  const renamed = store.updateParticipantName('lesson_01', 'sock-1', 'Дмитрий');
  assert.equal(renamed?.name, 'Дмитрий');

  const fourth = store.addParticipant('lesson_01', 'sock-4', 'uid-4', null);
  assert.equal(fourth.participant.name, 'Пользователь 1');
});

test('tracks code updates, board diffs, and remote cursors accurately', () => {
  const store = new RoomStore();

  const { room } = store.addParticipant('lesson_02', 'sock-1');
  assert.equal(room.participants.size, 1);

  store.addParticipant('lesson_02', 'sock-2');
  assert.equal(room.participants.size, 2);

  store.updateCode('lesson_02', 'print("updated")');
  assert.equal(store.getRoom('lesson_02')?.code, 'print("updated")');

  const cursorUpdated = store.updateBoardCursor('lesson_02', 'sock-1', {
    x: 120,
    y: 240,
    pageId: 'page:page',
    visible: true,
    lastActivityTimestamp: 1000,
  });
  assert.deepEqual(cursorUpdated?.boardCursor, {
    x: 120,
    y: 240,
    pageId: 'page:page',
    visible: true,
    lastActivityTimestamp: 1000,
  });

  const editorUpdated = store.updateEditorCursor('lesson_02', 'sock-1', {
    lineNumber: 3,
    column: 7,
  });
  assert.deepEqual(editorUpdated?.editorCursor, { lineNumber: 3, column: 7 });

  store.applyBoardDiff('lesson_02', {
    added: {
      'shape:1': { id: 'shape:1', typeName: 'shape', x: 10, y: 20 },
    },
    updated: {},
    removed: {},
  });
  assert.deepEqual(store.getRoom('lesson_02')?.boardRecords['shape:1'], {
    id: 'shape:1',
    typeName: 'shape',
    x: 10,
    y: 20,
  });

  store.applyBoardDiff('lesson_02', {
    added: {},
    updated: {
      'shape:1': [
        { id: 'shape:1', typeName: 'shape', x: 10, y: 20 },
        { id: 'shape:1', typeName: 'shape', x: 150, y: 240 },
      ],
    },
    removed: {},
  });
  assert.deepEqual(store.getRoom('lesson_02')?.boardRecords['shape:1'], {
    id: 'shape:1',
    typeName: 'shape',
    x: 150,
    y: 240,
  });

  store.applyBoardDiff('lesson_02', {
    added: {},
    updated: {},
    removed: {
      'shape:1': { id: 'shape:1', typeName: 'shape' },
    },
  });
  assert.equal(store.getRoom('lesson_02')?.boardRecords['shape:1'], undefined);

  store.removeParticipant('lesson_02', 'sock-1');
  assert.equal(store.getRoom('lesson_02')?.participants.size, 1);
});

test('bounds terminal history and clears cleanly', () => {
  const store = new RoomStore();
  for (let i = 0; i < MAX_TERMINAL_ENTRIES + 25; i++) {
    store.appendTerminal('room_term', {
      id: `e-${i}`,
      stream: 'stdout',
      text: `line ${i}\n`,
      timestamp: i,
    });
  }

  const room = store.getRoom('room_term')!;
  assert.equal(room.terminal.length, MAX_TERMINAL_ENTRIES);
  assert.equal(room.terminal[0].id, 'e-25');

  store.clearTerminal('room_term');
  assert.equal(room.terminal.length, 0);
});

test('persists synchronized room theme in room state', () => {
  const store = new RoomStore();
  const { room, participant } = store.addParticipant('room_theme', 'sock-1');
  assert.equal(store.serializeRoomState(room, participant).theme, 'dark');

  store.updateTheme('room_theme', 'light');
  assert.equal(store.serializeRoomState(room, participant).theme, 'light');
});
