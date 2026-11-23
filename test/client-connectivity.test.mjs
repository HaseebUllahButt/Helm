import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';
import { build } from 'esbuild';

const source = readFileSync(new URL('../apps/web/src/client.ts', import.meta.url), 'utf8');
const bundle = await build({ stdin: { contents: source, resolveDir: new URL('../apps/web/src/', import.meta.url).pathname,
  loader: 'ts' }, bundle: true, write: false, format: 'cjs', target: 'node22' });
const code = bundle.outputFiles[0].text;

function harness({ endpoints = ['https://good'], delays = {}, statuses = {}, reaches = {}, machineIds = {}, socket = 'open', socketDelay = 1, pong = true, location, streams = false } = {}) {
  let now = 0, serial = 0, parses = 0;
  const timers = new Map(), sockets = [], peers = [], events = [], requests = [], windows = new Map(), documents = new Map(), connection = new Map();
  const timer = (fn, delay = 0, interval = 0) => {
    const id = ++serial; timers.set(id, { fn, at: now + delay, interval }); return id;
  };
  const flush = async () => { for (let i = 0; i < 30; i++) await Promise.resolve(); };
  const advance = async (ms) => {
    const until = now + ms;
    await flush();
    for (;;) {
      const next = [...timers].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, task] = next; now = Math.max(now, task.at);
      if (task.interval) task.at = now + task.interval; else timers.delete(id);
      task.fn(); await flush();
    }
    now = until; await flush();
  };
  class Socket {
    static OPEN = 1; static CLOSED = 3;
    constructor(url) {
      this.url = url; this.readyState = 0; this.frames = []; sockets.push(this);
      const behavior = typeof socket === 'function' ? socket(url) : socket;
      if (behavior === 'open') timer(() => { if (this.readyState === 3) return; this.readyState = 1; this.onopen?.(); }, typeof socketDelay === 'function' ? socketDelay(url) : socketDelay);
      if (behavior === 'error') timer(() => this.onerror?.(), 1);
    }
    send(raw) {
      if (this.readyState !== 1) throw Error('closed');
      const msg = JSON.parse(raw); this.frames.push(msg);
      if (msg.t === 'ping' && pong) timer(() => this.onmessage?.({ data: '{"t":"pong"}' }), pong === true ? 1 : pong);
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1006, reason: '' }); }
    message(msg) { this.onmessage?.({ data: JSON.stringify(msg) }); }
  }
  class Peer {
    constructor() { peers.push(this); this.connectionState = 'new'; }
    createDataChannel() {
      return this.channel = { readyState: 'connecting', frames: [], send(raw) { this.frames.push(JSON.parse(raw)); }, close() { this.readyState = 'closed'; this.onclose?.(); } };
    }
    async createOffer() { return { type: 'offer', sdp: 'test' }; }
    async setLocalDescription(offer) { this.localDescription = offer; }
    async setRemoteDescription(answer) { this.remoteDescription = answer; }
    async addIceCandidate(candidate) {
      if (!this.remoteDescription) throw new Error('remote description is not ready');
      (this.candidates ??= []).push(candidate);
    }
    close() { this.connectionState = 'closed'; this.onconnectionstatechange?.(); }
    open() { this.channel.readyState = 'open'; this.channel.onopen?.(); }
    message(msg) { this.channel.onmessage?.({ data: JSON.stringify(msg) }); }
  }
  const document = {
    hidden: false, visibilityState: 'visible',
    addEventListener: (kind, fn) => documents.set(kind, fn),
    removeEventListener: (kind) => documents.delete(kind),
  };
  const storage = new Map();
  const context = {
    crypto: webcrypto, URL,
    localStorage: { get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
    module: { exports: {} }, exports: {},
    JSON: { stringify: JSON.stringify, parse: (...args) => { parses++; return JSON.parse(...args); } },
    performance: { now: () => now }, Date: class extends Date { static now() { return now; } },
    setTimeout: timer, clearTimeout: id => timers.delete(id),
    setInterval: (fn, ms) => timer(fn, ms, ms), clearInterval: id => timers.delete(id),
    AbortController, AbortSignal, WebSocket: Socket, RTCPeerConnection: Peer,
    ...(location ? { location } : {}),
    ...(streams ? { DecompressionStream, TextDecoderStream } : {}),
    document,
    navigator: { userAgent: 'test', connection: { addEventListener: (kind, fn) => connection.set(kind, fn), removeEventListener: kind => connection.delete(kind) } },
    window: { matchMedia: () => ({ matches: false }), addEventListener: (kind, fn) => windows.set(kind, fn), removeEventListener: kind => windows.delete(kind) },
    fetch: (url, init) => new Promise((resolve, reject) => {
      requests.push({ url, init });
      const base = new URL(url).origin, delay = delays[url] ?? delays[base] ?? 0;
      const finish = () => {
        const status = statuses[base] ?? 200;
        resolve({ status, ok: status === 200, json: async () => url.endsWith('/api/read')
          ? { result: { fresh: true } } : { machines: (machineIds[base] ?? Array.from({ length: reaches[base] ?? 1 }, (_, index) => `machine-${index}`)).map(id => ({ id, online: true })), endpoints: [] } });
      };
      if (delay !== Infinity) timer(finish, delay);
      init?.signal?.addEventListener('abort', () => reject(Error('aborted')), { once: true });
    }),
  };
  vm.runInNewContext(code, context, { filename: 'client.ts' });
  // Route tests use a transport stand-in. hub-auth tests use real signatures.
  const auth = { headers: async () => ({}), protocols: async () => ['helm', 'test-token'],
    offer: async (_target, payload) => ({ ...payload, credential: 'test-token' }),
    allowed: () => true, acceptTrust() {} };
  const client = new context.module.exports.Client(endpoints, 'test-token', undefined, auth);
  client.on((env, kind, payload) => events.push({ env, kind, payload }));
  const start = () => client.connect().catch(error => error.message);
  return { client, exports: context.module.exports, sockets, peers, events, requests, timers, document, advance, start, parses: () => parses,
    suspend: ms => { now += ms; },
    window: kind => windows.get(kind)?.(), network: () => connection.get('change')?.(), visible: () => documents.get('visibilitychange')?.() };
}

test('a browser connection change retries a failed direct link without discarding a healthy link', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('failed'); await h.client.openDirect('healthy');
  h.peers[1].open();
  h.peers[0].connectionState = 'failed'; h.peers[0].onconnectionstatechange();
  assert.equal(h.client.directStatus('failed').state, 'trying again');
  assert.match(h.client.directStatus('failed').reason, /backup/);
  h.network(); await h.advance(10);
  assert.equal(h.peers.length, 3);
  assert.equal(h.client.directTo('healthy'), true);
  h.client.close(); h.network(); await h.advance(100);
  assert.equal(h.peers.length, 3, 'close removes the connection listener');
});

test('a direct link survives brief packet loss and falls back after sustained loss', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('vm'); const peer = h.peers[0]; peer.open();
  peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
  await h.advance(4000);
  peer.connectionState = 'connected'; peer.onconnectionstatechange();
  await h.advance(2000);
  assert.equal(h.client.directTo('vm'), true);
  peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
  await h.advance(5000);
  assert.equal(h.client.directTo('vm'), false);
  assert.match(h.client.directStatus('vm').reason, /stopped answering/);
  h.client.close();
});

test('frequent browser quality changes cannot postpone a dead connection check forever', async () => {
  const h = harness({ pong: false }); h.start(); await h.advance(200);
  const first = h.sockets[0];
  for (let i = 0; i < 17; i++) { h.network(); await h.advance(1000); }
  assert.equal(first.readyState, 3);
  h.client.close();
});

test('an ordinary browser direct event is parsed once', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('vm');
  const before = h.parses();
  h.peers[0].message({ t: 'event', kind: 'session.events', payload: { events: [] } });
  assert.equal(h.events.at(-1).kind, 'session.events');
  assert.equal(h.parses() - before, 1);
  h.client.close();
});

test('watching a restored chat starts a direct link without opening its machine screen', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const watched = h.client.rpc('vm', 'session.watch', { id: 'saved-chat' });
  await h.advance(1);
  assert.equal(h.peers.length, 1);
  assert.ok(h.sockets[0].frames.some(frame => frame.t === 'signal' && frame.env === 'vm'));
  const frame = h.sockets[0].frames.find(frame => frame.method === 'session.watch');
  h.sockets[0].message({ t: 'rpcResult', id: frame.id, ok: true, result: { last: 0 } });
  assert.deepEqual(await watched, { last: 0 });
  h.client.close();
});

test('direct fragments are bounded even when the oldest group ID is empty', () => {
  const h = harness(), peer = { fragments: new Map() };
  for (let n = 0; n < 20; n++) {
    h.client.accumulate(peer, JSON.stringify({ t: 'dc-chunk', gid: n ? String(n) : '', n: 2, i: 0, data: 'x' }));
  }
  assert.equal(peer.fragments.size, 8);
  h.client.close();
});

test('invalid direct fragments do not poison a valid reply', () => {
  const h = harness(), peer = { fragments: new Map() };
  const chunk = frame => h.client.accumulate(peer, JSON.stringify({ t: 'dc-chunk', gid: 'reply', n: 2, i: 0, data: '{"text":"hello', ...frame }));
  for (const frame of [{ data: 'x'.repeat(16001) }, { data: {} }, { gid: 'x'.repeat(101) }, { i: -1 }]) {
    assert.equal(chunk(frame), null);
    assert.equal(peer.fragments.size, 0);
  }
  assert.equal(chunk({}), null);
  assert.equal(chunk({ n: 3, i: 2, data: 'bad' }), null);
  assert.equal(chunk({ data: 'duplicate' }), null);
  assert.equal(chunk({ i: 1, data: ' world"}' }).text, 'hello world');
  assert.equal(peer.fragments.size, 0);
  h.client.close();
});

test('non-object frames are ignored on both browser transports', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('vm');
  for (const frame of [null, false, 42, 'text', []]) {
    assert.doesNotThrow(() => h.sockets[0].message(frame));
    assert.doesNotThrow(() => h.peers[0].message(frame));
  }
  h.client.close();
});

test('a fast hub opens promptly even when another remembered endpoint is unreachable', async () => {
  const h = harness({ endpoints: ['https://good', 'https://asleep'], delays: { 'https://asleep': Infinity } });
  const connection = h.start(); await h.advance(200); await connection;
  assert.equal(h.client.connected, true); assert.equal(h.sockets.length, 1);
  h.client.close();
});

test('a slow healthy read is not duplicated at the old fixed hedge deadline', async () => {
  const h = harness(); h.start(); await h.advance(200);
  h.client.rttSamples.set('vm', [2400]);
  const result = h.client.rpc('vm', 'session.events', { id: 'thread' }, 20000);
  const frame = h.sockets[0].frames.at(-1);
  await h.advance(3000);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  assert.equal(h.sockets[0].frames.filter(f => f.id === frame.id).length, 1);
  h.sockets[0].message({ t: 'rpcResult', id: frame.id, ok: true, result: { last: 5 } });
  assert.equal((await result).last, 5); h.client.close();
});

