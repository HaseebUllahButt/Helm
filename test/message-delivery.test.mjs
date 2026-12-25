import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { messageDelivery } from '../packages/protocol/message-delivery.js';
import { MADE_WAY_NOTE, stripBrief } from '../packages/protocol/brief.js';

// When a message typed while an agent works reaches its CLI: at that CLI's
// own handover point, as its own ticket, and never lost or matched to the
// wrong waiting message on the way.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-message-delivery-'));
process.env.HELM_NO_SERVICE = '1';
// The owner's own OpenCode 2 service lives here; never ask it about test chats.
process.env.XDG_STATE_HOME = join(process.env.HELM_DIR, 'state');
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles:
  ['codex', 'claude', 'opencode', 'devin', 'opencode2', 'pi'].map((engine) => ({ id: engine, engine, cmd: engine, env: {}, source: 'alias' })),
}));
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { OpencodeDriver, Opencode2Driver } = await import('../packages/connect/src/drivers/opencode.js');
const { DevinDriver } = await import('../packages/connect/src/drivers/devin.js');
const { ClaudeDriver } = await import('../packages/connect/src/drivers/claude.js');
const tick = () => new Promise((resolve) => setImmediate(resolve));
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.engineSessionId = `engine-${Math.random().toString(36).slice(2)}`; this.status = 'idle'; this.pending = new Map(); this.sent = []; this.steered = []; this.turns = 0; }
  push(type, data) {
    if (type === 'status') this.status = data.status;
    if (type === 'permission.request') this.pending.set(data.requestId, data);
    if (type === 'permission.resolved') this.pending.delete(data.requestId);
    this.emit('event', { type, ...data });
  }
  async start() {}
  async send(text, { inputId } = {}) {
    this.sent.push(text);
    this.turnId = `native-${++this.turns}`;
    this.push('turn.start', { turnId: this.turnId, text, inputId });
    this.push('status', { status: 'working' });
    await this.onSend?.(text);
  }
  async sendWithAttachments(text, images, identity) { this.images = images; await this.send(text, identity); }
  acceptsImages() { return true; }
  async steer(text, images = [], options = {}) {
    this.steered.push({ text, images, ...options });
    await this.onSteer?.(text, images, options);
  }
  finish(status = 'ok') {
    for (const requestId of this.pending.keys()) this.push('permission.resolved', { requestId, decision: 'cancelled' });
    this.push('turn.done', { turnId: this.turnId, status });
    this.push('status', { status: 'idle' });
  }
  async interrupt() { this.interrupts = (this.interrupts ?? 0) + 1; if (this.onInterrupt) return this.onInterrupt(); this.finish('interrupted'); }
  async kill() { this.push('status', { status: 'exited' }); }
  async answer(requestId) { this.push('permission.resolved', { requestId, decision: 'allow' }); this.push('status', { status: 'working' }); }
  async setMode() {}
  async setModel() {}
  async setEffort() {}
}
async function setup(t, engine) {
  const drivers = new Map();
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, `events-${Math.random().toString(36).slice(2)}`)),
    makeDriver: (name, opts) => { const driver = new FakeDriver({ engine: name, ...opts }); drivers.set(opts.env.HELM_SESSION_ID, driver); return driver; },
  });
  t.after(() => sessions.stop());
  const session = await sessions.start({ cwd: tmpdir(), profileId: engine });
  const driver = drivers.get(session.id);
  const events = () => sessions.history(session.id).events;
  const ticket = (text) => events().findLast((event) => event.type === 'turn.start' && event.text === text)?.turnId;
  await sessions.input(session.id, 'Original task');
  return { sessions, session, driver, drivers, events, ticket };
}

test('each CLI has one handover point and unknown names cannot borrow one', () => {
  assert.deepEqual(messageDelivery('codex'), { timing: 'tool', pending: 'After next tool call' });
  assert.equal(messageDelivery('claude').timing, 'tool');
  assert.equal(messageDelivery('opencode').timing, 'loop');
  assert.deepEqual(messageDelivery('pi'), { timing: 'loop', pending: 'After current step' });
  assert.deepEqual(messageDelivery('omp'), messageDelivery('pi'));
  for (const engine of ['devin', 'opencode2', 'constructor', '__proto__', 'hasOwnProperty', undefined, null]) {
    assert.equal(messageDelivery(engine).timing, 'turn');
    assert.equal(messageDelivery(engine).pending, 'After current response');
  }
});

test('Codex takes images at a tool boundary, not while merely writing; thread context waits for the reply', async (t) => {
  const { sessions, session, driver, drivers } = await setup(t, 'codex');
  const reference = await sessions.start({ cwd: tmpdir(), profileId: 'codex' });
  await sessions.input(reference.id, 'Architecture notes');
  drivers.get(reference.id).finish();
  await sessions.input(session.id, 'Check this too', { attachments: [{ filename: 'image.png', mime: 'image/png', data: 'iVBORw0KGgo=' }] });
  await sessions.input(session.id, 'With context', { references: [reference.id] });
  await tick();
  assert.equal(driver.steered.length, 0);
  driver.push('item.start', { id: 'command', kind: 'command', turnId: driver.turnId });
  await tick();
  assert.equal(driver.steered.length, 1);
  assert.equal(driver.steered[0].text, 'Check this too');
  assert.equal(driver.steered[0].images[0].data, 'iVBORw0KGgo=');
  driver.finish(); await tick();
  assert.match(driver.sent.at(-1), /^With context\n\n/);
});

