import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { EventEmitter } from 'node:events';
import { Script } from 'node:vm';
import { build } from 'esbuild';
import { collect, fakeCli } from './helpers.mjs';

const repo = resolve(process.env.HELM_PARITY_REPO || '.');
const root = mkdtempSync(join(tmpdir(), 'helm-off-parity-'));
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite'), HELM_NO_SERVICE: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
const from = file => import(pathToFileURL(join(repo, file)).href);
const connect = file => from(`packages/connect/src/${file}.js`);
const { SessionResume } = await connect('session-resume');
const { EventLog } = await connect('events');
const { InputDelivery } = await connect('input-delivery');
const { Daemon } = await connect('agent');
const { AgentMessages } = await connect('agent-messages');
const { ManagedChat } = await connect('chat-cli');
const { runMessageCommand } = await connect('agent-message-cli');
const { reliableInput } = await from('packages/protocol/reliable-input.js');
const { MachineInputDelivery } = await connect('machine-input-delivery').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/machine-input-delivery.js')) throw error;
  return {};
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
  const rows = ['app', 'cli', 'helper'].map(id => ({ id, title: id, driver: 'devin', engine: 'devin' }));
  const sessions = {
    get: id => rows.find(row => row.id === id), list: async () => rows,
    turnState: (_id, turnId) => turns.has(turnId) ? 'open' : null,
    async input(id, text, { turnId }) {
      turns.add(turnId);
      await write(text);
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
  return { rpc, writes };
}

test('OFF app, phone, CLI and helpers match the main queue receipt', async t => {
  const { rpc, writes } = machine(t);
  const compiled = await build({ absWorkingDir: repo, entryPoints: ['apps/web/src/client.ts'], format: 'cjs', bundle: true, write: false });
  const script = new Script(compiled.outputFiles[0].text);
  for (const [index, caller] of ['desktop', 'phone'].entries()) {
    const module = { exports: {} }, saved = new Map();
    script.runInNewContext({ module, AbortController, Date, setTimeout, setInterval, clearTimeout, clearInterval,
      localStorage: { get length() { return saved.size; }, key: i => [...saved.keys()][i],
        getItem: key => saved.get(key) ?? null, setItem: (key, value) => saved.set(key, value), removeItem: key => saved.delete(key) } });
    const client = new module.exports.Client([], 'test', undefined, {});
    t.after(() => client.close());
    client.call = (_env, method, params) => rpc(caller, method, params);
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
    inputId: text, clientId: text, now: text === 'owner', beforeWrite() {},
  }));
  await driver.start();
  notify('item/started', { turnId: 'live', item: { type: 'commandExecution', id: 'cmd', command: 'test', cwd: root } });
  await rpc('sender', 'session.deliver', { id: 'app', messageId: '1'.repeat(32), data: 'helper' });
  await rpc('owner', 'session.deliver', { id: 'app', messageId: '2'.repeat(32), data: 'owner' });
  await log.until(event => event.type === 'turn.recover');
  const moved = writes.find(request => request.method === 'turn/start');
  assert.deepEqual(moved.params.input.map(item => item.text).sort(), ['helper', 'owner']);
});
