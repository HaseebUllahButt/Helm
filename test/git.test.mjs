import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, utimesSync, writeFileSync, existsSync, mkdirSync, renameSync, rmSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { initTestRepo } from './helpers/git.mjs';

/**
 * The git a phone asks about, against real repositories. What has to hold:
 * status says what changed and by how much, a diff is only ever of a file
 * inside the folder, and a worktree is a new folder on a new derived branch.
 */
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-git-home-'));
const { status, diff, addWorktree, graph, commit, files, file, write } = await import('../packages/connect/src/git.js');
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), 'helm-git-'));
  const dir = join(root, 'proj');
  initTestRepo(dir);
  writeFileSync(join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  writeFileSync(join(dir, 'b.txt'), 'keep\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'first');
  return dir;
};

test('edits, additions, deletions and untracked files are told apart, with counts', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\nfour\n'); // 2 added, 1 removed
  git(dir, 'rm', '-q', 'b.txt');
  writeFileSync(join(dir, 'new.txt'), 'x\ny\n');                // untracked, 2 lines
  const s = await status(dir);
  const by = Object.fromEntries(s.files.map((f) => [f.path, f]));
  assert.equal(by['a.txt'].status, 'M');
  assert.deepEqual([by['a.txt'].add, by['a.txt'].del], [2, 1]);
  assert.equal(by['b.txt'].status, 'D');
  assert.equal(by['b.txt'].staged, true);
  assert.equal(by['new.txt'].status, '?');
  assert.equal(by['new.txt'].add, 2);
});

test('a second edit with the same line counts gets a new mark, and an untouched file keeps its mark', async () => {
  const dir = repo();
  const file = join(dir, 'a.txt');
  const mark = async () => (await status(dir)).files.find((f) => f.path === 'a.txt').mark;
  writeFileSync(file, 'one\nFIRST\nthree\n');
  utimesSync(file, 1000, 1000);
  const first = await mark();
  assert.equal(await mark(), first);
  writeFileSync(file, 'one\nOTHER\nthree\n');
  assert.notEqual(await mark(), first);
});

test('a file with spaces in its name survives the null-separated parse', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'my notes.txt'), 'hi\n');
  const s = await status(dir);
  assert.ok(s.files.some((f) => f.path === 'my notes.txt'));
});

test('a renamed file that is only marked to be added does not list a file that is not there', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'old-name.txt'), 'line\n'.repeat(50));
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'named');
  renameSync(join(dir, 'old-name.txt'), join(dir, 'new-name.txt'));
  git(dir, 'add', '-N', 'new-name.txt');
  assert.deepEqual((await status(dir)).files.map((f) => [f.path, f.originalPath, f.status, f.staged]),
    [['new-name.txt', 'old-name.txt', 'R', false]]);
});

test('status can read a checkout whose path contains a line break', async t => {
  const dir = repo();
  t.after(() => rmSync(join(dir, '..'), { recursive: true, force: true }));
  const renamed = dir + '\nsecond line';
  renameSync(dir, renamed);
  const result = await status(renamed);
  assert.equal(result.root, renamed);
  assert.equal(result.worktree, false);
  assert.deepEqual(result.files, []);
});

test('a diff is the change against HEAD, for tracked and untracked files alike', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n');
  writeFileSync(join(dir, 'new.txt'), 'fresh\n');
  const tracked = await diff(dir, 'a.txt');
  assert.match(tracked.diff, /^-two$/m);
  assert.match(tracked.diff, /^\+TWO$/m);
  const fresh = await diff(dir, 'new.txt');
  assert.match(fresh.diff, /^\+fresh$/m);
});

test('changes and commit details hide private names, including both ends of renames', async (t) => {
  const dir = repo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'config'));
  writeFileSync(join(dir, 'config', 'prod.pem'), 'private fixture\n');
  writeFileSync(join(dir, '.gitignore'), '.env\n');
  writeFileSync(join(dir, '.env'), 'ignored fixture\n');
  writeFileSync(join(dir, '.env.example'), 'public template\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'settings');
  const first = git(dir, 'rev-parse', 'HEAD');
  const hidden = result => {
    assert.equal(result.hidden, true);
    assert.equal(result.diff, undefined);
  };
  writeFileSync(join(dir, 'config', 'prod.pem'), 'new private fixture\n');
  hidden(await diff(dir, 'config/prod.pem'));
  hidden(await diff(dir, '.env'));
  hidden(await commit(dir, first, 'config/prod.pem'));
  assert.match((await commit(dir, first, '.env.example')).diff, /public template/);
  for (const path of ['config', 'config/*', ':(glob)**']) {
    assert.doesNotMatch((await diff(dir, path)).diff ?? '', /private fixture/);
    assert.doesNotMatch((await commit(dir, first, path)).diff ?? '', /private fixture/);
  }
  git(dir, 'restore', 'config/prod.pem');
  git(dir, 'mv', 'config/prod.pem', 'renamed.txt');
  git(dir, 'mv', 'b.txt', 'renamed.key');
  for (const name of ['renamed.txt', 'b.txt']) hidden(await diff(dir, name));
  git(dir, 'commit', '-qm', 'rename files');
  const last = git(dir, 'rev-parse', 'HEAD');
  for (const name of ['renamed.txt', 'b.txt']) hidden(await commit(dir, last, name));
});

