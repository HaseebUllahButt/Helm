import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Sandbox before any helm module reads its environment.
const dir = mkdtempSync(join(tmpdir(), 'helm-kick-'));
process.env.HELM_DIR = dir;
process.env.HELM_DB = join(dir, 'hub.sqlite');
process.env.HELM_NO_SERVICE = '1';

const PORT = 18971;
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('removing a device closes its live WebSocket, not just its next request', async (t) => {
  const { createNetwork } = await import('@helm/protocol/network');
  const { startRelay } = await import('@helm/relay');
  const { default: WebSocket } = await import('ws');

  createNetwork({ name: 'test', port: PORT });
  const hub = await startRelay({ port: PORT, host: '127.0.0.1', dbFile: process.env.HELM_DB });
  t.after(() => hub.stop());

  const login = await fetch(`http://127.0.0.1:${PORT}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password: hub.password, label: 'phone' }),
  }).then((r) => r.json());
  assert.ok(login.token, 'login should issue a token');

  // The browser path: the token rides in the subprotocol list, never the URL,
  // and the hub must answer with the plain "helm" protocol.
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`, ['helm', login.token]);
  await new Promise((resolve, reject) => {
    ws.once('open', resolve);
    ws.once('error', reject);
  });
  assert.equal(ws.protocol, 'helm');

  const closed = new Promise((resolve) => ws.once('close', (code) => resolve(code)));
  const res = await fetch(`http://127.0.0.1:${PORT}/api/devices/${login.deviceId}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${login.token}` },
  });
  assert.equal(res.status, 200);

  assert.equal(await closed, 4004, 'the live socket should be closed by the removal');
});

test('a phone removed on another machine gives its phone control name back', async (t) => {
  const N = await import('@helm/protocol/network');
  const { startRelay } = await import('@helm/relay');
  const hub = await startRelay({ port: PORT, host: '127.0.0.1', dbFile: process.env.HELM_DB });
  t.after(() => hub.stop());
  const post = (action, authorization, body = {}) => fetch(`http://127.0.0.1:${PORT}/api/phone-control/${action}`, {
    method: 'POST', headers: { authorization, 'content-type': 'application/json' }, body: JSON.stringify(body),
  }).then(async (r) => ({ status: r.status, ...await r.json() }));
  const setUp = async ({ token }) => {
    const { code } = await post('connect', `Bearer ${token}`, { name: 'Pixel' });
    return (await post('pair', `Invite ${code}`)).status;
  };
  const old = N.issueDevice(N.loadNetwork(), 'old phone');
  assert.equal(await setUp(old), 200);
  const elsewhere = N.roster(N.loadNetwork());
  delete elsewhere.devices[old.id];
  elsewhere.revoked = { ...elsewhere.revoked, [old.id]: Date.now() };
  N.mergeRoster(N.loadNetwork(), elsewhere);
  assert.equal(await setUp(N.issueDevice(N.loadNetwork(), 'the same phone')), 200);
});
