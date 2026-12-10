import { EventEmitter } from 'node:events';
import { Herdr } from '../herdr.js';

/** How long a pane listing stays good enough to reuse. */
const LIVE_TTL_MS = 1000;

/**
 * The herdr socket API generation this adapter is written against. herdr
 * reports it from `ping`; if it ever moves we want a loud, specific failure at
 * startup rather than subtly wrong behaviour halfway through a session.
 */
export const EXPECTED_PROTOCOL = 22;

export class HerdrRuntime extends EventEmitter {
  capabilities = { agentState: true, rawStream: false, persistent: true };

  #watched = new Map();

  constructor({ herdr } = {}) {
    super();
    this.herdr = herdr ?? new Herdr();
    this.herdr.on('event', (e) => this.#translate(e));
    this.herdr.on('events:open', () => void this.#checkWatched());
    this.herdr.on('events:error', (error) => {
      // A restarted server can reject the full subscription before it opens.
      if (error.code === 'pane_not_found') void this.#checkWatched();
    });
  }

  async #checkWatched() {
    if (!this.#watched.size) return;
    await this.#liveCache.inflight;
    await this.listLive({ fresh: true });
  }

  /**
   * Normalise herdr's envelope into the runtime-neutral events helm listens
   * for. Subscriptions are requested with dotted names (`pane.closed`) but
   * herdr DELIVERS them with underscores (`pane_closed`) - checking the
   * dotted form here silently drops every event, which for
   * `pane_agent_status_changed` means a blocked agent never reaches a phone.
   */
  #translate({ event, data }) {
    if (!data) return;
    if (event === 'pane_agent_status_changed') {
      this.emit('status', {
        paneId: data.pane_id,
        status: data.agent_status,
        agent: data.agent,
      });
      return;
    }
    // The safety net for panes helm did not start: `pane_updated` carries the
    // whole PaneInfo, agent_status included, and needs no per-pane watch.
    if (event === 'pane_updated' && data.pane?.pane_id && data.pane.agent_status) {
      this.emit('status', {
        paneId: data.pane.pane_id,
        status: data.pane.agent_status,
        agent: data.pane.agent,
      });
      return;
    }
    if (event === 'pane_closed' || event === 'pane_exited') {
      const paneId = data.pane?.pane_id ?? data.pane_id;
      this.unwatch({ paneId });
      this.#liveCache.at = 0;
      this.emit('closed', { paneId });
      return;
    }
    // Closing a workspace does not deliver pane_closed for its panes.
    if (event === 'workspace_closed') {
      for (const [paneId, handle] of this.#watched) {
        if (handle.workspaceId === data.workspace_id) this.unwatch({ paneId });
      }
      this.#liveCache.at = 0;
      this.emit('closed', { workspaceId: data.workspace_id });
    }
  }

  async ensureReady() {
    await this.herdr.ensureServer();
    const pong = await this.herdr.ping();

    if (pong.protocol !== EXPECTED_PROTOCOL) {
      throw new Error(
        `herdr ${pong.version} speaks protocol ${pong.protocol}, but this helm build supports ` +
        `protocol ${EXPECTED_PROTOCOL}. Update herdr to 0.9.0 or newer and restart its server, ` +
        `or update helm's adapter.`
      );
    }
    this.version = pong.version;
    this.herdr.startEvents();
    return { version: pong.version, protocol: pong.protocol };
  }

  // ------------------------------------------------------------------ verbs

  async createSession({ cwd, env, label }) {
    const ws = await this.herdr.call('workspace.create', {
      cwd, env, label, focus: false,
    });
    return {
      paneId: ws.root_pane.pane_id,
      workspaceId: ws.workspace.workspace_id,
      tabId: ws.root_pane.tab_id,
    };
  }

  /**
   * Put an agent in a pane.
   *
   * herdr will only start one in a pane that is sitting at its shell prompt,
   * and a freshly created pane is still running shell startup for a moment -
   * long enough to lose the race on a machine with a slow profile. Retry
   * rather than fail a session the user just asked for.
   */
  async startAgent(handle, { kind, args = [], name }) {
    const deadline = Date.now() + 20_000;
    let lastError;
    while (Date.now() < deadline) {
      try {
        await this.herdr.call(
          'agent.start',
          { name, kind, pane_id: handle.paneId, args },
          { timeout: 45_000 }
        );
        return { agentName: name };
      } catch (err) {
        lastError = err;
        if (!/not an available shell|not ready/i.test(err.message)) throw err;
        await new Promise((r) => setTimeout(r, 750));
      }
    }
    throw lastError ?? new Error('pane never became ready for an agent');
  }

  async read(handle, { lines = 200, source = 'recent', ansi = false } = {}) {
    const res = await this.herdr.call('pane.read', {
      pane_id: handle.paneId, source, lines,
      strip_ansi: !ansi, format: ansi ? 'ansi' : 'text',
    });
    return { text: res.read?.text ?? res.text ?? '' };
  }

  sendPrompt(handle, text) {
    return this.herdr.call('agent.prompt', { target: handle.agentName, text });
  }

  sendText(handle, text) {
    return this.herdr.call('pane.send_text', { pane_id: handle.paneId, text });
  }

  sendKeys(handle, keys) {
    return this.herdr.call('pane.send_keys', {
      pane_id: handle.paneId, keys: Array.isArray(keys) ? keys : [keys],
    });
  }

  async close(handle) {
    try {
      await this.herdr.call('workspace.close', { workspace_id: handle.workspaceId });
    } catch { /* already gone is the outcome we wanted */ }
    for (const [paneId, watched] of this.#watched) {
      if (handle.workspaceId && watched.workspaceId === handle.workspaceId) this.unwatch({ paneId });
    }
    this.unwatch(handle);
  }

  /** What the runtime believes is still alive, keyed by pane id. */
  /**
   * What herdr still has running.
   *
   * Two things made this the slowest thing the app waits on, at a measured
   * 200ms while the daemon itself answers a ping in 1ms. It asked herdr two
   * questions one after the other, and herdr answers one request per
   * connection and then hangs up - so that is two connections, set up and
   * torn down, in series. And `session.list` calls this every time, which is
   * every reload of a machine you are looking at.
   *
   * So: both questions at once, and the answer is worth holding on to for a
   * moment. Panes do not appear and vanish inside a second, and anything
   * helm started itself is tracked directly rather than through here.
   */
  #liveCache = { at: 0, value: null, inflight: null };

  async listLive({ fresh = false } = {}) {
    const now = Date.now();
    if (!fresh && this.#liveCache.value && now - this.#liveCache.at < LIVE_TTL_MS) {
      return this.#liveCache.value;
    }
    // A second caller arriving mid-flight waits for the same answer rather
    // than opening its own pair of connections.
    if (this.#liveCache.inflight) return this.#liveCache.inflight;
    this.#liveCache.inflight = this.#fetchLive().finally(() => { this.#liveCache.inflight = null; });
    return this.#liveCache.inflight;
  }

  async #fetchLive() {
    const watched = new Map(this.#watched);
    const live = new Map();
    try {
      const [res, agents] = await Promise.all([
        this.herdr.call('pane.list', {}),
        this.herdr.call('agent.list', {}),
      ]);
      for (const p of res.panes ?? []) {
        live.set(p.pane_id, {
          status: p.agent_status,
          cwd: p.cwd,
          title: p.terminal_title_stripped ?? p.terminal_title,
          workspaceId: p.workspace_id,
          tabId: p.tab_id,
        });
      }
      // Which panes actually hold a recognised agent, and what kind.
      for (const a of agents.agents ?? []) {
        const entry = live.get(a.pane_id);
        if (entry) {
          entry.agentName = a.name;
          entry.engine = a.kind ?? a.agent;
          entry.status = a.status ?? entry.status;
        }
      }
      for (const [paneId, handle] of watched) {
        if (!live.has(paneId) && this.#watched.get(paneId) === handle) this.unwatch({ paneId });
      }
      this.#liveCache = { at: Date.now(), value: live, inflight: this.#liveCache.inflight };
    } catch {
      /* runtime down: caller falls back to last known state */
    }
    return live;
  }

  watch({ paneId, workspaceId = this.#liveCache.value?.get(paneId)?.workspaceId }) {
    const watched = this.#watched.get(paneId);
    if (!paneId || (watched && watched.workspaceId === workspaceId)) return;
    this.#watched.set(paneId, { workspaceId });
    this.herdr.watchPane(paneId);
  }

  unwatch({ paneId }) {
    if (this.#watched.delete(paneId)) this.herdr.unwatchPane(paneId);
  }

  stop() {
    this.#watched.clear();
    this.herdr.close();
  }

  /**
   * Agent kinds this runtime can recognise, with the version of the detection
   * rules behind each. helm surfaces these so a stale manifest is visible
   * rather than showing up as an agent whose state never updates.
   */
  async kinds() {
    try {
      const res = await this.herdr.call('server.agent_manifests', {});
      return (res.manifests ?? []).map((m) => ({
        kind: m.agent,
        detectionVersion: m.active_version,
        updateState: m.remote_update_result,
      })).filter((m) => m.kind);
    } catch {
      return [];
    }
  }
}
