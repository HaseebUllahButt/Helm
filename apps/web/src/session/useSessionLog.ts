import { errorMessage } from '../errors';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Client, Session } from '../client';
import { apply, emptyLog, type HelmEvent, type Item, type LogState, type Permission, type Turn } from './types';
import { loadCached, loadMessages, peekCached, saveCached, savedLast } from './logCache';

export const TAIL = 200;
/** One page of a chat on a slow link: about 12 KB on the wire. */
export const SMALL_PAGE = 48_000;
/** About one phone screen: the first answer on a slow link. The rest follows. */
const FIRST_SCREEN = 16_000;
const CATCH_UP = 1000;
const CATCH_UP_PAGES = 10;
const RENEW_MS = 10_000;
export type History = {
  events: HelmEvent[]; pending: Permission[]; last: number; hasMore?: boolean;
  firstSeq?: number; logFirst?: number; session?: { status: string };
  /** Only what came after the events this device said it has. */
  resumed?: boolean;
};
/** Where a message is: the log event it came from, if it is still there, and the messages around it. */
export type Revealed = { event?: HelmEvent; turns: Turn[] };
type Saved = { events: HelmEvent[]; last: number; first: number };

const LANDMARKS = new Set(['turn.start', 'turn.done', 'item.start', 'item.done', 'status', 'permission.request', 'permission.resolved']);
/**
 * What a last-page read says this device has: up to where, and one late event
 * that the machine must find unchanged. It then sends only the rest, not
 * 128 KB again. Text pieces and usage readings join later, so they prove
 * nothing. A machine with an older Helm ignores this and sends the page.
 */
export function haveOf({ events, last, first }: Saved) {
  for (let i = events.length - 1; i >= 0 && i >= events.length - TAIL; i--) {
    const { seq, at, type } = events[i];
    if (LANDMARKS.has(type)) return { last, seq, at, type, ...(first > 0 ? { first } : {}) };
  }
  return undefined;
}

/** The machine lost the end of its log and wrote these numbers again. */
const rewritten = (old: HelmEvent | undefined, event: HelmEvent) => !!old && old.at !== event.at && LANDMARKS.has(event.type);

/** A saved copy with a newer page on its end, the page alone when they do not meet, or null for a page that needs a copy. */
export function joinPage(saved: Saved | null | undefined, page: History): Saved | null {
  const front = page.firstSeq ?? page.events[0]?.seq ?? 0;
  const joins = !!saved?.events.length && saved.last <= page.last && saved.last >= front - 1;
  if (!page.events.length) return page.resumed && joins ? saved! : null;
  const alone = () => page.resumed ? null : { events: page.events, last: page.events.at(-1)!.seq, first: front };
  if (!joins || page.events.some(event => event.type === 'history.reset')) return alone();
  const bySeq = new Map(saved!.events.map(event => [event.seq, event]));
  for (const event of page.events) {
    const old = bySeq.get(event.seq);
    if (rewritten(old, event)) return alone();
    bySeq.set(event.seq, old ? mergeEvent(old, event) : event);
  }
  const events = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  return { events, last: events.at(-1)!.seq, first: Math.min(saved!.first || front, front) };
}

/** Sparse tail anchors must not replace richer events from an earlier page. */
function mergeEvent(existing: HelmEvent, incoming: HelmEvent): HelmEvent {
  if (incoming.deferredOutput && (existing.id !== incoming.id || existing.at !== incoming.at)) return incoming;
  const merged = { ...existing };
  for (const [key, value] of Object.entries(incoming)) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value === '' && merged[key]) continue;
    // A page names its pictures. Keep the ones an older copy already holds.
    if (key === 'attachments' && existing.attachments?.length === (value as unknown[]).length && existing.attachments?.every((file: { data?: string }) => file.data)) continue;
    merged[key] = value;
  }
  if (merged.output != null) delete merged.deferredOutput;
  return merged;
}

/**
 * The chats left most recently, as they were on screen. Switching back to
 * one starts from here: no wait for the device's storage and no rebuild of
 * thousands of events before the first message shows (owner, 2026-11-01).
 * A screen takes its chat's entry while open, so two never share one.
 */
type Kept = { log: LogState; raw: HelmEvent[]; first: number; logFirst: number; numbered: boolean };
const kept = new Map<string, Kept>();
const KEEP_CHATS = 10;
function keep(key: string, view: Kept) {
  kept.delete(key);
  kept.set(key, view);
  while (kept.size > KEEP_CHATS) kept.delete(kept.keys().next().value!);
}

