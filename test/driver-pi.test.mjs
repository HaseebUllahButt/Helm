import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { buildSync } from 'esbuild';
import { fakeCli, collect } from './helpers.mjs';
import { PiDriver, OmpDriver } from '../packages/connect/src/drivers/pi.js';
import { PI_SETTINGS_EXTENSION } from '../packages/connect/src/pi-settings.js';
import { ManagedChat } from '../packages/connect/src/chat-cli.js';
import { LegacyInputDelivery } from '../packages/connect/src/legacy-input-delivery.js';
import { EventLog } from '../packages/connect/src/events.js';

// The pi-family fixtures are written by hand from a recorded `omp --mode
// rpc` session: commands answer as `{type:"response", command:<type>}` and
// everything else is an event. `await` records pause the replay until the
// driver writes the named stdin frame.
const make = (name, opts = {}, cls = PiDriver) => {
  const fake = fakeCli('pi', name);
  const driver = new cls({
    cmd: fake.cmd, env: {}, args: [],
    cwd: fake.dir, ...opts,
  });
  return { fake, driver, log: collect(driver) };
};

test('pi: get_state seeds model/effort/title, prompt streams text exactly once', async () => {
  const { driver, log, fake } = make('plain', { model: 'opencode/spark-1' });
  await driver.send('say helm-ok');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.deepEqual(done.usage, { input: 120, output: 6, cacheRead: 10, cacheWrite: 0 });
  assert.equal(done.costUsd, 0.0042);

  // init carries the provider-qualified selector, not the bare id.
  assert.equal(driver.engineSessionId, 'sess-plain');
  assert.equal(driver.info.model, 'opencode/spark-1');
  assert.equal(driver.info.effort, 'high');
  assert.equal(log.of('title').at(-1).title, 'fixture run');

  // message_start carries partial content; the block still streams once.
  const texts = log.of('item.start').filter((e) => e.kind === 'text');
  assert.equal(texts.length, 1);
  const deltas = log.of('item.delta').filter((e) => e.id === texts[0].id);
  assert.equal(deltas.map((e) => e.text).join(''), 'helm-ok');
  assert.equal(log.of('item.done').filter((e) => e.id === texts[0].id).length, 1);
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);

  // Commands answered by the live session, plus the wire was the pi shape.
  const names = (await driver.availableCommands()).map((c) => c.name);
  assert.deepEqual(names, ['review', 'handoff']);
  const sent = fake.stdinLines();
  assert.ok(sent.some((l) => l.type === 'get_state'));
  assert.ok(sent.some((l) => l.type === 'prompt' && l.message === 'say helm-ok'));
  // The effort ladder the live agent answered becomes the catalog.
  assert.deepEqual(driver.catalog()?.efforts, ['off', 'low', 'high', 'xhigh']);
  await driver.kill();
});

test('pi: a non-streaming model still lands its text and thinking from the end snapshot', async () => {
  const { driver, log } = make('nostream');
  await driver.send('one shot please');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(done.costUsd, 0.002);

  const thinking = log.of('item.start').filter((e) => e.kind === 'thinking');
  const text = log.of('item.start').filter((e) => e.kind === 'text');
  assert.equal(thinking.length, 1);
  assert.equal(text.length, 1);
  assert.equal(log.of('item.delta').find((e) => e.id === thinking[0].id)?.text, 'let me think');
  assert.equal(log.of('item.delta').find((e) => e.id === text[0].id)?.text, 'final only');
  // agent_end repeats the same final message - it must not re-emit.
  assert.equal(log.of('item.delta').length, 2);
  await driver.kill();
});

test('pi: an extension confirm becomes a permission card and answers on stdin', async () => {
  const { driver, log, fake } = make('dialog');
  await driver.send('clean the build dir');
  const req = await log.until((e) => e.type === 'permission.request');
  assert.equal(req.kind, 'tool');
  assert.equal(req.title, 'Run shell command?');
  assert.equal(req.detail, 'rm -rf ./build');

  await driver.answer(req.requestId, { option: 'allow' });
  await log.until((e) => e.type === 'turn.done');
  const answer = fake.stdinLines().find((l) => l.type === 'extension_ui_response');
  assert.deepEqual(answer, { type: 'extension_ui_response', id: 'req-9', confirmed: true });
  assert.ok(log.of('permission.resolved').some((e) => e.requestId === 'req-9'));
  await driver.kill();
});

test('pi: interrupt writes abort and the turn ends interrupted', async () => {
  const { driver, log, fake } = make('abort');
  await driver.send('long running thing');
  await log.until((e) => e.type === 'status' && e.status === 'working');
  await driver.interrupt();
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'interrupted');
  assert.ok(fake.stdinLines().some((l) => l.type === 'abort'));
  await driver.kill();
});

