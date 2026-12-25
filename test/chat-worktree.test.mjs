import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

// Every chat in a repo whose helm.json says "per-chat" works in its own git
// worktree: made before the agent starts, usable at once without an install,
// named after the chat, and removed once its branch is merged back.
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-chat-worktree-'));
process.env.HELM_NO_SERVICE = '1';
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [{ id: 'claudea', label: 'Claude · personal', engine: 'claude', cmd: 'claude', args: [], env: {}, source: 'alias' },
    // Its sign-in check does not ask a real Claude, so a helper can start.
    { id: 'helper', label: 'Helper', engine: 'claude', cmd: process.execPath, args: [], env: {}, source: 'custom' }],
}));

const { linkCheckout, worktreePlan, worktreeNote, keepReason, restoreChatWorktree } = await import('../packages/connect/src/chat-worktree.js');
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { UNUSED_MS } = await import('../packages/connect/src/session-worktrees.js');
const { EventLog } = await import('../packages/connect/src/events.js');

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const real = (p) => realpathSync(p);

test('an old worktree finds its project through its .git file', async () => {
  const main = repo();
  const path = join(main, '..', 'linked');
  git(main, 'worktree', 'add', '-b', 'helm/old', path);
  const old = { path, branch: 'helm/old', base: 'main' };
  assert.equal(real((await restoreChatWorktree(old)).repo), real(main));
  await assert.rejects(restoreChatWorktree({ ...old, path: join(main, '..', 'gone') }), { code: 'chat_folder_missing' });
});

test('an old worktree can open with a separate Git directory', async () => {
  const main = repo();
  const path = join(main, '..', 'linked');
  git(main, 'init', '--separate-git-dir', join(main, '..', 'git-data'));
  git(main, 'worktree', 'add', '-b', 'helm/old', path);
  const old = { path, branch: 'helm/old', base: 'main' };
  assert.equal(await restoreChatWorktree(old), null);
  assert.equal(git(path, 'branch', '--show-current'), old.branch);
});

/** A repo with a workspace package, its dependencies installed, and a .env. */
function repo({ config = { worktrees: 'per-chat' } } = {}) {
  const dir = join(mkdtempSync(join(process.env.HELM_DIR, 'work-')), 'proj');
  mkdirSync(join(dir, 'packages', 'core'), { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@t');
  git(dir, 'config', 'user.name', 't');
  writeFileSync(join(dir, '.gitignore'), 'node_modules/\n.env\n');
  writeFileSync(join(dir, 'packages', 'core', 'index.js'), 'export default 1;\n');
  writeFileSync(join(dir, 'packages', 'core', 'cli.js'), '');
  if (config) writeFileSync(join(dir, 'helm.json'), JSON.stringify(config));
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'first');
  // What an install leaves: a dependency, the workspace package linked in
  // under its scope, a bin pointing through it, a cache, and a package's
  // own nested node_modules.
  mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true });
  writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), '');
  mkdirSync(join(dir, 'node_modules', '@me'));
  symlinkSync('../../packages/core', join(dir, 'node_modules', '@me', 'core'));
  mkdirSync(join(dir, 'node_modules', '.bin'));
  symlinkSync('../@me/core/cli.js', join(dir, 'node_modules', '.bin', 'core'));
  symlinkSync('../dep/index.js', join(dir, 'node_modules', '.bin', 'dep'));
  mkdirSync(join(dir, 'node_modules', '.vite'));
  mkdirSync(join(dir, 'packages', 'core', 'node_modules', 'inner'), { recursive: true });
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  return dir;
}

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.engineSessionId = `engine-${Math.random().toString(36).slice(2, 8)}`; this.pending = new Map(); this.status = 'idle'; }
  async start() { this.started = true; }
  async send(text) { this.sent = (this.sent ?? []).concat(text); }
  async kill() { this.killed = true; }
  finish(turnId = this.engineSessionId) {
    this.emit('event', { type: 'turn.done', turnId, status: 'ok' });
    this.emit('event', { type: 'status', status: 'idle' });
  }
}

