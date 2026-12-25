import { useEffect, useRef } from 'react';
import type { Client } from '../client';
import { draftSend, markDraftSend } from '../draftStore';

/**
 * The saved draft carries the number of the message made from it, until an
 * edit. A send can outlive its screen: the owner opens another chat, comes
 * back, and a second screen reads the same draft. The number says whose
 * words are saved: a finished send clears only its own words, never the next
 * message, and a chat opened again does not offer words that are on their way.
 */
export function useSentDraft(client: Client, env: string, id: string, clear: () => void) {
  const mounted = useRef(true);
  const sending = useRef('');
  const clearNow = useRef(clear);
  clearNow.current = clear;
  useEffect(() => {
    mounted.current = true;
    let waiting = '';
    const look = () => {
      const number = draftSend(env, id);
      // The screen that sent it clears its own box when the send ends.
      if (!number || number === sending.current) return;
      let pending: any, failed = false;
      try {
        pending = client.pendingActions().find(action => action.actionId === number);
        failed = (client.failedActions?.() ?? []).some(action => action.actionId === number);
      } catch { return; }
      // After a reload the files of a send can be gone. Keep this copy until it arrives.
      const whole = pending && !pending.params.attachments?.some((file: any) => file.stored);
      if (whole || (!pending && !failed && waiting === number)) { waiting = ''; clearNow.current(); }
      else waiting = pending ? number : '';
    };
    look();
    const off = client.on((machine, kind, payload) => {
      if (machine === env && kind === 'delivery' && payload?.id === id) look();
    });
    return () => { mounted.current = false; off(); };
  }, [client, env, id]);
  return {
    mounted,
    /** Say which message the saved draft is going out as. */
    begin(messageId: string) {
      sending.current = messageId;
      try { markDraftSend(env, id, messageId); } catch { /* this screen still clears its own box */ }
    },
    end(messageId: string) { if (sending.current === messageId) sending.current = ''; },
    /** Whether this device still holds the message and keeps sending it. */
    onItsWay(messageId: string) {
      try { return client.pendingActions().some(action => action.actionId === messageId); } catch { return false; }
    },
    /** Whether the saved draft is still that message, with no edit since. */
    owns: (messageId: string) => draftSend(env, id) === messageId,
  };
}
