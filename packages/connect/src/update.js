import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync, rmSync, openSync, closeSync, statSync, watch, readdirSync, lstatSync, constants, fsyncSync } from 'node:fs';
import { copyFile, cp, link, readlink, rm, symlink } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { platform } from 'node:os';
import { fileURLToPath } from 'node:url';
import { HOME, HELM_DIR } from './paths.js';
import { systemdArg } from './service.js';
import { prepareRelease, publishRelease } from './release.js';
import { ownNode } from './own-node.js';
import { webBuild } from './web-build.js';

const exec = promisify(execFile);
const binPath = fileURLToPath(new URL('../bin/helm.js', import.meta.url));
// The checkout to update is wherever this helm.js was installed - install.sh
// clones the repo there, so three levels up from bin/ is the deploy root.
const ROOT = resolve(dirname(binPath), '../../..');
const BRANCH = process.env.HELM_BRANCH || 'main';
const unitDir = join(HOME, '.config/systemd/user');

const UPDATE_SERVICE = 'helm-update.service';
const UPDATE_TIMER = 'helm-update.timer';
/** Daemon units an update should restart once it has landed. */
const DAEMON_UNITS = ['helm-serve.service', 'helm-agent.service'];

const say = (m) => console.log(`  ${m}`);
/** Run one update step and log its time, so slow steps show in the journal. */
async function timed(name, work) {
  const start = Date.now();
  try { return await work(); } finally { say(`${name}: ${((Date.now() - start) / 1000).toFixed(1)}s`); }
}

/**
 * Which helm this is, for the machine list: the commit it runs and whether an
 * update from the app could touch it. `updatable` is the same guard
 * `selfUpdate` applies - a clean checkout on the update branch - so the button
 * is never offered for a development tree or a pinned release worktree.
 */
export async function currentVersion(dir = ROOT) {
  const git = (args) => exec('git', ['-C', dir, ...args]).then((r) => r.stdout);
  try {
    // Two processes, not four: every link asks this at startup, and a
    // machine with five hubs to dial used to run twenty git commands at once.
    const [status, head] = await Promise.all([
      git(['status', '--porcelain=v2', '--branch']),
      git(['log', '-1', '--format=%h%x00%s%x00%ct%x00%H']),
    ]);
    const lines = status.split('\n');
    const branch = lines.find((l) => l.startsWith('# branch.head '))?.slice(14).trim() ?? '';
    const dirty = lines.some((l) => l && !l.startsWith('#'));
    const [commit, subject, time, full] = head.trim().split('\0');
    // A detached checkout reads "(detached)"; callers have always seen "HEAD".
    // `updatable` now means "can take a saved version": any clean checkout.
    return { commit, full, time: Number(time) || 0, dirty, dir, subject,
      branch: branch === '(detached)' ? 'HEAD' : branch, updatable: !dirty };
  } catch {
    return null;
  }
}

const unitActive = (unit) =>
  exec('systemctl', ['--user', 'is-active', '--quiet', unit]).then(() => true).catch(() => false);

/** Queue replacement now. Agent and terminal hosts outlive the daemon. */
export async function restartServices(units) {
  if (!units.length || units.some((unit) => !DAEMON_UNITS.includes(unit))) throw new Error('invalid Helm restart service');
  // systemd owns the job: it continues even when this caller is the daemon
  // being replaced. No worker needs to wait for chats or open connections.
  await exec('systemctl', ['--user', '--no-block', 'restart', ...units]);
}

/**
 * Pull the deployed checkout to the newest origin/BRANCH, rebuild the app and
 * restart the daemon. Guarded so it can never eat a working tree: only a
 * clean checkout already on the update branch is touched - a feature branch
 * or a dirty tree is somebody's development checkout, not a deployment.
 *
 * `rebuild`/`restart` are skippable so the git half can run in a test without
 * an npm install or a live service to bounce.
 */
export async function selfUpdate(dir = ROOT, opts = {}) {
  return locked(() => updateLocked(dir, opts));
}

/**
 * One update at a time per machine: a sync from another machine, a local
 * rebuild and a phone's GitHub button can all fire together, and two
 * `git reset`s and `npm install`s racing in one checkout is how a deploy
 * gets corrupted.
 */
export async function locked(work) {
  const lock = join(HELM_DIR, 'update.lock');
  mkdirSync(HELM_DIR, { recursive: true });
  if (existsSync(lock) && abandonedLock(lock)) rmSync(lock, { force: true });
  let fd;
  try { fd = openSync(lock, 'wx'); }
  catch (error) {
    if (error.code === 'EEXIST') return { updated: false, reason: 'an update is already running' };
    throw lockError(error);
  }
  try { writeFileSync(fd, JSON.stringify({ pid: process.pid, start: processStart(process.pid) })); }
  catch (error) {
    // A lock without an owner would block every update for 30 minutes.
    rmSync(lock, { force: true });
    throw lockError(error);
  } finally { closeSync(fd); }
  await removeOrphanBackups().catch(() => {});
  try { return await work(); } finally { rmSync(lock, { force: true }); }
}

const lockError = (error) => ['ENOSPC', 'EDQUOT'].includes(error.code)
  ? new Error('The disk is full. Free some space, then update Helm again.', { cause: error }) : error;

// A restart that cuts off an update before it writes its journal (another
// chat's ship, say) leaves a copy that no record names, and nothing else
// ever removes it. Only the lock holder makes copies, except the installer;
// its copy is minutes old when it is named, so only old copies go.
const ORPHAN_BACKUP_MS = 60 * 60_000;
async function removeOrphanBackups(now = Date.now()) {
  const keep = new Set([readUpdateState()?.artifacts?.id, previousRelease()?.artifacts?.id].filter(Boolean));
  for (const name of readdirSync(HELM_DIR)) {
    if (!/^update-backup-[0-9a-f-]+$/.test(name) || keep.has(name)) continue;
    const path = join(HELM_DIR, name);
    if (now - statSync(path).mtimeMs >= ORPHAN_BACKUP_MS) await rm(path, { recursive: true, force: true });
  }
}

function processStart(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  } catch { return null; }
}

