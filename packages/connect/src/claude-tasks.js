import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { claudeKey, claudeTranscript, realFolder } from './chat-folder.js';
import { expand } from './paths.js';
import { fileLines } from './file-lines.js';

// Claude uses task frames for helpers, commands and passive watches.
// Commands count as work, but neither commands nor watches are helpers.
const SERVICE_TYPES = new Set(['local_bash', 'monitor_mcp', 'monitor_ws', 'monitor']);
const SERVICE_TOOLS = new Set(['Bash', 'Monitor', 'Artifact']);

export const nonAgentClaudeTask = (task) => SERVICE_TYPES.has(task?.type)
  || task?.ambient === true || task?.skipTranscript === true
  || task?.kind === 'command' || SERVICE_TOOLS.has(task?.name)
  || /^Background command ["“]/.test(task?.summary ?? '');

/** Recover just the missing task classifications from the exact CLI transcript. */
export async function claudeServiceTasks({ home, cwd, sessionId, ids }) {
  if (!cwd || !/^[a-f0-9-]{36}$/i.test(sessionId ?? '') || !ids.length) return [];
  const wanted = new Set(ids), services = [];
  const root = expand(home);
  const own = join(root, 'projects', claudeKey(realFolder(expand(cwd))), `${sessionId}.jsonl`);
  // Claude shortens a very long folder name, and a folder can move: then find the file by its id.
  const path = existsSync(own) ? own : claudeTranscript(root, sessionId);
  if (!path) return [];
  try {
    for await (const line of fileLines(path)) {
      if (![...wanted].some(id => line.includes(id))) continue;
      let record;
      try { record = JSON.parse(line); } catch { continue; }
      const content = record.message?.content;
      for (const block of Array.isArray(content) ? content : []) {
        if (!block || block.type !== 'tool_use' || !wanted.has(block.id)) continue;
        wanted.delete(block.id);
        if (nonAgentClaudeTask(block)) services.push(block.id);
      }
      if (!wanted.size) break;
    }
  } catch { /* unavailable transcript: preserve the alert until it is reviewed */ }
  return services;
}

/** The task a successful TaskStop ended, from its structured result; null otherwise. */
export function stoppedTask(result) {
  if (!result || typeof result !== 'object' || typeof result.task_id !== 'string') return null;
  return /^Successfully stopped task\b/.test(String(result.message ?? '')) ? result.task_id : null;
}

/**
 * The helper cards in a Claude chat's log that can no longer be running.
 * Claude runs a helper woken by SendMessage under that new call, so only a
 * helper's newest card can be live, and only until the helper ends: by its
 * notice, or by a successful TaskStop, which sends no notice.
 */
export function staleAgentCards(events) {
  const newest = new Map(), ended = new Map(), taskOf = new Map();
  for (const e of events ?? []) {
    if (e?.type === 'item.update' && e.agent?.id) {
      newest.set(e.agent.id, e.id);
      taskOf.set(e.id, e.agent.id);
      if (e.agent.status) ended.set(e.agent.id, e.agent.status !== 'running');
    }
    const stopped = e?.type === 'item.done' && e.status === 'ok' && stoppedTask(e.result);
    if (stopped) ended.set(stopped, true);
  }
  const stale = new Set();
  for (const [tool, task] of taskOf) if (ended.get(task) || newest.get(task) !== tool) stale.add(tool);
  return stale;
}