test('a very large change to a tracked file shows as a change, cut short', async () => {
  const dir = repo();
  const rows = Array.from({ length: 200_000 }, (_, i) => `row ${i} aaaaaaaaaaaaaaaa`);
  writeFileSync(join(dir, 'data.csv'), rows.join('\n'));
  git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'data');
  writeFileSync(join(dir, 'data.csv'), rows.map((row) => `${row}b`).join('\n'));
  const change = await diff(dir, 'data.csv');
  assert.equal(change.truncated, true);
  assert.match(change.diff, /^--- [a-z]\/data\.csv$/m);
  assert.doesNotMatch(change.diff, /new file mode/);
  git(dir, 'commit', '-qam', 'more');
  assert.equal((await commit(dir, git(dir, 'rev-parse', 'HEAD'), 'data.csv')).truncated, true);
});

test('a diff will not name anything outside the folder', async () => {
  const dir = repo();
  for (const bad of ['../secret', '/etc/passwd', 'a/../../x', '', 'a\0b']) {
    await assert.rejects(diff(dir, bad), /not a path inside the folder/, JSON.stringify(bad));
  }
});

test('a worktree is a folder in the Helm folder on a new derived branch, and reads as one', async () => {
  const dir = repo();
  const w = await addWorktree(dir, 'Fix the Login Bug!!');
  assert.equal(w.branch, 'helm/fix-the-login-bug');
  assert.equal(w.base, 'main');
  assert.match(w.path, /proj-fix-the-login-bug$/);
  assert.ok(w.path.startsWith(join(process.env.HELM_DIR, 'copies')), 'nothing appears beside the project');
  const twin = await addWorktree(repo(), 'Fix the Login Bug!!');
  assert.equal(twin.branch, w.branch);
  assert.notEqual(twin.path, w.path, 'two projects with one name keep separate places');
  assert.ok(existsSync(w.path));
  const s = await status(w.path);
  assert.equal(s.worktree, true);
  assert.equal(s.branch, 'helm/fix-the-login-bug');
  // The same name again finds a free folder instead of failing.
  const again = await addWorktree(dir, 'Fix the Login Bug!!');
  assert.equal(again.branch, 'helm/fix-the-login-bug-2');
  rmSync(w.path, { recursive: true, force: true });
});

test('a worktree name can never become anything but a slug', async () => {
  const dir = repo();
  const w = await addWorktree(dir, '../../etc; rm -rf ~ $(x)');
  assert.match(w.branch, /^helm\/[a-z0-9-]+$/);
  assert.ok(!w.path.includes('..'));
});

test('a linked worktree knows the repository it belongs to; nothing else does', async () => {
  const { worktreeBase } = await import('../packages/connect/src/git.js');
  const dir = repo();
  const w = await addWorktree(dir, 'feature');
  assert.equal(worktreeBase(w.path), dir, 'the worktree points home');
  assert.equal(worktreeBase(dir), null, 'the main checkout is not a worktree');
  assert.equal(worktreeBase(mkdtempSync(join(tmpdir(), 'helm-nogit-'))), null, 'nor is a plain folder');
  assert.equal(worktreeBase('/definitely/not/here'), null, 'nor a folder that is not there');
  rmSync(w.path, { recursive: true, force: true });
});

