import test from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

// A helper on another machine (`helm delegate --machine`): it runs there,
// with that machine's accounts, and its card and result come back to the
// chat that asked. One Sessions plays both machines here; `remoteRpc`
// stands in for the network between them.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-remote-helpers-'));
process.env.HELM_NO_SERVICE = '1';
process.env.HELM_PROCS_SOCKET = join(process.env.HELM_DIR, 'procs.sock');
process.env.HELM_TERMINALS_SOCKET = join(process.env.HELM_DIR, 'terminals.sock');
process.env.HELM_NATIVE_SOCKET = join(process.env.HELM_DIR, 'native.sock');
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles: [
  { id: 'codex-main', label: 'Codex', engine: 'codex', cmd: process.execPath, env: { CODEX_HOME: join(process.env.HELM_DIR, 'codex-home') }, source: 'custom' },
  { id: 'claude-opus', label: 'Claude', engine: 'claude', cmd: process.execPath, env: { CLAUDE_CONFIG_DIR: join(process.env.HELM_DIR, 'claude-home') }, source: 'custom' },
] }));
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { remoteHelperFolder } = await import('../packages/connect/src/session-delegation.js');
const { runAgentCommand } = await import('../packages/connect/src/agent-cli.js');
const { M } = await import('@helm/protocol');
const { acceptsHelper, helperProject, helperRoom, matchingCheckout, placeHelper } = await import('../packages/connect/src/helper-placement.js');

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.engineSessionId = randomUUID(); this.status = 'idle'; }
  async start() {}
  push(type, extra = {}) { if (type === 'status') this.status = extra.status; this.emit('event', { type, ...extra }); }
  async send(text) {
    this.sent = text;
    this.push('status', { status: 'working' });
    this.push('turn.start', { turnId: this.engineSessionId, text });
    this.push('item.start', { id: 'reply', kind: 'text', turnId: this.engineSessionId });
    this.push('item.delta', { id: 'reply', text: 'Opus on the laptop reviewed it.' });
  }
  finish(status = 'ok') {
    this.push('item.done', { id: 'reply', status });
    this.push('turn.done', { turnId: this.engineSessionId, status });
    this.push('status', { status: 'idle' });
  }
  async kill() { this.push('status', { status: 'exited' }); }
  async interrupt() { this.finish('interrupted'); }
}

function setup(t) {
  const drivers = new Map();
  const sessions = new Sessions({ makeDriver: (_engine, opts) => {
    const d = new FakeDriver(opts); drivers.set(opts.env.HELM_SESSION_ID, d); return d;
  } });
  // The VM holds the chat, the laptop the helper. Calls from the laptop
  // arrive at the VM as from 'laptop', and the other way round.
  const calls = [];
  sessions.selfId = 'laptop';
  sessions.remoteRpc = async (machine, method, params) => {
    calls.push({ machine, method, params });
    if (method === 'session.helper-state') return sessions.remoteHelperState('laptop', params);
    if (method === 'session.helper-result') return sessions.remoteHelperResult('laptop', params);
    if (method === 'session.interrupt') return sessions.interrupt(params.id);
    throw new Error(`unknown method: ${method}`);
  };
  t.after(async () => {
    for (const id of drivers.keys()) await sessions.kill(id).catch(() => {});
    await sessions.stop();
  });
  return { sessions, drivers, calls };
}

/** What `helm delegate --machine laptop` does on both machines. */
async function delegateAway(sessions, parent, task = 'Review on the laptop') {
  const { session } = await sessions.delegate({ profileId: 'claude-opus', task,
    remoteParent: { machine: 'vm', id: parent.id, engine: parent.engine, cwd: '/nowhere/project', home: '/nowhere', generation: parent.stopGeneration ?? 0 } });
  sessions.addRemoteHelper(parent.id, { machine: 'laptop', id: session.id, title: session.title, status: session.delegation.status });
  return session;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!fn()) { if (Date.now() > end) throw new Error('timed out waiting for the state'); await new Promise((r) => setTimeout(r, 5)); }
};

test('a helper on another machine counts under its chat and is no chat of its own there', async (t) => {
  const { sessions } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  assert.equal(sessions.get(child.id).delegation.parentMachine, 'vm');
  assert.equal(sessions.get(child.id).delegation.parentId, parent.id);
  assert.equal(sessions.get(child.id).cwd, homedir(), 'no such folder there: it works in that home');
  const listed = await sessions.list();
  assert.equal(listed.some((s) => s.id === child.id), false, 'its chat is on the other machine, so it is no sidebar row');
  const helpers = await sessions.list({ parentId: parent.id });
  assert.deepEqual(helpers.map((s) => s.id), [child.id], 'the panel of its chat still finds it there');
  sessions.remoteHelperState('laptop', { parentId: parent.id, helper: { id: child.id, title: child.title, status: 'working' } });
  assert.deepEqual(sessions.get(parent.id).team, { working: 1, blocked: 0, failed: 0 });
  assert.equal(sessions.hasActiveDelegations(parent.id), true);
  assert.throws(() => sessions.remoteHelperState('desktop', { parentId: parent.id, helper: { id: child.id, status: 'done' } }),
    /not a helper of that chat/, 'only the machine that runs it reports for it');
});

