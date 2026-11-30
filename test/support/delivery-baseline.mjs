import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, symlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const checkout = fileURLToPath(new URL('../../', import.meta.url));
export const pictureData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4z8DwHwAFgAI/ScLbtAAAAABJRU5ErkJggg==';

export function git(...args) {
  return execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

export const baseline = git('merge-base', 'HEAD', 'origin/main').trim();

export function baselineTree(t, dir) {
  git('worktree', 'add', '--quiet', '--detach', dir, baseline);
  t.after(() => git('worktree', 'remove', '--force', dir));
  linkDependencies(dir);
}

// A link to node_modules itself would resolve @helm packages in the install
// checkout. Share third-party modules, but resolve workspace imports here.
export function linkDependencies(dir) {
  const shared = join(checkout, 'node_modules');
  const modules = join(dir, 'node_modules');
  mkdirSync(join(modules, '@helm'), { recursive: true });
  for (const name of readdirSync(shared)) {
    if (['@helm', '.bin', '.cache', '.vite'].includes(name)) continue;
    symlinkSync(join(shared, name), join(modules, name));
  }
  const bins = join(modules, '.bin');
  mkdirSync(bins);
  for (const name of readdirSync(join(shared, '.bin'))) {
    const launcher = name === 'helm' ? join(dir, 'packages/connect/bin/helm.js') : join(shared, '.bin', name);
    symlinkSync(launcher, join(bins, name));
  }
  for (const section of ['packages', 'apps']) {
    for (const name of readdirSync(join(dir, section))) {
      if (existsSync(join(dir, section, name, 'package.json'))) {
        symlinkSync(join(dir, section, name), join(modules, '@helm', name));
      }
    }
  }
}

export function copyPath(from, to, name) {
  const src = join(from, name);
  let stat;
  try { stat = lstatSync(src); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  if (stat.isDirectory()) return;
  const dest = join(to, name);
  mkdirSync(dirname(dest), { recursive: true });
  if (stat.isSymbolicLink()) symlinkSync(readlinkSync(src), dest);
  else cpSync(src, dest);
}
