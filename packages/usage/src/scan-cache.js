// Incremental, persistent rollups of append-only JSONL session logs.
//
// The scanners used to keep a `Map(path -> {mtimeMs, size, daily, models})`
// in memory and nothing else, which cost three things:
//
//   - a restart threw the expensive tier away and kept the cheap one. The
//     aggregate (34KB) was written to disk; the parse work behind it (1.8GB
//     of Codex rollouts, 8-16s) was not, so every service restart rebuilt it.
//   - a file that grew by one line was re-read whole. These logs are appended
//     to while you work, so the active session is exactly the file that keeps
//     invalidating: 802ms to re-read 62MB, against 3ms to read its tail.
//   - the cached rollup held *dollars*, computed at parse time. Editing a rate
//     table therefore left every unchanged file reporting the old cost, and an
//     archived session's mtime never changes again - so "forever".
//
// This module fixes all three: rollups are keyed by (date, model) and hold
// raw token counts, priced at read time; a file is re-read only from the byte
// where the last scan stopped; and the whole index is written to disk.
//
// Everything here is provider-agnostic. A caller supplies a parser and gets
// back buckets; pricing lives with the caller, which is the point.

import { open, stat, readFile, writeFile, rename } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import * as zlib from 'node:zlib';
import { createReadStream, existsSync } from 'node:fs';

/** A file untouched for this long is treated as immutable and not re-stat'ed. */
export const SEAL_AFTER_MS = 7 * 24 * 60 * 60_000;
/** Read granularity for the incremental tail. */
const CHUNK = 1 << 20;
/**
 * How many recent message ids a parser may carry across an incremental
 * boundary. Claude Code occasionally writes one assistant message twice in a
 * row; the dedupe that catches it only has to look back a few lines, and an
 * unbounded set would put one entry per message on disk forever.
 */
export const DEDUPE_RING = 32;

/**
 * A branched or rewound chat starts as a copy of the first one's messages, in
 * a file of its own. Each file keeps a short key for every message it counted,
 * so the copies are not counted again. Include the hour in case a service
 * reuses one id, except for Codex which rewrites it on a fork.
 */
const MESSAGE_KEY = 10;
const messageKey = (id, date) => createHash('sha256').update(`${id}|${date}`).digest('base64').slice(0, MESSAGE_KEY);
function* messageKeys(ids = '') {
  for (let i = 0; i < ids.length; i += MESSAGE_KEY) yield ids.slice(i, i + MESSAGE_KEY);
}

/**
 * The counters every provider is folded into. All summable: a bucket is a
 * running total, so anything that is not a number belongs in the key.
 */
// cacheWrite1h is the part of cacheWrite that went into a 1-hour cache (2x
// input rather than 1.25x); it is inside cacheWrite, not beside it.
// billedUsd is the cost the CLI itself wrote down (Pi and OMP do), carried
// like OpenCode's; a bucket from an older index simply has none.
export const FIELDS = ['input', 'output', 'cacheWrite', 'cacheWrite1h', 'cacheRead', 'reasoning', 'total', 'turns', 'billedUsd'];

export const blankTokens = () => ({
  input: 0, output: 0, cacheWrite: 0, cacheWrite1h: 0, cacheRead: 0, reasoning: 0, total: 0, turns: 0, billedUsd: 0,
});

/**
 * A bucket's identity: when, which model, and which folder the work was in.
 *
 * Kept as one delimited string because it is a Map key and a JSON object key
 * on disk. Project is last so a caller that does not care can split it off.
 */
export const bucketKey = ({ date, model, project = '' }) => `${date}|${model}|${project}`;

export const splitKey = (key) => {
  const a = key.indexOf('|');
  const b = key.indexOf('|', a + 1);
  return b === -1
    ? { date: key.slice(0, a), model: key.slice(a + 1), project: '' }
    : { date: key.slice(0, a), model: key.slice(a + 1, b), project: key.slice(b + 1) };
};

// A rewrite in place can grow the file without changing its inode. Check
// the seam before adding a tail. Never save transcript text in the index.
const SEAM = 256;
const fingerprint = bytes => createHash('sha256').update(bytes).digest('base64');

/**
 * Read complete lines from `startByte` to the end of the file.
 *
 * Returns the offset *after the last complete newline*, never the file size:
 * a log being appended to right now can be stat'ed mid-line, and recording
 * the size would skip past the torn remainder and lose that record forever.
 * The partial tail is simply left for the next pass. `onLine` gets each line
 * and the byte where it starts.
 */
