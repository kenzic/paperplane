import assert from 'node:assert/strict';
import test from 'node:test';
import { clientAddress, clientKey, createLoginLimiter } from '../src/rate-limit.js';
import { resolveTrustProxy } from '../src/server-run.js';
import { getTransport } from '../src/transports/index.js';

const MINUTE = 60 * 1000;

function fakeClock() {
  let time = Date.parse('2026-06-24T12:00:00.000Z');
  return {
    now: () => time,
    advance: (ms) => {
      time += ms;
    },
  };
}

test('limiter blocks after five failures and doubles the block each time', () => {
  const clock = fakeClock();
  const limiter = createLoginLimiter({ now: clock.now });

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    assert.equal(limiter.recordFailure('1.2.3.4'), 0);
  }
  assert.equal(limiter.retryAfterMs('1.2.3.4'), 0);

  assert.equal(limiter.recordFailure('1.2.3.4'), MINUTE);
  assert.equal(limiter.retryAfterMs('1.2.3.4'), MINUTE);
  assert.equal(limiter.retryAfterMs('5.6.7.8'), 0, 'other clients are unaffected');

  clock.advance(MINUTE);
  assert.equal(limiter.retryAfterMs('1.2.3.4'), 0);
  assert.equal(limiter.recordFailure('1.2.3.4'), 2 * MINUTE);
  clock.advance(2 * MINUTE);
  assert.equal(limiter.recordFailure('1.2.3.4'), 4 * MINUTE);
});

test('limiter caps the block at an hour', () => {
  const clock = fakeClock();
  const limiter = createLoginLimiter({ now: clock.now });
  let blockedForMs = 0;
  for (let attempt = 1; attempt <= 20; attempt += 1) {
    blockedForMs = limiter.recordFailure('1.2.3.4');
  }
  assert.equal(blockedForMs, 60 * MINUTE);
});

test('limiter forgets failures after a quiet period, and on success', () => {
  const clock = fakeClock();
  const limiter = createLoginLimiter({ now: clock.now });

  for (let attempt = 1; attempt <= 4; attempt += 1) {
    limiter.recordFailure('1.2.3.4');
  }
  clock.advance(16 * MINUTE);
  assert.equal(limiter.recordFailure('1.2.3.4'), 0, 'the count restarted');

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    limiter.recordFailure('1.2.3.4');
  }
  limiter.recordSuccess('1.2.3.4');
  assert.equal(limiter.recordFailure('1.2.3.4'), 0);
});

test('limiter keeps escalating across a long block instead of forgetting it', () => {
  const clock = fakeClock();
  const limiter = createLoginLimiter({ now: clock.now, baseBlockMs: 30 * MINUTE });
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    limiter.recordFailure('1.2.3.4');
  }
  clock.advance(30 * MINUTE);
  assert.equal(limiter.recordFailure('1.2.3.4'), 60 * MINUTE);
});

test('limiter evicts the least recent clients past its cap', () => {
  const limiter = createLoginLimiter({ maxFailures: 1, maxClients: 2 });
  limiter.recordFailure('a');
  limiter.recordFailure('b');
  limiter.recordFailure('c');
  assert.equal(limiter.retryAfterMs('a'), 0);
  assert(limiter.retryAfterMs('b') > 0);
  assert(limiter.retryAfterMs('c') > 0);
});

test('client keys group IPv6 by /64 and unwrap IPv4-mapped addresses', () => {
  assert.equal(clientKey('203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(clientKey('2001:db8:1:2:aaaa:bbbb:cccc:dddd'), '2001:0db8:0001:0002::/64');
  assert.equal(clientKey('2001:DB8:1:2::9'), '2001:0db8:0001:0002::/64');
  assert.equal(clientKey('fe80::1%en0'), 'fe80:0000:0000:0000::/64');
  assert.equal(clientKey('::1'), '0000:0000:0000:0000::/64');
});

test('client address trusts X-Forwarded-For only when configured', () => {
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'x-forwarded-for': '6.6.6.6, 203.0.113.9' },
  };
  assert.equal(clientAddress(req), '127.0.0.1');
  assert.equal(clientAddress(req, { trustProxy: true }), '203.0.113.9', 'the proxy-added last hop, not a spoofable first one');
  assert.equal(clientAddress({ ...req, headers: {} }, { trustProxy: true }), '127.0.0.1');
});

test("client address uses Cloudflare's connecting IP only behind a Cloudflare tunnel", () => {
  const req = {
    socket: { remoteAddress: '127.0.0.1' },
    headers: { 'cf-connecting-ip': '198.51.100.7', 'x-forwarded-for': '6.6.6.6, 203.0.113.9' },
  };
  assert.equal(clientAddress(req, { trustProxy: true, cloudflare: true }), '198.51.100.7');
  // Behind ngrok or another proxy, a client can send its own Cf-Connecting-Ip, so it's ignored.
  assert.equal(clientAddress(req, { trustProxy: true }), '203.0.113.9');
  assert.equal(clientAddress(req, { cloudflare: true }), '127.0.0.1', 'ignored unless the proxy is trusted');
  const bogus = { ...req, headers: { ...req.headers, 'cf-connecting-ip': 'not-an-ip' } };
  assert.equal(clientAddress(bogus, { trustProxy: true, cloudflare: true }), '203.0.113.9');
});

test('on auto, forwarded addresses are trusted only behind a tunnel Paperplane runs', () => {
  assert.equal(resolveTrustProxy('auto', getTransport('cloudflare')), true);
  assert.equal(resolveTrustProxy('auto', getTransport('ngrok')), true);
  // With transport none, nothing guarantees a proxy wrote the header rather than the client.
  assert.equal(resolveTrustProxy('auto', getTransport('none')), false);
  assert.equal(resolveTrustProxy('true', getTransport('none')), true, 'a proxy the user declared');
  assert.equal(resolveTrustProxy('false', getTransport('cloudflare')), false);
});

test('login checks for one client run one at a time', async () => {
  const limiter = createLoginLimiter();
  const order = [];
  const slow = (label, ms) => limiter.exclusive('1.2.3.4', async () => {
    order.push(`start ${label}`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`end ${label}`);
  });
  await Promise.all([slow('a', 30), slow('b', 1), limiter.exclusive('5.6.7.8', async () => order.push('other client'))]);
  assert.deepEqual(order.filter((step) => step !== 'other client'), ['start a', 'end a', 'start b', 'end b']);
  assert(order.indexOf('other client') < order.indexOf('end a'), "another client doesn't wait");
});