test('the graph preserves branch and merge ancestry, including a detached checkout', async () => {
  const dir = repo();
  const base = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-qb', 'feature');
  git(dir, 'commit', '--allow-empty', '-qm', 'feature work');
  const feature = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'commit', '--allow-empty', '-qm', 'main work');
  const main = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'merge', '--no-ff', '-qm', 'merge feature', 'feature');
  const result = await graph(dir);
  assert.equal(result.commits[0].subject, 'merge feature');
  assert.deepEqual(result.commits[0].parents, [main, feature]);
  assert.ok(result.commits.find((c) => c.hash === feature).refs.includes('feature'));
  assert.ok(result.commits.find((c) => c.hash === main).parents.includes(base));
  git(dir, 'checkout', '--detach', '-q', feature);
  git(dir, 'commit', '--allow-empty', '-qm', 'detached work');
  const detached = git(dir, 'rev-parse', 'HEAD');
  const detachedResult = await graph(dir);
  assert.ok(detachedResult.commits.some((c) => c.hash === detached));
  assert.equal(detachedResult.worktrees[0].branch, null);
});

test('live agents map to the exact checkout, including subfolders and symlinks', async () => {
  const dir = repo();
  const w = await addWorktree(dir, 'feature');
  mkdirSync(join(w.path, 'src'));
  const link = join(dir, '..', 'alias');
  symlinkSync(w.path, link);
  const nested = join(dir, 'other-repo');
  mkdirSync(nested);
  git(nested, 'init', '-q', '-b', 'main');
  const session = (id, cwd, extra = {}) => ({ id, cwd, title: id, engine: 'codex', profileId: 'codex-main', status: 'working', alive: true, ...extra });
  const sessions = [session('main', dir), session('feature', join(w.path, 'src')),
    session('alias', link, { status: 'blocked' }), session('archived', dir, { archived: true }),
    session('closed', dir, { alive: false, status: 'idle' }), session('brain', dir, { brain: true }),
    session('terminal', dir, { engine: 'shell' }), session('nested', nested), session('missing', '/not/here')];
  const result = await graph(dir, sessions);
  assert.deepEqual(result.worktrees.find((x) => x.current).agents.map((a) => a.id), ['main']);
  assert.deepEqual(result.worktrees.find((x) => x.branch === w.branch).agents.map((a) => a.id), ['alias', 'feature']);
  const fromWorktree = await graph(join(w.path, 'src'), sessions);
  assert.equal(fromWorktree.worktrees.find((x) => x.current).branch, w.branch);
  rmSync(w.path, { recursive: true, force: true });
});

test('the graph handles an unborn repository and bounds large histories', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'helm-unborn-'));
  git(dir, 'init', '-q', '-b', 'main');
  const empty = await graph(dir);
  assert.deepEqual(empty.commits, []);
  assert.equal(empty.worktrees[0].head, null);
  assert.equal(empty.worktrees[0].branch, 'main');
  assert.equal((await graph(mkdtempSync(join(tmpdir(), 'helm-nogit-')))).repo, false);
  const full = repo();
  for (let i = 0; i < 82; i++) git(full, 'commit', '--allow-empty', '-qm', `commit ${i}`);
  const bounded = await graph(full);
  assert.equal(bounded.commits.length, 80);
  assert.equal(bounded.truncated, true);
});

test('a commit reads back its message, files and one file\'s change; a merge against its first parent', async () => {
  const dir = repo();
  git(dir, 'checkout', '-qb', 'side');
  writeFileSync(join(dir, 'side.txt'), 'from the side\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'side work', '-m', 'Why it was done.');
  const sideHash = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'checkout', '-q', 'main');
  writeFileSync(join(dir, 'a.txt'), 'one\nTWO\nthree\n');
  git(dir, 'commit', '-qam', 'main work');
  git(dir, 'merge', '-q', '--no-ff', 'side', '-m', 'merge side');
  const mergeHash = git(dir, 'rev-parse', 'HEAD');

  const side = await commit(dir, sideHash.slice(0, 7));
  assert.equal(side.hash, sideHash);
  assert.equal(side.subject, 'side work');
  assert.equal(side.body, 'Why it was done.');
  assert.deepEqual(side.files, [{ path: 'side.txt', add: 1, del: 0 }]);
  assert.equal(side.diff, undefined);

  const merge = await commit(dir, mergeHash, 'side.txt');
  assert.equal(merge.parents.length, 2);
  assert.deepEqual(merge.files.map((f) => f.path), ['side.txt'], 'only what the merge brought in');
  assert.match(merge.diff, /^\+from the side$/m);

  // Nothing but a hash reaches git as a revision, and no path leaves the folder.
  await assert.rejects(commit(dir, '--all'), /not a commit/);
  await assert.rejects(commit(dir, 'HEAD~1'), /not a commit/);
  await assert.rejects(commit(dir, mergeHash, '../outside'), /not a path inside/);
  await assert.rejects(commit(dir, mergeHash, '/etc/passwd'), /not a path inside/);
});

