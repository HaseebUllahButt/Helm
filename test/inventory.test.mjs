import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

// Inventory reads real stores under HELM_DIR/XDG_DATA_HOME; point both at
// scratch before the modules that resolve them load.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-inv-'));
const XDG = mkdtempSync(join(tmpdir(), 'helm-xdg-'));
process.env.XDG_DATA_HOME = XDG;
process.env.XDG_STATE_HOME = join(XDG, 'state');
for (const [key, file] of Object.entries({ HELM_DB: 'db.sqlite', HELM_SSH_DIR: 'ssh', HELM_NATIVE_SOCKET: 'native.sock', HELM_TERMINALS_SOCKET: 'terminals.sock', HELM_PROCS_SOCKET: 'procs.sock' })) process.env[key] = join(process.env.HELM_DIR, file);

const SECONDS = Math.floor(Date.now() / 1000);

test('chats that ran under the temporary folder are tests, not the owner\'s history', async () => {
  const { scratchFolder } = await import('../packages/connect/src/inventory.js');
  assert.equal(scratchFolder(tmpdir()), true);
  assert.equal(scratchFolder(join(tmpdir(), 'claude-1000', 'scratchpad')), true);
  assert.equal(scratchFolder('~/dev/helm'), false);
  assert.equal(scratchFolder(join(process.env.HELM_DIR, 'worktrees', 'x')), true, "Helm's own folders are not the owner's chats");
  assert.equal(scratchFolder('/tmpfoo/project'), false, 'only inside the folder, not a name that starts the same');
  assert.equal(scratchFolder(null), false);
});