let n = 0;
function sessions() {
  const drivers = [];
  const s = new Sessions({
    events: new EventLog(join(process.env.HELM_DIR, `events-${n++}`)),
    procHost: Object.assign(new EventEmitter(), { hasProc: () => false }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.push(d); return d; },
  });
  return { sessions: s, drivers };
}
const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

test('only a repo whose helm.json says per-chat, and never inside a worktree', async () => {
  assert.equal(await worktreePlan(repo({ config: null })), null, 'off without helm.json');
  assert.equal(await worktreePlan(repo({ config: { worktrees: 'shared' } })), null);
  const dir = repo({ config: { worktrees: 'per-chat', setup: 'true' } });
  const plan = await worktreePlan(join(dir, 'packages'));
  assert.equal(real(plan.root), real(dir));
  assert.equal(plan.rel, 'packages');
  assert.equal(plan.setup, 'true');
  git(dir, 'worktree', 'add', '-q', '-b', 'other', `${dir}-other`);
  assert.equal(await worktreePlan(`${dir}-other`), null, 'a linked worktree is already its own');
});

test('a worktree gets the main checkout\'s packages linked in, its own workspace packages its own', () => {
  const dir = repo();
  const wt = `${dir}-linked`;
  git(dir, 'worktree', 'add', '-q', '-b', 'linked', wt);
  linkCheckout(dir, wt);
  const nm = join(wt, 'node_modules');
  assert.ok(lstatSync(nm).isDirectory() && !lstatSync(nm).isSymbolicLink(), 'a real node_modules folder');
  assert.equal(real(join(nm, 'dep')), real(join(dir, 'node_modules', 'dep')), 'a dependency links to the main checkout');
  assert.equal(real(join(nm, '@me', 'core')), real(join(wt, 'packages', 'core')), 'the workspace package is this worktree\'s');
  assert.equal(real(join(nm, '.bin', 'core')), real(join(wt, 'packages', 'core', 'cli.js')), 'a bin through it too');
  assert.equal(real(join(nm, '.bin', 'dep')), real(join(dir, 'node_modules', 'dep', 'index.js')));
  assert.ok(!existsSync(join(nm, '.vite')), 'build caches are not shared');
  assert.equal(real(join(wt, 'packages', 'core', 'node_modules', 'inner')), real(join(dir, 'packages', 'core', 'node_modules', 'inner')), 'nested node_modules');
  assert.ok(lstatSync(join(wt, '.env')).isSymbolicLink(), '.env is linked, not copied');
  assert.equal(real(join(wt, '.env')), real(join(dir, '.env')));
  // Running it again touches nothing that is there.
  assert.deepEqual(linkCheckout(dir, wt), []);
});

test('a new chat starts in its own worktree; quick chats and plain repos do not', async () => {
  const dir = repo();
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  const w = chat.chatWorktree;
  assert.equal(w.branch, `helm/chat-${chat.id}`);
  assert.equal(w.base, 'main');
  assert.equal(real(chat.cwd), real(`${dir}-chat-${chat.id}`));
  assert.equal(drivers[0].cwd, chat.cwd, 'the agent starts in the worktree');
  assert.equal(chat.title, 'proj', 'named after the repo, not the generated folder');
  assert.equal(git(chat.cwd, 'branch', '--show-current'), w.branch);
  assert.ok(existsSync(join(chat.cwd, 'node_modules', 'dep')), 'usable at once');
  assert.match(worktreeNote(chat), /made from main\. .*merge it into main/);
  assert.equal(worktreeNote({}), '');

  const sub = await s.start({ cwd: join(dir, 'packages'), profileId: 'claudea' });
  assert.equal(real(sub.cwd), real(join(`${dir}-chat-${sub.id}`, 'packages')), 'a subfolder stays a subfolder');

  const helper = await s.start({ cwd: dir, profileId: 'claudea', delegation: { parentId: null, task: 'look', status: 'starting' } });
  assert.ok(helper.chatWorktree, 'a helper in the main checkout gets one too');
  const inside = await s.start({ cwd: chat.cwd, profileId: 'claudea', delegation: { parentId: chat.id, task: 'help', status: 'starting' } });
  assert.equal(inside.chatWorktree, undefined, 'a helper already in a worktree stays there');
  assert.equal(inside.cwd, chat.cwd);
  const hidden = await s.start({ cwd: dir, profileId: 'claudea', delegation: { parentId: null, task: 'ask', status: 'starting', hidden: true } });
  assert.equal(hidden.chatWorktree, undefined);

  const quick = await s.start({ quick: true, profileId: 'claudea' });
  assert.equal(quick.chatWorktree, undefined);
  const plain = repo({ config: null });
  const other = await s.start({ cwd: plain, profileId: 'claudea' });
  assert.equal(other.chatWorktree, undefined);
  assert.equal(other.cwd, plain);
  await s.stop();
});

