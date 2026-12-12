import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMessage } from '../src/send/message.js';
import { BACKENDS, checkSendConfig, sendLinks } from '../src/send/index.js';
import { RECIPIENT_KINDS, recipientProblem } from '../src/send/recipients.js';
import textbelt from '../src/send/textbelt.js';
import { TEST_CONFIG } from './helpers.js';

const NOW = new Date('2026-06-24T12:00:00.000Z');
const entry = (name) => ({ name, expiresAt: '2026-06-25T00:00:00.000Z' });

test('one link makes a short text with the URL and a readable expiry', () => {
  const message = buildMessage([{ entry: entry('report.pdf'), url: 'https://x.example/AbC.pdf' }], NOW);
  assert.match(message.text, /^Paperplane: report\.pdf\nhttps:\/\/x\.example\/AbC\.pdf\nExpires in 12h \(.+\)$/);
  assert.equal(message.subject, 'Paperplane: report.pdf');
  assert.deepEqual(message.links, [{ name: 'report.pdf', url: 'https://x.example/AbC.pdf', expiresAt: '2026-06-25T00:00:00.000Z' }]);

  const several = buildMessage(
    [
      { entry: entry('a.pdf'), url: 'https://x.example/A.pdf' },
      { entry: entry('b.pdf'), url: 'https://x.example/B.pdf' },
    ],
    NOW,
  );
  assert.match(several.text, /^Paperplane: 2 files\na\.pdf: https:\/\/x\.example\/A\.pdf \(expires in 12h/);
});

test('textbelt posts the phone, message, and key, and reports failures', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) });
    return { status: 200, json: async () => ({ success: true, textId: '42', quotaRemaining: 9 }) };
  };
  const result = await textbelt.send({ to: '+15551234567', text: 'hi' }, { key: 'k' }, { fetch });
  assert.deepEqual(result, { id: '42', detail: 'quota remaining: 9' });
  assert.equal(calls[0].url, 'https://textbelt.com/text');
  assert.equal(calls[0].body.get('phone'), '+15551234567');
  assert.equal(calls[0].body.get('message'), 'hi');
  assert.equal(calls[0].body.get('key'), 'k');

  const failing = async () => ({ status: 200, json: async () => ({ success: false, error: 'Out of quota' }) });
  await assert.rejects(textbelt.send({ to: '+15551234567', text: 'hi' }, {}, { fetch: failing }), /Text failed: Out of quota/);
  const broken = async () => ({ status: 502, json: async () => JSON.parse('<html>') });
  await assert.rejects(textbelt.send({ to: '+15551234567', text: 'hi' }, {}, { fetch: broken }), /HTTP 502/);
});

test('send only goes to the configured recipient, which must be valid for the backend', async () => {
  assert.throws(() => checkSendConfig(TEST_CONFIG), /config set send\.to/);
  assert.throws(() => checkSendConfig({ ...TEST_CONFIG, 'send.to': 'me@example.com' }), /Invalid send\.to \(me@example\.com\): textbelt sends text messages, so use a phone number/);
  assert.throws(() => checkSendConfig({ ...TEST_CONFIG, 'send.backend': 'pigeon', 'send.to': '+15551234567' }), /Unknown send backend/);
  assert.equal(checkSendConfig({ ...TEST_CONFIG, 'send.to': '(555) 123-4567' }).to, '(555) 123-4567');

  let body;
  const fetch = async (url, init) => {
    body = new URLSearchParams(init.body);
    return { status: 200, json: async () => ({ success: true, textId: '1', quotaRemaining: 0 }) };
  };
  const config = { ...TEST_CONFIG, 'send.to': '+15551234567', 'send.textbelt.key': 'paid-key' };
  const result = await sendLinks([{ entry: entry('a.pdf'), url: 'https://x.example/A.pdf' }], config, { fetch, now: NOW });
  assert.equal(result.backend, 'textbelt');
  assert.equal(result.to, '+15551234567');
  assert.equal(body.get('key'), 'paid-key');
  assert.match(body.get('message'), /https:\/\/x\.example\/A\.pdf/);
});

test('send.to takes what the backend sends to: a phone number or an email address', () => {
  const texter = { name: 'texter', recipient: 'phone' };
  const mailer = { name: 'mailer', recipient: 'email' };
  assert.equal(recipientProblem(texter, '+15551234567'), null);
  assert.match(recipientProblem(texter, 'me@example.com'), /texter sends text messages, so use a phone number/);
  for (const good of ['me@example.com', 'first.last+tag@mail.example.co.uk']) {
    assert.equal(recipientProblem(mailer, good), null, good);
  }
  for (const bad of ['+15551234567', 'me@example', 'a@b.com, c@d.com', 'me @example.com', '']) {
    assert.match(recipientProblem(mailer, bad), /mailer sends email, so use an email address/, bad);
  }

  const strict = { ...texter, validateRecipient: (to) => (to.startsWith('+') ? null : 'include the country code.') };
  assert.equal(recipientProblem(strict, '5551234567'), 'include the country code.', "a backend can narrow its kind's rule");
  for (const backend of Object.values(BACKENDS)) {
    assert(RECIPIENT_KINDS[backend.recipient], `${backend.name} declares a known recipient kind`);
  }
});
