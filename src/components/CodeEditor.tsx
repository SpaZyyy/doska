import { useCallback, useEffect, useRef, useState } from 'react';
import type { Socket } from 'socket.io-client';
import Editor, { loader, type OnMount } from '@monaco-editor/react';
import * as monaco from 'monaco-editor/editor/editor.api.js';
import 'monaco-editor/features/register.all.js';
import 'monaco-editor/editor/browser/coreCommands.js';
import 'monaco-editor/editor/contrib/find/browser/findController.js';
import 'monaco-editor/languages/definitions/python/register.js';
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import { Download, FileCode2, Play, Square } from 'lucide-react';
import {
  PARTICIPANT_COLORS,
  type EditorCursorState,
  type RoomParticipant,
  type RoomTheme,
} from '../../shared/protocol';
import { PeerPointers, usePointerPresence } from './PeerPointers';
import type { PointerPoint } from '../utils/cursorSmoothing';

// Configure Monaco locally so it loads offline without external CDN requests
if (typeof self !== 'undefined') {
  (self as unknown as { MonacoEnvironment?: { getWorker: () => Worker } }).MonacoEnvironment = {
    getWorker() {
      return new editorWorker();
    },
  };
}
loader.config({ monaco });

interface CodeEditorProps {
  socket: Socket | null;
  code: string;
  roomId: string;
  theme: RoomTheme;
  remoteSyncVersion: number;
  isRunning: boolean;
  readOnly: boolean;
  canRun: boolean;
  maxSelections: number;
  remotePeers: RoomParticipant[];
  onLocalCodeChange: (nextCode: string) => void;
  onLocalCursorChange: (cursor: EditorCursorState | null) => void;
  onRunCode: () => void;
  onStopCode: () => void;
}

const selectionColors = PARTICIPANT_COLORS.map(
  (color, index) => `.peer-code-selection-${index} { --peer-selection-color: ${color}; }`,
).join('\n');

interface PeerCaret extends monaco.editor.IContentWidget {
  element: HTMLSpanElement;
  position: monaco.IPosition;
}

function createPeerCaret(socketId: string, position: monaco.IPosition): PeerCaret {
  const element = document.createElement('span');
  element.className = 'peer-text-caret';
  element.setAttribute('aria-hidden', 'true');
  return {
    element,
    position,
    getId: () => `peer-caret-${socketId}`,
    getDomNode: () => element,
    getPosition() {
      return {
        position: this.position,
        preference: [monaco.editor.ContentWidgetPositionPreference.EXACT],
      };
    },
  };
}

