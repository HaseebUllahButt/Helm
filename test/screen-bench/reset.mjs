// Check recovery on the private video socket before the timing samples start.
import assert from 'node:assert/strict';
import { on, once } from 'node:events';
import WebSocket from 'ws';

function request(type, generation, sequence = 0) {
  const bytes = Buffer.alloc(20);
  bytes.write('NSL1');
  bytes[4] = 1;
  bytes[5] = type;
  bytes.writeUInt32BE(generation, 8);
  bytes.writeUInt32BE(sequence, 12);
  return bytes;
}

export async function checkReset({ url, token, caps }) {
  assert.equal(caps.videoReset, 1);
  const ticket = await fetch(url + '/tickets', {
    method: 'POST', headers: { Authorization: 'Bearer ' + token },
  });
  assert.equal(ticket.status, 200);
  const socket = new WebSocket(url.replace(/^http/, 'ws') + '/stream?view=1',
    ['nsl1', 'ticket.' + (await ticket.json()).ticket], { origin: url });
  const signal = AbortSignal.timeout(15000);
  const messages = on(socket, 'message', { signal });
  async function firstPictureAfter(previous) {
    for (;;) {
      const { value: [bytes] } = await messages.next();
      if (bytes[5] !== 1 || bytes.readUInt32BE(8) === previous) continue;
      assert.equal(bytes.readUInt16BE(6), 1);
      assert.equal(bytes.readUInt32BE(12), 1);
      const types = new Set();
      for (let i = 32; i + 3 < bytes.length; i++) {
        if (!bytes[i] && !bytes[i + 1] && bytes[i + 2] === 1) types.add(bytes[i + 3] & 31);
      }
      for (const type of [7, 8, 5]) assert(types.has(type), 'Missing H.264 headers or IDR picture');
      return bytes.readUInt32BE(8);
    }
  }
  try {
    await once(socket, 'open', { signal });
    const first = await firstPictureAfter(0);
    socket.send(request(7, first));
    socket.send(request(7, first));
    socket.send(request(2, first, 1));
    const second = await firstPictureAfter(first);
    assert.equal(second, first + 1);
    socket.send(request(2, second, 1));
    socket.send(request(7, first));
    socket.send(request(7, second));
    assert.equal(await firstPictureAfter(second), second + 1);
  } finally {
    await messages.return();
    if (socket.readyState !== WebSocket.CLOSED) {
      const closed = once(socket, 'close', { signal });
      socket.terminate();
      await closed;
    }
  }
}
