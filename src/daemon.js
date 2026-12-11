import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { loadAuth } from './auth.js';
import { section } from './config.js';
import { isEntryExpired } from './expiration.js';
import { ensureHome, tildify } from './home.js';
import { readJson } from './json-store.js';
import { tryWithLock, withLock } from './lock.js';
import { loadManifest } from './manifest.js';
import { commandLine, groupAlive, pidStatus, signal, waitFor } from './process.js';
import { getTransport, resolveBinary } from './transports/index.js';

export const CLI_PATH = fileURLToPath(new URL('./cli.js', import.meta.url));
export const CODE_VERSION = JSON.parse(fsSync.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const LOG_ROTATE_BYTES = 5 * 1024 * 1024;
const READY_TIMEOUT_MS = { local: 10_000, tunnel: 45_000 };
const STOP_TIMEOUT_MS = 10_000;

// Reads server.json and checks that its process really is our server: the pid must be alive and
// its command line must carry our instance id (pids get reused). If ps is unavailable, a /health
// answer with the same instance id counts instead. Stale state is removed unless cleanup is false.
export async function readServerState(p, { cleanup = true } = {}) {
  const state = await readJson(p.serverState, null);
  if (!state) {
    return { running: false, state: null };
  }

  const status = pidStatus(state.pid);
  if (status === 'alive') {
    const command = state.processGroup ? await commandLine(state.pid) : null;
    const confirmed =
      command === null ? await healthMatches(state) : command.includes(`--instance ${state.instance}`);
    if (confirmed) {
      return { running: true, state };
    }
  } else if (status === 'foreign' && (await healthMatches(state))) {
    // A sandbox can forbid signalling a server started outside it; it's still ours if it answers.
    return { running: true, state };
  }

  if (cleanup) {
    await discardState(p, state);
  }
  return { running: false, state: null };
}

// Called by housekeeping. Skips quietly when a start or stop is holding the server lock.
export async function clearStaleServerState(p) {
  if (!fsSync.existsSync(p.serverState)) {
    return;
  }
  await tryWithLock(p.serverLock, () => readServerState(p));
}

// The base URL links should use right now, and whether the server is up to serve them.
export async function linkBase(p, config) {
  const current = await readServerState(p, { cleanup: false });
  if (current.running && current.state.publicUrl) {
    return { url: current.state.publicUrl, running: true, state: current.state };
  }

  const name = current.running ? current.state.transport.name : config['server.transport'];
  let url;
  if (name === 'none') {
    const port = current.running ? current.state.port : config['server.port'];
    url = config['server.publicUrl'] ?? localBaseUrl(config['server.host'], port);
  } else {
    url = getTransport(name).stableUrl(section(config, `transport.${name}`));
  }
  return { url, running: current.running, state: current.state };
}

export function localBaseUrl(host, port) {
  const display = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  return `http://${display.includes(':') ? `[${display}]` : display}:${port}`;
}

// True for URLs only this computer can open: localhost (with or without a trailing dot, and its
// subdomains), all of 127.0.0.0/8, ::1, the unspecified addresses, and IPv4-mapped loopback.
export function isLocalUrl(url) {
  if (!url) {
    return false;
  }
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost')) {
    return true;
  }
  if (net.isIPv4(host)) {
    return host.startsWith('127.') || host === '0.0.0.0';
  }
  if (net.isIPv6(host)) {
    // The URL parser writes ::ffff:127.0.0.1 as ::ffff:7f00:1.
    return host === '::1' || host === '::' || /^::ffff:(127\.|7f[0-9a-f]{2}:)/.test(host);
  }
  return false;
}

