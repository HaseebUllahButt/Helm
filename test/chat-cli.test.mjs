import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-managed-chat-'));
process.env.HELM_NO_SERVICE = '1';
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
  { id: 'claude', label: 'Claude', engine: 'claude', cmd: 'claude', source: 'alias' },
  { id: 'codex', label: 'Codex', engine: 'codex', cmd: 'codex', source: 'alias' },
] }));
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
const { M, E } = await import('@helm/protocol');
const { Driver } = await import('../packages/connect/src/drivers/index.js');
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { CliInput, ownerInputCommand } = await import('../packages/connect/src/cli-input.js');
const { ManagedChat, openChat, runChat } = await import('../packages/connect/src/chat-cli.js');
const { HubConnection } = await import('../packages/connect/src/hub-client.js');

class Provider extends Driver {
  constructor(options) { super(options); this.engineSessionId ||= randomUUID(); this.answers = []; this.starts = 0; }
  async start() { this.starts++; await delay(1); }
  async send(text, { inputId, beforeWrite } = {}) {
    beforeWrite?.();
    this.text = text;
    this.push('turn.start', { turnId: randomUUID(), text, inputId });
    this.push('status', { status: 'working' });
  }
  ask(request) { this.push('status', { status: 'blocked' }); this.push('permission.request', request); }
  async answer(requestId, decision) {
    if (!this.pending.has(requestId)) throw new Error('no pending request');
    this.answers.push({ requestId, decision });
    this.push('permission.resolved', { requestId, decision: decision.option });
    this.push('status', { status: this.pending.size ? 'blocked' : 'working' });
  }
  async interrupt() { this.interrupted = true; }
  async kill() { this.killed = true; this.push('status', { status: 'exited' }); }
}
function backend(ProviderClass = Provider) {
  const drivers = [];
  const runtime = new EventEmitter(); runtime.listLive = async () => new Map(); runtime.watch = () => {};
  const sessions = new Sessions(runtime, {
    events: new EventLog(join(process.env.HELM_DIR, randomUUID())),
    makeDriver: (engine, options) => { const driver = new ProviderClass({ engine, ...options }); drivers.push(driver); return driver; },
  });
  const delivery = new NumberedInputDelivery(sessions);
  class Connection extends EventEmitter {
    constructor() {
      super(); this.calls = [];
      this.broadcast = (payload) => this.emit('event', E.SESSION_EVENT, { id: payload.id, events: [payload.event] });
      sessions.on('event', this.broadcast);
    }
    async rpc(method, p = {}) {
      this.calls.push({ method, params: p });
      switch (method) {
        case M.AGENT_LIST: return { agents: [{ id: 'claude', engine: 'claude', available: true }, { id: 'codex', engine: 'codex', available: true }] };
        case M.SESSION_START: return { session: await sessions.start(p) };
        case M.SESSION_CONNECT: return { session: await sessions.connect(p.id), numberedDelivery: true };
        case M.MESSAGE_DELIVERY_SETTING: return { on: true };
        case M.SESSION_INPUT: return sessions.input(p.id, p.data);
        case M.SESSION_DELIVER: return delivery.deliver(p);
        case M.SESSION_EVENTS: return sessions.history(p.id, p);
        case M.SESSION_WATCH: return sessions.watch(p.id, p.watchId);
        case M.SESSION_UNWATCH: return sessions.unwatch(p.id, p.watchId);
        case M.SESSION_ANSWER: return sessions.answer(p.id, p.requestId, p.decision);
        case M.SESSION_INTERRUPT: return sessions.interrupt(p.id);
        case M.SESSION_KILL: return sessions.kill(p.id);
        default: throw new Error(method);
      }
    }
    close() { this.closed = true; sessions.off('event', this.broadcast); }
  }
  return { sessions, drivers, Connection };
}
const question = (requestId) => ({ requestId, kind: 'question', title: 'Choose', options: [], questions: [
  { id: 'direction', question: 'Which direction?', options: [{ label: 'Left' }, { label: 'Right' }] },
  { id: 'color', question: 'Which color?', options: [{ label: 'Blue' }, { label: 'Green' }] },
] });

