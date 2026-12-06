import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Tldraw,
  createShapesForAssets,
  react,
  type Editor,
  type TLAsset,
  type TLRecord,
  type TLUiOverrides,
} from 'tldraw';
import 'tldraw/tldraw.css';
import { Minus, Plus } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import type {
  BoardImagePreview,
  BoardRecordsDiff,
  RoomTheme,
} from '../../shared/protocol';
import { PREMIUM_ROOM_LIMITS, type RoomLimits } from '../../shared/roomLimits';
import { PeerPointers, usePointerPresence } from './PeerPointers';
import type { PointerPoint } from '../utils/cursorSmoothing';
import { computeZoomedCamera } from '../utils/splitMath';
import { BoardImageUploadError, createBoardAssetStore } from '../services/boardAssets';

interface WhiteboardProps {
  socket: Socket | null;
  roomId: string;
  theme: RoomTheme;
  initialRecords: Record<string, unknown> | null;
  initialRecordsVersion: number;
  initialPreviews: readonly BoardImagePreview[];
  uploadToken: string | null;
  readOnly: boolean;
  limits: Readonly<RoomLimits>;
}

const boardShortcuts: TLUiOverrides = {
  actions(_editor, actions) {
    return { ...actions, redo: { ...actions.redo, kbd: '$!z,ctrl+y' } };
  },
};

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

