import { readdirSync, statSync, watch } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const FALLBACK_MS = 30_000;
/** A folder changed this recently can change again without a new time. */
const SETTLED_MS = 3000;

function directoryStamp(path) {
  try {
    const info = statSync(path);
    if (info.isDirectory()) return { id: `${info.dev}:${info.ino}`, mtimeMs: info.mtimeMs };
  } catch { /* The CLI may not have created it yet. */ }
  return null;
}

/**
 * Each rule watches a directory, or its nearest existing parent until it
 * appears. Watch directories only: on Linux a recursive fs.watch can open
 * a watch for every old transcript, and a watch on a file misses replacement.
 */
export function watchSessionChanges(run, { roots, onError = () => {}, fallbackMs = FALLBACK_MS, watchDir = watch } = {}) {
  const watched = new Map();
  /** Folder -> the folders inside it, as last read. */
  let listed = new Map();
  let pending = new Set();
  let refresh = false;
  let timer, running, stopped = false;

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

    // A folder's time moves when a name in it is added, removed or renamed.
    // While it stands still, the folders inside are the ones listed before.
    function childFolders(dir, { id, mtimeMs }) {
      let known = read.get(dir) ?? listed.get(dir);
      if (known?.id !== id || known.mtimeMs !== mtimeMs) {
        const at = Date.now();
        let entries;
        try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
        known = { id, mtimeMs, names: entries.filter(entry => entry.isDirectory()).map(entry => entry.name) };
        if (Math.abs(at - mtimeMs) < SETTLED_MS) return known.names;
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
              if (waitingFor && name && name !== waitingFor) return;
              const moved = event === 'rename' && (!name || waitingFor || name === basename(dir) ||
                (recursive && (directoryStamp(join(dir, name)) || watched.has(`${group}\0${path}\0${join(dir, name)}`))));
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
