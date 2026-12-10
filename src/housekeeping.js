import fs from 'node:fs/promises';
import path from 'node:path';
import { clearStaleServerState } from './daemon.js';
import { parseDuration } from './expiration.js';
import { homeError } from './home.js';
import { writeJson } from './json-store.js';
import { tryWithLock, withLock } from './lock.js';
import { entryDir, entryFile, isEntryId, loadManifest } from './manifest.js';
import { pidStatus } from './process.js';

const ABANDONED_AFTER_MS = 24 * 60 * 60 * 1000;
const DEFAULT_GRACE_MS = 24 * 60 * 60 * 1000;

// Runs before most commands, so there's nothing to sync or prune by hand:
// - drops links whose copy is gone,
// - deletes links (and their copies) that expired more than cleanup.grace ago,
// - deletes leftover folders in files/ that no link uses,
// - clears server state left by a server that died.
// Read-only commands pass readOnly, so a busy lock skips cleanup instead of waiting.
export async function housekeeping(p, config, { readOnly = false, now = new Date() } = {}) {
  const summary = { expired: [], missing: [], orphans: 0 };
  if (!(await exists(p.home))) {
    return summary;
  }

  const graceMs = parseDuration(config['cleanup.grace']) ?? DEFAULT_GRACE_MS;
  const doomed = [];

  const sweep = async () => {
    const manifest = await loadManifest(p);
    const keep = [];
    for (const entry of manifest.entries) {
      const expiresAt = entry.expiresAt ? Date.parse(entry.expiresAt) : null;
      if (expiresAt !== null && expiresAt + graceMs <= now.getTime()) {
        summary.expired.push(entry);
        if (isEntryId(entry.id)) {
          doomed.push(entry.id);
        }
        continue;
      }
      const file = usableFile(p, entry);
      if (file && (await isMissing(file))) {
        summary.missing.push(entry);
        doomed.push(entry.id);
        continue;
      }
      keep.push(entry);
    }

    const ids = new Set(keep.map((entry) => entry.id));
    for (const dirent of await readdir(p.files)) {
      if (dirent.isDirectory() && isEntryId(dirent.name) && !ids.has(dirent.name) && !doomed.includes(dirent.name)) {
        summary.orphans += 1;
        doomed.push(dirent.name);
      }
    }

    // Rename now (fast, under the lock); delete after releasing it.
    for (const id of doomed) {
      await fs.rename(entryDir(p, { id }), path.join(p.files, `.del-${process.pid}-${id}`)).catch(ignoreMissing);
    }
    if (keep.length !== manifest.entries.length) {
      await writeJson(p.links, { ...manifest, updatedAt: now.toISOString(), entries: keep });
    }
  };

  try {
    if (readOnly) {
      await tryWithLock(p.linksLock, sweep);
    } else {
      await withLock(p.linksLock, sweep);
    }
    await removeLeftovers(p, now);
    await clearStaleServerState(p);
  } catch (error) {
    throw homeError(p, error);
  }
  return summary;
}

export function describeCleanup(summary) {
  const parts = [];
  if (summary.expired.length > 0) {
    parts.push(`deleted ${count(summary.expired.length, 'expired link')}`);
  }
  if (summary.missing.length > 0) {
    parts.push(`dropped ${count(summary.missing.length, 'link')} whose file was gone`);
  }
  if (summary.orphans > 0) {
    parts.push(`removed ${count(summary.orphans, 'unused folder')}`);
  }
  return parts.length > 0 ? `Cleanup: ${parts.join(', ')}.` : null;
}

// Deletes .del-* folders, .tmp-* copies abandoned by a process that died (or that are a day old),
// and temp files from interrupted JSON writes.
async function removeLeftovers(p, now) {
  for (const dirent of await readdir(p.files)) {
    const match = /^\.(tmp|del)-(\d+)-/.exec(dirent.name);
    if (!match) {
      continue;
    }
    const full = path.join(p.files, dirent.name);
    const pid = Number(match[2]);
    const ours = pid === process.pid;
    const abandoned = !ours && (pidStatus(pid) === 'dead' || (await isOld(full, now)));
    // Our own .del-* folders were renamed by the sweep above; our own .tmp-* copies are in use.
    if ((match[1] === 'del' && ours) || abandoned) {
      await fs.rm(full, { recursive: true, force: true });
    }
  }

  for (const dirent of await readdir(p.home)) {
    const match = /\.json\.(\d+)\.[0-9a-f]+\.tmp$/.exec(dirent.name);
    if (match && Number(match[1]) !== process.pid && pidStatus(Number(match[1])) === 'dead') {
      await fs.unlink(path.join(p.home, dirent.name)).catch(ignoreMissing);
    }
  }
}

// A link whose id or name is malformed can't be served, but it must not stop cleanup: this runs
// before every command, so throwing here would also block `rm` and `server stop`. The link is
// kept, for `rm` to remove or for cleanup once it expires.
function usableFile(p, entry) {
  try {
    return entryFile(p, entry);
  } catch {
    return null;
  }
}

// Only "not there" counts as missing. A permission error (say, from a sandbox) must never drop a link.
async function isMissing(file) {
  try {
    await fs.lstat(file);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return true;
    }
    return false;
  }
}

async function isOld(file, now) {
  const stat = await fs.lstat(file).catch(() => null);
  return Boolean(stat) && now.getTime() - stat.mtimeMs > ABANDONED_AFTER_MS;
}

async function readdir(dir) {
  try {
    return await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

async function exists(file) {
  try {
    await fs.access(file);
    return true;
  } catch {
    return false;
  }
}

function ignoreMissing(error) {
  if (error.code !== 'ENOENT') {
    throw error;
  }
}

function count(n, noun) {
  return `${n} ${noun}${n === 1 ? '' : 's'}`;
}
