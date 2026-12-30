#!/usr/bin/env node
// Screen speed test. See README.md.
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseLink, startSlowLink } from './slow-link.mjs';

// On a machine with ananicy (why), a program started as `node` and all it
// starts (sway, the engine, Chromium) get idle CPU priority, and the viewer
// stalls behind other work. Start again under Helm's own Node name.
{
  const own = join(homedir(), '.helm', 'helm-node');
  if (process.platform === 'linux' && !process.env.SCREEN_BENCH_OWN && existsSync(own)) {
    const r = spawnSync(own, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: 'inherit', env: { ...process.env, SCREEN_BENCH_OWN: '1' } });
    process.exit(r.status ?? 1);
  }
}

const here = dirname(fileURLToPath(import.meta.url));
const repo = resolve(here, '../..');
const argv = process.argv.slice(2);
const cut = argv.indexOf('--');
const engineExtra = cut >= 0 ? argv.slice(cut + 1) : [];
const own = cut >= 0 ? argv.slice(0, cut) : argv;
const opt = {};
for (let i = 0; i < own.length; i++) {
  const k = own[i].replace(/^--/, '');
  if (i + 1 < own.length && !own[i + 1].startsWith('--')) opt[k] = own[++i]; else opt[k] = true;
}
if (opt.help) {
  console.log(readFileSync(join(here, 'README.md'), 'utf8'));
  process.exit(0);
}
const size = opt.size || '1920x1080';
const [W, H] = size.split('x').map(Number);
const scene = opt.scene || 'scroll';
if (!['scroll', 'switch', 'invert'].includes(scene)) throw new Error('Use --scene scroll, switch or invert.');
if (opt.pointer && scene !== 'switch') throw new Error('Use --pointer with --scene switch.');
if (opt['painted-pointer'] && (opt.passive || (scene !== 'invert' && !opt.pointer))) {
  throw new Error('Use --painted-pointer with --scene invert or --scene switch --pointer.');
}
if (scene === 'switch' && (W < 912 || H < 176 || opt.passive)) throw new Error('Window switches need barcode reads and at least 912x176 pixels.');
const seconds = Number(opt.seconds || 60);
const period = Number(opt.period || 8000);
const fps = Number(opt.fps || 60);
const host = opt.host || 'local';
const route = opt.route || 'direct';
const link = opt.link ? parseLink(opt.link) : null;
const warmup = Number(opt.warmup || 4);
const inputTimeout = Number(opt['input-timeout'] || (route === 'hub' && host !== 'local' ? 8000 : 4000));
const bucketS = Number(opt.bucket || (seconds >= 900 ? 60 : 10));
const root = join(homedir(), '.helm/tmp/screen-climb/bench');
const runId = `${host.replace(/[^a-zA-Z0-9_-]/g, '_')}-${Date.now().toString(36)}-${randomBytes(2).toString('hex')}`;
const runDir = join(root, 'runs', runId);
mkdirSync(runDir, { recursive: true });
const say = (m) => process.stderr.write(`[bench] ${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const cleanups = [];
let cleaned = false;
async function cleanup() {
  if (cleaned) return;
  cleaned = true;
  for (const f of cleanups.reverse()) { try { await f(); } catch (e) { say(`cleanup: ${e.message}`); } }
}
process.on('SIGINT', () => { cleanup().then(() => process.exit(130)); });
process.on('SIGTERM', () => { cleanup().then(() => process.exit(143)); });

function helm(args, { timeout = 120_000 } = {}) {
  const r = spawnSync('helm', args, { encoding: 'utf8', timeout, maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(`helm ${args.slice(0, 3).join(' ')} failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().split('\n').slice(-4).join(' | ')}`);
  return r.stdout;
}

// ---------- start the host side ----------
async function startLocal() {
  const dir = join(runDir, 'host');
  const a = [join(here, 'host.mjs'), '--dir', dir, '--root', root, '--size', size, '--fps', String(fps), '--period', String(period), '--scene', scene, '--ttl', String(seconds + warmup + 900)];
  if (opt.engine) a.push('--engine', resolve(opt.engine));
  if (opt.src) a.push('--src', resolve(opt.src));
  if (opt.viewer) a.push('--viewer', resolve(opt.viewer));
  if (opt.renderer) a.push('--renderer', opt.renderer);
  if (engineExtra.length) a.push('--', ...engineExtra);
  const child = spawn(existsSync(join(homedir(), ".helm", "helm-node")) ? join(homedir(), ".helm", "helm-node") : process.execPath, a, { stdio: 'ignore', detached: true });
  child.unref();
  cleanups.push(async () => { try { process.kill(child.pid, 'SIGTERM'); } catch {} await sleep(800); });
  const file = join(dir, 'state.json');
  for (let i = 0; i < 900; i++) {
    if (existsSync(file)) {
      const s = JSON.parse(readFileSync(file, 'utf8'));
      if (s.error) throw new Error(`host: ${s.error}`);
      return { ...s, url: `http://127.0.0.1:${s.enginePort}`, ctl: `http://127.0.0.1:${s.ctlPort}/${s.secret}`, logDir: dir };
    }
    await sleep(500);
  }
  throw new Error('host did not start in 450 s');
}

