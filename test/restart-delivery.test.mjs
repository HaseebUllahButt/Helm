import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

// All selectors are set before any Helm import, in this process and its
// children. This test never connects to the owner's network or services.
const root = mkdtempSync(join(tmpdir(), 'helm-restart-delivery-'));
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite'), HELM_SSH_DIR: join(root, 'ssh'),
  HELM_PROCS_SOCKET: join(root, 'procs.sock'), HELM_TERMINALS_SOCKET: join(root, 'terms.sock'), HELM_NATIVE_SOCKET: join(root, 'native.sock'),
  HELM_NO_SERVICE: '1', HELM_NO_SYSTEMD_RUN: '1', HELM_NO_UPDATE: '1' });
const { startRelay } = await import('../apps/relay/src/server.js');
const { createNetwork } = await import('@helm/protocol/network');
const { hubRpc } = await import('../packages/connect/src/hub-client.js');
const { reliableInput } = await import('../packages/protocol/reliable-input.js');
const { TerminalHost } = await import('../packages/connect/src/terminals.js');
const { ownNode } = await import('../packages/connect/src/own-node.js');

const waitFor = async (fn, timeout = 15_000) => {
  const until = Date.now() + timeout;
  for (;;) { const result = await fn(); if (result) return result; if (Date.now() > until) throw new Error('fixture timed out'); await new Promise(resolve => setTimeout(resolve, 25)); }
};
const notice = (child, predicate) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => { cleanup(); reject(new Error('daemon notice timed out')); }, 15_000);
  const message = value => { if (predicate(value)) { cleanup(); resolve(value); } };
  const exit = code => { cleanup(); reject(new Error(`fixture exited early: ${code}\n${child.fixtureErrors?.() ?? ''}`)); };
  const cleanup = () => { clearTimeout(timer); child.off('message', message); child.off('exit', exit); };
  child.on('message', message); child.on('exit', exit);
});

