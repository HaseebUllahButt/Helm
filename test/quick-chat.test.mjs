import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A quick chat is a chat with no folder: it runs in an empty folder helm
// makes for it under HELM_DIR/quick, named by its id. The folder must be
// there for its whole life (restarts included) and gone when it is deleted.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-quick-chat-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [
    { id: 'claudea', label: 'Claude · personal', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' },
    { id: 'shell', label: 'Shell', engine: 'shell', cmd: 'bash', args: [], env: {}, source: 'alias' },
  ],
}));

class StubRuntime extends EventEmitter {
  async read() { return { text: '' }; }
  watch() {}
  async listLive() { return new Map(); }
}

class FakeDriver extends EventEmitter {
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.status = 'idle';
    this.engineSessionId = opts.engineSessionId ?? 'engine-quick';
    this.pending = new Map();
  }
  async start() { this.started = true; }
  async send(text) {
    this.sent = (this.sent ?? []).concat(text);
    this.emit('event', { type: 'status', status: 'working' });
  }
  async kill() { this.killed = true; }
}

const setup = async (name) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const drivers = [];
  const make = () => new Sessions(new StubRuntime(), {
    events: new EventLog(join(process.env.HELM_DIR, `events-${name}`)),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.push(d); return d; },
  });
  return { make, drivers };
};

test('a quick chat gets its own empty folder, keeps it across a restart, and loses it on delete', async () => {
  const { quickDir } = await import('../packages/connect/src/paths.js');
  const { make, drivers } = await setup('life');
  const first = make();
  const s = await first.start({ quick: true, profileId: 'claudea' });
  const dir = quickDir(s.id);
  assert.equal(s.quick, true);
  assert.equal(s.cwd, dir);
  assert.ok(existsSync(dir), 'scratch folder made on start');
  assert.deepEqual(readdirSync(dir), []);
  assert.equal(drivers.at(-1).cwd, dir, 'the agent runs in it');
  // The folder's name is the id, which must never become the title.
  assert.equal(s.title, 'Sketch');
  assert.equal(s.titleBy, null);
  const listed = (await first.list()).find((x) => x.id === s.id);
  assert.equal(listed.quick, true);
  assert.equal(listed.branch, undefined);
  await first.input(s.id, 'what is 2+2');
  await first.stop();

  // A restart reads the record back and the chat resumes in the same folder.
  const again = make();
  await again.resume();
  const back = again.get(s.id);
  assert.equal(back.quick, true);
  assert.equal(back.cwd, dir);
  assert.ok(existsSync(dir), 'scratch folder survives a restart');
  await again.input(s.id, 'and 3+3?');
  assert.equal(drivers.at(-1).cwd, dir);
  assert.deepEqual(drivers.at(-1).sent, ['and 3+3?']);

  // Archiving keeps it; deleting removes it.
  again.archive(s.id, true);
  assert.ok(existsSync(dir), 'archive keeps the folder');
  await again.kill(s.id);
  assert.ok(!existsSync(dir), 'delete removes the folder');
  await again.stop();
});

test('a deleted quick chat leaves the folder while a branch of it still works there', async () => {
  const { quickDir } = await import('../packages/connect/src/paths.js');
  const { make } = await setup('shared');
  const sessions = make();
  const s = await sessions.start({ quick: true, profileId: 'claudea' });
  const other = await sessions.start({ quick: true, profileId: 'claudea' });
  assert.notEqual(s.cwd, other.cwd, 'each quick chat has its own folder');
  // A child started from inside the quick chat runs in the same folder.
  const child = await sessions.start({ cwd: s.cwd, profileId: 'claudea' });
  await sessions.kill(s.id);
  assert.ok(existsSync(quickDir(s.id)), 'still in use by the child');
  await sessions.kill(child.id);
  assert.ok(existsSync(quickDir(s.id)), 'a plain chat never removes a folder');
  await sessions.kill(other.id);
  assert.ok(!existsSync(quickDir(other.id)));
  await sessions.stop();
});

test('session.start wants exactly one of cwd and quick, and quick only for driven agents', async () => {
  const { make } = await setup('reject');
  const sessions = make();
  await assert.rejects(sessions.start({ quick: true, cwd: '/tmp', profileId: 'claudea' }), /not both/);
  await assert.rejects(sessions.start({ profileId: 'claudea' }), /which folder/);
  await assert.rejects(sessions.start({ quick: true, profileId: 'shell' }), /cannot start a sketch/);
  assert.deepEqual((await sessions.list()).filter((s) => s.quick), []);
  await sessions.stop();
});

test('a quick chat that fails to start leaves no folder behind', async () => {
  const { QUICK_DIR } = await import('../packages/connect/src/paths.js');
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const before = existsSync(QUICK_DIR) ? readdirSync(QUICK_DIR).length : 0;
  const sessions = new Sessions(new StubRuntime(), {
    events: new EventLog(join(process.env.HELM_DIR, 'events-fail')),
    makeDriver: (engine, opts) => Object.assign(new FakeDriver({ engine, ...opts }), {
      start: async () => { throw new Error('agent would not start'); },
    }),
  });
  await assert.rejects(sessions.start({ quick: true, profileId: 'claudea' }), /would not start/);
  assert.equal(readdirSync(QUICK_DIR).length, before);
  await sessions.stop();
});

