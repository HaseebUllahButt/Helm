import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A new chat that clones a repo first: the chat is there the moment it is
// asked for, listed like any other, and survives being left while the
// repo comes down. Once it is in, an unused one goes like any chat. What is sent
// while the repo comes down waits and goes to the agent once it is in; the
// agent never starts in a folder that is not there yet.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-clone-chat-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [{ id: 'claudea', label: 'Claude · personal', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' }],
}));

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.engineSessionId = 'engine-clone'; this.pending = new Map(); }
  async start() { this.started = true; }
  async send(text) { this.sent = (this.sent ?? []).concat(text); this.emit('event', { type: 'status', status: 'working' }); }
  async kill() { this.killed = true; }
}

/** A clone that finishes when the test says so. */
function fakeCloner() {
  const calls = [];
  let last;
  return {
    calls,
    get job() { return last; },
    async begin(opts) {
      calls.push(opts);
      const listeners = new Set();
      let settle;
      last = { repo: opts.repo, state: 'cloning', percent: 0, path: opts.target, error: '', cancelled: false,
        done: new Promise((r) => { settle = r; }),
        onProgress: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        progress(p) { this.percent = p; for (const fn of listeners) fn(this); },
        finish(state, error = '') { if (state === 'done') mkdirSync(opts.target, { recursive: true }); Object.assign(this, { state, error }); settle(this); },
        cancel() { this.cancelled = true; this.finish('failed', 'Stopped.'); } };
      return last;
    },
  };
}

const setup = async (name) => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { EventLog } = await import('../packages/connect/src/events.js');
  const drivers = [];
  const cloner = fakeCloner();
  const make = () => {
    const s = new Sessions({
      events: new EventLog(join(process.env.HELM_DIR, `events-${name}`)),
      procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
      makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.push(d); return d; },
    });
    s.cloner = cloner;
    return s;
  };
  return { make, drivers, cloner };
};
/** Wait until the chat reaches a state; fail after a few seconds. */
async function until(fn, ms = 5000) {
  const stop = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > stop) throw new Error('timed out waiting for the chat');
    await new Promise((r) => setImmediate(r));
  }
}

test('the chat is there at once; a message waits for the repo, then goes to the agent', async () => {
  const { make, drivers, cloner } = await setup('wait');
  const sessions = make();
  const target = join(process.env.HELM_DIR, 'work', 'app');
  const s = await sessions.start({ cwd: target, profileId: 'claudea', clone: { repo: 'me/app', login: 'me' } });
  assert.deepEqual(cloner.calls[0], { repo: 'me/app', target, login: 'me' });
  assert.equal(s.status, 'starting');
  assert.deepEqual(s.clone, { repo: 'me/app', login: 'me', state: 'cloning', percent: 0 });
  assert.equal(drivers.length, 0, 'no agent before the folder is there');
  assert.ok((await sessions.list()).some((x) => x.id === s.id), 'listed like any chat');

  cloner.job.progress(40);
  assert.equal(sessions.get(s.id).clone.percent, 40);

  await sessions.input(s.id, 'what is in here?');
  assert.equal(drivers.length, 0, 'still waiting for the clone');
  await assert.rejects(sessions.sendNow(s.id, sessions.events.tail(s.id).find((e) => e.type === 'turn.start').turnId), /once the repo is cloned/);
  assert.deepEqual(await sessions.discardEmpty(s.id), { ok: true, discarded: false }, 'leaving it keeps it');

  cloner.job.finish('done');
  await until(() => drivers[0]?.sent?.length);
  const after = sessions.get(s.id);
  assert.equal(after.clone.state, 'done');
  assert.equal(after.engineSessionId, 'engine-clone');
  assert.equal(drivers[0].cwd, target, 'the agent runs in the clone');
  assert.deepEqual(drivers[0].sent, ['what is in here?'], 'the waiting message goes in');
  await sessions.stop();
});

