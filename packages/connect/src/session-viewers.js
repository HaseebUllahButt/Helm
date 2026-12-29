import { createHash } from 'node:crypto';
import { stat } from 'node:fs/promises';
import { getProfiles } from './profiles.js';
import { locate, messages as readMessages } from './transcript.js';
import { ENGINES } from './engines.js';
import { withVisualMessages } from './visual.js';
import { wire } from './session-wire.js';

const TRANSCRIPT_POLL_MS = 400;
// Viewers renew while they are open; this is how long a vanished one costs.
const WATCH_TTL_MS = 60_000;
// Terminal chats' pictures, held so that showing several reads the file once.
const HELD_PHOTO_CHARS = 16_000_000;

/**
 * Whoever is looking at a session: which views are open, the terminal
 * screen pushed to them, and the CLI's transcript watched for changes.
 */
export class SessionViewers {
  #sessions;
  #core;
  constructor(sessions, core) {
    this.#sessions = sessions;
    this.#core = core;
  }

  /** sessionId -> (view identity -> expiry), independent leases per device/tab */
  #watching = new Map();
  /** "chat view" of each open view that loads pictures by number. */
  #photoViews = new Set();

  /** Say that somebody is looking at this session; pushes flow while renewed. */
  watch(id, watcher = 'legacy', { photos = false } = {}) {
    const session = this.#sessions.get(id);
    this.#sessions.watching(id); // expire old views before renewing this one
    const viewers = this.#watching.get(id) ?? new Map();
    viewers.set(watcher, Date.now() + WATCH_TTL_MS);
    // `photos`: this view loads pictures by number.
    if (photos) this.#photoViews.add(`${id} ${watcher}`); else this.#photoViews.delete(`${id} ${watcher}`);
    this.#watching.set(id, viewers);
    if (session.nativeChat) this.#sessions.nativeTerminals.renew(id).catch(() => {});
    return { ok: true, last: this.#sessions.events.last(id), status: session.status };
  }

  /** Every open view of this chat loads pictures by number. */
  loadPhotos(id) {
    return this.watching(id) && [...this.#watching.get(id).keys()].every((watcher) => this.#photoViews.has(`${id} ${watcher}`));
  }

  unwatch(id, watcher = 'legacy') {
    const viewers = this.#watching.get(id);
    this.#photoViews.delete(`${id} ${watcher}`);
    viewers?.delete(watcher);
    if (!viewers?.size) this.#watching.delete(id);
    return { ok: true };
  }

  watching(id) {
    const viewers = this.#watching.get(id);
    if (!viewers) return false;
    const now = Date.now();
    for (const [watcher, until] of viewers) if (now > until) { viewers.delete(watcher); this.#photoViews.delete(`${id} ${watcher}`); }
    if (!viewers.size) this.#watching.delete(id);
    return viewers.size > 0;
  }

  /** Only devices with an open view receive this chat's live body. */
  recipients(id) {
    if (!this.watching(id)) return [];
    const recipients = new Set();
    for (const watcher of this.#watching.get(id).keys()) {
      try {
        const identity = JSON.parse(watcher);
        if (!Array.isArray(identity) || typeof identity[0] !== 'string' || identity[0] === 'legacy') return null;
        recipients.add(identity[0]);
      } catch { return null; } // An older caller still receives its normal stream.
    }
    return [...recipients];
  }

  /**
   * The session as a conversation.
   *
   * Falls back to nothing rather than to terminal text: a caller that wants
   * the raw screen asks for it explicitly, and silently returning scrollback
   * here would make the chat view lie about what it is showing.
   */
  async messages(id, { limit = 120, known = null, pageBytes = 4 << 20, photos = true } = {}) {
    limit = Math.max(1, Math.floor(Number(limit) || 120));
    const s = this.#sessions.get(id);
    if (s.driver) return { messages: [], source: 'events' };
    // A launched native process must be linked by process identity, never
    // by the newest file in a folder where several CLIs may be running.
    if (s.nativeCli && !s.transcript) return { messages: withVisualMessages([], this.#sessions.events.tail(id, 0)), status: s.status, source: null };
    if (!s.transcript) {
      const profiles = await getProfiles();
      const profile = profiles.find((p) => p.id === s.profileId);
      const engine = ENGINES[s.engine];
      if (!engine || engine.plain) return { messages: [], source: null };

      // A session helm started knows its account. One it adopted from the
      // keyboard does not - `claudeaa` in a terminal looks the same as `claude` -
      // so try every account home this engine has here and take the newest
      // transcript that matches the directory.
      const homes = profile
        ? [profile.env?.[engine.homeEnv] ?? engine.defaultHome]
        : [...new Set([
            engine.defaultHome,
            ...profiles.filter((p) => p.engine === s.engine).map((p) => p.env?.[engine.homeEnv]).filter(Boolean),
          ])];
      let best = null;
      for (const home of homes) {
        const path = await locate({ engine: s.engine, home, cwd: s.cwd, startedAt: s.createdAt ?? 0 });
        if (!path) continue;
        const mtime = await stat(path).then((st) => st.mtimeMs).catch(() => 0);
        if (!best || mtime > best.mtime) best = { path, mtime };
      }
      s.transcript = best?.path ?? null;
      if (s.transcript && this.#core.index.has(id)) this.#core.save();
    }
    // Asking for messages is how a chat view says it is watching.
    this.watchTranscript(id, s.transcript);
    const tailBytes = Math.max(4 << 20, Number(pageBytes) || 4 << 20);
    const database = ['opencode', 'opencode2', 'devin'].includes(s.engine);
    let messages, available;
    if (s.external && s.transcript && ['codex', 'claude'].includes(s.engine)) {
      const shared = await this.#core.external.readTranscript(s).catch(error => {
        if (error.code === 'ENOENT') return { messages: [] };
        throw error;
      });
      available = shared.messages.length;
      messages = structuredClone(shared.messages.slice(-limit));
    } else {
      messages = await readMessages({ engine: s.engine, path: s.transcript, sessionId: s.engineSessionId,
        limit: limit + 1, all: database && limit > 120, tailBytes });
      available = messages.length;
    }
    if (s.nativeChat) {
      const images = new Map(this.#sessions.events.tail(id, 0).filter(event => event.type === 'native.images')
        .map(event => [event.prompt, event]));
      for (const message of messages) {
        if (s.engine === 'claude' && message.role === 'user' && message.clientId) {
          this.#sessions.inputDelivery?.terminalReceipt(id, message.clientId);
          delete message.clientId;
        }
        const saved = message.role === 'user' && images.get(message.text);
        if (!saved) continue;
        message.text = saved.text;
        message.attachments = saved.attachments.map(image => ({ ...image, data: this.#sessions.events.attachment(id, image.ref) }));
      }
    }
    if (!photos) for (const message of messages) {
      if (message.attachments) message.attachments = message.attachments.map((file) => this.#namePhoto(id, file));
    }
    const truncated = !database && !(s.external && ['codex', 'claude'].includes(s.engine))
      && s.transcript && (await stat(s.transcript).catch(() => ({ size: 0 }))).size > tailBytes;
    const hasMore = available > limit || !!truncated;
    const shown = withVisualMessages(messages.slice(-limit), this.#sessions.events.tail(id, 0));
    // The app reads a native chat every few seconds. When it already has
    // these messages, say so instead of sending the whole list again.
    const version = createHash('sha256').update(JSON.stringify(shown)).digest('base64url').slice(0, 22);
    if (known === version) return { unchanged: true, version, hasMore, status: s.status, source: s.transcript };
    return { messages: shown, version, hasMore, status: s.status, source: s.transcript };
  }

  /** "chat ref" -> base64 of pictures that only the CLI's own file holds. */
  #photos = new Map();
  #photoChars = 0;

  /** The same picture with its number (events.js counts it the same way) in place of its bytes. */
  #namePhoto(id, { data, ...file }) {
    if (!data) return { ...file, missing: true };
    const ref = file.ref ?? createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex').slice(0, 32);
    const key = `${id} ${ref}`;
    this.#photoChars += data.length - (this.#photos.get(key)?.length ?? 0);
    this.#photos.delete(key);
    this.#photos.set(key, data);
    for (const [old, bytes] of this.#photos) {
      if (this.#photoChars <= HELD_PHOTO_CHARS || old === key) break;
      this.#photos.delete(old);
      this.#photoChars -= bytes.length;
    }
    return { ...file, ref };
  }

  /** One picture of a terminal chat, or null when its file no longer has it. */
  async photo(id, ref) {
    const held = this.#photos.get(`${id} ${ref}`);
    if (held) return held;
    const { messages } = await this.messages(id, { limit: 1000, pageBytes: 64 << 20 });
    for (const file of messages.flatMap((message) => message.attachments ?? [])) {
      if (file.data && this.#namePhoto(id, file).ref === ref) return file.data;
    }
    return null;
  }

  async read(id) {
    const s = this.#sessions.get(id);
    if (!s.pty) throw new Error('This chat has no connected terminal.');
    return { text: await this.#core.terminal(s).view(id), session: wire(s) };
  }

  /** id -> { expires, path, poll } for transcripts being watched */
  #transcripts = new Map();
  #stopped = false;

  /** Stop watches and release their saved state when a chat is removed. */
  forget(id) {
    this.#watching.delete(id);
    for (const [key, data] of this.#photos) if (key.startsWith(`${id} `)) { this.#photos.delete(key); this.#photoChars -= data.length; }
    const transcript = this.#transcripts.get(id);
    clearInterval(transcript?.poll);
    this.#transcripts.delete(id);
    this.#core.external?.releaseTranscript?.(this.#core.index.get(id));
  }

  /**
   * End every transcript poll. A poll left running after the
   * daemon stopped kept saving the chat list over the next one's.
   */
  stop() {
    this.#stopped = true;
    for (const [id, t] of this.#transcripts) {
      clearInterval(t.poll);
      this.#core.external?.releaseTranscript?.(this.#core.index.get(id));
    }
    this.#transcripts.clear();
  }

  /** Renew the viewer without sending the same terminal output twice. */
  async attach(id, { cols, rows, renew = false, watcher = 'legacy' } = {}) {
    const s = this.#sessions.get(id);
    if (!s.pty) throw new Error('This chat has no connected terminal.');
    this.#sessions.watch(id, watcher);
    const terminal = this.#core.terminal(s);
    const screen = renew
      ? (await terminal.renew(id), { text: null })
      : terminal.snapshot ? await terminal.snapshot(id, { cols, rows }) : { text: await terminal.view(id, { cols, rows }) };
    return { ...screen, pty: true, session: wire(s) };
  }

  detach(id, watcher = 'legacy') {
    this.#sessions.unwatch(id, watcher);
    if (!this.#sessions.watching(id)) this.#core.terminal(this.#core.index.get(id) ?? {}).unview(id);
    return { ok: true };
  }

  /**
   * Tell chat views when the transcript grows, so they re-read it at once
   * instead of on their next poll. Polls the file's size: cheap, and it works
   * on every filesystem, which fs.watch does not.
   */
  watchTranscript(id, path) {
    if (!path || this.#stopped) return;
    const existing = this.#transcripts.get(id);
    if (existing) {
      existing.expires = Date.now() + WATCH_TTL_MS;
      if (existing.path === path) return;
      clearInterval(existing.poll);
      this.#transcripts.delete(id);
    }
    const t = { path, expires: Date.now() + WATCH_TTL_MS, size: -1, poll: null, busy: false, rest: 0 };
    t.poll = setInterval(async () => {
      if (Date.now() > t.expires) {
        clearInterval(t.poll);
        this.#transcripts.delete(id);
        this.#core.external?.releaseTranscript?.(this.#core.index.get(id));
        return;
      }
      // Keep the rest for providers that still read their full history.
      if (t.busy || Date.now() < t.rest) return;
      t.busy = true;
      try {
        const { size, mtimeMs, ctimeMs, dev, ino } = await stat(path);
        // SQLite writes live updates to a WAL while another CLI is open.
        // Watching only the main database makes OpenCode/Devin appear frozen
        // until their process checkpoints or exits.
        const wal = await stat(`${path}-wal`).catch(() => null);
        const stamp = `${dev}:${ino}:${size}:${mtimeMs}:${ctimeMs}:${wal?.size ?? 0}:${wal?.mtimeMs ?? 0}`;
        if (this.#transcripts.get(id) !== t) return;
        if (t.size !== -1 && stamp !== t.size) {
          this.#sessions.emit('transcript', { id });
          // A Task call lands here first; pick its subagent up at once.
          const session = this.#core.index.get(id);
          if (session) void this.#core.subagents.refreshNative(session);
        }
        if (t.size !== -1 && stamp !== t.size) {
          const session = this.#core.index.get(id);
          if (session?.external && session.driver) {
            const began = Date.now();
            await this.#core.external.importExternalTranscript(session);
            const took = Date.now() - began;
            if (!['codex', 'claude'].includes(session.engine) && took > TRANSCRIPT_POLL_MS / 2) t.rest = Date.now() + took * 3;
          }
        }
        const monitored = this.#core.index.get(id);
        if (monitored?.external && this.#transcripts.get(id) === t) await this.#core.external.refreshExternalActivity(monitored);
        t.size = stamp;
      } catch { /* transcript not written yet */ } finally { t.busy = false; }
    }, TRANSCRIPT_POLL_MS);
    t.poll.unref?.();
    this.#transcripts.set(id, t);
  }
}
