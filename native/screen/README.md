# Remote screens

The engine and viewer come from screen-relay 0.1.2 by Vercel Labs
(https://github.com/vercel-labs/screen-relay), Apache-2.0: see LICENSE.
`Makefile` and `packages.tsv` are as that release ships them. Helm changed the
engine and viewer for speed and a sharp picture: the Wayland kernel keyboard
in `input.cpp` (niri runs its own shortcuts), faster colour convert, fewer
queued frames, a sharp refresh of still text (`core/`), and a viewer that
shows the newest frame at each refresh (`viewer.js`). `git log -- native/screen`
lists each change with its numbers. `viewer/helm.js` and two edits in
`viewer/index.html` (title, hint style) are Helm's own. The engine serves only
`index.html` and `viewer.js`, so Helm writes `viewer.js` + `helm.js` as one
file into `~/.helm/screen/viewer` when it starts a screen. Speed test:
`test/screen-bench/`.

Each machine builds the engine once into `~/.helm/screen`
(packages/connect/src/screen.js). The build links the system's x264
(GPL-2.0-or-later) and libwebsockets.

To take a new release: merge its changes into these files by hand, keep
Helm's changes above, check that `window.relayViewer.setViewOnly` still
exists, and compare speed with `test/screen-bench/` before and after.
