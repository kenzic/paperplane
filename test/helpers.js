import { execFile } from 'node:child_process';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '../src/home.js';

export const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
export const FAKE_TUNNEL = fileURLToPath(new URL('./fixtures/fake-tunnel.js', import.meta.url));

const tempRoots = [];
process.on('exit', () => {
  for (const root of tempRoots) {
    fsSync.rmSync(root, { recursive: true, force: true });
  }
});

export async function makeHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'paperplane-test-'));
  tempRoots.push(home);
  const p = paths(path.join(home, 'home'));
  return { root: home, p };
}

export async function writeSource(root, name, contents) {
  const dir = path.join(root, 'src');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, name);
  await fs.writeFile(file, contents);
  return file;
}

// Runs the CLI with a temp home and without Paperplane settings from the developer's shell.
// Resolves with { code, stdout, stderr, json } instead of rejecting on a non-zero exit.
// input is written to stdin; cwd sets the working directory.
export function cli(p, args, env = {}, { input, cwd } = {}) {
  const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(PAPERPLANE_|FAKE_TUNNEL_)/.test(key)));
  return new Promise((resolve) => {
    const child = execFile(
      process.execPath,
      [CLI, ...args],
      { env: { ...cleanEnv, PAPERPLANE_HOME: p.home, ...env }, timeout: 60_000, cwd },
      (error, stdout, stderr) => {
        let json = null;
        if (args.includes('--json')) {
          try {
            json = JSON.parse(stdout);
          } catch {
            // Left null so the assertion shows stdout.
          }
        }
        resolve({ code: error ? (error.code ?? 1) : 0, stdout, stderr, json });
      },
    );
    child.stdin.end(input);
  });
}

// A shell wrapper so the fake runs under this exact Node, wherever `node` points on PATH.
export async function installFakeTunnel(root) {
  const bin = path.join(root, 'fake-tunnel');
  await fs.writeFile(bin, `#!/bin/sh\nexec "${process.execPath}" "${FAKE_TUNNEL}" "$@"\n`, { mode: 0o755 });
  const stateDir = path.join(root, 'fake-tunnel-state');
  await fs.mkdir(stateDir, { recursive: true });
  return { bin, stateDir };
}

export async function startHttp(t, server) {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(
    () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  );
  return `http://127.0.0.1:${server.address().port}`;
}

export function basicAuth(username, password) {
  return { Authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
}

export function request(url, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { headers, method }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

export function abortAfterFirstChunk(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers }, (res) => {
      res.once('data', () => {
        req.destroy();
        resolve();
      });
    });
    req.on('error', (error) => {
      if (!req.destroyed) {
        reject(error);
      }
    });
  });
}

export const TEST_CONFIG = {
  'expiration.default': '12h',
  'cleanup.grace': '24h',
  'access.default': 'password',
  'links.tokenLength': 8,
  'links.extension': true,
  'links.disposition': 'inline',
  clipboard: false,
  'server.transport': 'none',
  'server.autostart': false,
  'server.port': 3232,
  'server.host': '127.0.0.1',
  'send.backend': 'textbelt',
  'send.textbelt.key': 'textbelt',
};
