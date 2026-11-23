import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { build, transform } from 'esbuild';
import { fileURLToPath } from 'node:url';
import { askPreview } from '../packages/connect/src/notify.js';

const load = async (path) => {
  const source = await readFile(new URL(path, import.meta.url), 'utf8');
  const { code } = path.endsWith('/problem.ts')
    ? { code: (await build({ entryPoints: [fileURLToPath(new URL(path, import.meta.url))], bundle: true, write: false, format: 'esm' })).outputFiles[0].text }
    : await transform(source, { loader: 'ts', format: 'esm' });
  return import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
};
const { canResendProblem, plainProblem, plainError } = await load('../apps/web/src/session/problem.ts');
const { apply, emptyLog } = await load('../apps/web/src/session/types.ts');
const { isBrowserKey } = await load('../apps/web/src/browserKeys.ts');

test('a CLI failure keeps the original text for Details', () => {
  const raw = 'claude exited with code 1: No conversation found with session ID: c11b0faa-9520-4551-a2b0-6dd8c3971a7f';
  const p = plainProblem('error', raw);
  assert.equal(p.title, 'Saved chat missing');
  assert.equal(p.action, undefined);
  assert.match(p.text, /Start a new chat/);
  assert.equal(canResendProblem(raw), false);
  assert.equal(p.raw, raw);
  assert.match(plainError('Error: 401 Unauthorized'), /signed out/);
  assert.match(plainError('API Error: 529 Overloaded'), /busy/);
});

test('an unknown failure uses a safe message', () => {
  const raw = 'codex exited with code 2: the frobnicator 3f2a9c1e-1111-2222-3333-444455556666 jammed';
  const p = plainProblem('error', raw);
  assert.match(p.text, /agent stopped/);
  assert.equal(p.raw, raw);
});

test('a safety block says so in the title and the text', () => {
  const raw = 'This content was flagged for possible cybersecurity risk. If this seems wrong, try rephrasing your request. If you’re doing authorized security work that requires more cyber permissive safeguards, apply for Daybreak access via https://platform.openai.com/settings/organization/status-and-access before retrying.';
  const p = plainProblem('error', raw);
  assert.equal(p.title, 'Blocked for safety');
  assert.match(p.text, /blocked this reply for safety/);
  assert.equal(p.action, undefined);
  assert.equal(canResendProblem(raw), false);
  assert.equal(p.raw, raw);
  assert.match(plainError('API Error: Claude Code is unable to respond to this request, which appears to violate our Usage Policy'), /for safety/);
});

test('a limit says when it resets; a restart and a stop say what to do', () => {
  assert.match(plainProblem('limited', 'Claude AI usage limit reached|1791312600').text, /resets at/);
  assert.equal(plainProblem('restart', 'The agent stopped.').action, 'Continue');
  assert.equal(plainProblem('restart', 'The agent stopped.').title, 'Response interrupted');
  assert.doesNotMatch(plainProblem('restart', 'The agent stopped.').text, /Helm restarted|paused/);
  assert.equal(plainProblem('interrupted', 'The task was stopped.').text, 'You stopped this task.');
});

test('provider internal errors and rejected models explain how to recover', () => {
  const internal = 'Client error: Protocol error (invalid_argument): an internal error occurred (trace ID: d0ebd00c684f0c6c1cd575844e2e38aa)';
  const unavailable = JSON.stringify({ type: 'error', status: 400, error: { type: 'invalid_request_error', message: "The 'gpt-6.1-sol' model is not supported when using Codex with a ChatGPT account." } });
  assert.match(plainProblem('error', internal).text, /AI service.*Select another model/);
  assert.equal(plainProblem('error', internal).raw, internal);
  assert.match(plainProblem('error', unavailable).text, /account cannot use this model/);
  assert.equal(plainProblem('error', unavailable).changeModel, true);
  assert.equal(plainProblem('error', unavailable).raw, unavailable);
  assert.equal(plainProblem('error', unavailable).changeModel, true);
  assert.equal(plainError('The model is at capacity.'), 'This model is busy. Try again later.');
  assert.match(plainError('an image in the conversation could not be processed'), /JPEG or PNG/);
  assert.match(plainError('No API key found'), /Set the account key/);
});

test('a missing folder names the path and says where to restore it', () => {
  const raw = 'pi exited with code 1: The folder /home/why/offline project does not exist on this machine';
  const p = plainProblem('error', raw);
  assert.equal(p.title, 'Chat folder missing');
  assert.equal(p.text, 'Restore the folder /home/why/offline project on the chat’s machine. Then try again.');
  assert.equal(p.raw, raw);
});

test('a reconnect or an unknown send offers a safe next step', () => {
  const reconnect = plainProblem('error', 'Helm did not reconnect to the agent: connection timed out');
  assert.equal(reconnect.action, 'Check connection');
  assert.match(reconnect.text, /holds new messages/);
  const unknown = plainProblem('error', "Helm could not confirm delivery. Check the agent's work before sending this again.");
  assert.equal(unknown.action, 'Continue');
  assert.match(unknown.text, /release any waiting messages/);
  assert.equal(canResendProblem('Helm could not confirm delivery.'), false);
  const folder = plainProblem('error', 'the folder /tmp/one does not exist on this machine');
  assert.equal(folder.title, 'Chat folder missing');
  assert.match(folder.text, /Restore the folder \/tmp\/one/);
  assert.equal(folder.newChat, 'folder');
  assert.equal(plainProblem('limited', 'Free usage limit reached').changeModel, true);
});

