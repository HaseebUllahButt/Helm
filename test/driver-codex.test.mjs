import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { writeFileSync, readFileSync, chmodSync, rmSync, mkdtempSync, mkdirSync, watch } from 'node:fs';
import { tmpdir } from 'node:os';
import { fakeCli, collect } from './helpers.mjs';

// Hosted servers save what they hold under HELM_DIR: never the owner's.
const helmDir = mkdtempSync(join(tmpdir(), 'helm-driver-codex-'));
process.env.HELM_DIR = helmDir;
test.after(() => rmSync(helmDir, { recursive: true, force: true }));
const { CodexDriver, CodexServer, formatRateLimits } = await import('../packages/connect/src/drivers/codex.js');
const { eventSubagents } = await import('../packages/connect/src/cli-subagents.js');

// One app-server is shared per account home; every test gets its own so the
// fake replays the right recording.
const make = (name, opts = {}) => {
  const fake = fakeCli('codex', name);
  const driver = new CodexDriver({
    cmd: fake.cmd, env: { CODEX_HOME: join(fake.dir, 'home') }, args: [],
    cwd: fake.dir, mode: 'ask', effort: 'low', ...opts,
  });
  return { fake, driver, log: collect(driver) };
};

test('a fresh Codex helper sends its task without parent context and reports cached input separately', async () => {
  const { fake, driver, log } = make('plain', { instructions: 'You are a helper.' });
  try {
    await driver.send('Inspect the task.');
    const done = await log.until(e => e.type === 'turn.done');
    const requests = fake.stdinLines();
    const start = requests.find(m => m.method === 'thread/start');
    const turn = requests.find(m => m.method === 'turn/start');
    assert.equal(start.params.developerInstructions, 'You are a helper.');
    assert.equal(start.params.threadId, undefined);
    assert.deepEqual(turn.params.input, [{ type: 'text', text: 'Inspect the task.', text_elements: [] }]);
    // These are recorded usage values, not an estimate of savings from the fake.
    assert.equal(done.usage.input, 20386);
    assert.equal(done.usage.cacheRead, 9984);
    assert.equal(done.usage.inputIncludesCache, true);
  } finally { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('the Codex fork protocol sends a parent reference and preserves reported cache usage', async () => {
  const { fake, driver, log } = make('plain');
  const server = new CodexServer(fake.cmd, driver.env, () => {});
  server.attach(driver);
  driver.onNotification = driver.onNotification.bind(driver);
  try {
    await server.ensure();
    const fork = await server.call('thread/fork', { threadId: 'parent-thread', ephemeral: false,
      excludeTurns: true, cwd: fake.dir, model: 'helper-model' });
    driver.threadId = fork.result.thread.id;
    server.attach(driver);
    const task = 'Inspect the task.';
    await server.call('turn/start', { threadId: driver.threadId, input: [{ type: 'text', text: task, text_elements: [] }] });
    const done = await log.until(e => e.type === 'turn.done');
    assert.deepEqual(fake.stdinLines().filter(m => ['thread/start', 'thread/fork'].includes(m.method)).map(m => m.method), ['thread/fork']);
    assert.equal(fake.stdinLines().find(m => m.method === 'thread/fork').params.threadId, 'parent-thread');
    assert.equal(fake.stdinLines().find(m => m.method === 'turn/start').params.input[0].text, task);
    // Recorded values check usage transport. Only real calls can measure savings.
    assert.equal(done.usage.input, 20386);
    assert.equal(done.usage.cacheRead, 9984);
    assert.equal(done.usage.inputIncludesCache, true);
  } finally { server.detach(driver); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('Codex v2 activity keeps one card per child and nests each reply under the correct card', async () => {
  const { fake, driver, log } = make('subagent-v2');
  try {
    await driver.send('Use two helpers.');
    await log.until(e => e.type === 'turn.done');
    const cards = log.of('item.start').filter(e => e.kind === 'subagent');
    assert.deepEqual(cards.map(e => [e.id, e.agent.id]), [['start-a', 'child-a'], ['start-b', 'child-b']]);
    assert.deepEqual(log.of('item.start').filter(e => e.kind === 'text').map(e => [e.id, e.parentId]), [['reply-a', 'start-a'], ['reply-b', 'start-b']]);
    assert.ok(log.of('subagent.status').some(e => e.id === 'start-a' && e.status === 'working'));
    assert.ok(log.of('subagent.status').some(e => e.id === 'start-b' && e.status === 'working'));
    for (const card of cards) {
      assert.equal(log.of('subagent.status').findLast(e => e.id === card.id).status, 'idle');
      assert.equal(log.of('item.done').filter(e => e.id === card.id).length, 1);
    }
    assert.deepEqual(eventSubagents(log.events, { engine: 'codex' }).map(c => [c.threadId, c.status]), [['child-a', 'done'], ['child-b', 'done']]);
  } finally { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('Codex v2 interruption settles only its child and later activity keeps the same card', () => {
  const driver = new CodexDriver({ cmd: 'unused', env: {}, cwd: '/tmp' });
  driver.threadId = 'parent';
  const log = collect(driver);
  const item = { type: 'subAgentActivity', id: 'started', agentThreadId: 'child', agentPath: 'root/check', kind: 'started' };
  const emit = (kind, id) => driver.onNotification('item/completed', { threadId: 'parent', item: { ...item, kind, id } });
  emit('started', 'started');
  emit('interrupted', 'stopped');
  assert.equal(log.of('item.done').at(-1).status, 'interrupted');
  emit('interacted', 'follow-up');
  emit('completed', 'finished');
  assert.equal(log.of('item.start').length, 1);
  assert.equal(log.of('subagent.status').at(-1).status, 'idle');
  assert.equal(log.of('item.done').at(-1).status, 'ok');
  assert.equal(log.of('turn.done').length, 0, 'a child activity must not end the parent turn');
});

test('Codex ignores self activity and late completions for unknown helpers', () => {
  const driver = new CodexDriver({ cmd: 'unused', env: {}, cwd: '/tmp' });
  driver.threadId = 'parent';
  const log = collect(driver);
  for (const [agentThreadId, kind] of [['parent', 'started'], ['old-child', 'completed']]) {
    driver.onNotification('item/started', { threadId: 'parent', turnId: 'old', item: {
      type: 'subAgentActivity', id: 'ignored', agentThreadId, kind,
    } });
  }
  assert.equal(log.of('turn.start').length, 0);
  assert.equal(log.of('subagent.status').length, 0);
  assert.equal(log.of('item.start').filter(e => e.kind === 'subagent').length, 0);
});

test('Codex rejects a failed process start and permits a later retry', { timeout: 5000 }, async () => {
  const { fake, driver, log } = make('plain');
  const script = readFileSync(fake.cmd, 'utf8');
  rmSync(fake.cmd);
  try {
    await assert.rejects(driver.start(), /ENOENT/);
    assert.equal(driver.status, 'exited');
    writeFileSync(fake.cmd, script, { mode: 0o755 });
    await driver.send('hello');
    await log.until(e => e.type === 'turn.done');
    assert.equal(driver.status, 'idle');
  } finally { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('Codex opens one thread when startup and the first send overlap', { timeout: 5000 }, async () => {
  const { fake, driver, log } = make('plain');
  try {
    await Promise.all([driver.start(), driver.start(), driver.send('hello')]);
    await log.until(e => e.type === 'turn.done');
    assert.equal(fake.stdinLines().filter(m => m.method === 'thread/start').length, 1);
    assert.equal(fake.stdinLines().filter(m => m.method === 'turn/start').length, 1);
  } finally { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('a pending Codex thread keeps the shared server alive when another detaches', async () => {
  let ended = 0;
  const pipe = { onData() {}, onExit() {}, end() { ended++; }, kill() {} };
  const server = new CodexServer('unused', {}, () => {}, { hasProc: () => true, procPipe: () => pipe });
  const first = { threadId: null }, second = { threadId: null };
  server.attach(first); server.attach(second);
  await server.ensure();
  server.detach(second);
  assert.equal(ended, 0, 'the first thread is still initializing');
  server.detach(first);
  assert.equal(ended, 1);
});

test('a Codex chat fails rather than run under the daemon when the process host cannot hold it', async () => {
  for (const host of [
    { hasProc: () => false, openProc: async () => { throw new Error('host down'); }, procPipe: () => null },
    { hasProc: () => false, openProc: async () => ({}), procPipe: () => null },
  ]) {
    const { fake, driver } = make('plain', { procHost: host });
    try {
      await assert.rejects(driver.start());
      assert.deepEqual(fake.stdinLines(), [], 'no app-server may start under the daemon');
    } finally { rmSync(fake.dir, { recursive: true, force: true }); }
  }
});

test('Codex startup does not wait for the advisory version command', { timeout: 5000 }, async () => {
  const { fake, driver } = make('plain');
  const script = readFileSync(fake.cmd, 'utf8');
  // The diagnostic is held until startup has completed. The former await
  // would deadlock here; no wall-clock speed assertion is needed.
  writeFileSync(fake.cmd, script.replace('#!/bin/sh\n', '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  while [ ! -f "$CODEX_HOME/release-version" ]; do sleep 0.05; done\n  echo "codex-cli 0.154.0"\n  exit\nfi\n'));
  try { await driver.start(); assert.ok(driver.engineSessionId); }
  finally {
    writeFileSync(join(fake.dir, 'home', 'release-version'), '');
    // Let the held child leave before removing its release marker.
    const { cliVersion } = await import('../packages/connect/src/drivers/index.js');
    await cliVersion(fake.cmd, driver.env);
    await driver.kill(); rmSync(fake.dir, { recursive: true, force: true });
  }
});

test('Codex forwards native thread names without adopting another thread title', () => {
  const driver = new CodexDriver({ cmd: 'codex', env: {}, cwd: '/x', mode: 'ask' });
  driver.threadId = 'title-thread';
  const log = collect(driver);
  driver.onNotification('thread/name/updated', { threadId: 'other-thread', threadName: 'Other work' });
  driver.onNotification('thread/name/updated', { threadId: 'title-thread', threadName: null });
  driver.onNotification('thread/name/updated', { threadId: 'title-thread', threadName: '  Repair login  ' });
  assert.deepEqual(log.of('title'), [{ type: 'title', title: 'Repair login' }]);
});

test('Codex reports how full the context is from the latest call, not the running total', () => {
  const driver = new CodexDriver({ cmd: 'codex', env: {}, cwd: '/x', mode: 'ask' });
  driver.threadId = 'ctx-thread';
  const log = collect(driver);
  const usage = (last, total) => ({ threadId: 'ctx-thread', turnId: 't', tokenUsage: { total, last, modelContextWindow: 258_400 } });
  driver.onNotification('thread/tokenUsage/updated', usage({ totalTokens: 30_000 }, { totalTokens: 30_000 }));
  driver.onNotification('thread/tokenUsage/updated', usage({ inputTokens: 59_000, outputTokens: 1_000 }, { totalTokens: 90_000 }));
  // A helper thread's count is not this conversation's; a count with no size says nothing.
  driver.onNotification('thread/tokenUsage/updated', { ...usage({ totalTokens: 5 }, {}), threadId: 'helper' });
  driver.onNotification('thread/tokenUsage/updated', { threadId: 'ctx-thread', tokenUsage: { last: { totalTokens: 7 } } });
  assert.deepEqual(log.of('context'), [
    { type: 'context', used: 30_000, window: 258_000 },
    { type: 'context', used: 60_000, window: 258_000 },
  ]);
  // After a compaction the latest call is empty: the ring says compacted.
  driver.onNotification('thread/tokenUsage/updated', usage({ totalTokens: 0, inputTokens: 0, outputTokens: 0 }, { totalTokens: 90_000 }));
  assert.deepEqual(log.of('context').at(-1), { type: 'context', used: 0, window: 258_000, compacted: true });
});

function adoptedCodex(t, { thread, afterRead, error, unsupportedTurns = false, reply: override } = {}) {
  const fake = fakeCli('codex', 'plain');
  let receive, exited;
  const writes = [];
  const emit = (message) => receive(`${JSON.stringify(message)}\n`);
  const pipe = {
    onData: (callback) => { receive = callback; },
    onExit: (callback) => { exited = callback; },
    write(data) {
      const request = JSON.parse(data); writes.push(request);
      const reply = request.method === 'thread/read'
        ? unsupportedTurns && request.params.includeTurns
          ? { error: { message: 'list_turns is not supported yet' } }
          : error ? { error } : { result: { thread } }
        : override?.(request) ?? { result: {} };
      emit({ id: request.id, ...reply });
      if (request.method === 'thread/read') afterRead?.(emit);
    },
    end: () => exited?.({ code: 0 }),
    kill: () => exited?.({ code: 0 }),
  };
  const host = { hasProc: () => true, procPipe: () => pipe,
    openProc: () => assert.fail('must not start a competing account server') };
  const driver = new CodexDriver({ cmd: fake.cmd, env: { CODEX_HOME: join(fake.dir, 'home') },
    cwd: fake.dir, mode: 'ask', engineSessionId: 'recovered-thread',
    procHost: host, openTurn: () => 'stale-log-turn' });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  return { driver, log: collect(driver), writes, host };
}

test('releasing one idle Codex chat unloads only that chat while its sibling works', async t => {
  const { driver, writes, host } = adoptedCodex(t, {
    thread: { status: { type: 'idle' }, turns: [] },
    reply: request => request.method === 'turn/start' ? { result: { turn: { id: 'sibling-turn' } } } : undefined,
  });
  const sibling = new CodexDriver({ cmd: driver.cmd, env: driver.env, cwd: driver.cwd,
    procHost: host, engineSessionId: 'sibling' });
  t.after(() => sibling.kill());
  await driver.start();
  await sibling.send('Keep working');
  await driver.kill();
  assert.equal(sibling.status, 'working');
  assert.deepEqual(writes.filter(r => r.method === 'thread/unsubscribe').map(r => r.params.threadId), ['recovered-thread']);
  assert.equal(writes.some(r => r.method === 'turn/interrupt'), false);
  await sibling.steer('Continue');
  assert.equal(writes.at(-1).params.threadId, 'sibling');
});

test('idle Codex release checks background commands and keeps unknown state running', async t => {
  let work = { result: { data: [{ processId: 'background' }], nextCursor: null } };
  const { driver, writes } = adoptedCodex(t, {
    thread: { status: { type: 'idle' }, turns: [] },
    reply: request => request.method === 'thread/backgroundTerminals/list' ? work : undefined,
  });
  await driver.start();
  const activity = [];
  driver.on('background', active => activity.push(active));
  const checking = driver.refreshBackground();
  driver.onNotification('thread/status/changed', { threadId: 'recovered-thread', status: { type: 'idle' } });
  await checking;
  assert.deepEqual(activity, [true], 'a second idle notice must not discard the command list');
  assert.equal(await driver.canRelease(), false);
  work = { error: { code: -32601, message: 'Method not found' } };
  await driver.refreshBackground();
  assert.deepEqual(activity, [true], 'an unknown answer cannot settle a command');
  assert.equal(await driver.canRelease(), false);
  work = { result: { data: [], nextCursor: null } };
  await driver.refreshBackground();
  assert.deepEqual(activity, [true, false]);
  assert.equal(await driver.canRelease(), true);
  assert.equal(writes.some(r => r.method === 'thread/unsubscribe'), false);
});

for (const [name, status, turns, expected] of [
  ['completed', { type: 'idle' }, [{ id: 'stale-log-turn', status: 'completed' }], 'idle'],
  ['unloaded with an unfinished rollout', { type: 'notLoaded' }, [{ id: 'stale-log-turn', status: 'inProgress' }], 'idle'],
  ['running', { type: 'active', activeFlags: [] }, [{ id: 'actual-live-turn', status: 'inProgress' }], 'working'],
  ['awaiting approval', { type: 'active', activeFlags: ['waitingOnApproval'] }, [{ id: 'actual-live-turn', status: 'inProgress' }], 'blocked'],
]) test(`adopted Codex reads a ${name} thread rather than trusting saved work`, async (t) => {
  const { driver, writes } = adoptedCodex(t, { thread: { status, turns } });
  driver.status = 'working';
  await driver.start();
  assert.equal(driver.status, expected);
  assert.deepEqual(writes, [{ jsonrpc: '2.0', id: 1, method: 'thread/read',
    params: { threadId: 'recovered-thread', includeTurns: true } }]);
  if (expected === 'working') {
    await driver.steer('Check this too');
    assert.equal(writes.at(-1).params.expectedTurnId, 'actual-live-turn');
  } else if (expected === 'idle') {
    await assert.rejects(driver.steer('Do not revive stale work'), /no active turn/);
  }
});

test('Codex preserves a saved steering identity and reports unmatched message identities', async t => {
  const { driver, log, writes } = adoptedCodex(t, {
    thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'actual-live-turn', status: 'inProgress' }] },
  });
  await driver.start();
  await driver.steer('Check this', [], { inputId: 'ticket', clientId: 'saved-provider-id' });
  assert.equal(writes.findLast(w => w.method === 'turn/steer').params.clientUserMessageId, 'saved-provider-id');
  driver.onNotification('item/started', { threadId: 'recovered-thread', turnId: 'actual-live-turn',
    item: { type: 'userMessage', id: 'other', clientUserMessageId: 'unmatched-provider-id', content: [{ type: 'text', text: 'Earlier' }] } });
  assert.ok(log.of('input.observed').some(e => e.clientId === 'unmatched-provider-id'));
});

test('adopted Codex loads an unloaded thread when a message finds it missing', async (t) => {
  let loaded = false;
  const { driver, log, writes } = adoptedCodex(t, {
    thread: { status: { type: 'notLoaded' }, turns: [] },
    reply: (request) => {
      if (request.method === 'thread/resume') { loaded = true; return { result: { thread: { id: 'recovered-thread' } } }; }
      if (request.method === 'turn/start') return loaded ? { result: { turn: { id: 'new-turn' } } }
        : { error: { code: -32600, message: 'thread not found: recovered-thread' } };
    },
  });
  await driver.start();
  await driver.send('Status?');
  assert.deepEqual(writes.map((request) => request.method), ['thread/read', 'turn/start', 'thread/resume', 'turn/start']);
  assert.equal(writes[2].params.threadId, 'recovered-thread');
  assert.equal(log.of('error').length, 0);
  assert.equal(driver.status, 'working');
});

test('reattaching Codex does not replay old helper failures and checks a surviving child live', async t => {
  const thread = { status: { type: 'idle' }, turns: [{ id: 'stale-log-turn', status: 'completed', items: [
    { type: 'collabAgentToolCall', id: 'old-failure', tool: 'spawn_agent', agentsStates: { 'old-child': { status: 'errored' } } },
    { type: 'collabAgentToolCall', id: 'active-card', tool: 'spawn_agent', agentsStates: { 'active-child': { status: 'running' } } },
  ] }] };
  const { driver, log, writes } = adoptedCodex(t, { thread });
  await driver.start();
  assert.equal(log.of('subagent.status').some(e => e.status === 'error'), false);
  assert.ok(writes.some(request => request.method === 'thread/read' && request.params.threadId === 'active-child'));
  assert.deepEqual(log.of('subagent.status').map(e => [e.id,e.status]), [['active-card','working'],['active-card','idle']]);
});

test('reattaching Codex v2 restores a live child alias without reviving finished children', async t => {
  const activity = (id, child, kind) => ({ type: 'subAgentActivity', id, agentThreadId: child, agentPath: `root/${child}`, kind });
  const thread = { status: { type: 'idle' }, turns: [{ id: 'stale-log-turn', status: 'completed', items: [
    activity('old-card', 'old-child', 'started'), activity('old-end', 'old-child', 'completed'),
    activity('live-card', 'live-child', 'started'),
  ] }] };
  const { driver, log, writes } = adoptedCodex(t, { thread });
  await driver.start();
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [['live-card', 'working'], ['live-card', 'idle']]);
  assert.ok(writes.some(r => r.method === 'thread/read' && r.params.threadId === 'live-child'));
  assert.equal(writes.some(r => r.params.threadId === 'old-child'), false);
  driver.onNotification('item/started', { threadId: 'live-child', turnId: 'child-turn', item: { type: 'agentMessage', id: 'reply' } });
  assert.equal(log.of('item.start').at(-1).parentId, 'live-card');
});

test('reattaching Codex clears a stale self-helper while retaining genuine helpers', async t => {
  const { driver, log, writes } = adoptedCodex(t, { thread: { status: { type: 'idle' }, turns: [{
    id: 'stale-log-turn', status: 'completed', items: [
      { type: 'subAgentActivity', id: 'self-card', agentThreadId: 'recovered-thread', kind: 'started' },
      { type: 'subAgentActivity', id: 'child-card', agentThreadId: 'child', kind: 'started' },
    ],
  }] } });
  driver.resumeEvents = () => [
    { type: 'subagent.status', id: 'self-card', status: 'working' },
    { type: 'item.update', id: 'self-card', agent: { id: 'recovered-thread', status: 'running' } },
  ];
  await driver.start();
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [
    ['self-card', 'idle'], ['child-card', 'working'], ['child-card', 'idle'],
  ]);
  assert.equal(writes.filter(r => r.method === 'thread/read' && r.params.threadId === 'recovered-thread').length, 1);
  assert.ok(writes.some(r => r.method === 'thread/read' && r.params.threadId === 'child'));
});

test('older ephemeral Codex threads fall back to a live status read without replaying work', async (t) => {
  const { driver, writes } = adoptedCodex(t, {
    unsupportedTurns: true, thread: { status: { type: 'idle' } },
  });
  driver.status = 'working';
  await driver.start();
  assert.equal(driver.status, 'idle');
  assert.deepEqual(writes.map((request) => [request.method, request.params.includeTurns]),
    [['thread/read', true], ['thread/read', false]]);
  await assert.rejects(driver.steer('No stale turn'), /no active turn/);
});

test('a completion received during a recovery read wins over its older active snapshot', async (t) => {
  const { driver } = adoptedCodex(t, {
    thread: { status: { type: 'active' }, turns: [{ id: 'finished-now', status: 'inProgress' }] },
    afterRead: (emit) => emit({ method: 'turn/completed', params: {
      threadId: 'recovered-thread', turn: { id: 'finished-now', status: 'completed' },
    } }),
  });
  driver.status = 'working';
  await driver.start();
  assert.equal(driver.status, 'idle');
  await assert.rejects(driver.steer('Do not revive the completed turn'), /no active turn/);
});

test('a turn starting during a recovery read wins over its older idle snapshot', async (t) => {
  const { driver, writes } = adoptedCodex(t, {
    thread: { status: { type: 'idle' }, turns: [] },
    afterRead: (emit) => emit({ method: 'turn/started', params: {
      threadId: 'recovered-thread', turn: { id: 'new-live-turn' },
    } }),
  });
  await driver.start();
  assert.equal(driver.status, 'working');
  await driver.steer('Use the actual turn');
  assert.equal(writes.at(-1).params.expectedTurnId, 'new-live-turn');
});

test('a managed Codex thread accepts live idle notifications without waiting for a turn completion', async (t) => {
  const { driver } = adoptedCodex(t, {
    thread: { status: { type: 'active' }, turns: [{ id: 'live-turn', status: 'inProgress' }] },
  });
  await driver.start();
  driver.onNotification('thread/status/changed', { threadId: 'other-thread', status: { type: 'idle' } });
  assert.equal(driver.status, 'working');
  driver.onNotification('thread/status/changed', { threadId: 'recovered-thread', status: { type: 'idle' } });
  assert.equal(driver.status, 'idle');
  await assert.rejects(driver.steer('The turn ended'), /no active turn/);
});

test('a failed live thread read cannot claim that saved work is still running', async (t) => {
  const { driver, writes } = adoptedCodex(t, { error: { message: 'thread unavailable' } });
  await assert.rejects(driver.start(), /live thread read failed: thread unavailable/);
  assert.equal(driver.status, 'idle');
  assert.equal(writes.length, 1, 'a failed read never resumes or replays the old task');
});

/** An adopted Codex whose replies, and what it says around them, a test scripts. */
function scriptedCodex(t, { openTurn = null, transcript, reply }) {
  const fake = fakeCli('codex', 'plain');
  let receive;
  const writes = [];
  const emit = (message) => receive(`${JSON.stringify(message)}\n`);
  const notify = (method, params) => emit({ method, params: { threadId: 'scripted-thread', ...params } });
  const pipe = {
    onData: (callback) => { receive = callback; },
    onExit: () => {},
    write(data) {
      const request = JSON.parse(data); writes.push(request);
      // false: a frozen server that never answers.
      const answer = reply(request, notify);
      if (answer !== false) emit({ id: request.id, ...(answer ?? { result: {} }) });
    },
    end() {}, kill() {},
  };
  const host = { hasProc: () => true, procPipe: () => pipe, openProc: () => assert.fail('no second server') };
  const driver = new CodexDriver({ cmd: fake.cmd, env: { CODEX_HOME: join(fake.dir, 'scripted-home') },
    cwd: fake.dir, mode: 'ask', engineSessionId: 'scripted-thread', transcript,
    procHost: host, openTurn: () => openTurn });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  return { driver, log: collect(driver), writes, notify, emit };
}

test('answering one Codex approval keeps the next request blocked', async t => {
  const { driver, emit } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  for (const id of ['first', 'second']) emit({ id, method: 'item/commandExecution/requestApproval',
    params: { threadId: 'scripted-thread', turnId: 'turn', itemId: id, command: 'echo hi', cwd: '/tmp' } });
  assert.equal(driver.pending.size, 2);
  await driver.answer([...driver.pending.keys()][0], { option: 'allow' });
  assert.equal(driver.pending.size, 1);
  assert.equal(driver.status, 'blocked');
  await driver.answer([...driver.pending.keys()][0], { option: 'deny' });
  assert.equal(driver.status, 'working');
});

test('a connected tool and its form get the answer in the form that Codex reads', async t => {
  const { driver, emit, writes } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    if (!request.method) return false;
  } });
  await driver.start();
  const asked = (id, params) => {
    emit({ id, method: 'mcpServer/elicitation/request', params: { threadId: 'scripted-thread', turnId: 'turn', serverName: 'tickets', mode: 'form', ...params } });
    return driver.pending.get(String(id));
  };
  const answered = async (id, decision) => { await driver.answer(String(id), decision); return writes.at(-1).result; };
  const tool = { message: 'Allow the tool?', requestedSchema: { type: 'object', properties: {} },
    _meta: { codex_approval_kind: 'mcp_tool_call', persist: ['session', 'always'], tool_name: 'close_ticket', tool_params: { id: '42' } } };
  assert.equal(asked(1, tool).title, 'Use close_ticket from tickets');
  assert.deepEqual(await answered(1, { option: 'allow' }), { action: 'accept', content: {}, _meta: null });
  asked(2, tool);
  assert.deepEqual(await answered(2, { option: 'always' }), { action: 'accept', content: {}, _meta: { persist: 'session' } });
  asked(3, tool);
  assert.equal((await answered(3, { option: 'deny' })).action, 'decline');

  const form = asked(4, { message: 'New ticket', requestedSchema: { type: 'object', required: ['count', 'urgent'], properties: {
    count: { type: 'integer', title: 'Count' }, urgent: { type: 'boolean' },
    team: { type: 'string', oneOf: [{ const: 'w', title: 'Web' }] }, tags: { type: 'array', items: { type: 'string', enum: ['a', 'b'] } }, note: { type: 'string' },
  } } });
  const [count, urgent, team, tags, note] = form.questions.map(q => q.question);
  const answerLists = { [count]: ['two'], [urgent]: ['No'], [team]: ['Web'], [tags]: ['a', 'b'], [note]: ['Skip'] };
  await assert.rejects(driver.answer('4', { option: 'allow', answerLists }), /Type a number/);
  assert.ok(driver.pending.has('4'), 'the card stays open for a right answer');
  assert.deepEqual((await answered(4, { option: 'allow', answerLists: { ...answerLists, [count]: ['2'] } })).content,
    { count: 2, urgent: false, team: 'w', tags: ['a', 'b'] });
});

test('a Codex server that the last Helm never greeted is greeted by the next one', async t => {
  let ready = false;
  const { driver, log } = scriptedCodex(t, { reply(request, notify) {
    if (request.method === 'initialize') { ready = true; return; }
    if (!ready) return { error: { message: 'Not initialized' } };
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    if (request.method === 'turn/start') {
      queueMicrotask(() => notify('turn/completed', { turn: { id: 'turn', status: 'completed' } }));
      return { result: { turn: { id: 'turn' } } };
    }
  } });
  await driver.send('hello');
  assert.equal((await log.until(e => e.type === 'turn.done')).status, 'ok');
});

test('a Codex reply counts all its model calls, also after a restart in the middle', async t => {
  const { driver, log, notify } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'one', status: 'inProgress', items: [] }] } } };
  } });
  driver.resumeEvents = () => [{ type: 'turn.done', turnId: 'before', codexTotal: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 50 } }];
  await driver.start();
  const use = (n) => notify('thread/tokenUsage/updated', { turnId: 'x', tokenUsage: { last: { inputTokens: 100 }, total: { inputTokens: n, outputTokens: n / 10, cachedInputTokens: n / 2 } } });
  const end = (id) => { notify('turn/completed', { turn: { id, status: 'completed' } }); return log.of('turn.done').at(-1).usage; };
  use(400);
  assert.deepEqual(end('one'), { input: 300, output: 30, cacheRead: 150, cacheWrite: undefined, inputIncludesCache: true });
  use(500); // Codex repeats its total between replies, for example after use elsewhere.
  notify('turn/started', { turn: { id: 'two' } });
  use(600); use(700);
  assert.equal(end('two').input, 200);
});

