import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, watch, symlinkSync, readlinkSync, utimesSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const oldDependency = "module.exports = 'old dependency';\n";
const root = mkdtempSync(join(tmpdir(), 'helm-update-recovery-'));
process.env.HELM_DIR = join(root, 'state');
mkdirSync(process.env.HELM_DIR);
const { selfUpdate, syncFromBundle, makeBundle, rebuildIfCommitted, rebuildStaleApp, watchRelease } = await import('../packages/connect/src/update.js');
const moduleUrl = new URL('../packages/connect/src/update.js', import.meta.url).href;
const git = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: 'pipe' }).trim();
const put = (dir, file, text) => { mkdirSync(join(dir, file, '..'), { recursive: true }); writeFileSync(join(dir, file), text); };
test.after(() => {
  try { assertOnlyCheckpoint(); }
  finally { rmSync(root, { recursive: true, force: true }); }
});

function assertOnlyCheckpoint() {
  const file = join(process.env.HELM_DIR, 'previous-release.json');
  const checkpoint = existsSync(file) ? JSON.parse(readFileSync(file)) : null;
  const entries = readdirSync(process.env.HELM_DIR);
  if (entries.includes('helm-node')) assert.equal(readlinkSync(join(process.env.HELM_DIR, 'helm-node')), process.execPath);
  assert.deepEqual(entries.filter(file => file !== 'helm-node').sort(), checkpoint
    ? [checkpoint.artifacts.id, 'previous-release.json'].sort() : [], 'keep one previous release, with no pending update');
}

function fixture(t) {
  const dir = mkdtempSync(join(root, 'case-'));
  const remote = join(dir, 'remote'), installed = join(dir, 'installed'), bin = join(dir, 'bin');
  mkdirSync(bin);
  git(dir, 'init', '-qb', 'main', remote);
  git(remote, 'config', 'user.email', 'test@example.invalid');
  git(remote, 'config', 'user.name', 'test');
  put(remote, '.gitignore', 'node_modules/\ndist/\n*.node\n');
  put(remote, 'v', 'old source');
  put(remote, 'package-lock.json', '{}');
  put(remote, 'apps/web/package.json', '{"name":"@helm/web"}');
  git(remote, 'add', '.'); git(remote, 'commit', '-qm', 'old');
  git(dir, 'clone', '-q', remote, installed);
  const previous = git(installed, 'rev-parse', 'HEAD');
  put(installed, 'node_modules/old/index.js', oldDependency);
  mkdirSync(join(installed, 'node_modules/.bin'));
  symlinkSync('../old/index.js', join(installed, 'node_modules/.bin/old'));
  put(installed, 'apps/web/node_modules/nested/index.js', 'old nested dependency');
  put(installed, 'apps/web/dist/index.html', 'old app');
  put(installed, 'apps/web/dist/assets/old.js', 'old asset');
  put(remote, 'v', 'new source'); put(remote, 'package-lock.json', '{"changed":true}');
  git(remote, 'add', '.'); git(remote, 'commit', '-qm', 'new');
  const target = git(remote, 'rev-parse', 'HEAD');
  const previousPath = process.env.PATH;
  process.env.PATH = `${bin}:${previousPath}`;
  t.after(() => { process.env.PATH = previousPath; });
  const npm = body => {
    writeFileSync(join(bin, 'npm'), `#!${process.execPath}\nconst fs = require('node:fs');\n${body}\n`);
    chmodSync(join(bin, 'npm'), 0o755);
  };
  return { installed, remote, previous, target, npm };
}

function assertRestored(dir) {
  assert.equal(readFileSync(join(dir, 'node_modules/old/index.js'), 'utf8'), oldDependency);
  assert.equal(readlinkSync(join(dir, 'node_modules/.bin/old')), '../old/index.js');
  assert.equal(readFileSync(join(dir, 'apps/web/node_modules/nested/index.js'), 'utf8'), 'old nested dependency');
  assert.equal(readFileSync(join(dir, 'apps/web/dist/index.html'), 'utf8'), 'old app');
  assert.equal(readFileSync(join(dir, 'apps/web/dist/assets/old.js'), 'utf8'), 'old asset');
  assert.equal(existsSync(join(dir, 'node_modules/partial')), false);
  assert.equal(existsSync(join(dir, 'apps/web/dist/assets/partial.js')), false);
}
const damage = `
fs.rmSync('node_modules', {recursive:true,force:true});
fs.mkdirSync('node_modules/partial', {recursive:true});
fs.rmSync('apps/web/node_modules', {recursive:true,force:true});
fs.rmSync('apps/web/dist', {recursive:true,force:true});
fs.mkdirSync('apps/web/dist/assets', {recursive:true});
fs.writeFileSync('apps/web/dist/index.html', 'broken app');
fs.writeFileSync('apps/web/dist/assets/partial.js', 'partial');
`;