test('the setup command runs before the agent; a failed one shows in the chat', async () => {
  const dir = repo({ config: { worktrees: 'per-chat', setup: 'sleep 0.3; echo ran > setup.txt' } });
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  assert.equal(chat.status, 'starting');
  assert.equal(chat.chatWorktree.setup, 'running');
  assert.equal(drivers.length, 0, 'no agent while setup runs');
  await until(() => drivers.length === 1 && s.get(chat.id).status === 'idle');
  assert.ok(existsSync(join(chat.cwd, 'setup.txt')));
  assert.equal(s.get(chat.id).chatWorktree.setup, undefined);

  const bad = repo({ config: { worktrees: 'per-chat', setup: 'echo no npm here >&2; exit 3' } });
  const failed = await s.start({ cwd: bad, profileId: 'claudea' });
  await until(() => drivers.length === 2 && s.get(failed.id).status === 'idle');
  const error = s.events.tail(failed.id).find((e) => e.type === 'error');
  assert.match(error.message, /setup command in helm\.json failed[\s\S]*no npm here/);
  assert.equal(drivers[1].cwd, failed.cwd, 'the agent starts anyway');
  await s.stop();
});

test('the branch takes the chat\'s name while it has no commits and the name is free', async () => {
  const dir = repo();
  const { sessions: s } = sessions();
  const a = await s.start({ cwd: dir, profileId: 'claudea' });
  s.rename(a.id, 'Fix the login page');
  await until(() => s.get(a.id).chatWorktree.branch === 'helm/fix-the-login-page');
  assert.equal(git(a.cwd, 'branch', '--show-current'), 'helm/fix-the-login-page');
  assert.ok(existsSync(a.cwd), 'the folder stays where the agent runs');

  const b = await s.start({ cwd: dir, profileId: 'claudea' });
  const named = [];
  s.on('session', (o) => { if (o.id === b.id && o.chatWorktree) named.push(o.chatWorktree.branch); });
  s.rename(b.id, 'Fix the login page');
  // One rename at a time per chat: a free name lands only after the taken one was tried.
  // A new title each time: the same title twice is no change and is not tried again.
  let tries = 0;
  await until(() => { s.rename(b.id, `Second try ${++tries}`); return s.get(b.id).chatWorktree.branch.startsWith('helm/second-try-'); });
  assert.ok(!named.includes('helm/fix-the-login-page'), 'the name is taken');

  const c = await s.start({ cwd: dir, profileId: 'claudea' });
  writeFileSync(join(c.cwd, 'x.txt'), 'x');
  git(c.cwd, 'add', 'x.txt');
  git(c.cwd, 'commit', '-qm', 'work');
  s.rename(c.id, 'Something new');
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(s.get(c.id).chatWorktree.branch, `helm/chat-${c.id}`, 'a branch with commits keeps its name');
  await s.stop();
});

