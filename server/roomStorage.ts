import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, utimesSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isValidRoomId } from '../shared/protocol.ts';
import type { RoomData } from './roomStore.ts';

type SavedRoom = Pick<RoomData,
  'admissionLocked' | 'theme' | 'code' | 'boardRecords' | 'terminal' | 'lastExitCode' | 'lastActivityAt'>;

export function roomStorageDirectory(): string {
  const configured = process.env.PREMIUM_ROOMS_DIR?.trim();
  if (configured) return resolve(configured);
  const moderationFile = process.env.MODERATION_STATE_FILE?.trim();
  return moderationFile
    ? join(dirname(resolve(moderationFile)), 'premium-rooms')
    : resolve('data', 'premium-rooms');
}

export class RoomStorage {
  private readonly savedActivity = new Map<string, number>();
  private readonly pending = new Map<string, RoomData>();
  private readonly writing = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private activeFlush: Promise<void> | undefined;

  constructor(
    private readonly directory: string,
    private readonly idleLimit: (roomId: string) => number | null,
    private readonly saveAssets: (room: RoomData) => void,
    private readonly removeAssets: (roomId: string) => void,
  ) {
    try {
      for (const name of readdirSync(directory)) {
        if (/^[A-Za-z0-9_-]{4,32}\.json\.[a-f0-9]{12}\.tmp$/.test(name)) {
          rmSync(join(directory, name), { force: true });
          continue;
        }
        const roomId = name.endsWith('.json') ? name.slice(0, -5) : '';
        if (isValidRoomId(roomId)) this.savedActivity.set(roomId, statSync(this.filename(roomId)).mtimeMs);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  load(roomId: string): SavedRoom | undefined {
    try {
      const { version, ...room } = JSON.parse(readFileSync(this.filename(roomId), 'utf8')) as SavedRoom & { version: number };
      if (version !== 1) throw new Error('Unsupported saved room format');
      room.lastActivityAt = this.savedActivity.get(roomId) ?? room.lastActivityAt;
      return room;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  queue(room: RoomData): void {
    this.pending.set(room.roomId, room);
    this.schedule();
  }

  isDirty(roomId: string): boolean {
    return this.pending.has(roomId) || this.writing.has(roomId);
  }

  hasSavedRoom(roomId: string): boolean {
    return this.savedActivity.has(roomId);
  }

  refreshActivity(room: RoomData): void {
    if (this.isDirty(room.roomId)) {
      this.queue(room);
      return;
    }
    if (!this.hasSavedRoom(room.roomId)) return;
    const timestamp = new Date(room.lastActivityAt);
    utimesSync(this.filename(room.roomId), timestamp, timestamp);
    this.savedActivity.set(room.roomId, room.lastActivityAt);
  }

  expireRoom(roomId: string, now: number): boolean {
    const savedAt = this.savedActivity.get(roomId);
    const limit = this.idleLimit(roomId);
    if (savedAt === undefined || limit === null || now - savedAt < limit || this.isDirty(roomId)) return false;

    rmSync(this.filename(roomId), { force: true });
    this.savedActivity.delete(roomId);
    this.removeAssets(roomId);
    return true;
  }

  expireRooms(now: number, isOccupied: (roomId: string) => boolean): void {
    for (const roomId of this.savedActivity.keys()) {
      if (!isOccupied(roomId)) this.expireRoom(roomId, now);
    }
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.activeFlush) await this.activeFlush;
    if (this.pending.size === 0) return;
    this.activeFlush = this.writePending();
    try {
      await this.activeFlush;
    } finally {
      this.activeFlush = undefined;
      this.schedule();
    }
  }

  private schedule(): void {
    if (this.timer || this.activeFlush || this.pending.size === 0) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, 500);
    this.timer.unref();
  }

  private async writePending(): Promise<void> {
    const pending = Array.from(this.pending).sort(([first], [second]) =>
      Number(this.idleLimit(second) === null) - Number(this.idleLimit(first) === null),
    );
    for (const [roomId, room] of pending) {
      if (this.pending.get(roomId) !== room) continue;
      this.pending.delete(roomId);
      this.writing.add(roomId);
      try {
        await this.writeRoom(room);
      } catch (error) {
        console.error('Could not save room:', roomId, error);
        this.pending.set(roomId, room);
      } finally {
        this.writing.delete(roomId);
      }
    }
  }

  private filename(roomId: string): string {
    return join(this.directory, roomId + '.json');
  }

  private async writeRoom(room: RoomData): Promise<void> {
    const { roomId, admissionLocked, theme, code, boardRecords, terminal, lastExitCode, lastActivityAt } = room;
    const filename = this.filename(roomId);
    const temporary = filename + '.' + randomBytes(6).toString('hex') + '.tmp';

    this.saveAssets(room);
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const data = JSON.stringify({ version: 1, admissionLocked, theme, code, boardRecords, terminal, lastExitCode, lastActivityAt });
    const handle = await open(temporary, 'wx', 0o600);
    try {
      try {
        await handle.writeFile(data, 'utf8');
        const timestamp = new Date(lastActivityAt);
        await handle.utimes(timestamp, timestamp);
        await handle.sync();
      } finally {
        await handle.close();
      }
      renameSync(temporary, filename);
      this.savedActivity.set(roomId, lastActivityAt);
      const directory = openSync(this.directory, 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
