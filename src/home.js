import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Everything Paperplane keeps lives in one folder: settings, the link manifest, the copies it
// serves, and server state. PAPERPLANE_HOME moves it (tests use a temp folder).
export function homeDir(env = process.env) {
  return path.resolve(env.PAPERPLANE_HOME || path.join(os.homedir(), '.config', 'paperplane'));
}

export function paths(home = homeDir()) {
  return {
    home,
    config: path.join(home, 'config.json'),
    configLock: path.join(home, 'config.lock'),
    links: path.join(home, 'links.json'),
    linksLock: path.join(home, 'links.lock'),
    auth: path.join(home, 'auth.json'),
    serverState: path.join(home, 'server.json'),
    serverLock: path.join(home, 'server.lock'),
    serverLog: path.join(home, 'server.log'),
    files: path.join(home, 'files'),
  };
}

// Creates the home and files folders, readable only by you.
export async function ensureHome(p) {
  try {
    await fs.mkdir(p.home, { recursive: true, mode: 0o700 });
    await fs.mkdir(p.files, { recursive: true, mode: 0o700 });
  } catch (error) {
    throw homeError(p, error);
  }
}

// Sandboxes (like an agent's) often block writes outside the working directory.
export function homeError(p, error) {
  if (error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EROFS') {
    const wrapped = new Error(
      `Can't write to ${tildify(p.home)} (${error.code}). If this runs in a sandbox, allow writes to that folder or run the command outside the sandbox.`,
    );
    wrapped.code = error.code;
    return wrapped;
  }
  return error;
}

export function tildify(file) {
  const home = os.homedir();
  return file === home || file.startsWith(`${home}${path.sep}`) ? `~${file.slice(home.length)}` : file;
}
