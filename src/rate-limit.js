import net from 'node:net';

const DEFAULT_LIMITS = {
  maxFailures: 5,
  baseBlockMs: 60 * 1000,
  maxBlockMs: 60 * 60 * 1000,
  forgetAfterMs: 15 * 60 * 1000,
  maxClients: 10000,
};

// Tracks failed logins per client. After maxFailures, the client is blocked, and each further
// failure doubles the block up to maxBlockMs. A quiet period of forgetAfterMs resets the count.
export function createLoginLimiter(options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const now = options.now ?? Date.now;
  const clients = new Map();

  function current(client) {
    const record = clients.get(client);
    if (!record) {
      return null;
    }

    const quietSince = Math.max(record.lastFailureAt, record.blockedUntil);
    if (now() - quietSince > limits.forgetAfterMs) {
      clients.delete(client);
      return null;
    }

    return record;
  }

  return {
    retryAfterMs(client) {
      const record = current(client);
      return record ? Math.max(record.blockedUntil - now(), 0) : 0;
    },

    recordFailure(client) {
      const record = current(client) ?? { failures: 0, blockedUntil: 0, lastFailureAt: 0 };
      record.failures += 1;
      record.lastFailureAt = now();

      if (record.failures >= limits.maxFailures) {
        const blockMs = Math.min(limits.baseBlockMs * 2 ** (record.failures - limits.maxFailures), limits.maxBlockMs);
        record.blockedUntil = now() + blockMs;
      }

      // Re-insert so Map order tracks recency, then evict the least recent clients past the cap.
      clients.delete(client);
      clients.set(client, record);
      while (clients.size > limits.maxClients) {
        clients.delete(clients.keys().next().value);
      }

      return Math.max(record.blockedUntil - now(), 0);
    },

    recordSuccess(client) {
      clients.delete(client);
    },
  };
}

// Behind a proxy or tunnel, every request comes from the proxy's address, so trust what it says
// about the client instead: Cloudflare's Cf-Connecting-Ip, else the last X-Forwarded-For hop.
// Only enable trustProxy when a proxy sets these (Paperplane does it when bound to loopback).
export function clientAddress(req, { trustProxy = false } = {}) {
  let address = req.socket.remoteAddress ?? 'unknown';

  if (trustProxy) {
    const cloudflare = String(req.headers['cf-connecting-ip'] ?? '').trim();
    const forwarded = String(req.headers['x-forwarded-for'] ?? '')
      .split(',')
      .map((hop) => hop.trim())
      .filter(Boolean)
      .at(-1);
    address = (net.isIP(cloudflare) ? cloudflare : forwarded) ?? address;
  }

  return clientKey(address);
}

// IPv6 clients usually control a whole /64, so group them by it; otherwise one client could
// rotate through billions of addresses to dodge the limit.
export function clientKey(address) {
  const value = address.replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/i, '').split('%')[0];
  if (!net.isIPv6(value)) {
    return value;
  }

  const [headText, tailText] = value.split('::');
  const head = headText ? headText.split(':') : [];
  const tail = tailText ? tailText.split(':') : [];
  const groups = [...head, ...Array(Math.max(8 - head.length - tail.length, 0)).fill('0'), ...tail];
  return `${groups.slice(0, 4).map((group) => group.toLowerCase().padStart(4, '0')).join(':')}::/64`;
}
