import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync, readdirSync, mkdirSync, writeFileSync, truncateSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { EventEmitter } from 'node:events';
import { spawnSync } from 'node:child_process';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-agent-browser-'));
process.env.HELM_NO_SERVICE = '1';
// No real windows on the screen of the machine running the tests.
delete process.env.WAYLAND_DISPLAY; delete process.env.DISPLAY;
for (const [key, file] of Object.entries({ HELM_DB: 'test.db', HELM_SSH_DIR: 'ssh', HELM_TERMINALS_SOCKET: 'term.sock', HELM_PROCS_SOCKET: 'proc.sock', HELM_NATIVE_SOCKET: 'native.sock' })) process.env[key] = join(process.env.HELM_DIR, file);
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
const { BrowserManager, browserReady } = await import('../packages/connect/src/browser.js');
const { systemChromium } = await import('../packages/connect/src/browser-window.js');
const { createBrowserRoutes } = await import('../packages/connect/src/browser-routes.js');
const { runBrowserCommand, browserOutput } = await import('../packages/connect/src/browser-cli.js');

test('Mac Chrome is ready without Linux browsers or a Playwright download', () => {
  const browser = new URL('../packages/connect/src/browser.js', import.meta.url).href;
  const window = new URL('../packages/connect/src/browser-window.js', import.meta.url).href;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    const app = '/Applications/Google Chrome.app', chrome = app + '/Contents/MacOS/Google Chrome';
    // A real Chrome bundle, found by its framework resources, not by its name.
    const content = {
      [app + '/Contents/Info.plist']: '<plist><dict><key>CFBundleExecutable</key><string>Google Chrome</string></dict></plist>',
      [chrome]: '',
      [app + '/Contents/Frameworks/Google Chrome Framework.framework/Versions/A/Resources/resources.pak']: '',
    };
    let installed = true;
    const files = () => installed ? new Set(Object.keys(content)) : new Set();
    const dirs = () => { const d = new Set(); for (const f of files()) { const parts = f.split('/'); for (let i = 1; i < parts.length; i++) d.add(parts.slice(0, i).join('/') || '/'); } return d; };
    // Only the fake /Applications tree is mocked; every other path (the module
    // loader reading real files) goes to the real fs.
    const fake = p => typeof p === 'string' && p.startsWith('/Applications');
    const real = { existsSync: fs.existsSync, statSync: fs.statSync, readFileSync: fs.readFileSync, realpathSync: fs.realpathSync, readdirSync: fs.readdirSync };
    fs.existsSync = (p, ...a) => fake(p) ? files().has(p) || dirs().has(p) : real.existsSync(p, ...a);
    fs.statSync = (p, ...a) => { if (!fake(p)) return real.statSync(p, ...a); if (files().has(p)) return { isFile: () => true, isDirectory: () => false, size: content[p].length }; if (dirs().has(p)) return { isFile: () => false, isDirectory: () => true, size: 0 }; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    fs.readFileSync = (p, ...a) => { if (!fake(p)) return real.readFileSync(p, ...a); if (files().has(p)) return content[p]; throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); };
    fs.realpathSync = (p, ...a) => fake(p) ? p : real.realpathSync(p, ...a);
    fs.readdirSync = (p, opts) => { if (!fake(p)) return real.readdirSync(p, opts); const kids = new Map(); for (const f of [...files(), ...dirs()]) { if (f.startsWith(p + '/')) { const name = f.slice(p.length + 1).split('/')[0]; if (name && !kids.has(name)) kids.set(name, { name, isFile: () => files().has(p + '/' + name), isDirectory: () => dirs().has(p + '/' + name) }); } } const list = [...kids.values()]; return opts?.withFileTypes ? list : list.map(e => e.name); };
    syncBuiltinESMExports();
    Object.defineProperty(process, 'platform', { value: 'darwin', configurable: true });
    for (const key of ['HELM_CHROMIUM_PATH', 'HELM_TEST_CHROMIUM', 'HELM_WINDOW_CHROMIUM']) delete process.env[key];
    process.env.PATH = '';
    const { browserReady } = await import(${JSON.stringify(browser)});
    const { systemChromium, refreshBrowsers } = await import(${JSON.stringify(window)});
    assert.equal(systemChromium(), chrome);
    assert.equal(browserReady(), true);
    // Discovery is cached for a few seconds; an install change refreshes it.
    installed = false; refreshBrowsers();
    assert.equal(browserReady(), false);
    process.env.HELM_WINDOW_CHROMIUM = '/custom/window-browser';
    assert.equal(systemChromium(), undefined);
    assert.equal(browserReady(), true);
  `], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test('a machine with only a Flatpak browser is ready where the owner window can open', () => {
  const home = mkdtempSync(join(process.env.HELM_DIR, 'flatpak-only-'));
  const apps = join(home, 'apps'), bin = join(home, 'bin'), fp = join(home, 'flatpak'), files = join(fp, 'org.x.Wave', 'current', 'active', 'files');
  for (const dir of [apps, bin, files]) mkdirSync(dir, { recursive: true });
  for (const name of ['resources.pak', 'wave']) writeFileSync(join(files, name), '');
  writeFileSync(join(bin, 'flatpak'), '#!/bin/sh\n');
  writeFileSync(join(apps, 'wave.desktop'), `[Desktop Entry]\nName=Wave\nExec=${join(bin, 'flatpak')} run org.x.Wave %U\n`);
  const find = { home, entryDirs: [apps], flatpakDirs: [fp], pathDirs: [bin], snapRoot: join(home, 'snap'), run: () => { throw new Error('no default'); } };
  const ready = window => browserReady({ env: {}, platform: 'linux', find, playwright: () => false, window: () => window });
  assert.equal(ready(true), true, 'the window can start it through flatpak run');
  assert.equal(ready(false), false, 'with no screen there is nothing that can start it');
});

test('tabs from one chat do not block another and all saved tabs survive recovery', async t => {
  const directory = mkdtempSync(join(process.env.HELM_DIR, 'many-tabs-'));
  const makeManager = () => {
    const manager = new BrowserManager({ directory, session: sid => ({ id: sid }), canWindow: false });
    const context = { newPage: async () => {
      let viewport = { width: 800, height: 600 };
      return Object.assign(new EventEmitter(), {
        context: () => context, url: () => 'about:blank', viewportSize: () => viewport,
        setViewportSize: async value => { viewport = value; },
        title: async () => 'New tab', close: async () => {},
      });
    } };
    manager.context = async () => context;
    manager.settle = async () => {};
    manager.look = async () => ({});
    t.after(() => manager.stop());
    return manager;
  };
  const first = makeManager();
  for (let i = 0; i < 26; i++) await first.open('one', { viewer: 'owner' });
  const second = await first.open('two', { viewer: 'owner' });
  assert.equal(second.tab.engine, 'chromium');
  assert.equal((await first.list('one')).tabs.length, 26);
  await first.stop();
  const restored = makeManager();
  assert.equal((await restored.savedRows('one')).length, 26);
  const tabs = (await restored.list('one')).tabs;
  assert.equal(tabs.length, 26);
  assert.equal(new Set(tabs.map(tab => tab.id)).size, 26);
  assert.equal((await restored.list('two')).tabs[0].id, second.tab.id);
});

test('browser is lazy and actions cannot cross thread boundaries', async () => {
  let launched = 0;
  const manager = new BrowserManager({ session: sid => ['one', 'two'].includes(sid) ? { id: sid } : null, launch: () => { launched++; throw new Error('unexpected launch'); } });
  assert.deepEqual((await manager.list('one')).tabs, []); assert.equal(launched, 0);
  const tab = { id: 'tab', sessionId: 'one', engine: 'chromium', downloads: [], console: [], network: [] }; manager.tabs.set('tab', tab);
  await assert.rejects(manager.run('two', 'tab', { kind: 'look' }), /not found/);
  assert.deepEqual(await manager.run('one', 'tab', { kind: 'console' }), { entries: [] });
  await manager.stop();
});

test('download retention evicts old files and rejects oversized completed downloads', async () => {
  const manager = new BrowserManager({ session: sid => ({ id: sid }) });
  const tab = { id: 'download-tab', sessionId: 'downloads', engine: 'chromium', downloads: [] }; manager.tabs.set(tab.id, tab);
  const folder = join(process.env.HELM_DIR, 'download-fixture'); mkdirSync(folder);
  for (let i = 0; i < 3; i++) { const path = join(folder, String(i)); writeFileSync(path, ''); truncateSync(path, 128 * 1024 * 1024); tab.downloads.push({ id: String(i), name: String(i), path, at: i, status: i < 2 ? 'ready' : 'pending' }); }
  await manager.finishDownload(tab, tab.downloads[2]); assert.equal(tab.downloads[0].status, 'expired'); assert.equal(existsSync(tab.downloads[0].path), false);
  const huge = { id: 'huge', name: 'huge', path: join(folder, 'huge'), status: 'pending' }; writeFileSync(huge.path, ''); truncateSync(huge.path, 129 * 1024 * 1024); tab.downloads.push(huge);
  await manager.finishDownload(tab, huge); assert.match(huge.status, /too large/); assert.equal(existsSync(huge.path), false); await manager.stop();
});

test('a read-only agent can inspect a tab but cannot mutate it through browser CLI', async () => {
  const manager = new BrowserManager({ session: sid => ({ id: sid, mode: 'readonly' }) });
  manager.tabs.set('tab', { id: 'tab', sessionId: 'one', engine: 'chromium', downloads: [], console: [] });
  await assert.rejects(manager.run('one', 'tab', { kind: 'type', text: 'no' }), /read-only/);
  await assert.rejects(manager.run('one', 'tab', { kind: 'dialog', accept: true }), /read-only/);
  await assert.rejects(manager.run('one', 'tab', { kind: 'batch', actions: [{ kind: 'evaluate', script: '1' }] }), /read-only/);
  assert.deepEqual(await manager.run('one', 'tab', { kind: 'console' }), { entries: [] }); await manager.stop();
});

test('CLI resolves explicitly selected remote thread and writes returned screenshot locally', async () => {
  const calls = [], out = join(process.env.HELM_DIR, 'capture.jpg');
  await runBrowserCommand(['screenshot', 'tab', '--session', 'remote', '--output', out], { findSession: async () => ({ env: 'laptop', session: { id: 'remote' } }), rpc: async (...args) => { calls.push(args); return { image: 'data:image/jpeg;base64,aGVsbG8=' }; }, print: () => {} });
  assert.equal(calls[0][0], 'laptop'); assert.equal(calls[0][2].id, 'remote'); assert.equal(readFileSync(out, 'utf8'), 'hello');
});

const fakePage = () => {
  const cdp = new EventEmitter(); cdp.detach = async () => {}; cdp.send = async () => {};
  const page = { u: 'http://x/1', url() { return this.u; }, viewportSize: () => ({ width: 1280, height: 800 }), title: async () => 'Title', mouse: { click: async () => {}, move: async () => {} }, goto: async function (u) { this.u = u; }, evaluate: async function () { return { title: 'Title', url: this.u, text: '', elements: [] }; }, context: () => ({ newCDPSession: async () => cdp }) };
  page.mainFrame = () => ({ evaluate: (...args) => page.evaluate(...args), childFrames: () => [] });
  return { cdp, page };
};
const tick = ms => new Promise(resolve => setTimeout(resolve, ms));
const fakeTab = (page, extra = {}) => ({ id: 'tab', sessionId: 'one', engine: 'chromium', page, downloads: [], lastUsed: Date.now(), console: [], network: [], ...extra });

test('tab list writes are coalesced after busy bursts but never lost on navigation, close or stop', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helm-persist-')), file = join(directory, 'one', 'tabs.json'), { page } = fakePage(); let closed = 0;
  const context = { storageState: async () => ({ cookies: [], origins: [] }), close: async () => { closed++; } };
  const manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); let writes = 0; const write = manager.persistTabs.bind(manager);
  manager.persistTabs = async sid => { writes++; return write(sid); };
  page.close = async () => { manager.tabs.delete('tab'); };
  manager.recovered.set('one', Promise.resolve()); manager.contexts.set('one', Promise.resolve(context));
  const tab = fakeTab(page); manager.tabs.set('tab', tab);
  for (let i = 0; i < 8; i++) await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 });
  assert.equal(writes, 0, 'a burst of clicks writes nothing yet'); assert.equal(existsSync(file), false);
  await tick(1150); assert.equal(writes, 1, 'one write for the whole burst'); assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].url, 'http://x/1');
  await manager.run('one', 'tab', { kind: 'navigate', url: 'http://x/2' }); assert.equal(writes, 2, 'navigation writes at once'); assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].url, 'http://x/2');
  await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 }); page.u = 'http://x/3'; assert.equal(writes, 2); assert.equal(manager.persistTimers.size, 1);
  await manager.stop(); assert.equal(JSON.parse(readFileSync(file, 'utf8'))[0].url, 'http://x/3', 'stop writes what the timer was still holding'); assert.equal(manager.persistTimers.size, 0);
  // Closing the last tab writes the empty list at once and cancels any held write.
  manager.stopping = false; manager.tabs.set('tab', tab); manager.contexts.set('one', Promise.resolve(context)); manager.recovered.set('one', Promise.resolve());
  await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 }); assert.equal(manager.persistTimers.size, 1);
  await manager.close('one', 'tab'); assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), []); assert.equal(manager.persistTimers.size, 0); assert.equal(closed, 1);
  await tick(1150); assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), [], 'a cancelled write does not run later');
  rmSync(directory, { recursive: true, force: true });
});

test('a crashed browser does not let a held write erase the saved tab list', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helm-persist-')), file = join(directory, 'one', 'tabs.json'), { page } = fakePage();
  const manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); manager.recovered.set('one', Promise.resolve());
  const tab = fakeTab(page); manager.tabs.set('tab', tab);
  await manager.persistTabs('one'); await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 });
  manager.tabs.delete('tab'); // what the disconnect handler does
  await tick(1150); assert.equal(JSON.parse(readFileSync(file, 'utf8')).length, 1, 'the earlier list survives for recovery');
  rmSync(directory, { recursive: true, force: true });
});

test('Chromium dying before Helm keeps the tab list, and a page closing on its own still updates it', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helm-persist-')), file = join(directory, 'one', 'tabs.json');
  const page = () => Object.assign(new EventEmitter(), { url: () => 'http://x/1', viewportSize: () => ({ width: 800, height: 600 }) });
  const saved = () => JSON.parse(readFileSync(file, 'utf8')).length;
  // A restart: Chromium's pages close while the browser still looks connected, then Helm stops.
  let manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); manager.closeGraceMs = 30; manager.recovered.set('one', Promise.resolve());
  let connected = true; manager.browser = { isConnected: () => connected, on() {}, close: async () => {} };
  const a = page(), b = page(); manager.register('one', a); manager.register('one', b); await manager.persistTabs('one'); assert.equal(saved(), 2);
  a.emit('close'); b.emit('close'); await manager.stop();
  assert.equal(saved(), 2, 'stopping after the pages closed forgets nothing');
  await tick(60); assert.equal(saved(), 2, 'nor does the close check that was still waiting');
  // A crash: the pages close and the browser is gone.
  manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); manager.closeGraceMs = 30; manager.recovered.set('one', Promise.resolve());
  manager.browser = { isConnected: () => false, on() {} };
  const c = page(); manager.register('one', c); await manager.persistTabs('one'); c.emit('close'); await tick(60);
  assert.equal(saved(), 1);
  // window.close(): the browser is alive without the page.
  manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); manager.closeGraceMs = 30; manager.recovered.set('one', Promise.resolve());
  manager.browser = { isConnected: () => true, on() {} };
  const d = page(), e = page(); manager.register('one', d); manager.register('one', e); await manager.persistTabs('one');
  d.emit('close'); await tick(60);
  assert.equal(saved(), 1, 'a page that closed itself is gone from the list');
  rmSync(directory, { recursive: true, force: true });
});

test('sign-ins are saved while the owner works, at most every 15 seconds', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helm-persist-')), { page } = fakePage(); let saves = 0, now = 1_000_000;
  const context = { storageState: async () => { saves++; return { cookies: [], origins: [] }; }, close: async () => {} };
  const manager = new BrowserManager({ directory, session: sid => ({ id: sid }), now: () => now });
  manager.recovered.set('one', Promise.resolve()); manager.contexts.set('one', Promise.resolve(context));
  const tab = fakeTab(page); manager.tabs.set('tab', tab);
  await manager.sweep(); assert.equal(saves, 0, 'nothing done, nothing to save');
  await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 }); await manager.sweep(); assert.equal(saves, 1, 'saved after the owner acted');
  now += 5000; await manager.run('one', 'tab', { kind: 'click', x: 1, y: 1 }); await manager.sweep(); assert.equal(saves, 1, 'not again within 15 seconds');
  now += 11000; await manager.sweep(); assert.equal(saves, 2, 'the later action is saved once the 15 seconds pass');
  now += 20000; await manager.sweep(); assert.equal(saves, 2, 'no action since, no save');
  await manager.stop(); rmSync(directory, { recursive: true, force: true });
});

test('the address bar takes a host, a local dev server or words to search', async () => {
  const { httpUrl } = await import('../packages/connect/src/browser.js');
  assert.equal(httpUrl('github.com/a?b=1'), 'https://github.com/a?b=1');
  assert.equal(httpUrl('localhost:3000'), 'http://localhost:3000/', 'dev servers are plain http');
  assert.equal(httpUrl('192.168.1.5:5173/x'), 'http://192.168.1.5:5173/x');
  assert.equal(httpUrl('vm:8787'), 'http://vm:8787/');
  assert.equal(httpUrl('how do cookies work'), 'https://www.bing.com/search?q=how%20do%20cookies%20work');
  assert.equal(httpUrl('helm'), 'https://www.bing.com/search?q=helm');
  assert.equal(httpUrl('http://example.com'), 'http://example.com/');
  assert.throws(() => httpUrl('file:///etc/passwd'), /HTTP or HTTPS/);
  assert.match(httpUrl('javascript:alert(1)'), /^https:\/\/www\.bing\.com\//, 'a script address is only ever searched for');
});

test('an agent waits for navigation and gets a failed load in plain words', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'helm-go-')), { page, cdp } = fakePage();
  const manager = new BrowserManager({ directory, session: sid => ({ id: sid }) }); manager.recovered.set('one', Promise.resolve());
  let fail; page.goto = function (u) { return new Promise((resolve, reject) => { fail = () => reject(new Error(`page.goto: net::ERR_NAME_NOT_RESOLVED at ${u}\nCall log:\n\u001b[2m  - navigating to "${u}"\u001b[22m`)); }); };
  const tab = fakeTab(page); manager.tabs.set('tab', tab);
  const agent = manager.run('one', 'tab', { kind: 'navigate', url: 'eat.nowhere.test' });
  await tick(5); assert.equal(manager.metadata(tab).problem, null, 'a new try clears the old message'); fail();
  await assert.rejects(agent, error => error.message === "Can't find eat.nowhere.test. Check the address.");
  // Stop asks Chromium to stop loading.
  const sent = []; cdp.send = async method => { sent.push(method); };
  await manager.run('one', 'tab', { kind: 'stop' }); assert.ok(sent.includes('Page.stopLoading'));
  await manager.stop(); rmSync(directory, { recursive: true, force: true });
});

test('an agent gets a page once it stops fetching, without waiting for slow pictures', { timeout: 60000 }, async t => {
  const server = createServer((req, res) => {
    if (req.url.startsWith('/img')) return setTimeout(() => { res.setHeader('Content-Type', 'image/gif'); res.end(Buffer.from('R0lGODlhAQABAAAAACw=', 'base64')); }, 4000);
    if (req.url === '/api') return setTimeout(() => res.end('data arrived'), 300);
    res.setHeader('Content-Type', 'text/html'); res.end('<title>Heavy</title><img src="/img"><p id=d></p><script>fetch("/api").then(r => r.text()).then(x => d.textContent = x)</script>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(tmpdir(), 'helm-settle-')), session: sid => ({ id: sid }), canWindow: false });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return; }
  const started = Date.now(), { text } = await manager.open('one', { url: `http://127.0.0.1:${server.address().port}/` });
  assert.match(text, /data arrived/, 'what the page fetched is there');
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
});

test('full Chromium is tried first; a pinned path wins; the system browser is the fallback', async () => {
  const { chromium } = await import('patchright-core'), real = chromium.launch, calls = [], browser = new EventEmitter(); browser.isConnected = () => true; browser.close = async () => {}; browser.newBrowserCDPSession = async () => ({ send: async () => ({ userAgent: 'Chrome/153.0.0.0', product: 'Chrome/153.0.1.2' }), detach: async () => {} });
  const saved = { HELM_CHROMIUM_PATH: process.env.HELM_CHROMIUM_PATH, HELM_TEST_CHROMIUM: process.env.HELM_TEST_CHROMIUM };
  const run = async (env, launch) => {
    for (const key of Object.keys(saved)) delete process.env[key]; Object.assign(process.env, env); calls.length = 0; chromium.launch = async options => { assert.equal(options.channel, 'chromium'); assert.ok(options.ignoreDefaultArgs.includes('--enable-automation')); calls.push(options.executablePath); return launch(options); };
    const manager = new BrowserManager({ session: sid => ({ id: sid }) });
    try { await manager.start(); } catch (error) { return error; } finally { await manager.stop(); }
  };
  try {
    await run({ HELM_CHROMIUM_PATH: '/pinned/chrome' }, () => browser); assert.deepEqual(calls, ['/pinned/chrome']);
    await run({}, () => browser); assert.deepEqual(calls, [undefined], 'the Chromium channel selects the full browser');
    const system = systemChromium();
    const error = await run({}, options => { if (!options.executablePath) throw new Error('Executable doesn\'t exist'); return browser; });
    if (system) { assert.equal(error, undefined); assert.deepEqual(calls, [undefined, system]); } else assert.match(error.message, /could not start/);
  } finally { chromium.launch = real; for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
});

test('real browser isolation, batched actions, uploads, answering a dialog, and restart restore', { timeout: 60000 }, async t => {
  const { chromium } = await import('playwright');
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>Browser test</title><label>Name<input id="name"></label><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Save</button><output></output><input type="file" id="upload"><script>console.log("ready")</script>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`, directory = join(process.env.HELM_DIR, 'live');
  let launches = 0, manager;
  const launch = async () => { launches++; const path = process.env.HELM_TEST_CHROMIUM || systemChromium(); return chromium.launch({ headless: true, ...(path ? { executablePath: path } : {}) }); };
  manager = new BrowserManager({ directory, session: sid => ({ id: sid }), launch, canWindow: false });
  t.after(async () => { await manager.stop(); await new Promise(resolve => server.close(resolve)); });
  const first = await manager.open('one', { url }); const second = await manager.open('two', { url }); assert.equal(launches, 1);
  assert.ok(first.elements.some(e => e.name === 'Save'));
  await manager.run('one', first.tab.id, { kind: 'batch', actions: [{ kind: 'type', selector: '#name', text: 'Helm' }, { kind: 'click', name: 'Save' }, { kind: 'evaluate', script: 'localStorage.setItem("private","one")' }] });
  assert.equal((await manager.run('one', first.tab.id, { kind: 'evaluate', script: 'document.querySelector("output").textContent' })).value, 'Helm');
  assert.equal((await manager.run('two', second.tab.id, { kind: 'evaluate', script: 'localStorage.getItem("private")' })).value, null);
  await manager.run('one', first.tab.id, { kind: 'upload', selector: '#upload', uploads: [{ name: 'note.txt', data: Buffer.from('private upload').toString('base64') }] });
  assert.equal((await manager.run('one', first.tab.id, { kind: 'evaluate', script: 'document.querySelector("#upload").files[0].name' })).value, 'note.txt');
  await assert.rejects(manager.run('one', first.tab.id, { kind: 'upload', selector: '#upload', uploads: [{ name: 'bad', data: 'not base64!' }] }), /upload data/);
  await assert.rejects(manager.run('one', first.tab.id, { kind: 'upload', ref: 299, uploads: [{ name: 'stale.txt', data: 'c3RhbGU=' }] }), /element 299 is not on the page now; look at the page again/);
  assert.deepEqual(readdirSync(join(directory, 'one', 'uploads')), []);
  const page = manager.tabs.get(first.tab.id).page, observed = page.waitForEvent('dialog');
  const alert = manager.run('one', first.tab.id, { kind: 'evaluate', script: 'alert("Need input"); "dismissed"' });
  await observed; await manager.run('one', first.tab.id, { kind: 'dialog', accept: false }); assert.equal((await alert).value, 'dismissed');
  await manager.run('one', first.tab.id, { kind: 'resize', width: 390, height: 844 });
  await assert.rejects(manager.run('one', second.tab.id, { kind: 'look' }), /not found/);
  const savedId = first.tab.id; await manager.stop();
  assert.ok(existsSync(join(directory, 'one', 'storage.json')));
  manager = new BrowserManager({ directory, session: sid => ({ id: sid }), launch, canWindow: false });
  const restored = (await manager.list('one')).tabs[0]; assert.equal(restored.id, savedId); assert.deepEqual(restored.viewport, { width: 390, height: 844 });
  assert.equal((await manager.run('one', savedId, { kind: 'evaluate', script: 'localStorage.getItem("private")' })).value, 'one');
  await manager.close('one', savedId); assert.equal((await manager.list('one')).tabs.length, 0); assert.equal(manager.browser, null);
});

test('the agent’s cursor is drawn in a window tab only, and point guides without touching the page', async () => {
  let clock = 1000, clicks = 0, scrolled = 0; const drawn = [];
  const box = { x: 100, y: 40, width: 80, height: 20 };
  const locator = { first: () => locator, scrollIntoViewIfNeeded: async () => { scrolled++; }, boundingBox: async () => box, evaluate: async () => ({ name: 'Sign in', main: true, viewport: { width: 1280, height: 800 }, box }), click: async () => { clicks++; } };
  const page = { url: () => 'http://example.test/', title: async () => 'Example', viewportSize: () => ({ width: 1280, height: 800 }), locator: () => locator, mouse: { click: async () => { clicks++; }, move: async () => {} }, evaluate: async (fn, arg) => { if (arg?.label != null) drawn.push(arg); return { title: 'Example', url: 'http://example.test/', text: '', elements: [] }; } };
  page.mainFrame = () => ({ evaluate: page.evaluate, childFrames: () => [] });
  const manager = new BrowserManager({ session: sid => ({ id: sid, mode: sid === 'reader' ? 'readonly' : 'default' }), now: () => clock, canWindow: false });
  const tab = { id: 'tab', sessionId: 'one', engine: 'chromium', page, downloads: [], console: [], network: [] }; manager.tabs.set('tab', tab);
  manager.persistTabs = async () => {}; manager.persistSoon = () => {};
  const started = Date.now(); await manager.run('one', 'tab', { kind: 'click', selector: 'button' });
  assert.equal(tab.pointer, undefined, 'a hidden tab: no cursor work'); assert.equal(scrolled, 0); assert.ok(Date.now() - started < 100, 'a hidden tab: no added wait');
  tab.window = true;
  await manager.run('one', 'tab', { kind: 'click', selector: 'button' });
  assert.deepEqual(tab.pointer, { x: 140, y: 50, box, action: 'click', label: 'Clicking “Sign in”', by: 'agent', seq: 1, at: 1000 }); assert.equal(clicks, 2);
  assert.equal(drawn.at(-1).label, 'Clicking “Sign in”', 'drawn on the page itself');
  assert.equal(scrolled, 0, 'an onscreen target does not repeat the action scroll check');
  await manager.run('one', 'tab', { kind: 'scroll', dy: -300 }).catch(() => {});
  assert.equal(tab.pointer.label, 'Scrolling up'); assert.deepEqual([tab.pointer.x, tab.pointer.y], [640, 400]);
  // A guide works in a hidden tab too, and never clicks or scrolls.
  tab.window = false; scrolled = 0;
  const guided = await manager.run('one', 'tab', { kind: 'point', selector: '#approve', note: 'Click here to approve' });
  assert.deepEqual(guided.tab.pointer, undefined, 'tab answers no longer carry a cursor');
  assert.deepEqual(tab.pointer, { x: 140, y: 50, box, action: 'point', label: '“Sign in”', by: 'guide', note: 'Click here to approve', seq: 3, at: clock });
  assert.equal(drawn.at(-1).guide, true); assert.equal(clicks, 2, 'point never clicks'); assert.equal(scrolled, 0, 'point never scrolls');
  clock += 400; manager.ownerInput(page); assert.equal(tab.pointer, null, 'input in the external window clears the guide');
  await assert.rejects(manager.run('one', 'tab', { kind: 'point', x: 5000, y: 20 }), /not on screen/);
  await assert.rejects(manager.run('one', 'tab', { kind: 'point' }), /choose a target/);
  manager.tabs.set('read', { ...tab, id: 'read', sessionId: 'reader', pointer: null }); await manager.run('reader', 'read', { kind: 'point', selector: 'button' });
  assert.equal(manager.tabs.get('read').pointer.by, 'guide');
  await manager.stop();
});

test('browser point CLI builds a guide action', async () => {
  const calls = [];
  const rpc = async (...args) => { calls.push(args); return {}; };
  await runBrowserCommand(['point', 'tab', '3', '--note', 'Approve here'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: () => {} });
  await runBrowserCommand(['point', 'tab', 'button.primary'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: () => {} });
  assert.deepEqual(calls.map(c => c[2].action), [{ kind: 'point', ref: 3, note: 'Approve here' }, { kind: 'point', selector: 'button.primary' }]);
  await assert.rejects(runBrowserCommand(['point', 'tab'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: () => {} }), /element number or CSS selector/);
  calls.length = 0;
  await runBrowserCommand(['look', 'tab', '--within', '#rest', '--frame', '2'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: () => {} });
  await runBrowserCommand(['act', 'tab', '{"click":"Save","timeout":90000}'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: () => {} });
  assert.deepEqual(calls[0][2].action, { kind: 'look', budget: 6000, within: '#rest', frame: 2 });
  assert.equal(calls[1][3], 105000, 'a longer call waits longer for its answer');

});

test('an element screenshot is a small, sharp picture of that element only', { timeout: 30000 }, async t => {
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>Parts</title><body style="margin:0;height:3000px;background:#e61914"><div style="height:1500px"></div><button id="go" style="display:block;width:200px;height:60px;border:0;background:#173be8;color:#173be8">Go</button></body>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: join(process.env.HELM_DIR, 'part-shot'), session: id => ({ id }), canWindow: false });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const opened = await manager.open('part', { url: `http://127.0.0.1:${server.address().port}` });
  const page = manager.get('part', opened.tab.id).page;
  const read = await manager.run('part', opened.tab.id, { kind: 'look' });
  const ref = read.elements.find(e => e.name === 'Go').ref;
  const measure = source => page.evaluate(async image => {
    const bitmap = await createImageBitmap(await (await fetch(image)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, corner: [...context.getImageData(1, 1, 1, 1).data] };
  }, source);
  for (const target of [{ ref }, { selector: '#go' }]) {
    const shot = measure((await manager.run('part', opened.tab.id, { kind: 'screenshot', ...target })).image);
    const { width, height, corner } = await shot;
    assert.deepEqual([width, height], [200, 60], 'only the button, scrolled into view');
    assert.ok(corner[2] > 200 && corner[0] < 50, 'the picture shows the blue button, not the red page');
  }
  await assert.rejects(manager.run('part', opened.tab.id, { kind: 'screenshot', ref: 9999 }), /not on the page now/);
});

test('a resize in a real window comes back to the window size', { timeout: 30000 }, async t => {
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<title>Wide</title><h1>Wide</h1>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: join(process.env.HELM_DIR, 'resize-back'), session: id => ({ id }), canWindow: false });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const opened = await manager.open('wide', { url: `http://127.0.0.1:${server.address().port}` });
  const tab = manager.get('wide', opened.tab.id), width = () => tab.page.evaluate(() => innerWidth);
  tab.window = true; // A tab in the owner's window: Helm never fixes the page size there.
  await manager.run('wide', tab.id, { resize: { width: 390, height: 844 } });
  assert.equal(await width(), 390); assert.deepEqual((await manager.run('wide', tab.id, { kind: 'look' })).tab.viewport, { width: 390, height: 844 });
  await manager.run('wide', tab.id, { resize: 'window' });
  assert.equal(await width(), 1280, 'resize "window" fills the window again'); assert.equal(tab.emulated, null);
  await manager.run('wide', tab.id, { resize: { width: 390, height: 844 } });
  tab.agentDoneAt = 0; manager.ownerInput(tab.page);
  await tab.page.waitForFunction(() => innerWidth === 1280);
});

test('browser CLI prints a page read as text without the element list', async () => {
  const read = { tab: { id: 't1', url: 'http://x/' }, text: 'Shop\nhttp://x/\nHello\n\n[1] button "Buy"', elements: [{ ref: 1, role: 'button', name: 'Buy', inViewport: true }] };
  assert.equal(browserOutput(read), '{\n  "tab": {\n    "id": "t1",\n    "url": "http://x/"\n  }\n}\n\nShop\nhttp://x/\nHello\n\n[1] button "Buy"');
  const failed = browserOutput({ results: [{ ok: true }, { text: 'inner', elements: [{ ref: 2 }] }], failedAt: 2, error: 'no Save', candidates: [{ ref: 5, name: 'Save draft' }], text: 'Page', elements: [{ ref: 5 }] });
  assert.match(failed, /"failedAt": 2/); assert.match(failed, /"error": "no Save"/); assert.match(failed, /Save draft/); assert.match(failed, /"text": "inner"/);
  assert.doesNotMatch(failed, /"elements"/); assert.ok(failed.endsWith('\n\nPage'));
  assert.equal(browserOutput({ ok: true, page: { text: 'Done' } }), '{\n  "ok": true\n}\n\nDone', 'a script answer prints its page as text too');
  assert.equal(browserOutput({ text: 'Only text', elements: [] }), 'Only text');
  assert.equal(browserOutput({ tabs: [] }), '{\n  "tabs": []\n}', 'other answers stay JSON');
  const printed = [], rpc = async () => read;
  await runBrowserCommand(['look', 'tab'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: line => printed.push(line) });
  await runBrowserCommand(['look', 'tab', '--json'], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc, print: line => printed.push(line) });
  assert.equal(printed[0], browserOutput(read)); assert.deepEqual(JSON.parse(printed[1]), read, '--json keeps the full answer');
  const calls = [], out = join(process.env.HELM_DIR, 'part.jpg');
  for (const target of ['7', '#go']) await runBrowserCommand(['screenshot', 'tab', target, '--output', out], { env: { HELM_SESSION_ID: 's1' }, self: () => 'me', rpc: async (...args) => { calls.push(args[2].action); return { image: 'data:image/jpeg;base64,aGVsbG8=' }; }, print: () => {} });
  assert.deepEqual(calls, [{ kind: 'screenshot', fullPage: false, ref: 7 }, { kind: 'screenshot', fullPage: false, selector: '#go' }]);
});

test('a viewport screenshot shows the page while its web font is still loading', { timeout: 30000 }, async t => {
  let fontRequested, fontResponse;
  const requested = new Promise(resolve => { fontRequested = resolve; });
  const server = createServer((req, res) => {
    if (req.url === '/slow-font') { fontResponse = res; res.writeHead(200, { 'Content-Type': 'font/woff2' }); res.flushHeaders(); fontRequested(); return; }
    res.setHeader('Content-Type', 'text/html');
    res.end('<style>@font-face{font-family:slow;src:url(/slow-font)}body{margin:0;font-family:slow,sans-serif;height:2400px;background:linear-gradient(#e61914 0 1000px,#173be8 1000px)}</style><title>Visible now</title><h1>Visible now</h1>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: join(process.env.HELM_DIR, 'font-shot'), session: id => ({ id }), canWindow: false });
  t.after(async () => { fontResponse?.end(); await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const opened = await manager.open('font', { url: `http://127.0.0.1:${server.address().port}` });
  await requested;
  const page = manager.get('font', opened.tab.id).page;
  assert.equal(await page.evaluate(() => document.fonts.status), 'loading');
  const shot = await manager.run('font', opened.tab.id, { kind: 'screenshot' });
  assert.match(shot.image, /^data:image\/jpeg;base64,/);
  assert.equal(fontResponse.writableEnded, false, 'the screenshot did not wait for the font response');
  assert.equal(await page.evaluate(() => document.fonts.status), 'loading');
  await manager.run('font', opened.tab.id, { kind: 'resize', width: 390, height: 844 });
  await manager.run('font', opened.tab.id, { scroll: 'down', pages: 2 });
  await page.waitForFunction(() => scrollY > 1000);
  const scrolled = await manager.run('font', opened.tab.id, { kind: 'screenshot' });
  const pixels = await page.evaluate(async source => {
    const bitmap = await createImageBitmap(await (await fetch(source)).blob());
    const canvas = new OffscreenCanvas(bitmap.width, bitmap.height), context = canvas.getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return { width: bitmap.width, height: bitmap.height, pixel: [...context.getImageData(10, 600, 1, 1).data] };
  }, scrolled.image);
  assert.deepEqual([pixels.width, pixels.height], [390, 844]);
  assert.ok(pixels.pixel[2] > 200 && pixels.pixel[0] < 50, 'the image shows the blue part after scrolling');
});

test('browser routes keep CLI commands and reject removed panel controls', async () => {
  const calls = [];
  const manager = Object.fromEntries(['open', 'list', 'run', 'close'].map(name => [name, (...args) => { calls.push([name, ...args]); return { ok: true }; }]));
  const routes = createBrowserRoutes({ manager });
  await routes.dispatch('browser.open', { id: 'one', url: 'about:blank' });
  await routes.dispatch('browser.list', { id: 'one' });
  await routes.dispatch('browser.action', { id: 'one', tabId: 'tab', action: { kind: 'look' } });
  await routes.dispatch('browser.close', { id: 'one', tabId: 'tab' });
  assert.deepEqual(calls, [
    ['open', 'one', { id: 'one', url: 'about:blank' }], ['list', 'one'],
    ['run', 'one', 'tab', { kind: 'look' }], ['close', 'one', 'tab'],
  ]);
  for (const method of ['browser.show', 'browser.download', 'browser.apps']) await assert.rejects(routes.dispatch(method, { id: 'one' }), /unknown browser method/);
});

test('an upload goes through a button that opens the file picker, or a hidden field named by CSS', { timeout: 60000 }, async t => {
  const { chromium } = await import('playwright');
  const page = '<title>Picker</title><input type="file" id="hidden" style="display:none"><button onclick="document.querySelector(\'#hidden\').click()">Upload a file</button><output></output>'
    + '<script>document.querySelector("#hidden").onchange = e => { document.querySelector("output").textContent = e.target.files[0].name; };</script>';
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(page); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const launch = async () => { const path = process.env.HELM_TEST_CHROMIUM || systemChromium(); return chromium.launch({ headless: true, ...(path ? { executablePath: path } : {}) }); };
  const manager = new BrowserManager({ directory: join(process.env.HELM_DIR, 'picker'), session: sid => ({ id: sid }), launch, canWindow: false });
  t.after(async () => { await manager.stop(); await new Promise(resolve => server.close(resolve)); });
  const { tab } = await manager.open('one', { url: `http://127.0.0.1:${server.address().port}` });
  const file = name => ({ uploads: [{ name, data: Buffer.from('picture').toString('base64') }] });
  const shown = async () => (await manager.run('one', tab.id, { kind: 'evaluate', script: 'document.querySelector("output").textContent' })).value;
  await manager.run('one', tab.id, { upload: 'Upload a file', ...file('by-button.jpg') });
  assert.equal(await shown(), 'by-button.jpg');
  await manager.run('one', tab.id, { upload: 'input[type=file]', ...file('by-css.jpg') });
  assert.equal(await shown(), 'by-css.jpg');
});

test('a check waits for a late change, ignored input fails once, and a missing control fails in about two seconds', { timeout: 60000 }, async t => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    res.end('<title>Late</title><output></output><label>Name<input id=name></label><label><input type=checkbox id=agree>Agree</label>'
      + '<button onclick="setTimeout(() => { document.querySelector(\'output\').textContent = \'Saved\'; document.getElementById(\'name\').value = \'Ada\'; document.getElementById(\'agree\').checked = true; location.hash = \'done\'; }, 700)">Save</button>'
      + '<button onclick="window.presses = (window.presses || 0) + 1">Ignore</button>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'checks-')), session: sid => ({ id: sid }), canWindow: false });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return; }
  const { tab } = await manager.open('one', { url: `http://127.0.0.1:${server.address().port}/` });
  const saved = await manager.run('one', tab.id, { actions: [{ click: 'the Save button' }, { check: 'Saved' }, { check: { target: 'Name', value: 'Ada' } }, { check: { target: 'Agree', checked: true } }, { check: { url: '#done' } }, { check: 'Save button', expect: true }] });
  assert.equal(saved.failedAt, undefined, saved.error); assert.ok(saved.results.slice(1).every(step => step.pass));
  const ignored = await manager.run('one', tab.id, { actions: [{ click: 'the Ignore button' }, { check: 'Sent' }] });
  assert.equal(ignored.failedAt, 1); assert.equal(ignored.check.pass, false); assert.match(ignored.error, /"Sent" did not come in 2000 ms/);
  assert.equal((await manager.run('one', tab.id, { evaluate: 'window.presses' })).value, 1, 'the click was delivered once');
  let started = Date.now();
  await assert.rejects(manager.run('one', tab.id, { click: { selector: '#missing' } }), /click: the control was not found or not ready in 2000 ms/);
  let took = Date.now() - started; assert.ok(took >= 1900 && took < 4000, `selector took ${took} ms`);
  started = Date.now();
  const named = await manager.run('one', tab.id, { click: 'the Publish button' });
  took = Date.now() - started; assert.match(named.error, /no matching target/); assert.ok(took >= 1900 && took < 4000, `named control took ${took} ms`);
  started = Date.now();
  const longer = manager.run('one', tab.id, { click: 'the Publish button', timeout: 5000 });
  await manager.tabs.get(tab.id).page.evaluate(() => setTimeout(() => document.body.insertAdjacentHTML('beforeend', '<button onclick="document.title=\'Published\'">Publish</button>'), 2500));
  assert.equal((await longer).error, undefined, 'a longer step timeout waits for a control that comes late');
  assert.equal(await manager.tabs.get(tab.id).page.title(), 'Published');
});

test('a read covers cross-origin frames, says when it cut the list, and an old number never picks another control', { timeout: 60000 }, async t => {
  const inner = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end('<button onclick="document.body.insertAdjacentText(\'beforeend\', \'Clicked inside\')">Inner save</button>'); });
  await new Promise(resolve => inner.listen(0, '127.0.0.1', resolve));
  const frameUrl = `http://localhost:${inner.address().port}/inner`;
  const outer = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/many') return res.end(`<title>Many</title><div id=first>${Array.from({ length: 300 }, (_, i) => `<button>Item ${i}</button>`).join('')}</div><div id=rest>${Array.from({ length: 20 }, (_, i) => `<button onclick="document.title='Rest ${i}'">Rest ${i}</button>`).join('')}</div>`);
    res.end(`<title>Frames</title><output></output><ul id=list><li><button onclick="document.querySelector('output').textContent='Alpha'">Alpha</button></li><li><button onclick="document.querySelector('output').textContent='Beta'">Beta</button></li></ul><iframe src="${frameUrl}"></iframe>`);
  });
  await new Promise(resolve => outer.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'reads-')), session: sid => ({ id: sid }), canWindow: false });
  t.after(async () => { await manager.stop(); for (const server of [inner, outer]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return; }
  const base = `http://127.0.0.1:${outer.address().port}`;
  const { tab } = await manager.open('one', { url: base });
  const page = manager.tabs.get(tab.id).page;
  await page.frameLocator('iframe').locator('button').waitFor();
  const first = await manager.run('one', tab.id, { kind: 'look' });
  assert.ok(page.frames().some(frame => frame.url() === frameUrl));
  assert.ok(first.text.includes(`Frame 1 ${frameUrl}:`), first.text);
  const save = first.elements.find(e => e.name === 'Inner save'); assert.ok(save, 'the cross-origin frame’s control is listed');
  const clicked = await manager.run('one', tab.id, { actions: [{ click: save.ref }, { check: 'Clicked inside' }] });
  assert.equal(clicked.failedAt, undefined, clicked.error);
  const scoped = await manager.run('one', tab.id, { kind: 'look', frame: 1 });
  assert.deepEqual(scoped.elements.map(e => e.name), ['Inner save']);
  // The list is reordered: each number still means its own control.
  const alpha = first.elements.find(e => e.name === 'Alpha').ref, beta = first.elements.find(e => e.name === 'Beta').ref;
  await page.evaluate(() => { const list = document.getElementById('list'); list.prepend(list.lastElementChild); });
  const second = await manager.run('one', tab.id, { kind: 'look' });
  assert.deepEqual(second.elements.slice(0, 2).map(e => [e.name, e.ref]), [['Beta', beta], ['Alpha', alpha]]);
  await manager.run('one', tab.id, { click: alpha });
  assert.equal(await page.evaluate(() => document.querySelector('output').textContent), 'Alpha');
  // A new control in the same place gets a new number; the old one is refused.
  await page.evaluate(() => { document.getElementById('list').innerHTML = '<li><button>Gamma</button></li>'; });
  await manager.run('one', tab.id, { kind: 'look' });
  await assert.rejects(manager.run('one', tab.id, { click: alpha }), new RegExp(`element ${alpha} is not on the page now; look at the page again`));
  assert.equal(await page.evaluate(() => document.querySelector('output').textContent), 'Alpha');
  // More than 300 controls: the reply says so, and a scoped read gets the rest.
  const many = await manager.run('one', tab.id, { goto: `${base}/many` });
  assert.deepEqual(many.cut, { shown: 300, total: 320 });
  assert.match(many.text, /Showing 300 of 320 controls\. Read the rest with a look that has "within"/);
  const rest = await manager.run('one', tab.id, { kind: 'look', within: '#rest' });
  assert.equal(rest.elements.length, 20); assert.equal(rest.cut, undefined);
  await manager.run('one', tab.id, { click: rest.elements[19].ref });
  assert.equal(await page.title(), 'Rest 19');
  await assert.rejects(manager.run('one', tab.id, { kind: 'look', within: '[' }), /within: "\[" is not a CSS selector/);
});

test('a check sees an open dialog without reading the page, and checks the whole value of a field', { timeout: 60000 }, async t => {
  const long = 'a'.repeat(190);
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(`<title>Dialog</title><label>Note<input id=note value="${long}X"></label><button onclick="alert('Need input')">Alert</button>`); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'dialog-check-')), session: sid => ({ id: sid }), canWindow: false, actionTimeoutMs: 5000 });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return; }
  const { tab } = await manager.open('one', { url: `http://127.0.0.1:${server.address().port}/` });
  assert.equal((await manager.run('one', tab.id, { check: { target: 'Note', value: `${long}Y` }, timeout: 300 })).check.pass, false, 'the end of the value counts');
  assert.equal((await manager.run('one', tab.id, { check: { target: 'Note', value: `${long}X` } })).pass, true);
  const page = manager.tabs.get(tab.id).page, opened = page.waitForEvent('dialog');
  const blocked = manager.run('one', tab.id, { evaluate: 'alert("Need input"); "answered"' });
  await opened;
  const checked = await manager.run('one', tab.id, { check: { dialog: 'Need input' } });
  assert.equal(checked.pass, true); assert.equal(checked.tab.dialog.message, 'Need input');
  assert.match(checked.text, /A dialog is open \(alert\): "Need input"/);
  await manager.run('one', tab.id, { dialog: 'dismiss' }); assert.equal((await blocked).value, 'answered');
  // A click that opens a dialog is held until it is answered; the batch says so without reading the page.
  const batch = await manager.run('one', tab.id, { actions: [{ click: 'the Alert button' }, { check: 'Never' }] });
  assert.equal(batch.failedAt, 0); assert.match(batch.error, /click: the page opened a dialog \(alert\): "Need input"/); assert.match(batch.text, /dialog is open/);
  await manager.run('one', tab.id, { dialog: 'accept' });
});