// ------------------------------------------------- lifecycle status (live)
//
// A small live pi/omp rather than a recording: these cases are about what
// happens around and after a turn - compaction after agent_end, a prompt
// an extension answers without the model, a restart - which need the
// agent's answers to depend on what it is doing. FAKE_SCENARIO picks the
// prompt's behaviour; FAKE_VERSION / FAKE_VERSION_MS answer --version.
const LIVE_PI = `
import { appendFileSync } from 'node:fs';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let stopped = null;
if (process.argv.includes('--version')) {
  await sleep(Number(process.env.FAKE_VERSION_MS ?? 0));
  console.log(process.env.FAKE_VERSION ?? '0.82.1');
  process.exit(0);
}
if (process.env.FAKE_SPAWNS) appendFileSync(process.env.FAKE_SPAWNS, 'spawn\\n');
const scenario = process.env.FAKE_SCENARIO ?? 'plain';
const COMPACT_MS = Number(process.env.FAKE_COMPACT_MS ?? 150);
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const state = { streaming: process.env.FAKE_STREAMING === '1', compacting: false };
const answers = new Map();
// Steered messages not read yet, and the wake-up for a reply waiting on one.
const steers = [];
let steered = null;
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (line.trim()) onMessage(JSON.parse(line));
  }
});
process.stdin.on('end', () => setTimeout(() => process.exit(0), 20));
const ok = (m, data) => out({ id: m.id, type: 'response', command: m.type, success: true, ...(data ? { data } : {}) });
const text = (t) => [
  { type: 'message_start', message: { role: 'assistant', content: [] } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_start', contentIndex: 0 } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: t } },
  { type: 'message_update', assistantMessageEvent: { type: 'text_end', contentIndex: 0 } },
  { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: t }] } },
].forEach(out);
const compaction = async (prefix, reason, willRetry, before) => {
  state.compacting = true;
  const start = { type: prefix + 'compaction_start', reason };
  if (before) process.stdout.write([before, start].map(frame => JSON.stringify(frame) + '\\n').join(''));
  else out(start);
  await sleep(COMPACT_MS);
  state.compacting = false;
  out({ type: prefix + 'compaction_end', reason, result: { summary: 's' }, aborted: false, willRetry });
};
const confirm = (id) => {
  const answered = new Promise((r) => answers.set(id, r));
  out({ type: 'extension_ui_request', id, method: 'confirm', title: 'Allow ' + id + '?', message: id,
    ...(process.env.FAKE_ASK_MS ? { timeout: Number(process.env.FAKE_ASK_MS) } : {}) });
  return answered;
};
// The add-on side of a question, as each tool answers a cancel: omp sends a
// frame, pi says nothing. Helm's own extension watches pi's.
const ui = {
  setStatus: (statusKey, statusText) => out({ type: 'extension_ui_request', id: 's', method: 'setStatus', statusKey, statusText }),
  confirm: (id, message, { signal } = {}) => Promise.race([confirm(id), new Promise((r) => signal?.addEventListener('abort', () => {
    if (scenario.startsWith('omp')) out({ type: 'extension_ui_request', id: 'c', method: 'cancel', targetId: id });
    r(false);
  }))]),
};
if (process.env.FAKE_EXTENSION) {
  const handlers = new Map();
  (await import(process.env.FAKE_EXTENSION)).default({ on: (name, fn) => handlers.set(name, fn), getCommands: () => [], getThinkingLevel: () => 'high' });
  await handlers.get('session_start')({}, { ui, sessionManager: { getSessionId: () => 'live', getSessionFile: () => null } });
}
async function onMessage(m) {
  if (m.type === 'extension_ui_response') { answers.get(m.id)?.(m); return; }
  switch (m.type) {
    case 'get_state': return ok(m, { sessionId: 'live', isStreaming: state.streaming, isCompacting: state.compacting });
    case 'get_commands': return ok(m, { commands: [] });
    case 'get_available_thinking_levels': return ok(m, { levels: ['low', 'high'] });
    case 'set_thinking_level':
      if (scenario.endsWith('cancelled-question')) stopped();
      if (scenario === 'failed-follow-up') {
        out({ type: 'agent_start' });
        text('follow-up answer');
        out({ type: 'agent_end', messages: [] });
        out({ type: 'agent_settled' });
      }
      if (scenario.startsWith('failed-inner-follow-up')) {
        const prompt = scenario.endsWith('-rewritten') ? 'Follow-up edited by an extension' : 'Follow-up message';
        out({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: prompt }] } });
        out({ type: 'tool_execution_start', toolCallId: 'follow-up-tool', toolName: 'check', args: {} });
        out({ type: 'tool_execution_end', toolCallId: 'follow-up-tool', result: { content: [] } });
        out({ type: 'turn_start' });
        const failed = { role: 'assistant', stopReason: 'error', content: [], errorMessage: 'The follow-up model refused.' };
        out({ type: 'message_end', message: failed });
        out({ type: 'agent_end', messages: [failed] });
        out({ type: 'agent_settled' });
      }
      return ok(m);
    case 'abort':
      ok(m);
      if (scenario === 'steer-stop') stopped?.();
      return;
    case 'clear_queue': {
      const pending = steers.splice(0);
      return ok(m, { steering: scenario === 'steer-stop' && process.env.FAKE_READ_BEFORE_STOP ? [] : pending, followUp: [] });
    }
    case 'compact':
      await compaction('', 'manual', false);
      return ok(m, { summary: 's' });
    case 'prompt': break;
    default: return out({ id: m.id, type: 'response', command: m.type, success: false, error: 'unknown' });
  }
  if (m.streamingBehavior === 'steer') {
    if (scenario === 'steer-refuse') return out({ id: m.id, type: 'response', command: 'prompt', success: false, error: 'not now' });
    if (scenario === 'steer-silent') return;
    ok(m, { disposition: 'queued' });
    if (scenario === 'steer-exit') process.exit(1);
    if (scenario === 'omp-steer-error') { out({ id: m.id, type: 'response', command: 'prompt', success: false, error: 'image too big' }); return steered?.(); }
    steers.push(m.message);
    return steered?.();
  }
  if (scenario === 'ext-command') return ok(m);
  if (scenario === 'omp-replay') {
    ok(m);
    const part = (type, contentIndex, delta) => out({ type: 'message_update', assistantMessageEvent: { type, contentIndex, delta } });
    out({ type: 'agent_start' });
    out({ type: 'message_start', message: { role: 'assistant', content: [] } });
    part('thinking_start', 0); part('thinking_delta', 0, 'First plan'); part('thinking_end', 0);
    part('text_start', 1); part('text_delta', 1, 'The wh'); part('text_delta', 1, 'ole');
    part('thinking_start', 0); part('thinking_delta', 0, 'Second plan'); part('thinking_end', 0);
    part('text_start', 1); part('text_delta', 1, 'The whole answer'); part('text_end', 1);
    out({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'Second plan' }, { type: 'text', text: 'The whole answer' }] } });
    return out({ type: 'agent_end', messages: [] });
  }
  if (scenario === 'omp-ext') { ok(m); return out({ type: 'prompt_result', id: m.id, agentInvoked: false }); }
  if (scenario.startsWith('failed-inner-follow-up')) {
    if (m.streamingBehavior === 'followUp') return ok(m);
    state.streaming = true;
    out({ type: 'agent_start' });
    out({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: m.message }] } });
    text('First reply succeeded');
    out({ type: 'turn_end' });
    return ok(m);
  }
  if (scenario === 'failed-follow-up') {
    if (m.streamingBehavior === 'followUp') return ok(m);
    state.streaming = true;
    const frames = [
      { id: m.id, type: 'response', command: m.type, success: true },
      { type: 'agent_start' },
      { type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', content: [], errorMessage: 'Too many requests' }] },
      { type: 'auto_retry_end', success: false, finalError: 'Too many requests' },
    ];
    process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\\n').join(''));
    return;
  }
  if (scenario === 'retry-exhausted' || scenario === 'omp-provider-error' || scenario === 'failed-replay') {
    const messages = [{ role: 'assistant', stopReason: 'error', content: [],
      ...(scenario === 'omp-provider-error' ? { errorMessage: 'The model is at capacity.' } : {}) }];
    const frames = [
      { id: m.id, type: 'response', command: m.type, success: true },
      { type: 'agent_start' },
      { type: 'agent_end', messages, willRetry: false },
    ];
    if (scenario !== 'omp-provider-error') frames.push(
      { type: 'auto_retry_end', success: false, finalError: 'Too many requests' },
      { type: 'agent_settled' },
    );
    if (scenario === 'failed-replay') frames.push({ type: 'agent_start' });
    process.stdout.write(frames.map(frame => JSON.stringify(frame) + '\\n').join(''));
    return;
  }
  ok(m);
  state.streaming = true;
  out({ type: 'agent_start' });
  if (scenario.startsWith('steer') || scenario === 'omp-steer-error') {
    // One step: a tool runs; the steer arrives while it does; the agent
    // reads it once the tool is done, before its next model call.
    out({ type: 'turn_start' });
    out({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'bash', args: { command: 'sleep 1' } });
    const stop = new Promise((r) => { stopped = r; });
    const next = await Promise.race([new Promise((r) => { steered = r; }).then(() => 'steer'), stop.then(() => 'stop')]);
    if (next === 'stop' || scenario === 'steer-stop') {
      if (next !== 'stop') await stop;
      out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [] }, isError: true });
      out({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'aborted', content: [] }], willRetry: false });
      state.streaming = false;
      out({ type: 'agent_settled' });
      return;
    }
    out({ type: 'tool_execution_end', toolCallId: 't1', toolName: 'bash', result: { content: [{ type: 'text', text: 'done' }] }, isError: false });
    out({ type: 'turn_end' });
    if (scenario === 'omp-steer-error') { await sleep(20); text('answer'); out({ type: 'agent_end', messages: [], willRetry: false }); state.streaming = false; return; }
    for (const t of steers.splice(0)) {
      const message = { role: 'user', content: [{ type: 'text', text: t }] };
      out({ type: 'message_start', message });
      out({ type: 'message_end', message });
    }
    text('answer');
    out({ type: 'agent_end', messages: [], willRetry: false });
  } else if (scenario === 'dialogs') {
    await Promise.all([confirm('d1'), confirm('d2')]);
    text('done');
    out({ type: 'agent_end', messages: [], willRetry: false });
  } else if (scenario.endsWith('cancelled-question') && m.message === 'ask') {
    // The test cancels it, once the card is open: see set_thinking_level.
    const stop = new AbortController();
    stopped = () => stop.abort();
    if (process.env.FAKE_BACKGROUND_ASK) void ui.confirm('background', '');
    const asked = ui.confirm('q', '', { signal: stop.signal });
    await asked;
    text('done');
    out({ type: 'agent_end', messages: [], willRetry: false });
  } else if (scenario === 'overflow') {
    out({ type: 'agent_end', messages: [{ role: 'assistant', stopReason: 'error', content: [] }], willRetry: false });
    await compaction('', 'overflow', true);
    out({ type: 'agent_start' });
    text('retried');
    out({ type: 'agent_end', messages: [], willRetry: false });
  } else if (scenario === 'retry-exhausted' || scenario === 'omp-provider-error') {
    const message = { role: 'assistant', stopReason: 'error', content: [],
      ...(scenario === 'omp-provider-error' ? { errorMessage: 'The model is at capacity.' } : {}) };
    out({ type: 'agent_end', messages: [message], willRetry: false });
    if (scenario === 'retry-exhausted') out({ type: 'auto_retry_end', success: false, finalError: 'Too many requests' });
  } else {
    text('answer');
    const end = { type: 'agent_end', messages: [], willRetry: false };
    if (scenario === 'omp-compact') {
      state.streaming = false;
      await compaction('auto_', 'threshold', false, end);
      return;
    }
    out(end);
    if (scenario === 'post-compact') await compaction('', 'threshold', false);
  }
  state.streaming = false;
  if (!scenario.startsWith('omp')) out({ type: 'agent_settled' });
  if (scenario === 'wake') {
    // Then a cycle of its own - a background task finished - with a long
    // quiet gap in the middle, and its settle said twice.
    await sleep(60);
    out({ type: 'agent_start' });
    text('background started');
    await sleep(500);
    text('background finished');
    out({ type: 'agent_end', messages: [], willRetry: false });
    out({ type: 'agent_settled' });
    out({ type: 'agent_settled' });
  }
}
`;

