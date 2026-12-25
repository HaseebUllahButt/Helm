import './automation-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { Driver } = await import('../packages/connect/src/drivers/index.js');
const { VIBE_SIGN_IN } = await import('../packages/connect/src/drivers/vibe.js');
const { usageResetAt, recoveryDue, mergeUsageLimits, isUsageLimit, isAccountAuthError } = await import('../packages/connect/src/usage-recovery.js');
const { EventLog } = await import('../packages/connect/src/events.js');
mkdirSync(process.env.HELM_DIR, { recursive: true });
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({ version: 1, profiles: [{ id: 'fake', engine: 'claude', cmd: 'claude', env: { CLAUDE_CONFIG_DIR: process.env.HELM_DIR } }] }));
class Provider extends Driver {
  sent = [];
  images = [];
  constructor(options) { super(options); this.engineSessionId ||= randomUUID(); }
  async start() {}
  async send(text) { if (this.refuse) { const error = this.refuse; this.refuse = null; throw error; } this.sent.push(text); this.turn = randomUUID(); this.push('turn.start', { turnId: this.turn, text }); this.push('status', { status: 'working' }); }
  async sendWithAttachments(text, images) { await this.send(text); this.images.push(images); }
  fail(resetAt) { this.push('turn.done', { turnId: this.turn, status: 'error', error: 'usage limit reached', resetAt }); this.push('status', { status: 'idle' }); }
  async setMode(mode) { this.mode = mode; }
  async interrupt() {}
  async kill() {}
}
function backend(clear = true, options = {}) {
  if (clear) rmSync(join(process.env.HELM_DIR, 'sessions.json'), { force: true });
  const drivers = [];
  const sessions = new Sessions({ events: new EventLog(join(process.env.HELM_DIR, 'events')), nativeDiscovery: false, turnSettleMs: 5,
    makeDriver: (_, options) => { const d = new Provider(options); drivers.push(d); return d; }, ...options });
  return { sessions, drivers };
}
async function until(predicate) { for (let i = 0; i < 50; i++) { if (predicate()) return; await delay(5); } assert.ok(predicate(), 'bounded wait completed'); }
async function limited(f) {
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  await f.sessions.input(s.id, 'Original task');
  const resetAt = Date.now() + 60000; f.drivers.at(-1).fail(resetAt); return { s, resetAt };
}

test('reset inference accepts absolute timestamps, chooses exhausted windows and rejects stale windows', () => {
  const at = Date.parse('2026-10-14T10:00:00Z');
  assert.equal(usageResetAt({ error: 'usage limit|1791975600' }, null, at), Date.parse('2026-10-14T11:00:00Z'));
  assert.equal(usageResetAt({}, { codex: { primary: { usedPercent: 100, windowDurationMins: 300, resetsAt: (at + 60000) / 1000 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: (at + 120000) / 1000 } } }, at), at + 120000);
  assert.equal(usageResetAt({ resetAt: at - 1 }, null, at), null);
  assert.equal(usageResetAt({ error: 'resets 5pm' }, null, at), null);
  assert.equal(isUsageLimit({ error: "You've hit your limit |1234567890" }), true);
  assert.equal(isUsageLimit({ error: "You've hit your 5-hour limit · resets 3:50am (Asia/Karachi)" }), true);
  const windows = mergeUsageLimits(mergeUsageLimits(null, { claude: { rateLimitType: 'seven_day', utilization: 1, resetsAt: (at + 120000) / 1000 } }),
    { claude: { rateLimitType: 'five_hour', utilization: 1, resetsAt: (at + 60000) / 1000 } });
  assert.equal(usageResetAt({}, windows, at), at + 120000);
  assert.equal(usageResetAt({}, { codex: { primary: { usedPercent: 100, windowDurationMins: 300 }, secondary: { usedPercent: 100, windowDurationMins: 10080, resetsAt: at + 120000 } } }, at), null);
  assert.equal(recoveryDue({ driver: 'claude', autoResumeLimited: true, recovery: { kind: 'limited', at, resetAt: at - 1 } }, at), false);
});

