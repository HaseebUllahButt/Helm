import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { setTimeout as rest } from 'node:timers/promises';
import { basename, isAbsolute, join } from 'node:path';
import { callFact, identity, label, save } from './history.js';
import { claudeParser, codexParser } from './scanners.js';
import { foldLinesFrom } from './scan-cache.js';
import { helperUsageDir } from './codex-helpers.js';
import { movedChats, copiedBytes } from './moved-chats.js';

const read = path => { try { return JSON.parse(readFileSync(path)); } catch { return null; } };
const folder = path => typeof path === 'string' && isAbsolute(path) ? path : null;

export function limitFacts(account, time, windows, resets) {
  const rows = [];
  const record = (window, value) => rows.push({ kind: 'limit', account, window, value, time,
    id: identity('limit', account, window, time, value) });
  for (const w of windows) {
    if (Number.isFinite(w.used)) record(/^[\w.+:-]+ [0-9]+[mhd]$/.test(w.label) ? w.label : label(w.label),
      { used: w.used, resetsAt: Number.isFinite(w.resetsAt) ? w.resetsAt : null });
  }
  if (Number.isInteger(resets?.available)) record('credits', { available: resets.available, endsAt: resets.endsAt?.filter(Number.isFinite) });
  return rows;
}

// Track the union of overlapping tool intervals, so parallel calls cannot
// make time in tools exceed the length of the turn.
function event(state, e, ctx, rows) {
  const time = e.at;
  if (!Number.isFinite(time)) return;
  const id = e.id ? identity(e.id) : null;
  state.items ??= {};
  function close(key, ok) {
    const item = state.items[key];
    if (!item) return;
    delete state.items[key];
    if (!item.tool) return;
    rows.push({ ...ctx, model: state.model ?? ctx.model, kind: 'tool', id: identity('tool', ctx.chat, key, item.start),
      time: item.start, tool: item.tool, durationMs: Math.max(0, time - item.start), ok });
    if (!Object.values(state.items).some(i => i.tool)) state.toolMs += Math.max(0, time - state.busy);
  }
  switch (e.type) {
    case 'turn.start':
      if (e.local || e.tentative) break;
      state.start = time;
      state.model = label(e.model ?? ctx.model);
      state.first = null;
      state.toolMs = 0;
      state.items = {};
      break;
    case 'item.start':
      if (state.items[id]) break;
      if (e.kind === 'text') state.items[id] = { start: time };
      if (['tool', 'command', 'edit', 'subagent'].includes(e.kind)) {
        if (!Object.values(state.items).some(i => i.tool)) state.busy = time;
        state.items[id] = { start: time, tool: label(e.name ?? e.kind) };
      }
      break;
    case 'item.delta':
      if (state.items[id] && !state.items[id].tool && e.text && (!e.from || e.firstAt)) state.first ??= e.firstAt ?? time;
      break;
    case 'item.done':
      close(id, e.status === 'ok' && !e.exitCode);
      break;
    case 'turn.done': {
      if (e.local) break;
      for (const key of Object.keys(state.items)) close(key, false);
      const start = state.start ?? (Number.isFinite(e.durationMs) ? time - e.durationMs : null);
      const status = ['ok', 'interrupted', 'error'].includes(e.status) ? e.status : 'unknown';
      const error = status !== 'error' ? null : /limit|quota|429/i.test(e.error) ? 'limit'
        : /timeout|timed out/i.test(e.error) ? 'timeout' : /network|connection/i.test(e.error) ? 'network' : 'other';
      rows.push({ ...ctx, kind: 'turn', model: state.model ?? ctx.model,
        id: identity('turn', ctx.chat, e.turnId ?? time), time, start, status, error,
        firstMs: start && state.first ? Math.max(0, state.first - start) : null, toolMs: state.toolMs ?? null });
      for (const key of Object.keys(state)) delete state[key];
    }
  }
}

