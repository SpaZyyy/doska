import { inlineBase64AssetStore, type TLAssetStore } from 'tldraw';
import type { Socket } from 'socket.io-client';
import { BOARD_ASSET_PREFIX, MAX_BOARD_IMAGE_BYTES } from '../../shared/protocol';
import { getBoardServerUrl } from './socket';

export class BoardImageUploadError extends Error {}

export function createBoardAssetStore(
  getConnection: () => { socket: Socket | null; roomId: string },
): TLAssetStore {
  return {
    async upload(asset, file, signal) {
      if (asset.type !== 'image') return inlineBase64AssetStore.upload(asset, file, signal);

      const { socket, roomId } = getConnection();
      if (!socket?.connected) throw new BoardImageUploadError('Подключение к доске прервалось. Попробуйте ещё раз.');
      if (file.size > MAX_BOARD_IMAGE_BYTES) throw new BoardImageUploadError('Изображение превышает 10 МБ.');

      let token: string | null;
      try {
        token = await socket.timeout(5000).emitWithAck('board-upload-token');
      } catch {
        throw new BoardImageUploadError('Не удалось начать загрузку. Проверьте подключение к доске.');
      }
      if (!token) throw new BoardImageUploadError('Загрузка недоступна без права рисования.');

      let response: Response;
      try {
        response = await fetch(new URL(BOARD_ASSET_PREFIX + encodeURIComponent(roomId), getBoardServerUrl()), {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': file.type },
          body: file,
          signal,
        });
      } catch {
        throw new BoardImageUploadError('Изображение не загрузилось. Проверьте подключение и повторите вставку.');
      }

      const result = await response.json().catch(() => null) as { src?: string; message?: string } | null;
      if (!response.ok || !result?.src?.startsWith(BOARD_ASSET_PREFIX)) {
        throw new BoardImageUploadError(result?.message ?? 'Сервер не принял изображение.');
      }
      return { src: result.src };
    },

    resolve(asset) {
      const src = asset.props.src;
      return src?.startsWith(BOARD_ASSET_PREFIX) ? new URL(src, getBoardServerUrl()).href : src;
    },
  };
}
