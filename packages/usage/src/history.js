import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, truncateSync, appendFileSync } from 'node:fs';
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

// Historical readings can arrive after live readings.
function position(timeline, time) {
  let lo = 0, hi = timeline.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (timeline[mid].time <= time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// One writer per daemon. Journal one batch before appending it. After a stop,
// replace only its unfinished suffix, even for a partial gzip member.
export class History {
  ids = new Set();
  limits = new Map();
  claude = new Map();
  constructor(dir, machine) {
    this.dir = dir;
    this.machine = machine;
    this.pending = join(dir, 'pending');
  }

  async open() {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    if (existsSync(this.pending)) this.finish(JSON.parse(readFileSync(this.pending)));
    await this.compress();
    for await (const row of facts(this.dir)) this.remember(row);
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

  remember(row) {
    this.ids.add(row.id);
    if (row.engine === 'claude' && ['call', 'growth'].includes(row.kind)) {
      const id = row.call ?? row.id;
      const counts = this.claude.get(id) ?? { time: row.time };
      for (const k of fields) counts[k] = (counts[k] ?? 0) + (row[k] ?? 0);
      this.claude.set(id, counts);
    }
    if (row.kind === 'limit') {
      const key = JSON.stringify([row.account, row.window]);
      const timeline = this.limits.get(key) ?? [];
      timeline.splice(position(timeline, row.time), 0, row);
      this.limits.set(key, timeline);
    }
  }

  // A failed write aborts this writer. The next worker replays the journal
  // and starts at the previous source cursor.
  append(rows) {
    const batches = new Map();
    for (let row of rows) {
      // A later Claude line can increase a message after a scan. Keep the
      // original call and append just the new counts, never a second call.
      const seen = this.claude.get(row.id);
      if (seen && row.kind === 'call') {
        const delta = {};
        for (const k of fields) delta[k] = Math.max(0, row[k] - seen[k]);
        delta.total = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
        if (!delta.total) continue;
        row = { ...row, ...delta, time: seen.time, kind: 'growth', call: row.id, id: identity(row.id, fields.map(k => row[k])),
          usd: priceBucket(row.engine, row.model, delta, new Date(seen.time).toISOString().slice(0, 10))?.total ?? null };
      }
      if (this.ids.has(row.id) || !Number.isFinite(row.time) || row.time <= 0 || row.time > 253402300799999) continue;
      if (row.kind === 'limit') {
        const timeline = this.limits.get(JSON.stringify([row.account, row.window])) ?? [];
        const last = timeline[position(timeline, row.time) - 1];
        if (last && last.time <= row.time && JSON.stringify(row.value) === JSON.stringify(last.value)) continue;
      }
      this.remember(row);
      const key = month(row.time);
      if (!batches.has(key)) batches.set(key, []);
      batches.get(key).push(JSON.stringify({ machine: this.machine, ...row }) + '\n');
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