test('its result starts one parent turn, and a parent that read it first is not told again', async (t) => {
  const { sessions, drivers, calls } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  drivers.get(child.id).finish();
  await until(() => /Opus on the laptop reviewed it/.test(drivers.get(parent.id).sent ?? '')
    && calls.some((call) => call.method === 'session.helper-result') && sessions.get(parent.id).remoteHelpers[0].status === 'done');
  assert.match(drivers.get(parent.id).sent, /Machine: laptop\nStatus: done\nResult:\nOpus on the laptop reviewed it\.\nFull output: helm delegate-result /);
  const result = calls.find((call) => call.method === 'session.helper-result');
  assert.equal(result.machine, 'vm');
  const helper = sessions.get(parent.id).remoteHelpers[0];
  assert.equal(helper.status, 'done');
  assert.deepEqual(await sessions.remoteHelperResult('laptop', result.params), { ok: true, skipped: true }, 'a repeat is not a second turn');
  const tickets = sessions.history(parent.id).events.filter((e) => e.type === 'turn.start' && String(e.turnId).startsWith(`local-result-${child.id}-`));
  assert.equal(tickets.length, 1);

  // A second helper whose parent reads its result there (delegate-result --wait).
  const second = await delegateAway(sessions, parent, 'Second look');
  const ask = { consume: true, parentId: parent.id, parentMachine: 'vm' };
  assert.equal(sessions.delegationResult(second.id, ask).complete, false, 'the parent waits while it works');
  drivers.get(second.id).finish();
  await new Promise((resolve) => setImmediate(resolve));
  const read = sessions.delegationResult(second.id, { consume: true, parentId: parent.id, parentMachine: 'vm' });
  assert.equal(read.complete, true);
  assert.ok(read.consumedSeq > 0, 'the chat\'s machine learns what was read');
  sessions.remoteConsumed(sessions.get(parent.id), second.id, read.consumedSeq);
  await settle();
  assert.equal(sessions.history(parent.id).events.some((e) => String(e.turnId).startsWith(`local-result-${second.id}-`)), false);
  assert.equal(sessions.delegationResult(second.id, { consume: true, parentId: parent.id, parentMachine: 'desktop' }).consumedSeq, undefined,
    'another machine cannot take the result');
});

test('stopping the chat stops its helper on the other machine, and a failure there asks for the owner', async (t) => {
  const { sessions, calls } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  sessions.remoteHelperState('laptop', { parentId: parent.id, helper: { id: child.id, status: 'working' } });
  await sessions.interrupt(parent.id);
  assert.ok(calls.some((call) => call.method === 'session.interrupt' && call.machine === 'laptop' && call.params.id === child.id));
  assert.equal(sessions.get(child.id).delegation.status, 'interrupted');
  assert.equal(sessions.get(parent.id).recovery.message, 'You stopped this chat. Helm also stopped its helper.');

  const failing = await delegateAway(sessions, parent, 'Will fail');
  sessions.remoteHelperState('laptop', { parentId: parent.id, helper: { id: failing.id, status: 'error', finishedAt: 5 } });
  assert.equal(sessions.get(parent.id).team.failed, 1);
  sessions.dismissChildFailures(parent.id);
  assert.equal(sessions.get(parent.id).team.failed, 0, 'seen once: it stops asking');
});

