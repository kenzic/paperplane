import { spawn } from 'node:child_process';
import readline from 'node:readline';

// Runs a tunnel process for the server: starts it, reads every output line (an unread pipe would
// eventually block it), notices when it's ready, and restarts it with backoff if it dies later.
// A restarted tunnel that hasn't connected within readyTimeoutMs is restarted again. That doesn't
// count toward giving up, since it's usually waiting out a network outage; only crashes do.
//   start()   resolves with the public URL once the first run is ready, or rejects if it fails
//   stop()    SIGTERM, then SIGKILL after killAfterMs
//   killNow() SIGKILL synchronously, for crash handlers
export function createSupervisor({
  transport,
  settings,
  bin,
  port,
  log = () => {},
  onChange = () => {},
  onGiveUp = () => {},
  backoff: backoffOptions = {},
}) {
  const backoff = { ...defaultBackoff(), ...backoffOptions };
  let child = null;
  let timer = null;
  let stopping = false;
  let everReady = false;
  let failures = 0;
  let restarts = 0;
  let delay = backoff.baseMs;
  let readyAt = 0;
  let exitWaiters = [];
  let first;
  const firstRun = new Promise((resolve, reject) => {
    first = { resolve, reject };
  });

  function spawnOnce() {
    timer = null;
    const { args, env } = transport.command(settings, port);
    const parser = transport.createParser(settings);
    let childReady = false;
    let finished = false;
    let spawnError = null;
    let stalled = false;

    const proc = spawn(bin, args, { env: { ...process.env, ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
    child = proc;

    // The first run's deadline belongs to the caller (server start reports it as a failure).
    const deadline = everReady
      ? setTimeout(() => {
          stalled = true;
          log(`${transport.binary} didn't connect within ${formatSeconds(backoff.readyTimeoutMs)}; restarting it.`);
          terminate(proc);
        }, backoff.readyTimeoutMs)
      : null;

    const onLine = (line) => {
      log(`[${transport.binary}] ${line}`);
      parser.feed(line);
      if (!childReady && parser.state.ready) {
        childReady = true;
        clearTimeout(deadline);
        ready(parser.state.url, proc.pid);
      }
    };
    readline.createInterface({ input: proc.stdout }).on('line', onLine);
    readline.createInterface({ input: proc.stderr }).on('line', onLine);

    const finish = (code, signalName) => {
      if (finished) {
        return;
      }
      finished = true;
      clearTimeout(deadline);
      exited(proc, parser.state, { wasReady: childReady, stalled }, spawnError, code, signalName);
    };
    proc.on('error', (error) => {
      spawnError = error;
      if (proc.pid === undefined) {
        finish(null, null);
      }
    });
    // close (not exit) so every output line has been parsed before deciding why it stopped.
    proc.on('close', finish);
  }

  function ready(url, pid) {
    failures = 0;
    readyAt = Date.now();
    if (!everReady) {
      everReady = true;
      first.resolve(url);
      return;
    }
    log(`${transport.binary} is back up at ${url}.`);
    onChange({ state: 'up', url, pid, restarts });
  }

  function exited(proc, state, { wasReady, stalled }, spawnError, code, signalName) {
    if (proc !== child) {
      return;
    }
    child = null;
    for (const resolve of exitWaiters) {
      resolve();
    }
    exitWaiters = [];
    if (stopping) {
      return;
    }

    const reason = stalled
      ? `it didn't connect within ${formatSeconds(backoff.readyTimeoutMs)}`
      : (spawnError?.message ?? state.error ?? state.lastError ?? `${transport.binary} exited (${signalName ?? `code ${code}`})`);
    if (!everReady) {
      first.reject(new Error(reason));
      return;
    }

    if (wasReady) {
      if (Date.now() - readyAt > backoff.stableMs) {
        delay = backoff.baseMs;
      }
    } else if (!stalled) {
      failures += 1;
    }
    if (failures >= backoff.maxFailures) {
      onGiveUp(new Error(`${transport.binary} failed ${failures} times in a row: ${reason}`));
      return;
    }

    restarts += 1;
    log(`${transport.binary} stopped: ${reason}. Restarting in ${formatSeconds(delay)}.`);
    onChange({ state: 'restarting', url: null, pid: null, restarts, error: reason });
    timer = setTimeout(spawnOnce, delay);
    delay = Math.min(delay * 2, backoff.maxMs);
  }

  // SIGTERM, then SIGKILL if it's still running after killAfterMs.
  function terminate(proc) {
    proc.kill('SIGTERM');
    const escalate = setTimeout(() => proc.kill('SIGKILL'), backoff.killAfterMs);
    proc.once('exit', () => clearTimeout(escalate));
  }

  return {
    start() {
      spawnOnce();
      return firstRun;
    },

    get pid() {
      return child?.pid ?? null;
    },

    async stop() {
      stopping = true;
      clearTimeout(timer);
      const proc = child;
      if (!proc) {
        return;
      }
      const gone = new Promise((resolve) => exitWaiters.push(resolve));
      terminate(proc);
      await gone;
    },

    killNow() {
      stopping = true;
      clearTimeout(timer);
      child?.kill('SIGKILL');
    },
  };
}

function defaultBackoff() {
  // The override exists so tests can exercise restarts without waiting seconds.
  const baseMs = Number(process.env.PAPERPLANE_RESTART_BACKOFF_MS) || 1000;
  return {
    baseMs,
    maxMs: baseMs * 60,
    stableMs: 10 * 60 * 1000,
    maxFailures: 5,
    killAfterMs: 5000,
    readyTimeoutMs: Number(process.env.PAPERPLANE_TUNNEL_READY_TIMEOUT_MS) || 40_000,
  };
}

function formatSeconds(ms) {
  return ms < 1000 ? `${ms}ms` : `${Math.round(ms / 1000)}s`;
}
