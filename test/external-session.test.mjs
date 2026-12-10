import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { existsSync, appendFileSync, mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { holdLock } from './helpers/hold-lock.mjs';

const root = mkdtempSync(join(tmpdir(), 'helm-external-'));
const projectDir = join(root, 'Maser');
const codexHome = join(root, 'codex-home');
const threadId = '01a0cafe-0000-7000-8000-000000000001';
const sessionsDir = join(codexHome, 'sessions', '2026', '09', '20');
const locksDir = join(codexHome, 'thread-writer-locks');
const transcript = join(sessionsDir, `rollout-test-${threadId}.jsonl`);
const lock = join(locksDir, `${threadId}.lock`);
const claudeHome = join(root, 'claude-home');
const claudeProject = join(claudeHome, 'projects', projectDir.replaceAll('/', '-'));
const claudeId = '11111111-2222-4333-8444-555555555555';
const claudeTranscript = join(claudeProject, `${claudeId}.jsonl`);
const devinData = join(root, 'data');
const devinDir = join(devinData, 'devin');
const devinDb = join(devinDir, 'cli', 'sessions.db');
const devinId = 'lucky-jonquil';

process.env.HELM_DIR = join(root, 'helm');
process.env.HELM_NO_SERVICE = '1';
mkdirSync(process.env.HELM_DIR, { recursive: true });
mkdirSync(projectDir);
mkdirSync(sessionsDir, { recursive: true });
mkdirSync(locksDir, { recursive: true });
mkdirSync(claudeProject, { recursive: true });
mkdirSync(join(devinDir, 'cli'), { recursive: true });
const devinStore = new DatabaseSync(devinDb);
devinStore.exec(`
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT, working_directory TEXT, model TEXT,
    created_at INTEGER, last_activity_at INTEGER, hidden INTEGER DEFAULT 0
  );
  CREATE TABLE message_nodes (
    row_id INTEGER PRIMARY KEY, session_id TEXT, node_id INTEGER,
    parent_node_id INTEGER, chat_message TEXT, created_at INTEGER, metadata TEXT
  );
`);
devinStore.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(devinId, 'Devin history', projectDir, 'swe-test', 1, 2, 0);
devinStore.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(1, devinId, 1, null, JSON.stringify({ message_id: 'du1', role: 'user', content: 'old prompt' }), 1, null);
devinStore.prepare('INSERT INTO message_nodes VALUES (?, ?, ?, ?, ?, ?, ?)')
  .run(2, devinId, 2, null, JSON.stringify({ message_id: 'da1', role: 'assistant', content: 'old answer' }), 2, null);
devinStore.close();
process.env.XDG_DATA_HOME = devinData;
writeFileSync(transcript, [
  JSON.stringify({ type: 'session_meta', payload: { id: threadId, cwd: projectDir, cli_version: '0.154.0' } }),
  JSON.stringify({ type: 'turn_context', payload: {
    cwd: projectDir, model: 'gpt-5.6-sol', effort: 'high', approval_policy: 'never',
    sandbox_policy: { type: 'dangerFullAccess' },
  } }),
  JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(), payload: {
    type: 'custom_tool_call', name: 'exec', input: 'const r = await tools.exec_command({cmd:"pwd"}); text(r.output);',
  } }),
  JSON.stringify({ type: 'response_item', timestamp: new Date().toISOString(), payload: {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'still working' }],
  } }),
  JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: {
    total_token_usage: { input_tokens: 1000, cached_input_tokens: 500, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 1050 },
    last_token_usage: { input_tokens: 700, cached_input_tokens: 500, output_tokens: 50, reasoning_output_tokens: 10, total_tokens: 750 },
    model_context_window: 10000,
  } } }),
].join('\n') + '\n');
writeFileSync(lock, '');
writeFileSync(claudeTranscript, [
  JSON.stringify({ type: 'user', uuid: 'cu1', cwd: projectDir, timestamp: new Date().toISOString(), message: { role: 'user', content: 'hello claude' } }),
  JSON.stringify({ type: 'assistant', uuid: 'ca1', timestamp: new Date().toISOString(), message: { id: 'ca1', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'working externally' }], usage: { input_tokens: 10, output_tokens: 4, cache_read_input_tokens: 20 } } }),
].join('\n') + '\n');
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [
    { id: 'codex', label: 'Codex', engine: 'codex', cmd: 'codex', args: [], env: { CODEX_HOME: codexHome }, source: 'custom' },
    { id: 'claude', label: 'Claude', engine: 'claude', cmd: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: claudeHome }, source: 'custom' },
    { id: 'devin', label: 'Devin', engine: 'devin', cmd: 'devin', args: [], env: { XDG_DATA_HOME: devinData }, source: 'custom' },
  ],
}));