test('read recovery learns slow payload delivery even when ping latency is low', async () => {
  const h = harness(); h.start(); await h.advance(200); h.client.rttSamples.set('vm', [30]);
  const first = h.client.rpc('vm', 'session.events', { id: 'thread' }, 20000);
  const frame = h.sockets[0].frames.at(-1);
  // A successful history delivery establishes its cost without another probe.
  await h.advance(1400); h.sockets[0].message({ t: 'rpcResult', id: frame.id, ok: true, result: { last: 1 } }); await first;
  const second = h.client.rpc('vm', 'session.events', { id: 'thread' }, 20000), secondFrame = h.sockets[0].frames.at(-1);
  await h.advance(1800);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  h.sockets[0].message({ t: 'rpcResult', id: secondFrame.id, ok: true, result: { last: 2 } });
  assert.equal((await second).last, 2); h.client.close();
});

test('a slow route still falls back within its bounded latency budget without replaying writes', async () => {
  const h = harness(); h.start(); await h.advance(200);
  h.client.rttSamples.set('vm', [2400]);
  const read = h.client.rpc('vm', 'session.list', {}, 20000);
  await h.advance(5060); assert.equal((await read).fresh, true);
  const write = h.client.rpc('vm', 'session.input', { id: 'thread', data: 'once' }, 20000);
  const rejected = assert.rejects(write, /client closed|disconnected/);
  await h.advance(10000);
  assert.equal(h.sockets[0].frames.filter(f => f.method === 'session.input').length, 1);
  h.client.close(); await rejected;
});

test('slow latency probes stay single-flight instead of building a queue', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const off = h.client.watchLatency('vm');
  await h.advance(9000);
  assert.equal(h.sockets[0].frames.filter(f => f.method === 'ping').length, 1);
  const ping = h.sockets[0].frames.find(f => f.method === 'ping');
  h.sockets[0].message({ t: 'rpcResult', id: ping.id, ok: true, result: {} });
  await h.advance(3000);
  assert.equal(h.sockets[0].frames.filter(f => f.method === 'ping').length, 2);
  off(); h.client.close();
});

test('direct signalling buffers early candidates and ignores superseded negotiations', async () => {
  const setup = harness();
  setup.start(); await setup.advance(200);
  await setup.client.openDirect('vm');
  const first = setup.sockets[0].frames.find(frame => frame.payload?.type === 'offer').payload;
  const candidate = { candidate: 'early', sdpMid: '0' };
  setup.sockets[0].message({ t: 'signal', env: 'vm', payload: { type: 'candidate', candidate, negotiation: first.negotiation } });
  await setup.advance(1);
  assert.equal(setup.peers[0].candidates, undefined);
  setup.sockets[0].message({ t: 'signal', env: 'vm', payload: { type: 'answer', sdp: 'answer', negotiation: first.negotiation } });
  await setup.advance(1);
  assert.equal(setup.peers[0].candidates[0].candidate, 'early');
  setup.client.dropDirect('vm');
  await setup.client.openDirect('vm');
  const replacement = setup.peers.at(-1);
  setup.sockets[0].message({ t: 'signal', env: 'vm', payload: { type: 'answer', sdp: 'stale', negotiation: first.negotiation } });
  setup.sockets[0].message({ t: 'signal', env: 'vm', payload: { type: 'candidate', candidate, negotiation: first.negotiation } });
  await setup.advance(1);
  assert.equal(replacement.remoteDescription, undefined);
  assert.equal(replacement.candidates, undefined);
  const current = setup.sockets[0].frames.filter(frame => frame.payload?.type === 'offer').at(-1).payload;
  setup.sockets[0].message({ t: 'signal', env: 'vm', payload: { type: 'answer', sdp: 'current', negotiation: current.negotiation } });
  await setup.advance(1);
  assert.equal(replacement.remoteDescription.sdp, 'current');
  setup.client.close();
});

test('an offline response from one hub immediately recovers safe reads without replaying writes', async () => {
  const setup = harness();
  setup.start(); await setup.advance(200);
  const read = setup.client.rpc('vm', 'session.list');
  const readFrame = setup.sockets[0].frames.at(-1);
  setup.sockets[0].message({ t: 'rpcResult', id: readFrame.id, ok: false, error: { code: 'offline', message: 'offline' } });
  await setup.advance(1);
  assert.equal((await read).fresh, true);
  assert.equal(setup.requests.filter(request => request.url.endsWith('/api/read')).length, 1);
  const write = setup.client.rpc('vm', 'session.input', { id: 'chat', data: 'hello' });
  const rejected = assert.rejects(write, /offline/);
  const writeFrame = setup.sockets[0].frames.at(-1);
  setup.sockets[0].message({ t: 'rpcResult', id: writeFrame.id, ok: false, error: { code: 'offline', message: 'offline' } });
  await rejected;
  await setup.advance(2000);
  assert.equal(setup.requests.filter(request => request.url.endsWith('/api/read')).length, 1);
  setup.client.close();
});

test('a broader hub takes over as soon as it answers, without waiting for a sleeping address', async () => {
  const h = harness({ endpoints: ['https://local', 'https://home', 'https://asleep'],
    delays: { 'https://home': 1000, 'https://asleep': Infinity }, reaches: { 'https://local': 1, 'https://home': 4 } });
  h.start(); await h.advance(200);
  assert.equal(h.client.relay, 'https://local');
  await h.advance(900);
  assert.equal(h.client.connected, true);
  assert.equal(h.client.relay, 'https://home');
  assert.equal(h.sockets.length, 2);
  h.client.close();
});

test('warm reconnect races the known WebSocket without waiting for slow HTTP discovery', async () => {
  const delays = {};
  const setup = harness({ delays });
  setup.start(); await setup.advance(10);
  delays['https://good'] = 12000;
  setup.sockets[0].close();
  await setup.advance(510);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.sockets.length, 2);
  await setup.advance(12500);
  assert.equal(setup.sockets.length, 2);
  setup.client.close();
});

test('the page origin opens immediately even when its HTTP discovery is stalled', async () => {
  const setup = harness({ endpoints: ['https://home'], delays: { 'https://home': Infinity },
    location: { origin: 'https://home', protocol: 'https:' } });
  const connection = setup.start();
  await setup.advance(10); await connection;
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://home');
  setup.client.close();
});

test('HTTP discovery failure cannot cancel a working origin WebSocket', async () => {
  const setup = harness({ endpoints: ['https://home'], statuses: { 'https://home': 503 },
    location: { origin: 'https://home', protocol: 'https:' } });
  const connection = setup.start();
  await setup.advance(10); await connection;
  assert.equal(setup.client.connected, true);
  assert.equal(setup.sockets.length, 1);
  setup.client.close();
});

test('signout cancels an in-flight warm handshake and cannot resurrect its socket', async () => {
  let delay = 1;
  const setup = harness({ socketDelay: () => delay });
  setup.start(); await setup.advance(10);
  delay = 5000;
  setup.sockets[0].close();
  await setup.advance(600);
  setup.client.close();
  await setup.advance(25000);
  assert.equal(setup.client.connected, false);
  assert.ok(setup.sockets.every(socket => socket.readyState === 3));
});

test('a cached hub whose upgrade stalls cannot block another discovered hub', async () => {
  const delays = { 'https://other': Infinity };
  let stalled = false;
  const setup = harness({ endpoints: ['https://good', 'https://other'], delays,
    socket: url => stalled && url.startsWith('wss://good') ? 'hang' : 'open' });
  setup.start(); await setup.advance(200);
  stalled = true;
  delays['https://other'] = 1000;
  setup.window('offline'); setup.window('online');
  await setup.advance(1100);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://other');
  assert.equal(setup.sockets[1].readyState, 3);
  setup.client.close();
});

test('hub migration keeps the old route working and drains writes without replay', async () => {
  const setup = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 },
    socketDelay: url => url.startsWith('wss://home') ? 5000 : 1 });
  setup.start(); await setup.advance(10);
  const original = setup.sockets[0];
  const connectionEvents = setup.events.filter(event => event.kind === 'connection').length;
  setup.client.learn(['https://local', 'https://home']);
  await setup.advance(100);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://local');
  const request = setup.client.rpc('vm', 'session.input', { data: 'once' });
  const frame = original.frames.at(-1);
  await setup.advance(5000);
  assert.equal(setup.client.relay, 'https://home');
  assert.equal(original.readyState, 1);
  original.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted' });
  assert.equal(await request, 'accepted');
  assert.equal(original.readyState, 3);
  assert.equal(setup.sockets.flatMap(socket => socket.frames).filter(frame => frame.t === 'rpc').length, 1);
  assert.equal(setup.events.filter(event => event.kind === 'connection').slice(connectionEvents).some(event => !event.payload.online), false);
  setup.client.close();
});

test('losing the new hub preserves a write still waiting on the old hub', async () => {
  const h = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 } });
  h.start(); await h.advance(10);
  const original = h.sockets[0];
  let settled = false;
  const request = h.client.rpc('vm', 'session.input', { data: 'once' });
  request.then(() => { settled = true; }, () => { settled = true; });
  const frame = original.frames.at(-1);
  h.client.learn(['https://local', 'https://home']);
  await h.advance(20);
  assert.equal(h.client.relay, 'https://home');
  h.sockets[1].close();
  await h.advance(1);
  assert.equal(settled, false, 'the old hub can still answer this write');
  original.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted' });
  assert.equal(await request, 'accepted');
  assert.equal(original.readyState, 3);
  assert.equal(h.sockets.flatMap(socket => socket.frames).filter(frame => frame.method === 'session.input').length, 1);
  h.client.close();
});

test('losing a draining hub fails only its own writes and never replays them', async () => {
  const h = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 } });
  h.start(); await h.advance(10);
  const original = h.sockets[0];
  let failure;
  const lost = h.client.rpc('vm', 'session.input', { data: 'old' }).catch(error => { failure = error; });
  h.client.learn(['https://local', 'https://home']);
  await h.advance(20);
  const replacement = h.sockets[1];
  const current = h.client.rpc('vm', 'session.input', { data: 'new' });
  const frame = replacement.frames.at(-1);
  original.close();
  await h.advance(1);
  assert.match(failure?.message ?? '', /disconnected/);
  await lost;
  assert.equal(h.client.connected, true);
  replacement.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted' });
  assert.equal(await current, 'accepted');
  assert.equal(h.sockets.flatMap(socket => socket.frames).filter(frame => frame.method === 'session.input').length, 2);
  h.client.close();
});

test('a drained hub closes when its own write ends while another hub still has work', async () => {
  const h = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 } });
  h.start(); await h.advance(10);
  const original = h.sockets[0];
  const old = h.client.rpc('vm', 'session.input', { data: 'old' });
  const oldFrame = original.frames.at(-1);
  h.client.learn(['https://local', 'https://home']);
  await h.advance(20);
  const replacement = h.sockets[1];
  const current = h.client.rpc('vm', 'session.input', { data: 'new' });
  const frame = replacement.frames.at(-1);
  original.message({ t: 'rpcResult', id: oldFrame.id, ok: true, result: 'old accepted' });
  assert.equal(await old, 'old accepted');
  assert.equal(original.readyState, 3, 'other hubs must not hold this socket open');
  replacement.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'new accepted' });
  assert.equal(await current, 'new accepted');
  h.client.close();
});

