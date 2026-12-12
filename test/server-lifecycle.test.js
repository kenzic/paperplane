import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import test from 'node:test';
import { basicAuth, CLI, cli, installFakeTunnel, makeHome, request, writeSource } from './helpers.js';

// A home with a password, plus cleanup that kills anything a failed test leaves running.
async function setup(t) {
  const { root, p } = await makeHome();
  await cli(p, ['password', 'set'], { PAPERPLANE_PASSWORD: 'secret' });
  t.after(async () => {
    const state = await fs.readFile(p.serverState, 'utf8').then(JSON.parse, () => null);
    await cli(p, ['server', 'stop']);
    if (state) {
      try {
        process.kill(-state.pid, 'SIGKILL');
      } catch {
        // Already gone.
      }
    }
  });
  return { root, p };
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('server start, status, and stop with transport none', async (t) => {
  const { root, p } = await setup(t);
  const started = await cli(p, ['server', 'start', '--port', '0', '--json']);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const { pid, port, publicUrl } = started.json.server;
  assert.equal(publicUrl, `http://127.0.0.1:${port}`);

  const state = JSON.parse(await fs.readFile(p.serverState, 'utf8'));
  const health = JSON.parse((await request(`${publicUrl}/health`)).body);
  assert.equal(health.instance, state.instance);
  assert.equal(state.trustProxy, false, 'no tunnel of its own, so forwarding headers prove nothing');

  const source = await writeSource(root, 'hello.txt', 'hello world');
  const added = await cli(p, ['add', source, '--public', '--json']);
  assert.equal(added.json.serverRunning, true);
  assert.equal(added.json.warnings, undefined);
  assert.equal((await request(added.json.links[0].url)).body, 'hello world');

  const again = await cli(p, ['server', 'start', '--json']);
  assert.equal(again.json.already, true, 'start is idempotent');
  assert.equal(again.json.server.pid, pid);

  const status = await cli(p, ['server', 'status', '--json']);
  assert.equal(status.json.running, true);
  assert.equal(status.json.healthy, true);
  assert.equal(status.json.activeLinks, 1);

  const stopped = await cli(p, ['server', 'stop', '--json']);
  assert.deepEqual({ wasRunning: stopped.json.wasRunning, forced: stopped.json.forced }, { wasRunning: true, forced: false });
  assert.equal(alive(pid), false);
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' });
  assert.equal((await cli(p, ['server', 'status', '--json'])).json.running, false);
});

test('start refuses without a password, and reports a port that is taken', async (t) => {
  const { p: bare } = await makeHome();
  const noPassword = await cli(bare, ['server', 'start', '--port', '0']);
  assert.equal(noPassword.code, 1);
  assert.match(noPassword.stderr, /password set/);

  const { p } = await setup(t);
  const blocker = net.createServer();
  await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
  t.after(() => blocker.close());
  const taken = await cli(p, ['server', 'start', '--port', String(blocker.address().port)]);
  assert.equal(taken.code, 1);
  assert.match(taken.stderr, /already in use/);
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' });
});

test('a tunnel transport supervises its process, and a crashed server is cleaned up', async (t) => {
  const { root, p } = await setup(t);
  const fake = await installFakeTunnel(root);
  const env = { FAKE_TUNNEL_STATE: fake.stateDir };
  await cli(p, ['config', 'set', 'transport.cloudflare.bin', fake.bin]);

  const started = await cli(p, ['server', 'start', '--transport', 'cloudflare', '--port', '0', '--json'], env);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  assert.equal(started.json.server.publicUrl, 'https://fake-1.trycloudflare.com');
  assert.equal(started.json.server.mode, 'quick');
  assert.match(started.json.warnings.join(' '), /Quick-tunnel URLs change/);

  const state = JSON.parse(await fs.readFile(p.serverState, 'utf8'));
  const tunnel = JSON.parse(await fs.readFile(path.join(fake.stateDir, 'run-1.json'), 'utf8'));
  assert.equal(state.trustProxy, true, 'the tunnel adds the client IP, so it is trusted');
  assert.equal(state.transport.pid, tunnel.pid);

  // Kill the server hard: its tunnel is orphaned until the next command cleans up.
  process.kill(state.pid, 'SIGKILL');
  await waitUntil(() => !alive(state.pid));
  assert.equal(alive(tunnel.pid), true);
  await cli(p, ['ls']);
  await waitUntil(() => !alive(tunnel.pid));
  assert.equal(alive(tunnel.pid), false, 'the orphaned tunnel was stopped');
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' });
});

test('a tunnel that fails to start fails the start with its error', async (t) => {
  const { root, p } = await setup(t);
  const fake = await installFakeTunnel(root);
  await cli(p, ['config', 'set', 'transport.cloudflare.bin', fake.bin]);
  const failed = await cli(p, ['server', 'start', '--transport', 'cloudflare', '--port', '0'], {
    FAKE_TUNNEL_STATE: fake.stateDir,
    FAKE_TUNNEL_MODE: 'fail',
  });
  assert.equal(failed.code, 1);
  assert.match(failed.stderr, /cloudflared couldn't start: .*Provided Tunnel token is not valid/);
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' });
});

test('stop leaves no tunnel behind, and a restarted tunnel URL is flagged', async (t) => {
  const { root, p } = await setup(t);
  const fake = await installFakeTunnel(root);
  await cli(p, ['config', 'set', 'transport.cloudflare.bin', fake.bin]);
  const env = { FAKE_TUNNEL_STATE: fake.stateDir, FAKE_TUNNEL_MODE: 'die-first:200', PAPERPLANE_RESTART_BACKOFF_MS: '50' };
  const started = await cli(p, ['server', 'start', '--transport', 'cloudflare', '--port', '0', '--json'], env);
  assert.equal(started.code, 0, started.stdout + started.stderr);

  let status;
  await waitUntil(async () => {
    status = await cli(p, ['server', 'status', '--json']);
    return status.json.publicUrl === 'https://fake-2.trycloudflare.com';
  });
  assert.equal(status.json.tunnel.restarts, 1);
  assert.match(status.json.warnings.join(' '), /tunnel URL changed/);

  const second = JSON.parse(await fs.readFile(path.join(fake.stateDir, 'run-2.json'), 'utf8'));
  await cli(p, ['server', 'stop']);
  assert.equal(alive(second.pid), false);
});

async function waitUntil(check, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) {
      throw new Error('Timed out waiting for a condition.');
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

test('with transport none, a made-up X-Forwarded-For cannot dodge the login limit', async (t) => {
  const { root, p } = await setup(t);
  await cli(p, ['config', 'set', 'server.publicUrl', 'https://files.example.com']);
  const started = await cli(p, ['server', 'start', '--port', '0', '--json']);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  assert.match(started.json.warnings.join(' '), /config set server\.trustProxy true/, 'start says how to declare a proxy');

  const added = await cli(p, ['add', await writeSource(root, 'hello.txt', 'hello world'), '--json']);
  const url = `${started.json.server.localUrl}${added.json.links[0].path}`;
  const statuses = [];
  for (let guess = 1; guess <= 6; guess += 1) {
    const headers = { ...basicAuth('user', `wrong-${guess}`), 'X-Forwarded-For': `203.0.113.${guess}` };
    statuses.push((await request(url, headers)).status);
  }
  assert.deepEqual(statuses, [401, 401, 401, 401, 429, 429], 'a new address per guess is still one client');

  // Declaring the proxy turns per-visitor counting back on.
  await cli(p, ['server', 'stop']);
  await cli(p, ['config', 'set', 'server.trustProxy', 'true']);
  const trusted = await cli(p, ['server', 'start', '--port', '0', '--json']);
  assert.equal(trusted.code, 0, trusted.stdout + trusted.stderr);
  assert.equal(JSON.parse(await fs.readFile(p.serverState, 'utf8')).trustProxy, true);
  assert.doesNotMatch((trusted.json.warnings ?? []).join(' '), /trustProxy/);
});

test('a running server rotates its log, and unparseable requests add nothing to it', async (t) => {
  const { p } = await setup(t);
  const env = { PAPERPLANE_LOG_CHECK_MS: '50', PAPERPLANE_LOG_ROTATE_BYTES: '100' };
  const started = await cli(p, ['server', 'start', '--port', '0', '--json'], env);
  assert.equal(started.code, 0, started.stdout + started.stderr);
  const { localUrl } = started.json.server;
  const logSize = async () => (await fs.stat(p.serverLog)).size;

  const before = await logSize();
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    assert.equal((await request(`${localUrl}//[`)).status, 400);
  }
  assert.equal(await logSize(), before);

  // The fifth failed login logs a "Blocking" line, which takes the log past the 100-byte limit.
  for (let guess = 1; guess <= 5; guess += 1) {
    await request(`${localUrl}/nope`, basicAuth('user', `wrong-${guess}`));
  }
  const rotated = `${p.serverLog}.1`;
  await waitUntil(async () => (await fs.stat(rotated).catch(() => null)) !== null && (await logSize()) === 0);
  const old = await fs.readFile(rotated, 'utf8');
  assert.match(old, /Paperplane is serving/);
  assert.match(old, /Blocking 127\.0\.0\.1/);
});

test('a relative PAPERPLANE_HOME means the same folder to the CLI and the server', async (t) => {
  const { root, p } = await setup(t);
  const relative = path.relative(root, p.home);
  const started = await cli(p, ['server', 'start', '--port', '0', '--json'], { PAPERPLANE_HOME: relative }, { cwd: root });
  assert.equal(started.code, 0, started.stdout + started.stderr);

  const state = JSON.parse(await fs.readFile(p.serverState, 'utf8'));
  assert.equal(state.pid, started.json.server.pid, 'the server recorded itself in the same home');
  const status = await cli(p, ['server', 'status', '--json'], { PAPERPLANE_HOME: relative }, { cwd: root });
  assert.equal(status.json.running, true);
  assert.equal(status.json.healthy, true);
});

test('two foreground starts at once never run two servers', async (t) => {
  const { p } = await setup(t);
  const env = { ...process.env, PAPERPLANE_HOME: p.home };
  const children = [1, 2].map(() => {
    const child = spawn(process.execPath, [CLI, 'server', 'start', '--foreground', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.output = '';
    child.stdout.on('data', (chunk) => (child.output += chunk));
    child.stderr.on('data', (chunk) => (child.output += chunk));
    child.exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
    t.after(() => child.kill('SIGKILL'));
    return child;
  });

  // One becomes the server. The other either finds it running, or (on a slow machine) gives up
  // waiting for the start lock; both mean it never starts a second server.
  const firstExit = await Promise.race(children.map((child) => child.exited.then((code) => ({ child, code }))));
  const survivor = children.find((child) => child !== firstExit.child);
  assert.match(firstExit.child.output, /already running|in progress/, firstExit.child.output);

  const state = JSON.parse(await fs.readFile(p.serverState, 'utf8'));
  assert.equal(state.pid, survivor.pid);
  survivor.kill('SIGTERM');
  assert.equal(await survivor.exited, 0);
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' }, 'the foreground server cleans up on exit');
});

test('server.autostart starts a stopped server for add, and a failed start only warns', async (t) => {
  const { root, p } = await setup(t);
  await cli(p, ['config', 'set', 'server.port', '0']);
  await cli(p, ['config', 'set', 'server.autostart', 'true']);
  const source = await writeSource(root, 'hello.txt', 'hello world');

  const added = await cli(p, ['add', source, '--public', '--json']);
  assert.equal(added.code, 0, added.stdout + added.stderr);
  assert.equal(added.json.serverStarted, true);
  assert.equal(added.json.serverRunning, true);
  assert.equal((await request(added.json.links[0].url)).body, 'hello world');

  const again = await cli(p, ['add', source, '--json']);
  assert.equal(again.json.serverStarted, undefined, 'it was already running');
  const turnedOff = await cli(p, ['config', 'set', 'server.autostart', 'false', '--json']);
  assert.equal(turnedOff.json.warnings, undefined, "no restart hint: the server doesn't read this setting");

  // Without a password the server won't start, but the link is still added.
  const other = await makeHome();
  await cli(other.p, ['config', 'set', 'server.port', '0']);
  await cli(other.p, ['config', 'set', 'server.autostart', 'true']);
  const failed = await cli(other.p, ['add', await writeSource(other.root, 'a.txt', 'a'), '--json']);
  assert.equal(failed.code, 0, failed.stdout + failed.stderr);
  assert.equal(failed.json.serverRunning, false);
  assert.equal(failed.json.links.length, 1);
  assert.match(failed.json.warnings.join('\n'), /server\.autostart couldn't start the server: Set a password first/);
});