// Checks everything that can be checked before spawning, then starts `server run` detached and
// waits for it to report ready (or an error) over IPC. With runForeground, calls it instead to run
// the server in this process. Either way the server lock is held until the server is up and
// recorded in server.json, so two starts can't both launch one.
export async function startServer(p, config, { transport: transportName, port, runForeground } = {}) {
  const transport = getTransport(transportName ?? config['server.transport']);
  const settings = section(config, `transport.${transport.name}`);
  const problem = transport.validate(settings);
  if (problem) {
    throw new Error(problem);
  }
  const listenPort = port ?? config['server.port'];
  if (transport.mode(settings) === 'token' && listenPort === 0) {
    throw new Error("A named Cloudflare tunnel needs a fixed port (the one its hostname's service points at).");
  }
  const host = transport.binary ? '127.0.0.1' : config['server.host'];

  await ensureHome(p);
  if (config['access.default'] !== 'public' && !(await loadAuth(p.auth))) {
    throw new Error('Set a password first: paperplane password set');
  }
  if (transport.binary) {
    await resolveBinary(transport, settings);
  }

  try {
    return await withLock(
      p.serverLock,
      async () => {
        const current = await readServerState(p);
        if (current.running) {
          const s = current.state;
          if (s.transport.name === transport.name && (port === undefined || port === 0 || port === s.port)) {
            return { already: true, state: s };
          }
          throw new Error(
            `The server is already running (${s.transport.name} on port ${s.port}). Stop it first: paperplane server stop`,
          );
        }

        const instance = crypto.randomBytes(8).toString('hex');
        const args = ['server', 'run', '--instance', instance, '--transport', transport.name, '--port', String(listenPort), '--host', host];
        if (runForeground) {
          await runForeground({ instance, transportName: transport.name, port: listenPort, host });
          return { foreground: true };
        }
        const state = await spawnDaemon(p, args, instance, transport.binary ? READY_TIMEOUT_MS.tunnel : READY_TIMEOUT_MS.local);
        return { already: false, state };
      },
      { timeoutMs: 1000 },
    );
  } catch (error) {
    if (error.code === 'ELOCKBUSY') {
      throw new Error('Another `paperplane server start` or `stop` is in progress.');
    }
    throw error;
  }
}

// With server.autostart on, add and send start a stopped server, so their links open right away.
// A failed start doesn't fail the command: the links are still made, and the error is reported.
export async function autostartServer(p, config) {
  if (!config['server.autostart'] || (await readServerState(p, { cleanup: false })).running) {
    return { started: false };
  }
  try {
    const result = await startServer(p, config);
    return { started: !result.already, state: result.state };
  } catch (error) {
    return { started: false, error: error.message };
  }
}

export function autostartWarning(autostart) {
  return autostart.error ? `server.autostart couldn't start the server: ${autostart.error}` : null;
}

async function spawnDaemon(p, args, instance, timeoutMs) {
  await rotateLog(p.serverLog);
  const logStart = (await fs.stat(p.serverLog).catch(() => ({ size: 0 }))).size;
  const logFd = fsSync.openSync(p.serverLog, 'a', 0o600);
  let child;
  try {
    // detached puts the server (and its tunnel) in its own process group, so it survives this
    // shell and `stop` can clean up both.
    child = spawn(process.execPath, [CLI_PATH, ...args], {
      detached: true,
      cwd: p.home,
      // A relative PAPERPLANE_HOME would resolve against the new cwd and point somewhere else.
      env: { ...process.env, PAPERPLANE_HOME: p.home },
      stdio: ['ignore', logFd, logFd, 'ipc'],
    });
  } finally {
    fsSync.closeSync(logFd);
  }

  const outcome = await new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ type: 'timeout' }), timeoutMs);
    const done = (value) => {
      clearTimeout(timer);
      resolve(value);
    };
    child.on('message', (message) => {
      if (message?.type === 'ready' || message?.type === 'error') {
        done(message);
      }
    });
    child.on('exit', (code, signalName) => done({ type: 'exit', code, signal: signalName }));
    child.on('error', (error) => done({ type: 'error', message: error.message }));
  });

  if (outcome.type === 'ready') {
    child.removeAllListeners();
    child.disconnect();
    child.unref();
    return outcome.state;
  }

  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
  await discardState(p, { instance, pid: child.pid, processGroup: false });

  if (outcome.type === 'error' && outcome.known) {
    throw new Error(outcome.message);
  }
  const reason =
    outcome.type === 'error'
      ? outcome.message
      : outcome.type === 'timeout'
        ? `The server didn't become ready within ${timeoutMs / 1000}s.`
        : `The server exited before it was ready (${outcome.signal ?? `code ${outcome.code}`}).`;
  const tail = await readLogTail(p.serverLog, logStart, 20);
  throw new Error(tail ? `${reason}\n\nLast lines of ${tildify(p.serverLog)}:\n${tail}` : reason);
}

// SIGTERM lets the server stop its tunnel and close connections; SIGKILL to the whole process
// group follows if it hasn't exited within 10s.
export async function stopServer(p) {
  try {
    return await withLock(
      p.serverLock,
      async () => {
        const current = await readServerState(p);
        if (!current.running) {
          return { wasRunning: false };
        }
        const s = current.state;
        try {
          signal(s.pid, 'SIGTERM');
        } catch (error) {
          if (error.code === 'EPERM') {
            throw new Error(
              `Not allowed to stop the server (pid ${s.pid}); it was probably started outside this sandbox. Stop it from a regular terminal.`,
            );
          }
          throw error;
        }

        const gone = () => pidStatus(s.pid) !== 'alive' && (!s.processGroup || !groupAlive(s.pid));
        let forced = false;
        if (!(await waitFor(gone, { timeoutMs: STOP_TIMEOUT_MS }))) {
          forced = true;
          if (s.processGroup) {
            signal(-s.pid, 'SIGKILL');
          } else {
            signal(s.pid, 'SIGKILL');
            if (s.transport?.pid) {
              signal(s.transport.pid, 'SIGKILL');
            }
          }
          await waitFor(gone, { timeoutMs: 2000 });
        }
        await removeStateFile(p, s.instance);
        return { wasRunning: true, forced, state: s };
      },
      { timeoutMs: 15_000 },
    );
  } catch (error) {
    if (error.code === 'ELOCKBUSY') {
      throw new Error('Another `paperplane server start` or `stop` is in progress.');
    }
    throw error;
  }
}

