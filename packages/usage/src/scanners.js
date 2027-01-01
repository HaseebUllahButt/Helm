import { join, sep } from 'node:path';
import { readdir, stat } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { helperUsageDir } from './codex-helpers.js';
import { FileRollupCache, ResultCache, blankStats, bucketKey } from './scan-cache.js';
import { copiedBytes, movedChats } from './moved-chats.js';
import { offThread } from './off-thread.js';
import { ClaudeStatsMemory, estimateMissing } from './claude-stats.js';
import { readAntigravity } from './antigravity.js';

/**
 * Reading what each CLI already wrote about what it spent.
 *
 * Every agent CLI records its own token usage next to its transcripts, and
 * that record is the only complete one: it covers sessions helm never started,
 * it survives the event log being trimmed, and it is per-account because each
 * account is a different home directory. helm already knows where those homes
 * are - `inventory.js` walks the same trees for session titles - so this adds
 * the numbers rather than a new place to find them.
 *
 * Everything here produces the same shape: buckets keyed `date|model` holding
 * raw token counts. Nothing is priced until it is read, so a rate corrected in
 * `pricing.js` reaches an archived session whose file will never change again.
 */

// --------------------------------------------------------------- claude

/**
 * Claude Code writes one JSONL per session under `projects/<slug>/`, and every
 * assistant message carries its own `usage`. Cache creation is split 5m/1h in
 * `cache_creation`; both are cache writes and are counted together.
 */
export const claudeParser = {
  // Re-read existing files once. 2: the older filter skipped spaced JSON.
  // 3: messages copied into a branched chat counted again.
  version: 3,
  initState: () => ({ seen: [] }),
  // A cheap reject before JSON.parse: most lines in a transcript are not
  // assistant turns, and parsing all of them is the bulk of a cold scan.
  wants: (line) => line.includes('"assistant"'),
  line: (d, state, add) => {
    if (d.type !== 'assistant' && d.message?.role !== 'assistant') return;
    const msg = d.message || d;
    const u = msg.usage || d.usage;
    if (!u) return;

    const raw = msg.model || d.model || '';
    if (!raw || raw === '<synthetic>') return;
    const model = raw.replace(/-\d{8}$/, '');

    const rawTs = d.timestamp || msg.timestamp;
    const ts = typeof rawTs === 'number'
      ? new Date(rawTs > 1e12 ? rawTs : rawTs * 1000).toISOString()
      : String(rawTs || '');
    // The UTC hour, not the day: whose midnight ends "today" is the asker's.
    const date = ts.slice(0, 13);
    if (!date) return;

    let input = Number(u.input_tokens ?? u.inputTokens) || 0;
    let output = Number(u.output_tokens ?? u.outputTokens) || 0;
    let cacheWrite = Number(u.cache_creation_input_tokens ?? u.cacheCreationTokens) || 0;
    let cacheRead = Number(u.cache_read_input_tokens ?? u.cacheReadTokens) || 0;
    // The 1-hour share of the writes bills at 2x input, not 1.25x.
    let cacheWrite1h = Math.min(cacheWrite, Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0);
    let turns = 1;

    // Claude Code writes one message across several lines sharing an id,
    // and the output count grows as it goes (8, then 420). Keeping the first
    // line undercounted output; keeping each would count the input again per
    // line. So: what each id has already been credited with, and only the
    // growth past it. The ring only has to look back a few lines, and it is
    // bounded so an index entry cannot grow with the transcript.
    const id = msg.id || d.requestId || d.uuid;
    if (id) {
      const prev = state.seen.find((e) => (Array.isArray(e) ? e[0] : e) === id);
      // A bare id is a ring entry from before this counted anything.
      if (typeof prev === 'string') return;
      const now = [input, output, cacheWrite, cacheRead, cacheWrite1h];
      if (prev) {
        const was = prev[1];
        [input, output, cacheWrite, cacheRead, cacheWrite1h] = now.map((n, i) => Math.max(0, n - (was[i] ?? 0)));
        prev[1] = now.map((n, i) => Math.max(n, was[i] ?? 0));
        if (!(input || output || cacheWrite || cacheRead)) return;
        turns = 0;
      } else {
        state.seen.push([id, now]);
      }
    }
    // The folder is part of the bucket's identity, so a machine can break its
    // spend down by project without a second pass over the transcripts.
    add({ date, model, project: d.cwd || '' }, {
      input, output, cacheWrite, cacheWrite1h, cacheRead,
      total: input + output + cacheWrite + cacheRead,
      turns,
    }, id);
  },
};

