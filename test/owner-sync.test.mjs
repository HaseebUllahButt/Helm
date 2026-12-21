import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, existsSync } from 'node:fs';
import { joinHub } from './helpers/join-hub.mjs';
import WebSocket from 'ws';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// The owner's preferences reach every machine: an edit made on the laptop
// reaches the VM's hub at once, and an edit made on the VM reaches the laptop
// when it next offers its fingerprint, the way a machine that was off catches
// up. Two private machines, each with its own HELM_DIR; nothing of the
// owner's is touched.

const root = mkdtempSync(join(tmpdir(), 'helm-owner-sync-'));
const A = join(root, 'A');
const B = join(root, 'B');
const PA = 18993;
const PB = 18994;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

process.env.HELM_DIR = B;
process.env.HELM_DB = join(B, 'hub.sqlite');
process.env.HELM_SSH_DIR = join(B, 'ssh');
process.env.HELM_NO_SERVICE = '1';
process.env.HELM_PROCS_SOCKET = join(B, 'procs.sock');
process.env.HELM_TERMINALS_SOCKET = join(B, 'terminals.sock');
process.env.HELM_NATIVE_SOCKET = join(B, 'native.sock');

process.env.HELM_NO_SYSTEMD_RUN = '1';
test.after(() => rmSync(root, { recursive: true, force: true }));

const until = async (check, ms) => {
  const deadline = Date.now() + ms;
  while (!check() && Date.now() < deadline) await sleep(200);
  return check();
};

test('an edit on one machine reaches the other, both ways', {
  timeout: 90_000,
}, async (t) => {
  const token = await joinHub(t, A, PA, PB);
  const { startRelay } = await import('@helm/relay');
  const hubB = await startRelay({ port: PB, host: '127.0.0.1', dbFile: process.env.HELM_DB });
  t.after(() => hubB.stop());
  const { Daemon } = await import('../packages/connect/src/agent.js');
  const { M } = await import('@helm/protocol');
  const O = await import('../packages/protocol/owner.js');
  const daemon = new Daemon({ name: 'laptop', port: PB, advertiseLan: false });
  await daemon.start();
  t.after(async () => {
    await daemon.sessions.terminals.shutdown();
    await daemon.stop();
  });
  const linked = () => daemon.live.some((l) => l.url.includes(String(PA)));
  assert.ok(await until(linked, 10_000), 'the laptop dials the VM');

  await t.test('a sidebar change reaches the other hub and an old offline save cannot undo it', async t => {
    const { saveSidebar, readSidebar } = await import('../packages/protocol/sidebar.js');
    const phone = new WebSocket(`ws://127.0.0.1:${PA}/ws?role=client`, { headers: { authorization: `Bearer ${token}` } });
    t.after(() => phone.terminate());
    const frames = [];
    phone.on('message', data => frames.push(JSON.parse(data)));
    await once(phone, 'open');
    phone.send(JSON.stringify({ t: 'rpc', id: 'read', method: M.SIDEBAR_GET, params: {} }));
    assert.ok(await until(() => frames.some(f => f.id === 'read' && f.ok), 5000));
    const look = { scene: 'irises', light: 'auto', size: 'medium', position: 50, motion: false };
    const imported = saveSidebar({ look: { ...look, scene: 'alpine' }, legacy: true, base: '' });
    const first = saveSidebar({ look, base: '' });
    assert.equal(first.look.scene, 'irises', 'a phone save before the first read beats an imported preference');
    assert.equal(saveSidebar({ look: imported.look, legacy: true, base: '' }), first);
    const event = await until(() => frames.find(f => f.kind === 'sidebar' && f.payload.version === first.version), 5000);
    assert.deepEqual(event.payload, first);
    phone.send(JSON.stringify({ t: 'rpc', id: 'save', method: M.SIDEBAR_SET, params: { look: { ...look, scene: 'plain' } } }));
    assert.ok(await until(() => readSidebar()?.look.scene === 'plain', 5000));
    assert.equal(saveSidebar({ base: first.version, look }).look.scene, 'plain');
  });

  // Edited in the app on the laptop: the VM has it within seconds.
  const fileA = join(A, 'owner.json');
  const saved = await daemon.dispatch(M.OWNER_SET, { lines: ['Plain English', 'Ask before pushing'] });
  assert.equal(saved.record.where, 'laptop');
  const atA = () => existsSync(fileA) && JSON.parse(readFileSync(fileA, 'utf8'));
  assert.ok(await until(() => atA()?.lines?.includes('Ask before pushing'), 6_000), 'the VM learns the edit at once');
  assert.equal(O.ownerHash(atA()), O.ownerHash(O.loadOwner()));

  // Edited on the VM while nobody tells the laptop: the laptop's next
  // fingerprint (every 15s, and on every reconnect) brings it over.
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    const O = await import('./packages/protocol/owner.js');
    O.editOwner({ lines: ['Plain English', 'Short replies'] }, { where: 'vm', why: 'Edited in the app' });`],
  { env: { ...process.env, HELM_DIR: A } });
  assert.ok(await until(() => O.loadOwner().lines.includes('Short replies'), 25_000), 'the laptop catches up');
  assert.equal(O.loadOwner().where, 'vm');
  const brief = daemon.sessions.delegationBrief({ engine: 'codex' });
  assert.match(brief, /\[Helm owner: What the owner wants from every agent:\n- Plain English\n- Short replies\]/);
});
