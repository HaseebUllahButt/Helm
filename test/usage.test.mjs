import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, mkdirSync, statSync, readFileSync, symlinkSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';

// Database engines read their ledgers from the data dir whether or not a
// profile names them - so point it at scratch space, or the machine this
// suite happens to run on would leak its own history into every total.
process.env.XDG_DATA_HOME = mkdtempSync(join(tmpdir(), 'helm-usage-xdg-'));
process.env.GEMINI_CLI_HOME = process.env.GEMINI_HOME = join(process.env.XDG_DATA_HOME, 'gemini');

const { UsageReader, foldBuckets } = await import('../packages/usage/src/index.js');
const { FileRollupCache, foldLinesFrom, bucketKey } =
  await import('../packages/usage/src/scan-cache.js');
const { claudeParser, codexParser } = await import('../packages/usage/src/scanners.js');
const { CODEX_PRICING, CODEX_PRICING_PRE_CUT, OTHER_PRICING, priceBucket } =
  await import('../packages/usage/src/pricing.js');

// The usage screen is a bill. Every number on it is derived from files helm
// does not own and cannot re-read cheaply, so the things worth pinning down are
// the ones that would be wrong quietly: a resumed scan that double counts, a
// model that loses its name halfway through a file, a rate that moved, an
// account reached twice under two names.

const tmp = () => mkdtempSync(join(tmpdir(), 'helm-usage-'));

/** One Claude assistant turn, as the CLI writes it. */
const claudeTurn = (id, date, model, u, cwd = '/work/repo') => JSON.stringify({
  type: 'assistant', timestamp: `${date}T10:00:00.000Z`, cwd,
  message: { id, role: 'assistant', model, usage: u },
}) + '\n';

const usage = (input, output, cacheRead = 0, cacheWrite = 0) => ({
  input_tokens: input, output_tokens: output,
  cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite,
});

// ----------------------------------------------------------- reading files

test('a torn last line is left for the next pass, not lost', async () => {
  // A log being appended to can be stat'ed mid-line. Recording the file size
  // would skip past the remainder and that turn's tokens would never be counted.
  const dir = tmp();
  const f = join(dir, 'a.jsonl');
  writeFileSync(f, 'one\ntwo\nthree-still-being-written');
  const seen = [];
  const first = await foldLinesFrom(f, 0, (l) => seen.push(l));
  assert.deepEqual(seen, ['one', 'two']);
  assert.equal(first.consumed, 'one\ntwo\n'.length);

  appendFileSync(f, '\n');
  const more = [];
  const second = await foldLinesFrom(f, first.consumed, (l) => more.push(l));
  assert.deepEqual(more, ['three-still-being-written'], 'the completed line must arrive whole');
  assert.equal(second.consumed, statSync(f).size);
  rmSync(dir, { recursive: true, force: true });
});

test('resuming a grown transcript counts exactly what a cold read would', async () => {
  const dir = tmp();
  const f = join(dir, 'b.jsonl');
  let body = '';
  for (let i = 0; i < 20; i++) body += claudeTurn(`m${i}`, '2026-09-10', 'claude-opus-5', usage(10, 5, 100, 0));
  writeFileSync(f, body);

  const incremental = new FileRollupCache({ id: 'claude', parser: claudeParser });
  const first = await incremental.scan([f]);
  assert.equal(first.parsed, 1);

  let more = '';
  for (let i = 20; i < 35; i++) more += claudeTurn(`m${i}`, '2026-09-10', 'claude-opus-5', usage(10, 5, 100, 0));
  appendFileSync(f, more);
  const second = await incremental.scan([f]);
  assert.equal(second.appended, 1, 'a grown transcript is read from where the last scan stopped');
  assert.ok(second.bytesSkipped > 0, 'the prefix it already read must not be re-read');

  const cold = new FileRollupCache({ id: 'claude', parser: claudeParser });
  await cold.scan([f]);
  assert.deepEqual(
    Object.fromEntries(incremental.fold()), Object.fromEntries(cold.fold()),
    'an incremental fold and a cold fold must agree exactly',
  );
  assert.equal(incremental.fold().get(bucketKey({ date: '2026-09-10T10', model: 'claude-opus-5', project: '/work/repo' })).turns, 35);
  // Rewriting the same records with whitespace grows the file in place.
  // Reading from the previous offset would count the last turns twice.
  writeFileSync(f, (body + more).replaceAll('":"', '": "'));
  await incremental.scan([f]);
  assert.deepEqual(incremental.fold(), cold.fold());
  rmSync(dir, { recursive: true, force: true });
});

test('a Codex rollout keeps its model across an incremental boundary', async () => {
  // A rollout names its model once, in a turn_context near the top. A tail
  // parsed without carrying that forward bills the whole session to the
  // default model - which on this table is a different price.
  const dir = tmp();
  const f = join(dir, 'rollout.jsonl');
  const ctx = JSON.stringify({ type: 'turn_context', timestamp: '2026-09-10T09:00:00.000Z', payload: { model: 'gpt-5.6-sol', cwd: '/srv/app' } }) + '\n';
  const count = (n) => JSON.stringify({
    type: 'event_msg', timestamp: '2026-09-10T09:0' + n + ':00.000Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1000, cached_input_tokens: 900, output_tokens: 50 } } },
  }) + '\n';
  writeFileSync(f, ctx + count(1) + count(2));

  const cache = new FileRollupCache({ id: 'codex', parser: codexParser });
  await cache.scan([f]);
  appendFileSync(f, count(3) + count(4));
  await cache.scan([f]);

  const keys = [...cache.fold().keys()];
  assert.deepEqual(keys, [bucketKey({ date: '2026-09-10T09', model: 'gpt-5.6-sol', project: '/srv/app' })],
    'the appended turns must not fall back to the default model');
  assert.equal(cache.fold().get(keys[0]).turns, 4);
  rmSync(dir, { recursive: true, force: true });
});

