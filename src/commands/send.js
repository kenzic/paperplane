import { parseArgs } from 'node:util';
import { autostartServer, autostartWarning, isLocalUrl, linkBase } from '../daemon.js';
import { isEntryExpired } from '../expiration.js';
import { linkJson, linkUrl, loadManifest, resolveTarget, urlPath } from '../manifest.js';
import { checkSendConfig, sendLinks } from '../send/index.js';
import { emit } from '../term.js';

export const usage = 'paperplane send <link...> [--json]';

export async function run(argv, ctx) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  if (positionals.length === 0) {
    throw new Error(`Usage: ${usage}`);
  }

  checkSendConfig(ctx.config);
  const manifest = await loadManifest(ctx.p);
  const entries = positionals.map((target) => resolveTarget(manifest, target));
  for (const entry of entries) {
    if (isEntryExpired(entry)) {
      throw new Error(`${entry.name} has expired. Extend it first: paperplane expire ${urlPath(entry)} 12h`);
    }
  }

  const autostart = await autostartServer(ctx.p, ctx.config);
  const autostartProblem = autostartWarning(autostart);
  if (autostartProblem) {
    ctx.warnings.push(autostartProblem);
  }
  const base = await linkBase(ctx.p, ctx.config);
  requireSendableBase(base);
  if (!base.running) {
    ctx.warnings.push("The server isn't running, so the link won't open until you run `paperplane server start`.");
  }
  const warning = unstableUrlWarning(base);
  if (warning) {
    ctx.warnings.push(warning);
  }

  const links = entries.map((entry) => ({ entry, url: linkUrl(base.url, entry) }));
  const sent = await deliver(links, ctx);
  if (!sent.ok) {
    throw new Error(sent.error);
  }

  emit(ctx, { links: entries.map((entry) => linkJson(entry, base.url)), sent, ...(autostart.started ? { serverStarted: true } : {}) }, () => {
    if (autostart.started) {
      console.log(`Started the server (pid ${autostart.state.pid}).`);
    }
    console.log(`Sent ${links.length === 1 ? links[0].url : `${links.length} links`} to ${sent.to} via ${sent.backend}${sent.detail ? ` (${sent.detail})` : ''}.`);
  });
}

// A sent link has to open wherever it's received (a phone, or an inbox on another device).
export function requireSendableBase(base) {
  if (!base.url) {
    throw new Error(
      "There's no public URL to send yet: this tunnel's URL is only known once the server runs. Start it first: paperplane server start",
    );
  }
  if (isLocalUrl(base.url)) {
    throw new Error(
      `Links point at ${base.url}, which only works on this computer. Use a tunnel (paperplane config set server.transport cloudflare) or set server.publicUrl to an address that reaches this server.`,
    );
  }
}

export function unstableUrlWarning(base) {
  const mode = base.state?.transport?.mode;
  if (base.running && (mode === 'quick' || mode === 'random')) {
    return 'This tunnel URL changes whenever the server restarts, and sent links stop working then. For a stable URL, set up a named Cloudflare tunnel or an ngrok domain.';
  }
  return null;
}

// Sends one message for all links. Returns { ok, ... } instead of throwing, so add --send can
// report that the links were created even when sending fails.
export async function deliver(links, ctx) {
  try {
    const result = await sendLinks(links, ctx.config, { fetch: ctx.fetch });
    return { ok: true, ...result };
  } catch (error) {
    return { ok: false, error: error.name === 'TimeoutError' ? 'the send service did not answer within 15s.' : error.message };
  }
}
