import { copyLogs } from '../packages/usage/src/log-copies.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { utimesSync, existsSync, readdirSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { History, facts, identity } from '../packages/usage/src/history.js';
import { readWork } from '../packages/usage/src/work.js';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restart after a torn gzip append keeps earlier rows and replays the batch once', async t => {
  const dir = scratch(t);
  const history = await new History(dir, 'a').open();
  const row = { kind: 'limit', time: Date.UTC(2020, 1), id: 'a', value: 30 };
  await history.append([row]);
  const name = '2020-02.jsonl.gz', path = join(dir, name);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const next = { ...row, id: 'b', value: 40, time: row.time + 1 };
  history.finish = () => appendFileSync(path, 'torn');
  await history.append([next]);
  history.db.close();
  const again = await new History(dir, 'a').open();
  await again.append([row, next, { ...next, id: 'c', time: next.time + 1 }]);
  again.db.close();
  assert.deepEqual((await Array.fromAsync(facts(dir))).map(r => r.id), ['a', 'b']);
});

import { zstdCompressSync, gunzipSync, gzipSync } from 'node:zlib';
import { Scanners } from '../packages/usage/src/scanners.js';
import { scanHistory } from '../packages/usage/src/history-scan.js';
import { limitWindows } from '../packages/protocol/limits.js';

test('archiving a rollout, partial lines and restart preserve each call and tool once', async t => {
  const dir = scratch(t);
  for (const name of ['sessions', 'archived_sessions', 'events', 'projects']) mkdirSync(join(dir, name));
  const path = join(dir, 'sessions', 'chat.jsonl');
  const log = join(dir, 'events', 'c.jsonl');
  const opts = { dir, profiles: ['codex', 'claude'].map(engine => ({ engine, account: engine, id: engine, home: dir })),
    windows: limitWindows, resets: () => null };
  const root = join(dir, 'history');
  const scan = async () => {
    const history = await new History(root, 'a').open();
    try { await scanHistory(history, opts); } finally { history.db.close(); }
  };
  const time = Date.UTC(2025, 2), timestamp = new Date(time).toISOString();
  const line = data => JSON.stringify(data) + '\n';
  const call = line({ timestamp, type: 'turn_context', payload: { turn_id: 't', cwd: dir } }) +
    line({ timestamp, payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 8, cached_input_tokens: 5, output_tokens: 1 } } } });
  const sessions = [{ id: 'c', engineSessionId: 'chat', profileId: 'codex', engine: 'codex' }];
  writeFileSync(join(dir, 'sessions.json'), JSON.stringify({ sessions }));
  writeFileSync(path, call.slice(0, -3));
  writeFileSync(log, line({ type: 'turn.start', turnId: 't', at: time, text: 'PRIVATE' }) +
    line({ type: 'item.start', id: 'i', kind: 'tool', name: 'Read', at: time + 1, input: 'PRIVATE' }));
  const claude = output_tokens => line({ timestamp, type: 'assistant', message: { model: 'claude-sonnet-4', id: 'a',
    usage: { output_tokens, input_tokens: 7 } } });
  writeFileSync(join(dir, 'projects', 'a.jsonl'), claude(1) + claude(9));
  await scan();
  appendFileSync(join(dir, 'projects', 'a.jsonl'), claude(13));
  appendFileSync(path, call.slice(-3));
  appendFileSync(log, line({ type: 'item.done', id: 'i', at: time + 6, status: 'ok', output: 'PRIVATE' }) +
    line({ type: 'turn.done', turnId: 't', at: time + 9, status: 'ok' }));
  await scan();
  const scanners = new Scanners();
  const count = async () => [...(await scanners.scanCodex(dir)).buckets.values()].reduce((n, b) => n + b.total, 0);
  assert.equal(await count(), 9);
  writeFileSync(join(dir, 'archived_sessions', 'chat.jsonl.zst'), zstdCompressSync(call +
    call.replace('"t"', '"new"')));
  assert.equal(await count(), 18);
  rmSync(path);
  assert.equal(await count(), 18);
  await scan();
  await scan();
  const rows = await Array.fromAsync(facts(root));
  assert.equal(rows.length, 6);
  assert.equal(rows.find(r => r.kind === 'growth').output, 4);
  assert.equal(rows.find(r => r.kind === 'turn').toolMs, 5);
  assert.equal(rows.find(r => r.kind === 'tool').durationMs, 5);
  assert.equal(rows.find(r => r.engine === 'claude').output, 9);
  const first = rows.find(r => r.kind === 'call' && r.engine === 'codex');
  assert.deepEqual([first.chat, first.model, first.input, first.cacheRead, first.usd], ['c', 'unknown', 3, 5, null]);
  assert.ok(!JSON.stringify(rows).includes('PRIVATE'));
});

