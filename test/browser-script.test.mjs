import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-browser-script-'));
process.env.HELM_NO_SERVICE = '1';
// No real windows on the screen of the machine running the tests.
delete process.env.WAYLAND_DISPLAY; delete process.env.DISPLAY;
for (const [key, file] of Object.entries({ HELM_DB: 'test.db', HELM_SSH_DIR: 'ssh', HELM_TERMINALS_SOCKET: 'term.sock', HELM_PROCS_SOCKET: 'proc.sock', HELM_NATIVE_SOCKET: 'native.sock' })) process.env[key] = join(process.env.HELM_DIR, file);
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
const { BrowserManager } = await import('../packages/connect/src/browser.js');
const { createBrowserRoutes } = await import('../packages/connect/src/browser-routes.js');
const { runBrowserCommand, browserOutput } = await import('../packages/connect/src/browser-cli.js');

const scripts = mkdtempSync(join(process.env.HELM_DIR, 'scripts-'));
let named = 0;
const file = (source, ext = 'js') => { const path = join(scripts, `script-${++named}.${ext}`); writeFileSync(path, source); return path; };
// The CLI as an agent runs it, with the Helm service's routes behind its calls.
const cli = (routes, chat, extra = {}) => async args => {
  const printed = [], exits = [];
  const result = await runBrowserCommand(args, { env: { HELM_SESSION_ID: chat }, self: () => 'local', print: text => printed.push(text), exit: (...a) => exits.push(a), rpc: (env, method, params) => routes.dispatch(method, params), ...extra });
  assert.equal(printed.at(-1), browserOutput(JSON.parse(JSON.stringify(result))), 'the CLI prints the answer, with the page as text');
  return { result, exits };
};

