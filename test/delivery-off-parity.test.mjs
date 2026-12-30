import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter, once } from 'node:events';
import { spawn } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { webcrypto } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Script } from 'node:vm';
import { build } from 'esbuild';
import { collect, fakeCli } from './helpers.mjs';
import { pictureData } from './support/delivery-baseline.mjs';

const repo = resolve(process.env.HELM_PARITY_REPO || '.');
const current = resolve('.');
const root = mkdtempSync(join(tmpdir(), 'helm-off-parity-'));
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite'), HELM_NO_SERVICE: '1',
  HELM_PROCS_SOCKET: join(root, 'procs.sock'), HELM_TERMINALS_SOCKET: join(root, 'terms.sock'), HELM_NATIVE_SOCKET: join(root, 'native.sock'),
  HELM_SSH_DIR: join(root, 'ssh'), HELM_NO_SYSTEMD_RUN: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
const from = file => import(pathToFileURL(join(repo, file)).href);
const connect = file => from(`packages/connect/src/${file}.js`);
const { SessionResume } = await connect('session-resume');
const { Sessions } = await connect('sessions');
const { ownNode } = await connect('own-node');
const { EventLog } = await connect('events');
const { InputDelivery } = await connect('input-delivery');
const { Daemon } = await connect('agent');
const { AgentMessages } = await connect('agent-messages');
const { NativeMessageDelivery } = await connect('session-subagents');
const { ManagedChat } = await connect('chat-cli');
const { runMessageCommand } = await connect('agent-message-cli');
// The client stays current when the receiver is switched to the main checkout.
const { CliInput, ownerInputCommand, sendCliPrompt } = await import('../packages/connect/src/cli-input.js');
const { runMessageCommand: currentMessageCommand } = await import('../packages/connect/src/agent-message-cli.js');
const { reliableInput } = await from('packages/protocol/reliable-input.js');
const { MachineInputDelivery } = await connect('machine-input-delivery').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/machine-input-delivery.js')) throw error;
  return {};
});

test('OFF recovers a Codex helper receipt without writing another prompt', async () => {
  const dir = mkdtempSync(join(root, 'native-receipt-'));
  const writes = [];
  const sessions = {
    machineInputDelivery: { enabled: false },
    messageNative: async (...args) => { writes.push(args); return { ok: true }; },
  };
  const request = { actionId: 'c'.repeat(32), id: 'parent', agentId: 'helper', data: 'Once' };
  await new NativeMessageDelivery(sessions, { dir }).deliver(request, 'phone');
  const recovered = new NativeMessageDelivery(sessions, { dir });
  const receipt = await recovered.status(request.actionId, 'phone');
  assert.equal(receipt.state, 'done');
  assert.deepEqual(receipt.result, { ok: true });
  assert.equal((await recovered.deliver(request, 'phone')).state, 'done');
  assert.deepEqual(writes, [['parent', 'helper', 'Once']]);
});

test('OFF Pi model discovery uses the plain CLI after a wrapped account check', async () => {
  const { listModels } = await connect('models');
  const dir = mkdtempSync(join(root, 'pi-models-'));
  writeFileSync(join(dir, 'pi'), '#!/bin/sh\nprintf "provider model context max thinking images\\nplain baseline 200K 32K no no\\n"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'wrapped-pi'), '#!/bin/sh\nprintf "provider model context max thinking images\\nwrapped account 200K 32K no no\\n"\n', { mode: 0o700 });
  const env = { PATH: dir + ':' + process.env.PATH };
  const wrapper = { cmd: join(dir, 'wrapped-pi'), args: [] };
  if (MachineInputDelivery) {
    const checked = await listModels('pi', dir, env, wrapper, { launchCheck: true });
    assert.deepEqual(checked.selectableModels, ['wrapped/account']);
  }
  const ordinary = await listModels('pi', dir, env, wrapper);
  assert.deepEqual(ordinary.models, ['plain/baseline']);
  assert.equal(ordinary.selectableModels, undefined);
});

test('OFF recovery offers the same actions as main', async () => {
  async function problems(source) {
    const bundle = await build({ absWorkingDir: source, entryPoints: ['apps/web/src/session/problem.ts'],
      format: 'cjs', bundle: true, write: false });
    const module = { exports: {} };
    new Script(bundle.outputFiles[0].text).runInNewContext({ module, console: { warn() {} } });
    return module.exports.plainProblem;
  }
  const currentProblem = await problems(current);
  const reference = await problems(repo);
  for (const [kind, message] of [
    ['limited', 'This account reached its free usage limit.'],
    ['restart', 'The agent ran out of memory.'],
    ['error', 'Helm did not reconnect to the agent: Connection reset.'],
    ['error', 'No conversation found with session ID 1234'],
    ['error', 'The folder /work/old does not exist on this machine.'],
    ['error', 'Authentication required'],
  ]) {
    // The words can get better. The title and the buttons stay.
    const offer = ({ text: _text, ...rest }) => JSON.stringify(rest);
    assert.equal(offer(currentProblem(kind, message, false)), offer(reference(kind, message)));
    assert.notEqual(offer(currentProblem(kind, message, true)), offer(reference(kind, message)));
  }
});

test('OFF adopts a plain echo from an older machine into the local message', async () => {
  const legacy = await from('apps/web/src/session/types.ts');
  const app = await import('../apps/web/src/session/types.ts');
  const events = [
    { type: 'turn.start', turnId: 'local-legacy', text: 'Keep this prompt' },
    { type: 'turn.start', turnId: 'native', text: 'Keep this prompt\n[image: note.png]' },
    { type: 'turn.done', turnId: 'native', status: 'ok' },
  ];
  const display = (code, numbered, source) => {
    const log = code.emptyLog();
    for (const [index, event] of source.entries()) code.apply(log, { seq: index + 1, at: index, ...event }, numbered);
    return log.turns.map(turn => [turn.id, turn.text, turn.done?.status]);
  };
  const expected = [['native', 'Keep this prompt', 'ok']];
  assert.deepEqual(display(legacy, false, events), expected);
  assert.deepEqual(display(app, false, events), expected);
  assert.equal(display(app, false, [{ ...events[0], numbered: true }, ...events.slice(1)]).length, 2);
});

test('OFF counts an idle legacy send as live without a numbered write event', async t => {
  const events = new EventLog(mkdtempSync(join(root, 'legacy-live-')));
  if (MachineInputDelivery) {
    const router = new MachineInputDelivery({ events }, { dir: join(events.dir, 'sends') });
    t.after(() => router.stop());
  }
  events.append('chat', { type: 'turn.start', turnId: 'local-legacy', text: 'Send to idle Claude', messageId: '1'.repeat(32) });
  assert.equal(events.activeTurn('chat')?.turnId, 'local-legacy');
  events.append('chat', { type: 'turn.start', turnId: 'claude-echo', text: 'Send to idle Claude' });
  events.append('chat', { type: 'turn.done', turnId: 'claude-echo', status: 'ok' });
  assert.equal(events.activeTurn('chat'), null);
});

test('OFF keeps main’s checks for chat references in a terminal', async () => {
  const { SessionDelivery } = await connect('session-delivery');
  const chat = { id: 'terminal', engine: 'claude', external: true };
  const delivery = new SessionDelivery({ get: () => chat, machineInputDelivery: { enabled: false } }, {
    rewinder: { assertRewindUnlocked() {} },
  });
  await assert.rejects(delivery.input(chat.id, 'Read the other chat', { references: ['other-chat'] }),
    /thread context needs an ordinary agent message/);
});

test('OFF matches the echo of the queued prompt, including a provider-added suffix', async t => {
  const { DriverEvents } = await connect('session-driver-events');
  const { DeliveryState } = await connect('delivery-state');
  const events = new EventLog(mkdtempSync(join(root, 'legacy-echo-')));
  const driver = {};
  const chat = { id: 'echo', engine: 'pi', status: 'working' };
  const deliveryState = new DeliveryState();
  deliveryState.addAwaitingEcho(chat.id, { driver, turnId: 'local-queued', text: 'Check this' });
  const sessions = { events, emit() {}, hasActiveDelegations: () => false };
  if (MachineInputDelivery) {
    const router = new MachineInputDelivery(sessions, { dir: join(events.dir, 'sends') });
    t.after(() => router.stop());
  }
  new DriverEvents(sessions, {
    drivers: new Map([[chat.id, driver]]), deliveryState, rewinder: { providerRevisions: new Map() },
    commandCards: new Map(), index: new Map([[chat.id, chat]]),
    delivery: { confirmed() {}, recordReceipt() {}, matchUnconfirmed() {} },
  }).onDriverEvent(chat, driver, { type: 'turn.start', turnId: 'pi-turn', text: 'Check this\n[image: plan.png]' });
  assert.equal(events.tail(chat.id, 0).at(-1).inputId, 'local-queued');
  assert.equal(deliveryState.awaitingEcho(chat.id).length, 0);
});

test('helm say delivers once to an older receiver without session.deliver', async () => {
  const chat = 'old-without-deliver', writes = [];
  const input = new CliInput(async (method, params) => {
    if (method === 'session.delivery-setting') throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    if (method === 'session.deliver') throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    assert.equal(method, 'session.input');
    writes.push(params);
    return { ok: true };
  }, chat, { dir: root });
  assert.equal((await input.send('Send once')).legacyDelivery, true);
  assert.deepEqual(writes, [{ id: chat, data: 'Send once' }]);
  assert.equal(input.pending(), undefined);
});

test('OFF helm say falls back once when an older receiver reconnects without session.deliver', async () => {
  const calls = [];
  const prompt = { id: 'old-chat-after-disconnect', data: 'Keep this prompt' };
  await reliableInput(async (method, params) => {
    calls.push({ method, params });
    if (calls.length === 1) throw Object.assign(new Error('Link closed'), { code: 'disconnected' });
    if (method === 'session.deliver') throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    assert.equal(method, 'session.input');
    return { ok: true };
  }, prompt, { legacy: true, sleep: async () => {} });
  assert.deepEqual(calls.map(call => call.method), ['session.deliver', 'session.deliver', 'session.input']);
  assert.equal(calls[0].params.messageId, calls[1].params.messageId);
  assert.deepEqual(calls[2].params, prompt);
});

test('OFF Claude closes the same /status bubble when it answers without an echo', async t => {
  const { ClaudeDriver } = await connect('drivers/claude');
  const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');
  let receive, exit, sent;
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exit = fn; }, detach() {},
    write(line) { const frame = JSON.parse(line); if (frame.type === 'user') sent = frame.uuid; },
    end() { exit({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: root, procId: 'claude-status-no-echo',
    procHost: { hasProc: () => true, procPipe: () => pipe } });
  await driver.start();
  t.after(() => driver.kill());
  const log = emptyLog();
  let seq = 0;
  const event = value => apply(log, { ...value, seq: ++seq, at: seq });
  const inputId = 'local-status';
  event({ type: 'turn.start', turnId: inputId, text: '/status', messageId: '1'.repeat(32) });
  if (MachineInputDelivery) event({ type: 'turn.deliver', turnId: inputId });
  driver.on('event', value => {
    if (MachineInputDelivery && value.type === 'turn.start' && value.inputId) {
      event({ type: 'turn.accept', turnId: value.inputId });
    }
    event(value);
  });
  await driver.send('/status', { inputId });
  assert.ok(sent);
  const answer = 'Status is only available in the terminal.';
  const frame = body => receive(JSON.stringify(body) + '\n');
  frame({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: answer }] } });
  frame({ type: 'result', subtype: 'success', is_error: false, result: answer });
  assert.deepEqual(log.turns.map(turn => [turn.text, turn.done?.status, turn.items[0]?.text]), [['/status', 'ok', answer]]);
  assert.equal(Boolean(log.turns[0].steered), false);
});

