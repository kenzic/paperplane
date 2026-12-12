import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { parseBasicAuth, verifyPassword } from './auth.js';
import { isEntryExpired } from './expiration.js';
import { entryFile, loadManifest, urlPath } from './manifest.js';
import { clientAddress, createLoginLimiter } from './rate-limit.js';

const MIME_TYPES = new Map([
  ['.aac', 'audio/aac'],
  ['.avif', 'image/avif'],
  ['.css', 'text/css; charset=utf-8'],
  ['.csv', 'text/csv; charset=utf-8'],
  ['.gif', 'image/gif'],
  ['.heic', 'image/heic'],
  ['.htm', 'text/html; charset=utf-8'],
  ['.html', 'text/html; charset=utf-8'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.m4a', 'audio/mp4'],
  ['.m4v', 'video/x-m4v'],
  ['.md', 'text/markdown; charset=utf-8'],
  ['.mov', 'video/quicktime'],
  ['.mp3', 'audio/mpeg'],
  ['.mp4', 'video/mp4'],
  ['.ogg', 'audio/ogg'],
  ['.pdf', 'application/pdf'],
  ['.png', 'image/png'],
  ['.svg', 'image/svg+xml'],
  ['.txt', 'text/plain; charset=utf-8'],
  ['.wav', 'audio/wav'],
  ['.webm', 'video/webm'],
  ['.webp', 'image/webp'],
  ['.zip', 'application/zip'],
]);

// Serves linked files. Password links need Basic Auth (any username, the shared password);
// public links open for anyone with the URL. Each request re-reads the manifest, so links added,
// removed, or changed by the CLI take effect immediately.
export function createServer({
  p,
  instance = null,
  trustProxy = false,
  cloudflare = false,
  loginLimiter = createLoginLimiter(),
}) {
  const proxy = { trustProxy, cloudflare };
  return http.createServer(async (req, res) => {
    try {
      // A request target the URL parser rejects (like "//[") is the client's mistake. It's
      // answered without logging, so nobody can fill the log with requests that need no login.
      let url;
      try {
        url = new URL(req.url, 'http://localhost');
      } catch {
        sendText(res, 400, 'Bad request.\n');
        return;
      }

      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendText(res, 405, 'Method not allowed.\n', { Allow: 'GET, HEAD' });
        return;
      }

      if (url.pathname === '/') {
        sendHtml(res, 200, homePage());
        return;
      }
      if (url.pathname === '/health') {
        sendJson(res, 200, { ok: true, instance });
        return;
      }
      if (url.pathname === '/robots.txt') {
        sendText(res, 200, 'User-agent: *\nDisallow: /\n');
        return;
      }
      // Browsers ask for this after opening a file; answering before auth avoids a login prompt.
      if (url.pathname === '/favicon.ico') {
        sendText(res, 404, 'Not found.\n');
        return;
      }

      const manifest = await loadManifest(p);
      const entry = manifest.entries.find((candidate) => urlPath(candidate) === url.pathname);

      // Unknown paths get the same 401 as password links, so they can't be told apart.
      if (entry?.access !== 'public') {
        const authorized = await authorize(req, res, p, proxy, loginLimiter);
        if (!authorized) {
          return;
        }
      }

      if (!entry) {
        sendText(res, 404, 'Not found.\n');
        return;
      }
      if (isEntryExpired(entry)) {
        sendText(res, 410, 'This file link has expired.\n');
        return;
      }

      await serveFile(req, res, entry, p);
    } catch (error) {
      console.error(error);
      sendText(res, 500, 'Internal server error.\n');
    }
  });
}

function authorize(req, res, p, proxy, loginLimiter) {
  const client = clientAddress(req, proxy);
  return loginLimiter.exclusive(client, () => checkLogin(req, res, p, client, loginLimiter));
}

async function checkLogin(req, res, p, client, loginLimiter) {
  // Blocked clients are turned away before scrypt runs, so guessing can't tie up the CPU either.
  const retryAfterMs = loginLimiter.retryAfterMs(client);
  if (retryAfterMs > 0) {
    tooManyAttempts(res, retryAfterMs);
    return false;
  }

  const credentials = parseBasicAuth(req.headers.authorization);
  if (!credentials) {
    challenge(res);
    return false;
  }

  const result = await verifyPassword(credentials.password, p.auth);
  if (!result.configured) {
    sendText(res, 503, 'No password is set. Run `paperplane password set` first.\n');
    return false;
  }

  if (!result.ok) {
    const blockedForMs = loginLimiter.recordFailure(client);
    if (blockedForMs > 0) {
      console.warn(`Blocking ${client} for ${Math.ceil(blockedForMs / 1000)}s after repeated failed logins.`);
      tooManyAttempts(res, blockedForMs);
      return false;
    }

    challenge(res);
    return false;
  }

  loginLimiter.recordSuccess(client);
  return true;
}