test('GitHub monitoring reads checkout identity without fetching and scopes fork PRs to their owner', async () => {
  const { githubContext } = await import('../packages/connect/src/git.js');
  const dir = repo();
  git(dir, 'remote', 'add', 'origin', 'git@github.com:contributor/project.git');
  git(dir, 'remote', 'add', 'upstream', 'https://github.com/team/project.git');
  const value = await githubContext(dir);
  assert.equal(value.repository, 'team/project'); assert.equal(value.headRepository, 'contributor/project');
  assert.equal(value.branch, 'main'); assert.equal(value.sha, git(dir, 'rev-parse', 'HEAD'));
  git(dir, 'checkout', '--detach', '-q'); assert.equal((await githubContext(dir)).branch, null);
  git(dir, 'remote', 'set-url', 'upstream', 'https://gitlab.com/team/project.git');
  assert.equal(await githubContext(dir), null, 'an unverified non-GitHub host receives no credential');
  git(dir, 'config', 'remote.upstream.gh-resolved', 'base');
  assert.equal((await githubContext(dir)).host, 'gitlab.com', 'custom hosts require explicit gh repository selection');
});

test('SSH GitHub account aliases resolve through SSH configuration, without opening a connection', async () => {
  const { githubContext } = await import('../packages/connect/src/git.js');
  const dir = repo(); git(dir, 'remote', 'add', 'origin', 'git@github-personal:owner/project.git');
  const hosts = [];
  const value = await githubContext(dir, { resolveHost: async host => { hosts.push(host); return 'github.com'; } });
  assert.deepEqual(hosts, ['github-personal']); assert.equal(value.host, 'github.com'); assert.equal(value.repository, 'owner/project');
});

test('the file viewer lists tracked and new files, opening in the chat\'s own folder', async () => {
  const dir = repo();
  mkdirSync(join(dir, 'src'));
  writeFileSync(join(dir, 'src', 'new.js'), 'x\n');
  writeFileSync(join(dir, '.gitignore'), 'skip.log\n');
  writeFileSync(join(dir, 'skip.log'), 'noise\n');
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  const t = await files(join(dir, 'src'));
  assert.deepEqual(t.files, ['.env', '.gitignore', 'a.txt', 'b.txt', 'src/new.js']);
  assert.equal(t.start, 'src');
  assert.deepEqual(t.secret, ['.env']);
});

test('a folder outside Git still opens in the canvas, with any project inside it listed by Git', async () => {
  const top = mkdtempSync(join(tmpdir(), 'helm-nogit-'));
  mkdirSync(join(top, 'notes'));
  writeFileSync(join(top, 'notes', 'plan.md'), '# plan\n');
  mkdirSync(join(top, 'node_modules'));
  writeFileSync(join(top, 'node_modules', 'x.js'), 'x\n');
  const inner = join(top, 'proj');
  mkdirSync(inner);
  git(inner, 'init', '-q');
  writeFileSync(join(inner, '.gitignore'), 'skip.log\n');
  writeFileSync(join(inner, 'skip.log'), 'noise\n');
  writeFileSync(join(inner, 'a.md'), 'a\n');
  assert.deepEqual((await files(top)).files, ['notes/plan.md', 'proj/.gitignore', 'proj/a.md']);
  const read = await file(top, 'proj/skip.log');
  assert.equal(read.text, 'noise\n');
  assert.ok((await write(top, 'notes/plan.md', '# mine\n', (await file(top, 'notes/plan.md')).hash)).hash);
  assert.equal(readFileSync(join(top, 'notes', 'plan.md'), 'utf8'), '# mine\n');
  await assert.rejects(file(top, '../x.md'), /not a path inside/);
});

test('the file viewer reads text, but never secrets, binaries or anything outside the repo', async () => {
  const dir = repo();
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  writeFileSync(join(dir, 'pic.bin'), Buffer.from([1, 0, 2]));
  symlinkSync('/etc/hostname', join(dir, 'out'));
  assert.equal((await file(dir, 'a.txt')).text, 'one\ntwo\nthree\n');
  const secret = await file(dir, '.env');
  assert.equal(secret.hidden, true);
  assert.equal(secret.text, undefined);
  assert.equal((await file(dir, 'pic.bin')).binary, true);
  await assert.rejects(file(dir, '../proj/a.txt'), /not a path inside/);
  await assert.rejects(file(dir, '/etc/passwd'), /not a path inside/);
  await assert.rejects(file(dir, 'out'), /no such file/);
});

