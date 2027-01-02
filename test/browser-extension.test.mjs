import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import WebSocket from 'ws';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-browser-extension-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rm(process.env.HELM_DIR, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
const { BrowserManager } = await import('../packages/connect/src/browser.js');
const { ExtensionRelay } = await import('../packages/connect/src/browser-relay.js');
const ext = await import('../packages/connect/src/browser-extension.js');
const { systemChromium } = await import('../packages/connect/src/browser-window.js');
const { createBrowserRoutes } = await import('../packages/connect/src/browser-routes.js');

test('the flags file keeps the owner\'s other add-ons and takes Helm\'s out again', () => {
  const mine = '/home/me/.helm/browser/extension';
  const owner = '--ozone-platform=wayland\n--load-extension=/usr/share/a,/usr/share/b\n';
  const added = ext.withExtension(owner, mine);
  assert.equal(added, `--ozone-platform=wayland\n--load-extension=/usr/share/a,/usr/share/b,${mine}\n`);
  assert.equal(ext.withExtension(added, mine), added, 'adding twice changes nothing');
  assert.equal(ext.withExtension(added, mine, false), owner, 'the way back leaves the file as it was');
  assert.equal(ext.withExtension('--ozone-platform=wayland\n', mine), `--ozone-platform=wayland\n--load-extension=${mine}\n`);
  assert.equal(ext.withExtension(`--load-extension=${mine}\n`, mine, false), '');
  assert.equal(ext.withExtension('', mine), `--load-extension=${mine}\n`);
});

test('the flags file is the one the launcher names, and a launcher without one has none', () => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'flags-'));
  writeFileSync(join(dir, 'launcher'), '\x7fELF\0chromium-flags.conf\0/usr/lib/chromium/chromium\0');
  writeFileSync(join(dir, 'plain'), '#!/bin/sh\nexec /opt/x/x "$@"\n');
  const env = { XDG_CONFIG_HOME: join(dir, 'config') };
  assert.equal(ext.flagsFile(join(dir, 'launcher'), env), join(dir, 'config', 'chromium-flags.conf'));
  assert.equal(ext.flagsFile(join(dir, 'plain'), env), null);
  assert.equal(ext.setFlags(join(dir, 'launcher'), '/x/extension', true, env), join(dir, 'config', 'chromium-flags.conf'));
  assert.equal(readFileSync(join(dir, 'config', 'chromium-flags.conf'), 'utf8'), `--load-extension=/x/extension\n# Added by Helm: no debugging bar while agents work in your browser.\n${ext.QUIET_FLAG}\n`);
  ext.setFlags(join(dir, 'launcher'), '/x/extension', false, env);
  assert.equal(readFileSync(join(dir, 'config', 'chromium-flags.conf'), 'utf8'), '');
});

test('the flags file hides the debugging bar, and the way back keeps the owner\'s own line', () => {
  const quiet = ext.withQuiet('--ozone-platform=wayland\n');
  assert.equal(quiet, `--ozone-platform=wayland\n# Added by Helm: no debugging bar while agents work in your browser.\n${ext.QUIET_FLAG}\n`);
  assert.equal(ext.withQuiet(quiet), quiet, 'adding twice changes nothing');
  assert.equal(ext.withQuiet(quiet, false), '--ozone-platform=wayland\n');
  const owners = `${ext.QUIET_FLAG}\n`;
  assert.equal(ext.withQuiet(owners), owners, 'the owner\'s own flag is enough');
  assert.equal(ext.withQuiet(owners, false), owners, 'and it stays on the way back');
});

