import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { EventEmitter, once } from 'node:events';
import { WebSocketServer } from 'ws';
import { appendFileSync, existsSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from './helpers.mjs';

const root = mkdtempSync(join(tmpdir(), 'helm-native-codex-'));
process.env.HELM_DIR = join(root, 'helm');
mkdirSync(process.env.HELM_DIR);
const home = join(root, 'codex');
mkdirSync(join(home, 'app-server-control'), { recursive: true });
const socket = join(home, 'app-server-control/app-server-control.sock');
const threadId = '01a11111-0000-7000-8000-000000000001';
const path = join(home, 'native.jsonl');
writeFileSync(path, [
  { type: 'session_meta', payload: { id: threadId, cwd: root } },
  { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Continue this native thread' }] } },
].map(JSON.stringify).join('\n') + '\n');
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
  { id: 'native-codex', engine: 'codex', label: 'Codex', cmd: 'codex', args: [], env: { CODEX_HOME: home }, source: 'custom' },
] }));
const { watchSessionChanges } = await import('../packages/connect/src/session-changes.js');
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { CodexDriver } = await import('../packages/connect/src/drivers/codex.js');
const { UNUSED_MS } = await import('../packages/connect/src/session-worktrees.js');
class OfflineHost extends EventEmitter { async ensure() { return false; } has() { return false; } hasProc() { return false; } nativeSessions() { return []; } detach() {} }
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting for the state'); await new Promise((r) => setTimeout(r, 5)); }
};
const createSessions = () => new Sessions({ terminals: new OfflineHost(), nativeHost: new OfflineHost(), procHost: new OfflineHost(),
  nativeDiscovery: true, launchAuth: async () => new Map(), launchModels: async () => null });
/** The row of a chat that Codex closed. A list can join a check from before that, so ask until a new one has answered. */
const listClosed = async (sessions, id) => {
  const end = Date.now() + 5000;
  for (;;) {
    const row = (await sessions.list()).find((r) => r.id === id);
    if (!row.alive || Date.now() > end) return row;
  }
};
const http = createServer();
const wsServer = new WebSocketServer({ server: http });
const seen = [];
const requests = new EventEmitter();
const answers = [];
let approved = false;
let approvalsReviewer = 'user';
let nativeId = threadId;
let emptyThread = false;
let loaded = true;
let approveFirstTurn = false;
let activeTurn = null;
let failResumes = 0;
let extraTurns = [];
let listFails = false;
let listGate = null;
let closeAfterRead = false;
let resumeGate = null;
let readFails = false;
let dropAfterResume = false;
let loseTurnReply = false;
const status = () => approved ? { type: 'idle' } : { type: 'active', activeFlags: ['waitingOnApproval'] };
const thread = () => ({ id: nativeId, path: emptyThread ? join(home, 'not-created-yet.jsonl') : path, cwd: root, name: 'Native terminal task', canAcceptDirectInput: true, createdAt: 1, updatedAt: 2, status: activeTurn ? {type:'active',activeFlags:[]} : status(), turns: [...extraTurns, ...(activeTurn ? [{id:activeTurn,status:'inProgress',items:[]}] : [])] });
const broadcast = (method, params) => { for (const c of wsServer.clients) c.send(JSON.stringify({ method, params })); };
wsServer.on('connection', (ws) => ws.on('message', async (raw) => {
  const m = JSON.parse(String(raw)); seen.push(m); requests.emit('request', m);
  if (!m.method) {
    answers.push(m); approved = true;
    broadcast('serverRequest/resolved', { threadId, requestId: 'same-native-request' });
    broadcast('thread/status/changed', { threadId, status: status() });
    return;
  }
  if (m.id == null) return;
  let result = {};
  switch (m.method) {
    case 'thread/loaded/list':
      if (listFails) { ws.send(JSON.stringify({ id: m.id, error: { message: 'daemon busy' } })); return; }
      result = { data: loaded ? [nativeId] : [] };
      if (listGate) { requests.emit('held'); const late = result; void listGate.then(() => ws.send(JSON.stringify({ id: m.id, result: late }))); return; }
      break;
    case 'thread/read':
      if (readFails && m.params.threadId === nativeId) { ws.send(JSON.stringify({ id: m.id, error: { message: 'read timed out' } })); return; }
      result = { thread: thread() };
      if (closeAfterRead) { closeAfterRead = false; loaded = false; }
      break;
    case 'thread/start': result = { thread: thread(), model: m.params.model, approvalPolicy: m.params.approvalPolicy, sandbox: m.params.sandbox }; break;
    case 'thread/resume':
      if (failResumes > 0 && m.params.threadId === nativeId) { failResumes -= 1; ws.send(JSON.stringify({ id: m.id, error: { message: 'thread busy, try again' } })); return; }
      if (resumeGate) await resumeGate;
      if (m.params.threadId === nativeId) loaded = true; // as Codex does
      result = { thread: thread(), model: 'native-model', approvalPolicy: 'on-request', approvalsReviewer, sandbox: { type: 'workspaceWrite' } }; break;
    case 'turn/start':
      emptyThread = false;
      if (approveFirstTurn) approved = false;
      if (loseTurnReply) {
        extraTurns = [{ id: 'accepted-once', status: 'completed', items: [{ type: 'userMessage', clientUserMessageId: m.params.clientUserMessageId },
          { id: 'saved-reply', type: 'agentMessage', text: 'Finished while Helm was disconnected.' }] }];
        if (loseTurnReply === 'disconnect') ws.terminate();
        else ws.send(JSON.stringify({ id: m.id, error: { message: 'turn/start timed out', deliveryUncertain: true } }));
        return;
      }
      result = { turn: { id: 'native-next-turn' } }; break;
  }
  ws.send(JSON.stringify({ id: m.id, result }));
  // Codex's own service drops the link right after a chat starts (2026-11-11).
  if (m.method === 'thread/resume' && dropAfterResume) { dropAfterResume = false; ws.terminate(); return; }
  if (m.method === 'thread/resume' && !approved) ws.send(JSON.stringify({ id: 'same-native-request', method: 'item/commandExecution/requestApproval', params: {
    threadId: nativeId, turnId: 'native-running-turn', itemId: 'native-command', command: 'printf SAFE', availableDecisions: ['accept', 'cancel'],
  } }));
}));
await new Promise((resolve) => http.listen(socket, resolve));

