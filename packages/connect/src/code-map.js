import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { dirname, join, posix, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import JSON5 from 'json5';
import { HELM_DIR, HOME, expand } from './paths.js';
import { symbols } from './code-symbols.js';

const source = /\.(?:[cm]?[jt]sx?|java)$/;
const ignored = /(^|\/)(?:\.git|node_modules|\.gradle|\.next|dist|build|coverage|vendor|target)(\/|$)/;
const testFile = /(^|\/)(?:__tests__|tests?|spec)\/|\.(test|spec)\.|Tests?\.java$/i;
const digest = s => createHash('sha256').update(s).digest('hex');
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
  cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 128 * 1024 * 1024,
});

function walk(root, dir = '') {
  return readdirSync(join(root, dir), { withFileTypes: true }).flatMap(entry => {
    const file = posix.join(dir, entry.name);
    if (ignored.test(file) || entry.name.startsWith('.')) return [];
    if (entry.isDirectory()) return walk(root, file);
    return entry.isFile() ? [file] : [];
  });
}

function project(cwd) {
  const dir = realpathSync(cwd);
  let root;
  try { root = git(dir, 'rev-parse', '--show-toplevel').trimEnd(); }
  catch {
    if (dir === HOME || dirname(dir) === dir) throw new Error('Run helm map in a project folder.');
    return { root: dir, common: dir, files: walk(dir) };
  }
  const common = realpathSync(resolve(root, git(root, 'rev-parse', '--git-common-dir').trimEnd()));
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard').split('\0');
  return { root: realpathSync(root), common, files: [...new Set(files)].sort() };
}

// Worktrees share immutable, content-keyed entries, never a list of files
// or a graph of links. A fresh listing also covers uncommitted changes.
function cache(path) {
  let db;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    db = new DatabaseSync(path);
    db.exec('PRAGMA busy_timeout=3000; CREATE TABLE IF NOT EXISTS files(hash TEXT PRIMARY KEY, data TEXT)');
    return { db, writable: true };
  } catch {
    db?.close();
    // A restricted chat can still use the owner's map and parse its own edits.
    if (existsSync(path)) return { db: new DatabaseSync(path, { readOnly: true }) };
    return {};
  }
}

function scan({ root, files }, { db, writable }, code) {
  const read = db?.prepare('SELECT data FROM files WHERE hash=?');
  const save = writable ? db.prepare('INSERT OR IGNORE INTO files VALUES (?,?)') : null;
  const records = new Map(), configs = new Map(), skipped = [], writes = [];
  let parsed = 0;
  for (const file of files) {
    const config = /(^|\/)(package|tsconfig|jsconfig)\.json$/.test(file);
    if ((!config && !source.test(file)) || ignored.test(file) || file.endsWith('.min.js')) continue;
    const path = join(root, file);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile() || realpathSync(path) !== path) continue;
    const text = readFileSync(path, 'utf8');
    if (config) {
      try { configs.set(file, JSON5.parse(text)); } catch { /* Unknown aliases stay unconfirmed. */ }
      continue;
    }
    const ext = file.match(/(?:\.d)?\.[^.]+$/)[0];
    const hash = digest('v1:' + ext + '\0' + text);
    let data;
    try { data = JSON.parse(read?.get(hash)?.data ?? 'null'); } catch { /* Rebuild this file. */ }
    if (!data) {
      try { data = symbols(file, text); }
      catch (error) {
        if (error.code === 'MODULE_NOT_FOUND') throw error;
        skipped.push(file);
        continue;
      }
      parsed++;
      if (save) writes.push([hash, JSON.stringify(data)]);
    }
    if (code) data.text = text;
    records.set(file, data);
  }
  if (writes.length) {
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const args of writes) save.run(...args);
      db.exec('COMMIT');
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      console.error('Helm used the map without saving changes. ' + error.message);
    }
  }
  return { records, configs, skipped, parsed };
}

