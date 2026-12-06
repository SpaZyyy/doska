import assert from 'node:assert/strict';
import test from 'node:test';
import { PREMIUM_ROOM_LIMITS } from '../shared/roomLimits.ts';
import { runPythonCode } from './pythonRunner.ts';

test('executes valid Python 3 code and streams UTF-8 stdout', async () => {
  const chunks: Array<{ stream: string; text: string }> = [];

  const handle = runPythonCode('print("Привет, Python!")\nprint(2 + 2)\n', {
    onChunk: (stream, text) => chunks.push({ stream, text }),
  });

  const result = await handle.done;
  assert.equal(result.exitCode, 0);
  assert.equal(result.timedOut, false);
  assert.equal(result.outputTruncated, false);

  const output = chunks.map((c) => c.text).join('');
  assert.match(output, /Привет, Python!/);
  assert.match(output, /4/);
});

test('captures stderr and non-zero exit code on Python runtime error', async () => {
  const stderrChunks: string[] = [];

  const handle = runPythonCode('x = 1 / 0\n', {
    onChunk: (stream, text) => {
      if (stream === 'stderr') stderrChunks.push(text);
    },
  });

  const result = await handle.done;
  assert.notEqual(result.exitCode, 0);
  assert.match(stderrChunks.join(''), /ZeroDivisionError/);
});

test('terminates infinite loop with SIGKILL when timeout expires', async () => {
  const systemChunks: string[] = [];

  const handle = runPythonCode('while True:\n    pass\n', {
    timeoutMs: 450,
    onChunk: (stream, text) => {
      if (stream === 'system') systemChunks.push(text);
    },
  });

  const result = await handle.done;
  assert.equal(result.timedOut, true);
  assert.equal(result.signal, 'SIGKILL');
  assert.match(systemChunks.join(''), /SIGKILL/);
});

test('truncates output and kills process when exceeding 50 KB output cap', async () => {
  let stdoutBytes = 0;
  const systemChunks: string[] = [];

  const handle = runPythonCode('while True:\n    print("A" * 500)\n', {
    timeoutMs: 5000,
    maxOutputBytes: 50 * 1024,
    onChunk: (stream, text) => {
      if (stream === 'stdout') stdoutBytes += Buffer.byteLength(text, 'utf8');
      if (stream === 'system') systemChunks.push(text);
    },
  });

  const result = await handle.done;
  assert.equal(result.outputTruncated, true);
  assert.ok(stdoutBytes <= 50 * 1024, `Expected stdout <= 51200 bytes, got ${stdoutBytes}`);
  assert.match(systemChunks.join(''), /50 КБ/);
});

test('does not leak host environment secrets into executed Python script', async () => {
  const previousSecret = process.env.TEST_HOST_SECRET;
  process.env.TEST_HOST_SECRET = 'top-secret-value-123';
  const stdoutChunks: string[] = [];

  try {
    const handle = runPythonCode(
      'import os\nprint(os.environ.get("TEST_HOST_SECRET", "NOT_FOUND"))\n',
      {
        onChunk: (stream, text) => {
          if (stream === 'stdout') stdoutChunks.push(text);
        },
      }
    );

    const result = await handle.done;
    assert.equal(result.exitCode, 0);
    assert.equal(stdoutChunks.join('').trim(), 'NOT_FOUND');
  } finally {
    if (previousSecret === undefined) {
      delete process.env.TEST_HOST_SECRET;
    } else {
      process.env.TEST_HOST_SECRET = previousSecret;
    }
  }
});

test('gives each run its own workspace and exposes only the Python runtime', async () => {
  const first = runPythonCode(
    'from pathlib import Path\nPath("note.txt").write_text("lesson", encoding="utf-8")\nprint(Path("note.txt").read_text())\n',
    { onChunk: () => {} },
  );
  assert.equal((await first.done).exitCode, 0);

  const stdout: string[] = [];
  const second = runPythonCode(
    'from pathlib import Path\nprint(Path.cwd(), Path("note.txt").exists(), Path("/var/www").exists())\n',
    { onChunk: (stream, text) => { if (stream === 'stdout') stdout.push(text); } },
  );
  assert.equal((await second.done).exitCode, 0);
  assert.equal(stdout.join('').trim(), '/tmp False False');
});

test('priority Python runs keep their full output and can use more than the old premium quotas', async () => {
  const limits = PREMIUM_ROOM_LIMITS;
  const code = '#' + 'x'.repeat(550 * 1024) + '\n' +
    'import os\nassert os.getpriority(os.PRIO_PROCESS, 0) <= 0\n' +
    'memory = bytearray(144 * 1024 * 1024)\nprint("x" * (320 * 1024))';
  let outputBytes = 0;
  const handle = runPythonCode(code, {
    prioritize: true,
    timeoutMs: limits.executionMs,
    maxCodeBytes: limits.codeBytes,
    maxOutputBytes: limits.outputBytes,
    memoryBytes: limits.pythonMemoryBytes,
    onChunk: (stream, text) => { if (stream === 'stdout') outputBytes += Buffer.byteLength(text); },
  });
  const result = await handle.done;
  assert.equal(result.exitCode, 0);
  assert.equal(result.outputTruncated, false);
  assert.equal(outputBytes, 320 * 1024 + 1);
});
