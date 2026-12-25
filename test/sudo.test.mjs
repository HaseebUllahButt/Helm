import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { newId, setFake, setup } from './sudo-fixture.mjs';

// helm sudo: the card, Allow once, Allow for 15 min, Deny, the password,
// and a Helm restart. A fake sudo on PATH stands in for the real one.

/** Read until the request ends, the way helm sudo does. */
async function finish(runs, requestId) {
  let from = 0, out = '', err = '';
  for (;;) {
    const w = await runs.wait({ requestId, from, wait: 5000 });
    for (const c of w.output) { const text = Buffer.from(c.d, 'base64').toString(); if (c.s === 'err') err += text; else out += text; }
    from = w.next;
    if (!['asking', 'running'].includes(w.state)) return { ...w, out, err };
  }
}

test('the card shows, and Allow once runs the command as admin', async (t) => {
  const { sessions, session, runs, cards, events, ask } = await setup(t);
  const asked = await ask('echo "hello from $(pwd)"; echo oops >&2', { reason: 'Install a package' });
  assert.equal(asked.state, 'asking');
  const [card] = cards();
  assert.equal(card.title, 'Run as admin');
  assert.equal(card.kind, 'command');
  assert.equal(card.detail, 'echo "hello from $(pwd)"; echo oops >&2');
  assert.equal(card.reason, 'Install a package. Folder: /tmp');
  assert.deepEqual(card.options.map((o) => [o.id, o.role, o.label]), [
    ['allow', 'allow', 'Allow once'], ['allow-15', 'allow-always', 'Allow for 15 min'], ['deny', 'deny', 'Deny']]);
  assert.equal(card.allowEdit, false);
  assert.equal(sessions.get(session.id).status, 'blocked');

  await sessions.answer(session.id, asked.requestId, { option: 'allow' });
  const result = await finish(runs, asked.requestId);
  assert.equal(result.state, 'done');
  assert.equal(result.exitCode, 0);
  assert.equal(result.out, `hello from ${realpathSync('/tmp')}\n`);
  assert.equal(result.err, 'oops\n');
  assert.equal(cards().length, 0);
  assert.equal(sessions.get(session.id).status, 'working');
  // The chat says what ran as admin; the password is nowhere in it.
  const start = events().find((e) => e.type === 'item.start' && e.id === asked.requestId);
  assert.equal(start.name, 'sudo');
  assert.equal(events().find((e) => e.type === 'item.done' && e.id === asked.requestId).exitCode, 0);
  assert.equal(JSON.stringify(events()).includes('right horse'), false);
});

test('the chat keeps waiting while the card is open, in its list and its log', async (t) => {
  const { sessions, session, driver, ask, events } = await setup(t);
  const asked = await ask('echo hi');
  // The agent's tool still runs, and its CLI says "working" again.
  driver.push('status', { status: 'working' });
  assert.equal(sessions.get(session.id).status, 'blocked');
  assert.equal(events().filter((e) => e.type === 'status').at(-1).status, 'blocked');
  await sessions.answer(session.id, asked.requestId, { option: 'deny' });
  assert.equal(sessions.get(session.id).status, 'working');
  assert.equal(events().filter((e) => e.type === 'status').at(-1).status, 'working');
});

test('Deny with a note: the command does not run, and the note goes to helm sudo, not the chat', async (t) => {
  const { sessions, session, runs, cards, events, ask } = await setup(t);
  const asked = await ask('touch /tmp/never');
  const sent = sessions.history(session.id).events.filter((e) => e.type === 'turn.start').length;
  await sessions.answer(session.id, asked.requestId, { option: 'deny', message: 'Use apt instead.' });
  const result = await finish(runs, asked.requestId);
  assert.equal(result.state, 'denied');
  assert.equal(result.note, 'Use apt instead.');
  assert.equal(cards().length, 0);
  assert.equal(events().filter((e) => e.type === 'turn.start').length, sent);
  assert.equal(events().some((e) => e.type === 'item.start' && e.id === asked.requestId), false);
  // A second answer finds nothing open.
  await assert.rejects(sessions.answer(session.id, asked.requestId, { option: 'allow' }), /no longer open/);
});

