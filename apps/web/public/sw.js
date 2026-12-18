/**
 * helm service worker.
 *
 * The shell is cached so the app opens instantly and survives a dead network;
 * everything that talks to a machine is left alone. Caching an API response
 * here would mean showing you a session state that is no longer true, which is
 * worse than showing you nothing.
 */
// Bump this whenever the shell changes so an installed PWA cannot stay on a
// previous bundle forever when its page has been left open for days.
const CACHE = 'helm-shell-auto-update-20261104';
const NAVIGATION_TIMEOUT_MS = 250;
/**
 * Hashed bundles live apart from the shell: their names change every deploy,
 * so they only ever accumulate. Capped by count, oldest out, since a worker
 * cannot know which chunks a future index.html will still ask for.
 */
const ASSETS = 'helm-assets';
const MAX_ASSETS = 60;
const SHELL = [
  '/', '/index.html', '/manifest.webmanifest',
  '/icon.svg?v=9', '/favicon.svg?v=9', '/icon-180.png?v=9', '/icon-192.png?v=9', '/favicon-32.png?v=9',
  '/fonts/archivo-semiexpanded-600.woff2', '/fonts/geist-latin-var.woff2',
];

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
    let cacheWrite = Promise.resolve();
    const network = fetch(request, controller ? { cache: 'no-store', signal: controller.signal } : undefined).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        cacheWrite = caches.open(CACHE).then((c) => c.put('/index.html', copy)).catch(() => {});
      }
      return res;
    }).finally(() => { if (timeout) clearTimeout(timeout); });
    const refresh = network.then(() => cacheWrite);
    event.waitUntil(refresh.then(() => {}, () => {}));

    const cachedShell = () => caches.match('/index.html').then((res) =>
      res?.ok && res.type !== 'error' ? res : undefined
    ).catch(() => undefined);

    event.respondWith((async () => {
      let timer;
      const deadline = new Promise((resolve) => {
        timer = setTimeout(() => resolve(undefined), NAVIGATION_TIMEOUT_MS);
      });
      try {
        const response = await (fresh ? network : Promise.race([network, deadline]));
        if (response?.ok) return response;
        const cached = await cachedShell();
        // A first visit has no shell to show. Keep the pending request alive
        // rather than turning a slow connection into an immediate failure.
        return cached ?? response ?? await network;
      } catch {
        return (await cachedShell()) ?? Response.error();
      } finally {
        clearTimeout(timer);
      }
    })());
    return;
  }

  // Hashed bundles and versioned sidebar paintings have stable contents.
  if (url.pathname.startsWith('/assets/') || (url.pathname.startsWith('/scenes/') && url.searchParams.has('v'))) {
    let cacheWrite = Promise.resolve();
    const result = caches.match(request).then((hit) => hit ?? fetch(request).then((res) => {
      if (res.ok && res.type === 'basic') {
        const copy = res.clone();
        cacheWrite = caches.open(ASSETS).then(async (c) => {
          await c.put(request, copy);
          const keys = await c.keys();
          for (const k of keys.slice(0, Math.max(0, keys.length - MAX_ASSETS))) await c.delete(k);
        }).catch(() => {});
      }
      return res;
    }));
    // Closing the PWA immediately after load must not interrupt its cache
    // write and leave a saved index referring to an uncached entry bundle.
    event.waitUntil(result.then(() => cacheWrite).catch(() => {}));
    event.respondWith(
      result
    );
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
      icon: '/icon-192.png?v=9',
      badge: '/favicon-32.png?v=9',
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
