import { execFile } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { parseDuration, parseExpirationInput } from './expiration.js';
import { ensureHome, tildify } from './home.js';
import {
  entryDir,
  entryFile,
  isIgnoredName,
  isPlainFileName,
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
//
// Copies happen outside the manifest lock, so a large file never holds up other commands. Under
// the lock, each file is checked again for a link to reuse, so parallel adds of the same file
// share one link. If a link chosen for reuse disappears meanwhile, that file is copied after the
// lock is released and committed on the next pass.
export async function addFiles(p, config, inputs, { expires, access, disposition, now = new Date() } = {}) {
  const expiresAt = expires === undefined ? defaultExpiresAt(config, now) : parseExpirationInput(expires, now);
  const sources = await inspectSources(inputs, p);
  await ensureHome(p);

  const peek = await loadManifest(p);
  const results = new Array(sources.length);
  let pending = [];
  for (const [index, source] of sources.entries()) {
    const reusable = await findReusable(p, peek, source);
    pending.push({ index, source, reuseId: reusable?.id ?? null, stageDir: null, id: null });
  }

  const staged = [];
  try {
    for (let pass = 0; pending.length > 0; pass += 1) {
      if (pass >= 3) {
        throw new Error('Links kept changing while adding; try again.');
      }
      for (const plan of pending.filter((candidate) => !candidate.reuseId && !candidate.stageDir)) {
        Object.assign(plan, await stageCopy(p, plan.source));
        staged.push(plan);
      }

      pending = await mutateManifest(p, async (manifest) => {
        const retry = [];
        const timestamp = now.toISOString();
        for (const plan of pending) {
          const existing =
            (plan.reuseId && manifest.entries.find((entry) => entry.id === plan.reuseId)) ||
            (await findReusable(p, manifest, plan.source));

          if (existing) {
            existing.expiresAt = expires === undefined ? laterExpiration(existing.expiresAt, expiresAt, now) : expiresAt;
            existing.access = access ?? existing.access;
            existing.disposition = disposition ?? existing.disposition;
            existing.updatedAt = timestamp;
            results[plan.index] = { entry: { ...existing }, reused: true };
            continue;
          }
          if (!plan.stageDir) {
            // The link we meant to reuse was removed meanwhile: copy the file, then try again.
            plan.reuseId = null;
            retry.push(plan);
            continue;
          }

          const entry = {
            id: plan.id,
            token: newToken(config['links.tokenLength'], manifest.entries),
            name: plan.source.name,
            ext: config['links.extension'] === false ? '' : urlExtension(plan.source.name),
            size: plan.source.stat.size,
            mtimeMs: plan.source.stat.mtimeMs,
            source: plan.source.real,
            access: access ?? config['access.default'],
            disposition: disposition ?? config['links.disposition'] ?? 'inline',
            expiresAt,
            createdAt: timestamp,
            updatedAt: timestamp,
          };
          await fs.rename(plan.stageDir, entryDir(p, entry));
          plan.stageDir = null;
          manifest.entries.push(entry);
          results[plan.index] = { entry: { ...entry }, reused: false };
        }
        return retry;
      });
    }
    return results;
  } finally {
    // Copies that ended up unused, because a parallel add linked the same file first.
    for (const plan of staged) {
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
// Symlinks are followed, and it's the file they lead to that is checked and shared.
export async function inspectSources(inputs, p) {
  if (inputs.length === 0) {
    throw new Error('Name at least one file to add.');
  }

  const home = await fs.realpath(p.home).catch(() => p.home);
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
    // The password hash, settings (which hold tunnel tokens and API keys), and the link list.
    if (isInside(real, home)) {
      throw new Error(`Refusing to share one of Paperplane's own files: ${input}`);
    }
    if (leadsIntoHiddenFolder(resolved, real)) {
      throw new Error(
        `Refusing to share ${input}: it's a symlink that leads into a hidden folder (${tildify(real)}). If that's the file you mean, add it by that path.`,
      );
    }
    if (!isPlainFileName(name)) {
      throw new Error(`Can't share ${input}: its name contains a backslash. Rename it or copy it first.`);
    }
    if (!seen.has(real)) {
      seen.add(real);
      sources.push({ input, real, stat, name });
    }
  }
  return sources;
}

function isInside(file, dir) {
  const relative = path.relative(dir, file);
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

// True when the real file sits in a hidden folder that the path as typed doesn't show, which
// means a symlink led there: report.pdf pointing into ~/.ssh, say. Naming a hidden folder
// outright is allowed, so a file in ~/.cache or a dot-named worktree is shared like any other.
// Names are compared without case, because realpath returns the case stored on disk.
function leadsIntoHiddenFolder(resolved, real) {
  const parts = (file) => file.normalize('NFC').toLowerCase().split(path.sep);
  const typed = new Set(parts(resolved));
  return parts(path.dirname(real)).some((part) => part.startsWith('.') && !typed.has(part));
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
