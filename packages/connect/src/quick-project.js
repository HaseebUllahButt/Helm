import { execFile } from 'node:child_process';
import { readdir } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { helmCopy } from './fs.js';
import { collapse, expand, HOME } from './paths.js';

const run = promisify(execFile);
const directory = path => { try { return statSync(path).isDirectory(); } catch { return false; } };
const config = async args => (await run('git', ['config', ...args], { cwd: HOME })).stdout;

/**
 * Read Git's per-folder identities. A GitHub login can work on many
 * accounts, so the currently signed-in login alone cannot pick a folder.
 * Only literal directory rules identify a place to create a project.
 */
async function accountFolders() {
  const rules = await config(['--global', '--null', '--get-regexp', '^includeif\\.gitdir.*\\.path$']).catch(() => '');
  const folders = new Map();
  for (const rule of rules.split('\0')) {
    const match = /^includeif\.gitdir(?:\/i)?:(.+)\/\.path\n([^\n]+)$/i.exec(rule);
    if (!match || /[*?\[]/.test(match[1])) continue;
    const root = expand(match[1]);
    const file = expand(match[2]);
    if (!isAbsolute(root) || !directory(root)) continue;
    const name = isAbsolute(file) ? await config(['--file', file, '--get', 'user.name']).catch(() => '') : '';
    const github = join(root, 'github');
    folders.set(collapse(directory(github) ? github : root), name.trim());
  }
  for (const path of ['~/dev/me/github', '~/github']) {
    if (directory(expand(path)) && !folders.has(path)) folders.set(path, '');
  }
  return [...folders].map(([path, name]) => ({ path, name }));
}

export async function quickProject(args, rpc) {
  const [action, value, name] = args;
  if (!value?.trim() || args.length !== (action === '--new' ? 3 : 2)) throw new Error('Run helm chat-folder --help for the folder commands.');
  if (action === '--find') {
    const [{ results }, { projects }, accounts] = await Promise.all([
      rpc('fs.search', { query: value }), rpc('project.list', {}), accountFolders(),
    ]);
    const words = value.toLowerCase().split(/\s+/);
    const matches = new Map();
    for (const { path, title } of projects) {
      if (words.every(w => `${title} ${path}`.toLowerCase().includes(w))) matches.set(path, { path, title });
    }
    // A project made outside Helm may be newer than the folder index.
    for (const account of accounts) {
      for (const entry of await readdir(expand(account.path), { withFileTypes: true }).catch(() => [])) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || !words.every(w => entry.name.toLowerCase().includes(w))) continue;
        const path = join(account.path, entry.name);
        if (!matches.has(path) && !helmCopy(expand(path))) matches.set(path, { path });
      }
    }
    for (const row of results) if (!matches.has(row.path)) matches.set(row.path, row);
    return JSON.stringify({ accounts, matches: [...matches.values()].filter(row => directory(expand(row.path))) }, null, 2);
  }
  const id = process.env.HELM_SESSION_ID;
  if (!id) throw new Error('Run this command inside a sketch.');
  if (!isAbsolute(expand(value))) throw new Error('Give the full path to the project or account folder.');
  const cwd = resolve(expand(value));
  const { session, note } = await rpc('session.folder', { id, cwd, sketch: true, all: false,
    ...(action === '--new' ? { name } : {}) }, 180_000);
  return [`Work in ${session.cwd} now. Use this full path for each command and edit until your next reply. Read the project instructions first.`, note].filter(Boolean).join('\n');
}
