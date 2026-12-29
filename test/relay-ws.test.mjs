import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter, once } from 'node:events';

const root = mkdtempSync(join(tmpdir(), 'helm-relay-ws-'));
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite') });
const { createWsLayer } = await import('../apps/relay/src/ws.js');
const { db, q } = await import('../apps/relay/src/db.js');
const { hasActiveTransfers } = await import('../packages/protocol/transfer-activity.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

function socket() {
  return { readyState: 1, sent: [], send(raw) { this.sent.push(JSON.parse(raw)); } };
}

test('a repeated tunnel id closes both ends and releases its first route', t => {
  const layer = createWsLayer(); t.after(() => layer.stop());
  const source = socket(), target = socket();
  layer.online.set('target', target);
  const open = { t: 'tunnel.open', sid: 'copy', env: 'target' };
  layer.routeTunnel(source, open);
  const firstSid = target.sent[0].sid;
  assert.equal(hasActiveTransfers(), true);
  layer.routeTunnel(source, open);
  assert.deepEqual(target.sent.at(-1), { t: 'tunnel.close', sid: firstSid, reason: 'duplicate stream id' });
  assert.equal(source.sent.at(-1).t, 'tunnel.close');
  assert.equal(source.sidMap.size, 0);
  assert.equal(source.tunnelSids.size, 0);
  assert.equal(target.tunnelSids.size, 0);
  assert.equal(hasActiveTransfers(), false);

  layer.routeTunnel(source, open);
  const nextSid = target.sent.at(-1).sid;
  layer.routeTunnel(target, { t: 'tunnel.close', sid: firstSid });
  assert.equal(source.sidMap.get('copy'), nextSid, 'late close cannot remove the next stream');
  layer.routeTunnel(source, { t: 'tunnel.close', sid: 'copy' });
  assert.equal(hasActiveTransfers(), false);
});

test('a partial machine upload gets proof of receipt before its full message arrives', async t => {
  const { WebSocket, WebSocketServer } = await import('ws');
  const { once } = await import('node:events');
  let checkProgress;
  const interval = globalThis.setInterval;
  t.mock.method(globalThis, 'setInterval', (fn, ms, ...args) => {
    if (ms === 5000) { checkProgress = fn; return { unref() {} }; }
    return interval(fn, ms, ...args);
  });
  const layer = createWsLayer(); t.after(() => layer.stop());
  const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(server, 'listening');
  const connected = once(server, 'connection');
  const client = new WebSocket(`ws://127.0.0.1:${server.address().port}`);
  const [peer] = await connected;
  await once(client, 'open');
  t.after(async () => { client.terminate(); peer.terminate(); await new Promise(resolve => server.close(resolve)); });
  peer.progressBytes = peer._socket.bytesRead;
  peer.isAlive = false;
  layer.online.set('machine', peer);
  let complete = false;
  peer.on('message', () => { complete = true; });
  const received = once(peer._socket, 'data');
  client.send('{"t":"large",', { fin: false }); await received;
  const proof = once(client, 'ping');
  checkProgress(); await proof;
  assert.equal(complete, false);
  assert.equal(peer.isAlive, true);
  peer.isAlive = false;
  checkProgress();
  assert.equal(peer.isAlive, false, 'a stopped upload does not extend liveness');
  const finished = once(peer, 'message');
  client.send('"done":true}', { fin: true }); await finished;
  assert.equal(complete, true);
});

async function hubFixture(t) {
  const { default: WebSocket } = await import('ws');
  const { createServer } = await import('node:http');
  const N = await import('../packages/protocol/network.js');
  const net = N.createNetwork({ name: 'hub' });
  for (const id of ['m1', 'm2', 'otherhub']) net.machines[id] = { id, name: id, endpoints: [] };
  N.saveNetwork(net);
  const layer = createWsLayer();
  const server = createServer();
  server.on('upgrade', (req, socket, head) => {
    const query = new URL(req.url, 'http://hub').searchParams;
    const env = query.get('env');
    const auth = env ? { role: 'env', env: net.machines[env], info: {} } : { role: 'client', sub: net.self, machine: query.has('machine') };
    layer.wss.handleUpgrade(req, socket, head, ws => layer.wss.emit('connection', ws, req, auth));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const sockets = [];
  t.after(async () => {
    for (const ws of sockets) ws.terminate();
    layer.stop();
    await new Promise(resolve => server.close(resolve));
  });
  const open = async (query) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?${query}`);
    sockets.push(ws);
    const frames = [];
    ws.on('message', raw => frames.push(JSON.parse(raw)));
    await new Promise((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    const until = async (match) => {
      while (!frames.some(match)) await new Promise(resolve => setImmediate(resolve));
      return frames.find(match);
    };
    // Frames are ordered: once this pong is back, everything sent before it is here.
    const settled = async () => {
      const seen = frames.filter(frame => frame.t === 'pong').length;
      ws.send(JSON.stringify({ t: 'ping' }));
      await until(() => frames.filter(frame => frame.t === 'pong').length > seen);
    };
    const send = frame => ws.send(JSON.stringify(frame));
    await until(frame => frame.t === 'welcome');
    return { ws, frames, until, settled, send };
  };
  return { layer, open, net };
}

test('a stalled machine receives one queued frame at a time', { timeout: 10000 }, async t => {
  const { layer, open, net } = await hubFixture(t);
  const target = await open('env=m1');
  const worker = await open('env=m2');
  const source = await open('machine=1');
  const ids = ['1', '2', '3'].map(n => n.padStart(24, '0'));
  const receiptId = '4'.padStart(24, '0');
  t.after(() => { for (const id of [...ids, receiptId]) db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id); });
  const serverSocket = layer.online.get('m1');
  const realSend = serverSocket.send.bind(serverSocket);
  const writes = [], changed = new EventEmitter();
  serverSocket.send = (raw, ...args) => {
    const frame = JSON.parse(raw);
    if (frame.t !== 'handoff.job' && frame.t !== 'handoff.complete') return realSend(raw, ...args);
    writes.push({ raw, args, frame }); changed.emit('write');
  };
  const waitWrites = async count => { while (writes.length < count) await once(changed, 'write'); };
  const submit = async (id, number) => {
    source.send({ t: 'rpc', id: `submit-${number}`, method: 'dispatch.submit',
      params: { targetMachineId: 'm1', params: { handoffId: id, sourceMachineId: net.self,
        targetMachineId: 'm1', snapshotDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) } } });
    const answer = await source.until(frame => frame.t === 'rpcResult' && frame.id === `submit-${number}`);
    assert.equal(answer.ok, true);
  };
  await submit(ids[0], 1);
  await waitWrites(1);
  await submit(ids[1], 2);
  // A clock change can put new work before the current scan cursor.
  const earlier = { handoffId: ids[2], sourceMachineId: net.self, targetMachineId: 'm1',
    snapshotDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) };
  q.handoffInsert.run(ids[2], net.self, 'm1', earlier.snapshotDigest, JSON.stringify(earlier), Date.now() - 1000, Date.now());
  await submit(ids[2], 3);
  q.handoffInsert.run(receiptId, 'm1', 'm2', 'a'.repeat(64), JSON.stringify({ parent: { sessionId: 'parent' } }), Date.now(), Date.now());
  worker.send({ t: 'handoff.result', handoffId: receiptId, ok: true,
    receipt: { sessionId: 'child', folder: '/work', digest: 'b'.repeat(64) } });
  await worker.settled();
  assert.equal(writes.length, 1, 'new requests must not send while the first callback is held');
  assert.equal(q.handoffGet.get(ids[0]).status, 'queued');
  for (let i = 0; i < 4; i++) {
    await waitWrites(i + 1);
    const { raw, args } = writes[i];
    assert.equal(typeof args.at(-1), 'function', 'wait for the socket send callback');
    realSend(raw, ...args);
  }
  await target.until(frame => frame.t === 'handoff.complete' && frame.handoffId === receiptId);
  for (const id of ids) await target.until(frame => frame.t === 'handoff.job' && frame.handoffId === id);
});

test('a disconnected stalled machine gets its unsent jobs after reconnect', { timeout: 10000 }, async t => {
  const { layer, open, net } = await hubFixture(t);
  const target = await open('env=m1');
  const source = await open('machine=1');
  const ids = ['5', '6'].map(n => n.padStart(24, '0'));
  t.after(() => { for (const id of ids) db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id); });
  const serverSocket = layer.online.get('m1');
  const realSend = serverSocket.send.bind(serverSocket);
  const writes = [];
  serverSocket.send = (raw, ...args) => {
    const frame = JSON.parse(raw);
    if (frame.t !== 'handoff.job') return realSend(raw, ...args);
    writes.push({ frame, args });
  };
  for (const [i, id] of ids.entries()) {
    source.send({ t: 'rpc', id: `disconnect-${i}`, method: 'dispatch.submit',
      params: { targetMachineId: 'm1', params: { handoffId: id, sourceMachineId: net.self,
        targetMachineId: 'm1', snapshotDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) } } });
    await source.until(frame => frame.t === 'rpcResult' && frame.id === `disconnect-${i}`);
  }
  assert.equal(writes.length, 1);
  const closed = once(serverSocket, 'close'); target.ws.terminate(); await closed;
  writes[0].args.at(-1)?.();
  const replacement = await open('env=m1');
  for (const id of ids) await replacement.until(frame => frame.t === 'handoff.job' && frame.handoffId === id);
  assert.equal(writes.length, 1, 'a late callback cannot restart the old socket');
});

test('a fast answer is not overwritten by a later send callback', { timeout: 10000 }, async t => {
  const { layer, open, net } = await hubFixture(t);
  const target = await open('env=m1');
  const source = await open('machine=1');
  const id = '7'.padStart(24, '0');
  t.after(() => db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id));
  const serverSocket = layer.online.get('m1');
  const realSend = serverSocket.send.bind(serverSocket);
  let sent;
  serverSocket.send = (raw, ...args) => {
    if (JSON.parse(raw).t !== 'handoff.job') return realSend(raw, ...args);
    sent = args.at(-1);
    realSend(raw);
  };
  source.send({ t: 'rpc', id: 'fast-answer', method: 'dispatch.submit',
    params: { targetMachineId: 'm1', params: { handoffId: id, sourceMachineId: net.self,
      targetMachineId: 'm1', snapshotDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64) } } });
  await target.until(frame => frame.t === 'handoff.job' && frame.handoffId === id);
  target.send({ t: 'handoff.result', handoffId: id, ok: true,
    receipt: { sessionId: 'child', folder: '/work', digest: 'b'.repeat(64) } });
  await target.settled();
  assert.equal(q.handoffGet.get(id).status, 'running');
  assert.equal(typeof sent, 'function');
  sent();
  await target.settled();
  assert.equal(q.handoffGet.get(id).status, 'running');
});

test('a chunked handoff waits for each piece to be sent', { timeout: 10000 }, async t => {
  const { layer, open, net } = await hubFixture(t);
  const target = await open('env=m1');
  const source = await open('machine=1');
  const id = '8'.padStart(24, '0');
  t.after(() => db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id));
  const serverSocket = layer.online.get('m1');
  serverSocket.lanes = true;
  const realSend = serverSocket.send.bind(serverSocket);
  const writes = [], changed = new EventEmitter();
  let sentUpTo = 0;
  // A piece held here is still in the socket's buffer.
  Object.defineProperty(serverSocket, 'bufferedAmount',
    { get: () => writes.slice(sentUpTo).reduce((sum, write) => sum + write.raw.length, 0) });
  serverSocket.send = (raw, ...args) => {
    const frame = JSON.parse(raw);
    if (frame.t !== 'dc-chunk') return realSend(raw, ...args);
    writes.push({ raw, args, frame }); changed.emit('write');
  };
  source.send({ t: 'rpc', id: 'chunked-job', method: 'dispatch.submit',
    params: { targetMachineId: 'm1', params: { handoffId: id, sourceMachineId: net.self,
      targetMachineId: 'm1', snapshotDigest: 'a'.repeat(64), requestDigest: 'b'.repeat(64), pad: 'x'.repeat(50000) } } });
  await source.until(frame => frame.t === 'rpcResult' && frame.id === 'chunked-job');
  assert.equal(writes.length, 1);
  const count = writes[0].frame.n;
  assert.ok(count > 1);
  for (let i = 0; i < count; i++) {
    while (writes.length <= i) await once(changed, 'write');
    assert.equal(writes.length, i + 1);
    assert.equal(writes[i].frame.i, i);
    sentUpTo = i + 1;
    realSend(writes[i].raw, ...writes[i].args);
  }
  await target.until(frame => frame.t === 'dc-chunk' && frame.i === count - 1);
  const pieces = target.frames.filter(frame => frame.t === 'dc-chunk');
  assert.equal(JSON.parse(pieces.map(piece => piece.data).join('')).handoffId, id);
});

test('a reconnecting machine receives every waiting job', { timeout: 10000 }, async t => {
  const { open } = await hubFixture(t);
  const ids = [];
  t.after(() => { for (const id of ids) db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id); });
  const base = Date.now();
  for (let i = 0; i < 105; i++) {
    const id = i.toString(16).padStart(24, '0'); ids.push(id);
    const payload = JSON.stringify({ parent: { sessionId: 'parent' }, title: `task ${i}` });
    q.handoffInsert.run(id, 'm2', 'm1', 'a'.repeat(64), payload, base + i, base + i);
    if (i < 100) q.handoffDelivered.run(base + i, id);
  }
  const target = await open('env=m1');
  await target.until(frame => frame.t === 'handoff.job' && frame.handoffId === ids.at(-1));
  assert.deepEqual(new Set(target.frames.filter(f => f.t === 'handoff.job').map(f => f.handoffId)), new Set(ids));
});

test('a reconnecting source receives every saved receipt', { timeout: 10000 }, async t => {
  const { open } = await hubFixture(t);
  const ids = [];
  t.after(() => { for (const id of ids) db.prepare('DELETE FROM handoff_queue WHERE id = ?').run(id); });
  const base = Date.now();
  for (let i = 0; i < 105; i++) {
    const id = i.toString(16).padStart(24, '0'); ids.push(id);
    q.handoffInsert.run(id, 'm2', 'm1', 'a'.repeat(64), JSON.stringify({ parent: { sessionId: 'parent' } }), base + i, base + i);
    q.handoffRunning.run(JSON.stringify({ sessionId: `child-${i}`, folder: '/work', digest: 'b'.repeat(64) }), base + i, id);
  }
  const source = await open('env=m2');
  await source.until(frame => frame.t === 'handoff.complete' && frame.handoffId === ids.at(-1));
  assert.deepEqual(new Set(source.frames.filter(f => f.t === 'handoff.complete').map(f => f.handoffId)), new Set(ids));
});

const joinPieces = pieces => JSON.parse(pieces.map(piece => piece.data).join(''));

test('a client that asks gets large frames as ordered pieces; other clients get them whole', async t => {
  const { open } = await hubFixture(t);
  const machine = await open('env=m1');
  const chunked = await open('chunks=1');
  const whole = await open('');
  assert.equal(chunked.frames[0].chunks, 1, 'the welcome says pieces will come');
  assert.equal('chunks' in whole.frames[0], false);
  for (const client of [chunked, whole]) { client.send({ t: 'subscribe', env: 'm1' }); await client.settled(); }

  chunked.send({ t: 'rpc', id: 'r1', env: 'm1', method: 'session.events', params: {} });
  const asked = await machine.until(frame => frame.t === 'rpc');
  machine.send({ t: 'rpcResult', id: asked.id, ok: true, result: 'x'.repeat(50_000) });
  await chunked.until(frame => frame.t === 'dc-chunk' && frame.i === frame.n - 1);
  const pieces = chunked.frames.filter(frame => frame.t === 'dc-chunk');
  assert.deepEqual(pieces.map(piece => piece.i), [0, 1, 2, 3]);
  assert.ok(pieces.every(piece => piece.rid === 'r1' && piece.gid === pieces[0].gid && piece.data.length <= 16_000));
  const reply = joinPieces(pieces);
  assert.equal(reply.t, 'rpcResult');
  assert.equal(reply.id, 'r1');
  assert.equal(reply.result.length, 50_000);

  machine.send({ t: 'event', kind: 'session.update', payload: { session: { id: 'c', title: 'y'.repeat(40_000) } } });
  const event = await whole.until(frame => frame.t === 'event');
  assert.equal(event.payload.session.title.length, 40_000, 'an old client still gets one whole frame');
  await chunked.until(frame => frame.t === 'dc-chunk' && frame.gid !== pieces[0].gid && frame.i === frame.n - 1);
  const eventPieces = chunked.frames.filter(frame => frame.t === 'dc-chunk' && frame.gid !== pieces[0].gid);
  assert.ok(eventPieces.every(piece => !('rid' in piece)), 'events name no request');
  assert.equal(joinPieces(eventPieces).payload.session.title.length, 40_000);
  machine.send({ t: 'event', kind: 'session.update', payload: { session: { id: 'small' } } });
  assert.equal((await chunked.until(frame => frame.t === 'event')).payload.session.id, 'small', 'small frames stay whole');
});

test('a photo that the app sends in pieces reaches the machine whole, and a ping passes between them', async t => {
  const { chunkText } = await import('../packages/protocol/frame-chunks.js');
  const { open } = await hubFixture(t);
  const machine = await open('env=m1');
  const app = await open('chunks=1&pieces=1');
  assert.equal(app.frames[0].pieces, 1);
  const pieces = chunkText(JSON.stringify({ t: 'rpc', id: 'p1', env: 'm1', method: 'session.deliver', params: { data: 'z'.repeat(40_000) } }), 'g1');
  app.send(JSON.parse(pieces[0]));
  app.send({ t: 'ping' });
  await app.until(frame => frame.t === 'pong');
  for (const piece of pieces.slice(1)) app.send(JSON.parse(piece));
  const asked = await machine.until(frame => frame.t === 'rpc');
  assert.equal(asked.params.data.length, 40_000);
});

test('a machine that asks (lanes=1) gets and sends pieces; an older machine gets whole frames', async t => {
  const { chunkText } = await import('../packages/protocol/frame-chunks.js');
  const { open } = await hubFixture(t);
  const machine = await open('env=m1&lanes=1');
  const old = await open('env=m2');
  const client = await open('');
  assert.equal(machine.frames[0].lanes, 1, 'the welcome says this hub joins pieces');
  assert.equal('lanes' in old.frames[0], false);
  for (const env of ['m1', 'm2']) client.send({ t: 'subscribe', env });
  await client.settled();

  client.send({ t: 'rpc', id: 'big', env: 'm1', method: 'session.events', params: { pad: 'x'.repeat(40_000) } });
  await machine.until(frame => frame.t === 'dc-chunk' && frame.i === frame.n - 1);
  const asked = joinPieces(machine.frames.filter(frame => frame.t === 'dc-chunk'));
  assert.equal(asked.t, 'rpc');
  assert.equal(asked.params.pad.length, 40_000);

  // The machine's large reply comes in pieces, with a small event between them.
  const reply = JSON.stringify({ t: 'rpcResult', id: asked.id, ok: true, result: 'y'.repeat(50_000) });
  const [first, ...rest] = chunkText(reply, 'g1', asked.id);
  machine.ws.send(first);
  machine.send({ t: 'event', kind: 'session.update', payload: { session: { id: 'small' } } });
  for (const piece of rest) machine.ws.send(piece);
  const result = await client.until(frame => frame.t === 'rpcResult' && frame.id === 'big');
  assert.equal(result.result.length, 50_000, 'an older client gets the reply whole');
  const kinds = client.frames.filter(frame => ['event', 'rpcResult'].includes(frame.t)).map(frame => frame.t);
  assert.deepEqual(kinds, ['event', 'rpcResult'], 'the small event did not wait for the large reply');
  assert.ok(client.frames.every(frame => frame.t !== 'dc-chunk'));

  client.send({ t: 'rpc', id: 'big2', env: 'm2', method: 'session.events', params: { pad: 'x'.repeat(40_000) } });
  const whole = await old.until(frame => frame.t === 'rpc');
  assert.equal(whole.params.pad.length, 40_000, 'an older machine gets the request whole');
  assert.ok(old.frames.every(frame => frame.t !== 'dc-chunk'));
});

test('a machine that asks hears whether a browser or another hub watches it', async t => {
  const { open } = await hubFixture(t);
  const machine = await open('env=m1&watched=1');
  const watched = () => machine.frames.filter(frame => frame.t === 'watched').map(frame => frame.on);
  await machine.until(frame => frame.t === 'watched');
  assert.deepEqual(watched(), [false], 'nobody watches a machine that just came');

  const browser = await open('');
  browser.send({ t: 'subscribe', env: 'm1' }); await browser.settled(); await machine.settled();
  assert.deepEqual(watched(), [false, true]);
  browser.send({ t: 'subscribe', env: 'm1' }); await browser.settled(); await machine.settled();
  assert.deepEqual(watched(), [false, true], 'no news, no frame');
  browser.send({ t: 'unsubscribe', env: 'm1' }); await browser.settled(); await machine.settled();
  assert.deepEqual(watched(), [false, true, false]);

  const otherHub = await open('env=otherhub');
  otherHub.send({ t: 'hubWatch', envs: ['m1'] }); await otherHub.settled(); await machine.settled();
  assert.deepEqual(watched(), [false, true, false, true], 'a distant browser behind another hub counts');
  otherHub.ws.close();
  await machine.until(() => watched().length === 5);
  assert.deepEqual(watched(), [false, true, false, true, false]);

  browser.send({ t: 'subscribe', env: 'm1' }); await browser.settled(); await machine.settled();
  browser.ws.close();
  await machine.until(() => watched().length === 7);
  assert.equal(watched().at(-1), false, 'a closed browser stops watching');

  const older = await open('env=m2');
  const viewer = await open('');
  viewer.send({ t: 'subscribe', env: 'm2' }); await viewer.settled(); await older.settled();
  assert.equal(older.frames.some(frame => frame.t === 'watched'), false, 'a machine that did not ask hears nothing new');
});

test('other hubs are asked only for machines that are not attached here', async t => {
  const { layer, open } = await hubFixture(t);
  const asked = [];
  layer.attachMesh({ watch: envs => asked.push([...envs]), machines: () => new Map(), forgetPeer() {} });
  const browser = await open('');
  browser.send({ t: 'subscribe', env: 'm1' }); await browser.settled();
  assert.deepEqual(asked.at(-1), ['m1']);
  const machine = await open('env=m1');
  await machine.settled();
  assert.deepEqual(asked.at(-1), [], 'its own socket brings its events');
  machine.ws.close();
  while (!asked.at(-1).includes('m1')) await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(asked.at(-1), ['m1'], 'other hubs are asked again once it leaves');
});