test('a merged, idle chat loses its worktree; unmerged or uncommitted work keeps it', async () => {
  const dir = repo();
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  const w = () => s.get(chat.id).chatWorktree;
  assert.equal(await keepReason(w()), 'no commits', 'nothing done yet');

  writeFileSync(join(chat.cwd, 'feature.txt'), 'new\n');
  assert.equal(await keepReason(w()), 'no commits');
  git(chat.cwd, 'add', 'feature.txt');
  git(chat.cwd, 'commit', '-qm', 'feature');
  assert.equal(await keepReason(w()), 'unmerged');
  git(dir, 'merge', '-q', '--no-edit', w().branch);
  writeFileSync(join(chat.cwd, 'draft.txt'), 'half done\n');
  assert.equal(await keepReason(w()), 'uncommitted');
  assert.equal(await s.worktreeTidy(chat.id), false, 'uncommitted work keeps it');
  rmSync(join(chat.cwd, 'draft.txt'));
  assert.equal(await keepReason(w()), null, 'links and node_modules Helm made do not count');

  const removed = await s.worktreeTidy(chat.id);
  assert.equal(removed, true);
  assert.ok(!existsSync(chat.cwd), 'the folder is gone');
  assert.throws(() => git(dir, 'rev-parse', '--verify', `refs/heads/${w().branch}`), 'the merged branch is deleted');
  assert.equal(drivers[0].killed, true, 'its idle agent was let go first');

  // Reopened: the folder comes back before the agent starts.
  await s.input(chat.id, 'one more thing');
  await until(() => drivers.length === 2);
  assert.ok(existsSync(join(chat.cwd, 'feature.txt')), 'rebuilt from the base');
  assert.equal(git(chat.cwd, 'branch', '--show-current'), w().branch);
  assert.ok(existsSync(join(chat.cwd, 'node_modules', 'dep')));
  // Its old work is in the base already, so the rebuilt branch is not "merged".
  assert.equal(await s.worktreeTidy(chat.id), false);
  assert.ok(existsSync(chat.cwd), 'a rebuilt worktree stays until new work is merged');
  await s.stop();
});

test('a chat opened while its folder is being removed starts no agent there', async () => {
  // The app asks for the command menu again as the agent is let go. The
  // folder still existed, so an agent started in it, found it gone a
  // moment later and wrote a red "can't access working directory" error.
  const dir = repo();
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  git(chat.cwd, 'commit', '-q', '--allow-empty', '-m', 'feature');
  git(dir, 'merge', '-q', '--no-edit', s.get(chat.id).chatWorktree.branch);
  const tidy = s.worktreeTidy(chat.id);
  await until(() => drivers[0].killed);
  assert.deepEqual(await s.commands(chat.id), []);
  assert.equal(drivers.length, 1, 'the menu started no agent');
  const sent = s.input(chat.id, 'one more thing');
  await tidy;
  await sent;
  await until(() => drivers.length === 2);
  assert.ok(existsSync(chat.cwd), 'a message waits for the removal, then gets its folder back');
  await s.stop();
});

test('a chat quiet for an hour loses a worktree it never committed to', async () => {
  const dir = repo();
  const { sessions: s } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  const later = s.get(chat.id).updatedAt + UNUSED_MS;
  assert.equal(await s.worktreeTidy(chat.id, later - 1000), false, 'a chat just used keeps it');
  writeFileSync(join(chat.cwd, 'draft.txt'), 'half done\n');
  assert.equal(await s.worktreeTidy(chat.id, later), false, 'uncommitted work keeps it');
  rmSync(join(chat.cwd, 'draft.txt'));
  writeFileSync(join(chat.cwd, '.git-ignored'), '');
  writeFileSync(join(dir, '.git', 'info', 'exclude'), '.git-ignored\n');
  assert.equal(await s.worktreeTidy(chat.id, later), false, 'a file only this folder has keeps it');
  rmSync(join(chat.cwd, '.git-ignored'));
  assert.equal(await s.worktreeTidy(chat.id, later), true);
  assert.ok(!existsSync(chat.cwd), 'the folder is gone');

  const busy = await s.start({ cwd: dir, profileId: 'claudea' });
  git(busy.cwd, 'commit', '-q', '--allow-empty', '-m', 'mine');
  assert.equal(await s.worktreeTidy(busy.id), false, 'unmerged commits keep it while the chat is in use');
  await s.stop();
});

