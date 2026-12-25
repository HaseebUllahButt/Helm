import { getProfiles } from './profiles.js';
import { messages as readMessages } from './transcript.js';
import { findSubagentsDir, nativeAgentFile, nativeSubagent, nativeSubagents, subagentsDir } from './native-subagents.js';
import { codexSubagents, codexChildMessages, cursorMessages, cursorSubagents, eventSubagents, opencodeSubagents, relayToSubagent, unwrapHelperMessage, SUBAGENT_ENGINES } from './cli-subagents.js';
import { ENGINES } from './engines.js';
import { transcriptEvents } from './session-transcript-events.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HELM_DIR } from './paths.js';
import { INPUT_RECEIPT_MS } from './input-delivery.js';

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const invalid = (message, code = 'invalid_argument') => Object.assign(new Error(message), { code });

/** A native CLI may have accepted a message even when its reply was lost. */
export class NativeMessageDelivery {
  active = new Map();
  stopped = false;
  constructor(sessions, { dir = join(HELM_DIR, 'native-message-delivery'), receiptMs = INPUT_RECEIPT_MS } = {}) {
    this.sessions = sessions;
    this.dir = dir;
    this.receiptMs = receiptMs;
  }
  path(actionId, caller) {
    if (!/^[a-f0-9]{32}$/.test(actionId ?? '')) throw invalid('Choose a valid message number.');
    return join(this.dir, `${digest([caller ?? 'local', actionId])}.json`);
  }
  read(path) { return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : null; }
  save(path, record) {
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const temp = `${path}.${randomBytes(8).toString('hex')}.tmp`;
    try { writeFileSync(temp, JSON.stringify(record), { mode: 0o600, flag: 'wx' }); renameSync(temp, path); }
    finally { rmSync(temp, { force: true }); }
  }
  status(actionId, caller, { check = false } = {}) {
    const path = this.path(actionId, caller);
    const record = this.read(path);
    if (record?.relay && (['checking', 'uncertain'].includes(record.state) || record.error?.code === 'helper_delivery_unconfirmed')) {
      return this.#checkStatus(path, record, actionId, check);
    }
    return this.#status(record);
  }
  async #checkStatus(path, record, actionId, check) {
    const due = record.due ?? statSync(path).mtimeMs + this.receiptMs;
    const expired = Date.now() >= due;
    const final = expired && (check || Date.now() >= due + this.receiptMs);
    const checked = await this.sessions.checkNativeDelivery?.(record.relay, actionId, { final });
    record = this.read(path);
    if (record && (checked?.result || checked?.error && record.state !== 'done')) {
      record = { ...record, result: checked.result, error: checked.error, state: 'done' };
      this.save(path, record);
    } else if (record && expired && record.state === 'checking') {
      record = { ...record, due, state: 'uncertain' };
      this.save(path, record);
    }
    return this.#status(record);
  }
  #status(record) {
    return record ? {
      state: record.state === 'queued' ? 'checking' : record.state,
      result: record.result,
      ...(record.state === 'done' && record.error ? { error: record.error } : {}),
    } : { state: 'missing' };
  }
  async deliver({ actionId, id, agentId, data }, caller) {
    if (this.stopped) throw invalid('Helm is restarting. Check the helper again.', 'delivery_pending');
    if (typeof id !== 'string' || !id || typeof agentId !== 'string' || !agentId
      || typeof data !== 'string' || !data.trim() || data.length > 32_000) throw invalid('Choose a valid helper message.');
    const path = this.path(actionId, caller);
    const stamp = digest({ id, agentId, data });
    const held = this.read(path);
    if (held && held.digest !== stamp) throw invalid('This message number belongs to another message.', 'delivery_conflict');
    if (this.active.has(path)) return this.active.get(path);
    if (held && held.state !== 'queued') return this.status(actionId, caller);
    if (!held && this.sessions.machineInputDelivery?.enabled !== true) {
      return this.#deliverLegacy(path, stamp, { id, agentId, data }, actionId, caller);
    }
    const attempt = randomBytes(16).toString('hex');
    const queued = { digest: stamp, state: 'queued', request: { actionId, id, agentId, data }, caller, attempt };
    this.save(path, queued);
    const beforeWrite = () => {
      const current = this.read(path);
      if (this.stopped || current?.state !== 'queued' || current.attempt !== attempt) {
        throw invalid('Helm is checking this helper message.', 'delivery_pending');
      }
      this.save(path, { digest: stamp, state: 'checking', relay: { id, agentId }, attempt, due: Date.now() + this.receiptMs });
    };
    const running = Promise.resolve().then(async () => {
      try {
        const result = await this.sessions.messageNative(id, agentId, data, actionId, beforeWrite);
        const current = this.read(path);
        if (this.stopped || current?.attempt !== attempt || current.state === 'done') return this.status(actionId, caller);
        if (result?.queued) this.save(path, { ...current, state: current.state === 'uncertain' ? 'uncertain' : 'checking',
          relay: { id, agentId }, request: undefined, due: current.due ?? Date.now() + this.receiptMs });
        else this.save(path, { digest: stamp, state: 'done', result });
      } catch (error) {
        const current = this.read(path);
        if (this.stopped || current?.attempt !== attempt || current.state === 'done' || error?.code === 'delivery_pending') return this.status(actionId, caller);
        if (error?.deliveryNotSent === true) {
          this.save(path, { digest: stamp, state: 'done', error: { message: String(error.message ?? error), code: error.code ?? 'delivery_failed' } });
        } else this.save(path, { ...current, state: current.state === 'uncertain' ? 'uncertain' : 'checking',
          relay: { id, agentId }, request: undefined, due: current.due ?? Date.now() + this.receiptMs });
      }
      return this.status(actionId, caller);
    }).finally(() => this.active.delete(path));
    this.active.set(path, running);
    return running;
  }

  #deliverLegacy(path, stamp, { id, agentId, data }, actionId, caller) {
    // Main saves the RPC before sending to the helper and never repeats a checking record.
    this.save(path, { digest: stamp, state: 'checking' });
    const running = Promise.resolve().then(async () => {
      try {
        const result = await this.sessions.messageNative(id, agentId, data);
        this.save(path, { digest: stamp, state: 'done', result });
      } catch (error) {
        if (error?.deliveryNotSent === true) {
          this.save(path, { digest: stamp, state: 'done', error: { message: String(error.message ?? error), code: error.code ?? 'delivery_failed' } });
        } else this.save(path, { digest: stamp, state: 'checking' });
      }
      return this.status(actionId, caller);
    }).finally(() => this.active.delete(path));
    this.active.set(path, running);
    return running;
  }

  resume() {
    if (!existsSync(this.dir)) return;
    for (const name of readdirSync(this.dir)) {
      if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(this.dir, name);
      let record;
      try {
        record = this.read(path);
        if (record?.state === 'queued' && record.request && this.path(record.request.actionId, record.caller) === path) {
          void this.deliver(record.request, record.caller).catch(() => {});
        }
      } catch { /* A damaged record cannot start a send. */ }
    }
  }

  stop() { this.stopped = true; }
}

