import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { Writable } from 'node:stream';

const CLIPBOARD_COMMANDS = {
  darwin: [['pbcopy']],
  win32: [['clip']],
  linux: [['wl-copy'], ['xclip', '-selection', 'clipboard']],
};

// Prints either the JSON value (for --json) or the human-readable output.
export function emit(ctx, value, human) {
  if (ctx.json) {
    const warnings = ctx.warnings.length > 0 ? { warnings: ctx.warnings } : {};
    console.log(JSON.stringify({ ok: true, ...value, ...warnings }, null, 2));
    return;
  }
  human();
  for (const warning of ctx.warnings) {
    console.error(`Warning: ${warning}`);
  }
}

// Tries the platform's clipboard tools in order; returns false if none worked.
export async function copyToClipboard(text) {
  for (const [command, ...commandArgs] of CLIPBOARD_COMMANDS[process.platform] ?? []) {
    const copied = await new Promise((resolve) => {
      const child = spawn(command, commandArgs, { stdio: ['pipe', 'ignore', 'ignore'] });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
      child.stdin.on('error', () => {});
      child.stdin.end(text);
    });
    if (copied) {
      return true;
    }
  }
  return false;
}

export function printTable(headers, rows) {
  const widths = headers.map((header, column) => Math.max(header.length, ...rows.map((row) => String(row[column]).length)));
  const format = (cells) => cells.map((cell, column) => String(cell).padEnd(widths[column])).join('  ').trimEnd();

  console.log(format(headers));
  console.log(format(widths.map((width) => '-'.repeat(width))));
  for (const row of rows) {
    console.log(format(row));
  }
}

export async function readPassword() {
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

// Asks for a secret without echoing it, so it stays out of shell history and `ps`.
export function readSecret(query) {
  return hiddenQuestion(query);
}

// Reads all of stdin, dropping one trailing newline (as `echo` or a heredoc adds).
export async function readStdin() {
  let text = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    text += chunk;
  }
  return text.replace(/\r?\n$/, '');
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

  rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  rl.stdoutMuted = true;

  // The prompt goes straight to stdout; everything through rl (the typed characters) is muted.
  process.stdout.write(query);
  return new Promise((resolve) => {
    rl.question('', (answer) => {
      process.stdout.write('\n');
      rl.close();
      resolve(answer);
    });
  });
}

export function plural(count, noun) {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}