const livePi = (t, scenario, { env = {}, cls = PiDriver, ...opts } = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-pi-live-'));
  const script = join(dir, 'agent.mjs');
  writeFileSync(script, LIVE_PI);
  const cmd = join(dir, 'pi');
  writeFileSync(cmd, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(cmd, 0o755);
  const fullEnv = { FAKE_SCENARIO: scenario, ...env };
  const driver = new cls({ cmd, args: [], cwd: dir, env: fullEnv, ...opts });
  t.after(() => driver.kill());
  return { driver, log: collect(driver), cmd, dir, script, env: fullEnv };
};

/** A proc host holding one already-running process, the way a restart finds it. */
const heldBy = (child) => ({
  hasProc: () => true,
  procPipe: () => ({
    write: (d) => child.stdin.write(d),
    end: () => child.stdin.end(),
    kill: (s) => child.kill(s),
    onData: (cb) => child.stdout.on('data', (c) => cb(c.toString('utf8'))),
    onExit: (cb) => child.on('exit', (code) => cb({ code })),
    detach: () => {},
  }),
});

test('pi: compaction after agent_end keeps the turn working until agent_settled', async (t) => {
  // A slow --version and an instant turn: whether agent_end is the end must
  // be settled before the first prompt, not raced against it.
  const { driver, log } = livePi(t, 'post-compact', { env: { FAKE_VERSION_MS: '300' } });
  await driver.send('big context');
  const compact = await log.until((e) => e.type === 'item.start' && e.name === 'compact');
  assert.equal(driver.status, 'working', 'compacting is work');
  assert.equal(log.of('turn.done').length, 0, 'the turn is not over while pi compacts');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  const types = log.events.map((e) => (e.type === 'item.done' && e.id === compact.id ? 'compact.done' : e.type));
  assert.ok(types.indexOf('compact.done') < types.indexOf('turn.done'));
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
});

test('omp: an answer that starts again after a lost connection replaces the failed try', async (t) => {
  const { driver, log } = livePi(t, 'omp-replay', { cls: OmpDriver });
  await driver.send('go');
  await log.until((e) => e.type === 'turn.done');
  const starts = log.of('item.start').filter((e) => e.kind !== 'tool');
  assert.deepEqual(starts.map((e) => e.kind), ['thinking', 'text']);
  const shown = (id) => log.of('item.delta').filter((e) => e.id === id).reduce((text, e) => (e.replace ? '' : text) + e.text, '');
  assert.deepEqual(starts.map((e) => shown(e.id)), ['Second plan', 'The whole answer']);
});

test('pi: an overflow compaction and its retry stay inside the one turn', async (t) => {
  const { driver, log } = livePi(t, 'overflow');
  await driver.send('too much');
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(log.of('turn.done').length, 1);
  assert.equal(log.of('error').length, 0, 'a reply that succeeds after compaction has no error');
  const retried = log.of('item.start').find((e) => e.kind === 'text');
  assert.equal(retried.turnId, done.turnId, 'the retried answer belongs to the turn');
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
});

for (const enabled of [true, false]) for (const [scenario, cls, error] of [
  ['retry-exhausted', PiDriver, 'Too many requests'],
  ['omp-provider-error', OmpDriver, 'The model is at capacity.'],
]) test(`${scenario} fails the reply with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const { driver, log } = livePi(t, scenario, { cls, deliveryMode: () => enabled });
  await driver.send('Answer me');
  const done = await log.until(e => e.type === 'turn.done');
  assert.equal(done.status, 'error');
  assert.equal(done.error, error);
  assert.deepEqual(log.of('error').map(({ turnId, message, kind }) => ({ turnId, message, kind })), [
    { turnId: done.turnId, message: error, kind: 'provider-reply' },
  ]);
  assert.equal(log.of('turn.done').length, 1);
});

test('Pi reports the failed reply before the next reply begins in the same read', async t => {
  const { driver, log } = livePi(t, 'failed-replay');
  await driver.send('Answer me');
  await log.until(e => e.type === 'error' && e.kind === 'provider-reply');
  const events = log.events;
  const failure = events.findIndex(e => e.type === 'error' && e.kind === 'provider-reply');
  assert.equal(events[failure].turnId, log.of('turn.start')[0].turnId);
  assert.equal(events[failure].message, 'Too many requests');
  assert.ok(events.slice(failure + 1).filter(e => e.type === 'status').every(e => e.status === 'working'));
  assert.equal(driver.status, 'working');
});

test('a Pi follow-up before settlement keeps the failure on the first reply', async t => {
  const { driver, log } = livePi(t, 'failed-follow-up', { deliveryMode: () => true });
  await driver.send('First message');
  await driver.send('Follow-up message');
  // The fake agent starts its follow-up only after Helm sees it was accepted.
  await driver.setEffort('high');

  const [first, second] = log.of('turn.start');
  assert.deepEqual(log.of('turn.done').map(e => e.turnId), [first.turnId, second.turnId]);
  assert.deepEqual(log.of('turn.done').map(e => e.status), ['error', 'ok']);
  assert.deepEqual(log.of('error').map(e => [e.turnId, e.message]), [[first.turnId, 'Too many requests']]);
  const events = log.events.map((event, i) => ({ ...event, seq: i + 1 }));
  const connection = new EventEmitter();
  connection.rpc = async () => ({ events, last: events.length, pending: [] });
  let output = '';
  const chat = new ManagedChat(connection, 's', { write: text => { output += text; } });
  t.after(() => chat.close());
  await chat.sync();
  assert.match(output, /\[error\] Too many requests/);
  assert.equal(output.match(/\[ok\]/g)?.length, 1);
});

test('a Pi follow-up within the same cycle keeps its own provider failure', async t => {
  const { driver, log } = livePi(t, 'failed-inner-follow-up', { deliveryMode: () => true });
  await driver.send('First message');
  await driver.send('Follow-up message');
  await driver.setEffort('high');
  const [first, second] = log.of('turn.start');
  const receipt = log.events.findIndex(event => event.type === 'input.receipt' && event.turnId === second.turnId);
  assert.ok(receipt >= 0 && receipt < log.events.findIndex(event => event.type === 'item.start' && event.id === 'follow-up-tool'));
  assert.deepEqual(log.of('error').map(e => [e.turnId, e.message]), [[second.turnId, 'The follow-up model refused.']]);
  const events = log.events.map((event, i) => ({ ...event, seq: i + 1 }));
  const connection = new EventEmitter();
  connection.rpc = async () => ({ events, last: events.length, pending: [] });
  let output = '';
  const chat = new ManagedChat(connection, 's', { write: text => { output += text; } });
  t.after(() => chat.close());
  await chat.sync();
  assert.deepEqual(log.of('turn.done').map(e => e.turnId), [first.turnId, second.turnId]);
  assert.deepEqual(log.of('turn.done').map(e => e.status), ['ok', 'error']);
  assert.match(output, /\[error\] The follow-up model refused\./);
  assert.equal(output.match(/\[ok\]/g)?.length, 1);
});

test('a Pi follow-up rewritten by an extension keeps its own provider failure', async t => {
  const { driver, log } = livePi(t, 'failed-inner-follow-up-rewritten', { deliveryMode: () => true });
  await driver.send('First message');
  await driver.send('Follow-up message');
  await driver.setEffort('high');
  const [first, second] = log.of('turn.start');
  assert.deepEqual(log.of('turn.done').map(e => e.turnId), [first.turnId, second.turnId]);
  assert.deepEqual(log.of('error').map(e => [e.turnId, e.message]), [[second.turnId, 'The follow-up model refused.']]);
});

test('omp: auto compaction after the turn reads as working, then idle', async (t) => {
  const { driver, log } = livePi(t, 'omp-compact', { cls: OmpDriver });
  await driver.send('big context');
  await log.until((e) => e.type === 'turn.done');
  await log.until((e) => e.type === 'item.start' && e.name === 'compact');
  assert.equal(driver.status, 'working');
  await log.until((e) => e.type === 'item.done' && e.id.startsWith('compact-'));
  assert.equal(driver.status, 'idle');
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle', 'working', 'idle']);
});

test('pi: /compact is working until the summary is written', async (t) => {
  const { driver, log } = livePi(t, 'plain', { env: { FAKE_COMPACT_MS: '200' } });
  const compacting = driver.compact();
  await log.until((e) => e.type === 'item.start' && e.name === 'compact');
  assert.equal(driver.status, 'working');
  await compacting;
  assert.equal(driver.status, 'idle');
});

test('pi: a prompt an extension answers without the model still ends', async (t) => {
  const { driver, log } = livePi(t, 'ext-command');
  await driver.send('/hello');
  const done = await log.until((e) => e.type === 'turn.done', 3000);
  assert.equal(done.status, 'ok');
  assert.equal(driver.status, 'idle');
});

test('omp: prompt_result agentInvoked:false ends the turn', async (t) => {
  const { driver, log } = livePi(t, 'omp-ext', { cls: OmpDriver });
  await driver.send('/hello');
  const done = await log.until((e) => e.type === 'turn.done', 3000);
  assert.equal(done.status, 'ok');
  assert.equal(driver.status, 'idle');
});

test('pi: answering one of two dialogs keeps "needs you"', async (t) => {
  const { driver, log } = livePi(t, 'dialogs');
  await driver.send('two asks');
  await log.until(() => log.of('permission.request').length === 2);
  const [a, b] = log.of('permission.request');
  await driver.answer(a.requestId, { option: 'allow' });
  assert.equal(driver.status, 'blocked');
  await driver.answer(b.requestId, { option: 'allow' });
  assert.equal(driver.status, 'working');
  await log.until((e) => e.type === 'turn.done');
  assert.equal(driver.status, 'idle');
});

test('pi: a stop closes the open questions, and the reply ends', async (t) => {
  const { driver, log } = livePi(t, 'dialogs');
  await driver.send('two asks');
  await log.until(() => log.of('permission.request').length === 2);
  await driver.interrupt();
  assert.deepEqual(log.of('permission.resolved').map((e) => e.decision), ['cancelled', 'cancelled']);
  assert.equal((await log.until((e) => e.type === 'turn.done')).status, 'interrupted');
  assert.equal(driver.status, 'idle');
});

/** Helm's own Pi extension, as a file that the fake agent can load. */
const helmExtension = (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-pi-extension-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const outfile = join(dir, 'helm-settings.mjs');
  buildSync({ entryPoints: [PI_SETTINGS_EXTENSION], outfile, bundle: true, platform: 'node', format: 'esm', logLevel: 'error' });
  return outfile;
};

for (const [name, scenario, cls] of [['pi', 'cancelled-question', PiDriver], ['omp', 'omp-cancelled-question', OmpDriver]]) {
  test(`${name}: a question that its add-on cancels closes, and the next message arrives`, async (t) => {
    const { driver, log } = livePi(t, scenario, { cls, env: name === 'pi' ? { FAKE_EXTENSION: helmExtension(t) } : {} });
    await driver.send('ask');
    await log.until((e) => e.type === 'permission.request' && e.requestId === 'q');
    assert.equal(driver.status, 'blocked');
    await driver.setEffort('high'); // the fake add-on cancels its question now
    await log.until((e) => e.type === 'turn.done');
    assert.deepEqual(log.of('permission.resolved').map((e) => [e.requestId, e.decision]), [['q', 'cancelled']]);
    assert.equal(driver.pending.size, 0);
    assert.equal(driver.status, 'idle');
    await driver.send('next');
    await log.until(() => log.of('turn.done').length === 2);
    assert.ok(log.of('item.delta').some((e) => e.text === 'answer'));
    assert.equal(driver.status, 'idle');
  });
}

test('pi: a cancelled question leaves another open question alone, also after a restart', async (t) => {
  const { driver, log } = livePi(t, 'cancelled-question', { env: { FAKE_EXTENSION: helmExtension(t), FAKE_BACKGROUND_ASK: '1' } });
  await driver.send('ask');
  await log.until((e) => e.type === 'permission.request' && e.requestId === 'q');
  assert.deepEqual([...driver.pending.keys()], ['background', 'q']);
  await driver.setEffort('high'); // the fake add-on cancels its question now
  await log.until((e) => e.type === 'turn.done');
  assert.deepEqual([...driver.pending.keys()], ['background']);
  assert.equal(driver.status, 'blocked');

  const asks = log.of('permission.request');
  const closed = JSON.stringify({ closed: asks.find((e) => e.requestId === 'q').dialogKey });
  const child = spawn(process.execPath, ['-e', `process.stdin.on("data", d => { for (const l of String(d).trim().split("\\n")) { const m = JSON.parse(l); console.log(JSON.stringify({ id: m.id, type: "response", command: m.type, success: true, data: {} })); } });
    console.log(JSON.stringify({ type: "extension_ui_request", id: "s", method: "setStatus", statusKey: "helm-dialog", statusText: ${JSON.stringify(closed)} }))`],
  { stdio: ['pipe', 'pipe', 'ignore'] });
  const next = new PiDriver({ cmd: '/bin/false', args: [], cwd: tmpdir(), env: {}, procHost: heldBy(child), procId: 's',
    openTurn: () => null, pendingEvents: () => asks, resumeEvents: () => [] });
  t.after(() => next.kill());
  const after = collect(next);
  await next.start();
  await after.until((e) => e.type === 'permission.resolved');
  assert.deepEqual([...next.pending.keys()], ['background']);
});

test('pi: a question closes when its time is over, also after a restart', async (t) => {
  const { driver, log } = livePi(t, 'dialogs', { env: { FAKE_ASK_MS: '30' } });
  await driver.send('two asks');
  await log.until(() => log.of('permission.resolved').length === 2);
  assert.equal(driver.pending.size, 0);
  assert.equal(driver.status, 'working');

  const ask = log.of('permission.request')[0];
  const child = spawn(process.execPath, ['-e', 'process.stdin.on("data", d => { for (const l of String(d).trim().split("\\n")) { const m = JSON.parse(l); console.log(JSON.stringify({ id: m.id, type: "response", command: m.type, success: true, data: {} })); } })'],
    { stdio: ['pipe', 'pipe', 'ignore'] });
  const next = new PiDriver({ cmd: '/bin/false', args: [], cwd: tmpdir(), env: {}, procHost: heldBy(child), procId: 's',
    openTurn: () => null, pendingEvents: () => [ask], resumeEvents: () => [] });
  t.after(() => next.kill());
  const after = collect(next);
  await next.start();
  await after.until((e) => e.type === 'permission.resolved' && e.requestId === ask.requestId);
  assert.equal(next.pending.size, 0);
});

test('pi: a palette read and a send during a cold start share one finished start', async (t) => {
  // The palette starts the agent first; the send must wait for that whole
  // start - the version check included - not prompt a half-started one
  // that would take agent_end for the end of a compacting turn.
  const spawns = join(mkdtempSync(join(tmpdir(), 'helm-pi-spawns-')), 'n');
  const { driver, log } = livePi(t, 'post-compact', { env: { FAKE_SPAWNS: spawns, FAKE_VERSION_MS: '300' } });
  const commands = driver.availableCommands();
  await driver.send('hello');
  await commands;
  await log.until((e) => e.type === 'turn.done');
  assert.equal(readFileSync(spawns, 'utf8').trim().split('\n').length, 1, 'one pi process');
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
});

test('pi: a message that a stop refuses leaves the chat idle', async (t) => {
  const { driver, log } = livePi(t, 'plain');
  const refused = { beforeWrite: () => { throw new Error('stopped'); } };
  await assert.rejects(driver.send('one', refused), /stopped/);
  assert.equal(driver.status, 'idle');
  await driver.interrupt();
  await driver.send('two');
  assert.equal((await log.until((e) => e.type === 'turn.done')).status, 'ok');
});

test('pi: a start that fails settles back to idle', async () => {
  const d = new PiDriver({ cmd: 'pi', env: {}, args: [], cwd: '/no/such/folder/for/helm' });
  const log = collect(d);
  await assert.rejects(d.send('hello'), /does not exist/);
  assert.deepEqual(log.of('status').map((e) => e.status), ['working', 'idle']);
});

for (const [name, open, expect] of [
  ['a turn whose end was lost while helm restarted settles', 'turn-lost', { turnId: 'turn-lost', status: 'ok' }],
  ['an unsent ticket is closed as undelivered', 'local-ticket', { turnId: 'local-ticket', status: 'interrupted' }],
]) {
  test(`pi adopt: ${name}; the saved busy status is corrected`, async (t) => {
    const { cmd, dir, env } = livePi(t, 'plain');
    const child = spawn(cmd, ['--mode', 'rpc'], { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    t.after(() => child.kill());
    const driver = new PiDriver({
      cmd, args: [], cwd: dir, env,
      procHost: heldBy(child), procId: 'p1',
      openTurn: () => open, pendingEvents: () => [],
      resumeEvents: () => [{ type: 'turn.start', turnId: open, text: 'hi' }],
    });
    driver.status = 'working'; // what the record remembered
    const log = collect(driver);
    await driver.start();
    const done = log.of('turn.done');
    assert.equal(done.length, 1);
    assert.equal(done[0].turnId, expect.turnId);
    assert.equal(done[0].status, expect.status);
    assert.equal(driver.status, 'idle');
  });
}

test('pi adopt: a process still running keeps its turn working', async (t) => {
  const { cmd, dir, env } = livePi(t, 'plain', { env: { FAKE_STREAMING: '1' } });
  const child = spawn(cmd, ['--mode', 'rpc'], { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const driver = new PiDriver({
    cmd, args: [], cwd: dir, env,
    procHost: heldBy(child), procId: 'p2',
    openTurn: () => 'turn-live', pendingEvents: () => [],
  });
  driver.status = 'working';
  const log = collect(driver);
  await driver.start();
  assert.equal(log.of('turn.done').length, 0);
  assert.equal(driver.status, 'working');
});

test('pi adopt: the message that Pi was writing is not shown again, and the price is of the whole reply', async () => {
  let read;
  const lines = (...frames) => read(frames.map((frame) => JSON.stringify(frame) + '\n').join(''));
  const pipe = { onData: (cb) => { read = cb; }, onExit: () => {}, end: () => {}, kill: () => {}, detach: () => {},
    write: (line) => { const { id, type } = JSON.parse(line); lines({ id, type: 'response', command: type, success: true, data: { isStreaming: true } }); } };
  const events = [{ type: 'turn.start', turnId: 'turn-a' },
    { type: 'item.start', id: 'k1:0', turnId: 'turn-a', kind: 'thinking' }, { type: 'item.done', id: 'k1:0' },
    { type: 'reply.usage', turnId: 'turn-a', usage: { input: 5, output: 1, cost: { total: 0.5 } } },
    { type: 'item.start', id: 'm1:1', turnId: 'turn-a', kind: 'text' }];
  const driver = new PiDriver({ cmd: '/bin/false', args: [], cwd: tmpdir(), env: {}, procHost: { hasProc: () => true, procPipe: () => pipe }, procId: 's',
    openTurn: () => 'turn-a', resumeEvents: () => events });
  const log = collect(driver);
  await driver.start();
  const content = [{ type: 'thinking', text: 'plan' }, { type: 'text', text: 'All done.' }];
  lines({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 1, delta: ' done.' } },
    { type: 'message_end', message: { role: 'assistant', content } });
  assert.deepEqual(log.of('item.start'), []);
  assert.deepEqual(log.of('item.delta').map((e) => [e.id, e.text]), [['m1:1', ' done.']]);
  assert.deepEqual(log.of('item.done').map((e) => e.id), ['m1:1']);
  lines({ type: 'message_start', message: { role: 'assistant', content: [] } },
    { type: 'message_end', message: { role: 'assistant', content, usage: { input: 7, output: 2, cost: { total: 0.25 } } } });
  assert.equal(log.of('item.start').length, 2);
  assert.ok(log.of('item.start').every((e) => !events.some((old) => old.id === e.id)));
  // The price is for all model calls, also the one before the restart.
  lines({ type: 'message_end', message: { role: 'assistant', content: [], usage: { input: 1, output: 1, cost: { total: 0.125 } } } },
    { type: 'agent_end', messages: [{ role: 'assistant', content: [], usage: { input: 1, output: 1, cost: { total: 0.125 } } }] }, { type: 'agent_settled' });
  const [{ usage, costUsd }] = log.of('turn.done');
  assert.deepEqual([usage.input, usage.output, costUsd], [13, 4, 0.875]);
});

test('pi: a cycle the agent starts by itself is its own turn, open through a quiet gap until it settles', async (t) => {
  const { driver, log } = livePi(t, 'wake');
  await driver.send('go');
  await log.until((e) => e.type === 'turn.done');
  const first = log.of('turn.start')[0];
  const wake = await log.until((e) => e.type === 'turn.start' && e.wake === true);
  assert.equal(wake.text, '');
  assert.match(wake.turnId, /^wake-/);
  await log.until((e) => e.type === 'item.done' && e.id.startsWith('m') && log.of('item.start').some((s) => s.id === e.id && s.turnId === wake.turnId));
  // Then half a second of quiet, then more words. The quiet is not the end.
  const after = await log.until((e) => e.type === 'item.delta' && e.text.includes('background finished'));
  const done = await log.until((e) => e.type === 'turn.done' && e.turnId === wake.turnId);
  assert.equal(done.status, 'ok');
  await log.until((e) => e.type === 'status' && e.status === 'idle' && log.events.indexOf(e) > log.events.indexOf(done));
  const between = log.events.slice(log.events.indexOf(wake), log.events.indexOf(after));
  assert.ok(!between.some((e) => e.type === 'turn.done' || (e.type === 'status' && e.status === 'idle')),
    'a quiet gap does not close the wake-up');
  const texts = log.of('item.start').filter((e) => e.kind === 'text').map((e) => e.turnId);
  assert.deepEqual(texts, [first.turnId, wake.turnId, wake.turnId]);
  // The repeated settle is already written when the agent reads the next prompt.
  await driver.send('again');
  const next = await log.until((e) => e.type === 'turn.done' && ![first.turnId, wake.turnId].includes(e.turnId));
  assert.deepEqual(log.of('turn.done').map((e) => e.turnId), [first.turnId, wake.turnId, next.turnId],
    'each turn closes once, the repeated settle closes nothing');
});

// -------------------------------------------------- steering (live fake)
//
// Pi (1.5.2, core/agent-session.js) and OMP queue a prompt sent with
// streamingBehavior 'steer' and read it after the tool calls of the
// current step, before the next model call. The command response has the
// request ID. A text echo without that ID cannot identify the message.

test('pi: a steered message goes in as a steer and reports its numbered receipt', async (t) => {
  const { driver, log } = livePi(t, 'steer', { deliveryMode: () => true });
  await driver.send('long task');
  await log.until((e) => e.type === 'item.start' && e.id === 't1');
  await driver.steer('also check the docs', [], { inputId: 'local-1' });
  const read = await log.until((e) => e.type === 'input.consumed');
  assert.deepEqual(read, { type: 'input.consumed', text: 'also check the docs', inputId: 'local-1' });
  // Pi confirms the numbered request after it drains the running turn.
  const order = log.events.map((e) => e.type === 'item.done' && e.id === 't1' ? 'tool.done' : e.type);
  assert.ok(order.indexOf('tool.done') < order.indexOf('input.consumed'));
  const done = await log.until((e) => e.type === 'turn.done');
  assert.ok(log.events.indexOf(read) < log.events.findIndex(event => event.type === 'item.start' && event.kind === 'text'),
    'the single queued steer is confirmed by its echo before the reply');
  assert.equal(done.status, 'ok');
  assert.equal(log.of('turn.start').length, 1, 'a steer is not a turn of its own');
  assert.equal(log.of('input.failed').length, 0);
});

test('pi: checking a numbered steer leaves it unread so Stop can drop it', async t => {
  const { cmd, dir, env } = livePi(t, 'steer-stop');
  const child = spawn(cmd, ['--mode', 'rpc'], { cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill());
  const host = heldBy(child);
  const attach = host.procPipe.bind(host);
  const clientId = '11111111-1111-1111-1111-111111111111';
  host.procPipe = id => ({
    ...attach(id),
    receipt: async () => ({ id: `helm-input-${clientId}`, command: 'prompt', success: true, disposition: 'queued' }),
  });
  const driver = new PiDriver({ cmd, cwd: dir, env, procHost: host, procId: 'held' });
  const log = collect(driver);
  await driver.send('long task');
  await log.until(e => e.id === 't1');
  await driver.steer('Wait for approval', [], { inputId: 'queued', clientId, legacyEcho: false });
  await driver.checkDelivery?.({ inputId: 'queued', clientId });
  await driver.interrupt();
  await log.until(e => e.type === 'turn.done');
  assert.equal(log.of('input.consumed').length, 0);
});

test('pi: a steer the agent refuses comes back as not sent', async (t) => {
  const { driver, log } = livePi(t, 'steer-refuse');
  await driver.send('long task');
  await log.until((e) => e.type === 'item.start' && e.id === 't1');
  await assert.rejects(driver.steer('later', [], { inputId: 'local-2' }), (err) => err.deliveryNotSent === true && /not now/.test(err.message));
  assert.equal(log.of('input.consumed').length + log.of('input.failed').length, 0);
});

test('pi: the inbox can return while Pi has not answered a steer', { timeout: 3_000 }, async t => {
  const { driver, log } = livePi(t, 'steer-silent', { env: { FAKE_VERSION: '1.5.2' } });
  await driver.send('long task');
  await log.until(e => e.type === 'item.start' && e.id === 't1');
  void driver.steer('helper message', [], { inputId: 'waiting' }).catch(() => {});
  assert.deepEqual(driver.pendingSteerInputs, ['waiting']);
  await assert.rejects(driver.withdrawQueuedSteers('waiting', () => false), /Pi still holds this message/);
  assert.deepEqual(driver.pendingSteerInputs, ['waiting']);
});

test('pi: no steer goes to an agent that is not replying', async (t) => {
  const { driver } = livePi(t, 'plain');
  await assert.rejects(driver.steer('hello'), (err) => err.deliveryNotSent === true);
});

for (const legacyEcho of [false, true]) test(`pi: an unread ${legacyEcho ? 'legacy' : 'numbered'} steer fails when the agent exits`, async (t) => {
  const { driver, log } = livePi(t, 'steer-exit');
  await driver.send('long task');
  await log.until((e) => e.type === 'item.start' && e.id === 't1');
  await driver.steer('one more thing', [], { inputId: 'local-3', legacyEcho }).catch(() => {});
  const failed = await log.until((e) => e.type === 'input.failed');
  assert.equal(failed.inputId, 'local-3');
  assert.match(failed.error, legacyEcho ? /Pi exited before reading this message/ : /Pi stopped before confirming this message/);
  assert.equal(Boolean(failed.deliveryUncertain), !legacyEcho);
  assert.equal(log.of('input.failed').length, 1);
});

test('pi: a stop takes unread steered messages back from the agent', async (t) => {
  const { driver, log } = livePi(t, 'steer-stop', { env: { FAKE_VERSION: '1.5.2' } });
  await driver.send('long task');
  await log.until((e) => e.type === 'item.start' && e.id === 't1');
  await driver.steer('never mind', [], { inputId: 'local-4' });
  assert.equal(driver.dropsHandedOnInterrupt, true);
  await driver.interrupt();
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'interrupted');
  // Dropped quietly: Helm puts it back in line itself.
  assert.equal(log.of('input.consumed').length + log.of('input.failed').length, 0);
});

test('pi: a stop in legacy mode keeps two helper messages that Pi already read', async t => {
  const { driver, log } = livePi(t, 'steer-stop', { env: { FAKE_VERSION: '1.5.2', FAKE_READ_BEFORE_STOP: '1' } });
  await driver.send('long task');
  await log.until(event => event.type === 'item.start' && event.id === 't1');
  await driver.steer('First helper message', [], { inputId: 'first', legacyEcho: true, beforeWrite() {} });
  await driver.steer('Second helper message', [], { inputId: 'second', legacyEcho: true, beforeWrite() {} });
  await driver.interrupt();
  await log.until(event => event.type === 'turn.done');
  assert.deepEqual(log.of('input.consumed').map(event => event.inputId), ['first', 'second']);
});

test('Pi drops the old queue picture reference when it reads the send', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-pi-picture-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { driver, log } = livePi(t, 'plain', { deliveryMode: () => false });
  const id = 'chat', messageId = '4'.repeat(32);
  const picture = { filename: 'photo.png', mime: 'image/png', data: 'iVBORw0KGgo=' };
  const events = new EventLog(join(dir, 'events'));
  let ticket;
  const legacy = new LegacyInputDelivery({
    events, machineInputDelivery: { enabled: false }, get: () => ({ driver: 'pi' }), turnState: () => null,
    input: async (_id, text, { turnId }) => {
      ticket = turnId;
      events.append(id, { type: 'turn.start', turnId, text, queued: true });
      return { ok: true };
    },
  }, { dir });
  await legacy.deliver({ id, messageId, data: 'Look at this', attachments: [picture] });
  assert.ok(legacy.receipt(messageId).request.attachments[0].savedPicture);
  driver.on('event', event => {
    if (event.type === 'input.receipt') legacy.markRead(id, event.inputId);
  });
  await driver.sendWithAttachments('Look at this', [picture], { inputId: ticket, numbered: false });
  await log.until(event => event.type === 'turn.done');
  assert.equal(legacy.receipt(messageId).request, undefined);
  assert.equal(legacy.receipt(messageId).read, undefined);
});

test('pi: an older pi without clear_queue keeps handed messages through a stop', async (t) => {
  const { driver } = livePi(t, 'plain', { env: { FAKE_VERSION: '0.82.1' } });
  await driver.start();
  assert.equal(driver.dropsHandedOnInterrupt, false);
});

test('omp: a steer that fails after omp accepted it fails by name', async (t) => {
  const { driver, log } = livePi(t, 'omp-steer-error', { cls: OmpDriver });
  await driver.send('long task');
  await log.until((e) => e.type === 'item.start' && e.id === 't1');
  await driver.steer('see this picture', [], { inputId: 'local-5' });
  const failed = await log.until((e) => e.type === 'input.failed');
  assert.equal(failed.inputId, 'local-5');
  assert.equal(failed.error, 'image too big');
  await log.until((e) => e.type === 'turn.done');
  assert.equal(log.of('input.consumed').length, 0);
  assert.equal(driver.dropsHandedOnInterrupt, false, 'omp has no way to drop a queued message');
});
