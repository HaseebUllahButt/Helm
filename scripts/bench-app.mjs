#!/usr/bin/env node
// Time what the owner feels, in the real app against a private Helm.
//
//   node scripts/bench-app.mjs [--from ~/.helm] [--chats 40] [--label before] [--out file.json]
//                              [--settle 0] [--requests] [--phone] [--cpu 4] [--delay 80] [--trace dir] [--keep]
//   node scripts/bench-app.mjs --daily [--phone] [--delay 80]
//   node scripts/bench-app.mjs --wire [--down 12] [--up 6] [--rtt 600]
//
// --daily times what the owner does in a chat: type, send, read, scroll, search.
// --wire puts a slow link (KB/s each way, round trip in ms) between a phone
// and the hub. It counts the bytes of each step and what they were.
// The private copy gets this machine's chat list and its newest and largest
// chat logs. Only harmless fields are copied: no process, socket, worktree or
// real folder, so nothing starts and no project is touched. Build the web
// app first. --settle waits so many seconds with the app open before the
// first chat opens. Each number is a middle value of several runs, in milliseconds.
import { spawnSync } from 'node:child_process';
import { copyFileSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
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
const count = +opt('chats', has('wire') ? 12 : 40);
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

/**
 * A slow link in front of `port`. All connections share its speed, as on a
 * phone. Chromium's own slow-network setting leaves WebSockets at full speed.
 */
async function slowLink(port, { down, up, rtt }) {
  const count = { down: 0, up: 0 }, open = new Set(), asks = [], born = performance.now();
  let cut = false, slow = false;
  const lane = (key, rate) => {
    let free = 0;
    return (from, to) => {
      const queue = [];
      from.on('data', (data) => {
        // Small pieces, or one large file would keep every other connection waiting.
        for (let i = 0; i < data.length; i += 1400) {
          const piece = data.subarray(i, i + 1400), now = performance.now();
          free = slow ? Math.max(free, now) + piece.length / rate : now;
          queue.push(piece);
          // Timers that end in the same millisecond can fire in any order. The queue keeps the bytes in theirs.
          setTimeout(() => { const next = queue.shift(); count[key] += next.length; if (!to.destroyed) to.write(next); }, slow ? free - now + rtt / 2 : 0);
        }
        from.pause();
        setTimeout(() => from.resume(), Math.max(0, free - performance.now() - 200));
      });
      from.on('end', () => setTimeout(() => to.end(), Math.max(0, free - performance.now()) + rtt / 2 + 5));
      from.on('error', () => to.destroy());
      from.on('close', () => setTimeout(() => to.destroy(), Math.max(0, free - performance.now()) + rtt / 2 + 50));
    };
  };
  const downLane = lane('down', down), upLane = lane('up', up);
  const server = createServer((phone) => {
    if (cut) return phone.destroy();
    const hub = connect(port, '127.0.0.1');
    open.add(phone); phone.on('close', () => open.delete(phone));
    phone.setNoDelay(); hub.setNoDelay();
    // Also what the service worker asks for: the page's own log misses that.
    phone.on('data', (d) => { const m = /^(GET|POST) (\S+)/.exec(d.subarray(0, 300).toString('latin1')); if (m) asks.push(`${((performance.now() - born) / 1000).toFixed(1)} s ${Math.round(count.down / 1000)} KB ${m[1]} ${m[2]}`); });
    downLane(hub, phone); upLane(phone, hub);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { port: server.address().port, count, asks, close: () => { for (const s of open) s.destroy(); server.close(); },
    slow(on) { slow = on; },
    cut(on) { cut = on; if (on) for (const s of open) s.destroy(); } };
}

/** What a phone on a very slow link waits for, and which bytes it waits for. */
async function wire(set, url, key, rpc) {
  const speed = { down: +opt('down', 12), up: +opt('up', 6), rtt: +opt('rtt', 600) };
  const { chromium } = await import('@playwright/test');
  const { session: talk } = await rpc('session.start', { quick: true, profileId: 'fake-pics', title: 'wire talk' });
  // A chat with no message is not in the list.
  await rpc('session.input', { id: talk.id, data: 'hello' });
  const listed = '.thread-row';
  /** One phone with its own slow link, so two can run at once. */
  const phoneOn = async (label, work) => {
    const link = await slowLink(+new URL(url).port, speed), at = `http://127.0.0.1:${link.port}`;
    const options = { headless: true, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 };
    const dir = join(ROOT, `browser-${label}`);
    const browser = await chromium.launchPersistentContext(dir, options).catch(() => chromium.launchPersistentContext(dir, { ...options, executablePath: systemChromium() }));
    const steps = [];
    try {
      // A direct link would go around the slow one.
      await browser.addInitScript(() => { delete window.RTCPeerConnection; });
      const page = browser.pages()[0] ?? await browser.newPage();
      const cdp = await browser.newCDPSession(page);
      await cdp.send('Network.enable');
      page.setDefaultTimeout(4000);
      let seen = {}; const asked = new Map(), files = new Map();
      const add = (kind, bytes) => { const b = seen[kind] ??= { n: 0, kb: 0 }; b.n++; b.kb += bytes / 1000; };
      const frame = (way) => ({ response: { payloadData: text } }) => {
        let m = {}; try { m = JSON.parse(text); } catch { /* binary */ }
        if (m.method) asked.set(m.id, m.method + (m.params?.ahead ? ' ahead' : ''));
        add(`${way} ${m.t ?? 'binary'} ${m.method ?? asked.get(m.id ?? m.rid) ?? m.kind ?? ''} ${m.payload?.ev?.type ?? m.payload?.event?.type ?? ''}`.trim(), text.length);
      };
      cdp.on('Network.webSocketFrameReceived', frame('<')); cdp.on('Network.webSocketFrameSent', frame('>'));
      cdp.on('Network.webSocketCreated', ({ url: to }) => { if (!to.includes(`:${link.port}`)) steps.push({ step: 'WARNING: a socket went around the slow link', to }); });
      cdp.on('Network.requestWillBeSent', ({ requestId, request }) => files.set(requestId, new URL(request.url).pathname));
      cdp.on('Network.loadingFinished', ({ requestId, encodedDataLength }) => { if (encodedDataLength) add(`file ${files.get(requestId) ?? '?'}`, encodedDataLength); });
      const step = async (name, run) => {
        const was = { ...link.count }, t = performance.now(); seen = {}; link.asks.length = 0;
        let failed; const value = await run().catch((e) => { failed = e.message.split('\n')[0]; });
        const kb = (k) => +((link.count[k] - was[k]) / 1000).toFixed(1);
        const row = { step: `${label}: ${name}`, ms: Math.round(value ?? performance.now() - t), downKB: kb('down'), upKB: kb('up'), ...(failed ? { failed } : {}),
          top: Object.entries(seen).sort((x, y) => y[1].kb - x[1].kb).slice(0, 14).map(([k, b]) => `${b.kb.toFixed(1)} KB x${b.n} ${k}`), asks: [...link.asks] };
        steps.push(row); log(JSON.stringify(row, null, 1));
        if (failed) await page.screenshot({ path: join(tmpdir(), `helm-wire-${label}-${steps.length}.png`) });
      };
      const go = async (to, timeout = 60_000) => {
        await page.goto(to, { timeout, waitUntil: 'commit' });
        await page.waitForFunction((row) => document.querySelector(row) || [...document.querySelectorAll('button')].some((b) => /^Settled/.test(b.textContent.trim())), listed, { timeout });
      };
      await work({ page, link, at, step, go });
    } finally { await browser.close().catch(() => {}); link.close(); }
    return steps;
  };
  const first = phoneOn('new phone', async ({ step, go, at, link }) => {
    link.slow(true);
    await step('first visit, until the list shows', () => go(`${at}/#local=${encodeURIComponent(key)}`, 50_000));
    await step('the next 5 s', () => sleep(5000));
  });
  const daily = phoneOn('known phone', async ({ page, step, go, at, link }) => {
    await go(`${at}/#local=${encodeURIComponent(key)}`); await sleep(+opt('settle', 4) * 1000);
    link.slow(true);
    await step('start again, until the list shows', async () => { await page.goto('about:blank'); await go(at); });
    await step('10 s at rest', () => sleep(10_000));
    const row = (title) => page.locator(listed, { hasText: title }).first();
    const show = async (title) => {
      if (!await row(title).isVisible()) await page.getByRole('button', { name: /^Settled/ }).first().click({ timeout: 4000 });
      const t = performance.now();
      await row(title).tap({ timeout: 4000 });
      await page.waitForFunction(() => document.querySelector('.chat .msg, .chat .turn, .chat [data-turn], .chat textarea, .chat [contenteditable=true]'), null, { timeout: 20_000 });
      return performance.now() - t;
    };
    const chat = set.open[+opt('nth', 5)];
    await step(`open a chat with a ${(chat.bytes / 1e6).toFixed(1)} MB log`, () => show(chat.title));
    await step('4 s in the chat', () => sleep(4000));
    await page.goBack(); await sleep(500);
    await step('open the fake chat', () => show('wire talk'));
    await step('send, until the reply shows', async () => {
      await page.getByPlaceholder(/Ask anything/).first().fill('hello from a slow phone');
      await page.getByRole('button', { name: /^send/i }).first().click({ timeout: 4000 });
      await page.waitForFunction(() => (document.querySelector('.chat')?.innerText.match(/working on it\s*done/g) ?? []).length > 1, null, { timeout: 15_000 });
    });
    await step('add a photo', async () => {
      // Noise and shapes: about as large as a photo from a phone camera.
      await page.evaluate(async () => {
        const c = Object.assign(document.createElement('canvas'), { width: 2400, height: 1800 }), g = c.getContext('2d');
        for (let i = 0; i < 2500; i++) { g.fillStyle = `hsl(${i * 47 % 360} 60% ${30 + i % 50}%)`; g.fillRect(i * 131 % 2400, i * 197 % 1800, 90 + i % 300, 60 + i % 210); }
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', .9)), files = new DataTransfer();
        files.items.add(new File([blob], 'photo.jpg', { type: 'image/jpeg' }));
        const input = document.querySelector('input[type=file]'); input.files = files.files;
        input.dispatchEvent(new Event('change', { bubbles: true }));
      });
      await page.getByPlaceholder(/Ask anything/).first().fill('look at this photo');
    });
    await step('write for 12 s', () => sleep(12_000));
    await step('send the photo, until the reply shows', async () => {
      await page.getByRole('button', { name: /^send/i }).first().click({ timeout: 4000 });
      await page.waitForFunction(() => (document.querySelector('.chat')?.innerText.match(/working on it\s*done/g) ?? []).length > 2, null, { timeout: +opt('photo', 45) * 1000 });
    });
    link.cut(true); await sleep(3000);
    await step('link back after 3 s, until live', async () => {
      const next = page.waitForEvent('websocket', { timeout: 15_000 }); link.cut(false);
      await (await next).waitForEvent('framereceived', { timeout: 15_000 });
    });
    await step('4 s after the link came back', () => sleep(4000));
  });
  const done = await Promise.allSettled([first, daily]);
  for (const d of done) if (d.status === 'rejected') log(d.reason);
  if (talk?.id) await rpc('session.delete', { id: talk.id }).catch(() => {});
  return { speed, steps: done.flatMap((d) => d.value ?? []) };
}

/** From an action to the frame that shows its result, inside the page. */
const until = (page, act, shows, arg) => page.evaluate(async ([a, b, value]) => {
  const run = new Function('v', a), ready = new Function('v', `return ${b}`), t = performance.now();
  run(value);
  while (!ready(value)) { if (performance.now() - t > 8000) return NaN; await new Promise(requestAnimationFrame); }
  await new Promise(requestAnimationFrame);
  return performance.now() - t;
}, [act, shows, arg]);

/** What the owner does inside a chat, on the largest saved chat and on a live one. */
async function daily({ page, cdp, set }) {
  const out = {}, many = async (n, run) => { const a = []; for (let i = 0; i < n; i++) a.push(await run(i)); return { mid: mid(a), p95: high(a) }; };
  const row = (title) => page.evaluate((t) => window.__open(t), title);
  const frames = (run, value) => page.evaluate(async ([a, v]) => {
    const step = new Function('v', 'i', a), gaps = []; let last = performance.now();
    for (let i = 0; i < 90; i++) { step(v, i); await new Promise(requestAnimationFrame); const now = performance.now(); gaps.push(now - last); last = now; }
    return gaps;
  }, [run, value]).then((gaps) => ({ mid: mid(gaps), p95: high(gaps), late: gaps.filter((g) => g > 34).length }));
  const box = "document.querySelector('.composer-wrap textarea, textarea')";
  const type = async (text) => {
    await page.evaluate((b) => { const el = new Function(`return ${b}`)(); el.focus(); window.__key = []; el.addEventListener('input', () => { const t = performance.now(); requestAnimationFrame(() => setTimeout(() => window.__key.push(performance.now() - t))); }); }, box);
    for (const c of text) { await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: c }); await sleep(40); }
    return page.evaluate(() => window.__key).then((a) => ({ mid: mid(a), p95: high(a) }));
  };
  // A chat that worked while it was copied waits under "Needs you", not in the list.
  const listed = await page.evaluate(() => [...document.querySelectorAll('.thread-row .tri-title')].map((n) => n.textContent.trim()));
  const big = [...set.open].sort((a, b) => b.bytes - a.bytes).find((s) => listed.includes(s.title));
  out.openBig = (await row(big.title)).first;
  await sleep(1500);
  out.typeInBigChat = await type('a short message about nothing at all');
  await page.evaluate(() => { const el = document.querySelector('.composer-wrap textarea, textarea'); el.select(); document.execCommand('delete'); });
  out.scrollBigChat = await frames("const c=document.querySelector('.chat'); c.scrollTop -= 90;");
  if (phone) { await page.goBack(); await sleep(400); }
  await row('daily talk'); await sleep(1200);
  const send = "const e=document.querySelector('.composer-wrap textarea, textarea'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(e,v); e.dispatchEvent(new Event('input',{bubbles:true})); setTimeout(()=>[...document.querySelectorAll('button')].find(b=>/^send/i.test(b.getAttribute('aria-label')||''))?.click(),30);";
  const said = "[...document.querySelectorAll('.turn.user, .bubble')].some(n=>n.textContent.includes(v))";
  out.ownMessageShows = await many(4, async (i) => { const ms = await until(page, send, said, `message number ${i}`); await sleep(1800); return ms; });
  out.firstWordsShow = await many(4, async (i) => {
    const ms = await until(page, `window.__n=(document.querySelector('.chat').innerText.match(/working on it/g)??[]).length;${send}`, "(document.querySelector('.chat').innerText.match(/working on it/g)??[]).length>window.__n", `question ${i}`);
    await sleep(1800); return ms; });
  await page.evaluate(() => { window.__long.length = 0; });
  await until(page, send, said, 'stream: 1200');
  out.framesWhileItWrites = await frames('');
  out.typeWhileItWrites = await type('typing during a long answer');
  await sleep(4000);
  out.blockedWhileItWrites = await page.evaluate(() => Math.round(window.__long.reduce((n, [, d]) => n + d, 0)));
  const key = (k, extra = '') => `window.dispatchEvent(new KeyboardEvent('keydown',{key:'${k}',code:'${k.length > 1 ? k : `Key${k.toUpperCase()}`}',ctrlKey:true,bubbles:true,cancelable:true${extra}}));`;
  const close = async () => { await page.keyboard.press('Escape'); await sleep(400); };
  out.searchOpens = await many(3, async () => { const ms = await until(page, key('k'), "document.querySelector('[role=dialog] input, .palette input')"); await sleep(300); await close(); return ms; });
  out.newChatOpens = await many(3, async () => { const ms = await until(page, key('n'), "document.querySelector('[role=dialog]')"); await sleep(300); await close(); return ms; });
  if (phone) { await page.goBack(); await sleep(500); }
  out.settingsOpens = await until(page, "[...document.querySelectorAll('button')].find(b=>/^settings/i.test(b.getAttribute('aria-label')||b.title||''))?.click()", "[...document.querySelectorAll('h1,h2,b')].some(n=>/^settings$/i.test(n.textContent.trim()))");
  return out;
}

async function main() {
  if (!has('wire')) await alone(); // the slow link is the limit there, not this computer
  if (!existsSync(join(REPO, 'apps/web/dist/index.html'))) throw new Error('build the web app first: npm --workspace @helm/web run build');
  const dir = mkdtempSync(join(tmpdir(), 'helm-bench-seed-'));
  const result = { label: opt('label', 'run'), phone, cpu, delay };
  let browser;
  try {
    const set = seed(dir);
    const t0 = performance.now();
    // The hub gives a page on its own computer whole frames. No phone gets those.
    if (has('wire')) process.env.BENCH_FAR_PAGES = '1';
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
    if (has('daily')) {
      const { session } = await hubRpc(net, net.self, 'session.start', { quick: true, profileId: 'fake', title: 'daily talk' });
      await hubRpc(net, net.self, 'session.input', { id: session.id, data: 'hello' });
      await hubRpc(net, net.self, 'session.pin', { id: session.id });
    }
    if (has('wire')) {
      result.wire = await wire(set, url, localKey(), async (method, params = {}) => hubRpc(net, net.self, method, params, { timeout: 20_000 }));
      if (opt('out')) writeFileSync(opt('out'), JSON.stringify(result, null, 2));
      return;
    }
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
    if (has('daily')) {
      result.daily = await daily({ page, cdp, set });
      if (trace) writeFileSync(join(trace, `daily-${result.label}.cpuprofile`), JSON.stringify((await cdp.send('Profiler.stop')).profile));
      await page.screenshot({ path: join(tmpdir(), `helm-daily-${result.label}.png`) });
      console.log(JSON.stringify(result.daily, null, 1));
      if (opt('out')) writeFileSync(opt('out'), JSON.stringify(result, null, 2));
      return;
    }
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