test('a reserved chat is saved before its driver starts', async () => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  let entering, release;
  const entered = new Promise(resolve => { entering = resolve; });
  const proceed = new Promise(resolve => { release = resolve; });
  const sessions = new Sessions(new StubRuntime(), {
    makeDriver: (engine, opts) => Object.assign(new FakeDriver({engine, ...opts}), {
      start: async () => { entering(); await proceed; },
    }),
  });
  const starting = sessions.start({quick:true, profileId:'claudea',reservedSessionId:'abcdef123456'});
  await entered;
  // A second index reader models restart before the driver handshake finishes.
  const restored = new Sessions(new StubRuntime());
  assert.equal(restored.get('abcdef123456').id,'abcdef123456');
  release();
  assert.equal((await starting).id,'abcdef123456');
  await restored.stop(); await sessions.stop();
});

test('a missing account can be fixed and retried through the saved start receipt', async () => {
  const { readFileSync } = await import('node:fs');
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { make, drivers } = await setup('retry-account');
  const sessions=make(), receipts=new StartReceipts(sessions);
  const params={quick:true,profileId:'retry-account',startId:'c'.repeat(32)};
  const path=join(process.env.HELM_DIR,'profiles.json'), original=readFileSync(path,'utf8');
  try {
    await assert.rejects(receipts.start(params,'owner'),error=>error.startRetrySafe === true);
    assert.equal(drivers.length,0);
    const profiles=JSON.parse(original);
    profiles.profiles.push({...profiles.profiles.find(p=>p.id==='claudea'),id:'retry-account'});
    writeFileSync(path,JSON.stringify(profiles));
    const session=await receipts.start(params,'owner');
    assert.equal((await receipts.start(params,'owner')).id,session.id);
    assert.equal(drivers.length,1);
  } finally { writeFileSync(path,original); await sessions.stop(); }
});

test('a failed driver setup cannot repeat through its saved start receipt', async () => {
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  let fixed=false, attempts=0;
  const sessions=new Sessions(new StubRuntime(), {
    makeDriver: (engine,opts)=>Object.assign(new FakeDriver({engine,...opts}), {
      start:async()=>{ attempts++; if(!fixed) throw new Error('Agent setup stopped.'); },
      kill: async () => { if (!fixed) throw new Error('The agent did not stop.'); },
    }),
  });
  sessions.machineInputDelivery = { enabled: true };
  const receipts=new StartReceipts(sessions), params={quick:true,profileId:'claudea',startId:'d'.repeat(32)};
  try {
    await assert.rejects(receipts.start(params,'owner'),error=>error.startRetrySafe === false);
    fixed=true;
    await assert.rejects(receipts.start(params,'owner'),/setup stopped/);
    assert.equal(attempts,1);
  } finally { await sessions.stop(); }
});

for (const winner of ['retry', 'replacement']) test(`two tabs cannot claim the same refused start when ${winner} wins`, async t => {
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'helm-start-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let release, starts = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const sessions = {
    machineInputDelivery: { enabled: true },
    get() { throw new Error('No saved chat'); },
    async start() {
      if (++starts === 1) throw Object.assign(new Error('Folder missing'), { code: 'chat_folder_missing', startRetrySafe: true });
      return gate;
    },
  };
  const original = { startId: '1'.repeat(32), cwd: '/old' }, replacementId = '2'.repeat(32);
  const receipt = new StartReceipts(sessions, dir);
  await assert.rejects(receipt.start(original, 'device'), { code: 'chat_folder_missing' });
  if (winner === 'retry') {
    const old = receipt.start(original, 'device');
    try { assert.throws(() => receipt.replace(original.startId, replacementId, 'device'), { code: 'start_in_use' }); }
    finally { release({ id: 'old-chat' }); }
    assert.equal((await old).id, 'old-chat');
    assert.throws(() => receipt.replace(original.startId, replacementId, 'device'), { code: 'start_in_use' });
    assert.equal(starts, 2);
  } else {
    assert.deepEqual(receipt.replace(original.startId, replacementId, 'device'), { ok: true });
    const restarted = new StartReceipts(sessions, dir);
    assert.deepEqual(restarted.replace(original.startId, replacementId, 'device'), { ok: true });
    assert.throws(() => restarted.replace(original.startId, '3'.repeat(32), 'device'), { code: 'start_in_use' });
    const retry = restarted.start(original, 'device');
    release({ id: 'should-not-exist' });
    await assert.rejects(retry, { code: 'start_replaced' });
    assert.equal(starts, 1);
  }
});

test('OFF retries a saved start and preserves a replacement claimed before the switch', async t => {
  const { StartReceipts } = await import('../packages/connect/src/start-receipts.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'helm-start-mode-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let ready = false, starts = 0;
  const mode = { enabled: false };
  const receipts = new StartReceipts({
    machineInputDelivery: mode,
    get() { throw new Error('No saved chat'); },
    async start() {
      starts++;
      if (!ready) throw Object.assign(new Error('Folder missing'), { code: 'chat_folder_missing', startRetrySafe: true });
      return { id: 'existing-start' };
    },
  }, dir);
  const original = { startId: '1'.repeat(32), cwd: '/old' }, replacementId = '2'.repeat(32);
  await assert.rejects(receipts.start(original, 'device'), { code: 'chat_folder_missing' });
  assert.throws(() => receipts.replace(original.startId, replacementId, 'device'), { code: 'unknown_method' });
  ready = true;
  assert.equal((await receipts.start(original, 'device')).id, 'existing-start');
  ready = false;
  mode.enabled = true;
  const another = { ...original, startId: '3'.repeat(32) };
  await assert.rejects(receipts.start(another, 'device'), { code: 'chat_folder_missing' });
  assert.deepEqual(receipts.replace(another.startId, replacementId, 'device'), { ok: true });
  mode.enabled = false;
  assert.deepEqual(receipts.replace(another.startId, replacementId, 'device'), { ok: true });
  await assert.rejects(receipts.start(another, 'device'), { code: 'start_replaced' });
  assert.equal(starts, 3);
});
