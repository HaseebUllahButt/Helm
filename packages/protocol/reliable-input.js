// The delivery ID belongs to the message, not to a socket or an RPC attempt.
// Only the receipt-backed method is retried. A daemon without that method
// cannot claim a typed message. Raw terminal keys use a separate route.
export const newMessageId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

export const missingFolderNote = path => `The folder ${path} is gone. The agent now works in an empty folder.`;

export function inputDeliveryNote({ delivery, legacyDelivery, queued, folderNotice }) {
  if (legacyDelivery) {
    const status = queued ? 'Your message is waiting for the agent.' : 'Helm took your message.';
    return folderNotice ? `${folderNotice}\n${status}` : status;
  }
  let status = `The agent has not confirmed message ${delivery.messageId}.`;
  if (delivery.accepted) status = 'The agent accepted your message.';
  else if (delivery.handledLocally) status = 'Helm handled your command.';
  else if (['queued', 'claimed'].includes(delivery.state)) status = 'Your message is waiting for the agent.';
  return delivery.folderNotice ? `${delivery.folderNotice}\n${status}` : status;
}

export function retryableDelivery(error) {
  if (error?.code) return ['offline', 'unreachable', 'timeout', 'disconnected', 'delivery_pending',
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code);
  return /not connected|disconnected|connection closed|socket|timed out|fetch failed|ECONN|restarting/i.test(error?.message ?? '');
}

// Main's saved queue receipt predates the numbered delivery state.
export function isLegacyInputReceipt(reply) {
  return reply?.legacyDelivery === true || (reply?.state === 'done'
    ? !reply.error && !reply.delivery && !reply.result?.delivery && reply.result?.ok === true
    : reply?.ok === true && !reply.delivery);
}

/** Use numbered delivery only when the receiver explicitly enables it. */
export async function numberedDeliveryEnabled(rpc, timeout = 2000) {
  try { return (await rpc('session.delivery-setting', {}, Math.min(timeout, 2000)))?.on === true; }
  catch { return false; }
}

export async function reliableInput(rpc, params, { messageId = newMessageId(), timeout = 120_000,
  onRetry = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), allowLegacyInput = false, legacy } = {}) {
  const deadline = Date.now() + timeout;
  // Freeze the request once: editing a draft during reconnect cannot change
  // what this delivery ID means, including its images and context threads.
  const request = JSON.parse(JSON.stringify({ ...params, messageId, ...(legacy ? { legacyDelivery: true } : {}) }));
  const withDelivery = (result, delivery = result?.delivery) => {
    if (result?.legacyDelivery) return result;
    const state = delivery?.messageId === messageId ? delivery : { messageId, state: 'sent', accepted: false };
    return { ...result, queued: !state.accepted && !state.handledLocally, delivery: state };
  };
  let checking = false;
  for (let delay = 250; ; delay = Math.min(delay * 2, 2000)) {
    const budget = () => Math.max(1, Math.min(10_000, deadline - Date.now()));
    if (checking && legacy === false) {
      let receipt;
      try { receipt = await rpc('session.action-status', { kind: 'input', actionId: messageId, id: params.id }, budget()); }
      catch { /* Older daemons can still check the same delivery number. */ }
      if (receipt?.state === 'done') {
        if (receipt.error) throw Object.assign(new Error(receipt.error.message), { code: receipt.error.code });
        if (isLegacyInputReceipt(receipt)) return { ...receipt.result, legacyDelivery: true };
        return withDelivery(receipt.result, receipt.delivery ?? receipt.result?.delivery);
      }
      if (receipt?.delivery?.messageId === messageId) return withDelivery(receipt.result, receipt.delivery);
      // The same message number is safe if the server cannot read a receipt yet.
      // A daemon that was restarting may also need this call to resume its record.
    }
    try {
      const result = await rpc('session.deliver', request, budget());
      if (legacy === undefined && !result?.delivery) return result;
      return isLegacyInputReceipt(result) ? { ...result, legacyDelivery: true } : withDelivery(result);
    } catch (error) {
      // Legacy CLI sends keep main's fallback after an explicit rejection.
      // A numbered send may fall back on an unknown method only on its first attempt.
      if (error?.code === 'delivery_unsupported' || (legacy !== false || allowLegacyInput && !checking) && (
        error?.code === 'unknown_method' || /^unknown method: session\.deliver$/i.test(error?.message ?? '')
      )) {
        const result = await rpc('session.input', params, Math.max(1, deadline - Date.now()));
        return legacy === undefined ? result : { ...result, legacyDelivery: true };
      }
      if (!retryableDelivery(error) || Date.now() + delay >= deadline) {
        if (legacy !== true && retryableDelivery(error)) {
          error.message += legacy === false ? `. Check message ${messageId} before sending again.`
            : `; message ${messageId} is still unconfirmed - retry with the same delivery ID`;
        }
        throw error;
      }
      onRetry(messageId);
      checking = true;
      await sleep(delay);
    }
  }
}
