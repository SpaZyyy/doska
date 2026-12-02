export interface PointerPoint {
  x: number;
  y: number;
}

interface TimedPoint extends PointerPoint {
  at: number;
}

export interface PointerMotion {
  points: TimedPoint[];
  startVelocity: PointerPoint;
  endVelocity?: PointerPoint;
  clockOffset: number | null;
  position: PointerPoint;
}

const STILL = { x: 0, y: 0 };
const PLAYBACK_DELAY_MS = 80;
const RESUME_DURATION_MS = 48;
const MAX_PENDING_POINTS = 32;

export function queuePointerSample(
  motion: PointerMotion | undefined,
  point: PointerPoint,
  receivedAt: number,
  sentAt?: number,
): PointerMotion {
  const measuredOffset = sentAt === undefined ? null : receivedAt - sentAt;
  if (!motion) {
    return {
      points: [{ x: point.x, y: point.y, at: receivedAt }],
      startVelocity: STILL,
      clockOffset: measuredOffset,
      position: { x: point.x, y: point.y },
    };
  }

  if (measuredOffset !== null) {
    motion.clockOffset = Math.min(motion.clockOffset ?? measuredOffset, measuredOffset);
  }
  const sampleAt = sentAt === undefined || motion.clockOffset === null
    ? receivedAt
    : Math.min(receivedAt, sentAt + motion.clockOffset);
  const playbackAt = receivedAt - PLAYBACK_DELAY_MS;
  const last = motion.points[motion.points.length - 1];

  let at = Math.max(sampleAt, last.at + 1);
  if (last.at <= playbackAt) {
    // Resume from the displayed point if a gap exhausted the buffer.
    motion.startVelocity = STILL;
    motion.endVelocity = undefined;
    motion.points = [{ ...motion.position, at: playbackAt }];
    at = Math.max(sampleAt, playbackAt + RESUME_DURATION_MS);
  }

  motion.points.push({ x: point.x, y: point.y, at });
  if (motion.points.length > MAX_PENDING_POINTS) {
    // Keep the segment being drawn and the newest samples if updates arrive in a burst.
    motion.points.splice(3, motion.points.length - MAX_PENDING_POINTS);
  }
  return motion;
}

export function advancePointer(motion: PointerMotion, now: number): boolean {
  const playbackAt = now - PLAYBACK_DELAY_MS;
  const points = motion.points;
  while (points.length > 1 && points[1].at <= playbackAt) {
    motion.startVelocity = motion.endVelocity ?? velocityAtSample(points[0], points[1], points[2]);
    motion.endVelocity = undefined;
    points.shift();
  }

  const [from, to, next] = points;
  if (!to || playbackAt <= from.at) {
    motion.position = from;
    return Boolean(to);
  }

  const duration = to.at - from.at;
  // Once a segment is on screen, a newly arrived sample must not change its curve.
  motion.endVelocity ??= velocityAtSample(from, to, next);
  const { startVelocity, endVelocity } = motion;
  const progress = (playbackAt - from.at) / duration;
  motion.position = {
    x: interpolateAxis(from.x, to.x, startVelocity.x, endVelocity.x, duration, progress),
    y: interpolateAxis(from.y, to.y, startVelocity.y, endVelocity.y, duration, progress),
  };
  return true;
}

function velocityAtSample(from: TimedPoint, to: TimedPoint, next?: TimedPoint): PointerPoint {
  if (!next) return STILL;
  const incoming = to.at - from.at;
  const outgoing = next.at - to.at;
  return {
    x: sharedVelocity((to.x - from.x) / incoming, (next.x - to.x) / outgoing),
    y: sharedVelocity((to.y - from.y) / incoming, (next.y - to.y) / outgoing),
  };
}

function interpolateAxis(
  from: number,
  to: number,
  startVelocity: number,
  endVelocity: number,
  duration: number,
  progress: number,
): number {
  const progressSquared = progress * progress;
  const remaining = 1 - progress;

  // Cubic Hermite interpolation keeps velocity continuous at samples.
  // Limiting the tangents to each axis's slope prevents overshoot at turns.
  return from +
    (to - from) * progressSquared * (3 - 2 * progress) +
    duration * progress * remaining * (remaining * startVelocity - progress * endVelocity);
}

function sharedVelocity(incoming: number, outgoing: number): number {
  if (incoming === 0 || outgoing === 0 || Math.sign(incoming) !== Math.sign(outgoing)) return 0;
  return 2 / (1 / incoming + 1 / outgoing);
}
