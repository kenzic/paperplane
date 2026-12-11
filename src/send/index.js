import { buildMessage } from './message.js';
import { recipientKind, recipientProblem } from './recipients.js';
import textbelt from './textbelt.js';

// To add a backend (Twilio, an email API, a webhook): write a module with
//   { name, recipient: 'phone' | 'email', settings, send({ to, text, subject, links }, settings, { fetch, signal }) }
// and list it here. recipient decides what send.to must hold; an optional validateRecipient(to)
// can narrow it further. Its settings show up under send.<name>.* in `paperplane config`.
export const BACKENDS = { textbelt };

const SEND_TIMEOUT_MS = 15_000;

export function getBackend(name) {
  const backend = BACKENDS[name];
  if (!backend) {
    throw new Error(`Unknown send backend: ${name}. Use one of: ${Object.keys(BACKENDS).join(', ')}.`);
  }
  return backend;
}

// Checks that send can work before anything else happens (like copying files for add --send).
export function checkSendConfig(config) {
  const backend = getBackend(config['send.backend']);
  const to = config['send.to'];
  if (!to) {
    throw new Error(`Set who send delivers to first: paperplane config set send.to ${recipientKind(backend).example}`);
  }
  const problem = recipientProblem(backend, to);
  if (problem) {
    throw new Error(`Invalid send.to (${to}): ${problem}`);
  }
  return { backend, to };
}

// links: [{ entry, url }]. Sends one message to the configured recipient.
export async function sendLinks(links, config, { fetch: fetchImpl = fetch, now = new Date() } = {}) {
  const { backend, to } = checkSendConfig(config);
  const message = buildMessage(links, now);
  const settings = settingsFor(config, `send.${backend.name}`);
  const result = await backend.send({ to, ...message }, settings, {
    fetch: fetchImpl,
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  return { backend: backend.name, to, ...result };
}

function settingsFor(config, prefix) {
  return Object.fromEntries(
    Object.entries(config)
      .filter(([key]) => key.startsWith(`${prefix}.`))
      .map(([key, value]) => [key.slice(prefix.length + 1), value]),
  );
}