test('a failed install restores installed dependencies and app files', async t => {
  const f = fixture(t);
  mkdirSync(join(f.installed, 'apps/.cache')); // A hidden folder must not block the restore.
  f.npm(`${damage}\nprocess.exit(1);`);
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /Command failed/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  assertRestored(f.installed);
  assert.equal(existsSync(join(process.env.HELM_DIR, 'update-state.json')), false);
});

test('a failed bundle build restores app files and dependencies', async t => {
  const f = fixture(t);
  const { bundle } = await makeBundle({}, f.remote);
  f.npm(`if (process.argv.includes('ci')) { ${damage} } else process.exit(1);`);
  await assert.rejects(syncFromBundle(bundle, f.installed, { restart: false }), /Command failed/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  assertRestored(f.installed);
});

test('a failed build preserves edits made while the update runs', async t => {
  const f = fixture(t);
  f.npm(`if (process.argv.includes('ci')) { ${damage} } else { fs.writeFileSync(${JSON.stringify(join(f.installed, 'v'))}, 'owner edit'); process.exit(1); }`);
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /Command failed/);
  assert.equal(readFileSync(join(f.installed, 'v'), 'utf8'), 'owner edit');
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  assertRestored(f.installed);
});

test('a failed rebuild keeps the owner commit and restores the installed app', async t => {
  const f = fixture(t);
  git(f.installed, 'fetch', '-q', 'origin'); git(f.installed, 'reset', '--hard', '-q', f.target);
  f.npm(`if (process.argv.includes('ci')) { ${damage} } else process.exit(1);`);
  await assert.rejects(rebuildIfCommitted(f.previous, f.installed, { restart: false }), /Command failed/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.target);
  assertRestored(f.installed);
});

test('a failed stale app build restores the served app', async t => {
  const f = fixture(t);
  put(f.installed, 'apps/web/dist/build.json', JSON.stringify({ commit: f.target }));
  await assert.rejects(rebuildStaleApp(f.previous, f.installed, { build: async () => {
    rmSync(join(f.installed, 'apps/web/dist'), { recursive: true });
    throw Error('failed stale build');
  } }), /failed stale build/);
  assertRestored(f.installed);
});

test('an interrupted install restores files before a failed retry can fetch', async t => {
  const f = fixture(t);
  // npm kills only its private updater after it damages the installed files.
  f.npm(`${damage}\nfs.writeFileSync(${JSON.stringify(join(f.installed, 'damaged'))}, 'ready');\nprocess.kill(process.ppid, 'SIGKILL');`);
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `const { selfUpdate } = await import(${JSON.stringify(moduleUrl)}); await selfUpdate(${JSON.stringify(f.installed)}, {restart:false});`],
    { env: process.env, stdio: 'pipe' });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, null); assert.equal(signal, 'SIGKILL');
  assert.equal(existsSync(join(f.installed, 'damaged')), true);
  rmSync(join(f.installed, 'damaged'));
  git(f.installed, 'remote', 'set-url', 'origin', join(root, 'missing-remote'));
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /fetch/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  assertRestored(f.installed);
});

test('a successful retry keeps the new app and one previous release', async t => {
  const f = fixture(t);
  f.npm(`${damage}\nprocess.exit(1);`);
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /Command failed/);
  f.npm(`${damage}\nfs.writeFileSync('apps/web/dist/index.html', 'new app');`);
  assert.equal((await selfUpdate(f.installed, { restart: false })).updated, true);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.target);
  assert.equal(readFileSync(join(f.installed, 'apps/web/dist/index.html'), 'utf8'), 'new app');
  assertOnlyCheckpoint();
});

