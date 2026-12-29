import type { Client, Environment, Session } from '../client';
import { listedThread } from '../format';
import { readPhotosAhead } from './photos';
import { isUnread, moodOf } from '../threadStatus';
import { HOT_CHATS, inMemory, loadCached, loadHeads, saveCached, savedLast } from './logCache';
import { chatOpen, haveOf, joinPage, keptChat, refreshKept, SMALL_PAGE, TAIL, type History } from './useSessionLog';

/**
 * Keep the chats the owner is most likely to open on this device, so that a
 * first open is as fast as a return, also over a slow link. The app reads the
 * last page of each while nobody waits: one chat at a time from a machine,
 * and never beside a request from the screen. A saved chat asks only for what
 * came after its last event. A working chat is brought up to date once a
 * minute, a finished one at once.
 *
 * Only chats that Helm runs itself. A read of an external chat can import it.
 */
const CHATS = 80;
/** On mobile data the owner pays for each byte: only the first few, in small pages. */
const CELLULAR_CHATS = 10;
const AT_ONCE = 3;
const START_MS = 1500;
const POKE_MS = 1000;
const BUSY_AGAIN_MS = 60_000;
const IDLE_AGAIN_MS = 2000;
const UNSAVED_AGAIN_MS = 600_000;
/** Below this a link counts as slow: smaller pages, and long pauses between them. */
const SLOW_BYTES_PER_MS = 60;

type State = { envs: Environment[]; sessions: Record<string, Session[]>; live: Set<string> };
type Row = Session & { lastSeq?: number; movedTo?: unknown };

const readable = (s: Row) => !!s.driver && !s.external && s.engine !== 'shell' && s.engine !== 'opencode2'
  && !s.id.startsWith('found:') && !s.archived && !s.blank && !s.movedTo && listedThread(s);
/** How many saved chats a start brings from the disk to memory. */
const WARM = 28;

/** What the browser knows about the link. Nothing goes ahead when the owner asks apps to save data. */
const link = () => (navigator as { connection?: { saveData?: boolean; type?: string; effectiveType?: string } }).connection;
const allowed = () => {
  const now = link();
  return !document.hidden && !now?.saveData && !/2g$/.test(now?.effectiveType ?? '');
};

const cellular = () => link()?.type === 'cellular';

