import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import express from 'express';
import { BOARD_ASSET_PREFIX, isValidRoomId } from '../shared/protocol.ts';
import { STANDARD_ROOM_LIMITS, type RoomLimits } from '../shared/roomLimits.ts';

const MEDIA_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/gif', 'image/apng', 'image/avif',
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
}

export class BoardAssets {
  private readonly files = new Map<string, BoardAsset>();
  private readonly uploaders = new Map<string, (roomId: string) => boolean>();
  private directory: string | null = null;
  private totalBytes = 0;
  private activeUploads = 0;

  constructor(
    private readonly limitsFor: (roomId: string) => Readonly<RoomLimits> = () => STANDARD_ROOM_LIMITS,
  ) {}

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

  prune(roomExists: (roomId: string) => boolean): void {
    if (!this.directory) return;
    for (const [id, file] of this.files) {
      for (const roomId of file.rooms) {
        if (!roomExists(roomId)) file.rooms.delete(roomId);
      }
      if (file.rooms.size > 0) continue;
      try {
        unlinkSync(join(this.directory, id));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          console.error('Could not remove expired board asset:', error);
          continue;
        }
      }
      this.totalBytes -= file.size;
      this.files.delete(id);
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
      if (this.activeUploads >= MAX_PARALLEL_UPLOADS) {
        res.status(429).json({ message: 'Слишком много загрузок. Попробуйте ещё раз.' });
        return;
      }

      this.activeUploads++;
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

        const stored = this.addFile(id, roomId, mediaType, size, hash.digest('hex'));
        if (!stored) {
          res.status(413).json({ message: 'Достигнут лимит файлов на доске.' });
          return;
        }
        if (stored === id) path = undefined;
        res.status(201).json({ src: BOARD_ASSET_PREFIX + stored });
      } catch (error) {
        if (!req.destroyed || req.complete) next(error);
      } finally {
        if (path) {
          try {
            await rm(path, { force: true });
          } catch (error) {
            console.error('Could not remove an unfinished board upload:', error);
          }
        }
        this.activeUploads--;
      }
    });

    router.get('/:id', (req, res, next) => {
      const id = req.params.id;
      const file = MEDIA_ID.test(id) ? this.files.get(id) : undefined;
      if (!file || !this.directory) {
        res.set('Cache-Control', 'no-store').sendStatus(404);
        return;
      }

      res.set({
        'Content-Type': file.mediaType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'Cache-Control': 'private, max-age=3600',
      }).sendFile(join(this.directory, id), (error) => {
        if (error && (error as NodeJS.ErrnoException).code !== 'ECONNABORTED') next(error);
      });
    });

    return router;
  }

  private addFile(id: string, roomId: string, mediaType: string, size: number, hash: string): string | null {
    let roomBytes = 0;
    for (const [existingId, file] of this.files) {
      if (!file.rooms.has(roomId)) continue;
      if (file.hash === hash && file.mediaType === mediaType) return existingId;
      roomBytes += file.size;
    }

    if (this.files.size >= MAX_FILES || roomBytes + size > this.limitsFor(roomId).roomImageBytes ||
        this.totalBytes + size > MAX_TOTAL_BYTES) return null;

    this.files.set(id, { size, mediaType, hash, rooms: new Set([roomId]) });
    this.totalBytes += size;
    return id;
  }
}