test('a Codex approval shows the whole command, never its summary', async t => {
  const { driver, log, notify, emit } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  const commandActions = [{ type: 'read', command: 'cat notes.txt', name: 'notes.txt' }];
  const long = `cat notes.txt | tee ${'x'.repeat(20_000)} last`;
  const pairs = [
    ["/usr/bin/bash -lc 'cat notes.txt | tee -a out'", 'cat notes.txt | tee -a out'],
    [String.raw`/bin/zsh -lc "cat notes.txt | awk 'BEGIN{system(\"id\")}' \$HOME"`, `cat notes.txt | awk 'BEGIN{system("id")}' $HOME`],
    [`/usr/bin/bash -lc '${long}'`, long],
    // More than one quoted script, or a shell that is not the system's own: shown as it is.
    ["/usr/bin/bash -lc 'cat notes.txt'; id", "/usr/bin/bash -lc 'cat notes.txt'; id"],
    ["/usr/bin/bash -lc 'cat notes.txt' \"$(id)\"", "/usr/bin/bash -lc 'cat notes.txt' \"$(id)\""],
    ["/tmp/bash -lc 'cat notes.txt'", "/tmp/bash -lc 'cat notes.txt'"],
  ];
  for (const [i, [command, shown]] of pairs.entries()) {
    const item = { type: 'commandExecution', id: `item-${i}`, command, commandActions };
    notify('item/started', { turnId: 'turn', item });
    emit({ id: i, method: 'item/commandExecution/requestApproval',
      params: { threadId: 'scripted-thread', turnId: 'turn', itemId: item.id, command, commandActions } });
    assert.equal(log.of('permission.request').at(-1).detail, shown);
    assert.equal(log.of('item.start').at(-1).command, shown);
  }
});