test('at start the Helm service names the add-on in the browser\'s flags file, and a test copy never does', async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'install-'));
  const before = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = join(dir, 'config');
  t.after(() => { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; });
  const launcher = join(dir, 'brave'); writeFileSync(launcher, '#!/bin/sh\nCONF_FILE="${XDG_CONFIG_HOME}/brave-flags.conf"\n');
  const flags = join(dir, 'config', 'brave-flags.conf');
  mkdirSync(join(dir, 'config')); writeFileSync(flags, '--load-extension=/owner/add-on\n');
  const browsers = () => [{ name: 'Brave', program: join(dir, 'brave-bin'), launcher }];
  const quiet = new BrowserManager({ directory: join(dir, 'quiet'), canWindow: false, browsers });
  await quiet.prepare(); await quiet.stop();
  assert.equal(readFileSync(flags, 'utf8'), '--load-extension=/owner/add-on\n', 'tests leave the owner\'s browser alone');
  const manager = new BrowserManager({ directory: join(dir, 'helm'), canWindow: false, browsers });
  t.after(() => manager.stop());
  await manager.prepare({ install: true });
  assert.equal(readFileSync(flags, 'utf8'), `--load-extension=/owner/add-on,${ext.extensionFolder(join(dir, 'helm'))}\n# Added by Helm: no debugging bar while agents work in your browser.\n${ext.QUIET_FLAG}\n`);
  assert.ok(existsSync(join(ext.extensionFolder(join(dir, 'helm')), 'manifest.json')), 'the add-on is in Helm\'s folder');
  assert.equal(manager.relay.connected, false);
  assert.match(manager.ownBrowserSteps()[0], /Brave is closed/);
  const chosen = new BrowserManager({ directory: join(dir, 'chosen'), canWindow: false, browsers, mode: 'window' });
  writeFileSync(flags, ''); await chosen.prepare({ install: true }); await chosen.stop();
  assert.equal(readFileSync(flags, 'utf8'), '', 'the owner chose Helm\'s window: nothing is added');
});

test('the link lets in only the add-on with the key, and the driver with the token', async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'relay-'));
  const relay = await new ExtensionRelay({ linkFile: join(dir, 'helm-link.json'), extensionId: ext.EXTENSION_ID }).start();
  t.after(() => relay.stop());
  const { port, key } = JSON.parse(readFileSync(join(dir, 'helm-link.json'), 'utf8'));
  assert.equal(port, relay.port); assert.match(key, /^[0-9a-f]{64}$/);
  const refused = (url, options) => new Promise(resolve => { const ws = new WebSocket(url, options); ws.on('open', () => { ws.close(); resolve(false); }); ws.on('error', () => resolve(true)); });
  assert.equal(await refused(`ws://127.0.0.1:${port}/extension`, { origin: 'https://evil.example' }), true, 'a web page is refused');
  assert.equal(await refused(`ws://127.0.0.1:${port}/cdp/wrong`), true, 'a driver without the token is refused');
  // The right page with the wrong key is closed after its first answer.
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: `chrome-extension://${ext.EXTENSION_ID}` });
  const closed = new Promise(resolve => ws.on('close', resolve));
  ws.on('message', raw => { const message = JSON.parse(raw); if (message.type === 'challenge') ws.send(JSON.stringify({ type: 'hello', proof: '00'.repeat(32), nonce: 'x', tabs: [] })); });
  await closed;
  assert.equal(relay.connected, false);
});

// A stand-in for one profile's copy of the add-on: it proves the key and opens tabs.
const fakeAddOn = (dir, { profile, userAgent = 'Chrome/150', firstTab = 100, tabs = [], onCdp }) => new Promise((resolve, reject) => {
  const { port, key } = JSON.parse(readFileSync(join(dir, 'helm-link.json'), 'utf8'));
  const ws = new WebSocket(`ws://127.0.0.1:${port}/extension`, { origin: `chrome-extension://${ext.EXTENSION_ID}` });
  const addOn = { ws, calls: [], closedWith: null }; let next = firstTab;
  ws.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.type === 'challenge') { ws.send(JSON.stringify({ type: 'hello', proof: createHmac('sha256', Buffer.from(key, 'hex')).update(`helm-extension:${message.nonce}`).digest('hex'), nonce: 'n1', userAgent, version: ext.EXTENSION_VERSION, profile, tabs })); return; }
    if (message.type === 'welcome') { resolve(addOn); return; }
    addOn.calls.push(message.method);
    if (onCdp && message.method === 'cdp') { onCdp(message.params.method, () => ws.send(JSON.stringify({ id: message.id, result: {} })), message.params.tabId); return; }
    const tabId = next++;
    ws.send(JSON.stringify({ id: message.id, result: message.method === 'tabs.create' ? { tabId, targetId: `T${tabId}` } : { from: profile } }));
  });
  ws.on('close', code => { addOn.closedWith = code; resolve(addOn); });
  ws.on('error', reject);
});