export async function foldLinesFrom(filePath, startByte, onLine, previous, strict = false) {
  if (filePath.endsWith('.jsonl.zst')) {
    const decoder = zlib.createZstdDecompress({ chunkSize: CHUNK });
    const source = createReadStream(filePath);
    source.on('error', err => decoder.destroy(err));
    let carry = Buffer.alloc(0), consumed = 0;
    try {
      for await (const chunk of source.pipe(decoder)) {
        const data = carry.length ? Buffer.concat([carry, chunk]) : chunk;
        let from = 0, nl;
        while ((nl = data.indexOf(10, from)) !== -1) {
          if (nl > from) onLine(data.toString('utf8', from, nl), consumed);
          consumed += nl - from + 1;
          from = nl + 1;
        }
        carry = data.subarray(from);
      }
    } finally { source.destroy(); }
    return { consumed, size: source.bytesRead, read: source.bytesRead };
  }
  let fh;
  try { fh = await open(filePath, 'r'); } catch (err) { if (strict) throw err; return { consumed: startByte, size: 0, read: 0 }; }
  try {
    const { size } = await fh.stat();
    if (startByte >= size) return { consumed: startByte, size, read: 0 };
    const buf = Buffer.allocUnsafe(CHUNK);
    let tail = Buffer.alloc(0);
    if (previous) {
      const len = Math.min(SEAM, startByte);
      const { bytesRead } = await fh.read(buf, 0, len, startByte - len);
      if (bytesRead !== len || fingerprint(buf.subarray(0, len)) !== previous) return { rewritten: true };
      tail = Buffer.from(buf.subarray(0, len));
    }
    let pos = startByte;
    let carry = Buffer.alloc(0);
    while (pos < size) {
      const { bytesRead } = await fh.read(buf, 0, Math.min(CHUNK, size - pos), pos);
      if (!bytesRead) break;
      pos += bytesRead;
      const data = carry.length
        ? Buffer.concat([carry, buf.subarray(0, bytesRead)])
        : Buffer.from(buf.subarray(0, bytesRead));
      let from = 0;
      let nl;
      while ((nl = data.indexOf(0x0a, from)) !== -1) {
        if (nl > from) onLine(data.subarray(from, nl).toString('utf8'), pos - data.length + from);
        from = nl + 1;
      }
      // Keep only the end of the complete records, even if the last
      // line spans chunks or the file ends halfway through a record.
      if (from >= SEAM) tail = data.subarray(from - SEAM, from);
      else if (from) tail = Buffer.concat([tail, data.subarray(0, from)]).subarray(-SEAM);
      carry = data.subarray(from);
    }
    const consumed = pos - carry.length;
    const boundary = tail.length ? fingerprint(tail) : undefined;
    return { consumed, size, read: pos - startByte, boundary };
  } catch (err) {
    if (strict) throw err;
    return { consumed: startByte, size: 0, read: 0 };
  } finally {
    await fh.close().catch(() => {});
  }
}

/** Fresh counters for one scan, so the UI can say what the cache actually saved. */
export function blankStats() {
  return {
    files: 0, sealed: 0, hits: 0, appended: 0, parsed: 0, dropped: 0,
    bytesRead: 0, bytesSkipped: 0, scanMs: 0,
    dbs: 0, dbHits: 0, dbScans: 0, dbBytesSkipped: 0,
  };
}

export function addStats(a, b) {
  const out = blankStats();
  for (const k of Object.keys(out)) out[k] = (a[k] || 0) + (b[k] || 0);
  return out;
}

/**
 * One provider's file index.
 *
 * `parser` is `{ id, initState(), wants(line), line(parsed, state, add) }`,
 * where `add(dims, tokens, id)` accumulates into the file's buckets (a message
 * with an `id` counts once in one account's files) and
 * `state` survives across incremental reads - which it has to, because a
 * Codex rollout names its model once in a `turn_context` near the top and
 * every `token_count` after it is that model. Parsing only the tail without
 * carrying that forward would attribute the whole session to the default.
 */
const inside = (path, root) => Array.isArray(root) ? root.some(prefix => path.startsWith(prefix)) : path.startsWith(root);

export class FileRollupCache {
  constructor({ id, parser, sealAfterMs = SEAL_AFTER_MS }) {
    this.id = id;
    this.parser = parser;
    this.sealAfterMs = sealAfterMs;
    /**
     * path -> { mtimeMs, size, ino, bytes, buckets, state, ids }, and for a
     * chat moved here: `copied`, the bytes that another machine counts, and
     * `elsewhere`, their buckets.
     */
    this.entries = new Map();
  }