for (const text of ['/status', 'Hello Claude']) test(`OFF daemon sends main’s ${text} events to a tab that stayed open`, async t => {
  const { ClaudeDriver } = await connect('drivers/claude');
  const app = resolve(process.env.HELM_PARITY_APP || repo);
  const { apply, emptyLog } = await import(pathToFileURL(join(app, 'apps/web/src/session/types.ts')).href);
  const dir = mkdtempSync(join(root, 'legacy-status-'));
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  const profileId = 'legacy-status';
  const env = { CLAUDE_CONFIG_DIR: join(dir, 'claude-home') };
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id: profileId, engine: 'claude', cmd: 'fake-claude', env, source: 'custom' }] }));
  let receive, exited, sent;
  const frame = value => receive(JSON.stringify(value) + '\n');
  const pipe = { onData(fn) { receive = fn; queueMicrotask(() => frame({ type: 'system', subtype: 'init' })); },
    onExit(fn) { exited = fn; }, detach() {},
    write(line) { const value = JSON.parse(line); if (value.type === 'user') sent = value; },
    end() { exited({ code: 0 }); } };
  const host = { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe };
  const sessions = new Sessions({ nativeDiscovery: false, events: new EventLog(join(dir, 'events')),
    makeDriver: (_engine, opts) => new ClaudeDriver({ ...opts, env, procHost: host }) });
  const delivery = MachineInputDelivery ? new MachineInputDelivery(sessions, { dir: join(dir, 'sends') })
    : new InputDelivery(sessions, { dir: join(dir, 'sends') });
  t.after(async () => { delivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  if (MachineInputDelivery) assert.equal(delivery.enabled, false);
  const chat = await sessions.start({ cwd: dir, profileId });
  const log = emptyLog(), events = [];
  sessions.on('event', ({ id, event }) => { if (id === chat.id) { events.push(event); apply(log, event); } });
  const messageId = 'a'.repeat(32);
  await delivery.deliver({ id: chat.id, data: text, messageId }, 'old-tab');
  const ticket = events.find(e => e.type === 'turn.start' && e.messageId === messageId);
  assert.equal(log.turns[0].id, ticket.turnId);
  const slash = text.startsWith('/');
  const answer = slash ? 'Status is only available in the terminal.' : 'Hello.';
  if (slash) frame({ type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text: answer }] } });
  else {
    frame({ ...sent, isReplay: true });
    const stream = event => frame({ type: 'stream_event', event });
    stream({ type: 'message_start', message: { id: 'answer' } });
    stream({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    stream({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } });
    stream({ type: 'content_block_stop', index: 0 });
  }
  frame({ type: 'result', subtype: 'success', is_error: false, result: answer });
  assert.deepEqual(events.filter(e => ['turn.accept', 'turn.receipt'].includes(e.type)).map(e => e.type), []);
  assert.equal(events.some(e => e.type === 'turn.deliver' && e.turnId === ticket.turnId), false);
  if (slash) assert.equal(events.find(e => e.type === 'turn.start' && e.turnId.startsWith('command-')).inputId, ticket.turnId);
  assert.deepEqual(log.turns.map(turn => [turn.text, turn.done?.status, turn.items[0]?.text]), [[text, 'ok', answer]]);
  assert.equal(delivery.status(messageId, 'old-tab', chat.id).read, undefined);
  if (MachineInputDelivery) assert.equal(delivery.legacy.wasRead(chat.id, messageId, 'old-tab'), true);
});

test('OFF helm chat prints a refused /review once', async () => {
  const { runChat } = await connect('chat-cli');
  const cause = 'The review was refused.';
  const events = [];
  const connection = Object.assign(new EventEmitter(), { close() {}, async rpc(method, params) {
    if (method === 'session.delivery-setting') return { on: false };
    if (method === 'session.connect') return { session: { id: 'review-chat', engine: 'codex', quick: true } };
    if (method === 'session.events') return { events: events.filter(e => e.seq > (params.since ?? 0)), last: events.length, pending: [] };
    if (method === 'session.input') {
      events.push({ type: 'turn.start', seq: 1, turnId: 'local-review', text: params.data },
        { type: 'turn.done', seq: 2, turnId: 'local-review', status: 'error', error: cause });
      throw new Error(cause);
    }
    return {};
  } });
  const input = new PassThrough(), output = new PassThrough();
  let transcript = '';
  output.on('data', chunk => { transcript += chunk; });
  input.end('/review\n');
  await runChat(['--attach', 'review-chat'], { connection, input, output });
  assert.equal(transcript.split(cause).length - 1, 1, transcript);
});

for (const mode of [false, undefined]) test(`CLI sends keep main's command handling with delivery ${mode === false ? 'OFF' : 'unknown'}`, async t => {
  const writes = [];
  let help = '';
  const rpc = async (method, params) => {
    if (method === 'session.delivery-setting') {
      if (mode === undefined) throw new Error('unknown method: session.delivery-setting');
      return { on: false };
    }
    assert.ok(['session.input', 'session.deliver'].includes(method));
    writes.push([method, params.data]);
    return { ok: true };
  };
  const connection = Object.assign(new EventEmitter(), { rpc });
  const chat = new ManagedChat(connection, 'chat', { write: text => { help += text; } });
  t.after(() => chat.close());
  await chat.line('/chat-help');
  await chat.line('/check message');
  await chat.line('/send-new a message');
  const input = new CliInput(rpc, 'chat');
  assert.equal(await ownerInputCommand(input, ['--check', 'message'], 'Machine chat'), 'Sent to Machine chat.');
  assert.equal(await ownerInputCommand(input, ['--send-new', 'another', '--keep'], 'Machine chat'), 'Sent to Machine chat.');
  assert.doesNotMatch(help, /\/check|\/send-new/);
  assert.deepEqual(writes, [
    ['session.input', '/check message'], ['session.input', '/send-new a message'],
    ['session.deliver', 'message'], ['session.deliver', 'another'],
  ]);
  const disconnected = new CliInput(async method => {
    if (method === 'session.delivery-setting') return { on: mode };
    throw Object.assign(new Error('The link closed'), { code: 'disconnected' });
  }, 'chat', { timeout: 1 });
  await assert.rejects(ownerInputCommand(disconnected, ['message'], 'Machine chat'),
    error => error.message === 'The link closed');
});

test('dictation sends once to a receiver that has only session.input', async () => {
  const calls = [];
  const prompt = { id: 'old-chat', data: 'Words from the microphone' };
  const result = await sendCliPrompt(async (method, params) => {
    calls.push([method, params]);
    if (method === 'session.delivery-setting') throw new Error('unknown method: session.delivery-setting');
    assert.equal(method, 'session.input');
    return { ok: true };
  }, prompt);
  assert.equal(result.legacyDelivery, true);
  assert.deepEqual(calls, [['session.input', prompt]]);
});

test('helm chat uses the direct input path when the receiver cannot report a setting', async t => {
  const params = { id: 'old-managed-chat', data: 'Keep going' };
  const calls = [];
  const connection = Object.assign(new EventEmitter(), { rpc: async (method, payload) => {
    calls.push([method, payload]);
    if (method === 'session.delivery-setting') throw new Error('unknown method: session.delivery-setting');
    assert.equal(method, 'session.input');
    return { ok: true };
  } });
  const { ManagedChat: CurrentChat } = await import('../packages/connect/src/chat-cli.js');
  const chat = new CurrentChat(connection, params.id, { write() {} });
  t.after(() => chat.close());
  await chat.line(params.data);
  assert.deepEqual(calls, [['session.input', params]]);
});

