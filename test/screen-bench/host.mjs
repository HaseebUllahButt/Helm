#!/usr/bin/env node
// The machine side of the screen speed test (see README.md). It starts a
// private headless sway with the test picture, and the screen engine on it.
// It then serves a small control port on 127.0.0.1: the time, a picture of
// the source (luma) and CPU counters. It writes state.json and stops all it
// started after --ttl seconds, on SIGTERM, or on GET /<secret>/stop.
//
// The engine runs in its own user and mount namespace, with /dev/null over
// /dev/uinput: its kernel keyboard would type on the owner's real desktop.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { createServer } from 'node:http';
import { createServer as netServer } from 'node:net';
import { dirname, join } from 'node:path';
import { loadavg } from 'node:os';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const cut = args.indexOf('--');
const extra = cut >= 0 ? args.slice(cut + 1) : [];
const opts = {};
for (let i = 0, own = cut >= 0 ? args.slice(0, cut) : args; i < own.length; i += 2) opts[own[i].replace(/^--/, '')] = own[i + 1];
const dir = opts.dir;
if (!dir) { console.error('host: --dir is required'); process.exit(2); }
const root = opts.root || join(dir, '..');
const [W, H] = (opts.size || '1920x1080').split('x').map(Number);
const fps = Number(opts.fps || 60);
const period = Number(opts.period || 8000);
const ttl = Number(opts.ttl || 900);
mkdirSync(dir, { recursive: true, mode: 0o700 });
const log = (m) => { try { writeFileSync(join(dir, 'host.log'), `${new Date().toISOString()} ${m}\n`, { flag: 'a' }); } catch {} };
const children = [];
let stopping = false;

/** Time this machine spent asleep since boot: boot clock (counts sleep) minus the monotonic clock (does not). */
export function sleptMs() {
  try { return Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000 - performance.now() - performance.timeOrigin + bootOrigin; } catch { return 0; }
}
const bootOrigin = (() => { try { return performance.timeOrigin - Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]) * 1000 + performance.now(); } catch { return 0; } })();

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children.reverse()) { try { process.kill(-c.pid, 'SIGTERM'); } catch { try { c.kill('SIGTERM'); } catch {} } }
  setTimeout(() => {
    for (const c of children) { try { process.kill(-c.pid, 'SIGKILL'); } catch {} }
    // sway starts the test picture in its own session: find all that use our runtime folder.
    const run = `XDG_RUNTIME_DIR=${join(dir, 'run')}\0`;
    for (const name of readdirSync('/proc')) {
      if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
      try { if (readFileSync(`/proc/${name}/environ`, 'latin1').includes(run)) process.kill(Number(name), 'SIGKILL'); } catch {}
    }
    rmSync(join(dir, 'run'), { recursive: true, force: true });
    log('stopped');
    process.exit(code);
  }, 600);
}
process.on('SIGTERM', () => stop(0));
process.on('SIGINT', () => stop(0));
setTimeout(() => { log('ttl reached'); stop(0); }, ttl * 1000).unref();

const hashOf = (paths) => {
  const h = createHash('sha256');
  const walk = (p) => {
    if (!existsSync(p)) return;
    let entries;
    try { entries = readdirSync(p, { withFileTypes: true }); } catch { h.update(p.slice(p.lastIndexOf('/'))); h.update(readFileSync(p)); return; }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) walk(join(p, e.name));
  };
  for (const p of paths) walk(p);
  return h.digest('hex').slice(0, 16);
};

function sh(cmd, a, o = {}) {
  const r = spawnSync(cmd, a, { encoding: 'utf8', maxBuffer: 64 << 20, ...o });
  if (r.status !== 0) throw new Error(`${cmd} ${a.join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').slice(-6).join(' | ')}`);
  return r.stdout;
}

function buildSource() {
  const out = join(root, 'cache', `source-${hashOf([join(here, 'source.c')])}`);
  if (existsSync(join(out, 'source'))) return join(out, 'source');
  const tmp = `${out}.tmp${process.pid}`;
  mkdirSync(tmp, { recursive: true });
  const xml = '/usr/share/wayland-protocols/stable/xdg-shell/xdg-shell.xml';
  sh('wayland-scanner', ['client-header', xml, join(tmp, 'xdg-shell-client-protocol.h')]);
  sh('wayland-scanner', ['private-code', xml, join(tmp, 'xdg-shell.c')]);
  sh('cc', ['-O2', '-o', join(tmp, 'source'), join(here, 'source.c'), join(tmp, 'xdg-shell.c'), '-I', tmp, ...sh('pkg-config', ['--cflags', '--libs', 'wayland-client']).trim().split(/\s+/), '-lm']);
  rmSync(out, { recursive: true, force: true });
  renameSync(tmp, out);
  return join(out, 'source');
}

