import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { chromium } from 'playwright';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NumberedInputDelivery } from '../../packages/connect/src/input-delivery.js';

let browser, script;
before(async () => {
  browser = await chromium.launch({ headless: true,
    ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}),
  });
  const bundle = await build({ stdin: { contents: `
    import { Client } from './apps/web/src/client';
    // These tests measure browser scheduling against stand-in hubs.
    // security-routes tests exercise real machine and browser signatures.
    window.Client = class extends Client {
      constructor(endpoints, token) { super(endpoints, token, undefined, {
        headers: async () => ({}), protocols: async () => ['helm', token],
        offer: async (_target, payload) => ({ ...payload, credential: token }),
        allowed: () => true, acceptTrust() {},
      }); }
    };
  `, resolveDir: process.cwd(), loader: 'ts' }, bundle: true, write: false, format: 'iife' });
  script = bundle.outputFiles[0].text;
});
after(async () => { await browser?.close(); });

async function hub(context, reach = 1) {
  const state = { delay: 0, upgradeDelay: 0, upgrades: 0, sockets: [], calls: [] };
  const timers = new Set();
  const later = (callback, delay) => {
    const timer = setTimeout(() => { timers.delete(timer); callback(); }, delay);
    timers.add(timer);
  };
  const server = createServer((request, response) => {
    response.setHeader('access-control-allow-origin', '*');
    response.setHeader('access-control-allow-headers', 'authorization');
    if (request.method === 'OPTIONS') { response.end(); return; }
    if (request.url === '/api/action') {
      let body = '';
      request.on('data', data => { body += data; });
      request.on('end', () => {
        const action = JSON.parse(body);
        if (action.method === 'session.action-status') {
          response.end(JSON.stringify({ result: { state: 'missing' } }));
        } else {
          const socket = { terminate: () => response.destroy(), send: raw => {
            const reply = JSON.parse(raw);
            if (!reply.ok) { response.statusCode = 503; response.end(JSON.stringify(reply.error)); }
            else response.end(JSON.stringify({ result: reply.result }));
          } };
          const frame = { ...action, t: 'rpc', id: 'http' };
          state.calls.push({ socket, frame });
          state.onRpc?.({ socket, frame });
        }
      });
    } else if (request.url.startsWith('/api/')) {
      later(() => {
        response.setHeader('content-type', 'application/json');
        response.end(JSON.stringify({ machines: Array.from({ length: reach }, (_, index) => ({ id: `machine-${index}`, online: true })), endpoints: [] }));
      }, state.delay);
    } else response.end('<!doctype html><title>Connection test</title>');
  });
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => (state.upgrades++, later(() => {
    sockets.handleUpgrade(request, socket, head, connection => sockets.emit('connection', connection));
  }, state.upgradeDelay)));
  sockets.on('connection', socket => {
    state.sockets.push(socket);
    socket.on('message', raw => {
      const frame = JSON.parse(raw);
      if (frame.t === 'ping') socket.send(JSON.stringify({ t: 'pong' }));
      if (frame.t === 'rpc') { state.calls.push({ socket, frame }); state.onRpc?.({ socket, frame }); }
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  context.after(() => {
    for (const timer of timers) clearTimeout(timer);
    for (const socket of sockets.clients) socket.terminate();
    sockets.close(); server.closeAllConnections(); server.close();
  });
  return Object.assign(state, { url: `http://127.0.0.1:${server.address().port}` });
}

async function pageFor(context, home) {
  const page = await browser.newPage();
  context.after(() => page.close());
  await page.goto(home.url);
  await page.addScriptTag({ content: script });
  await page.evaluate(async url => {
    window.client = new window.Client([url], 'test-token');
    await window.client.connect();
  }, home.url);
  return page;
}

test('real browser reconnect skips a six-second HTTP discovery delay', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  home.delay = 6000;
  const started = Date.now();
  home.sockets[0].terminate();
  await page.waitForFunction(() => !window.client.connected);
  await page.waitForFunction(() => window.client.connected, undefined, { timeout: 3000 });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 3000);
  context.diagnostic(`Reconnected in ${elapsed}ms with HTTP discovery delayed 6000ms`);
  assert.equal(home.sockets.length, 2);
  await page.evaluate(() => window.client.close());
});

test('a real browser keeps one delivery ID when the daemon accepts a message but its reply is lost', async context => {
  const home = await hub(context);
  const receipts = new Map();
  let accepted = 0;
  home.onRpc = ({ socket, frame }) => {
    assert.equal(frame.method, 'session.deliver');
    if (!receipts.has(frame.params.messageId)) {
      accepted++;
      receipts.set(frame.params.messageId, { ok: true, delivery: { messageId: frame.params.messageId, state: 'done', accepted: true } });
      socket.terminate(); // the next connection stands in for the new daemon
    } else socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: receipts.get(frame.params.messageId) }));
  };
  const page = await pageFor(context, home);
  await page.evaluate(() => { window.result = window.client.input('laptop', { id: 'helper', data: 'change of plan' }, 10_000); });
  assert.equal((await page.evaluate(() => window.result)).delivery.accepted, true);
  assert.equal(accepted, 1);
  assert.ok(home.calls.length >= 2);
  assert.equal(new Set(home.calls.map(call => call.frame.params.messageId)).size, 1);
  await page.evaluate(() => window.client.close());
});

