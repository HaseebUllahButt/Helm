import { useCallback, useEffect, useRef, useState } from 'react';
import { draftKey, holdUnread, loadDraft, saveDraft, unreadDraft } from './draftStore';
import { keep, useHeld } from './keep';

/** The words of one box. `unsaved` says that only this page has them. */
export function useDraftStorage(env: string, id: string) {
  const [initial] = useState(() => {
    const held = unreadDraft(env, id);
    if (held !== undefined) return { text: held, unseen: true };
    try { return { text: loadDraft(env, id), unseen: false }; }
    catch { return { text: '', unseen: true }; }
  });
  const unseen = useRef(initial.unseen);
  const [hidden, setHidden] = useState(initial.unseen && !!initial.text);
  const held = useHeld(draftKey(env, id));
  useEffect(() => {
    const onError = (event: Event) => {
      const detail = (event as CustomEvent).detail;
      if (detail.env === env && detail.session === id) { unseen.current = true; setHidden(!!unreadDraft(env, id)); }
    };
    window.addEventListener('helm:draft-error', onError);
    return () => window.removeEventListener('helm:draft-error', onError);
  }, [env, id]);
  const save = useCallback((text: string, messageId?: string) => {
    // Do not overwrite words that could not be read on entry, unless the
    // browser now says that there are none.
    if (unseen.current) {
      try { unseen.current = !!loadDraft(env, id); } catch { /* still closed */ }
      if (unseen.current) { holdUnread(env, id, text); return false; }
      setHidden(false);
    }
    return saveDraft(env, id, text, messageId);
  }, [env, id]);
  return { initial: initial.text, unsaved: held || hidden, save, isSaved: () => !unseen.current && !keep.isHeld(draftKey(env, id)) };
}
