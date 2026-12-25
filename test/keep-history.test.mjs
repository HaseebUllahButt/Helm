import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('keep Claude preferences and longer history, and leave invalid settings untouched', t => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-history-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'settings.json');
  const run = (...args) => spawnSync(process.execPath, ['scripts/keep-history.mjs', ...args, dir]).status;
  assert.equal(run('--apply'), 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { cleanupPeriodDays: 184 });
  const initial = '{"model":"opus","cleanupPeriodDays":20}';
  writeFileSync(file, initial);
  assert.equal(run(), 0);
  assert.equal(readFileSync(file, 'utf8'), initial);
  assert.equal(run('--apply'), 0);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { model: 'opus', cleanupPeriodDays: 184 });
  for (const text of ['{"cleanupPeriodDays":365}', '{"model":']) {
    writeFileSync(file, text);
    assert.equal(run('--apply'), text.endsWith('}') ? 0 : 1);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
});
