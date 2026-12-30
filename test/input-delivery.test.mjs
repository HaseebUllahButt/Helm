import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'helm-input-delivery-tests-'));
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite'), HELM_SSH_DIR: join(root, 'ssh'),
  HELM_PROCS_SOCKET: join(root, 'procs.sock'), HELM_TERMINALS_SOCKET: join(root, 'terms.sock'), HELM_NATIVE_SOCKET: join(root, 'native.sock'),
  HELM_NO_SERVICE: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { MachineInputDelivery } = await import('../packages/connect/src/machine-input-delivery.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { reliableInput } = await import('../packages/protocol/reliable-input.js');

function setup(t, input) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-input-receipts-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const session = { driver: 'devin', stopGeneration: 0 };
  const turns = new Map();
  const sessions = { get: () => session, turnState: (_id, turn) => turns.get(turn), async input(id, text, options) {
    const result = await input(id, text, options);
    if (!turns.has(options.turnId)) {
      const ledger = sessions.inputDelivery;
      ledger.claim(id, options.turnId);
      ledger.sent(id, options.turnId);
      ledger.accept(id, options.turnId, undefined, { complete: true });
    }
    return result;
  } };
  return { dir, session, turns, sessions, inbox: new NumberedInputDelivery(sessions, { dir }) };
}
const request = { id: 'helper', data: 'change of plan', messageId: 'a'.repeat(32) };

