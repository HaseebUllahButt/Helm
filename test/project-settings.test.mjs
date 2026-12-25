import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { M } from '@helm/protocol';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-projects-'));
test.after(() => rmSync(process.env.HELM_DIR, { recursive: true, force: true }));

test('a project with chats cannot be removed until they are gone', async () => {
  const { Daemon } = await import('../packages/connect/src/agent.js');
  const { saveProject, listProjects } = await import('../packages/connect/src/settings.js');
  const kept = mkdtempSync(join(tmpdir(), 'helm-kept-'));
  saveProject({ path: kept, title: 'Kept' });
  const daemon = Object.create(Daemon.prototype);
  daemon.sessions = { list: async () => [{ engine: 'claude', cwd: kept }] };
  await assert.rejects(
    daemon.dispatch(M.PROJECT_REMOVE, { path: kept }),
    /delete or move this project’s threads before removing it/
  );
  assert.ok(listProjects().find((p) => p.path === kept));
  daemon.sessions.list = async () => [{ engine: 'shell', cwd: kept }];
  assert.deepEqual(await daemon.dispatch(M.PROJECT_REMOVE, { path: kept }), { ok: true });
  assert.equal(listProjects().find((p) => p.path === kept), undefined);
});

test('a project whose directory vanished can still be removed', async () => {
  const { Daemon } = await import('../packages/connect/src/agent.js');
  const { saveProject, listProjects } = await import('../packages/connect/src/settings.js');
  const gone = mkdtempSync(join(tmpdir(), 'helm-gone-'));
  saveProject({ path: gone });
  rmSync(gone, { recursive: true, force: true });

  const daemon = Object.create(Daemon.prototype);
  daemon.sessions = { list: async () => [] };
  assert.deepEqual(await daemon.dispatch(M.PROJECT_REMOVE, { path: gone }), { ok: true });
  assert.equal(listProjects().find((p) => p.path === gone), undefined);
});

test('a file Helm cannot read is never saved over', async () => {
  const { saveProject, listProjects, loadSettings } = await import('../packages/connect/src/settings.js');
  const { saveProfiles, loadProfiles } = await import('../packages/connect/src/profiles.js');
  const file = (name) => join(process.env.HELM_DIR, name);
  const cut = '{"version":1,"directRoutes":false,"projects":[{"path":"/a"';
  writeFileSync(file('config.json'), cut);
  assert.deepEqual(listProjects(), []);
  assert.throws(() => saveProject({ path: '/b' }), /cannot read its settings/);
  assert.equal(readFileSync(file('config.json'), 'utf8'), cut);
  // An empty file holds nothing to lose.
  writeFileSync(file('config.json'), '');
  saveProject({ path: '/b' });
  assert.equal(loadSettings().projects[0].path, '/b');

  // Accounts must still work, so the damaged file moves aside.
  writeFileSync(file('profiles.json'), '{"profiles":[{"id":"mine"');
  saveProfiles([{ id: 'found' }]);
  assert.equal(loadProfiles().profiles[0].id, 'found');
  assert.match(readFileSync(file('profiles.json.damaged'), 'utf8'), /mine/);
});
