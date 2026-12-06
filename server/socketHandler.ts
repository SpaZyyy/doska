import crypto from 'node:crypto';
import { constants as bufferLimits } from 'node:buffer';
import { totalmem } from 'node:os';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { TLRecord } from '@tldraw/tlschema';
import { Server as SocketIOServer } from 'socket.io';
import {
  isValidRoomId,
  isValidTheme,
  type BoardCursorBroadcast,
  type EditorCursorBroadcast,
  type EditorCursorState,
  type EditorSelectionRange,
  type ExecutionFinishedPayload,
  type ExecutionStartedPayload,
  type PointerSurface,
  type RoomParticipant,
  type RoomPermission,
  type RoomStatePayload,
  type RoomUsersPayload,
  type TerminalEntry,
  type TerminalOutputPayload,
  type ThemeChangePayload,
} from '../shared/protocol.ts';
import { runPythonCode } from './pythonRunner.ts';
import type { RoomData, RoomStore } from './roomStore.ts';
import type { ModerationStore } from './moderation.ts';
import type { BoardAssets } from './boardAssets.ts';

export interface ModerationNotifications {
  permissionsChanged: (roomId: string, userId: string) => void;
  roomPremiumChanged: (roomId: string, premium: boolean) => void;
  participantBanned: (userId: string) => void;
}

const BLOCKED_MESSAGE = 'Этот профиль заблокирован администратором доски.';

const MAX_CONCURRENT_PYTHON_RUNS = 2;

