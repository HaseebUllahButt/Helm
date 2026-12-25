import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// Per-account model prefs: an approved list trims the picker to what the
// owner actually uses, and a default is what a new session starts with.
// Aliases of one login share the entry because the key is the account, not
// the profile.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-model-prefs-'));
process.env.HELM_NO_SERVICE = '1';
process.env.HELM_DB = join(process.env.HELM_DIR, 'hub.sqlite');
process.env.HELM_SSH_DIR = join(process.env.HELM_DIR, 'ssh');
process.env.HELM_PROCS_SOCKET = join(process.env.HELM_DIR, 'procs.sock');
process.env.HELM_TERMINALS_SOCKET = join(process.env.HELM_DIR, 'terminals.sock');
process.env.HELM_NATIVE_SOCKET = join(process.env.HELM_DIR, 'native.sock');
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));

writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [
    { id: 'oc', label: 'opencode', engine: 'opencode', cmd: 'opencode', args: [], env: { XDG_CONFIG_HOME: '~/.config' }, source: 'detected' },
    { id: 'oc-work', label: 'oc work', engine: 'opencode', cmd: 'opencode', args: ['--verbose'], env: { XDG_CONFIG_HOME: '~/.config' }, source: 'alias' },
    { id: 'dv', label: 'Devin', engine: 'devin', cmd: 'devin', args: [], env: { XDG_CONFIG_HOME: '~/.config' }, envFrom: ['DEVIN_TOKEN'], source: 'alias' },
  ],
}));

