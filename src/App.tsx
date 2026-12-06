import React, { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { nanoid } from 'nanoid';
import { Check, Link2, Moon, Pencil, Sun, Users } from 'lucide-react';
import type { Socket } from 'socket.io-client';
import {
  DEFAULT_ROOM_PERMISSIONS,
  MAX_USER_NAME_LENGTH,
  type BoardImagePreview,
  type BoardRecordsDiff,
  type EditorCursorBroadcast,
  type EditorCursorState,
  type ExecutionFinishedPayload,
  type RoomParticipant,
  type RoomPermissions,
  type RoomStatePayload,
  type RoomTheme,
  type RoomUsersPayload,
  type TerminalEntry,
  type TerminalOutputPayload,
  type ThemeChangePayload,
} from '../shared/protocol';
import { roomLimits } from '../shared/roomLimits';
import { SplitPane } from './components/SplitPane';
import { Terminal } from './components/Terminal';
import { createRoomBoard, readRoomBootstrap } from './services/roomBoard';
import { createRoomSocket } from './services/socket';
import { preloadRoomImages } from './services/roomImages';
import { formatParticipantCount, resolveOrCreateRoomId } from './utils/splitMath';
import {
  getOrCreateBrowserUserId,
  getSavedUserName,
  saveBrowserUserName,
} from './utils/userIdentity';

const loadWhiteboard = () => import('./components/Whiteboard');
const loadCodeEditor = () => import('./components/CodeEditor');
const Whiteboard = lazy(() => loadWhiteboard().then(({ Whiteboard }) => ({ default: Whiteboard })));
const CodeEditor = lazy(() => loadCodeEditor().then(({ CodeEditor }) => ({ default: CodeEditor })));

function PanelLoading({ children }: { children: React.ReactNode }) {
  return (
    <p role="status" className="grid h-full place-items-center text-sm text-slate-500 dark:text-slate-400">
      {children}
    </p>
  );
}

type LayoutPreset = 'board' | 'split' | 'code';

const STACKED_WORKSPACE = '(max-width: 1100px) and (orientation: portrait), (max-width: 640px)';

const PRESET_WIDTHS: Record<LayoutPreset, number> = {
  board: 72,
  split: 50,
  code: 28,
};

export default function App() {
  const [roomId] = useState<string>(() => {
    const { roomId: resolved, generated } = resolveOrCreateRoomId(window.location.search, () =>
      nanoid(10)
    );
    if (generated) {
      const nextUrl = `${window.location.pathname}?room=${encodeURIComponent(resolved)}`;
      window.history.replaceState(null, '', nextUrl);
    }
    return resolved;
  });

  const [bootstrap] = useState(() => readRoomBootstrap(roomId));

  // Synchronized room-wide theme (changes for ALL participants in the room)
  const [theme, setTheme] = useState<RoomTheme>(bootstrap?.theme ?? 'dark');

  const [browserUserId] = useState<string>(() => getOrCreateBrowserUserId());
  const savedNameRef = useRef<string | null>(getSavedUserName());
  const [displayName, setDisplayName] = useState<string>(savedNameRef.current ?? 'Пользователь 1');
  const [selfColor, setSelfColor] = useState<string>('#0EA5E9');
  const [selfSocketId, setSelfSocketId] = useState<string | null>(null);
  const [participants, setParticipants] = useState<RoomParticipant[]>([]);
  const [participantsMenuOpen, setParticipantsMenuOpen] = useState<boolean>(false);
  const participantsMenuRef = useRef<HTMLDivElement | null>(null);

  // Inline username editing state
  const [isEditingName, setIsEditingName] = useState<boolean>(false);
  const [nameDraft, setNameDraft] = useState<string>('');
  const nameInputRef = useRef<HTMLInputElement | null>(null);

  const [socket, setSocket] = useState<Socket | null>(null);
  const [connectionState, setConnectionState] = useState<'connecting' | 'connected' | 'reconnecting'>(
    'connecting'
  );
  const [participantCount, setParticipantCount] = useState<number>(1);
  const [roomError, setRoomError] = useState<{ message: string; blocked?: boolean } | null>(null);
  const [permissions, setPermissions] = useState<RoomPermissions>(DEFAULT_ROOM_PERMISSIONS);

  const [premium, setPremium] = useState(bootstrap?.premium === true);
  const limits = roomLimits(premium);
  const activeLimits = useRef(limits);

  // Code state
  const [code, setCode] = useState(bootstrap?.code ?? '');
  const codeRef = useRef(code);
  const [remoteSyncVersion, setRemoteSyncVersion] = useState<number>(0);

  const [roomBoard] = useState(() => {
    const board = createRoomBoard();
    if (bootstrap) board.replace({ records: bootstrap.boardRecords, previews: [], readOnly: true });
    return board;
  });
  const [hasRoomState, setHasRoomState] = useState(false);
  const receivedRoomState = useRef(false);
  const preloadedRoomImages = useRef(false);
  const [boardUploadGrant, setBoardUploadGrant] = useState<{ socketId: string; token: string } | null>(null);

  // Terminal & execution state
  const [terminalEntries, setTerminalEntries] = useState<TerminalEntry[]>(bootstrap?.terminal ?? []);
  const [isRunning, setIsRunning] = useState(bootstrap?.isRunning ?? false);
  const [lastExecutionResult, setLastExecutionResult] = useState<ExecutionFinishedPayload | null>(
    null
  );

  // Split pane state
  const [horizontalSplit, setHorizontalSplit] = useState(50);
  const [stackedSplit, setStackedSplit] = useState(50);
  const [stackedWorkspace, setStackedWorkspace] = useState(() => window.matchMedia(STACKED_WORKSPACE).matches);
  const workspaceSplit = stackedWorkspace ? stackedSplit : horizontalSplit;
  const setWorkspaceSplit = stackedWorkspace ? setStackedSplit : setHorizontalSplit;
  const [verticalSplit, setVerticalSplit] = useState<number>(66);

  useEffect(() => {
    const query = window.matchMedia(STACKED_WORKSPACE);
    const update = () => setStackedWorkspace(query.matches);
    query.addEventListener('change', update);
    return () => query.removeEventListener('change', update);
  }, []);

  // Copy link feedback
  const [copiedLink, setCopiedLink] = useState<boolean>(false);
  const copyTimerRef = useRef<number | null>(null);

  // Sync Tailwind dark root class whenever room theme changes
  useEffect(() => {
    document.documentElement.classList.toggle('dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    const getRoom = () => ({
      roomId,
      name: savedNameRef.current,
      bootstrapRevision: receivedRoomState.current ? undefined : bootstrap?.snapshotRevision,
    });
    const client = createRoomSocket(getRoom);
    setSocket(client);

    let joinFallback: number | undefined;
    let terminalFrame: number | undefined;
    let outputBuffer: TerminalEntry[] = [];
    const resetOutputBuffer = () => {
      if (terminalFrame !== undefined) window.cancelAnimationFrame(terminalFrame);
      terminalFrame = undefined;
      outputBuffer = [];
    };
    const clearJoinFallback = () => window.clearTimeout(joinFallback);
    client.on('connect', () => {
      setSelfSocketId(client.id ?? null);
      // A server from before room entry was included in the handshake can still accept an explicit join.
      clearJoinFallback();
      joinFallback = window.setTimeout(() => client.emit('join-room', getRoom()), 2500);
    });

    client.on('disconnect', () => {
      clearJoinFallback();
      setBoardUploadGrant(null);
      setConnectionState('reconnecting');
    });

    client.on('room-error', (error: { message: string; blocked?: boolean }) => {
      clearJoinFallback();
      setRoomError(error);
    });

    const applyRoomPremium = (enabled: boolean) => {
      activeLimits.current = roomLimits(enabled);
      setPremium(enabled);
    };
    client.on('room-premium', (state: { roomId: string; premium: boolean }) => {
      if (state.roomId === roomId) applyRoomPremium(state.premium);
    });

    client.on('room-state', (state: RoomStatePayload) => {
      if (state.roomId !== roomId) return;
      clearJoinFallback();
      setRoomError(null);
      setConnectionState('connected');
      applyRoomPremium(state.premium === true);
      const nextPermissions = state.permissions ?? DEFAULT_ROOM_PERMISSIONS;
      setPermissions(nextPermissions);
      if (state.theme === 'dark' || state.theme === 'light') {
        setTheme(state.theme);
      }
      if (!state.reuseBootstrap || !bootstrap) {
        codeRef.current = state.code;
        setCode(state.code);
        setRemoteSyncVersion((v) => v + 1);
        const previews = state.boardPreviews ?? [];
        if (!preloadedRoomImages.current) {
          preloadRoomImages(state.boardRecords, previews);
          preloadedRoomImages.current = true;
        }
        roomBoard.replace({
          records: state.boardRecords,
          previews,
          readOnly: !nextPermissions.draw || Boolean(bootstrap && !receivedRoomState.current),
        });
        resetOutputBuffer();
        setTerminalEntries(state.terminal);
      }
      receivedRoomState.current = true;
      setHasRoomState(true);
      setBoardUploadGrant(state.boardUploadToken && state.self
        ? { socketId: state.self.socketId, token: state.boardUploadToken }
        : null);
      setIsRunning(state.isRunning);
      setParticipantCount(state.participantCount);
      setParticipants(state.participants ?? []);

      if (state.self) {
        setSelfSocketId(state.self.socketId);
        setDisplayName(state.self.name);
        setSelfColor(state.self.color);
      }

      if (state.lastExitCode !== null) {
        setLastExecutionResult({
          roomId,
          exitCode: state.lastExitCode,
          signal: null,
          timedOut: false,
          outputTruncated: false,
          durationMs: 0,
        });
      }
    });

    client.on('board-change', (payload: {
      roomId: string;
      changes: BoardRecordsDiff;
      imagePreviews?: BoardImagePreview[];
    }) => {
      if (payload.roomId === roomId && payload.changes) roomBoard.apply(payload);
    });

    client.on('theme-change', (payload: ThemeChangePayload) => {
      if (payload.roomId !== roomId) return;
      if (payload.theme === 'dark' || payload.theme === 'light') {
        setTheme(payload.theme);
      }
    });

    client.on('room-users', (payload: RoomUsersPayload) => {
      if (payload.roomId !== roomId) return;
      setParticipantCount(payload.participantCount);
      setParticipants(payload.participants ?? []);
      const me = (payload.participants ?? []).find((p) => p.socketId === client.id);
      if (me) {
        setDisplayName(me.name);
        setSelfColor(me.color);
      }
    });

    client.on('editor-cursor', (payload: EditorCursorBroadcast) => {
      if (payload.roomId !== roomId) return;
      setParticipants((prev) =>
        prev.map((peer) =>
          peer.socketId === payload.socketId
            ? { ...peer, name: payload.name, color: payload.color, editorCursor: payload.cursor }
            : peer
        )
      );
    });

    client.on('user-left', (payload: { roomId?: string; socketId?: string }) => {
      if (payload.roomId && payload.roomId !== roomId) return;
      if (!payload.socketId) return;
      setParticipants((prev) => prev.filter((peer) => peer.socketId !== payload.socketId));
    });

    client.on('code-change', (payload: { roomId?: string; code?: string }) => {
      if (payload.roomId && payload.roomId !== roomId) return;
      if (typeof payload.code !== 'string' || payload.code === codeRef.current) return;
      codeRef.current = payload.code;
      setCode(payload.code);
      setRemoteSyncVersion((v) => v + 1);
    });

    client.on('execution-started', (payload: { roomId?: string }) => {
      if (payload.roomId && payload.roomId !== roomId) return;
      setIsRunning(true);
      setLastExecutionResult(null);
    });

    client.on('terminal-output', (payload: TerminalOutputPayload) => {
      if (payload.roomId !== roomId) return;
      outputBuffer.push(payload.entry);
      if (terminalFrame !== undefined) return;
      terminalFrame = window.requestAnimationFrame(() => {
        const batch = outputBuffer;
        outputBuffer = [];
        terminalFrame = undefined;
        setTerminalEntries((prev) => [...prev, ...batch].slice(-activeLimits.current.terminalEntries));
      });
    });

    client.on('execution-finished', (payload: ExecutionFinishedPayload) => {
      if (payload.roomId !== roomId) return;
      setIsRunning(false);
      setLastExecutionResult(payload);
    });

    client.on('clear-terminal', (payload: { roomId?: string }) => {
      if (payload.roomId && payload.roomId !== roomId) return;
      resetOutputBuffer();
      setTerminalEntries([]);
      setLastExecutionResult(null);
    });

    client.connect();
    if (bootstrap && !preloadedRoomImages.current) {
      preloadRoomImages(bootstrap.boardRecords, []);
      preloadedRoomImages.current = true;
    }
    void loadWhiteboard().catch(() => {});
    void loadCodeEditor().catch(() => {});
    return () => {
      clearJoinFallback();
      resetOutputBuffer();
      client.disconnect();
      setSocket(null);
    };
  }, [bootstrap, roomBoard, roomId]);

  useEffect(() => {
    if (isEditingName) {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [isEditingName]);

  // Close participants popover on outside click / Escape
  useEffect(() => {
    if (!participantsMenuOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (
        participantsMenuRef.current &&
        !participantsMenuRef.current.contains(event.target as Node)
      ) {
        setParticipantsMenuOpen(false);
      }
    };
    const handleKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setParticipantsMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleKey);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleKey);
    };
  }, [participantsMenuOpen]);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  const handleToggleRoomTheme = useCallback(() => {
    if (!permissions.draw) return;
    const nextTheme: RoomTheme = theme === 'dark' ? 'light' : 'dark';
    setTheme(nextTheme);
    socket?.emit('theme-change', { roomId, theme: nextTheme });
  }, [permissions.draw, roomId, socket, theme]);

  const handleStartEditName = () => {
    setNameDraft(displayName);
    setIsEditingName(true);
  };

  const handleCommitName = () => {
    const saved = saveBrowserUserName(nameDraft);
    setIsEditingName(false);
    if (!saved) return;

    savedNameRef.current = saved;
    setDisplayName(saved);
    socket?.emit('update-user-name', { roomId, name: saved });
  };

  const handleNameKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === 'Enter') {
      event.preventDefault();
      handleCommitName();
    } else if (event.key === 'Escape') {
      event.preventDefault();
      setIsEditingName(false);
    }
  };

  const handleLocalCodeChange = useCallback(
    (nextCode: string) => {
      if (!permissions.editCode || nextCode === codeRef.current) return;
      codeRef.current = nextCode;
      setCode(nextCode);
      socket?.emit('code-change', { roomId, code: nextCode });
    },
    [permissions.editCode, roomId, socket]
  );

  const handleLocalEditorCursorChange = useCallback(
    (cursor: EditorCursorState | null) => {
      if (!socket?.connected) return;
      if (!cursor) {
        socket.emit('editor-cursor', { roomId, cleared: true });
      } else {
        socket.emit('editor-cursor', { roomId, ...cursor });
      }
    },
    [roomId, socket]
  );

  const canRunCode = connectionState === 'connected' && !roomError && permissions.runCode;

  const handleRunCode = useCallback(() => {
    if (!socket?.connected || !canRunCode || isRunning) return;
    socket.emit('run-code', permissions.editCode ? { roomId, code: codeRef.current } : { roomId });
  }, [canRunCode, isRunning, permissions.editCode, roomId, socket]);

  useEffect(() => {
    if (!canRunCode) return;

    const runKeyboardShortcut = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== 'F10' ||
          !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;

      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) handleRunCode();
    };

    window.addEventListener('keydown', runKeyboardShortcut, true);
    return () => window.removeEventListener('keydown', runKeyboardShortcut, true);
  }, [canRunCode, handleRunCode]);

  const handleStopCode = useCallback(() => {
    if (permissions.runCode) socket?.emit('stop-code', { roomId });
  }, [permissions.runCode, roomId, socket]);

  const handleClearTerminal = useCallback(() => {
    if (permissions.runCode) socket?.emit('clear-terminal', { roomId });
  }, [permissions.runCode, roomId, socket]);

  const handleCopyInviteLink = useCallback(async () => {
    const shareUrl = window.location.href;
    try {
      await navigator.clipboard.writeText(shareUrl);
    } catch {
      const textarea = document.createElement('textarea');
      textarea.value = shareUrl;
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      document.execCommand('copy');
      document.body.removeChild(textarea);
    }

    setCopiedLink(true);
    if (copyTimerRef.current !== null) {
      window.clearTimeout(copyTimerRef.current);
    }
    copyTimerRef.current = window.setTimeout(() => setCopiedLink(false), 2000);
  }, []);

  const remotePeers = useMemo(
    () => participants.filter((peer) => peer.socketId !== selfSocketId),
    [participants, selfSocketId]
  );

  const visibleLegendParticipants = useMemo(() => {
    if (participants.length > 0) return participants;
    return [
      {
        socketId: selfSocketId ?? 'self',
        userId: browserUserId,
        name: displayName,
        color: selfColor,
        boardCursor: null,
        editorCursor: null,
      },
    ];
  }, [browserUserId, displayName, participants, selfColor, selfSocketId]);

  const inlineParticipants = visibleLegendParticipants.slice(0, 3);
  const overflowCount = Math.max(0, visibleLegendParticipants.length - inlineParticipants.length);

  const activePreset: LayoutPreset | null =
    Math.abs(workspaceSplit - PRESET_WIDTHS.board) <= 2
      ? 'board'
      : Math.abs(workspaceSplit - PRESET_WIDTHS.split) <= 2
        ? 'split'
        : Math.abs(workspaceSplit - PRESET_WIDTHS.code) <= 2
          ? 'code'
          : null;

  if (roomError) {
    return (
      <main className="grid h-dvh place-items-center bg-[#0e141f] p-5 text-slate-100">
        <div className="w-full max-w-md rounded-xl border border-slate-800 bg-[#151f2e] p-6">
          <h1 className="text-xl font-semibold">{roomError.blocked ? 'Профиль заблокирован' : 'Вход в комнату недоступен'}</h1>
          <p className="mt-2 text-sm text-slate-300" role="alert">{roomError.message}</p>
          <div className="mt-5 flex flex-wrap gap-3">
            <button
              className="rounded-lg bg-sky-400 px-3 py-2 text-sm font-medium text-slate-950"
              type="button"
              onClick={() => window.location.reload()}
            >
              Повторить
            </button>
            {!roomError.blocked && (
              <a className="rounded-lg border border-slate-600 px-3 py-2 text-sm" href="/">Создать комнату</a>
            )}
          </div>
        </div>
      </main>
    );
  }

  const disabledFeatures = [
    permissions.draw ? '' : 'рисование',
    permissions.editCode ? '' : 'редактирование кода',
    permissions.runCode ? '' : 'запуск Python',
  ].filter(Boolean);

  return (
    <div className="flex h-dvh w-full flex-col overflow-hidden bg-slate-50 text-slate-900 dark:bg-[#0F1115] dark:text-[#E6EDF3]">
      {/* Compact dual-theme top bar */}
      <header className="workspace-header flex h-12 shrink-0 items-center justify-between gap-2 border-b border-slate-200 bg-white px-2 sm:gap-4 sm:px-4 dark:border-white/10 dark:bg-[#0F1115]">
        {/* Left: Layout presets + room ID + participant count & color legend */}
        <div className="flex min-w-0 items-center gap-2 sm:gap-4">
          <div
            role="group"
            aria-label="Пропорции экрана"
            className="hidden sm:flex items-center gap-1 rounded-md bg-slate-100 p-0.5 dark:bg-[#181C24]"
          >
            {(
              [
                { id: 'board', label: 'Доска' },
                { id: 'split', label: '50 / 50' },
                { id: 'code', label: 'Код' },
              ] as const
            ).map((preset) => {
              const selected = activePreset === preset.id;
              return (
                <button
                  key={preset.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setWorkspaceSplit(PRESET_WIDTHS[preset.id])}
                  className={`rounded px-2.5 py-1 text-xs font-medium transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 whitespace-nowrap shrink-0 ${
                    selected
                      ? 'bg-white text-slate-950 shadow-xs dark:bg-[#28303E] dark:text-white'
                      : 'text-slate-600 hover:text-slate-900 dark:text-[#8B96A8] dark:hover:text-[#E6EDF3]'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="flex min-w-0 items-center gap-2.5 text-xs text-slate-600 dark:text-[#9BA6B8]">
            <span
              className="hidden xl:inline font-mono tabular-nums text-slate-700 dark:text-[#C9D3E3] whitespace-nowrap shrink-0"
              data-testid="room-id-display"
            >
              Комната: {roomId}
            </span>
            <span aria-hidden="true" className="hidden xl:inline text-slate-300 dark:text-[#4B5565]">
              ·
            </span>

            {/* Participant count + color-coded names legend */}
            <div className="relative flex min-w-0 items-center gap-2.5" ref={participantsMenuRef}>
              <button
                type="button"
                onClick={() => setParticipantsMenuOpen((prev) => !prev)}
                aria-expanded={participantsMenuOpen}
                aria-label="Список участников комнаты"
                data-testid="participant-count"
                className="inline-flex items-center gap-1.5 rounded-md px-1.5 py-1 text-xs font-medium tabular-nums text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:text-[#C9D3E3] dark:hover:bg-white/8 dark:hover:text-white whitespace-nowrap shrink-0"
              >
                <Users className="h-3.5 w-3.5 text-slate-500 dark:text-[#8B96A8]" aria-hidden="true" />
                <span>{formatParticipantCount(participantCount)}</span>
              </button>

              <div
                data-testid="participants-legend"
                className="hidden xl:flex min-w-0 items-center gap-3 overflow-hidden"
              >
                {inlineParticipants.map((participant) => {
                  const isSelf = participant.socketId === selfSocketId;
                  return (
                    <span
                      key={participant.socketId}
                      className="inline-flex items-center gap-1.5 text-xs text-slate-700 dark:text-[#D5DFEE] whitespace-nowrap shrink-0"
                    >
                      <span
                        className="h-2.5 w-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: participant.color }}
                        aria-hidden="true"
                      />
                      <span className="max-w-[120px] truncate font-medium">
                        {participant.name}
                      </span>
                      {isSelf && (
                        <span className="text-[11px] text-slate-400 dark:text-[#7D8A9E]">(вы)</span>
                      )}
                    </span>
                  );
                })}
                {overflowCount > 0 && (
                  <button
                    type="button"
                    onClick={() => setParticipantsMenuOpen((prev) => !prev)}
                    className="text-xs font-medium text-sky-600 hover:underline dark:text-sky-400 whitespace-nowrap shrink-0"
                  >
                    +{overflowCount}
                  </button>
                )}
              </div>

              {participantsMenuOpen && (
                <div
                  role="dialog"
                  aria-label="Участники комнаты"
                  className="absolute left-0 top-full z-40 mt-2 w-60 rounded-lg border border-slate-200 bg-white p-2 shadow-xl dark:border-white/12 dark:bg-[#161920]"
                >
                  <div className="px-2 pb-1.5 text-[11px] font-medium text-slate-500 dark:text-[#8B96A8]">
                    Участники и цвета курсоров
                  </div>
                  <ul className="space-y-1">
                    {visibleLegendParticipants.map((participant) => {
                      const isSelf = participant.socketId === selfSocketId;
                      return (
                        <li
                          key={participant.socketId}
                          className="flex items-center justify-between gap-2 rounded-md px-2 py-1.5 text-xs text-slate-800 dark:text-[#E6EDF3]"
                        >
                          <span className="flex min-w-0 items-center gap-2">
                            <span
                              className="h-2.5 w-2.5 rounded-full shrink-0"
                              style={{ backgroundColor: participant.color }}
                              aria-hidden="true"
                            />
                            <span className="truncate font-medium">{participant.name}</span>
                          </span>
                          {isSelf && (
                            <span className="text-[11px] text-slate-400 dark:text-[#7D8A9E] shrink-0">
                              вы
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>

            {connectionState !== 'connected' && (
              <>
                <span aria-hidden="true" className="text-slate-300 dark:text-[#4B5565]">
                  ·
                </span>
                <span className="text-amber-600 dark:text-amber-300 whitespace-nowrap shrink-0">
                  {connectionState === 'connecting' ? 'Подключение...' : 'Переподключение...'}
                </span>
              </>
            )}
          </div>
        </div>

        {/* Right: Synced Room Theme toggle + Editable Display Name + Copy Invite Link */}
        <div className="flex items-center gap-2.5 shrink-0">
          <button
            type="button"
            onClick={handleToggleRoomTheme}
            disabled={!hasRoomState || !permissions.draw}
            aria-label={
              theme === 'dark'
                ? 'Включить светлую тему для всех участников'
                : 'Включить тёмную тему для всех участников'
            }
            data-testid="theme-toggle-button"
            title="Переключить тему доски и редактора для всех участников комнаты"
            className="flex items-center gap-1.5 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:border-white/10 dark:bg-[#161A22] dark:text-[#E6EDF3] dark:hover:border-white/20 dark:hover:bg-[#1E2430] dark:hover:text-white whitespace-nowrap shrink-0"
          >
            {theme === 'dark' ? (
              <>
                <Sun className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
                <span className="hidden lg:inline">Светлая</span>
              </>
            ) : (
              <>
                <Moon className="h-3.5 w-3.5 text-slate-600" aria-hidden="true" />
                <span className="hidden lg:inline">Тёмная</span>
              </>
            )}
          </button>

          {isEditingName ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleCommitName();
              }}
              className="flex items-center gap-1.5"
            >
              <input
                ref={nameInputRef}
                type="text"
                aria-label="Имя пользователя"
                maxLength={MAX_USER_NAME_LENGTH}
                value={nameDraft}
                onChange={(e) => setNameDraft(e.target.value)}
                onKeyDown={handleNameKeyDown}
                onKeyUp={(e) => e.stopPropagation()}
                onBlur={handleCommitName}
                placeholder="Ваше имя"
                className="h-7 w-24 sm:w-36 rounded-md border border-sky-500/70 bg-white px-2.5 text-xs text-slate-900 placeholder-slate-400 focus:outline-none focus:ring-2 focus:ring-sky-500/40 dark:bg-[#181C24] dark:text-white dark:placeholder-[#687487]"
              />
            </form>
          ) : (
            <button
              type="button"
              onClick={handleStartEditName}
              aria-label="Изменить имя пользователя"
              data-testid="user-name-button"
              title="Нажмите, чтобы изменить имя (сохраняется в браузере)"
              className="flex items-center gap-2 rounded-md border border-slate-200 bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-800 transition-colors hover:bg-slate-100 hover:text-slate-950 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-500 dark:border-white/10 dark:bg-[#161A22] dark:text-[#E6EDF3] dark:hover:border-white/20 dark:hover:bg-[#1E2430] dark:hover:text-white whitespace-nowrap shrink-0"
            >
              <span
                className="h-2.5 w-2.5 rounded-full shrink-0"
                style={{ backgroundColor: selfColor }}
                aria-hidden="true"
              />
              <span className="max-w-20 truncate sm:max-w-[120px]">{displayName}</span>
              <Pencil className="h-3 w-3 text-slate-400 dark:text-[#7D8A9E]" aria-hidden="true" />
            </button>
          )}

          <button
            type="button"
            onClick={handleCopyInviteLink}
            aria-label={copiedLink ? 'Ссылка скопирована' : 'Скопировать ссылку'}
            className="flex items-center gap-1.5 rounded-md bg-sky-600 px-3.5 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-sky-500 active:bg-sky-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-400 whitespace-nowrap shrink-0"
          >
            {copiedLink ? (
              <>
                <Check className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">Ссылка скопирована</span>
              </>
            ) : (
              <>
                <Link2 className="h-3.5 w-3.5" aria-hidden="true" />
                <span className="hidden lg:inline">Скопировать ссылку</span>
              </>
            )}
          </button>
        </div>
      </header>

      {disabledFeatures.length > 0 && (
        <p role="status" className="shrink-0 border-b border-amber-300/20 bg-amber-50 px-3 py-1.5 text-xs text-amber-900 dark:bg-amber-950/35 dark:text-amber-200">
          Администратор ограничил: {disabledFeatures.join(', ')}.
        </p>
      )}

      {/* Workspace */}
      <main className="min-h-0 flex-1 overflow-hidden">
        {hasRoomState || bootstrap ? (
          <SplitPane
            direction={stackedWorkspace ? 'vertical' : 'horizontal'}
            sizePercent={workspaceSplit}
            onChangeSize={setWorkspaceSplit}
            resetPercent={50}
            minPercent={22}
            maxPercent={78}
            dividerLabel={stackedWorkspace ? 'Изменить высоту доски и редактора' : 'Изменить ширину доски и редактора'}
            first={
              <Suspense fallback={<PanelLoading>Открываю доску…</PanelLoading>}>
                <Whiteboard
                  socket={socket}
                  roomId={roomId}
                  theme={theme}
                  limits={limits}
                  roomBoard={roomBoard}
                  uploadToken={boardUploadGrant && boardUploadGrant.socketId === socket?.id ? boardUploadGrant.token : null}
                  readOnly={!hasRoomState || !permissions.draw}
                />
              </Suspense>
            }
            second={
              <SplitPane
                direction="vertical"
                sizePercent={verticalSplit}
                onChangeSize={setVerticalSplit}
                minPercent={30}
                maxPercent={82}
                dividerLabel="Изменить высоту редактора и терминала"
                first={
                  <Suspense fallback={<PanelLoading>Загружаю редактор Python…</PanelLoading>}>
                    <CodeEditor
                      socket={socket}
                      code={code}
                      roomId={roomId}
                      theme={theme}
                      remoteSyncVersion={remoteSyncVersion}
                      isRunning={isRunning}
                      readOnly={!hasRoomState || !permissions.editCode}
                      canRun={canRunCode}
                      maxSelections={limits.editorSelections}
                      remotePeers={remotePeers}
                      onLocalCodeChange={handleLocalCodeChange}
                      onLocalCursorChange={handleLocalEditorCursorChange}
                      onRunCode={handleRunCode}
                      onStopCode={handleStopCode}
                    />
                  </Suspense>
                }
                second={
                  <Terminal
                    entries={terminalEntries}
                    isRunning={isRunning}
                    lastResult={lastExecutionResult}
                    limits={limits}
                    canClear={hasRoomState && permissions.runCode}
                    onClear={handleClearTerminal}
                  />
                }
              />
            }
          />
        ) : <PanelLoading>Открываю комнату…</PanelLoading>}
      </main>
    </div>
  );
}
