import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A headless agent session, end to end inside the daemon: starting one goes
// to a driver, its events land in the log with sequence numbers, pushes flow
// only while watched, a pending prompt survives the driver, and a kill
// removes everything.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-session-driver-'));
process.env.HELM_NO_SERVICE = '1';

// A profile for the fakes to be started from, for every test in the file -
// the first test's cleanup must not take it away from the rest.
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [
    { id: 'claudea', label: 'Claude · personal', engine: 'claude', cmd: 'claude', args: ['--model', 'x'], env: { CLAUDE_CONFIG_DIR: '~/.claude-personal' }, source: 'alias' },
    { id: 'codex', engine: 'codex', cmd: 'codex', env: { CODEX_HOME: '/tmp/helm-test-account' }, source: 'alias' },
  ],
}));

/** A driver that does what it is told and reports it, without any CLI. */
const project = join(process.env.HELM_DIR, 'proj');
mkdirSync(project, { recursive: true });

class FakeDriver extends EventEmitter {
  static made = [];
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.status = 'idle';
    this.engineSessionId = opts.engineSessionId ?? 'engine-1';
    this.pending = new Map();
    FakeDriver.made.push(this);
  }
  push(type, payload) {
    if (type === 'status') this.status = payload.status;
    this.emit('event', { type, ...payload });
  }
  async start() {
    this.started = true;
    if (this.procHost?.hasProc?.(this.procId)) this.push('status', {
      status: this.openTurn?.() ? 'working' : 'idle',
    });
  }
  async send(text, { inputId } = {}) {
    if (this.failSend) { this.failSend = false; throw new Error('send refused'); }
    this.sent = (this.sent ?? []).concat(text);
    this.push('status', { status: 'working' });
    this.push('turn.start', { turnId: 't1', text, inputId });
    this.push('item.start', { id: 'i1', kind: 'text', turnId: 't1' });
    this.push('item.delta', { id: 'i1', text: 'hello' });
  }
  async steer(text, images = []) {
    this.steered = [...(this.steered ?? []), { text, images }];
  }

  ask() {
    this.push('status', { status: 'blocked' });
    this.push('permission.request', { requestId: 'r1', kind: 'command', title: 'Run a command', options: [] });
    this.pending.set('r1', {});
  }
  async answer(requestId, decision) {
    this.answered = { requestId, decision };
    this.pending.delete(requestId);
    this.push('permission.resolved', { requestId, decision: decision.option });
    this.push('status', { status: 'working' });
  }
  async interrupt() { this.interrupted = true; }
  async setMode(m) { this.mode = m; }
  async setModel(m) { this.model = m; }
  async setEffort(e) { this.effort = e; }
  async compact(hint) { this.compacted = hint ?? ''; }
  async kill() { this.killed = true; this.push('status', { status: 'exited' }); }
}

/** Wait for a state, not a time. */
async function until(check, what = 'state') {
  const end = Date.now() + 5000;
  while (!check()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 2));
  }
}

test('approval refusals before a driver call prove the answer was not sent', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  await assert.rejects(sessions.answer('missing-chat', 'request', { option: 'allow' }), { deliveryNotSent: true });
  const chat = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  FakeDriver.made.at(-1).push('status', { status: 'exited' });
  await assert.rejects(sessions.answer(chat.id, 'request', { option: 'allow' }), { deliveryNotSent: true });
});

test('app discovery gets live agent roots and skips the shared Codex server', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  const agent = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const codex = await sessions.start({ cwd: '/tmp', profileId: 'codex' });
  t.mock.method(sessions.terminals, 'pid', async () => null);
  t.mock.method(sessions.procs, 'pid', async id => id === agent.id ? 1234 : 9999);
  assert.deepEqual(await sessions.appProcessRoots(agent.id), [1234]);
  assert.deepEqual(await sessions.appProcessRoots(codex.id), []);
});

test('deleting a driven chat releases its cached helpers and tool links', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { SessionSubagents } = await import('../packages/connect/src/session-subagents.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  const session = await sessions.start({ cwd: '/tmp', profileId: 'codex' });
  let cache, ready;
  const refreshed = new Promise(resolve => { ready = resolve; });
  const refresh = SessionSubagents.prototype.refreshNative;
  t.mock.method(SessionSubagents.prototype, 'refreshNative', function(s, options) {
    const work = refresh.call(this, s, options);
    if (s.id === session.id) { cache = this; work.then(ready); }
    return work;
  });
  FakeDriver.made.at(-1).push('item.start', { id: 'helper', kind: 'subagent', name: 'Task', turnId: 't1' });
  await refreshed;
  cache.agentTools.set(session.id, new Map([['helper', new Set(['tool'])]]));
  assert.equal(cache.native.has(session.id), true);
  const told = [];
  sessions.on('session', s => { if (s.id === session.id) told.push(s); });
  await sessions.kill(session.id);
  // Devices with this chat open learn it was deleted, not that it exited.
  assert.equal(told.at(-1)?.deleted, true);
  assert.equal(cache.native.has(session.id), false);
  assert.equal(cache.agentTools.has(session.id), false);
});