  /** Is this cached entry still the file on disk? */
  #matches(entry, st) {
    return entry
      && entry.mtimeMs === st.mtimeMs
      && entry.size === st.size
      && (entry.ino == null || st.ino == null || entry.ino === st.ino);
  }

  #count(entry, dims, tokens, copied) {
    const key = bucketKey(dims);
    const b = (copied ? entry.elsewhere ??= {} : entry.buckets)[key] ??= blankTokens();
    for (const f of FIELDS) if (tokens[f]) b[f] = (b[f] || 0) + tokens[f];
  }

  /**
   * Count the messages just read, each in one file of this tree only. The
   * oldest file goes first: it is the original, the others hold copies.
   */
  #countOnce(read, root) {
    if (!read.some((item) => item.identified.length)) return;
    const owners = new Map();
    for (const [path, entry] of this.entries) {
      if (root && !inside(path, root)) continue;
      for (const key of messageKeys(entry.ids)) owners.set(key, entry);
    }
    // A restore can put the copy on disk before the original.
    const start = ({ entry, st }) => entry.state?.startedAt || st.birthtimeMs;
    for (const { entry, identified } of read.sort((a, b) => start(a) - start(b))) {
      const mine = [];
      for (const [key, dims, tokens, copied] of identified) {
        const owner = owners.get(key);
        if (owner && owner !== entry) continue;
        if (!owner) { owners.set(key, entry); mine.push(key); }
        this.#count(entry, dims, tokens, copied);
      }
      if (mine.length) entry.ids = (entry.ids ?? '') + mine.join('');
    }
  }

  /**
   * Parse `filePath` from `startByte` into `entry`, in place.
   *
   * A cold read starts at 0 with empty buckets; an append folds onto what is
   * already there. Both go through the same code, so an incremental result
   * cannot drift from a cold one.
   */
  async #read(filePath, entry, startByte, identified) {
    const { parser } = this;
    if (this.id === 'codex') {
      entry.state.source = basename(filePath).replace(/\.zst$/, '');
      entry.state.ordinal ??= 0;
    }
    let copied = false;
    const add = (dims, tokens, id, hour = dims.date) => {
      if (!dims?.date || !dims?.model) return;
      if (id) { identified.push([messageKey(id, hour), dims, tokens, copied]); return; }
      this.#count(entry, dims, tokens, copied);
    };
    const result = await foldLinesFrom(filePath, startByte, (line, at) => {
      if (!parser.wants(line)) return;
      copied = at < (entry.copied ?? 0);
      let d;
      try { d = JSON.parse(line); } catch { return; }
      try { parser.line(d, entry.state, add); } catch { /* one bad record is not a bad file */ }
    }, entry.boundary);
    if (result.rewritten) return result;
    const { consumed, size, read, boundary } = result;
    entry.boundary = boundary;
    // Bound anything the parser carries forward, so state cannot grow without limit.
    if (Array.isArray(entry.state?.seen) && entry.state.seen.length > DEDUPE_RING) {
      entry.state.seen = entry.state.seen.slice(-DEDUPE_RING);
    }
    entry.bytes = consumed;
    return { size, read };
  }

  /**
   * Bring the index up to date for `files` and report what that cost.
   *
   * Three outcomes per file, and the whole point of the module is how often
   * the first two happen: sealed (unchanged, and untouched for long enough
   * that it is probably done), hit (unchanged), appended (read from `bytes` on), parsed (new,
   * or changed in a way that is not an append - a rewrite, a truncation).
   *
   * Two escape hatches, because "I do not believe these numbers" has two
   * different causes. `force` re-stats everything, seal included, and still
   * skips what has genuinely not changed - that is the cheap one, and the one
   * a Rescan button wants. `rebuild` distrusts the cache key itself and
   * re-reads every byte; it is the only thing that can fix an entry whose
   * (mtime, size, ino) lied, and it costs a cold scan.
   *
   * `copied(path)` gives the bytes at the start of a moved chat that another
   * machine counts (moved-chats.js).
   */
  async scan(files, { force = false, rebuild = false, concurrency = 16, root = null, copied = () => 0 } = {}) {
    if (rebuild) force = true;
    const started = Date.now();
    const stats = blankStats();
    const live = new Set(files);
    const now = Date.now();

    // Evict only inside the tree that was just walked. One index serves every
    // account of a provider - two Codex logins are two roots - so treating the
    // file list as the whole universe would have each account delete the
    // others' entries on its way past, and the last one to scan would be the
    // only one left in the fold.
    //
    // A file that is really gone keeps its buckets, marked `gone`. Claude Code
    // deletes transcripts after 30 days, and dropping their counts made "All"
    // only ever cover the last month: 23B tokens on one machine showed as the
    // 30-day share. The entry stays under its path, so a file that comes back
    // replaces it rather than being counted twice.
    for (const [known, entry] of [...this.entries]) {
      if (live.has(known) || entry.gone) continue;
      if (root && !inside(known, root)) continue;
      let missing = false;
      try { await stat(known); } catch (e) { missing = e?.code === 'ENOENT'; }
      if (missing) {
        entry.gone = true;
        entry.state = null;
      } else {
        this.entries.delete(known);
      }
      stats.dropped++;
    }

    const work = [];
    for (const filePath of files) {
      stats.files++;
      const entry = this.entries.get(filePath);
      const from = copied(filePath);
      const current = entry && entry.version === this.parser.version && !entry.gone && (entry.copied ?? 0) === from;
      // Sealed files are still stat'ed. Skipping that was the point of the
      // seal, but a thread resumed after a week appends to the file it was
      // sealed in, and the cached mtime it was judged by never moves - so
      // every turn of a resumed conversation went uncounted. A stat is ~40µs;
      // a thousand files cost 40ms.
      let st;
      try { st = await stat(filePath); } catch { continue; }
      if (!rebuild && current && this.#matches(entry, st)) {
        if (entry.sealed) stats.sealed++;
        else stats.hits++;
        stats.bytesSkipped += st.size;
        if (now - st.mtimeMs > this.sealAfterMs) entry.sealed = true;
        continue;
      }
      // Grown in place with everything we already read still intact: read the
      // tail only. Anything else (shrunk, replaced, first sight) starts over.
      const appended = !rebuild && current && entry.boundary && st.size > entry.size && entry.ino === st.ino && entry.bytes <= st.size;
      work.push({ filePath, st, appended: !!appended, from });
    }

    const read = [];
    let i = 0;
    const worker = async () => {
      while (i < work.length && !this.stopped) {
        const item = work[i++];
        if (!item) break;
        const { filePath, st, appended, from } = item;
        let entry = this.entries.get(filePath);
        const start = appended ? entry.bytes : 0;
        let identified = [];
        let result = appended && await this.#read(filePath, entry, start, identified);
        if (!result || result.rewritten) {
          entry = { buckets: {}, bytes: 0, state: this.parser.initState(), version: this.parser.version, ...(from ? { copied: from } : {}) };
          identified = [];
          try { result = await this.#read(filePath, entry, 0, identified); }
          catch (err) {
            if (!filePath.endsWith('.jsonl.zst')) throw err;
            continue; // compressed file still being written, retry on the next scan
          }
          stats.parsed++;
        } else {
          stats.appended++;
          stats.bytesSkipped += start;
        }
        entry.mtimeMs = st.mtimeMs;
        entry.size = st.size;
        entry.ino = st.ino;
        entry.sealed = now - st.mtimeMs > this.sealAfterMs;
        stats.bytesRead += result.read;
        this.entries.set(filePath, entry);
        read.push({ st, entry, identified });
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, work.length) || 1 }, worker));
    this.#countOnce(read, root);

    stats.scanMs = Date.now() - started;
    return stats;
  }

  /**
   * Buckets summed into one `date|model -> tokens` map.
   *
   * `files` scopes the fold to one account's tree; without it the answer would
   * carry every account sharing this index. `root` adds that tree's deleted
   * files, which are no longer in any listing. `elsewhere` adds what a moved
   * chat brought along and another machine counts.
   */
  fold(files = null, root = null, { elsewhere = false } = {}) {
    const out = new Map();
    const pick = files ? files.map((f) => this.entries.get(f)).filter(Boolean) : [...this.entries.values()];
    if (files && root) {
      for (const [p, e] of this.entries) if (e.gone && inside(p, root)) pick.push(e);
    }
    for (const entry of pick) {
      for (const [key, b] of [...Object.entries(entry.buckets), ...(elsewhere ? Object.entries(entry.elsewhere ?? {}) : [])]) {
        let cur = out.get(key);
        if (!cur) out.set(key, (cur = blankTokens()));
        for (const f of FIELDS) cur[f] += b[f] || 0;
      }
    }
    return out;
  }

  /** Whatever the parsers carried, for callers that need more than tokens. */
  states(files = null) {
    const pick = files ? files.map((f) => this.entries.get(f)).filter(Boolean) : [...this.entries.values()];
    return pick.map((e) => e.state).filter(Boolean);
  }

  toJSON() {
    const files = {};
    for (const [p, e] of this.entries) {
      files[p] = {
        m: e.mtimeMs, s: e.size, i: e.ino, b: e.bytes, k: e.sealed ? 1 : 0,
        h: e.boundary, v: e.version, u: e.buckets, t: e.state, ...(e.ids ? { q: e.ids } : {}), ...(e.gone ? { g: 1 } : {}),
        ...(e.copied ? { c: e.copied, o: e.elsewhere } : {}),
      };
    }
    return { id: this.id, files };
  }

  loadJSON(data) {
    if (!data || data.id !== this.id || !data.files) return false;
    this.entries.clear();
    for (const [p, e] of Object.entries(data.files)) {
      this.entries.set(p, {
        mtimeMs: e.m, size: e.s, ino: e.i, bytes: e.b, sealed: !!e.k,
        boundary: e.h, version: e.v, buckets: e.u || {}, state: e.t || this.parser.initState(), ids: e.q, gone: !!e.g,
        ...(e.c ? { copied: e.c, elsewhere: e.o } : {}),
      });
    }
    return true;
  }
}