test('failed migration preserves the working hub and closing cancels a pending replacement', async () => {
  for (const behavior of ['error', 'hang']) {
    const setup = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 },
      socket: url => url.startsWith('wss://home') ? behavior : 'open' });
    setup.start(); await setup.advance(10);
    setup.client.learn(['https://local', 'https://home']);
    await setup.advance(100);
    assert.equal(setup.client.connected, true);
    assert.equal(setup.client.relay, 'https://local');
    setup.client.close();
    await setup.advance(25000);
    assert.ok(setup.sockets.every(socket => socket.readyState === 3));
    assert.equal(setup.sockets.length, 2);
  }
});

test('losing the old hub during migration does not supersede the pending replacement', async () => {
  const setup = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 },
    socketDelay: url => url.startsWith('wss://home') ? 2000 : 1 });
  setup.start(); await setup.advance(10);
  setup.client.learn(['https://local', 'https://home']);
  await setup.advance(100);
  setup.sockets[0].close();
  await setup.advance(2100);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://home');
  assert.equal(setup.sockets.length, 2);
  setup.client.close();
});

test('a replacement handshake timeout does not disconnect the original healthy hub', async () => {
  const setup = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 },
    socket: url => url.startsWith('wss://home') ? 'hang' : 'open' });
  setup.start(); await setup.advance(10);
  setup.client.learn(['https://local', 'https://home']);
  await setup.advance(20100);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://local');
  assert.equal(setup.sockets[0].readyState, 1);
  assert.equal(setup.sockets[1].readyState, 3);
  setup.client.close();
});

test('hub migration restarts unfinished direct negotiation but preserves live direct routes', async () => {
  const setup = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 } });
  setup.start(); await setup.advance(10);
  await setup.client.openDirect('ready');
  setup.peers[0].open();
  await setup.client.openDirect('negotiating');
  const stale = setup.peers[1];
  setup.client.learn(['https://local', 'https://home']);
  await setup.advance(20);
  assert.equal(setup.client.directTo('ready'), true);
  assert.equal(stale.connectionState, 'closed');
  assert.equal(setup.peers.length, 3);
  assert.ok(setup.sockets[1].frames.some(frame => frame.t === 'signal' && frame.env === 'negotiating'));
  setup.client.close();
});

test('a lossy distant hub remains eligible after twelve seconds while the local app opens immediately', async () => {
  const setup = harness({ endpoints: ['https://local', 'https://home'],
    delays: { 'https://home': 12000 }, reaches: { 'https://local': 1, 'https://home': 3 } });
  setup.start(); await setup.advance(200);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://local');
  await setup.advance(12000);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.client.relay, 'https://home');
  setup.client.close();
});

test('a connected local hub does not trap the browser when a broader hub returns later', async () => {
  const statuses = { 'https://home': 503 };
  const h = harness({ endpoints: ['https://local', 'https://home'], statuses, reaches: { 'https://home': 4 } });
  h.start(); await h.advance(200);
  assert.equal(h.client.relay, 'https://local');
  statuses['https://home'] = 200;
  await h.advance(15000);
  assert.equal(h.client.relay, 'https://home');
  assert.equal(h.client.connected, true);
  h.client.close();
});

test('learning a new hub checks its reach without waiting for a reconnect', async () => {
  const h = harness({ endpoints: ['https://local'], reaches: { 'https://home': 4 } });
  h.start(); await h.advance(200);
  h.client.learn(['https://local', 'https://home']);
  await h.advance(20);
  assert.equal(h.client.relay, 'https://home');
  assert.equal(h.client.connected, true);
  h.client.close();
});

test('a dead previously broader hub cannot delay a healthy local reconnect', async () => {
  const delays = { 'https://home': 1000 };
  const h = harness({ endpoints: ['https://local', 'https://home'], delays, reaches: { 'https://home': 4 } });
  h.start(); await h.advance(1100);
  assert.equal(h.client.relay, 'https://home');
  delays['https://home'] = Infinity;
  h.sockets.at(-1).close();
  await h.advance(700);
  assert.equal(h.client.connected, true);
  assert.equal(h.client.relay, 'https://local');
  h.client.close();
});

test('a presence response from the old hub cannot overwrite the new hub after failover', async () => {
  const delays = {};
  const h = harness({ endpoints: ['https://local'], delays, reaches: { 'https://home': 4 } });
  h.start(); await h.advance(200);
  delays['https://local/api/machines'] = 2000;
  const presence = h.client.environments();
  h.client.learn(['https://local', 'https://home']);
  await h.advance(2100);
  assert.equal(h.client.relay, 'https://home');
  assert.equal((await presence).environments.length, 4);
  h.client.close();
});

test('equal reach stays on the current hub and closing stops periodic discovery', async () => {
  const h = harness({ endpoints: ['https://local', 'https://home'] });
  h.start(); await h.advance(46000);
  assert.equal(h.sockets.length, 1);
  h.client.close();
  const requests = h.requests.length;
  await h.advance(30000);
  assert.equal(h.requests.length, requests);
});

test('cold connection accepts slow healthy hubs and does not misclassify a slow success as revoked', async () => {
  for (const statuses of [{}, { 'https://old': 401 }]) {
    const h = harness({ endpoints: ['https://good', 'https://old'], delays: { 'https://good': 3500, 'https://old': statuses['https://old'] ? 0 : 3500 }, statuses });
    const connection = h.start(); await h.advance(4000); await connection;
    assert.equal(h.client.connected, true);
    assert.equal(h.events.some(e => e.kind === 'unauthorized'), false);
    h.client.close();
  }
});

test('a stalled WebSocket upgrade has a deadline and retries without browser close events', async () => {
  const h = harness({ socket: 'hang' });
  const connection = h.start(); await h.advance(20600);
  assert.match(await connection, /timed out/);
  assert.equal(h.sockets[0].readyState, 3);
  assert.equal(h.sockets.length, 2);
  h.client.close();
});

test('a slow WebSocket handshake is allowed to complete without a reconnect loop', async () => {
  const setup = harness({ socketDelay: 12000 });
  const connected = setup.start();
  await setup.advance(12500);
  await connected;
  assert.equal(setup.client.connected, true);
  assert.equal(setup.sockets.length, 1);
  setup.client.close();
});

test('a hub with working HTTP but broken WebSocket cannot win every reconnect', async () => {
  const h = harness({ endpoints: ['https://broken', 'https://good'], socket: url => url.startsWith('wss://broken') ? 'error' : 'open' });
  const connection = h.start(); await h.advance(600); await connection;
  assert.equal(h.sockets.length, 2);
  assert.equal(h.client.connected, true); assert.equal(h.client.relay, 'https://good');
  h.client.close();
});

test('the first slow success opens without waiting for an unreachable endpoint to expire', async () => {
  const h = harness({ endpoints: ['https://good', 'https://asleep'], delays: { 'https://good': 3500, 'https://asleep': Infinity } });
  const connection = h.start(); await h.advance(3600); await connection;
  assert.equal(h.client.connected, true);
  h.client.close();
});

test('an open but silent relay is replaced, while slow responding relays stay connected', async () => {
  const dead = harness({ pong: false }); dead.start(); await dead.advance(26000);
  assert.equal(dead.sockets.length, 2);
  assert.ok(dead.events.some(e => e.payload.error === 'connection stopped responding'));
  dead.client.close();
  const alive = harness({ pong: 12000 }); alive.start(); await alive.advance(61000);
  assert.equal(alive.sockets.length, 1); assert.equal(alive.client.connected, true);
  alive.client.close();
});

test('foreground checks a sleeping socket with fresh patience and offline/online recovers promptly', async () => {
  const h = harness(); h.start(); await h.advance(10);
  h.document.hidden = true; await h.advance(60000);
  h.document.hidden = false; h.visible(); await h.advance(2);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].frames.at(-1).t, 'ping');
  h.window('offline'); assert.equal(h.client.connected, false);
  assert.equal(h.events.at(-1).payload.reachable, false);
  h.window('online'); await h.advance(10);
  assert.equal(h.client.connected, true); assert.equal(h.sockets.length, 2);
  h.client.close();
});

test('an offline notification cannot stop retries when the online notification is missed', async () => {
  const setup = harness();
  setup.start(); await setup.advance(10);
  setup.window('offline');
  assert.equal(setup.client.connected, false);
  await setup.advance(600);
  assert.equal(setup.client.connected, true);
  setup.client.close();
});

test('a closed idle socket recovers even if the browser never delivers its close event', async () => {
  const setup = harness();
  setup.start(); await setup.advance(10);
  setup.sockets[0].readyState = 3;
  await setup.advance(6000);
  assert.equal(setup.client.connected, true);
  setup.client.close();
});

test('returning after suspension replaces a stale connecting attempt immediately', async () => {
  let stalled = true;
  const setup = harness({ socket: () => stalled ? 'hang' : 'open' });
  setup.start(); await setup.advance(10);
  setup.suspend(60000);
  stalled = false;
  setup.visible();
  await setup.advance(10);
  assert.equal(setup.client.connected, true);
  assert.equal(setup.sockets[0].readyState, 3);
  setup.client.close();
});

test('repeated focus events cannot postpone dead-socket detection indefinitely', async () => {
  const setup = harness({ pong: false });
  setup.start(); await setup.advance(10);
  for (let count = 0; count < 5; count++) {
    setup.window('focus');
    await setup.advance(5000);
  }
  assert.ok(setup.sockets.length >= 2);
  setup.client.close();
});

test('project reads escape a silent direct connection instead of timing out', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('vm'); h.peers[0].open();
  const request = h.client.rpc('vm', 'project.list', {}, 20000);
  await h.advance(1510);
  assert.equal((await request).fresh, true);
  assert.equal(h.sockets[0].frames.some(frame => frame.method === 'project.list'), false);
  assert.equal(h.client.directTo('vm'), false);
  h.client.close();
});

test('a dropped socket recovers pending project reads but never replays project writes', async () => {
  const setup = harness();
  setup.start(); await setup.advance(10);
  const request = setup.client.rpc('vm', 'project.list', {}, 20000);
  const write = setup.client.rpc('vm', 'project.save', { path: '~/project' });
  const failed = assert.rejects(write, /disconnected/);
  setup.sockets[0].close();
  await setup.advance(10);
  assert.equal((await request).fresh, true);
  await failed;
  assert.equal(setup.requests.filter(request => request.url.endsWith('/api/read')).length, 1);
  assert.equal(JSON.parse(setup.requests.find(request => request.url.endsWith('/api/read')).init.body).method, 'project.list');
  setup.client.close();
});

test('manual recovery cancels a queued retry and late callbacks cannot replace the new socket', async () => {
  const h = harness(); h.start(); await h.advance(10);
  const first = h.sockets[0], staleClose = first.onclose;
  first.close(); h.start(); await h.advance(600);
  assert.equal(h.sockets.length, 2);
  staleClose({ code: 1006 }); await h.advance(1000);
  assert.equal(h.sockets.length, 2); assert.equal(h.client.connected, true);
  h.client.close();
});

