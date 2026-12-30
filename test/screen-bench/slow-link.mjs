// A slow network between the viewer and the engine, for the speed test.
import { connect, createServer } from 'node:net';

/** Reads "2,100" or "2,100,1": Mbit/s to the viewer, round trip in ms, lost packets in %. */
export function parseLink(text) {
  const [mbit, rtt = 0, loss = 0] = String(text).split(',').map(Number);
  if (!(mbit > 0) || !(rtt >= 0) || !(loss >= 0 && loss < 100)) throw new Error('Use --link <Mbit/s>,<round trip ms>[,<loss %>].');
  return { mbit, rtt, loss };
}

/**
 * Every connection shares one line. Bytes wait their turn at the line speed,
 * then travel half a round trip. A lost packet holds that connection for one
 * more round trip, as TCP does. The line queues at most 250 ms of bytes; then
 * the engine's socket fills up.
 */
export async function startSlowLink({ port, mbit, rtt, loss }) {
  const perMs = mbit * 1000 / 8;
  const limit = Math.max(16384, perMs * 250);
  const sockets = new Set();
  const line = () => ({ free: 0, queued: 0 });
  const down = line(), up = line();
  let sent = 0;
  // A fixed seed gives each build the same losses per packet sent.
  let seed = 1;
  const random = () => { seed = (seed * 48271) % 2147483647; return seed / 2147483647; };
  const carry = (from, to, road, speed) => {
    let last = 0, timer = null;
    // One timer and one list keep the bytes in order. Two timers can swap.
    const waiting = [];
    const deliver = () => {
      timer = null;
      while (waiting.length && waiting[0].due <= performance.now()) {
        const { part } = waiting.shift();
        if (!to.destroyed) to.write(part);
      }
      if (waiting.length) timer = setTimeout(deliver, Math.max(1, waiting[0].due - performance.now()));
      else if (from.destroyed) to.end();
    };
    from.on('data', (data) => {
      for (let at = 0; at < data.length; at += 1448) {
        const part = data.subarray(at, at + 1448);
        const now = performance.now();
        road.free = Math.max(road.free, now) + part.length / speed;
        road.queued += part.length;
        if (road === down) sent += part.length;
        let due = road.free + rtt / 2;
        if (random() * 100 < loss) due += rtt;
        last = Math.max(last, due);
        setTimeout(() => { road.queued -= part.length; }, road.free - now);
        waiting.push({ due: last, part });
        timer ??= setTimeout(deliver, last - now);
      }
      if (road.queued > limit) {
        from.pause();
        setTimeout(() => from.resume(), (road.queued - limit) / speed + 1);
      }
    });
    from.on('close', () => { if (!waiting.length) to.end(); });
    from.on('error', () => {});
  };
  const server = createServer((viewer) => {
    const engine = connect(port, '127.0.0.1');
    for (const s of [viewer, engine]) { s.setNoDelay(true); sockets.add(s); s.on('close', () => sockets.delete(s)); }
    carry(engine, viewer, down, perMs);
    carry(viewer, engine, up, perMs);
  });
  await new Promise((done, fail) => { server.on('error', fail); server.listen(0, '127.0.0.1', done); });
  return {
    port: server.address().port,
    bytes: () => sent,
    close: () => { for (const s of sockets) s.destroy(); server.close(); },
  };
}
