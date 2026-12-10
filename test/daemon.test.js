import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import test from 'node:test';
import { isLocalUrl, readServerState, trimLog } from '../src/daemon.js';
import { writeJson } from '../src/json-store.js';
import { makeHome, startHttp } from './helpers.js';

test('every loopback spelling counts as local, other addresses do not', () => {
  for (const url of [
    'http://localhost:3232',
    'http://localhost.:3232',
    'http://app.localhost:3232',
    'http://127.0.0.1:3232',
    'http://127.0.0.2:3232',
    'http://[::1]:3232',
    'http://[::ffff:127.0.0.1]:3232',
    'http://0.0.0.0:3232',
  ]) {
    assert.equal(isLocalUrl(url), true, url);
  }
  for (const url of ['https://files.example.com', 'http://192.168.1.5:3232', 'http://[::ffff:192.168.1.5]:3232', 'http://100.64.0.1:3232']) {
    assert.equal(isLocalUrl(url), false, url);
  }
});

// pid 1 exists but belongs to root, so signalling it fails with EPERM, as it does for a server
// started outside an agent's sandbox.
test("a server this process isn't allowed to signal is kept if it answers health checks", { skip: process.getuid?.() === 0 && 'root can signal pid 1' }, async (t) => {
  const { p } = await makeHome();
  await fs.mkdir(p.home, { recursive: true });
  const health = http.createServer((req, res) => res.end(JSON.stringify({ ok: true, instance: 'abc123' })));
  const base = await startHttp(t, health);
  const port = Number(new URL(base).port);
  const state = { instance: 'abc123', pid: 1, processGroup: true, host: '127.0.0.1', port, transport: { name: 'none' } };

  await writeJson(p.serverState, state);
  assert.equal((await readServerState(p)).running, true);
  await fs.access(p.serverState);

  await writeJson(p.serverState, { ...state, instance: 'someone-else' });
  assert.equal((await readServerState(p)).running, false, "a different instance on that port isn't ours");
  await assert.rejects(fs.access(p.serverState), { code: 'ENOENT' });
});

test('trimLog empties a log that is still open for appending and keeps the old part in .1', async () => {
  const { p } = await makeHome();
  await fs.mkdir(p.home, { recursive: true });
  const log = await fs.open(p.serverLog, 'a', 0o600);
  try {
    await log.write('old line\n'.repeat(50));
    assert.equal(await trimLog(p.serverLog, 1000), false, 'under the limit, nothing happens');
    assert.equal(await trimLog(p.serverLog, 100), true);

    await log.write('new line\n');
    assert.equal(await fs.readFile(p.serverLog, 'utf8'), 'new line\n', 'the open handle writes on from the start');
    assert.equal(await fs.readFile(`${p.serverLog}.1`, 'utf8'), 'old line\n'.repeat(50));
    assert.equal((await fs.stat(`${p.serverLog}.1`)).mode & 0o777, 0o600, 'the old part stays private');
  } finally {
    await log.close();
  }
});

test('overlapping JSON writes to one file in one process all succeed', async () => {
  const { p } = await makeHome();
  const file = `${p.home}/state.json`;
  await Promise.all(Array.from({ length: 25 }, (_, n) => writeJson(file, { n })));
  assert.equal(typeof JSON.parse(await fs.readFile(file, 'utf8')).n, 'number');
  assert.deepEqual((await fs.readdir(p.home)).filter((name) => name.endsWith('.tmp')), []);
});
