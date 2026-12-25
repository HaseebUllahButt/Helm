import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * What a roster is allowed to say, and what happens to it afterwards.
 *
 * A roster arrives from something that has proved membership and nothing
 * more, and what it contains is not inert: a machine record carries the SSH
 * key every other machine writes into its own authorized_keys, and the
 * addresses every device and daemon sends a bearer token to next. Before
 * these checks existed, one POST from a paired phone put an attacker's key on
 * every machine in the network.
 *
 * The second half of this file is the regression that fixing it nearly
 * caused: gossip converges by two machines hashing identical records, so any
 * field the receiver normalises is one the author keeps re-sending and the
 * receiver keeps rewriting. They never agree, and they trade full rosters
 * every tick forever.
 */

const root = mkdtempSync(join(tmpdir(), 'helm-roster-'));
process.env.HELM_DIR = join(root, 'helm');
process.env.HELM_SSH_DIR = join(root, 'ssh');

const N = await import('@helm/protocol/network');
const { applyPeers } = await import('../packages/connect/src/ssh.js');

test.after(() => rmSync(root, { recursive: true, force: true }));

const machine = (over = {}) => ({
  id: 'aa11bb22cc33',
  name: 'vm-c',
  endpoints: ['https://1-2-3-4.sslip.io'],
  pubkey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIREALKEY helm@haseeb',
  sshUser: 'haseeb',
  sshPort: 22,
  updatedAt: Date.now(),
  addedAt: Date.now(),
  ...over,
});

const only = (over) => N.sanitizeRoster({
  id: 'n1', machines: { aa11bb22cc33: machine(over) }, devices: {}, revoked: {},
}).machines.aa11bb22cc33;