test('Stop ends a send that a frozen Codex never answers', async t => {
  const { driver, log } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    if (request.method === 'turn/start') return false;
  } });
  await driver.start();
  const sent = driver.send('Make the cards');
  await log.until(e => e.type === 'status' && e.status === 'working');
  await driver.interrupt();
  await assert.rejects(sent, e => e.deliveryUncertain === true);
  assert.equal(driver.status, 'idle');
});

test('a message that a stop refuses leaves the Codex chat idle', async t => {
  const { fake, driver, log } = make('plain');
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  const refused = { beforeWrite: () => { throw new Error('stopped'); } };
  for (const text of ['hello', '/review']) {
    await assert.rejects(driver.send(text, refused), /stopped/);
    assert.equal(driver.status, 'idle');
  }
  assert.equal(log.of('turn.done').length, log.of('turn.start').length, 'the /review card closes');
});

test('Stop reports only the unread numbered Codex steer as dropped', async t => {
  const { driver, log, notify } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request, say) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'active' },
        turns: [{ id: 'turn-a', status: 'inProgress' }] } } };
      if (request.method === 'turn/interrupt') say('turn/completed', { turn: { id: 'turn-a', status: 'interrupted' } });
    },
  });
  await driver.start();
  for (const inputId of ['read', 'unread']) {
    await driver.steer('Same words', [], { inputId, clientId: inputId, beforeWrite() {} });
  }
  notify('item/started', { turnId: 'turn-a', item: { type: 'userMessage', id: 'echo', clientUserMessageId: 'read',
    content: [{ type: 'text', text: 'Same words' }] } });
  await driver.interrupt();
  assert.deepEqual(log.of('input.consumed').map(e => e.inputId), ['read']);
  assert.deepEqual(log.of('input.discarded').map(e => e.inputId), ['unread']);
});