test('Codex subagent and one-shot worker rollouts stay out of recent history without hiding user forks', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-codex-inventory-'));
  const dir = join(home, 'sessions');
  mkdirSync(dir);
  const entries = [
    { id: 'root', source: 'cli' },
    { id: 'child', source: { subagent: { thread_spawn: { parent_thread_id: 'root', depth: 1 } } } },
    { id: 'review', source: { subagent: 'review' } },
    { id: 'worker', source: 'exec', originator: 'codex_exec' },
    { id: 'fork', source: 'vscode', forked_from_id: 'root' },
  ];
  for (const p of entries) writeFileSync(join(dir, `${p.id}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { ...p, cwd: '/tmp/project' } }) + '\n');
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'test-codex', engine: 'codex', env: { CODEX_HOME: home } }]);
  assert.deepEqual(rows.filter((r) => r.engine === 'codex').map((r) => r.id).sort(), ['fork', 'root']);
});

test('many new helper files never push the owner\'s chats out of the list', async () => {
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const home = mkdtempSync(join(tmpdir(), 'helm-helpers-inventory-')), now = Date.now() / 1000;
  const put = (path, row, age) => { mkdirSync(join(path, '..'), { recursive: true }); writeFileSync(path, JSON.stringify(row) + '\n'); utimesSync(path, now - age, now - age); };
  const claude = (id, extra) => ({ type: 'user', cwd: '/home/x/app', sessionId: id, message: { role: 'user', content: 'Fix it' }, ...extra });
  const codex = (id, extra) => ({ type: 'session_meta', payload: { id, source: 'cli', cwd: '/home/x/app', ...extra } });
  put(join(home, 'projects/app/chat.jsonl'), claude('chat'), 1000);
  put(join(home, 'sessions/chat.jsonl'), codex('chat'), 1000);
  for (let i = 0; i < 100; i++) {
    put(join(home, `projects/app/chat/subagents/agent-${i}.jsonl`), claude('chat', { isSidechain: true }), i);
    put(join(home, `sessions/worker-${i}.jsonl`), codex(`worker-${i}`, { source: 'exec' }), i);
  }
  for (const [engine, key] of [['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']]) {
    const rows = await inventory([{ id: engine, engine, env: { [key]: home } }]);
    assert.deepEqual(rows.filter((r) => r.engine === engine).map((r) => r.id), ['chat'], engine);
  }
});

function devinStore(accountDir, { hiddenColumn = true } = {}) {
  const dir = join(XDG, accountDir, 'cli');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'sessions.db'));
  db.exec(`CREATE TABLE sessions (
    id TEXT PRIMARY KEY, title TEXT, working_directory TEXT, model TEXT,
    created_at INTEGER, last_activity_at INTEGER${hiddenColumn ? ', hidden INTEGER' : ''})`);
  return db;
}

test('devin inventory: sqlite store, seconds become ms, hidden stays out', async () => {
  const db = devinStore('devin');
  const ins = db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)');
  ins.run('slug-one', 'Fix the grey bar', '/tmp/proj-a', 'devin-1', SECONDS - 500, SECONDS - 50, 0);
  ins.run('slug-two', 'Second thread', '/tmp/proj-b', 'devin-1', SECONDS - 400, SECONDS - 10, 1);
  db.close();

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'devin', engine: 'devin', env: {} }]);
  const found = rows.filter((r) => r.engine === 'devin');

  assert.deepEqual(found.map((r) => r.id), ['slug-one']);
  assert.equal(found[0].title, 'Fix the grey bar');
  assert.equal(found[0].cwd, '/tmp/proj-a');
  assert.equal(found[0].updatedAt, (SECONDS - 50) * 1000, 'devin stores seconds; the app speaks ms');
  assert.equal(found[0].model, 'devin-1');
  // Newest-first ordering came from the query, not the table.
});

test('a devin store old enough to lack `hidden` is still read', async () => {
  const db = devinStore('devin-legacy', { hiddenColumn: false });
  db.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(
    'old-one', 'Ancient thread', '/tmp/proj-c', 'devin-1', SECONDS - 900, SECONDS - 800);
  db.close();

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'devin', engine: 'devin', env: {} }]);
  assert.ok(rows.some((r) => r.id === 'old-one'), 'a missing column must not skip the store');
});

test('two devin profiles do not double-count the shared store', async () => {
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([
    { id: 'devin', engine: 'devin', env: {} },
    { id: 'devin-work', engine: 'devin', env: { XDG_CONFIG_HOME: '~/.config-work' } },
  ]);
  const ids = rows.filter((r) => r.engine === 'devin').map((r) => r.id);
  assert.equal(new Set(ids).size, ids.length, 'same sqlite rows, one profile each - no dupes');
});

test('a profiles file fresh from join answers; an old one is stale', async () => {
  const { saveProfiles, profilesStale, currentProfiles } =
    await import('../packages/connect/src/profiles.js');

  saveProfiles([{ id: 'kept', engine: 'codex', cmd: 'codex', source: 'custom' }]);
  assert.equal(profilesStale(), false);
  // A fresh file is trusted: currentProfiles must not rediscover over it.
  assert.deepEqual((await currentProfiles()).map((p) => p.id), ['kept']);

  const file = join(process.env.HELM_DIR, 'profiles.json');
  const old = new Date(Date.now() - 10 * 60_000);
  utimesSync(file, old, old);
  assert.equal(profilesStale(), true);
});

test('opencode inventory: the model is a JSON object, not a name', async () => {
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const dir = join(XDG, 'opencode-test');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`CREATE TABLE session (
    id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER,
    agent TEXT, model TEXT)`);
  const ins = db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)');
  // What opencode really writes, and what the row filled up with before.
  ins.run('oc-1', 'A thread', '/tmp/oc', Date.now(), 'build',
    '{"id":"muse-spark-1.2","providerID":"opencode","variant":"xhigh"}');
  // A plain name, in case a version ever writes one, and a broken value.
  ins.run('oc-2', 'Another', '/tmp/oc', Date.now() - 1000, 'build', 'plain-model-name');
  ins.run('oc-3', 'Third', '/tmp/oc', Date.now() - 2000, 'build', '{not json');
  db.close();

  const found = await inventory([
    { id: 'oc', engine: 'opencode', env: { XDG_CONFIG_HOME: '~/.config' } },
  ]);
  const by = (id) => found.find((s) => s.id === id);
  assert.equal(by('oc-1').model, 'muse-spark-1.2', 'the name out of the object');
  assert.equal(by('oc-2').model, 'plain-model-name', 'a plain name is left alone');
  assert.equal(by('oc-3').model, null, 'nonsense becomes nothing, not JSON on screen');
});

test('OpenCode 2 keeps migrated history reachable after V1 is removed', async () => {
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const dir = join(XDG, 'opencode-v2-test');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, 'opencode.db'));
  db.exec(`
    CREATE TABLE session (
      id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER,
      agent TEXT, model TEXT);
    CREATE TABLE session_v2 (
      id TEXT PRIMARY KEY, title TEXT, directory TEXT, time_updated INTEGER,
      agent TEXT, model TEXT);
  `);
  db.prepare('INSERT INTO session VALUES (?, ?, ?, ?, ?, ?)').run(
    'v1-shared', 'V1 thread', '/tmp/v1', Date.now() - 1000, 'build', 'old-model');
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)').run(
    'v1-shared', 'V1 thread', '/tmp/v1', Date.now() - 1000, 'build', 'old-model');
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, ?, ?, ?, ?)').run(
    'v2-only', 'V2 thread', '/tmp/v2', Date.now(), 'build', '{"id":"new-model"}');
  db.close();

  const found = await inventory([
    { id: 'oc2', engine: 'opencode2', env: { XDG_CONFIG_HOME: '~/.config' } },
    { id: 'oc1', engine: 'opencode', env: { XDG_CONFIG_HOME: '~/.config' } },
  ]);
  const rows = found.filter((r) => r.engine === 'opencode2');
  assert.ok(rows.some((r) => r.id === 'v2-only' && r.model === 'new-model'));
  assert.ok(!rows.some((r) => r.id === 'v1-shared'), 'the V1 backfill is not listed twice');
  const onlyV2 = await inventory([{ id: 'oc2', engine: 'opencode2', env: {} }]);
  assert.ok(onlyV2.some((r) => r.id === 'v1-shared' && r.engine === 'opencode2'), 'removing V1 must not hide migrated conversations');
});

test('pi inventory trusts each log\'s own session header, not its folder name', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-pi-home-'));
  const dir = join(home, 'sessions', '--tmp-oddly-named--');
  mkdirSync(dir, { recursive: true });
  const log = join(dir, '2026-09-20_abc123.jsonl');
  writeFileSync(log, [
    { type: 'session', id: 'pi-1', cwd: '/work/real-folder', timestamp: SECONDS - 100 },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'rebuild the cache layer' }] }, timestamp: SECONDS - 90 },
    { type: 'message', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] }, timestamp: SECONDS - 80 },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  // A file without a session header is skipped, not guessed.
  writeFileSync(join(dir, 'stray.jsonl'), '{"type":"message"}\n');

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const accounts = [{ id: 'pi', engine: 'pi', env: { PI_CODING_AGENT_DIR: home } }];
  const rows = await inventory(accounts);
  const found = rows.find((r) => r.id === 'pi-1');
  assert.ok(found, 'the session is listed');
  assert.deepEqual(await inventory(accounts, { only: [{ engine: 'pi', transcript: log }] }), [found], 'a look for one chat says the same');
  assert.equal(found.cwd, '/work/real-folder');
  assert.equal(found.title, 'rebuild the cache layer');
  assert.equal(found.transcript, log);
  assert.equal(found.active, false);
});

test('pi inventory says which model and thinking level a conversation resumes with', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-pi-model-'));
  const dir = join(home, 'sessions', '--work--');
  mkdirSync(dir, { recursive: true });
  // Recorded shape from pi 0.99.1: the model is not in the header.
  const short = [
    { type: 'session', version: 3, id: 'pi-short', cwd: '/work' },
    { type: 'model_change', provider: 'explabs', modelId: 'qwen3.8-flash' },
    { type: 'thinking_level_change', thinkingLevel: 'high' },
    { type: 'model_change', provider: 'devin', modelId: 'deepseek-v4-flash-high' },
    { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
    { type: 'thinking_level_change', thinkingLevel: 'max' },
  ];
  writeFileSync(join(dir, 'a_pi-short.jsonl'), short.map((l) => JSON.stringify(l)).join('\n') + '\n');
  // A long history switched model far past its opening lines.
  const filler = { type: 'message', message: { role: 'user', content: [{ type: 'text', text: 'x'.repeat(4000) }] } };
  const long = [
    { type: 'session', version: 3, id: 'pi-long', cwd: '/work' },
    { type: 'model_change', provider: 'explabs', modelId: 'qwen3.8-flash' },
    ...Array.from({ length: 200 }, () => filler),
    { type: 'message', message: { role: 'assistant', provider: 'devin', model: 'swe-2', thinkingLevel: 'low', content: [] } },
    ...Array.from({ length: 5 }, () => filler),
  ];
  writeFileSync(join(dir, 'b_pi-long.jsonl'), long.map((l) => JSON.stringify(l)).join('\n') + '\n');

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'pi', engine: 'pi', env: { PI_CODING_AGENT_DIR: home } }]);
  const shortRow = rows.find((r) => r.id === 'pi-short');
  assert.equal(shortRow.model, 'devin/deepseek-v4-flash-high');
  assert.equal(shortRow.effort, 'max');
  const longRow = rows.find((r) => r.id === 'pi-long');
  assert.equal(longRow.model, 'devin/swe-2');
  assert.equal(longRow.effort, 'low');
});

test('agy inventory reads conversation_summaries.db under the gemini home', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'helm-agy-home-'));
  const root = join(home, 'antigravity-cli');
  mkdirSync(join(root, 'conversations'), { recursive: true });
  const db = new DatabaseSync(join(root, 'conversation_summaries.db'));
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, preview TEXT, step_count INTEGER,
    last_modified_time TEXT, workspace_uris TEXT, status TEXT, source TEXT,
    project_id TEXT, agent_name TEXT, parent_conversation_id TEXT, nesting_depth INTEGER,
    battle_id TEXT, winning_conversation_id TEXT, not_fully_idle INTEGER,
    killed INTEGER, last_user_input_time TEXT, last_user_input_step_index INTEGER,
    app_data_dir TEXT, raw_summary BLOB, group_id TEXT)`);
  db.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, not_fully_idle, killed) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'conv-agy-1', 'Add Antigravity IDE Integration', 'a preview',
    '["file:///work/space%20dir"]', '2026-09-25 10:40:44.358828343+00:00', 0, 0);
  db.prepare('INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, last_modified_time, not_fully_idle, killed) VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    'conv-agy-2', '', '', '["file:///tmp"]', '2026-09-25 09:00:00+00:00', 0, 0);
  db.close();
  writeFileSync(join(root, 'conversations', 'conv-agy-1.db'), '');

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'agy', engine: 'agy', env: { GEMINI_CLI_HOME: home } }]);
  const found = rows.find((r) => r.id === 'conv-agy-1');
  assert.ok(found, 'the conversation is listed');
  assert.equal(found.title, 'Add Antigravity IDE Integration');
  assert.equal(found.cwd, '/work/space dir', 'file:// URI decoded');
  assert.ok(found.updatedAt > 0, 'nanosecond timestamp parsed');
  assert.equal(found.transcript, join(root, 'conversations', 'conv-agy-1.db'));
  assert.equal(found.active, false, 'no live writer means not active');
  const bare = rows.find((r) => r.id === 'conv-agy-2');
  assert.equal(bare.title, 'tmp', 'falls back to the folder name');

  // A real session-specific writer establishes ownership independently of
  // cwd matching. The DB busy flag then distinguishes work from an idle TUI.
  const script = join(home, 'agy');
  writeFileSync(script, 'require("node:fs").openSync(process.argv[2], "r+"); process.stdout.write("ready"); setInterval(() => {}, 1000);');
  const writer = spawn(process.execPath, [script, found.transcript], { cwd: home, stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(() => writer.kill());
  await once(writer.stdout, 'data');
  const edit = new DatabaseSync(join(root, 'conversation_summaries.db'));
  t.after(() => edit.close());
  const lookup = async () => (await inventory([{ id: 'agy', engine: 'agy', env: { GEMINI_CLI_HOME: home } }])).find((r) => r.id === found.id);
  edit.prepare('UPDATE conversation_summaries SET not_fully_idle = 1 WHERE conversation_id = ?').run(found.id);
  const busy = await lookup();
  assert.equal(busy.writerPid, writer.pid, 'unique database writer is found even with a different process cwd');
  assert.equal(busy.status, 'working');
  edit.prepare('UPDATE conversation_summaries SET not_fully_idle = 0 WHERE conversation_id = ?').run(found.id);
  assert.equal((await lookup()).status, 'idle');
  edit.prepare('UPDATE conversation_summaries SET not_fully_idle = NULL WHERE conversation_id = ?').run(found.id);
  assert.equal((await lookup()).status, 'unknown', 'an absent flag does not prove idle');
  edit.prepare('UPDATE conversation_summaries SET not_fully_idle = 1, killed = 1 WHERE conversation_id = ?').run(found.id);
  assert.equal((await lookup()).status, 'done', 'killed conversations do not run from a stale busy flag');
});