function abandonedLock(file) {
  try {
    const owner = JSON.parse(readFileSync(file, 'utf8'));
    if (Number.isInteger(owner.pid) && owner.pid > 0) {
      // EPERM: after a reboot another user's process (containerd, say) took
      // the number. The lock is always this user's, so its owner is gone.
      try { process.kill(owner.pid, 0); }
      catch (error) { return error.code === 'ESRCH' || error.code === 'EPERM'; }
      const start = processStart(owner.pid);
      // A restarted daemon must not wait 30 minutes on its dead predecessor,
      // and a recycled PID must not count as that predecessor still running.
      // A Mac has no start times to compare: there only the age can tell.
      if (owner.start && start) return owner.start !== start;
    }
  } catch { /* older versions wrote an empty lock, so retain their timeout */ }
  // The other update can end, and remove its lock, during this check.
  return Date.now() - statSync(file, { throwIfNoEntry: false })?.mtimeMs > LOCK_STALE_MS;
}

const gitIn = (dir) => (args, opts) => exec('git', ['-C', dir, ...args], opts).then((r) => r.stdout.trim());

/**
 * This machine's saved version, packed for another machine to take: only
 * the commits it does not have yet when it says which it has. `after` is
 * the version it runs. It can only take one that includes that, so when this
 * one does not, `differs` says so and no commits are sent.
 */
export async function makeBundle({ have = [], after } = {}, dir = ROOT) {
  const git = gitIn(dir);
  if (typeof after === 'string' && /^[0-9a-f]{40,64}$/.test(after) && !await contains(dir, 'HEAD', after)) {
    // A new installation holds only its last commits, so there a commit that
    // it does not know proves nothing.
    const full = await git(['rev-parse', '--is-shallow-repository']) === 'false';
    if (full || await git(['cat-file', '-e', `${after}^{commit}`]).then(() => true, () => false)) {
      return { head: await git(['rev-parse', 'HEAD']), bundle: null, differs: true };
    }
  }
  const known = [];
  for (const commit of have) {
    if (/^[0-9a-f]{7,40}$/.test(commit) && await git(['cat-file', '-e', `${commit}^{commit}`]).then(() => true, () => false)) known.push(`^${commit}`);
  }
  const tmp = join(HELM_DIR, `bundle-${process.pid}-${randomUUID()}.git`);
  try {
    // Nothing new to send is not an error: say so instead of an empty bundle.
    const head = await git(['rev-parse', 'HEAD']);
    if (known.includes(`^${head}`)) return { head, bundle: null };
    await git(['bundle', 'create', tmp, 'HEAD', ...known]);
    return { head, bundle: readFileSync(tmp).toString('base64') };
  } finally { rmSync(tmp, { force: true }); }
}

/**
 * Commits to name in `have`: ever larger steps back from HEAD. A machine
 * with its own changes does not know the last commit here, but it knows one
 * of the others, and then sends only what came after it.
 */
export async function recentCommits(dir) {
  if (!dir) return [];
  const log = await gitIn(dir)(['log', '--first-parent', '--format=%H', '-n', '1025']).catch(() => '');
  const commits = log.split('\n').filter(Boolean);
  return commits.filter((_, back) => back === 0 || Number.isInteger(Math.log2(back)));
}

/** Whether the version `newer` includes the version `older`. No, if this checkout does not know one of them. */
export const contains = (dir, newer, older) => !dir ? Promise.resolve(false)
  : gitIn(dir)(['merge-base', '--is-ancestor', older, newer]).then(() => true, () => false);

/**
 * Take another machine's newer saved version. Only ever moves forward from
 * what is here: if both machines have their own changes, neither is
 * overwritten - the owner (or their agent) combines them.
 */
export async function syncFromBundle(bundle, dir = ROOT, { rebuild = true, restart = true } = {}) {
  return locked(async () => {
    const git = gitIn(dir);
    if (!existsSync(join(dir, '.git'))) return { updated: false, reason: `${dir} is not a git checkout` };
    const resumed = await recoverUpdate(dir, git);
    if (await git(['status', '--porcelain'])) return { updated: false, reason: 'unsaved changes here' };
    const tmp = join(HELM_DIR, `incoming-${process.pid}-${Date.now()}.git`);
    let tip;
    try {
      writeFileSync(tmp, Buffer.from(bundle, 'base64'));
      await git(['fetch', '--quiet', tmp, 'HEAD']);
      tip = await git(['rev-parse', 'FETCH_HEAD']);
    } finally { rmSync(tmp, { force: true }); }
    const head = await git(['rev-parse', 'HEAD']);
    const hold = rollbackHold();
    if (hold?.dir === dir && hold.restoredHead === head && hold.rejectedHead === tip) {
      return { updated: false, reason: 'Keep the restored release until a newer version is saved.' };
    }
    if (head === tip) {
      if (resumed?.phase === 'prepared') return applyCommit(dir, git, { head, tip, rebuild, restart, rollback: resumed.rollback });
      if (resumed?.phase === 'built') return finishUpdate(resumed, restart);
      return { updated: false, reason: `already at ${tip.slice(0, 7)}` };
    }
    if (await contains(dir, head, tip)) return { updated: false, older: true, reason: `already has ${tip.slice(0, 7)}` };
    if (!await contains(dir, tip, head)) {
      return { updated: false, reason: 'both machines have their own changes', diverged: true };
    }
    return applyCommit(dir, git, { head, tip, rebuild, restart });
  });
}

/**
 * The owner's agent saved a change to Helm on this machine: build it and
 * restart into it. Unsaved edits are left alone until they are saved.
 */
export async function rebuildIfCommitted(running, dir = ROOT, { rebuild = true, restart = true } = {}) {
  return locked(async () => {
    const git = gitIn(dir);
    const resumed = await recoverUpdate(dir, git);
    if (await git(['status', '--porcelain'])) return { updated: false, reason: 'unsaved changes here' };
    const head = await git(['rev-parse', 'HEAD']);
    if (resumed?.phase === 'built') return finishUpdate(resumed, restart);
    if ((!running || head === running) && resumed?.phase !== 'prepared') return { updated: false, reason: 'nothing new' };
    return applyCommit(dir, git, { head: running || head, tip: head, rebuild, restart, rollback: false });
  });
}

/**
 * The app this machine serves was built from another commit than the one it
 * runs: an update moved the checkout again while it was building, or after
 * it asked for its restart. The relay serves files from disk, so a build is
 * all it needs - no restart.
 */
