import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { getConfig } from './config.js';
import { parseBasicAuth, verifyPassword } from './auth.js';
import { isEntryExpired, loadLinks, resolveEntryFile } from './links.js';

const MIME_TYPES = new Map([
  ['.css', 'text/css; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.webp', 'image/webp'],
  ['.zip', 'application/zip'],
]);

export function createServer(options = {}) {
  const config = getConfig(options);

  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${req.headers.host ?? 'localhost'}`);

      if (url.pathname === '/' && req.method === 'GET') {
        sendHtml(res, 200, homePage());
        return;
      }

      if (url.pathname === '/health' && req.method === 'GET') {
        sendText(res, 200, 'ok\n');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed.\n', { Allow: 'GET, HEAD' });
        return;
      }

      const manifest = await loadLinks(options);
      const entry = manifest.entries.find((candidate) => candidate.urlPath === url.pathname);
      if (!entry) {
        sendText(res, 404, 'Not found.\n');
        return;
      }

      const authorized = await authorize(req, res, options);
      if (!authorized) {
        return;
      }

      if (isEntryExpired(entry)) {
        sendText(res, 410, 'This file link has expired.\n');
        return;
      }

      await serveFile(req, res, entry, config, options);
    } catch (error) {
      console.error(error);
      sendText(res, 500, 'Internal server error.\n');
    }
  });
}

async function authorize(req, res, options) {
  const credentials = parseBasicAuth(req.headers.authorization);
  if (!credentials) {
    challenge(res);
    return false;
  }

  const result = await verifyPassword(credentials.password, options);
  if (!result.configured) {
    sendText(res, 503, 'Password is not configured. Run `npm run password` first.\n');
    return false;
  }

  if (!result.ok) {
    challenge(res);
    return false;
  }

  return true;
}

async function serveFile(req, res, entry, config, options) {
  const file = resolveEntryFile(entry, options);

  let stat;
  try {
    stat = await fs.promises.stat(file);
  } catch (error) {
    if (error.code === 'ENOENT') {
      sendText(res, 404, 'File no longer exists. Run sync to refresh URLs.\n');
      return;
    }
    throw error;
  }

  if (!stat.isFile()) {
    sendText(res, 404, 'Not found.\n');
    return;
  }

  const contentType = MIME_TYPES.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream';
  res.writeHead(200, {
    'Content-Length': stat.size,
    'Content-Type': contentType,
    'Content-Disposition': `inline; filename="${path.basename(file).replaceAll('"', '')}"`,
    'Cache-Control': 'private, no-store',
  });

  if (req.method === 'HEAD') {
    res.end();
    return;
  }

  fs.createReadStream(file).pipe(res);
}

function challenge(res) {
  sendText(res, 401, 'Authentication required.\n', {
    'WWW-Authenticate': 'Basic realm="Paperplane", charset="UTF-8"',
  });
}

function sendText(res, status, body, headers = {}) {
  if (res.headersSent) {
    return;
  }

  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    ...headers,
  });
  res.end(body);
}

function sendHtml(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'text/html; charset=utf-8',
  });
  res.end(body);
}

function homePage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Paperplane</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: Canvas; color: CanvasText; }
    main { width: min(92vw, 560px); }
    h1 { font-size: clamp(2rem, 8vw, 4.5rem); line-height: 1; margin: 0 0 1rem; letter-spacing: 0; }
    p { line-height: 1.6; margin: 0; color: color-mix(in srgb, CanvasText 72%, transparent); }
    code { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 0.95em; }
  </style>
</head>
<body>
  <main>
    <h1>Paperplane</h1>
    <p>Drop files in <code>files/</code>, run <code>npm run sync</code>, then open the short URLs from <code>npm run list</code>.</p>
  </main>
</body>
</html>`;
}