test('checking a saved receipt from main releases the next plain CLI send', async () => {
  const writes = [];
  const input = new CliInput(async (method, params) => {
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: false };
    if (method === 'session.action-status') return { state: 'done', digest: 'main receipt', result: { ok: true, queued: true } };
    writes.push(params.data);
    return { ok: true };
  }, 'old-machine', { note: number => `Check ${number}.` });
  const number = input.reserve();
  await input.check(number);
  await input.send('Second message');
  assert.deepEqual(writes, ['Second message']);
});

test('main accepts two plain owner sends without a receipt check', async () => {
  const writes = [];
  const input = new CliInput(async (method, params) => {
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: false };
    assert.equal(method, M.SESSION_DELIVER);
    writes.push(params);
    return { ok: true, queued: true };
  }, 'legacy-next', { note: number => `Check ${number}.` });
  await input.send('First message');
  await input.send('Second message');
  assert.deepEqual(writes.map(p => p.data), ['First message', 'Second message']);
  assert.notEqual(writes[0].messageId, writes[1].messageId);
  assert.equal(input.pending(), undefined);
});

test('CLI timeout saves the number and retyping must check it or choose a new send', async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === M.SESSION_DELIVER) throw Object.assign(new Error('The link closed'), { code: 'disconnected' });
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: true };
    return { state: 'done', delivery: { messageId: params.actionId, accepted: true, state: 'done' } };
  };
  const first = new CliInput(rpc, 'cli-timeout', { numbered: true, timeout: 1, note: id => `Use /check ${id}.` });
  let number;
  await assert.rejects(first.send('Same words'), error => {
    number = calls.find(call => call.method === M.SESSION_DELIVER).params.messageId;
    assert.match(error.message, new RegExp(`/check ${number}`));
    return true;
  });
  const again = new CliInput(rpc, 'cli-timeout', { numbered: true, timeout: 1, note: id => `Use /check ${id}.` });
  await assert.rejects(again.send('Same words'), new RegExp(number));
  assert.deepEqual(calls.map(call => call.method), [M.SESSION_DELIVER]);
  assert.match(await again.check(number), /accepted/);
  assert.equal(calls[1].params.check, true);
  assert.equal(again.pending(), undefined);
});

test('after switching delivery off, CLI retry checks the original number without another write', async t => {
  const id = 'switch-cli', writes = [], checks = [];
  let on = true;
  const rpc = async (method, params) => {
    if (method === M.SESSION_DELIVER || method === M.SESSION_INPUT) {
      writes.push(params);
      if (on) throw Object.assign(new Error('The link closed'), { code: 'disconnected' });
      return { ok: true, legacyDelivery: true };
    }
    assert.equal(method, 'session.action-status');
    assert.equal(params.check, true);
    checks.push(params.actionId);
    return { state: 'done', delivery: { messageId: writes[0].messageId, accepted: true, state: 'done' } };
  };
  const note = number => `Run helm say ${id} --check ${number}.`;
  const first = new CliInput(rpc, id, { numbered: true, timeout: 1, note });
  await assert.rejects(ownerInputCommand(first, ['Same words'], id), /--check ([a-f0-9]{32})/);
  on = false;
  const input = new CliInput(rpc, id, { numbered: false, note });
  const saved = input.pending();
  assert.equal(saved, writes[0].messageId);
  await assert.rejects(ownerInputCommand(input, ['Same words'], id), { code: 'cli_send_held' });

  const connection = Object.assign(new EventEmitter(), { rpc });
  let output = '';
  const chat = new ManagedChat(connection, id, { numbered: false, write: text => { output += text; } });
  t.after(() => chat.close());
  await assert.rejects(chat.line('Same words'), { code: 'cli_send_held' });
  assert.match(await ownerInputCommand(input, ['--check', saved], id), /accepted/);
  assert.equal(input.pending(), undefined);
  await chat.line(`/check ${saved}`);
  assert.match(output, /accepted/);
  assert.deepEqual(checks, [saved, saved]);
  assert.deepEqual(writes.map(p => p.data), ['Same words']);
});

