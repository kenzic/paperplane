import { formatExpiration, fullUrl } from './links.js';

const TEXTBELT_URL = 'https://textbelt.com/text';

export function buildLinkMessage(entry, options = {}) {
  return `Paperplane: ${entry.filePath}\n${fullUrl(entry, options)}\nExpires ${formatExpiration(entry)}`;
}

export async function sendSms({ to, message, key, fetchImpl = fetch }) {
  const response = await fetchImpl(TEXTBELT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ phone: to, message, key }).toString(),
  });

  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`Text failed: Textbelt returned HTTP ${response.status}.`);
  }

  if (!result.success) {
    throw new Error(`Text failed: ${result.error ?? 'unknown error'}`);
  }

  return {
    textId: result.textId,
    quotaRemaining: result.quotaRemaining,
  };
}
