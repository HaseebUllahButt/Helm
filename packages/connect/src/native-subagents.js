import { readdir, readFile, stat, open } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expand } from './paths.js';

/**
 * Claude Code's own subagents (its Agent/Task tool), read from the files it
 * leaves beside a conversation.
 *
 * They are not Helm sessions: nothing here can message, stop or resume one.
 * Each run is `<projects>/<project>/<sessionId>/subagents/agent-<id>.jsonl`
 * plus an `agent-<id>.meta.json` naming its type, model and worktree. Agents a
 * Workflow run starts sit one level down, in `subagents/workflows/wf_<id>/`,
 * and Claude's SendMessage cannot reach them, so their cards are read-only. A long
 * subagent's file runs to megabytes, so only its head and tail are read, and
 * only again once its size or mtime moves.
 */

const HEAD_BYTES = 64 << 10;
const TAIL_BYTES = 256 << 10;
// An end_turn this fresh may still be followed by a queued message; one more
// poll settles it, rather than flashing "Finished" between two replies.
const DONE_GRACE_MS = 5_000;
// No write for this long without an ending: the process that ran it is gone
// (an interrupted parent, a closed terminal). A quiet tool call can hold a
// subagent silent for minutes, so this errs long, never forever.
export const NATIVE_STALE_MS = 10 * 60_000;
// A helper that ended its turn while its own background job runs wakes
// again when the job ends. A server it left running never ends, so stop
// waiting after this long without a write.
const BACKGROUND_MS = 30 * 60_000;
// The newest runs a thread shows; a session that spawned hundreds keeps its
// payload small, and the oldest are history no one is waiting on.
const MAX_AGENTS = 24;
const MAX_RESULT = 4000;
const MAX_LINE = 160;
const MAX_ACTIVITY = 8;

const AGENT_FILE = /^agent-([A-Za-z0-9_-]+)\.jsonl$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,80}$/;
const WORKFLOW_DIR = /^wf_[A-Za-z0-9_-]{1,80}$/;

const oneLine = (s, max = MAX_LINE) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
};
const clipText = (s) => {
  const t = String(s ?? '').trim();
  return t.length > MAX_RESULT ? t.slice(0, MAX_RESULT) + '\n…' : t;
};
const when = (v) => { const t = Date.parse(v ?? ''); return Number.isFinite(t) ? t : null; };

/** `<dir>/<sessionId>.jsonl` -> `<dir>/<sessionId>/subagents`. */
export const subagentsDir = (transcript) =>
  typeof transcript === 'string' && transcript.endsWith('.jsonl') ? join(transcript.slice(0, -'.jsonl'.length), 'subagents') : null;

/**
 * Where a conversation Helm drives keeps its subagents, when it has no
 * transcript path on record. Claude names the project folder after the
 * working directory with every non-alphanumeric character as a dash; older
 * builds (and transcript.js `locate`) only replaced slashes.
 */
