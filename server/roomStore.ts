import {
  DEFAULT_PYTHON_CODE,
  PARTICIPANT_COLORS,
  sanitizeUserName,
  type BoardCursorState,
  type BoardRecordsDiff,
  type EditorCursorState,
  type RoomParticipant,
  type RoomStatePayload,
  type RoomTheme,
  type TerminalEntry,
} from '../shared/protocol.ts';
import type { PythonExecutionHandle } from './pythonRunner.ts';

export const MAX_TERMINAL_ENTRIES = 400;
export const MAX_BOARD_RECORDS = 5000;
const ROOM_IDLE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours

export interface RoomData {
  roomId: string;
  theme: RoomTheme;
  code: string;
  boardRecords: Record<string, unknown>;
  terminal: TerminalEntry[];
  isRunning: boolean;
  lastExitCode: number | null;
  activeRun: PythonExecutionHandle | null;
  participants: Map<string, RoomParticipant>;
  lastActivityAt: number;
}

export class RoomStore {
  private readonly rooms = new Map<string, RoomData>();

  getOrCreateRoom(roomId: string): RoomData {
    let room = this.rooms.get(roomId);
    if (!room) {
      room = {
        roomId,
        theme: 'dark',
        code: DEFAULT_PYTHON_CODE,
        boardRecords: {},
        terminal: [],
        isRunning: false,
        lastExitCode: null,
        activeRun: null,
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
      const sanitized = sanitizeUserName(preferredName);
      if (sanitized) existing.name = sanitized;
      room.lastActivityAt = Date.now();
      return { room, participant: existing };
    }

    const sanitizedName = sanitizeUserName(preferredName);
    const participant: RoomParticipant = {
      socketId,
      userId:
        typeof userId === 'string' && /^[A-Za-z0-9_-]{4,40}$/.test(userId) ? userId : socketId,
      name: sanitizedName ?? this.pickNextDefaultName(room),
      color: this.pickNextColor(room),
      boardCursor: null,
      editorCursor: null,
    };

    room.participants.set(socketId, participant);
    room.lastActivityAt = Date.now();
    return { room, participant };
  }

  removeParticipant(roomId: string, socketId: string): RoomData | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;
    room.participants.delete(socketId);
    room.lastActivityAt = Date.now();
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

    participant.name = sanitized;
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
  }

  applyBoardDiff(roomId: string, diff: BoardRecordsDiff): boolean {
    const room = this.getOrCreateRoom(roomId);
    room.lastActivityAt = Date.now();

    if (diff.added && typeof diff.added === 'object') {
      for (const [id, record] of Object.entries(diff.added)) {
        if (Object.keys(room.boardRecords).length >= MAX_BOARD_RECORDS) break;
        if (isDocumentRecord(record)) {
          room.boardRecords[id] = record;
        }
      }
    }

    if (diff.updated && typeof diff.updated === 'object') {
      for (const [id, pair] of Object.entries(diff.updated)) {
        if (Array.isArray(pair) && pair.length === 2 && isDocumentRecord(pair[1])) {
          room.boardRecords[id] = pair[1];
        }
      }
    }

    if (diff.removed && typeof diff.removed === 'object') {
      for (const id of Object.keys(diff.removed)) {
        delete room.boardRecords[id];
      }
    }

    return true;
  }

  appendTerminal(roomId: string, entry: TerminalEntry): void {
    const room = this.getOrCreateRoom(roomId);
    room.terminal.push(entry);
    if (room.terminal.length > MAX_TERMINAL_ENTRIES) {
      room.terminal.splice(0, room.terminal.length - MAX_TERMINAL_ENTRIES);
    }
    room.lastActivityAt = Date.now();
  }

  clearTerminal(roomId: string): void {
    const room = this.getOrCreateRoom(roomId);
    room.terminal = [];
    room.lastExitCode = null;
    room.lastActivityAt = Date.now();
  }

  updateTheme(roomId: string, theme: RoomTheme): RoomTheme {
    const room = this.getOrCreateRoom(roomId);
    room.theme = theme;
    room.lastActivityAt = Date.now();
    return room.theme;
  }

  getParticipantsList(room: RoomData): RoomParticipant[] {
    return Array.from(room.participants.values());
  }

  serializeRoomState(room: RoomData, self: RoomParticipant): RoomStatePayload {
    return {
      roomId: room.roomId,
      theme: room.theme,
      code: room.code,
      boardRecords: room.boardRecords,
      terminal: room.terminal,
      isRunning: room.isRunning,
      lastExitCode: room.lastExitCode,
      participantCount: room.participants.size,
      self,
      participants: this.getParticipantsList(room),
    };
  }

  pruneIdleRooms(now = Date.now()): number {
    let pruned = 0;
    for (const [roomId, room] of this.rooms.entries()) {
      if (room.participants.size === 0 && !room.isRunning && now - room.lastActivityAt > ROOM_IDLE_TTL_MS) {
        this.rooms.delete(roomId);
        pruned++;
      }
    }
    return pruned;
  }
}

function isDocumentRecord(record: unknown): record is Record<string, unknown> {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return false;
  const r = record as Record<string, unknown>;
  return typeof r.id === 'string' && typeof r.typeName === 'string';
}