/**
 * A whole scan result, kept until the files behind it change.
 *
 * The JSONL scanners can read just the bytes that were appended; a SQLite
 * database gives no such seam - the rows that matter are spread through a
 * 1GB file and the aggregation joins across tables. But the question "has
 * this database changed at all since I last read it?" is one stat call, and
 * the answer is usually no: a provider you are not using right now costs a
 * full table scan on every pass for a number that cannot have moved.
 *
 * So: signature the files, and recompute only when the signature moves. When
 * it does move, recompute the whole thing - correctness over cleverness, and
 * the expensive case is the one where you are actively using that agent.
 *
 * The -wal and -shm siblings are part of the signature. In WAL mode a write
 * lands in the -wal file and the main database's mtime does not move at all,
 * so watching it alone would serve a stale answer for as long as the WAL went
 * uncheckpointed - which for a busy database is a long time.
 */
export class ResultCache {
  constructor({ id, version = 1 }) {
    this.id = id;
    this.version = version;
    /** key -> { sig, value } */
    this.entries = new Map();
  }

  static async signature(paths) {
    const parts = [];
    for (const p of paths) {
      try {
        const st = await stat(p);
        parts.push(`${p}:${st.mtimeMs}:${st.size}:${st.ino}`);
      } catch {
        parts.push(`${p}:-`);
      }
    }
    return parts.join('|');
  }

