import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { baselineTree, checkout } from './support/delivery-baseline.mjs';
import { openUi } from './support/delivery-off-ui.mjs';

function schedule(seed) {
  let state = seed >>> 0 || 0x9e3779b9;
  const pick = count => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) % count;
  };
  const make = (action, fields) => ({ action, ...fields });
  const helper = ['codex', 'claude', 'pi', 'acp'][pick(4)];
  const groups = [
    [make('app send'), make('queue', { queue: true, phone: true }), make('edit queue', { text: 'Edited queued message' }), make('finish')],
    [make('phone send', { phone: true }), make('fail reply'), make('Send again')],
    [make('CLI say'), make('CLI dictate')],
    [make('helper say'), make('CLI reply')],
    [make('helper message', { engine: 'codex' })],
    [make('helper message', { engine: 'claude' })],
    [make('helper message', { engine: 'pi' })],
    [make('helper message', { engine: 'acp' })],
    [make('overlap')],
    [make('busy refusal')],
    [make('rewind refusal'), make('edit draft', { text: 'Edited draft' }), make('send edited draft')],
    [make('rewind picture', { engine: 'claude' })],
    [make('model refusal'), make('Retry')],
    [make('/review refusal'), make('send restored draft')],
    [make('missing folder'), make('lost folder')],
    [make('disconnect', { phone: true })],
    [make('lose reply', { phone: !!pick(2), helper: !!pick(2), engine: helper })],
    [make('helper disconnect')],
    [make('unreadable setting'), make('app send without setting'), make('helper message', { engine: helper }), make('CLI say')],
  ];
  for (let i = groups.length - 1; i > 0; i--) {
    const other = pick(i + 1);
    [groups[i], groups[other]] = [groups[other], groups[i]];
  }
  const steps = groups.flat();
  steps.splice(pick(steps.length + 1), 0, make('restart'));
  return steps;
}

function compare(steps, before, after, folder) {
  const result = [], allowed = new Set();
  let restoredReview = false;
  for (const [index, main] of before.entries()) {
    const branch = after[index];
    const step = steps[index] ?? { action: 'drain' };
    if (step.action === 'send restored draft' && !branch.errors.length &&
        main.writes.some(([, text]) => text === '/review') && isDeepStrictEqual(main.writes, branch.writes)) {
      restoredReview = true;
    }
    for (const field of ['writes', 'lost', 'errors', 'cli', 'settingReads', 'ui']) {
      const a = main[field];
      const b = branch[field];
      if (isDeepStrictEqual(a, b)) continue;
      if (field === 'cli' && ['lost folder', 'CLI say'].includes(step.action) &&
          isDeepStrictEqual(a, [{ code: 0, stdout: ['Sent to Machine 11111111 (codex).'], stderr: [], notices: [] }]) &&
          isDeepStrictEqual(b, [{
            code: 0, stderr: [], notices: [],
            stdout: [`Machine 11111111 (codex)\nThe folder ${folder} is gone. The agent now works in an empty folder.\nHelm took your message.`],
          }])) {
        allowed.add('Tell the CLI user when the chat moved to an empty folder.');
        continue;
      }
      if (field === 'ui' && restoredReview) {
        const failure = a.failures.findIndex(card => card.draft === '/review' && card.error === 'The review was refused.');
        if (failure !== -1) {
          const failures = a.failures.filter((_, j) => j !== failure);
          const button = a.failures[failure].retry ? a.buttons.lastIndexOf('Retry') : -1;
          const buttons = a.buttons.filter((_, j) => j !== button);
          if (isDeepStrictEqual({ ...a, buttons, failures }, b)) {
            allowed.add('Clear the saved /review refusal when the restored draft sends under its original number.');
            continue;
          }
          result.push({ index, field, main: { ...a, buttons, failures }, branch: b });
          continue;
        }
      }
      result.push({ index, field, main: a, branch: b });
    }
  }
  return { result, allowed };
}

