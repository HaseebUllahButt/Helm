import { appendFileSync, closeSync, existsSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, writeFileSync, rmSync, renameSync, statSync } from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { HELM_DIR } from './paths.js';
import { EventFile } from './event-file.js';
import { latestToolEvent } from './event-stream.js';
import { nativeReader } from './log-index-native.js';
import { ScanStore, fileStamp } from './scan-store.js';

const scanGlancePositions = nativeReader('scanGlancePositions');

/**
 * What happened in a session, in order.
 *
 * A driver turns an agent's own protocol into a small vocabulary of events
 * (text arriving, a tool starting, a permission being asked for). Every
 * event gets a sequence number and is appended here, so that a phone that
 * was asleep can ask "everything after 412" instead of re-reading a
 * transcript, and so that a daemon restart does not lose the conversation.
 *
 * One file per session under ~/.helm/events, never trimmed. Memory holds
 * only the newest KEEP events; older pages are read back from the file when
 * someone scrolls up. Until 2026-10-19 the file itself was cut to KEEP, on
 * the idea that the agent's own transcript still had the rest. It did, but
 * the owner could not read it: a busy chat lost everything older than two
 * hours, and Helm-only rows (approvals, helper cards, pictures) were gone
 * for good.
 *
 * Image bytes do **not** live in that file. A megabyte of base64 on one
 * line would be re-read and re-serialised on every open, and the log is
 * read whole. Attachments are written once to `<id>.att/<sha>.bin` and the
 * event keeps only a reference; `since()` puts the bytes back before they
 * go to a client, so nothing upstream knows the difference. That is also
 * what makes an image survive a daemon restart - the previous design
 * truncated the base64 to 80 characters before writing it, so a reopened
 * session showed the owner's own photo as a broken thumbnail forever.
 */

export const EVENTS_DIR = join(HELM_DIR, 'events');
const KEEP = 2000;
export const EVENT_KEEP = KEEP;
/**
 * A live log in memory is trimmed back to KEEP only once its tail is this far past it.
 * Trimming walks and sorts the whole kept history; doing it on every event
 * made each event of a long chat cost ~0.3 ms instead of ~0.02. Readers see
 * the same newest KEEP events, plus at most this many older ones in between.
 */
const TRIM_EVERY = 200;
/**
 * Streamed text is joined for this long before it is saved and sent. A CLI
 * streams a reply as many small pieces; saved one line each, the labels
 * around them weighed twice the words (owner's logs, 2026-11-01), and every
 * piece was its own message to a phone on a slow link. T3 Code does the same.
 */
const DELTA_MS = 100;
/** A joined piece is saved early once it holds this much text. */
const DELTA_MAX = 16_000;
/** How many of a chat's visuals outlive the KEEP tail (see retain). */
const KEEP_VISUALS = 100;

/**
 * What one reply may weigh, and what one event may weigh inside it.
 *
 * Both exist because of a real chat: a devin thread on the owner's VM held
 * 822 events and 6.8MB, 95% of it in `changes`. Asked for the first 500
 * events - the page size the app used - the daemon answered with 5MB. On
 * loopback that is a second and a half; from the laptop, over the hub, it was
 * 58 seconds, and the app gives up at 20. The chat was unopenable, and the
 * error it showed ("session.events timed out") described the symptom of a
 * reply nobody could ever have wanted.
 *
 * So a page is measured in bytes rather than events, and a single event is
 * capped before it goes anywhere. A data-channel frame is fragmented at 16KB
 * (see `peer.js`), so 128KB is eight chunks: about a second over the hop to
 * the VM, and more than a phone screen holds. What is behind it is one tap
 * away, which is the right shape - a chat that opens now and can show you
 * more beats a chat that shows you everything in a minute.
 */
const MAX_PAGE = 128_000;
/**
 * An ACP diff is the whole old file as `-` lines and the whole new file as
 * `+` lines, so one edit of a 2000-line file is 140KB - and the same array is
 * repeated on the item's start, its updates and its done. Nobody reads that
 * on a phone; the app shows it in a fold. 8KB is a long diff.
 */
const MAX_DIFF = 8_000;
const MAX_OUTPUT = 32_000;
const MAX_ERROR = 4_000;
const MAX_INPUT = 4_000;

const clip = (s, n) =>
  (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);

/**
 * One event, small enough to send.
 *
 * Drivers clip what they write, but they have not always (the ACP driver's
 * diffs were unbounded until 2026-09-17) and a log on disk outlives the
 * version that wrote it - so the wire is where the cap has to be enforced.
 * Attachments are left alone: an image is the message, and it is already
 * bounded by what a phone will paste.
 */
export function forWire(event) {
  const heavy = event.changes?.length
    || typeof event.output === 'string'
    || typeof event.error === 'string'
    || (event.input && typeof event.input === 'object');
  if (!heavy) return event;
  const out = { ...event };
  if (out.changes?.length) out.changes = out.changes.map((c) => (c?.diff ? { ...c, diff: clip(c.diff, MAX_DIFF) } : c));
  if (typeof out.output === 'string') out.output = clip(out.output, MAX_OUTPUT);
  if (typeof out.error === 'string') out.error = clip(out.error, MAX_ERROR);
  if (out.input && typeof out.input === 'object' && !Array.isArray(out.input)) {
    let input = out.input;
    for (const [k, v] of Object.entries(input)) {
      if (typeof v === 'string' && v.length > MAX_INPUT) {
        if (input === out.input) input = { ...out.input };
        input[k] = clip(v, MAX_INPUT);
      }
    }
    out.input = input;
  }
  return out;
}

/**
 * Join the streamed pieces of each finished item into one row, as T3 Code
 * does. The row keeps the number of the last piece, says in `from` where the
 * first one was, and says `replace`: a phone that saved part of the item
 * sets the text instead of adding it twice. Rows of unfinished items, and
 * every other row, stay exactly as they are.
 */
export function compactEvents(events) {
  const open = new Map(), finished = [];
  events.forEach((e, i) => {
    if (e.type === 'history.reset') { open.clear(); return; }
    if (!e.id || !e.type?.startsWith('item.')) return;
    if (e.type === 'item.start') open.set(e.id, []);
    else if (e.type === 'item.delta') open.get(e.id)?.push(i);
    else if (e.type === 'item.done') {
      const pieces = open.get(e.id);
      open.delete(e.id);
      if (pieces?.length > 1) finished.push(pieces);
    }
  });
  if (!finished.length) return { events, removed: 0 };
  const drop = new Set(), joined = new Map();
  for (const pieces of finished) {
    const first = events[pieces[0]], last = events[pieces.at(-1)];
    const { seq: _seq, from, at: _at, text: _text, replace: _replace, ...rest } = first;
    joined.set(pieces.at(-1), {
      seq: last.seq, from: Math.min(from ?? first.seq, first.seq), at: last.at, ...rest, replace: true,
      text: pieces.reduce((text, i) => (events[i].replace ? '' : text) + (events[i].text ?? ''), ''),
    });
    for (const i of pieces.slice(0, -1)) drop.add(i);
  }
  const out = [];
  events.forEach((e, i) => { if (!drop.has(i)) out.push(joined.get(i) ?? e); });
  return { events: out, removed: drop.size };
}

/**
 * Usage readings that follow each other, as one row.
 *
 * Codex reports its limits to every chat of the account, also to a chat
 * nobody is using. On 2026-11-10 one idle chat on the owner's machine ended
 * in 462 such rows: the 200 rows a chat opens with held no message at all,
 * and each older page was 128 KB of the same. Only the newest reading says
 * anything, so it stands for the run: it takes what only the older ones knew
 * and, like a joined item, says in `from` where the run began, so a reader
 * that counts sequence numbers sees no hole.
 */
