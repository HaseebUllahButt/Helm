import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { addWorktree, worktreeBase } from './git.js';
import { collapse, expand, COPIES_DIR } from './paths.js';
import { processStart } from './procinfo.js';
import { worktreeHome } from './git-head.js';

/**
 * Every chat in an opted-in repo works in its own git worktree.
 *
 * Many chats editing one checkout swept each other's half-done work into
 * their commits. A repo opts in with a committed `helm.json` at its root:
 * `{"worktrees": "per-chat", "setup": "<shell command>"}`. A new chat there
 * gets a separate checkout on a new branch from the repo's current branch,
 * made usable at once (dependencies linked, never installed), and its folder
 * is removed again once its branch is merged back and the chat is idle, or
 * after an hour of quiet when it never committed anything. After an hour of
 * quiet with all its work committed but not merged, the folder goes and the
 * branch stays ("parked"); the next message rebuilds the folder from it.
 * A helper started with `helm delegate --worktree` gets the same record
 * (older helpers do not).
 */

const exec = promisify(execFile);
const git = (cwd, args) => exec('git', ['-C', cwd, ...args], { maxBuffer: 8 * 1024 * 1024, timeout: 30_000 }).then((r) => r.stdout.trim());
const real = (p) => { try { return realpathSync(p); } catch { return p; } };
/** The checkout this Helm runs from: a chat there works on the install itself. */
const SELF = real(fileURLToPath(new URL('../../..', import.meta.url)));

