/**
 * helm service worker.
 *
 * The shell is cached so the app opens instantly and survives a dead network;
 * everything that talks to a machine is left alone. Caching an API response
 * here would mean showing you a session state that is no longer true, which is
 * worse than showing you nothing.
 */
// The build updates this cache when the official icons change.
const CACHE = 'helm-shell-__LOGO_VERSION__';
const NAVIGATION_TIMEOUT_MS = 100;
/** How long an open waits for the files of a new build before the saved one opens instead. */
const PREPARE_MS = 1000;
/**
 * Hashed bundles live apart from the shell: their names change every deploy,
 * so they only ever accumulate. Capped by count, oldest out, since a worker
 * cannot know which chunks a future index.html will still ask for.
 */
const ASSETS = 'helm-assets';
const MAX_ASSETS = 60;
const SHELL = [
  '/', '/index.html', '/manifest.webmanifest',
  '/icon.svg?v=logo', '/favicon.svg?v=logo', '/icon-180.png?v=logo', '/icon-192.png?v=logo', '/favicon-32.png?v=logo',
  '/fonts/helm-wordmark.woff2', '/fonts/geist-latin-var.woff2',
];

/**
 * The saved page and the files it names change together. A new page was saved
 * at once: on a weak link the next open then showed "Opening Helm…" for the
 * 20 seconds that its files took, after every update.
 */
const FILE = /^\/assets\/(.+)-[\w-]{8}\.(js|css)$/;
/** What the page needs to start, and `more`: what it loads right after (index.html, helm-files). */
function filesOf(html) {
  const tag = /<meta name="helm-files" content="([^"]*)"/.exec(html)?.[1] ?? '';
  return {
    needed: [...new Set([...html.matchAll(/(?:src|href)="(\/assets\/[^"]+\.(?:js|css))"/g)].map((m) => m[1]))],
    more: tag.split(' ').filter(Boolean).map((name) => `/assets/${name}`),
  };
}
async function savedFiles() {
  const saved = await caches.match('/index.html');
  const { needed, more } = filesOf(saved ? await saved.text() : '');
  return [...needed, ...more];
}

/** The file that this device holds from an older build, to download only what changed. */
async function olderFile(cache, path) {
  const [, stem, ext] = FILE.exec(path) ?? [];
  if (!stem) return null;
  const same = (other) => { const m = FILE.exec(other); return m?.[1] === stem && m[2] === ext; };
  const held = (await cache.keys()).map((key) => new URL(key.url).pathname).filter(same);
  return (await savedFiles()).find((name) => same(name) && held.includes(name)) ?? held.at(-1) ?? null;
}

/** The new text from the older one and its patch (apps/relay/src/asset-patch.js), or null if they do not fit. */
async function patched(before, { sum, ops }) {
  let after = '', at = 0;
  for (const op of ops) {
    if (typeof op === 'string') { after += op; continue; }
    at += op[0]; after += before.slice(at, at + op[1]); at += op[1];
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(after)));
  return Array.from(hash, (byte) => byte.toString(16).padStart(2, '0')).join('') === sum ? after : null;
}