async function busyFrames(t, { nested = true } = {}) {
  const inner = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/c' ? '<button>C button</button>' : `<p>Inside A</p><button>A button</button>${nested ? '<iframe src="/c"></iframe>' : ''}`); });
  await new Promise(resolve => inner.listen(0, '127.0.0.1', resolve));
  const outer = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/b' ? '<button>B button</button>' : `<title>Busy</title><button>Main button</button><iframe id=a src="http://localhost:${inner.address().port}/a"></iframe><iframe id=b src="/b"></iframe>`); });
  await new Promise(resolve => outer.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'busy-')), session: sid => ({ id: sid }), canWindow: false });
  t.after(async () => { await manager.stop(); for (const server of [inner, outer]) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); } });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return null; }
  const { tab } = await manager.open('one', { url: `http://127.0.0.1:${outer.address().port}/` });
  const page = manager.tabs.get(tab.id).page;
  await (nested ? page.frameLocator('#a').frameLocator('iframe') : page.frameLocator('#a')).locator('button').waitFor(); await page.frameLocator('#b').locator('button').waitFor();
  const frameA = page.frames().find(frame => frame.url().endsWith('/a'));
  // Frame A runs a long script: nothing in it, or under it, can answer.
  const busy = ms => { const done = frameA.evaluate(ms => { const end = Date.now() + ms; while (Date.now() < end); }, ms).catch(() => {}); return () => done; };
  const frameB = page.frames().find(frame => frame.url().endsWith('/b'));
  return { manager, id: tab.id, busy, frameA, frameB };
}

