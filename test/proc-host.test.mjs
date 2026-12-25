import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, chmodSync, existsSync, readdirSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collect, fakeCli } from './helpers.mjs';

// Agent processes outliving the daemon.
//
// ACP sessions are held by the terminal host for the same reason ptys are:
// an upgrade restarts the daemon, and a restart must not kill a thread that
// is mid-turn. The host buffers what the agent says while nobody is
// listening and hands it over on rebind, so a turn that finished during the
// gap still reports its end.
const dir = mkdtempSync(join(tmpdir(), 'helm-proc-host-'));
process.env.HELM_DIR = dir;
delete process.env.HELM_TERMINALS_SOCKET;
delete process.env.HELM_PROCS_SOCKET;
process.env.HELM_NO_SERVICE = '1';
// systemd-run would put the host in a transient unit that outlives the test
// run; here the plain detached child is what we want.
process.env.HELM_NO_SYSTEMD_RUN = '1';

const { TerminalHost, PROC_SOCKET_PATH } = await import('../packages/connect/src/terminals.js');
const { DevinDriver } = await import('../packages/connect/src/drivers/devin.js');
const { ClaudeDriver } = await import('../packages/connect/src/drivers/claude.js');
const { CodexDriver } = await import('../packages/connect/src/drivers/codex.js');

// The proc host is the terminal-host binary on its own socket and unit -
// same protocol, separate lifecycle from the pty host.
const procHost = () => new TerminalHost({ socketPath: PROC_SOCKET_PATH, unit: 'helm-procs' });