test('commits on another branch or on none, and another chat in the folder, keep a worktree', async () => {
  const dir = repo();
  const { sessions: s } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  const w = s.get(chat.id).chatWorktree, later = s.get(chat.id).updatedAt + UNUSED_MS;
  for (const checkout of [['-b', 'feature/login'], ['--detach']]) {
    git(chat.cwd, 'checkout', '-q', ...checkout);
    git(chat.cwd, 'commit', '-q', '--allow-empty', '-m', 'work');
    assert.equal(await s.worktreeTidy(chat.id, later), false, checkout[0]);
    git(chat.cwd, 'checkout', '-q', w.branch);
  }
  const guest = await s.start({ cwd: chat.cwd, profileId: 'claudea' });
  assert.equal(s.get(guest.id).chatWorktree, undefined);
  assert.equal(await s.worktreeTidy(chat.id, later), false, 'another chat works there');
  await s.kill(guest.id);
  assert.equal(await s.worktreeTidy(chat.id, later), true);
  await s.stop();
});

test('quiet for an hour with unmerged commits, the folder goes and the branch stays until merged', async () => {
  const dir = repo();
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  const w = () => s.get(chat.id).chatWorktree;
  writeFileSync(join(chat.cwd, 'mine.txt'), 'only on the branch\n');
  git(chat.cwd, 'add', 'mine.txt');
  git(chat.cwd, 'commit', '-qm', 'mine');
  const later = () => s.get(chat.id).updatedAt + UNUSED_MS;
  writeFileSync(join(chat.cwd, '.gitignore'), 'node_modules/\n.env\ndist/\n*.db\n');
  git(chat.cwd, 'commit', '-qam', 'ignore dist and databases');
  // Files git ignores may be a local database made there.
  writeFileSync(join(chat.cwd, 'local.db'), 'rows');
  assert.equal(await s.worktreeTidy(chat.id, later()), false, 'an ignored file of its own keeps the folder');
  rmSync(join(chat.cwd, 'local.db'));
  mkdirSync(join(chat.cwd, 'dist'));
  writeFileSync(join(chat.cwd, 'dist', 'app.js'), '');

  assert.equal(await s.worktreeTidy(chat.id, later()), true, 'built output does not keep it');
  assert.ok(!existsSync(chat.cwd), 'the folder is gone');
  assert.equal(git(dir, 'rev-parse', '--verify', `refs/heads/${w().branch}`).length, 40, 'the branch keeps the work');
  assert.equal(w().parked, true);
  assert.equal(await s.worktreeTidy(chat.id, later()), false, 'an unmerged parked branch stays');

  // Merged later: the branch goes too, and a message rebuilds from the base.
  git(dir, 'merge', '-q', '--no-edit', w().branch);
  assert.equal(await s.worktreeTidy(chat.id, later()), true);
  assert.throws(() => git(dir, 'rev-parse', '--verify', `refs/heads/${w().branch}`), 'the merged branch is deleted');
  assert.equal(w().parked, undefined);
  await s.input(chat.id, 'carry on');
  await until(() => drivers.length === 2);
  assert.ok(existsSync(join(chat.cwd, 'mine.txt')));
  await s.stop();
});

/** A chat with one commit of its own, quiet for an hour, so its folder is parked. */
async function parkedChat(s, dir) {
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  writeFileSync(join(chat.cwd, 'mine.txt'), 'only on the branch\n');
  git(chat.cwd, 'add', 'mine.txt');
  git(chat.cwd, 'commit', '-qm', 'mine');
  const later = () => s.get(chat.id).updatedAt + UNUSED_MS;
  assert.equal(await s.worktreeTidy(chat.id, later()), true);
  assert.equal(s.get(chat.id).chatWorktree.parked, true);
  return { chat, later, branch: s.get(chat.id).chatWorktree.branch };
}
const hasBranch = (dir, branch) => { try { git(dir, 'rev-parse', '--verify', `refs/heads/${branch}`); return true; } catch { return false; } };