test('the watcher finds a new session tree and follows a replaced directory', async t => {
  const dir = join(root, 'watch-tree');
  const transcript = join(dir, 'day', 'session.jsonl');
  const events = new EventEmitter();
  const stop = watchSessionChanges(changes => events.emit('sweep', changes), {
    roots: () => [{ path: dir, group: 'codex', recursive: true, match: name => name.endsWith('.jsonl') }],
    fallbackMs: 30_000,
  });
  t.after(stop);
  const next = () => once(events, 'sweep', { signal: AbortSignal.timeout(2000) });
  await next();
  for (const text of ['first', 'replacement']) {
    const appeared = next();
    mkdirSync(join(dir, 'day'), { recursive: true });
    writeFileSync(transcript, text);
    assert.deepEqual((await appeared)[0], new Set(['codex']));
    const updated = next();
    appendFileSync(transcript, ' next message');
    assert.deepEqual((await updated)[0], new Set(['codex']));
    if (text === 'first') renameSync(dir, join(root, 'watch-tree-old'));
  }
});

test('the safety sweep sees a new transcript when the watcher misses its event', async t => {
  const dir = join(root, 'missed-event');
  const transcript = join(dir, 'session.jsonl');
  mkdirSync(dir);
  const events = new EventEmitter();
  const stop = watchSessionChanges(changes => events.emit('sweep', changes, existsSync(transcript)), {
    roots: () => [{ path: dir, group: 'codex' }],
    watchDir: () => Object.assign(new EventEmitter(), { close() {} }),
    fallbackMs: 250,
  });
  t.after(stop);
  const next = () => once(events, 'sweep', { signal: AbortSignal.timeout(2000) });
  assert.deepEqual(await next(), [new Set(['all']), false]);
  const found = next();
  writeFileSync(transcript, 'new session');
  assert.deepEqual(await found, [new Set(['all']), true]);
});

test('a burst of new session folders is scanned once and watched for later writes', async t => {
  const dir = join(root, 'watch-burst');
  mkdirSync(dir);
  const events = new EventEmitter();
  const watched = new Map();
  let scans = 0;
  const stop = watchSessionChanges(changes => events.emit('sweep', changes), {
    roots: () => {
      scans++;
      return [{ path: dir, group: 'codex', recursive: true, match: name => name.endsWith('.jsonl') }];
    },
    watchDir: (path, options, changed) => {
      watched.set(path, changed);
      return Object.assign(new EventEmitter(), { close() { watched.delete(path); } });
    },
  });
  t.after(stop);
  const next = () => once(events, 'sweep', { signal: AbortSignal.timeout(2000) });
  await next();
  const batch = next();
  for (const name of ['first', 'second', 'third']) {
    mkdirSync(join(dir, name));
    watched.get(dir)('rename', name);
    writeFileSync(join(dir, name, 'session.jsonl'), '{}\n');
  }
  assert.deepEqual((await batch)[0], new Set(['codex']));
  assert.equal(scans, 2);
  const changed = next();
  watched.get(join(dir, 'second'))('change', 'session.jsonl');
  assert.deepEqual((await changed)[0], new Set(['codex']));
  assert.equal(scans, 2);
});

test('a new native Codex transcript publishes the chat without a list request', async t => {
  const dir = join(home, 'sessions', 'new-day');
  const sessions = createSessions();
  loaded = false;
  t.after(async () => {
    await sessions.stop();
    loaded = true;
    rmSync(dir, { recursive: true, force: true });
  });
  assert.equal((await sessions.list()).some(row => row.engineSessionId === threadId), false);
  const announced = once(sessions, 'session', { signal: AbortSignal.timeout(2000) });
  loaded = true;
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'rollout.jsonl'), '');
  const [chat] = await announced;
  assert.equal(chat.engineSessionId, threadId);
  assert.equal(chat.alive, true);
});

for (const loss of ['timeout', 'disconnect']) test(`a lost turn reply after ${loss} reads the original number without another send`, async t => {
  approved = true;
  loseTurnReply = loss;
  const driver = new CodexDriver({ cmd: 'test-codex-receipts', cwd: root, env: { CODEX_HOME: home },
    nativeSocket: socket, nativeManaged: true, engineSessionId: threadId, transcript: path, deliveryMode: () => true });
  const log = collect(driver);
  t.after(async () => { loseTurnReply = false; approved = false; extraTurns = []; await driver.suspend(); });
  const before = seen.length;
  await driver.send('This message arrived once');
  assert.equal(seen.slice(before).filter(row => row.method === 'turn/start').length, 1);
  assert.ok(seen.slice(before).some(row => row.method === 'thread/read' && row.params.includeTurns));
  assert.equal(log.of('turn.done').find(e => e.turnId === 'accepted-once')?.status, 'ok');
  assert.equal(log.of('item.delta').find(e => e.id === 'saved-reply')?.text, 'Finished while Helm was disconnected.');
  assert.equal(driver.status, 'idle');
});

