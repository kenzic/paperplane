import { parseArgs } from 'node:util';
import { linkBase } from '../daemon.js';
import { describeExpiration, parseExpirationInput } from '../expiration.js';
import { linkJson, linkUrl, mutateManifest, resolveTarget, urlPath } from '../manifest.js';
import { emit } from '../term.js';

export const usage = 'paperplane expire <link> <12h|7d|now|never|ISO date> [--json]';

// Changes when a link expires. An expired link can be revived until cleanup deletes it.
export async function run(argv, ctx) {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  const [target, ...when] = positionals;
  if (!target || when.length === 0) {
    throw new Error(`Usage: ${usage}`);
  }
  const expiresAt = parseExpirationInput(when.join(' '));

  const entry = await mutateManifest(ctx.p, async (manifest) => {
    const found = resolveTarget(manifest, target);
    found.expiresAt = expiresAt;
    found.updatedAt = new Date().toISOString();
    return { ...found };
  });

  const base = await linkBase(ctx.p, ctx.config);
  emit(ctx, { link: linkJson(entry, base.url) }, () => {
    console.log(`${entry.name} ${describeExpiration(entry)}.`);
    console.log(`  ${linkUrl(base.url, entry) ?? urlPath(entry)}`);
  });
}
