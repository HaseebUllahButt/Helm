import { DatabaseSync } from 'node:sqlite';
import { bucketKey } from './scan-cache.js';
import { normalizeAntigravityModelName } from './pricing.js';

/**
 * What Antigravity wrote about its own use.
 *
 * Both the CLI and the ACP agent keep one SQLite file per chat. Each row of
 * `gen_metadata` is one model call, as a protobuf message with no published
 * schema. Only the fields below are read; message text is never decoded:
 *
 *   1      the call: 4 its token counts, 19 the model id, 21 the model label
 *   2      the steps the call made, as packed numbers
 *   1.4    2 new input, 3 output with thinking, 5 cached input, 9 thinking
 *
 * A call that failed has no counts. A call has no time of its own, so it takes
 * the time of its first step (`steps.metadata`, field 1.1, in seconds).
 */
function varint(buf, at) {
  let value = 0, scale = 1;
  for (; at < buf.length; scale *= 128) {
    const byte = buf[at++];
    value += (byte & 127) * scale;
    if (byte < 128) return [value, at];
  }
  throw new Error('cut off');
}

/** The first value of each field: a number, or the bytes of a nested message or text. */
function fields(buf) {
  const out = {};
  for (let at = 0; at < buf.length;) {
    let key, value;
    [key, at] = varint(buf, at);
    const wire = key % 8;
    if (wire === 0) [value, at] = varint(buf, at);
    else {
      let size = wire === 1 ? 8 : wire === 5 ? 4 : -1;
      if (wire === 2) [size, at] = varint(buf, at);
      if (size < 0 || at + size > buf.length) throw new Error('not a message');
      value = buf.subarray(at, at += size);
    }
    out[(key - wire) / 8] ??= value;
  }
  return out;
}

const nested = (value) => value instanceof Uint8Array ? fields(value) : {};
const text = (value) => value instanceof Uint8Array ? new TextDecoder().decode(value) : '';
const number = (value) => typeof value === 'number' ? value : 0;

/** "Claude Sonnet 4.6 (Thinking)" -> "claude-sonnet-4-6", for a call that kept no model id. */
function idOf(label) {
  const id = label.replace(/\s*\(.*$/, '').trim().toLowerCase().replace(/\s+/g, '-');
  return id.startsWith('claude-') ? id.replaceAll('.', '-') : id;
}

function readChat(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const buckets = {};
    // A chat that only just started has no tables yet.
    if (!db.prepare(`SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'gen_metadata'`).get()) return buckets;
    const step = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
    let seconds = 0;
    for (const { data } of db.prepare('SELECT data FROM gen_metadata ORDER BY idx').iterate()) {
      const row = fields(data), call = nested(row[1]), spent = nested(call[4]);
      const input = number(spent[2]), output = number(spent[3]), cacheRead = number(spent[5]);
      if (!input && !output && !cacheRead) continue;
      const first = row[2] instanceof Uint8Array ? varint(row[2], 0)[0] : row[2];
      const made = first === undefined ? null : step.get(first)?.metadata;
      if (made) seconds = number(nested(fields(made)[1])[1]) || seconds;
      if (!seconds) continue;
      const model = normalizeAntigravityModelName(text(call[19]) || idOf(text(call[21])) || 'unknown');
      const b = buckets[bucketKey({ date: new Date(seconds * 1000).toISOString().slice(0, 13), model })]
        ??= { input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, total: 0, turns: 0 };
      b.input += input; b.output += output; b.cacheRead += cacheRead;
      b.reasoning += number(spent[9]);
      b.total += input + output + cacheRead;
      b.turns += 1;
    }
    return buckets;
  } finally { db.close(); }
}

/** The buckets of each chat file, or null for a file that cannot be read now. */
export function readAntigravity(paths) {
  return paths.map((path) => { try { return readChat(path); } catch { return null; } });
}