test('real CLI sends, account fallback and reconnect share numbered receipts across daemon replacement', { timeout: 95_000 }, async t => {
  const hub = await startRelay({ port: 0, host: '127.0.0.1', openLogin: false });
  const sockets = new Set();
  hub.server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
  const port = hub.server.address().port;
  const net = createNetwork({ name: 'restart-test', port });
  const agent = join(root, 'agent.mjs');
  const fakeAgent = new URL('./fake-agent.mjs', import.meta.url).href;
  writeFileSync(agent, `import {appendFileSync} from 'node:fs';\nawait import(${JSON.stringify(fakeAgent)});\nlet buf=''; process.stdin.on('data', chunk => { buf+=chunk; let at; while((at=buf.indexOf('\\n'))>=0) { const line=buf.slice(0,at); buf=buf.slice(at+1); if(!line)continue; const m=JSON.parse(line); if(m.method==='session/prompt')appendFileSync(${JSON.stringify(join(root, 'prompts'))},JSON.stringify({pid:process.pid,prompt:m.params.prompt})+'\\n'); } });\nsetInterval(()=>appendFileSync(${JSON.stringify(join(root, 'heartbeats'))},process.pid+'\\n'),50);\n`);
  const command = join(root, 'devin');
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  writeFileSync(command, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(agent)} "$@"\n`, { mode: 0o700 });
  const claude = join(root, 'claude');
  const claudeAgent = join(root, 'claude-agent.mjs');
  writeFileSync(claudeAgent, `import { appendFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const session_id = process.argv[process.argv.indexOf('--session-id') + 1] ?? 'test-claude';
    const emit = value => console.log(JSON.stringify({ session_id, ...value }));
    emit({type:'system',subtype:'init'});
    for await (const line of createInterface({ input: process.stdin })) {
      const input = JSON.parse(line);
      if (input.type !== 'user') continue;
      appendFileSync(${JSON.stringify(join(root, 'prompts'))}, JSON.stringify({pid:process.pid,prompt:input.message.content})+'\\n');
      emit({ ...input, isReplay:true });
      emit({ type:'result', subtype:'success', is_error:false, result:'Done.' });
    }`);
  writeFileSync(claude, `#!/bin/sh\ncase "$1" in\nauth) if [ "$FAKE_SIGNED_IN" = yes ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; fi; exit;;\n--version) echo '2.1.302 (Claude Code)'; exit;;\nesac\nexec ${quote(process.execPath)} ${quote(claudeAgent)} "$@"\n`, { mode: 0o700 });
  writeFileSync(join(root, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
    { id: 'test', engine: 'devin', cmd: command, args: [], env: { FAKE_TURN_MS: '2000' }, source: 'alias' },
    { id: 'slow', engine: 'claude', cmd: claude, args: [], env: { CLAUDE_CONFIG_DIR: join(root, 'slow-claude') }, source: 'alias' },
    { id: 'ready', engine: 'claude', cmd: claude, args: [], env: { CLAUDE_CONFIG_DIR: join(root, 'ready-claude'), FAKE_SIGNED_IN: 'yes' }, source: 'alias' },
  ] }));
  const children = [];
  const boot = async () => {
    const child = fork(fileURLToPath(new URL('./fixtures/restart-delivery-daemon.mjs', import.meta.url)), [], {
      env: { ...process.env }, execArgv: [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    children.push(child);
    let errors = ''; child.stderr.on('data', chunk => { errors += chunk; });
    child.fixtureErrors = () => errors;
    child.stdout.resume();
    try { await notice(child, value => value.ready); } catch (error) { error.message += '\n' + errors; throw error; }
    return child;
  };
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'exit'); child.kill('SIGTERM'); await done;
    }
    for (const socketPath of [process.env.HELM_PROCS_SOCKET, process.env.HELM_TERMINALS_SOCKET, process.env.HELM_NATIVE_SOCKET]) {
      const host = new TerminalHost({ socketPath, unit: 'helm-test-procs' });
      await host.ensure({ spawn: false }).catch(() => false);
      if (existsSync(socketPath)) {
        await host.shutdown();
        await waitFor(() => !existsSync(socketPath));
      } else host.detach();
    }
    hub.stop();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => hub.server.close(resolve));
    rmSync(root, { recursive: true, force: true });
  });
  let daemon = await boot();
  let ready = notice(daemon, value => value.helper); daemon.send('setup');
  const { helper, parent, account, launchNotice } = await ready;
  assert.equal(account, 'ready');
  assert.match(launchNotice, /signed out/);
  const rpc = (method, params, timeout = 300) => hubRpc(net, net.self, method, params, { timeout: Math.min(timeout, 300), budget: Math.min(timeout, 300) });
  const read = (method, params) => hubRpc(net, net.self, method, params, { timeout: 5000, budget: 5000 });
  assert.deepEqual(await read('session.delivery-setting', {}), { on: false });
  assert.deepEqual(await read('session.delivery-setting', { on: true }), { on: true });
  await hubRpc(net, net.self, 'session.input', { id: helper, data: 'original task' }, { timeout: 5000, budget: 5000 });
  const prompts = () => { try { return readFileSync(join(root, 'prompts'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse); } catch { return []; } };
  const beats = () => { try { return readFileSync(join(root, 'heartbeats'), 'utf8').trim().split('\n'); } catch { return []; } };
  await waitFor(() => prompts().length === 1);
  const pid = prompts()[0].pid;
  ready = notice(daemon, value => value.dropping); daemon.send('drop'); await ready;
  const accepted = notice(daemon, value => value.acceptedWithoutReply);
  const first = reliableInput(rpc, { id: helper, data: 'change of plan' }, { legacy: false, messageId: '1'.repeat(32), timeout: 20_000 });
  await accepted;
  let exit = once(daemon, 'exit'); daemon.kill('SIGKILL'); await exit;
  // The message below starts while no daemon exists. Neither sender exits
  // or invents a replacement helper; both retry their original identities.
  const second = reliableInput(rpc, { id: helper, data: 'stop building the old plan' }, { legacy: false, messageId: '2'.repeat(32), timeout: 20_000 });
  const before = beats().filter(value => value === String(pid)).length;
  await waitFor(() => beats().filter(value => value === String(pid)).length >= before + 4);
  daemon = await boot();
  await Promise.all([first, second]);
  assert.deepEqual(await read('session.delivery-setting', {}), { on: true });
  const inventory = await read('session.list', { includeDelegations: true });
  assert.equal(inventory.sessions.find(session => session.id === helper)?.delegation.parentId, parent);
  await waitFor(() => prompts().length >= 3);
  for (const actionId of ['1'.repeat(32), '2'.repeat(32)]) {
    const receipt = await waitFor(async () => {
      const result = await read('session.action-status', { kind: 'input', actionId });
      return result.state === 'done' && result;
    });
    assert.equal(receipt.result?.ok, true);
  }
  // A late duplicate is still caught by the count after the restart below.
  assert.equal(prompts().length, 3, 'the lost acknowledgment and reconnect must not duplicate either message');
  assert.ok(prompts().every(prompt => prompt.pid === pid), 'the same OS agent process handles all three messages');
  const text = prompts().map(prompt => JSON.stringify(prompt.prompt));
  for (const expected of ['original task', 'change of plan', 'stop building the old plan']) assert.equal(text.filter(value => value.includes(expected)).length, 1);
  // A later graceful service restart also retains the receipts.
  exit = once(daemon, 'exit'); daemon.kill('SIGTERM'); await exit;
  daemon = await boot();
  await reliableInput(rpc, { id: helper, data: 'change of plan' }, { legacy: false, messageId: '1'.repeat(32) });
  assert.equal(prompts().length, 3);

  const cli = async (args, { sender = '', input = '' } = {}) => {
    const bin = fileURLToPath(new URL('../packages/connect/bin/helm.js', import.meta.url));
    const command = spawn(ownNode(), [bin, ...args], {
      env: { ...process.env, HELM_SESSION_ID: sender }, signal: AbortSignal.timeout(25_000),
    });
    let text = '', errors = '';
    command.stdout.on('data', chunk => { text += chunk; });
    command.stderr.on('data', chunk => { errors += chunk; });
    command.stdin.end(input);
    const [code] = await once(command, 'close');
    assert.equal(code, 0, errors);
    return text;
  };
  const chat = await cli(['chat', '--attach', helper], { input: 'Prompt from helm chat\n' });
  assert.ok(chat.includes(`Helm ${helper}`), chat);
  const say = '3'.repeat(32), reply = '4'.repeat(32);
  assert.match(await cli(['say', helper, '--message-id', say, '--', 'Prompt from helm say'], { sender: parent }), new RegExp(say));
  assert.match(await cli(['reply', say, '--message-id', reply, '--', 'Prompt from helm reply'], { sender: helper }), new RegExp(reply));
  await waitFor(() => prompts().length === 6);
  await waitFor(async () => (await read('session.agent-messages', { id: parent })).messages.filter(m => m.accepted).length === 2);
  for (const expected of ['Prompt from helm chat', 'Prompt from helm say', 'Prompt from helm reply']) {
    assert.equal(prompts().filter(row => JSON.stringify(row.prompt).includes(expected)).length, 1);
  }
  assert.deepEqual(await read('session.delivery-setting', { on: false }), { on: false });
  const message = { id: helper, data: 'Use the previous send path', messageId: '5'.repeat(32) };
  const legacy = await read('session.deliver', message);
  assert.equal(legacy.legacyDelivery, true);
  assert.equal(legacy.delivery, undefined);
  assert.deepEqual(await read('session.deliver', message), legacy);
  await waitFor(() => prompts().length === 7);
  assert.equal(prompts().filter(row => JSON.stringify(row.prompt).includes(message.data)).length, 1);
  await waitFor(async () => {
    const { events } = await read('session.events', { id: helper, tail: 200 });
    const ticket = events.find(e => e.type === 'turn.start' && e.messageId === message.messageId);
    const turn = ticket && events.find(e => e.type === 'turn.start' && e.inputId === ticket.turnId);
    return turn && events.some(e => e.type === 'turn.done' && e.turnId === turn.turnId && e.status === 'ok');
  });
  const status = await read('session.action-status', { kind: 'input', id: helper, actionId: message.messageId });
  assert.equal(status.legacyDelivery, true);
  assert.equal(status.read, undefined);
});
