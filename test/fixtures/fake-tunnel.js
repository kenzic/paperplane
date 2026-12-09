// Stands in for cloudflared and ngrok in tests. Replays their real output and behaves according to
// FAKE_TUNNEL_MODE:
//   ok              print a ready tunnel, then wait for SIGTERM
//   fail            print an error and exit 1
//   die-first:<ms>  the first run dies <ms> after becoming ready; later runs stay up
//   die-first-then-hang:<ms>  like die-first, but later runs never connect
//   ignore-sigterm  ready, but only SIGKILL stops it
// Every run gets a new URL (https://fake-<n>.trycloudflare.com) and records its argv and
// environment variable names in FAKE_TUNNEL_STATE.
import fs from 'node:fs';
import path from 'node:path';

const mode = process.env.FAKE_TUNNEL_MODE ?? 'ok';
const stateDir = process.env.FAKE_TUNNEL_STATE;
const args = process.argv.slice(2);
const isNgrok = args[0] === 'http';

let run = 1;
if (stateDir) {
  const counter = path.join(stateDir, 'runs');
  run = Number(fs.existsSync(counter) ? fs.readFileSync(counter, 'utf8') : 0) + 1;
  fs.writeFileSync(counter, String(run));
  fs.writeFileSync(
    path.join(stateDir, `run-${run}.json`),
    JSON.stringify({ args, env: Object.keys(process.env), pid: process.pid }),
  );
}
const url = `https://fake-${run}.trycloudflare.com`;

if (mode === 'fail') {
  if (isNgrok) {
    console.log(JSON.stringify({ lvl: 'crit', msg: 'command failed', err: 'authentication failed\r\n\r\nERR_NGROK_4018\r\n' }));
  } else {
    console.error('2026-12-07T21:50:18Z ERR Couldn\'t start tunnel error="Provided Tunnel token is not valid."');
  }
  process.exit(1);
}

const hang = /^die-first-then-hang:/.test(mode) && run > 1;
if (hang) {
  console.error('2026-12-07T21:50:18Z INF Requesting new quick Tunnel on trycloudflare.com...');
} else if (isNgrok) {
  console.log(JSON.stringify({ lvl: 'info', msg: 'started tunnel', obj: 'tunnels', url: url.replace('trycloudflare.com', 'ngrok-free.app') }));
} else {
  console.error('2026-12-07T21:50:18Z INF Requesting new quick Tunnel on trycloudflare.com...');
  console.error('2026-12-07T21:50:21Z INF |  Your quick Tunnel has been created! Visit it at (it may take some time to be reachable):  |');
  console.error(`2026-12-07T21:50:21Z INF |  ${url}  |`);
  console.error('2026-12-07T21:50:22Z INF Registered tunnel connection connIndex=0 location=ewr05 protocol=quic');
}

if (mode === 'ignore-sigterm') {
  process.on('SIGTERM', () => {});
} else {
  process.on('SIGTERM', () => process.exit(0));
}

const dieMatch = /^die-first(?:-then-hang)?:(\d+)$/.exec(mode);
if (dieMatch && run === 1) {
  setTimeout(() => process.exit(1), Number(dieMatch[1]));
}

setInterval(() => {}, 60_000);
