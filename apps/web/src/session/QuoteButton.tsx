import { useEffect, useRef, useState, type RefObject } from 'react';
import { selectionClipboard } from '../copySelection';
import { Icon } from '../Icon';

/** The words as a Markdown quote: `> ` before each line. */
export const asQuote = (text: string) => text.trim().split('\n').map(line => (line.trim() ? `> ${line}` : '>')).join('\n');

/** A small button under the words selected in a reply. It puts them in the message box as a quote. */
export function QuoteButton({ root, onQuote }: { root: RefObject<HTMLElement>; onQuote: (quote: string) => void }) {
  const [at, setAt] = useState<{ top: number; left: number; text: string } | null>(null);
  const shown = useRef(false);
  shown.current = !!at;
  useEffect(() => {
    let settle: ReturnType<typeof setTimeout> | undefined, down = false;
    const look = () => {
      const box = root.current, selection = window.getSelection();
      if (!box || !selection?.rangeCount || selection.isCollapsed) { setAt(null); return; }
      const range = selection.getRangeAt(0), common = range.commonAncestorContainer;
      const reply = (common instanceof Element ? common : common.parentElement)?.closest('.turn.assistant');
      if (!reply || !box.contains(reply)) { setAt(null); return; }
      const text = selectionClipboard(selection, box).text;
      const spot = [...range.getClientRects()].filter(r => r.width && r.height).at(-1), view = box.getBoundingClientRect();
      if (!text.trim() || !spot || spot.bottom < view.top || spot.top > view.bottom) { setAt(null); return; }
      // A phone draws its own handles under the words and its own menu above them.
      const gap = matchMedia('(pointer: coarse)').matches ? 30 : 6;
      setAt({ text, top: Math.min(spot.bottom + gap, view.bottom - 44), left: Math.max(view.left + 8, Math.min(spot.right - 40, view.right - 96)) });
    };
    const soon = (ms: number) => { clearTimeout(settle); settle = setTimeout(() => { if (!down) look(); }, ms); };
    const changed = () => { if (window.getSelection()?.isCollapsed) { clearTimeout(settle); setAt(null); } else soon(250); };
    const press = (e: PointerEvent) => { down = e.pointerType === 'mouse'; };
    const lift = () => { down = false; soon(20); };
    const scrolled = () => { if (shown.current) look(); };
    document.addEventListener('selectionchange', changed);
    document.addEventListener('pointerdown', press);
    document.addEventListener('pointerup', lift);
    const box = root.current;
    box?.addEventListener('scroll', scrolled, { passive: true });
    window.addEventListener('resize', scrolled);
    return () => {
      clearTimeout(settle);
      document.removeEventListener('selectionchange', changed);
      document.removeEventListener('pointerdown', press);
      document.removeEventListener('pointerup', lift);
      box?.removeEventListener('scroll', scrolled);
      window.removeEventListener('resize', scrolled);
    };
  }, [root]);
  if (!at) return null;
  return <button type="button" className="quote-button" style={{ top: at.top, left: at.left }}
    onPointerDown={e => e.preventDefault()} onMouseDown={e => e.preventDefault()}
    onClick={() => { onQuote(asQuote(at.text)); setAt(null); window.getSelection()?.removeAllRanges(); }}>
    <Icon name="chat" size={14} />Quote
  </button>;
}
