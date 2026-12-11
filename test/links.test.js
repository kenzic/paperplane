import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { setPassword } from '../src/auth.js';
import { housekeeping } from '../src/housekeeping.js';
import { addFiles } from '../src/import.js';
import { entryFile, findEntries, loadManifest, mutateManifest, newToken, resolveTarget, urlPath } from '../src/manifest.js';
import { cli, makeHome, TEST_CONFIG, writeSource } from './helpers.js';

const HOUR = 60 * 60 * 1000;

test('add copies a file and links it with an 8-character token and the default expiry', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'report.pdf', 'pdf-data');
  const before = Date.now();

  const [{ entry, reused }] = await addFiles(p, TEST_CONFIG, [source]);
  assert.equal(reused, false);
  assert.match(entry.token, /^[A-Za-z0-9]{8}$/);
  assert.equal(urlPath(entry), `/${entry.token}.pdf`);
  assert.equal(entry.access, 'password');
  assert.equal(entry.name, 'report.pdf');
  const expiresAt = Date.parse(entry.expiresAt);
  assert(expiresAt >= before + 12 * HOUR && expiresAt <= Date.now() + 12 * HOUR);

  assert.equal(await fs.readFile(entryFile(p, entry), 'utf8'), 'pdf-data');
  await fs.writeFile(source, 'changed later');
  assert.equal(await fs.readFile(entryFile(p, entry), 'utf8'), 'pdf-data', 'the link serves a snapshot');
  assert.deepEqual((await fs.readdir(p.files)).filter((name) => name.startsWith('.')), [], 'no staging leftovers');
});

test('add takes per-file expiry and access, and the global defaults otherwise', async () => {
  const { root, p } = await makeHome();
  const a = await writeSource(root, 'a.txt', 'a');
  const b = await writeSource(root, 'b.txt', 'b');

  const [{ entry: first }] = await addFiles(p, TEST_CONFIG, [a], { expires: 'never', access: 'public' });
  assert.equal(first.expiresAt, null);
  assert.equal(first.access, 'public');

  const config = { ...TEST_CONFIG, 'expiration.default': '2d', 'access.default': 'public' };
  const [{ entry: second }] = await addFiles(p, config, [b]);
  assert(Date.parse(second.expiresAt) > Date.now() + 47 * HOUR);
  assert.equal(second.access, 'public');
});

test('re-adding an unchanged file reuses its link; a changed file gets a new one', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'notes.txt', 'v1');
  const [{ entry: first }] = await addFiles(p, TEST_CONFIG, [source], { expires: '7d' });

  const [{ entry: again, reused }] = await addFiles(p, TEST_CONFIG, [source], { access: 'public' });
  assert.equal(reused, true);
  assert.equal(again.token, first.token);
  assert.equal(again.expiresAt, first.expiresAt, 'a later expiry is kept when --expires is not given');
  assert.equal(again.access, 'public');

  await mutateManifest(p, (manifest) => {
    manifest.entries[0].expiresAt = new Date(Date.now() - HOUR).toISOString();
  });
  const [{ entry: revived }] = await addFiles(p, TEST_CONFIG, [source]);
  assert.equal(revived.token, first.token);
  assert(Date.parse(revived.expiresAt) > Date.now() + 11 * HOUR, 'an expired link is revived');

  await fs.writeFile(source, 'v2, a bit longer');
  const [{ entry: changed, reused: reusedChanged }] = await addFiles(p, TEST_CONFIG, [source]);
  assert.equal(reusedChanged, false);
  assert.notEqual(changed.token, first.token);
});

