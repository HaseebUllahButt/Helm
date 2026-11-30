import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { inputDeliveryNote, isLegacyInputReceipt, newMessageId, numberedDeliveryEnabled, reliableInput, retryableDelivery } from '@helm/protocol/reliable-input';
import { HELM_DIR } from './paths.js';

/** Dictation and launch prompts use the old direct send when numbered delivery is unavailable. */
export async function sendCliPrompt(rpc, params) {
  if (await numberedDeliveryEnabled(rpc)) return reliableInput(rpc, params);
  return { ...await rpc('session.input', params), legacyDelivery: true };
}

/** Interpret delivery commands only on a receiver that enables them. */
export async function ownerInputCommand(input, args, chat) {
  const numbered = await numberedDeliveryEnabled(input.rpc, input.timeout);
  if (numbered && args[0] === '--check') return input.check(args[1]);
  const startNew = numbered && args[0] === '--send-new';
  const words = numbered ? args.slice(startNew || args[0] === '--' ? 1 : 0) : args.filter(word => !word.startsWith('--'));
  if (startNew && words[0] === '--') words.shift();
  const text = words.join(' ');
  if (!text) throw new Error('Enter a message with `helm say <id> <text>`.');
  const result = await input.send(text, { startNew, numbered });
  if (!numbered && !result.folderNotice) return `Sent to ${chat}.`;
  const number = result.queued && result.delivery ? `\n${input.note(result.delivery.messageId)}` : '';
  return `${chat}\n${inputDeliveryNote(result)}${number}`;
}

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

  async send(data, { startNew = false, messageId: requestedId, numbered } = {}) {
    const messageId = requestedId ?? newMessageId();
    const options = { messageId, timeout: this.timeout, onRetry: this.onRetry };
    const params = { id: this.id, data };
    if (!(numbered ?? await numberedDeliveryEnabled(this.rpc, this.timeout))) {
      return reliableInput(this.rpc, params, { ...options, legacy: true });
    }
    this.reserve(messageId, { startNew });
    try {
      const result = await reliableInput(this.rpc, params, { ...options, allowLegacyInput: true });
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
    if (status.state === 'done' && isLegacyInputReceipt(status)) {
      this.clear(messageId);
      return inputDeliveryNote({ ...status.result, legacyDelivery: true });
    }
    if (!status.delivery || status.delivery.messageId !== messageId) return this.notice(messageId);
    if (status.delivery.accepted || status.delivery.handledLocally) this.clear(messageId);
    return inputDeliveryNote(status);
  }
}