function forwardOut(machine, port) {
  const out = helm(['forward', machine, String(port), '--for', String(Math.max(1, Math.ceil((seconds + 1800) / 3600)))]);
  const local = /localhost:(\d+)|127\.0\.0\.1:(\d+)/.exec(out);
  const id = /\b([0-9a-f]{8,16})\b/.exec(out.replace(/localhost:\d+|127\.0\.0\.1:\d+/g, ''));
  if (!local) throw new Error(`helm forward said: ${out.trim()}`);
  const localPort = Number(local[1] || local[2]);
  cleanups.push(async () => { helm(['forward', 'stop', String(localPort)]); });
  return { localPort, id: id?.[1], out };
}

async function startRemote(machine) {
  // Stage the code, engine source and viewer, copy them over, start host.mjs there.
  const stage = join(runDir, 'stage');
  mkdirSync(join(stage, 'code'), { recursive: true });
  for (const f of ['host.mjs', 'source.c']) cpSync(join(here, f), join(stage, 'code', f));
  const src = resolve(opt.src || join(repo, 'native/screen'));
  if (!opt.engine) {
    mkdirSync(join(stage, 'src'), { recursive: true });
    cpSync(join(src, 'Makefile'), join(stage, 'src/Makefile'));
    cpSync(join(src, 'src'), join(stage, 'src/src'), { recursive: true });
    if (existsSync(join(src, 'packages.tsv'))) cpSync(join(src, 'packages.tsv'), join(stage, 'src/packages.tsv'));
  } else cpSync(resolve(opt.engine), join(stage, 'relay-engine'));
  cpSync(resolve(opt.viewer || join(repo, 'native/screen/viewer')), join(stage, 'viewer'), { recursive: true });
  const rroot = '.helm/tmp/screen-climb/bench';
  const rstage = `${rroot}/runs/${runId}`;
  say(`copying to ${machine}`);
  helm(['copy', machine, stage, '--target-folder', `~/${rstage}`], { timeout: 600_000 });
  // A restart can lose the launch reply after the remote host has started.
  // Stop that run before removing the files it uses to stop its own children.
  const removeStage = `run=~/${rstage}
is_host() {
  [[ -r "/proc/$pid/cmdline" ]] && mapfile -d '' -t args < "/proc/$pid/cmdline" && [[ "\${args[1]}" == "$run/code/host.mjs" ]]
}
if [[ -r "$run/host.pid" ]] && read -r pid < "$run/host.pid" && [[ "$pid" =~ ^[0-9]+$ ]] && is_host; then
  kill -TERM "$pid" || exit 1
  for ((i=0; i<100; i++)); do is_host || break; sleep 0.1; done
  if is_host; then exit 1; fi
fi
rm -rf "$run"`;
  cleanups.push(async () => { helm(['exec', machine, '--', 'bash', '-lc', removeStage]); });
  const a = [`~/${rstage}/code/host.mjs`, '--dir', `~/${rstage}/host`, '--root', `~/${rroot}`, '--size', size, '--fps', String(fps), '--period', String(period), '--scene', scene, '--ttl', String(seconds + warmup + 900), '--viewer', `~/${rstage}/viewer`];
  if (opt.engine) a.push('--engine', `~/${rstage}/relay-engine`); else a.push('--src', `~/${rstage}/src`);
  if (opt.renderer) a.push('--renderer', opt.renderer);
  if (engineExtra.length) a.push('--', ...engineExtra);
  const q = (s) => s.startsWith('~/') ? `"$HOME/${s.slice(2)}"` : `'${s.replace(/'/g, `'\\''`)}'`;
  if (opt.engine) a.splice(0, 0); // keeps order
  const cmd = `chmod +x ~/${rstage}/relay-engine 2>/dev/null; mkdir -p ~/${rstage}/host; setsid nohup node ${a.map(q).join(' ')} > ~/${rstage}/host.out 2>&1 < /dev/null & echo $! > ~/${rstage}/host.pid; echo started`;
  helm(['exec', machine, '--', 'bash', '-lc', cmd]);
  let s = null;
  for (let i = 0; i < 300 && !s; i++) {
    await sleep(2000);
    const r = spawnSync('helm', ['exec', machine, '--', 'bash', '-lc', `cat ~/${rstage}/host/state.json 2>/dev/null; true`], { encoding: 'utf8', timeout: 60_000 });
    const text = (r.stdout || '').trim();
    if (text.startsWith('{')) s = JSON.parse(text);
  }
  if (!s) throw new Error(`host on ${machine} did not start`);
  if (s.error) throw new Error(`host on ${machine}: ${s.error}`);
  const e = forwardOut(machine, s.enginePort);
  const c = forwardOut(machine, s.ctlPort);
  let enginePort = e.localPort;
  if (route === 'hub') {
    // The Helm service picks the direct channel when it is faster. To test the
    // hub route, carry the same port over the hubs only, in this process.
    const { loadNetwork } = await import(join(repo, 'packages/protocol/network.js'));
    const { startForward } = await import(join(repo, 'packages/connect/src/forward.js'));
    const net = loadNetwork();
    const id = Object.entries(net.machines).find(([, m]) => m.name === machine)?.[0];
    if (!id) throw new Error(`no machine named ${machine}`);
    const f = await startForward(net, { target: id, port: s.enginePort, localPort: 0, machine, direct: null, onError: (err) => say(`hub forward: ${err.message}`) });
    enginePort = f.port;
    cleanups.push(async () => { await f.close?.(); f.server?.close?.(); });
  }
  cleanups.push(async () => { await fetch(`http://127.0.0.1:${c.localPort}/${s.secret}/stop`, { signal: AbortSignal.timeout(5000) }).catch(() => {}); await sleep(800); });
  return { ...s, url: `http://127.0.0.1:${enginePort}`, ctl: `http://127.0.0.1:${c.localPort}/${s.secret}`, machine, rstage };
}

