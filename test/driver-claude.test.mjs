import { test } from 'node:test';
import { MADE_WAY_NOTE } from '../packages/protocol/brief.js';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fakeCli, collect } from './helpers.mjs';
import { ClaudeDriver, taskNotices } from '../packages/connect/src/drivers/claude.js';

const make = (name, opts = {}) => {
  const fake = fakeCli('claude', name);
  const driver = new ClaudeDriver({
    cmd: fake.cmd, env: { CLAUDE_CONFIG_DIR: '/tmp/helm-test-claude-home' }, args: [],
    cwd: fake.dir, mode: 'default', ...opts,
  });
  return { fake, driver, log: collect(driver) };
};

for (const count of [1, 2]) test(`a Claude refusal before the echo handles ${count} outstanding numbered sends`, async t => {
  const { fake, driver, log } = make('plain', { deliveryMode: () => true });
  const script = join(fake.dir, 'refuse.mjs');
  writeFileSync(script, `import { createInterface } from 'node:readline';
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'refusal' }));
    let seen = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const message = JSON.parse(line);
      if (message.type !== 'user' || ++seen !== ${count}) continue;
      console.log(JSON.stringify({ type: 'result', is_error: true, errors: ['This request was refused.'] }));
      if (seen === 2) console.log(JSON.stringify({ ...message, isReplay: true }));
    }`);
  writeFileSync(fake.cmd, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.302; exit; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  for (let n = 0; n < count; n++) await driver.send('This request', { inputId: `message-${n}` });
  await log.until(e => e.type === (count === 2 ? 'turn.start' : 'turn.done'));
  assert.deepEqual(log.of('input.failed').map(e => [e.inputId, e.error, e.deliveryUncertain]),
    Array.from({ length: count }, (_, n) => [`message-${n}`, 'This request was refused.', count > 1]));
  assert.deepEqual(log.of('input.consumed'), []);
  if (count === 2) assert.equal(log.of('turn.start')[0].inputId, 'message-1', 'a later echo still has its own numbered input');
});

test('Claude finishes a failed process start and permits a later retry', { timeout: 5000 }, async () => {
  const { fake, driver, log } = make('plain');
  const script = readFileSync(fake.cmd, 'utf8');
  rmSync(fake.cmd);
  try {
    assert.deepEqual(await driver.availableCommands(), []);
    assert.equal(driver.status, 'exited');
    writeFileSync(fake.cmd, script, { mode: 0o755 });
    await driver.send('hello');
    await log.until(e => e.type === 'turn.done');
    assert.equal(driver.status, 'idle');
  } finally { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); }
});

