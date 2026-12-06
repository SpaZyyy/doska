import { randomUUID } from 'node:crypto';
import { createTLSchema, type TLRecord } from '@tldraw/tlschema';
import {
  DEFAULT_PYTHON_CODE,
  PARTICIPANT_COLORS,
  sanitizeUserName,
  type BoardCursorState,
  type BoardRecordsDiff,
  type EditorCursorState,
  type RoomBootstrap,
  type RoomParticipant,
  type RoomStatePayload,
  type RoomTheme,
  type TerminalEntry,
} from '../shared/protocol.ts';
import { roomLimits, STANDARD_ROOM_LIMITS } from '../shared/roomLimits.ts';
import type { RoomStorage } from './roomStorage.ts';
import type { PythonExecutionHandle } from './pythonRunner.ts';

export const MAX_TERMINAL_ENTRIES = STANDARD_ROOM_LIMITS.terminalEntries;
export const MAX_BOARD_RECORDS = STANDARD_ROOM_LIMITS.boardRecords;
const IN_MEMORY_IDLE_MS = 30 * 60 * 1000;
const MAX_TOTAL_BOARD_BYTES = 160 * 1024 * 1024;
const BOARD_RECORD_TYPES = createTLSchema().types;
const snapshotEpoch = randomUUID();
let nextSnapshot = 0;

export interface RoomData {
  roomId: string;
  snapshotRevision: string;
  admissionLocked: boolean;
  theme: RoomTheme;
  code: string;
  boardRecords: Record<string, TLRecord>;
  boardRecordSizes: Map<string, number>;
  boardBytes: number;
  terminal: TerminalEntry[];
  isRunning: boolean;
  lastExitCode: number | null;
  activeRun: PythonExecutionHandle | null;
  activeRunUserId: string | null;
  participants: Map<string, RoomParticipant>;
  lastActivityAt: number;
}

export class RoomStore {
  private readonly rooms = new Map<string, RoomData>();
  private totalBoardBytes = 0;

  constructor(
    private readonly isPremium: (roomId: string) => boolean = () => false,
    private readonly storage?: RoomStorage,
  ) {}

  restoreRoom(roomId: string): RoomData | undefined {
    const cached = this.getRoom(roomId);
    if (cached && (cached.participants.size || cached.isRunning)) return cached;
    if (this.storage?.expireRoom(roomId, Date.now())) {
      if (cached) this.evict(cached);
      return;
    }
    if (cached || !this.storage?.hasSavedRoom(roomId)) return cached;
    const saved = this.storage.load(roomId);
    if (!saved) return;

    const recordSizes = new Map(Object.entries(saved.boardRecords).map(([id, record]) =>
      [id, Buffer.byteLength(JSON.stringify(record), 'utf8')],
    ));
    const boardBytes = Array.from(recordSizes.values()).reduce((sum, size) => sum + size, 0);
    if (!this.isPremium(roomId) && this.totalBoardBytes + boardBytes > MAX_TOTAL_BOARD_BYTES) {
      this.pruneIdleRooms(Date.now(), true);
      if (this.totalBoardBytes + boardBytes > MAX_TOTAL_BOARD_BYTES) {
        throw new Error('Insufficient memory to open a saved room');
      }
    }

    const room = this.getOrCreateRoom(roomId);
    Object.assign(room, saved, { boardRecordSizes: recordSizes, boardBytes });
    this.totalBoardBytes += boardBytes;
    return room;
  }

  roomPremiumChanged(roomId: string): void {
    const room = this.getRoom(roomId);
    if (room) {
      room.snapshotRevision = snapshotEpoch + '-' + ++nextSnapshot;
      this.refreshActivity(room);
    }
  }

  refreshOccupiedRooms(): void {
    for (const room of this.rooms.values()) {
      if (room.participants.size) this.refreshActivity(room);
    }
  }

  private refreshActivity(room: RoomData): void {
    room.lastActivityAt = Date.now();
    try {
      this.storage?.refreshActivity(room);
    } catch (error) {
      console.error('Could not refresh a saved room:', room.roomId, error);
    }
  }

  persistRoom(roomId: string): void {
    const room = this.getRoom(roomId);
    if (room) this.saveContent(room);
  }

  private saveContent(room: RoomData): void {
    room.snapshotRevision = snapshotEpoch + '-' + ++nextSnapshot;
    this.storage?.queue(room);
  }

  async settleRuns(): Promise<void> {
    const runs = this.listRooms().flatMap((room) => room.activeRun ? [room.activeRun] : []);
    for (const run of runs) run.cancel();
    await Promise.allSettled(runs.map((run) => run.done));
  }

  limitsFor(roomId: string) {
    return roomLimits(this.isPremium(roomId));
  }