test('account sign-in failures match both provider codes and driver messages', () => {
  for (const error of [
    { errorCode: 'authentication_error' }, { errorKind: 'auth_required' }, { errorCode: 401 },
    { error: 'Not logged in · Please run /login' }, { error: 'Refresh failed: HTTP 401' },
    { error: 'No API key found for provider' }, { error: 'Incorrect API key provided' },
    { error: 'Antigravity sign-in failed' }, { error: 'Sign in to Antigravity before starting a chat.' },
    { error: 'Please log in to your account' }, { message: 'Sign-in is required' },
    { error: 'Gemini is signed out in the browser profile "work".' }, new Error(VIBE_SIGN_IN),
  ]) assert.equal(isAccountAuthError(error), true, JSON.stringify(error));
  for (const error of [
    { error: 'Too many requests' }, { error: 'Could not load the sign-in page' },
    { error: 'Sign in button not found' }, { error: 'The model does not exist' },
  ]) assert.equal(isAccountAuthError(error), false, error.error);
});

test('an outside message stopped by a usage limit keeps its safety check when Helm continues', async t => {
  for (const refused of [true, false]) {
    const f = backend(); t.after(() => f.sessions.stop());
    const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake', outsideInput: true });
    const safe = s.mode, d = f.drivers[0], resetAt = Date.now() + 60000;
    f.sessions.setAutoResumeLimited(s.id, true);
    if (refused) d.refuse = Object.assign(new Error('usage limit reached'), { resetAt });
    await f.sessions.input(s.id, 'Outside text', { turnId: 'outside-1', delivery: 'queue', source: 'webhook' }).catch(() => {});
    if (!refused) d.fail(resetAt);
    await until(() => s.recovery?.kind === 'limited');
    const sent = d.sent.length;
    await f.sessions.setMode(s.id, 'bypassPermissions');
    await f.sessions.tickLimitRecovery(resetAt + 1);
    await delay(20);
    assert.equal(d.sent.length, sent);
    assert.match(s.recovery.autoResumeError, /to receive outside messages/);
    await f.sessions.setMode(s.id, safe);
    f.sessions.setAutoResumeLimited(s.id, true);
    await f.sessions.tickLimitRecovery(resetAt + 1);
    await until(() => d.sent.length === sent + 1);
    assert.match(d.sent.at(-1), refused ? /Outside text/ : /Continue the previous task/);
  }
});

test('auto-continuation is opt-in, persists provider reset and resumes once when due', async t => {
  const f = backend(); t.after(() => f.sessions.stop()); const { s, resetAt } = await limited(f);
  assert.equal(s.recovery.resetAt, resetAt);
  f.sessions.flush();
  assert.equal(JSON.parse(readFileSync(join(process.env.HELM_DIR, 'sessions.json'), 'utf8')).sessions[0].recovery.resetAt, resetAt);
  await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 1);
  f.sessions.setAutoResumeLimited(s.id, true);
  await f.sessions.tickLimitRecovery(resetAt - 1); assert.equal(f.drivers[0].sent.length, 1);
  await f.sessions.tickLimitRecovery(resetAt + 1); await until(() => f.drivers[0].sent.length === 2);
  await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 2); assert.equal(s.recovery, undefined);
  const tickets = f.sessions.events.tail(s.id, 0).filter(e => e.type === 'turn.start' && e.turnId.startsWith('local-limit-'));
  assert.equal(tickets.length, 1);
});

test('a provider reply limit without a reset time lets the next message run', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  f.sessions.machineInputDelivery = { enabled: true };
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  await f.sessions.input(s.id, 'First request');
  await f.sessions.input(s.id, 'Next request', { delivery: 'queue' });
  const driver = f.drivers[0];
  const turnId = driver.turn;
  const error = 'Too many requests.';
  driver.push('error', { kind: 'provider-reply', turnId, message: error });
  driver.push('turn.done', { turnId, status: 'error', error, errorKind: 'provider-reply' });
  driver.push('status', { status: 'idle' });
  assert.equal(s.recovery, undefined);
  assert.ok(!s.queuePaused);
  await until(() => driver.sent.length === 2);
  assert.deepEqual(driver.sent, ['First request', 'Next request']);
  assert.ok(f.sessions.events.tail(s.id, 0).some(event => event.kind === 'provider-reply' && event.turnId === turnId));
});