test('a Codex fork rewrites the dates of copied calls but leaves them on the original bill', async (t) => {
  const dir = tmp(), original = join(dir, 'z.jsonl'), fork = join(dir, 'a.jsonl');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const turn = (day, id, ...totals) => {
    const timestamp = day + 'T12:00:00Z';
    return [{ type: 'task_started', turn_id: id }, ...totals.map(n => ({
      type: 'token_count', info: { total_token_usage: { total_tokens: n }, last_token_usage: { input_tokens: 10 } },
    }))].map(payload => JSON.stringify({ type: 'event_msg', timestamp, payload }) + '\n').join('');
  };
  // A restore can put the copy on disk first. One turn can have several calls.
  writeFileSync(fork, turn('2026-09-11', 'one', 10, 20) + turn('2026-09-11', 'two', 30));
  writeFileSync(original, turn('2026-09-10', 'one', 10, 20, 20) + turn('2026-09-10', 'three', 30));
  const cache = new FileRollupCache({ id: 'codex', parser: codexParser });
  await cache.scan([fork, original], { root: dir });
  const rows = [...cache.fold().entries()].map(([key, b]) => [key.slice(0, 10), b.turns, b.input]).sort();
  assert.deepEqual(rows, [['2026-09-10', 3, 30], ['2026-09-11', 1, 10]]);
});

test('a message the CLI wrote twice is counted once', async () => {
  const dir = tmp();
  const f = join(dir, 'dup.jsonl');
  const turn = claudeTurn('same-id', '2026-09-10', 'claude-opus-5', usage(100, 10, 0, 0));
  const spaced = claudeTurn('other', '2026-09-10', 'claude-opus-5', usage(100, 10)).replaceAll('":"', '": "');
  writeFileSync(f, turn + turn + spaced);
  const cache = new FileRollupCache({ id: 'claude', parser: claudeParser });
  await cache.scan([f]);
  const b = [...cache.fold().values()][0];
  assert.equal(b.turns, 2, 'the repeated message id must not be counted a second time');
  assert.equal(b.input, 200);
  rmSync(dir, { recursive: true, force: true });
});

test('messages copied into a branched chat are counted once, also after a restart and once the original is deleted', async () => {
  const dir = tmp(), original = join(dir, 'z.jsonl'), branch = join(dir, 'a.jsonl');
  const turn = (id, input = 100) => claudeTurn(id, '2026-09-10', 'claude-opus-5', usage(input, 0));
  const total = (cache, files) => { const b = [...cache.fold(files, dir).values()][0]; return [b.input, b.turns]; };
  const load = (from) => { const c = new FileRollupCache({ id: 'claude', parser: claudeParser }); if (from) c.loadJSON(JSON.parse(JSON.stringify(from))); return c; };
  writeFileSync(original, turn('m1') + turn('m2'));
  let cache = load();
  await cache.scan([original], { root: dir });
  writeFileSync(branch, turn('m1') + turn('m2') + turn('m3', 10));
  cache = load(cache);
  await cache.scan([branch, original], { root: dir });
  assert.deepEqual(total(cache, [branch, original]), [210, 3]);
  appendFileSync(original, turn('m4'));
  await cache.scan([branch, original], { root: dir });
  const cold = load();
  await cold.scan([branch, original], { root: dir });
  assert.deepEqual(total(cache, [branch, original]), [310, 4]);
  assert.deepEqual(cold.fold(), cache.fold());
  rmSync(original);
  cache = load(cache);
  appendFileSync(branch, turn('m5', 1));
  await cache.scan([branch], { root: dir });
  assert.deepEqual(total(cache, [branch]), [311, 5]);
  rmSync(dir, { recursive: true, force: true });
});

test('a chat moved here counts only what follows the copied part, also when the index already counted all of it', async () => {
  const dir = tmp(), moved = join(dir, 'z.jsonl'), branch = join(dir, 'a.jsonl');
  const turn = (id, input = 100) => claudeTurn(id, '2026-09-10', 'claude-opus-5', usage(input, 0));
  const total = (cache, options) => [...cache.fold([branch, moved], dir, options).values()].map((b) => [b.input, b.turns]);
  const load = (from) => { const c = new FileRollupCache({ id: 'claude', parser: claudeParser }); if (from) c.loadJSON(JSON.parse(JSON.stringify(from))); return c; };
  writeFileSync(moved, turn('m1') + turn('m2'));
  const size = statSync(moved).size, options = { root: dir, copied: (path) => path === moved ? size : 0 };
  let cache = load();
  await cache.scan([moved], { root: dir });
  assert.deepEqual(total(cache), [[200, 2]]);
  await cache.scan([moved], options);
  assert.deepEqual(total(cache), []);
  // A branch made here holds the copied messages too.
  writeFileSync(branch, turn('m1') + turn('m2') + turn('b1', 5));
  appendFileSync(moved, turn('m3', 10));
  cache = load(cache);
  await cache.scan([branch, moved], options);
  assert.deepEqual(total(cache), [[15, 2]]);
  assert.deepEqual(total(cache, { elsewhere: true }), [[215, 4]]);
  const cold = load();
  await cold.scan([branch, moved], options);
  assert.deepEqual(total(cold), total(cache));
  cache = load(cache);
  assert.equal((await cache.scan([branch, moved], options)).bytesRead, 0);
  rmSync(dir, { recursive: true, force: true });
});

test('a synthetic turn carries no cost and is skipped', async () => {
  const dir = tmp();
  const f = join(dir, 's.jsonl');
  writeFileSync(f, claudeTurn('x', '2026-09-10', '<synthetic>', usage(0, 0, 0, 0)));
  const cache = new FileRollupCache({ id: 'claude', parser: claudeParser });
  await cache.scan([f]);
  assert.equal(cache.fold().size, 0);
  rmSync(dir, { recursive: true, force: true });
});

// --------------------------------------------------------------- pricing

