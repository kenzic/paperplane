import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { readJson, writeJson } from './json-store.js';

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;
const VERIFIED_TTL_MS = 5 * 60 * 1000;
const MAX_VERIFIED = 100;

// Remembers recently verified passwords so video seeking and page assets don't each run scrypt.
// Keys include the stored salt and key, so rotating the password invalidates every entry.
const verified = new Map();

export async function hashPassword(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('Password cannot be empty.');
  }

  const salt = crypto.randomBytes(16).toString('base64url');
  const key = await scrypt(password, salt, KEY_LENGTH);

  return {
    algorithm: 'scrypt',
    salt,
    key: Buffer.from(key).toString('base64url'),
    createdAt: new Date().toISOString(),
  };
}

export async function setPassword(password, authFile) {
  const auth = await hashPassword(password);
  await writeJson(authFile, auth);
  return auth;
}

export async function loadAuth(authFile) {
  return readJson(authFile, null);
}

export async function verifyPassword(password, authFile) {
  const auth = await loadAuth(authFile);
  if (!auth) {
    return { configured: false, ok: false };
  }

  if (auth.algorithm !== 'scrypt' || !auth.salt || !auth.key) {
    throw new Error('Unsupported password file format.');
  }

  const cacheKey = crypto.createHash('sha256').update(`${auth.salt}:${auth.key}:${password ?? ''}`).digest('base64url');
  if ((verified.get(cacheKey) ?? 0) > Date.now()) {
    return { configured: true, ok: true };
  }

  const expected = Buffer.from(auth.key, 'base64url');
  const actual = await scrypt(password ?? '', auth.salt, expected.length);
  const ok = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  if (ok) {
    verified.delete(cacheKey);
    verified.set(cacheKey, Date.now() + VERIFIED_TTL_MS);
    if (verified.size > MAX_VERIFIED) {
      verified.delete(verified.keys().next().value);
    }
  }

  return { configured: true, ok };
}

export function parseBasicAuth(header) {
  if (!header || !header.startsWith('Basic ')) {
    return null;
  }

  try {
    const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    // An empty username is allowed; only the password is checked.
    if (separator < 0) {
      return null;
    }

    return {
      username: decoded.slice(0, separator),
      password: decoded.slice(separator + 1),
    };
  } catch {
    return null;
  }
}
