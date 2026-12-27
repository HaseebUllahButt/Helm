import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-auth-home-'));
const { probeAuth, usableProfiles, _resetAuthCache } = await import('../packages/connect/src/auth.js');

const dir = mkdtempSync(join(tmpdir(), 'helm-auth-'));
const cli = (name, body) => {
  const path = join(dir, name);
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

// Signed in only when FAKE_LOGIN is set, or when the wrapper passes profile "1".
const claude = cli('claude', `if [ -n "$FAKE_LOGIN" ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; exit 1; fi`);
const codex = cli('codex', `if [ -n "$FAKE_LOGIN" ]; then echo "Logged in using ChatGPT"; else echo "Not logged in" >&2; exit 1; fi`);
const agyProfile = cli('agy-profile', `if [ "$1" = 1 ]; then printf 'gemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\n'; else echo "Error: Please sign in to view available models."; fi`);
const agy = cli('agy', `echo "Fetching available models..."; echo "Error: Please sign in to view available models. Launch the CLI without arguments to sign in."`);
const slow = cli('slow-codex', 'sleep 5; echo "Logged in"');

const profile = (id, engine, cmd, extra = {}) => ({ id, label: id, engine, cmd, args: [], env: {}, source: 'alias', ...extra });

test('each CLI is asked the way the profile runs it', async () => {
  assert.equal(await probeAuth(profile('c', 'claude', claude, { env: { FAKE_LOGIN: '1' } })), 'authenticated');
  assert.equal(await probeAuth(profile('c0', 'claude', claude)), 'unauthenticated');
  assert.equal(await probeAuth(profile('x', 'codex', codex, { env: { FAKE_LOGIN: '1' } })), 'authenticated');
  assert.equal(await probeAuth(profile('x0', 'codex', codex)), 'unauthenticated');
  assert.equal(await probeAuth(profile('agy', 'agy', agy)), 'unauthenticated');
});

test('a wrapper account is probed through its script and arguments', async () => {
  assert.equal(await probeAuth(profile('a1', 'agy', agyProfile, { args: ['1'], wraps: 'agy' })), 'authenticated');
  assert.equal(await probeAuth(profile('a2', 'agy', agyProfile, { args: ['2'], wraps: 'agy' })), 'unauthenticated');
});

test('engines without a probe, and CLIs that are missing, are unknown', async () => {
  assert.equal(await probeAuth(profile('o', 'opencode', '/bin/true')), 'unknown');
  assert.equal(await probeAuth(profile('gone', 'claude', join(dir, 'nope'))), 'unknown');
});

test('only signed-out profiles are left out of the list', async () => {
  _resetAuthCache();
  const list = await usableProfiles([
    profile('agy', 'agy', agy),
    profile('a1', 'agy', agyProfile, { args: ['1'], wraps: 'agy' }),
    profile('opencode', 'opencode', '/bin/true'),
    profile('shell', 'shell', '/bin/sh'),
  ]);
  assert.deepEqual(list.map((p) => [p.id, p.auth]), [['a1', 'authenticated'], ['opencode', 'unknown'], ['shell', 'unknown']]);
});

test('a slow probe never holds the list up or hides the account', async () => {
  _resetAuthCache();
  const started = Date.now();
  const list = await usableProfiles([profile('slow', 'codex', slow)], { waitMs: 200 });
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(list.map((p) => [p.id, p.auth]), [['slow', 'unknown']]);
});

test('a known answer comes back at once, even when due for a re-check', async () => {
  _resetAuthCache();
  const counter = join(dir, 'slow-count');
  const slowAgy = cli('slow-agy', `echo x >> ${counter}; sleep 2; echo "Please sign in"`);
  const p = profile('slowagy', 'agy', slowAgy);
  const { authStatuses } = await import('../packages/connect/src/auth.js');
  // First sight waits (bounded) and learns the answer.
  assert.equal((await authStatuses([p], { waitMs: 5000 })).get('slowagy'), 'unauthenticated');
  // Known now: a second ask is answered from memory without waiting.
  const started = Date.now();
  assert.equal((await authStatuses([p])).get('slowagy'), 'unauthenticated');
  assert.ok(Date.now() - started < 500);
});

test('a launch retry rechecks a signed-out Claude account after sign-in', async () => {
  const { authStatuses } = await import('../packages/connect/src/auth.js');
  const proof = join(dir, 'login-complete');
  const cmd = cli('claude-login', 'if [ -f "$FAKE_LOGIN_FILE" ]; then echo \'{"loggedIn":true}\'; else echo \'{"loggedIn":false}\'; fi');
  const p = profile('claude-login', 'claude', cmd, { env: { FAKE_LOGIN_FILE: proof } });
  assert.equal((await authStatuses([p])).get(p.id), 'unauthenticated');
  writeFileSync(proof, '');
  assert.equal((await authStatuses([p], { retrySignedOut: true })).get(p.id), 'authenticated');
});

test('while a fresh Claude sign-in check runs the cached sign-out cannot decide a launch', async () => {
  const { authStatuses } = await import('../packages/connect/src/auth.js');
  const gate = join(dir, 'slow-login-ready');
  const cmd = cli('claude-slow-login', 'if [ -e "$FAKE_LOGIN_GATE" ]; then read _ < "$FAKE_LOGIN_GATE"; echo \'{"loggedIn":true}\'; else echo \'{"loggedIn":false}\'; fi');
  const p = profile('claude-slow-login', 'claude', cmd, { env: { FAKE_LOGIN_GATE: gate } });
  assert.equal((await authStatuses([p])).get(p.id), 'unauthenticated');
  // A named pipe keeps the fresh response pending until the test releases it.
  const { execFileSync } = await import('node:child_process');
  execFileSync('mkfifo', [gate]);
  try {
    assert.equal((await authStatuses([p], { retrySignedOut: true, waitMs: 1 })).get(p.id), 'checking');
  } finally { writeFileSync(gate, '\n'); }
  assert.equal((await authStatuses([p], { retrySignedOut: true })).get(p.id), 'authenticated');
});

test("the agy check hands its model list to the picker, so it isn't fetched twice", async () => {
  _resetAuthCache();
  const count = join(dir, 'agy-count');
  const counted = cli('agy-counted', `echo x >> ${count}; printf 'gemini-3.8-flash-high\\tGemini 3.8 Flash (High)\\n'`);
  const p = profile('a9', 'agy', counted, { args: ['9'], wraps: 'agy' });
  assert.equal(await probeAuth(p), 'authenticated');
  const { listModels } = await import('../packages/connect/src/models.js');
  const { readFileSync } = await import('node:fs');
  const models = await listModels('agy', '~/.gemini', {}, { cmd: counted, args: ['9'] });
  // (settings.json in the real ~/.gemini may add custom models; the listed one must be there.)
  assert.ok(models.models.includes('gemini-3.8-flash-high'));
  assert.equal(readFileSync(count, 'utf8').trim().split('\n').length, 1, 'agy ran once, for the check');
});


test('Codex sign-in and sign-out replace the cached answer immediately', async () => {
  _resetAuthCache();
  const home = mkdtempSync(join(dir, 'codex-login-'));
  const file = join(home, 'auth.json');
  const cmd = cli('codex-file-login', 'if [ -f "$CODEX_HOME/auth.json" ]; then echo "Logged in using ChatGPT"; else echo "Not logged in"; exit 1; fi');
  const p = profile('file-login', 'codex', cmd, { env: { CODEX_HOME: home } });
  assert.deepEqual(await usableProfiles([p]), []);
  writeFileSync(file, '{}');
  assert.equal((await usableProfiles([p]))[0]?.auth, 'authenticated');
  rmSync(file);
  assert.deepEqual(await usableProfiles([p]), []);
});

test('a slow fresh sign-out result can decide the next launch', async () => {
  const { authStatuses } = await import('../packages/connect/src/auth.js');
  const { execFileSync } = await import('node:child_process');
  const gate = join(dir, 'signed-out-probe');
  const cmd = cli('claude-confirm-signed-out', 'if [ -e "$GATE" ]; then read _ < "$GATE"; fi; echo \'{"loggedIn":false}\'');
  const p = profile('claude-confirm-signed-out', 'claude', cmd, { env: { GATE: gate } });
  assert.equal((await authStatuses([p])).get(p.id), 'unauthenticated');
  execFileSync('mkfifo', [gate]);
  assert.equal((await authStatuses([p], { retrySignedOut: true, waitMs: 1 })).get(p.id), 'checking');
  writeFileSync(gate, '\n');
  await authStatuses([p], { refresh: true });
  const second = (await authStatuses([p], { retrySignedOut: true, waitMs: 1 })).get(p.id);
  if (second === 'checking') writeFileSync(gate, '\n');
  assert.equal(second, 'unauthenticated');
});

test('a Codex device code belongs only to its requesting device and cannot replace an existing login', async () => {
  const { codexLogin, codexSignIns } = await import('../packages/connect/src/codex-login.js');
  const cmd = cli('device-login', `
if [ "$1" = login ]; then
  if [ -e "$CODEX_HOME/auth.json" ]; then echo "Logged in using ChatGPT"; exit 0; fi
  echo "Not logged in"; exit 1
fi
exec node -e '
require("node:readline").createInterface({input:process.stdin}).on("line", raw => {
  const {id,method,params} = JSON.parse(raw)
  if (id == null) return
  if (method === "account/login/start" && params.type !== "chatgptDeviceCode") process.exit(1)
  const result = method === "account/login/start"
    ? {type:params.type, userCode:"TEST-12345", loginId:"private", verificationUrl:"https://auth.openai.com/codex/device"}
    : {}
  console.log(JSON.stringify({id,result}))
})'`);
  const home = mkdtempSync(join(dir, 'device-'));
  const p = profile('device', 'codex', cmd, { env: { CODEX_HOME: home } });
  const call = (caller, action, id) => codexLogin([p], caller, { profileId: p.id, action, id });
  assert.deepEqual(codexSignIns([p, { ...p, id: 'alias' }], []), [{id: p.id, label: p.label}]);
  const challenge = await call('phone', 'start');
  try {
    assert.equal(challenge.code, 'TEST-12345');
    assert.equal(challenge.loginId, undefined);
    await assert.rejects(call('laptop', 'start'), /Another device/);
    assert.equal((await call('laptop', 'cancel', challenge.id)).state, 'expired');
    assert.deepEqual(await call('phone', 'status', challenge.id), { state: 'waiting' });
  } finally {
    await call('phone', 'cancel', challenge.id);
  }
  writeFileSync(join(home, 'auth.json'), '{}');
  assert.deepEqual(await call('phone', 'start'), { state: 'done' });
  assert.deepEqual(codexSignIns([p], await usableProfiles([p])), []);
});

test('agy eligibility verification failure stays unknown with a verification reason and clears on recovery', async () => {
  _resetAuthCache();
  const { authStatuses, authReasons, probeAuthDetail } = await import('../packages/connect/src/auth.js');
  const flag = join(dir, 'agy-verified');
  const verifyAgy = cli('verify-agy', 'if [ -f "$AGY_VERIFIED" ]; then printf "gemini-helium-high\\tGemini Helium (High)\\n"; else echo "Error: Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue. Please sign in after verification." >&2; exit 1; fi');
  const p = profile('a-verify', 'agy', verifyAgy, { env: { AGY_VERIFIED: flag } });
  assert.deepEqual(await probeAuthDetail(p), { status: 'unknown', reason: 'verification_required' });
  const statuses = await authStatuses([p], { waitMs: 5000 });
  assert.equal(statuses.get(p.id), 'unknown');
  assert.equal(authReasons([p]).get(p.id), 'verification_required');
  const usable = await usableProfiles([p], { waitMs: 5000 });
  assert.deepEqual(usable.map((x) => [x.id, x.auth]), [[p.id, 'unknown']]);
  writeFileSync(flag, '');
  const recovered = await authStatuses([p], { refresh: true, waitMs: 5000 });
  assert.equal(recovered.get(p.id), 'authenticated');
  assert.equal(authReasons([p]).get(p.id), undefined);
});