test('each profile of the owner\'s browser has its own link, and a tab\'s steps go to its profile', async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'profiles-'));
  const relay = await new ExtensionRelay({ linkFile: join(dir, 'helm-link.json'), extensionId: ext.EXTENSION_ID, version: ext.EXTENSION_VERSION }).start();
  t.after(() => relay.stop());
  const personal = 'a'.repeat(32), work = 'b'.repeat(32);
  const one = await fakeAddOn(dir, { profile: personal, firstTab: 100 });
  const two = await fakeAddOn(dir, { profile: work, firstTab: 200 });
  assert.deepEqual(relay.profiles, [personal, work], 'both profiles are connected');
  const again = await fakeAddOn(dir, { profile: work });
  assert.equal(again.closedWith, 4001, 'one link per profile');
  const other = await fakeAddOn(dir, { profile: 'c'.repeat(32), userAgent: 'Other/1' });
  assert.equal(other.closedWith, 4001, 'one browser at a time');

  const driver = new WebSocket(relay.cdpUrl); await new Promise(resolve => driver.on('open', resolve));
  t.after(() => driver.close());
  let id = 0; const ask = (method, params = {}, sessionId) => new Promise(resolve => {
    const mine = ++id; const on = raw => { const m = JSON.parse(raw); if (m.id === mine) { driver.off('message', on); resolve(m); } };
    driver.on('message', on); driver.send(JSON.stringify({ id: mine, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
  assert.equal((await ask('Target.createTarget', { url: 'about:blank', helmProfile: work })).result.targetId, 'T200', 'the tab opens in the named profile');
  assert.equal((await ask('Target.createTarget', { url: 'about:blank' })).result.targetId, 'T100', 'with no name, in the first profile');
  assert.match((await ask('Target.createTarget', { url: 'about:blank', helmProfile: 'd'.repeat(32) })).error.message, /not connected/, 'never in another profile than the one named');
  await ask('Target.setAutoAttach', { autoAttach: true });
  const session = [...relay.tabs.values()].find(tab => tab.tabId === 200).sessionId;
  assert.deepEqual((await ask('Runtime.evaluate', {}, session)).result, { from: work }, 'a step goes to the profile that holds the tab');
  // One profile closes: only its tabs go, the other profile stays.
  one.ws.close();
  for (const until = Date.now() + 5000; Date.now() < until && relay.tabs.has(100);) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(relay.tabs.has(100), false); assert.equal(relay.tabs.has(200), true);
  assert.deepEqual(relay.profiles, [work]);
  two.ws.close();
});

test('a new tab goes to its address only after its set-up has its answers', async t => {
  // A page that loaded before that was never seen as loaded: the open waited 10 s and failed.
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'setup-'));
  const relay = await new ExtensionRelay({ linkFile: join(dir, 'helm-link.json'), extensionId: ext.EXTENSION_ID, version: ext.EXTENSION_VERSION }).start();
  t.after(() => relay.stop());
  const seen = []; let answerSetup, went; const gone = new Promise(resolve => { went = resolve; });
  const asked = new Promise(resolve => { answerSetup = resolve; });
  await fakeAddOn(dir, { profile: 'a'.repeat(32), onCdp: (method, answer) => {
    seen.push(method);
    if (method === 'Page.getFrameTree') answerSetup(answer); else answer();
    if (method === 'Page.navigate') went();
  } });
  const client = { announced: new Set(), aliases: new Set(), tabAliases: new Map(), ws: { readyState: 3 } };
  await relay.command(client, { method: 'Target.createTarget', params: { url: 'https://example.test/' } });
  const { sessionId } = [...relay.tabs.values()][0];
  const setup = relay.command(client, { method: 'Page.getFrameTree', sessionId });
  await relay.command(client, { method: 'Runtime.runIfWaitingForDebugger', sessionId });
  const answer = await asked;
  // This later command makes the whole trip, so a page load sent too early would show here.
  await relay.command(client, { method: 'Page.enable', sessionId });
  assert.equal(seen.includes('Page.navigate'), false, 'the tab still waits');
  answer(); await setup; await gone;
});

test('a frozen tab never blocks the driver, and joins when it answers again', async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'frozen-'));
  const relay = await new ExtensionRelay({ linkFile: join(dir, 'helm-link.json'), extensionId: ext.EXTENSION_ID, version: ext.EXTENSION_VERSION, answerMs: 1000 }).start();
  t.after(() => relay.stop());
  let thaw;
  await fakeAddOn(dir, { profile: 'a'.repeat(32), tabs: [{ tabId: 1, targetId: 'frozen' }, { tabId: 2, targetId: 'healthy' }],
    onCdp: (method, answer, tabId) => { if (tabId === 1) thaw = answer; else answer(); } });
  const driver = new WebSocket(relay.cdpUrl); await new Promise(resolve => driver.on('open', resolve));
  t.after(() => driver.close());
  const announced = []; let replied, joined;
  const reply = new Promise(resolve => { replied = resolve; }), back = new Promise(resolve => { joined = resolve; });
  driver.on('message', raw => {
    const m = JSON.parse(raw);
    if (m.id === 1) replied();
    if (m.method === 'Target.attachedToTarget') { announced.push(m.params.targetInfo.targetId); if (announced.length === 2) joined(); }
  });
  driver.send(JSON.stringify({ id: 1, method: 'Target.setAutoAttach', params: { autoAttach: true } }));
  await reply;
  assert.deepEqual(announced, ['healthy']);
  thaw(); await back;
  assert.deepEqual(announced, ['healthy', 'frozen']);
});

