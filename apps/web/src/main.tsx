import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles.css';
import { App } from './App';
import { AppUpdate } from './AppUpdate';
import { loadAppFont } from './appFont';
import { AppErrorBoundary } from './AppErrorBoundary';
import { applyAppearance, watchSystemTheme } from './appearance';
import { clearRefreshMarker } from './reload';
import { blockBrowserKeys } from './browserKeys';
import { addWindowClose } from './windowClose';
import { warmModels } from './modelCache';
import { takeSharedText } from './session/phoneShare';

// An iPhone zooms in by itself on a small text box unless a page sets this,
// and still lets the owner pinch. Android would stop the pinch, so it goes without.
if (/iPhone|iPad|iPod/.test(navigator.userAgent) || (/Mac/.test(navigator.userAgent) && navigator.maxTouchPoints > 1)) {
  const viewport = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
  if (viewport) viewport.content += ', maximum-scale=1';
}

loadAppFont();

if (location.hash.startsWith('#guest=')) {
  applyAppearance();
  void import('./GuestWorkspace').then(({ default: GuestWorkspace }) => {
    createRoot(document.getElementById('root')!).render(<GuestWorkspace />);
  });
} else startOwnerApp();

function startOwnerApp() {
  clearRefreshMarker();
  // A text message shared to the installed app, for a helm phone code card.
  takeSharedText();

  // Before the first render, so a light-theme device never flashes dark.
  applyAppearance();
  watchSystemTheme();
  blockBrowserKeys();
  addWindowClose();
  void warmModels();

  createRoot(document.getElementById('root')!).render(
    <StrictMode><AppErrorBoundary><App /><AppUpdate /></AppErrorBoundary></StrictMode>
  );

  // Registering the worker is what makes this installable to a home screen,
  // and it is the only thing a push notification can arrive on. The rule is a
  // secure context rather than https in particular: `helm open` serves the app
  // on http://127.0.0.1, which a browser still counts as secure, and a laptop
  // is exactly where an OS-level notification earns its keep. A bare LAN
  // address is neither, and correctly keeps getting neither.
  const refreshWorker = () => {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }).catch(() => {});
  };

  if ('serviceWorker' in navigator && window.isSecureContext) {
    // The first install downloads the app shell again. The chat list goes first.
    if (navigator.serviceWorker.controller) window.addEventListener('load', refreshWorker);
    else {
      const timer = setTimeout(refreshWorker, 20_000);
      window.addEventListener('helm:list-ready', () => { clearTimeout(timer); refreshWorker(); }, { once: true });
    }
  }

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') {
      refreshWorker();
    }
  });
}