async function serveFile(req, res, entry, p) {
  const file = entryFile(p, entry);

  // Open before writing headers so read errors (like EACCES) become a 500 instead of a truncated 200.
  let handle;
  try {
    handle = await fs.promises.open(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') {
      sendText(res, 404, 'Not found.\n');
      return;
    }
    throw error;
  }

  let stream;
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      sendText(res, 404, 'Not found.\n');
      return;
    }

    const lastModified = stat.mtime.toUTCString();
    const headers = {
      'Accept-Ranges': 'bytes',
      'Content-Type': MIME_TYPES.get(path.extname(entry.name).toLowerCase()) ?? 'application/octet-stream',
      'Content-Disposition': contentDisposition(entry.name, entry.disposition === 'download' ? 'attachment' : 'inline'),
      'Cache-Control': 'no-store',
      'Last-Modified': lastModified,
    };

    // If-Range asks for the range only if the file is unchanged; otherwise send the whole file.
    const ifRange = req.headers['if-range'];
    const range = !ifRange || ifRange === lastModified ? parseRange(req.headers.range, stat.size) : null;

    if (range === 'unsatisfiable') {
      sendText(res, 416, 'Requested range not satisfiable.\n', { 'Content-Range': `bytes */${stat.size}` });
      return;
    }

    if (range) {
      res.writeHead(206, {
        ...headers,
        'Content-Length': range.end - range.start + 1,
        'Content-Range': `bytes ${range.start}-${range.end}/${stat.size}`,
      });
    } else {
      res.writeHead(200, { ...headers, 'Content-Length': stat.size });
    }

    if (req.method === 'HEAD') {
      res.end();
      return;
    }

    stream = handle.createReadStream(range ?? {});
  } finally {
    if (!stream) {
      await handle.close();
    }
  }

  // pipeline closes the file if the client disconnects or the read fails mid-stream.
  try {
    await pipeline(stream, res);
  } catch (error) {
    if (error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      throw error;
    }
  }
}

// Supports a single byte range, which is what video players and resumed downloads send.
// Returns null to serve the whole file (no header, multiple ranges, or an invalid range).
export function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header ?? '').trim());
  if (!match || (!match[1] && !match[2])) {
    return null;
  }

  const [, startText, endText] = match;
  if (!startText) {
    const suffixLength = Number(endText);
    if (suffixLength === 0 || size === 0) {
      return 'unsatisfiable';
    }
    return { start: Math.max(size - suffixLength, 0), end: size - 1 };
  }

  const start = Number(startText);
  if (endText && Number(endText) < start) {
    return null;
  }
  if (start >= size) {
    return 'unsatisfiable';
  }

  return { start, end: endText ? Math.min(Number(endText), size - 1) : size - 1 };
}

// inline opens the file in the browser; attachment downloads it. filename* carries the real UTF-8
// name; filename is an ASCII fallback for old clients.
export function contentDisposition(fileName, type = 'inline') {
  const fallback = fileName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\x20-\x7e]|["\\]/g, '_');
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${type}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function tooManyAttempts(res, retryAfterMs) {
  const seconds = Math.ceil(retryAfterMs / 1000);
  const minutes = Math.ceil(seconds / 60);
  sendText(res, 429, `Too many failed logins. Try again in ${minutes} minute${minutes === 1 ? '' : 's'}.\n`, {
    'Retry-After': String(seconds),
  });
}

function challenge(res) {
  sendText(res, 401, 'Authentication required.\n', {
    'WWW-Authenticate': 'Basic realm="Paperplane", charset="UTF-8"',
  });
}

// no-store on every response, errors included: a CDN in front (Cloudflare caches .pdf and .jpg
// paths by default) must never keep a copy of a file or of a 401.
function send(res, status, contentType, body, headers = {}) {
  if (res.headersSent) {
    return;
  }
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    ...headers,
  });
  res.end(body);
}

function sendText(res, status, body, headers = {}) {
  send(res, status, 'text/plain; charset=utf-8', body, headers);
}

function sendJson(res, status, value) {
  send(res, status, 'application/json; charset=utf-8', `${JSON.stringify(value)}\n`);
}

function sendHtml(res, status, body) {
  send(res, status, 'text/html; charset=utf-8', body);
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
    <p>Files shared with <code>paperplane add</code> are served here at their private links.</p>
  </main>
</body>
</html>`;
}