// A directory's time changes for additions and removals, but not edits.
// Still stat every known file. Cache metadata only, never the chat text.
function* files(cache, dir, compressed = false, depth = 0) {
  let listing = cache.get(dir);
  try {
    const st = statSync(dir);
    if (listing?.mtime !== st.mtimeMs || listing.ino !== st.ino) {
      const children = [], paths = [];
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        if (e.isDirectory() && depth < 8) children.push(join(dir, e.name));
        else if (e.isFile() && (e.name.endsWith('.jsonl') || compressed && e.name.endsWith('.jsonl.zst'))) paths.push(join(dir, e.name));
      }
      listing = { mtime: st.mtimeMs, ino: st.ino, children, paths };
      cache.set(dir, listing);
    }
  } catch { return; }
  yield* listing.paths;
  for (const child of listing.children) yield* files(cache, child, compressed, depth + 1);
}

// The daemon already announces changed chats. Read the saved list once,
// then keep only the fields needed to link calls to chats.
function sessionIndex(cache, path, changes) {
  const index = cache.sessions ??= { chats: new Map(), native: new Map() };
  const { chats, native } = index;
  const st = statSync(path, { throwIfNoEntry: false });
  const stamp = st && [st.ino, st.size, st.mtimeMs].join(':');
  if (stamp && stamp !== index.stamp && (!index.stamp || !changes)) {
    const saved = read(path);
    if (saved?.sessions) {
      changes = saved.sessions.concat(changes ?? []);
      index.stamp = stamp;
      chats.clear();
      native.clear();
    }
  }
  for (const { id, deleted, engineSessionId, engine, model, engineModel, cwd, profileId } of changes ?? []) {
    const previous = chats.get(id)?.engineSessionId;
    if (previous && native.get(previous) === id) native.delete(previous);
    if (deleted) { chats.delete(id); continue; }
    chats.set(id, { engineSessionId, engine, model, engineModel, cwd, profileId });
    if (engineSessionId) native.set(engineSessionId, id);
  }
  return index;
}

// Only complete lines advance a cursor. Commit rows first: replay after a
// crash is harmless. A replaced file starts over with a fresh parser.
async function scanFile(history, path, parser, handle, copied = 0) {
  let st;
  try { st = statSync(path); } catch { return; }
  const cache = history.scanCache.files;
  const cached = cache.get(path);
  if (cached?.size === st.size && cached.mtime === st.mtimeMs && cached.ino === st.ino && cached.copied === copied) return;
  const stamp = { size: st.size, mtime: st.mtimeMs, ino: st.ino, copied };
  const cursor = join(history.dir, 'sources', identity(path));
  const prior = read(cursor);
  const same = prior?.ino === st.ino && prior.copied === copied;
  if (same && prior.size === st.size && prior.mtime === st.mtimeMs) { cache.set(path, stamp); return; }
  const resume = same && prior.boundary && st.size > prior.size;
  let state = resume ? prior.state : parser?.initState() ?? {};
  const line = (raw, at) => {
    if (parser && !parser.wants(raw) && !raw.includes('"session_meta"') &&
      !raw.includes('"tool_result"') && !raw.includes('"function_call') && !raw.includes('"custom_tool_call')) return;
    let data;
    try { data = JSON.parse(raw); } catch { return; }
    if (!data) return;
    handle(data, state, at, at < copied);
    if (state.seen?.length > 32) state.seen.shift();
  };
  const started = performance.now();
  let result;
  try {
    result = resume && await foldLinesFrom(path, prior.offset, line, prior.boundary, true);
    if (!result || result.rewritten) {
      state = parser?.initState() ?? {};
      result = await foldLinesFrom(path, 0, line, null, true);
    }
  } catch { return; } // disappeared or still being compressed
  // Yield processor time between large files during the first import.
  const elapsed = performance.now() - started;
  if (elapsed >= 8) await rest(Math.min(100, elapsed));
  return () => {
    save(cursor, { ...stamp, offset: result.consumed, boundary: result.boundary, state });
    cache.set(path, stamp);
  };
}

