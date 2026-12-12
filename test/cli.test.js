import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { cli, makeHome, writeSource } from './helpers.js';

test('add, ls, expire, and rm work end to end with --json', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'report.pdf', 'pdf-data');

  const added = await cli(p, ['add', source, '--expires', '2d', '--json']);
  assert.equal(added.code, 0, added.stdout + added.stderr);
  const [link] = added.json.links;
  assert.equal(link.name, 'report.pdf');
  assert.equal(link.access, 'password');
  assert.match(link.url, /^http:\/\/127\.0\.0\.1:3232\/[A-Za-z0-9]{8}\.pdf$/);
  assert.equal(added.json.serverRunning, false);
  assert.match(added.json.warnings.join(' '), /server isn't running/);
  assert.match(added.json.warnings.join(' '), /No password is set/);

  const listed = await cli(p, ['ls', '--json']);
  assert.deepEqual(listed.json.links.map((l) => l.path), [link.path]);

  const expired = await cli(p, ['expire', link.path, 'now', '--json']);
  assert.equal(expired.json.link.expired, true);
  assert.equal((await cli(p, ['ls', '--json'])).json.hiddenExpired, 1);
  assert.equal((await cli(p, ['ls', '--all', '--json'])).json.links.length, 1);

  const human = await cli(p, ['ls']);
  assert.match(human.stdout, /1 expired link hidden/);

  const removed = await cli(p, ['rm', 'report.pdf', '--json']);
  assert.deepEqual(removed.json.removed.map((l) => l.path), [link.path]);
  assert.deepEqual(await fs.readdir(p.files), []);
  assert.equal(await fs.readFile(source, 'utf8'), 'pdf-data', 'the original is untouched');
});

test('errors are reported as JSON with --json and as text otherwise', async () => {
  const { p } = await makeHome();
  const json = await cli(p, ['rm', 'nothing.pdf', '--json']);
  assert.equal(json.code, 1);
  assert.deepEqual(json.json, { ok: false, error: 'No link found for nothing.pdf.' });

  const text = await cli(p, ['add', '/definitely/not/here.txt']);
  assert.equal(text.code, 1);
  assert.match(text.stderr, /No such file/);
  assert.equal((await cli(p, ['bogus'])).code, 1);
});

test('parallel adds all land, with no leftovers', async () => {
  const { root, p } = await makeHome();
  const sources = await Promise.all(Array.from({ length: 8 }, (_, i) => writeSource(root, `file-${i}.txt`, `contents ${i}`)));
  const results = await Promise.all(sources.map((source) => cli(p, ['add', source, '--json'])));
  for (const result of results) {
    assert.equal(result.code, 0, result.stdout + result.stderr);
  }
  const listed = await cli(p, ['ls', '--json']);
  assert.equal(listed.json.links.length, 8);
  const dirs = await fs.readdir(p.files);
  assert.equal(dirs.length, 8);
  assert(dirs.every((name) => !name.startsWith('.')));
  await assert.rejects(fs.access(p.linksLock), { code: 'ENOENT' });
});

test('commands clean up expired links once the grace period passes', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'old.txt', 'old');
  await cli(p, ['add', source, '--expires', 'now', '--no-clipboard']);
  await cli(p, ['config', 'set', 'cleanup.grace', '0m']);

  const listed = await cli(p, ['ls', '--all', '--json']);
  assert.match(listed.stderr, /Cleanup: deleted 1 expired link/);
  assert.deepEqual(listed.json.links, []);
  assert.deepEqual(await fs.readdir(p.files), []);
});

test('config get masks secrets, set validates, and unset restores defaults', async () => {
  const { p } = await makeHome();
  assert.equal((await cli(p, ['config', 'set', 'send.textbelt.key', 'abcdef123456'])).code, 0);
  assert.equal((await cli(p, ['config', 'get', 'send.textbelt.key'])).stdout.trim(), '••••3456');
  assert.equal((await cli(p, ['config', 'get', 'send.textbelt.key', '--reveal'])).stdout.trim(), 'abcdef123456');

  const all = await cli(p, ['config', 'get', '--json']);
  assert.equal(all.json.settings['expiration.default'], '12h');
  assert.equal(all.json.settings['send.textbelt.key'], '••••3456');

  const bad = await cli(p, ['config', 'set', 'server.transport', 'pigeon']);
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /must be one of/);

  // Secrets can come from stdin, so they stay out of argv and shell history.
  assert.equal((await cli(p, ['config', 'set', 'send.textbelt.key', '-'], {}, { input: 'from-stdin-1234\n' })).code, 0);
  assert.equal((await cli(p, ['config', 'get', 'send.textbelt.key', '--reveal'])).stdout.trim(), 'from-stdin-1234');
  const noValue = await cli(p, ['config', 'set', 'send.textbelt.key']);
  assert.equal(noValue.code, 1);
  assert.match(noValue.stderr, /on stdin instead/, "without a terminal there's no prompt");
  assert.match((await cli(p, ['config', 'set', 'server.port'])).stderr, /Usage/, 'only secrets are prompted for');

  assert.equal((await cli(p, ['config', 'unset', 'send.textbelt.key'])).code, 0);
  assert.equal((await cli(p, ['config', 'get', 'send.textbelt.key', '--reveal'])).stdout.trim(), 'textbelt');
  assert.equal((await cli(p, ['config', 'get', 'server.publicUrl'])).code, 1, 'an unset key with no default exits 1');
});

test('send refuses before copying when it cannot deliver a reachable link', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'a.txt', 'a');

  const noRecipient = await cli(p, ['add', source, '--send']);
  assert.match(noRecipient.stderr, /config set send\.to/);

  await cli(p, ['config', 'set', 'send.to', '+15551234567']);
  const localOnly = await cli(p, ['add', source, '--send']);
  assert.equal(localOnly.code, 1);
  assert.match(localOnly.stderr, /only works on this computer/);
  assert.equal((await cli(p, ['ls', '--json'])).json.links.length, 0, 'nothing was added');

  await cli(p, ['config', 'set', 'server.transport', 'cloudflare']);
  const unknownUrl = await cli(p, ['add', source, '--send']);
  assert.match(unknownUrl.stderr, /no public URL to send yet/);
});

test('password set works non-interactively and skill install writes the skill', async () => {
  const { root, p } = await makeHome();
  assert.equal((await cli(p, ['password', 'set'], { PAPERPLANE_PASSWORD: 'secret' })).code, 0);
  const auth = JSON.parse(await fs.readFile(p.auth, 'utf8'));
  assert.equal(auth.algorithm, 'scrypt');

  const dir = path.join(root, 'skills');
  const installed = await cli(p, ['skill', 'install', '--dir', dir, '--json']);
  assert.equal(installed.code, 0, installed.stdout);
  const skill = await fs.readFile(path.join(dir, 'paperplane', 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: paperplane\n/);
});

test('add --download marks the link, and --download with --inline is refused', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'report.pdf', 'pdf');

  const both = await cli(p, ['add', source, '--download', '--inline', '--json']);
  assert.equal(both.code, 1);
  assert.match(both.json.error, /--download or --inline, not both/);

  const added = await cli(p, ['add', source, '--download', '--json']);
  assert.equal(added.json.links[0].disposition, 'download');
  assert.match((await cli(p, ['ls'])).stdout, /password, download/);
});