const AGENT = fileURLToPath(new URL('./fake-agent.mjs', import.meta.url));
// The driver appends its own argv ('acp', ...) in front - a wrapper takes
// them the way the real `devin` binary would.
const agentCmd = join(dir, 'devin');
writeFileSync(agentCmd, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(AGENT)} "$@"\n`);
chmodSync(agentCmd, 0o755);

async function until(fn, ms = 8000) {
  const stop = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > stop) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('a chat whose agent was still starting when Helm restarted takes the next message', async (t) => {
  // An ACP agent that refuses a chat it did not open. The first one never answers its handshake.
  let agent = null, started = 0;
  const host = { hasProc: () => !!agent, async openProc() { agent = { mute: ++started === 1, chats: new Set() }; },
    procPipe() {
      const own = agent; let data = () => {}, exit = () => {};
      const stop = () => { if (agent === own) { agent = null; exit({ code: 0 }); } };
      return { onData: (cb) => { data = cb; }, onExit: (cb) => { exit = cb; }, detach() {}, end: stop, kill: stop, write(line) {
        const m = JSON.parse(line);
        if (own.mute || m.id === undefined) return;
        if (/^session\/(load|resume)$/.test(m.method)) own.chats.add(m.params.sessionId);
        data(JSON.stringify({ id: m.id, ...(m.method === 'session/prompt' && !own.chats.has(m.params.sessionId)
          ? { error: { code: -32602, message: `Session not found: ${m.params.sessionId}` } } : { result: { stopReason: 'end_turn' } }) }) + '\n');
      } };
    } };
  const make = () => {
    const driver = new DevinDriver({ cmd: 'unused', cwd: dir, env: {}, engineSessionId: 'saved', procHost: host, procId: 'half-started' });
    const events = []; driver.on('event', (e) => events.push(e));
    t.after(() => driver.kill());
    return { driver, sent: async () => { events.length = 0; await driver.send('hello'); return until(() => events.find((e) => e.type === 'turn.done')?.status); } };
  };
  const first = make();
  void first.driver.start().catch(() => {});
  await until(() => agent);
  await first.driver.suspend();
  const second = make();
  assert.equal(await second.sent(), 'ok');
  assert.equal(started, 2);
  // The chat is open now, so a restart keeps this agent.
  await second.driver.suspend();
  assert.equal(await make().sent(), 'ok');
  assert.equal(started, 2);
});

test('a missing hosted command fails proc.open instead of creating a ghost', async (t) => {
  const host = procHost();
  t.after(() => host.detach());
  assert.equal(await host.ensure(), true);

  await assert.rejects(
    host.openProc('missing-command', { cmd: join(dir, 'missing-command'), cwd: dir, env: {} }),
    /ENOENT|could not start/,
  );
  assert.equal(host.hasProc('missing-command'), false);
});

test('host socket selectors do not leak into agent commands', async (t) => {
  const host = procHost();
  t.after(() => host.detach());
  assert.equal(await host.ensure(), true);
  await host.openProc('env-isolation', {
    cmd: process.execPath,
    args: ['-e', `process.stdin.once('data', () => {
      console.log(JSON.stringify({ terminal: !!process.env.HELM_TERMINALS_SOCKET,
        proc: !!process.env.HELM_PROCS_SOCKET, custom: process.env.HELM_TEST_CUSTOM }));
    })`],
    env: { HELM_TEST_CUSTOM: 'preserved' },
  });
  const pipe = host.procPipe('env-isolation');
  let seen = '';
  pipe.onData((d) => { seen += d; });
  pipe.write('go');
  await until(() => seen.includes('\n'));
  assert.deepEqual(JSON.parse(seen.trim()), { terminal: false, proc: false, custom: 'preserved' });
});

test('a proc survives the daemon that started it, backlog intact', async (t) => {
  const first = procHost();
  t.after(() => first.detach());
  assert.equal(await first.ensure(), true, 'a host should start on demand');

  await first.openProc('p1', { cmd: agentCmd, args: ['acp'], env: {} });
  assert.equal(first.hasProc('p1'), true);

  const pipe = first.procPipe('p1');
  let seen = '';
  pipe.onData((d) => { seen += d; });
  pipe.write(JSON.stringify({ jsonrpc: '2.0', id: 'i1', method: 'initialize', params: {} }) + '\n');
  await until(() => seen.includes('"i1"'), 4000);

  // The daemon goes away mid-conversation.
  first.detach();
  await new Promise((r) => setTimeout(r, 300));

  // Its replacement finds the process still running - and rebindable.
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  assert.equal(second.hasProc('p1'), true, 'the proc should have outlived the first daemon');

  const pipe2 = second.procPipe('p1');
  assert.ok(pipe2, 'a surviving proc hands back a stream');
  let seen2 = '';
  pipe2.onData((d) => { seen2 += d; });
  pipe2.write(JSON.stringify({ jsonrpc: '2.0', id: 'i2', method: 'session/new', params: {} }) + '\n');
  await until(() => seen2.includes('fake-session-1'), 4000);

  pipe2.kill('SIGTERM');
  await until(() => !second.hasProc('p1'), 4000);
});

test('a restart in the middle of a line, and a large picture after it, loses no output', async (t) => {
  const go = join(dir, 'carry-go'), done = join(dir, 'carry-done');
  const script = `const fs = require('fs'); process.stdout.write('{"half":"aa');
    const wait = setInterval(() => { if (!fs.existsSync(${JSON.stringify(go)})) return; clearInterval(wait);
      process.stdout.write('bb"}\\n' + 'p'.repeat(1500000) + '\\nlast\\n', () => fs.writeFileSync(${JSON.stringify(done)}, '')); }, 5);
    setInterval(() => {}, 1000);`;
  const first = procHost();
  assert.equal(await first.ensure(), true);
  await first.openProc('carry', { cmd: process.execPath, args: ['-e', script], env: {} });
  const pipe = first.procPipe('carry');
  let seen = '';
  pipe.onData((d) => { seen += d; });
  await until(() => seen === '{"half":"aa', 4000);
  pipe.detach();
  await first.handOff();
  writeFileSync(go, '');
  await until(() => existsSync(done), 4000);
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  const next = second.procPipe('carry');
  let rest = '';
  next.onData((d) => { rest += d; });
  await until(() => rest.endsWith('last\n'), 4000);
  const lines = rest.split('\n');
  assert.deepEqual([lines[0], lines[1].length, lines[2]], ['{"half":"aabb"}', 1500000, 'last']);
  next.kill('SIGTERM');
  await until(() => !second.hasProc('carry'), 4000);
});

for (const oldHost of [false, true]) test(`a surviving Pi queue moves after the ${oldHost ? 'old' : 'new'} host's output buffer rolls over`, async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
  const project = mkdtempSync(join(dir, 'pi-'));
  const script = join(project, 'pi.mjs');
  const command = join(project, 'pi');
  const prompts = join(project, 'prompts');
  const firstSeen = join(project, 'first-seen');
  const release = join(project, 'release');
  const finished = join(project, 'finished');
  writeFileSync(script, `import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const emit = value => console.log(JSON.stringify(value));
    let writes = 0;
    for await (const line of createInterface({ input: process.stdin })) {
      const m = JSON.parse(line);
      if (m.type !== 'prompt') {
        emit({ type: 'response', id: m.id, command: m.type, success: true, data: { sessionId: 'kept' } });
        continue;
      }
      appendFileSync(${JSON.stringify(prompts)}, m.message + '\\n');
      if (++writes === 1) {
        writeFileSync(${JSON.stringify(firstSeen)}, '');
        while (!existsSync(${JSON.stringify(release)})) await new Promise(resolve => setTimeout(resolve, 10));
      }
      emit({ type: 'response', id: m.id, command: 'prompt', success: true });
      if (writes === 1) await new Promise(resolve => process.stdout.write(' '.repeat(33 * 1024 * 1024) + '\\n', resolve));
      emit({ type: 'agent_start' });
      emit({ type: 'agent_end', messages: [] });
      emit({ type: 'agent_settled' });
      if (writes === 1) writeFileSync(${JSON.stringify(finished)}, '');
    }`);
  writeFileSync(command, `#!/bin/sh\nif [ "$1" = "--version" ]; then echo 0.75.0; exit; fi\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o700 });
  const profiles = join(dir, 'profiles.json');
  writeFileSync(profiles, JSON.stringify({ version: 1, profiles: [{ id: 'pi-test', cmd: command, engine: 'pi', env: { PI_CODING_AGENT_DIR: project } }] }));
  t.after(() => rmSync(profiles, { force: true }));
  const make = host => {
    const sessions = new Sessions({ procHost: host, nativeDiscovery: false,
      launchAuth: async () => new Map([['pi-test', 'authenticated']]), launchModels: async () => null });
    // The machine chooses numbered delivery before any driver reconnects.
    sessions.machineInputDelivery = { enabled: true };
    const inbox = new NumberedInputDelivery(sessions);
    t.after(async () => { inbox.stop(); await sessions.stop(); });
    return { sessions, inbox };
  };
  const makeHost = () => {
    const host = procHost();
    if (oldHost) {
      const procPipe = host.procPipe.bind(host);
      host.procPipe = id => {
        const pipe = procPipe(id);
        if (pipe) delete pipe.receipt;
        return pipe;
      };
    }
    return host;
  };
  const host1 = makeHost();
  const first = make(host1);
  const chat = await first.sessions.start({ cwd: project, profileId: 'pi-test' });
  const id = (oldHost ? '3' : '1').repeat(32), nextId = (oldHost ? '4' : '2').repeat(32);
  const sending = first.inbox.deliver({ id: chat.id, data: 'First request', messageId: id });
  void sending.catch(() => {});
  // The program can read the prompt before the host confirms the write.
  await until(() => existsSync(firstSeen) && first.inbox.status(id).delivery.state === 'sent');
  await first.inbox.deliver({ id: chat.id, data: 'Next request', messageId: nextId, delivery: 'queue' });
  assert.equal(first.inbox.status(id).delivery.state, 'sent');
  first.inbox.stop();
  await first.sessions.stop();
  writeFileSync(release, '');
  await until(() => existsSync(finished));
  const host2 = makeHost();
  assert.equal(await host2.ensure(), true);
  const second = make(host2);
  await second.sessions.resume();
  second.inbox.resume();
  assert.equal(second.inbox.status(id).delivery.accepted, !oldHost);
  if (oldHost) assert.equal(second.inbox.status(id).delivery.state, 'uncertain');
  await until(() => second.inbox.status(nextId).delivery.accepted);
  assert.equal(readFileSync(prompts, 'utf8'), 'First request\nNext request\n');
  await second.sessions.kill(chat.id);
});

for (const withdrawn of [false, true]) test(`the process host allows the same Pi input after ${withdrawn ? 'an unread withdrawal' : 'a refusal'}`, async t => {
  const host = procHost(), id = withdrawn ? 'pi-withdrawn' : 'pi-refused';
  await host.openProc(id, { cmd: process.execPath, args: ['-e', `
    let writes = 0;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const frame = JSON.parse(line);
      writes++;
      console.log(JSON.stringify({ type: 'response', command: frame.type, id: frame.id,
        success: ${withdrawn} || writes > 1, data: { disposition: 'queued' } }));
    });
  `] });
  const pipe = host.procPipe(id);
  t.after(async () => { await pipe.kill(); host.detach(); });
  const number = 'helm-input-11111111-1111-1111-1111-111111111111';
  const frame = JSON.stringify({ type: 'prompt', id: number }) + '\n';
  await pipe.write(frame, number);
  assert.equal((await until(() => pipe.receipt(number))).success, withdrawn);
  await pipe.receipt(number, true, withdrawn);
  await pipe.write(frame, number);
  assert.equal((await until(() => pipe.receipt(number))).success, true);
});

test('the process host writes a numbered Pi prompt once, even after the receipt is read', async t => {
  const host = procHost();
  const id = 'pi-duplicate';
  await host.openProc(id, { cmd: process.execPath, args: ['-e', `
    let writes = 0;
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const frame = JSON.parse(line);
      if (frame.type === 'prompt') writes++;
      console.log(JSON.stringify({ type: 'response', command: frame.type, id: frame.id, success: true, writes }));
    });
  `] });
  let pipe = host.procPipe(id);
  const next = procHost();
  t.after(async () => { await pipe.kill(); host.detach(); next.detach(); });
  const number = 'helm-input-11111111-1111-1111-1111-111111111111';
  const frame = JSON.stringify({ type: 'prompt', id: number }) + '\n';
  await Promise.all([pipe.write(frame, number), pipe.write(frame, number)]);
  await until(() => pipe.receipt(number));
  await pipe.receipt(number, true);
  host.detach();
  await next.ensure();
  pipe = next.procPipe(id);
  let output = '';
  pipe.onData(chunk => { output += chunk; });
  await pipe.write(frame, number);
  await pipe.write('{"type":"get_state","id":"end"}\n');
  const end = await until(() => output.split('\n').filter(Boolean).map(JSON.parse).find(event => event.id === 'end'));
  assert.equal(end.writes, 1);
});

test('a turn still running across a restart reports its end', async (t) => {
  const host1 = procHost();
  t.after(() => host1.detach());
  assert.equal(await host1.ensure(), true);

  // Daemon one: the driver starts a hosted agent and prompts it. The fake
  // waits before answering, so the turn is open when the daemon goes away.
  let openTurn = null;
  const d1 = new DevinDriver({
    cmd: agentCmd, args: [], env: { FAKE_TURN_MS: '500' },
    cwd: dir, mode: 'ask',
    procHost: host1, procId: 's1',
    openTurn: () => openTurn, pendingEvents: () => [],
  });
  const log1 = collect(d1);
  await d1.send('do the thing');
  const started = await log1.until((e) => e.type === 'item.delta');
  assert.ok(started, 'the agent answered before the restart');
  openTurn = log1.of('turn.start')[0]?.turnId;
  assert.ok(openTurn);

  // Daemon one exits - politely, the way an upgrade stops it.
  await d1.suspend();
  host1.detach();
  await new Promise((r) => setTimeout(r, 200));

  // Daemon two: the process is still there; a new driver binds it and the
  // turn's response - already produced while nobody was attached - lands
  // as the turn.done the log was missing.
  const host2 = procHost();
  t.after(() => host2.detach());
  assert.equal(await host2.ensure(), true);
  assert.equal(host2.hasProc('s1'), true, 'the agent process should have survived');

  const d2 = new DevinDriver({
    cmd: agentCmd, args: [], env: { FAKE_TURN_MS: '500' },
    cwd: dir, mode: 'ask',
    procHost: host2, procId: 's1',
    openTurn: () => openTurn, pendingEvents: () => [],
  });
  const log2 = collect(d2);
  await d2.start();
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.equal(done.turnId, openTurn);
  assert.equal(done.status, 'ok');
  await d2.kill();
});

test('a permission request stays answerable across a restart', async (t) => {
  const host1 = procHost();
  t.after(() => host1.detach());
  assert.equal(await host1.ensure(), true);

  const pendings = [];
  const d1 = new DevinDriver({
    cmd: agentCmd, args: [], env: { FAKE_TURN_MS: '300', FAKE_ASK: '1' },
    cwd: dir, mode: 'ask',
    procHost: host1, procId: 's2',
    openTurn: () => null, pendingEvents: () => [],
  });
  const log1 = collect(d1);
  await d1.send('run something risky');
  const ask = await log1.until((e) => e.type === 'permission.request');
  pendings.push(ask);   // what the event log would have recorded
  const openTurn = log1.of('turn.start')[0]?.turnId;

  await d1.suspend();
  host1.detach();
  await new Promise((r) => setTimeout(r, 200));

  const host2 = procHost();
  t.after(() => host2.detach());
  assert.equal(await host2.ensure(), true);
  assert.equal(host2.hasProc('s2'), true);

  const d2 = new DevinDriver({
    cmd: agentCmd, args: [], env: { FAKE_TURN_MS: '300', FAKE_ASK: '1' },
    cwd: dir, mode: 'ask',
    procHost: host2, procId: 's2',
    openTurn: () => openTurn, pendingEvents: () => pendings,
  });
  const log2 = collect(d2);
  await d2.start();
  // The question the first daemon surfaced is the question the second
  // answers - the agent was still holding it open.
  await d2.answer(ask.requestId, { option: 'allow' });
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  await d2.kill();
});

test('a hosted Codex app-server survives and is rebound by the next daemon', async (t) => {
  const fake = fakeCli('codex', 'plain');
  const env = { CODEX_HOME: join(fake.dir, 'home') };
  const procId = `codex-server-${createHash('sha256').update(`${fake.cmd}|${env.CODEX_HOME}`).digest('hex').slice(0, 20)}`;
  const host1 = procHost();
  t.after(() => host1.detach());
  assert.equal(await host1.ensure(), true);

  const d1 = new CodexDriver({
    cmd: fake.cmd, env, cwd: fake.dir,
    mode: 'ask', procHost: host1, procId: 'codex-persist',
  });
  const log1 = collect(d1);
  await d1.send('Reply with exactly the words: hello from helm');
  await log1.until((e) => e.type === 'turn.done');
  assert.equal(host1.hasProc(procId), true);
  const threadId = d1.threadId;

  await d1.suspend();
  host1.detach();
  const host2 = procHost();
  t.after(() => host2.detach());
  assert.equal(await host2.ensure(), true);
  assert.equal(host2.hasProc(procId), true, 'the app-server should outlive the first daemon');

  const d2 = new CodexDriver({
    cmd: fake.cmd, env, cwd: fake.dir,
    mode: 'ask', engineSessionId: threadId, procHost: host2, procId: 'codex-persist',
  });
  await d2.start();
  assert.equal(d2.threadId, threadId, 'the replacement driver should attach to the same thread');
  await d2.kill();
  await until(() => !host2.hasProc(procId));
});

test('Codex completion buffered during downtime reaches the replacement driver', async (t) => {
  const fake = fakeCli('codex', 'plain');
  const env = { CODEX_HOME: join(fake.dir, 'home'), FAKE_EVENT_MS: '15' };
  const first = procHost();
  t.after(() => first.detach());
  assert.equal(await first.ensure(), true);
  const d1 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', procHost: first });
  await d1.send('hello');
  const threadId = d1.threadId;
  await d1.suspend();
  first.detach();
  await new Promise((r) => setTimeout(r, 1200));
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  const d2 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask',
    engineSessionId: threadId, procHost: second });
  const log = collect(d2);
  await d2.start();
  const done = await log.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(d2.status, 'idle');
  await d2.kill();
});

// What a Codex chat's event log would hold open across the restart.
const codexLog = (driver) => {
  const log = collect(driver);
  return { log, pending: () => {
    const open = new Map();
    for (const e of log.events) {
      if (e.type === 'permission.request') open.set(e.requestId, e);
      if (e.type === 'permission.resolved') open.delete(e.requestId);
    }
    return [...open.values()];
  } };
};

async function codexRestart(t, fake, env, { strip = false } = {}) {
  const first = procHost();
  t.after(() => first.detach());
  assert.equal(await first.ensure(), true);
  const d1 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', procHost: first });
  const { log: log1, pending } = codexLog(d1);
  await d1.send('Run the shell command `echo helm-test`');
  const ask = await log1.until((e) => e.type === 'permission.request');
  const turnId = log1.of('turn.start')[0]?.turnId;
  const threadId = d1.threadId;
  await d1.suspend();
  first.detach();
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  const saved = pending().map(({ codex, ...e }) => (strip ? e : { ...e, codex }));
  const d2 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', engineSessionId: threadId,
    procHost: second, openTurn: () => turnId, pendingEvents: () => saved });
  return { ask, d2, log2: collect(d2) };
}

test('a Codex approval asked before a restart is answered after it', async (t) => {
  const fake = fakeCli('codex', 'command');
  const env = { CODEX_HOME: join(fake.dir, 'home') };
  const { ask, d2, log2 } = await codexRestart(t, fake, env);
  assert.equal(ask.codex.method, 'item/commandExecution/requestApproval');
  await d2.start();
  assert.equal(d2.status, 'blocked');
  assert.equal(log2.of('permission.resolved').length, 0, 'the question must stay open');
  await d2.answer(ask.requestId, { option: 'allow' });
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.deepEqual(fake.stdinLines().find((l) => l.id === ask.codex.id && l.result)?.result, { decision: 'accept' });
  await d2.kill();
});

test('a Codex approval saved by an older Helm is still answerable after the update', async (t) => {
  const fake = fakeCli('codex', 'command');
  const env = { CODEX_HOME: join(fake.dir, 'home') };
  const { ask, d2, log2 } = await codexRestart(t, fake, env, { strip: true });
  await d2.start();
  assert.equal(d2.status, 'blocked');
  await d2.answer(ask.requestId, { option: 'deny' });
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.ok(done);
  assert.deepEqual(fake.stdinLines().find((l) => String(l.id) === ask.requestId && l.result)?.result, { decision: 'decline' });
  await d2.kill();
});

test('a Codex approval asked during the restart waits for its own chat', async (t) => {
  const fake = fakeCli('codex', 'command');
  const env = { CODEX_HOME: join(fake.dir, 'home'), FAKE_EVENT_MS: '40' };
  const first = procHost();
  t.after(() => first.detach());
  assert.equal(await first.ensure(), true);
  const d1 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', procHost: first });
  const log1 = collect(d1);
  await d1.send('Run the shell command `echo helm-test`');
  const turnId = log1.of('turn.start')[0]?.turnId;
  const threadId = d1.threadId;
  await d1.suspend();
  first.detach();
  assert.equal(log1.of('permission.request').length, 0, 'the question should come while no daemon listens');
  await new Promise((r) => setTimeout(r, 1500));
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  // Another chat on the same account binds first and takes the whole replay.
  const other = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask',
    engineSessionId: '00000000-0000-0000-0000-000000000000', procHost: second });
  await other.start();
  const d2 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', engineSessionId: threadId,
    procHost: second, openTurn: () => turnId, pendingEvents: () => [] });
  const log2 = collect(d2);
  await d2.start();
  const ask = await log2.until((e) => e.type === 'permission.request');
  assert.equal(fake.stdinLines().some((l) => String(l.id) === ask.requestId && l.result), false, 'nobody may decline it meanwhile');
  await d2.answer(ask.requestId, { option: 'allow' });
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  await other.suspend();
  await d2.kill();
});

test('a Codex approval held for its chat survives a second restart before the chat binds', async (t) => {
  const fake = fakeCli('codex', 'command');
  const env = { CODEX_HOME: join(fake.dir, 'home'), FAKE_EVENT_MS: '40' };
  const daemon = async () => {
    const host = procHost();
    t.after(() => host.detach());
    assert.equal(await host.ensure(), true);
    return host;
  };
  const first = await daemon();
  const d1 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', procHost: first });
  const log1 = collect(d1);
  await d1.send('Run the shell command `echo helm-test`');
  const turnId = log1.of('turn.start')[0]?.turnId;
  const threadId = d1.threadId;
  await d1.suspend();
  first.detach();
  await new Promise((r) => setTimeout(r, 1500));
  // Another chat binds first and takes the replay, then Helm restarts again.
  const second = await daemon();
  const other = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask',
    engineSessionId: '00000000-0000-0000-0000-000000000000', procHost: second });
  await other.start();
  await other.suspend();
  second.detach();
  const third = await daemon();
  const d2 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', engineSessionId: threadId,
    procHost: third, openTurn: () => turnId, pendingEvents: () => [] });
  const log2 = collect(d2);
  await d2.start();
  const ask = await log2.until((e) => e.type === 'permission.request');
  assert.equal(log2.of('permission.request').length, 1);
  assert.equal(fake.stdinLines().some((l) => String(l.id) === ask.requestId && l.result), false, 'nobody may decline it meanwhile');
  await d2.answer(ask.requestId, { option: 'allow' });
  const done = await log2.until((e) => e.type === 'turn.done');
  assert.equal(done.status, 'ok');
  assert.equal(existsSync(join(dir, 'codex-held')) && readdirSync(join(dir, 'codex-held')).length, 0, 'nothing stays held');
  await d2.kill();
});

test('a Codex question settled during the restart is closed, not left open', async (t) => {
  const fake = fakeCli('codex', 'plain');
  const env = { CODEX_HOME: join(fake.dir, 'home') };
  const first = procHost();
  t.after(() => first.detach());
  assert.equal(await first.ensure(), true);
  const d1 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', procHost: first });
  const log1 = collect(d1);
  await d1.send('hello');
  await log1.until((e) => e.type === 'turn.done');
  const threadId = d1.threadId;
  await d1.suspend();
  first.detach();
  const second = procHost();
  t.after(() => second.detach());
  assert.equal(await second.ensure(), true);
  const stale = { type: 'permission.request', requestId: '41', kind: 'command', tool: 'commandExecution',
    codex: { id: 41, method: 'item/commandExecution/requestApproval', params: {} } };
  const d2 = new CodexDriver({ cmd: fake.cmd, env, cwd: fake.dir, mode: 'ask', engineSessionId: threadId,
    procHost: second, openTurn: () => null, pendingEvents: () => [stale] });
  const log2 = collect(d2);
  await d2.start();
  assert.deepEqual(log2.of('permission.resolved').map((e) => [e.requestId, e.decision]), [['41', 'cancelled']]);
  assert.equal(d2.status, 'idle');
  await d2.kill();
});

test('a hosted Claude process survives and is rebound by the next daemon', async (t) => {
  const fake = fakeCli('claude', 'plain');
  const host1 = procHost();
  t.after(() => host1.detach());
  assert.equal(await host1.ensure(), true);

  const d1 = new ClaudeDriver({
    cmd: fake.cmd, env: {}, cwd: fake.dir, mode: 'ask',
    procHost: host1, procId: 'claude-persist',
  });
  const log1 = collect(d1);
  await d1.send('Reply with exactly the words: hello from helm');
  await log1.until((e) => e.type === 'turn.done');
  assert.equal(host1.hasProc('claude-persist'), true);
  const sessionId = d1.engineSessionId;

  await d1.suspend();
  host1.detach();
  const host2 = procHost();
  t.after(() => host2.detach());
  assert.equal(await host2.ensure(), true);
  assert.equal(host2.hasProc('claude-persist'), true, 'Claude should outlive the first daemon');

  const d2 = new ClaudeDriver({
    cmd: fake.cmd, env: {}, cwd: fake.dir, mode: 'ask', engineSessionId: sessionId,
    procHost: host2, procId: 'claude-persist',
  });
  await d2.start();
  assert.equal(d2.engineSessionId, sessionId, 'the replacement driver should keep the same Claude session');
  await d2.kill();
  await until(() => !host2.hasProc('claude-persist'));
});

// Leave nothing running: the host outlives this process by design.
test.after(async () => {
  const last = procHost();
  if (await last.ensure({ spawn: false }).catch(() => false)) {
    await last.shutdown();
  }
  rmSync(dir, { recursive: true, force: true });
});

test('a hosted process reports its exit signal to the driver', async t => {
  const host = procHost();
  t.after(() => host.detach());
  await host.ensure();
  await host.openProc('exit-signal', { cmd: process.execPath, args: ['-e', 'process.stdin.resume()'], env: {} });
  const pipe = host.procPipe('exit-signal');
  const exit = new Promise(resolve => pipe.onExit(resolve));
  pipe.kill('SIGTERM');
  const result = await exit;
  assert.equal(result.signal, 'SIGTERM');
});
