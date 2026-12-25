import { useEffect } from 'react';

/**
 * Close an open ⋯ menu on a tap anywhere else. A fixed scrim cannot do it:
 * `.bar`'s backdrop-filter makes it the containing block for fixed children,
 * so the scrim would only cover the bar. Taps on the menu itself, and on its
 * own toggle (the `aria-haspopup` one that is `aria-expanded`), are left to
 * their own handlers; another menu's toggle closes this one. Escape closes
 * the menu too and puts the keyboard back on its toggle.
 */
export function useDismiss(open: boolean, close: () => void) {
  useEffect(() => {
    if (!open) return;
    const off = (e: PointerEvent) => {
      const t = e.target as Element | null;
      if (!t?.closest?.('.menu, [aria-haspopup][aria-expanded="true"]')) close();
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      e.preventDefault(); e.stopPropagation();
      const toggle = document.querySelector<HTMLElement>('[aria-haspopup][aria-expanded="true"]');
      close();
      toggle?.focus({ preventScroll: true });
    };
    document.addEventListener('pointerdown', off);
    window.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', off);
      window.removeEventListener('keydown', esc, true);
    };
  }, [open, close]);
}
