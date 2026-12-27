import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rename, rm, writeFile } from 'node:fs/promises';

/**
 * The model list of each account, kept between runs of Helm.
 *
 * Every update restarts Helm. The first question about models then started
 * every CLI on the machine, and `helm agents` and the model picker waited for
 * the slowest: 13 s on the owner's laptop. A saved list keeps its real age, so
 * an old one is shown and renewed behind the answer, as models.js does anyway.
 *
 * Only a cache. Lists read by other code count as old, and a file that cannot
 * be read is left out.
 */
const SAVE_AFTER_MS = 2000;
const KEEP_MS = 30 * 24 * 60 * 60_000;

export class SavedLists extends Map {
  #file; #code; #version; #loaded = false; #timer = null; #writing = false;

  constructor(file, code) {
    super();
    // A test without its own Helm folder must not touch the owner's.
    this.#file = process.env.NODE_TEST_CONTEXT && !process.env.HELM_DIR ? null : file;
    this.#code = code;
  }

  #load() {
    if (this.#loaded) return;
    this.#loaded = true;
    if (!this.#file) return;
    try {
      this.#version = createHash('sha256').update(readFileSync(this.#code)).digest('hex').slice(0, 20);
      const saved = JSON.parse(readFileSync(this.#file, 'utf8'));
      const now = Date.now();
      for (const [key, row] of Object.entries(saved.lists)) {
        if (!Array.isArray(row?.value?.models) || !(row.at <= now && now - row.at < KEEP_MS)) continue;
        super.set(key, { at: saved.version === this.#version ? row.at : 0, value: row.value });
      }
    } catch { /* first run */ }
  }

  get(key) { this.#load(); return super.get(key); }

  set(key, row) {
    this.#load();
    super.set(key, row);
    this.#later();
    return this;
  }

  #later() {
    if (!this.#file || this.#timer) return;
    this.#timer = setTimeout(() => { this.#timer = null; void this.#save(); }, SAVE_AFTER_MS);
    this.#timer.unref?.();
  }

  async #save() {
    if (this.#writing) { this.#later(); return; }
    this.#writing = true;
    const temp = `${this.#file}.${process.pid}.tmp`;
    try {
      await writeFile(temp, JSON.stringify({ version: this.#version, lists: Object.fromEntries(this) }), { mode: 0o600 });
      await rename(temp, this.#file);
    } catch { await rm(temp, { force: true }).catch(() => {}); } finally { this.#writing = false; }
  }
}
