import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:http';
import WebSocket, { WebSocketServer } from 'ws';
import { EventEmitter, once } from 'node:events';

const dir = mkdtempSync(join(tmpdir(), 'helm-link-reconnect-'));
process.env.HELM_DIR = dir;
const { createNetwork, hubHello, hubHelloAnswer, loadNetwork, saveNetwork } = await import('@helm/protocol/network');
const { Link, Daemon, eventLinks } = await import('../packages/connect/src/agent.js');
const { hubRpc } = await import('../packages/connect/src/hub-client.js');
const net = createNetwork({ name: 'test' });
test.after(() => rmSync(dir, { recursive: true, force: true }));

async function fixture(context, firstUpgrade, linkOptions = {}) {
  let upgrades = 0, lastUrl = '';
  const sockets = new Set();
  const webSockets = new WebSocketServer({ noServer: true });
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    const { nonce } = JSON.parse(text);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(hubHelloAnswer(loadNetwork(), nonce)));
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  server.on('upgrade', (request, socket, head) => {
    upgrades++;
    lastUrl = request.url;
    if (upgrades === 1 && firstUpgrade) return firstUpgrade(socket);
    webSockets.handleUpgrade(request, socket, head, connection => webSockets.emit('connection', connection));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  // The fake hub signs as this machine, so the address must be this machine's.
  const stored = loadNetwork();
  stored.machines[stored.self].endpoints = [url];
  saveNetwork(stored);
  let connected;
  const ready = new Promise(resolve => { connected = resolve; });
  // Another port than the hub's: this hub stands for one on another machine.
  const daemon = { net, port: 0, name: 'test', describe: async () => ({}), onLinkUp: connected, onFrame: async () => {} };
  const link = new Link(daemon, url, linkOptions);
  context.after(() => {
    link.stop();
    for (const socket of sockets) socket.destroy();
    webSockets.close(); server.close();
  });
  return { link, daemon, ready, url, webSockets, upgrades: () => upgrades, lastUrl: () => lastUrl };
}

test('a timed-out hub proof does not prevent the CLI from trying another known hub', async context => {
  const setup = await fixture(context, null);
  setup.webSockets.on('connection', socket => socket.on('message', raw => {
    const frame = JSON.parse(raw);
    if (frame.t === 'rpc') socket.send(JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: 'recovered' }));
  }));
  const post = hubHello.post;
  context.mock.method(hubHello, 'post', (url, ...rest) => {
    if (String(url).startsWith('http://127.0.0.1:1/')) {
      return Promise.reject(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
    }
    return post(url, ...rest);
  });
  const network = { ...net, port: 1, machines: {
    ...net.machines, hub: { id: 'hub', name: 'hub', endpoints: [setup.url] },
  } };
  assert.equal(await hubRpc(network, 'vm', 'env.info'), 'recovered');
});

test('a network change keeps a healthy hub socket and probes it at once', async context => {
  const setup = await fixture(context, null, { recoveryTimeout: 100 });
  setup.daemon.onFrame = async (_link, frame) => { if (frame.t === 'pong') setup.link.onPong(); };
  setup.webSockets.on('connection', socket => socket.on('message', raw => {
    if (JSON.parse(raw).t === 'ping') socket.send(JSON.stringify({ t: 'pong' }));
  }));
  setup.link.start();
  await setup.ready;
  setup.link.recover();
  // recover() clears the round-trip time; the next pong sets it and cancels the probe timer.
  while (setup.link.rtt == null) await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(setup.upgrades(), 1);
  assert.equal(setup.link.connected, true);
});

test('a stale hub path reconnects quickly after a network change and late closes cannot undo it', async context => {
  const setup = await fixture(context, null, { recoveryTimeout: 30 });
  let up = 0, down = 0;
  let recovered;
  const ready = new Promise(resolve => { recovered = resolve; });
  setup.daemon.onLinkUp = () => { if (++up === 2) recovered(); };
  setup.daemon.linkDown = () => down++;
  setup.link.start();
  while (!setup.link.connected) await new Promise(resolve => setTimeout(resolve, 5));
  setup.link.recover();
  setup.link.recover(); // repeated events do not continually postpone recovery
  await ready;
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(setup.upgrades(), 2);
  assert.equal(down, 1);
  assert.equal(setup.link.connected, true);
});