test('an OFF queue receipt does not keep a second copy of a picture', async t => {
  const picture = { filename: 'first.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
  let turn, received;
  const f = setup(t, async (id, text, { turnId, attachments }) => {
    received = attachments;
    turn = turnId;
    f.sessions.events.append(id, { type: 'turn.start', turnId, text, queued: true,
      attachments: attachments.map(image => f.sessions.events.putAttachment(id, image)) });
    return { ok: true, queued: true };
  });
  f.sessions.events = new EventLog(join(f.dir, 'events'));
  const machine = new MachineInputDelivery(f.sessions, { dir: f.dir });
  t.after(() => machine.stop());
  assert.equal(machine.enabled, false);
  await machine.deliver({ ...request, attachments: [picture] }, 'phone');
  assert.equal(machine.legacy.receipt(request.messageId, 'phone').request.attachments[0].data, undefined);
  f.sessions.events.append(request.id, { type: 'turn.done', turnId: turn, status: 'error',
    error: 'Model refused', startRefused: true });
  assert.equal(machine.status(request.messageId, 'phone', request.id).error.noWrite, true);
  await machine.deliver({ ...request, retry: true }, 'phone');
  assert.deepEqual(received, [picture]);
  machine.legacy.markRead(request.id, turn);
  assert.equal(machine.legacy.receipt(request.messageId, 'phone').request, undefined);
  assert.equal(machine.legacy.receipt(request.messageId, 'phone').read, undefined);
});

test('the machine defaults to main delivery for queued chats and terminals', async t => {
  const writes = [];
  const f = setup(t, async (id, text, options) => {
    writes.push({ id, text });
    if (options.turnId) f.turns.set(options.turnId, 'open');
    return { ok: true, queued: !f.session.nativeChat };
  });
  const machine = new MachineInputDelivery(f.sessions, { dir: f.dir });
  t.after(() => machine.stop());
  assert.equal(machine.enabled, false);
  const deliver = (method, params) => method === 'session.deliver' ? machine.deliver(params, 'phone')
    : method === 'session.input' ? f.sessions.input(params.id, params.data, {})
      : machine.status(params.actionId, 'phone', params.id);
  assert.deepEqual(await reliableInput(deliver, request, request), { ok: true, queued: true, legacyDelivery: true });
  assert.deepEqual(machine.status(request.messageId, 'phone', request.id).result, { ok: true, queued: true, legacyDelivery: true });
  await reliableInput(deliver, request, request);
  assert.equal(writes.length, 1, 'the former queue receipt drops a second call');
  assert.equal(machine.numbered.status(request.messageId, 'phone', request.id).state, 'missing');
  f.session.nativeChat = true;
  await reliableInput(deliver, { ...request, data: 'Terminal input' }, { messageId: 'b'.repeat(32) });
  assert.deepEqual(writes.map(write => write.text), ['change of plan', 'Terminal input']);
});

test('changing the machine setting keeps an old queue receipt and a numbered send on their original paths', async t => {
  let writes = 0;
  const f = setup(t, async (_id, _text, { turnId }) => {
    writes++;
    if (writes === 1) f.turns.set(turnId, 'open');
    return { ok: true };
  });
  let machine = new MachineInputDelivery(f.sessions, { dir: f.dir });
  t.after(() => { machine.setEnabled(false); machine.stop(); });
  assert.equal((await machine.deliver(request, 'phone')).legacyDelivery, true);
  const legacyTicket = [...f.turns.keys()][0];
  machine.setEnabled(true);
  machine.stop();
  machine = new MachineInputDelivery(f.sessions, { dir: f.dir });
  machine.resume();
  assert.equal(machine.enabled, true);
  assert.equal(machine.numbered.claim(request.id, legacyTicket), true, 'a previously queued legacy ticket can still reach its agent');
  assert.equal((await machine.deliver(request, 'phone')).legacyDelivery, true);
  assert.equal((await machine.deliver(request, 'second-phone')).legacyDelivery, true);
  assert.equal(writes, 1, 'switching on cannot create a second ticket for a saved OFF send');
  const next = { ...request, messageId: 'c'.repeat(32) };
  assert.equal((await machine.deliver(next, 'phone')).delivery.accepted, true);
  machine.setEnabled(false);
  assert.equal((await machine.deliver(next, 'desktop')).delivery.accepted, true);
  assert.equal(writes, 2);
});

for (const enabled of [false, true]) test(`a legacy queue receipt saves read proof only with delivery ${enabled ? 'ON' : 'OFF'}`, async t => {
  const f = setup(t, async (id, _text, { turnId }) => {
    f.turns.set(turnId, 'open');
    machine.legacy.markRead(id, turnId);
    return { ok: true, queued: true };
  });
  const machine = new MachineInputDelivery(f.sessions, { dir: f.dir });
  machine.enabled = enabled;
  t.after(() => machine.stop());
  await machine.deliver({ ...request, legacyDelivery: true }, 'phone');
  assert.equal(machine.legacy.receipt(request.messageId, 'phone').read, enabled ? true : undefined);
  assert.equal(machine.status(request.messageId, 'phone', request.id).read, enabled ? true : undefined);

  machine.enabled = false;
  assert.equal(machine.status(request.messageId, 'phone', request.id).read, undefined);
});

test('concurrent retries and a new daemon share one persisted receipt, even after log eviction', async t => {
  let calls = 0, finish;
  const fixture = setup(t, async () => { calls++; await new Promise(resolve => { finish = resolve; }); return { ok: true }; });
  const first = fixture.inbox.deliver(request, 'sender');
  const second = fixture.inbox.deliver(request, 'sender');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1);
  finish();
  assert.equal((await first).delivery.accepted, true);
  await second;
  const restarted = new NumberedInputDelivery(fixture.sessions, { dir: fixture.dir });
  assert.equal((await restarted.deliver(request, 'sender')).delivery.accepted, true);
  assert.equal(calls, 1);
  await assert.rejects(restarted.deliver({ ...request, data: 'different' }, 'sender'), { code: 'delivery_conflict' });
  await assert.rejects(restarted.deliver({ ...request, id: 'another-helper' }, 'sender'), { code: 'delivery_conflict' });
  const saved = JSON.parse(readFileSync(join(fixture.dir, 'records', readdirSync(join(fixture.dir, 'records'))[0])));
  assert.equal(JSON.stringify(saved).includes('change of plan'), false, 'completed receipts retain no prompt or image bytes');
});

