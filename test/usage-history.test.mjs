import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, appendFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { History, facts } from '../packages/usage/src/history.js';

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('restart after a torn gzip append keeps earlier rows and replays the batch once', async t => {
  const dir = scratch(t);
  const history = await new History(dir, 'a').open();
  const row = { kind: 'limit', time: Date.UTC(2020, 1), id: 'a', value: 30 };
  history.append([row]);
  const name = '2020-02.jsonl.gz', path = join(dir, name);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const next = { ...row, id: 'b', value: 40, time: row.time + 1 };
  history.finish = () => appendFileSync(path, 'torn');
  history.append([next]);
  const again = await new History(dir, 'a').open();
  again.append([row, next, { ...next, id: 'c', time: next.time + 1 }]);
  assert.deepEqual((await Array.fromAsync(facts(dir))).map(r => r.id), ['a', 'b']);
});
