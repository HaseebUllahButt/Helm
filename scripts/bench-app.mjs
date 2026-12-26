#!/usr/bin/env node
// Time what the owner feels, in the real app against a private Helm.
//
//   node scripts/bench-app.mjs [--from ~/.helm] [--chats 40] [--label before] [--out file.json]
//                              [--settle 0] [--requests] [--phone] [--cpu 4] [--delay 80] [--trace dir] [--keep]
//
// The private copy gets this machine's chat list and its newest and largest
// chat logs. Only harmless fields are copied: no process, socket, worktree or
// real folder, so nothing starts and no project is touched. Build the web
// app first. --settle waits so many seconds with the app open before the
// first chat opens. Each number is a middle value of several runs, in milliseconds.
import { spawnSync } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { systemChromium } from '../packages/connect/src/browser-window.js';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const argv = process.argv.slice(2);
const opt = (n, d) => { const i = argv.indexOf(`--${n}`); return i < 0 ? d : argv[i + 1]; };
const has = (n) => argv.includes(`--${n}`);
const name = opt('name', `bench-${process.pid}`);
const ROOT = join(tmpdir(), `helm-verify-${name}`);
const from = resolve(opt('from', join(homedir(), '.helm')));
const count = +opt('chats', 40);
const phone = has('phone');
const cpu = +opt('cpu', phone ? 4 : 1), delay = +opt('delay', 0);
const log = (s) => console.error(s);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mid = (a) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? +a[Math.floor(a.length / 2)].toFixed(1) : null; };
const high = (a) => { a = a.filter(Number.isFinite).sort((x, y) => x - y); return a.length ? +a[Math.min(a.length - 1, Math.floor(a.length * .95))].toFixed(1) : null; };

const verify = (...args) => {
  const r = spawnSync(process.execPath, [join(REPO, 'scripts/verify-helm.mjs'), ...args, '--name', name], { encoding: 'utf8', cwd: REPO });
  if (r.status) throw new Error(`verify-helm ${args[0]}: ${r.stderr || r.stdout}`);
  return r.stdout;
};

const SAFE = ['id', 'driver', 'engine', 'model', 'effort', 'mode', 'title', 'titleBy', 'createdAt', 'updatedAt', 'hasInput', 'prompts',
  'promptSample', 'lastSeq', 'engineModel', 'turns', 'costUsd', 'costTotalUsd', 'lastUsage', 'context', 'seenAt', 'pinnedAt', 'finishedLog'];
/** This machine's chats without anything that could start, join or move work. */
function seed(dir) {
  const saved = JSON.parse(readFileSync(join(from, 'sessions.json'), 'utf8'));
  const work = join(ROOT, 'work');
  const size = (id) => { try { return statSync(join(from, 'events', `${id}.jsonl`)).size; } catch { return 0; } };
  const sessions = saved.sessions.filter((s) => s.driver && s.driver !== 'webchat' && !s.external && !s.nativeSocket).map((s) => {
    const out = { profileId: 'fake', status: 'idle', cwd: work };
    for (const k of SAFE) if (s[k] !== undefined) out[k] = s[k];
    if (s.delegation?.parentId && !s.delegation.parentMachine && s.delegation.finishedAt) {
      const { parentId, task, depth, summary, finishedAt, requestedModel } = s.delegation;
      out.delegation = { parentId, task, depth, summary, finishedAt, requestedModel, status: 'done', settledStatus: 'done', notifyParent: false, parentGeneration: 0 };
      if (s.delegationReply) out.delegationReply = s.delegationReply;
    }
    return out;
  });
  const roots = sessions.filter((s) => !s.delegation && size(s.id) > 20_000);
  const large = [...roots].sort((a, b) => size(b.id) - size(a.id)).slice(0, Math.ceil(count / 2));
  const recent = [...roots].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, count);
  const open = [...new Set([...large, ...recent])].slice(0, count);
  // The benchmark opens these from the sidebar, so put them at the top.
  open.forEach((s, i) => { s.updatedAt = Date.now() - i * 60_000; s.title = `bench ${String(i).padStart(2, '0')}`; s.titleBy = 'user'; delete s.pinnedAt; });
  mkdirSync(join(dir, 'events'), { recursive: true, mode: 0o700 });
  for (const s of open) copyFileSync(join(from, 'events', `${s.id}.jsonl`), join(dir, 'events', `${s.id}.jsonl`), constants.COPYFILE_FICLONE);
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: saved.version, sessions, external: [], seen: {}, removedAt: {} }), { mode: 0o600 });
  return { sessions: sessions.length, open: open.map((s) => ({ id: s.id, title: s.title, bytes: size(s.id) })) };
}

