import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { collect } from './helpers.mjs';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-agy-acp-home-'));
const { AgyAcpDriver, agyAcpMarker, normalizeAgyModel, agyReplyUsage, _resetAgyAcpChecks } =
  await import('../packages/connect/src/drivers/agy-acp.js');
const { AgyDriver } = await import('../packages/connect/src/drivers/agy.js');
const { isInteractiveProc } = await import('../packages/connect/src/engines.js');
const { cacheRatesFor, priceBucket } = await import('../packages/usage/src/pricing.js');

const FAKE_ACP = `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (process.env.ARGS_LOG) fs.appendFileSync(process.env.ARGS_LOG, JSON.stringify(args) + '\\n');
if (args.includes('acp') && args.includes('--help')) {
  if (process.env.NO_ACP === '1') { console.error('unknown command: acp'); process.exit(1); }
  console.log('Usage: agy acp [flags]');
  process.exit(0);
}
if (!args.includes('acp')) process.exit(2);
let buf = '';
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const configOptions = [
  { id: 'model', name: 'Model', category: 'model', type: 'select', currentValue: 'gemini-helium',
    options: [{ value: 'gemini-helium', name: 'Gemini Helium' }, { value: 'gemini-4-hydrogen', name: 'Gemini Hydrogen' }] },
  { id: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select', currentValue: 'high',
    options: [{ value: 'low', name: 'Low' }, { value: 'medium', name: 'Medium' }, { value: 'high', name: 'High' }, { value: 'xhigh', name: 'Extra' }] },
  { id: 'mode', name: 'Mode', category: 'mode', type: 'select', currentValue: 'default',
    options: [{ value: 'default', name: 'Default' }, { value: 'accept-edits', name: 'Accept edits' }, { value: 'auto', name: 'Auto' }, { value: 'plan', name: 'Plan' }] },
];
const setOpt = (id, value) => {
  const o = configOptions.find(x => x.id === id);
  if (o) o.currentValue = value;
  return configOptions;
};
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const m = JSON.parse(line);
    if (process.env.WIRE_LOG) fs.appendFileSync(process.env.WIRE_LOG, line + '\\n');
    if (m.method === 'initialize') {
      const reply = () => out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } } } });
      const delay = Number(process.env.INIT_DELAY_MS || 0);
      if (delay) setTimeout(reply, delay); else reply();
    } else if (m.method === 'session/new' || m.method === 'session/resume') {
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId: m.params.sessionId || 'acp-conv-1', configOptions } });
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId || 'acp-conv-1',
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'compact', description: 'Compact' }] } } });
    } else if (m.method === 'session/set_config_option') {
      out({ jsonrpc: '2.0', id: m.id, result: { configOptions: setOpt(m.params.configId, m.params.value) } });
    } else if (m.method === 'session/prompt') {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: m.params.sessionId,
        update: { sessionUpdate: 'usage_update', used: 100, size: 1000,
          _meta: { antigravity: { turnUsage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, thoughtTokens: 10, totalTokens: 100 } } } } } });
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn',
        usage: { inputTokens: 80, outputTokens: 20, cachedReadTokens: 0, thoughtTokens: 10, totalTokens: 100 } } });
    }
  }
});
`;

function makeFakeAgy(t) {
  const dir = mkdtempSync(join(tmpdir(), 'helm-agy-acp-'));
  t.after(() => { _resetAgyAcpChecks(); rmSync(dir, { recursive: true, force: true }); });
  const cmd = join(dir, 'agy-fake');
  writeFileSync(cmd, FAKE_ACP);
  chmodSync(cmd, 0o755);
  return { dir, cmd, argsLog: join(dir, 'args.jsonl'), wireLog: join(dir, 'wire.jsonl') };
}