test('seeded delivery schedules match main with delivery off', async t => {
  const root = mkdtempSync(join(tmpdir(), 'helm-off-fuzz-'));
  const main = join(root, 'main');
  const state = join(root, 'state');
  baselineTree(t, main);
  t.after(() => rmSync(root, { recursive: true, force: true }));
  delete process.env.CODEX_THREAD_ID;
  delete process.env.CODEX_SESSION_ID;
  delete process.env.HELM_SESSION_ID;
  Object.assign(process.env, { HELM_DIR: state, HELM_DB: join(state, 'hub.sqlite'),
    HELM_SSH_DIR: join(state, 'ssh'), HELM_PROCS_SOCKET: join(state, 'p.sock'),
    HELM_TERMINALS_SOCKET: join(state, 't.sock'), HELM_NATIVE_SOCKET: join(state, 'n.sock'),
    HELM_NO_SERVICE: '1', HELM_NO_SYSTEMD_RUN: '1', HELM_NO_UPDATE: '1',
    XDG_STATE_HOME: join(state, 'xdg-state') });

  const { loadScenario, profiles } = await import('./support/delivery-off-scenario.mjs');
  const [runMain, runBranch, [mainUi, branchUi]] = await Promise.all([
    loadScenario(main, { main: true }), loadScenario(checkout, { main: false }), openUi(t, main, checkout),
  ]);
  const count = Number(process.env.HELM_DELIVERY_RUNS ?? '15');
  const seed = Number(process.env.HELM_DELIVERY_SEED ?? '1');
  assert.ok(Number.isSafeInteger(count) && count > 0, 'Use a positive whole number for HELM_DELIVERY_RUNS.');
  assert.ok(Number.isSafeInteger(seed) && seed >= 0, 'Use a nonnegative whole number for HELM_DELIVERY_SEED.');
  const runs = process.env.HELM_DELIVERY_SEED === undefined ? count : 1;
  const failures = new Map(), allowed = new Set();
  async function run(play, steps) {
    rmSync(state, { recursive: true, force: true });
    mkdirSync(state);
    writeFileSync(join(state, 'config.json'), JSON.stringify({ version: 1, newMessageDelivery: false }));
    const fakeProfiles = Object.entries(profiles).map(([name, engine]) => ({
      id: engine, engine, source: 'custom', cmd: 'fake-' + name,
      env: { CODEX_HOME: join(state, 'codex'), CLAUDE_CONFIG_DIR: join(state, 'claude'), PI_CODING_AGENT_DIR: join(state, 'pi') },
    }));
    // A saved profile prevents discovery of a real, running OpenCode service.
    fakeProfiles.push({ id: 'unused-service', engine: 'opencode2', source: 'custom', cmd: 'unused', disabled: true });
    writeFileSync(join(state, 'profiles.json'), JSON.stringify({ version: 1, profiles: fakeProfiles }));
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_800_000_000_000 });
    try { return await play(steps, state, t.mock.timers); }
    finally { t.mock.timers.reset(); }
  }
  const started = performance.now();
  for (let offset = 0; offset < runs; offset++) {
    const replay = seed + offset;
    const steps = schedule(replay);
    try {
      const before = await run(runMain, steps);
      const after = await run(runBranch, steps);
      const [mainScreen, branchScreen] = await Promise.all([
        mainUi(before.map(item => item.screen)), branchUi(after.map(item => item.screen)),
      ]);
      for (const [index, view] of mainScreen.entries()) before[index].ui = view;
      for (const [index, view] of branchScreen.entries()) after[index].ui = view;
      const compared = compare(steps, before, after, join(state, 'work'));
      for (const reason of compared.allowed) allowed.add(reason);
      for (const { index, field, main, branch } of compared.result) {
        const action = steps[index]?.action ?? 'drain';
        const key = JSON.stringify([action, field,
          ...[main, branch].map(value => JSON.stringify(value)
            .replaceAll(state, '<state>').replaceAll(/Message \d+/g, 'Message N'))]);
        if (failures.has(key)) { failures.get(key).count++; continue; }
        failures.set(key, { count: 1, seed: replay, index, action, field, main, branch, steps });
      }
    } catch (error) {
      t.diagnostic(`Seed ${replay} could not run: ${error.message}`);
      throw new Error(`Seed ${replay}\n${JSON.stringify(steps)}\n${error.stack}`, { cause: error });
    }
  }
  t.diagnostic(`${runs} seeds in ${((performance.now() - started) / 1_000).toFixed(2)} seconds.`);
  for (const reason of allowed) t.diagnostic(`Allowed · ${reason}`);
  const reports = [...failures.values()].map(item => JSON.stringify(item));
  for (const report of reports) t.diagnostic(report);
  assert.equal(failures.size, 0, 'Delivery differs from main. See the seeds and steps above.');
});
