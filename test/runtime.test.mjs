import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Herdr } from '../packages/connect/src/herdr.js';
import { HerdrRuntime } from '../packages/connect/src/runtime/herdr-runtime.js';

// herdr subscriptions are requested with dotted names (`pane.closed`) but the
// events themselves arrive with underscores (`pane_closed`). Checking the
// dotted form dropped every agent-status event, which is how "the phone knows
// an agent is blocked" - the whole point of helm - silently stopped working.
test('delivered herdr events (underscore names) translate to runtime events', () => {
  const stub = new EventEmitter();
  const rt = new HerdrRuntime({ herdr: stub });
  const got = [];
  rt.on('status', (e) => got.push(['status', e]));
  rt.on('closed', (e) => got.push(['closed', e]));

  stub.emit('event', {
    event: 'pane_agent_status_changed',
    data: { pane_id: 'w1:p1', agent_status: 'blocked', agent: 'claude' },
  });
  // The safety net for panes helm did not start: pane_updated carries PaneInfo.
  stub.emit('event', {
    event: 'pane_updated',
    data: { pane: { pane_id: 'w1:p2', agent_status: 'working' } },
  });
  stub.emit('event', { event: 'pane_closed', data: { pane_id: 'w1:p1' } });
  stub.emit('event', { event: 'pane_exited', data: { pane_id: 'w1:p3' } });
  // Closing a workspace does not deliver pane_closed for its panes.
  stub.emit('event', { event: 'workspace_closed', data: { workspace_id: 'w1' } });
  // Noise must be ignored, not crash the daemon.
  stub.emit('event', { event: 'pane_focused', data: { pane_id: 'w1:p1' } });
  stub.emit('event', { event: 'pane_updated', data: { pane: { pane_id: 'w1:p9' } } });

  assert.deepEqual(got, [
    ['status', { paneId: 'w1:p1', status: 'blocked', agent: 'claude' }],
    ['status', { paneId: 'w1:p2', status: 'working', agent: undefined }],
    ['closed', { paneId: 'w1:p1' }],
    ['closed', { paneId: 'w1:p3' }],
    ['closed', { workspaceId: 'w1' }],
  ]);
});

test('one subscription covers all panes and keeps events during a socket change', async t => {
  const root = mkdtempSync(join(tmpdir(), 'helm-herdr-events-'));
  const path = join(root, 'herdr.sock');
  const requests = new EventEmitter();
  const sockets = new Set();
  const send = (socket, body) => socket.write(JSON.stringify(body) + '\n');
  const server = createServer(socket => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.once('data', (data) => requests.emit('request', socket, JSON.parse(String(data))));
  });
  server.listen(path);
  await once(server, 'listening');
  const client = new Herdr({ socketPath: path });
  t.after(async () => {
    client.close();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  const timeout = AbortSignal.timeout(4000);
  const acknowledge = (socket) => send(socket, { result: { type: 'subscription_started' } });
  const got = [];
  client.on('event', body => got.push(body.data.label));
  const event = (label, pane_id = 'w:p1') => ({ event: 'pane_agent_status_changed', data: { pane_id, label } });

  const first = once(requests, 'request', { signal: timeout });
  client.startEvents();
  client.watchPane('w:p1');
  const [old, before] = await first;
  assert.equal(before.params.subscriptions.filter(s => s.pane_id === 'w:p1').length, 2);
  const ready = once(client, 'events:open', { signal: timeout });
  acknowledge(old);
  await ready;

  const changed = once(requests, 'request', { signal: timeout });
  client.watchPane('w:p2');
  const [replacement, after] = await changed;
  assert.deepEqual(after.params.subscriptions.filter(s => s.pane_id).map(s => s.pane_id), ['w:p1', 'w:p1', 'w:p2', 'w:p2']);

  const during = once(client, 'event', { signal: timeout });
  send(old, event('before ready'));
  await during;
  assert.deepEqual(got, ['before ready']);
  const oldClosed = once(old, 'close', { signal: timeout });
  acknowledge(replacement);
  send(replacement, event('same update'));
  send(replacement, event('new pane', 'w:p2'));
  send(old, event('same update'));
  send(old, event('old only'));
  await oldClosed;
  assert.equal(sockets.size, 1);
  assert.deepEqual(got, ['before ready', 'same update', 'old only', 'new pane']);
});

test('pane close, workspace close and a new pane list release stale subscriptions', async () => {
  const stub = new EventEmitter();
  const watched = new Set();
  stub.watchPane = id => watched.add(id);
  stub.unwatchPane = id => watched.delete(id);
  let listed = false;
  stub.call = async (name) => {
    if (!listed) throw new Error('server restarting');
    return name === 'pane.list' ? { panes: [{ pane_id: 'live', workspace_id: 'w1' }] } : { agents: [] };
  };
  const rt = new HerdrRuntime({ herdr: stub });
  rt.watch({ paneId: 'live', workspaceId: 'w1' });
  rt.watch({ paneId: 'gone-after-restart', workspaceId: 'w2' });
  rt.watch({ paneId: 'exited', workspaceId: 'w1' });
  rt.watch({ paneId: 'workspace-pane', workspaceId: 'w3' });
  stub.emit('event', { event: 'pane_exited', data: { pane_id: 'exited' } });
  stub.emit('event', { event: 'workspace_closed', data: { workspace_id: 'w3' } });
  await rt.listLive({ fresh: true });
  assert.deepEqual([...watched], ['live', 'gone-after-restart']);
  listed = true;
  stub.emit('events:error', { code: 'pane_not_found' });
  await rt.listLive({ fresh: true });
  assert.deepEqual([...watched], ['live']);
});

test('a machine without Herdr can start and list its own chats', async t => {
  const { startRuntime } = await import('../packages/connect/src/runtime/index.js');
  const env = process.env;
  process.env = { ...env, PATH: '' };
  delete process.env.HELM_RUNTIME;
  delete process.env.HELM_HERDR_BIN;
  let runtime;
  try {
    ({ runtime } = await startRuntime());
    process.env.HELM_HERDR_BIN = '/missing/old-herdr-bin';
    const fallback = await startRuntime();
    assert.equal(fallback.info.name, 'helm');
    fallback.runtime.stop();
    await assert.rejects(startRuntime('herdr'), /not found/);
  }
  finally { process.env = env; }
  t.after(() => runtime.stop());
  assert.equal(runtime.capabilities.panes, false);
  assert.equal((await runtime.listLive()).size, 0);
  await assert.rejects(runtime.sendText({ paneId: 'old' }, 'hello'), /no longer connected/);
});
