// Textbelt requires approval to send messages containing URLs.
const TEXTBELT_URL = 'https://textbelt.com/text';

export default {
  name: 'textbelt',
  settings: {
    key: { type: 'string', secret: true, default: 'textbelt', describe: 'Textbelt API key with URL sending enabled' },
  },

  // Textbelt takes E.164 numbers, or 10-digit numbers for the US.
  recipient: 'phone',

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