test('a real receipt wins over an error that arrives after the agent accepted the message', async t => {
  const f = setup(t, async (_id, _text, { turnId }) => {
    f.inbox.claim(request.id, turnId);
    f.inbox.sent(request.id, turnId);
    f.inbox.accept(request.id, turnId, undefined, { complete: true });
    throw new Error('The connection closed after acceptance.');
  });
  assert.equal((await f.inbox.deliver(request)).delivery.accepted, true);
  assert.equal(f.inbox.status(request.messageId).result.ok, true);
});

test('a phone can read a desktop receipt and cannot resend a prompt that already ran', async t => {
  let writes = 0;
  const f = setup(t, async (id, _text, { turnId }) => {
    writes++;
    f.turns.set(turnId, 'failed');
    f.inbox.claim(id, turnId);
    f.inbox.sent(id, turnId);
    f.inbox.accept(id, turnId);
    f.inbox.fail(id, turnId, 'Tool failed after starting.', false);
  });
  await f.inbox.deliver(request, 'desktop');
  f.inbox.stop();
  const next = new NumberedInputDelivery(f.sessions, { dir: f.dir });
  t.after(() => next.stop());
  next.resume();
  assert.equal((await next.check(request.messageId, 'phone', request.id)).delivery?.accepted, true);
  assert.equal(next.status(request.messageId, 'phone', 'other-chat').state, 'missing');
  await Promise.all([next.deliver({ ...request, retry: true }, 'phone'), next.deliver(request, 'second-tab')]);
  assert.equal(writes, 1);
});

test('two devices retry one unwritten draft with the original message number', async t => {
  const attempts = [];
  const f = setup(t, async (id, text, { turnId, messageId }) => {
    attempts.push({ turnId, messageId, text });
    if (attempts.length === 1) {
      f.turns.set(turnId, 'failed');
      f.inbox.claim(id, turnId);
      throw Object.assign(new Error('Folder unavailable.'), { deliveryNotSent: true });
    }
  });
  await assert.rejects(f.inbox.deliver(request, 'desktop'), /Folder unavailable/);
  const draft = { ...request, retry: true };
  const results = await Promise.all([f.inbox.deliver(draft, 'desktop'), f.inbox.deliver(draft, 'phone')]);
  assert.deepEqual(attempts.map(item => item.messageId), [request.messageId, request.messageId]);
  assert.notEqual(attempts[0].turnId, attempts[1].turnId, 'the old failed turn cannot close the new attempt');
  assert.equal(f.inbox.claim(request.id, attempts[0].turnId), false);
  assert.equal(f.inbox.sent(request.id, attempts[0].turnId), false);
  assert.ok(results.every(result => result.delivery.accepted));
});

test('an exact agent receipt can correct a failed send, only if it reached the write boundary', async t => {
  const tickets = new Map();
  const f = setup(t, async (id, data, { turnId }) => {
    f.turns.set(turnId, 'queued');
    tickets.set(data, turnId);
    f.inbox.claim(id, turnId);
    if (data === request.data) f.inbox.sent(id, turnId);
    f.inbox.fail(id, turnId, 'The agent refused the send.', false);
  });
  const unwritten = { ...request, data: 'unwritten', messageId: 'b'.repeat(32) };
  for (const send of [request, unwritten]) await assert.rejects(f.inbox.deliver(send), /refused/);
  const { driverMessageId } = await import('../packages/connect/src/input-delivery.js');
  const written = tickets.get(request.data);
  const observed = f.inbox.observed(request.id, driverMessageId(written));
  assert.equal(observed, written);
  f.inbox.accept(request.id, observed, undefined, { complete: true });
  f.inbox.accept(request.id, tickets.get(unwritten.data), undefined, { complete: true });
  assert.equal(f.inbox.status(request.messageId).delivery.accepted, true);
  assert.equal(f.inbox.status(unwritten.messageId).delivery.accepted, false);
});