test('a relay disconnect does not reject a live direct RPC and writes are never replayed', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const request = h.client.rpc('machine', 'session.input', { text: 'once' });
  const frame = peer.channel.frames[0]; h.sockets[0].close();
  peer.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted' });
  assert.equal(await request, 'accepted');
  await h.advance(600);
  assert.equal(peer.channel.frames.length, 1);
  assert.equal(h.sockets.flatMap(s => s.frames).filter(f => f.t === 'rpc').length, 0);
  h.client.close();
});

test('direct negotiation expires and old peer callbacks cannot drop a replacement', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); const first = h.peers[0], staleClose = first.channel.onclose;
  await h.advance(19100); assert.equal(h.peers.length, 2);
  const second = h.peers[1]; second.open(); staleClose();
  assert.equal(h.client.directTo('machine'), true);
  h.client.close();
});

test('successful read fallback retires the silent peer for subsequent calls', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); h.peers[0].open();
  const request = h.client.rpc('machine', 'session.events'); await h.advance(1510);
  assert.equal((await request).fresh, true); assert.equal(h.client.directTo('machine'), false);
  const next = h.client.rpc('machine', 'session.events');
  const nextFrame = h.sockets[0].frames.at(-1);
  assert.equal(nextFrame.t, 'rpc');
  h.sockets[0].message({ t: 'rpcResult', id: nextFrame.id, ok: true, result: 'fresh again' });
  assert.equal(await next, 'fresh again');
  h.client.close();
});

test('an early hedge error does not reject the slower direct success', async () => {
  const statuses = {};
  const h = harness({ statuses }); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  statuses['https://good'] = 503;
  const request = h.client.rpc('machine', 'session.events'); await h.advance(1510);
  const frame = peer.channel.frames.find(f => f.t === 'rpc');
  peer.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'fresh' });
  assert.equal(await request, 'fresh'); assert.equal(h.client.directTo('machine'), true);
  h.client.close();
});

test('safe chat reads use authenticated HTTP when WebSocket upgrades are unavailable', async () => {
  const h = harness({ socket: 'hang' }); h.start(); await h.advance(10);
  for (const method of ['session.events', 'session.messages', 'session.list', 'model.list', 'session.commands', 'env.info', 'session.watch', 'session.unwatch', 'net.routes']) {
    const request = h.client.rpc('machine', method, { id: 'chat' }); await h.advance(1);
    assert.equal((await request).fresh, true);
    const sent = h.requests.at(-1);
    assert.equal(sent.url, 'https://good/api/read');
    assert.equal(sent.init.headers.authorization, 'Bearer test-token');
    assert.deepEqual(JSON.parse(sent.init.body), { env: 'machine', method, params: { id: 'chat' }, timeoutMs: 30000 });
  }
  assert.equal(h.sockets.length, 1); // HTTP reads do not stop the socket retry loop.
  h.client.close();
});

test('HTTP read fallback never sends untracked writes and respects the read deadline', async () => {
  const h = harness({ delays: { 'https://good': Infinity } });
  for (const method of ['session.input', 'session.archive', 'profile.defaults']) {
    await assert.rejects(h.client.rpc('machine', method), /not connected/);
  }
  assert.equal(h.requests.length, 0);
  const request = h.client.rpc('machine', 'session.events', {}, 250).catch(e => e.message);
  await h.advance(251);
  assert.match(await request, /timed out/);
  h.client.close();
});

test('a silent open WebSocket read recovers over HTTP without waiting for socket timeout', async () => {
  const h = harness(); h.start(); await h.advance(10);
  const request = h.client.rpc('machine', 'session.events'); await h.advance(1510);
  assert.equal((await request).fresh, true);
  assert.equal(h.client.connected, true);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 1);
  h.client.close();
});

test('a silent direct read uses HTTP when the relay has disconnected', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); h.peers[0].open();
  h.client.disconnectSocket('test disconnect', false);
  const request = h.client.rpc('machine', 'session.events'); await h.advance(1510);
  assert.equal((await request).fresh, true);
  assert.equal(h.client.directTo('machine'), false);
  h.client.close();
});

test('HTTP still recovers a chat read when both open socket routes are silent', async () => {
  const h = harness(); h.start(); await h.advance(10);
  await h.client.openDirect('machine'); h.peers[0].open();
  const request = h.client.rpc('machine', 'session.events'); await h.advance(3010);
  assert.equal((await request).fresh, true);
  assert.equal(h.client.directTo('machine'), false);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 1);
  h.client.close();
});

test('a socket read cancels its HTTP backup when it returns first', async () => {
  for (const route of ['direct', 'relay']) {
    const h = harness({ delays: { 'https://good/api/read': Infinity } });
    h.start(); await h.advance(10);
    if (route === 'direct') { await h.client.openDirect('machine'); h.peers[0].open(); }
    const request = h.client.rpc('machine', 'session.events');
    await h.advance(3010);
    const backup = h.requests.find(r => r.url.endsWith('/api/read'));
    assert.ok(backup);
    assert.equal(backup.init.signal.aborted, false);
    const sender = route === 'direct' ? h.peers[0] : h.sockets[0];
    const frame = (route === 'direct' ? sender.channel.frames : sender.frames).find(f => f.t === 'rpc');
    sender.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'latest chat' });
    assert.equal(await request, 'latest chat');
    assert.equal(backup.init.signal.aborted, true);
    await h.advance(30000);
    assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 1);
    h.client.close();
  }
});

test('the parent read deadline cancels a running HTTP backup', async () => {
  const h = harness({ delays: { 'https://good/api/read': Infinity } });
  h.start(); await h.advance(10);
  const request = h.client.rpc('machine', 'session.events', {}, 4000).catch(e => e.message);
  await h.advance(4010);
  assert.match(await request, /timed out/);
  assert.equal(h.requests.find(r => r.url.endsWith('/api/read')).init.signal.aborted, true);
  h.client.close();
});

test('HTTP reads fail over promptly from a dead remembered relay and cancel the losing request', async () => {
  const h = harness({ endpoints: ['https://old', 'https://good'], delays: { 'https://old': Infinity, 'https://good': 10 } });
  const request = h.client.rpc('machine', 'session.events', {}, 20000);
  await h.advance(2999); assert.equal(h.requests.length, 1);
  await h.advance(20);
  assert.equal((await request).fresh, true);
  assert.equal(h.requests.length, 2);
  assert.equal(JSON.parse(h.requests[1].init.body).timeoutMs, 17000);
  assert.equal(h.requests[0].init.signal.aborted, true);
  assert.equal(h.timers.size, 0, 'winning a read clears its deadline and stagger timers');
  h.client.close();
});

test('an app on the machine itself reads only from its own Helm while that answers', async () => {
  const own = 'http://127.0.0.1:8787';
  const h = harness({ location: { origin: own, protocol: 'http:' }, endpoints: [own, 'https://vm'], delays: { [own]: 9000 } });
  const request = h.client.rpc('machine', 'session.list', {}, 20000);
  await h.advance(8000);
  assert.deepEqual(h.requests.map(r => r.url), [`${own}/api/read`], 'the other hub would send the same big reply again');
  await h.advance(1010);
  assert.equal((await request).fresh, true);
  h.client.close();

  const down = harness({ location: { origin: own, protocol: 'http:' }, endpoints: [own, 'https://vm'], statuses: { [own]: 503 } });
  const moved = down.client.rpc('machine', 'session.list', {}, 20000);
  await down.advance(10);
  assert.equal((await moved).fresh, true);
  assert.deepEqual(down.requests.map(r => r.url), [`${own}/api/read`, 'https://vm/api/read']);
  down.client.close();
});

test('an HTTP403 or503 advances endpoint failover immediately without defeating a slower success', async () => {
  for (const status of [403, 503]) {
    const h = harness({ endpoints: ['https://old', 'https://good'], statuses: { 'https://old': status }, delays: { 'https://good': 1000 } });
    const request = h.client.rpc('machine', 'session.events', {}, 2000);
    await h.advance(1); assert.equal(h.requests.length, 2);
    await h.advance(1000);
    assert.equal((await request).fresh, true);
    h.client.close();
  }
});

test('closing a client cancels HTTP reads and prevents staggered requests after signout', async () => {
  const h = harness({ endpoints: ['https://old', 'https://good'], delays: { 'https://old': Infinity } });
  const request = h.client.rpc('machine', 'session.events').catch(error => error.message);
  await h.advance(100); h.client.close();
  assert.equal(await request, 'client closed');
  await h.advance(1000);
  assert.equal(h.requests.length, 1); assert.equal(h.requests[0].init.signal.aborted, true);
});

test('HTTPS read failover never sends the token to a mixed-content HTTP endpoint', async () => {
  const h = harness({
    location: { origin: 'https://old', protocol: 'https:' },
    endpoints: ['http://ineligible', 'https://good'], statuses: { 'https://old': 503 },
  });
  const request = h.client.rpc('machine', 'session.events'); await h.advance(10);
  assert.equal((await request).fresh, true);
  assert.deepEqual(h.requests.map(r => r.url), ['https://old/api/read', 'https://good/api/read']);
  h.client.close();
});


test('a faster hub with equal reach must still reach the machines in the current hub', async () => {
  const h = harness({ endpoints: ['https://local'], delays: { 'https://local': 100, 'https://other': 1 },
    machineIds: { 'https://local': ['vm'], 'https://other': ['unrelated'] } });
  h.start(); await h.advance(200);
  h.client.subscribe('vm');
  await h.advance(30000);
  h.client.learn(['https://local', 'https://other']);
  await h.advance(16000);
  assert.equal(h.client.relay, 'https://local', 'equal counts must not hide the active terminal machine');
  h.client.close();
});


test('a faster hub with the same machines restores subscriptions and drains pending writes', async () => {
  const delays = { 'https://local': 100, 'https://other': 1 };
  const h = harness({ endpoints: ['https://local'], delays });
  h.start(); await h.advance(200);
  h.client.subscribe('vm');
  await h.advance(30100);
  const old = h.sockets[0];
  const write = h.client.rpc('vm', 'session.input', { data: 'once' });
  const frame = old.frames.at(-1);
  h.client.learn(['https://local', 'https://other']);
  await h.advance(200);
  assert.equal(h.client.relay, 'https://other');
  const replacement = h.sockets.at(-1);
  assert.ok(replacement.frames.some(f => f.t === 'subscribe' && f.env === 'vm'));
  assert.equal(old.readyState, 1);
  replacement.message({ t: 'event', env: 'vm', kind: 'session.data', payload: { id: 'terminal', text: 'new output' } });
  assert.ok(h.events.some(e => e.kind === 'session.data' && e.payload.text === 'new output'));
  old.message({ t: 'rpcResult', id: frame.id, ok: true, result: 'accepted' });
  assert.equal(await write, 'accepted');
  assert.equal(old.readyState, 3);
  assert.equal(h.sockets.flatMap(s => s.frames).filter(f => f.method === 'session.input').length, 1);

  // A reversal within thirty seconds must not flap the connection.
  delays['https://local'] = 1;
  delays['https://other'] = 100;
  await h.advance(15100);
  assert.equal(h.client.relay, 'https://other');
  await h.advance(30000);
  assert.equal(h.client.relay, 'https://local');
  h.client.close();
});

