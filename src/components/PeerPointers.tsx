import { useCallback, useEffect, useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import type { Socket } from 'socket.io-client';
import type { BoardCursorBroadcast, PointerSurface, RoomStatePayload, RoomUsersPayload, RoomParticipant } from '../../shared/protocol';
import { advancePointer, queuePointerSample, type PointerMotion, type PointerPoint } from '../utils/cursorSmoothing';

type PointerLocation = PointerPoint & { pageId: string };
type PointerPeer = Pick<RoomParticipant, 'socketId' | 'color' | 'name'>;
type MovingPeer = PointerPeer & { pageId: string; motion: PointerMotion };

interface PointerConnection {
  socket: Socket | null;
  roomId: string;
  surface: PointerSurface;
}

const POINTER_SEND_INTERVAL_MS = 1000 / 60;

export function usePointerPresence(
  { socket, roomId, surface }: PointerConnection,
  locate: (point: PointerPoint, target: EventTarget) => PointerLocation | null,
) {
  const timer = useRef<number | null>(null);
  const pending = useRef<{ point: PointerLocation; sampleTime: number } | null>(null);
  const lastSentAt = useRef<number>(-Infinity);
  const lastSent = useRef<PointerLocation | null>(null);

  const sendPending = useCallback(() => {
    const sample = pending.current;
    pending.current = null;
    if (!sample || !socket?.connected) return;
    const { point, sampleTime } = sample;
    const previous = lastSent.current;
    if (previous && previous.x === point.x && previous.y === point.y && previous.pageId === point.pageId) {
      return;
    }
    lastSent.current = point;
    lastSentAt.current = performance.now();
    socket.emit('board-cursor', { ...point, roomId, surface, sampleTime, visible: true });
  }, [roomId, socket, surface]);

  const clearPending = useCallback(() => {
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = null;
    pending.current = null;
  }, []);

  const hidePointer = useCallback(() => {
    clearPending();
    const point = lastSent.current;
    if (!point) return;
    lastSent.current = null;
    lastSentAt.current = -Infinity;
    if (socket?.connected) {
      socket.emit('board-cursor', { ...point, roomId, surface, visible: false });
    }
  }, [clearPending, roomId, socket, surface]);

  useEffect(() => {
    window.addEventListener('blur', hidePointer);
    return () => {
      window.removeEventListener('blur', hidePointer);
      hidePointer();
    };
  }, [hidePointer]);

  const sample = (event: PointerEvent<HTMLElement>, immediate = false) => {
    if (!event.isPrimary) return;
    const point = locate({ x: event.clientX, y: event.clientY }, event.target);
    if (!point) {
      hidePointer();
      return;
    }
    if (!socket?.connected) return;

    const sampleTime = performance.now();
    const elapsed = sampleTime - lastSentAt.current;
    if (immediate || elapsed >= POINTER_SEND_INTERVAL_MS) {
      clearPending();
      pending.current = { point, sampleTime };
      sendPending();
    } else {
      pending.current = { point, sampleTime };
      if (timer.current === null) {
        timer.current = window.setTimeout(() => {
          timer.current = null;
          sendPending();
        }, POINTER_SEND_INTERVAL_MS - elapsed);
      }
    }
  };

  return {
    onPointerDownCapture: (event: PointerEvent<HTMLElement>) => sample(event, true),
    onPointerMoveCapture: (event: PointerEvent<HTMLElement>) => sample(event),
    onPointerUpCapture: (event: PointerEvent<HTMLElement>) => {
      if (!event.isPrimary) return;
      if (event.pointerType === 'touch') hidePointer();
      else sample(event, true);
    },
    onPointerCancelCapture: (event: PointerEvent<HTMLElement>) => {
      if (event.isPrimary) hidePointer();
    },
    onPointerLeave: (event: PointerEvent<HTMLElement>) => {
      if (event.isPrimary) hidePointer();
    },
  };
}

export function PeerPointers({
  socket, roomId, surface, project, subscribeProjection,
}: PointerConnection & {
  project: (point: PointerLocation) => PointerPoint | null;
  subscribeProjection: (repaint: () => void) => (() => void) | undefined;
}) {
  const peers = useRef(new Map<string, MovingPeer>());
  const nodes = useRef(new Map<string, HTMLDivElement>());
  const frame = useRef(0);
  const projectRef = useRef(project);
  const [visible, setVisible] = useState<MovingPeer[]>([]);
  projectRef.current = project;

  const paintPeer = useCallback((peer: MovingPeer) => {
    const node = nodes.current.get(peer.socketId);
    if (!node) return;
    const point = projectRef.current({ ...peer.motion.position, pageId: peer.pageId });
    node.style.visibility = point ? 'visible' : 'hidden';
    if (point) node.style.transform = `translate3d(${point.x.toFixed(2)}px,${point.y.toFixed(2)}px,0)`;
  }, []);

  const animate = useCallback(function tick(now: number) {
    let moving = false;
    for (const peer of peers.current.values()) {
      if (advancePointer(peer.motion, now)) moving = true;
      paintPeer(peer);
    }
    frame.current = moving ? window.requestAnimationFrame(tick) : 0;
  }, [paintPeer]);

  useEffect(() => subscribeProjection(() => {
    for (const peer of peers.current.values()) paintPeer(peer);
  }), [paintPeer, subscribeProjection]);

  useEffect(() => {
    if (!socket) return;

    const remove = (socketId: string) => {
      if (peers.current.delete(socketId)) setVisible(Array.from(peers.current.values()));
    };

    const onCursor = ({ roomId: incomingRoom, socketId, name, color, cursor }: BoardCursorBroadcast) => {
      if (incomingRoom !== roomId || socketId === socket.id) return;
      const sameSurface = (cursor.surface ?? 'board') === surface;
      if (!cursor.visible || !sameSurface) {
        if (cursor.visible || sameSurface) remove(socketId);
        return;
      }
      const existing = peers.current.get(socketId);
      const motion = queuePointerSample(
        existing?.pageId === cursor.pageId ? existing.motion : undefined,
        cursor,
        performance.now(),
        cursor.sampleTime,
      );
      if (existing && existing.name === name && existing.color === color && existing.pageId === cursor.pageId) {
        existing.motion = motion;
      } else {
        peers.current.set(socketId, { socketId, name, color, pageId: cursor.pageId, motion });
        setVisible(Array.from(peers.current.values()));
      }
      if (!frame.current) frame.current = window.requestAnimationFrame(animate);
    };

    const syncParticipants = (payload: RoomStatePayload | RoomUsersPayload) => {
      if (payload.roomId !== roomId) return;
      for (const { socketId, userId, name, color, boardCursor } of payload.participants) {
        if (boardCursor && !peers.current.has(socketId)) {
          onCursor({ roomId, socketId, userId, name, color, cursor: boardCursor });
        }
      }
    };
    const onLeave = (payload: { roomId: string; socketId: string }) => {
      if (payload.roomId === roomId) remove(payload.socketId);
    };
    const reset = () => {
      peers.current.clear();
      window.cancelAnimationFrame(frame.current);
      frame.current = 0;
      setVisible([]);
    };

    socket.on('board-cursor', onCursor);
    socket.on('user-left', onLeave);
    socket.on('room-state', syncParticipants);
    socket.on('room-users', syncParticipants);
    socket.on('disconnect', reset);
    return () => {
      socket.off('board-cursor', onCursor);
      socket.off('user-left', onLeave);
      socket.off('room-state', syncParticipants);
      socket.off('room-users', syncParticipants);
      socket.off('disconnect', reset);
      reset();
    };
  }, [animate, roomId, socket, surface]);

  return (
    <div aria-hidden="true" className="peer-pointers">
      {visible.map((peer) => (
        <div
          key={peer.socketId}
          data-testid={`remote-${surface}-cursor`}
          data-peer-id={peer.socketId}
          ref={(node) => {
            if (node) {
              nodes.current.set(peer.socketId, node);
              paintPeer(peers.current.get(peer.socketId) ?? peer);
            } else {
              nodes.current.delete(peer.socketId);
            }
          }}
          className="peer-pointer"
          style={{ '--peer-color': peer.color } as CSSProperties}
        >
          <svg width="20" height="22" viewBox="-2 -2 24 26" fill="none">
            <path d="M0 0L15.6 10.6L8.7 11.7L5.6 18.2L0 0Z" fill={peer.color}
              stroke="#fff" strokeWidth="1.6" strokeLinejoin="round" />
          </svg>
          <span>{peer.name}</span>
        </div>
      ))}
    </div>
  );
}