/** Chats on a screen now. Their screens read and save them. */
const open = new Map<string, number>();
export const chatOpen = (key: string) => open.has(key);
const views = new WeakMap<Kept, Saved>();
/** A chat left a short time ago, as a saved copy. The same object until it changes. */
export function keptChat(key: string): Saved | undefined {
  const view = kept.get(key);
  if (!view) return undefined;
  let saved = views.get(view);
  if (!saved || saved.last !== view.log.last || saved.events.length !== view.raw.length) {
    views.set(view, saved = { events: view.raw, last: view.log.last, first: view.first });
  }
  return saved;
}
/** Bring a chat left a short time ago up to date, or drop it when the page does not follow it. */
export function refreshKept(key: string, page: History) {
  const view = kept.get(key);
  if (!view) return;
  if ((page.firstSeq ?? page.events[0]?.seq ?? Infinity) > view.log.last + 1 || page.last < view.log.last
    || page.events.some(event => event.type === 'history.reset')) { kept.delete(key); return; }
  // An older event that this view lacks, or that the machine wrote again, needs
  // a new view. The saved copy has it, so the next open starts from there.
  const held = new Map(view.raw.map(event => [event.seq, event]));
  if (page.events.some(event => event.seq <= view.log.last && (!held.has(event.seq) || rewritten(held.get(event.seq), event)))) { kept.delete(key); return; }
  const raw = [...view.raw];
  for (const event of page.events) if (event.seq > view.log.last) { raw.push(event); apply(view.log, event, view.numbered); }
  view.raw = raw;
  view.log.pending = page.pending ?? [];
  if (page.session?.status) view.log.status = page.session.status;
}

// The last page of a chat the reader points at or presses, asked for before
// the click. The view that opens takes it, and its watch then asks for
// anything newer, so a page some seconds old is never the last word.
const AHEAD_MS = 15_000;
const AHEAD_CHATS = 6;
type Ahead = { page: Promise<History>; value?: History; at: number };
const ahead = new WeakMap<Client, Map<string, Ahead>>();
// The app's one connection. A chat row knows its machine, not the connection.
let reader: Client | undefined;
export function readAheadWith(client: Client) { reader = client; }
const lastPage = (client: Client, env: string, id: string, saved?: Saved | null) =>
  client.rpc<History>(env, 'session.events', { id, tail: TAIL, deferOutput: true, lean: true, photos: 'later',
    ...(client.slowLink?.(env) ? { pageBytes: saved ? SMALL_PAGE : FIRST_SCREEN } : client.quickLink?.(env) === false ? { pageBytes: SMALL_PAGE } : {}), ...(saved ? { have: haveOf(saved) } : {}) }, 20_000);
/** Ask at once for a chat this device does not hold; else read the copy first and ask only for the rest. */
function firstPage(client: Client, env: string, id: string) {
  const saved = peekCached(env, id);
  return saved || savedLast(env, id) === undefined ? lastPage(client, env, id, saved)
    : loadCached(env, id).then(copy => lastPage(client, env, id, copy));
}
function readAhead(client: Client, env: string, session: Session) {
  const key = `${env}:${session.id}`;
  let pages = ahead.get(client);
  if (!pages) ahead.set(client, pages = new Map());
  const held = pages.get(key);
  if (held && Date.now() - held.at < AHEAD_MS) return;
  const entry: Ahead = { at: Date.now(), page: firstPage(client, env, session.id) };
  pages.delete(key);
  pages.set(key, entry);
  while (pages.size > AHEAD_CHATS) pages.delete(pages.keys().next().value!);
  entry.page.then(value => { entry.value = value; }, () => { if (pages!.get(key) === entry) pages!.delete(key); });
}
function takeAhead(client: Client, key: string) {
  const pages = ahead.get(client), entry = pages?.get(key);
  pages?.delete(key);
  return entry && Date.now() - entry.at < AHEAD_MS ? entry : undefined;
}

// Start reading on intent. A read on the machine can import an external
// chat, so only a chat Helm runs itself is asked for there before a click.
export function warmChat(env: string, session: Session) {
  if (session.engine === 'shell' || session.id.startsWith('found:')) return;
  if (!session.driver) { void loadMessages(env, session.id); return; }
  if (kept.has(`${env}:${session.id}`)) return;
  void loadCached(env, session.id);
  // Read ahead already, and quiet since: the open asks for anything newer.
  const { lastSeq } = session as Session & { lastSeq?: number };
  if (lastSeq && (savedLast(env, session.id) ?? 0) >= lastSeq) return;
  if (!session.external && session.engine !== 'opencode2' && reader?.connected) readAhead(reader, env, session);
}