test('a rate that moved is applied by the day the tokens were spent', () => {
  const tokens = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
  const [model] = Object.keys(CODEX_PRICING_PRE_CUT);
  const before = priceBucket('codex', model, tokens, '2026-07-01').total;
  assert.equal(before, CODEX_PRICING_PRE_CUT[model].input);
  assert.notEqual(before, CODEX_PRICING[model].input);
  assert.equal(priceBucket('codex', model, tokens, '2026-12-01').total, CODEX_PRICING[model].input);
});

// ------------------------------------------------------------ the report

/** A machine with one Claude account and one Codex account. */
function machine() {
  const dir = tmp();
  const claudeHome = join(dir, 'claude');
  const proj = join(claudeHome, 'projects', '-work-repo');
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, 's.jsonl'),
    claudeTurn('a', '2026-09-10', 'claude-opus-5', usage(1000, 100, 9000, 500), '/work/repo')
    + claudeTurn('b', '2026-09-11', 'claude-opus-5', usage(1000, 100, 9000, 0), '/work/other'));

  const codexHome = join(dir, 'codex');
  mkdirSync(join(codexHome, 'sessions'), { recursive: true });
  writeFileSync(join(codexHome, 'sessions', 'r.jsonl'),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-09-11T09:00:00Z', payload: { model: 'gpt-5.6-sol', cwd: '/srv' } }) + '\n'
    + JSON.stringify({ type: 'event_msg', timestamp: '2026-09-11T09:01:00Z', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 2000, cached_input_tokens: 1500, output_tokens: 200 } } } }) + '\n');

  return {
    dir,
    profiles: [
      { id: 'claudea', engine: 'claude', env: { CLAUDE_CONFIG_DIR: claudeHome } },
      { id: 'codex', engine: 'codex', env: { CODEX_HOME: codexHome } },
    ],
  };
}

test('the report adds up, and says where it went', async () => {
  const m = machine();
  const reader = new UsageReader();
  const r = await reader.report(m.profiles, { by: ['engine', 'model', 'project'] });

  assert.equal(r.accounts.length, 2);
  assert.equal(r.daily.length, 2, 'two days of work');
  assert.ok(r.totals.costUsd > 0);
  assert.equal(r.totals.turns, 3);
  assert.equal(r.totals.cacheRead, 9000 + 9000 + 1500);

  const folders = r.groups.filter((g) => g.project).map((g) => g.project).sort();
  assert.deepEqual(folders, ['/srv', '/work/other', '/work/repo'],
    'the folder the work happened in survives into the breakdown');

  // The totals must equal the sum of the days, or the screen contradicts itself.
  const summed = r.daily.reduce((n, d) => n + d.costUsd, 0);
  assert.ok(Math.abs(summed - r.totals.costUsd) < 1e-9);
  rmSync(m.dir, { recursive: true, force: true });
});

test('a window narrows every figure together', async () => {
  const m = machine();
  const reader = new UsageReader();
  const all = await reader.report(m.profiles, {});
  const day2 = await reader.report(m.profiles, { since: '2026-09-11' });

  assert.equal(day2.daily.length, 1);
  assert.ok(day2.totals.costUsd < all.totals.costUsd);
  assert.equal(day2.totals.turns, 2, 'only the turns inside the window');
  // The breakdown is windowed at the source, so it cannot disagree with the
  // headline above it.
  const inWindow = day2.groups.reduce((n, g) => n + g.costUsd, 0);
  assert.ok(Math.abs(inWindow - day2.totals.costUsd) < 1e-9,
    'the breakdown must describe the same span as the total');
  rmSync(m.dir, { recursive: true, force: true });
});

test('two aliases onto one account are counted once', async () => {
  const m = machine();
  const reader = new UsageReader();
  const once = await reader.report(m.profiles, {});
  const twice = await reader.report([
    ...m.profiles,
    // Same home, different alias - a real shape, since helm reads profiles
    // out of shell aliases and several can point at one login.
    { id: 'claudeb', engine: 'claude', env: { CLAUDE_CONFIG_DIR: m.profiles[0].env.CLAUDE_CONFIG_DIR } },
  ], {});
  assert.equal(twice.totals.costUsd, once.totals.costUsd, 'an alias must not double the bill');
  assert.equal(twice.totals.total, once.totals.total);
  assert.equal(twice.accounts.length, 2);
  rmSync(m.dir, { recursive: true, force: true });
});

test('the index survives a restart', async () => {
  const m = machine();
  const indexPath = join(m.dir, 'usage-index.json');
  // report starts a background save. Track those exact promises so cleanup
  // cannot delete the directory while either reader is creating a temp file.
  const saves = [];
  const trackSaves = (reader) => {
    const persist = reader.persist.bind(reader);
    reader.persist = () => { const save = persist(); saves.push(save); return save; };
    return reader;
  };
  const before = trackSaves(new UsageReader({ indexPath }));
  const first = await before.report(m.profiles, {});
  await before.persist();

  // A fresh reader is what a restarted daemon has.
  const after = trackSaves(new UsageReader({ indexPath }));
  const second = await after.report(m.profiles, {});
  assert.equal(second.totals.costUsd, first.totals.costUsd);
  assert.equal(second.scan.parsed, 0, 'a restored index must not re-parse the transcripts');
  await Promise.all(saves);
  rmSync(m.dir, { recursive: true, force: true });
});

test('a transcript the CLI deleted keeps its counts, and a restored one counts once', async () => {
  // Claude Code deletes transcripts after 30 days. Forgetting their counts
  // made "All" only ever show the last month.
  const m = machine();
  const indexPath = join(m.dir, 'usage-index.json');
  const reader = new UsageReader({ indexPath });
  const before = await reader.report(m.profiles, {});
  const file = join(m.profiles[0].env.CLAUDE_CONFIG_DIR, 'projects', '-work-repo', 's.jsonl');
  const kept = readFileSync(file);
  rmSync(file);

  const after = await reader.report(m.profiles, {});
  assert.equal(after.totals.turns, before.totals.turns, 'a deleted transcript is still usage');
  assert.equal(after.totals.costUsd, before.totals.costUsd);
  await reader.persist();
  const restarted = await new UsageReader({ indexPath }).report(m.profiles, {});
  assert.equal(restarted.totals.turns, before.totals.turns, 'the deleted counts survive a restart');

  writeFileSync(file, kept);
  const back = await reader.report(m.profiles, {});
  assert.equal(back.totals.turns, before.totals.turns, 'a restored transcript must not count twice');
  rmSync(m.dir, { recursive: true, force: true, maxRetries: 5 });
});