test('a browser message started during reconnect waits and is delivered after the connection returns', async context => {
  const home = await hub(context);
  home.onRpc = ({ socket, frame }) => socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: { ok: true, delivery: { messageId: frame.params.messageId, state: 'done', accepted: true } } }));
  const page = await pageFor(context, home);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  assert.equal(await page.evaluate(() => window.client.connected), false);
  await page.evaluate(() => { window.result = window.client.input('laptop', { id: 'helper', data: 'stop the old plan' }, 10_000); });
  assert.equal((await page.evaluate(() => window.result)).delivery.accepted, true);
  assert.equal(home.calls.length, 1);
  assert.equal(home.calls[0].frame.method, 'session.deliver');
  await page.evaluate(() => window.client.close());
});

test('real browser recovers after offline without relying on another online event', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  await page.evaluate(() => window.dispatchEvent(new Event('offline')));
  assert.equal(await page.evaluate(() => window.client.connected), false);
  await page.waitForFunction(() => window.client.connected, undefined, { timeout: 3000 });
  assert.equal(home.sockets.length, 2);
  await page.evaluate(() => window.client.close());
});

test('a frozen browser tab reconnects on resume after losing its idle hub socket', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  const protocol = await page.context().newCDPSession(page);
  await protocol.send('Page.setWebLifecycleState', { state: 'frozen' });
  const closed = new Promise(resolve => home.sockets[0].once('close', resolve));
  home.sockets[0].terminate();
  await closed;
  await protocol.send('Page.setWebLifecycleState', { state: 'active' });
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
  await page.waitForFunction(() => window.client.connected, undefined, { timeout: 3000 });
  assert.equal(home.sockets.length, 2);
  await page.evaluate(() => window.client.close());
});

test('real browser keeps pending writes on the old socket during a slow hub upgrade', async context => {
  const local = await hub(context);
  const remote = await hub(context, 3);
  remote.upgradeDelay = 1500;
  const page = await pageFor(context, local);
  await page.evaluate(url => {
    window.result = window.client.rpc('vm', 'session.input', { data: 'once' });
    window.client.learn([location.origin, url]);
  }, remote.url);
  const end = Date.now() + 3000;
  while (!remote.upgrades && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(remote.upgrades, 1);
  assert.equal(await page.evaluate(() => window.client.connected), true);
  assert.equal(await page.evaluate(() => window.client.relay), local.url);
  await page.waitForFunction(url => window.client.relay === url, remote.url);
  assert.equal(local.calls.length, 1);
  assert.equal(remote.calls.length, 0);
  const { socket, frame } = local.calls[0];
  assert.equal(socket.readyState, 1);
  socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted once' }));
  assert.equal(await page.evaluate(() => window.result), 'accepted once');
  await page.evaluate(() => window.client.close());
});

test('a real browser keeps an old hub write when its replacement disconnects', async context => {
  const local = await hub(context);
  const remote = await hub(context, 3);
  const page = await pageFor(context, local);
  await page.evaluate(url => {
    window.result = window.client.rpc('vm', 'session.input', { data: 'once' });
    window.result.then(() => { window.finished = true; }, error => { window.failure = error.message; });
    window.client.learn([location.origin, url]);
  }, remote.url);
  await page.waitForFunction(url => window.client.relay === url, remote.url);
  remote.sockets[0].terminate();
  await page.waitForFunction(() => !window.client.connected);
  assert.equal(await page.evaluate(() => window.failure), undefined);
  const { socket, frame } = local.calls[0];
  assert.equal(socket.readyState, 1);
  socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted once' }));
  assert.equal(await page.evaluate(() => window.result), 'accepted once');
  assert.equal(local.calls.length + remote.calls.length, 1);
  await page.evaluate(() => window.client.close());
});

test('a real browser reports a lost old hub write without cancelling the new hub write', async context => {
  const local = await hub(context);
  const remote = await hub(context, 3);
  const page = await pageFor(context, local);
  await page.evaluate(url => {
    window.oldResult = window.client.rpc('vm', 'session.input', { data: 'old' })
      .catch(error => { window.failure = error.message; });
    window.client.learn([location.origin, url]);
  }, remote.url);
  await page.waitForFunction(url => window.client.relay === url, remote.url);
  remote.onRpc = ({ socket, frame }) => socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted once' }));
  local.sockets[0].terminate();
  await page.waitForFunction(() => window.failure);
  assert.match(await page.evaluate(() => window.failure), /disconnected/);
  assert.equal(await page.evaluate(() => window.client.rpc('vm', 'session.input', { data: 'new' })), 'accepted once');
  assert.equal(await page.evaluate(() => window.client.connected), true);
  assert.equal(local.calls.length, 1);
  assert.equal(remote.calls.length, 1);
  await page.evaluate(() => window.client.close());
});

test('large image writes choose the hub before sending on a direct channel', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  await page.evaluate(() => {
    window.directSends = 0;
    window.client.peers.set('laptop', { ready: true, channel: { readyState: 'open', send: () => { window.directSends++; throw Error('send buffer full'); }, close() {} }, pc: { close() {} } });
    window.imageResult = window.client.rpc('laptop', 'session.input', { id: 'native', data: 'look', attachments: [{ filename: 'screen.jpg', mime: 'image/jpeg', data: 'aGVs'.repeat(200000) }] });
  });
  await page.waitForFunction(() => window.client.pending.size === 1);
  const end = Date.now() + 2000;
  while (!home.calls.length && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(home.calls.length, 1);
  assert.equal(await page.evaluate(() => window.directSends), 0);
  const {socket,frame} = home.calls[0];
  assert.equal(frame.params.attachments[0].data.length, 800000);
  socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: {ok:true} }));
  assert.deepEqual(await page.evaluate(() => window.imageResult), {ok:true});
  await page.evaluate(() => window.client.close());
});

