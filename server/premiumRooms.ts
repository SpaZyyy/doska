import { randomBytes } from 'node:crypto';
import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import type { RoomData } from './roomStore.ts';

type SavedRoom = Pick<RoomData,
  'admissionLocked' | 'theme' | 'code' | 'boardRecords' | 'terminal' | 'lastExitCode' | 'lastActivityAt'>;

export function premiumStorageDirectory(): string {
  const configured = process.env.PREMIUM_ROOMS_DIR?.trim();
  if (configured) return resolve(configured);
  const moderationFile = process.env.MODERATION_STATE_FILE?.trim();
  return moderationFile
    ? join(dirname(resolve(moderationFile)), 'premium-rooms')
    : resolve('data', 'premium-rooms');
}

export class PremiumRoomStorage {
  private readonly pending = new Map<string, RoomData>();
  private readonly writing = new Set<string>();
  private timer: NodeJS.Timeout | undefined;
  private activeFlush: Promise<void> | undefined;

  constructor(
    private readonly directory: string,
    private readonly isPremium: (roomId: string) => boolean,
    private readonly saveAssets: (room: RoomData) => void,
    private readonly removeAssets: (roomId: string) => void,
  ) {
    try {
      for (const name of readdirSync(directory)) {
        if (/^[A-Za-z0-9_-]{4,32}\.json\.[a-f0-9]{12}\.tmp$/.test(name)) {
          rmSync(join(directory, name), { force: true });
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }

  load(roomId: string): SavedRoom | undefined {
    try {
      const { version, ...room } = JSON.parse(readFileSync(this.filename(roomId), 'utf8')) as SavedRoom & { version: number };
      if (version !== 1) throw new Error('Unsupported premium room format');
      return room;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
  }

  queue(room: RoomData): void {
    if (!this.isPremium(room.roomId)) return;
    this.pending.set(room.roomId, room);
    this.schedule();
  }

  isDirty(roomId: string): boolean {
    return this.pending.has(roomId) || this.writing.has(roomId);
  }

  remove(roomId: string): void {
    rmSync(this.filename(roomId), { force: true });
    this.pending.delete(roomId);
    this.removeAssets(roomId);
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
    for (const [roomId, room] of Array.from(this.pending)) {
      if (this.pending.get(roomId) !== room) continue;
      this.pending.delete(roomId);
      this.writing.add(roomId);
      try {
        if (this.isPremium(roomId)) await this.writeRoom(room);
      } catch (error) {
        console.error('Could not save premium room:', roomId, error);
        if (this.isPremium(roomId)) this.pending.set(roomId, room);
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
        await handle.sync();
      } finally {
        await handle.close();
      }
      if (this.isPremium(roomId)) {
        renameSync(temporary, filename);
        const directory = openSync(this.directory, 'r');
        try {
          fsyncSync(directory);
        } finally {
          closeSync(directory);
        }
      }
    } finally {
      await rm(temporary, { force: true });
    }
  }
}