test('a numbered Send now moves a Codex command to the background and writes once', { timeout: 8000 }, async (t) => {
  let listed = 0, inBackground = false;
  let secondLook;
  const looked = new Promise((resolve) => { secondLook = resolve; });
  let started;
  const restarted = new Promise((resolve) => { started = resolve; });
  const { driver, log, notify, writes } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request, say) {
      switch (request.method) {
        case 'thread/read': return { result: { thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'turn-a', status: 'inProgress' }] } } };
        case 'turn/steer': return { result: { turnId: 'turn-a' } };
        case 'thread/backgroundTerminals/list':
          if (++listed === 2) secondLook();
          return { result: { data: inBackground ? [{ itemId: 'cmd-1', processId: '4242', command: 'npm test', cwd: '/work' }] : [], nextCursor: null } };
        case 'turn/interrupt':
          // Codex drops the unread steer and closes the turn; the command runs on.
          say('thread/status/changed', { status: { type: 'idle' } });
          say('turn/completed', { turn: { id: 'turn-a', status: 'interrupted' } });
          return { result: {} };
        case 'turn/start':
          started(request);
          say('turn/started', { turn: { id: 'turn-b' } });
          return { result: { turn: { id: 'turn-b' } } };
      }
    },
  });
  await driver.start();
  notify('item/started', { turnId: 'turn-a', item: { type: 'commandExecution', id: 'cmd-1', command: 'npm test', cwd: '/work', status: 'inProgress' } });
  notify('item/commandExecution/outputDelta', { turnId: 'turn-a', itemId: 'cmd-1', delta: '12 tests passed\n' });
  await driver.steer('A helper message already read', [], { inputId: 'read-helper', clientId: 'read-1', legacyEcho: true, beforeWrite() {} });
  await driver.steer('A helper has new results', [], { inputId: 'helper-ticket', clientId: 'helper-1', beforeWrite() {} });
  notify('item/started', { turnId: 'turn-a', item: { type: 'userMessage', id: 'old-helper-echo',
    content: [{ type: 'text', text: 'A helper message already read' }] } });
  let claims = 0;
  const moving = driver.steer('Look at the README too', [], { inputId: 'ticket', clientId: 'owner-1', now: true, beforeWrite: () => claims++ });
  // A command Codex would stop with the turn keeps the message waiting.
  await looked;
  assert.equal(writes.some((w) => w.method === 'turn/interrupt'), false);
  assert.equal(claims, 0);
  inBackground = true;
  const start = await restarted;
  assert.deepEqual(start.params.input, [
    { type: 'text', text: 'Look at the README too', text_elements: [] },
    { type: 'text', text: 'A helper has new results', text_elements: [] },
  ]);
  assert.equal(start.params.clientUserMessageId, 'owner-1');
  const note = start.params.additionalContext.helm;
  assert.equal(note.kind, 'application');
  assert.match(note.value, /still runs as session 4242: npm test/);
  assert.match(note.value, /12 tests passed/);
  await log.until((e) => e.type === 'turn.recover');
  await moving;
  assert.ok(log.of('input.receipt').some(e => e.inputId === 'helper-ticket' && e.turnId === 'turn-b'));
  assert.equal(claims, 1);
  assert.equal(writes.filter(w => ['turn/steer', 'turn/start'].includes(w.method) && w.params.clientUserMessageId === 'owner-1').length, 1);
  const shown = log.of('item.start').find((e) => e.id === 'cmd-1').turnId;
  assert.deepEqual(log.of('turn.recover').map(({ turnId, providerTurnId }) => ({ turnId, providerTurnId })), [{ turnId: shown, providerTurnId: 'turn-b' }]);
  // One turn throughout: the stopped step neither ends it nor idles the chat.
  assert.equal(log.of('turn.done').length, 0);
  assert.equal(log.of('status').some((e) => e.status === 'idle'), false);
  assert.equal(log.of('turn.start').filter((e) => e.turnId !== shown).length, 0);
  notify('item/started', { turnId: 'turn-b', item: { type: 'userMessage', id: 'u1', clientUserMessageId: 'owner-1', content: [{ type: 'text', text: 'Look at the README too' }] } });
  assert.deepEqual(log.of('input.consumed').map((e) => e.inputId), ['read-helper', 'ticket', 'helper-ticket']);
  notify('turn/completed', { turn: { id: 'turn-a', status: 'interrupted' } });
  assert.equal(log.of('turn.done').length, 0, 'a repeated completion of the stopped turn closes nothing');
  notify('turn/completed', { turn: { id: 'turn-b', status: 'completed' } });
  assert.deepEqual(log.of('turn.done').map((e) => [e.turnId, e.status]), [[shown, 'ok']]);
  assert.equal(driver.status, 'idle');
});

test('the owner\'s message stops Codex while it thinks; only a file edit in progress is waited out', async (t) => {
  let listed = 0, secondLook, started;
  const looked = new Promise((resolve) => { secondLook = resolve; });
  const restarted = new Promise((resolve) => { started = resolve; });
  const { driver, notify, writes } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request, say) {
      switch (request.method) {
        case 'thread/read': return { result: { thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'turn-a', status: 'inProgress' }] } } };
        case 'turn/steer': return { result: { turnId: 'turn-a' } };
        case 'thread/backgroundTerminals/list':
          if (++listed === 1) secondLook();
          return { result: { data: [], nextCursor: null } };
        case 'turn/interrupt':
          say('turn/completed', { turn: { id: 'turn-a', status: 'interrupted' } });
          return { result: {} };
        case 'turn/start':
          started(request);
          say('turn/started', { turn: { id: 'turn-b' } });
          return { result: { turn: { id: 'turn-b' } } };
      }
    },
  });
  await driver.start();
  notify('item/started', { turnId: 'turn-a', item: { type: 'fileChange', id: 'edit-1', changes: [], status: 'inProgress' } });
  notify('item/started', { turnId: 'turn-a', item: { type: 'reasoning', id: 'think-1', summary: [], content: [] } });
  // Helm looks again each second; let several looks pass at once.
  const flush = async () => { for (let i = 0; i < 20; i++) await new Promise(setImmediate); };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await driver.steer('Stop and answer me', [], { inputId: 'ticket', clientId: 'owner-1', now: true });
  for (let i = 0; i < 3; i++) { t.mock.timers.tick(1_000); await flush(); }
  assert.equal(listed, 0, 'a file edit is never cut in half');
  notify('item/completed', { turnId: 'turn-a', item: { type: 'fileChange', id: 'edit-1', changes: [], status: 'completed' } });
  t.mock.timers.tick(1_000);
  await looked;
  t.mock.timers.reset();
  const start = await restarted;
  assert.ok(writes.some((w) => w.method === 'turn/interrupt'), 'thinking is cut');
  assert.deepEqual(start.params.input, [{ type: 'text', text: 'Stop and answer me', text_elements: [] }]);
});

test('a Stop while Helm moves a Codex turn on ends the turn there', async (t) => {
  let interrupts = 0;
  const { driver, log, notify, writes } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request, say) {
      switch (request.method) {
        case 'thread/read': return { result: { thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'turn-a', status: 'inProgress' }] } } };
        case 'turn/steer': return { result: { turnId: 'turn-a' } };
        case 'thread/backgroundTerminals/list':
          return { result: { data: [{ itemId: 'cmd-1', processId: '4242', command: 'npm test', cwd: '/work' }], nextCursor: null } };
        case 'turn/interrupt':
          // The owner presses Stop while the move waits for the turn to end.
          if (++interrupts === 1) {
            void driver.interrupt();
            say('turn/completed', { turn: { id: 'turn-a', status: 'interrupted' } });
          }
          return { result: {} };
      }
    },
  });
  await driver.start();
  notify('item/started', { turnId: 'turn-a', item: { type: 'commandExecution', id: 'cmd-1', command: 'npm test', cwd: '/work', status: 'inProgress' } });
  await driver.steer('Look at the README too', [], { inputId: 'ticket', now: true });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'interrupted');
  assert.equal(driver.status, 'idle');
  assert.equal(writes.some((w) => w.method === 'turn/start'), false);
});

test('after a restart, a moved Codex turn goes on under its newest Codex id', async (t) => {
  const { driver, log, notify } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'active', activeFlags: [] },
        turns: [{ id: 'turn-a', status: 'interrupted' }, { id: 'turn-b', status: 'inProgress' }] } } };
    },
  });
  driver.resumeEvents = () => [{ type: 'turn.start', turnId: 'turn-a' }, { type: 'turn.recover', turnId: 'turn-a', providerTurnId: 'turn-b' }];
  await driver.start();
  assert.equal(log.of('turn.done').length, 0, 'the stopped step does not close the turn');
  assert.equal(driver.status, 'working');
  notify('turn/completed', { turn: { id: 'turn-b', status: 'completed' } });
  assert.deepEqual(log.of('turn.done').map((e) => [e.turnId, e.status]), [['turn-a', 'ok']]);
});