test('the canvas saves only over the version it read, and never outside the repo', async () => {
  const dir = repo();
  const read = await file(dir, 'a.txt');
  assert.deepEqual(await file(dir, 'a.txt', read.hash), { path: 'a.txt', same: true });
  const saved = await write(dir, 'a.txt', 'mine\n', read.hash);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'mine\n');
  assert.equal((await file(dir, 'a.txt')).hash, saved.hash);
  // The agent wrote since: the old hash no longer saves.
  writeFileSync(join(dir, 'a.txt'), 'agent\n');
  assert.equal((await write(dir, 'a.txt', 'late\n', saved.hash)).conflict, true);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'agent\n');
  // New files: made with their folders, never over one that exists.
  assert.ok((await write(dir, 'notes/today.md', '# hi\n', null)).hash);
  assert.equal((await write(dir, 'notes/today.md', 'x', null)).exists, true);
  const outside = mkdtempSync(join(tmpdir(), 'helm-out-'));
  symlinkSync(outside, join(dir, 'out'));
  await assert.rejects(write(dir, 'out/deep/x.md', 'x', null), /not a path inside/);
  assert.equal(existsSync(join(outside, 'deep')), false);
  await assert.rejects(write(dir, '.env', 'x', null), /passwords or keys/);
  await assert.rejects(write(dir, '.git/config', 'x', null), /git’s own folder/);
  await assert.rejects(write(dir, '../x.md', 'x', null), /not a path inside/);
});

test('canvas links inside the repo keep secret and git-folder protections', async () => {
  const dir = repo();
  writeFileSync(join(dir, '.env'), 'EXAMPLE_SECRET=demo');
  symlinkSync('.env', join(dir, 'notes.md'));
  assert.equal((await file(dir, 'notes.md')).hidden, true);
  await assert.rejects(write(dir, 'notes.md', 'changed', null), /passwords or keys/);
  symlinkSync('.git/config', join(dir, 'config.md'));
  const config = await file(dir, 'config.md');
  await assert.rejects(write(dir, 'config.md', 'changed', config.hash), /git’s own folder/);
  symlinkSync('a.txt', join(dir, 'safe.md'));
  const safe = await file(dir, 'safe.md');
  assert.ok((await write(dir, 'safe.md', 'safe', safe.hash)).hash);
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'safe');
});

test('simultaneous canvas saves accept only one version, including through a link', async () => {
  const dir = repo();
  writeFileSync(join(dir, 'shared.md'), 'x'.repeat(390000));
  symlinkSync('shared.md', join(dir, 'alias.md'));
  const original = await file(dir, 'shared.md');
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) =>
    write(dir, i % 2 ? 'alias.md' : 'shared.md', String(i).repeat(390000), original.hash)));
  assert.equal(results.filter(r => !r.conflict).length, 1);
  assert.equal(results.filter(r => r.conflict).length, 7);
  const current = await file(dir, 'shared.md');
  assert.ok((await write(dir, 'shared.md', 'next', current.hash)).hash, 'the file is released after saving');
});

test('canvas refuses late binary bytes and invalid UTF-8 rather than changing them', async () => {
  const dir = repo();
  for (const bytes of [Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([0])]), Buffer.from([65, 255])]) {
    writeFileSync(join(dir, 'binary.md'), bytes);
    assert.equal((await file(dir, 'binary.md')).binary, true);
    await assert.rejects(write(dir, 'binary.md', 'changed', 'irrelevant'), /not a text file/);
    assert.deepEqual(readFileSync(join(dir, 'binary.md')), bytes);
  }
});

test('canvas preserves text bytes, bounds large files, and reports removed files on save', async () => {
  const dir = repo();
  mkdirSync(join(dir, 'docs'));
  for (const text of ['one\r\ntwo\r\n', 'no final newline']) {
    writeFileSync(join(dir, 'note.md'), text);
    const original = await file(join(dir, 'docs'), 'note.md');
    assert.equal(original.text, text);
    await write(dir, 'note.md', text, original.hash);
    assert.equal(readFileSync(join(dir, 'note.md'), 'utf8'), text);
  }
  writeFileSync(join(dir, 'big.md'), 'a'.repeat(400001));
  const big = await file(dir, 'big.md');
  assert.equal(big.truncated, true);
  assert.equal(big.text.length, 400000);
  assert.equal(big.hash, undefined);
  await assert.rejects(write(dir, 'big.md', 'a'.repeat(400001), ''), /too long/);
  const original = await file(dir, 'note.md');
  git(dir, 'clean', '-fd');
  assert.equal((await write(dir, 'note.md', 'mine', original.hash)).gone, true);
});