test('Allow for 15 min skips the card for that chat, and it ends', async (t) => {
  let clock = Date.now();
  const { sessions, session, runs, cards, ask } = await setup(t, { now: () => clock });
  const first = await ask('echo one');
  await sessions.answer(session.id, first.requestId, { option: 'always' });
  assert.equal((await finish(runs, first.requestId)).out, 'one\n');

  const second = await ask('echo two');
  assert.equal(second.state, 'running');
  assert.equal(cards().length, 0);
  assert.equal((await finish(runs, second.requestId)).out, 'two\n');
  assert.deepEqual(runs.allows().map((a) => a.id), [session.id]);

  // 15 minutes later the card is back.
  clock += 15 * 60_000 + 1;
  const third = await ask('echo three');
  assert.equal(third.state, 'asking');
  await sessions.answer(session.id, third.requestId, { option: 'always' });
  await finish(runs, third.requestId);

  // The owner ends it early.
  await runs.setup({ do: 'stop', sessionId: session.id });
  assert.equal((await ask('echo four')).state, 'asking');
});

test('a wrong saved password says so, and sudo\'s own words stay out', async (t) => {
  const { sessions, session, runs, ask } = await setup(t, { saved: 'old horse' });
  const asked = await ask('echo hi');
  await sessions.answer(session.id, asked.requestId, { option: 'allow' });
  const result = await finish(runs, asked.requestId);
  assert.equal(result.state, 'failed');
  assert.equal(result.message, 'The saved admin password is wrong. Ask the owner to save it again.');
  assert.equal(result.out + result.err, '');
});

test('with no saved password, the card asks for it; Allow waits until it is saved', async (t) => {
  const { sessions, session, runs, cards, ask } = await setup(t, { saved: null });
  const asked = await ask('echo saved');
  assert.equal(asked.state, 'asking');
  const [card] = cards();
  assert.equal(card.passwordNeeded, true);
  assert.equal(card.machine, 'testbox');
  // An answer never carries the password: Allow alone keeps the card open.
  await assert.rejects(sessions.answer(session.id, asked.requestId, { option: 'allow' }),
    (e) => e.deliveryNotSent === true && /Type the admin password of testbox on the card/.test(e.message));
  assert.equal(cards().length, 1);
  // The card saves it with sudo.setup first, as Settings does.
  await assert.rejects(runs.setup({ do: 'save', password: 'old horse' }), /This password is wrong/);
  assert.equal((await runs.setup({ do: 'save', password: 'right horse' })).saved, true);
  await sessions.answer(session.id, asked.requestId, { option: 'allow' });
  const result = await finish(runs, asked.requestId);
  assert.equal(result.out, 'saved\n');
  // The next card does not ask again.
  await ask('echo again');
  assert.equal(cards()[0].passwordNeeded, undefined);
});

test('with no saved password, Deny closes the card and drops its note', async (t) => {
  const { sessions, session, runs, cards, ask, dir } = await setup(t, { saved: null });
  const asked = await ask('echo hi');
  // An owner who types the password as a note: it must not reach the agent.
  await sessions.answer(session.id, asked.requestId, { option: 'deny', message: 'my secret pass' });
  const result = await finish(runs, asked.requestId);
  assert.equal(result.state, 'denied');
  assert.equal(result.note, undefined);
  assert.equal(cards().length, 0);
  assert.equal(readFileSync(join(dir, 'requests.json'), 'utf8').includes('my secret pass'), false);
});

test('a 15-minute allow does not skip the card once the password is forgotten', async (t) => {
  const { sessions, session, runs, cards, ask } = await setup(t);
  const first = await ask('echo one');
  await sessions.answer(session.id, first.requestId, { option: 'always' });
  await finish(runs, first.requestId);
  await runs.setup({ do: 'forget' });
  const second = await ask('echo two');
  assert.equal(second.state, 'asking');
  assert.equal(cards()[0].passwordNeeded, true);
});

test('a machine where sudo needs no password runs with none saved', async (t) => {
  const { sessions, session, runs, ask } = await setup(t, { password: 'nopass', saved: null });
  const asked = await ask('echo free');
  assert.equal(asked.state, 'asking');
  await sessions.answer(session.id, asked.requestId, { option: 'allow' });
  assert.equal((await finish(runs, asked.requestId)).out, 'free\n');
  assert.equal((await runs.status()).needsPassword, false);
});