test('a migrated send cannot use an old Codex prompt with no message number', async t => {
  extraTurns = [{ id: 'old-unmarked-turn', status: 'completed', items: [{ type: 'userMessage' }] }];
  const driver = new CodexDriver({ cmd: 'test-codex-migrated', cwd: root, env: { CODEX_HOME: home }, nativeSocket: socket,
    nativeManaged: true, engineSessionId: threadId, transcript: path });
  t.after(async () => { extraTurns = []; await driver.suspend(); });
  const log = collect(driver);
  await driver.start();
  await driver.checkDelivery({ inputId: 'migrated-ticket', text: 'Old prompt' });
  assert.equal(log.of('turn.start').some(e => e.inputId === 'migrated-ticket'), false);
  assert.deepEqual(log.of('input.consumed'), []);
});

test('a shared hosted Codex server replaces a lost rollout without replacing the other chat', async t => {
  const live = 'live-thread', fresh = 'fresh-thread';
  const calls = [];
  let receive;
  const pipe = {
    onData(fn) { receive = fn; }, onExit() {}, detach() {},
    write(raw) {
      const request = JSON.parse(raw);
      if (request.id == null) return;
      calls.push(request);
      const { method, params } = request;
      const reply = method === 'thread/read' && params.threadId === threadId ? { error: { message: 'no rollout found for thread' } }
        : { result: method === 'turn/start' ? { turn: { id: 'fresh-turn' } }
          : { thread: { id: method === 'thread/start' ? fresh : live, status: { type: 'idle' } } } };
      receive(JSON.stringify({ id: request.id, ...reply }) + '\n');
    },
  };
  const procHost = { hasProc: () => true, procPipe: () => pipe };
  const opts = { cmd: 'test-codex-shared-history', cwd: root, env: { CODEX_HOME: home }, procHost };
  const other = new CodexDriver({ ...opts, engineSessionId: live });
  const missing = new CodexDriver({ ...opts, engineSessionId: threadId, readSavedHistory: async () => ({ missing: true }) });
  t.after(async () => { await missing.suspend(); await other.suspend(); });
  await other.start();
  const lost = [];
  missing.on('historyMissing', () => lost.push(true));
  await missing.send('Continue there');
  assert.equal(other.threadId, live);
  assert.equal(missing.threadId, fresh);
  assert.deepEqual(lost, [true]);
  assert.equal(calls.find(call => call.method === 'turn/start').params.threadId, fresh);
});

test('an idle Helm Codex chat uses its saved conversation when the shared socket is gone', async t => {
  const calls = [];
  let receive;
  const pipe = {
    onData(fn) { receive = fn; }, onExit() {}, detach() {},
    write(raw) {
      const request = JSON.parse(raw);
      if (request.id == null) return;
      calls.push(request.method);
      const result = request.method === 'thread/resume' ? { thread: { id: threadId, path, status: { type: 'idle' } } }
        : request.method === 'turn/start' ? { turn: { id: 'saved-turn' } } : {};
      receive(JSON.stringify({ id: request.id, result }) + '\n');
    },
  };
  const procHost = { hasProc: () => false, async openProc() {}, procPipe: () => pipe };
  const driver = new CodexDriver({ cmd: 'test-codex-daemon', cwd: root, env: { CODEX_HOME: home }, procHost,
    nativeSocket: join(home, 'absent.sock'), nativeManaged: true, engineSessionId: threadId, transcript: path, deliveryMode: () => true });
  t.after(() => driver.suspend());
  await driver.send('Continue the saved task');
  assert.equal(driver.nativeSocket, null);
  assert.deepEqual(calls, ['initialize', 'thread/resume', 'turn/start']);
});

test('ordinary Codex daemon sessions join the same live request without spawning, changing policy or taking a second writer', async () => {
  const first = createSessions();
  const rows = await first.list();
  assert.equal(rows.length, 1);
  const s = rows[0];
  assert.equal(s.nativeCodex, true); assert.equal(s.shared, true); assert.equal(s.engineSessionId, threadId);
  assert.equal(s.nativeSocket, undefined, 'machine-local transport stays private');
  const resume = seen.find((m) => m.method === 'thread/resume');
  assert.deepEqual(resume.params, { threadId, excludeTurns: true }, 'attach preserves the terminal-selected configuration');
  await until(() => first.history(s.id).pending[0]?.requestId === 'same-native-request');
  await first.stop();
  assert.equal(answers.length, 0, 'restart neither denies nor interrupts a live native request');
  const second = createSessions();
  const rejoined = await second.list();
  assert.equal(rejoined[0].id, s.id);
  await until(() => second.history(s.id).pending[0]?.requestId === 'same-native-request');
  await second.answer(s.id, 'same-native-request', { option: 'allow' });
  await until(() => answers.length > 0);
  assert.deepEqual(answers[0], { jsonrpc: '2.0', id: 'same-native-request', result: { decision: 'accept' } });
  await second.input(s.id, 'Continue from phone');
  const send = seen.find((m) => m.method === 'turn/start');
  assert.equal(send.params.threadId, threadId);
  assert.equal(send.params.approvalPolicy, undefined);
  assert.equal(send.params.sandboxPolicy, undefined);
  await second.stop();
});

test('an approval answered in the native terminal resolves the matching Helm sheet', () => {
  const d = new CodexDriver({ cmd: 'codex', cwd: root, engineSessionId: threadId, nativeSocket: socket });
  d.onServerRequest({ id: 'native-local-answer', method: 'item/commandExecution/requestApproval', params: { threadId, command: 'printf SAFE' } });
  assert.equal(d.pending.size, 1);
  d.onNotification('serverRequest/resolved', { threadId, requestId: 'native-local-answer' });
  assert.equal(d.pending.size, 0);
});

