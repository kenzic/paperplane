// ngrok agent. Needs an ngrok account: either transport.ngrok.authtoken or `ngrok config
// add-authtoken`. With a reserved domain (free accounts get one) the URL stays the same.
const KNOWN_ERRORS = {
  ERR_NGROK_4018:
    'ngrok needs an authtoken. Get one at https://dashboard.ngrok.com/get-started/your-authtoken, then run `paperplane config set transport.ngrok.authtoken <token>`.',
  ERR_NGROK_108: 'ngrok allows only one agent session at a time on your plan. Stop the other ngrok agent first.',
  ERR_NGROK_320: "That ngrok domain isn't reserved on your account. Check transport.ngrok.domain.",
};

export default {
  name: 'ngrok',
  binary: 'ngrok',
  install: {
    darwin: 'Install it with `brew install ngrok`',
    other: 'Install it from your package manager or https://ngrok.com/download',
  },
  settings: {
    authtoken: { type: 'string', secret: true, describe: "ngrok authtoken; unset uses ngrok's own config" },
    domain: { type: 'hostname', describe: 'Reserved ngrok domain for a stable URL' },
    bin: { type: 'path', describe: 'Path to ngrok, if it is not on PATH' },
  },

  validate() {
    return null;
  },

  mode(settings) {
    return settings.domain ? 'static' : 'random';
  },

  stableUrl(settings) {
    return settings.domain ? `https://${settings.domain}` : null;
  },

  command(settings, port) {
    const args = ['http', `127.0.0.1:${port}`, '--log', 'stdout', '--log-format', 'json', '--log-level', 'info', '--inspect=false'];
    if (settings.domain) {
      args.push('--url', `https://${settings.domain}`);
    }
    // The authtoken goes in the environment so it doesn't show up in `ps`.
    return { args, env: settings.authtoken ? { NGROK_AUTHTOKEN: settings.authtoken } : {} };
  },

  createParser() {
    const state = { url: null, ready: false, error: null, lastError: null };
    return {
      state,
      feed(line) {
        let record;
        try {
          record = JSON.parse(line);
        } catch {
          return;
        }
        if (record.msg === 'started tunnel' && typeof record.url === 'string') {
          state.url = record.url;
          state.ready = true;
        }
        if ((record.lvl === 'eror' || record.lvl === 'crit') && record.err && !state.error) {
          state.error = describeError(String(record.err));
        }
      },
    };
  },
};

export function describeError(err) {
  const code = err.match(/ERR_NGROK_\d+/)?.[0];
  if (code && KNOWN_ERRORS[code]) {
    return KNOWN_ERRORS[code];
  }
  const firstLine = err.split(/\r?\n/)[0].trim();
  return code ? `${firstLine} (${code})` : firstLine;
}
