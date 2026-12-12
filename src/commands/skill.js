import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { CLI_PATH } from '../daemon.js';
import { tildify } from '../home.js';
import { emit } from '../term.js';

export const usage = 'paperplane skill install [--dir ~/.claude/skills] [--json]';

const SKILL_SOURCE = fileURLToPath(new URL('../../skill/SKILL.md', import.meta.url));

// Copies the agent skill into a skills folder (Claude Code's by default). It contains no
// settings or secrets; agents read those through the CLI.
export async function run(argv, ctx) {
  const [subcommand, ...rest] = argv;
  if (subcommand !== 'install') {
    throw new Error(`Usage: ${usage}`);
  }
  const { values } = parseArgs({
    args: rest,
    options: {
      dir: { type: 'string' },
      json: { type: 'boolean', default: false },
    },
  });

  const dir = path.resolve(expandHome(values.dir ?? path.join(os.homedir(), '.claude', 'skills')));
  const target = path.join(dir, 'paperplane', 'SKILL.md');
  let content = await fs.readFile(SKILL_SOURCE, 'utf8');

  if (!(await onPath('paperplane'))) {
    const command = `${process.execPath} ${CLI_PATH}`;
    content = content.replace(
      /\n## /,
      `\n> \`paperplane\` isn't on PATH on this machine. Run it as \`${command}\` wherever this skill says \`paperplane\`.\n\n## `,
    );
    ctx.warnings.push(`paperplane isn't on PATH, so the skill uses ${command}. To use the short command, add its executable directory to PATH and reinstall the skill.`);
  }

  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
  emit(ctx, { installed: target }, () => console.log(`Installed the Paperplane skill at ${tildify(target)}.`));
}

async function onPath(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    try {
      await fs.access(path.join(dir, name), fs.constants.X_OK);
      return true;
    } catch {
      // Keep looking.
    }
  }
  return false;
}

function expandHome(value) {
  return value === '~' || value.startsWith('~/') ? path.join(os.homedir(), value.slice(1)) : value;
}
