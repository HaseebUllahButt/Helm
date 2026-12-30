import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// After a daemon restart the agent processes it hosted are still running.
// Listening to them again can fail (a busy machine times the check out).
// That failure must not read as "task failed" on a chat that had nothing in
// flight; a chat that was working is held, marked, and retried.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-reattach-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [{ id: 'claudea', label: 'Claude', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' },
    { id: 'codex', label: 'Codex', engine: 'codex', cmd: 'codex', args: [], env: {}, source: 'alias' }],
}));

class FakeDriver extends EventEmitter {
  static failStarts = new Set();
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.status = 'idle';
    this.engineSessionId = opts.engineSessionId ?? 'engine-1';
    this.pending = new Map();
  }
  push(type, payload) { if (type === 'status') this.status = payload.status; this.emit('event', { type, ...payload }); }
  async start() {
    this.starts = (this.starts ?? 0) + 1;
    if (FakeDriver.failStarts.has(this.env.HELM_SESSION_ID)) throw new Error('codex live thread read failed: Codex thread/read timed out');
    this.started = true;
  }
  async send(text) {
    this.sent = (this.sent ?? []).concat(text);
    this.push('status', { status: 'working' });
    this.push('turn.start', { turnId: `t${this.sent.length}`, text });
  }
  finish(turnId, extra = {}) {
    this.push('turn.done', { turnId, status: 'ok', ...extra });
    this.push('status', { status: 'idle' });
  }
  async kill() {}
  suspend() {}
}

const setup = (name, extra = {}) => {
  const drivers = new Map();
  const make = async () => {
    const { Sessions } = await import('../packages/connect/src/sessions.js');
    const { EventLog } = await import('../packages/connect/src/events.js');
    return new Sessions({
      events: new EventLog(join(process.env.HELM_DIR, `events-${name}`)),
      // Every hosted process survived the restart.
      procHost: Object.assign(new EventEmitter(), { hasProc: () => true, procPipe: () => null }),
      makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.set(opts.env.HELM_SESSION_ID, d); return d; },
      reattachRetryMs: 30,
      ...extra,
    });
  };
  return { make, drivers };
};
/** Wait until the chats reach a state; fail after a few seconds. */
async function until(fn, ms = 5000) {
  const stop = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > stop) throw new Error('timed out waiting for the chat');
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  // Let the last answer's follow-up work finish before checking what stayed the same.
  await new Promise(setImmediate);
}

test('a failed reconnect leaves an idle chat idle and quiet, but holds and marks one that was working', async () => {
  const { make, drivers } = setup('idle-vs-busy');
  const first = await make();
  const idle = await first.start({ cwd: '/tmp', profileId: 'claudea' });
  await first.input(idle.id, 'hello');
  drivers.get(idle.id).finish('t1');
  const busy = await first.start({ cwd: '/tmp', profileId: 'claudea' });
  await first.input(busy.id, 'work on it');
  await until(() => first.get(busy.id).status === 'working');
  assert.equal(first.get(busy.id).status, 'working');
  await first.stop();

  FakeDriver.failStarts.add(idle.id); FakeDriver.failStarts.add(busy.id);
  const again = await make();
  await again.resume();
  await until(() => drivers.get(idle.id)?.starts && again.get(busy.id).recovery?.kind === 'error');
  const quiet = again.get(idle.id);
  assert.equal(quiet.status, 'idle');
  assert.equal(quiet.recovery, undefined, 'nothing was in flight, so nothing failed');
  assert.notEqual(quiet.queuePaused, true);
  const held = again.get(busy.id);
  assert.equal(held.status, 'idle');
  assert.equal(held.recovery?.kind, 'error');
  assert.match(held.recovery.message, /Helm did not reconnect/);
  assert.equal(held.queuePaused, true);

  // The next retry reaches the agent: the mark goes and the queue moves.
  FakeDriver.failStarts.clear();
  await until(() => again.get(busy.id).recovery === undefined);
  assert.equal(again.get(busy.id).recovery, undefined, 'a retry that connects clears the mark');
  assert.notEqual(again.get(busy.id).queuePaused, true);
  await again.stop();
});

test('a mark left by an earlier restart clears when the chat has nothing in flight', async () => {
  const { make, drivers } = setup('stale-mark');
  const first = await make();
  const s = await first.start({ cwd: '/tmp', profileId: 'claudea' });
  await first.input(s.id, 'hello'); drivers.get(s.id).finish('t1');
  // What the old daemon left behind: a failed-reconnect mark on an idle chat.
  first.get(s.id).recovery = { kind: 'error', message: 'Could not reconnect to the agent: Codex thread/read timed out', at: Date.now() };
  first.get(s.id).queuePaused = true;
  await first.stop();
  FakeDriver.failStarts.add(s.id);
  const again = await make();
  await again.resume();
  await until(() => drivers.get(s.id)?.starts && again.get(s.id).recovery === undefined);
  assert.equal(again.get(s.id).recovery, undefined);
  assert.notEqual(again.get(s.id).queuePaused, true);
  FakeDriver.failStarts.clear();
  await again.stop();
});

