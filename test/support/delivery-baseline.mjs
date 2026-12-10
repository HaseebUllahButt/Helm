import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const checkout = fileURLToPath(new URL('../../', import.meta.url));
export const pictureData = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABAQAAAAA3bvkkAAAACklEQVQI12NoAAAAggCB3UNq9AAAAABJRU5ErkJggg==';
const jpegData = '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgICAgMCAgIDAwMDBAYEBAQEBAgGBgUGCQgKCgkICQkKDA8MCgsOCwkJDRENDg8QEBEQCgwSExIQEw8QEBD/wAALCAABAAEBAREA/8QAFAABAAAAAAAAAAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AVN//2Q==';

/** Use real pictures in the main tests that check the saved bytes. */
export function preparePictureReplay(repo) {
  const rewind = join(repo, 'test/rewind.test.mjs');
  writeFileSync(rewind, readFileSync(rewind, 'utf8')
    .replace("Buffer.from('photo').toString('base64')", JSON.stringify(pictureData))
    .replace("Buffer.from(result.draft.attachments[0].data, 'base64').toString(), 'photo'",
      `result.draft.attachments[0].data, ${JSON.stringify(pictureData)}`));
  const nativeImages = join(repo, 'test/native-claude-chat.test.mjs');
  writeFileSync(nativeImages, readFileSync(nativeImages, 'utf8')
    .replace("const data = 'iVBORw0KGgo=';", `const data = ${JSON.stringify(pictureData)};\n  const jpeg = ${JSON.stringify(jpegData)};`)
    .replace("filename: 'second.jpg', mime: 'image/jpeg', data", "filename: 'second.jpg', mime: 'image/jpeg', data: jpeg")
    .replace('for (const index of [0, 2])', 'for (const [index, expected] of [[0, data], [2, jpeg]])')
    .replace("readFileSync(path), Buffer.from(data, 'base64')", "readFileSync(path), Buffer.from(expected, 'base64')"));
}

export function git(...args) {
  return execFileSync('git', ['-C', checkout, ...args], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

// Use main just before the delivery feature merged. A moving main can already
// have the new route and no longer proves what OFF must preserve.
export const baseline = 'ffb2f4dae8a4a2f3647883509a944f1a2e42c9f5';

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
