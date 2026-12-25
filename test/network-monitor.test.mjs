import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EventEmitter } from 'node:events';

const dir = mkdtempSync(join(tmpdir(), 'helm-net-monitor-'));
Object.assign(process.env, { HELM_DIR: dir, HELM_DB: join(dir, 'hub.sqlite'), HELM_SSH_DIR: join(dir, 'ssh'),
  HELM_PROCS_SOCKET: join(dir, 'procs.sock'), HELM_TERMINALS_SOCKET: join(dir, 'terminals.sock'),
  HELM_NATIVE_SOCKET: join(dir, 'native.sock'), HELM_NO_SERVICE: '1' });
const { NetworkMonitor, networkSignature } = await import('../packages/connect/src/network-monitor.js');
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('VPN routes, policy, DNS and interfaces change the signature; route-cache counters do not', () => {
  const route = { dst: 'default', gateway: '10.0.0.1', dev: 'wlan0', table: 'main', expires: 10, used: 1 };
  const original = networkSignature({ routes: [route] });
  assert.equal(networkSignature({ routes: [{ ...route, expires: 0, used: 500 }] }), original);
  assert.notEqual(networkSignature({ routes: [{ ...route, dev: 'tun0' }] }), original);
  assert.notEqual(networkSignature({ routes: [route], rules: [{ priority: 100, table: 52 }] }), original);
  assert.notEqual(networkSignature({ routes: [route], dns: 'nameserver 1.1.1.1' }), original);
  assert.notEqual(networkSignature({ routes: [route], interfaces: { tun0: [{ address: '10.9.0.1', family: 'IPv4' }] } }), original);
  assert.equal(networkSignature({ routes: [route, { dst: '10.0.0.0/24' }] }),
    networkSignature({ routes: [{ dst: '10.0.0.0/24' }, route] }));
});

test('VPN on/off and waking with unchanged addresses trigger recovery once each', async context => {
  let signature = 'wifi', now = 0;
  const changes = [];
  const monitor = new NetworkMonitor(reason => changes.push(reason), { sample: async () => signature, now: () => now, observe: () => null });
  context.after(() => monitor.stop());
  await monitor.check();
  await monitor.check();
  signature = 'vpn'; now = 5000;
  await monitor.check();
  signature = 'wifi'; now = 10_000;
  await monitor.check();
  now = 100_000;
  await monitor.check();
  await monitor.check();
  assert.deepEqual(changes, ['network changed', 'network changed', 'woke from sleep']);
});

test('a busy computer or a slow check is not a wake from sleep', async context => {
  let now = 0, awake = 0, release;
  const changes = [];
  const monitor = new NetworkMonitor(reason => changes.push(reason), { sample: () => new Promise(done => { release = () => done('wifi'); }),
    now: () => now, awake: () => awake, observe: () => null });
  context.after(() => monitor.stop());
  const check = async () => { const done = monitor.check(); release(); await done; };
  await check();
  // 40 s late, but the computer ran all that time.
  now = awake = 40_000;
  await check();
  assert.deepEqual(changes, []);
  // The computer slept 40 s of these 45.
  now = 85_000; awake = 45_000;
  await check();
  assert.deepEqual(changes, ['woke from sleep']);
});

test('kernel event bursts are coalesced and polling still works without an event watcher', async context => {
  const until = async (ok) => { while (!ok()) await new Promise(resolve => setTimeout(resolve, 5)); };
  const watcher = new EventEmitter(); watcher.stdout = new EventEmitter();
  let killed = 0; watcher.kill = () => killed++;
  let signature = 'wifi', changes = 0;
  const monitor = new NetworkMonitor(() => changes++, { sample: async () => signature, observe: () => watcher });
  context.after(() => monitor.stop());
  await monitor.start();
  signature = 'vpn';
  // The burst arms one timer; once its check has run, nothing else is due.
  for (let i = 0; i < 20; i++) watcher.stdout.emit('data', 'changed');
  await until(() => changes >= 1);
  assert.equal(changes, 1);
  monitor.stop();
  assert.equal(killed, 1);
  const fallback = new NetworkMonitor(() => changes++, { sample: async () => signature, observe: () => { throw new Error('no ip'); }, every: 20 });
  context.after(() => fallback.stop());
  await fallback.start(); signature = 'wifi';
  await until(() => changes >= 2);
  assert.equal(changes, 2);
});

