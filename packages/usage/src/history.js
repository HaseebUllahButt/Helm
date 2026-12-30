import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { chmodSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, truncateSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip, gzipSync } from 'node:zlib';
import { priceBucket } from './pricing.js';

export const identity = (...values) => createHash('sha256').update(JSON.stringify(values)).digest('base64url').slice(0, 24);
const month = time => new Date(time).toISOString().slice(0, 7);
const privateFile = { mode: 0o600, flush: true };
export function save(path, data) {
  writeFileSync(path + '.tmp', JSON.stringify(data), privateFile);
  renameSync(path + '.tmp', path);
}
const months = dir => readdirSync(dir).filter(name => /^\d{4}-\d\d\.jsonl(\.gz)?$/.test(name)).sort();

export async function* facts(dir, since = 0, until = Infinity) {
  if (!existsSync(dir)) return;
  const names = months(dir);
  for (const name of names) {
    if (name.slice(0, 7) < month(since) || (isFinite(until) && name.slice(0, 7) > month(until))) continue;
    if (names.includes(name + '.gz')) continue;
    const file = createReadStream(join(dir, name));
    const input = name.endsWith('.gz') ? file.pipe(createGunzip()) : file;
    if (file !== input) file.on('error', err => input.destroy(err));
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let row;
      try { row = JSON.parse(line); } catch { continue; } // concurrent append
      if (row.time >= since && row.time < until) yield row;
    }
  }
}

// The monthly files are authoritative. This disposable index has a bounded
// page cache. A global ID lookup also catches forks that rewrite the month.
const unpack = data => {
  const [time, ...counts] = JSON.parse(data);
  return { time, ...Object.fromEntries(fields.map((k, i) => [k, counts[i]])) };
};
const length = path => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

// One writer per daemon. Journal one batch before appending it. After a stop,
// replace only its unfinished suffix, even for a partial gzip member.
export class History {
  loaded = new Set();
  queue = Promise.resolve();
  constructor(dir, machine) {
    this.dir = dir;
    this.machine = machine;
    this.pending = join(dir, 'pending');
  }