test('a chat list is asked for as changes to the one the device holds', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const socket = h.sockets[0];
  const answer = async (result) => {
    await h.advance(1);
    const frame = socket.frames.filter(f => f.method === 'session.list').at(-1);
    socket.message({ t: 'rpcResult', id: frame.id, ok: true, result });
    return frame;
  };
  const a = { id: 'a', title: 'one' }, b = { id: 'b', title: 'two' }, c = { id: 'c', title: 'new' };
  const first = h.client.rpc('vm', 'session.list', { includeDetected: true });
  assert.equal((await answer({ sessions: [a, b], digest: 'd1' })).params.have, undefined);
  assert.equal(JSON.stringify((await first).sessions), JSON.stringify([a, b]));

  const second = h.client.rpc('vm', 'session.list', { includeDetected: true });
  assert.equal((await answer({ base: 'd1', digest: 'd2', ids: ['c', 'b'], changed: [c] })).params.have, 'd1');
  assert.equal(JSON.stringify((await second).sessions), JSON.stringify([c, b]));

  const third = h.client.rpc('vm', 'session.list', { includeDetected: true });
  assert.equal((await answer({ base: 'd2', digest: 'd2', unchanged: true })).params.have, 'd2');
  assert.equal(JSON.stringify((await third).sessions), JSON.stringify([c, b]));

  // A filter of its own holds its own list.
  const other = h.client.rpc('vm', 'session.list', {});
  assert.equal((await answer({ sessions: [a], digest: 'd9' })).params.have, undefined);
  assert.equal(JSON.stringify((await other).sessions), JSON.stringify([a]));

  // Changes that do not fit the held list mean one more ask, for all of it.
  const lost = h.client.rpc('vm', 'session.list', { includeDetected: true });
  await answer({ base: 'd2', digest: 'd3', ids: ['x'], changed: [] });
  assert.equal((await answer({ sessions: [a], digest: 'd4' })).params.have, undefined);
  assert.equal(JSON.stringify((await lost).sessions), JSON.stringify([a]));
  h.client.close();
});

test('a model list that waits for its refresh is not raced over other routes', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const waiting = h.client.rpc('vm', 'model.list', { profileId: 'p', settled: true }, 30000);
  await h.advance(10000);
  assert.equal(h.sockets[0].frames.filter(f => f.method === 'model.list').length, 1);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  const frame = h.sockets[0].frames.find(f => f.method === 'model.list');
  h.sockets[0].message({ t: 'rpcResult', id: frame.id, ok: true, result: { models: ['m'] } });
  assert.equal((await waiting).models[0], 'm');
  h.client.close();
});

test('a direct link stops the hub copy of events, and losing it takes the copy back', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const hub = h.sockets[0];
  h.client.subscribe('vm');
  await h.client.openDirect('vm'); h.peers[0].open();
  assert.deepEqual(hub.frames.filter(f => f.env === 'vm' && /subscribe/.test(f.t)).map(f => f.t), ['subscribe', 'unsubscribe']);
  const before = h.events.filter(e => e.kind === 'connection').length;
  h.peers[0].channel.close();
  assert.deepEqual(hub.frames.filter(f => f.env === 'vm' && /subscribe/.test(f.t)).map(f => f.t), ['subscribe', 'unsubscribe', 'subscribe']);
  assert.equal(h.events.filter(e => e.kind === 'connection' && e.payload.online).length, before, 'other machines do not resync');
  assert.ok(h.events.some(e => e.env === 'vm' && e.kind === 'transport' && !e.payload.direct));
  h.client.close();
});

test('a machine subscribed while its direct link is up never gets a hub copy', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('vm'); h.peers[0].open();
  h.client.subscribe('vm');
  assert.equal(h.sockets[0].frames.filter(f => f.env === 'vm' && /subscribe/.test(f.t)).length, 0);
  h.client.close();
});

test('a silent direct link is checked, and dropped when it does not answer', async () => {
  const h = harness(); h.start(); await h.advance(200);
  h.client.subscribe('vm');
  await h.client.openDirect('vm'); const peer = h.peers[0]; peer.open();
  await h.advance(9000);
  assert.equal(peer.channel.frames.filter(f => f.method === 'ping').length, 0, 'recent traffic needs no check');
  await h.advance(2000);
  const ping = peer.channel.frames.find(f => f.method === 'ping');
  assert.ok(ping, 'ten silent seconds send a check');
  peer.message({ t: 'rpcResult', id: ping.id, ok: true, result: {} });
  await h.advance(1);
  assert.equal(h.client.directTo('vm'), true);
  await h.advance(20000);
  assert.equal(h.client.directTo('vm'), false, 'an unanswered check drops the link');
  assert.equal(h.sockets[0].frames.filter(f => f.env === 'vm' && f.t === 'subscribe').length, 2);
  h.client.close();
});

test('a hub reconnect leaves a machine on its direct link quiet', async () => {
  const h = harness(); h.start(); await h.advance(200);
  h.client.subscribe('vm'); h.client.subscribe('other');
  await h.client.openDirect('vm'); h.peers[0].open();
  h.sockets[0].close(); await h.advance(5000);
  const next = h.sockets.at(-1);
  assert.notEqual(next, h.sockets[0]);
  assert.deepEqual(next.frames.filter(f => f.t === 'subscribe').map(f => f.env), ['other']);
  h.client.close();
});

test('a browser that can read compressed frames gets them in one stream', async () => {
  const { DeflateLink } = await import('../packages/connect/src/peer.js');
  const h = harness({ streams: true }); h.start(); await h.advance(200);
  await h.client.openDirect('vm'); const peer = h.peers[0]; peer.open();
  assert.deepEqual(peer.channel.frames[0], { t: 'hello', zip: 'deflate-raw' });
  assert.equal(peer.channel.binaryType, 'arraybuffer');

  const sent = [];
  const link = new DeflateLink({ readyState: 'open', bufferedAmount: 0, send: (bytes) => sent.push(Buffer.from(bytes)) });
  const big = 'x'.repeat(100_000);
  const read = h.client.rpc('vm', 'session.events', { id: 'c' });
  const rpc = peer.channel.frames.find(f => f.method === 'session.events');
  for (let i = 0; i < 3; i++) await link.send(JSON.stringify({ t: 'event', kind: 'session.update', payload: { session: { id: 'c', n: i } }, eid: `b:${i}` }));
  await link.send(JSON.stringify({ t: 'rpcResult', id: rpc.id, ok: true, result: { text: big } }));
  link.close();
  assert.ok(sent.length > 1 && sent.every(b => b.length <= 16_000), 'large output is split');
  const raw = sent.reduce((n, b) => n + b.length, 0);
  assert.ok(raw < 5_000, `compressed to ${raw} bytes`);
  // Split the bytes at other places than the machine did: the reader must not care.
  const all = Buffer.concat(sent);
  for (let at = 0; at < all.length; at += 7) {
    const piece = all.subarray(at, at + 7);
    peer.channel.onmessage({ data: piece.buffer.slice(piece.byteOffset, piece.byteOffset + piece.length) });
  }
  for (let i = 0; i < 20 && h.events.filter(e => e.kind === 'session.update').length < 3; i++) await new Promise(r => setTimeout(r, 5));
  assert.deepEqual(h.events.filter(e => e.kind === 'session.update').map(e => e.payload.session.n), [0, 1, 2]);
  assert.equal((await read).text.length, big.length);
  h.client.close();
});

test('after waking, a socket that does not answer in 1.2 s is replaced at once', async () => {
  const h = harness({ pong: false }); h.start(); await h.advance(10);
  h.document.hidden = true; h.document.visibilityState = 'hidden'; h.visible();
  await h.advance(60000);
  h.document.hidden = false; h.document.visibilityState = 'visible'; h.visible();
  await h.advance(1100);
  assert.equal(h.sockets.length, 1, 'a slow answer still has time');
  await h.advance(200);
  assert.equal(h.sockets.length, 2, 'a fresh socket opens beside the silent one');
  assert.equal(h.client.connected, true);
  await h.advance(2000);
  assert.equal(h.sockets[0].readyState, 3, 'the silent socket is retired');
  assert.equal(h.sockets.length, 2);
  h.client.close();
});

test('after waking, a socket that answers is kept', async () => {
  const h = harness({ pong: 1000 }); h.start(); await h.advance(10);
  h.document.hidden = true; h.document.visibilityState = 'hidden'; h.visible();
  await h.advance(60000);
  h.document.hidden = false; h.document.visibilityState = 'visible'; h.visible();
  await h.advance(8000);
  assert.equal(h.sockets.length, 1);
  h.client.close();
});

test('just after waking, a read tries the web route after 0.5 s', async () => {
  const h = harness({ pong: false }); h.start(); await h.advance(10);
  h.document.hidden = true; h.document.visibilityState = 'hidden'; h.visible();
  await h.advance(60000);
  h.document.hidden = false; h.document.visibilityState = 'visible'; h.visible();
  const read = h.client.rpc('vm', 'session.events', { id: 'c', since: 1 });
  await h.advance(400);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  await h.advance(200);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 1);
  assert.equal((await read).fresh, true);
  h.client.close();
});

test('signing in gives up on a stalled network instead of waiting for ever', async () => {
  const h = harness({ delays: { 'https://stalled': Infinity } });
  void h.exports.login('https://stalled', 'secret', undefined, 'fixture-key').catch(() => {});
  await h.advance(1);
  const request = h.requests.find(r => r.url.endsWith('/api/auth/login'));
  assert.ok(request?.init?.signal, 'the sign-in request has a deadline');
  h.client.close();
});

test('while the socket is down, the status poll says reachable once, not every 10 seconds', async () => {
  let opened = 0;
  const h = harness({ socket: () => (opened++ ? 'stall' : 'open') });
  h.start(); await h.advance(10);
  h.sockets[0].close();
  // Each drop says why; the poll then says "reachable" once to clear it.
  const drops = () => h.events.filter(e => e.kind === 'connection' && e.payload.error).length;
  const told = () => h.events.filter(e => e.kind === 'connection' && !e.payload.online && e.payload.reachable && !e.payload.error).length;
  await h.advance(60_000);
  const machineReads = h.requests.filter(r => r.url.endsWith('/api/machines')).length;
  assert.ok(machineReads >= 3, `the poll keeps reading machine status (${machineReads})`);
  assert.ok(told() <= drops(), `reachable was told ${told()} times for ${drops()} drops`);
  h.client.close();
});


test('settings use a proven direct link without waiting for the hub', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const read = h.client.rpc('machine', 'session.events');
  const frame = peer.channel.frames.at(-1);
  peer.message({ t: 'rpcResult', id: frame.id, ok: true, result: {} }); await read;
  const saved = h.client.rpc('machine', 'session.effort', { id: 'chat', effort: 'high' });
  const write = peer.channel.frames.at(-1);
  assert.equal(write.method, 'session.effort');
  assert.equal(h.sockets[0].frames.some(f => f.method === 'session.effort'), false);
  peer.message({ t: 'rpcResult', id: write.id, ok: true, result: { saved: true } });
  assert.equal((await saved).saved, true);
  await h.advance(10001);
  const later = h.client.rpc('machine', 'session.effort', { id: 'chat', effort: 'low' });
  const hubWrite = h.sockets[0].frames.at(-1);
  assert.equal(hubWrite.method, 'session.effort');
  h.sockets[0].message({ t: 'rpcResult', id: hubWrite.id, ok: true, result: {} }); await later;
  h.client.close();
});