test('a route change cancels a stalled hub proof and stale answers never attach twice', async context => {
  const setup = await fixture(context, null);
  const post = hubHello.post;
  let calls = 0, release;
  context.mock.method(hubHello, 'post', (...args) => {
    if (++calls === 1) return new Promise(resolve => { release = () => resolve(post(...args)); });
    return post(...args);
  });
  setup.link.start();
  while (!release) await new Promise(resolve => setTimeout(resolve, 5));
  setup.link.recover();
  await setup.ready;
  release();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(setup.upgrades(), 1);
  assert.equal(setup.link.connected, true);
});

test('daemon retries rejected upgrades and transient describe failures', { timeout: 4000 }, async context => {
  const setup = await fixture(context, socket => socket.end('HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n'));
  let descriptions = 0;
  setup.daemon.describe = async () => { if (++descriptions === 1) throw new Error('starting'); return {}; };
  const started = Date.now();
  setup.link.start();
  await setup.ready;
  assert.equal(setup.link.connected, true);
  assert.equal(setup.upgrades(), 2);
  assert.ok(Date.now() - started < 2500);
});

test('a stalled daemon WebSocket handshake expires and reconnects', { timeout: 18000 }, async context => {
  const setup = await fixture(context, () => {});
  const started = Date.now();
  setup.link.start();
  await setup.ready;
  assert.equal(setup.upgrades(), 2);
  assert.equal(setup.link.connected, true);
  assert.ok(Date.now() - started < 17000);
});

test('stopping during description cannot start a new connection', async context => {
  const setup = await fixture(context, () => {});
  let release;
  setup.daemon.describe = () => new Promise(resolve => { release = resolve; });
  setup.link.start();
  setup.link.stop();
  release({});
  await new Promise(resolve => setTimeout(resolve, 300));
  assert.equal(setup.upgrades(), 0);
  assert.equal(setup.link.connected, false);
});


test('a hub reply that is still arriving survives heartbeat checks', async context => {
  const setup = await fixture(context, null);
  let heartbeat;
  const interval = globalThis.setInterval;
  context.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 20000) { heartbeat = fn; return { unref() {} }; }
    return interval(fn, ms, ...args);
  });
  let accept;
  const connection = new Promise(resolve => { accept = resolve; });
  setup.webSockets.once('connection', accept);
  setup.link.start(); await setup.ready;
  const socket = await connection;
  heartbeat();
  // A fragmented reply has no complete application message yet. A control
  // ping confirms that the receiver consumed all bytes preceding it.
  socket.send('{"t":"large",', { fin: false });
  const pong = new Promise(resolve => socket.once('pong', resolve));
  socket.ping(); await pong;
  heartbeat();
  assert.equal(setup.link.connected, true);
  let delivered;
  const frame = new Promise(resolve => { delivered = resolve; });
  setup.daemon.onFrame = async (_link, value) => delivered(value);
  socket.send('"value":"complete"}', { fin: true });
  assert.deepEqual(await frame, { t: 'large', value: 'complete' });
  heartbeat();
  const closed = new Promise(resolve => socket.once('close', resolve));
  heartbeat(); await closed;
  assert.equal(setup.link.connected, false, 'a link with no byte progress still closes');
});


