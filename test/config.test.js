import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import test from 'node:test';
import { loadConfig, maskSecret, parseSettingValue, SETTINGS, setConfigValue, unsetConfigValue } from '../src/config.js';
import { makeHome } from './helpers.js';

test('defaults apply until a setting is stored, and unset brings them back', async () => {
  const { p } = await makeHome();
  const defaults = await loadConfig(p);
  assert.equal(defaults['expiration.default'], '12h');
  assert.equal(defaults['cleanup.grace'], '24h');
  assert.equal(defaults['links.tokenLength'], 8);
  assert.equal(defaults['links.extension'], true);
  assert.equal(defaults['links.disposition'], 'inline');
  assert.equal(defaults['server.autostart'], false);
  assert.equal(defaults['server.transport'], 'none');
  assert.equal(defaults['server.host'], '127.0.0.1');
  assert.equal(defaults['send.textbelt.key'], 'textbelt');

  await fs.mkdir(p.home, { recursive: true });
  assert.equal(await setConfigValue(p, 'server.port', '4000'), 4000);
  assert.equal(await setConfigValue(p, 'transport.cloudflare.hostname', 'https://Files.Example.com/'), 'files.example.com');
  assert.deepEqual(JSON.parse(await fs.readFile(p.config, 'utf8')), {
    server: { port: 4000 },
    transport: { cloudflare: { hostname: 'files.example.com' } },
  });
  assert.equal((await fs.stat(p.config)).mode & 0o777, 0o600);

  assert.equal(await unsetConfigValue(p, 'transport.cloudflare.hostname'), true);
  assert.equal(await unsetConfigValue(p, 'transport.cloudflare.hostname'), false);
  assert.deepEqual(JSON.parse(await fs.readFile(p.config, 'utf8')), { server: { port: 4000 } }, 'empty parents are removed');
});

test('values are validated by type', () => {
  assert.equal(parseSettingValue('expiration.default', '7D'), '7d');
  assert.equal(parseSettingValue('expiration.default', 'never'), 'never');
  assert.throws(() => parseSettingValue('cleanup.grace', 'never'), /duration/);
  assert.throws(() => parseSettingValue('server.transport', 'carrier-pigeon'), /one of: none, cloudflare, ngrok/);
  assert.throws(() => parseSettingValue('server.port', '70000'), /port/);
  assert.equal(parseSettingValue('clipboard', 'off'), false);
  assert.equal(parseSettingValue('links.tokenLength', '12'), 12);
  assert.equal(parseSettingValue('links.extension', 'false'), false);
  assert.equal(parseSettingValue('links.disposition', 'download'), 'download');
  assert.throws(() => parseSettingValue('links.disposition', 'attachment'), /one of: inline, download/);
  assert.equal(parseSettingValue('server.autostart', 'on'), true);
  assert.throws(() => parseSettingValue('send.to', 'me@example.com', { 'send.backend': 'textbelt' }), /textbelt sends text messages/);
  for (const bad of ['7', '33', '8.5', 'abc', '']) {
    assert.throws(() => parseSettingValue('links.tokenLength', bad), /whole number from 8 to 32/, bad);
  }
  assert.equal(parseSettingValue('server.publicUrl', 'https://files.example.com/'), 'https://files.example.com');
  assert.throws(() => parseSettingValue('server.publicUrl', 'https://files.example.com/sub'), /no path/);
  assert.throws(() => parseSettingValue('send.to', 'not a phone', { 'send.backend': 'textbelt' }), /phone number/);
  assert.throws(() => parseSettingValue('nope.key', 'x'), /Unknown setting/);
});

test('transports and send backends contribute their own settings', () => {
  for (const key of ['transport.cloudflare.token', 'transport.ngrok.authtoken', 'transport.ngrok.domain', 'send.textbelt.key']) {
    assert(SETTINGS[key], key);
  }
  assert.equal(SETTINGS['transport.cloudflare.token'].secret, true);
  assert.equal(maskSecret('abcdefghijkl'), '••••ijkl');
  assert.equal(maskSecret('short'), '••••');
});