test('a late completion of an older turn does not mark the newer turn idle', async (t) => {
  const { driver, log, notify, writes } = scriptedCodex(t, {
    openTurn: 'turn-a',
    reply(request, say) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'active', activeFlags: [] }, turns: [{ id: 'turn-a', status: 'inProgress' }] } } };
      if (request.method === 'turn/start') {
        // Reports about turn A that were in flight while B was being started.
        say('thread/status/changed', { status: { type: 'idle' } });
        say('turn/completed', { turn: { id: 'turn-a', status: 'completed' } });
        return { result: { turn: { id: 'turn-b' } } };
      }
    },
  });
  await driver.start();
  assert.equal(driver.status, 'working');
  await driver.send('Next task');
  assert.deepEqual(log.of('turn.done').map((e) => e.turnId), ['turn-a']);
  assert.equal(driver.status, 'working', 'turn B is running');
  await driver.steer('More for B');
  assert.equal(writes.at(-1).params.expectedTurnId, 'turn-b');

  // C starts on its own (nobody here asked for it); B's completion arrives after it.
  notify('turn/started', { turn: { id: 'turn-c' } });
  notify('turn/completed', { turn: { id: 'turn-b', status: 'completed' } });
  assert.equal(driver.status, 'working', 'turn C is running');
  notify('turn/completed', { turn: { id: 'turn-c', status: 'completed' } });
  assert.equal(driver.status, 'idle');
  assert.deepEqual(log.of('turn.done').map((e) => e.turnId), ['turn-a', 'turn-b', 'wake-turn-c']);
});

test('/review closes the card it opened instead of leaving it running forever', async (t) => {
  const { driver, log, notify } = scriptedCodex(t, {
    reply(request, say) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
      if (request.method === 'review/start') {
        say('turn/started', { turn: { id: 'review-turn' } });
        say('item/started', { turnId: 'review-turn', item: { id: 'early-text', type: 'agentMessage' } });
        return { result: { turn: { id: 'review-turn' } } };
      }
    },
  });
  await driver.start();
  await driver.send('/review');
  const card = log.of('turn.start')[0].turnId;
  assert.match(card, /^command-/);
  notify('item/started', { turnId: 'review-turn', item: { id: 'late-text', type: 'agentMessage' } });
  notify('turn/completed', { turn: { id: 'review-turn', status: 'completed' } });
  assert.deepEqual(log.of('item.start').map((e) => e.turnId), [card, card], 'the review output sits on its card');
  assert.deepEqual(log.of('turn.done').map((e) => [e.turnId, e.status]), [[card, 'ok']]);
  assert.equal(driver.status, 'idle');
});

for (const [name, turns, rollout, expected] of [
  ['the thread lists it finished', [{ id: 'away-turn', status: 'failed', error: { message: 'quota' } }], null, ['error', 'quota']],
  ['only the rollout records it', [], ['task_started', 'turn_aborted'], ['interrupted', undefined]],
  ['the rollout says it completed', [], ['task_started', 'task_complete'], ['ok', undefined]],
  ['nothing records it', [], ['task_started'], null],
]) test(`a saved turn that ended while Helm was away closes from Codex's record: ${name}`, async (t) => {
  let transcript;
  if (rollout) {
    transcript = join(mkdtempSync(join(tmpdir(), 'helm-rollout-')), 'rollout.jsonl');
    writeFileSync(transcript, [
      { type: 'session_meta', payload: { id: 'scripted-thread' } },
      ...rollout.map((type) => ({ type: 'event_msg', payload: { type, turn_id: 'away-turn' } })),
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'some-other-turn' } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
  }
  const { driver, log } = scriptedCodex(t, {
    openTurn: 'away-turn', transcript,
    reply: (request) => request.method === 'thread/read'
      ? { result: { thread: { status: { type: 'idle' }, turns } } } : undefined,
  });
  driver.status = 'working';
  await driver.start();
  assert.equal(driver.status, 'idle');
  const done = log.of('turn.done');
  if (!expected) assert.equal(done.length, 0, 'an unknown ending is not invented');
  else {
    assert.deepEqual(done.map((e) => [e.turnId, e.status, e.error]), [['away-turn', ...expected]]);
    assert.ok(log.events.indexOf(done[0]) < log.events.findIndex((e) => e.type === 'status' && e.status === 'idle'),
      'the card closes before the chat reads idle, so queued work does not wait');
  }
});

test('a provider-supplied limit label cannot smuggle markup into /usage', () => {
  const two = formatRateLimits({ rateLimitsByLimitId: {
    'co*dex': { limitId: 'co*dex', primary: { usedPercent: 1 } },
    'gpt': { limitId: 'gpt', primary: { usedPercent: 2 } },
  } }, { now: Date.now() });
  assert.match(two, /\*co\\\*dex\*/);
  assert.match(two, /\*gpt\*/);
});

test('normal speed is asked for, because Codex keeps the last speed of a chat', async t => {
  const { fake, driver, log } = make('plain', { speed: 'fast' });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  await driver.send('hello');
  await log.until(e => e.type === 'turn.done');
  assert.equal(fake.stdinLines().find(l => l.method === 'turn/start').params.serviceTier, 'fast');
  await driver.send('/fast off');
  assert.equal(log.of('settings').at(-1).speed, null);
  void driver.send('again').catch(() => {});
  while (fake.stdinLines().filter(l => l.method === 'turn/start').length < 2) await new Promise(resolve => setImmediate(resolve));
  assert.equal(fake.stdinLines().findLast(l => l.method === 'turn/start').params.serviceTier, null);
});

test('informational slash commands do not clear an active turn status', async () => {
  const { driver, log, fake } = make('plain');
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'status' && e.status === 'working');
  await driver.send('/status');

  const commandDone = log.of('turn.done').find((e) => String(e.turnId).startsWith('command-'));
  assert.equal(commandDone.status, 'ok');
  assert.equal(fake.stdinLines().filter((line) => line.method === 'turn/start').length, 1);


  await log.until((e) => e.type === 'turn.done' && !String(e.turnId).startsWith('command-'));
  // The command emitted no status of its own: every status on the log is
  // the model turn's, so the Stop control stayed with it.
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
  await driver.kill();
});

test('plain: initialize, thread/start, turn/start; text streams as deltas', async t => {
  const { driver, log, fake } = make('plain');
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  await driver.send('Reply with exactly the words: hello from helm');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(done.usage.output, 7);
  assert.equal(driver.threadId, '01a09e7a-960e-79e2-b7c8-8fc714c00f2a');
  assert.equal(driver.engineSessionId, driver.threadId);
  const text = log.of('item.start').find((e) => e.kind === 'text');
  assert.equal(log.of('item.delta').filter((e) => e.id === text.id).map((e) => e.text).join(''), 'hello from helm');
  assert.ok(log.of('limits').some((e) => e.codex?.primary?.usedPercent === 1));
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);

  const sent = fake.stdinLines();
  assert.equal(sent[0].method, 'initialize');
  assert.deepEqual(sent[0].params.clientInfo.name, 'helm');
  assert.equal(sent[1].method, 'initialized');
  assert.equal(sent[2].method, 'thread/start');
  assert.deepEqual(sent[2].params, { cwd: fake.dir, approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: 'workspace-write', config: { 'features.apps': false, model_auto_compact_token_limit: 258_000, tool_output_token_limit: 6_000, thread_unload_delay_secs: 0 } });
  assert.equal(sent[3].method, 'turn/start');
  assert.deepEqual(sent[3].params.input, [{ type: 'text', text: 'Reply with exactly the words: hello from helm', text_elements: [] }]);
  assert.equal(sent[3].params.effort, 'low');
  // The sandbox rides every turn, not just thread/start: that is what makes a
  // mode changed mid-session real rather than cosmetic.
  assert.deepEqual(sent[3].params.sandboxPolicy, { type: 'workspaceWrite' });
  assert.equal(sent[3].params.approvalPolicy, 'on-request');
  // Codex shares its thinking only when asked, as its own app asks.
  assert.equal(sent[3].params.summary, 'detailed');
  await driver.kill();
});

test('Codex thinking notes stream in, one paragraph per part', async (t) => {
  const { driver, log } = make('plain');
  t.after(() => driver.kill());
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done');
  const at = { threadId: driver.threadId, turnId: 'turn-notes' };
  driver.onNotification('item/started', { ...at, item: { type: 'reasoning', id: 'think-1', summary: [], content: [] } });
  driver.onNotification('item/reasoning/summaryPartAdded', { ...at, itemId: 'think-1', summaryIndex: 0 });
  driver.onNotification('item/reasoning/summaryTextDelta', { ...at, itemId: 'think-1', summaryIndex: 0, delta: '**Reading the code**' });
  driver.onNotification('item/reasoning/summaryPartAdded', { ...at, itemId: 'think-1', summaryIndex: 1 });
  driver.onNotification('item/reasoning/summaryTextDelta', { ...at, itemId: 'think-1', summaryIndex: 1, delta: 'Then the tests.' });
  driver.flush();
  assert.equal(log.of('item.delta').filter((e) => e.id === 'think-1').map((e) => e.text).join(''), '**Reading the code**\n\nThen the tests.');
  // A note that only shows up finished still carries its words.
  driver.onNotification('item/completed', { ...at, item: { type: 'reasoning', id: 'think-2', summary: ['**Checking**', 'Done.'], content: [] } });
  driver.flush();
  assert.equal(log.of('item.delta').filter((e) => e.id === 'think-2').map((e) => e.text).join(''), '**Checking**\n\nDone.');
});

test('Helm-managed Codex threads keep native multi-agent on start and resume', async (t) => {
  for (const engineSessionId of [undefined, '01a09e7a-960e-79e2-b7c8-8fc714c00f2a']) {
    const { driver, fake } = make('plain', { engineSessionId, instructions: 'Use Helm', mode: 'readonly' });
    t.after(() => driver.kill());
    await driver.start();
    const request = fake.stdinLines().find((entry) => entry.method === (engineSessionId ? 'thread/resume' : 'thread/start'));
    assert.equal(request.params.developerInstructions, 'Use Helm');
    assert.equal(request.params.config?.['features.multi_agent'], undefined);
    assert.equal(request.params.config?.['features.multi_agent_v2'], undefined);
    assert.equal(request.params.sandbox, 'read-only');
    assert.ok(!fake.stdinLines().some((entry) => entry.method === 'turn/start'));
  }
});