test('an update removes old copies that an interrupted update left unnamed', async t => {
  const f = fixture(t);
  const old = join(process.env.HELM_DIR, 'update-backup-00000000-0000-4000-8000-000000000001');
  const fresh = join(process.env.HELM_DIR, 'update-backup-00000000-0000-4000-8000-000000000002');
  put(old, '0/index.html', 'old app');
  put(fresh, '0/index.html', 'installer copy');
  const hours = (Date.now() - 2 * 60 * 60_000) / 1000;
  utimesSync(old, hours, hours);
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  f.npm(`fs.mkdirSync('apps/web/dist', { recursive: true });\nfs.writeFileSync('apps/web/dist/index.html', 'new app');`);
  assert.equal((await selfUpdate(f.installed, { restart: false })).updated, true);
  assert.equal(existsSync(old), false, 'an old unnamed copy goes');
  assert.equal(existsSync(fresh), true, 'a copy still being named stays');
});

test('a failed first install removes incomplete files that had no previous copy', async t => {
  const f = fixture(t);
  for (const file of ['node_modules', 'apps/web/node_modules', 'apps/web/dist']) {
    rmSync(join(f.installed, file), { recursive: true });
  }
  f.npm(`${damage}\nprocess.exit(1);`);
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /Command failed/);
  for (const file of ['node_modules', 'apps/web/node_modules', 'apps/web/dist']) {
    assert.equal(existsSync(join(f.installed, file)), false);
  }
});

test('an interrupted owner build retries even when its commit is already running', async t => {
  const f = fixture(t);
  git(f.installed, 'fetch', '-q', 'origin'); git(f.installed, 'reset', '--hard', '-q', f.target);
  f.npm(`${damage}\nprocess.kill(process.ppid, 'SIGKILL');`);
  const child = spawn(process.execPath, ['--input-type=module', '-e',
    `const { rebuildIfCommitted } = await import(${JSON.stringify(moduleUrl)}); await rebuildIfCommitted(${JSON.stringify(f.previous)}, ${JSON.stringify(f.installed)}, {restart:false});`],
    { env: process.env, stdio: 'pipe' });
  const [code, signal] = await once(child, 'exit');
  assert.equal(code, null); assert.equal(signal, 'SIGKILL');
  f.npm(`fs.mkdirSync('apps/web/dist', {recursive:true});fs.writeFileSync('apps/web/dist/index.html', 'rebuilt app');`);
  assert.equal((await rebuildIfCommitted(f.target, f.installed, { restart: false })).updated, true);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.target);
  assert.equal(readFileSync(join(f.installed, 'apps/web/dist/index.html'), 'utf8'), 'rebuilt app');
});

test('real npm removes old packages during install and recovery restores them', async t => {
  const f = fixture(t);
  put(f.remote, 'package.json', JSON.stringify({ name: 'update-fixture', private: true, workspaces: ['apps/*'] }));
  put(f.remote, 'apps/web/package.json', JSON.stringify({
    name: '@helm/web', version: '1.0.0', scripts: { build: 'node build.cjs' },
  }));
  put(f.remote, 'apps/web/build.cjs', `
const fs = require('node:fs');
fs.rmSync('dist', {recursive:true,force:true});
fs.mkdirSync('dist'); fs.writeFileSync('dist/index.html', 'broken');
process.exit(1);
`);
  rmSync(join(f.remote, 'package-lock.json'));
  const lock = () => execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts', '--offline', '--no-audit', '--no-fund'], { cwd: f.remote, stdio: 'pipe' });
  lock(); git(f.remote, 'add', '.'); git(f.remote, 'commit', '-qm', 'workspace baseline');
  git(f.installed, 'fetch', '-q', 'origin'); git(f.installed, 'reset', '--hard', '-q', 'origin/main');
  const before = git(f.installed, 'rev-parse', 'HEAD');
  put(f.remote, 'apps/web/package.json', JSON.stringify({
    name: '@helm/web', version: '2.0.0', scripts: { build: 'node build.cjs' },
  }));
  lock(); git(f.remote, 'add', '.'); git(f.remote, 'commit', '-qm', 'new workspace');
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /--workspace @helm\/web run build/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), before);
  assert.equal(git(f.installed, 'status', '--porcelain'), '');
  assertRestored(f.installed);
});