test('an unused chat is kept while its clone runs or failed, and goes once the repo is in', async () => {
  const { make, cloner } = await setup('unused');
  const sessions = make();
  const target = join(process.env.HELM_DIR, 'work', 'unused');
  const s = await sessions.start({ cwd: target, profileId: 'claudea', clone: { repo: 'me/unused' } });
  assert.deepEqual(await sessions.discardEmpty(s.id), { ok: true, discarded: false }, 'kept while the clone runs');
  cloner.job.finish('failed', 'No network.');
  await until(() => sessions.get(s.id).clone.state === 'failed');
  assert.deepEqual(await sessions.discardEmpty(s.id), { ok: true, discarded: false }, 'kept to try again');

  await sessions.retryClone(s.id);
  cloner.job.finish('done');
  await until(() => sessions.get(s.id).clone.state === 'done');
  assert.deepEqual(await sessions.discardEmpty(s.id), { ok: true, discarded: true }, 'an unused chat goes once the repo is in');
  assert.throws(() => sessions.get(s.id), /unknown session/);
  assert.ok(existsSync(target), 'the cloned folder stays');
  await sessions.stop();
});

test('a failed clone says why and tries again; deleting the chat stops a clone', async () => {
  const { make, drivers, cloner } = await setup('fail');
  const sessions = make();
  const target = join(process.env.HELM_DIR, 'work', 'site');
  const s = await sessions.start({ cwd: target, profileId: 'claudea', clone: { repo: 'acme/site' } });
  cloner.job.finish('failed', 'GitHub says that repo is not there, or this account cannot see it.');
  await until(() => sessions.get(s.id).clone.state === 'failed' && sessions.get(s.id).status === 'idle');
  assert.equal(sessions.get(s.id).clone.state, 'failed');
  const failed = sessions.get(s.id);
  assert.match(failed.clone.error, /not there/);
  assert.equal(failed.status, 'idle');
  assert.ok((await sessions.recoveryAction(s.id, null, 'Dismiss', failed.clone, failed.updatedAt)).ok);
  assert.equal(failed.clone.dismissed, true);
  assert.equal(cloner.calls.length, 1);

  await sessions.retryClone(s.id);
  assert.equal(failed.clone.dismissed, undefined);
  assert.equal(cloner.calls.at(-1).partialOk, true);
  assert.equal(sessions.get(s.id).clone.state, 'cloning');
  cloner.job.finish('done');
  await until(() => sessions.get(s.id).clone.state === 'done' && drivers.length);
  assert.equal(drivers.length, 1);

  const other = await sessions.start({ cwd: join(process.env.HELM_DIR, 'work', 'big'), profileId: 'claudea', clone: { repo: 'acme/big' } });
  const job = cloner.job;
  await sessions.kill(other.id);
  assert.equal(job.cancelled, true);
  await sessions.stop();
});

test('a restart mid-clone starts the clone again, and a waiting message still goes', async () => {
  const { make, drivers, cloner } = await setup('restart');
  const first = make();
  const target = join(process.env.HELM_DIR, 'work', 'cut');
  const s = await first.start({ cwd: target, profileId: 'claudea', clone: { repo: 'me/cut' } });
  await first.input(s.id, 'look around');
  await first.stop();
  const again = make();
  assert.equal(again.get(s.id).clone.state, 'failed', 'before resume the chat says the clone stopped');
  assert.match(again.get(s.id).clone.error, /restarted/);
  await again.resume();
  await until(() => cloner.calls.length === 2 && again.get(s.id).clone.state === 'cloning');
  assert.deepEqual(cloner.calls.at(-1), { repo: 'me/cut', target, login: undefined, partialOk: true });
  const back = again.get(s.id);
  assert.equal(back.clone.state, 'cloning');
  assert.equal(back.clone.restarted, undefined);
  cloner.job.finish('done');
  await until(() => drivers.at(-1)?.sent?.length);
  assert.equal(again.get(s.id).clone.state, 'done');
  assert.deepEqual(drivers.at(-1).sent, ['look around']);
  await again.stop();
});

test('a clone that cannot start again after a restart says why', async () => {
  const { make, cloner } = await setup('restart-refused');
  const first = make();
  const s = await first.start({ cwd: join(process.env.HELM_DIR, 'work', 'taken'), profileId: 'claudea', clone: { repo: 'me/taken' } });
  await first.stop();
  const again = make();
  cloner.begin = async () => { throw new Error('~/work/taken is already there. Pick another folder.'); };
  await again.resume();
  await until(() => again.get(s.id).clone.state === 'failed' && /could not start/.test(again.get(s.id).clone.error));
  const back = again.get(s.id);
  assert.match(back.clone.error, /could not start the clone again: .*already there/);
  assert.equal(back.status, 'idle');
  await again.stop();
});