test('a new Helm reloads the add-on only where Developer mode keeps it on, and sees where the browser turned it off', async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'reload-'));
  const off = 'e'.repeat(32), on = 'f'.repeat(32);
  const relay = await new ExtensionRelay({ linkFile: join(dir, 'helm-link.json'), extensionId: ext.EXTENSION_ID, version: '9.9.9', canReload: async mark => mark === on }).start();
  t.after(() => relay.stop());
  const kept = await fakeAddOn(dir, { profile: off });
  await relay.reloads.get(off)?.promise;
  const reloaded = await fakeAddOn(dir, { profile: on, firstTab: 200 });
  for (const until = Date.now() + 5000; Date.now() < until && !reloaded.calls.includes('reload');) await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(reloaded.calls, ['reload'], 'Developer mode is on: the add-on loads the new files');
  assert.deepEqual(kept.calls, [], 'Developer mode is off: a reload would turn the add-on off, so it keeps running');
  assert.equal(relay.reloads.has(off), false, 'and no step waits for it');

  // The browser's own record, in the profile's Preferences (Brave 1.99 writes a list; older Chromium a number).
  const profile = { dataDir: dir, directory: 'Default' }; mkdirSync(join(dir, 'Default'));
  const write = value => writeFileSync(join(dir, 'Default', 'Preferences'), JSON.stringify(value));
  write({ extensions: { settings: { [ext.EXTENSION_ID]: { location: 4, disable_reasons: [16777216] } } } });
  assert.equal(ext.addonOff(profile), true); assert.equal(ext.developerMode(profile), false);
  write({ extensions: { ui: { developer_mode: true }, settings: { [ext.EXTENSION_ID]: { location: 8, disable_reasons: 1 } } } });
  assert.equal(ext.addonOff(profile), false, 'the owner turned it off: not this case'); assert.equal(ext.developerMode(profile), true);
  assert.equal(ext.addonOff({ dataDir: dir, directory: 'Missing' }), false);
});

// A real Chromium with the add-on loaded, driven through Helm's own browser code.
const chromiumPath = process.env.HELM_TEST_CHROMIUM || systemChromium();
const noChromium = !chromiumPath && 'no Chromium-based browser here';

const startBrowser = async (t, directory) => {
  ext.syncExtension(directory);
  const profile = join(directory, 'owner-profile'); mkdirSync(profile, { recursive: true });
  const child = spawn(chromiumPath, ['--headless=new', `--user-data-dir=${profile}`, `--load-extension=${ext.extensionFolder(directory)}`, '--no-first-run', '--password-store=basic', '--use-mock-keychain', '--disable-breakpad', '--disable-crash-reporter', 'about:blank'], { stdio: 'ignore' });
  const exited = new Promise(resolve => child.once('exit', resolve));
  t.after(async () => { child.kill(); await exited; });
  return child;
};

