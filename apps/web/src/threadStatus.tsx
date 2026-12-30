import { useSyncExternalStore } from 'react';
import { Icon } from './Icon';
import { busyWord, needsAttention, needsCloneRetry, needsRecovery, runningThread, waitsForOwner } from './format';
import { waitingSince } from './useNow';

/**
 * What a sidebar row says at its right edge, in one slot: it is working, it
 * needs you, it failed, it finished and you have not looked yet,
 * or - when none of that is true - how long ago it last did anything.
 */

type Thread = {
  id: string; status?: string; pending?: number; compacting?: unknown; updatedAt?: number; turns?: number; hasInput?: boolean; alive?: boolean;
  /** When the owner last looked, on any device - the machine keeps it. */
  seenAt?: number;
  team?: { working?: number; blocked?: number; failed?: number };
  recovery?: { kind?: string } | null;
  /** Started on a repo still coming down from GitHub. */
  clone?: { state?: string; percent?: number } | null;
  chatWorktree?: { setup?: string } | null;
};

export type ThreadMood = 'needs' | 'failed' | 'working' | 'unread' | 'quiet';

/** The turn failed (or hit a limit) and nothing is running on top of it. */
export const failedThread = (s: Thread) =>
  !runningThread(s) && ((needsRecovery(s) && s.recovery?.kind !== 'restart') || !!s.team?.failed || needsCloneRetry(s));

export function moodOf(s: Thread, unread: boolean): ThreadMood {
  // Also while the chat itself still works: its helper cannot go on without you.
  if (waitsForOwner(s) || s.team?.blocked) return 'needs';
  if (runningThread(s)) return 'working';
  if (failedThread(s)) return 'failed';
  if (needsAttention(s)) return 'needs';
  return unread ? 'unread' : 'quiet';
}

// ------------------------------------------------------------ seen / unread

const SEEN_KEY = 'helm-seen:v1';
const KEEP_MS = 30 * 86_400_000;
type Seen = { since: number; at: Record<string, number> };
let seen: Seen | null = null;
const watchers = new Set<() => void>();
let version = 0;

function readSeen(): Seen {
  if (seen) return seen;
  let stored: Seen | null = null;
  try {
    const raw = localStorage.getItem(SEEN_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed.since === 'number' && parsed.at && typeof parsed.at === 'object') stored = parsed;
  } catch { /* storage denied or damaged: start fresh */ }
  // The first time this device runs this, everything already finished counts
  // as read - otherwise the whole history would light up green at once.
  seen = stored ?? { since: Date.now(), at: {} };
  if (!stored) writeSeen();
  return seen;
}

function writeSeen() {
  try { localStorage.setItem(SEEN_KEY, JSON.stringify(seen)); } catch { /* full or blocked: the check just returns next visit */ }
}

/**
 * The owner has looked at this thread as it is now. This device answers at
 * once; the machine is told too (by the caller), so the others follow.
 * False when this device already had it as seen.
 */
export function markSeen(id: string, at = Date.now()): boolean {
  const state = readSeen();
  if ((state.at[id] ?? 0) >= at) return false;
  state.at[id] = at;
  const cutoff = Date.now() - KEEP_MS;
  for (const key of Object.keys(state.at)) if (state.at[key] < cutoff) delete state.at[key];
  writeSeen();
  version += 1;
  watchers.forEach((fn) => fn());
  return true;
}

/** When this device last looked at the thread; 0 when it never did. */
export const seenHere = (id: string) => readSeen().at[id] ?? 0;

function subscribeSeen(fn: () => void) {
  watchers.add(fn);
  return () => { watchers.delete(fn); };
}

/** Marking one chat read only changes that row and the shelf totals. */
export function useUnread(s: Thread) {
  return useSyncExternalStore(subscribeSeen, () => isUnread(s), () => isUnread(s));
}

/** Re-render when something was marked seen. */
export function useSeenVersion() {
  return useSyncExternalStore(
    subscribeSeen,
    () => version,
    () => version,
  );
}

// A restart can leave the first message saved without a completed reply.
export const hasMessages = (s: Thread) => !!s.hasInput || (s.turns ?? 0) > 0;

/** Finished since the owner last looked: a settled thread whose finish time is newer than the last look. */
export function isUnread(s: Thread): boolean {
  if (!s.updatedAt || !hasMessages(s)) return false;
  if (s.status !== 'idle' && s.status !== 'done') return false;
  const state = readSeen();
  return s.updatedAt > Math.max(state.since, state.at[s.id] ?? 0, s.seenAt ?? 0);
}

/** Finished since the machine last heard of a look, on any device. */
export function unseenFinish(s: Thread): boolean {
  if (!s.updatedAt || !hasMessages(s)) return false;
  if (s.status !== 'idle' && s.status !== 'done') return false;
  return s.updatedAt > (s.seenAt ?? 0);
}

/** "5m", "2h", "3d" - and "now" for the first moments. */
export const compactAge = (ts: number | undefined, now: number) => {
  const text = waitingSince(ts, now);
  return text === 'just now' ? 'now' : text;
};

export function ThreadStatus({ s, mood, now }: { s: Thread; mood: ThreadMood; now: number }) {
  if (mood === 'needs') {
    return <span className="tstat needs" data-mood="needs"><Icon name="ask" size={13} /><span>Needs you</span></span>;
  }
  if (mood === 'failed') {
    return <span className="tstat failed" data-mood="failed"><Icon name="alert" size={13} /><span>Failed</span></span>;
  }
  if (mood === 'working') {
    // "starting" and "compacting" are not the turn's work yet; the word says so.
    const word = s.clone?.state === 'cloning' ? `copying from GitHub ${s.clone.percent ?? 0}%`
      : s.chatWorktree?.setup === 'running' ? 'setting up' : busyWord(s.status, s.compacting);
    if (word === 'working') return <span className="tstat working bare" data-mood="working" role="img" aria-label="Working" title="Working"><i /></span>;
    return (
      <span className="tstat working" data-mood="working">
        <i />
        <span>{word === 'compacting' ? 'shortening chat history' : word}</span>
      </span>
    );
  }
  if (mood === 'unread') {
    // A green dot before the age: new, and when, in one place.
    return <span className="tstat unread" data-mood="unread" role="img" aria-label="Finished. You have not opened this chat." title="Finished. You have not opened this chat."><i />{compactAge(s.updatedAt, now)}</span>;
  }
  const age = compactAge(s.updatedAt, now);
  return age ? <span className="tstat quiet" data-mood="quiet">{age}</span> : null;
}
