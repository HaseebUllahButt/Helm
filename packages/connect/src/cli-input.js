import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inputDeliveryNote, newMessageId, reliableInput, retryableDelivery } from '@helm/protocol/reliable-input';
import { HELM_DIR } from './paths.js';

/** Keep the number of an unconfirmed CLI send without storing its words. */
export class CliInput {
  constructor(rpc, id, { dir = join(HELM_DIR, 'cli-sends'), note, timeout, onRetry } = {}) {
    Object.assign(this, { rpc, id, dir, note, timeout, onRetry });
    this.path = join(dir, createHash('sha256').update(id).digest('hex'));
  }

  pending() {
    try { return readFileSync(this.path, 'utf8'); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
  }

  clear(messageId) {
    if (this.pending() === messageId) rmSync(this.path, { force: true });
  }

  reserve(messageId = newMessageId(), { startNew = false } = {}) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const held = this.pending();
    if (held === messageId) return messageId;
    if (startNew && held) this.clear(held);
    try { writeFileSync(this.path, messageId, { mode: 0o600, flag: 'wx' }); }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new Error(this.notice(this.pending()));
    }
    return messageId;
  }

  async send(data, { startNew = false, messageId: requestedId } = {}) {
    const messageId = this.reserve(requestedId, { startNew });
    const rpc = async (method, params, timeout) => {
      const result = await this.rpc(method, params, timeout);
      // An older receiver reports a saved queue receipt without a delivery record.
      if (method === 'session.deliver' && result?.ok === true && !result.delivery
        || method === 'session.action-status' && result?.state === 'done' && result.result?.ok === true
          && !result.delivery && !result.result.delivery) return { ...result, legacyDelivery: true };
      return result;
    };
    try {
      const result = await reliableInput(rpc, { id: this.id, data }, { messageId, timeout: this.timeout, onRetry: this.onRetry });
      if (result.legacyDelivery || !result.queued || ['queued', 'claimed'].includes(result.delivery?.state)) this.clear(messageId);
      return result;
    } catch (error) {
      if (!retryableDelivery(error)) { this.clear(messageId); throw error; }
      throw new Error(this.notice(messageId), { cause: error });
    }
  }

  notice(messageId) {
    return `Helm has no receipt for message ${messageId}. ${this.note(messageId)}`;
  }

  async check(messageId = this.pending()) {
    if (!/^[a-f0-9]{32}$/.test(messageId ?? '')) throw new Error('Enter a message number.');
    const status = await this.rpc('session.action-status', { kind: 'input', actionId: messageId, check: true }, this.timeout);
    if (status.error) { this.clear(messageId); throw new Error(status.error.message ?? status.error); }
    // Main stored a successful queue receipt without a numbered delivery state.
    if (status.state === 'done' && (status.legacyDelivery || !status.delivery && status.result?.ok === true)) {
      this.clear(messageId);
      return inputDeliveryNote({ ...status.result, legacyDelivery: true });
    }
    if (!status.delivery || status.delivery.messageId !== messageId) return this.notice(messageId);
    if (status.delivery.accepted || status.delivery.handledLocally) this.clear(messageId);
    return inputDeliveryNote(status);
  }
}
