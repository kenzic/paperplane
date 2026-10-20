import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setPassword } from '../src/auth.js';
import { loadLinks, parseExpirationInput, setEntryExpiration, syncFiles } from '../src/links.js';
import { createServer } from '../src/server.js';
import { buildLinkMessage, sendSms } from '../src/sms.js';

test('sync creates stable short URLs and removes deleted files', async () => {
  const root = await makeRoot();
  await fs.writeFile(path.join(root, 'files', 'report.pdf'), 'pdf-data');
  await fs.mkdir(path.join(root, 'files', 'nested'));
  await fs.writeFile(path.join(root, 'files', 'nested', 'note.txt'), 'note');

  const beforeSync = Date.now();
  const first = await syncFiles({ root });
  assert.equal(first.added, 2);
  assert.equal(first.manifest.entries.length, 2);
  assert(first.manifest.entries.find((entry) => entry.filePath === 'report.pdf').urlPath.endsWith('.pdf'));
  const reportEntry = first.manifest.entries.find((entry) => entry.filePath === 'report.pdf');
  const expiresAt = Date.parse(reportEntry.expiresAt);
  assert(expiresAt > beforeSync + 23 * 60 * 60 * 1000);
  assert(expiresAt < Date.now() + 25 * 60 * 60 * 1000);

  const reportUrl = reportEntry.urlPath;
  await fs.writeFile(path.join(root, 'files', 'new.csv'), 'a,b');
  await fs.rm(path.join(root, 'files', 'nested', 'note.txt'));

  const second = await syncFiles({ root });
  assert.equal(second.added, 1);
  assert.equal(second.kept, 1);
  assert.equal(second.removed, 1);
  assert.equal(second.manifest.entries.find((entry) => entry.filePath === 'report.pdf').urlPath, reportUrl);
  assert.equal(second.manifest.entries.find((entry) => entry.filePath === 'report.pdf').expiresAt, reportEntry.expiresAt);
  assert(!second.manifest.entries.some((entry) => entry.filePath === 'nested/note.txt'));
});

test('expiration can be changed by file path or short URL', async () => {
  const root = await makeRoot();
  await fs.writeFile(path.join(root, 'files', 'report.pdf'), 'pdf-data');
  const sync = await syncFiles({ root });
  const entry = sync.manifest.entries[0];

  const noExpiry = await setEntryExpiration('files/report.pdf', 'never', { root });
  assert.equal(noExpiry.expiresAt, null);

  const relative = await setEntryExpiration(entry.urlPath, '1h', { root });
  assert(Date.parse(relative.expiresAt) > Date.now());

  const manifest = await loadLinks({ root });
  assert.equal(manifest.entries[0].urlPath, entry.urlPath);
  assert.equal(manifest.entries[0].expiresAt, relative.expiresAt);
});

test('expiration parser accepts common manual values', () => {
  const now = new Date('2026-06-24T12:00:00.000Z');
  assert.equal(parseExpirationInput('now', now), '2026-06-24T12:00:00.000Z');
  assert.equal(parseExpirationInput('24h', now), '2026-06-25T12:00:00.000Z');
  assert.equal(parseExpirationInput('7d', now), '2026-07-01T12:00:00.000Z');
  assert.equal(parseExpirationInput('never', now), null);
  assert.equal(parseExpirationInput('2026-06-25T17:00:00-04:00', now), '2026-06-25T21:00:00.000Z');
});

test('server protects generated file URLs with Basic Auth', async () => {
  const root = await makeRoot();
  await fs.writeFile(path.join(root, 'files', 'hello.txt'), 'hello world');
  const sync = await syncFiles({ root });
  await setPassword('secret', { root });

  const server = createServer({ root, host: '127.0.0.1', port: 0 });
  await listen(server);
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  const urlPath = sync.manifest.entries[0].urlPath;

  const missing = await request(`${baseUrl}${urlPath}`);
  assert.equal(missing.status, 401);
  assert.match(missing.headers['www-authenticate'], /Basic realm="Paperplane"/);

  const wrong = await request(`${baseUrl}${urlPath}`, basicAuth('user', 'wrong'));
  assert.equal(wrong.status, 401);

  const ok = await request(`${baseUrl}${urlPath}`, basicAuth('user', 'secret'));
  assert.equal(ok.status, 200);
  assert.equal(ok.body, 'hello world');

  await setEntryExpiration(urlPath, 'now', { root });
  const expired = await request(`${baseUrl}${urlPath}`, basicAuth('user', 'secret'));
  assert.equal(expired.status, 410);
  assert.match(expired.body, /expired/);

  const unknown = await request(`${baseUrl}/missing.txt`, basicAuth('user', 'secret'));
  assert.equal(unknown.status, 404);

  await close(server);
});

test('link message includes the public URL and expiration', async () => {
  const root = await makeRoot();
  await fs.writeFile(path.join(root, 'files', 'report.pdf'), 'pdf-data');
  const { manifest } = await syncFiles({ root });
  const entry = manifest.entries[0];

  const message = buildLinkMessage(entry, { publicBaseUrl: 'https://paper.example.com' });
  assert.match(message, /^Paperplane: report\.pdf\n/);
  assert(message.includes(`https://paper.example.com${entry.urlPath}`));
  assert(message.includes(`Expires ${entry.expiresAt}`));
});

test('sendSms posts to Textbelt and reports failures', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) });
    return { status: 200, json: async () => ({ success: true, textId: '42', quotaRemaining: 9 }) };
  };

  const result = await sendSms({ to: '+15551234567', message: 'hi', key: 'k', fetchImpl });
  assert.deepEqual(result, { textId: '42', quotaRemaining: 9 });
  assert.equal(calls[0].url, 'https://textbelt.com/text');
  assert.equal(calls[0].body.get('phone'), '+15551234567');
  assert.equal(calls[0].body.get('message'), 'hi');
  assert.equal(calls[0].body.get('key'), 'k');

  const failing = async () => ({ status: 200, json: async () => ({ success: false, error: 'Out of quota' }) });
  await assert.rejects(
    sendSms({ to: '+15551234567', message: 'hi', key: 'k', fetchImpl: failing }),
    /Text failed: Out of quota/,
  );
});

async function makeRoot() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'paperplane-'));
  await fs.mkdir(path.join(root, 'files'));
  await fs.mkdir(path.join(root, 'data'));
  return root;
}

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
}

function close(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}

function basicAuth(username, password) {
  return {
    Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
  };
}

function request(url, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body,
        });
      });
    });
    req.on('error', reject);
  });
}