test('explicit queue mode survives tool steps and supports edits, ordering, and context references', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-queue-controls')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const reference = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  await sessions.input(reference.id, 'Architecture notes');
  const session = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const driver = FakeDriver.made.at(-1);
  await sessions.input(session.id, 'Work');
  driver.push('item.start', { id: 'step', kind: 'tool', turnId: 't1' });
  await sessions.input(session.id, 'First queued', { delivery: 'queue', references: [reference.id] });
  await sessions.input(session.id, 'Second queued', { delivery: 'queue' });
  assert.equal(driver.steered?.length ?? 0, 0);
  const queued = sessions.history(session.id).events.filter((event) => event.type === 'turn.start' && event.queued);
  sessions.editQueued(session.id, queued[0].turnId, 'Updated first');
  sessions.reorderQueue(session.id, queued.map((event) => event.turnId).reverse());
  assert.throws(() => sessions.reorderQueue(session.id, ['missing']), /queue changed/);
  driver.push('turn.done', { turnId: 't1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(driver.sent.at(-1), 'Second queued');
  driver.push('turn.done', { turnId: 't1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(driver.sent.at(-1), /^Updated first\n/);
  assert.match(driver.sent.at(-1), /Architecture notes/);
  assert.match(driver.sent.at(-1), /quoted source material/);
  await assert.rejects(sessions.input(session.id, 'Bad references', { references: [session.id] }), /other threads/);
  await sessions.stop();
});

test('rate limits pause queued work and recovery resumes it once', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-recovery-controls')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const session = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const driver = FakeDriver.made.at(-1);
  await sessions.input(session.id, 'Work');
  await sessions.input(session.id, 'Queued work', { delivery: 'queue' });
  driver.push('turn.done', { turnId: 't1', status: 'error', error: 'Usage limit reached' });
  driver.push('status', { status: 'idle' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.recovery.kind, 'limited');
  assert.equal(driver.sent.length, 1);
  await sessions.recover(session.id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(driver.sent.length, 2);
  assert.equal(driver.sent[1], 'Queued work');
  await sessions.stop();
});

test('a usage reading that repeats the last one is not written to the chat again', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-limits-repeat'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  const session = await sessions.start({ cwd: '/tmp', profileId: 'codex' });
  const driver = FakeDriver.made.at(-1);
  const reading = (used) => ({ codex: { primary: { usedPercent: used, windowDurationMins: 300 } } });
  for (const used of [10, 10, 10, 12, 12, 10]) driver.push('limits', reading(used));
  const rows = events.tail(session.id, 0).filter(e => e.type === 'limits');
  assert.deepEqual(rows.map(e => e.codex.primary.usedPercent), [10, 12, 10]);
});

test('provider error metadata survives in the recovery record without replaying work', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-provider-error')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  t.after(() => sessions.stop());
  const session = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const driver = FakeDriver.made.at(-1);
  await sessions.input(session.id, 'Work');
  driver.push('turn.done', { turnId: 't1', status: 'error', error: 'an internal error occurred',
    errorCode: -32013, errorKind: 'internal', retryable: true });
  driver.push('status', { status: 'idle' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(session.recovery.kind, 'error');
  assert.equal(session.recovery.errorCode, -32013);
  assert.equal(session.recovery.errorKind, 'internal');
  assert.equal(session.recovery.retryable, true);
  assert.equal(driver.sent.length, 1);
});

test('a restart closes a stopped chat\'s question and turn without reading its whole log', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const directory = join(process.env.HELM_DIR, 'events-glance-restart');
  // Every whole-log read on start is a parse of up to 2000 events; with
  // hundreds of chats that held the session list for seconds.
  class CountingLog extends EventLog {
    whole = 0;
    tail(id, n) { if (!(n > 0)) this.whole++; return super.tail(id, n); }
  }
  const options = (events) => ({
    events,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const original = new Sessions(options(new EventLog(directory)));
  const session = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  const idle = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(session.id, 'Work');
  FakeDriver.made.find((d) => d.env?.HELM_SESSION_ID === session.id).ask();
  const events = new CountingLog(directory);
  const restarted = new Sessions(options(events));
  await restarted.resume();
  assert.equal(events.whole, 0);
  const log = events.tail(session.id, 0);
  assert.ok(log.some((e) => e.type === 'permission.resolved' && e.requestId === 'r1' && e.decision === 'cancelled'));
  assert.ok(log.some((e) => e.type === 'turn.done' && e.turnId === 't1' && e.status === 'interrupted'));
  assert.equal(restarted.get(session.id).status, 'idle');
  assert.equal(restarted.get(session.id).lastSeq, log.at(-1).seq);
  assert.equal(restarted.get(idle.id).lastSeq, events.last(idle.id));
  assert.deepEqual(events.pending(session.id), []);
  for (const id of [session.id, idle.id]) { await restarted.kill(id); await original.kill(id).catch(() => {}); }
});

test('queue order, edited text and reference snapshots survive a daemon restart', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const directory = join(process.env.HELM_DIR, 'events-edited-restart');
  const drivers = new Map();
  const options = () => ({
    events: new EventLog(directory),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => {
      const driver = new FakeDriver({ engine, ...opts });
      drivers.set(opts.env.HELM_SESSION_ID, driver);
      return driver;
    },
  });
  const original = new Sessions(options());
  const reference = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(reference.id, 'Original architecture notes');
  const session = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(session.id, 'Work');
  await original.input(session.id, 'Initial queued text', { delivery: 'queue', references: [reference.id] });
  await original.input(session.id, 'Second queued', { delivery: 'queue' });
  const tickets = original.history(session.id).events.filter((event) => event.type === 'turn.start' && event.queued);
  original.editQueued(session.id, tickets[0].turnId, 'Edited queued text');
  original.reorderQueue(session.id, tickets.map((ticket) => ticket.turnId).reverse());
  const restarted = new Sessions(options());
  await restarted.resume();
  const deadline = Date.now() + 2000;
  while (drivers.get(session.id).sent?.at(-1) !== 'Second queued' && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  const driver = drivers.get(session.id);
  assert.deepEqual(driver.sent, ['Second queued']);
  driver.push('turn.done', { turnId: 't1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(driver.sent[1], /^Edited queued text\n/);
  assert.match(driver.sent[1], /Original architecture notes/);
  assert.equal(driver.steered?.length ?? 0, 0);
  await restarted.kill(session.id);
  await restarted.kill(reference.id);
  await original.kill(session.id);
  await original.kill(reference.id);
});

class ImageDriver extends FakeDriver {
  async sendWithAttachments(text, images = []) {
    this.images = [...(this.images ?? []), images.map((image) => image.filename)];
    return this.send(text);
  }
}

test('a queued message edited to add, keep and drop pictures sends exactly those, even after a restart', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const directory = join(process.env.HELM_DIR, 'events-edited-images');
  const drivers = new Map();
  const options = () => ({
    events: new EventLog(directory),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new ImageDriver({ engine, ...opts }); drivers.set(opts.env.HELM_SESSION_ID, d); return d; },
  });
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
  const original = new Sessions(options());
  const session = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(session.id, 'Work');
  await original.input(session.id, 'Compare [Image #1]', { delivery: 'queue',
    attachments: [{ filename: 'old.png', mime: 'image/png', data: png }] });
  const [ticket] = original.history(session.id).events.filter((event) => event.type === 'turn.start' && event.queued);
  original.editQueued(session.id, ticket.turnId, 'Compare [Image #1] with [Image #2]', [
    { filename: 'kept.png', mime: 'image/png', data: png }, { filename: 'new.png', mime: 'image/png', data: png }]);
  assert.throws(() => original.editQueued(session.id, ticket.turnId, 'x', [{ filename: 'a.txt', mime: 'text/plain', data: 'aGk=' }]), /only images/);
  const restarted = new Sessions(options());
  await restarted.resume();
  const driver = drivers.get(session.id);
  driver.push('turn.done', { turnId: 't1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  const deadline = Date.now() + 2000;
  while (!driver.images?.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(driver.images, [['kept.png', 'new.png']]);
  assert.match(driver.sent.at(-1), /^Compare \[Image #1\] with \[Image #2\]/);
  await restarted.kill(session.id);
  await original.kill(session.id);
});

test('returned context is delivered once and destination input stays locked after return', async () => {
  const { Sessions, wire } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-return')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const session = await sessions.start({ cwd: '/tmp', profileId: 'claudea', mode: 'readonly' });
  const driver = FakeDriver.made.at(-1);
  const returned = { handoffId: 'abc', role: 'source', status: 'returned', machineName: 'VM',
    context: 'Remote implementation and test results.' };
  sessions.receiveTaskReturn(session.id, returned);
  sessions.receiveTaskReturn(session.id, returned);
  assert.equal(sessions.history(session.id).events.filter((event) => event.type === 'turn.start').length, 1);
  assert.equal(wire(sessions.get(session.id)).taskReturnContext, undefined);
  await sessions.input(session.id, 'Review the result');
  assert.match(driver.sent[0], /Remote implementation and test results/);
  assert.match(driver.sent[0], /Review the result/);
  driver.push('turn.done', { turnId: 't1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  sessions.receiveTaskReturn(session.id, returned);
  await sessions.input(session.id, 'Next step');
  assert.equal(driver.sent[1], 'Next step');
  assert.equal(sessions.get(session.id).mode, 'readonly');
  sessions.setTaskTransfer(session.id, { ...returned, role: 'destination', status: 'returning' });
  await assert.rejects(() => sessions.input(session.id, 'Edit here'), /original machine/);
  await sessions.kill(session.id);
});
class FailingDriver extends EventEmitter {
  static last = null;
  constructor(opts) {
    super();
    Object.assign(this, opts);
    FailingDriver.last = this;
  }
  async start() { throw new Error('ACP initialize failed'); }
  async kill() { this.killed = true; }
}

test('a failed driver startup does not leave a phantom session', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FailingDriver({ engine, ...opts }) });
  const before = (await sessions.list()).length;

  await assert.rejects(
    sessions.start({ cwd: '/tmp', profileId: 'claudea' }),
    /ACP initialize failed/,
  );
  assert.equal((await sessions.list()).length, before);
  assert.equal(FailingDriver.last.killed, true, 'the failed driver should be stopped');
});

test('a refused account default is dropped so the next start does not fail the same way', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { saveModelPrefs, loadSettings } = await import('../packages/connect/src/settings.js');
  // claudea's account key, as settings.accountKey computes it.
  const account = { engine: 'claude', env: { CLAUDE_CONFIG_DIR: '~/.claude-personal' } };
  saveModelPrefs(account, { default: 'opus-gone', approved: [] });
  // What an ACP driver does when the agent refuses a set: it reports the
  // refusal and corrects the record to the value actually running.
  class RefusingDriver extends FakeDriver {
    async start() {
      if (this.model === 'opus-gone') this.refusedModel = this.model;
      this.push('settings', { model: 'claude-fable-5-1' });
      this.started = true;
    }
  }
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new RefusingDriver({ engine, ...opts }),
  });

  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  assert.equal(s.model, 'claude-fable-5-1', 'the record carries the model that is running');
  assert.equal(
    loadSettings().models?.['claude|~/.claude-personal|'], undefined,
    'the stale account default is gone',
  );

  // An explicit pick that missed is the owner's choice to remake - the
  // stored default is a different setting and stays put.
  saveModelPrefs(account, { default: 'claude-fable-5-1', approved: [] });
  const s2 = await sessions.start({ cwd: '/tmp', profileId: 'claudea', model: 'opus-gone' });
  assert.equal(s2.model, 'claude-fable-5-1');
  assert.equal(loadSettings().models?.['claude|~/.claude-personal|']?.default, 'claude-fable-5-1');

  saveModelPrefs(account, { default: 'fable' });
  const alias = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  assert.equal(alias.model, 'claude-fable-5-1');
  assert.equal(loadSettings().models['claude|~/.claude-personal|'].default, 'fable');
  await sessions.kill(alias.id);
  await sessions.kill(s.id);
  await sessions.kill(s2.id);
  saveModelPrefs(account, { default: null, approved: [] });
});

test('a headless session: start, stream, watch, prompt, resume, kill', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });

  const updates = [];
  const pushed = [];
  sessions.on('session', (s) => updates.push(s.status));
  sessions.on('event', (e) => pushed.push(e));

  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea', mode: 'acceptEdits', model: 'opus', effort: 'high' });
  assert.equal(s.driver, 'claude');
  assert.equal(s.mode, 'acceptEdits');
  assert.equal(s.engineSessionId, 'engine-1');
  const d = FakeDriver.made.at(-1);
  assert.equal(d.cmd, 'claude');
  assert.deepEqual(d.args, ['--model', 'x']);
  assert.ok(d.env.CLAUDE_CONFIG_DIR.endsWith('/.claude-personal'), 'the account home is passed through');
  assert.equal(d.model, 'opus');
  assert.ok(d.started);

  const listed = (await sessions.list()).find((x) => x.id === s.id);
  assert.equal(listed.alive, true);
  assert.equal(listed.pending, 0);

  await sessions.input(s.id, 'hi\n');
  assert.deepEqual(d.sent, ['hi']);
  const h = sessions.history(s.id);
  // The first turn.start is helm's own optimistic `local-` turn, posted the
  // moment the message is sent; the second is the agent echoing it back
  // under its own id once it picks the message up.
  assert.deepEqual(h.events.map((e) => e.type), ['turn.start', 'turn.checkpoint', 'status', 'turn.start', 'item.start', 'item.delta']);
  assert.ok(h.events[0].turnId.startsWith('local-'));
  assert.deepEqual(h.events.map((e) => e.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(sessions.history(s.id, { since: 5 }).events.length, 1);
  assert.equal(pushed.length, 6, 'every event reaches the daemon; the daemon decides who gets it');
  assert.ok(updates.includes('working'));

  // A prompt: the session is blocked, the prompt is pending, and answering it clears it.
  d.ask();
  assert.equal((await sessions.list()).find((x) => x.id === s.id).status, 'blocked');
  assert.equal(sessions.history(s.id).pending.length, 1);
  assert.equal(sessions.history(s.id).pending[0].requestId, 'r1');
  await sessions.answer(s.id, 'r1', { option: 'allow' });
  assert.deepEqual(d.answered, { requestId: 'r1', decision: { option: 'allow' } });
  assert.equal(sessions.history(s.id).pending.length, 0);

  // Watching has a TTL.
  assert.equal(sessions.watching(s.id), false);
  sessions.watch(s.id);
  assert.equal(sessions.watching(s.id), true);
  sessions.unwatch(s.id);
  assert.equal(sessions.watching(s.id), false);

  // Refreshing one tab or closing another device must not end this stream.
  sessions.watch(s.id, 'laptop:tab-a');
  sessions.watch(s.id, 'phone:tab-b');
  sessions.unwatch(s.id, 'laptop:tab-a');
  assert.equal(sessions.watching(s.id), true);
  sessions.watch(s.id, 'phone:refreshed-tab');
  sessions.unwatch(s.id, 'phone:tab-b');
  sessions.unwatch(s.id); // an old app's unwatch only releases its legacy lease
  assert.equal(sessions.watching(s.id), true);
  sessions.unwatch(s.id, 'phone:refreshed-tab');
  assert.equal(sessions.watching(s.id), false);

  // Mode and model changes reach the driver and the record.
  await assert.rejects(() => sessions.setMode(s.id, 'plan'), /plan mode is not supported/);
  await assert.rejects(() => sessions.input(s.id, '/plan'), /plan mode is not supported/);
  await sessions.setMode(s.id, 'acceptEdits');
  await sessions.setModel(s.id, 'sonnet');
  assert.equal(d.mode, 'acceptEdits');
  assert.equal(d.model, 'sonnet');
  assert.equal(sessions.get(s.id).mode, 'acceptEdits');

  // The process going away is not the end of the session: the next message resumes it.
  d.push('status', { status: 'idle' });
  d.push('status', { status: 'exited' });
  assert.equal(sessions.get(s.id).status, 'idle');
  assert.equal((await sessions.list()).find((x) => x.id === s.id).alive, false);

  // Archiving hides the thread without stopping it, and unarchiving restores it.
  await sessions.archive(s.id);
  assert.equal((await sessions.list()).find((x) => x.id === s.id).archived, true);
  assert.equal(sessions.get(s.id).status, 'idle');
  await sessions.archive(s.id, false);
  assert.equal((await sessions.list()).find((x) => x.id === s.id).archived, false);

  await sessions.input(s.id, 'again');
  const d2 = FakeDriver.made.at(-1);
  assert.notEqual(d2, d);
  assert.equal(d2.engineSessionId, 'engine-1', 'resumed with the same engine session');
  assert.equal(d2.mode, 'acceptEdits');

  // Kill removes the record and the log.
  await sessions.kill(s.id);
  assert.ok(d2.killed);
  assert.throws(() => sessions.get(s.id), /unknown session/);
  assert.equal(events.since(s.id, 0).length, 0);
});

test('discardEmpty only removes unused ordinary chats', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });

  const empty = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  assert.deepEqual(await sessions.discardEmpty(empty.id), { ok: true, discarded: true });
  assert.throws(() => sessions.get(empty.id), /unknown session/);

  const used = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  // Sending and immediately leaving is the important race: input marks the
  // session before driver work can yield to the discard request.
  const sending = sessions.input(used.id, 'keep this');
  assert.deepEqual(await sessions.discardEmpty(used.id), { ok: true, discarded: false });
  await sending;
  assert.equal(sessions.get(used.id).prompts, 1);

  const brain = await sessions.start({ cwd: '/tmp', profileId: 'claudea', brain: true });
  assert.deepEqual(await sessions.discardEmpty(brain.id), { ok: true, discarded: false });

  await sessions.kill(used.id);
  await sessions.kill(brain.id);
});

test('a moved chat stays when left unused, and its old copy takes no messages', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const here = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  sessions.setMove(here.id, { movedFrom: { machineId: 'aa11', machineName: 'Laptop', sessionId: 'old1' } });
  assert.deepEqual(await sessions.discardEmpty(here.id), { ok: true, discarded: false });

  const away = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  sessions.setMove(away.id, { moving: { moveId: 'a'.repeat(24), machineName: 'VM' } });
  await assert.rejects(sessions.input(away.id, 'hello'), /moving this chat to VM/);
  sessions.setMove(away.id, { moving: null, movedAway: { machineId: 'bb22', machineName: 'VM', sessionId: 'new1', at: 1 } });
  assert.equal(sessions.get(away.id).moving, undefined);
  await assert.rejects(sessions.input(away.id, 'hello'), /moved to VM\. Continue it there/);
  assert.deepEqual(await sessions.discardEmpty(away.id), { ok: true, discarded: false });
  await sessions.kill(here.id);
  await sessions.kill(away.id);
});

test('a daemon restart lists a driven session as idle and resumable', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const again = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  await again.resume();
  const listed = (await again.list()).find((x) => x.id === s.id);
  assert.equal(listed.alive, false);
  assert.equal(listed.status, 'idle');
  assert.equal(listed.mode, 'bypassPermissions');
  t.after(() => again.kill(s.id));
});

test('a missing Claude conversation id is cleared and resend starts a fresh thread', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-stale-claude'));

  class NoEchoDriver extends FakeDriver {
    constructor(opts) {
      super(opts);
      this.resumeFrom = opts.engineSessionId ?? null;
      if (!opts.engineSessionId) this.engineSessionId = `fresh-${FakeDriver.made.length}`;
    }
    async send(text) {
      this.sent = (this.sent ?? []).concat(text);
      // A missing provider thread fails before Claude echoes the prompt.
      this.push('status', { status: 'working' });
    }
  }

  const makeDriver = (engine, opts) => new NoEchoDriver({ engine, ...opts });
  const sessions = new Sessions({ events, makeDriver });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const first = FakeDriver.made.at(-1);
  const staleId = s.engineSessionId;

  await sessions.input(s.id, 'first prompt');
  const local = sessions.history(s.id).events.find((e) => e.type === 'turn.start' && e.turnId.startsWith('local-'));
  first.push('turn.done', { status: 'error', error: `No conversation found with session ID: ${staleId}` });
  assert.equal(sessions.get(s.id).engineSessionId, null);
  assert.ok(sessions.history(s.id).events.some((e) =>
    e.type === 'turn.done' && e.turnId === local.turnId && e.status === 'error'));
  first.push('status', { status: 'idle' });
  first.push('status', { status: 'exited' });

  // Recreate the pre-fix persisted state. On restart, the error in the log
  // still proves that this id must not be passed to Claude a second time.
  const indexPath = join(process.env.HELM_DIR, 'sessions.json');
  sessions.flush();
  const saved = JSON.parse(readFileSync(indexPath, 'utf8'));
  saved.sessions.find((row) => row.id === s.id).engineSessionId = staleId;
  writeFileSync(indexPath, JSON.stringify(saved));

  const restarted = new Sessions({ events, makeDriver });
  await restarted.resume();
  await restarted.input(s.id, 'resend');
  const second = FakeDriver.made.at(-1);
  assert.deepEqual(second.sent, ['resend']);
  assert.equal(second.resumeFrom, null, 'the missing provider id is not resumed again');
  assert.notEqual(second.engineSessionId, staleId, 'a new provider conversation is created');
  await restarted.kill(s.id);
});

