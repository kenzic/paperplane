import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { setPassword, verifyPassword } from '../src/auth.js';
import { addFiles } from '../src/import.js';
import { entryFile, mutateManifest, urlPath } from '../src/manifest.js';
import { contentDisposition, createServer, parseRange } from '../src/server.js';
import { abortAfterFirstChunk, basicAuth, makeHome, request, startHttp, TEST_CONFIG, writeSource } from './helpers.js';

const AUTH = basicAuth('user', 'secret');

// A home with a password, one linked file, and a running server.
async function serve(t, name, contents, { access } = {}) {
  const { root, p } = await makeHome();
  const [{ entry }] = await addFiles(p, TEST_CONFIG, [await writeSource(root, name, contents)], { access });
  await setPassword('secret', p.auth);
  const base = await startHttp(t, createServer({ p, instance: 'test-instance' }));
  return { p, entry, base, url: `${base}${urlPath(entry)}` };
}

test('password links need Basic Auth with any username, and expired links return 410', async (t) => {
  const { p, entry, url, base } = await serve(t, 'hello.txt', 'hello world');

  const missing = await request(url);
  assert.equal(missing.status, 401);
  assert.match(missing.headers['www-authenticate'], /Basic realm="Paperplane"/);
  assert.equal(missing.headers['cache-control'], 'no-store', 'even errors must not be cached by a CDN');
  assert.equal((await request(url, basicAuth('user', 'wrong'))).status, 401);

  const ok = await request(url, AUTH);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'hello world');
  assert.equal(ok.headers['cache-control'], 'no-store');
  assert.equal((await request(url, basicAuth('', 'secret'))).status, 200, 'an empty username works');

  await mutateManifest(p, (manifest) => {
    manifest.entries[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  });
  const expired = await request(url, AUTH);
  assert.equal(expired.status, 410);
  assert.equal((await request(`${base}/${entry.token}x.txt`, AUTH)).status, 404);
});

test('unknown paths get the same 401 as password links, so links cannot be probed', async (t) => {
  const { url, base } = await serve(t, 'hello.txt', 'hello world');
  assert.equal((await request(url)).status, 401);
  assert.equal((await request(`${base}/AAAAAAAAAAAAAAAAAAAAAA.txt`)).status, 401);
});

test('public links open without a password until they expire', async (t) => {
  const { p, url } = await serve(t, 'photo.jpg', 'jpeg-bytes', { access: 'public' });

  const ok = await request(url);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'jpeg-bytes');
  assert.equal(ok.headers['content-type'], 'image/jpeg');

  await mutateManifest(p, (manifest) => {
    manifest.entries[0].expiresAt = new Date(Date.now() - 1000).toISOString();
  });
  assert.equal((await request(url)).status, 410);
});

test('health reports the instance, and robots and favicon skip auth', async (t) => {
  const { base } = await serve(t, 'hello.txt', 'hi');
  const health = await request(`${base}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(JSON.parse(health.body), { ok: true, instance: 'test-instance' });
  assert.match((await request(`${base}/robots.txt`)).body, /Disallow: \//);
  assert.equal((await request(`${base}/favicon.ico`)).status, 404);
  assert.equal((await request(`${base}/health`, {}, 'POST')).status, 405);
});

test('a request target that cannot be parsed gets a 400 and is not logged', async (t) => {
  const { base } = await serve(t, 'hello.txt', 'hi');
  const errors = [];
  const originalError = console.error;
  console.error = (error) => errors.push(error);
  try {
    const bad = await request(`${base}//[`);
    assert.equal(bad.status, 400);
    assert.equal(bad.headers['cache-control'], 'no-store');
    assert.deepEqual(errors, [], 'no login is needed to send these, so they must not grow the log');
  } finally {
    console.error = originalError;
  }
});

test('files without a usable extension get reachable URLs', async (t) => {
  const { entry, url } = await serve(t, 'Notes v1.2 draft', 'notes');
  assert.equal(urlPath(entry), `/${entry.token}`);
  const ok = await request(url, AUTH);
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'notes');
});

