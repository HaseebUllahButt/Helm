import { useCallback, useEffect, useRef, useState } from 'react';
import type { DetailsTab } from './ThreadDetails';
import { readLocal, useWide, writeLocal } from './SideDock';

/** What can sit beside the chat besides the canvas. */
export type DockName = 'git' | 'terminal';
const dockKey = (env: string, session: string) => `helm.dock.${env}:${session}`;
const DOCK_EVENT = 'helm:dock';
/** Ask the chat on screen to open a dock, Git also at one changed file. The search box and the canvas do this. */
export const openDock = (name: DockName, file?: string) => window.dispatchEvent(new CustomEvent(DOCK_EVENT, { detail: { name, file } }));

/**
 * The panels of one chat. The canvas, Git and the terminal share one place
 * beside the chat, so opening one closes the other. On a wide screen the open
 * one comes back after a reload. On a phone Git is a whole screen, and a chat
 * must never open under it by itself.
 */
export function useChatPanels(env: string, session: string, canvas: { open: boolean; setOpen: (open: boolean) => void }, first: DetailsTab | null = null) {
  const wide = useWide();
  const key = dockKey(env, session);
  const [dock, setDockRaw] = useState<DockName | null>(() => {
    const held = wide ? readLocal(key) : null;
    return held === 'git' || held === 'terminal' ? held : null;
  });
  /** Opened by a press now, not brought back: only then may it start a terminal. */
  const [pressed, setPressed] = useState(false);
  const [file, setFile] = useState<string>();
  const [details, setDetailsRaw] = useState<DetailsTab | null>(first);
  const now = useRef({ wide, details, canvas }); now.current = { wide, details, canvas };
  const setDock = useCallback((next: DockName | null) => {
    if (next) { if (now.current.canvas.open) now.current.canvas.setOpen(false); setPressed(true); }
    setDockRaw(next);
    if (now.current.wide || !next) writeLocal(key, next ?? '');
  }, [key]);
  // The canvas opened, by the owner or by the agent: it takes the place.
  useEffect(() => { if (canvas.open && dock) setDock(null); }, [canvas.open]); // eslint-disable-line react-hooks/exhaustive-deps
  const setDetails = useCallback((next: DetailsTab | null | ((open: DetailsTab | null) => DetailsTab | null)) => {
    const value = typeof next === 'function' ? next(now.current.details) : next;
    setDetailsRaw(value === 'changes' ? null : value);
    if (value === 'changes') setDock('git');
  }, [setDock]);
  useEffect(() => {
    const open = (event: Event) => { const { name, file } = (event as CustomEvent<{ name: DockName; file?: string }>).detail; setDetailsRaw(null); setFile(file); setDock(name); };
    window.addEventListener(DOCK_EVENT, open);
    return () => window.removeEventListener(DOCK_EVENT, open);
  }, [setDock]);
  return {
    wide, details, setDetails, pressed, file,
    dock: canvas.open ? null : dock,
    toggle: (name: DockName) => { setDetailsRaw(null); setFile(undefined); setDock(!canvas.open && dock === name ? null : name); },
    close: useCallback(() => setDock(null), [setDock]),
  };
}