export async function rebuildStaleApp(running, dir = ROOT, { build = () => gentle('npm', ['--workspace', '@helm/web', 'run', 'build', '--silent'], { cwd: dir }) } = {}) {
  return locked(async () => {
    const git = gitIn(dir);
    await recoverUpdate(dir, git);
    if (await git(['status', '--porcelain'])) return { rebuilt: false };
    const head = await git(['rev-parse', 'HEAD']);
    const stamp = webBuild(join(dir, 'apps', 'web', 'dist'));
    // No stamp: a build from before stamps existed, or a development tree.
    if (!running || head !== running || !stamp || stamp.commit === head) return { rebuilt: false };
    const same = await sameApp(join(dir, 'apps', 'web', 'dist'), git, head);
    if (same) {
      say(`the app did not change since ${stamp.commit.slice(0, 7)}; marking it as built from ${head.slice(0, 7)}`);
      restampApp(join(dir, 'apps', 'web', 'dist'), same, head);
      return { rebuilt: true };
    }
    say(`the app was built from ${stamp.commit.slice(0, 7)}; building it from ${head.slice(0, 7)}`);
    const state = { dir, previousHead: head, targetHead: head, phase: 'prepared', restart: false, rollback: false };
    state.artifacts = await saveArtifacts(dir, ['apps/web/dist']);
    try {
      writeUpdateState(state);
      await build();
    } catch (error) {
      await restoreArtifacts(state);
      await clearUpdateState(state);
      throw error;
    }
    await clearUpdateState(state);
    return { rebuilt: true };
  });
}

/**
 * Calls `onMove` soon after this checkout's commit changes - a new version
 * checked out or committed here - instead of on the next two-minute check.
 * Other machines only copy a version once this one runs it, so that wait
 * used to hold up every machine. Git rewrites HEAD and index for a checkout
 * or a commit; reading the commit back filters out index refreshes that
 * change nothing (git status writes the index too).
 */
export function watchCheckout(onMove, dir = ROOT) {
  let timer = null, last = null, watcher = null, stopped = false;
  const head = () => exec('git', ['-C', dir, 'rev-parse', 'HEAD']).then((r) => r.stdout.trim(), () => null);
  const check = async () => {
    const now = await head();
    if (stopped || !now) return;
    if (last && now !== last) onMove(now);
    last = now;
  };
  exec('git', ['-C', dir, 'rev-parse', '--absolute-git-dir']).then(({ stdout }) => {
    if (stopped) return;
    void check();
    watcher = watch(stdout.trim(), (_event, name) => {
      if (name && !['HEAD', 'index', 'ORIG_HEAD'].includes(String(name))) return;
      clearTimeout(timer);
      timer = setTimeout(check, 1500);
      timer.unref?.();
    });
    watcher.on('error', () => {});
    watcher.unref?.();
  }).catch(() => {});
  return () => { stopped = true; clearTimeout(timer); watcher?.close(); };
}

/** An update that died mid-way must not block the next one forever. */
const LOCK_STALE_MS = 30 * 60_000;
const UPDATE_STATE_FILE = join(HELM_DIR, 'update-state.json');

/**
 * The checkout is deliberately moved only after this journal entry exists.
 * A SIGKILL between reset and the build therefore has a recovery path on the
 * next invocation instead of looking like a successfully installed release.
 */
function readUpdateState() {
  try {
    const state = JSON.parse(readFileSync(UPDATE_STATE_FILE, 'utf8'));
    return state?.version === 1 && typeof state.dir === 'string' && typeof state.phase === 'string'
      ? state : null;
  } catch { return null; }
}

function writeUpdateState(state) {
  mkdirSync(HELM_DIR, { recursive: true });
  writeAtomicState(UPDATE_STATE_FILE, { version: 1, ...state });
}

function writeAtomicState(file, value) {
  const temp = `${file}.${process.pid}.tmp`;
  const fd = openSync(temp, 'w', 0o600);
  try { writeFileSync(fd, JSON.stringify(value)); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, file);
  const parent = openSync(dirname(file), 'r');
  try { fsyncSync(parent); } finally { closeSync(parent); }
}

const ROLLBACK_HOLD_FILE = join(HELM_DIR, 'rollback-hold.json');
function rollbackHold() {
  try { return JSON.parse(readFileSync(ROLLBACK_HOLD_FILE, 'utf8')); } catch { return null; }
}

const PREVIOUS_RELEASE_FILE = join(HELM_DIR, 'previous-release.json');
function previousRelease() {
  try {
    const saved = JSON.parse(readFileSync(PREVIOUS_RELEASE_FILE, 'utf8'));
    if (saved.version !== 1 || typeof saved.dir !== 'string' || !/^[0-9a-f]{40,64}$/.test(saved.previousHead)
      || !/^[0-9a-f]{40,64}$/.test(saved.targetHead) || !saved.artifacts) throw Error();
    artifactBackup(saved.artifacts);
    return saved;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw Error('Cannot read the previous release. Keep its saved files.');
  }
}

/** Keep one complete previous release after the new release passes startup. */
async function keepPreviousRelease(state) {
  const previous = previousRelease();
  const git = gitIn(state.dir);
  const ref = `refs/helm/releases/${state.artifacts.id}`;
  await git(['update-ref', ref, state.previousHead]);
  const checkpoint = { version: 1, dir: state.dir, previousHead: state.previousHead,
    targetHead: state.targetHead, branch: state.branch, artifacts: state.artifacts, ref };
  writeAtomicState(PREVIOUS_RELEASE_FILE, checkpoint);
  if (previous?.artifacts.id !== checkpoint.artifacts.id && previous?.artifacts) {
    await rm(artifactBackup(previous.artifacts), { recursive: true, force: true });
    if (previous.ref === `refs/helm/releases/${previous.artifacts.id}`) {
      await gitIn(previous.dir)(['update-ref', '-d', previous.ref]).catch(() => {});
    }
  }
}

async function completeUpdate(state) {
  if (state.rollbackHold) writeAtomicState(ROLLBACK_HOLD_FILE, state.rollbackHold);
  else {
    const hold = rollbackHold();
    if (hold?.dir === state.dir && state.targetHead !== hold.restoredHead) rmSync(ROLLBACK_HOLD_FILE, { force: true });
  }
  if (!state.retainPrevious || !state.artifacts) return clearUpdateState(state);
  await keepPreviousRelease(state);
  // The checkpoint owns these copies after its atomic record is saved.
  await clearUpdateState({ ...state, artifacts: null });
}

