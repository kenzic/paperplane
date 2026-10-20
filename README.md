# Paperplane

Small local file-link server. Drop files into `files/`, sync them, and Paperplane gives each file a stable short URL protected by one rotatable Basic Auth password.

## Setup

Requires Node.js 18 or newer.

```sh
npm run password
npm run sync
npm start
```

For non-interactive password setup:

```sh
PAPERPLANE_PASSWORD='new-password' npm run password
```

## Commands

```sh
npm run sync      # scan files/ and update data/links.json
npm run list      # print generated URLs
npm run expire    # manually change a URL expiration
npm run password  # set or rotate the shared password
npm run send      # text a file's URL to your phone
npm start         # run the server
```

You can also run the CLI directly:

```sh
node src/cli.js sync
node src/cli.js list
node src/cli.js expire /abc1234.pdf 7d
node src/cli.js expire files/report.pdf 2026-06-25T17:00:00-04:00
node src/cli.js expire /abc1234.pdf now
node src/cli.js expire /abc1234.pdf never
node src/cli.js password rotate
node src/cli.js serve --port 3001
node src/cli.js send files/report.pdf
node src/cli.js send /abc1234.pdf
```

## Behavior

- Files are scanned recursively from `files/`.
- Existing URLs stay stable for unchanged file paths.
- Deleted files are removed from the URL manifest on the next sync.
- URLs preserve the file extension, for example `/ab12cd3.pdf`.
- New file URLs expire after 24 hours by default.
- Expired file URLs return `410 Gone` after successful authentication.
- Expiration can be changed with `npm run expire -- <url-or-file> <date|duration|now|never>`.
- Any short file URL requires Basic Auth. Use any username and the configured password.

## Configuration

```sh
PORT=3000
HOST=0.0.0.0
PAPERPLANE_BASE_URL=http://localhost:3000
PAPERPLANE_SMS_TO=+15551234567   # your phone; the only number send texts
TEXTBELT_KEY=...                 # optional; defaults to Textbelt's free 1/day key
```

## Texting a link

`npm run send -- files/report.pdf` syncs `files/`, then texts that file's URL and expiration to `PAPERPLANE_SMS_TO` through [Textbelt](https://textbelt.com). Textbelt sends from shared numbers, so you don't rent a number. Without `TEXTBELT_KEY`, you get 1 free text per day. For more, buy prepaid credit and set your key. Set `PAPERPLANE_BASE_URL` to your public address so the link opens on your phone. The password isn't included in the text.

Textbelt may block messages with links until your account or domain is approved. If a send fails with that error, contact Textbelt support.

Generated runtime files live in `data/` and are ignored by git.
