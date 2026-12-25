import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-shell-alarm-'));
process.env.HELM_NO_SERVICE = '1';
process.env.HELM_DB = join(process.env.HELM_DIR, 'helm.db');
process.env.HELM_SSH_DIR = join(process.env.HELM_DIR, 'ssh');
process.env.HELM_TERMINALS_SOCKET = join(process.env.HELM_DIR, 'terminals.sock');
process.env.HELM_PROCS_SOCKET = join(process.env.HELM_DIR, 'procs.sock');
process.env.HELM_NATIVE_SOCKET = join(process.env.HELM_DIR, 'native.sock');
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));

test('saved quick-chat artifact subscriptions are repaired without ending actual background helpers', async (t) => {
  const dir = process.env.HELM_DIR;
  mkdirSync(join(dir, 'events'), { recursive: true });
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'quick1', title: 'chart', engine: 'claude', quick: true, cwd: '/tmp', status: 'idle',
    nativeAgents: { artifact: 'working', monitor: 'working', typed: 'working', helper: 'working', approval: 'blocked' },
    team: { working: 4, blocked: 1, failed: 0 },
  }, {
    id: 'quick2', title: 'finished chart', engine: 'claude', quick: true, cwd: '/tmp', status: 'idle',
    nativeAgents: { artifact: 'working' }, team: { working: 1, blocked: 0, failed: 0 },
  }] }));
  writeFileSync(join(dir, 'events', 'quick1.jsonl'), [
    { type: 'item.start', id: 'artifact', kind: 'tool', name: 'Artifact' },
    { type: 'item.update', id: 'artifact', agent: { id: 'watch1', status: 'running' } },
    { type: 'item.start', id: 'monitor', kind: 'tool', name: 'Monitor' },
    { type: 'item.update', id: 'typed', agent: { id: 'watch2', status: 'running', type: 'monitor_ws' } },
    { type: 'item.start', id: 'helper', kind: 'subagent', name: 'Agent' },
    { type: 'item.start', id: 'approval', kind: 'subagent', name: 'Task' },
  ].map((e, i) => JSON.stringify({ seq: i + 1, at: i + 1, ...e })).join('\n') + '\n');
  writeFileSync(join(dir, 'events', 'quick2.jsonl'), JSON.stringify({
    seq: 1, at: 1, type: 'item.start', id: 'artifact', kind: 'tool', name: 'Artifact',
  }) + '\n');
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: () => { throw Error('history must not launch'); } });
  t.after(() => sessions.stop());
  const s = sessions.get('quick1');
  assert.equal(s.status, 'idle');
  assert.deepEqual(s.nativeAgents, { helper: 'working', approval: 'blocked' });
  assert.deepEqual(s.team, { working: 1, blocked: 1, failed: 0 });
  assert.deepEqual(sessions.get('quick2').team, { working: 0, blocked: 0, failed: 0 });
  assert.equal(sessions.hasActiveDelegations('quick2'), false);
  sessions.flush();
  const saved = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).sessions[0];
  assert.deepEqual(saved.nativeAgents, s.nativeAgents, 'the repair survives another restart');
});

test('dismissing a saved native and delegated failure survives daemon restart', async t => {
  const dir = process.env.HELM_DIR;
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'dismiss-parent', engine: 'codex', cwd: dir, status: 'idle',
    nativeAgents: { failed: 'error' }, team: { working: 0, blocked: 0, failed: 2 },
  }, {
    id: 'dismiss-child', engine: 'codex', cwd: dir, status: 'idle',
    delegation: { parentId: 'dismiss-parent', status: 'error', finishedAt: 100 },
  }] }));
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: () => { throw Error('history must not launch'); } });
  sessions.dismissChildFailures('dismiss-parent');
  sessions.stop();
  const restored = new Sessions({ makeDriver: () => { throw Error('history must not launch'); } });
  t.after(() => restored.stop());
  assert.equal(restored.get('dismiss-parent').team.failed, 0);
  assert.equal(restored.get('dismiss-parent').nativeAgents.failed, 'error');
  assert.equal(restored.get('dismiss-child').delegation.status, 'error');
  restored.dismissChildFailures('dismiss-parent');
  assert.equal(restored.get('dismiss-parent').team.failed, 0, 'recomputing the counts keeps the acknowledgements');
});