test.after(() => rmSync(root, { recursive: true, force: true }));

class Runtime extends EventEmitter {
  async listLive() { return new Map(); }
  watch() {}
}

class FakeDriver extends EventEmitter {
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.engineSessionId = opts.engineSessionId;
    this.status = 'idle';
  }
  async start() { this.started = true; }
  canRunWhileBusy(text) { return text === '/status'; }
  enableWriting() { this.monitorOnly = false; }
  async send(text) {
    this.sent = text;
    if (text === '/status') {
      this.emit('event', { type: 'turn.start', turnId: 'status-turn', text });
      this.emit('event', { type: 'item.start', id: 'status-result', turnId: 'status-turn', kind: 'text' });
      this.emit('event', { type: 'item.delta', id: 'status-result', text: 'Context: 93% left' });
      this.emit('event', { type: 'item.done', id: 'status-result', status: 'ok' });
      this.emit('event', { type: 'turn.done', turnId: 'status-turn', status: 'ok' });
    }
  }
}

test('already imported completed Codex images recover once, survive reopening, and reach cached clients', async () => {
  const id = '01a0cafe-0000-7000-8000-000000000009';
  const path = join(sessionsDir, `rollout-test-${id}.jsonl`);
  const data = 'aGVsbG8=';
  const text = '<image name=[Image #1] path="/tmp/old-image.png">\n\n</image>\n[Image #1] Fix this';
  const source = [
    { type: 'session_meta', payload: { id, cwd: projectDir } },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text }, { type: 'input_image', image_url: `data:image/png;base64,${data}` },
    ] } },
    // This record was omitted by the old parser and must not move its
    // imported cursor backwards, replaying the existing assistant answer.
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [
      { type: 'input_image', image_url: `data:image/png;base64,${data}` },
    ] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Old answer' }] } },
  ].map(x => JSON.stringify(x)).join('\n');
  writeFileSync(path, source);
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), { makeDriver: () => { throw Error('history must not start an agent'); } });
  const session = await sessions.resumeExternal({ engine: 'codex', account: 'codex', id });
  // Recreate the log written by the old parser, before opening imported images.
  sessions.events.remove(session.id);
  delete session.externalImagesVersion;
  const turnId = 'imported-old-image';
  sessions.events.append(session.id, { type: 'turn.start', turnId, text, imported: true });
  sessions.events.append(session.id, { type: 'item.start', id: 'old-answer', turnId, kind: 'text' });
  sessions.events.append(session.id, { type: 'item.delta', id: 'old-answer', text: 'Old answer' });
  sessions.events.append(session.id, { type: 'turn.done', turnId, status: 'ok' });
  session.externalImported = 2;
  // A completed chat may already have been handed over to a driven session.
  session.external = false;
  session.driver = 'codex';
  let pushed;
  sessions.on('event', ({ event }) => { if (event.type === 'turn.images') pushed = event; });
  await sessions.prepareHistory(session.id);
  const history = sessions.history(session.id).events;
  const correction = history.find(e => e.type === 'turn.images');
  assert.equal(correction.turnId, turnId);
  assert.equal(correction.text, 'Fix this');
  assert.equal(correction.attachments[0].data, data);
  assert.equal(pushed.attachments[0].data, data, 'a cached client receives the bytes with the live correction');
  assert.equal(history.find(e => e.type === 'turn.start').text, text, 'the original record remains intact');
  assert.equal(readFileSync(path, 'utf8'), source, 'the provider transcript is untouched');
  await sessions.prepareHistory(session.id);
  assert.equal(sessions.history(session.id).last, correction.seq, 'reopening does not append duplicate corrections');
  const reopened = new Sessions(new Runtime(), { makeDriver: () => { throw Error('must not launch'); } });
  await reopened.prepareHistory(session.id);
  assert.equal(reopened.history(session.id).events.find(e => e.type === 'turn.images').attachments[0].data, data);
  assert.equal(reopened.history(session.id).last, correction.seq);
});

