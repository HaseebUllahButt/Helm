# Screen speed test

Measures the remote screen from end to end: how old the picture is when the
viewer shows it, how fast a click, key or pointer move shows, the frame rate,
the bytes, the engine CPU, and how sharp the picture is when it stops moving.
It never touches a real desktop, the real Helm screen or `~/.helm/screen`.

## Run it

```sh
node test/screen-bench/bench.mjs                       # this machine, 60 s
node test/screen-bench/bench.mjs --host Laptop         # engine on Laptop, viewer here, direct route
node test/screen-bench/bench.mjs --host Laptop --route hub
```

Options:

- `--src <dir>`: engine source folder (with `Makefile` and `src/`). Default: `native/screen` of this checkout. Builds are kept by content hash.
- `--engine <binary>`: a built engine instead of `--src`. For `--host Laptop` it must run there.
- `--viewer <dir>`: viewer folder (`index.html`, `viewer.js`, optional `helm.js` and more files). Default: `native/screen/viewer`.
- `--size WxH` (default 1920x1080), `--seconds N` (default 60), `--fps N` (engine `--fps`, default 60).
- `--scene scroll|switch|invert`: scroll text, switch full-screen windows, or invert the scrolling picture on each click or key. The default is scroll.
- `--pointer`: with `--scene switch`, measure pointer-to-picture delay during single switches, rapid switches and the pause after them.
- `--period ms`: length of one moving phase and one still phase (default 8000).
- `--host local|<machine>`, `--route direct|hub`. `hub` carries the picture over the hubs only, in the bench process.
- `--renderer pixman|gles2`: the headless sway renderer. The default is pixman. Use gles2 to test XBGR copies from the GPU renderer.
- `--link <Mbit/s>,<round trip ms>[,<loss %>]`: put a slow network between the viewer and the engine (`slow-link.mjs`).
  All connections share the line. A lost packet holds its connection for one more round trip. `8,100,2` is close to weak home Wi-Fi.
- `--input-timeout ms`, `--bucket s` (time series step), `--warmup s`.
- `--json`: print the full result as one JSON line. `--out <file>`: write it there. `--save <name>`: also write `baseline/<name>.json`.
- `--check-reset`: request two new key frames on one private video socket before the timed run. Requires `videoReset: 1`.
- `--passive`: do not read barcodes (checks that the probe does not slow the viewer).
- `--dump`: keep the first source and viewer pictures as PGM files in the run folder.
- Arguments after `--` go to the engine, after Helm's own engine arguments.

Example for a worker build:

```sh
node test/screen-bench/bench.mjs --src ~/Pictures/Helm-x/native/screen --viewer ~/Pictures/Helm-x/native/screen/viewer --seconds 120
```

## What it does

1. `host.mjs` starts a private headless sway (own `XDG_RUNTIME_DIR` under
   `~/.helm/tmp/screen-climb/bench/runs/<run>/host/run`) with `source.c`, a
   small Wayland client that draws the test picture. It starts the engine with
   the same arguments as `packages/connect/src/screen.js`. The engine runs in
   its own user and mount namespace with `/dev/null` over `/dev/uinput`, so
   its kernel keyboard cannot type on the real desktop. The bench stops if the
   engine log says it still opened one.
2. For a remote host, the bench copies the code there with `helm copy`,
   starts `host.mjs` with `helm exec`, and opens two `helm forward`s (engine
   and control port). It removes the forwards and the remote run folder at the end.
3. A headless Chromium (the system one, or `HELM_TEST_CHROMIUM`) opens the
   viewer. `probe.js` wraps `VideoDecoder` and reads each decoded frame's
   barcode. It records canvas draws and matches video frame callbacks to
   decoded frames by timestamp.

The test picture has phases. Moving: the left "terminal" scrolls, a disc
moves, and the barcode shows the source time. Still: nothing changes.

Use `--scene switch --fps 30 --host Laptop` to test window switches at Helm's frame rate.
Two full-screen windows show different text and colors. They alternate every two seconds, then eight times per second for two seconds.
The last window stays on screen for four seconds.

Use `--scene invert --painted-pointer --fps 30 --host Laptop` to test pointer delay while switching windows during a scroll.
Clicks and keys reverse the colors of the whole picture. Two pointer moves follow each click or key.
The test sends a key only when the engine confirms a private virtual keyboard.

## What it reports

- `switches`: counts windows the viewer draws before the next switch and reports their rate. Frame rate includes sharpness updates.
  First-picture delay includes late frames. Sharpness requires a peak signal-to-noise ratio of 40 dB in each of three text patches.
  Each phase reports how many windows meet that threshold before the next switch.
- `pointerSamples`: with `--scene invert` or `--scene switch --pointer`, split pointer delay at source receipt, source commit and viewer decode. Cross-machine times use the measured clock offset.
  Add `--painted-pointer` to measure when Chromium first shows the new position in the whole page.
  Each sample reports `composedMs` in milliseconds, or `null` if the screen recording missed it.
  Use the option on both builds because recording the page adds work.
- `frameDelayMs`: source draw time to decoded and to drawn in the viewer.
  Remote hosts use a clock offset from the fastest of 15 round trips over the
  control forward (error about half that round trip).
- `inputToPictureMs`: input event in the viewer to the first drawn frame that
  shows it. `busy` while the picture moves, `idle` while it is still. Same
  clock on both ends, so no offset error.
- `fps.distinctSourceFramesShown`: different source frames shown per second while moving.
- `probe.video`: time from video handoff and from compositor submission
  to the browser's expected display time. It also counts missed video
  callbacks, callbacks with no matching input frame, and handoffs that
  the probe never saw in a callback.
- `kbps`: WebSocket bytes while moving and while still.
- `cpuPercentOneCore`: engine and sway CPU on the host.
- `quality.bySinceStillMs`: SSIM and PSNR of the last decoded frame against a
  `grim` capture of the source, 300, 1000 and 3000 ms after the picture stops.
  Per region: `terminal` (scrolled text), `text` (text that never changes),
  `gradient`. `drift` compares the first and last third of a long run.
- `series`: the same numbers per time step, to see drift in a long run.
- `loadAverage`: other work on the machines changes all numbers. Compare A and
  B in the same hour, interleaved, with repeats.

## Limits

- The viewer is headless Chromium with software decode. A real window adds
  the browser compositor (up to one display frame) and may use hardware decode.
- "Drawn" is the end of the canvas draw call or the video's expected
  display time. A headless browser cannot measure physical display time.
- A viewer that does not use WebCodecs `VideoDecoder` (for example WebRTC
  into a video element) needs a new probe.
- Remote frame delay depends on the clock offset; input delay does not.
- Cached builds stay in `~/.helm/tmp/screen-climb/bench/{engines,cache}`; delete the folder to clear them.