test('helm spawn gives an older receiver its first prompt through session.input', async () => {
  const { spawnAgent } = await import('../packages/connect/src/spawn-cli.js');
  const sent = [];
  await spawnAgent(['Old machine', '-', 'codex', 'Start here'], { rpc: async (method, params) => {
    if (method === 'agent.list') return { agents: [{ id: 'codex', engine: 'codex', available: true }] };
    if (method === 'session.start') return { session: { id: 'new-chat', title: 'New chat' } };
    if (method === 'session.delivery-setting') throw new Error('unknown method: session.delivery-setting');
    if (method === 'session.input') { sent.push(params); return { ok: true }; }
    throw new Error(`unknown method: ${method}`);
  } });
  assert.deepEqual(sent, [{ id: 'new-chat', data: 'Start here' }]);
});

for (const setting of [false, undefined]) test(`helm spawn rejects a signed-out account when delivery is ${setting === false ? 'OFF' : 'unknown'}`, async () => {
  const { spawnAgent } = await connect('spawn-cli');
  const starts = [];
  await assert.rejects(spawnAgent(['Machine', '-', 'work'], { rpc: async method => {
    if (method === 'agent.list') return { agents: [
      { id: 'work', engine: 'codex', available: false },
      { id: 'backup', engine: 'codex', available: true },
    ] };
    if (method === 'session.delivery-setting' && setting === false) return { on: false };
    if (method === 'session.start') { starts.push(method); return { session: { id: 'wrong', title: 'Wrong account' } }; }
    throw new Error(`unknown method: ${method}`);
  } }), /account "work" is not signed in/);
  assert.deepEqual(starts, []);
});

for (const on of [false, true, null]) test(`overlapping CLI sends ${on === null ? 'queue both when a paired machine cannot read the setting' : on ? 'keep the numbered hold' : 'queue both with delivery OFF'}`, async t => {
  let release, started;
  const firstEntered = new Promise(resolve => { started = resolve; });
  const firstHeld = new Promise(resolve => { release = resolve; });
  t.after(release);
  const writes = [];
  const rpc = async (method, params) => {
    assert.equal(method, 'session.deliver');
    if (on === null) assert.equal(params.legacyDelivery, true);
    if (params.data === 'First') { started(); await firstHeld; }
    writes.push(params.data);
    return { ok: true };
  };
  const opts = { dir: root, numbered: on === true, note: () => 'Check this send.' };
  const first = new CliInput(rpc, 'overlap', opts).send('First');
  await firstEntered;
  const second = new CliInput(rpc, 'overlap', opts).send('Second');
  if (on) await assert.rejects(second, /no receipt/);
  else await second;
  release();
  await first;
  assert.deepEqual(writes, on ? ['First'] : ['Second', 'First']);
});

for (const verb of ['say', 'reply']) test(`overlapping helper ${verb} calls use the legacy queue when the setting is unavailable`, async t => {
  let release, started;
  const firstEntered = new Promise(resolve => { started = resolve; });
  const firstHeld = new Promise(resolve => { release = resolve; });
  const target = verb === 'say' ? 'target' : 'e'.repeat(32);
  t.after(release);
  const sent = [];
  const deps = {
    self: 'machine', senderId: 'helper-overlap', write() {},
    findSession: async id => ({ env: 'machine', session: { id } }),
    rpc: async (_env, method, params) => {
      assert.equal(method, 'session.agent-send');
      if (params.text === 'First') { started(); await firstHeld; }
      sent.push(params);
      return { legacyDelivery: true, message: { id: params.messageId, to: { title: 'Recipient' } } };
    },
  };
  const first = currentMessageCommand(verb, [target, '--', 'First'], deps);
  await firstEntered;
  await currentMessageCommand(verb, [target, '--', 'Second'], deps);
  release();
  await first;
  assert.deepEqual(sent.map(send => [send.text, send.legacyDelivery]), [['Second', true], ['First', true]]);
  assert.notEqual(sent[0].messageId, sent[1].messageId);
});

function afterRestart(t, engine, entries) {
  const dir = mkdtempSync(join(root, 'restart-'));
  const chat = { id: 'chat', driver: engine, engine, profileId: engine, status: 'idle' };
  const events = new EventLog(join(dir, 'events'));
  for (const entry of entries) events.append(chat.id, entry);
  let queued = [], unconfirmed = [];
  const sessions = { events, nativeDiscovery: false, procs: { hasProc: () => false },
    get: () => chat, emit() {}, log() {} };
  if (MachineInputDelivery) {
    const router = new MachineInputDelivery(sessions, { dir: join(dir, 'sends') });
    assert.equal(router.enabled, false);
    t.after(() => router.stop());
  }
  const core = { index: new Map([[chat.id, chat]]), drivers: new Map(), delivery: {
    restoreUnconfirmed(_chat, items) { unconfirmed = items; }, pump() {},
  }, deliveryState: { queue: () => queued, restoreQueue(_id, items) { queued = items; } },
  delegation: { processGone() {}, discardConsumedResult() { return false; } }, save() {} };
  return { chat, events, resume: async () => {
    await new SessionResume(sessions, core).resume();
    return { queued: queued.map(item => item.text), unconfirmed, paused: !!chat.queuePaused };
  } };
}

test('OFF restart leaves a completed idle Antigravity send closed', async t => {
  const run = afterRestart(t, 'agy', [
    { type: 'turn.start', turnId: 'local-idle', text: 'Completed work', messageId: '1'.repeat(32), local: true },
    { type: 'turn.start', turnId: 'agy-turn', text: 'Completed work', inputId: 'local-idle', tentative: true },
    { type: 'turn.done', turnId: 'agy-turn', status: 'ok' },
  ]);
  assert.deepEqual(await run.resume(), { queued: [], unconfirmed: [], paused: false });
});

test('OFF restart keeps a finished Codex receipt and releases the next message', async t => {
  const run = afterRestart(t, 'codex', [
    { type: 'turn.start', turnId: 'local-first', text: 'Finished', messageId: '1'.repeat(32), queued: true },
    { type: 'turn.deliver', turnId: 'local-first', clientId: 'codex-turn' },
    { type: 'turn.accept', turnId: 'local-first' },
    { type: 'turn.done', turnId: 'codex-turn', status: 'ok' },
    { type: 'turn.start', turnId: 'local-next', text: 'Next message', messageId: '2'.repeat(32), queued: true },
  ]);
  assert.deepEqual(await run.resume(), { queued: ['Next message'], unconfirmed: [], paused: false });
});

function machine(t, write = async () => {}) {
  const dir = mkdtempSync(join(root, 'machine-'));
  const turns = new Set(), writes = [];
  const log = new EventLog(join(dir, 'events'));
  const rows = ['app', 'cli', 'helper'].map(id => ({ id, title: id, driver: 'devin', engine: 'devin' }));
  const sessions = {
    get: id => rows.find(row => row.id === id), list: async () => rows,
    turnState: (_id, turnId) => turns.has(turnId) ? 'open' : null,
    dequeue: (_id, turnId) => ({ found: turns.delete(turnId) }),
    prepareHistory: async () => {},
    history: id => ({ events: log.tail(id, 0), firstSeq: 1, logFirst: 1 }),
    async input(id, text, { turnId, messageId }) {
      turns.add(turnId);
      log.append(id, { type: 'turn.start', turnId, messageId, text });
      try { await write(text, () => log.append(id, { type: 'turn.start', turnId: 'provider-turn', inputId: turnId, text }), turnId); }
      catch (error) {
        log.append(id, { type: 'turn.done', turnId, status: 'error', error: error.message });
        throw error;
      }
      writes.push({ id, text });
      return { ok: true, queued: true };
    },
  };
  const options = { dir: join(dir, 'sends') };
  const inputDelivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
  if (MachineInputDelivery) assert.equal(inputDelivery.enabled, false);
  t.after(() => inputDelivery.stop());
  const agentMessages = new AgentMessages({ sessions, self: 'machine', dir: join(dir, 'messages'),
    delivery: inputDelivery.numbered ?? inputDelivery, ...(MachineInputDelivery ? { machineDelivery: inputDelivery } : {}) });
  const rpc = (caller, method, params) => Daemon.prototype.dispatch.call({ sessions, agentMessages, inputDelivery }, method, params, caller);
  return { rpc, writes, turns, inputDelivery, dir };
}

async function browserClient(t, source, rpc, caller) {
  const compiled = await build({ absWorkingDir: source, entryPoints: ['apps/web/src/client.ts'], format: 'cjs', bundle: true, write: false });
  const script = new Script(compiled.outputFiles[0].text);
  const module = { exports: {} }, saved = new Map();
  script.runInNewContext({ module, AbortController, Date, setTimeout, setInterval, clearTimeout, clearInterval, crypto: webcrypto, TextEncoder,
    localStorage: { get length() { return saved.size; }, key: i => [...saved.keys()][i],
      getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) } });
  const client = new module.exports.Client([], 'test', undefined, {});
  t.after(() => client.close());
  client.call = (_env, method, params) => rpc(caller, method, params);
  return client;
}

test('the app sends once after a lost reply when the machine cannot report its delivery setting', { skip: !MachineInputDelivery }, async t => {
  const { rpc, writes, inputDelivery } = machine(t, (_text, _start, ticket) => {
    const ledger = inputDelivery.numbered;
    ledger.claim('app', ticket);
    ledger.sent('app', ticket);
    ledger.accept('app', ticket, undefined, { complete: true });
  });
  inputDelivery.enabled = true;
  const client = await browserClient(t, current, async (caller, method, params) => {
    if (method === 'session.delivery-setting') throw Object.assign(new Error('Unknown method'), { code: 'unknown_method' });
    const result = await rpc(caller, method, params);
    if (method === 'session.deliver') throw Object.assign(new Error('Reply was lost'), { code: 'disconnected' });
    return result;
  }, 'phone');
  client.readHttp = client.call;
  await assert.rejects(client.rpc('machine', 'session.delivery-setting'), { code: 'unknown_method' });
  const messageId = '7'.repeat(32);
  await client.input('machine', { id: 'app', data: 'Only once' }, 10_000, messageId);
  const { delivery } = inputDelivery.status(messageId, 'phone', 'app');
  assert.equal(delivery.messageId, messageId);
  assert.equal(delivery.state, 'done');
  assert.equal(delivery.accepted, true);
  assert.equal(client.pendingActions().length, 0);
  assert.deepEqual(writes, [{ id: 'app', text: 'Only once' }]);
});