test('agy-acp: profile args precede acp --stdio, explicit effort wins, auto stays distinct from yolo', async t => {
  const fake = makeFakeAgy(t);
  const driver = new AgyAcpDriver({
    cmd: fake.cmd, args: ['1'], cwd: fake.dir,
    env: { ARGS_LOG: fake.argsLog, WIRE_LOG: fake.wireLog },
    model: 'gemini-helium-xhigh', effort: 'low', mode: 'auto',
  });
  t.after(() => driver.kill());
  const log = collect(driver);
  assert.deepEqual(driver.args, ['1', 'acp', '--stdio']);
  await driver.send('hello');
  const done = await log.until(e => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.deepEqual(done.usage, { input: 80, output: 20, cacheRead: 0, cacheWrite: 0 });
  const wire = readFileSync(fake.wireLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  const sets = wire.filter(m => m.method === 'session/set_config_option').map(m => [m.params.configId, m.params.value]);
  assert.deepEqual(sets, [['model', 'gemini-helium'], ['mode', 'auto'], ['thought_level', 'low']]);
  assert.equal(log.of('settings').some(e => e.effort === 'xhigh'), false);
  assert.equal(driver.splitModel, 'gemini-helium-xhigh');
  assert.equal(driver.mode, 'auto');
  assert.deepEqual(await driver.availableCommands(), [{ name: 'compact', description: 'Compact', source: 'agy' }]);
  await driver.sendWithAttachments('look', [{ mime: 'image/png', data: 'aGVsbG8=' }]);
  await log.until(() => log.of('turn.done').length === 2);
  const wire2 = readFileSync(fake.wireLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(wire2.some(m => m.method === 'session/prompt' && m.params.prompt.some(p => p.type === 'image')));
  await driver.setMode('yolo');
  assert.deepEqual(driver.args, ['1', 'acp', '--stdio', '--dangerously-skip-permissions']);
  await driver.send('after yolo');
  await log.until(() => log.of('turn.done').length === 3);
  const spawnArgs = readFileSync(fake.argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(spawnArgs.some(a => a[0] === '1' && a[1] === 'acp' && a[2] === '--stdio' && !a.includes('--dangerously-skip-permissions')));
  assert.ok(spawnArgs.some(a => a[0] === '1' && a[1] === 'acp' && a[2] === '--stdio' && a.includes('--dangerously-skip-permissions')));
});

test('agy-acp: fails cleanly before spawn when agy lacks ACP support', async t => {
  const fake = makeFakeAgy(t);
  const driver = new AgyAcpDriver({ cmd: fake.cmd, args: [], cwd: fake.dir, env: { NO_ACP: '1' } });
  t.after(() => driver.kill());
  await assert.rejects(() => driver.start(), /Run `agy update`/);
});

test('agy-acp: adopts legacy live stream-json procs with AgyDriver and marks/cleans hosted ACP procs', async t => {
  const legacyId = 'legacy-test-1';
  rmSync(agyAcpMarker(legacyId), { force: true });
  const legacyHost = { hasProc: (id) => id === legacyId };
  assert.ok(new AgyAcpDriver({ cmd: '/bin/true', cwd: '/tmp', procHost: legacyHost, procId: legacyId }) instanceof AgyDriver);
  assert.equal(existsSync(agyAcpMarker(legacyId)), false);

  const fake = makeFakeAgy(t);
  const procId = 'acp-hosted-1';
  rmSync(agyAcpMarker(procId), { force: true });
  let live = null;
  let spawnCount = 0;
  const { spawn } = await import('node:child_process');
  const host = {
    hasProc: (id) => id === procId && !!live,
    async openProc(_id, spec) {
      spawnCount++;
      const child = spawn(spec.cmd, spec.args, { cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe'] });
      let exitRes = null, exitCb = null;
      const done = (r) => { if (!exitRes) { exitRes = r; exitCb?.(r); } };
      child.on('exit', (code, signal) => done({ code, signal }));
      live = {
        write: (d) => child.stdin.write(d),
        end: () => child.stdin.end(),
        kill: (s) => child.kill(s),
        onData: (cb) => child.stdout.setEncoding('utf8').on('data', cb),
        onExit: (cb) => { exitCb = cb; if (exitRes) queueMicrotask(() => cb(exitRes)); },
        detach: () => {},
      };
      child.on('exit', () => { live = null; });
    },
    procPipe: () => live,
  };
  const first = new AgyAcpDriver({ cmd: fake.cmd, args: [], cwd: fake.dir, env: {}, procHost: host, procId });
  await first.start();
  assert.equal(existsSync(agyAcpMarker(procId)), true);
  assert.equal(spawnCount, 1);
  await first.suspend();
  assert.equal(existsSync(agyAcpMarker(procId)), true);
  const second = new AgyAcpDriver({ cmd: fake.cmd, args: [], cwd: fake.dir, env: {}, procHost: host, procId });
  assert.ok(second instanceof AgyAcpDriver);
  await second.start();
  assert.equal(spawnCount, 1);
  await second.kill();
  assert.equal(existsSync(agyAcpMarker(procId)), false);
});

test('agy-acp: switching yolo to ask during startup restarts without skip-permissions before sending', async t => {
  const fake = makeFakeAgy(t);
  const driver = new AgyAcpDriver({
    cmd: fake.cmd, args: [], cwd: fake.dir,
    env: { ARGS_LOG: fake.argsLog, WIRE_LOG: fake.wireLog, INIT_DELAY_MS: '120' }, mode: 'yolo',
  });
  t.after(() => driver.kill());
  const log = collect(driver);
  const sending = driver.send('safe prompt');
  // Wait until the initial YOLO process has spawned, before initialize returns.
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    if (existsSync(fake.argsLog) && readFileSync(fake.argsLog, 'utf8').includes('--dangerously-skip-permissions')) break;
    await new Promise(r => setTimeout(r, 10));
  }
  await driver.setMode('ask');
  await sending;
  const done = await log.until(e => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  const spawnArgs = readFileSync(fake.argsLog, 'utf8').trim().split('\n').map(l => JSON.parse(l))
    .filter(a => a.includes('acp') && a.includes('--stdio'));
  assert.ok(spawnArgs.length >= 2);
  assert.ok(spawnArgs[0].includes('--dangerously-skip-permissions'));
  assert.ok(!spawnArgs.at(-1).includes('--dangerously-skip-permissions'));
});

test('agy-acp: normalizeAgyModel, agyReplyUsage, engines nonInteractiveSub and pricing', () => {
  const catalog = { models: ['gemini-helium', 'gemini-4-hydrogen'] };
  assert.deepEqual(normalizeAgyModel('gemini-helium-xhigh', catalog), { model: 'gemini-helium', effort: 'xhigh' });
  assert.deepEqual(normalizeAgyModel('gemini-helium', catalog), { model: 'gemini-helium', effort: null });
  assert.deepEqual(agyReplyUsage({ _meta: { antigravity: { turnUsage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 3, totalTokens: 15 } } } }),
    { inputTokens: 10, outputTokens: 5, cachedReadTokens: 0, cachedWriteTokens: 0, thoughtTokens: 3, totalTokens: 15 });
  for (const sub of ['acp', 'server', 'conversations', 'usage', 'login', 'logout', 'agentview']) {
    assert.equal(isInteractiveProc('agy', ['agy', sub]), false, sub);
  }
  assert.deepEqual(cacheRatesFor('gemini-3.7-flash', 'agy'), cacheRatesFor('gemini-3.7-flash', 'antigravity'));
  assert.deepEqual(priceBucket('agy', 'gemini-3.7-flash', { input: 1e6, output: 1e6, cacheRead: 0 }),
    priceBucket('antigravity', 'gemini-3.7-flash', { input: 1e6, output: 1e6, cacheRead: 0 }));
  assert.equal(priceBucket('agy', 'gemini-helium-xhigh', { input: 1e6, output: 1e6, cacheRead: 1e6 }).total, 9.075);
  assert.equal(priceBucket('agy', 'gemini-3.8-flash', { input: 1e6 }, '2026-12-31T20:00:00Z').total, 0.75);
  assert.equal(priceBucket('agy', 'gemini-3.8-flash', { input: 1e6 }, '2027-01-02T00:00:00Z').total, 1.5);
  assert.equal(priceBucket('agy', 'gemini-5-neon', { input: 1000, output: 100 }), null);
  assert.ok(priceBucket('agy', 'claude-sonnet-4-6', { input: 1000, output: 100 }));
});

test('agy-acp: tool cards keep CommandLine, rawOutput, and diffs across later text updates; kill sends session/close', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-acp-polish-'));
  t.after(() => { _resetAgyAcpChecks(); rmSync(dir, { recursive: true, force: true }); });
  const wireLog = join(dir, 'wire.jsonl');
  const cmd = join(dir, 'agy-polish');
  writeFileSync(cmd, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args.includes('acp') && args.includes('--help')) { console.log('Usage: agy acp'); process.exit(0); }
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    fs.appendFileSync(${JSON.stringify(wireLog)}, line + '\\n');
    const m = JSON.parse(line);
    if (m.method === 'initialize') {
      out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1,
        agentCapabilities: { loadSession: true, sessionCapabilities: { close: {} }, promptCapabilities: { image: true } } } });
    } else if (m.method === 'session/new') {
      out({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-polish', configOptions: [] } });
    } else if (m.method === 'session/set_config_option') {
      out({ jsonrpc: '2.0', id: m.id, result: { configOptions: [] } });
    } else if (m.method === 'session/prompt') {
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-polish', update: {
        sessionUpdate: 'tool_call', toolCallId: 't1', name: 'edit_file', kind: 'edit',
        rawInput: { CommandLine: 'npm test' },
        content: [{ type: 'diff', path: 'a.js', oldText: '1', newText: '2' }],
      } } });
      out({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-polish', update: {
        sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed',
        rawOutput: { output: 'ok-from-raw' },
        content: [{ type: 'content', content: { type: 'text', text: '' } }],
      } } });
      out({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } });
    } else if (m.method === 'session/close') {
      out({ jsonrpc: '2.0', id: m.id, result: {} });
    }
  }
});
`);
  chmodSync(cmd, 0o755);
  const driver = new AgyAcpDriver({ cmd, args: [], cwd: dir, env: {} });
  const log = collect(driver);
  await driver.send('edit');
  await log.until(e => e.type === 'turn.done');
  const start = log.of('item.start').find(e => e.id === 't1');
  const done = log.of('item.done').find(e => e.id === 't1');
  assert.equal(start.name, 'edit_file');
  assert.equal(start.command, 'npm test');
  assert.equal(done.output, 'ok-from-raw');
  assert.equal(done.changes?.[0]?.path, 'a.js');
  await driver.kill();
  const wire = readFileSync(wireLog, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.ok(wire.some(m => m.method === 'session/close' && m.params.sessionId === 's-polish'));
});

test('acp: interrupt waits for cancel before next prompt, cancels late approvals, keeps failed card open, and returns error usage', async t => {
  const { AcpDriver } = await import('../packages/connect/src/drivers/acp.js');
  let n = 0;
  let pipeRef = null;
  const sent = [];
  const host = {
    hasProc: () => false,
    async openProc() {
      let data = () => {}, exit = () => {};
      pipeRef = {
        onData: (cb) => { data = cb; },
        onExit: (cb) => { exit = cb; },
        detach: () => {},
        end: () => queueMicrotask(() => exit({ code: 0 })),
        kill: () => queueMicrotask(() => exit({ code: 0 })),
        write: (line) => {
          const m = JSON.parse(line);
          sent.push(m);
          const say = (o) => queueMicrotask(() => data(JSON.stringify(o) + '\n'));
          if (m.method === 'initialize') say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
          if (m.method === 'session/new') say({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's-cancel', configOptions: [] } });
          if (m.method === 'session/prompt') {
            n++;
            if (n === 1) {
              say({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's-cancel', update: {
                sessionUpdate: 'usage_update', _meta: { 'cognition.ai/inputTokens': 42, 'cognition.ai/outputTokens': 8 },
              } } });
            } else {
              say({ jsonrpc: '2.0', id: m.id, error: { message: 'boom' } });
            }
          }
          if (m.method === 'session/cancel') {
            const firstPrompt = sent.find(x => x.method === 'session/prompt');
            // Late permission request during cancellation must be auto-cancelled.
            say({ jsonrpc: '2.0', id: 'late-perm', method: 'session/request_permission',
              params: { sessionId: 's-cancel', toolCall: { name: 'run_command' }, options: [{ optionId: 'a', kind: 'allow_once' }] } });
            setTimeout(() => say({ jsonrpc: '2.0', id: firstPrompt.id, result: { stopReason: 'cancelled' } }), 40);
          }
          return true;
        },
      };
    },
    procPipe: () => pipeRef,
  };
  const driver = new AcpDriver({ engine: 'devin', label: 'Devin', args: () => [], acpMode: () => null }, {
    cmd: '/bin/true', cwd: '/tmp', env: {}, procHost: host, procId: 'cancel-test',
  });
  t.after(() => driver.kill());
  const log = collect(driver);
  await driver.send('first');
  await driver.interrupt();
  await driver.send('second');
  await log.until(() => log.of('turn.done').length === 2);
  const dones = log.of('turn.done');
  assert.equal(dones[0].status, 'interrupted');
  assert.equal(dones[1].status, 'error');
  assert.equal(log.of('permission.request').length, 0);
  assert.ok(sent.some(m => m.id === 'late-perm' && m.result?.outcome?.outcome === 'cancelled'));
});

test('acp: devin validates options and grok reverts from temp yoloMode on failure', async t => {
  const { DevinDriver } = await import('../packages/connect/src/drivers/devin.js');
  const { GrokDriver } = await import('../packages/connect/src/drivers/grok.js');
  let devinPipe = null;
  const devinSent = [];
  const devinHost = {
    hasProc: () => false,
    async openProc() {
      let data = () => {}, exit = () => {};
      devinPipe = {
        onData: (cb) => { data = cb; }, onExit: (cb) => { exit = cb; }, detach: () => {},
        end: () => queueMicrotask(() => exit({ code: 0 })), kill: () => queueMicrotask(() => exit({ code: 0 })),
        write: (line) => {
          const m = JSON.parse(line); devinSent.push(m);
          const say = (o) => queueMicrotask(() => data(JSON.stringify(o) + '\n'));
          if (m.method === 'initialize') say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
          if (m.method === 'session/new') say({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'd1', configOptions: [
            { id: 'model', currentValue: 'ok-model', options: [{ value: 'ok-model', name: 'OK' }] },
            { id: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
          ] } });
          if (m.method === 'session/set_config_option') say({ jsonrpc: '2.0', id: m.id, result: { configOptions: [] } });
          return true;
        },
      };
    },
    procPipe: () => devinPipe,
  };
  const devin = new DevinDriver({ cmd: '/bin/true', cwd: '/tmp', env: {}, model: 'bad-model', effort: 'max', mode: 'ask', procHost: devinHost, procId: 'd1' });
  t.after(() => devin.kill());
  await devin.start();
  assert.equal(devinSent.filter(m => m.method === 'session/set_config_option' && ['model', 'thought_level'].includes(m.params.configId)).length, 0);

  let grokPipe = null;
  const grokMetas = [];
  const grokHost = {
    hasProc: () => false,
    async openProc() {
      let data = () => {}, exit = () => {};
      grokPipe = {
        onData: (cb) => { data = cb; }, onExit: (cb) => { exit = cb; }, detach: () => {},
        end: () => queueMicrotask(() => exit({ code: 0 })), kill: () => queueMicrotask(() => exit({ code: 0 })),
        write: (line) => {
          const m = JSON.parse(line);
          const say = (o) => queueMicrotask(() => data(JSON.stringify(o) + '\n'));
          if (m.method === 'initialize') say({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1 } });
          if (m.method === 'session/new') say({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'g1', configOptions: [] } });
          if (m.method === 'session/resume') {
            grokMetas.push(m.params._meta);
            if (m.params._meta.yoloMode === false && m.params._meta.autoMode === false) {
              say({ jsonrpc: '2.0', id: m.id, error: { message: 'mode denied' } });
            } else {
              say({ jsonrpc: '2.0', id: m.id, result: {} });
            }
          }
          return true;
        },
      };
    },
    procPipe: () => grokPipe,
  };
  const grok = new GrokDriver({ cmd: '/bin/true', cwd: '/tmp', env: {}, mode: 'auto', procHost: grokHost, procId: 'g1' });
  t.after(() => grok.kill());
  await grok.start();
  const res = await grok.setMode('default');
  assert.deepEqual(res, { applied: false });
  assert.deepEqual(grokMetas.slice(-3), [
    { yoloMode: true },
    { yoloMode: false, autoMode: false },
    { yoloMode: false, autoMode: true },
  ]);
});

test('legacy agy: interrupt drains before sending next queued prompt and ignores idle context canceled', async t => {
  const spawns = [];
  let live = null;
  const host = {
    hasProc: () => !!live,
    async openProc() {
      const own = { writes: [] };
      spawns.push(own);
      live = own;
    },
    procPipe() {
      const own = live;
      let data = () => {}, exit = () => {};
      const say = (m) => queueMicrotask(() => { if (live === own) data(JSON.stringify(m) + '\n'); });
      const stop = () => queueMicrotask(() => { if (live === own) { live = null; exit({ code: 0 }); } });
      say({ event: 'init', init: { conversation_id: 'c-drain' } });
      return {
        onData: (cb) => { data = cb; }, onExit: (cb) => { exit = cb; }, detach: () => {},
        end: stop, kill: stop,
        write: (line) => {
          const m = JSON.parse(line);
          own.writes.push(m);
          if (m.event === 'interrupt') {
            say({ event: 'result', result: { status: 'CANCELLED', conversation_id: 'c-drain' } });
          } else if (m.event === 'user' && spawns.length === 2) {
            say({ event: 'result', result: { status: 'SUCCESS', conversation_id: 'c-drain', response: 'second ok' } });
            say({ event: 'result', result: { status: 'ERROR', error: 'stream input cancelled: context canceled' } });
          }
          return true;
        },
      };
    },
  };
  const driver = new AgyDriver({ cmd: '/bin/true', cwd: '/tmp', env: {}, procHost: host, procId: 'drain-1' });
  t.after(() => driver.kill());
  const log = collect(driver);
  await driver.send('first');
  await driver.interrupt();
  await driver.send('second');
  await log.until(() => log.of('turn.done').length === 2);
  assert.equal(spawns.length, 2);
  assert.equal(spawns[0].writes.filter(w => w.event === 'user').length, 1);
  assert.equal(spawns[1].writes.filter(w => w.event === 'user')[0].message.content, 'second');
  assert.equal(log.of('error').filter(e => e.kind === 'init').length, 0);
});
