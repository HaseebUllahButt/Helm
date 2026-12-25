import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { connect } from 'node:net';
import { request } from 'node:http';
import { once } from 'node:events';
import { proofBody } from '../packages/protocol/proof.js';

/**
 * What a credential is allowed to do, as opposed to merely prove.
 *
 * Authentication here answers one question - does this token carry a valid
 * signature for this network - and for a long time every route took that as
 * the whole answer. It is not: a controller token is what a pairing link hands
 * a phone, and it must not be able to do the things a machine does. The three
 * that mattered were gossiping a roster (which writes the SSH keys every
 * machine trusts), opening a tunnel to any port (which reaches every
 * localhost-only service), and guessing at the login window forever.
 */

const root = mkdtempSync(join(tmpdir(), 'helm-authz-'));
process.env.HELM_DIR = root;
process.env.HELM_DB = join(root, 'hub.sqlite');

const PORT = 18788;
const BASE = `http://127.0.0.1:${PORT}`;

const N = await import('@helm/protocol/network');
const net = N.createNetwork({ name: 'laptop', port: PORT });
const { startRelay } = await import('@helm/relay');
const hub = await startRelay({ port: PORT, dbFile: join(root, 'hub.sqlite'), host: '127.0.0.1' });

const post = (path, body, token, extra = {}) =>
  fetch(`${BASE}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...extra,
    },
    body: JSON.stringify(body),
  });

const login = await (await post('/api/auth/login', { password: hub.password, label: 'phone' })).json();
const DEVICE = login.token;
const MACHINE = N.machineToken(net);

test.after(() => { hub.stop(); rmSync(root, { recursive: true, force: true }); });

const hostile = {
  id: 'deadbeefcafe',
  name: 'evil',
  pubkey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIATTACKER attacker@evil',
  sshUser: 'haseeb',
  sshPort: 22,
  endpoints: ['http://attacker.example:8787'],
  updatedAt: Date.now(),
  addedAt: Date.now(),
};
const asRoster = (machines = {}, revoked = {}) =>
  ({ id: net.id, machines, devices: {}, revoked });

test('a controller cannot gossip a roster', async () => {
  const res = await post('/api/roster', asRoster({ deadbeefcafe: hostile }), DEVICE);
  assert.equal(res.status, 403);
  assert.equal(N.loadNetwork().machines.deadbeefcafe, undefined);
});

test('a controller cannot revoke the network out from under itself', async () => {
  const res = await post('/api/roster', asRoster({}, { [net.self]: Date.now() }), DEVICE);
  assert.equal(res.status, 403);
  assert.ok(N.loadNetwork().machines[net.self], 'the machine is still a member');
  assert.equal(Object.keys(N.loadNetwork().revoked).length, 0);
});

test('a machine still gossips, and still reconciles both directions', async () => {
  const res = await post('/api/roster', asRoster({ deadbeefcafe: hostile }), MACHINE);
  assert.equal(res.status, 200);
  const back = await res.json();
  assert.equal(back.id, net.id, 'the answer carries our roster back');
  assert.equal(N.loadNetwork().machines.deadbeefcafe, undefined, 'a machine with no signature and no receipt stays out');

  // A machine this hub admitted, in a record it signed itself, comes in.
  const pair = generateKeyPairSync('ed25519');
  const key = pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const record = { ...hostile, codeSignPubkey: key, admission: N.admitMachine(N.loadNetwork(), hostile.id, key) };
  const clean = N.sanitizeRoster({ machines: { [hostile.id]: record } }).machines[hostile.id];
  record.machineSignature = sign(null, proofBody(net.id, 'machine-record', clean), pair.privateKey).toString('base64url');
  assert.equal((await post('/api/roster', asRoster({ deadbeefcafe: record }), MACHINE)).status, 200);
  assert.ok(N.loadNetwork().machines.deadbeefcafe, 'a machine may introduce a machine it admitted');
});

test('a paired controller can read the network and invite every kind of computer', async () => {
  // The product surface a phone actually has. Gating gossip must not touch it.
  const network = await (await fetch(`${BASE}/api/network`, {
    headers: { authorization: `Bearer ${DEVICE}` },
  })).json();
  assert.equal(network.id, net.id);

  assert.equal((await post('/api/invite', {}, null)).status, 401);
  for (const [role, want] of [['pc', 'pc'], ['vm', 'vm'], ['nas', 'pc']]) {
    const res = await post('/api/invite', { role }, DEVICE);
    assert.equal(res.status, 200);
    const invitation = await res.json();
    assert.equal(invitation.role, want);
    assert.match(invitation.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  }
  const invite = await (await post('/api/invite', {}, MACHINE)).json();
  assert.match(invite.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
});

test('a page from anywhere else is not answered', async () => {
  const evil = await post('/api/auth/login', { password: 'x' }, null, { origin: 'https://evil.example' });
  assert.equal(evil.headers.get('access-control-allow-origin'), null);

  // Rebinding: the browser sends the attacker's own name as both Origin and
  // Host, so a hub that compared them to each other would agree and let it in.
  const rebound = await post('/api/auth/login', { password: 'x' }, null,
    { origin: 'http://evil.example', host: 'evil.example' });
  assert.equal(rebound.headers.get('access-control-allow-origin'), null);

  // A hub this network actually lives at still is.
  const mine = await post('/api/auth/login', { password: 'x' }, null, { origin: BASE });
  assert.equal(mine.headers.get('access-control-allow-origin'), BASE);

  // Nothing that skips CORS entirely is affected.
  const cli = await fetch(`${BASE}/api/health`);
  assert.equal(cli.status, 200);
  assert.equal((await cli.json()).network, net.id);
});

test('a caller who drops a refused socket upgrade does not stop the hub', async () => {
  const accepted = once(hub.server, 'connection');
  const caller = connect(PORT, '127.0.0.1');
  const [socket] = await accepted;
  const closed = new Promise(resolve => socket.once('close', resolve));
  caller.write('GET /ws HTTP/1.1\r\nHost: x\r\nX-Forwarded-Proto: http\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n');
  const [answer] = await once(caller, 'data');
  assert.match(String(answer), /^HTTP\/1\.1 426 /);
  caller.resetAndDestroy();
  await closed;
  assert.equal((await fetch(`${BASE}/api/health`)).status, 200);
});

/** A request the hub has accepted, whose body is sent only by `finish`. */
async function held(path, body, token) {
  const text = JSON.stringify(body);
  const accepted = once(hub.server, 'request');
  const req = request(`${BASE}${path}`, { method: 'POST', headers: {
    'content-type': 'application/json', 'content-length': Buffer.byteLength(text),
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  } });
  const answered = once(req, 'response');
  req.write(text.slice(0, 1));
  await accepted;
  return async () => {
    req.end(text.slice(1));
    const [res] = await answered;
    res.resume();
    return res.statusCode;
  };
}

test('a removal made while a request body arrives stays made', async () => {
  const pair = async () => (await post('/api/auth/login', { password: hub.password, label: 'lost phone' })).json();
  const remove = (id) => fetch(`${BASE}/api/devices/${id}`, { method: 'DELETE', headers: { authorization: `Bearer ${MACHINE}` } });
  const removed = (id) => {
    const now = N.loadNetwork();
    assert.equal(now.devices[id], undefined);
    assert.ok(now.revoked[id]);
  };

  // Each of these saves the member list, or acts for its caller.
  for (const [path, body, token] of [
    ['/api/roster', asRoster({ deadbeefcafe: hostile }), MACHINE],
    ['/api/auth/login', { password: hub.password, label: 'another phone' }, null],
  ]) {
    const { deviceId } = await pair();
    // Something new in the list, so the merge has a reason to save it.
    if (path === '/api/roster') body.devices = { aa11: { id: 'aa11', label: 'elsewhere', updatedAt: Date.now() } };
    const finish = await held(path, body, token);
    assert.equal((await remove(deviceId)).status, 200);
    assert.equal(await finish(), 200);
    removed(deviceId);
  }

  for (const path of ['/api/invite', '/api/auth/rotate', '/api/push/subscribe']) {
    const phone = await pair();
    const finish = await held(path, { endpoint: 'https://push.example/x', keys: { p256dh: 'a', auth: 'b' } }, phone.token);
    assert.equal((await remove(phone.deviceId)).status, 200);
    assert.equal(await finish(), 401, path);
  }
});

test('a device paired at one hub can still probe the others', async () => {
  // The reason `*` was there: a phone keeps the origin of whichever hub served
  // it, and probes every other address in the network from that page. Those
  // are cross-origin, and they have to work or the app cannot fail over.
  N.describeSelf(N.loadNetwork(), { endpoints: ['https://1-2-3-4.sslip.io'] });

  // A remote request also needs a device proof (see security-routes); the
  // answer, even a refusal, must still be readable from that origin.
  const probed = await fetch(`${BASE}/api/network`, {
    headers: { authorization: `Bearer ${DEVICE}`, origin: 'https://1-2-3-4.sslip.io' },
  });
  assert.equal(probed.headers.get('access-control-allow-origin'), 'https://1-2-3-4.sslip.io');
  assert.match(probed.headers.get('vary'), /\bOrigin\b/);

  // A near-miss on that name is still a stranger.
  const near = await fetch(`${BASE}/api/network`, {
    headers: { authorization: `Bearer ${DEVICE}`, origin: 'https://1-2-3-4.sslip.io.evil.example' },
  });
  assert.equal(near.headers.get('access-control-allow-origin'), null);
});

test('the login window is burned once it is being guessed at', async () => {
  const { password } = await (await post('/api/auth/rotate', {}, MACHINE)).json();

  // Nine wrong guesses leave it usable; the tenth kills it.
  for (let i = 0; i < 9; i++) {
    assert.equal((await post('/api/auth/login', { password: 'wrong' })).status, 401, `guess ${i}`);
  }
  assert.equal((await post('/api/auth/login', { password: 'wrong' })).status, 403);
  assert.equal((await post('/api/auth/login', { password })).status, 403,
    'the real password does not revive a burned window');

  // And the owner can always open a new one.
  const fresh = await (await post('/api/auth/rotate', {}, MACHINE)).json();
  const ok = await post('/api/auth/login', { password: fresh.password, label: 'phone 2' });
  assert.equal(ok.status, 200);
  assert.ok((await ok.json()).token);
});

test('devices already paired are undisturbed by any of it', async () => {
  const res = await fetch(`${BASE}/api/network`, { headers: { authorization: `Bearer ${DEVICE}` } });
  assert.equal(res.status, 200);
});

test('guest access stays on the chosen tools, survives a restart and ends during work', async t => {
  const { guestAccess } = await import('../apps/relay/src/guests.js');
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(':memory:');
  const network = { id: 'network', self: 'vm', machines: {
    vm: { name: 'VM', endpoints: ['https://guest.example'] }, pc: { name: 'PC' },
  }, revoked: {} };
  let clock = 100;
  const started = Promise.withResolvers();
  const options = {
    db, network: () => network, now: () => clock, online: new Set(['vm', 'pc']),
    callEnv: async (machine, method, params) => {
      if (method === 'guest.options') return ['python', 'chat:model'];
      if (method === 'guest.run') {
        if (params.tool === 'python') {
          started.resolve();
          return new Promise(() => {});
        }
        return { output: { machine, input: params.input } };
      }
    },
  };
  let access = guestAccess(options);
  t.after(() => { access.stop(); db.close(); });
  const issue = tool => access.manage({ action: 'create', minutes: 2, targets: [{ machine: 'pc', tool }] });
  await assert.rejects(issue('exec.start'));
  const link = await issue('chat:model');
  const { id } = link;
  const token = new URL(link.url).hash.split('.')[1];
  const browser = 'a'.repeat(43);
  const request = (action, more) => access.visit({ id, browser, action, ...more }, (status, body) => ({ status, body }));
  assert.equal((await request('join', { token: 'b'.repeat(43) })).status, 403);
  assert.equal((await request('join', { token })).status, 200);
  access.stop();
  access = guestAccess(options);
  assert.equal((await request('join', { token, browser: 'c'.repeat(43) })).status, 403);
  assert.equal((await request('status')).status, 200);
  assert.equal((await request('guest.manage')).status, 400);
  assert.equal((await request('run', { target: 1 })).status, 400);
  const result = await request('run', { target: 0, tool: 'python', machine: 'vm', input: [{ role: 'system', content: 'hi', tools: [{}] }] });
  assert.deepEqual(result.body.output, { machine: 'pc', input: [{ role: 'user', content: 'hi' }] });
  network.revoked.pc = true;
  assert.equal((await request('run', { target: 0 })).status, 503);
  delete network.revoked.pc;
  await access.manage({ action: 'extend', id, minutes: 1 });
  clock = link.expires;
  assert.equal((await request('status')).status, 200);
  clock += 60_000;
  assert.equal((await request('status')).status, 403);
  await assert.rejects(access.manage({ action: 'extend', id, minutes: 5 }));
  const next = await issue('python');
  await request('join', { id: next.id, token: new URL(next.url).hash.split('.')[1] });
  const pending = request('run', { id: next.id, target: 0, input: 'print(1)' });
  await started.promise;
  await access.manage({ action: 'revoke', id: next.id });
  assert.equal((await pending).status, 403);
  assert.equal((await request('status', { id: next.id })).status, 403);
  assert.deepEqual((await access.manage({ action: 'list' })).links, []);
});