export function startReadAhead(client: Client, state: () => State) {
  // Screens under test bring a client of their own.
  if (typeof client.readAhead !== 'function') return { poke() {}, stop() {} };
  const tried = new Map<string, { seq: number; at: number; failed: number }>();
  const nextAt = new Map<string, number>(), reading = new Set<string>(), slow = new Set<string>();
  // Small pages until a large reply proves the link: the first full page kept
  // the chat that the owner tapped waiting for seconds on a slow one.
  const small = (env: string) => slow.has(env) || cellular() || client.quickLink?.(env) === false;
  let timer: ReturnType<typeof setTimeout> | undefined, due = 0;
  let stopped = false, ready = false;

  const wake = (after: number) => {
    const at = Date.now() + after;
    if (stopped || (timer && due <= at)) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => { timer = undefined; step(); }, after);
  };

  const wanted = (saved = false) => {
    const { envs, sessions, live } = state();
    const rows: { env: string; s: Row; rank: number }[] = [];
    for (const env of envs) {
      if (!saved && (!env.online || !live.has(env.id))) continue;
      for (const s of (sessions[env.id] ?? []) as Row[]) {
        if (!readable(s) || !saved && !s.lastSeq) continue;
        rows.push({ env: env.id, s, rank: s.pinnedAt || moodOf(s, isUnread(s)) !== 'quiet' ? 0 : 1 });
      }
    }
    return rows.sort((a, b) => a.rank - b.rank || (b.s.updatedAt ?? 0) - (a.s.updatedAt ?? 0)).slice(0, !saved && cellular() ? CELLULAR_CHATS : CHATS);
  };

  /** Milliseconds until this chat needs a read; Infinity when the device is up to date. */
  const dueIn = (env: string, s: Row) => {
    const key = `${env}:${s.id}`, saved = savedLast(env, s.id), last = tried.get(key);
    if (chatOpen(key) || (saved ?? 0) >= s.lastSeq!) return Infinity;
    if (!last) return 0;
    if (last.failed) return last.at + BUSY_AGAIN_MS * 2 ** Math.min(last.failed, 5) - Date.now();
    // Read already, and not saved: an empty log, or a browser that keeps nothing.
    if (last.seq === s.lastSeq) return saved !== undefined ? Infinity : last.at + UNSAVED_AGAIN_MS - Date.now();
    const resting = s.status === 'idle' || s.status === 'exited' || s.status === 'blocked';
    return last.at + (resting ? IDLE_AGAIN_MS : BUSY_AGAIN_MS) - Date.now();
  };

  const read = async (env: string, s: Row, place: number) => {
    const key = `${env}:${s.id}`, note = { seq: s.lastSeq!, at: Date.now(), failed: tried.get(key)?.failed ?? 0 };
    tried.set(key, note);
    reading.add(env);
    let pause = 1000;
    try {
      const kept = keptChat(key), saved = kept ?? await loadCached(env, s.id);
      const started = Date.now();
      const page = await client.readAhead<History>(env, { id: s.id, tail: TAIL, deferOutput: true, lean: true, photos: 'later',
        ...(saved ? { have: haveOf(saved) } : {}), ...(small(env) ? { pageBytes: SMALL_PAGE } : {}) });
      const took = Date.now() - started;
      const bytes = page.events.length ? JSON.stringify(page.events).length : 0;
      if (bytes > 20_000) { if (bytes / Math.max(1, took) < SLOW_BYTES_PER_MS) slow.add(env); else slow.delete(env); }
      pause = slow.has(env) ? took * 3 : Math.max(150, took);
      note.failed = 0;
      // The owner opened or left the chat while the page travelled: its own screen saved it.
      if (stopped || chatOpen(key) || keptChat(key) !== kept && keptChat(key)) return;
      if (kept) refreshKept(key, page);
      const joined = joinPage(saved, page);
      if (joined && joined !== saved) await saveCached(env, s.id, joined.last, joined.events, joined.first, place < HOT_CHATS * .7);
      void readPhotosAhead(client, env, s.id, page.events);
    } catch { note.failed++; pause = 5000; }
    finally {
      reading.delete(env);
      nextAt.set(env, Date.now() + pause);
      wake(pause);
    }
  };

  const step = () => {
    if (stopped || !ready || !allowed()) return;
    if (client.waiting()) { wake(400); return; }
    const rows = wanted();
    let soonest = Infinity;
    for (const [place, { env, s }] of rows.entries()) {
      const wait = Math.max(dueIn(env, s), (nextAt.get(env) ?? 0) - Date.now());
      if (wait === Infinity) continue;
      if (reading.has(env)) continue;
      if (wait > 0) { soonest = Math.min(soonest, wait); continue; }
      if (reading.size >= AT_ONCE) break;
      void read(env, s, place);
    }
    if (soonest !== Infinity) wake(Math.max(100, soonest));
  };
  // After a start the memory is empty. Bring back the first chats of the
  // list from the disk, one at a time, so a tap need not wait for it. This
  // sends nothing, so it needs no machine and no free link.
  const idle = (run: () => void) => { if (typeof requestIdleCallback === 'function') requestIdleCallback(run, { timeout: 1000 }); else setTimeout(run, 100); };
  const warm = async () => {
    for (const { env, s } of wanted(true).slice(0, WARM)) {
      await new Promise<void>(done => idle(done));
      if (stopped || document.hidden) return;
      const key = `${env}:${s.id}`;
      if (savedLast(env, s.id) !== undefined && !inMemory(env, s.id) && !keptChat(key) && !chatOpen(key)) await loadCached(env, s.id);
    }
  };

  const back = () => { if (allowed()) wake(POKE_MS); };
  document.addEventListener('visibilitychange', back);
  (link() as EventTarget | undefined)?.addEventListener?.('change', back);
  void loadHeads().then(() => { ready = true; wake(START_MS); return warm(); });
  return {
    /** The chat list changed. */
    poke() { if (ready) wake(POKE_MS); },
    stop() {
      stopped = true; clearTimeout(timer);
      document.removeEventListener('visibilitychange', back);
      (link() as EventTarget | undefined)?.removeEventListener?.('change', back);
    },
  };
}