test('extended mode drives tabs in the owner\'s own browser and keeps them through a Helm restart', { skip: noChromium, timeout: 90000 }, async t => {
  const server = createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(req.url === '/pop' ? '<title>Popup</title>' : '<title>Own browser</title><label>Name<input id="name"></label><button onclick="document.querySelector(\'output\').textContent=document.querySelector(\'input\').value">Save</button><output></output><a href="/pop" target="_blank">Open popup</a>'); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const directory = mkdtempSync(join(process.env.HELM_DIR, 'own-'));
  ext.writeMode(directory, 'extended');
  const make = () => new BrowserManager({ directory, session: sid => ({ id: sid }), canWindow: true, ownerQuietMs: 300, extensionWaitMs: 20000, browsers: () => [] });
  let manager = make();
  // A failed check must still close this first link, or the run never ends.
  const first = manager; t.after(() => first.stop());
  await manager.prepare();
  await startBrowser(t, directory);
  assert.equal(await manager.relay.waitForExtension(20000), true, 'the add-on connects to Helm');

  const opened = (await manager.open('chat-1', { url })).tab;
  assert.equal(opened.url, url);
  const look = await manager.run('chat-1', opened.id, { kind: 'look' });
  assert.match(look.text, /Name/);
  const acted = await manager.run('chat-1', opened.id, { actions: [{ type: 'Ada', into: 'Name' }, { click: 'Save' }, { check: 'Ada' }] });
  assert.equal(acted.error, undefined, JSON.stringify(acted).slice(0, 400));
  // A background tab still answers fast: Helm makes it draw while an agent works.
  const started = Date.now();
  const clicked = await manager.run('chat-1', opened.id, { actions: [{ click: 'Save' }] });
  assert.equal(clicked.error, undefined); assert.ok(Date.now() - started < 1500, `a click took ${Date.now() - started} ms`);
  const shot = await manager.run('chat-1', opened.id, { kind: 'screenshot' });
  assert.match(shot.image, /^data:image\/(jpeg|png);base64,/);
  // Nothing from the owner's browser is copied into Helm's folder.
  assert.equal(existsSync(join(directory, 'chat-1', 'storage.json')), false);

  // Helm restarts: the add-on keeps the tab, and Helm takes it back.
  await manager.stop();
  manager = make(); t.after(() => manager.stop());
  await manager.prepare();
  assert.equal(await manager.relay.waitForExtension(20000), true, 'the add-on reconnects after a restart');
  const { tabs } = await manager.list('chat-1');
  assert.equal(tabs.length, 1); assert.equal(tabs[0].id, opened.id); assert.notEqual(tabs[0].asleep, true);
  const again = await manager.run('chat-1', opened.id, { actions: [{ check: 'Ada' }] });
  assert.equal(again.error, undefined, 'the same page, with what the agent typed');
  // After the restart, a link with target=_blank opens a tab with no opener: it is still this chat's.
  const popped = await manager.run('chat-1', opened.id, { actions: [{ click: 'Open popup' }] });
  assert.equal(popped.error, undefined, JSON.stringify(popped).slice(0, 400));
  let listed = [];
  for (const until = Date.now() + 10000; listed.length < 2 && Date.now() < until; await new Promise(resolve => setTimeout(resolve, 100))) listed = (await manager.list('chat-1')).tabs;
  assert.deepEqual(listed.map(tab => new URL(tab.url).pathname).sort(), ['/', '/pop']);
  await manager.close('chat-1', listed.find(tab => tab.url.endsWith('/pop')).id);

  // Back to Helm's own window: the tab goes to sleep and the add-on's tab closes.
  await manager.setMode('window');
  assert.equal(manager.relay, null);
  assert.equal(ext.readMode(directory), 'window');
  const rows = JSON.parse(readFileSync(join(directory, 'chat-1', 'tabs.json'), 'utf8'));
  assert.equal(rows.length, 1, 'the tab is kept to open again');
});

