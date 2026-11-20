// The delivery ID belongs to the message, not to a socket or an RPC attempt.
// Only the receipt-backed method is retried. Older daemons and terminal
// keystrokes retain their one-attempt semantics.
export const newMessageId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)),
  byte => byte.toString(16).padStart(2, '0')).join('');

export function inputDeliveryNote({ delivery }) {
  if (delivery.accepted) return 'The agent accepted your message.';
  if (delivery.handledLocally) return 'Helm handled your command.';
  if (['queued', 'claimed'].includes(delivery.state)) return 'Your message is waiting for the agent.';
  return `The agent has not confirmed message ${delivery.messageId}.`;
}

export function retryableDelivery(error) {
  if (error?.code) return ['offline', 'unreachable', 'timeout', 'disconnected', 'delivery_pending',
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code);
  return /not connected|disconnected|connection closed|socket|timed out|fetch failed|ECONN|restarting/i.test(error?.message ?? '');
}

export async function reliableInput(rpc, params, { messageId = newMessageId(), timeout = 120_000,
  onRetry = () => {}, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)) } = {}) {
  const deadline = Date.now() + timeout;
  // Freeze the request once: editing a draft during reconnect cannot change
  // what this delivery ID means, including its images and context threads.
  const request = JSON.parse(JSON.stringify({ ...params, messageId }));
  const withDelivery = (result, delivery = result?.delivery) => {
    const state = delivery?.messageId === messageId ? delivery : { messageId, state: 'sent', accepted: false };
    return { ...result, queued: !state.accepted && !state.handledLocally, delivery: state };
  };
  let checking = false;
  for (let delay = 250; ; delay = Math.min(delay * 2, 2000)) {
    const budget = () => Math.max(1, Math.min(10_000, deadline - Date.now()));
    if (checking) {
      let receipt;
      try { receipt = await rpc('session.action-status', { kind: 'input', actionId: messageId }, budget()); }
      catch { /* Older daemons can still check the same delivery number. */ }
      if (receipt?.state === 'done') {
        if (receipt.error) throw Object.assign(new Error(receipt.error.message), { code: receipt.error.code });
        return withDelivery(receipt.result, receipt.delivery ?? receipt.result?.delivery);
      }
      if (receipt?.delivery?.messageId === messageId) return withDelivery(receipt.result, receipt.delivery);
      // The same message number is safe if the server cannot read a receipt yet.
      // A daemon that was restarting may also need this call to resume its record.
    }
    try {
      return withDelivery(await rpc('session.deliver', request, budget()));
    } catch (error) {
      if (['unknown_method', 'delivery_unsupported'].includes(error?.code)
          || /^unknown method: session\.deliver$/.test(error?.message ?? '')) {
        // An explicit rejection means this operation did nothing. Never
        // replay legacy input after a timeout or an ambiguous disconnect.
        return withDelivery(await rpc('session.input', params, Math.max(1, deadline - Date.now())));
      }
      if (!retryableDelivery(error) || Date.now() + delay >= deadline) {
        if (retryableDelivery(error)) error.message += `; message ${messageId} is still unconfirmed - retry with the same delivery ID`;
        throw error;
      }
      onRetry(messageId);
      checking = true;
      await sleep(delay);
    }
  }
}