// ---------- numbers ----------
const quant = (a, q) => { if (!a.length) return null; const s = [...a].sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(q * (s.length - 1) + 0.5))]; };
const stat = (a) => ({ n: a.length, median: round(quant(a, 0.5)), p95: round(quant(a, 0.95)), max: round(a.length ? Math.max(...a) : null) });
const round = (x, d = 1) => x == null ? null : Math.round(x * 10 ** d) / 10 ** d;

let controlRetries = 0;
async function readControl(ctl, name) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(`${ctl}/${name}`, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } catch (error) {
      if (attempt === 2) throw new Error(`Could not read ${name} from the test host: ${error.message}`);
      controlRetries++;
      say(`Retrying the ${name} sample.`);
      await sleep(250 * (attempt + 1));
    }
  }
}

async function clockOffset(ctl, n = 15) {
  let best = null;
  for (let i = 0; i < n; i++) {
    const t0 = performance.timeOrigin + performance.now();
    const r = await readControl(ctl, 'time');
    const t1 = performance.timeOrigin + performance.now();
    const rtt = t1 - t0;
    if (!best || rtt < best.rtt) best = { rtt, offset: r.now - (t0 + t1) / 2 };
  }
  return best;
}

function ssim(a, b, w, h, y0) {
  // 8x8 blocks, mean SSIM; worst 64x64 tile; three regions of the test picture.
  const C1 = (0.01 * 255) ** 2, C2 = (0.03 * 255) ** 2;
  let sum = 0, n = 0, mse = 0, mn = 0;
  const tiles = new Map();
  const reg = { terminal: [0, 0], text: [0, 0], gradient: [0, 0] };
  const termW = Math.floor(w / 2), docH = Math.floor(h / 2);
  for (let by = y0; by + 8 <= h; by += 8) for (let bx = 0; bx + 8 <= w; bx += 8) {
    let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
    for (let y = by; y < by + 8; y++) for (let x = bx; x < bx + 8; x++) {
      const i = y * w + x, p = a[i], q = b[i];
      sa += p; sb += q; saa += p * p; sbb += q * q; sab += p * q;
      mse += (p - q) ** 2; mn++;
    }
    const ma = sa / 64, mb = sb / 64;
    const va = saa / 64 - ma * ma, vb = sbb / 64 - mb * mb, cov = sab / 64 - ma * mb;
    const s = ((2 * ma * mb + C1) * (2 * cov + C2)) / ((ma * ma + mb * mb + C1) * (va + vb + C2));
    sum += s; n++;
    const key = `${(bx / 64) | 0},${(by / 64) | 0}`;
    const t = tiles.get(key) ?? [0, 0]; t[0] += s; t[1]++; tiles.set(key, t);
    const r = bx < termW ? reg.terminal : by < docH ? reg.text : reg.gradient;
    r[0] += s; r[1]++;
  }
  let worst = 1;
  for (const [s, c] of tiles.values()) if (c >= 16) worst = Math.min(worst, s / c);
  const psnr = mse ? 10 * Math.log10(255 * 255 / (mse / mn)) : 99;
  return { ssim: round(sum / n, 4), worstTile: round(worst, 4), psnr: round(psnr, 2), terminal: round(reg.terminal[0] / reg.terminal[1], 4), text: round(reg.text[0] / reg.text[1], 4), gradient: round(reg.gradient[0] / reg.gradient[1], 4) };
}

function resample(src, sw, sh, dw, dh) {
  if (sw === dw && sh === dh) return src;
  const out = new Uint8Array(dw * dh);
  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sh / dh), y1 = Math.max(y0 + 1, Math.floor((y + 1) * sh / dh));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sw / dw), x1 = Math.max(x0 + 1, Math.floor((x + 1) * sw / dw));
      let s = 0, c = 0;
      for (let yy = y0; yy < y1; yy++) for (let xx = x0; xx < x1; xx++) { s += src[yy * sw + xx]; c++; }
      out[y * dw + x] = s / c;
    }
  }
  return out;
}