/** The first screen from a page that arrived before the click, over the saved copy when they join. */
function aheadView(page: History, cached: { events: HelmEvent[]; last: number; first: number } | null | undefined, numbered: boolean): Kept | undefined {
  if (!page.events.length || page.events.some(event => event.type === 'history.reset')) return undefined;
  const joined = joinPage(cached, page);
  if (!joined) return undefined;
  const raw = joined.events;
  const log = emptyLog();
  for (const event of raw) apply(log, event, numbered);
  if (!log.turns.length) return undefined;
  log.loaded = true;
  log.pending = page.pending ?? [];
  if (page.session?.status) log.status = page.session.status;
  return { log, raw, first: joined.first, logFirst: page.logFirst ?? 0, numbered };
}

// Overlap the first page with mounting the editor and the chat list.
// Hand the result to one view only. The watch checks for changes since
// this request, including live events that arrived before mount.
const opening = new WeakMap<Client, { key: string; page: Promise<History>; value?: History }>();
export function beginChatRead(client: Client, env: string, session: Session) {
  opening.delete(client);
  const key = `${env}:${session.id}`;
  const early = takeAhead(client, key);
  if (session.driver) { if (!kept.has(key)) void loadCached(env, session.id); }
  else warmChat(env, session);
  if (!session.driver || session.external || session.id.startsWith('found:') || kept.has(key) || !client.connected) return;
  const page = early?.page ?? firstPage(client, env, session.id);
  const entry = { key, page, value: early?.value };
  opening.set(client, entry);
  const drop = () => { if (opening.get(client) === entry) opening.delete(client); };
  void page.catch(drop);
  setTimeout(drop, 1000);
}

/**
 * Open at the latest work. Read older pages when the reader scrolls up.
 * Keep fetched pages on the device, so returning to them needs no network
 * read. Explicit wholeChat callers may still request background loading.
 */