test('an unreadable account does not lose the others', async () => {
  const m = machine();
  const reader = new UsageReader();
  const withGhost = await reader.report([
    ...m.profiles,
    { id: 'gone', engine: 'claude', env: { CLAUDE_CONFIG_DIR: '/nonexistent/path/nowhere' } },
  ], {});
  assert.ok(withGhost.totals.costUsd > 0, 'the machines that answered still report');
  rmSync(m.dir, { recursive: true, force: true });
});

test('a database ledger counts even with no profile naming it', async () => {
  // An engine whose CLI was uninstalled still spent tokens. Its ledger lives
  // at a fixed place in the data dir, so the evidence is the file, not a
  // surviving profile - this is also how an opencode2 store with no alias
  // still ends up inside the total.
  const dir = join(process.env.XDG_DATA_HOME, 'devin-test', 'cli');
  mkdirSync(dir, { recursive: true });
  const conn = new DatabaseSync(join(dir, 'sessions.db'));
  conn.exec('CREATE TABLE message_nodes (session_id TEXT, chat_message TEXT, created_at INTEGER)');
  conn.prepare('INSERT INTO message_nodes VALUES (?, ?, ?)').run('s1', JSON.stringify({
    role: 'assistant',
    metadata: {
      request_id: 'r1', generation_model: 'swe-2',
      metrics: { input_tokens: 5000, output_tokens: 500, cache_read_tokens: 40000, cache_creation_tokens: 0 },
    },
  }), 1757000000);
  conn.close();

  try {
    const reader = new UsageReader();
    const r = await reader.report([], {});
    assert.equal(r.totals.input, 5000);
    assert.equal(r.totals.cacheRead, 40000);
    assert.equal(r.totals.turns, 1);
    assert.equal(r.accounts.length, 1);
    assert.equal(r.accounts[0].engine, 'devin');
    assert.equal(r.accounts[0].profileId, null, 'nothing launched it - nothing to name');
  } finally {
    rmSync(join(process.env.XDG_DATA_HOME, 'devin-test'), { recursive: true, force: true });
  }
});

/** One protobuf message from [field, value] pairs: numbers, text and nested messages. */
const proto = (...pairs) => Buffer.concat(pairs.map(([field, value]) => {
  const varint = (n) => { const out = []; for (; n > 127; n = Math.floor(n / 128)) out.push(n % 128 + 128); return Buffer.from([...out, n]); };
  if (typeof value === 'number') return Buffer.concat([varint(field * 8), varint(value)]);
  return Buffer.concat([varint(field * 8 + 2), varint(value.length), Buffer.from(value)]);
}));

test('Antigravity chats are counted and priced on the day of each call, once per folder, and stay after a delete', async () => {
  const home = tmp(), linked = tmp(), chats = join(home, 'antigravity-cli', 'conversations');
  mkdirSync(chats, { recursive: true });
  symlinkSync(join(home, 'antigravity-cli'), join(linked, 'antigravity-cli'));
  const db = new DatabaseSync(join(chats, 'a.db'));
  db.exec('CREATE TABLE gen_metadata (idx INTEGER, data BLOB); CREATE TABLE steps (idx INTEGER, metadata BLOB)');
  const call = (idx, step, model, ...counts) => db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
    .run(idx, proto([1, proto([4, proto([1, 1559], ...counts)], [19, model])], [2, Buffer.from([step])]));
  const step = (idx, at) => db.prepare('INSERT INTO steps VALUES (?, ?)').run(idx, proto([1, proto([1, Date.parse(at) / 1000])]));
  step(1, '2026-12-30T10:00:00Z'); step(5, '2027-01-02T10:00:00Z');
  call(0, 1, 'gemini-4-helium', [2, 1_000_000], [3, 100_000], [9, 60_000]);
  call(1, 5, 'gemini-4-helium', [2, 1000], [3, 200], [5, 1_000_000]);
  call(2, 5, 'gemini-4-helium'); // failed: no counts
  db.close();
  writeFileSync(join(chats, 'b.db'), 'not a database');
  try {
    const profiles = [home, linked].map((dir, i) => ({ id: `g${i}`, engine: 'agy', env: { GEMINI_CLI_HOME: dir } }));
    const reader = new UsageReader();
    const r = await reader.report(profiles, {});
    assert.deepEqual(r.groups.map((g) => [g.engine, g.model, g.turns, g.input, g.output, g.cacheRead, g.reasoning, g.unpriced]),
      [['agy', 'gemini-helium', 2, 1_001_000, 100_200, 1_000_000, 60_000, false]]);
    assert.deepEqual(r.daily.map((d) => [d.date, +d.costUsd.toFixed(4)]), [['2026-12-30', 2.25], ['2027-01-02', 0.078]]);
    rmSync(join(chats, 'a.db'));
    assert.equal((await reader.report(profiles, {})).totals.turns, 2);
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(linked, { recursive: true, force: true }); }
});

const OPENCODE_CHATS = `(id TEXT PRIMARY KEY, model TEXT, cost REAL DEFAULT 0, tokens_input INTEGER DEFAULT 0, tokens_output INTEGER DEFAULT 0,
  tokens_reasoning INTEGER DEFAULT 0, tokens_cache_read INTEGER DEFAULT 0, tokens_cache_write INTEGER DEFAULT 0, time_created INTEGER)`;