test('a crash before input resumes the pending message without a waiting caller', async t => {
  let fail;
  const f = setup(t, () => new Promise((_resolve, reject) => { fail = reject; }));
  const first = f.inbox.deliver(request);
  await new Promise(resolve => setImmediate(resolve));
  f.inbox.stop(); fail(new Error('disconnected'));
  await assert.rejects(first, { code: 'delivery_pending' });
  let received;
  f.sessions.input = async (id, data, opts) => {
    received = { data, opts };
    const ledger = f.sessions.inputDelivery;
    ledger.claim(id, opts.turnId);
    ledger.sent(id, opts.turnId);
    ledger.accept(id, opts.turnId, undefined, { complete: true });
    return { ok: true };
  };
  const restarted = new NumberedInputDelivery(f.sessions, { dir: f.dir });
  restarted.resume();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received.data, request.data);
  assert.equal(received.opts.messageId, request.messageId, 'restart preserves the confirmation identity');
  assert.match(received.opts.turnId, /^local-message-[a-f0-9]{64}$/);
  assert.equal((await restarted.deliver(request)).delivery.accepted, true);
});

test('shutdown before the input microtask leaves a pending message for the replacement daemon', async t => {
  let calls = 0;
  const f = setup(t, async () => { calls++; return { ok: true }; });
  const first = f.inbox.deliver(request);
  f.inbox.stop();
  await assert.rejects(first, { code: 'delivery_pending' });
  assert.equal(calls, 0);
  await new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver(request);
  assert.equal(calls, 1);
});

test('recovery removes a leftover pending file when its receipt was committed before the crash', async t => {
  let finish;
  const f = setup(t, () => new Promise(resolve => { finish = resolve; }));
  const first = f.inbox.deliver(request);
  await new Promise(resolve => setImmediate(resolve));
  const recordName = readdirSync(join(f.dir, 'records'))[0];
  const pending = join(f.dir, 'pending', recordName);
  const record = readFileSync(join(f.dir, 'records', recordName));
  finish({ ok: true }); await first;
  mkdirSync(join(f.dir, 'pending')); writeFileSync(pending, record);
  f.sessions.input = () => assert.fail('a committed receipt must not be replayed');
  const restarted = new NumberedInputDelivery(f.sessions, { dir: f.dir });
  restarted.resume();
  assert.equal(restarted.status(request.messageId).delivery.accepted, true);
});

test('a Stop during restart cancels an unaccepted delivery instead of reviving the helper', async t => {
  let fail;
  const f = setup(t, () => new Promise((_resolve, reject) => { fail = reject; }));
  const first = f.inbox.deliver(request);
  await new Promise(resolve => setImmediate(resolve));
  f.inbox.stop(); fail(new Error('disconnected')); await assert.rejects(first);
  f.session.stopGeneration++;
  f.sessions.input = () => assert.fail('a cancelled delivery must not wake the agent');
  await assert.rejects(new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver(request), { code: 'delivery_cancelled' });
});

test('a damaged pending message fails closed instead of sending changed words', async t => {
  const f = setup(t, () => assert.fail('no message may be sent'));
  const first = f.inbox.deliver(request); f.inbox.stop();
  await assert.rejects(first, { code: 'delivery_pending' });
  const path = join(f.dir, 'records', readdirSync(join(f.dir, 'records'))[0]);
  const saved = JSON.parse(readFileSync(path)); saved.request.data = 'changed on disk';
  writeFileSync(path, JSON.stringify(saved));
  await assert.rejects(new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver(request), { code: 'delivery_failed' });
  await assert.rejects(new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver({ ...request, messageId: 1 }), { code: 'invalid_argument' });
});