// How often one Claude session's own subagent folder is re-listed at most.
const NATIVE_POLL_MS = 2_000;
// A woken helper writes its new message within a second. A record that ended
// this long ago belongs to a helper that is not running.
const ENDED_MS = 60_000;
// One reader per engine, so the event log can keep each one's answer until
// the thread changes instead of re-reading the whole thread every poll.
const LOG_SUBAGENTS = new Map();
const logSubagents = (engine) => {
  if (!LOG_SUBAGENTS.has(engine)) LOG_SUBAGENTS.set(engine, (events) => eventSubagents(events, { engine }));
  return LOG_SUBAGENTS.get(engine);
};

/**
 * What the driver last reported for one of Claude's own subagent cards:
 * `nativeAgents` is keyed by the tool call that started it.
 */
const hookState = (s, card) => s.nativeAgents?.[card.toolUseId] ?? s.nativeAgents?.[card.id];

// A Codex helper first appears under its spawn ID. Its saved record uses
// the child ID. An open view can still send the original spawn ID.
function nativeCard(s, id) {
  return s.nativeCards?.find(card => card.id === id)
    ?? (s.engine === 'codex' && id && s.nativeCards?.find(card => card.toolUseId === id || card.threadId === id || card.previousCalls?.includes(id)));
}

const messageTarget = (card) => card.engine === 'codex' && card.fromLog ? card.threadId : card.id;