test('heartbeat and route recovery keep a link while its upload drains', { timeout: 10000 }, async context => {
  const setup = await fixture(context, null, { recoveryTimeout: 4321 });
  let heartbeat, recover, client;
  const interval = globalThis.setInterval, timeout = globalThis.setTimeout, send = WebSocket.prototype.send;
  context.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 20000) { heartbeat = fn; return { unref() {} }; }
    return interval(fn, ms, ...args);
  });
  context.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 4321) { recover = fn; return { unref() {} }; }
    return timeout(fn, ms, ...args);
  });
  context.mock.method(WebSocket.prototype, 'send', function (...args) {
    if (!this._isServer) client = this;
    return send.apply(this, args);
  });
  let accept;
  const connected = new Promise(resolve => { accept = resolve; });
  setup.webSockets.once('connection', socket => { socket._socket.pause(); accept(socket); });
  setup.link.start(); await setup.ready;
  const socket = await connected;
  setup.link.send('large', { data: 'x'.repeat(16 * 1024 * 1024) });
  assert.ok(client.bufferedAmount > 0, 'the paused hub leaves queued upload bytes');
  heartbeat();
  setup.link.recover();
  const delivered = new Promise(resolve => socket.on('message', raw => {
    if (JSON.parse(raw).t === 'large') resolve();
  }));
  socket._socket.resume(); await delivered;
  heartbeat(); recover();
  assert.equal(setup.link.connected, true);
  assert.equal(setup.upgrades(), 1);
  const closed = new Promise(resolve => socket.once('close', resolve));
  heartbeat(); await closed;
  assert.equal(setup.link.connected, false, 'a stopped upload still permits recovery');
});

test('small writes alone cannot keep a silent hub connection alive', async context => {
  const setup = await fixture(context, null);
  let heartbeat;
  const interval = globalThis.setInterval;
  context.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 20000) { heartbeat = fn; return { unref() {} }; }
    return interval(fn, ms, ...args);
  });
  let accept;
  const connected = new Promise(resolve => { accept = resolve; });
  setup.webSockets.once('connection', accept);
  setup.link.start(); await setup.ready;
  const socket = await connected;
  const write = async () => {
    const received = new Promise(resolve => socket.on('message', function got(raw) {
      if (JSON.parse(raw).t !== 'event') return;
      socket.off('message', got); resolve();
    }));
    setup.link.send('event', { text: 'small update' }); await received;
  };
  await write(); heartbeat();
  await write();
  const closed = new Promise(resolve => socket.once('close', resolve));
  heartbeat(); await closed;
  assert.equal(setup.link.connected, false, 'local write completion is not proof from the hub');
});

test('a hub with nobody watching gets no live events after it says so, and a new socket starts watched', async context => {
  const setup = await fixture(context, null);
  setup.link.start();
  await setup.ready;
  assert.equal(new URL(setup.lastUrl(), setup.url).searchParams.get('watched'), '1', 'the machine asks to hear it');
  assert.equal(setup.link.watched, true, 'an older hub never says, so events keep going');
  const daemon = Object.create(Daemon.prototype);
  await daemon.onFrame(setup.link, { t: 'watched', on: false });
  assert.equal(setup.link.watched, false);
  const quiet = setup.link, other = { watched: true };
  assert.deepEqual(eventLinks([quiet, other], 'session.event'), [other]);
  assert.deepEqual(eventLinks([quiet, other], 'digest'), [quiet, other], 'every hub keeps digests');
  await daemon.onFrame(setup.link, { t: 'watched', on: true });
  assert.deepEqual(eventLinks([quiet, other], 'session.event'), [quiet, other]);

  await daemon.onFrame(setup.link, { t: 'watched', on: false });
  let reconnected;
  const again = new Promise(resolve => { reconnected = resolve; });
  setup.daemon.onLinkUp = reconnected;
  for (const client of setup.webSockets.clients) client.terminate();
  await again;
  assert.equal(setup.link.watched, true, 'the next socket waits for that hub to say again');
});

