import React, { useEffect, useMemo, useRef } from 'react';
import Editor, { loader, type OnMount } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/editor/editor.worker.js?worker';
import { Download, FileCode2, Play, Square } from 'lucide-react';
import type { RoomParticipant, RoomTheme } from '../../shared/protocol';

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
  code: string;
  roomId: string;
  theme: RoomTheme;
  remoteSyncVersion: number;
  isRunning: boolean;
  remotePeers: RoomParticipant[];
  onLocalCodeChange: (nextCode: string) => void;
  onLocalCursorChange: (cursor: { lineNumber: number; column: number } | null) => void;
  onRunCode: () => void;
  onStopCode: () => void;
}

function toSafeCssToken(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/**
 * Computes a minimal single-range edit between current and next text
 * so remote updates preserve the local user's cursor as closely as possible.
 */
function applyMinimalRemoteEdit(
  editor: monaco.editor.IStandaloneCodeEditor,
  nextCode: string
): void {
  const model = editor.getModel();
  if (!model) return;

  const current = model.getValue();
  if (current === nextCode) return;

  const selection = editor.getSelection();

  let prefixLen = 0;
  const minLen = Math.min(current.length, nextCode.length);
  while (prefixLen < minLen && current.charCodeAt(prefixLen) === nextCode.charCodeAt(prefixLen)) {
    prefixLen++;
  }

  let currentEnd = current.length;
  let nextEnd = nextCode.length;
  while (
    currentEnd > prefixLen &&
    nextEnd > prefixLen &&
    current.charCodeAt(currentEnd - 1) === nextCode.charCodeAt(nextEnd - 1)
  ) {
    currentEnd--;
    nextEnd--;
  }

  const startPos = model.getPositionAt(prefixLen);
  const endPos = model.getPositionAt(currentEnd);
  const replacement = nextCode.slice(prefixLen, nextEnd);

  model.pushEditOperations(
    selection ? [selection] : [],
    [
      {
        range: new monaco.Range(
          startPos.lineNumber,
          startPos.column,
          endPos.lineNumber,
          endPos.column
        ),
        text: replacement,
        forceMoveMarkers: true,
      },
    ],
    () => (selection ? [selection] : null)
  );
}

export function CodeEditor({
  code,
  roomId,
  theme,
  remoteSyncVersion,
  isRunning,
  remotePeers,
  onLocalCodeChange,
  onLocalCursorChange,
  onRunCode,
  onStopCode,
}: CodeEditorProps) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const decorationsRef = useRef<monaco.editor.IEditorDecorationsCollection | null>(null);
  const isRemoteUpdateRef = useRef(false);
  const lastAppliedSyncVersionRef = useRef<number>(remoteSyncVersion);
  const latestCodePropRef = useRef<string>(code);
  const onRunCodeRef = useRef(onRunCode);
  const onLocalCursorChangeRef = useRef(onLocalCursorChange);
  const lastCursorSentAtRef = useRef<number>(0);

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
      applyMinimalRemoteEdit(editor, nextCode);
    } finally {
      isRemoteUpdateRef.current = false;
    }
  }, [remoteSyncVersion]);

  // Clean colored caret only (no obstructing floating username tag over code lines)
  const remoteCursorStyles = useMemo(() => {
    return remotePeers
      .filter((peer) => peer.editorCursor !== null)
      .map((peer) => {
        const cls = `remote-caret-${toSafeCssToken(peer.socketId)}`;
        const safeColor = /^#[0-9A-Fa-f]{6}$/.test(peer.color) ? peer.color : '#0EA5E9';
        return `
          .${cls} {
            border-left: 2px solid ${safeColor};
            margin-left: -1px;
            pointer-events: none;
          }
        `;
      })
      .join('\n');
  }, [remotePeers]);

  // Render remote peers' live cursors in Monaco via decorations
  useEffect(() => {
    const editor = editorRef.current;
    const collection = decorationsRef.current;
    if (!editor || !collection) return;
    const model = editor.getModel();
    if (!model) return;

    const lineCount = model.getLineCount();
    const nextDecorations: monaco.editor.IModelDeltaDecoration[] = [];

    for (const peer of remotePeers) {
      if (!peer.editorCursor) continue;
      const line = Math.min(Math.max(1, peer.editorCursor.lineNumber), lineCount);
      const maxCol = model.getLineMaxColumn(line);
      const col = Math.min(Math.max(1, peer.editorCursor.column), maxCol);
      const cls = `remote-caret-${toSafeCssToken(peer.socketId)}`;

      nextDecorations.push({
        range: new monaco.Range(line, col, line, col),
        options: {
          className: cls,
          stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
        },
      });
    }

    collection.set(nextDecorations);
  }, [remotePeers, code]);

  const handleMount: OnMount = (editor, monacoInstance) => {
    editorRef.current = editor;
    decorationsRef.current = editor.createDecorationsCollection([]);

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

    let pendingCursorTimer: number | null = null;
    let queuedCursor: { lineNumber: number; column: number } | null = null;

    editor.onDidChangeCursorPosition((event) => {
      const nextPos = {
        lineNumber: event.position.lineNumber,
        column: event.position.column,
      };
      const now = performance.now();
      const elapsed = now - lastCursorSentAtRef.current;

      if (elapsed >= 16) {
        if (pendingCursorTimer !== null) {
          window.clearTimeout(pendingCursorTimer);
          pendingCursorTimer = null;
        }
        queuedCursor = null;
        lastCursorSentAtRef.current = now;
        onLocalCursorChangeRef.current(nextPos);
        return;
      }

      queuedCursor = nextPos;
      if (pendingCursorTimer === null) {
        pendingCursorTimer = window.setTimeout(() => {
          pendingCursorTimer = null;
          if (!queuedCursor) return;
          lastCursorSentAtRef.current = performance.now();
          onLocalCursorChangeRef.current(queuedCursor);
          queuedCursor = null;
        }, 16 - elapsed);
      }
    });

    editor.onDidBlurEditorText(() => {
      if (pendingCursorTimer !== null) {
        window.clearTimeout(pendingCursorTimer);
        pendingCursorTimer = null;
      }
      queuedCursor = null;
      onLocalCursorChangeRef.current(null);
    });
  };

  const handleChange = (value: string | undefined) => {
    if (isRemoteUpdateRef.current) return;
    onLocalCodeChange(value ?? '');
  };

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

  const stopKeyPropagation = (event: React.KeyboardEvent<HTMLElement>) => {
    event.stopPropagation();
  };

  return (
    <section
      ref={sectionRef}
      aria-label="Редактор кода Python"
      data-testid="code-editor-pane"
      onKeyDown={stopKeyPropagation}
      onKeyUp={stopKeyPropagation}
      onKeyPress={stopKeyPropagation}
      className="flex h-full w-full flex-col bg-white dark:bg-[#1E1E1E]"
    >
      {remoteCursorStyles && <style>{remoteCursorStyles}</style>}

      {/* Editor toolbar */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-slate-50 px-3.5 dark:border-white/10 dark:bg-[#161920]">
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
            <span>Экспорт .py</span>
          </button>

          {isRunning ? (
            <button
              type="button"
              onClick={onStopCode}
              className="flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-50 px-3 py-1.5 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-400 dark:bg-rose-500/15 dark:text-rose-200 dark:hover:bg-rose-500/25 whitespace-nowrap shrink-0"
            >
              <Square className="h-3 w-3 fill-current" aria-hidden="true" />
              <span>Остановить</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={onRunCode}
              title="Запустить Python (Ctrl+Enter)"
              className="flex items-center gap-1.5 rounded-md bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-500 active:bg-emerald-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 whitespace-nowrap shrink-0"
            >
              <Play className="h-3.5 w-3.5 fill-current" aria-hidden="true" />
              <span>Запустить код</span>
            </button>
          )}
        </div>
      </div>

      {/* Monaco Editor surface */}
      <div className="relative min-h-0 flex-1">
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
      </div>
    </section>
  );
}