// Match every source commit to the frames that actually reached the canvas.
function measureSwitches(log, frames, start, end) {
  const events = log.trim().split('\n').map((line) => line.split(' ').map(Number));
  const samples = [];
  for (let i = 0; i + 1 < events.length; i++) {
    const [time, slot] = events[i], next = events[i + 1][0];
    if (time < start || next > end) continue;
    const draws = (frames.get(time >>> 0) || []).filter((f) => f.page === slot % 2).sort((a, b) => a.at - b.at);
    const current = draws.filter((f) => f.at < next);
    const first = draws[0], sharp = current.find((f) => f.db >= 40);
    samples.push({ phase: slot < 3 ? 'single' : slot < 19 ? 'burst' : 'settle', at: time,
      duration: next - time, drawn: current.length, firstMs: first ? round(first.at - time) : null,
      sharpMs: sharp ? round(sharp.at - time) : null, bestDb: current.length ? round(Math.max(...current.map((f) => f.db))) : null });
  }
  const phases = {};
  for (const phase of ['single', 'burst', 'settle']) {
    const subset = samples.filter((s) => s.phase === phase);
    const duration = subset.reduce((sum, s) => sum + s.duration, 0) / 1000;
    const shown = subset.filter((s) => s.drawn > 0).length;
    phases[phase] = { changes: subset.length, shownBeforeNext: shown,
      changesPerSecond: duration ? round(shown / duration) : null,
      drawnFps: duration ? round(subset.reduce((sum, s) => sum + s.drawn, 0) / duration) : null,
      firstMs: stat(subset.map((s) => s.firstMs).filter((n) => n !== null)),
      sharpMs: stat(subset.map((s) => s.sharpMs).filter((n) => n !== null)) };
  }
  return { phases, samples };
}

// Read the source pointer barcode after Chromium composes the viewer page.
async function recordPaintedPointers(page) {
  const session = await page.context().newCDPSession(page);
  const { jpegjs } = (await import('playwright-core/lib/utilsBundle')).default;
  const screen = await page.locator('#screen').boundingBox();
  const times = new Map();
  let lastPosition;
  session.on('Page.screencastFrame', ({ data, metadata, sessionId }) => {
    session.send('Page.screencastFrameAck', { sessionId }).catch(() => {});
    if (!metadata.timestamp) return;
    const image = jpegjs.decode(Buffer.from(data, 'base64'), { useTArray: true });
    const cell = 24;
    function pixel(bit, row) {
      const x = Math.floor((screen.x + (bit + 0.5) * cell * screen.width / W) * image.width / W);
      const y = Math.floor((screen.y + (row + 0.5) * cell * screen.height / H) * image.height / H);
      return image.data[(y * image.width + x) * 4];
    }
    let position = 0;
    for (let bit = 0; bit < 32; bit++) {
      const value = pixel(bit, 2), inverse = pixel(bit, 3);
      if ((value > 128) === (inverse > 128) || Math.abs(value - inverse) < 60) return;
      position = (position * 2 + Number(value > 128)) >>> 0;
    }
    if (lastPosition === position) return;
    lastPosition = position;
    const key = `${position >>> 16},${position & 65535}`;
    if (!times.has(key)) times.set(key, []);
    times.get(key).push(metadata.timestamp * 1000);
  });
  await session.send('Page.startScreencast', { format: 'jpeg', quality: 65, maxWidth: 480, maxHeight: 270, everyNthFrame: 1 });
  return times;
}

