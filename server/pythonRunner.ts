import { spawn } from 'node:child_process';
import { freemem, totalmem } from 'node:os';
import { StringDecoder } from 'node:string_decoder';

import { STANDARD_ROOM_LIMITS } from '../shared/roomLimits.ts';

export const DEFAULT_TIMEOUT_MS = STANDARD_ROOM_LIMITS.executionMs;
export const DEFAULT_MAX_OUTPUT_BYTES = STANDARD_ROOM_LIMITS.outputBytes;
export const MAX_CODE_BYTES = STANDARD_ROOM_LIMITS.codeBytes;

export interface PythonRunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  maxCodeBytes?: number;
  memoryBytes?: number;
  prioritize?: boolean;
  onChunk: (stream: 'stdout' | 'stderr' | 'system', text: string) => void;
}

export interface PythonRunResult {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  outputTruncated: boolean;
  durationMs: number;
}

export interface PythonExecutionHandle {
  cancel: () => void;
  done: Promise<PythonRunResult>;
}

// Keep the application directory and host network outside the sandbox. The
// launcher and its PID namespace also keep child processes tied to this run.
const SANDBOX_ARGS = [
  '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent',
  '--new-session', '--cap-drop', 'ALL', '--clearenv',
  '--setenv', 'LANG', 'C.UTF-8', '--setenv', 'HOME', '/tmp',
  '--ro-bind', '/usr/bin/python3', '/usr/bin/python3',
  '--ro-bind', '/usr/bin/prlimit', '/usr/bin/prlimit',
  '--ro-bind', '/usr/lib', '/usr/lib',
  '--ro-bind', '/lib', '/lib', '--ro-bind-try', '/lib64', '/lib64',
];

const MiB = 1024 ** 2;
const PythonRuntime = '/usr/bin/bwrap';

function hostMemoryHeadroom(): number {
  const available = Math.min(freemem(), process.availableMemory?.() ?? freemem());
  const reserve = Math.max(256 * MiB, totalmem() * 0.1);
  return Math.floor(available - reserve);
}

export function runPythonCode(code: string, options: PythonRunOptions): PythonExecutionHandle {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const maxCodeBytes = options.maxCodeBytes ?? MAX_CODE_BYTES;
  const requestedMemory = options.memoryBytes ?? STANDARD_ROOM_LIMITS.pythonMemoryBytes;
  const memoryBytes = Number.isFinite(requestedMemory) ? requestedMemory : hostMemoryHeadroom();
  const startedAt = Date.now();

  const codeExceedsLimit = Buffer.byteLength(code, 'utf8') > maxCodeBytes;
  if (codeExceedsLimit || memoryBytes < 16 * MiB) {
    options.onChunk('system', codeExceedsLimit
      ? `Ошибка: размер скрипта превышает допустимый лимит (${maxCodeBytes / 1024} КБ).\n`
      : 'На сервере сейчас недостаточно памяти для запуска Python.\n');
    return {
      cancel: () => {},
      done: Promise.resolve({
        exitCode: 1,
        signal: null,
        timedOut: false,
        outputTruncated: false,
        durationMs: Date.now() - startedAt,
      }),
    };
  }

  const priority = options.prioritize === true;
  const limits = ['--nproc=1', '--core=0'];
  if (!priority) limits.push('--nofile=64', '--fsize=4194304');
  const args = [
    ...SANDBOX_ARGS, '--size', String(priority ? memoryBytes : 16 * MiB), '--tmpfs', '/tmp',
    '--dev', '/dev', '--chdir', '/tmp',
    '--', '/usr/bin/prlimit', `--as=${memoryBytes}`, ...limits,
    '--', '/usr/bin/python3', '-I', '-u', '-',
  ];
  const child = spawn(priority ? PythonRuntime : '/usr/bin/nice',
    priority ? args : ['-n', '10', PythonRuntime, ...args], {
      cwd: '/',
      env: { LANG: 'C.UTF-8' },
      stdio: ['pipe', 'pipe', 'pipe'],
    },
  );

  let cancelled = false;
  let timedOut = false;
  let outputTruncated = false;
  let memoryExhausted = false;
  let remainingBytes = maxOutputBytes;
  let bytesSinceMemoryCheck = 0;
  const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };

  const cancel = () => {
    cancelled = child.kill('SIGKILL') || cancelled;
  };

  const done = new Promise<PythonRunResult>((resolve) => {
    const timer = Number.isFinite(timeoutMs) ? setTimeout(() => {
      if (!child.kill('SIGKILL')) return;
      timedOut = true;
      options.onChunk('system', '\n[Прервано: превышен лимит времени — отправлен SIGKILL]\n');
    }, timeoutMs) : undefined;

    const handleData = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
      if (cancelled || timedOut || outputTruncated || memoryExhausted) return;

      if (priority) {
        bytesSinceMemoryCheck += chunk.length;
        if (bytesSinceMemoryCheck >= 8 * MiB) {
          bytesSinceMemoryCheck = 0;
          if (hostMemoryHeadroom() < 0 && child.kill('SIGKILL')) {
            memoryExhausted = true;
            options.onChunk('system', '\n[Выполнение остановлено: на сервере заканчивается память]\n');
            return;
          }
        }
      }

      const accepted = Math.min(remainingBytes, chunk.length);
      remainingBytes -= accepted;
      const text = decoders[stream].write(chunk.subarray(0, accepted));
      if (text) options.onChunk(stream, text);
      if (accepted === chunk.length) return;

      outputTruncated = true;
      options.onChunk(
        'system',
        `\n[Вывод обрезан: превышен лимит ${Math.round(maxOutputBytes / 1024)} КБ — процесс остановлен]\n`
      );
      child.kill('SIGKILL');
    };

    child.stdout.on('data', handleData('stdout'));
    child.stderr.on('data', handleData('stderr'));
    child.on('error', (error) => {
      console.error('Python sandbox launch failed:', error);
      options.onChunk('system', 'Ошибка запуска изолированной среды Python.\n');
    });
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') {
        console.error('Python sandbox input failed:', error);
      }
    });

    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      if (!outputTruncated) {
        for (const stream of ['stdout', 'stderr'] as const) {
          const text = decoders[stream].end();
          if (text) options.onChunk(stream, text);
        }
      }
      if (cancelled && !timedOut && !outputTruncated) {
        options.onChunk('system', '\n[Выполнение остановлено пользователем]\n');
      }
      resolve({
        exitCode,
        signal,
        timedOut,
        outputTruncated,
        durationMs: Date.now() - startedAt,
      });
    });

    // Python reads the program to EOF before executing it. input() then sees EOF.
    child.stdin.end(code, 'utf8');
  });

  return { cancel, done };
}
