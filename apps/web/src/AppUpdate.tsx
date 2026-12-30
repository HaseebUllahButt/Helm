import { useEffect } from 'react';
import { draftsAtRisk } from './draftStore';
import { imagesAtRisk } from './session/useDraftImages';
import { reloadApp } from './reload';

/** How long nobody has typed, tapped or scrolled before a reload is safe. */
const QUIET_MS = 20_000;
/**
 * Just opened: a reload over a slow link can be answered with the saved old
 * build, and the newer one is only noticed once the page is up. Nothing has
 * happened on it yet, so switching straight away loses nothing - waiting for
 * a quiet moment meant opening a panel at once kept the old screen showing.
 */
const JUST_OPENED_MS = 15_000;

/**
 * Whether the new version is on this device. The worker (sw.js) downloads it
 * while the old one stays usable; a reload before that showed an empty page
 * for 20 seconds on a weak link. An older worker does not answer: then the
 * reload downloads it, as before.
 */
function brought(): Promise<boolean> {
  const worker = navigator.serviceWorker?.controller;
  if (!worker) return Promise.resolve(true);
  return new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    let timer = setTimeout(() => resolve(true), 5_000);
    port1.onmessage = ({ data }) => {
      clearTimeout(timer);
      if (data?.started) timer = setTimeout(() => resolve(false), 600_000);
      else resolve(data?.ready === true);
    };
    worker.postMessage({ type: 'helm:prepare' }, [port2]);
  });
}

/**
 * A new web build reloads the page by itself, at a moment nobody will feel:
 * straight away while the page is in the background, otherwise once the
 * owner has stopped touching it and is not in the middle of typing or a
 * dialog. It never reloads over words that only this page holds. A box that
 * keeps its own words says so with `data-saved`; work that is not in a text
 * box, such as a recording, says `data-unsaved`.
 */
export function AppUpdate({ reload = reloadApp, quietMs = QUIET_MS, justOpenedMs = JUST_OPENED_MS }: { reload?: () => void; quietMs?: number; justOpenedMs?: number }) {
  useEffect(() => {
    let stopped = false;
    let checking = false;
    let ready = false;
    let lastTouch = Date.now();
    const edited = new Set<HTMLElement>();
    const onInput = (event: Event) => {
      const el = event.target as HTMLElement;
      if (el.matches?.('textarea, [contenteditable], input:not([type=search], [type=checkbox], [type=radio], [type=range], [type=file])')
        && !el.closest('.xterm')) edited.add(el);
    };
    /** Something here would be lost: a box edited since this page opened, or a recording. */
    const holdsWork = () => {
      for (const el of edited) {
        const text = (el as HTMLInputElement).value ?? el.textContent;
        if (!el.isConnected || !text) edited.delete(el);
        else if (!el.closest('[data-saved]')) return true;
      }
      return draftsAtRisk() || imagesAtRisk() || !!document.querySelector('[data-unsaved]');
    };
    const typing = () => {
      const el = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
      return !!el && (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT' || el.isContentEditable) && !!el.value;
    };
    const busy = () => typing() || !!document.querySelector('[role="dialog"], [aria-modal="true"]');
    const maybeReload = () => {
      if (!ready || stopped || holdsWork()) return;
      const justOpened = performance.now() < justOpenedMs && !typing();
      if (document.hidden || justOpened || (Date.now() - lastTouch >= quietMs && !busy())) { stopped = true; reload(); }
    };
    const check = async () => {
      if (checking || ready) return;
      checking = true;
      try {
        const response = await fetch('/api/version', { cache: 'no-store', signal: AbortSignal.timeout(20_000) });
        if (!response.ok || stopped) return;
        const version = await response.json();
        const own = document.querySelector<HTMLScriptElement>('script[type="module"]')?.src;
        if (version?.build && own && !own.endsWith(version.build) && await brought()) { ready = true; maybeReload(); }
      } catch { /* offline, or a development server without a version route */ }
      finally { checking = false; }
    };
    const touched = () => { lastTouch = Date.now(); };
    const visible = () => { if (document.visibilityState === 'visible') void check(); else maybeReload(); };
    void check();
    document.addEventListener('input', onInput, true);
    const touches = ['keydown', 'pointerdown', 'wheel', 'touchstart'] as const;
    touches.forEach((type) => window.addEventListener(type, touched, { passive: true, capture: true }));
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', visible);
    window.addEventListener('pageshow', visible);
    const poll = setInterval(() => { void check(); }, 60_000);
    const settle = setInterval(maybeReload, 5_000);
    return () => {
      stopped = true;
      document.removeEventListener('input', onInput, true);
      clearInterval(poll); clearInterval(settle);
      touches.forEach((type) => window.removeEventListener(type, touched, { capture: true }));
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', visible);
      window.removeEventListener('pageshow', visible);
    };
  }, [reload, quietMs, justOpenedMs]);
  return null;
}