test('a busy frame does not hold up a read: the main page and other frames still appear', { timeout: 60000 }, async t => {
  const fixture = await busyFrames(t); if (!fixture) return;
  const { manager, id, busy } = fixture, ended = busy(8000), started = Date.now();
  const view = await manager.run('one', id, { kind: 'look' });
  assert.ok(Date.now() - started < 6000, `the read took ${Date.now() - started} ms`);
  assert.deepEqual(view.elements.map(e => e.name).sort(), ['B button', 'Main button']);
  assert.equal(view.quiet.length, 2, 'frame A and the frame inside it are named'); assert.match(view.text, /did not answer and is not listed/);
  await ended();
});

test('a frame that answers late never gives its controls the numbers of another frame', { timeout: 60000 }, async t => {
  const fixture = await busyFrames(t, { nested: false }); if (!fixture) return;
  const { manager, id, busy, frameA, frameB } = fixture;
  // New controls in both frames: frame A numbers its own while the read has stopped waiting for it.
  for (const frame of [frameA, frameB]) await frame.evaluate(() => document.body.insertAdjacentHTML('beforeend', '<button>New button</button>'));
  const ended = busy(3000);
  const first = await manager.run('one', id, { kind: 'look' }), b = first.elements.find(e => e.name === 'B button').ref;
  await ended();
  const second = await manager.run('one', id, { kind: 'look' }), refs = second.elements.map(e => e.ref);
  assert.deepEqual(second.elements.map(e => e.name).sort(), ['A button', 'B button', 'Main button', 'New button', 'New button']);
  assert.equal(new Set(refs).size, refs.length, `numbers repeat: ${second.text}`);
  assert.equal(second.elements.find(e => e.name === 'B button').ref, b);
});