async function download(cache, path) {
  const older = await olderFile(cache, path);
  if (older) {
    const res = await fetch(`${path}?from=${older.slice('/assets/'.length)}`);
    // A hub that knows no patches, or no longer has the older file, sends the whole file.
    if (res.ok && !res.headers.has('x-helm-patch')) return res;
    if (res.ok) {
      const text = await patched(await (await cache.match(older)).text(), await res.json()).catch(() => null);
      if (text !== null) return new Response(text, { headers: { 'content-type': path.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' } });
    }
  }
  return fetch(path);
}

/** Drop the oldest files, but none that the saved page starts with: React stays the same for weeks. */
async function trim(cache, added) {
  const keys = await cache.keys(), keep = [added, ...await savedFiles()];
  const spare = keys.filter((key) => !keep.includes(new URL(key.url).pathname));
  for (const key of spare.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await cache.delete(key);
}

const downloads = new Map();
/** One download per file, also when the page and `prepare` ask at the same time. */
function getFile(path) {
  if (!downloads.has(path)) {
    const cache = caches.open(ASSETS);
    const response = cache.then(async (c) => await c.match(path) ?? await download(c, path));
    const saved = response.then(async (res) => {
      if (!res.ok || res.type === 'error' || res.type === 'opaque') return;
      const c = await cache;
      await c.put(path, res.clone());
      await trim(c, path);
    });
    const forget = () => downloads.delete(path);
    saved.then(forget, forget);
    downloads.set(path, { response, saved });
  }
  return downloads.get(path);
}

/** Bring every file of a new page here, then make it the saved page. False when a file did not arrive. */
async function prepare(html, response) {
  const { needed, more } = filesOf(html), c = await caches.open(ASSETS);
  const bring = async (path) => {
    if (await c.match(path)) return true;
    const { response: res, saved } = getFile(path);
    const { ok } = await res;
    await saved.catch(() => {}); // A full disk must not keep the old build for ever.
    return ok;
  };
  // Only what this device used before: a new phone gets the rest when it needs it.
  const later = Promise.allSettled(more.map(async (path) => { if (await olderFile(c, path)) await bring(path); }));
  const got = await Promise.all(needed.map(bring)).catch(() => [false]);
  await later;
  if (!got.every(Boolean)) return false;
  await caches.open(CACHE).then((cache) => cache.put('/index.html', response)).catch(() => {});
  return true;
}

/**
 * `addAll` is all-or-nothing: one icon that 404s and the whole install
 * rejects, the new worker never activates, and the device keeps running the
 * old one - old shell, old icon - with nothing anywhere saying why. The page
 * needs `/index.html`; everything else is a nicety worth having and not worth
 * failing over.
 */
self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE);
    await Promise.allSettled(SHELL.map((url) => cache.add(url)));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE && k !== ASSETS).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  // `/helm/...` is the app's own prefix and carries the same two things the
  // bare paths do; leaving it out meant the protocol endpoint was only
  // excluded under one of its two names.
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/helm/')) return;
  if (url.pathname === '/ws') return;
  // Media is streamed with range requests under single-use tickets: a 206
  // cannot be cached at all, and a whole 200 film stored under a URL that is
  // never asked for again is just the phone's storage gone.
  if (url.pathname.startsWith('/media/')) return;

  // Navigations resolve to the app shell: this is a single-page app, so every
  // path is a route rather than a document on disk.
  // Navigations are network-first. If the network stalls, use the last good
  // shell after a short deadline, while keeping the fetch alive so a newer
  // shell still replaces it when the response finally arrives. A cold cache
  // keeps waiting for the network because there is no useful fallback yet.
  if (request.mode === 'navigate') {
    const fresh = url.searchParams.has('helm-refresh');
    const controller = fresh ? new AbortController() : null;
    const timeout = controller ? setTimeout(() => controller.abort(), 30_000) : null;
    const network = fetch(request, controller ? { cache: 'no-store', signal: controller.signal } : undefined)
      .finally(() => { if (timeout) clearTimeout(timeout); });
    const ready = network.then(async (res) => {
      if (!res.ok || res.type !== 'basic') return false;
      const copy = res.clone();
      return prepare(await res.clone().text(), copy);
    }).catch(() => false);
    event.waitUntil(ready);

    const cachedShell = () => caches.match('/index.html').then((res) =>
      res?.ok && res.type !== 'error' ? res : undefined
    ).catch(() => undefined);

    event.respondWith((async () => {
      const timers = [];
      const after = (ms) => new Promise((resolve) => { timers.push(setTimeout(() => resolve(undefined), ms)); });
      try {
        const response = await (fresh ? network : Promise.race([network, after(NAVIGATION_TIMEOUT_MS)]));
        if (response?.ok && fresh) return response;
        const cached = await cachedShell();
        // A new page whose files are not here yet waits behind the saved one.
        if (response?.ok) return !cached || await Promise.race([ready, after(PREPARE_MS)]) ? response : cached;
        // A first visit has no shell to show. Keep the pending request alive
        // rather than turning a slow connection into an immediate failure.
        return cached ?? response ?? await network;
      } catch {
        return (await cachedShell()) ?? Response.error();
      } finally {
        timers.forEach(clearTimeout);
      }
    })());
    return;
  }

  if (FILE.test(url.pathname)) {
    const { response, saved } = getFile(url.pathname);
    // Closing the PWA immediately after load must not interrupt its cache
    // write and leave a saved index referring to an uncached entry bundle.
    event.waitUntil(saved.catch(() => {}));
    event.respondWith(response.then((res) => res.clone()));
    return;
  }

  // Hashed pictures and versioned sidebar paintings have stable contents.
  if (url.pathname.startsWith('/assets/') || (url.pathname.startsWith('/scenes/') && url.searchParams.has('v'))) {
    let cacheWrite = Promise.resolve();
    const result = caches.match(request).then((hit) => hit ?? fetch(request).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        cacheWrite = caches.open(ASSETS).then(async (c) => {
          await c.put(request, copy);
          await trim(c, url.pathname);
        }).catch(() => {});
      }
      return res;
    }));
    event.waitUntil(result.then(() => cacheWrite).catch(() => {}));
    event.respondWith(
      result
    );
    return;
  }

  // A font never changes under its name. Asking for it first drew each open in another font on a weak link.
  if (url.pathname.startsWith('/fonts/')) {
    event.respondWith(caches.match(request).then((hit) => hit ?? fetch(request).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        event.waitUntil(caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {}));
      }
      return res;
    })));
    return;
  }

  // Icons and the manifest keep their names across deploys, so cache-first
  // froze them until someone remembered to bump CACHE. Network first, with
  // the copy as the offline answer.
  event.respondWith((async () => {
    try {
      const res = await fetch(request);
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(request, copy)).catch(() => {});
      }
      return res;
    } catch {
      return (await caches.match(request)) ?? Response.error();
    }
  })());
});

