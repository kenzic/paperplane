---
name: paperplane
description: Share a file from this computer at a private, expiring link, and optionally send that link to the user (by text, or by email with an email backend), using the Paperplane CLI (`paperplane`). Use this whenever the user wants to get a file onto their phone, send themselves something you made (a PDF, report, image, video, export, log), get "a link" to a local file, or check, extend, or revoke links they've shared, even if they don't say "Paperplane". Also use it when they ask whether the file server or tunnel is running.
---

# Paperplane

Paperplane copies a file into `~/.config/paperplane`, gives it an unguessable URL that expires (12 hours by default), and serves it from a small local server, optionally through a Cloudflare or ngrok tunnel. `send` sends the link to the user's own phone number or email address, set in config. It's the user's tool for moving files from this machine to their phone or to someone they trust.

Always pass `--json`. Every command then prints one JSON object on stdout with `"ok": true` or `"ok": false` and an `"error"`, and possibly a `"warnings"` list. Read the warnings and pass anything relevant on to the user.

## Sharing a file

```sh
paperplane server status --json        # is anything serving the links?
paperplane add report.pdf --json       # copy it in and get a link
paperplane add report.pdf --send --json  # ...and send the link to the user
```

- `add` takes several files at once. `--send` sends one message listing all of them.
- `--send` only goes to `send.to`, through `send.backend` (Textbelt sends texts). If the user asks for a channel the backend doesn't use, such as email while it sends texts, say so instead of sending.
- Give the user the `url` from the output. If `url` is null, the server's public address isn't known yet (a tunnel that isn't running). Say that, and suggest `paperplane server start`.
- If `serverRunning` is false, the link won't open until the server starts. Tell the user rather than presenting the link as ready.
- If `serverStarted` is true, `add` started the server itself because `server.autostart` is on. Mention it.
- If the user wants the file saved rather than opened in the browser, pass `--download`.
- Re-adding the same unchanged file reuses its existing link and refreshes the expiry, so adding again is safe.
- `add` refuses hidden files, Paperplane's own files, and symlinks that lead into a hidden folder. If it refuses a file, tell the user what it said. Don't retry with another path to get around it unless the user asks.

### Expiry

New links expire after 12 hours unless the user asks otherwise. Pass what they ask for: `--expires 30m`, `2d`, `1w`, an ISO date, or `never`. Don't pick a long expiry on their behalf. Links that last longer stay exposed longer.

### Password or public

By default a link needs the shared password (Basic Auth, any username). Use `--public` only when the user asks for a link that opens without a password, for example to give to someone else. A public link works for anyone who sees the URL, and that includes the text or email provider that delivers it.

Never ask for, print, or set the password yourself. If a warning says no password is set, tell the user to run `paperplane password set` in their own terminal.

## Managing links

```sh
paperplane ls --json                   # active links (add --all to include expired ones)
paperplane expire <link> 7d --json     # change when a link expires; also revives an expired one
paperplane rm <link> --json            # delete the link and Paperplane's copy
paperplane send <link> --json          # send an existing link to the user
```

A `<link>` can be the URL, its path (`/AbC123….pdf`), the original file's path, or the file name. If a name matches several links, the error lists their paths; use one of those.

`rm` never touches the user's original file; it only deletes Paperplane's copy. Expired links are cleaned up automatically, so there's nothing to prune.

## The server

```sh
paperplane server status --json
paperplane server start --json         # uses server.transport from config
paperplane server stop --json
```

The transport decides who can reach the links:
- **none** (the default) means this computer only, unless the user has set `server.publicUrl`.
- **cloudflare** and **ngrok** give a public URL.

Quick Cloudflare tunnels and ngrok without a reserved domain get a new URL every time the server starts, which breaks links already sent. Mention this if the user restarts the server after sharing.

Leave the transport alone unless the user asks to change it. Starting a tunnel puts the server on the internet.

## Settings

```sh
paperplane config get --json           # all settings; secrets are masked
paperplane config set <key> <value>
```

Change settings only when the user asks. The useful keys are:
- `expiration.default`
- `access.default`
- `server.transport`
- `server.publicUrl`
- `send.to`

Never use `--reveal`, and never read `config.json` directly. They expose API keys and tunnel tokens.

## When commands fail in a sandbox

Paperplane writes to `~/.config/paperplane`. `send` and tunnel transports need the network, and `server start` launches a background process. In a sandboxed shell these can fail with errors like "Can't write to ~/.config/paperplane". If that happens:
- rerun the command outside the sandbox, if your harness allows it and the user agrees; or
- ask the user to run it themselves.

Prefer that the user runs `paperplane server start` in their own terminal. A server started inside a sandbox stays sandboxed, and its tunnel may not be able to connect. That includes a server that `add` or `send` starts because `server.autostart` is on: if one of those reports `serverStarted: true` from a sandbox, tell the user, and suggest they restart it from their own terminal (`paperplane server stop`, then `paperplane server start`).