test('OFF persists a helper reply in main’s format and reads it once', async t => {
  const { rpc, dir, writes } = machine(t);
  const reply = await rpc('machine', 'session.agent-send', { id: 'helper', to: { id: 'app', env: 'machine' },
    text: 'The reply is ready', messageId: '7'.repeat(32) });
  const { id, at } = reply.message;
  const file = join(dir, 'messages', 'app', `${String(at).padStart(16, '0')}-${id}.json`);
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.status, 'delivered');
  assert.equal('legacyDelivery' in saved || 'accepted' in saved, false);
  const inbox = { id: 'app', consume: true, unread: true };
  assert.deepEqual((await rpc('machine', 'session.agent-messages', inbox)).messages.map(row => row.text), ['The reply is ready']);
  assert.equal((await rpc('machine', 'session.agent-messages', inbox)).messages.length, 0);
  assert.equal(writes.length, 1);
});

for (const { reason, expected, queued, steer, oldReceipt } of [
  { reason: 'a live rewind', expected: /being rewound/ },
  { reason: 'a live rewind on an older receiver', expected: /being rewound/, oldReceipt: true },
  { reason: 'rewind recovery', expected: /Rewind recovery/ },
  { reason: 'a chat move', expected: /moving this chat/ },
  { reason: 'a chat moved away', expected: /chat moved to/ },
  { reason: 'a returning task', expected: /task is returning/ },
  { reason: 'invalid input', expected: /invalid message delivery/ },
  { reason: 'invalid chat references', expected: /choose up to three/ },
  { reason: 'references on a command', expected: /context needs an ordinary/ },
  { reason: 'an unsupported command', expected: /plan mode is not supported/ },
  { reason: 'an invalid image', expected: /not valid base64/ },
  { reason: 'the agent is busy', expected: /already running/, queued: true },
  { reason: 'the active turn ends before handover', steer: true },
  { reason: 'the agent is not ready', expected: /could not start/ },
  { reason: 'the folder is missing', expected: /project folder is missing/ },
  { reason: 'the write may have reached the agent', expected: /lost the connection/ },
]) test(`OFF preserves safe retry after ${reason}`, async t => {
  const { Driver } = await connect('drivers/index');
  const dir = mkdtempSync(join(root, 'refused-send-'));
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id: 'refused-send', engine: 'claude', cmd: 'fake-claude', source: 'custom',
      env: { CLAUDE_CONFIG_DIR: join(dir, 'claude') } }] }));
  const rewindEntered = Promise.withResolvers(), rewindReady = Promise.withResolvers();
  let driver, refusal;
  const writes = [];
  const pictures = [];
  const photo = { filename: 'photo.png', mime: 'image/png', data: pictureData };
  class Agent extends Driver {
    async start() { this.engineSessionId ||= 'first-claude'; }
    async kill() {}
    get steersNow() { return !!steer; }
    async steer() {
      const error = new Error('Claude has no active turn to steer');
      if (!MachineInputDelivery) error.deliveryNotSent = true;
      throw error;
    }
    async prepareRewind() {
      rewindEntered.resolve();
      await rewindReady.promise;
      return { engineSessionId: 'rewound-claude', transcript: null };
    }
    async validateRewind() {}
    async sendWithAttachments(text, attachments, options) {
      pictures.push({ text, attachments });
      return this.send(text, options);
    }
    async send(text, { beforeWrite, inputId } = {}) {
      if (refusal && reason !== 'the write may have reached the agent') throw refusal;
      beforeWrite?.();
      writes.push(text);
      if (refusal) throw refusal;
      const turnId = `provider-${writes.length}`;
      this.push('turn.start', { turnId, inputId, text });
      this.push('turn.done', { turnId, status: 'ok', resumeAt: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' });
      this.push('status', { status: 'idle' });
    }
  }
  const sessions = new Sessions({ events: new EventLog(join(dir, 'events')), nativeDiscovery: false,
    makeDriver: (_engine, options) => (driver = new Agent(options)) });
  const options = { dir: join(dir, 'sends') };
  const inputDelivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
  t.after(async () => { rewindReady.resolve(); inputDelivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  const chat = await sessions.start({ cwd: dir, profileId: 'refused-send' });
  const rpc = async (caller, method, params) => {
    const result = await Daemon.prototype.dispatch.call({ sessions, inputDelivery }, method, params, caller);
    if (oldReceipt && method === 'session.action-status' && result.error) {
      const { legacyDelivery: _mode, ...status } = result;
      const { noWrite: _write, ...error } = status.error;
      return { ...status, error };
    }
    return result;
  };
  const primary = await browserClient(t, current, rpc, 'tab-one');
  const second = await browserClient(t, current, rpc, 'tab-two');
  let messageId = '1'.repeat(32);
  const params = { id: chat.id, data: 'Keep the same draft' };
  if (steer) {
    await primary.input('machine', { ...params, data: 'Earlier turn' });
    driver.push('status', { status: 'working' });
    await second.input('machine', params, 10_000, messageId);
    await until(() => sessions.events.tail(chat.id, 0).some(e => e.type === 'turn.deliver' && e.requeued));
    assert.deepEqual(writes, ['Earlier turn']);
    driver.push('status', { status: 'idle' });
    await until(() => writes.length === 2);
    assert.deepEqual(writes, ['Earlier turn', params.data]);
    return;
  }
  let rewind;
  switch (reason) {
    case 'a live rewind':
    case 'a live rewind on an older receiver': {
      await primary.input('machine', { ...params, data: 'Earlier turn', attachments: [photo] });
      const target = sessions.events.tail(chat.id, 0).find(event => event.type === 'turn.start' && event.turnId === 'provider-1');
      rewind = sessions.rewind(chat.id, target.turnId);
      await Promise.race([rewindEntered.promise, rewind]);
      break;
    }
    case 'rewind recovery': chat.rewindFailure = true; break;
    case 'a chat move': chat.moving = { machineName: 'Other machine' }; break;
    case 'a chat moved away': chat.movedAway = { machineName: 'Other machine' }; break;
    case 'a returning task': chat.taskTransfer = { role: 'destination', status: 'returning', machineName: 'Other machine' }; break;
    case 'invalid input': params.delivery = 'invalid'; break;
    case 'invalid chat references': params.references = [chat.id]; break;
    case 'references on a command': Object.assign(params, { data: '/status', references: ['another-chat'] }); break;
    case 'an unsupported command': params.data = '/plan'; break;
    case 'an invalid image': params.attachments = [{ filename: 'wrong.jpg', mime: 'image/jpeg', data: '!bad' }]; break;
    case 'the agent is busy':
      await primary.input('machine', { ...params, data: 'Earlier turn' });
      driver.push('status', { status: 'working' });
      params.delivery = 'queue';
      refusal = new Error('The agent is already running a turn.');
      if (!MachineInputDelivery) refusal.deliveryNotSent = true;
      break;
    case 'the agent is not ready': refusal = Object.assign(new Error('The agent could not start this chat.'), { deliveryNotSent: true }); break;
    case 'the folder is missing': refusal = Object.assign(new Error('The project folder is missing.'), { code: 'chat_folder_missing' }); break;
    default: refusal = new Error('The agent lost the connection.');
  }
  const before = writes.length;
  const request = second.input('machine', params, 10_000, messageId);
  if (queued) {
    await request;
    driver.push('status', { status: 'idle' });
    await until(() => sessions.events.tail(chat.id, 0).some(e => e.type === 'turn.done' && expected.test(e.error)));
  } else await assert.rejects(request, expected);
  if (reason === 'rewind recovery') {
    // An edit gets a new number. Keep its own words for Retry while recovery still blocks sends.
    messageId = '2'.repeat(32);
    params.data = 'Edited draft';
    await assert.rejects(second.input('machine', params, 10_000, messageId), expected);
    const kept = second.failedActions().find(item => item.actionId === messageId);
    assert.equal(kept?.params.data, params.data);
    assert.match(kept.failure.message, expected);
    assert.equal(writes.length, before);
  }
  delete chat.rewindFailure;
  delete chat.moving;
  delete chat.movedAway;
  delete chat.taskTransfer;
  rewindReady.resolve();
  const restoredTurn = await rewind;
  refusal = null;
  const status = await rpc('tab-two', 'session.action-status', { id: chat.id, actionId: messageId, kind: 'input' });
  if (MachineInputDelivery && !oldReceipt) assert.equal(status.error.noWrite, reason !== 'the write may have reached the agent');
  if (!MachineInputDelivery && !oldReceipt || params.delivery === 'invalid' || params.references || params.attachments || params.data === '/plan') {
    // Main sends a fresh request. Invalid content also needs the owner to correct it first.
    const data = params.data === '/plan' ? 'Ask directly' : params.data;
    await primary.input('machine', { id: chat.id, data });
    assert.deepEqual(writes.slice(before), reason === 'the write may have reached the agent' ? [data, data] : [data]);
    return;
  }
  if (reason === 'the write may have reached the agent') {
    await assert.rejects(second.retryFailedAction(messageId), /may have received/);
  } else {
    assert.equal(writes.length, before);
    const restored = await browserClient(t, current, rpc, 'tab-two');
    await Promise.all([
      queued ? second.retryHistoryInput('machine', params, messageId) : second.retryFailedAction(messageId),
      restored.retryDraftInput('machine', params, messageId),
    ]);
    if (!oldReceipt) assert.ok(sessions.events.tail(chat.id, 0).some(e => e.type === 'turn.start' && e.messageId === messageId));
  }
  assert.deepEqual(writes.slice(before), [params.data]);
  if (restoredTurn) {
    const { text, attachments } = restoredTurn.draft;
    await primary.input('machine', { id: chat.id, data: text, attachments });
    assert.deepEqual(pictures, [
      { text: 'Earlier turn', attachments: [photo] },
      { text: 'Earlier turn', attachments: [photo] },
    ]);
  }
});

for (const old of [false, true]) test(`Claude helper sends survive a lost reply on ${old ? 'an older receiver' : 'an OFF receiver'}`, async t => {
  const { SessionSubagents } = await connect('session-subagents');
  const card = { id: 'helper', target: 'assistant', title: 'Assistant', canMessage: true };
  const parent = { id: 'parent', driver: 'claude', engine: 'claude', nativeCards: [card] };
  const prompts = [];
  const sessions = {
    get: () => parent,
    machineInputDelivery: { enabled: false },
    input: async (_id, text) => { prompts.push(text); return { ok: true, queued: true }; },
    inputDelivery: { deliver: async (_params) => { throw new Error('OFF used numbered delivery'); } },
  };
  const helpers = new SessionSubagents(sessions, { save() {} });
  helpers.refreshNative = async () => {};
  sessions.messageNative = (...args) => helpers.messageNative(...args);
  const nativeMessageDelivery = new NativeMessageDelivery(sessions, { dir: mkdtempSync(join(root, 'claude-receipts-')) });
  let lost = false;
  const rpc = async (caller, method, params) => {
    if (method === 'session.delivery-setting') {
      if (old) throw new Error('unknown method: session.delivery-setting');
      return { on: false };
    }
    const result = await Daemon.prototype.dispatch.call({ sessions, nativeMessageDelivery }, method, params, caller);
    if (!lost && ['session.native-message', 'session.native-message-deliver'].includes(method)) {
      lost = true;
      throw Object.assign(new Error('The link closed'), { code: 'disconnected' });
    }
    return result;
  };
  const client = await browserClient(t, current, rpc, 'phone');
  for (const [n, data] of ['Check it', 'Use the new plan'].entries()) {
    const actionId = String(n + 1).repeat(32);
    const sent = await client.rpc('machine', 'session.native-message', { id: parent.id, agentId: card.id, data, actionId });
    assert.equal(sent.actionId, actionId);
    client.ackNativeMessage(actionId);
    assert.equal(client.nativeMessageActions('machine', parent.id, card.id).length, 0);
    assert.equal(prompts[n].split('\n')[1], data);
  }
  assert.equal(prompts.length, 2);
});

test('OFF app, phone, CLI and helpers match the main queue receipt', async t => {
  const { rpc, writes } = machine(t);
  for (const [index, caller] of ['desktop', 'phone'].entries()) {
    const client = await browserClient(t, repo, rpc, caller);
    const result = await client.input('machine', { id: 'app', data: caller }, 1_000, String(index + 1).repeat(32));
    assert.equal(result.queued, true);
    assert.equal(client.pendingActions().length, 0);
  }
  const owner = (method, params) => rpc('owner', method, params);
  assert.equal((await reliableInput(owner, { id: 'app', data: 'owner says hello' }, { messageId: '3'.repeat(32) })).queued, true);
  const connection = Object.assign(new EventEmitter(), { rpc: owner });
  await new ManagedChat(connection, 'cli', { write() {} }).line('owner types in helm chat');
  const command = (senderId, command, args) => runMessageCommand(command, args, {
    senderId, self: 'machine', rpc: (_env, method, params) => rpc('machine', method, params),
    findSession: async id => ({ env: 'machine', session: { id } }), write() {},
  });
  const question = '4'.repeat(32);
  await command('cli', 'say', ['helper', '--message-id', question, '--', 'Question to helper']);
  await command('helper', 'reply', [question, '--message-id', '5'.repeat(32), '--', 'Answer from helper']);
  await command('helper', 'reply', [question, '--message-id', '6'.repeat(32), '--', 'Answer from helper']);
  assert.deepEqual(writes.map(({ id, text }) => [id, text.split('\n').at(-1)]), [
    ['app', 'desktop'], ['app', 'phone'], ['app', 'owner says hello'], ['cli', 'owner types in helm chat'],
    ['helper', 'Question to helper'], ['cli', 'Answer from helper'],
  ]);
});

test('the current app clears both fresh and saved queue receipts from the older receiver', async t => {
  const { rpc, writes } = machine(t);
  const client = await browserClient(t, current, rpc, 'phone');
  await client.input('machine', { id: 'app', data: 'First message' }, 1_000, '7'.repeat(32));
  assert.equal(client.pendingActions().length, 0);
  const actionId = '9'.repeat(32);
  const request = { id: 'app', data: 'Receipt reply was lost', messageId: actionId };
  await rpc('phone', 'session.deliver', request);
  client.saveAction({ env: 'machine', method: 'session.deliver', started: true, actionId, params: request });
  await client.resumeActions('machine', 'app', true);
  assert.equal(client.pendingActions().length, 0);
  assert.deepEqual(writes.map(({ text }) => text), ['First message', 'Receipt reply was lost']);
});

test('OFF Send again can resend a failed phone message from a laptop', async t => {
  let fail = true;
  const { rpc, writes } = machine(t, (_text, started) => {
    if (!fail) return;
    started();
    throw new Error('The provider could not finish the reply.');
  });
  const messageId = '8'.repeat(32);
  const params = { id: 'app', data: 'Send this again from the laptop' };
  await assert.rejects(rpc('phone', 'session.deliver', { ...params, messageId }), /could not finish/);
  fail = false;
  const laptop = await browserClient(t, current, rpc, 'laptop');
  await laptop.retryHistoryInput('machine', params, messageId);
  assert.deepEqual(writes.map(({ text }) => text), [params.data]);
  assert.equal(laptop.pendingActions().length, 0);
});

test('OFF checks the device’s own receipt and ON can check the saved legacy receipt', async t => {
  const { rpc, inputDelivery } = machine(t);
  const messageId = '9'.repeat(32);
  await rpc('phone', 'session.deliver', { id: 'app', data: 'Check the receipt on this phone', messageId });
  const check = { id: 'app', actionId: messageId, kind: 'input' };
  assert.equal((await rpc('phone', 'session.action-status', check)).state, 'done');
  assert.equal((await rpc('laptop', 'session.action-status', check)).state, 'missing');
  if (MachineInputDelivery) {
    inputDelivery.enabled = true;
    const migrated = await rpc('laptop', 'session.action-status', check);
    assert.equal(migrated.state, 'done');
    assert.equal(migrated.legacyDelivery, true);
  }
});

test('a restored draft retries a driver start failure saved by main', async t => {
  let driverBroken = true, release;
  const gate = new Promise(resolve => { release = resolve; });
  let retryEntered = false;
  const { rpc: call, writes } = machine(t, async () => {
    if (driverBroken) throw new Error('codex initialize failed: protocol mismatch');
    retryEntered = true;
    await gate;
  });
  const rpc = async (...args) => {
    const result = await call(...args);
    if (args[1] === 'session.action-status' && result.error) {
      // A main-version receipt has no explicit proof about the write.
      const { noWrite: _proof, ...error } = result.error;
      return { ...result, error };
    }
    return result;
  };
  t.after(release);
  const messageId = 'd'.repeat(32);
  const params = { id: 'app', data: 'The restored draft' };
  await assert.rejects(rpc('phone', 'session.deliver', { ...params, messageId }), /initialize failed/);
  driverBroken = false;
  const first = await browserClient(t, current, rpc, 'phone');
  const second = await browserClient(t, current, rpc, 'phone');
  const third = await browserClient(t, current, rpc, 'phone');
  second.saveAction({ env: 'machine', method: 'session.deliver', started: true, actionId: messageId,
    params: { ...params, messageId }, failure: { code: 'delivery_failed', message: 'The driver failed to start.' } });
  const result = Promise.all([
    first.retryDraftInput('machine', params, messageId),
    second.retryFailedAction(messageId),
    third.retryHistoryInput('machine', params, messageId),
  ]);
  void result.catch(() => {});
  const clients = [first, second, third];
  await Promise.race([until(() => retryEntered && clients.every(client => client.pendingActions().length)), result]);
  for (const client of clients) {
    assert.equal(client.pendingActions()[0].actionId, messageId);
    assert.equal(client.pendingActions()[0].params.messageId, messageId);
  }
  release();
  await result;
  assert.deepEqual(writes.map(({ text }) => text), [params.data]);
  assert.ok(clients.every(client => !client.pendingActions().length));
});

test('a draft retry stops when main recorded a provider turn before the failure', async t => {
  const { rpc } = machine(t, async (_text, started) => {
    started();
    throw new Error('The driver failed to start.');
  });
  const messageId = 'c'.repeat(32);
  const params = { id: 'app', data: 'Do not repeat this' };
  await assert.rejects(rpc('phone', 'session.deliver', { ...params, messageId }), /driver failed to start/);
  let sends = 0;
  const client = await browserClient(t, current, (caller, method, payload) => {
    if (method === 'session.deliver') sends++;
    return rpc(caller, method, payload);
  }, 'phone');
  await assert.rejects(client.retryDraftInput('machine', params, messageId), /may have received/);
  assert.equal(sends, 0);
});

test('current helper say and reply release main’s saved queue receipts', async t => {
  const { rpc, writes } = machine(t);
  const command = (senderId, verb, target, body, n) => currentMessageCommand(verb, [target, '--message-id', n.repeat(32), '--', body], {
    senderId, self: 'machine', rpc: async (_env, method, params) => {
      const result = await rpc('machine', method, params);
      // Main can also complete an older pending copy without the duplicate flag.
      if (verb === 'reply' && n === 'd') {
        const { duplicate, ...completed } = result;
        assert.notEqual(completed.message.id, params.messageId);
        return completed;
      }
      return result;
    },
    findSession: async id => ({ env: 'machine', session: { id } }), write() {},
  });
  await command('helper', 'say', 'cli', 'First question', 'a');
  await command('helper', 'say', 'cli', 'Next question', 'b');
  const question = 'a'.repeat(32);
  await command('cli', 'reply', question, 'Answer', 'c');
  await command('cli', 'reply', question, 'Answer', 'd');
  await command('cli', 'reply', question, 'Second answer', 'e');
  assert.deepEqual(writes.map(({ text }) => text.split('\n').at(-1)),
    ['First question', 'Next question', 'Answer', 'Second answer']);
});

test('the inbox reads a saved main helper message once across a setting change', async t => {
  const { rpc, turns, inputDelivery, dir } = machine(t);
  const messageId = 'b'.repeat(32);
  const { message } = await rpc('machine', 'session.agent-send',
    { id: 'helper', to: { env: 'machine', id: 'cli' }, text: 'Read the old message', messageId });
  for (const chat of ['helper', 'cli']) {
    const path = join(dir, 'messages', chat, `${String(message.at).padStart(16, '0')}-${messageId}.json`);
    const { legacyDelivery, ...saved } = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify(saved));
  }
  if (MachineInputDelivery) inputDelivery.enabled = true;
  assert.equal(turns.size, 1);
  const messages = () => rpc('machine', 'session.agent-messages', { id: 'cli', consume: true });
  const [read] = (await messages()).messages;
  assert.equal(read.status, 'delivered');
  assert.ok(read.readAt);
  assert.equal(turns.size, 0);
  assert.equal((await messages()).messages[0].readAt, read.readAt);
});

for (const numbered of [false, true]) test(numbered
  ? 'switching OFF cannot read a numbered OMP reply from the inbox before OMP takes it'
  : 'OFF helm messages shows the saved reply while OMP holds it in its queue', { skip: numbered && !MachineInputDelivery }, async t => {
  const { OmpDriver } = await connect('drivers/pi');
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id: 'omp-inbox', engine: 'omp', cmd: 'fake-omp', source: 'custom' }] }));
  const queued = [];
  const host = { hasProc: () => false, openProc: async () => {}, detach() {}, procPipe() {
    let receive, exit;
    return {
      onData(fn) { receive = fn; }, onExit(fn) { exit = fn; }, detach() {},
      end() { exit({ code: 0 }); }, kill() { exit({ code: 0 }); },
      write(line) {
        const request = JSON.parse(line);
        queueMicrotask(() => {
          const emit = value => receive(JSON.stringify(value) + '\n');
          if (request.streamingBehavior === 'steer') queued.push(request.message);
          emit({ type: 'response', id: request.id, command: request.type, success: true,
            data: request.streamingBehavior === 'steer' ? { disposition: 'queued' } : { sessionId: 'omp-inbox' } });
          if (request.type === 'prompt' && !request.streamingBehavior) emit({ type: 'agent_start' });
        });
      },
    };
  } };
  const sessions = new Sessions({ events: new EventLog(join(root, 'omp-inbox-events')), nativeDiscovery: false,
    makeDriver: (_engine, options) => new OmpDriver({ ...options, procHost: host }) });
  const options = { dir: join(root, 'omp-inbox-sends') };
  const inputDelivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
  if (MachineInputDelivery) assert.equal(inputDelivery.enabled, false);
  const agentMessages = new AgentMessages({ sessions, self: 'machine', dir: join(root, 'omp-inbox-messages'),
    delivery: inputDelivery.numbered ?? inputDelivery, ...(MachineInputDelivery ? { machineDelivery: inputDelivery } : {}) });
  t.after(async () => { inputDelivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  const chat = await sessions.start({ cwd: root, profileId: 'omp-inbox' });
  const helper = await sessions.start({ cwd: root, profileId: 'omp-inbox' });
  const rpc = (_env, method, params) => Daemon.prototype.dispatch.call({ sessions, inputDelivery, agentMessages }, method, params, 'machine');
  await sessions.input(chat.id, 'Keep working');
  if (numbered) inputDelivery.enabled = true;
  const messageId = 'a'.repeat(32);
  await rpc('machine', 'session.agent-send', { id: helper.id, to: { id: chat.id, env: 'machine' }, text: 'The tests passed.', messageId });
  await until(() => queued.length === 1);
  let output;
  const readInbox = () => currentMessageCommand('messages', ['--json'], { self: 'machine', senderId: chat.id, rpc, write: text => { output = text; } });
  if (numbered) {
    inputDelivery.enabled = false;
    await assert.rejects(readInbox());
    assert.equal(output, undefined);
    assert.equal(queued.length, 1);
    return;
  }
  await readInbox();
  const [read] = JSON.parse(output).messages;
  assert.equal(read.id, messageId);
  assert.equal(read.text, 'The tests passed.');
  assert.ok(read.readAt);
});