// The newest messages a native subagent's window shows; a long run is
// thousands, and the end is what the owner opened it for.
const NATIVE_MESSAGES = 600;
const NATIVE_BYTES = 400_000;

/**
 * A CLI's own subagents: the helpers Claude, Codex and the others start by
 * themselves. Helm does not run them; it finds them in each CLI's records,
 * counts them on their chat, and opens one as a chat of its own.
 */
export class SessionSubagents {
  #sessions;
  #core;
  constructor(sessions, core) {
    this.#sessions = sessions;
    this.#core = core;
  }

  /** id -> { key, dir, sig, cards, at, busy }: where each session's subagents are, and what their records last said. */
  native = new Map();
  /** sessionId -> (agent id -> tool calls that ran it): Claude reruns a helper under the SendMessage call that woke it. */
  agentTools = new Map();

  /** Release records owned by a chat that was removed. */
  forget(id) {
    this.native.delete(id);
    this.agentTools.delete(id);
    this.#firstReads.delete(id);
  }

  /** Whether Helm can find this session's own subagents: from its CLI's records, or from what its log saw start. */
  hasNative(s) { return SUBAGENT_ENGINES.has(s.engine) || !!s.spawned; }

  #firstReads = new Set();
  #firstReading = false;
  firstNativeRead(s) {
    this.#firstReads.add(s.id);
    if (this.#firstReading) return;
    this.#firstReading = true;
    void (async () => {
      try {
        for (const id of this.#firstReads) {
          this.#firstReads.delete(id);
          const live = this.#core.index.get(id);
          if (live && !this.native.has(id)) await this.refreshNative(live);
          await new Promise((resolve) => setImmediate(resolve));
        }
      } finally { this.#firstReading = false; }
    })();
  }

  /**
   * What the driver last reported for one subagent card: `nativeAgents` is
   * keyed by the tool call that started it, or by the one that woke it again.
   */
  hookState(s, card) {
    const direct = hookState(s, card);
    if (direct) return direct;
    for (const tool of this.agentTools.get(s.id)?.get(card.id) ?? []) if (s.nativeAgents?.[tool]) return s.nativeAgents[tool];
    return undefined;
  }

  /**
   * One card per subagent: its records give the title, model, branch and
   * reply; what the driver last reported for the same tool call, when it
   * did, is the fresher state (waiting on you, still running, failed).
   */
  nativeCards(s) {
    return (this.native.get(s.id)?.cards ?? []).map((card) => {
      const state = this.hookState(s, card);
      // Claude reports live tasks separately. A saved spawn without a live
      // task cannot keep a finished chat working, even after a restart.
      if (!state && card.fromLog && s.driver === 'claude' && !s.external && s.status === 'idle'
        && ['working', 'blocked'].includes(card.status)) return { ...card, status: 'interrupted', canMessage: false };
      const shown = ['working', 'blocked', 'error'].includes(state) && state !== card.status ? { ...card, status: state } : card;
      return { ...shown, canMessage: this.#canMessage(s, card) };
    });
  }

  /** A parent that can pass a message on: its CLI has a tool for it, and Helm can type into it. */
  #canMessage(s, card) {
    if (!s.driver && !s.nativeChat) return false;
    if (s.engine === 'codex') {
      const id = messageTarget(card);
      return !!id && id !== s.engineSessionId;
    }
    return !card.fromLog && !!card.target && ['claude', 'opencode', 'opencode2'].includes(s.engine);
  }

  async #engineEnv(s) {
    const profile = (await getProfiles()).find((p) => p.id === s.profileId);
    return profile?.env ?? {};
  }

  /** A Claude session's subagent folder; null until Claude has made it. */
  async #nativeDir(s) {
    if (s.transcript) return subagentsDir(s.transcript);
    if (!s.engineSessionId) return null;
    const engine = ENGINES.claude;
    return findSubagentsDir({ home: (await this.#engineEnv(s))[engine.homeEnv] ?? engine.defaultHome, cwd: s.cwd, sessionId: s.engineSessionId });
  }

  /**
   * Re-read a session's own subagents (Claude's Agent tool, Codex's
   * spawn_agent, OpenCode's task...) and tell the app when what it shows
   * changed. At most every NATIVE_POLL_MS, one at a time.
   */
  async refreshNative(s, { force = false } = {}) {
    if (!this.hasNative(s) || !this.#core.index.has(s.id)) { this.native.delete(s.id); return; }
    let n = this.native.get(s.id);
    // '[]' is "none": a session that never had any announces nothing.
    if (!n) this.native.set(s.id, n = { key: null, dir: null, sig: '[]', cards: [], at: 0, busy: null });
    if (n.busy) { if (!force) return; await n.busy; }
    if (!force && Date.now() - n.at < NATIVE_POLL_MS) return;
    n.at = Date.now();
    n.busy = this.#readNative(s, n).finally(() => { n.busy = null; });
    return n.busy;
  }

  /** The subagents a CLI's own records hold for this session. */
  async #storedAgents(s, n) {
    if (s.engine === 'claude') {
      const key = `${s.transcript ?? ''}|${s.engineSessionId ?? ''}|${s.profileId ?? ''}|${s.cwd ?? ''}`;
      if (n.key !== key || !n.dir) { n.key = key; n.dir = await this.#nativeDir(s); }
      // A Workflow's agents take no messages: no target, so no message box.
      return (await nativeSubagents(n.dir)).map((agent) => ({ ...agent, engine: 'claude', target: agent.workflow ? null : agent.id }));
    }
    if (!s.engineSessionId) return [];
    const env = await this.#engineEnv(s);
    if (s.engine === 'codex') return codexSubagents({ home: env.CODEX_HOME ?? ENGINES.codex.defaultHome, threadId: s.engineSessionId });
    if (s.engine === 'opencode' || s.engine === 'opencode2') return opencodeSubagents({ dataHome: env.XDG_DATA_HOME, sessionId: s.engineSessionId, engine: s.engine });
    if (s.engine === 'cursor') return cursorSubagents({ home: ENGINES.cursor?.defaultHome, chatId: s.engineSessionId });
    return [];
  }

  // Use the same saved calls at startup and while the chat is open. Only
  // retire duplicate work. Keep failures and unanswered requests visible.
  logCards(s) {
    const name = s.engine === 'codex' ? 'subagents:codex:v2' : `subagents:${s.engine}`;
    const cards = this.#sessions.events.derive(s.id, logSubagents(s.engine), 0, { name });
    let repaired = false;
    if (s.engine === 'codex' && s.nativeAgents) {
      for (const card of cards) for (const id of card.previousCalls ?? []) {
        if (s.nativeAgents[id] !== 'working') continue;
        delete s.nativeAgents[id];
        repaired = true;
      }
    }
    if (repaired && !Object.keys(s.nativeAgents).length) delete s.nativeAgents;
    return { cards, repaired };
  }

  async #readNative(s, n) {
    try {
      const agents = await this.#storedAgents(s, n);
      if (this.native.get(s.id) !== n || this.#core.index.get(s.id) !== s) return;
      // What the chat's own log saw start: every helper of a CLI that keeps
      // no record Helm can read, and any not written down yet. One the
      // records already hold is the same helper - it only lends its tool
      // call, so the card and the step in the chat open the same thing.
      let repaired = false;
      if (s.spawned) {
        const byId = new Map(agents.map((agent) => [agent.id, agent]));
        const byTool = new Map(agents.filter((agent) => agent.toolUseId).map((agent) => [agent.toolUseId, agent]));
        const log = this.logCards(s);
        repaired = log.repaired;
        for (const card of log.cards) {
          const stored = byTool.get(card.id) ?? (card.threadId && byId.get(card.threadId));
          if (stored) {
            stored.toolUseId ??= card.id;
            if (card.previousCalls) stored.previousCalls = card.previousCalls;
            continue;
          }
          agents.push({ ...card });
        }
      }
      agents.sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
      if (s.engine === 'claude') this.#dropEnded(s, agents);
      const sig = JSON.stringify(agents.map((a) => [a.id, a.status, a.title, a.model, a.last, a.branch, a.toolUseId, a.threadId, a.previousCalls]));
      if (!repaired && sig === n.sig) return;
      n.sig = sig;
      n.cards = agents;
      const previous = s.team?.working;
      this.#core.delegation.refreshTeam(s);
      if (repaired || previous !== s.team?.working) this.#core.save();
    } catch (err) { this.#sessions.log(`native subagents: ${err.message}`); }
  }

  /**
   * A Claude helper whose own record ended a while ago is not running,
   * whatever an older report said. Claude sends no end notice for some (a
   * stopped helper, a helper woken again under a newer call). The trimmed
   * log cannot tell, and that report kept the chat busy for hours.
   */
  #dropEnded(s, cards, now = Date.now()) {
    let changed = false;
    for (const card of cards) {
      if (card.fromLog || card.status !== 'done' || now - card.updatedAt < ENDED_MS) continue;
      for (const id of [card.toolUseId, card.id, ...(this.agentTools.get(s.id)?.get(card.id) ?? [])]) {
        if (id && ['working', 'blocked'].includes(s.nativeAgents?.[id])) { delete s.nativeAgents[id]; changed = true; }
      }
    }
    if (!changed) return;
    this.#core.delegation.refreshTeam(s);
    this.#core.save();
  }

  /** One of a session's own subagents, with its result and recent activity; `full` adds its whole conversation. */
  async nativeAgent(id, agentId, { full = false, limit = NATIVE_MESSAGES } = {}) {
    const s = this.#sessions.get(id);
    if (!this.hasNative(s)) throw new Error('this chat has no subagents');
    await this.refreshNative(s, { force: true });
    const card = nativeCard(s, agentId);
    if (!card) throw new Error('no such subagent');
    const raw = this.native.get(s.id)?.cards.find((a) => a.id === card.id) ?? card;
    const sent = (s.nativeSent?.[messageTarget(card)] ?? []);
    let agent = { ...card, result: card.last, activity: [], task: raw.prompt ?? '' };
    if (s.engine === 'claude' && !raw.fromLog) {
      const detail = await nativeSubagent(this.native.get(s.id)?.dir, agentId);
      if (!detail) throw new Error('no such subagent');
      agent = { ...detail, engine: 'claude', target: card.target, canMessage: card.canMessage, status: card.status };
    }
    if (!full) return { agent };
    let found;
    if (raw.fromLog) {
      return { agent, events: this.#logAgentEvents(s, raw, ['working', 'blocked'].includes(card.status), sent), more: false };
    } else if (s.engine === 'claude') {
      // The whole conversation, drawn like any chat: a window onto the file
      // Claude writes, re-read each time it is asked for.
      const path = await nativeAgentFile(this.native.get(s.id)?.dir, agentId);
      if (!path) throw new Error('no such subagent');
      found = (await readMessages({ engine: 'claude', path, all: true, sidechain: true }))
        .map(unwrapHelperMessage);
    } else if (s.engine === 'codex') {
      found = (await codexChildMessages(raw.path, { sent })).map(unwrapHelperMessage);
    } else if (s.engine === 'cursor') {
      found = await cursorMessages(raw.path);
    } else {
      found = (await readMessages({ engine: s.engine, path: raw.path, sessionId: agentId, all: true }))
        .map(unwrapHelperMessage);
    }
    // A message sent since its record last moved is on its way through the
    // parent: it shows as sent now, and the record's own copy replaces it.
    const newest = Math.max(0, ...found.map(m => Date.parse(m.at ?? '') || 0));
    for (const m of sent) {
      if (!m.id) {
        if (m.at > newest && !found.some(f => f.role === 'user' && f.text?.trim() === m.text.trim())) {
          found.push({ role: 'user', text: m.text, tools: [], at: new Date(m.at).toISOString() });
        }
      } else if (!found.some(f => f.messageId === m.id)) {
        found.push({ role: 'user', text: m.text, tools: [], messageId: m.id, tentative: !m.accepted, at: new Date(m.at).toISOString() });
      }
    }
    limit = Math.max(1, Math.floor(Number(limit) || NATIVE_MESSAGES));
    let from = found.length, bytes = 0;
    while (from > 0 && found.length - from < limit) {
      bytes += JSON.stringify(found[from - 1]).length;
      if (bytes > Math.max(NATIVE_BYTES, limit * NATIVE_BYTES / 40) && from < found.length) break;
      from--;
    }
    let parent = from;
    while (parent > 0 && found[parent]?.role !== 'user') parent--;
    const context = from > parent && found[parent]?.role === 'user'
      ? { id: `native-message-${found[parent].sourceId ?? parent}-0`, text: found[parent].text, at: found[parent].at } : null;
    const events = transcriptEvents(found.slice(from), { offset: from, context, open: ['working', 'blocked'].includes(card.status) });
    return { agent, events, more: from > 0 };
  }

  /**
   * A subagent's run as the chat's log recorded it: the step that started
   * it, then everything that ran inside it, as one turn of its own.
   */
  #logAgentEvents(s, card, open, sent) {
    const all = this.#sessions.events.tail(s.id, 0);
    const inside = new Set([card.id]);
    const out = [];
    let seq = 0;
    let turnId = 'agent';
    const push = (event) => out.push({ ...event, turnId, parentId: undefined, seq: ++seq });
    const start = all.find((e) => e.type === 'item.start' && e.id === card.id);
    push({ type: 'turn.start', text: card.prompt || card.title, at: start?.at });
    // Until the child has a saved record, its own input is absent from
    // the parent log. Place each owner message before the next reply.
    let next = 0;
    const messagesThrough = (at) => {
      while (next < sent.length && sent[next].at <= at) {
        const m = sent[next++];
        push({ type: 'turn.done', status: 'ok' });
        turnId = 'agent-' + (m.id ?? next);
        push({ type: 'turn.start', text: m.text, at: m.at, messageId: m.id, tentative: !!m.id && !m.accepted });
      }
    };
    let reply = '';
    for (const e of all) {
      if (e.type === 'item.start' && e.parentId && inside.has(e.parentId)) inside.add(e.id);
      if (e.id === card.id && e.type === 'item.done' && e.output) reply = e.output;
      if (e.id && e.id !== card.id && inside.has(e.id) && e.type.startsWith('item.')) {
        if (e.type === 'item.start') messagesThrough(e.at);
        push(e);
      }
    }
    if (reply) {
      push({ type: 'item.start', id: `${card.id}:reply`, kind: 'text' });
      push({ type: 'item.delta', id: `${card.id}:reply`, text: reply });
      push({ type: 'item.done', id: `${card.id}:reply`, status: 'ok' });
    }
    messagesThrough(Infinity);
    if (!open) push({ type: 'turn.done', status: 'ok' });
    return out;
  }

  /**
   * Message one of a session's own subagents. Codex lets Helm speak on the
   * helper's own thread. Claude and OpenCode keep their helpers inside the
   * parent's process, so the parent is asked to pass the words on with its
   * own tool for it (Claude's SendMessage, OpenCode's task). Either way the
   * helper picks up where it was, with everything it knew; its own record
   * shows the reply.
   */
  async messageNative(id, agentId, text, messageId, beforeWrite) {
    let s, body, card, d;
    try {
      s = this.#sessions.get(id);
      body = String(text ?? '').replace(/\r\n?/g, '\n').trim();
      if (!body) throw new Error('write a message first');
      if (body.length > 32_000) throw new Error('that message is too long');
      await this.refreshNative(s, { force: true });
      card = nativeCard(s, agentId);
      if (!card) throw new Error('no such subagent');
      if (!card.canMessage) throw new Error(s.driver || s.nativeChat
        ? `${ENGINES[s.engine]?.label ?? s.engine} cannot pass messages to its helpers.`
        : 'Open the main chat in Helm to message its helpers.');
      if (s.engine === 'codex') {
        d = this.#core.drivers.get(id);
        if (!d && s.external) throw new Error('Continue this chat in Helm first, then message its helpers.');
        if (!d) { await this.#sessions.connect(id); d = this.#core.drivers.get(id); }
        if (typeof d?.messageSubagent !== 'function') throw new Error('This chat cannot reach its helpers right now.');
      }
    } catch (failure) {
      const error = failure instanceof Error ? failure : new Error(String(failure));
      error.deliveryNotSent = true;
      throw error;
    }
    // Codex takes it straight on the helper's own thread, no model in the
    // way; the rest are asked to pass it on.
    let result = {};
    const target = messageTarget(card);
    const at = Date.now();
    if (s.engine === 'codex') {
      if (messageId) result = await d.messageSubagent(target, body, messageId, beforeWrite);
      else await d.messageSubagent(target, body);
      void this.refreshNative(s, { force: true });
    } else {
      const data = relayToSubagent(s.engine, card, body, messageId);
      if (!messageId) result = await this.#sessions.input(id, data);
      else {
        if (this.#sessions.inputDelivery) await this.#sessions.inputDelivery.deliver({ id, data, messageId }, `native-relay:${id}`);
        else { beforeWrite?.(); await this.#sessions.input(id, data); }
        result = { queued: true };
      }
    }
    s.nativeSent ??= {};
    const sent = s.nativeSent[target] ?? [];
    if (messageId) s.nativeSent[target] = [...sent.filter(m => m.id !== messageId),
      { id: messageId, text: body, accepted: result?.accepted === true, at }].slice(-20);
    else s.nativeSent[target] = [...sent, { text: body, at }].slice(-20);
    this.#core.save();
    return { ok: true, ...(messageId ? { queued: result?.accepted !== true } : {}), ...result };
  }

  async checkNativeDelivery({ id, agentId }, messageId, { final = false } = {}) {
    const parent = this.#sessions.inputDelivery?.status(messageId, `native-relay:${id}`);
    const history = await this.nativeAgent(id, agentId, { full: true }).catch(() => null);
    if (history?.events.some(e => e.messageId === messageId && !e.tentative)) return { result: { ok: true, accepted: true } };
    if (parent?.error) return { error: parent.error };
    if (parent?.delivery?.state === 'failed') {
      return { error: { message: parent.delivery.reason || 'The main chat stopped before the helper confirmed this message.', code: 'delivery_failed' } };
    }
    if (!final) return;
    const main = this.#sessions.get(id);
    if (main.nativeChat || main.nativeCli) {
      return { error: { message: 'Helm could not confirm that the terminal passed this message to the helper. Check the helper before sending again.', code: 'helper_delivery_unconfirmed' } };
    }
    if (history && parent?.delivery?.state === 'done' && parent.delivery.accepted
      && ['idle', 'exited'].includes(main.status) && !this.#sessions.events.activeTurn(id)) {
      return { error: { message: 'The main chat finished but did not pass this message to the helper.', code: 'delivery_failed' } };
    }
  }
}