// ---------------------------------------------------------------- codex

/**
 * Codex writes one rollout per session. `token_count` events carry both a
 * running total and the last turn's usage; the per-turn figure is what adds up
 * without double counting. The model is named once in a `turn_context` near
 * the top, which is why parser state has to survive an incremental read.
 */
export const codexParser = {
  version: 2,
  initState: () => ({ model: null, cwd: null, ordinal: 0 }),
  wants: (line) => line.includes('"token_count"') || line.includes('"turn_context"') || line.includes('"task_started"'),
  line: (d, state, add) => {
    const p = d.payload || {};
    // A fork rewrites event times but keeps turn IDs. Several calls can
    // share a turn, even across incremental reads of the same file.
    if (p.type === 'task_started' || (p.turn_id && p.turn_id !== state.turn)) {
      state.turn = p.turn_id;
      state.call = 0;
    }
    if (d.type === 'turn_context' || p.type === 'turn_context') {
      if (p.model) state.model = p.model;
      if (p.cwd) state.cwd = p.cwd;
      return;
    }
    if (p.type !== 'token_count') return;

    const date = String(d.timestamp || '').slice(0, 13);
    if (!date) return;

    // Codex sometimes writes the same token_count twice with the running
    // total unchanged; the second one is not another turn.
    const running = Number((p.info || {}).total_token_usage?.total_tokens) || null;
    if (running && running === state.lastTotal) return;
    if (running) state.lastTotal = running;

    const u = (p.info || {}).last_token_usage || {};
    const cacheRead = Number(u.cached_input_tokens) || 0;
    const input = Math.max(0, (Number(u.input_tokens) || 0) - cacheRead);
    const output = Number(u.output_tokens) || 0;
    const reasoning = Number(u.reasoning_output_tokens) || 0;
    const total = Number(u.total_tokens) || (input + cacheRead + output);
    if (!(input || output || cacheRead)) return;
    state.startedAt ??= Date.parse(d.timestamp);
    const id = state.turn ? `${state.turn}:${++state.call}` : `legacy:${state.source}:${d.timestamp}:${running ?? ++state.ordinal}`;
    add({ date, model: state.model || 'gpt-5.6-luna', project: state.cwd || '' }, {
      input, output, cacheRead, reasoning, total, turns: 1,
    }, id, '');
  },
};

// ------------------------------------------------------------ pi / omp

/**
 * Pi (and OMP, which writes the same file) keeps one JSONL per session under
 * `sessions/<dash-cwd>/`. The first line names the folder; every assistant
 * `message` carries `usage` with fresh input apart from cached, and the cost
 * Pi priced itself. A model Helm has no rate for - a free one included - is
 * then still priced, from Pi's own figure.
 */