test('after a restart, the same request id shows the card again; a command that ran is never run again', async (t) => {
  const { sessions, session, make, cards, ask } = await setup(t);
  const asked = await ask('echo again');
  sessions.helmAsks.stop();
  // A new Helm: the old card closes, helm sudo asks again with its id.
  let runs = make();
  assert.equal(cards().length, 0);
  assert.equal(sessions.get(session.id).status, 'working');
  assert.equal((await runs.wait({ requestId: asked.requestId, from: 0, wait: 0 })).state, 'unknown');
  const again = await ask('echo again', { requestId: asked.requestId });
  assert.equal(again.state, 'asking');
  // Asked twice, it is still one card.
  await ask('echo again', { requestId: asked.requestId });
  assert.equal(cards().length, 1);

  // Now it runs, and Helm restarts while it does.
  await sessions.answer(session.id, asked.requestId, { option: 'allow' });
  sessions.helmAsks.stop();
  runs = make();
  const lost = await runs.wait({ requestId: asked.requestId, from: 0, wait: 0 });
  assert.equal(lost.state, 'lost');
  assert.match(lost.message, /Check the result before you run it again/);
  assert.equal((await ask('echo again', { requestId: asked.requestId })).state, 'lost');
});

test('cancel closes the card, and stops a running command', async (t) => {
  const { sessions, session, runs, cards, ask } = await setup(t);
  const asked = await ask('echo never');
  runs.cancel({ requestId: asked.requestId });
  assert.equal(cards().length, 0);
  assert.equal((await finish(runs, asked.requestId)).state, 'cancelled');

  const long = await ask('trap "echo stopped; exit 7" INT; echo started; while :; do sleep 0.05; done');
  await sessions.answer(session.id, long.requestId, { option: 'allow' });
  // Wait for the command to say it started, then stop it.
  let from = 0;
  for (let said = ''; !said.includes('started');) {
    const w = await runs.wait({ requestId: long.requestId, from, wait: 5000 });
    for (const c of w.output) said += Buffer.from(c.d, 'base64');
    from = w.next;
  }
  runs.cancel({ requestId: long.requestId });
  const result = await finish(runs, long.requestId);
  assert.equal(result.state, 'done');
  assert.equal(result.exitCode, 7);
});

test('stopping an admin command stops the steps after it too', async (t) => {
  const { sessions, session, dir } = await setup(t);
  const { AdminRuns, runAsAdmin } = await import('../packages/connect/src/sudo.js');
  // As the real sudo: it stays, and passes a signal to the shell it started only.
  const sudo = join(dir, 'sudo');
  writeFileSync(sudo, `#!${process.execPath}
const args = process.argv.slice(2), at = args.indexOf('--');
const child = require('node:child_process').spawn(args[at < 0 ? args.length - 1 : at + 1], at < 0 ? [] : args.slice(at + 2), { stdio: 'inherit' });
for (const name of ['SIGINT', 'SIGTERM']) process.on(name, () => child.kill(name));
child.on('exit', (code, signal) => process.exit(code ?? 128 + require('node:os').constants.signals[signal]));
`, { mode: 0o755 });
  const runs = new AdminRuns({ sessions, dir, sudo, machineName: () => 'testbox' });
  sessions.helmAsks = runs;
  const go = async (command, stops) => {
    const { requestId } = await runs.ask({ sessionId: session.id, requestId: newId(), command, cwd: dir });
    await sessions.answer(session.id, requestId, { option: 'allow' });
    let from = 0;
    for (let said = ''; !said.includes('ready');) {
      const w = await runs.wait({ requestId, from, wait: 5000 });
      for (const c of w.output) said += Buffer.from(c.d, 'base64');
      from = w.next;
    }
    for (let i = 0; i < stops; i++) assert.equal((await runs.cancel({ requestId })).stopFailed, undefined);
    return finish(runs, requestId);
  };
  const plain = await go('(echo ready; exec sleep 5); echo next step', 1);
  assert.equal(plain.exitCode, 130);
  assert.equal(plain.out.includes('next step'), false);
  // A step in the background ignores Ctrl+C; the second stop ends it.
  const back = await go('(echo ready; sleep 5; echo next step) & wait; echo next step', 2);
  assert.equal(back.out.includes('next step'), false);
  // The time limit of an owner's own action.
  const late = await runAsAdmin('sleep 5; echo next step', { sudo, timeoutMs: 300 });
  assert.equal(late.output, '');
});

