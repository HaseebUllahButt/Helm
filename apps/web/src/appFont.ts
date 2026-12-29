/**
 * Geist for the whole app, conversations too: every device shows the same
 * type, and on Linux the system face is a plain Arial copy. Variable, Latin
 * only, 29 KB, OFL (fonts/geist-OFL.txt).
 *
 * On a new device the chat list comes first: on a weak link the font held it
 * back for 2.5 seconds. A device that ran Helm before has the font saved, and
 * starts it before the first paint.
 */
export function loadAppFont() {
  if (typeof FontFace !== 'function') return;
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    const face = new FontFace('Geist', 'url("/fonts/geist-latin-var.woff2") format("woff2")', { weight: '100 900', style: 'normal', display: 'swap' });
    document.fonts.add(face);
    void face.load().catch(() => {});
  };
  let known = !!navigator.serviceWorker?.controller;
  try { known ||= localStorage.length > 0; } catch { /* no storage: a new device */ }
  if (known) { start(); return; }
  window.addEventListener('helm:list-ready', start, { once: true });
  setTimeout(start, 20_000);
}
