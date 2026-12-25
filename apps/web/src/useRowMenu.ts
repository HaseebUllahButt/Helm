import { useCallback, useEffect } from 'react';
import { useDismiss } from './useDismiss';

const EDGE = 8;

/** Beside its button, where all of it shows: below, above, or to the side. */
function place(menu: HTMLElement) {
  const button = menu.previousElementSibling?.getBoundingClientRect();
  if (!button) return;
  const { offsetWidth: width, offsetHeight: height } = menu;
  const fits = (top: number) => top >= EDGE && top + height <= window.innerHeight - EDGE;
  let left = button.right - width;
  let top = button.bottom + 2;
  if (!fits(top)) top = button.top - height - 2;
  if (!fits(top)) {
    top = window.innerHeight - EDGE - height;
    if (button.right + 4 + width <= window.innerWidth - EDGE) left = button.right + 4;
  }
  menu.style.left = `${Math.max(EDGE, left)}px`;
  menu.style.top = `${Math.max(EDGE, top)}px`;
}

/**
 * The ⋯ menu of a row in a list that scrolls. The list cuts off what leaves
 * it, so the menu is a popover, above the whole page. It closes when the
 * list moves under it. Give the ref to the menu, directly after its button.
 */
export function useRowMenu(open: boolean, close: () => void) {
  useDismiss(open, close);
  useEffect(() => {
    if (!open) return;
    const moved = (e: Event) => { if (!(e.target as Element | null)?.closest?.('.row-menu')) close(); };
    window.addEventListener('scroll', moved, true);
    window.addEventListener('resize', close);
    return () => { window.removeEventListener('scroll', moved, true); window.removeEventListener('resize', close); };
  }, [open, close]);
  return useCallback((menu: HTMLDivElement | null) => {
    if (!menu) return;
    menu.setAttribute('popover', 'manual');
    menu.showPopover?.();
    place(menu);
  }, []);
}
