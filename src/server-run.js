import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import { section } from './config.js';
import { CODE_VERSION, localBaseUrl } from './daemon.js';
import { readJson, writeJson } from './json-store.js';
import { createServer } from './server.js';
import { getTransport, resolveBinary } from './transports/index.js';
import { createSupervisor } from './transports/supervisor.js';

const TUNNEL_READY_TIMEOUT_MS = 40_000;

// The server process itself (`paperplane server run`, normally spawned by `server start`).
// Listens, starts the tunnel, records itself in server.json, and reports ready or an error to
// the parent over IPC. SIGTERM or SIGINT stops the tunnel, closes connections, and exits.
export async function serverRun({ p, config, instance, transportName, port, host, foreground = false }) {
  const transport = getTransport(transportName);
  const settings = section(config, `transport.${transport.name}`);
  const trustProxy = resolveTrustProxy(config['server.trustProxy'], host);
  const log = (message) => console.log(`${new Date().toISOString()} ${message}`);
  const notify = (message) => {
    if (process.send && process.connected) {
      try {
        process.send(message);
      } catch {
        // The parent gave up waiting; the log has the details.
      }
    }
  };

  const server = createServer({ p, instance, trustProxy, cloudflare: transport.name === 'cloudflare' });
  try {
    await listen(server, port, host);
  } catch (error) {
    const message = error.code === 'EADDRINUSE' ? await portInUseMessage(host, port) : error.message;
    log(message);
    notify({ type: 'error', known: error.code === 'EADDRINUSE', message });
    process.exitCode = 1;
    return;
  }

  const actualPort = server.address().port;
  const localUrl = localBaseUrl(host, actualPort);
  const state = {
    version: 1,
    instance,
    pid: process.pid,
    processGroup: !foreground,
    startedAt: new Date().toISOString(),
    state: 'starting',
    host,
    port: actualPort,
    localUrl,
    publicUrl: null,
    trustProxy,
    transport: {
      name: transport.name,
      mode: transport.mode(settings),
      pid: null,
      state: transport.binary ? 'starting' : 'none',
      restarts: 0,
      urlChangedAt: null,
      lastError: null,
    },
    codeVersion: CODE_VERSION,
  };

  let stopping = false;
  let supervisor = null;
  let firstUrl = null;
  // Saves run one at a time, each writing the state as it is then, so a slow "restarting" write
  // can never land after a later "up" one.
  let saving = Promise.resolve();
  const save = () => {
    saving = saving.then(async () => {
      if (!stopping) {
        await writeJson(p.serverState, state).catch((error) => log(`Couldn't save server state: ${error.message}`));
      }
    });
    return saving;
  };

  const shutdown = async (code) => {
    if (stopping) {
      return;
    }
    stopping = true;
    log('Stopping.');
    await supervisor?.stop();
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), 3000);
    await new Promise((resolve) => server.close(resolve));
    clearTimeout(force);
    await removeStateIfOurs(p, instance);
    process.exit(code);
  };

  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
  process.on('SIGHUP', () => {});
  process.on('disconnect', () => {});
  process.on('uncaughtException', (error) => {
    log(`Crashed: ${error.stack ?? error.message}`);
    supervisor?.killNow();
    removeStateIfOursSync(p, instance);
    process.exit(1);
  });

  await save();

  if (transport.binary) {
    try {
      const bin = await resolveBinary(transport, settings);
      supervisor = createSupervisor({
        transport,
        settings,
        bin,
        port: actualPort,
        log,
        onChange: ({ state: tunnelState, url, pid, restarts, error }) => {
          state.transport.state = tunnelState;
          state.transport.pid = pid;
          state.transport.restarts = restarts;
          state.transport.lastError = error ?? null;
          state.publicUrl = url;
          if (tunnelState === 'up' && url !== firstUrl) {
            state.transport.urlChangedAt = new Date().toISOString();
            log(`The public URL changed to ${url}; links shared with the old URL no longer work.`);
            firstUrl = url;
          }
          save();
        },
        onGiveUp: (error) => {
          log(`${error.message} Giving up.`);
          shutdown(1);
        },
      });
      log(`Starting ${transport.binary} (${transport.mode(settings)}).`);
      firstUrl = await withTimeout(supervisor.start(), TUNNEL_READY_TIMEOUT_MS, `${transport.binary} didn't connect within ${TUNNEL_READY_TIMEOUT_MS / 1000}s.`);
      state.publicUrl = firstUrl;
      state.transport.pid = supervisor.pid;
      state.transport.state = 'up';
    } catch (error) {
      const message = `${transport.binary} couldn't start: ${error.message}`;
      log(message);
      notify({ type: 'error', message });
      await shutdown(1);
      return;
    }
  } else {
    state.publicUrl = config['server.publicUrl'] ?? localUrl;
  }

  state.state = 'ready';
  await save();
  log(`Paperplane is serving on ${localUrl}${state.publicUrl !== localUrl ? ` (public: ${state.publicUrl})` : ''}.`);
  notify({ type: 'ready', state });
}

// Listening only on loopback means every remote client arrives through a local tunnel or proxy,
// so its forwarding headers can be trusted for rate limiting.
export function resolveTrustProxy(setting, host) {
  if (setting === 'true' || setting === true) {
    return true;
  }
  if (setting === 'false' || setting === false) {
    return false;
  }
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

function listen(server, port, host) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

async function portInUseMessage(host, port) {
  try {
    const response = await fetch(`${localBaseUrl(net.isIPv6(host) ? host : '127.0.0.1', port)}/health`, {
      signal: AbortSignal.timeout(1000),
    });
    const body = await response.json();
    if (body?.ok && 'instance' in body) {
      return `Port ${port} is used by another Paperplane server (maybe one with a different PAPERPLANE_HOME). Stop it, or pick another port with --port.`;
    }
  } catch {
    // Something else holds the port.
  }
  return `Port ${port} is already in use. Pick another with --port, or \`paperplane config set server.port <port>\`.`;
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

async function removeStateIfOurs(p, instance) {
  const current = await readJson(p.serverState, null).catch(() => null);
  if (current?.instance === instance) {
    await fs.unlink(p.serverState).catch(() => {});
  }
}

function removeStateIfOursSync(p, instance) {
  try {
    if (JSON.parse(fsSync.readFileSync(p.serverState, 'utf8')).instance === instance) {
      fsSync.unlinkSync(p.serverState);
    }
  } catch {
    // Nothing to remove.
  }
}
