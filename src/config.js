import { parseDuration } from './expiration.js';
import { readJson, writeJson } from './json-store.js';
import { withLock } from './lock.js';
import { DEFAULT_TOKEN_LENGTH, MAX_TOKEN_LENGTH, MIN_TOKEN_LENGTH } from './manifest.js';
import { BACKENDS } from './send/index.js';
import { recipientProblem } from './send/recipients.js';
import { TRANSPORTS } from './transports/index.js';

// Every setting `config get/set` knows. Transports and send backends add their own keys through
// their `settings` declarations, so a new backend's keys are validated without touching this file.
const CORE_SETTINGS = {
  'expiration.default': {
    type: 'expiration',
    default: '12h',
    describe: 'How long new links last: a duration like 12h or 7d, or never',
  },
  'cleanup.grace': {
    type: 'duration',
    default: '24h',
    describe: 'How long expired links are kept, and can be revived, before their files are deleted',
  },
  'access.default': {
    type: 'enum',
    values: ['password', 'public'],
    default: 'password',
    describe: 'Whether new links need the password (add --public or --password overrides it)',
  },
  'links.tokenLength': {
    type: 'integer',
    min: MIN_TOKEN_LENGTH,
    max: MAX_TOKEN_LENGTH,
    default: DEFAULT_TOKEN_LENGTH,
    describe: `Characters in the random part of new link URLs (${MIN_TOKEN_LENGTH}-${MAX_TOKEN_LENGTH}); existing links keep theirs`,
  },
  'links.extension': {
    type: 'bool',
    default: true,
    describe: 'End new link URLs with the file type (/AbC12345.pdf); false gives /AbC12345',
  },
  'links.disposition': {
    type: 'enum',
    values: ['inline', 'download'],
    default: 'inline',
    describe: 'Whether new links open in the browser (inline) or download the file (add --inline or --download overrides it)',
  },
  clipboard: { type: 'bool', default: true, describe: 'Copy new links to the clipboard' },
  'server.transport': {
    type: 'enum',
    values: Object.keys(TRANSPORTS),
    default: 'none',
    describe: 'How the server is reached: none (this machine only), cloudflare, or ngrok',
  },
  'server.autostart': {
    type: 'bool',
    default: false,
    describe: "Start the server when add or send runs and it's stopped",
  },
  'server.port': { type: 'port', default: 3232, describe: 'Port the server listens on' },
  'server.host': {
    type: 'string',
    default: '127.0.0.1',
    describe: 'Address to listen on with transport none; tunnels always use 127.0.0.1',
  },
  'server.publicUrl': {
    type: 'url',
    describe: 'Public address for links when you expose the server yourself (transport none)',
  },
  'server.trustProxy': {
    type: 'enum',
    values: ['auto', 'true', 'false'],
    default: 'auto',
    describe: 'Rate-limit logins by X-Forwarded-For; auto trusts it only behind a tunnel Paperplane runs',
  },
  'send.backend': {
    type: 'enum',
    values: Object.keys(BACKENDS),
    default: 'textbelt',
    describe: 'Service that send uses',
  },
  'send.to': {
    type: 'string',
    describe: 'Who send delivers to: a phone number or an email address, whichever send.backend sends; the only recipient it uses',
    validate: (value, config) => {
      const backend = BACKENDS[config['send.backend']];
      return backend ? recipientProblem(backend, value) : null;
    },
  },
};

export const SETTINGS = buildSettings();

function buildSettings() {
  const settings = { ...CORE_SETTINGS };
  for (const [name, transport] of Object.entries(TRANSPORTS)) {
    for (const [key, spec] of Object.entries(transport.settings ?? {})) {
      settings[`transport.${name}.${key}`] = spec;
    }
  }
  for (const [name, backend] of Object.entries(BACKENDS)) {
    for (const [key, spec] of Object.entries(backend.settings ?? {})) {
      settings[`send.${name}.${key}`] = spec;
    }
  }
  return settings;
}

// Returns every setting as a flat { "server.port": 3232, ... } object with defaults filled in.
export async function loadConfig(p) {
  const stored = await readConfigFile(p);
  const config = {};
  for (const [key, spec] of Object.entries(SETTINGS)) {
    const value = getPath(stored, key);
    config[key] = value === undefined ? spec.default : value;
  }
  return config;
}

export async function readConfigFile(p) {
  const stored = await readJson(p.config, {});
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) {
    throw new Error(`${p.config} isn't a JSON object. Fix or delete it.`);
  }
  return stored;
}

// Settings under a prefix, without it: section(config, "transport.cloudflare") -> { token, ... }.
export function section(config, prefix) {
  const result = {};
  for (const [key, value] of Object.entries(config)) {
    if (key.startsWith(`${prefix}.`)) {
      result[key.slice(prefix.length + 1)] = value;
    }
  }
  return result;
}

