import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-stale-'));
process.env.HELM_NO_SERVICE = '1';

writeFileSync(join(process.env.HELM_DIR, 'sessions.json'), JSON.stringify({
  version: 1,
  sessions: [
    { id: 'gone', paneId: 'p1', engine: 'codex', status: 'working', cwd: '/tmp/a', title: 'Codex', updatedAt: 1 },
    { id: 'asking', paneId: 'p2', engine: 'claude', status: 'blocked', cwd: '/tmp/b', title: 'Claude', updatedAt: 2 },
    { id: 'sh', paneId: 'p4', engine: 'shell', status: 'shell', cwd: '/tmp/d', title: 'shell', updatedAt: 4 },
  ],
}));

test('old terminal records keep their history without reporting unreachable prompts', async t => {
  t.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));
  const { Sessions } = await import('../packages/connect/src/sessions.js');
  const sessions = new Sessions();
  t.after(() => sessions.stop());
  const list = await sessions.list();
  const by = Object.fromEntries(list.map((x) => [x.id, x]));

  assert.equal(by.gone.status, 'exited');
  assert.equal(by.gone.alive, false);
  assert.equal(by.asking.status, 'exited', 'a prompt nobody can answer is not "blocked"');
  assert.equal(by.asking.alive, false);
  assert.equal(by.sh.status, 'exited');

  await assert.rejects(sessions.attach('sh'), /no connected terminal/);
  await assert.rejects(sessions.input('asking', 'yes'), /no connected terminal/);
  await sessions.kill('sh');
  assert.throws(() => sessions.get('sh'), /unknown session/);
});