test('OpenCode 2 counts without the tables of OpenCode 1, and a failed read keeps the last numbers', async () => {
  const dir = join(process.env.XDG_DATA_HOME, 'opencode'), path = join(dir, 'opencode.db');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path);
  db.exec(`CREATE TABLE session_v2 ${OPENCODE_CHATS}`);
  db.prepare('INSERT INTO session_v2 VALUES (?, ?, 12.5, 3000, 400, 0, 0, 0, ?)').run('ses_1', '{"id":"glm-5.3"}', Date.parse('2026-09-10T10:00:00Z'));
  db.close();
  try {
    // The empty answer that an older Helm saved for this same file.
    const reader = new UsageReader();
    const { dbs } = reader.scanners, { sig } = await dbs.lookup('x', [path, `${path}-wal`]);
    assert.equal(dbs.loadJSON({ id: 'db', entries: { [`opencode2:${path}`]: { sig, value: {}, at: Date.now() } } }), false);
    assert.equal((await reader.report([], {})).totals.costUsd, 12.5);
    writeFileSync(path, 'not a database');
    assert.equal((await reader.report([], { rebuild: true })).totals.costUsd, 12.5);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode reasoning counts as output, in the tokens and in the cost', async () => {
  const dir = join(process.env.XDG_DATA_HOME, 'opencode'), path = join(dir, 'opencode.db');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path), at = Date.parse('2026-09-10T10:00:00Z');
  db.exec(`CREATE TABLE session ${OPENCODE_CHATS}; CREATE TABLE session_v2 ${OPENCODE_CHATS};
    CREATE TABLE message (session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE session_message (session_id TEXT, time_created INTEGER, data TEXT)`);
  const chat = (table, id, ...counts) => db.prepare(`INSERT INTO ${table} VALUES (?, '{"id":"deepseek-v4.1-flash"}', 0, ?, ?, ?, ?, 0, ?)`).run(id, ...counts, at);
  const tokens = { input: 4041, output: 100, reasoning: 303, cache: { read: 17408, write: 0 } };
  chat('session', 'a', 4041, 180, 403, 17408);
  db.prepare('INSERT INTO message VALUES (?, ?, ?)').run('a', at, JSON.stringify({ modelID: 'deepseek-v4.1-flash', cost: 0, tokens }));
  // OpenCode 2 went on with the chat: only the new reasoning is its own.
  chat('session_v2', 'a', 4041, 180, 1403, 17408);
  db.prepare('INSERT INTO session_message VALUES (?, ?, ?)').run('a', at, JSON.stringify({ model: { id: 'deepseek-v4.1-flash' }, cost: 0, tokens: { ...tokens, input: 0, output: 0, reasoning: 1000, cache: { read: 0, write: 0 } } }));
  db.close();
  try {
    const { groups } = await new UsageReader().report([], {});
    const rates = OTHER_PRICING['deepseek-v4.1-flash'];
    const seen = Object.fromEntries(groups.map((g) => [g.engine, g]));
    const { input, output, reasoning, cacheRead, total, turns, costUsd } = seen.opencode;
    assert.deepEqual({ input, output, reasoning, cacheRead, total, turns }, { input: 4041, output: 583, reasoning: 403, cacheRead: 17408, total: 22032, turns: 1 });
    assert.ok(Math.abs(costUsd - (4041 * rates.input + 583 * rates.output + 17408 * rates.cachedInput) / 1e6) < 1e-9);
    assert.deepEqual([seen.opencode2.output, seen.opencode2.reasoning, seen.opencode2.total], [1000, 1000, 1000]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('OpenCode chats without a reasoning column still count, on either side', async () => {
  const dir = join(process.env.XDG_DATA_HOME, 'opencode'), path = join(dir, 'opencode.db');
  const before = OPENCODE_CHATS.replace('tokens_reasoning INTEGER DEFAULT 0, ', '');
  const read = async (v1, v2) => {
    mkdirSync(dir, { recursive: true });
    const db = new DatabaseSync(path);
    db.exec(`CREATE TABLE session ${v1}; CREATE TABLE session_v2 ${v2}`);
    const chat = (table, schema, output, reasoning) => db.exec(`INSERT INTO ${table} (id, cost, tokens_output, time_created${schema === before ? '' : ', tokens_reasoning'})
      VALUES ('a', 1, ${output}, ${Date.parse('2026-09-10T10:00:00Z')}${schema === before ? '' : `, ${reasoning}`})`);
    chat('session', v1, 100, 10); chat('session_v2', v2, 150, 30);
    db.close();
    try {
      const reader = new UsageReader(), seen = async (options) => Object.fromEntries((await reader.report([], options)).groups.map((g) => [g.engine, [g.output, g.reasoning]]));
      const good = await seen({});
      writeFileSync(path, 'not a database');
      assert.deepEqual(await seen({ rebuild: true }), good, 'a failed read keeps the last numbers');
      return good;
    } finally { rmSync(dir, { recursive: true, force: true }); }
  };
  assert.deepEqual(await read(before, before), { opencode: [100, 0], opencode2: [50, 0] });
  assert.deepEqual(await read(before, OPENCODE_CHATS), { opencode: [100, 0], opencode2: [80, 30] });
  assert.deepEqual(await read(OPENCODE_CHATS, before), { opencode: [110, 10], opencode2: [50, 0] });
});

test('OpenCode use counts on the day of each reply, and a chat adds up to its own total', async () => {
  const dir = join(process.env.XDG_DATA_HOME, 'opencode'), path = join(dir, 'opencode.db');
  // Outside the folder that goes: a scan saves its index in the background.
  const indexPath = join(process.env.XDG_DATA_HOME, 'opencode-days-index.json');
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(path), at = (day) => Date.parse(`2026-09-${day}T10:00:00Z`);
  db.exec(`CREATE TABLE session ${OPENCODE_CHATS}; CREATE TABLE session_v2 ${OPENCODE_CHATS};
    CREATE TABLE message (session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE session_message (session_id TEXT, time_created INTEGER, data TEXT)`);
  const chat = (table, id, input, day) => db.prepare(`INSERT INTO ${table} VALUES (?, '{"id":"last-model"}', ?, ?, 0, 0, 0, 0, ?)`).run(id, input / 100, input, at(day));
  const reply = (table, id, input, day, model) => db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`).run(id, at(day), JSON.stringify({
    ...(table === 'message' ? { role: 'assistant', modelID: model } : { model: { id: model } }), cost: input / 100, tokens: { input, output: 0, cache: { read: 0, write: 0 } } }));
  const days = async (reader = new UsageReader({ indexPath }), options = {}) => {
    const { buckets } = await reader.collect([], options);
    await reader.persist();
    return Object.fromEntries([...buckets].map(([key, b]) => [key.split('\x00')[1].replace(/T10|\|$/g, ''), [b.input, Math.round(b.billedUsd * 100), b.turns]]).sort());
  };
  try {
    // 10 tokens that no reply explains, and one reply that is not JSON.
    chat('session', 'a', 110, '01'); reply('message', 'a', 100, '01', 'one');
    db.exec("INSERT INTO message VALUES ('a', 1, 'broken')");
    chat('session', 'no-replies', 7, '02');
    // OpenCode 2 took over chat b and went on with it.
    chat('session', 'b', 40, '03'); reply('message', 'b', 40, '03', 'one');
    chat('session_v2', 'b', 45, '03'); reply('session_message', 'b', 40, '03', 'one'); reply('session_message', 'b', 5, '08', 'two');
    // A fork holds the older replies, but its total holds only its own.
    chat('session_v2', 'fork', 3, '08'); reply('session_message', 'fork', 40, '03', 'one'); reply('session_message', 'fork', 3, '09', 'two');
    const first = { '2026-09-01|last-model': [10, 10, 0], '2026-09-01|one': [100, 100, 1], '2026-09-02|last-model': [7, 7, 1],
      '2026-09-03|one': [40, 40, 1], '2026-09-08|two': [5, 5, 1], '2026-09-09|two': [3, 3, 1] };
    assert.deepEqual(await days(), first);
    // Days later, after a restart: only the new use moves.
    db.exec("UPDATE session SET tokens_input = 2110, cost = 21.1 WHERE id = 'a'"); reply('message', 'a', 2000, '11', 'two');
    const reader = new UsageReader({ indexPath });
    await reader.prime();
    for (const entry of reader.scanners.dbs.entries.values()) entry.at = 0; // the last read is no longer fresh
    const next = { ...first, '2026-09-11|two': [2000, 2000, 1] };
    assert.deepEqual(await days(reader), next);
    assert.deepEqual(await days(reader, { rebuild: true }), next);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('a remembered rollup folds exactly like the live report', async () => {
  // The hub answering for a sleeping machine must produce the same numbers
  // the daemon would have - that is the whole reason the rollup crosses the
  // wire raw rather than as a finished report.
  const m = machine();
  const reader = new UsageReader();
  const rollup = await reader.buckets(m.profiles);
  const live = await reader.report(m.profiles, { since: '2026-09-11' });
  const folded = foldBuckets(JSON.parse(JSON.stringify(rollup.buckets)), {
    since: '2026-09-11', accounts: rollup.accounts, scan: rollup.scan, at: rollup.at,
  });
  // `scan` is bookkeeping for the read that produced the rollup, so it
  // legitimately differs between the two passes - the numbers must not.
  const strip = ({ at: _a, scan: _s, ...rest }) => rest;
  assert.deepEqual(strip(folded), strip(live));
  rmSync(m.dir, { recursive: true, force: true });
});

// ---------------------------------------------------------- reading them

test("today ends at the asker's midnight, not UTC's", () => {
  // 00:30 on the 18th in Pakistan (UTC+5) is 19:30 on the 17th in UTC.
  // Work done in that half hour is "today" for the phone asking.
  const bucket = (total) => ({ engine: 'claude', account: 'one', input: total, output: 0, total, turns: 1 });
  const rows = {
    ['one\x002026-10-17T18|claude-opus-5|/work']: bucket(100),
    ['one\x002026-10-17T19|claude-opus-5|/work']: bucket(200),
    // A machine not yet updated still sends whole UTC days.
    ['one\x002026-10-16|claude-opus-5|/work']: bucket(5),
  };
  const pk = foldBuckets(rows, { since: '2026-10-18', tz: 300 });
  assert.equal(pk.totals.total, 200);
  assert.deepEqual(pk.daily.map(d => d.date), ['2026-10-18']);
  const all = foldBuckets(rows, { tz: 300 });
  assert.deepEqual(all.daily.map(d => [d.date, d.total]), [['2026-10-16', 5], ['2026-10-17', 100], ['2026-10-18', 200]]);
  assert.equal(foldBuckets(rows, { since: '2026-10-18' }).totals.total, 0, 'without a zone, days stay UTC');
  assert.equal(foldBuckets(rows, { since: '2026-10-18', tz: -420 }).totals.total, 0,
    'west of UTC the same hours are still the 17th, before noon');
});

test('model drill-down filters totals, daily series and groups before folding', () => {
  const bucket = (engine, total) => ({ engine, account: 'one', input: total, output: 0, total, turns: 1 });
  const rows = {
    ['one\x002026-10-01|claude-opus-5|/work']: bucket('claude', 100),
    ['one\x002026-10-02|claude-opus-5|/work']: bucket('claude', 200),
    ['one\x002026-10-02|claude-sonnet-4|/work']: bucket('claude', 900),
  };
  const report = foldBuckets(rows, { model: 'claude-opus-5', since: '2026-10-02' });
  assert.equal(report.totals.total, 200);
  assert.deepEqual(report.daily.map(d => [d.date, d.total]), [['2026-10-02', 200]]);
  assert.deepEqual(report.groups.map(g => g.model), ['claude-opus-5']);
  assert.equal(foldBuckets(rows, { model: '' }).totals.total, 0, 'unknown model is a filter too');
});

// ------------------------------------------------------------------ pi

/** A Pi home: one session on a free model, one priced, and a failed call. */
function piMachine() {
  const dir = tmp();
  const home = join(dir, 'pi');
  const sess = join(home, 'sessions', '--work-game--');
  mkdirSync(sess, { recursive: true });
  const msg = (ts, model, u, cost) => JSON.stringify({
    id: ts.slice(14, 16), type: 'message', timestamp: ts,
    message: { role: 'assistant', model, usage: { ...u, totalTokens: u.input + u.output + u.cacheRead, cost: { total: cost } } },
  }) + '\n';
  writeFileSync(join(sess, 'a.jsonl'),
    JSON.stringify({ type: 'session', id: 's1', timestamp: '2026-11-10T19:30:02Z', cwd: '/work/game' }) + '\n'
    + msg('2026-11-10T19:30:09Z', 'zai-glm-5-3-flash', { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, 0)
    + msg('2026-11-10T19:31:00Z', 'zai-glm-5-3-flash', { input: 4000, output: 300, cacheRead: 20000, cacheWrite: 0 }, 0)
    + msg('2026-11-10T19:32:00Z', 'pi-made-up-model', { input: 1000, output: 100, cacheRead: 0, cacheWrite: 0 }, 0.25));
  return { dir, home, profiles: [{ id: 'pi', engine: 'pi', env: { PI_CODING_AGENT_DIR: home } }] };
}

test('Pi chats are counted, priced from what Pi wrote', async () => {
  const m = piMachine();
  const r = await new UsageReader().report(m.profiles, { by: ['engine', 'model', 'project'] });
  assert.equal(r.totals.turns, 2, 'a failed call with no tokens is not a turn');
  assert.equal(r.totals.cacheRead, 20000);
  assert.equal(r.totals.unpriced, false, 'a free model Pi priced at zero is priced, not unknown');
  assert.ok(Math.abs(r.totals.costUsd - 0.25) < 1e-9);
  assert.deepEqual(r.groups.map((g) => g.project), ['/work/game', '/work/game']);
  assert.ok(r.groups.every((g) => g.engine === 'pi'));
  rmSync(m.dir, { recursive: true, force: true });
});

test('Pi and OMP count only new replies on a branch and keep the original cost', async (t) => {
  const m = piMachine();
  t.after(() => rmSync(m.dir, { recursive: true, force: true }));
  const reader = new UsageReader();
  await reader.report(m.profiles, {});
  const folder = join(m.home, 'sessions', '--work-game--');
  const [header, ...messages] = readFileSync(join(folder, 'a.jsonl'), 'utf8').trim().split('\n').map(s => JSON.parse(s));
  const branch = [{ ...header, id: 's2', parentSession: 'a.jsonl' }, ...messages, { ...messages.at(-1), id: 'new' }];
  writeFileSync(join(folder, 'b.jsonl'), branch.map(m => JSON.stringify(m) + '\n').join(''));
  const r = await reader.report(m.profiles, {});
  assert.equal(r.totals.turns, 3);
  assert.equal(r.totals.costUsd, 0.50);
});

test('Pi usage survives a restart without reading the files again', async () => {
  const m = piMachine();
  const indexPath = join(m.dir, 'usage-index.json');
  const saves = [];
  const track = (reader) => {
    const persist = reader.persist.bind(reader);
    reader.persist = () => { const save = persist(); saves.push(save); return save; };
    return reader;
  };
  const before = track(new UsageReader({ indexPath }));
  const first = await before.report(m.profiles, {});
  await before.persist();
  const after = track(new UsageReader({ indexPath }));
  const second = await after.report(m.profiles, {});
  assert.equal(second.scan.parsed, 0, 'a restored index must not re-parse Pi sessions');
  assert.equal(second.totals.turns, first.totals.turns);
  assert.ok(Math.abs(second.totals.costUsd - first.totals.costUsd) < 1e-9);
  await Promise.all(saves);
  rmSync(m.dir, { recursive: true, force: true });
});

// ------------------------------------------------------- accounts on screen

const panel = await build({ stdin: { contents: `export { limitRows, accountSpend, byUse, wholeRows } from './apps/web/src/AccountLimits';`,
  resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'cjs', platform: 'node', jsx: 'automatic', external: ['react', 'react-dom'] });
const panelModule = { exports: {} };
new Function('module', 'exports', 'require', panel.outputFiles[0].text)(panelModule, panelModule.exports, createRequire(import.meta.url));
const { limitRows, accountSpend, byUse, wholeRows } = panelModule.exports;

/** The rows for these machine reports, each with what is left by window. */
const accountRows = (reports) => limitRows([{ id: 'laptop', name: 'Laptop' }, { id: 'vm', name: 'VM' }], reports, Date.now())
  .map(row => ({ ...row, left: Object.fromEntries(row.windows.map(w => [w.label, 100 - w.used])) }));
const resetsAt = Date.now() / 1000 + 3.5 * 86400;
const week = (used, at) => [{ label: '7d', used, resetsAt, at }];

test('logins sharing a home keep separate allowances and no borrowed full-week worth', () => {
  const rows = accountRows({ vm: { unsupported: 0, accounts: [] }, laptop: { unsupported: 0, accounts: [
    { account: 'claude|~/.claude-personal|TOKEN_A', engine: 'claude', label: 'personal', displayLabel: 'personal (claudea)', aliases: ['claudea'], windows: week(60, Date.now() - 60000) },
    { account: 'claude|~/.claude-personal|TOKEN_S', engine: 'claude', label: 'personal', displayLabel: 'personal (claudes)', aliases: ['claudes'], windows: week(20, Date.now() - 60000) }] } });
  const spend = accountSpend(rows, [{ key: 'claude|~/.claude-personal', engine: 'claude', profileId: 'claudea', costUsd: 9.9, unpriced: false }]);
  assert.deepEqual(rows.map(row => row.left['7d']), [40, 80], 'the account with the least left comes first');
  assert.deepEqual(spend.map(s => [s.second, s.costUsd]), [['Shared by personal (claudea), personal (claudes)', 9.9]]);
});

test('one credential read on two machines is one row that keeps both report times', () => {
  const row = at => ({ account: 'claude|~/.claude|TOKEN_A', engine: 'claude', label: 'personal', aliases: ['claudea'], windows: week(30, at) });
  const rows = accountRows({ laptop: { unsupported: 0, accounts: [row(Date.now() - 150000)] },
    vm: { unsupported: 0, accounts: [row(Date.now() - 3.2 * 3600000)] } });
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0].machines.map(m => m.env.name), ['Laptop', 'VM']);
});

test('the same account on two machines is one row showing the newest reading of each allowance', () => {
  const now = Date.now() / 1000;
  // Different home folders, report times and numbers - but the same account,
  // as both machines' fingerprints say.
  const rows = accountRows({
    vm: { unsupported: 0, accounts: [{ account: 'claude|/home/ubuntu/.claude|TOKEN_A', engine: 'claude', label: 'default', aliases: ['claude'], identity: 'f1',
      windows: [{ label: '5h', used: 70, resetsAt: now + 3600, at: Date.now() - 60000 }, { label: '7d', used: 40, resetsAt: now + 3 * 86400, at: Date.now() - 5 * 3600000 }] }] },
    laptop: { unsupported: 0, accounts: [
      { account: 'claude|~/.claude-personal|TOKEN_A', engine: 'claude', label: 'personal', aliases: ['claudea'], identity: 'f1',
        windows: [{ label: '5h', used: 20, resetsAt: now + 600, at: Date.now() - 4 * 3600000 }, { label: '7d', used: 55, resetsAt: now + 3 * 86400, at: Date.now() - 120000 }] },
      { account: 'claude|~/.claude-personal|TOKEN_S', engine: 'claude', label: 'personal', aliases: ['claudes'], identity: 'f2',
        windows: [{ label: '7d', used: 10, resetsAt: now + 86400, at: Date.now() - 60000 }] }] },
  });
  assert.equal(rows.length, 2, 'one row per account, not per machine');
  assert.deepEqual(rows[0].machines.map(m => m.env.name).sort(), ['Laptop', 'VM']);
  // 5h from the VM (newer), the week from the laptop (newer).
  assert.deepEqual(rows[0].left, { '5h': 30, '7d': 45 });
});

test('unnamed readings of one account merge across machines; two accounts never do', () => {
  const now = Date.now(), hour = 3600, start = now / 1000;
  const agy = (at, five, week, extra) => ({ account: 'agy||', engine: 'agy', label: 'default', aliases: ['agy'],
    windows: [{ label: '7d', used: week[0], resetsAt: week[1], at }, { label: '5h', used: five[0], resetsAt: five[1], at }], ...extra });
  const count = (a, b) => accountRows({ laptop: { unsupported: 0, accounts: [].concat(a) }, vm: { unsupported: 0, accounts: [].concat(b) } });
  const old = now - 9 * 60_000, five = start + 2 * hour, week = start + 80 * hour;

  const [row, ...more] = count(agy(old, [16, five], [23, week]), agy(now, [17, five + 40], [26, week - 30]));
  assert.equal(more.length, 0, 'one account, read minutes apart');
  assert.deepEqual(row.left, { '5h': 83, '7d': 74 }, 'the newest reading wins');
  assert.equal(count(agy(old, [0, old / 1000 + 5 * hour], [23, week]), agy(now, [0, start + 5 * hour], [24, week])).length, 1,
    'the week alone proves it when the short window is unused');

  const unused = at => agy(at, [0, at / 1000 + 5 * hour], [0, at / 1000 + 168 * hour]);
  assert.equal(count(unused(now), unused(now - 1000)).length, 2, 'an unused window resets at the same moment for every account');
  assert.equal(count(agy(old, [0, old / 1000 + 5 * hour], [23, week]), agy(now, [0, start + 5 * hour], [23, week + 2 * hour])).length, 2, 'the week ends at another time');
  assert.equal(count(agy(old, [16, five], [23, week]), agy(now, [60, five], [70, week])).length, 2, 'the use is too far apart');
  assert.equal(count(agy(old, [16, five], [23, week], { identity: 'a' }), agy(now, [16, five], [23, week], { identity: 'b' })).length, 2, 'the machines name two accounts');
  assert.equal(count([agy(now, [16, five], [23, week]), { ...agy(now, [16, five], [23, week]), account: 'agy|~/.gemini-2' }], []).length, 2, 'two logins on one machine');
});

test('accounts that worked this week come first, most used first, in whole rows', () => {
  const at = Date.now(), limit = (label, used, days) => ({ label, used, resetsAt: at / 1000 + days * 86400, at });
  const account = (home, windows) => ({ account: `codex|~/${home}`, engine: 'codex', label: home, aliases: [home], windows });
  const rows = limitRows([{ id: 'laptop', name: 'Laptop' }], { laptop: { unsupported: 0, accounts: [
    account('rare', [limit('30d', 100, 15)]), account('idle', [limit('7d', 0, 7)]),
    account('little', [limit('7d', 95, 2)]), account('main', [limit('7d', 12, 3)])] } }, at);
  const spend = (home, costUsd) => ({ key: `codex|~/${home}`, engine: 'codex', profileId: home, costUsd, unpriced: false });
  const ordered = byUse(rows, { laptop: [spend('little', 2), spend('main', 300)] }, at);
  assert.deepEqual(ordered.rows.map(r => r.account.label), ['main', 'little', 'rare', 'idle']);
  assert.equal(ordered.worked, 2);
  assert.deepEqual([1, 2, 4, 5, 7, 17].map(n => wholeRows(n, 3)), [[1, 1], [2, 2], [4, 2], [4, 2], [6, 3], [6, 3]]);
});