test('a missing provider transcript is replaced before resume and the next prompt carries context', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-missing-provider-history')),
    findSavedHistory: (await import('../packages/connect/src/transcript.js')).savedChatTranscript,
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const s = await sessions.start({ cwd: project, profileId: 'claudea' });
  await sessions.input(s.id, 'Keep the tests in this folder');
  FakeDriver.made.at(-1).push('turn.done', { turnId: 't1', status: 'ok' });
  sessions.events.append(s.id, { type: 'turn.start', turnId: 'local-urgent', queued: true, text: 'Try the test environment.' });
  sessions.events.append(s.id, { type: 'turn.edit', turnId: 'local-urgent', text: 'Stay out of production.' });
  sessions.events.append(s.id, { type: 'turn.accept', turnId: 'local-urgent' });
  sessions.events.append(s.id, { type: 'turn.start', turnId: 'local-waiting', queued: true, text: 'Still in the queue.' });
  s.engineSessionId = 'bebecafe-1700-4000-8000-000000000001';
  s.transcript = join(process.env.HELM_DIR, 'deleted.jsonl');
  await sessions.release(s.id);
  await sessions.input(s.id, 'Continue the changes');
  const current = FakeDriver.made.at(-1);
  assert.equal(current.engineSessionId, 'engine-1');
  assert.match(current.sent[0], /Owner: Keep the tests in this folder[\s\S]+Current user request:\nContinue the changes$/);
  assert.match(current.sent[0], /Owner: Stay out of production\./);
  assert.doesNotMatch(current.sent[0], /Try the test environment|Still in the queue/);
  assert.match(s.launchNotice, /fresh conversation/);
});

test('launch finds a signed-in account with known limit and falls back to its listed model', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const path = join(process.env.HELM_DIR, 'profiles.json');
  const before = readFileSync(path, 'utf8');
  const saved = JSON.parse(before);
  const old = { id: 'launch-old', engine: 'codex', cmd: 'fake-codex', env: { CODEX_HOME: join(process.env.HELM_DIR, 'old') } };
  const ready = { ...old, id: 'launch-ready', env: { CODEX_HOME: join(process.env.HELM_DIR, 'ready') } };
  saved.profiles.push(old, ready);
  writeFileSync(path, JSON.stringify(saved));
  t.after(() => writeFileSync(path, before));
  let login = 'authenticated';
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
    launchAuth: async profiles => new Map(profiles.filter(p => [old.id, ready.id].includes(p.id))
      .map(p => [p.id, p.id === old.id ? login : 'authenticated'])),
    launchModels: async () => ({ default: 'current', selectableModels: ['current'] }),
  });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const { accountKey } = await import('../packages/connect/src/settings.js');
  const resetsAt = Math.floor(Date.now() / 1000) + 60;
  const readingAt = Date.now();
  const usage = usedPercent => ({ codex: { primary: { usedPercent, windowDurationMins: 300, resetsAt } } });
  sessions.limits.record(accountKey(old), usage(99), readingAt);
  sessions.limits.record(accountKey(ready), { codex: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt } } });
  const nearLimit = await sessions.start({ cwd: project, profileId: old.id });
  assert.equal(nearLimit.profileId, old.id);
  nearLimit.recovery = { kind: 'limited', at: readingAt + 1, resetAt: resetsAt * 1000 };
  assert.equal((await sessions.prepareLaunch(old.id)).profile.id, ready.id);
  sessions.limits.record(accountKey(old), usage(100), readingAt + 2);
  await assert.rejects(sessions.start({ cwd: join(project, 'missing'), profileId: old.id }), { code: 'chat_folder_missing' });
  const s = await sessions.start({ cwd: project, profileId: old.id, model: 'retired' });
  assert.equal(s.profileId, ready.id);
  assert.equal(s.model, 'current');
  assert.match(s.launchNotice, /launch-ready.*reached its limit.*current.*retired/);
  login = 'unauthenticated';
  const helper = (await sessions.delegate({ id: s.id, profileId: old.id, task: 'Check the change' })).session;
  assert.equal(helper.profileId, ready.id);
  assert.match(helper.launchNotice, /signed out/);
});

test('the picker blocks all aliases of a hidden account from automatic fallback', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { accountKey, savePickerPrefs } = await import('../packages/connect/src/settings.js');
  const { CONFIG_FILE } = await import('../packages/connect/src/paths.js');
  const path = join(process.env.HELM_DIR, 'profiles.json');
  const before = readFileSync(path, 'utf8'), originalConfig = existsSync(CONFIG_FILE) ? readFileSync(CONFIG_FILE) : null;
  const saved = JSON.parse(before);
  const account = id => ({ id, engine: 'codex', cmd: 'fake-codex', env: { CODEX_HOME: join(process.env.HELM_DIR, id) } });
  const work = account('work-only'), personal = account('hide-personal');
  const alias = { ...personal, id: 'hide-personal-alias', args: ['--model', 'sonnet'] };
  saved.profiles.push(work, personal, alias);
  writeFileSync(path, JSON.stringify(saved));
  savePickerPrefs({ hidden: [accountKey(personal)] });
  t.after(() => {
    writeFileSync(path, before);
    if (originalConfig) writeFileSync(CONFIG_FILE, originalConfig);
    else rmSync(CONFIG_FILE, { force: true });
  });
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
    launchAuth: async profiles => new Map(profiles.map(p => [p.id, [work.id, personal.id, alias.id].includes(p.id) ? 'authenticated' : 'unknown'])),
  });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const resetsAt = Math.floor(Date.now() / 1000) + 60;
  sessions.limits.record(accountKey(work), { codex: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt } } });
  sessions.limits.record(accountKey(personal), { codex: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt } } });
  await assert.rejects(sessions.start({ cwd: project, profileId: work.id }), { code: 'account_limit' });
});

for (const cold of [true, false]) test(`a ${cold ? 'cold' : 'slow'} sign-in keeps the selected account for chats and helpers`, { timeout: 5_000 }, async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const path = join(process.env.HELM_DIR, 'profiles.json');
  const before = readFileSync(path, 'utf8');
  const saved = JSON.parse(before);
  const slow = { id: 'slow-codex', engine: 'codex', cmd: 'codex', env: { CODEX_HOME: join(project, 'slow') }, source: 'custom' };
  const ready = { ...slow, id: 'ready-codex', env: { CODEX_HOME: join(project, 'ready') } };
  saved.profiles.push(slow, ready);
  writeFileSync(path, JSON.stringify(saved));
  t.after(() => writeFileSync(path, before));
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }), launchAuthWaitMs: 5,
    launchAuth: async ([profile]) => profile.id === slow.id ? cold ? new Map([[profile.id, 'unknown']]) : new Promise(() => {})
      : new Map([[profile.id, profile.id === ready.id ? 'authenticated' : 'unknown']]),
  });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const chat = await sessions.start({ cwd: project, profileId: slow.id });
  assert.equal(chat.profileId, slow.id);
  assert.ok(!chat.launchNotice);
  const helper = (await sessions.delegate({ id: chat.id, profileId: slow.id, task: 'Review this' })).session;
  assert.equal(helper.profileId, slow.id);
  assert.ok(!helper.launchNotice);
});

for (const accepted of [false, true]) test(`hosted Codex exit ${accepted ? 'after' : 'before'} an echo requires evidence for a receipt`, async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  let sends = 0;
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, `exit-receipt-${accepted}`)),
    makeDriver: (engine, opts) => Object.assign(new FakeDriver({ engine, ...opts }), {
      async send(text, { inputId } = {}) {
        sends++;
        if (accepted) this.push('turn.start', { turnId: 'real-turn', text, inputId });
        this.push('status', { status: 'exited' });
        throw Object.assign(new Error('Codex exited'), { deliveryUncertain: true });
      },
    }),
  });
  t.after(() => sessions.stop());
  const s = await sessions.start({ cwd: project, profileId: 'codex' });
  const delivery = new NumberedInputDelivery(sessions, { dir: join(process.env.HELM_DIR, `receipt-store-${accepted}`) });
  const request = { id: s.id, messageId: 'a'.repeat(32), data: 'Check the change' };
  if (accepted) {
    await delivery.deliver(request);
    assert.equal(delivery.status(request.messageId).state, 'done');
  } else {
    await assert.rejects(delivery.deliver(request), /agent stopped/i);
    const status = delivery.status(request.messageId);
    assert.equal(status.delivery.state, 'failed');
    assert.equal(status.delivery.accepted, false);
    assert.equal(status.delivery.safeToRetry, false);
  }
  assert.equal(sends, 1);
});

test('Pi launch uses an account with an available provider and stops when none is signed in', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const path = join(process.env.HELM_DIR, 'profiles.json');
  const before = readFileSync(path, 'utf8');
  const saved = JSON.parse(before);
  const account = id => ({ id, engine: 'pi', cmd: 'fake-pi', env: { PI_CODING_AGENT_DIR: join(process.env.HELM_DIR, id) } });
  const old = account('pi-signed-out'), ready = account('pi-ready');
  saved.profiles.push(old, ready);
  writeFileSync(path, JSON.stringify(saved));
  t.after(() => writeFileSync(path, before));
  let signedIn = true;
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
    launchModels: async (_engine, home) => ({ selectableModels: signedIn && home === ready.env.PI_CODING_AGENT_DIR ? ['provider/model'] : [] }),
  });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const s = await sessions.start({ cwd: project, profileId: old.id, model: 'provider/model' });
  assert.equal(s.profileId, ready.id);
  assert.match(s.launchNotice, /pi-ready.*pi-signed-out is signed out/);
  signedIn = false;
  await assert.rejects(sessions.start({ cwd: project, profileId: old.id, model: 'provider/model' }), { code: 'account_sign_in' });
});

test('a restart writes the settle into the log, so the chat stops drawing "working"', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-restart-status');
  const sessions = new Sessions({
    events: new EventLog(dir),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  await sessions.input(s.id, 'do a thing');
  assert.equal(sessions.get(s.id).status, 'working');

  // The daemon dies mid-turn: the next one opens the same record and log.
  const again = new Sessions({
    events: new EventLog(dir),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  await again.resume();
  assert.equal(again.get(s.id).status, 'idle');

  // The phone draws status from the log, not the record - if the last status
  // event still said "working", the chat would spin until the next turn.
  const log = again.history(s.id).events;
  assert.equal(log.filter((e) => e.type === 'status').at(-1).status, 'idle');
  const open = log
    .filter((e) => e.type === 'turn.start')
    .filter((e) => !log.some((d) => d.type === 'turn.done' && d.turnId === e.turnId));
  assert.equal(open.length, 0, 'no turn left open');
});

test('a message that names a photo sent before it becomes the same request as one that brings it', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const { fillPhotos } = await import('../packages/connect/src/session-attachments.js');
  const fill = p => fillPhotos(p, (id, ref) => sessions.events.attachment(id, ref));
  const sessions = new Sessions({ events: new EventLog(join(process.env.HELM_DIR, 'events-early-photo')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const file = { filename: 'a.png', mime: 'image/png' };
  const { ref } = sessions.putPhoto(s.id, { ...file, data });
  const whole = { id: s.id, data: 'look', attachments: [{ ...file, data }] };
  assert.equal(JSON.stringify(fill({ ...whole, attachments: [{ ...file, ref }] })), JSON.stringify(whole));
  assert.equal(fill(whole), whole);
  for (const lost of ['0'.repeat(32), '../../secret']) {
    assert.throws(() => fill({ ...whole, attachments: [{ ...file, ref: lost }] }), { code: 'photo_missing' });
  }
  assert.throws(() => sessions.putPhoto(s.id, { ...file, data: 'bm90IGEgcGljdHVyZQ==' }), { code: 'image_type' });
});

test('a chat that stays open wakes its agent before the first message, and a look does not', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const woken = [];
  class Sleeper extends FakeDriver { async wake() { woken.push(this.procId); } }
  const sessions = new Sessions({ events: new EventLog(join(process.env.HELM_DIR, 'events-wake')),
    makeDriver: (engine, opts) => new Sleeper({ engine, ...opts }) });
  const [open, seen] = [await sessions.start({ cwd: project, profileId: 'codex' }), await sessions.start({ cwd: project, profileId: 'codex' })];
  sessions.watch(open.id, 'phone'); sessions.watch(seen.id, 'phone');
  await sessions.commands(open.id); await sessions.commands(seen.id);
  sessions.unwatch(seen.id, 'phone');
  assert.deepEqual(woken, []);
  t.mock.timers.tick(1000);
  assert.deepEqual(woken, [open.id]);
});

test('queued prompts and attachments are replayed after a daemon restart', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-queued-restart');
  const data = 'iVBORw0KGgo=';
  const procHost = () => Object.assign(new EventEmitter(), { hasProc: () => false });

  class RecoveryDriver extends FakeDriver {
    async send(text) {
      this.sent = [...(this.sent ?? []), text];
      this.#startTurn(text);
    }
    async sendWithAttachments(text, attachments) {
      this.gotAttachments = { text, attachments };
      this.#startTurn(text);
    }
    acceptsImages() { return true; }
    #startTurn(text) {
      this.turnNumber = (this.turnNumber ?? 0) + 1;
      this.push('status', { status: 'working' });
      this.push('turn.start', { turnId: `recovered-${this.turnNumber}`, text });
    }
  }

  const makeDriver = (engine, opts) => new RecoveryDriver({ engine, ...opts });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(),
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  const first = FakeDriver.made.at(-1);
  await original.input(s.id, 'already sent');
  await original.input(s.id, 'queued with image', {
    attachments: [{ filename: 'a.png', mime: 'image/png', data }],
  });
  await original.input(s.id, 'queued after image');
  await original.input(s.id, '/compact checkpoint');

  const queued = original.history(s.id).events
    .filter((e) => e.type === 'turn.start' && e.queued);
  assert.deepEqual(queued.map((e) => e.text), [
    'queued with image', 'queued after image', '/compact checkpoint',
  ]);
  assert.deepEqual(first.sent, ['already sent']);

  // The old daemon and its driver are gone; only the event log and stored
  // attachment bytes are available to the replacement.
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(),
  });
  const driversBeforeRestart = FakeDriver.made.length;
  await restarted.resume();
  const deadline = Date.now() + 2000;
  while (FakeDriver.made.length === driversBeforeRestart && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  const driver = FakeDriver.made.at(-1);
  while (!driver.gotAttachments && Date.now() < deadline) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(driver.gotAttachments, {
    text: 'queued with image',
    attachments: [{ filename: 'a.png', mime: 'image/png', data }],
  });
  assert.deepEqual(driver.sent, undefined, 'the already-echoed first prompt is not replayed');

  driver.push('turn.done', { turnId: 'recovered-1', status: 'ok' });
  driver.push('status', { status: 'idle' });
  const secondDeadline = Date.now() + 2000;
  while (!driver.sent?.length && Date.now() < secondDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(driver.sent, ['queued after image'], 'remaining tickets keep their original order');
  driver.push('turn.done', { turnId: 'recovered-2', status: 'ok' });
  driver.push('status', { status: 'idle' });
  const compactDeadline = Date.now() + 2000;
  while (driver.compacted == null && Date.now() < compactDeadline) await new Promise((r) => setTimeout(r, 5));
  assert.equal(driver.compacted, 'checkpoint', 'queued compact commands survive too');

  await restarted.kill(s.id);
  await original.kill(s.id);
});

for (const profileId of ['claudea', 'codex']) test(`a surviving ${profileId} process keeps its active turn while queued tickets return`, async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, `events-queued-hosted-restart-${profileId}`);
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const { codexProcId } = await import('../packages/connect/src/hosted-process.js');
  const sharedId = codexProcId('codex', { CODEX_HOME: '/tmp/helm-test-account' });
  const procHost = (alive) => Object.assign(new EventEmitter(), {
    hasProc: (id) => alive && (profileId !== 'codex' || id === sharedId),
  });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(false),
  });
  const s = await original.start({ cwd: '/tmp', profileId });
  original.events.append(s.id, { type: 'turn.start', turnId: 'orphan-from-older-run', text: 'an old unfinished record' });
  await original.input(s.id, 'active turn');
  await original.input(s.id, 'still queued');
  const activeTurn = original.history(s.id).events.find((e) => e.type === 'turn.start' && e.turnId === 't1');
  const queuedTurn = original.history(s.id).events.find((e) => e.type === 'turn.start' && e.queued);

  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(true),
  });
  await restarted.resume();
  const rebound = FakeDriver.made.at(-1);
  assert.equal(rebound.started, true, 'a surviving agent is reattached without opening its thread');
  assert.equal(rebound.openTurn(), activeTurn.turnId, 'queued messages do not replace the active turn');
  assert.equal(restarted.get(s.id).status, 'working', 'the host process is still in the active turn');
  assert.equal(restarted.get(s.id).recovery, undefined, 'settling an old record does not claim the surviving agent stopped');
  assert.equal(restarted.history(s.id).events.some((e) =>
    e.type === 'turn.done' && e.turnId === activeTurn.turnId), false, 'the live turn stays open');
  assert.deepEqual(restarted.dequeue(s.id, queuedTurn.turnId), {
    ok: true, found: true, text: 'still queued',
  }, 'the unsent ticket was restored even though its process survived');

  await restarted.kill(s.id);
  await original.kill(s.id);
});