test('a stalled direct chat read tries other hubs after one grace period', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); h.peers[0].open();
  h.client.rttSamples.set('machine', [2400]);
  const read = h.client.rpc('machine', 'session.events', { id: 'chat' }, 30000);
  await h.advance(5060);
  assert.equal((await read).fresh, true);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 1);
  assert.equal(h.client.directTo('machine'), false);
  h.client.close();
});


test('slow direct fragments do not start duplicate history downloads', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const read = h.client.rpc('machine', 'session.events');
  const frame = peer.channel.frames.find(f => f.method === 'session.events');
  const body = JSON.stringify({ t: 'rpcResult', id: frame.id, ok: true, result: { text: 'a'.repeat(2000) } });
  const size = Math.ceil(body.length / 4);
  for (let i = 0; i < 4; i++) {
    await h.advance(1000);
    peer.message({ t: 'dc-chunk', gid: 'slow', rid: frame.id, n: 4, i, data: body.slice(i * size, (i + 1) * size) });
  }
  assert.equal((await read).text.length, 2000);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  assert.equal(h.sockets[0].frames.some(f => f.method === 'session.events'), false);
  assert.equal(h.client.directTo('machine'), true);
  h.client.close();
});

test('a read waits while its pieces arrive and expires after they stop', async () => {
  const h = harness({delays:{'https://good/api/read':Infinity}}); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  let ended = false;
  const read = h.client.rpc('machine', 'session.events', {}, 4000).catch(e => { ended = true; return e.message; });
  const frame = peer.channel.frames.find(f => f.method === 'session.events');
  for (let i = 0; i < 3; i++) {
    await h.advance(1000);
    peer.message({t:'dc-chunk',gid:'slow',rid:frame.id,n:5,i,data:'part'});
  }
  await h.advance(1001);
  assert.equal(ended, false);
  assert.equal(h.client.directTo('machine'), true);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  await h.advance(3000);
  assert.match(await read, /timed out/);
  h.client.close();
});

test('web reads give a slow healthy hub time before asking another hub', async () => {
  const h = harness({ endpoints: ['https://one', 'https://two', 'https://three', 'https://four'], delays: { 'https://one': 2500 } });
  const read = h.client.rpc('machine', 'session.events', {}, 20000);
  await h.advance(2400);
  assert.equal(h.requests.length, 1);
  await h.advance(101);
  assert.equal((await read).fresh, true);
  assert.equal(h.requests.length, 1);
  h.client.close();
});


test('unrelated live events cannot postpone recovery of a lost direct reply', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const read = h.client.rpc('machine', 'session.events');
  await h.advance(1000);
  peer.message({ t: 'event', kind: 'session.update', payload: { session: { id: 'another' } } });
  await h.advance(501);
  assert.equal((await read).fresh, true);
  assert.equal(h.client.directTo('machine'), true, 'a backup win does not close the working event channel');
  h.client.close();
});


test('a received message confirms delivery while its receipt is still lost', async () => {
  const h = harness({ delays: { 'https://good/api/action': Infinity } }); h.start(); await h.advance(200);
  const actionId = 'a'.repeat(32);
  let result;
  const done = h.client.input('pc', { id: 'chat', data: 'once' }, 120000, actionId).then(value => { result = value; });
  await h.advance(1600);
  assert.equal(h.client.pendingActions().length, 1);
  h.sockets[0].message({ t: 'event', env: 'pc', kind: 'session.delivery', payload: {
    id: 'wrong-chat', delivery: { messageId: actionId, state: 'accepted', accepted: true },
  } });
  assert.equal(h.client.pendingActions().length, 1, 'proof must belong to this chat');
  h.sockets[0].message({ t: 'event', env: 'pc', kind: 'session.event', payload: {
    id: 'chat', events: [{ type: 'turn.start', messageId: actionId }],
  } });
  assert.equal(h.client.pendingActions().length, 1, 'a queue ticket is not a receipt');
  h.sockets[0].message({ t: 'event', env: 'pc', kind: 'session.delivery', payload: {
    id: 'chat', delivery: { messageId: actionId, state: 'accepted', accepted: true },
  } });
  await done;
  assert.equal(result.confirmed, 'receipt');
  assert.equal(h.client.pendingActions().length, 0);
  const writes = h.sockets[0].frames.filter(frame => frame.method === 'session.deliver').length;
  const requests = h.requests.filter(req => req.url.endsWith('/api/action')).length;
  await h.advance(121000);
  assert.equal(h.sockets[0].frames.filter(frame => frame.method === 'session.deliver').length, writes);
  assert.equal(h.requests.filter(req => req.url.endsWith('/api/action')).length, requests, 'confirmation stops retries');
  h.client.close();
});

test('saved delivery checks use a working direct link without another send', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('pc'); const peer = h.peers[0]; peer.open();
  const actionId = 'b'.repeat(32);
  h.client.saveAction({ env: 'pc', method: 'session.deliver', actionId, started: true,
    params: { id: 'chat', data: 'once', messageId: actionId } });
  const done = h.client.resumeActions('pc', 'chat');
  const frame = peer.channel.frames.find(frame => frame.method === 'session.action-status');
  assert.ok(frame);
  peer.message({ t: 'rpcResult', id: frame.id, ok: true, result: { state: 'done', result: { ok: true, delivery: { messageId: actionId, state: 'done', accepted: true } } } });
  await done;
  assert.equal(h.client.pendingActions().length, 0);
  assert.equal(peer.channel.frames.some(frame => frame.method === 'session.deliver'), false);
  assert.equal(h.requests.some(req => req.url.endsWith('/api/action')), false);
  h.client.close();
});


test('another fragmented reply cannot delay a lost read backup', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const large = h.client.rpc('machine', 'session.events');
  const largeId = peer.channel.frames.find(f => f.method === 'session.events').id;
  const small = h.client.rpc('machine', 'session.watch', { id: 'other-chat' });
  await h.advance(1000);
  peer.message({ t:'dc-chunk', gid:'large', rid:largeId, n:2, i:0, data:JSON.stringify({t:'rpcResult',id:largeId,ok:true,result:{text:'large'}}).slice(0,-1) });
  await h.advance(501);
  assert.equal((await small).fresh, true);
  assert.deepEqual(h.requests.filter(r => r.url.endsWith('/api/read')).map(r => JSON.parse(r.init.body).method), ['session.watch']);
  peer.message({t:'dc-chunk',gid:'large',n:2,i:1,data:'}'});
  assert.equal((await large).text, 'large');
  h.client.close();
});

test('a large relay reply keeps its socket alive while each piece arrives', async () => {
  const h = harness({ pong: false }); h.start(); await h.advance(200);
  const socket = h.sockets[0];
  assert.match(socket.url, /[?&]chunks=1/);
  const read = h.client.rpc('machine', 'session.events', { before: 500, pageBytes: 1000000 }, 60000);
  const frame = socket.frames.find(f => f.method === 'session.events');
  const body = JSON.stringify({t:'rpcResult',id:frame.id,ok:true,result:{text:'x'.repeat(220000)}});
  const n = Math.ceil(body.length / 15000);
  for (let i = 0; i < n; i++) {
    await h.advance(2000);
    socket.message({t:'dc-chunk',gid:'relay-large',rid:frame.id,n,i,data:body.slice(i*15000,(i+1)*15000)});
    assert.equal(socket.readyState, 1);
  }
  assert.equal((await read).text.length, 220000);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  h.client.close();
});

test('a slow background history page is not downloaded twice', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const read = h.client.rpc('machine', 'session.events', { before: 300, pageBytes: 1000000 });
  const frame = h.sockets[0].frames.find(f => f.method === 'session.events');
  await h.advance(5000);
  assert.equal(h.requests.filter(r => r.url.endsWith('/api/read')).length, 0);
  h.sockets[0].message({t:'rpcResult',id:frame.id,ok:true,result:{events:[]}});
  await read; h.client.close();
});

test('direct data keeps a disconnected ICE path alive until the data stops', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  peer.connectionState = 'disconnected'; peer.onconnectionstatechange();
  for (let i = 0; i < 30; i++) {
    await h.advance(1000);
    peer.message({t:'event',kind:'session.update',payload:{session:{id:'chat'}}});
    assert.equal(h.client.directTo('machine'), true);
  }
  await h.advance(5001);
  assert.equal(h.client.directTo('machine'), false);
  h.client.close();
});

test('settings keep using a proven direct link while live data continues', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const read = h.client.rpc('machine','session.watch',{id:'chat'});
  const frame = peer.channel.frames.find(f => f.method === 'session.watch');
  peer.message({t:'rpcResult',id:frame.id,ok:true,result:{last:1}}); await read;
  await h.advance(12000);
  peer.message({t:'event',kind:'session.update',payload:{session:{id:'chat'}}});
  const write = h.client.rpc('machine','session.effort',{id:'chat',effort:'high'});
  const setting = peer.channel.frames.find(f => f.method === 'session.effort');
  assert.ok(setting);
  assert.equal(h.sockets[0].frames.some(f => f.method === 'session.effort'), false);
  peer.message({t:'rpcResult',id:setting.id,ok:true,result:{ok:true}}); await write;
  h.client.close();
});


test('compressed progress belongs only to the request named by the machine', async () => {
  const h = harness(); h.start(); await h.advance(200);
  await h.client.openDirect('machine'); const peer = h.peers[0]; peer.open();
  const large = h.client.rpc('machine','session.events');
  const rpc = peer.channel.frames.find(f => f.method === 'session.events');
  const small = h.client.rpc('machine','session.watch',{id:'other'});
  await h.advance(1000);
  peer.message({t:'dc-progress',rid:rpc.id});
  await h.advance(501);
  assert.equal((await small).fresh, true);
  assert.deepEqual(h.requests.filter(r=>r.url.endsWith('/api/read')).map(r=>JSON.parse(r.init.body).method),['session.watch']);
  peer.message({t:'rpcResult',id:rpc.id,ok:true,result:{ok:true}});
  await large; h.client.close();
});


test('a history reply can finish after its original deadline while its pieces arrive', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const socket = h.sockets[0];
  const read = h.client.rpc('machine','session.events',{},20000);
  const frame = socket.frames.find(f=>f.method==='session.events');
  const body = JSON.stringify({t:'rpcResult',id:frame.id,ok:true,result:{text:'x'.repeat(400000)}});
  const n = 40, size = Math.ceil(body.length/n);
  for (let i=0;i<n;i++) {
    await h.advance(1000);
    socket.message({t:'dc-chunk',gid:'long',rid:frame.id,n,i,data:body.slice(i*size,(i+1)*size)});
  }
  assert.equal((await read).text.length,400000);
  assert.equal(h.requests.filter(r=>r.url.endsWith('/api/read')).length,0);
  h.client.close();
});

