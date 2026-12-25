import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'helm-notification-route-'));
process.env.HELM_DIR = dir;
process.env.HELM_DB = join(dir, 'hub.sqlite');
process.env.HELM_NO_SERVICE = '1';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a remote machine hands notifications to the hub that owns the phone subscription', async (t) => {
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const received = [];
  const paths = [];
  const pushService = createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      received.push(Buffer.concat(chunks));
      paths.push(req.url);
      res.writeHead(201).end();
    });
  });
  await new Promise((resolve) => pushService.listen(0, '127.0.0.1', resolve));
  t.after(() => pushService.close());

  const { createNetwork, issueDevice, loadNetwork, machineToken, revoke } = await import('@helm/protocol/network');
  const { T } = await import('@helm/protocol');
  const { q } = await import('../apps/relay/src/db.js');
  const { startRelay } = await import('@helm/relay');
  const { default: WebSocket } = await import('ws');

  const phone = issueDevice(createNetwork({ name: 'home', port: 8787 }), 'phone');
  const pushPort = pushService.address().port;
  q.pushSet.run(
    `http://127.0.0.1:${pushPort}/phone`, phone.id,
    'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    'BTBZMqHH6r4Tts7J_aSIgg', 'phone', Date.now(),
  );

  const hub = await startRelay({ port: 0, host: '127.0.0.1', dbFile: process.env.HELM_DB, openLogin: false });
  t.after(() => { for (const socket of hub.online.values()) socket.terminate(); hub.stop(); });
  const port = hub.server.address().port;
  const net = loadNetwork();

  const machine = new WebSocket(`ws://127.0.0.1:${port}/helm/ws?name=laptop&role=self`, {
    headers: { authorization: `Bearer ${machineToken(net)}` },
  });
  t.after(() => machine.close());
  await new Promise((resolve, reject) => {
    machine.once('open', resolve);
    machine.once('error', reject);
  });

  const payload = {
    title: 'helm · codex needs you',
    body: 'Allow this command?',
    tag: 'helm-session-1-request-1',
    envId: 'machine-1',
    sessionId: 'session-1',
  };
  machine.send(JSON.stringify({ t: T.NOTIFY, payload }));

  for (let i = 0; i < 50 && received.length === 0; i += 1) await sleep(20);
  assert.equal(received.length, 1, 'the hub with the subscription sent the push');
  assert.ok(received[0].length > 16, 'the push payload was encrypted');

  machine.send(JSON.stringify({ t: T.NOTIFY, payload }));
  await sleep(100);
  assert.equal(received.length, 1, 'the same permission request was not sent twice');

  // The phone is removed on another machine, so only the roster changes here.
  // A second phone shows when the send is done.
  const kept = issueDevice(loadNetwork(), 'kept phone');
  const [{ p256dh, auth }] = q.pushAll.all();
  q.pushSet.run(`http://127.0.0.1:${pushPort}/kept`, kept.id, p256dh, auth, 'kept phone', Date.now());
  revoke(loadNetwork(), phone.id);
  machine.send(JSON.stringify({ t: T.NOTIFY, payload: { ...payload, tag: 'helm-session-1-request-2' } }));
  for (let i = 0; i < 50 && !paths.includes('/kept'); i += 1) await sleep(20);
  assert.deepEqual(paths, ['/phone', '/kept'], 'only the phone that is still paired was told');
  assert.deepEqual(q.pushAll.all().map((row) => row.device_id), [kept.id], 'the removed subscription is gone');
});
