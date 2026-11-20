import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (message, code) => Object.assign(new Error(message), { code });
const validMessage = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const keyOfTicket = ticket => /^local-message-([a-f0-9]{64})$/.exec(ticket ?? '')?.[1];
const ticketOf = key => `local-message-${key}`;
const settled = new Set(['done', 'failed']);

// Claude and Codex use UUIDs on their wire. Derive the same one before any
// write so a replacement daemon can check it even if no reply came back.
export function driverMessageId(ticket) {
  const id = hash(ticket);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
}

const publicState = row => ({
  messageId: row.messageId,
  state: row.state,
  accepted: !!row.acceptedAt,
  revision: row.revision ?? 0,
  ...(row.handledLocally ? { handledLocally: true } : {}),
  ...(row.reason ? { reason: row.reason } : {}),
  ...(row.state === 'failed' ? { safeToRetry: row.safeToRetry === true } : {}),
});

/** One durable record decides whether a message can be sent or accepted. */
export class InputDelivery {
  #active = new Map();
  #checks = new Map();
  #providers = new Map();
  #clients = new Map();
  #lease = randomUUID();
  #stopped = false;

  constructor(sessions, { dir = join(HELM_DIR, 'input-delivery'), log = () => {} } = {}) {
    this.sessions = sessions;
    this.dir = dir;
    this.log = log;
    sessions.inputDelivery = this;
  }

