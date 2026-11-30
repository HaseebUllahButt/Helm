# Remote screens

The engine and viewer come from screen-relay 0.1.2 by Vercel Labs
(https://github.com/vercel-labs/screen-relay), Apache-2.0: see LICENSE.
Helm changes capture, encoding, flow control, input and the viewer.
Wayland shortcuts use a kernel keyboard (`/dev/uinput`) when the user can access it.
The engine serves only `index.html` and `viewer.js`. Helm joins `viewer.js` and `helm.js` in
`~/.helm/screen/viewer` when it starts a screen.

Each machine builds the engine once into `~/.helm/screen`
(packages/connect/src/screen.js). The build links the system's x264
(GPL-2.0-or-later) and libwebsockets.

When updating screen-relay, merge the upstream changes with Helm's engine and viewer changes.
Check that `window.relayViewer.setViewOnly` still exists.

The authenticated `/capabilities` reply advertises `videoReset: 1`.
After video loss, send NSL1 type 7 on the open video socket. Set flags and sequence to zero.
Use the active generation and an empty payload. The next generation starts with key frame 1 on that socket.
The engine ignores duplicate requests for an older generation. Held keys and buttons keep their state.