test('stop discards delayed samples; concurrent checks observe the final network', async () => {
  let release;
  let signature = 'wifi', calls = 0, changes = 0;
  const monitor = new NetworkMonitor(() => changes++, { observe: () => null,
    sample: async () => { if (++calls === 2) return new Promise(resolve => { release = resolve; }); return signature; } });
  await monitor.check();
  const pending = monitor.check();
  signature = 'vpn';
  const next = monitor.check();
  release('wifi');
  await Promise.all([pending, next]);
  assert.equal(changes, 1);
  monitor.stop();
  await monitor.check();
  assert.equal(calls, 3);
  const stopped = new NetworkMonitor(() => changes++, { sample: () => new Promise(resolve => { release = resolve; }), observe: () => null });
  const delayed = stopped.start(); stopped.stop(); release('new'); await delayed;
  assert.equal(changes, 1);
});

test('with the kernel feed running, ticks sample once a minute but still notice a wake', async context => {
  const until = async (ok) => { while (!ok()) await new Promise(resolve => setImmediate(resolve)); };
  const watcher = new EventEmitter(); watcher.stdout = new EventEmitter(); watcher.kill = () => {};
  let now = 0, samples = 0, ticks = 0;
  const changes = [];
  const monitor = new NetworkMonitor(reason => changes.push(reason), { sample: async () => { samples++; return 'wifi'; },
    now: () => { ticks++; return now; }, observe: () => watcher, every: 1 });
  context.after(() => monitor.stop());
  await monitor.start();
  assert.equal(samples, 1);
  // Many ticks inside the minute: the clock moves, no `ip` runs.
  for (let i = 1; i <= 10; i++) { const seen = ticks; now = i * 5000; await until(() => ticks > seen); }
  assert.equal(samples, 1);
  assert.deepEqual(changes, []);
  // A minute after the last sample, one full sample.
  { now = 61_000; await until(() => samples === 2); }
  // A long gap between ticks is a wake, sampled at once.
  { now = 200_000; await until(() => changes.length === 1); }
  assert.deepEqual(changes, ['woke from sleep']);
  // The feed ends: every tick samples again.
  watcher.emit('exit');
  const before = samples; now += 1000;
  await until(() => samples > before);
});


test('container and Tailscale address churn leaves the physical network unchanged', () => {
  const wifi = { address: '192.168.1.20', family: 'IPv4', netmask: '255.255.255.0' };
  const base = { interfaces: { wlp115s0: [wifi] }, routes: [{ dst: 'default', dev: 'wlp115s0', gateway: '192.168.1.1' }] };
  const churn = { interfaces: { ...base.interfaces,
    wlp115s0: [wifi, { address: 'fe80::1234', family: 'IPv6', scopeid: 2 }, { address: '169.254.2.3', family: 'IPv4' }],
    docker0: [{ address: '172.17.0.1', family: 'IPv4' }],
    'br-123': [{ address: '172.18.0.1', family: 'IPv4' }],
    veth123: [{ address: 'fe80::abc', family: 'IPv6' }],
    tailscale0: [{ address: '100.64.1.2', family: 'IPv4' }],
  }, routes: [...base.routes,
    { dst: '172.18.0.0/16', dev: 'br-123' }, { dst: '172.17.0.0/16', dev: 'docker0' },
    { dst: 'fe80::/64', dev: 'veth123' }, { dst: '169.254.0.0/16', dev: 'wlp115s0' },
    { dst: '100.64.1.2', dev: 'tailscale0', table: 52 },
  ] };
  assert.equal(networkSignature(churn), networkSignature(base));
  assert.notEqual(networkSignature({ ...base, interfaces: { wlp115s0: [{ ...wifi, address: '192.168.1.21' }] } }), networkSignature(base));
  assert.notEqual(networkSignature({ ...base, routes: [{ ...base.routes[0], gateway: '192.168.1.2' }] }), networkSignature(base));
  assert.notEqual(networkSignature({ ...base, routes: [...base.routes, { dst: 'default', dev: 'tailscale0', table: 52 }] }), networkSignature(base));
});