export function attachSocketServer(
  httpServer: HttpServer,
  allowedOrigins: string[] | boolean,
  moderation: ModerationStore,
  boardAssets: BoardAssets,
  store: RoomStore,
) {
  const io = new SocketIOServer(httpServer, {
    cors: {
      origin: allowedOrigins,
      methods: ['GET', 'POST'],
      credentials: true,
    },
    // A single transport packet still needs to fit in a JavaScript string.
    maxHttpBufferSize: Math.min(bufferLimits.MAX_STRING_LENGTH, totalmem()),
    perMessageDeflate: {
      threshold: 16 * 1024,
      clientNoContextTakeover: true,
      serverNoContextTakeover: true,
      zlibDeflateOptions: { level: 3 },
      concurrencyLimit: 4,
    },
  });

  let standardRuns = 0;

  const cleanIdleRooms = () => {
    store.refreshOccupiedRooms();
    store.pruneIdleRooms();
    boardAssets.prune((roomId) => Boolean(store.getRoom(roomId)));
  };
  cleanIdleRooms();
  const cleanupInterval = setInterval(() => {
    try {
      cleanIdleRooms();
    } catch (error) {
      console.error('Could not clean up expired rooms:', error);
    }
  }, 30 * 60 * 1000);
  cleanupInterval.unref();
  httpServer.once('close', () => clearInterval(cleanupInterval));

  const identities = new WeakMap<IncomingMessage, { userId: string; fresh: boolean }>();
  const identify = (request: IncomingMessage) => {
    const known = identities.get(request);
    if (known) return known;
    const verified = moderation.readIdentity(request.headers.cookie);
    const identity = { userId: verified ?? moderation.createParticipantId(), fresh: !verified };
    identities.set(request, identity);
    return identity;
  };

  io.engine.on('initial_headers', (headers, request) => {
    const { userId, fresh } = identify(request);
    if (fresh) headers['Set-Cookie'] = moderation.identityCookie(userId);
  });

  const sendRoomState = (room: RoomData, participant: RoomParticipant, bootstrapRevision?: unknown) => {
    const socket = io.sockets.sockets.get(participant.socketId);
    if (!socket) return;
    const permissions = moderation.permissionsFor(room.roomId, participant.userId);
    const state = store.serializeRoomState(room, participant);
    const reuseBootstrap = bootstrapRevision === room.snapshotRevision;
    socket.emit('room-state', {
      ...state,
      ...(reuseBootstrap && { boardRecords: {}, code: '', terminal: [], reuseBootstrap: true }),
      permissions,
      boardUploadToken: permissions.draw ? socket.data.boardUploadToken : null,
    } satisfies RoomStatePayload);
  };

  io.on('connection', (socket) => {
    const { userId } = identify(socket.request);
    socket.data.userId = userId;
    if (moderation.isBanned(userId)) {
      socket.emit('room-error', { message: BLOCKED_MESSAGE, blocked: true });
      socket.disconnect();
      return;
    }

    let currentRoomId: string | null = null;
    const allowed = (roomId: string, permission: RoomPermission) =>
      !moderation.isBanned(userId) && moderation.permissionsFor(roomId, userId)[permission];

    const uploadToken = boardAssets.allowUploads((roomId) =>
      currentRoomId === roomId && allowed(roomId, 'draw'),
    );
    socket.data.boardUploadToken = uploadToken;
    socket.on('board-upload-token', (ack: unknown) => {
      if (typeof ack !== 'function') return;
      ack(currentRoomId && allowed(currentRoomId, 'draw') ? uploadToken : null);
    });

    const broadcastUsers = (roomId: string) => {
      const room = store.getRoom(roomId);
      if (!room) return;
      const usersPayload: RoomUsersPayload = {
        roomId,
        participantCount: room.participants.size,
        participants: store.getParticipantsList(room),
      };
      io.to(roomId).emit('room-users', usersPayload);
    };

    const leaveCurrentRoom = () => {
      if (!currentRoomId) return;
      const roomId = currentRoomId;
      socket.leave(roomId);
      const room = store.removeParticipant(roomId, socket.id);
      if (room) {
        io.to(roomId).emit('user-left', { roomId, socketId: socket.id });
        broadcastUsers(roomId);
      }
      currentRoomId = null;
    };

    const joinRoom = (rawPayload: unknown, fromHandshake = false) => {
      let rawRoomId: unknown = rawPayload;
      let preferredName: string | null | undefined;
      let bootstrapRevision: unknown;

      if (rawPayload && typeof rawPayload === 'object') {
        const obj = rawPayload as { roomId?: unknown; name?: unknown; bootstrapRevision?: unknown };
        rawRoomId = obj.roomId;
        if (fromHandshake) bootstrapRevision = obj.bootstrapRevision;
        if (typeof obj.name === 'string') preferredName = obj.name;
      }

      if (!isValidRoomId(rawRoomId)) {
        socket.emit('room-error', { message: 'Некорректный идентификатор комнаты.' });
        return;
      }

      let restoredRoom;
      try {
        restoredRoom = store.restoreRoom(rawRoomId);
      } catch (error) {
        console.error('Could not open saved room:', rawRoomId, error);
        socket.emit('room-error', { message: 'Не удалось открыть сохранённую комнату. Попробуйте позже.' });
        return;
      }
      if (currentRoomId !== rawRoomId && restoredRoom?.admissionLocked) {
        socket.emit('room-error', { message: 'Администратор временно закрыл вход в эту комнату.' });
        return;
      }

      if (currentRoomId && currentRoomId !== rawRoomId) {
        leaveCurrentRoom();
      }

      currentRoomId = rawRoomId;
      socket.join(rawRoomId);
      const { room, participant } = store.addParticipant(
        rawRoomId,
        socket.id,
        userId,
        preferredName
      );

      // Send full authoritative room state to the newly joined participant
      sendRoomState(room, participant, bootstrapRevision);

      // Notify everyone in the room of updated participant list
      broadcastUsers(rawRoomId);
    };
    socket.on('join-room', (payload: unknown) => joinRoom(payload));

    socket.on('update-user-name', (payload: unknown) => {
      if (!currentRoomId || !payload || typeof payload !== 'object') return;
      const { name } = payload as { name?: unknown };
      const updated = store.updateParticipantName(currentRoomId, socket.id, name);
      if (!updated) return;

      broadcastUsers(currentRoomId);

      // Refresh the label next to the participant's current pointer.
      if (updated.boardCursor) {
        const cursorBroadcast: BoardCursorBroadcast = {
          roomId: currentRoomId,
          socketId: updated.socketId,
          userId: updated.userId,
          name: updated.name,
          color: updated.color,
          cursor: updated.boardCursor,
        };
        socket.to(currentRoomId).emit('board-cursor', cursorBroadcast);
      }
    });

    socket.on('theme-change', (payload: unknown) => {
      if (!currentRoomId || !allowed(currentRoomId, 'draw') || !payload || typeof payload !== 'object') return;
      const { theme } = payload as { theme?: unknown };
      if (!isValidTheme(theme)) return;

      const updatedTheme = store.updateTheme(currentRoomId, theme);
      const themeBroadcast: ThemeChangePayload = {
        roomId: currentRoomId,
        theme: updatedTheme,
      };
      io.to(currentRoomId).emit('theme-change', themeBroadcast);
    });

    socket.on('board-cursor', (payload: unknown) => {
      if (!currentRoomId || !payload || typeof payload !== 'object') return;
      const { x, y, pageId, visible, surface, sampleTime } = payload as {
        x?: unknown;
        y?: unknown;
        pageId?: unknown;
        visible?: unknown;
        surface?: unknown;
        sampleTime?: unknown;
      };

      if (
        typeof x !== 'number' ||
        !Number.isFinite(x) ||
        typeof y !== 'number' ||
        !Number.isFinite(y)
      ) {
        return;
      }

      const pointerSurface: PointerSurface = surface === 'editor' ? 'editor' : 'board';
      if (pointerSurface === 'editor' && (x < 0 || x > 1 || y < 0 || y > 1)) return;
      const cursor = {
        x,
        y,
        surface: pointerSurface,
        sampleTime: typeof sampleTime === 'number' && Number.isFinite(sampleTime) && sampleTime >= 0
          ? sampleTime
          : undefined,
        pageId: pointerSurface === 'editor'
          ? 'editor'
          : (typeof pageId === 'string' && pageId.length <= 64 ? pageId : 'page:page'),
        visible: visible !== false,
        lastActivityTimestamp: Date.now(),
      };

      const participant = store.updateBoardCursor(currentRoomId, socket.id, cursor);
      if (!participant) return;

      const broadcast: BoardCursorBroadcast = {
        roomId: currentRoomId,
        socketId: participant.socketId,
        userId: participant.userId,
        name: participant.name,
        color: participant.color,
        cursor,
      };
      socket.to(currentRoomId).emit('board-cursor', broadcast);
    });

    socket.on('editor-cursor', (payload: unknown) => {
      if (!currentRoomId || !payload || typeof payload !== 'object') return;
      const { lineNumber, column, cleared, selections } = payload as {
        lineNumber?: unknown;
        column?: unknown;
        cleared?: unknown;
        selections?: unknown;
      };

      let nextCursor: EditorCursorState | null = null;
      if (cleared !== true) {
        if (!isEditorCoordinate(lineNumber) || !isEditorCoordinate(column)) return;
        nextCursor = { lineNumber, column };
        if (Array.isArray(selections)) {
          nextCursor.selections = selections
            .slice(0, store.limitsFor(currentRoomId).editorSelections)
            .map(readEditorSelection)
            .filter((range) => range !== null);
        }
      }

      const participant = store.updateEditorCursor(currentRoomId, socket.id, nextCursor);
      if (!participant) return;

      const broadcast: EditorCursorBroadcast = {
        roomId: currentRoomId,
        socketId: participant.socketId,
        userId: participant.userId,
        name: participant.name,
        color: participant.color,
        cursor: nextCursor,
      };
      socket.to(currentRoomId).emit('editor-cursor', broadcast);
    });

    socket.on('code-change', (payload: unknown) => {
      if (!currentRoomId || !allowed(currentRoomId, 'editCode') || !payload || typeof payload !== 'object') return;
      const { code } = payload as { code?: unknown };
      if (typeof code !== 'string' || code === store.getRoom(currentRoomId)?.code) return;
      if (Buffer.byteLength(code, 'utf8') > store.limitsFor(currentRoomId).codeBytes) return;

      store.updateCode(currentRoomId, code);
      socket.to(currentRoomId).emit('code-change', {
        roomId: currentRoomId,
        code,
        senderId: socket.id,
      });
    });

    socket.on('board-change', (payload: unknown) => {
      if (!currentRoomId || !allowed(currentRoomId, 'draw') || !payload || typeof payload !== 'object') return;
      const { changes } = payload as { changes?: unknown };
      if (!changes) return;
      const limit = store.limitsFor(currentRoomId).boardUpdateBytes;
      if (Number.isFinite(limit) && Buffer.byteLength(JSON.stringify(changes), 'utf8') > limit) return;
      const diff = store.applyBoardDiff(currentRoomId, changes);
      if (!diff) return;

      const records = [...Object.values(diff.added), ...Object.values(diff.updated).map((pair) => pair[1])];
      const sources = [...boardAssetSources(records as TLRecord[])];
      for (const src of sources) boardAssets.retain(currentRoomId, src);

      socket.to(currentRoomId).emit('board-change', {
        roomId: currentRoomId,
        changes: diff,
        senderId: socket.id,
      });
    });

    socket.on('clear-terminal', () => {
      if (!currentRoomId || !allowed(currentRoomId, 'runCode')) return;
      store.clearTerminal(currentRoomId);
      io.to(currentRoomId).emit('clear-terminal', { roomId: currentRoomId });
    });

    socket.on('stop-code', () => {
      if (!currentRoomId || !allowed(currentRoomId, 'runCode')) return;
      const room = store.getRoom(currentRoomId);
      if (room?.activeRun) {
        room.activeRun.cancel();
      }
    });

    socket.on('run-code', (payload: unknown) => {
      if (!currentRoomId || !allowed(currentRoomId, 'runCode')) return;
      const roomId = currentRoomId;
      const room = store.getOrCreateRoom(roomId);

      if (room.isRunning) {
        return;
      }

      const rawCode =
        allowed(roomId, 'editCode') && payload && typeof payload === 'object' &&
          typeof (payload as { code?: unknown }).code === 'string'
          ? (payload as { code: string }).code
          : room.code;

      const limits = store.limitsFor(roomId);
      const premium = !Number.isFinite(limits.executionMs);
      const errorMessage = Buffer.byteLength(rawCode, 'utf8') > limits.codeBytes
        ? `Ошибка: размер кода превышает ${limits.codeBytes / 1024} КБ.\n`
        : !premium && standardRuns >= MAX_CONCURRENT_PYTHON_RUNS
          ? 'Все среды Python заняты. Повторите запуск через несколько секунд.\n'
          : null;
      if (errorMessage) {
        const errEntry: TerminalEntry = {
          id: crypto.randomUUID(),
          stream: 'system',
          text: errorMessage,
          timestamp: Date.now(),
        };
        store.appendTerminal(roomId, errEntry);
        io.to(roomId).emit('terminal-output', { roomId, entry: errEntry } satisfies TerminalOutputPayload);
        return;
      }

      if (room.code !== rawCode) {
        store.updateCode(roomId, rawCode);
        socket.to(roomId).emit('code-change', { roomId, code: rawCode, senderId: socket.id });
      }
      if (!premium) standardRuns += 1;
      room.isRunning = true;
      room.lastExitCode = null;
      store.clearTerminal(roomId);

      io.to(roomId).emit('clear-terminal', { roomId });
      const startedPayload: ExecutionStartedPayload = {
        roomId,
        startedAt: Date.now(),
      };
      io.to(roomId).emit('execution-started', startedPayload);

      const handle = runPythonCode(rawCode, {
        timeoutMs: limits.executionMs,
        maxCodeBytes: limits.codeBytes,
        maxOutputBytes: limits.outputBytes,
        memoryBytes: limits.pythonMemoryBytes,
        prioritize: premium,
        onChunk: (stream, text) => {
          const entry: TerminalEntry = {
            id: crypto.randomUUID(),
            stream,
            text,
            timestamp: Date.now(),
          };
          store.appendTerminal(roomId, entry);
          const outputPayload: TerminalOutputPayload = { roomId, entry };
          io.to(roomId).emit('terminal-output', outputPayload);
        },
      });

      room.activeRun = handle;
      room.activeRunUserId = userId;

      handle.done
        .finally(() => { if (!premium) standardRuns -= 1; })
        .then((result) => {
          room.isRunning = false;
          room.activeRun = null;
          room.activeRunUserId = null;
          room.lastExitCode = result.exitCode;
          store.persistRoom(roomId);

          const finishedPayload: ExecutionFinishedPayload = {
            roomId,
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            outputTruncated: result.outputTruncated,
            durationMs: result.durationMs,
            timeoutMs: Number.isFinite(limits.executionMs) ? limits.executionMs : undefined,
            maxOutputBytes: Number.isFinite(limits.outputBytes) ? limits.outputBytes : undefined,
          };
          io.to(roomId).emit('execution-finished', finishedPayload);
        })
        .catch((err: unknown) => {
          room.isRunning = false;
          room.activeRun = null;
          room.activeRunUserId = null;
          room.lastExitCode = 1;
          const message = err instanceof Error ? err.message : 'Неизвестная ошибка выполнения';
          const entry: TerminalEntry = {
            id: crypto.randomUUID(),
            stream: 'stderr',
            text: `${message}\n`,
            timestamp: Date.now(),
          };
          store.appendTerminal(roomId, entry);
          io.to(roomId).emit('terminal-output', { roomId, entry } satisfies TerminalOutputPayload);
          io.to(roomId).emit('execution-finished', {
            roomId,
            exitCode: 1,
            signal: null,
            timedOut: false,
            outputTruncated: false,
            durationMs: 0,
          } satisfies ExecutionFinishedPayload);
        });
    });

    socket.on('disconnect', () => {
      boardAssets.revokeUploads(uploadToken);
      leaveCurrentRoom();
    });

    if (socket.handshake.auth.roomId !== undefined) joinRoom(socket.handshake.auth, true);
  });

  const notifications: ModerationNotifications = {
    permissionsChanged(roomId, userId) {
      const room = store.getRoom(roomId);
      if (!room) return;
      const permissions = moderation.permissionsFor(roomId, userId);
      if (!permissions.runCode && room.activeRunUserId === userId) room.activeRun?.cancel();
      for (const participant of room.participants.values()) {
        if (participant.userId !== userId) continue;
        sendRoomState(room, participant);
      }
    },
    roomPremiumChanged(roomId, premium) {
      store.roomPremiumChanged(roomId);
      io.to(roomId).emit('room-premium', { roomId, premium });
    },
    participantBanned(userId) {
      for (const room of store.listRooms()) {
        if (room.activeRunUserId === userId) room.activeRun?.cancel();
      }
      for (const socket of io.sockets.sockets.values()) {
        if (socket.data.userId !== userId) continue;
        socket.emit('room-error', { message: BLOCKED_MESSAGE, blocked: true });
        socket.disconnect();
      }
    },
  };

  return { io, store, notifications };
}

function* boardAssetSources(records: Iterable<TLRecord>): Iterable<string | null> {
  for (const record of records) {
    if (record.typeName === 'asset' && (record.type === 'image' || record.type === 'video')) {
      yield record.props.src;
    }
  }
}

function isEditorCoordinate(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function readEditorSelection(input: unknown): EditorSelectionRange | null {
  if (!input || typeof input !== 'object') return null;
  const { startLineNumber, startColumn, endLineNumber, endColumn } = input as Partial<EditorSelectionRange>;
  if (!isEditorCoordinate(startLineNumber) || !isEditorCoordinate(startColumn) ||
      !isEditorCoordinate(endLineNumber) || !isEditorCoordinate(endColumn)) return null;
  if (startLineNumber > endLineNumber ||
      (startLineNumber === endLineNumber && startColumn >= endColumn)) return null;

  return { startLineNumber, startColumn, endLineNumber, endColumn };
}
