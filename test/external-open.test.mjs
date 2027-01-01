import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { externalFixtures } from './helpers/external-fixtures.mjs';
import { apply, emptyLog } from '../apps/web/src/session/types.ts';

const root = mkdtempSync(join(tmpdir(), 'helm-external-open-'));
Object.assign(process.env, {
  HOME: join(root, 'home'), HELM_DIR: join(root, 'helm'), HELM_DB: join(root, 'helm.db'),
  HELM_SSH_DIR: join(root, 'ssh'), HELM_NATIVE_SOCKET: join(root, 'native.sock'),
  HELM_PROC_SOCKET: join(root, 'proc.sock'), HELM_TERMINAL_SOCKET: join(root, 'terminal.sock'),
  HELM_NO_SERVICE: '1', XDG_DATA_HOME: join(root, 'home', '.local', 'share'),
});
mkdirSync(process.env.HELM_DIR);
const { profiles, rows } = externalFixtures(root);
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles }));
const { Sessions } = await import('../packages/connect/src/sessions.js');
class Driver extends EventEmitter {
  constructor(options) { super(); Object.assign(this, options); this.status = 'idle'; }
  async send(text) { this.sent = text; }
  kill() {}
}
test.after(() => rmSync(root, { recursive: true, force: true }));

for (const row of rows) test(`${row.engine}: saved outside history opens with the managed tray, then continues the same conversation`, async () => {
  let driver;
  const sessions = new Sessions({ makeDriver: (_engine, options) => (driver = new Driver(options)) });
  try {
    const open = () => sessions.resumeExternal({ engine: row.engine, account: row.engine, id: row.id });
    const [opened, elsewhere] = await Promise.all([open(), open()]);
    assert.equal(elsewhere.id, opened.id, 'two devices at once get one chat');
    assert.equal(opened.driver, row.engine, 'opening chooses the managed chat screen');
    assert.equal(driver, undefined, 'reading history never starts a provider');
    const events = sessions.history(opened.id).events;
    assert.ok(events.some(e => e.type === 'turn.start' && e.text === row.user));
    assert.ok(events.some(e => e.type === 'item.delta' && e.text === row.answer));
    // A device that holds the chat gets only the rest, and the whole page
    // when the event it names is not the one in this log.
    const full = sessions.history(opened.id, { tail: 200 });
    const mark = full.events.findLast(e => e.type === 'turn.start'), { seq, at, type } = mark;
    const rest = sessions.history(opened.id, { tail: 200, have: { last: seq, seq, at, type } });
    assert.equal(rest.resumed, true);
    assert.deepEqual([rest.firstSeq, rest.last, rest.events], [seq + 1, full.last, full.events.filter(e => e.seq > seq)]);
    for (const have of [{ last: seq, seq, at: at + 1, type }, { last: full.last + 1, seq, at, type }, { last: '1', seq, at, type }]) {
      assert.deepEqual(sessions.history(opened.id, { tail: 200, have }), full);
    }
    await sessions.setModel(opened.id, 'model-b');
    await sessions.setEffort(opened.id, 'low');
    assert.equal(driver, undefined, 'tray choices are saved for the next message');
    await sessions.input(opened.id, 'next step');
    assert.equal(driver.engineSessionId, row.id);
    assert.equal(driver.model, 'model-b');
    assert.equal(driver.effort, 'low');
    assert.equal(driver.sent, 'next step');
    assert.equal((await sessions.resumeExternal({ engine: row.engine, account: row.engine, id: row.id })).id, opened.id);
  } finally { await sessions.stop(); }
});

test('a device that continues a chat also gets the start of an old step that goes on', async () => {
  const sessions = new Sessions({});
  const id = 'continued-chat';
  mkdirSync(join(process.env.HELM_DIR, 'events'), { recursive: true });
  const log = [{ type: 'turn.start', turnId: 't', text: 'Go' }, { type: 'item.start', id: 'long', turnId: 't', kind: 'command', input: 'watch' }];
  for (let i = 0; i < 300; i++) log.push({ type: 'item.start', id: `n${i}`, turnId: 't', kind: 'command' });
  log.push({ type: 'item.delta', id: 'long', text: 'end' });
  writeFileSync(join(process.env.HELM_DIR, 'events', `${id}.jsonl`), log.map((e, i) => JSON.stringify({ seq: i + 1, at: i + 1, ...e })).join('\n') + '\n');
  try {
    sessions.get = () => ({ id });
    const mark = log.length - 1;
    const rest = sessions.history(id, { tail: 200, have: { last: mark, seq: mark, at: mark, type: 'item.start', first: 50 } });
    assert.equal(rest.resumed, true);
    assert.deepEqual(rest.events.filter(e => e.id === 'long').map(e => e.type), ['item.start', 'item.delta']);
    assert.equal(rest.events[0].type, 'turn.start', 'with the turn that the step belongs to');
    assert.ok(rest.events.every(e => e.seq < 50 || e.seq > mark), 'and nothing that the device holds');
  } finally { await sessions.stop(); }
});

test('a larger page on reconnect cannot reopen a sent message from before the saved page', async () => {
  const sessions = new Sessions({});
  const id = 'reconnect-queue';
  try {
    sessions.get = () => ({ id });
    const add = e => sessions.events.append(id, e);
    add({ type: 'turn.start', turnId: 'local-old', queued: true, text: 'done' });
    add({ type: 'turn.deliver', turnId: 'local-old' });
    add({ type: 'turn.start', turnId: 'answer', inputId: 'local-old', text: 'done' });
    add({ type: 'turn.done', turnId: 'answer', status: 'ok' });
    add({ type: 'turn.start', turnId: 'next', text: 'next' });
    add({ type: 'turn.done', turnId: 'local-old', status: 'ok' });
    const { seq, at, type } = add({ type: 'turn.start', turnId: 'local-new', queued: true, text: 'still waiting' });
    const saved = sessions.history(id, { tail: 1 });
    const rest = sessions.history(id, { tail: 3, have: { last: seq, seq, at, type, first: saved.firstSeq } });
    assert.equal(rest.resumed, true);
    const state = emptyLog();
    for (const e of [...rest.events, ...saved.events].sort((a, b) => a.seq - b.seq)) apply(state, e);
    assert.deepEqual(state.turns.filter(t => t.queued && !t.done).map(t => t.id), ['local-new']);
  } finally { await sessions.stop(); }
});

test('outside histories saved by an older Helm regain the tray and their messages after restart', async () => {
  const row = rows[0];
  const id = 'old-saved-external';
  writeFileSync(join(process.env.HELM_DIR, 'sessions.json'), JSON.stringify({ sessions: [{
    id, engine: row.engine, engineSessionId: row.id, profileId: row.engine,
    cwd: row.cwd, transcript: row.path, external: true, externalSource: true, status: 'idle',
  }] }));
  const sessions = new Sessions({ makeDriver: () => { throw Error('must stay read-only'); } });
  try {
    assert.equal(sessions.get(id).driver, row.engine);
    await sessions.prepareHistory(id);
    assert.ok(sessions.history(id).events.some(e => e.text === row.answer));
    const last = sessions.history(id).last;
    await sessions.prepareHistory(id);
    assert.equal(sessions.history(id).last, last, 'refresh does not duplicate history');
    assert.ok(readFileSync(row.path, 'utf8').includes(row.answer), 'outside history remains intact');
  } finally { await sessions.stop(); }
});