test('grok inventory reads summary.json; no live writer means not active', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-grok-home-'));
  const dir = join(home, 'sessions', '%2Fwork%2Fproj', 'uuid-1');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'summary.json'), JSON.stringify({
    info: { id: 'grok-1', cwd: '/work/proj' },
    session_summary: 'Fixing the pipeline',
    current_model_id: 'grok-4',
    updated_at: new Date((SECONDS - 60) * 1000).toISOString(),
  }));
  writeFileSync(join(dir, 'chat_history.jsonl'), '{"type":"user","content":"hey"}\n');
  // The registry claims a live session, but no process owns it - the id
  // alone must not light the row up as running.
  writeFileSync(join(home, 'active_sessions.json'), JSON.stringify([{ id: 'grok-1' }]));

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'grok', engine: 'grok', env: { GROK_HOME: home } }]);
  const found = rows.find((r) => r.id === 'grok-1');
  assert.ok(found, 'the session is listed');
  assert.equal(found.title, 'Fixing the pipeline');
  assert.equal(found.cwd, '/work/proj');
  assert.equal(found.model, 'grok-4');
  assert.equal(found.active, false, 'a registry id without a process is not active');
});

test('antigravity inventory sorts before it caps: the newest db survives a crowded folder', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-agy-managed-'));
  const dir = join(home, 'antigravity-acp', 'conversations');
  mkdirSync(dir, { recursive: true });
  const total = 90; // past the PER_ENGINE*2 scan window
  const base = SECONDS * 1000 - total * 60_000;
  for (let i = 0; i < total; i++) {
    const id = `conv-${String(i).padStart(3, '0')}`;
    writeFileSync(join(dir, `${id}.meta`), JSON.stringify({ cwd: `/work/${id}` }));
    const db = join(dir, `${id}.db`);
    writeFileSync(db, '');
    const at = new Date(base + i * 60_000);
    utimesSync(db, at, at);
  }

  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = (await inventory([{ id: 'agym', engine: 'antigravity', env: { GEMINI_HOME: home } }]))
    .filter((r) => r.engine === 'antigravity');
  assert.equal(rows.length, 40, 'only PER_ENGINE conversations are listed');
  assert.equal(rows[0].id, 'conv-089', 'the newest conversation leads the list');
  assert.equal(rows.at(-1).id, 'conv-050', 'the cut keeps the newest 40');
  assert.ok(!rows.some((r) => r.id === 'conv-049'), 'older conversations stay out');
});

