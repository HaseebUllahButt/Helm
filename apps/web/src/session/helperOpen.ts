import type { ButtonHTMLAttributes } from 'react';

/** One click beside the parent, or a modified click in the main view. */
export function helperOpen(open: (main: boolean) => void): ButtonHTMLAttributes<HTMLButtonElement> {
  return {
    title: 'Open helper · Ctrl/⌘ click to open in main view',
    onClick: e => { e.preventDefault(); open(e.ctrlKey || e.metaKey); },
    onMouseDown: e => { if (e.button === 1) e.preventDefault(); },
    onAuxClick: e => { if (e.button === 1) { e.preventDefault(); open(true); } },
    onKeyDown: e => {
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
        e.preventDefault();
        if (!e.repeat) open(true);
      }
    },
  };
}
