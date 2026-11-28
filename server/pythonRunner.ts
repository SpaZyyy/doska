import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export const DEFAULT_TIMEOUT_MS = 10_000;
export const DEFAULT_MAX_OUTPUT_BYTES = 50 * 1024; // 50 KB
export const MAX_CODE_BYTES = 100 * 1024; // 100 KB

export interface PythonRunOptions {
  timeoutMs?: number;
  maxOutputBytes?: number;
  tempRootDir?: string;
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

const DEFAULT_TEMP_ROOT = path.join(os.tmpdir(), 'koddoska-python-runs');

/**
 * Safely creates a confined temporary .py file inside the runner temp directory.
 */
async function writeConfinedTempScript(code: string, tempRootDir: string): Promise<string> {
  const baseDir = path.resolve(tempRootDir);
  await fs.mkdir(baseDir, { recursive: true, mode: 0o700 });

  const fileName = `lesson_${crypto.randomUUID()}.py`;
  const scriptPath = path.resolve(baseDir, fileName);

  // Path traversal boundary guard
  if (!scriptPath.startsWith(baseDir + path.sep)) {
    throw new Error('Недопустимый путь временного файла');
  }

  await fs.writeFile(scriptPath, code, { encoding: 'utf8', mode: 0o600 });
  return scriptPath;
}

/**
 * Executes a Python 3 script with:
 * - Isolated temp file in /tmp (always deleted after execution)
 * - Unbuffered real-time stdout/stderr streaming
 * - Hard SIGKILL timeout (default 10s)
 * - Hard combined output byte cap (default 50 KB)
 * - Sanitized environment variables (no server secrets exposed)
 */
export function runPythonCode(code: string, options: PythonRunOptions): PythonExecutionHandle {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const tempRootDir = options.tempRootDir ?? DEFAULT_TEMP_ROOT;

  let child: ChildProcessWithoutNullStreams | null = null;
  let cancelled = false;
  let killedForLimit = false;
  let timedOut = false;
  let outputTruncated = false;

  const killChild = (signal: NodeJS.Signals = 'SIGKILL') => {
    if (!child || child.killed) return;
    try {
      child.kill(signal);
    } catch {
      // Process may have already exited
    }
  };

  const cancel = () => {
    cancelled = true;
    killChild('SIGKILL');
  };

  const done = (async (): Promise<PythonRunResult> => {
    const startedAt = Date.now();

    if (Buffer.byteLength(code, 'utf8') > MAX_CODE_BYTES) {
      options.onChunk('system', 'Ошибка: размер скрипта превышает допустимый лимит (100 КБ).\n');
      return {
        exitCode: 1,
        signal: null,
        timedOut: false,
        outputTruncated: false,
        durationMs: Date.now() - startedAt,
      };
    }

    let scriptPath: string | null = null;

    try {
      scriptPath = await writeConfinedTempScript(code, tempRootDir);

      if (cancelled) {
        return {
          exitCode: null,
          signal: 'SIGKILL',
          timedOut: false,
          outputTruncated: false,
          durationMs: Date.now() - startedAt,
        };
      }

      const safeEnv: NodeJS.ProcessEnv = {
        PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
        LANG: 'C.UTF-8',
        LC_ALL: 'C.UTF-8',
        PYTHONIOENCODING: 'utf-8',
        PYTHONUNBUFFERED: '1',
        HOME: os.tmpdir(),
        TMPDIR: os.tmpdir(),
      };

      return await new Promise<PythonRunResult>((resolve) => {
        const proc = spawn('python3', ['-u', '-I', scriptPath!], {
          shell: false,
          cwd: tempRootDir,
          env: safeEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        child = proc;

        // Close stdin immediately so scripts calling input() don't hang silently
        proc.stdin.end();

        let totalBytes = 0;

        const timer = setTimeout(() => {
          timedOut = true;
          options.onChunk(
            'system',
            `\n[Прервано: превышен лимит времени выполнения (${Math.round(timeoutMs / 1000)} сек.) — отправлен SIGKILL]\n`
          );
          killChild('SIGKILL');
        }, timeoutMs);

        const handleData = (stream: 'stdout' | 'stderr') => (chunk: Buffer) => {
          if (killedForLimit || timedOut) return;

          const remaining = maxOutputBytes - totalBytes;
          if (chunk.length <= remaining) {
            totalBytes += chunk.length;
            options.onChunk(stream, chunk.toString('utf8'));
          } else {
            if (remaining > 0) {
              const sliced = chunk.subarray(0, remaining);
              totalBytes += sliced.length;
              options.onChunk(stream, sliced.toString('utf8'));
            }
            outputTruncated = true;
            killedForLimit = true;
            options.onChunk(
              'system',
              `\n[Вывод обрезан: превышен лимит ${Math.round(maxOutputBytes / 1024)} КБ — процесс остановлен]\n`
            );
            killChild('SIGKILL');
          }
        };

        proc.stdout.on('data', handleData('stdout'));
        proc.stderr.on('data', handleData('stderr'));

        proc.on('error', (err) => {
          clearTimeout(timer);
          options.onChunk('stderr', `Ошибка запуска python3: ${err.message}\n`);
          resolve({
            exitCode: 1,
            signal: null,
            timedOut,
            outputTruncated,
            durationMs: Date.now() - startedAt,
          });
        });

        proc.on('close', (exitCode, signal) => {
          clearTimeout(timer);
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
      });
    } finally {
      if (scriptPath) {
        try {
          await fs.unlink(scriptPath);
        } catch {
          // Ignore if already removed
        }
      }
    }
  })();

  return { cancel, done };
}
