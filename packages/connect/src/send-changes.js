/**
 * Before Helm sends a project again, find work on the other machine that the
 * send would replace.
 *
 * The target lists what changed there since the last send (`changesSince`).
 * The source holds the files it is about to send, so it decides which of
 * those changes would be lost (`workAtRisk`): a file with the same contents,
 * or one the send does not carry, is safe.
 *
 * The target needs no saved file list. Every write moves a file's ctime, so a
 * file whose ctime falls outside the last sends was changed by somebody else.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, readdir, readlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { BULK_SKIP_DIRS } from './bulk-transfer.js';

const MAX_LISTED = 5000;
const git = (root, args, input = '') => new Promise((resolve, reject) => {
  const child = execFile('git', ['-C', root, ...args], { encoding: 'utf8', maxBuffer: Infinity },
    (error, stdout) => error ? reject(error) : resolve(stdout));
  child.stdin.on('error', () => {});
  child.stdin.end(input);
});
const words = text => text.split('\n').filter(Boolean);
const gone = error => ['ENOENT', 'ENOTDIR'].includes(error.code);

async function contents(path, info) {
  if (info.isSymbolicLink()) return `link:${await readlink(path)}`;
  if (!info.isFile()) return null;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/** Call `each` on many items, a few at a time. */
async function pool(items, each) {
  let next = 0;
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (next < items.length) await each(items[next++]);
  }));
}

/** The files a source could also hold: what Git keeps, or all but dependency folders. */
async function projectFiles(root, repository) {
  if (repository) {
    try {
      const lists = await Promise.all([
        git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard']),
        git(root, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--', ':(glob,icase)**/.env*']),
      ]);
      return [...new Set(lists.join('').split('\0').filter(Boolean))];
    } catch { /* Git is missing or broken here: look at every file. */ }
  }
  const files = [];
  const walk = async (dir, prefix) => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) files.push(prefix + entry.name);
      else if (entry.name !== '.git' && !BULK_SKIP_DIRS.includes(entry.name)) await walk(join(dir, entry.name), `${prefix}${entry.name}/`);
    }
  };
  await walk(root, '');
  return files;
}

/** Every commit a branch, tag, stash or HEAD holds here. Remote branches can be fetched again. */
async function localCommits(root) {
  const read = args => git(root, args).then(words, () => []);
  const [head, refs, stashes] = await Promise.all([
    read(['rev-parse', '--verify', '-q', 'HEAD']),
    read(['for-each-ref', '--format=%(objectname) %(refname)']),
    read(['log', '-g', '--format=%H', 'refs/stash', '--']),
  ]);
  return [...new Set([...head, ...stashes,
    ...refs.filter(ref => !ref.includes(' refs/remotes/')).map(ref => ref.split(' ')[0])])];
}

/** Target side. `sent(ctimeMs)` says if a send wrote a file at that time. */
export async function changesSince(path, { kind, repository, sent }) {
  const files = [];
  let more = false;
  const root = kind === 'file' ? dirname(path) : path;
  await pool(kind === 'file' ? [basename(path)] : await projectFiles(path, repository), async name => {
    try {
      const full = join(root, name), info = await lstat(full);
      if (info.isDirectory() || sent(info.ctimeMs)) return;
      if (files.length >= MAX_LISTED) { more = true; return; }
      const entry = { path: name, contents: null };
      files.push(entry);
      entry.contents = await contents(full, info);
    } catch (error) { if (!gone(error)) throw error; }
  });
  return { files, more, commits: kind === 'folder' && repository ? await localCommits(path) : [] };
}

/** Source side. The changes over there that this send would replace. */
export async function workAtRisk(plan, changes) {
  const folders = new Set();
  for (const path of plan.paths) for (let dir = dirname(path); dir !== '.' && !folders.has(dir); dir = dirname(dir)) folders.add(dir);
  const files = [];
  await pool(changes.files, async ({ path, contents: theirs }) => {
    if (plan.kind === 'folder' && !plan.paths.has(path)) {
      if (folders.has(path)) files.push(path);
      return;
    }
    const full = plan.kind === 'file' ? plan.path : join(plan.path, path);
    try { if (theirs === null || await contents(full, await lstat(full)) !== theirs) files.push(path); }
    catch (error) { if (!gone(error)) throw error; }
  });
  let commits = 0;
  if (plan.git && changes.commits.length) {
    const known = await git(plan.path, ['cat-file', '--batch-check=%(objectname)'], `${changes.commits.join('\n')}\n`);
    commits = words(known).filter(row => row.endsWith(' missing')).length;
  }
  return { files: files.sort(), commits, more: changes.more };
}
