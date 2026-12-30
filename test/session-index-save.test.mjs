import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'helm-index-save-'));
for (const [key, name] of Object.entries({ HELM_DIR: 'helm', HELM_DB: 'db.sqlite', HELM_SSH_DIR: 'ssh', HELM_NATIVE_SOCKET: 'native.sock', HELM_TERMINALS_SOCKET: 'terminals.sock', HELM_PROCS_SOCKET: 'procs.sock' })) process.env[key] = join(root, name);
process.env.HELM_NO_SERVICE = '1';
mkdirSync(process.env.HELM_DIR);
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { ChatListFile } = await import('../packages/connect/src/chat-list-file.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

const file = join(process.env.HELM_DIR, 'sessions.json');
const saved = () => JSON.parse(readFileSync(file, 'utf8')).sessions;
class Host extends EventEmitter { async ensure() { return false; } nativeSessions() { return []; } has() { return false; } async write() {} async view() { return ''; } unview() {} detach() {} }
const open = () => new Sessions({ nativeHost: new Host(), nativeDiscovery: false });

test('a burst of changes is written once, compact, and nothing is lost', async () => {
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [{ id: 'a', engine: 'claude', cwd: root, status: 'idle', createdAt: 1, updatedAt: 1 }] }, null, 2));
  const before = statSync(file).mtimeMs;
  const sessions = open();
  for (let i = 0; i < 50; i++) sessions.markSeen('a');
  assert.equal(statSync(file).mtimeMs, before, 'the changes wait for one write');
  const end = Date.now() + 5000;
  while (statSync(file).mtimeMs === before && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(saved()[0].seenAt > 1, 'the write comes by itself soon after');
  assert.ok(!readFileSync(file, 'utf8').includes('\n'), 'no indentation');

  // A second copy in the same process - a restart in a test, say - reads
  // what the first one has not written yet.
  const at = sessions.markSeen('a').seenAt;
  const second = open();
  assert.equal(second.get('a').seenAt, at);
  await second.stop();

  // Stopping writes what is waiting.
  sessions.setNotifyDone('a', false);
  await sessions.stop();
  assert.equal(saved()[0].notifyDone, false);
});

test('later changes inside a saved helper reply and its delivery notes survive restart', async () => {
  const helper = { id: 'helper', engine: 'codex', driver: 'codex', status: 'idle', cwd: root,
    delegation: { parentId: 'parent', notifiedTurns: ['one'] },
    delegationReply: { output: 'first', textIds: ['a'] } };
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [helper] }));
  const sessions = open();
  const row = sessions.get('helper');
  sessions.setNotifyDone('helper', true);
  assert.ok(sessions.flush());
  row.delegation.notifiedTurns.push('two');
  row.delegationReply.output = 'second 🐈\n"reply"';
  row.delegationReply.textIds.push('b');
  sessions.setNotifyDone('helper', false);
  assert.ok(sessions.flush());
  assert.deepEqual(saved()[0].delegationReply, row.delegationReply);
  assert.deepEqual(saved()[0].delegation, row.delegation);
  row.nativeCards = [{ title: 'from disk' }];
  sessions.markSeen('helper');
  await sessions.stop();
  const restarted = open();
  const fresh = restarted.get('helper');
  assert.deepEqual(fresh.delegation, row.delegation);
  assert.deepEqual(fresh.delegationReply, row.delegationReply);
  assert.equal(fresh.nativeCards, undefined);
  await restarted.stop();
});

test('a change inside an ordinary chat is in the next save, and an unchanged chat stays as it was', async () => {
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [
    { id: 'plain', engine: 'claude', cwd: root, status: 'idle', context: { used: 1 } }, { id: 'still', engine: 'claude', cwd: root, status: 'idle' }] }));
  const sessions = open();
  sessions.markSeen('plain');
  assert.ok(sessions.flush());
  const still = saved()[1];
  sessions.get('plain').context.used = 2;
  sessions.markSeen('plain');
  assert.ok(sessions.flush());
  assert.equal(saved()[0].context.used, 2);
  assert.deepEqual(saved()[1], still);
  await sessions.stop();
});

test('a flush during a background write is the last word, and no part file stays', async () => {
  // Large enough that the background write is still under way when it is seen.
  const big = Array.from({ length: 300 }, (_, i) => ({ id: `s${i}`, engine: 'claude', cwd: root, status: 'idle', note: 'x'.repeat(60_000) }));
  writeFileSync(file, JSON.stringify({ version: 1, sessions: big }));
  const parts = () => readdirSync(process.env.HELM_DIR).filter((name) => name.startsWith('sessions.json.'));
  const sessions = open();
  sessions.setNotifyDone('s0', true);
  const end = Date.now() + 5000;
  while (!parts().length && saved()[0].notifyDone !== true && Date.now() < end) await new Promise((resolve) => setImmediate(resolve));
  sessions.setNotifyDone('s0', false);
  assert.ok(sessions.flush());
  assert.equal(saved()[0].notifyDone, false);
  while (parts().length && Date.now() < end) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(parts(), []);
  assert.equal(saved()[0].notifyDone, false, 'the older copy did not come after it');
  await sessions.stop();
});

