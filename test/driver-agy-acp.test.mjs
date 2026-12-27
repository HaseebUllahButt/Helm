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
  assert.equal(priceBucket('agy', 'gemini-helium', { input: 1000, output: 100 }), null);
  assert.ok(priceBucket('agy', 'claude-sonnet-4-6', { input: 1000, output: 100 }));
});