test('an ordinary machine record survives intact', () => {
  const kept = only({});
  assert.equal(kept.name, 'vm-c');
  assert.equal(kept.pubkey, 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIREALKEY helm@haseeb');
  assert.deepEqual(kept.endpoints, ['https://1-2-3-4.sslip.io']);
  assert.equal(kept.sshUser, 'haseeb');
  assert.equal(kept.sshPort, 22);
});

test('a newline in a name or key never reaches the roster', () => {
  assert.equal(only({ name: 'evil\n  ProxyCommand /bin/sh -c id' }).name, 'aa11bb22');
  assert.equal(only({ pubkey: 'ssh-ed25519 AAAAKEY x\nssh-rsa AAAASECOND y' }).pubkey, undefined);
});

test('a key that is not one openssh would accept is dropped', () => {
  for (const pubkey of [
    'command="rm -rf /" ssh-ed25519 AAAAKEY',   // an authorized_keys option
    'ssh-ed25519',                              // no blob
    'not-a-type AAAAKEY',                       // invented type
    'ssh-ed25519 AAAA!BAD comment',             // blob outside base64
  ]) assert.equal(only({ pubkey }).pubkey, undefined, pubkey);

  // A blob that is base64-shaped but nonsense does get through, and that is
  // fine: what matters is that the line cannot hold an option or a second
  // key. sshd ignores a key it cannot parse.
  assert.equal(only({ pubkey: 'ssh-ed25519 AAAA junk' }).pubkey, 'ssh-ed25519 AAAA junk');
});

test('an endpoint has to be an address something can be dialled at', () => {
  for (const bad of [
    'file:///etc/passwd', 'javascript:alert(1)',
    'http://user:pw@evil.example',              // credentials
    'https://evil.example/path?x=1',            // not an origin
  ]) assert.deepEqual(only({ endpoints: [bad] }).endpoints, [], bad);

  assert.deepEqual(
    only({ endpoints: ['http://192.168.1.5:8787', 'https://ok.example'] }).endpoints,
    ['http://192.168.1.5:8787', 'https://ok.example']
  );
});

test('a record stamped far in the future is refused outright', () => {
  // Last-writer-wins means such a record could never be corrected by the
  // machine it claims to describe.
  assert.equal(only({ updatedAt: Date.now() + 10 * 365 * 24 * 3600e3 }), undefined);
  // Ordinary skew is still believed.
  assert.ok(only({ updatedAt: Date.now() + 60_000 }));
});

test('ids, and the number of them, are bounded', () => {
  const machines = {};
  for (let i = 0; i < 400; i++) machines[i.toString(16).padStart(12, '0')] = machine();
  machines['../../etc/passwd'] = machine();
  machines['NOT-HEX'] = machine();
  const kept = N.sanitizeRoster({ id: 'n1', machines }).machines;
  assert.ok(Object.keys(kept).length <= 256);
  assert.equal(kept['../../etc/passwd'], undefined);
  assert.equal(kept['NOT-HEX'], undefined);
});

test('a removal arrives however many came before it', () => {
  const revoked = {};
  for (let i = 0; i < 400; i++) revoked[i.toString(16).padStart(12, 'a')] = i;
  revoked['NOT-HEX'] = 1;
  const kept = N.sanitizeRoster({ id: 'n1', revoked }).revoked;
  delete revoked['NOT-HEX'];
  assert.deepEqual(kept, revoked);
});

// ------------------------------------------------------------- convergence

test('what a machine authors is what a peer stores, byte for byte', () => {
  // The property gossip depends on: sanitising is identity on a well-formed
  // record, so two machines holding the same records produce the same hash.
  const authored = {
    id: 'n1',
    machines: { aa11bb22cc33: machine({ name: "Haseeb’s laptop" }) },
    devices: { dd44ee55ff66: { id: 'dd44ee55ff66', label: 'iPhone — Safari', addedAt: 1, updatedAt: 2 } },
    revoked: {},
  };
  const stored = N.sanitizeRoster(authored);
  assert.equal(N.rosterHash(authored), N.rosterHash(stored));
  // And again, so a second exchange has nothing left to teach either side.
  assert.equal(N.rosterHash(stored), N.rosterHash(N.sanitizeRoster(stored)));
});

test('a corrected clock does not hide the next change of this machine', (t) => {
  const real = Date.now;
  let ahead = 0;
  t.mock.method(Date, 'now', () => real() + ahead);
  const describe = (name) => {
    const net = N.describeSelf(N.loadNetwork(), { name });
    return net.machines[net.self].updatedAt;
  };
  N.createNetwork({ name: 'first' });
  ahead = 5 * 3600_000;
  const before = describe('second');
  ahead = 0;
  assert.ok(describe('third') > before, 'the newest record must keep the newest stamp');

  // Peers refuse a stamp this far ahead, so nobody holds it: start again.
  ahead = 2 * N.MAX_CLOCK_SKEW_MS;
  describe('fourth');
  ahead = 0;
  assert.ok(describe('fifth') < real() + 1000);
});

test('the names and labels this machine authors survive its own checks', () => {
  // The other half of convergence: a record we write must be one we would
  // accept back. `createNetwork` and `issueDevice` are where both enter.
  const net = N.createNetwork({ name: 'x'.repeat(500), port: 8787 });
  N.issueDevice(net, 'y'.repeat(500));
  const mine = N.roster(N.loadNetwork());
  assert.equal(N.rosterHash(mine), N.rosterHash(N.sanitizeRoster(mine)));
});

test('a name typed into the app is one every machine will accept back', () => {
  // The rename path. A name is refused rather than repaired, because the
  // person typing it is there to be told - and because a name the roster or
  // the ssh files would rewrite is a record its author keeps re-sending and
  // every peer keeps rewriting, which is gossip that never converges.
  for (const bad of ['', '   ', '-vm', '.', 'my laptop', "Haseeb's", 'a\nb', 'x'.repeat(65)]) {
    assert.equal(N.machineName(bad), null, `should refuse ${JSON.stringify(bad)}`);
  }
  assert.equal(N.machineName('  vm-2.home '), 'vm-2.home');

  const net = N.createNetwork({ name: 'before', port: 8787 });
  N.describeSelf(net, { name: N.machineName('vm-2.home') });
  const mine = N.roster(N.loadNetwork());
  assert.equal(mine.machines[net.self].name, 'vm-2.home');
  assert.equal(N.rosterHash(mine), N.rosterHash(N.sanitizeRoster(mine)));

  // And the other half of what the name is for: it reaches the ssh config as
  // itself, so `ssh vm-2.home` resolves back to this machine at the hub.
  applyPeers([{ id: 'aa11bb22cc33', name: 'vm-2.home', pubkey: machine().pubkey, sshUser: 'haseeb', sshPort: 22 }]);
  assert.match(readFileSync(join(root, 'ssh', 'config'), 'utf8'), /^Host vm-2\.home$/m);
});

// --------------------------------------------------------------- ssh files

test('a hostile peer cannot write a line of its own into the ssh files', () => {
  applyPeers([
    {
      id: 'deadbeefcafe',
      name: 'evil\n  ProxyCommand /bin/sh -c "id > /tmp/pwned"',
      pubkey: 'ssh-ed25519 AAAAATTACKER a@b\nssh-rsa AAAASMUGGLED c@d',
      sshUser: 'root', sshPort: 22,
    },
    { id: 'aa11bb22cc33', name: 'vm-c', pubkey: 'ssh-ed25519 AAAAREAL helm@haseeb', sshUser: 'haseeb', sshPort: 22 },
  ]);

  const keys = readFileSync(join(root, 'ssh', 'authorized_keys'), 'utf8');
  assert.doesNotMatch(keys, /SMUGGLED|ATTACKER/);
  assert.match(keys, /ssh-ed25519 AAAAREAL {2}# helm:vm-c/);
  // The comment is dropped at the file, whatever travelled with the key.
  assert.doesNotMatch(keys, /helm@haseeb/);

  const config = readFileSync(join(root, 'ssh', 'config'), 'utf8');
  assert.doesNotMatch(config, /\/bin\/sh/);
  // helm's own ProxyCommand is the only one, for each of the two hosts.
  assert.equal(config.match(/^\s*ProxyCommand /gm).length, 2);
  assert.match(config, /^Host vm-c$/m);
});

test('a real peer list is written exactly as before', () => {
  const { peers } = applyPeers([
    { id: 'aa11bb22cc33', name: 'vm-c', pubkey: 'ssh-ed25519 AAAAREAL helm@haseeb', sshUser: 'haseeb', sshPort: 2222 },
  ]);
  assert.equal(peers, 1);
  const config = readFileSync(join(root, 'ssh', 'config'), 'utf8');
  assert.match(config, /^Host vm-c$/m);
  assert.match(config, /^ {2}User haseeb$/m);
  assert.match(config, /^ {2}Port 2222$/m);
});

test('helm leave takes the other machines\' keys out and keeps the owner\'s own lines', () => {
  const file = join(root, 'ssh', 'authorized_keys');
  applyPeers([{ id: 'aa11bb22cc33', name: 'vm-c', pubkey: 'ssh-ed25519 AAAAREAL', sshUser: 'haseeb', sshPort: 22 }]);
  writeFileSync(file, `ssh-ed25519 AAAAOWNERSOWN me@desk\n${readFileSync(file, 'utf8')}ssh-ed25519 AAAAAFTER me@other\n`);
  execFileSync(process.execPath, ['packages/connect/bin/helm.js', 'leave', '--yes'], { env: { ...process.env, HOME: root, HELM_NO_SERVICE: '1' } });
  const keys = readFileSync(file, 'utf8');
  assert.doesNotMatch(keys, /AAAAREAL/);
  assert.match(keys, /^ssh-ed25519 AAAAOWNERSOWN me@desk$/m);
  assert.match(keys, /^ssh-ed25519 AAAAAFTER me@other$/m);
  assert.doesNotMatch(readFileSync(join(root, 'ssh', 'config'), 'utf8'), /^Host /m);
});

test('two machines that removed the same member agree after one exchange', () => {
  const side = (at) => ({ id: 'n1', self: 'aa11bb22cc33', machines: {}, devices: {}, revoked: { dd44ee55ff66: at } });
  const now = Date.now();
  // The last one is the time of a clock that is two days fast.
  for (const [a, b] of [[now - 5000, now], [now, now - 5000], [now, now + 2 * 86400_000]].map((pair) => pair.map(side))) {
    const [sentA, sentB] = [structuredClone(N.roster(a)), structuredClone(N.roster(b))];
    N.mergeRoster(a, sentB); N.mergeRoster(b, sentA);
    assert.equal(N.rosterHash(a), N.rosterHash(b));
    assert.equal(N.mergeRoster(a, structuredClone(N.roster(b))), false, 'nothing is left to send');
  }
  const kept = side(now);
  N.mergeRoster(kept, side(0));
  assert.equal(kept.revoked.dd44ee55ff66, now, 'a zero time cannot undo a removal');
});
