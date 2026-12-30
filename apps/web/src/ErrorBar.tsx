import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon } from './Icon';

export interface ErrorAction { label: string; run: () => void; busy?: boolean }

/** The bars on screen now, oldest first. The same words show once: in the newest bar. */
const bars: { text: string; close: () => void; redraw: () => void }[] = [];
const redrawAll = () => { for (const bar of bars) bar.redraw(); };

/**
 * The one way to show an error. It always has a close button.
 *
 * - `action`: the button that fixes it (Try again, Sign in, Replace the key).
 * - `calm`: grey, for something Helm still works on. Red is only for a
 *   failure that the owner must act on.
 * - Without `onClose` the bar hides this text itself, until the error clears
 *   or changes. Keep it mounted with an empty text, or it forgets what was
 *   closed.
 */
export function ErrorBar({ text, onClose, action, calm = false, className = '' }: {
  text?: string; onClose?: () => void; action?: ErrorAction; calm?: boolean; className?: string;
}) {
  const [closed, setClosed] = useState('');
  const [, redraw] = useState(0);
  useEffect(() => { if (!text) setClosed(''); }, [text]);
  const shown = !!text && text !== closed;
  const close = useRef(() => {});
  close.current = onClose ?? (() => setClosed(text ?? ''));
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
