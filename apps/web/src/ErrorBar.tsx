import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icon';

export interface ErrorAction { label: string; run: () => void; busy?: boolean }

/** The bars on screen now, oldest first. The same words show once: in the newest bar. */
const bars: { text: string; close: () => void; redraw: () => void }[] = [];
const redrawAll = () => { for (const bar of bars) bar.redraw(); };

/** When the owner last did something. An error that comes back before that is the same one. */
let touched = 0;
if (typeof window !== 'undefined') for (const kind of ['pointerdown', 'keydown']) {
  window.addEventListener(kind, () => { touched = performance.now(); }, { capture: true, passive: true });
}

const CLOSED = 'helm.closed-notices';
function closedForGood(): string[] {
  try { const saved = JSON.parse(localStorage.getItem(CLOSED) ?? '[]'); return Array.isArray(saved) ? saved : []; } catch { return []; }
}
function closeForGood(name: string) {
  try { localStorage.setItem(CLOSED, JSON.stringify([...closedForGood().filter((item) => item !== name), name].slice(-100))); } catch { /* this visit only */ }
}

/**
 * The one way to show an error. It always has a close button.
 *
 * - `action`: the button that fixes it (Try again, Sign in, Replace the key).
 * - `calm`: grey, for something Helm still works on. Red is only for a
 *   failure that the owner must act on.
 * - Without `onClose` the bar hides this text itself, until the error clears.
 * - A closed text stays closed when only a background check finds it again.
 *   It shows again after the owner did something. Keep the bar mounted with
 *   an empty text, or it forgets what was closed.
 */
export function ErrorBar({ text, onClose, action, calm = false, className = '', once }: {
  text?: string; onClose?: () => void; action?: ErrorAction; calm?: boolean; className?: string;
  /** A name for a notice that the machine keeps. Closed here, it stays closed on this device. */
  once?: string;
}) {
  const [closed, setClosed] = useState(() => once && closedForGood().includes(once) ? text ?? '' : '');
  const closedAt = useRef(0);
  const [, redraw] = useState(0);
  useEffect(() => { if (text && touched > closedAt.current) setClosed(''); }, [text]);
  const shown = !!text && text !== closed;
  const close = useRef(() => {});
  close.current = () => { closedAt.current = performance.now(); setClosed(text ?? ''); if (once) closeForGood(once); onClose?.(); };
  const own = useRef<(typeof bars)[number] | null>(null);
  useLayoutEffect(() => {
    if (!shown || !text) return;
    const bar = { text, close: () => close.current(), redraw: () => redraw((n) => n + 1) };
    own.current = bar;
    bars.push(bar);
    redrawAll();
    return () => { bars.splice(bars.indexOf(bar), 1); own.current = null; redrawAll(); };
  }, [shown, text]);
  if (!shown) return null;
  const newest = bars.filter((bar) => bar.text === text).at(-1);
  if (own.current && newest && newest !== own.current) return null;
  return <div className={`error closable ${calm ? 'calm ' : ''}${className}`} role={calm ? 'status' : 'alert'}>
    <span>{text}</span>
    {action && <button type="button" className="error-action" disabled={action.busy} onClick={action.run}>{action.label}</button>}
    <button type="button" className="error-close" aria-label="Close error" title="Close"
      onClick={() => { for (const bar of bars.filter((item) => item.text === text)) bar.close(); if (!own.current) close.current(); }}><Icon name="close" size={14} /></button>
  </div>;
}