test('an active external Codex thread is monitored, then managed after its owner closes', async (t) => {
  // Stand in for Codex's writer: it holds the rollout open and removes the
  // lock during a graceful SIGTERM, exactly what takeover waits for.
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openSync, rmSync } from 'node:fs';
    openSync(${JSON.stringify(transcript)}, 'a');
    process.on('SIGTERM', () => {
      rmSync(${JSON.stringify(lock)}, { force: true });
      process.exit(0);
    });
    console.log('ready');
    setInterval(() => {}, 1000);
  `], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => { try { writer.kill('SIGKILL'); } catch {} });
  await once(writer.stdout, 'data');
  const held = await holdLock(lock);
  t.after(() => held.release());

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const profiles = [{ id: 'codex', engine: 'codex', env: { CODEX_HOME: codexHome } }];
  const found = (await inventory(profiles)).find((x) => x.id === threadId);
  assert.equal(found.active, true);
  assert.equal(found.cwd, projectDir);
  assert.equal(found.transcript, transcript);

  let driver;
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), {
    makeDriver: (_engine, opts) => (driver = new FakeDriver(opts)),
  });
  const monitored = await sessions.resumeExternal({
    engine: 'codex', account: 'codex', id: threadId, cwd: projectDir, title: 'Maser work',
  });
  assert.equal(monitored.external, true);
  assert.equal(monitored.driver, 'codex');
  assert.equal((await sessions.list()).find((s) => s.id === monitored.id).externalActive, true);
  const monitoredHistory = sessions.history(monitored.id).events;
  assert.ok(monitoredHistory.some((e) => e.type === 'item.delta' && e.text === 'still working'));
  assert.ok(monitoredHistory.some((e) => e.type === 'item.start' && e.kind === 'tool' && e.name === 'exec'));
  await sessions.input(monitored.id, '/status');
  assert.equal(sessions.get(monitored.id).external, true, 'read-only commands do not acquire the writer');
  assert.equal(existsSync(lock), true, 'the external CLI keeps running while status is inspected');
  assert.equal(driver.sent, '/status');
  await assert.rejects(sessions.input(monitored.id, 'do not interrupt'), /still owns|started outside Helm/);
  assert.doesNotThrow(() => process.kill(writer.pid, 0));
  appendFileSync(transcript, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n');
  await assert.rejects(sessions.input(monitored.id, 'leave idle owner alone'), /still owns|started outside Helm/);
  assert.doesNotThrow(() => process.kill(writer.pid, 0));
  const exited = once(writer, 'exit');
  writer.kill('SIGTERM');
  await exited;
  await sessions.input(monitored.id, 'take it from here');
  assert.equal(sessions.get(monitored.id).external, false);
  assert.equal(sessions.get(monitored.id).driver, 'codex');
  assert.equal(driver.engineSessionId, threadId);
  assert.equal(driver.monitorOnly, false);
  assert.equal(driver.started, undefined, 'the lazy driver sends without an eager duplicate start');
  assert.equal(driver.sent, 'take it from here');
  const history = sessions.history(monitored.id).events;
  assert.ok(history.some((e) => e.type === 'item.delta' && e.text === 'still working'),
    'the monitored transcript remains visible after the view becomes driven');
  assert.ok(history.some((e) => e.type === 'item.start' && e.kind === 'tool' && e.name === 'exec'),
    'Codex tool calls from the external rollout remain visible too');
});

test('Claude registry identifies append-per-write terminals and rejects stale or ambiguous owners', async (t) => {
  const id = '11111111-2222-4333-8444-555555555556';
  const path = join(claudeProject, `${id}.jsonl`);
  const registry = join(claudeHome, 'sessions');
  mkdirSync(registry, { recursive: true });
  writeFileSync(path, [
    { type: 'user', uuid: 'reg-user', cwd: root, message: { content: 'registry test' } },
    { type: 'assistant', uuid: 'reg-answer', message: { content: [{ type: 'text', text: 'finished' }], stop_reason: 'end_turn' } },
  ].map(x => JSON.stringify(x)).join('\n') + '\n');
  const launch = async (sessionId = id) => {
    const child = spawn(process.execPath, ['-e', 'console.log("ready"); setInterval(() => {}, 1000)'],
      { argv0: 'claude', cwd: root, stdio: ['ignore', 'pipe', 'inherit'] });
    t.after(() => { try { child.kill('SIGKILL'); } catch {} });
    await once(child.stdout, 'data');
    const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
    const procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const record = { pid: child.pid, sessionId, cwd: root, kind: 'interactive', procStart, status: 'busy' };
    const file = join(registry, `${child.pid}.json`);
    const save = () => writeFileSync(file, JSON.stringify(record));
    save();
    t.after(() => rmSync(file, { force: true }));
    return { child, record, file, save };
  };
  const owner = await launch();
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const profiles = [{ id: 'claude', engine: 'claude', env: { CLAUDE_CONFIG_DIR: claudeHome } }];
  const find = async () => (await inventory(profiles)).find(x => x.id === id);
  assert.equal((await find()).active, true, 'no transcript descriptor is held');
  assert.equal((await find()).status, 'working', 'registry beats old completed transcript');
  let driver;
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), { makeDriver: (_engine, opts) => (driver = new FakeDriver(opts)) });
  const opened = await sessions.resumeExternal({ engine: 'claude', account: 'claude', id });
  await assert.rejects(sessions.input(opened.id, 'wait for completion'), /still owns|started outside Helm/);
  assert.equal(driver, undefined);
  assert.doesNotThrow(() => process.kill(owner.child.pid, 0));
  owner.record.status = 'idle'; owner.save();
  const idle = (await sessions.list()).find(s => s.id === opened.id);
  assert.equal(idle.status, 'idle');
  assert.equal(idle.externalActive, true, 'open idle terminal stays live');

  owner.record.procStart = '0'; owner.save();
  assert.equal((await find()).active, false, 'reused PID cannot claim a thread');
  const stat = readFileSync(`/proc/${owner.child.pid}/stat`, 'utf8');
  owner.record.procStart = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]; owner.save();
  const duplicate = await launch();
  duplicate.record.status = 'idle'; duplicate.save();
  await assert.rejects(sessions.input(opened.id, 'ambiguous owner'), /still owns|started outside Helm/);
  assert.doesNotThrow(() => process.kill(owner.child.pid, 0));
  assert.doesNotThrow(() => process.kill(duplicate.child.pid, 0));
  const secondExit = once(duplicate.child, 'exit'); duplicate.child.kill(); await secondExit;
  await assert.rejects(sessions.connect(opened.id), /still owns|started outside Helm/);
  const exited = once(owner.child, 'exit');
  owner.child.kill();
  await exited;
  await sessions.connect(opened.id);
  await sessions.input(opened.id, 'continue on phone');
  assert.equal(driver.engineSessionId, id);
  assert.equal(driver.sent, 'continue on phone');
  assert.equal(sessions.get(opened.id).external, false);
  assert.equal((await find()).active, false, 'stale records left by exited processes are ignored');
});

test('Codex rollout state restores status fields before another model turn', async () => {
  const { codexSessionState } = await import('../packages/connect/src/transcript.js');
  const state = await codexSessionState(transcript);
  assert.equal(state.settings.model, 'gpt-5.6-sol');
  assert.equal(state.settings.effort, 'high');
  assert.equal(state.usage.last.totalTokens, 750);
  assert.equal(state.usage.modelContextWindow, 10000);
  assert.equal(state.cliVersion, '0.154.0');
});

test('an active external Claude thread is monitored and status does not take ownership', async () => {
  // Named like the real CLI: inventory only looks at the open files of
  // processes that look like one.
  const writer = spawn(process.execPath, ['--input-type=module', '-e', `
    import { openSync } from 'node:fs';
    openSync(${JSON.stringify(claudeTranscript)}, 'a');
    process.on('SIGTERM', () => process.exit(0));
    console.log('ready');
    setInterval(() => {}, 1000);
  `], { argv0: 'claude', stdio: ['ignore', 'pipe', 'inherit'] });
  await once(writer.stdout, 'data');
  try {
    const { inventory } = await import('../packages/connect/src/inventory.js');
    const profiles = [{ id: 'claude', engine: 'claude', env: { CLAUDE_CONFIG_DIR: claudeHome } }];
    const found = (await inventory(profiles)).find((x) => x.id === claudeId);
    assert.equal(found.active, true);
    assert.equal(found.transcript, claudeTranscript);

    let driver;
    const { Sessions } = await import('../packages/connect/src/sessions.js');
    const sessions = new Sessions(new Runtime(), {
      makeDriver: (_engine, opts) => (driver = new FakeDriver(opts)),
    });
    const monitored = await sessions.resumeExternal({
      engine: 'claude', account: 'claude', id: claudeId, cwd: projectDir, title: 'Claude work',
    });
    assert.equal(monitored.external, true);
    await sessions.input(monitored.id, '/status');
    assert.equal(sessions.get(monitored.id).external, true);
    assert.equal(driver, undefined, 'status is read locally and does not start a competing CLI');
    assert.doesNotThrow(() => process.kill(writer.pid, 0));
    const status = sessions.history(monitored.id).events.filter((e) => e.type === 'item.delta').at(-1)?.text;
    assert.match(status, /\*\*Model:\*\* claude-test/);
    assert.match(status, /\*\*Input:\*\* 10/);

    await assert.rejects(sessions.input(monitored.id, 'continue here'), /still owns|started outside Helm/);
    const exited = once(writer, 'exit');
    writer.kill();
    await exited;
    await sessions.input(monitored.id, 'continue here');
    assert.equal(sessions.get(monitored.id).external, false);
    assert.equal(driver.sent, 'continue here');
  } finally {
    try { process.kill(writer.pid, 'SIGKILL'); } catch { /* already exited */ }
  }
});

test('an inactive Devin history opens without starting a provider process', async () => {
  let started = false;
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const profiles = [{ id: 'devin', engine: 'devin', env: { XDG_DATA_HOME: devinData } }];
  const found = (await inventory(profiles)).find((x) => x.id === devinId);
  assert.equal(found.active, false);
  assert.equal(found.transcript, devinDb);

  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), {
    makeDriver: () => {
      started = true;
      return new FakeDriver({ engineSessionId: devinId });
    },
  });
  const opened = await sessions.resumeExternal({
    engine: 'devin', account: found.account, id: devinId, cwd: projectDir, title: found.title,
  });
  assert.equal(opened.external, true);
  assert.equal(opened.driver, 'devin');
  assert.equal(started, false, 'opening history must not start Devin');
  assert.ok(sessions.history(opened.id).events.some(e => e.type === 'turn.start' && e.text === 'old prompt'));
  assert.ok(sessions.history(opened.id).events.some(e => e.type === 'item.delta' && e.text === 'old answer'));
});


test('detected sessions enter working and done without opening or stopping the external CLI', async (t) => {
  const id = '01a0cafe-0000-7000-8000-000000000002';
  const path = join(sessionsDir, `rollout-test-${id}.jsonl`);
  const writerLock = join(locksDir, `${id}.lock`);
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/home/owner/external-work' } }) + '\n'
    + JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  writeFileSync(writerLock, '');
  const held = await holdLock(writerLock);
  t.after(() => held.release());
  writeFileSync(join(codexHome, 'session_index.jsonl'), JSON.stringify({ id, thread_name: 'Fix external status' }) + '\n');
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), { makeDriver: () => { throw Error('must not launch'); } });
  const foundId = `found:codex:${id}`;
  const get = async () => (await sessions.list({ includeDetected: true })).find((s) => s.id === foundId);
  assert.equal((await get()).status, 'working');
  assert.equal((await get()).title, 'Fix external status', 'native id resolves the generated title');
  assert.equal((await get()).alive, true);
  appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete' } }) + '\n');
  const done = await get();
  assert.equal(done.status, 'idle');
  assert.equal(done.turns, 1);
  assert.equal(done.alive, true, 'an idle CLI can remain open after completing its turn');
  assert.equal(existsSync(writerLock), true);
  appendFileSync(path, JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  assert.equal((await get()).status, 'working');
  const opened = await sessions.resumeExternal({ engine: 'codex', account: 'codex', id });
  const listed = await sessions.list({ includeDetected: true });
  assert.equal(listed.filter((s) => s.engineSessionId === id).length, 1, 'opening never duplicates the detected row');
  assert.equal(listed.find((s) => s.id === opened.id).status, 'working');
  assert.notEqual(opened.titleBy, 'user', 'opening history does not freeze its generated title');
  rmSync(writerLock);
  assert.equal((await sessions.list()).find((s) => s.id === opened.id).status, 'done', 'a vanished writer cannot remain working');
  await sessions.archive(foundId, true);
});

test('a lock file that no program holds is not a running Codex chat', { skip: process.platform !== 'linux' }, async () => {
  // A killed Codex leaves thread-writer-locks/<id>.lock behind, unlocked.
  // Owner report 2026-11-08: such a chat stayed in Running for hours.
  const id = '01a0cafe-0000-7000-8000-000000000003';
  const path = join(sessionsDir, `rollout-test-${id}.jsonl`);
  writeFileSync(path, JSON.stringify({ type: 'session_meta', payload: { id, cwd: '/home/owner/dead-work' } }) + '\n'
    + JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }) + '\n');
  writeFileSync(join(locksDir, `${id}.lock`), '');
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const found = (await inventory([{ id: 'codex', engine: 'codex', env: { CODEX_HOME: codexHome } }])).find((x) => x.id === id);
  assert.equal(found.active, false);
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions(new Runtime(), { makeDriver: () => { throw Error('must not launch'); } });
  const row = (await sessions.list({ includeDetected: true })).find((s) => s.id === `found:codex:${id}`);
  assert.notEqual(row?.status, 'working');
  assert.notEqual(row?.alive, true);
});
