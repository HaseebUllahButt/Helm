import { errorMessage } from './errors';
import type { Client, Session } from './client';
import { newMessageId, numberedDeliveryEnabled, retryableDelivery } from '@helm/protocol/reliable-input';
import { loadDraft, reportDraftFailure, saveDraft } from './draftStore';

/**
 * New chats whose agent is still starting.
 *
 * A CLI takes a second or more to come up - several for some agents, more
 * over a slow link - and the picker used to sit there until it had. Now the
 * chat opens at once and says it is starting; what you type meanwhile waits
 * here and goes in when the agent is ready. Saved before sending so a
 * reload can recover the same start and message numbers.
 */

export interface StartInfo {
  startParams?: Record<string, unknown>;
  envId: string;
  title: string;
  /** Where it runs, as the picker showed it; null for a quick chat. */
  folder: string | null;
  account: string;
  /** The account's id, which the live chat names under its composer. */
  profileId: string;
  engine: string;
  /** The engine's name as people know it, e.g. "Claude". */
  agent: string;
}

export interface StartingChat extends StartInfo {
  id: string;
  owner?: string;
  state: 'starting' | 'failed' | 'started';
  error?: string;
  errorCode?: string;
  replacement?: { startId: string; envId: string };
  session?: Session;
  /** What was sent before the agent was ready; goes in once it is. */
  messageId?: string;
  message: string;
  /** Typed but not sent; becomes the chat's draft. */
  draft: string;
  since: number;
}