/** Import the standalone installer's complete, already saved previous files. */
export async function checkpointInstalledRelease(dir, journal) {
  if (journal !== `${dir}.install-state`) throw Error('Cannot read the saved installation.');
  const previousHead = readFileSync(join(journal, 'previous'), 'utf8').trim();
  const targetHead = readFileSync(join(journal, 'target'), 'utf8').trim();
  if (!/^[0-9a-f]{40,64}$/.test(previousHead) || !/^[0-9a-f]{40,64}$/.test(targetHead)) throw Error('Cannot read the saved source.');
  if (previousHead === targetHead) return { retained: false };
  const git = gitIn(dir);
  if (await git(['rev-parse', 'HEAD']) !== targetHead || await git(['status', '--porcelain'])) throw Error('The files changed. Keep your changes.');
  const fields = readFileSync(join(journal, 'paths'), 'utf8').split('\0');
  if (fields.pop() !== '' || fields.length % 2) throw Error('Cannot read the saved installation.');
  const paths = [];
  for (let i = 0; i < fields.length; i += 2) {
    if (!['yes', 'no'].includes(fields[i + 1])) throw Error('Cannot read the saved installation.');
    paths.push({ path: fields[i], existed: fields[i + 1] === 'yes' });
  }
  // A first installation has no working app to retain.
  if (!paths.some(entry => entry.path === 'apps/web/dist' && entry.existed)) return { retained: false };
  const artifacts = { id: `update-backup-${randomUUID()}`, paths };
  mkdirSync(HELM_DIR, { recursive: true });
  const backup = artifactBackup(artifacts);
  mkdirSync(backup, { mode: 0o700 });
  try {
    for (const [index, entry] of paths.entries()) {
      if (entry.existed) await copyArtifact(join(journal, 'files', String(index)), join(backup, String(index)));
    }
    const state = { dir, previousHead, targetHead, artifacts,
      branch: await git(['symbolic-ref', '--quiet', 'HEAD']).catch(() => null) };
    validateArtifacts(state);
    await keepPreviousRelease(state);
    return { retained: true };
  } catch (error) {
    if (previousRelease()?.artifacts.id !== artifacts.id) await rm(backup, { recursive: true, force: true });
    throw error;
  }
}

async function clearUpdateState(state = readUpdateState()) {
  const checkpoint = state?.artifacts ? previousRelease() : null;
  rmSync(UPDATE_STATE_FILE, { force: true });
  if (state?.release) await rm(state.release, { recursive: true, force: true });
  if (state?.artifacts) {
    if (checkpoint?.artifacts.id !== state.artifacts.id) await rm(artifactBackup(state.artifacts), { recursive: true, force: true });
  }
}

// Copy installed files before npm or a build can replace them. Leave the
// originals available while saving the copies. Copy links as links; relative
// targets must stay unchanged when restored to the checkout.
const copyArtifact = (from, to) => cp(from, to, {
  recursive: true, verbatimSymlinks: true, mode: constants.COPYFILE_FICLONE,
});
const present = (path) => { try { lstatSync(path); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; } };
function artifactBackup(artifacts) {
  if (!/^update-backup-[0-9a-f-]+$/.test(artifacts.id)) throw new Error('Cannot read the saved update files.');
  return join(HELM_DIR, artifacts.id);
}
async function saveArtifacts(dir, paths) {
  const artifacts = { id: `update-backup-${randomUUID()}`, paths: [] };
  const backup = artifactBackup(artifacts);
  mkdirSync(backup, { mode: 0o700 });
  try {
    for (const path of paths) {
      const existed = present(join(dir, path));
      const index = artifacts.paths.length;
      artifacts.paths.push({ path, existed });
      if (existed) await copyArtifact(join(dir, path), join(backup, String(index)));
    }
    return artifacts;
  } catch (error) {
    await rm(backup, { recursive: true, force: true });
    throw error;
  }
}
function validateArtifacts(state) {
  if (!state.artifacts) return;
  const backup = artifactBackup(state.artifacts);
  if (!Array.isArray(state.artifacts.paths)) throw Error('Cannot read the saved update files.');
  for (const [index, { path, existed }] of state.artifacts.paths.entries()) {
    if (path !== 'apps/web/dist' && path !== 'node_modules' && !/^native\/log-index\/log-index\.[a-zA-Z0-9._-]+\.node$/.test(path)
      && !/^(apps|packages)\/[^/.][^/]*\/node_modules$/.test(path)) throw Error('Cannot read the saved update files.');
    if (existed && !present(join(backup, String(index)))) throw Error('Cannot find the saved update files.');
  }
}
async function restoreArtifacts(state) {
  if (!state.artifacts) return; // Journals from older Helm versions have no copy.
  validateArtifacts(state);
  const backup = artifactBackup(state.artifacts);
  for (const [index, { path, existed }] of state.artifacts.paths.entries()) {
    await rm(join(state.dir, path), { recursive: true, force: true });
    if (existed) await copyArtifact(join(backup, String(index)), join(state.dir, path));
  }
}
async function dependencyPaths(dir, git, tip) {
  const paths = new Set(['node_modules']);
  for (const parent of ['apps', 'packages']) {
    if (!existsSync(join(dir, parent))) continue;
    for (const entry of readdirSync(join(dir, parent), { withFileTypes: true })) {
      // restoreArtifacts rejects hidden folders, so never save one.
      if (entry.isDirectory() && !entry.name.startsWith('.')) paths.add(`${parent}/${entry.name}/node_modules`);
    }
  }
  // npm can also create nested dependencies in a newly added workspace.
  for (const file of (await git(['ls-tree', '-r', '--name-only', tip, '--', 'apps', 'packages'])).split('\n')) {
    if (/^(apps|packages)\/[^/]+\/package.json$/.test(file)) paths.add(file.replace(/package.json$/, 'node_modules'));
  }
  return [...paths];
}

/** Long builds run at low priority, so a machine stays usable while it updates. */
const gentle = (cmd, args, opts) => platform() === 'win32'
  ? exec(cmd, args, opts)
  : exec('nice', ['-n', '10', cmd, ...args], opts);

const PTY = 'node_modules/@homebridge/node-pty-prebuilt-multiarch';
const ptyLoads = (dir) => exec(process.execPath, ['-e', "require('@homebridge/node-pty-prebuilt-multiarch')"], { cwd: dir, timeout: 30_000 })
  .then(() => true, () => false);

/**
 * npm on newer releases skips packages' install scripts unless approved, and
 * node-pty's is what builds the terminal engine - so after an install the
 * terminals quietly fall back to the slow path. Check it loads; build it if not.
 */
async function ensurePty(dir) {
  const pkg = join(dir, PTY);
  if (!existsSync(pkg)) return;
  if (await ptyLoads(dir)) return;
  say('building the terminal engine');
  await gentle('npx', ['--yes', 'node-gyp', 'rebuild'], { cwd: pkg, timeout: 10 * 60_000 }).catch(() => {});
  if (!(await ptyLoads(dir))) say('The terminal add-on did not build. Run helm status to check terminal support.');
}