test('a restart closes only the owner\'s browser and opens it again with its last tabs', { skip: process.platform !== 'linux' && 'reads /proc' }, async t => {
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'restart-'));
  // A stand-in for the browser program: its own file, so only it matches.
  const program = join(dir, 'browser'); writeFileSync(program, readFileSync('/bin/sh')); chmodSync(program, 0o755);
  const running = spawn(program, ['-c', 'while :; do sleep 0.2; done'], { stdio: 'ignore' }), gone = new Promise(resolve => running.once('exit', resolve));
  const helms = spawn(program, ['-c', 'while :; do sleep 0.2; done', '--user-data-dir=/tmp/helm-window'], { stdio: 'ignore' });
  t.after(() => { running.kill(); helms.kill(); });
  // Both programs must have started: one still starting has no command line to tell it apart.
  await Promise.all([running, helms].map(child => new Promise(resolve => child.once('spawn', resolve))));
  assert.deepEqual(ext.ownBrowserPids(program), [running.pid], 'Helm\'s own window is never the owner\'s browser');
  const said = join(dir, 'said'), launcher = join(dir, 'launcher');
  writeFileSync(launcher, `#!/bin/sh\necho "$@" > ${said}\n`); chmodSync(launcher, 0o755);
  const result = await ext.restartOwnBrowser({ program, launcher, env: { ...process.env, HELM_NO_SERVICE: '1' } });
  assert.equal(result.closed, 1); await gone;
  for (const until = Date.now() + 5000; Date.now() < until && !existsSync(said);) await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(readFileSync(said, 'utf8').trim(), '--restore-last-session');
  assert.equal(helms.exitCode, null, 'other copies keep running');
});

test('an agent can never restart the owner\'s browser', async () => {
  const { runBrowserCommand } = await import('../packages/connect/src/browser-cli.js');
  const calls = [];
  const run = args => runBrowserCommand(args, { rpc: async (env, method) => { calls.push(method); return {}; }, self: () => 'here', env: { HELM_SESSION_ID: 'chat-1' }, print: () => {} });
  await assert.rejects(run(['mode', 'extended', '--restart']), /never restart/);
  assert.equal(calls.length, 0, 'nothing was sent for --restart');
});