const chats = new Map<string, StartingChat>();
const runs = new Map<string, () => Promise<Session>>();
const listeners = new Set<(chat: StartingChat) => void>();
const storageKey = 'helm.startingChat.v1:';
const forgotten = new Set<string>();
/** Signing out: a start still under way must not save its words again. */
export function forgetStartingChats() {
  for (const id of chats.keys()) forgotten.add(id);
  chats.clear(); runs.clear(); origins.clear();
}
function persist(chat: StartingChat) {
  if (forgotten.has(chat.id)) return;
  try { localStorage.setItem(storageKey + chat.id, JSON.stringify(chat)); }
  catch { throw new Error('Cannot save this chat. Keep your text and try again.'); }
}
function removeSaved(id: string) { localStorage.removeItem(storageKey + id); }
// Read before React restores a history entry that names a starting chat.
let restoreError = '';
try {
  for (let i = 0; i < localStorage.length; i++) {
    const key = localStorage.key(i);
    if (!key?.startsWith(storageKey)) continue;
    const chat = JSON.parse(localStorage.getItem(key) ?? 'null') as StartingChat;
    if (chat?.id && chat.envId && chat.startParams) chats.set(chat.id, chat);
    else throw new Error('Invalid saved start');
  }
} catch { restoreError = 'Cannot read saved chats. Check browser storage and reload.'; }
export const startingChatsError = () => restoreError;
function owner(client: Client) {
  if (!client.token) return 'local';
  try {
    const claims = JSON.parse(atob(client.token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    return claims.net && claims.sub ? JSON.stringify([claims.net, claims.sub]) : undefined;
  } catch { return undefined; }
}
const active = new Set<string>();
export function restoreStartingChats(client: Client, online: string[]) {
  const restored: StartingChat[] = [];
  const identity = owner(client);
  if (!identity) { restoreError = 'Cannot check this device. Sign in again.'; return restored; }
  for (const chat of chats.values()) {
    if (chat.owner !== identity || !chat.startParams || !online.includes(chat.envId) || active.has(chat.id)) continue;
    if (runs.has(chat.id)) continue;
    runs.set(chat.id, () => launchSaved(client, chat));
    restored.push(chat);
    // Main retries a saved start on reload. Only the replaceable starts in
    // numbered mode wait for the owner's choice.
    if (!canReplaceStart(chat) && chat.errorCode !== 'start_in_use') attempt(client, chat);
    else if (chat.errorCode !== 'start_in_use') {
      void numberedDeliveryEnabled((method, params, wait) => client.rpc(chat.envId, method, params, wait))
        .then(on => { if (!on && chats.get(chat.id) === chat && !active.has(chat.id)) attempt(client, chat); });
    }
  }
  return restored;
}

/**
 * Chats that came up with nothing sent in them. One is known to be empty,
 * so it can stay on the empty page its placeholder showed rather than
 * "Loading…" while its history is fetched. Only until that history is in.
 */
const cameUpEmpty = new Set<string>();
export const startedEmpty = (sessionId: string) => cameUpEmpty.has(sessionId);
export const loadedChat = (sessionId: string) => { cameUpEmpty.delete(sessionId); };

/**
 * How each chat started here came up, by its placeholder's id and, once up,
 * by its session id. An unused chat is let go when you leave it; going back
 * to it starts the same chat again rather than an empty page.
 */
const origins = new Map<string, { info: StartInfo; run: () => Promise<Session> }>();

const notify = (chat: StartingChat) => { for (const l of listeners) l(chat); };

export function startingChat(id: string): StartingChat | undefined { return chats.get(id); }

export function onStartingChat(listener: (chat: StartingChat) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Start a chat in the background and return its placeholder at once. */
const canReplaceStart = (chat: StartingChat) => chat.state === 'failed' && !chat.session
  && ['chat_folder_missing', 'account_sign_in', 'account_limit', 'account_check_pending'].includes(chat.errorCode ?? '');

const ASK_AGAIN_MS = [4_000, 8_000, 15_000, 30_000];
const ASK_FOR_MS = 120_000;
const LINK_LOST_MS = 30_000;
/** The link failed; the machine itself said nothing about this start. */
const linkLost = (error: any) => !error?.code && /^(not connected|disconnected|session\.start timed out)$/.test(error?.message ?? '');

/**
 * Ask for a numbered start until the machine answers. The machine makes one
 * chat per number and gives it to every ask, so asking again is safe. One
 * lost answer used to leave the chat on "starting" for a minute while its
 * agent was up and waiting.
 */
function askUntilStarted(ask: () => Promise<Session>): Promise<Session> {
  const began = Date.now();
  return new Promise((resolve, reject) => {
    let settled = false, open = 0, asked = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const settle = (end: () => void) => { if (settled) return; settled = true; clearTimeout(timer); end(); };
    const next = (wait: number) => { clearTimeout(timer); timer = setTimeout(again, wait); };
    const again = () => {
      if (settled) return;
      // Each ask ends by itself, and the last one to end reports the failure.
      if (Date.now() - began >= ASK_FOR_MS && open) return;
      open++;
      next(ASK_AGAIN_MS[Math.min(asked++, ASK_AGAIN_MS.length - 1)]);
      ask().then(session => settle(() => resolve(session)), error => {
        open--;
        if (!linkLost(error)) settle(() => reject(error));
        else if (!open && Date.now() - began >= LINK_LOST_MS) settle(() => reject(error));
        else if (!open) next(1_000);
      });
    };
    again();
  });
}

async function launchSaved(client: Client, chat: StartingChat) {
  if (chat.replacement) {
    const { startId, envId } = chat.replacement;
    const key = storageKey + startId;
    // The original machine decides whether Retry or this move owns the
    // failed start. Leave the original draft in storage until it agrees.
    await client.rpc(envId, 'session.start-replace', { startId, replacementId: chat.id });
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null') as StartingChat | null;
    const stored = JSON.parse(localStorage.getItem(storageKey + chat.id) ?? 'null') as StartingChat | null;
    const target = stored?.id === chat.id && stored.owner === chat.owner ? stored : null;
    if (target && !target.replacement) {
      Object.assign(chat, target);
    } else {
      if (!saved) throw new Error('Cannot find the message for this folder change. Open the chat in the other tab.');
      const moved = saved.owner === chat.owner ? [saved.message, saved.draft] : [];
      const next = { ...chat, ...target, draft: [...moved, target?.draft ?? chat.draft].filter(Boolean).join('\n\n'), replacement: undefined };
      persist(next);
      Object.assign(chat, next);
    }
    removeSaved(startId);
    forgetChat(startId);
    origins.delete(startId);
    notify(chat);
  }
  return askUntilStarted(async () =>
    (await client.rpc<{ session: Session }>(chat.envId, 'session.start', { ...chat.startParams, startId: chat.id }, 120_000)).session);
}

export function beginChat(client: Client, info: StartInfo, run: () => Promise<Session>, draft = '', replaces?: string): StartingChat {
  const identity = owner(client);
  if (!identity) throw new Error('Cannot check this device. Sign in again.');
  const source = replaces ? chats.get(replaces) : undefined;
  if (replaces && (!source || source.owner !== identity || !canReplaceStart(source))) throw new Error('This chat can no longer be replaced.');
  const chat: StartingChat = { ...info, owner: identity, id: newMessageId(), state: 'starting', message: '', draft, since: Date.now(),
    ...(source ? { replacement: { startId: source.id, envId: source.envId } } : {}) };
  persist(chat);
  chats.set(chat.id, chat);
  runs.set(chat.id, info.startParams ? () => launchSaved(client, chat) : run);
  origins.set(chat.id, { info, run });
  attempt(client, chat);
  return chat;
}

/** The same chat again, from a placeholder's id or a session id; undefined when it did not start here. */
export function startAgain(client: Client, key: string, draft = ''): StartingChat | undefined {
  const origin = origins.get(key);
  return origin && beginChat(client, origin.info, origin.run, draft);
}

function attempt(client: Client, chat: StartingChat) {
  if (active.has(chat.id)) return;
  active.add(chat.id);
  chat.state = 'starting'; chat.error = undefined; chat.since = Date.now();
  notify(chat);
  runs.get(chat.id)!().then(
    async (session) => {
      chat.session = session;
      const origin = origins.get(chat.id);
      if (origin) origins.set(session.id, origin);
      // Save the target before delivery. Reloads repeat this exact delivery ID.
      persist(chat);
      let draftSaved = true;
      if (chat.draft) {
        try { saveDraft(chat.envId, session.id, chat.draft); }
        catch (failure) { draftSaved = false; reportDraftFailure(chat.envId, session.id, errorMessage(failure), chat.draft); }
      }
      const deliver = async () => {
        if (!chat.message) { if (draftSaved) removeSaved(chat.id); return; }
        try {
          await Promise.resolve().then(() => client.input(chat.envId, { id: session.id, data: chat.message }, 120_000, chat.messageId));
        } catch (error) {
          // The saved failure card already owns these words.
          const failure = error as { deliveryRetained?: boolean; deliveryPersisted?: boolean };
          if (failure?.deliveryRetained === true) {
            if (failure.deliveryPersisted === true && draftSaved) removeSaved(chat.id);
            return;
          }
          if (retryableDelivery(error)) return;
          let prior = '';
          try { prior = loadDraft(chat.envId, session.id); }
          catch (failure) {
            reportDraftFailure(chat.envId, session.id, errorMessage(failure), chat.message, true);
            window.dispatchEvent(new CustomEvent('helm:restore-draft', { detail: { env: chat.envId, id: session.id, text: chat.message } }));
            return;
          }
          chat.draft = [chat.message, prior].filter(Boolean).join('\n\n');
          try { saveDraft(chat.envId, session.id, chat.draft); }
          catch (failure) {
            reportDraftFailure(chat.envId, session.id, errorMessage(failure), chat.draft);
            window.dispatchEvent(new CustomEvent('helm:restore-draft', { detail: { env: chat.envId, id: session.id, text: chat.message } }));
            return;
          }
          // Keep the start copy if saving the live draft failed.
          removeSaved(chat.id);
          window.dispatchEvent(new CustomEvent('helm:restore-draft', {
            detail: { env: chat.envId, id: session.id, text: chat.message },
          }));
          return;
        }
        // A cleanup failure cannot turn accepted words into a fresh draft.
        if (draftSaved) removeSaved(chat.id);
      };
      void deliver().catch((failure) => {
        reportDraftFailure(chat.envId, session.id, errorMessage(failure, { fallback: 'Cannot save this draft. Check browser storage.' }));
      });
      active.delete(chat.id);
      chat.state = 'started';
      if (!chat.message) cameUpEmpty.add(session.id);
      runs.delete(chat.id);
      notify(chat);
    },
  ).catch((e) => {
    active.delete(chat.id); chat.state = 'failed'; chat.error = errorMessage(e);
    chat.errorCode = typeof e?.code === 'string' ? e.code : undefined;
    try {
      if (chat.errorCode === 'start_replaced') {
        chat.message = chat.draft = ''; chat.messageId = undefined;
        // The tab moving the message still needs the saved original until it
        // has written the replacement draft. Do not delete or overwrite it.
      } else persist(chat);
    } catch { /* Keep the last saved copy. */ }
    notify(chat);
  });
}

export function retryChat(client: Client, id: string, numbered = false) {
  const chat = chats.get(id);
  if (chat?.state === 'failed' && (!numbered || !canReplaceStart(chat) || localStorage.getItem(storageKey + id))) attempt(client, chat);
}

/** Queue a message for when the agent is ready. */
export function sendWhenReady(id: string, text: string) {
  const chat = chats.get(id);
  if (!chat || !text.trim()) return;
  const next = { ...chat, message: chat.message ? `${chat.message}\n\n${text}` : text, messageId: chat.messageId ?? newMessageId(), draft: '' };
  persist(next);
  Object.assign(chat, next);
  notify(chat);
}

/** Take a queued message back into the box. */
export function unsendChat(id: string) {
  const chat = chats.get(id);
  if (!chat || chat.session || !chat.message) return;
  const next = { ...chat, draft: chat.draft ? `${chat.message}\n\n${chat.draft}` : chat.message, message: '', messageId: undefined };
  persist(next);
  Object.assign(chat, next);
  notify(chat);
}

export function draftChat(id: string, text: string) {
  const chat = chats.get(id);
  if (chat && chat.state !== 'started') { persist({ ...chat, draft: text }); chat.draft = text; }
}

/** Done with a placeholder: its chat has opened, or it was given up on. */
export function forgetChat(id: string) { chats.delete(id); runs.delete(id); }