test('Claude takes the owner\'s message at once, also while it only writes; an agent\'s waits for a step', async (t) => {
  const { sessions, session, driver } = await setup(t, 'claude');
  driver.steersNow = true;
  await sessions.input(session.id, 'From a teammate', { source: 'agent' });
  await tick();
  assert.equal(driver.steered.length, 0, 'an agent\'s message waits for a step');
  driver.finish(); await tick();
  await sessions.input(session.id, 'Stop and do this');
  await tick();
  assert.equal(driver.steered.length, 1);
  assert.equal(driver.steered[0].text.split('\n')[0], 'Stop and do this');
  assert.equal(driver.steered[0].now, true);
});

test('Pi and OpenCode stop the step for the owner\'s message; a helper and an agent\'s message still join the step', async (t) => {
  for (const engine of ['pi', 'opencode']) {
    await t.test(engine, async (t) => {
      const { sessions, session, driver } = await setup(t, engine);
      driver.stopsForNow = true;
      await sessions.input(session.id, 'Stop and do this');
      await tick(); await tick();
      assert.equal(driver.interrupts, 1, 'the owner\'s message stops the step');
      assert.equal(driver.steered.length, 0);
      assert.ok(driver.sent.at(-1).startsWith(`Stop and do this\n\n${MADE_WAY_NOTE}`));
      assert.equal(stripBrief(driver.sent.at(-1)), 'Stop and do this');
      await sessions.input(session.id, 'From a teammate', { source: 'agent' });
      await tick();
      assert.equal(driver.interrupts, 1, 'an agent\'s message never stops the step');
      assert.equal(driver.steered.at(-1)?.text.split('\n')[0], 'From a teammate');
    });
  }
  await t.test('helper', async (t) => {
    const { sessions, session, driver } = await setup(t, 'pi');
    driver.stopsForNow = true;
    session.delegation = { parentId: 'lead', status: 'working' };
    await sessions.input(session.id, 'Owner to helper');
    await tick(); await tick();
    assert.equal(driver.interrupts, undefined, 'a stopped helper would report itself stopped');
    assert.equal(driver.steered.at(-1)?.text.split('\n')[0], 'Owner to helper');
  });
});

test('explicit held messages and slash commands are barriers to automatic mid-turn input', async (t) => {
  const { sessions, session, driver, ticket } = await setup(t, 'codex');
  driver.push('item.start', { id: 'command', kind: 'command', turnId: driver.turnId });
  await sessions.input(session.id, 'Held first', { delivery: 'queue' });
  await sessions.input(session.id, 'Automatic second');
  await tick();
  assert.equal(driver.steered.length, 0);
  sessions.dequeue(session.id, ticket('Held first'));
  await tick();
  assert.equal(driver.steered[0]?.text, 'Automatic second');
  await sessions.input(session.id, '/compact checkpoint');
  await sessions.input(session.id, 'After compaction');
  await tick();
  assert.equal(driver.steered.length, 1);
});

test('the chat stops reading "compacting" once the agent takes its next step, whatever closed the compaction', async (t) => {
  const { sessions, session, driver } = await setup(t, 'claude');
  driver.push('item.start', { id: 'compact-1', kind: 'tool', name: 'compact', turnId: driver.turnId, input: {} });
  assert.ok(sessions.get(session.id).compacting);
  // A helper's step runs beside it; the agent's own next step means it is over.
  driver.push('item.start', { id: 'helper-step', kind: 'tool', name: 'Bash', parentId: 'agent', turnId: driver.turnId });
  assert.ok(sessions.get(session.id).compacting);
  driver.push('item.start', { id: 'git-status', kind: 'command', turnId: driver.turnId });
  assert.equal(sessions.get(session.id).compacting, undefined);
});

test('OpenCode and Pi take a message inside their running loop; other CLIs stop the reply for the owner\'s message', async (t) => {
  for (const engine of ['opencode', 'pi', 'devin', 'opencode2']) {
    await t.test(engine, async (t) => {
      const { sessions, session, driver } = await setup(t, engine);
      const loop = engine === 'opencode' || engine === 'pi';
      // Like the real drivers: only those that read mid-reply input steer.
      if (!loop) driver.steer = undefined;
      await sessions.input(session.id, 'Follow-up');
      await tick();
      assert.equal(driver.steered.length, loop ? 1 : 0);
      if (loop) assert.equal(driver.steered[0].inputId, sessions.history(session.id).events.findLast((e) => e.text === 'Follow-up').turnId);
      else {
        await tick();
        assert.equal(driver.interrupts, 1, 'the reply makes way at once');
        assert.ok(driver.sent.at(-1).startsWith(`Follow-up\n\n${MADE_WAY_NOTE}`), 'the agent is told to go back to the stopped work');
        assert.equal(session.recovery, undefined, 'a reply that made way is not a stopped task');
        assert.equal(stripBrief(driver.sent.at(-1)), 'Follow-up', 'the chat shows only the owner\'s words');
      }
    });
  }
});

test('on a CLI without mid-reply input, agents\' messages, held messages, approvals and helpers wait for the reply', async (t) => {
  const { sessions, session, driver } = await setup(t, 'devin');
  driver.steer = undefined;
  await sessions.input(session.id, 'From a teammate', { source: 'agent' });
  await sessions.input(session.id, 'Held', { delivery: 'queue' });
  await tick(); await tick();
  assert.equal(driver.interrupts, undefined);
  driver.push('status', { status: 'blocked' });
  await sessions.input(session.id, 'While it asks');
  await tick(); await tick();
  assert.equal(driver.interrupts, undefined, 'an approval card is answered, not stopped');
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'From a teammate');
});

test('a turn the queue starts on OpenCode takes the messages behind it into its loop', async (t) => {
  const { sessions, session, driver } = await setup(t, 'opencode');
  await sessions.input(session.id, 'Held', { delivery: 'queue' });
  await sessions.input(session.id, 'Behind it');
  await tick();
  assert.equal(driver.steered.length, 0, 'the held message is a barrier');
  driver.finish(); await tick(); await tick();
  assert.equal(driver.sent.at(-1), 'Held');
  assert.equal(driver.steered[0]?.text, 'Behind it');
});