export function findSubagentsDir({ home, cwd, sessionId }) {
  if (!home || !cwd || !sessionId || !AGENT_ID.test(sessionId)) return null;
  const projects = join(expand(home), 'projects');
  const full = expand(cwd);
  for (const name of new Set([full.replace(/[^a-zA-Z0-9]/g, '-'), full.replace(/\//g, '-')])) {
    const dir = join(projects, name, sessionId, 'subagents');
    if (existsSync(dir)) return dir;
  }
  return null;
}

/** Text and tool calls of one record's content, as short display lines. */
function lines(content) {
  if (typeof content === 'string') return { text: content, tools: [] };
  if (!Array.isArray(content)) return { text: '', tools: [] };
  const text = [], tools = [];
  for (const b of content) {
    if (b?.type === 'text' && b.text) text.push(b.text);
    else if (b?.type === 'tool_use') {
      const input = b.input ?? {};
      const what = input.description ?? input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.query ?? input.url ?? '';
      tools.push(oneLine(`${b.name}${what ? `: ${what}` : ''}`));
    }
  }
  return { text: text.join('\n\n'), tools };
}

const parseLines = (text, { dropFirst = false, dropLast = false } = {}) => {
  const raw = text.split('\n');
  if (dropFirst) raw.shift();
  if (dropLast) raw.pop();
  const out = [];
  for (const line of raw) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* torn by the read window or a live write */ }
  }
  return out;
};

/** Head and tail records; a small file is read once, whole. */
async function readEnds(path) {
  const fh = await open(path, 'r');
  try {
    const info = await fh.stat();
    const { size } = info;
    const read = async (start, length) => {
      const buf = Buffer.alloc(length);
      const { bytesRead } = await fh.read(buf, 0, length, start);
      return buf.subarray(0, bytesRead).toString('utf8');
    };
    if (size <= HEAD_BYTES + TAIL_BYTES) {
      const all = parseLines(await read(0, size));
      return { head: all, tail: all, info, stable: identity(info) === identity(await fh.stat()) };
    }
    const head = parseLines(await read(0, HEAD_BYTES), { dropLast: true });
    const tail = parseLines(await read(size - TAIL_BYTES, TAIL_BYTES), { dropFirst: true });
    return { head, tail, info, stable: identity(info) === identity(await fh.stat()) };
  } finally {
    await fh.close();
  }
}

/** What the records say, before time is taken into account. */
function summarise(head, tail) {
  const first = head.find((r) => r.type === 'user' && r.message);
  const prompt = first ? lines(first.message.content).text : '';
  let phase = null, model = null, final = null, error = null;
  const activity = [];
  // Background jobs the helper started and has not been told about yet.
  const jobs = new Set();
  for (const rec of tail) {
    const msg = rec.message;
    if (rec.type === 'user' && msg) {
      const raw = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '');
      for (const [, id] of raw.matchAll(/running in background with ID: ([\w-]+)/g)) jobs.add(id);
      for (const [, id] of raw.matchAll(/<task-id>([\w-]+)<\/task-id>/g)) jobs.delete(id);
    }
    if (rec.type === 'assistant' && msg) {
      model = msg.model ?? model;
      const { text, tools } = lines(msg.content);
      if (text) {
        activity.push(oneLine(text));
        // One reply arrives as several lines sharing its id: keep them whole.
        final = final?.id === msg.id ? { id: msg.id, text: `${final.text}\n\n${text}` } : { id: msg.id, text };
      }
      activity.push(...tools);
      if (rec.isApiErrorMessage || rec.error) { phase = 'error'; error = text || String(rec.error ?? 'Provider error'); continue; }
      const reason = msg.stop_reason;
      phase = ['end_turn', 'stop_sequence', 'max_tokens'].includes(reason) ? 'done' : 'working';
    } else if (rec.type === 'user' && msg) {
      const { text } = lines(msg.content);
      // Claude Code's own marker for Esc or a stopped parent.
      phase = /^\[Request interrupted by user/.test(text.trim()) ? 'interrupted' : 'working';
      if (phase === 'working' && text) final = null; // a follow-up opens a new answer
    }
  }
  if (phase === 'done' && jobs.size) phase = 'background';
  return {
    phase, model, prompt,
    startedAt: when(head.find((r) => r.timestamp)?.timestamp),
    result: phase === 'error' ? error : final?.text ?? '',
    activity: activity.filter(Boolean).slice(-MAX_ACTIVITY),
  };
}

// path -> { stamp, parsed, meta }; a file that has not moved is not re-read.
const cache = new Map();
const identity = (file) => file && `${file.dev}:${file.ino}:${file.size}:${file.mtimeMs}`;

async function readAgent(dir, id, info) {
  const path = join(dir, `agent-${id}.jsonl`);
  info ??= await stat(path);
  const metaPath = join(dir, `agent-${id}.meta.json`);
  const metaInfo = await stat(metaPath).catch(() => null);
  const stamp = `${identity(info)}:${identity(metaInfo)}`;
  let hit = cache.get(path);
  if (hit?.stamp !== stamp) {
    const meta = await readFile(metaPath, 'utf8').then(JSON.parse).catch(() => null);
    const file = await readEnds(path);
    // A write may land between the directory scan and the open. Age the
    // reply using the file that supplied it. Keep the last complete read
    // when a writer changes that same file while we read it.
    if (!file.stable && hit) return hit;
    const { mtimeMs: mtime, birthtimeMs } = file.info;
    hit = { stamp: `${identity(file.info)}:${identity(metaInfo)}`, meta: meta && typeof meta === 'object' ? meta : {},
      parsed: summarise(file.head, file.tail), birth: birthtimeMs || mtime, mtime };
    if (file.stable) {
      cache.set(path, hit);
      if (cache.size > 1024) cache.delete(cache.keys().next().value);
    }
  }
  return hit;
}

/** The settled state, now: the file's last word, aged by its mtime. */
export function nativeStatus(phase, mtime, now = Date.now()) {
  const quiet = now - mtime;
  if (phase === 'done') return quiet < DONE_GRACE_MS ? 'working' : 'done';
  if (phase === 'background') return quiet < BACKGROUND_MS ? 'working' : 'done';
  if (phase === 'error' || phase === 'interrupted') return phase;
  return quiet > NATIVE_STALE_MS ? 'interrupted' : 'working';
}

function entry(id, { meta, parsed, birth, mtime }, now, detail) {
  const status = nativeStatus(parsed.phase, mtime, now);
  const title = oneLine(meta.description, 80) || oneLine(parsed.prompt.split('\n')[0], 80) || meta.agentType || 'Helper';
  const out = {
    id, native: true, title,
    agentType: typeof meta.agentType === 'string' ? meta.agentType : null,
    model: parsed.model ?? (typeof meta.model === 'string' ? meta.model : null),
    status, startedAt: Math.round(parsed.startedAt ?? birth), updatedAt: Math.round(mtime),
    branch: typeof meta.worktreeBranch === 'string' ? meta.worktreeBranch : null,
    toolUseId: typeof meta.toolUseId === 'string' ? meta.toolUseId : null,
    last: oneLine(status === 'working' ? parsed.activity.at(-1) : parsed.result || parsed.activity.at(-1), 200),
  };
  if (!detail) return out;
  return {
    ...out, result: clipText(parsed.result), activity: parsed.activity,
    task: clipText(parsed.prompt).slice(0, 1200),
    worktree: typeof meta.worktreePath === 'string' ? meta.worktreePath : null,
  };
}

/** Every run's folder under `dir`: its own, then each Workflow run's. */
async function agentFolders(dir) {
  const folders = [{ dir, workflow: null }];
  let runs;
  try { runs = await readdir(join(dir, 'workflows')); } catch { return folders; }
  for (const run of runs) if (WORKFLOW_DIR.test(run)) folders.push({ dir: join(dir, 'workflows', run), workflow: run });
  return folders;
}

/** The folder holding `agent-<id>.jsonl`, or null. */
async function agentHome(dir, id) {
  for (const folder of await agentFolders(dir)) {
    if (existsSync(join(folder.dir, `agent-${id}.jsonl`))) return folder;
  }
  return null;
}

/** The conversation file of one subagent under `dir`, wherever it sits; null when there is none. */
export async function nativeAgentFile(dir, id) {
  if (!dir || typeof id !== 'string' || !AGENT_ID.test(id)) return null;
  const home = await agentHome(dir, id);
  return home ? join(home.dir, `agent-${id}.jsonl`) : null;
}

const fromWorkflow = (card, workflow) => workflow ? { ...card, workflow } : card;

/**
 * The subagents under `dir`, oldest first: the newest MAX_AGENTS runs, each
 * a read-only card. A missing folder is simply none.
 */
export async function nativeSubagents(dir, { now = Date.now(), limit = MAX_AGENTS } = {}) {
  if (!dir) return [];
  // Pick the newest by mtime before opening any: a folder of hundreds of
  // old runs costs a stat each, not a read each.
  const files = [];
  for (const folder of await agentFolders(dir)) {
    let names;
    try { names = await readdir(folder.dir); } catch { continue; }
    for (const name of names) {
      const id = AGENT_FILE.exec(name)?.[1];
      if (!id) continue;
      try { files.push({ id, folder, info: await stat(join(folder.dir, name)) }); } catch { /* vanished mid-scan */ }
    }
  }
  const found = [];
  for (const { id, folder, info } of files.sort((a, b) => b.info.mtimeMs - a.info.mtimeMs).slice(0, limit)) {
    try { found.push(fromWorkflow(entry(id, await readAgent(folder.dir, id, info), now, false), folder.workflow)); } catch { /* vanished or unreadable */ }
  }
  return found.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
}

/** One subagent with its result and a short activity tail, or null. */
export async function nativeSubagent(dir, id, { now = Date.now() } = {}) {
  if (!dir || typeof id !== 'string' || !AGENT_ID.test(id)) return null;
  try {
    const home = await agentHome(dir, id);
    return home ? fromWorkflow(entry(id, await readAgent(home.dir, id), now, true), home.workflow) : null;
  } catch { return null; }
}

/** How many of these are still running. */
export const nativeWorking = (agents) => (agents ?? []).filter((a) => a.status === 'working').length;

/** Whether any is still running or waiting on an approval. */
export const nativeActive = (agents) => (agents ?? []).some((a) => a.status === 'working' || a.status === 'blocked');
