import type { Client } from './client';
import { txn } from './idb';
import { forgetDrafts } from './draftStore';
import { forgetLists } from './listStore';
import { forgetCached } from './session/logCache';
import { forgetPhotos } from './session/photos';
import { settleDraftImages } from './session/useDraftImages';
import { NOTES_KEY, forgetNotes } from './session/diffNotes';
import { keepVoice } from './session/voice';
import { forgetStartingChats } from './startingChats';

/** Where unsent words wait in this browser. */
const UNSENT = ['helm-draft:', 'helm-draft-send:', 'helm.pending-actions.', 'helm.startingChat.v1:', 'helm.task-send:', 'helm.pastes', NOTES_KEY];
const UNSENT_FILES = ['draft-images:', 'send-files:'];

function saved(prefix: string): [string, string][] {
  const found: [string, string][] = [];
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (key?.startsWith(prefix)) found.push([key, localStorage.getItem(key) ?? '']);
  }
  return found;
}

/** How many messages only this device holds: typed, on their way or failed. */
export function unsentMessages(client: Client): number {
  try {
    const waiting = [...client.pendingActions(), ...client.failedActions()]
      .filter((action) => action.method === 'session.deliver' && !action.delivery);
    const numbers = new Set(waiting.map((action) => action.actionId));
    // A draft that is going out as one of those messages is the same words.
    const drafts = saved('helm-draft:').filter(([key, words]) => words.trim()
      && !numbers.has(localStorage.getItem(key.replace('helm-draft:', 'helm-draft-send:')) ?? ''));
    const starting = saved('helm.startingChat.v1:').filter(([, raw]) => {
      try { const chat = JSON.parse(raw); return !!(chat.message || chat.draft)?.trim(); } catch { return false; }
    });
    return waiting.length + drafts.length + starting.length;
  } catch { return 0; }
}

export const unsentWarning = (count: number) => count
  ? `This deletes ${count === 1 ? '1 unsent message' : `${count} unsent messages`}. ` : '';

/**
 * What a signed-out browser must not keep. The machines hold the chats and
 * the speech key, so both go in every case. Unsent words exist only here:
 * they go when the owner signs out, after a warning, and stay when a machine
 * refused this device, because then nobody was asked.
 */
export async function clearSignedOut(unsent: boolean) {
  keepVoice(null);
  if (unsent) {
    forgetDrafts();
    forgetNotes();
    forgetStartingChats();
    try { for (const prefix of UNSENT) for (const [key] of saved(prefix)) localStorage.removeItem(key); } catch { /* storage denied */ }
  }
  await Promise.all([forgetCached(), forgetLists(), forgetPhotos()]);
  if (!unsent) return;
  await settleDraftImages();
  for (const prefix of UNSENT_FILES) {
    await txn('kv', 'readwrite', (s) => s.delete(IDBKeyRange.bound(prefix, `${prefix}\uffff`))).catch(() => {});
  }
}
