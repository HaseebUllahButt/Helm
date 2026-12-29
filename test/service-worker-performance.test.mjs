import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createHash } from 'node:crypto';
import { patchOps } from '../apps/relay/src/asset-patch.js';

const workerSource = readFileSync(new URL('../apps/web/public/sw.js', import.meta.url), 'utf8');

function response(body, { ok = true, type = 'basic', headers = {} } = {}) {
  return { body, ok, type, status: ok ? 200 : 500, headers: new Headers(headers),
    clone() { return response(body, { ok, type, headers }); }, text: async () => String(body), json: async () => JSON.parse(body) };
}

function setup({ fetch, shell } = {}) {
  const listeners = new Map();
  const entries = new Map(shell ? [['/index.html', shell]] : []);
  const timers = new Map();
  const lifetime = [];
  let timerId = 0;
  const cache = {
    add: async () => {},
    put: async (key, value) => { entries.set(typeof key === 'string' ? key : new URL(key.url).pathname, value.clone()); },
    match: async (key) => entries.get(typeof key === 'string' ? key : new URL(key.url).pathname),
    keys: async () => [...entries.keys()].filter(key => key.startsWith('/assets/')).map(key => ({ url: `https://helm.test${key}` })),
    delete: async (key) => entries.delete(new URL(key.url).pathname),
  };
  const caches = {
    open: async () => cache,
    match: async (key) => cache.match(key),
    keys: async () => ['helm-shell-v9', 'helm-assets'],
    delete: async () => true,
  };
  const self = {
    location: { origin: 'https://helm.test' },
    addEventListener: (name, handler) => listeners.set(name, handler),
    skipWaiting: async () => {},
    clients: { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    registration: { getNotifications: async () => [], showNotification: async () => {} },
  };
  class TestResponse {
    constructor(body, init) { return response(body, init); }
    static error() { return response('network error', { ok: false, type: 'error' }); }
  }
  const context = {
    self, caches, fetch, URL, Map, Set, Promise, AbortController, TextEncoder, Uint8Array, crypto,
    Response: TestResponse,
    setTimeout(callback, delay) {
      const id = ++timerId;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) { timers.delete(id); },
  };
  vm.runInNewContext(workerSource, context, { filename: 'sw.js' });
  return {
    entries, lifetime, timers,
    dispatchNavigation(search = '') {
      let result;
      const event = {
        request: { method: 'GET', url: `https://helm.test/agent/abc${search}`, mode: 'navigate' },
        respondWith(promise) { result = Promise.resolve(promise); },
        waitUntil(promise) { lifetime.push(Promise.resolve(promise)); },
      };
      listeners.get('fetch')(event);
      return result;
    },
    fireDeadline(ms = 100) {
      const [id, timer] = [...timers.entries()].find(([, t]) => t.delay === ms) ?? [];
      assert.ok(timer, 'navigation deadline was scheduled');
      timers.delete(id);
      timer.callback();
    },
  };
}

test('a stalled navigation serves the cached shell and late network response refreshes it', async () => {
  let resolveFetch;
  const network = new Promise((resolve) => { resolveFetch = resolve; });
  const worker = setup({ fetch: () => network, shell: response('old shell') });
  const page = worker.dispatchNavigation();

  worker.fireDeadline();
  assert.equal((await page).body, 'old shell');

  resolveFetch(response('new shell'));
  await Promise.all(worker.lifetime);
  assert.equal(worker.entries.get('/index.html').body, 'new shell');
});

test('an explicit app refresh waits for fresh HTML rather than reopening the stale cached build', async () => {
  let resolveFetch, options;
  const worker = setup({ shell: response('old build'), fetch: (_request, init) => {
    options = init;
    return new Promise(resolve => { resolveFetch = resolve; });
  } });
  let settled = false;
  const navigation = worker.dispatchNavigation('?helm-refresh=1').then(value => { settled = true; return value; });
  await Promise.resolve(); await Promise.resolve();
  assert.equal(settled, false);
  assert.equal(options.cache, 'no-store');
  resolveFetch(response('new build'));
  assert.equal((await navigation).body, 'new build');
  await Promise.all(worker.lifetime);
  assert.equal(worker.entries.get('/index.html').body, 'new build');
});

test('a fresh-shell request has a deadline and preserves the saved shell when unreachable', async () => {
  const worker = setup({ shell: response('saved build'), fetch: (_request, { signal }) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('offline')))) });
  const navigation = worker.dispatchNavigation('?helm-refresh=1');
  const [id, timeout] = [...worker.timers].find(([, timer]) => timer.delay === 30000);
  worker.timers.delete(id); timeout.callback();
  assert.equal((await navigation).body, 'saved build');
  await Promise.all(worker.lifetime);
  assert.equal(worker.entries.get('/index.html').body, 'saved build');
});

