import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pidStatus, sleep } from './process.js';

const GUARD_STALE_MS = 5000;
// A lock whose owner hasn't recorded its pid yet (or crashed while writing it) is abandoned
// after this long. A lock with a live owner is only taken over after staleMs.
const UNKNOWN_OWNER_STALE_MS = 30_000;

// Locks this process holds, so a Ctrl-C or kill doesn't leave them behind.
const held = new Map();
let handlersInstalled = false;

export class LockBusyError extends Error {
  constructor(lockPath, holder) {
    const who = holder?.pid ? ` held by pid ${holder.pid}${holder.command ? ` (paperplane ${holder.command})` : ''}` : '';
    super(`Timed out waiting for ${path.basename(lockPath)}${who}.`);
    this.code = 'ELOCKBUSY';
  }
}

// Runs fn while holding an exclusive lockfile. Keep fn short: read, change, and write state.
// A lock whose holder died is taken over at once. One whose holder is still running is only
// taken over after staleMs (10 minutes), in case that process is wedged; a slow holder, like a
// server start waiting for its tunnel, keeps its lock.
export async function withLock(lockPath, fn, options = {}) {
  const token = await acquire(lockPath, options);
  try {
    return await fn();
  } finally {
    await release(lockPath, token);
  }
}

// Like withLock, but gives up right away when the lock is busy. Returns { acquired, value }.
export async function tryWithLock(lockPath, fn, options = {}) {
  let token;
  try {
    token = await acquire(lockPath, { ...options, timeoutMs: 0 });
  } catch (error) {
    if (error.code === 'ELOCKBUSY') {
      return { acquired: false };
    }
    throw error;
  }
  try {
    return { acquired: true, value: await fn() };
  } finally {
    await release(lockPath, token);
  }
}

async function acquire(lockPath, { timeoutMs = 10_000, staleMs = 10 * 60_000, command = commandName() } = {}) {
  const token = crypto.randomUUID();
  const deadline = Date.now() + timeoutMs;
  let delay = 5;

  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      try {
        await handle.writeFile(JSON.stringify({ pid: process.pid, token, command, acquiredAt: Date.now() }));
      } finally {
        await handle.close();
      }
      held.set(lockPath, token);
      installHandlers();
      return token;
    } catch (error) {
      if (error.code === 'ENOENT') {
        await fs.mkdir(path.dirname(lockPath), { recursive: true, mode: 0o700 });
        continue;
      }
      if (error.code !== 'EEXIST') {
        throw error;
      }
    }

    if (await stealIfStale(lockPath, staleMs)) {
      continue;
    }
    if (Date.now() >= deadline) {
      throw new LockBusyError(lockPath, await readLock(lockPath));
    }
    await sleep(delay + Math.random() * delay);
    delay = Math.min(delay * 2, 100);
  }
}

async function release(lockPath, token) {
  held.delete(lockPath);
  const current = await readLock(lockPath);
  if (current?.token === token) {
    await fs.unlink(lockPath).catch((error) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }
}

// Removes a stale lock. A short-lived guard file makes sure two processes that both judged it
// stale can't race, where the second would delete a lock the first had just created.
async function stealIfStale(lockPath, staleMs) {
  const info = await readLock(lockPath);
  if (!info) {
    return true;
  }
  if (!isStale(info, staleMs)) {
    return false;
  }

  const guard = `${lockPath}.steal`;
  try {
    await fs.writeFile(guard, String(process.pid), { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') {
      throw error;
    }
    const stat = await fs.stat(guard).catch(() => null);
    if (stat && Date.now() - stat.mtimeMs > GUARD_STALE_MS) {
      await fs.unlink(guard).catch(() => {});
    }
    return false;
  }

  try {
    const again = await readLock(lockPath);
    if (again && again.ino === info.ino && again.token === info.token) {
      await fs.unlink(lockPath).catch(() => {});
    }
  } finally {
    await fs.unlink(guard).catch(() => {});
  }
  return true;
}

function isStale(info, staleMs) {
  if (!info.pid) {
    return Date.now() - info.mtimeMs > UNKNOWN_OWNER_STALE_MS;
  }
  if (pidStatus(info.pid) === 'dead') {
    return true;
  }
  return Date.now() - (info.acquiredAt ?? info.mtimeMs) > staleMs;
}

// Returns the lock's contents plus its inode, or null if there's no lock. A lock that was just
// created may still be empty, so it's judged by its mtime alone.
async function readLock(lockPath) {
  let stat;
  let raw;
  try {
    stat = await fs.stat(lockPath);
    raw = await fs.readFile(lockPath, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') {
      return null;
    }
    throw error;
  }
  let parsed = {};
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Still being written.
  }
  return { ...parsed, ino: stat.ino, mtimeMs: stat.mtimeMs };
}

function installHandlers() {
  if (handlersInstalled) {
    return;
  }
  handlersInstalled = true;
  process.on('exit', releaseAllSync);
  for (const [name, code] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    process.on(name, function onSignal() {
      // Only act for processes that haven't set up their own handling (the server has).
      if (process.listenerCount(name) > 1) {
        return;
      }
      releaseAllSync();
      process.exit(code);
    });
  }
}

function releaseAllSync() {
  for (const [lockPath, token] of held) {
    try {
      const current = JSON.parse(fsSync.readFileSync(lockPath, 'utf8'));
      if (current.token === token) {
        fsSync.unlinkSync(lockPath);
      }
    } catch {
      // Already gone or unreadable; nothing to clean up.
    }
  }
  held.clear();
}

function commandName() {
  return process.argv.slice(2, 4).join(' ');
}
