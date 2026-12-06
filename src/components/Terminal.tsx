import { useEffect, useRef } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Loader2,
  Terminal as TerminalIcon,
  Trash2,
  XCircle,
} from 'lucide-react';
import type { ExecutionFinishedPayload, TerminalEntry } from '../../shared/protocol';
import type { RoomLimits } from '../../shared/roomLimits';
import { formatDurationMs } from '../utils/splitMath';

interface TerminalProps {
  entries: TerminalEntry[];
  isRunning: boolean;
  lastResult: ExecutionFinishedPayload | null;
  limits: Readonly<RoomLimits>;
  canClear: boolean;
  onClear: () => void;
}

export function Terminal({ entries, isRunning, lastResult, limits, canClear, onClear }: TerminalProps) {
  const scrollRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const container = scrollRef.current;
    if (!container) return;
    container.scrollTop = container.scrollHeight;
  }, [entries, isRunning]);

  const renderStatus = () => {
    if (isRunning) {
      return (
        <span
          data-testid="terminal-running-indicator"
          className="inline-flex items-center gap-1.5 font-mono text-xs font-medium text-amber-600 dark:text-amber-300 whitespace-nowrap shrink-0"
        >
          <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
          <span>[Выполняется...]</span>
        </span>
      );
    }

    if (!lastResult) return null;

    if (lastResult.timedOut) {
      return (
        <span className="inline-flex items-center gap-1.5 font-mono text-xs text-amber-600 dark:text-amber-300 whitespace-nowrap shrink-0 tabular-nums">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Таймаут ({(lastResult.timeoutMs ?? limits.executionMs) / 1000} с)</span>
          <span aria-hidden="true" className="terminal-duration text-slate-400 dark:text-[#4B5565]">
            ·
          </span>
          <span className="terminal-duration text-slate-500 dark:text-[#8B96A8]">
            {formatDurationMs(lastResult.durationMs)}
          </span>
        </span>
      );
    }

    if (lastResult.outputTruncated) {
      return (
        <span className="inline-flex items-center gap-1.5 font-mono text-xs text-amber-600 dark:text-amber-300 whitespace-nowrap shrink-0 tabular-nums">
          <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
          <span>Лимит вывода {(lastResult.maxOutputBytes ?? limits.outputBytes) / 1024} КБ</span>
          <span aria-hidden="true" className="terminal-duration text-slate-400 dark:text-[#4B5565]">
            ·
          </span>
          <span className="terminal-duration text-slate-500 dark:text-[#8B96A8]">
            {formatDurationMs(lastResult.durationMs)}
          </span>
        </span>
      );
    }

    const ok = lastResult.exitCode === 0;
    return (
      <span
        data-testid="terminal-exit-status"
        className={`inline-flex items-center gap-1.5 font-mono text-xs whitespace-nowrap shrink-0 tabular-nums ${
          ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'
        }`}
      >
        {ok ? (
          <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
        ) : (
          <XCircle className="h-3.5 w-3.5" aria-hidden="true" />
        )}
        <span>
          Код возврата: {lastResult.exitCode !== null ? lastResult.exitCode : lastResult.signal ?? '—'}
        </span>
        <span aria-hidden="true" className="terminal-duration text-slate-400 dark:text-[#4B5565]">
          ·
        </span>
        <span className="terminal-duration text-slate-500 dark:text-[#8B96A8]">
          {formatDurationMs(lastResult.durationMs)}
        </span>
      </span>
    );
  };

  return (
    <section
      aria-label="Терминал вывода Python"
      data-testid="terminal-pane"
      className="terminal-pane flex h-full w-full flex-col bg-slate-50 dark:bg-[#111318]"
    >
      {/* Terminal header */}
      <div className="terminal-toolbar flex h-10 shrink-0 items-center justify-between gap-3 border-b border-slate-200 bg-slate-100/80 px-3.5 dark:border-white/10 dark:bg-[#161920]">
        <div className="flex min-w-0 items-center gap-3">
          <div className="flex items-center gap-2 text-xs font-medium text-slate-800 dark:text-[#E6EDF3] whitespace-nowrap shrink-0">
            <TerminalIcon className="h-3.5 w-3.5 text-slate-500 dark:text-[#8B96A8]" aria-hidden="true" />
            <span>Терминал</span>
          </div>
          {renderStatus()}
        </div>

        <button
          type="button"
          onClick={onClear}
          disabled={!canClear || (entries.length === 0 && !lastResult)}
          aria-label="Очистить терминал"
          className="flex items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-200/70 hover:text-slate-900 disabled:cursor-not-allowed disabled:opacity-40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-[#9BA6B8] dark:hover:bg-white/5 dark:hover:text-[#E6EDF3] whitespace-nowrap shrink-0"
        >
          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          <span className="terminal-action-label">Очистить</span>
        </button>
      </div>

      {/* Terminal output stream */}
      <div
        ref={scrollRef}
        role="log"
        aria-live="polite"
        data-testid="terminal-output"
        className="terminal-scroll min-h-0 flex-1 overflow-y-auto px-4 py-3 font-mono text-[13px] leading-relaxed"
      >
        {entries.length === 0 && !isRunning ? (
          <div className="flex h-full items-center text-xs font-sans text-slate-500 dark:text-[#687487]">
            Нажмите «Запустить код» или Ctrl+Shift+F10.
          </div>
        ) : (
          <pre className="m-0 whitespace-pre-wrap break-words font-mono">
            {isRunning && entries.length === 0 && (
              <span className="text-amber-600 dark:text-amber-300/90">[Выполняется...]</span>
            )}
            {entries.map((entry) => {
              const colorClass =
                entry.stream === 'stderr'
                  ? 'text-rose-600 dark:text-rose-400'
                  : entry.stream === 'system'
                    ? 'text-amber-700 dark:text-amber-300'
                    : 'text-slate-900 dark:text-[#E6EDF3]';
              return (
                <span key={entry.id} className={colorClass}>
                  {entry.text}
                </span>
              );
            })}
          </pre>
        )}
      </div>
    </section>
  );
}
