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

When updating screen-relay, merge the upstream changes with Helm's engine and viewer changes.
Check that `window.relayViewer.setViewOnly` still exists. Compare speed with `test/screen-bench/` before and after.

The authenticated `/capabilities` reply advertises `videoReset: 1`.
After video loss, send NSL1 type 7 on the open video socket. Set flags and sequence to zero.
Use the active generation and an empty payload. The next generation starts with key frame 1 on that socket.
The engine ignores duplicate requests for an older generation. Held keys and buttons keep their state.

If the reply also advertises `videoRate: 1`, the video socket accepts NSL1 type 8.
Use the same header fields and a four-byte unsigned big-endian bitrate in bits per second.
The engine clamps it to its configured minimum and maximum. A new generation keeps the limit.
A new socket starts with the configured maximum. The encoder can send larger individual frames.