test('a new terminal is controllable before its first rollout and subscribes when that rollout appears', async () => {
  nativeId = '01a11111-0000-7000-8000-000000000002';
  emptyThread = true;
  const before = seen.length;
  const sessions = createSessions();
  const rows = await sessions.list();
  const s = rows.find(s => s.engineSessionId === nativeId);
  assert.equal(s.alive, true);
  assert.equal(s.status, 'idle');
  assert.equal(seen.slice(before).some(m => m.method === 'thread/resume'), false);
  await sessions.input(s.id, 'Start from phone');
  assert.equal(seen.slice(before).find(m => m.method === 'turn/start').params.threadId, nativeId);
  emptyThread = false;
  await sessions.list();
  assert.ok(seen.slice(before).some(m => m.method === 'thread/resume' && m.params.threadId === nativeId));
  await sessions.stop();
});

test('the first prompt subscribes immediately and replays an approval before the next discovery poll', async () => {
  nativeId = '01a11111-0000-7000-8000-000000000003';
  emptyThread = true; approved = true; approveFirstTurn = true;
  const sessions = createSessions();
  const s = (await sessions.list()).find(s => s.engineSessionId === nativeId);
  await sessions.input(s.id, 'Ask before running');
  await until(() => sessions.history(s.id).pending[0]?.requestId === 'same-native-request');
  approveFirstTurn = false; approved = true;
  await sessions.stop();
});

test('a transient native disconnect preserves approvals and reconnects without an exit error', async () => {
  const d = new CodexDriver({cmd:'codex',env:{CODEX_HOME:home},cwd:root,engineSessionId:nativeId,transcript:path,nativeSocket:socket});
  const events = []; d.on('event', e => events.push(e));
  await d.start();
  d.onServerRequest({id:'still-pending',method:'item/commandExecution/requestApproval',params:{threadId:nativeId,command:'printf SAFE'}});
  for (const client of wsServer.clients) client.terminate();
  await until(() => d.nativeConnected === false);
  assert.equal(d.pending.size, 1);
  assert.equal(events.some(e => e.type === 'error' || e.type === 'permission.resolved'), false);
  await d.start();
  assert.equal(d.nativeConnected, true);
  await d.kill();
});

test('a link Codex drops while a chat starts is opened again before the first message', async () => {
  // Three new helpers failed this way with "Cannot read properties of null
  // (reading 'call')": the chat counted as started with no link left.
  const d = new CodexDriver({cmd:'codex',env:{CODEX_HOME:home},cwd:root,engineSessionId:nativeId,transcript:path,nativeSocket:socket});
  const events = []; d.on('event', e => events.push(e));
  approved = true;
  dropAfterResume = true;
  const before = seen.length;
  await d.send('First message after a dropped link');
  const sent = seen.slice(before).filter(m => m.method === 'turn/start');
  assert.equal(sent.length, 1, 'the message reached Codex');
  assert.equal(sent[0].params.threadId, nativeId);
  assert.equal(d.nativeConnected, true);
  assert.equal(events.some(e => e.type === 'error'), false);
  await d.kill();
});

test('busy native input uses the active terminal turn and unloaded native threads become offline', async t => {
  nativeId = '01a11111-0000-7000-8000-000000000004';
  activeTurn = 'terminal-active-turn';
  const sessions = createSessions();
  // A failure here must not leave the fake daemon empty for the tests below.
  t.after(async () => { loaded = true; activeTurn = null; await sessions.stop(); });
  const s = (await sessions.list()).find(s => s.engineSessionId === nativeId);
  const before = seen.length;
  await sessions.input(s.id, 'Follow the normal CLI behavior');
  const steer = seen.slice(before).find(m => m.method === 'turn/steer');
  assert.equal(steer.params.expectedTurnId, activeTurn);
  loaded = false;
  const missing = await listClosed(sessions, s.id);
  assert.equal(missing.alive, false);
  assert.equal(missing.status, 'idle');
});

test('Helm-created Codex sessions use the existing daemon while preserving the explicit model and permissions', async () => {
  nativeId = '01a11111-0000-7000-8000-000000000005';
  const sessions = createSessions();
  const before = seen.length;
  const s = await sessions.start({cwd:root,profileId:'native-codex',model:'chosen-native-model',mode:'ask'});
  const start = seen.slice(before).find(m => m.method === 'thread/start');
  assert.equal(start.params.model, 'chosen-native-model');
  assert.equal(start.params.approvalPolicy, 'on-request');
  assert.equal(s.engineSessionId, nativeId);
  assert.equal(s.nativeManaged, true);
  await sessions.stop();
});

test('a quick Codex chat opens before its transcript exists', async t => {
  nativeId = '01a11111-0000-7000-8000-000000000022';
  emptyThread = true;
  approved = true;
  const sessions = createSessions();
  const transcript = thread().path;
  t.after(async () => {
    await sessions.stop();
    rmSync(transcript, { force: true });
    emptyThread = false;
  });

  const { saveModelPrefs } = await import('../packages/connect/src/settings.js');
  const profile = { engine: 'codex', env: { CODEX_HOME: home } };
  saveModelPrefs(profile, { default: 'saved-model' });
  t.after(() => saveModelPrefs(profile, {}));
  sessions.machineInputDelivery = { enabled: true };
  sessions.launchModels = async () => ({ selectableModels: ['older-model'] });
  const before = seen.length;
  const chat = await sessions.start({ quick: true, profileId: 'native-codex' });
  assert.equal(seen.slice(before).find(m => m.method === 'thread/start').params.model, 'saved-model');
  await sessions.list({ includeDetected: true });
  assert.equal(chat.model, 'saved-model');
  await sessions.prepareHistory(chat.id);
  assert.equal(sessions.history(chat.id).events.some(event => event.type === 'turn.start'), false);

  writeFileSync(transcript, JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role: 'user', content: [{ type: 'input_text', text: 'First saved message' }],
  } }) + '\n');
  await sessions.prepareHistory(chat.id);
  assert.equal(sessions.history(chat.id).events.find(event => event.type === 'turn.start')?.text, 'First saved message');
});