test('text in a frame that did not answer is not taken as gone', { timeout: 60000 }, async t => {
  const fixture = await busyFrames(t); if (!fixture) return;
  const { manager, id, busy } = fixture, ended = busy(5000);
  const result = await manager.run('one', id, { check: 'Inside A', expect: false });
  assert.equal(result.check.pass, false); assert.equal(result.check.found, null);
  assert.match(result.error, /could not be checked: part of the page did not answer/);
  await ended();
});

test('a CAPTCHA shows in every read, and captcha waits for the owner without holding other reads', { timeout: 60000 }, async t => {
  const server = createServer((req, res) => {
    res.setHeader('Content-Type', 'text/html');
    if (req.url === '/plain') return res.end('<title>Plain</title><p>No check here</p>');
    res.end('<title>Sign up</title><form><div class="g-recaptcha" style="width:300px;height:78px;border:1px solid"><textarea name="g-recaptcha-response" style="display:none"></textarea></div><button>Send</button></form>');
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const alerts = []; let alerted = () => {};
  // A read-only chat: the CAPTCHA help only reads.
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'captcha-')), session: sid => ({ id: sid, mode: 'readonly' }), canWindow: false, alert: note => { alerts.push(note); alerted(); } });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return; }
  const base = `http://127.0.0.1:${server.address().port}`;
  const opened = await manager.open('one', { url: `${base}/plain` }), id = opened.tab.id;
  assert.equal(opened.captcha, undefined, 'a page with no CAPTCHA has no field');
  assert.deepEqual(await manager.captcha('one', id), { captcha: null, note: 'No CAPTCHA shows on this tab. Continue your task.', tab: manager.metadata(manager.tabs.get(id)) });
  const shown = await manager.run('one', id, { goto: base });
  assert.deepEqual(shown.captcha, { vendor: 'recaptcha', solved: false });
  assert.match(shown.text, new RegExp(`A CAPTCHA \\(reCAPTCHA\\) shows on this page\\. Do not solve it yourself\\. Run helm browser captcha ${id}`));
  // A hidden browser: the owner cannot see the page, so it stops at once.
  const hidden = await manager.captcha('one', id);
  assert.equal(hidden.solved, false); assert.match(hidden.note, /no screen/); assert.equal(alerts.length, 0);
  const tab = manager.tabs.get(id), page = tab.page; tab.window = true;
  const told = new Promise(resolve => { alerted = resolve; });
  const waiting = manager.captcha('one', id, { wait: 30000 });
  await told;
  assert.deepEqual(alerts[0], { sessionId: 'one', tabId: id, vendor: 'recaptcha', tag: alerts[0].tag });
  assert.equal(tab.pointer.by, 'guide'); assert.equal(tab.pointer.note, 'Solve this check, then Helm continues.');
  // Other reads do not wait behind it.
  assert.deepEqual((await manager.run('one', id, { kind: 'look' })).captcha, { vendor: 'recaptcha', solved: false });
  await page.evaluate(() => { document.querySelector('[name=g-recaptcha-response]').value = 'answer'; });
  const solved = await waiting;
  assert.equal(solved.solved, true); assert.equal(solved.vendor, 'recaptcha'); assert.ok(Number.isInteger(solved.seconds));
  assert.deepEqual(solved.captcha, { vendor: 'recaptcha', solved: true }); assert.doesNotMatch(solved.text, /Do not solve it yourself/);
  assert.deepEqual(alerts[1], { sessionId: 'one', tabId: id, vendor: 'recaptcha', tag: alerts[0].tag, resolve: true }, 'the notice goes away');
  assert.equal(tab.pointer, null, 'the pointer goes away');
  // A CAPTCHA that goes away counts as solved too.
  await manager.run('one', id, { goto: base });
  const again = new Promise(resolve => { alerted = resolve; }), gone = manager.captcha('one', id, { wait: 30000 });
  await again;
  await page.evaluate(() => document.querySelector('.g-recaptcha').remove());
  assert.equal((await gone).solved, true);
  // The last call of a wait ends it when the CAPTCHA is still there.
  await manager.run('one', id, { goto: base });
  const ended = await manager.captcha('one', id, { wait: 0, last: true });
  assert.equal(ended.solved, false); assert.match(ended.note, /did not solve the CAPTCHA/); assert.equal(alerts.at(-1).resolve, true);
});
