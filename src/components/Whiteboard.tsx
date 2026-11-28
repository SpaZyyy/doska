import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Tldraw,
  type Editor,
  type TLRecord,
} from 'tldraw';
import 'tldraw/tldraw.css';
import { Minus, Plus } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  BoardCursorBroadcast,
  BoardRecordsDiff,
  RoomParticipant,
  RoomTheme,
} from '../../shared/protocol';
import {
  pagePointToViewportOffset,
  stepCursorSmoothing,
  updateCursorTarget,
  type SmoothedCursorState,
} from '../utils/cursorSmoothing';
import { computeZoomedCamera } from '../utils/splitMath';

interface WhiteboardProps {
  socket: Socket | null;
  roomId: string;
  theme: RoomTheme;
  initialRecords: Record<string, unknown> | null;
  initialRecordsVersion: number;
  participants: RoomParticipant[];
  selfSocketId: string | null;
}

interface VisiblePeerCursor {
  socketId: string;
  color: string;
}

const CURSOR_EMIT_INTERVAL_MS = 20;

function mergeDiffs(target: BoardRecordsDiff, incoming: BoardRecordsDiff): void {
  for (const [id, rec] of Object.entries(incoming.added)) {
    delete target.removed[id];
    target.added[id] = rec;
  }

  for (const [id, pair] of Object.entries(incoming.updated)) {
    if (target.added[id]) {
      target.added[id] = pair[1];
    } else {
      target.updated[id] = pair;
    }
  }

  for (const [id, rec] of Object.entries(incoming.removed)) {
    if (target.added[id]) {
      delete target.added[id];
    } else {
      delete target.updated[id];
      target.removed[id] = rec;
    }
  }
}

function hasChanges(diff: BoardRecordsDiff): boolean {
  return (
    Object.keys(diff.added).length > 0 ||
    Object.keys(diff.updated).length > 0 ||
    Object.keys(diff.removed).length > 0
  );
}

function createEmptyDiff(): BoardRecordsDiff {
  return { added: {}, updated: {}, removed: {} };
}

function applyRecordsToEditor(editor: Editor, recordsMap: Record<string, unknown>): void {
  const incoming = Object.values(recordsMap).filter(
    (rec): rec is TLRecord =>
      Boolean(rec) &&
      typeof rec === 'object' &&
      typeof (rec as TLRecord).id === 'string' &&
      typeof (rec as TLRecord).typeName === 'string'
  );

  if (incoming.length === 0) return;

  editor.store.mergeRemoteChanges(() => {
    editor.store.put(incoming);
  });
}

function applyDiffToEditor(editor: Editor, changes: BoardRecordsDiff): void {
  const toPut: TLRecord[] = [];
  const toRemove: TLRecord['id'][] = [];

  for (const rec of Object.values(changes.added ?? {})) {
    if (rec && typeof rec === 'object' && typeof (rec as TLRecord).id === 'string') {
      toPut.push(rec as TLRecord);
    }
  }

  for (const pair of Object.values(changes.updated ?? {})) {
    if (Array.isArray(pair) && pair[1] && typeof (pair[1] as TLRecord).id === 'string') {
      toPut.push(pair[1] as TLRecord);
    }
  }

  for (const rec of Object.values(changes.removed ?? {})) {
    if (rec && typeof rec === 'object' && typeof (rec as TLRecord).id === 'string') {
      toRemove.push((rec as TLRecord).id);
    }
  }

  if (toPut.length === 0 && toRemove.length === 0) return;

  editor.store.mergeRemoteChanges(() => {
    if (toPut.length > 0) {
      editor.store.put(toPut);
    }
    if (toRemove.length > 0) {
      editor.store.remove(toRemove);
    }
  });
}

