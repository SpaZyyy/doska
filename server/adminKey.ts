import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ADMIN_SCRYPT_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DIGEST_LENGTH = 32;

type KeyVerifier = (key: string) => Promise<boolean>;

function deriveKey(key: string, pepper: Buffer, salt: Buffer): Promise<Buffer> {
  const input = createHmac('sha256', pepper).update(key, 'utf8').digest();
  return new Promise((resolve, reject) => {
    scrypt(input, salt, DIGEST_LENGTH, ADMIN_SCRYPT_OPTIONS, (error, derived) => {
      if (error) reject(error);
      else resolve(derived);
    });
  });
}

export async function hashAdminKey(key: string, pepper: Buffer): Promise<string> {
  const salt = randomBytes(16);
  const digest = await deriveKey(key, pepper, salt);
  return `${salt.toString('hex')}:${digest.toString('hex')}`;
}

export function loadAdminKeyVerifier(
  env: NodeJS.ProcessEnv = process.env,
): KeyVerifier | null {
  const configured = env.ADMIN_ACCESS_KEY_SCRYPT?.trim();
  if (configured !== undefined) {
    const parts = /^([a-f0-9]{32}):([a-f0-9]{64})$/i.exec(configured);
    const pepperFile = env.ADMIN_ACCESS_KEY_PEPPER_FILE?.trim();
    if (!parts || !pepperFile) return null;

    let pepperHex: string;
    try {
      pepperHex = readFileSync(pepperFile, 'utf8').trim();
    } catch {
      return null;
    }
    if (!/^[a-f0-9]{64}$/i.test(pepperHex)) return null;

    const [, rawSalt, rawDigest] = parts;
    const salt = Buffer.from(rawSalt, 'hex');
    const digest = Buffer.from(rawDigest, 'hex');
    const pepper = Buffer.from(pepperHex, 'hex');
    return async (key) => timingSafeEqual(await deriveKey(key, pepper, salt), digest);
  }

  // Compatibility for existing installations with a generated 256-bit key.
  const legacy = env.ADMIN_ACCESS_KEY_SHA256?.trim() ?? '';
  if (!/^[a-f0-9]{64}$/i.test(legacy)) return null;
  const legacyDigest = Buffer.from(legacy, 'hex');
  return async (key) => /^[A-Za-z0-9_-]{43}$/.test(key) &&
    timingSafeEqual(createHash('sha256').update(key).digest(), legacyDigest);
}