test('a stale mark also clears when the process it was about is gone', async () => {
  const { make, drivers } = setup('stale-dead', { procHost: Object.assign(new EventEmitter(), { hasProc: () => false, procPipe: () => null }) });
  const first = await make();
  const s = await first.start({ cwd: '/tmp', profileId: 'claudea' });
  await first.input(s.id, 'hello'); drivers.get(s.id).finish('t1');
  first.get(s.id).recovery = { kind: 'error', message: 'Could not reconnect to the agent: Codex thread/read timed out', at: Date.now() };
  first.get(s.id).queuePaused = true;
  await first.stop();
  const again = await make();
  await again.resume();
  assert.equal(again.get(s.id).recovery, undefined);
  assert.notEqual(again.get(s.id).queuePaused, true);
  await again.stop();
});

test('a finished Codex chat waits for its next message; a busy one is reattached', async () => {
  const { make, drivers } = setup('idle-codex');
  const first = await make();
  const [idle, busy] = [await first.start({ cwd: '/tmp', profileId: 'codex' }), await first.start({ cwd: '/tmp', profileId: 'codex' })];
  for (const s of [idle, busy]) await first.input(s.id, 'hi');
  drivers.get(idle.id).finish('t1');
  await first.stop();
  drivers.clear();
  const again = await make();
  await again.resume();
  assert.deepEqual([idle, busy].map((s) => drivers.has(s.id)), [false, true]);
  drivers.get(busy.id).finish('t1');
  await again.input(idle.id, 'more');
  assert.match(drivers.get(idle.id).sent.at(-1), /more/);
  drivers.get(idle.id).finish('t1');
  await again.stop();
});

test('a start skips a finished chat until its log changes', async () => {
  const { make, drivers } = setup('finished-log', { procHost: Object.assign(new EventEmitter(), { hasProc: () => false, procPipe: () => null }) });
  let sessions = await make();
  const { id } = await sessions.start({ cwd: '/tmp', profileId: 'claudea' });
  await sessions.input(id, 'hi'); drivers.get(id).finish('t1');
  const restart = async () => {
    await sessions.stop();
    sessions = await make();
    const read = new Set();
    for (const name of ['glance', 'tail']) {
      const real = sessions.events[name].bind(sessions.events);
      sessions.events[name] = (chat, ...rest) => { read.add(chat); return real(chat, ...rest); };
    }
    await sessions.resume();
    return read.has(id);
  };
  assert.equal(await restart(), true, 'the first start reads it');
  assert.equal(await restart(), false, 'nothing changed, so nothing is read');
  assert.equal(sessions.events.pending(id).length, 0);
  // The old Helm died in the middle of a reply it had just logged.
  sessions.events.append(id, { type: 'turn.start', turnId: 't2', text: 'more' });
  assert.equal(await restart(), true);
  assert.equal(sessions.get(id).recovery?.kind, 'restart');
  // Nobody stopped it, so it goes on by itself: once, not at every restart.
  await sessions.continueCutOff(Date.now() - 5000);
  assert.equal(sessions.get(id).recovery, undefined);
  assert.match(drivers.get(id).sent.at(-1), /^Continue the previous task/);
  const sent = drivers.get(id).sent.length;
  drivers.get(id).finish('t3');
  sessions.get(id).recovery = { kind: 'restart', message: 'again', at: Date.now() };
  await sessions.continueCutOff(Date.now() - 5000);
  assert.equal(drivers.get(id).sent.length, sent);
  await sessions.stop();
});

test('reconnects run a few at a time, not all at once', async () => {
  const { make, drivers } = setup('concurrency', { reattachConcurrency: 2 });
  const first = await make();
  const ids = [];
  for (let i = 0; i < 5; i++) {
    const s = await first.start({ cwd: '/tmp', profileId: 'claudea' });
    await first.input(s.id, 'hi'); drivers.get(s.id).finish('t1'); ids.push(s.id);
  }
  await first.stop();
  let running = 0, peak = 0;
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const again = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-concurrency')),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => true, procPipe: () => null }),
    reattachConcurrency: 2,
    makeDriver: (engine, opts) => {
      const d = new FakeDriver({ engine, ...opts });
      d.start = async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 15)); running--; };
      return d;
    },
  });
  await again.resume();
  assert.equal(peak, 2);
  await again.stop();
});

