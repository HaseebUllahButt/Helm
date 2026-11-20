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
  const open = new Map(), waiting = new Map(), messages = [];
  const owner = text => messages.push({ who: 'Owner', text: clip(stripBrief(text).trim(), 400) });
  for (const event of events) {
    if (event.seq > before) break;
    if (event.type === 'turn.start' && !event.wake && !event.local && event.source !== 'agent' && event.text) {
      if (event.queued || String(event.turnId).startsWith('local-')) waiting.set(event.turnId, event.text);
      else { waiting.delete(event.inputId); owner(event.text); }
    }
    if (event.type === 'turn.edit' && waiting.has(event.turnId)) waiting.set(event.turnId, event.text);
    if (event.type === 'turn.accept') {
      const text = waiting.get(event.turnId);
      if (text) owner(text);
      waiting.delete(event.turnId);
    }
    if (event.type === 'item.start' && event.kind === 'text' && !event.parentId) {
      const reply = { who: 'Agent', text: '' };
      open.set(event.id, reply);
      messages.push(reply);
    }
    if (event.type === 'item.delta' && open.has(event.id)) {
      const reply = open.get(event.id);
      reply.text = clip(reply.text + event.text, 400);
    }
    if (event.type === 'item.done') open.delete(event.id);
  }
  return messages.filter(entry => entry.text).slice(-6).map(entry => `${entry.who}: ${entry.text}`).join('\n');
}