for (const engine of ['claude', 'codex']) test(`${engine}: terminal and app answer the same provider; reconnect keeps pending prompts`, async () => {
  const { sessions, drivers, Connection } = backend();
  const terminal = new Connection(), app = new Connection();
  const { session } = await openChat([engine], { rpc: terminal.rpc.bind(terminal), cwd: '/tmp' });
  const provider = drivers[0];
  assert.equal(drivers.length, 1);
  assert.equal(session.engineSessionId, provider.engineSessionId);
  assert.equal(session.shared, true);
  assert.equal((await sessions.list()).find(s => s.id === session.id).alive, true);
  let output = '';
  const chat = new ManagedChat(terminal, session.id, { numbered: true, write: (text) => { output += text; } });
  await terminal.rpc(M.SESSION_WATCH, { id: session.id, watchId: 'terminal' });
  await app.rpc(M.SESSION_WATCH, { id: session.id, watchId: 'phone' });
  await chat.sync();
  await chat.line('First message');
  const send = terminal.calls.find(call => call.method === M.SESSION_DELIVER);
  assert.match(send.params.messageId, /^[a-f0-9]{32}$/);
  assert.equal(sessions.inputDelivery.status(send.params.messageId).delivery.accepted, true);
  const requestId = `native-${engine}-approval`;
  provider.ask({ requestId, kind: 'command', title: 'Run this', detail: 'echo test', options: [{ id: 'allow' }, { id: 'deny' }] });
  assert.match(output, /echo test/);
  await app.rpc(M.SESSION_ANSWER, { id: session.id, requestId, decision: { option: 'allow' } });
  await assert.rejects(chat.line(`/allow ${requestId}`), /answered on another device/);
  assert.equal(provider.answers.length, 1);
  assert.equal(provider.answers[0].requestId, requestId);

  provider.ask(question('native-question'));
  await chat.line('/answer 1 2');
  assert.equal(provider.answers.length, 1, 'partial question answers stay local until complete');
  await chat.line('/answer 2 Green');
  assert.deepEqual(provider.answers.at(-1), { requestId: 'native-question', decision: { option: 'allow', answers: { 'Which direction?': 'Right', 'Which color?': 'Green' } } });
  provider.ask({ requestId: 'still-pending', kind: 'command', title: 'Later', options: [{ id: 'allow' }, { id: 'deny' }] });
  chat.close();
  await terminal.rpc(M.SESSION_UNWATCH, { id: session.id, watchId: 'terminal' }); terminal.close();
  assert.equal(sessions.watching(session.id), true, 'the phone keeps its own watch lease');
  assert.equal(provider.killed, undefined);
  assert.equal(sessions.history(session.id).pending[0].requestId, 'still-pending');
  const reconnected = new Connection();
  await openChat(['--attach', session.id], { rpc: reconnected.rpc.bind(reconnected) });
  assert.equal(drivers.length, 1, 'another frontend never creates another provider');
  const nextChat = new ManagedChat(reconnected, session.id, { write: (text) => { output += text; } });
  await nextChat.sync();
  await nextChat.line('/deny');
  assert.equal(provider.answers.at(-1).requestId, 'still-pending');
  assert.equal(provider.answers.at(-1).decision.option, 'deny');
  await nextChat.line('/stop'); assert.equal(provider.interrupted, true);
  nextChat.close(); reconnected.close(); app.close();
  await sessions.kill(session.id);
});

test('concurrent managed joins share a single startup and preserve shared state on disk', async () => {
  const { sessions, drivers, Connection } = backend();
  const session = await sessions.start({ profileId: 'claude', cwd: '/tmp' });
  const provider = drivers[0], starts = provider.starts;
  const a = new Connection(), b = new Connection();
  await Promise.all([a.rpc(M.SESSION_CONNECT, { id: session.id }), b.rpc(M.SESSION_CONNECT, { id: session.id })]);
  assert.equal(drivers.length, 1);
  assert.equal(provider.starts, starts + 1);
  const restored = new Sessions(new EventEmitter(), { makeDriver: () => { throw Error('history must not launch'); } });
  assert.equal(restored.get(session.id).shared, true);
  a.close(); b.close(); await sessions.kill(session.id);
});

