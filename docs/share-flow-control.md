# Share tunnel flow control

A spin's bytes share the one WebSocket between a machine and the hub with
chat, heartbeat and RPC traffic. Without flow control a slow visitor let the
hub queue a whole download (65.6 MiB queued for a 50 MiB file).

## Compatibility

`openTcp(env, port, options)` offers `flow: 1` in TUNNEL_OPEN and uses
credit only if TUNNEL_READY echoes it. A daemon or hub that omits the field
gets the old unbounded stream. Keep both directions of this fallback.

`http: 1` in TUNNEL_OPEN asks the daemon to answer HTTP itself
(share-http.js). The hub sends it only to a machine whose `share.list` says
`features: ['http']`, and then sends bytes right behind the open, before
TUNNEL_READY. Any other machine gets a raw tunnel. WebSockets, `helm
forward` and SSH always use raw tunnels.

Each hop decides its own encoding: a socket that asked `binaryTunnel=1` and
heard `binaryTunnel: 1` in the welcome gets tunnel bytes as binary frames
(tunnel-frame.js); any other hop gets base64 JSON. `helm forward`'s bridge
(proxy.js) asks too.

## Rules

- Each direction allows 512 KiB outstanding, in frames of at most 64 KiB.
  An end that says `window` in TUNNEL_OPEN or TUNNEL_READY takes that much
  (a forward and the daemon say 4 MiB, for live video over a 360-700 ms
  trip); the hub passes the OPEN field on. No field: 512 KiB.
  The daemon acknowledges only when its local TCP write completes, and
  pauses the local app socket while waiting for credit. Uploads hold the
  visitor through a bounded PassThrough's write callback.
- Both senders wait while the shared WebSocket's `bufferedAmount`, plus
  what its large lane holds back for this stream (the daemon) or for all
  (the hub's `openTcp`), is at 256 KiB (checking every 5 ms), and yield
  with `setImmediate` after two frames. Control frames keep their normal send path, so the queue can pass
  the gate by one encoded frame (about 88 KiB). This gates bulk data; it is
  not a cap on control messages.
- Binary tunnel bytes that look random (video, SSH, copies) go with
  `compress: false`; deflate only delayed them and every small frame
  behind them. Text bytes and base64 keep the socket's rule.
- Ending a stream waits for its last bytes to be acknowledged before CLOSE.
  Destroy, failed opens, machine loss and hub shutdown free mappings,
  transfer leases, timers and sockets. A visitor that leaves while the port
  is opening destroys the late stream.

## Small frames first

Every frame on a machine-to-hub socket goes through that socket's
FrameLanes (frame-lanes.js), never `sock.send` directly. On the slow VM
link a 2 MB chat list held "create chat", "send message" and WebRTC
offers for minutes. Small frames now go out at once; a large frame leaves
in pieces, the next one only while the socket buffer is nearly empty. Frames
with one lane key (a tunnel, events, requests, signals) keep their order.
Tunnel streams wait in their own line and take turns with the other large
frames piece by piece, so video never waits behind a chat list; streams
take turns frame by frame. Only one frame of each line is part sent at a
time: receivers keep at most eight part frames.

- Pieces go only to a peer that asked (`lanes=1` on the URL and `lanes: 1`
  in the hub's welcome, or the app's `chunks=1`). Older peers get whole
  frames, still small first. Keep both sides of this fallback.
- The large lane only holds frames back; it has no cap and drops nothing.
  The joiner refuses only what `ws` refuses: one frame over 100 MiB.
- When Caddy serves HTTPS, the hub writes to Caddy over loopback. FrameLanes
  sees that WebSocket's buffer. Caddy's public TCP socket has a separate
  queue. Use `ss -tin` on the public socket to see unsent bytes and retries.
  TCP delivers the earlier bytes before the viewer can read later ones.
- A tunnel frame carries a piece of a byte stream. The piece can end inside
  a video frame. The screen viewer checks sequence numbers, and H.264 can
  use earlier frames to decode later ones. The viewer can replace a picture
  once it has decoded it.

## A phone on one bar

- The app sends a photo or recording in pieces when the hub's welcome says
  `pieces: 1`, with a ping behind each piece. The answers keep the socket
  alive, move the request's time limit and give the percentage. Never send
  such a request whole: it hides the ping, and the app drops a good link.
- Do not start a second copy of a slow reply over HTTP while the hub's
  socket still brings frames. It is the same link, so both come later.
- A page read before the owner asks stays small until a large reply proves
  that the link is fast (`quickLink`). Unknown is not fast.
- A device with no chat list asks for `first` rows, then for the rest as
  changes. A list with `more` is not whole: do not save it as the machine's
  list and do not take a missing chat as deleted.
- A chat names its photos by number (`ref`); the app loads one with
  `session.photo` when it comes near the screen, and keeps it. Events carry
  the bytes only while an older app has the same chat open.
- A photo goes up when it is added (`session.photo-put`), one at a time. Its
  message names it by number. The machine fills in the bytes before the
  delivery sees the request, so a repeat with the bytes is the same message.
- The saved app and its files change together (`sw.js`, `prepare`). The app
  asks the worker for a new version and reloads only when all of it is here.
- A new app file comes as its differences from the older one (`?from=`,
  `asset-patch.js`). That needs the older files on the hub: each release
  keeps the app files of the last week (`release.js`).
- A chat list row never carries a helper's result or finished card text. On
  a machine with many helpers that was most of the list.

## Benchmark

Loopback, Laptop, 2026-10-13, 50 MiB to a slow visitor: median 3.37 s before
and 3.08 s after; peak queue 65.6 MiB before and 350 KiB after. Not a claim
about internet speed.

```sh
helm run --heavy -- node test/share-flow-bench.mjs
HELM_FLOW_REPO=/absolute/path/to/untouched/source \
  helm run --heavy -- node test/share-flow-bench.mjs
```

The other source needs its dependencies installed; `HELM_FLOW_RUNS` sets
the repeat count. All Helm paths are temporary; no real daemon, network or
chat is touched.

For a phone on a slow link, build the web app and run
`node scripts/bench-app.mjs --wire` (`--down 12 --up 6 --rtt 600`). It lists
the time and the bytes of each step, and what the bytes were.
