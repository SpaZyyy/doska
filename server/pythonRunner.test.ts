import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runPythonCode } from './pythonRunner';

test('executes valid Python 3 code, streams stdout, and cleans up temp file', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'koddoska-test-'));
  const chunks: Array<{ stream: string; text: string }> = [];

  try {
    const handle = runPythonCode('print("Привет, Python!")\nprint(2 + 2)\n', {
      tempRootDir: tempDir,
      onChunk: (stream, text) => chunks.push({ stream, text }),
    });

    const result = await handle.done;
    assert.equal(result.exitCode, 0);
    assert.equal(result.timedOut, false);
    assert.equal(result.outputTruncated, false);

    const output = chunks.map((c) => c.text).join('');
    assert.match(output, /Привет, Python!/);
    assert.match(output, /4/);

    const remainingFiles = await fs.readdir(tempDir);
    assert.equal(remainingFiles.length, 0, 'Temporary .py script must be deleted after execution');
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('captures stderr and non-zero exit code on Python runtime error', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'koddoska-test-'));
  const stderrChunks: string[] = [];

  try {
    const handle = runPythonCode('x = 1 / 0\n', {
      tempRootDir: tempDir,
      onChunk: (stream, text) => {
        if (stream === 'stderr') stderrChunks.push(text);
      },
    });

    const result = await handle.done;
    assert.notEqual(result.exitCode, 0);
    assert.match(stderrChunks.join(''), /ZeroDivisionError/);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('terminates infinite loop with SIGKILL when timeout expires', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'koddoska-test-'));
  const systemChunks: string[] = [];

  try {
    const handle = runPythonCode('while True:\n    pass\n', {
      timeoutMs: 450,
      tempRootDir: tempDir,
      onChunk: (stream, text) => {
        if (stream === 'system') systemChunks.push(text);
      },
    });

    const result = await handle.done;
    assert.equal(result.timedOut, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.match(systemChunks.join(''), /SIGKILL/);

    const remainingFiles = await fs.readdir(tempDir);
    assert.equal(remainingFiles.length, 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('truncates output and kills process when exceeding 50 KB output cap', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'koddoska-test-'));
  let stdoutBytes = 0;
  const systemChunks: string[] = [];

  try {
    const handle = runPythonCode('while True:\n    print("A" * 500)\n', {
      timeoutMs: 5000,
      maxOutputBytes: 50 * 1024,
      tempRootDir: tempDir,
      onChunk: (stream, text) => {
        if (stream === 'stdout') stdoutBytes += Buffer.byteLength(text, 'utf8');
        if (stream === 'system') systemChunks.push(text);
      },
    });

    const result = await handle.done;
    assert.equal(result.outputTruncated, true);
    assert.ok(stdoutBytes <= 50 * 1024, `Expected stdout <= 51200 bytes, got ${stdoutBytes}`);
    assert.match(systemChunks.join(''), /50 КБ/);

    const remainingFiles = await fs.readdir(tempDir);
    assert.equal(remainingFiles.length, 0);
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});

test('does not leak host environment secrets into executed Python script', async () => {
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'koddoska-test-'));
  const previousSecret = process.env.TEST_HOST_SECRET;
  process.env.TEST_HOST_SECRET = 'top-secret-value-123';
  const stdoutChunks: string[] = [];

  try {
    const handle = runPythonCode(
      'import os\nprint(os.environ.get("TEST_HOST_SECRET", "NOT_FOUND"))\n',
      {
        tempRootDir: tempDir,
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
    await fs.rm(tempDir, { recursive: true, force: true });
  }
});
