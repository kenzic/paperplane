import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseDuration, parseExpirationInput } from './expiration.js';
import { ensureHome } from './home.js';
import {
  entryDir,
  entryFile,
  isIgnoredName,
  loadManifest,
  mutateManifest,
  newId,
  newToken,
  urlExtension,
} from './manifest.js';

const execFileAsync = promisify(execFile);
// On Linux, FICLONE makes a btrfs/XFS copy-on-write clone where it can and copies otherwise.
const COPY_FLAGS = fsConstants.COPYFILE_FICLONE | fsConstants.COPYFILE_EXCL;

// Copies files into Paperplane and links them. Each link serves the file as it was when added.
// Re-adding an unchanged file (same path, size, and modified time) reuses its link instead.
export async function addFiles(p, config, inputs, { expires, access, now = new Date() } = {}) {
  const expiresAt = expires === undefined ? defaultExpiresAt(config, now) : parseExpirationInput(expires, now);
  const sources = await inspectSources(inputs);
  await ensureHome(p);

  // Decide what to copy before locking, so a large copy never holds up other commands.
  const peek = await loadManifest(p);
  const plans = [];
  try {
    for (const source of sources) {
      const reusable = await findReusable(p, peek, source);
      plans.push(reusable ? { source, reuseId: reusable.id } : { source, ...(await stageCopy(p, source)) });
    }

    return await mutateManifest(p, async (manifest) => {
      const results = [];
      for (const plan of plans) {
        const timestamp = now.toISOString();
        const existing = plan.reuseId && manifest.entries.find((entry) => entry.id === plan.reuseId);

        if (existing) {
          existing.expiresAt = expires === undefined ? laterExpiration(existing.expiresAt, expiresAt, now) : expiresAt;
          existing.access = access ?? existing.access;
          existing.updatedAt = timestamp;
          results.push({ entry: { ...existing }, reused: true });
          continue;
        }

        // The link we meant to reuse was removed meanwhile; copy the file after all.
        const staged = plan.stageDir ? plan : await stageCopy(p, plan.source);
        const entry = {
          id: staged.id,
          token: newToken(),
          name: plan.source.name,
          ext: urlExtension(plan.source.name),
          size: plan.source.stat.size,
          mtimeMs: plan.source.stat.mtimeMs,
          source: plan.source.real,
          access: access ?? config['access.default'],
          expiresAt,
          createdAt: timestamp,
          updatedAt: timestamp,
        };
        await fs.rename(staged.stageDir, entryDir(p, entry));
        plan.stageDir = null;
        manifest.entries.push(entry);
        results.push({ entry: { ...entry }, reused: false });
      }
      return results;
    });
  } finally {
    for (const plan of plans) {
      if (plan.stageDir) {
        await fs.rm(plan.stageDir, { recursive: true, force: true });
      }
    }
  }
}

export function defaultExpiresAt(config, now = new Date()) {
  const setting = config['expiration.default'];
  if (setting === 'never') {
    return null;
  }
  return new Date(now.getTime() + (parseDuration(setting) ?? 12 * 60 * 60 * 1000)).toISOString();
}

// Checks every file up front, so one bad path fails the whole add before anything is copied.
export async function inspectSources(inputs) {
  if (inputs.length === 0) {
    throw new Error('Name at least one file to add.');
  }

  const seen = new Set();
  const sources = [];
  for (const input of inputs) {
    const resolved = path.resolve(input);
    let stat;
    let real;
    try {
      real = await fs.realpath(resolved);
      stat = await fs.stat(real);
    } catch (error) {
      throw readError(input, error);
    }
    if (!stat.isFile()) {
      throw new Error(`Only files can be added: ${input} is a ${stat.isDirectory() ? 'folder' : 'special file'}.`);
    }
    const name = path.basename(real).normalize('NFC');
    if (isIgnoredName(name)) {
      throw new Error(`Refusing to share a hidden or system file: ${input}`);
    }
    if (!seen.has(real)) {
      seen.add(real);
      sources.push({ input, real, stat, name });
    }
  }
  return sources;
}

async function findReusable(p, manifest, source) {
  const entry = manifest.entries.find(
    (candidate) =>
      candidate.source === source.real && candidate.size === source.stat.size && candidate.mtimeMs === source.stat.mtimeMs,
  );
  if (!entry) {
    return null;
  }
  try {
    await fs.access(entryFile(p, entry));
    return entry;
  } catch {
    return null;
  }
}

// Copies into files/.tmp-<pid>-<id>/ so a half-finished copy never looks like a real link, and
// housekeeping can tell an abandoned copy (dead pid) from one still in progress.
async function stageCopy(p, source) {
  const id = newId();
  const stageDir = path.join(p.files, `.tmp-${process.pid}-${id}`);
  await fs.mkdir(stageDir, { mode: 0o700 });
  try {
    await cloneOrCopy(source.real, path.join(stageDir, source.name));
  } catch (error) {
    await fs.rm(stageDir, { recursive: true, force: true });
    throw readError(source.input, error);
  }
  return { id, stageDir };
}

// A copy-on-write clone is instant and takes no extra disk until one side changes, which makes
// copying (rather than symlinking) cheap. Node's copyFile can't clone on macOS (libuv returns
// ENOSYS for FICLONE_FORCE and silently does a full copy for FICLONE), so use `cp -c`, which
// calls clonefile(2). It fails across volumes; then fall back to a normal copy.
async function cloneOrCopy(source, destination) {
  if (process.platform === 'darwin') {
    try {
      await execFileAsync('/bin/cp', ['-c', source, destination]);
      return;
    } catch {
      await fs.rm(destination, { force: true });
    }
  }
  await fs.copyFile(source, destination, COPY_FLAGS);
}

function laterExpiration(current, proposed, now) {
  if (current === null || proposed === null) {
    return null;
  }
  const currentMs = Date.parse(current);
  return currentMs > now.getTime() && currentMs > Date.parse(proposed) ? current : proposed;
}

function readError(input, error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
    return new Error(`No such file: ${input}`);
  }
  if ((error.code === 'EPERM' || error.code === 'EACCES') && process.platform === 'darwin') {
    return new Error(
      `macOS blocked reading ${input} (${error.code}). Give your terminal access to that folder in System Settings > Privacy & Security, or move the file somewhere else first.`,
    );
  }
  if (error.code === 'ENOSPC') {
    return new Error(`Not enough disk space to copy ${input}.`);
  }
  return error;
}