test('a failed hosted reattachment surfaces recovery and holds queued work instead of staying busy', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-failed-reattach');
  const host = Object.assign(new EventEmitter(), { hasProc: () => true });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }), procHost: host,
  });
  original.machineInputDelivery = { enabled: true };
  t.after(() => original.kill(s.id));
  const s = await original.start({ cwd: '/tmp', profileId: 'codex' });
  await original.input(s.id, 'Live task');
  await original.input(s.id, 'Unsent next task');
  let linkIsBack = false;
  class UnreachableDriver extends FakeDriver {
    async start() {
      if (!linkIsBack) throw new Error('live thread read timed out');
      await super.start();
    }
  }
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new UnreachableDriver({ engine, ...opts }), procHost: host,
  });
  restarted.machineInputDelivery = { enabled: true };
  t.after(() => restarted.kill(s.id));
  await restarted.resume();
  const session = restarted.get(s.id);
  assert.equal(session.status, 'idle');
  assert.equal(session.queuePaused, true);
  assert.equal(session.recovery.kind, 'error');
  assert.match(session.recovery.message, /live thread read timed out/);
  assert.equal(FakeDriver.made.at(-1).sent, undefined, 'a failed read cannot replay either task');
  assert.ok(restarted.history(s.id).events.some((e) => e.queued && e.text === 'Unsent next task'));
  await restarted.input(s.id, 'Keep this message too');
  const waiting = restarted.history(s.id).events.find(e => e.type === 'turn.start' && e.text === 'Keep this message too');
  assert.equal(waiting.queued, true);
  await assert.rejects(restarted.sendNow(s.id, waiting.turnId), /must reconnect/);
  linkIsBack = true;
  assert.deepEqual(await restarted.recover(s.id), { ok: true });
  assert.equal(session.status, 'working');
  assert.equal(session.recovery, undefined);
  assert.equal(session.queuePaused, false);
  assert.equal(FakeDriver.made.at(-1).sent, undefined, 'Check connection sends nothing into the current reply');
  const reconnected = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }), procHost: host,
  });
  reconnected.machineInputDelivery = { enabled: true };
  t.after(() => reconnected.kill(s.id));
  await reconnected.resume();
  assert.equal(reconnected.get(s.id).status, 'working', 'a successful recheck finds the original live task');
  assert.equal(reconnected.get(s.id).recovery, undefined, 'the old reconnect failure no longer needs attention');
  assert.equal(reconnected.get(s.id).queuePaused, false);
  assert.equal(FakeDriver.made.at(-1).sent, undefined, 'reconnecting cannot replay the original task');
});

