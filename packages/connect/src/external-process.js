import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { expand } from './paths.js';
import { isInteractiveProc } from './engines.js';
import { processArgv, processCwd, processStart, parentOf } from './procinfo.js';

const registry = new Map();

function registryEntry(path) {
  const { dev, ino, size, mtimeMs } = statSync(path);
  const stamp = `${dev}:${ino}:${size}:${mtimeMs}`;
  const cached = registry.get(path);
  if (cached?.stamp === stamp) return cached.record;
  const record = JSON.parse(readFileSync(path, 'utf8'));
  registry.set(path, { stamp, record });
  if (registry.size > 1024) registry.delete(registry.keys().next().value);
  return record;
}

/** Claude opens its transcript only for each append. Its session registry,
 * unlike a cwd guess, identifies multiple conversations in the same folder.
 * Never trust a stale registry PID: verify executable, cwd and process birth.
 */
export function claudeLiveSessions(home) {
  const live = new Map();
  const root = join(expand(home), 'sessions');
  let files;
  try { files = readdirSync(root); } catch { return live; }
  for (const file of files) {
    if (!/^\d+\.json$/.test(file)) continue;
    try {
      const rec = registryEntry(join(root, file));
      if (!Number.isSafeInteger(rec.pid) || rec.pid <= 0 || file !== `${rec.pid}.json`
        || !rec.sessionId || !rec.cwd || rec.kind !== 'interactive') continue;
      const argv = processArgv(rec.pid);
      if (!argv || !isInteractiveProc('claude', argv) || processCwd(rec.pid) !== rec.cwd) continue;
      const start = processStart(rec.pid);
      // Old versions omitted procStart. They can be monitored, but never
      // terminated automatically based on a PID that may have been reused.
      if (rec.procStart != null && String(rec.procStart) !== start) continue;
      const owners = live.get(rec.sessionId) ?? [];
      owners.push({ pid: rec.pid, status: rec.status, procStart: rec.procStart == null ? null : start,
        // When Claude last changed that status, so a newer word from Helm wins.
        statusAt: Number(rec.statusUpdatedAt ?? rec.updatedAt) || 0 });
      live.set(rec.sessionId, owners);
    } catch { /* stale, partial, or another user's registry entry */ }
  }
  return live;
}

export function claudeLiveStatus(owners) {
  // 'waiting' is a permission or question on screen: that needs you.
  if (owners.some((x) => x.status === 'waiting')) return 'blocked';
  if (owners.some((x) => x.status === 'busy')) return 'working';
  if (owners.length && owners.every((x) => x.status === 'idle')) return 'idle';
  return null;
}

/** Several native terminals can resume one conversation. Keep its active
 * terminal in the list while retaining every terminal and its history.
 */
export function dedupeNativeConversations(rows) {
  const chosen = new Map();
  const key = (s) => s.nativeCli && s.engineSessionId
    ? JSON.stringify([s.engine, s.profileId, s.engineSessionId]) : null;
  const rank = (s) => !s.alive ? 0 : s.pending ? 5
    : s.status === 'blocked' ? 4 : s.status === 'working' ? 3 : 2;
  for (const s of rows) {
    const id = key(s);
    if (!id) continue;
    const previous = chosen.get(id);
    if (!previous || rank(s) > rank(previous)
      || (rank(s) === rank(previous) && (s.createdAt ?? 0) > (previous.createdAt ?? 0))) chosen.set(id, s);
  }
  return rows.filter((s) => !key(s) || chosen.get(key(s)) === s);
}

/** A launcher (npm's node shim, say) runs the real CLI as its child, so the
 * process holding the conversation is a descendant of the one Helm started.
 */
export function descendsFrom(pid, ancestor, depth = 6) {
  for (let at = pid; at > 1 && depth-- > 0;) {
    if (at === ancestor) return true;
    at = parentOf(at);
    if (!at) return false;
  }
  return false;
}
