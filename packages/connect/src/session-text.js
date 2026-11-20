/** Small text checks the session parts share. */
import { stripBrief } from '@helm/protocol/brief';

/** A title cut to fit, with the cut said out loud. */
export const clip = (text, max) => (text.length > max ? text.slice(0, max - 1) + '…' : text);

const linkText = (value, max = 200) => typeof value === 'string' && value.length > 0
  && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;

export const parentLink = (value) => {
  if (!value || typeof value !== 'object') return undefined;
  const handoffId = linkText(value.handoffId, 80);
  const machineId = linkText(value.machineId, 80);
  const sessionId = linkText(value.sessionId, 80);
  if (!handoffId || !machineId || !sessionId) return undefined;
  return {
    handoffId,
    machineId,
    sessionId,
    sourceFolder: linkText(value.sourceFolder, 1024) || null,
    digest: linkText(value.digest, 128) || null,
  };
};

export const missingClaudeConversation = (error, sessionId) => {
  if (typeof error !== 'string' || !sessionId) return false;
  const missing = /No conversation found with session ID:\s*(\S+)/i.exec(error);
  return missing?.[1] === sessionId;
};

export function savedChatSummary(events, before) {
  const open = new Map(), waiting = new Map(), received = new Set(), owners = [], replies = [];
  const owner = text => {
    const request = '\n\nCurrent user request:\n';
    const start = text.startsWith('The agent lost the earlier conversation. Use these recent excerpts as context.') ? text.lastIndexOf(request) : -1;
    owners.push(clip(stripBrief(start >= 0 ? text.slice(start + request.length) : text).trim(), 400));
  };
  for (const event of events) {
    if (event.seq > before) break;
    if (event.type === 'turn.start' && !event.wake && !event.local && event.source !== 'agent' && event.text) {
      if (event.queued || String(event.turnId).startsWith('local-')) {
        waiting.set(event.turnId, { text: event.text, reliable: !!event.messageId });
      } else if (!received.has(event.inputId) && !(event.tentative && waiting.get(event.inputId)?.reliable)) {
        owner(waiting.get(event.inputId)?.text ?? event.text);
        waiting.delete(event.inputId);
      }
    }
    if (event.type === 'turn.edit' && waiting.has(event.turnId)) waiting.get(event.turnId).text = event.text;
    if (event.type === 'turn.receipt' || event.type === 'turn.accept' && !waiting.get(event.turnId)?.reliable) {
      const ticket = waiting.get(event.turnId);
      if (ticket) {
        owner(ticket.text);
        received.add(event.turnId);
        waiting.delete(event.turnId);
      }
    }
    if (event.type === 'item.start' && event.kind === 'text' && !event.parentId) {
      const reply = { text: '' };
      open.set(event.id, reply);
      replies.push(reply);
    }
    if (event.type === 'item.delta' && open.has(event.id)) {
      const reply = open.get(event.id);
      reply.text = clip(reply.text + event.text, 400);
    }
    if (event.type === 'item.done') open.delete(event.id);
  }
  const recent = owners.filter(Boolean).slice(-6).reverse();
  const room = 6 - recent.length;
  const rest = room ? replies.map(entry => entry.text).filter(Boolean).slice(-room) : [];
  return [...recent.map(text => `Owner: ${text}`), ...rest.map(text => `Agent: ${text}`)].join('\n');
}