function joinLimits(older, newer) {
  const { seq: firstSeq, from: firstFrom, at: _at, type: _type, ...old } = older;
  const { seq, from, at, type, ...rest } = newer;
  // `from` goes second: the file index reads it from a row's first bytes.
  return { seq, from: Math.min(firstFrom ?? firstSeq, from ?? seq), at, type, ...old, ...rest };
}

/** Every run of usage readings joined into its last row. */
export function joinLimitRuns(events) {
  const out = [];
  let removed = 0;
  for (const event of events) {
    const last = out[out.length - 1];
    if (event?.type === 'limits' && last?.type === 'limits') { out[out.length - 1] = joinLimits(last, event); removed++; }
    else out.push(event);
  }
  return removed ? { events: out, removed } : { events, removed };
}

/**
 * The index of the `turn.start` the event at `from` belongs to, or -1.
 *
 * A window that begins in the middle of a turn has no question at the top of
 * it, and - worse - a reducer that attaches items to turns has nothing to
 * attach them to, so a screenful of tool calls reduces to an empty chat. That
 * is not theoretical: the first cut of this paged the last 300 events of a
 * thread whose final turn was longer than that, and the chat opened blank.
 */
function turnStartFor(events, from) {
  if (events.turnStartBefore) return events.turnStartBefore(from);
  for (let i = Math.min(from, events.length - 1); i >= 0; i--) {
    if (events[i].type === 'turn.start') return i;
  }
  return -1;
}

const isTurn = (e) => typeof e?.type === 'string' && e.type.startsWith('turn.');

const TURN_CONTEXT = new Set(['turn.start', 'turn.edit', 'turn.images', 'turn.deliver', 'turn.accept', 'turn.receipt', 'turn.done', 'turn.remove', 'turn.recover']);

function pendingTickets(events, legacy) {
  const pending = new Map();
  const written = new Set();
  for (const e of events) {
    if (e.type === 'turn.start' && e.queued) pending.set(e.turnId, { text: e.text, numbered: e.numbered });
    else if (legacy && e.type === 'turn.edit' && pending.has(e.turnId)) pending.get(e.turnId).text = e.text;
    else if (legacy && e.type === 'turn.deliver') {
      if (e.requeued) written.delete(e.turnId); else written.add(e.turnId);
    } else if (['turn.accept', 'turn.receipt', 'turn.done', 'turn.remove'].includes(e.type)) {
      pending.delete(e.turnId); written.delete(e.turnId);
    } else if (e.type === 'turn.start' && !e.tentative) {
      if (e.inputId) { pending.delete(e.inputId); written.delete(e.inputId); continue; }
      if (!legacy || e.numbered || e.wake || String(e.turnId).startsWith('local-')) continue;
      const echo = (e.text ?? '').trim();
      for (const [id, row] of pending) {
        if (row.numbered || written.has(id)) continue;
        const text = (row.text ?? '').trim();
        if (text === echo || text && echo.startsWith(text + '\n')) { pending.delete(id); break; }
      }
    }
  }
  return new Set(pending.keys());
}

/** Small identities outside the contiguous tail, never old tool payloads. */
function anchor(event) {
  const { seq, at, type, id, turnId, inputId, requestId, kind, parentId, name, queued, local, status, reason, checkpoint } = event;
  const result = { seq, at, type, id, turnId, inputId, requestId, kind, parentId, name, queued, local, status, reason, checkpoint };
  if (type === 'turn.recover') result.providerTurnId = event.providerTurnId;
  if (type === 'turn.deliver' && event.requeued) result.requeued = true;
  if (type === 'turn.deliver' && event.clientId) result.clientId = event.clientId;
  if (type === 'turn.receipt' && event.messageId) result.messageId = event.messageId;
  if (type === 'turn.start' && event.tentative) result.tentative = true;
  if (type === 'turn.start' && event.numbered) result.numbered = true;
  if (kind === 'visual' && event.visual) result.visual = event.visual;
  if (type === 'turn.start' || type === 'turn.edit' || type === 'turn.images') {
    if (event.messageId) result.messageId = event.messageId;
    result.text = String(event.text ?? '').slice(0, 8000);
    if (event.delivery) result.delivery = event.delivery;
    if (event.references) result.references = event.references;
    if (event.referenceContext) result.referenceContext = event.referenceContext;
    if (event.compact != null) result.compact = event.compact;
    if (event.attachments?.length) result.attachments = event.attachments.slice(0, 16).map(a => ({
      filename: a.filename, mime: a.mime, bytes: a.bytes, ref: a.ref, ...(a.ref ? {} : { missing: true }),
    }));
  }
  if (type === 'turn.done') {
    if (event.error) result.error = String(event.error).slice(0, 8000);
    if (event.deliveryUncertain) result.deliveryUncertain = true;
    if (event.startRefused) result.startRefused = true;
    if (event.costUsd != null) result.costUsd = event.costUsd;
    if (event.durationMs != null) result.durationMs = event.durationMs;
  }
  return result;
}

/**
 * Retain the newest KEEP events plus just the identities those events need.
 * `older` walks backwards and is repeatable: disk opens need not parse every
 * historic delta into a second unbounded array just to find a turn's owner.
 * Each referenced item has at most one start, each owner one of each lifecycle
 * event, so context remains bounded by the retained tail rather than log age.
 */
function retain(tail, older, full = event => event, legacy) {
  const first = tail[0]?.seq ?? 0;
  const history = [...older()].reverse().concat(tail);
  const pending = pendingTickets(history, legacy);
  const questions = new Map();
  for (const event of history) {
    if (event.type === 'permission.request') questions.set(event.requestId, event);
    else if (event.type === 'permission.resolved') questions.delete(event.requestId);
  }
  const items = new Set(tail.filter(e => e.type.startsWith('item.')).map(e => e.id));
  const owners = new Set();
  for (const e of tail) {
    if (e.turnId) owners.add(e.turnId);
    if (e.inputId) owners.add(e.inputId);
  }
  for (const turnId of pending) owners.add(turnId);
  const starts = new Set(tail.filter(e => e.type === 'item.start').map(e => e.id));
  const turns = new Set(tail.filter(e => TURN_CONTEXT.has(e.type)).map(e => `${e.turnId ?? e.seq}:${e.type}`));
  const context = [];
  for (const question of questions.values()) {
    if (question.seq >= first) continue;
    const event = full(question);
    context.push(event);
    if (event.turnId) owners.add(event.turnId);
    if (event.itemId) items.add(event.itemId);
    if (event.parentId) items.add(event.parentId);
  }
  let implicit = tail.some(e => e.type === 'item.start' && !e.turnId);
  for (const event of older()) {
    if (event.type !== 'item.start' || !items.has(event.id) || starts.has(event.id)) continue;
    starts.add(event.id);
    if (event.turnId) owners.add(event.turnId); else implicit = true;
    context.push(anchor(event));
  }
  // A visual is a few hundred bytes here (its page is kept beside the log)
  // and nothing else remembers it - the CLI's own transcript never had it -
  // so the newest ones stay however far the tail has moved past them.
  const visuals = new Set();
  for (const event of older()) {
    if (visuals.size >= KEEP_VISUALS) break;
    if (event.type !== 'item.start' || event.kind !== 'visual' || starts.has(event.id)) continue;
    starts.add(event.id); visuals.add(event.id);
    if (event.turnId) owners.add(event.turnId); else implicit = true;
    context.push(anchor(event));
  }
  if (visuals.size) for (const event of older()) if (event.type === 'item.done' && visuals.has(event.id)) context.push(anchor(event));
  // A saved reply can name a queued message whose close came *after*
  // the reply started. Find that message before walking past its close.
  for (const event of older()) {
    if (event.inputId && owners.has(event.turnId)) owners.add(event.inputId);
  }
  for (const event of older()) {
    if (!TURN_CONTEXT.has(event.type)) continue;
    const fallback = implicit && event.type === 'turn.start';
    if (!owners.has(event.turnId) && !fallback) continue;
    if (fallback) implicit = false;
    const key = `${event.turnId ?? event.seq}:${event.type}`;
    if (turns.has(key)) continue;
    // An echo names its ticket; the ticket's own start is kept with it.
    if (event.inputId) owners.add(event.inputId);
    const chosen = full(event);
    turns.add(key); context.push(pending.has(event.turnId) ? chosen : anchor(chosen));
  }
  return { events: [...context, ...tail].sort((a, b) => a.seq - b.seq), first };
}