test('add rejects bad input before copying anything', async () => {
  const { root, p } = await makeHome();
  const good = await writeSource(root, 'good.txt', 'ok');
  const hidden = await writeSource(root, '.env', 'SECRET=1');

  await assert.rejects(addFiles(p, TEST_CONFIG, [good, path.join(root, 'missing.txt')]), /No such file/);
  await assert.rejects(addFiles(p, TEST_CONFIG, [good, path.join(root, 'src')]), /is a folder/);
  await assert.rejects(addFiles(p, TEST_CONFIG, [hidden]), /hidden or system file/);
  await assert.rejects(addFiles(p, TEST_CONFIG, [good], { expires: 'whenever' }), /Can't read/);
  assert.equal((await loadManifest(p)).entries.length, 0);
});

test('add refuses a name it could not serve, and a link with one never blocks other commands', async () => {
  const { root, p } = await makeHome();
  const odd = await writeSource(root, 'back\\slash.txt', 'x');
  await assert.rejects(addFiles(p, TEST_CONFIG, [odd]), /name contains a backslash/);
  assert.equal((await loadManifest(p)).entries.length, 0);

  // A manifest that already holds such a link (an earlier version wrote them) must not stop
  // cleanup, which runs before every command, or the link could never be removed.
  const [{ entry }] = await addFiles(p, TEST_CONFIG, [await writeSource(root, 'fine.txt', 'y')]);
  await mutateManifest(p, (manifest) => {
    manifest.entries[0].name = 'back\\slash.txt';
  });
  const summary = await housekeeping(p, TEST_CONFIG);
  assert.equal(summary.missing.length, 0);
  assert.equal((await loadManifest(p)).entries.length, 1, 'the link is kept for rm, not dropped');

  assert.equal((await cli(p, ['ls', '--json'])).code, 0);
  const removed = await cli(p, ['rm', urlPath(entry), '--json']);
  assert.equal(removed.code, 0, removed.stdout);
  assert.deepEqual(await fs.readdir(p.files), []);
});

test("add refuses symlinks into hidden folders and Paperplane's own files", async () => {
  const { root, p } = await makeHome();
  const src = path.join(root, 'src');
  await fs.mkdir(path.join(src, '.ssh'), { recursive: true });
  const secret = await writeSource(root, path.join('.ssh', 'id_ed25519'), 'PRIVATE KEY');

  // The link's own name says nothing about where it leads.
  const disguised = path.join(src, 'report.pdf');
  await fs.symlink(secret, disguised);
  await assert.rejects(addFiles(p, TEST_CONFIG, [disguised]), /symlink that leads into a hidden folder/);
  await fs.symlink(path.join(src, '.ssh'), path.join(src, 'keys'));
  await assert.rejects(addFiles(p, TEST_CONFIG, [path.join(src, 'keys', 'id_ed25519')]), /leads into a hidden folder/);

  await setPassword('secret', p.auth);
  await assert.rejects(addFiles(p, TEST_CONFIG, [p.auth]), /Paperplane's own files/);
  const viaLink = path.join(src, 'notes.json');
  await fs.symlink(p.auth, viaLink);
  await assert.rejects(addFiles(p, TEST_CONFIG, [viaLink]), /Paperplane's own files/);
  assert.equal((await loadManifest(p)).entries.length, 0);

  // A hidden folder named outright is the caller's choice, and ordinary symlinks still work.
  const [{ entry: named }] = await addFiles(p, TEST_CONFIG, [secret]);
  assert.equal(named.name, 'id_ed25519');
  const plain = await writeSource(root, 'plain.txt', 'plain');
  await fs.symlink(plain, path.join(src, 'alias.txt'));
  const [{ entry: aliased }] = await addFiles(p, TEST_CONFIG, [path.join(src, 'alias.txt')]);
  assert.equal(aliased.name, 'plain.txt');
});

test('links are found by URL, path, token, original path, or name; ambiguous names are refused', async () => {
  const { root, p } = await makeHome();
  const one = await writeSource(root, 'résumé.pdf', 'one');
  await fs.mkdir(path.join(root, 'other'));
  const two = path.join(root, 'other', 'résumé.pdf');
  await fs.writeFile(two, 'two');
  const [{ entry }] = await addFiles(p, TEST_CONFIG, [one]);
  const manifest = await loadManifest(p);

  for (const target of [`https://x.example${urlPath(entry)}`, urlPath(entry), entry.token, entry.id, one]) {
    assert.equal(resolveTarget(manifest, target).id, entry.id, target);
  }
  // macOS may store names decomposed (NFD) while the terminal types them composed (NFC).
  assert.equal(findEntries(manifest, 'résumé.pdf'.normalize('NFD'))[0]?.id, entry.id);

  await addFiles(p, TEST_CONFIG, [two]);
  const both = await loadManifest(p);
  assert.throws(() => resolveTarget(both, 'résumé.pdf'), /matches 2 links/);
  assert.throws(() => resolveTarget(both, 'nope.pdf'), /No link found/);
});

test('housekeeping deletes links past the grace period, missing files, and leftovers', async () => {
  const { root, p } = await makeHome();
  const files = await Promise.all(['keep.txt', 'grace.txt', 'old.txt', 'gone.txt'].map((name) => writeSource(root, name, name)));
  const results = await addFiles(p, TEST_CONFIG, files);
  const [keep, grace, old, gone] = results.map(({ entry }) => entry);

  await mutateManifest(p, (manifest) => {
    manifest.entries.find((e) => e.id === grace.id).expiresAt = new Date(Date.now() - HOUR).toISOString();
    manifest.entries.find((e) => e.id === old.id).expiresAt = new Date(Date.now() - 25 * HOUR).toISOString();
  });
  await fs.rm(entryFile(p, gone));
  const orphan = path.join(p.files, '00000000-0000-4000-8000-000000000000');
  await fs.mkdir(orphan);
  const dead = Number(spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']).stdout);
  const abandoned = path.join(p.files, `.tmp-${dead}-x`);
  const inProgress = path.join(p.files, `.tmp-${process.ppid}-y`);
  await fs.mkdir(abandoned);
  await fs.mkdir(inProgress);

  const summary = await housekeeping(p, TEST_CONFIG);
  assert.deepEqual(summary.expired.map((e) => e.id), [old.id]);
  assert.deepEqual(summary.missing.map((e) => e.id), [gone.id]);
  assert.equal(summary.orphans, 1);

  const remaining = (await loadManifest(p)).entries.map((e) => e.id).sort();
  assert.deepEqual(remaining, [keep.id, grace.id].sort(), 'expired within the grace period is kept, so it can be revived');
  const left = (await fs.readdir(p.files)).sort();
  assert.deepEqual(left, [path.basename(inProgress), keep.id, grace.id].sort());
});

test('housekeeping never drops a link because its file is unreadable', { skip: process.getuid?.() === 0 && 'root reads everything' }, async (t) => {
  const { root, p } = await makeHome();
  const [{ entry }] = await addFiles(p, TEST_CONFIG, [await writeSource(root, 'locked.txt', 'x')]);
  const dir = path.dirname(entryFile(p, entry));
  await fs.chmod(dir, 0o000);
  t.after(() => fs.chmod(dir, 0o700));

  const summary = await housekeeping(p, TEST_CONFIG);
  assert.equal(summary.missing.length, 0);
  assert.equal((await loadManifest(p)).entries.length, 1);
});

test("a path that isn't a link's original file never falls back to the file name", async () => {
  const { root, p } = await makeHome();
  const [{ entry }] = await addFiles(p, TEST_CONFIG, [await writeSource(root, 'report.pdf', 'real')]);
  const manifest = await loadManifest(p);

  assert.deepEqual(findEntries(manifest, '/typo/report.pdf'), []);
  assert.deepEqual(findEntries(manifest, 'typo/report.pdf'), []);
  assert.throws(() => resolveTarget(manifest, '/typo/report.pdf'), /only matches the exact file that was added/);
  assert.equal(resolveTarget(manifest, 'report.pdf').id, entry.id, 'a bare name still matches');
  assert.throws(() => resolveTarget(manifest, 'https://x.example/nothing.pdf'), (error) => !/exact file/.test(error.message));
});

test('parallel adds of the same file share one link', async () => {
  const { root, p } = await makeHome();
  const source = await writeSource(root, 'same.txt', 'same');
  const results = await Promise.all([1, 2, 3, 4].map(() => addFiles(p, TEST_CONFIG, [source])));

  const tokens = new Set(results.map(([{ entry }]) => entry.token));
  assert.equal(tokens.size, 1);
  assert.equal((await loadManifest(p)).entries.length, 1);
  assert.equal((await fs.readdir(p.files)).length, 1, 'extra copies are cleaned up');
});

test('links.tokenLength sets the token length for new links; existing links keep theirs', async () => {
  const { root, p } = await makeHome();
  const a = await writeSource(root, 'a.txt', 'a');
  const b = await writeSource(root, 'b.txt', 'b');

  const [{ entry: short }] = await addFiles(p, TEST_CONFIG, [a]);
  const [{ entry: long }] = await addFiles(p, { ...TEST_CONFIG, 'links.tokenLength': 16 }, [b]);
  assert.match(short.token, /^[A-Za-z0-9]{8}$/);
  assert.match(long.token, /^[A-Za-z0-9]{16}$/);

  const [{ entry: reused }] = await addFiles(p, { ...TEST_CONFIG, 'links.tokenLength': 16 }, [a]);
  assert.equal(reused.token, short.token, 're-adding keeps the link and its URL');

  const manifest = await loadManifest(p);
  assert.deepEqual(findEntries(manifest, urlPath(short)).map((e) => e.id), [short.id]);
  assert.deepEqual(findEntries(manifest, urlPath(long)).map((e) => e.id), [long.id]);
});

test('newToken never repeats an existing token and ignores out-of-range lengths', (t) => {
  // The first 8 draws spell AAAAAAAA, which is taken; the next 8 spell BBBBBBBB.
  let draws = 0;
  t.mock.method(crypto, 'randomInt', () => (draws++ < 8 ? 0 : 1));
  assert.equal(newToken(8, [{ token: 'AAAAAAAA' }]), 'BBBBBBBB');
  t.mock.restoreAll();

  for (const bad of [4, 33, '12', undefined, null]) {
    assert.equal(newToken(bad).length, 8, String(bad));
  }
  assert.equal(newToken(32).length, 32);
});

test('links.extension and links.disposition shape new links; --download and --inline change a reused one', async () => {
  const { root, p } = await makeHome();
  const a = await writeSource(root, 'a.pdf', 'a');
  const b = await writeSource(root, 'b.pdf', 'b');

  const [{ entry: plain }] = await addFiles(p, { ...TEST_CONFIG, 'links.extension': false, 'links.disposition': 'download' }, [a]);
  assert.equal(urlPath(plain), `/${plain.token}`);
  assert.equal(plain.disposition, 'download');
  const [{ entry: other }] = await addFiles(p, TEST_CONFIG, [b], { disposition: 'download' });
  assert.equal(urlPath(other), `/${other.token}.pdf`);
  assert.equal(other.disposition, 'download');

  const [{ entry: switched }] = await addFiles(p, TEST_CONFIG, [a], { disposition: 'inline' });
  assert.equal(switched.id, plain.id);
  assert.equal(switched.disposition, 'inline');
  assert.equal(urlPath(switched), urlPath(plain), 'the URL stays the same');
  const [{ entry: kept }] = await addFiles(p, TEST_CONFIG, [b]);
  assert.equal(kept.disposition, 'download', 'without a flag, a reused link keeps its setting');

  const manifest = await loadManifest(p);
  for (const target of [plain.token, urlPath(plain), `https://x.example/${plain.token}`]) {
    assert.deepEqual(findEntries(manifest, target).map((e) => e.id), [plain.id], target);
  }
});
