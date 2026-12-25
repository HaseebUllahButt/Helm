import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

const root = mkdtempSync(join(tmpdir(), 'helm-relay-share-'));
Object.assign(process.env, { HELM_DIR: root, HELM_SHARE_DOMAIN: 'links.test' });
const { createShareRoute } = await import('../apps/relay/src/share.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

function captureMaps(t, create) {
  const maps = [], Base = Map;
  const mock = t.mock.method(globalThis, 'Map', class extends Base {
    constructor(...args) { super(...args); maps.push(this); }
  });
  try { return { value: create(), maps }; } finally { mock.mock.restore(); }
}

function request(ip, post = true) {
  const req = new PassThrough();
  Object.assign(req, { headers: { host: 'test.links.test' }, socket: { remoteAddress: ip },
    method: post ? 'POST' : 'GET', url: post ? '/.helm-share/unlock' : '/' });
  req.end('password=wrong');
  return req;
}
function response() {
  return { status: null, writeHead(status) { this.status = status; }, end() {} };
}

test('share requests remove expired password records and preserve active retry counts', async t => {
  let now = 100_000;
  t.mock.method(Date, 'now', () => now);
  const { value: share, maps } = captureMaps(t, () => createShareRoute({
    online: new Map([['machine', {}]]),
    callEnv: async () => ({ shares: [{ name: 'test', port: 3000, lock: {} }] }),
  }));
  const first = response();
  await share.route(request('old-visitor'), first);
  assert.equal(first.status, 401);
  const attempts = maps.find(map => map.has('old-visitor|test'));
  assert.ok(attempts);
  now += 5 * 60_000;
  for (let i = 0; i < 8; i++) await share.route(request('current-visitor'), response());
  now += 5 * 60_000;
  await share.route(request('reader', false), response());
  assert.equal(attempts.has('old-visitor|test'), false);
  assert.equal(attempts.get('current-visitor|test').n, 8);
  const refused = response();
  await share.route(request('current-visitor'), refused);
  assert.equal(refused.status, 429);
});

const http = await import('node:http');
const { connect } = await import('node:net');
const { once } = await import('node:events');
const { default: WebSocket, WebSocketServer } = await import('ws');

async function liveShare(t, { expiresAt, answer = shares => ({ shares }), checkMs } = {}) {
  const app = http.createServer();
  const appWs = new WebSocketServer({ server: app });
  appWs.on('connection', ws => ws.on('message', data => ws.send(data)));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  let shares = [{ name: 'test', port: app.address().port, createdAt: Date.now(), ...(expiresAt ? { expiresAt } : {}) }];
  const route = createShareRoute({ online: new Map([['machine', {}]]),
    callEnv: async (_env, _method, _params, options) => answer(shares, options), checkMs,
    openTcp: () => new Promise((resolve, reject) => {
      const stream = connect(app.address().port, '127.0.0.1', () => resolve(stream));
      stream.once('error', reject);
    }),
  });
  const hub = http.createServer();
  hub.on('upgrade', (req, socket, head) => route.upgrade(req, socket, head).catch(() => socket.destroy()));
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  const client = new WebSocket(`ws://127.0.0.1:${hub.address().port}/live`, { headers: { host: 'test.links.test' } });
  t.after(async () => {
    client.terminate();
    for (const ws of appWs.clients) ws.terminate();
    appWs.close(); app.closeAllConnections(); hub.closeAllConnections();
    await Promise.all([new Promise(resolve => app.close(resolve)), new Promise(resolve => hub.close(resolve))]);
  });
  await once(client, 'open');
  const echo = once(client, 'message'); client.send('before');
  assert.equal(String((await echo)[0]), 'before');
  return { client, stop: () => { shares = []; }, breakSource: () => { shares = [null]; },
    failRefresh: () => { shares = [{ get expiresAt() { throw new Error('bad source'); } }]; } };
}

test('an open Spin websocket closes after Stop', { timeout: 8000 }, async t => {
  const { client, stop } = await liveShare(t, { checkMs: 200 });
  const closed = once(client, 'close');
  stop();
  await closed;
});

test('a late answer keeps an open Spin; 30 seconds of silence closes it', { timeout: 8000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let silent = false, reply;
  const { client } = await liveShare(t, { answer: (shares, { timeout }) => !silent ? { shares }
    : new Promise((resolve, reject) => {
      reply = () => resolve({ shares });
      setTimeout(() => reject(new Error('daemon did not respond')), timeout);
    }) });
  const works = async () => { const echo = once(client, 'message'); client.send('still here'); await echo; };
  silent = true;
  t.mock.timers.tick(5000);
  t.mock.timers.tick(20_000);
  await works();
  reply(); await works();
  const closed = once(client, 'close');
  t.mock.timers.tick(5000);
  await works();
  t.mock.timers.tick(30_000);
  await closed;
});

test('an open Spin websocket closes at expiry', { timeout: 3000 }, async t => {
  const { client } = await liveShare(t, { expiresAt: Date.now() + 300 });
  await once(client, 'close');
});

test('a failed Spin access refresh closes the websocket', { timeout: 8000 }, async t => {
  const { client, breakSource } = await liveShare(t, { checkMs: 200 });
  const closed = once(client, 'close');
  breakSource();
  await closed;
});

test('an unexpected Spin refresh error closes the websocket', { timeout: 8000 }, async t => {
  const { client, failRefresh } = await liveShare(t, { checkMs: 200 });
  const closed = once(client, 'close');
  failRefresh();
  await closed;
});

test('an app that resets a websocket during the second access check does not stop the hub', { timeout: 8000 }, async t => {
  let stream;
  const route = createShareRoute({ online: new Map([['machine', {}]]),
    callEnv: async () => {
      if (stream) { stream.destroy(new Error('tunnel closed: read ECONNRESET')); await new Promise(setImmediate); }
      return { shares: [{ name: 'test', port: 1, createdAt: 1 }] };
    },
    openTcp: async () => {
      // Past the access cache, so the link is read again.
      const later = Date.now() + 6000;
      t.mock.method(Date, 'now', () => later);
      return (stream = new PassThrough());
    } });
  const hub = http.createServer();
  hub.on('upgrade', (req, socket, head) => route.upgrade(req, socket, head));
  await new Promise(resolve => hub.listen(0, '127.0.0.1', resolve));
  t.after(() => hub.close());
  const client = new WebSocket(`ws://127.0.0.1:${hub.address().port}/live`, { headers: { host: 'test.links.test' } });
  const [error] = await once(client, 'error');
  assert.match(error.message, /502/);
  assert.ok(stream.destroyed);
});

test('an open answer on a link ends with the access to it', { timeout: 15000 }, async t => {
  const N = await import('@helm/protocol/network');
  const S = await import('@helm/protocol/share');
  N.createNetwork({ name: 'home' });
  const { id } = N.issueDevice(N.loadNetwork(), 'phone');
  const app = http.createServer((req, res) => {
    // /quiet is a long poll: it has no answer yet when its access ends.
    if (req.url === '/live') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: x\n\n'); }
  });
  app.listen(0, '127.0.0.1'); await once(app, 'listening');
  const { port } = app.address();
  let shares = ['kept', 'stopped', 'ending', 'members'].map(name => ({ name, port, createdAt: 1 }));
  shares[2].expiresAt = Date.now() + 1000;
  shares[3].private = true;
  const route = createShareRoute({ online: new Map([['machine', {}]]), callEnv: async () => ({ shares }), checkMs: 200,
    openTcp: () => new Promise((resolve, reject) => {
      const stream = connect(port, '127.0.0.1', () => resolve(stream)); stream.once('error', reject);
    }) });
  const hub = http.createServer((req, res) => { void route.route(req, res).catch(error => res.destroy(error)); });
  hub.listen(0, '127.0.0.1'); await once(hub, 'listening');
  t.after(() => { for (const server of [app, hub]) { server.closeAllConnections(); server.close(); } });
  const cookie = '__Host-helm-member=' + S.memberCookie(N.loadNetwork(),
    { name: 'members', host: 'links.test', sub: id, expiresAt: Date.now() + 60_000 });
  const visit = (name, path = '/live') => http.get({ host: '127.0.0.1', port: hub.address().port, path, agent: false,
    headers: { host: `${name}.links.test`, cookie } });
  const open = async name => {
    const [res] = await once(visit(name), 'response');
    assert.equal(res.statusCode, 200, name);
    res.on('error', () => {}); res.resume();
    return { res, closed: new Promise(resolve => res.once('close', resolve)) };
  };
  const quiet = visit('ending', '/quiet');
  const cut = once(quiet, 'error').catch(() => {});
  const [kept, ...ended] = await Promise.all(['kept', 'stopped', 'ending', 'members'].map(open));
  shares = shares.filter(share => share.name !== 'stopped');
  N.revoke(N.loadNetwork(), id);
  await Promise.all([cut, ...ended.map(stream => stream.closed)]);
  assert.equal(kept.res.destroyed, false, 'a link that did not change keeps its stream');
});

async function proxy(t, openTcp, port) {
  const { value: share, maps } = captureMaps(t, () => createShareRoute({
    online: new Map([['machine', {}]]), openTcp,
    callEnv: async () => ({ shares: [{ name: 'test', port }] }),
  }));
  const server = http.createServer((req, res) => { void share.route(req, res).catch(error => res.destroy(error)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { maps, get: () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: server.address().port, headers: { host: 'test.links.test' } }, res => {
      res.resume(); res.once('end', () => resolve(res.statusCode));
    }).on('error', reject);
  }) };
}

test('share pools leave the cache after their last tunnel closes', async t => {
  const app = http.createServer((_req, res) => res.end('hello'));
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); app.close(); });
  let stream, opened = 0;
  const f = await proxy(t, () => new Promise((resolve, reject) => {
    opened++;
    stream = connect(app.address().port, '127.0.0.1', () => resolve(stream));
    stream.once('error', reject);
  }), app.address().port);
  assert.equal(await f.get(), 200);
  const pools = f.maps.find(map => map.has(`machine:${app.address().port}`));
  assert.ok(pools);
  assert.equal(await f.get(), 200);
  assert.equal(opened, 1, 'a live idle tunnel remains reusable');
  const closed = once(stream, 'close');
  stream.destroy();
  await closed;
  assert.equal(pools.size, 0);
  assert.equal(await f.get(), 200);
  assert.equal(opened, 2);
  const lastClose = once(stream, 'close'); stream.destroy(); await lastClose;
});

test('a failed tunnel open does not leave an empty share pool behind', async t => {
  const f = await proxy(t, async () => { throw new Error('offline'); }, 3000);
  assert.equal(await f.get(), 502);
  assert.equal(f.maps.some(map => map.has('machine:3000')), false);
});