const prices = { 1: [80, 95], 2: [70, 60], 3: [45, 99] };
const { stepOver } = await import('../packages/connect/src/browser-step.js');
async function shop(t, mode = {}) {
  const server = createServer((req, res) => {
    const n = Number(/^\/page\/(\d)$/.exec(req.url)?.[1] || 1);
    res.setHeader('Content-Type', 'text/html');
    res.end(`<title>Page ${n}</title><h1>Results ${n}</h1><ul>${prices[n].map(p => `<li class=price>$${p}</li>`).join('')}</ul>${n < 3 ? `<a href="/page/${n + 1}">Next</a>` : ''}`);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const manager = new BrowserManager({ directory: mkdtempSync(join(process.env.HELM_DIR, 'shop-')), session: id => ({ id, mode: mode[id] || 'default' }), canWindow: false });
  t.after(async () => { await manager.stop(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  try { await manager.start(); } catch { t.skip('no Chromium here'); return null; }
  return { manager, routes: createBrowserRoutes({ manager }), url: `http://127.0.0.1:${server.address().port}/page/1` };
}

test('a failing step stops the script and says which step failed, with candidates and a page read', { timeout: 60000 }, async t => {
  const env = await shop(t); if (!env) return;
  const { tab } = await env.manager.open('one', { url: env.url });
  const path = file(`
    log('before');
    if (await browser.check('Results 1')) await browser.click('Next');
    await browser.click('the Buy button');
    log('never');`);
  const { result, exits } = await cli(env.routes, 'one')(['script', tab.id, path]);
  assert.equal(result.ok, false);
  assert.match(result.error, /no matching target "the Buy button"/);
  assert.deepEqual(result.step, { number: 3, call: 'click', tab: tab.id, action: { click: 'the Buy button', look: false } });
  assert.ok(Array.isArray(result.candidates));
  assert.match(result.page.text, /Results 2/, 'the read shows where the script stopped');
  assert.deepEqual(result.log, ['before']); assert.equal(result.steps, 3); assert.deepEqual(exits, [[1, false]]);
  // The script's own error names the last step it took.
  const own = (await cli(env.routes, 'one')(['script', tab.id, file(`await browser.check('Results 2'); throw new Error('no cheap price')`)])).result;
  assert.equal(own.ok, false); assert.equal(own.error, 'no cheap price'); assert.equal(own.afterStep.call, 'check'); assert.match(own.page.text, /Results 2/);
});

test('a read-only chat runs reads in a script but refuses a click before it reaches the page', { timeout: 60000 }, async t => {
  const env = await shop(t, { reader: 'readonly' }); if (!env) return;
  const { tab } = await env.manager.open('reader', { url: env.url });
  const path = file(`
    const page = await browser.look();
    log(page.elements.length ? 'read' : 'empty');
    log(await browser.check('Results 1'));
    await browser.click('Next');`);
  const { result } = await cli(env.routes, 'reader')(['script', tab.id, path]);
  assert.equal(result.ok, false);
  assert.match(result.error, /read-only/);
  assert.equal(result.step.number, 3); assert.equal(result.step.call, 'click');
  assert.deepEqual(result.log, ['read', 'true']);
  assert.equal(env.manager.tabs.get(tab.id).page.url(), env.url, 'the page did not change');
  assert.match(result.page.text, /Results 1/);
});

test('a module script reads from input, opens more tabs, and a timeout stops later steps', async () => {
  const calls = [], answers = {
    'browser.open': p => ({ tab: { id: 'second', url: p.url }, text: 'Second page', elements: [] }),
    'browser.list': () => ({ tabs: [{ id: 'first' }, { id: 'second' }] }),
    'browser.action': p => p.action.kind === 'look' ? { text: `look ${p.tabId}`, elements: [] } : { tab: { id: p.tabId } },
  };
  const routes = { dispatch: async (method, params) => { calls.push([method, params]); return answers[method](params); } };
  const source = `import { strict as assert } from 'node:assert';
export default async function (browser, { log, args }) {
  const second = await browser.open('http://localhost:1/');
  assert.equal(second.text, 'Second page');
  await second.click({ ref: 4, role: 'button', name: 'Go' });
  await browser.tab('first').type('Name', args.name, { enter: true, look: true });
  log((await browser.tabs()).length, 'tabs');
  return second.id;
}`;
  const { result } = await cli(routes, 'one', { readInput: async () => source })(['script', 'first', '-', 'name=Ada']);
  assert.equal(result.ok, true, result.error); assert.equal(result.value, 'second'); assert.deepEqual(result.log, ['2 tabs']); assert.equal(result.steps, 4);
  assert.deepEqual(calls.map(([method, params]) => [method, params.tabId ?? null, params.action ?? null]), [
    ['browser.open', null, null],
    ['browser.action', 'second', { click: 4, look: false }],
    ['browser.action', 'first', { type: 'Ada', into: 'Name', enter: true, look: true }],
    ['browser.list', null, null],
  ]);
  assert.ok(calls.every(([, params]) => params.id === 'one'), 'every call names the chat');
  // A module file on disk works too.
  assert.equal((await cli(routes, 'one')(['script', 'first', file('export default async browser => browser.id;')])).result.value, 'first');

  // --timeout ends the script; a step it sends later is refused.
  let release, late; const lateDone = new Promise(resolve => { late = resolve; });
  globalThis.scriptGate = new Promise(resolve => { release = resolve; });
  globalThis.scriptLate = late;
  calls.length = 0;
  const { result: stopped, exits } = await cli(routes, 'one')(['script', 'first', file(`
    await browser.look();
    await globalThis.scriptGate;
    try { await browser.click('Next'); } catch (error) { globalThis.scriptLate(error.message); }`), '--timeout', '200']);
  assert.equal(stopped.ok, false); assert.equal(stopped.error, 'The script timed out after 200 ms.'); assert.equal(stopped.afterStep.call, 'look');
  assert.equal(stopped.page.text, 'look first'); assert.deepEqual(exits, [[1, true]]);
  release();
  assert.equal(await lateDone, 'the script timed out after 200 ms, so this step was not sent');
  assert.deepEqual(calls.map(([, params]) => params.action.kind), ['look', 'look'], 'the click never left the CLI');

  // A script that does not load says so, and sends nothing.
  calls.length = 0;
  const broken = (await cli(routes, 'one')(['script', 'first', file('if (')])).result;
  assert.equal(broken.ok, false); assert.match(broken.error, /^The script did not load: /); assert.equal(broken.steps, 0); assert.equal(calls.length, 0);
  await assert.rejects(runBrowserCommand(['script', 'first'], { env: { HELM_SESSION_ID: 'one' }, self: () => 'local', rpc: async () => ({}) }), /needs a tab and a file/);
  await assert.rejects(runBrowserCommand(['script', 'first', 'x.js', '--timeout', 'soon'], { env: { HELM_SESSION_ID: 'one' }, self: () => 'local', rpc: async () => ({}) }), /whole number/);
});

test('a hand-off gives the tab back however it ends, and keeps it while the owner is not finished', async () => {
  for (const [answer, want] of [[{ state: 'answered', answer: { ended: 'signed-in' } }, { ended: 'signed-in' }], [{ state: 'refused' }, { done: false }], [null, { done: false }], [{ state: 'timeout', kept: true }, { waiting: true }]]) {
    const calls = [];
    const rpc = async (env, method, params) => {
      calls.push(method === 'browser.handoff' ? (params.release ? 'release' : 'hand') : method);
      if (method === 'browser.handoff') return params.release ? { tab: { id: 'tab' }, text: 'page' } : { handedOff: true, stepId: 'step', tab: { id: 'tab', title: 'Sign in' } };
      if (method === 'phone.ask') { if (!answer) throw new Error('This chat cannot ask the owner.'); return { state: 'asking' }; }
      if (method === 'phone.wait') return answer;
      return {};
    };
    const result = await runBrowserCommand(['handoff', 'tab', '--note', 'Sign in to GitHub'], { env: { HELM_SESSION_ID: 'one' }, self: () => 'local', print: () => {}, rpc });
    for (const [key, value] of Object.entries(want)) assert.equal(result[key], value);
    assert.equal(calls.filter(c => c === 'release').length, want.waiting ? 0 : 1);
  }
});

test('a browser step never ends on a form the owner still fills in', () => {
  const page = { url: 'https://shop.test/pay', title: 'Pay', size: '1', at: 0, login: false, pay: false, typed: false };
  // [what the page shows, seconds since the page changed and the owner touched it] -> the end
  const run = (looks, url = 'https://shop.test/pay') => { const step = { url }; let now = 1e6, end = null; for (const [change, wait] of looks) { end = stepOver(step, { ...page, ...change, at: now }, now); now += wait * 1000; end ||= stepOver(step, { ...page, ...change, at: now - wait * 1000 }, now); } return end; };
  const login = { login: true }, moved = { url: 'https://shop.test/next' };
  assert.equal(run([[login, 60]]), null, 'the form is open');
  assert.equal(run([[login, 1], [{ typed: true }, 60]]), null, 'typed text');
  assert.equal(run([[login, 1], [{ busy: true }, 60]]), null, 'a slow page');
  assert.equal(run([[login, 1], [{}, 2]]), null, 'the page still changes');
  assert.equal(run([[login, 1], [{}, 4]]), 'signed-in');
  assert.equal(run([[login, 1], [{ url: 'https://shop.test/login/check' }, 4]]), null, 'a second sign-in page');
  assert.equal(run([[{ pay: true }, 1], [{ confirm: true }, 60]]), null, 'the owner must still press Pay');
  assert.equal(run([[{ pay: true }, 1], [{}, 9]]), 'form-gone');
  assert.equal(run([[{}, 60]]), null, 'nothing happened');
  assert.equal(run([[moved, 5]]), null, 'the owner is still there');
  assert.equal(run([[moved, 9]]), 'moved');
});

test('only the linked owner can tap the current site check, once, in its original tab', { timeout: 60000 }, async t => {
  const env = await shop(t); if (!env) return;
  const { manager, routes, url } = env;
  const { tab } = await manager.open('one', { url });
  const page = manager.tabs.get(tab.id).page;
  await page.setContent('<button class=g-recaptcha onclick="this.remove()">Local demo</button>');
  const id = 'one', tabId = tab.id;
  const { checkId, origin } = await manager.captcha(id, tabId, { phone: true, wait: 0 });
  const check = { id, tabId, checkId, origin };
  await assert.rejects(routes.dispatch('browser.ownerCheck', check), /unknown browser method/);
  await assert.rejects(manager.ownerCheck(check, null), /ended/);
  await assert.rejects(manager.ownerCheck({ ...check, origin: 'https://other.example' }, 'owner'), /ended/);
  const open = () => manager.ownerCheck(check, 'owner');
  const tap = (view, device = 'owner') => manager.ownerCheck({ ...check, tap: { view, x: .5, y: .5 } }, device);
  const first = await open();
  assert.match(first.image, /^data:image\/jpeg;base64,/);
  await assert.rejects(tap(first.view, 'different'), /Refresh/);
  const before = await open();
  await page.evaluate(() => { location.hash = 'changed'; });
  await assert.rejects(tap(before.view), /Refresh/);
  const current = await open();
  assert.equal((await tap(current.view)).tapped, true);
  assert.equal(await page.locator('button').count(), 0);
  assert.equal((await manager.captcha(id, tabId, { checkId, wait: 1000 })).solved, true);
  await assert.rejects(tap(current.view), /ended/);
});

test('the site check goes to the home chat and stopping it releases the remote browser', async () => {
  const calls = [];
  const rpc = async (env, method, p) => {
    calls.push([env, method]);
    if (method === 'browser.captcha') return p.stop ? { solved: false } : { waiting: true, checkId: 'a'.repeat(32), origin: 'https://example.com' };
    if (method === 'phone.ask') {
      assert.equal(p.sessionId, 'one');
      assert.equal(p.check.env, 'away');
      assert.equal(p.guest, undefined);
      return { state: 'asking' };
    }
    if (method === 'phone.wait') return { state: 'refused' };
  };
  const { result } = await cli(null, 'one', { rpc, machine: () => 'away', findSession: async () => null })(['captcha', 'tab', '--machine', 'away']);
  assert.equal(result.solved, false);
  assert.deepEqual(calls, [['away', 'browser.captcha'], ['local', 'phone.ask'], ['away', 'browser.captcha'],
    ['local', 'phone.wait'], ['local', 'phone.cancel'], ['away', 'browser.captcha']]);
});
