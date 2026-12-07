const UNIT_MS = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
};

// Parses durations like 90s, 30m, 12h, 7d, 2w into milliseconds; returns null for anything else.
export function parseDuration(input) {
  const match = String(input).trim().toLowerCase().match(/^\+?(\d+)\s*([smhdw])$/);
  if (!match) {
    return null;
  }
  return Number(match[1]) * UNIT_MS[match[2]];
}

// Turns "12h", "7d", "now", "never", or an ISO date into an ISO timestamp, or null for never.
export function parseExpirationInput(input, now = new Date()) {
  if (!input || typeof input !== 'string') {
    throw new Error('Expiration is required.');
  }

  const value = input.trim();
  const lower = value.toLowerCase();

  if (lower === 'never' || lower === 'none') {
    return null;
  }
  if (lower === 'now') {
    return now.toISOString();
  }

  const duration = parseDuration(lower);
  if (duration !== null) {
    return new Date(now.getTime() + duration).toISOString();
  }

  // Only accept strings that look like dates; Date() would otherwise read "7" as the year 2001.
  const date = /\d{4}-\d{2}-\d{2}/.test(value) ? new Date(value) : new Date(Number.NaN);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Can't read "${input}" as an expiration. Use a duration like 12h or 7d, an ISO date, now, or never.`);
  }
  return date.toISOString();
}

export function isEntryExpired(entry, now = new Date()) {
  if (!entry.expiresAt) {
    return false;
  }
  const expiresAt = Date.parse(entry.expiresAt);
  return Number.isFinite(expiresAt) && expiresAt <= now.getTime();
}

// Short relative form for tables: "in 11h", "in 6d", "expired 2h ago", "never".
export function formatRelativeExpiration(entry, now = new Date()) {
  if (!entry.expiresAt) {
    return 'never';
  }
  const remaining = Date.parse(entry.expiresAt) - now.getTime();
  return remaining > 0 ? `in ${formatDuration(remaining)}` : `expired ${formatDuration(-remaining)} ago`;
}

// Relative form plus local time, for one-off messages: "expires in 12h (Dec 8, 2026, 9:15 AM)".
export function describeExpiration(entry, now = new Date()) {
  if (!entry.expiresAt) {
    return 'never expires';
  }
  const when = new Date(entry.expiresAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  const relative = formatRelativeExpiration(entry, now);
  return relative.startsWith('in ') ? `expires ${relative} (${when})` : `${relative} (${when})`;
}

export function formatDuration(ms) {
  const minute = UNIT_MS.m;
  const hour = UNIT_MS.h;
  const day = UNIT_MS.d;

  if (ms < minute) {
    return '<1m';
  }
  if (ms < hour) {
    return `${Math.round(ms / minute)}m`;
  }
  if (ms < 2 * day) {
    return `${Math.round(ms / hour)}h`;
  }
  if (ms < 14 * day) {
    return `${Math.round(ms / day)}d`;
  }
  return `${Math.round(ms / UNIT_MS.w)}w`;
}
