export interface CameraSnapshot {
  x: number;
  y: number;
  z: number;
}

export interface SmoothedCursorState {
  currentX: number;
  currentY: number;
  targetX: number;
  targetY: number;
  pageId: string;
  color: string;
  visible: boolean;
  initialized: boolean;
  lastPacketAt: number;
}

export interface IncomingCursorSample {
  x: number;
  y: number;
  pageId: string;
  color: string;
  visible: boolean;
}

export interface SmoothingStepResult {
  settled: boolean;
}

const DEFAULT_SNAP_DISTANCE_PX = 900;
const DEFAULT_IDLE_SNAP_MS = 400;
const DEFAULT_SMOOTHING_LAMBDA = 20;
const DEFAULT_SETTLE_EPSILON = 0.2;
const MAX_DT_SECONDS = 0.064;

/**
 * Updates a peer's smoothed cursor target in page coordinates.
 * Snaps immediately when the cursor first appears, switches pages, or returns
 * after an idle gap with a huge jump so it never flies across the screen.
 */
export function updateCursorTarget(
  prev: SmoothedCursorState | undefined,
  sample: IncomingCursorSample,
  nowMs: number,
  snapDistancePx: number = DEFAULT_SNAP_DISTANCE_PX,
  idleSnapMs: number = DEFAULT_IDLE_SNAP_MS
): SmoothedCursorState {
  if (!sample.visible) {
    return {
      currentX: prev?.currentX ?? sample.x,
      currentY: prev?.currentY ?? sample.y,
      targetX: sample.x,
      targetY: sample.y,
      pageId: sample.pageId,
      color: sample.color,
      visible: false,
      initialized: false,
      lastPacketAt: nowMs,
    };
  }

  if (!prev || !prev.initialized || !prev.visible || prev.pageId !== sample.pageId) {
    return {
      currentX: sample.x,
      currentY: sample.y,
      targetX: sample.x,
      targetY: sample.y,
      pageId: sample.pageId,
      color: sample.color,
      visible: true,
      initialized: true,
      lastPacketAt: nowMs,
    };
  }

  const dist = Math.hypot(sample.x - prev.currentX, sample.y - prev.currentY);
  const idleMs = nowMs - prev.lastPacketAt;
  const shouldSnap = idleMs >= idleSnapMs && dist >= snapDistancePx;

  return {
    currentX: shouldSnap ? sample.x : prev.currentX,
    currentY: shouldSnap ? sample.y : prev.currentY,
    targetX: sample.x,
    targetY: sample.y,
    pageId: sample.pageId,
    color: sample.color,
    visible: true,
    initialized: true,
    lastPacketAt: nowMs,
  };
}

/**
 * Advances a cursor toward its target using frame-rate-independent exponential smoothing.
 * Mutates `state.currentX` and `state.currentY` in place to avoid allocations in rAF loops.
 */
export function stepCursorSmoothing(
  state: SmoothedCursorState,
  dtSeconds: number,
  lambda: number = DEFAULT_SMOOTHING_LAMBDA,
  settleEpsilon: number = DEFAULT_SETTLE_EPSILON
): SmoothingStepResult {
  if (!state.visible || !state.initialized) {
    return { settled: true };
  }

  const dx = state.targetX - state.currentX;
  const dy = state.targetY - state.currentY;
  const dist = Math.hypot(dx, dy);

  if (dist <= settleEpsilon) {
    state.currentX = state.targetX;
    state.currentY = state.targetY;
    return { settled: true };
  }

  const clampedDt = Math.max(0, Math.min(MAX_DT_SECONDS, dtSeconds));
  if (clampedDt === 0) {
    return { settled: false };
  }

  const alpha = 1 - Math.exp(-lambda * clampedDt);
  state.currentX += dx * alpha;
  state.currentY += dy * alpha;

  const remaining = Math.hypot(state.targetX - state.currentX, state.targetY - state.currentY);
  if (remaining <= settleEpsilon) {
    state.currentX = state.targetX;
    state.currentY = state.targetY;
    return { settled: true };
  }

  return { settled: false };
}

/**
 * Converts a tldraw page-space point into whiteboard-container-local CSS pixel coordinates.
 */
export function pagePointToViewportOffset(
  pageX: number,
  pageY: number,
  camera: CameraSnapshot
): { x: number; y: number } {
  return {
    x: (pageX + camera.x) * camera.z,
    y: (pageY + camera.y) * camera.z,
  };
}
