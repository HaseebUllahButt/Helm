import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withReminder } from '@helm/protocol/brief';
import { messages } from '../packages/connect/src/transcript.js';

const { apply, emptyLog } = await import('../apps/web/src/session/types.ts');

const setup = '# AGENTS.md instructions\n\n<INSTRUCTIONS>\nShip it.\n</INSTRUCTIONS>\n<environment_context>\n</environment_context>';
const root = mkdtempSync(join(tmpdir(), 'helm-hidden-context-'));
test.after(() => rmSync(root, { recursive: true, force: true }));

test('Codex instructions stored as user messages are not read back as the owner\'s words', async () => {
  const path = join(root, 'codex-agents.jsonl');
  const user = (text) => ({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] } });
  writeFileSync(path, [
    user(setup),
    user('# AGENTS.md instructions for /home/me/project\n\n<INSTRUCTIONS>\nShip it.\n</INSTRUCTIONS>'),
    user('<environment_context>\n<cwd>/home/me/project</cwd>\n</environment_context>'),
    user('Why does the build fail?'),
    user('# AGENTS.md instructions\nExplain this file.'),
  ].map((x) => JSON.stringify(x)).join('\n'));
  const history = await messages({ engine: 'codex', path, all: true });
  assert.deepEqual(history.map((m) => m.text), ['Why does the build fail?', '# AGENTS.md instructions\nExplain this file.']);
});

test('an import hides a numbered copy but keeps a separate send with the same words', () => {
  const log = emptyLog();
  let seq = 0;
  const ev = (e) => apply(log, { ...e, seq: ++seq }, true);
  const messageId = 'a'.repeat(32);
  ev({ type: 'turn.start', turnId: 'local-a', text: 'Verify it plz', messageId });
  ev({ type: 'turn.start', turnId: 'live', text: 'Verify it plz', inputId: 'local-a' });
  ev({ type: 'turn.start', turnId: 'imported-1', text: '# AGENTS.md instructions for /x\n\n<INSTRUCTIONS>…', imported: true });
  ev({ type: 'turn.done', turnId: 'imported-1', status: 'ok', imported: true });
  ev({ type: 'turn.start', turnId: 'imported-2', text: 'Verify it plz', imported: true, messageId });
  ev({ type: 'turn.done', turnId: 'imported-2', status: 'ok', imported: true });
  ev({ type: 'turn.start', turnId: 'imported-3', text: 'Verify it plz', imported: true });
  ev({ type: 'turn.done', turnId: 'imported-3', status: 'ok', imported: true });
  ev({ type: 'item.start', id: 'i1', kind: 'text', turnId: 'live' });
  ev({ type: 'item.delta', id: 'i1', text: 'Checked.' });
  assert.deepEqual(log.turns.map(t => t.id), ['live', 'imported-3']);
  assert.equal(log.turns[0].done, undefined, 'the live reply is still running');
  assert.equal(log.turns[0].items[0].text, 'Checked.');
});

test('saved Codex history cannot insert setup or a partial copy below a live reply', () => {
  for (const numbered of [false, true]) {
    const log = emptyLog();
    let seq = 0;
    const ev = (e) => apply(log, { ...e, seq: ++seq }, numbered);
    const text = withReminder('Check the project');
    ev({ type: 'turn.start', turnId: 'local-a', text: 'Check the project', messageId: 'a'.repeat(32) });
    ev({ type: 'turn.start', turnId: 'live', text, inputId: 'local-a' });
    ev({ type: 'item.start', id: 'answer', kind: 'text', turnId: 'live' });
    for (const [turnId, message] of [['imported-1', setup], ['imported-2', text]]) {
      ev({ type: 'turn.start', turnId, text: message, imported: true });
      ev({ type: 'item.start', id: turnId, kind: 'text', turnId });
      ev({ type: 'turn.done', turnId, status: 'ok', imported: true });
    }
    ev({ type: 'item.delta', id: 'answer', text: 'Checked.' });
    assert.deepEqual(log.turns.map(t => t.text), ['Check the project']);
    assert.deepEqual(log.turns[0].items.map(i => i.text), ['Checked.']);
    assert.equal(log.turns[0].done, undefined);
    ev({ type: 'turn.done', turnId: 'live', status: 'ok' });
    ev({ type: 'turn.start', turnId: 'imported-3', sourceId: 'saved', text, imported: true });
    ev({ type: 'turn.done', turnId: 'imported-3', status: 'ok', imported: true });
    ev({ type: 'turn.start', turnId: 'local-b', text: 'Check the project', messageId: 'b'.repeat(32) });
    assert.deepEqual(log.turns.map(t => t.id), ['live', 'local-b']);
  }
});

test('an older message imported again after its turn finished still shows', () => {
  const log = emptyLog();
  let seq = 0;
  const ev = (e) => apply(log, { ...e, seq: ++seq }, true);
  ev({ type: 'turn.start', turnId: 'imported-1', text: 'run the tests', imported: true });
  ev({ type: 'turn.done', turnId: 'imported-1', status: 'ok', imported: true });
  ev({ type: 'turn.start', turnId: 'imported-2', text: 'run the tests', imported: true });
  ev({ type: 'turn.done', turnId: 'imported-2', status: 'ok', imported: true });
  assert.equal(log.turns.length, 2);
});
