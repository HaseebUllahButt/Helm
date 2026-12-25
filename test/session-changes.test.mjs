import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchSessionChanges } from '../packages/connect/src/session-changes.js';

test('the safety check finds folders added to old folders when no file event arrives', async context => {
  const root = mkdtempSync(join(tmpdir(), 'helm-session-changes-'));
  const old = join(root, 'projects', 'old');
  mkdirSync(join(old, 'first'), { recursive: true });
  // Old enough that the list of folders inside is kept between checks.
  const past = new Date(Date.now() - 60_000);
  for (const dir of [join(old, 'first'), old, join(root, 'projects')]) utimesSync(dir, past, past);

  const open = new Set();
  let checks = 0, checked = () => {};
  const stop = watchSessionChanges(() => { checks++; checked(); }, {
    roots: () => [{ path: join(root, 'projects'), group: 'claude', recursive: true }],
    fallbackMs: 5,
    // A watch that never reports anything.
    watchDir: dir => { open.add(dir); return { on() {}, close: () => open.delete(dir) }; },
  });
  const alive = setInterval(() => {}, 1000);
  context.after(async () => { clearInterval(alive); await stop(); rmSync(root, { recursive: true, force: true }); });
  // The check in progress can have looked already; the second one has not.
  const twoChecks = () => new Promise(resolve => {
    const end = checks + 2;
    checked = () => { if (checks >= end) resolve(); };
  });

  await twoChecks();
  assert.ok(open.has(join(old, 'first')));
  mkdirSync(join(old, 'second', 'inner'), { recursive: true });
  await twoChecks();
  assert.ok(open.has(join(old, 'second', 'inner')));
  renameSync(join(old, 'second'), join(old, 'third'));
  await twoChecks();
  assert.ok(open.has(join(old, 'third', 'inner')));
  assert.ok(!open.has(join(old, 'second', 'inner')));
});
