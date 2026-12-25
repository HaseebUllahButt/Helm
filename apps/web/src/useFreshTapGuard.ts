import { useCallback, useLayoutEffect, useRef, type MouseEvent } from 'react';

const FRESH_MS = 400;

/**
 * Ignore a tap that lands just after new answers appear: it was meant for
 * what was there before. Keys pass, because their clicks have no detail.
 * Put the result on `onClickCapture` of the box that holds the answers.
 */
export function useFreshTapGuard(shown: unknown) {
  const at = useRef(0);
  useLayoutEffect(() => { at.current = performance.now(); }, [shown]);
  return useCallback((e: MouseEvent) => {
    if (e.detail && performance.now() - at.current < FRESH_MS) { e.preventDefault(); e.stopPropagation(); }
  }, []);
}
