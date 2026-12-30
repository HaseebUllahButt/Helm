/**
 * How this device looks: theme, diff colours, chat width, list density, and
 * if a chat shows the agent's steps.
 *
 * Per device rather than per network, because the reasons are per device - a
 * phone read outdoors wants light, the laptop at night does not - so it lives
 * in localStorage and is applied to <html> as attributes the stylesheet keys
 * on. `system` follows the OS and keeps following it.
 */

import { useSyncExternalStore } from 'react';

export type Theme = 'system' | 'dark' | 'light' | 'tokyo';
export interface Appearance {
  theme: Theme;
  /** `blue` swaps the green/red of a diff for blue/orange, for red-green colour blindness. */
  diff: 'green' | 'blue';
  width: 'comfortable' | 'wide';
  density: 'comfortable' | 'compact';
  /** `hidden`: a chat is its words. Commands and thinking are one tap away. */
  steps: 'hidden' | 'shown';
}

const KEY = 'helm.appearance', CHANGED = 'helm:appearance';
export const DEFAULTS: Appearance = { theme: 'system', diff: 'green', width: 'comfortable', density: 'comfortable', steps: 'hidden' };

export function loadAppearance(): Appearance {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) || '{}');
    // Navy was dropped on 2026-11-24; Tokyo Night is the nearest dark blue.
    const theme = v.theme === 'navy' ? 'tokyo' : v.theme;
    return {
      theme: ['system', 'dark', 'light', 'tokyo'].includes(theme) ? theme : DEFAULTS.theme,
      diff: v.diff === 'blue' ? 'blue' : 'green',
      width: v.width === 'wide' ? 'wide' : 'comfortable',
      density: v.density === 'compact' ? 'compact' : 'comfortable',
      steps: v.steps === 'shown' ? 'shown' : 'hidden',
    };
  } catch { return DEFAULTS; }
}

const dark = matchMedia('(prefers-color-scheme: dark)');
/** What `system` means right now. */
const resolved = (t: Theme) => (t === 'system' ? (dark.matches ? 'dark' : 'light') : t);

export function applyAppearance(a: Appearance = loadAppearance()) {
  const root = document.documentElement;
  const theme = resolved(a.theme);
  root.dataset.theme = theme;
  root.dataset.diff = a.diff;
  root.dataset.width = a.width;
  root.dataset.density = a.density;
  root.dataset.steps = a.steps;
  // The browser bar and the installed app's status area take the page's colour.
  document.querySelector('meta[name="theme-color"]')
    ?.setAttribute('content', theme === 'light' ? '#f3f4f7' : theme === 'tokyo' ? '#16161e' : '#0a0a0a');
}

export function saveAppearance(a: Appearance) {
  try { localStorage.setItem(KEY, JSON.stringify(a)); } catch { /* storage denied: it applies for this visit */ }
  applyAppearance(a);
  dispatchEvent(new Event(CHANGED));
}

/** If chats show the agent's steps. An open chat follows the switch at once. */
export const useStepsShown = () => useSyncExternalStore(followSteps, () => document.documentElement.dataset.steps === 'shown');
const followSteps = (tell: () => void) => { addEventListener(CHANGED, tell); return () => removeEventListener(CHANGED, tell); };

/** Follow the OS while the choice is `system`. Called once at start. */
export function watchSystemTheme() {
  dark.addEventListener('change', () => { if (loadAppearance().theme === 'system') applyAppearance(); });
}
