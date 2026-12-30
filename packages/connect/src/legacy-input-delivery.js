import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (message, code) => Object.assign(new Error(message), { code });
const turnOf = (key, attempt) => `local-message-${key}${attempt ? `-${attempt}` : ''}`;
const inlinePicture = item => typeof item?.data === 'string' && /^image\//i.test(item.mime ?? '');

/** Durable acceptance and receipts, independent of the daemon's sockets. */
export class LegacyInputDelivery {
  #active = new Map();
  #readWhileWriting = new Set();
  #messages;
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
    return { key, pending: join(this.dir, 'pending', `${key}.json`), receipt: join(this.dir, 'receipts', `${key}.json`) };
  }
  #records(paths) {
    const pending = this.#read(paths.pending);
    let receipt = this.#read(paths.receipt);
    // A saved retry takes over at the pending write, even across a crash.
    if ((pending?.attempt ?? 0) > (receipt?.attempt ?? 0)) return { pending, receipt: null };
    if (receipt?.result && receipt.id) {
      const outcome = this.sessions.events?.inputStartOutcome?.(receipt.id, turnOf(paths.key, receipt.attempt));
      if (outcome?.refusal) {
        const { result: _result, ...record } = receipt;
        receipt = { ...record, error: { message: outcome.refusal, code: 'delivery_failed', noWrite: true } };
      }
    }
    return { pending, receipt };
  }
  #index(record, key) {
    const id = record?.id ?? record?.request?.id;
    const messages = this.#messages ?? this.#preparing;
    if (!messages || !id || !record.messageId) return;
    const message = JSON.stringify([id, record.messageId]);
    if (!messages.has(message)) messages.set(message, key);
  }
  #preparing = null;
  /**
   * Read the saved receipts in the background after a start. The first
   * message used to read all of them (7,700 on a laptop) before it went on,
   * and Helm answered nobody for 4 s. A message that comes earlier still
   * reads them itself.
   */
  async #prepare() {
    this.#preparing = new Map();
    for (const folder of ['pending', 'receipts']) {
      const dir = join(this.dir, folder);
      let names = [];
      try { names = await readdir(dir); } catch { /* none saved yet */ }
      for (const file of names) {
        if (this.#stopped || this.#messages) return;
        if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
        let record;
        // A record that is gone or damaged is for the full read to judge.
        try { record = JSON.parse(await readFile(join(dir, file), 'utf8')); }
        catch (error) { if (error.code !== 'ENOENT') this.log(`message recovery: ${error.message}`); continue; }
        this.#index(record, file.slice(0, -5));
      }
    }
    this.#messages ??= this.#preparing;
    this.#preparing = null;
  }
  #key(messageId, caller, id) {
    const own = hash([caller, messageId]);
    if (!id) return own;
    const paths = this.#paths(own);
    if (existsSync(paths.receipt) || existsSync(paths.pending)) return own;
    if (!this.#messages) {
      this.#messages = new Map();
      for (const folder of ['pending', 'receipts']) {
        const dir = join(this.dir, folder);
        if (!existsSync(dir)) continue;
        for (const file of readdirSync(dir)) {
          if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
          try { this.#index(this.#read(join(dir, file)), file.slice(0, -5)); }
          catch (error) { this.log(`message recovery: ${error.message}`); }
        }
      }
    }
    return this.#messages.get(JSON.stringify([id, messageId])) ?? own;
  }
  hasTicket(id, key, turnId = turnOf(key)) {
    const { pending, receipt } = this.#records(this.#paths(key));
    if (pending) return pending.request?.id === id && turnOf(key, pending.attempt) === turnId;
    return !!receipt && !receipt.error && (receipt.id == null || receipt.id === id) && turnOf(key, receipt.attempt) === turnId;
  }
  get #trackRead() { return this.sessions.machineInputDelivery?.enabled === true; }

  /** Save proof for legacy inbox and status calls without emitting a chat event. */
  markRead(id, turnId) {
    const key = /^local-message-([a-f0-9]{64})(?:-\d+)?$/.exec(turnId)?.[1];
    if (!key) return;
    const paths = this.#paths(key);
    const trackRead = this.#trackRead;
    const receipt = this.#read(paths.receipt);
    if (receipt?.id === id && receipt.result && turnOf(key, receipt.attempt) === turnId) {
      if (receipt.request || trackRead && !receipt.read) {
        const { request: _request, requestDigest: _requestDigest, ...record } = receipt;
        this.#write(paths.receipt, trackRead ? { ...record, read: true } : record);
      }
      return;
    }
    const pending = this.#read(paths.pending);
    if (pending?.request?.id === id && !pending.read && turnOf(key, pending.attempt) === turnId) {
      if (trackRead) this.#write(paths.pending, { ...pending, read: true });
      else this.#readWhileWriting.add(key);
    }
  }
  #result(receipt) {
    if (receipt.error) throw Object.assign(failure(receipt.error.message, receipt.error.code),
      receipt.error.noWrite ? { safeToRetry: true, noWrite: true } : {});
    return receipt.result;
  }
  #parkPictures(request) {
    const events = this.sessions.events;
    if (!events?.putAttachment || !request.attachments.some(inlinePicture)) return request;
    const attachments = request.attachments.map(item => {
      if (!inlinePicture(item)) return item;
      const { data, ...metadata } = item;
      const { ref } = events.putAttachment(request.id, item);
      return { ...metadata, savedPicture: ref };
    });
    return { ...request, attachments };
  }
  #restorePictures(request) {
    if (!request.attachments.some(item => item?.savedPicture)) return request;
    const attachments = request.attachments.map(item => {
      if (!/^[a-f0-9]{32}$/.test(item?.savedPicture ?? '') || item.data !== undefined) return item;
      const { savedPicture, ...metadata } = item;
      const data = this.sessions.events?.attachment(request.id, savedPicture);
      if (!data) throw failure('A saved picture is missing. Add it again before sending.', 'delivery_conflict');
      return { ...metadata, data };
    });
    return { ...request, attachments };
  }
  receipt(messageId, caller = 'local') {
    const key = hash([caller, messageId]);
    return this.#records(this.#paths(key)).receipt;
  }
  wasRead(id, messageId, caller) {
    const key = hash([caller, messageId]);
    const receipt = this.#records(this.#paths(key)).receipt;
    if (!receipt || receipt.error || (receipt.id != null && receipt.id !== id)) return false;
    const turnId = turnOf(key, receipt.attempt);
    return receipt.read === true || this.sessions.events?.tail(id, 0).some(event =>
      event.type === 'turn.accept' && event.turnId === turnId || event.type === 'turn.start' && event.inputId === turnId && !event.tentative) === true;
  }
  status(messageId, caller = 'local', id) {
    if (!/^[a-f0-9]{32}$/.test(messageId ?? '')) throw failure('Choose a valid message number.', 'invalid_argument');
    const { pending, receipt } = this.#records(this.#paths(this.#key(messageId, caller, id)));
    if (receipt) {
      const { request: _request, read, ...status } = receipt;
      return { state: 'done', ...status, ...(this.#trackRead && read ? { read } : {}) };
    }
    return { state: pending ? 'checking' : 'missing' };
  }
  /** Reading an agent's inbox in a tool replaces its still-waiting prompt. */
  async acknowledge(id, messageId, caller, { withdrawHanded = this.sessions.machineInputDelivery?.enabled === true } = {}) {
    const key = hash([caller, messageId]);
    // Acceptance can still be writing its ticket. Never remove a different
    // message, or interrupt one the driver has already taken.
    await this.#active.get(key);
    const receipt = this.#records(this.#paths(key)).receipt;
    if (!receipt || receipt.error) return false;
    const turnId = turnOf(key, receipt.attempt);
    if (withdrawHanded && this.sessions.acknowledgeInput) return this.sessions.acknowledgeInput(id, turnId);
    return this.sessions.dequeue(id, turnId).found;
  }
  async deliver(params, caller = 'local', { chatScoped = false } = {}) {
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
    // A retry can come from another place. Only the message itself decides if it is the same one.
    const digest = hash(request);
    if (params.machine) request.machine = params.machine;
    // Bind an ID to both its sender and its original target/content.
    const key = this.#key(messageId, caller, chatScoped ? id : undefined);
    const paths = this.#paths(key);
    const { pending, receipt } = this.#records(paths);
    const previous = receipt ?? pending;
    if (params.retry === true) {
      if (!previous) throw failure('Helm cannot find the saved message to retry.', 'delivery_not_found');
      const saved = previous.request;
      if ((previous.id ?? saved?.id ?? id) !== id) throw failure('messageId already belongs to a different message', 'delivery_conflict');
      if (receipt?.error?.noWrite && (params.retryFrom == null || params.retryFrom === (receipt.attempt ?? 0)) && !this.#active.has(key)) {
        const stored = saved ?? request;
        if ((saved || receipt.requestDigest ? hash(stored) : digest) !== (receipt.requestDigest ?? receipt.digest)) throw failure('Helm cannot verify the saved message to retry.', 'delivery_conflict');
        const queued = this.sessions.events?.applyQueuedInputEdit?.(id, turnOf(key, receipt.attempt), stored) ?? stored;
        const edited = this.#restorePictures(queued);
        const retry = { key, digest: receipt.digest, request: edited, messageId,
          requestDigest: hash(edited),
          generation: this.sessions.get(id).stopGeneration ?? 0, attempt: (receipt.attempt ?? 0) + 1 };
        this.#write(paths.pending, retry);
        return this.#apply(retry);
      }
    } else if (previous && previous.digest !== digest) throw failure('messageId already belongs to a different message', 'delivery_conflict');
    if (receipt) return this.#result(receipt);
    if (!pending) {
      const session = this.sessions.get(id);
      if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
        throw failure('this session uses terminal input', 'delivery_unsupported');
      }
      // The record outlives a crash, so the chat it names must as well.
      this.sessions.flush?.();
      for (const folder of ['pending', 'receipts']) mkdirSync(join(this.dir, folder), { recursive: true, mode: 0o700 });
      const record = { key, digest, request, ...(request.machine ? { requestDigest: hash(request) } : {}), messageId, generation: session.stopGeneration ?? 0 };
      this.#write(paths.pending, record);
      this.#index(record, key);
    }
    return this.#apply(pending ?? this.#read(paths.pending));
  }
  #apply(record) {
    if (this.#active.has(record.key)) return this.#active.get(record.key);
    const paths = this.#paths(record.key);
    // Register before running input: concurrent retries share this promise.
    const running = Promise.resolve().then(async () => {
      if ((record.requestDigest ?? record.digest) !== hash(record.request)) throw failure('the saved message is damaged; it was not delivered', 'delivery_failed');
      const { receipt } = this.#records(paths);
      if (receipt) { rmSync(paths.pending, { force: true }); return this.#result(receipt); }
      if (this.#stopped) throw failure('Helm is restarting; delivery is pending', 'delivery_pending');
      let result, error;
      const turnId = turnOf(record.key, record.attempt);
      const startOutcome = () => this.sessions.events?.inputStartOutcome?.(record.request.id, turnId);
      try {
        const { id, data, ...options } = record.request;
        const state = this.sessions.turnState(id, turnId);
        const session = this.sessions.get(id);
        if (!state && (session.stopGeneration ?? 0) !== record.generation) {
          throw failure('message cancelled because the thread was stopped', 'delivery_cancelled');
        }
        if (state === 'open' || state === 'done') result = { ok: true, duplicate: true };
        else {
          if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
            throw failure('the accepted message no longer has its original driven session', 'delivery_failed');
          }
          result = await this.sessions.input(id, data, { ...options, turnId, ...(record.messageId ? { messageId: record.messageId } : {}) });
        }
      } catch (err) {
        // Shutdown can detach a writer mid-await. Keep the pending record;
        // the next daemon checks the durable turn before doing anything.
        if (this.#stopped) throw failure('Helm is restarting; delivery is pending', 'delivery_pending');
        const outcome = startOutcome();
        // A refusal before the send path makes a ticket has no write event.
        // Once the writer starts, only an explicit refusal can prove no write.
        const noWrite = !err.deliveryUncertain && !outcome?.accepted && (outcome?.refusal || err.deliveryNotSent === true || err.startRefused
          || err.deliveryNotSent !== false && !!outcome && !outcome.sent);
        error = { message: outcome?.refusal ?? String(err.message ?? err), code: err.code ?? 'delivery_failed', noWrite: !!noWrite };
      }
      const outcome = startOutcome();
      if (!error && outcome?.refusal) error = { message: outcome.refusal, code: 'delivery_failed', noWrite: true };
      const read = this.#trackRead && !error && this.#read(paths.pending)?.read === true;
      let request;
      if (error?.noWrite || !read && !this.#readWhileWriting.has(record.key) && outcome?.queued) request = record.request;
      if (request && !error && !this.#trackRead) request = this.#parkPictures(request);
      const saved = { digest: record.digest, id: record.request.id, messageId: record.messageId,
        ...(record.attempt ? { attempt: record.attempt } : {}), ...(error ? { error } : { result }), ...(read ? { read: true } : {}),
        ...(request ? { request, requestDigest: request !== record.request ? hash(request) : record.requestDigest } : {}) };
      this.sessions.flush?.();
      this.#write(paths.receipt, saved);
      rmSync(paths.pending, { force: true });
      return this.#result(saved);
    }).finally(() => {
      this.#readWhileWriting.delete(record.key);
      this.#active.delete(record.key);
    });
    this.#active.set(record.key, running);
    return running;
  }
  resume() {
    void this.#prepare();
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
