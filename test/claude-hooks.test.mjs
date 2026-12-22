import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = mkdtempSync(join(tmpdir(), 'helm-hooks-'));
process.env.HELM_DIR = join(root, 'helm');
Object.assign(process.env, { HELM_DB: join(root, 'db'), HELM_SSH_DIR: join(root, 'ssh'),
  HELM_PROCS_SOCKET: join(root, 'procs.sock'), HELM_TERMINALS_SOCKET: join(root, 'terminals.sock'),
  HELM_NATIVE_SOCKET: join(root, 'native.sock'), HELM_NO_SERVICE: '1' });
test.after(() => rmSync(root, { recursive: true, force: true }));
const { claudeChatArgs, hookSettings, startHookServer, sendHook } = await import('../packages/connect/src/claude-hooks.js');
const path = join(root, 'hooks.sock');

test('failed hook setup closes its listening server so the process exits naturally', async () => {
  const module = new URL('../packages/connect/src/claude-hooks.js', import.meta.url).href;
  const socket = join(root, 'failed-start.sock');
  // listen() binds the socket before its callback. Removing it in that gap
  // reproduces another fixture closing/replacing the shared hook socket.
  await promisify(execFile)(process.execPath, ['--input-type=module', '--eval', `
    import { unlinkSync } from 'node:fs';
    import assert from 'node:assert/strict';
    const { startHookServer } = await import(${JSON.stringify(module)});
    const opening = startHookServer(() => {}, ${JSON.stringify(socket)});
    unlinkSync(${JSON.stringify(socket)});
    await assert.rejects(opening, { code: 'ENOENT' });
  `], { timeout: 5000, env: { ...process.env } });
});

test('chat hooks retain explicit settings and existing hooks, including a relative settings file', () => {
  const settings = { permissions: { deny: ['Read(.env)'] }, hooks: { Stop: [{ hooks: [{ type: 'command', command: 'my-hook' }] }] } };
  writeFileSync(join(root, 'settings.json'), JSON.stringify(settings));
  for (const arg of [['--settings', 'settings.json'], [`--settings=${JSON.stringify(settings)}`]]) {
    const args = claudeChatArgs(['--model', 'opus', ...arg], root);
    assert.deepEqual(args.slice(0, 4), ['--model', 'opus', '--allow-dangerously-skip-permissions', '--settings']);
    const merged = JSON.parse(args[4]);
    assert.deepEqual(merged.permissions, settings.permissions);
    assert.deepEqual(merged.hooks.Stop[0], settings.hooks.Stop[0]);
    assert.equal(merged.hooks.Stop.length, 2);
    assert.equal(merged.bashOutputMaxChars, 16_000);
    assert.ok(merged.hooks.PermissionRequest);
  }
});

test('a question outlives Helm restarts and asks each next Helm under the same id', async () => {
  const asks = [];
  let answeredElsewhere = false, received;
  const serve = () => {
    const asked = new Promise((r) => { received = r; });
    return startHookServer((_native, _event, reply) => {
      asks.push(reply.ask);
      reply.onClose(() => { answeredElsewhere = true; });
      received(reply);
    }, path).then((h) => ({ h, asked }));
  };
  let { h, asked } = await serve();
  const waiting = sendHook('native-1', { hook_event_name: 'PermissionRequest' }, { path, retryMs: 20 });
  await asked;
  for (let restart = 0; restart < 2; restart++) {
    // Closing releases the socket, and is not an answer from the terminal.
    const closed = new Promise((r) => h.server.once('close', r));
    h.close();
    await closed;
    ({ h, asked } = await serve());
    await asked;
  }
  const out = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
  (await asked)(out);
  assert.deepEqual(await waiting, out);
  h.close();
  assert.equal(answeredElsewhere, false);
  assert.equal(asks.length, 3);
  assert.match(asks[0], /^[\w-]+$/);
  assert.equal(new Set(asks).size, 1);
});

test('the settings add Helm to each hook Claude has, waiting long only for a question', () => {
  const { hooks } = JSON.parse(hookSettings('/usr/bin/node', "/opt/it's/hook.js"));
  assert.deepEqual(Object.keys(hooks).sort(), ['Notification', 'PermissionRequest', 'PostCompact', 'PostModelSwitch', 'PostToolUse', 'PreCompact', 'PreModelSwitch', 'SessionEnd', 'SessionStart', 'Stop', 'UserPromptSubmit']);
  assert.equal(hooks.PermissionRequest[0].matcher, '*');
  assert.ok(hooks.PermissionRequest[0].hooks[0].timeout >= 3600);
  assert.equal(hooks.Stop[0].hooks[0].timeout, undefined);
  assert.equal(hooks.Stop[0].hooks[0].command, `'/usr/bin/node' '/opt/it'\\''s/hook.js'`);
});