test('the owner saves the password only when sudo takes it; it is sealed at rest', async () => {
  setFake('right horse');
  const { saveAdminPassword, AdminPassword, KEY_NAME, SEALED_NAME } = await import('../packages/connect/src/sudo.js');
  const dir = mkdtempSync(join(process.env.HELM_DIR, 'seal-'));
  await assert.rejects(saveAdminPassword(Buffer.from('wrong'), { dir }), /did not accept/);
  assert.equal(existsSync(join(dir, SEALED_NAME)), false);
  await saveAdminPassword(Buffer.from('right horse'), { dir });
  const sealed = readFileSync(join(dir, SEALED_NAME));
  assert.equal(sealed.includes(Buffer.from('right horse')), false);
  assert.equal(statSync(join(dir, SEALED_NAME)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, KEY_NAME)).mode & 0o777, 0o600);
  assert.equal(new AdminPassword(dir).read().toString(), 'right horse');
  new AdminPassword(dir).forget();
  assert.equal(new AdminPassword(dir).saved(), false);
});

test('status never holds the password, and other machines are refused', async (t) => {
  const { runs } = await setup(t);
  const status = await runs.dispatch('sudo.setup', { do: 'status' }, { trusted: true });
  assert.equal(status.saved, true);
  assert.equal(JSON.stringify(status).includes('right horse'), false);
  await assert.rejects(runs.dispatch('sudo.setup', { do: 'forget' }, { trusted: false }), /Only this machine/);
  await assert.rejects(runs.dispatch('sudo.ask', {}, { trusted: false }), /Only this machine/);
});

test('a backup leaves the admin password out', async () => {
  const { createBackup } = await import('../packages/connect/src/backup.js');
  const { AdminPassword } = await import('../packages/connect/src/sudo.js');
  const source = mkdtempSync(join(process.env.HELM_DIR, 'backup-src-'));
  writeFileSync(join(source, 'config.json'), '{}');
  new AdminPassword(join(source, 'sudo')).save(Buffer.from('right horse'));
  const result = createBackup({ source, destination: join(process.env.HELM_DIR, `${newId()}.helmbk`), password: Buffer.alloc(16, 1), offline: true });
  assert.equal(result.files, 1);
});

test('another paired machine cannot answer the card; this machine and the owner\'s devices can', async (t) => {
  const { sessions, session, runs, cards, ask } = await setup(t);
  const { createNetwork, saveNetwork } = await import('@helm/protocol/network');
  const { Daemon } = await import('../packages/connect/src/agent.js');
  const net = createNetwork({ name: 'testbox', port: 8999 });
  const other = 'bbbbbbbbbbbb', phone = 'cccccccccccc';
  net.machines[other] = { id: other, name: 'other', kind: 'pc', endpoints: [], addedAt: 1, updatedAt: 1 };
  net.devices[phone] = { id: phone, label: 'phone', addedAt: 1, updatedAt: 1 };
  saveNetwork(net);
  const daemon = new Daemon({ port: 8999, advertiseLan: false });
  Object.assign(daemon, { sessions, sudo: runs });
  const answers = {
    'session.answer': (requestId, decision, caller) => daemon.dispatch('session.answer', { id: session.id, requestId, decision }, caller),
    'session.answer-deliver': (requestId, decision, caller) => daemon.dispatch('session.answer-deliver', { id: session.id, requestId, decision, actionId: randomBytes(16).toString('hex') }, caller),
  };
  for (const [method, answer] of Object.entries(answers)) {
    const { requestId } = await ask('echo hi');
    for (const caller of [other, undefined, 'dddddddddddd']) {
      await assert.rejects(answer(requestId, { option: 'always' }, caller), /Answer this admin command/, method);
    }
    assert.equal(cards().length, 1);
    await answer(requestId, { option: 'allow' }, method === 'session.answer' ? net.self : phone);
    assert.equal((await finish(runs, requestId)).out, 'hi\n', method);
  }
  assert.deepEqual(runs.allows(), []);
});