test('a failed update leaves an existing agent running with restored dependencies', async t => {
  const f = fixture(t);
  const agent = spawn(process.execPath, ['-e', `
process.on('message', () => process.send(require('./node_modules/old')));
process.send('ready');
`], { cwd: f.installed, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  t.after(async () => {
    if (agent.exitCode === null && agent.signalCode === null) {
      const exited = once(agent, 'exit'); agent.kill(); await exited;
    }
  });
  assert.equal((await once(agent, 'message'))[0], 'ready');
  const serviceCalls = join(f.installed, 'service-calls');
  put(join(f.installed, '..', 'bin'), 'systemctl', `#!${process.execPath}\nrequire('node:fs').writeFileSync(${JSON.stringify(serviceCalls)}, 'called');`);
  chmodSync(join(f.installed, '..', 'bin', 'systemctl'), 0o755);
  f.npm(`${damage}\nprocess.exit(1);`);
  await assert.rejects(selfUpdate(f.installed), /Command failed/);
  assert.equal(existsSync(serviceCalls), false, 'failure does not restart services');
  const reply = once(agent, 'message'); agent.send('read');
  assert.equal((await reply)[0], 'old dependency');
  assert.equal(agent.exitCode, null);
});

test('edits made while copying installed files stop the update before source moves', async t => {
  const f = fixture(t);
  f.npm("fs.mkdirSync('apps/web/dist', {recursive:true});fs.writeFileSync('apps/web/dist/index.html', 'new app');");
  const watcher = watch(process.env.HELM_DIR, (_event, name) => {
    if (String(name).startsWith('update-backup-')) put(f.installed, 'v', 'owner edit during backup');
  });
  t.after(() => watcher.close());
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /files changed during the update/);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  assert.equal(readFileSync(join(f.installed, 'v'), 'utf8'), 'owner edit during backup');
  assertRestored(f.installed);
});


test('a staged update publishes the built chat reader', async t => {
  const f = fixture(t);
  put(f.installed, 'native/log-index/log-index.old.node', 'old reader');
  f.npm(`${damage}
fs.mkdirSync('native/log-index', {recursive:true});
fs.writeFileSync('native/log-index/log-index.new.node', 'new reader');`);
  assert.equal((await selfUpdate(f.installed, {restart:false})).updated, true);
  assert.equal(readFileSync(join(f.installed, 'native/log-index/log-index.new.node'), 'utf8'), 'new reader');
});
test('startup recovery restores the previous chat reader and removes the failed reader', { skip: process.platform === 'darwin' && 'a fake systemd refuses the restart' }, async t => {
  const f = fixture(t);
  put(f.installed, 'native/log-index/log-index.old.node', 'old reader');
  f.npm(`${damage}
fs.mkdirSync('native/log-index', {recursive:true});
fs.writeFileSync('native/log-index/log-index.new.node', 'new reader');`);
  const service = join(f.installed, '..', 'bin', 'systemctl');
  writeFileSync(service, '#!/bin/sh\ncase " $* " in *" restart "*) exit 1;; esac\nexit 0\n'); chmodSync(service, 0o755);
  const result = await selfUpdate(f.installed);
  assert.equal(result.failed.length, 2);
  const journal = join(process.env.HELM_DIR, 'update-state.json');
  const state = JSON.parse(readFileSync(journal));
  state.phase = 'starting'; state.deadline = 0; state.units = [];
  writeFileSync(journal, JSON.stringify(state));
  await watchRelease();
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
  const { bundle } = await makeBundle({}, f.remote);
  const retry = await syncFromBundle(bundle, f.installed, { restart: false });
  assert.equal(retry.updated, false);
  assert.match(retry.reason, /Keep the restored release/);
  const hold = join(process.env.HELM_DIR, 'rollback-hold.json');
  assert.deepEqual(JSON.parse(readFileSync(hold)), { dir: f.installed, restoredHead: f.previous, rejectedHead: state.targetHead });
  rmSync(hold);
  assert.equal(readFileSync(join(f.installed, 'native/log-index/log-index.old.node'), 'utf8'), 'old reader');
  assert.equal(existsSync(join(f.installed, 'native/log-index/log-index.new.node')), false);
  assertRestored(f.installed);
});

// Only a source file changes: same packages, same app sources.
function sameDependencyFixture(t, { webChange = false } = {}) {
  const f = fixture(t);
  const lock = JSON.stringify({ packages: { '': {}, 'node_modules/old': { version: '1.0.0' }, 'node_modules/other-os': { version: '1.0.0', optional: true } } });
  put(f.remote, 'package-lock.json', lock);
  git(f.remote, 'commit', '-qam', 'lock');
  git(f.installed, 'pull', '-q');
  const previous = git(f.installed, 'rev-parse', 'HEAD');
  put(f.installed, 'node_modules/.package-lock.json', JSON.stringify({ packages: { 'node_modules/old': { version: '1.0.0' } } }));
  put(f.installed, 'apps/web/dist/build.json', JSON.stringify({ commit: previous, dirty: false, builtAt: 1 }));
  put(f.remote, 'v', 'newer source');
  if (webChange) put(f.remote, 'apps/web/src/app.js', 'new app source');
  git(f.remote, 'add', '.'); git(f.remote, 'commit', '-qm', 'source only');
  const calls = join(f.installed, '..', 'npm-calls');
  f.npm(`fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ args: process.argv.slice(2), linked: fs.existsSync('node_modules/old/index.js') }) + '\\n');
if (process.argv.includes('build')) {
  const commit = require('node:child_process').execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  fs.mkdirSync('apps/web/dist', { recursive: true });
  fs.writeFileSync('apps/web/dist/index.html', 'new app');
  fs.writeFileSync('apps/web/dist/build.json', JSON.stringify({ commit }));
}`);
  const npmCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n').map(JSON.parse) : [];
  return { ...f, previous, target: git(f.remote, 'rev-parse', 'HEAD'), npmCalls };
}

test('an update with the same packages and app sources keeps both and stamps the new commit', async t => {
  const f = sameDependencyFixture(t);
  const before = statSync(join(f.installed, 'node_modules/old/index.js')).ino;
  assert.equal((await selfUpdate(f.installed, { restart: false })).updated, true);
  assert.deepEqual(f.npmCalls(), [], 'no install and no build');
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.target);
  assert.equal(statSync(join(f.installed, 'node_modules/old/index.js')).ino, before, 'the installed packages stay in place');
  assert.equal(readFileSync(join(f.installed, 'apps/web/dist/index.html'), 'utf8'), 'old app');
  assert.deepEqual(JSON.parse(readFileSync(join(f.installed, 'apps/web/dist/build.json'))),
    { commit: f.target, dirty: false, builtAt: 1, sameAs: f.previous });
  // The kept app is still a saved release: rollback restores its old stamp.
  const checkpoint = JSON.parse(readFileSync(join(process.env.HELM_DIR, 'previous-release.json')));
  assert.deepEqual(checkpoint.artifacts.paths.map(entry => entry.path), ['apps/web/dist']);
});