for (const enabled of [false, true]) test(`an expired account key holds waiting messages across restart with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  f.sessions.machineInputDelivery = { enabled };
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  await f.sessions.input(s.id, 'First request');
  await f.sessions.input(s.id, 'Next request', { delivery: 'queue' });
  const driver = f.drivers[0];
  driver.push('turn.done', { turnId: driver.turn, status: 'error', errorKind: 'provider-reply',
    error: '401: {"code":"api_key_expired","message":"This API key has expired."}' });
  driver.push('status', { status: 'idle' });
  assert.equal(s.recovery.errorCode, 'account_auth_required');
  assert.equal(s.queuePaused, true);
  assert.deepEqual(driver.sent, ['First request']);
  f.sessions.events.append(s.id, { type: 'turn.start', local: true, turnId: 'local-left-open', text: 'A local send stopped before reaching the agent' });
  await f.sessions.stop();

  const restarted = backend(false); t.after(() => restarted.sessions.stop());
  restarted.sessions.machineInputDelivery = { enabled };
  await restarted.sessions.resume();
  assert.equal(restarted.sessions.get(s.id).recovery.errorCode, 'account_auth_required');
  assert.equal(restarted.sessions.get(s.id).queuePaused, true);
  await restarted.sessions.recover(s.id);
  await until(() => restarted.drivers[0]?.sent.length === 1);
  assert.deepEqual(restarted.drivers[0].sent, ['Next request']);
});

for (const enabled of [false, true]) test(`reconnecting preserves the sign-in hold with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const f = backend();
  f.sessions.machineInputDelivery = { enabled };
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  await f.sessions.input(s.id, 'First request');
  await f.sessions.input(s.id, 'Next request', { delivery: 'queue', turnId: 'local-next' });
  const [driver] = f.drivers;
  driver.push('turn.done', { turnId: driver.turn, status: 'error', error: '401 Unauthorized' });
  driver.push('status', { status: 'idle' });
  await f.sessions.stop();

  let reachable = false;
  const restored = [];
  const restarted = backend(false, {
    procHost: Object.assign(new EventEmitter(), { hasProc: id => id === s.id, detach() {} }),
    makeDriver: (_, options) => {
      const agent = new Provider(options);
      agent.start = async () => { if (!reachable) throw new Error('The agent did not answer.'); };
      restored.push(agent);
      return agent;
    },
  });
  t.after(() => restarted.sessions.stop());
  restarted.sessions.machineInputDelivery = { enabled };
  await restarted.sessions.resume();
  await assert.rejects(restarted.sessions.sendNow(s.id, 'local-next'), /reconnect/);
  reachable = true;
  assert.deepEqual(await restarted.sessions.recover(s.id), { ok: true });
  assert.equal(restarted.sessions.get(s.id).recovery.errorCode, 'account_auth_required');
  assert.deepEqual(restored.at(-1).sent, []);
  await restarted.sessions.recover(s.id);
  await until(() => restored.at(-1).sent.length === 1);
  assert.deepEqual(restored.at(-1).sent, ['Next request']);
});