test('model and effort changes avoid a silent direct peer and are delivered once over the connected hub', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  await page.evaluate(() => {
    window.directSends = 0;
    window.client.peers.set('laptop', { ready: true, channel: { readyState: 'open',
      send: () => { window.directSends++; }, close() {} }, pc: { close() {} } });
    window.settingsResult = Promise.all([
      window.client.rpc('laptop', 'session.model', { id: 'chat', model: 'sonnet' }),
      window.client.rpc('laptop', 'session.effort', { id: 'chat', effort: 'medium' }),
    ]);
  });
  const end = Date.now() + 2000;
  while (home.calls.length < 2 && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(home.calls.length, 2);
  assert.equal(await page.evaluate(() => window.directSends), 0);
  assert.deepEqual(home.calls.map(call => call.frame.method), ['session.model', 'session.effort']);
  for (const { socket, frame } of home.calls) {
    socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: { ok: true } }));
  }
  assert.deepEqual(await page.evaluate(() => window.settingsResult), [{ ok: true }, { ok: true }]);
  await page.evaluate(() => window.client.close());
});


test('a live connection can send when ordinary web requests do not answer', async context => {
  const home = await hub(context);
  home.delay = 60_000;
  home.onRpc = ({ socket, frame }) => socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: { ok: true, delivery: { messageId: frame.params.messageId, state: 'done', accepted: true } } }));
  // Connect before slowing unrelated discovery; writes must not need an HTTP preflight.
  home.delay = 0;
  const page = await pageFor(context, home);
  home.delay = 60_000;
  await page.route('**/api/action', route => route.abort());
  assert.equal((await page.evaluate(() => window.client.input('laptop', { id: 'chat', data: 'live still works' }))).delivery.accepted, true);
  assert.equal(home.calls.length, 1);
  await page.evaluate(() => window.client.close());
});

test('two browser tabs claim the same terminal write on the server once', async context => {
  const home = await hub(context);
  const dir = mkdtempSync(join(tmpdir(), 'helm-terminal-claim-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  let terminalWrites = 0;
  const delivery = new NumberedInputDelivery({
    get: () => ({ pty: true }),
    async input(_id, _text, { terminalDelivery }) {
      const written = terminalDelivery.beforeWrite();
      terminalWrites++;
      written();
    },
  }, { dir });
  context.after(() => delivery.stop());
  home.onRpc = async ({ socket, frame }) => {
    assert.equal(frame.method, 'session.deliver');
    const result = await delivery.deliver(frame.params, 'phone');
    socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result }));
  };
  const tabs = await Promise.all([pageFor(context, home), pageFor(context, home)]);
  const replies = await Promise.all(tabs.map(page => page.evaluate(() => window.client.input('pc', { id: 'terminal', data: 'once' }, 5000, 'd'.repeat(32)))));
  assert.ok(replies.every(reply => reply.delivery.state === 'sent' && reply.delivery.accepted === false));
  assert.equal(terminalWrites, 1);
  await Promise.all(tabs.map(page => page.evaluate(() => window.client.close())));
});


test('a slow direct delivery survives a failed web backup without closing its channel', async context => {
  const home = await hub(context);
  const page = await pageFor(context, home);
  await page.route('**/api/action', async route => {
    await route.abort();
    await page.evaluate(() => {
      window.client.receiveRpc({ id: window.deliveryFrame.id, ok: true, result: { ok: true, delivery: { messageId: window.deliveryFrame.params.messageId, state: 'done', accepted: true } } }, 'direct');
    });
  });
  await page.evaluate(() => {
    window.directClosed = false;
    window.client.peers.set('laptop', {
      ready: true, fragments: new Map(),
      channel: { readyState: 'open', send(raw) { window.deliveryFrame = JSON.parse(raw); }, close() { window.directClosed = true; } },
      pc: { close() { window.directClosed = true; } },
    });
  });
  assert.equal((await page.evaluate(() => window.client.input('laptop', { id: 'chat', data: 'slow but delivered' }, 5000))).delivery.accepted, true);
  assert.equal(await page.evaluate(() => window.directClosed), false);
  await page.evaluate(() => window.client.close());
});
