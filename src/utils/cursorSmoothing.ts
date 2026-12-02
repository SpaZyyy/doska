export interface PointerPoint {
  x: number;
  y: number;
}

interface TimedPoint extends PointerPoint {
  at: number;
}

export interface PointerMotion {
  points: TimedPoint[];
  clockOffset: number | null;
  position: PointerPoint;
}

export const POINTER_PLAYBACK_DELAY_MS = 48;

export function queuePointerSample(
  motion: PointerMotion | undefined,
  point: PointerPoint,
  receivedAt: number,
  sentAt?: number
): PointerMotion {
  const measuredOffset = sentAt === undefined ? null : receivedAt - sentAt;
  if (!motion) {
    return {
      points: [{ ...point, at: receivedAt }],
      clockOffset: measuredOffset,
      position: point,
    };
  }

  if (measuredOffset !== null) {
    motion.clockOffset = Math.min(motion.clockOffset ?? measuredOffset, measuredOffset);
  }
  const mappedAt = sentAt === undefined || motion.clockOffset === null
    ? receivedAt
    : sentAt + motion.clockOffset;
  const previous = motion.points[motion.points.length - 1];
  const playbackAt = receivedAt - POINTER_PLAYBACK_DELAY_MS;

  // If the renderer already reached the end of the last segment, resume
  // from the displayed position rather than jumping to a late sample.
  if (previous.at <= playbackAt) {
    motion.points = [{ ...motion.position, at: playbackAt }];
  }
  const at = Math.max(mappedAt, playbackAt + 16);
  if (at <= previous.at && motion.points.length > 1) {
    motion.points[motion.points.length - 1] = { ...point, at: previous.at };
  } else {
    motion.points.push({ ...point, at: Math.max(at, previous.at + 1) });
  }
  return motion;
}

export function advancePointer(motion: PointerMotion, now: number): boolean {
  const playbackAt = now - POINTER_PLAYBACK_DELAY_MS;
  const points = motion.points;
  while (points.length > 1 && points[1].at <= playbackAt) points.shift();

  const [from, to] = points;
  if (!to || playbackAt <= from.at) {
    motion.position = from;
    return Boolean(to);
  }

  const progress = (playbackAt - from.at) / (to.at - from.at);
  motion.position = {
    x: from.x + (to.x - from.x) * progress,
    y: from.y + (to.y - from.y) * progress,
  };
  return true;
}