test('CLI EOF/detach does not end a provider and releases only its viewer lease', async () => {
  const { sessions, drivers, Connection } = backend();
  const input = new PassThrough(), output = new PassThrough();
  let text = ''; output.on('data', (chunk) => { text += chunk; });
  const connection = new Connection();
  const running = runChat(['codex'], { connection, input, output });
  while (!text.endsWith('> ')) await delay(5);
  input.end('Hello\n/detach\nNever send this\n');
  await running;
  assert.equal(drivers[0].text, 'Hello');
  assert.equal(drivers[0].killed, undefined);
  assert.equal(connection.calls.some(call => call.method === M.SESSION_KILL), false);
  assert.equal(connection.calls.filter(call => call.method === M.SESSION_UNWATCH).length, 1);
  assert.equal(connection.closed, true);
  assert.equal(sessions.watching([...connection.calls].find(call => call.method === M.SESSION_CONNECT).params.id), false);
  await sessions.kill(connection.calls.find(call => call.method === M.SESSION_CONNECT).params.id);
});

test('push/history race and missing sequences recover without displaying duplicate output', async () => {
  const connection = new EventEmitter();
  const events = [
    { seq: 1, type: 'item.start', id: 'text', kind: 'text' },
    { seq: 2, type: 'item.delta', id: 'text', text: 'one' },
  ];
  connection.rpc = async (_method, params) => {
    connection.emit('event', E.SESSION_EVENT, { id: 's', events: [events.at(-1)] });
    return { events: events.filter(event => params.tail || event.seq > params.since), last: events.at(-1).seq, pending: [] };
  };
  let output = '';
  const chat = new ManagedChat(connection, 's', { write: text => { output += text; } });
  await chat.sync();
  assert.equal(output, '\nAgent: one');
  events.push({ seq: 3, type: 'item.delta', id: 'text', text: 'two' }, { seq: 4, type: 'item.delta', id: 'text', text: 'three' });
  connection.emit('event', E.SESSION_EVENT, { id: 's', events: [events[3]] });
  await chat.sync();
  assert.equal(output, '\nAgent: onetwothree');
  chat.close();
});

test('the chat CLI shows the provider cause beside a failed reply', async () => {
  const connection = new EventEmitter();
  const events = [
    { seq: 1, type: 'turn.done', turnId: 'old', status: 'error', error: 'Pi ran out of retries.' },
    { seq: 2, type: 'error', turnId: 'new', kind: 'provider-reply', message: 'Too many requests.' },
    { seq: 3, type: 'turn.done', turnId: 'new', status: 'ok' },
  ];
  connection.rpc = async () => ({ events, last: 3, pending: [] });
  let output = '';
  const chat = new ManagedChat(connection, 's', { write: text => { output += text; } });
  try {
    await chat.sync();
    assert.equal(output, '\n[error] Pi ran out of retries.\n\n[error] Too many requests.\n');
  } finally { chat.close(); }
});

test('the chat CLI prints a Codex command failure cause once', async () => {
  const connection = new EventEmitter();
  connection.rpc = async () => ({ events: [
    { seq: 1, type: 'error', kind: 'command', message: 'Cannot list permissions.' },
  ], last: 1, pending: [] });
  let output = '';
  const chat = new ManagedChat(connection, 's', { write: text => { output += text; } });
  try {
    await chat.sync();
    connection.emit('event', E.SESSION_EVENT, { id: 's', events: [
      { seq: 2, type: 'turn.done', turnId: 'cmd', status: 'error', error: 'Cannot list permissions.' },
    ] });
    assert.equal(output, '\nCannot list permissions.\n\n[error]\n');
  } finally { chat.close(); }
});