/** Runs in the page: time from an action to the first frame that shows what it asked for. */
const probe = () => {
  window.__long = [];
  try { new PerformanceObserver((l) => { for (const e of l.getEntries()) window.__long.push([e.startTime, e.duration]); }).observe({ type: 'longtask', buffered: true }); } catch { /* not here */ }
  // What the app asks the machine for, and how much text comes back.
  window.__asked = [];
  const ids = new Map(), parse = JSON.parse;
  const note = (frame) => { if (typeof frame !== 'string' || !frame.startsWith('{"t":"rpc"')) return; const m = parse(frame); const p = m.params ?? {}; const row = { at: Math.round(performance.now()), method: m.method + (p.ahead ? ' ahead' : p.tail ? (p.have ? ' rest' : ' page') : p.since !== undefined ? ' since' : p.before ? ' before' : ''), kb: 0 }; ids.set(m.id, row); window.__asked.push(row); };
  for (const proto of [WebSocket.prototype, window.RTCDataChannel?.prototype]) { if (!proto) continue; const send = proto.send; proto.send = function (frame) { note(frame); return send.call(this, frame); }; }
  const web = window.fetch; window.fetch = function (url, ...rest) { window.__asked.push({ method: `http ${new URL(url?.url ?? url, location.href).pathname}`, kb: 0, at: 0 }); return web.call(this, url, ...rest); };
  JSON.parse = function (text, ...rest) { const value = parse.call(this, text, ...rest); const row = value && ids.get(value.id); if (row && 'ok' in value) { row.kb = +(text.length / 1000).toFixed(1); row.ms = Math.round(performance.now() - row.at); ids.delete(value.id); } return value; };
  window.__open = (title) => new Promise((done) => {
    const row = [...document.querySelectorAll('.thread-row')].find((n) => n.querySelector('.tri-title')?.textContent.trim() === title);
    if (!row) return done({ missing: true });
    const old = document.querySelector('.chat');
    const mark = old?.firstElementChild;
    if (mark) mark.dataset.bench = 'old';
    const t = performance.now();
    const end = t + 15_000;
    let shell = 0;
    const fire = (type) => row.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse', button: 0 }));
    fire('pointerdown'); fire('pointerup'); row.click();
    const tick = () => {
      const now = performance.now();
      const chat = document.querySelector('.chat');
      const fresh = chat && !chat.querySelector('[data-bench=old]') && document.querySelector('.thread-row.active .tri-title')?.textContent.trim() === title;
      if (fresh && !shell) shell = now - t;
      if (fresh && chat.innerText.trim().length > 40 && chat.querySelector('.msg, .turn, [data-turn]')) {
        return requestAnimationFrame(() => {
          const first = performance.now() - t;
          setTimeout(() => done({ shell, first, long: window.__long.filter(([s]) => s >= t - 5).reduce((n, [, d]) => n + d, 0) }), 500);
        });
      }
      if (now > end) return done({ timeout: true, shell });
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });
};

/** Two of these at once would only measure each other. */
async function alone() {
  const lock = join(tmpdir(), 'helm-bench-app.lock');
  for (let told = false; ; await sleep(500)) {
    try { writeFileSync(lock, String(process.pid), { flag: 'wx' }); break; } catch (error) { if (error.code !== 'EEXIST') throw error; }
    const pid = +readFileSync(lock, 'utf8');
    try { process.kill(pid, 0); } catch { rmSync(lock, { force: true }); continue; }
    if (!told) log(`another benchmark runs (${pid}); waiting`);
    told = true;
  }
  process.on('exit', () => rmSync(lock, { force: true }));
}

async function main() {
  await alone();
  if (!existsSync(join(REPO, 'apps/web/dist/index.html'))) throw new Error('build the web app first: npm --workspace @helm/web run build');
  const dir = mkdtempSync(join(tmpdir(), 'helm-bench-seed-'));
  const result = { label: opt('label', 'run'), phone, cpu, delay };
  let browser;
  try {
    const set = seed(dir);
    const t0 = performance.now();
    verify('up', '--seed', dir);
    result.daemonUp = Math.round(performance.now() - t0);
    log(`private Helm with ${set.sessions} chats, ${set.open.length} chat logs`);
    process.env.HELM_DIR = join(ROOT, 'helm');
    const { localKey, loadNetwork } = await import('../packages/protocol/network.js');
    const { hubRpc } = await import('../packages/connect/src/hub-client.js');
    const url = JSON.parse(readFileSync(join(ROOT, 'state.json'), 'utf8')).url;
    const net = loadNetwork();
    const rpc = async (method, params = {}) => {
      const a = performance.now();
      const value = await hubRpc(net, net.self, method, params, { timeout: 20_000 });
      return { ms: performance.now() - a, bytes: JSON.stringify(value).length };
    };
    await sleep(3000);
    const list = []; for (let i = 0; i < 15; i++) list.push(await rpc('session.list'));
    result.list = { ms: mid(list.map((x) => x.ms)), bytes: list[0].bytes };
    // Chats the browser never opens: how long the machine takes to read a log for
    // the first time, and how long that keeps every other request waiting.
    const cold = [], again = [], waits = [];
    let busy = true;
    const watch = (async () => { while (busy) { waits.push((await rpc('env.info')).ms); await sleep(5); } })();
    for (const s of set.open.filter((_, i) => i % 3 === 2)) {
      const read = { id: s.id, tail: 200, deferOutput: true };
      cold.push({ ms: (await rpc('session.events', read)).ms, mb: +(s.bytes / 1e6).toFixed(1) });
      again.push((await rpc('session.events', read)).ms);
    }
    busy = false; await watch;
    result.read = { cold: mid(cold.map((x) => x.ms)), coldP95: high(cold.map((x) => x.ms)), again: mid(again), otherP95: high(waits), otherMax: +Math.max(...waits).toFixed(1),
      worst: cold.sort((a, b) => b.ms - a.ms).slice(0, 2) };
    const { chromium } = await import('@playwright/test');
    const options = { headless: true, viewport: phone ? { width: 390, height: 844 } : { width: 1280, height: 800 }, isMobile: phone, hasTouch: phone, deviceScaleFactor: phone ? 2 : 1 };
    browser = await chromium.launchPersistentContext(join(ROOT, 'bench-browser'), options).catch((e) => {
      if (!systemChromium() || !/Executable doesn't exist/.test(e.message)) throw e;
      return chromium.launchPersistentContext(join(ROOT, 'bench-browser'), { ...options, executablePath: systemChromium() });
    });
    await browser.addInitScript(probe);
    const page = browser.pages()[0] ?? await browser.newPage();
    const cdp = await browser.newCDPSession(page);
    if (cpu > 1) await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
    if (delay) {
      await cdp.send('Network.enable');
      await cdp.send('Network.emulateNetworkConditions', { offline: false, latency: delay, downloadThroughput: 1.5e6, uploadThroughput: 5e5 });
    }
    const rows = () => page.waitForFunction(() => { const n = document.querySelectorAll('.thread-row').length + [...document.querySelectorAll('button')].filter((b) => /^Settled/.test(b.textContent.trim())).length; return n > 0 && { at: performance.now(), n, long: window.__long.reduce((a, [, d]) => a + d, 0) }; }, null, { timeout: 10_000, polling: 'raf' }).then((h) => h.jsonValue(), async () => {
      const file = join(tmpdir(), `helm-bench-${process.pid}.png`);
      await page.screenshot({ path: file });
      throw new Error(`no chat rows after 10 s; see ${file}\n${(await page.evaluate(() => document.body.innerText)).slice(0, 600)}`);
    });
    await page.goto(`${url}/#local=${encodeURIComponent(localKey())}`);
    const used = await rows();
    result.start = { coldFirstUse: Math.round(used.at) };
    await sleep(3000);
    const warm = [], warmLong = [];
    for (let i = 0; i < 5; i++) { await page.goto('about:blank'); await page.goto(url); const r = await rows(); await sleep(1500); warm.push(r.at); warmLong.push(await page.evaluate(() => window.__long.reduce((a, [, d]) => a + d, 0))); }
    result.start.warm = mid(warm); result.start.warmBlocked = mid(warmLong);
    log(JSON.stringify(result));
    const trace = opt('trace');
    if (trace) { mkdirSync(trace, { recursive: true }); await cdp.send('Profiler.enable'); await cdp.send('Profiler.setSamplingInterval', { interval: 200 }); await cdp.send('Profiler.start'); }
    // Idle chats sit in the Settled shelf. Open it, or only one row shows.
    const shelf = async () => {
      const button = page.getByRole('button', { name: /^Settled/ }).first();
      if (await button.isVisible().catch(() => false) && await page.locator('.thread-row').count() < 5) await button.click();
      const more = page.getByRole('button', { name: /^Show \d+ more/ }).first();
      await more.click({ timeout: 5000 });
      await page.waitForFunction(() => document.querySelectorAll('.thread-row').length > 20, null, { timeout: 5000 });
    };
    await shelf();
    await sleep(+opt('settle', 0) * 1000);
    const asked = async () => {
      const rows = await page.evaluate(() => window.__asked.splice(0)), by = {};
      for (const r of rows) { const b = by[r.method] ??= { n: 0, kb: 0, ms: [] }; b.n++; b.kb = +(b.kb + r.kb).toFixed(1); b.ms.push(r.ms); }
      return Object.fromEntries(Object.entries(by).map(([k, b]) => [k, { ...b, ms: mid(b.ms) }]));
    };
    if (has('requests')) result.askedAtStart = await asked();
    const pass = async (titles) => { const out = []; for (const title of titles) { out.push({ title, ...await page.evaluate((t) => window.__open(t), title) }); if (phone && !out.at(-1).missing) { await page.goBack(); await sleep(300); } } return out; };
    const sum = (runs) => ({ n: runs.length, shell: mid(runs.map((r) => r.shell)), first: mid(runs.map((r) => r.first)), firstP95: high(runs.map((r) => r.first)), blocked: mid(runs.map((r) => r.long)), blockedP95: high(runs.map((r) => r.long)), failed: runs.filter((r) => r.missing || r.timeout).length });
    const titles = set.open.filter((_, i) => i % 3 !== 2).slice(0, 24).map((s) => s.title);
    const first = await pass(titles);
    result.openFirst = sum(first);
    if (has('requests')) result.askedByFirstOpens = await asked();
    result.switchBack = sum((await pass([...titles.slice(-6), ...titles.slice(-6)])).slice(6));
    result.openAgain = sum(await pass(titles.slice(0, 12)));
    if (trace) { const { profile } = await cdp.send('Profiler.stop'); writeFileSync(join(trace, `app-${result.label}.cpuprofile`), JSON.stringify(profile)); }
    await page.goto('about:blank'); await page.goto(url); await rows(); await sleep(1500); await shelf().catch(() => {});
    result.openAfterReload = sum(await pass(titles.slice(12, 24)));
    await cdp.send('HeapProfiler.collectGarbage').catch(() => {});
    const { usedSize } = await cdp.send('Runtime.getHeapUsage');
    result.heapMB = Math.round(usedSize / 1e6);
    result.dom = await page.evaluate(() => document.querySelectorAll('*').length);
    result.failed = first.filter((r) => r.missing || r.timeout).map((r) => r.title + (r.missing ? ' (no row)' : ' (no message)'));
    result.worst = first.sort((a, b) => (b.first ?? 0) - (a.first ?? 0)).slice(0, 3);
  } finally {
    await browser?.close().catch(() => {});
    if (!has('keep')) verify('down');
    rmSync(dir, { recursive: true, force: true });
  }
  console.log(JSON.stringify(result, null, 2));
  if (opt('out')) writeFileSync(opt('out'), JSON.stringify(result, null, 2));
}
await main();