test('a current CLI can send twice to the old queue without a receipt check', { timeout: 12_000 }, async t => {
  const { Driver } = await connect('drivers/index');
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id: 'pi', engine: 'pi', cmd: 'fake-pi', source: 'custom' }] }));
  const writes = [];
  class BusyAgent extends Driver {
    async start() { this.engineSessionId ||= 'fixture-pi'; }
    async kill() {}
    async steer(text, _attachments, { inputId, beforeWrite } = {}) {
      beforeWrite?.();
      writes.push(text);
      this.push('input.consumed', { inputId });
    }
    async send(text, { inputId, beforeWrite } = {}) {
      beforeWrite?.();
      writes.push(text);
      this.push('turn.start', { turnId: `provider-${writes.length}`, inputId, text });
      this.push('status', { status: 'working' });
    }
  }
  const sessions = new Sessions({ events: new EventLog(join(root, 'old-cli-events')), nativeDiscovery: false,
    makeDriver: (_engine, opts) => new BusyAgent(opts) });
  const options = { dir: join(root, 'old-cli-sends') };
  const inputDelivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
  t.after(async () => { inputDelivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  const chat = await sessions.start({ cwd: root, profileId: 'pi' });
  const rpc = (method, params) => Daemon.prototype.dispatch.call({ sessions, inputDelivery }, method, params, 'owner');
  const input = new CliInput(rpc, chat.id, { note: id => `Check ${id}.` });
  await input.send('First plain send');
  await until(() => sessions.get(chat.id).status === 'working');
  assert.equal((await input.send('Second plain send')).legacyDelivery, true);
  const waiting = sessions.events.tail(chat.id, 0).find(event => event.type === 'turn.start'
    && event.text === 'Second plain send' && event.queued);
  assert.ok(waiting);
  assert.equal(input.pending(), undefined);
  await until(() => writes.length >= 2);
  assert.deepEqual(writes, ['First plain send', 'Second plain send']);
});

