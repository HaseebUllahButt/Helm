import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';

// Keep one observer per chat, rather than one per saved message. Empty rows
// keep their measured space. Nearby messages build Markdown and tools first.
const observers = new WeakMap<Element, {
  observer: IntersectionObserver; rows: Map<Element, (visible: boolean) => void>; remainder: number; pinnedAt?: number;
}>();
function observe(root: Element, node: Element, changed: (visible: boolean) => void) {
  let group = observers.get(root);
  if (!group) {
    const rows = new Map<Element, (visible: boolean) => void>();
    const margin = 1000, firstMargin = 500;
    let first = true;
    const observer = new IntersectionObserver(entries => {
      for (const { target, isIntersecting, boundingClientRect: box, rootBounds } of entries) {
        const change = rows.get(target);
        if (!change) continue;
        // Measure the first screen and half the buffer on open. A tall reply can
        // push several placeholders out of the buffer by the next paint.
        if (first && isIntersecting && rootBounds &&
          (box.bottom <= rootBounds.top + margin - firstMargin || box.top >= rootBounds.bottom - margin + firstMargin)) {
          observer.unobserve(target);
          observer.observe(target);
        } else change(isIntersecting);
      }
      first = false;
    }, { root, rootMargin: `${margin}px 0px` });
    group = { observer, rows, remainder: 0 };
    observers.set(root, group);
  }
  group.rows.set(node, changed); group.observer.observe(node);
  return () => {
    group.rows.delete(node); group.observer.unobserve(node);
    if (!group.rows.size) {
      group.observer.disconnect(); observers.delete(root);
    }
  };
}

// Fill one more row between paints, newest first. A scroll can still
// bring a row into view immediately through the observer above.
const pending = new WeakMap<Element, Set<() => void>>();
function fillLater(root: Element, draw: () => void) {
  const queue = pending.get(root) ?? new Set<() => void>();
  if (!pending.has(root)) {
    pending.set(root, queue);
    const schedule = () => requestAnimationFrame(() => {
      if (typeof window.requestIdleCallback === 'function') window.requestIdleCallback(next, { timeout: 100 });
      else setTimeout(next, 0);
    });
    const next = () => {
      const row = Array.from(queue).at(-1);
      if (row) { queue.delete(row); row(); }
      if (queue.size) schedule();
      else pending.delete(root);
    };
    schedule();
  }
  queue.add(draw);
  return () => { queue.delete(draw); };
}

