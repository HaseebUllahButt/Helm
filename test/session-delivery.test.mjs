import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'helm-delivery-identity-'));
Object.assign(process.env, { HELM_DIR: root, HELM_NO_SERVICE: '1', XDG_STATE_HOME: join(root, 'state') });
test.after(() => rmSync(root, { recursive: true, force: true }));
writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
  { id: 'fake', engine: 'claude', cmd: 'claude', env: {}, source: 'alias' },
  { id: 'web', engine: 'webchat', cmd: 'helm', env: { HELM_WEBCHAT_PROFILE: 'test', HELM_WEBCHAT_SITE: 'gemini' }, source: 'custom' },
] }));
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
class Runtime extends EventEmitter {
  async listLive() { return new Map(); }
  async read() { return { text: '' }; }
  watch() {}
}
class Driver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.status = 'idle'; this.pending = new Map(); this.engineSessionId = 'fake'; }
  async start() {}
  async send(text, { inputId } = {}) {
    this.emit('event', { type: 'turn.start', turnId: 'native', text, inputId });
    this.status = 'working'; this.emit('event', { type: 'status', status: 'working' });
  }
  async kill() {}
  async suspend() {}
}

test('delivery off keeps an earlier read receipt when the process is gone', async t => {
  const folder = join(root, 'events-legacy-read');
  const options = () => ({ events: new EventLog(folder), nativeDiscovery: false,
    makeDriver: (_engine, opts) => new Driver(opts) });
  const old = new Sessions(new Runtime(), options());
  const chat = await old.start({ cwd: root, profileId: 'fake' });
  const turnId = 'local-legacy-read';
  old.events.append(chat.id, { type: 'turn.start', turnId, text: 'Read before restart', queued: true });
  old.events.append(chat.id, { type: 'turn.deliver', turnId });
  old.events.append(chat.id, { type: 'turn.receipt', turnId });
  await old.stop();

  const restarted = new Sessions(new Runtime(), options());
  restarted.machineInputDelivery = { enabled: false };
  t.after(() => restarted.stop());
  await restarted.resume();
  const outcome = restarted.history(chat.id).events.find(e => e.type === 'turn.done' && e.turnId === turnId);
  assert.equal(outcome?.status, 'ok');
  assert.equal(restarted.get(chat.id).recovery, undefined);
});

test('a legacy send that the owner continued past stays closed after another restart', async t => {
  const folder = join(root, 'events-legacy-past');
  const make = () => {
    const sessions = new Sessions(new Runtime(), { events: new EventLog(folder), nativeDiscovery: false,
      makeDriver: (_engine, opts) => new Driver(opts) });
    sessions.machineInputDelivery = { enabled: false };
    return sessions;
  };
  const old = make();
  const chat = await old.start({ cwd: root, profileId: 'fake' });
  const turnId = 'local-legacy-unconfirmed';
  old.events.append(chat.id, { type: 'turn.start', turnId, text: 'This may already be present', queued: true });
  old.events.append(chat.id, { type: 'turn.deliver', turnId });
  await old.stop();

  const recovered = make();
  recovered.procs.hasProc = id => id === chat.id;
  await recovered.resume();
  assert.equal(recovered.get(chat.id).recovery?.deliveryPending, true);
  await recovered.recover(chat.id);
  await recovered.stop();

  const restarted = make();
  restarted.procs.hasProc = id => id === chat.id;
  t.after(() => restarted.stop());
  await restarted.resume();
  const history = restarted.history(chat.id).events;
  const outcome = history.find(e => e.type === 'turn.done' && e.turnId === turnId);
  assert.equal(outcome?.status, 'error');
  assert.match(outcome.error, /may have received/);
  assert.equal(history.filter(e => e.type === 'turn.deliver' && e.turnId === turnId).length, 1);
  assert.equal(restarted.get(chat.id).recovery, undefined);
});

