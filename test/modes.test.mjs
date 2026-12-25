import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnly, modeFor, modesFor } from '../packages/connect/src/modes.js';

test('codex sandbox spellings agree: thread/start takes a string, turn/start an object', () => {
  const SHAPE = {
    'read-only': 'readOnly',
    'workspace-write': 'workspaceWrite',
    'danger-full-access': 'dangerFullAccess',
  };
  for (const m of modesFor('codex')) {
    assert.ok(SHAPE[m.sandbox], `${m.id} has an unknown sandbox ${m.sandbox}`);
    assert.deepEqual(m.sandboxPolicy, { type: SHAPE[m.sandbox] }, `${m.id} disagrees with itself`);
    assert.ok(['untrusted', 'on-request', 'never'].includes(m.approvalPolicy));
  }
  // Only the mode that drops the sandbox is marked dangerous.
  for (const m of modesFor('codex')) assert.equal(!!m.danger, m.sandbox === 'danger-full-access');
});

test('a saved read-only Cursor chat keeps its limits, and so do its helpers', async () => {
  assert.equal(modeFor('cursor', 'ask').acp, 'ask');
  assert.ok(isReadOnly('cursor', 'ask'));
  assert.ok(!isReadOnly('claude', 'ask') && !isReadOnly('codex', 'ask'));
  const { delegationMode } = await import('../packages/connect/src/delegation.js');
  assert.equal(delegationMode('codex', 'ask', null, null, 'cursor'), 'readonly');
  assert.throws(() => delegationMode('claude', 'ask', null, null, 'cursor'), /read-only/);
  assert.throws(() => delegationMode('codex', 'ask', 'full', null, 'cursor'), /read-only/);
});