test('a crash after the queue ticket is written cannot deliver it again before the receipt is saved', async t => {
  let fail, calls = 0;
  const f = setup(t, async (_id, _text, options) => {
    calls++; f.turns.set(options.turnId, 'queued');
    await new Promise((_resolve, reject) => { fail = reject; });
  });
  const first = f.inbox.deliver(request);
  await new Promise(resolve => setImmediate(resolve));
  f.inbox.stop(); fail(new Error('socket closed')); await assert.rejects(first);
  const restarted = new NumberedInputDelivery(f.sessions, { dir: f.dir });
  assert.equal((await restarted.deliver(request)).delivery.state, 'queued');
  assert.equal(restarted.status(request.messageId).state, 'checking');
  assert.equal(calls, 1);
});

test('two clients and a restart share one terminal write without an acceptance receipt', async t => {
  let calls = 0;
  const f = setup(t, async (_id, _text, { terminalDelivery }) => {
    const written = terminalDelivery.beforeWrite();
    calls++;
    written();
    return { ok: true };
  });
  f.session.nativeCli = true;
  const results = await Promise.all([f.inbox.deliver(request), f.inbox.deliver(request)]);
  const result = await new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver(request);
  assert.equal(calls, 1);
  assert.ok([...results, result].every(r => r.delivery.state === 'sent' && !r.delivery.accepted));
});

test('restart before external takeover writes recovers the original numbered prompt', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-takeover-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const chat = { external: true };
  let entered, release, accepted, writes = 0;
  const preparing = new Promise(resolve => { entered = resolve; });
  const receipt = new Promise(resolve => { accepted = resolve; });
  const sessions = { get: () => chat, input: async (id, _data, options) => {
    const first = sessions.inputDelivery === original;
    if (first) { entered(); await new Promise(resolve => { release = resolve; }); return; }
    assert.equal(options.messageId, request.messageId);
    assert.equal(recovered.claim(id, options.turnId), true);
    assert.equal(recovered.sent(id, options.turnId), true);
    writes++;
    recovered.accept(id, options.turnId, undefined, { complete: true });
    accepted();
  } };
  const original = new NumberedInputDelivery(sessions, { dir });
  const interrupted = original.deliver(request);
  void interrupted.catch(() => {});
  await preparing;
  assert.equal(original.status(request.messageId).delivery.state, 'queued');
  original.stop();
  const recovered = new NumberedInputDelivery(sessions, { dir });
  recovered.resume();
  await receipt;
  release();
  await assert.rejects(interrupted, { code: 'delivery_pending' });
  assert.equal(recovered.status(request.messageId).delivery.accepted, true);
  assert.equal(writes, 1);
});

for (const on of [true, false]) test(`a message keeps the machine it was sent from through a failure, a restart and a retry (${on ? 'numbered' : 'main'} delivery)`, async t => {
  let refuse = true;
  const seen = [];
  const f = setup(t, async (id, text, options) => {
    seen.push(options.machine);
    if (refuse) throw Object.assign(new Error('refused'), { deliveryNotSent: true });
    if (!on) f.turns.set(options.turnId, 'open');
    return { ok: true };
  });
  const open = () => on ? new NumberedInputDelivery(f.sessions, { dir: f.dir }) : new MachineInputDelivery(f.sessions, { dir: f.dir });
  await assert.rejects(open().deliver({ ...request, machine: 'Laptop' }, 'phone'), /refused/);
  refuse = false;
  // The same message, asked again by an app that does not know its machine.
  await open().deliver({ ...request, retry: true }, 'phone');
  await open().deliver(request, 'phone');
  assert.deepEqual(seen, ['Laptop', 'Laptop']);
});

test('a failed send remains failed on retry', async t => {
  let calls = 0;
  const f = setup(t, async () => { calls++; throw new Error('invalid image'); });
  await assert.rejects(f.inbox.deliver(request), /invalid image/);
  await assert.rejects(new NumberedInputDelivery(f.sessions, { dir: f.dir }).deliver(request), /invalid image/);
  assert.equal(calls, 1);
});