test('subagent defaults persist per account without changing normal defaults', async t => {
  const { saveSubagentPrefs, subagentPrefs, saveStartPrefs, startPrefs, saveModelPrefs, modelPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const [profile, alias] = await getProfiles();
  const normalModel = modelPrefs(profile), normalStart = startPrefs(profile);
  t.after(() => {
    saveSubagentPrefs(profile, { model: null, effort: null, mode: null });
    saveModelPrefs(profile, normalModel ?? {});
    saveStartPrefs(profile, normalStart ?? {});
  });
  saveModelPrefs(profile, { default: 'normal-model', approved: ['normal-model'] });
  saveStartPrefs(profile, { effort: 'low', mode: 'edit' });
  assert.deepEqual(subagentPrefs(profile), {});
  saveSubagentPrefs(profile, { model: ' helper-model ', effort: 'high', ignored: 'no' });
  assert.deepEqual(subagentPrefs(alias), { model: 'helper-model', effort: 'high' });
  saveSubagentPrefs(alias, { mode: 'ask' });
  assert.deepEqual(subagentPrefs(profile), { model: 'helper-model', effort: 'high', mode: 'ask' });
  assert.equal(modelPrefs(profile).default, 'normal-model');
  assert.deepEqual(startPrefs(profile), { effort: 'low', mode: 'edit' });
  saveSubagentPrefs(profile, { model: null });
  assert.deepEqual(subagentPrefs(profile), { effort: 'high', mode: 'ask' });
  assert.throws(() => saveSubagentPrefs(profile, { mode: 'plan' }), /plan mode is not supported/);
});

class FakeDriver extends EventEmitter {
  static made = [];
  constructor(opts) {
    super();
    Object.assign(this, opts);
    this.status = 'idle';
    this.engineSessionId = opts.engineSessionId ?? 'engine-1';
    this.pending = new Map();
    FakeDriver.made.push(this);
  }
  push(type, payload) {
    if (type === 'status') this.status = payload.status;
    this.emit('event', { type, ...payload });
  }
  async start() { this.started = true; }
  async kill() { this.push('status', { status: 'exited' }); }
}

test('the account key is the login, not the alias', async () => {
  const { accountKey } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const [oc, ocWork, dv] = await getProfiles();
  assert.equal(accountKey(oc), 'opencode|~/.config|');
  assert.equal(accountKey(ocWork), accountKey(oc), 'two aliases, one account');
  assert.equal(accountKey(dv), 'devin|~/.config|DEVIN_TOKEN', 'a different credential is a different account');
});

test('each wrapper-script login is its own account', async () => {
  const { accountKey } = await import('../packages/connect/src/settings.js');
  const wrapper = (id, n) => ({ id, engine: 'agy', cmd: '~/.local/bin/agy-profile', args: [n], env: {}, wraps: 'agy' });
  assert.equal(accountKey(wrapper('a1', '1')), 'agy|~/.local/bin/agy-profile 1|');
  assert.notEqual(accountKey(wrapper('a1', '1')), accountKey(wrapper('a2', '2')));
  assert.equal(accountKey({ id: 'agy', engine: 'agy', cmd: 'agy', args: [], env: {} }), 'agy||', 'plain installs keep their key');
});

test('prefs save, read back, and clear', async () => {
  const { modelPrefs, saveModelPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const [oc, ocWork] = await getProfiles();
  assert.equal(modelPrefs(oc), null);
  saveModelPrefs(oc, { default: 'zen/kimi', approved: ['zen/kimi', 'zen/glm'] });
  assert.deepEqual(modelPrefs(oc), { default: 'zen/kimi', approved: ['zen/kimi', 'zen/glm'] });
  assert.deepEqual(modelPrefs(ocWork), modelPrefs(oc), 'the other alias sees the same prefs');
  saveModelPrefs(ocWork, { default: null, approved: [] });
  assert.equal(modelPrefs(oc), null, 'an empty list and no default stores nothing');
});

test('session defaults are shared by account aliases and can be cleared', async () => {
  const { startPrefs, saveStartPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const [oc, ocWork] = await getProfiles();
  assert.equal(startPrefs(oc), null);
  saveStartPrefs(oc, { effort: ' high ', mode: 'edit', speed: 'fast', ignored: 'nope' });
  assert.deepEqual(startPrefs(ocWork), { effort: 'high', mode: 'edit', speed: 'fast' });
  saveStartPrefs(ocWork, { effort: null, mode: '', speed: 42 });
  assert.equal(startPrefs(oc), null);
});

test('what a phone sends is not trusted to be a model name', async () => {
  const { modelPrefs, saveModelPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const [oc] = await getProfiles();
  // The prefs arrive over the network and are read back on every session
  // start, so anything that is not a name is dropped rather than stored.
  saveModelPrefs(oc, { default: { evil: 1 }, approved: ['zen/kimi', '', null, 42, ' zen/glm ', 'zen/kimi'] });
  assert.deepEqual(modelPrefs(oc), { default: null, approved: ['zen/kimi', 'zen/glm'] });
  saveModelPrefs(oc, { default: null, approved: 'not-a-list' });
  assert.equal(modelPrefs(oc), null);
});

test('a new session starts with the account default; a pick always wins', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { saveModelPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  const [oc, , dv] = await getProfiles();

  saveModelPrefs(oc, { default: 'zen/kimi', approved: ['zen/kimi'] });
  const s1 = await sessions.start({ cwd: '/tmp', profileId: 'oc' });
  assert.equal(s1.model, 'zen/kimi');
  assert.equal(FakeDriver.made.at(-1).model, 'zen/kimi');

  const s2 = await sessions.start({ cwd: '/tmp', profileId: 'oc', model: 'other/model' });
  assert.equal(s2.model, 'other/model', 'an explicit pick beats the default');

  const s3 = await sessions.start({ cwd: '/tmp', profileId: 'dv' });
  assert.equal(s3.model, null, 'an account with no prefs starts as before');

  // A partial list differs from a known sign-in failure.
  for (const engine of ['pi', 'opencode', 'opencode2']) {
    const profile = { ...oc, engine };
    saveModelPrefs(profile, { default: 'zen/new' });
    const catalog = { default: 'other/old', selectableModels: ['other/old'] };
    sessions.launchModels = async () => catalog;
    assert.equal((await sessions.prepareLaunchModel(profile)).model, 'zen/new', engine);
    assert.equal((await sessions.prepareLaunchModel(profile, 'zen/new')).model, 'zen/new', engine);
    catalog.signedOut = ['zen'];
    assert.equal((await sessions.prepareLaunchModel(profile)).model, 'other/old', engine);
    saveModelPrefs(profile, {});
  }
});

test('a new session uses machine-held CLI defaults and starts notifications on', async t => {
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const { saveStartPrefs } = await import('../packages/connect/src/settings.js');
  const { getProfiles } = await import('../packages/connect/src/profiles.js');
  const sessions = new Sessions({ makeDriver: (engine, opts) => new FakeDriver({ engine, ...opts }) });
  t.after(() => sessions.stop());
  const [oc] = await getProfiles();
  saveStartPrefs(oc, { effort: 'high', mode: 'edit', speed: 'fast' });
  assert.throws(() => saveStartPrefs(oc, { mode: 'plan' }), /plan mode is not supported/);

  const inherited = await sessions.start({ cwd: '/tmp', profileId: 'oc' });
  assert.equal(inherited.effort, 'high');
  assert.equal(inherited.mode, 'edit');
  assert.equal(inherited.speed, 'fast');
  assert.equal(inherited.notifyDone, true);
  assert.equal(FakeDriver.made.at(-1).speed, 'fast');

  await assert.rejects(() => sessions.start({ cwd: '/tmp', profileId: 'oc', mode: 'plan' }), /plan mode is not supported/);
  const picked = await sessions.start({ cwd: '/tmp', profileId: 'oc', effort: 'low', mode: 'ask', speed: 'normal' });
  assert.equal(picked.effort, 'low');
  assert.equal(picked.mode, 'ask');
  assert.equal(picked.speed, 'normal');
});

test('a single default change preserves newer choices from another screen', async () => {
  const { saveStartPrefs, startPrefs } = await import('../packages/connect/src/settings.js');
  const profile = { engine: 'codex', cmd: 'codex', env: { CODEX_HOME: '/private-default-test' } };
  saveStartPrefs(profile, { effort: 'low', mode: 'edit' });
  saveStartPrefs(profile, { effort: 'low', mode: 'read', speed: 'fast' });
  saveStartPrefs(profile, { patch: 'effort', effort: 'high', mode: 'edit' });
  assert.deepEqual(startPrefs(profile), { effort: 'high', mode: 'read', speed: 'fast' });
  saveStartPrefs(profile, { patch: 'speed', speed: '' });
  assert.deepEqual(startPrefs(profile), { effort: 'high', mode: 'read' });
  saveStartPrefs(profile, {});
  assert.equal(startPrefs(profile), null);
});

test('a picker change keeps the fields it does not mention and leaves model defaults alone', async () => {
  const { pickerPrefs, savePickerPrefs, saveModelPrefs, modelPrefs, loadSettings } = await import('../packages/connect/src/settings.js');
  savePickerPrefs({ hidden: ['grok||', 'cursor||'] });
  savePickerPrefs({ last: 'codex|~/.codex-personal|' });
  savePickerPrefs({ favs: { codex: ['gpt-6-luna'] } });
  savePickerPrefs({ favs: { claude: ['claude-fable-5-1'] } });
  savePickerPrefs({ agent: 'claude|~/.claude-personal|' });
  savePickerPrefs({ last: 'codex|~/.codex-personal|' });
  assert.deepEqual(pickerPrefs(), {
    hidden: ['grok||', 'cursor||'],
    last: 'codex|~/.codex-personal|',
    agent: 'claude|~/.claude-personal|',
    favs: { codex: ['gpt-6-luna'], claude: ['claude-fable-5-1'] },
  });
  // It is the machine's file, read fresh: what another device sees.
  assert.deepEqual(loadSettings().picker.hidden, ['grok||', 'cursor||']);
  const codex = { engine: 'codex', env: {} };
  saveModelPrefs(codex, { default: 'gpt-6-luna', approved: [] });
  savePickerPrefs({ hidden: ['x'] });
  assert.equal(modelPrefs(codex).default, 'gpt-6-luna');
  assert.deepEqual(loadSettings().picker.hidden, ['x']);
  assert.deepEqual(pickerPrefs().favs.codex, ['gpt-6-luna']);
});

test('a save from a screen that showed an older list keeps what another device changed', async () => {
  const { pickerPrefs, savePickerPrefs, saveModelPrefs, modelPrefs, saveStartPrefs, startPrefs, loadSettings, accountKey } = await import('../packages/connect/src/settings.js');
  const stars = () => pickerPrefs().favs.claude;
  savePickerPrefs({ hidden: ['a'], favs: { claude: ['opus'] } });
  const base = { hidden: ['a'], favs: { claude: ['opus'] } };
  savePickerPrefs({ hidden: ['a', 'b'], favs: { claude: ['opus', 'sonnet'] }, base });
  savePickerPrefs({ hidden: ['c'], favs: { claude: ['haiku'] }, base });
  assert.deepEqual(pickerPrefs().hidden, ['b', 'c'], 'one hid b; the other showed a and hid c');
  assert.deepEqual(stars(), ['sonnet', 'haiku']);
  savePickerPrefs({ favs: { claude: [] }, base: { favs: { claude: ['sonnet', 'haiku'] } } });
  assert.equal(stars(), undefined);

  const account = { engine: 'claude', env: { CLAUDE_CONFIG_DIR: '~/.two-devices' } };
  const shown = { default: 'a', approved: ['a', 'b'] };
  saveModelPrefs(account, shown);
  saveModelPrefs(account, { default: 'c', approved: ['a', 'b', 'c'], base: shown });
  saveModelPrefs(account, { default: 'a', approved: ['a', 'd'], base: shown });
  assert.deepEqual(modelPrefs(account), { default: 'c', approved: ['a', 'c', 'd'] });
  assert.deepEqual(loadSettings().modelWatch[accountKey(account)].hidden, ['b'], 'only a model the owner took off is refused later');
  // An empty list means "offer all": it is a choice of its own, never half of a merge.
  saveModelPrefs(account, { default: null, approved: [], base: { approved: ['a', 'c'] } });
  assert.equal(modelPrefs(account).approved.length, 0);
  saveModelPrefs(account, { approved: ['a'] });
  saveModelPrefs(account, { approved: ['b'], base: { approved: ['a', 'b'] } });
  assert.deepEqual(modelPrefs(account).approved, ['b']);

  saveStartPrefs(account, { effort: 'low', mode: 'read' });
  saveStartPrefs(account, { effort: 'high', mode: 'read', base: { effort: 'low', mode: 'read' } });
  saveStartPrefs(account, { effort: 'low', mode: 'edit', speed: 'fast', base: { effort: 'low', mode: 'read' } });
  assert.deepEqual(startPrefs(account), { effort: 'high', mode: 'edit', speed: 'fast' });
});
