import { useEffect, useState } from 'react';

/**
 * Small records that exist only on this device: unsent words, messages on
 * their way, chats that start. The browser can refuse a write: its storage is
 * full, or the owner blocked it. Then the record stays in memory, the page
 * works as before, and Helm tries again until the browser takes it. Nothing
 * here throws on a write, so a full browser never stops a send.
 */
const held = new Map<string, string | null>();
const watchers = new Set<() => void>();
const changed = () => { for (const tell of watchers) tell(); };

/** Copies that Helm can load again. They go first when the browser is full. */
const COPIES = /^(helm\.workspace:|helm-folders:|helm\.limits\.|helm\.visual\.heights|helm\.plans\.|helm-seen:)/;
export function dropCopies() {
  try { for (const key of Object.keys(localStorage)) if (COPIES.test(key)) localStorage.removeItem(key); } catch { /* blocked */ }
}

function write(key: string, value: string | null) {
  try {
    if (value === null) localStorage.removeItem(key); else localStorage.setItem(key, value);
    return true;
  } catch { return false; }
}

const RETRY_MS = [300, 600, 1200, 2400];
const RETRY_LATER_MS = 15_000;
let timer: ReturnType<typeof setTimeout> | undefined;
let tries = 0;
function flush() {
  timer = undefined;
  if (tries === 1) dropCopies();
  for (const [key, value] of held) if (write(key, value)) held.delete(key);
  if (held.size) later(); else tries = 0;
  changed();
}
function later() {
  if (timer || typeof setTimeout === 'undefined') return;
  timer = setTimeout(flush, RETRY_MS[tries] ?? RETRY_LATER_MS);
  tries++;
}
function put(key: string, value: string | null) {
  const had = held.delete(key);
  const saved = write(key, value);
  if (!saved) { held.set(key, value); later(); }
  if (had || !saved) changed();
  return saved;
}

export const keep = {
  /** Throws when the browser does not let Helm read. */
  get: (key: string): string | null => held.has(key) ? held.get(key)! : localStorage.getItem(key),
  /** True when the browser has it, false when only this page does. */
  set: (key: string, value: string) => put(key, value),
  remove: (key: string) => put(key, null),
  /** Every key with this start. When the browser blocks reads: what this page wrote. */
  keys(prefix: string): string[] {
    const found = new Set<string>();
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key?.startsWith(prefix)) found.add(key);
      }
    } catch { /* blocked: nothing earlier can be read */ }
    for (const [key, value] of held) if (key.startsWith(prefix)) { if (value === null) found.delete(key); else found.add(key); }
    return [...found];
  },
  /** Only this page has the newest value. */
  isHeld: (key: string) => held.has(key),
  /** A reload would lose words. */
  atRisk: () => [...held.values()].some((value) => value !== null),
  /** Sign out: what is in memory goes too. */
  forget() { held.clear(); clearTimeout(timer); timer = undefined; tries = 0; changed(); },
  watch(tell: () => void) { watchers.add(tell); return () => { watchers.delete(tell); }; },
};

/** Whether only this page has one of these records. */
export function useHeld(...keys: string[]): boolean {
  const read = () => keys.some((key) => held.has(key) && held.get(key) !== null);
  const [value, setValue] = useState(read);
  const name = keys.join('\n');
  useEffect(() => { const tell = () => setValue(read()); tell(); return keep.watch(tell); }, [name]);
  return value;
}
