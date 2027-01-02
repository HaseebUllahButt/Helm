import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// helm phone: the card, each kind of answer, Refuse, a Helm restart, the
// end of a chat and a time limit. A private Helm folder and one driven chat.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-phone-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1, profiles: [{ id: 'devin', engine: 'devin', cmd: 'devin', source: 'alias' }],
}));

const { Sessions } = await import('../packages/connect/src/sessions.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { PhoneRequests, findCode, messageFor } = await import('../packages/connect/src/phone.js');
const { helmNote } = await import('../packages/protocol/helm-note.js');
const { stripBrief, withReminder } = await import('../packages/protocol/brief.js');
const { joinHelmAsks } = await import('../packages/connect/src/helm-asks.js');

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.status = 'idle'; this.engineSessionId = 'engine-1'; this.pending = new Map(); this.sent = []; }
  push(type, payload) { if (type === 'status') this.status = payload.status; this.emit('event', { type, ...payload }); }
  async start() {}
  async send(text) { this.sent.push(text); this.push('status', { status: 'working' }); this.push('turn.start', { turnId: `t${this.sent.length}`, text }); }
  async answer() {}
  async interrupt() {}
  async kill() { this.push('status', { status: 'exited' }); }
}

let n = 0;
const newId = () => `phone-test${String(++n).padStart(8, '0')}`;

async function setup(t, { now, tell, step } = {}) {
  let driver;
  const sessions = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, `events-${Math.random().toString(36).slice(2)}`)),
    makeDriver: (engine, opts) => (driver = new FakeDriver({ engine, ...opts })),
  });
  const session = await sessions.start({ cwd: '/tmp', profileId: 'devin', title: 'Fix the login' });
  await sessions.input(session.id, 'Work');
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'phone-'));
  const uploads = join(dir, 'uploads');
  const make = () => {
    const phone = new PhoneRequests({ sessions, dir, uploads, envId: () => 'machine-1', stepRetryMs: 1, ...(now ? { now } : {}), ...(tell ? { tell } : {}), ...(step ? { step } : {}) });
    sessions.helmAsks = joinHelmAsks(phone);
    return phone;
  };
  const phone = make();
  t.after(() => { sessions.helmAsks?.stop(); return sessions.stop(); });
  const cards = () => sessions.events.pending(session.id).filter((p) => p.requestId.startsWith('phone-'));
  const ask = (type, extra = {}) => sessions.helmAsks.owners[0].ask({ sessionId: session.id, requestId: extra.requestId ?? newId(), type, ...extra });
  return { sessions, session, phone, make, dir, uploads, cards, ask, driver: () => driver };
}

test('a question shows a card for its chat, and the answer comes back', async (t) => {
  const { sessions, session, phone, cards, ask } = await setup(t);
  const asked = await ask('ask', { question: 'Which plan?', choices: ['Small', 'Big', 'Small'], why: 'I set up billing' });
  assert.equal(asked.state, 'asking');
  const [card] = cards();
  assert.equal(card.kind, 'tool');
  assert.equal(card.tool, 'phone');
  assert.deepEqual(card.phone, { type: 'ask', question: 'Which plan?', choices: ['Small', 'Big'], chat: 'Fix the login', envId: 'machine-1', until: card.phone.until });
  assert.deepEqual(card.options.map((o) => o.role), ['allow', 'deny']);
  assert.deepEqual(phone.list().map((r) => [r.type, r.chat, r.question]), [['ask', 'Fix the login', 'Which plan?']]);

  phone.give({ requestId: asked.requestId, text: 'Big' });
  const done = await phone.wait({ requestId: asked.requestId, wait: 0 });
  assert.deepEqual(done, { requestId: asked.requestId, state: 'answered', answer: { text: 'Big', choice: 2 } });
  assert.equal(cards().length, 0);
  assert.throws(() => phone.give({ requestId: asked.requestId, text: 'Small' }), /no longer open/);
  // Read once: the answer leaves the disk.
  const record = JSON.parse(readFileSync(join(phone.dir, 'requests.json'), 'utf8'))[asked.requestId];
  assert.equal(record.state, 'answered');
  assert.equal('answer' in record, false);
});

