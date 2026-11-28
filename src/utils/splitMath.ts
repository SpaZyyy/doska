import { isValidRoomId } from '../../shared/protocol';

export function clampSplitPercent(value: number, min = 22, max = 78): number {
  if (!Number.isFinite(value)) return 50;
  return Math.min(max, Math.max(min, Math.round(value * 10) / 10));
}

export function resolveOrCreateRoomId(
  search: string,
  generateId: () => string
): { roomId: string; generated: boolean } {
  const params = new URLSearchParams(search);
  const existing = params.get('room')?.trim();

  if (existing && isValidRoomId(existing)) {
    return { roomId: existing, generated: false };
  }

  return { roomId: generateId(), generated: true };
}

export function formatParticipantCount(count: number): string {
  const n = Math.max(0, Math.floor(count));
  const mod10 = n % 10;
  const mod100 = n % 100;

  if (mod10 === 1 && mod100 !== 11) {
    return `${n} участник`;
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return `${n} участника`;
  }
  return `${n} участников`;
}

export function formatDurationMs(durationMs: number): string {
  if (durationMs < 1000) {
    return `${Math.max(0, Math.round(durationMs))} мс`;
  }
  return `${(durationMs / 1000).toFixed(2)} с`;
}

export interface CameraPoint {
  x: number;
  y: number;
  z: number;
}

/**
 * Computes the next tldraw camera state when zooming via Ctrl + mouse wheel,
 * keeping the page point directly under the mouse pointer anchored in place.
 */
export function computeZoomedCamera(
  camera: CameraPoint,
  pointerClient: { x: number; y: number },
  viewportOrigin: { left: number; top: number },
  deltaY: number,
  minZoom = 0.1,
  maxZoom = 8
): CameraPoint {
  const clampedDelta = Math.max(-180, Math.min(180, deltaY));
  const factor = Math.exp(-clampedDelta * 0.0022);
  const nextZ = Math.min(maxZoom, Math.max(minZoom, camera.z * factor));

  if (Math.abs(nextZ - camera.z) < 1e-6) {
    return camera;
  }

  const localX = pointerClient.x - viewportOrigin.left;
  const localY = pointerClient.y - viewportOrigin.top;

  const nextX = camera.x + localX * (1 / nextZ - 1 / camera.z);
  const nextY = camera.y + localY * (1 / nextZ - 1 / camera.z);

  return { x: nextX, y: nextY, z: nextZ };
}
