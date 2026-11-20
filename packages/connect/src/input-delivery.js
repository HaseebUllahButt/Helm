import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (message, code) => Object.assign(new Error(message), { code });

/** Durable acceptance and receipts, independent of the daemon's sockets. */
export class InputDelivery {
  #active = new Map();
  #stopped = false;
  constructor(sessions, { dir = join(HELM_DIR, 'input-delivery'), log = () => {} } = {}) {
    this.sessions = sessions;
    this.dir = dir;
    this.log = log;
  }
  #read(path) {
    // A damaged receipt must never be treated as permission to send again.
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }
  #write(path, record) {
    const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      writeFileSync(temporary, JSON.stringify(record), { mode: 0o600, flag: 'wx' });
      renameSync(temporary, path);
    } finally { rmSync(temporary, { force: true }); }
  }
  #paths(key) {
    return { pending: join(this.dir, 'pending', `${key}.json`), receipt: join(this.dir, 'receipts', `${key}.json`) };
  }
  #result(receipt) {
    if (receipt.error) throw failure(receipt.error.message, receipt.error.code);
    return receipt.result;
  }
  receipt(messageId, caller = 'local') {
    this.status(messageId, caller);
    const key = hash([caller, messageId]);
    return this.#read(this.#paths(key).receipt);
  }
  status(messageId, caller = 'local') {
    if (!/^[a-f0-9]{32}$/.test(messageId ?? '')) throw failure('Choose a valid message number.', 'invalid_argument');
    const key = hash([caller, messageId]);
    const paths = this.#paths(key);
    const receipt = this.#read(paths.receipt);
    if (receipt) return { state: 'done', ...receipt };
    const pending = this.#read(paths.pending);
    if (!pending) return { state: 'missing' };
    if (!this.#active.has(key) && pending.digest === hash(pending.request)) {
      // A read can find an echo that arrived after the first RPC failed.
      // Finalize that receipt here without calling the agent again.
      const turn = this.sessions.turnState(pending.request.id, `local-message-${key}`, { confirmDelivery: true });
      if (turn === 'done') {
        const saved = { digest: pending.digest, result: { ok: true, duplicate: true } };
        this.#saveReceipt(paths, saved);
        return { state: 'done', ...saved };
      }
      if (turn === 'failed' || turn === 'removed') {
        const saved = { digest: pending.digest, error: this.#refused(turn) };
        this.#saveReceipt(paths, saved);
        return { state: 'done', ...saved };
      }
    }
    return { state: 'checking' };
  }
  /** Reading an agent's inbox in a tool replaces its still-waiting prompt. */
  async acknowledge(id, messageId, caller) {
    const key = hash([caller, messageId]);
    // Acceptance can still be writing its ticket. Never remove a different
    // message, or interrupt one the driver has already taken.
    await this.#active.get(key);
    const paths = this.#paths(key);
    const receipt = this.#read(paths.receipt), pending = this.#read(paths.pending);
    if (!(pending?.request.id === id || receipt && !receipt.error)) return false;
    return this.sessions.dequeue(id, `local-message-${key}`, { agentRead: true }).found;
  }
  async deliver(params, caller = 'local') {
    if (this.#stopped) throw failure('Helm is restarting', 'delivery_pending');
    const { id, messageId, data, attachments = [], references = [], delivery = 'auto' } = params;
    if (typeof messageId !== 'string' || !/^[a-f0-9]{32}$/.test(messageId) || typeof id !== 'string' || typeof data !== 'string'
        || params.raw || !Array.isArray(attachments) || !Array.isArray(references)) {
      throw failure('invalid reliable message', 'invalid_argument');
    }
    const source = params.source === 'agent' ? 'agent' : 'user';
    // 'compact' or 'full': what to do with a big history whose cache expired.
    const history = ['compact', 'full'].includes(params.history) ? params.history : undefined;
    const request = { id, data, attachments, references, delivery, ...(source === 'agent' ? { source } : {}), ...(history ? { history } : {}) };
    const digest = hash(request);
    // Bind an ID to both its sender and its original target/content.
    const key = hash([caller, messageId]);
    const paths = this.#paths(key);
    const receipt = this.#read(paths.receipt);
    const pending = receipt ?? this.#read(paths.pending);
    if (pending && pending.digest !== digest) throw failure('messageId already belongs to a different message', 'delivery_conflict');
    if (receipt) return this.#result(receipt);
    if (!pending) {
      const session = this.sessions.get(id);
      if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
        throw failure('this session uses terminal input', 'delivery_unsupported');
      }
      // The record outlives a crash, so the chat it names must as well.
      this.sessions.flush?.();
      for (const folder of ['pending', 'receipts']) mkdirSync(join(this.dir, folder), { recursive: true, mode: 0o700 });
      this.#write(paths.pending, { key, digest, request, messageId, generation: session.stopGeneration ?? 0 });
    }
    return this.#apply(pending ?? this.#read(paths.pending));
  }
  #apply(record) {
    if (this.#active.has(record.key)) return this.#active.get(record.key);
    const paths = this.#paths(record.key);
    // Register before running input: concurrent retries share this promise.
    const running = Promise.resolve().then(async () => {
      if (record.digest !== hash(record.request)) throw failure('the saved message is damaged; it was not delivered', 'delivery_failed');
      const receipt = this.#read(paths.receipt);
      if (receipt) { rmSync(paths.pending, { force: true }); return this.#result(receipt); }
      if (this.#stopped) throw failure('Helm is restarting; delivery is pending', 'delivery_pending');
      const { id, data, ...options } = record.request;
      const turnId = `local-message-${record.key}`;
      const turnState = () => this.sessions.turnState(id, turnId, { confirmDelivery: true });
      let result, error;
      try {
        const state = turnState();
        if (state === 'unconfirmed') throw failure('The agent may have received this message. Check its work before sending again.', 'delivery_pending');
        const session = this.sessions.get(id);
        if (!state && (session.stopGeneration ?? 0) !== record.generation) {
          throw failure('message cancelled because the thread was stopped', 'delivery_cancelled');
        }
        if (state === 'done') result = { ok: true, duplicate: true };
        else if (state === 'queued') return { ok: true, queued: true };
        else if (state === 'failed' || state === 'removed') error = this.#refused(state);
        else {
          if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
            throw failure('the accepted message no longer has its original driven session', 'delivery_failed');
          }
          result = await this.sessions.input(id, data, { ...options, turnId, ...(record.messageId ? { messageId: record.messageId } : {}) });
          const after = turnState();
          if (after === 'failed' || after === 'removed') error = this.#refused(after);
          else if (after !== 'done') return { ...result, ok: true, queued: true };
        }
      } catch (err) {
        // Shutdown can detach a writer mid-await. Keep the pending record;
        // the next daemon checks the durable turn before doing anything.
        if (this.#stopped) throw failure('Helm is restarting; delivery is pending', 'delivery_pending');
        if (turnState() === 'done') result = { ok: true };
        else {
          if (err.code === 'delivery_pending') throw err;
          error = { message: String(err.message ?? err), code: err.code ?? 'delivery_failed' };
        }
      }
      const saved = { digest: record.digest, ...(error ? { error } : { result }) };
      this.#saveReceipt(paths, saved);
      return this.#result(saved);
    }).finally(() => this.#active.delete(record.key));
    this.#active.set(record.key, running);
    return running;
  }
  #refused(state) {
    return state === 'removed' ? { code: 'delivery_cancelled', message: 'Helm removed the message before the agent read it.' }
      : { code: 'delivery_failed', message: 'The agent could not take this message. Check the chat for details.' };
  }
  #saveReceipt(paths, saved) {
    this.sessions.flush?.();
    this.#write(paths.receipt, saved);
    rmSync(paths.pending, { force: true });
  }
  resume() {
    const dir = join(this.dir, 'pending');
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      try {
        const record = this.#read(join(dir, name));
        if (record.key !== name.slice(0, -5)) throw new Error('invalid delivery record');
        void this.#apply(record).catch(error => this.log(`message recovery: ${error.message}`));
      } catch (error) { this.log(`message recovery: ${error.message}`); }
    }
  }
  stop() { this.#stopped = true; }
}
