import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import cloudflare from '../src/transports/cloudflare.js';
import { resolveBinary } from '../src/transports/index.js';
import ngrok, { describeError } from '../src/transports/ngrok.js';
import { createSupervisor } from '../src/transports/supervisor.js';
import { installFakeTunnel, makeHome } from './helpers.js';

const fixture = (name) => fs.readFile(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');

function feedAll(transport, settings, text) {
  const parser = transport.createParser(settings);
  for (const line of text.split('\n')) {
    parser.feed(line);
  }
  return parser.state;
}

test('cloudflared quick-tunnel output (captured from 2026.10.3) yields the URL once connected', async () => {
  const text = await fixture('cloudflared-quick.stderr');
  const state = feedAll(cloudflare, {}, text);
  assert.equal(state.url, 'https://wide-savannah-initiative-indicate.trycloudflare.com');
  assert.equal(state.ready, true);

  const beforeConnect = text.split('\n').filter((line) => !line.includes('Registered tunnel connection')).join('\n');
  assert.equal(feedAll(cloudflare, {}, beforeConnect).ready, false, 'not ready until a connection registers');

  const decoy = 'ERR failed to request quick Tunnel: Post "https://api.trycloudflare.com/tunnel": EOF';
  const failed = feedAll(cloudflare, {}, decoy);
  assert.equal(failed.url, null, 'the API URL in an error is not the tunnel URL');
  assert.match(failed.error, /rate limiting/);
});

test('cloudflared runs a quick tunnel, or a named tunnel with the token kept out of argv', () => {
  assert.deepEqual(cloudflare.command({}, 4000).args.slice(-2), ['--url', 'http://127.0.0.1:4000']);
  const named = cloudflare.command({ token: 'tok', hostname: 'files.example.com' }, 4000);
  assert.equal(named.args.at(-1), 'run');
  assert(!named.args.includes('tok'));
  assert.equal(named.env.TUNNEL_TOKEN, 'tok');
  assert.equal(cloudflare.stableUrl({ token: 'tok', hostname: 'files.example.com' }), 'https://files.example.com');
  assert.equal(cloudflare.stableUrl({}), null);
  assert.match(cloudflare.validate({ token: 'tok' }), /both/);

  const state = feedAll(cloudflare, { token: 'tok', hostname: 'files.example.com' }, 'INF Registered tunnel connection connIndex=0');
  assert.equal(state.ready, true);
  assert.equal(state.url, 'https://files.example.com');
});

test('ngrok JSON logs yield the tunnel URL or a readable error', async () => {
  const started = feedAll(ngrok, {}, await fixture('ngrok-started.jsonl'));
  assert.equal(started.url, 'https://example-name.ngrok-free.app');
  assert.equal(started.ready, true);

  // Captured from ngrok 3.39.11 with no authtoken.
  const failed = feedAll(ngrok, {}, await fixture('ngrok-no-authtoken.jsonl'));
  assert.equal(failed.ready, false);
  assert.match(failed.error, /ngrok needs an authtoken/);

  assert.match(describeError('something odd\r\nERR_NGROK_999\r\n'), /^something odd \(ERR_NGROK_999\)$/);
  const command = ngrok.command({ authtoken: 'tok', domain: 'me.ngrok.app' }, 4000);
  assert.deepEqual(command.args.slice(0, 2), ['http', '127.0.0.1:4000']);
  assert.deepEqual(command.args.slice(-2), ['--url', 'https://me.ngrok.app']);
  assert.equal(command.env.NGROK_AUTHTOKEN, 'tok');
  assert(!command.args.includes('tok'));
});

async function supervise(t, mode, options = {}) {
  const { root } = await makeHome();
  const fake = await installFakeTunnel(root);
  process.env.FAKE_TUNNEL_MODE = mode;
  process.env.FAKE_TUNNEL_STATE = fake.stateDir;
  t.after(() => {
    delete process.env.FAKE_TUNNEL_MODE;
    delete process.env.FAKE_TUNNEL_STATE;
  });
  const events = [];
  const supervisor = createSupervisor({
    transport: cloudflare,
    settings: {},
    bin: fake.bin,
    port: 4000,
    onChange: (event) => events.push(event),
    onGiveUp: (error) => events.push({ gaveUp: error.message }),
    backoff: { baseMs: 20, maxMs: 100, stableMs: 60_000, maxFailures: 3, killAfterMs: 300 },
    ...options,
  });
  t.after(() => supervisor.killNow());
  return { supervisor, events, stateDir: fake.stateDir };
}

test('supervisor resolves with the URL, and stop ends the tunnel', async (t) => {
  const { supervisor, stateDir } = await supervise(t, 'ok');
  assert.equal(await supervisor.start(), 'https://fake-1.trycloudflare.com');
  const { pid, args } = JSON.parse(await fs.readFile(path.join(stateDir, 'run-1.json'), 'utf8'));
  assert(args.includes('http://127.0.0.1:4000'));
  await supervisor.stop();
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('supervisor rejects with the tunnel error when the first run fails', async (t) => {
  const { supervisor } = await supervise(t, 'fail');
  await assert.rejects(supervisor.start(), /Provided Tunnel token is not valid/);
});

test('supervisor restarts a tunnel that dies and reports the new URL', async (t) => {
  const { supervisor, events } = await supervise(t, 'die-first:100');
  assert.equal(await supervisor.start(), 'https://fake-1.trycloudflare.com');
  const deadline = Date.now() + 5000;
  while (!events.some((event) => event.state === 'up') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(events[0].state, 'restarting');
  assert.deepEqual(
    { state: events[1].state, url: events[1].url },
    { state: 'up', url: 'https://fake-2.trycloudflare.com' },
  );
  await supervisor.stop();
});

test('supervisor kills a tunnel that ignores SIGTERM', async (t) => {
  const { supervisor, stateDir } = await supervise(t, 'ignore-sigterm');
  await supervisor.start();
  const { pid } = JSON.parse(await fs.readFile(path.join(stateDir, 'run-1.json'), 'utf8'));
  const started = Date.now();
  await supervisor.stop();
  assert(Date.now() - started >= 250, 'waited for SIGTERM first');
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('a missing tunnel binary gets install advice for the platform', async () => {
  const missing = { ...cloudflare, binary: 'paperplane-test-no-such-binary' };
  const options = { env: { PATH: '' } };
  await assert.rejects(resolveBinary(missing, {}, { ...options, platform: 'darwin' }), /`brew install cloudflared`, or set transport\.cloudflare\.bin/);
  await assert.rejects(resolveBinary(missing, {}, { ...options, platform: 'linux' }), /github\.com\/cloudflare\/cloudflared\/releases/);
  await assert.rejects(resolveBinary({ ...ngrok, binary: 'paperplane-test-no-such-binary' }, {}, { ...options, platform: 'linux' }), /ngrok\.com\/download/);
  await assert.rejects(resolveBinary(cloudflare, { bin: '/nonexistent/cloudflared' }), /isn't an executable file/);
});

test("a restarted tunnel that never connects is restarted again, and that doesn't count toward giving up", async (t) => {
  const { supervisor, events } = await supervise(t, 'die-first-then-hang:50', {
    backoff: { baseMs: 20, maxMs: 40, stableMs: 60_000, maxFailures: 2, killAfterMs: 200, readyTimeoutMs: 150 },
  });
  await supervisor.start();
  const deadline = Date.now() + 5000;
  while (events.filter((event) => /didn't connect/.test(event.error ?? '')).length < 3 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const stalls = events.filter((event) => /didn't connect within/.test(event.error ?? ''));
  assert(stalls.length >= 3, `expected repeated restarts, got ${JSON.stringify(events)}`);
  assert(!events.some((event) => event.gaveUp), 'stalls alone never give up, even past maxFailures');
  await supervisor.stop();
});