export function useSessionLog(client: Client, env: string, sessionId: string, { wholeChat = false, numbered = false } = {}) {
  // Show the warmed copy on the first screen, before effects run. Keep
  // its own event array so live messages cannot change the saved record.
  const warmed = useRef<Kept | undefined>();
  const [state, setState] = useState<LogState>(() => {
    let view = kept.get(`${env}:${sessionId}`);
    if (!view) {
      const cached = peekCached(env, sessionId);
      const early = opening.get(client);
      if (early?.value && early.key === `${env}:${sessionId}`) {
        try { view = warmed.current = aheadView(early.value, cached, numbered); } catch { /* The effect reads the same page. */ }
      }
      if (!view && cached?.events.length) {
        try {
          const log = emptyLog();
          const raw = [...cached.events].sort((a, b) => a.seq - b.seq);
          for (const event of raw) apply(log, event, numbered);
          if (log.turns.length) {
            log.loaded = true;
            view = warmed.current = { log, raw, first: cached.first, logFirst: 0, numbered };
          }
        } catch { /* Reload a damaged record from the machine. */ }
      }
    }
    return view ? { ...view.log, pending: [...view.log.pending] } : emptyLog();
  });
  const [error, setError] = useState('');
  const [syncing, setSyncing] = useState(true);
  const [earlier, setEarlier] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** An older part of the chat, apart from the newest part, while the reader is there. */
  const [part, setPart] = useState<{ log: LogState; earlier: boolean } | null>(null);
  const actions = useRef({ refresh: async () => {}, earlier: async () => {}, output: async (_item: Item) => {},
    reveal: async (_seq: number): Promise<Revealed> => ({ turns: [] }), later: async () => {}, latest: () => {} });

  useEffect(() => {
    let stopped = false, fetching = false, pagingBack = false, renewing = false, refreshAgain = false;
    const key = `${env}:${sessionId}`;
    const saved = warmed.current;
    warmed.current = undefined;
    const view = saved ?? kept.get(key);
    const openingPage = opening.get(client);
    let firstRead = (!view || saved) && openingPage?.key === key ? openingPage.page : undefined;
    if (firstRead) opening.delete(client);
    kept.delete(key);
    open.set(key, (open.get(key) ?? 0) + 1);
    let log = view?.log ?? emptyLog(), raw: HelmEvent[] = view?.raw ?? [], first = view?.first ?? 0, windowVersion = 0, visibilityVersion = 0;
    if (view && view.numbered !== numbered) {
      const next = emptyLog();
      for (const event of raw) apply(next, event, numbered);
      log = { ...next, loaded: log.loaded, pending: log.pending, status: log.status };
    }
    let needsPaint = false;
    let dirty = false, retryDelay = 1000, urgentPaint = false;
    let paint: ReturnType<typeof setTimeout> | undefined;
    let writer: ReturnType<typeof setTimeout> | undefined;
    let checkpoint: ReturnType<typeof setTimeout> | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let networkRead = false, filling = false, logFirst = view?.logFirst ?? 0, liveVersion = 0;
    let more = !!logFirst && !!first && logFirst < first;
    let stale = true, fetchVersion = 0;
    let updateCheck: ReturnType<typeof setTimeout> | undefined;
    let announced: { lastSeq: number; status?: string } | undefined;
    let watchTarget: { last: number; status?: string } | undefined;
    const buffered = new Map<number, HelmEvent>();
    const watchId = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const visible = () => !stopped && !document.hidden;
    setState(view ? { ...log, pending: [...log.pending] } : log); setError(''); setSyncing(true); setEarlier(more); setLoadingEarlier(false); setPart(null);

    const publish = () => {
      clearTimeout(paint); paint = undefined; urgentPaint = false;
      if (visible()) { needsPaint = false; setState({ ...log, pending: [...log.pending] }); }
    };
    const persist = () => {
      clearTimeout(writer); writer = undefined;
      clearTimeout(checkpoint); checkpoint = undefined;
      if (!dirty || !raw.length) return;
      dirty = false;
      void saveCached(env, sessionId, log.last, [...raw], first);
    };
    // Save incoming replies once the burst goes quiet. A continuous reply
    // still gets checkpoints, and hiding or leaving always flushes it.
    const saveSoon = () => {
      dirty = true;
      clearTimeout(writer);
      writer = setTimeout(persist, 2000);
      checkpoint ??= setTimeout(persist, 30_000);
    };
    const readable = (event: HelmEvent) => {
      if (!event.type.startsWith('item.')) return true;
      if (event.kind === 'text' || event.kind === 'error') return true;
      if (event.type !== 'item.delta') return false;
      for (let i = log.turns.length - 1; i >= 0; i--) {
        const item = log.turns[i].items.find(item => item.id === event.id);
        if (item) return item.kind === 'text';
      }
      return false;
    };
    const changed = (events: HelmEvent[]) => {
      needsPaint = true;
      const urgent = events.some(readable);
      // Text can replace a waiting tool redraw. The reducer still sees every
      // event in order; priority changes painting, never conversation order.
      if (urgent && !urgentPaint) { clearTimeout(paint); paint = undefined; urgentPaint = true; }
      paint ??= setTimeout(publish, urgentPaint ? 16 : 150);
      saveSoon();
    };
    const consume = (events: HelmEvent[]) => {
      for (const event of events) {
        if (event.seq <= log.last) continue;
        if (event.type === 'history.reset') { raw = []; first = event.seq; windowVersion++; setEarlier(false); leaveAway(); }
        raw.push(event); apply(log, event, numbered);
      }
    };
    const noteWindow = (front?: number) => {
      if (front) logFirst = front;
      more = !!logFirst && !!first && logFirst < first; setEarlier(more);
    };
    const rebuild = () => {
      const next = emptyLog();
      for (const event of raw) apply(next, event, numbered);
      log = next;
    };
    const scheduleRetry = () => {
      if (!visible() || retry) return;
      retry = setTimeout(() => { retry = undefined; void refresh(); }, retryDelay);
      retryDelay = Math.min(retryDelay * 2, RENEW_MS);
    };
    const drain = () => {
      if (!visible() || !log.loaded) return;
      const next: HelmEvent[] = [];
      for (const event of [...buffered.values()].sort((a, b) => a.seq - b.seq)) {
        if (event.seq <= log.last) { buffered.delete(event.seq); continue; }
        if (event.seq !== log.last + 1) { if (next.length) changed(next); if (!fetching) void refresh(); return; }
        consume([event]); liveVersion++; buffered.delete(event.seq); next.push(event);
      }
      if (next.length) changed(next);
    };

    // A chat already on screen asks only for what came after it: each focus
    // and reconnect sent the last TAIL events again, many times a reply on a
    // slow link. A gap of a few pages is read page by page: opening at the
    // end instead drops the history behind it, and the reader who was up
    // there lands at the front of the new window. Only a reset log or a very
    // long gap opens at the end.
    // The saved screen can be far behind. Always ask for the latest
    // page first, even if the hover finished before navigation.
    let needTail = !!saved;
    const read = async (): Promise<History> => {
      const tail = needTail;
      needTail = false;
      if (!tail && log.loaded && log.last > 0) {
        const after = log.last;
        const events: HelmEvent[] = [];
        for (let page = 0; page < CATCH_UP_PAGES; page++) {
          const since = events.at(-1)?.seq ?? after;
          const r = await client.rpc<History>(env, 'session.events', { id: sessionId, since, limit: CATCH_UP, lean: true, photos: 'later' }, 20_000);
          // A joined row stands for the numbers from its `from` to its own.
          const joins = r.last === since ? !r.events.length
            : !!r.events.length && Math.min(...r.events.map(event => event.from ?? event.seq)) <= since + 1;
          if (!joins || r.events.some(event => event.type === 'history.reset')) break;
          events.push(...r.events);
          if (!r.hasMore && (events.at(-1)?.seq ?? after) === r.last) return { ...r, events, firstSeq: after + 1 };
          if (!r.events.length) break;
        }
      }
      if (firstRead) {
        const early = firstRead;
        firstRead = undefined;
        const page = await early;
        // A page of only new events needs the copy it continues.
        if (page.resumed && !log.loaded) await cacheRead;
        // It must also reach the end of that copy, or it would replace newer replies.
        if (!page.resumed || log.loaded && page.firstSeq! <= log.last + 1 && page.last >= log.last) return page;
      } else if (!log.loaded && savedLast(env, sessionId) !== undefined) await cacheRead;
      return lastPage(client, env, sessionId, log.loaded ? { events: raw, last: log.last, first } : null);
    };

    const refresh = async () => {
      if (!visible()) return;
      if (fetching) { refreshAgain = true; return; }
      fetching = true; networkRead = true; refreshAgain = false; stale = true; fetchVersion = visibilityVersion;
      const version = visibilityVersion, liveAtStart = liveVersion, lastAtStart = log.last;
      clearTimeout(retry); retry = undefined;
      setSyncing(true);
      let failed = false;
      try {
        // A saved cursor is not a request to replay an unattended chat.
        // One tail read serves cold opens, reconnects, and live gaps alike.
        const r = await read();
        if (!visible() || version !== visibilityVersion) return;
        // Live replies may have passed this snapshot while it travelled.
        // Keep them. A lower server cursor from before this request is still
        // a real reset and must replace the old log.
        const liveAhead = liveVersion !== liveAtStart && r.last >= lastAtStart && r.last < log.last;
        const livePending = log.pending;
        const boundary = r.firstSeq ?? r.events[0]?.seq ?? 0;
        const overlap = log.loaded && (r.last >= log.last || liveAhead) && boundary <= log.last + 1;
        // A catch-up read during a reply mostly repeats what is on screen.
        // Rebuilding then made every message a new object and redrew a long
        // chat whole, many times a reply. When no event already here gained
        // anything, only the new ones are applied.
        let fresh: HelmEvent[] | null = null;
        if (!overlap) {
          raw = [...r.events]; first = boundary; windowVersion++;
        } else if (r.events.every((event, i) => event.type !== 'history.reset'
          && event.seq > (i ? r.events[i - 1].seq : log.last))) {
          // An unchanged reopen or a clean append needs no copy, sort or replay.
          fresh = r.events;
          for (const event of fresh) raw.push(event);
        } else {
          const bySeq = new Map(raw.map(event => [event.seq, event]));
          const added: HelmEvent[] = [];
          let altered = false, replaced = false;
          for (const event of r.events) {
            const old = bySeq.get(event.seq);
            if (!old) { added.push(event); bySeq.set(event.seq, event); continue; }
            if (rewritten(old, event)) { replaced = true; break; }
            const merged = mergeEvent(old, event);
            if (!altered && JSON.stringify(merged) !== JSON.stringify(old)) altered = true;
            bySeq.set(event.seq, merged);
          }
          if (replaced) { raw = [...r.events]; first = boundary; windowVersion++; }
          else raw = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
          if (!replaced && !altered && added.every(event => event.seq > log.last && event.type !== 'history.reset')) fresh = added.sort((a, b) => a.seq - b.seq);
        }
        if (r.last < log.last && !liveAhead) buffered.clear();
        if (fresh && (r.last >= log.last || liveAhead)) { for (const event of fresh) apply(log, event, numbered); }
        else rebuild();
        log.loaded = true;
        if (liveAhead) {
          // An agent can use a request number again after its program starts again.
          const resolved = new Map(raw.filter(e => e.type === 'permission.resolved').map(e => [e.requestId, e.seq]));
          log.pending = [...new Map([...(r.pending ?? []), ...livePending].map(p => [p.requestId, p])).values()]
            .filter(p => !((resolved.get(p.requestId) ?? -1) > ((p as { seq?: number }).seq ?? 0)));
        } else log.pending = r.pending ?? [];
        if (r.session?.status && !(liveAhead && raw.some(e => e.seq > r.last && e.type === 'status'))) log.status = r.session.status;
        noteWindow(r.logFirst); publish();
        stale = false; setError(''); setSyncing(false); retryDelay = 1000;
        // Replacing history must replace the saved copy too. For an append,
        // let React show the reply before copying the whole chat to storage.
        if (!fresh) { dirty = true; persist(); }
        else if (fresh.length) saveSoon();
        if (wholeChat) void fill();
        // The page above the first screen, before the reader scrolls to it.
        else if (more && r.hasMore && !r.resumed && raw.length === r.events.length && client.slowLink?.(env)) void loadEarlier(true, SMALL_PAGE);
      } catch (e: any) {
        failed = true;
        if (visible() && version === visibilityVersion) { setError(errorMessage(e)); scheduleRetry(); }
      } finally {
        fetching = false;
        if (visible()) {
          if (!failed) drain();
          const target = watchTarget; watchTarget = undefined;
          if (target && (target.last > log.last || target.last < lastAtStart
            || (target.last === log.last && target.status && target.status !== log.status))) refreshAgain = true;
          if (refreshAgain) { refreshAgain = false; void refresh(); }
        }
      }
    };
    const release = () => {
      void client.rpc(env, 'session.unwatch', { id: sessionId, watchId }, 5000).catch(() => {});
    };
    const renew = async () => {
      if (!visible() || renewing) return;
      renewing = true;
      const version = visibilityVersion;
      try {
        const r = await client.rpc<{ last: number; status?: string }>(env, 'session.watch', { id: sessionId, watchId, photos: true }, 10_000);
        if (!visible()) release();
        else if (version === visibilityVersion) {
          const changed = !log.loaded || r.last !== log.last || (r.status && r.status !== log.status);
          if (fetching) { if (changed) watchTarget = r; }
          else if (stale || changed) void refresh();
        }
      } catch { if (visible()) scheduleRetry(); }
      finally {
        renewing = false;
        if (visible() && version !== visibilityVersion) void renew();
      }
    };
    const catchUp = () => {
      if (!visible()) return;
      // A route notice is not evidence of missing messages. The small watch
      // reply tells us whether history changed before we download it again.
      if (needsPaint) publish();
      if (log.loaded && !stale) void fill();
      void renew();
      if ((!log.loaded || stale) && !fetching) void refresh();
      else if (fetching && fetchVersion !== visibilityVersion) refreshAgain = true;
    };
    const hide = () => {
      visibilityVersion++; buffered.clear(); persist();
      clearTimeout(paint); paint = undefined; urgentPaint = false;
      clearTimeout(retry); retry = undefined;
      clearTimeout(updateCheck); updateCheck = undefined;
      release();
    };
    const onVisibility = () => {
      if (document.hidden) hide();
      else catchUp();
    };
    const off = client.on((machine, kind, payload: any) => {
      if (!visible()) return;
      if (kind === 'session.event' && machine === env && payload?.id === sessionId) {
        for (const event of payload.events ?? []) buffered.set(event.seq, event);
        drain();
      }
      if ((kind === 'connection' && payload?.online)
        || (machine === env && ((kind === 'presence' && payload?.online) || kind === 'transport'))) catchUp();
      if (machine === env && kind === 'session.update' && payload?.session?.id === sessionId) {
        announced = payload.session;
        // The list notice can beat the same chat's live events. Give them
        // time to arrive before downloading history for an apparent gap.
        if (!updateCheck) updateCheck = setTimeout(() => {
          updateCheck = undefined;
          if (visible() && announced && (announced.lastSeq > log.last
            || (announced.lastSeq === log.last && announced.status && announced.status !== log.status))) void refresh();
        }, 1000);
      }
    });
    client.subscribe(env);
    // Cached text can paint offline. It never controls the network cursor,
    // and a slow cache read cannot replace the fresh tail after it arrives.
    // A chat kept in memory has all of it already; reading the saved copy
    // again would only copy megabytes off the disk for nothing.
    const cacheRead = (view ? Promise.resolve(null) : loadCached(env, sessionId)).then(cached => {
      if (stopped || !cached?.events.length) return;
      // The network won the race. The saved copy can still supply the part
      // of the chat in front of the fresh window, so it is not fetched again.
      if (networkRead && log.loaded) {
        if (cached.last < first - 1 || pagingBack) return;
        const front = cached.first || cached.events[0].seq;
        const older = front < first ? cached.events.filter(event => event.seq < first) : [];
        // Keep previously opened results offline even if the network
        // returned the new, lighter page before the disk read finished.
        let restored = false;
        if (raw.some(event => event.deferredOutput)) {
          const outputs = new Map(cached.events.filter(e => e.type === 'item.done' && e.output != null).map(e => [e.seq, e]));
          for (const [i, event] of raw.entries()) {
            if (!event.deferredOutput) continue;
            const saved = outputs.get(event.seq);
            if (!saved || saved.at !== event.at || saved.id !== event.id) continue;
            raw[i] = mergeEvent(saved, event);
            restored = true;
          }
        }
        if (!older.length && !restored) return;
        if (older.length) {
          const bySeq = new Map(older.map(e => [e.seq, e]));
          for (const event of raw) {
            const existing = bySeq.get(event.seq);
            bySeq.set(event.seq, existing ? mergeEvent(existing, event) : event);
          }
          raw = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
          first = front;
        }
        const { loaded, pending, status } = log;
        rebuild(); Object.assign(log, { loaded, pending, status });
        noteWindow(); publish(); dirty = true; persist();
        return;
      }
      if (raw.length) return;
      consume([...cached.events].sort((a, b) => a.seq - b.seq));
      if (!log.turns.length) { raw = []; log = emptyLog(); return; }
      log.loaded = true; first = cached.first || cached.events[0].seq; publish();
    }).catch(() => {});
    catchUp();

    // A reader who scrolls up fast asks for page after page. When the last
    // one came quickly, the next is larger, so the scroll stops less often.
    let earlierAt = 0, earlierBytes = 0;
    const loadEarlier = async (quiet = false, size = 1_000_000) => {
      if (away && !quiet) return pageAway(true);
      if (!visible() || pagingBack || !first) return false;
      pagingBack = true; setLoadingEarlier(true);
      const version = windowVersion, started = Date.now();
      if (started - earlierAt > 10_000) earlierBytes = 0;
      const pageBytes = quiet ? size : client.slowLink?.(env) ? SMALL_PAGE : earlierBytes;
      try {
        const r = await client.rpc<History>(env, 'session.events', { id: sessionId, before: first, lean: true, photos: 'later', ...(pageBytes ? { pageBytes } : {}) }, 30_000);
        earlierAt = Date.now();
        earlierBytes = earlierAt - started < 700 ? Math.min(1_000_000, (earlierBytes || 128_000) * 2) : 0;
        if (!visible() || version !== windowVersion) return false;
        setError('');
        if (!r.events.length) { more = false; setEarlier(false); return false; }
        first = r.firstSeq ?? r.events[0].seq;
        noteWindow(r.logFirst);
        const bySeq = new Map(raw.map(event => [event.seq, event]));
        for (const event of r.events) {
          const existing = bySeq.get(event.seq);
          bySeq.set(event.seq, existing ? mergeEvent(existing, event) : event);
        }
        raw = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
        const { loaded, pending, status } = log;
        rebuild(); Object.assign(log, { loaded, pending, status });
        dirty = true; publish(); persist();
        return true;
      } catch (e: any) { if (visible() && !quiet) setError(errorMessage(e)); return false; }
      finally { pagingBack = false; if (!stopped) setLoadingEarlier(false); }
    };
    // An old message can be thousands of messages above the newest page.
    // Reading all of them to show one took a long chat many seconds, so the
    // part around that message is read alone. Scrolling makes it longer, and
    // it joins the newest page when the two meet.
    let away: { log: LogState; raw: HelmEvent[]; first: number; last: number } | null = null, moving = false;
    const pageSize = () => client.slowLink?.(env) ? { pageBytes: SMALL_PAGE } : {};
    const merge = (a: HelmEvent[], b: HelmEvent[]) => {
      const bySeq = new Map(a.map(event => [event.seq, event]));
      for (const event of b) { const old = bySeq.get(event.seq); bySeq.set(event.seq, old ? mergeEvent(old, event) : event); }
      return [...bySeq.values()].sort((x, y) => x.seq - y.seq);
    };
    const leaveAway = () => { if (away) { away = null; setPart(null); } };
    const setAway = (events: HelmEvent[], front: number, end: number) => {
      if (end >= first - 1) {
        raw = merge(events, raw); first = Math.min(first, front);
        const { loaded, pending, status } = log;
        rebuild(); Object.assign(log, { loaded, pending, status });
        noteWindow(); leaveAway(); dirty = true; publish(); persist();
        return;
      }
      const next = emptyLog();
      for (const event of events) apply(next, event, numbered);
      next.loaded = true;
      away = { log: next, raw: events, first: front, last: end };
      setPart({ log: next, earlier: logFirst < front });
    };
    const pageAway = async (up: boolean) => {
      const from = away;
      if (!from || moving || !visible()) return false;
      moving = true; if (up) setLoadingEarlier(true);
      const version = windowVersion;
      try {
        const r = await client.rpc<History>(env, 'session.events', { id: sessionId, lean: true, photos: 'later', ...pageSize(),
          ...(up ? { before: from.first } : { since: from.last, limit: CATCH_UP }) }, 30_000);
        if (away !== from || version !== windowVersion || stopped) return false;
        setError('');
        if (!r.events.length) { if (up) { logFirst = from.first; setPart({ log: from.log, earlier: false }); } else leaveAway(); return false; }
        const events = merge(from.raw, r.events);
        if (up) setAway(events, r.firstSeq ?? r.events[0].seq, from.last);
        else setAway(events, from.first, r.hasMore ? r.events.at(-1)!.seq : Infinity);
        return true;
      } catch (e: any) { if (visible()) setError(errorMessage(e)); return false; }
      finally { moving = false; if (!stopped) setLoadingEarlier(false); }
    };
    const reveal = async (seq: number, tries = 3): Promise<Revealed> => {
      const here = (events: HelmEvent[], turns: Turn[]) => {
        const event = events.find(e => e.seq === seq && (e.type === 'turn.start' || e.type === 'item.done'));
        return event && { event, turns };
      };
      const near = here(raw, log.turns);
      if (near || (first && seq >= first)) { leaveAway(); return near ?? { turns: log.turns }; }
      const held = away && here(away.raw, away.log.turns);
      if (held) return held;
      const version = windowVersion;
      const ask = (part: object) => client.rpc<History>(env, 'session.events', { id: sessionId, lean: true, photos: 'later', ...pageSize(), ...part }, 30_000);
      const [back, on] = await Promise.all([ask({ before: seq + 1 }), ask({ since: seq, limit: 300 })]);
      if (stopped) return { turns: [] };
      // The newest page arrived meanwhile and took the place of a saved copy.
      if (version !== windowVersion && tries > 1) return reveal(seq, tries - 1);
      noteWindow(back.logFirst);
      if (!back.events.length) return { turns: [] };
      const events = merge(back.events, on.events);
      setAway(events, back.firstSeq ?? back.events[0].seq, on.hasMore ? on.events.at(-1)?.seq ?? seq : Infinity);
      const turns = (away as { log: LogState } | null)?.log.turns ?? log.turns;
      return here(events, turns) ?? { turns };
    };
    // Page back until the machine has nothing older. One page at a time, so
    // live updates never wait behind history; a failed page stops quietly
    // and the next open or return to the chat carries on from there.
    const fill = async () => {
      if (filling || !wholeChat) return;
      filling = true;
      try {
        // The saved copy may already hold the older part; reading 2 MB of it
        // takes a slow phone seconds, and fetching it again would waste them.
        await cacheRead;
        while (visible() && more) {
          const from = first;
          if (!await loadEarlier(true) || first === from) break;
        }
      } finally { filling = false; }
    };
    // A tap that works after a failed background page carries the rest on.
    const output = async (item: Item) => {
      const ref = item.deferredOutput;
      if (!ref) return;
      const result = await client.rpc<History>(env, 'session.events', { id: sessionId, since: ref.seq - 1, limit: 1 });
      if (stopped || item.deferredOutput !== ref) return;
      const event = result.events[0];
      const index = raw.findIndex(e => e.seq === ref.seq && e.id === item.id && e.at === ref.at);
      if (index < 0 || event?.type !== 'item.done' || event.seq !== ref.seq || event.id !== item.id
        || event.at !== ref.at || typeof event.output !== 'string') throw new Error('This output is no longer available.');
      item.output = event.output;
      delete item.deferredOutput;
      raw[index] = mergeEvent(raw[index], event);
      dirty = true;
      writer ??= setTimeout(persist, 2000);
    };
    actions.current = { refresh, output, reveal, later: async () => { await pageAway(false); }, latest: leaveAway,
      earlier: async () => { if (await loadEarlier()) void fill(); } };
    const timer = setInterval(() => { if (visible()) void renew(); }, RENEW_MS);
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('focus', catchUp);
    window.addEventListener('pageshow', catchUp);
    window.addEventListener('online', catchUp);
    window.addEventListener('pagehide', hide);
    return () => {
      stopped = true;
      const others = (open.get(key) ?? 1) - 1;
      if (others) open.set(key, others); else open.delete(key);
      off(); clearInterval(timer); clearTimeout(paint); clearTimeout(retry); clearTimeout(updateCheck);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('focus', catchUp);
      window.removeEventListener('pageshow', catchUp);
      window.removeEventListener('online', catchUp);
      window.removeEventListener('pagehide', hide);
      persist(); release();
      if (log.loaded && log.turns.length) keep(key, { log, raw, first, logFirst, numbered });
    };
  }, [client, env, sessionId, wholeChat, numbered]);

  const refresh = useCallback(() => actions.current.refresh(), []);
  const loadEarlier = useCallback(() => actions.current.earlier(), []);
  const readOutput = useCallback((item: Item) => actions.current.output(item), []);
  /** Bring a message on screen, also one this device does not hold. */
  const reveal = useCallback((seq: number) => actions.current.reveal(seq), []);
  const loadLater = useCallback(() => actions.current.later(), []);
  const toLatest = useCallback(() => actions.current.latest(), []);
  return { readOutput, log: state, error, syncing, earlier, loadingEarlier, loadEarlier, refresh, part, reveal, loadLater, toLatest };
}
