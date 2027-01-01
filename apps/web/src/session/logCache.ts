import type { HelmEvent } from './types';
import { idb, txn } from '../idb';

/**
 * On-device cache of session event logs, so opening a chat paints
 * instantly instead of after up to 8 relay round-trips of history paging.
 *
 * Flow: on open, the stored events (if any) are applied first and the UI
 * renders immediately; the hook then fetches the latest window. Older
 * events stay on the machine and load when the reader asks. Closing the
 * chat or finishing a refresh saves the current window for offline use.
 *
 * IndexedDB, not localStorage: a long chat's deltas run to megabytes and
 * localStorage caps at ~5MB shared with everything else. One record per
 * session holds the whole event array; only the most recently opened
 * sessions are kept.
 *
 * Native chats keep whole messages under a separate key so that a
 * previous view can appear while the app waits for a new transcript.
 */

/** Stored event shape version; bump when HelmEvent changes incompatibly. */
// Version 1 windows could attach a running turn to a queued steering ticket.
// Version 2 could hold a sent picture as a bare file reference, shown as
// "Image removed". Fetch a corrected window instead of continuing from it.
// Version 3 could keep a sent queue entry without the event that closed it.
const SHAPE = 4;
/** How many chats to keep records for: every chat read ahead (readAhead.ts), and as many again opened by hand. */
const MAX_SESSIONS = 160;
/** And how many for the much smaller message records. */
const MAX_MESSAGE_SESSIONS = 50;
/**
 * The most events one session's record holds. The app now fetches whole
 * chats, and the longest seen held about 7,000 events (2 MB), so this keeps
 * whole chats with room to spare - but not without end, since every save
 * rewrites the whole array.
 */
const MAX_EVENTS = 20_000;

/**
 * The store keeps its keys out of line - `kv` next door needs that, and one
 * rule for the database is simpler than two - so every write passes the key
 * beside the record. A `put` without it throws `DataError`, which is exactly
 * what used to happen here, into a `catch` that said nothing.
 */
interface Record {
  key: string;
  /** Absent means the event-log records that existed before messages were cached. */
  kind?: 'events' | 'messages';
  shape: number;
  at: number;
  last?: number;
  /**
   * The seq this record's window starts at, which is not always its first
   * event's: a window that lands inside a long turn carries that turn's
   * opening line and nothing else from in front of it. Without this the gap
   * disappears on the next open and the app says a partial chat is whole.
   */
  first?: number;
  events?: HelmEvent[];
  messages?: unknown[];
}

// Returning to a chat must not queue behind this device's disk writes.
// Bound both count and bytes so a long-running phone never retains every log.
// Bytes are counted at two for each character; the browser mostly uses one.
export const HOT_CHATS = 40;
const HOT_BYTES = 24_000_000;
const hot = new Map<string, { record: Record; bytes: number }>();
const writes = new Map<string, Promise<void>>();
let hotBytes = 0;
function remember(record: Record, add = true) {
  if (!add && !hot.has(record.key)) return;
  let bytes = 0;
  const pending: unknown[] = [record];
  while (pending.length && bytes <= 4_000_000) {
    const value = pending.pop();
    if (typeof value === 'string') bytes += value.length * 2;
    else if (value && typeof value === 'object') for (const part of Object.values(value)) pending.push(part);
    else bytes += 8;
  }
  const previous = hot.get(record.key);
  if (previous) { hotBytes -= previous.bytes; hot.delete(record.key); }
  if (bytes > 4_000_000) return;
  hot.set(record.key, { record, bytes }); hotBytes += bytes;
  while (hot.size > HOT_CHATS || hotBytes > HOT_BYTES) {
    const oldest = hot.entries().next().value!;
    hot.delete(oldest[0]); hotBytes -= oldest[1].bytes;
  }
}
function recall(key: string): Record | undefined {
  const entry = hot.get(key);
  if (entry) { hot.delete(key); hot.set(key, entry); }
  return entry?.record;
}
/** Up to where each saved chat goes. Read once from an index, then kept with each save. */
const heads = new Map<string, number>();
let headsRead: Promise<void> | undefined;
export const savedLast = (env: string, sessionId: string) => heads.get(`${env}:${sessionId}`);
export function loadHeads(): Promise<void> {
  return headsRead ??= (async () => {
    const db = await idb();
    if (!db) return;
    await new Promise<void>((resolve) => {
      const cursor = db.transaction('session-logs', 'readonly').objectStore('session-logs')
        .index('head').openKeyCursor(IDBKeyRange.bound([3], [SHAPE, []]));
      cursor.onerror = () => resolve();
      cursor.onsuccess = () => {
        const at = cursor.result;
        if (!at) return resolve();
        const key = String(at.primaryKey);
        if (!heads.has(key)) heads.set(key, (at.key as [number, number])[1]);
        at.continue();
      };
    });
  })().catch(() => {});
}
/** This chat is ready in memory: its first screen needs no disk read. */
export const inMemory = (env: string, sessionId: string) => hot.has(`${env}:${sessionId}`);