export function WindowedRow({ children, enabled, fill = false, eager = false, force = false, turn, prompt = false }: {
  children: ReactNode; enabled: boolean; fill?: boolean; eager?: boolean; force?: boolean; turn?: string; prompt?: boolean;
}) {
  const box = useRef<HTMLDivElement>(null);
  const height = useRef(180);
  const [near, setNear] = useState(!enabled || eager);
  const visible = useRef(false), above = useRef(false), pin = useRef(false), forced = useRef(force);
  const changeVisibility = useRef<(inside: boolean) => void>();
  forced.current = force;
  const shown = !enabled || near || force;
  const rendered = useRef(shown);
  rendered.current = shown;
  useLayoutEffect(() => {
    const node = box.current, root = node?.closest('.chat');
    if (!enabled || !node || !root) return;
    const change = (inside: boolean) => {
      // The observer reports every placeholder once on mount. An empty
      // row outside the window has no selection or height to measure.
      if (!inside && (fill || !rendered.current && !visible.current)) return;
      if (inside) cancel?.();
      pin.current = inside && !rendered.current && root.scrollHeight - root.scrollTop - root.clientHeight < 2;
      if (pin.current) observers.get(root)!.pinnedAt = root.scrollTop;
      visible.current = inside;
      if (!inside) {
        const selection = window.getSelection();
        // Keep open tools, active controls, pictures and selected words intact.
        if (forced.current || node.contains(document.activeElement)
          || selection && !selection.isCollapsed && selection.containsNode(node, true)
          || node.querySelector('[aria-expanded="true"], details[open], iframe, video')) return;
      }
      // Only for the row's own first draw: a mark left on a row that is
      // already drawn would move the chat at some later, unrelated change.
      above.current = inside && !rendered.current && node.getBoundingClientRect().bottom <= root.getBoundingClientRect().top;
      setNear(inside);
    };
    changeVisibility.current = change;
    const cancel = fill && !near ? fillLater(root, () => change(true)) : undefined;
    const stop = observe(root, node, change);
    return () => { stop(); cancel?.(); };
  }, [enabled, fill]);
  useLayoutEffect(() => {
    if (!shown) return;
    const node = box.current, root = node?.closest('.chat');
    if (!node || !root) return;
    const measure = (next: number) => {
      const delta = next - height.current;
      height.current = next;
      const group = observers.get(root);
      // A reader can scroll up before React commits. A shorter page also
      // lowers scrollTop, but keeps us at the end. Each row in this batch
      // must account for the last row's correction.
      if (pin.current && group?.pinnedAt !== undefined &&
        (root.scrollTop >= group.pinnedAt - 1 || root.scrollHeight - root.scrollTop - root.clientHeight < 2)) {
        root.scrollTop = root.scrollHeight;
        group.pinnedAt = root.scrollTop;
      } else if (above.current && delta) {
        if (group) group.pinnedAt = undefined;
        // Scroll positions snap to pixels. Carry the fraction across rows
        // so a reader halfway up the chat does not drift as they fill in.
        const target = root.scrollTop + delta + (group?.remainder ?? 0);
        root.scrollTop = target;
        const rest = target - root.scrollTop;
        if (group) group.remainder = Math.abs(rest) < 1 ? rest : 0;
      }
      above.current = false; pin.current = false;
      // Moving the page ends a smooth scroll halfway. Let a jump go on.
      if (delta) root.dispatchEvent(new Event('rowresize'));
    };
    // Only a placeholder replaced above the reader needs its new height
    // immediately. For a fresh chat the browser measures all rows together.
    if (above.current || pin.current) measure(node.getBoundingClientRect().height);
    const resize = new ResizeObserver(([entry]) => {
      measure(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
    });
    resize.observe(node);
    const selection = () => { if (!visible.current) changeVisibility.current?.(false); };
    document.addEventListener('selectionchange', selection);
    node.addEventListener('focusout', selection);
    return () => {
      resize.disconnect(); document.removeEventListener('selectionchange', selection); node.removeEventListener('focusout', selection);
    };
  }, [shown]);
  return <div ref={box} className="timeline-row" data-row-turn={turn} data-row-prompt={prompt || undefined}
    data-row-visible={shown || undefined} style={{ display: 'flow-root', ...(shown ? {} : { height: height.current }) }}>
    {shown ? children : null}
  </div>;
}

/** Read one older page only when the reader moves toward the top. */
export function useEarlierOnScroll(box: RefObject<HTMLElement>, earlier: boolean, loading: boolean,
  read?: () => void | Promise<void>) {
  const current = useRef({ earlier, loading, read });
  current.current = { earlier, loading, read };
  useEffect(() => {
    const node = box.current;
    if (!node) return;
    let top = node.scrollTop, touch = 0, pending = false, gesture = false;
    const request = () => {
      const state = current.current;
      if (pending || !state.earlier || state.loading || !state.read || node.scrollTop > node.clientHeight) return;
      pending = true; gesture = false;
      void Promise.resolve(state.read()).finally(() => { pending = false; });
    };
    const scroll = () => { const before = top; top = node.scrollTop; if (gesture && top < before - 1) request(); };
    const wheel = (event: WheelEvent) => { if (event.deltaY < 0) { gesture = true; request(); } };
    const pointer = () => { gesture = true; };
    const key = (event: KeyboardEvent) => { if (['ArrowUp', 'PageUp', 'Home'].includes(event.key)) gesture = true; };
    const start = (event: TouchEvent) => { gesture = true; touch = event.touches[0]?.clientY ?? 0; };
    const move = (event: TouchEvent) => {
      const next = event.touches[0]?.clientY ?? touch;
      if (next > touch + 5) request();
      touch = next;
    };
    node.addEventListener('scroll', scroll, { passive: true });
    node.addEventListener('pointerdown', pointer, { passive: true });
    node.addEventListener('keydown', key);
    node.addEventListener('wheel', wheel, { passive: true });
    node.addEventListener('touchstart', start, { passive: true });
    node.addEventListener('touchmove', move, { passive: true });
    return () => {
      node.removeEventListener('scroll', scroll); node.removeEventListener('wheel', wheel);
      node.removeEventListener('pointerdown', pointer); node.removeEventListener('keydown', key);
      node.removeEventListener('touchstart', start); node.removeEventListener('touchmove', move);
    };
  }, [box]);
}
