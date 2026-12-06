export type TerminalStream = 'stdout' | 'stderr' | 'system';
export type RoomTheme = 'dark' | 'light';

export interface TerminalEntry {
  id: string;
  stream: TerminalStream;
  text: string;
  timestamp: number;
}

export const BOARD_ASSET_PREFIX = '/api/board-assets/';
export const BOARD_RASTER_IMAGE_TYPES: ReadonlySet<string> = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/apng', 'image/avif',
]);

export interface BoardImagePreview {
  src: string;
  dataUrl: string;
}


export interface BoardRecordsDiff {
  added: Record<string, unknown>;
  updated: Record<string, [unknown, unknown]>;
  removed: Record<string, unknown>;
}

export type PointerSurface = 'board' | 'editor';

export interface BoardCursorState {
  surface?: PointerSurface;
  sampleTime?: number;
  x: number;
  y: number;
  pageId: string;
  visible: boolean;
  lastActivityTimestamp: number;
}

export interface EditorSelectionRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface EditorCursorState {
  lineNumber: number;
  column: number;
  selections?: EditorSelectionRange[];
}

export interface RoomParticipant {
  socketId: string;
  userId: string;
  name: string;
  color: string;
  boardCursor: BoardCursorState | null;
  editorCursor: EditorCursorState | null;
}

export const ROOM_PERMISSIONS = ['draw', 'editCode', 'runCode'] as const;
export type RoomPermission = typeof ROOM_PERMISSIONS[number];
export type RoomPermissions = Record<RoomPermission, boolean>;
export const DEFAULT_ROOM_PERMISSIONS: RoomPermissions = { draw: true, editCode: true, runCode: true };

export interface AdminParticipantSummary {
  userId: string;
  name: string;
  connectionCount: number;
  permissions: RoomPermissions;
}

export interface AdminRoomSummary {
  roomId: string;
  hasRoom: boolean;
  premium: boolean;
  admissionLocked: boolean;
  isRunning: boolean;
  lastActivityAt: number;
  participants: AdminParticipantSummary[];
}

export interface AdminBan {
  userId: string;
  name: string;
  bannedAt: number;
}

export interface RoomStatePayload {
  roomId: string;
  theme: RoomTheme;
  code: string;
  boardRecords: Record<string, unknown>;
  boardPreviews?: BoardImagePreview[];
  boardUploadToken?: string | null;
  snapshotRevision?: string;
  reuseBootstrap?: boolean;
  terminal: TerminalEntry[];
  isRunning: boolean;
  lastExitCode: number | null;
  participantCount: number;
  self: RoomParticipant;
  permissions?: RoomPermissions;
  premium?: boolean;
  participants: RoomParticipant[];
}

export type RoomBootstrap = Pick<RoomStatePayload,
  'roomId' | 'theme' | 'code' | 'boardRecords' | 'terminal' | 'isRunning' | 'lastExitCode' | 'premium' | 'snapshotRevision'>;

export interface ThemeChangePayload {
  roomId: string;
  theme: RoomTheme;
}

export interface TerminalOutputPayload {
  roomId: string;
  entry: TerminalEntry;
}

export interface ExecutionStartedPayload {
  roomId: string;
  startedAt: number;
}

export interface ExecutionFinishedPayload {
  roomId: string;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
  timeoutMs?: number;
  maxOutputBytes?: number;
}

export interface RoomUsersPayload {
  roomId: string;
  participantCount: number;
  participants: RoomParticipant[];
}

export interface BoardCursorBroadcast {
  roomId: string;
  socketId: string;
  userId: string;
  name: string;
  color: string;
  cursor: BoardCursorState;
}

export interface EditorCursorBroadcast {
  roomId: string;
  socketId: string;
  userId: string;
  name: string;
  color: string;
  cursor: EditorCursorState | null;
}

export const PARTICIPANT_COLORS = [
  '#0EA5E9', // Синий
  '#10B981', // Зелёный
  '#EC4899', // Розовый
  '#F59E0B', // Янтарный
  '#8B5CF6', // Фиолетовый
  '#F97316', // Оранжевый
  '#14B8A6', // Бирюзовый
  '#EF4444', // Красный
] as const;

export const DEFAULT_PYTHON_CODE = `def fibonacci(n: int) -> list[int]:
    seq = [0, 1]
    for _ in range(2, n):
        seq.append(seq[-1] + seq[-2])
    return seq[:n]

result = fibonacci(10)
print("Первые 10 чисел Фибоначчи:")
print(result)
print(f"Сумма последовательности: {sum(result)}")
`;

export const ROOM_ID_PATTERN = /^[A-Za-z0-9_-]{4,32}$/;
export const MAX_USER_NAME_LENGTH = 24;

export function isValidRoomId(value: unknown): value is string {
  return typeof value === 'string' && ROOM_ID_PATTERN.test(value);
}

export function isValidTheme(value: unknown): value is RoomTheme {
  return value === 'dark' || value === 'light';
}

export function sanitizeUserName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/\s+/g, ' ').trim().slice(0, MAX_USER_NAME_LENGTH);
  return cleaned.length > 0 ? cleaned : null;
}