test('reconnect notices stay separate from the result of the reply', () => {
  const state = emptyLog();
  apply(state, { seq: 1, at: 1, type: 'turn.start', turnId: 'a', text: 'Answer me' });
  apply(state, { seq: 2, at: 2, type: 'error', kind: 'retrying', message: 'Reconnecting... 1/5' });
  apply(state, { seq: 3, at: 3, type: 'error', kind: 'retrying', message: 'Reconnecting... 2/5' });
  assert.equal(state.turns[0].items.length, 1);
  assert.equal(state.turns[0].items[0].status, 'streaming');
  apply(state, { seq: 4, at: 4, type: 'turn.done', turnId: 'a', status: 'error', error: 'The service did not answer.' });
  assert.equal(state.turns[0].items[0].status, 'ok');
  assert.equal(state.turns[0].done.error, 'The service did not answer.');
});

test('browser keys are caught; editing and finding keys are not', () => {
  const key = (k, o = {}) => ({ key: k, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, ...o });
  for (const k of ['n', 't', 'p', 's', 'o', 'h', 'j', 'd', 'l']) assert.ok(isBrowserKey(key(k)), `Ctrl+${k}`);
  for (const k of ['N', 'T', 'B', 'Delete']) assert.ok(isBrowserKey(key(k, { shiftKey: true })), `Ctrl+Shift+${k}`);
  assert.ok(isBrowserKey(key('n', { ctrlKey: false, metaKey: true })), 'Cmd+N');
  assert.ok(isBrowserKey(key('F1', { ctrlKey: false })), 'F1 opens browser help');
  for (const k of ['c', 'v', 'x', 'z', 'a', 'f', 'r', 'w', 'k', '+', '-']) assert.ok(!isBrowserKey(key(k)), `Ctrl+${k} stays`);
  assert.ok(!isBrowserKey(key('n', { ctrlKey: false })), 'plain n is typing');
  assert.ok(!isBrowserKey(key('i', { shiftKey: true })), 'devtools stay');
});

test('the in-app notice gets the first line of what was asked', () => {
  assert.deepEqual(askPreview({ type: 'permission.request', kind: 'question', questions: [{ question: 'Ship it?' }, { question: 'When?' }] }),
    { kind: 'question', text: 'Ship it?', more: 1 });
  assert.deepEqual(askPreview({ type: 'permission.request', kind: 'command', detail: '\n  npm   test\nnpm run build' }),
    { kind: 'command', text: 'npm test', more: 0 });
  assert.equal(askPreview({ type: 'permission.request', kind: 'edit', title: 'Edit App.tsx' }).text, 'Edit App.tsx');
  assert.equal(askPreview({ type: 'status' }), null);
  assert.equal(askPreview({ type: 'permission.request', kind: 'command', detail: 'x'.repeat(300) }).text.length, 120);
});

const { needsAttention, runningThread, settledThread, unknownThread, busyWord } = await load('../apps/web/src/format.ts');
const { ENGINES } = await import('../packages/connect/src/engines.js');
// Every engine helm knows, so a new one cannot slip past these rules.
const PROVIDERS = Object.keys(ENGINES).filter((engine) => engine !== 'shell');
const place = (s) => needsAttention(s) ? 'needs you' : runningThread(s) ? 'running' : settledThread(s) ? 'done'
  : unknownThread(s) ? 'status unavailable' : 'neither';

test('every provider is Running while busy, Needs you when blocked, and Done only when idle', () => {
  for (const engine of ['devin', 'opencode', 'opencode2', 'agy', 'antigravity', 'pi', 'omp', 'cursor', 'grok', 'codex', 'claude', 'gemini', 'kimi', 'muse']) {
    assert.ok(PROVIDERS.includes(engine), `${engine} is checked`);
  }
  for (const engine of PROVIDERS) {
    const at = (more) => place({ engine, status: 'idle', ...more });
    assert.equal(at({ status: 'starting' }), 'running', `${engine} starting`);
    assert.equal(at({ status: 'working' }), 'running', `${engine} working, thinking, tools or compaction`);
    assert.equal(at({ team: { working: 1, blocked: 0, failed: 0 } }), 'running', `${engine} child work`);
    assert.equal(at({ status: 'blocked' }), 'needs you', `${engine} approval`);
    assert.equal(at({ status: 'working', team: { working: 0, blocked: 1, failed: 0 } }), 'needs you', `${engine} child approval`);
    assert.equal(at({ recovery: { kind: 'error' } }), 'needs you', `${engine} failed turn`);
    assert.equal(at({}), 'done', `${engine} idle`);
    assert.equal(at({ status: 'done' }), 'done', `${engine} closed history`);
    assert.equal(at({ recovery: { kind: 'interrupted' } }), 'done', `${engine} stopped by the owner`);
    assert.equal(at({ status: 'unknown' }), 'status unavailable', `${engine} unknown is neither idle nor hidden`);
    assert.equal(at({ status: 'unknown', team: { working: 1, blocked: 0, failed: 0 } }), 'running', `${engine} unknown with child work`);
    for (const status of ['exited', 'shell', undefined, 'error']) {
      assert.equal(at({ status }), 'neither', `${engine} ${status} is never done`);
    }
  }
});

test('a stale failure does not pull a starting or working thread out of Running', () => {
  for (const status of ['starting', 'working']) {
    for (const kind of ['error', 'limited', 'restart']) {
      assert.equal(place({ status, recovery: { kind } }), 'running', `${status} with old ${kind}`);
    }
  }
  assert.equal(busyWord('starting'), 'starting');
  assert.equal(busyWord('working'), 'working');
  assert.equal(busyWord(undefined), 'working');
});