export const piParser = {
  version: 2,
  initState: () => ({ cwd: null }),
  wants: (line) => line.includes('"usage"') || line.includes('"type":"session"'),
  line: (d, state, add) => {
    if (d.type === 'session') {
      if (d.cwd) state.cwd = d.cwd;
      state.startedAt = Date.parse(d.timestamp);
      return;
    }
    const msg = d.message;
    if (d.type !== 'message' || msg?.role !== 'assistant' || !msg.usage) return;
    const u = msg.usage;
    const input = Number(u.input) || 0;
    const output = Number(u.output) || 0;
    const cacheRead = Number(u.cacheRead) || 0;
    const cacheWrite = Number(u.cacheWrite) || 0;
    // A failed call (429, overload) is written with all zeros.
    if (!(input || output || cacheRead || cacheWrite)) return;
    const raw = d.timestamp || msg.timestamp;
    const ts = typeof raw === 'number' ? new Date(raw > 1e12 ? raw : raw * 1000).toISOString() : String(raw || '');
    const date = ts.slice(0, 13);
    if (!date || !msg.model) return;
    add({ date, model: msg.model, project: state.cwd || '' }, {
      input, output, cacheRead, cacheWrite,
      total: Number(u.totalTokens) || input + output + cacheRead + cacheWrite,
      turns: 1,
      billedUsd: Number(u.cost?.total) || 0,
    }, d.id && `${d.id}:${ts}`);
  },
};

// --------------------------------------------------------------- walking

/** Every `.jsonl` under a root, depth-first. */
async function jsonlUnder(root, compressed = false) {
  const out = [];
  async function walk(dir, depth = 0) {
    if (depth > 8) return;
    let entries;
    try { entries = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) await walk(full, depth + 1);
      else if (e.isFile() && (e.name.endsWith('.jsonl') || compressed && e.name.endsWith('.jsonl.zst'))) out.push(full);
    }
  }
  await walk(root);
  return out;
}

// -------------------------------------------------------------- sqlite

/**
 * OpenCode and Devin keep databases rather than logs, so there is no seam to
 * resume from - but "has this changed at all?" is one stat, and for an agent
 * you are not using the answer is no. The signature watches the database and
 * its `-wal`, never `-shm`: opening a database read-only rewrites `-shm`, so
 * watching it would make every scan dirty the file it was watching.
 */
const dbFiles = (dbPath) => [dbPath, `${dbPath}-wal`];

// Raise it when a reader below changes: a result that an older one saved is
// then read again, also from a database that did not change.
const DB_VERSION = 4;

/** Read a database, and let a failed read fail: an empty answer would be saved as "nothing used". */
function withDatabase(dbPath, read) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return read(db); } finally { db.close(); }
}