/**
 * How many logs stay parsed in memory. Every append is on disk before it
 * returns, so a log dropped here is just re-read when next asked for. Without
 * a bound the daemon held every thread it had ever touched - ~1.4MB each -
 * and `list()` touched them all.
 */
const OPEN_LOGS = 24;
/** A rewrite that saves fewer rows than this is not worth it. */
const MIN_COMPACT = 50;
/** A smaller log is read again as fast as its saved scan would be. */
const SCAN_KEEP_BYTES = 32 * 1024;

/** The last `n` non-empty lines of a file (every line for 0), without reading a long file whole. */
function lastLines(file, n) {
  if (!(n > 0)) return readFileSync(file, 'utf8').split('\n').filter(Boolean);
  const fd = openSync(file, 'r');
  try {
    const { size } = fstatSync(fd);
    for (let want = 256 * 1024; ; want *= 4) {
      const start = Math.max(0, size - want), bytes = Buffer.allocUnsafe(size - start);
      let read = 0;
      while (read < bytes.length) { const got = readSync(fd, bytes, read, bytes.length - read, start + read); if (!got) break; read += got; }
      // The first line can be cut: it starts after the first line end.
      const from = start ? bytes.indexOf(10) + 1 : 0;
      const lines = start && !from ? [] : bytes.toString('utf8', from, read).split('\n').filter(Boolean);
      if (!start || lines.length >= n) return lines.slice(-n);
    }
  } finally { closeSync(fd); }
}

export class EventLog {
  /** sessionId -> { seq, events[] }, least recently used first */
  #logs = new Map();
  #files = new Map();
  /**
   * sessionId -> unanswered permission requests, kept past eviction: the
   * session list asks for every thread's count, and answering that must not
   * mean parsing every log.
   */
  #pending = new Map();

  #scans;

  constructor(dir = EVENTS_DIR) {
    this.dir = dir;
    this.#scans = new ScanStore(dir);
  }

  /** Save what the next start can reuse, and let go of the file. */
  close() {
    this.#scans.close();
    this.#reader?.worker.terminate();
    this.#reader = null;
  }

  #file(id) { return join(this.dir, `${id}.jsonl`); }

