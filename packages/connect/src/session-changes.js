import { readdirSync, statSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const FALLBACK_MS = 30_000;
/** A folder changed this recently can change again without a new time. */
const SETTLED_MS = 3000;
/** Read a folder again after this long, for a disk that reports no change at all. */
const RELIST_MS = 5 * 60_000;

/**
 * Each rule watches a directory, or its nearest existing parent until it
 * appears. Watch directories only: on Linux a recursive fs.watch can open
 * a watch for every old transcript, and a watch on a file misses replacement.
 */
export function watchSessionChanges(run, { roots, onError = () => {}, fallbackMs = FALLBACK_MS, relistMs = RELIST_MS,
  watchDir = watch, stat = statSync } = {}) {
  const watched = new Map();
  /** Folder -> the folders inside it, as last read. */
  let listed = new Map();
  let pending = new Set();
  let refresh = false;
  let timer, running, stopped = false;

  function directoryStamp(path) {
    try {
      const info = stat(path);
      // A program can set the first time back, never the second.
      if (info.isDirectory()) return { id: `${info.dev}:${info.ino}`, times: `${info.mtimeMs}:${info.ctimeMs}`,
        changedAt: Math.max(info.mtimeMs, info.ctimeMs) };
    } catch { /* The CLI may not have created it yet. */ }
    return null;
  }

  function queue(group) {
    if (stopped) return;
    pending.add(group);
    if (timer || running) return;
    timer = setTimeout(() => {
      timer = null;
      const changes = pending;
      pending = new Set();
      running = Promise.resolve().then(() => {
        if (stopped) return;
        if (refresh) {
          refresh = false;
          try { update(); } catch (error) { onError(error); }
        }
        return run(changes);
      }).catch(onError).finally(() => {
        running = null;
        if (pending.size) queue(pending.values().next().value);
      });
    }, 100);
    timer.unref?.();
  }

  function close(key) {
    watched.get(key)?.handle.close();
    watched.delete(key);
  }

  function update() {
    if (stopped) return;
    const wanted = new Set();
    const read = new Map();

    // A folder's times move when a name in it is added, removed or renamed.
    // While they stand still and no event came, the folders inside are the
    // ones listed before.
    function childFolders(dir, { id, times, changedAt }) {
      let known = read.get(dir) ?? listed.get(dir);
      const age = known ? Date.now() - known.at : 0;
      if (known?.id !== id || known.times !== times || age < 0 || age >= relistMs) {
        const at = Date.now();
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
        known = { id, times, at, names: entries.filter(entry => entry.isDirectory()).map(entry => entry.name) };
        if (Math.abs(at - changedAt) < SETTLED_MS) return known.names;
      }
      read.set(dir, known);
      return known.names;
    }
    for (const rule of roots()) {
      const { path, group, recursive, match } = rule;

      function visit(dir, info, waitingFor) {
        const stamp = info.id;
        const key = `${group}\0${path}\0${dir}`;
        wanted.add(key);
        if (watched.get(key)?.stamp !== stamp) {
          close(key);
          try {
            const handle = watchDir(dir, { persistent: false }, (event, name) => {
              if (event === 'rename' || !name) listed.delete(dir);
              if (waitingFor && name && name !== waitingFor) return;
              const moved = event === 'rename' && (!name || waitingFor || name === basename(dir) ||
                (recursive && (directoryStamp(join(dir, name)) || watched.has(`${group}\0${path}\0${join(dir, name)}`))));
              // The folder itself was moved or deleted, and this watch ends
              // with it. A new folder can get the same id: watch it anew.
              if (event === 'rename' && name === basename(dir)) close(key);
              // A batch can create many folders. Walk the trees once before
              // scanning their contents, including files written before the watch.
              if (moved) refresh = true;
              if (moved || !name || waitingFor || !match || match(name)) queue(group);
            });
            watched.set(key, { stamp, handle });
            handle.on('error', () => {
              if (watched.get(key)?.handle !== handle) return;
              close(key);
              refresh = true;
              queue(group);
            });
          } catch { /* Retry at the next safety sweep. */ }
        }
        if (!recursive || waitingFor) return;
        for (const name of childFolders(dir, info)) {
          const child = join(dir, name);
          const stamp = directoryStamp(child);
          if (stamp) visit(child, stamp);
        }
      }

      const stamp = directoryStamp(path);
      if (stamp) visit(path, stamp);
      // Also watch who owns the root name, so replacing the whole folder
      // moves the watch to its new inode.
      for (let child = path, dir = dirname(child); dir !== child; child = dir, dir = dirname(dir)) {
        const stamp = directoryStamp(dir);
        if (!stamp) continue;
        visit(dir, stamp, basename(child));
        break;
      }
    }
    for (const key of watched.keys()) if (!wanted.has(key)) close(key);
    listed = read;
  }

  function sweep() {
    refresh = true;
    queue('all');
  }
  sweep();
  const fallback = setInterval(sweep, fallbackMs);
  fallback.unref?.();
  return async () => {
    stopped = true;
    clearTimeout(timer);
    clearInterval(fallback);
    pending.clear();
    for (const key of watched.keys()) close(key);
    await running;
  };
}
