// Cloudflare Tunnel through cloudflared. Without a token it opens a quick tunnel: no account needed,
// but the trycloudflare.com URL changes every time it starts. With a token (from a tunnel created
// in the Cloudflare dashboard) and the hostname routed to it, the URL stays the same.
const QUICK_URL = /https:\/\/(?!api\.)[a-z0-9-]+\.trycloudflare\.com/;

export default {
  name: 'cloudflare',
  binary: 'cloudflared',
  install: {
    darwin: 'Install it with `brew install cloudflared`',
    other: 'Install it from your package manager or https://github.com/cloudflare/cloudflared/releases',
  },
  settings: {
    token: {
      type: 'string',
      secret: true,
      describe: 'Tunnel token for a named tunnel; leave unset for a quick tunnel',
    },
    hostname: {
      type: 'hostname',
      describe: "Public hostname routed to the named tunnel; its service must be http://localhost:<server.port>",
    },
    bin: { type: 'path', describe: 'Path to cloudflared, if it is not on PATH' },
  },

  validate(settings) {
    if (Boolean(settings.token) !== Boolean(settings.hostname)) {
      return 'Set both transport.cloudflare.token and transport.cloudflare.hostname for a named tunnel, or neither for a quick tunnel.';
    }
    return null;
  },

  mode(settings) {
    return settings.token ? 'token' : 'quick';
  },

  stableUrl(settings) {
    return settings.token && settings.hostname ? `https://${settings.hostname}` : null;
  },

  command(settings, port) {
    const args = ['tunnel', '--no-autoupdate', '--grace-period', '2s', '--metrics', '127.0.0.1:0'];
    if (settings.token) {
      // The token goes in the environment so it doesn't show up in `ps`.
      return { args: [...args, 'run'], env: { TUNNEL_TOKEN: settings.token } };
    }
    return { args: [...args, '--url', `http://127.0.0.1:${port}`], env: {} };
  },

  createParser(settings) {
    const quick = !settings.token;
    const state = {
      url: quick ? null : `https://${settings.hostname}`,
      ready: false,
      error: null,
      lastError: null,
    };
    let announced = false;

    return {
      state,
      feed(line) {
        // The URL is printed in a box after this line; earlier lines can mention api.trycloudflare.com.
        if (quick && !state.url) {
          if (/quick Tunnel has been created/i.test(line)) {
            announced = true;
          } else if (announced) {
            state.url = line.match(QUICK_URL)?.[0] ?? null;
          }
        }
        if (/Registered tunnel connection/.test(line)) {
          state.connected = true;
        }
        if (/failed to (request|unmarshal) quick Tunnel/i.test(line)) {
          state.error = 'Cloudflare refused the quick tunnel request; it may be rate limiting. Try again in a minute.';
        } else if (/ ERR /.test(line) && !state.ready) {
          state.lastError = line.replace(/^\S+\s+ERR\s+/, '').trim();
        }
        state.ready = Boolean(state.url && state.connected);
      },
    };
  },
};