test('early reads and ticket ids cannot strand or swap identical waiting messages', async (t) => {
  const { sessions, session, driver, events } = await setup(t, 'codex');
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  driver.onSteer = (text, images, { inputId }) => driver.push('input.consumed', { text, inputId });
  await sessions.input(session.id, 'Early echo');
  await tick();
  assert.equal(events().filter((event) => event.type === 'turn.accept').length, 1);
  assert.ok(events().some((event) => event.type === 'turn.deliver'), 'the send boundary is saved before the early read');
  driver.onSteer = undefined;
  await sessions.input(session.id, 'Same text');
  await sessions.input(session.id, 'Same text');
  await tick();
  // Neither an unknown text nor an unknown id is pinned on someone else's message.
  driver.push('input.consumed', { text: 'Unknown message' });
  driver.push('input.consumed', { text: 'Same text', inputId: 'unknown-id' });
  assert.equal(events().filter((event) => event.type === 'turn.accept').length, 1);
  const identical = driver.steered.filter((item) => item.text === 'Same text');
  driver.push('input.consumed', { text: 'Same text', inputId: identical[1].inputId });
  driver.push('input.consumed', { text: 'Same text', inputId: identical[0].inputId });
  assert.deepEqual(events().filter((event) => event.type === 'turn.accept').slice(1).map((event) => event.turnId), [identical[1].inputId, identical[0].inputId]);
});

test('a failed Stop does not send a handed message a second time', async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'claude');
  driver.dropsHandedOnInterrupt = true;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Handed once');
  await tick();
  assert.equal(driver.steered.length, 1);
  driver.onInterrupt = () => { throw new Error('stop failed'); };
  await assert.rejects(sessions.interrupt(session.id), /stop failed/);
  driver.push('input.consumed', { text: 'Handed once', inputId: ticket('Handed once') });
  driver.finish();
  await tick();
  assert.deepEqual(driver.sent, ['Original task']);
  assert.equal(driver.steered.length, 1);
});

test('restart does not replay a queued send while its outcome is unknown', async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'devin');
  const entered = deferred(), held = deferred();
  driver.send = async text => { driver.sent.push(text); entered.resolve(); await held.promise; };
  await sessions.input(session.id, 'Queued send', { delivery: 'queue' });
  driver.finish();
  await entered.promise;
  const id = ticket('Queued send');
  await sessions.stop();
  const made = [];
  const restarted = new Sessions({ events: new EventLog(sessions.events.dir), nativeDiscovery: false,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); made.push(d); return d; } });
  t.after(() => { held.resolve(); return restarted.stop(); });
  await restarted.resume();
  await tick();
  assert.equal(made.flatMap(d => d.sent).includes('Queued send'), false);
  assert.notEqual(restarted.history(session.id).events.findLast(e => e.type === 'turn.done' && e.turnId === id)?.status, 'ok');
});

test('restart preserves an uncertain mid-turn handover without sending it again', async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'claude');
  const entered = deferred(), held = deferred();
  driver.onSteer = () => { entered.resolve(); return held.promise; };
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Uncertain handover');
  await entered.promise;
  const id = ticket('Uncertain handover');
  await sessions.stop();
  const made = [];
  const restarted = new Sessions({ events: new EventLog(sessions.events.dir), nativeDiscovery: false,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); made.push(d); return d; } });
  t.after(() => { held.resolve(); return restarted.stop(); });
  await restarted.resume();
  await tick();
  assert.equal(made.flatMap(d => d.sent).includes('Uncertain handover'), false);
  assert.notEqual(restarted.history(session.id).events.findLast(e => e.type === 'turn.done' && e.turnId === id)?.status, 'ok');
});

for (const mode of ['turn.start', 'input.consumed', 'input.observed']) test(`a surviving agent can confirm delivery after restart with ${mode}`, async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'claude');
  const held = deferred(), entered = deferred();
  driver.onSteer = () => { entered.resolve(); return held.promise; };
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Confirm after restart');
  await entered.promise;
  const id = ticket('Confirm after restart');
  const clientId = driver.steered[0].clientId;
  assert.ok(clientId, 'save a provider message identity before handing it over');
  await sessions.stop();
  let rebound;
  const restarted = new Sessions({ events: new EventLog(sessions.events.dir), nativeDiscovery: false,
    // The shared fixture index has chats from other tests. Only this
    // chat's process survived, and only its driver can echo this send.
    procHost: Object.assign(new EventEmitter(), { hasProc: id => id === session.id }),
    makeDriver: (engine, opts) => {
      const driver = new FakeDriver({ engine, ...opts });
      if (opts.env.HELM_SESSION_ID === session.id) rebound = driver;
      return driver;
    } });
  t.after(() => { held.resolve(); return restarted.stop(); });
  await restarted.resume();
  const saved = restarted.get(session.id);
  assert.equal(saved.queuePaused, true);
  assert.match(saved.recovery?.message ?? '', /may have received/);
  assert.ok(rebound);
  assert.deepEqual(rebound.sent, []);
  rebound.push('turn.done', { turnId: 'native-1', status: 'ok' });
  rebound.push('status', { status: 'idle' });
  assert.match(saved.recovery?.message ?? '', /may have received/, 'the old turn ending does not prove delivery');
  rebound.push('input.consumed', { inputId: 'unrelated', text: 'Confirm after restart' });
  rebound.push('input.consumed', { text: 'Confirm after restart' });
  assert.equal(restarted.history(session.id).events.some(e => e.type === 'turn.accept' && e.turnId === id), false,
    'the same words do not prove which message arrived');
  rebound.push(mode, { turnId: 'late-provider-turn', ...(mode === 'input.observed' ? { clientId } : { inputId: id }), text: 'Confirm after restart' });
  await tick();
  const events = restarted.history(session.id).events;
  assert.ok(events.some(e => ['turn.accept', 'turn.done'].includes(e.type) && e.turnId === id));
  assert.equal(saved.recovery, undefined);
  assert.equal(saved.queuePaused, false);
  assert.deepEqual(rebound.sent, []);
});

