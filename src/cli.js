#!/usr/bin/env node
import readline from 'node:readline';
import { Writable } from 'node:stream';
import { getConfig } from './config.js';
import { setPassword } from './auth.js';
import {
  findEntry,
  formatExpiration,
  fullUrl,
  isEntryExpired,
  loadLinks,
  setEntryExpiration,
  syncFiles,
} from './links.js';
import { createServer } from './server.js';
import { buildLinkMessage, sendSms } from './sms.js';

const args = process.argv.slice(2);

try {
  await main(args);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}

async function main(argv) {
  const [command, ...rest] = argv;

  switch (command) {
    case 'serve':
      await serve(rest);
      return;
    case 'sync':
      await sync();
      return;
    case 'list':
      await list();
      return;
    case 'expire':
      await expire(rest);
      return;
    case 'password':
      await password(rest);
      return;
    case 'send':
      await send(rest);
      return;
    case undefined:
    case '-h':
    case '--help':
    case 'help':
      help();
      return;
    default:
      throw new Error(`Unknown command: ${command}\n\nRun \`node src/cli.js --help\` for usage.`);
  }
}

async function serve(argv) {
  const options = parseServeOptions(argv);
  const config = getConfig(options);
  const server = createServer(options);

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') {
      console.error(`Port ${config.port} is already in use. Try: npm start -- --port ${config.port + 1}`);
      process.exitCode = 1;
      return;
    }

    console.error(error.message);
    process.exitCode = 1;
  });

  server.listen(config.port, config.host, () => {
    const displayHost = config.host === '0.0.0.0' ? 'localhost' : config.host;
    console.log(`Paperplane listening on http://${displayHost}:${config.port}`);
    console.log('Run `npm run sync` after changing files.');
  });
}

async function sync() {
  const result = await syncFiles();
  console.log(
    `Synced ${result.manifest.entries.length} file(s): ${result.added} added, ${result.kept} kept, ${result.removed} removed.`,
  );
}

async function list() {
  const manifest = await loadLinks();

  if (manifest.entries.length === 0) {
    console.log('No URLs yet. Put files in files/ and run `npm run sync`.');
    return;
  }

  const rows = manifest.entries.map((entry) => ({
    url: fullUrl(entry),
    file: `files/${entry.filePath}`,
    expires: formatExpiration(entry),
  }));
  const width = Math.max('URL'.length, ...rows.map((row) => row.url.length));
  const fileWidth = Math.max('File'.length, ...rows.map((row) => row.file.length));

  console.log(`${'URL'.padEnd(width)}  ${'File'.padEnd(fileWidth)}  Expires`);
  console.log(`${'-'.repeat(width)}  ${'-'.repeat(fileWidth)}  ${'-'.repeat(7)}`);
  for (const row of rows) {
    console.log(`${row.url.padEnd(width)}  ${row.file.padEnd(fileWidth)}  ${row.expires}`);
  }
}

async function expire(argv) {
  const target = argv[0];
  const expiresAtInput = argv.slice(1).join(' ');

  if (!target || !expiresAtInput) {
    throw new Error('Usage: node src/cli.js expire <url-or-file> <date|duration|now|never>');
  }

  const entry = await setEntryExpiration(target, expiresAtInput);
  console.log(`${entry.urlPath} expires ${formatExpiration(entry)}.`);
}

async function send(argv) {
  const target = argv[0];
  if (!target || argv.length > 1) {
    throw new Error('Usage: node src/cli.js send <url-or-file>');
  }

  const config = getConfig();
  if (!config.smsTo) {
    throw new Error('Set PAPERPLANE_SMS_TO to your phone number, for example +15551234567.');
  }

  const { manifest } = await syncFiles();
  const entry = findEntry(manifest, target);
  if (!entry) {
    throw new Error(`No link found for ${target}.`);
  }
  if (isEntryExpired(entry)) {
    throw new Error(`${entry.urlPath} has expired. Extend it first: node src/cli.js expire ${entry.urlPath} 24h`);
  }

  const result = await sendSms({
    to: config.smsTo,
    message: buildLinkMessage(entry),
    key: config.textbeltKey,
  });
  console.log(`Sent ${fullUrl(entry)} to ${config.smsTo} (quota remaining: ${result.quotaRemaining}).`);
}

async function password(argv) {
  const subcommand = argv[0];
  if (subcommand !== 'set' && subcommand !== 'rotate') {
    throw new Error('Usage: node src/cli.js password set');
  }

  const passwordValue = await readPassword();
  await setPassword(passwordValue);
  console.log('Password updated.');
}

async function readPassword() {
  if (process.env.PAPERPLANE_PASSWORD) {
    return process.env.PAPERPLANE_PASSWORD;
  }

  if (!process.stdin.isTTY) {
    throw new Error('Set PAPERPLANE_PASSWORD or run this command in a terminal.');
  }

  const first = await hiddenQuestion('New password: ');
  const second = await hiddenQuestion('Confirm password: ');
  if (first !== second) {
    throw new Error('Passwords do not match.');
  }
  if (!first) {
    throw new Error('Password cannot be empty.');
  }

  return first;
}

function hiddenQuestion(query) {
  let rl;
  const output = new Writable({
    write(chunk, encoding, callback) {
      if (!rl?.stdoutMuted) {
        process.stdout.write(chunk, encoding);
      }
      callback();
    },
  });

  rl = readline.createInterface({
    input: process.stdin,
    output,
    terminal: true,
  });
  rl.stdoutMuted = true;

  return new Promise((resolve) => {
    rl.question(query, (answer) => {
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

function help() {
  console.log(`Usage:
  node src/cli.js serve [--port 3001] [--host 127.0.0.1]
  node src/cli.js sync
  node src/cli.js list
  node src/cli.js expire <url-or-file> <date|duration|now|never>
  node src/cli.js password set
  node src/cli.js password rotate
  node src/cli.js send <url-or-file>

Scripts:
  npm start
  npm run sync
  npm run list
  npm run expire -- <url-or-file> 7d
  npm run password
  npm run send -- files/report.pdf

Environment:
  PORT=3000
  HOST=0.0.0.0
  PAPERPLANE_BASE_URL=http://localhost:3000
  PAPERPLANE_PASSWORD=secret npm run password
  PAPERPLANE_SMS_TO=+15551234567   phone number that send texts
  TEXTBELT_KEY=...                 Textbelt API key (default: free 1/day key)

Expiration:
  New files expire after 24h by default.
  Examples: 24h, 7d, now, never, 2026-06-25T17:00:00-04:00
`);
}

function parseServeOptions(argv) {
  const options = {};

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];

    if (arg === '--port' || arg === '-p') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --port.');
      }
      const port = Number(value);
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new Error('Port must be a number from 1 to 65535.');
      }
      options.port = port;
      index += 1;
      continue;
    }

    if (arg === '--host') {
      const value = argv[index + 1];
      if (!value) {
        throw new Error('Missing value for --host.');
      }
      options.host = value;
      index += 1;
      continue;
    }

    throw new Error(`Unknown serve option: ${arg}`);
  }

  return options;
}
