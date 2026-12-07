// Textbelt sends from shared numbers, so there's no number to rent. The default key, "textbelt",
// allows one free text a day; buy credit for a key of your own to send more.
const TEXTBELT_URL = 'https://textbelt.com/text';

export default {
  name: 'textbelt',
  settings: {
    key: { type: 'string', secret: true, default: 'textbelt', describe: 'Textbelt API key (default: free 1/day key)' },
  },

  // Textbelt takes E.164 numbers, or 10-digit numbers for the US.
  validateRecipient(to) {
    const digits = String(to ?? '').replace(/[\s().-]/g, '');
    if (/^\+[1-9]\d{6,14}$/.test(digits) || /^\d{10}$/.test(digits)) {
      return null;
    }
    return 'use a phone number like +15551234567.';
  },

  async send({ to, text }, settings, { fetch: fetchImpl = fetch, signal } = {}) {
    const response = await fetchImpl(TEXTBELT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ phone: to, message: text, key: settings.key ?? 'textbelt' }).toString(),
      signal,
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

    return { id: result.textId, detail: `quota remaining: ${result.quotaRemaining}` };
  },
};