test('server serves byte ranges for video playback', async (t) => {
  const { url } = await serve(t, 'clip.mp4', '0123456789');

  const full = await request(url, AUTH);
  assert.equal(full.status, 200);
  assert.equal(full.headers['accept-ranges'], 'bytes');
  assert.equal(full.headers['content-type'], 'video/mp4');
  assert.equal(full.body, '0123456789');

  const middle = await request(url, { ...AUTH, Range: 'bytes=2-5' });
  assert.equal(middle.status, 206);
  assert.equal(middle.body, '2345');
  assert.equal(middle.headers['content-range'], 'bytes 2-5/10');
  assert.equal(middle.headers['content-length'], '4');

  assert.equal((await request(url, { ...AUTH, Range: 'bytes=7-' })).body, '789');
  assert.equal((await request(url, { ...AUTH, Range: 'bytes=-3' })).body, '789');

  const beyond = await request(url, { ...AUTH, Range: 'bytes=20-' });
  assert.equal(beyond.status, 416);
  assert.equal(beyond.headers['content-range'], 'bytes */10');

  const multiple = await request(url, { ...AUTH, Range: 'bytes=0-1,4-5' });
  assert.equal(multiple.status, 200);
  assert.equal(multiple.body, '0123456789');

  const head = await request(url, { ...AUTH, Range: 'bytes=0-3' }, 'HEAD');
  assert.equal(head.status, 206);
  assert.equal(head.headers['content-length'], '4');
  assert.equal(head.body, '');

  const unchanged = await request(url, { ...AUTH, Range: 'bytes=0-1', 'If-Range': full.headers['last-modified'] });
  assert.equal(unchanged.status, 206);
  const changed = await request(url, { ...AUTH, Range: 'bytes=0-1', 'If-Range': 'Thu, 01 Jan 2015 00:00:00 GMT' });
  assert.equal(changed.status, 200);
});

test('range parser handles suffixes, clamping, and invalid ranges', () => {
  assert.deepEqual(parseRange('bytes=0-999', 10), { start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=-20', 10), { start: 0, end: 9 });
  assert.equal(parseRange('bytes=5-2', 10), null);
  assert.equal(parseRange('items=0-1', 10), null);
  assert.equal(parseRange('bytes=-', 10), null);
  assert.equal(parseRange('bytes=-0', 10), 'unsatisfiable');
  assert.equal(parseRange('bytes=0-', 0), 'unsatisfiable');
});

test('non-ASCII file names are sent with an RFC 5987 fallback', async (t) => {
  const { url } = await serve(t, 'résumé "final".pdf', 'pdf-data');
  const ok = await request(url, AUTH);
  assert.equal(ok.status, 200);
  assert.equal(
    ok.headers['content-disposition'],
    `inline; filename="resume _final_.pdf"; filename*=UTF-8''r%C3%A9sum%C3%A9%20%22final%22.pdf`,
  );
  assert.equal(contentDisposition('日本.txt'), `inline; filename="__.txt"; filename*=UTF-8''%E6%97%A5%E6%9C%AC.txt`);
  assert.equal(contentDisposition("it's (1).txt"), `inline; filename="it's (1).txt"; filename*=UTF-8''it%27s%20%281%29.txt`);
});

test('server survives an unreadable file', { skip: process.getuid?.() === 0 && 'root can read any file' }, async (t) => {
  const { p, entry, url } = await serve(t, 'locked.txt', 'secret');
  const file = entryFile(p, entry);
  await fs.chmod(file, 0o000);
  t.after(() => fs.chmod(file, 0o600));
  const errors = [];
  const originalError = console.error;
  console.error = (error) => errors.push(error);
  try {
    assert.equal((await request(url, AUTH)).status, 500);
    assert.equal(errors[0]?.code, 'EACCES');
  } finally {
    console.error = originalError;
  }
});

test('aborted downloads release their file handles', async (t) => {
  const { url } = await serve(t, 'big.bin', Buffer.alloc(16 * 1024 * 1024));
  const openFiles = async () => (await fs.readdir('/dev/fd')).length;
  const baseline = await openFiles();

  for (let index = 0; index < 5; index += 1) {
    await abortAfterFirstChunk(url, AUTH);
  }
  const deadline = Date.now() + 2000;
  while ((await openFiles()) > baseline && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.equal(await openFiles(), baseline);
});

test('a client is blocked after repeated failed logins', async (t) => {
  const { url } = await serve(t, 'hello.txt', 'hello world');
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (message) => warnings.push(message);
  try {
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.equal((await request(url, basicAuth('user', 'wrong'))).status, 401);
    }
    assert.equal((await request(url, AUTH)).status, 200, 'a success resets the count');
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      assert.equal((await request(url, basicAuth('user', 'wrong'))).status, 401);
    }
    const blocked = await request(url, basicAuth('user', 'wrong'));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.headers['retry-after'], '60');
    assert.match(warnings[0], /Blocking 127\.0\.0\.1 for 60s/);
    assert.equal((await request(url, AUTH)).status, 429, 'the right password is refused while blocked');
  } finally {
    console.warn = originalWarn;
  }
});

