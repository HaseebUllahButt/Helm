import { createContext, useSyncExternalStore } from 'react';

/**
 * Notes the owner writes on lines of a change, for the agent. Each is saved on
 * this device with every letter, per chat, so a reload or a closed Git panel
 * loses nothing. A finished note is a chip in the message box and goes out
 * with the next message. An unfinished one (`draft`) waits under its lines.
 */
export interface DiffNote {
  id: string;
  /** The project folder and the file in it. */
  root: string; path: string;
  /** The commit, when the lines are from an old change. */
  commit?: string;
  /** Line numbers, in the new version unless only removed lines were picked. */
  from: number; to: number; side: 'new' | 'old';
  /** The picked lines with their sign, so the note is clear after the file changes. */
  code: string;
  text: string;
  draft?: boolean;
}

export const NOTES_KEY = 'helm.diff-notes:';
const keyOf = (env: string, session: string) => `${NOTES_KEY}${env}:${session}`;
const NONE: DiffNote[] = [];
const held = new Map<string, DiffNote[]>();
/** Chats whose notes the browser did not save: only this page has them. */
const unsaved = new Set<string>();
const listeners = new Set<() => void>();
const tell = () => { for (const l of listeners) l(); };

const isNote = (n: any): n is DiffNote => !!n && typeof n.id === 'string' && typeof n.path === 'string' && typeof n.text === 'string'
  && typeof n.code === 'string' && typeof n.root === 'string' && Number.isFinite(n.from) && Number.isFinite(n.to);
function read(key: string): DiffNote[] {
  let list = held.get(key);
  if (!list) {
    try { const v = JSON.parse(localStorage.getItem(key) || '[]'); list = Array.isArray(v) ? v.filter(isNote).filter((n) => n.text.trim()) : NONE; }
    catch { list = NONE; }
    held.set(key, list);
  }
  return list;
}
function write(key: string, list: DiffNote[]) {
  held.set(key, list);
  // An editor with no words yet is not worth keeping.
  const kept = list.filter((n) => n.text.trim());
  try {
    if (kept.length) localStorage.setItem(key, JSON.stringify(kept)); else localStorage.removeItem(key);
    unsaved.delete(key);
  } catch { if (kept.length) unsaved.add(key); else unsaved.delete(key); }
  tell();
}
globalThis.window?.addEventListener('storage', (e) => { if (e.key?.startsWith(NOTES_KEY) && !unsaved.has(e.key)) { held.delete(e.key); tell(); } });
globalThis.window?.addEventListener('beforeunload', (e) => { if (unsaved.size) e.preventDefault(); });
/** Signing out: notes in memory go too. */
export function forgetNotes() { held.clear(); unsaved.clear(); tell(); }

export interface NoteStore {
  list: () => DiffNote[];
  /** False when only this page has the notes. */
  saved: () => boolean;
  put: (note: DiffNote) => void;
  remove: (...ids: string[]) => void;
}
const stores = new Map<string, NoteStore>();
export function noteStore(env: string, session: string): NoteStore {
  const key = keyOf(env, session);
  let store = stores.get(key);
  if (!store) stores.set(key, store = {
    list: () => read(key),
    saved: () => !unsaved.has(key),
    put: (note) => { const list = read(key); write(key, list.some((n) => n.id === note.id) ? list.map((n) => n.id === note.id ? note : n) : [...list, note]); },
    remove: (...ids) => write(key, read(key).filter((n) => !ids.includes(n.id))),
  });
  return store;
}
const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
export const useNotes = (store?: NoteStore) => useSyncExternalStore(subscribe, () => store?.list() ?? NONE);
export const readyNotes = (list: DiffNote[]) => list.filter((n) => !n.draft && n.text.trim());

/** Where the diffs under it put their notes. No provider, no notes. */
export const NotesPlace = createContext<{ store: NoteStore; root: string } | null>(null);

const base = (path: string) => path.slice(path.lastIndexOf('/') + 1);
const span = (n: Pick<DiffNote, 'from' | 'to'>) => n.from === n.to ? `${n.from}` : `${n.from}–${n.to}`;
export const noteLines = (n: Pick<DiffNote, 'from' | 'to' | 'side'>) => `${n.side === 'old' ? 'Removed line' : 'Line'}${n.from === n.to ? '' : 's'} ${span(n)}`;
export const noteName = (n: DiffNote) => `${base(n.path)} ${span(n)}`;

/** The most lines of code one note sends: the agent can read the file for the rest. */
const CODE_LINES = 40;
/** The message with the notes under the owner's words. */
export function withNotes(words: string, notes: DiffNote[]): string {
  if (!notes.length) return words;
  const parts = notes.map((n) => {
    const lines = n.code.split('\n'), cut = lines.length > CODE_LINES ? [...lines.slice(0, CODE_LINES), `… ${lines.length - CODE_LINES} more lines`] : lines;
    const fence = '`'.repeat(Math.max(3, ...[...n.code.matchAll(/`{3,}/g)].map((m) => m[0].length + 1)));
    return `${n.path}, ${noteLines(n).toLowerCase()}${n.commit ? ` in commit ${n.commit.slice(0, 7)}` : ''}\n${fence}diff\n${cut.join('\n')}\n${fence}\n${n.text.trim()}`;
  });
  const roots = [...new Set(notes.map((n) => n.root))];
  return `${words ? `${words}\n\n` : ''}Notes on the changes in ${roots.join(' and ')}:\n\n${parts.join('\n\n')}`;
}
