import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message, code) => Object.assign(new Error(message), { code });
const startNumber = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);

/** Reserve before any setup; never repeat an uncertain start after a crash. */
export class StartReceipts {
  active = new Map();
  constructor(sessions, dir = join(HELM_DIR, 'start-receipts')) { this.sessions = sessions; this.dir = dir; }
  #file(key) { return join(this.dir, `${key}.json`); }
  #read(key) { const path = this.#file(key); return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; }
  #write(key, record) {
    const path = this.#file(key);
    writeFileSync(`${path}.tmp`, JSON.stringify(record), { mode: 0o600 });
    renameSync(`${path}.tmp`, path);
  }
  replace(startId, replacementId, caller = 'local') {
    if (!startNumber(startId) || !startNumber(replacementId) || startId === replacementId) throw fail('Choose valid chat start numbers.', 'invalid_argument');
    const key = hash([caller, startId]);
    const held = this.#read(key);
    if (held?.replacedBy === replacementId) return { ok: true };
    if (this.sessions.machineInputDelivery?.enabled === false) {
      throw fail('Choose Try again to use the saved chat.', 'unknown_method');
    }
    if (this.active.has(key) || held?.result || held?.replacedBy) throw fail('This chat is already in use. Open the other chat to find your message.', 'start_in_use');
    if (!held?.retrySafe || !['chat_folder_missing', 'account_sign_in', 'account_limit', 'account_check_pending'].includes(held.error?.code)) {
      throw fail('Helm cannot confirm that this chat is safe to replace. Check the original chat.', 'start_in_use');
    }
    this.#write(key, { ...held, replacedBy: replacementId });
    return { ok: true };
  }
  async start(params, caller = 'local') {
    const { startId, ...request } = params;
    if (startId === undefined) return this.sessions.start(request);
    if (!/^[a-f0-9]{32}$/.test(startId)) throw fail('Choose a valid start number.', 'invalid_argument');
    const key = hash([caller, startId]), digest = hash(request);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const write = record => this.#write(key, record);
    const held = this.#read(key);
    if (held?.replacedBy) throw fail('You moved this message to another chat.', 'start_replaced');
    if (held && held.digest !== digest) throw fail('This start number belongs to another chat.', 'start_conflict');
    if (this.active.has(key)) return this.active.get(key);
    if (held) {
      // Older Helm saved this setup timeout after removing the fresh chat
      // and its driver. Let the existing retry button recover that start.
      if (held.error?.code === 'start_failed'
        && held.error.message === 'codex start failed: Codex native thread/start timed out'
        && !request.clone) held.retrySafe = true;
      if (held.error && held.retrySafe !== true) throw fail(held.error.message, held.error.code);
      // A saved result also prevents a deleted chat from being created again.
      if (held.result) return held.result;
      let session;
      try { session = this.sessions.get(held.id); } catch { /* no saved chat */ }
      if (session) { write({ ...held, result: session }); return session; }
      if (!held.error || held.retrySafe !== true) throw fail('Helm stopped during chat setup. Check the folder before starting another chat.', 'start_uncertain');
    }
    const record = { digest, id: held?.id ?? randomBytes(6).toString('hex') };
    write(record);
    const running = Promise.resolve().then(async () => {
      let session;
      try {
        session = await this.sessions.start({ ...request, reservedSessionId: record.id });
      } catch (error) {
        // Keep the reservation even when recording a failure fails.
        write({ ...record, retrySafe: error.startRetrySafe === true, error: { message: error.message, code: error.code ?? 'start_failed' } });
        throw error;
      }
      write({ ...record, result: session });
      return session;
    });
    this.active.set(key, running);
    try { return await running; } finally { this.active.delete(key); }
  }
}