test('a failed handover with an unknown outcome is not retried', async t => {
  const { sessions, session, driver, ticket, events } = await setup(t, 'codex');
  const held = deferred();
  driver.onSteer = () => held.promise;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Maybe received');
  await tick();
  const id = ticket('Maybe received');
  await sessions.input(session.id, 'Wait behind it', { delivery: 'queue' });
  held.reject(new Error('connection lost'));
  await tick();
  assert.equal(session.queuePaused, true);
  driver.finish();
  await tick();
  assert.equal(driver.sent.includes('Maybe received'), false);
  assert.equal(driver.sent.includes('Wait behind it'), false);
  assert.equal(driver.steered.length, 1);
  assert.equal(events().some(e => e.type === 'turn.deliver' && e.turnId === id && e.requeued), false);
  assert.equal(events().some(e => e.type === 'turn.accept' && e.turnId === id), false);
  driver.push('input.consumed', { inputId: id, text: 'Maybe received' });
  await tick();
  assert.equal(session.queuePaused, false);
  assert.equal(driver.sent.at(-1), 'Wait behind it');
});

test('restart during Stop keeps a handed message uncertain', async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'claude');
  driver.dropsHandedOnInterrupt = true;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Stop in progress');
  await tick();
  const id = ticket('Stop in progress');
  const entered = deferred(), held = deferred();
  driver.onInterrupt = () => { entered.resolve(); return held.promise; };
  const stopping = sessions.interrupt(session.id).catch(() => {});
  await entered.promise;
  await sessions.stop();
  const made = [];
  const restarted = new Sessions({ events: new EventLog(sessions.events.dir), nativeDiscovery: false,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); made.push(d); return d; } });
  t.after(async () => { driver.finish('interrupted'); held.resolve(); await stopping; await restarted.stop(); });
  await restarted.resume();
  await tick();
  const outcome = restarted.history(session.id).events.findLast(e => e.type === 'turn.done' && e.turnId === id);
  assert.match(outcome.error, /could not confirm delivery/);
  assert.equal(made.flatMap(d => d.sent).includes('Stop in progress'), false);
  assert.equal(restarted.history(session.id).events.some(e => e.type === 'turn.accept' && e.turnId === id), false);
});

test('a handed message returns after a confirmed Stop and restart', async t => {
  const { sessions, session, driver, ticket } = await setup(t, 'claude');
  driver.dropsHandedOnInterrupt = true;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'After Stop');
  await tick();
  const id = ticket('After Stop');
  driver.onInterrupt = () => { session.queuePaused = true; driver.finish('interrupted'); };
  await sessions.interrupt(session.id);
  session.queuePaused = false;
  await sessions.stop();
  const made = [];
  const restarted = new Sessions({ events: new EventLog(sessions.events.dir), nativeDiscovery: false,
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); made.push(d); return d; } });
  t.after(() => restarted.stop());
  await restarted.resume();
  await tick();
  assert.deepEqual(made.flatMap(d => d.sent).filter(text => text === 'After Stop'), ['After Stop']);
  assert.equal(restarted.history(session.id).events.some(e => e.type === 'turn.accept' && e.turnId === id), false);
});

test('a message being handed over cannot be withdrawn, and one the CLI refuses goes back to wait', async (t) => {
  const { sessions, session, driver, ticket } = await setup(t, 'codex');
  const held = deferred();
  driver.onSteer = () => held.promise;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Reserved');
  await tick();
  assert.equal(sessions.dequeue(session.id, ticket('Reserved')).found, false);
  held.reject(Object.assign(new Error('turn no longer accepts steering'), { deliveryNotSent: true }));
  await tick();
  // Refused once, it is not offered again mid-turn: the reply's end takes it.
  driver.push('item.start', { id: 'tool-2', kind: 'tool', turnId: driver.turnId });
  await tick();
  assert.equal(driver.steered.length, 1);
  assert.equal(sessions.dequeue(session.id, ticket('Reserved')).found, true);
});

test('a refused message keeps its place ahead of messages added while the CLI was asked', async (t) => {
  const { sessions, session, driver } = await setup(t, 'codex');
  const held = deferred();
  driver.onSteer = () => held.promise;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Original follow-up');
  await tick();
  await sessions.input(session.id, 'Later follow-up', { delivery: 'queue' });
  held.reject(Object.assign(new Error('Steer refused'), { deliveryNotSent: true }));
  await tick();
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'Original follow-up');
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'Later follow-up');
});

test('a chat that says working while no turn runs sends the refused message as the next turn', async (t) => {
  const { sessions, session, driver } = await setup(t, 'codex');
  driver.finish(); await tick();
  driver.steersNow = true;
  driver.onSteer = () => { throw Object.assign(new Error('Codex has no active turn to receive this message.'), { deliveryNotSent: true }); };
  sessions.get(session.id).status = 'working';
  await sessions.input(session.id, 'Why is this stuck?').catch(() => {});
  for (let i = 0; i < 20 && driver.sent.length < 2; i++) await tick();
  assert.equal(driver.sent.at(-1), 'Why is this stuck?');
  assert.equal(driver.sent.length, 2, 'sent once');
});