/** Files that decide what npm installs. */
const DEPENDENCY_FILE = /(^|\/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|\.npmrc)$/;

/**
 * Whether the packages installed in `dir` are exactly what `tip` needs, so
 * an update can keep them instead of a new install and terminal engine
 * build. Any doubt answers no, and the update installs as before.
 */
async function sameDependencies(dir, git, head, tip) {
  try {
    const changed = (await git(['diff', '--name-only', '-z', head, tip])).split('\0').filter(Boolean);
    if (changed.some(path => DEPENDENCY_FILE.test(path))) return false;
    // npm writes what it installed to node_modules/.package-lock.json. It
    // leaves out only optional packages for other systems.
    const want = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')).packages;
    const have = JSON.parse(readFileSync(join(dir, 'node_modules/.package-lock.json'), 'utf8')).packages;
    if (!want || !have) return false;
    for (const [path, entry] of Object.entries(have)) {
      if (!want[path] || ['version', 'resolved', 'integrity', 'link'].some(key => want[path][key] !== entry[key])) return false;
    }
    for (const [path, entry] of Object.entries(want)) if (path && !have[path] && !entry.optional) return false;
    // A newer Node needs a new terminal engine build.
    if (existsSync(join(dir, PTY)) && !(await ptyLoads(dir))) return false;
    return true;
  } catch { return false; }
}

/** What the web app is built from (stampBuild.mjs reads the same folders). */
const WEB_INPUTS = ['apps/web', 'packages/protocol', 'packages/usage', 'package.json', 'package-lock.json'];

/**
 * The served app, when nothing it is built from changed between the commit
 * it was built from and `tip`. A build from `tip` would give the same files.
 */
async function sameApp(dist, git, tip) {
  try {
    const stamp = webBuild(dist);
    if (!stamp || stamp.dirty || !/^[0-9a-f]{40,64}$/.test(stamp.commit) || !existsSync(join(dist, 'index.html'))) return null;
    return await git(['diff', '--name-only', stamp.commit, tip, '--', ...WEB_INPUTS]) === '' ? stamp : null;
  } catch { return null; }
}

/** Give a kept app the commit it now serves; `sameAs` names the build it came from. */
function restampApp(dist, stamp, tip) {
  const file = join(dist, 'build.json');
  const temp = `${file}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify({ commit: tip, dirty: false, builtAt: stamp.builtAt, sameAs: stamp.sameAs ?? stamp.commit })}\n`);
  renameSync(temp, file);
}

/**
 * Packages for a build in `folder`: hard links to the installed ones, so
 * nothing is copied. Build caches are left out: a tool that rewrote one in
 * place would change the running checkout's file too.
 */
async function linkTree(from, to) {
  mkdirSync(to, { recursive: true });
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    if (/^\.(vite|vite-temp|cache)$/.test(entry.name)) continue;
    const source = join(from, entry.name), target = join(to, entry.name);
    if (entry.isDirectory()) await linkTree(source, target);
    else if (entry.isSymbolicLink()) await symlink(await readlink(source), target);
    else await link(source, target);
  }
}

/** The chat reader of this source, when the running checkout already has it. */
async function copyReader(dir, folder) {
  try {
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e',
      "const { binaryPath } = await import('./native/log-index/build-id.mjs'); console.log(binaryPath())"], { cwd: folder, timeout: 30_000 });
    const target = stdout.trim();
    const name = target.slice(join(folder, 'native/log-index/').length);
    if (!/^log-index\.[a-zA-Z0-9._-]+\.node$/.test(name) || target !== join(folder, 'native/log-index', name)) return;
    if (existsSync(join(dir, 'native/log-index', name)) && !existsSync(target)) await copyFile(join(dir, 'native/log-index', name), target, constants.COPYFILE_FICLONE);
  } catch { /* The build makes it. */ }
}

/** Finish the restart part of an update, including a retry after a crash. */
async function requestRestart() {
  const restarting = [];
  const failed = [];
  // macOS: the LaunchAgent restarts it. Asked from a separate process group
  // so replacement continues when the calling daemon exits.
  if (platform() === 'darwin') {
    const label = `gui/${process.getuid?.()}/dev.helm.serve`;
    if (!(await exec('launchctl', ['print', label]).then(() => true, () => false))) return { restarting, failed };
    const { spawn } = await import('node:child_process');
    spawn('/bin/sh', ['-c', `exec launchctl kickstart -k ${label}`], { detached: true, stdio: 'ignore' }).unref();
    return { restarting: ['dev.helm.serve'], failed };
  }
  for (const unit of DAEMON_UNITS) if (await unitActive(unit)) restarting.push(unit);
  if (restarting.length) {
    try {
      // Retire waiters created by older versions. They must neither block
      // this update nor restart it a second time after an old chat finishes.
      for (const unit of ['helm-self-restart.timer', 'helm-self-restart.service']) {
        if (await unitActive(unit)) await exec('systemctl', ['--user', 'stop', unit]);
      }
      await restartServices(restarting);
    } catch {
      failed.push(...restarting);
      restarting.length = 0;
    }
  }
  return { restarting, failed };
}

/**
 * Reconcile a journal left by an interrupted update. A prepared transaction
 * is safe to roll back only while the checkout is still exactly the target
 * commit and clean; otherwise a person has changed the tree and the normal
 * dirty/unpushed guards must win without destroying their work.
 */
async function recoverUpdate(dir, git) {
  const state = readUpdateState();
  if (!state || state.dir !== dir) return null;
  if (state.phase === 'starting') {
    if (Date.now() >= state.deadline) await watchRelease({ id: state.id });
    else throw Object.assign(new Error('The new release is still starting. Try again after recovery finishes.'), { code: 'RELEASE_STARTING' });
    return null;
  }
  if (state.phase === 'prepared' && state.publishing !== false) await restoreArtifacts(state);
  const head = await git(['rev-parse', 'HEAD']).catch(() => '');
  const dirty = await git(['status', '--porcelain']).catch(() => null);
  if (state.phase === 'prepared') {
    if (head === state.targetHead && dirty === '' && state.rollback !== false) {
      await git(['reset', '--hard', '--quiet', state.previousHead]);
    }
    await clearUpdateState(state);
    // A rolled-back update has nothing left to do. An owner commit keeps its
    // source, so its restored old build must be built again.
    return head === state.targetHead && dirty === '' && state.rollback === false ? state : null;
  }
  if (state.phase === 'built' && head === state.targetHead && dirty === '') return state;
  // A different commit means the owner moved the checkout; leave it alone.
  if (state.phase === 'built' && dirty !== '') return state;
  await clearUpdateState();
  return null;
}

