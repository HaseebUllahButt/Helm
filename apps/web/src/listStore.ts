import type { Session } from './client';
import { txn } from './idb';

/**
 * Each machine's chat list as this device last got it, with the name the
 * machine gave that exact list. After a start the app asks only for what
 * changed since, not for the whole list again (875 KB from the owner's
 * laptop, 2026-12-27). A saved list is never shown: a screen gets it only
 * when the machine answered with the changes.
 */
export interface HeldList { digest: string; sessions: Session[];
  /** Only the newest chats so far; the machine has more. */
  more?: boolean }
const PREFIX = 'chat-list:';
const FIRST_SAVE_MS = 2000;
const SAVE_MS = 60_000;
const waiting = new Map<string, HeldList>();
let timer: ReturnType<typeof setTimeout> | undefined;
let firstSavePending = false;

/** The saved list, or nothing when the device has none or is slow to answer. */
export function loadList(key: string): Promise<HeldList | undefined> {
  const read = txn<HeldList | undefined>('kv', 'readonly', (s) => s.get(PREFIX + key))
    .then((held) => typeof held?.digest === 'string' && Array.isArray(held.sessions) ? held : undefined).catch(() => undefined);
  return Promise.race([read, new Promise<undefined>((done) => { setTimeout(done, 500); })]);
}

const written = new Set<string>();
/** A list changes many times a minute while agents work. Save the first one soon, later ones now and then. */
export function saveList(key: string, held: HeldList) {
  waiting.set(key, held);
  if (!written.has(key) && !firstSavePending) {
    clearTimeout(timer); timer = setTimeout(write, FIRST_SAVE_MS); firstSavePending = true;
  }
  else timer ??= setTimeout(write, SAVE_MS);
}
function write() {
  clearTimeout(timer); timer = undefined; firstSavePending = false;
  for (const [key, held] of waiting) written.add(key), void txn('kv', 'readwrite', (s) => s.put(held, PREFIX + key)).catch(() => {});
  waiting.clear();
}
if (typeof document !== 'undefined') document.addEventListener('visibilitychange', () => { if (document.hidden && waiting.size) write(); });

export async function forgetLists() {
  clearTimeout(timer); timer = undefined; firstSavePending = false; waiting.clear();
  await txn('kv', 'readwrite', (s) => s.delete(IDBKeyRange.bound(PREFIX, `${PREFIX}\uffff`))).catch(() => {});
}
