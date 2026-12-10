import { parseArgs } from 'node:util';
import { isLocalUrl, serverStatus, startServer, stopServer } from '../daemon.js';
import { formatDuration } from '../expiration.js';
import { tildify } from '../home.js';
import { isLoopbackHost, serverRun } from '../server-run.js';
import { emit } from '../term.js';

export const usage = `paperplane server start [--transport none|cloudflare|ngrok] [--port N] [--foreground] [--json]
  paperplane server stop [--json]
  paperplane server status [--json]`;

export async function run(argv, ctx) {
  const [subcommand, ...rest] = argv;
  switch (subcommand) {
    case 'start':
      return start(rest, ctx);
    case 'stop':
      return stop(rest, ctx);
    case 'status':
      return status(rest, ctx);
    case 'run':
      return runDaemon(rest, ctx);
    default:
      throw new Error(`Usage: ${usage}`);
  }
}

async function start(argv, ctx) {
  const { values } = parseArgs({
    args: argv,
    options: {
      transport: { type: 'string', short: 't' },
      port: { type: 'string', short: 'p' },
      foreground: { type: 'boolean', default: false },
      json: { type: 'boolean', default: false },
    },
  });
  const port = values.port === undefined ? undefined : parsePort(values.port);
  const runForeground = values.foreground
    ? (settings) => serverRun({ p: ctx.p, config: ctx.config, ...settings, foreground: true })
    : undefined;
  const result = await startServer(ctx.p, ctx.config, { transport: values.transport, port, runForeground });

  // In the foreground the server keeps running in this process and logs to the terminal.
  if (result.foreground) {
    return;
  }

  const s = result.state;
  if (!result.already && s.transport.mode === 'quick') {
    ctx.warnings.push(
      'Quick-tunnel URLs change every time the server starts. For a stable URL, set transport.cloudflare.token and transport.cloudflare.hostname.',
    );
  }
  if (s.transport.name === 'none' && !ctx.config['server.publicUrl']) {
    ctx.warnings.push(
      'Links only open on this computer. To reach them from your phone, use --transport cloudflare or ngrok, or set server.publicUrl.',
    );
  }
  // Everyone reaching a loopback server through the user's own proxy arrives from 127.0.0.1.
  const exposed = ctx.config['server.publicUrl'] && !isLocalUrl(ctx.config['server.publicUrl']);
  if (s.transport.name === 'none' && exposed && isLoopbackHost(s.host) && !s.trustProxy) {
    ctx.warnings.push(
      'Failed logins are counted for all visitors together, so a few wrong passwords from anyone lock everyone out for a while. If the proxy in front of this server adds X-Forwarded-For, count them per visitor instead: paperplane config set server.trustProxy true',
    );
  }

  emit(ctx, { already: result.already, server: summarize(s) }, () => {
    console.log(result.already ? `The server is already running (pid ${s.pid}).` : `Paperplane is running (pid ${s.pid}).`);
    printServer(s);
  });
}

async function stop(argv, ctx) {
  parseArgs({ args: argv, options: { json: { type: 'boolean', default: false } } });
  const result = await stopServer(ctx.p);
  emit(ctx, { wasRunning: result.wasRunning, forced: result.forced ?? false }, () => {
    if (!result.wasRunning) {
      console.log("The server wasn't running.");
    } else if (result.forced) {
      console.log("Stopped the server. It didn't exit within 10s, so it was killed.");
    } else {
      console.log('Stopped the server.');
    }
  });
}

async function status(argv, ctx) {
  parseArgs({ args: argv, options: { json: { type: 'boolean', default: false } } });
  const s = await serverStatus(ctx.p, ctx.config);
  ctx.warnings.push(...s.warnings);
  const { warnings, ...value } = s;

  emit(ctx, value, () => {
    if (!s.running) {
      console.log('The server is stopped.');
      console.log(`  Transport:  ${s.transport} (configured)`);
      console.log(`  Links:      ${s.activeLinks} active`);
      console.log(`  Log:        ${tildify(s.logFile)}`);
      console.log('Start it with: paperplane server start');
      return;
    }
    console.log(`The server is running (pid ${s.pid}, up ${formatDuration(s.uptimeMs)}${s.healthy ? '' : ', not answering health checks'}).`);
    console.log(`  Transport:  ${s.transport} (${s.mode}${s.tunnel.state !== 'none' ? `, tunnel ${s.tunnel.state}` : ''})`);
    console.log(`  Public URL: ${s.publicUrl ?? '(none while the tunnel restarts)'}`);
    console.log(`  Local URL:  ${s.localUrl}`);
    console.log(`  Links:      ${s.activeLinks} active`);
    console.log(`  Log:        ${tildify(s.logFile)}`);
  });
}

// The detached server process. `server start` spawns this with resolved settings.
async function runDaemon(argv, ctx) {
  const { values } = parseArgs({
    args: argv,
    options: {
      instance: { type: 'string' },
      transport: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
    },
  });
  await serverRun({
    p: ctx.p,
    config: ctx.config,
    instance: values.instance,
    transportName: values.transport,
    port: parsePort(values.port),
    host: values.host,
  });
}

function printServer(s) {
  console.log(`  Transport:  ${s.transport.name} (${s.transport.mode})`);
  console.log(`  Public URL: ${s.publicUrl}`);
  if (s.publicUrl !== s.localUrl) {
    console.log(`  Local URL:  ${s.localUrl}`);
  }
}

function summarize(s) {
  return {
    pid: s.pid,
    transport: s.transport.name,
    mode: s.transport.mode,
    publicUrl: s.publicUrl,
    localUrl: s.localUrl,
    port: s.port,
    startedAt: s.startedAt,
  };
}

function parsePort(value) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error('--port takes a number from 1 to 65535 (or 0 for any free port).');
  }
  return port;
}
