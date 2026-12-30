import { keep } from './keep';

/**
 * Half-typed prompts, kept per session.
 *
 * A draft is the cheapest thing to keep and the most annoying thing to
 * lose: navigating to answer another session's question, a swipe that kills
 * the PWA, or a socket hiccup that re-mounts the view all used to take the
 * sentence with them. localStorage, not IDB - a draft is a few hundred
 * bytes that are wanted synchronously at mount, before any promise resolves.
 *
 * Keys carry env+session so the same thread on two machines and two threads
 * on one never share a draft.
 */
export const draftKey = (env: string, session: string) => `helm-draft:${env}:${session}`;
const OWNER = (env: string, session: string) => `helm-draft-send:${env}:${session}`;
/** Words written while the browser hides older saved words: the older ones must not be replaced. */
const unread = new Map<string, string>();

/** Some words could not be saved: only this page still holds them. */
export const draftsAtRisk = () => keep.atRisk() || [...unread.values()].some(Boolean);
export const unreadDraft = (env: string, session: string) => unread.get(draftKey(env, session));
export function holdUnread(env: string, session: string, text: string) {
  unread.set(draftKey(env, session), text);
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('helm:draft-error', { detail: { env, session } }));
}

/** Throws when the browser does not let Helm read. */
export const loadDraft = (env: string, session: string): string => keep.get(draftKey(env, session)) ?? '';

/** False when only this page has the change. */
export function saveDraft(env: string, session: string, text: string, messageId?: string): boolean {
  const key = draftKey(env, session), owner = OWNER(env, session);
  unread.delete(key);
  if (!text) return [keep.remove(key), keep.remove(owner)].every(Boolean);
  if (!messageId && draftSend(env, session) !== null) keep.remove(owner);
  const saved = keep.set(key, text);
  if (messageId) keep.set(owner, messageId);
  return saved;
}

export const markDraftSend = (env: string, session: string, messageId: string) => { keep.set(OWNER(env, session), messageId); };

export function draftSend(env: string, session: string) {
  try { return keep.get(OWNER(env, session)); }
  catch { return null; }
}

export const clearDraftSend = (env: string, session: string) => { keep.remove(OWNER(env, session)); };

/** Signing out: words that could not be saved leave memory too. */
export function forgetDrafts() { unread.clear(); keep.forget(); }
