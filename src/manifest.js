import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { formatRelativeExpiration, isEntryExpired } from './expiration.js';
import { homeError } from './home.js';
import { readJson, writeJson } from './json-store.js';
import { withLock } from './lock.js';

export const MANIFEST_VERSION = 2;
const TOKEN_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
// 22 base62 characters is about 131 bits, so links can't be guessed even without a password.
const TOKEN_LENGTH = 22;
const URL_EXTENSION_PATTERN = /^\.[a-z0-9]{1,10}$/i;
const ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const IGNORED_FILE_NAMES = new Set(['thumbs.db', 'ehthumbs.db', 'desktop.ini']);

export async function loadManifest(p) {
  const manifest = await readJson(p.links, null);
  if (!manifest) {
    return { version: MANIFEST_VERSION, updatedAt: null, entries: [] };
  }
  if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.entries)) {
    throw new Error(`${p.links} isn't a Paperplane v${MANIFEST_VERSION} manifest.`);
  }
  return manifest;
}

// Locks the manifest, lets fn change it in place, and writes it back if anything changed.
// Every write goes through here, so concurrent commands (like parallel adds) can't lose updates.
export async function mutateManifest(p, fn, lockOptions) {
  try {
    return await withLock(
      p.linksLock,
      async () => {
        const manifest = await loadManifest(p);
        const before = JSON.stringify(manifest.entries);
        const result = await fn(manifest);
        if (JSON.stringify(manifest.entries) !== before) {
          manifest.updatedAt = new Date().toISOString();
          await writeJson(p.links, manifest);
        }
        return result;
      },
      lockOptions,
    );
  } catch (error) {
    throw homeError(p, error);
  }
}

export function urlPath(entry) {
  return `/${entry.token}${entry.ext}`;
}

export function linkUrl(baseUrl, entry) {
  return baseUrl ? `${baseUrl}${urlPath(entry)}` : null;
}

// What --json prints for a link.
export function linkJson(entry, baseUrl, now = new Date()) {
  return {
    id: entry.id,
    name: entry.name,
    url: linkUrl(baseUrl, entry),
    path: urlPath(entry),
    access: entry.access,
    expiresAt: entry.expiresAt,
    expired: isEntryExpired(entry, now),
    expires: formatRelativeExpiration(entry, now),
  };
}

export function entryDir(p, entry) {
  if (!ID_PATTERN.test(entry.id)) {
    throw new Error(`Refusing to use a malformed link id: ${entry.id}`);
  }
  return path.join(p.files, entry.id);
}

// The copy a link serves. Names are plain file names, so nothing can point outside files/.
export function entryFile(p, entry) {
  const name = entry.name;
  if (!isPlainFileName(name)) {
    throw new Error(`Refusing to use a malformed file name: ${name}`);
  }
  return path.join(entryDir(p, entry), name);
}

// A name entryFile accepts. add checks this before linking a file, so a link it can't serve is
// never written to the manifest.
export function isPlainFileName(name) {
  return (
    typeof name === 'string' &&
    name !== '' &&
    name !== '.' &&
    name !== '..' &&
    !name.includes('/') &&
    !name.includes('\\') &&
    !name.includes('\0')
  );
}

export function isEntryId(name) {
  return ID_PATTERN.test(name);
}

export function newId() {
  return crypto.randomUUID();
}

export function newToken() {
  let token = '';
  for (let index = 0; index < TOKEN_LENGTH; index += 1) {
    token += TOKEN_ALPHABET[crypto.randomInt(TOKEN_ALPHABET.length)];
  }
  return token;
}

// Only short alphanumeric extensions go in the URL; "Notes v1.2 draft" would otherwise yield ".2 draft".
export function urlExtension(name) {
  const ext = path.extname(name);
  return URL_EXTENSION_PATTERN.test(ext) ? ext.toLowerCase() : '';
}

// Hidden files (.env, .DS_Store) and Windows thumbnail/config files aren't shared.
export function isIgnoredName(name) {
  return name.startsWith('.') || IGNORED_FILE_NAMES.has(name.toLowerCase());
}

// Finds links by URL, path, token, id, original file path, or file name.
export function findEntries(manifest, target) {
  if (!target || typeof target !== 'string') {
    throw new Error('Say which link: a URL, a path like /AbC123.pdf, or a file name.');
  }

  let value = target.trim();
  if (/^https?:\/\//i.test(value)) {
    try {
      value = new URL(value).pathname;
    } catch {
      // Not a URL after all; match it as typed.
    }
  }
  value = safeDecode(value);
  const bare = value.replace(/^\/+/, '');
  const stem = bare.replace(/\.[^./]*$/, '');

  const exact = manifest.entries.filter(
    (entry) => entry.id === bare || entry.token === bare || entry.token === stem || urlPath(entry) === `/${bare}`,
  );
  if (exact.length > 0) {
    return exact;
  }

  // Sources are stored as real paths (/tmp is /private/tmp on macOS), and macOS may store "é"
  // decomposed (NFD) while the terminal types it composed (NFC).
  const typed = target.trim();
  const candidates = new Set([path.resolve(typed), realpathOrNull(path.resolve(typed))].filter(Boolean).map((p) => p.normalize('NFC')));
  const bySource = manifest.entries.filter((entry) => entry.source && candidates.has(entry.source.normalize('NFC')));
  if (bySource.length > 0) {
    return bySource;
  }

  // A bare file name matches by name. A path must match a link's original file exactly: falling
  // back to its last part would let a typo like /typo/report.pdf act on some other report.pdf.
  if (/[\\/]/.test(typed)) {
    return [];
  }
  const name = typed.normalize('NFC');
  return manifest.entries.filter((entry) => entry.name.normalize('NFC') === name);
}

// A file path, as opposed to a bare name, a link URL, or a link path like /AbC….pdf.
function looksLikeFilePath(target) {
  const value = target.trim();
  return /[\\/]/.test(value) && !/^https?:\/\//i.test(value) && !/^\/[A-Za-z0-9]{22}(\.[A-Za-z0-9]+)?$/.test(value);
}

function realpathOrNull(file) {
  try {
    return fs.realpathSync(file);
  } catch {
    return null;
  }
}

// Like findEntries, but exactly one link must match.
export function resolveTarget(manifest, target) {
  const matches = findEntries(manifest, target);
  if (matches.length === 0) {
    const hint = looksLikeFilePath(target)
      ? ' A path only matches the exact file that was added; pass just the file name to match by name.'
      : '';
    throw new Error(`No link found for ${target}.${hint}`);
  }
  if (matches.length > 1) {
    const options = matches.map((entry) => `  ${urlPath(entry)}  (added ${entry.createdAt})`).join('\n');
    throw new Error(`${target} matches ${matches.length} links. Use one of these paths instead:\n${options}`);
  }
  return matches[0];
}

function safeDecode(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}
