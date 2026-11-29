import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UPDATE_SCRIPT = path.resolve(__dirname, 'update.sh');

const PORT = Number(process.env.WEBHOOK_PORT || 9000);
const SECRET = (process.env.WEBHOOK_SECRET || '').trim();
const BRANCH = (process.env.DEPLOY_BRANCH || 'main').trim();
const MAX_BODY_BYTES = 1024 * 1024; // 1 MB

if (!SECRET || SECRET.length < 16) {
  console.error('[webhook] WEBHOOK_SECRET env var must be set (min 16 characters).');
  process.exit(1);
}

let isDeploying = false;
let pendingRedeploy = false;

function verifyGithubSignature(rawBody, signatureHeader) {
  if (typeof signatureHeader !== 'string' || !signatureHeader.startsWith('sha256=')) {
    return false;
  }
  const expected =
    'sha256=' + crypto.createHmac('sha256', SECRET).update(rawBody).digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');
  const receivedBuf = Buffer.from(signatureHeader, 'utf8');
  if (expectedBuf.length !== receivedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(expectedBuf, receivedBuf);
}

function triggerDeploy() {
  if (isDeploying) {
    pendingRedeploy = true;
    console.log('[webhook] Deploy already in progress; queued one follow-up deploy.');
    return;
  }

  isDeploying = true;
  pendingRedeploy = false;
  console.log(`[webhook] Starting deploy for branch "${BRANCH}"...`);

  const child = spawn('/bin/bash', [UPDATE_SCRIPT], {
    env: { ...process.env, DEPLOY_BRANCH: BRANCH },
    stdio: 'inherit',
  });

  child.on('exit', (code) => {
    isDeploying = false;
    console.log(`[webhook] Deploy finished with exit code ${code ?? -1}`);
    if (pendingRedeploy) {
      pendingRedeploy = false;
      triggerDeploy();
    }
  });

  child.on('error', (err) => {
    isDeploying = false;
    console.error('[webhook] Failed to spawn update script:', err.message);
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deploying: isDeploying, branch: BRANCH }));
    return;
  }

  if (req.method !== 'POST' || (req.url !== '/hook' && req.url !== '/')) {
    res.writeHead(404);
    res.end('Not Found');
    return;
  }

  const chunks = [];
  let totalBytes = 0;

  req.on('data', (chunk) => {
    totalBytes += chunk.length;
    if (totalBytes > MAX_BODY_BYTES) {
      res.writeHead(413);
      res.end('Payload Too Large');
      req.destroy();
      return;
    }
    chunks.push(chunk);
  });

  req.on('end', () => {
    const rawBody = Buffer.concat(chunks);
    const sig = req.headers['x-hub-signature-256'];

    if (!verifyGithubSignature(rawBody, sig)) {
      res.writeHead(401);
      res.end('Invalid signature');
      return;
    }

    const event = req.headers['x-github-event'];
    if (event === 'ping') {
      res.writeHead(200);
      res.end('pong');
      return;
    }

    if (event !== 'push') {
      res.writeHead(202);
      res.end('Ignored event');
      return;
    }

    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.writeHead(400);
      res.end('Invalid JSON');
      return;
    }

    if (payload.ref !== `refs/heads/${BRANCH}`) {
      res.writeHead(202);
      res.end('Ignored branch');
      return;
    }

    triggerDeploy();
    res.writeHead(202);
    res.end('Deploy started');
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`[webhook] Listening on http://127.0.0.1:${PORT}/hook (branch: ${BRANCH})`);
});
