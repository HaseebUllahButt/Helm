import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const repo = resolve(process.env.HELM_PARITY_REPO || '.');
const root = mkdtempSync(join(tmpdir(), 'helm-off-parity-'));
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root, 'hub.sqlite'), HELM_NO_SERVICE: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
const from = file => import(pathToFileURL(join(repo, file)).href);
const connect = file => from(`packages/connect/src/${file}.js`);
const { SessionResume } = await connect('session-resume');
const { EventLog } = await connect('events');
const { InputDelivery } = await connect('input-delivery');
const { MachineInputDelivery } = await connect('machine-input-delivery').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND' || !error.url?.endsWith('/machine-input-delivery.js')) throw error;
  return {};
});

function afterRestart(t, engine, entries) {
  const dir = mkdtempSync(join(root, 'restart-'));
  const chat = { id: 'chat', driver: engine, engine, profileId: engine, status: 'idle' };
  const events = new EventLog(join(dir, 'events'));
  for (const entry of entries) events.append(chat.id, entry);
  let queued = [], unconfirmed = [];
  const sessions = { events, nativeDiscovery: false, procs: { hasProc: () => false },
    get: () => chat, emit() {}, log() {} };
  if (MachineInputDelivery) {
    const router = new MachineInputDelivery(sessions, { dir: join(dir, 'sends') });
    assert.equal(router.enabled, false);
    t.after(() => router.stop());
  }
  const core = { index: new Map([[chat.id, chat]]), drivers: new Map(), delivery: {
    restoreUnconfirmed(_chat, items) { unconfirmed = items; }, pump() {},
  }, deliveryState: { queue: () => queued, restoreQueue(_id, items) { queued = items; } },
  delegation: { processGone() {}, discardConsumedResult() { return false; } }, save() {} };
  return { chat, events, resume: async () => {
    await new SessionResume(sessions, core).resume();
    return { queued: queued.map(item => item.text), unconfirmed, paused: !!chat.queuePaused };
  } };
}

test('OFF restart leaves a completed idle Antigravity send closed', async t => {
  const run = afterRestart(t, 'agy', [
    { type: 'turn.start', turnId: 'local-idle', text: 'Completed work', messageId: '1'.repeat(32), local: true },
    { type: 'turn.start', turnId: 'agy-turn', text: 'Completed work', inputId: 'local-idle', tentative: true },
    { type: 'turn.done', turnId: 'agy-turn', status: 'ok' },
  ]);
  assert.deepEqual(await run.resume(), { queued: [], unconfirmed: [], paused: false });
});

test('OFF restart keeps a finished Codex receipt and releases the next message', async t => {
  const run = afterRestart(t, 'codex', [
    { type: 'turn.start', turnId: 'local-first', text: 'Finished', messageId: '1'.repeat(32), queued: true },
    { type: 'turn.deliver', turnId: 'local-first', clientId: 'codex-turn' },
    { type: 'turn.accept', turnId: 'local-first' },
    { type: 'turn.done', turnId: 'codex-turn', status: 'ok' },
    { type: 'turn.start', turnId: 'local-next', text: 'Next message', messageId: '2'.repeat(32), queued: true },
  ]);
  assert.deepEqual(await run.resume(), { queued: ['Next message'], unconfirmed: [], paused: false });
});