// A press and the screen it opens can ask for the same saved chat.
// Share only concurrent reads. Never put an old read over a newer save.
const reading = new Map<string, Promise<Record | undefined>>();
// Refresh only affected chats. A start before the saved page is partial
// history, so only the machine can say if that message is still waiting.
function needsQueueRefresh({ first, events }: Record) {
  if (!first || !events) return false;
  const sent = new Set<string>();
  for (const e of events) {
    if (e.seq >= first && !sent.size) break;
    if (e.type === 'turn.deliver' && !e.requeued && e.seq < first) sent.add(e.turnId);
    else if (e.type === 'turn.start' && e.inputId && !e.tentative) sent.delete(e.inputId);
    else if (['turn.done', 'turn.remove', 'turn.accept', 'turn.deliver'].includes(e.type)) sent.delete(e.turnId);
  }
  return sent.size > 0;
}
function readRecord(key: string) {
  const cached = recall(key);
  if (cached) return Promise.resolve(cached);
  const current = reading.get(key);
  if (current) return current;
  const read = txn<Record | undefined>('session-logs', 'readonly', s => s.get(key)).then(record => {
    if (record?.shape === 3 && !needsQueueRefresh(record)) record.shape = SHAPE;
    if (reading.get(key) !== read) return record;
    if (record?.shape === SHAPE) { remember(record); if (record.kind !== 'messages') heads.set(key, record.last ?? 0); }
    else heads.delete(key);
    return record;
  }).finally(() => { if (reading.get(key) === read) reading.delete(key); });
  reading.set(key, read);
  return read;
}
async function write(record: Record, inMemory = true): Promise<void> {
  reading.delete(record.key);
  remember(record, inMemory);
  const had = heads.has(record.key);
  if (record.kind !== 'messages') heads.set(record.key, record.last ?? 0);
  const next = (writes.get(record.key) ?? Promise.resolve()).then(async () => {
    const fresh = !had && !(await known(record.key));
    await txn('session-logs', 'readwrite', s => s.put(record, record.key));
    if (fresh) await prune(record.key);
  }).catch(() => { heads.delete(record.key); });
  writes.set(record.key, next);
  await next;
  if (writes.get(record.key) === next) writes.delete(record.key);
}

/**
 * Keep the contiguous tail plus the small owner/item context needed to
 * render it. The real tail boundary remains separate from sparse anchors.
 */
function trim(events: HelmEvent[]): { events: HelmEvent[]; first: number } {
  if (events.length <= MAX_EVENTS) return { events, first: 0 };
  const from = events.length - MAX_EVENTS;
  const tail = events.slice(from);
  const owners = new Set(tail.map(e => e.turnId).filter(Boolean));
  const items = new Set(tail.filter(e => e.type.startsWith('item.')).map(e => e.id));
  const context: HelmEvent[] = [];
  for (const event of events.slice(0, from)) {
    if (event.type === 'item.start' && items.has(event.id)) {
      context.push(event); if (event.turnId) owners.add(event.turnId);
    }
  }
  for (const event of events.slice(0, from)) {
    if (owners.has(event.turnId) && event.type.startsWith('turn.')) context.push(event);
  }
  return { events: [...context, ...tail].sort((a, b) => a.seq - b.seq), first: tail[0].seq };
}

