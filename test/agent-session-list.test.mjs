import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A device that holds a chat list names its digest and gets only the chats
// that changed, so a phone does not download the whole list again each time
// one chat starts or ends.
const root = mkdtempSync(join(tmpdir(), 'helm-session-list-'));
process.env.HELM_DIR = join(root, 'helm');
process.env.HELM_NO_SERVICE = '1';
delete process.env.INVOCATION_ID;
test.after(() => rmSync(root, { recursive: true, force: true }));

const { Daemon } = await import('../packages/connect/src/agent.js');
const { M } = await import('@helm/protocol');
const N = await import('@helm/protocol/network');
N.forgetNetwork();
N.createNetwork({ name: 'listbox', port: 8998 });
const d = new Daemon({ name: 'listbox', port: 8998, advertiseLan: false });

let chats = [];
d.sessions = { list: async () => chats.map((s) => ({ ...s })) };

test('a held list gets only its changes, and an unknown one the full list', async () => {
  chats = [{ id: 'a', title: 'one', status: 'idle' }, { id: 'b', title: 'two', status: 'done' }];
  const full = await d.dispatch(M.SESSION_LIST, {});
  assert.deepEqual(full.sessions, chats);
  assert.equal(typeof full.digest, 'string');

  const same = await d.dispatch(M.SESSION_LIST, { have: full.digest });
  assert.deepEqual(same, { base: full.digest, digest: full.digest, unchanged: true });

  chats = [{ id: 'c', title: 'new', status: 'working' }, { id: 'a', title: 'one', status: 'working' }, { id: 'b', title: 'two', status: 'done' }];
  const delta = await d.dispatch(M.SESSION_LIST, { have: full.digest });
  assert.equal(delta.sessions, undefined);
  assert.equal(delta.base, full.digest);
  assert.deepEqual(delta.ids, ['c', 'a', 'b']);
  assert.deepEqual(delta.changed, [chats[0], chats[1]]);
  assert.notEqual(delta.digest, full.digest);

  chats = [{ id: 'a', title: 'one', status: 'working' }];
  const removed = await d.dispatch(M.SESSION_LIST, { have: delta.digest });
  assert.deepEqual([removed.ids, removed.changed], [['a'], []]);

  const unknown = await d.dispatch(M.SESSION_LIST, { have: 'not-a-digest' });
  assert.deepEqual(unknown.sessions, chats);
});

test('a device that asks for places gets no list of every chat', async () => {
  const row = (id, more) => ({ id, title: id, status: 'idle', ...more });
  chats = ['a', 'b', 'c', 'd', 'e'].map((id) => row(id));
  const { digest } = await d.dispatch(M.SESSION_LIST, {});
  chats = [row('new'), row('d', { status: 'working' }), row('a'), row('c'), row('e')];
  const reply = await d.dispatch(M.SESSION_LIST, { have: digest, moves: true });
  assert.equal(reply.ids, undefined);
  assert.deepEqual([reply.gone, reply.at, reply.changed], [['b'], [0, 1], [chats[0], chats[1]]]);
  // Rows that changed places among themselves need the whole order.
  chats = [chats[0], chats[1], chats[4], chats[2], chats[3]];
  const mixed = await d.dispatch(M.SESSION_LIST, { have: reply.digest, moves: true });
  assert.deepEqual([mixed.ids, mixed.changed], [['new', 'd', 'e', 'a', 'c'], []]);
});

test('a device with no list gets the chats that matter first, then the rest as changes', async () => {
  chats = Array.from({ length: 60 }, (_, i) => ({ id: `c${i}`, title: 'x', status: i === 2 ? 'working' : 'idle', updatedAt: i }));
  const first = await d.dispatch(M.SESSION_LIST, { first: 20 });
  assert.equal(first.more, true);
  assert.deepEqual(first.sessions, [chats[2], ...chats.slice(40)]);
  const rest = await d.dispatch(M.SESSION_LIST, { have: first.digest, moves: true });
  assert.equal(rest.more, undefined);
  assert.equal(rest.changed.length, 39);
});

test('a change made in place, however deep, is never taken for the row sent before', async () => {
  const chat = { id: 'deep', title: 'deep', status: 'idle', team: { working: 1, names: ['x'] } };
  chats = [chat];
  const step = async (change) => {
    const { digest } = await d.dispatch(M.SESSION_LIST, {});
    change();
    const reply = await d.dispatch(M.SESSION_LIST, { have: digest });
    assert.deepEqual(reply.changed, [JSON.parse(JSON.stringify(chat))], change.toString());
  };
  await step(() => { chat.team.working = 0; });
  await step(() => { chat.team.names.push('y'); });
  await step(() => { chat.team.names = { 0: 'x', 1: 'y' }; });
  await step(() => { delete chat.team.names; });
  await step(() => { chat.team = null; });
  await step(() => { chat.seenAt = 5; });
  await step(() => { delete chat.seenAt; chat.pinnedAt = 5; });
});

test('a request for project keys always gets the full list', async () => {
  chats = [{ id: 'a', title: 'one' }];
  const full = await d.dispatch(M.SESSION_LIST, {});
  const projects = await d.dispatch(M.SESSION_LIST, { have: full.digest, projects: true });
  assert.deepEqual(projects.sessions, chats);
  assert.ok(projects.projects);
});
