import { describeExpiration } from '../expiration.js';

// One message for any number of links. SMS backends use `text`; email and webhook backends can
// use `subject` and the structured `links`.
export function buildMessage(links, now = new Date()) {
  const structured = links.map(({ entry, url }) => ({ name: entry.name, url, expiresAt: entry.expiresAt }));

  if (links.length === 1) {
    const [{ entry, url }] = links;
    return {
      subject: `Paperplane: ${entry.name}`,
      text: `Paperplane: ${entry.name}\n${url}\n${capitalize(describeExpiration(entry, now))}`,
      links: structured,
    };
  }

  const lines = links.map(({ entry, url }) => `${entry.name}: ${url} (${describeExpiration(entry, now)})`);
  return {
    subject: `Paperplane: ${links.length} files`,
    text: `Paperplane: ${links.length} files\n${lines.join('\n')}`,
    links: structured,
  };
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