for (const enabled of [false, true]) test(`restart keeps a linked web chat failure with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const folder = join(root, `events-web-chat-${enabled}`);
  let worker;
  const options = () => ({ events: new EventLog(folder), nativeDiscovery: false,
    makeDriver: (_engine, opts) => (worker = new Driver(opts)) });
  const old = new Sessions(new Runtime(), options());
  const chat = await old.start({ cwd: root, profileId: 'web' });
  const turnId = 'local-browser-prompt';
  const message = 'Open the browser profile "test" and connect it to Helm. Then try again.';
  old.events.append(chat.id, { type: 'turn.start', turnId, text: 'Question' });
  old.events.append(chat.id, { type: 'turn.start', turnId: 'turn-browser', inputId: turnId, text: 'Question', tentative: true });
  worker.emit('event', { type: 'turn.done', turnId: 'turn-browser', status: 'error', error: message });
  assert.equal(old.get(chat.id).recovery?.message, message);
  await old.stop();

  const restarted = new Sessions(new Runtime(), options());
  restarted.machineInputDelivery = { enabled };
  restarted.procs.hasProc = id => id === chat.id;
  t.after(() => restarted.stop());
  await restarted.resume();
  const outcome = restarted.history(chat.id).events.find(e => e.type === 'turn.done' && e.turnId === turnId);
  assert.equal(outcome?.status, 'error');
  assert.equal(outcome.error, message);
  assert.equal(restarted.get(chat.id).recovery?.message, message);
});

for (const survived of [false, true]) test(`restart releases the queue when the agent exits ${survived ? 'after' : 'before'} reattach`, { timeout: 8_000 }, async t => {
  const folder = join(root, `events-dead-write-${survived}`), dir = join(root, `inbox-dead-write-${survived}`);
  const options = (makeDriver) => ({ events: new EventLog(folder), makeDriver });
  const old = new Sessions(new Runtime(), options((_engine, opts) => Object.assign(new Driver(opts), {
    async send() { this.status = 'working'; this.emit('event', { type: 'status', status: 'working' }); },
  })));
  t.after(() => old.stop());
  const chat = await old.start({ cwd: root, profileId: 'fake' });
  const inbox = new NumberedInputDelivery(old, { dir });
  const request = { id: chat.id, messageId: '1'.repeat(32), data: 'Written before restart' };
  const queued = { ...request, messageId: '2'.repeat(32), data: 'Still waiting', delivery: 'queue' };
  assert.equal((await inbox.deliver(request)).delivery.state, 'sent');
  assert.equal((await inbox.deliver(queued)).delivery.state, 'queued');
  const ticket = old.history(chat.id).events.find(e => e.messageId === request.messageId).turnId;
  inbox.unknown(chat.id, ticket, 'The link closed.');
  const held = old.get(chat.id);
  held.queuePaused = true;
  held.recovery = { kind: 'error', deliveryTurnId: ticket, message: 'The link closed.' };
  old.flush();
  inbox.stop();
  await old.stop();

  let reattached;
  const restarted = new Sessions(new Runtime(), options((_engine, opts) => {
    const driver = new Driver(opts);
    if (opts.procId === chat.id) reattached ??= driver;
    return driver;
  }));
  if (survived) restarted.procs.hasProc = id => id === chat.id;
  t.after(() => restarted.stop());
  const recovered = new NumberedInputDelivery(restarted, { dir });
  const accepted = new Promise(resolve => restarted.on('input-delivery', ({ delivery }) => {
    if (delivery.messageId === queued.messageId && delivery.accepted) resolve();
  }));
  await restarted.resume();
  if (survived) {
    assert.equal(recovered.status(request.messageId).delivery.state, 'uncertain');
    reattached.emit('event', { type: 'status', status: 'exited', code: 1 });
  }
  await accepted;
  const failed = recovered.status(request.messageId);
  assert.equal(failed.delivery.state, 'failed');
  assert.equal(failed.delivery.safeToRetry, false);
  assert.match(failed.error.message, /agent.*stopped/);
  assert.equal(restarted.get(chat.id).queuePaused, false);
});
test('durable sends keep their identities in queued history and across a restart', async t => {
  const folder = join(root, 'events');
  const options = () => ({ events: new EventLog(folder), makeDriver: (_engine, opts) => new Driver(opts) });
  const original = new Sessions(new Runtime(), options()); t.after(() => original.stop());
  const session = await original.start({ cwd: root, profileId: 'fake' });
  const inbox = new NumberedInputDelivery(original, { dir: join(root, 'inbox') });
  const first = { id: session.id, data: 'same words', messageId: 'a'.repeat(32) };
  const second = { ...first, messageId: 'b'.repeat(32), delivery: 'queue' };
  await inbox.deliver(first, 'device-one'); await inbox.deliver(second, 'device-two');
  const starts = () => original.history(session.id).events.filter(e => e.type === 'turn.start' && e.messageId);
  assert.deepEqual(starts().map(e => e.messageId), [first.messageId, second.messageId]);
  assert.equal(starts()[1].queued, true);
  const queuedId = starts()[1].turnId;
  await original.stop();
  const restarted = new Sessions(new Runtime(), options()); t.after(() => restarted.stop()); await restarted.resume();
  const restored = restarted.history(session.id).events.filter(e => e.type === 'turn.start' && e.messageId);
  assert.deepEqual(restored.map(e => e.messageId), [first.messageId, second.messageId]);
  const replay = new NumberedInputDelivery(restarted, { dir: join(root, 'inbox') }); await replay.deliver(second, 'device-two');
  assert.equal(restarted.history(session.id).events.filter(e => e.type === 'turn.start' && e.turnId === queuedId).length, 1);
});

test('the receipt rule holds through a restart before send, tentative echo, and late agent acceptance', { timeout: 8000 }, async t => {
  const folder = join(root, 'events-crash-before-send'), dir = join(root, 'inbox-crash-before-send');
  let entered, accepted, started, sends = 0;
  const preparing = new Promise(resolve => { entered = resolve; });
  const sent = new Promise(resolve => { started = resolve; });
  const options = original => ({ events: new EventLog(folder), makeDriver: (_engine, opts) => Object.assign(new Driver(opts), original ? {
    prepareSend() { entered(); return new Promise(() => {}); },
    send() { assert.fail('the first daemon never reaches the agent'); },
  } : {
    async send(text, { inputId } = {}) {
      sends++;
      this.emit('event', { type: 'turn.start', turnId: 'provider-turn', text, inputId, tentative: true });
      accepted = () => this.emit('event', { type: 'input.receipt', turnId: 'provider-turn' });
      started();
    },
  }) });
  const before = new Sessions(new Runtime(), options(true)); t.after(() => before.stop());
  before.events.legacyDelivery = id => !before.inputDelivery?.hasPending(id);
  const chat = await before.start({ cwd: root, profileId: 'fake' });
  const inbox = new NumberedInputDelivery(before, { dir });
  const request = { id: chat.id, messageId: 'c'.repeat(32), data: 'Send after restart' };
  const interrupted = inbox.deliver(request);
  void interrupted.catch(() => {});
  await preparing;
  const ticket = before.history(chat.id).events.find(e => e.messageId === request.messageId);
  assert.equal(ticket.queued, false);
  assert.equal(inbox.status(request.messageId).state, 'checking');
  before.events.append(chat.id, { type: 'turn.start', turnId: 'native-prompt', text: request.data });
  before.events.append(chat.id, { type: 'turn.done', turnId: 'native-prompt', status: 'ok' });
  before.events.append(chat.id, { type: 'turn.start', turnId: 'prepared-turn', inputId: ticket.turnId, text: request.data, tentative: true });
  assert.equal(before.events.activeTurn(chat.id), null);
  inbox.stop();
  await assert.rejects(interrupted, { code: 'delivery_pending' });
  await before.stop();
  const after = new Sessions(new Runtime(), options(false)); t.after(() => after.stop());
  const resumed = new NumberedInputDelivery(after, { dir });
  await after.resume();
  assert.equal(resumed.status(request.messageId).state, 'checking');
  await sent;
  assert.equal(resumed.status(request.messageId).state, 'checking');
  accepted();
  assert.equal(resumed.status(request.messageId).state, 'done');
  await resumed.deliver(request);
  assert.equal(sends, 1);
});

test('a second history loss keeps the latest owner request ahead of old summaries and replies', async () => {
  const { savedChatSummary } = await import('../packages/connect/src/session-text.js');
  const events = [{ seq: 1, type: 'turn.start', turnId: 'last-owner',
    ownerText: 'Use the test account only.\n\nCurrent user request:\nQuoted heading.',
    text: `The agent lost the earlier conversation. Use these recent excerpts as context. Do not repeat work already done.\n${'Old summary. '.repeat(60)}\n\nCurrent user request:\nUse the test account only.` }];
  for (let i = 0; i < 7; i++) {
    events.push({ seq: events.length + 1, type: 'item.start', id: `reply-${i}`, kind: 'text' });
    events.push({ seq: events.length + 1, type: 'item.delta', id: `reply-${i}`, text: 'Earlier work.' });
  }
  const summary = savedChatSummary(events, events.length);
  assert.match(summary, /^Owner: Use the test account only\./);
  assert.doesNotMatch(summary, /Old summary/);
});