test('deleting a parked chat removes its branch once the work is merged, and keeps it before', async () => {
  const dir = repo();
  const { sessions: s } = sessions();
  const kept = await parkedChat(s, dir);
  await s.kill(kept.chat.id);
  assert.ok(hasBranch(dir, kept.branch), 'unmerged work stays after the chat is deleted');

  const merged = await parkedChat(s, dir);
  git(dir, 'merge', '-q', '--no-edit', merged.branch);
  await s.kill(merged.chat.id);
  assert.ok(!hasBranch(dir, merged.branch), 'no chat is left to remove a merged branch later');
  await s.stop();
});

test('a crash after removing a parked folder retains its branch cleanup step', async () => {
  const dir = repo();
  const { sessions: s } = sessions();
  const { chat, later, branch } = await parkedChat(s, dir);
  const info = s.get(chat.id).chatWorktree;
  delete info.parked;
  info.parking = true;
  assert.equal(await s.worktreeTidy(chat.id, later()), false, 'unmerged work remains');
  assert.equal(info.parking, undefined);
  assert.equal(info.parked, true, 'recovery records that the folder removal completed');
  git(dir, 'merge', '-q', '--no-edit', branch);
  assert.equal(await s.worktreeTidy(chat.id, later()), true);
  assert.ok(!hasBranch(dir, branch));
  await s.stop();
});

test('a parked branch whose base branch went is removed once the current branch holds it', async () => {
  const dir = repo();
  git(dir, 'checkout', '-q', '-b', 'helm/parent');
  const { sessions: s } = sessions();
  const { chat, later, branch } = await parkedChat(s, dir);
  assert.equal(s.get(chat.id).chatWorktree.base, 'helm/parent');
  // The parent merges the work, then its own branch into main, and deletes it.
  git(dir, 'merge', '-q', '--no-edit', branch);
  git(dir, 'checkout', '-q', 'main');
  git(dir, 'merge', '-q', '--no-edit', 'helm/parent');
  git(dir, 'branch', '-q', '-D', 'helm/parent');
  assert.equal(await s.worktreeTidy(chat.id, later()), true);
  assert.ok(!hasBranch(dir, branch));
  assert.equal(s.get(chat.id).chatWorktree.parked, undefined);
  await s.stop();
});

test('a helper started with --worktree gets the record a chat has: linked, tidied and rebuilt', async () => {
  const dir = repo({ config: null });
  const { sessions: s, drivers } = sessions();
  const parent = await s.start({ cwd: dir, profileId: 'claudea' });
  const { session } = await s.delegate({ id: parent.id, profileId: 'helper', task: 'Fix the login bug', worktree: true });
  const w = () => s.get(session.id).chatWorktree;
  assert.equal(w().branch, 'helm/fix-the-login-bug');
  assert.equal(w().start, git(dir, 'rev-parse', 'HEAD'));
  assert.deepEqual(s.get(session.id).delegation.worktree, { path: w().path, branch: w().branch, base: 'main', repo: w().repo });
  assert.ok(existsSync(join(session.cwd, 'node_modules', 'dep')), 'packages are linked, not installed');
  assert.match(worktreeNote(s.get(session.id)), /the chat that started you merges it.*Never remove this worktree/);

  // The parent merges; the folder and branch go; a follow-up rebuilds them.
  git(session.cwd, 'commit', '-q', '--allow-empty', '-m', 'fix');
  git(dir, 'merge', '-q', '--no-edit', w().branch);
  drivers.find((d) => d.cwd === session.cwd).finish(s.events.activeTurn(session.id).turnId);
  await until(() => s.worktreeTidy(session.id));
  assert.ok(!existsSync(session.cwd));
  const before = drivers.length;
  await s.input(session.id, 'one more thing');
  await until(() => drivers.length > before);
  assert.ok(existsSync(session.cwd), 'the helper works again instead of failing on a missing folder');
  await s.stop();
});

