import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { getConfig } from './config.js';
import { ensureDirectory, readJson, writeJson } from './json-store.js';

const MANIFEST_VERSION = 1;
const DEFAULT_EXPIRATION_MS = 24 * 60 * 60 * 1000;

export async function loadLinks(options = {}) {
  const config = getConfig(options);
  const manifest = await readJson(config.linksFile, null);

  if (!manifest) {
    return emptyManifest();
  }

  if (manifest.version !== MANIFEST_VERSION || !Array.isArray(manifest.entries)) {
    throw new Error('Unsupported links manifest format.');
  }

  return manifest;
}

export async function syncFiles(options = {}) {
  const config = getConfig(options);
  const syncedAt = new Date();
  const defaultExpiresAt = new Date(syncedAt.getTime() + DEFAULT_EXPIRATION_MS).toISOString();
  await ensureDirectory(config.filesDir);
  await ensureDirectory(config.dataDir);

  const existing = await loadLinks(options);
  const existingByPath = new Map(existing.entries.map((entry) => [entry.filePath, entry]));
  const usedSlugs = new Set();
  const files = await listFiles(config.filesDir);
  const entries = [];
  let added = 0;
  let kept = 0;

  for (const filePath of files) {
    const previous = existingByPath.get(filePath);
    if (previous) {
      entries.push({
        ...previous,
        expiresAt: Object.hasOwn(previous, 'expiresAt') ? previous.expiresAt : defaultExpiresAt,
        updatedAt: syncedAt.toISOString(),
      });
      usedSlugs.add(previous.slug);
      kept += 1;
      continue;
    }

    const ext = path.extname(filePath);
    const slug = makeUniqueSlug(usedSlugs);
    usedSlugs.add(slug);
    entries.push({
      id: crypto.randomUUID(),
      slug,
      urlPath: `/${slug}${ext}`,
      filePath,
      ext,
      expiresAt: defaultExpiresAt,
      createdAt: syncedAt.toISOString(),
      updatedAt: syncedAt.toISOString(),
    });
    added += 1;
  }

  entries.sort((a, b) => a.filePath.localeCompare(b.filePath));

  const manifest = {
    version: MANIFEST_VERSION,
    updatedAt: syncedAt.toISOString(),
    entries,
  };
  await writeJson(config.linksFile, manifest);

  return {
    manifest,
    added,
    kept,
    removed: existing.entries.length - kept,
  };
}

export async function setEntryExpiration(target, expiresAtInput, options = {}) {
  const config = getConfig(options);
  const manifest = await loadLinks(options);
  const entry = findEntry(manifest, target);

  if (!entry) {
    throw new Error(`No link found for ${target}.`);
  }

  const expiresAt = parseExpirationInput(expiresAtInput);
  const updatedEntry = {
    ...entry,
    expiresAt,
    updatedAt: new Date().toISOString(),
  };

  const updatedManifest = {
    ...manifest,
    updatedAt: updatedEntry.updatedAt,
    entries: manifest.entries.map((candidate) => (candidate.id === entry.id ? updatedEntry : candidate)),
  };

  await writeJson(config.linksFile, updatedManifest);
  return updatedEntry;
}

export function findEntry(manifest, target) {
  const normalized = normalizeTarget(target);
  return manifest.entries.find((entry) => {
    return (
      entry.urlPath === normalized.urlPath ||
      entry.urlPath === normalized.shortPath ||
      entry.filePath === normalized.filePath ||
      `files/${entry.filePath}` === normalized.filePath ||
      entry.slug === normalized.slug
    );
  });
}

export function parseExpirationInput(input, now = new Date()) {
  if (!input || typeof input !== 'string') {
    throw new Error('Expiration is required.');
  }

  const value = input.trim();
  const lower = value.toLowerCase();

  if (lower === 'never' || lower === 'none') {
    return null;
  }

  if (lower === 'now') {
    return now.toISOString();
  }

  const relative = lower.match(/^\+?(\d+)\s*([mhdw])$/);
  if (relative) {
    const amount = Number(relative[1]);
    const unit = relative[2];
    const multiplier = {
      m: 60 * 1000,
      h: 60 * 60 * 1000,
      d: 24 * 60 * 60 * 1000,
      w: 7 * 24 * 60 * 60 * 1000,
    }[unit];

    return new Date(now.getTime() + amount * multiplier).toISOString();
  }

  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error('Use an ISO date, now, never, or a duration like 24h or 7d.');
  }

  return date.toISOString();
}

export function isEntryExpired(entry, now = new Date()) {
  if (!entry.expiresAt) {
    return false;
  }

  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= now.getTime();
}

export function formatExpiration(entry, now = new Date()) {
  if (!entry.expiresAt) {
    return 'never';
  }

  const status = isEntryExpired(entry, now) ? 'expired' : 'active';
  return `${entry.expiresAt} (${status})`;
}

export function fullUrl(entry, options = {}) {
  const config = getConfig(options);
  return `${config.publicBaseUrl}${entry.urlPath}`;
}

export function resolveEntryFile(entry, options = {}) {
  const config = getConfig(options);
  const resolved = path.resolve(config.filesDir, entry.filePath);
  const root = `${path.resolve(config.filesDir)}${path.sep}`;

  if (!resolved.startsWith(root)) {
    throw new Error(`Refusing to serve file outside files directory: ${entry.filePath}`);
  }

  return resolved;
}

function emptyManifest() {
  return {
    version: MANIFEST_VERSION,
    updatedAt: null,
    entries: [],
  };
}

async function listFiles(dir) {
  const results = [];
  await walk(dir, dir, results);
  return results.sort((a, b) => a.localeCompare(b));
}

async function walk(root, dir, results) {
  const dirents = await fs.readdir(dir, { withFileTypes: true });

  for (const dirent of dirents) {
    const absolute = path.join(dir, dirent.name);
    if (dirent.isDirectory()) {
      await walk(root, absolute, results);
      continue;
    }

    if (!dirent.isFile()) {
      continue;
    }

    results.push(toPosixPath(path.relative(root, absolute)));
  }
}

function makeUniqueSlug(usedSlugs) {
  let slug = randomSlug();
  while (usedSlugs.has(slug)) {
    slug = randomSlug();
  }
  return slug;
}

function randomSlug() {
  return crypto.randomBytes(5).toString('base64url').replace(/[^a-zA-Z0-9]/g, '').slice(0, 7);
}

function toPosixPath(value) {
  return value.split(path.sep).join('/');
}

function normalizeTarget(target) {
  if (!target || typeof target !== 'string') {
    throw new Error('Target is required.');
  }

  let value = target.trim();
  if (value.startsWith('http://') || value.startsWith('https://')) {
    value = new URL(value).pathname;
  }

  const decoded = decodeURIComponent(value);
  const withoutLeadingSlash = decoded.replace(/^\/+/, '');
  const withoutFilesPrefix = withoutLeadingSlash.replace(/^files\//, '');

  return {
    urlPath: decoded.startsWith('/') ? decoded : `/${decoded}`,
    shortPath: `/${withoutLeadingSlash}`,
    filePath: toPosixPath(withoutFilesPrefix),
    slug: path.basename(withoutLeadingSlash, path.extname(withoutLeadingSlash)),
  };
}