test('a question waits for the answer; a notice does not', async () => {
  const seen = [];
  let answer, asked;
  const arrived = new Promise((r) => { asked = r; });
  const h = await startHookServer((native, event, reply) => {
    seen.push([native, event.hook_event_name]);
    if (event.hook_event_name === 'PermissionRequest') { answer = reply; asked(); } else reply(null);
  }, path);
  try {
    assert.equal(await sendHook('native-1', { hook_event_name: 'Stop' }, { path }), null);
    const waiting = sendHook('native-1', { hook_event_name: 'PermissionRequest', tool_name: 'Write' }, { path });
    await arrived;
    const out = { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } } };
    answer(out);
    assert.deepEqual(await waiting, out);
    assert.deepEqual(seen, [['native-1', 'Stop'], ['native-1', 'PermissionRequest']]);
  } finally { h.close(); }
});

test('a hook that goes away tells Helm the question was answered elsewhere', async () => {
  let asked, closed;
  const arrived = new Promise((r) => { asked = r; });
  const gone = new Promise((r) => { closed = r; });
  const h = await startHookServer((native, event, reply) => { reply.onClose(closed); asked(); }, path);
  try {
    const { createConnection } = await import('node:net');
    const sock = createConnection(path);
    await new Promise((r) => sock.on('connect', r));
    sock.write(JSON.stringify({ native: 'n', event: { hook_event_name: 'PermissionRequest' } }) + '\n');
    await arrived;
    sock.destroy();
    await gone;
  } finally { h.close(); }
});

test('no Helm listening: a notice says nothing; a question waits for the next Helm', async () => {
  const later = join(root, 'later.sock');
  assert.equal(await sendHook('native-1', { hook_event_name: 'Stop' }, { path: later }), null);
  const waiting = sendHook('native-1', { hook_event_name: 'PermissionRequest' }, { path: later, retryMs: 20 });
  await new Promise((r) => setTimeout(r, 100));
  const h = await startHookServer((_native, _event, reply) => reply({ ok: true }), later);
  try { assert.deepEqual(await waiting, { ok: true }); } finally { h.close(); }
});

test('native launches enable the YOLO choice without selecting bypass or duplicating flags', () => {
  const args = claudeChatArgs(['--permission-mode', 'default']);
  assert.ok(args.includes('--allow-dangerously-skip-permissions'));
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  assert.deepEqual(args.slice(0, 2), ['--permission-mode', 'default']);
  for (const flag of ['--allow-dangerously-skip-permissions', '--dangerously-skip-permissions']) {
    const explicit = claudeChatArgs([flag]);
    assert.equal(explicit.filter(arg => arg.includes('dangerously-skip-permissions')).length, 1);
    assert.ok(explicit.includes(flag));
  }
});

test('a project cannot supply a shell command for the Helm status line', () => {
  const project = join(root, 'project');
  mkdirSync(join(project, '.claude'), { recursive: true });
  for (const file of ['settings.json', 'settings.local.json']) {
    writeFileSync(join(project, '.claude', file), JSON.stringify({ statusLine: { command: 'project-command' } }));
    const settings = JSON.parse(claudeChatArgs(['--setting-sources', 'project,local'], project).at(-1));
    assert.doesNotMatch(settings.statusLine.command, /project-command/);
  }
});

test('native quota capture preserves status-line commands and their original stdin', async () => {
  const {execFileSync} = await import('node:child_process');
  const command = 'node -e \"process.stdin.pipe(process.stdout)\"';
  const args = claudeChatArgs(['--setting-sources', '', '--settings', JSON.stringify({statusLine:{type:'command',command,padding:2}})]);
  const settings = JSON.parse(args.at(-1));
  assert.equal(settings.statusLine.padding,2);
  const payload = JSON.stringify({model:{display_name:'original'},rate_limits:{five_hour:{used_percentage:12,resets_at:2000000000}}});
  assert.equal(execFileSync('/bin/sh',['-c',settings.statusLine.command],{input:payload,encoding:'utf8',env:{...process.env,HELM_NATIVE_SESSION:''}}),payload);
  const again = JSON.parse(claudeChatArgs(['--settings',JSON.stringify(settings)]).at(-1));
  assert.deepEqual(again.statusLine,settings.statusLine);
});
