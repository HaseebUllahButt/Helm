import { createReadStream, readFileSync, readdirSync, statSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { createGunzip } from 'node:zlib';
import { offThread } from './off-thread.js';
import { localDay } from './index.js';

/**
 * What the agents of this machine did: tool calls, failed tools and the time
 * to the first words of a reply, for each day, from the history files.
 *
 * A month can hold 100 MB of lines. So `state` keeps the counts of each hour,
 * with how far each file was read, and the next call reads only new lines.
 * It is a copy: without it, the files are read again.
 */
export const workReport = (dir, state, options) => offThread(import.meta.url, 'readWork', [dir, state, options]);

const VERSION = 1;
const TOOL = Buffer.from('"kind":"tool"'), TURN = Buffer.from('"kind":"turn"');
/** Steps of 10%, so that counts from several machines add up to one middle value. */
const step = ms => Math.round(Math.log(Math.max(1, ms)) / Math.log(1.1));
const blank = () => ({ tools: 0, failed: 0, names: {}, first: {} });

function count(hours, line) {
  if (!line.includes(TOOL) && !line.includes(TURN)) return;
  let row;
  try { row = JSON.parse(line); } catch { return; }
  if (!Number.isFinite(row.time) || row.kind === 'turn' && !Number.isFinite(row.firstMs)) return;
  const hour = hours[new Date(row.time).toISOString().slice(0, 13)] ??= blank();
  if (row.kind === 'tool') {
    hour.tools++;
    if (row.ok === false) hour.failed++;
    hour.names[row.tool] = (hour.names[row.tool] ?? 0) + 1;
  } else if (row.kind === 'turn') {
    const at = step(row.firstMs);
    hour.first[at] = (hour.first[at] ?? 0) + 1;
  }
}

/** Read whole lines from `from`. Returns the position after the last one. */
async function read(path, from, size, hours) {
  const file = createReadStream(path, { start: from, end: size - 1, highWaterMark: 1 << 20 });
  const input = path.endsWith('.gz') ? file.pipe(createGunzip()) : file;
  if (input !== file) file.on('error', err => input.destroy(err));
  let rest = Buffer.alloc(0);
  for await (const chunk of input) {
    const data = rest.length ? Buffer.concat([rest, chunk]) : chunk;
    let start = 0;
    for (let end; (end = data.indexOf(10, start)) >= 0; start = end + 1) count(hours, data.subarray(start, end));
    rest = data.subarray(start);
  }
  return input === file ? size - rest.length : size;
}

export async function readWork(dir, state, { since = null, until = null, tz = 0 } = {}) {
  let names;
  try { names = readdirSync(dir).filter(name => /^\d{4}-\d\d\.jsonl(\.gz)?$/.test(name)).sort(); } catch { names = []; }
  names = names.filter(name => !names.includes(name + '.gz'));
  let saved;
  try { saved = JSON.parse(readFileSync(state, 'utf8')); } catch { /* the first read */ }
  const files = saved?.version === VERSION ? saved.files : {};
  // Files use UTC months; the asker's first day can start in the month before.
  const first = since && new Date(Date.parse(since) - 86_400_000).toISOString().slice(0, 7);
  let changed = false;
  for (const name of names) {
    if (first && name.slice(0, 7) < first) continue;
    const { size } = statSync(join(dir, name));
    const known = files[name];
    if (known?.size === size) continue;
    const go = known && size > known.size && !name.endsWith('.gz');
    const hours = go ? known.hours : {};
    files[name] = { size, read: await read(join(dir, name), go ? known.read : 0, size, hours), hours };
    changed = true;
  }
  for (const name of Object.keys(files)) if (!names.includes(name)) { delete files[name]; changed = true; }
  if (changed) {
    writeFileSync(`${state}.tmp`, JSON.stringify({ version: VERSION, files }), { mode: 0o600 });
    renameSync(`${state}.tmp`, state);
  }

  const days = new Map(), tools = new Map();
  for (const { hours } of Object.values(files)) for (const [hour, h] of Object.entries(hours)) {
    const date = localDay(hour, Number(tz) || 0);
    if (since && date < since || until && date > until) continue;
    if (!days.has(date)) days.set(date, { date, tools: 0, failed: 0, first: {} });
    const day = days.get(date);
    day.tools += h.tools;
    day.failed += h.failed;
    for (const [at, n] of Object.entries(h.first)) day.first[at] = (day.first[at] ?? 0) + n;
    for (const [name, n] of Object.entries(h.names)) tools.set(name, (tools.get(name) ?? 0) + n);
  }
  return { days: [...days.values()].sort((a, b) => a.date.localeCompare(b.date)),
    tools: [...tools].map(([tool, calls]) => ({ tool, calls })).sort((a, b) => b.calls - a.calls) };
}
