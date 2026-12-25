import { createHash, randomBytes } from 'node:crypto';
import { lstatSync, readFileSync, mkdirSync, rmdirSync, chmodSync, writeFileSync, renameSync, unlinkSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';

const hash = (data) => createHash('sha256').update(data).digest('hex');
const fingerprint = (data, mode) => `${hash(data)}:${mode === 0o755 ? 'x' : '-'}`;

export const snapshotBaseline = (snapshot) => Object.assign(Object.create(null), Object.fromEntries(snapshot.files.map((file) => [
  file.path, fingerprint(Buffer.from(file.data, 'base64url'), file.mode),
])));

export const taskReturnDigest = (request) => hash(JSON.stringify({
  handoffId: request.handoffId, returnId: request.returnId,
  sourceMachineId: request.sourceMachineId, targetMachineId: request.targetMachineId,
  originalDigest: request.originalDigest, snapshotDigest: request.snapshotDigest,
  sessionId: request.sessionId, promptEnvelope: request.promptEnvelope,
  baseCommit: request.baseCommit, commit: request.commit,
}));

/** Verify that omitted entries represent actual deletions before returning a task. */
export function checkReturnDeletions(folder, paths) {
  const root = resolve(folder);
  if (!lstatSync(root).isDirectory()) throw new Error('Task return project is not a directory');
  for (const path of paths) {
    const names = path.split('/');
    if (names.some(name => !name || name === '.' || name === '..')) throw new Error('Invalid task return path');
    let current = root;
    let absent = false;
    for (const name of names) {
      current = join(current, name);
      try {
        if (!lstatSync(current).isDirectory()) break;
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        absent = true;
        break;
      }
    }
    if (!absent) throw new Error(`File conflict for ${JSON.stringify(path)}. Check its type and Git ignore rules on the other machine. Then try again.`);
  }
}

export function applyReturnedSnapshot(folder, baseline, snapshot, returnId, keepLocal = []) {
  const root = resolve(folder);
  baseline = Object.assign(Object.create(null), baseline);
  try {
    if (!lstatSync(root).isDirectory()) return { status: 'conflict', conflicts: ['.'], changed: 0 };
  } catch { return { status: 'conflict', conflicts: ['.'], changed: 0 }; }
  const returned = snapshotBaseline(snapshot);
  const files = new Map(snapshot.files.map((file) => [file.path, file]));
  const changes = [...new Set([...Object.keys(baseline), ...Object.keys(returned)])]
    .filter((path) => baseline[path] !== returned[path] && !keepLocal.includes(path));
  const localFile = (path) => {
    const absolute = resolve(root, path);
    if (!absolute.startsWith(`${root}${sep}`)) throw new Error('return path escaped the project');
    let parent = dirname(absolute);
    while (true) {
      try {
        const info = lstatSync(parent);
        if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('return path has an unsafe parent');
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
      const next = dirname(parent);
      if (next === parent) break;
      parent = next;
    }
    try {
      const info = lstatSync(absolute);
      if (!info.isFile() || info.isSymbolicLink()) return { absolute, fingerprint: 'non-regular' };
      if (info.size > 16 * 1024 * 1024) return { absolute, fingerprint: 'oversized' };
      const data = readFileSync(absolute);
      return { absolute, data, mode: info.mode & 0o777, fingerprint: fingerprint(data, info.mode & 0o111 ? 0o755 : 0o644) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      return { absolute, fingerprint: undefined };
    }
  };
  const conflicts = [];
  for (const path of changes) {
    try {
      const local = localFile(path);
      if (local.fingerprint !== baseline[path] && local.fingerprint !== returned[path]) conflicts.push(path);
    } catch { conflicts.push(path); }
  }
  if (conflicts.length) return { status: 'conflict', conflicts, changed: 0 };
  // The source snapshot is bounded. Keep the original bytes until the last
  // write succeeds, and never roll back over a later edit by another writer.
  const applied = [], created = [];
  const replace = (path, expected, { absolute, data, mode }) => {
    if (data == null) {
      if (localFile(path).fingerprint !== expected) return false;
      unlinkSync(absolute);
      return true;
    }
    const parent = dirname(absolute);
    const first = mkdirSync(parent, { recursive: true });
    if (first) created.push({ first, parent });
    const temp = join(parent, '.helm-return-' + randomBytes(12).toString('hex'));
    try {
      writeFileSync(temp, data, { mode: 0o600, flag: 'wx' });
      chmodSync(temp, mode);
      if (localFile(path).fingerprint !== expected) return false;
      renameSync(temp, absolute);
      return true;
    } finally {
      try { unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
  };

  let failure;
  try {
    for (const path of changes) {
      const local = localFile(path);
      if (local.fingerprint === returned[path]) continue;
      const file = files.get(path);
      if (local.fingerprint !== baseline[path] || !replace(path, baseline[path], {
        absolute: local.absolute, data: file && Buffer.from(file.data, 'base64url'),
        mode: file?.secret ? 0o600 : file?.mode === 0o755 ? 0o755 : 0o644,
      })) {
        conflicts.push(path);
        break;
      }
      applied.push({ path, local });
    }
    if (!conflicts.length) return { status: 'returned', conflicts, changed: applied.length };
  } catch (error) { failure = error; }

  let changed = 0;
  for (const { path, local } of applied.reverse()) {
    try {
      if (localFile(path).fingerprint === returned[path] && replace(path, returned[path], local)) continue;
    } catch { /* Report all files that could not be restored. */ }
    conflicts.push(path);
    changed++;
  }
  for (const { first, parent } of created.reverse()) {
    for (let dir = parent; ; dir = dirname(dir)) {
      try { rmdirSync(dir); } catch { break; }
      if (dir === first || dir === root) break;
    }
  }
  if (failure && changed) throw new Error('Check these files after the failed return: ' + conflicts.join(', '), { cause: failure });
  if (failure) throw failure;
  return { status: 'conflict', conflicts, changed };
}
