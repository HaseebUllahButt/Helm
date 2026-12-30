import { statSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';

/**
 * Drivers run an agent CLI headless and translate what it says into helm's
 * one vocabulary of session events. Every driver emits the same events, so
 * the app renders Claude Code and Codex with the same components:
 *
 *   turn.start          { turnId, text, local? }  local: helm answered the
 *                                                 turn itself - it is
 *                                                 complete on arrival
 *                       wake: true, text '' - work the agent began by
 *                       itself (a background task finishing); its own turn,
 *                       closed once, never folded into the last one
 *   item.start          { id, kind, turnId, parentId?, ... }   kind: text | thinking | tool | command | edit | subagent
 *   subagent.status     { id, status } native child lifecycle, independent of its parent's turn
 *   item.delta          { id, text }                appended to the item's text / output / input JSON
 *   item.update         { id, ...fields }           e.g. { agent: { status, lastTool, toolUses } }
 *   item.done           { id, status, output?, exitCode?, error? }   status: ok | error | declined
 *   permission.request  { requestId, itemId, kind, title, detail, options[], defaultTo, ... }
 *   permission.resolved { requestId, decision }
 *   turn.done           { turnId, status, costUsd?, usage?, error? }  status: ok | interrupted | error
 *                       (or costTotalUsd: a conversation's running total, where the CLI reports that instead)
 *   status              { status }                  working | blocked | idle | exited
 *   title               { title }                   the name the agent gave its own session
 *   limits              { ... }
 *   error               { message, kind? }
 *
 * A compaction is a `tool` item named `compact`, open while the CLI shrinks
 * its context - whichever way the CLI says so - so every engine shows it the
 * same way.
 *
 * A `subagent` item is a spawned child agent; items that ran inside it carry
 * its id as `parentId` so the app can nest them under the spawn card. Its
 * `agent` field tracks what the engine reports about the child - status,
 * the last tool it ran, its summary when it finishes.
 *
 * A driver is one session: it is created with the resolved profile (command,
 * environment, arguments), a working directory and the options chosen when
 * starting, and it lives as long as the agent process does.
 */

// A model streams a few words at a time; a phone on a bad route does not want
// a WebSocket frame for each. Deltas to the same item are merged for this
// long before they leave the daemon. The first piece after a pause goes at
// once: holding it made every reply's first word 50 ms late.
export const COALESCE_MS = 50;

/** Record a write after the transport takes it, including a hosted pipe's reply. */
export function confirmInputWrite(written, result) {
  if (typeof written !== 'function') return;
  if (typeof result?.then === 'function') void result.then(() => written(), error => written(error));
  else written();
}

export class Driver extends EventEmitter {
  /** itemId -> buffered text */
  #buffer = new Map();
  #flushTimer = null;
  #flushedAt = 0;
  /** The open compaction item, if the CLI is compacting. */
  #compaction = null;

  constructor({ engine, cmd, env, args = [], cwd, model, effort = null, mode, engineSessionId, transcript = null, log = () => {},
                procHost = null, procId = null, openTurn = null, pendingEvents = null, resumeEvents = null, deliveryMode = () => false }) {
    super();
    Object.assign(this, {
      engine, cmd, env, profileArgs: args, cwd, model, effort, mode, engineSessionId, transcript, log,
      // How a process can outlive this daemon: `procHost` is the terminal
      // host, `procId` the id the agent runs under there, and the two getters
      // answer what the event log still has open for the session - read
      // lazily, only when a surviving process is actually rebound.
      procHost, procId, openTurn, pendingEvents, resumeEvents, deliveryMode,
    });
    this.status = 'idle';
    /** requestId -> the permission.request event, until answered */
    this.pending = new Map();
  }

  /** Emit one event, merging text deltas per item. */
  push(type, payload) {
    // The agent starts this text again: what came before it is not its answer.
    if (type === 'item.delta' && payload.replace) this.#buffer.delete(payload.id);
    else if (type === 'item.delta') {
      if (!this.#flushTimer && Date.now() - this.#flushedAt >= COALESCE_MS) {
        this.#flushedAt = Date.now();
        this.emit('event', { type, id: payload.id, text: payload.text });
        return;
      }
      this.#buffer.set(payload.id, (this.#buffer.get(payload.id) ?? '') + payload.text);
      if (!this.#flushTimer) {
        this.#flushTimer = setTimeout(() => this.flush(), COALESCE_MS);
        this.#flushTimer.unref?.();
      }
      return;
    }
    // Anything else must not overtake the text that came before it.
    this.flush();
    if (type === 'status') {
      if (payload.status === 'exited') this.compactionEnded('error', 'the CLI exited while compacting');
      if (payload.status === this.status) return;
      this.status = payload.status;
    }
    if (type === 'permission.request') this.pending.set(payload.requestId, payload);
    if (type === 'permission.resolved') this.pending.delete(payload.requestId);
    this.emit('event', { type, ...payload });
  }

  #reportedUnreadable = false;

  unreadableMessage() {
    // A malformed line can contain private tool input. Do not copy it to the log.
    if (this.#reportedUnreadable) return;
    this.#reportedUnreadable = true;
    const message = 'Helm could not read a reply from the agent. Part of this chat may be missing.';
    this.log(`${this.engine}: ${message}`);
    this.push('error', { kind: 'protocol', message });
  }

  /** Called only when the agent or its worker speaks. */
  heartbeat() { if (this.deliveryMode()) this.emit('activity'); }

  /** The CLI started compacting; repeats while it runs say nothing new. */
  compactionStarted(turnId) {
    if (this.#compaction) return this.#compaction;
    this.#compaction = `compact-${Math.random().toString(36).slice(2, 10)}`;
    this.push('item.start', { id: this.#compaction, kind: 'tool', name: 'compact', turnId: turnId ?? undefined, input: {} });
    return this.#compaction;
  }

  /** The compaction ended: done, failed or abandoned with its turn. */
  compactionEnded(status = 'ok', error) {
    if (!this.#compaction) return;
    const id = this.#compaction;
    this.#compaction = null;
    this.push('item.done', { id, status, ...(error ? { error: String(error) } : {}) });
  }

  get compacting() { return !!this.#compaction; }

  flush() {
    if (this.#flushTimer) { clearTimeout(this.#flushTimer); this.#flushTimer = null; }
    if (this.#buffer.size) this.#flushedAt = Date.now();
    for (const [id, text] of this.#buffer) this.emit('event', { type: 'item.delta', id, text });
    this.#buffer.clear();
  }

  // The verbs a session can ask of any driver. Subclasses implement them.
  // No default sendWithAttachments on purpose: sessions checks for its
  // presence to decide whether the driver can carry image bytes, and a
  // default that quietly dropped them made every attachment vanish.
  get recordsInputAtWrite() { return true; }
  async start() { throw new Error('not implemented'); }
  async send(_text) { throw new Error('not implemented'); }
  /** True for client-side reads that do not start or alter an agent turn. */
  canRunWhileBusy(_text) { return false; }
  /** Slash commands the live CLI says this particular session supports. */
  async availableCommands() { return []; }
  // Summarise the conversation so far into a fresh context window. The
  // default speaks the /compact both CLIs understand as user text.
  async compact(hint, identity) { return this.send('/compact' + (hint ? ` ${hint}` : ''), identity); }
  async answer(_requestId, _decision) { throw new Error('not implemented'); }
  /** The items that the log holds for one reply, oldest first, each with its newest fields. For a restart in the middle of it. */
  itemsOf(turnId) {
    const items = new Map();
    for (const { type, id, at, seq, ...fields } of turnId ? this.resumeEvents?.() ?? [] : []) {
      if (type === 'item.start' && fields.turnId === turnId) items.set(id, { id, ...fields, open: true });
      else if (type === 'item.update' && items.has(id)) Object.assign(items.get(id), fields);
      else if (type === 'item.done' && items.has(id)) items.get(id).open = false;
    }
    return [...items.values()];
  }

  /**
   * Stop the reply in flight. `background`: the owner pressed Stop, so the
   * commands, watches and helpers the CLI left running stop too, where the
   * CLI can stop them. Left alone, each one wakes the agent when it ends.
   */
  async interrupt(_options = {}) { throw new Error('not implemented'); }
  async setModel(_model) { throw new Error('not implemented'); }
  async setMode(_mode) { throw new Error('not implemented'); }
  async kill() { throw new Error('not implemented'); }
}

/** Split a byte stream into lines and parse each as JSON; junk is reported, not fatal. */
export function readJsonLines(stream, onMessage, onJunk = () => {}) {
  let buf = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { onJunk(line); continue; }
      onMessage(msg);
    }
  });
}

/** Wait for an exit or a deadline, without keeping a finished stop alive. */
export async function waitForExit(exited, timeout) {
  let timer;
  try {
    return await Promise.race([exited, new Promise(resolve => { timer = setTimeout(resolve, timeout, null); })]);
  } finally { clearTimeout(timer); }
}

// ----------------------------------------------------------------- versions

const versions = new Map();

/** `major.minor.patch` from the first version-looking token of `bin --version`. */
export function cliVersion(cmd, env = {}) {
  const key = `${cmd}|${env.PATH ?? ''}`;
  if (!versions.has(key)) {
    versions.set(key, new Promise((resolve) => {
      execFile(cmd, ['--version'], { env: { ...process.env, ...env }, timeout: 15_000 }, (err, stdout) => {
        const m = String(stdout ?? '').match(/(\d+)\.(\d+)\.(\d+)/);
        resolve(err && !m ? null : m ? m[0] : null);
      });
    }));
  }
  return versions.get(key);
}

export const semverLess = (a, b) => {
  const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i] < pb[i];
  return false;
};

/**
 * The folder has to exist before a CLI is spawned in it. Node reports a
 * missing `cwd` as `spawn <cmd> ENOENT` - the error for a missing *binary* -
 * so a deleted or mistyped folder read as "devin is not installed" while
 * devin sat on PATH the whole time. Said plainly, in the chat and thrown.
 */
export function assertFolder(driver) {
  let ok = false;
  try { ok = statSync(driver.cwd).isDirectory(); } catch { /* missing */ }
  if (ok) return;
  const message = `the folder ${driver.cwd} does not exist on this machine`;
  driver.push('error', { message, kind: 'spawn' });
  throw Object.assign(new Error(message), { code: 'chat_folder_missing', deliveryNotSent: true });
}

/**
 * The protocol each driver was written against. An older CLI may speak it
 * differently; say so loudly once rather than fail quietly mid-session.
 *
 * Diagnostic only, so a start never waits for it: `vibe-acp --version`
 * alone takes a second, paid by the first chat after every restart. The
 * returned promise is for tests; drivers do not await it.
 */
export function checkVersion(engine, cmd, env, min, log) {
  return cliVersion(cmd, env).then((have) => {
    if (!have) { log(`${engine}: could not read ${cmd} --version; assuming ${min}`); return; }
    if (semverLess(have, min)) {
      log(`${engine}: ${cmd} is ${have}; helm's driver was written against ${min}. Expect breakage - upgrade the CLI.`);
    }
  }).catch((err) => log(`${engine} version check: ${err.message}`));
}