test('one account reconnecting slowly does not hold back another account', async () => {
  const { make, drivers } = setup('per-account', { reattachConcurrency: 1 });
  const first = await make();
  for (const profileId of ['claudea', 'claudea', 'codex', 'codex']) {
    const s = await first.start({ cwd: '/tmp', profileId });
    await first.input(s.id, 'hi');
    // A finished Codex chat is not reattached at all.
    if (profileId !== 'codex') drivers.get(s.id).finish('t1');
  }
  await first.stop();
  let running = 0, peak = 0;
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const again = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-per-account')),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => true, procPipe: () => null }),
    reattachConcurrency: 1,
    makeDriver: (engine, opts) => {
      const d = new FakeDriver({ engine, ...opts });
      d.start = async () => { running++; peak = Math.max(peak, running); await new Promise((r) => setTimeout(r, 15)); running--; };
      return d;
    },
  });
  await again.resume();
  assert.equal(peak, 2, 'each account reconnects one at a time, and the two accounts at once');
  await again.stop();
});

test('a reconnect that never answers does not hold back a new chat', async () => {
  const { make, drivers } = setup('stuck-reconnect');
  const first = await make();
  const old = await first.start({ cwd: '/tmp', profileId: 'codex' });
  await first.input(old.id, 'hi'); drivers.get(old.id).finish('t1');
  await first.stop();
  let answer;
  const stuck = new Promise((resolve) => { answer = resolve; });
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const again = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, 'events-stuck-reconnect')),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => true, procPipe: () => null }),
    makeDriver: (engine, opts) => {
      const d = new FakeDriver({ engine, ...opts });
      if (opts.env.HELM_SESSION_ID === old.id) d.start = () => stuck;
      return d;
    },
  });
  let restored;
  const ready = new Promise((resolve) => { restored = resolve; });
  let finished = false;
  const resumed = again.resume({ onRestored: restored }).then(() => { finished = true; });
  await ready;
  const fresh = await again.start({ quick: true, profileId: 'codex' });
  assert.equal(again.get(fresh.id).status, 'idle');
  assert.equal(finished, false, 'the old chat is still reconnecting');
  answer();
  await resumed;
  await again.stop();
});

test('a finished Codex helper fork is not reconnected after a reboot; one with work in flight is', async () => {
  const { make, drivers } = setup('helper-reboot', { procHost: Object.assign(new EventEmitter(), { hasProc: () => false, procPipe: () => null }) });
  const first = await make();
  const parent = await first.start({ cwd: '/tmp', profileId: 'codex' });
  const helper = (status) => ({ parentId: parent.id, status, codexFork: { threadId: 'parent-thread', nativeSocket: '/nonexistent/codex.sock' } });
  const done = await first.start({ cwd: '/tmp', profileId: 'codex' });
  await first.input(done.id, 'check'); drivers.get(done.id).finish('t1');
  first.get(done.id).delegation = helper('done');
  const busy = await first.start({ cwd: '/tmp', profileId: 'codex' });
  await first.input(busy.id, 'check');
  first.get(busy.id).delegation = helper('running');
  await first.stop();
  drivers.clear();
  const again = await make();
  await again.resume();
  assert.equal(drivers.has(done.id), false, 'nothing was in flight, so no agent started');
  assert.equal(again.get(done.id).status, 'idle');
  assert.equal(drivers.get(busy.id)?.started, true, 'its open turn still reconnects');
  await again.stop();
});

test('a turn that reports tokens but no price is priced at list rates, and a Claude total is not double counted', async () => {
  const { make, drivers } = setup('cost');
  const sessions = await make();
  const { priceTurn } = await import('../packages/connect/src/sessions.js');
  const codex = await sessions.start({ cwd: '/tmp', profileId: 'codex', model: 'gpt-5.5' });
  await sessions.input(codex.id, 'price me');
  const usage = { input: 12_000, output: 800, cacheRead: 10_000, inputIncludesCache: true };
  drivers.get(codex.id).finish('t1', { usage });
  const expected = priceTurn('codex', 'gpt-5.5', usage);
  await until(() => sessions.get(codex.id).costUsd > 0);
  assert.ok(expected > 0, 'the table prices this model');
  assert.equal(sessions.get(codex.id).costUsd, expected);
  // A second turn adds to it.
  await sessions.input(codex.id, 'again');
  drivers.get(codex.id).finish('t2', { usage });
  await until(() => sessions.get(codex.id).costUsd !== expected);
  assert.equal(sessions.get(codex.id).costUsd, Math.round(expected * 2 * 1e6) / 1e6);
  // Claude says what it cost itself; its tokens are not priced a second time.
  const claude = await sessions.start({ cwd: '/tmp', profileId: 'claudea', model: 'claude-opus-5-5' });
  await sessions.input(claude.id, 'hello');
  drivers.get(claude.id).finish('t1', { costTotalUsd: 0.25, usage: { input: 5000, output: 500 } });
  await until(() => sessions.get(claude.id).costUsd > 0);
  assert.equal(sessions.get(claude.id).costUsd, 0.25);
  // An unknown model stays unpriced rather than wrong.
  assert.equal(priceTurn('codex', 'gpt-made-up', usage), null);
  await sessions.stop();
});