for (const enabled of [false, true]) test(`signed-out replies and start refusals hold the next message with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  f.sessions.machineInputDelivery = { enabled };
  const web = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  const driver = f.drivers.at(-1);
  await f.sessions.input(web.id, 'First question');
  await f.sessions.input(web.id, 'Second question', { delivery: 'queue' });
  driver.push('turn.done', { turnId: driver.turn, status: 'error', error: 'Gemini is signed out in the browser profile "work".' });
  driver.push('status', { status: 'idle' });
  assert.equal(web.recovery.errorCode, 'account_auth_required');
  assert.deepEqual(driver.sent, ['First question']);

  const vibe = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  const next = f.drivers.at(-1);
  await f.sessions.input(vibe.id, 'First task');
  await f.sessions.input(vibe.id, 'Refused task', { delivery: 'queue' });
  await f.sessions.input(vibe.id, 'Waiting task', { delivery: 'queue' });
  next.refuse = Object.assign(new Error(VIBE_SIGN_IN), { deliveryNotSent: true });
  next.push('turn.done', { turnId: next.turn, status: 'ok' });
  next.push('status', { status: 'idle' });
  await until(() => vibe.queuePaused);
  assert.equal(vibe.recovery.errorCode, 'account_auth_required');
  assert.deepEqual(next.sent, ['First task']);
});

for (const enabled of [false, true]) test(`Send and Send now preserve a sign-in hold with delivery ${enabled ? 'on' : 'off'}`, async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  f.sessions.machineInputDelivery = { enabled };
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  const driver = f.drivers[0];
  await f.sessions.input(s.id, 'First task');
  await f.sessions.input(s.id, 'Waiting task', { delivery: 'queue', turnId: 'local-waiting' });
  driver.push('turn.done', { turnId: driver.turn, status: 'error', error: '401 Unauthorized' });
  driver.push('status', { status: 'idle' });
  const hold = s.recovery;
  await assert.rejects(f.sessions.sendNow(s.id, 'local-waiting'), /sign in.*Resume/i);
  driver.canRunWhileBusy = text => text === '/status';
  await f.sessions.input(s.id, '/status', { delivery: 'steer' });
  await f.sessions.input(s.id, 'New task');
  assert.equal(s.recovery, hold);
  assert.deepEqual(driver.sent, ['First task']);
  await f.sessions.recover(s.id);
  await until(() => driver.sent.length === 2);
  assert.deepEqual(driver.sent, ['First task', 'Waiting task']);
});

test('manual resume sends the refused request before waiting messages, once', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  f.drivers[0].refuse = new Error('Free usage limit reached');
  await assert.rejects(f.sessions.input(s.id, 'The original request'), /usage limit/);
  await f.sessions.input(s.id, 'Later request', { source: 'schedule', delivery: 'queue' });
  await Promise.all([f.sessions.recover(s.id), f.sessions.recover(s.id)]);
  await until(() => f.drivers[0].sent.length === 1);
  assert.deepEqual(f.drivers[0].sent, ['The original request']);
  f.drivers[0].push('turn.done', { turnId: f.drivers[0].turn, status: 'ok' });
  f.drivers[0].push('status', { status: 'idle' });
  await until(() => f.drivers[0].sent.length === 2);
  assert.deepEqual(f.drivers[0].sent, ['The original request', 'Later request']);
});

test('a queued send refused before launch waits for the folder and keeps its place', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  f.sessions.machineInputDelivery = { enabled: true };
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  await f.sessions.input(s.id, 'First request');
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';
  const original = { filename: 'original.png', mime: 'image/png', data: png };
  const replacement = { ...original, filename: 'replacement.png' };
  await f.sessions.input(s.id, 'Wait for its folder', { delivery: 'queue', attachments: [original] });
  const ticket = f.sessions.events.tail(s.id, 0).find(e => e.type === 'turn.start' && e.text === 'Wait for its folder');
  f.sessions.editQueued(s.id, ticket.turnId, 'Edit the picture', [replacement]);
  f.sessions.editQueued(s.id, ticket.turnId, 'Use the current picture');
  await f.sessions.input(s.id, 'Last request', { delivery: 'queue' });
  f.drivers[0].refuse = Object.assign(new Error('the folder /tmp/project does not exist on this machine'),
    { code: 'chat_folder_missing', deliveryNotSent: true });
  f.drivers[0].push('turn.done', { turnId: f.drivers[0].turn, status: 'ok' });
  f.drivers[0].push('status', { status: 'idle' });
  await until(() => !!s.recovery?.retryTurnId);
  assert.equal(s.queuePaused, true);
  assert.deepEqual(f.drivers[0].sent, ['First request']);
  await f.sessions.recoveryAction(s.id, { ...s.recovery }, 'Retry');
  await until(() => f.drivers[0].sent.length === 2);
  assert.deepEqual(f.drivers[0].sent, ['First request', 'Use the current picture']);
  assert.deepEqual(f.drivers[0].images, [[replacement]]);
  f.drivers[0].push('turn.done', { turnId: f.drivers[0].turn, status: 'ok' });
  f.drivers[0].push('status', { status: 'idle' });
  await until(() => f.drivers[0].sent.length === 3);
  assert.equal(f.drivers[0].sent[2], 'Last request');
});

test('a stale Check connection does not send a continuation or clear a new warning', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  assert.deepEqual(await f.sessions.recover(s.id, { recoveryAt: 1, reconnect: true }), { skipped: true });
  assert.deepEqual(f.drivers[0].sent, []);
  s.recovery = { kind: 'error', message: 'Provider failed', at: 2 };
  assert.deepEqual(await f.sessions.recover(s.id, { recoveryAt: 1, reconnect: true }), { skipped: true });
  assert.deepEqual(await f.sessions.recoveryAction(s.id, { ...s.recovery, message: 'Old failure' }, 'Resume'), { skipped: true });
  assert.deepEqual(f.drivers[0].sent, []);
  assert.equal(s.recovery.at, 2);
});

test('continuing after an unconfirmed send does not send a new prompt', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  s.queuePaused = true;
  s.recovery = { kind: 'error', at: Date.now(), message: 'Helm could not confirm delivery.', deliveryUncertain: true };
  assert.deepEqual(await f.sessions.recoveryAction(s.id, s.recovery, 'Check'), { confirmed: false });
  assert.deepEqual(await f.sessions.recoveryAction(s.id, s.recovery, 'Retry'), { skipped: true });
  assert.equal(s.queuePaused, true);
  assert.equal(s.recovery.deliveryUncertain, true);
  assert.deepEqual(await f.sessions.recoveryAction(s.id, { ...s.recovery, at: 1 }, 'Dismiss'), { skipped: true });
  assert.equal(s.recovery.dismissed, undefined);
  assert.ok((await f.sessions.recoveryAction(s.id, { ...s.recovery }, 'Dismiss')).ok);
  assert.equal(s.recovery.dismissed, true);
  assert.equal(s.queuePaused, true);
  await f.sessions.recover(s.id);
  assert.deepEqual(f.drivers[0].sent, []);
  assert.equal(s.queuePaused, false);
  assert.equal(s.recovery, undefined);
});

test('working, blocked, pending approvals, archive and stop prevent automatic continuation', async t => {
  const f = backend(); t.after(() => f.sessions.stop()); const { s, resetAt } = await limited(f); f.sessions.setAutoResumeLimited(s.id, true);
  for (const status of ['working', 'blocked', 'starting']) { s.status = status; await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 1); }
  s.status = 'idle'; f.sessions.events.append(s.id, { type: 'permission.request', requestId: 'ask', kind: 'command' });
  assert.equal(f.sessions.canReturnTask(s.id), false); await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 1);
  f.sessions.events.append(s.id, { type: 'permission.resolved', requestId: 'ask' });
  f.sessions.archive(s.id); await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 1);
  f.sessions.archive(s.id, false); await f.sessions.tickLimitRecovery(resetAt + 1); assert.equal(f.drivers[0].sent.length, 1);
  await f.sessions.interrupt(s.id); await f.sessions.tickLimitRecovery(resetAt + 1);
  assert.equal(f.drivers[0].sent.length, 1); assert.equal(s.recovery.kind, 'interrupted');
});

test('restart restores reset choice and queued work resumes without adding an extra prompt', async t => {
  let f = backend(); const { s, resetAt } = await limited(f); f.sessions.setAutoResumeLimited(s.id, true);
  await f.sessions.input(s.id, 'Queued request', { turnId: 'local-queued-work', source: 'schedule', delivery: 'queue' });
  assert.equal(f.drivers[0].sent.length, 1); await f.sessions.stop();
  f = backend(false); t.after(() => f.sessions.stop());
  await f.sessions.resume(); assert.equal(f.sessions.get(s.id).recovery.resetAt, resetAt);
  await f.sessions.tickLimitRecovery(resetAt + 1); await until(() => f.drivers.some(d => d.sent.length));
  assert.equal(f.drivers[0].sent[0], 'Queued request');
  assert.equal(f.sessions.events.tail(s.id, 0).filter(e => e.type === 'turn.start' && e.turnId.startsWith('local-limit-')).length, 0);
});

test('disabling during continuation staging withdraws its ticket; fresh-thread identity survives restart', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const { MachineInputDelivery } = await import('../packages/connect/src/machine-input-delivery.js');
  const delivery = new MachineInputDelivery(f.sessions, { dir: join(process.env.HELM_DIR, 'continuation-sends') });
  t.after(() => delivery.stop());
  assert.equal(delivery.enabled, false);
  const { s, resetAt } = await limited(f); f.sessions.setAutoResumeLimited(s.id, true);
  const input = f.sessions.input.bind(f.sessions); let release;
  f.sessions.input = async (...args) => { await input(...args); await new Promise(resolve => { release = resolve; }); };
  const pending = f.sessions.tickLimitRecovery(resetAt + 1); await until(() => !!release);
  f.sessions.setAutoResumeLimited(s.id, false); release(); await pending;
  assert.equal(f.drivers[0].sent.length, 1); assert.equal(s.recovery.kind, 'limited');
  assert.equal(f.sessions.events.turnState(s.id, f.sessions.events.tail(s.id, 0).find(e => e.turnId?.startsWith('local-limit-')).turnId), 'removed');
  f.sessions.input = input;
  const child = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake', originAutomationId: 'local-schedule-durable' });
  assert.equal((await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake', originAutomationId: 'local-schedule-durable' })).id, child.id);
  assert.equal(f.sessions.findAutomationSession('local-schedule-durable').id, child.id);
  f.sessions.flush();
  assert.equal(JSON.parse(readFileSync(join(process.env.HELM_DIR, 'sessions.json'), 'utf8')).sessions.find(r => r.id === child.id).originAutomationId, 'local-schedule-durable');
});

test('a pre-delivery limit refusal retries the original request before queued follow-ups', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' });
  f.sessions.setAutoResumeLimited(s.id, true);
  const resetAt = Date.now() + 60000;
  f.drivers[0].refuse = Object.assign(new Error('Codex usage limit reached'), { resetAt });
  await assert.rejects(f.sessions.input(s.id, 'The original refused request'), /usage limit/);
  assert.equal(s.recovery.resetAt, resetAt); assert.ok(s.recovery.retryTurnId);
  await f.sessions.input(s.id, 'Later request', { turnId: 'local-after-refusal', source: 'schedule', delivery: 'queue' });
  await f.sessions.tickLimitRecovery(resetAt + 1); await until(() => f.drivers[0].sent.length === 1);
  assert.equal(f.drivers[0].sent[0], 'The original refused request');
  f.drivers[0].push('turn.done', { turnId: f.drivers[0].turn, status: 'ok' }); f.drivers[0].push('status', { status: 'idle' });
  await until(() => f.drivers[0].sent.length === 2); assert.equal(f.drivers[0].sent[1], 'Later request');
});

test('a new message after a usage limit goes behind the messages that already wait', async t => {
  const f = backend(); t.after(() => f.sessions.stop());
  const s = await f.sessions.start({ cwd: process.env.HELM_DIR, profileId: 'fake' }), d = f.drivers[0];
  await f.sessions.input(s.id, 'First'); await f.sessions.input(s.id, 'Older', { delivery: 'queue' });
  d.fail(Date.now() + 60000); await until(() => s.recovery?.kind === 'limited');
  await f.sessions.input(s.id, 'Newer'); await until(() => d.sent.length === 2);
  d.push('turn.done', { turnId: d.turn, status: 'ok' }); d.push('status', { status: 'idle' });
  await until(() => d.sent.length === 3);
  assert.deepEqual(d.sent, ['First', 'Older', 'Newer']);
});
