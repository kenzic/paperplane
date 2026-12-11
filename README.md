# Paperplane

Share files from your computer at private, expiring links, and send them to your phone.

```sh
paperplane add ~/Desktop/report.pdf --send
```

That copies the file into Paperplane, gives it a link that expires in 12 hours, and texts the link to your phone. Opening the link needs your Paperplane password unless you share it with `--public`.

## Setup

Requires Node.js 26 or newer (`nvm use` picks it up from `.nvmrc`). Paperplane has no dependencies.

```sh
npm link                    # puts `paperplane` on your PATH
paperplane password set     # the password links ask for (any username works)
paperplane server start     # serve links in the background
```

Paperplane keeps everything in `~/.config/paperplane`: settings, links, its copies of your files, and server state. Set `PAPERPLANE_HOME` to use another folder.

To open links from your phone, the server has to be reachable from it. Pick one:

- **Cloudflare quick tunnel** (no account needed): `paperplane config set server.transport cloudflare`. The trycloudflare.com URL changes every time the server starts, so links you've already sent stop working.
- **Cloudflare tunnel on your own domain** (stable URL like `https://paper.example.com`): see [Cloudflare tunnel on your domain](#cloudflare-tunnel-on-your-domain).
- **ngrok**: `paperplane config set server.transport ngrok`. You need an ngrok account (`transport.ngrok.authtoken`), and a reserved domain (`transport.ngrok.domain`) gives you a stable URL.
- **Your own setup** (Tailscale, a reverse proxy): keep transport `none` and set `server.publicUrl` to the address that reaches this server's port. If what's in front is an HTTP proxy that adds `X-Forwarded-For`, also set `server.trustProxy true`, so failed logins are counted per visitor (see [Access](#access)). Whatever you put in front keeps forwarding while Paperplane is stopped, so anything else that listens on the port is exposed too.

Install cloudflared or ngrok first. On macOS: `brew install cloudflared` or `brew install ngrok`. On Linux, use your package manager, [Cloudflare's releases](https://github.com/cloudflare/cloudflared/releases), or [ngrok's downloads](https://ngrok.com/download). Paperplane finds them on `PATH` or in Homebrew's folders; otherwise set `transport.cloudflare.bin` or `transport.ngrok.bin`.

Paperplane runs on macOS and Linux. On Windows, use WSL.

## Cloudflare tunnel on your domain

This gives your links a stable address on a domain you own, such as `https://paper.example.com`. Paperplane runs the tunnel itself, so it's up only while the server is: after `paperplane server stop`, the hostname shows a Cloudflare error page and nothing on this computer can be reached through it.

You need a free Cloudflare account with your domain added to it, and cloudflared installed (`brew install cloudflared` on macOS).

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Networking** > **Tunnels** and select **Create a tunnel**. Name it (say, `paperplane`) and select **Create Tunnel**.

   Skip the install command the dashboard shows next. It sets cloudflared up as an always-on service, and Paperplane runs cloudflared itself. You can leave that page: the tunnel already exists.
2. Open the tunnel and go to its **Routes** tab. Select **Add route** > **Published application**, enter a subdomain (`paper`), pick your domain, and set **Service URL** to `http://localhost:3232`. Select **Add route**.
3. On the tunnel's **Overview** tab, copy the token from the **Tunnel token** card.
4. Tell Paperplane about the tunnel and start it:

   ```sh
   paperplane config set transport.cloudflare.token     # paste the token at the prompt; it isn't echoed or kept in shell history
   paperplane config set transport.cloudflare.hostname paper.example.com
   paperplane config set server.transport cloudflare
   paperplane server start
   ```

   `server start` waits for the tunnel to connect, then shows `https://paper.example.com` as the public URL. Links you add use that address.

The port in the Service URL has to match `server.port` (3232 by default). If you change one, change the other.

### If cloudflared already runs as a service

If you set up the tunnel earlier with the dashboard's install command or `cloudflared service install`, that service forwards to the port all the time, including while Paperplane is stopped. Anything else listening on the port then gets published. If the tunnel serves only Paperplane, hand it over:

```sh
paperplane config set transport.cloudflare.token     # paste the token from the tunnel's Overview tab
paperplane config set transport.cloudflare.hostname paper.example.com
paperplane config set server.transport cloudflare
paperplane config unset server.publicUrl             # only used with transport none
paperplane config unset server.trustProxy            # auto handles a tunnel Paperplane runs
paperplane server stop
sudo cloudflared service uninstall
paperplane server start
```

Don't uninstall the service if the tunnel also routes other hostnames. They would go down with it.

### Troubleshooting

- **Cloudflare error 1033** on your hostname: no tunnel is connected, which usually means Paperplane isn't running. Check `paperplane server status`.
- **502 Bad Gateway**: the tunnel is connected, but nothing answers at the Service URL. Check that its port matches `server.port`.
- **`server start` says the token isn't valid**: copy it again from the **Tunnel token** card. If you rotated the token there, the old one stops working.
- The tunnel's own output is in `~/.config/paperplane/server.log`.

## Commands

Every command accepts `--json`, which prints one JSON object with `"ok"` (and `"error"` on failure). A `<link>` can be its URL, its path (`/AbC123….pdf`), the original file's path, or the file name.

| Command | What it does |
|---|---|
| `paperplane add <file...>` | Copies files in, links them, prints the links, and copies them to the clipboard |
| `paperplane ls [--all]` | Lists active links; `--all` includes expired ones |
| `paperplane rm <link...>` | Deletes links and Paperplane's copies, never your originals |
| `paperplane expire <link> <when>` | Changes when a link expires (`30m`, `7d`, `never`, an ISO date, `now`) |
| `paperplane send <link...>` | Sends links to `send.to` in one message |
| `paperplane server start\|stop\|status` | Runs the server in the background |
| `paperplane config get\|set\|unset` | Reads and changes settings |
| `paperplane password set` | Sets or changes the password; prompts, or reads `PAPERPLANE_PASSWORD` |
| `paperplane skill install` | Installs the agent skill into `~/.claude/skills` |

`add` options:
- `--expires 7d`: overrides the 12h default for these files.
- `--public`: anyone with the link can open it, with no password. `--password` forces a password even if `access.default` is `public`.
- `--download`: the link downloads the file instead of opening it in the browser. `--inline` forces opening even if `links.disposition` is `download`. Re-adding a file with either flag changes its existing link.
- `--send`: sends the new links to `send.to`.
- `--no-clipboard`: skips copying them to the clipboard.

`server start` options:
- `--transport none|cloudflare|ngrok`: overrides `server.transport` for this run.
- `--port N`: overrides `server.port` (default 3232).
- `--foreground`: runs in this terminal, with logs on screen.

With `paperplane config set server.autostart true`, `add` and `send` start the server themselves when it's stopped. If it can't start (no password set, port in use), the links are still added and the command warns.

## How it works

### Copies, not symlinks

`add` copies each file into `~/.config/paperplane/files/`. On APFS it's a copy-on-write clone (`cp -c`): instant, and it takes no extra space until one side changes.

A link serves the file as it was when you added it, so editing, moving, or deleting the original doesn't change or break it. Cleanup deletes only Paperplane's copy.

Adding the same unchanged file again reuses its link.

`add` follows symlinks and shares the file they lead to. It refuses:
- hidden files, like `.env`;
- Paperplane's own files, which hold the password hash and your tokens;
- a symlink that leads into a hidden folder, like a `report.pdf` that points into `~/.ssh`. Add the real path if you mean to share that file;
- a file with a backslash in its name. Rename it first.

### Expiring links

New links last `expiration.default` (12h). An expired link stops working right away.

Its copy is deleted `cleanup.grace` (24h) later, the next time any `paperplane` command runs. Until then, `paperplane expire <link> 12h` brings it back.

Commands also drop links whose copies went missing and clear up after a server that crashed. There's nothing to sync or prune by hand.

### Access

- **Password links** (the default) use HTTP Basic Auth with one shared password. Unknown links get the same 401 as real ones, so links can't be probed.
- **Public links** open for anyone with the URL. The URL holds a random token of 8 characters (about 48 bits, set by `links.tokenLength`), so guessing one at 1,000 requests a second would take thousands of years. But anyone who sees the link can open it. That includes the service `send` delivers it through, such as an SMS or email provider.

After 5 failed logins, a client is blocked for 1 minute, doubling with each further failure up to 1 hour. IPv6 clients are grouped by /64.

Behind a tunnel that Paperplane runs, it rate-limits by the client address the tunnel reports: the last hop of `X-Forwarded-For`, which the tunnel adds itself. With the Cloudflare transport it uses `Cf-Connecting-Ip` instead, which Cloudflare sets. Through any other proxy a client could fake that header, so it's ignored there.

With transport `none`, it rate-limits by the address that connects, and ignores those headers. Nothing guarantees a proxy wrote them: behind a plain TCP forward (`ssh -R`, `socat`) the visitor writes them, and could give every guess a new address. So if you put an HTTP proxy in front, say so with `server.trustProxy true`. Until you do, everyone arriving through the proxy counts as one client, and a few wrong passwords from anyone lock all of them out for a while. `server start` warns about this.

Login checks for one client run one at a time, so a burst of parallel guesses can't all be checked before the failures count.

### Serving

The server reads the link list on every request, so `add`, `rm`, and `expire` take effect immediately without a restart.

- It supports byte ranges, so videos seek on iOS and downloads can resume.
- It preserves non-ASCII file names.
- It sends `Cache-Control: no-store` on every response, so a CDN in front never keeps a copy.

`server start` runs `paperplane server run` detached, along with the tunnel process, and waits until the tunnel is connected. `stop` ends both. If the tunnel drops, the server restarts it with backoff. A quick tunnel comes back with a new URL, and `server status` warns about it.

The log is in `~/.config/paperplane/server.log`. When it passes 5 MB, the server moves it to `server.log.1` and starts a new one.

## Sending links

`send` delivers links to `send.to` through a send backend. `send.to` holds whatever the backend sends to: a phone number for a texting backend like Textbelt, or an email address for an email backend. Paperplane never sends to anyone else.

```sh
paperplane config set send.to +15551234567
paperplane config set send.textbelt.key <key>   # optional; the default key allows 1 free text a day
paperplane add report.pdf --send
```

The only backend so far is [Textbelt](https://textbelt.com), which sends from shared numbers, so you don't rent one. Textbelt may block messages with links until your account is approved; contact their support if a send fails with that error.

`send` refuses links that only work on this computer, such as `localhost` URLs.

### Adding a backend

To add a backend (Twilio, an email API, a webhook):

1. Write a module in `src/send/` with this shape:
   ```js
   { name, recipient: 'phone' | 'email', settings, send({ to, text, subject, links }, settings, { fetch, signal }) }
   ```
   `recipient` decides what `send.to` must hold. An optional `validateRecipient(to)` can narrow that further, for example to require a country code.
2. Add it to `BACKENDS` in `src/send/index.js`.

Its settings appear as `send.<name>.*` in `paperplane config`, validated by type. Transports work the same way, in `src/transports/`.

## Settings

`paperplane config get` lists every setting with its value; secrets are masked unless you pass `--reveal`.

To keep secrets (`transport.cloudflare.token`, `transport.ngrok.authtoken`, `send.textbelt.key`) out of your shell history, leave out the value and type it at the prompt. In scripts, pipe it in with `-`: `paperplane config set send.textbelt.key - < key.txt`.

| Setting | Default | Meaning |
|---|---|---|
| `expiration.default` | `12h` | How long new links last (`never` allowed) |
| `cleanup.grace` | `24h` | How long expired links are kept before deletion |
| `access.default` | `password` | `password` or `public` for new links |
| `links.tokenLength` | `8` | Characters in the random part of new link URLs (8 to 32); existing links keep theirs |
| `links.extension` | `true` | End new link URLs with the file type (`/AbC12345.pdf`); `false` gives `/AbC12345` |
| `links.disposition` | `inline` | `inline` opens new links in the browser; `download` downloads the file |
| `clipboard` | `true` | Whether `add` copies links to the clipboard |
| `server.transport` | `none` | `none`, `cloudflare`, or `ngrok` |
| `server.autostart` | `false` | Whether `add` and `send` start the server when it's stopped |
| `server.port` | `3232` | Port to listen on |
| `server.host` | `127.0.0.1` | Address to listen on with `none`; tunnels always use loopback |
| `server.publicUrl` | | Public address for links when you expose the server yourself |
| `server.trustProxy` | `auto` | Rate-limit by forwarded client IP; `auto` trusts it only behind a tunnel Paperplane runs. Set `true` behind your own HTTP proxy |
| `transport.cloudflare.token`, `.hostname`, `.bin` | | Named tunnel credentials, plus a path to cloudflared if it isn't on PATH |
| `transport.ngrok.authtoken`, `.domain`, `.bin` | | ngrok credentials, reserved domain, and binary path |
| `send.backend` | `textbelt` | Which send backend to use |
| `send.to` | | The only recipient `send` uses: a phone number or an email address, whichever the backend sends to |
| `send.textbelt.key` | `textbelt` | Textbelt API key |

Changing a `server.*` or `transport.*` setting while the server runs needs a restart. `config set` reminds you.

## Agents

`paperplane skill install` adds a skill that teaches coding agents (like Claude Code) to share files with it. Agents should always pass `--json`.

In a sandboxed shell, commands may not be able to write to `~/.config/paperplane` or reach the network. A server started inside a sandbox stays sandboxed, so start the server from your own terminal.

## Upgrading from 0.1

0.1 kept files and links in the project folder (`files/`, `data/`) and its settings in `.env`. 0.2 doesn't read any of those.

To move over:
1. Copy `data/auth.json` to `~/.config/paperplane/auth.json`. It's the same format, so your password stays the same.
2. Put your `.env` values into config: `PAPERPLANE_BASE_URL` becomes `server.publicUrl`, `PAPERPLANE_SMS_TO` becomes `send.to`, `TEXTBELT_KEY` becomes `send.textbelt.key`, and `PORT` becomes `server.port`.
3. Re-add the files you still want to share.

Old links aren't carried over.

## Development

```sh
npm test
```

The tests use temporary homes and a fake tunnel binary (`test/fixtures/fake-tunnel.js`) that replays real cloudflared and ngrok output.