test('opening a live chat after Codex writes its first file keeps one copy of the reply', async t => {
  nativeId = '01a11111-0000-7000-8000-000000000023';
  emptyThread = true;
  approved = true;
  const sessions = createSessions();
  const transcript = thread().path;
  t.after(async () => {
    await sessions.stop();
    rmSync(transcript, { force: true });
    emptyThread = false;
  });
  const chat = await sessions.start({ quick: true, profileId: 'native-codex' });
  await sessions.list({ includeDetected: true });
  await sessions.prepareHistory(chat.id);
  await sessions.input(chat.id, 'Continue this native thread');
  writeFileSync(transcript, [
    ['user', 'Continue this native thread'], ['assistant', 'Working on it'],
  ].map(([role, text]) => JSON.stringify({ type: 'response_item', payload: {
    type: 'message', role, content: [{ type: role === 'user' ? 'input_text' : 'output_text', text }],
  } })).join('\n') + '\n');
  await sessions.prepareHistory(chat.id);
  assert.equal(sessions.history(chat.id).events.some(event => event.imported), false);
});

test('a Helm-started chat is not copied in a second time when its rollout appears', async () => {
  nativeId = '01a11111-0000-7000-8000-000000000021';
  emptyThread = false; approved = true;
  const sessions = createSessions();
  const s = await sessions.start({cwd:root,profileId:'native-codex'});
  await sessions.input(s.id, 'Continue this native thread');
  await sessions.list();
  assert.equal((await sessions.list()).find(r => r.id === s.id).transcript, undefined, 'the transcript path stays off the wire');
  const starts = sessions.history(s.id).events.filter(e => e.type === 'turn.start');
  assert.equal(starts.some(e => e.imported), false, 'the message the chat already shows is not added again');
  await sessions.stop();
});

test('an older idle Helm thread resumed in a terminal joins the daemon with the same Helm identity', async () => {
  nativeId = '01a11111-0000-7000-8000-000000000006';
  const index = join(process.env.HELM_DIR,'sessions.json');
  const saved = JSON.parse(readFileSync(index,'utf8'));
  saved.sessions.push({id:'older-helm-conversation',engine:'codex',driver:'codex',profileId:'native-codex',engineSessionId:nativeId,cwd:root,status:'idle',mode:'full',createdAt:1,updatedAt:1});
  writeFileSync(index,JSON.stringify(saved));
  const sessions = createSessions();
  const rows = (await sessions.list()).filter(s=>s.engineSessionId===nativeId);
  assert.equal(rows.length,1);
  assert.equal(rows[0].id,'older-helm-conversation');
  assert.equal(rows[0].nativeCodex,true);
  assert.equal(rows[0].alive,true);
  assert.equal(rows[0].mode,'ask','show the actual terminal policy rather than the stale saved full mode');
  await sessions.stop();
});

test('native work survives Helm restart without a false interruption or duplicate writer', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000007';
  approved = true;
  activeTurn = 'native-surviving-turn';
  t.after(() => { activeTurn = null; });
  const first = createSessions();
  const s = (await first.list()).find((session) => session.engineSessionId === nativeId);
  first.events.append(s.id, { type: 'turn.start', turnId: activeTurn, text: 'Live terminal work' });
  await first.stop();
  const second = createSessions();
  t.after(() => second.stop());
  await second.resume();
  const live = (await second.list()).find((session) => session.id === s.id);
  assert.equal(live.status, 'working');
  assert.equal(live.recovery, undefined);
  assert.equal(second.history(s.id).events.some((event) => event.type === 'turn.done'
    && event.turnId === activeTurn), false, 'Helm cannot interrupt a turn owned by the terminal daemon');
});

test('a persisted native busy row whose thread is unloaded settles even before a driver attaches', async (t) => {
  loaded = false;
  t.after(() => { loaded = true; });
  const saved = JSON.parse(readFileSync(join(process.env.HELM_DIR, 'sessions.json'), 'utf8'));
  const row = saved.sessions.find((session) => session.engineSessionId === nativeId);
  row.status = 'working';
  writeFileSync(join(process.env.HELM_DIR, 'sessions.json'), JSON.stringify(saved));
  const sessions = createSessions();
  t.after(() => sessions.stop());
  await sessions.resume();
  assert.equal(sessions.get(row.id).status, 'idle');
  assert.equal(sessions.history(row.id).events.filter((event) => event.type === 'status').at(-1).status, 'idle');
});

test('the periodic native check never overwrites what the live thread just reported', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000008';
  approved = true; activeTurn = null;
  const sessions = createSessions();
  t.after(() => sessions.stop());
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  assert.equal(s.status, 'idle');
  const changes = [];
  sessions.on('session', (row) => { if (row.id === s.id) changes.push(row.status); });
  // The terminal starts a turn; the daemon's thread read lags behind it.
  broadcast('turn/started', { threadId: nativeId, turn: { id: 'terminal-turn' } });
  await until(() => sessions.get(s.id).status === 'working');
  assert.equal((await sessions.list()).find((row) => row.id === s.id).status, 'working', 'a stale snapshot does not mark live work idle');
  broadcast('thread/status/changed', { threadId: nativeId, status: { type: 'idle' } });
  broadcast('turn/completed', { threadId: nativeId, turn: { id: 'terminal-turn', status: 'completed' } });
  await until(() => sessions.get(s.id).status === 'idle');
  assert.deepEqual([...new Set(changes)], ['working', 'idle'], 'every real change reaches the app');
});

