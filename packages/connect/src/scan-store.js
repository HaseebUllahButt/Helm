import { createHash } from 'node:crypto';
import { chmodSync, readFileSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

/**
 * What a restart needs from each chat log, kept between runs.
 *
 * Every update restarts Helm, and each start read every log on the machine
 * again to learn its last number, its turns and its open questions: 1.2 GB
 * on the owner's laptop, with nothing answered meanwhile. A row here holds
 * that answer with the file's stamp, so a start reads only the logs that
 * changed.
 *
 * Only a cache. A row with another stamp, or made by other code, is never
 * used; a file that cannot be read is deleted, and the logs are read as before.
 */
const SAVE_AFTER_MS = 1000;
/** Rows in one write. Each holds a chat's prompts, so a first run saves in parts. */
const BATCH = 40;
const NEXT_BATCH_MS = 100;

// The rows are only as good as the code that made them. Its own text is the
// version: a number somebody must remember to raise would one day be wrong.
let version;
const codeVersion = () => {
  if (version) return version;
  const hash = createHash('sha256');
  for (const file of ['scan-store.js', 'events.js', 'event-file.js', 'event-stream.js', 'event-window-worker.js', 'cli-subagents.js', 'brain.js']) hash.update(readFileSync(new URL(file, import.meta.url)));
  return (version = hash.digest('hex').slice(0, 20));
};

export const fileStamp = (st) => `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.ino}`;

export class ScanStore {
  #db;
  #waiting = new Map();
  #timer = null;
  #cleanup = null;

  constructor(dir) { this.file = join(dir, 'scan-index.sqlite'); }

  #open() {
    if (this.#db !== undefined) return this.#db;
    this.#db = null;
    for (let tries = 0; tries < 2 && !this.#db; tries++) {
      let db;
      try {
        db = new DatabaseSync(this.file);
        // Losing the newest rows costs one more read of those logs.
        db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = OFF; PRAGMA busy_timeout = 50');
        db.exec('CREATE TABLE IF NOT EXISTS scan (key TEXT PRIMARY KEY, code TEXT NOT NULL, stamp TEXT NOT NULL, value TEXT NOT NULL) WITHOUT ROWID');
        chmodSync(this.file, 0o600);
        this.get_ = db.prepare('SELECT value FROM scan WHERE key = ? AND code = ? AND stamp = ?');
        this.set_ = db.prepare('INSERT OR REPLACE INTO scan (key, code, stamp, value) VALUES (?, ?, ?, ?)');
        this.drop_ = db.prepare('DELETE FROM scan WHERE key = ? OR (key > ? AND key < ?)');
        this.#db = db;
        this.#discardOld();
      } catch (error) {
        try { db?.close(); } catch { /* never opened */ }
        // Another Helm program holds it: leave the file, and read the logs.
        if (/locked|busy/i.test(error?.message)) break;
        for (const end of ['', '-wal', '-shm']) rmSync(this.file + end, { force: true });
      }
    }
    return this.#db;
  }

  // Reads already reject a different code version. Reclaim the space in
  // small steps so the first read after an update never deletes every page.
  #discardOld(after = '') {
    this.#cleanup = setImmediate(() => {
      try {
        const keys = this.#db.prepare('SELECT key, code FROM scan WHERE key > ? ORDER BY key LIMIT 8').all(after);
        if (!keys.length) return;
        for (const { key, code } of keys) {
          if (code !== codeVersion()) this.#db.prepare('DELETE FROM scan WHERE key = ? AND code = ?').run(key, code);
        }
        this.#discardOld(keys.at(-1).key);
      } catch { /* a later start can reclaim the space */ }
    });
    this.#cleanup.unref();
  }

  /** The saved value for this exact file, or null. `name` tells values of one log apart. */
  get(id, stamp, name = '') {
    const key = `${id}/${name}`, waiting = this.#waiting.get(key);
    if (waiting) return waiting.stamp === stamp ? JSON.parse(waiting.value) : null;
    try {
      const row = this.#open() && this.get_.get(key, codeVersion(), stamp);
      return row ? JSON.parse(row.value) : null;
    } catch { return null; }
  }

  set(id, stamp, value, name = '') {
    this.#waiting.set(`${id}/${name}`, { stamp, value: JSON.stringify(value) });
    this.#later();
  }

  #later(wait = SAVE_AFTER_MS) {
    if (this.#timer || !this.#waiting.size) return;
    this.#timer = setTimeout(() => { this.#timer = null; this.flush(BATCH); this.#later(NEXT_BATCH_MS); }, wait);
    this.#timer.unref?.();
  }

  flush(limit = Infinity) {
    const rows = [...this.#waiting].slice(0, limit);
    for (const [key] of rows) this.#waiting.delete(key);
    if (!rows.length || !this.#open()) return;
    try {
      this.#db.exec('BEGIN');
      for (const [key, { stamp, value }] of rows) this.set_.run(key, codeVersion(), stamp, value);
      this.#db.exec('COMMIT');
    } catch { try { this.#db.exec('ROLLBACK'); } catch { /* nothing was open */ } }
  }

  /** A deleted chat leaves none of its words here. */
  remove(id) {
    for (const key of this.#waiting.keys()) if (key.startsWith(`${id}/`)) this.#waiting.delete(key);
    try { if (this.#open()) this.drop_.run(`${id}/`, `${id}/`, `${id}0`); } catch { /* its stamp can never match again */ }
  }

  close() {
    clearTimeout(this.#timer); this.#timer = null;
    this.flush();
    clearImmediate(this.#cleanup);
    try { this.#db?.close(); } catch { /* already closed */ }
    this.#db = undefined;
  }
}