function buildEngine(src) {
  const out = join(root, 'engines', hashOf([join(src, 'Makefile'), join(src, 'src')]));
  if (existsSync(join(out, 'relay-engine'))) return join(out, 'relay-engine');
  const tmp = `${out}.build${process.pid}`;
  mkdirSync(tmp, { recursive: true });
  cpSync(join(src, 'Makefile'), join(tmp, 'Makefile'));
  cpSync(join(src, 'src'), join(tmp, 'src'), { recursive: true });
  if (existsSync(join(src, 'packages.tsv'))) cpSync(join(src, 'packages.tsv'), join(tmp, 'packages.tsv'));
  log(`building engine from ${src}`);
  sh('make', ['-s', '-j8', '-C', tmp, 'BACKENDS=wayland', 'relay-engine']);
  mkdirSync(out, { recursive: true });
  renameSync(join(tmp, 'relay-engine'), join(out, 'relay-engine'));
  rmSync(tmp, { recursive: true, force: true });
  return join(out, 'relay-engine');
}

function viewerDir(from) {
  const to = join(dir, 'viewer');
  mkdirSync(to, { recursive: true });
  writeFileSync(join(to, 'index.html'), readFileSync(join(from, 'index.html')));
  const helm = join(from, 'helm.js');
  writeFileSync(join(to, 'viewer.js'), readFileSync(join(from, 'viewer.js'), 'utf8') + (existsSync(helm) ? `\n${readFileSync(helm, 'utf8')}` : ''));
  // A viewer may carry more files (a worker, wasm); copy all but the ones above.
  for (const e of readdirSync(from, { withFileTypes: true })) {
    if (['index.html', 'viewer.js', 'helm.js'].includes(e.name)) continue;
    cpSync(join(from, e.name), join(to, e.name), { recursive: true });
  }
  return to;
}

const freePort = () => new Promise((res, rej) => { const s = netServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); }); s.on('error', rej); });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function ticks(pid) {
  try {
    const f = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const rest = f.slice(f.lastIndexOf(')') + 2).split(' ');
    return Number(rest[11]) + Number(rest[12]);
  } catch { return null; }
}
// All processes in one process group (the engine runs under unshare and sh).
function groupTicks(pgid) {
  let sum = 0;
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const f = readFileSync(`/proc/${name}/stat`, 'utf8');
      const rest = f.slice(f.lastIndexOf(')') + 2).split(' ');
      if (Number(rest[2]) === pgid) sum += Number(rest[11]) + Number(rest[12]);
    } catch {}
  }
  return sum;
}

function grabLuma(env) {
  const r = spawnSync('grim', ['-t', 'ppm', '-'], { env, maxBuffer: 256 << 20 });
  if (r.status !== 0) throw new Error(`grim failed: ${String(r.stderr).trim()}`);
  const buf = r.stdout;
  // P6\n<w> <h>\n255\n
  let pos = 0; const fields = [];
  while (fields.length < 4) {
    while (/\s/.test(String.fromCharCode(buf[pos]))) pos++;
    let s = pos; while (!/\s/.test(String.fromCharCode(buf[pos]))) pos++;
    fields.push(buf.toString('latin1', s, pos));
  }
  pos++;
  const w = Number(fields[1]), h = Number(fields[2]);
  const y = Buffer.alloc(w * h);
  for (let i = 0, j = pos; i < w * h; i++, j += 3) y[i] = (2991 * buf[j] + 10064 * buf[j + 1] + 1016 * buf[j + 2] + 8192) >> 14;
  return { w, h, y };
}

