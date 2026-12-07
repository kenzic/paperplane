import fs from 'node:fs/promises';
import path from 'node:path';
import cloudflare from './cloudflare.js';
import ngrok from './ngrok.js';

// `none` serves on this machine only; reach it yourself (LAN, Tailscale, your own proxy) and set
// server.publicUrl so links use that address.
const none = {
  name: 'none',
  binary: null,
  settings: {},
  validate: () => null,
  mode: () => 'local',
  stableUrl: () => null,
};

// To add a transport: write a module with this shape and list it here. Its settings show up
// under transport.<name>.* in `paperplane config`.
export const TRANSPORTS = { none, cloudflare, ngrok };

export function getTransport(name) {
  const transport = TRANSPORTS[name];
  if (!transport) {
    throw new Error(`Unknown transport: ${name}. Use one of: ${Object.keys(TRANSPORTS).join(', ')}.`);
  }
  return transport;
}

// Finds the tunnel binary. Homebrew's folders (macOS and Linux) are checked too, because a server
// started from an app or agent may not have them on PATH.
export async function resolveBinary(transport, settings, { env = process.env, platform = process.platform } = {}) {
  if (settings.bin) {
    if (await isExecutable(settings.bin)) {
      return settings.bin;
    }
    throw new Error(`transport.${transport.name}.bin (${settings.bin}) isn't an executable file.`);
  }

  const dirs = [
    ...(env.PATH ?? '').split(path.delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
  ];
  for (const dir of dirs.filter(Boolean)) {
    const candidate = path.join(dir, transport.binary);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  const hint = transport.install[platform] ?? transport.install.other;
  throw new Error(`${transport.binary} isn't installed. ${hint}, or set transport.${transport.name}.bin.`);
}

async function isExecutable(file) {
  try {
    const stat = await fs.stat(file);
    await fs.access(file, fs.constants.X_OK);
    return stat.isFile();
  } catch {
    return false;
  }
}