/** `helm.json` at a repo root, or null when it is missing or says nothing usable. */
export function repoConfig(root) {
  try {
    const raw = JSON.parse(readFileSync(join(root, 'helm.json'), 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    return { worktrees: raw.worktrees === 'per-chat' ? 'per-chat' : null,
      setup: typeof raw.setup === 'string' && raw.setup.trim() ? raw.setup.trim() : null };
  } catch { return null; }
}

/**
 * Whether a new chat in `cwd` gets its own worktree: the folder is in a repo
 * whose `helm.json` asks for one, and is not already a linked worktree (a
 * helper started with --worktree, or a chat opened in another chat's copy),
 * nor the checkout this Helm runs from.
 */
export async function worktreePlan(cwd) {
  const dir = resolve(expand(String(cwd ?? '')));
  if (!existsSync(dir)) return null;
  const root = await git(dir, ['rev-parse', '--show-toplevel']).catch(() => null);
  if (!root || worktreeBase(root) || real(root) === SELF) return null;
  const config = repoConfig(root);
  if (config?.worktrees !== 'per-chat') return null;
  return { root, rel: relative(real(root), real(dir)), setup: config.setup };
}

/** The current branch, or the commit when HEAD is detached. */
const baseOf = async (root) => {
  const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
  return branch || git(root, ['rev-parse', 'HEAD']);
};

/**
 * The worktree for chat `id`, on `helm/chat-<id>` until the chat has a name.
 * `start` is the commit it began from: a branch still there has no work yet.
 */
export async function makeChatWorktree(plan, id) {
  const base = await baseOf(plan.root);
  const start = await git(plan.root, ['rev-parse', 'HEAD']);
  const made = await addWorktree(plan.root, `chat-${id}`);
  const path = expand(made.path);
  const links = linkCheckout(plan.root, path);
  return { record: { repo: collapse(plan.root), path: made.path, branch: made.branch, base, start }, cwd: plan.rel ? join(path, plan.rel) : path, links };
}

/**
 * A helper's own checkout (`helm delegate --worktree`): the record a chat's
 * worktree has, so Helm tidies, parks and rebuilds it the same way. Agents
 * removed these by hand, and a helper whose folder was gone failed on every
 * message.
 */
export async function makeHelperWorktree(cwd, name, commit) {
  const made = await addWorktree(cwd, name, commit);
  const path = expand(made.path);
  linkCheckout(expand(made.repo), path);
  return { ...made, start: await git(path, ['rev-parse', 'HEAD']) };
}

/** Caches a tool writes into; shared with the main checkout they would mix two trees' builds. */
const CACHES = new Set(['.cache', '.vite', '.vite-temp']);

/**
 * Give a fresh worktree the main checkout's dependencies without installing.
 *
 * Each `node_modules` entry links to the main checkout's entry, so built
 * native modules (node-pty) come along. A link to one of the repo's own
 * workspace packages is recreated instead, so it resolves inside this
 * worktree: linked through, `@helm/connect` would run the main checkout's
 * code from here. Nested `node_modules` and `.env*` files get the same, and
 * nothing already in the worktree is touched. Returns what it made.
 */
export function linkCheckout(main, worktree) {
  const made = [];
  const realMain = realpathSync(main);
  const modules = join(realMain, 'node_modules');
  const ownPackage = (target) => (target === realMain || target.startsWith(`${realMain}/`))
    && target !== modules && !target.startsWith(`${modules}/`) && !target.includes('/node_modules/');

  const link = (target, at) => { symlinkSync(target, at); made.push(at); };
  const entry = (from, to, name, depth) => {
    const src = join(from, name), dst = join(to, name);
    if (existsSync(dst) || lstatExists(dst)) return;
    const st = lstatSync(src);
    if (st.isSymbolicLink()) {
      let real = null;
      try { real = realpathSync(src); } catch { /* a dangling link is copied as it is */ }
      if (real && ownPackage(real)) {
        // Same link text when relative (the tree around it is the same);
        // an absolute one is moved from the main checkout to this worktree.
        const text = readlinkSync(src);
        return link(isAbsolute(text) ? join(worktree, relative(realMain, real)) : text, dst);
      }
      return link(src, dst);
    }
    // A scope (`@helm`) or `.bin` can hold links to workspace packages, so
    // it becomes a real folder whose entries are handled one by one.
    if (st.isDirectory() && depth === 0 && (name.startsWith('@') || name === '.bin')) {
      mkdirSync(dst);
      for (const inner of readdirSync(src)) entry(src, dst, inner, 1);
      return;
    }
    link(src, dst);
  };
  const folder = (from, to) => {
    if (existsSync(to) || lstatExists(to) || !existsSync(dirname(to))) return;
    mkdirSync(to);
    made.push(to);
    for (const name of readdirSync(from)) if (!CACHES.has(name)) entry(from, to, name, 0);
  };

  for (const rel of scan(realMain)) {
    const src = join(realMain, rel);
    const dst = join(worktree, rel);
    if (rel === 'node_modules' || rel.endsWith('/node_modules')) folder(src, dst);
    else if (!lstatExists(dst) && existsSync(dirname(dst))) link(src, dst);
  }
  return made;
}

const lstatExists = (p) => { try { lstatSync(p); return true; } catch { return false; } };

/**
 * `node_modules` folders and `.env*` files in the main checkout, a few
 * levels down (workspace packages sit at `packages/x`), never inside a
 * `node_modules` or `.git`.
 */
function scan(root, max = 3) {
  const out = [];
  const walk = (rel, depth) => {
    let names;
    try { names = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
    for (const d of names) {
      const path = rel ? `${rel}/${d.name}` : d.name;
      if (d.name === 'node_modules' && d.isDirectory()) out.push(path);
      else if (/^\.env/.test(d.name) && d.isFile()) out.push(path);
      else if (d.isDirectory() && d.name !== '.git' && depth < max) walk(path, depth + 1);
    }
  };
  walk('', 1);
  return out;
}

/**
 * The repo's own setup command, run once in a new worktree. Bounded by a
 * generous timeout so a command that never ends cannot keep the chat from
 * ever starting; the owner sees the error and the agent starts anyway.
 * `signal` stops it with everything it started (a daemon going away).
 */
export const SETUP_TIMEOUT_MS = 10 * 60_000;
export function runSetup(command, cwd, { timeout = SETUP_TIMEOUT_MS, signal } = {}) {
  return new Promise((done) => {
    let output = '';
    // Its own process group, so stopping it stops what it started too.
    const child = spawn('sh', ['-c', command], { cwd, stdio: ['ignore', 'pipe', 'pipe'], env: process.env, detached: true });
    const kill = () => { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); } };
    if (signal?.aborted) kill();
    signal?.addEventListener('abort', kill, { once: true });
    const keep = (b) => { output = (output + b).slice(-4000); };
    child.stdout.on('data', keep);
    child.stderr.on('data', keep);
    const timer = setTimeout(() => { output += `\n(stopped after ${Math.round(timeout / 60_000)} minutes)`; kill(); }, timeout);
    timer.unref?.();
    const end = (result) => { clearTimeout(timer); signal?.removeEventListener('abort', kill); done(result); };
    child.on('error', (err) => end({ ok: false, output: err.message }));
    child.on('close', (code) => end({ ok: code === 0, output: output.trim() }));
  });
}

const slug = (title) => String(title ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
const branchExists = (root, b) => git(root, ['rev-parse', '--verify', '--quiet', `refs/heads/${b}`]).then(() => true, () => false);

/**
 * Name the branch after the chat once it has a title, while it holds no
 * commits and the name is free. Only the branch: the folder stays, because
 * the agent runs in it and the CLI files its conversation under that path.
 */
export async function renameChatBranch(record, title) {
  const name = slug(title);
  if (!name || !existsSync(expand(record.path))) return null;
  const branch = `helm/${name}`;
  if (branch === record.branch) return null;
  const dir = expand(record.path);
  const tip = await git(dir, ['rev-parse', `refs/heads/${record.branch}`]).catch(() => null);
  if (!tip || tip !== record.start || await branchExists(dir, branch)) return null;
  await git(dir, ['branch', '-m', record.branch, branch]);
  return branch;
}

/**
 * `helm ship` merges a chat's branch first and installs after. The merged,
 * idle chat then looked finished: its folder went mid-install, and the
 * agent, its background jobs and the install's own helper program lost the
 * folder they ran in. A marker in the worktree's private git folder keeps
 * it while that ship runs. A dead or reused process id does not count.
 */
const SHIP_MARK = 'helm-ship.json';
const shipMark = async (dir) => join(await git(dir, ['rev-parse', '--absolute-git-dir']), SHIP_MARK);

/** Keep this worktree until the returned function runs. Never throws. */
export async function markShipping(dir, pid = process.pid) {
  let file = null;
  try {
    file = await shipMark(dir);
    writeFileSync(file, JSON.stringify({ pid, start: processStart(pid) }));
  } catch { file = null; }
  return () => { if (file) rmSync(file, { force: true }); };
}

export async function shipping(dir) {
  try {
    const { pid, start } = JSON.parse(readFileSync(await shipMark(dir), 'utf8'));
    process.kill(pid, 0);
    return !start || processStart(pid) === start;
  } catch { return false; }
}

/**
 * Why a chat's worktree must stay, or null when it can go: the branch tip
 * is already in the base (`merged` asks for at least one commit of its own
 * too) and nothing is left uncommitted. Links Helm made do not count as
 * changes. The agent can also commit on another branch or on none: what is
 * checked out must be in the base or on the chat's branch as well. A branch
 * with no commits says nothing about its folder, so files Git ignores keep
 * that one too.
 */
export async function keepReason(record, { merged = true } = {}) {
  const dir = expand(record.path);
  if (!existsSync(dir)) return 'gone';
  if (await shipping(dir)) return 'shipping';
  const tip = await git(dir, ['rev-parse', `refs/heads/${record.branch}`]).catch(() => null);
  if (!tip) return 'no branch';
  if (merged && tip === record.start) return 'no commits';
  const base = await git(dir, ['rev-parse', '--verify', '--quiet', `${record.base}^{commit}`]).catch(() => null);
  if (!base) return 'no base';
  const within = (commit, other) => exec('git', ['-C', dir, 'merge-base', '--is-ancestor', commit, other]).then(() => true, () => false);
  const head = await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']).catch(() => null);
  if (!head || !await within(head, base) && !await within(head, tip)) return 'other commits';
  if (!await within(tip, base)) return 'unmerged';
  return await uncommitted(record, { ignored: tip === record.start }) ? 'uncommitted' : null;
}

/** Built output a tool makes again; a parked folder may lose it. */
const REBUILT = /(^|\/)(dist|build|out|coverage|\.next|\.nuxt|\.turbo|\.cache|\.vite|\.vite-temp|__pycache__|\.pytest_cache)$|\.(tsbuildinfo|pyc)$/;

/**
 * Whether the folder holds work its branch does not: changes, new files,
 * and with `ignored` also files git ignores (a local database, an .env made
 * there). Links Helm made and `node_modules` do not count; with `ignored`,
 * built output does not either. A merged chat's ignored files go with it;
 * a parked or unused one keeps its folder for them.
 */
export async function uncommitted(record, { ignored = false } = {}) {
  const dir = expand(record.path);
  const main = await mainCheckout(dir);
  const raw = await git(dir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=normal', ...(ignored ? ['--ignored'] : [])]);
  return raw.split('\0').filter(Boolean).some((line) => {
    if (!line.startsWith('?? ') && !line.startsWith('!! ')) return true;
    const rel = line.slice(3).replace(/\/$/, '');
    if (helmLink(join(dir, rel), main)) return false;
    return line.startsWith('?? ') || !REBUILT.test(rel);
  });
}

/** A `node_modules` folder or a link into the main checkout: what linkCheckout made. */
function helmLink(path, main) {
  if (/(^|\/)node_modules$/.test(path)) return true;
  try {
    if (!lstatSync(path).isSymbolicLink()) return false;
    const target = realpathSync(path);
    return !!main && (target === main || target.startsWith(`${main}/`));
  } catch { return false; }
}

async function mainCheckout(dir) {
  const common = await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir']).catch(() => null);
  if (!common) return null;
  try { return realpathSync(common.replace(/\/\.git\/?$/, '')); } catch { return null; }
}

/**
 * Remove the folder and its branch, or with `keepBranch` only the folder.
 * Callers check keepReason (and uncommitted, to park) first.
 */
export async function removeChatWorktree(record, { keepBranch = false } = {}) {
  const dir = expand(record.path);
  const repo = expand(record.repo);
  // --force: the links and node_modules Helm made are untracked files, and
  // keepReason has already said that nothing else is.
  await git(repo, ['worktree', 'remove', '--force', dir]);
  // The project's own folder in ~/.helm/copies goes with its last copy.
  if (dir.startsWith(`${COPIES_DIR}/`)) { try { rmdirSync(dirname(dir)); } catch { /* another copy is still there */ } }
  if (!keepBranch) await git(repo, ['branch', '-D', record.branch]).catch(() => {});
}

/** A parked branch merged into its base since: nothing is left to keep. */
export async function dropMergedBranch(record) {
  if (existsSync(expand(record.path))) return false;
  const repo = expand(record.repo);
  const tip = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/heads/${record.branch}`]).catch(() => null);
  if (!tip) return true;
  // A base branch deleted since (a helper's parent, merged) gives way to what
  // the repo has checked out now, as restoreChatWorktree does. A tip that
  // branch holds loses nothing when its own branch goes.
  let base = await git(repo, ['rev-parse', '--verify', '--quiet', `${record.base}^{commit}`]).catch(() => null);
  if (!base) {
    const now = await baseOf(repo).catch(() => null);
    if (now && now !== record.branch) base = await git(repo, ['rev-parse', '--verify', '--quiet', `${now}^{commit}`]).catch(() => null);
  }
  if (!base || !await exec('git', ['-C', repo, 'merge-base', '--is-ancestor', tip, base]).then(() => true, () => false)) return false;
  await git(repo, ['branch', '-D', record.branch]);
  return true;
}

/**
 * A reopened chat whose folder is gone: check its branch out there again,
 * or start the branch afresh from the base when that is gone too, so the
 * agent resumes in the same path its conversation was filed under. Returns
 * the record as it now is (a fresh branch has a new start), or null.
 */
export async function restoreChatWorktree(record) {
  const dir = expand(record.path);
  if (!record.repo) {
    const repo = existsSync(join(dir, '.git')) ? worktreeHome(dir) : null;
    if (repo && real(repo) !== real(dir)) return { ...record, repo: collapse(repo) };
    if (existsSync(dir)) return null;
    throw Object.assign(new Error('Helm cannot find the project folder for this old worktree. Choose the project folder for a new chat.'), { code: 'chat_folder_missing', deliveryNotSent: true });
  }
  if (existsSync(dir)) return null;
  const repo = expand(record.repo);
  await git(repo, ['worktree', 'prune']).catch(() => {});
  // A base branch deleted since (a helper's parent, merged) gives way to
  // what the repo has checked out now.
  const base = await git(repo, ['rev-parse', '--verify', '--quiet', `${record.base}^{commit}`]).then(() => record.base, () => baseOf(repo));
  let start = record.start;
  if (await branchExists(repo, record.branch)) await git(repo, ['worktree', 'add', dir, record.branch]);
  else {
    // Its work is already in the base; from here only new commits count.
    await git(repo, ['worktree', 'add', '-b', record.branch, dir, base]);
    start = await git(dir, ['rev-parse', 'HEAD']);
  }
  linkCheckout(repo, dir);
  const { parked, ...rest } = record;
  return { ...rest, base, start };
}

/** The one line an agent in such a worktree is told. */
export function worktreeNote(s) {
  const w = s?.chatWorktree;
  if (!w) return '';
  if (s.delegation) return `[Helm worktree: This helper has its own git worktree and branch (git branch --show-current), made from ${w.base}. Commit all your work there before you finish; the chat that started you merges it. Never remove this worktree or its branch: Helm removes the worktree once the branch is merged, or after an hour of quiet, and keeps an unmerged branch.]`;
  return `[Helm worktree: This chat has its own git worktree and branch (git branch --show-current), made from ${w.base}. When your work is verified, merge it into ${w.base} in ${w.repo} yourself and resolve any clashes. Helm removes this worktree once it is merged.]`;
}