test('a shell failure whose start was trimmed is repaired from the account transcript', async t => {
  const dir = process.env.HELM_DIR;
  const home = join(dir, 'claude-home'), cwd = join(dir, '.helm', 'worktrees', 'my_app');
  const sessionId = '12345678-1234-1234-1234-123456789abc';
  // Claude puts a dash for every character that is not a letter or a digit.
  const folder = join(home, 'projects', cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${sessionId}.jsonl`), [
    { message: { content: [{ type: 'tool_use', id: 'trimmed-bash', name: 'Bash' }] } },
    { message: { content: [{ type: 'tool_use', id: 'real-agent', name: 'Agent' }] } },
  ].map(e => JSON.stringify(e)).join('\n') + '\n');
  writeFileSync(join(dir, 'profiles.json'), JSON.stringify({ profiles: [{ id: 'isolated-claude', env: { CLAUDE_CONFIG_DIR: home } }] }));
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [{
    id: 'trimmed-parent', engine: 'claude', profileId: 'isolated-claude', engineSessionId: sessionId, cwd, status: 'idle',
    nativeAgents: { 'trimmed-bash': 'error', 'real-agent': 'error' }, team: { working: 0, blocked: 0, failed: 2 },
  }] }));
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: () => { throw Error('history must not launch'); } });
  t.after(() => sessions.stop());
  await once(sessions, 'session', { signal: AbortSignal.timeout(3000) });
  assert.deepEqual(sessions.get('trimmed-parent').nativeAgents, { 'real-agent': 'error' });
  assert.equal(sessions.get('trimmed-parent').team.failed, 1, 'a real failed agent keeps its alert');
  sessions.flush();
  const saved = JSON.parse(readFileSync(join(dir, 'sessions.json'), 'utf8')).sessions[0];
  assert.deepEqual(saved.nativeAgents, { 'real-agent': 'error' });
});

test('a finished Codex helper with several calls no longer keeps the chat running after restart', async t => {
  const dir = process.env.HELM_DIR;
  mkdirSync(join(dir, 'events'), { recursive: true });
  const id = 'codex-calls';
  const saved = { id, engine: 'codex', title: 'Build', cwd: '/tmp', quick: true, status: 'idle', spawned: true,
    nativeAgents: { first: 'working', second: 'working', active: 'working' }, team: { working: 3, blocked: 0, failed: 0 } };
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ version: 1, sessions: [saved] }));
  const call = (id, child) => [
    { type: 'item.start', kind: 'subagent', name: 'spawn_agent', id, agent: { id: child, status: 'running' } },
    { type: 'subagent.status', id, status: 'working' },
    { type: 'item.update', id, agent: { id: child, status: 'running' } },
  ];
  const events = [
    ...call('first', 'child'), ...call('active', 'other'), ...call('second', 'child'), ...call('last', 'child'),
    { type: 'subagent.status', id: 'last', status: 'idle' },
    { type: 'item.update', id: 'first', agent: { id: 'child', lastTool: 'old step' } },
  ];
  writeFileSync(join(dir, 'events', id + '.jsonl'), events.map((e, i) => JSON.stringify({ seq: i + 1, at: i + 1, ...e })).join('\n') + '\n');
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions({ makeDriver: () => { throw Error('history must not launch'); } });
  t.after(() => sessions.stop());
  const chat = sessions.get(id);
  assert.deepEqual(chat.nativeAgents, { active: 'working' });
  assert.equal(chat.team.working, 1);
  const { agent } = await sessions.nativeAgent(id, 'first');
  assert.equal(agent.status, 'done');
  assert.equal(chat.nativeCards.length, 2);
  assert.equal(chat.team.working, 1, 'opening old activity must not bring the count back');
  sessions.flush();
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'sessions.json'))).sessions[0].nativeAgents, { active: 'working' });
});