test('the sender retries the same immutable message across disconnects', async () => {
  const params = { id: 'helper', data: 'original', attachments: [{ data: 'abc' }] };
  const calls = [];
  const result = await reliableInput(async (method, request) => {
    calls.push({ method, request: structuredClone(request) });
    if (calls.length === 1) { params.data = 'edited'; params.attachments[0].data = 'different'; throw new Error('disconnected'); }
    if (method === 'session.action-status') return { state: 'missing' };
    return { ok: true, delivery: { messageId: request.messageId, state: 'sent', accepted: false } };
  }, params, { legacy: false, messageId: 'b'.repeat(32), sleep: async () => {} });
  assert.deepEqual(result, { ok: true, queued: true,
    delivery: { messageId: 'b'.repeat(32), state: 'sent', accepted: false } });
  assert.equal(calls[1].method, 'session.action-status');
  assert.deepEqual(calls[0], calls[2]);
  assert.equal(calls[2].request.data, 'original');
});

test('a lost reply reads its receipt before any resend', async () => {
  const methods = [];
  const result = await reliableInput(async method => {
    methods.push(method);
    if (method === 'session.deliver') {
      assert.equal(methods.length, 1, 'do not send again');
      throw new Error('disconnected');
    }
    return { state: 'done', result: { ok: true }, delivery: { messageId: request.messageId, accepted: true, state: 'done' } };
  }, request, { legacy: false, messageId: request.messageId, sleep: async () => {} });
  assert.deepEqual(result, { ok: true, queued: false,
    delivery: { messageId: request.messageId, accepted: true, state: 'done' } });
  assert.deepEqual(methods, ['session.deliver', 'session.action-status']);
});

test('a local command completes without an agent receipt', async t => {
  const f = setup(t, (id, _text, { turnId }) => f.inbox.completeLocal(id, turnId));
  const { delivery } = await f.inbox.deliver(request);
  assert.equal(delivery.state, 'done');
  assert.equal(delivery.handledLocally, true);
  assert.equal(delivery.accepted, false);
});

test('a CLI treats main’s success as a saved queue receipt', async () => {
  const messageId = '9'.repeat(32), calls = [];
  const result = await reliableInput(async (method, params) => {
    calls.push({ method, params });
    return { ok: true };
  }, { id: request.id, data: request.data }, { legacy: false, messageId });
  assert.equal(calls[0].params.messageId, messageId);
  assert.deepEqual(calls.map(call => call.method), ['session.deliver']);
  assert.deepEqual(result, { ok: true, legacyDelivery: true });
});

test('a daemon with no claim method never receives an unnumbered terminal write', async () => {
  const calls = [];
  await assert.rejects(reliableInput(async method => {
    calls.push(method);
    throw Object.assign(new Error(method === 'session.deliver' ? 'unknown method: session.deliver' : 'disconnected'),
      { code: method === 'session.deliver' ? 'unknown_method' : 'disconnected' });
  }, request, { legacy: false, sleep: () => assert.fail('a daemon without claims must not retry') }), /unknown method/);
  assert.deepEqual(calls, ['session.deliver']);
});

test('the watchdog releases an unwritten claim, checks a silent write, and records a dead agent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  let ticket;
  const f = setup(t, async (_id, _text, { turnId }) => { ticket = turnId; f.turns.set(ticket, 'queued'); return {}; });
  const inbox = new NumberedInputDelivery(f.sessions, { dir: f.dir, claimMs: 20, receiptMs: 30 });
  await inbox.deliver(request);
  assert.equal(inbox.claim(request.id, ticket), true);
  const first = inbox.lease(request.id, ticket);
  let restored = false;
  const waiting = inbox.guard(request.id, ticket, () => new Promise(() => {}), () => { restored = true; });
  t.mock.timers.tick(20);
  await waiting;
  assert.equal(restored, true);
  assert.equal(inbox.state(request.id, ticket), 'queued');
  assert.equal(inbox.claim(request.id, ticket), true);
  assert.equal(inbox.sent(request.id, ticket, undefined, first), false);
  assert.equal(inbox.sent(request.id, ticket, undefined, inbox.lease(request.id, ticket)), true);
  t.mock.timers.tick(30);
  assert.equal(inbox.status(request.messageId).delivery.state, 'uncertain');
  assert.match(inbox.status(request.messageId).delivery.reason, /Check again/);
  inbox.processExited(request.id, 'The agent process exited.');
  assert.equal(inbox.status(request.messageId).error.message, 'The agent process exited.');
  assert.equal(inbox.status(request.messageId).delivery.accepted, false);
});

