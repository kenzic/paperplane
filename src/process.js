import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

// "alive", "dead", or "foreign" (exists but belongs to someone else, so it can't be ours).
export function pidStatus(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return 'dead';
  }
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (error) {
    return error.code === 'EPERM' ? 'foreign' : 'dead';
  }
}

export function isAlive(pid) {
  return pidStatus(pid) === 'alive';
}

// A process group outlives its leader while any member (like a tunnel child) is still running.
export function groupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) {
    return false;
  }
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

// Sends a signal; returns false if the target is already gone. EPERM is rethrown with context.
export function signal(target, name) {
  try {
    process.kill(target, name);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') {
      return false;
    }
    throw error;
  }
}

// The full command line of a process, or null if ps isn't available (some sandboxes block it).
export async function commandLine(pid) {
  try {
    const { stdout } = await execFileAsync('/bin/ps', ['-o', 'command=', '-p', String(pid)]);
    return stdout.trim();
  } catch (error) {
    // ps exits 1 when the pid doesn't exist.
    return error.code === 1 ? '' : null;
  }
}

export async function waitFor(check, { timeoutMs, intervalMs = 50 }) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(intervalMs);
  }
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