  /** The cached value when the files are untouched, else a miss plus the new signature. */
  async lookup(key, paths, { force = false } = {}) {
    const sig = await ResultCache.signature(paths);
    const hit = this.entries.get(key);
    if (!force && hit && hit.sig === sig) return { hit: true, sig, value: hit.value };
    return { hit: false, sig, value: null };
  }

  store(key, sig, value) {
    this.entries.set(key, { sig, value, at: Date.now() });
  }

  toJSON() {
    return { id: this.id, version: this.version, entries: Object.fromEntries(this.entries) };
  }

  loadJSON(data) {
    if (!data || data.id !== this.id || (data.version ?? 1) !== this.version || !data.entries) return false;
    this.entries.clear();
    for (const [k, v] of Object.entries(data.entries)) {
      if (v && typeof v.sig === 'string') this.entries.set(k, v);
    }
    return true;
  }
}

/**
 * The whole index, one file on disk.
 *
 * Written through a temporary name so a crash mid-write cannot leave a
 * half-parsed index behind; a version stamp retires the format outright when
 * it changes, because a wrong bucket is worse than a cold scan.
 */
// 2: Claude lines sharing a message id credit their growth, Codex skips
// repeated token_counts - buckets built by 1 are wrong, not just stale.
// 3: buckets per UTC hour, so "today" can end at the asker's midnight.
export const INDEX_VERSION = 3;

export async function loadIndex(file, caches) {
  if (!existsSync(file)) return false;
  try {
    const data = JSON.parse(await readFile(file, 'utf8'));
    if (!data || data.version !== INDEX_VERSION) return false;
    let any = false;
    for (const cache of caches) {
      const section = data.caches?.[cache.id];
      if (section && cache.loadJSON(section)) any = true;
    }
    return any;
  } catch {
    return false;
  }
}

export async function saveIndex(file, caches) {
  const payload = { version: INDEX_VERSION, savedAt: new Date().toISOString(), caches: {} };
  for (const cache of caches) payload.caches[cache.id] = cache.toJSON();
  // Unique per save, not per process: two saves in flight shared one temp
  // file, and a rename could publish the other one's half-written bytes.
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(payload), 'utf8');
    await rename(tmp, file);
    return true;
  } catch {
    return false;
  }
}

