import assert from 'node:assert/strict';
import { PageRecordType, type TLPage } from '@tldraw/tlschema';
import test from 'node:test';
import { isValidRoomId, sanitizeUserName } from '../shared/protocol';
import { MAX_BOARD_RECORDS, MAX_TERMINAL_ENTRIES, RoomStore } from './roomStore';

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

  const page = PageRecordType.create({ id: PageRecordType.createId('original'), name: 'Page 1', index: 'a1' as TLPage['index'] });
  const updatedPage = { ...page, name: 'Page 2' };

  store.applyBoardDiff('lesson_02', { added: { [page.id]: page } });
  assert.deepEqual(room.boardRecords[page.id], page);

  store.applyBoardDiff('lesson_02', { updated: { [page.id]: [page, updatedPage] } });
  assert.deepEqual(room.boardRecords[page.id], updatedPage);

  store.applyBoardDiff('lesson_02', { removed: { [page.id]: updatedPage } });
  assert.equal(room.boardRecords[page.id], undefined);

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

test('forwards only accepted document records and bounds additions sent as updates', () => {
  const store = new RoomStore();
  const { room } = store.addParticipant('room_board', 'sock-1');
  const page = PageRecordType.create({ id: PageRecordType.createId('valid'), name: 'Page', index: 'a1' as TLPage['index'] });
  const invalidPage = { ...page, id: PageRecordType.createId('invalid'), name: 123 };
  const diff = store.applyBoardDiff(room.roomId, {
    added: { [page.id]: page, [invalidPage.id]: invalidPage, 'page:mismatch': page },
  });
  assert.deepEqual(diff?.added, { [page.id]: page });
  assert.deepEqual(room.boardRecords, { [page.id]: page });

  const added = Object.fromEntries(Array.from({ length: MAX_BOARD_RECORDS - 1 }, (_, index) => {
    const record = { ...page, id: PageRecordType.createId(String(index)) };
    return [record.id, record];
  }));
  store.applyBoardDiff(room.roomId, { added });
  const changedPage = { ...page, name: 'Renamed' };
  const extraPage = { ...page, id: PageRecordType.createId('extra') };
  const update = store.applyBoardDiff(room.roomId, {
    updated: { [page.id]: [page, changedPage], [extraPage.id]: [extraPage, extraPage] },
  });
  assert.deepEqual(update?.updated, { [page.id]: [page, changedPage] });
  assert.equal(Object.keys(room.boardRecords).length, MAX_BOARD_RECORDS);
});

test('a delayed hide from the previous pane does not clear the active pointer', () => {
  const store = new RoomStore();
  const { room, participant } = store.addParticipant('room_pointer', 'sock-1');
  const board = { x: 100, y: 200, pageId: 'page:page', visible: true, lastActivityTimestamp: 1000 };
  const editor = { ...board, surface: 'editor' as const, pageId: 'editor', x: 0.2, y: 0.5 };
  store.updateBoardCursor(room.roomId, participant.socketId, editor);
  assert.equal(store.updateBoardCursor(room.roomId, participant.socketId, { ...board, visible: false }), null);
  assert.deepEqual(participant.boardCursor, editor);
});

test('tabs of the same browser profile share the participant name in a room', () => {
  const store = new RoomStore();
  const first = store.addParticipant('profile_room', 'first_socket', 'same_profile', 'Женя').participant;
  const second = store.addParticipant('profile_room', 'other_socket', 'same_profile').participant;
  assert.equal(second.name, 'Женя');

  store.updateParticipantName('profile_room', first.socketId, 'Евгений');
  assert.equal(second.name, 'Евгений');
});
