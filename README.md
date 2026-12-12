# Paperplane

Turn a file on your computer into a password-protected link that expires. Open it in your browser, share it with someone, or text it to your phone.

```text
                                                                __..--'/
                                                        __..--'' _.-' /
                                                __..--''     _.-'    /
                                        __..--''         _.-'/      /
                                __..--''             _.-'//        /
                        __..--''                 _.-'///          /
                __..--''                     _.-'////            /
        __..--''                         _.-'/////              /
__..--''                             _.-'//////                /
`--..___                         _.-'///////                  /
        `--..___             _.-'////////                    /
                `--.._____.-'/////////                      /
                        \///////////                       /
                         \///////                         /
                          \///|`-._                      /
                           \//|    `-._                 /
                            \/|    _.-'`-._            /
                             \|_.-'        `-._       /
                              '                `-._  /
                                                   \/
```

## Share your first file

Paperplane needs Node.js 26 or newer. It runs on macOS and Linux, including Linux on Windows through WSL.

```sh
npm install -g paperplane.sh
paperplane password set
paperplane server start
paperplane add ~/Desktop/report.pdf
```

Replace `~/Desktop/report.pdf` with a file you want to share. Open the printed URL in your browser and sign in with any username and the password you just set. Paperplane also copies the URL to your clipboard when a clipboard tool is available.

The link works on this computer and expires in 12 hours by default. To open it elsewhere, [start a tunnel](#open-links-from-another-device).

## Manage your links

| I want to… | Command |
| --- | --- |
| Share a file for a week | `paperplane add report.pdf --expires 7d` |
| Share without a password | `paperplane add report.pdf --public` |
| Make a link download the file | `paperplane add report.pdf --download` |
| See active links | `paperplane ls` |
| Extend a link | `paperplane expire report.pdf 7d` |
| Revoke a link and delete Paperplane's copy | `paperplane rm report.pdf` |

Use the URL or its path if several links have the same file name. Add `--all` to `ls` to see expired links, or set a link's expiry to `now` to disable it immediately. You can bring an expired link back while Paperplane still has its copy.

Anyone with a public link can open it. Adding an unchanged file reuses its URL, so re-adding it with `--public` makes the existing link public too. Paperplane serves a snapshot of the file, so editing or moving the original leaves the shared copy intact.

`add` follows symlinks. If a symlink points into a hidden folder, give Paperplane the target path directly. Paperplane refuses hidden files such as `.env`, its own data files, and file names containing a backslash.

Run `paperplane help` for the command list or `paperplane add --help` for a command's options.

## Open links from another device

### Try a Cloudflare quick tunnel

Install `cloudflared` with `brew install cloudflared` on macOS. On Linux, use your package manager or [Cloudflare's downloads](https://github.com/cloudflare/cloudflared/releases). A quick tunnel works without an account.

```sh
paperplane server stop
paperplane config set server.transport cloudflare
paperplane server start
paperplane ls
```

Paperplane waits for the tunnel to connect. Open the new HTTPS link from `paperplane ls` on your phone, or run `paperplane add` to share another file. The tunnel gets a new address whenever it reconnects, so URLs you've already sent will stop working. Use a named tunnel for an address that stays the same.

### Text a link to your phone

Paperplane sends texts through Textbelt. Ask Textbelt to enable URL sending on your account before sending your first link. [Textbelt FAQ](https://textbelt.com/faq/)

Enter your API key at the prompt. Replace the example number with yours, including the country code.

```sh
paperplane config set send.textbelt.key
paperplane config set send.to +12025550123
paperplane add report.pdf --send
```

For an existing link, use `paperplane send report.pdf`. You can pass several links to `send` to include them in one text.

### Cloudflare tunnel on your domain

<details>
<summary>Set up a stable address like paper.example.com</summary>

You'll need `cloudflared` and a domain added to your Cloudflare account.

1. In the [Cloudflare dashboard](https://dash.cloudflare.com), go to **Networking** → **Tunnels** and create a tunnel. Skip the service install command. Paperplane will run the tunnel when its server starts.
2. In the tunnel's **Routes** tab, select **Add route** → **Published application**. Enter a subdomain and domain, and set the Service URL to `http://localhost:3232`. If you've changed `server.port`, use that port.
3. Copy the token from the **Tunnel token** card on the **Overview** tab and paste it when prompted below. Replace `paper.example.com` with the hostname you set up.

   ```sh
   paperplane config set transport.cloudflare.token
   paperplane config set transport.cloudflare.hostname paper.example.com
   paperplane config set server.transport cloudflare
   paperplane server stop
   paperplane server start
   ```

`paperplane ls` will now show links on your hostname. Stopping the server also stops the tunnel Paperplane runs.

If you previously installed `cloudflared` as a system service dedicated to this tunnel, stop Paperplane and run `sudo cloudflared service uninstall` before starting it again. Leave a service that also routes other hostnames running, since uninstalling it would take those hostnames down.