test('OFF keeps the selected account for chats and helpers even near the limit', async t => {
  const { Driver } = await connect('drivers/index');
  const { accountKey } = await connect('settings');
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  const profile = id => ({ id, engine: 'codex', cmd: 'fake-codex', source: 'custom', env: { CODEX_HOME: join(root, id) } });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1, profiles: [profile('chosen'), profile('backup')] }));
  class Agent extends Driver {
    async start() { this.engineSessionId ||= this.procId; }
    async send() {}
    async kill() {}
  }
  const sessions = new Sessions({ events: new EventLog(join(root, 'launch-events')), nativeDiscovery: false,
    makeDriver: (_engine, opts) => new Agent(opts), launchAuthWaitMs: 10,
    launchAuth: async ([p]) => new Map([[p.id, p.id === 'chosen' ? 'checking' : 'authenticated']]) });
  t.after(async () => { await sessions.stop(); rmSync(index, { force: true }); });
  if (MachineInputDelivery) {
    const router = new MachineInputDelivery(sessions, { dir: join(root, 'account-sends') });
    router.enabled = false;
    t.after(() => router.stop());
  }
  const resetsAt = Math.floor(Date.now() / 1000) + 100;
  sessions.limits.record(accountKey(profile('chosen')), { codex: { primary: { usedPercent: 99, windowDurationMins: 300, resetsAt } } });
  sessions.limits.record(accountKey(profile('backup')), { codex: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt } } });
  const parent = await sessions.start({ cwd: root, profileId: 'backup' });
  const picked = await sessions.start({ cwd: root, profileId: 'chosen' });
  assert.equal(picked.profileId, 'chosen');
  const { session } = await sessions.delegate({ id: parent.id, profileId: 'chosen', task: 'Check the change' });
  assert.equal(session.profileId, 'chosen');
  assert.ok(!session.launchNotice);
});

const drivers = [
  ['agy', 'AgyDriver', 'agy'], ['claude', 'ClaudeDriver', 'claude'], ['codex', 'CodexDriver', 'codex'],
  ['devin', 'DevinDriver', 'devin'], ['opencode', 'OpencodeDriver', 'opencode'], ['opencode', 'Opencode2Driver', 'opencode'],
  ['pi', 'PiDriver', 'pi'], ['pi', 'OmpDriver', 'pi'],
  ['antigravity', 'AntigravityDriver', 'opencode'], ['cursor', 'CursorDriver', 'opencode'],
  ['grok', 'GrokDriver', 'opencode'], ['vibe', 'VibeDriver', 'opencode'],
];
for (const [name, cls, fixture] of drivers) test(`OFF ${cls} ends a normal turn with a reply`, { timeout: 12_000 }, async t => {
  const Driver = (await connect(`drivers/${name}`))[cls];
  const fake = fakeCli(fixture, 'plain');
  const driver = new Driver({ cmd: fake.cmd, cwd: fake.dir, mode: name === 'claude' ? 'default' : 'ask',
    env: { CODEX_HOME: join(fake.dir, 'codex-home'), CLAUDE_CONFIG_DIR: join(fake.dir, 'claude-home') } });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  const log = collect(driver);
  const { rpc, writes } = machine(t, text => driver.send(text));
  const request = { id: 'app', messageId: '1'.repeat(32), data: 'Send this once' };
  for (let n = 0; n < 2; n++) await rpc('phone', 'session.deliver', request);
  assert.equal((await log.until(event => event.type === 'turn.done')).status, 'ok');
  assert.ok(log.of('item.delta').some(event => event.text.trim()));
  assert.equal(writes.length, 1);
});

