import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';

/**
 * A new app file as its differences from an older one. A small Helm update
 * changes a few lines of a 370 KB file: the phone downloaded 236 KB for 2 KB
 * of changes, after each update.
 *
 * `ops` rebuilds the new text in order. A string is new text. [skip, length]
 * copies from the old text, `skip` characters after the last copy ended.
 * The app's worker (apps/web/public/sw.js) applies it and checks `sum`.
 */
const SEED = 12;
const STEP = 4;
const PLACES = 24;

export function patchOps(before, after) {
  const places = new Map();
  for (let i = 0; i + SEED <= before.length; i += STEP) {
    const key = before.slice(i, i + SEED), at = places.get(key);
    if (!at) places.set(key, [i]);
    else if (at.length < PLACES) at.push(i);
  }
  const ops = [];
  let i = 0, plain = 0, last = 0;
  while (i < after.length) {
    let best = 0, from = 0;
    const seed = after.slice(i, i + SEED);
    const consider = (start) => {
      let n = 0;
      while (i + n < after.length && start + n < before.length && before.charCodeAt(start + n) === after.charCodeAt(i + n)) n++;
      if (n > best) { best = n; from = start; }
    };
    if (before.startsWith(seed, last)) consider(last);
    for (const start of places.get(seed) ?? []) consider(start);
    if (best < SEED) { i++; continue; }
    // The seeds are apart: the same text can begin a little earlier.
    let back = 0;
    while (back < i - plain && from > back && before.charCodeAt(from - back - 1) === after.charCodeAt(i - back - 1)) back++;
    if (i - back > plain) ops.push(after.slice(plain, i - back));
    ops.push([from - back - last, best + back]);
    last = from + best; i += best; plain = i;
  }
  if (plain < after.length) ops.push(after.slice(plain));
  return ops;
}

/** The patch as JSON. A thread makes it: it takes up to 0.3 s, and the hub carries every chat. */
export function makePatch(older, newer) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: { older, newer } });
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('The patch did not finish.')));
  });
}

if (!isMainThread && workerData?.older && workerData.newer) {
  const [before, after] = await Promise.all([readFile(workerData.older, 'utf8'), readFile(workerData.newer, 'utf8')]);
  parentPort.postMessage(JSON.stringify({ sum: createHash('sha256').update(after).digest('hex'), ops: patchOps(before, after) }));
}