test('Refuse from the card or from the waiting box ends the request', async (t) => {
  const { sessions, session, phone, cards, ask } = await setup(t);
  const one = await ask('location', { why: 'Find a shop near you' });
  phone.give({ requestId: one.requestId, refuse: true });
  assert.equal((await phone.wait({ requestId: one.requestId, wait: 0 })).state, 'refused');

  const two = await ask('photo');
  await sessions.answer(session.id, two.requestId, { option: 'deny', message: 'Not now' });
  assert.deepEqual(await phone.wait({ requestId: two.requestId, wait: 0 }), { requestId: two.requestId, state: 'refused', message: 'Not now' });
  // Allow with no data cannot answer a photo.
  const three = await ask('photo');
  await assert.rejects(sessions.answer(session.id, three.requestId, { option: 'allow' }), /on its card/);
  assert.equal(cards().length, 1);
});

test('a location and a code are checked before they go to the agent', async (t) => {
  const { phone, ask } = await setup(t);
  const place = await ask('location');
  assert.throws(() => phone.give({ requestId: place.requestId, latitude: 200, longitude: 1 }), /did not give a location/);
  phone.give({ requestId: place.requestId, latitude: 31.5204, longitude: 74.3587, accuracy: 12.4 });
  assert.deepEqual((await phone.wait({ requestId: place.requestId, wait: 0 })).answer, { latitude: 31.5204, longitude: 74.3587, accuracy: 12 });

  const code = await ask('code', { site: 'GitHub' });
  phone.give({ requestId: code.requestId, code: 'Your GitHub code is 482-913. Do not share it.' });
  assert.deepEqual((await phone.wait({ requestId: code.requestId, wait: 0 })).answer, { code: '482913' });
});

test('findCode takes the code out of a text message', () => {
  assert.equal(findCode('123456'), '123456');
  assert.equal(findCode('G-482913'), 'G-482913');
  assert.equal(findCode('Your verification code is 7731 09. It ends in 10 minutes.'), '773109');
  assert.equal(findCode('Use code AB12CD to sign in'), 'AB12CD');
  assert.equal(findCode('  '), '');
  assert.equal(findCode('G-482913 is your Google verification code.'), 'G-482913');
  assert.equal(findCode('On 12-24-2026 your code is 583920'), '583920');
  assert.equal(findCode('Your OTP for PKR 15000 at Daraz is 482913. Do not share it.'), '482913');
  assert.equal(findCode('<#> 482913 is your code\nH29Q+Fsn4Sr'), '482913');
});

test('a photo comes in pieces and is saved with the chat\'s uploads', async (t) => {
  const { session, phone, uploads, ask } = await setup(t);
  const asked = await ask('photo', { why: 'Show the error on the screen' });
  const bytes = Buffer.from('fake jpeg bytes '.repeat(1000));
  const a = bytes.subarray(0, 6000), b = bytes.subarray(6000);
  assert.throws(() => phone.photo({ requestId: asked.requestId, part: 1, data: b.toString('base64'), mime: 'image/jpeg' }), /lost/);
  assert.throws(() => phone.photo({ requestId: asked.requestId, part: 0, data: a.toString('base64'), mime: 'text/plain' }), /JPEG/);
  phone.photo({ requestId: asked.requestId, part: 0, data: a.toString('base64'), mime: 'image/jpeg' });
  const { path } = phone.photo({ requestId: asked.requestId, part: 1, data: b.toString('base64'), last: true });
  assert.ok(path.startsWith(join(uploads, session.id)));
  assert.match(path, /\.jpg$/);
  assert.deepEqual(readFileSync(path), bytes);
  const done = await phone.wait({ requestId: asked.requestId, wait: 0 });
  assert.deepEqual(done.answer, { path, bytes: statSync(path).size });
});