test('a consumed message stays consumed when its pending steering call later fails', async (t) => {
  const { sessions, session, driver, events } = await setup(t, 'codex');
  const held = deferred();
  driver.onSteer = () => held.promise;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'Read this once');
  await tick();
  const sent = driver.steered[0];
  driver.push('input.consumed', { inputId: sent.inputId, text: sent.text });
  await sessions.input(session.id, 'Read this later', { delivery: 'queue' });
  held.reject(new Error('The call failed after the message was read'));
  await tick();
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'Read this later');
  assert.equal(driver.sent.filter(text => text === 'Read this once').length, 0);
  assert.equal(events().filter(e => e.type === 'turn.accept' && e.turnId === sent.inputId).length, 1);
});

test('a failed send cannot claim the echo of a later message with the same text', async (t) => {
  const { sessions, session, driver, events } = await setup(t, 'devin');
  driver.finish(); await tick();
  const send = driver.send;
  driver.send = async () => { throw new Error('Send failed'); };
  await assert.rejects(sessions.input(session.id, 'Same words', { turnId: 'failed-reply' }), /Send failed/);
  driver.send = send;
  await sessions.input(session.id, 'Same words', { turnId: 'fresh-reply' });
  const echo = events().findLast(e => e.type === 'turn.start' && e.turnId === driver.turnId);
  assert.equal(echo.inputId, 'fresh-reply');
});

test('Codex waits for the next tool step after an awaited handover', async (t) => {
  const { sessions, session, driver } = await setup(t, 'codex');
  const held = deferred();
  driver.onSteer = () => driver.steered.length === 1 ? held.promise : undefined;
  driver.push('item.start', { id: 'tool', kind: 'tool', turnId: driver.turnId });
  await sessions.input(session.id, 'At this boundary');
  await tick();
  await sessions.input(session.id, 'At the next boundary');
  driver.push('item.done', { id: 'tool', status: 'ok' });
  held.resolve(); await tick();
  assert.equal(driver.steered.length, 1);
  driver.push('item.start', { id: 'next-tool', kind: 'tool', turnId: driver.turnId });
  await tick();
  assert.equal(driver.steered.at(-1).text, 'At the next boundary');
});

test('a refused mid-turn message fails as its own bubble, leaving the others alone', async (t) => {
  const { sessions, session, driver, events } = await setup(t, 'opencode');
  await sessions.input(session.id, 'First injection');
  await sessions.input(session.id, 'Second injection');
  await tick();
  const [first, second] = driver.steered;
  driver.push('input.failed', { inputId: first.inputId, text: first.text, error: 'Provider refused input' });
  const failed = events().find((event) => event.type === 'turn.done' && event.turnId === first.inputId);
  assert.equal(failed?.status, 'error');
  assert.equal(failed?.error, 'Provider refused input');
  assert.ok(!events().some((event) => ['turn.done', 'turn.accept'].includes(event.type) && event.turnId === second.inputId));
  driver.push('input.consumed', { inputId: second.inputId, text: second.text });
  assert.equal(events().filter((event) => event.type === 'turn.accept' && event.turnId === second.inputId).length, 1);
  assert.equal(driver.status, 'working');
});

test('Send now on a CLI without steering cuts only the current reply and keeps the rest of the queue', async (t) => {
  const { sessions, session, driver, ticket, drivers } = await setup(t, 'devin');
  driver.steer = undefined;
  const child = await sessions.start({ cwd: tmpdir(), profileId: 'pi' });
  await sessions.input(child.id, 'Unrelated work');
  driver.push('status', { status: 'blocked' });
  await sessions.input(session.id, 'Held first', { delivery: 'queue' });
  await sessions.input(session.id, 'Send this now', { delivery: 'queue' });
  await sessions.input(session.id, 'Held last', { delivery: 'queue' });
  const id = ticket('Send this now');
  assert.deepEqual(await sessions.sendNow(session.id, id), { ok: true, found: true, sent: true });
  assert.equal(driver.sent.at(-1), `Send this now\n\n${MADE_WAY_NOTE}`);
  assert.equal(driver.interrupts, 1);
  assert.equal(session.stoppedAt, undefined);
  assert.equal(session.stopGeneration, undefined);
  assert.equal(session.recovery, undefined, 'a reply cut short to make room is not a stopped task');
  assert.equal(drivers.get(child.id).interrupts, undefined);
  assert.deepEqual(await sessions.sendNow(session.id, id), { ok: true, found: false, sent: false });
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'Held first');
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'Held last');
});

test('Send now names the chosen one of two identical waiting messages', async (t) => {
  const { sessions, session, driver, ticket, events } = await setup(t, 'devin');
  driver.steer = undefined;
  await sessions.input(session.id, 'Identical prompt', { delivery: 'queue' });
  const first = ticket('Identical prompt');
  await sessions.input(session.id, 'Identical prompt', { delivery: 'queue' });
  const second = ticket('Identical prompt');
  await sessions.sendNow(session.id, second);
  const echo = events().findLast((event) => event.type === 'turn.start' && !event.queued);
  assert.equal(echo.inputId, second);
  assert.equal(sessions.dequeue(session.id, first).found, true);
});

test('a Send now whose cancel is refused leaves the message waiting', async (t) => {
  const { sessions, session, driver, ticket } = await setup(t, 'devin');
  driver.steer = undefined;
  driver.onInterrupt = () => { throw new Error('cancel refused'); };
  await sessions.input(session.id, 'Retain this', { delivery: 'queue' });
  await assert.rejects(sessions.sendNow(session.id, ticket('Retain this')), /cancel refused/);
  assert.equal(sessions.dequeue(session.id, ticket('Retain this')).found, true);
  driver.onInterrupt = undefined;
});

