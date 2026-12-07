import { parseArgs } from 'node:util';
import { setPassword } from '../auth.js';
import { ensureHome } from '../home.js';
import { emit, readPassword } from '../term.js';

export const usage = 'paperplane password set   (prompts, or reads PAPERPLANE_PASSWORD)';

// One shared password protects every password link; any username works. Changing it takes
// effect immediately, including for a running server.
export async function run(argv, ctx) {
  const [subcommand, ...rest] = argv;
  if (subcommand !== 'set' && subcommand !== 'rotate') {
    throw new Error(`Usage: ${usage}`);
  }
  parseArgs({ args: rest, options: { json: { type: 'boolean', default: false } } });

  const value = await readPassword();
  await ensureHome(ctx.p);
  await setPassword(value, ctx.p.auth);
  emit(ctx, { updated: true }, () => console.log('Password updated.'));
}
