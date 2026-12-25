import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { joinHub } from './helpers/join-hub.mjs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A revocation typed on a laptop (`helm remove`) has to reach the VM's hub,
// even though the laptop's daemon is the one dialling out and the VM never
// dials the laptop. The daemon offers a roster hash every tick; when the hub
// answers with a roster that teaches the daemon nothing, the daemon still has
// to send its own, or the two sides disagree forever - and the removed phone
// keeps working on the VM.

const root = mkdtempSync(join(tmpdir(), 'helm-gossip-'));
const A = join(root, 'A');
const B = join(root, 'B');
const PA = 18991;
const PB = 18992;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.env.HELM_DIR = B;
process.env.HELM_DB = join(B, 'hub.sqlite');
process.env.HELM_SSH_DIR = join(B, 'ssh');
process.env.HELM_NO_SERVICE = '1';

process.env.HELM_TERMINALS_SOCKET = join(B, 'terminals.sock');
process.env.HELM_PROCS_SOCKET = join(B, 'procs.sock');
process.env.HELM_NATIVE_SOCKET = join(B, 'native.sock');
process.env.HELM_NO_SYSTEMD_RUN = '1';
test.after(() => rmSync(root, { recursive: true, force: true }));

test('a revocation made on a dialling-out machine reaches the hub it dials', {
  timeout: 120_000,
}, async (t) => {
  const tokenA = await joinHub(t, A, PA, PB);
  const N = await import('@helm/protocol/network');
  const { startRelay } = await import('@helm/relay');
  const hubB = await startRelay({ port: PB, host: '127.0.0.1', dbFile: process.env.HELM_DB });
  t.after(() => hubB.stop());
  const { Daemon } = await import('../packages/connect/src/agent.js');
  const daemon = new Daemon({ name: 'laptop', port: PB, advertiseLan: false });
  await daemon.start();
  t.after(async () => {
    await daemon.sessions.terminals.shutdown();
    await daemon.stop();
  });

  const onlineAtA = async () => {
    const res = await fetch(`http://127.0.0.1:${PA}/api/network`, {
      headers: { authorization: `Bearer ${tokenA}` },
    });
    return (await res.json()).machines.filter((m) => m.online).length;
  };
  for (let i = 0; i < 50 && (await onlineAtA()) < 1; i++) await sleep(100);
  assert.equal(await onlineAtA(), 1, 'the laptop daemon must be attached to hub A');

  // A phone pairs on A. Written into A's roster the way /api/auth/login does.
  const device = JSON.parse(execFileSync(process.env.execPath || 'node', ['-e', `
    import('@helm/protocol/network').then((N) => {
      console.log(JSON.stringify(N.issueDevice(N.loadNetwork(), 'phone')));
    });`], { env: { ...process.env, HELM_DIR: A } }).toString());
  const phoneOnA = async () => (await fetch(`http://127.0.0.1:${PA}/api/network`, {
    headers: { authorization: `Bearer ${device.token}` },
  })).status;
  assert.equal(await phoneOnA(), 200);

  // B learns the device from A when A's roster changes, not on B's next 15s
  // tick - so seconds, and a run that needs the tick is a regression.
  for (let i = 0; i < 24 && !N.loadNetwork().devices[device.id]; i++) await sleep(250);
  assert.ok(N.loadNetwork().devices[device.id], 'B should learn the device from A within 6s');

  // `helm remove` on B.
  N.revoke(N.loadNetwork(), device.id);

  // A removal has to be a decision, not a request: it starts moving the moment
  // the roster changes, so a few seconds - never the 15-30s of waiting for
  // ticks, which is what this used to take.
  const deadline = Date.now() + 8_000;
  let code = await phoneOnA();
  while (code !== 401 && Date.now() < deadline) { await sleep(250); code = await phoneOnA(); }
  assert.equal(code, 401, 'hub A must honour a revocation made on B within 8s');

  // A removed machine that is offline loses its SSH key here too. No hub sends
  // PEERS for it, so the daemon has to act on the member list itself.
  const keyFile = join(process.env.HELM_SSH_DIR, 'authorized_keys');
  const keys = () => readFileSync(keyFile, 'utf8');
  const holds = async (wanted) => { for (let i = 0; i < 40 && keys().includes('AAAALOSTLAPTOP') !== wanted; i++) await sleep(100); return keys().includes('AAAALOSTLAPTOP'); };
  writeFileSync(keyFile, `ssh-ed25519 AAAAOWNERSOWN me@desk\n${keys()}`);
  const net = N.loadNetwork();
  net.machines.aaaaaaaaaaaa = { id: 'aaaaaaaaaaaa', name: 'lost-laptop', kind: 'pc', endpoints: [], addedAt: 1, updatedAt: 1, pubkey: 'ssh-ed25519 AAAALOSTLAPTOP', sshUser: 'me', sshPort: 22 };
  N.saveNetwork(net);
  assert.equal(await holds(true), true, 'a member\'s key is in the file');
  N.revoke(N.loadNetwork(), 'aaaaaaaaaaaa');
  assert.equal(await holds(false), false, 'the key goes when the machine is removed');
  assert.match(keys(), /^ssh-ed25519 AAAAOWNERSOWN me@desk$/m, 'the owner\'s own line stays');
});
