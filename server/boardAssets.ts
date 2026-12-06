import { createHash, randomBytes } from 'node:crypto';
import express, { type ErrorRequestHandler } from 'express';
import { BOARD_ASSET_PREFIX, isValidRoomId, MAX_BOARD_IMAGE_BYTES } from '../shared/protocol.ts';

const IMAGE_TYPES = new Set([
  'image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/gif', 'image/apng', 'image/avif',
]);
const MAX_ROOM_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 128 * 1024 * 1024;
const MAX_IMAGES = 2048;
const MAX_PARALLEL_UPLOADS = 4;
const MEDIA_ID = /^[a-f0-9]{32}$/;

interface BoardImage {
  content: Buffer;
  mediaType: string;
  hash: string;
  rooms: Set<string>;
}

export class BoardAssets {
  private readonly images = new Map<string, BoardImage>();
  private readonly uploaders = new Map<string, (roomId: string) => boolean>();
  private totalBytes = 0;
  private activeUploads = 0;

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
    this.images.get(src.slice(BOARD_ASSET_PREFIX.length))?.rooms.add(roomId);
  }

  prune(roomExists: (roomId: string) => boolean): void {
    for (const [id, image] of this.images) {
      for (const roomId of image.rooms) {
        if (!roomExists(roomId)) image.rooms.delete(roomId);
      }
      if (image.rooms.size > 0) continue;
      this.totalBytes -= image.content.length;
      this.images.delete(id);
    }
  }

  router() {
    const router = express.Router();
    const rawImage = express.raw({ type: () => true, limit: MAX_BOARD_IMAGE_BYTES, inflate: false });

    router.post('/:roomId', (req, res, next) => {
      res.set('Cache-Control', 'no-store');
      const roomId = req.params.roomId;
      const token = req.get('Authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1];
      if (!isValidRoomId(roomId) || !token || !this.uploaders.get(token)?.(roomId)) {
        res.status(403).json({ message: 'Нужно подключиться к комнате с правом рисования.' });
        return;
      }

      const mediaType = req.get('Content-Type')?.toLowerCase();
      if (!mediaType || !IMAGE_TYPES.has(mediaType)) {
        res.status(415).json({ message: 'Этот формат изображения не поддерживается.' });
        return;
      }

      if (this.activeUploads >= MAX_PARALLEL_UPLOADS) {
        res.status(429).json({ message: 'Слишком много загрузок. Попробуйте ещё раз.' });
        return;
      }
      this.activeUploads++;
      res.once('close', () => { this.activeUploads--; });

      rawImage(req, res, (error?: unknown) => {
        if (error) {
          next(error);
          return;
        }
        // The socket might have left the room or lost write permissions during upload.
        if (!this.uploaders.get(token)?.(roomId)) {
          res.status(403).json({ message: 'Загрузка больше недоступна для этой комнаты.' });
          return;
        }
        if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
          res.status(400).json({ message: 'Файл изображения пуст.' });
          return;
        }

        const id = this.addImage(roomId, mediaType, req.body);
        if (!id) {
          res.status(413).json({ message: 'Достигнут лимит изображений на доске.' });
          return;
        }
        res.status(201).json({ src: BOARD_ASSET_PREFIX + id });
      });
    });

    router.get('/:id', (req, res) => {
      const id = req.params.id;
      const image = MEDIA_ID.test(id) ? this.images.get(id) : undefined;
      if (!image) {
        res.set('Cache-Control', 'no-store').sendStatus(404);
        return;
      }

      res.set({
        'Content-Type': image.mediaType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:",
        'Cache-Control': 'private, max-age=3600',
      }).send(image.content);
    });

    const assetError: ErrorRequestHandler = (error, _req, res, next) => {
      if (error.type === 'entity.too.large') {
        res.status(413).json({ message: 'Изображение превышает 10 МБ.' });
      } else {
        next(error);
      }
    };
    router.use(assetError);

    return router;
  }

  private addImage(roomId: string, mediaType: string, content: Buffer): string | null {
    const hash = createHash('sha256').update(content).digest('hex');
    let roomBytes = 0;
    for (const [id, image] of this.images) {
      if (!image.rooms.has(roomId)) continue;
      if (image.hash === hash && image.mediaType === mediaType) return id;
      roomBytes += image.content.length;
    }

    if (this.images.size >= MAX_IMAGES || roomBytes + content.length > MAX_ROOM_IMAGE_BYTES ||
        this.totalBytes + content.length > MAX_TOTAL_IMAGE_BYTES) return null;

    const id = randomBytes(16).toString('hex');
    this.images.set(id, { content, mediaType, hash, rooms: new Set([roomId]) });
    this.totalBytes += content.length;
    return id;
  }
}