test('native helper messages retain a delivery number until the view confirms it', async () => {
  const h=harness(); h.start(); await h.advance(200);
  const sending=h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once'},30000);
  await h.advance(1);
  const frame=h.sockets[0].frames.find(item=>item.method==='session.native-message-deliver');
  assert.ok(frame);
  assert.match(frame.params.actionId,/^[a-f0-9]{32}$/);
  h.sockets[0].message({t:'rpcResult',id:frame.id,ok:true,result:{state:'done',result:{ok:true}}});
  const result=await sending;
  assert.equal(result.actionId,frame.params.actionId);
  assert.equal(h.client.nativeMessageActions('pc','parent','helper')[0].confirmed,true);
  await assert.rejects(h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once'},30000),/previous message/i);
  const repeated=await h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once',actionId:frame.params.actionId},30000);
  assert.equal(repeated.actionId,frame.params.actionId);
  assert.equal(h.sockets[0].frames.filter(item=>item.method==='session.native-message-deliver').length,1);
  await assert.rejects(h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'different'},30000),/previous message/i);
  h.client.ackNativeMessage(frame.params.actionId);
  assert.equal(h.client.nativeMessageActions('pc','parent','helper').length,0);
  h.client.close();
});

test('a lost native helper reply checks the same receipt before any retry', async () => {
  const h=harness({delays:{'https://good/api/action':Infinity}}); h.start(); await h.advance(200);
  const sending=h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once'},30000);
  await h.advance(1);
  const first=h.sockets[0].frames.find(item=>item.method==='session.native-message-deliver');
  const blocked=h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'new'},30000);
  await assert.rejects(blocked,/previous message/i);
  await h.advance(10501);
  const status=h.sockets[0].frames.find(item=>item.method==='session.action-status');
  assert.equal(status.params.kind,'native');
  assert.equal(status.params.actionId,first.params.actionId);
  h.sockets[0].message({t:'rpcResult',id:status.id,ok:true,result:{state:'done',result:{ok:true}}});
  assert.equal((await sending).actionId,first.params.actionId);
  assert.equal(h.sockets[0].frames.filter(item=>item.method==='session.native-message-deliver').length,1);
  h.client.close();
});

test('Check again reads an uncertain helper send without writing it again', async t => {
  const h = harness(); h.start(); await h.advance(200);
  t.after(() => h.client.close());
  const socket = h.sockets[0];
  const sending = h.client.rpc('pc', 'session.native-message', { id: 'parent', agentId: 'helper', data: 'once' });
  const pending = assert.rejects(sending, /helper has not confirmed/);
  await h.advance(1);
  const write = socket.frames.find(frame => frame.method === 'session.native-message-deliver');
  socket.message({ t: 'rpcResult', id: write.id, ok: true, result: { state: 'uncertain' } });
  await pending;
  const [held] = h.client.nativeMessageActions('pc', 'parent', 'helper');
  const checking = h.client.resumeNativeMessage(held, 1000, true);
  const failed = assert.rejects(checking, /did not pass this message to the helper/);
  await h.advance(1);
  const check = socket.frames.find(frame => frame.method === 'session.action-status');
  assert.deepEqual(check.params, { actionId: write.params.actionId, kind: 'native', check: true });
  socket.message({ t: 'rpcResult', id: check.id, ok: true,
    result: { state: 'done', error: { code: 'delivery_failed', message: 'The main chat did not pass this message to the helper.' } } });
  await failed;
  assert.equal(socket.frames.filter(frame => frame.method === 'session.native-message-deliver').length, 1);
  assert.equal(h.client.nativeMessageActions('pc', 'parent', 'helper').length, 0);
});

test('an older machine is asked to update without using an unsafe send', async () => {
  const h=harness(); h.start(); await h.advance(200);
  const sending=h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once'},30000);
  const rejected=assert.rejects(sending,/Update this machine/);
  await h.advance(1);
  const frame=h.sockets[0].frames.find(item=>item.method==='session.native-message-deliver');
  h.sockets[0].message({t:'rpcResult',id:frame.id,ok:false,error:{code:'unknown_method',message:'unknown method'}});
  await rejected;
  assert.equal(h.sockets[0].frames.some(item=>item.method==='session.native-message'),false);
  assert.equal(h.client.nativeMessageActions('pc','parent','helper').length,0);
  h.client.close();
});

test('an uncertain native send can be cleared only for its own helper', async () => {
  const h=harness(); h.start(); await h.advance(200);
  const actionId='c'.repeat(32);
  h.client.saveAction({env:'pc',method:'session.native-message-deliver',actionId,started:true,
    params:{id:'parent',agentId:'helper',data:'earlier',actionId}});
  assert.throws(()=>h.client.abandonNativeMessage('pc','parent','other',actionId),/message/i);
  assert.equal(h.client.nativeMessageActions('pc','parent','helper').length,1);
  h.client.delivering.set(actionId,Promise.resolve());
  assert.throws(()=>h.client.abandonNativeMessage('pc','parent','helper',actionId),/still checking/i);
  h.client.delivering.delete(actionId);
  h.client.abandonNativeMessage('pc','parent','helper',actionId);
  assert.equal(h.client.nativeMessageActions('pc','parent','helper').length,0);
  assert.equal(h.sockets[0].frames.some(item=>item.method==='session.native-message-deliver'),false);
  h.client.close();
});

test('a helper message refused before sending leaves no pending delivery', async () => {
  const h=harness(); h.start(); await h.advance(200);
  const sending=h.client.rpc('pc','session.native-message',{id:'parent',agentId:'helper',data:'once'},30000);
  const rejected=assert.rejects(sending,/no such helper/i);
  await h.advance(1);
  const frame=h.sockets[0].frames.find(item=>item.method==='session.native-message-deliver');
  h.sockets[0].message({t:'rpcResult',id:frame.id,ok:true,result:{state:'done',error:{code:'delivery_failed',message:'No such helper.'}}});
  await rejected;
  assert.equal(h.client.nativeMessageActions('pc','parent','helper').length,0);
  assert.equal(h.client.savedActions().filter(item=>item.method==='session.native-message-deliver').length,0);
  h.client.close();
});

test("a chat's first page goes alone; the reads beside it follow, and writes never wait", async () => {
  const h = harness(); h.start(); await h.advance(200);
  const sent = () => h.sockets[0].frames.filter(f => f.t === 'rpc').map(f => f.method);
  const from = sent().length;
  const page = h.client.rpc('vm', 'session.events', { id: 'chat', tail: 200 }, 20000);
  const pageFrame = h.sockets[0].frames.at(-1);
  const beside = ['session.list', 'session.commands', 'model.list', 'usage.limits', 'git.status']
    .map(method => h.client.rpc('vm', method, { id: 'chat' }, 20000).catch(() => {}));
  const write = h.client.rpc('vm', 'session.seen', { id: 'chat' }, 20000).catch(() => {});
  const other = h.client.rpc('laptop', 'session.commands', { id: 'x' }, 20000).catch(() => {});
  await h.advance(50);
  // Only the page, the write and another machine's read are on the link.
  assert.deepEqual(sent().slice(from), ['session.events', 'session.seen', 'session.commands']);
  h.sockets[0].message({ t: 'rpcResult', id: pageFrame.id, ok: true, result: { events: [], last: 0 } });
  await page; await h.advance(10);
  assert.deepEqual(sent().slice(from + 3).sort(), ['git.status', 'model.list', 'session.commands', 'session.list', 'usage.limits']);
  // With the page in, nothing waits any more.
  const later = sent().length;
  void h.client.rpc('vm', 'model.list', { id: 'chat' }, 20000).catch(() => {});
  assert.equal(sent().length, later + 1);
  void beside; void write; void other;
  h.client.close();
});

test('on a link too slow for the first page, the reads beside it go after four seconds', async () => {
  // The page arrives by no route at all here, also not the backup read.
  const h = harness({ delays: { 'https://good/api/read': Infinity } }); h.start(); await h.advance(200);
  const sent = () => h.sockets[0].frames.filter(f => f.t === 'rpc').map(f => f.method);
  void h.client.rpc('vm', 'session.events', { id: 'chat', tail: 200 }, 20000).catch(() => {});
  void h.client.rpc('vm', 'session.commands', { id: 'chat' }, 20000).catch(() => {});
  await h.advance(3900);
  assert.ok(!sent().includes('session.commands'));
  await h.advance(200);
  assert.ok(sent().includes('session.commands'));
  // A page read that continues an open chat is not a first page.
  const before = sent().length;
  void h.client.rpc('vm', 'session.events', { id: 'chat', since: 5 }, 20000).catch(() => {});
  void h.client.rpc('vm', 'model.list', { id: 'chat' }, 20000).catch(() => {});
  assert.deepEqual(sent().slice(before), ['session.events', 'model.list']);
  h.client.close();
});

test('the @ list comes from the chat list the device holds, with no request', async () => {
  const h = harness(); h.start(); await h.advance(200);
  const lists = () => h.sockets[0].frames.filter(f => f.t === 'rpc' && f.method === 'session.list');
  // Nothing held yet: ask once, as the sidebar does.
  const first = h.client.sessionsHeld('vm');
  await h.advance(5);
  assert.equal(lists().length, 1);
  assert.deepEqual(JSON.parse(JSON.stringify(lists()[0].params)), { includeDetected: true });
  h.sockets[0].message({ t: 'rpcResult', id: lists()[0].id, ok: true, result: { digest: 'd1', sessions: [{ id: 'a', title: 'One' }] } });
  assert.deepEqual(JSON.parse(JSON.stringify((await first).sessions)), [{ id: 'a', title: 'One' }]);
  const again = await h.client.sessionsHeld('vm');
  assert.deepEqual(JSON.parse(JSON.stringify(again.sessions)), [{ id: 'a', title: 'One' }]);
  assert.equal(lists().length, 1);
  h.client.close();
});

test('a message to a removed chat ends as a failure, and Retry sends it once under a new number', async () => {
  const h = harness({ delays: { 'https://good/api/action': Infinity } }); h.start(); await h.advance(200);
  const actionId = 'c'.repeat(32);
  const done = h.client.input('pc', { id: 'chat', data: 'keep me' }, 120000, actionId).catch(error => error);
  await h.advance(10);
  const first = h.sockets[0].frames.find(frame => frame.method === 'session.deliver');
  h.sockets[0].message({ t: 'rpcResult', id: first.id, ok: false, error: { message: 'unknown session: chat' } });
  // The web backup for the same send is still waiting; let it run out.
  await h.advance(11000);
  const error = await done;
  assert.equal(error.deliveryRejected, true);
  assert.equal(h.client.pendingActions().length, 0);
  assert.equal(h.client.failedActions().length, 1);
  assert.equal(h.client.holdsDelivery('pc', 'chat'), true, 'failed words still belong to the chat');
  assert.equal(h.client.holdsDelivery('pc', 'other'), false);
  const sent = h.sockets[0].frames.filter(frame => frame.method === 'session.deliver').length;
  const retry = h.client.retryFailedAction(actionId);
  await h.advance(10);
  assert.equal(h.client.failedActions().length, 0);
  assert.equal(h.client.pendingActions().length, 1, 'the new send is saved before it goes');
  const frames = h.sockets[0].frames.filter(frame => frame.method === 'session.deliver');
  assert.equal(frames.length, sent + 1);
  const again = frames.at(-1);
  assert.notEqual(again.params.messageId, actionId);
  assert.equal(again.params.data, 'keep me');
  h.sockets[0].message({ t: 'rpcResult', id: again.id, ok: true, result: { ok: true, delivery: { messageId: again.params.messageId, state: 'done', accepted: true } } });
  await retry;
  assert.equal(h.client.holdsDelivery('pc', 'chat'), false);
  h.client.close();
});

