import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { HELM_DIR } from '../paths.js';
import { restoreFiles } from './files.js';
import { captureFilesAsync, CAPTURE_TIMEOUT_MS } from './capture.js';
import { cp, lstat, open, readFile, readdir, rm } from 'node:fs/promises';

const token = () => randomBytes(16).toString('hex');
export class Checkpoints {
  constructor(dir = join(HELM_DIR, 'checkpoints'), { captureTimeoutMs = CAPTURE_TIMEOUT_MS } = {}) { this.dir = dir; this.captureTimeoutMs = captureTimeoutMs; }
  path(id) {
    if (!/^[a-f0-9]{32}$/.test(id ?? '')) throw new Error('Invalid checkpoint.');
    return join(this.dir, id);
  }
  async capture(session, ticket, events, { filesReason = null } = {}) {
    const id = token(), dir = this.path(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const all = events.tail(session.id, 0);
    const prior = all.filter(e => e.turnId !== ticket.turnId && !(e.type === 'turn.start' && e.queued && events.turnState(session.id, e.turnId) === 'open' && !all.some(echo => echo.inputId === e.turnId)));
    const checkpoint = { id, sessionId: session.id, engineSessionId: session.engineSessionId,
      text: ticket.text, attachments: all.findLast(e => e.turnId === ticket.turnId && e.attachments)?.attachments ?? [], references: ticket.references ?? [],
      resumeAt: prior.findLast(e => e.type === 'turn.done' && e.resumeAt)?.resumeAt ?? null,
      first: !prior.some(e => e.type === 'turn.start' && !e.local && !String(e.turnId).startsWith('local-')),
      at: Date.now(), files: false };
    try {
      if (filesReason) throw new Error(filesReason);
      await captureFilesAsync(session.cwd, join(dir, 'files'), { blobDir: join(this.dir, 'blobs'), timeoutMs: this.captureTimeoutMs });
      checkpoint.files = true;
    } catch (error) { checkpoint.filesReason = error.message; }
    this.write(id, 'checkpoint.json', checkpoint);
    return checkpoint;
  }
  /**
   * Remove the checkpoints of chats that `gone` names, then the file copies no
   * checkpoint uses. A chat that still exists keeps all of its rewind points.
   */
  async clean(gone) {
    let names;
    try { names = await readdir(this.dir); } catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    let removed = 0;
    for (const name of names) {
      if (!/^[a-f0-9]{32}$/.test(name)) continue;
      const owner = await this.#owner(name);
      if (!owner || !gone(owner)) continue;
      await rm(this.path(name), { recursive: true, force: true });
      removed++;
    }
    if (removed) await this.#dropUnusedCopies();
    return removed;
  }
  /** The chat a checkpoint belongs to. Both kinds name it first, so a big old file is not read whole. */
  async #owner(id) {
    for (const [file, start, whole] of [
      ['checkpoint.json', /^\{"id":"[a-f0-9]{32}","sessionId":"([^"\\]+)"/, saved => saved.sessionId],
      ['recovery.json', /^\{"session":\{"id":"([^"\\]+)"/, saved => saved.session?.id],
    ]) {
      const path = join(this.path(id), file);
      try {
        const handle = await open(path);
        let head;
        try { head = (await handle.read(Buffer.alloc(512), 0, 512, 0)); } finally { await handle.close(); }
        const found = start.exec(head.buffer.toString('utf8', 0, head.bytesRead));
        return found ? found[1] : whole(JSON.parse(await readFile(path, 'utf8'))) ?? null;
      } catch (error) { if (error.code !== 'ENOENT') return null; }
    }
    return null;
  }
  /** Every use of a copy is another name for it, so a copy with one name is unused. */
  async #dropUnusedCopies() {
    const dir = join(this.dir, 'blobs');
    let names;
    try { names = await readdir(dir); } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names) {
      try {
        const { nlink, mtimeMs } = await lstat(join(dir, name));
        if (nlink > 1 || name.endsWith('.tmp') && Date.now() - mtimeMs < 60 * 60_000) continue;
        await rm(join(dir, name), { force: true });
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  }
  get(id, sessionId) {
    const saved = JSON.parse(readFileSync(join(this.path(id), 'checkpoint.json'), 'utf8'));
    if (saved.sessionId !== sessionId) throw new Error('That checkpoint belongs to another conversation.');
    return saved;
  }
  write(id, file, value) {
    const path = join(this.path(id), file);
    writeFileSync(`${path}.tmp`, JSON.stringify(value), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  restore(cwd, directory, options) { restoreFiles(cwd, directory, options); }
  async captureRecoveryFiles(id, cwd) {
    await captureFilesAsync(cwd, join(this.path(id), 'recovery-files'), { blobDir: join(this.dir, 'blobs'), timeoutMs: this.captureTimeoutMs });
  }
  async archive(session, events, restore) {
    const id = token(), dir = this.path(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.write(id, 'recovery.json', { session: structuredClone(session), events: events.all(session.id), phase: 'preparing', restore });
    const attachments = join(events.dir, `${session.id}.att`);
    if (existsSync(attachments)) await cp(attachments, join(dir, 'attachments'), { recursive: true });
    if (restore) await this.captureRecoveryFiles(id, session.cwd);
    return id;
  }
  recover(events, index) {
    const recovered = [];
    if (!existsSync(this.dir)) return recovered;
    // A rewind point gets its recovery file as it is made or never, so one
    // seen without it needs no second look. To look at each of 6,000 at every
    // start held a laptop 3 s.
    const note = join(this.dir, 'without-recovery.json');
    let known = new Set();
    try { known = new Set(JSON.parse(readFileSync(note, 'utf8'))); } catch { /* the first start that keeps it */ }
    const without = [];
    let fresh = false;
    for (const id of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{32}$/.test(id)) continue;
      if (known.has(id)) { without.push(id); continue; }
      const file = join(this.path(id), 'recovery.json');
      if (!existsSync(file)) {
        // Without its own file either, it is still being made.
        if (existsSync(join(this.path(id), 'checkpoint.json'))) { without.push(id); fresh = true; }
        continue;
      }
      const recovery = JSON.parse(readFileSync(file, 'utf8'));
      if (recovery.phase !== 'applying') continue;
      // An interrupted transaction is rolled back before any agent reconnects.
      // If that cannot be done, fail startup rather than run inconsistent state.
      if (recovery.restore) this.restore(recovery.session.cwd, join(this.path(id), 'recovery-files'), { owned: recovery.owned ?? [], lockToken: id });
      events.replace(recovery.session.id, recovery.events);
      index.set(recovery.session.id, recovery.session);
      recovered.push(id);
    }
    if (fresh || without.length < known.size) {
      try { writeFileSync(`${note}.tmp`, JSON.stringify(without), { mode: 0o600 }); renameSync(`${note}.tmp`, note); } catch { /* the next start looks at each again */ }
    }
    return recovered;
  }
  finishRecovery(ids) {
    for (const id of ids) {
      const recovery = JSON.parse(readFileSync(join(this.path(id), 'recovery.json'), 'utf8'));
      this.write(id, 'recovery.json', { ...recovery, phase: 'recovered' });
    }
  }
}