test('OFF WebchatDriver ends a normal turn with a reply', async t => {
  const { WebchatDriver } = await connect('drivers/webchat');
  let receive, exit;
  const pipe = {
    onData(fn) { receive = fn; queueMicrotask(() => fn('{"type":"ready"}\n')); },
    onExit(fn) { exit = fn; }, end() { exit({ code: 0 }); }, kill() { exit({ code: 0 }); },
    write(data) {
      const { type, turnId } = JSON.parse(data);
      if (type !== 'ask') return;
      receive(JSON.stringify({ type: 'sent', turnId }) + '\n');
      receive(JSON.stringify({ type: 'answer', turnId, text: 'Answer' }) + '\n');
    },
  };
  const driver = new WebchatDriver({ env: {}, cwd: root, procId: 'webchat',
    procHost: { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  t.after(() => driver.kill());
  const log = collect(driver);
  const { rpc } = machine(t, text => driver.send(text));
  await rpc('phone', 'session.deliver', { id: 'app', data: 'Question', messageId: '1'.repeat(32) });
  assert.equal((await log.until(event => event.type === 'turn.done')).status, 'ok');
  assert.equal(log.of('item.delta').map(event => event.text).join(''), 'Answer');
});

test('OFF Codex Send now carries the waiting helper message into the next turn', { timeout: 8_000 }, async t => {
  const { CodexDriver } = await connect('drivers/codex');
  let receive;
  const emit = value => receive(JSON.stringify(value) + '\n');
  const notify = (method, params) => emit({ method, params: { threadId: 'chat', ...params } });
  const writes = [];
  const pipe = {
    onData(fn) { receive = fn; }, onExit() {}, end() {}, kill() {},
    write(data) {
      const request = JSON.parse(data);
      writes.push(request);
      let result = {};
      if (request.method === 'thread/read') {
        result = { thread: { status: { type: 'active' }, turns: [{ id: 'live', status: 'inProgress' }] } };
      } else if (request.method === 'thread/backgroundTerminals/list') {
        result = { data: [{ itemId: 'cmd', processId: 'process', command: 'test', cwd: root }] };
      } else if (request.method === 'turn/interrupt') {
        notify('turn/completed', { turn: { id: 'live', status: 'interrupted' } });
      } else if (request.method === 'turn/start') {
        result = { turn: { id: 'next' } };
      }
      emit({ id: request.id, result });
    },
  };
  const driver = new CodexDriver({ cmd: 'unused', env: { CODEX_HOME: join(root, 'codex-off-move') },
    cwd: root, engineSessionId: 'chat', openTurn: () => 'live', mode: 'ask',
    procHost: { hasProc: () => true, procPipe: () => pipe } });
  t.after(() => driver.kill());
  const log = collect(driver);
  const { rpc } = machine(t, text => driver.steer(text, [], {
    inputId: text, clientId: text, now: text === 'owner', legacyEcho: true, beforeWrite() {},
  }));
  await driver.start();
  notify('item/started', { turnId: 'live', item: { type: 'commandExecution', id: 'cmd', command: 'test', cwd: root } });
  await rpc('sender', 'session.deliver', { id: 'app', messageId: '1'.repeat(32), data: 'helper' });
  await rpc('owner', 'session.deliver', { id: 'app', messageId: '2'.repeat(32), data: 'owner' });
  const steers = writes.filter(request => request.method === 'turn/steer');
  assert.deepEqual(steers.map(request => request.params.input[0].text), ['helper', 'owner']);
  assert.ok(steers.every(request => request.params.expectedTurnId === 'live'));
  assert.equal(writes.some(request => request.method === 'turn/interrupt'), false);
  await log.until(event => event.type === 'turn.recover');
  const moved = writes.find(request => request.method === 'turn/start');
  assert.deepEqual(moved.params.input.map(item => item.text).sort(), ['helper', 'owner']);
});

for (const { on, queued, edited, review } of [
  { on: false }, { on: true }, { on: false, queued: true, edited: true }, { on: true, queued: true, edited: true },
  { on: false, review: 'Retry' }, { on: false, review: 'Send from a restored draft' },
]) test(review ? `OFF ${review} resends an explicitly refused Codex /review`
  : edited ? `Retry keeps edits to a refused queued Codex send with delivery ${on ? 'ON' : 'OFF'}`
  : `${queued ? 'Queued Codex' : 'Codex'} can retry a refused model with the same message number with delivery ${on ? 'ON' : 'OFF'}`, {
  skip: !MachineInputDelivery && (on || !edited),
}, async t => {
  const { CodexDriver } = await connect('drivers/codex');
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  const id = `codex-retry-${on}-${!!queued}-${review?.split(' ')[0] ?? ''}`;
  const env = { CODEX_HOME: join(root, id) };
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id, engine: 'codex', cmd: 'fake-codex', env, source: 'custom' }] }));
  let receive, reviewReady = false;
  const turns = [], prompts = [];
  const pipe = {
    onData(fn) { receive = fn; }, onExit() {}, end() {}, kill() {},
    write(data) {
      const request = JSON.parse(data);
      const reply = response => receive(JSON.stringify({ id: request.id, ...response }) + '\n');
      if (request.method === 'review/start') {
        turns.push(reviewReady);
        return reply(reviewReady ? { result: { turn: { id: 'review-turn' } } }
          : { error: { code: -32602, message: 'The review was refused.' } });
      }
      if (request.method === 'turn/start') {
        if (request.params.input[0].text === 'Block the queue') return reply({ result: { turn: { id: 'blocker' } } });
        turns.push(request.params.model);
        prompts.push(request.params.input);
        if (request.params.model === 'unavailable') return reply({ error: { code: -32602, message: 'This model is unavailable.' } });
        return reply({ result: { turn: { id: 'provider-turn' } } });
      }
      return reply({ result: { thread: { id: id, status: { type: 'idle' }, turns: [] } } });
    },
  };
  const host = { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe };
  const sessions = new Sessions({ events: new EventLog(join(root, `${id}-events`)), nativeDiscovery: false,
    makeDriver: (_engine, opts) => new CodexDriver({ ...opts, env, procHost: host }), launchAuth: async () => new Map(),
    launchModels: async () => ({ selectableModels: ['unavailable', 'available'] }) });
  const inputDelivery = MachineInputDelivery
    ? new MachineInputDelivery(sessions, { dir: join(root, `${id}-sends`) })
    : new InputDelivery(sessions, { dir: join(root, `${id}-sends`) });
  if (MachineInputDelivery) inputDelivery.enabled = on;
  t.after(async () => { inputDelivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  const chat = await sessions.start({ cwd: root, profileId: id, model: 'unavailable' });
  const ids = [];
  const rpc = (caller, method, params) => {
    if (method === 'session.deliver') ids.push(params.messageId);
    return Daemon.prototype.dispatch.call({ sessions, inputDelivery }, method, params, caller);
  };
  const messageId = '3'.repeat(32), params = { id: chat.id, data: review ? '/review' : 'Answer once', ...(queued ? { delivery: 'queue' } : {}) };
  if (review) {
    const client = await browserClient(t, current, rpc, 'phone');
    await assert.rejects(client.input('machine', params, 10_000, messageId), /review was refused/);
    assert.equal(client.failedActions()[0]?.actionId, messageId);
    reviewReady = true;
    if (review === 'Retry') await client.retryFailedAction(messageId);
    else {
      const restored = await browserClient(t, current, rpc, 'phone');
      await restored.retryDraftInput('machine', params, messageId);
    }
    assert.deepEqual(ids, [messageId, messageId]);
    assert.deepEqual(turns, [false, true]);
    return;
  }
  if (queued) {
    await sessions.input(chat.id, 'Block the queue');
    await rpc('phone', 'session.deliver', { ...params, messageId });
    assert.deepEqual(turns, []);
    if (edited) {
      const ticket = sessions.events.tail(chat.id, 0).find(event => event.type === 'turn.start' && event.messageId === messageId);
      sessions.editQueued(chat.id, ticket.turnId, 'First edit', [{ filename: 'added.png', mime: 'image/png', data: 'iVBORw0KGgo=' }]);
      sessions.editQueued(chat.id, ticket.turnId, 'Latest edit');
    }
    receive(JSON.stringify({ method: 'turn/completed', params: { threadId: id, turn: { id: 'blocker', status: 'completed' } } }) + '\n');
    await until(() => sessions.events.tail(chat.id, 0).some(event => MachineInputDelivery
      ? event.type === 'turn.done' && event.error === 'This model is unavailable.'
      : event.type === 'error' && event.message === 'This model is unavailable.'));
    const receipt = await rpc('phone', 'session.action-status', { kind: 'input', actionId: messageId, id: chat.id });
    await sessions.setModel(chat.id, 'available');
    if (!MachineInputDelivery) {
      // Main keeps the successful queue receipt after the model refuses the send.
      assert.equal(receipt.result?.ok, true);
      assert.equal(receipt.error, undefined);
      await rpc('phone', 'session.deliver', { ...params, messageId });
      assert.deepEqual(turns, ['unavailable']);
      assert.equal(prompts[0][0].text, 'Latest edit');
      assert.ok(prompts[0].some(item => item.type === 'image'));
      return;
    }
    if (!on) assert.equal(receipt.error?.noWrite, true);
    const client = await browserClient(t, current, rpc, 'laptop');
    await client.retryHistoryInput('machine', params, messageId);
    assert.deepEqual(ids, [messageId, messageId]);
    assert.deepEqual(turns, ['unavailable', 'available']);
    if (edited) {
      assert.equal(prompts[0][0].text, 'Latest edit');
      assert.deepEqual(prompts[1], prompts[0]);
    }
    return;
  }
  await assert.rejects(rpc('phone', 'session.deliver', { ...params, messageId }), /model is unavailable/);
  assert.deepEqual(turns, ['unavailable']);
  const status = await rpc('phone', 'session.action-status', { id: chat.id, kind: 'input', actionId: messageId });
  const retry = { ...params, messageId, retry: true, retryFrom: status.delivery?.revision ?? status.attempt ?? 0 };
  await assert.rejects(rpc('phone', 'session.deliver', retry), /model is unavailable/);
  await assert.rejects(rpc('laptop', 'session.deliver', retry), /model is unavailable/);
  assert.deepEqual(turns, ['unavailable', 'unavailable'], 'a repeated retry uses the same attempt');
  const client = await browserClient(t, current, rpc, 'phone');
  await sessions.setModel(chat.id, 'available');
  await client.retryDraftInput('machine', params, messageId);
  assert.deepEqual(ids, Array(4).fill(messageId));
  assert.deepEqual(turns, ['unavailable', 'unavailable', 'available']);
  assert.equal(sessions.events.tail(chat.id, 0).filter(event => event.type === 'turn.start' && event.turnId === 'provider-turn').length, 1);
});