test('only the owner card approves one unchanged action, even across a restart', async (t) => {
  let now = Date.now();
  const { phone, session, cards, ask, make } = await setup(t, { now: () => now });
  const scope = { question: 'Publish release 3', target: 'Team site', timeoutMinutes: 1 };
  const { requestId } = await ask('approve', scope);
  const reply = { requestId, approved: true, action: scope.question, target: scope.target };
  const owner = { trusted: true, ownerDevice: true };
  assert.equal(cards()[0].phone.target, scope.target);
  await assert.rejects(ask('approve', { ...scope, requestId, target: 'Other site' }), /changed/);
  await assert.rejects(phone.answer(session.id, requestId, { option: 'allow', message: 'yes' }), /card/);
  await assert.rejects(phone.dispatch('phone.give', reply, { trusted: true }), /card/);
  await assert.rejects(phone.dispatch('phone.give', { ...reply, approved: 'true' }, owner), /card/);
  await assert.rejects(phone.dispatch('phone.give', { ...reply, action: 'Publish release 4' }, owner), /changed/);
  await phone.dispatch('phone.give', reply, owner);
  await assert.rejects(phone.dispatch('phone.give', reply, owner), /no longer open/);
  phone.stop();
  const again = make();
  const wait = { requestId, sessionId: session.id, wait: 0 };
  await assert.rejects(again.wait({ requestId, wait: 0 }), /another chat/);
  assert.throws(() => again.cancel({ requestId }), /no longer open/);
  await assert.rejects(again.wait({ ...wait, sessionId: 'another-chat' }), /another chat/);
  const [first, second] = await Promise.all([again.wait(wait), again.wait(wait)]);
  assert.deepEqual(first, { requestId, state: 'answered', answer: { approved: true, action: scope.question, target: scope.target } });
  assert.equal(second.state, 'cancelled');
  const next = await ask('approve', scope);
  await again.dispatch('phone.give', { ...reply, requestId: next.requestId }, owner);
  assert.equal((await again.wait({ ...wait, requestId: next.requestId })).state, 'answered');
  assert.equal((await again.wait({ ...wait, requestId: next.requestId })).state, 'cancelled');
});

test('a restart shows the same card, and the waiting helm phone gets its answer', async (t) => {
  const { session, phone, make, cards, ask } = await setup(t);
  const asked = await ask('code', { site: 'the bank' });
  phone.stop();
  const again = make();
  assert.equal(cards().length, 1);
  assert.equal((await again.ask({ sessionId: session.id, requestId: asked.requestId, type: 'code', site: 'the bank' })).state, 'asking');
  again.give({ requestId: asked.requestId, code: '555123' });
  // An answer given while helm phone was away waits on disk.
  again.stop();
  const third = make();
  assert.deepEqual((await third.wait({ requestId: asked.requestId, wait: 0 })).answer, { code: '555123' });
});

test('a card stays open after the reply and its agent end, and the chat still takes messages', async (t) => {
  const { sessions, session, phone, ask, driver } = await setup(t);
  const row = async () => (await sessions.list()).find((s) => s.id === session.id);
  const { requestId } = await ask('ask', { question: 'Is it done?' });
  driver().push('turn.done', { turnId: 't1', status: 'ok' });
  driver().push('status', { status: 'idle' });
  assert.deepEqual([(await row()).status, (await row()).pending], ['idle', 1]);
  await sessions.input(session.id, 'Go on');
  assert.match(driver().sent.at(-1), /Go on/);
  driver().push('status', { status: 'exited' });
  assert.deepEqual([(await row()).status, (await row()).pending], ['idle', 1]);
  phone.give({ requestId, text: 'Yes' });
  assert.equal((await row()).pending, 0);
});

test('deleting or stopping the chat closes its requests', async (t) => {
  const { sessions, session, phone, ask } = await setup(t);
  const asked = await ask('photo');
  // A Stop counts for requests asked before it: wait for the clock to move on.
  const askedAt = Date.now();
  while (Date.now() <= askedAt) await new Promise((resolve) => setImmediate(resolve));
  await sessions.interrupt(session.id);
  assert.deepEqual(await phone.wait({ requestId: asked.requestId, wait: 0 }), { requestId: asked.requestId, state: 'cancelled', message: 'The owner stopped the chat.' });

  const other = await ask('location');
  await sessions.kill(session.id);
  const w = await phone.wait({ requestId: other.requestId, wait: 0 });
  assert.equal(w.state, 'cancelled');
  assert.equal(w.message, 'The chat ended.');
});