// ---------- main ----------
async function main() {
  const { chromium } = await import('playwright');
  const { systemChromium } = await import(join(repo, 'packages/connect/src/chromium-find.js'));
  say(`run ${runId}: ${host}${host !== 'local' ? ` (${route})` : ''}, ${size}, ${seconds} s, fps cap ${fps}`);
  const h = host === 'local' ? await startLocal() : await startRemote(host);
  say(`engine ready: ${h.engine}`);
  if (link) {
    const slow = await startSlowLink({ port: Number(new URL(h.url).port), ...link });
    cleanups.push(async () => slow.close());
    h.url = `http://127.0.0.1:${slow.port}`;
    say(`slow link: ${link.mbit} Mbit/s, ${link.rtt} ms round trip, ${link.loss}% loss`);
  }
  if (opt['check-reset']) {
    const { checkReset } = await import('./reset.mjs');
    await checkReset(h);
    say('The video socket recovered twice.');
  }
  let clock = host === 'local' ? { offset: 0, rtt: 0 } : await clockOffset(h.ctl);
  say(`clock offset ${round(clock.offset)} ms (round trip ${round(clock.rtt)} ms)`);

  const executablePath = process.env.HELM_TEST_CHROMIUM || systemChromium();
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}), args: ['--autoplay-policy=no-user-gesture-required'] });
  cleanups.push(async () => { await browser.close(); });
  const page = await browser.newPage({ viewport: { width: W, height: H } });
  let setup = `window.__bench.srcW = ${W};`;
  if (opt.passive) setup += 'window.__bench.read = false;';
  if (scene === 'switch') {
    const response = await fetch(`${h.ctl}/references`);
    const refs = Buffer.from(await response.arrayBuffer());
    if (!response.ok || refs.length !== 2 * 3 * 192 * 64) throw new Error('Missing window reference pixels.');
    setup += `window.__bench.references = Uint8Array.from(atob('${refs.toString('base64')}'), c => c.charCodeAt(0));`;
  }
  await page.addInitScript({ content: readFileSync(join(here, 'probe.js'), 'utf8') + '\n' + setup });
  const consoleLines = [];
  page.on('console', (m) => { if (consoleLines.length < 200) consoleLines.push(`${m.type()}: ${m.text()}`); });
  page.on('pageerror', (e) => { if (consoleLines.length < 200) consoleLines.push(`pageerror: ${e.message}`); });
  await page.goto(`${h.url}/?name=bench#token=${h.token}`);
  const first = Date.now();
  while (!(await page.evaluate(() => window.__bench.flip != null || (window.__bench.read === false && window.__bench.decoded > 0)))) {
    if (Date.now() - first > 30_000) throw new Error(`no readable frame in 30 s; page said: ${consoleLines.slice(-5).join(' | ')}`);
    await sleep(200);
  }
  say(`first frame after ${Date.now() - first} ms`);
  // A first click may only take control; it is not measured.
  if (scene !== 'switch' || opt.pointer) await page.mouse.click(W * 0.75, H * 0.3);
  await sleep(warmup * 1000);
  await page.evaluate(() => window.__bench.drain());

  const srcNow = () => Date.now() + clock.offset;
  const phaseOf = (t) => (Math.floor(t / period) % 2 === 0 ? 'moving' : 'still');
  const totals = { decodeDelay: [], drawDelay: [], handoffDelay: [], presentationDelay: [], probe: [], invalid: 0, errors: [] };
  const inputs = {};
  const pointerEvents = [];
  const paintedPointers = opt['painted-pointer'] ? await recordPaintedPointers(page) : null;
  const quality = [];
  const switchFrames = new Map();
  const series = [];
  let bucket = null;
  let lastT = null;
  let prev = null;
  const motion = { seconds: 0, distinct: 0, decoded: 0, drawn: 0, ws: 0, video: 0 };
  const still = { seconds: 0, decoded: 0, ws: 0, video: 0 };
  const cpu0 = await readControl(h.ctl, 'cpu');
  let cpuPrev = cpu0;
  const t0 = Date.now();
  const end = t0 + seconds * 1000;
  let keysOk = null;

  const newBucket = (at) => ({ at: round((at - t0) / 1000, 0), decode: [], draw: [], input: [], distinct: 0, decoded: 0, ws: 0, seconds: 0 });
  bucket = newBucket(t0);

  let collecting = false;
  async function collect() {
    if (collecting) return;
    collecting = true;
    try { await collectOnce(); } finally { collecting = false; }
  }
  async function collectOnce() {
    const d = await page.evaluate(() => window.__bench.drain());
    const ph = phaseOf(srcNow());
    if (prev) {
      const dt = (d.nowWall - prev.nowWall) / 1000;
      const ws = d.wsBytes - prev.wsBytes, video = d.chunkBytes - prev.chunkBytes, dec = d.decoded - prev.decoded, drawn = d.drawn - prev.drawn;
      const box = ph === 'moving' ? motion : still;
      box.seconds += dt; box.ws += ws; box.video += video; box.decoded += dec;
      if (ph === 'moving') motion.drawn += drawn;
      bucket.seconds += dt; bucket.ws += ws; bucket.decoded += dec;
    }
    prev = d;
    totals.invalid = d.invalid;
    totals.format = d.format; totals.native = d.native;
    totals.video = d.video;
    totals.probe.push(...d.probe);
    totals.errors.push(...d.errors);
    for (const r of d.out) {
      if (scene === 'switch' && r.ok && r.drawWall != null) {
        if (!switchFrames.has(r.t)) switchFrames.set(r.t, []);
        switchFrames.get(r.t).push({ at: r.drawWall + clock.offset, page: r.flip, db: r.textDb });
      }
      if (r.present != null) {
        totals.handoffDelay.push(r.draw - r.handoff);
        totals.presentationDelay.push(r.draw - r.present);
      }
      if (!r.ok || r.t === lastT) continue;
      lastT = r.t;
      const ref = (r.decWall + clock.offset);
      let delay = ((ref % 2 ** 32) - r.t + 2 ** 32) % 2 ** 32;
      if (delay > 2 ** 31) delay -= 2 ** 32;
      // The still frame carries the phase start, not its draw time.
      const full = ref - delay;
      if (Math.round(full) % period === 0) continue;
      totals.decodeDelay.push(delay); bucket.decode.push(delay);
      if (r.drawWall != null) { const dd = delay + (r.drawWall - r.decWall); totals.drawDelay.push(dd); bucket.draw.push(dd); }
      if (r.drawWall != null && phaseOf(full) === 'moving') { motion.distinct++; bucket.distinct++; }
    }
  }

  async function measureInput(kind, phase) {
    const type = kind === 'move' ? 'pointermove' : kind === 'key' ? 'keydown' : 'pointerdown';
    await page.evaluate(([k, t, to]) => window.__bench.arm(k, t, to), [kind === 'move' ? 'move' : 'flip', type, inputTimeout]);
    if (kind === 'click') await page.mouse.click(W * (0.55 + Math.random() * 0.4), H * (0.2 + Math.random() * 0.25));
    else if (kind === 'key') await page.keyboard.press('a');
    else await page.mouse.move(Math.round(W * (0.05 + Math.random() * 0.4)), Math.round(H * (0.2 + Math.random() * 0.7)));
    const r = await page.evaluate(() => window.__bench.result());
    if (kind === 'move' && r.draw && (opt.pointer || scene === 'invert')) {
      pointerEvents.push({ phase, pos: r.draw.rec.pos, input: r.since, decode: r.draw.rec.decodedAt,
        display: r.draw.at, offset: clock.offset });
    }
    const key = `${kind}:${phase}`;
    const box = inputs[key] ??= { decode: [], draw: [], timeouts: 0 };
    if (r.timeout && !r.draw) { box.timeouts++; return; }
    if (r.decode) box.decode.push(r.decode.at - r.since);
    if (r.draw) { box.draw.push(r.draw.at - r.since); bucket.input.push(r.draw.at - r.since); }
  }

  async function checkKeys() {
    if (keysOk !== null) return keysOk;
    const log = await fetch(`${h.ctl}/log`).then((r) => r.text()).catch(() => '');
    if (/keys: uinput/.test(log)) throw new Error('the engine opened a kernel keyboard; stopping so no key reaches a real desktop');
    if (/keys: virtual-keyboard/.test(log)) keysOk = true;
    return keysOk;
  }

  async function sampleQuality(sinceStill) {
    const [v, s] = await Promise.all([
      page.evaluate(() => window.__bench.grabLuma()),
      fetch(`${h.ctl}/grab`).then(async (r) => ({ w: Number(r.headers.get('x-width')), h: Number(r.headers.get('x-height')), y: new Uint8Array(await r.arrayBuffer()) })),
    ]);
    if (!v) return;
    let vy = new Uint8Array(Buffer.from(v.b64, 'base64'));
    let sy = s.y, w = s.w, hh = s.h;
    if (v.w !== s.w || v.h !== s.h) {
      // Compare at the smaller size.
      if (v.w * v.h < s.w * s.h) { sy = resample(s.y, s.w, s.h, v.w, v.h); w = v.w; hh = v.h; }
      else vy = resample(vy, v.w, v.h, s.w, s.h);
    }
    const band = Math.ceil((24 * 4 + 8) * hh / H / 8) * 8;
    if (opt.dump && quality.length < 6) {
      const pgm = (y) => Buffer.concat([Buffer.from(`P5\n${w} ${hh}\n255\n`), Buffer.from(y.buffer, y.byteOffset, w * hh)]);
      writeFileSync(join(runDir, `q${quality.length}-source.pgm`), pgm(sy));
      writeFileSync(join(runDir, `q${quality.length}-viewer.pgm`), pgm(vy));
    }
    quality.push({ at: round((Date.now() - t0) / 1000, 1), sinceStill, stream: `${v.w}x${v.h}`, ...ssim(sy, vy, w, hh, band) });
  }

  const collector = setInterval(() => { collect().catch((e) => say(`collect: ${e.message}`)); }, 1000);
  const cycle = scene === 'invert' ? ['click', 'move', 'move', 'key', 'move', 'move'] : ['click', 'key', 'move'];
  let ci = 0;
  let lastPhaseStart = null;
  let qDone = new Set();
  let lastOffsetCheck = Date.now();
  const qTargets = [300, 1000, 3000].filter((x) => x < period * 0.45);
  while (Date.now() < end) {
    const t = srcNow();
    const ph = phaseOf(t);
    const inPhase = t % period;
    const phaseStart = t - inPhase;
    if (phaseStart !== lastPhaseStart) { lastPhaseStart = phaseStart; qDone = new Set(); }
    if (Date.now() - bucket.at * 1000 - t0 >= bucketS * 1000) {
      const cpu = await readControl(h.ctl, 'cpu').catch((e) => { say(e.message); return null; });
      const cpuPct = cpu ? round(((cpu.engine - cpuPrev.engine) / cpu.hz) / ((cpu.at - cpuPrev.at) / 1000) * 100) : null;
      if (cpu) cpuPrev = cpu;
      series.push({ at: bucket.at, decodeMs: stat(bucket.decode), drawMs: stat(bucket.draw), inputMs: stat(bucket.input), fps: round(bucket.distinct / Math.max(1, bucket.seconds)), kbps: round(bucket.ws * 8 / 1000 / Math.max(1, bucket.seconds), 0), engineCpu: cpuPct });
      bucket = newBucket(Date.now());
    }
    if (host !== 'local' && Date.now() - lastOffsetCheck > 60_000) {
      lastOffsetCheck = Date.now();
      const c = await clockOffset(h.ctl, 5).catch((e) => { say(e.message); return null; });
      if (c && c.rtt < clock.rtt * 1.5 + 2) clock = { offset: clock.offset * 0.7 + c.offset * 0.3, rtt: Math.min(clock.rtt, c.rtt) };
    }
    if (scene === 'switch') {
      if (opt.pointer) {
        const phase = t % 12000;
        await measureInput('move', phase < 6000 ? 'single' : phase < 8000 ? 'burst' : 'settle');
        await sleep(125);
      } else await sleep(50);
      continue;
    }
    if (ph === 'still') {
      const due = qTargets.find((q) => inPhase >= q && !qDone.has(q));
      if (due != null) {
        qDone.add(due);
        if (inPhase < due + 400) await sampleQuality(due).catch((e) => say(`quality: ${e.message}`));
        continue;
      }
      if (!opt.passive && inPhase >= period * 0.45 && inPhase < period * 0.85) {
        const kind = cycle[ci++ % cycle.length];
        if (kind === 'key' && !(await checkKeys())) continue;
        const dispatch = Date.now();
        await measureInput(kind, 'idle');
        await sleep(scene === 'invert' ? Math.max(0, dispatch + 250 - Date.now()) : 250);
        continue;
      }
      await sleep(20);
      continue;
    }
    // Moving.
    if (opt.passive || inPhase > period - 500) { await sleep(20); continue; }
    const kind = cycle[ci++ % cycle.length];
    if (kind === 'key' && !(await checkKeys())) continue;
    const dispatch = Date.now();
    await measureInput(kind, 'busy');
    await sleep(scene === 'invert' ? Math.max(0, dispatch + 250 - Date.now()) : 250);
  }
  clearInterval(collector);
  await collect();
  const cpu1 = await readControl(h.ctl, 'cpu');
  const engineLog = await fetch(`${h.ctl}/log`).then((r) => r.text()).catch(() => '');
  const run = (cpu1.at - cpu0.at) / 1000;

  const qBy = {};
  for (const q of quality) (qBy[q.sinceStill] ??= []).push(q);
  const third = Math.max(1, Math.floor(quality.length / 3));
  const lastQ = quality.slice(-third), firstQ = quality.slice(0, third);
  const med = (a, k) => round(quant(a.map((x) => x[k]), 0.5), 4);
  const result = {
    run: runId, when: new Date().toISOString(), host, route: host === 'local' ? 'loopback' : route, size, seconds, period, fpsCap: fps,
    engine: h.engine, engineArgs: engineExtra, clock: { offsetMs: round(clock.offset), rttMs: round(clock.rtt), controlRetries },
    frameDelayMs: { decoded: stat(totals.decodeDelay), drawn: stat(totals.drawDelay) },
    inputToPictureMs: Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, { drawn: stat(v.draw), decoded: stat(v.decode), timeouts: v.timeouts }])),
    fps: { distinctSourceFramesShown: round(motion.distinct / Math.max(1, motion.seconds)), decodedMoving: round(motion.decoded / Math.max(1, motion.seconds)), decodedStill: round(still.decoded / Math.max(1, still.seconds)) },
    kbps: { moving: round(motion.ws * 8 / 1000 / Math.max(1, motion.seconds), 0), still: round(still.ws * 8 / 1000 / Math.max(1, still.seconds), 0) },
    cpuPercentOneCore: { engine: round((cpu1.engine - cpu0.engine) / cpu1.hz / run * 100), compositor: round((cpu1.sway - cpu0.sway) / cpu1.hz / run * 100) },
    quality: {
      bySinceStillMs: Object.fromEntries(Object.entries(qBy).map(([k, v]) => [k, { n: v.length, ssim: med(v, 'ssim'), worstTile: med(v, 'worstTile'), psnr: round(quant(v.map((x) => x.psnr), 0.5), 2), terminal: med(v, 'terminal'), text: med(v, 'text'), gradient: med(v, 'gradient') }])),
      drift: { firstThirdSsim: med(firstQ, 'ssim'), lastThirdSsim: med(lastQ, 'ssim') },
      samples: quality,
    },
    probe: { frameFormat: totals.format, viewerStats: totals.native, medianMs: round(quant(totals.probe, 0.5), 2), p95Ms: round(quant(totals.probe, 0.95), 2), unreadableFrames: totals.invalid, errors: [...new Set(totals.errors)].slice(0, 10),
      video: totals.video?.submitted || totals.video?.callbacks
        ? { ...totals.video, handoffToDisplayMs: stat(totals.handoffDelay), presentationToDisplayMs: stat(totals.presentationDelay) }
        : null },
    loadAverage: { viewerMachine: loadavg().map((x) => round(x, 1)), host: cpu1.load },
    keys: keysOk ? 'virtual keyboard (kernel keyboard hidden)' : 'not tested',
    series,
    engineLogTail: engineLog.split('\n').filter((l) => l && !/x264 \[info\]|\] [WN]: /.test(l)).slice(-15),
    pageConsole: consoleLines.slice(-20),
  };
  if (pointerEvents.length) {
    const response = await fetch(`${h.ctl}/pointers`);
    if (!response.ok) throw new Error('Missing source pointer log.');
    const byPosition = new Map();
    for (const line of (await response.text()).trim().split('\n')) {
      const [arrival, commit, x, y] = line.split(' ').map(Number);
      const key = `${x},${y}`;
      if (!byPosition.has(key)) byPosition.set(key, []);
      byPosition.get(key).push({ arrival, commit });
    }
    result.pointerSamples = pointerEvents.map(({ phase, pos, input, decode, display, offset }) => {
      const times = byPosition.get(pos.join(',')) || [];
      const start = input + offset;
      const nearest = times.reduce((a, b) => !a || Math.abs(b.arrival - start) < Math.abs(a.arrival - start) ? b : a, null);
      const painted = paintedPointers?.get(pos.join(','))?.find(t => t >= input);
      return { phase, total: round(display - input), decodeToDisplay: round(display - decode),
        ...(paintedPointers ? { composedMs: painted == null ? null : round(painted - input) } : {}),
        ...(nearest ? { inputToSource: round(nearest.arrival - start), sourceToCommit: round(nearest.commit - nearest.arrival),
          commitToDecode: round(decode + offset - nearest.commit) } : {}) };
    });
  }
  if (scene === 'switch') {
    const resp = await fetch(`${h.ctl}/switches`);
    if (!resp.ok) throw new Error('Missing window switch log.');
    const switches = measureSwitches(await resp.text(), switchFrames, t0 + clock.offset, end + clock.offset);
    return { run: runId, host, route: result.route, size, seconds, fpsCap: fps, scene, switches, inputToPictureMs: result.inputToPictureMs, pointerSamples: result.pointerSamples,
      cpuPercentOneCore: result.cpuPercentOneCore, kbps: round((motion.ws + still.ws) * 8 / 1000 / Math.max(1, motion.seconds + still.seconds)),
      engine: h.engine, engineArgs: engineExtra, clock: result.clock, probe: result.probe, loadAverage: result.loadAverage };
  }
  return result;
}