  getOrCreateRoom(roomId: string): RoomData {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        roomId,
        snapshotRevision: snapshotEpoch + '-' + ++nextSnapshot,
        admissionLocked: false,
        theme: 'dark',
        code: DEFAULT_PYTHON_CODE,
        boardRecords: {},
        boardRecordSizes: new Map(),
        boardBytes: 0,
        terminal: [],
        isRunning: false,
        lastExitCode: null,
        activeRun: null,
        activeRunUserId: null,
        participants: new Map<string, RoomParticipant>(),
        lastActivityAt: Date.now(),
      };
      this.rooms.set(roomId, room);
    }
    room.lastActivityAt = Date.now();
    return room;
  }

  getRoom(roomId: string): RoomData | undefined {
    return this.rooms.get(roomId);
  }

  private pickNextDefaultName(room: RoomData): string {
    const usedNames = new Set<string>();
    for (const participant of room.participants.values()) {
      usedNames.add(participant.name.toLowerCase());
    }
    let idx = 1;
    while (usedNames.has(`пользователь ${idx}`)) {
      idx++;
    }
    return `Пользователь ${idx}`;
  }

  private pickNextColor(room: RoomData): string {
    const usedColors = new Set<string>();
    for (const participant of room.participants.values()) {
      usedColors.add(participant.color);
    }
    const available = PARTICIPANT_COLORS.find((color) => !usedColors.has(color));
    if (available) return available;
    return PARTICIPANT_COLORS[room.participants.size % PARTICIPANT_COLORS.length];
  }

  addParticipant(
    roomId: string,
    socketId: string,
    userId?: string,
    preferredName?: string | null
  ): { room: RoomData; participant: RoomParticipant } {
    const room = this.getOrCreateRoom(roomId);
    const existing = room.participants.get(socketId);
    if (existing) {
      this.updateParticipantName(roomId, socketId, preferredName);
      this.refreshActivity(room);
      return { room, participant: existing };
    }

    const profileId = typeof userId === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(userId) ? userId : socketId;
    const profileName = Array.from(room.participants.values()).find((peer) => peer.userId === profileId)?.name;
    const participant: RoomParticipant = {
      socketId,
      userId: profileId,
      name: profileName ?? sanitizeUserName(preferredName) ?? this.pickNextDefaultName(room),
      color: this.pickNextColor(room),
      boardCursor: null,
      editorCursor: null,
    };

    room.participants.set(socketId, participant);
    this.refreshActivity(room);
    return { room, participant };
  }

  removeParticipant(roomId: string, socketId: string): RoomData | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    room.participants.delete(socketId);
    this.refreshActivity(room);
    return room;
  }

  updateParticipantName(
    roomId: string,
    socketId: string,
    rawName: unknown
  ): RoomParticipant | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const participant = room.participants.get(socketId);
    if (!participant) return null;

    const sanitized = sanitizeUserName(rawName);
    if (!sanitized) return null;

    for (const peer of room.participants.values()) {
      if (peer.userId === participant.userId) peer.name = sanitized;
    }
    room.lastActivityAt = Date.now();
    return participant;
  }

  updateBoardCursor(
    roomId: string,
    socketId: string,
    cursor: BoardCursorState
  ): RoomParticipant | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const participant = room.participants.get(socketId);
    if (!participant) return null;

    const previous = participant.boardCursor;
    if (!cursor.visible && previous?.visible &&
      (cursor.surface ?? 'board') !== (previous.surface ?? 'board')) return null;

    participant.boardCursor = cursor;
    room.lastActivityAt = Date.now();
    return participant;
  }

  updateEditorCursor(
    roomId: string,
    socketId: string,
    cursor: EditorCursorState | null
  ): RoomParticipant | null {
    const room = this.rooms.get(roomId);
    if (!room) return null;
    const participant = room.participants.get(socketId);
    if (!participant) return null;

    participant.editorCursor = cursor;
    room.lastActivityAt = Date.now();
    return participant;
  }

  updateCode(roomId: string, code: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.code = code;
    room.lastActivityAt = Date.now();
    this.saveContent(room);
  }

  applyBoardDiff(roomId: string, input: unknown): BoardRecordsDiff | null {
    if (!isRecordMap(input)) return null;

    const room = this.getOrCreateRoom(roomId);
    const limits = this.limitsFor(roomId);
    const accepted: BoardRecordsDiff = { added: {}, updated: {}, removed: {} };

    if (isRecordMap(input.removed)) {
      for (const [id, record] of Object.entries(input.removed)) {
        const previous = room.boardRecords[id];
        if (!isDocumentRecord(id, record)) continue;

        const removedSize = room.boardRecordSizes.get(id) ?? 0;
        room.boardBytes -= removedSize;
        this.totalBoardBytes -= removedSize;
        room.boardRecordSizes.delete(id);
        delete room.boardRecords[id];
        accepted.removed[id] = previous ?? record;
      }
    }

    const upsert = (id: string, record: unknown) => {
      if (Object.hasOwn(accepted.removed, id) || !isDocumentRecord(id, record)) return;
      const previous = room.boardRecords[id];
      if (!previous && room.boardRecordSizes.size >= limits.boardRecords) return;

      const size = Buffer.byteLength(JSON.stringify(record), 'utf8');
      const addedBytes = size - (room.boardRecordSizes.get(id) ?? 0);
      if (addedBytes > 0 && (room.boardBytes + addedBytes > limits.boardBytes ||
          (!this.isPremium(roomId) && this.totalBoardBytes + addedBytes > MAX_TOTAL_BOARD_BYTES))) return;

      room.boardRecords[id] = record;
      room.boardRecordSizes.set(id, size);
      room.boardBytes += addedBytes;
      this.totalBoardBytes += addedBytes;
      if (previous && !Object.hasOwn(accepted.added, id)) {
        accepted.updated[id] = [previous, record];
      } else {
        accepted.added[id] = record;
      }
    };

    if (isRecordMap(input.added)) {
      for (const [id, record] of Object.entries(input.added)) upsert(id, record);
    }
    if (isRecordMap(input.updated)) {
      for (const [id, pair] of Object.entries(input.updated)) {
        if (Array.isArray(pair) && pair.length === 2) upsert(id, pair[1]);
      }
    }

    const hasChanges = Object.values(accepted).some((records) => Object.keys(records).length > 0);
    if (hasChanges) this.saveContent(room);
    return hasChanges ? accepted : null;
  }

  appendTerminal(roomId: string, entry: TerminalEntry): void {
    const room = this.getOrCreateRoom(roomId);
    room.terminal.push(entry);
    const limit = this.limitsFor(roomId).terminalEntries;
    if (room.terminal.length > limit) {
      room.terminal.splice(0, room.terminal.length - limit);
    }
    room.lastActivityAt = Date.now();
    this.saveContent(room);
  }

  clearTerminal(roomId: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.terminal = [];
    room.lastExitCode = null;
    room.lastActivityAt = Date.now();
    this.saveContent(room);
  }

  updateTheme(roomId: string, theme: RoomTheme): RoomTheme {
    const room = this.getOrCreateRoom(roomId);
    room.theme = theme;
    room.lastActivityAt = Date.now();
    this.saveContent(room);
    return room.theme;
  }

  getParticipantsList(room: RoomData): RoomParticipant[] {
    return Array.from(room.participants.values());
  }

  serializeRoomContent(room: RoomData): RoomBootstrap {
    return {
      roomId: room.roomId,
      snapshotRevision: room.snapshotRevision,
      theme: room.theme,
      code: room.code,
      boardRecords: room.boardRecords,
      terminal: room.terminal,
      isRunning: room.isRunning,
      lastExitCode: room.lastExitCode,
      premium: this.isPremium(room.roomId),
    };
  }

  serializeRoomState(room: RoomData, self: RoomParticipant): RoomStatePayload {
    return {
      ...this.serializeRoomContent(room),
      participantCount: room.participants.size,
      self,
      participants: this.getParticipantsList(room),
    };
  }

  listRooms(): RoomData[] {
    return Array.from(this.rooms.values());
  }

  setAdmissionLocked(roomId: string, admissionLocked: boolean): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    room.admissionLocked = admissionLocked;
    room.lastActivityAt = Date.now();
    this.storage?.queue(room);
    return true;
  }

  pruneIdleRooms(now = Date.now(), underMemoryPressure = false): number {
    this.storage?.expireRooms(now, (roomId) => {
      const room = this.getRoom(roomId);
      return !!room && (room.participants.size > 0 || room.isRunning);
    });

    let pruned = 0;
    for (const [roomId, room] of this.rooms) {
      if (room.participants.size || room.isRunning || this.storage?.isDirty(roomId)) continue;
      const limit = this.storage ? IN_MEMORY_IDLE_MS : this.limitsFor(roomId).idleMs;
      if (limit === null || (!underMemoryPressure && now - room.lastActivityAt < limit)) continue;
      this.evict(room);
      pruned++;
    }
    return pruned;
  }

  private evict(room: RoomData): void {
    this.totalBoardBytes -= room.boardBytes;
    this.rooms.delete(room.roomId);
  }
}

function isRecordMap(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDocumentRecord(id: string, value: unknown): value is TLRecord {
  if (!isRecordMap(value) || value.id !== id || typeof value.typeName !== 'string') return false;
  if (!Object.hasOwn(BOARD_RECORD_TYPES, value.typeName)) return false;

  const type = BOARD_RECORD_TYPES[value.typeName as TLRecord['typeName']];
  if (type.scope !== 'document') return false;
  try {
    type.validate(value as unknown as TLRecord);
    return true;
  } catch {
    return false;
  }
}
