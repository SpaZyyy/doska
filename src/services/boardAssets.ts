import { inlineBase64AssetStore, type TLAssetStore } from 'tldraw';
import type { Socket } from 'socket.io-client';
import {
  BOARD_ASSET_PREFIX,
  BOARD_IMAGE_PREVIEW_TYPES,
  MAX_BOARD_IMAGE_PREVIEW_BYTES,
  type BoardImagePreview,
} from '../../shared/protocol';
import { getBoardServerUrl } from './socket';

const MAX_PREVIEW_CACHE_SIZE = 4 * 1024 * 1024;

export class BoardImageUploadError extends Error {}

function readSmallPreview(file: File): Promise<string | null> {
  if (file.size > MAX_BOARD_IMAGE_PREVIEW_BYTES || !BOARD_IMAGE_PREVIEW_TYPES.has(file.type)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.readAsDataURL(file);
  });
}

export function createBoardAssetStore(
  getConnection: () => { socket: Socket | null; roomId: string; imageBytes: number; uploadToken: string | null },
): TLAssetStore & { rememberPreviews: (items: readonly BoardImagePreview[]) => void } {
  const previews = new Map<string, string>();
  let previewSize = 0;

  const rememberPreviews = (items: readonly BoardImagePreview[]) => {
    for (const { src, dataUrl } of items) {
      if (!src.startsWith(BOARD_ASSET_PREFIX) || previews.has(src) || dataUrl.length > MAX_PREVIEW_CACHE_SIZE) continue;
      while (previewSize + dataUrl.length > MAX_PREVIEW_CACHE_SIZE) {
        const oldest = previews.entries().next().value;
        if (!oldest) break;
        previewSize -= oldest[1].length;
        previews.delete(oldest[0]);
      }
      previews.set(src, dataUrl);
      previewSize += dataUrl.length;
    }
  };

  return {
    rememberPreviews,
    async upload(asset, file, signal) {
      if (asset.type !== 'image' && asset.type !== 'video') return inlineBase64AssetStore.upload(asset, file, signal);

      const { socket, roomId, imageBytes, uploadToken } = getConnection();
      if (!socket?.connected) throw new BoardImageUploadError('Подключение к доске прервалось. Попробуйте ещё раз.');
      if (file.size > imageBytes) throw new BoardImageUploadError(`Размер файла превышает ${imageBytes / (1024 ** 2)} МБ.`);

      let token = uploadToken;
      try {
        token ??= await socket.timeout(5000).emitWithAck('board-upload-token');
      } catch {
        throw new BoardImageUploadError('Не удалось начать загрузку. Проверьте подключение к доске.');
      }
      if (!token) throw new BoardImageUploadError('Загрузка недоступна без права рисования.');

      const preview = readSmallPreview(file);
      const url = new URL(BOARD_ASSET_PREFIX + encodeURIComponent(roomId), getBoardServerUrl());
      const upload = () => fetch(url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': file.type },
        body: file,
        signal,
      });

      let response: Response;
      try {
        response = await upload();
        if (response.status === 429 && !signal?.aborted) {
          await response.body?.cancel();
          await new Promise((resolve) => setTimeout(resolve, 1000));
          response = await upload();
        }
      } catch {
        throw new BoardImageUploadError('Файл не загрузился. Проверьте подключение и повторите вставку.');
      }

      const result = await response.json().catch(() => null) as { src?: string; message?: string } | null;
      if (!response.ok || !result?.src?.startsWith(BOARD_ASSET_PREFIX)) {
        throw new BoardImageUploadError(result?.message ?? 'Сервер не принял файл.');
      }
      const dataUrl = await preview;
      if (dataUrl) rememberPreviews([{ src: result.src, dataUrl }]);
      return { src: result.src };
    },

    resolve(asset, context) {
      const src = asset.props.src;
      if (!src?.startsWith(BOARD_ASSET_PREFIX)) return src;
      const preview = context.shouldResolveToOriginal ? undefined : previews.get(src);
      return preview ?? new URL(src, getBoardServerUrl()).href;
    },
  };
}