function applyRecordsToEditor(editor: Editor, recordsMap: Record<string, unknown>, reconcile: boolean): void {
  const incoming = Object.values(recordsMap).filter(
    (rec): rec is TLRecord =>
      Boolean(rec) &&
      typeof rec === 'object' &&
      typeof (rec as TLRecord).id === 'string' &&
      typeof (rec as TLRecord).typeName === 'string'
  );

  if (!reconcile && incoming.length === 0) return;

  const ids = new Set(incoming.map((record) => record.id));
  const hasPages = incoming.some((record) => record.typeName === 'page');
  const staleRecords = reconcile ? Object.values(editor.store.serialize('document')).filter((record) =>
    !ids.has(record.id) && record.typeName !== 'document' && (record.typeName !== 'page' || hasPages || record.id !== 'page:page'),
  ) : [];

  editor.store.mergeRemoteChanges(() => {
    editor.store.put(incoming);
    editor.store.remove(staleRecords.map((record) => record.id));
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
  initialPreviews,
  uploadToken,
  readOnly,
  limits,
}: WhiteboardProps) {
  const containerRef = useRef<HTMLElement | null>(null);
  const editorRef = useRef<Editor | null>(null);
  const socketRef = useRef<Socket | null>(socket);
  const roomIdRef = useRef(roomId);
  const themeRef = useRef<RoomTheme>(theme);
  const readOnlyRef = useRef(readOnly);
  const limitsRef = useRef(limits);
  const uploadTokenRef = useRef(uploadToken);
  const unsubscribeStoreRef = useRef<(() => void) | null>(null);
  const unsubscribeCameraRef = useRef<(() => void) | null>(null);
  const pendingOutboundRef = useRef<BoardRecordsDiff>(createEmptyDiff());
  const flushTimerRef = useRef<number | null>(null);
  const bufferedRemoteDiffsRef = useRef<BoardRecordsDiff[]>([]);
  const lastAppliedVersionRef = useRef<number>(0);

  const [mountedEditor, setMountedEditor] = useState<Editor | null>(null);
  const [zoomPercent, setZoomPercent] = useState<number>(100);
  const [uploadCount, setUploadCount] = useState(0);
  const [uploadError, setUploadError] = useState('');
  const assets = useMemo(() => createBoardAssetStore(() => ({
    socket: socketRef.current,
    roomId: roomIdRef.current,
    imageBytes: limitsRef.current.imageBytes,
    uploadToken: uploadTokenRef.current,
  })), []);

  socketRef.current = socket;
  roomIdRef.current = roomId;
  themeRef.current = theme;
  readOnlyRef.current = readOnly;
  limitsRef.current = limits;
  uploadTokenRef.current = uploadToken;

  useEffect(() => {
    if (!mountedEditor) return;
    // The editor reads these values on use. Updating them keeps the current camera and undo history.
    Object.assign(mountedEditor.options, {
      maxShapesPerPage: limits.shapesPerPage,
      maxPages: limits.pages,
      maxFilesAtOnce: limits.filesPerPaste,
    });
  }, [limits, mountedEditor]);

  const flushOutbound = useCallback(() => {
    if (flushTimerRef.current !== null) {
      window.clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }

    const diff = pendingOutboundRef.current;
    pendingOutboundRef.current = createEmptyDiff();
    if (readOnlyRef.current || !hasChanges(diff)) return;

    socketRef.current?.emit('board-change', {
      roomId: roomIdRef.current,
      changes: diff,
    });
  }, []);

  const locatePointer = useCallback((point: PointerPoint, target: EventTarget) => {
    const editor = editorRef.current;
    if (!editor || !(target instanceof Element) || !target.closest('.tl-canvas')) return null;
    const bounds = editor.getViewportScreenBounds();
    if (point.x < bounds.x || point.y < bounds.y || point.x >= bounds.maxX || point.y >= bounds.maxY) return null;
    const { x, y } = editor.screenToPage(point);
    return { x, y, pageId: editor.getCurrentPageId() };
  }, []);
  const pointerHandlers = usePointerPresence({ socket, roomId, surface: 'board' }, locatePointer);
  const projectPointer = ({ x, y, pageId }: PointerPoint & { pageId: string }) => {
    const editor = editorRef.current;
    return editor?.getCurrentPageId() === pageId ? editor.pageToViewport({ x, y }) : null;
  };
  const subscribeProjection = useCallback((repaint: () => void) => {
    if (!mountedEditor) return;
    return react('project board pointers', () => {
      mountedEditor.getCamera();
      mountedEditor.getCurrentPageId();
      repaint();
    });
  }, [mountedEditor]);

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
    };

    host.addEventListener('wheel', handleWheel, { passive: false, capture: true });
    return () => {
      host.removeEventListener('wheel', handleWheel, { capture: true });
    };
  }, []);

  // Blur tldraw whenever the user clicks or focuses outside the whiteboard (e.g. Monaco editor or name input)
  // so whiteboard keyboard shortcuts like 'o', 'r', 'd', 't' never intercept code typing.
  useEffect(() => {
    const blurIfOutside = (target: EventTarget | null) => {
      const host = containerRef.current;
      const editor = editorRef.current;
      if (!host || !editor) return;
      if (target instanceof Node && !host.contains(target)) {
        if (editor.getInstanceState().isFocused) {
          editor.blur({ blurContainer: false });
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

  useEffect(() => {
    if (!mountedEditor) return;
    if (readOnly) {
      mountedEditor.cancel();
      mountedEditor.setCurrentTool('select');
      flushOutbound();
    }
    mountedEditor.updateInstanceState({ isReadonly: readOnly });
  }, [flushOutbound, mountedEditor, readOnly]);

  // Apply initial room snapshot when received from server
  useEffect(() => {
    if (!initialRecords || initialRecordsVersion === lastAppliedVersionRef.current) return;
    const editor = editorRef.current;
    if (!editor) return;

    assets.rememberPreviews(initialPreviews);
    applyRecordsToEditor(editor, initialRecords, readOnlyRef.current);
    lastAppliedVersionRef.current = initialRecordsVersion;
  }, [assets, initialPreviews, initialRecords, initialRecordsVersion]);

  useEffect(() => {
    if (!socket) return;

    const handleBoardChange = (payload: {
      roomId?: string;
      changes?: BoardRecordsDiff;
      imagePreviews?: BoardImagePreview[];
    }) => {
      if (!payload?.changes) return;
      if (payload.roomId && payload.roomId !== roomIdRef.current) return;
      if (payload.imagePreviews) assets.rememberPreviews(payload.imagePreviews);

      const editor = editorRef.current;
      if (!editor) {
        bufferedRemoteDiffsRef.current.push(payload.changes);
        return;
      }

      applyDiffToEditor(editor, payload.changes);
    };

    socket.on('board-change', handleBoardChange);
    return () => { socket.off('board-change', handleBoardChange); };
  }, [assets, socket]);

  // Cleanup board store listeners and pending document changes on unmount
  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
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
      setMountedEditor(editor);
      editor.user.updateUserPreferences({ colorScheme: themeRef.current, locale: 'ru' });
      setZoomPercent(Math.round(editor.getZoomLevel() * 100));

      if (initialRecords && initialRecordsVersion !== lastAppliedVersionRef.current) {
        assets.rememberPreviews(initialPreviews);
        applyRecordsToEditor(editor, initialRecords, readOnlyRef.current);
        lastAppliedVersionRef.current = initialRecordsVersion;
      }

      if (bufferedRemoteDiffsRef.current.length > 0) {
        for (const diff of bufferedRemoteDiffsRef.current) {
          applyDiffToEditor(editor, diff);
        }
        bufferedRemoteDiffsRef.current = [];
      }

      // Publish a pasted shape only after its file is available to other participants.
      editor.registerExternalContentHandler('files', async ({ files, point }) => {
        if (editor.getIsReadonly()) return;
        const pageId = editor.getCurrentPageId();
        const position = point ?? (editor.inputs.shiftKey
          ? editor.inputs.currentPagePoint.clone()
          : editor.getViewportPageBounds().center);
        if (files.length > editor.options.maxFilesAtOnce) {
          setUploadError('Слишком много файлов для одной вставки.');
          return;
        }

        setUploadError('');
        setUploadCount((count) => count + 1);
        try {
          const loadFile = async (file: File): Promise<TLAsset | undefined> => {
            const { imageBytes } = limitsRef.current;
            if (file.size > imageBytes) {
              setUploadError(`Размер файла превышает ${imageBytes / (1024 ** 2)} МБ.`);
              return;
            }
            try {
              return await editor.getAssetForExternalContent({ type: 'file', file });
            } catch (error) {
              setUploadError(error instanceof BoardImageUploadError ? error.message : 'Не удалось вставить файл.');
            }
          };

          const loaded: TLAsset[] = [];
          // Keep the pasted group in order and leave upload capacity for other participants.
          for (let offset = 0; offset < files.length; offset += 2) {
            const group = await Promise.all(files.slice(offset, offset + 2).map(loadFile));
            loaded.push(...group.filter((asset): asset is TLAsset => asset !== undefined));
          }
          if (editorRef.current === editor && !editor.getIsReadonly() && editor.getCurrentPageId() === pageId) {
            await createShapesForAssets(editor, loaded, position);
          }
        } finally {
          setUploadCount((count) => count - 1);
        }
      });

      unsubscribeCameraRef.current?.();
      unsubscribeCameraRef.current = editor.store.listen(
        () => {
          const pct = Math.round(editor.getZoomLevel() * 100);
          setZoomPercent((prev) => (prev === pct ? prev : pct));
        },
        { scope: 'session' }
      );

      unsubscribeStoreRef.current?.();
      unsubscribeStoreRef.current = editor.store.listen(
        (entry) => {
          if (readOnlyRef.current) return;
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
    [assets, flushOutbound, initialPreviews, initialRecords, initialRecordsVersion]
  );

  const focusBoard = (target: EventTarget) => {
    const editor = editorRef.current;
    if (editor && target instanceof Node && containerRef.current?.contains(target)) {
      editor.focus({ focusContainer: false });
    }
  };

  const handleImagePaste = (event: React.ClipboardEvent<HTMLElement>) => {
    const editor = editorRef.current;
    const target = event.target;
    if (!editor || editor.getIsReadonly() || !editor.getInstanceState().isFocused ||
        editor.getEditingShapeId() || editor.menus.hasAnyOpenMenus() ||
        !editor.user.getAreKeyboardShortcutsEnabled() ||
        (target instanceof HTMLElement && (target.isContentEditable || target.closest('input, textarea')))) return;

    const files = Array.from(event.clipboardData.files);
    if (!files.length || !files.every((file) => file.type.startsWith('image/'))) return;
    if (/\bdata-tldraw\b/.test(event.clipboardData.getData('text/html')) ||
        /\bdata-tldraw\b/.test(event.clipboardData.getData('text/plain'))) return;

    // Capture the file from this paste event before the browser clipboard changes.
    event.preventDefault();
    event.stopPropagation();
    const pasteAtCursor = editor.inputs.shiftKey !== editor.user.getIsPasteAtCursorMode();
    const point = pasteAtCursor ? editor.inputs.currentPagePoint.clone() : undefined;
    void editor.putExternalContent({ type: 'files', files, point }).catch(() => {
      setUploadError('Не удалось вставить изображение.');
    });
  };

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
      {...pointerHandlers}
      onPointerDownCapture={(event) => {
        focusBoard(event.target);
        pointerHandlers.onPointerDownCapture(event);
      }}
      onFocusCapture={(event) => focusBoard(event.target)}
      onPasteCapture={handleImagePaste}
      className="whiteboard-host h-full w-full bg-[#F9FAFB] dark:bg-[#101216]"
    >
      <Tldraw
        assets={assets}
        maxAssetSize={PREMIUM_ROOM_LIMITS.imageBytes}
        onMount={handleMount}
        overrides={boardShortcuts}
        autoFocus={false}
        licenseKey={import.meta.env.VITE_TLDRAW_LICENSE_KEY}
      />

      {(uploadCount > 0 || uploadError) && (
        <div className="absolute left-1/2 top-14 z-40 flex max-w-[90%] -translate-x-1/2 items-center gap-2 rounded-lg border border-slate-400/40 bg-white px-3 py-2 text-sm text-slate-800 shadow-md dark:bg-slate-900 dark:text-slate-100">
          {uploadError ? (
            <>
              <span role="alert">{uploadError}</span>
              <button type="button" className="px-1 text-base" aria-label="Закрыть сообщение" onClick={() => setUploadError('')}>×</button>
            </>
          ) : <span role="status">Загружаю файлы…</span>}
        </div>
      )}

      <PeerPointers
        socket={socket}
        roomId={roomId}
        surface="board"
        project={projectPointer}
        subscribeProjection={subscribeProjection}
      />

      {/* Minimalist floating zoom bar (Ctrl + wheel or buttons) */}
      <div
        role="group"
        aria-label="Масштаб доски"
        onPointerDown={(e) => e.stopPropagation()}
        className="board-zoom absolute bottom-2.5 right-2.5 z-30 flex items-center gap-0.5 rounded-lg border border-slate-200 bg-white/95 p-1 text-slate-700 shadow-sm backdrop-blur dark:border-white/12 dark:bg-[#1A1E26]/95 dark:text-[#E6EDF3]"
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
