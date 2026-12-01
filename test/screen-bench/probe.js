// Runs in the viewer page before its own code (Playwright addInitScript).
// It reads the barcode of each decoded frame and records when the viewer
// draws it on a canvas or when a video element expects to display it.
(() => {
  const CELL = 24;
  const B = window.__bench = {
    srcW: 0, records: [], wsBytes: 0, chunkBytes: 0, chunks: 0, decoded: 0, drawn: 0,
    invalid: 0, probeMs: [], last: null, flip: null, pos: null, waits: [], errors: [],
    video: { submitted: 0, callbacks: 0, skippedCallbacks: 0, unmatched: 0, unobserved: 0 },
  };
  const tags = new WeakMap();
  const videoFrames = new Map();
  const wall = () => performance.timeOrigin + performance.now();
  let scratch = null;

  function finish(rec) {
    rec.ready = true;
    if (rec.ok) { B.flip = rec.flip; B.pos = rec.pos; }
    check(rec);
  }
  function check(rec) {
    if (!rec.ready || !rec.ok) return;
    for (const w of [...B.waits]) {
      const at = w.on === 'decode' ? rec.dec : rec.draw;
      if (at == null || at < w.since) continue;
      if (w.match(rec)) { B.waits.splice(B.waits.indexOf(w), 1); w.done({ at, rec: { t: rec.t, flip: rec.flip, pos: rec.pos, decodedAt: rec.dec } }); }
    }
  }
  function decodeBits(lum, stride, scale, row) {
    let v = 0, inv = 0;
    const y = Math.floor((row + 0.5) * CELL * scale);
    const y2 = Math.floor((row + 1.5) * CELL * scale);
    for (let bit = 0; bit < 32; bit++) {
      const x = Math.floor((bit + 0.5) * CELL * scale);
      const a = lum(x, y), b = lum(x, y2);
      if ((a > 128) === (b > 128) || Math.abs(a - b) < 60) return null;
      v = (v * 2 + (a > 128 ? 1 : 0)) >>> 0;
    }
    return v;
  }
  function parse(lum, stride, scale) {
    const t = decodeBits(lum, stride, scale, 0);
    const p = decodeBits(lum, stride, scale, 2);
    const fl = lum(Math.floor(35 * CELL * scale), Math.floor(2 * CELL * scale));
    if (t == null || p == null) return { ok: false };
    return { ok: true, t, pos: [p >>> 16, p & 0xffff], flip: fl > 128 ? 1 : 0 };
  }
  function scoreWindow(luma, rec, scale) {
    if (!B.references || !rec.ok) return;
    let offset = rec.flip * 3 * 192 * 64;
    let worst = 0;
    for (let patch = 0; patch < 3; patch++) {
      const left = Math.floor(patch * (B.srcW - 192) / 3) + 12;
      let error = 0;
      for (let y = 112; y < 176; y++) for (let x = left; x < left + 192; x++) {
        error += (luma(Math.floor(x * scale), Math.floor(y * scale)) - B.references[offset++]) ** 2;
      }
      worst = Math.max(worst, error / (192 * 64));
    }
    rec.textDb = 10 * Math.log10(255 ** 2 / Math.max(1e-8, worst));
  }

  async function readFrame(frame, rec) {
    B.format = frame.format;
    const W = frame.visibleRect?.width ?? frame.displayWidth;
    const scale = B.srcW ? W / B.srcW : 1;
    const rw = B.references ? W : Math.min(W, Math.ceil(38 * CELL * scale / 2) * 2), rh = Math.min(frame.visibleRect?.height ?? frame.displayHeight, Math.ceil((B.references ? 176 : 4 * CELL) * scale / 2) * 2);
    let res = { ok: false };
    try {
      if (frame.format === 'I420' || frame.format === 'NV12' || frame.format === 'I420A') {
        const started = performance.now();
        const copy = frame.clone();
        const rect = { x: frame.visibleRect?.x ?? 0, y: frame.visibleRect?.y ?? 0, width: rw, height: rh };
        const size = copy.allocationSize({ rect });
        const buf = new Uint8Array(size);
        const pending = copy.copyTo(buf, { rect });
        if (B.probeMs.length < 4000) B.probeMs.push(performance.now() - started);
        const layout = await pending;
        copy.close();
        const st = layout[0].stride, off = layout[0].offset;
        const luma = (x, y) => buf[off + y * st + x];
        res = parse(luma, st, scale);
        scoreWindow(luma, res, scale);
      } else {
        scratch ??= new OffscreenCanvas(rw, rh);
        if (scratch.width !== rw || scratch.height !== rh) { scratch.width = rw; scratch.height = rh; }
        const started = performance.now();
        const ctx = scratch.getContext('2d', { willReadFrequently: true });
        ctx.__bench = true;
        od.call(ctx, frame, 0, 0, rw, rh, 0, 0, rw, rh);
        const px = ctx.getImageData(0, 0, rw, rh).data;
        if (B.probeMs.length < 4000) B.probeMs.push(performance.now() - started);
        const luma = (x, y) => {
          const i = (y * rw + x) * 4;
          return 16 + ((2991 * px[i] + 10064 * px[i + 1] + 1016 * px[i + 2] + 8192) >> 14);
        };
        res = parse(luma, rw, scale);
        scoreWindow(luma, res, scale);
      }
    } catch (e) { B.errors.push(String(e.message)); }
    Object.assign(rec, res);
    if (!res.ok) B.invalid++;
    finish(rec);
  }

  const Orig = window.VideoDecoder;
  if (Orig) {
    window.VideoDecoder = class extends Orig {
      constructor(init) {
        const out = init.output;
        super({ ...init, output: (frame) => {
          try {
            const rec = { dec: wall(), decWall: Date.now(), draw: null, ready: false };
            B.decoded++;
            B.records.push(rec);
            tags.set(frame, rec);
            B.last?.close();
            B.last = frame.clone();
            if (B.read !== false) readFrame(frame, rec); else { rec.ready = true; rec.ok = false; }
          } catch (e) { B.errors.push(String(e.message)); }
          return out(frame);
        } });
      }
      decode(chunk) { B.chunkBytes += chunk.byteLength; B.chunks++; return super.decode(chunk); }
    };
  }
  const OrigFrame = window.VideoFrame;
  if (OrigFrame) {
    const clone = OrigFrame.prototype.clone;
    OrigFrame.prototype.clone = function () { const c = clone.call(this); const r = tags.get(this); if (r) tags.set(c, r); return c; };
  }
  const markDraw = (rec, at = wall()) => {
    if (!rec || rec.draw != null) return;
    rec.draw = at; rec.drawWall = Math.round(at);
    B.drawn++;
    check(rec);
  };
  const origDraw2d = CanvasRenderingContext2D.prototype.drawImage;
  CanvasRenderingContext2D.prototype.drawImage = function (img, ...rest) {
    const result = origDraw2d.call(this, img, ...rest);
    markDraw(tags.get(img));
    return result;
  };
  const od = OffscreenCanvasRenderingContext2D.prototype.drawImage;
  OffscreenCanvasRenderingContext2D.prototype.drawImage = function (img, ...rest) {
    const result = od.call(this, img, ...rest);
    if (!this.__bench) markDraw(tags.get(img));
    return result;
  };
  for (const C of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!C) continue;
    for (const m of ['texImage2D', 'texSubImage2D']) {
      const o = C.prototype[m];
      C.prototype[m] = function (...a) {
        const result = o.apply(this, a);
        for (const x of a) if (x && typeof x === 'object') markDraw(tags.get(x));
        return result;
      };
    }
  }
  if (window.GPUQueue) {
    const o = GPUQueue.prototype.copyExternalImageToTexture;
    GPUQueue.prototype.copyExternalImageToTexture = function (src, ...a) {
      const result = o.call(this, src, ...a);
      markDraw(tags.get(src?.source));
      return result;
    };
  }
  if (window.GPUDevice) {
    const o = GPUDevice.prototype.importExternalTexture;
    GPUDevice.prototype.importExternalTexture = function (d, ...a) {
      const result = o.call(this, d, ...a);
      markDraw(tags.get(d?.source));
      return result;
    };
  }
  if (window.WritableStreamDefaultWriter) {
    const o = WritableStreamDefaultWriter.prototype.write;
    WritableStreamDefaultWriter.prototype.write = function (chunk) {
      const rec = tags.get(chunk);
      if (rec) {
        B.video.submitted++;
        rec.timestamp = chunk.timestamp;
        rec.handoff = wall();
        videoFrames.set(rec.timestamp, rec);
      }
      return o.call(this, chunk);
    };
  }
  const seenStream = new WeakMap();
  document.addEventListener('loadstart', ({ target: video }) => {
    if (!(video instanceof HTMLVideoElement) || !video.srcObject || !video.requestVideoFrameCallback) return;
    const stream = video.srcObject;
    if (seenStream.get(video) === stream) return;
    seenStream.set(video, stream);
    let presented;
    video.requestVideoFrameCallback(function onVideoFrame(_, metadata) {
      if (video.srcObject !== stream) return;
      B.video.callbacks++;
      if (presented != null) B.video.skippedCallbacks += Math.max(0, metadata.presentedFrames - presented - 1);
      presented = metadata.presentedFrames;
      // The callback uses seconds. The decoded frame uses microseconds.
      const timestamp = Math.round(metadata.mediaTime * 1e6);
      const rec = videoFrames.get(timestamp);
      if (rec) {
        videoFrames.delete(timestamp);
        rec.present = performance.timeOrigin + metadata.presentationTime;
        markDraw(rec, performance.timeOrigin + metadata.expectedDisplayTime);
      } else B.video.unmatched++;
      video.requestVideoFrameCallback(onVideoFrame);
    });
  }, true);
  const OrigWS = window.WebSocket;
  window.WebSocket = class extends OrigWS {
    constructor(...a) {
      super(...a);
      this.addEventListener('message', (e) => { B.wsBytes += e.data?.byteLength ?? e.data?.size ?? e.data?.length ?? 0; });
    }
  };

  // For the bench: arm() before the input, result() after. The wait starts
  // at the input event itself, so a fast answer is never missed.
  B.arm = (kind, inputType, timeoutMs) => {
    const expectFlip = B.flip == null ? null : 1 - B.flip;
    B.pending = new Promise((resolve) => {
      addEventListener(inputType, (e) => {
        const since = performance.timeOrigin + e.timeStamp;
        let match;
        if (kind === 'flip') match = (r) => expectFlip == null ? r.flip !== B.flipAtArm : r.flip === expectFlip;
        else {
          const el = document.getElementById('screen');
          const rect = el?.getBoundingClientRect();
          const sx = rect && B.srcW ? B.srcW / rect.width : 1;
          const ex = [Math.round((e.clientX - (rect?.left ?? 0)) * sx), Math.round((e.clientY - (rect?.top ?? 0)) * sx)];
          match = (r) => Math.abs(r.pos[0] - ex[0]) <= 2 && Math.abs(r.pos[1] - ex[1]) <= 2;
        }
        const got = { since };
        const key = Math.random();
        const both = () => { if (got.decode && got.draw) { clearTimeout(timer); resolve(got); } };
        const timer = setTimeout(() => { B.waits = B.waits.filter((w) => w.key !== key); resolve({ ...got, timeout: true }); }, timeoutMs);
        B.waits.push({ key, on: 'decode', since, match, done: (r) => { got.decode = r; both(); } });
        B.waits.push({ key, on: 'draw', since, match, done: (r) => { got.draw = r; both(); } });
      }, { capture: true, once: true });
    });
    B.flipAtArm = B.flip;
    return true;
  };
  B.result = () => B.pending;
  B.drain = () => {
    const out = [];
    const keep = [];
    for (const r of B.records) {
      // Wait for the draw for up to 2 s; a frame that is never drawn still counts as decoded.
      if (r.ready && (r.draw != null || wall() - r.dec > 2000)) {
        if (videoFrames.get(r.timestamp) === r) {
          B.video.unobserved++;
          videoFrames.delete(r.timestamp);
        }
        out.push({ dec: r.dec, decWall: r.decWall, draw: r.draw, drawWall: r.drawWall, handoff: r.handoff, present: r.present, ok: !!r.ok, t: r.t, flip: r.flip, pos: r.pos, textDb: r.textDb });
      } else keep.push(r);
    }
    B.records = keep;
    const probe = B.probeMs; B.probeMs = [];
    const errors = B.errors.splice(0);
    return { format: B.format, native: window.nativeStats ? { ...window.nativeStats } : null, out, wsBytes: B.wsBytes, chunkBytes: B.chunkBytes, chunks: B.chunks, decoded: B.decoded, drawn: B.drawn, video: { ...B.video }, invalid: B.invalid, probe, errors, now: wall(), nowWall: Date.now() };
  };
  // Luma of the last decoded frame, from RGB with the BT.709 weights the
  // engine uses, so a viewer or engine that changes color range still compares fairly.
  B.grabLuma = () => {
    const f = B.last;
    if (!f) return null;
    const w = f.displayWidth, h = f.displayHeight;
    const c = new OffscreenCanvas(w, h);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.__bench = true;
    od.call(ctx, f, 0, 0, w, h);
    const px = ctx.getImageData(0, 0, w, h).data;
    const y = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < y.length; i++, j += 4) y[i] = (2991 * px[j] + 10064 * px[j + 1] + 1016 * px[j + 2] + 8192) >> 14;
    let s = '';
    for (let i = 0; i < y.length; i += 0x8000) s += String.fromCharCode.apply(null, y.subarray(i, i + 0x8000));
    return { w, h, b64: btoa(s) };
  };
})();
