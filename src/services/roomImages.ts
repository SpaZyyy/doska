import type { TLImageShape, TLRecord } from '@tldraw/tlschema';
import { BOARD_ASSET_PREFIX, type BoardImagePreview } from '../../shared/protocol';
import { getBoardServerUrl } from './socket';

export function preloadRoomImages(records: Record<string, unknown>, previews: readonly BoardImagePreview[]): void {
  const values = Object.values(records) as TLRecord[];
  const pages = values.filter((record) => record.typeName === 'page')
    .sort((a, b) => a.index < b.index ? -1 : a.index > b.index ? 1 : 0);
  const pageId = pages[0]?.id ?? 'page:page';
  const compact = window.matchMedia('(max-width: 1100px) and (orientation: portrait), (max-width: 640px)').matches;
  const width = window.innerWidth * (compact ? 1 : 0.5);
  const height = Math.max(0, window.innerHeight - 48) * (compact ? 0.5 : 1);
  const scheduled = new Set(previews.map(({ src }) => src));
  const candidates: Array<{ src: string; bytes: number; animated: boolean }> = [];

  // The initial camera starts at the page origin. Warm the images in that viewport while the editor mounts.
  for (const shape of values) {
    if (shape.typeName !== 'shape' || shape.type !== 'image' || shape.parentId !== pageId) continue;
    const { w, h, assetId } = (shape as TLImageShape).props;
    if (!assetId || shape.x >= width || shape.y >= height ||
        shape.x + w <= 0 || shape.y + h <= 0) continue;

    const asset = records[assetId] as TLRecord | undefined;
    if (asset?.typeName !== 'asset' || asset.type !== 'image') continue;
    const { src, fileSize, isAnimated } = asset.props;
    if (!src?.startsWith(BOARD_ASSET_PREFIX) || scheduled.has(src)) continue;

    scheduled.add(src);
    candidates.push({ src, bytes: fileSize ?? Number.POSITIVE_INFINITY, animated: isAnimated });
  }

  candidates.sort((first, second) => first.bytes - second.bytes);
  for (const { src, animated } of candidates) {
    const image = new Image();
    image.decoding = 'async';
    image.fetchPriority = 'low';
    if (animated) image.crossOrigin = 'anonymous';
    image.src = new URL(src, getBoardServerUrl()).href;
  }
}