test('menu setup keeps Flatpak and other add-ons, then restores the owner entry', () => {
  const directory = mkdtempSync(join(process.env.HELM_DIR, 'menu-'));
  const desktopFile = join(directory, 'org.wave.Browser.desktop'), env = { HOME: directory };
  const original = '[Desktop Entry]\nName=Wave\nExec=/usr/bin/flatpak run org.wave.Browser --load-extension=/owner %U\n[Desktop Action private]\nExec=/usr/bin/flatpak run org.wave.Browser --incognito\n';
  writeFileSync(desktopFile, original);
  const browser = { name: 'Wave', program: '/usr/bin/flatpak', desktopFile };
  const target = ext.setDesktop(browser, '/helm folder/extension', true, env, 'linux');
  const added = readFileSync(target, 'utf8');
  assert.match(added, /# Helm browser entry:/);
  assert.match(added, /Exec=\/usr\/bin\/flatpak run org.wave.Browser "--load-extension=\/owner,\/helm folder\/extension" %U --silent-debugger-extension-api/);
  assert.equal((added.match(/--silent-debugger-extension-api/g) || []).length, 2);
  ext.setDesktop(browser, '/helm folder/extension', true, env, 'linux');
  assert.equal(readFileSync(target, 'utf8'), added);
  ext.setDesktop(browser, '/helm folder/extension', false, env, 'linux');
  assert.equal(existsSync(target), false);
  assert.equal(readFileSync(desktopFile, 'utf8'), original);
  mkdirSync(join(target, '..'), { recursive: true }); writeFileSync(target, original);
  ext.setDesktop({ ...browser, desktopFile: target }, '/extension', true, env, 'linux');
  ext.setDesktop({ ...browser, desktopFile: target }, '/extension', false, env, 'linux');
  assert.equal(readFileSync(target, 'utf8'), original);
});

test('switching the main browser removes old setup and closes its link', async t => {
  const directory = mkdtempSync(join(process.env.HELM_DIR, 'switch-'));
  const before = process.env.XDG_CONFIG_HOME; process.env.XDG_CONFIG_HOME = join(directory, 'config');
  t.after(() => { if (before === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = before; });
  const browsers = ['brave', 'vivaldi'].map(name => {
    const launcher = join(directory, name); writeFileSync(launcher, `#!/bin/sh\n${name}-flags.conf\n`);
    return { name, program: launcher, launcher };
  });
  const manager = new BrowserManager({ directory, canWindow: true, browsers: () => browsers });
  t.after(() => manager.stop()); await manager.prepare({ install: true });
  const relay = manager.relay, folder = ext.extensionFolder(directory);
  await manager.setMain('Brave');
  assert.equal(manager.relay, relay, 'saving the current browser keeps the live link');
  assert.equal((await manager.modeInfo()).folder, folder);
  await manager.setMain('Vivaldi');
  assert.notEqual(manager.relay, relay);
  assert.doesNotMatch(readFileSync(join(directory, 'config/brave-flags.conf'), 'utf8'), /load-extension/);
  assert.match(readFileSync(join(directory, 'config/vivaldi-flags.conf'), 'utf8'), /load-extension/);
  assert.notEqual((await manager.modeInfo()).folder, folder, 'the old browser cannot reconnect to the new browser link');
  await manager.setMode('window');
  assert.equal(readFileSync(join(directory, 'config/vivaldi-flags.conf'), 'utf8'), '');
});

test('launch flags keep existing add-ons and do not mistake Helium for Chrome', () => {
  const directory = mkdtempSync(join(process.env.HELM_DIR, 'launch-flags-'));
  const launcher = join(directory, 'launcher'); writeFileSync(launcher, '#!/bin/sh\nwave-flags.conf\n');
  writeFileSync(join(directory, 'wave-flags.conf'), '--load-extension=/owner\n');
  assert.deepEqual(ext.extensionArgs('/helm', false, launcher, ['run', 'org.wave.Browser', '--load-extension=/other'], { XDG_CONFIG_HOME: directory }), ['run', 'org.wave.Browser', '--load-extension=/owner,/other,/helm', ext.QUIET_FLAG]);
  assert.equal(ext.manualBrowser({ name: 'Helium', program: '/opt/helium/chrome' }), false);
});

test('macOS and Windows find the real browser and exclude Helm app windows', () => {
  const program = '/Applications/Wave.app/Contents/MacOS/Wave';
  assert.deepEqual(ext.ownBrowserPids(program, { platform: 'darwin', run: () => `12 ${program} --no-first-run\n13 ${program} --user-data-dir=/helm/app-window\n14 ${program} --type=renderer` }), [12]);
  const exe = 'C:/Wave/browser.exe';
  assert.deepEqual(ext.ownBrowserPids(exe, { platform: 'win32', run: () => JSON.stringify([
    { ProcessId: 12, ExecutablePath: exe, CommandLine: `${exe} --no-first-run` },
    { ProcessId: 13, ExecutablePath: exe, CommandLine: `${exe} --user-data-dir=/helm/app-window` },
    { ProcessId: 14, ExecutablePath: exe, CommandLine: `${exe} --type=renderer` },
  ]) }), [12]);
});

test('a guest from another machine keeps its chat\'s read-only mode and cannot take a local chat\'s name', async () => {
  const seen = [];
  const manager = { open: async (id, p) => { seen.push(['open', id, manager.session(id)]); return { ok: true }; }, session: null };
  const routes = createBrowserRoutes({ sessions: { get: () => { throw new Error('thread not found'); } }, manager });
  manager.session = id => routes.guests.get(id);
  const guest = { chat: 'chat-1', from: 'vm', mode: 'readonly', title: 'Cloudflare fix' };
  await routes.dispatch('browser.open', { id: 'guest-vm-chat-1', url: 'https://example.com', guest });
  assert.deepEqual(seen[0][2], { id: 'guest-vm-chat-1', guest: true, ...guest }, 'the guest keeps its chat\'s read-only mode');
  await assert.rejects(routes.dispatch('browser.setup', { id: 'guest-vm-chat-1', do: 'restart', guest }), /only on the chat's own machine/);
  await assert.rejects(routes.dispatch('browser.open', { id: 'chat-9', guest }), /belongs to a Helm thread/, 'a guest cannot take a local chat\'s name');
});
