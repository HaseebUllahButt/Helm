/**
 * Guards the saved chat list (sessions.json). Only a missing file is a fresh
 * start. Every other list Helm cannot use is kept aside before a save may
 * replace it, and Helm starts from the last good copy.
 */
import { constants, copyFileSync, linkSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { copyFile, open } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

/** Waits between reads of a file that is there but does not open. */
const RETRY_MS = [50, 150, 300, 500];
const KEEP_EVERY_MS = 3_600_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

function parse(bytes) {
  const list = JSON.parse(bytes.toString('utf8'));
  if (!Array.isArray(list?.sessions) || list.sessions.some((s) => typeof s?.id !== 'string')) throw new Error('it is not a complete chat list');
  return list;
}

export class ChatListFile {
  #file; #good; #noticeFile; #log; #read;
  /** A list Helm could not use is still at the path, and no other copy of it exists. */
  #blocked = false;
  #size = null;
  #keptAt = 0;
  #notice = null;

  constructor(file, { log = () => {}, read = readFileSync } = {}) {
    const name = join(dirname(file), basename(file, '.json'));
    this.#file = file;
    this.#good = `${name}.last-good.json`;
    this.#noticeFile = `${name}.notice.json`;
    this.#log = log;
    this.#read = read;
  }

  /** The saved list, the last good one, or null to start empty. */
  load() {
    this.#removeParts();
    try { this.#notice = JSON.parse(readFileSync(this.#noticeFile, 'utf8')); } catch { /* nothing to tell */ }
    try {
      const bytes = this.#readWithRetry(this.#file);
      if (!bytes) return null;
      const list = parse(bytes);
      this.#size = bytes.length;
      this.#keep();
      return list;
    } catch (error) { this.#log(`could not read the chat list: ${error.message}`); }
    let list = null, goodAt = null;
    try {
      const bytes = this.#readWithRetry(this.#good);
      if (!bytes) throw new Error('there is none yet');
      list = parse(bytes);
      goodAt = statSync(this.#good).mtimeMs;
    } catch (error) { this.#log(`no good copy of the chat list: ${error.message}`); }
    this.#notice = { id: String(Date.now()), goodAt, kept: null };
    this.#blocked = true;
    if (this.ready() && list) this.#putBack();
    return list;
  }

  /** Whether a save may replace the file. Keeps an unusable list aside first. */
  ready() {
    if (!this.#blocked) return true;
    const kept = join(dirname(this.#file), `${basename(this.#file, '.json')}.damaged-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
    try {
      // The link leaves the path filled until the new list replaces it.
      try { linkSync(this.#file, kept); } catch { renameSync(this.#file, kept); }
      this.#notice = { ...this.#notice, kept };
    } catch (error) {
      this.#log(`could not keep the damaged chat list aside: ${error.message}`);
      // Gone since: there is nothing left to protect.
      if (error.code !== 'ENOENT') return false;
    }
    this.#blocked = false;
    try { writeFileSync(this.#noticeFile, JSON.stringify(this.#notice), { mode: 0o600 }); }
    catch (error) { this.#log(`could not save the chat list notice: ${error.message}`); }
    return true;
  }

  /** A save of this many bytes replaced the file. */
  saved(size) { this.#size = size; }

  /** Before a save: once an hour the file it replaces becomes the good copy. */
  async keepIfDue() {
    if (this.#blocked || this.#size == null || Date.now() - this.#keptAt < KEEP_EVERY_MS) return;
    this.#keptAt = Date.now();
    const size = this.#size, part = `${this.#good}.tmp`;
    try {
      await copyFile(this.#file, part, constants.COPYFILE_FICLONE);
      const handle = await open(part, 'r+');
      try { await handle.sync(); } finally { await handle.close(); }
      if (statSync(part).size === size) renameSync(part, this.#good);
    } catch (error) { this.#log(`could not keep a good copy of the chat list: ${error.message}`); }
  }

  /** What the owner must know, until they close it. */
  get notice() {
    if (!this.#notice) return null;
    const { id, goodAt, kept } = this.#notice;
    return { id, text: [
      'Helm could not read its saved chat list.',
      goodAt ? `Helm uses the last good copy, from ${new Date(goodAt).toLocaleString()}. Newer chats can be missing from the list.`
        : 'There is no good copy, so the list started empty.',
      kept ? `The old list is in ${kept}.` : `Helm cannot save chat changes now. Check that Helm can write to ${dirname(this.#file)}.`,
    ].join(' ') };
  }

  closeNotice(id) {
    if (this.#notice?.id !== id) return;
    rmSync(this.#noticeFile, { force: true });
    this.#notice = null;
  }

  #readWithRetry(path) {
    for (let tries = 0; ; tries++) {
      try { return this.#read(path); }
      catch (error) {
        if (error.code === 'ENOENT') return null;
        if (tries === RETRY_MS.length) throw error;
        pause(RETRY_MS[tries]);
      }
    }
  }

  /** A real copy, not a link: a write into the list must not reach the good copy. */
  #copy(from, to) {
    const part = `${to}.tmp`;
    copyFileSync(from, part, constants.COPYFILE_FICLONE);
    renameSync(part, to);
  }

  #keep() {
    this.#keptAt = Date.now();
    try { this.#copy(this.#file, this.#good); }
    catch (error) { this.#log(`could not keep a good copy of the chat list: ${error.message}`); }
  }

  #putBack() {
    try { this.#copy(this.#good, this.#file); }
    catch (error) { this.#log(`could not put the good chat list back: ${error.message}`); }
  }

  /** Part files of saves that a killed Helm never finished. */
  #removeParts() {
    const dir = dirname(this.#file), prefix = `${basename(this.#file)}.`;
    try {
      for (const name of readdirSync(dir)) {
        const pid = name.startsWith(prefix) && /^(\d+)-\d+\.tmp$/.exec(name.slice(prefix.length))?.[1];
        if (pid && !alive(Number(pid))) rmSync(join(dir, name), { force: true });
      }
    } catch { /* the folder is not there yet */ }
  }
}