export function settingSpec(key) {
  const spec = SETTINGS[key];
  if (!spec) {
    throw new Error(`Unknown setting: ${key}. Run \`paperplane config get\` to list them.`);
  }
  return spec;
}

// Parses and validates a value typed on the command line; returns what gets stored.
export function parseSettingValue(key, input, config = {}) {
  const spec = settingSpec(key);
  const value = parseByType(key, spec, String(input).trim());
  const problem = spec.validate?.(value, config);
  if (problem) {
    throw new Error(`Invalid ${key}: ${problem}`);
  }
  return value;
}

export async function setConfigValue(p, key, input) {
  return withLock(p.configLock, async () => {
    const stored = await readConfigFile(p);
    const value = parseSettingValue(key, input, await loadConfig(p));
    setPath(stored, key, value);
    await writeJson(p.config, stored);
    return value;
  });
}

export async function unsetConfigValue(p, key) {
  settingSpec(key);
  return withLock(p.configLock, async () => {
    const stored = await readConfigFile(p);
    const existed = deletePath(stored, key);
    if (existed) {
      await writeJson(p.config, stored);
    }
    return existed;
  });
}

export function maskSecret(value) {
  if (value === undefined || value === null || value === '') {
    return value;
  }
  const text = String(value);
  return text.length > 8 ? `••••${text.slice(-4)}` : '••••';
}

function parseByType(key, spec, input) {
  switch (spec.type) {
    case 'duration':
      if (parseDuration(input) === null) {
        throw new Error(`${key} takes a duration like 30m, 12h, 7d, or 2w.`);
      }
      return input.toLowerCase();
    case 'expiration':
      if (input.toLowerCase() === 'never') {
        return 'never';
      }
      if (parseDuration(input) === null) {
        throw new Error(`${key} takes a duration like 12h or 7d, or never.`);
      }
      return input.toLowerCase();
    case 'enum':
      if (!spec.values.includes(input)) {
        throw new Error(`${key} must be one of: ${spec.values.join(', ')}.`);
      }
      return input;
    case 'bool': {
      const lower = input.toLowerCase();
      if (['true', 'yes', 'on', '1'].includes(lower)) {
        return true;
      }
      if (['false', 'no', 'off', '0'].includes(lower)) {
        return false;
      }
      throw new Error(`${key} must be true or false.`);
    }
    case 'integer': {
      const number = Number(input);
      if (!/^\d+$/.test(input) || number < spec.min || number > spec.max) {
        throw new Error(`${key} must be a whole number from ${spec.min} to ${spec.max}.`);
      }
      return number;
    }
    case 'port': {
      const port = Number(input);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`${key} must be a port number from 1 to 65535, or 0 for any free port.`);
      }
      return port;
    }
    case 'url': {
      let url;
      try {
        url = new URL(input);
      } catch {
        throw new Error(`${key} must be a URL like https://files.example.com.`);
      }
      if (!['http:', 'https:'].includes(url.protocol) || url.pathname !== '/' || url.search || url.hash) {
        throw new Error(`${key} must be an http(s) origin with no path, like https://files.example.com.`);
      }
      return url.origin;
    }
    case 'hostname': {
      const host = input.replace(/^https?:\/\//i, '').replace(/\/+$/, '').toLowerCase();
      if (!/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(host)) {
        throw new Error(`${key} must be a hostname like files.example.com.`);
      }
      return host;
    }
    case 'path':
      if (!input.startsWith('/')) {
        throw new Error(`${key} must be an absolute path.`);
      }
      return input;
    default:
      if (!input) {
        throw new Error(`${key} can't be empty. Use \`paperplane config unset ${key}\` to clear it.`);
      }
      return input;
  }
}

function getPath(object, key) {
  let current = object;
  for (const part of key.split('.')) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      return undefined;
    }
    current = current[part];
  }
  return current;
}

function setPath(object, key, value) {
  const parts = key.split('.');
  let current = object;
  for (const part of parts.slice(0, -1)) {
    if (!current[part] || typeof current[part] !== 'object' || Array.isArray(current[part])) {
      current[part] = {};
    }
    current = current[part];
  }
  current[parts.at(-1)] = value;
}

// Removes a key and any parent objects it leaves empty. Returns whether the key existed.
function deletePath(object, key) {
  const parts = key.split('.');
  const trail = [object];
  for (const part of parts.slice(0, -1)) {
    const next = trail.at(-1)[part];
    if (!next || typeof next !== 'object') {
      return false;
    }
    trail.push(next);
  }
  const last = parts.at(-1);
  if (!Object.hasOwn(trail.at(-1), last)) {
    return false;
  }
  delete trail.at(-1)[last];
  for (let index = parts.length - 2; index >= 0; index -= 1) {
    if (Object.keys(trail[index + 1]).length === 0) {
      delete trail[index][parts[index]];
    }
  }
  return true;
}
