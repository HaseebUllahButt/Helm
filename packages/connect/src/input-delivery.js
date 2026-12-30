export { LegacyInputDelivery as InputDelivery } from './legacy-input-delivery.js';

import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';
import { missingFolderNote } from '@helm/protocol/reliable-input';

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const failure = (message, code) => Object.assign(new Error(message), { code });
const validMessage = id => typeof id === 'string' && /^[a-f0-9]{32}$/.test(id);
const keyOfTicket = ticket => /^local-message-([a-f0-9]{64})(?:-\d+)?$/.exec(ticket ?? '')?.[1];
const ticketOf = (key, attempt) => `local-message-${key}${attempt ? `-${attempt}` : ''}`;
const rowTicket = row => ticketOf(row.key, row.attempt);
const chatMessage = (id, messageId) => JSON.stringify([id, messageId]);
const settled = new Set(['done', 'failed']);
const handed = new Set(['sent', 'uncertain']);
const canAccept = row => handed.has(row.state) || row.state === 'claimed' && row.dispatching
  || (row.state === 'failed' && row.clientId && !row.acceptedAt && !row.discarded && !row.startRefused);
const neverWritten = row => row.safeToRetry === true && !row.acceptedAt
  && (row.startRefused === true || !row.clientId && !row.writeStarted);
const canRetry = row => !row.acceptedAt && (row.discarded === true || neverWritten(row));
const evidence = row => row.acceptedAt || row.handledLocally ? 2 : row.writeStarted || row.clientId || handed.has(row.state) ? 1 : 0;
const timed = row => row.state === 'claimed' || row.state === 'sent' || row.state === 'uncertain' && row.failAt;
export const INPUT_RECEIPT_MS = 60_000;

// Claude and Codex use UUIDs on their wire. Derive the same one before any
// write so a replacement daemon can check it even if no reply came back.
export function driverMessageId(ticket) {
  const id = hash(ticket);
  return `${id.slice(0, 8)}-${id.slice(8, 12)}-4${id.slice(13, 16)}-8${id.slice(17, 20)}-${id.slice(20, 32)}`;
}

const publicState = row => {
  const noWrite = neverWritten(row);
  return {
    messageId: row.messageId,
    state: row.state,
    accepted: !!row.acceptedAt,
    revision: row.revision ?? 0,
    ...(row.handledLocally ? { handledLocally: true } : {}),
    ...(row.reason ? { reason: row.reason } : {}),
    ...(row.state === 'failed' ? { safeToRetry: canRetry(row), ...(noWrite ? { noWrite: true } : {}) } : {}),
  };
};

/** One durable record decides whether a message can be sent or accepted. */
export class NumberedInputDelivery {
  #active = new Map();
  #checks = new Map();
  #providers = new Map();
  #clients = new Map();
  #messages = new Map();
  #inProgress = new Map();
  #uncertainChats = new Map();
  #lastActivity = new Map();
  #deadlines = new Map();
  #guards = new Map();
  #lease = randomUUID();
  #stopped = false;

  constructor(sessions, { dir = join(HELM_DIR, 'input-delivery'), log = () => {}, claimMs = 30_000, receiptMs = INPUT_RECEIPT_MS, legacy } = {}) {
    this.sessions = sessions;
    this.dir = dir;
    this.log = log;
    this.claimMs = claimMs;
    this.receiptMs = receiptMs;
    this.legacy = legacy;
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
    this.#arm(row);
    if (row.id && row.messageId) this.sessions.emit?.('input-delivery', { id: row.id, delivery: publicState(row) });
    return row;
  }

  #index(row) {
    if (row.id && row.messageId) {
      const key = chatMessage(row.id, row.messageId);
      const known = this.#messages.get(key);
      // Older daemons could store one record per device. Keep the one with
      // the most evidence when they share a message number.
      if (!known || known.key === row.key || evidence(row) > known.evidence) {
        this.#messages.set(key, { key: row.key, evidence: evidence(row) });
      }
    }
    const inChat = this.#inProgress.get(row.id) ?? new Set();
    if (['queued', 'claimed', 'sent', 'uncertain', 'accepted'].includes(row.state)) inChat.add(rowTicket(row));
    else inChat.delete(rowTicket(row));
    if (inChat.size) this.#inProgress.set(row.id, inChat);
    else { this.#inProgress.delete(row.id); this.#lastActivity.delete(row.id); }
    const uncertain = this.#uncertainChats.get(row.id) ?? new Set();
    if (row.state === 'uncertain') uncertain.add(row.key);
    else uncertain.delete(row.key);
    if (uncertain.size) this.#uncertainChats.set(row.id, uncertain);
    else this.#uncertainChats.delete(row.id);
    if (row.providerTurnId) {
      const key = JSON.stringify([row.id, row.providerTurnId]);
      if (settled.has(row.state) && !canAccept(row)) this.#providers.delete(key);
      else this.#providers.set(key, rowTicket(row));
    }
    if (row.clientId) {
      const key = JSON.stringify([row.id, row.clientId]);
      if (canAccept(row)) this.#clients.set(key, rowTicket(row));
      else this.#clients.delete(key);
    }
  }