async function updateLocked(dir, { rebuild = true, restart = true, replace = false } = {}) {
  const git = gitIn(dir);
  if (!existsSync(join(dir, '.git'))) return { updated: false, reason: `${dir} is not a git checkout` };
  if (!(await git(['remote', 'get-url', 'origin']).catch(() => ''))) {
    return { updated: false, reason: 'no origin remote' };
  }
  const resumed = await recoverUpdate(dir, git);
  if (!replace) {
    const on = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (on !== BRANCH && on !== 'HEAD') return { updated: false, reason: `checkout is on ${on}, not ${BRANCH}` };
    // Recovery can have restored a previous commit, so re-check the clean
    // branch before fetching and deciding what remains to do.
    if (await git(['status', '--porcelain'])) return { updated: false, reason: 'uncommitted changes' };
  }

  await exec('git', ['-C', dir, 'fetch', '--quiet', 'origin', BRANCH], { timeout: 30_000 });
  const [head, tip] = await Promise.all([git(['rev-parse', 'HEAD']), git(['rev-parse', `origin/${BRANCH}`])]);
  // Nothing here changes until GitHub has answered.
  const edited = replace && Boolean(await git(['status', '--porcelain']));
  if (head === tip && !edited) {
    if (!resumed || resumed.targetHead !== head) {
      return { updated: false, reason: `already at ${tip.slice(0, 7)}` };
    }
    if (resumed.phase === 'prepared') return applyCommit(dir, git, { head, tip, rebuild, restart, rollback: resumed.rollback });
    return finishUpdate(resumed, restart);
  }
  // Commits made here and not pushed would be thrown away by the reset below.
  // The VM's checkout is one you commit from, and an update asked for from a
  // phone must never be the thing that eats them.
  const ahead = Number(await git(['rev-list', '--count', `origin/${BRANCH}..HEAD`]).catch(() => '0'));
  if (ahead > 0 && !replace) return { updated: false, reason: `${ahead} commit${ahead === 1 ? '' : 's'} of your own changes here - choose replace to use GitHub's version` };
  if (!ahead && !edited) return applyCommit(dir, git, { head, tip, rebuild, restart });
  const backup = await saveOwnChanges(git, head);
  try { return { ...await applyCommit(dir, git, { head, tip, rebuild, restart }), backup }; }
  catch (error) {
    if (await putBackOwnChanges(git, head, backup).then(() => true, () => false)) throw error;
    return { updated: false, reason: error.message, backup };
  }
}

/**
 * Before GitHub's version replaces what is here: one new branch that holds
 * the commits made here and the unsaved edits, and then a clean folder.
 * Nothing is thrown away, and one name is enough to find all of it.
 */
async function saveOwnChanges(git, head) {
  if (await git(['ls-files', '--unmerged'])) throw new Error('A merge is not finished here. Finish it, then update Helm again.');
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 15);
  const backup = `helm-backup-${stamp}`;
  // A second index: if a step fails, what a chat staged here stays staged.
  const index = join(HELM_DIR, `backup-index-${process.pid}-${randomUUID()}`);
  const own = (args) => git(args, { env: { ...process.env, GIT_INDEX_FILE: index } });
  try {
    await own(['read-tree', 'HEAD']);
    await own(['add', '--all']);
    // Git keeps only the number of a Git folder inside this one, not its files.
    const inner = (await own(['ls-files', '--stage'])).split('\n').find((line) => line.startsWith('160000 '));
    if (inner) throw new Error(`Helm cannot save the Git folder ${inner.split('\t')[1]}. Move it out of the Helm folder, then update Helm again.`);
    const tree = await own(['write-tree']);
    // A machine that only receives Helm can have no Git name set.
    const saved = tree === await git(['rev-parse', `${head}^{tree}`]) ? head
      : await git(['-c', 'user.name=Helm', '-c', 'user.email=helm@localhost', 'commit-tree', tree,
        '-p', head, '-m', `Unsaved Helm edits from ${stamp}`]);
    await git(['branch', backup, saved]);
    say(`your changes are saved on branch ${backup}`);
    // Unlike a hard reset, this stops at a file that changed since `add`.
    try { await own(['read-tree', '-m', '-u', saved, head]); }
    catch (error) { await git(['branch', '-D', backup]); throw error; }
    await git(['reset', '--quiet']);
  } finally { rmSync(index, { force: true }); }
  return backup;
}

/** The update failed and the old version is back: put the edits back too. */
async function putBackOwnChanges(git, head, backup) {
  if (await git(['rev-parse', 'HEAD']) !== head || await git(['status', '--porcelain'])) throw new Error('The files changed.');
  await git(['read-tree', '-m', '-u', head, backup]);
  await git(['reset', '--quiet']);
  await git(['branch', '-D', backup]);
}

/**
 * Move the checkout to `tip`, install, build and restart - journaled, so a
 * crash part-way has a way back, and rolled back if the build fails.
 */
