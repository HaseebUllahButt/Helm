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
const KEY = (env: string, session: string) => `helm-draft:${env}:${session}`;
const OWNER = (env: string, session: string) => `helm-draft-send:${env}:${session}`;
const failures = new Map<string, { message: string; text?: string; unread?: boolean }>();

/** Some words could not be saved: only this page still holds them. */
export const draftsAtRisk = () => [...failures.values()].some((held) => !!held.text);
export function draftFailure(env: string, session: string) { return failures.get(KEY(env, session)); }
export function reportDraftFailure(env: string, session: string, message: string, text?: string, unread = false) {
  failures.set(KEY(env, session), { message, text, unread });
  if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('helm:draft-error', { detail: { env, session, message, text, unread } }));
}

export function loadDraft(env: string, session: string): string {
  try { return localStorage.getItem(KEY(env, session)) ?? ''; }
  catch { throw new Error('Cannot read the saved draft. Check browser storage and reload.'); }
}

export function saveDraft(env: string, session: string, text: string, messageId?: string) {
  try {
    const owner = OWNER(env, session);
    if (text) {
      if (localStorage.getItem(owner) !== null) localStorage.removeItem(owner);
      localStorage.setItem(KEY(env, session), text);
      if (messageId) localStorage.setItem(owner, messageId);
    } else {
      // Keep the number if storage refuses to clear the draft.
      localStorage.removeItem(KEY(env, session));
      localStorage.removeItem(owner);
    }
    failures.delete(KEY(env, session));
  } catch {
    throw new Error(text
      ? 'Cannot save this draft. Keep this chat open to keep your words.'
      : 'Cannot clear the saved draft. Old words may return.');
  }
}

export function markDraftSend(env: string, session: string, messageId: string) {
  try { localStorage.setItem(OWNER(env, session), messageId); }
  catch { throw new Error('Cannot save the message number. Keep this chat open.'); }
}

export function draftSend(env: string, session: string) {
  try { return localStorage.getItem(OWNER(env, session)); }
  catch { return null; }
}

export function clearDraftSend(env: string, session: string) {
  localStorage.removeItem(OWNER(env, session));
}

/** Signing out: words that could not be saved leave memory too. */
export function forgetDrafts() { failures.clear(); }