test('an update that changes the app builds it with the kept packages', async t => {
  const f = sameDependencyFixture(t, { webChange: true });
  assert.equal((await selfUpdate(f.installed, { restart: false })).updated, true);
  assert.deepEqual(f.npmCalls(), [{ args: ['--workspace', '@helm/web', 'run', 'build', '--silent'], linked: true }]);
  assert.equal(readFileSync(join(f.installed, 'apps/web/dist/index.html'), 'utf8'), 'new app');
  assert.equal(JSON.parse(readFileSync(join(f.installed, 'apps/web/dist/build.json'))).commit, f.target);
  assert.equal(readFileSync(join(f.installed, 'node_modules/old/index.js'), 'utf8'), oldDependency);
});

test('packages that differ from the lock file are installed again', async t => {
  const f = sameDependencyFixture(t);
  put(f.installed, 'node_modules/.package-lock.json', JSON.stringify({ packages: { 'node_modules/old': { version: '0.9.0' } } }));
  const ran = join(f.installed, '..', 'npm-ran');
  f.npm(`fs.appendFileSync(${JSON.stringify(ran)}, process.argv.slice(2).join(' ') + '\\n'); process.exit(1);`);
  await assert.rejects(selfUpdate(f.installed, { restart: false }), /Command failed/);
  assert.match(readFileSync(ran, 'utf8'), /^ci /);
  assert.equal(git(f.installed, 'rev-parse', 'HEAD'), f.previous);
});

test('a stale app stamp is corrected without a build when the app sources match', async t => {
  const f = sameDependencyFixture(t);
  git(f.installed, 'pull', '-q');
  let builds = 0;
  assert.deepEqual(await rebuildStaleApp(f.target, f.installed, { build: async () => { builds++; } }), { rebuilt: true });
  assert.equal(builds, 0);
  assert.equal(JSON.parse(readFileSync(join(f.installed, 'apps/web/dist/build.json'))).commit, f.target);
});
