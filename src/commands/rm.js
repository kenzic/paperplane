import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { linkBase } from '../daemon.js';
import { entryDir, linkJson, mutateManifest, resolveTarget, urlPath } from '../manifest.js';
import { emit } from '../term.js';

export const usage = 'paperplane rm <link...> [--json]   (a URL, a path like /AbC.pdf, the original file, or its name)';

// Removes links and Paperplane's copies of their files. Your original files are never touched.
export async function run(argv, ctx) {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  if (positionals.length === 0) {
    throw new Error(`Usage: ${usage}`);
  }

  const doomed = [];
  const removed = await mutateManifest(ctx.p, async (manifest) => {
    // Resolve every target first, so a typo removes nothing.
    const resolved = positionals.map((target) => resolveTarget(manifest, target));
    const entries = [...new Map(resolved.map((entry) => [entry.id, entry])).values()];
    const ids = new Set(entries.map((entry) => entry.id));
    manifest.entries = manifest.entries.filter((entry) => !ids.has(entry.id));
    for (const entry of entries) {
      const trash = path.join(ctx.p.files, `.del-${process.pid}-${entry.id}`);
      await fs.rename(entryDir(ctx.p, entry), trash).catch((error) => {
        if (error.code !== 'ENOENT') {
          throw error;
        }
      });
      doomed.push(trash);
    }
    return entries;
  });
  for (const dir of doomed) {
    await fs.rm(dir, { recursive: true, force: true });
  }

  const base = await linkBase(ctx.p, ctx.config);
  emit(ctx, { removed: removed.map((entry) => linkJson(entry, base.url)) }, () => {
    for (const entry of removed) {
      console.log(`Removed ${entry.name} (${urlPath(entry)}).`);
    }
  });
}