  #get(key) {
    const row = this.#read('records', key);
    if (row) {
      // The old daemon lost its link during the write. Only a writer that
      // drops a repeated number can safely take the same request again.
      if (!this.#stopped && row.state === 'claimed' && row.dispatching && !row.replayable && row.boot !== this.#lease) {
        return this.#save({ ...row, state: 'uncertain', lease: undefined, failAt: Date.now() + this.receiptMs,
          reason: 'The agent may have received this message. Check again.' });
      }
      this.#index(row);
      return row;
    }
    if (this.legacy) return null;
    // Older releases wrote the prompt and its result to separate files. Their
    // success flag could mean queued, so it cannot migrate as acceptance.
    const pending = this.#read('pending', key), old = this.#read('receipts', key);
    if (!pending && !old) return null;
    const id = pending?.request?.id;
    const known = id && this.sessions.turnState?.(id, ticketOf(key), { confirmDelivery: true });
    const state = old?.error || ['failed', 'removed'].includes(known) ? 'failed'
      : old || known === 'done' || known === 'unconfirmed' ? 'sent' : 'queued';
    const reason = old?.error?.message ?? (state === 'failed' ? 'Helm could not send this message.' : undefined);
    const migrated = this.#save({ ...pending, id, key, digest: old?.digest ?? pending?.digest, state,
      ...(reason ? { reason, code: old?.error?.code ?? 'delivery_failed' } : {}) });
    for (const folder of ['pending', 'receipts']) rmSync(join(this.dir, folder, `${key}.json`), { force: true });
    return migrated;
  }

  #byTicket(id, ticket) {
    const key = keyOfTicket(ticket);
    if (!key) return null;
    const row = this.#get(key);
    return row?.id === id && rowTicket(row) === ticket ? row : null;
  }

  async checkTicket(id, ticket) {
    const row = this.#byTicket(id, ticket);
    if (!row?.messageId) return false;
    const result = await this.check(row.messageId, undefined, id);
    return result.delivery?.accepted === true;
  }

  state(id, ticket) { return this.#byTicket(id, ticket)?.state; }
  hasPending(id) { return this.#inProgress.has(id); }

  claim(id, ticket) {
    const row = this.#byTicket(id, ticket);
    if (!row) return this.#legacyTicket(id, ticket);
    if (this.#stopped || row.state !== 'queued' && !(row.state === 'claimed' && row.boot !== this.#lease)) return false;
    this.#save({ ...row, state: 'claimed', boot: this.#lease, lease: randomUUID(), dispatching: undefined,
      replayable: undefined, due: Date.now() + this.claimMs });
    return true;
  }

  lease(id, ticket) { return this.#byTicket(id, ticket)?.lease; }
  isDispatching(id, ticket) { return this.#byTicket(id, ticket)?.dispatching === true; }

  beginWrite(id, ticket, lease, { replayable = false, local = false, providerConversationId } = {}) {
    const row = this.#byTicket(id, ticket);
    if (this.#stopped || row?.state !== 'claimed' || row.boot !== this.#lease || row.lease !== lease || row.dispatching) return false;
    if (!local) this.#save({ ...row, dispatching: true, replayable, clientId: driverMessageId(ticket),
      providerConversationId, due: Date.now() + this.receiptMs });
    return true;
  }

  sent(id, ticket, providerConversationId, lease) {
    const row = this.#byTicket(id, ticket);
    if (!row) return this.#legacyTicket(id, ticket);
    if (this.#stopped || row.boot !== this.#lease) return false;
    if (row.state !== 'claimed' && !(row.state === 'uncertain' && row.dispatching)
      || lease && row.lease !== lease) return false;
    this.#save({ ...row, state: 'sent', writeStarted: true, dispatching: undefined, replayable: undefined,
      clientId: driverMessageId(ticket), providerConversationId, due: Date.now() + this.receiptMs });
    return true;
  }

  #legacyTicket(id, ticket) {
    return !keyOfTicket(ticket) || this.holdsLegacy(id, ticket);
  }

  holdsLegacy(id, ticket) {
    const key = keyOfTicket(ticket);
    return !!key && this.legacy?.hasTicket(id, key, ticket) === true;
  }

  release(id, ticket, { refusedBeforeWrite = false } = {}) {
    const row = this.#byTicket(id, ticket);
    if (row?.state === 'claimed' || refusedBeforeWrite && ['sent', 'uncertain'].includes(row?.state)) {
      if (row.providerTurnId) this.#providers.delete(JSON.stringify([row.id, row.providerTurnId]));
      if (row.clientId) this.#clients.delete(JSON.stringify([row.id, row.clientId]));
      this.#save({ ...row, state: 'queued', lease: undefined, due: undefined, providerTurnId: undefined, clientId: undefined,
        dispatching: undefined, replayable: undefined });
    }
  }

  guard(id, ticket, operation, requeue) {
    const row = this.#byTicket(id, ticket);
    if (!row) return operation();
    const wait = new Promise(resolve => this.#guards.set(row.key, { resolve, requeue }));
    return Promise.race([wait, operation()]);
  }

  #isTerminalClaude(row) {
    if (!row.terminal) return false;
    if (row.terminalClaude) return true;
    try {
      const chat = this.sessions.get(row.id);
      return chat.nativeChat && chat.engine === 'claude';
    } catch { return false; }
  }

  #arm(row) {
    clearTimeout(this.#deadlines.get(row.key));
    this.#deadlines.delete(row.key);
    if (!timed(row)) {
      this.#guards.delete(row.key);
      return;
    }
    const due = row.state === 'uncertain' ? row.failAt : row.due;
    if (this.#stopped || !due) return;
    const expire = () => {
      const current = this.#get(row.key);
      if (this.#stopped || current?.revision !== row.revision) return;
      const ticket = rowTicket(row);
      const guard = this.#guards.get(row.key);
      if (handed.has(row.state)) {
        const now = Date.now();
        const activeUntil = (this.#lastActivity.get(row.id) ?? -Infinity) + this.receiptMs;
        const next = this.sessions.inputHasLiveTool?.(row.id) ? now + this.receiptMs : activeUntil;
        if (next > now) {
          this.#save(row.dispatching
            ? { ...current, failAt: next }
            : { ...current, state: 'sent', due: next, failAt: undefined, reason: undefined });
          guard?.resolve();
          return;
        }
      }
      if (row.state === 'claimed' && !row.dispatching) {
        this.release(row.id, ticket);
        guard?.requeue?.(current);
      } else if (row.state === 'sent' || row.state === 'claimed') {
        this.unknown(row.id, ticket, 'The agent has not confirmed this message. Check again.');
      } else {
        const reason = 'Helm could not confirm that the agent read this message.';
        this.fail(row.id, ticket, reason, false);
        this.sessions.deliveryExpired?.(row.id, ticket, reason);
      }
      guard?.resolve();
    };
    const timer = setTimeout(() => {
      if (handed.has(row.state) && this.#isTerminalClaude(row) && this.sessions.checkInputDelivery) {
        void this.#checkSaved(row).finally(expire);
      } else expire();
    }, Math.max(0, due - Date.now()));
    timer.unref();
    this.#deadlines.set(row.key, timer);
  }

  /** Agent traffic proves liveness. Only a numbered receipt proves delivery. */
  activity(id) {
    if (this.#stopped || !this.#inProgress.has(id)) return;
    const now = Date.now();
    this.#lastActivity.set(id, now);
    for (const key of this.#uncertainChats.get(id) ?? []) {
      const row = this.#get(key);
      if (row?.state === 'uncertain') this.#save(row.dispatching
        ? { ...row, failAt: now + this.receiptMs }
        : { ...row, state: 'sent', reason: undefined, failAt: undefined, due: now + this.receiptMs });
    }
  }

  bind(id, ticket, providerTurnId) {
    const row = this.#byTicket(id, ticket);
    if (!row || !['claimed', ...handed].includes(row.state) || !providerTurnId) return;
    if (row.providerTurnId && row.providerTurnId !== providerTurnId) return;
    if (!row.providerTurnId) this.#save({ ...row, providerTurnId });
  }

  ticket(id, providerTurnId) { return this.#providers.get(JSON.stringify([id, providerTurnId])); }

  observed(id, clientId) { return this.#clients.get(JSON.stringify([id, clientId])); }

  terminalReceipt(id, clientId) {
    if (!clientId) return;
    const ticket = this.observed(id, clientId);
    const row = this.#byTicket(id, ticket);
    if (row && this.#isTerminalClaude(row)) return this.accept(id, ticket, undefined, { complete: true });
  }

  accept(id, ticket, providerTurnId, { inbox = false, complete = false } = {}) {
    const row = this.#byTicket(id, ticket);
    if (!row) return null;
    if (!canAccept(row) && !(inbox && row.state === 'queued')) return null;
    if (providerTurnId && row.providerTurnId && row.providerTurnId !== providerTurnId) return null;
    const next = { ...row, state: inbox || complete ? 'done' : 'accepted', acceptedAt: Date.now() || 1,
      writeStarted: !inbox || row.writeStarted, dispatching: undefined, replayable: undefined,
      providerTurnId: providerTurnId ?? row.providerTurnId, request: undefined, reason: undefined, code: undefined, safeToRetry: undefined, lease: undefined };
    return publicState(this.#save(next));
  }

  completeLocal(id, ticket) {
    const row = this.#byTicket(id, ticket);
    if (this.#stopped || !row || settled.has(row.state)) return;
    this.#save({ ...row, state: 'done', handledLocally: true, request: undefined, lease: undefined });
  }

  finish(id, providerTurnId, error, { uncertain = false, canCheck = true } = {}) {
    const ticket = this.ticket(id, providerTurnId);
    const row = this.#byTicket(id, ticket);
    if (!row) return;
    if (error?.deliveryNotSent === true) return this.fail(id, ticket, error, true);
    if (error && uncertain && canCheck && (handed.has(row.state) || row.dispatching)) {
      this.unknown(id, ticket, String(error));
      return;
    }
    if (error) return this.fail(id, ticket, error, row.state === 'claimed' && !row.dispatching || handed.has(row.state) && !uncertain);
    if (row.state === 'accepted') this.#save({ ...row, state: 'done' });
    else if (handed.has(row.state)) this.fail(id, ticket, 'The agent ended without confirming this message.', false);
  }

  fail(id, ticket, error, safeToRetry) {
    if (this.#stopped) return;
    const row = this.#byTicket(id, ticket);
    const discarded = error?.deliveryDiscarded === true || undefined;
    const lateRefusal = row?.state === 'failed' && error?.deliveryNotSent === true && canAccept(row);
    if (!row || (discarded ? !row.clientId || row.acceptedAt || !canAccept(row) : settled.has(row.state) && !lateRefusal)) return;
    const guard = this.#guards.get(row.key);
    const startRefused = (error?.startRefused === true || error?.deliveryNotSent === true && safeToRetry) && !row.acceptedAt ? true : undefined;
    this.#save({ ...row, state: 'failed', reason: String(error?.message ?? error),
      code: error?.code ?? 'delivery_failed', safeToRetry, startRefused, discarded,
      request: canRetry({ ...row, safeToRetry, startRefused, discarded }) ? row.request : undefined, lease: undefined });
    guard?.resolve();
    return true;
  }

  unknown(id, ticket, reason) {
    const row = this.#byTicket(id, ticket);
    if (!row || !handed.has(row.state) && !(row.state === 'claimed' && row.dispatching)) return;
    const failAt = row.failAt ?? Date.now() + this.receiptMs;
    if (row.state !== 'uncertain' || row.reason !== reason || row.failAt !== failAt) this.#save({ ...row, state: 'uncertain', reason, failAt });
  }

  processExited(id, reason) {
    for (const ticket of this.#inProgress.get(id) ?? []) {
      const state = this.state(id, ticket);
      if (!state || state === 'queued') continue;
      this.fail(id, ticket, reason, state === 'claimed' && !this.#byTicket(id, ticket)?.dispatching);
    }
  }

  cancelUnwritten(id, generation, reason) {
    for (const ticket of this.#inProgress.get(id) ?? []) {
      const row = this.#byTicket(id, ticket);
      if (row && row.generation !== generation && (row.state === 'queued' || row.state === 'claimed' && !row.dispatching)) {
        this.fail(id, ticket, reason, true);
      }
    }
  }

  #reply(row, extra = {}) {
    const delivery = publicState(row);
    if (row.id) {
      let path;
      try { path = this.sessions.get(row.id).folderLost?.path; } catch { /* chat was removed */ }
      if (path) delivery.folderNotice = missingFolderNote(path);
    }
    if (row.state === 'failed' && !row.acceptedAt) {
      return { state: 'done', delivery, error: { message: row.reason, code: row.code } };
    }
    if (row.acceptedAt || row.handledLocally) return { state: 'done', delivery, result: { ...extra, ok: true, delivery } };
    return { state: 'checking', delivery, result: { ...extra, ok: true, queued: true, delivery } };
  }

  #find(messageId, caller, id) {
    const own = this.#get(hash([caller, messageId]));
    if (id == null) return own;
    const key = this.#messages.get(chatMessage(id, messageId))?.key;
    return key ? this.#get(key) : null;
  }

  status(messageId, caller = 'local', id) {
    if (!validMessage(messageId)) throw failure('Choose a valid message number.', 'invalid_argument');
    const row = this.#find(messageId, caller, id);
    return row ? this.#reply({ ...row, messageId }) : { state: 'missing', ...(id != null ? { chatScoped: true } : {}) };
  }

  async check(messageId, caller = 'local', id) {
    if (!validMessage(messageId)) return this.status(messageId, caller, id);
    const row = this.#find(messageId, caller, id);
    if (!row || row.terminal && !this.#isTerminalClaude(row) || !handed.has(row.state) || !row.id || !this.sessions.checkInputDelivery) return this.status(messageId, caller, id);
    const { key } = row;
    if (!this.#checks.has(key)) {
      const check = Promise.resolve(this.sessions.checkInputDelivery(row.id, rowTicket(row), row))
        .catch(() => {}).finally(() => this.#checks.delete(key));
      this.#checks.set(key, check);
    }
    await this.#checks.get(key);
    return this.status(messageId, caller, id);
  }

  receipt(messageId, caller = 'local') {
    const status = this.status(messageId, caller);
    return status.state === 'done' ? status : null;
  }

  async acknowledge(id, messageId, caller) {
    const key = hash([caller, messageId]);
    await this.#active.get(key);
    const row = this.#get(key);
    if (row?.id !== id) return false;
    return this.sessions.acknowledgeInput?.(id, rowTicket(row)) ?? this.sessions.dequeue(id, rowTicket(row), { agentRead: true }).found;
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
    // A retry can come from another place. Only the message itself decides if it is the same one.
    const digest = hash(request), key = hash([caller, messageId]);
    if (params.machine) request.machine = params.machine;
    const own = this.#get(key);
    if (own?.id != null && own.id !== id) throw failure('messageId already belongs to a different message', 'delivery_conflict');
    const known = this.#messages.get(chatMessage(id, messageId))?.key;
    let row = known && known !== key ? this.#get(known) : own;
    const retry = params.retry === true;
    if (row && row.digest !== digest && !retry) {
      throw failure('messageId already belongs to a different message', 'delivery_conflict');
    }
    if (retry) {
      if (!row) throw failure('Helm cannot find the saved message to retry.', 'delivery_not_found');
      if (row.state === 'failed' && canRetry(row) && (params.retryFrom == null || params.retryFrom === row.revision)
          && !this.#active.has(row.key)) {
        const saved = row.request ?? request;
        if ((row.request || row.requestDigest ? hash(saved) : digest) !== (row.requestDigest ?? row.digest)) throw failure('Helm cannot verify the saved message to retry.', 'delivery_conflict');
        const current = this.sessions.events?.applyQueuedInputEdit?.(id, rowTicket(row), saved) ?? saved;
        const session = this.sessions.get(id);
        if (row.clientId) this.#clients.delete(JSON.stringify([row.id, row.clientId]));
        if (row.providerTurnId) this.#providers.delete(JSON.stringify([row.id, row.providerTurnId]));
        row = this.#save({ ...row, request: current, requestDigest: hash(current),
          state: 'queued', attempt: (row.attempt ?? 0) + 1,
          generation: session.stopGeneration ?? 0, reason: undefined, code: undefined, safeToRetry: undefined, failAt: undefined,
          startRefused: undefined, discarded: undefined, writeStarted: undefined, dispatching: undefined, replayable: undefined,
          clientId: undefined, providerTurnId: undefined });
      }
    }
    if (!row) {
      const session = this.sessions.get(id);
      const terminal = session.nativeChat || session.nativeCli || !session.driver && !session.external;
      this.sessions.flush?.();
      row = this.#save({ key, id, digest, request, ...(request.machine ? { requestDigest: hash(request) } : {}), messageId, generation: session.stopGeneration ?? 0, state: 'queued',
        ...(terminal ? { terminal: true } : {}), ...(session.nativeChat && session.engine === 'claude' ? { terminalClaude: true } : {}) });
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
        const { id, request, messageId, generation } = current, ticket = rowTicket(current);
        try {
          const session = this.sessions.get(id);
          if (request == null) throw failure('The saved message is missing.', 'delivery_failed');
          if (hash(request) !== (current.requestDigest ?? current.digest)) throw failure('The saved message changed on disk. Helm did not send it.', 'delivery_failed');
          if ((session.stopGeneration ?? 0) !== generation) {
            throw failure('Helm stopped the chat before sending this message.', 'delivery_cancelled');
          }
          if (current.terminal) {
            if (!this.claim(id, ticket)) throw failure('Helm is checking this message.', 'delivery_pending');
            const { data, id: _id, ...options } = request;
            const lease = this.lease(id, ticket);
            const terminalDelivery = {
              number: driverMessageId(ticket), claude: current.terminalClaude,
              completeLocal: () => {
                if (this.lease(id, ticket) === lease) this.completeLocal(id, ticket);
              },
              beforeWrite: (replayable = false) => {
                if (!this.beginWrite(id, ticket, lease, { replayable })) throw failure('Helm is checking this message.', 'delivery_pending');
                return () => this.sent(id, ticket, undefined, lease);
              },
            };
            extra = await this.guard(id, ticket, () => this.sessions.input(id, data, { ...options, terminalDelivery }), () => setImmediate(() => {
              const queued = this.#get(key);
              if (queued?.state === 'queued' && !this.#stopped) void this.#apply(queued).catch(error => this.log(error.message));
            }));
          } else if (!session.driver && !session.external || session.nativeChat || session.nativeCli) {
            throw failure('The chat can no longer take this saved message.', 'delivery_failed');
          } else if (!this.sessions.turnState?.(id, ticket)) {
            const { data, id: _id, ...options } = request;
            extra = await this.sessions.input(id, data, { ...options, turnId: ticket, messageId });
          }
        } catch (error) {
          if (!this.#stopped && error.code !== 'delivery_pending') {
            const state = this.state(id, ticket);
            if (state !== 'accepted' && state !== 'done') {
              if (error.deliveryNotSent !== true && this.#byTicket(id, ticket)?.dispatching) this.unknown(id, ticket, String(error.message ?? error));
              else this.fail(id, ticket, error, !handed.has(state) || error.deliveryNotSent === true);
            }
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
    for (const folder of this.legacy ? ['records'] : ['records', 'pending']) {
      const dir = join(this.dir, folder);
      if (existsSync(dir)) for (const name of readdirSync(dir)) if (/^[a-f0-9]{64}\.json$/.test(name)) keys.add(name.slice(0, -5));
    }
    for (const key of keys) {
      try {
        let row = this.#get(key);
        if (row.state === 'claimed' && row.boot !== this.#lease) row = this.#save({ ...row, state: 'queued', lease: undefined,
          dispatching: undefined, replayable: undefined, clientId: undefined });
        this.#index(row);
        if (row.state === 'uncertain' && !row.failAt) {
          this.unknown(row.id, rowTicket(row), row.reason ?? 'The agent has not confirmed this message. Check again.');
        } else if (handed.has(row.state)) {
          // Activity seen by the old daemon may have been lost. Start a
          // full silence period before its replacement can expire the send.
          const deadline = row.state === 'uncertain' ? 'failAt' : 'due';
          const fresh = Date.now() + this.receiptMs;
          if ((row[deadline] ?? 0) < fresh) row = this.#save({ ...row, [deadline]: fresh });
          else this.#arm(row);
        } else if (timed(row)) this.#arm(row);
        if (row.state === 'queued') void this.#apply(row).catch(error => this.log(`message recovery: ${error.message}`));
        if (handed.has(row.state) && row.id && (!row.terminal || this.#isTerminalClaude(row))) void this.#checkSaved(row);
      } catch (error) { this.log(`message recovery: ${error.message}`); }
    }
  }

  async #checkSaved(row) {
    try { await this.sessions.checkInputDelivery?.(row.id, rowTicket(row), row); }
    catch { /* The owner can check again without sending another copy. */ }
  }

  stop() {
    this.#stopped = true;
    for (const timer of this.#deadlines.values()) clearTimeout(timer);
    this.#deadlines.clear();
    for (const guard of this.#guards.values()) guard.resolve();
    this.#guards.clear();
  }
}