test('a Claude chat helm started is named for what the owner typed, not helm\'s note', async () => {
  const home = mkdtempSync(join(tmpdir(), 'helm-claude-home-'));
  const dir = join(home, 'projects', '-work-app');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, '11111111-1111-4111-8111-111111111111.jsonl'), [
    { type: 'user', cwd: '/work/app', message: { role: 'user', content: '[helm delegation: CLI accounts: claudea (claude, authenticated).]\n\nFix the settings icon' } },
  ].map((l) => JSON.stringify(l)).join('\n') + '\n');
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const rows = await inventory([{ id: 'claudex', engine: 'claude', env: { CLAUDE_CONFIG_DIR: home } }]);
  assert.equal(rows.find((r) => r.cwd === '/work/app')?.title, 'Fix the settings icon');
});

test('a remembered chat opening still sees a first message written after the last look', async () => {
  const { appendFileSync } = await import('node:fs');
  const home = mkdtempSync(join(tmpdir(), 'helm-claude-home-'));
  const dir = join(home, 'projects', '-work-new');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, '22222222-2222-4222-8222-222222222222.jsonl');
  writeFileSync(file, JSON.stringify({ type: 'summary', leafUuid: 'x' }) + '\n');
  const { inventory } = await import('../packages/connect/src/inventory.js');
  const profile = [{ id: 'claudey', engine: 'claude', env: { CLAUDE_CONFIG_DIR: home } }];
  assert.equal((await inventory(profile)).length, 0, 'no first message yet, so no chat');
  appendFileSync(file, JSON.stringify({ type: 'user', cwd: '/work/new', message: { role: 'user', content: 'Ship the logo' } }) + '\n');
  assert.equal((await inventory(profile)).find((r) => r.cwd === '/work/new')?.title, 'Ship the logo');
  // A long history keeps its opening once read, however much it grows.
  appendFileSync(file, Array.from({ length: 2000 }, (_, i) => JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'x'.repeat(40) + i } })).join('\n') + '\n');
  assert.equal((await inventory(profile)).find((r) => r.cwd === '/work/new')?.title, 'Ship the logo');
  appendFileSync(file, JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: 'more' } }) + '\n');
  assert.equal((await inventory(profile)).find((r) => r.cwd === '/work/new')?.title, 'Ship the logo');
});

// `opencode` can be OpenCode 2, and both share one database. A helper run as
// `opencode` but found as `opencode2` must match its own record, or it shows
// twice in Finished.
test('an OpenCode 2 chat found by the finder matches a helper run as opencode', async () => {
  const { conversationKey } = await import('../packages/connect/src/engines.js');
  assert.equal(conversationKey('opencode2', 'ses_1'), conversationKey('opencode', 'ses_1'));
  assert.notEqual(conversationKey('opencode', 'ses_1'), conversationKey('opencode', 'ses_2'));
});