function table(r) {
  const f = (s) => s?.n ? `${s.median} / ${s.p95}` : '-';
  if (r.switches) {
    const phases = Object.entries(r.switches.phases).map(([phase, v]) =>
      `${phase}: ${v.shownBeforeNext}/${v.changes} windows shown in time, ${v.changesPerSecond}/s, ${v.drawnFps} current frames/s, first ${f(v.firstMs)} ms, sharp ${f(v.sharpMs)} ms (${v.sharpMs.n}/${v.changes})`);
    for (const [key, v] of Object.entries(r.inputToPictureMs)) {
      phases.push(`${key}: pointer to decoded ${f(v.decoded)} ms, displayed ${f(v.drawn)} ms (n ${v.drawn.n}, timeouts ${v.timeouts})`);
    }
    return phases.join('\n');
  }
  const lines = [
    `Screen bench ${r.run}  (${r.host}, ${r.route}, ${r.size}, ${r.seconds} s)`,
    `frame delay ms, median / p95   decoded ${f(r.frameDelayMs.decoded)}   drawn ${f(r.frameDelayMs.drawn)}`,
    ...Object.entries(r.inputToPictureMs).map(([k, v]) => `input to picture ${k.padEnd(11)} drawn ${f(v.drawn)}  (n ${v.drawn.n}, timeouts ${v.timeouts})`),
    `fps shown while moving ${r.fps.distinctSourceFramesShown}   kbps moving ${r.kbps.moving} still ${r.kbps.still}`,
    `engine CPU ${r.cpuPercentOneCore.engine}% of one core   compositor ${r.cpuPercentOneCore.compositor}%`,
    ...Object.entries(r.quality.bySinceStillMs).map(([k, v]) => `quality ${String(k).padStart(4)} ms after stop: SSIM ${v.ssim} (worst tile ${v.worstTile}, text ${v.text}, terminal ${v.terminal}) PSNR ${v.psnr}  n ${v.n}`),
    `quality drift: first third SSIM ${r.quality.drift.firstThirdSsim}, last third ${r.quality.drift.lastThirdSsim}`,
    `probe cost ${r.probe.medianMs} ms median; unreadable frames ${r.probe.unreadableFrames}`,
    ...(r.probe.video ? [`video handoff to expected display ${f(r.probe.video.handoffToDisplayMs)} ms; missed callbacks ${r.probe.video.skippedCallbacks}, unmatched timestamps ${r.probe.video.unmatched}`] : []),
  ];
  return lines.join('\n');
}

main().then(async (r) => {
  await cleanup();
  const file = opt.out ? resolve(opt.out) : join(runDir, 'result.json');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(r, null, 2));
  if (opt.save) {
    const f = join(here, 'baseline', `${opt.save}.json`);
    mkdirSync(dirname(f), { recursive: true });
    writeFileSync(f, JSON.stringify(r.quality ? { ...r, quality: { ...r.quality, samples: r.quality.samples.slice(0, 40) } } : r, null, 2));
  }
  if (!opt.keep) rmSync(join(runDir, 'stage'), { recursive: true, force: true });
  console.log(opt.json ? JSON.stringify(r) : `${table(r)}\nfull result: ${file}`);
  process.exit(0);
}).catch(async (e) => {
  say(`failed: ${e.stack || e.message}`);
  await cleanup();
  process.exit(1);
});