test('a native thread closed in its terminal drops questions nobody can answer, once', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000009';
  approved = false; activeTurn = null;
  t.after(() => { approved = true; loaded = true; });
  const sessions = createSessions();
  t.after(() => sessions.stop());
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  await until(() => sessions.history(s.id).pending.length === 1);
  loaded = false;
  const row = await listClosed(sessions, s.id);
  assert.equal(row.alive, false);
  assert.equal(row.status, 'idle');
  assert.deepEqual(sessions.history(s.id).pending, [], 'the closed terminal cannot answer its old question');
  const repeats = [];
  sessions.on('session', (r) => { if (r.id === s.id) repeats.push(r); });
  await sessions.list(); await sessions.list();
  assert.equal(repeats.length, 0, 'an unchanged offline thread is not re-announced on every check');
});

test('a turn that starts while the open chats are checked is not called closed', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000019';
  approved = true; activeTurn = null;
  let open;
  t.after(() => { loaded = true; listGate = null; open?.(); });
  const sessions = createSessions();
  t.after(() => sessions.stop());
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  // Codex answers from before the chat was loaded, and the answer is late.
  loaded = false;
  listGate = new Promise((resolve) => { open = resolve; });
  // Other requests can still be on their way, and a list can join a check
  // that already has its answer. Wait for the question that is held.
  const asked = once(requests, 'held');
  let check;
  for (let held = false; !held;) {
    check = sessions.list();
    held = await Promise.race([asked.then(() => true), check.then(() => false)]);
  }
  broadcast('turn/started', { threadId: nativeId, turn: { id: 'fresh-turn' } });
  await until(() => sessions.get(s.id).status === 'working');
  open(); listGate = null;
  await check;
  assert.equal(sessions.get(s.id).status, 'working');
  // A list can join a check that still runs, so ask until a new one has answered.
  const limit = Date.now() + 5000;
  while (sessions.get(s.id).status !== 'idle' && Date.now() < limit) await sessions.list();
  assert.equal(sessions.get(s.id).status, 'idle', 'a chat that really closed settles on the next check');
});

test('a check that runs while a message opens a closed chat does not lose the reply', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000021';
  approved = true; activeTurn = null;
  let open;
  t.after(() => { loaded = true; resumeGate = null; open?.(); });
  const sessions = createSessions();
  t.after(() => sessions.stop());
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  loaded = false;
  await listClosed(sessions, s.id);
  resumeGate = new Promise((resolve) => { open = resolve; });
  const from = seen.length;
  const sent = sessions.input(s.id, 'Open the chat again');
  await until(() => seen.slice(from).some((m) => m.method === 'thread/resume'));
  // Codex still loads the thread, so its list does not have it yet.
  await sessions.list();
  open(); resumeGate = null;
  await sent;
  broadcast('turn/completed', { threadId: nativeId, turn: { id: 'native-next-turn', status: 'completed' } });
  await until(() => sessions.history(s.id).events.some((e) => e.type === 'turn.done' && e.turnId === 'native-next-turn'));
  assert.equal(sessions.events.activeTurn(s.id), null);
});

