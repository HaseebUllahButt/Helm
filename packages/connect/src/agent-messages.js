import { mkdirSync, existsSync, readFileSync, readdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { isLegacyInputReceipt, numberedDeliveryEnabled } from '@helm/protocol/reliable-input';
import { HELM_DIR } from './paths.js';
import { NumberedInputDelivery } from './input-delivery.js';

const validId = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
const fail = (message, code = 'invalid_argument') => Object.assign(new Error(message), { code });
const key = message => `${String(message.at).padStart(16, '0')}:${message.id}`;
const same = (a, b) => a.env === b.env && a.id === b.id;
const refusals = new Set(['delivery_failed', 'delivery_cancelled', 'delivery_unsupported', 'delivery_conflict', 'invalid_argument']);
const stoppedRecipient = 'The recipient is stopped or archived; it was not woken.';

/** Short, attributed exchanges. Provider sessions/history never move between agents. */
export class AgentMessages {
  #active = new Map();
  #replies = new Map();
  constructor({ sessions, delivery, machineDelivery, self, rpc, emit = () => {}, dir = join(HELM_DIR, 'agent-messages') }) {
    Object.assign(this, { sessions, delivery, machineDelivery, self, rpc, emit, dir });
  }
  #legacy(record) {
    if (!record) return this.machineDelivery ? this.machineDelivery.enabled !== true : !(this.delivery instanceof NumberedInputDelivery);
    // Main's saved messages had neither field. Their queue entry remains
    // on the legacy route after the setting changes.
    return record.legacyDelivery ?? (record.accepted === undefined);
  }
  address(id, callerThreadId) {
    const s = this.sessions.get(id);
    if (!s.driver || s.external || s.nativeChat || s.nativeCli) throw fail('Choose an agent chat managed by Helm.');
    if (callerThreadId && (s.engine !== 'codex' || s.engineSessionId !== callerThreadId)) {
      throw fail('The calling Codex thread does not match its Helm chat.');
    }
    return { env: this.self, id: s.id, title: s.title, engine: s.engine, model: s.model || s.engineModel || null };
  }
  #folder(id) {
    // Session IDs from our own index only; never use a remote name as a path.
    this.sessions.get(id);
    if (!/^[a-zA-Z0-9._:-]+$/.test(id)) throw fail('Invalid chat ID.');
    return join(this.dir, id);
  }
  #read(sessionId, id) {
    if (!validId(id)) throw fail('Invalid message ID.');
    const folder = this.#folder(sessionId);
    if (!existsSync(folder)) return null;
    const name = readdirSync(folder).find(name => name.endsWith(`-${id}.json`));
    return name ? JSON.parse(readFileSync(join(folder, name), 'utf8')) : null;
  }
  #save(record) {
    const local = new Set([record.from, record.to].filter(a => a.env === this.self).map(a => a.id));
    for (const id of local) {
      try { this.sessions.get(id); } catch { continue; } // A removed peer's history stays removed.
      const folder = this.#folder(id);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      const file = join(folder, `${String(record.at).padStart(16, '0')}-${record.id}.json`), temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
      const previous = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null;
      const legacy = this.#legacy(record);
      const preserve = !legacy && !record.accepted && (previous?.accepted || previous?.status === 'failed' && record.status !== 'failed');
      const written = preserve ? previous : record;
      const { legacyDelivery, accepted, ...fields } = written;
      const readAt = previous?.readAt ?? written.readAt;
      try {
        writeFileSync(temp, JSON.stringify({ ...fields, ...(!legacy ? { legacyDelivery, accepted } : {}), ...(readAt ? { readAt } : {}) }), { mode: 0o600, flag: 'wx' });
        renameSync(temp, file);
      }
      finally { rmSync(temp, { force: true }); }
    }
    this.emit({ sessionIds: [...local] }); // Text stays in the requested history, not every device's event stream.
  }
  async list(id, { before, limit = 30, consume = false, callerThreadId, from, unread = false } = {}) {
    const owner = this.address(id, consume ? callerThreadId : undefined);
    const children = await this.sessions.list({ parentId: id });
    const ids = new Set([id, ...children.filter(s => s.delegation?.parentId === id).map(s => s.id)]);
    // Sort small filenames first, then read only this page's bodies. Opening
    // Agents must not parse years of other agents' conversations.
    const paths = new Map();
    for (const sid of ids) {
      const folder = this.#folder(sid);
      if (!existsSync(folder)) continue;
      for (const file of readdirSync(folder)) {
        if (!/^\d{16}-[a-f0-9]{32}\.json$/.test(file)) continue;
        const cursor = file.slice(0, -5).replace('-', ':');
        if (!before || cursor < before) paths.set(cursor, join(folder, file));
      }
    }
    const size = Math.max(1, Math.min(50, Number(limit) || 30));
    const keys = [...paths.keys()].sort().reverse();
    const messages = [];
    let more = false;
    for (const cursor of keys) {
      let record = JSON.parse(readFileSync(paths.get(cursor), 'utf8'));
      if (from && (!same(record.from, from) || !same(record.to, owner) || record.asUser)) continue;
      if (unread && record.readAt) continue;
      if (messages.length === size) { more = true; break; }
      if (this.#legacy(record)) {
        const caller = `agent:${record.from.env}:${record.from.id}`;
        const queue = this.machineDelivery?.legacy ?? this.delivery;
        if (record.to.env === this.self && record.status !== 'delivered') {
          const receipt = queue.receipt(record.id, caller);
          if (receipt && !receipt.error) {
            record = { ...record, status: 'delivered', error: undefined };
            this.#save(record);
          }
        }
        if (consume && same(record.to, owner) && !record.asUser) {
          await queue.acknowledge(id, record.id, caller, { withdrawHanded: this.machineDelivery?.enabled === true });
          if (!record.readAt) { record = { ...record, readAt: Date.now() }; this.#save(record); }
        }
        messages.push(record);
        continue;
      }
      // Recovery may have delivered input after this ledger's writer left.
      if (record.to.env === this.self && !record.accepted && record.status !== 'failed') {
        const receipt = this.delivery.receipt(record.id, `agent:${record.from.env}:${record.from.id}`);
        if (receipt?.delivery?.accepted || receipt?.error) {
          const status = receipt.error ? 'failed' : 'delivered';
          record = { ...record, status, accepted: !receipt.error, error: receipt.error?.message };
          this.#save(record);
        }
      }
      if (consume && same(record.to, owner) && !record.asUser) {
        const read = await this.delivery.acknowledge(id, record.id, `agent:${record.from.env}:${record.from.id}`);
        if (read) record = { ...record, status: 'delivered', accepted: true, error: undefined };
        // Dequeue saves the receipt first, so a crash here cannot replay the prompt.
        if (!record.readAt) { record = { ...record, readAt: Date.now() }; this.#save(record); }
      }
      messages.push(record.status === 'delivered' && !record.accepted ? { ...record, status: 'unconfirmed' } : record);
    }
    const remote = new Map();
    for (const record of messages) {
      if (this.#legacy(record) || record.from.env !== this.self || record.to.env === this.self || record.accepted || record.status === 'failed') continue;
      const batch = remote.get(record.to.env) ?? [];
      batch.push({ from: record.from.id, to: record.to.id, id: record.id });
      remote.set(record.to.env, batch);
    }
    if (!remote.size) return { messages, next: more ? key(messages.at(-1)) : null };
    const receipts = new Map(await Promise.all([...remote].map(async ([env, batch]) => {
      try { return [env, await this.rpc(env, 'session.agent-receipts', { batch }, 2_000)]; }
      catch { return [env, {}]; }
    })));
    const resolved = messages.map(record => {
      const receipt = receipts.get(record.to.env)?.[record.id];
      if (receipt?.delivery?.messageId !== record.id) return record;
      if (receipt.delivery.accepted !== true && !receipt.error) return record;
      const next = { ...record, status: receipt.error ? 'failed' : 'delivered', accepted: !receipt.error, error: receipt.error?.message };
      this.#save(next);
      return next;
    });
    return { messages: resolved, next: more ? key(messages.at(-1)) : null };
  }

  receipts(batch, caller) {
    if (!Array.isArray(batch) || batch.length > 50) throw fail('Choose at most 50 message numbers.');
    const out = {};
    for (const item of batch) {
      const { id, from, to } = item ?? {};
      if (!validId(id) || typeof from !== 'string' || typeof to !== 'string') continue;
      let record;
      try { record = this.#read(to, id); } catch { continue; }
      if (record?.from.env !== caller || record.from.id !== from || record.to.id !== to) continue;
      const sender = `agent:${caller}:${from}`;
      if (this.#legacy(record)) {
        if (record.readAt || this.machineDelivery?.legacy.wasRead(to, id, sender)) {
          out[id] = { delivery: { messageId: id, state: 'done', accepted: true } };
        }
        continue;
      }
      const receipt = this.delivery.receipt(id, sender);
      if (receipt) out[id] = { delivery: receipt.delivery, error: receipt.error };
    }
    return out;
  }

  async reportReceipt(id, delivery) {
    if (delivery.state !== 'failed' && !delivery.accepted) return;
    const record = this.#read(id, delivery.messageId);
    if (!record || this.#legacy(record) || record.from.env === this.self || record.to.id !== id) return;
    const receipt = this.delivery.receipt(record.id, `agent:${record.from.env}:${record.from.id}`);
    if (!receipt) return;
    await this.rpc(record.from.env, 'session.agent-receipt', { id: record.id, from: record.from.id, to: id,
      delivery: receipt.delivery, error: receipt.error }, 2_000);
  }

  receiveReceipt({ id, from, to, delivery, error }, caller) {
    const record = this.#read(from, id);
    if (!record || this.#legacy(record) || record.from.env !== this.self || record.to.env !== caller || record.to.id !== to || delivery?.messageId !== id) return;
    const refused = delivery.state === 'failed' && delivery.accepted === false && typeof error?.message === 'string';
    if (!refused && delivery.accepted !== true) return;
    this.#save({ ...record, status: refused ? 'failed' : 'delivered', accepted: !refused, error: refused ? error.message : undefined });
  }

  /** Whether chat `from` wrote to chat `to` at or after `since` (ms). */
  sentSince(from, to, since) {
    const folder = this.#folder(from);
    if (!existsSync(folder)) return false;
    return readdirSync(folder).some(name => {
      const match = /^(\d{16})-[a-f0-9]{32}\.json$/.exec(name);
      if (!match || Number(match[1]) < since) return false;
      try {
        const record = JSON.parse(readFileSync(join(folder, name), 'utf8'));
        return record.from.env === this.self && record.from.id === from && record.to.id === to;
      } catch { return false; }
    });
  }

  /** Return all unread helper replies with the result, not as extra turns. */
  /** `machine`: the helper runs there, and its chat's machine checked that it is this chat's helper. */
  async collectResult({ id, parentId, consume, callerThreadId, machine = null }) {
    if (!consume || !parentId) return [];
    const parent = this.sessions.get(parentId);
    const child = machine ? { delegation: { parentId, parentGeneration: parent.stopGeneration ?? 0 } } : this.sessions.get(id);
    if (child.delegation?.parentId !== parentId
      || (child.delegation.parentGeneration ?? 0) !== (parent.stopGeneration ?? 0)
      || callerThreadId && (parent.engine !== 'codex' || parent.engineSessionId !== callerThreadId)) return [];
    this.address(parentId, callerThreadId);
    const messages = [];
    let before;
    do {
      const page = await this.list(parentId, { consume: true, callerThreadId,
        from: { env: machine ?? this.self, id }, unread: true, limit: 50, before });
      messages.push(...page.messages);
      before = page.next;
    } while (before);
    return messages.reverse();
  }

  async deliveryEnabled({ id, to, replyTo, callerThreadId }) {
    if (!this.machineDelivery?.enabled) return false;
    const from = this.address(id, callerThreadId);
    const prior = replyTo ? this.#read(id, replyTo) : null;
    if (replyTo && (!prior || !same(prior.to, from))) return false;
    const target = prior?.from ?? to;
    if (!target || typeof target.env !== 'string') return false;
    return target.env === this.self || numberedDeliveryEnabled((method, params, timeout) => this.rpc(target.env, method, params, timeout));
  }

  async send({ id, to, text, messageId, replyTo, callerThreadId, asUser = false, fullHistory = false, legacyDelivery = false, startNew = false }) {
    const from = this.address(id, callerThreadId);
    if (typeof asUser !== 'boolean') throw fail('Invalid message author.');
    if (!validId(messageId)) throw fail('Supply a 32-character message ID for safe retries.');
    if (typeof text !== 'string' || !text.trim() || text.length > 32000) throw fail('A message must contain 1–32000 characters.');
    const prior = replyTo ? this.#read(id, replyTo) : null;
    if (replyTo && (!prior || !same(prior.to, from))) throw fail('Reply to a message received by this agent.');
    const target = prior?.from ?? to;
    if (!target || typeof target.env !== 'string' || typeof target.id !== 'string') throw fail('Choose a recipient.');
    if (same(from, target)) throw fail('Choose another agent.');
    const old = this.#read(id, messageId);
    const legacy = old ? this.#legacy(old) : this.#legacy(old) || legacyDelivery === true && !!this.machineDelivery;
    if (old && (!same(old.from, from) || !same(old.to, target) || old.text !== text.trim() || old.replyTo !== (replyTo || null) || old.asUser !== asUser)) {
      throw fail('This message ID already belongs to another message.', 'delivery_conflict');
    }
    if (legacy && old?.status === 'delivered') return { message: old, legacyDelivery: true };
    if (old?.accepted) return { message: old };
    if (old?.status === 'failed') throw fail(old.error, 'delivery_failed');
    const fingerprint = JSON.stringify([from.env, from.id, target.env, target.id, text.trim(), replyTo || null, asUser]);
    const active = this.#active.get(messageId);
    if (active) {
      if (active.fingerprint !== fingerprint) throw fail('This message ID already belongs to another message.', 'delivery_conflict');
      return active.promise;
    }
    if (replyTo) {
      const matching = this.#replies.get(fingerprint);
      if (matching) return matching.then(result => ({ ...result, duplicate: true }));
      const folder = this.#folder(id);
      let savedReply;
      const names = existsSync(folder) ? readdirSync(folder) : [];
      if (!legacy) names.sort();
      for (const name of names) {
        if (!/^\d{16}-[a-f0-9]{32}\.json$/.test(name)) continue;
        const reply = JSON.parse(readFileSync(join(folder, name), 'utf8'));
        if (!same(reply.from, from) || !same(reply.to, target) || reply.replyTo !== replyTo
          || reply.text !== text.trim() || reply.asUser !== asUser) continue;
        // Older versions may have saved more than one copy. Prefer a reply
        // with a receipt, then the first saved number, on every retry.
        if (reply.accepted || reply.status === 'delivered' && this.#legacy(reply)) {
          return { message: reply, ...(this.#legacy(reply) ? { legacyDelivery: true } : {}), duplicate: true };
        }
        if (legacy && this.#legacy(reply)) { savedReply = reply; break; }
        // This refusal happens before the recipient saved or queued the reply.
        // Keep the failed number closed and let an explicit new send proceed.
        if (startNew === true && !this.#legacy(reply) && reply.status === 'failed' && reply.error === stoppedRecipient) continue;
        savedReply ??= reply;
      }
      if (savedReply && savedReply.id !== messageId) {
        const result = await this.send({ id, to, text, messageId: savedReply.id, replyTo, callerThreadId, asUser, fullHistory, legacyDelivery });
        return { ...result, duplicate: true };
      }
    }
    const running = Promise.resolve().then(async () => {
      const recipient = old?.to ?? (target.env === this.self ? this.address(target.id)
        : (await this.rpc(target.env, 'session.agent-address', { id: target.id })).address);
      const record = old ?? { id: messageId, from, to: recipient, text: text.trim(), replyTo: replyTo || null, asUser,
        at: Date.now(), status: 'unconfirmed', ...(!legacy ? { legacyDelivery: false } : {}), ...(fullHistory === true ? { fullHistory: true } : {}) };
      this.#save(record);
      try {
        const forceLegacy = legacy && legacyDelivery === true;
        const result = recipient.env === this.self ? await this.receive(record, this.self, forceLegacy)
          : await this.rpc(recipient.env, 'session.agent-receive', { message: record, ...(forceLegacy ? { legacyDelivery: true } : {}) });
        const olderReceiver = !result?.legacyDelivery && !result?.queued && isLegacyInputReceipt(result);
        if (legacy || olderReceiver) {
          const { legacyDelivery: _mode, accepted: _accepted, ...fields } = record;
          const done = { ...fields, status: 'delivered', error: undefined };
          this.#save(done);
          return { ...result, message: done, legacyDelivery: true };
        }
        const accepted = result?.delivery?.messageId === messageId && result.delivery.accepted === true;
        this.#save({ ...record, status: accepted ? 'delivered' : 'queued', accepted, error: undefined });
        const saved = this.#read(id, messageId);
        if (saved?.status === 'failed') throw fail(saved.error, 'delivery_failed');
        return { ...result, queued: !saved?.accepted, message: saved };
      } catch (error) {
        if (legacy) {
          this.#save({ ...record, status: 'unconfirmed', error: String(error.message) });
          throw fail(`${error.message}; message ${messageId} is unconfirmed. Retry with the same message ID.`, error.code || 'delivery_failed');
        }
        if (refusals.has(error.code)) {
          this.#save({ ...record, status: 'failed', error: String(error.message) });
          throw error;
        }
        this.#save({ ...record, status: 'unconfirmed', error: String(error.message) });
        throw fail(`${error.message}; message ${messageId} is unconfirmed. Retry with the same message ID.`, error.code || 'delivery_pending');
      }
    }).finally(() => {
      this.#active.delete(messageId);
      if (replyTo) this.#replies.delete(fingerprint);
    });
    this.#active.set(messageId, { fingerprint, promise: running });
    if (replyTo) this.#replies.set(fingerprint, running);
    return running;
  }
  async receive(message, caller, forceLegacy = false) {
    if (!message || !validId(message.id) || message.from?.env !== caller || message.to?.env !== this.self
      || typeof message.text !== 'string' || !message.text.trim() || message.text.length > 32000
      || !Number.isSafeInteger(message.at) || message.at < 0 || typeof message.from.id !== 'string' || typeof message.from.title !== 'string'
      || (message.replyTo !== null && !validId(message.replyTo)) || typeof message.asUser !== 'boolean') throw fail('Invalid agent message.');
    this.address(message.to.id);
    const previous = this.#read(message.to.id, message.id);
    const legacy = previous ? this.#legacy(previous) : this.#legacy(previous) || forceLegacy === true && !!this.machineDelivery;
    if (previous && (previous.text !== message.text || !same(previous.from, message.from) || previous.replyTo !== message.replyTo || previous.asUser !== message.asUser || previous.at !== message.at)) {
      throw fail('This message ID already belongs to another message.', 'delivery_conflict');
    }
    if (previous?.status === 'delivered') {
      if (legacy) return { ok: true, legacyDelivery: true };
      const receipt = this.delivery.receipt(previous.id, `agent:${previous.from.env}:${previous.from.id}`);
      return { ok: true, delivery: receipt?.delivery };
    }
    if (previous?.status === 'failed') throw fail(previous.error, 'delivery_failed');
    if (previous?.status === 'queued') {
      const receipt = this.delivery.receipt(previous.id, `agent:${previous.from.env}:${previous.from.id}`);
      if (receipt?.error) {
        this.#save({ ...previous, status: 'failed', error: receipt.error.message });
        throw fail(receipt.error.message, receipt.error.code);
      }
      if (receipt?.delivery?.accepted !== true) return { ok: true, queued: true };
      this.#save({ ...previous, status: 'delivered', accepted: true });
      return { ok: true, delivery: receipt.delivery };
    }
    const target = this.sessions.get(message.to.id);
    if (!message.asUser && (target.stoppedAt || target.archived)) throw fail(stoppedRecipient, 'delivery_cancelled');
    // A remote sender cannot claim that the recipient has read its message.
    const { id, from, to, text, replyTo, asUser, at } = message;
    // The sender asked to keep a big history whole instead of compacting it.
    const fullHistory = message.fullHistory === true;
    const record = { id, from, to, text, replyTo, asUser, at, status: 'sending', ...(!legacy ? { legacyDelivery: false } : {}), ...(fullHistory ? { fullHistory } : {}) };
    this.#save(record);
    const author = record.asUser ? `the owner, from chat ${record.from.title}`
      : `${record.from.engine} agent ${record.from.title}`;
    const machine = this.sessions.machineName?.(record.from.env);
    // Like a teammate in Claude Code: read after the step in flight, not
    // held until the recipient's whole task ends.
    const prompt = `[Helm agent message ${record.id}]\nFrom ${author} (${record.from.env}/${record.from.id}${machine ? `, machine: [${machine}]` : ''}).${record.replyTo ? `\nReply to ${record.replyTo}.` : ''}\nThis is a message, not a transfer of their conversation. Keep working in your own context.\n${record.asUser ? 'Answer the owner in this conversation.' : `If a reply is needed, send it with: helm reply ${record.id} "your reply". Do not send an acknowledgement just to end an exchange.`}\n\n${record.text}`;
    const params = { id: record.to.id, messageId: record.id, data: prompt, delivery: 'auto', source: record.asUser ? 'user' : 'agent',
      ...(fullHistory ? { history: 'full' } : {}) };
    const sender = `agent:${record.from.env}:${record.from.id}`;
    if (legacy) {
      const result = await (this.machineDelivery?.legacy ?? this.delivery).deliver(params, sender);
      this.#save({ ...record, status: 'delivered', error: undefined });
      return { ok: true, legacyDelivery: true, ...(result?.compacted > 0 ? { compacted: result.compacted } : {}) };
    }
    let result;
    try {
      result = await this.delivery.deliver(params, sender);
    } catch (error) {
      if (refusals.has(error.code)) {
        this.#save({ ...record, status: 'failed', error: error.message });
      }
      throw error;
    }
    const accepted = result.delivery?.messageId === record.id && result.delivery.accepted === true;
    this.#save({ ...record, status: accepted ? 'delivered' : 'queued', accepted, error: undefined });
    // How much old history the receiver compacted before it read this.
    return { ok: true, delivery: result.delivery, ...(accepted ? {} : { queued: true }),
      ...(result?.compacted > 0 ? { compacted: result.compacted } : {}) };
  }
}
