/*
 * Tests the relay Worker (../relay) in the local Workers runtime.
 *
 * Run: node relay-test.js
 * Needs wrangler: `npx wrangler` by default, or set WRANGLER to its path.
 */
'use strict';

const { spawn, spawnSync } = require('child_process');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

const RELAY_DIR = path.resolve(__dirname, '..', 'relay');
const ORIGIN = 'https://allowed.example';
const START_TIMEOUT = 120000;

let failures = 0;
function check(cond, what) {
  if (cond) console.log('  ok   ' + what);
  else { failures++; console.log('  FAIL ' + what); }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startWrangler(port) {
  const own = process.env.WRANGLER;
  const args = [
    'dev', '--ip', '127.0.0.1', '--port', String(port), '--inspector-port', '0',
    '--var', 'ALLOWED_ORIGINS:' + ORIGIN, '--show-interactive-dev-session=false',
  ];
  const opts = {
    cwd: RELAY_DIR,
    env: Object.assign({}, process.env, { WRANGLER_SEND_METRICS: 'false', CI: '1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  let child;
  if (process.platform === 'win32') {
    // npx and wrangler are .cmd files, which need a shell on Windows.
    const exe = own ? '"' + own + '"' : 'npx --yes wrangler';
    child = spawn(exe + ' ' + args.join(' '), Object.assign({ shell: true }, opts));
  } else {
    // Own process group, so stop() can end wrangler and workerd together.
    const o = Object.assign({ detached: true }, opts);
    child = own ? spawn(own, args, o) : spawn('npx', ['--yes', 'wrangler'].concat(args), o);
  }
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  return { child, log: () => log };
}

function stop(child) {
  if (child.exitCode !== null) return;
  // Synchronous: Node ends its child processes when it exits, taskkill included.
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try { process.kill(-child.pid, 'SIGTERM'); } catch (_) { child.kill('SIGTERM'); }
  }
}

async function waitUp(base, w) {
  const until = Date.now() + START_TIMEOUT;
  while (Date.now() < until) {
    if (w.child.exitCode !== null) throw new Error('wrangler dev exited:\n' + w.log());
    try {
      const res = await fetch(base + '/');
      if (res.status === 200) return await res.text();
    } catch (_) { /* not up yet */ }
    await sleep(500);
  }
  throw new Error('wrangler dev did not start:\n' + w.log());
}

/** Opens a socket; resolves {ws, status} where status is the HTTP status if refused. */
function connect(url, origin) {
  return new Promise((resolve) => {
    const ws = new WebSocket(url, origin === null ? {} : { origin: origin || ORIGIN });
    ws.binaryType = 'nodebuffer';
    const inbox = [];
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      const m = isBinary ? data : String(data);
      const w = waiters.shift();
      if (w) w(m); else inbox.push(m);
    });
    ws.next = (ms) => new Promise((res, rej) => {
      if (inbox.length) { res(inbox.shift()); return; }
      const t = setTimeout(() => {
        const i = waiters.indexOf(done);
        if (i >= 0) waiters.splice(i, 1);
        rej(new Error('timed out waiting for a message'));
      }, ms || 5000);
      const done = (m) => { clearTimeout(t); res(m); };
      waiters.push(done);
    });
    ws.closed = new Promise((res) => ws.once('close', (code) => res(code)));
    ws.once('open', () => resolve({ ws, status: 101 }));
    ws.once('unexpected-response', (req, res) => { resolve({ ws: null, status: res.statusCode }); req.destroy(); });
    ws.once('error', () => resolve({ ws: null, status: 0 }));
  });
}

const id = () => crypto.randomBytes(16).toString('hex');

async function main() {
  const port = await freePort();
  const base = 'http://127.0.0.1:' + port;
  const wsBase = 'ws://127.0.0.1:' + port;
  console.log('Starting wrangler dev on port ' + port + '...');
  const w = startWrangler(port);
  try {
    check((await waitUp(base, w)).trim() === 'PastePort relay', 'GET / answers');

    console.log('Requests it refuses');
    check((await fetch(base + '/r/xyz?role=send')).status === 404, 'bad id: 404');
    check((await fetch(base + '/r/' + id() + '?role=send')).status === 426, 'not a WebSocket: 426');
    check((await connect(wsBase + '/r/' + id() + '?role=both')).status === 400, 'bad role: 400');
    check((await connect(wsBase + '/r/' + id() + '?role=send', 'https://evil.example')).status === 403, 'other site: 403');
    check((await connect(wsBase + '/r/' + id() + '?role=send', null)).status === 403, 'no Origin: 403');

    console.log('Pairing');
    const r1 = id();
    const a = (await connect(wsBase + '/r/' + r1 + '?role=send')).ws;
    check(!!a, 'sender connects');
    await sleep(300);
    const b = (await connect(wsBase + '/r/' + r1 + '?role=recv')).ws;
    check(!!b, 'receiver connects');
    check(await a.next() === 'ready', 'sender gets "ready"');
    check(await b.next() === 'ready', 'receiver gets "ready"');
    check((await connect(wsBase + '/r/' + r1 + '?role=send')).status === 409, 'second sender: 409');

    console.log('Forwarding');
    a.send('not forwarded');
    const big = crypto.randomBytes(128 * 1024 + 17);
    a.send(big);
    const got = await b.next();
    check(Buffer.isBuffer(got) && got.equals(big), 'binary sender -> receiver (text is not forwarded)');
    const back = crypto.randomBytes(300);
    b.send(back);
    const got2 = await a.next();
    check(Buffer.isBuffer(got2) && got2.equals(back), 'binary receiver -> sender');

    // Many messages in a row arrive complete and in order.
    const N = 400;
    const SIZE = 128 * 1024;
    const t0 = Date.now();
    let ok = true;
    const recvAll = (async () => {
      for (let i = 0; i < N; i++) {
        const m = await b.next(20000);
        if (!Buffer.isBuffer(m) || m.length !== SIZE || m.readUInt32BE(0) !== i) ok = false;
      }
    })();
    for (let i = 0; i < N; i++) {
      const m = Buffer.alloc(SIZE, i & 0xff);
      m.writeUInt32BE(i, 0);
      a.send(m);
      while (a.bufferedAmount > 8 * 1024 * 1024) await sleep(5);
    }
    await recvAll;
    const secs = (Date.now() - t0) / 1000;
    check(ok, N + ' x 128 KiB in order (' + (N * SIZE / 1048576 / secs).toFixed(1) + ' MiB/s locally)');

    console.log('Closing');
    a.close(1000);
    check(await Promise.race([b.closed, sleep(5000).then(() => 'timeout')]) !== 'timeout', 'receiver closed when the sender leaves');

    const r2 = id();
    const c = (await connect(wsBase + '/r/' + r2 + '?role=recv')).ws;
    const d = (await connect(wsBase + '/r/' + r2 + '?role=send')).ws;
    check(await c.next() === 'ready' && await d.next() === 'ready', 'receiver first: both get "ready"');
    // A socket that drops without closing: noticed once forwarding to it fails
    // (the browsers send heartbeats).
    d.terminate();
    const beat = setInterval(() => { try { c.send(Buffer.alloc(17)); } catch (_) { /* closed */ } }, 1000);
    const dropped = await Promise.race([c.closed, sleep(30000).then(() => 'timeout')]);
    clearInterval(beat);
    check(dropped !== 'timeout', 'receiver closed when the sender drops');
  } finally {
    stop(w.child);
  }
  console.log(failures ? failures + ' check(s) failed' : 'All relay checks passed');
  process.exit(failures ? 1 : 0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
