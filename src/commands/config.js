import { parseArgs } from 'node:util';
import { loadConfig, maskSecret, readConfigFile, SETTINGS, setConfigValue, settingSpec, unsetConfigValue } from '../config.js';
import { readServerState } from '../daemon.js';
import { getBackend } from '../send/index.js';
import { recipientKind, recipientProblem } from '../send/recipients.js';
import { ensureHome, tildify } from '../home.js';
import { emit, printTable, readSecret, readStdin } from '../term.js';

export const usage = `paperplane config get [key] [--reveal] [--json]
  paperplane config set <key> <value>   (use - to read the value from stdin; leave out a secret to be prompted)
  paperplane config unset <key>
  paperplane config path`;

export async function run(argv, ctx) {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case 'get':
    case undefined:
      return get(rest, ctx);
    case 'set':
      return set(rest, ctx);
    case 'unset':
      return unset(rest, ctx);
    case 'path':
      return emit(ctx, { path: ctx.p.config, home: ctx.p.home }, () => console.log(ctx.p.config));
    default:
      throw new Error(`Usage: ${usage}`);
  }
}

async function get(argv, ctx) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      reveal: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const show = (key, value) => (SETTINGS[key].secret && !values.reveal ? maskSecret(value) : value);

  if (positionals.length > 0) {
    const key = positionals[0];
    settingSpec(key);
    const value = show(key, ctx.config[key]) ?? null;
    emit(ctx, { key, value }, () => {
      if (value !== null) {
        console.log(String(value));
      }
    });
    if (value === null) {
      process.exitCode = 1;
    }
    return;
  }

  const stored = await readConfigFile(ctx.p);
  const isSet = (key) => key.split('.').reduce((node, part) => (node && typeof node === 'object' ? node[part] : undefined), stored) !== undefined;
  const settings = Object.fromEntries(Object.keys(SETTINGS).map((key) => [key, show(key, ctx.config[key]) ?? null]));

  emit(ctx, { path: ctx.p.config, settings }, () => {
    console.log(`Settings in ${tildify(ctx.p.config)}:\n`);
    printTable(
      ['KEY', 'VALUE', ''],
      Object.entries(settings).map(([key, value]) => [
        key,
        value === null ? '-' : String(value),
        !isSet(key) && SETTINGS[key].default !== undefined ? '(default)' : '',
      ]),
    );
    console.log('\nChange one with: paperplane config set <key> <value>');
  });
}

async function set(argv, ctx) {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  const [key, ...valueParts] = positionals;
  if (!key) {
    throw new Error('Usage: paperplane config set <key> <value>');
  }
  const input = await readValue(key, valueParts);

  await ensureHome(ctx.p);
  const value = await setConfigValue(ctx.p, key, input);
  ctx.config = await loadConfig(ctx.p);
  await restartHint(key, ctx);
  recipientHint(key, ctx);
  const shown = SETTINGS[key].secret ? maskSecret(value) : value;
  emit(ctx, { key, value: shown }, () => console.log(`Set ${key} to ${shown}.`));
}

async function unset(argv, ctx) {
  const { positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: { json: { type: 'boolean', default: false } },
  });
  const [key] = positionals;
  if (!key) {
    throw new Error('Usage: paperplane config unset <key>');
  }

  const existed = await unsetConfigValue(ctx.p, key);
  ctx.config = await loadConfig(ctx.p);
  if (existed) {
    await restartHint(key, ctx);
    recipientHint(key, ctx);
  }
  const fallback = SETTINGS[key].default;
  emit(ctx, { key, removed: existed, value: fallback ?? null }, () => {
    console.log(existed ? `Unset ${key}${fallback === undefined ? '' : `; it's back to the default, ${fallback}`}.` : `${key} wasn't set.`);
  });
}

// Secrets typed as arguments end up in shell history and, briefly, in `ps`. So `-` reads the value
// from stdin, and a secret given no value is prompted for without echo.
async function readValue(key, valueParts) {
  const spec = settingSpec(key);
  if (valueParts.length === 1 && valueParts[0] === '-') {
    return readStdin();
  }
  if (valueParts.length > 0) {
    return valueParts.join(' ');
  }
  if (!spec.secret) {
    throw new Error(`Usage: paperplane config set ${key} <value>`);
  }
  if (!process.stdin.isTTY) {
    throw new Error(`Pass the value on stdin instead: ... | paperplane config set ${key} -`);
  }
  return readSecret(`${key}: `);
}

// The running server read its settings when it started. server.autostart is only read by add and send.
async function restartHint(key, ctx) {
  if (!/^(server|transport)\./.test(key) || key === 'server.autostart') {
    return;
  }
  const { running } = await readServerState(ctx.p, { cleanup: false });
  if (running) {
    ctx.warnings.push('The server is running with the old setting. Restart it to apply: paperplane server stop && paperplane server start');
  }
}

// send.to has to suit the backend: switching from a texting backend to an email one needs an email address.
function recipientHint(key, ctx) {
  if (key !== 'send.backend' || !ctx.config['send.to']) {
    return;
  }
  const backend = getBackend(ctx.config['send.backend']);
  const problem = recipientProblem(backend, ctx.config['send.to']);
  if (problem) {
    ctx.warnings.push(`send.to doesn't suit ${backend.name}: ${problem} Change it: paperplane config set send.to ${recipientKind(backend).example}`);
  }
}