export async function scanHistory(history, { dir, profiles, changes, windows, resets }) {
  mkdirSync(join(history.dir, 'sources'), { recursive: true, mode: 0o700 });
  const cache = history.scanCache ??= { files: new Map(), dirs: new Map() };
  const { chats, native } = sessionIndex(cache, join(dir, 'sessions.json'), changes);
  const accounts = new Map(profiles.map(p => [p.id, p.account]));
  const limits = [], commits = [];
  for (const path of files(cache.dirs, join(dir, 'events'))) {
    const chat = basename(path, '.jsonl'), s = chats.get(chat);
    const ctx = { chat: label(chat), engine: label(s?.engine), model: label(s?.model ?? s?.engineModel),
      folder: folder(s?.cwd), account: accounts.get(s?.profileId) ?? label(s?.profileId) };
    const rows = [];
    const commit = await scanFile(history, path, null, (e, state) => {
      if (e.type === 'limits') limits.push(...limitFacts(ctx.account, e.at, windows(e), resets(e.codexResets)));
      else event(state, e, ctx, rows);
    });
    if (commit) {
      await history.append(rows);
      commits.push(commit);
    }
  }
  for (const p of profiles) {
    for (const w of p.windows ?? []) limits.push(...limitFacts(p.account, w.at, [w]));
    if (p.resets) limits.push(...limitFacts(p.account, p.resets.at, [], p.resets));
  }
  await history.append(limits.sort((a, b) => a.time - b.time));
  for (const commit of commits) commit();

  const moved = movedChats(), homes = new Set();
  for (const { engine, home, account } of profiles) {
    if (!home || homes.has(engine + home)) continue;
    homes.add(engine + home);
    const claude = engine === 'claude';
    const parser = claude ? claudeParser : codexParser;
    const roots = claude ? [join(home, 'projects')] : [join(home, 'sessions'), join(home, 'archived_sessions'), helperUsageDir(home)];
    for (const root of roots) for (const path of files(cache.dirs, root, !claude)) {
      const plain = path.replace(/\.zst$/, '');
      const source = basename(plain, '.jsonl');
      const calls = new Map(), tools = [];
      const commit = await scanFile(history, path, parser, (d, state, at, skip) => {
        if (d.type === 'session_meta') {
          state.chat = label(d.payload?.id);
          state.cwd = folder(d.payload?.cwd);
          return;
        }
        state.source = state.chat ?? source + '.jsonl';
        const time = typeof d.timestamp === 'number' ? d.timestamp * (d.timestamp > 1e12 ? 1 : 1000)
          : Date.parse(d.timestamp ?? d.message?.timestamp);
        if (!Number.isFinite(time)) return;
        const ref = label(d.sessionId ?? state.chat ?? source);
        const ctx = { engine, account, chat: label(native.get(ref) ?? ref), folder: folder(d.cwd ?? state.cwd) };
        // Terminal chats without a Helm log still have tool pairs.
        if (!skip && !native.has(ref)) {
          const parts = claude ? d.message?.content : [d.payload];
          if (Array.isArray(parts)) for (const part of parts) {
            if (!part) continue;
            const key = identity(part.call_id ?? part.tool_use_id ?? part.id);
            if (['tool_use', 'function_call', 'custom_tool_call'].includes(part.type)) {
              state.tools ??= {};
              state.tools[key] = { tool: label(part.name), time };
            } else if (['tool_result', 'function_call_output', 'custom_tool_call_output'].includes(part.type)) {
              const start = state.tools?.[key];
              if (!start) continue;
              tools.push({ ...ctx, ...start, kind: 'tool', id: identity('native-tool', engine, key),
                durationMs: Math.max(0, time - start.time), ok: !part.is_error && part.status !== 'failed' &&
                  !/exited with code [1-9]/i.test(typeof part.output === 'string' ? part.output : '') });
              delete state.tools[key];
            }
          }
        }
        if (claude && d.type === 'assistant') {
          const msg = d.message ?? d;
          if (!msg.model) msg.model = d.model || 'unknown';
        }
        parser.line(d, state, (dims, tokens, id) => {
          if (skip) return;
          ctx.folder = folder(dims.project);
          const key = id ?? [ref, at];
          const model = claude ? dims.model : state.model;
          const prev = calls.get(key);
          if (claude && id) {
            const [, counts] = state.seen.find(entry => entry[0] === id);
            [tokens.input, tokens.output, tokens.cacheWrite, tokens.cacheRead, tokens.cacheWrite1h] = counts;
            tokens.total = tokens.input + tokens.output + tokens.cacheRead + tokens.cacheWrite;
          }
          calls.set(key, callFact(ctx, key, prev?.time ?? time, model, tokens));
        });
      }, copiedBytes(moved, plain));
      if (commit) {
        await history.append([...calls.values(), ...tools]);
        commit();
      }
    }
  }
  history.endScan();
}