test('a Send now whose cancel never settles gives up, keeps the message and stops listening', async (t) => {
  const { sessions, session, driver, ticket } = await setup(t, 'devin');
  driver.steer = undefined;
  driver.onInterrupt = async () => {};
  await sessions.input(session.id, 'Timed out', { delivery: 'queue' });
  const listeners = driver.listenerCount('event');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const sending = sessions.sendNow(session.id, ticket('Timed out'));
  const rejected = assert.rejects(sending, /still waiting/);
  await tick();
  t.mock.timers.tick(15_000);
  await rejected;
  t.mock.timers.reset();
  assert.equal(driver.listenerCount('event'), listeners);
  assert.equal(driver.sent.length, 1);
  assert.equal(sessions.dequeue(session.id, ticket('Timed out')).found, true);
  driver.onInterrupt = undefined;
});

test('Stop during a Send now wins: the reserved message is not sent or brought back', async (t) => {
  const { sessions, session, driver, ticket, events } = await setup(t, 'devin');
  driver.steer = undefined;
  const interrupted = deferred();
  driver.onInterrupt = () => driver.interrupts === 1 ? interrupted.promise : driver.finish('interrupted');
  await sessions.input(session.id, 'Stopped request', { delivery: 'queue' });
  const id = ticket('Stopped request');
  const sending = sessions.sendNow(session.id, id);
  const rejected = assert.rejects(sending, /thread was stopped/);
  await tick();
  assert.equal(sessions.dequeue(session.id, id).found, false, 'reserved while its reply is cancelled');
  await sessions.interrupt(session.id);
  interrupted.resolve();
  await rejected;
  assert.equal(driver.sent.length, 1);
  assert.equal(sessions.dequeue(session.id, id).found, false);
  assert.ok(events().some((event) => event.type === 'turn.remove' && event.turnId === id));
  driver.onInterrupt = undefined;
});

test('a delegated task without steering is not cut short by Send now', async (t) => {
  const { sessions, session, driver, ticket } = await setup(t, 'devin');
  driver.steer = undefined;
  session.delegation = { parentId: 'parent', status: 'working' };
  await sessions.input(session.id, 'For the task', { delivery: 'queue' });
  await assert.rejects(sessions.sendNow(session.id, ticket('For the task')), /current reply ends/);
  assert.equal(driver.interrupts, undefined);
  driver.finish(); await tick();
  assert.equal(driver.sent.at(-1), 'For the task');
});

test('an echo names the ticket it answers so a long log keeps both', () => {
  const log = new EventLog(join(process.env.HELM_DIR, 'events-identical-retention'));
  const id = 'retained';
  log.append(id, { type: 'turn.start', turnId: 'local-first', text: 'Identical', queued: true, delivery: 'queue' });
  log.append(id, { type: 'turn.start', turnId: 'local-second', text: 'Identical', queued: true });
  log.append(id, { type: 'turn.start', turnId: 'native', text: 'Identical', inputId: 'local-second' });
  log.append(id, { type: 'item.start', id: 'reply', turnId: 'native', kind: 'text' });
  for (let i = 0; i < 2400; i++) log.append(id, { type: 'item.delta', id: 'reply', text: '.' });
  const retained = new EventLog(log.dir).tail(id, 0);
  assert.ok(retained.some((event) => event.type === 'turn.start' && event.turnId === 'local-first' && event.delivery === 'queue'),
    'the identical held ticket is still waiting, not taken by the other one\'s echo');
  assert.ok(retained.some((event) => event.type === 'turn.start' && event.turnId === 'local-second'));
  assert.equal(retained.find((event) => event.type === 'turn.start' && event.turnId === 'native').inputId, 'local-second');
});

test('a long log retains an uncertain ticket and its return to the queue', () => {
  const log = new EventLog(join(process.env.HELM_DIR, 'events-delivery-retention'));
  const id = 'retained-delivery';
  log.append(id, { type: 'turn.start', turnId: 'named-ticket', text: 'Saved', queued: true });
  log.append(id, { type: 'turn.deliver', turnId: 'named-ticket' });
  log.append(id, { type: 'turn.deliver', turnId: 'named-ticket', requeued: true });
  log.append(id, { type: 'item.start', id: 'reply', turnId: 'host', kind: 'text' });
  for (let i = 0; i < 2400; i++) log.append(id, { type: 'item.delta', id: 'reply', text: '.' });
  const retained = new EventLog(log.dir).tail(id, 0);
  assert.ok(retained.some(e => e.type === 'turn.start' && e.turnId === 'named-ticket'));
  assert.equal(retained.findLast(e => e.type === 'turn.deliver' && e.turnId === 'named-ticket')?.requeued, true);
});

test('an unrelated echo cannot erase an uncertain ticket from a long log', () => {
  const log = new EventLog(join(process.env.HELM_DIR, 'events-uncertain-retention'));
  const id = 'retained-uncertain';
  log.append(id, { type: 'turn.start', turnId: 'local-uncertain', text: 'Same words', queued: true });
  log.append(id, { type: 'turn.deliver', turnId: 'local-uncertain', clientId: 'saved-id' });
  log.append(id, { type: 'turn.start', turnId: 'unrelated', text: 'Same words' });
  log.append(id, { type: 'turn.done', turnId: 'unrelated', status: 'ok' });
  log.append(id, { type: 'turn.start', turnId: 'host', text: 'Other work' });
  log.append(id, { type: 'item.start', id: 'reply', turnId: 'host', kind: 'text' });
  for (let i = 0; i < 2400; i++) log.append(id, { type: 'item.delta', id: 'reply', text: '.' });
  const retained = new EventLog(log.dir).tail(id, 0);
  assert.ok(retained.some(e => e.type === 'turn.start' && e.turnId === 'local-uncertain'));
  assert.ok(retained.some(e => e.type === 'turn.deliver' && e.turnId === 'local-uncertain' && e.clientId === 'saved-id'));
});

