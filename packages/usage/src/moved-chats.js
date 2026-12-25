import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * How much of a moved chat's files came from the machine it left.
 *
 * A move copies the whole conversation, and the first machine keeps its own
 * file and counts it. So this machine counts only what follows the copied
 * part, or every machine total holds the old replies twice. Kept in a file of
 * its own: a new usage index must read it again.
 *
 * A file is named by its path from the conversation id down
 * (`<id>.jsonl`, `<id>/subagents/agent-1.jsonl`): Claude keeps a second name
 * for a chat's file when the chat gets another folder.
 */
const file = () => join(process.env.HELM_DIR || join(homedir(), '.helm'), 'moved-chats.json');

export const movedName = (path, id) => {
  const parts = path.split(/[\\/]/);
  return parts.slice(parts.findIndex((part) => part.includes(id))).join('/');
};

/** name -> bytes that were copied. */
export function movedChats() {
  try { return new Map(Object.entries(JSON.parse(readFileSync(file(), 'utf8')).files)); } catch { return new Map(); }
}

export function saveMovedChats(entries) {
  const path = file(), tmp = `${path}.${process.pid}.tmp`;
  mkdirSync(join(path, '..'), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, files: Object.fromEntries([...movedChats(), ...entries]) }), { mode: 0o600 });
    renameSync(tmp, path);
  } catch (error) { rmSync(tmp, { force: true }); throw error; }
}

/** The copied bytes at the start of a file in a CLI's folder; 0 for a chat that began here. */
export function copiedBytes(moved, path) {
  if (!moved.size) return 0;
  const parts = path.split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    const bytes = moved.get(parts.slice(i).join('/'));
    if (bytes > 0) return bytes;
  }
  return 0;
}