test('activity and a live tool keep an unconfirmed send from failing', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  let ticket, tool = false;
  const f = setup(t, async (id, _text, { turnId }) => {
    ticket = turnId;
    f.turns.set(ticket, 'queued');
    f.inbox.claim(id, ticket);
    f.inbox.sent(id, ticket);
  });
  f.sessions.inputHasLiveTool = () => tool;
  f.inbox = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  t.after(() => f.inbox.stop());
  await f.inbox.deliver(request);
  t.mock.timers.tick(30);
  assert.equal(f.inbox.state(request.id, ticket), 'uncertain');
  f.inbox.activity(request.id);
  assert.equal(f.inbox.state(request.id, ticket), 'sent');
  tool = true;
  for (let n = 0; n < 6; n++) t.mock.timers.tick(30);
  assert.equal(f.inbox.state(request.id, ticket), 'sent');
  tool = false;
  f.inbox.activity(request.id);
  t.mock.timers.tick(29);
  assert.equal(f.inbox.state(request.id, ticket), 'sent');
  t.mock.timers.tick(1);
  assert.equal(f.inbox.state(request.id, ticket), 'uncertain');
  t.mock.timers.tick(30);
  assert.equal(f.inbox.state(request.id, ticket), 'failed');
});

test('a restart measures a new silence period when recent agent activity could have been lost', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const f = setup(t, async (id, _text, { turnId }) => {
    f.turns.set(turnId, 'queued');
    f.inbox.claim(id, turnId);
    f.inbox.sent(id, turnId);
  });
  f.inbox = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  await f.inbox.deliver(request);
  t.mock.timers.tick(20);
  f.inbox.activity(request.id);
  f.inbox.stop();
  const next = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  t.after(() => next.stop());
  next.resume();
  t.mock.timers.tick(10);
  assert.equal(next.status(request.messageId).delivery.state, 'sent');
  t.mock.timers.tick(20);
  assert.equal(next.status(request.messageId).delivery.state, 'uncertain');
});

test('an ambiguous refusal expires across daemon restart and a later receipt can still win', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  let ticket;
  const f = setup(t, async (id, _data, { turnId }) => {
    ticket = turnId;
    f.turns.set(ticket, 'queued');
    f.inbox.claim(id, ticket);
    f.inbox.sent(id, ticket);
  });
  const first = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  f.inbox = first;
  await first.deliver(request);
  first.unknown(request.id, ticket, 'Claude has not confirmed this message. Check again.');
  assert.equal(first.status(request.messageId).delivery.state, 'uncertain');
  first.stop();
  const next = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  t.after(() => next.stop());
  next.resume();
  t.mock.timers.tick(30);
  const { delivery } = next.status(request.messageId);
  assert.equal(delivery.state, 'failed');
  assert.match(delivery.reason, /Could not confirm|could not confirm/);
  assert.equal(delivery.safeToRetry, false);
  assert.equal(next.accept(request.id, ticket, undefined, { complete: true }).accepted, true);
});

test('a terminal write with no possible receipt ends with an unconfirmed failure', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1000 });
  const f = setup(t, () => ({}));
  f.session.nativeCli = true;
  f.sessions.input = async (_id, _text, { terminalDelivery }) => terminalDelivery.beforeWrite()();
  const inbox = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  t.after(() => inbox.stop());
  await inbox.deliver(request);
  t.mock.timers.tick(30);
  assert.equal(inbox.status(request.messageId).delivery.state, 'uncertain');
  t.mock.timers.tick(30);
  const { delivery } = await inbox.check(request.messageId);
  assert.equal(delivery.state, 'failed');
  assert.equal(delivery.accepted, false);
  assert.equal(delivery.noWrite, undefined);
});

