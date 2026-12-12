import { parseArgs } from 'node:util';
import { loadAuth } from '../auth.js';
import { autostartServer, autostartWarning, linkBase } from '../daemon.js';
import { describeExpiration } from '../expiration.js';
import { addFiles, inspectSources } from '../import.js';
import { linkJson, linkUrl, urlPath } from '../manifest.js';
import { checkSendConfig } from '../send/index.js';
import { copyToClipboard, emit } from '../term.js';
import { deliver, requireSendableBase, unstableUrlWarning } from './send.js';

export const usage =
  'paperplane add <file...> [--expires 12h] [--public|--password] [--download|--inline] [--send] [--no-clipboard] [--json]';

export async function run(argv, ctx) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    allowNegative: true,
    options: {
      expires: { type: 'string', short: 'e' },
      public: { type: 'boolean', default: false },
      password: { type: 'boolean', default: false },
      download: { type: 'boolean', default: false },
      inline: { type: 'boolean', default: false },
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
  if (values.download && values.inline) {
    throw new Error('Use --download or --inline, not both.');
  }
  const access = values.public ? 'public' : values.password ? 'password' : undefined;
  const disposition = values.download ? 'download' : values.inline ? 'inline' : undefined;

  // Check the files and what send needs before starting the server or copying anything.
  await inspectSources(positionals, ctx.p);
  if (values.send) {
    checkSendConfig(ctx.config);
  }
  const autostart = await autostartServer(ctx.p, ctx.config);
  const autostartProblem = autostartWarning(autostart);
  if (autostartProblem) {
    ctx.warnings.push(autostartProblem);
  }
  const base = await linkBase(ctx.p, ctx.config);
  if (values.send) {
    requireSendableBase(base);
  }

  const results = await addFiles(ctx.p, ctx.config, positionals, { expires: values.expires, access, disposition });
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
      ...(autostart.started ? { serverStarted: true } : {}),
      ...(sent ? { sent } : {}),
    },
    () => {
      if (autostart.started) {
        console.log(`Started the server (pid ${autostart.state.pid}).`);
      }
      for (const { entry, reused } of results) {
        const notes = [entry.access === 'public' && 'public', entry.disposition === 'download' && 'download'].filter(Boolean);
        const label = notes.length > 0 ? ` (${notes.join(', ')})` : '';
        console.log(`${reused ? 'Reused' : 'Added'} ${entry.name}${label}: ${describeExpiration(entry)}`);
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