test('a helper from another machine works in the same project folder there, else in home', () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-remote-folder-'));
  try {
    mkdirSync(join(root, 'Pictures', 'Helm'), { recursive: true });
    assert.equal(remoteHelperFolder({ cwd: '/home/vm/Pictures/Helm', home: '/home/vm' }, root), join(root, 'Pictures', 'Helm'));
    assert.equal(remoteHelperFolder({ cwd: '/home/vm/Other', home: '/home/vm' }, root), root);
    assert.equal(remoteHelperFolder({}, root), root);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('helm delegate --machine reads that machine\'s accounts and asks this chat\'s machine to start it', async () => {
  const calls = [];
  const rpc = async (env, method, params) => {
    calls.push({ env, method, params });
    if (method === M.AGENT_LIST) return { agents: [
      { id: 'claude-opus', engine: 'claude', available: true, models: ['opus-v2', 'other'] },
      { id: 'claude', engine: 'claude', available: false, models: ['opus-v1'] },
    ] };
    return { session: { id: 'child', engine: 'claude', machine: 'laptop-id' } };
  };
  const lines = [];
  const machine = (name) => ({ laptop: 'laptop-id', vm: 'self' })[name.toLowerCase()];
  const run = (args) => runAgentCommand('delegate', [...args, '--', 'Look'],
    { rpc, self: 'self', machine, parentId: 'parent', ownAccount: 'claude-opus', write: (line) => lines.push(line), sleep: async () => {} });
  await run(['claude-opus', '--machine', 'Laptop']);
  assert.deepEqual(calls.map((call) => [call.env, call.method]), [['laptop-id', M.AGENT_LIST], ['self', M.SESSION_DELEGATE]]);
  assert.equal(calls.at(-1).params.machine, 'laptop-id');
  assert.equal(calls.at(-1).params.id, 'parent');
  assert.match(lines.at(-1), /on Laptop/);
  await run(['claude-opus', '--heavy', '--model', 'opus-v2']);
  assert.equal(calls.at(-1).params.heavy, 'claude');
  await run(['claude-opus', '--heavy', '--model', 'opus-v2', '--machine', 'vm']);
  assert.equal(calls.at(-1).params.heavy, undefined);
  assert.equal(calls.at(-1).params.machine, undefined, 'this machine is a plain helper');
  await assert.rejects(() => run(['same', '--machine', 'Laptop']), /helm agents --machine Laptop/);
  calls.length = 0;
  await runAgentCommand('agents', ['--machine', 'laptop', '--json'], { rpc, self: 'self', machine, write: () => {} });
  assert.equal(calls[0].env, 'laptop-id');
  const asleep = new Set(['laptop-id']);
  await runAgentCommand('agents', ['--machine', 'laptop', '--wake', '--model', 'Opus', '--json'], {
    self: 'self', machine, write: line => lines.push(line), wake: async id => { asleep.delete(id); },
    rpc: (id, ...args) => { if (asleep.has(id)) throw new Error('offline'); return rpc(id, ...args); },
  });
  assert.deepEqual(JSON.parse(lines.at(-1)).agents.map(a => [a.id, a.models]), [['claude-opus', ['opus-v2']]]);
});


test('a heavy helper uses a trusted machine with room and keeps the original commit if the checkout advances', async (t) => {
  const repo = join(process.env.HELM_DIR, 'demo');
  mkdirSync(repo);
  const git = (dir, ...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.org', ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'remote', 'add', 'origin', 'https://example.org/example/demo.git');
  git(repo, 'commit', '--allow-empty', '-qm', 'first');
  const project = await helperProject(repo);
  const request = { project, profileId: 'claude-opus', engine: 'claude', model: 'opus-v2' };
  const account = { id: 'claude-opus', engine: 'claude', available: true, auth: 'authenticated', models: ['opus-v2'] };
  const stats = (cores, free) => ({ cpu: { cores, used: 25 }, memory: { total: 32 * 2 ** 30, used: (32 - free) * 2 ** 30 } });
  const plan = {
    request, net: { self: 'vm', machines: { vm: {}, laptop: {}, desktop: {}, old: {}, gone: {}, offline: {} }, revoked: { gone: true } },
    presence: { laptop: { online: true }, desktop: { online: true }, old: { online: true }, gone: { online: true } },
    local: () => stats(2, 8),
    probe: async (machine, ask) => {
      if (machine === 'old') throw new Error('Unknown method');
      if (!acceptsHelper(account, ask)) return null;
      const cwd = await matchingCheckout(ask.project, [repo]);
      return { cwd, room: helperRoom(machine === 'desktop' ? stats(8, 18) : machine === 'laptop' ? stats(12, 1) : stats(16, 32)) };
    },
  };
  const pick = await placeHelper(plan);
  assert.deepEqual(pick, { machine: 'desktop', cwd: repo });
  account.limits = [{ used: 100 }];
  assert.equal(await placeHelper(plan), null);
  delete account.limits;
  assert.equal(await placeHelper({ ...plan, request: { ...request, model: 'other' } }), null);
  writeFileSync(join(repo, 'scratch'), 'not committed');
  assert.equal(await placeHelper(plan), null);
  rmSync(join(repo, 'scratch'));
  git(repo, 'commit', '--allow-empty', '-qm', 'second');
  assert.equal(await placeHelper(plan), null);
  const { sessions } = setup(t);
  const { session } = await sessions.delegate({
    profileId: request.profileId, model: request.model, task: 'Build', cwd: pick.cwd, worktree: true,
    helperCommit: project.commit, remoteParent: { id: 'parent', machine: 'vm', engine: 'claude' },
  });
  assert.equal(git(session.cwd, 'rev-parse', 'HEAD'), project.commit);
  assert.notEqual(session.cwd, repo);
});

test('the list and remote state use the same result as the CLI while a process stays alive', async (t) => {
  const { sessions, drivers } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  drivers.get(child.id).finish();
  const live = sessions.get(child.id);
  // A late process status must not replace a completed task result.
  live.delegation.status = 'working';
  const result = sessions.delegationResult(child.id);
  assert.equal(result.status, 'done');
  const rows = await sessions.list({ parentId: parent.id });
  assert.equal(rows.find((s) => s.id === child.id).delegation.status, result.status);
});

test('the list shows a finished helper from its saved status, without reading its history', async (t) => {
  const { sessions, drivers, calls } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  drivers.get(child.id).finish();
  // Sending the result to the chat reads the log once; that is not the list.
  await until(() => calls.some((call) => call.method === 'session.helper-result'));
  let reads = 0;
  const tail = sessions.events.tail.bind(sessions.events);
  t.mock.method(sessions.events, 'tail', (...args) => { reads++; return tail(...args); });
  const status = async () => (await sessions.list({ parentId: parent.id })).find((s) => s.id === child.id).delegation.status;
  assert.equal(await status(), 'done');
  sessions.get(child.id).delegation.status = 'error';
  assert.equal(await status(), 'error');
  assert.equal(reads, 0);
});


test('a result waits out a long offline time of its chat\'s machine and arrives once', async (t) => {
  const { sessions, drivers } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  const wait = globalThis.setTimeout, connected = sessions.remoteRpc;
  let checks = 0, tries = 0, online = false;
  t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => wait(ms === 30_000 ? () => { checks++; fn(); } : fn, ms === 30_000 ? 0 : ms, ...args));
  sessions.machineOnline = () => online;
  sessions.remoteRpc = async (machine, method, params) => {
    if (method === 'session.helper-result') tries++;
    if (!online) throw new Error('machine is offline');
    return connected(machine, method, params);
  };
  drivers.get(child.id).finish();
  await until(() => checks > 200);
  assert.ok(tries < 30, `asked ${tries} times in ${checks} checks`);
  const seen = checks;
  online = true;
  await until(() => sessions.get(child.id).delegation.notifiedSeq);
  assert.ok(checks - seen < 3, 'sent as soon as the machine is back');
  assert.match(drivers.get(parent.id).sent, /Opus on the laptop reviewed it/);
  assert.equal(sessions.get(parent.id).remoteHelpers[0].status, 'done');
  assert.equal(sessions.history(parent.id).events.filter((e) => e.type === 'turn.start' && String(e.turnId).startsWith(`local-result-${child.id}-`)).length, 1);
});

test('a confirmed missing remote helper stops counting, but an unreachable helper keeps its state', async (t) => {
  const { sessions } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  sessions.addRemoteHelper(parent.id, { id: 'missing', machine: 'laptop', status: 'working', team: { working: 3, blocked: 1, failed: 1 } });
  sessions.remoteRpc = async () => { throw new Error('offline'); };
  await sessions.reconcileRemoteHelpers(parent.id);
  assert.equal(sessions.get(parent.id).team.working, 4);
  sessions.remoteRpc = async () => ({ sessions: [{ id: 'missing', title: 'Review', delegation: { status: 'blocked' } }] });
  await sessions.reconcileRemoteHelpers(parent.id);
  assert.deepEqual(sessions.get(parent.id).team, { working: 0, blocked: 1, failed: 0 }, 'a change the offline chat missed');
  sessions.remoteRpc = async () => ({ sessions: [] });
  await sessions.reconcileRemoteHelpers(parent.id);
  const helper = sessions.remoteHelper('missing').helper;
  assert.equal(helper.status, 'interrupted');
  assert.equal(helper.removed, true);
  assert.deepEqual(sessions.get(parent.id).team, { working: 0, blocked: 0, failed: 0 });
});

test('deleting a remote helper saves its reply on the parent and clears its count', async (t) => {
  const { sessions } = setup(t);
  const parent = await sessions.start({ cwd: process.env.HELM_DIR, profileId: 'codex-main' });
  const child = await delegateAway(sessions, parent);
  await sessions.kill(child.id);
  const helper = sessions.remoteHelper(child.id).helper;
  assert.equal(helper.removed, true);
  assert.equal(helper.status, 'interrupted');
  assert.match(helper.result.output, /Opus on the laptop reviewed it/);
  assert.deepEqual(sessions.get(parent.id).team, { working: 0, blocked: 0, failed: 0 });
});