test('a closed Claude input pipe reports an error without crashing Helm', { timeout: 10000 }, async t => {
  const { fake, driver, log } = make('plain');
  const script = join(fake.dir, 'closed-input.mjs');
  writeFileSync(script, `import { closeSync } from 'node:fs';
    closeSync(0);
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'closed-input' }));
    setInterval(() => {}, 1000);
  `);
  writeFileSync(fake.cmd, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.302; exit; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  const initialized = new Promise(resolve => driver.once('init', resolve));
  await driver.start();
  await initialized;
  await driver.send('hello');
  const error = await log.until(e => e.type === 'error' && e.kind === 'input');
  assert.match(error.message, /EPIPE/);
});

test('Claude exits even while a child command keeps its output pipes open', { timeout: 5000 }, async t => {
  const { fake, driver, log } = make('plain');
  const script = join(fake.dir, 'parent-exit.mjs');
  const pidFile = join(fake.dir, 'grandchild.pid');
  writeFileSync(script, `import { spawn } from 'node:child_process';
    import { writeFileSync } from 'node:fs';
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'inherit'] });
    writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'parent-exit' }));
    process.exit(0);
  `);
  writeFileSync(fake.cmd, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 2.1.302; exit; fi\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)}\n`);
  t.after(async () => {
    try { process.kill(Number(readFileSync(pidFile, 'utf8')), 'SIGTERM'); } catch { /* already gone */ }
    await driver.kill(); rmSync(fake.dir, { recursive: true, force: true });
  });
  await driver.start();
  await log.until(e => e.type === 'status' && e.status === 'exited');
  assert.doesNotThrow(() => process.kill(Number(readFileSync(pidFile, 'utf8')), 0));
});

test('Claude starts one process when startup and the first send overlap', async () => {
  let opened = 0, exited;
  const writes = [];
  const pipe = { onData() {}, onExit(fn) { exited = fn; },
    write(raw) { writes.push(JSON.parse(raw)); },
    end() { exited({ code: 0 }); }, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', procId: 'hosted', procHost: {
    hasProc: () => false, openProc: async () => { opened++; }, procPipe: () => pipe,
  } });
  try {
    await Promise.all([driver.start(), driver.start(), driver.send('hello')]);
    assert.equal(opened, 1);
    assert.equal(writes.filter(m => m.type === 'control_request').length, 1);
    assert.equal(writes.filter(m => m.type === 'user').length, 1);
  } finally { await driver.kill(); }
});

/** A hosted Claude pipe that answers only what the test sends. */
function hostedClaude() {
  let receive, exited;
  const writes = [];
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; },
    write(raw) { writes.push(JSON.parse(raw)); }, end() { exited({ code: 0 }); },
    detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', procId: 'hosted', procHost: {
    hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  const send = message => receive(JSON.stringify(message) + '\n');
  const answerInitialize = response => send({ type: 'control_response', response: { subtype: 'success',
    request_id: writes.find(w => w.request?.subtype === 'initialize').request_id, response } });
  return { driver, writes, send, answerInitialize };
}

const LISTED = [{ name: 'compact', description: 'Clear history but keep a summary' }, { name: 'full-send', description: 'Finish a change alone' }];

test('Claude lists its commands before the first message', { timeout: 5000 }, async t => {
  // A new Claude sends `init` only with the first message. Its answer to
  // `initialize` is the list a chat opened on a phone can show at once.
  const { driver, writes, send, answerInitialize } = hostedClaude();
  t.after(() => driver.kill());
  const listed = driver.availableCommands();
  await new Promise(setImmediate);
  assert.ok(writes.some(w => w.request?.subtype === 'initialize'));
  answerInitialize({ commands: [...LISTED, { description: 'no name' }] });
  assert.deepEqual(await listed, LISTED.map(c => ({ ...c, source: 'Claude' })));
  // The names `init` sends later keep what each one does.
  send({ type: 'system', subtype: 'init', session_id: 's', slash_commands: ['compact', 'new-one'] });
  assert.deepEqual(await driver.availableCommands(), [
    { name: 'compact', description: 'Clear history but keep a summary', source: 'Claude' },
    { name: 'new-one', source: 'Claude' },
  ]);
});

async function modelControl(t, version = '2.1.302') {
  let receive, exited;
  const writes = [];
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; },
    write(raw) { writes.push(JSON.parse(raw)); }, end() { exited({ code: 0 }); },
    detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', model: 'opus',
    engineSessionId: 'existing-conversation', procId: 'hosted', procHost: {
      hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  await driver.start();
  t.after(() => driver.kill());
  // Helm registers its hooks first, and Claude answers with its version.
  const init = writes.shift();
  assert.equal(init.request.subtype, 'initialize');
  assert.deepEqual(init.request.hooks, { PreModelSwitch: [{ hookCallbackIds: ['helm-model-switch'] }] });
  receive(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: init.request_id,
    response: { claude_code_version: version } } }) + '\n');
  await new Promise(setImmediate);
  return { driver, writes, exit: () => exited({ code: 0 }),
    send: message => receive(JSON.stringify(message) + '\n'),
    reply: response => receive(JSON.stringify({ type: 'control_response',
      response: { ...response, request_id: writes.findLast(w => w.type === 'control_request').request_id } }) + '\n') };
}

test('answering one Claude approval keeps the next question blocked', async t => {
  const { driver, reply } = await modelControl(t);
  driver.push('permission.request', { requestId: 'permission', kind: 'permission', raw: { input: {} } });
  driver.push('permission.request', { requestId: 'question', kind: 'question', raw: { input: {} } });
  driver.push('status', { status: 'blocked' });
  const before = driver.mode;
  const rejected = driver.setMode('bypassPermissions');
  assert.equal(driver.pending.size, 2);
  await assert.rejects(driver.setMode('auto'), /Wait for Claude/);
  reply({ subtype: 'error' });
  await assert.rejects(rejected, /did not confirm/);
  assert.equal(driver.mode, before);
  assert.equal(driver.pending.size, 2);
  const change = driver.setMode('bypassPermissions');
  reply({ subtype: 'success' });
  await change;
  assert.equal(driver.pending.size, 1);
  assert.ok(driver.pending.has('question'));
  assert.equal(driver.status, 'blocked');
  await driver.answer('question', { option: 'allow', answers: { Continue: 'Yes' } });
  assert.equal(driver.status, 'working');
});

test('Claude releases control timers after replies and exit', async t => {
  const { driver, reply, exit } = await modelControl(t);
  const timers = new Set();
  t.mock.method(globalThis, 'setTimeout', () => {
    const timer = { unref() {} }; timers.add(timer); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => timers.delete(timer));
  const selected = driver.setModel('sonnet');
  assert.equal(timers.size, 1);
  reply({ subtype: 'success' });
  await selected;
  assert.equal(timers.size, 0);
  const changing = driver.setModel('opus');
  assert.equal(timers.size, 1);
  exit();
  await assert.rejects(changing, /exited/);
  assert.equal(timers.size, 0);
});

/** What Claude Code 2.1.302 sent for a switch in a real run against a stand-in API. */
const switchHook = (over = {}) => ({ type: 'control_request', request_id: 'hook-1', request: { subtype: 'hook_callback',
  callback_id: 'helm-model-switch', input: { hook_event_name: 'PreModelSwitch', from_model: 'claude-opus-5-5',
    to_model: 'claude-sonnet-5-5', requested_model: 'sonnet', source: 'sdk', context_tokens: 300008,
    prompt_cache_warm: true, cache_ttl: '5m', estimated_cache_write_usd: 0.75, pricing: 'catalog', ...over } } });

test('a Claude chat fails rather than run under the daemon when the process host cannot hold it', async () => {
  for (const host of [
    { hasProc: () => false, openProc: async () => { throw new Error('host down'); }, procPipe: () => null },
    { hasProc: () => false, openProc: async () => ({}), procPipe: () => null },
  ]) {
    const { fake, driver } = make('plain', { procHost: host, procId: 'hosted' });
    try {
      await assert.rejects(driver.start());
      assert.deepEqual(fake.stdinLines(), [], 'no Claude may start under the daemon');
    } finally { rmSync(fake.dir, { recursive: true, force: true }); }
  }
});

test('a model the owner picked over a warm cache waits for the owner, with Claude\'s own figures', async t => {
  const { driver, writes, send, reply } = await modelControl(t);
  assert.equal(driver.modelSwitchSignal, true);
  const pending = driver.setModel('sonnet', { ask: true });
  send(switchHook());
  const answer = writes.at(-1);
  assert.equal(answer.response.request_id, 'hook-1');
  assert.equal(answer.response.response.hookSpecificOutput.permissionDecision, 'deny');
  reply({ subtype: 'error', error: 'Model switch blocked by a PreModelSwitch hook: Helm is asking', error_code: 'blocked_by_hook' });
  assert.deepEqual(await pending, { ask: { tokens: 300008, costUsd: 0.75, ttl: '5m' } });
  assert.equal(driver.model, 'opus');
});

test('a cold cache, a small one, or a confirmed pick switches without a question', async t => {
  for (const [over, ask] of [[{ prompt_cache_warm: false, estimated_cache_write_usd: 0 }, true],
    [{ context_tokens: 20_000 }, true], [{}, false]]) {
    const { driver, writes, send, reply } = await modelControl(t);
    const pending = driver.setModel('sonnet', { ask });
    send(switchHook(over));
    assert.deepEqual(writes.at(-1).response.response, {}, 'Claude goes on as it decides');
    reply({ subtype: 'success' });
    assert.deepEqual(await pending, {});
    assert.equal(driver.model, 'sonnet');
  }
});

test('only a Claude known to run the switch hook is trusted to price it, and only while it runs', async t => {
  const old = await modelControl(t, '2.1.299');
  assert.equal(old.driver.modelSwitchSignal, false);
  const now = await modelControl(t);
  const said = [];
  now.driver.on('init', info => said.push(info.modelSwitchSignal));
  now.send({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5' });
  now.exit();
  assert.equal(now.driver.modelSwitchSignal, false);
  assert.deepEqual(said, [true, false]);
});

test('Claude model changes keep the conversation and wait for the provider acknowledgment', async t => {
  const { driver, writes, reply } = await modelControl(t);
  const pending = driver.setModel('sonnet');
  assert.equal(driver.model, 'opus');
  assert.deepEqual(writes[0].request, { subtype: 'set_model', model: 'sonnet' });
  reply({ subtype: 'success' });
  await pending;
  assert.equal(driver.model, 'sonnet');
  assert.equal(driver.engineSessionId, 'existing-conversation');
  assert.equal(writes.length, 1, 'changing model neither resends the conversation nor restarts it');
});

test('a rejected Claude model leaves the previous model and conversation usable', async t => {
  const { driver, reply } = await modelControl(t);
  const pending = driver.setModel('unavailable-model');
  reply({ subtype: 'error', error: 'This model is not available on your account.' });
  await assert.rejects(pending, /not available/);
  assert.equal(driver.model, 'opus');
  const retry = driver.setModel('sonnet');
  reply({ subtype: 'success' });
  await retry;
  assert.equal(driver.model, 'sonnet');
});

test('a missing Claude model acknowledgment is a failure and never a selected model', async t => {
  const { driver } = await modelControl(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = driver.setModel('sonnet');
  t.mock.timers.tick(15_001);
  await assert.rejects(pending, /did not confirm/);
  assert.equal(driver.model, 'opus');
});

test('argv: headless flags, the account home, and a session id to resume later', () => {
  const d = new ClaudeDriver({ cmd: 'claude', env: { CLAUDE_CONFIG_DIR: '~/.claude-personal' }, args: ['--model', 'claude-fable-5-1'], cwd: '/x', model: 'opus', effort: 'high', mode: 'acceptEdits' });
  const a = d.args;
  assert.equal(a[0], '--model'); // the alias's own arguments come first...
  assert.ok(a.includes('--include-partial-messages') && a.includes('--replay-user-messages'));
  assert.deepEqual(a.slice(a.indexOf('--permission-prompt-tool'), a.indexOf('--permission-prompt-tool') + 2), ['--permission-prompt-tool', 'stdio']);
  assert.deepEqual(a.slice(a.indexOf('--permission-mode'), a.indexOf('--permission-mode') + 2), ['--permission-mode', 'acceptEdits']);
  assert.equal(a[a.lastIndexOf('--model') + 1], 'opus'); // ...and the app's choice wins
  assert.ok(a.includes('--effort') && a[a.indexOf('--effort') + 1] === 'high');
  assert.match(a[a.length - 1], /^--session-id=[0-9a-f-]{36}$/);
  assert.equal(d.env.CLAUDE_CONFIG_DIR, '~/.claude-personal');

  const r = new ClaudeDriver({ cmd: 'claude', env: {}, cwd: '/x', mode: 'default', engineSessionId: 'abc' });
  assert.equal(r.args[r.args.length - 1], '--resume=abc');
  assert.ok(r.args.includes('manual')); // the CLI's name for the default mode
});

test('user chats and helpers both use an interactive client entrypoint, never an SDK one', () => {
  for (const engineSessionId of [null, 'existing-conversation']) {
    const env = { CLAUDE_CONFIG_DIR: '/account', CLAUDE_CODE_ENTRYPOINT: 'sdk-py' };
    const user = new ClaudeDriver({ cmd: 'claude', env, cwd: '/project', engineSessionId });
    const child = new ClaudeDriver({ cmd: 'claude', env, cwd: '/project', engineSessionId, delegated: true });
    assert.equal(user.env.CLAUDE_CODE_ENTRYPOINT, 'claude-vscode');
    assert.equal(child.env.CLAUDE_CODE_ENTRYPOINT, 'claude-vscode');
    assert.equal(user.env.CLAUDE_CONFIG_DIR, '/account');
    assert.equal(user.cwd, '/project');
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, 'sdk-py', 'do not change the shared account environment');
  }
});

test("Claude's own helpers keep their saved context for an hour, unless the account decides or pays per token", () => {
  const sub = new ClaudeDriver({ cmd: 'claude', env: { CLAUDE_CONFIG_DIR: '/account' }, cwd: '/project' });
  assert.equal(sub.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, '1h');
  const own = new ClaudeDriver({ cmd: 'claude', env: { CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL: '5m' }, cwd: '/project' });
  assert.equal(own.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, '5m');
  const forced = new ClaudeDriver({ cmd: 'claude', env: { FORCE_PROMPT_CACHING_5M: '1' }, cwd: '/project' });
  assert.equal(forced.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined);
  const key = new ClaudeDriver({ cmd: 'claude', env: { ANTHROPIC_API_KEY: 'sk-test' }, cwd: '/project' });
  assert.equal(key.env.CLAUDE_CODE_SUBAGENT_PROMPT_CACHE_TTL, undefined);
});

test('hosted Claude receives the project directory and interactive history entrypoint', async t => {
  const fake = fakeCli('claude', 'plain');
  let opened, exited;
  const pipe = { onData() {}, onExit(callback) { exited = callback; }, write() {},
    end() { exited?.({ code: 0 }); }, kill() { exited?.({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: fake.cmd, env: { CLAUDE_CONFIG_DIR: '/account' },
    cwd: fake.dir, procId: 'new-chat', procHost: {
      hasProc: () => false,
      openProc: async (id, spec) => { opened = spec; },
      procPipe: () => pipe,
    } });
  t.after(async () => { await driver.kill(); rmSync(fake.dir, { recursive: true, force: true }); });
  await driver.start();
  assert.equal(opened.cwd, fake.dir);
  assert.equal(opened.env.CLAUDE_CONFIG_DIR, '/account');
  assert.equal(opened.env.CLAUDE_CODE_ENTRYPOINT, 'claude-vscode');
  assert.ok(opened.args.includes('-p'), 'preserve the streaming chat protocol');
});

test('effort switches on the live Claude pipe without restarting or replaying the conversation', async t => {
  const { driver, writes, reply } = await modelControl(t);
  driver.effort = 'high';
  const pending = driver.setEffort('medium');
  assert.equal(driver.effort, 'high');
  assert.deepEqual(writes.at(-1).request, { subtype: 'apply_flag_settings', settings: { effortLevel: 'medium' } });
  reply({ subtype: 'success' });
  await pending;
  assert.equal(driver.effort, 'medium');
  assert.equal(driver.engineSessionId, 'existing-conversation');
  await driver.send('continue');
  assert.equal(writes.length, 2, 'the same pipe receives the next message');
  assert.equal(writes[1].type, 'user');
});

test('a rejected or unacknowledged effort keeps the live Claude conversation and old effort', async t => {
  const { driver, reply } = await modelControl(t);
  driver.effort = 'high';
  const rejected = driver.setEffort('max');
  reply({ subtype: 'error', error: 'Effort is not available on this model.' });
  await assert.rejects(rejected, /not available/);
  assert.equal(driver.effort, 'high');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = driver.setEffort('low');
  t.mock.timers.tick(15_001);
  await assert.rejects(pending, /did not confirm/);
  assert.equal(driver.effort, 'high');
});

test('default effort clears the live override and invalid effort never reaches Claude', async t => {
  const { driver, writes, reply } = await modelControl(t);
  const pending = driver.setEffort('auto');
  assert.deepEqual(writes.at(-1).request.settings, { effortLevel: null });
  reply({ subtype: 'success' });
  await pending;
  assert.equal(driver.effort, null);
  await assert.rejects(driver.setEffort('invalid'), /invalid/);
  assert.equal(writes.length, 1);
});

test('a Claude exit rejects a pending setting change immediately', async t => {
  const { driver } = await modelControl(t);
  const pending = driver.setEffort('medium');
  const rejected = assert.rejects(pending, /exited before confirming/);
  await driver.kill();
  await rejected;
  assert.equal(driver.effort, null);
});

test('plain: text streams in as deltas, then the turn completes with its cost', async () => {
  const { driver, log } = make('plain');
  await driver.send('Reply with exactly the words: hello from helm');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  // The CLI's figure is a running total; Sessions turns it into the turn's.
  assert.equal(done.costTotalUsd, 0.016515);
  const turn = log.of('turn.start')[0];
  assert.equal(turn.text, 'Reply with exactly the words: hello from helm');
  const text = log.of('item.start').find((e) => e.kind === 'text');
  assert.ok(text, 'a text item started');
  assert.equal(log.of('item.delta').filter((e) => e.id === text.id).map((e) => e.text).join(''), 'hello from helm');
  assert.ok(log.of('item.start').some((e) => e.kind === 'thinking'));
  assert.ok(log.of('limits').length, 'rate limit snapshot forwarded');
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
  const commands = await driver.availableCommands();
  assert.ok(commands.some((command) => command.name === 'compact'));
  assert.ok(commands.some((command) => command.name === 'code-review'));
  await driver.kill();
  assert.equal(log.of('status').pop().status, 'exited');
});

test('a wake-up the CLI starts by itself is a turn of its own, not the last one closing again', async () => {
  // Background tasks finishing make Claude answer with no message from us.
  // Folded into the last turn, each one closed that turn again.
  const { driver, log } = make('wake');
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done' && String(e.turnId).startsWith('wake-') && log.of('turn.done').length === 3);
  const starts = log.of('turn.start');
  const dones = log.of('turn.done');
  assert.equal(starts.length, 3);
  assert.equal(starts[0].text, 'Reply with exactly the words: hello from helm');
  assert.ok(starts.slice(1).every((e) => e.wake === true && e.text === '' && e.turnId.startsWith('wake-')));
  // The chat says what woke the agent, in the CLI's own words.
  assert.deepEqual(starts[1].cause, [{ summary: 'Background command "Run the lint check" completed (exit code 0)', status: 'completed' }]);
  assert.equal(starts[2].cause, undefined, 'a notice with no summary adds nothing');
  // The last result is said twice; the second opens no turn and closes nothing.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(log.of('turn.start').length, 3);
  assert.equal(log.of('turn.done').length, 3);
  assert.deepEqual(dones.map((e) => e.turnId), starts.map((e) => e.turnId), 'every turn closes exactly once');
  const wakeText = log.of('item.start').find((e) => e.kind === 'text' && e.turnId === starts[1].turnId);
  assert.ok(wakeText, "the wake-up's words belong to the wake-up");
  assert.equal(log.of('item.delta').filter((e) => e.id === wakeText.id).map((e) => e.text).join(''), 'background check is clean');
  await driver.kill();
});

test('a wake-up step that never streamed still opens, once', async (t) => {
  // Wake-up turns can come with no stream events at all. The step then only
  // ended, never started, so agent messages waited for the whole wake-up.
  const { driver, log } = make('wake-tool');
  t.after(() => driver.kill());
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done' && String(e.turnId).startsWith('wake-'));
  const starts = log.of('item.start').filter((e) => e.id === 'toolu_wake_bash');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].parentId, undefined);
  assert.equal(starts[0].kind, 'tool');
  assert.ok(starts[0].turnId.startsWith('wake-'));
  const order = log.events.filter((e) => e.id === 'toolu_wake_bash').map((e) => e.type);
  assert.equal(order[0], 'item.start', 'the step opens before it ends');
});

test('a streamed tool step opens once, not again from its full message', async (t) => {
  const { driver, log } = make('tool', { mode: 'auto' });
  t.after(() => driver.kill());
  await driver.send('Use the Bash tool…');
  await log.until((e) => e.type === 'turn.done');
  const top = log.of('item.start').filter((e) => !e.parentId && e.kind === 'tool');
  assert.ok(top.length > 0);
  assert.equal(new Set(top.map((e) => e.id)).size, top.length);
});

test('a task notice the CLI replays is a wake-up, never a message from the owner', async () => {
  // Background news queued behind the owner's message comes back marked as a
  // replay. Read as a sent message, the chat showed the raw notice as the
  // owner's own words.
  const { driver, log } = make('wake-replay');
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done' && log.of('turn.done').length === 3);
  const starts = log.of('turn.start');
  assert.equal(starts.filter((e) => /task-notification/.test(e.text)).length, 0);
  assert.equal(starts[1].wake, true);
  // The CLI escapes these words only here. Read as they are, one command showed twice.
  assert.equal(taskNotices('<task-notification><summary>"ship 2&gt;&amp;1" ended</summary></task-notification>')[0].summary, '"ship 2>&1" ended');
  assert.deepEqual(starts[1].cause, [{ summary: 'Background command "Run the lint check" completed (exit code 0)', status: 'completed' }]);
  await driver.kill();
});

test('a wake-up turn reads as working until it finishes, not done', async (t) => {
  // A background subagent finishing makes Claude start a turn by itself.
  // The last turn just said idle; without a status of its own the chat
  // read "done" for the whole wake-up while Claude ran tools.
  const { driver, log } = make('wake');
  t.after(() => driver.kill());
  await driver.send('Reply with exactly the words: hello from helm');
  await log.until((e) => e.type === 'turn.done' && log.of('turn.done').length === 3);
  const seq = log.events.filter((e) => e.type === 'status' || e.type === 'turn.start' || e.type === 'turn.done')
    .map((e) => e.type === 'status' ? e.status : e.type);
  assert.deepEqual(seq, [
    'working', 'turn.start', 'turn.done', 'idle',
    'turn.start', 'working', 'turn.done', 'idle',
    'turn.start', 'working', 'turn.done', 'idle',
  ]);
});

test('a resumed Claude that reports a stale task first leaves the new message working', async (t) => {
  // A chat resumed after its folder came back: Claude reported a background
  // command that ended while it was away, with an empty result, before it
  // read the message. That result closed the message's turn, so the chat
  // read "done" for the whole reply.
  const { driver, log } = make('resume-stale-result');
  t.after(() => driver.kill());
  await driver.send('Reply with exactly the words: hello from helm');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.turnId, log.of('turn.start')[0].turnId);
  assert.equal(done.costTotalUsd, 0.016515);
  const seq = log.events.filter((e) => e.type === 'status' || e.type === 'turn.start' || e.type === 'turn.done')
    .map((e) => e.type === 'status' ? e.status : e.type);
  assert.deepEqual(seq, ['working', 'turn.start', 'turn.done', 'idle']);
});

test('delegated Claude tasks cannot enter a plan approval workflow', () => {
  const { driver } = make('plain', { mode: 'bypassPermissions', delegated: true });
  const flag = driver.args.indexOf('--disallowedTools');
  assert.ok(flag >= 0);
  assert.equal(driver.args[flag + 1], 'EnterPlanMode,ExitPlanMode');
});

test('Helm-managed Claude threads keep native subagents on start and resume', () => {
  for (const engineSessionId of [undefined, 'abc']) {
    const { driver } = make('plain', { engineSessionId, instructions: 'Use Helm' });
    assert.equal(driver.args[driver.args.indexOf('--disallowedTools') + 1], 'EnterPlanMode,ExitPlanMode');
    assert.equal(driver.args[driver.args.indexOf('--append-system-prompt') + 1], 'Use Helm');
    if (engineSessionId) assert.ok(driver.args.includes('--resume=abc'));
  }
});

test('reattaching Claude restores its active text block and completes the original turn', async () => {
  let receive;
  const pipe = { onData: (cb) => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', {
    procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => 'original-turn',
    resumeEvents: () => [{ type: 'item.start', id: 'message-1#0', kind: 'text', turnId: 'original-turn' }],
  });
  await driver.start();
  receive(JSON.stringify({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'continued' } } }) + '\n');
  receive(JSON.stringify({ type: 'result', is_error: false, total_cost_usd: 0 }) + '\n');
  receive(JSON.stringify({ type: 'prompt_suggestion', suggestion: 'Run the tests' }) + '\n');
  assert.equal(log.of('turn.suggestion')[0].turnId, 'original-turn');
  assert.equal(log.of('turn.suggestion')[0].text, 'Run the tests');
  assert.equal(log.of('item.delta')[0].id, 'message-1#0');
  assert.equal(log.of('item.delta')[0].text, 'continued');
  assert.equal(log.of('turn.done')[0].turnId, 'original-turn');
  assert.equal(log.of('turn.done')[0].status, 'ok');
  await driver.suspend();
});

test('a Claude question remains answerable after the daemon is replaced', async () => {
  const writes = [];
  const pipe = { onData: () => {}, onExit: () => {}, detach: () => {}, write: (data) => writes.push(JSON.parse(data)) };
  const { driver } = make('plain', {
    procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => 'original-turn', pendingEvents: () => [{
      requestId: 'question-before-update', kind: 'question', raw: { input: { questions: [{ question: 'Continue?' }] } },
    }],
  });
  await driver.start();
  assert.equal(driver.status, 'blocked');
  await driver.answer('question-before-update', { option: 'allow', answers: { 'Continue?': 'Yes' } });
  const answer = writes.find((w) => w.type === 'control_response');
  assert.equal(answer.response.request_id, 'question-before-update');
  assert.equal(answer.response.response.updatedInput.answers['Continue?'], 'Yes');
  await driver.suspend();
});

test('reattaching Claude restores a background task and routes its completion without a repeated tool id', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [{ type: 'item.update', id: 'spawn-card', agent: { id: 'background-task', status: 'running' } }] });
  await driver.start();
  assert.equal(log.of('subagent.status').at(-1).status, 'working');
  receive(JSON.stringify({ type: 'system', subtype: 'task_notification', task_id: 'background-task', status: 'completed', summary: 'Ready' }) + '\n');
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [['spawn-card', 'working'], ['spawn-card', 'idle']]);
  await driver.suspend();
});

test('a lost "ended" message does not leave a Claude chat at work: its own list of background work decides', async () => {
  let receive;
  const pipe = { write: () => {}, onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, claudeCommands: [['lost', 'toolu_lost'], ['live', 'toolu_live']], resumeEvents: () => [
      { type: 'item.update', id: 'toolu_helper', agent: { id: 'agent-lost', status: 'running', type: 'local_agent' } },
    ] });
  let saved;
  driver.on('background', (_on, commands) => { saved = commands; });
  await driver.start();
  assert.equal(driver.backgroundTasks, 3);
  const frame = (m) => receive(JSON.stringify(m) + '\n');
  const list = (...ids) => frame({ type: 'system', subtype: 'background_tasks_changed', tasks: ids.map(id => ({ task_id: id, task_type: 'local_bash', description: id })) });
  // Claude answers a reconnect with the list, between turns.
  list('live');
  assert.equal(driver.backgroundTasks, 1);
  assert.deepEqual(saved, [['live', 'toolu_live']], 'the next restart must not bring the lost one back');
  assert.equal(log.of('subagent.status').findLast(e => e.id === 'toolu_helper')?.status, 'idle');

  // In a turn, the command it waits for is not on the list: keep it until the turn ends.
  frame({ type: 'user', isReplay: true, uuid: 'u1', message: { role: 'user', content: 'go' } });
  frame({ type: 'system', subtype: 'task_started', task_id: 'front', tool_use_id: 'toolu_front', task_type: 'local_bash' });
  list('live');
  assert.equal(driver.backgroundTasks, 2);
  frame({ type: 'result', subtype: 'success', is_error: false, result: 'ok' });
  assert.equal(driver.backgroundTasks, 1);
  list();
  assert.equal(driver.backgroundCommands, false);
  // A lost "started" message: the list still shows the work.
  list('unseen');
  assert.equal(driver.backgroundCommands, true);
  await driver.suspend();
});

test('a background helper at work does not make an idle Claude chat busy, and a restart keeps Send now', async () => {
  let receive;
  const pipe = { write: () => {}, onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, claudeCapabilities: ['interrupt_send_now_v1'], resumeEvents: () => [] });
  await driver.start();
  assert.equal(driver.steersNow, true);
  const frame = (m) => receive(JSON.stringify(m) + '\n');
  const helper = { parent_tool_use_id: 'toolu_spawn' };
  frame({ type: 'assistant', ...helper, message: { content: [{ type: 'tool_use', id: 'toolu_wait', name: 'Bash', input: { command: 'sleep 400' } }] } });
  frame({ type: 'system', subtype: 'task_started', task_id: 'wait', tool_use_id: 'toolu_wait', task_type: 'local_bash' });
  frame({ type: 'system', subtype: 'task_notification', task_id: 'wait', tool_use_id: 'toolu_wait', status: 'completed', summary: 'sleep 400' });
  frame({ type: 'user', ...helper, message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_wait', content: 'ok' }] } });
  assert.equal(log.of('item.start').find(e => e.id === 'toolu_wait').parentId, 'toolu_spawn');
  assert.deepEqual(log.of('turn.start'), []);
  assert.equal(driver.status, 'idle');

  // The helper's report does wake Claude, and only that is the reason.
  frame({ type: 'system', subtype: 'task_notification', task_id: 'agent', tool_use_id: 'toolu_spawn', status: 'completed', summary: 'Site is live' });
  frame({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'It is live.' }] } });
  const [wake] = log.of('turn.start');
  assert.equal(wake.wake, true);
  assert.deepEqual(wake.cause.map(c => c.summary), ['Site is live']);
  await driver.suspend();
});

test('a Claude helper woken by SendMessage clears its first card when it ends, also after TaskStop and a reattach', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify({ type: 'system', ...m }) + '\n');
  frame({ subtype: 'task_started', task_id: 'agent-7', tool_use_id: 'toolu_spawn', task_type: 'local_agent' });
  frame({ subtype: 'task_started', task_id: 'agent-7', tool_use_id: 'toolu_send', task_type: 'local_agent' });
  frame({ subtype: 'task_notification', task_id: 'agent-7', status: 'completed', summary: 'done' });
  const last = () => Object.fromEntries(log.of('subagent.status').map(e => [e.id, e.status]));
  assert.deepEqual(last(), { toolu_spawn: 'idle', toolu_send: 'idle' });
  // TaskStop sends no task_notification for a helper: its result ends it.
  frame({ subtype: 'task_started', task_id: 'agent-8', tool_use_id: 'toolu_eight', task_type: 'local_agent' });
  receive(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_stop', content: 'ok' }] },
    tool_use_result: { message: 'Successfully stopped task: agent-8 (batch 8)', task_id: 'agent-8', task_type: 'local_agent' } }) + '\n');
  assert.equal(last().toolu_eight, 'idle');
  assert.equal(driver.backgroundTasks, 0);
  await driver.suspend();

  // A chat saved by an older Helm: the first card was never cleared.
  const again = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe }, openTurn: () => null,
    resumeEvents: () => [
      { type: 'item.update', id: 'toolu_spawn', agent: { id: 'agent-7', status: 'running' } },
      { type: 'item.done', id: 'toolu_stop', status: 'ok', result: { message: 'Successfully stopped task: agent-7', task_id: 'agent-7' } },
      { type: 'item.update', id: 'toolu_send', agent: { id: 'agent-7', status: 'running' } },
      { type: 'item.update', id: 'toolu_send', agent: { id: 'agent-7', status: 'completed' } },
      { type: 'item.update', id: 'toolu_nine', agent: { id: 'agent-9', status: 'running' } },
      { type: 'item.update', id: 'toolu_ten', agent: { id: 'agent-10', status: 'running' } },
      { type: 'item.update', id: 'toolu_ten_send', agent: { id: 'agent-10', status: 'running' } },
    ] });
  await again.driver.start();
  assert.deepEqual(Object.fromEntries(again.log.of('subagent.status').map(e => [e.id, e.status])),
    { toolu_spawn: 'idle', toolu_nine: 'working', toolu_ten: 'idle', toolu_ten_send: 'working' });
  assert.equal(again.driver.backgroundTasks, 2);
  await again.driver.suspend();
});

test('a background shell command is not a child task, even when it fails', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify({ type: 'system', ...m }) + '\n');
  frame({ subtype: 'task_started', task_id: 'bash-1', tool_use_id: 'toolu_bash', task_type: 'local_bash', description: 'scrape' });
  frame({ subtype: 'task_progress', task_id: 'bash-1' });
  frame({ subtype: 'task_notification', task_id: 'bash-1', status: 'failed', summary: 'exit 1' });
  // A real helper agent still reports its failure.
  frame({ subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'toolu_agent', task_type: 'local_agent', description: 'look' });
  frame({ subtype: 'task_notification', task_id: 'agent-1', status: 'failed', summary: 'gave up' });
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [['toolu_agent', 'working'], ['toolu_agent', 'error']]);
  assert.equal(log.of('item.done').find(e => e.id === 'toolu_bash')?.status, 'error', 'the command itself still shows as failed');
  await driver.suspend();
});

test('Claude counts the work it left running after its turn, also across a reattach', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify({ type: 'system', ...m }) + '\n');
  frame({ subtype: 'task_started', task_id: 'bash-1', tool_use_id: 'toolu_bash', task_type: 'local_bash', description: 'checks' });
  frame({ subtype: 'task_started', task_id: 'watch-1', tool_use_id: 'toolu_watch', task_type: 'monitor', description: 'log' });
  assert.equal(driver.backgroundTasks, 2);
  assert.equal(driver.backgroundCommands, true);
  frame({ subtype: 'task_progress', task_id: 'bash-1' });
  frame({ subtype: 'task_notification', task_id: 'bash-1', status: 'completed', summary: 'exit 0' });
  assert.equal(driver.backgroundTasks, 1);
  assert.equal(driver.backgroundCommands, false, 'a passive watch alone is not work');
  frame({ subtype: 'task_notification', task_id: 'watch-1', status: 'stopped' });
  assert.equal(driver.backgroundTasks, 0);
  await driver.suspend();
  const again = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe }, openTurn: () => null,
    resumeEvents: () => [
      { type: 'item.update', id: 'toolu_a', agent: { id: 'bash-a', status: 'running', type: 'local_bash' } },
      { type: 'item.update', id: 'toolu_b', agent: { id: 'bash-b', status: 'running', type: 'local_bash' } },
      { type: 'item.update', id: 'toolu_b', agent: { id: 'bash-b', status: 'completed', type: 'local_bash' } },
    ] }).driver;
  await again.start();
  assert.equal(again.backgroundTasks, 1, 'the one still running before the restart');
  assert.equal(again.backgroundCommands, true);
  frame({ subtype: 'task_notification', task_id: 'bash-a', status: 'completed' });
  assert.equal(again.backgroundCommands, false);
  await again.suspend();

  const restored = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe }, openTurn: () => null,
    claudeCommands: [['live', 'live-tool']], resumeEvents: () => [
      { type: 'item.update', id: 'old-tool', agent: { id: 'old', status: 'running', type: 'local_bash' } },
    ] }).driver;
  await restored.start();
  assert.equal(restored.backgroundCommands, true, 'sleep started before the log tail');
  frame({ subtype: 'task_notification', task_id: 'live', status: 'completed' });
  assert.equal(restored.backgroundCommands, false, 'a start from a previous process cannot revive it');
  await restored.suspend();
});

test('reattaching Claude does not revive a background shell command as a helper', async () => {
  const pipe = { onData: () => {}, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [{ type: 'item.update', id: 'bash-card', agent: { id: 'bash-1', status: 'running', type: 'local_bash' } }] });
  await driver.start();
  assert.equal(log.of('subagent.status').length, 0);
  await driver.suspend();
});

test('passive Claude watches do not keep a finished chat working, but their tool result stays visible', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify({ type: 'system', ...m }) + '\n');
  for (const [id, fields] of Object.entries({
    artifact: { task_type: 'monitor_ws', ambient: true },
    monitor: { task_type: 'monitor_mcp' },
    housekeeping: { task_type: 'other', skip_transcript: true },
  })) {
    frame({ subtype: 'task_started', task_id: id, tool_use_id: id, ...fields });
    frame({ subtype: 'task_progress', task_id: id });
    frame({ subtype: 'task_notification', task_id: id, status: 'stopped', summary: 'Watch stopped' });
    // A late progress frame must not resurrect a stopped watch as a helper.
    frame({ subtype: 'task_progress', task_id: id });
  }
  assert.equal(driver.status, 'idle');
  assert.equal(log.of('subagent.status').length, 0);
  assert.equal(log.of('item.done').length, 3);
  assert.equal(log.of('item.update').find(e => e.id === 'artifact')?.agent.type, 'monitor_ws');
  frame({ subtype: 'task_started', task_id: 'helper', tool_use_id: 'helper', task_type: 'local_agent' });
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [['helper', 'working']]);
  await driver.suspend();
});

test('reattaching Claude keeps typed watches and legacy artifact subscriptions out of the helper team', async () => {
  let receive;
  const pipe = { onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe },
    openTurn: () => null, resumeEvents: () => [
      { type: 'item.start', id: 'artifact', kind: 'tool', name: 'Artifact' },
      { type: 'item.update', id: 'artifact', agent: { id: 'watch-old', status: 'running' } },
      { type: 'item.update', id: 'monitor', agent: { id: 'watch-new', status: 'running', type: 'monitor_mcp' } },
      { type: 'item.update', id: 'helper', agent: { id: 'agent-1', status: 'running', type: 'local_agent' } },
    ] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify({ type: 'system', ...m }) + '\n');
  frame({ subtype: 'task_started', task_id: 'watch-old', tool_use_id: 'artifact' });
  frame({ subtype: 'task_progress', task_id: 'watch-old' });
  frame({ subtype: 'task_notification', task_id: 'watch-new', status: 'failed', summary: 'Disconnected' });
  frame({ subtype: 'task_notification', task_id: 'agent-1', status: 'completed', summary: 'Done' });
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]), [['helper', 'working'], ['helper', 'idle']]);
  await driver.suspend();
});

test('tool: a Bash call becomes a tool item with streamed input and its output; a Write asks permission', async () => {
  const { driver, log, fake } = make('tool');
  await driver.send('Use the Bash tool…');
  const ask = await log.until((e) => e.type === 'permission.request');
  assert.equal(ask.kind, 'edit');
  assert.equal(ask.tool, 'Write');
  assert.equal(ask.title, 'Write out.txt');
  assert.equal(ask.detail.path, '/tmp/helm-record-9lHsJr/out.txt');
  assert.deepEqual(ask.options.map((o) => o.role), ['allow', 'allow-always', 'deny']);
  assert.equal(ask.options[1].label, 'Allow all edits this session');
  assert.equal(driver.status, 'blocked');

  const bash = log.of('item.start').find((e) => e.kind === 'tool' && e.name === 'Bash');
  assert.ok(bash.id.startsWith('toolu_'));
  const update = log.of('item.update').find((e) => e.id === bash.id && e.input);
  assert.equal(update.input.command, 'echo helm-test');
  const bashDone = log.of('item.done').find((e) => e.id === bash.id);
  assert.equal(bashDone.output, 'helm-test');
  assert.equal(bashDone.result.stdout, 'helm-test');

  await driver.answer(ask.requestId, { option: 'allow' });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.ok(log.of('permission.resolved').some((e) => e.requestId === ask.requestId && e.decision === 'allow'));
  const writeDone = log.of('item.done').find((e) => e.id === ask.itemId);
  assert.equal(writeDone.status, 'ok');

  const sent = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.deepEqual(sent, { type: 'control_response', response: { subtype: 'success', request_id: ask.requestId, response: { behavior: 'allow' } } });
  await driver.kill();
});

test('auto: Claude safety stops are denied locally instead of pinging the phone', async () => {
  const { driver, log, fake } = make('tool', { mode: 'auto' });
  await driver.send('Use the Bash tool…');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(log.of('permission.request').length, 0);
  const response = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(response.response.response.behavior, 'deny');
  assert.match(response.response.response.message, /Claude Auto safety mode/);
  await driver.kill();
});

test('bypassPermissions: Claude tool permissions are allowed locally without notification', async () => {
  const { driver, log, fake } = make('tool', { mode: 'bypassPermissions' });
  await driver.send('Use the Bash tool…');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(log.of('permission.request').length, 0);
  const response = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(response.response.response.behavior, 'allow');
  await driver.kill();
});

test('switching to bypass settles an already-open Claude permission card', async () => {
  const { driver, log, fake } = make('deny');
  await driver.send('Use the Write tool…');
  const ask = await log.until((e) => e.type === 'permission.request');
  await driver.setMode('bypassPermissions');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(driver.pending.size, 0);
  assert.ok(log.of('permission.resolved').some((e) => e.requestId === ask.requestId && e.decision === 'allow'));
  const response = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(response.response.response.behavior, 'allow');
  await driver.kill();
});

test('deny: the refusal reaches the CLI as a deny with a message', async () => {
  const { driver, log, fake } = make('deny');
  await driver.send('Use the Write tool…');
  const ask = await log.until((e) => e.type === 'permission.request');
  await driver.answer(ask.requestId, { option: 'deny', message: 'The user declined this on their phone.' });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  const writeDone = log.of('item.done').find((e) => e.id === ask.itemId);
  assert.equal(writeDone.status, 'error');
  const sent = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.deepEqual(sent.response.response, { behavior: 'deny', message: 'The user declined this on their phone.' });
  await driver.kill();
});

test('always: the CLI\'s own suggestion is echoed back so the next edit does not ask', async () => {
  const { driver, log, fake } = make('always');
  await driver.send('two writes');
  const ask = await log.until((e) => e.type === 'permission.request');
  await driver.answer(ask.requestId, { option: 'always' });
  await log.until((e) => e.type === 'turn.done');
  assert.equal(log.of('permission.request').length, 1);
  assert.equal(log.of('item.start').filter((e) => e.name === 'Write').length, 2);
  const sent = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.deepEqual(sent.response.response.updatedPermissions, [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }]);
  await driver.kill();
});

test('question: AskUserQuestion is a question card; the answer goes back as updatedInput.answers', async () => {
  const { driver, log, fake } = make('question');
  await driver.send('ask me');
  const ask = await log.until((e) => e.type === 'permission.request');
  assert.equal(ask.kind, 'question');
  assert.deepEqual(ask.options, []);
  assert.equal(ask.questions[0].question, 'Tabs or spaces?');
  assert.deepEqual(ask.questions[0].options.map((o) => o.label), ['Tabs', 'Spaces']);
  await driver.answer(ask.requestId, { option: 'allow', answers: { 'Tabs or spaces?': 'Spaces' } });
  await log.until((e) => e.type === 'turn.done');
  const sent = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(sent.response.response.behavior, 'allow');
  assert.deepEqual(sent.response.response.updatedInput.answers, { 'Tabs or spaces?': 'Spaces' });
  assert.equal(sent.response.response.updatedInput.questions.length, 1);
  const answered = log.of('item.done').find((e) => e.id === ask.itemId);
  assert.deepEqual(answered.result.answers, { 'Tabs or spaces?': 'Spaces' });
  const reply = log.of('item.start').filter((e) => e.kind === 'text').pop();
  assert.equal(log.of('item.delta').filter((e) => e.id === reply.id).map((e) => e.text).join(''), 'You chose Spaces.');
  await driver.kill();
});

test('legacy ExitPlanMode is denied locally without asking for plan approval', async () => {
  const { driver, log, fake } = make('plan');
  await driver.send('plan it');
  const write = await log.until((e) => e.type === 'permission.request' && e.kind === 'edit');
  assert.equal(log.of('permission.request').some((e) => e.kind === 'plan'), false);
  const response = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(response.response.response.behavior, 'deny');
  assert.match(response.response.response.message, /Helm does not support plan mode/);
  assert.equal(write.tool, 'Write');
  await driver.answer(write.requestId, { option: 'deny', message: 'plan only' });
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'error'); // the recording hit max turns
  await driver.kill();
});

test('interrupt: stops the turn and reports it as interrupted, not as an error', async () => {
  const { driver, log, fake } = make('interrupt');
  await driver.send('count');
  await log.until((e) => e.type === 'item.start');
  await driver.interrupt();
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'interrupted');
  assert.equal(done.error, undefined);
  const sent = fake.stdinLines().find((l) => l.type === 'control_request' && l.request.subtype !== 'initialize');
  assert.equal(sent.request.subtype, 'interrupt');
  assert.equal(sent.request.cancel_queued, true);
  await driver.kill();
});

test('the owner\'s message mid-reply stops Claude\'s step and goes at once, or moves the command to the background where Claude can', async (t) => {
  // [capabilities, stops the step]: Claude 2.1.329 in -p mode cannot move a command, so Send now stops it.
  for (const [capabilities, stops] of [[['interrupt_send_now_v1', 'background_tasks_moves_bash_v1'], false], [['interrupt_send_now_v1'], true], [[], null]]) {
    const { driver, writes, send } = await modelControl(t);
    const events = [];
    driver.on('event', (e) => events.push(e));
    send({ type: 'system', subtype: 'init', session_id: 'existing-conversation', capabilities, tools: [] });
    await driver.send('build it');
    send({ type: 'user', isReplay: true, uuid: 'turn-1', message: { role: 'user', content: [{ type: 'text', text: 'build it' }] } });
    writes.length = 0;
    assert.equal(driver.steersNow, stops !== null);
    await driver.steer('Stop and look at this', [], { inputId: 'ticket-1', clientId: 'msg-1', now: true });
    const message = writes.find((w) => w.type === 'user');
    const sendNow = writes.find((w) => w.type === 'control_request' && w.request.subtype === 'interrupt');
    if (stops === null) {
      // An older Claude reads it when the step ends.
      assert.equal(sendNow, undefined);
      assert.equal(message.message.content[0].text, 'Stop and look at this');
      // It can also cut the step short, and says so in a debug note.
      send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'existing-conversation',
        errors: ['[ede_diagnostic] result_type=user last_content_type=n/a stop_reason=null'] });
      const cut = events.find((e) => e.type === 'turn.done');
      assert.deepEqual([cut.status, cut.error], ['ok', undefined]);
      continue;
    }
    // Only a stopped step needs the note to go back to the work.
    assert.equal(message.message.content[0].text, stops ? `Stop and look at this\n\n${MADE_WAY_NOTE}` : 'Stop and look at this');
    assert.deepEqual(sendNow.request, { subtype: 'interrupt', send_now: true, message_uuid: 'msg-1' });
    send({ type: 'control_response', response: { subtype: 'success', request_id: sendNow.request_id, response: { send_now: 'stopped' } } });
    await new Promise(setImmediate);
    // Claude ended the turn to read the message next: that is not a failure.
    send({ type: 'result', subtype: 'error_during_execution', is_error: true, session_id: 'existing-conversation' });
    const done = events.find((e) => e.type === 'turn.done');
    assert.equal(done.status, 'ok');
    assert.equal(done.error, undefined);
    // The chat did not stop: it never reads as done between the two replies.
    assert.ok(!events.some((e) => e.type === 'status' && e.status === 'idle'));
    // The message runs next under its own ticket.
    send({ type: 'user', isReplay: true, uuid: 'msg-1', message: message.message });
    const next = events.findLast((e) => e.type === 'turn.start');
    assert.equal(next.inputId, 'ticket-1');
    assert.equal(events.findLast((e) => e.type === 'status').status, 'working');
  }
});

test('Stop also stops the commands and watches Claude left running; a stop for the next message does not', async (t) => {
  const { driver, writes, send } = await modelControl(t);
  for (const [task_id, task_type] of [['bash-1', 'local_bash'], ['watch-1', 'monitor']]) {
    send({ type: 'system', subtype: 'task_started', task_id, tool_use_id: `toolu_${task_id}`, task_type });
  }
  const stops = () => writes.filter(w => w.type === 'control_request' && ['interrupt', 'stop_task'].includes(w.request.subtype));
  const answer = () => { for (const w of stops()) send({ type: 'control_response', response: { subtype: 'success', request_id: w.request_id } }); };
  send({ type: 'system', subtype: 'task_started', task_id: 'bash-0', tool_use_id: 'toolu_bash-0', task_type: 'local_bash' });
  const one = driver.stopCommand('bash-0');
  assert.deepEqual(stops().map(w => [w.request.subtype, w.request.task_id]), [['stop_task', 'bash-0']], 'the reply goes on');
  answer();
  await one;
  assert.equal(driver.backgroundTasks, 2, 'the other work goes on');
  writes.length = 0;
  const stopped = driver.interrupt({ background: true });
  assert.deepEqual(stops().map(w => [w.request.subtype, w.request.task_id]),
    [['interrupt', undefined], ['stop_task', 'bash-1'], ['stop_task', 'watch-1']]);
  answer();
  await stopped;
  assert.equal(driver.backgroundCommands, false, 'a confirmed stop can have no later notice');
  writes.length = 0;
  const replyOnly = driver.interrupt();
  assert.deepEqual(stops().map(w => w.request.subtype), ['interrupt']);
  answer();
  await replyOnly;
});

test('kill: a prompt still open is denied before the process is closed', async () => {
  const { driver, log, fake } = make('deny');
  await driver.send('write');
  const ask = await log.until((e) => e.type === 'permission.request');
  await driver.kill();
  const sent = fake.stdinLines().find((l) => l.type === 'control_response');
  assert.equal(sent.response.request_id, ask.requestId);
  assert.equal(sent.response.response.behavior, 'deny');
  assert.equal(log.of('status').pop().status, 'exited');
});

test('subagent: a Task call is a subagent card; the child\'s stream nests under it', async () => {
  const { driver, log } = make('subagent');
  await driver.send('spawn an Explore agent');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');

  const task = log.of('item.start').find((e) => e.kind === 'subagent');
  assert.ok(task, 'the Task call started as a subagent item');
  assert.equal(task.name, 'Task');
  assert.equal(task.id, 'toolu_task01');
  const taskInput = log.of('item.update').find((e) => e.id === task.id && e.input);
  assert.equal(taskInput.input.subagent_type, 'Explore');

  // The sidechain's own tools and text carry the Task id as parentId.
  const glob = log.of('item.start').find((e) => e.name === 'Glob');
  assert.equal(glob.parentId, 'toolu_task01');
  const childText = log.of('item.start').find((e) => e.kind === 'text' && e.parentId === 'toolu_task01');
  assert.ok(childText, 'subagent text nested under the card');
  assert.equal(log.of('item.delta').filter((e) => e.id === childText.id).map((e) => e.text).join(''), 'Found 3 TypeScript files.');

  // task_* system frames keep the card's agent status current.
  const progress = log.of('item.update').find((e) => e.id === task.id && e.agent?.lastTool === 'Glob');
  assert.ok(progress, 'task_progress landed on the card');
  assert.ok(log.of('item.update').some((e) => e.id === task.id && e.agent?.status === 'completed'));
  assert.deepEqual(log.of('subagent.status').map(e => [e.id, e.status]),
    [['toolu_task01', 'working'], ['toolu_task01', 'working'], ['toolu_task01', 'idle']]);

  // The tool_result is the agent's report; it lands after the notification.
  const taskDone = log.of('item.done').filter((e) => e.id === task.id).pop();
  assert.equal(taskDone.status, 'ok');
  assert.equal(taskDone.output, 'Found 3 TypeScript files: a.ts, b.ts, c.ts');

  // The parent's own items are not parented.
  const parentText = log.of('item.start').find((e) => e.kind === 'text' && !e.parentId);
  assert.ok(parentText);
  await driver.kill();
});

test('deltas to one item are coalesced into fewer events', async () => {
  const { driver, log } = make('tool');
  await driver.send('go');
  await log.until((e) => e.type === 'permission.request');
  const bash = log.of('item.start').find((e) => e.name === 'Bash');
  const parts = log.of('item.delta').filter((e) => e.id === bash.id);
  // five input_json_delta chunks in the recording; a 2ms replay lands them in one or two frames
  assert.ok(parts.length < 5, `expected coalescing, got ${parts.length} frames`);
  assert.equal(JSON.parse(parts.map((p) => p.text).join('')).command, 'echo helm-test');
  await driver.kill();
});

// ------------------------------------------------------------------ branching

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

test('read limits join the alias settings, and a number the owner set wins', (t) => {
  // A Claude chat that runs this test already has the limit in its own environment.
  const inherited = process.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS;
  delete process.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS;
  t.after(() => { if (inherited !== undefined) process.env.CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS = inherited; });
  const home = mkdtempSync(join(tmpdir(), 'helm-read-limits-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const settings = (args = []) => {
    const a = new ClaudeDriver({ cmd: 'claude', env: { CLAUDE_CONFIG_DIR: home }, args, cwd: home, mode: 'default' }).args;
    assert.equal(a.filter((x) => x.startsWith('--settings')).length, 1, 'Claude reads one --settings');
    return JSON.parse(a[a.indexOf('--settings') + 1]);
  };
  const read = 'CLAUDE_CODE_FILE_READ_MAX_OUTPUT_TOKENS';
  assert.deepEqual(settings(['--settings', '{"env":{"A":"1"},"theme":"dark"}']),
    { theme: 'dark', env: { A: '1', [read]: '8000' }, bashOutputMaxChars: 16_000 });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ bashOutputMaxChars: 50_000, env: { [read]: '20000' } }));
  assert.deepEqual(settings(), {});
});

test('a branch starts as a fork of the parent, cut at a message, into its own id', () => {
  const d = new ClaudeDriver({ cmd: 'claude', env: {}, cwd: '/x', mode: 'default', forkFrom: { sessionId: A, at: B } });
  const a = d.args;
  assert.ok(a.includes(`--resume=${A}`));
  assert.ok(a.includes('--fork-session'));
  assert.ok(a.includes(`--resume-session-at=${B}`));
  const own = a.find((x) => x.startsWith('--session-id='));
  assert.match(own, /^--session-id=[0-9a-f-]{36}$/);
  assert.notEqual(own, `--session-id=${A}`, 'the branch gets an id of its own');
  assert.ok(!a.some((x) => x === `--resume=${d.engineSessionId}`), 'it does not resume itself');
});

test('a fork with an id that is not a uuid is dropped, never turned into an argument', () => {
  for (const bad of [{ sessionId: 'x; rm -rf ~', at: B }, { sessionId: A, at: '--dangerous' }, { sessionId: A }, null, {}]) {
    const d = new ClaudeDriver({ cmd: 'claude', env: {}, cwd: '/x', mode: 'default', forkFrom: bad });
    assert.ok(!d.args.includes('--fork-session'), JSON.stringify(bad));
    assert.ok(!d.args.some((x) => x.includes('rm -rf') || x.includes('--dangerous')));
  }
});

test('a finished turn says where a branch could be cut, and the branch stands alone after it', async () => {
  const { driver, log } = make('plain', { forkFrom: { sessionId: A, at: B } });
  assert.ok(driver.args.includes('--fork-session'));
  await driver.send('hi');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.match(done.resumeAt ?? '', /^[0-9a-f-]{36}$/, 'the last assistant message of the turn');
  assert.equal(driver.forkFrom, null, 'after its first turn a branch resumes like any thread');
  assert.ok(!driver.args.includes('--fork-session'));
  await driver.kill();
});

test('a branch whose first reply was cut off continues its saved conversation', async t => {
  const home = mkdtempSync(join(tmpdir(), 'helm-claude-branch-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, 'projects', '-x'), { recursive: true });
  const id = '33333333-3333-4333-8333-333333333333', file = join(home, 'projects', '-x', `${id}.jsonl`);
  const start = async () => {
    const { driver } = make('plain', { env: { CLAUDE_CONFIG_DIR: home }, engineSessionId: id, forkFrom: { sessionId: A, at: B } });
    await driver.start();
    const { args } = driver;
    await driver.kill();
    return args;
  };
  writeFileSync(file, '{"type":"mode"}\n{"type":"user","message":{"role":"user","content":"hi"}}\n');
  const saved = await start();
  assert.ok(saved.includes(`--resume=${id}`) && !saved.includes('--fork-session'));
  // Claude takes neither a fork into this file nor a resume of it.
  writeFileSync(file, '{"type":"mode"}\n');
  const empty = await start();
  assert.ok(empty.includes(`--resume=${A}`) && empty.includes('--fork-session') && !empty.includes(`--session-id=${id}`));
});

test('helm\'s brief goes in the system prompt, not the owner\'s message', () => {
  const d = new ClaudeDriver({ cmd: 'claude', env: {}, cwd: '/x', mode: 'default', instructions: '[helm delegation: x]' });
  const a = d.args;
  assert.equal(a[a.indexOf('--append-system-prompt') + 1], '[helm delegation: x]');
  assert.ok(!new ClaudeDriver({ cmd: 'claude', env: {}, cwd: '/x', mode: 'default' }).args.includes('--append-system-prompt'));
});

test("Claude's record of a command it ran is a quiet answer, not a message or a turn", async (t) => {
  let receive, exited;
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; }, write() {},
    end() { exited({ code: 0 }); }, detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', procId: 'hosted',
    procHost: { hasProc: () => true, procPipe: () => pipe } });
  const events = [];
  driver.on('event', (e) => events.push(e));
  await driver.start();
  t.after(() => driver.kill());
  const replay = (content, extra = {}) => receive(JSON.stringify({ type: 'user', isReplay: true,
    parent_tool_use_id: null, uuid: `u-${events.length}`, message: { role: 'user', content }, ...extra }) + '\n');
  replay('<local-command-caveat>The command below was run directly in Claude Code.</local-command-caveat>', { isMeta: true });
  replay('<local-command-stdout>Set model to \x1b[1m`claude-opus-5-5`\x1b[22m</local-command-stdout>');
  replay('<local-command-stdout></local-command-stdout>');
  const starts = events.filter((e) => e.type === 'turn.start');
  assert.equal(starts.length, 1, 'one card, and nothing for the caveat or an empty print');
  assert.equal(starts[0].local, true);
  assert.equal(starts[0].text, '');
  assert.equal(events.find((e) => e.type === 'item.delta').text, 'Set model to `claude-opus-5-5`');
  assert.equal(events.at(-1).type, 'turn.done', 'the card closes at once');

  // The next real message is a turn of its own, not folded into the card.
  replay('Now the real work');
  assert.equal(events.filter((e) => e.type === 'turn.start').at(-1).text, 'Now the real work');
  assert.equal(events.some((e) => e.type === 'input.consumed'), false);
});

test('a command Claude answers itself shows its answer under the command, not an empty turn', async (t) => {
  let receive, exited;
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; }, write() {},
    end() { exited({ code: 0 }); }, detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', procId: 'hosted',
    procHost: { hasProc: () => true, procPipe: () => pipe } });
  const events = [];
  driver.on('event', (e) => events.push(e));
  await driver.start();
  t.after(() => driver.kill());
  const say = (m) => receive(JSON.stringify(m) + '\n');
  const synthetic = (text) => say({ type: 'assistant', parent_tool_use_id: null, uuid: `a-${events.length}`,
    message: { model: '<synthetic>', role: 'assistant', content: [{ type: 'text', text }] } });
  const result = (text) => say({ type: 'result', subtype: 'success', is_error: false, result: text, total_cost_usd: 0 });

  // Recorded from Claude Code 2.1.296: the answer comes first, then the echo.
  await driver.send('/context');
  synthetic('## Context Usage\n\n**Tokens:** 28.3k / 383k (7%)');
  say({ type: 'user', isReplay: true, parent_tool_use_id: null, uuid: 'echo-1',
    message: { role: 'user', content: '<command-name>/context</command-name>\n  <command-message>context</command-message>\n  <command-args></command-args>' } });
  result('## Context Usage');
  assert.equal(events.some((e) => e.type === 'turn.start' && e.wake), false, 'not a turn Claude started by itself');
  const start = events.find((e) => e.type === 'turn.start');
  assert.equal(start.text, '/context');
  const answer = events.find((e) => e.type === 'item.start');
  assert.equal(answer.turnId, start.turnId);
  assert.match(events.find((e) => e.type === 'item.delta').text, /^## Context Usage/);
  assert.equal(events.filter((e) => e.type === 'turn.done').at(-1).turnId, start.turnId);

  // Claude echoes /cost as /usage; the message is still the one sent.
  events.length = 0;
  await driver.send('/cost', { inputId: 'cost-command', clientId: 'echo-2' });
  synthetic('Total cost: $0.0000');
  say({ type: 'user', isReplay: true, parent_tool_use_id: null, uuid: 'echo-2',
    message: { role: 'user', content: '<command-name>/usage</command-name><command-message>usage</command-message><command-args></command-args>' } });
  result('Total cost: $0.0000');
  assert.equal(events.find((e) => e.type === 'turn.start').text, '/cost');

  // A command Claude refuses never echoes; its answer still has a turn.
  events.length = 0;
  await driver.send('/status');
  synthetic("/status isn't available in this environment.");
  result("/status isn't available in this environment.");
  const refused = events.find((e) => e.type === 'turn.start');
  assert.equal(refused?.text, '/status');
  assert.equal(events.find((e) => e.type === 'item.delta').text, "/status isn't available in this environment.");
  assert.equal(events.filter((e) => e.type === 'turn.done').at(-1).turnId, refused.turnId);
});

test('Claude compaction is one compact item, open from "compacting" until the CLI says it is done', async t => {
  let receive, exited;
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; },
    write() {}, end() { exited({ code: 0 }); }, detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', engineSessionId: 'conversation', procId: 'hosted',
    procHost: { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  const log = collect(driver);
  await driver.start();
  t.after(() => driver.kill());
  const say = (m) => receive(JSON.stringify(m) + '\n');
  say({ type: 'system', subtype: 'status', status: 'compacting' });
  say({ type: 'system', subtype: 'status', status: 'compacting' });
  const starts = log.of('item.start').filter((e) => e.name === 'compact');
  assert.equal(starts.length, 1, 'the heartbeat repeat is the same compaction');
  assert.equal(driver.status, 'working');
  say({ type: 'system', subtype: 'status', status: null, compact_result: 'success' });
  say({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'manual' } });
  assert.deepEqual(log.of('item.done').filter((e) => e.id === starts[0].id).map((e) => e.status), ['ok']);

  say({ type: 'system', subtype: 'status', status: 'compacting' });
  say({ type: 'system', subtype: 'status', status: null, compact_result: 'failed', compact_error: 'too long' });
  const second = log.of('item.start').filter((e) => e.name === 'compact')[1];
  const failed = log.of('item.done').find((e) => e.id === second.id);
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'too long');
});

// What the conversation weighs is the last top-level reply, not the result's
// sum over the turn; the size is the model's, unless the account's settings
// compact sooner (what Claude's own /context counts against).
async function contextFeed(t, { settings, modelUsage }) {
  const home = mkdtempSync(join(tmpdir(), 'helm-claude-ctx-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  if (settings) writeFileSync(join(home, 'settings.json'), JSON.stringify(settings));
  let receive, exited;
  const writes = [];
  const pipe = { onData(fn) { receive = fn; }, onExit(fn) { exited = fn; }, write(raw) { writes.push(JSON.parse(raw)); }, end() { exited({ code: 0 }); }, detach() {}, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', env: { CLAUDE_CONFIG_DIR: home }, cwd: '/tmp', mode: 'default',
    engineSessionId: 'existing-conversation', procId: 'hosted', procHost: { hasProc: () => false, openProc: async () => {}, procPipe: () => pipe } });
  await driver.start();
  t.after(() => driver.kill());
  const log = collect(driver);
  const feed = (m) => receive(`${JSON.stringify(m)}\n`);
  const reply = (usage, extra = {}) => feed({ type: 'assistant', parent_tool_use_id: null,
    message: { model: 'claude-opus-5-5[1m]', content: [], usage }, ...extra });
  const result = () => feed({ type: 'result', subtype: 'success', is_error: false, modelUsage, usage: { input_tokens: 999_999, output_tokens: 1 } });
  return { log, reply, result, feed, driver, writes };
}

test("whether a thinking-level change keeps the cache is Claude's word, and a refusal turns it off", async (t) => {
  const { feed, driver } = await contextFeed(t, {});
  const inits = [];
  driver.on('init', (info) => inits.push(info.effortKeepsCache));
  feed({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5', effort: 'high', per_turn_effort_active: true });
  feed({ type: 'system', subtype: 'per_turn_effort_changed', per_turn_effort_active: false, uuid: 'u', session_id: 's' });
  // A Claude too old to say leaves it unknown, never a guess.
  feed({ type: 'system', subtype: 'init', session_id: 's', model: 'claude-opus-5-5', effort: 'high' });
  assert.deepEqual(inits, [true, false, null]);
  assert.equal(driver.info.model, 'claude-opus-5-5');
});

test('a finished agent stop leaves no exit deadline keeping Helm alive', async t => {
  let exited;
  const pipe = { onData() {}, onExit(fn) { exited = fn; }, write() {},
    end() { exited({ code: 0 }); }, kill() { exited({ code: 0 }); } };
  const driver = new ClaudeDriver({ cmd: 'unused', cwd: '/tmp', procId: 'hosted', procHost: {
    hasProc: () => false, openProc: async () => {}, procPipe: () => pipe,
  } });
  await driver.start();
  const timers = new Set();
  const set = globalThis.setTimeout, clear = globalThis.clearTimeout;
  t.mock.method(globalThis, 'setTimeout', (...args) => {
    const timer = set(...args); timers.add(timer); return timer;
  });
  t.mock.method(globalThis, 'clearTimeout', timer => { timers.delete(timer); clear(timer); });
  t.after(() => { for (const timer of timers) clear(timer); });
  await driver.kill();
  assert.equal(timers.size, 0);
});

test('a retry notice shows on the open reply until Claude speaks, and not after a stop', async () => {
  let receive;
  const pipe = { write: () => {}, onData: cb => { receive = cb; }, onExit: () => {}, detach: () => {} };
  const { driver, log } = make('plain', { procId: 'alive', procHost: { hasProc: () => true, procPipe: () => pipe }, openTurn: () => 'open', resumeEvents: () => [] });
  await driver.start();
  const frame = (m) => receive(JSON.stringify(m) + '\n');
  const retry = (attempt) => frame({ type: 'system', subtype: 'api_retry', attempt, max_retries: 10, retry_delay_ms: 8200, error_status: 529, error: 'overloaded' });
  retry(1);
  retry(2);
  frame({ type: 'stream_event', parent_tool_use_id: 'toolu_helper', event: { type: 'message_start', message: { id: 'h' } } });
  assert.deepEqual(log.of('retry').map(e => [e.turnId, e.text]), [1, 2].map(n => ['open', `Claude is busy. It tries again after 8 seconds (try ${n} of 10).`]));
  frame({ type: 'stream_event', event: { type: 'message_start', message: { id: 'm' } } });
  assert.equal(log.of('retry').at(-1).text, undefined);
  retry(3);
  void driver.interrupt();
  retry(4);
  assert.equal(log.of('retry').at(-1).text, undefined);
  assert.equal(log.of('retry').length, 5);
  frame({ type: 'result', subtype: 'error_during_execution', is_error: true });
  // The service refuses a new message before Claude reports it as read.
  await driver.send('Next');
  retry(1);
  assert.match(log.of('retry').at(-1).text, /Claude is busy/);
  assert.equal(log.of('retry').at(-1).turnId, undefined);
  await driver.suspend();
});
