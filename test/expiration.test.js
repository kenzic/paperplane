import assert from 'node:assert/strict';
import test from 'node:test';
import {
  describeExpiration,
  formatRelativeExpiration,
  isEntryExpired,
  parseDuration,
  parseExpirationInput,
} from '../src/expiration.js';

const NOW = new Date('2026-06-24T12:00:00.000Z');

test('durations parse into milliseconds', () => {
  assert.equal(parseDuration('90s'), 90 * 1000);
  assert.equal(parseDuration('30m'), 30 * 60 * 1000);
  assert.equal(parseDuration('7D'), 7 * 24 * 60 * 60 * 1000);
  assert.equal(parseDuration('+2w'), 14 * 24 * 60 * 60 * 1000);
  assert.equal(parseDuration('soon'), null);
  assert.equal(parseDuration('7'), null);
});

test('expiration parser accepts durations, dates, now, and never', () => {
  assert.equal(parseExpirationInput('12h', NOW), '2026-06-25T00:00:00.000Z');
  assert.equal(parseExpirationInput('now', NOW), NOW.toISOString());
  assert.equal(parseExpirationInput('never', NOW), null);
  assert.equal(parseExpirationInput('2026-06-25T17:00:00-04:00', NOW), '2026-06-25T21:00:00.000Z');
  assert.throws(() => parseExpirationInput('7', NOW), /Can't read "7"/);
  assert.throws(() => parseExpirationInput('tomorrow', NOW), /duration like 12h/);
});

test('expirations are described relative to now', () => {
  const entry = (expiresAt) => ({ expiresAt });
  assert.equal(formatRelativeExpiration(entry('2026-06-24T23:00:00.000Z'), NOW), 'in 11h');
  assert.equal(formatRelativeExpiration(entry('2026-06-30T12:00:00.000Z'), NOW), 'in 6d');
  assert.equal(formatRelativeExpiration(entry('2026-06-24T10:00:00.000Z'), NOW), 'expired 2h ago');
  assert.equal(formatRelativeExpiration(entry(null), NOW), 'never');
  assert.match(describeExpiration(entry('2026-06-25T00:00:00.000Z'), NOW), /^expires in 12h \(.+\)$/);
  assert.equal(describeExpiration(entry(null), NOW), 'never expires');
  assert.equal(isEntryExpired(entry('2026-06-24T12:00:00.000Z'), NOW), true);
  assert.equal(isEntryExpired(entry(null), NOW), false);
});