async function main() {
  const t0 = Date.now();
  const source = buildSource();
  const engine = opts.engine || buildEngine(opts.src || join(here, '../../native/screen'));
  const viewer = viewerDir(opts.viewer || join(here, '../../native/screen/viewer'));
  log(`built in ${Date.now() - t0} ms; engine ${engine}`);
  const run = join(dir, 'run');
  rmSync(run, { recursive: true, force: true });
  mkdirSync(run, { recursive: true, mode: 0o700 });
  const conf = join(dir, 'sway.conf');
  writeFileSync(conf, [
    `output HEADLESS-1 resolution ${W}x${H} position 0 0 scale 1`,
    'xwayland disable',
    'default_border none',
    'default_floating_border none',
    'focus_follows_mouse no',
    'seat * hide_cursor 100',
    'for_window [app_id="helm-bench"] fullscreen enable',
    `exec ${source} --period ${period} --size ${W}x${H}`,
    '',
  ].join('\n'));
  const base = { PATH: process.env.PATH, HOME: process.env.HOME, LANG: 'C.UTF-8', XDG_RUNTIME_DIR: run };
  const swayEnv = { ...base, WLR_BACKENDS: 'headless', WLR_LIBINPUT_NO_DEVICES: '1', WLR_RENDERER: opts.renderer || 'pixman' };
  if (opts.scene === 'invert') swayEnv.SCREEN_BENCH_INVERT = '1';
  if (opts.scene === 'switch' || opts.scene === 'invert') swayEnv.SCREEN_BENCH_POINTERS = join(dir, 'pointers.log');
  if (opts.scene === 'switch') {
    swayEnv.SCREEN_BENCH_SWITCHES = join(dir, 'switches.log');
    swayEnv.SCREEN_BENCH_REFS = join(dir, 'switch-refs');
  }
  const swayLog = openSync(join(dir, 'sway.log'), 'w');
  const sway = spawn('sway', ['-c', conf], { env: swayEnv, stdio: ['ignore', swayLog, swayLog], detached: true });
  closeSync(swayLog);
  sway.on('error', (e) => { log(`sway: ${e.message}`); stop(1); });
  children.push(sway);
  let display = null;
  for (let i = 0; i < 100 && !display; i++) {
    await sleep(100);
    display = readdirSync(run).find((n) => /^wayland-\d+$/.test(n)) ?? null;
  }
  if (!display) throw new Error('sway did not start; see sway.log');
  const wenv = { ...base, WAYLAND_DISPLAY: display };
  // Wait for the test picture to show.
  for (let i = 0; i < 50; i++) {
    await sleep(100);
    const r = spawnSync('pgrep', ['-g', String(sway.pid), '-f', 'source --perio[d]']);
    if (r.status === 0) break;
  }
  await sleep(500);

  const port = Number(opts.port) || await freePort();
  const token = randomBytes(32).toString('hex');
  const tokenFile = join(dir, 'token');
  writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
  const engineArgs = [
    '--bind', '127.0.0.1', '--port', String(port), '--token-file', tokenFile, '--behind-tls-proxy',
    '--fps', String(fps), '--bitrate-min', '500000', '--bitrate-start', '3000000', '--bitrate-max', '16000000',
    '--backend', 'wayland', '--viewer-dir', viewer, ...extra,
  ];
  const engineLog = openSync(join(dir, 'engine.log'), 'w');
  const guard = 'mount --bind /dev/null /dev/uinput || { echo "bench: could not hide /dev/uinput" >&2; exit 99; }; exec "$0" "$@"';
  const eng = spawn('unshare', ['-rm', 'sh', '-c', guard, engine, ...engineArgs], { env: wenv, stdio: ['ignore', engineLog, engineLog], detached: true });
  closeSync(engineLog);
  eng.on('error', (e) => { log(`engine: ${e.message}`); stop(1); });
  children.push(eng);
  let caps = null;
  for (let i = 0; i < 100 && !caps; i++) {
    await sleep(100);
    if (eng.exitCode != null) break;
    try {
      const r = await fetch(`http://127.0.0.1:${port}/capabilities`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(1000) });
      if (r.ok) caps = await r.json();
    } catch {}
  }
  if (!caps) throw new Error(`engine did not start: ${readFileSync(join(dir, 'engine.log'), 'utf8').trim().split('\n').slice(-4).join(' | ')}`);

  const secret = randomBytes(16).toString('hex');
  const ctl = createServer((req, res) => {
    const [, s, what] = req.url.split('/');
    if (s !== secret) { res.writeHead(404); res.end(); return; }
    try {
      if (what === 'time') { res.end(JSON.stringify({ now: Date.now(), slept: sleptMs() })); return; }
      if (what === 'cpu') {
        res.end(JSON.stringify({ at: Date.now(), engine: groupTicks(eng.pid), sway: groupTicks(sway.pid), hz: 100, load: loadavg().map((x) => Math.round(x * 10) / 10) }));
        return;
      }
      if (swayEnv.SCREEN_BENCH_POINTERS && what === 'pointers') { res.end(readFileSync(swayEnv.SCREEN_BENCH_POINTERS)); return; }
      if (opts.scene === 'switch' && what === 'switches') { res.end(readFileSync(swayEnv.SCREEN_BENCH_SWITCHES)); return; }
      if (opts.scene === 'switch' && what === 'references') { res.end(readFileSync(swayEnv.SCREEN_BENCH_REFS)); return; }
      if (what === 'grab') {
        const g = grabLuma(wenv);
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'x-width': String(g.w), 'x-height': String(g.h) });
        res.end(g.y);
        return;
      }
      if (what === 'log') { res.end(readFileSync(join(dir, 'engine.log'), 'utf8').slice(-20000)); return; }
      if (what === 'stop') { res.end('{"stopping":true}'); stop(0); return; }
      res.writeHead(404); res.end();
    } catch (e) { res.writeHead(500); res.end(String(e.message)); }
  });
  const ctlPort = await new Promise((r) => ctl.listen(0, '127.0.0.1', () => r(ctl.address().port)));
  const state = { enginePort: port, token, ctlPort, secret, width: W, height: H, display, engine, caps, pid: process.pid, enginePid: eng.pid, startedAt: Date.now() };
  writeFileSync(join(dir, 'state.json.tmp'), JSON.stringify(state));
  renameSync(join(dir, 'state.json.tmp'), join(dir, 'state.json'));
  log(`ready on ${port}, control ${ctlPort}`);
  eng.on('exit', (c) => { log(`engine exited ${c}`); if (!stopping) stop(1); });
  sway.on('exit', (c) => { log(`sway exited ${c}`); if (!stopping) stop(1); });
}

main().catch((e) => {
  log(`error: ${e.message}`);
  writeFileSync(join(dir, 'state.json'), JSON.stringify({ error: e.message }));
  stop(1);
});
