import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inputDeliveryNote, isLegacyInputReceipt, newMessageId, reliableInput, retryableDelivery } from '@helm/protocol/reliable-input';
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
      throw Object.assign(new Error(this.notice(this.pending())), { code: 'cli_send_held' });
    }
    return messageId;
  }

  async send(data, { startNew = false, messageId: requestedId } = {}) {
    const messageId = requestedId ?? newMessageId();
    try { this.reserve(messageId, { startNew }); }
    catch (error) {
      if (error.code !== 'cli_send_held' || !await this.#legacyReceiver()) throw error;
    }
    try {
      const result = await reliableInput(this.rpc, { id: this.id, data },
        { messageId, timeout: this.timeout, onRetry: this.onRetry, allowLegacyInput: true });
      if (result.legacyDelivery || !result.queued || ['queued', 'claimed'].includes(result.delivery?.state)) this.clear(messageId);
      return result;
    } catch (error) {
      if (!retryableDelivery(error)) { this.clear(messageId); throw error; }
      throw new Error(this.notice(messageId), { cause: error });
    }
  }

  async #legacyReceiver() {
    try { return (await this.rpc('session.delivery-setting', {}, this.timeout)).on === false; }
    catch (error) {
      return error?.code === 'unknown_method' || /^unknown method: session\.delivery-setting$/i.test(error?.message ?? '');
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
    if (status.state === 'done' && isLegacyInputReceipt(status)) {
      this.clear(messageId);
      return inputDeliveryNote({ ...status.result, legacyDelivery: true });
    }
    if (!status.delivery || status.delivery.messageId !== messageId) return this.notice(messageId);
    if (status.delivery.accepted || status.delivery.handledLocally) this.clear(messageId);
    return inputDeliveryNote(status);
  }
}