test('a followed chat that changes while the list looks at another keeps its newer state in the list', async () => {
  const chat = (id, status) => ({ id, engine: 'claude', driver: 'claude', external: true, engineSessionId: `${id}-cli`, cwd: root, status, turns: 1, updatedAt: 1 });
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [chat('first', 'done'), chat('second', 'working')] }));
  const sessions = open();
  // The look at the second chat finds it ended. By then the first has moved on.
  sessions.on('session', (s) => { if (s.id === 'second') Object.assign(sessions.get('first'), { status: 'working', externalActive: true }); });
  const row = (await sessions.list()).find((s) => s.id === 'first');
  assert.deepEqual([row.status, row.alive, row.externalActive], ['working', true, true]);
  await sessions.stop();
});

const chatRow = (id) => ({ id, engine: 'claude', cwd: root, status: 'idle' });
const damaged = () => readdirSync(process.env.HELM_DIR).filter((name) => name.startsWith('sessions.damaged-')).map((name) => join(process.env.HELM_DIR, name));
const clean = () => { for (const name of readdirSync(process.env.HELM_DIR)) if (name.startsWith('sessions.')) rmSync(join(process.env.HELM_DIR, name)); };

for (const [how, spoil] of [
  ['is cut short', () => writeFileSync(file, '{"version":1,"sessions":[{"id":"a"')],
  ['has no list in it', () => writeFileSync(file, 'null')],
  ['cannot be opened', () => chmodSync(file, 0)],
]) test(`a chat list that ${how} is kept, and Helm goes on from the last good copy`, { skip: how === 'cannot be opened' && (process.platform === 'win32' || process.getuid?.() === 0) }, async () => {
  clean();
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [chatRow('a'), chatRow('b')] }));
  const first = open();
  assert.equal(first.listNotice, null);
  first.setNotifyDone('a', true);
  await first.stop();
  spoil();
  const { ino } = statSync(file);
  const second = open();
  assert.deepEqual([second.get('a').id, second.get('b').id], ['a', 'b']);
  assert.deepEqual(damaged().map((path) => statSync(path).ino), [ino], 'the original file itself is kept');
  second.setNotifyDone('b', true);
  assert.ok(second.flush());
  assert.deepEqual(saved().map((s) => s.id), ['a', 'b']);
  assert.match(second.listNotice.text, /last good copy/);
  await second.stop();

  // The notice waits for the owner through a restart, and closes for good.
  const third = open();
  third.closeListNotice(third.listNotice.id);
  await third.stop();
  const fourth = open();
  assert.equal(fourth.listNotice, null);
  assert.equal(damaged().length, 1);
  await fourth.stop();
});

test('a damaged chat list with no good copy starts empty and is still there after a save', async () => {
  clean();
  writeFileSync(file, 'not a list');
  const sessions = open();
  assert.match(sessions.listNotice.text, /started empty/);
  assert.ok(sessions.flush());
  assert.deepEqual(saved(), []);
  assert.deepEqual(damaged().map((path) => readFileSync(path, 'utf8')), ['not a list']);
  await sessions.stop();
});

test('a read that fails for a moment is tried again, and an original that cannot be kept aside blocks saves', async () => {
  clean();
  writeFileSync(file, JSON.stringify({ version: 1, sessions: [chatRow('a')] }));
  let fails = 2;
  const busy = new ChatListFile(file, { read: (path) => { if (fails-- > 0) throw Object.assign(new Error('busy'), { code: 'EMFILE' }); return readFileSync(path); } });
  assert.equal(busy.load().sessions[0].id, 'a');
  assert.equal(busy.notice, null);

  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  writeFileSync(file, 'not a list');
  chmodSync(process.env.HELM_DIR, 0o500);
  try {
    const list = new ChatListFile(file);
    assert.equal(list.load().sessions[0].id, 'a');
    assert.equal(list.ready(), false);
    chmodSync(process.env.HELM_DIR, 0o700);
    assert.equal(list.ready(), true);
    assert.equal(readFileSync(damaged()[0], 'utf8'), 'not a list');
  } finally { chmodSync(process.env.HELM_DIR, 0o700); }
});

test('a start removes the part files of a killed Helm, and keeps those of a live one', async () => {
  clean();
  writeFileSync(`${file}.999999999-3.tmp`, 'old');
  writeFileSync(`${file}.${process.pid}-900.tmp`, 'live');
  const sessions = open();
  assert.equal(existsSync(`${file}.999999999-3.tmp`), false);
  assert.equal(existsSync(`${file}.${process.pid}-900.tmp`), true);
  assert.equal(sessions.listNotice, null, 'no list yet is a fresh start');
  await sessions.stop();
});