test('a temporary gateway error still opens the saved app', async () => {
  const worker = setup({ fetch: async () => response('gateway error', {ok:false}), shell: response('saved app') });
  assert.equal((await worker.dispatchNavigation()).body, 'saved app');
  await Promise.all(worker.lifetime);
  assert.equal(worker.entries.get('/index.html').body, 'saved app');
});

test('a cold cache keeps waiting past the deadline for the network shell', async () => {
  let resolveFetch;
  const network = new Promise((resolve) => { resolveFetch = resolve; });
  const worker = setup({ fetch: () => network });
  const page = worker.dispatchNavigation();
  let settled = false;
  page.finally(() => { settled = true; });

  worker.fireDeadline();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false, 'no cached shell means no early offline error');

  resolveFetch(response('first shell'));
  assert.equal((await page).body, 'first shell');
  await Promise.all(worker.lifetime);
});

test('a rejected fetch uses a good cached shell and never returns a cached error', async () => {
  const worker = setup({ fetch: () => Promise.reject(new Error('offline')), shell: response('last good shell') });
  assert.equal((await worker.dispatchNavigation()).body, 'last good shell');
  await Promise.all(worker.lifetime);

  let resolveFetch;
  const pending = new Promise((resolve) => { resolveFetch = resolve; });
  const badShell = setup({ fetch: () => pending, shell: response('cached error', { ok: false, type: 'error' }) });
  const page = badShell.dispatchNavigation();
  badShell.fireDeadline();
  await Promise.resolve();
  await Promise.resolve();
  resolveFetch(response('network shell'));
  assert.equal((await page).body, 'network shell');
});

const page = (name) => `<script type="module" src="/assets/index-${name}.js"></script>`;
const tick = () => new Promise(resolve => setImmediate(resolve));

test('a new page is saved only when its files are here, and only the changes are downloaded', async () => {
  const before = 'const shared = 1;'.repeat(200), after = before.slice(0, 900) + 'const added = 2;' + before.slice(900);
  const patch = JSON.stringify({ sum: createHash('sha256').update(after).digest('hex'), ops: patchOps(before, after) });
  assert.ok(patch.length < 200);
  const asked = [];
  let give;
  const worker = setup({ shell: response(page('aaaaaaaa')), fetch: (request) => {
    const path = typeof request === 'string' ? request : '/';
    asked.push(path);
    if (path === '/') return Promise.resolve(response(page('bbbbbbbb')));
    return new Promise(resolve => { give = () => resolve(response(patch, { headers: { 'x-helm-patch': '1' } })); });
  } });
  worker.entries.set('/assets/index-aaaaaaaa.js', response(before));
  const opened = worker.dispatchNavigation();
  for (let i = 0; i < 20 && !give; i++) await tick();
  worker.fireDeadline(1000);
  assert.equal((await opened).body, page('aaaaaaaa'), 'the saved app opens while the new one travels');
  assert.equal(worker.entries.get('/index.html').body, page('aaaaaaaa'));
  give();
  await Promise.all(worker.lifetime);
  assert.deepEqual(asked, ['/', '/assets/index-bbbbbbbb.js?from=index-aaaaaaaa.js']);
  assert.equal(worker.entries.get('/assets/index-bbbbbbbb.js').body, after);
  assert.equal(worker.entries.get('/index.html').body, page('bbbbbbbb'));
});

test('a patch that does not fit is dropped for the whole file, and a lost file keeps the old page', async () => {
  const worker = setup({ shell: response(page('aaaaaaaa')), fetch: async (request) => typeof request !== 'string' ? response(page('bbbbbbbb'))
    : request.includes('?from=') ? response(JSON.stringify({ sum: 'wrong', ops: ['x'] }), { headers: { 'x-helm-patch': '1' } }) : response('whole file') });
  worker.entries.set('/assets/index-aaaaaaaa.js', response('old file'));
  await worker.dispatchNavigation();
  await Promise.all(worker.lifetime);
  assert.equal(worker.entries.get('/assets/index-bbbbbbbb.js').body, 'whole file');

  const lost = setup({ shell: response(page('aaaaaaaa')), fetch: async (request) => {
    if (typeof request === 'string') throw new Error('the link dropped');
    return response(page('bbbbbbbb'));
  } });
  assert.equal((await lost.dispatchNavigation()).body, page('aaaaaaaa'));
  await Promise.all(lost.lifetime);
  assert.equal(lost.entries.get('/index.html').body, page('aaaaaaaa'));
});