  #open(id) {
    let log = this.#logs.get(id);
    if (log) {
      this.#logs.delete(id);
      this.#logs.set(id, log);
      return log;
    }
    // `first` is where the unbroken part in memory starts; `diskFirst` is
    // where it starts in the file, which is what a reader can page back to.
    log = { seq: 0, events: [], first: 0, diskFirst: 0 };
    const file = this.#file(id);
    if (existsSync(file)) {
      this.#indexed(id, indexed => {
        const view = indexed.view();
        log.diskFirst = indexed.first;
        Object.assign(log, this.#retained(id, indexed, view, view.length));
        if (log.events.length) log.seq = log.events[log.events.length - 1].seq;
      }, KEEP);
    }
    this.#logs.set(id, log);
    const open = new Map();
    for (const e of log.events) this.#track(open, e);
    this.#pending.set(id, open);
    while (this.#logs.size > OPEN_LOGS) {
      const oldest = this.#logs.keys().next().value;
      this.#logs.delete(oldest); this.#files.delete(oldest);
    }
    return log;
  }

  /** What memory holds of the first `length` events: the newest, and what those need. */
  #retained(id, indexed, view, length) {
    const from = Math.max(0, length - KEEP), tail = [];
    for (let i = from; i < length; i++) { const event = view.at(i); if (event) tail.push(event); }
    // The index already holds small identities. Old tool rows matter only
    // for items in the tail, except for visuals and unanswered questions
    // which can refer to any earlier item.
    let context = [...view.contextBefore(from)];
    if (!context.some(e => e.type === 'permission.request' || e.kind === 'visual')) {
      const items = new Set(tail.filter(e => e.type.startsWith('item.')).map(e => e.id));
      context = context.filter(e => e.type !== 'item.done' && (e.type !== 'item.start' || items.has(e.id)));
    }
    context.reverse();
    const older = function* () { yield* context; };
    const kept = retain(tail, older, event => indexed.get(event.seq) ?? event, this.legacyDelivery?.(id) !== false);
    return { ...kept, context: kept.events.length - tail.length };
  }

  /**
   * The conversation as it was when a rewind checkpoint was taken: all that
   * comes before its mark, without the message it belongs to and without
   * messages that still waited then. Found by the mark, because a rewind
   * numbers the events again. Null when the log has no such mark.
   */
  before(id, checkpoint) {
    this.flushDelta(id);
    let history = null;
    this.#indexed(id, indexed => {
      const view = indexed.view();
      let at = -1;
      const own = new Set();
      for (let i = view.length - 1; i >= 0; i--) {
        const event = view.at(i);
        if (event?.checkpoint !== checkpoint) continue;
        at = i; own.add(event.turnId); own.add(event.inputId);
        if (event.type === 'turn.checkpoint') break;
      }
      if (at < 0) return;
      own.delete(undefined);
      // Every saved event, not the newest ones that memory holds: the caller
      // writes this over the file, so what is missing here is lost for good.
      const events = [];
      for (let i = 0; i < at; i++) { const event = view.at(i); if (event) events.push(event); }
      const settled = new Set();
      for (const e of events) {
        if (e.inputId) settled.add(e.inputId);
        if (e.type === 'turn.done' || e.type === 'turn.remove') settled.add(e.turnId);
      }
      history = events.filter(e => !own.has(e.turnId) && !(e.type === 'turn.start' && e.queued && !settled.has(e.turnId)));
    });
    return history;
  }

  #track(open, e) {
    if (e.type === 'permission.request') open.set(e.requestId, e);
    else if (e.type === 'permission.resolved') open.delete(e.requestId);
  }

  #sizeOf(file) { try { return statSync(file).size; } catch { return -1; } }

  #attDir(id) { return join(this.dir, `${id}.att`); }

  /**
   * Park one attachment's bytes on disk and hand back the reference that
   * goes in the event. Content-addressed, so the same image pasted twice
   * costs one copy. A copy that a full disk cut short is written again.
   */
  putAttachment(id, { filename, mime, data }) {
    const bytes = Buffer.from(String(data ?? ''), 'base64');
    const ref = createHash('sha256').update(bytes).digest('hex').slice(0, 32);
    const dir = this.#attDir(id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${ref}.bin`);
    if (this.#sizeOf(file) !== bytes.length) {
      const temporary = `${file}.${randomBytes(8).toString('hex')}.tmp`;
      try {
        writeFileSync(temporary, bytes, { mode: 0o600 });
        renameSync(temporary, file);
      } finally { rmSync(temporary, { force: true }); }
    }
    return { filename, mime, bytes: bytes.length, ref };
  }

  /**
   * A large file comes in pieces, in order, under a key of its own. A piece at
   * offset 0 starts again. `finishUpload` parks it as an attachment.
   */
  appendUpload(id, key, offset, bytes) {
    const dir = this.#attDir(id);
    mkdirSync(dir, { recursive: true });
    const file = join(dir, `${key}.part`);
    const size = offset === 0 ? 0 : this.#sizeOf(file);
    if (size !== offset) throw new Error('file pieces arrived out of order; send the file again');
    if (offset === 0) writeFileSync(file, bytes, { mode: 0o600 });
    else appendFileSync(file, bytes);
    return size + bytes.length;
  }

  /** The uploaded file as an attachment, or null when no upload waits under `key`. */
  finishUpload(id, key) {
    const dir = this.#attDir(id), part = join(dir, `${key}.part`);
    if (!existsSync(part)) return null;
    const hash = createHash('sha256'), piece = Buffer.alloc(4 * 1024 * 1024);
    const fd = openSync(part, 'r');
    let bytes = 0;
    try { for (let n; (n = readSync(fd, piece, 0, piece.length, null)) > 0; bytes += n) hash.update(piece.subarray(0, n)); }
    finally { closeSync(fd); }
    const ref = hash.digest('hex').slice(0, 32), file = join(dir, `${ref}.bin`);
    if (this.#sizeOf(file) === bytes) rmSync(part, { force: true }); else renameSync(part, file);
    return { ref, bytes };
  }

  dropUpload(id, key) { rmSync(join(this.#attDir(id), `${key}.part`), { force: true }); }

  /** One piece of a parked attachment, and the whole size; null when it is gone. */
  attachmentPiece(id, ref, offset, length) {
    let fd;
    try { fd = openSync(join(this.#attDir(id), `${ref}.bin`), 'r'); } catch { return null; }
    try {
      const size = statSync(join(this.#attDir(id), `${ref}.bin`)).size;
      const buf = Buffer.alloc(Math.max(0, Math.min(length, size - offset)));
      const n = buf.length ? readSync(fd, buf, 0, buf.length, offset) : 0;
      return { data: buf.subarray(0, n), size };
    } finally { closeSync(fd); }
  }

  /** Read a parked attachment for replaying a queued message after restart. */
  attachment(id, ref) {
    try { return readFileSync(join(this.#attDir(id), `${ref}.bin`)).toString('base64'); }
    catch { return null; }
  }

  /**
   * An event as a client should see it: references turned back into bytes.
   * A blob that has been swept leaves `data` unset rather than a broken
   * one - the app draws a "no longer stored" tile for that.
   */
  hydrate(id, event) { return this.#hydrate(id, event); }

  #hydrate(id, event) {
    if (!Array.isArray(event.attachments) || !event.attachments.length) return event;
    const attachments = event.attachments.map((a) => {
      if (a?.data || !a?.ref) return a;
      try { return { ...a, data: readFileSync(join(this.#attDir(id), `${a.ref}.bin`)).toString('base64') }; }
      catch { return { ...a, missing: true }; }
    });
    return { ...event, attachments };
  }

  /** For a device that loads each picture by its `ref` when it shows it. */
  #photoNames(id, event) {
    if (!Array.isArray(event.attachments) || !event.attachments.some((a) => a?.ref && !a.data)) return event;
    return { ...event, attachments: event.attachments.map((a) => a?.ref && !a.data && !existsSync(join(this.#attDir(id), `${a.ref}.bin`)) ? { ...a, missing: true } : a) };
  }

  /** sessionId -> streamed text not yet saved: { key, event, text, done, timer } */
  #deltas = new Map();

  /**
   * Save a piece of streamed text, joined with the pieces that follow it for
   * DELTA_MS. `done` gets the saved event, to send it on. Any other event for
   * the chat saves the waiting text first, so the order never changes.
   */
  appendDelta(id, event, done) {
    const { text = '', ...rest } = event;
    const key = JSON.stringify(rest);
    const open = this.#deltas.get(id);
    if (open && open.key === key && open.text.length + String(text).length <= DELTA_MAX) {
      open.text += text; open.done = done;
      return;
    }
    this.flushDelta(id);
    const timer = setTimeout(() => this.flushDelta(id), DELTA_MS);
    timer.unref?.();
    this.#deltas.set(id, { key, event: { firstAt: Date.now(), ...rest }, text: String(text), done, timer });
  }

  /** Save the chat's waiting streamed text now. */
  flushDelta(id) {
    const open = this.#deltas.get(id);
    if (!open) return;
    this.#deltas.delete(id);
    clearTimeout(open.timer);
    const saved = this.append(id, { ...open.event, text: open.text });
    open.done?.(saved);
  }

  /** Save every chat's waiting streamed text: the daemon is stopping. */
  flushDeltas() { for (const id of [...this.#deltas.keys()]) this.flushDelta(id); }

  /**
   * Add one line. A write that a full disk or a power cut stopped part way
   * leaves half a line; the next one must not join it, or both are lost.
   */
  #write(id, log, line) {
    const fd = openSync(this.#file(id), 'a+', 0o600);
    try {
      const { size } = fstatSync(fd);
      if (!log.whole && size) {
        const last = Buffer.alloc(1);
        readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 10) line = '\n' + line;
      }
      log.whole = false;
      try { appendFileSync(fd, line); }
      catch (error) { try { ftruncateSync(fd, size); } catch { /* the next write ends the half line */ } throw error; }
      log.whole = true;
    } finally { closeSync(fd); }
  }

  /** Append one event; returns it with `seq` and `at` filled in. */
  append(id, event) {
    if (this.#deltas.has(id)) this.flushDelta(id);
    const log = this.#open(id);
    const indexed = this.#files.get(id)?.refresh();
    const seq = log.seq + 1;
    const full = { seq, at: Date.now(), ...event };
    const line = JSON.stringify(full) + '\n';
    // The disk comes first: when it is full, memory must not hold an event,
    // or use up a number, that the file does not have.
    mkdirSync(this.dir, { recursive: true });
    this.#write(id, log, line);
    log.seq = seq;
    log.page = null;
    log.events.push(full);
    this.#track(this.#pending.get(id), full);
    // `context` counts the older events kept ahead of the tail for it.
    if (log.events.length - (log.context ?? 0) > KEEP + TRIM_EVERY) {
      const old = log.events, from = old.length - KEEP;
      Object.assign(log, retain(old.slice(from), function* () {
        for (let i = from - 1; i >= 0; i--) yield old[i];
      }, undefined, this.legacyDelivery?.(id) !== false));
      log.context = log.events.length - KEEP;
    } else if (!log.context) log.first = log.events[0]?.seq ?? 0;
    log.diskFirst ||= full.seq;
    indexed?.append(full, line);
    return full;
  }

  /** Events with a sequence number greater than `since`. */
  since(id, since = 0) {
    this.flushDelta(id);
    return this.#open(id).events
      .filter((e) => e.seq > since)
      .map((e) => this.#hydrate(id, e));
  }

  // A single reader per EventLog amortizes worker startup across pages.
  // It stops when idle. A missing worker leaves the normal reader available.
  #reader;

  #readInWorker(data) {
    if (!this.#reader) {
      const worker = new Worker(new URL('./event-window-worker.js', import.meta.url), {
        workerData: { dir: this.dir }, execArgv: [],
      });
      const reader = this.#reader = { worker, waiting: new Map(), request: 0 };
      const stop = () => {
        clearTimeout(reader.timer);
        if (this.#reader === reader) this.#reader = null;
        for (const resolve of reader.waiting.values()) resolve(null);
        reader.waiting.clear();
      };
      worker.on('error', stop);
      worker.on('exit', stop);
      worker.on('message', ({ request, result }) => {
        reader.waiting.get(request)?.(result);
        reader.waiting.delete(request);
        if (!reader.waiting.size) {
          worker.unref();
          reader.timer = setTimeout(() => { stop(); worker.terminate(); }, 30_000);
          reader.timer.unref();
        }
      });
    }
    const reader = this.#reader;
    return new Promise(resolve => {
      const request = ++reader.request;
      reader.worker.postMessage({ request, ...data });
      clearTimeout(reader.timer);
      reader.worker.ref();
      reader.waiting.set(request, resolve);
    });
  }

  windowPage(id, options) {
    const window = this.window(id, options);
    return { window, last: this.last(id), pending: this.pending(id), cacheable: !!this.#logs.get(id)?.page };
  }

  /** Read a cold chat without stopping delivery to other chats. Live logs
   * stay with their writer, including any deltas it still has to flush. */
  async readWindow(id, options) {
    this.flushDelta(id);
    while (!this.#logs.has(id)) {
      const file = this.#file(id);
      const st = statSync(file, { throwIfNoEntry: false });
      // Short logs take less time to read here than to send to a worker.
      if (!st || st.size < 384 * 1024) break;
      const stamp = fileStamp(st), legacy = this.legacyDelivery?.(id) !== false;
      // Live memory can keep a longer tail than reopening from disk. Only
      // persist pages built from this exact file, never a writer's page.
      const opening = st.size >= 1024 * 1024 && options.tail > 0 && !options.before && !options.since && options.deferOutput;
      const key = opening && JSON.stringify([stamp, legacy, options.tail, options.maxBytes ?? MAX_PAGE, options.photos !== false]);
      let page = key && this.#scans.get(id, key, 'window');
      if (!page) {
        try { page = await this.#readInWorker({ id, stamp, size: st.size, legacy, options }); }
        catch { break; }
        this.flushDelta(id);
        if (!page || this.#logs.has(id)) break;
        const current = statSync(file, { throwIfNoEntry: false });
        if (!current || stamp !== fileStamp(current) || legacy !== (this.legacyDelivery?.(id) !== false)) continue;
        if (key && page.cacheable) this.#scans.set(id, key, page, 'window');
      }
      this.#pending.set(id, new Map(page.pending.map(e => [e.requestId, e])));
      return page;
    }
    return this.windowPage(id, options);
  }

  /**
   * A window of the log, shaped for a client and small enough to send.
   *
   * Three jobs, in one place because they have to agree: which events, how
   * heavy each may be, and where to stop.
   *
   *   - `tail` takes the *end* of the conversation rather than the start.
   *     That is the whole of "a chat opens instantly": what you look at when
   *     a thread opens is the last thing that happened, and paging forward
   *     from event 1 spends the entire link on history you have to scroll
   *     past. What came before is counted and reported, never sent unasked.
   *   - `before` walks backwards from there, for "earlier in this
   *     conversation".
   *   - Everything is budgeted in bytes and hydrated only if it is actually
   *     going out, so an image four turns back is not read off disk and
   *     base64'd to be thrown away.
   *
   * A window is aligned to a `turn.start` where one is in reach, so the
   * oldest thing on screen is a whole exchange rather than a reply whose
   * question is missing. The reducers on both sides tolerate a fragment -
   * they drop items they have no start for - but tolerating it and showing
   * it are different things.
   */
  window(id, { since = 0, tail = 0, before = 0, maxBytes = MAX_PAGE, deferOutput = false, photos = true } = {}) {
    this.flushDelta(id);
    const log = this.#open(id);
    const opening = tail > 0 && !before && !since;
    const legacy = opening && this.legacyDelivery?.(id) !== false;
    const page = log.page;
    if (opening && page && page.tail === tail && page.maxBytes === maxBytes
      && page.deferOutput === deferOutput && page.legacy === legacy) {
      return { ...page.value, events: page.value.events.slice() };
    }
    if (opening) log.page = null;
    // Memory holds the newest part. Paging back, or catching up from further
    // back than that, reads the file, which holds all of it.
    const fromDisk = before > 0 || (since > 0 && since + 1 < log.first);
    const indexed = fromDisk ? this.#indexed(id) : null;
    let list = indexed ? indexed.view({ before, since }) : log.events;
    if (before > 0 && before <= log.diskFirst) list = [];
    if (!fromDisk && since > 0) list = list.filter((e) => e.seq > since);

    // Only the app asks for light first pages. Keep failures, plans, live
    // progress and unknown item kinds inline. A normal read from seq - 1
    // still returns the original result, including on older machines.
    let folded, attachments = false;
    const shaped = (e) => {
      if (e.attachments?.length) attachments = true;
      const row = forWire(photos ? this.#hydrate(id, e) : this.#photoNames(id, e));
      if (!deferOutput || !tail || before || since || row.type !== 'item.done' || row.status !== 'ok'
        || row.error || row.exitCode || typeof row.output !== 'string' || row.output.length < 2048) return row;
      if (!folded) {
        folded = new Set();
        const tools = new Set();
        for (const event of list) {
          if (event.type === 'history.reset') tools.clear();
          if (event.type === 'item.start') {
            if (event.kind === 'command' || event.kind === 'tool'
              && !['plan', 'TodoWrite', 'compact', 'contextCompaction', 'codexReview'].includes(event.name)) tools.add(event.id);
            else tools.delete(event.id);
          }
          if (event.type === 'item.done' && tools.delete(event.id)) folded.add(event.seq);
        }
      }
      if (!folded.has(row.seq)) return row;
      const { output, ...rest } = row;
      return { ...rest, deferredOutput: output.trimEnd().split('\n').length };
    };
    const fullContext = e => indexed ? indexed.get(e.seq) ?? e : e;
    // Bytes on the wire, not string units: Urdu or Chinese text is up to
    // three bytes a character, and a page of it was three times its budget.
    const sizeOf = (e) => Buffer.byteLength(JSON.stringify(e));
    let events = [];
    let hasMore = false;
    let contiguous = 0;

    if (tail > 0 || before > 0) {
      // The newest end of the window, taken backwards so the budget falls off
      // the front: the oldest events are the ones to lose, never the last
      // thing the agent said.
      const want = tail > 0 ? tail : Infinity;
      let bytes = 0;
      let front = list.length;
      const newer = new Map();
      // The window's newest usage reading. Older ones add only what it does
      // not say, and take no room: not a row of the count, not a byte.
      let reading = null, readingBytes = 0;
      for (let i = list.length - 1; i >= 0 && events.length < want; i--) {
        const raw = list.at(i);
        if (!raw) continue;
        if (raw.type === 'limits' && reading) {
          for (const [key, value] of Object.entries(raw)) if (!(key in reading)) reading[key] = value;
          continue;
        }
        let e = shaped(tail > 0 ? latestToolEvent(raw, newer) : raw);
        if (raw.type === 'limits') e = reading = { ...e };
        const n = sizeOf(e);
        // Always at least one: a single event over the budget still has to
        // move, or the client asks forever and never advances.
        if (events.length && bytes + n > maxBytes) break;
        if (e === reading) readingBytes = n;
        events.push(e); bytes += n; front = i;
      }
      events.reverse();
      // Started mid-turn: bring in the turn it belongs to, whole if it fits
      // and otherwise just its opening line, so what is on screen hangs off
      // a question rather than off nothing.
      //
      // Taking only the opening line leaves a hole in the middle of that
      // turn, and `firstSeq` keeps pointing at where the unbroken part
      // starts - so the app still knows to offer what is behind it. Saying
      // "this is the whole conversation" because its first line happens to be
      // here would be a lie with a tool call missing in the middle of it.
      if (front > 0 && events.length && events[0].type !== 'turn.start') {
        const at = turnStartFor(list, front - 1);
        if (at >= 0) {
          const head = [];
          let headBytes = 0;
          for (let i = at; i < front; i++) {
            const raw = list.at(i);
            if (!raw || (raw.type === 'limits' && reading)) continue;
            const e = shaped(raw);
            head.push(e); headBytes += sizeOf(e);
            if (bytes + headBytes > maxBytes) break;
          }
          if (bytes + headBytes <= maxBytes) { events.unshift(...head); front = at; bytes += headBytes; }
          else { events.unshift(head[0]); bytes += sizeOf(head[0]); }
        }
      }
      // The front of the unbroken window: what a client may ask "before".
      contiguous = list.at(front)?.seq ?? events[0]?.seq ?? 0;
      // The nearest start may be a queued message typed during another
      // turn. Carry the actual owners of the items too; otherwise a cold
      // device puts the running turn's output in that hidden queue row.
      const included = new Set(events.map((e) => e.seq));
      const itemIds = new Set(events.filter((e) => e.type.startsWith('item.')).map((e) => e.id));
      const owners = new Set(events.map((e) => e.turnId).filter(Boolean));
      if (opening) for (const turnId of pendingTickets(list, legacy)) owners.add(turnId);
      const context = [];
      // Only the usage reading can grow after the row was counted.
      if (reading && readingBytes) bytes += sizeOf(reading) - readingBytes;
      let contextRoom = Math.max(0, maxBytes - bytes);
      const prefix = list.contextBefore ? [...list.contextBefore(front)] : list.slice(0, front);
      for (const e of prefix) {
        if (e.type !== 'item.start' || !itemIds.has(e.id)) continue;
        if (e.turnId) owners.add(e.turnId);
        if (!included.has(e.seq)) {
          let anchor = shaped(fullContext(e));
          if (sizeOf(anchor) > contextRoom) {
            // The identity is needed to apply a delta. An old tool's input
            // and diff can wait for the reader to page back to that step.
            const { seq, at, type, id, turnId, kind, parentId, name, visual } = e;
            anchor = { seq, at, type, id, turnId, kind, parentId, name, ...(visual ? { visual } : {}) };
          }
          contextRoom = Math.max(0, contextRoom - sizeOf(anchor));
          context.push(anchor);
        }
      }
      for (const e of prefix) {
        if (owners.has(e.turnId) && TURN_CONTEXT.has(e.type)
          && !included.has(e.seq)) context.push(shaped(fullContext(e)));
      }
      if (context.length) events = [...context, ...events].sort((a, b) => a.seq - b.seq);
    } else {
      let bytes = 0;
      const add = (raw) => {
        const e = shaped(raw);
        const n = sizeOf(e);
        if (events.length && bytes + n > maxBytes) { hasMore = true; return false; }
        events.push(e); bytes += n;
        return true;
      };
      // A usage reading waits for the next row: another reading replaces it.
      let held = null;
      for (const raw of list) {
        if (raw.type === 'limits') { held = held ? joinLimits(held, raw) : raw; continue; }
        if (held && !add(held)) { held = null; break; }
        held = null;
        if (!add(raw)) break;
      }
      if (held && !hasMore) add(held);
    }

    const value = {
      events,
      hasMore,
      firstSeq: events.length ? Math.max(fromDisk ? log.diskFirst : log.first, contiguous || events[0]?.seq || 0) : 0,
      // The oldest event of the unbroken history in the file. Older identity
      // anchors do not mean that their intervening history remains available.
      // A client compares it with
      // the front of its own window to know whether there is anything behind
      // what it is showing - one number, true for every shape of request,
      // instead of a count that only the first reply could have been right
      // about.
      logFirst: log.diskFirst,
    };
    // Attachment files can appear or disappear without a log write. Even
    // one just outside the budget can affect which rows fit on this page.
    if (opening && !attachments) log.page = { tail, maxBytes, deferOutput, legacy, value: { ...value, events: events.slice() } };
    return value;
  }

  #indexed(id, visit, keep = 0) {
    let file = this.#files.get(id);
    if (!file) this.#files.set(id, file = new EventFile(this.#file(id), event => {
      // Exact text is needed to settle queued messages against provider echoes.
      if (isTurn(event)) {
        const { seq, at, type, turnId, inputId, local, wake, cause, queued, text, providerTurnId, messageId, requeued, clientId, tentative, numbered } = event;
        return { seq, at, type, turnId, inputId, local, wake, cause, queued, text, providerTurnId, ...(messageId ? { messageId } : {}),
          ...(requeued ? { requeued } : {}), ...(clientId ? { clientId } : {}), ...(tentative ? { tentative } : {}), ...(numbered ? { numbered } : {}) };
      }
      return anchor(event);
    }));
    return file.refresh(visit, keep);
  }

  /**
   * The last `n` events, raw.
   *
   * For readers that derive one line from a log - the digest's "what it last
   * did" - rather than clients that display it. No hydration: putting a
   * megabyte of image back together to look at the text beside it is what
   * made a digest of a busy machine expensive.
   */
  tail(id, n = 400) {
    this.flushDelta(id);
    const events = this.#open(id).events;
    return n > 0 && events.length > n ? events.slice(-n) : events;
  }

  /** Every event in the chat's file. tail() has only what memory holds of a long chat. */
  all(id) {
    this.flushDelta(id);
    let events = [];
    if (existsSync(this.#file(id))) this.#indexed(id, indexed => { events = [...indexed.view()]; });
    return events;
  }

  /** id -> fn -> { stamp, value } for derive(): kept until the thread changes. */
  #derived = new Map();

  /**
   * One value computed from a thread's newest n events, remembered until the
   * thread changes. The digest asks this of every thread on the machine; going
   * through #open for each pushed the threads agents were actively writing to
   * out of the parsed cache, so every event they then sent re-read and
   * re-parsed their whole log, and a busy machine sat at full CPU. A log not
   * already open is read here without being cached or compacted.
   */
  derive(id, fn, n = 400, { name = '' } = {}) {
    const log = this.#logs.get(id);
    let stamp = log ? `seq:${log.seq}:${log.first}` : 'none', size = 0;
    if (!log) { try { const st = statSync(this.#file(id)); stamp = fileStamp(st); size = st.size; } catch {} }
    let kept = this.#derived.get(id);
    if (!kept) this.#derived.set(id, kept = new Map());
    const hit = kept.get(fn);
    if (hit?.stamp === stamp) return hit.value;
    // A named value of a closed log also outlives this run of Helm.
    const saves = !log && name && size > SCAN_KEEP_BYTES;
    const saved = saves ? this.#scans.get(id, stamp, name) : null;
    if (saved) { kept.set(fn, { stamp, value: saved }); return saved; }
    let events = log?.events ?? [];
    if (!log && (fn === activeTurnFromEvents || fn === legacyActiveTurnFromEvents) && n === 0) {
      // Live-turn state needs only turn records. Share the restart scan so
      // polling a cold thread never parses its tool output and text deltas.
      // derive() keeps the answer; a scan that was not already cached need
      // not also keep every historical prompt just to remember one turn.
      events = this.glance(id, { cache: false }).turns;
    } else if (!log && stamp !== 'none') {
      const lines = lastLines(this.#file(id), n);
      events = [];
      for (const line of lines) { try { events.push(JSON.parse(line)); } catch { /* a torn last line */ } }
    }
    const value = fn(n > 0 && events.length > n ? events.slice(-n) : events);
    kept.set(fn, { stamp, value });
    if (saves) this.#scans.set(id, stamp, value, name);
    return value;
  }

  /**
   * What a restart asks of a thread nobody is looking at: its last seq, its
   * turn events and its unanswered questions. Only those lines are parsed,
   * and only they are kept, until the file changes. Opening every thread
   * whole on start held a laptop with hundreds of them at full CPU, and the
   * session list waited behind it.
   *
   * Unanswered questions stay until their answers arrive, however old they are.
   * Turn events come from the whole file, while `#open` keeps only the older
   * ones the tail still refers to. They differ only in older turns, and an
   * older turn left open is one the restart closes anyway.
   */
  glance(id, { cache = true } = {}) {
    const pick = (turns, seq) => ({ seq, turns, pending: this.pending(id) });
    const log = this.#logs.get(id);
    if (log) return pick(log.events.filter(isTurn), log.seq);
    let stamp = null, size = 0;
    try { const st = statSync(this.#file(id)); stamp = fileStamp(st); size = st.size; } catch { /* no log yet */ }
    const hit = stamp && this.#glanced.get(id);
    if (hit?.stamp === stamp) return pick(hit.turns, hit.seq);
    const saved = size > SCAN_KEEP_BYTES ? this.#scans.get(id, stamp) : null;
    if (saved) {
      if (!this.#pending.has(id)) this.#pending.set(id, new Map(saved.pending.map(e => [e.requestId, e])));
      if (cache) this.#glanced.set(id, { stamp, seq: saved.seq, turns: saved.turns });
      return pick(saved.turns, saved.seq);
    }
    let buf = null;
    try { buf = stamp ? readFileSync(this.#file(id)) : null; } catch { /* removed meanwhile */ }
    // Where each non-empty line starts. Searching the bytes and decoding only
    // the lines that matter is most of what makes this cheap.
    const scanned = buf && scanGlancePositions?.(buf);
    const starts = scanned?.starts ?? [];
    for (let at = 0; !scanned && buf && at < buf.length;) {
      const end = buf.indexOf(10, at);
      const stop = end < 0 ? buf.length : end;
      if (stop > at) starts.push(at);
      at = stop + 1;
    }
    if (!starts.length) { const opened = this.#open(id); return pick(opened.events.filter(isTurn), opened.seq); }
    const line = (i) => {
      const end = buf.indexOf(10, starts[i]);
      return JSON.parse(buf.toString('utf8', starts[i], end < 0 ? buf.length : end));
    };
    let seq = 0;
    for (let i = starts.length - 1; i >= 0 && !seq; i--) {
      try { seq = line(i).seq ?? 0; } catch { /* a torn last line after a crash */ }
    }
    // Inside a JSON string these quotes are escaped, so a hit is a field.
    let hits = scanned?.hits;
    if (!hits) {
      const found = new Set();
      for (const needle of ['"type":"turn.', '"type":"permission.']) {
        for (let at = buf.indexOf(needle); at >= 0; at = buf.indexOf(needle, at + needle.length)) {
          const start = buf.lastIndexOf(10, at) + 1;
          let lo = 0, hi = starts.length - 1;
          while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= start) lo = mid; else hi = mid - 1; }
          found.add(lo);
        }
      }
      hits = [...found].sort((a, b) => a - b);
    }
    const turns = [], open = new Map();
    for (const i of hits) {
      let e;
      try { e = line(i); } catch { continue; }
      if (isTurn(e)) turns.push(e);
      else this.#track(open, e);
    }
    if (!this.#pending.has(id)) this.#pending.set(id, open);
    if (cache) this.#glanced.set(id, { stamp, seq, turns });
    if (size > SCAN_KEEP_BYTES) this.#scans.set(id, stamp, { seq, turns, pending: [...open.values()] });
    return pick(turns, seq);
  }

  /** id -> { stamp, seq, turns } from glance(), kept until the file changes. */
  #glanced = new Map();

  last(id) { return this.#logs.get(id)?.seq ?? this.glance(id).seq; }

  /** What a rewrite of this file would keep, or null when it is not worth one. Throws when it cannot read. */
  compactable(id, { minRemoved = MIN_COMPACT } = {}) {
    const events = [];
    for (const line of readFileSync(this.#file(id), 'utf8').split('\n')) {
      if (!line) continue;
      try { events.push(JSON.parse(line)); } catch { return null; }
    }
    const readings = joinLimitRuns(events);
    const pieces = compactEvents(readings.events);
    const removed = readings.removed + pieces.removed;
    return removed < minRemoved ? null : { kept: pieces.events, removed };
  }

  /**
   * Rewrite one chat's file with its finished items joined (compactEvents)
   * and each run of usage readings as its last row (joinLimitRuns).
   * Returns how many rows went. A file with a row it cannot read is left
   * alone. Synchronous, so no append can land between the read and the rename.
   */
  compact(id, { minRemoved = MIN_COMPACT } = {}) {
    this.flushDelta(id);
    const file = this.#file(id);
    let joined;
    try { joined = this.compactable(id, { minRemoved }); } catch { return 0; }
    if (!joined) return 0;
    const stage = `${file}.compact`;
    this.#writeCompact(stage, joined);
    this.#publishCompact(id, stage);
    return joined.removed;
  }

  #writeCompact(stage, { kept }) {
    writeFileSync(stage, kept.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
  }

  /** The worker writes only a private copy. Only the owner of the log can publish it. */
  prepareCompact(id, stage) {
    let joined;
    try { joined = this.compactable(id); } catch { return null; }
    if (!joined) return 0;
    this.#writeCompact(stage, joined);
    return joined.removed;
  }

  #publishCompact(id, stage) {
    renameSync(stage, this.#file(id));
    this.#logs.delete(id); this.#files.delete(id); this.#pending.delete(id); this.#derived.delete(id); this.#glanced.delete(id);
  }

  /**
   * Compact every chat nobody wrote to in the last `idleMs`, one at a time.
   * Live chats wait only for the final rename.
   */
  async compactAll({ idleMs = 10 * 60_000, stopped = () => false } = {}) {
    let names = [];
    try { names = readdirSync(this.dir); } catch { /* no chats yet */ }
    let removed = 0, chats = 0;
    // A worker of its own: a tap on a chat must not wait behind this.
    const checker = new EventLog(this.dir);
    try {
      for (const name of names) {
        if (stopped()) break;
        if (!name.endsWith('.jsonl')) continue;
        const id = name.slice(0, -'.jsonl'.length);
        const stamp = () => { const st = statSync(join(this.dir, name)); return Date.now() - st.mtimeMs < idleMs ? null : fileStamp(st); };
        try {
          const before = stamp();
          // Each start read and parsed every log again, gigabytes on a busy
          // machine. A log found clean stays clean until its file changes.
          if (!before || this.#scans.get(id, before, 'clean')) continue;
          const stage = join(this.dir, `${name}.${randomBytes(8).toString('hex')}.compact`);
          let discard = true;
          try {
            const result = await checker.#readInWorker({ clean: id, stage });
            if (!result) continue;
            if (result.error) throw Object.assign(new Error(result.error), { code: result.code });
            const { count } = result;
            discard = !!count;
            if (stopped()) break;
            // No yield between checking for new messages and replacing the log.
            if (stamp() !== before || this.#deltas.has(id)) continue;
            if (count === 0) this.#scans.set(id, before, { clean: true }, 'clean');
            else if (count > 0) {
              this.#publishCompact(id, stage);
              removed += count;
              chats++;
              discard = false;
            }
          } finally {
            if (discard) rmSync(stage, { force: true });
          }
        } catch (error) { if (error.code !== 'ENOENT') throw error; /* removed meanwhile */ }
        finally { await new Promise(resolve => setImmediate(resolve)); }
      }
    } finally { checker.close(); }
    return { removed, chats };
  }

  /** Publish a new history in one rename; attachments remain for recovery. */
  replace(id, events) {
    this.#dropDelta(id);
    mkdirSync(this.dir, { recursive: true });
    const file = this.#file(id);
    writeFileSync(`${file}.rewind`, events.map(e => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 });
    renameSync(`${file}.rewind`, file);
    this.#logs.delete(id); this.#files.delete(id); this.#pending.delete(id); this.#derived.delete(id); this.#glanced.delete(id);
    this.#open(id);
  }

  rewind(id, history) {
    this.flushDelta(id);
    // The gap also forces older clients that do not know history.reset to
    // reload a fresh window rather than retain discarded cached messages.
    let seq = this.last(id) + 1;
    const kept = history.filter(e => e.type !== 'history.reset');
    const events = [{ type: 'history.reset', seq: ++seq, at: Date.now() }, ...kept.map(({ from: _joined, ...e }) => ({ ...e, seq: ++seq }))];
    this.replace(id, events);
    return events;
  }

  /**
   * Whether the retained log already holds this turn's start.
   *
   * Callers that mint their own turn ids (the code handoff is the one) ask
   * this before delivering: a turn already in the log was already accepted,
   * so asking again is a retry, not a new message.
   */
  hasTurn(id, turnId) {
    return this.#open(id).events.some((e) => e.type === 'turn.start' && e.turnId === turnId);
  }

  /** A queue receipt is provisional until the provider starts the input. */
  inputStartOutcome(id, turnId) {
    const events = this.#open(id).events;
    const done = events.findLast(event => event.turnId === turnId && event.type === 'turn.done');
    const sent = events.findLast(event => event.turnId === turnId && event.type === 'turn.deliver');
    const accepted = events.some(event => event.turnId === turnId && ['turn.accept', 'turn.receipt'].includes(event.type)
      || event.type === 'turn.start' && event.inputId === turnId && !event.tentative);
    return { sent: !!sent && !sent.requeued, accepted,
      refusal: !accepted && done?.startRefused ? done.error : undefined,
      queued: !done && !accepted && events.some(event => event.type === 'turn.start' && event.turnId === turnId && event.queued) };
  }

  applyQueuedInputEdit(id, turnId, request) {
    const events = this.#open(id).events;
    const edit = events.findLast(event => event.type === 'turn.edit' && event.turnId === turnId);
    if (!edit) return request;
    const images = events.findLast(event => event.type === 'turn.edit' && event.turnId === turnId && event.attachments)?.attachments;
    if (!images) return { ...request, data: edit.text };
    const attachments = images.map(image => ({ filename: image.filename, mime: image.mime,
      data: image.data ?? (image.ref ? this.attachment(id, image.ref) : null) }));
    if (attachments.some(image => !image.data)) throw new Error('A saved picture is missing. Add it again before sending.');
    const files = (request.attachments ?? []).filter(a => a && !String(a.mime ?? '').toLowerCase().startsWith('image/'));
    return { ...request, data: edit.text, attachments: [...files, ...attachments] };
  }

  /**
   * What the log says about one turn id:
   * null (never seen), 'open', 'done', 'failed' or 'removed'.
   *
   * A retried operation needs more than existence: a turn.start that was
   * withdrawn or failed is a turn that never reached the agent, and only a
   * turn still in flight or finished may dedupe into a no-op.
   * Receipt callers also distinguish 'unconfirmed' from an accepted turn.
   */
  turnState(id, turnId, { confirmDelivery = false } = {}) {
    const events = this.#open(id).events;
    const start = events.find((e) => e.type === 'turn.start' && e.turnId === turnId);
    if (!start) return null;
    const later = (type) => events.find(
      (e) => e.type === type && e.turnId === turnId && e.seq > start.seq,
    );
    if (confirmDelivery && later('turn.receipt')) return 'done';
    if (later('turn.remove')) return 'removed';
    const done = later('turn.done');
    if (confirmDelivery) {
      const sent = events.findLast(e => e.type === 'turn.deliver' && e.turnId === turnId && e.seq > start.seq);
      const uncertain = done?.deliveryUncertain || done?.error === 'Helm could not confirm delivery. Check the agent\'s work before sending this again.';
      if (uncertain || done?.status === 'interrupted' || done?.status === 'ok') return 'unconfirmed';
      if (done?.status === 'error') return 'failed';
      return sent && !sent.requeued ? 'unconfirmed' : 'queued';
    }
    if (done) return done.status === 'error' ? 'failed' : 'done';
    return 'open';
  }

  /**
   * Permission requests nobody has answered yet. Derived from the log rather
   * than kept separately so that it is right after a restart too - a prompt
   * the agent is still holding open must not vanish from the phone.
   */
  pending(id) {
    if (!this.#pending.has(id)) this.glance(id);
    return [...this.#pending.get(id).values()];
  }

  /** What the file looks like now, to know later if it changed. Null without one. */
  stamp(id) {
    this.flushDelta(id);
    try { const st = statSync(this.#file(id)); return `${st.size}:${st.mtimeMs}`; } catch { return null; }
  }

  /** The caller knows that nothing is open in this log, so nobody has to read it to ask. */
  trustFinished(id) { if (!this.#pending.has(id)) this.#pending.set(id, new Map()); }

  /** The turn still running, if the log ends without its turn.done. */
  openTurn(id) {
    const events = this.#open(id).events;
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i].type === 'turn.done') return null;
      if (events[i].type === 'turn.start') return events[i];
    }
    return null;
  }

  /**
   * The agent's live turn, even when unsent queued messages follow it.
   *
   * The session list and the native thread check ask this of every thread
   * every few seconds; opening each log for it pushed the threads agents were
   * writing to out of the parsed cache, so a laptop with hundreds of threads
   * sat at full CPU re-reading them.
   */
  activeTurn(id) { return this.derive(id, this.legacyDelivery?.(id) !== false ? legacyActiveTurnFromEvents : activeTurnFromEvents, 0); }

  /**
   * Start a log over from empty without reusing its numbers: a client holding
   * the old copy sees its history jump and reloads it whole.
   */
  restart(id) {
    const seq = this.#open(id).seq;
    this.remove(id);
    const log = this.#open(id);
    log.seq = seq;
    log.first = log.diskFirst = seq + 1;
  }

  #dropDelta(id) {
    clearTimeout(this.#deltas.get(id)?.timer);
    this.#deltas.delete(id);
  }

  remove(id) {
    this.#dropDelta(id);
    this.#logs.delete(id);
    this.#files.delete(id);
    this.#derived.delete(id);
    this.#glanced.delete(id);
    this.#pending.delete(id);
    this.#scans.remove(id);
    rmSync(this.#file(id), { force: true });
    rmSync(this.#attDir(id), { force: true, recursive: true });
  }
}

/**
 * Local command replies and queued tickets never own a provider's active turn.
 *
 * A provider runs one turn at a time, so only its newest turn can still be
 * running. Older ones it never closed were superseded: Claude echoes each
 * message handed over mid-run as a turn of its own and closes only the last,
 * and reviving one of those after a restart showed a finished chat as busy.
 */
export function activeTurnFromEvents(events) {
  const closed = new Set(events.filter((e) => ['turn.done', 'turn.remove', 'turn.accept', 'turn.receipt'].includes(e.type)).map((e) => e.turnId));
  const writes = new Map(events.filter(e => ['turn.deliver', 'turn.accept', 'turn.receipt'].includes(e.type))
    .map(e => [e.turnId, !e.requeued]));
  const canBeActive = e => (!e.tentative || !e.inputId || writes.get(e.inputId)) && (!e.messageId || writes.get(e.turnId));
  const real = events.filter((e) => e.type === 'turn.start' && !String(e.turnId).startsWith('local-') && canBeActive(e));
  const latest = real.findLast((e) => !e.local && e.queued !== true);
  if (latest && !closed.has(latest.turnId)) return latest;
  return [...events].reverse().find((e) => {
    if (e.type !== 'turn.start' || e.local || closed.has(e.turnId) || e.queued === true || !canBeActive(e)) return false;
    if (latest && latest.seq > e.seq) return false;
    return !real.some(echo => echo.seq > e.seq && echo.inputId === e.turnId);
  }) ?? null;
}

/** Previous queue rules for logs that have no live numbered send. */
export function legacyActiveTurnFromEvents(events) {
  const closed = new Set(events.filter(e => ['turn.done', 'turn.remove', 'turn.accept'].includes(e.type)).map(e => e.turnId));
  const real = events.filter(e => e.type === 'turn.start' && !String(e.turnId).startsWith('local-'));
  const latest = real.findLast(e => !e.local && e.queued !== true);
  if (latest && !closed.has(latest.turnId)) return latest;
  return [...events].reverse().find(e => {
    if (e.type !== 'turn.start' || e.local || closed.has(e.turnId) || e.queued === true) return false;
    if (latest && latest.seq > e.seq) return false;
    const text = (e.text ?? '').trim();
    return !real.some(echo => echo.seq > e.seq && (
      e.numbered ? echo.inputId === e.turnId
        : (echo.text ?? '').trim() === text || text && (echo.text ?? '').trim().startsWith(text + '\n')
    ));
  }) ?? null;
}