// Only resolve paths within the files we actually scanned. Never run a
// project's build, configuration scripts or package entry points.
function resolver({ records, configs }) {
  const packages = new Map(), paths = [];
  for (const [file, config] of configs) {
    const dir = posix.dirname(file);
    if (file.endsWith('package.json') && config?.name) packages.set(config.name, { dir, config });
    const opts = config?.compilerOptions;
    for (const [pattern, targets] of Object.entries(opts?.paths ?? {})) {
      if (Array.isArray(targets)) paths.push({ dir, base: opts.baseUrl ?? '.', pattern, targets });
    }
  }
  paths.sort((a, b) => b.dir.length - a.dir.length || b.pattern.length - a.pattern.length);
  function lookup(path) {
    if (records.has(path)) return path;
    const stem = path.replace(/\.jsx?$/, '');
    for (const suffix of ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '/index.ts', '/index.tsx', '/index.js']) {
      if (records.has(stem + suffix)) return stem + suffix;
    }
  }
  function resolveFrom(file, spec) {
    if (spec === '.') return file;
    if (spec.startsWith('.')) return lookup(posix.join(posix.dirname(file), spec.split('?')[0]));
    for (const { dir, base, pattern, targets } of paths) {
      if (dir !== '.' && !file.startsWith(dir + '/')) continue;
      const prefix = pattern.replace(/\*$/, '');
      if (pattern === prefix ? spec !== pattern : !spec.startsWith(prefix)) continue;
      for (const target of targets) {
        if (typeof target !== 'string' || typeof base !== 'string') continue;
        const found = lookup(posix.join(dir, base, target.replace('*', spec.slice(prefix.length))));
        if (found) return found;
      }
    }
    const name = spec.split('/').slice(0, spec.startsWith('@') ? 2 : 1).join('/');
    const pkg = packages.get(name);
    if (!pkg) return;
    const sub = '.' + spec.slice(name.length);
    const out = pkg.config.exports?.[sub] ?? (sub === '.' ? pkg.config.main ?? 'index' : sub);
    const entry = typeof out === 'string' ? out : out?.import ?? out?.default;
    if (typeof entry === 'string') return lookup(posix.join(pkg.dir, entry));
  }
  return (file, spec, name) => {
    let dest = resolveFrom(file, spec);
    const seen = new Set();
    while (dest && !seen.has(dest + '#' + name)) {
      seen.add(dest + '#' + name);
      const forward = records.get(dest).exports.find(([alias]) => alias === name);
      if (!forward) break;
      dest = resolveFrom(dest, forward[1]);
      name = forward[2];
    }
    return [dest, name];
  };
}

function matches(map, names) {
  const resolveCall = resolver(map), wanted = new Set(names);
  const results = new Map(names.map(name => [name, { defs: [], calls: [], possible: [] }]));
  for (const [file, data] of map.records) {
    for (const [name, line, end, start] of data.defs) {
      if (wanted.has(name)) results.get(name).defs.push({ file, start, end, line });
    }
  }
  for (const [file, data] of map.records) {
    for (const [id, line, spec, local] of data.calls) {
      const [dest, name] = spec && spec !== '.' ? resolveCall(file, spec, id) : [spec ? file : null, id];
      const hit = results.get(name);
      if (!hit) continue;
      const def = hit.defs.find(d => d.file === dest && (!local || d.line === local));
      if (def) hit.calls.push({ file, line, def });
      else if (!local && (!spec || spec.startsWith('.') || dest || file.endsWith('.java'))) hit.possible.push({ file, line });
    }
  }
  return results;
}

function format(records, results, code) {
  const blocks = [], spans = new Map();
  function range(file, start, end) {
    if (!code) return;
    if (!spans.has(file)) spans.set(file, []);
    spans.get(file).push([Math.max(start, 1), end]);
  }
  function group(title, rows) {
    const files = new Map();
    for (const { file, line } of rows) {
      if (!files.has(file)) files.set(file, new Set());
      files.get(file).add(line);
      range(file, line - 10, line + 10);
    }
    if (files.size) blocks.push(title, ...Array.from(files, ([f, lines]) => f + ':' + [...lines].join(',')));
  }
  for (const [name, { defs, calls, possible }] of results) {
    if (!defs.length) blocks.push('No definition for ' + name + '. Try text search.');
    for (const def of defs) {
      blocks.push(name + ' ' + def.file + ':' + def.start + '-' + def.end);
      range(def.file, def.start, def.end);
      group('Calls', calls.filter(c => c.def === def && !testFile.test(c.file)));
      group('Tests', calls.filter(c => c.def === def && testFile.test(c.file)));
    }
    group('Possible calls to ' + name, possible.filter(c => !testFile.test(c.file)));
    group('Possible tests for ' + name, possible.filter(c => testFile.test(c.file)));
  }
  for (const [file, ranges] of spans) {
    const lines = records.get(file).text.split('\n');
    let last = -1;
    for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
      if (end <= last) continue;
      if (start > last + 1) blocks.push(file + ':' + start);
      blocks.push(lines.slice(Math.max(last, start - 1), end).join('\n'));
      last = Math.max(last, end);
    }
  }
  return blocks.join('\n');
}

export function codeMap(args, { cwd = process.cwd(), home = HELM_DIR } = {}) {
  const names = [];
  let code = false, clear = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--code') code = true;
    else if (arg === '--clear') clear = true;
    else if (arg === '--cwd' && args[i + 1]) cwd = expand(args[++i]);
    else if (arg.startsWith('-')) throw new Error('Check the options with helm map --help.');
    else names.push(arg);
  }
  if ((code && !names.length) || (clear && names.length)) throw new Error('Use helm map NAME --code or helm map --clear.');
  const repo = project(cwd);
  const shared = cache(join(home, 'code-map', digest(repo.common) + '.sqlite'));
  try {
    if (clear) {
      if (!shared.writable) throw new Error('This chat cannot clear the saved map.');
      shared.db.exec('DELETE FROM files; VACUUM');
      return 'Cleared the saved map for ' + repo.root;
    }
    const map = scan(repo, shared, code);
    const summary = names.length ? format(map.records, matches(map, names), code)
      : repo.root + '\nMapped ' + map.records.size + ' files. Parsed ' + map.parsed + ' files this time.';
    return map.skipped.length ? summary + '\nCould not read ' + map.skipped.join(', ') : summary;
  } finally { shared.db?.close(); }
}