/** Keep the fake agent process alive while the real session manager restarts. */
function liveHost(t, worker) {
  const host = new EventEmitter();
  let child, broker, backlog = '', live = false;
  host.hasProc = () => live;
  host.openProc = async (_id, spec) => {
    assert.equal(live, false, 'restart must keep the original agent process');
    assert.equal(child, undefined, 'only one agent process should start');
    child = spawn(worker ? ownNode() : spec.cmd, worker ? [worker] : spec.args, {
      cwd: spec.cwd, env: { ...process.env, ...spec.env, FAKE_RESTART_GATE: '1' }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    child.stdin.on('error', () => {});
    let stderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', text => {
      stderr = (stderr + text).slice(-512);
      host.parked ||= stderr.includes('helm-fixture-ready-to-restart\n');
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => { if (broker?.data) broker.data(text); else backlog += text; });
    child.once('exit', (code, signal) => { live = false; broker?.exit?.({ code, signal }); });
    await once(child, 'spawn');
    live = true;
  };
  host.procPipe = () => {
    const attached = broker = {};
    return {
      write: data => child.stdin.write(data), end: () => child.stdin.end(), kill: signal => child.kill(signal),
      detach: () => { if (broker === attached) broker = undefined; },
      onData: fn => { attached.data = fn; if (backlog) { const saved = backlog; backlog = ''; queueMicrotask(() => fn(saved)); } },
      onExit: fn => { attached.exit = fn; },
    };
  };
  host.detach = () => { broker = undefined; };
  host.finish = () => child.stdin.write('{"helmTestRestart":true}\n');
  t.after(async () => { if (live) { const exited = once(child, 'exit'); child.kill(); await exited; } });
  return host;
}

async function until(check) {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('The test agent did not reach the expected state.');
    await delay(5);
  }
}

for (const [name, cls, fixture] of [...drivers, ['webchat', 'WebchatDriver', null]]) {
  test(`OFF restart keeps the live ${cls} turn and its final reply`, { timeout: 15_000 }, async t => {
    const engine = cls === 'OmpDriver' ? 'omp' : cls === 'Opencode2Driver' ? 'opencode2' : name;
    const Driver = (await connect(`drivers/${name}`))[cls];
    const fake = fixture ? fakeCli(fixture, 'plain') : { dir: mkdtempSync(join(root, 'webchat-')), cmd: ownNode() };
    const worker = fixture ? null : join(fake.dir, 'worker.mjs');
    if (worker) writeFileSync(worker, `
      import { createInterface } from 'node:readline';
      const send = message => console.log(JSON.stringify(message));
      let turnId;
      send({type:'ready'});
      for await (const line of createInterface({input:process.stdin})) {
        const m=JSON.parse(line);
        if (m.type==='ask') {
          turnId=m.turnId;
          send({type:'sent',turnId});
          process.stderr.write('helm-fixture-ready-to-restart\\n');
        }
        if (m.helmTestRestart) send({type:'answer',turnId,text:'Finished after restart'});
      }`);
    const host = liveHost(t, worker);
    const index = join(root, 'sessions.json');
    rmSync(index, { force: true });
    const env = { CODEX_HOME: join(fake.dir, 'codex-home'), CLAUDE_CONFIG_DIR: join(fake.dir, 'claude-home') };
    writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
      profiles: [{ id: engine, engine, cmd: fake.cmd, env, source: 'custom' }] }));
    const eventDir = join(fake.dir, 'events');
    const open = () => {
      const sessions = new Sessions({ events: new EventLog(eventDir), procHost: host, nativeDiscovery: false,
        makeDriver: (_engine, options) => new Driver({ ...options, cmd: fake.cmd, env: { ...options.env, ...env } }) });
      const options = { dir: join(fake.dir, 'sends') };
      const delivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
      if (MachineInputDelivery) assert.equal(delivery.enabled, false);
      return { sessions, delivery, stop: async () => { delivery.stop(); await sessions.stop(); } };
    };
    let daemon = open();
    t.after(async () => { await daemon.stop(); rmSync(fake.dir, { recursive: true, force: true }); rmSync(index, { force: true }); });
    const chat = await daemon.sessions.start({ cwd: fake.dir, profileId: engine, mode: name === 'claude' ? 'default' : 'ask' });
    await daemon.delivery.deliver({ id: chat.id, data: 'Live message', messageId: '8'.repeat(32) });
    const events = () => daemon.sessions.events.tail(chat.id, 0);
    const providerStart = () => events().find(e => e.type === 'turn.start' && !String(e.turnId).startsWith('local-') && !e.wake);
    await until(() => providerStart() && host.hasProc() && host.parked);
    assert.equal(events().some(e => e.type === 'turn.deliver'), false, 'main sends an idle prompt with no queue event');
    const { turnId } = providerStart();
    assert.ok(!events().some(e => e.type === 'turn.done' && e.turnId === turnId));
    await daemon.stop();
    daemon = open();
    const before = events().filter(e => e.type.startsWith('turn.')).map(({ type, turnId, inputId, tentative }) => ({ type, turnId, inputId, tentative }));
    await daemon.sessions.resume();
    daemon.delivery.resume();
    assert.equal(daemon.sessions.events.activeTurn(chat.id)?.turnId, turnId,
      JSON.stringify({ before, after: events().filter(e => e.type === 'turn.done').map(({ turnId, error }) => ({ turnId, error })) }));
    host.finish();
    await until(() => events().some(e => e.type === 'turn.done' && e.turnId === turnId));
    assert.deepEqual(events().filter(e => e.type === 'turn.done' && e.turnId === turnId).map(e => e.status), ['ok']);
    assert.ok(events().some(e => e.type === 'item.delta' && e.text.trim()), 'the live reply reached the event log');
  });
}

for (const ownerWaiting of [true, false]) test(`OFF Stop keeps the waiting helper when ${ownerWaiting ? 'the owner also waits' : 'only the helper waits'}`, async t => {
  const { Driver } = await connect('drivers/index');
  const index = join(root, 'sessions.json');
  rmSync(index, { force: true });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1,
    profiles: [{ id: 'pi', engine: 'pi', cmd: 'fake-pi', source: 'custom' }] }));
  let driver;
  class StoppingAgent extends Driver {
    dropsHandedOnInterrupt = true;
    messages = [];
    steered = [];
    async start() { this.engineSessionId ||= 'fixture-pi'; }
    async kill() {}
    async send(text, { inputId, beforeWrite } = {}) {
      beforeWrite?.();
      this.messages.push(text);
      this.push('turn.start', { turnId: `provider-${this.messages.length}`, inputId, text });
      this.push('status', { status: 'working' });
    }
    async steer(_text, _images, { inputId, beforeWrite } = {}) {
      beforeWrite?.();
      this.steered.push(inputId);
    }
    async interrupt() {
      this.push('input.consumed', { inputId: this.steered.shift() });
      this.finish('interrupted');
    }
    finish(status = 'ok') {
      this.push('turn.done', { turnId: `provider-${this.messages.length}`, status });
      this.push('status', { status: 'idle' });
    }
  }
  const sessions = new Sessions({ events: new EventLog(join(root, 'stop-events')), nativeDiscovery: false,
    makeDriver: (_engine, opts) => (driver = new StoppingAgent(opts)) });
  const options = { dir: join(root, `stop-sends-${ownerWaiting}`) };
  const delivery = MachineInputDelivery ? new MachineInputDelivery(sessions, options) : new InputDelivery(sessions, options);
  t.after(async () => { delivery.stop(); await sessions.stop(); rmSync(index, { force: true }); });
  const chat = await sessions.start({ cwd: root, profileId: 'pi' });
  await sessions.input(chat.id, 'Current turn');
  driver.push('item.start', { id: 'active-tool', kind: 'tool', turnId: 'provider-1' });
  for (const [n, data] of ['Read helper message', 'Unread helper message'].entries()) {
    await delivery.deliver({ id: chat.id, data, source: 'agent', messageId: String(n + 1).repeat(32) });
    await until(() => driver.steered.length === n + 1);
  }
  const next = { id: chat.id, data: 'Next owner message', delivery: 'queue', messageId: '3'.repeat(32) };
  if (ownerWaiting) await delivery.deliver(next);
  assert.equal((await sessions.interrupt(chat.id)).next, true);
  await until(() => driver.messages.length === 2);
  if (!ownerWaiting) await delivery.deliver(next);
  driver.finish();
  await until(() => driver.messages.length === 3);
  assert.deepEqual(driver.messages, ['Current turn', 'Unread helper message', 'Next owner message']);
});