test('the app returns a message to its waiting controls after a confirmed Stop', async () => {
  const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');
  const state = emptyLog();
  let seq = 0;
  const ev = event => apply(state, { seq: ++seq, at: seq, ...event });
  ev({ type: 'turn.start', turnId: 'local-waiting', text: 'Next', queued: true });
  ev({ type: 'turn.deliver', turnId: 'local-waiting' });
  assert.equal(state.turns[0].delivered, true);
  ev({ type: 'turn.deliver', turnId: 'local-waiting', requeued: true });
  assert.equal(state.turns[0].queued, true);
  assert.equal(state.turns[0].delivered, false);
});

test('the app does not match an uncertain send to an unrelated echo with the same words', async () => {
  const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');
  const state = emptyLog();
  let seq = 0;
  const ev = event => apply(state, { seq: ++seq, at: seq, ...event });
  ev({ type: 'turn.start', turnId: 'local-unknown', text: 'Same words', queued: true });
  ev({ type: 'turn.deliver', turnId: 'local-unknown' });
  ev({ type: 'turn.start', turnId: 'other-turn', text: 'Same words' });
  assert.deepEqual(state.turns.map(turn => turn.id), ['local-unknown', 'other-turn']);
  assert.equal(state.turns[0].delivered, true);
});

test('the app adopts the named message for an echo and shows a refused one as failed', async () => {
  const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');
  const state = emptyLog();
  let seq = 0;
  const ev = (event) => apply(state, { seq: ++seq, at: seq, ...event });
  ev({ type: 'turn.start', turnId: 'host', text: 'Original' });
  ev({ type: 'turn.start', turnId: 'local-a', text: 'Same', queued: true, delivery: 'queue' });
  ev({ type: 'turn.start', turnId: 'local-b', text: 'Same', queued: true });
  assert.equal(state.turns.find((turn) => turn.id === 'local-a').delivery, 'queue');
  // Text alone would hand this echo to the older identical message.
  ev({ type: 'turn.start', turnId: 'native-b', text: 'Same', inputId: 'local-b' });
  assert.deepEqual(state.turns.map((turn) => turn.id), ['host', 'local-a', 'native-b']);
  assert.equal(state.turns.find((turn) => turn.id === 'local-a').queued, true);
  // Refused after it was handed over: out of the queue, into the chat, failed.
  ev({ type: 'turn.deliver', turnId: 'local-a' });
  ev({ type: 'turn.done', turnId: 'local-a', status: 'error', error: 'Provider refused input' });
  const refused = state.turns.find((turn) => turn.id === 'local-a');
  assert.equal(refused.queued, false);
  assert.equal(refused.done.error, 'Provider refused input');
});

test("the app adopts a waiting command for Claude's echo of it as a skill", async () => {
  const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');
  const state = emptyLog();
  let seq = 0;
  const ev = (event) => apply(state, { seq: ++seq, at: seq, ...event });
  ev({ type: 'turn.start', turnId: 'host', text: 'Original' });
  ev({ type: 'turn.start', turnId: 'local-a', text: '/rpc-action-items for today', queued: true });
  // A skill run as a command opens with <command-message>, a built-in one with <command-name>.
  ev({ type: 'turn.start', turnId: 'native-a', inputId: 'local-a', text: '<command-message>rpc-action-items</command-message>\n<command-name>/rpc-action-items</command-name>\n<command-args>for today</command-args>' });
  assert.deepEqual(state.turns.map((turn) => [turn.id, !!turn.queued]), [['host', false], ['native-a', false]]);
});

test('a waiting row whose message went out unmatched can still be removed once the agent is idle', async (t) => {
  const { sessions, session, driver, events, ticket } = await setup(t, 'devin');
  await sessions.input(session.id, '/rpc-action-items for today');
  const turnId = ticket('/rpc-action-items for today');
  // The CLI echoes it in words Helm does not match to the message.
  const send = driver.send.bind(driver);
  driver.send = async () => send('<command-message>something else</command-message>');
  driver.finish();
  await tick();
  assert.equal(events().some((event) => event.type === 'turn.remove'), false);
  assert.deepEqual(sessions.dequeue(session.id, turnId), { ok: true, found: false }, 'while it runs, the echo may still come');
  driver.finish();
  await tick();
  assert.deepEqual(sessions.dequeue(session.id, turnId), { ok: true, found: false, removed: true });
  assert.equal(events().at(-1).type, 'turn.remove');
  assert.equal(events().at(-1).turnId, turnId);
});