test('each thread names its own session; the shared app-server names none', async t => {
  // One app-server serves every thread on an account. Its environment once
  // carried the first thread's HELM_SESSION_ID, so `helm delegate` from any
  // other chat filed its subagents under that first chat.
  const fake = fakeCli('codex', 'plain');
  const envFile = join(fake.dir, 'server-env');
  const wrapper = join(fake.dir, 'codex-wrapped');
  writeFileSync(wrapper, `#!/bin/sh\nif [ "$1" = app-server ]; then env > ${JSON.stringify(envFile)}; fi\nexec ${JSON.stringify(fake.cmd)} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const ids = { HELM_SESSION_ID: 'sess-a', HELM_PROFILE_ID: 'codex', HELM_ENGINE: 'codex', HELM_CWD: fake.dir };
  const driver = new CodexDriver({ cmd: wrapper, env: { CODEX_HOME: join(fake.dir, 'home'), ...ids }, args: [], cwd: fake.dir, mode: 'ask' });
  t.after(() => driver.kill());
  const log = collect(driver);
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done');
  const start = fake.stdinLines().find((l) => l.method === 'thread/start');
  assert.deepEqual(start.params.config, { 'features.apps': false, model_auto_compact_token_limit: 258_000, tool_output_token_limit: 6_000, thread_unload_delay_secs: 0, ...Object.fromEntries(Object.entries(ids).map(([k, v]) => [`shell_environment_policy.set.${k}`, v])) });
  const serverEnv = readFileSync(envFile, 'utf8');
  for (const k of Object.keys(ids)) assert.doesNotMatch(serverEnv, new RegExp(`^${k}=`, 'm'));
  await driver.kill();
});

test('a Codex chat starts and resumes without online MCP servers or ChatGPT apps, and keeps local ones', async (t) => {
  for (const engineSessionId of [undefined, '01a09e7a-960e-79e2-b7c8-8fc714c00f2a']) {
    const { driver, fake } = make('plain', { engineSessionId });
    t.after(() => driver.kill());
    const home = join(fake.dir, 'home');
    mkdirSync(home, { recursive: true });
    const toml = [
      '[mcp_servers.node_repl]', 'command = "node"',
      '[mcp_servers.cloudflare]', 'url = "https://example.test/mcp"',
      '[mcp_servers.zoho-mail]', 'url = "https://example.test/secret"',
      '[mcp_servers.off]', 'url = "https://example.test/off"', 'enabled = false',
      '[plugins."pdf@openai-primary-runtime"]', 'enabled = true', '',
    ].join('\n');
    writeFileSync(join(home, 'config.toml'), toml);
    await driver.start();
    const request = fake.stdinLines().find((entry) => entry.method === (engineSessionId ? 'thread/resume' : 'thread/start'));
    assert.deepEqual(Object.entries(request.params.config ?? {}).filter(([k]) => /^(mcp_servers|plugins|features)\./.test(k)),
      [['features.apps', false], ['mcp_servers.cloudflare.enabled', false], ['mcp_servers.zoho-mail.enabled', false]]);
    // The owner's file is read, never written.
    assert.equal(readFileSync(join(home, 'config.toml'), 'utf8'), toml);
  }
});

test('command: a command item with an approval request; accept runs it and the output lands', async () => {
  const { driver, log, fake } = make('command', { mode: 'readonly' });
  await driver.send('run echo');
  const ask = await log.until((e) => e.type === 'permission.request');
  assert.equal(ask.kind, 'command');
  assert.equal(ask.detail, 'echo helm-test');
  assert.deepEqual(ask.options.map((o) => o.role), ['allow', 'allow-always', 'deny']);
  assert.equal(ask.options[1].label, 'Always allow echo');
  assert.equal(driver.status, 'blocked');
  const cmd = log.of('item.start').find((e) => e.kind === 'command');
  assert.equal(cmd.command, 'echo helm-test');
  assert.equal(ask.itemId, cmd.id);

  await driver.answer(ask.requestId, { option: 'allow' });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  const cmdDone = log.of('item.done').find((e) => e.id === cmd.id);
  assert.equal(cmdDone.status, 'ok');
  assert.equal(cmdDone.output, 'helm-test\n');
  assert.equal(cmdDone.exitCode, 0);
  const reply = fake.stdinLines().find((l) => l.id !== undefined && 'result' in l);
  assert.deepEqual(reply.result, { decision: 'accept' });
  assert.equal(fake.stdinLines()[2].params.approvalPolicy, 'untrusted');
  const turn = fake.stdinLines().find((l) => l.method === 'turn/start');
  assert.deepEqual(turn.params.sandboxPolicy, { type: 'readOnly' });
  await driver.kill();
});

test('decline: the command item ends declined and the agent says so', async () => {
  const { driver, log, fake } = make('decline', { mode: 'readonly' });
  await driver.send('run echo');
  const ask = await log.until((e) => e.type === 'permission.request');
  await driver.answer(ask.requestId, { option: 'deny' });
  await log.until((e) => e.type === 'turn.done');
  const cmdDone = log.of('item.done').find((e) => e.id === ask.itemId);
  assert.equal(cmdDone.status, 'declined');
  assert.deepEqual(fake.stdinLines().find((l) => 'result' in l).result, { decision: 'decline' });
  const reply = log.of('item.start').filter((e) => e.kind === 'text').pop();
  assert.equal(log.of('item.delta').filter((e) => e.id === reply.id).map((e) => e.text).join(''), 'Declined by user.');
  await driver.kill();
});

test('edit: a file change carries its diff and asks; accept applies it', async () => {
  const { driver, log } = make('edit');
  await driver.send('create a file');
  const ask = await log.until((e) => e.type === 'permission.request');
  assert.equal(ask.kind, 'edit');
  assert.equal(ask.title, 'Change helm-note.txt');
  assert.deepEqual(ask.detail.changes, [{ path: '/tmp/helm-record-wJjiYQ/helm-note.txt', kind: 'add', diff: 'hi\n' }]);
  await driver.answer(ask.requestId, { option: 'allow' });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  const editDone = log.of('item.done').find((e) => e.id === ask.itemId);
  assert.equal(editDone.status, 'ok');
  // the agent then read the file back with a command that needed no approval
  const read = log.of('item.start').find((e) => e.kind === 'command' && e.command.startsWith('sed'));
  assert.ok(read);
  // Codex's own word for what the command does reaches the chat, so it can say "Read helm-note.txt".
  assert.deepEqual(read.actions, [{ type: 'read', name: 'helm-note.txt', path: '/tmp/helm-record-wJjiYQ/helm-note.txt', query: undefined }]);
  await driver.kill();
});

test('interrupt: turn/interrupt with the live turn id; the turn ends interrupted', async () => {
  const { driver, log, fake } = make('interrupt');
  await driver.send('count');
  await log.until((e) => e.type === 'item.start' && e.kind === 'text');
  await driver.interrupt();
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'interrupted');
  const sent = fake.stdinLines().find((l) => l.method === 'turn/interrupt');
  assert.deepEqual(sent.params, { threadId: driver.threadId, turnId: '01a09e7c-9ab1-7491-b3b0-3b1affd75fad' });
  await driver.kill();
});

test('question answers preserve commas and keep older clients working', async t => {
  const { driver, log, fake } = make('plain');
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  await driver.send('hello');
  await log.until(e => e.type === 'turn.done');
  const question = 'Where should the task run?';
  const cases = [
    [{ answers: { [question]: 'Paris, France' }, answerLists: { [question]: ['Paris, France'] } }, ['Paris, France']],
    [{ answerLists: { place: ['Yes, continue', 'Use cache'] } }, ['Yes, continue', 'Use cache']],
    [{ answers: { [question]: 'Types, Lint' } }, ['Types', 'Lint']],
  ];
  for (const [index, [answer, expected]] of cases.entries()) {
    const id = 9000 + index;
    driver.onServerRequest({ id, method: 'item/tool/requestUserInput', params: {
      threadId: driver.threadId, questions: [{ id: 'place', question, options: [] }],
    } });
    const ask = log.of('permission.request').at(-1);
    await driver.answer(ask.requestId, { option: 'allow', ...answer });
    // Wait for the fake process to read the reply, rather than waiting a fixed time.
    await new Promise((resolve, reject) => {
      const watcher = watch(fake.dir, () => check());
      const timer = setTimeout(() => { watcher.close(); reject(new Error('Codex did not read the answer')); }, 3000);
      const check = () => {
        if (!fake.stdinLines().some(line => line.id === id && line.result)) return;
        clearTimeout(timer); watcher.close(); resolve();
      };
      check();
    });
    assert.deepEqual(fake.stdinLines().find(line => line.id === id && line.result).result,
      { answers: { place: { answers: expected } } });
  }
});

test('simultaneous native Codex helpers keep separate request targets and settle separately', () => {
  const driver = new CodexDriver({ cmd: 'unused', cwd: '/tmp', engineSessionId: 'parent' });
  const log = collect(driver);
  driver.threadId = 'parent';
  const spawn = id => ({ type: 'collabAgentToolCall', id: 'spawn-' + id, tool: 'spawnAgent' });
  const send = (method, item) => driver.onNotification(method, { threadId: 'parent', turnId: 'turn', item });
  for (const id of ['a', 'b']) send('item/started', { ...spawn(id), status: 'inProgress' });
  send('item/completed', { ...spawn('b'), status: 'completed', agentsStates: { 'thread-b': { status: 'running' } } });
  send('item/completed', { ...spawn('a'), status: 'completed', receiverThreadIds: ['thread-a'] });
  send('item/started', { type: 'collabAgentToolCall', id: 'wait', tool: 'wait', agentsStates: { unrelated: { status: 'running' } } });
  assert.deepEqual(eventSubagents(log.events, { engine: 'codex' }).map(c => [c.id, c.threadId, c.status]),
    [['spawn-a', 'thread-a', 'working'], ['spawn-b', 'thread-b', 'working']]);
  driver.onServerRequest({ id: 42, method: 'item/tool/requestUserInput', params: { threadId: 'thread-a', itemId: 'question', questions: [] } });
  assert.equal(log.of('permission.request').at(-1).parentId, 'spawn-a');
  driver.onNotification('turn/completed', { threadId: 'thread-b', turn: { status: 'completed' } });
  assert.deepEqual(log.of('subagent.status').at(-1), { type: 'subagent.status', id: 'spawn-b', status: 'idle' });
  assert.equal(log.of('turn.done').length, 0, 'a child completion never closes the parent turn');
});

test("Codex's plan is one to-do item that updates in place and closes with its turn", () => {
  const driver = new CodexDriver({ cmd: 'unused', cwd: '/tmp', engineSessionId: 'parent' });
  driver.threadId = 'parent';
  const log = collect(driver);
  const plan = (statuses) => driver.onNotification('turn/plan/updated', { threadId: 'parent', turnId: 'turn',
    plan: ['Read the code', 'Fix it', 'Run tests'].map((step, i) => ({ step, status: statuses[i] })) });
  plan(['inProgress', 'pending', 'pending']);
  plan(['completed', 'completed', 'inProgress']);
  assert.deepEqual(log.of('item.start').map(e => [e.id, e.kind, e.name]), [['plan-turn', 'tool', 'plan']]);
  assert.equal(log.of('item.update').at(-1).output, '☑ Read the code\n☑ Fix it\n▸ Run tests');
  driver.onNotification('turn/completed', { threadId: 'parent', turn: { id: 'turn', status: 'completed' } });
  assert.deepEqual(log.of('item.done').find(e => e.id === 'plan-turn')?.status, 'ok');
});

test('subagent: spawn_agent is a card; the child thread\'s items nest under it', async () => {
  const { driver, log } = make('subagent');
  await driver.send('spawn a subagent');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');

  const card = log.of('item.start').find((e) => e.kind === 'subagent');
  assert.ok(card, 'the collab call started as a subagent item');
  assert.equal(card.name, 'spawn_agent');
  assert.equal(card.input.prompt, 'Draft a one-line plan for the refactor');
  assert.equal(card.agent.status, 'running');
  assert.ok(log.of('subagent.status').some(e => e.id === card.id && e.status === 'working'));
  assert.equal(log.of('subagent.status').at(-1).status, 'idle');
  assert.ok(log.of('subagent.status').every(e => e.id === card.id), 'wait calls update the actual spawned child, not a second helper');

  // The child thread's items arrive on its own threadId and nest under the card.
  const childCmd = log.of('item.start').find((e) => e.kind === 'command');
  assert.equal(childCmd.parentId, card.id);
  assert.equal(childCmd.command, 'ls src');
  const childText = log.of('item.start').find((e) => e.kind === 'text' && e.parentId === card.id);
  assert.ok(childText, 'the child\'s message nested under the card');
  const childDone = log.of('item.done').find((e) => e.id === childCmd.id);
  assert.equal(childDone.output, 'a.ts\nb.ts\nc.ts\n');

  // spawn_agent carries no receiverThreadIds - the `wait` card names the
  // child, and its children still nest under the spawn card.
  const wait = log.of('item.start').find((e) => e.name === 'wait');
  assert.equal(wait.kind, 'subagent');
  const waitDone = log.of('item.done').find((e) => e.id === wait.id);
  assert.equal(waitDone.status, 'ok');
  assert.match(waitDone.output, /move the parser/);

  // The child's thread never closes our turn or steals the status line.
  assert.equal(log.of('turn.done').length, 1);
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
  await driver.kill();
});

test('wake: a turn Codex starts by itself is its own turn, and each turn closes once', async () => {
  // After the answer: its completion again, then a turn of Codex's own (a
  // background command finishing) that completes twice.
  const { driver, log } = make('wake');
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done' && String(e.turnId).startsWith('wake-'));
  // The repeated completion comes before the answer to /status, so once
  // /status ends, a second close would already show.
  await driver.send('/status');
  await log.until((e) => e.type === 'turn.done' && String(e.turnId).startsWith('command-'));
  const mine = (e) => !String(e.turnId).startsWith('command-');
  const starts = log.of('turn.start').filter(mine);
  const dones = log.of('turn.done').filter(mine);
  assert.equal(starts.length, 2);
  assert.equal(starts[0].text, 'Reply with exactly the words: hello from helm');
  assert.ok(!starts[0].wake);
  assert.equal(starts[1].wake, true);
  assert.equal(starts[1].text, '');
  assert.match(starts[1].turnId, /^wake-/);
  assert.deepEqual(dones.map((e) => e.turnId), starts.map((e) => e.turnId), 'every turn closes exactly once');
  const wakeText = log.of('item.start').find((e) => e.kind === 'text' && e.turnId === starts[1].turnId);
  assert.ok(wakeText, "the wake-up's words belong to the wake-up");
  assert.equal(log.of('item.delta').filter((e) => e.id === wakeText.id).map((e) => e.text).join(''), 'background check is clean');
  assert.equal(driver.status, 'idle');
  await driver.kill();
});

test('a wake-up the log already shows is not opened again after a restart', async (t) => {
  const shown = 'wake-w1';
  const { driver, log, notify } = scriptedCodex(t, {
    reply(request) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    },
  });
  driver.resumeEvents = () => [{ type: 'turn.start', turnId: shown, text: '', wake: true }, { type: 'turn.start', turnId: 'mine', text: 'hi' }];
  await driver.start();
  notify('turn/started', { turn: { id: 'w1' } });
  notify('turn/completed', { turn: { id: 'w1', status: 'completed' } });
  notify('turn/completed', { turn: { id: 'w1', status: 'completed' } });
  notify('turn/started', { turn: { id: 'mine' } });
  notify('turn/completed', { turn: { id: 'mine', status: 'completed' } });
  assert.equal(log.of('turn.start').length, 0, 'neither is announced again');
  assert.deepEqual(log.of('turn.done').map((e) => e.turnId), [shown, 'mine']);
});

test('a Codex context compaction shows as the shared compact item', async (t) => {
  const { driver, log, notify } = scriptedCodex(t, {
    reply(request) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    },
  });
  await driver.start();
  notify('turn/started', { turn: { id: 'c1' } });
  notify('item/started', { turnId: 'c1', item: { id: 'cc-1', type: 'contextCompaction' } });
  const start = log.of('item.start').find((e) => e.id === 'cc-1');
  assert.equal(start.kind, 'tool');
  assert.equal(start.name, 'compact');
  notify('item/completed', { turnId: 'c1', item: { id: 'cc-1', type: 'contextCompaction' } });
  assert.equal(log.of('item.done').find((e) => e.id === 'cc-1').status, 'ok');
});

test('a Codex retry says why it is retrying', async (t) => {
  const { driver, log, notify } = scriptedCodex(t, {
    reply(request) {
      if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    },
  });
  await driver.start();
  notify('turn/started', { turn: { id: 'r1' } });
  // Recorded on 'why' with Codex 0.162.0 while OpenAI was overloaded.
  notify('error', { willRetry: true, threadId: driver.threadId, turnId: 'r1', error: { message: 'Reconnecting... 2/5',
    additionalDetails: 'We’re currently experiencing high demand, which may cause temporary errors.' } });
  notify('error', { willRetry: false, threadId: driver.threadId, turnId: 'r1', error: { message: 'stream disconnected', additionalDetails: null } });
  assert.deepEqual(log.of('error').map((e) => [e.message, e.kind]), [
    ['Reconnecting... 2/5 — We’re currently experiencing high demand, which may cause temporary errors.', 'retrying'],
    ['stream disconnected', 'turn'],
  ]);
});

// Shapes read from codex-cli 0.162's generated app-server schema.
const reviewNotice = (overrides = {}) => ({
  threadId: 'scripted-thread', turnId: 'review-turn', reviewId: 'review-1', targetItemId: 'command-1',
  startedAtMs: 100, completedAtMs: 200, decisionSource: 'agent',
  action: { type: 'command', source: 'unifiedExec', command: 'printf SAFE', cwd: '/work' },
  review: { status: 'denied', rationale: 'This step can remove files.', riskLevel: 'high', userAuthorization: 'low' },
  ...overrides,
});

test('auto-review reaches thread and turn starts and switching back restores the user reviewer', async t => {
  const { fake, driver, log } = make('plain', { mode: 'auto-review' });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  await driver.send('hello');
  await log.until(e => e.type === 'turn.done');
  for (const method of ['thread/start', 'turn/start']) {
    const params = fake.stdinLines().find(m => m.method === method).params;
    assert.equal(params.approvalPolicy, 'on-request');
    assert.equal(params.approvalsReviewer, 'auto_review');
  }
  const scripted = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    if (request.method === 'turn/start') return { result: { turn: { id: 'next' } } };
  } });
  await scripted.driver.setMode('auto-review');
  await scripted.driver.send('First');
  await scripted.driver.setMode('ask');
  await scripted.driver.send('Next');
  assert.deepEqual(scripted.writes.filter(m => m.method === 'turn/start').map(m => m.params.approvalsReviewer), ['auto_review', 'user']);
});

test('approved reviews stay quiet and denied reviews offer the exact one-action grant', async t => {
  const { driver, log, notify, writes } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  const approved = reviewNotice({ reviewId: 'safe', review: { status: 'approved', rationale: 'Read files only.' } });
  notify('item/autoApprovalReview/started', { ...approved, review: { status: 'inProgress' } });
  notify('item/autoApprovalReview/completed', approved);
  assert.equal(log.of('permission.request').length, 0);
  assert.equal(log.of('item.start').at(-1).name, 'codexReview');
  assert.equal(log.of('item.update').at(-1).input.reviewStatus, 'approved');
  assert.equal(log.of('item.done').at(-1).status, 'ok');
  const denied = reviewNotice();
  notify('item/autoApprovalReview/completed', denied);
  const card = log.of('permission.request').at(-1);
  assert.equal(card.reason, denied.review.rationale);
  assert.equal(card.options.find(o => o.role === 'allow').label, 'Allow anyway');
  assert.equal(card.defaultTo, 'deny');
  assert.equal(driver.status, 'idle', 'a review result must not invent a running or blocked turn');
  await driver.answer(card.requestId, { option: 'allow' });
  assert.deepEqual(writes.at(-1), { jsonrpc: '2.0', id: writes.at(-1).id, method: 'thread/approveGuardianDeniedAction', params: {
    threadId: 'scripted-thread', event: { id: 'review-1', target_item_id: 'command-1', turn_id: 'review-turn',
      started_at_ms: 100, completed_at_ms: 200, status: 'denied', risk_level: 'high', user_authorization: 'low',
      rationale: denied.review.rationale, decision_source: 'agent',
      action: { type: 'command', source: 'unified_exec', command: 'printf SAFE', cwd: '/work' } },
  } });
  assert.equal(driver.status, 'idle');
  assert.equal(driver.pending.size, 0);
  notify('item/autoApprovalReview/completed', denied);
  assert.equal(log.of('permission.request').length, 1, 'replayed reviews do not ask twice');
});

test('denial grants convert every schema action and keep the reviewed target', async t => {
  const { driver, log, notify, writes } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  const pairs = [
    [{ type: 'execve', program: '/bin/echo', argv: ['echo', 'SAFE'], cwd: '/work', source: 'shell' },
      { type: 'execve', program: '/bin/echo', argv: ['echo', 'SAFE'], cwd: '/work', source: 'shell' }],
    [{ type: 'writeStdin', approvalId: 'stdin-1', processId: 'proc-1', stdin: 'yes\n', cwd: '/work' },
      { type: 'write_stdin', approval_id: 'stdin-1', process_id: 'proc-1', stdin: 'yes\n', cwd: '/work' }],
    [{ type: 'applyPatch', files: ['/work/a'], cwd: '/work' }, { type: 'apply_patch', files: ['/work/a'], cwd: '/work' }],
    [{ type: 'networkAccess', host: 'example.test', target: 'https://example.test:443', port: 443, protocol: 'socks5Tcp' },
      { type: 'network_access', host: 'example.test', target: 'https://example.test:443', port: 443, protocol: 'socks5_tcp' }],
    [{ type: 'mcpToolCall', server: 'drive', toolName: 'write', toolTitle: 'Change a file', connectorId: 'app-1', connectorName: 'Drive' },
      { type: 'mcp_tool_call', server: 'drive', tool_name: 'write', tool_title: 'Change a file', connector_id: 'app-1', connector_name: 'Drive' }],
    [{ type: 'requestPermissions', reason: 'Read more files', permissions: { fileSystem: { globScanMaxDepth: 3, read: ['/extra'], entries: [{ access: 'read', path: { type: 'special', value: { kind: 'project_roots' } } }] }, network: { enabled: true } } },
      { type: 'request_permissions', reason: 'Read more files', permissions: { file_system: { glob_scan_max_depth: 3, read: ['/extra'], entries: [{ access: 'read', path: { type: 'special', value: { kind: 'project_roots' } } }] }, network: { enabled: true } } }],
  ];
  for (const [i, [action, expected]] of pairs.entries()) {
    const notice = reviewNotice({ reviewId: `action-${i}`, targetItemId: null, action });
    notify('item/autoApprovalReview/completed', notice);
    await driver.answer(log.of('permission.request').at(-1).requestId, { option: 'allow' });
    assert.deepEqual(writes.at(-1).params.event.action, expected);
    assert.equal(writes.at(-1).params.event.target_item_id, null);
  }
});

test('failed grants stay answerable and keeping a denial sends no server response', async t => {
  let failGrant = true;
  const { driver, log, notify, writes } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
    if (request.method === 'thread/approveGuardianDeniedAction' && failGrant) return { error: { message: 'Try again' } };
  } });
  await driver.start();
  notify('item/autoApprovalReview/completed', reviewNotice());
  const card = log.of('permission.request').at(-1);
  await assert.rejects(driver.answer(card.requestId, { option: 'allow' }), /could not allow/);
  assert.equal(driver.pending.has(card.requestId), true);
  failGrant = false;
  const count = writes.length;
  await driver.answer(card.requestId, { option: 'deny' });
  assert.equal(writes.length, count);
  assert.equal(driver.pending.size, 0);
});

test('review warnings and failed reviews show details without offering unsafe retry grants', () => {
  const driver = new CodexDriver({ cmd: 'codex', env: {}, cwd: '/work', engineSessionId: 'scripted-thread' });
  const log = collect(driver);
  for (const status of ['timedOut', 'aborted']) driver.onNotification('item/autoApprovalReview/completed', reviewNotice({ reviewId: status, review: { status, rationale: 'Review stopped.' } }));
  driver.onNotification('guardianWarning', { threadId: driver.threadId, message: 'Check this step before continuing.' });
  assert.equal(log.of('item.done').length, 3);
  assert.equal(log.of('item.done').at(-1).output, 'Check this step before continuing.');
  assert.equal(log.of('permission.request').length, 0);
});

test('the shared Codex server holds review notifications for the correct chat', async t => {
  let receive;
  const got = [];
  const fake = fakeCli('codex', 'plain');
  const pipe = { onData(fn) { receive = fn; }, onExit() {}, end() {}, kill() {} };
  const server = new CodexServer(fake.cmd, { CODEX_HOME: join(fake.dir, 'held-reviews') }, () => {}, { hasProc: () => true, procPipe: () => pipe });
  const first = { threadId: 'first', onNotification: (...args) => got.push(['first', ...args]) };
  const second = { threadId: 'second', onNotification: (...args) => got.push(['second', ...args]) };
  t.after(() => { server.detach(first); server.detach(second); rmSync(fake.dir, { recursive: true, force: true }); });
  server.attach(first);
  await server.ensure();
  for (const method of ['item/autoApprovalReview/started', 'item/autoApprovalReview/completed', 'guardianWarning']) {
    receive(JSON.stringify({ method, params: { ...reviewNotice(), threadId: 'second' } }) + '\n');
  }
  assert.deepEqual(got, []);
  server.attach(second);
  assert.equal(got.length, 3);
  assert.ok(got.every(([owner]) => owner === 'second'));
});

test('saved review grants survive a daemon restart even after the reviewed turn ends', async t => {
  const { driver, log, notify } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  notify('item/autoApprovalReview/completed', reviewNotice());
  const card = log.of('permission.request').at(-1);
  const restored = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  restored.driver.pendingEvents = () => [card];
  restored.driver.resumeEvents = () => log.events;
  await restored.driver.start();
  assert.ok(restored.driver.pending.has(card.requestId));
  restored.notify('item/autoApprovalReview/completed', reviewNotice());
  assert.equal(restored.log.of('permission.request').length, 0);
  await restored.driver.answer(card.requestId, { option: 'allow' });
  assert.equal(restored.writes.at(-1).method, 'thread/approveGuardianDeniedAction');
});


test('an adopted auto-review chat still reports the reviewer after a daemon restart', async t => {
  const { driver } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.setMode('auto-review');
  await driver.start();
  const { reportedMode } = await import('../packages/connect/src/native-settings.js');
  assert.equal(reportedMode('codex', driver.info), 'auto-review');
});

test('a child review keeps its card under the helper and grants only that child action', async t => {
  const { driver, log, notify, writes } = scriptedCodex(t, { reply(request) {
    if (request.method === 'thread/read') return { result: { thread: { status: { type: 'idle' }, turns: [] } } };
  } });
  await driver.start();
  notify('item/started', { turnId: 'parent-turn', item: { id: 'helper-card', type: 'collabAgentToolCall', tool: 'spawnAgent', receiverThreadIds: ['child-thread'] } });
  notify('item/autoApprovalReview/completed', reviewNotice({ threadId: 'child-thread' }));
  const card = log.of('permission.request').at(-1);
  assert.equal(card.parentId, 'helper-card');
  assert.equal(log.of('item.start').at(-1).parentId, 'helper-card');
  await driver.answer(card.requestId, { option: 'allow' });
  assert.equal(writes.at(-1).params.threadId, 'child-thread');
  assert.equal(writes.at(-1).params.event.id, 'review-1');
});


test('native Codex setup survives the discovery timeout while reads still time out', async t => {
  let receive;
  const pipe = { onData(fn) { receive = fn; }, onExit() {}, write() {}, end() {}, kill() {} };
  const server = new CodexServer('unused', {}, () => {},
    { hasProc: () => true, procPipe: () => pipe }, '/unused', true);
  await server.ensure();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
    let settled = false;
    const setup = server.call(method, {}).then(r => { settled = true; return r; });
    t.mock.timers.tick(5001);
    await Promise.resolve();
    assert.equal(settled, false, `${method} must outlive discovery reads`);
    receive(JSON.stringify({ id: method === 'thread/start' ? 1 : method === 'thread/resume' ? 2 : 3, result: { thread: { id: 'ready' } } }) + '\n');
    assert.equal((await setup).result.thread.id, 'ready');
  }
  const read = server.call('thread/loaded/list', {});
  t.mock.timers.tick(5001);
  assert.match((await read).error.message, /timed out/);
  const hung = server.call('thread/start', {});
  t.mock.timers.tick(90_001);
  assert.match((await hung).error.message, /timed out/);
});

test('a message that a full Codex refuses goes out again, and only a refused one', async () => {
  const sent = [];
  let receive, answer;
  const pipe = { onData(fn) { receive = fn; }, onExit() {}, end() {}, kill() {},
    write(data) { const m = JSON.parse(data); sent.push(m); queueMicrotask(() => receive(`${JSON.stringify({ id: m.id, ...answer(sent.length) })}\n`)); } };
  const server = new CodexServer('unused', {}, () => {}, { hasProc: () => true, procPipe: () => pipe }, '/unused', true);
  await server.ensure();
  sent.length = 0;
  const full = { error: { code: -32001, message: 'Server overloaded; retry later.' } };
  let confirmed = 0;
  answer = (n) => n < 3 ? full : { result: { turn: { id: 'once' } } };
  const res = await server.call('turn/start', { text: 'hello' }, undefined, () => { confirmed += 1; });
  assert.equal(res.result.turn.id, 'once');
  assert.deepEqual(sent.map((m) => m.params), Array(3).fill({ text: 'hello' }));
  assert.equal(confirmed, 1);
  sent.length = 0;
  answer = () => full;
  assert.equal((await server.call('turn/start', {}, 200)).error.code, -32001, 'a Codex that stays full says so');
  sent.length = 0;
  answer = () => ({ error: { message: 'thread not found' } });
  await server.call('turn/start', {});
  assert.equal(sent.length, 1);
});

test("Helm's own Codex gives up on opening a chat that never answers", async t => {
  const pipe = { onData() {}, onExit() {}, write() {}, end() {}, kill() {} };
  const server = new CodexServer('unused', {}, () => {}, { hasProc: () => true, procPipe: () => pipe });
  await server.ensure();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const method of ['thread/start', 'thread/resume', 'thread/fork']) {
    const hung = server.call(method, {});
    t.mock.timers.tick(90_001);
    assert.equal((await hung).error.message, `Codex ${method} timed out`);
  }
});

test("Helm restarts its own Codex only when a message and a check both go unanswered", async t => {
  for (const answersCheck of [false, true]) {
    const kills = [];
    let receive;
    const pipe = {
      onData(cb) { receive = cb; }, onExit() {}, end() {}, kill(signal) { kills.push(signal); },
      write(data) {
        const request = JSON.parse(data);
        if (answersCheck && request.method === 'thread/loaded/list') queueMicrotask(() => receive(`${JSON.stringify({ id: request.id, result: { data: [] } })}\n`));
      },
    };
    const server = new CodexServer('unused', {}, () => {}, { hasProc: () => true, procPipe: () => pipe });
    await server.ensure();
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const sent = server.call('turn/start', {});
    t.mock.timers.tick(60_001);
    assert.equal((await sent).error.deliveryUncertain, true);
    t.mock.timers.tick(15_001);
    await new Promise(setImmediate);
    assert.deepEqual(kills, answersCheck ? [] : ['SIGKILL']);
    t.mock.timers.reset();
  }
});