async function applyCommit(dir, git, { head, tip, rebuild = true, restart = true, rollback = true }) {
  say(`updating ${head.slice(0, 7)} -> ${tip.slice(0, 7)}`);
  const state = { dir, previousHead: head, targetHead: tip, phase: 'prepared', restart, rollback, publishing: false,
    retainPrevious: rebuild && head !== tip, branch: await git(['symbolic-ref', '--quiet', 'HEAD']).catch(() => null) };
  // Same packages: keep node_modules where it is. It is then neither saved,
  // installed again nor replaced, and the terminal engine stays built.
  const keepPackages = rebuild && await sameDependencies(dir, git, head, tip);
  const app = rebuild ? await sameApp(join(dir, 'apps/web/dist'), git, tip) : null;
  if (keepPackages) say('the packages did not change - keeping them');
  if (app) say(`the app did not change since ${app.commit.slice(0, 7)} - keeping it`);
  if (rebuild) state.artifacts = await timed('save the current release', async () => saveArtifacts(dir, [
    'apps/web/dist', ...keepPackages ? [] : await dependencyPaths(dir, git, tip),
  ]));
  if (rebuild) state.release = join(HELM_DIR, `release-${randomUUID()}`);
  let started = false;
  try {
    // Copying can take time. Recheck source edits before moving the checkout.
    const expected = rollback ? head : tip;
    if (await git(['rev-parse', 'HEAD']) !== expected || await git(['status', '--porcelain'])) {
      throw new Error('The files changed during the update. Keep your changes and try again.');
    }
    await checkSourcePaths(dir, git, head, tip);
    writeUpdateState(state);
    started = true;
    // Always build in the release folder. npm links workspaces to that folder,
    // which stays available until startup has passed.
    if (rebuild) await timed('prepare the new release', () => prepareRelease(dir, tip, async (folder) => {
      if (!keepPackages) {
        await timed('install packages', () => gentle('npm', ['ci', '--include=dev', '--include=optional', '--silent', '--no-fund', '--no-audit'], { cwd: folder }));
        await timed('check the terminal engine', () => ensurePty(folder));
      } else if (!app) {
        // The app build needs packages. Workspace links are relative, so
        // they point into this folder's own source.
        await timed('link packages', async () => {
          for (const path of await dependencyPaths(dir, git, tip)) {
            if (!existsSync(join(dir, path))) continue;
            try { await linkTree(join(dir, path), join(folder, path)); }
            catch {
              // Another disk, or links not allowed: copy instead.
              await rm(join(folder, path), { recursive: true, force: true });
              await copyArtifact(join(dir, path), join(folder, path));
            }
          }
        });
      }
      if (existsSync(join(folder, 'scripts/build-log-reader.mjs'))) {
        await copyReader(dir, folder);
        await timed('build the chat reader', () => gentle(process.execPath, ['scripts/build-log-reader.mjs'], { cwd: folder }));
      }
      if (app) {
        await copyArtifact(join(dir, 'apps/web/dist'), join(folder, 'apps/web/dist'));
        restampApp(join(folder, 'apps/web/dist'), app, tip);
      } else {
        await timed('build the app', () => gentle('npm', ['--workspace', '@helm/web', 'run', 'build', '--silent'], { cwd: folder }));
      }
    }, state.release, { since: head }));
    if (await git(['rev-parse', 'HEAD']) !== expected || await git(['status', '--porcelain'])) {
      throw new Error('The files changed during the update. Keep your changes and try again.');
    }
    if (rebuild) {
      // Reader filenames include their source hash. Save old and new names,
      // including names that did not exist before this release was built.
      const paths = new Set();
      for (const root of [dir, state.release]) {
        const native = join(root, 'native/log-index');
        if (!existsSync(native)) continue;
        for (const name of readdirSync(native)) if (/^log-index\.[a-zA-Z0-9._-]+\.node$/.test(name)) paths.add(`native/log-index/${name}`);
      }
      for (const path of paths) {
        const existed = present(join(dir, path));
        const index = state.artifacts.paths.length;
        if (existed) await copyArtifact(join(dir, path), join(artifactBackup(state.artifacts), String(index)));
        state.artifacts.paths.push({ path, existed });
      }
    }
    await checkSourcePaths(dir, git, head, tip);
    state.publishing = true;
    writeUpdateState(state);
    await git(['reset', '--hard', '--quiet', tip]);
    if (rebuild) await timed('install the new release', () => publishRelease(state.release, dir, state.artifacts.paths.map((entry) => entry.path)));
    // Mark the source and build complete before touching systemd. If this
    // process dies while scheduling a restart, the next run can finish that
    // part without reinstalling or moving the checkout again.
    state.phase = 'built';
    writeUpdateState(state);
  } catch (error) {
    // Restore generated files even if the owner changed source during the
    // build. Only move the source back while it is still clean and unchanged.
    // A failed build must make the next attempt eligible again. The clean
    // deployment checkout is still at the journaled target, so restore HEAD;
    // unpushed/dirty trees were rejected before this transaction began and
    // are never reset here.
    if (started && state.publishing) await restoreArtifacts(state);
    const now = await git(['rev-parse', 'HEAD']).catch(() => '');
    const dirty = await git(['status', '--porcelain']).catch(() => null);
    // A version the owner saved here is theirs: a failed build leaves it in
    // place for them (or their agent) to fix, rather than moving it away.
    if (started && now === tip && dirty === '' && rollback) await git(['reset', '--hard', '--quiet', head]);
    await clearUpdateState(state);
    throw error;
  }

  return finishUpdate(state, restart);
}

async function finishUpdate(state, restart) {
  if (!restart || state.restart === false) {
    await completeUpdate(state);
    return { updated: true, restarting: [] };
  }
  state.units = [];
  if (platform() === 'linux') for (const unit of DAEMON_UNITS) if (await unitActive(unit)) state.units.push(unit);
  state.id = randomUUID();
  state.phase = 'starting';
  state.deadline = Date.now() + 90_000;
  writeUpdateState(state);
  const worker = spawn(ownNode(), ['--input-type=module', '-e',
    `const m = await import(${JSON.stringify(import.meta.url)}); process.send('ready'); await m.watchRelease({id:${JSON.stringify(state.id)}});`],
    // Its own folder: the caller's may be a chat worktree that is gone by
    // now, and Node cannot start in a deleted folder.
    { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: process.env, cwd: HELM_DIR });
  await new Promise((resolve, reject) => {
    worker.once('message', resolve);
    worker.once('error', reject);
    worker.once('exit', () => reject(new Error('Cannot start release recovery.')));
  });
  worker.disconnect();
  worker.unref();
  const result = await requestRestart();
  if (result.failed.length) { state.phase = 'built'; writeUpdateState(state); }
  else if (!result.restarting.length) await completeUpdate(state);
  // Nothing was replaced. Retire the unused watcher before returning; a
  // private service refusal must not leave a detached program behind.
  if (!result.restarting.length && worker.exitCode === null && worker.signalCode === null) {
    worker.ref();
    await new Promise(resolve => { worker.once('exit', resolve); worker.kill(); });
  }
  return { updated: true, ...result };
}

/** Remove the update pair - the daemon's own unit is service.js's business. */
export async function removeUpdateTimer() {
  if (platform() !== 'linux') return;
  await exec('systemctl', ['--user', 'disable', '--now', UPDATE_TIMER]).catch(() => {});
  for (const name of [UPDATE_SERVICE, UPDATE_TIMER]) {
    const file = join(unitDir, name);
    if (existsSync(file)) rmSync(file);
  }
}

/** Called only after the hub and daemon have started. Old daemons cannot confirm. */
export async function confirmRelease(dir = ROOT) {
  const state = readUpdateState();
  if (state?.phase !== 'starting' || state.dir !== dir) return;
  const version = await currentVersion(dir);
  if (version?.full !== state.targetHead || version.dirty) return;
  state.readyPid = process.pid;
  state.readyStart = processStart(process.pid);
  state.readyAt = Date.now();
  writeUpdateState(state);
}

