const watched = new WeakSet<HTMLElement>();
const pending = new Set<HTMLElement>();

// Read every width before changing any fades. Otherwise each title can
// force a fresh style calculation for the title after it.
function measure() {
  const changes: [HTMLElement, boolean][] = [];
  for (const el of pending) {
    const width = el.clientWidth;
    // A phone hides the sidebar while a chat is open. Its resize observer
    // checks the titles again when the reader returns.
    if (width) changes.push([el, el.scrollLeft + width < el.scrollWidth - 1]);
  }
  pending.clear();
  for (const [el, cut] of changes) el.toggleAttribute('data-more', cut);
}

function schedule(el: HTMLElement) {
  if (!pending.size) requestAnimationFrame(measure);
  pending.add(el);
}

let sizes: ResizeObserver | undefined;

/** Fade the right edge of a title or chip while more text lies beyond it. */
export function fadeWhenCut(el: HTMLElement | null) {
  if (!el || watched.has(el)) return;
  watched.add(el);
  const check = () => schedule(el);
  el.addEventListener('scroll', check, { passive: true });
  sizes ??= new ResizeObserver(entries => {
    for (const entry of entries) schedule(entry.target as HTMLElement);
  });
  sizes.observe(el);
  new MutationObserver(check).observe(el, { childList: true, subtree: true, characterData: true });
  check();
}
