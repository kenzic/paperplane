import crypto from 'node:crypto';
import { promisify } from 'node:util';
import { getConfig } from './config.js';
import { readJson, writeJson } from './json-store.js';

const scrypt = promisify(crypto.scrypt);
const KEY_LENGTH = 64;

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

export async function setPassword(password, options = {}) {
  const config = getConfig(options);
  const auth = await hashPassword(password);
  await writeJson(config.authFile, auth);
  return auth;
}

export async function loadAuth(options = {}) {
  const config = getConfig(options);
  return readJson(config.authFile, null);
}

export async function verifyPassword(password, options = {}) {
  const auth = await loadAuth(options);
  if (!auth) {
    return { configured: false, ok: false };
  }

  if (auth.algorithm !== 'scrypt' || !auth.salt || !auth.key) {
    throw new Error('Unsupported password file format.');
  }

  const expected = Buffer.from(auth.key, 'base64url');
  const actual = await scrypt(password ?? '', auth.salt, expected.length);
  const ok = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);

  return { configured: true, ok };
}

export function parseBasicAuth(header) {
  if (!header || !header.startsWith('Basic ')) {
    return null;
  }

  try {
    const decoded = Buffer.from(header.slice('Basic '.length), 'base64').toString('utf8');
    const separator = decoded.indexOf(':');
    if (separator <= 0) {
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