test('a live Claude terminal with activity stays sent until an exact receipt or exit', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const f = setup(t, () => ({}));
  Object.assign(f.session, { engine: 'claude', nativeChat: true, nativeCli: true, status: 'working' });
  f.sessions.input = async (_id, _text, { terminalDelivery }) => terminalDelivery.beforeWrite()();
  const inbox = new NumberedInputDelivery(f.sessions, { dir: f.dir, receiptMs: 30 });
  t.after(() => inbox.stop());
  await inbox.deliver(request);
  for (let n = 0; n < 4; n++) { t.mock.timers.tick(20); inbox.activity(request.id); }
  const { delivery } = await inbox.check(request.messageId);
  assert.equal(delivery.state, 'sent');
  assert.equal(delivery.accepted, false);
  inbox.processExited(request.id, 'Claude closed this terminal.');
  assert.equal(inbox.status(request.messageId).delivery.reason, 'Claude closed this terminal.');
});

test('an application rejection is not retried merely because its text mentions a socket', async () => {
  await assert.rejects(reliableInput(async () => {
    throw Object.assign(new Error('provider socket refused the message'), { code: 'delivery_failed' });
  }, request, { legacy: false, sleep: () => assert.fail('application failures must be shown immediately') }), /provider socket/);
});

test('inbox acknowledgement waits for acceptance and removes only its queued ticket; retries stay accepted',async t=>{
  let finish, ticket, sends=0;
  const f=setup(t,async(_id,_text,opts)=>{sends++;ticket=opts.turnId;f.turns.set(ticket, 'queued');await new Promise(r=>finish=r);return {ok:true};});
  const removed=[];
  f.sessions.dequeue=(id,turnId)=>{removed.push({id,turnId});f.inbox.accept(id,turnId,undefined,{inbox:true});return {found:true};};
  const send=f.inbox.deliver(request,'agent:local:reviewer');
  await new Promise(r=>setImmediate(r));
  const read=f.inbox.acknowledge(request.id,request.messageId,'agent:local:reviewer');
  assert.equal(removed.length,0);
  finish();await send;
  assert.equal(await read,true);
  assert.deepEqual(removed,[{id:request.id,turnId:ticket}]);
  assert.equal(await f.inbox.acknowledge(request.id,request.messageId,'different-sender'),false);
  await new NumberedInputDelivery(f.sessions,{dir:f.dir}).deliver(request,'agent:local:reviewer');
  assert.equal(sends,1);
});

test('pending records from older daemons still recover without a confirmation identity', async t => {
  let rejectInput, entered;
  const started = new Promise(resolve => { entered = resolve; });
  const f = setup(t, () => new Promise((_resolve, reject) => { rejectInput = reject; entered(); }));
  const sending = f.inbox.deliver(request);
  await started;
  f.inbox.stop(); rejectInput(new Error('disconnected'));
  await assert.rejects(sending, { code: 'delivery_pending' });
  const path = join(f.dir, 'records', readdirSync(join(f.dir, 'records'))[0]);
  const old = JSON.parse(readFileSync(path)); delete old.messageId; rmSync(path);
  mkdirSync(join(f.dir, 'pending'));
  writeFileSync(join(f.dir, 'pending', `${old.key}.json`), JSON.stringify(old));
  let received;
  f.sessions.input = async (_id, _text, opts) => { received = opts; return { ok: true }; };
  const restarted = new NumberedInputDelivery(f.sessions, { dir: f.dir });
  await restarted.deliver(request);
  assert.equal(received.messageId, undefined);
  assert.match(received.turnId, /^local-message-/);
});