test('helm chat prints one cause when a command fails in its events and input reply', async () => {
  const connection = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  const cause = 'Cannot list permissions.';
  const events = [];
  let printed = '', beforeUnreported;
  connection.close = () => {};
  connection.rpc = async (method, params) => {
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: true };
    if (method === M.SESSION_CONNECT) return { session: { id: 's', engine: 'codex', quick: true }, numberedDelivery: true };
    if (method === M.SESSION_EVENTS) {
      return { events: events.filter(event => event.seq > (params.since ?? 0)), last: events.length, pending: [] };
    }
    if (method === M.SESSION_DELIVER) {
      if (params.data === '/permissions') {
        events.push(
          { seq: 1, type: 'turn.start', turnId: 'cmd', messageId: params.messageId, text: '/permissions' },
          { seq: 2, type: 'error', kind: 'command', message: cause },
          { seq: 3, type: 'status', status: 'working' },
          { seq: 4, type: 'turn.done', turnId: 'cmd', status: 'error', error: cause },
        );
      } else if (params.data === '/unreported') {
        beforeUnreported = printed;
        throw new Error(cause);
      } else {
        connection.emit('event', E.SESSION_EVENT, { id: 's', events });
        return { delivery: { messageId: params.messageId, state: 'done', accepted: true } };
      }
      throw new Error(cause);
    }
    return {};
  };
  output.on('data', chunk => { printed += chunk; });
  const running = runChat(['--attach', 's'], { connection, input, output });
  input.end('/permissions\nshow later events\n/unreported\n');
  await running;
  assert.equal(beforeUnreported.split(cause).length - 1, 1, beforeUnreported);
  assert.equal(printed.slice(beforeUnreported.length).split(cause).length - 1, 1, printed);
  assert.match(printed, /\[error\]/);
});

test('a failed command given to helm chat at launch prints once and exits with failure', async () => {
  const connection = new EventEmitter();
  const input = new PassThrough(), output = new PassThrough();
  const cause = 'Cannot list permissions.';
  const events = [];
  connection.close = () => {};
  connection.rpc = async (method, params) => {
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: true };
    if (method === M.AGENT_LIST) return { agents: [{ id: 'codex', engine: 'codex', available: true }] };
    if ([M.SESSION_START, M.SESSION_CONNECT].includes(method)) return { session: { id: 's', engine: 'codex', quick: true }, numberedDelivery: true };
    if (method === M.SESSION_EVENTS) return { events, last: events.length, pending: [] };
    if (method === M.SESSION_DELIVER) {
      events.push(
        { seq: 1, type: 'turn.start', turnId: 'cmd', messageId: params.messageId, text: '/permissions' },
        { seq: 2, type: 'turn.done', turnId: 'cmd', status: 'error', error: cause },
      );
      throw new Error(cause);
    }
    return {};
  };
  let printed = '';
  output.on('data', chunk => { printed += chunk; });
  const before = process.exitCode;
  input.end();
  try {
    await runChat(['codex', '--quick', '--', '/permissions'], { connection, input, output });
    assert.equal(printed.split(cause).length - 1, 1, printed);
    assert.equal(process.exitCode, 1);
    assert.doesNotMatch(printed, /> $/);
  } finally { process.exitCode = before; }
});

test('a failure for an older command with the same words does not hide this command failure', async t => {
  const connection = new EventEmitter();
  const cause = 'Cannot list permissions.';
  connection.rpc = async (method) => {
    if (method === M.MESSAGE_DELIVERY_SETTING) return { on: true };
    if (method === M.SESSION_DELIVER) throw new Error(cause);
    return { events: [
      { seq: 1, type: 'turn.start', turnId: 'old', messageId: '0'.repeat(32), text: '/permissions' },
      { seq: 2, type: 'turn.done', turnId: 'old', status: 'error', error: cause },
    ], last: 2, pending: [] };
  };
  const chat = new ManagedChat(connection, 'different-command', { numbered: true, write() {} });
  t.after(() => chat.close());
  await assert.rejects(chat.line('/permissions', { reportCommandFailure: true }), /Cannot list permissions/);
});