test('a live native thread that fails one reconnect after restart is not treated as stopped', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000010';
  approved = true; activeTurn = 'terminal-busy-turn';
  t.after(() => { activeTurn = null; failResumes = 0; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  first.events.append(s.id, { type: 'turn.start', turnId: activeTurn, text: 'Terminal work' });
  await first.input(s.id, 'After that, update the docs', { delivery: 'queue' });
  await first.stop();
  failResumes = 1;
  const before = seen.length;
  const second = createSessions();
  t.after(() => second.stop());
  t.after(() => second.kill(s.id));
  await second.resume();
  await new Promise((r) => setTimeout(r, 30));
  const events = second.history(s.id).events;
  assert.equal(events.some((e) => e.type === 'turn.done' && e.turnId === activeTurn), false, 'the terminal turn is not marked stopped');
  assert.notEqual(second.get(s.id).recovery?.kind, 'restart');
  assert.equal(seen.slice(before).some((m) => m.method === 'turn/start'), false, 'no second writer joins the busy thread');
  assert.equal(second.get(s.id).status, 'working');
});

test('a native thread that could not be reattached at restart recovers on the next check', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000011';
  approved = true; activeTurn = null;
  t.after(() => { failResumes = 0; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  await first.input(s.id, 'Queued while the terminal works', { delivery: 'queue' });
  await first.stop();
  failResumes = 2; // the restart's own check and its reattach both fail
  const second = createSessions();
  t.after(() => second.stop());
  t.after(() => second.kill(s.id));
  await second.resume();
  assert.equal(second.get(s.id).recovery?.kind, 'error');
  assert.equal(second.get(s.id).queuePaused, true, 'nothing is replayed while the thread cannot be checked');
  await second.list();
  assert.equal(second.get(s.id).recovery, undefined, 'the warning clears once the thread is reachable');
  assert.equal(second.get(s.id).queuePaused, false);
});

test('a native turn that finished while Helm was down closes from the thread, with no restart warning', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000012';
  approved = true; activeTurn = null;
  t.after(() => { extraTurns = []; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  first.events.append(s.id, { type: 'turn.start', turnId: 'finished-while-away', text: 'Terminal work' });
  await first.stop();
  extraTurns = [{ id: 'finished-while-away', status: 'completed', items: [
    { id: 'saved-answer', type: 'agentMessage', text: 'Full reply from Codex.' },
  ] }];
  const second = createSessions();
  second.machineInputDelivery = { enabled: true };
  t.after(() => second.stop());
  t.after(() => second.kill(s.id));
  await second.resume();
  const done = second.history(s.id).events.filter((e) => e.type === 'turn.done' && e.turnId === 'finished-while-away');
  assert.deepEqual(done.map((e) => [e.status, e.error]), [['ok', undefined]]);
  assert.ok(second.history(s.id).events.some(e => e.type === 'item.delta' && e.text === 'Full reply from Codex.'));
  assert.equal(second.get(s.id).status, 'idle');
  assert.equal(second.get(s.id).recovery, undefined);
});

test('a native thread closed in its terminal while Helm was down settles from its rollout, then sends what was queued', { timeout: 10_000 }, async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000013';
  approved = true; activeTurn = 'closed-while-away';
  t.after(() => { activeTurn = null; loaded = true; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  first.events.append(s.id, { type: 'turn.start', turnId: activeTurn, text: 'Terminal work' });
  await first.input(s.id, 'Afterwards, summarise', { delivery: 'queue' });
  await first.stop();
  appendFileSync(path, [
    { type: 'event_msg', payload: { type: 'task_started', turn_id: activeTurn } },
    { type: 'event_msg', payload: { type: 'turn_aborted', turn_id: activeTurn, reason: 'interrupted' } },
  ].map((line) => JSON.stringify(line)).join('\n') + '\n');
  activeTurn = null; loaded = false;
  const sent = new Promise(resolve => {
    const onRequest = m => {
      if (m.method === 'turn/start' && m.params.input[0].text === 'Afterwards, summarise') resolve();
    };
    requests.on('request', onRequest);
    t.after(() => requests.off('request', onRequest));
  });
  const second = createSessions();
  t.after(() => second.stop());
  t.after(() => second.kill(s.id));
  await second.resume();
  await sent;
  const done = second.history(s.id).events.filter((e) => e.type === 'turn.done' && e.turnId === 'closed-while-away');
  assert.deepEqual(done.map((e) => [e.status, e.error]), [['interrupted', undefined]], 'closed as Codex recorded it');
  assert.equal(second.get(s.id).recovery, undefined, 'no "Helm restarted" warning for a terminal-owned turn');
});

test('a restart opens no idle chat that Codex closed and no finished helper, but follows a helper at work', { timeout: 10_000 }, async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000020';
  approved = true; activeTurn = null;
  t.after(() => { activeTurn = null; loaded = true; closeAfterRead = false; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  await first.stop();
  const resumes = (from) => seen.slice(from).filter((m) => m.method === 'thread/resume').length;

  // Codex closes the idle chat after Helm read it and before Helm joins it.
  closeAfterRead = true;
  let from = seen.length;
  const second = createSessions();
  t.after(() => second.stop());
  await second.resume();
  assert.equal(resumes(from), 0, 'the closed chat is not loaded again');
  await second.input(s.id, 'Continue after the restart');
  assert.equal(seen.findLast((m) => m.method === 'turn/start').params.input[0].text, 'Continue after the restart');
  broadcast('turn/completed', { threadId: nativeId, turn: { id: 'native-next-turn', status: 'completed' } });
  await until(() => second.get(s.id).status === 'idle');
  await second.stop();
  loaded = true;

  const file = join(process.env.HELM_DIR, 'sessions.json');
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  saved.sessions.find((row) => row.id === s.id).delegation = { parentId: 'lead', status: 'done' };
  writeFileSync(file, JSON.stringify(saved));
  from = seen.length;
  const third = createSessions();
  t.after(() => third.stop());
  await third.resume();
  assert.equal(resumes(from), 0, 'the finished helper stays closed');
  activeTurn = 'typed-in-the-terminal';
  // A list on a busy machine can answer before the check behind it ends.
  const limit = Date.now() + 5000;
  while (third.get(s.id).status !== 'working' && Date.now() < limit) { await third.list(); await new Promise(setImmediate); }
  assert.equal(third.get(s.id).status, 'working', 'Helm follows the helper when it works again');
  assert.equal(resumes(from), 1);
});

test('a native daemon that does not answer leaves its threads unknown and holds their queue', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000014';
  approved = true; activeTurn = 'maybe-still-running';
  t.after(() => { activeTurn = null; listFails = false; });
  const first = createSessions();
  const s = (await first.list()).find((row) => row.engineSessionId === nativeId);
  first.events.append(s.id, { type: 'turn.start', turnId: activeTurn, text: 'Terminal work' });
  await first.input(s.id, 'Then the docs', { delivery: 'queue' });
  await first.stop();
  listFails = true;
  const before = seen.length;
  const second = createSessions();
  t.after(() => second.stop());
  t.after(() => second.kill(s.id));
  await second.resume();
  const session = second.get(s.id);
  assert.equal(session.status, 'working', 'liveness is not guessed');
  assert.equal(session.queuePaused, true);
  assert.equal(session.recovery?.kind, 'error');
  assert.equal(second.history(s.id).events.some((e) => e.type === 'turn.done' && e.turnId === activeTurn), false);
  assert.equal(seen.slice(before).some((m) => m.method === 'turn/start' || m.method === 'thread/resume'), false, 'no competing writer');
  listFails = false;
  await second.list();
  assert.equal(second.get(s.id).recovery, undefined, 'the daemon answering clears the hold');
  assert.equal(second.get(s.id).queuePaused, false);
  assert.equal(second.get(s.id).status, 'working', 'the turn really is still running');
  assert.equal(seen.slice(before).some((m) => m.method === 'turn/start'), false, 'the queue still waits for it');
});

test('a native thread that cannot be read is unknown, not closed: its turn and question stay', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000015';
  approved = false; activeTurn = null;
  t.after(() => { approved = true; readFails = false; });
  const sessions = createSessions();
  t.after(() => sessions.stop());
  t.after(() => sessions.kill(s.id));
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  await until(() => sessions.history(s.id).pending.length === 1);
  sessions.events.append(s.id, { type: 'turn.start', turnId: 'asking-turn', text: 'Terminal work' });
  readFails = true;
  await sessions.list();
  assert.equal(sessions.history(s.id).pending.length, 1, 'the question is still answerable');
  assert.equal(sessions.history(s.id).events.some((e) => e.type === 'turn.done' && e.turnId === 'asking-turn'), false);
  assert.equal(sessions.get(s.id).status, 'blocked');
});

test('a Codex thread still open in its daemon keeps its worktree until the daemon lets it go', async (t) => {
  nativeId = '01a11111-0000-7000-8000-000000000016';
  approved = true; activeTurn = null; loaded = true;
  t.after(() => { loaded = true; });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const repo = join(root, 'worktree-repo');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '--allow-empty', '-m', 'first');
  const path = join(root, 'worktree-chat');
  git(repo, 'worktree', 'add', '-q', '-b', 'helm/chat-native', path, 'main');
  const sessions = createSessions();
  t.after(() => sessions.stop());
  const s = (await sessions.list()).find((row) => row.engineSessionId === nativeId);
  Object.assign(sessions.get(s.id), { updatedAt: 1, chatWorktree: { repo, path, branch: 'helm/chat-native', base: 'main', start: git(repo, 'rev-parse', 'main') } });
  const later = Date.now() + UNUSED_MS;
  assert.equal(await sessions.worktreeTidy(s.id, later), false, 'the thread is open: the folder stays');
  assert.ok(existsSync(path));
  loaded = false;
  await listClosed(sessions, s.id);
  assert.equal(await sessions.worktreeTidy(s.id, later), true, 'the daemon closed it: an unused folder goes');
  assert.ok(!existsSync(path));
});

test('native Codex keeps its reviewer and sends the one-action grant through the shared daemon', async t => {
  nativeId = '01a11111-0000-7000-8000-000000000017';
  approved = true; activeTurn = null; loaded = true; approvalsReviewer = 'auto_review';
  const sessions = createSessions();
  t.after(async () => { approvalsReviewer = 'user'; await sessions.stop(); });
  const s = (await sessions.list()).find(s => s.engineSessionId === nativeId);
  assert.equal(s.mode, 'auto-review', 'the native reviewer appears in the mode picker');
  const before = seen.length;
  await sessions.input(s.id, 'Continue');
  const start = seen.slice(before).find(m => m.method === 'turn/start');
  assert.equal(start.params.approvalsReviewer, undefined, 'attachment does not replace native settings');
  const permission = new Promise(resolve => sessions.on('event', ({ id, event }) => {
    if (id === s.id && event.type === 'permission.request') resolve(event);
  }));
  broadcast('item/autoApprovalReview/completed', {
    threadId: nativeId, turnId: 'native-next-turn', reviewId: 'native-review', targetItemId: null,
    startedAtMs: 1, completedAtMs: 2, decisionSource: 'agent',
    action: { type: 'networkAccess', host: 'example.test', target: 'example.test', port: 443, protocol: 'https' },
    review: { status: 'denied', riskLevel: 'high', userAuthorization: 'low', rationale: 'Check the destination first.' },
  });
  const card = await permission;
  await sessions.answer(s.id, card.requestId, { option: 'allow' });
  const grant = seen.find(m => m.method === 'thread/approveGuardianDeniedAction');
  assert.equal(grant.params.threadId, nativeId);
  assert.equal(grant.params.event.id, 'native-review');
  assert.equal(grant.params.event.action.type, 'network_access');
  const d = new CodexDriver({ cmd: 'codex', cwd: root, engineSessionId: nativeId, nativeSocket: socket });
  const log = collect(d);
  d.onNotification('thread/settings/updated', { threadId: nativeId, threadSettings: {
    approvalPolicy: 'on-request', approvalsReviewer: 'guardian_subagent', sandboxPolicy: { type: 'workspaceWrite' },
  } });
  assert.equal(log.of('settings').at(-1).mode, 'auto-review');
  assert.equal(d.mode, 'auto-review');
});

test.after(async () => {
  for (const c of wsServer.clients) c.terminate();
  await new Promise((resolve) => wsServer.close(resolve));
  await new Promise((resolve) => http.close(resolve));
  rmSync(root, { recursive: true, force: true });
});

test('a Codex socket file with no daemon behind it reads as no daemon, not as one that did not answer', async () => {
  const { nativeCodexThreads } = await import('../packages/connect/src/drivers/codex.js');
  // A short home: a socket path has a length limit. The daemon that
  // listened here exited without removing its socket, as when the memory
  // guard kills it, so nothing listens there now.
  const dead = mkdtempSync('/tmp/hc-');
  const left = join(dead, 'app-server-control/app-server-control.sock');
  mkdirSync(join(dead, 'app-server-control'));
  execFileSync(process.execPath, ['-e', `require('net').createServer().listen(${JSON.stringify(left)}, () => process.exit(0))`]);
  try {
    assert.equal(await nativeCodexThreads({ id: 'dead', engine: 'codex', env: { CODEX_HOME: dead } }), null);
  } finally { rmSync(dead, { recursive: true, force: true }); }
});
