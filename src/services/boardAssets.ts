import { inlineBase64AssetStore, type TLAssetStore } from 'tldraw';
import type { Socket } from 'socket.io-client';
import {
  BOARD_ASSET_PREFIX,
  type BoardImagePreview,
} from '../../shared/protocol';
import { getBoardServerUrl } from './socket';

export class BoardImageUploadError extends Error {}

export function createBoardAssetStore(
  getConnection: () => { socket: Socket | null; roomId: string; imageBytes: number; uploadToken: string | null },
): TLAssetStore & {
  rememberPreviews: (items: readonly BoardImagePreview[]) => void;
  releaseLocalFiles: () => void;
} {
  const localFiles = new Map<string, string>();
  let generation = 0;

  return {
    rememberPreviews(items) {
      // Compatibility with a room snapshot already in flight from an earlier server version.
      for (const { src, dataUrl } of items) {
        if (src.startsWith(BOARD_ASSET_PREFIX) && !localFiles.has(src)) localFiles.set(src, dataUrl);
      }
    },
    releaseLocalFiles() {
      generation += 1;
      for (const url of localFiles.values()) {
        if (url.startsWith('blob:')) URL.revokeObjectURL(url);
      }
      localFiles.clear();
    },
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

      const currentGeneration = generation;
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
      if (file.type !== 'image/svg+xml' && currentGeneration === generation && !localFiles.has(result.src)) {
        localFiles.set(result.src, URL.createObjectURL(file));
      }
      return { src: result.src };
    },

    resolve(asset, context) {
      const src = asset.props.src;
      if (!src?.startsWith(BOARD_ASSET_PREFIX)) return src;
      const preview = context.shouldResolveToOriginal ? undefined : localFiles.get(src);
      return preview ?? new URL(src, getBoardServerUrl()).href;
    },
  };
}