export function CodeEditor({
  socket,
  code,
  roomId,
  theme,
  remoteSyncVersion,
  isRunning,
  readOnly,
  canRun,
  maxSelections,
  remotePeers,
  onLocalCodeChange,
  onLocalCursorChange,
  onRunCode,
  onStopCode,
}: CodeEditorProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const editorSurfaceRef = useRef<HTMLDivElement>(null);
  const [mountedEditor, setMountedEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const caretsRef = useRef(new Map<string, PeerCaret>());
  const selectionsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const isRemoteUpdateRef = useRef(false);
  const lastAppliedSyncVersionRef = useRef<number>(remoteSyncVersion);
  const latestCodePropRef = useRef<string>(code);
  const maxSelectionsRef = useRef(maxSelections);
  maxSelectionsRef.current = maxSelections;
  const onRunCodeRef = useRef(onRunCode);
  const onLocalCursorChangeRef = useRef(onLocalCursorChange);

  latestCodePropRef.current = code;
  onRunCodeRef.current = onRunCode;
  onLocalCursorChangeRef.current = onLocalCursorChange;

  // Native DOM guard: stop keyboard events from bubbling to document.body where tldraw hotkeys listen
  useEffect(() => {
    const el = sectionRef.current;
    if (!el) return;

    const stopNative = (event: KeyboardEvent) => {
      event.stopPropagation();
    };

    el.addEventListener('keydown', stopNative);
    el.addEventListener('keyup', stopNative);
    el.addEventListener('keypress', stopNative);
    return () => {
      el.removeEventListener('keydown', stopNative);
      el.removeEventListener('keyup', stopNative);
      el.removeEventListener('keypress', stopNative);
    };
  }, []);

  const locatePointer = useCallback(({ x, y }: PointerPoint) => {
    const bounds = editorSurfaceRef.current?.getBoundingClientRect();
    if (!bounds || !bounds.width || !bounds.height ||
      x < bounds.left || x >= bounds.right || y < bounds.top || y >= bounds.bottom) {
      return null;
    }
    return { x: (x - bounds.left) / bounds.width, y: (y - bounds.top) / bounds.height, pageId: 'editor' };
  }, []);
  const pointerHandlers = usePointerPresence({ socket, roomId, surface: 'editor' }, locatePointer);
  const projectPointer = ({ x, y }: PointerPoint) => {
    const surface = editorSurfaceRef.current;
    return surface ? { x: x * surface.clientWidth, y: y * surface.clientHeight } : null;
  };
  const subscribeProjection = useCallback((repaint: () => void) => {
    const surface = editorSurfaceRef.current;
    if (!surface) return;
    const observer = new ResizeObserver(repaint);
    observer.observe(surface);
    return () => observer.disconnect();
  }, []);

  // Re-measure Monaco font metrics whenever async web fonts (JetBrains Mono) finish loading.
  // Without this, Monaco caches the fallback system font's narrower character width before swap,
  // shifting both local/remote carets and bracket boxes ~1 character left of the rendered text.
  useEffect(() => {
    if (typeof document === 'undefined' || !('fonts' in document)) return;

    let cancelled = false;
    const remeasure = () => {
      if (cancelled) return;
      monaco.editor.remeasureFonts();
      editorRef.current?.layout();
    };

    void Promise.allSettled([
      document.fonts.ready,
      document.fonts.load('400 14px "JetBrains Mono"'),
      document.fonts.load('500 14px "JetBrains Mono"'),
    ]).then(remeasure);

    document.fonts.addEventListener('loadingdone', remeasure);
    return () => {
      cancelled = true;
      document.fonts.removeEventListener('loadingdone', remeasure);
    };
  }, []);

  // Apply ONLY genuine remote code updates (never overwrite fast local typing)
  useEffect(() => {
    if (remoteSyncVersion === lastAppliedSyncVersionRef.current) return;
    const editor = editorRef.current;
    if (!editor) return;

    lastAppliedSyncVersionRef.current = remoteSyncVersion;
    const nextCode = latestCodePropRef.current;
    if (editor.getValue() === nextCode) return;

    isRemoteUpdateRef.current = true;
    try {
      // The room synchronizes whole documents. Reset history when a peer
      // changes the document so undo never replays edits at obsolete offsets.
      const view = editor.saveViewState();
      editor.setValue(nextCode);
      if (view) editor.restoreViewState(view);
    } finally {
      isRemoteUpdateRef.current = false;
    }
  }, [remoteSyncVersion]);

  useEffect(() => {
    if (!mountedEditor) return;
    const model = mountedEditor.getModel();
    if (!model) return;

    const carets = caretsRef.current;
    const activeIds = new Set<string>();
    const decorations: monaco.editor.IModelDeltaDecoration[] = [];
    for (const peer of remotePeers) {
      if (!peer.editorCursor) continue;
      const position = model.validatePosition(peer.editorCursor);
      activeIds.add(peer.socketId);
      let caret = carets.get(peer.socketId);
      if (!caret) {
        caret = createPeerCaret(peer.socketId, position);
        carets.set(peer.socketId, caret);
        mountedEditor.addContentWidget(caret);
      } else {
        caret.position = position;
        mountedEditor.layoutContentWidget(caret);
      }
      caret.element.title = peer.name;
      caret.element.style.setProperty('--peer-color', peer.color);
      caret.element.style.height = `${mountedEditor.getOption(monaco.editor.EditorOption.lineHeight)}px`;

      const colorIndex = PARTICIPANT_COLORS.findIndex((color) => color === peer.color);
      for (const selection of peer.editorCursor.selections ?? []) {
        const range = model.validateRange(monaco.Range.lift(selection));
        if (range.isEmpty()) continue;
        decorations.push({
          range,
          options: {
            className: `peer-code-selection peer-code-selection-${colorIndex}`,
            stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
          },
        });
      }
    }
    selectionsRef.current?.set(decorations);

    for (const [id, caret] of carets) {
      if (activeIds.has(id)) continue;
      mountedEditor.removeContentWidget(caret);
      carets.delete(id);
    }
  }, [code, mountedEditor, remotePeers]);

  const handleMount: OnMount = (editor, monacoInstance) => {
    editorRef.current = editor;
    caretsRef.current = new Map();
    selectionsRef.current = editor.createDecorationsCollection();
    setMountedEditor(editor);

    if (editor.getValue() !== latestCodePropRef.current) {
      isRemoteUpdateRef.current = true;
      try {
        editor.setValue(latestCodePropRef.current);
      } finally {
        isRemoteUpdateRef.current = false;
      }
    }
    lastAppliedSyncVersionRef.current = remoteSyncVersion;

    if (typeof document !== 'undefined' && 'fonts' in document) {
      void document.fonts.ready.then(() => {
        monacoInstance.editor.remeasureFonts();
        editor.layout();
      });
    }

    editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Enter, () => {
      onRunCodeRef.current();
    });

    const publishCursor = () => {
      if (isRemoteUpdateRef.current || !editor.hasTextFocus()) return;
      const position = editor.getPosition();
      if (!position) return;
      const selections = (editor.getSelections() ?? [])
        .filter((range) => !range.isEmpty())
        .slice(0, maxSelectionsRef.current)
        .map(({ startLineNumber, startColumn, endLineNumber, endColumn }) => ({
          startLineNumber, startColumn, endLineNumber, endColumn,
        }));
      onLocalCursorChangeRef.current({ ...position, selections });
    };
    editor.onDidFocusEditorText(publishCursor);
    editor.onDidChangeCursorSelection(publishCursor);
    editor.onDidBlurEditorText(() => onLocalCursorChangeRef.current(null));
  };

  const handleChange = useCallback((value: string | undefined) => {
    if (isRemoteUpdateRef.current || readOnly) return;
    onLocalCodeChange(value ?? '');
  }, [onLocalCodeChange, readOnly]);

  const handleExportCode = () => {
    const currentText = editorRef.current ? editorRef.current.getValue() : code;
    const blob = new Blob([currentText], { type: 'text/x-python;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `main_${roomId}.py`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
  };

  return (
    <section
      ref={sectionRef}
      aria-label="Редактор кода Python"
      data-testid="code-editor-pane"
      className="code-editor flex h-full w-full flex-col bg-white dark:bg-[#1E1E1E]"
    >
      <style>{selectionColors}</style>

      {/* Editor toolbar */}
      <div className="editor-toolbar flex h-11 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-slate-50 px-2 sm:px-3.5 dark:border-white/10 dark:bg-[#161920]">
        <div className="flex min-w-0 items-center gap-2 text-xs font-medium text-slate-800 dark:text-[#E6EDF3] whitespace-nowrap shrink-0">
          <FileCode2 className="h-3.5 w-3.5 text-sky-600 dark:text-sky-400" aria-hidden="true" />
          <span className="font-mono">main.py</span>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportCode}
            aria-label="Экспорт кода"
            title="Скачать файл .py"
            className="flex items-center gap-1.5 rounded-md border border-slate-300 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:border-white/12 dark:bg-white/5 dark:text-[#D5DFEE] dark:hover:bg-white/10 dark:hover:text-white whitespace-nowrap shrink-0"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            <span className="editor-action-label">Экспорт .py</span>
          </button>

          {isRunning ? (
            <button
              type="button"
              onClick={onStopCode}
              disabled={!canRun}
              aria-label="Остановить код"
              className="flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors disabled:opacity-45 disabled:cursor-not-allowed hover:bg-rose-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 dark:bg-rose-500/15 dark:text-rose-200 dark:hover:bg-rose-500/25 whitespace-nowrap shrink-0"
            >
              <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              <span className="editor-action-label">Остановить</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onRunCode}
              disabled={!canRun}
              aria-label="Запустить код"
              aria-keyshortcuts="Control+Shift+F10"
              title="Запустить Python (Ctrl+Shift+F10)"
              className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors disabled:opacity-45 disabled:cursor-not-allowed hover:bg-emerald-500 active:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              <span className="editor-action-label">Запустить код</span>
            </button>
          )}
        </div>
      </div>

      {/* Monaco Editor surface */}
      <div ref={editorSurfaceRef} {...pointerHandlers} className="relative isolate min-h-0 flex-1">
        <Editor
          defaultLanguage="python"
          language="python"
          theme={theme === 'dark' ? 'vs-dark' : 'vs'}
          defaultValue={code}
          onMount={handleMount}
          onChange={handleChange}
          loading={
            <div className="flex h-full w-full items-center justify-center bg-white text-xs text-slate-500 dark:bg-[#1E1E1E] dark:text-[#8B96A8]">
              Загрузка редактора Python...
            </div>
          }
          options={{
            readOnly,
            fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace',
            fontLigatures: false,
            fontSize: 14,
            lineHeight: 22,
            minimap: { enabled: false },
            scrollBeyondLastLine: false,
            automaticLayout: true,
            tabSize: 4,
            insertSpaces: true,
            wordWrap: 'on',
            padding: { top: 14, bottom: 14 },
            smoothScrolling: true,
            cursorBlinking: 'smooth',
            renderLineHighlight: 'all',
            bracketPairColorization: { enabled: true },
          }}
        />
        <PeerPointers
          socket={socket}
          roomId={roomId}
          surface="editor"
          project={projectPointer}
          subscribeProjection={subscribeProjection}
        />
      </div>
    </section>
  );
}