for (const newer of [true, false]) {
  test(`a machine link ${newer ? 'cuts and joins pieces with a hub that says lanes' : 'sends whole frames to an older hub'}`, async context => {
    const { chunkText } = await import('../packages/protocol/frame-chunks.js');
    const setup = await fixture(context, null);
    const heard = [], frames = [];
    const changed = new EventEmitter();
    setup.daemon.onFrame = async (_link, frame) => { frames.push(frame); changed.emit('change'); };
    setup.webSockets.on('connection', socket => {
      socket.send(JSON.stringify({ t: 'welcome', version: 1, ...(newer ? { lanes: 1 } : {}) }));
      socket.on('message', raw => { heard.push(JSON.parse(raw)); changed.emit('change'); });
      if (newer) {
        // The hub's own large frame, in pieces, with a small one between.
        const [first, ...rest] = chunkText(JSON.stringify({ t: 'rpc', id: 'r', method: 'session.events', params: { pad: 'p'.repeat(40_000) } }), 'g', undefined);
        socket.send(first);
        socket.send(JSON.stringify({ t: 'pong' }));
        for (const piece of rest) socket.send(piece);
      }
    });
    const until = async match => { while (!match()) await once(changed, 'change'); };
    setup.link.start(); await setup.ready;
    assert.match(setup.lastUrl(), /[?&]lanes=1(&|$)/, 'the machine asks for pieces');
    await until(() => frames.some(frame => frame.t === 'welcome'));
    setup.link.send('rpcResult', { id: 'list', ok: true, result: 'x'.repeat(50_000) });
    setup.link.send('event', { kind: 'session.update', payload: {} });
    await until(() => heard.some(frame => frame.t === 'event') && (newer ? heard.some(frame => frame.t === 'dc-chunk' && frame.i === frame.n - 1) : heard.some(frame => frame.t === 'rpcResult')));
    const pieces = heard.filter(frame => frame.t === 'dc-chunk');
    if (newer) {
      assert.equal(JSON.parse(pieces.map(piece => piece.data).join('')).result.length, 50_000);
      await until(() => frames.some(frame => frame.t === 'rpc'));
      assert.equal(frames.find(frame => frame.t === 'rpc').params.pad.length, 40_000, 'the hub\'s pieces arrive as one frame');
      assert.ok(frames.findIndex(frame => frame.t === 'pong') < frames.findIndex(frame => frame.t === 'rpc'));
      assert.ok(frames.every(frame => frame.t !== 'dc-chunk'));
    } else {
      assert.equal(pieces.length, 0, 'an older hub never sees a piece');
      assert.equal(heard.find(frame => frame.t === 'rpcResult').result.length, 50_000);
    }
  });
}

test('a tunnel stream keeps room and goes first while a large chat list waits on the same link', async context => {
  const { TunnelFrames } = await import('../packages/protocol/tunnel-frame.js');
  const { FramePieces } = await import('../packages/protocol/frame-lanes.js');
  const { randomBytes } = await import('node:crypto');
  const setup = await fixture(context, null);
  const order = [];
  const changed = new EventEmitter();
  let welcomed;
  const told = new Promise(resolve => { welcomed = resolve; });
  setup.daemon.onFrame = async (_link, frame) => { if (frame.t === 'welcome') welcomed(); };
  let hub;
  setup.webSockets.on('connection', socket => {
    hub = socket;
    socket.send(JSON.stringify({ t: 'welcome', version: 1, lanes: 1, binaryTunnel: 1 }));
    const parts = new TunnelFrames(), pieces = new FramePieces();
    socket.on('message', (raw, isBinary) => {
      const frame = parts.decode(raw);
      if (frame === undefined) return;
      const whole = pieces.take(frame);
      if (whole === null) return;
      const done = whole === undefined ? frame : JSON.parse(whole);
      if (done.t === 'ping') return;
      order.push({ t: done.t, binary: isBinary, data: done.data });
      changed.emit('change');
    });
  });
  setup.link.start(); await setup.ready; await told;
  // A slow hub link: the kernel takes what it can, the rest waits here.
  hub._socket.pause();
  setup.link.send('rpcResult', { id: 'list', ok: true, result: 'x'.repeat(16 * 1024 * 1024) });
  assert.equal(setup.link.tunnelWritable, false, 'the whole link is full of the list');
  assert.equal(setup.link.tunnelRoom('s'), true, 'the stream still has room');
  const video = randomBytes(64 * 1024);
  setup.link.send('tunnel.data', { sid: 's', data: video });
  hub._socket.resume();
  while (order.length < 2) await once(changed, 'change');
  assert.deepEqual(order.map(f => f.t), ['tunnel.data', 'rpcResult'], 'the stream does not wait for the list');
  assert.ok(order[0].binary && Buffer.isBuffer(order[0].data) && order[0].data.equals(video), 'stream bytes go binary');
});