async function acpFixture(t) {
  const writes = [];
  let receive, exit;
  const pipe = {
    onData: (fn) => { receive = fn; }, onExit: (fn) => { exit = fn; }, detach() {},
    end: () => exit({ code: 0 }), kill: () => exit({ code: 0 }),
    write: (line) => {
      const message = JSON.parse(line); writes.push(message);
      if (message.method === 'initialize') queueMicrotask(() => receive(JSON.stringify({ id: message.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } }) + '\n'));
      else if (message.method === 'session/new') queueMicrotask(() => receive(JSON.stringify({ id: message.id, result: { sessionId: 'test-session', configOptions: [] } }) + '\n'));
      else if (message.method === 'session/set_config_option') queueMicrotask(() => receive(JSON.stringify({ id: message.id, result: { configOptions: [] } }) + '\n'));
    },
  };
  const driver = new OpencodeDriver({ cmd: process.execPath, env: {}, cwd: tmpdir(), mode: 'ask', procId: `test-${Math.random()}`, procHost: { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  // The stand-in program is node, whose --version (v24) would read as OpenCode 2.
  driver.matchVersion = async () => {};
  const events = [];
  driver.on('event', (event) => events.push(event));
  t.after(() => driver.kill());
  await driver.send('Original');
  return { driver, events, writes, exit: (code) => exit({ code }), reply: (id, result) => receive(JSON.stringify({ id, ...result }) + '\n') };
}

for (const primaryFirst of [true, false]) test(`OpenCode keeps one run open across a second prompt (run answers first: ${primaryFirst})`, async (t) => {
  const { driver, events, writes, reply } = await acpFixture(t);
  const original = events.find((event) => event.type === 'turn.start').turnId;
  await driver.steer('Follow-up', [{ mime: 'image/png', data: 'aW1hZ2U=' }], { inputId: 'ticket' });
  const prompts = writes.filter((message) => message.method === 'session/prompt');
  assert.deepEqual(prompts[1].params.prompt, [{ type: 'text', text: 'Follow-up' }, { type: 'text', text: '[Image #1]' }, { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' }]);
  assert.equal(events.filter((event) => event.type === 'turn.start').length, 1);
  reply(prompts[primaryFirst ? 0 : 1].id, { result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
  await tick();
  assert.equal(driver.status, 'working');
  reply(prompts[primaryFirst ? 1 : 0].id, { result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5 } } });
  await tick();
  assert.equal(driver.status, 'idle');
  assert.equal(events.filter((event) => event.type === 'turn.done').length, 1);
  assert.equal(events.find((event) => event.type === 'turn.done').turnId, original);
  assert.equal(events.find((event) => event.type === 'input.consumed').inputId, 'ticket');
});

test('a cancelled OpenCode run does not wait on its second prompt, and fails it by name', async (t) => {
  const { driver, events, writes, reply } = await acpFixture(t);
  await driver.steer('Follow-up', [], { inputId: 'ticket' });
  const prompts = writes.filter((message) => message.method === 'session/prompt');
  await driver.interrupt();
  reply(prompts[0].id, { result: { stopReason: 'cancelled' } });
  await tick();
  assert.equal(driver.status, 'idle');
  assert.equal(events.find((event) => event.type === 'input.failed')?.inputId, 'ticket');
  reply(prompts[1].id, { result: { stopReason: 'cancelled' } });
  await tick();
  assert.equal(events.filter((event) => event.type === 'input.failed').length, 1, 'said once');
  assert.equal(events.filter((event) => event.type === 'turn.done').length, 1);
});

test('OpenCode exiting mid-run fails the message sent into it, once', async (t) => {
  const { driver, events, exit } = await acpFixture(t);
  await driver.steer('Follow-up', [], { inputId: 'ticket' });
  exit(1);
  await tick();
  assert.deepEqual(events.filter((event) => event.type === 'input.failed').map((event) => event.inputId), ['ticket']);
  assert.equal(events.filter((event) => event.type === 'turn.done').length, 1);
});

test('only OpenCode 1 takes a second prompt into a running loop', () => {
  const opts = { cmd: process.execPath, env: {}, cwd: tmpdir() };
  assert.equal(typeof new OpencodeDriver(opts).steer, 'function');
  assert.equal(typeof new Opencode2Driver(opts).steer, 'undefined');
  assert.equal(typeof new DevinDriver(opts).steer, 'undefined');
});

test('Claude matches each read to its own message and ignores replays that are not ours', async (t) => {
  const writes = [], events = [];
  let receive, exit, immediate = true;
  const replay = (message, parent = null) => receive(JSON.stringify({ ...message, isReplay: true, parent_tool_use_id: parent }) + '\n');
  const pipe = {
    onData: (fn) => { receive = fn; }, onExit: (fn) => { exit = fn; }, detach() {},
    end: () => exit({ code: 0 }), kill: () => exit({ code: 0 }),
    write: (line) => { const message = JSON.parse(line); writes.push(message); if (message.type === 'user' && immediate) replay(message); },
  };
  const driver = new ClaudeDriver({ cmd: process.execPath, env: {}, cwd: tmpdir(), procId: 'claude-pipe', procHost: { hasProc: () => true, procPipe: () => pipe }, openTurn: () => 'original' });
  driver.on('event', (event) => events.push(event));
  t.after(() => driver.suspend());
  await driver.start();
  await driver.steer('Early', [], { inputId: 'early' });
  assert.equal(events.find((event) => event.type === 'input.consumed').inputId, 'early');
  immediate = false;
  await driver.steer('Identical', [], { inputId: 'first', clientId: 'saved-provider-id' });
  await driver.steer('Identical', [], { inputId: 'second' });
  const messages = writes.filter((message) => message.type === 'user');
  assert.equal(messages[1].uuid, 'saved-provider-id');
  replay({ ...messages[1], uuid: 'unknown' });
  replay(messages[2], 'subagent');
  assert.equal(events.filter((event) => event.type === 'input.consumed').length, 1);
  assert.ok(events.some(event => event.type === 'input.observed' && event.clientId === 'unknown'));
  replay(messages[2]); replay(messages[1]);
  assert.deepEqual(events.filter((event) => event.type === 'input.consumed').map((event) => event.inputId), ['early', 'second', 'first']);
  await driver.steer('Never read', [], { inputId: 'lost' });
  exit({ code: 1 });
  assert.deepEqual(events.filter((event) => event.type === 'input.failed').map((event) => event.inputId), ['lost']);
});

test('how full the context is lands on the chat, reaches clients, and stays out of the transcript', async (t) => {
  const { sessions, session, driver, events } = await setup(t, 'claude');
  const updates = [];
  sessions.on('session', (s) => updates.push(s.context));
  driver.push('context', { used: 148_500, window: 383_000 });
  driver.push('context', { used: 148_500, window: 383_000 });
  driver.push('context', { used: 0, window: 383_000 });
  assert.equal(sessions.get(session.id).context.used, 148_500);
  assert.equal(sessions.get(session.id).context.window, 383_000);
  assert.equal(updates.filter(Boolean).length, 1, 'a repeat of the same figure says nothing new');
  assert.ok(!events().some((event) => event.type === 'context'));
  driver.finish(); await tick();
  assert.equal(sessions.get(session.id).context.used, 148_500);
});