/** Independent of the replaced daemon; never stops terminal or agent hosts. */
export async function watchRelease({ id, sleep = (ms) => new Promise(r => setTimeout(r, ms)), now = Date.now } = {}) {
  for (;;) {
    const state = readUpdateState();
    if (state?.phase !== 'starting' || (id && state.id !== id)) return;
    if (state.readyPid) {
      try {
        process.kill(state.readyPid, 0);
        if (state.readyStart && processStart(state.readyPid) !== state.readyStart) throw Error('The new program stopped.');
        if (now() - state.readyAt >= 5000) {
          await completeUpdate(state);
          return;
        }
      } catch { /* Startup exited before confirmation was read. */ }
    }
    if (now() >= state.deadline) {
      const git = gitIn(state.dir);
      if (await git(['rev-parse', 'HEAD']) !== state.targetHead || await git(['status', '--porcelain'])) {
        state.phase = 'built';
        writeUpdateState(state); // Preserve owner edits and the saved release.
        return;
      }
      await restoreArtifacts(state);
      if (state.rollback === false) await git(['branch', `helm-recovery-${state.id || randomUUID()}`, state.targetHead]);
      await git(['reset', '--hard', '--quiet', state.previousHead]);
      // A peer can still offer the failed build on its next update check.
      // Use the same hold as an explicit rollback, scoped to this exact pair.
      if (state.previousHead !== state.targetHead) writeAtomicState(ROLLBACK_HOLD_FILE, {
        dir: state.dir, restoredHead: state.previousHead, rejectedHead: state.targetHead,
      });
      await clearUpdateState(state);
      if (state.units?.length) await restartServices(state.units);
      else await requestRestart();
      return;
    }
    await sleep(250);
  }
}

/** Local ship path. The caller holds the update lock across preparation and switch. */
export async function installFromCheckout(dir, source, { rebuild = true, restart = true } = {}) {
  const git = gitIn(dir);
  await recoverUpdate(dir, git);
  if (await git(['status', '--porcelain'])) throw Error('Save your edits before installing.');
  const head = await git(['rev-parse', 'HEAD']);
  await git(['fetch', '--quiet', '--', source, 'main']);
  const tip = await git(['rev-parse', 'FETCH_HEAD']);
  if (!(await git(['merge-base', '--is-ancestor', head, tip]).then(() => true, () => false))) {
    throw Error('Keep the local saved changes. Combine them before installing.');
  }
  return applyCommit(dir, git, { head, tip, rebuild, restart });
}

async function checkSourcePaths(dir, git, head, tip) {
  const meta = await git(['rev-parse', '--absolute-git-dir']);
  if (['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_LOG']
    .some(name => existsSync(join(meta, name)))) throw Error('Finish the source change before installing.');
  const flags = await git(['ls-files', '-v']);
  if (flags.split('\n').some(line => /^[a-zS] /.test(line))) throw Error('Some files have hidden edits. Keep them before installing.');
  const additions = await git(['diff', '--name-only', '--diff-filter=A', '-z', head, tip]);
  for (const path of additions.split('\0').filter(Boolean)) {
    if (present(join(dir, path)) && !(await git(['ls-files', '--error-unmatch', '--', path]).then(() => true, () => false))) {
      throw Error('The new release would replace local files. Keep them before installing.');
    }
  }
}

/** Restore the last installed release. A later owner change always wins. */
export async function rollbackPreviousRelease(dir = ROOT, { restart = true } = {}) {
  return locked(async () => {
    const git = gitIn(dir);
    const resumed = await recoverUpdate(dir, git);
    if (resumed?.phase === 'built' && resumed.rollbackHold) {
      const head = await git(['rev-parse', 'HEAD']);
      const branch = await git(['symbolic-ref', '--quiet', 'HEAD']).catch(() => null);
      if (head !== resumed.targetHead || branch !== resumed.branch
        || await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) {
        return { updated: false, reason: 'The files or selected branch changed. Keep your changes.' };
      }
      await checkSourcePaths(dir, git, head, head);
      return finishUpdate(resumed, restart);
    }
    const checkpoint = previousRelease();
    if (!checkpoint || checkpoint.dir !== dir) return { updated: false, reason: 'No previous release is saved here.' };
    const head = await git(['rev-parse', 'HEAD']);
    const branch = await git(['symbolic-ref', '--quiet', 'HEAD']).catch(() => null);
    if (head !== checkpoint.targetHead || branch !== checkpoint.branch) {
      return { updated: false, reason: 'The saved version or selected branch changed. Keep your changes.' };
    }
    if (await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) {
      return { updated: false, reason: 'Save your edits before restoring the previous release.' };
    }
    await checkSourcePaths(dir, git, head, checkpoint.previousHead);
    validateArtifacts(checkpoint);
    if (checkpoint.ref !== `refs/helm/releases/${checkpoint.artifacts.id}`
      || await git(['rev-parse', checkpoint.ref]) !== checkpoint.previousHead) throw Error('Cannot find the saved source. Keep the saved release.');
    const artifacts = await saveArtifacts(dir, checkpoint.artifacts.paths.map(entry => entry.path));
    const state = { dir, previousHead: head, targetHead: checkpoint.previousHead, artifacts,
      phase: 'prepared', publishing: false, rollback: true, retainPrevious: true, restart, branch,
      rollbackHold: { dir, restoredHead: checkpoint.previousHead, rejectedHead: head } };
    // Keep the installed commit reachable before moving the selected branch.
    await git(['update-ref', `refs/helm/releases/${artifacts.id}`, head]);
    writeUpdateState(state);
    try {
      if (await git(['rev-parse', 'HEAD']) !== head || await git(['symbolic-ref', '--quiet', 'HEAD']).catch(() => null) !== branch
        || await git(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=none'])) throw Error('The files changed. Keep your changes.');
      await checkSourcePaths(dir, git, head, state.targetHead);
      state.publishing = true;
      writeUpdateState(state);
      await git(['reset', '--hard', '--quiet', state.targetHead]);
      await restoreArtifacts(checkpoint);
      state.phase = 'built';
      writeUpdateState(state);
    } catch (error) {
      // Keep the journal until a later recovery completes. Never consume the
      // previous checkpoint while restoring its files.
      if (state.publishing) await restoreArtifacts(state);
      if (state.publishing && await git(['rev-parse', 'HEAD']) === state.targetHead && await git(['status', '--porcelain']) === '') {
        await git(['reset', '--hard', '--quiet', head]);
      }
      throw error;
    }
    return finishUpdate(state, restart);
  });
}