for (const enabled of [false, true]) test(`a memory stop after a failed reconnect releases only unsent work with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, `memory-stop-reconnect-${enabled}`);
  let alive = true;
  const host = Object.assign(new EventEmitter(), { hasProc: () => alive });
  const original = new Sessions({ events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  original.machineInputDelivery = { enabled };
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(s.id, 'Active work');
  await original.input(s.id, 'Still waiting', { delivery: 'queue' });
  await original.stop();

  class ReconnectingDriver extends FakeDriver {
    async start() {
      if (alive) throw new Error('Agent did not answer');
      await super.start();
    }
  }
  const restarted = new Sessions({ events: new EventLog(dir), procHost: host,
    makeDriver: (engine, opts) => new ReconnectingDriver({ engine, ...opts }) });
  restarted.machineInputDelivery = { enabled };
  t.after(() => restarted.stop());
  await restarted.resume();
  assert.equal(restarted.get(s.id).queuePaused, true);
  alive = false;
  host.emit('proc.exit', { id: s.id, signal: 'SIGKILL', memory: true });
  assert.equal(restarted.get(s.id).queuePaused, false);
  await until(() => FakeDriver.made.at(-1).sent?.length, 'send after the memory stop');
  assert.deepEqual(FakeDriver.made.at(-1).sent, ['Still waiting']);
  const done = restarted.history(s.id).events.filter(e => e.type === 'turn.done' && e.turnId === 't1');
  assert.equal(done.length, 1);
  assert.match(done[0].error, /memory guard/);
});

test('a failed reattach drops an old connection warning when there is no work waiting', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-idle-reattach');
  const host = Object.assign(new EventEmitter(), { hasProc: () => true });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }), procHost: host,
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'codex' });
  t.after(() => original.kill(s.id));
  original.flush();
  const path = join(process.env.HELM_DIR, 'sessions.json');
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  Object.assign(saved.sessions.find(row => row.id === s.id), { queuePaused: true,
    recovery: { kind: 'error', at: 1, message: 'Helm did not reconnect to the agent: timed out' } });
  writeFileSync(path, JSON.stringify(saved));
  const restarted = new Sessions({
    events: new EventLog(dir), procHost: host, makeDriver: (engine, opts) => Object.assign(new FakeDriver({ engine, ...opts }), {
      start: async () => { throw new Error('Still offline'); },
    }),
  });
  t.after(() => restarted.kill(s.id));
  await restarted.resume();
  const idle = restarted.get(s.id);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.recovery, undefined);
  assert.equal(idle.queuePaused, false);
});

test('a reply that finishes during reattachment releases the waiting messages', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-complete-during-reattach');
  const host = Object.assign(new EventEmitter(), { hasProc: () => true });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }), procHost: host,
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'codex' });
  t.after(() => original.kill(s.id));
  await original.input(s.id, 'Finish this reply');
  await original.input(s.id, 'Waiting message');
  let reachable = false, sent;
  const waiting = new Promise(resolve => { sent = resolve; });
  class ReattachingDriver extends FakeDriver {
    async start() {
      if (!reachable) throw new Error('Could not check');
      this.push('turn.done', { turnId: this.openTurn(), status: 'ok' });
      this.push('status', { status: 'idle' });
    }
    async send(text, identity) { sent(text); await super.send(text, identity); }
  }
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new ReattachingDriver({ engine, ...opts }), procHost: host,
  });
  restarted.machineInputDelivery = { enabled: true };
  t.after(() => restarted.stop());
  await restarted.resume();
  assert.equal(restarted.get(s.id).queuePaused, true);
  reachable = true;
  await restarted.recover(s.id);
  assert.equal(restarted.get(s.id).queuePaused, false);
  assert.equal(await waiting, 'Waiting message');
});

for (const profileId of ['claudea', 'codex']) test(`a slash command can race rebind for a surviving ${profileId} process`, async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const { codexProcId } = await import('../packages/connect/src/hosted-process.js');
  const dir = join(process.env.HELM_DIR, `events-rebind-slash-${profileId}`);
  const seen = [];
  let expected;

  class SidebandDriver extends FakeDriver {
    canRunWhileBusy(text) { return text === '/status'; }
    async send(text) { this.sideband = text; this.push('status', { status: 'working' }); }
  }
  const makeDriver = (engine, opts) => new SidebandDriver({ engine, ...opts });
  const originalHost = Object.assign(new EventEmitter(), { hasProc: () => false });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: originalHost,
  });
  const s = await original.start({ cwd: '/tmp', profileId });
  await original.input(s.id, 'active work');
  expected = profileId === 'codex'
    ? codexProcId('codex', { CODEX_HOME: '/tmp/helm-test-account' })
    : s.id;

  const procHost = Object.assign(new EventEmitter(), {
    hasProc: (id) => { seen.push(id); return id === expected; },
  });
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver, procHost,
  });
  await restarted.input(s.id, '/status');
  const rebound = FakeDriver.made.at(-1);
  assert.equal(rebound.sideband, '/status');
  assert.ok(seen.includes(expected), `rebind checked ${expected}`);
  if (profileId === 'codex') assert.equal(seen.includes(s.id), false, 'Codex does not use the thread id as its host id');
  assert.ok(restarted.history(s.id).events.some((e) => e.type === 'turn.accept'), 'the optimistic ticket was promoted');
  await restarted.kill(s.id);
  await original.kill(s.id);
});

for (const profileId of ['claudea', 'codex']) test(`a hosted completed ${profileId} turn is not revived by its optimistic prompt or old local command`, async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, `events-completed-hosted-restart-${profileId}`);
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const procHost = Object.assign(new EventEmitter(), { hasProc: () => true });
  const original = new Sessions({ events: new EventLog(dir), makeDriver, procHost });
  const s = await original.start({ cwd: '/tmp', profileId });
  original.events.append(s.id, { type: 'turn.start', turnId: 'command-old-status', text: '/status', local: true });
  await original.input(s.id, 'finished turn');
  const d = FakeDriver.made.at(-1);
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  d.push('status', { status: 'working' }); // A row left busy by an older release.
  const restarted = new Sessions({ events: new EventLog(dir), makeDriver, procHost });
  await restarted.resume();
  assert.equal(FakeDriver.made.at(-1).openTurn(), null);
  assert.equal(restarted.get(s.id).status, 'idle');
  assert.equal(restarted.get(s.id).recovery, undefined, 'a leftover status card is not a stopped response');
  assert.ok(restarted.history(s.id).events.some((e) => e.type === 'turn.done'
    && e.turnId === 'command-old-status' && e.status === 'ok'));
  await restarted.kill(s.id);
  await original.kill(s.id);
});

test('a caller-chosen turn id makes a retried input a no-op', async () => {
  // The code handoff delivers its first prompt under a deterministic turn
  // id so a retry after a failed RPC answers success without re-prompting.
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const log = new EventLog(join(process.env.HELM_DIR, 'events-turnid'));
  const sessions = new Sessions({
    events: log,
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);

  assert.deepEqual(await sessions.input(s.id, 'do it once', { turnId: 'handoff-abc' }), { ok: true });
  assert.equal(sessions.turnState(s.id, 'handoff-abc'), 'open');
  assert.deepEqual(await sessions.input(s.id, 'do it once', { turnId: 'handoff-abc' }),
    { ok: true, duplicate: true });
  assert.deepEqual(d.sent, ['do it once'], 'the agent sees the prompt once');
  assert.equal(
    sessions.history(s.id).events.find((e) => e.type === 'turn.start').turnId,
    'handoff-abc',
  );

  // A turn that finished still dedupes: the message reached the agent.
  log.append(s.id, { type: 'turn.done', turnId: 'handoff-abc', status: 'ok' });
  assert.equal(sessions.turnState(s.id, 'handoff-abc'), 'done');
  assert.deepEqual(await sessions.input(s.id, 'again', { turnId: 'handoff-abc' }),
    { ok: true, duplicate: true });
  assert.deepEqual(d.sent, ['do it once']);

  // A turn that logged a send failure is not a delivered message. The id
  // refuses to dedupe so the caller can step to the next one instead of
  // believing the prompt landed. (The session is idle again, so this send
  // goes straight at the driver rather than taking a queue ticket.)
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  d.failSend = true;
  await assert.rejects(() => sessions.input(s.id, 'broken', { turnId: 'handoff-bad' }), /send refused/);
  assert.equal(sessions.turnState(s.id, 'handoff-bad'), 'failed');
  const reused = await sessions.input(s.id, 'broken', { turnId: 'handoff-bad' }).then(() => null, (e) => e);
  assert.equal(reused.code, 'turn_failed');
  assert.deepEqual(d.sent, ['do it once'], 'a failed id is not sent again');

  // A withdrawn queued turn answers the same way: it never reached the
  // agent either.
  d.push('status', { status: 'working' });
  await sessions.input(s.id, 'queued', { turnId: 'handoff-gone' });
  sessions.dequeue(s.id, 'handoff-gone');
  assert.equal(sessions.turnState(s.id, 'handoff-gone'), 'removed');
  const withdrawn = await sessions.input(s.id, 'queued', { turnId: 'handoff-gone' }).then(() => null, (e) => e);
  assert.equal(withdrawn.code, 'turn_failed');
  d.push('status', { status: 'idle' });
  d.push('turn.done', { turnId: 't1', status: 'ok' });

  await assert.rejects(() => sessions.input(s.id, 'x', { turnId: 'has spaces!' }), /turnId/);
  await assert.rejects(() => sessions.input(s.id, 'x', { raw: true, turnId: 'handoff-abc' }), /turnId/);

  await sessions.kill(s.id);
});

test('a prompt is logged before lazy driver startup yields', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-before-driver');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const procHost = () => Object.assign(new EventEmitter(), { hasProc: () => false });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(),
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: procHost(),
  });
  await restarted.resume();

  const sending = restarted.input(s.id, 'record before spawn');
  assert.ok(restarted.history(s.id).events.some((e) =>
    e.type === 'turn.start' && e.text === 'record before spawn'),
  'the optimistic turn is durable before asynchronous driver creation');
  await sending;

  await restarted.kill(s.id);
  await original.kill(s.id);
});

test('images ride the driver when it implements the verb, else a placeholder', async () => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(process.env.HELM_DIR, { recursive: true });
  writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
    version: 1,
    profiles: [{ id: 'claudea', label: 'Claude', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' }],
  }));
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');

  // A driver without sendWithAttachments: the model gets words, not bytes.
  const plain = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-plain')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s1 = await plain.start({ cwd: '/tmp', profileId: 'claudea' });
  await plain.input(s1.id, 'look', { attachments: [{ filename: 'a.png', mime: 'image/png', data: 'iVBORw0KGgo=' }] });
  const d1 = FakeDriver.made.at(-1);
  assert.match(d1.sent.at(-1), /look\n\[image: a\.png - this agent cannot see images\]/);
  // And the owner is told, rather than the bytes going quietly missing.
  const said = plain.events.since(s1.id, 0).filter((e) => e.type === 'error' && e.kind === 'attachment');
  assert.equal(said.length, 1);
  assert.match(said[0].message, /cannot receive images/);

  // A driver with the verb gets the bytes.
  class ImageDriver extends FakeDriver {
    async sendWithAttachments(text, attachments) { this.gotAttachments = { text, attachments }; }
  }
  const rich = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-rich')),
    makeDriver: (engine, opts) => new ImageDriver({ engine, ...opts }),
  });
  const s2 = await rich.start({ cwd: '/tmp', profileId: 'claudea' });
  const atts = Array.from({ length: 12 }, (_, i) => ({ filename: `b-${i}.png`, mime: 'image/png', data: 'iVBORw0KGgo=' }));
  // Open screens get the picture itself, not the log's reference to its file.
  const live = [];
  rich.on('event', ({ event }) => { if (event.type === 'turn.start' && event.attachments?.length) live.push(event); });
  await rich.input(s2.id, 'look', { attachments: atts });
  assert.equal(live.length, 1);
  assert.deepEqual(live[0].attachments.map((a) => a.data), atts.map((a) => a.data));
  const d2 = ImageDriver.made.at(-1);
  assert.equal(d2.gotAttachments.text, 'look');
  assert.deepEqual(d2.gotAttachments.attachments, atts);

  // The verb is not enough: an ACP agent that said at `initialize` that it
  // takes no images must not be handed any. This is the case that used to
  // pass the UI's check and fail silently at the wire.
  class BlindDriver extends ImageDriver {
    acceptsImages() { return false; }
  }
  const blind = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-blind')),
    makeDriver: (engine, opts) => new BlindDriver({ engine, ...opts }),
  });
  const s3 = await blind.start({ cwd: '/tmp', profileId: 'claudea' });
  await blind.input(s3.id, 'look', { attachments: atts });
  const d3 = BlindDriver.made.at(-1);
  assert.equal(d3.gotAttachments, undefined);
  assert.match(d3.sent.at(-1), /cannot see images/);

  // An ACP agent only answers this in its reply to `initialize`, and the
  // driver is started lazily - so a driver asked before it is up has no
  // answer yet. Devin was once handed the string `[image: dot.jpg]` for a
  // "no" said too early, and OpenCode 2's composer refused the picture.
  class LateDriver extends ImageDriver {
    #up = false;
    async start() { this.#up = true; }
    acceptsImages() { return this.#up || null; }
  }
  const late = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-late')),
    makeDriver: (engine, opts) => new LateDriver({ engine, ...opts }),
  });
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  class SlowDriver extends LateDriver {
    async start() { await gate; return super.start(); }
  }
  const slow = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-slow')),
    makeDriver: (engine, opts) => new SlowDriver({ engine, ...opts }),
  });
  const starting = slow.start({ cwd: '/tmp', profileId: 'claudea' });
  while (!SlowDriver.made.length) await new Promise((resolve) => setImmediate(resolve));
  const slowId = SlowDriver.made.at(-1).env.HELM_SESSION_ID;
  assert.equal(slow.acceptsImages(slowId), null, 'a driver still starting leaves the app on the catalogue');
  release();
  await starting;
  const s4 = await late.start({ cwd: '/tmp', profileId: 'claudea' });
  await late.input(s4.id, 'look', { attachments: atts });
  const d4 = LateDriver.made.at(-1);
  assert.deepEqual(d4.gotAttachments?.attachments, atts, 'the image reaches an agent that starts up saying yes');
});

test('an attached image survives a restart, and nonsense is refused', async () => {
  const { mkdirSync } = await import('node:fs');
  mkdirSync(process.env.HELM_DIR, { recursive: true });
  writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
    version: 1,
    profiles: [{ id: 'claudea', label: 'Claude', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' }],
  }));
  const { Sessions, acceptImages } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');

  const dir = join(process.env.HELM_DIR, 'events-durable');
  const data = 'iVBORw0KGgo=';
  const sessions = new Sessions({
    events: new EventLog(dir),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  await sessions.input(s.id, 'look', { attachments: [{ filename: 'a.png', mime: 'image/png', data }] });

  // A fresh log over the same directory is what a restarted daemon sees.
  // The old code wrote 80 characters of base64 and an ellipsis here, so the
  // owner's own picture came back as a broken thumbnail.
  const reopened = new EventLog(dir);
  const turn = reopened.since(s.id, 0).find((e) => e.type === 'turn.start' && e.attachments?.length);
  assert.ok(turn, 'the turn carrying the image is in the log');
  assert.equal(turn.attachments[0].data, data);
  assert.equal(turn.attachments[0].filename, 'a.png');

  // What a client may send is checked here, not only in the browser.
  assert.throws(() => acceptImages([{ filename: 'notes.txt', mime: 'text/plain', data }]), /only images/);
  assert.throws(() => acceptImages([{ filename: 'a.png', mime: 'image/png', data: 'not base64!' }]), /valid base64/);
  const many = Array.from({ length: 20 }, (_, i) => ({ filename: `${i}.png`, mime: 'image/png', data }));
  assert.deepEqual(acceptImages(many), many);
  assert.deepEqual(acceptImages([]), []);
  assert.deepEqual(acceptImages(undefined), []);
});

test('attached documents are saved on the machine and named to the agent', async () => {
  const { Sessions, acceptAttachments } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  class ImageDriver extends FakeDriver {
    async sendWithAttachments(text, attachments) { this.gotAttachments = { text, attachments }; }
  }
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-files')),
    makeDriver: (engine, opts) => new ImageDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const pdf = Buffer.from('%PDF-1.4 hello').toString('base64');
  const png = { filename: 'a.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
  await sessions.input(s.id, 'read [File: ../report.pdf] and [Image #1]', { attachments: [{ filename: '../report.pdf', mime: 'application/pdf', data: pdf }, png] });
  const d = ImageDriver.made.at(-1);
  // The picture still goes as a picture; the document goes as a path.
  assert.deepEqual(d.gotAttachments.attachments, [png]);
  const [, path] = /\[File: \.\.\/report\.pdf\]: "([^"]+)"/.exec(d.gotAttachments.text) ?? [];
  assert.ok(path, d.gotAttachments.text);
  assert.ok(path.startsWith(join(process.env.HELM_DIR, 'uploads', s.id)), 'saved inside Helm, never beside it');
  assert.equal(readFileSync(path, 'utf8'), '%PDF-1.4 hello');
  // The owner's bubble keeps their own words.
  const turn = sessions.events.since(s.id, 0).find((e) => e.type === 'turn.start');
  assert.equal(turn.text, 'read [File: ../report.pdf] and [Image #1]');
  assert.equal(turn.attachments.length, 1);

  assert.throws(() => acceptAttachments([{ filename: 'x.bin', mime: 'application/octet-stream', data: 'not base64!' }]), /valid base64/);
  // Deleting the chat deletes what was uploaded to it.
  await sessions.kill(s.id);
  assert.equal(existsSync(join(process.env.HELM_DIR, 'uploads', s.id)), false);
});

test('model and effort switch mid-session on the live driver', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  await sessions.input(s.id, 'hi');
  await sessions.setModel(s.id, 'claude-sonnet-5');
  await sessions.setEffort(s.id, 'max');
  const d = FakeDriver.made.at(-1);
  assert.equal(d.model, 'claude-sonnet-5');
  assert.equal(d.effort, 'max');
  assert.equal(sessions.get(s.id).model, 'claude-sonnet-5');
  assert.equal(sessions.get(s.id).effort, 'max');
  await sessions.setEffort(s.id, 'auto');
  assert.equal(sessions.get(s.id).effort, null);
  assert.equal(sessions.get(s.id).engineEffort, null, 'default does not display the previous reported effort');
  await sessions.kill(s.id);
});

test('refused model and effort changes are not saved and the same chat can continue', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea', model: 'opus' });
  await sessions.input(s.id, 'hi');
  const driver = FakeDriver.made.at(-1);
  driver.setModel = async () => { throw new Error('Claude rejected that model'); };
  await assert.rejects(sessions.setModel(s.id, 'unavailable'), /rejected/);
  assert.equal(sessions.get(s.id).model, 'opus');
  await sessions.setEffort(s.id, 'high');
  driver.setEffort = async () => { throw new Error('Claude rejected that effort'); };
  await assert.rejects(sessions.setEffort(s.id, 'max'), /rejected/);
  assert.equal(sessions.get(s.id).effort, 'high');
  await sessions.input(s.id, 'continue this conversation');
  assert.equal(FakeDriver.made.at(-1), driver);
  await sessions.kill(s.id);
});


test('/compact delegates to the driver', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-slash')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);

  await sessions.input(s.id, '/compact focus on auth');
  assert.equal(d.compacted, 'focus on auth');
  await sessions.kill(s.id);
});

test('the prompt sample stays on the machine', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-titles-wire')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: project, profileId: 'claudea' });
  await sessions.input(s.id, 'the whole first paragraph of what I want');
  const listed = (await sessions.list()).find((x) => x.id === s.id);
  assert.equal(listed.promptSample, undefined, 'prompts are not shipped to every paired device');
  assert.equal(sessions.get(s.id).promptSample.length, 1, 'but helm still keeps them to name the session');
  await sessions.kill(s.id);
});

test('transcript digests stay on the machine', async () => {
  const { wire } = await import('../packages/connect/src/sessions.js');
  const kept = { externalTranscriptDigests: ['a'.repeat(64)], externalTranscriptDigestBase: 10,
    externalTranscriptPrefixDigest: 'b'.repeat(64), externalTranscriptRevision: 'rev' };
  const shown = wire({ id: 'chat', title: 'Fix the list', ...kept });
  for (const key of Object.keys(kept)) assert.equal(shown[key], undefined, `${key} is not sent with every chat list`);
  assert.equal(shown.title, 'Fix the list');
});

test('a name typed at start is never overwritten by a generated one', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-titles-user')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea', title: 'build' });
  await sessions.input(s.id, 'one');
  await sessions.input(s.id, 'two');
  FakeDriver.made.at(-1).push('title', { title: 'something else entirely' });
  assert.equal(sessions.get(s.id).title, 'build');
  await sessions.kill(s.id);
});

test('a name the owner types wins, before and after the gate', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-rename')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: project, profileId: 'claudea' });

  // Renaming does not wait for the two prompts a *generated* name waits for.
  sessions.rename(s.id, '  the parser   rewrite  ');
  assert.equal(sessions.get(s.id).title, 'the parser rewrite', 'squashed, trimmed, taken');

  // And nothing generated takes it back afterwards.
  await sessions.input(s.id, 'port the parser to the new lexer');
  await sessions.input(s.id, 'now do the tests');
  FakeDriver.made.at(-1).push('title', { title: 'Parser and lexer work' });
  assert.equal(sessions.get(s.id).title, 'the parser rewrite');

  assert.throws(() => sessions.rename(s.id, '   '), /needs a name/);
  await sessions.kill(s.id);
});

test('a thread keeps what it has cost', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-cost')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: project, profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);

  d.push('turn.done', { turnId: 't1', status: 'ok', costUsd: 0.0712 });
  d.push('turn.done', { turnId: 't2', status: 'interrupted' });
  d.push('turn.done', { turnId: 't3', status: 'ok', costUsd: 0.0119 });
  const listed = (await sessions.list()).find((x) => x.id === s.id);
  assert.equal(listed.turns, 3, 'an interrupted turn still happened');
  assert.equal(listed.costUsd, 0.0831, 'and the cents do not drift');
  await sessions.kill(s.id);
});

test('a running total is turned back into what each turn cost', async () => {
  // Claude reports the conversation's total so far on every result. Summing
  // those counted turn one again on every later turn.
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-cost-total')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: project, profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);

  d.push('turn.done', { turnId: 't1', status: 'ok', costTotalUsd: 1 });
  d.push('turn.done', { turnId: 't2', status: 'ok', costTotalUsd: 2 });
  d.push('turn.done', { turnId: 't3', status: 'ok', costTotalUsd: 3.5 });
  let listed = (await sessions.list()).find((x) => x.id === s.id);
  assert.equal(listed.costUsd, 3.5, 'three turns costing 1 + 1 + 1.5, not 1 + 2 + 3.5');
  const done = sessions.events.tail(s.id).filter((e) => e.type === 'turn.done');
  assert.deepEqual(done.map((e) => e.costUsd), [1, 1, 1.5], 'each turn shows its own cost');

  // A total that goes down is a fresh count (a /clear): all of it is new.
  d.push('turn.done', { turnId: 't4', status: 'ok', costTotalUsd: 0.25 });
  listed = (await sessions.list()).find((x) => x.id === s.id);
  assert.equal(listed.costUsd, 3.75);
  await sessions.kill(s.id);
});

test('work helm did not start can be filed away or struck off', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-external')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });

  // A thread read out of a CLI's own history has no record and no process:
  // "delete" means stop listing it, and nothing else.
  // (Chats deleted earlier in this file left their CLI copies struck off.)
  const before = sessions.marks();
  assert.equal(before['found:claude:abc123'], undefined);
  await sessions.kill('found:claude:abc123');
  assert.deepEqual(sessions.marks(), { ...before, 'found:claude:abc123': 'removed' });
  sessions.archive('found:codex:def456', true);
  assert.equal(sessions.marks()['found:codex:def456'], 'archived');

  sessions.archive('found:codex:def456', false);
  assert.equal(sessions.marks()['found:codex:def456'], undefined);
});

test('a chat asks for its end, and is told what is behind it', async () => {
  // The test above leaves only a shell profile behind; this one needs the
  // agent account back.
  writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
    version: 1,
    profiles: [{ id: 'claudea', label: 'Claude · personal', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' }],
  }));
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(mkdtempSync(join(tmpdir(), 'helm-history-')));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  events.append(s.id, { type: 'turn.start', turnId: 't1', text: 'one long turn' });
  for (let i = 0; i < 40; i++) {
    events.append(s.id, {
      type: 'item.start', id: `i${i}`, kind: 'edit', turnId: 't1',
      changes: [{ path: `f${i}.ts`, kind: 'update', diff: 'd'.repeat(30_000) }],
    });
  }

  const open = sessions.history(s.id, { tail: 300 });
  assert.ok(JSON.stringify(open.events).length <= 200_000, 'the reply fits one page');
  assert.equal(open.events[0].type, 'turn.start', 'and hangs off the turn it is inside');
  assert.ok(open.firstSeq > open.logFirst, 'the app is told there is more behind it');
  assert.equal(open.last, events.last(s.id), 'and where the live edge is');
  assert.ok(open.events[open.events.length - 1].seq === open.last, 'the window ends at the end');

  const back = sessions.history(s.id, { before: open.firstSeq });
  assert.ok(back.events.length, 'earlier fetches what is behind');
  assert.ok(back.events[back.events.length - 1].seq < open.firstSeq);

  // Every diff was capped on the way out, whatever the driver wrote.
  for (const e of open.events) {
    for (const c of e.changes ?? []) assert.ok(c.diff.length < 9_000, 'diffs are capped on the wire');
  }
});

test('messages sent mid-turn queue in order; stop and withdraw take theirs with them', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-queue'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const tick = () => new Promise((r) => setTimeout(r, 0));

  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);

  await sessions.input(s.id, 'first');
  assert.deepEqual(d.sent, ['first']);
  assert.equal(sessions.get(s.id).status, 'working');

  // Two more while the turn runs: tickets, not sends. Their bubbles exist
  // already - open `local-` turns, which is what "queued" is on screen.
  await sessions.input(s.id, 'second');
  await sessions.input(s.id, 'third');
  assert.deepEqual(d.sent, ['first']);
  const locals = () => sessions.history(s.id).events
    .filter((e) => e.type === 'turn.start' && e.turnId.startsWith('local-'));
  assert.equal(locals().length, 3);
  // The queue state is explicit on the event, not inferred from the
  // `local-` id: the first send is briefly local too but never waited.
  assert.equal(locals()[0].queued, false);
  assert.equal(locals()[1].queued, true);
  assert.equal(locals()[2].queued, true);

  // The turn settling is what hands the next one over, in the order typed.
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  assert.deepEqual(d.sent, ['first', 'second']);

  // A prompt blocks the agent: a message typed while it waits queues too,
  // rather than going to a CLI mid-question - behind the one already waiting.
  d.ask();
  await sessions.input(s.id, 'while you were asking');
  assert.equal(d.sent.length, 2);
  await sessions.answer(s.id, 'r1', { option: 'allow' });
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  assert.deepEqual(d.sent, ['first', 'second', 'third']);
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  assert.deepEqual(d.sent, ['first', 'second', 'third', 'while you were asking']);

  // Send-now is steering, not dequeueing: where the driver has the
  // primitive the ticket leaves the queue mid-turn, the optimistic bubble
  // is accepted rather than closed, and a second attempt finds nothing.
  await sessions.input(s.id, 'rush this now');
  const rushId = locals().at(-1).turnId;
  assert.deepEqual(await sessions.sendNow(s.id, rushId), { ok: true, found: true, sent: true });
  assert.deepEqual(d.sent, ['first', 'second', 'third', 'while you were asking'], 'steered, not a normal send');
  assert.deepEqual(d.steered, [{ text: 'rush this now', images: [] }]);
  // Handed over is not yet used: it can no longer be withdrawn, but it joins
  // the transcript only when the CLI says it read it.
  assert.ok(sessions.history(s.id).events.some((e) => e.type === 'turn.deliver' && e.turnId === rushId));
  assert.ok(!sessions.history(s.id).events.some((e) => e.type === 'turn.accept' && e.turnId === rushId));
  d.push('input.consumed', { inputId: rushId });
  assert.ok(sessions.history(s.id).events.some((e) => e.type === 'turn.accept' && e.turnId === rushId));
  assert.deepEqual(await sessions.sendNow(s.id, rushId), { ok: true, found: false, sent: false });

  // Withdraw pulls a ticket back before the agent ever sees the message.
  await sessions.input(s.id, 'fourth');
  const turnId = locals().at(-1).turnId;
  const back = sessions.dequeue(s.id, turnId);
  assert.equal(back.found, true);
  assert.equal(back.text, 'fourth');
  assert.equal(sessions.dequeue(s.id, turnId).found, false, 'gone is gone');

  // More tickets, then stop: with messages waiting, Stop ends only the
  // reply in flight, and the next message goes out as soon as it has.
  await sessions.input(s.id, 'fifth');
  await sessions.input(s.id, 'sixth');
  const stopping = sessions.interrupt(s.id);
  await tick();
  assert.equal(d.interrupted, true);
  d.push('turn.done', { turnId: 't1', status: 'interrupted' });
  d.push('status', { status: 'idle' });
  assert.deepEqual(await stopping, { ok: true, next: true });
  await tick(); await tick();
  assert.deepEqual(d.sent, ['first', 'second', 'third', 'while you were asking', 'fifth']);
  const after = sessions.get(s.id);
  assert.equal(after.stoppedAt, undefined, 'the chat itself is not stopped');
  assert.notEqual(after.recovery?.kind, 'interrupted', 'no card asking to continue');
  const removed = sessions.history(s.id).events.filter((e) => e.type === 'turn.remove');
  assert.ok(removed.some((e) => e.turnId === turnId), 'the withdrawn one is still gone');
  assert.ok(!removed.some((e) => ['fifth', 'sixth'].includes(sessions.history(s.id).events.find((x) => x.turnId === e.turnId && x.type === 'turn.start')?.text)));

  // With nothing waiting, Stop is the full stop it always was.
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  assert.deepEqual(d.sent.slice(-2), ['fifth', 'sixth']);
  d.interrupted = false;
  assert.deepEqual(await sessions.interrupt(s.id), { ok: true });
  assert.equal(d.interrupted, true);
  assert.ok(sessions.get(s.id).stoppedAt);
});

test('a message typed mid-turn is held until a step runs, then handed over like the CLI does', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-steer'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);
  const log = () => sessions.history(s.id).events;
  const ticket = (text) => log().find((e) => e.type === 'turn.start' && e.text === text).turnId;

  await sessions.input(s.id, 'first');
  // The agent is only writing: Claude and Codex would read a message at the
  // end of the next step, so helm holds it - and it can still be withdrawn.
  await sessions.input(s.id, 'also check the tests');
  await tick();
  assert.equal(d.steered, undefined);
  // A step starts: now it goes in, and lands when that step ends.
  d.push('item.start', { id: 'cmd1', kind: 'command', turnId: 't1' });
  await tick(); await tick();
  assert.deepEqual(d.steered, [{ text: 'also check the tests', images: [] }]);
  const id = ticket('also check the tests');
  assert.ok(log().some((e) => e.type === 'turn.deliver' && e.turnId === id));
  assert.deepEqual(sessions.dequeue(s.id, id), { ok: true, found: false }, 'the CLI has it; no taking it back');

  // Typed while a step is already running: handed over at once.
  await sessions.input(s.id, 'and the docs');
  await tick(); await tick();
  assert.deepEqual(d.steered.map((x) => x.text), ['also check the tests', 'and the docs']);

  // The CLI reads them after the step: each joins the transcript there.
  d.push('item.done', { id: 'cmd1', status: 'ok' });
  d.push('input.consumed', { inputId: id });
  d.push('input.consumed', { inputId: ticket('and the docs') });
  const accepted = log().filter((e) => e.type === 'turn.accept').map((e) => e.turnId);
  assert.deepEqual(accepted, [id, ticket('and the docs')]);
  assert.ok(!log().some((e) => e.type === 'input.consumed'), 'the driver signal is not itself logged');

  // No step running, and a slash command never goes in mid-turn.
  await sessions.input(s.id, '/review');
  d.push('item.start', { id: 'cmd2', kind: 'command', turnId: 't1' });
  await tick(); await tick();
  assert.equal(d.steered.length, 2);
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await tick(); await tick();
  assert.deepEqual(d.sent, ['first', '/review']);
});

test('a message sent while the agent looked idle but was mid-turn joins that turn', async () => {
  // Claude can start a turn by itself (a background task finishing). A
  // message sent then goes out as a normal send, and Claude reads it inside
  // the turn it is already running - echoing no turn of its own. Without an
  // accept, the bubble stayed an open turn forever, under the work it joined.
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-absorbed'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);
  d.send = async (text) => { d.sent = [...(d.sent ?? []), text]; };
  const log = () => sessions.history(s.id).events;

  await sessions.input(s.id, 'what is taking so long?');
  await tick(); await tick();
  assert.deepEqual(d.sent, ['what is taking so long?']);
  const id = log().find((e) => e.type === 'turn.start' && e.text === 'what is taking so long?').turnId;
  d.push('input.consumed', { inputId: id });
  assert.ok(log().some((e) => e.type === 'turn.accept' && e.turnId === id), 'the bubble joins the running turn');
  // Said again, it accepts nothing twice.
  d.push('input.consumed', { inputId: id });
  assert.equal(log().filter((e) => e.type === 'turn.accept').length, 1);
});

test('stop drops a message handed over but not yet used', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-steer-stop'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);
  await sessions.input(s.id, 'first');
  d.push('item.start', { id: 'cmd1', kind: 'command', turnId: 't1' });
  await sessions.input(s.id, 'never mind');
  await tick(); await tick();
  const id = sessions.history(s.id).events.find((e) => e.text === 'never mind').turnId;
  await sessions.interrupt(s.id);
  assert.ok(sessions.history(s.id).events.some((e) => e.type === 'turn.remove' && e.turnId === id));
});

test('stop puts a handed-over message back in line when the CLI drops it with the reply', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const events = new EventLog(join(process.env.HELM_DIR, 'events-steer-stop-next'));
  const sessions = new Sessions({ events, makeDriver: (engine, opts) => Object.assign(new FakeDriver({ engine, ...opts }), { dropsHandedOnInterrupt: true }) });
  const tick = () => new Promise((r) => setTimeout(r, 0));
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const d = FakeDriver.made.at(-1);
  await sessions.input(s.id, 'first');
  d.push('item.start', { id: 'cmd1', kind: 'command', turnId: 't1' });
  await sessions.input(s.id, 'do this instead');
  await tick(); await tick();
  assert.equal(d.steered?.length, 1, 'handed over at the step');
  const stopping = sessions.interrupt(s.id);
  await tick();
  d.push('turn.done', { turnId: 't1', status: 'interrupted' });
  d.push('status', { status: 'idle' });
  await stopping;
  await tick(); await tick();
  assert.equal(d.sent.at(-1), 'do this instead', 'sent as the next message');
  const id = sessions.history(s.id).events.find((e) => e.type === 'turn.start' && e.text === 'do this instead').turnId;
  assert.ok(!sessions.history(s.id).events.some((e) => e.type === 'turn.remove' && e.turnId === id));
});

test('Stop keeps the waiting owner message while a numbered helper send has no receipt', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
  const dir = join(process.env.HELM_DIR, 'stop-numbered-helper');
  const sessions = new Sessions({
    events: new EventLog(join(dir, 'events')),
    makeDriver: (engine, options) => Object.assign(new FakeDriver({ engine, ...options }), {
      dropsHandedOnInterrupt: true,
      async interrupt() {
        this.push('turn.done', { turnId: 't1', status: 'interrupted' });
        this.push('status', { status: 'idle' });
      },
    }),
  });
  const chat = await sessions.start({ cwd: project, profileId: 'claudea' });
  const input = new NumberedInputDelivery(sessions, { dir: join(dir, 'sends') });
  t.after(async () => { input.stop(); await sessions.stop(); });
  const d = FakeDriver.made.at(-1);
  await sessions.input(chat.id, 'Current work');
  d.push('item.start', { id: 'command', kind: 'command', turnId: 't1' });
  const helper = { id: chat.id, messageId: 'e'.repeat(32), data: 'Helper result', source: 'agent' };
  const next = { id: chat.id, messageId: 'f'.repeat(32), data: 'Next owner request', delivery: 'queue' };
  await input.deliver(helper);
  await until(() => d.steered?.length === 1 && input.status(helper.messageId).delivery.state === 'sent');
  await input.deliver(next);
  assert.deepEqual(await sessions.interrupt(chat.id), { ok: true, next: true });
  await until(() => d.sent.some(text => text.includes(next.data)));
  assert.equal(d.sent.some(text => text.includes(helper.data)), false);
  assert.equal(input.status(helper.messageId).delivery.accepted, false);
});

for (const { name, ownerWaiting, refusal, inbox, resumeOnIdle, enabled } of [
  { name: 'Pi Stop keeps the unread helper when the owner also waits', ownerWaiting: true, enabled: true },
  { name: 'Pi Stop keeps the unread helper when only the helper waits', ownerWaiting: false, enabled: true },
  { name: 'Pi Stop sends an unread helper when the chat becomes idle', ownerWaiting: false, resumeOnIdle: true, enabled: true },
  { name: 'Pi keeps a refused helper for the next turn with OFF', refusal: true, enabled: false },
  { name: 'Pi keeps a refused helper for the next turn with ON', refusal: true, enabled: true },
  { name: 'Pi removes an inbox read from its own queue across a setting change', inbox: true, enabled: false },
]) test(name, async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { PiDriver } = await import('../packages/connect/src/drivers/pi.js');
  const { MachineInputDelivery } = await import('../packages/connect/src/machine-input-delivery.js');
  const path = join(process.env.HELM_DIR, 'profiles.json'), before = readFileSync(path, 'utf8');
  const cmd = join(project, 'stop-test-pi');
  writeFileSync(cmd, "#!/bin/sh\necho 1.6.0\n", { mode: 0o700 });
  const profile = { id: 'stop-pi', engine: 'pi', cmd, source: 'custom' };
  const file = JSON.parse(before);
  file.profiles.push(profile);
  writeFileSync(path, JSON.stringify(file));
  t.after(() => { writeFileSync(path, before); rmSync(cmd, { force: true }); });

  const writes = [], queued = [], read = [];
  let notice, exited, releases = 0, stopped = false;
  const emit = event => notice(JSON.stringify(event) + '\n');
  const echo = text => {
    read.push(text);
    emit({ type: 'message_start', message: { role: 'user', content: text } });
  };
  const close = () => { releases++; queued.length = 0; queueMicrotask(() => exited({ code: 0 })); };
  const procHost = Object.assign(new EventEmitter(), {
    hasProc: () => false, openProc: async () => {}, detach() {},
    procPipe: () => ({
      onData(fn) { notice = fn; }, onExit(fn) { exited = fn; }, detach() {},
      end: close, kill: close,
      write(line) {
        const { id, type, message, streamingBehavior } = JSON.parse(line);
        queueMicrotask(() => {
          const answer = data => emit({ type: 'response', id, command: type, success: true, data });
          if (type === 'get_state') return answer({ sessionId: 'fake-pi',
            pendingMessageCount: ownerWaiting === false && !resumeOnIdle ? undefined : queued.length });
          if (type === 'clear_queue') return answer({ steering: queued.splice(0), followUp: [] });
          if (type === 'abort') {
            stopped = true;
            emit({ type: 'agent_end', messages: [], willRetry: false });
            emit({ type: 'agent_settled', aborted: true });
            return;
          }
          if (type !== 'prompt') return answer({});
          writes.push(message);
          if (streamingBehavior === 'steer') {
            if (refusal) return emit({ type: 'response', id, command: type, success: false, error: 'Pi cannot take a steer now.' });
            queued.push(message);
            return answer({ disposition: 'queued' });
          }
          answer({});
          emit({ type: 'agent_start' });
          for (const body of queued.splice(0)) echo(body);
          echo(message);
          if (!stopped) return;
          emit({ type: 'agent_end', messages: [], willRetry: false });
          emit({ type: 'agent_settled' });
        });
      },
    }),
  });
  const sessions = new Sessions({ procHost, makeDriver: (_engine, opts) => new PiDriver(opts) });
  const router = new MachineInputDelivery(sessions, { dir: mkdtempSync(join(project, 'pi-sends-')) });
  router.enabled = enabled;
  t.after(async () => { router.stop(); await sessions.stop(); });
  const chat = await sessions.start({ cwd: project, profileId: profile.id });
  const helperId = 'b'.repeat(32);
  const help = `[Helm agent message ${helperId}]\nCheck the build.`;
  await sessions.input(chat.id, 'Current reply');
  await router.deliver({ id: chat.id, data: help, messageId: helperId, source: 'agent' });
  if (inbox) {
    await until(() => queued.length === 1, 'the older unread helper message');
    router.enabled = true;
    const peerId = 'c'.repeat(32);
    const peer = `[Helm agent message ${peerId}]\nCheck the tests.`;
    await router.deliver({ id: chat.id, data: peer, messageId: peerId, source: 'agent' });
    await until(() => queued.length === 2, 'both unread helper messages');
    assert.equal(await router.legacy.acknowledge(chat.id, helperId, 'local'), true);
    assert.deepEqual(queued, []);
    assert.equal(router.numbered.status(peerId).delivery.state, 'queued');
    stopped = true;
    emit({ type: 'agent_end', messages: [], willRetry: false });
    emit({ type: 'agent_settled' });
    await until(() => read.at(-1) === peer, 'the other helper’s next turn');
    assert.deepEqual(read, ['Current reply', peer]);
    return;
  }
  if (refusal) {
    await until(() => sessions.events.tail(chat.id, 0).some(e => e.type === 'turn.deliver' && e.requeued), 'the refused helper back in the queue');
    stopped = true;
    emit({ type: 'agent_end', messages: [], willRetry: false });
    emit({ type: 'agent_settled' });
    await until(() => read.at(-1) === help, 'the helper’s next turn');
    assert.deepEqual(writes, ['Current reply', help, help]);
    assert.deepEqual(read, ['Current reply', help]);
    return;
  }
  await until(() => queued.length === 1, 'the unread helper message');
  const next = { id: chat.id, data: 'Next owner message', messageId: 'c'.repeat(32), delivery: 'queue' };
  if (ownerWaiting) await router.deliver(next);
  assert.equal(router.numbered.status(helperId).delivery.accepted, false);
  if (resumeOnIdle) {
    assert.deepEqual(await sessions.interrupt(chat.id), { ok: true, next: true });
    await until(() => router.numbered.status(helperId).delivery.accepted, 'the helper reaches Pi on idle');
    assert.deepEqual(writes, ['Current reply', help, help]);
    assert.deepEqual(read, ['Current reply', help]);
    return;
  }
  if (!ownerWaiting) t.mock.timers.enable({ apis: ['setTimeout'] });
  assert.deepEqual(await sessions.interrupt(chat.id), { ok: true, next: true });
  if (!ownerWaiting) {
    t.mock.timers.tick(31 * 60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(releases, 0, 'idle cleanup must keep Pi and its unread input');
    await sessions.release(chat.id);
    assert.equal(releases, 0, 'an early idle release must also keep the input');
    t.mock.timers.reset();
    assert.equal(router.numbered.status(helperId).delivery.state, 'sent');
    await router.deliver(next);
  }
  await until(() => read.at(-1) === 'Next owner message', 'the next owner turn');
  assert.deepEqual(writes, ['Current reply', help, 'Next owner message']);
  assert.deepEqual(read, ['Current reply', help, 'Next owner message']);
  assert.equal(router.numbered.status(helperId).delivery.accepted, true);
});

/** Codex's real order: the thread reports idle a few ms before its turn completes. */
class IdleFirstDriver extends FakeDriver {
  push(type, payload) {
    // The real base driver drops a repeated status.
    if (type === 'status' && payload.status === this.status) return;
    super.push(type, payload);
  }
  async send(text, { inputId } = {}) {
    this.sent = [...(this.sent ?? []), text];
    this.turnNumber = (this.turnNumber ?? 0) + 1;
    this.turn = `codex-${this.turnNumber}`;
    this.push('status', { status: 'working' });
    this.push('turn.start', { turnId: this.turn, text, inputId });
  }
  async finish({ done = true } = {}) {
    const turnId = this.turn;
    this.push('status', { status: 'idle' });
    await new Promise((r) => setTimeout(r, 5));
    if (!done) return;
    this.push('turn.done', { turnId, status: 'ok' });
    this.turn = null;
    this.push('status', { status: 'idle' });
  }
}

test('a turn that reports idle before it finishes does not let the next message in early', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-idle-first')),
    makeDriver: (engine, opts) => new IdleFirstDriver({ engine, ...opts }),
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => sessions.kill(s.id));
  const d = FakeDriver.made.at(-1);
  const tick = () => new Promise((r) => setTimeout(r, 10));
  const log = () => sessions.history(s.id).events;
  const seqOf = (type, turnId) => log().find((e) => e.type === type && e.turnId === turnId)?.seq;

  await sessions.input(s.id, 'first');
  await sessions.input(s.id, 'second', { delivery: 'queue' });
  await sessions.input(s.id, 'third', { delivery: 'queue' });
  await d.finish();
  await tick();
  assert.deepEqual(d.sent, ['first', 'second'], 'one message per finished turn');
  assert.ok(seqOf('turn.start', 'codex-2') > seqOf('turn.done', 'codex-1'), 'the next turn starts after the last one is done');
  assert.equal(sessions.get(s.id).status, 'working', 'the new turn keeps the chat running');

  // Typed in the gap between "idle" and "done": it waits too.
  const idle = d.finish();
  await new Promise((r) => setTimeout(r, 1));
  await sessions.input(s.id, 'typed in the gap');
  assert.equal(log().findLast((e) => e.type === 'turn.start').queued, true);
  await idle; await tick();
  assert.deepEqual(d.sent, ['first', 'second', 'third']);
  assert.equal(sessions.get(s.id).status, 'working');
});

test('a provider that goes idle without finishing its turn still lets the queue move', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-idle-no-done')),
    makeDriver: (engine, opts) => new IdleFirstDriver({ engine, ...opts }),
    turnSettleMs: 30,
  });
  const s = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => sessions.kill(s.id));
  const d = FakeDriver.made.at(-1);
  await sessions.input(s.id, 'first');
  await sessions.input(s.id, 'second', { delivery: 'queue' });
  await d.finish({ done: false });
  assert.deepEqual(d.sent, ['first'], 'held while the turn may still be closing');
  await until(() => d.sent.length >= 2, 'the queued message');
  assert.deepEqual(d.sent, ['first', 'second'], 'the idle agent gets the queued message');
  assert.equal(sessions.get(s.id).status, 'working');
});

test('older turns a provider never closed do not read as live or stopped after a restart', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-superseded-restart');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => original.kill(s.id));
  // Claude echoes a message handed over mid-run as its own turn and closes
  // only the last turn of the run when its result arrives.
  for (const e of [
    { type: 'turn.start', turnId: 'echo-1', text: 'Fix the bug' },
    { type: 'turn.start', turnId: 'echo-2', text: 'Also run the tests' },
    { type: 'turn.done', turnId: 'echo-2', status: 'ok' },
    { type: 'status', status: 'idle' },
  ]) original.events.append(s.id, e);

  // The hosted process survived and is idle.
  const alive = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => true }),
  });
  await alive.resume();
  assert.equal(FakeDriver.made.findLast((d) => d.procId === s.id).openTurn(), null, 'the rebound process is not handed a finished run');
  assert.equal(alive.get(s.id).status, 'idle');
  await alive.stop();

  // The process is gone: the finished run is not a stopped one.
  original.events.append(s.id, { type: 'turn.start', turnId: 'echo-3', text: 'Old' });
  original.events.append(s.id, { type: 'turn.start', turnId: 'echo-4', text: 'Newest' });
  original.events.append(s.id, { type: 'turn.done', turnId: 'echo-4', status: 'ok' });
  const dead = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
  });
  await dead.resume();
  assert.equal(dead.get(s.id).recovery, undefined, 'no false "the agent stopped" warning');
  const settled = dead.history(s.id).events.filter((e) => e.type === 'turn.done' && ['echo-1', 'echo-3'].includes(e.turnId));
  assert.deepEqual(settled.map((e) => e.status), ['ok', 'ok']);
  assert.equal(settled.some((e) => e.error), false);
});

test('an agent process that dies before rebind stops its turn but keeps queued messages queued', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-proc-gone-queue');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => original.kill(s.id));
  await original.input(s.id, 'active turn');
  await original.input(s.id, 'next task');
  const ticket = original.history(s.id).events.find((e) => e.type === 'turn.start' && e.queued).turnId;

  let alive = true;
  const procHost = Object.assign(new EventEmitter(), { hasProc: () => alive });
  const restarted = new Sessions({ events: new EventLog(dir), makeDriver, procHost });
  t.after(() => restarted.stop());
  const resuming = restarted.resume();
  // The process exits while the new daemon is still binding to it.
  alive = false;
  procHost.emit('proc.exit', { id: s.id });
  await resuming;
  await until(() => FakeDriver.made.findLast((d) => d.procId === s.id)?.sent?.includes('next task'), 'the waiting message');
  const events = restarted.history(s.id).events;
  assert.equal(events.find((e) => e.type === 'turn.done' && e.turnId === 't1')?.status, 'interrupted', 'the running turn did stop');
  assert.equal(events.some((e) => e.type === 'turn.done' && e.turnId === ticket && e.status === 'interrupted'), false,
    'the waiting message is not shown as stopped');
  assert.deepEqual(FakeDriver.made.findLast((d) => d.procId === s.id).sent, ['next task'], 'and it is sent once the agent is free');
});

test('a detached Codex account process exit settles its own chats before rebind', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const { codexProcId } = await import('../packages/connect/src/hosted-process.js');
  const profilesPath = join(process.env.HELM_DIR, 'profiles.json');
  const previousProfiles = readFileSync(profilesPath, 'utf8');
  const profiles = JSON.parse(previousProfiles);
  profiles.profiles.push({ id: 'codex', engine: 'codex', cmd: 'codex', env: { CODEX_HOME: '/tmp/helm-test-account' }, source: 'alias' });
  writeFileSync(profilesPath, JSON.stringify(profiles));
  t.after(() => writeFileSync(profilesPath, previousProfiles));
  const dir = join(process.env.HELM_DIR, 'events-codex-account-exit');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const original = new Sessions({ events: new EventLog(dir), makeDriver, nativeDiscovery: false,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }) });
  const first = await original.start({ cwd: '/tmp', profileId: 'codex' });
  const second = await original.start({ cwd: '/tmp', profileId: 'codex' });
  const other = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  for (const s of [first, second, other]) await original.input(s.id, `Work ${s.id}`);
  await original.stop();
  const host = Object.assign(new EventEmitter(), { hasProc: () => true });
  const restarted = new Sessions({ events: new EventLog(dir), makeDriver, nativeDiscovery: false, procHost: host });
  restarted.machineInputDelivery = { enabled: true };
  t.after(() => restarted.stop());
  const resuming = restarted.resume();
  host.emit('proc.exit', { id: codexProcId('codex', { CODEX_HOME: '/tmp/helm-test-account' }) });
  for (const s of [first, second]) {
    assert.ok(restarted.history(s.id).events.some(e => e.type === 'turn.done' && e.turnId === 't1' && e.status === 'interrupted'));
  }
  assert.equal(restarted.history(other.id).events.some(e => e.type === 'turn.done' && e.turnId === 't1'), false);
  await resuming;
});

test('an exit before restart recovery keeps an unsent message waiting', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-exit-before-recovery');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const host = () => Object.assign(new EventEmitter(), { hasProc: () => false });
  const original = new Sessions({ events: new EventLog(dir), makeDriver, nativeDiscovery: false, procHost: host() });
  const session = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  await original.input(session.id, 'Active work');
  await original.input(session.id, 'Still waiting', { delivery: 'queue' });
  const ticket = original.history(session.id).events.find(e => e.type === 'turn.start' && e.text === 'Still waiting').turnId;
  await original.stop();
  const procHost = host();
  const restarted = new Sessions({ events: new EventLog(dir), makeDriver, nativeDiscovery: false, procHost });
  restarted.machineInputDelivery = { enabled: true };
  t.after(() => restarted.stop());
  procHost.emit('proc.exit', { id: session.id });
  assert.equal(restarted.history(session.id).events.some(e => e.type === 'turn.done' && e.turnId === ticket), false);
  await restarted.resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(FakeDriver.made.findLast(d => d.procId === session.id).sent, ['Still waiting']);
});

test('a message sent while a restart is still rebinding shares the one connection', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-rebind-single-driver');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const original = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
  });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => original.kill(s.id));
  await original.input(s.id, 'hello');
  const d = FakeDriver.made.at(-1);
  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });

  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver, procHost: Object.assign(new EventEmitter(), { hasProc: () => true }),
  });
  t.after(() => restarted.stop());
  const before = FakeDriver.made.length;
  const resuming = restarted.resume();
  await restarted.input(s.id, 'typed right after the restart');
  await resuming;
  const mine = FakeDriver.made.slice(before).filter((driver) => driver.procId === s.id);
  assert.equal(mine.length, 1, 'one driver for the one surviving process');
  assert.deepEqual(mine[0].sent, ['typed right after the restart']);
});

test('a queued message under a caller-chosen id is sent after a restart, not marked stopped', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-named-ticket-restart');
  const makeDriver = (engine, opts) => new FakeDriver({ engine, ...opts });
  const procHost = Object.assign(new EventEmitter(), { hasProc: () => false });
  const original = new Sessions({ events: new EventLog(dir), makeDriver, procHost });
  const s = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => original.kill(s.id));
  await original.input(s.id, 'active turn');
  await original.input(s.id, 'Continue the handed-off work', { turnId: 'handoff-queued-1' });
  assert.equal(original.history(s.id).events.at(-1).queued, true);

  const restarted = new Sessions({ events: new EventLog(dir), makeDriver, procHost });
  t.after(() => restarted.stop());
  await restarted.resume();
  await until(() => FakeDriver.made.findLast((d) => d.procId === s.id)?.sent?.includes('Continue the handed-off work'), 'the queued message');
  assert.equal(restarted.turnState(s.id, 'handoff-queued-1'), 'open', 'still waiting, not stopped');
  assert.deepEqual(FakeDriver.made.findLast((d) => d.procId === s.id).sent, ['Continue the handed-off work']);
});

test('a delegated task stays working when a restart tidies an old card beside its live turn', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const dir = join(process.env.HELM_DIR, 'events-delegation-restart');
  const original = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
  });
  const parent = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  const child = await original.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => original.kill(child.id));
  t.after(() => original.kill(parent.id));
  original.get(child.id).delegation = { parentId: parent.id, status: 'working', notifyParent: false, depth: 1, task: 'Review' };
  original.rename(child.id, 'Review');
  await original.input(child.id, 'Review');
  // Claude echoes a message handed over mid-run as a newer turn; the first
  // card stays open beside it.
  FakeDriver.made.findLast((d) => d.procId === child.id).push('turn.start', { turnId: 'echo-latest', text: 'Also check the tests' });

  // The real driver drops a repeated status, so the rebind's "working"
  // cannot repair a delegation the restore wrongly finished.
  const restarted = new Sessions({
    events: new EventLog(dir), makeDriver: (engine, opts) => new IdleFirstDriver({ engine, ...opts }),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => true }),
  });
  t.after(() => restarted.stop());
  await restarted.resume();
  const log = restarted.history(child.id).events;
  assert.equal(log.find((e) => e.type === 'turn.done' && e.turnId === 't1')?.status, 'ok', 'the old card is tidied');
  assert.equal(log.some((e) => e.type === 'turn.done' && e.turnId === 'echo-latest'), false, 'the live turn is kept');
  assert.equal(restarted.get(child.id).status, 'working');
  assert.equal(restarted.get(child.id).delegation.status, 'working', 'the task is not finished');
  assert.equal(restarted.get(parent.id).team?.working, 1, 'the parent still shows it working');
});

test('a command card mid-task neither finishes a delegated task nor reports to its parent', async (t) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-command-card-delegation')),
    makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }),
  });
  const parent = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  const child = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  t.after(() => sessions.kill(child.id));
  t.after(() => sessions.kill(parent.id));
  sessions.get(child.id).delegation = { parentId: parent.id, parentGeneration: 0, status: 'working', notifyParent: true, depth: 1, task: 'Review' };
  const parentDriver = FakeDriver.made.findLast((d) => d.procId === parent.id);
  await sessions.input(child.id, 'Review');
  const d = FakeDriver.made.findLast((driver) => driver.procId === child.id);
  // Devin's /usage (ACP) or Codex's /status: a local card beside the work.
  d.push('turn.start', { turnId: 'command-usage', text: '/usage', local: true });
  d.push('item.start', { id: 'usage-text', kind: 'text', turnId: 'command-usage' });
  d.push('item.delta', { id: 'usage-text', text: 'Quota: 40% used' });
  d.push('item.done', { id: 'usage-text', status: 'ok' });
  d.push('turn.done', { turnId: 'command-usage', status: 'ok' });
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(sessions.get(child.id).delegation.status, 'working', 'the task is still running');
  assert.equal(sessions.get(parent.id).team?.working ?? 1, 1);
  assert.equal(parentDriver.sent, undefined, 'the parent is not told the task finished');

  d.push('turn.done', { turnId: 't1', status: 'ok' });
  d.push('status', { status: 'idle' });
  await until(() => sessions.get(child.id).delegation.status === 'done', 'the task to finish');
  assert.equal(parentDriver.sent?.length, 1, 'the real end is reported once');
  assert.match(parentDriver.sent[0], /hello/, 'with the task reply');
  assert.doesNotMatch(parentDriver.sent[0], /Quota/, 'not the command card');
});

test('opening a chat whose folder was removed does not start its agent there', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const { mkdirSync } = await import('node:fs');
  const folder = join(process.env.HELM_DIR, 'merged-helper-worktree'); mkdirSync(folder);
  const events = new EventLog(join(process.env.HELM_DIR, 'events-missing-folder'));
  const first = new Sessions({ events, makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  const session = await first.start({ cwd: folder, profileId: 'claudea' });
  await first.stop();
  rmSync(folder, { recursive: true, force: true });
  let made = 0;
  const later = new Sessions({ events, makeDriver: (engine, opts) => { made += 1; return new FakeDriver({ engine, ...opts }); } });
  assert.deepEqual(await later.commands(session.id), []);
  assert.equal(made, 0, 'no agent is started just to fill the / menu');
  assert.equal(later.history(session.id).events.filter((e) => e.type === 'error').length, 0, 'nothing red is added to the chat');
  await later.stop();
});


test('a cleaned startup failure retries one reserved chat after restart', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { mkdirSync } = await import('node:fs');
  const dir = join(process.env.HELM_DIR, 'retry-receipts');
  mkdirSync(dir, { recursive: true });
  let fail = true;
  const sessions = new Sessions({ makeDriver: (engine, opts) =>
    fail ? new FailingDriver(opts) : new FakeDriver(opts) });
  sessions.machineInputDelivery = { enabled: true };
  t.after(() => sessions.stop());
  const params = { startId: 'f'.repeat(32), quick: true, profileId: 'claudea' };
  await assert.rejects(new StartReceipts(sessions, dir).start(params), /initialize failed/);
  fail = false;
  const recovered = await new StartReceipts(sessions, dir).start(params);
  assert.ok(recovered.engineSessionId);
  assert.equal((await new StartReceipts(sessions, dir).start(params)).id, recovered.id);
});
