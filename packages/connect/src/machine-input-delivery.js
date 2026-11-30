import { NumberedInputDelivery } from './input-delivery.js';
import { LegacyInputDelivery } from './legacy-input-delivery.js';
import { newMessageDelivery, saveNewMessageDelivery } from './settings.js';
import { missingFolderNote } from '@helm/protocol/reliable-input';

/** Choose a route for each new send. Keep existing sends on their original route. */
export class MachineInputDelivery {
  constructor(sessions, options) {
    this.sessions = sessions;
    sessions.machineInputDelivery = this;
    this.enabled = newMessageDelivery();
    this.legacy = new LegacyInputDelivery(sessions, options);
    this.numbered = new NumberedInputDelivery(sessions, { ...options, legacy: this.legacy });
    if (sessions.events) sessions.events.legacyDelivery = id => !this.enabled && !this.numbered.hasPending(id);
  }

  setEnabled(on) { this.enabled = saveNewMessageDelivery(on); }

  #legacyResult(result, id) {
    let path;
    try { if (id) path = this.sessions.get(id).folderLost?.path; } catch { /* chat was removed */ }
    return { ...result, legacyDelivery: true, ...(path ? { folderNotice: missingFolderNote(path) } : {}) };
  }

  status(messageId, caller, id) {
    const numbered = this.numbered.status(messageId, caller, id);
    if (numbered.state !== 'missing') return numbered;
    let legacy = this.legacy.status(messageId, caller, this.enabled ? id : undefined);
    // Main looks up ordinary queue receipts by device. A confirmed refusal
    // before the write also lets another device retry the same saved edit.
    if (!this.enabled && id && legacy.state === 'missing') {
      const refused = this.legacy.status(messageId, caller, id);
      if (refused.error?.noWrite === true) legacy = refused;
    }
    if (legacy.state === 'missing' && this.enabled) return numbered;
    return { ...legacy, legacyDelivery: true, ...(legacy.result ? { result: this.#legacyResult(legacy.result, id ?? legacy.id) } : {}) };
  }

  check(messageId, caller, id) {
    const status = this.status(messageId, caller, id);
    return status.legacyDelivery ? status : this.numbered.check(messageId, caller, id);
  }

  async deliver(params, caller) {
    // A message number already bound to a chat cannot take the other route
    // to a different chat after a setting change.
    if (this.numbered.status(params.messageId, caller).state !== 'missing') return this.numbered.deliver(params, caller);
    const status = this.status(params.messageId, caller, params.id);
    const newLegacySend = status.state === 'missing' && params.legacyDelivery === true;
    if (!status.legacyDelivery && !newLegacySend) return this.numbered.deliver(params, caller);
    return this.#legacyResult(await this.legacy.deliver(params, caller, { chatScoped: this.enabled || params.retry === true }), params.id);
  }

  resume() {
    this.numbered.resume();
    this.legacy.resume();
  }

  stop() {
    this.numbered.stop();
    this.legacy.stop();
  }
}
