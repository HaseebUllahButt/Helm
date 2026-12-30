import { draftsAtRisk } from './draftStore';
import { imagesAtRisk } from './session/useDraftImages';
export function reloadApp() {
  const target = new URL(location.href);
  target.searchParams.set('helm-refresh', '1');
  location.replace(target.href);
}

export function clearRefreshMarker() {
  const target = new URL(location.href);
  if (!target.searchParams.has('helm-refresh')) return;
  target.searchParams.delete('helm-refresh');
  history.replaceState(history.state, '', target.href);
}

const RELOADED = 'helm.reloaded-alone';
/** After a broken screen: one reload by itself, not in a loop and never over unsaved words. */
export function reloadOnce(): boolean {
  if (draftsAtRisk() || imagesAtRisk() || document.querySelector('[data-unsaved]')) return false;
  try {
    if (Date.now() - Number(sessionStorage.getItem(RELOADED) ?? 0) < 10 * 60_000) return false;
    sessionStorage.setItem(RELOADED, String(Date.now()));
  } catch { return false; }
  reloadApp();
  return true;
}