- **Error 1033** usually means the tunnel is disconnected. Check `paperplane server status`.
- **502 Bad Gateway** usually means Cloudflare reached the tunnel but couldn't reach Paperplane. Check the Service URL and port.
- If Paperplane reports an invalid token, copy the current token from the tunnel's **Overview** tab.

</details>

### ngrok or your own network setup

<details>
<summary>Use ngrok, Tailscale, or a reverse proxy</summary>

- **ngrok**. Install the [ngrok CLI](https://ngrok.com/download), set `transport.ngrok.authtoken` at the prompt, and set `server.transport` to `ngrok`. Set `transport.ngrok.domain` if you have a reserved domain.
- **Tailscale or a reverse proxy**. Keep `server.transport` set to `none` and set `server.publicUrl` to the address that reaches Paperplane. Use HTTPS for links shared over the internet. Enable `server.trustProxy` only when your HTTP proxy adds the last `X-Forwarded-For` entry and all traffic reaches Paperplane through that proxy. A separately managed proxy keeps forwarding to its configured port while Paperplane is stopped.

Restart Paperplane after changing server or tunnel settings. If Paperplane can't find the tunnel executable, set `transport.cloudflare.bin` or `transport.ngrok.bin` to its path.

</details>

## Run and configure Paperplane

- `paperplane server status` shows whether the server is running, its URL, and the log location.
- `paperplane server stop` makes your links unavailable while the server is stopped. Their expiry timers keep running.
- `paperplane config set server.autostart true` lets `add` and `send` start the server when needed.
- `paperplane config get` lists settings and masks secrets. Use `config get <key>` to see one setting or `config unset <key>` to reset it.

Settings, logs, and file copies live in `~/.config/paperplane`. Set `PAPERPLANE_HOME` to use a different folder. For a secret setting, leave the value off the command and enter it when prompted. Scripts can pass `-` as the value to read it from stdin.

<details>
<summary>Settings reference</summary>

| Setting | Default | What it controls |
| --- | --- | --- |
| `expiration.default` | `12h` | Lifetime of new links. Use `never` to disable automatic expiry. |
| `cleanup.grace` | `24h` | How long Paperplane keeps copies after a link expires. A later CLI command cleans them up. |
| `access.default` | `password` | Whether new links require a password or are `public`. Override per file with `--password` or `--public`. |
| `links.tokenLength` | `8` | Length of the random part of new URLs, from 8 to 32 characters. |
| `links.extension` | `true` | Whether new URLs include the file extension. |
| `links.disposition` | `inline` | Whether the browser opens the file or downloads it. Override with `--inline` or `--download`. |
| `clipboard` | `true` | Whether `add` copies URLs to the clipboard. Skip for one run with `--no-clipboard`. |
| `server.transport` | `none` | Use `none`, `cloudflare`, or `ngrok`. |
| `server.autostart` | `false` | Whether `add` and `send` start a stopped server. |
| `server.port` | `3232` | The local server port. |
| `server.host` | `127.0.0.1` | The listen address with transport `none`. Managed tunnels use loopback. |
| `server.publicUrl` | Unset | The address to use in links when you expose the server yourself. |
| `server.trustProxy` | `auto` | Whether to use forwarded client IPs to rate-limit failed logins. `auto` trusts them behind tunnels Paperplane runs. |
| `transport.cloudflare.token`, `.hostname`, `.bin` | Unset | Named tunnel token, hostname, and optional executable path. |
| `transport.ngrok.authtoken`, `.domain`, `.bin` | Unset | ngrok token, reserved domain, and optional executable path. |
| `send.backend` | `textbelt` | The service that delivers links. |
| `send.to` | Unset | The recipient for every send. Textbelt expects a phone number. |
| `send.textbelt.key` | `textbelt` | The Textbelt API key. |

For a one-off run, `paperplane server start` accepts `--transport` and `--port` overrides. Pass `--foreground` to keep the server and its logs in your terminal.

</details>

## Use Paperplane from scripts or coding agents

Use `--json` on commands such as `paperplane add report.pdf --json` for structured output. Command results include `ok` and, on failure, usually an `error` message.

```sh
paperplane skill install
```

This installs the bundled agent skill in `~/.claude/skills`. Pass `--dir` to choose another skills folder. If your agent runs in a sandbox without network access, start the Paperplane server from your own terminal.

## Development and contributing

From a source checkout, use `nvm use` if you manage Node.js with nvm. Paperplane has no npm dependencies.

```sh
npm test
node src/cli.js --help
```

Run `npm link` from the checkout if you want the `paperplane` command to point to your local source. Tests use temporary homes and fake tunnel processes, so you can run them without Cloudflare, ngrok, or network access.

For a bug report, include your OS, Node.js version, `paperplane --version`, and the command that failed. Redact passwords, tokens, phone numbers, and private links from logs. For a pull request, describe the behavior change, update any affected usage examples, and run `npm test`.

To add a delivery backend, follow the contract in `src/send/index.js` and register your module in `BACKENDS`. Tunnel integrations live in `src/transports/`.

## License

Paperplane is available under the [MIT License](LICENSE).
