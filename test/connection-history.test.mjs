import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConnectionHistory } from '../packages/connect/src/connection-history.js';
import { connectionSupport } from '../packages/protocol/connection-report.js';

test('support reports copy only safe generated fields', () => {
  const route = { machines: [{ env: 'private-id', name: 'private-name', url: 'https://secret', error: 'password', lastSeen: null }],
    history: [{ env: 'private-id', state: 'connected', at: 12, error: 'secret' },
      { env: 'private-id', state: 'secret', at: 13 }, { env: 'removed', state: 'connected', at: 14 },
      { env: 'private-id', state: 'connected', at: 1e99 }], chat: 'secret' };
  const report = connectionSupport(route);
  assert.equal(report.history.length, 1);
  assert.equal(report.checks[0].state, 'ok');
  assert.doesNotMatch(JSON.stringify(report), /private|secret|password|https|removed/);
});

test('the saved history keeps each last answer and stays untouched while no machine answers', context => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-connection-history-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'history.json');
  let now = 1_000_000;
  const open = () => new ConnectionHistory(file, { now: () => now });
  const lastSeen = () => JSON.parse(readFileSync(file, 'utf8')).states.a.lastSeen;
  const up = [{ env: 'a', attached: true }], down = [{ env: 'a', url: null }];
  const history = open();
  history.observe(up);
  now += 60_000; history.observe(up);
  assert.equal(lastSeen(), now);
  const answered = now;
  now += 15_000; history.observe(down);
  const saved = statSync(file, { bigint: true }).ino;
  for (let i = 0; i < 5; i++) { now += 60_000; history.observe(down); }
  const restarted = open(); restarted.observe(down);
  assert.equal(statSync(file, { bigint: true }).ino, saved);
  assert.equal(restarted.observe(down).machines[0].lastSeen, answered);
  now += 1000; restarted.observe(up);
  assert.equal(lastSeen(), now);
});