test('a chat rebuilt after its branch and its base branch went starts from the current branch', async () => {
  // An old helper made from its parent's branch, both merged and deleted since.
  const dir = repo({ config: null });
  const record = { repo: dir, path: `${dir}-old-helper`, branch: 'helm/old-helper', base: 'helm/parent-gone', start: null };
  const rebuilt = await restoreChatWorktree(record);
  assert.equal(rebuilt.base, 'main');
  assert.equal(rebuilt.start, git(dir, 'rev-parse', 'HEAD'));
  assert.equal(git(record.path, 'branch', '--show-current'), 'helm/old-helper');
});

test('a folder removed by hand comes back from its branch; deleting a chat keeps unmerged work', async () => {
  const dir = repo();
  const { sessions: s, drivers } = sessions();
  const chat = await s.start({ cwd: dir, profileId: 'claudea' });
  writeFileSync(join(chat.cwd, 'mine.txt'), 'only on the branch\n');
  git(chat.cwd, 'add', 'mine.txt');
  git(chat.cwd, 'commit', '-qm', 'mine');
  await s.release(chat.id);
  git(dir, 'worktree', 'remove', '--force', chat.cwd);
  await s.input(chat.id, 'carry on');
  await until(() => drivers.length === 2);
  assert.ok(existsSync(join(chat.cwd, 'mine.txt')), 'checked out from its branch');

  await s.kill(chat.id);
  assert.ok(existsSync(chat.cwd), 'unmerged work stays after the chat is deleted');

  const empty = await s.start({ cwd: dir, profileId: 'claudea' });
  await s.kill(empty.id);
  assert.ok(!existsSync(empty.cwd), 'a chat that did nothing takes its worktree along');
  await s.stop();
});

test('a restart closes an idle agent whose folder was removed by hand, and does not rebuild it', async () => {
  const dir = repo();
  const events = new EventLog(join(process.env.HELM_DIR, 'events-gone'));
  const closed = [];
  const drivers = [];
  const make = () => new Sessions({
    events,
    // Every hosted agent outlived the old daemon.
    procHost: Object.assign(new EventEmitter(), { hasProc: () => true, procPipe: () => null, close: async (id) => { closed.push(id); } }),
    makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.push(d); return d; },
  });
  const first = make();
  const chat = await first.start({ cwd: dir, profileId: 'claudea' });
  const kept = await first.start({ cwd: dir, profileId: 'claudea' });
  first.flush();
  git(dir, 'worktree', 'remove', '--force', chat.cwd);

  const next = make();
  drivers.length = 0;
  await next.resume();
  assert.ok(!existsSync(chat.cwd), 'the folder stays gone');
  assert.ok(closed.includes(chat.id), 'its agent is closed');
  assert.ok(!closed.includes(kept.id) && drivers.some((d) => d.env.HELM_SESSION_ID === kept.id), 'the other one is reattached');
  assert.ok(!drivers.some((d) => d.env.HELM_SESSION_ID === chat.id));
  assert.equal(next.get(chat.id).status, 'idle');

  await next.input(chat.id, 'carry on');
  await until(() => drivers.some((d) => d.env.HELM_SESSION_ID === chat.id));
  assert.ok(existsSync(chat.cwd), 'its next message rebuilds the folder');
  assert.ok(existsSync(kept.cwd));
  await next.stop();
  await first.stop();
});

test('a ship marker keeps a worktree only while its process lives', async () => {
  const { markShipping, shipping } = await import('../packages/connect/src/chat-worktree.js');
  const { spawn, execFileSync } = await import('node:child_process');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'helm-ship-mark-'));
  try {
    execFileSync('git', ['init', '-q', dir]);
    assert.equal(await shipping(dir), false);
    const unmark = await markShipping(dir);
    assert.equal(await shipping(dir), true);
    unmark();
    assert.equal(await shipping(dir), false);
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await markShipping(dir, child.pid);
    await new Promise((done) => child.once('exit', done));
    assert.equal(await shipping(dir), false, 'a dead ship does not hold the folder');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