function eventRecord(rec?: Record) {
  if (rec?.shape !== SHAPE || rec.kind === 'messages' || !Array.isArray(rec.events)) return null;
  return { last: rec.last ?? 0, first: rec.first ?? rec.events[0]?.seq ?? 0, events: rec.events };
}

/** A hover or press may have finished the disk read before the first render. */
export function peekCached(env: string, sessionId: string) {
  return eventRecord(hot.get(`${env}:${sessionId}`)?.record);
}

/** The stored log for a session, or null on a miss / version skew / any failure. */
export async function loadCached(env: string, sessionId: string) {
  try {
    return eventRecord(await readRecord(`${env}:${sessionId}`));
  } catch {
    return null;
  }
}

/** Replace the stored log. Prunes the least-recently-opened sessions. Never throws. */
export async function saveCached(env: string, sessionId: string, last: number, events: HelmEvent[], first = 0, inMemory = true): Promise<void> {
  try {
    const key = `${env}:${sessionId}`;
    const kept = trim(events);
    await write(
      { key, kind: 'events', shape: SHAPE, at: Date.now(), last,
        first: Math.max(first, kept.first), events: kept.events }, inMemory);
  } catch {
    /* cache is best-effort; the network path still works */
  }
}

/** The messages of a native chat, or null on a miss or any failure. */
export async function loadMessages<T>(env: string, sessionId: string): Promise<T[] | null> {
  try {
    const key = `msg:${env}:${sessionId}`;
    const rec = await readRecord(key);
    if (!rec || rec.shape !== SHAPE || !Array.isArray(rec.messages)) return null;
    return rec.messages as T[];
  } catch {
    return null;
  }
}

/** Replace a native chat's stored messages. Never throws. */
export async function saveMessages(env: string, sessionId: string, messages: unknown[]): Promise<void> {
  try {
    const key = `msg:${env}:${sessionId}`;
    await write({ key, kind: 'messages', shape: SHAPE, at: Date.now(), messages });
  } catch {
    /* best-effort, as above */
  }
}

/**
 * Is there a record under this key already? A key-only lookup: the count can
 * only go over the limit when a new record arrives, and pruning reads every
 * record back - it used to, on each save, every 2s while a reply streamed.
 */
async function known(key: string): Promise<boolean> {
  const k = await txn<IDBValidKey | undefined>('session-logs', 'readonly', (s) => s.getKey(key));
  return k !== undefined;
}

/**
 * Drop the least recently opened records, counting the two kinds apart: a
 * handful of big event logs must not evict the cheap message records, and
 * fifty message records must not evict the event logs.
 */
async function prune(keep: string): Promise<void> {
  const keys = await txn<IDBValidKey[]>('session-logs', 'readonly', (s) => s.getAllKeys());
  if (keys.length <= MAX_SESSIONS) return;
  // Read only keys ordered by timestamp. getAll() copied every cached chat
  // into memory merely to evict one, stalling phones when a new chat opened.
  const ordered = await txn<IDBValidKey[]>('session-logs', 'readonly', s => s.index('at').getAllKeys());
  const drop: IDBValidKey[] = [];
  for (const [kind, max] of [['messages', MAX_MESSAGE_SESSIONS], ['events', MAX_SESSIONS]] as const) {
    const mine = ordered.filter(k => (String(k).startsWith('msg:') ? 'messages' : 'events') === kind);
    if (mine.length > max) drop.push(...mine.slice(0, mine.length - max));
  }
  if (!drop.length) return;
  await txn('session-logs', 'readwrite', (s) => {
    for (const key of drop) if (key !== keep) { s.delete(key); heads.delete(String(key)); }
    return s.get(keep);
  });
}

/** Signing out: no chat stays readable on this device. Writes under way finish first. */
export async function forgetCached(): Promise<void> {
  await Promise.allSettled([...writes.values()]);
  hot.clear(); hotBytes = 0; reading.clear(); heads.clear();
  await txn('session-logs', 'readwrite', (s) => s.clear()).catch(() => {});
}
