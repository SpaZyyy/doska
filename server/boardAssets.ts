import { createHash, randomBytes } from 'node:crypto';
import {
  closeSync, constants, copyFileSync, fsyncSync, linkSync, mkdirSync, mkdtempSync,
  openSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import express from 'express';
import { BOARD_ASSET_PREFIX, BOARD_RASTER_IMAGE_TYPES, isValidRoomId } from '../shared/protocol.ts';
import { STANDARD_ROOM_LIMITS, type RoomLimits } from '../shared/roomLimits.ts';

const MEDIA_TYPES = new Set([
  ...BOARD_RASTER_IMAGE_TYPES, 'image/svg+xml',
  'video/mp4', 'video/webm', 'video/quicktime',
]);
const MAX_TOTAL_BYTES = 1024 ** 3;
const MAX_FILES = 4096;
const MAX_PARALLEL_UPLOADS = 4;
const MEDIA_ID = /^[a-f0-9]{32}$/;

function storageRoot(): string {
  const configuredDirectory = process.env.BOARD_ASSET_TMP_DIR?.trim();
  if (configuredDirectory) return resolve(configuredDirectory);
  const moderationFile = process.env.MODERATION_STATE_FILE?.trim();
  return moderationFile ? dirname(resolve(moderationFile)) : tmpdir();
}

interface BoardAsset {
  size: number;
  mediaType: string;
  hash: string;
  rooms: Set<string>;
  archivedRooms: Set<string>;
  path: string;
}

export class BoardAssets {
  private readonly files = new Map<string, BoardAsset>();
  private readonly uploaders = new Map<string, (roomId: string) => boolean>();
  private directory: string | null = null;
  private totalBytes = 0;
  private standardUploads = 0;
  private priorityUploads = 0;
  private priorityIdle: Promise<void> | undefined;
  private finishPriority?: () => void;

  constructor(
    private readonly limitsFor: (roomId: string) => Readonly<RoomLimits> = () => STANDARD_ROOM_LIMITS,
    private readonly archive?: { directory: string; hasSavedRoom: (roomId: string) => boolean },
  ) {
    this.loadArchivedFiles();
  }

  allowUploads(canUpload: (roomId: string) => boolean): string {
    const token = randomBytes(32).toString('base64url');
    this.uploaders.set(token, canUpload);
    return token;
  }

  revokeUploads(token: string): void {
    this.uploaders.delete(token);
  }

  retain(roomId: string, src: string | null): void {
    if (!src?.startsWith(BOARD_ASSET_PREFIX)) return;
    this.files.get(src.slice(BOARD_ASSET_PREFIX.length))?.rooms.add(roomId);
  }

  private startUpload(priority: boolean): () => void {
    if (!priority) {
      this.standardUploads += 1;
      return () => { this.standardUploads -= 1; };
    }

    if (this.priorityUploads++ === 0) {
      this.priorityIdle = new Promise((resolve) => { this.finishPriority = resolve; });
    }
    return () => {
      if (--this.priorityUploads === 0) {
        this.priorityIdle = undefined;
        this.finishPriority?.();
        this.finishPriority = undefined;
      }
    };
  }

  archiveRoomAssets(roomId: string, sources: Iterable<string | null>): void {
    if (!this.archive) return;
    for (const src of sources) {
      if (!src?.startsWith(BOARD_ASSET_PREFIX)) continue;
      const id = src.slice(BOARD_ASSET_PREFIX.length);
      const file = this.files.get(id);
      if (!file || file.archivedRooms.has(roomId)) continue;

      const archivedPath = join(this.archive.directory, id);
      mkdirSync(this.archive.directory, { recursive: true, mode: 0o700 });
      if (file.path !== archivedPath) {
        try {
          linkSync(file.path, archivedPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === 'EXDEV') copyFileSync(file.path, archivedPath, constants.COPYFILE_EXCL);
          else if (code !== 'EEXIST') throw error;
        }
        const fd = openSync(archivedPath, 'r');
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      }

      const archivedRooms = new Set(file.archivedRooms).add(roomId);
      this.writeArchiveMetadata(id, file, archivedRooms);
      file.archivedRooms = archivedRooms;
      file.path = archivedPath;
      file.rooms.add(roomId);
    }
  }

  removeRoomArchive(roomId: string): void {
    if (!this.archive) return;
    for (const [id, file] of this.files) {
      if (!file.archivedRooms.has(roomId)) continue;
      const remaining = new Set(file.archivedRooms);
      remaining.delete(roomId);
      this.writeArchiveMetadata(id, file, remaining);
      file.archivedRooms = remaining;
      file.rooms.delete(roomId);
      if (file.rooms.size === 0) this.removeFile(id, file);
    }
  }

  prune(roomExists: (roomId: string) => boolean): void {
    for (const [id, file] of this.files) {
      for (const roomId of file.rooms) {
        if (!file.archivedRooms.has(roomId) && !roomExists(roomId)) file.rooms.delete(roomId);
      }
      if (file.rooms.size === 0) this.removeFile(id, file);
    }
  }

  private removeFile(id: string, file: BoardAsset): void {
    try {
      rmSync(file.path, { force: true });
      if (this.directory) rmSync(join(this.directory, id), { force: true });
      if (this.archive) rmSync(join(this.archive.directory, id + '.json'), { force: true });
    } catch (error) {
      console.error('Could not remove expired board asset:', error);
      return;
    }
    this.totalBytes -= file.size;
    this.files.delete(id);
  }

  private loadArchivedFiles(): void {
    if (!this.archive) return;
    const { directory, hasSavedRoom } = this.archive;
    let entries: string[];
    try {
      entries = readdirSync(directory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const match = /^([a-f0-9]{32})\.json$/.exec(entry);
      if (!match) continue;
      const id = match[1];
      try {
        const { mediaType, hash, rooms } = JSON.parse(readFileSync(join(directory, entry), 'utf8')) as {
          mediaType: string; hash: string; rooms: string[];
        };
        if (!MEDIA_TYPES.has(mediaType) || !/^[a-f0-9]{64}$/.test(hash) ||
            !Array.isArray(rooms) || !rooms.every(isValidRoomId)) throw new Error('Invalid board asset metadata');
        const archivedRooms = new Set(rooms.filter(hasSavedRoom));
        const path = join(directory, id);
        const size = statSync(path).size;
        this.files.set(id, { size, mediaType, hash, path, archivedRooms, rooms: new Set(archivedRooms) });
        this.totalBytes += size;
      } catch (error) {
        console.error('Could not load a saved board asset:', id, error);
      }
    }
    this.prune(() => false);
    // Remove files left by a process that stopped before committing archive metadata.
    const directoryEntries = new Set(entries);
    for (const entry of entries) {
      if ((MEDIA_ID.test(entry) && !this.files.has(entry) && !directoryEntries.has(entry + '.json')) ||
          /^[a-f0-9]{32}\.[a-f0-9]{12}\.tmp$/.test(entry)) {
        rmSync(join(directory, entry), { force: true });
      }
    }
  }

  private writeArchiveMetadata(id: string, file: BoardAsset, rooms: Set<string>): void {
    if (!this.archive) return;
    const filename = join(this.archive.directory, id + '.json');
    const temporary = join(this.archive.directory, id + '.' + randomBytes(6).toString('hex') + '.tmp');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      try {
        writeFileSync(fd, JSON.stringify({ mediaType: file.mediaType, hash: file.hash, rooms: Array.from(rooms) }));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temporary, filename);
      const directory = openSync(this.archive.directory, 'r');
      try {
        fsyncSync(directory);
      } finally {
        closeSync(directory);
      }
    } finally {
      rmSync(temporary, { force: true });
    }
  }

  dispose(): void {
    if (!this.directory) return;
    rmSync(this.directory, { recursive: true, force: true });
    this.directory = null;
  }

  router() {
    const router = express.Router();

    router.post('/:roomId', async (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const roomId = req.params.roomId;
      const token = req.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      if (!isValidRoomId(roomId) || !token || !this.uploaders.get(token)?.(roomId)) {
        res.status(403).json({ message: 'Нужно подключиться к комнате с правом рисования.' });
        return;
      }

      const mediaType = req.get('Content-Type')?.toLowerCase();
      const encoding = req.get('Content-Encoding')?.toLowerCase();
      if (!mediaType || !MEDIA_TYPES.has(mediaType) || (encoding && encoding !== 'identity')) {
        res.status(415).json({ message: 'Этот формат файла не поддерживается.' });
        return;
      }

      const tooLarge = () => res.status(413).json({
        message: `Размер файла превышает ${this.limitsFor(roomId).imageBytes / (1024 ** 2)} МБ.`,
      });
      const limit = this.limitsFor(roomId).imageBytes;
      if (Number(req.get('Content-Length')) > limit) {
        req.resume();
        tooLarge();
        return;
      }
      const priority = !Number.isFinite(limit);
      if (!priority && this.standardUploads >= MAX_PARALLEL_UPLOADS) {
        res.set('Retry-After', '1').status(429).json({ message: 'Слишком много загрузок. Попробуйте ещё раз.' });
        return;
      }

      const finish = this.startUpload(priority);
      const id = randomBytes(16).toString('hex');
      let path: string | undefined;
      try {
        this.directory ??= mkdtempSync(join(storageRoot(), 'koddoska-board-images-'));
        const destination = join(this.directory, id);
        const handle = await open(destination, 'wx', 0o600);
        path = destination;
        const hash = createHash('sha256');
        let size = 0;
        try {
          for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
            while (!priority && this.priorityIdle) await this.priorityIdle;
            if (req.aborted) return;
            size += chunk.length;
            if (size > limit) {
              req.resume();
              tooLarge();
              return;
            }
            hash.update(chunk);
            await handle.writeFile(chunk);
          }
        } finally {
          await handle.close();
        }

        if (!this.uploaders.get(token)?.(roomId)) {
          res.status(403).json({ message: 'Загрузка больше недоступна для этой комнаты.' });
          return;
        }
        if (size === 0) {
          res.status(400).json({ message: 'Файл пуст.' });
          return;
        }
        if (size > this.limitsFor(roomId).imageBytes) {
          tooLarge();
          return;
        }

        const stored = this.addFile(id, roomId, mediaType, size, hash.digest('hex'), destination);
        if (!stored) {
          res.status(413).json({ message: 'Достигнут лимит файлов на доске.' });
          return;
        }
        if (stored === id) path = undefined;
        res.status(201).json({ src: BOARD_ASSET_PREFIX + stored });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOSPC' || code === 'EDQUOT') {
          if (!res.headersSent) res.status(507).json({ message: 'На сервере закончилось место для файла.' });
        } else if (!req.destroyed || req.complete) {
          next(error);
        }
      } finally {
        if (path) {
          try {
            await rm(path, { force: true });
          } catch (error) {
            console.error('Could not remove an unfinished board upload:', error);
          }
        }
        finish();
      }
    });

    router.get('/:id', (req, res, next) => {
      const id = req.params.id;
      const file = MEDIA_ID.test(id) ? this.files.get(id) : undefined;
      if (!file) {
        res.set('Cache-Control', 'no-store').sendStatus(404);
        return;
      }

      res.set({
        'Content-Type': file.mediaType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'Cache-Control': 'private, max-age=3600, immutable',
      }).sendFile(file.path, (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ECONNABORTED') next(error);
      });
    });

    return router;
  }

  private addFile(id: string, roomId: string, mediaType: string, size: number, hash: string, path: string): string | null {
    let roomBytes = 0;
    for (const [existingId, file] of this.files) {
      if (!file.rooms.has(roomId)) continue;
      if (file.hash === hash && file.mediaType === mediaType) return existingId;
      roomBytes += file.size;
    }

    const roomLimit = this.limitsFor(roomId).roomImageBytes;
    if (Number.isFinite(roomLimit) && (this.files.size >= MAX_FILES ||
        roomBytes + size > roomLimit || this.totalBytes + size > MAX_TOTAL_BYTES)) return null;

    this.files.set(id, { size, mediaType, hash, path, rooms: new Set([roomId]), archivedRooms: new Set() });
    this.totalBytes += size;
    return id;
  }
}