  #read(folder, key) {
    const path = join(this.dir, folder, `${key}.json`);
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null;
  }

  #save(row) {
    row = { ...row, revision: (row.revision ?? 0) + 1 };
    const folder = join(this.dir, 'records');
    const path = join(folder, `${row.key}.json`);
    const temp = `${path}.${randomUUID()}.tmp`;
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    try {
      writeFileSync(temp, JSON.stringify(row), { mode: 0o600, flag: 'wx' });
      renameSync(temp, path);
    } finally { rmSync(temp, { force: true }); }
    this.#index(row);
    if (row.id && row.messageId) this.sessions.emit?.('input-delivery', { id: row.id, delivery: publicState(row) });
    return row;
  }

  #index(row) {
    if (row.providerTurnId) {
      const key = JSON.stringify([row.id, row.providerTurnId]);
      if (settled.has(row.state)) this.#providers.delete(key);
      else this.#providers.set(key, ticketOf(row.key));
    }
    if (row.clientId) {
      const key = JSON.stringify([row.id, row.clientId]);
      if (row.state === 'sent') this.#clients.set(key, ticketOf(row.key));
      else this.#clients.delete(key);
    }
  }

  #get(key) {
    const row = this.#read('records', key);
    if (row) { this.#index(row); return row; }
    // Older releases wrote the prompt and its result to separate files. Their
    // success flag could mean queued, so it cannot migrate as acceptance.
    const pending = this.#read('pending', key), old = this.#read('receipts', key);
    if (!pending && !old) return null;
    const id = pending?.request?.id;
    const known = id && this.sessions.turnState?.(id, ticketOf(key), { confirmDelivery: true });
    const state = old?.error || ['failed', 'removed'].includes(known) ? 'failed'
      : old || known === 'done' || known === 'unconfirmed' ? 'sent' : 'queued';
    const reason = old?.error?.message ?? (state === 'failed' ? 'Helm could not send this message.' : undefined);
    const migrated = this.#save({ ...pending, id, key, digest: old?.digest ?? pending.digest, state,
      ...(reason ? { reason, code: old?.error?.code ?? 'delivery_failed' } : {}) });
    for (const folder of ['pending', 'receipts']) rmSync(join(this.dir, folder, `${key}.json`), { force: true });
    return migrated;
  }

  #byTicket(id, ticket) {
    const key = keyOfTicket(ticket);
    if (!key) return null;
    const row = this.#get(key);
    return row?.id === id ? row : null;
  }

  state(id, ticket) { return this.#byTicket(id, ticket)?.state; }

  claim(id, ticket) {
    const row = this.#byTicket(id, ticket);
    if (!row) return true;
    if (this.#stopped || row.state !== 'queued' && !(row.state === 'claimed' && row.lease !== this.#lease)) return false;
    this.#save({ ...row, state: 'claimed', lease: this.#lease });
    return true;
  }

  sent(id, ticket, providerConversationId) {
    const row = this.#byTicket(id, ticket);
    if (!row) return true;
    if (this.#stopped || row.state !== 'claimed' || row.lease !== this.#lease) return false;
    this.#save({ ...row, state: 'sent', clientId: driverMessageId(ticket), providerConversationId });
    return true;
  }

  release(id, ticket, { refusedBeforeWrite = false } = {}) {
    const row = this.#byTicket(id, ticket);
    if (row?.state === 'claimed' || refusedBeforeWrite && row?.state === 'sent') {
      if (row.providerTurnId) this.#providers.delete(JSON.stringify([row.id, row.providerTurnId]));
      this.#save({ ...row, state: 'queued', lease: undefined, providerTurnId: undefined });
    }
  }

  bind(id, ticket, providerTurnId) {
    const row = this.#byTicket(id, ticket);
    if (!row || !['claimed', 'sent'].includes(row.state) || !providerTurnId) return;
    if (row.providerTurnId && row.providerTurnId !== providerTurnId) return;
    if (!row.providerTurnId) this.#save({ ...row, providerTurnId });
  }

  ticket(id, providerTurnId) { return this.#providers.get(JSON.stringify([id, providerTurnId])); }

  observed(id, clientId) { return this.#clients.get(JSON.stringify([id, clientId])); }

  accept(id, ticket, providerTurnId, { inbox = false, complete = false } = {}) {
    const row = this.#byTicket(id, ticket);
    if (!row) return null;
    if (row.state !== 'sent' && !(inbox && row.state === 'queued')) return null;
    if (providerTurnId && row.providerTurnId && row.providerTurnId !== providerTurnId) return null;
    const next = { ...row, state: inbox || complete ? 'done' : 'accepted', acceptedAt: Date.now() || 1,
      providerTurnId: providerTurnId ?? row.providerTurnId, request: undefined, reason: undefined, lease: undefined };
    return publicState(this.#save(next));
  }

  completeLocal(id, ticket) {
    const row = this.#byTicket(id, ticket);
    if (!row || settled.has(row.state)) return;
    this.#save({ ...row, state: 'done', handledLocally: true, request: undefined, lease: undefined });
  }

  finish(id, providerTurnId, error, { uncertain = false, canCheck = true } = {}) {
    const ticket = this.ticket(id, providerTurnId);
    const row = this.#byTicket(id, ticket);
    if (!row) return;
    if (error && uncertain && canCheck && row.state === 'sent') {
      this.#save({ ...row, reason: String(error) });
      return;
    }
    if (error) return this.fail(id, ticket, error, ['claimed', 'sent'].includes(row.state) && !uncertain);
    if (row.state === 'accepted') this.#save({ ...row, state: 'done' });
    else if (row.state === 'sent') this.fail(id, ticket, 'The agent ended without confirming this message.', false);
  }

  fail(id, ticket, error, safeToRetry) {
    if (this.#stopped) return;
    const row = this.#byTicket(id, ticket);
    if (!row || settled.has(row.state)) return;
    this.#save({ ...row, state: 'failed', reason: String(error?.message ?? error),
      code: error?.code ?? 'delivery_failed', safeToRetry, request: undefined, lease: undefined });
  }

  unknown(id, ticket, reason) {
    const row = this.#byTicket(id, ticket);
    if (row?.state === 'sent' && row.reason !== reason) this.#save({ ...row, reason });
  }

  processExited(id, reason, canCheck) {
    const entries = [...this.#clients, ...this.#providers];
    const tickets = new Set(entries.filter(([key]) => JSON.parse(key)[0] === id).map(([, ticket]) => ticket));
    for (const ticket of tickets) {
      const state = this.state(id, ticket);
      if (state === 'sent' && canCheck) this.unknown(id, ticket, reason);
      else if (state) this.fail(id, ticket, reason, state === 'claimed');
    }
  }

  #reply(row, extra = {}) {
    const delivery = publicState(row);
    if (row.state === 'failed' && !row.acceptedAt) {
      return { state: 'done', delivery, error: { message: row.reason, code: row.code } };
    }
    if (row.acceptedAt || row.handledLocally) return { state: 'done', delivery, result: { ...extra, ok: true, delivery } };
    return { state: 'checking', delivery, result: { ...extra, ok: true, queued: true, delivery } };
  }

  status(messageId, caller = 'local') {
    if (!validMessage(messageId)) throw failure('Choose a valid message number.', 'invalid_argument');
    const row = this.#get(hash([caller, messageId]));
    return row ? this.#reply({ ...row, messageId }) : { state: 'missing' };
  }

  async check(messageId, caller = 'local') {
    if (!validMessage(messageId)) return this.status(messageId, caller);
    const key = hash([caller, messageId]);
    const row = this.#get(key);
    if (row?.state !== 'sent' || !row.id || !this.sessions.checkInputDelivery) return this.status(messageId, caller);
    if (!this.#checks.has(key)) {
      const check = Promise.resolve(this.sessions.checkInputDelivery(row.id, ticketOf(key), row))
        .catch(() => {}).finally(() => this.#checks.delete(key));
      this.#checks.set(key, check);
    }
    await this.#checks.get(key);
    return this.status(messageId, caller);
  }

  receipt(messageId, caller = 'local') {
    const status = this.status(messageId, caller);
    return status.state === 'done' ? status : null;
  }

  async acknowledge(id, messageId, caller) {
    const key = hash([caller, messageId]);
    await this.#active.get(key);
    if (this.#get(key)?.id !== id) return false;
    return this.sessions.dequeue(id, ticketOf(key), { agentRead: true }).found;
  }

  async deliver(params, caller = 'local') {
    if (this.#stopped) throw failure('Helm is restarting. Delivery is pending.', 'delivery_pending');
    const { id, messageId, data, attachments = [], references = [], delivery = 'auto' } = params;
    if (!validMessage(messageId) || typeof id !== 'string' || typeof data !== 'string'
        || params.raw || !Array.isArray(attachments) || !Array.isArray(references)) {
      throw failure('invalid reliable message', 'invalid_argument');
    }
    const source = params.source === 'agent' ? 'agent' : 'user';
    const history = ['compact', 'full'].includes(params.history) ? params.history : undefined;
    const request = { id, data, attachments, references, delivery, ...(source === 'agent' ? { source } : {}), ...(history ? { history } : {}) };
    const digest = hash(request), key = hash([caller, messageId]);
    let row = this.#get(key);
    if (row && row.digest !== digest) throw failure('messageId already belongs to a different message', 'delivery_conflict');
    if (!row) {
      const session = this.sessions.get(id);
      if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
        throw failure('this session uses terminal input', 'delivery_unsupported');
      }
      this.sessions.flush?.();
      row = this.#save({ key, id, digest, request, messageId, generation: session.stopGeneration ?? 0, state: 'queued' });
    }
    return this.#apply(row);
  }

  #apply(row) {
    const { key } = row;
    if (this.#active.has(key)) return this.#active.get(key);
    const running = Promise.resolve().then(async () => {
      let current = this.#get(key);
      let extra;
      if (current.state === 'queued' && !this.#stopped) {
        const { id, request, messageId, generation } = current, ticket = ticketOf(key);
        try {
          const session = this.sessions.get(id);
          if (request == null) throw failure('The saved message is missing.', 'delivery_failed');
          if (hash(request) !== current.digest) throw failure('The saved message changed on disk. Helm did not send it.', 'delivery_failed');
          if ((session.stopGeneration ?? 0) !== generation) {
            throw failure('Helm stopped the chat before sending this message.', 'delivery_cancelled');
          }
          if (!session.driver || session.external || session.nativeChat || session.nativeCli) {
            throw failure('The chat can no longer take this saved message.', 'delivery_failed');
          }
          if (!this.sessions.turnState?.(id, ticket)) {
            const { data, id: _id, ...options } = request;
            extra = await this.sessions.input(id, data, { ...options, turnId: ticket, messageId });
          }
        } catch (error) {
          if (!this.#stopped && error.code !== 'delivery_pending') {
            const state = this.state(id, ticket);
            if (state !== 'accepted' && state !== 'done') this.fail(id, ticket, error, state !== 'sent' || error.deliveryNotSent === true);
          }
        }
        current = this.#get(key);
      }
      if (this.#stopped) throw failure('Helm is restarting. Delivery is pending.', 'delivery_pending');
      const status = this.#reply(current, extra);
      if (status.error) throw failure(status.error.message, status.error.code);
      return status.result;
    }).finally(() => this.#active.delete(key));
    this.#active.set(key, running);
    return running;
  }

  resume() {
    const keys = new Set();
    for (const folder of ['records', 'pending']) {
      const dir = join(this.dir, folder);
      if (existsSync(dir)) for (const name of readdirSync(dir)) if (/^[a-f0-9]{64}\.json$/.test(name)) keys.add(name.slice(0, -5));
    }
    for (const key of keys) {
      try {
        let row = this.#get(key);
        if (row.state === 'claimed' && row.lease !== this.#lease) row = this.#save({ ...row, state: 'queued', lease: undefined });
        this.#index(row);
        if (row.state === 'queued') void this.#apply(row).catch(error => this.log(`message recovery: ${error.message}`));
        if (row.state === 'sent' && row.id) void this.#checkSaved(row);
      } catch (error) { this.log(`message recovery: ${error.message}`); }
    }
  }

  async #checkSaved(row) {
    try { await this.sessions.checkInputDelivery?.(row.id, ticketOf(row.key), row); }
    catch { /* The owner can check again without sending another copy. */ }
  }

  stop() { this.#stopped = true; }
}
