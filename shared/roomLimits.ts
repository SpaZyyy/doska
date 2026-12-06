const KiB = 1024;
const MiB = KiB * KiB;
const hour = 60 * 60 * 1000;

export interface RoomLimits {
  imageBytes: number;
  roomImageBytes: number;
  boardBytes: number;
  boardUpdateBytes: number;
  boardRecords: number;
  shapesPerPage: number;
  pages: number;
  filesPerPaste: number;
  codeBytes: number;
  executionMs: number;
  pythonMemoryBytes: number;
  outputBytes: number;
  terminalEntries: number;
  editorSelections: number;
  idleMs: number | null;
}

export const STANDARD_IDLE_MS = 7 * 24 * hour;

export const STANDARD_ROOM_LIMITS: Readonly<RoomLimits> = {
  imageBytes: 10 * MiB,
  roomImageBytes: 64 * MiB,
  boardBytes: 16 * MiB,
  boardUpdateBytes: 10 * MiB,
  boardRecords: 5000,
  shapesPerPage: 4000,
  pages: 40,
  filesPerPaste: 100,
  codeBytes: 100 * KiB,
  executionMs: 10_000,
  pythonMemoryBytes: 64 * MiB,
  outputBytes: 50 * KiB,
  terminalEntries: 400,
  editorSelections: 32,
  idleMs: STANDARD_IDLE_MS,
};

export const PREMIUM_ROOM_LIMITS: Readonly<RoomLimits> = {
  imageBytes: 40 * MiB,
  roomImageBytes: 256 * MiB,
  boardBytes: 48 * MiB,
  boardUpdateBytes: 20 * MiB,
  boardRecords: 20_000,
  shapesPerPage: 16_000,
  pages: 160,
  filesPerPaste: 400,
  codeBytes: 500 * KiB,
  executionMs: 45_000,
  pythonMemoryBytes: 128 * MiB,
  outputBytes: 256 * KiB,
  terminalEntries: 1600,
  editorSelections: 128,
  idleMs: null,
};

export function roomLimits(premium: boolean): Readonly<RoomLimits> {
  return premium ? PREMIUM_ROOM_LIMITS : STANDARD_ROOM_LIMITS;
}