test('helm chat prints each failed Codex review once in live output and history', async () => {
  const cause = 'Cannot start the review.';
  class ReviewProvider extends Provider {
    async send(text, { inputId } = {}) {
      const turnId = randomUUID();
      this.push('turn.start', { turnId, inputId, text, tentative: true });
      this.push('turn.done', { turnId, status: 'error', error: cause });
      this.push('status', { status: 'idle' });
      throw new Error(cause);
    }
  }
  const { sessions, Connection } = backend(ReviewProvider);
  const connection = new Connection();
  const { session } = await openChat(['codex', '--quick'], { rpc: connection.rpc.bind(connection) });
  const input = new PassThrough(), output = new PassThrough();
  let live = '', history = '';
  output.on('data', chunk => { live += chunk; });
  try {
    const running = runChat(['--attach', session.id], { connection, input, output });
    input.end('/review\n/review\n');
    await running;
    const log = sessions.history(session.id).events;
    const echoes = new Map(log.filter(event => event.type === 'turn.start' && event.inputId)
      .map(event => [event.turnId, event.inputId]));
    assert.equal(new Set(echoes.values()).size, 2);
    assert.equal(log.filter(event => event.type === 'turn.done' && event.error === cause).length, 2);
    // Some saved logs also close the numbered input after the provider turn.
    const legacy = log.flatMap(event => {
      const inputId = echoes.get(event.turnId);
      return event.type === 'turn.done' && event.error === cause && inputId ? [event, { ...event, turnId: inputId }] : [event];
    }).map((event, i) => ({ ...event, seq: i + 1 }));
    const reopened = new Connection();
    reopened.rpc = async () => ({ events: legacy, last: legacy.length, pending: [] });
    const chat = new ManagedChat(reopened, session.id, { write: text => { history += text; } });
    try { await chat.sync(); }
    finally { chat.close(); reopened.close(); }
    assert.equal(live.split(cause).length - 1, 2, live);
    assert.equal(history.split(cause).length - 1, 2, history);
  } finally { await sessions.kill(session.id); }
});

test('persistent controller RPC carries answers and events; disconnect rejects calls without replay', async () => {
  class Socket extends EventEmitter {
    sent = [];
    send(raw) { this.sent.push(JSON.parse(raw)); }
    close() { this.emit('close'); }
  }
  const socket = new Socket();
  const client = new HubConnection(socket, 'machine', 1000);
  socket.emit('message', JSON.stringify({ t: 'welcome' })); await client.ready;
  let push;
  client.on('event', (kind, payload) => { push = { kind, payload }; });
  socket.emit('message', JSON.stringify({ t: 'event', env: 'machine', kind: E.SESSION_EVENT, payload: { id: 'thread', events: [] } }));
  assert.equal(push.payload.id, 'thread');
  const answered = client.rpc(M.SESSION_ANSWER, { id: 'thread', requestId: 'native', decision: { option: 'allow' } });
  assert.equal(socket.sent[0].params.requestId, 'native');
  socket.emit('message', JSON.stringify({ t: 'rpcResult', id: socket.sent[0].id, ok: true, result: { ok: true } }));
  assert.deepEqual(await answered, { ok: true });
  const pending = client.rpc(M.SESSION_INPUT, { id: 'thread', data: 'one message' });
  client.close();
  await assert.rejects(pending, /closed/);
  await assert.rejects(client.rpc(M.SESSION_INPUT, {}), /closed/);
  assert.equal(socket.sent.length, 2, 'mutations are sent once');
});

test('helm chat --quick starts a chat with no folder', async () => {
  const { sessions, Connection } = backend();
  const terminal = new Connection();
  const { session } = await openChat(['claude', '--quick'], { rpc: terminal.rpc.bind(terminal), cwd: '/tmp' });
  const start = terminal.calls.find((c) => c.method === M.SESSION_START);
  assert.deepEqual([start.params.quick, start.params.cwd], [true, undefined]);
  assert.equal(session.quick, true);
  assert.notEqual(session.cwd, '/tmp');
  await assert.rejects(openChat(['claude', '--quick', '--cwd', '/tmp'], { rpc: terminal.rpc.bind(terminal) }), /cannot take --cwd/);
  await sessions.kill(session.id);
  terminal.close();
});
