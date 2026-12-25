import { readdir, stat, open } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { offThread } from '@helm/usage/off-thread';
import { isCodexContext, stripTerminalPromptNumber, terminalPromptNumber } from '@helm/protocol/brief';
import { expand, HOME } from './paths.js';
import { ENGINES } from './engines.js';
import { readUsageMessages } from './usage-native.js';
import { RULES, transcriptLines, transcriptReader } from './transcript-native.js';
import { fileLines } from './file-lines.js';

/**
 * Reading a session as a conversation rather than as a terminal.
 *
 * Every CLI writes a structured transcript while it works. Rendering that is
 * far more readable on a phone than scraping the rendered TUI - it survives
 * scrollback, it separates your turns from the agent's, and tool calls can be
 * folded away instead of filling the screen.
 */

const MAX_TEXT = 8000;

// ------------------------------------------------------------------ locating

/** Newest file under `dir` matching `filter`, or null. */
async function newestFile(dir, filter, since = 0) {
  let best = null;
  const walk = async (d, depth = 0) => {
    if (depth > 5) return;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!filter(e.name)) continue;
      try {
        const s = await stat(full);
        if (s.mtimeMs < since) continue;
        if (!best || s.mtimeMs > best.mtime) best = { path: full, mtime: s.mtimeMs };
      } catch { /* vanished mid-scan */ }
    }
  };
  await walk(dir);
  return best;
}