export function Whiteboard({
  socket,
  roomId,
  theme,
  initialRecords,
  initialRecordsVersion,
  participants,
  selfSocketId,
}: WhiteboardProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const socketRef = useRef<Socket | null>(socket);
  const roomIdRef = useRef(roomId);
  const themeRef = useRef<RoomTheme>(theme);
  const selfSocketIdRef = useRef<string | null>(selfSocketId);
  const unsubscribeStoreRef = useRef<(() => void) | null>(null);
  const unsubscribeCameraRef = useRef<(() => void) | null>(null);
  const pendingOutboundRef = useRef<BoardRecordsDiff>(createEmptyDiff());
  const flushTimerRef = useRef<number | null>(null);
  const bufferedRemoteDiffsRef = useRef<BoardRecordsDiff[]>([]);
  const lastAppliedVersionRef = useRef<number>(0);

  // High-frequency sender throttle + trailing flush refs
  const lastCursorSentAtRef = useRef<number>(0);
  const cursorTrailTimerRef = useRef<number | null>(null);
  const queuedCursorPointRef = useRef<{ x: number; y: number } | null>(null);

  // Receiver-side smooth rAF cursor interpolation state (zero React re-renders during motion)
  const peerCursorsRef = useRef<Map<string, SmoothedCursorState>>(new Map());
  const cursorNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const rafIdRef = useRef<number | null>(null);
  const lastRafTimeRef = useRef<number>(0);
  const [visiblePeerCursors, setVisiblePeerCursors] = useState<VisiblePeerCursor[]>([]);

  const [zoomPercent, setZoomPercent] = useState<number>(100);

  socketRef.current = socket;
  roomIdRef.current = roomId;
  themeRef.current = theme;
  selfSocketIdRef.current = selfSocketId;

  const flushOutbound = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }

    const diff = pendingOutboundRef.current;
    if (!hasChanges(diff)) return;

    pendingOutboundRef.current = createEmptyDiff();
    socketRef.current?.emit('board-change', {
      roomId: roomIdRef.current,
      changes: diff,
    });
  }, []);

  const syncVisiblePeerList = useCallback(() => {
    const next: VisiblePeerCursor[] = [];
    for (const [socketId, state] of peerCursorsRef.current.entries()) {
      if (state.visible && state.initialized) {
        next.push({ socketId, color: state.color });
      }
    }
    setVisiblePeerCursors((prev) => {
      if (
        prev.length === next.length &&
        prev.every((item, idx) => item.socketId === next[idx].socketId && item.color === next[idx].color)
      ) {
        return prev;
      }
      return next;
    });
  }, []);

  const applyPeerCursorTransform = useCallback((socketId: string, state: SmoothedCursorState) => {
    const node = cursorNodesRef.current.get(socketId);
    const editor = editorRef.current;
    if (!node || !editor) return;

    const samePage = state.pageId === editor.getCurrentPageId();
    if (!state.visible || !state.initialized || !samePage) {
      node.style.opacity = '0';
      return;
    }

    const camera = editor.getCamera();
    const pos = pagePointToViewportOffset(state.currentX, state.currentY, camera);
    node.style.opacity = '1';
    node.style.transform = `translate3d(${pos.x.toFixed(2)}px, ${pos.y.toFixed(2)}px, 0)`;
  }, []);

  const syncAllCursorTransforms = useCallback(() => {
    for (const [socketId, state] of peerCursorsRef.current.entries()) {
      applyPeerCursorTransform(socketId, state);
    }
  }, [applyPeerCursorTransform]);

  const ensureAnimationLoop = useCallback(() => {
    if (rafIdRef.current !== null) return;
    lastRafTimeRef.current = performance.now();

    const tick = (now: number) => {
      const dtSeconds = (now - lastRafTimeRef.current) / 1000;
      lastRafTimeRef.current = now;

      let anyMoving = false;
      for (const [socketId, state] of peerCursorsRef.current.entries()) {
        if (!state.visible || !state.initialized) continue;
        const { settled } = stepCursorSmoothing(state, dtSeconds);
        applyPeerCursorTransform(socketId, state);
        if (!settled) {
          anyMoving = true;
        }
      }

      if (anyMoving) {
        rafIdRef.current = window.requestAnimationFrame(tick);
      } else {
        rafIdRef.current = null;
      }
    };

    rafIdRef.current = window.requestAnimationFrame(tick);
  }, [applyPeerCursorTransform]);

  // Sync synchronized room theme directly into tldraw user preferences
  useEffect(() => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.user.updateUserPreferences({ colorScheme: theme });
  }, [theme]);

  // Enable Ctrl/Cmd + mouse wheel zooming smoothly around the cursor even when the whiteboard isn't focused
  useEffect(() => {
    const host = containerRef.current;
    if (!host) return;

    const handleWheel = (event: WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) return;
      const editor = editorRef.current;
      if (!editor) return;

      event.preventDefault();
      event.stopPropagation();

      const rect = host.getBoundingClientRect();
      const currentCamera = editor.getCamera();
      const nextCamera = computeZoomedCamera(
        currentCamera,
        { x: event.clientX, y: event.clientY },
        { left: rect.left, top: rect.top },
        event.deltaY
      );

      editor.setCamera(nextCamera, { immediate: true });
      setZoomPercent(Math.round(nextCamera.z * 100));
      syncAllCursorTransforms();
    };

    host.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    return () => {
      host.removeEventListener('wheel', handleWheel, { capture: true });
    };
  }, [syncAllCursorTransforms]);

  // Blur tldraw whenever the user clicks or focuses outside the whiteboard (e.g. Monaco editor or name input)
  // so whiteboard keyboard shortcuts like 'o', 'r', 'd', 't' never intercept code typing.
  useEffect(() => {
    const blurIfOutside = (target: EventTarget | null) => {
      const host = containerRef.current;
      const editor = editorRef.current;
      if (!host || !editor) return;
      if (target instanceof Node && !host.contains(target)) {
        if (editor.getInstanceState().isFocused) {
          editor.blur();
        }
      }
    };

    const handlePointerDown = (event: PointerEvent) => {
      blurIfOutside(event.target);
    };

    const handleFocusIn = (event: FocusEvent) => {
      blurIfOutside(event.target);
    };

    document.addEventListener('pointerdown', handlePointerDown, true);
    document.addEventListener('focusin', handleFocusIn, true);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown, true);
      document.removeEventListener('focusin', handleFocusIn, true);
    };
  }, []);

  // Apply initial room snapshot when received from server
  useEffect(() => {
    if (!initialRecords || initialRecordsVersion === lastAppliedVersionRef.current) return;
    const editor = editorRef.current;
    if (!editor) return;

    applyRecordsToEditor(editor, initialRecords);
    lastAppliedVersionRef.current = initialRecordsVersion;
  }, [initialRecords, initialRecordsVersion]);

  // Seed initial visible peer cursors, keep colors synced, and prune departed peers
  // without overwriting live smoothed positions on unrelated participant updates.
  useEffect(() => {
    const activePeerIds = new Set<string>();
    const now = performance.now();
    let changedList = false;

    for (const participant of participants) {
      if (participant.socketId === selfSocketId) continue;
      activePeerIds.add(participant.socketId);

      const existing = peerCursorsRef.current.get(participant.socketId);
      if (existing) {
        if (existing.color !== participant.color) {
          existing.color = participant.color;
          changedList = true;
        }
      } else if (participant.boardCursor?.visible) {
        const seeded = updateCursorTarget(
          undefined,
          {
            x: participant.boardCursor.x,
            y: participant.boardCursor.y,
            pageId: participant.boardCursor.pageId || 'page:page',
            color: participant.color,
            visible: true,
          },
          now
        );
        peerCursorsRef.current.set(participant.socketId, seeded);
        changedList = true;
      }
    }

    for (const socketId of Array.from(peerCursorsRef.current.keys())) {
      if (!activePeerIds.has(socketId)) {
        peerCursorsRef.current.delete(socketId);
        cursorNodesRef.current.delete(socketId);
        changedList = true;
      }
    }

    if (changedList) {
      syncVisiblePeerList();
      syncAllCursorTransforms();
    }
  }, [participants, selfSocketId, syncAllCursorTransforms, syncVisiblePeerList]);

  // Listen for incoming remote board diffs, remote cursors, and disconnects over Socket.io
  useEffect(() => {
    if (!socket) return;

    const handleBoardChange = (payload: { roomId?: string; changes?: BoardRecordsDiff }) => {
      if (!payload?.changes) return;
      if (payload.roomId && payload.roomId !== roomIdRef.current) return;

      const editor = editorRef.current;
      if (!editor) {
        bufferedRemoteDiffsRef.current.push(payload.changes);
        return;
      }

      applyDiffToEditor(editor, payload.changes);
    };

    const handleBoardCursor = (payload: BoardCursorBroadcast) => {
      if (!payload || payload.roomId !== roomIdRef.current) return;
      if (payload.socketId === selfSocketIdRef.current) return;

      const prev = peerCursorsRef.current.get(payload.socketId);
      const next = updateCursorTarget(
        prev,
        {
          x: payload.cursor.x,
          y: payload.cursor.y,
          pageId: payload.cursor.pageId || editorRef.current?.getCurrentPageId() || 'page:page',
          color: payload.color,
          visible: payload.cursor.visible,
        },
        performance.now()
      );

      peerCursorsRef.current.set(payload.socketId, next);

      const visibilityOrColorChanged =
        !prev || prev.visible !== next.visible || prev.color !== next.color;
      if (visibilityOrColorChanged) {
        syncVisiblePeerList();
      }

      if (next.visible) {
        applyPeerCursorTransform(payload.socketId, next);
        ensureAnimationLoop();
      }
    };

    const handleUserLeft = (payload: { roomId?: string; socketId?: string }) => {
      if (!payload?.socketId) return;
      if (payload.roomId && payload.roomId !== roomIdRef.current) return;
      if (peerCursorsRef.current.delete(payload.socketId)) {
        cursorNodesRef.current.delete(payload.socketId);
        syncVisiblePeerList();
      }
    };

    socket.on('board-change', handleBoardChange);
    socket.on('board-cursor', handleBoardCursor);
    socket.on('user-left', handleUserLeft);
    return () => {
      socket.off('board-change', handleBoardChange);
      socket.off('board-cursor', handleBoardCursor);
      socket.off('user-left', handleUserLeft);
    };
  }, [applyPeerCursorTransform, ensureAnimationLoop, socket, syncVisiblePeerList]);

  // Cleanup store listeners, flush timers & animation loop on unmount
  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      if (cursorTrailTimerRef.current !== null) {
        window.clearTimeout(cursorTrailTimerRef.current);
        cursorTrailTimerRef.current = null;
      }
      if (rafIdRef.current !== null) {
        window.cancelAnimationFrame(rafIdRef.current);
        rafIdRef.current = null;
      }
      unsubscribeStoreRef.current?.();
      unsubscribeStoreRef.current = null;
      unsubscribeCameraRef.current?.();
      unsubscribeCameraRef.current = null;
      editorRef.current = null;
    };
  }, []);

  const handleMount = useCallback(
    (editor: Editor) => {
      editorRef.current = editor;
      editor.user.updateUserPreferences({ colorScheme: themeRef.current, locale: 'ru' });
      setZoomPercent(Math.round(editor.getZoomLevel() * 100));

      if (initialRecords && initialRecordsVersion !== lastAppliedVersionRef.current) {
        applyRecordsToEditor(editor, initialRecords);
        lastAppliedVersionRef.current = initialRecordsVersion;
      }

      if (bufferedRemoteDiffsRef.current.length > 0) {
        for (const diff of bufferedRemoteDiffsRef.current) {
          applyDiffToEditor(editor, diff);
        }
        bufferedRemoteDiffsRef.current = [];
      }

      syncAllCursorTransforms();

      unsubscribeCameraRef.current?.();
      unsubscribeCameraRef.current = editor.store.listen(
        () => {
          const pct = Math.round(editor.getZoomLevel() * 100);
          setZoomPercent((prev) => (prev === pct ? prev : pct));
          syncAllCursorTransforms();
        },
        { scope: 'session' }
      );

      unsubscribeStoreRef.current?.();
      unsubscribeStoreRef.current = editor.store.listen(
        (entry) => {
          const diff: BoardRecordsDiff = {
            added: entry.changes.added as Record<string, unknown>,
            updated: entry.changes.updated as Record<string, [unknown, unknown]>,
            removed: entry.changes.removed as Record<string, unknown>,
          };

          if (!hasChanges(diff)) return;
          mergeDiffs(pendingOutboundRef.current, diff);

          if (flushTimerRef.current === null) {
            flushTimerRef.current = window.setTimeout(flushOutbound, 40);
          }
        },
        { source: 'user', scope: 'document' }
      );
    },
    [flushOutbound, initialRecords, initialRecordsVersion, syncAllCursorTransforms]
  );

  const emitBoardCursorPoint = useCallback((clientX: number, clientY: number) => {
    const editor = editorRef.current;
    const sock = socketRef.current;
    if (!editor || !sock) return;

    const pagePoint = editor.screenToPage({ x: clientX, y: clientY });
    sock.volatile.emit('board-cursor', {
      roomId: roomIdRef.current,
      x: pagePoint.x,
      y: pagePoint.y,
      pageId: editor.getCurrentPageId(),
      visible: true,
    });
  }, []);

  const handlePointerMove = useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (!editorRef.current || !socketRef.current) return;

      const now = performance.now();
      const elapsed = now - lastCursorSentAtRef.current;

      if (elapsed >= CURSOR_EMIT_INTERVAL_MS) {
        if (cursorTrailTimerRef.current !== null) {
          window.clearTimeout(cursorTrailTimerRef.current);
          cursorTrailTimerRef.current = null;
        }
        queuedCursorPointRef.current = null;
        lastCursorSentAtRef.current = now;
        emitBoardCursorPoint(event.clientX, event.clientY);
        return;
      }

      queuedCursorPointRef.current = { x: event.clientX, y: event.clientY };
      if (cursorTrailTimerRef.current === null) {
        cursorTrailTimerRef.current = window.setTimeout(() => {
          cursorTrailTimerRef.current = null;
          const queued = queuedCursorPointRef.current;
          queuedCursorPointRef.current = null;
          if (!queued) return;
          lastCursorSentAtRef.current = performance.now();
          emitBoardCursorPoint(queued.x, queued.y);
        }, CURSOR_EMIT_INTERVAL_MS - elapsed);
      }
    },
    [emitBoardCursorPoint]
  );

  const handlePointerLeave = useCallback(() => {
    if (cursorTrailTimerRef.current !== null) {
      window.clearTimeout(cursorTrailTimerRef.current);
      cursorTrailTimerRef.current = null;
    }
    queuedCursorPointRef.current = null;

    const editor = editorRef.current;
    const sock = socketRef.current;
    if (!editor || !sock) return;

    sock.emit('board-cursor', {
      roomId: roomIdRef.current,
      x: 0,
      y: 0,
      pageId: editor.getCurrentPageId(),
      visible: false,
    });
  }, []);

  const handlePointerDownInside = useCallback(() => {
    const editor = editorRef.current;
    if (editor && !editor.getInstanceState().isFocused) {
      editor.focus();
    }
  }, []);

  const handleZoomOut = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.zoomOut(editor.getViewportScreenCenter(), { animation: { duration: 140 } });
  };

  const handleZoomReset = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.resetZoom(editor.getViewportScreenCenter(), { animation: { duration: 140 } });
  };

  const handleZoomIn = () => {
    const editor = editorRef.current;
    if (!editor) return;
    editor.zoomIn(editor.getViewportScreenCenter(), { animation: { duration: 140 } });
  };

  return (
    <section
      ref={containerRef}
      aria-label="Интерактивная доска"
      data-testid="whiteboard-pane"
      onPointerDown={handlePointerDownInside}
      onPointerMoveCapture={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      className="whiteboard-host h-full w-full bg-[#F9FAFB] dark:bg-[#101216]"
    >
      <Tldraw
        onMount={handleMount}
        autoFocus={false}
        licenseKey={import.meta.env.VITE_TLDRAW_LICENSE_KEY}
      />

      {/* Smooth 60/120fps GPU-composited remote peer cursors (clean colored pointer only) */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-25 overflow-hidden"
      >
        {visiblePeerCursors.map((peer) => (
          <div
            key={peer.socketId}
            data-testid="remote-board-cursor"
            data-peer-id={peer.socketId}
            ref={(node) => {
              if (node) {
                cursorNodesRef.current.set(peer.socketId, node);
                const state = peerCursorsRef.current.get(peer.socketId);
                if (state) {
                  applyPeerCursorTransform(peer.socketId, state);
                }
              } else {
                cursorNodesRef.current.delete(peer.socketId);
              }
            }}
            className="absolute left-0 top-0 will-change-transform"
            style={{ opacity: 0 }}
          >
            <svg
              width="22"
              height="22"
              viewBox="-2 -2 24 24"
              fill="none"
              className="-ml-0.5 -mt-0.5 drop-shadow-[0_1px_2px_rgba(0,0,0,0.45)]"
            >
              <path
                d="M0 0L15.6 10.6L8.7 11.7L5.6 18.2L0 0Z"
                fill={peer.color}
                stroke="#FFFFFF"
                strokeWidth="1.6"
                strokeLinejoin="round"
              />
            </svg>
          </div>
        ))}
      </div>

      {/* Minimalist floating zoom bar (Ctrl + wheel or buttons) */}
      <div
        role="group"
        aria-label="Масштаб доски"
        onPointerDown={(e) => e.stopPropagation()}
        className="absolute bottom-2.5 right-2.5 z-30 flex items-center gap-0.5 rounded-lg border border-slate-200 bg-white/95 p-1 text-slate-700 shadow-sm backdrop-blur dark:border-white/12 dark:bg-[#1A1E26]/95 dark:text-[#E6EDF3]"
      >
        <button
          type="button"
          onClick={handleZoomOut}
          aria-label="Уменьшить масштаб"
          title="Уменьшить (Ctrl + колесико вниз)"
          className="flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-[#9BA6B8] dark:hover:bg-white/10 dark:hover:text-white"
        >
          <Minus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
        <button
          type="button"
          onClick={handleZoomReset}
          aria-label="Сбросить масштаб до 100%"
          data-testid="board-zoom-indicator"
          title="Сбросить масштаб до 100% (или Ctrl + колесико мыши)"
          className="min-w-[48px] rounded-md px-1.5 py-1 text-center font-mono text-xs font-medium tabular-nums text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-[#D5DFEE] dark:hover:bg-white/10 dark:hover:text-white"
        >
          {zoomPercent}%
        </button>
        <button
          type="button"
          onClick={handleZoomIn}
          aria-label="Увеличить масштаб"
          title="Увеличить (Ctrl + колесико вверх)"
          className="flex h-7 w-7 items-center justify-center rounded-md text-slate-600 transition-colors hover:bg-slate-100 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-[#9BA6B8] dark:hover:bg-white/10 dark:hover:text-white"
        >
          <Plus className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