export async function serverStatus(p, config) {
  const current = await readServerState(p);
  const manifest = await loadManifest(p);
  const activeLinks = manifest.entries.filter((entry) => !isEntryExpired(entry)).length;
  const logFile = p.serverLog;

  if (!current.running) {
    const base = await linkBase(p, config);
    return { running: false, transport: config['server.transport'], linkBase: base.url, activeLinks, logFile, warnings: [] };
  }

  const s = current.state;
  const warnings = [];
  if (s.codeVersion !== CODE_VERSION) {
    warnings.push(`The server is running Paperplane ${s.codeVersion}; restart it to use ${CODE_VERSION}.`);
  }
  if (s.transport.urlChangedAt) {
    warnings.push(
      `The tunnel URL changed at ${new Date(s.transport.urlChangedAt).toLocaleString()}; links sent before then no longer work.`,
    );
  }
  if (s.transport.state === 'restarting') {
    warnings.push(`The tunnel is restarting${s.transport.lastError ? ` (${s.transport.lastError})` : ''}.`);
  }

  return {
    running: true,
    pid: s.pid,
    startedAt: s.startedAt,
    uptimeMs: Date.now() - Date.parse(s.startedAt),
    state: s.state,
    healthy: await healthMatches(s),
    transport: s.transport.name,
    mode: s.transport.mode,
    tunnel: s.transport,
    localUrl: s.localUrl,
    publicUrl: s.publicUrl,
    activeLinks,
    logFile,
    warnings,
  };
}

export async function healthMatches(state) {
  try {
    const response = await fetch(`${localBaseUrl(state.host === '0.0.0.0' ? '127.0.0.1' : state.host, state.port)}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    const body = await response.json();
    return body?.instance === state.instance;
  } catch {
    return false;
  }
}

// Removes server.json for a server that's gone. If the server died hard, its tunnel may still be
// running in the server's process group; POSIX won't reuse a pid while its group exists, so a
// live group under a dead leader's pid is ours to clean up.
async function discardState(p, state) {
  if (state.processGroup && pidStatus(state.pid) === 'dead' && groupAlive(state.pid)) {
    signal(-state.pid, 'SIGTERM');
    if (!(await waitFor(() => !groupAlive(state.pid), { timeoutMs: 2000 }))) {
      signal(-state.pid, 'SIGKILL');
    }
  }
  await removeStateFile(p, state.instance);
}

async function removeStateFile(p, instance) {
  const current = await readJson(p.serverState, null).catch(() => null);
  if (current && current.instance === instance) {
    await fs.unlink(p.serverState).catch(() => {});
  }
}

async function rotateLog(logFile) {
  const stat = await fs.stat(logFile).catch(() => null);
  if (stat && stat.size > LOG_ROTATE_BYTES) {
    await fs.rename(logFile, `${logFile}.1`);
  }
}

// Rotates the log of a running server, which keeps the file open as its stdout. Renaming it
// would leave the server writing to the renamed file, so the log is copied to .1 and emptied in
// place; it was opened for appending, so the next line starts the emptied file. Returns whether
// it rotated.
export async function trimLog(logFile, maxBytes = LOG_ROTATE_BYTES) {
  const stat = await fs.stat(logFile).catch(() => null);
  if (!stat || stat.size <= maxBytes) {
    return false;
  }
  await fs.copyFile(logFile, `${logFile}.1`);
  await fs.truncate(logFile, 0);
  return true;
}

async function readLogTail(logFile, start, lines) {
  try {
    const handle = await fs.open(logFile, 'r');
    try {
      const { size } = await handle.stat();
      const length = Math.max(size - start, 0);
      const buffer = Buffer.alloc(Math.min(length, 64 * 1024));
      await handle.read(buffer, 0, buffer.length, size - buffer.length);
      return buffer.toString('utf8').trimEnd().split('\n').slice(-lines).join('\n');
    } finally {
      await handle.close();
    }
  } catch {
    return '';
  }
}
