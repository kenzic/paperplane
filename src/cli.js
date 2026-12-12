#!/usr/bin/env node
import * as add from './commands/add.js';
import * as config from './commands/config.js';
import * as expire from './commands/expire.js';
import * as ls from './commands/ls.js';
import * as password from './commands/password.js';
import * as rm from './commands/rm.js';
import * as send from './commands/send.js';
import * as server from './commands/server.js';
import * as skill from './commands/skill.js';
import { loadConfig } from './config.js';
import { homeDir, paths, tildify } from './home.js';
import { describeCleanup, housekeeping } from './housekeeping.js';

const COMMANDS = { add, rm, ls, list: ls, expire, send, server, config, password, skill };

// Commands that clean up before running. Read-only ones skip cleanup if another command holds
// the lock, rather than waiting for it.
const HOUSEKEEPING = {
  add: 'write',
  rm: 'write',
  ls: 'read',
  list: 'read',
  expire: 'write',
  send: 'write',
  'server start': 'write',
  'server stop': 'write',
  'server status': 'read',
};

const argv = process.argv.slice(2);
const json = argv.includes('--json');

try {
  await main(argv);
} catch (error) {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: error.message }, null, 2));
  } else {
    console.error(error.message);
  }
  process.exitCode = 1;
}

async function main([name, ...rest]) {
  if (name === undefined || name === 'help' || name === '--help' || name === '-h') {
    help();
    return;
  }
  if (name === '--version' || name === '-v') {
    const { CODE_VERSION } = await import('./daemon.js');
    console.log(CODE_VERSION);
    return;
  }

  const command = COMMANDS[name];
  if (!command) {
    throw new Error(`Unknown command: ${name}. Run \`paperplane help\` for usage.`);
  }
  if (rest.includes('--help') || rest.includes('-h')) {
    console.log(`Usage: ${command.usage}`);
    return;
  }

  const p = paths(homeDir());
  const ctx = { p, config: await loadConfig(p), json, warnings: [] };

  const mode = HOUSEKEEPING[name] ?? HOUSEKEEPING[`${name} ${rest[0]}`];
  if (mode) {
    const summary = await housekeeping(p, ctx.config, { readOnly: mode === 'read' });
    const message = describeCleanup(summary);
    if (message) {
      console.error(message);
    }
  }

  await command.run(rest, ctx);
}

function help() {
  console.log(`Paperplane shares files from this computer at private, expiring links.

Usage:
  paperplane add <file...> [--expires 12h] [--public|--password] [--download|--inline] [--send]
                          [--no-clipboard]
  paperplane ls [--all]
  paperplane rm <link...>
  paperplane expire <link> <12h|7d|now|never|ISO date>
  paperplane send <link...>
  paperplane server start [--transport none|cloudflare|ngrok] [--port N] [--foreground]
  paperplane server stop
  paperplane server status
  paperplane config get [key] [--reveal]
  paperplane config set <key> <value|->     (- reads stdin; secrets prompt if left out)
  paperplane config unset <key>
  paperplane password set
  paperplane skill install [--dir ~/.claude/skills]

  Every command takes --json for machine-readable output.
  A <link> is its URL, its path (/AbC123.pdf), the original file's path, or the file name.

How it works:
  add copies files into ${tildify(paths().files)} (an instant clone on APFS),
  so links keep working if the originals move or change. Links expire after 12h unless you
  set --expires or \`config set expiration.default\`. Expired links stop working at once; their
  copies are deleted cleanup.grace (24h) later, the next time any command runs.

  Password links need Basic Auth with the shared password (any username). --public links
  open for anyone who has the URL; each URL holds a random token, 8 characters by default
  (links.tokenLength).

Settings live in ${tildify(paths().config)}; PAPERPLANE_HOME moves the whole folder.`);
}