test('the card outlives its command, and the answer reaches the chat one time', async (t) => {
  let clock = Date.now();
  const told = [], fails = [new Error('Helm is restarting.')];
  const tell = async (id, messageId, text) => { if (fails.length) throw fails.pop(); told.push([id, messageId, text]); };
  const { session, phone, make, cards, ask } = await setup(t, { now: () => clock, tell });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const scope = { question: 'Publish release 3', target: 'Team site', timeoutMinutes: 1 };
  const late = await ask('approve', scope), wait = { requestId: late.requestId, sessionId: session.id, wait: 0 };
  clock += 61_000;
  assert.deepEqual(await phone.wait(wait), { requestId: late.requestId, state: 'timeout', kept: true });
  assert.equal(cards().length, 1);
  // The same action asked again keeps the card. Another action gets its own.
  const again = await ask('approve', scope);
  assert.equal(again.requestId, late.requestId);
  assert.notEqual((await ask('approve', { ...scope, target: 'Other site' })).requestId, late.requestId);
  phone.leave({ requestId: late.requestId, sessionId: session.id });
  // The message fails, and Helm restarts before it tries again.
  await phone.dispatch('phone.give', { requestId: late.requestId, approved: true, action: scope.question, target: scope.target }, { trusted: true, ownerDevice: true });
  await settle();
  assert.equal((await phone.wait(wait)).state, 'cancelled', 'no command can use it too');
  phone.stop();
  const next = make();
  await next.sweep(); await settle(); await next.sweep(); await settle();
  assert.equal(told.length, 1);
  assert.match(told[0][2], /approved this exact action, one time[\s\S]*Action: Publish release 3\nTarget: Team site/);
  assert.equal((await next.wait(wait)).state, 'cancelled');

  // A command that still waits reads the answer itself.
  const read = await ask('ask', { question: 'Ready?' });
  next.give({ requestId: read.requestId, text: 'Yes' });
  assert.equal((await next.wait({ requestId: read.requestId, wait: 0 })).answer.text, 'Yes');
  clock += 200_000;
  await next.sweep(); await settle();
  assert.equal(told.length, 1);
});

test('a code sent late never enters the chat, and the owner sees one plain line for each answer', async (t) => {
  let clock = Date.now();
  const told = [], tell = async (id, messageId, text) => { told.push(text); };
  const { session, phone, make, ask } = await setup(t, { now: () => clock, tell });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const { requestId } = await ask('code', { site: 'GitHub' });
  phone.leave({ requestId, sessionId: session.id });
  await phone.dispatch('phone.give', { requestId, code: '482913' }, { trusted: true });
  await settle();
  assert.equal(told.length, 1);
  assert.ok(!told[0].includes('482913') && told[0].includes(`--read ${requestId}`));
  assert.equal(helmNote(told[0]).line, 'You sent the sign-in code for GitHub.');
  // The agent reads it after a restart too, until it is too old to work.
  phone.stop();
  const next = make(), read = { requestId, sessionId: session.id, wait: 0 };
  assert.equal((await next.wait(read)).answer.code, '482913');
  clock += 61 * 60_000; next.sweep();
  assert.equal((await next.wait(read)).answer, undefined);

  const note = (r) => helmNote(withReminder(messageFor({ requestId, state: 'answered', ...r })));
  const step = { tabId: 'x' };
  assert.equal(note({ type: 'browserStep', step, question: 'Sign in ("now")', answer: { ended: 'signed-in' } }).line, 'You finished the browser step.');
  assert.equal(note({ type: 'browserStep', step, question: 'Pay', answer: { ended: 'closed' } }).line, 'You closed the tab.');
  assert.equal(note({ type: 'browserStep', step, question: 'Pay', state: 'refused' }).line, 'You cannot do this step.');
  assert.equal(note({ type: 'approve', answer: { action: 'Publish', target: 'Team site' } }).line, 'You approved this one time: Publish (Team site)');
  assert.deepEqual(note({ type: 'photo', why: 'Show it', answer: { path: '/home/me/.helm/uploads/a/phone-photo-1-ab.jpg' } }), { icon: 'image', line: 'You sent a photo.', photo: 'phone-photo-1-ab.jpg' });
  assert.equal(note({ type: 'location', answer: { latitude: 1, longitude: 2, accuracy: 3 } }).line, 'You sent your location.');
  const long = messageFor({ requestId, state: 'answered', type: 'ask', question: 'Which?', answer: { text: 'Use [this]\n\nand that' } });
  assert.equal(stripBrief(long), long, 'the agent\'s copy keeps the whole answer');
  assert.equal(helmNote(long).line, 'You answered: Use [this]\n\nand that');
  assert.equal(helmNote('[Helm: The build is broken] Fix it'), null);
});