test('rotating the password invalidates remembered logins', async () => {
  const { p } = await makeHome();
  await fs.mkdir(p.home, { recursive: true });
  await setPassword('first', p.auth);
  assert.equal((await verifyPassword('first', p.auth)).ok, true);
  assert.equal((await verifyPassword('first', p.auth)).ok, true);
  await setPassword('second', p.auth);
  assert.equal((await verifyPassword('first', p.auth)).ok, false);
  assert.equal((await verifyPassword('second', p.auth)).ok, true);
});

test('a burst of parallel guesses gets only the failure budget of checks', async (t) => {
  const { url } = await serve(t, 'hello.txt', 'hello world');
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    // 19 wrong guesses at once, then the right password while they're still being checked. If
    // they were all checked in parallel, no failure would be counted yet and it would get in.
    const wrong = Array.from({ length: 19 }, () => request(url, basicAuth('user', 'wrong')));
    await new Promise((resolve) => setTimeout(resolve, 20));
    const right = request(url, AUTH);
    const statuses = (await Promise.all(wrong)).map((response) => response.status);

    assert.equal(statuses.filter((status) => status === 401).length, 4);
    assert.equal(statuses.filter((status) => status === 429).length, 15);
    assert.equal((await right).status, 429, 'the right password arrived after the budget ran out');
  } finally {
    console.warn = originalWarn;
  }
});

test('download links are sent as attachments, and links without an extension keep the right type', async (t) => {
  const { root, p } = await makeHome();
  const config = { ...TEST_CONFIG, 'links.extension': false };
  const [{ entry: pdf }] = await addFiles(p, config, [await writeSource(root, 'report.pdf', 'pdf-data')], { disposition: 'download' });
  const [{ entry: txt }] = await addFiles(p, config, [await writeSource(root, 'notes.txt', 'notes')]);
  await setPassword('secret', p.auth);
  const base = await startHttp(t, createServer({ p, instance: 'test-instance' }));

  const download = await request(`${base}/${pdf.token}`, AUTH);
  assert.equal(download.status, 200);
  assert.equal(download.headers['content-type'], 'application/pdf');
  assert.match(download.headers['content-disposition'], /^attachment; filename="report\.pdf"/);

  const inline = await request(`${base}/${txt.token}`, AUTH);
  assert.equal(inline.body, 'notes');
  assert.equal(inline.headers['content-type'], 'text/plain; charset=utf-8');
  assert.match(inline.headers['content-disposition'], /^inline; /);
  assert.equal((await request(`${base}/${txt.token}.txt`, AUTH)).status, 404, 'the URL is exactly what add printed');
});