  async open() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (existsSync(this.pending)) this.finish(JSON.parse(readFileSync(this.pending)));
    await this.compress();
    const index = join(this.dir, 'lookup.sqlite');
    const db = this.db = new DatabaseSync(index);
    chmodSync(index, 0o600);
    db.exec(`PRAGMA cache_size=-4096;
      CREATE TABLE IF NOT EXISTS months (month TEXT PRIMARY KEY, bytes INTEGER);
      CREATE TABLE IF NOT EXISTS ids (id TEXT PRIMARY KEY, month TEXT, counts TEXT) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS by_month ON ids(month);
      CREATE TABLE IF NOT EXISTS readings (window TEXT, time INTEGER, value TEXT, PRIMARY KEY(window,time)) WITHOUT ROWID;`);
    this.find = db.prepare('SELECT counts FROM ids WHERE id=?');
    this.add = db.prepare('INSERT OR IGNORE INTO ids VALUES (?,?,?)');
    this.update = db.prepare('UPDATE ids SET counts=? WHERE id=?');
    this.latest = db.prepare('SELECT value FROM readings WHERE window=? AND time<=? ORDER BY time DESC LIMIT 1');
    this.reading = db.prepare('INSERT OR REPLACE INTO readings VALUES (?,?,?)');
    this.mark = db.prepare('INSERT OR REPLACE INTO months VALUES (?,?)');
    return this;
  }

  async compress() {
    for (const name of months(this.dir)) {
      if (name.endsWith('.gz') || name.slice(0, 7) >= month(Date.now())) continue;
      const path = join(this.dir, name);
      if (!existsSync(path + '.gz')) {
        await pipeline(createReadStream(path), createGzip(), createWriteStream(path + '.tmp', privateFile));
        renameSync(path + '.tmp', path + '.gz');
      }
      rmSync(path);
    }
  }

  finish({ name, offset, data }) {
    const path = join(this.dir, name);
    if (existsSync(path)) truncateSync(path, offset);
    appendFileSync(path, Buffer.from(data, 'base64'), privateFile);
    rmSync(this.pending);
  }

  async load(key) {
    if (this.loaded.has(key)) return;
    const path = join(this.dir, key + '.jsonl');
    const bytes = length(path + '.gz') || length(path);
    if (bytes && this.db.prepare('SELECT bytes FROM months WHERE month=?').get(key)?.bytes !== bytes) {
      // The writer stopped between a file append and its index commit.
      const start = Date.parse(key + '-01T00:00Z');
      const end = new Date(start);
      end.setUTCMonth(end.getUTCMonth() + 1);
      this.db.prepare('DELETE FROM ids WHERE month=?').run(key);
      for await (const row of facts(this.dir, start, +end)) this.remember(row, key);
      this.mark.run(key, bytes);
    }
    this.loaded.add(key);
  }

  remember(row, key) {
    this.add.run(row.id, key, null);
    if (row.engine === 'claude' && ['call', 'growth'].includes(row.kind)) {
      const id = row.call ?? row.id;
      const prior = row.call && this.find.get(id)?.counts;
      const counts = prior ? unpack(prior) : { time: row.time };
      const values = fields.map(k => (counts[k] ?? 0) + (row[k] ?? 0));
      this.update.run(JSON.stringify([counts.time, ...values]), id);
    }
    if (row.kind === 'limit') this.reading.run(JSON.stringify([row.account, row.window]), row.time, JSON.stringify(row.value));
  }

  endScan() {
    this.loaded.clear();
    this.db.exec('PRAGMA shrink_memory');
  }

  append(rows) {
    if (!rows.length) return;
    // Limit readings can arrive while the scan loads a month.
    return this.queue = this.queue.then(async () => {
      this.db.exec('BEGIN');
      try {
        await this.write(rows);
        this.db.exec('COMMIT');
      } catch (err) {
        this.db.exec('ROLLBACK');
        throw err;
      }
    });
  }

  // A failed write aborts this writer. The next worker replays the journal
  // and starts at the previous source cursor.
  async write(rows) {
    const batches = new Map();
    for (let row of rows) {
      // A later Claude line can increase a message after a scan. Keep the
      // original call and append just the new counts, never a second call.
      if (!Number.isFinite(row.time) || row.time <= 0 || row.time > 253402300799999) continue;
      const key = month(row.time);
      if (!this.loaded.has(key)) await this.load(key);
      const known = this.find.get(row.id);
      const seen = known?.counts && unpack(known.counts);
      if (known && !seen) continue;
      if (seen && row.kind === 'call') {
        const delta = {};
        for (const k of fields) delta[k] = Math.max(0, (row[k] ?? 0) - seen[k]);
        delta.total = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
        if (!delta.total) continue;
        row = { ...row, ...delta, time: seen.time, kind: 'growth', call: row.id, id: identity(row.id, fields.map(k => row[k])),
          usd: priceBucket(row.engine, row.model, delta, new Date(seen.time).toISOString().slice(0, 10))?.total ?? null };
      }
      if (row.kind === 'growth' && !this.loaded.has(month(row.time))) await this.load(month(row.time));
      if (row.kind === 'limit') {
        const last = this.latest.get(JSON.stringify([row.account, row.window]), row.time);
        if (last?.value === JSON.stringify(row.value)) continue;
      }
      const target = month(row.time);
      this.remember(row, target);
      if (!batches.has(target)) batches.set(target, []);
      batches.get(target).push(JSON.stringify({ machine: this.machine, ...row }) + '\n');
    }
    for (const [key, lines] of batches) {
      const compressed = key < month(Date.now()) && !existsSync(join(this.dir, key + '.jsonl'));
      const name = key + (compressed ? '.jsonl.gz' : '.jsonl');
      const path = join(this.dir, name);
      const bytes = Buffer.from(lines.join(''));
      const job = { name, offset: existsSync(path) ? statSync(path).size : 0,
        data: (compressed ? gzipSync(bytes) : bytes).toString('base64') };
      save(this.pending, job);
      this.finish(job);
      this.mark.run(key, job.offset + Buffer.byteLength(job.data, 'base64'));
    }
  }
}

export const label = value => typeof value === 'string' && /^[\w.:/@+-]{1,160}$/.test(value) ? value : 'unknown';

const fields = ['input', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'output', 'reasoning', 'total'];

export function callFact(context, key, time, model, counts) {
  const tokens = {};
  for (const field of fields) {
    tokens[field] = Number.isSafeInteger(counts[field]) ? counts[field] : null;
  }
  model = label(model);
  const usd = model === 'unknown' ? null : priceBucket(context.engine, model, tokens, new Date(time).toISOString().slice(0, 10))?.total ?? null;
  return { ...context, kind: 'call', id: identity(context.engine, key), time, model, ...tokens,
    usd, pricing: usd == null ? 'unknown' : 'list' };
}
