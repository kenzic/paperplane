import { parseArgs } from 'node:util';
import { loadAuth } from '../auth.js';
import { linkBase } from '../daemon.js';
import { describeExpiration } from '../expiration.js';
import { addFiles } from '../import.js';
import { linkJson, linkUrl, urlPath } from '../manifest.js';
import { checkSendConfig } from '../send/index.js';
import { copyToClipboard, emit } from '../term.js';
import { deliver, requireSendableBase, unstableUrlWarning } from './send.js';

export const usage = 'paperplane add <file...> [--expires 12h] [--public|--password] [--send] [--no-clipboard] [--json]';

export async function run(argv, ctx) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      expires: { type: 'string', short: 'e' },
      public: { type: 'boolean', default: false },
      password: { type: 'boolean', default: false },
      send: { type: 'boolean', default: false },
      clipboard: { type: 'boolean', default: true },
      json: { type: 'boolean', default: false },
    },
  });
  if (positionals.length === 0) {
    throw new Error(`Usage: ${usage}`);
  }
  if (values.public && values.password) {
    throw new Error('Use --public or --password, not both.');
  }
  const access = values.public ? 'public' : values.password ? 'password' : undefined;

  // Check everything send needs before copying anything.
  const base = await linkBase(ctx.p, ctx.config);
  if (values.send) {
    checkSendConfig(ctx.config);
    requireSendableBase(base);
  }

  const results = await addFiles(ctx.p, ctx.config, positionals, { expires: values.expires, access });
  const links = results.map(({ entry }) => ({ entry, url: linkUrl(base.url, entry) }));

  if (!base.running) {
    ctx.warnings.push(
      base.url
        ? "The server isn't running, so links won't open until you run `paperplane server start`."
        : "The server isn't running, and this tunnel's URL is only known once it starts. Run `paperplane server start`, then `paperplane ls`.",
    );
  }
  if (results.some(({ entry }) => entry.access === 'password') && !(await loadAuth(ctx.p.auth))) {
    ctx.warnings.push("No password is set, so password links won't open. Run `paperplane password set`.");
  }

  let sent = null;
  if (values.send) {
    const warning = unstableUrlWarning(base);
    if (warning) {
      ctx.warnings.push(warning);
    }
    sent = await deliver(links, ctx);
  }

  let copied = false;
  const urls = links.map((link) => link.url).filter(Boolean);
  if (!ctx.json && values.clipboard && ctx.config.clipboard && urls.length > 0) {
    copied = await copyToClipboard(urls.join('\n'));
  }

  const sendFailed = Boolean(sent && !sent.ok);
  emit(
    ctx,
    {
      ...(sendFailed ? { ok: false, error: `Links added, but sending failed: ${sent.error}` } : {}),
      links: results.map(({ entry, reused }) => ({ ...linkJson(entry, base.url), reused })),
      serverRunning: base.running,
      ...(sent ? { sent } : {}),
    },
    () => {
      for (const { entry, reused } of results) {
        const access = entry.access === 'public' ? ' (public)' : '';
        console.log(`${reused ? 'Reused' : 'Added'} ${entry.name}${access}: ${describeExpiration(entry)}`);
        console.log(`  ${linkUrl(base.url, entry) ?? urlPath(entry)}`);
      }
      if (copied) {
        console.log(urls.length === 1 ? 'Copied the link to the clipboard.' : 'Copied the links to the clipboard.');
      }
      if (sent?.ok) {
        console.log(`Sent to ${sent.to} via ${sent.backend}${sent.detail ? ` (${sent.detail})` : ''}.`);
      }
    },
  );

  if (sendFailed) {
    if (!ctx.json) {
      console.error(`The ${results.length === 1 ? 'link was' : 'links were'} added, but sending failed: ${sent.error}`);
    }
    process.exitCode = 1;
  }
}
