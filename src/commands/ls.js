import { parseArgs } from 'node:util';
import { linkBase } from '../daemon.js';
import { formatRelativeExpiration, isEntryExpired } from '../expiration.js';
import { linkJson, linkUrl, loadManifest, urlPath } from '../manifest.js';
import { emit, plural, printTable } from '../term.js';

export const usage = 'paperplane ls [--all] [--json]';

export async function run(argv, ctx) {
  const { values } = parseArgs({
    args: argv,
    options: {
      all: { type: 'boolean', short: 'a', default: false },
      json: { type: 'boolean', default: false },
    },
  });

  const now = new Date();
  const manifest = await loadManifest(ctx.p);
  const base = await linkBase(ctx.p, ctx.config);
  const entries = values.all ? manifest.entries : manifest.entries.filter((entry) => !isEntryExpired(entry, now));
  const hidden = manifest.entries.length - entries.length;

  emit(ctx, { links: entries.map((entry) => linkJson(entry, base.url, now)), hiddenExpired: hidden, serverRunning: base.running }, () => {
    if (manifest.entries.length === 0) {
      console.log('No links yet. Share a file with: paperplane add <file>');
      return;
    }
    if (entries.length > 0) {
      printTable(
        ['URL', 'FILE', 'ACCESS', 'EXPIRES'],
        entries.map((entry) => [
          linkUrl(base.url, entry) ?? urlPath(entry),
          entry.name,
          entry.disposition === 'download' ? `${entry.access}, download` : entry.access,
          formatRelativeExpiration(entry, now),
        ]),
      );
    } else {
      console.log('No active links.');
    }
    if (hidden > 0) {
      console.log(
        `\n${plural(hidden, 'expired link')} hidden; show with --all. Revive one with \`paperplane expire <link> 12h\` before cleanup deletes it (cleanup.grace: ${ctx.config['cleanup.grace']}).`,
      );
    }
    if (!base.running) {
      console.log("\nThe server isn't running. Start it with: paperplane server start");
    }
  });
}
