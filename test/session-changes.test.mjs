import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { watchSessionChanges } from '../packages/connect/src/session-changes.js';

/** A watched folder on a disk whose folder times and events the test controls. */
async function start(context, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'helm-session-changes-'));
  const projects = join(root, 'projects'), old = join(projects, 'old');
  mkdirSync(join(old, 'first'), { recursive: true });
  const times = { mtimeMs: 1000, ctimeMs: 1000 }, ids = new Map();
  const open = new Map();
  let checks = 0, opened = 0, checked = () => {};
  const stop = watchSessionChanges(() => { checks++; checked(); }, {
    roots: () => [{ path: projects, group: 'claude', recursive: true }], fallbackMs: 5,
    stat: path => {
      const { dev, ino } = statSync(path);
      return { dev, ino: ids.get(path) ?? ino, isDirectory: () => true, ...times };
    },
    watchDir: (dir, _, notify) => {
      const id = ++opened;
      open.set(dir, { id, notify });
      return { on() {}, close: () => { if (open.get(dir)?.id === id) open.delete(dir); } };
    },
    ...options,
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
  return { old, times, ids, open, twoChecks };
}

test('a folder event finds new and renamed folders while the folder times stand still', async context => {
  const { old, open, twoChecks } = await start(context);
  mkdirSync(join(old, 'second', 'inner'), { recursive: true });
  await twoChecks();
  // Nothing told Helm: the saved list is in use.
  assert.ok(!open.has(join(old, 'second')));
  open.get(old).notify('rename', 'second');
  await twoChecks();
  assert.ok(open.has(join(old, 'second', 'inner')));
  renameSync(join(old, 'second'), join(old, 'third'));
  open.get(old).notify('rename', null);
  await twoChecks();
  assert.ok(open.has(join(old, 'third', 'inner')));
  assert.ok(!open.has(join(old, 'second')) && !open.has(join(old, 'second', 'inner')));
});

test('without events, a new folder is found by the change time, or by the age of the list', async context => {
  const byTime = await start(context);
  mkdirSync(join(byTime.old, 'copied'));
  // A copy tool set the folder's own time back.
  byTime.times.ctimeMs = 2000;
  await byTime.twoChecks();
  assert.ok(byTime.open.has(join(byTime.old, 'copied')));

  const byAge = await start(context, { relistMs: 1 });
  mkdirSync(join(byAge.old, 'second'));
  await byAge.twoChecks();
  await byAge.twoChecks();
  assert.ok(byAge.open.has(join(byAge.old, 'second')));
});

test('a replaced folder with the same id and times is watched and read again', async context => {
  const { old, ids, open, twoChecks } = await start(context);
  const first = join(old, 'first'), watch = open.get(first);
  ids.set(first, statSync(first).ino);
  rmSync(first, { recursive: true });
  mkdirSync(join(first, 'inner'), { recursive: true });
  watch.notify('rename', 'first');
  await twoChecks();
  assert.ok(open.get(first) && open.get(first) !== watch);
  assert.ok(open.has(join(first, 'inner')));
});