test('low space pauses copies, then only quiet logs near cleanup get a private copy', async t => {
  const dir = scratch(t);
  const home = join(dir, 'home'), src = join(home, 'projects', 'x');
  mkdirSync(src, { recursive: true });
  writeFileSync(join(home, 'settings.json'), '{"cleanupPeriodDays":20}');
  const path = join(src, 'chat.jsonl');
  writeFileSync(path, 'private chat\n');
  writeFileSync(join(src, 'active.jsonl'), 'new');
  const time = Date.now() - 7 * 86400000;
  utimesSync(path, new Date(), new Date(time));
  const notices = [];
  const run = bavail => copyLogs(dir, [{ engine: 'claude', home }], msg => notices.push(msg), () => ({ bavail, blocks: 100 }));
  await run(9);
  await run(9);
  assert.equal(existsSync(join(dir, 'logs')), false);
  await run(10);
  assert.deepEqual(notices, ['low', 'clear']);
  const target = join(dir, 'logs', 'claude', identity(home), 'projects', 'x');
  assert.deepEqual(readdirSync(target), ['chat.jsonl.gz']);
  const copy = join(target, 'chat.jsonl.gz');
  assert.equal(statSync(copy).mode & 0o777, 0o600);
  assert.equal(gunzipSync(readFileSync(copy)).toString(), 'private chat\n');
  assert.ok(Math.abs(statSync(path).mtimeMs - time) < 1);
});

test('a copy with a later date and a Claude update still belong to the original month after restart', async t => {
  const dir = scratch(t);
  const call = { kind: 'call', id: 'one', engine: 'claude', model: 'unknown', time: Date.UTC(2024, 0), output: 3 };
  const first = await new History(dir, 'a').open();
  await first.append([call]);
  first.endScan();
  first.db.close();
  const second = await new History(dir, 'a').open();
  const copy = { ...call, time: Date.UTC(2024, 1) };
  await second.append([copy, { ...copy, output: 5 }]);
  second.endScan();
  second.db.close();
  const rows = await Array.fromAsync(facts(dir));
  assert.deepEqual(rows.map(r => [r.time, r.kind, r.output]), [[call.time, 'call', 3], [call.time, 'growth', 2]]);
});

test('work counts read only new lines, wait for a whole line, and cut days at the asker\'s midnight', async t => {
  const dir = scratch(t), state = join(dir, 'work-state'), path = join(dir, '2026-11.jsonl');
  const line = (time, more) => JSON.stringify({ time: Date.parse(time), ...more }) + '\n';
  const tool = (time, name, ok = true) => line(time, { kind: 'tool', tool: name, ok });
  const options = { since: '2026-11-02', until: '2026-11-03', tz: 300 };
  writeFileSync(path, tool('2026-11-01T18:00Z', 'Read') + tool('2026-11-01T19:30Z', 'Bash') + line('2026-11-02T10:00Z', { kind: 'turn', firstMs: 5000 })
    + line('2026-11-02T10:00Z', { kind: 'turn', firstMs: null }));
  const torn = tool('2026-11-02T20:00Z', 'Bash', false);
  appendFileSync(path, torn.slice(0, 30));
  const read = await readWork(dir, state, options);
  assert.deepEqual(read.days.map(d => [d.date, d.tools, d.failed, Object.values(d.first)]), [['2026-11-02', 1, 0, [1]]]);
  appendFileSync(path, torn.slice(30));
  const next = await readWork(dir, state, options);
  assert.deepEqual(next.days.map(d => [d.date, d.tools, d.failed]), [['2026-11-02', 1, 0], ['2026-11-03', 1, 1]]);
  assert.deepEqual(next.tools, [{ tool: 'Bash', calls: 2 }]);
  // The month closes: the same lines, compressed under a new name, count once.
  writeFileSync(path + '.gz', gzipSync(readFileSync(path)));
  rmSync(path);
  assert.deepEqual(await readWork(dir, state, options), next);
});