test('resuming every unconfirmed send skips machines that are offline', async () => {
  const h = harness({ delays: { 'https://good/api/action': Infinity } }); h.start(); await h.advance(200);
  for (const [env, letter] of [['pc', 'd'], ['away', 'e']]) {
    const actionId = letter.repeat(32);
    h.client.saveAction({ env, method: 'session.deliver', actionId, started: true, savedAt: 1,
      params: { id: 'chat', data: 'later', messageId: actionId } });
  }
  void h.client.resumeAllActions(env => env === 'pc');
  await h.advance(10);
  const checks = h.sockets[0].frames.filter(frame => frame.method === 'session.action-status');
  assert.deepEqual(checks.map(frame => frame.env), ['pc'], 'a saved send asks for its receipt before it sends again');
  h.client.close();
});

test('Send after a missing check reuses the number of a delayed request', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { InputDelivery } = await import('../packages/connect/src/input-delivery.js');
  const dir = mkdtempSync(join(tmpdir(), 'helm-delayed-send-'));
  let writes = 0;
  const sessions = {
    get: () => ({ driver: 'fake' }),
    async input(id, data, { turnId }) {
      assert.equal(ledger.claim(id, turnId), true);
      assert.equal(ledger.sent(id, turnId), true);
      writes++;
    },
  };
  const ledger = new InputDelivery(sessions, { dir });
  t.after(() => { ledger.stop(); rmSync(dir, { recursive: true, force: true }); });
  const h = harness({ delays: { 'https://good/api/action': Infinity } }); h.start(); await h.advance(200);
  t.after(() => h.client.close());
  const id = 'e'.repeat(32);
  const original = { id: 'chat', data: 'Keep these words', messageId: id };
  h.client.saveAction({ env: 'pc', method: 'session.deliver', started: true, actionId: id, params: original });
  const checking = h.client.resumeActions('pc', 'chat', true);
  await h.advance(10);
  const socket = h.sockets[0];
  const read = socket.frames.find(frame => frame.method === 'session.action-status');
  assert.equal(read.params.check, true);
  socket.message({ t: 'rpcResult', id: read.id, ok: true, result: await ledger.check(id) });
  await h.advance(20);
  assert.equal(socket.frames.some(frame => frame.method === 'session.deliver'), false);
  await checking;
  assert.equal(h.client.failedActions()[0].failure.code, 'delivery_not_found');
  const send = h.client.retryFailedAction(id);
  await h.advance(20);
  const write = socket.frames.find(frame => frame.method === 'session.deliver');
  assert.equal(write.params.data, 'Keep these words');
  const [result] = await Promise.all([ledger.deliver(write.params), ledger.deliver(original)]);
  assert.equal(writes, 1, 'both requests reach the server, but only one writes to the agent');
  assert.equal(write.params.messageId, id);
  socket.message({ t: 'rpcResult', id: write.id, ok: true, result });
  await send;
  assert.equal(h.client.pendingActions()[0].delivery.state, 'sent');
  assert.equal(h.client.failedActions().length, 0);
});

test('managed sends use one receipt rule through all delivery paths', { timeout: 20000 }, async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { InputDelivery } = await import('../packages/connect/src/input-delivery.js');
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { savedChatSummary } = await import('../packages/connect/src/session-text.js');
  const { launchAccount } = await import('../packages/connect/src/session-launch.js');

  for (const path of ['browser', 'two tabs', 'server', 'restart', 'reconnect', 'account fallback',
    'fresh-chat fallback', 'folder change', 'older machine', 'early reject']) {
    await t.test(path, async row => {
      const dir = mkdtempSync(join(tmpdir(), 'helm-delivery-path-'));
      row.after(() => rmSync(dir, { recursive: true, force: true }));
      const messageId = 'c'.repeat(32), id = 'chat', data = 'Same words';
      let writes = 0, ticket, account, originalText, prepared;
      let resume;
      const sessions = {
        get: () => ({ driver: 'fake' }),
        async input(chat, text, options) {
          ticket = options.turnId;
          const server = this.inputDelivery;
          assert.equal(server.claim(chat, ticket), true);
          if (path === 'restart' && !resume) {
            prepared();
            await new Promise(resolve => { resume = resolve; });
            assert.equal(server.sent(chat, ticket), false, 'the old lease cannot send after restart');
            return;
          }
          if (path === 'account fallback') {
            const wanted = { id: 'test-work', engine: 'codex', cmd: 'codex', env: { CODEX_HOME: join(dir, 'work') } };
            const backup = { ...wanted, id: 'test-backup', env: { CODEX_HOME: join(dir, 'backup') } };
            const signIn = new Map([[wanted.id, 'unauthenticated'], [backup.id, 'authenticated']]);
            account = launchAccount(wanted, [backup], signIn, () => []).profile.id;
          }
          if (path === 'fresh-chat fallback') {
            originalText = savedChatSummary([{ type: 'turn.start', seq: 1, turnId: 'agent-history',
              ownerText: text, text: 'Old context\n\nCurrent user request:\n' + text }], 1);
          }
          assert.equal(server.sent(chat, ticket), true);
          writes++;
          server.bind(chat, ticket, 'agent-turn');
          if (path === 'early reject') server.finish(chat, 'agent-turn', 'The agent refused this message.');
          return { ok: true };
        },
        async checkInputDelivery(chat, input, record) {
          if (path === 'reconnect') {
            assert.equal(record.providerTurnId, 'agent-turn');
            assert.equal(input, ticket);
            this.inputDelivery.accept(chat, input, record.providerTurnId);
            this.inputDelivery.finish(chat, record.providerTurnId);
          }
        },
      };
      let ledger = new InputDelivery(sessions, { dir });
      const request = { id, data, messageId };
      const h = harness({ delays: { 'https://good/api/action': Infinity } });
      h.start(); await h.advance(200);
      row.after(() => h.client.close());
      const send = h.client.input('pc', { id, data }, 20000, messageId);
      void send.catch(() => {});
      await h.advance(20);
      const frame = h.sockets[0].frames.find(frame => frame.method === 'session.deliver');
      assert.equal(frame.params.messageId, messageId);
      const receive = () => ledger.deliver(request, 'phone');
      const response = result => h.sockets[0].message({ t: 'rpcResult', id: frame.id, ok: true, result });
      const stateEvent = delivery => h.sockets[0].message({ t: 'event', kind: 'session.delivery', env: 'pc', payload: { id, delivery } });
      let other;

      if (path === 'folder change') {
        let canStart = false;
        const starter = new StartReceipts({
          get() { throw new Error('No existing chat'); },
          async start({ reservedSessionId }) {
            if (!canStart) throw Object.assign(new Error('Folder missing'), { code: 'chat_folder_missing', startRetrySafe: true });
            return { id: reservedSessionId };
          },
        }, join(dir, 'starts'));
        const startId = 'd'.repeat(32), replacementId = 'e'.repeat(32);
        await assert.rejects(starter.start({ startId, cwd: '/before' }, 'phone'), { code: 'chat_folder_missing' });
        assert.equal(starter.replace(startId, replacementId, 'phone').ok, true);
        canStart = true;
        await assert.rejects(starter.start({ startId, cwd: '/before' }, 'phone'), { code: 'start_replaced' });
        await starter.start({ startId: replacementId, cwd: '/after' }, 'phone');
      }
      if (path === 'older machine') {
        response({ ok: true });
        assert.equal((await send).delivery.state, 'sent');
        assert.equal(h.client.pendingActions().length, 1);
        await h.advance(50);
        const checking = h.client.resumeActions('pc', id, true);
        await h.advance(20);
        const probe = h.sockets[0].frames.find(frame => frame.method === 'session.action-status');
        assert.equal(probe.params.actionId, messageId);
        h.sockets[0].message({ t: 'rpcResult', id: probe.id, ok: true, result: { state: 'done', result: { ok: true } } });
        await checking;
        assert.equal(h.client.pendingActions().length, 1);
        assert.equal(h.sockets[0].frames.filter(frame => frame.method === 'session.deliver').length, 1);
        return;
      }
      if (path === 'early reject') {
        await assert.rejects(receive(), { code: 'delivery_failed' });
        stateEvent(ledger.status(messageId, 'phone').delivery);
        assert.equal(h.client.failedActions().length, 1);
        assert.equal(ledger.status(messageId, 'phone').delivery.accepted, false);
        await assert.rejects(receive(), { code: 'delivery_failed' });
        assert.equal(writes, 1);
        return;
      }
      if (path === 'restart') {
        const claimed = new Promise(resolve => { prepared = resolve; });
        const interrupted = receive();
        await claimed;
        assert.equal(ledger.status(messageId, 'phone').delivery.state, 'claimed');
        ledger.stop();
        const release = resume;
        ledger = new InputDelivery(sessions, { dir });
        ledger.resume();
        release();
        await assert.rejects(interrupted, { code: 'delivery_pending' });
        response(await receive());
      } else if (path === 'two tabs') {
        other = harness({ delays: { 'https://good/api/action': Infinity } });
        other.start(); await other.advance(200);
        row.after(() => other.client.close());
        const retried = other.client.input('pc', { id, data }, 20000, messageId);
        await other.advance(20);
        const otherFrame = other.sockets[0].frames.find(frame => frame.method === 'session.deliver');
        assert.equal(otherFrame.params.messageId, messageId);
        const first = receive(), second = ledger.deliver(otherFrame.params, 'phone');
        const [left, right] = await Promise.all([first, second]);
        assert.deepEqual(left.delivery, right.delivery);
        response(left);
        other.sockets[0].message({ t: 'rpcResult', id: otherFrame.id, ok: true, result: right });
        assert.equal((await retried).delivery.accepted, false);
      } else {
        response(await receive());
      }
      assert.equal((await send).delivery.accepted, false);
      assert.equal(h.client.pendingActions().length, 1);
      assert.equal(ledger.accept(id, 'different-message', 'agent-turn'), null);
      assert.equal(ledger.accept(id, ticket, 'another-agent-turn'), null);
      stateEvent({ messageId: 'f'.repeat(32), state: 'accepted', accepted: true, revision: 10 });
      assert.equal(h.client.pendingActions().length, 1);
      if (path === 'reconnect') await ledger.check(messageId, 'phone');
      else {
        assert.equal(ledger.accept(id, ticket, 'agent-turn').accepted, true);
        ledger.finish(id, 'agent-turn');
      }
      const result = await receive();
      assert.equal(result.delivery.state, 'done');
      assert.equal(result.delivery.messageId, messageId);
      assert.equal(writes, 1);
      stateEvent(result.delivery);
      assert.equal(h.client.pendingActions().length, 0);
      if (other) {
        other.sockets[0].message({ t: 'event', kind: 'session.delivery', env: 'pc', payload: { id, delivery: result.delivery } });
        assert.equal(other.client.pendingActions().length, 0);
      }
      if (path === 'account fallback') assert.equal(account, 'test-backup');
      if (path === 'fresh-chat fallback') assert.equal(originalText, 'Owner: Same words');
    });
  }
});
