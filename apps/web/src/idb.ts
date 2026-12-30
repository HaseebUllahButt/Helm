/**
 * One database, opened in one place.
 *
 * `helm` used to be opened twice: the pairing store (`store.ts`) and the chat
 * cache (`session/logCache.ts`) each called `indexedDB.open('helm', 1)` and
 * each created only its own object store in `onupgradeneeded`. Whichever ran
 * first created the database; the second one opened the same version, so its
 * upgrade never fired and its store never existed. Every read and write from
 * the loser then threw `NotFoundError` - and both modules swallow their
 * errors by design, so nothing ever said so.
 *
 * Which one lost depended on the launch. A device pairing for the first time
 * wrote `kv` first and no chat was ever cached; a device that launched with
 * its pairing already in localStorage opened a chat first, and then the
 * durable copy of the pairing - the thing that survives a browser evicting
 * localStorage - silently could not be written.
 *
 * So: one opener, one version, every store declared in it. The version is 2
 * because databases out there are at 1 with a store missing; opening at 2
 * runs the upgrade and creates whatever is not there, keeping what is.
 */

const NAME = 'helm';
const VERSION = 4;
const STORES = ['kv', 'session-logs'] as const;
export type Store = typeof STORES[number];

let conn: Promise<IDBDatabase | null> | null = null;

/** Keep a slow open alive for draft files even after cache reads give up. */
function openDatabase(): Promise<IDBDatabase | null> {
  if (conn) return conn;
  const attempt = new Promise<IDBDatabase | null>((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const done = (db: IDBDatabase | null) => {
      if (settled) { db?.close(); return; }
      settled = true; clearTimeout(timer); resolve(db);
    };
    try {
      if (typeof indexedDB === 'undefined') return done(null);
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        for (const s of STORES) if (!req.result.objectStoreNames.contains(s)) req.result.createObjectStore(s);
        const logs = req.transaction!.objectStore('session-logs');
        if (!logs.indexNames.contains('at')) logs.createIndex('at', 'at');
        // Which chats are saved and up to where, without reading their text.
        if (!logs.indexNames.contains('head')) logs.createIndex('head', ['shape', 'last']);
      };
      req.onsuccess = () => {
        const db = req.result;
        if (settled) { db.close(); return; }
        // Another tab is upgrading: let go of it and open again next time.
        db.onversionchange = () => { db.close(); conn = null; };
        db.onclose = () => { conn = null; };
        done(db);
      };
      req.onerror = () => done(null);
      // An older tab holding version 1 open blocks the upgrade. Do not hang
      // the caller on it; storage is best-effort everywhere it is used.
      req.onblocked = () => done(null);
      timer = setTimeout(() => done(null), 10_000);
    } catch { done(null); }
  });
  conn = attempt.then((db) => { if (!db) conn = null; return db; });
  return conn;
}

/** Ordinary cache reads still give up after one second. */
export function idb(): Promise<IDBDatabase | null> {
  const opening = openDatabase();
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve(null), 1000);
    opening.then(db => { clearTimeout(timer); resolve(db); });
  });
}

/**
 * One request against one store. Rejects if the database is unusable.
 * `patient` is for work that must succeed: it waits for a slow open and a
 * slow disk.
 */
export async function txn<T>(
  store: Store, mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>,
  options: { patient?: boolean } = {},
): Promise<T> {
  const db = await (options.patient ? openDatabase() : idb());
  if (!db) throw new Error('no indexedDB');
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction(store, mode);
    const timer = setTimeout(() => {
      try { tx.abort(); } catch { /* it may have just completed */ }
      reject(new Error('indexedDB transaction timed out'));
    }, options.patient ? 15_000 : 2000);
    let req: IDBRequest<T>;
    try { req = fn(tx.objectStore(store)); }
    catch (error) { clearTimeout(timer); try { tx.abort(); } catch {} reject(error); return; }
    // Request success precedes commit: resolving there reported an aborted
    // write as saved, which made an evicted PWA silently lose its cache.
    tx.oncomplete = () => { clearTimeout(timer); resolve(req.result); };
    tx.onabort = () => { clearTimeout(timer); reject(tx.error ?? new Error('indexedDB transaction aborted')); };
    tx.onerror = () => { clearTimeout(timer); reject(tx.error ?? req.error ?? new Error('indexedDB request failed')); };
  });
}

/** The browser is full: drop what Helm can load again. Unsent words and files stay. */
export async function freeStorage() {
  const all = (prefix: string) => IDBKeyRange.bound(prefix, `${prefix}\uffff`);
  for (const drop of [
    () => txn('session-logs', 'readwrite', (s) => s.clear()),
    ...['chat-photo:', 'chat-list:', 'helm.workspace:'].map((prefix) => () => txn('kv', 'readwrite', (s) => s.delete(all(prefix)))),
  ]) await drop().catch(() => {});
}

/** Save something that exists only here. Tries again, and makes room when the browser is full. */
export async function txnKept<T>(fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  for (let tries = 0; ; tries++) {
    try { return await txn('kv', 'readwrite', fn, { patient: tries === 3 }); }
    catch (error) {
      if (tries >= 3 || typeof indexedDB === 'undefined') throw error;
      if ((error as DOMException)?.name === 'QuotaExceededError') await freeStorage();
      await new Promise((resolve) => setTimeout(resolve, 300 * 2 ** tries));
    }
  }
}
