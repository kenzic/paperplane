import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { tryWithLock, withLock } from '../src/lock.js';
import { makeHome } from './helpers.js';

const LOCK_MODULE = fileURLToPath(new URL('../src/lock.js', import.meta.url));

test('concurrent processes never lose an update made under the lock', async () => {
  const { root } = await makeHome();
  const counter = path.join(root, 'counter.json');
  const lock = path.join(root, 'counter.lock');
  await fs.writeFile(counter, '0');

  const script = `
    import fs from 'node:fs/promises';
    import { withLock } from ${JSON.stringify(LOCK_MODULE)};
    for (let i = 0; i < 5; i += 1) {
      await withLock(${JSON.stringify(lock)}, async () => {
        const value = Number(await fs.readFile(${JSON.stringify(counter)}, 'utf8'));
        await new Promise((resolve) => setTimeout(resolve, 2));
        await fs.writeFile(${JSON.stringify(counter)}, String(value + 1));
      });
    }`;
  await Promise.all(
    Array.from(
      { length: 10 },
      () =>
        new Promise((resolve, reject) => {
          execFile(process.execPath, ['--input-type=module', '-e', script], (error) => (error ? reject(error) : resolve()));
        }),
    ),
  );

  assert.equal(await fs.readFile(counter, 'utf8'), '50');
  await assert.rejects(fs.access(lock), { code: 'ENOENT' }, 'the lock is released');
});

test('a lock left by a dead process is taken over', async () => {
  const { root } = await makeHome();
  const lock = path.join(root, 'stale.lock');
  const dead = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout.toString();
  await fs.writeFile(lock, JSON.stringify({ pid: Number(dead), token: 'old', acquiredAt: Date.now() }));

  assert.equal(await withLock(lock, async () => 'ran', { timeoutMs: 1000 }), 'ran');
});

test('a held lock times out, and tryWithLock skips instead of waiting', async () => {
  const { root } = await makeHome();
  const lock = path.join(root, 'busy.lock');
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: 'someone-else', command: 'add', acquiredAt: Date.now() }));

  await assert.rejects(withLock(lock, async () => {}, { timeoutMs: 100 }), {
    code: 'ELOCKBUSY',
    message: /held by pid \d+ \(paperplane add\)/,
  });
  assert.deepEqual(await tryWithLock(lock, async () => 'ran'), { acquired: false });
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'someone-else', "someone else's lock is left alone");
});

test("a lock whose owner is still running isn't taken over just for being old", async () => {
  const { root } = await makeHome();
  const lock = path.join(root, 'slow.lock');
  // Held for a minute by a live process (this one), like a server start waiting on its tunnel.
  await fs.writeFile(lock, JSON.stringify({ pid: process.pid, token: 'slow-owner', acquiredAt: Date.now() - 60_000 }));

  await assert.rejects(withLock(lock, async () => {}, { timeoutMs: 200 }), { code: 'ELOCKBUSY' });
  assert.equal(JSON.parse(await fs.readFile(lock, 'utf8')).token, 'slow-owner');
  // Only past staleMs (10 minutes by default) is a live owner presumed wedged.
  assert.equal(await withLock(lock, async () => 'ran', { timeoutMs: 1000, staleMs: 30_000 }), 'ran');
});

test('an empty lock left by a crash mid-write is taken over once old', async () => {
  const { root } = await makeHome();
  const lock = path.join(root, 'empty.lock');
  await fs.writeFile(lock, '');
  const old = new Date(Date.now() - 60_000);
  await fs.utimes(lock, old, old);
  assert.equal(await withLock(lock, async () => 'ran', { timeoutMs: 1000 }), 'ran');
});
