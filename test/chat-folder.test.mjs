import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { inputDeliveryNote } from '../packages/protocol/reliable-input.js';

// A chat lives in its folder and must not die of it: a symlink removed, a
// folder renamed, a folder deleted, or a folder changed on purpose.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'helm-chat-folder-')));
process.env.HELM_DIR = join(root, 'helm');
process.env.HELM_NO_SERVICE = '1';
mkdirSync(process.env.HELM_DIR, { recursive: true });
test.after(() => rmSync(root, { recursive: true, force: true }));
const claudeHome = join(root, 'claude-home');
const codexHome = join(root, 'codex-home');
writeFileSync(join(process.env.HELM_DIR, 'profiles.json'), JSON.stringify({
  version: 1,
  profiles: [
    { id: 'claudea', label: 'Claude', engine: 'claude', cmd: 'claude', args: [], env: { CLAUDE_CONFIG_DIR: claudeHome }, source: 'alias' },
    { id: 'codexa', label: 'Codex', engine: 'codex', cmd: 'codex', args: [], env: { CODEX_HOME: codexHome }, source: 'alias' },
  ],
}));

const { Sessions } = await import('../packages/connect/src/sessions.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { MachineInputDelivery } = await import('../packages/connect/src/machine-input-delivery.js');
const { claudeKey, recordedFolder, findMovedFolder } = await import('../packages/connect/src/chat-folder.js');

class StubRuntime extends EventEmitter {
  async read() { return { text: '' }; }
  watch() {}
  async listLive() { return new Map(); }
}

class FakeDriver extends EventEmitter {
  constructor(opts) { super(); Object.assign(this, opts); this.engineSessionId ??= randomUUID(); this.pending = new Map(); this.status = 'idle'; }
  async start() { this.started = true; }
  get recordsInputAtWrite() { return true; }
  async send(text, { beforeWrite } = {}) {
    if (this.refusal) throw this.refusal;
    beforeWrite?.();
    this.sent = (this.sent ?? []).concat(text);
  }
  async kill() { this.killed = true; }
}

const until = async (fn, ms = 5000) => {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

let n = 0;
/** One Helm daemon; `restart()` is the next one, reading the same records. */
function helm() {
  const events = new EventLog(join(process.env.HELM_DIR, `events-${n++}`));
  const drivers = [];
  const make = (hasProc = () => false) => {
    const s = new Sessions(new StubRuntime(), {
      events,
      procHost: Object.assign(new EventEmitter(), { hasProc }),
      makeDriver: (engine, opts) => { const d = new FakeDriver({ engine, ...opts }); drivers.push(d); return d; },
    });
    // Never walk the real home in a test: look only where the test puts folders.
    s.folderCandidates = async () => [];
    return s;
  };
  return { events, drivers, make, of: (id) => drivers.filter((d) => d.env.HELM_SESSION_ID === id).at(-1) };
}

const work = () => realpathSync(mkdtempSync(join(root, 'work-')));
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A Claude conversation as Claude files it: under its folder's real path. */
function claudeConversation(cwd, id) {
  const dir = join(claudeHome, 'projects', claudeKey(cwd));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  writeFileSync(file, `${JSON.stringify({ type: 'user', cwd, sessionId: id, message: { content: 'hi' } })}\n`);
  return file;
}

/** A chat that has run once, so it has history to keep. */
async function ranChat(h, sessions, cwd, profileId = 'claudea') {
  const chat = await sessions.start({ cwd, profileId });
  await sessions.input(chat.id, 'first');
  await until(() => h.of(chat.id)?.sent?.length);
  finish(h, sessions, chat.id);
  const s = sessions.get(chat.id);
  assert.ok(s.engineSessionId);
  // The folder's identity is noted as the agent starts; git's part is read after.
  await until(() => s.folderStamp && (!existsSync(join(cwd, '.git')) || s.folderKeys?.length));
  sessions.flush();
  return s;
}

/** The agent ends its turn. */
function finish(h, sessions, id) {
  const d = h.of(id);
  const turnId = sessions.events.activeTurn(id)?.turnId;
  d.emit('event', { type: 'turn.done', turnId, status: 'ok' });
  d.emit('event', { type: 'status', status: 'idle' });
}

const messages = (events, id) => events.tail(id, 0).filter((e) => e.type === 'error' && e.kind === 'folder');

test('a chat started through a symlink saves the real folder', async () => {
  const h = helm();
  const sessions = h.make();
  const real = join(work(), 'project');
  mkdirSync(real);
  const link = join(root, `link-${n}`);
  symlinkSync(real, link);
  const chat = await sessions.start({ cwd: link, profileId: 'claudea' });
  assert.equal(chat.cwd, real, 'the record holds the folder, not the symlink');
  assert.equal(chat.title, link.split('/').pop(), 'the title still says what the owner typed');
  await sessions.stop();
});

test('symlink removed: an older chat moves to the folder the AI recorded, and keeps its history', async () => {
  const h = helm();
  const first = h.make();
  const real = join(work(), 'ra2-native');
  mkdirSync(real);
  const link = join(root, `ra2-link-${n}`);
  symlinkSync(real, link);
  const s = await ranChat(h, first, real);
  // As an older Helm saved it: the symlink path, not the real one.
  s.cwd = link;
  first.pin(s.id, false);
  first.flush();
  claudeConversation(real, s.engineSessionId);
  unlinkSync(link);

  const next = h.make();
  await next.input(s.id, 'carry on');
  await until(() => h.of(s.id)?.sent?.includes('carry on'));
  assert.equal(h.of(s.id).cwd, real, 'the agent starts in the real folder');
  assert.equal(next.get(s.id).cwd, real, 'the chat record follows');
  assert.equal(next.get(s.id).folderLost, undefined);
  const said = messages(h.events, s.id);
  assert.match(said.at(-1).message, /is missing\. Helm found it at .*ra2-native, so this chat works there now\./);
  assert.equal(said.at(-1).tone, 'note', 'news, not a failure');
  await next.stop();
  await first.stop();
});

test('folder renamed: the chat finds it by inode, and Claude resumes there from a hard link', async () => {
  const h = helm();
  const first = h.make();
  const parent = work();
  const before = join(parent, 'game');
  mkdirSync(before);
  const s = await ranChat(h, first, before);
  const old = claudeConversation(before, s.engineSessionId);
  // A second chat in a folder inside it moves along.
  const inner = join(before, 'docs');
  mkdirSync(inner);
  const other = await ranChat(h, first, inner);
  await first.stop();
  const after = join(parent, 'game-renamed');
  renameSync(before, after);

  const next = h.make();
  await next.input(s.id, 'carry on');
  await until(() => h.of(s.id)?.sent?.includes('carry on'));
  assert.equal(h.of(s.id).cwd, after);
  assert.equal(next.get(s.id).cwd, after);
  assert.equal(next.get(other.id).cwd, join(after, 'docs'), 'a chat in a folder inside it moves too');
  const moved = join(claudeHome, 'projects', claudeKey(after), `${s.engineSessionId}.jsonl`);
  assert.ok(existsSync(moved), 'Claude finds the conversation under the new folder');
  assert.equal(statSync(moved).ino, statSync(old).ino, 'one file under two names, so no turn is lost');
  await next.stop();
});

test('folder deleted: the chat continues in a private empty folder and keeps its history', async () => {
  const h = helm();
  const first = h.make();
  const gone = join(work(), 'deleted-project');
  mkdirSync(gone);
  const s = await ranChat(h, first, gone);
  claudeConversation(gone, s.engineSessionId);
  await first.stop();
  rmSync(gone, { recursive: true });

  const next = h.make();
  await next.input(s.id, 'a helper result');
  const temporary = join(process.env.HELM_DIR, 'folder-missing', s.id);
  assert.equal(h.of(s.id).cwd, temporary);
  assert.deepEqual(h.of(s.id).sent, ['a helper result']);
  const lost = next.get(s.id).folderLost;
  assert.ok(lost && lost.path.endsWith('deleted-project'), 'the app can show the missing folder');
  const said = messages(h.events, s.id);
  assert.equal(said.length, 1);
  assert.match(said[0].message, /This chat works in an empty folder for now/);
  assert.notEqual(said[0].tone, 'note');
  const chosen = join(work(), 'chosen-project');
  mkdirSync(chosen);
  finish(h, next, s.id);
  await next.changeFolder(s.id, chosen);
  assert.equal(next.get(s.id).folderLost, undefined);
  await next.input(s.id, 'a helper result');
  assert.equal(h.of(s.id).cwd, chosen);
  assert.deepEqual(h.of(s.id).sent, ['a helper result']);
  assert.ok(existsSync(join(claudeHome, 'projects', claudeKey(chosen), `${s.engineSessionId}.jsonl`)));
  await next.stop();
});

test('a shared Codex process does not keep a closed chat tied to a deleted folder', async t => {
  const h = helm(), first = h.make();
  const cwd = join(work(), 'codex-project');
  mkdirSync(cwd);
  const chat = await ranChat(h, first, cwd, 'codexa');
  await first.stop();
  rmSync(cwd, { recursive: true });

  const next = h.make(() => true);
  t.after(() => next.stop());
  const inbox = new MachineInputDelivery(next, { dir: join(root, 'codex-folder-input') });
  t.after(() => inbox.stop());
  assert.equal(inbox.enabled, false);
  const result = await inbox.deliver({ id: chat.id, messageId: 'a'.repeat(32), data: 'keep working' });
  assert.equal(result.legacyDelivery, true);
  assert.equal(h.of(chat.id).cwd, join(process.env.HELM_DIR, 'folder-missing', chat.id));
  assert.match(next.get(chat.id).folderLost?.path ?? '', /codex-project$/);
  assert.ok(inputDeliveryNote(result).includes(`The folder ${cwd} is gone. The agent now works in an empty folder.`));
  assert.ok(messages(h.events, chat.id).some(event => event.message.includes('This chat works in an empty folder for now.')));
});

test('picking a shared folder releases every waiting numbered message once', async t => {
  const h = helm();
  const sessions = h.make();
  t.after(() => sessions.stop());
  const gone = work(), chosen = work();
  const chat = await ranChat(h, sessions, gone);
  const other = await ranChat(h, sessions, gone);
  const original = h.of(chat.id);
  const otherOriginal = h.of(other.id);
  original.emit('event', { type: 'status', status: 'working' });
  otherOriginal.emit('event', { type: 'status', status: 'working' });
  const delivery = new NumberedInputDelivery(sessions, { dir: join(root, 'folder-delivery') });
  t.after(() => delivery.stop());
  const messageId = '8'.repeat(32);
  const otherId = '9'.repeat(32);
  await delivery.deliver({ id: chat.id, data: 'wait for the folder', delivery: 'queue', messageId });
  await delivery.deliver({ id: other.id, data: 'wait here too', delivery: 'queue', messageId: otherId });
  rmSync(gone, { recursive: true });
  // A saved queue can contain an earlier refusal by a driver that could
  // not start in a missing folder. The owner can still move both holds.
  original.refusal = otherOriginal.refusal = Object.assign(new Error(`The folder ${gone} does not exist on this machine.`), {
    code: 'chat_folder_missing', deliveryNotSent: true,
  });
  original.emit('event', { type: 'status', status: 'idle' });
  otherOriginal.emit('event', { type: 'status', status: 'idle' });
  await until(() => [chat, other].every(item => sessions.get(item.id).queuePaused));
  await new Promise(setImmediate);
  assert.equal(delivery.status(messageId).delivery.state, 'queued');
  assert.deepEqual(original.sent, ['first']);
  await sessions.changeFolder(chat.id, chosen);
  assert.equal(sessions.get(other.id).queuePaused, false);
  await until(() => h.of(chat.id).cwd === chosen && h.of(chat.id).sent?.length);
  await until(() => h.of(other.id).cwd === chosen && h.of(other.id).sent?.length);
  assert.equal(h.of(chat.id).cwd, chosen);
  assert.deepEqual(h.of(chat.id).sent, ['wait for the folder']);
  assert.deepEqual(h.of(other.id).sent, ['wait here too']);
  assert.equal(delivery.status(messageId).delivery.accepted, false);
});

test('folder deleted, repo cloned again elsewhere: found by its git identity', async () => {
  const h = helm();
  const first = h.make();
  const repo = join(work(), 'app');
  mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.email', 't@t');
  git(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'first');
  const s = await ranChat(h, first, repo, 'codexa');
  await first.stop();
  const again = join(work(), 'app-fresh');
  execFileSync('git', ['clone', '-q', repo, again], { stdio: 'ignore' });
  rmSync(repo, { recursive: true });

  const next = h.make();
  next.folderCandidates = async () => [{ path: again, repo: true }];
  await next.input(s.id, 'carry on');
  await until(() => h.of(s.id)?.sent?.includes('carry on'));
  assert.equal(h.of(s.id).cwd, again, 'Codex resumes by id, in the fresh clone');
  assert.equal(next.get(s.id).cwd, again);
  await next.stop();
});

test('git identity picks one matching repo, and leaves several for the owner', async () => {
  const one = (keys) => async (dirs) => Object.fromEntries(dirs.map((d) => [d, keys[d] ?? []]));
  const found = await findMovedFolder({
    missing: '/x/app', keys: ['root:abc'],
    folders: async () => [{ path: '/y/app-new', repo: true }, { path: '/y/other', repo: true }],
    keysOf: one({ '/y/app-new': ['root:abc'], '/y/other': ['root:def'] }),
  });
  assert.deepEqual([found.found, found.how], ['/y/app-new', 'repo']);
  const many = await findMovedFolder({
    missing: '/x/app', keys: ['root:abc'],
    folders: async () => [{ path: '/y/a', repo: true }, { path: '/y/b', repo: true }],
    keysOf: one({ '/y/a': ['root:abc'], '/y/b': ['root:abc'] }),
  });
  assert.equal(many.found, null, 'two clones: Helm does not guess');
  assert.deepEqual(many.candidates, ['/y/a', '/y/b']);
  const named = await findMovedFolder({
    missing: '/x/app', keys: ['root:abc'],
    folders: async () => [{ path: '/y/a', repo: true }, { path: '/z/app', repo: true }],
    keysOf: one({ '/y/a': ['root:abc'], '/z/app': ['root:abc'] }),
  });
  assert.equal(named.found, '/z/app', 'the one with the same name wins');
});

test('the folders Claude and Codex recorded', () => {
  const dir = work();
  const claude = join(dir, 'c.jsonl');
  writeFileSync(claude, ['{"cwd":"/old","type":"user"}', '{"cwd":"/real/path \\"q\\"","type":"assistant"}', ''].join('\n'));
  assert.equal(recordedFolder('claude', claude), '/real/path "q"', 'the last line wins');
  const codex = join(dir, 'x.jsonl');
  writeFileSync(codex, ['{"type":"session_meta","payload":{"id":"1","cwd":"/first"}}', '{"type":"turn_context","payload":{"cwd":"/later","model":"m"}}', ''].join('\n'));
  assert.equal(recordedFolder('codex', codex), '/later');
  assert.equal(recordedFolder('pi', codex), null);
});

test('change folder on purpose: one command moves the chat and its folder mates', async () => {
  const h = helm();
  const sessions = h.make();
  const from = join(work(), 'from');
  mkdirSync(from);
  const s = await ranChat(h, sessions, from);
  const mate = await ranChat(h, sessions, from);
  const old = claudeConversation(from, s.engineSessionId);
  const to = join(work(), 'to');
  mkdirSync(to);
  const ran = h.of(s.id);

  // Working: the step finishes first.
  sessions.get(s.id).status = 'working';
  await assert.rejects(sessions.changeFolder(s.id, to), /The chat is working\. Change the folder when it stops\./);
  sessions.get(s.id).status = 'idle';

  await assert.rejects(sessions.changeFolder(s.id, join(to, 'nope')), /does not exist on this machine/);
  const r = await sessions.changeFolder(s.id, to);
  assert.equal(r.session.cwd, to);
  assert.deepEqual(new Set(r.moved), new Set([s.id, mate.id]), 'the other chat in that folder moved too');
  assert.ok(ran.killed, 'the idle agent stops, so the next one starts in the new folder');
  await sessions.input(s.id, 'next');
  await until(() => h.of(s.id) !== ran && h.of(s.id)?.sent?.includes('next'));
  assert.equal(h.of(s.id).cwd, to);
  assert.equal(statSync(join(claudeHome, 'projects', claudeKey(to), `${s.engineSessionId}.jsonl`)).ino, statSync(old).ino);
  assert.match(messages(h.events, s.id).at(-1).message, /The folder of this chat is now .*\/to\. 1 other chat in that folder moved too\./);

  const only = join(work(), 'only');
  mkdirSync(only);
  const alone = await sessions.changeFolder(mate.id, only, { all: false });
  assert.deepEqual(alone.moved, [mate.id]);
  assert.equal(sessions.get(s.id).cwd, to, '--only leaves the others');
  await sessions.stop();
});

test('a quick chat chooses its project while working and resumes there with the same history', async t => {
  const h = helm(), sessions = h.make();
  t.after(() => sessions.stop());
  const parent = work();
  const chat = await sessions.start({ quick: true, profileId: 'claudea' });
  const first = h.of(chat.id);
  const old = claudeConversation(chat.cwd, chat.engineSessionId);
  await sessions.input(chat.id, 'Build Atlas');
  await until(() => first.sent?.length);
  first.emit('event', { type: 'status', status: 'working' });
  const sibling = await sessions.start({ cwd: chat.cwd, profileId: 'claudea' });
  const project = join(parent, 'Atlas');
  const options = { sketch: true, name: 'Atlas' };
  await assert.rejects(sessions.changeFolder(chat.id, parent, { sketch: true, name: '../escape' }), /separator/);
  const placed = await sessions.changeFolder(chat.id, parent, options);
  assert.equal(placed.session.cwd, project);
  assert.equal(placed.session.quick, false);
  assert.equal(sessions.get(sibling.id).cwd, first.cwd);
  assert.ok(!first.killed);
  await assert.rejects(sessions.changeFolder(chat.id, parent, { sketch: true, name: 'Wrong' }), /already works/);
  assert.ok(!existsSync(join(parent, 'Wrong')));
  await sessions.input(chat.id, 'continue', { delivery: 'queue' });
  finish(h, sessions, chat.id);
  await until(() => h.of(chat.id)?.sent?.includes('continue'));
  assert.equal(h.of(chat.id).cwd, project);
  assert.equal(statSync(join(claudeHome, 'projects', claudeKey(project), `${chat.engineSessionId}.jsonl`)).ino, statSync(old).ino);
  finish(h, sessions, chat.id);
  await sessions.stop();
  const next = h.make();
  t.after(() => next.stop());
  assert.equal(next.get(chat.id).cwd, project);
  const other = await next.start({ quick: true, profileId: 'claudea' });
  await next.changeFolder(other.id, project, { sketch: true });
  await next.kill(other.id);
  assert.ok(existsSync(project));
});