test('a browser step ends from its tab, from a message or from Done, and the same step gives no second notice', async (t) => {
  const calls = [], ends = [], told = [];
  let wake = () => {};
  const step = (method, where, params) => {
    calls.push(method);
    if (method !== 'browser.step') return Promise.resolve({});
    return new Promise((resolve) => { wake = () => resolve({ ended: ends.shift() }); });
  };
  const { sessions, session, cards, ask, phone } = await setup(t, { step, tell: async (id, messageId, text) => { told.push(text); } });
  const tab = { env: 'machine-1', id: 'chat', tabId: 'tab', stepId: '0123456789abcdef' };
  const one = await ask('browserStep', { question: 'Sign in', step: tab });
  assert.equal(cards()[0].quiet, undefined);
  ends.push('signed-in'); wake();
  assert.deepEqual((await phone.wait({ requestId: one.requestId, wait: 1000 })).answer, { ended: 'signed-in' });
  const two = await ask('browserStep', { question: 'Sign in', step: { ...tab, stepId: 'fedcba9876543210' } });
  assert.equal(cards()[0].quiet, true);
  await sessions.input(session.id, 'I am in');
  assert.deepEqual((await phone.wait({ requestId: two.requestId, wait: 0 })).answer, { ended: 'wrote' });
  assert.equal(calls.at(-1), 'browser.handoff', 'the agent has the tab again');
  const three = await ask('browserStep', { question: 'Sign in', step: { ...tab, stepId: '00112233445566aa' } });
  calls.length = 0;
  assert.throws(() => phone.give({ requestId: three.requestId, approved: true }, true), /press Done/);
  assert.equal(cards().length, 1, 'an unknown answer keeps the card');
  phone.leave({ requestId: three.requestId, sessionId: session.id });
  phone.give({ requestId: three.requestId, done: true });
  assert.equal(calls.at(-1), 'browser.handoff', 'the agent has the tab again');
  assert.equal(cards().length, 0);
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(told.length, 1);
  assert.match(told[0], /The owner says the step is done\. Check the page/);
  assert.equal(helmNote(told[0]).line, 'You said the step is done.');
});

test('a request needs a chat, a known kind and a question', async (t) => {
  const { phone } = await setup(t);
  await assert.rejects(phone.ask({ sessionId: 'nope', requestId: newId(), type: 'photo' }), /Helm chat/);
  await assert.rejects(phone.ask({ sessionId: 'x', requestId: newId(), type: 'sms' }), /one of/);
  await assert.rejects(phone.ask({ sessionId: 'x', requestId: 'bad', type: 'photo' }), /request id/);
  await assert.rejects(phone.dispatch('phone.list', {}, { trusted: false }), /owner's devices/);
});

test('the photo and the code are never kept on disk with the answer queue', () => {
  // The app sends them with phone.give and phone.photo, not session.answer.
  const sheet = readFileSync(new URL('../apps/web/src/session/PhoneSheet.tsx', import.meta.url), 'utf8');
  assert.equal(sheet.includes("'session.answer'"), false);
  assert.ok(existsSync(new URL('../apps/web/src/session/phoneShare.ts', import.meta.url)));
});

test('a site check accepts only the site address and cannot be approved on its card', async t => {
  const { phone, ask, cards } = await setup(t);
  const check = { env: 'here', id: 'chat', tabId: 'tab', checkId: 'a'.repeat(32), origin: 'https://example.com' };
  await assert.rejects(ask('browserCheck', { check: { ...check, origin: check.origin + '/private' } }), /original browser/);
  const { requestId } = await ask('browserCheck', { check: { ...check, image: 'private' } });
  assert.deepEqual(cards()[0].phone.check, check);
  assert.throws(() => phone.give({ requestId, approved: true }, true), /on the site/);
  assert.equal((await phone.wait({ requestId, wait: 0 })).state, 'asking');
  phone.give({ requestId, refuse: true });
  assert.equal((await phone.wait({ requestId })).state, 'refused');
});