/**
 * Which session each open window is looking at, posted by the app. Kept in
 * memory only - if the worker restarts and forgets, a push just shows when
 * it could have been skipped, which is the safe side to forget on.
 */
const viewing = new Map();
self.addEventListener('message', (event) => {
  const m = event.data;
  // The app saw a newer version (AppUpdate.tsx): get it here before it reloads.
  if (m?.type === 'helm:prepare' && event.ports[0]) {
    const port = event.ports[0];
    port.postMessage({ started: true });
    event.waitUntil(fetch('/index.html', { cache: 'no-store' })
      .then(async (res) => res.ok && prepare(await res.clone().text(), res)).catch(() => false)
      .then((ready) => port.postMessage({ ready })));
  }
  if (m?.type === 'helm:viewing' && event.source?.id) {
    viewing.set(event.source.id, { envId: m.envId ?? null, sessionId: m.sessionId ?? null });
  }
});

/**
 * A push arrives when the app is closed, which is the only time it matters.
 *
 * The payload is helm's own JSON, encrypted end to end - the push service
 * that carried it could not read it. `tag` collapses repeats of the same
 * request, so a retry does not stack three copies of one question on the
 * lock screen, and `renotify` still buzzes for a genuinely new one.
 *
 * `resolve` is the other half: the request was already answered somewhere
 * else, so the "needs you" still sitting on the lock screen is a lie. Close
 * it by tag rather than showing a second notification about the first.
 */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* not ours */ }
  if (data.resolve) {
    event.waitUntil(
      self.registration.getNotifications({ tag: data.tag })
        .then((ns) => ns.forEach((n) => n.close()))
    );
    return;
  }
  event.waitUntil((async () => {
    // Buzzing the phone you are already looking at, about the session you
    // are already looking at, is pure noise - the sheet on screen is the
    // notification. Any other session still gets one: the in-app toast is
    // easy to miss when your thumb is somewhere else.
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (!client.focused) continue;
      const v = viewing.get(client.id);
      if (v && v.sessionId === data.sessionId && v.envId === data.envId) return;
    }
    await self.registration.showNotification(data.title || 'Helm · Your agent needs you', {
      body: data.body || '',
      tag: data.tag || 'helm',
      renotify: true,
      requireInteraction: !data.tag?.startsWith('helm-done-'),
      icon: '/icon-192.png?v=logo',
      badge: '/badge-96.png?v=logo',
      data,
    });
  })());
});

/**
 * Tapping it should land on the session that asked, not on a home screen you
 * then have to navigate from - being one tap from answered is the point.
 * An app already open is focused and told where to go rather than reloaded.
 */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const { envId, sessionId, view } = event.notification.data ?? {};
  const target = view === 'devices' || view === 'schedules' ? `/#${view}`
    : envId && sessionId ? `/#open=${envId}/${sessionId}` : '/';
  event.waitUntil((async () => {
    const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of all) {
      if (new URL(client.url).origin !== self.location.origin) continue;
      client.postMessage({ type: 'helm:open', envId, sessionId, view });
      return client.focus();
    }
    return self.clients.openWindow(target);
  })());
});