/** Claude names a project directory after the working directory. */
const claudeProject = (cwd) => expand(cwd).replace(/\//g, '-');

/** Look for this exact conversation. A nearby file may belong to another chat. */
export async function savedChatTranscript(engine, id, env, previous) {
  if (!/^[0-9a-f-]{36}$/i.test(id ?? '') || !['claude', 'codex'].includes(engine)) return {};
  async function hasHistory(path) {
    try { const file = await stat(path); return file.isFile() && file.size > 0; }
    catch (error) {
      if (['ENOENT', 'ENOTDIR'].includes(error.code)) return false;
      throw error;
    }
  }
  try {
    if (previous && await hasHistory(expand(previous))) return { path: previous };
    const home = env.HOME ?? HOME;
    const root = engine === 'claude' ? env.CLAUDE_CONFIG_DIR ?? join(home, '.claude') : env.CODEX_HOME ?? join(home, '.codex');
    for (const folder of engine === 'claude' ? ['projects'] : ['sessions', 'archived_sessions']) {
      const dir = join(expand(root), folder);
      let files;
      try { files = await readdir(dir, { recursive: true }); }
      catch (error) {
        if (error.code === 'ENOENT') continue;
        throw error;
      }
      const name = files.find(file => engine === 'claude' ? basename(file) === `${id}.jsonl` : file.endsWith(`-${id}.jsonl`));
      if (name && await hasHistory(join(dir, name))) return { path: join(dir, name) };
    }
    return { missing: true };
  } catch {
    // An unreadable or moving directory is not proof that history is gone.
    return {};
  }
}

/** Grok names a project directory the URL-encoded working directory. */
const grokProject = (cwd) => encodeURIComponent(expand(cwd));

/**
 * The `session` header record of a pi-family log. omp writes a `title`
 * record ahead of it, so the header is the first *session* line, not the
 * first line - malformed or unrelated leading lines are skipped, still
 * within the same bounded head read.
 */
async function sessionHeader(path) {
  const fh = await open(path, 'r');
  try {
    const buf = Buffer.alloc(64 << 10);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    for (const line of buf.subarray(0, bytesRead).toString('utf8').split('\n')) {
      try {
        const rec = JSON.parse(line);
        if (rec?.type === 'session') return rec;
      } catch { /* malformed or partial line */ }
    }
    return null;
  } finally {
    await fh.close();
  }
}

/** The `limit` newest files under `dir` matching `filter`. */
async function recentFiles(dir, filter, since = 0, limit = 12) {
  const hits = [];
  const walk = async (d, depth = 0) => {
    if (depth > 5) return;
    let entries;
    try { entries = await readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = join(d, e.name);
      if (e.isDirectory()) { await walk(full, depth + 1); continue; }
      if (!filter(e.name)) continue;
      try {
        const s = await stat(full);
        if (s.mtimeMs >= since) hits.push({ path: full, mtime: s.mtimeMs });
      } catch { /* vanished mid-scan */ }
    }
  };
  await walk(dir);
  return hits.sort((a, b) => b.mtime - a.mtime).slice(0, limit);
}

/**
 * Find the transcript a running session is writing to.
 *
 * Match the newest transcript for this
 * account, in this directory, written since the session started.
 */
export async function locate({ engine, home, cwd, startedAt = 0 }) {
  const root = expand(home ?? ENGINES[engine]?.defaultHome ?? HOME);
  const slack = 60_000; // the file appears slightly after we start the agent

  if (engine === 'codex') {
    const dir = join(root, 'sessions');
    if (!existsSync(dir)) return null;
    const hit = await newestFile(dir, (n) => n.endsWith('.jsonl'), startedAt - slack);
    return hit?.path ?? null;
  }

  if (engine === 'claude') {
    const dir = join(root, 'projects', claudeProject(cwd));
    if (!existsSync(dir)) return null;
    const hit = await newestFile(dir, (n) => n.endsWith('.jsonl'), startedAt - slack);
    return hit?.path ?? null;
  }

  if (engine === 'opencode' || engine === 'opencode2') {
    const base = process.env.XDG_DATA_HOME || join(HOME, '.local', 'share');
    for (const name of ['opencode', 'opencode2']) {
      const db = join(base, name, 'opencode.db');
      if (existsSync(db)) return db;
    }
  }

  if (engine === 'pi' || engine === 'omp') {
    // Pi and omp name their per-directory folders differently (pi doubles the
    // dashes), so the header record's own cwd is the identity worth trusting.
    const dir = join(root, ENGINES[engine]?.sessionsDir ?? 'sessions');
    if (!existsSync(dir)) return null;
    for (const f of await recentFiles(dir, (n) => n.endsWith('.jsonl'), startedAt - slack)) {
      const head = await sessionHeader(f.path);
      if (head?.cwd === expand(cwd)) return f.path;
    }
    return null;
  }

  if (engine === 'grok') {
    const dir = join(root, 'sessions', grokProject(cwd));
    if (!existsSync(dir)) return null;
    const hit = await newestFile(dir, (n) => n === 'chat_history.jsonl', startedAt - slack);
    return hit?.path ?? null;
  }

  if (engine === 'muse') {
    const base = process.env.XDG_DATA_HOME || join(HOME, '.local', 'share');
    const dir = join(base, 'muse', 'sessions');
    if (!existsSync(dir)) return null;
    const hit = await newestFile(dir, (n) => n === 'session.jsonl', startedAt - slack);
    return hit?.path ?? null;
  }
  if (engine === 'agy') {
    // conversations/<id>.db is protobuf - undecodable, but still the file a
    // live writer holds open, so it pins the session to its process.
    const dir = join(root, ENGINES.agy?.sessionsDir ?? 'conversations');
    if (!existsSync(dir)) return null;
    const hit = await newestFile(dir, (n) => n.endsWith('.db'), startedAt - slack);
    return hit?.path ?? null;
  }
  if (engine === 'antigravity') {
    // Same protobuf .db as agy, but the sibling .meta's cwd is the identity,
    // so several folders' conversations under one home cannot cross-pair.
    const dir = join(root, 'antigravity-acp', 'conversations');
    if (!existsSync(dir)) return null;
    for (const f of await recentFiles(dir, (n) => n.endsWith('.meta'), startedAt - slack)) {
      try {
        const meta = JSON.parse(readFileSync(f.path, 'utf8'));
        if (meta?.cwd !== expand(cwd)) continue;
        const db = f.path.slice(0, -'.meta'.length) + '.db';
        if (existsSync(db)) return db;
      } catch { /* not our shape */ }
    }
    return null;
  }
  // cursor's store.db is a protobuf blob helm cannot render - no transcript.
  return null;
}

// ------------------------------------------------------------------- parsing

const clip = (s) => {
  const t = String(s ?? '').trim();
  return t.length > MAX_TEXT ? t.slice(0, MAX_TEXT) + '\n…' : t;
};

/** Flatten a content array into display text plus the tools it invoked. */
function blocks(content) {
  if (typeof content === 'string') return { text: content, tools: [], thinking: false };
  if (!Array.isArray(content)) return { text: '', tools: [], thinking: false };

  const parts = [];
  const tools = [];
  let thinking = false;
  for (const [i, b] of content.entries()) {
    if (!b || typeof b !== 'object') continue;
    switch (b.type) {
      case 'text':
      case 'output_text':
      case 'input_text':
        // Helm's "[Image #N]" label just before each picture is for the model.
        if (/^\[Image #\d+\]$/.test(b.text ?? '') && /image/.test(content[i + 1]?.type ?? '')) break;
        if (b.text) parts.push(b.text);
        break;
      case 'thinking':
      case 'redacted_thinking':
        thinking = true;
        break;
      case 'tool_use':
        // Claude says what each command is for; the chat shows that instead of the command.
        tools.push({ name: b.name, input: summarise(b.input),
          ...(typeof b.input?.description === 'string' && b.input.description.trim() ? { description: b.input.description.trim().slice(0, 160) } : {}) });
        break;
      case 'tool_result':
        // The result belongs to the call above it, not to a new turn.
        break;
    }
  }
  return { text: parts.join('\n\n'), tools, thinking };
}

/** One short line describing what a tool was asked to do. */
function summarise(input) {
  if (!input || typeof input !== 'object') return '';
  const first = input.command ?? input.file_path ?? input.path ??
                input.pattern ?? input.query ?? input.url ?? '';
  return String(first).replace(/\s+/g, ' ').slice(0, 120);
}

/** Parse the lines Rust selected from `bytes`; skipped lines need no decoding. */
function parseSelected(bytes, rows, onLine) {
  // The native reader failed here: parse every line, as without it.
  if (!rows) {
    for (const line of bytes.toString('utf8').split(/[\r\n]+/)) if (line) try { onLine(JSON.parse(line)); } catch { /* torn or malformed line */ }
    return;
  }
  for (let i = 0; i < rows.length; i += 2) {
    try { onLine(JSON.parse(bytes.toString('utf8', rows[i], rows[i + 1]))); } catch { /* torn or malformed line */ }
  }
}

// The same lines and callbacks as readLines below, but Rust drops the records
// that `rule` ignores before JavaScript decodes them.
async function readSelectedLines(path, onLine, tailBytes, rule) {
  const fh = await open(path, 'r');
  try {
    if (tailBytes === Infinity) {
      // Readline ends a line at "\n", "\r\n" or a lone "\r". Cut each block
      // after the last line end. A "\r" at the end of the data waits for the
      // next block, which tells a lone "\r" from "\r\n". The read buffer is
      // reused, so an unfinished line is copied out of it.
      let pieces = [], position = 0;
      const chunk = Buffer.allocUnsafe(4 << 20);
      for (;;) {
        const { bytesRead } = await fh.read(chunk, 0, chunk.length, position);
        if (!bytesRead) break;
        position += bytesRead;
        const data = chunk.subarray(0, bytesRead);
        let cut = Math.max(data.lastIndexOf(10), data.lastIndexOf(13)) + 1;
        if (cut === data.length && data[cut - 1] === 13) cut--;
        if (!cut) { pieces.push(Buffer.from(data)); continue; }
        const block = pieces.length ? Buffer.concat([...pieces, data.subarray(0, cut)]) : data.subarray(0, cut);
        parseSelected(block, transcriptLines(block, rule, true), onLine);
        pieces = cut < data.length ? [Buffer.from(data.subarray(cut))] : [];
      }
      if (pieces.length) {
        const block = Buffer.concat(pieces);
        parseSelected(block, transcriptLines(block, rule, true), onLine);
      }
      return;
    }
    const { size } = await fh.stat();
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    // A partial first line is unavoidable when reading a tail; drop it.
    const first = start > 0 ? buf.indexOf(10) : -1;
    const body = start > 0 ? buf.subarray(first < 0 ? buf.length : first + 1) : buf;
    parseSelected(body, transcriptLines(body, rule), onLine);
  } finally {
    await fh.close();
  }
}

async function readLines(path, onLine, { tailBytes = 4 << 20, rule } = {}) {
  if (rule != null && transcriptReader === 'rust') return readSelectedLines(path, onLine, tailBytes, rule);
  if (tailBytes === Infinity) {
    // Full history without allocating the whole rollout. External Codex
    // transcripts can be hundreds of MB after a long-running task.
    for await (const text of fileLines(path)) {
      // A lone return ends a line too, as in the Rust reader. JSON never holds one.
      for (const line of text.split('\r')) {
        if (!line.trim()) continue;
        try { onLine(JSON.parse(line)); } catch { /* torn final write */ }
      }
    }
    return;
  }
  const fh = await open(path, 'r');
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - tailBytes);
    const buf = Buffer.alloc(size - start);
    await fh.read(buf, 0, buf.length, start);
    const text = buf.toString('utf8');
    // A partial first line is unavoidable when reading a tail; drop it.
    const lines = text.split('\n');
    if (start > 0) lines.shift();
    for (const line of lines) {
      if (!line.trim()) continue;
      try { onLine(JSON.parse(line)); } catch { /* torn write at the tail */ }
    }
  } finally {
    await fh.close();
  }
}

function codexParser() {
  const out = [];
  const accept = (rec) => {
    if (rec.type !== 'response_item') return;
    const p = rec.payload;
    if (!p) return;
    // Codex records tool calls as their own response items rather than as
    // blocks inside an assistant message. Keep them in the conversation so
    // an externally-created thread does not turn into a prose-only summary
    // when it is opened in Helm.
    if (['custom_tool_call', 'function_call', 'local_shell_call', 'web_search_call'].includes(p.type)) {
      const input = p.input ?? p.arguments ?? p.action ?? p.command ?? '';
      out.push({
        role: 'assistant', text: '',
        tools: [{ name: p.name ?? (p.type === 'local_shell_call' ? 'shell' : p.type.replace(/_call$/, '')), input: summariseTool(input) }],
        at: rec.timestamp,
      });
      return out.length - 1;
    }
    if (p.type !== 'message') return;
    // `developer` carries injected instructions, not conversation.
    if (p.role !== 'user' && p.role !== 'assistant') return;

    const { text: rawText, tools } = blocks(p.content);
    const attachments = [];
    if (p.role === 'user' && Array.isArray(p.content)) {
      const names = [...rawText.matchAll(/<image name=[^\n>]*? path="([^"\n]+)"\s*>\s*<\/image>/g)].map((m) => basename(m[1]));
      for (const block of p.content) {
        if (block?.type !== 'input_image') continue;
        const url = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url;
        const match = typeof url === 'string' && /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/.exec(url);
        if (!match) continue;
        attachments.push({ filename: names[attachments.length] ?? `image-${attachments.length + 1}`, mime: match[1], data: match[2] });
      }
    }
    const text = attachments.length ? rawText
      .replace(/<image name=[^\n>]*? path="[^"\n]+"\s*>\s*<\/image>/g, '')
      .trim().replace(/^(?:\[Image #\d+\]\s*)+/, '') : rawText;
    if (!text && !tools.length && !attachments.length) return;
    // Codex records the context it sends - the folder's AGENTS.md, the
    // machine's details - as user messages. The owner never typed them.
    if (p.role === 'user' && isCodexContext(text)) return;
    out.push({ role: p.role, text: clip(text), tools, at: rec.timestamp, sourceId: p.id ?? rec.id,
      ...(attachments.length ? { attachments, rawText: clip(rawText) } : {}),
    });
    return out.length - 1;
  };
  return { out, accept };
}

async function codexMessages(path, { tailBytes = 4 << 20, all = false } = {}) {
  const parser = codexParser();
  await readLines(path, parser.accept, { tailBytes: all ? Infinity : tailBytes, rule: RULES.codexMessages });
  return parser.out;
}

function summariseTool(input) {
  if (typeof input === 'string') {
    try { return summarise(JSON.parse(input)); } catch { return input.replace(/\s+/g, ' ').slice(0, 120); }
  }
  return summarise(input);
}

/**
 * Session facts the Codex TUI persists in a rollout and uses for `/status`.
 * A resumed app-server does not emit token usage until another model turn,
 * so reading the final token_count is the only accurate answer immediately
 * after an external CLI hands the thread to Helm.
 */
export async function codexSessionState(path) {
  const state = { settings: null, usage: null, rateLimits: null, cliVersion: null };
  if (!path || !existsSync(path)) return state;
  await readLines(path, (rec) => {
    const p = rec.payload;
    if (rec.type === 'session_meta') {
      state.cliVersion = p?.cli_version ?? state.cliVersion;
      if (!state.settings) state.settings = { cwd: p?.cwd, modelProvider: p?.model_provider };
      return;
    }
    if (rec.type === 'turn_context') {
      state.settings = {
        ...(state.settings ?? {}), cwd: p?.cwd, model: p?.model,
        effort: p?.effort ?? p?.collaboration_mode?.settings?.reasoning_effort,
        approvalPolicy: p?.approval_policy, sandboxPolicy: p?.sandbox_policy,
        permissionProfile: p?.permission_profile, personality: p?.personality,
      };
      return;
    }
    if (rec.type === 'event_msg' && p?.type === 'thread_settings_applied') {
      const x = p.thread_settings ?? {};
      state.settings = {
        ...(state.settings ?? {}), cwd: x.cwd, model: x.model,
        effort: x.reasoning_effort, approvalPolicy: x.approval_policy,
        sandboxPolicy: x.sandbox_policy, permissionProfile: x.permission_profile,
        personality: x.personality, serviceTier: x.service_tier,
      };
      return;
    }
    if (rec.type === 'event_msg' && p?.type === 'token_count') {
      const info = p.info ?? {};
      const camel = (x) => x && ({
        inputTokens: x.input_tokens ?? 0,
        cachedInputTokens: x.cached_input_tokens ?? 0,
        cacheWriteInputTokens: x.cache_write_input_tokens ?? 0,
        outputTokens: x.output_tokens ?? 0,
        reasoningOutputTokens: x.reasoning_output_tokens ?? 0,
        totalTokens: x.total_tokens ?? 0,
      });
      state.usage = {
        total: camel(info.total_token_usage), last: camel(info.last_token_usage),
        modelContextWindow: info.model_context_window ?? null,
      };
      state.rateLimits = p.rate_limits ?? state.rateLimits;
    }
  }, { rule: RULES.codexState });
  return state;
}

/** Read Devin lifecycle markers without blocking chat/terminal RPCs on its large store. */
export function devinActivity(path, sessionId) {
  let phase = null;
  const conn = new DatabaseSync(path, { readOnly: true });
  try {
    // Read raw lifecycle fields: rendered messages intentionally omit
    // tools' result records and the assistant's final-answer phase.
    const rows = conn.prepare('SELECT chat_message FROM message_nodes WHERE session_id = ? ORDER BY node_id DESC LIMIT 100').all(sessionId);
    for (const row of rows) {
      const msg = json(row.chat_message);
      if (msg?.metadata?.telemetry?.source === 'cache_keepalive') continue;
      if (['user', 'tool'].includes(msg?.role)) { return 'working'; }
      if (msg?.role !== 'assistant') continue;
      phase = msg.tool_calls?.length || msg.phase === 'commentary' ? 'working'
        : msg.phase === 'final_answer' || ['stop', 'end_turn'].includes(msg.metadata?.finish_reason) ? 'done' : 'working';
      break;
    }
  } finally { conn.close(); }
  return phase;
}

// A writer lock says who owns a conversation, not whether a turn is running.
// Read a bounded tail and cache by file revision so list refreshes stay cheap.
const activityCache = new Map();
export async function sessionActivity({ engine, path, sessionId, active = false, updatedAt = 0, liveStatus = null }) {
  if (!active) return { status: 'done', turns: 1, updatedAt };
  let phase = null;
  try {
    if (path && ['codex', 'claude', 'pi', 'omp'].includes(engine)) {
      const info = await stat(path);
      updatedAt = info.mtimeMs;
      const key = `${engine}:${path}`;
      const stamp = `${info.size}:${info.mtimeMs}`;
      const hit = activityCache.get(key);
      if (hit?.stamp === stamp) phase = hit.phase;
      else {
        await readLines(path, (rec) => {
          const p = rec.payload;
          if (engine === 'codex') {
            if (rec.type === 'event_msg') {
              if (['task_started', 'turn_started', 'user_message'].includes(p?.type)) phase = 'working';
              if (['task_complete', 'task_completed', 'turn_complete', 'turn_aborted'].includes(p?.type)) phase = 'done';
            }
            if (rec.type === 'response_item' && p?.type === 'message' && p.role === 'assistant' && p.channel === 'final') phase = 'done';
          } else {
            if (rec.isSidechain) return;
            const msg = rec.message;
            if (rec.type === 'user' || msg?.role === 'user') phase = 'working';
            if (msg?.role === 'assistant' || rec.type === 'assistant') {
              const reason = msg?.stop_reason ?? msg?.stopReason;
              if (['end_turn', 'stop', 'stop_sequence', 'max_tokens'].includes(reason)) phase = 'done';
              else if (reason === 'tool_use' || reason === 'toolUse') phase = 'working';
              else if (Array.isArray(msg?.content)) {
                if (msg.content.some((b) => ['tool_use', 'toolCall'].includes(b.type))) phase = 'working';
                // Text alone can be a streamed/intermediate response. The
                // provider's end marker, not content, settles the turn.
              }
            }
          }
        }, { tailBytes: 512 << 10, rule: engine === 'codex' ? RULES.codexActivity : undefined });
        activityCache.set(key, { stamp, phase });
        if (activityCache.size > 1024) activityCache.delete(activityCache.keys().next().value);
      }
    } else if (path && ['opencode', 'opencode2'].includes(engine)) {
      const conn = new DatabaseSync(path, { readOnly: true });
      try {
        const v1 = () => { try { return conn.prepare('SELECT data FROM message WHERE session_id = ? ORDER BY time_created DESC, id DESC LIMIT 1').get(sessionId); } catch { return undefined; } };
        const v2 = () => { try { return conn.prepare('SELECT type, data FROM session_message WHERE session_id = ? ORDER BY seq DESC LIMIT 1').get(sessionId); } catch { return undefined; } };
        // An `opencode` that is OpenCode 2 keeps its chats in the v2 tables.
        let modern = engine === 'opencode';
        let row = modern ? v1() : v2();
        if (!row && modern) { row = v2(); modern = !row; }
        const msg = json(row?.data);
        const role = modern ? msg?.role : row?.type;
        if (role === 'idle') phase = 'done';
        else if (role === 'user') phase = 'working';
        else if (role === 'assistant') {
          const finish = msg?.finish ?? msg?.finishReason ?? msg?.finish_reason;
          if (['tool-calls', 'tool_use', 'toolUse'].includes(finish)) phase = 'working';
          else if (msg?.time?.completed || finish) phase = 'done';
          else phase = 'working';
        }
      } finally { conn.close(); }
    } else if (path && engine === 'devin') {
      phase = await offThread(import.meta.url, 'devinActivity', [path, sessionId]);
    } else if (path) {
      const last = (await messages({ engine, path, sessionId, limit: 1 })).at(-1);
      if (last?.role === 'user') phase = 'working';
      else if (last?.role === 'assistant' && last.tools?.length) phase = 'working';
      // Rendered assistant text/thinking is history, not a completion or
      // liveness signal. Unsupported stores keep their state unknown.
    }
  } catch { /* older schemas and partial writes use the activity fallback */ }
  // Process existence and a recent file write do not prove active work.
  const status = liveStatus ?? (phase === 'done' ? 'idle' : phase) ?? 'unknown';
  return { status, turns: phase === 'done' || status === 'done' ? 1 : 0, updatedAt };
}

const sameTool = (a, b) => a?.name === b?.name && a?.input === b?.input;
function combine(a, b) {
  const text = !a.text ? b.text : !b.text ? a.text
    : b.text.startsWith(a.text) ? b.text : a.text.endsWith(b.text) ? a.text : `${a.text}\n\n${b.text}`;
  // A snapshot repeats the calls before it; a block line adds one more.
  const snapshot = b.tools.length >= a.tools.length && a.tools.every((t, i) => sameTool(t, b.tools[i]));
  return { ...b, text: clip(text), tools: snapshot ? b.tools : [...a.tools, ...b.tools], thinking: a.thinking || b.thinking, at: a.at };
}

/**
 * A note that a CLI wrote as a user message, in its own markup. The owner's
 * words can start with "<" too ("<Button> is cut off"), so only the known
 * notes count, and text that a tag like <some-note> wraps from start to end.
 */
const NOTE = /^<(?:command-(?:name|message|args)|local-command-\w+|system-reminder|task-notification|subagent-message|user_info|bash-(?:input|stdout|stderr))[\s>]|^<[a-z]+[-_][\w-]*[\s>][\s\S]*<\/[a-z]+[-_][\w-]*>$/;
export const cliNote = (text) => NOTE.test(String(text).trim());

function claudeParser(sidechain = false) {
  const out = [], byId = new Map();
  let changedFrom = Infinity;
  const accept = (rec) => {
    if (rec.type !== 'user' && rec.type !== 'assistant') return;
    // A subagent's lines, not this conversation's - unless the file is the
    // subagent's own transcript, where every line is one.
    if (!!rec.isSidechain !== sidechain) return;
    const msg = rec.message;
    if (!msg) return;

    const { text: raw, tools, thinking } = blocks(msg.content);
    const clientId = rec.type === 'user' ? terminalPromptNumber(raw) : undefined;
    const text = clientId ? stripTerminalPromptNumber(raw) : raw;
    if (!text && !tools.length) return;
    // Tool results arrive as user turns; they are not something you said.
    if (rec.type === 'user' && !text) return;
    if (rec.type === 'user' && cliNote(text)) return;
    // Claude's own notes, such as "a background job ended", start with a
    // marker. They wake the agent; nobody wrote them.
    if (rec.type === 'user' && (rec.isMeta || text.startsWith('[SYSTEM NOTIFICATION'))) return;

    const message = {
      role: rec.type, text: clip(text), tools,
      thinking, at: rec.timestamp, sourceId: msg.id ?? rec.uuid, ...(clientId ? { clientId } : {}),
    };
    const at = message.sourceId ? byId.get(message.sourceId) : null;
    changedFrom = Math.min(changedFrom, at ?? out.length);
    if (at == null) {
      if (message.sourceId) byId.set(message.sourceId, out.length);
      out.push(message);
    } else out[at] = combine(out[at], message);
    return at ?? out.length - 1;
  };
  // One reply reaches the file as several lines sharing its id: current
  // Claude Code writes each block - thinking, the text, every tool call - on
  // a line of its own; older versions rewrote growing snapshots. Combine
  // them: keeping only the last line kept the last tool call and dropped
  // everything Claude said before it.
  return { out, accept, get changedFrom() { return changedFrom; },
    clearChanges() { changedFrom = Infinity; } };
}

async function claudeMessages(path, { tailBytes = 4 << 20, all = false, sidechain = false } = {}) {
  const parser = claudeParser(sidechain);
  await readLines(path, parser.accept, { tailBytes: all ? Infinity : tailBytes,
    rule: sidechain ? RULES.claudeSidechain : RULES.claudeMessages });
  return parser.out;
}

/** What the owner said in a Claude chat, whole, with commands as Claude records them. */
export async function claudePrompts(path) {
  const said = [];
  if (path && existsSync(path)) await readLines(path, (rec) => {
    if (rec.type !== 'user' || rec.isMeta || rec.isSidechain || !rec.message) return;
    const text = stripTerminalPromptNumber(blocks(rec.message.content).text ?? '');
    if (text) said.push(text);
  }, { tailBytes: Infinity, rule: RULES.claudeMessages });
  return said;
}

/**
 * A live JSONL reader. Keep display messages, not provider records. The byte
 * cursor includes unfinished bytes. A valid JSON object at EOF also counts
 * as a record, as in the full parser; its eventual newline is not replayed.
 * Providers append records. Check both edges for accidental growing rewrites;
 * arbitrary interior rewrites plus growth require a full read to detect.
 * A new reader rebuilds its state, independently of saved import counts.
 */
export class IncrementalTranscript {
  #parser;
  #digests = [];
  #info = null;
  #invalid = false;
  #offset = 0;
  #pending = [];
  #unterminated = false;
  #guards = [];
  #work = Promise.resolve();

  constructor({ engine, path, sidechain = false }) {
    if (!['codex', 'claude'].includes(engine)) throw new Error('Choose Codex or Claude.');
    this.engine = engine;
    this.path = path;
    this.sidechain = sidechain;
  }

  #accept(record) {
    const index = this.#parser.accept(record);
    if (index != null) this.#digests[index] = createHash('sha256')
      .update(JSON.stringify(this.#parser.out[index])).digest('hex');
  }

  #rule() {
    return this.engine === 'codex' ? RULES.codexMessages : this.sidechain ? RULES.claudeSidechain : RULES.claudeMessages;
  }

  #revision() {
    return Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']
      .map(key => [key, String(this.#info[key])]));
  }

  // Trusted internal callers read the parser's current array without copying.
  // They must not mutate it or retain it across another read.
  read({ trusted = false } = {}) {
    const work = this.#work.then(() => this.#read(trusted));
    this.#work = work.catch(() => {});
    return work;
  }

  async #read(trusted) {
    const fh = await open(this.path, 'r');
    let bytesRead = 0;
    const read = async (start, length, buffer = Buffer.alloc(length)) => {
      let used = 0;
      while (used < length) {
        const result = await fh.read(buffer, used, length - used, start + used);
        bytesRead += result.bytesRead;
        if (!result.bytesRead) break;
        used += result.bytesRead;
      }
      return buffer.subarray(0, used);
    };
    const digest = buffer => createHash('sha256').update(buffer).digest('hex');
    try {
      const info = await fh.stat({ bigint: true });
      const previous = this.#info;
      const unchanged = previous && ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => info[key] === previous[key]);
      if (unchanged && !this.#invalid) return { messages: trusted ? this.#parser.out : structuredClone(this.#parser.out), bytesRead, reset: false, changedFrom: Infinity, digests: trusted ? this.#digests : this.#digests.slice(), revision: this.#revision() };
      let reset = this.#invalid || !!previous && (info.dev !== previous.dev || info.ino !== previous.ino
        || info.size <= previous.size);
      // Detect growing rewrites that change either edge of the old extent.
      // An interior rewrite plus growth cannot be proved from append reads.
      if (previous && !reset) {
        for (const guard of this.#guards) {
          if (digest(await read(guard.start, guard.length)) !== guard.hash) { reset = true; break; }
        }
      }
      if (!this.#parser || reset) {
        this.#parser = this.engine === 'codex' ? codexParser() : claudeParser(this.sidechain);
        this.#digests = [];
        this.#offset = 0;
        this.#pending = [];
        this.#unterminated = false;
      }
      let changedFrom = reset ? 0 : this.#parser.out.length;
      this.#parser.clearChanges?.();
      const size = Number(info.size);
      // Each chunk is used before the next read, and fragments are copied.
      const scratch = Buffer.allocUnsafe(64 << 10);
      while (this.#offset < size) {
        const chunk = await read(this.#offset, Math.min(64 << 10, size - this.#offset), scratch);
        if (!chunk.length) break;
        this.#offset += chunk.length;
        let start = 0, end;
        if (this.#unterminated) {
          const newline = chunk.indexOf(10);
          const prefix = chunk.subarray(0, newline < 0 ? chunk.length : newline);
          if (!/^[\t\r ]*$/.test(prefix.toString('utf8'))) {
            // Appending inside a previously valid EOF record invalidates it.
            // Rebuild without retaining the provider record or replaying it.
            reset = true;
            changedFrom = 0;
            this.#parser = this.engine === 'codex' ? codexParser() : claudeParser(this.sidechain);
            this.#digests = [];
            this.#offset = 0;
            this.#pending = [];
            this.#unterminated = false;
            continue;
          }
          if (newline < 0) continue;
          this.#unterminated = false;
          start = newline + 1;
        }
        const rule = transcriptReader === 'rust' ? this.#rule() : null;
        while ((end = chunk.indexOf(10, start)) !== -1) {
          const part = chunk.subarray(start, end);
          const line = this.#pending.length ? Buffer.concat([...this.#pending, part]) : part;
          this.#pending = [];
          start = end + 1;
          if (rule != null) {
            // Rust drops ignored records before decoding. The joined first
            // line is scanned alone; whole lines after it go in one call.
            parseSelected(line, transcriptLines(line, rule), record => this.#accept(record));
            const last = chunk.lastIndexOf(10);
            if (last >= start) {
              const block = chunk.subarray(start, last);
              parseSelected(block, transcriptLines(block, rule), record => this.#accept(record));
              start = last + 1;
            }
            continue;
          }
          try { this.#accept(JSON.parse(line.toString('utf8'))); }
          catch { /* Ignore malformed complete lines, as the full parser does. */ }
        }
        // Keep fragments until the line ends. Copy each byte at most once
        // when joining a large record, rather than joining on every chunk.
        if (start < chunk.length) this.#pending.push(Buffer.from(chunk.subarray(start)));
      }
      if (this.#pending.length) {
        try {
          const record = JSON.parse(Buffer.concat(this.#pending).toString('utf8'));
          this.#accept(record);
          this.#pending = [];
          this.#unterminated = true;
        } catch { /* Keep unfinished bytes, including a torn Unicode character. */ }
      }
      changedFrom = Math.min(changedFrom, this.#parser.changedFrom ?? Infinity);
      if (!reset && changedFrom === this.#parser.out.length) changedFrom = Infinity;
      this.#guards = [];
      for (const start of new Set([0, Math.max(0, this.#offset - 256)])) {
        const length = Math.min(256, this.#offset - start);
        if (length) this.#guards.push({ start, length, hash: digest(await read(start, length)) });
      }
      // Read the initial extent even while the writer appends. Leave those
      // new bytes for the next read, without making a busy file starve.
      const after = await fh.stat({ bigint: true });
      this.#info = info;
      this.#invalid = this.#offset < size || after.size < info.size
        || after.size === info.size && ['mtimeNs', 'ctimeNs'].some(key => info[key] !== after[key]);
      if (this.#invalid) throw new Error('Read the chat again. The file changed.');

      return { messages: trusted ? this.#parser.out : structuredClone(this.#parser.out), bytesRead, reset, changedFrom, digests: trusted ? this.#digests : this.#digests.slice(), revision: this.#revision() };
    } catch (error) {
      this.#invalid = true;
      throw error;
    } finally { await fh.close(); }
  }
}

function tableColumns(conn, table) {
  try { return new Set(conn.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name)); }
  catch { return new Set(); }
}

function json(value) {
  if (!value || typeof value !== 'string') return null;
  try { return JSON.parse(value); } catch { return null; }
}

function opencodeMessages(db, sessionId, { all = false } = {}) {
  const out = [];
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    const messageCols = tableColumns(conn, 'message');
    const modern = messageCols.has('data');
    // The first rows are the oldest part of a long database. A cold chat
    // needs its end, not hundreds of stale messages before the work the user
    // just came back for.
    const cap = all ? '' : ' LIMIT 400';
    const rows = conn.prepare(modern
      ? `SELECT id, data, time_created FROM (
           SELECT id, data, time_created FROM message
            WHERE session_id = ? ORDER BY time_created DESC, id DESC${cap}
         ) ORDER BY time_created ASC, id ASC`
      : `SELECT id, role, time_created FROM (
           SELECT id, role, time_created FROM message
            WHERE session_id = ? ORDER BY time_created DESC, id DESC${cap}
         ) ORDER BY time_created ASC, id ASC`
    ).all(sessionId);
    for (const r of rows) {
      const message = modern ? json(r.data) ?? {} : r;
      const parts = conn.prepare(modern
        ? `SELECT data FROM part WHERE message_id = ? ORDER BY time_created, id`
        : `SELECT type, text, tool FROM part WHERE message_id = ? ORDER BY rowid`
      ).all(r.id).map((p) => modern ? json(p.data) ?? {} : p);
      const text = parts.filter((p) => p.type === 'text' && !p.synthetic).map((p) => p.text).filter(Boolean).join('\n\n');
      const tools = parts.filter((p) => p.type === 'tool').map((p) => ({
        name: p.tool ?? p.name ?? 'tool', input: summarise(p.state?.input ?? p.input),
      }));
      if (!text && !tools.length) continue;
      out.push({ role: message.role, text: clip(text), tools, at: r.time_created, sourceId: r.id });
    }
    conn.close();
  } catch { /* schema drift or a locked database */ }
  return out;
}

/** OpenCode 2 stores one complete provider-neutral payload per message. */
function opencode2Messages(db, sessionId, { all = false } = {}) {
  const out = [];
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    const cap = all ? '' : ' LIMIT 400';
    const rows = conn.prepare(
      `SELECT id, type, data, time_created, seq FROM (
         SELECT id, type, data, time_created, seq FROM session_message
          WHERE session_id = ? ORDER BY seq DESC${cap}
       ) ORDER BY seq ASC`
    ).all(sessionId);
    for (const r of rows) {
      const message = json(r.data) ?? {};
      const content = Array.isArray(message.content) ? message.content : [];
      const text = [
        ...(typeof message.text === 'string' ? [message.text] : []),
        ...content.filter((p) => p?.type === 'text').map((p) => p.text).filter(Boolean),
      ].join('\n\n');
      const tools = content
        .filter((p) => p?.type === 'tool' || p?.type === 'tool_use')
        .map((p) => ({
          name: p.name ?? p.tool ?? p.toolName ?? 'tool',
          input: summarise(p.state?.input ?? p.input ?? p.arguments),
        }));
      if (!text && !tools.length) continue;
      out.push({
        role: r.type === 'assistant' ? 'assistant' : 'user',
        text: clip(text), tools, at: r.time_created, sourceId: r.id,
      });
    }
    conn.close();
  } catch { /* preview schema drift or a locked database */ }
  return out;
}

function devinMessages(db, sessionId, { all = false } = {}) {
  const out = [];
  try {
    const conn = new DatabaseSync(db, { readOnly: true });
    // Streaming Devin messages are stored as successive snapshots. Reading
    // from the front meant a long session's "latest 120" were actually the
    // first 400 database nodes, so an old chat opened with stale content.
    // Read the tail, keep the newest snapshot for each message, then restore
    // chronological order. `all` is reserved for explicit full-history reads.
    const cap = all ? '' : ' LIMIT 800';
    const rows = conn.prepare(
      `SELECT node_id, chat_message, created_at FROM message_nodes
        WHERE session_id = ? ORDER BY node_id DESC${cap}`
    ).all(sessionId);
    // Devin persists successive snapshots of one streaming message. Keep the
    // final snapshot for each message id, then restore conversation order.
    const latest = new Map();
    for (const r of rows) {
      const m = json(r.chat_message);
      if (!m || !['user', 'assistant'].includes(m.role)) continue;
      const key = m.message_id ?? `${r.node_id}`;
      if (!latest.has(key)) latest.set(key, { ...r, message: m });
    }
    for (const r of [...latest.values()].sort((a, b) => a.node_id - b.node_id)) {
      const m = r.message;
      const text = typeof m.content === 'string' ? m.content : blocks(m.content).text;
      const tools = (m.tool_calls ?? []).map((t) => ({
        name: t.name ?? t.function?.name ?? 'tool',
        input: summarise(t.arguments ?? t.function?.arguments),
      }));
      if (!text && !tools.length) continue;
      // Cache keepalives and injected summaries are implementation detail,
      // not messages the owner typed into the conversation.
      if (m.role === 'user' && m.metadata?.telemetry?.source === 'cache_keepalive') continue;
      out.push({ role: m.role, text: clip(text), tools, at: m.created_at ?? r.created_at, sourceId: m.message_id ?? String(r.node_id) });
    }
    conn.close();
  } catch { /* schema drift or a locked database */ }
  return out;
}

/**
 * Pi-family records: one `message` record per turn half, with the message's
 * content array carrying text, thinking and toolCall parts. `title` and
 * `model_change` records carry the display name and the current model.
 */
async function piMessages(path, { tailBytes = 4 << 20, all = false } = {}) {
  const out = [];
  await readLines(path, (rec) => {
    if (rec.type !== 'message') return;
    const m = rec.message;
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return;
    const parts = Array.isArray(m.content) ? m.content : [];
    const text = parts.filter((p) => p?.type === 'text').map((p) => p.text).filter(Boolean).join('\n\n')
      || (typeof m.content === 'string' ? m.content : '');
    const tools = parts
      .filter((p) => p?.type === 'toolCall' || p?.type === 'tool_use')
      .map((p) => ({ name: p.name ?? p.toolName ?? 'tool', input: summariseTool(p.arguments ?? p.input) }));
    const thinking = parts.some((p) => p?.type === 'thinking');
    if (!text && !tools.length) return;
    out.push({
      role: m.role, text: clip(text), tools, thinking,
      at: rec.timestamp ?? m.timestamp, sourceId: m.id,
    });
  }, { tailBytes: all ? Infinity : tailBytes });
  return out;
}

/**
 * Grok's chat_history.jsonl is flat `{type, content}` records - `type` is the
 * role. Tool calls arrive either as content blocks or OpenAI-style
 * `tool_calls` fields on the record.
 */
async function grokMessages(path, { tailBytes = 4 << 20, all = false } = {}) {
  const out = [];
  await readLines(path, (rec) => {
    const role = rec.role ?? rec.type;
    if (role !== 'user' && role !== 'assistant') return;
    const content = rec.content ?? rec.message?.content;
    const { text, tools, thinking } = blocks(content);
    const flat = text || (content && typeof content === 'object' && !Array.isArray(content) ? content.text ?? '' : '');
    const extra = (rec.tool_calls ?? rec.message?.tool_calls ?? []).map((t) => ({
      name: t.name ?? t.function?.name ?? 'tool',
      input: summariseTool(t.arguments ?? t.function?.arguments ?? t.input),
    }));
    const allTools = [...tools, ...extra];
    if (!flat && !allTools.length) return;
    if (role === 'user' && cliNote(flat)) return; // injected context
    out.push({
      role, text: clip(flat), tools: allTools,
      thinking: thinking || !!rec.reasoning || !!rec.reasoning_content,
      at: rec.timestamp ?? rec.created_at, sourceId: rec.id ?? rec.uuid,
    });
  }, { tailBytes: all ? Infinity : tailBytes });
  return out;
}

/**
 * Muse's session.jsonl is a record-per-line event log; conversation rows look
 * like `{record:{kind|role, content|text}}`. Read only what is plainly there.
 */
async function museMessages(path, { tailBytes = 4 << 20, all = false } = {}) {
  const out = [];
  await readLines(path, (rec) => {
    const r = rec.record ?? rec;
    const role = r.role
      ?? (r.kind === 'user_message' ? 'user' : r.kind === 'assistant_message' ? 'assistant' : null);
    if (role !== 'user' && role !== 'assistant') return;
    const content = r.content ?? r.text ?? r.message;
    const { text, tools } = blocks(content);
    const flat = text || (typeof content === 'string' ? content : '');
    if (!flat && !tools.length) return;
    out.push({
      role, text: clip(flat), tools,
      at: r.timestamp ?? r.at ?? rec.timestamp, sourceId: r.id,
    });
  }, { tailBytes: all ? Infinity : tailBytes });
  return out;
}

/** A persisted, provider-neutral status answer for a session being monitored. */
export async function sessionSnapshot({ engine, path, sessionId, cwd, monitored = true }) {
  const fmt = (n) => Number(n ?? 0).toLocaleString('en-US');
  // The answer renders as Markdown, so what a provider stored cannot become
  // markup of its own.
  const esc = (v) => String(v ?? '').replace(/([\\`*_{}\[\]()<>#+.!|])/g, '\\$1');
  const code = (v) => `\`${String(v ?? '').replace(/`/g, '\\`')}\``;
  const lines = [
    `**Agent:** ${esc(engine)}`,
    `**Chat:** ${esc(sessionId)}`,
    `**Folder:** ${code(cwd)}`,
    monitored ? '**State:** running outside Helm (Helm watches it)' : '**State:** continued in Helm',
  ];
  let usage = null;
  try {
    if (engine === 'claude') {
      const seen = new Map();
      let model = null;
      await readLines(path, (r) => {
        const m = r.message;
        if (r.type !== 'assistant' || !m) return;
        model = m.model ?? model;
        seen.set(m.id ?? r.uuid ?? `${seen.size}`, m.usage ?? {});
      }, { tailBytes: Infinity, rule: RULES.claudeUsage });
      let input = 0, output = 0, cacheRead = 0;
      for (const x of seen.values()) {
        input += Number(x.input_tokens ?? 0);
        output += Number(x.output_tokens ?? 0);
        cacheRead += Number(x.cache_read_input_tokens ?? 0);
      }
      if (model) lines.splice(1, 0, `**Model:** ${esc(model)}`);
      usage = { input, output, cacheRead };
    } else if (engine === 'opencode' || engine === 'opencode2') {
      const conn = new DatabaseSync(path, { readOnly: true });
      const read = (table) => tableColumns(conn, table).has('tokens_input')
        ? conn.prepare(`SELECT tokens_input AS input, tokens_output AS output, tokens_cache_read AS cacheRead, cost, model FROM ${table} WHERE id = ?`).get(sessionId)
        : null;
      // An `opencode` that is OpenCode 2 keeps its chats in session_v2.
      const totals = engine === 'opencode2' ? read('session_v2') : (read('session') ?? read('session_v2'));
      conn.close();
      if (totals?.model) lines.splice(1, 0, `**Model:** ${esc(opencodeModel(totals.model) ?? totals.model)}`);
      if (totals) usage = totals;
    } else if (engine === 'devin') {
      const conn = new DatabaseSync(path, { readOnly: true });
      const row = conn.prepare(`SELECT model, agent_mode FROM sessions WHERE id = ?`).get(sessionId);
      const records = conn.prepare(`SELECT chat_message FROM message_nodes WHERE session_id = ?`).all(sessionId);
      conn.close();
      if (row?.model) lines.splice(1, 0, `**Model:** ${esc(row.model)}`);
      if (row?.agent_mode) lines.splice(2, 0, `**Mode:** ${esc(row.agent_mode)}`);
      const seen = new Map();
      usage = { input: 0, output: 0, cacheRead: 0 };
      for (const m of readUsageMessages(records.map(record => record.chat_message))) {
        if (m?.role !== 'assistant' || !m.message_id) continue;
        seen.set(m.message_id, m.metadata?.metrics ?? {});
      }
      for (const x of seen.values()) {
        usage.input += Number(x.input_tokens ?? 0);
        usage.output += Number(x.output_tokens ?? 0);
        usage.cacheRead += Number(x.cache_read_tokens ?? 0);
      }
    } else if (engine === 'pi' || engine === 'omp') {
      // The last assistant message carries cumulative counters; model_change
      // records carry the model the session ended on.
      let model = null;
      await readLines(path, (r) => {
        if (r.type === 'model_change') model = r.modelId ?? model;
        if (r.type !== 'message' || r.message?.role !== 'assistant') return;
        model ??= r.message.model;
        const u = r.message.usage;
        if (u) usage = {
          input: u.input_tokens ?? u.inputTokens ?? u.input ?? 0,
          output: u.output_tokens ?? u.outputTokens ?? u.output ?? 0,
          cacheRead: u.cache_read_input_tokens ?? u.cacheReadTokens ?? u.cacheRead ?? 0,
          cost: u.cost?.total ?? u.cost,
        };
      }, { tailBytes: Infinity });
      if (model) lines.splice(1, 0, `**Model:** ${esc(model)}`);
    } else if (engine === 'grok') {
      // summary.json sits beside chat_history.jsonl with the current model.
      try {
        const s = JSON.parse(readFileSync(join(path, '..', 'summary.json'), 'utf8'));
        if (s?.current_model_id) lines.splice(1, 0, `**Model:** ${esc(s.current_model_id)}`);
      } catch { /* no summary */ }
    }
  } catch { /* status remains useful even if a provider changes its schema */ }
  let out = `### Chat status\n\n${lines.join('  \n')}`;
  if (usage) {
    const usageLines = [
      `**Input:** ${fmt(usage.input)}`,
      `**Cached input:** ${fmt(usage.cacheRead)}`,
      `**Output:** ${fmt(usage.output)}`,
      ...(usage.cost != null ? [`**Cost:** $${Number(usage.cost).toFixed(4)}`] : []),
    ];
    out += `\n\n### Chat usage\n\n${usageLines.join('  \n')}`;
  }
  return out;
}

function opencodeModel(v) {
  if (typeof v !== 'string' || !v) return null;
  if (!v.startsWith('{')) return v;
  try { const x = JSON.parse(v); return x.id ?? x.modelID ?? null; } catch { return null; }
}

/** A database engine's messages; what `messages` runs on a worker thread. */
export function databaseMessages(engine, path, sessionId, opts) {
  if (engine === 'opencode') {
    // An `opencode` that is OpenCode 2 keeps its chats in the v2 tables.
    let found = [];
    try { found = opencodeMessages(path, sessionId, opts); } catch { /* no v1 tables */ }
    if (found.length) return found;
    try { return opencode2Messages(path, sessionId, opts); } catch { return found; }
  }
  if (engine === 'opencode2') return opencode2Messages(path, sessionId, opts);
  return devinMessages(path, sessionId, opts);
}

/** Read a transcript as a list of messages, oldest first. */
export async function messages({ engine, path, sessionId, limit = 120, all = false, sidechain = false, tailBytes = 4 << 20 }) {
  if (!path || !existsSync(path)) return [];
  let found = [];
  if (engine === 'codex') found = await codexMessages(path, { all, tailBytes });
  else if (engine === 'claude') found = await claudeMessages(path, { all, sidechain, tailBytes });
  // The database engines read synchronously, and a long Devin chat is
  // hundreds of MB of stored snapshots - about a second of a frozen daemon
  // for the default window, nine for the whole history. Off the thread.
  else if (engine === 'opencode' || engine === 'opencode2' || engine === 'devin') {
    found = await offThread(import.meta.url, 'databaseMessages', [engine, path, sessionId, { all }])
      .catch(() => databaseMessages(engine, path, sessionId, { all }));
  }
  else if (engine === 'pi' || engine === 'omp') found = await piMessages(path, { all, tailBytes });
  else if (engine === 'grok') found = await grokMessages(path, { all, tailBytes });
  else if (engine === 'muse') found = await museMessages(path, { all, tailBytes });
  return all ? found : found.slice(-limit);
}