const hasTable = (db, name) => !!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?`).get(name);

const COUNTS = ['input', 'output', 'reasoning', 'cacheRead', 'cacheWrite', 'cost'];
const COST = COUNTS.indexOf('cost');
/** How OpenCode names each count in the row of a chat, and in the JSON of a reply. */
const CHAT_COLUMNS = { input: 'tokens_input', output: 'tokens_output', reasoning: 'tokens_reasoning', cacheRead: 'tokens_cache_read', cacheWrite: 'tokens_cache_write', cost: 'cost' };
const REPLY_FIELDS = { input: 'tokens.input', output: 'tokens.output', reasoning: 'tokens.reasoning', cacheRead: 'tokens.cache.read', cacheWrite: 'tokens.cache.write', cost: 'cost' };

/**
 * A chat's row holds its running total, with no word on when it was spent;
 * each reply has its own time, model and counts. So the total is handed out to
 * the replies, newest first: a fork holds copies of older replies that are not
 * in its own total. What no reply explains (the title, a deleted reply) stays
 * on the hour the chat was made, as does a chat with no replies.
 *
 * The replies fill gigabytes, so only a chat that changed since `previous` is
 * read again. The answer is `{ chats: { id: { sig, parts } } }`, where each
 * part is [bucket key, ...COUNTS, turns].
 */
const opencodeChats = (dbPath, engine, previous) => withDatabase(dbPath, (db) => {
  const modern = engine === 'opencode2';
  const table = modern ? 'session_v2' : 'session', replies = modern ? 'session_message' : 'message';
  if (!hasTable(db, table)) return { chats: {} };
  const columnsOf = (name) => new Set(db.prepare(`PRAGMA table_info(${name})`).all().map((c) => c.name));
  const columns = columnsOf(table);
  const column = (name) => columns.has(name) ? `s.${name}` : 'NULL';
  // OpenCode 2 copies the chats of OpenCode 1 and continues them in its own
  // table. A new install has no table from OpenCode 1.
  const old = modern && hasTable(db, 'session') && columnsOf('session');
  // Reasoning may have no column. Any other missing count fails the read.
  const total = (alias, has, k) => k === 'reasoning' && !has.has(CHAT_COLUMNS[k]) ? '0' : `${alias}.${CHAT_COLUMNS[k]}`;
  const chats = db.prepare(`SELECT s.id, ${column('model')} AS model, s.time_created AS at, ${column('time_updated')} AS changed,
      ${COUNTS.map((k) => `${total('s', columns, k)}${old ? ` - COALESCE(${total('o', old, k)}, 0)` : ''} AS ${k}`).join(', ')}
      ${old ? ', o.id AS shared' : ''}
      FROM ${table} s ${old ? 'LEFT JOIN session o ON o.id = s.id' : ''}`).all();
  const repliesOf = hasTable(db, replies) && db.prepare(`SELECT time_created AS at, json_extract(data, '${modern ? '$.model.id' : '$.modelID'}') AS model,
      ${COUNTS.map((k) => `json_extract(data, '$.${REPLY_FIELDS[k]}') AS ${k}`).join(', ')}
      FROM ${replies} WHERE session_id = ? AND json_valid(data) ORDER BY time_created DESC`);
  const modelId = (raw) => {
    if (typeof raw !== 'string' || !raw.startsWith('{')) return raw || 'unknown';
    try { return JSON.parse(raw).id ?? 'unknown'; } catch { return 'unknown'; }
  };

  const out = {};
  for (const chat of chats) {
    const left = COUNTS.map((k) => Math.max(0, Number(chat[k]) || 0));
    const used = left.some(Boolean);
    if (chat.shared && !used) continue;
    const sig = [chat.changed, ...left].join('|');
    if (previous?.[chat.id]?.sig === sig) { out[chat.id] = previous[chat.id]; continue; }
    const parts = new Map();
    const count = (raw, model, spent, turns) => {
      const ms = Number(raw) || 0;
      if (!ms) return;
      const key = bucketKey({ date: new Date(ms > 1e12 ? ms : ms * 1000).toISOString().slice(0, 13), model });
      const part = parts.get(key) ?? [...COUNTS, 'turns'].map(() => 0);
      parts.set(key, part.map((n, i) => n + (i < spent.length ? spent[i] : turns)));
    };
    let turns = 0;
    if (used && repliesOf) for (const reply of repliesOf.iterate(chat.id)) {
      const spent = COUNTS.map((k, i) => Math.min(left[i], Math.max(0, Number(reply[k]) || 0)));
      if (!spent.some(Boolean)) continue;
      spent.forEach((n, i) => { left[i] -= n; });
      turns += 1;
      count(reply.at, reply.model || modelId(chat.model), spent, 1);
    }
    // Sums of prices end a hair off the total.
    if (turns && left[COST] < 1e-9) left[COST] = 0;
    if (!turns || left.some(Boolean)) count(chat.at, modelId(chat.model), left, turns ? 0 : 1);
    out[chat.id] = { sig, parts: [...parts].map(([key, part]) => [key, ...part]) };
  }
  return { chats: out };
});

/** What a database read gives, as buckets. */
function databaseBuckets(value) {
  if (!value.chats) return new Map(Object.entries(value));
  const buckets = new Map();
  for (const { parts } of Object.values(value.chats)) {
    for (const [key, input, text, reasoning, cacheRead, cacheWrite, cost, turns] of parts) {
      // OpenCode counts reasoning beside output; Helm, like Codex, counts it inside.
      const output = text + reasoning;
      const b = buckets.get(key) ?? { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0, billedUsd: 0 };
      b.input += input; b.output += output; b.reasoning += reasoning; b.cacheRead += cacheRead; b.cacheWrite += cacheWrite;
      b.total += input + output + cacheRead + cacheWrite;
      b.turns += turns;
      // OpenCode computes its own cost, so it is carried rather than derived.
      b.billedUsd += cost;
      buckets.set(key, b);
    }
  }
  return buckets;
}

/** One agent database, or a list of Antigravity's, read whole; what the worker thread runs. */
export function readDatabase(kind, dbPath, previous) {
  if (kind === 'antigravity') return readAntigravity(dbPath);
  return kind === 'devin' ? devinRows(dbPath) : opencodeChats(dbPath, kind, previous);
}

/**
 * A database read within this long is reused even though its `-wal` moved.
 * The WAL moves on every turn of an agent in use, and Devin's full read is
 * seconds of disk and CPU - a phone opening Usage while Devin worked paid it
 * every time. A rebuild still reads it fresh.
 */
const DB_FRESH_MS = 5 * 60_000;

const devinRows = (dbPath) => withDatabase(dbPath, (db) => {
  const buckets = new Map();
  const seen = new Set();
  if (hasTable(db, 'message_nodes')) {
    const stmt = db.prepare(`
      SELECT m.created_at AS ts,
        json_extract(m.chat_message, '$.metadata.request_id') AS requestId,
        json_extract(m.chat_message, '$.metadata.generation_model') AS model,
        json_extract(m.chat_message, '$.metadata.metrics.input_tokens') AS input,
        json_extract(m.chat_message, '$.metadata.metrics.output_tokens') AS output,
        json_extract(m.chat_message, '$.metadata.metrics.cache_read_tokens') AS cacheRead,
        json_extract(m.chat_message, '$.metadata.metrics.cache_creation_tokens') AS cacheWrite
      FROM message_nodes m
      WHERE json_extract(m.chat_message, '$.metadata.metrics') IS NOT NULL
    `);
    for (const r of stmt.iterate()) {
      // The CLI rewrites an assistant node when its tool calls resolve, storing
      // the same generation under the same request_id twice.
      if (r.requestId) {
        if (seen.has(r.requestId)) continue;
        seen.add(r.requestId);
      }
      let ts = Number(r.ts);
      if (!ts || !Number.isFinite(ts)) continue;
      if (ts > 1e12) ts = Math.floor(ts / 1000);
      const date = new Date(ts * 1000).toISOString().slice(0, 13);
      const key = bucketKey({ date, model: r.model || 'unknown' });
      const b = buckets.get(key) || { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0 };
      b.input += Number(r.input) || 0;
      b.output += Number(r.output) || 0;
      b.cacheRead += Number(r.cacheRead) || 0;
      b.cacheWrite += Number(r.cacheWrite) || 0;
      b.turns += 1;
      b.total = b.input + b.output + b.cacheRead + b.cacheWrite;
      buckets.set(key, b);
    }
  }
  return Object.fromEntries(buckets);
});

// ----------------------------------------------------------- public API

export class Scanners {
  constructor() {
    this.claude = new FileRollupCache({ id: 'claude', parser: claudeParser });
    this.codex = new FileRollupCache({ id: 'codex', parser: codexParser });
    this.pi = new FileRollupCache({ id: 'pi', parser: piParser });
    this.dbs = new ResultCache({ id: 'db', version: DB_VERSION });
    this.claudeStats = new ClaudeStatsMemory();
  }

  /** Every cache this holds, for loading and saving the index as one file. */
  get caches() { return [this.claude, this.codex, this.pi, this.dbs, this.claudeStats]; }

  async scanClaude(home, opts) {
    const root = join(home, 'projects');
    const files = await jsonlUnder(root);
    const moved = movedChats();
    const stats = await this.claude.scan(files, { ...opts, root, copied: (path) => copiedBytes(moved, path) });
    const buckets = this.claude.fold(files, root);
    // Claude's daily totals hold what a moved chat brought along. It is not
    // missing: the machine it came from counts it.
    for (const [key, b] of estimateMissing(this.claude.fold(files, root, { elsewhere: true }), await this.claudeStats.read(home))) buckets.set(key, b);
    return { buckets, stats };
  }

  async scanCodex(home, opts) {
    const moved = movedChats();
    const roots = [join(home, 'sessions'), join(home, 'archived_sessions'), helperUsageDir(home)];
    // All three trees share call IDs. Keep the deleted entries of the old
    // sessions tree in the same fold when Codex archives a rollout.
    const root = roots.map(path => path + sep);
    const files = (await Promise.all(roots.map(path => jsonlUnder(path, true)))).flat();
    const stats = await this.codex.scan(files, { ...opts, root, copied: path => copiedBytes(moved, path.replace(/\.zst$/, '')) });
    return { buckets: this.codex.fold(files, root), stats };
  }

  /** Pi and OMP: same layout and records, one cache keyed by file path. */
  async scanPi(home, opts) {
    const root = join(home, 'sessions');
    const files = await jsonlUnder(root);
    const stats = await this.pi.scan(files, { ...opts, root });
    return { buckets: this.pi.fold(files, root), stats };
  }

  async scanDatabase(kind, dbPath, opts = {}) {
    const stats = blankStats();
    stats.dbs++;
    const key = `${kind}:${dbPath}`;
    const { hit, sig, value } = await this.dbs.lookup(key, dbFiles(dbPath), { force: opts.rebuild });
    const recent = !opts.rebuild && this.dbs.entries.get(key);
    if (hit || (recent && Date.now() - (recent.at ?? 0) < DB_FRESH_MS)) {
      stats.dbHits++;
      try { stats.dbBytesSkipped += (await stat(dbPath)).size; } catch { /* gone */ }
      return { buckets: databaseBuckets(hit ? value : recent.value), stats };
    }
    let fresh;
    try { fresh = await offThread(import.meta.url, 'readDatabase', [kind, dbPath, opts.rebuild ? undefined : this.dbs.entries.get(key)?.value.chats]); }
    catch (error) {
      // Keep the last good numbers, and read again once they are no longer fresh.
      const last = this.dbs.entries.get(key);
      if (!last) throw error;
      this.dbs.store(key, 'failed', last.value);
      return { buckets: databaseBuckets(last.value), stats };
    }
    this.dbs.store(key, sig, fresh);
    stats.dbScans++;
    return { buckets: databaseBuckets(fresh), stats };
  }

  /** Antigravity keeps a database per chat. Those that changed are read in one go. */
  async scanAntigravity(dir, opts = {}) {
    const stats = blankStats(), changed = [], prefix = `antigravity:${dir}${sep}`;
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.db')) continue;
      stats.dbs++;
      const path = join(dir, name), key = prefix + name;
      const { hit, sig } = await this.dbs.lookup(key, dbFiles(path), { force: opts.rebuild });
      if (hit || (!opts.rebuild && Date.now() - (this.dbs.entries.get(key)?.at ?? 0) < DB_FRESH_MS)) stats.dbHits++;
      else changed.push({ path, key, sig });
    }
    const read = changed.length ? await offThread(import.meta.url, 'readDatabase', ['antigravity', changed.map((c) => c.path)]) : [];
    changed.forEach(({ key, sig }, i) => {
      if (read[i]) { this.dbs.store(key, sig, read[i]); stats.dbScans++; }
    });
    // From the cache, not the folder: a deleted chat was still paid for.
    const buckets = new Map();
    for (const [key, { value }] of this.dbs.entries) {
      if (!key.startsWith(prefix)) continue;
      for (const [id, b] of Object.entries(value)) {
        const sum = buckets.get(id);
        if (!sum) buckets.set(id, { ...b });
        else for (const k of Object.keys(b)) sum[k] += b[k];
      }
    }
    return { buckets, stats };
  }
}

export { jsonlUnder, dbFiles };
