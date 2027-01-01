import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['apps/web/src/listStore.ts'],
  bundle: true, write: false, format: 'cjs', external: ['./idb'],
});

function fixture() {
  const saved = new Map(), timers = new Map();
  let now = 0, next = 0;
  const txn = (_store, _mode, run) => Promise.resolve(run({
    get: key => saved.get(key),
    put: (value, key) => saved.set(key, value),
    delete: ({ lower, upper }) => {
      for (const key of saved.keys()) if (key >= lower && key <= upper) saved.delete(key);
    },
  }));
  const module = { exports: {} };
  vm.runInNewContext(bundle.outputFiles[0].text, {
    module, exports: module.exports,
    require: name => {
      assert.equal(name, './idb');
      return { txn };
    },
    setTimeout: (run, ms) => { const id = ++next; timers.set(id, { at: now + ms, run }); return id; },
    clearTimeout: id => timers.delete(id),
    IDBKeyRange: { bound: (lower, upper) => ({ lower, upper }) },
  });
  return {
    ...module.exports, saved,
    advance(ms) {
      const until = now + ms;
      for (;;) {
        const entry = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
        if (!entry || entry[1].at > until) break;
        const [id, { at, run }] = entry;
        now = at; timers.delete(id); run();
      }
      now = until;
    },
  };
}
const list = digest => ({ digest, sessions: [] });
const digest = (f, key) => f.saved.get('chat-list:' + key)?.digest;

test('frequent first-time list updates persist the latest lists within two seconds', () => {
  const f = fixture();
  f.saveList('one', list('first'));
  f.advance(1000);
  f.saveList('one', list('updated'));
  f.advance(500);
  f.saveList('two', list('second machine'));
  f.advance(499);
  assert.equal(f.saved.size, 0);
  f.advance(1);
  assert.equal(digest(f, 'one'), 'updated');
  assert.equal(digest(f, 'two'), 'second machine');
});

test('a new list advances a pending periodic write without extending its first deadline', () => {
  const f = fixture();
  f.saveList('one', list('initial'));
  f.advance(2000);
  f.saveList('one', list('periodic'));
  f.advance(10000);
  assert.equal(digest(f, 'one'), 'initial');
  f.saveList('two', list('first'));
  f.advance(1000);
  f.saveList('two', list('updated'));
  f.advance(1000);
  assert.equal(digest(f, 'one'), 'periodic');
  assert.equal(digest(f, 'two'), 'updated');
  f.saveList('one', list('final'));
  f.advance(59999);
  assert.equal(digest(f, 'one'), 'periodic');
  f.advance(1);
  assert.equal(digest(f, 'one'), 'final');
});

test('forgetting lists cancels a pending first write and permits a new one promptly', async () => {
  const f = fixture();
  f.saveList('one', list('old'));
  f.advance(1000);
  await f.forgetLists();
  f.advance(1000);
  assert.equal(f.saved.size, 0);
  f.saveList('two', list('new'));
  f.advance(1000);
  f.saveList('two', list('newer'));
  f.advance(1000);
  assert.equal(digest(f, 'two'), 'newer');
  assert.equal(digest(f, 'one'), undefined);
});
