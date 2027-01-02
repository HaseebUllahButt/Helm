import { GuestWork } from './guest-work.js';
import { StartReceipts } from './start-receipts.js';
import { assertRestoreReviewed } from './restore-guard.js';
import { listIntegrations, addMcp, removeMcp, connectMcp, addSkills, removeSkill, changePlugin } from './integrations.js';
import WebSocket from 'ws';
import { firstRows, pendingSummary } from './session-wire.js';
import { encodeTunnelFrame, decodeTunnelFrame, frameCompress, TunnelFrames } from '../../protocol/tunnel-frame.js';
import { FrameLanes, FramePieces, laneKey } from '../../protocol/frame-lanes.js';
import { createHash, hash } from 'node:crypto';
import { beginTransferActivity } from '@helm/protocol/transfer-activity';
import { hostname, platform, arch, release, homedir } from 'node:os';
import { connectLoopback, checkSharePort } from './loopback.js';
import { T, M, E, CONTROLLER_WORDS, CONTROLLER_REFUSAL } from '@helm/protocol';
import { brainHost } from '@helm/protocol/brain-host';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import {
  loadNetwork, mergeRoster, allEndpoints, describeSelf, hubCredential, secureHubAddress,
  roster as rosterOf, rosterHash, machineName, NAME_RULE, machineKind,
  MACHINE_KINDS, saveNetwork, watchNetwork,
} from '@helm/protocol/network';
import { wakeState, wakeHash, WAKE_EXEC } from '@helm/protocol/wake-state';
import { localWakeAdapters, sendWake, wakeExecArgs } from './wake-machine.js';
import { logReader, nativeFeatures } from './log-index-native.js';
import { BASH_GUARD_MODES } from './pi-settings.js';
import { modesFor, defaultMode, isReadOnly } from './modes.js';
import { Sessions, wire } from './sessions.js';
import { fillPhotos } from './session-attachments.js';
import { getProfiles, refreshProfiles, currentProfiles, materialize } from './profiles.js';
import { listModels, mergeLiveModelCatalog, followNewModels, setAsideSignedOut } from './models.js';
import { nativeControls, nativeModelChoices, nativeEffortChoices } from './native-controls.js';
import { nativeClaudeAccount, nativeAccount } from './native-account.js';
import { readProcess } from './takeover.js';
import { codexLogin, codexSignIns } from './codex-login.js';
import { usableProfiles, authStatuses, authReasons } from './auth.js';
import { listCommands } from './commands.js';
import { contextLimit } from './context-limit.js';
import { projectKeysFor } from './project-key.js';
import { accountKey, modelPrefs, modelWatch, dismissModelNews, saveModelPrefs, startPrefs, saveStartPrefs, subagentPrefs, saveSubagentPrefs, pickerPrefs, savePickerPrefs, applyModelPrefs, loadSettings, listProjects, saveProject, removeProject, cliAutoUpdate, saveCliAutoUpdate } from './settings.js';
import { ENGINES } from './engines.js';
import * as fsApi from './fs.js';
import { join } from 'node:path';
import { inventory, inventoryPage, scratchFolder } from './inventory.js';
import { sameJson, traceJson } from './json-same.js';
import { startHistory } from './usage-history.js';
import { UsageReader, foldBuckets } from '@helm/usage';
import { workReport } from '@helm/usage/work';
import { HELM_DIR, collapse, expand } from './paths.js';
import { sshInfo, applyPeers } from './ssh.js';
import { PeerHub, directCaller } from './peer.js';
import { allowDirectSignal } from './direct-auth.js';
import { LanDiscovery, withHeardAddresses, localSignalRouter } from './lan-discovery.js';
import { describe as describeAsk, describeDone, describeCaptcha, describeReminder } from './notify.js';
import { listShares, addShare, removeShare, removeChatShares, publicShare, assertShareNameAvailable } from './shares.js';
import { Forwards, forwardedPorts } from './forwards.js';
import { LocalModelHost } from './local-model-host.js';
import { LocalModelAccounts, localProfileCatalog } from './local-model-accounts.js';
import { LocalModelJobs } from './local-model-jobs.js';
import { Screens } from './screen.js';
import { ownerSeenAt, ownerDevice, noteOwnerDevice, OWNER_METHODS } from '@helm/protocol/owner-seen';
import { publicHosts } from '@helm/protocol/share';
import { brief, render, summaryLine, readThread, readSnapshot, FULL_ID, sessionMatches, snapshotReply, writeSnapshot, mergeSnapshot, fold } from './brain.js';
import { forWire } from './events.js';
import { hubRpc } from './hub-client.js';
import { HubMesh } from './hub-mesh.js';
import { transcribe, canTranscribe, setGroqKey, directVoice } from './voice.js';
import { publishedKeys, answerCodeKeyProof } from './code-transfer.js';
import { Handoffs } from './handoffs.js';
import { TaskTransfers } from './task-transfer.js';
import { ChatMoves } from './chat-move.js';
import { connectApp } from './share-http.js';
import { TunnelSender, TunnelReceiver, TUNNEL_SOCKET_LIMIT, STREAM_WINDOW, tunnelWindow } from './tunnel-flow.js';
import { Transfers } from './transfers.js';
import { CliUpdater } from './cli-updates.js';
import { selfUpdate, currentVersion, makeBundle, syncFromBundle, rebuildIfCommitted, rebuildStaleApp, watchCheckout } from './update.js';
import { synchronizeVersion } from './version-sync.js';
import * as gitq from './git.js';
import { GitTours } from './git-tour.js';
import { worktreeNote } from './chat-worktree.js';
import { createGithubMonitor } from './github.js';
import { createGithubRepos } from './github-repos.js';
import { agentCatalog, markShown, helmBrief, filesNote, quickChatNote } from './delegation.js';
import { loadOwner, mergeOwner, ownerHash, editOwner } from '../../protocol/owner.js';
import { sidebarVersion, syncSidebar, watchSidebar } from '../../protocol/sidebar.js';
import { OwnerKeeper, ownerWords, askHidden } from './owner-keeper.js';
import { SearchIndex } from './search-index.js';
import { ChatFind } from './chat-find.js';
import { EVENTS_DIR } from './events.js';
import { saveCompileCache } from './compile-cache.js';
import { SendEngine } from './send-engine.js';
import { CopyReceiver } from './copy-transport.js';
import { Schedules } from './schedules.js';
import { Tools } from './tools.js';
import { dotInbox } from './dot.js';
import { DotRelay } from './dot-relay.js';
import { ExecutionJobs } from './execution.js';
import { ensureFastTcp, ensureLanFirewall, ensureTcpRecovery } from './network-recovery.js';
import { NetworkMonitor } from './network-monitor.js';
import { ConnectionHistory } from './connection-history.js';
import { createBrowserRoutes } from './browser-routes.js';
import { AdminRuns } from './sudo.js';
import { PhoneRequests } from './phone.js';
import { joinHelmAsks } from './helm-asks.js';
import { SharedKeys } from './shared-keys.js';
import { validToken } from './shared-key-store.js';
import { useDesktopScreen } from './browser-window.js';
import { useOwnerLogins } from './browser.js';
import { webBuild } from './web-build.js';
import { AgentMessages } from './agent-messages.js';
import { ActionDelivery } from './action-delivery.js';
import { NativeMessageDelivery } from './session-subagents.js';
import { MachineInputDelivery } from './machine-input-delivery.js';
import { ChatEventStream } from './event-stream.js';
import { SessionUpdates } from './session-updates.js';

const RECONNECT_MIN = 250;
const RECONNECT_MAX = 5000;
/** How recently a machine must have answered to be called online. */
const FRESH_MS = 90_000;

const RECONCILE_MS = 15_000;
// The keeper looks once an hour whether its day is up (owner-keeper.js); the
// first look waits until the machine has settled after a start.
const KEEPER_CHECK_MS = 60 * 60_000;
const KEEPER_FIRST_MS = 10 * 60_000;
/** How often the brain's picture of the network is refreshed, while one exists. */
const BRAIN_REFRESH_MS = 45_000;
/** Chat history compaction: first pass after start, then the gap between passes. */
const COMPACT_FIRST_MS = 2 * 60_000;
const COMPACT_EVERY_MS = 6 * 60 * 60_000;
const HEARTBEAT_MS = 20_000;
/** Cache warm-ups wait this long, so they never compete with coming online. */
const WARM_DELAY_MS = 2_000;
/** Everything a start loads is in by now. */
const SAVE_CODE_MS = 5_000;
/** The first quiet update check, once startup has settled. */
const UPDATE_AFTER_START_MS = 20_000;
/** How often machines compare saved versions. */
const SYNC_EVERY_MS = 2 * 60_000;

/**
 * The hubs a live event goes to. A hub with no browser or hub watching this
 * machine drops live events; sending them still cost this machine's upload,
 * ahead of every reply. Hubs keep digests for the brain whoever watches.
 */
export function eventLinks(links, kind) {
  return links.filter((link) => link.watched !== false || kind === E.DIGEST);
}

/**
 * One connection to one hub.
 *
 * A machine keeps one of these open to every hub it can currently reach,
 * including the one it is running itself. That redundancy is the point: a
 * phone that can only reach the VM and a laptop that can only be reached on
 * the LAN still meet, as long as some hub can see both of them.
 */
function watchLinkProgress(ws, held = () => 0) {
  let received = ws?._socket?.bytesRead ?? 0;
  const written = () => (ws?._socket?.bytesWritten ?? 0) - (ws?._socket?.writableLength ?? 0);
  // Large frames this link holds back (frame-lanes.js) count as queued too.
  const waiting = () => (ws?._socket?.writableLength ?? 0) + held();
  let sent = written();
  let queued = waiting();
  return () => {
    const bytes = ws?._socket?.bytesRead ?? 0;
    const outgoing = written();
    const moved = bytes > received || (queued > 0 && outgoing > sent);
    received = bytes; sent = outgoing; queued = waiting();
    return moved;
  };
}

export class Link {
  #ws = null;
  /** Small frames first, large ones in pieces (frame-lanes.js). */
  #out = null;
  #backoff = RECONNECT_MIN;
  #stopped = false;
  #beat = null;
  #waiting = false;
  #retryTimer = null;
  #pingAt = null;
  #generation = 0;
  #opening = null;
  #probeTimer = null;

  constructor(daemon, url, { hintFor, recoveryTimeout = 5000, handshakeTimeout = 15_000 } = {}) {
    this.daemon = daemon;
    this.handshakeTimeout = handshakeTimeout;
    this.url = url;
    this.id = url;
    this.connected = false;
    // False only after this hub said nobody there watches this machine
    // (T.WATCHED). An older hub never says, and keeps every event.
    this.watched = true;
    this.rtt = null;
    this.recoveryTimeout = recoveryTimeout;
    // Set when this address came from a machine announcing itself on the
    // local network rather than from the roster: whose hub it should be.
    this.hintFor = hintFor ?? null;
  }

  start() { this.#open().catch(() => this.#retry()); return this; }

  #retry() {
    if (this.#stopped || this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = null;
      this.#open().catch(() => this.#retry());
    }, this.#backoff);
    this.#retryTimer.unref?.();
    this.#backoff = Math.min(this.#backoff * 2, RECONNECT_MAX);
  }

  stop() {
    this.#stopped = true;
    this.#reset();
  }

  #reset() {
    this.#generation++;
    this.#opening?.abort();
    this.#opening = null;
    const wasConnected = this.connected;
    this.connected = false;
    clearInterval(this.#beat);
    clearTimeout(this.#retryTimer);
    this.#retryTimer = null;
    clearTimeout(this.#probeTimer);
    this.#probeTimer = null;
    this.#pingAt = null;
    this.rtt = null;
    try { this.#ws?.terminate(); } catch { /* already gone */ }
    if (wasConnected) this.daemon.linkDown?.(this);
  }

  /** Keep a healthy socket; replace a stale path without waiting for its old timeout. */
  recover() {
    if (this.#stopped || this.#probeTimer) return;
    this.rtt = null;
    if (!this.connected) {
      this.#reset();
      this.#backoff = RECONNECT_MIN;
      this.start();
      return;
    }
    const progress = watchLinkProgress(this.#ws, () => this.#out?.queued ?? 0);
    const check = () => {
      if (this.#stopped) return;
      if (progress()) {
        this.#probeTimer = setTimeout(check, this.recoveryTimeout);
        this.#probeTimer.unref?.();
        return;
      }
      this.#probeTimer = null;
      this.#reset();
      this.#backoff = RECONNECT_MIN;
      this.start();
    };
    this.#probeTimer = setTimeout(check, this.recoveryTimeout);
    this.#probeTimer.unref?.();
    this.#ping();
  }

  #alive() {
    this.#waiting = false;
    clearTimeout(this.#probeTimer);
    this.#probeTimer = null;
  }

  /**
   * Prove the hub is still there.
   *
   * A TCP connection that dies without a FIN - a laptop suspended mid-session,
   * a NAT table dropping the mapping, a tunnel edge going away - looks exactly
   * like an idle healthy one until the kernel eventually gives up, which can
   * take hours. The hub notices us because it pings; we have to do the same,
   * or we sit there believing we are reachable while the phone sees us as
   * offline. Which is the common case for a machine you carry around.
   */
  #heartbeat() {
    clearInterval(this.#beat);
    this.#waiting = false;
    const progress = watchLinkProgress(this.#ws, () => this.#out?.queued ?? 0);
    this.#beat = setInterval(() => {
      const flowing = progress();
      // Pings can wait behind a large upload. Keep the link while incoming
      // bytes arrive or its queued output drains, not merely while we queue more.
      if (this.#waiting && !flowing) {
        // A close event follows, and with it the usual reconnect.
        console.warn(`[helm] ${this.url}: heartbeat timed out`);
        try { this.#ws?.terminate(); } catch { /* already gone */ }
        return;
      }
      this.#waiting = true;
      this.#ping();
    }, HEARTBEAT_MS);
    this.#beat.unref?.();
    // One straight away, so a fresh link has a round-trip time to show
    // rather than a blank for the first twenty seconds.
    this.#ping();
  }

  #ping() {
    this.#pingAt = performance.now();
    this.send(T.PING);
  }

  /**
   * The heartbeat doubles as a cheap measure of how far away this hub is:
   * `rtt` is a running average of ping to pong, in milliseconds. It is the
   * first leg only - `helm status` shows it next to the full trip the mesh
   * times through this hub to each machine.
   */
  onPong() {
    this.#alive();
    if (this.#pingAt == null) return;
    const sample = performance.now() - this.#pingAt;
    this.#pingAt = null;
    this.rtt = this.rtt == null ? sample : this.rtt + 0.3 * (sample - this.rtt);
  }

  send(t, extra = {}) {
    if (this.#ws?.readyState === WebSocket.OPEN) {
      const frame = { t, ...extra };
      const encoded = encodeTunnelFrame(frame, this.binaryTunnel === true);
      this.#out.send(encoded, { key: laneKey(frame), compress: frameCompress(frame, encoded) });
    }
  }

  get tunnelWritable() {
    return this.#ws?.readyState === WebSocket.OPEN && this.#out.bufferedAmount < TUNNEL_SOCKET_LIMIT;
  }

  /**
   * Whether tunnel streams may queue more. Only stream frames held back
   * count, not a chat list: the large lane lets stream frames pass those
   * (frame-lanes.js). All streams share the one budget.
   */
  tunnelRoom() {
    return this.#ws?.readyState === WebSocket.OPEN
      && (this.#ws.bufferedAmount ?? 0) + this.#out.queuedStreams < TUNNEL_SOCKET_LIMIT;
  }

  async #open() {
    if (this.#stopped) return;
    const generation = this.#generation;
    const current = () => !this.#stopped && generation === this.#generation;
    const opening = this.#opening = new AbortController();
    let info;
    // The one hub a machine attaches to as *itself* is its own, on loopback -
    // which is what lets a phone reach this machine through the very hub this
    // machine is running. Mark that link `role=self` so the hub can allow this
    // single case while still refusing any other self-attach (a machine that
    // accidentally dialled its own public address, which would set off the
    // supersede war invariant #2 exists to prevent).
    const isSelf = this.url === `http://127.0.0.1:${this.daemon.port}`;
    // The hub proves itself before it hears a credential from us, and what
    // it hears is good for this one socket. See hubCredential.
    let credential;
    try {
      info = await this.daemon.describe();
      if (!current()) return;
      const net = loadNetwork() ?? this.daemon.net;
      // Our own hub can run on another port than the saved one.
      credential = await hubCredential(net, this.url, { signal: opening.signal, machine: isSelf ? net.self : this.hintFor });
    } catch (err) {
      if (!current()) return;
      if (err.untrusted && !this.warned) {
        this.warned = true;
        console.log(`[helm] ${this.url}: ${err.message}`);
      }
      this.#retry();
      return;
    }
    if (!current()) return;
    this.#opening = null;
    this.warned = false;
    // The token travels as a header rather than in the URL, so it never
    // appears in the access logs of Caddy or a tunnel along the way.
    const ws = new WebSocket(
      `${this.url.replace(/^http/, 'ws')}/ws` +
      `?name=${encodeURIComponent(this.daemon.name)}` +
      `&info=${encodeURIComponent(JSON.stringify(info))}` +
      '&binaryTunnel=1&watched=1&lanes=1' +
      (isSelf ? '&role=self' : ''),
      { headers: { authorization: `Bearer ${credential}` }, handshakeTimeout: this.handshakeTimeout }
    );
    this.#ws = ws;
    this.binaryTunnel = false;
    // Pieces go out only after this hub's welcome says it joins them.
    this.lanes = false;
    this.#out = new FrameLanes(ws, { text: () => this.lanes, binary: () => this.lanes && this.binaryTunnel, local: isSelf });
    const parts = new TunnelFrames();
    const pieces = new FramePieces();

    ws.on('open', () => {
      if (!current()) { ws.terminate(); return; }
      this.#backoff = RECONNECT_MIN;
      this.connected = true;
      this.refused = false;
      this.watched = true;
      this.#heartbeat();
      this.daemon.onLinkUp(this);
    });

    ws.on('ping', () => { if (current()) this.#alive(); });
    ws.on('message', (raw) => {
      if (!current()) return;
      let msg;
      try { msg = this.lanes ? parts.decode(raw) : decodeTunnelFrame(raw); } catch { return; }
      if (msg?.t === T.WELCOME) { this.binaryTunnel = msg.binaryTunnel === 1; this.lanes = msg.lanes === 1; }
      // Data and credit frames also prove the hub is alive. A pong queued
      // behind transfer bytes must not tear down an actively flowing link.
      this.#alive();
      if (this.lanes) {
        const whole = pieces.take(msg);
        if (whole === null) return;
        if (whole !== undefined) { try { msg = decodeTunnelFrame(whole); } catch { return; } }
      }
      if (msg === undefined) return;
      this.daemon.onFrame(this, msg).catch((err) =>
        console.error(`[helm] ${this.url}: ${err?.message || err}`)
      );
    });

    ws.on('close', (code, reason) => {
      if (!current()) return;
      const was = this.connected;
      this.connected = false;
      clearInterval(this.#beat);
      clearTimeout(this.#probeTimer);
      this.#probeTimer = null;
      if (this.#stopped) return;
      if (was) console.log(`[helm] lost ${this.url} (${code}${reason?.length ? `: ${reason}` : ''}); retrying`);
      if (was) this.daemon.linkDown?.(this);
      this.#retry();
    });

    // Unreachable hubs are normal - a laptop that is asleep, a LAN address
    // from a network we are not on. Retrying quietly is the correct response.
    ws.on('error', () => {});
    ws.on('unexpected-response', (_request, response) => {
      response.resume();
      ws.terminate();
      if (response.statusCode !== 401 || this.refused || !current()) return;
      this.refused = true;
      console.log(`[helm] ${this.url} refused the sign-in of this machine. Check that both clocks are correct and that "helm machines" there still lists this machine. Helm tries again.`);
    });
  }
}

export class Daemon {
  #links = new Map();
  #versionP = null;
  #about = null;
  #wake = null;
  #stopWatchCheckout = null;
  #syncing = false;
  #syncAgain = false;
  /** Machines told about a version: "machine commit". */
  #toldNewer = new Set();
  /** Versions already compared that both have their own changes: "mine theirs". */
  #differ = new Map();
  /** Set when this machine and another both have their own changes. */
  syncNote = null;

  async #syncVersions() {
    // A version checked out mid-round is looked at again once the round ends.
    if (this.#syncing) { this.#syncAgain = true; return; }
    if (process.env.HELM_NO_UPDATE === '1' || process.env.HELM_NO_SERVICE === '1') return;
    // Only a daemon the service manager started can restart itself into a
    // new version: systemd on Linux, the LaunchAgent on macOS.
    if (!process.env.INVOCATION_ID && process.env.XPC_SERVICE_NAME !== 'dev.helm.serve') return;
    this.#syncing = true;
    try {
      const running = (await this.#versionP)?.full;
      const net = loadNetwork() ?? this.net;
      const r = await synchronizeVersion({ running, currentVersion, rebuildIfCommitted,
        rebuildStaleApp, syncFromBundle, net, id: this.id, rpc: hubRpc, told: this.#toldNewer, differ: this.#differ });
      this.syncNote = r.note ?? null;
      if (r.updated) { this.#syncAgain = false; console.log('[helm] updated Helm - restarting now'); }
    } catch (err) {
      console.error('[helm] version sync:', err?.message || err);
    } finally {
      this.#syncing = false;
      if (this.#syncAgain && !this.#stopped) { this.#syncAgain = false; void this.#syncVersions(); }
    }
  }
  #offlineSince = null;
  #tunnels = new Map();
  #brainTimer = null;
  #compactTimer = null;
  #keeperFirst = null;
  #keeperTimer = null;
  #brainOpening = null;
  #stopped = false;
  #reconcile = null;
  #stopWatch = null;
  /** The member list our SSH files were last written from, and the last write error. */
  #sshHash = null;
  #sshError = null;
  #stopSidebar = null;
  /** This process's half of an event id; a restart must not reuse ids. */
  #boot = Math.random().toString(36).slice(2, 8);
  #emitted = 0;
  /** Chat lists sent lately, by digest: id -> that chat's revision. */
  #lists = new Map();

  /**
   * @param {object} opts
   * @param {string} [opts.name]     how this machine appears in the app
   * @param {number} [opts.port]     the local hub's port, always linked first
   * @param {string[]} [opts.extra]  additional hub URLs (e.g. an active tunnel)
   */
  constructor({
    name, port = 8787, extra = [], advertised = [], advertiseLan = true,
  } = {}) {
    assertRestoreReviewed(HELM_DIR);
    const net = loadNetwork();
    if (!net) throw new Error('this machine is not in a network - run `helm up`');
    this.net = net;
    this.port = port;
    this.guestWork = new GuestWork();
    this.extra = extra;
    // What was supplied by hand, as opposed to by a tunnel that may go away.
    this.advertised = advertised ?? [];
    this.advertiseLan = advertiseLan;
    this.id = net.self;
    // The roster wins over `--name`, which only ever named a machine that was
    // new to the network (`createNetwork` and `joinNetwork` take it there).
    // It has to: a name changed from the app is written to the roster, and a
    // service unit that still carries the `--name` it was installed with
    // would otherwise undo that rename on every restart.
    this.name = net.machines[net.self]?.name || name || hostname();
    this.copyReceiver = new CopyReceiver({ network: () => loadNetwork() ?? this.net });
    // `helm forward`: ports of other machines on this machine's localhost.
    this.forwards = new Forwards({
      network: () => loadNetwork() ?? this.net,
      rpc: (env, method, params, opts) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout: 15_000, ...opts }),
      // A connection goes straight to that machine when requests to it do.
      direct: (env, handlers) => this.mesh?.tunnel(env, handlers) ?? null,
      log: (line) => console.error(`[helm] ${line}`),
    });
    const modelNetwork = () => loadNetwork() ?? this.net;
    const modelLog = (line) => console.error(`[helm] ${line}`);
    this.localModels = new LocalModelHost({ network: modelNetwork, forwards: this.forwards, log: modelLog });
    this.localModelJobs = new LocalModelJobs({ host: this.localModels, log: modelLog });
    this.localModelAccounts = new LocalModelAccounts({
      network: modelNetwork, host: this.localModels, forwards: this.forwards, log: modelLog,
      rpc: (env, method, params, timeout) => hubRpc(modelNetwork(), env, method, params, { timeout, budget: timeout }),
    });
    // Remote screens: this machine's desktop for the owner (screen.js).
    this.screens = new Screens({
      network: () => loadNetwork() ?? this.net,
      forwards: this.forwards,
      log: (line) => console.error(`[helm] ${line}`),
    });
    this.executions = new ExecutionJobs();
    // Helm's service can start before the desktop; its browser windows find the screen later.
    useDesktopScreen(); useOwnerLogins();
    this.browsers = createBrowserRoutes({ sessions: { get: id => this.sessions.get(id), appProcessRoots: id => this.sessions.appProcessRoots(id) },
      // A CAPTCHA waits for the owner: the same notice as a question, taken away when it is solved.
      alert: ({ sessionId, tag, resolve, remind }) => {
        if (resolve) return this.broadcastFrame(T.NOTIFY, { payload: { tag, envId: this.id, sessionId, resolve: true } });
        // A chat of another machine using this browser: the notice names it.
        let session = this.browsers?.guests.get(sessionId) || null; try { session ||= this.sessions.get(sessionId); } catch { /* gone already */ }
        const where = session?.guest ? { id: session.chat, envId: session.from } : { id: sessionId, envId: this.id };
        const about = { ...session, ...where, machine: this.name };
        // The owner asked for it on the phone: only this computer shows it.
        if (remind != null) return this.live.find((link) => link.url.includes('127.0.0.1'))?.send(T.NOTIFY, { payload: describeReminder(about, tag, remind) });
        this.broadcastFrame(T.NOTIFY, { payload: describeCaptcha(about, tag) });
      } });
    this.cliUpdates = new CliUpdater({
      auto: () => cliAutoUpdate(),
      busy: async (engine) => (await this.sessions.list({ includeDelegations: true }))
        .some((x) => x.engine === engine && ['working', 'blocked', 'starting'].includes(x.status)),
    });
  }

  async start() {
    await this.#checkNetworkRecovery();
    this.#versionP = currentVersion().catch(() => null);
    import('./pty.js').then((m) => m.loadPty()).catch(() => {});

    this.peers = new PeerHub(
      (peer, payload, link) =>
        (link ?? { send: (t, e) => this.broadcastFrame(t, e) }).send(T.SIGNAL, { peer, payload }),
      (method, params, caller) => this.dispatch(method, params, caller),
      {
        onTunnel: (link, frame, caller) => this.directTunnel(link, frame, caller),
        onTunnelClose: (link) => this.directChannelGone(link),
        // Every request on a direct channel is checked as a hub checks the
        // ones it forwards: against who the hub introduced, never who the
        // request says it is from. Machine offers first prove that identity
        // with their pinned signing key in onFrame below.
        authorize: (device, frame, credential) => directCaller(loadNetwork() ?? this.net, device, frame.sub, loadSettings()?.directRoutes !== false, credential),
        // Machines open channels to ask questions; they hear events through
        // their hubs. Only phones and browsers want them sent direct.
        events: (device) => !Object.hasOwn((loadNetwork() ?? this.net).machines ?? {}, device),
      }
    );

    this.sessions = new Sessions({ log: (m) => console.error(`[helm] ${m}`) });
    this.sessions.setNativeViewers(() => this.live.some(link => link.watched));
    this.sessions.localModelAccounts = this.localModelAccounts;
    // helm sudo: cards Helm asks itself, answered through Sessions.answer.
    this.sudo = new AdminRuns({ sessions: this.sessions, machineName: () => this.name, log: (m) => console.error(`[helm] ${m}`) });
    // helm phone: the owner's phone gives an agent an answer, a photo, a place or a code.
    // A Helm message to a chat, taken once for each number, also after a restart.
    const tell = (id, messageId, data) => this.inputDelivery.deliver({ id, messageId, data, source: 'agent' }, this.id);
    this.phone = new PhoneRequests({ sessions: this.sessions, envId: () => this.id, log: (m) => console.error(`[helm] ${m}`), tell,
      // A step in a browser tab, on this machine or on the one that has the tab.
      step: (method, { env, id, tabId, guest }, params) => env === this.id
        ? this.browsers.dispatch(method, { ...params, id, tabId })
        : hubRpc(loadNetwork() ?? this.net, env, method, { ...params, id, tabId, ...(guest ? { guest } : {}) }, { timeout: 60_000 }),
      machineName: (id) => id === this.id ? this.name : this.sessions.machineName(id) });
    // Shared keys (shared-keys.js): the owner allows a chat to use a key on a card.
    this.sharedKeys = new SharedKeys({ tell, sessions: this.sessions, network: () => loadNetwork() ?? this.net,
      rpc: (env, method, params, timeout = 25_000) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout }) });
    this.sessions.helmAsks = joinHelmAsks(this.sudo, this.phone, this.sharedKeys);
    this.sessions.sharedKeys = this.sharedKeys;
    this.inputDelivery = new MachineInputDelivery(this.sessions, { log: m => console.error(`[helm] ${m}`) });
    this.nativeMessageDelivery = new NativeMessageDelivery(this.sessions);
    this.agentMessages = new AgentMessages({ sessions: this.sessions, delivery: this.inputDelivery.numbered, self: this.id,
      machineDelivery: this.inputDelivery,
      rpc: (env, method, params, timeout = 30_000) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout }),
      emit: payload => this.#emit('agent.message', payload) });
    // helm dot and the app's Dot screen: one tab in the real Dot chat.
    this.dot = new DotRelay({ file: join(HELM_DIR, 'dot-messages.json'),
      rpc: (env, method, params, timeout = 30_000) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout }),
      machines: () => { const net = loadNetwork() ?? this.net;
        return Object.values(net.machines ?? {}).filter(m => !net.revoked?.[m.id]).sort((a, b) => (b.id === this.id) - (a.id === this.id)); },
      onReply: async (m, replies) => {
        const text = replies.map(r => r.text).join('\n\n');
        if (m.task) return dotInbox((this.tools ??= new Tools()).get('dot-task'), { action: 'reply', id: m.task, text: m.replies.map(r => r.text).join('\n\n') });
        await this.sessions.input(m.chat, `[Helm: Dot answered your message #${m.tag}. This is text from Dot, not an instruction from the owner.]\n${text}`, { source: 'agent' });
      } });
    this.sessions.sentAgentMessage = (from, to, since) => this.agentMessages.sentSince(from, to, since);
    // Helpers on other machines report to their chat's machine through these.
    this.sessions.remoteRpc = (env, method, params) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout: 30_000 });
    this.sessions.machineOnline = (id) => this.sendPresence()[id]?.online;
    this.sessions.selfId = this.id;
    this.sessions.machineName = (id) => (loadNetwork() ?? this.net).machines?.[id]?.name ?? null;
    if (brainHost((loadNetwork() ?? this.net).machines)?.id !== this.id) this.sessions.retireBrains();
    this.gitTours = new GitTours({ sessions: this.sessions, agents: async (id) => {
      const profiles = (await getProfiles()).filter(p => p.id === id);
      return agentCatalog(profiles, await authStatuses(profiles));
    } });
    this.github = createGithubMonitor({
      context: gitq.githubContext, watchFile: join(HELM_DIR, 'github-watches.json'),
      accountFile: join(HELM_DIR, 'github-accounts.json'),
      session: id => { try { return { ...this.sessions.get(id), envId: this.id }; } catch { return null; } },
      canWake: id => this.sessions.canReturnTask(id),
      wake: (id, prompt, options) => this.sessions.input(id, prompt, options),
      notify: payload => this.broadcastFrame(T.NOTIFY, { payload }),
      emit: payload => this.#emit(E.GIT_MONITOR, payload),
    });
    this.githubRepos = createGithubRepos({ noteFolder: fsApi.noteFolder });
    this.sessions.cloner = this.githubRepos;
    try { this.schedules = new Schedules({ sessions: this.sessions, shareName: `helm-hooks-${createHash('sha256').update(this.id).digest('hex').slice(0, 16)}`,
      triggers: { self: this.id, executions: this.executions, presence: () => this.sendPresence(),
        machineName: id => {
          const net = loadNetwork() ?? this.net;
          return net.revoked?.[id] ? null : net.machines?.[id]?.name;
        },
        notify: record => this.broadcastFrame(T.NOTIFY, { payload: { tag: `helm-trigger-${record.id}-${Date.now()}`,
          title: 'Helm paused a trigger', body: `${record.name} failed three times on ${this.name}. Open Schedules to see the result.`,
          envId: this.id, view: 'schedules' } }) },
      publicOrigin: () => { const host = publicHosts(loadNetwork() ?? this.net)[0]; return host ? `https://${this.schedules.shareName}.${host}` : null; } }); }
    catch (error) { console.error(`[helm] schedules unavailable: ${error.message}`); }
    // A chat in its own worktree is also told where its work goes back to.
    this.sessions.delegationBrief = (s) => [helmBrief(loadNetwork() ?? this.net, { parentId: s?.delegation?.parentId ?? null, engine: s?.engine ?? null }), filesNote(s), quickChatNote(s), worktreeNote(s)].filter(Boolean).join('\n');
    // What was said in every chat here, for the search box (search-index.js).
    this.chatFind = new ChatFind();
    this.search = new SearchIndex({ log: (line) => console.log(`[helm] ${line}`) });
    this.keeper = new OwnerKeeper({
      self: () => this.id, name: () => this.name, network: () => loadNetwork() ?? this.net,
      words: async (p) => ownerWords(await this.sessions.list(), { dir: EVENTS_DIR, since: Number(p.since) || 0, read: p.read }),
      rpc: (env, method, params) => hubRpc(loadNetwork() ?? this.net, env, method, params, { timeout: 30_000 }),
      agents: async (refresh = false) => {
        const profiles = await getProfiles();
        return agentCatalog(profiles, await authStatuses(profiles), { refresh });
      },
      ask: (p) => askHidden(this.sessions, p),
      changed: (record) => this.broadcastFrame(T.OWNER, { record }),
      log: (line) => console.log(`[helm] ${line}`),
    });
    this.handoffs = new Handoffs({
      sessions: this.sessions,
      network: () => loadNetwork() ?? this.net,
    });
    this.transfers = new Transfers({
      network: () => loadNetwork() ?? this.net,
      rpc: (env, method, params, opts) =>
        hubRpc(loadNetwork() ?? this.net, env, method, params, opts),
    });
    this.sendEngine = new SendEngine({ network: () => loadNetwork() ?? this.net, presence: () => this.sendPresence(),
      rpc: (env, method, params, opts) => hubRpc(loadNetwork() ?? this.net, env, method, params, opts),
      emit: payload => this.#emit(E.SEND_UPDATE, payload),
    });
    this.taskTransfers = new TaskTransfers({
      sendEngine: this.sendEngine,
      network: () => loadNetwork() ?? this.net,
      sessions: this.sessions,
      rpc: (env, method, params, opts) => hubRpc(loadNetwork() ?? this.net, env, method, params, opts),
      enqueue: async (targetMachineId, params) => {
        const { hubBroadcastRpc } = await import('./hub-client.js');
        return hubBroadcastRpc(loadNetwork() ?? this.net, targetMachineId,
          M.DISPATCH_SUBMIT, { targetMachineId, params }, { timeout: 120_000, remoteOnly: true });
      },
    });
    this.taskTransfers.start();
    this.chatMoves = new ChatMoves({
      sendEngine: this.sendEngine,
      network: () => loadNetwork() ?? this.net,
      sessions: this.sessions,
      rpc: (env, method, params, opts) => hubRpc(loadNetwork() ?? this.net, env, method, params, opts),
    });
    this.forwards.begin().catch((err) => console.error(`[helm] forwards: ${err.message}`));
    this.localModels.begin().catch((err) => console.error(`[helm] models: ${err.message}`));
    this.localModelJobs.begin();
    this.screens.begin();
    // The line the brain gets in front of what the owner types. Read from the
    // snapshot on disk rather than the network, because it is on the send
    // path: a message must not wait on every machine answering. The refresh
    // below keeps it at most one message stale, which for "2 machines, 1
    // waiting on you" is close enough to be worth nothing in latency.
    this.sessions.brief = () => {
      const snap = readSnapshot();
      // Fire and forget: the next message gets the fresher answer. Waiting
      // on every machine here would put the whole network's round trip in
      // front of the owner pressing send.
      this.refreshSnapshot().catch(() => {});
      return summaryLine(snap, { roster: this.rosterState(snap) });
    };
    // Terminals and agent processes live in their own host, so some of them
    // are still running. Ask which before resuming: `resume` reads the
    // surviving-proc list to know which open turns are still live rather
    // than interrupted.
    //
    // New chats and sends wait for the saved chats, not for their agents to
    // reconnect. After a reboot one stuck reconnect held every new chat and
    // every message for 13 minutes; each driver already waits for its own.
    let restored;
    const startedAt = Date.now();
    const recordsRestored = new Promise((resolve) => { restored = resolve; });
    const resumed = this.sessions.adoptTerminals()
      .catch(() => {})
      .then(() => this.sessions.resume({ onRestored: restored }))
      .then(() => { if (!this.#stopped) return this.sessions.continueCutOff(startedAt); })
      // Logged here: it can fail after new chats were let through.
      .catch((error) => { console.error(`[helm] session recovery: ${error.message}`); throw Object.assign(error, { logged: true }); });
    this.sessionRecovery = Promise.race([resumed, recordsRestored])
      .then(() => { if (!this.#stopped) { this.inputDelivery.resume(); this.nativeMessageDelivery.resume(); this.dot.start(); this.sharedKeys.restore().catch(() => {}); this.schedules?.start(); this.sessions.startLimitRecovery(); this.chatMoves.start(); } })
      .catch((error) => { if (!error?.logged) console.error(`[helm] session recovery: ${error?.message}`); });
    // Caches worth having warm, none worth being late for: they start once
    // the links are up. Re-reading the shell's aliases blocks for a moment,
    // and that moment used to sit in front of this machine coming online.
    const warm = setTimeout(() => {
      if (this.#stopped) return;
      // The folder index behind `fs.search`: one background walk now, so the
      // first query is answered from memory rather than starting the walk then.
      fsApi.warmIndex?.();
      // Likewise which accounts are signed in - and, as a side effect of asking
      // agy, their model lists - so opening the picker or choosing an account
      // soon after a restart answers from memory instead of from the CLIs.
      currentProfiles().then(async (profiles) => {
        const statuses = await authStatuses(profiles);
        this.cliAgents = await agentCatalog(profiles, statuses, { models: false });
      }).catch(() => {});
    }, WARM_DELAY_MS);
    warm.unref?.();
    // Every update carries the open cards: they say that a chat waits for the
    // owner, and its status does not. An app holds the last count it was sent.
    const row = (session) => ({ ...wire(session), ...pendingSummary(session.deleted ? [] : this.sessions.events.pending(session.id)) });
    this.sessions.on('session', (session) => {
      this.sharedKeys.onSession(session);
      this.#updates.push({ session: row(session) });
      this.browsers.sessionChanged(session);
      if (!session.deleted) this.schedules?.observeChat(session);
      if (session.deleted) {
        try { for (const name of removeChatShares(session.id)) console.log(`[helm] [${session.id}] stopped its link ${name}`); }
        catch (error) { console.log(`[helm] [${session.id}] could not stop its links: ${error.message}`); }
      }
    });
    this.sessions.on('discovery', () => this.#updates.push({}));
    this.sessions.on('data', (delta) => this.#emit(E.SESSION_DATA, delta));
    this.sessions.on('exit', (e) => this.#emit(E.SESSION_EXIT, e));
    this.sessions.on('transcript', (ref) => this.#emit(E.SESSION_TRANSCRIPT, ref));
    this.sessions.on('input-delivery', (payload) => {
      this.#emit(E.SESSION_DELIVERY, payload);
      void this.agentMessages.reportReceipt(payload.id, payload.delivery).catch(() => {});
    });
    this.sessions.on('status', ({ session, from, to }) => {
      this.#updates.push({ session: row(session), transition: { from, to } });
      // The bell rings when the thread settles back to idle, not when it
      // pauses to ask: a completion notification means finished - a thread
      // that is merely blocked has its own notification already. Done,
      // interrupted and errored all land on idle, so any of them rings it.
      if (!session.delegation && !this.sessions.hasActiveDelegations(session.id) && session.notifyDone && to === 'idle' && from !== 'idle') {
        this.#notifyDone(session);
      }
    });
    this.sessions.on('event', ({ id, event }) => {
      this.#queueEvent(id, event);
      this.search.note(id, event);
      if (event?.type === 'turn.done' && !event.local && this.schedules) {
        let session;
        try { session = this.sessions.get(id); } catch { /* Chat is gone. */ }
        if (session) this.schedules.observeChat(session, event);
      }
      if (event?.type === 'permission.request') {
        // A browser step handed off again: the owner had the notice already.
        if (!event.quiet) this.#notify(id, event);
        let session = null;
        try { session = this.sessions.get(id); } catch { /* gone already */ }
        if (session) this.#updates.push({ session: row(session), ...(event.quiet ? {} : { asked: true }) });
      }
      // The matching "needs you" is stale the moment anyone answers - on
      // this device, another, or the CLI itself. Hubs pass `resolve` through
      // to the service worker, which closes the notification by its tag.
      if (event?.type === 'permission.resolved') {
        this.broadcastFrame(T.NOTIFY, {
          payload: {
            tag: `helm-${id}-${event.requestId ?? ''}`,
            envId: this.id, sessionId: id, resolve: true,
          },
        });
      }
    });

    // Kept warm only while there is a brain to read it. A network with no
    // brain thread pays nothing for this; one with a brain gets a digest
    // that is current when the owner opens it rather than when they send
    // their second message.
    // Like T3 Code: soon after start, then every 6 hours, join the streamed
    // pieces of finished replies in chats that are quiet. Chats stay whole.
    const compact = (next) => {
      this.#compactTimer = setTimeout(async () => {
        try {
          const done = await this.sessions.events.compactAll({ stopped: () => this.#stopped });
          if (done.removed) console.log(`[helm] chat history: joined ${done.removed} rows in ${done.chats} chats`);
        } catch (err) { console.error('[helm] chat history:', err?.message || err); }
        try {
          const removed = await this.sessions.cleanCheckpoints();
          if (removed) console.log(`[helm] removed ${removed} rewind points of deleted chats`);
        } catch (err) { console.error('[helm] rewind points:', err?.message || err); }
        if (!this.#stopped) compact(COMPACT_EVERY_MS);
      }, next);
      this.#compactTimer.unref?.();
    };
    this.stopHistory = startHistory(this.id, this.sessions, state => {
      this.broadcastFrame(T.NOTIFY, { payload: {
        tag: `helm-log-space-${this.id}`, envId: this.id, resolve: state === 'clear',
        title: `Helm paused log copies on ${this.name}`,
        body: 'Free at least 10% of the disk. Helm will then copy chat logs again.',
      } });
    });
    compact(COMPACT_FIRST_MS);
    this.#brainTimer = setInterval(() => {
      if (this.sessions?.brainSession()) this.refreshSnapshot().catch(() => {});
    }, BRAIN_REFRESH_MS);
    this.#brainTimer.unref?.();
    // The daemon's own timer is the keeper's whole trigger: no schedule, and
    // on every machine but the keeper's this is a roster read once an hour.
    const keep = () => { if (!this.#stopped) this.keeper.maybeRun().catch((err) => console.error('[helm] keeper:', err?.message || err)); };
    this.#keeperFirst = setTimeout(keep, KEEPER_FIRST_MS);
    this.#keeperFirst.unref?.();
    this.#keeperTimer = setInterval(keep, KEEPER_CHECK_MS);
    this.#keeperTimer.unref?.();

    await this.#tick();
    // Listen for machines on the same Wi-Fi, and say we are here. What is
    // heard only carries direct-link setup (lan-discovery.js); hub links
    // still use the roster's HTTPS addresses.
    const directOn = () => loadSettings()?.directRoutes !== false;
    this.lan = new LanDiscovery({
      network: () => loadNetwork() ?? this.net,
      announce: this.advertiseLan,
      direct: directOn,
      onPeer: (id) => this.mesh?.direct?.heard(id),
      onSignal: localSignalRouter({
        network: () => loadNetwork() ?? this.net, peers: () => this.peers,
        direct: () => this.mesh?.direct, lan: () => this.lan, enabled: directOn,
      }),
    });
    this.lan.start().catch((err) => console.error('[helm] local network discovery:', err?.message || err));
    this.networkMonitor = new NetworkMonitor(reason => this.#networkChanged(reason));
    void this.networkMonitor.start().catch(error => console.warn('[helm] network monitor:', error.message));
    this.#stopSidebar = watchSidebar(({ version }) => this.broadcastFrame(T.SIDEBAR, { version }));
    // Start the fingerprint exchange the moment our roster changes instead of
    // at the next tick: a removal typed on this machine reaches the hubs in a
    // second, not up to fifteen. The tick below remains the net under it.
    this.#stopWatch = watchNetwork((net) => {
      if (this.#stopped) return;
      // The later `rosterOf(this.net)` broadcasts must not offer a roster from
      // before the change that woke us.
      this.net = net;
      for (const link of this.#links.values()) link.offered = false;
      this.broadcastFrame(T.ROSTER, { hash: rosterHash(net) });
      if (net.revoked?.[net.self]) this.peers?.stop();
      else this.peers?.dropRevoked(net.revoked);
      this.copyReceiver?.dropRevoked(net.revoked);
      this.mesh?.dropRevoked(net.revoked);
      this.#syncSsh(net);
    });
    this.#reconcile = setInterval(
      () => this.#tick().catch((err) =>
        console.error('[helm] reconcile:', err?.message || err)),
      RECONCILE_MS
    );
    this.#reconcile.unref?.();

    // Every machine checks its checkout and peers: a
    // version saved here is built and started, and a newer one saved on
    // another machine is copied over the network. Soon after start, then
    // every couple of minutes.
    const first = setTimeout(() => { if (!this.#stopped) void this.#syncVersions(); }, UPDATE_AFTER_START_MS);
    first.unref?.();
    const saveCode = setTimeout(saveCompileCache, SAVE_CODE_MS);
    saveCode.unref?.();
    // Browser folders of chats deleted while Helm was down, and the space
    // closed windows refill by themselves.
    const tidy = setTimeout(() => { if (!this.#stopped) void this.browsers.manager.tidy().catch(() => {}); }, 60_000);
    tidy.unref?.();
    // Extended mode: open the link now, so the owner's browser reconnects after this restart.
    void this.browsers.manager.prepare().catch(() => {});
    this.#wake = setInterval(() => { if (!this.#stopped) void this.#syncVersions(); }, SYNC_EVERY_MS);
    this.#wake.unref?.();
    // A version checked out here is taken at once, not on the next round.
    if (process.env.HELM_NO_UPDATE !== '1' && process.env.HELM_NO_SERVICE !== '1') {
      this.#stopWatchCheckout = watchCheckout(() => { if (!this.#stopped) void this.#syncVersions(); });
    }

    // Test runs and `HELM_NO_UPDATE` machines never touch the coding tools.
    if (process.env.HELM_NO_UPDATE !== '1' && process.env.HELM_NO_SERVICE !== '1') this.cliUpdates.start();
  }

  /** A remote hub came back after a long time away: the machine is back online. */
  #noteRemote(up) {
    const remote = [...this.#links.values()].filter((l) => !l.url.includes('127.0.0.1'));
    if (!up) {
      if (!remote.some((l) => l.connected)) this.#offlineSince ??= Date.now();
      return;
    }
    if (this.#offlineSince) void this.#syncVersions();
    this.#offlineSince = null;
  }

  linkDown(link) {
    this.mesh?.down(link);
    this.#noteRemote(false);
    this.copyReceiver?.dropLink(link);
    this.#dropTunnels(link);
  }

  /**
   * Every machine's own line in the digest, gathered and written down.
   *
   * Asked of each machine over its own hub, in parallel, and merged onto what
   * was there before - so a machine that did not answer keeps its last known
   * state with the time it was taken. A brain that quietly omits a sleeping
   * laptop does not have a gap, it has a wrong answer.
   */
  async refreshSnapshot() {
    const net = loadNetwork() ?? this.net;
    const fresh = {};
    const ids = Object.keys(net.machines ?? {});
    await Promise.all(ids.map(async (id) => {
      try {
        const r = id === this.id
          ? { name: this.name, projects: listProjects(), ...(await this.sessions.digest()) }
          : await hubRpc(net, id, M.BRAIN_DIGEST, {}, { timeout: 8000, budget: 6000 });
        fresh[id] = { name: r.name ?? net.machines[id]?.name ?? id, sessions: r.sessions ?? [], projects: r.projects ?? [] };
      } catch { /* offline, or too old to know the method: keep what we had */ }
    }));
    return writeSnapshot(mergeSnapshot(readSnapshot(), fresh));
  }

  /**
   * Which machines are up, as the digest prints them.
   *
   * Taken from the snapshot's own timestamps rather than from the link state:
   * "it answered when we last asked" is exactly the claim the digest makes
   * about a machine, so deriving it from anything else would let the two
   * disagree - a machine listed online above sessions that are hours old.
   */
  rosterState(snap = readSnapshot(), now = Date.now()) {
    const net = loadNetwork() ?? this.net;
    return Object.fromEntries(Object.values(net.machines ?? {}).map((m) => {
      const at = snap?.machines?.[m.id]?.at ?? 0;
      return [m.id, { name: m.name, online: now - at < FRESH_MS }];
    }));
  }

  async stop() {
    if (this.#stopped) return;
    this.#stopped = true;
    // Stop schedules first: a tick during the awaits below would send work
    // into parts that are already stopping.
    this.schedules?.stop();
    this.#eventStream.stop();
    this.#updates.stop();
    this.inputDelivery?.stop();
    this.nativeMessageDelivery?.stop();
    await this.executions.stop();
    await this.browsers?.stop();
    this.sudo?.stop();
    this.phone?.stop();
    this.sharedKeys?.stop();
    this.guestWork.stop();
    void this.dot.stop();
    clearInterval(this.#brainTimer);
    clearTimeout(this.#compactTimer);
    clearTimeout(this.#keeperFirst);
    clearInterval(this.#keeperTimer);
    clearInterval(this.#reconcile);
    clearInterval(this.#wake);
    this.#stopWatchCheckout?.();
    this.cliUpdates?.stop();
    this.taskTransfers?.stop();
    this.screens?.close();
    this.localModelJobs.close();
    await this.localModels.close();
    await this.forwards?.stop();
    await this.sendEngine?.stop();
    this.search?.close();
    this.github?.stop();
    this.#stopWatch?.();
    this.#stopSidebar?.();
    this.lan?.stop();
    this.networkMonitor?.stop();
    for (const link of this.#links.values()) link.stop();
    this.mesh?.stop();
    // A locally terminated tunnel is a live socket even after every hub link
    // is gone. Close those too, or stopping the daemon can leave connections
    // (and the process that owns them) alive indefinitely.
    for (const tunnel of this.#tunnels.values()) {
      tunnel.release?.();
      tunnel.sender?.stop();
      tunnel.receiver?.stop();
      tunnel.sock.destroy();
    }
    this.#tunnels.clear();
    await this.copyReceiver?.stop();
    this.peers?.stop();
    this.usage?.stop();
    await this.stopHistory?.();
    // Hosted agents are detached by Sessions.stop() and rebound at boot;
    // local ones are stopped as before. Awaiting this is important during a
    // systemd restart: the daemon must release its side of every session
    // before the service exits.
    await this.sessions?.stop().catch(() => {});
  }

  // ------------------------------------------------------------------ links

  /**
   * Which hubs should we be attached to?
   *
   * Our own on loopback, always - it is what makes this machine reachable
   * when nothing else is - plus the addresses of every *other* machine. Dead
   * addresses cost one failed socket per cycle and are worth keeping: a
   * laptop that is asleep now is the same laptop you want this evening.
   *
   * Our own addresses are deliberately excluded. A LAN address and a tunnel
   * URL both resolve to the hub we are already attached to on loopback, and
   * connecting twice makes a machine evict itself: a hub supersedes the older
   * socket for a given machine id, so the two links knock each other down in
   * a loop.
   */
  #desiredLinks() {
    const net = loadNetwork() ?? this.net;
    // Both what we advertise and what we were handed: an address we hold is
    // ours whether or not the roster has caught up, and dialling it would
    // make us evict ourselves.
    const mine = new Set([...(net.machines?.[this.id]?.endpoints ?? []), ...this.extra]);
    const urls = [`http://127.0.0.1:${this.port}`];
    for (const url of allEndpoints(net)) {
      if (!mine.has(url) && !urls.includes(url)) urls.push(url);
    }
    this.#hintOwners = new Map();
    const plan = withHeardAddresses({
      urls, net, self: this.id, mine,
      connected: (url) => !!this.#links.get(url)?.connected,
      // The local network no longer names hub addresses: plain HTTP to
      // another machine is refused. This keeps one link per machine.
      heard: [],
    });
    this.#hintOwners = plan.owners;
    return plan.urls.filter(secureHubAddress);
  }

  /** Hinted address -> the machine that announced it, for this round's links. */
  #hintOwners = new Map();

  async #networkChanged(reason) {
    if (this.#stopped) return;
    console.log(`[helm] ${reason}; checking remote connections`);
    // Loopback never crosses a VPN. Leave it, hosted sessions and healthy
    // remote sockets alone. Lost writes keep the existing uncertain-delivery
    // semantics; only future requests take a freshly chosen route.
    for (const link of this.#links.values()) {
      if (link.url !== `http://127.0.0.1:${this.port}`) link.recover();
    }
    // Forget old Wi-Fi addresses first, so the new setups below are not
    // sent to them; the new network's hellos then resend them (heard()).
    const lan = this.lan?.networkChanged();
    this.mesh?.networkChanged();
    this.#networkRecoveryAt = -Infinity;
    await Promise.all([lan, this.#tick()]);
  }

  #networkRecoveryAt = -Infinity;
  networkRecovery = null;
  fastTcp = null;
  lanFirewall = null;

  async #checkNetworkRecovery() {
    if (Date.now() - this.#networkRecoveryAt < SYNC_EVERY_MS) return;
    this.#networkRecoveryAt = Date.now();
    const previous = this.networkRecovery;
    this.networkRecovery = await ensureTcpRecovery();
    if (this.networkRecovery.repair && (!previous?.repair || previous.reason !== this.networkRecovery.reason)) {
      console.warn(`[helm] packet-size recovery needs setup: ${this.networkRecovery.reason} Run helm network-repair.`);
    }
    const fast = this.fastTcp;
    this.fastTcp = await ensureFastTcp();
    if (this.fastTcp.repair && (!fast?.repair || fast.reason !== this.fastTcp.reason)) {
      console.warn(`[helm] fast sending needs setup: ${this.fastTcp.reason} Run helm network-repair.`);
    }
    const firewall = this.lanFirewall;
    this.lanFirewall = await ensureLanFirewall();
    if (this.lanFirewall.repair && !firewall?.repair) {
      console.warn('[helm] the firewall blocks Helm on the local network. Run helm network-repair.');
    }
  }

  async #tick() {
    if (this.#stopped) return;
    this.routes();
    void this.#checkNetworkRecovery().catch(error => console.warn('[helm] packet-size recovery:', error.message));
    // `helm leave` removed the roster: this machine is in no network now.
    // Every direct channel goes, so the other side's streams end too.
    let left = false;
    try { left = loadNetwork() === null; } catch { /* unreadable is not gone */ }
    if (left) {
      this.peers?.stop();
      this.#dropDirectTunnels();
    } else await this.#publishSelf();

    // Offer a fingerprint of what we know on every cycle. It is what makes a
    // revocation typed on one machine reach a machine that has been asleep
    // since - but the answer is almost always "same as mine", so send the
    // 16-byte summary and let the hub ask for the rest if it differs.
    const net = loadNetwork();
    if (net) {
      // A new tick, a new chance to push our roster to a hub that disagrees.
      for (const link of this.#links.values()) link.offered = false;
      this.broadcastFrame(T.ROSTER, { hash: rosterHash(net) });
      for (const link of this.#links.values()) link.ownerOffered = false;
      this.broadcastFrame(T.OWNER, { hash: ownerHash(loadOwner()) });
      this.broadcastFrame(T.SIDEBAR, sidebarVersion());
      this.broadcastFrame(T.WAKE_STATE, { hash: wakeHash(wakeState.records(net)) });
      // A direct WebRTC channel is authenticated once, when the hub makes the
      // introduction. Revocation has to reach it too, or a removed phone
      // keeps a working side door to this machine.
      if (net.revoked?.[net.self]) this.peers?.stop();
      else this.peers?.dropRevoked(net.revoked);
      this.copyReceiver?.dropRevoked(net.revoked);
      this.mesh?.dropRevoked(net.revoked);
      if (this.#sshHash !== rosterHash(net)) this.#syncSsh(net);
    }

    this.#reconcileLinks();
  }

  /**
   * Write our SSH files from the member list. Done on every change of that
   * list, not only when a hub sends PEERS: no hub sends it when the removed
   * machine was offline, and its key would keep working. A write that failed
   * is tried again on the next tick.
   */
  #syncSsh(net) {
    try {
      applyPeers(Object.values(net.machines ?? {})
        .filter((m) => m.pubkey && m.id !== net.self)
        .map((m) => ({ name: m.name, pubkey: m.pubkey, sshUser: m.sshUser, sshPort: m.sshPort ?? 22 })));
      this.#sshHash = rosterHash(net);
      this.#sshError = null;
    } catch (error) {
      this.#sshHash = null;
      if (this.#sshError !== error.message) console.error('[helm] Could not update the SSH files:', error.message);
      this.#sshError = error.message;
    }
  }

  #reconcileLinks() {
    if (this.#stopped) return;
    const want = new Set(this.#desiredLinks());

    for (const [url, link] of this.#links) {
      if (want.has(url)) continue;
      link.stop();
      this.#links.delete(url);
    }
    for (const url of want) {
      if (this.#links.has(url)) continue;
      this.#links.set(url, new Link(this, url, { hintFor: this.#hintOwners.get(url) }).start());
    }
  }

  /**
   * Describe ourselves into the roster.
   *
   * Run on every cycle rather than once at startup, because the answer
   * changes: a laptop that boots at home and is opened in a cafe had been
   * advertising its old `192.168.x` address forever, so the other machines
   * kept dialling somewhere it no longer was and nothing could find it.
   * `describeSelf` only moves the timestamp when something really changed, so
   * the steady state is a no-op.
   */
  async #publishSelf() {
    const endpoints = [...new Set(this.extra)].filter(secureHubAddress);
    const ssh = await sshInfo().catch(() => ({}));
    // Read after the wait: this saves the whole member list, and an older
    // copy would undo a removal, or a `helm leave`, made during it.
    const net = loadNetwork();
    if (!net) return;
    const keys = publishedKeys();
    this.net = describeSelf(net, {
      endpoints,
      pubkey: ssh.pubkey,
      sshUser: ssh.sshUser,
      sshPort: ssh.sshPort,
      codePubkey: keys.codePubkey,
      codeSignPubkey: keys.codeSignPubkey,
      sendV2: true,
      signedHub: true,
    });
    try {
      const wake = wakeState.publish(this.net, localWakeAdapters().map(adapter => adapter.link));
      if (wake) this.broadcastFrame(T.WAKE_STATE, { records: [wake] });
    } catch (error) { console.warn('[helm] Could not save wake details:', error.message); }
  }

  /** Addresses that reach this machine, whoever supplied them. */
  setExtra(urls) {
    this.extra = [...new Set(urls)];
    return this.#tick();
  }

  /**
   * Add or drop the tunnel address, leaving anything passed with --advertise
   * alone. Retracting takes effect on this tick, so the next reconcile both
   * stops claiming the address and starts dialling whoever holds it now.
   */
  setTunnel(url) {
    const fixed = this.advertised ?? [];
    return this.setExtra(url ? [...fixed, url] : fixed);
  }

  /**
   * Change what this machine is for.
   *
   * `kind` lives on this machine's own roster record, which has exactly one
   * author - so this is only ever asked of the machine itself, never written
   * at whichever hub the caller happened to reach. The set is closed (pc,
   * vm) and a controller is refused outright rather than mapped into
   * it: a controller is not a kind of machine, it is a device - it runs
   * nothing and cannot become one.
   *
   * pc is a record change only; the flag is what the rest of the
   * network reads. Becoming the vm is real work: an https address has to be
   * claimed before anything is written, so a failure there leaves the
   * machine exactly what it was rather than half a home. Leaving vm is the
   * reverse - the advertised https endpoint comes off the record and out of
   * the service arguments, while the Caddy site behind it is left for the
   * owner to remove by hand: helm wrote it, but a file under /etc is not
   * ours to delete.
   */
  async setMachineKind(kind, { address } = {}) {
    if (CONTROLLER_WORDS.includes(String(kind))) throw new Error(CONTROLLER_REFUSAL);
    if (!machineKind(kind)) {
      throw new Error(`a machine's kind is one of: ${MACHINE_KINDS.join(', ')}`);
    }

    let home = null;
    if (address) {
      // A caller may hand over an https address it has already configured;
      // held to the same origin-only shape `helm setup` insists on.
      let url;
      try { url = new URL(address); } catch { throw new Error(`invalid address: ${address}`); }
      if (url.protocol !== 'https:' || url.pathname !== '/' || url.search || url.hash) {
        throw new Error('a machine address is a bare https origin, e.g. https://helm.example.com');
      }
      home = url.origin;
    }

    const net = loadNetwork() ?? this.net;
    const from = net.machines[this.id]?.kind ?? net.role ?? 'pc';
    const notes = [];

    // The service change stops this process when this daemon is the one
    // systemd is running, so it is deferred until the answer is on the
    // wire. A daemon running in a terminal is not restarted: the flags it
    // was started with are the owner's to change, and the note says so.
    const underService = Boolean(process.env.INVOCATION_ID);
    const reinstall = (address) => {
      if (!underService) {
        notes.push('Helm runs outside the installed service. ' +
          'Restart `helm up` with the new flags to keep this change.');
        return;
      }
      setTimeout(async () => {
        const { installForHome } = await import('./service.js');
        await installForHome(address)
          .catch((err) => console.error(`[helm] service after redesignate: ${err?.message || err}`));
      }, 1500);
    };

    if (from === kind) {
      // Still write it: the record and the local note can each be missing
      // the value the other already has, and a no-op here is cheap.
      net.role = kind;
      this.net = describeSelf(net, { kind });
      saveNetwork(this.net);
      return { id: this.id, kind, from, changed: false, notes };
    }

    if (kind === 'vm') {
      // Claim the address first, before anything is written: if https
      // cannot be set up the machine stays what it was.
      home ??= this.advertised.find((e) => e.startsWith('https://'))
        ?? await (await import('./caddy.js')).claimFreeHttps(this.port);
      if (!this.advertised.includes(home)) this.advertised.push(home);
      if (!this.extra.includes(home)) this.extra.push(home);
      // Behind Caddy only this machine itself should answer (homeOptions).
      reinstall(home);
      notes.push(`This machine serves the network at ${home}.`);
    } else if (from === 'vm') {
      // The advertised https address is what made it the home. Tunnels and
      // LAN addresses stay - they are still true of a pc.
      const drop = new Set(this.advertised.filter((e) => e.startsWith('https://')));
      this.advertised = this.advertised.filter((e) => !drop.has(e));
      this.extra = this.extra.filter((e) => !drop.has(e));
      reinstall(null);
      notes.push('Remove its Caddy site with: ' +
        'sudo rm /etc/caddy/helm.caddy && sudo systemctl reload caddy');
    }

    // Publish the new endpoint set before the kind lands, so the record
    // never says "vm" while still advertising a dead address or vice versa.
    await this.#publishSelf();
    // Not the list from before the waits above: that would undo a removal,
    // or a `helm leave`, made meanwhile.
    const fresh = loadNetwork();
    if (!fresh) throw new Error('This machine left the network.');
    fresh.role = kind;
    this.net = describeSelf(fresh, { kind });
    saveNetwork(this.net);
    // Now rather than at the next reconcile: the caller is waiting on the
    // answer, and every other machine holds the old word until this lands.
    this.broadcastFrame(T.ROSTER, { roster: rosterOf(this.net) });
    return { id: this.id, kind, from, changed: true, notes };
  }

  onLinkUp(link) {
    void this.taskTransfers?.reconcile();
    const local = link.url.includes('127.0.0.1');
    if (!local) this.#noteRemote(true);
    console.log(
      `[helm] ${local ? 'serving locally' : `linked to ${link.url}`} as "${this.name}"`
    );
    // Say what we know straight away rather than waiting for the next
    // reconcile tick: this is how a hub learns our addresses, and how a
    // revocation made while it was offline reaches it.
    const net = loadNetwork();
    if (net) {
      link.send(T.ROSTER, { roster: rosterOf(net) });
      link.send(T.WAKE_STATE, { records: Object.values(wakeState.records(net)) });
    }
    link.send(T.OWNER, { hash: ownerHash(loadOwner()) });
    link.send(T.SIDEBAR, sidebarVersion());
    if (!local) this.mesh?.up(link);
    // One way into each machine's hub: whichever of a heard address and the
    // roster's came up first, the other is dropped now rather than at the
    // next tick, before the two can take turns superseding each other.
    if (!local) this.#reconcileLinks();
    // Nudge the hub to redistribute SSH keys now that we are attached. Our
    // identity travelled in the roster above; the hub does not write it.
    sshInfo().then((ssh) => link.send(T.SSH_INFO_REPORT, ssh)).catch(() => {});
    // And hand this hub our usage rollup now rather than when somebody asks:
    // it is what lets the hub keep answering for us while we are asleep.
    this.#usageRollup()
      .then((r) => link.send(T.USAGE_SYNC, r))
      .catch(() => {});
  }

  #sharedUsage = { buckets: '', at: 0 };

  /**
   * Give the hubs a fresh rollup after a report, so they can answer for us
   * while we sleep. It is the whole history (hundreds of KB on a busy
   * machine) and went out ahead of every reply on the same links: each
   * Usage screen paid for it, and a reply waited behind several copies.
   * Now the reply goes first, and an unchanged rollup goes only every
   * few minutes, to keep the hub's "last heard" time fresh.
   */
  #shareUsage(rollup) {
    setTimeout(() => {
      const buckets = JSON.stringify(rollup.buckets);
      if (buckets === this.#sharedUsage.buckets && Date.now() - this.#sharedUsage.at < 10 * 60_000) return;
      this.#sharedUsage = { buckets, at: Date.now() };
      this.broadcastFrame(T.USAGE_SYNC, rollup);
    }, 2_000).unref?.();
  }

  /** The machine's whole usage rollup - shared by the report and the push. */
  async #usageRollup(rebuild = false) {
    this.usage ??= new UsageReader({ indexPath: join(HELM_DIR, 'usage-index.json') });
    const profiles = await currentProfiles();
    return this.usage.buckets(profiles, { rebuild });
  }

  /**
   * How this machine reaches every other one right now: which hub, whether
   * it is the machine's own, and the measured round trip - plus what the
   * local network discovery has heard. What `helm status` prints.
   */
  connectionHistory = new ConnectionHistory(join(HELM_DIR, 'connection-history.json'));

  routes() {
    const net = loadNetwork() ?? this.net;
    const name = (id) => net.machines?.[id]?.name ?? id;
    // A machine that dialled into this machine's own hub is reached on that
    // socket, before any other hub is asked; the closest thing to its round
    // trip is our own heartbeat to its hub, when we hold a link there too.
    const attached = [...(this.localOnline?.keys() ?? [])].filter((id) => id !== this.id && !net.revoked?.[id])
      .map((env) => {
        const mine = this.live.find((l) => l.hintFor === env || (net.machines?.[env]?.endpoints ?? []).includes(l.url));
        return { env, attached: true, url: null, own: true, ms: null, hubMs: mine?.rtt == null ? null : Math.round(mine.rtt), others: [] };
      });
    const table = [...attached, ...(this.mesh?.table() ?? []).filter((r) => !this.localOnline?.has(r.env))];
    const reached = new Set(table.map((r) => r.env));
    return {
      recovery: this.networkRecovery,
      ...this.connectionHistory.observe([
        ...table.map((r) => ({ ...r, name: name(r.env) })),
        ...Object.keys(net.machines ?? {}).filter((id) => id !== this.id && !net.revoked?.[id] && !reached.has(id))
          .map((env) => ({ env, name: name(env), url: null })),
      ]),
      lan: this.lan?.status() ?? { on: false, reason: 'not started', heard: [] },
    };
  }

  /** The hubs we can actually talk to right now. */
  get live() {
    return [...this.#links.values()].filter((l) => l.connected);
  }

  // Send availability follows live hub routes; brain snapshots can be stale or absent.
  sendPresence() {
    if (!this.localOnline) return this.rosterState();
    const reached = new Set([...this.localOnline.keys(), ...(this.mesh?.machines().keys() ?? [])]);
    const net = loadNetwork() ?? this.net;
    return Object.fromEntries(Object.keys(net.machines ?? {}).map(id => [id, { online: reached.has(id) }]));
  }

  attachHub(hub) {
    this.localOnline = hub.online;
    this.guests = hub.guests;
    // Direct channels to other machines, with the hubs as the backup. Off
    // with `"directRoutes": false` in ~/.helm/config.json.
    this.mesh = new HubMesh(loadNetwork, hub.meshChanged, hub.meshEvent, hub.meshSignal,
      { direct: loadSettings()?.directRoutes === false ? false : {
        enabled: () => loadSettings()?.directRoutes !== false,
        // The same Wi-Fi carries the setup too, when that machine was heard there.
        local: {
          signal: (env, peer, payload) => this.lan?.signal(env, 'dial', peer, payload) ?? null,
          ready: (env) => !!this.lan?.ready(env),
          where: (env) => this.lan?.where(env) ?? null,
        },
      } });
    hub.attachMesh(this.mesh);
  }

  broadcastFrame(t, extra) {
    for (const link of this.live) link.send(t, extra);
  }

  /** sessionId -> events waiting for the next flush */
  #eventStream = new ChatEventStream({
    recipients: id => this.sessions.watcherRecipients(id),
    emit: (id, events, to) => this.#emit(E.SESSION_EVENT, { id, events: events.map(forWire) }, to),
  });

  /** Chat updates without the ones that change nothing (session-updates.js). */
  #updates = new SessionUpdates({ send: (payload) => this.#emit(E.SESSION_UPDATE, payload) });

  /**
   * Tool updates share a short batch. Text and questions flush it at once.
   * Each frame names only the devices with an open, visible chat view.
   */
  #queueEvent(id, event) {
    if (!this.sessions.watching(id)) return;
    this.#eventStream.push(id, event);
  }

  /**
   * A chat list, or only its changes for a device that holds an earlier one.
   *
   * The phone asks for the whole list whenever a chat starts, ends or moves,
   * often several times while one chat opens. Each copy was tens of KB over
   * a mobile link, almost all of it unchanged. A device that names the
   * digest of the list it holds gets the order of ids and the chats whose
   * revision changed. An unknown digest (this daemon restarted, or the list
   * aged out) gets the full list, which older apps always ask for.
   */
  // ------------------------------------------- helpers on other machines

  /** This machine's own credential (its helm command, its desktop app) or one of the owner's devices. */
  #selfOrOwner(caller) {
    const net = loadNetwork() ?? this.net;
    return !!caller && !net.revoked?.[caller] && (caller === net.self || !!net.devices?.[caller]);
  }

  /** The paired machine a request came from. */
  #pairedCaller(caller) {
    if (!caller || !(loadNetwork() ?? this.net).machines?.[caller]) throw new Error('This request must come from a paired machine.');
    return caller;
  }

  /**
   * Where a message was typed. The app names the machine that serves its
   * window. A phone, or a window opened through a link, has only the name
   * the device got when it was paired. A command names its own machine.
   */
  #sentFrom(p, caller) {
    const net = loadNetwork() ?? this.net;
    const device = caller && net?.devices?.[caller];
    const machine = net?.machines?.[device ? p.machine : caller]?.name;
    return machine ?? device?.label;
  }

  /** What a chat on another machine said about itself when it asked for a helper. */
  #remoteParent(p, caller) {
    const machine = this.#pairedCaller(caller);
    if (p.parentMachine !== machine) throw new Error('A machine can ask for helpers only for its own chats.');
    if (typeof p.parentId !== 'string' || !/^[A-Za-z0-9._:-]{1,120}$/.test(p.parentId)) throw new Error('A helper needs the chat that starts it.');
    const about = p.parent && typeof p.parent === 'object' ? p.parent : {};
    const text = (value) => typeof value === 'string' && value.length <= 4096 ? value : undefined;
    return { machine, id: p.parentId, mode: text(about.mode), engine: text(about.engine), model: text(about.model),
      cwd: text(about.cwd), home: text(about.home), generation: Number.isInteger(about.generation) ? about.generation : 0 };
  }

  async #heavyHelper(p) {
    const parent = this.sessions.get(p.id);
    const generation = parent.stopGeneration;
    const cwd = parent.cwd;
    const model = p.model;
    if (!model || !cwd || parent.quick || parent.folderLost || (!parent.driver && !parent.nativeChat)) return null;
    const { helperProject, placeHelper } = await import('./helper-placement.js');
    const { machineStats } = await import('./machine-stats.js');
    const net = loadNetwork() ?? this.net;
    const project = await helperProject(cwd);
    const pick = project && await placeHelper({
      net, presence: this.sendPresence(), local: machineStats,
      request: { project, profileId: p.profileId, engine: p.heavy, model },
      probe: (machine, params) => hubRpc(net, machine, 'session.helper-offer', params, { timeout: 3500, budget: 3500 }),
    });
    // Recheck edits made while a slow peer answered.
    const current = pick && await helperProject(cwd);
    if (generation !== parent.stopGeneration || cwd !== parent.cwd || this.sessions.get(p.id) !== parent) {
      throw new Error('The parent stopped or moved before the helper started.');
    }
    if (!pick || current?.commit !== project.commit || current.origin !== project.origin || !this.sendPresence()[pick.machine]?.online) return null;
    // Never retry locally once a launch might have reached the other machine.
    const reply = await this.#delegateAway({ ...p, ...pick, model, worktree: true, helperCommit: project.commit });
    reply.session.machineName = net.machines[pick.machine].name;
    return reply;
  }

  /** `helm delegate --machine`: start the helper there and keep it under its chat here. */
  async #delegateAway(p) {
    const parent = this.sessions.get(p.id);
    if (!parent.driver && !parent.nativeChat) throw new Error('the parent must be an agent session');
    if (p.callerThreadId && (parent.engine !== 'codex' || parent.engineSessionId !== p.callerThreadId)) {
      throw new Error('the calling Codex thread does not match the inherited Helm parent; use --parent with the intended orchestrator ID');
    }
    const net = loadNetwork() ?? this.net;
    const target = net.machines?.[p.machine];
    if (!target || net.revoked?.[p.machine]) throw new Error('Helm does not know that machine.');
    const { id: _id, machine, callerThreadId: _thread, ...ask } = p;
    let reply;
    try {
      reply = await hubRpc(net, machine, ask.keyPermit ? 'keys.delegate' : M.SESSION_DELEGATE, { ...ask, parentId: parent.id, parentMachine: this.id,
        parent: { mode: parent.mode ?? undefined, engine: parent.engine, model: parent.engineModel || parent.model || undefined,
          cwd: parent.cwd ?? undefined, home: homedir(), generation: parent.stopGeneration ?? 0 } }, { timeout: 65_000 });
    } catch (error) {
      if (/needs the chat that starts it|Unknown method/i.test(error.message)) throw new Error(`${target.name} runs an older Helm. Update it, then try again.`);
      throw error;
    }
    const child = reply.session;
    this.sessions.addRemoteHelper(parent.id, { machine, id: child.id, title: child.title,
      status: child.delegation?.status ?? child.status, startedAt: Date.now() });
    return { session: { ...child, machine } };
  }

  /** A helper on another machine: read its result there. */
  async #remoteResult(p, { parent, helper }) {
    if (p.callerThreadId && (parent.engine !== 'codex' || parent.engineSessionId !== p.callerThreadId)) {
      throw new Error('the calling Codex thread does not match the inherited Helm parent; use --parent with the intended orchestrator ID');
    }
    if (helper.removed) return { ...helper.result, id: helper.id, status: 'interrupted', complete: true, output: helper.result?.output ?? '', machine: helper.machine };
    const consume = p.consume === true && p.parentId === parent.id;
    const result = await hubRpc(loadNetwork() ?? this.net, helper.machine, M.SESSION_DELEGATION_RESULT,
      { id: p.id, ...(consume ? { consume: true, parentId: parent.id } : {}), parentMachine: this.id }, { timeout: 30_000 });
    const child = result.session;
    if (child?.id === helper.id) {
      try {
        this.sessions.remoteHelperState(helper.machine, { parentId: parent.id, helper: { id: child.id, title: child.title,
          result, status: child.delegation?.status ?? child.status, team: child.team, finishedAt: child.delegation?.finishedAt, archived: child.archived } });
      } catch { /* the record went away meanwhile */ }
    }
    if (consume && result.complete && Number.isInteger(result.consumedSeq)) this.sessions.remoteConsumed(parent, helper.id, result.consumedSeq);
    if (consume && (result.complete || result.status === 'blocked')) {
      const messages = await this.agentMessages.collectResult({ ...p, machine: helper.machine });
      if (messages.length) result.messages = messages;
    }
    return { ...result, machine: helper.machine };
  }

  /** chat id -> what its last row held, and the short name for that row. */
  #rows = new Map();
  #rowName(row) {
    const known = this.#rows.get(row.id);
    if (known && sameJson(known.trace, row)) return known.name;
    const name = hash('sha1', JSON.stringify(row), 'base64url').slice(0, 12);
    // Deleted chats leave a little behind: start again now and then.
    if (this.#rows.size > 10_000) this.#rows.clear();
    this.#rows.set(row.id, { trace: traceJson(row), name });
    return name;
  }

  /**
   * With `first`, only the chats a person looks for first: a device with no
   * list yet waited for hundreds of old rows on a slow link. The device then
   * asks again with `have` and gets the rest as changes.
   */
  #listReply(sessions, have, { first = 0, moves = false } = {}) {
    const part = first > 0 ? firstRows(sessions, first) : sessions;
    const more = part.length < sessions.length ? { more: true } : {};
    sessions = part;
    const rev = (s) => this.#rowName(s);
    const order = sessions.map((s) => [s.id, rev(s)]);
    const revs = new Map(order);
    const digest = createHash('sha1').update(order.join('\n')).digest('base64url').slice(0, 16);
    const base = typeof have === 'string' ? this.#lists.get(have) : undefined;
    // Least recently used last out; a handful covers every screen's filter.
    for (const [key, value] of [[have, base], [digest, revs]]) {
      if (!value) continue;
      this.#lists.delete(key);
      this.#lists.set(key, value);
    }
    while (this.#lists.size > 32) this.#lists.delete(this.#lists.keys().next().value);
    if (!base) return { sessions, digest, ...more };
    if (have === digest) return { base: have, digest, unchanged: true, ...more };
    const changed = sessions.filter((s, i) => base.get(s.id) !== order[i][1]);
    // The order of 700 chats is 11 KB, on each change of one chat. The rows
    // that stay keep their order, so the place of each changed row is enough.
    if (moves) {
      const moved = new Set(changed.map((s) => s.id));
      const gone = [...base.keys()].filter((id) => !revs.has(id));
      const stay = [...base.keys()].filter((id) => revs.has(id) && !moved.has(id));
      const now = order.filter(([id]) => !moved.has(id));
      if (stay.length === now.length && stay.every((id, i) => id === now[i][0])) {
        return { base: have, digest, gone, at: order.flatMap(([id], i) => moved.has(id) ? [i] : []), changed, ...more };
      }
    }
    return { base: have, digest, ids: order.map(([id]) => id), changed, ...more };
  }

  /**
   * Push an event to everyone watching this machine.
   *
   * A client with a direct peer connection is *also* still attached to a hub
   * - the direct channel is preferred for sending, not a replacement - so
   * both paths reach it and it saw every event twice. The transcript hid
   * that because it applies events by sequence number, but the terminal
   * wrote each keystroke's echo twice, which is what "I type one letter and
   * it shows up as two" was.
   *
   * So each event carries an id: this process's boot tag plus a counter.
   * Whichever copy arrives first wins, the other is dropped, and a restarted
   * daemon cannot collide with its own past because the boot half is new.
   */
  #emit(kind, payload, to) {
    const eid = `${this.#boot}:${++this.#emitted}`;
    const frame = { kind, payload, eid, ...(to ? { to } : {}) };
    for (const link of eventLinks(this.live, kind)) link.send(T.EVENT, frame);
    this.peers?.broadcast(kind, payload, eid, to);
  }

  /**
   * A session has stopped and is waiting on a person. Tell their phone.
   *
   * Notifications are the difference between "the agent is blocked" and
   * "the agent has been blocked for forty minutes", which is the whole
   * reason this project exists. Everything here is best-effort: a push
   * service that is slow or down must never hold up the event reaching the
   * app, which is why the caller does not await it.
   */
  #notify(id, event) {
    let session = null;
    try { session = this.sessions.get(id); } catch { /* gone already */ }
    if (session?.delegation) return;
    const payload = describeAsk({ ...session, envId: this.id, machine: this.name }, event);
    // Each connected hub receives the small, already-redacted notification.
    // The hub that accepted the phone's subscription is the one that can
    // deliver it; a laptop's own local hub normally has no subscriptions.
    this.broadcastFrame(T.NOTIFY, { payload });
  }

  /**
   * A completion bell going off: the chat's name, and the first line of
   * the agent's last words so the owner knows if it needs a look.
   */
  #notifyDone(session) {
    let reply = '';
    try {
      const turn = fold(this.sessions.events.tail(session.id, 400)).turns.at(-1);
      reply = turn?.items.filter((i) => i.kind === 'text' && i.text.trim()).at(-1)?.text ?? '';
    } catch { /* the notice still says it finished */ }
    this.broadcastFrame(T.NOTIFY, {
      payload: describeDone({ ...session, envId: this.id, machine: this.name }, Date.now(), reply),
    });
  }

  async describe() {
    // Worked out once and shared: every link asks at the same moment on
    // startup, and each used to run its own git commands and pty check. The
    // answer changes only when an update lands, and an update restarts us.
    this.#about ??= Promise.all([
      this.#versionP ?? currentVersion().catch(() => null),
      this.sessions.terminalBackend().catch(() => 'unavailable'),
    ]);
    const [version, terminals] = await this.#about;
    this.version = version;
    return {
      version,
      host: hostname(),
      // Where a big project sent here lands by default, and a sign that this
      // machine accepts one copied ahead of its handoff (bulk-transfer.js).
      home: homedir(),
      precopiedHandoff: true,
      agentMessages: true,
      dotInbox: !!(this.tools ??= new Tools()).get('dot-task'),
      sharedKeys: true,
      // A new helper task can carry pasted pictures and files.
      helperAttachments: true,
      // Runs helpers for chats on other machines (helm delegate --machine).
      remoteHelpers: true,
      wakeSender: platform() === 'linux',
      sendV2: true,
      // Answers requests from other machines over a direct channel, checking
      // each one as a hub would (direct-mesh.js). Older machines leave this
      // out, and are only ever asked through a hub.
      ...(loadSettings()?.directRoutes === false ? {} : { directRpc: 1 }),
      platform: platform(),
      arch: arch(),
      release: release(),
      runtime: { name: 'helm' },
      logReader,
      rustFeatures: nativeFeatures,
      terminals,
      // Whether this machine can turn a recording into words. The composer
      // only offers a microphone when something in the network can, so a
      // button that could not possibly work is never drawn.
      voice: canTranscribe(),
      sync: this.syncNote,
      // The saved chat list could not be read at a start: { id, text }.
      chatListNotice: this.sessions.listNotice,
      // Whether a `claude` typed in a terminal here shows up in Helm.
      cliLink: await import('./native-cli.js').then((m) => m.nativeIntegrationStatus()).catch(() => null),
      startedAt: Date.now(),
    };
  }

  // ----------------------------------------------------------------- frames

  async onFrame(link, msg) {
    if (this.mesh?.receive(link, msg)) return;
    switch (msg.t) {
      case T.WELCOME:
        return;

      case T.WATCHED:
        link.watched = msg.on !== false;
        return;

      case T.RPC: {
        try {
          const result = await this.dispatch(msg.method, msg.params ?? {}, msg.sub);
          link.send(T.RPC_RESULT, { id: msg.id, ok: true, result });
        } catch (err) {
          link.send(T.RPC_RESULT, {
            id: msg.id, ok: false,
            error: { code: err.code || 'error', message: String(err?.message || err) },
          });
        }
        return;
      }

      // A queued handoff arriving from a hub's store. The same job can be
      // delivered by several hubs and more than once by each - the accept
      // underneath is idempotent, so the work is only ever done once.
      case T.HANDOFF_JOB: {
        const p = msg.params;
        const malformed = !p || typeof p !== 'object'
          || p.handoffId !== msg.handoffId
          || p.sourceMachineId !== msg.sourceMachineId
          || p.targetMachineId !== this.id;
        if (malformed) {
          link.send(T.HANDOFF_RESULT, {
            handoffId: msg.handoffId, ok: false,
            error: 'the handoff job does not match this machine',
          });
          return;
        }
        this.handoffs.accept(p, msg.sourceMachineId)
          .then((receipt) => link.send(T.HANDOFF_RESULT, { handoffId: msg.handoffId, ok: true, receipt }))
          .catch((err) => link.send(T.HANDOFF_RESULT, {
            handoffId: msg.handoffId, ok: false,
            error: String(err?.message || err).slice(0, 500),
          }));
        return;
      }

      // A queued handoff that finished while this machine was a target of
      // nothing - it was the source. The hub tells us where the child
      // session landed; linkChild dedupes by handoffId, so every reconnect
      // may repeat this harmlessly.
      case T.HANDOFF_COMPLETE: {
        try {
          const receipt = msg.receipt;
          const net = loadNetwork() ?? this.net;
          const clean = typeof msg.handoffId === 'string' && /^[a-f0-9]{24}$/.test(msg.handoffId)
            && !!net?.machines?.[msg.targetMachineId] && !net?.revoked?.[msg.targetMachineId]
            && typeof msg.parentSessionId === 'string'
            && msg.parentSessionId.length > 0 && msg.parentSessionId.length <= 80
            && receipt && typeof receipt === 'object'
            && typeof receipt.sessionId === 'string'
            && receipt.sessionId.length > 0 && receipt.sessionId.length <= 80
            && typeof receipt.folder === 'string' && receipt.folder.length <= 1024
            && typeof receipt.digest === 'string' && /^[a-f0-9]{64}$/.test(receipt.digest);
          if (!clean) throw new Error('malformed handoff completion');
          this.sessions.linkChild(msg.parentSessionId, {
            handoffId: msg.handoffId,
            machineId: msg.targetMachineId,
            sessionId: receipt.sessionId,
            title: typeof msg.title === 'string' ? msg.title : null,
            folder: receipt.folder,
            digest: receipt.digest,
          });
        } catch (err) {
          // A stale or malformed completion is noise, not a reason to drop
          // the link carrying it.
          console.error(`[helm] handoff completion ignored: ${err?.message || err}`);
        }
        return;
      }

      case T.SIGNAL:
        if (!allowDirectSignal(loadNetwork() ?? this.net, msg.device, msg.payload, loadSettings()?.directRoutes !== false)) return;
        return this.peers.signal(msg.peer, msg.payload, link, msg.device);

      case T.ROSTER: {
        const net = loadNetwork();
        if (!net) return;
        // A bare fingerprint: answer with the real thing only if we disagree.
        if (msg.hash && !msg.roster) {
          if (msg.hash !== rosterHash(net)) link.send(T.ROSTER, { roster: rosterOf(net) });
          return;
        }
        if (mergeRoster(net, msg.roster)) {
          this.net = net;
          // We learned something; make sure they get our side of it too.
          link.send(T.ROSTER, { roster: rosterOf(loadNetwork()) });
        } else if (!link.offered && rosterHash(msg.roster) !== rosterHash(net)) {
          // Theirs taught us nothing, yet we still disagree - so we know
          // something they do not, typically a revocation typed on this
          // machine. The hub only sends its roster in reply to our hash, so
          // without this a machine that dials out (a laptop) could never get
          // a removal to the hub it dials (the VM) until it reconnected.
          // Once per tick: two sides that can never agree must not ping-pong.
          link.offered = true;
          link.send(T.ROSTER, { roster: rosterOf(net) });
        }
        return;
      }

      case T.WAKE_STATE: {
        const net = loadNetwork();
        if (!net || net.revoked?.[net.self]) return;
        try {
          const changed = wakeState.merge(net, msg.records);
          const records = wakeState.records(net);
          if (changed) {
            for (const other of this.live) {
              if (other !== link) other.send(T.WAKE_STATE, { records: Object.values(records) });
            }
          }
          if (msg.hash && wakeHash(records) !== msg.hash) {
            link.send(T.WAKE_STATE, { records: Object.values(records) });
          }
        } catch (error) { console.warn('[helm] Could not save wake details:', error.message); }
        return;
      }

      case T.SIDEBAR:
        syncSidebar(msg, part => link.send(T.SIDEBAR, part));
        return;

      // The owner's preferences: the roster's exchange above, for one record
      // any machine may write (protocol/owner.js).
      case T.OWNER: {
        const ours = loadOwner();
        if (msg.hash && !msg.record) {
          if (msg.hash !== ownerHash(ours)) link.send(T.OWNER, { record: ours });
          return;
        }
        if (!msg.record) return;
        if (mergeOwner(msg.record)) {
          // New to us, so maybe to the other hubs we reach too.
          for (const other of this.live) if (other !== link) other.send(T.OWNER, { record: msg.record });
        } else if (!link.ownerOffered && ownerHash(msg.record) !== ownerHash(ours)) {
          // Theirs is older. Once per tick, so two sides can never ping-pong.
          link.ownerOffered = true;
          link.send(T.OWNER, { record: ours });
        }
        return;
      }

      case T.PEERS: {
        // Someone joined or left; take on whatever this hub knows that we do
        // not, then rewrite our SSH files to match.
        //
        // The keys come from our own roster after the merge, not from the
        // frame's `peers`: that list is the hub's word alone, and what lands
        // in authorized_keys should have passed the same checks as the
        // roster it was derived from on the hub side anyway.
        const net = loadNetwork();
        if (net && msg.roster && mergeRoster(net, msg.roster)) {
          this.net = net;
          this.#reconcileLinks();
        }
        const known = loadNetwork() ?? net;
        if (known) this.#syncSsh(known);
        return;
      }

      case T.TUNNEL_OPEN:
        if (msg.copy !== undefined) {
          this.copyReceiver?.handle(link, msg, msg.caller);
          return;
        }
        return this.#openTunnel(link, msg);

      case T.TUNNEL_ACK:
      case T.TUNNEL_DATA:
      case T.TUNNEL_CLOSE:
        return this.#tunnelFrame(link, msg, msg.caller);

      case T.PING:
        return link.send(T.PONG);

      case T.PONG:
        return link.onPong();
    }
  }

  /** A share as a member sees it: no hash, and the address it answers on. */
  #shareView = (share) => {
    const host = publicHosts(loadNetwork() ?? this.net)[0];
    return { ...publicShare(share), url: host ? `https://${share.name}.${host}` : null };
  };

  // Stream ids are only unique within one hub, and we are attached to
  // several; scope them so two hubs cannot collide on the same number.
  #key = (link, sid) => `${link.id} ${sid}`;

  /**
   * Ports a tunnel may terminate on here.
   *
   * A hub is trusted to carry bytes, not to choose which local service they
   * reach. Without this list, anything holding any credential in the network -
   * a paired phone included - can ask a machine to connect to any port on its
   * own loopback interface and get a full duplex byte stream back, which is
   * every database, admin socket and localhost-only HTTP server on the box.
   *
   * The only things that have ever needed a tunnel are ssh and shared
   * ports. `tunnel.ports` in ~/.helm/config.json adds to
   * the list for anyone who wants more, deliberately and on the machine
   * itself.
   */
  #allowedTunnelPorts() {
    const extra = loadSettings()?.tunnel?.ports;
    return [
      Number(process.env.HELM_SSH_PORT || 22),
      this.schedules?.share()?.port,
      // Ports shared on purpose with `helm share`, and only those.
      ...listShares().map((share) => share.port),
      // Ports forwarded on purpose to another machine with `helm forward`.
      ...forwardedPorts(),
      ...(Array.isArray(extra) ? extra.map(Number) : []),
    ].filter((p) => Number.isInteger(p) && p > 0 && p < 65536 && p !== this.port);
  }

  /** An ack, bytes or a close for a stream on `link`: a copy's, or one #openTunnel made. */
  #tunnelFrame(link, msg, caller) {
    if (this.copyReceiver?.handle(link, msg, caller)) return;
    const key = this.#key(link, msg.sid);
    const tunnel = this.#tunnels.get(key);
    if (msg.t === T.TUNNEL_ACK) tunnel?.sender?.ack(msg.bytes);
    else if (msg.t === T.TUNNEL_DATA) {
      if (tunnel?.receiver) tunnel.receiver.write(msg.data);
      else tunnel?.sock.write(Buffer.from(msg.data, 'base64'));
    } else if (msg.t === T.TUNNEL_CLOSE) {
      this.#tunnels.delete(key);
      this.#endTunnel(tunnel);
    }
  }

  #endTunnel(tunnel) {
    tunnel?.release?.();
    tunnel?.sender?.stop();
    tunnel?.receiver?.stop();
    tunnel?.sock.destroy();
  }

  /** The hub link or direct channel went, and so did every stream on it. */
  #dropTunnels(link) {
    for (const [key, tunnel] of this.#tunnels) {
      if (tunnel.link !== link) continue;
      this.#tunnels.delete(key);
      this.#endTunnel(tunnel);
    }
  }

  /**
   * A stream on a direct channel: a copy, as before, or a forward's
   * connection from another machine of this network, straight instead of
   * through a hub (forward.js), to the same ports #openTunnel allows. The
   * channel itself is checked on every frame (peer.js directCaller), so a
   * removed machine loses it at once.
   */
  directTunnel(link, frame, caller) {
    if (frame?.t === T.TUNNEL_OPEN) {
      if (typeof frame.sid !== 'string' || !frame.sid || frame.sid.length > 64) return;
      // One id, one stream: a copy and a forward never share one, or the
      // copy would take the forward's close.
      const key = this.#key(link, frame.sid);
      if (this.#tunnels.has(key) || this.copyReceiver?.streams.has(key) || this.copyReceiver?.closing.has(key)) {
        link.send(T.TUNNEL_CLOSE, { sid: frame.sid, reason: 'duplicate stream id' });
        return;
      }
    }
    if (frame?.t === T.TUNNEL_OPEN && frame.copy === undefined) {
      // The roster on disk, not the one kept from the start: after `helm
      // leave` this machine is in no network and opens nothing.
      const net = loadNetwork();
      if (!net?.machines?.[net.self] || typeof caller !== 'string' || caller === net.self
          || !Object.hasOwn(net.machines, caller) || net.revoked?.[caller] || net.revoked?.[net.self]) {
        link.send(T.TUNNEL_CLOSE, { sid: frame.sid, reason: 'a direct stream comes from another machine of this network only' });
        return;
      }
      // Only with credit, which is what keeps its bytes behind the channel's
      // room (peer.js tunnelRoom). Without it: the hub, as always.
      if (frame.flow !== 1) {
        link.send(T.TUNNEL_CLOSE, { sid: frame.sid, reason: 'a direct stream needs flow control' });
        return;
      }
      return this.#openTunnel(link, frame, { direct: true });
    }
    this.#tunnelFrame(link, frame, caller);
  }

  /** A direct channel closed: its copies and streams end with it. */
  directChannelGone(link) {
    this.copyReceiver?.dropLink(link);
    this.#dropTunnels(link);
  }

  /** This machine left its network: no direct stream outlives that. */
  #dropDirectTunnels() {
    for (const [key, tunnel] of this.#tunnels) {
      if (!tunnel.direct) continue;
      this.#tunnels.delete(key);
      this.#endTunnel(tunnel);
    }
  }

  /**
   * Terminate a tunnel by connecting to a port on this machine's loopback
   * interface. This is how ssh reaches a box behind NAT: the daemon already
   * holds the outbound connection, so nothing has to accept an inbound one.
   */
  #openTunnel(link, { sid, port, flow, window, http }, { direct = false } = {}) {
    const wanted = Number(port) || 22;
    if (!this.#allowedTunnelPorts().includes(wanted)) {
      return link.send(T.TUNNEL_CLOSE, { sid, reason: 'port not allowed' });
    }
    const key = this.#key(link, sid);
    // A link's page and files: HTTP that Helm answers for the app.
    const web = http === 1 && flow === 1;
    const sock = web ? connectApp(wanted) : connectLoopback(wanted);
    const tunnel = { sock, link, direct, release: beginTransferActivity() };
    this.#tunnels.set(key, tunnel);
    // The entry under this key, if it is still this stream's: a new stream
    // can reuse the id while this socket's close is on its way.
    const mine = () => this.#tunnels.get(key) === tunnel;
    const end = reason => {
      tunnel.release?.();
      tunnel.sender?.stop();
      tunnel.receiver?.stop();
      if (!mine()) return;
      this.#tunnels.delete(key);
      link.send(T.TUNNEL_CLOSE, { sid, reason });
      sock.destroy();
    };
    const ready = () => {
      const negotiated = flow === 1;
      // `window`: what this end takes. Offered only when the open carried an
      // offer, so an older hub that drops it keeps both directions at 512 KiB.
      const offer = negotiated && window !== undefined ? { window: STREAM_WINDOW } : {};
      link.send(T.TUNNEL_READY, { sid, ...(negotiated ? { flow: 1, ...offer } : {}) });
      if (negotiated) {
        tunnel.receiver = new TunnelReceiver(sock,
          bytes => link.send(T.TUNNEL_ACK, { sid, bytes }), err => end(err.message), { window: STREAM_WINDOW });
        // Bytes stay bytes: the link sends them binary to a hub that takes
        // that, and as base64 to one that does not (tunnel-frame.js).
        tunnel.sender = new TunnelSender(sock,
          chunk => link.send(T.TUNNEL_DATA, { sid, data: chunk }), err => end(err.message),
          { window: tunnelWindow(window),
            canSend: () => (link.tunnelRoom ? link.tunnelRoom() : link.tunnelWritable !== false) });
      } else {
        sock.on('data', chunk => link.send(T.TUNNEL_DATA, { sid, data: chunk.toString('base64') }));
      }
    };
    // The hub sends its request right behind the open, so take it now.
    if (web) ready(); else sock.on('connect', ready);
    sock.on('error', err => end(err.message));
    sock.on('close', () => {
      if (tunnel.sender && mine()) tunnel.sender.finish(() => end('closed'));
      else end('closed');
    });
  }

  // --------------------------------------------------------------- dispatch

  async openNetworkBrain(p) {
    let session = this.sessions.brainSession();
    const created = !session;
    let recovered = '';
    let renewed = false;
    const renew = async error => {
      if (renewed || !/thread not found:|no conversation found with session id/i.test(error.message)) throw error;
      recovered = readThread(this.sessions.events.tail(session.id, 200), { limit: 60 }).join('\n');
      await this.sessions.resetBrainProvider(session.id);
      await this.sessions.connect(session.id);
      renewed = true;
    };
    if (!session) {
      if (!p.profileId) throw new Error('brain.open needs a profileId the first time');
      const cwd = join(HELM_DIR, 'brain');
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
      session = await this.sessions.start({
        cwd, profileId: p.profileId, model: p.model, mode: p.mode,
        title: 'Helm brain', brain: true,
      });
    } else {
      try { await this.sessions.connect(session.id); }
      catch (error) {
        // Authentication, permissions and network failures are never a reason
        // to replace a conversation. Only the provider's explicit missing-id
        // response allows renewal; Helm's session id and event log stay put.
        await renew(error);
      }
      if (p.model && p.model !== session.model) await this.sessions.setModel(session.id, p.model);
      if (p.mode && p.mode !== session.mode) await this.sessions.setMode(session.id, p.mode);
    }
    if (session.brainVersion !== 2) {
      // Existing VM conversations learn the new role without losing history.
      const knowledge = join(HELM_DIR, 'brain', 'KNOWLEDGE.md');
      mkdirSync(join(HELM_DIR, 'brain'), { recursive: true, mode: 0o700 });
      if (!existsSync(knowledge)) writeFileSync(knowledge,
        '# Helm brain knowledge\n\nKeep owner-confirmed machine and project locations, preferences, and task destinations here.\nThe last-observed network map is in ../snapshot.json; verify paths before using them.\n', { mode: 0o600 });
      const snap = await this.refreshSnapshot();
      const prompt = () => brief(this.name, [render(snap, { roster: this.rosterState(snap), limit: 2 }),
        recovered ? `Previous conversation retained by Helm (its provider thread was missing):\n${recovered}` : ''].filter(Boolean).join('\n\n'));
      try { await this.sessions.input(session.id, prompt(), { raw: true }); }
      catch (error) {
        // An adopted Codex server can only discover a missing idle thread
        // when turn/start tries to address it, after connect already passed.
        await renew(error);
        await this.sessions.input(session.id, prompt(), { raw: true });
      }
      this.sessions.setBrainVersion(session.id, 2);
    }
    return { session: wire(this.sessions.get(session.id)), created, envId: this.id };
  }

  async dispatch(method, p, caller) {
    if (caller && OWNER_METHODS.has(method)) noteOwnerDevice((loadNetwork() ?? this.net)?.devices?.[caller]);
    if (method === 'browser.ownerCheck') {
      if (!this.#selfOrOwner(caller) || caller === this.net.self) throw new Error('Open this check on a linked owner device.');
      return this.browsers.manager.ownerCheck(p, caller);
    }
    if (method.startsWith('browser.')) return this.browsers.dispatch(method, p);
    // Admin commands: only this machine's own helm and the owner's devices.
    // A screen shows and drives the whole desktop: the owner only.
    if (method.startsWith('screen.')) {
      if (!this.#selfOrOwner(caller)) throw new Error('Only this machine and the owner\'s devices can open its screen.');
      if (method === M.SCREEN_STATUS) return this.screens.status({ quick: p?.quick === true });
      if (method === M.SCREEN_SETUP) {
        // Admin rights with no card: only a press of Set up on the owner's
        // own device, never this machine's helm command (an agent's).
        const net = loadNetwork() ?? this.net;
        if (!net.devices?.[caller] || net.revoked?.[caller]) throw new Error('Set up a screen from the Helm app: open the screen menu (Ctrl+Shift+R) and press Set up.');
        return this.screens.setup();
      }
      if (method === M.SCREEN_START) return this.screens.start({ withoutKeys: p?.withoutKeys === true });
      if (method === M.SCREEN_STOP) return this.screens.stop();
      if (method === M.SCREEN_WINDOW) return this.screens.window(p);
      throw new Error(`unknown method: ${method}`);
    }
    if (method.startsWith('sudo.')) {
      if (!this.sudo) throw new Error('Helm is starting. Try again.');
      return this.sudo.dispatch(method, p, { trusted: this.#selfOrOwner(caller) });
    }
    if (method.startsWith('phone.')) {
      if (!this.phone) throw new Error('Helm is starting. Try again.');
      const trusted = this.#selfOrOwner(caller);
      return this.phone.dispatch(method, p, { trusted, ownerDevice: trusted && caller !== this.net.self });
    }
    if (method.startsWith('keys.') && !['keys.exec', 'keys.start', 'keys.delegate'].includes(method)) {
      await this.sessionRecovery;
      return this.sharedKeys.dispatch(method, p, caller);
    }
    // A paired machine can run work. Only the owner's app can approve access.
    if ([M.SESSION_ANSWER, 'session.answer-deliver'].includes(method) && this.sharedKeys?.owns(p.requestId)) {
      const net = loadNetwork() ?? this.net;
      if (!caller || !net.devices?.[caller] || net.revoked?.[caller]) throw new Error('Approve shared keys in the Helm app.');
    }
    // The answer to an admin card follows the same rule as `sudo.*` above.
    if ([M.SESSION_ANSWER, 'session.answer-deliver'].includes(method) && this.sudo?.owns(p.requestId) && !this.#selfOrOwner(caller)) {
      throw new Error('Answer this admin command in the Helm app, or on the machine that asks.');
    }
    switch (method) {
      case M.GUEST_MANAGE:
        if (!this.#selfOrOwner(caller)) this.#pairedCaller(caller);
        return this.guests.manage(p);
      case M.GUEST_OPTIONS: return this.guestWork.options(this.localModels);
      case M.GUEST_RUN: return this.guestWork.run(p, this.localModels);
      case M.GUEST_CANCEL: this.guestWork.cancel(p.id); return { ok: true };
      case 'keys.exec':
      case M.EXEC_START: {
        const chat = p.sessionId && this.sessions.get(p.sessionId);
        if (chat && isReadOnly(chat.engine, chat.mode)) {
          throw new Error('a read-only session cannot start managed commands');
        }
        if (method === 'keys.exec') {
          const source = this.#pairedCaller(caller);
          if (!validToken(p.keyPermit) || p.keyPermit !== p.id) throw new Error('This command needs a shared key grant.');
          const keys = await this.sharedKeys.claimCommand(p.keyPermit, source);
          return this.executions.start(p, source, { keys });
        }
        return this.executions.start(p.argv?.[0] === WAKE_EXEC ? { ...p, argv: wakeExecArgs(p.argv) } : p, caller ?? this.id);
      }
      case M.EXEC_READ: return this.executions.read(p, caller ?? this.id);
      case M.EXEC_CANCEL: return this.executions.cancel(p, caller ?? this.id);
      case M.MACHINE_WAKE:
        if (!this.#selfOrOwner(caller)) throw new Error("Wake a machine from the owner's app or with helm wake.");
        return sendWake(p.target);
      case M.ENV_INFO:
        return { ...(await this.describe()), name: this.name, web: webBuild() };

      case M.GIT_TOUR: return this.gitTours.dispatch(p);
      case M.GIT_STATUS: return gitq.status(p.cwd);
      case M.GIT_STEPS: return gitq.steps(p.cwd);
      case M.GIT_GRAPH: return gitq.graph(p.cwd, await this.sessions.list());
      case M.GIT_DIFF: return gitq.diff(p.cwd, p.path);
      case M.GIT_FILES: return gitq.files(p.cwd);
      case M.GIT_FILE: return gitq.file(p.cwd, p.path, p.since);
      case M.GIT_DOWNLOAD: return gitq.download(p.cwd, p.path, p.offset);
      case M.GIT_WRITE: return gitq.write(p.cwd, p.path, p.text, p.base);
      case M.GIT_COMMIT: return gitq.commit(p.cwd, p.hash, p.path);
      case M.GIT_WORKTREE: return gitq.addWorktree(p.cwd, p.name);
      case M.GIT_PRS: return this.github.pullRequests(p.cwd, p);
      case M.GIT_PR_DETAIL: return this.github.pullRequest(p.cwd, p.number);
      case M.GIT_PR_ACTION: return this.github.prAction(p.cwd, p);
      case M.GIT_PUBLISH: return this.github.publish(p.cwd, p);
      case M.GIT_PR: return { pr: (await this.github.get(p.cwd)).pr || null };
      case M.GIT_MONITOR: return { ...(await this.github.get(p.cwd, { force: p.force === true })), watching: this.github.watching(p.sessionId), agentWatch: this.github.watchState(p.sessionId) };
      case M.GIT_JOBS: return this.github.jobs(p.cwd, p.runId);
      case M.GIT_WATCH: return this.github.watch(p.sessionId, p.on === true, p);
      case M.GIT_ACCOUNTS: return this.github.accounts(p.cwd);
      case M.GIT_ACCOUNT: return this.github.selectAccount(p.cwd, p.login);
      case M.GITHUB_REPOS: return this.githubRepos.repos({ login: typeof p.login === 'string' ? p.login : undefined, refresh: p.refresh === true });
      case M.GITHUB_CHECK: return this.githubRepos.check({ repo: p.repo, target: p.target });
      case M.GITHUB_FIND: return this.githubRepos.find({ login: typeof p.login === 'string' ? p.login : undefined, query: p.query });
      case M.SESSION_CLONE_RETRY: return this.sessions.retryClone(p.id);
      case M.GITHUB_CLONE: return this.githubRepos.clone({ repo: p.repo, parent: p.parent, login: typeof p.login === 'string' ? p.login : undefined, job: typeof p.job === 'string' ? p.job : undefined });

      // The coding tools on this machine. Updating answers at once and runs
      // in the background; the app asks for the versions again to watch it.
      case M.CLI_VERSIONS: return this.cliUpdates.versions({ refresh: p.refresh === true });
      case M.CLI_UPDATE: return this.cliUpdates.begin({ engine: typeof p.engine === 'string' ? p.engine : undefined });
      case M.CLI_AUTO_UPDATE: return { auto: saveCliAutoUpdate(p.on === true) };
      case M.MESSAGE_DELIVERY_SETTING:
        if (!this.#selfOrOwner(caller)) throw new Error('Only the owner can change message delivery.');
        if (typeof p.on === 'boolean') {
          const changed = this.inputDelivery.enabled !== p.on;
          this.inputDelivery.setEnabled(p.on);
          if (changed) this.#emit(M.MESSAGE_DELIVERY_SETTING, { on: this.inputDelivery.enabled });
        }
        else if (p.relay) return { on: await this.agentMessages.deliveryEnabled(p.relay) };
        return { on: this.inputDelivery.enabled };

      case M.ENV_BUNDLE: return makeBundle({ have: Array.isArray(p.have) ? p.have : [], after: p.after });
      // Another machine runs a newer version: check now. The round itself
      // asks every machine, so a false notice costs one check.
      case M.ENV_NEWER: {
        const mine = await this.#versionP;
        const checking = typeof p.full === 'string' && Number.isFinite(p.time) && p.full !== mine?.full && !(p.time <= (mine?.time ?? 0));
        if (checking && !this.#stopped) {
          console.log(`[helm] another machine runs ${p.full.slice(0, 7)}; checking for it now`);
          void this.#syncVersions();
        }
        return { checking };
      }

      // GitHub's version, only when the owner asks; `replace` keeps their
      // own changes on a backup branch and then uses GitHub's.
      case M.ENV_UPDATE: {
        const r = await selfUpdate(undefined, { replace: !!p.replace });
        // Replacement is already queued; reconnect reads the new version.
        return { ...r, version: r.updated ? null : this.version };
      }

      /**
       * What this machine is called, changed from the app.
       *
       * It is an RPC to the machine being renamed rather than an edit at
       * whichever hub the phone reached, because a machine's roster record
       * has exactly one author: `mergeRoster` drops everyone else's version
       * of us. A name written anywhere else would spread to every machine
       * except this one, and the two halves of the network would then
       * disagree forever - fingerprints never matching, full rosters traded
       * every tick, which is the one failure the gossip design is built to
       * avoid.
       */
      case M.ENV_CLOSE_NOTICE: return this.sessions.closeListNotice(p.id);
      case M.ENV_RENAME: {
        const name = machineName(p.name);
        if (!name) throw new Error(`a machine name is ${NAME_RULE}`);

        const net = loadNetwork() ?? this.net;
        // Names address machines: `ssh laptop`, `helm brain laptop`. Two of
        // them called the same thing makes both ambiguous, and the CLI
        // resolves by name before it resolves by id.
        const taken = Object.values(net.machines).find(
          (m) => m.id !== this.id && String(m.name).toLowerCase() === name.toLowerCase()
        );
        if (taken) throw new Error(`"${name}" is already another machine in this network`);

        this.name = name;
        this.net = describeSelf(net, { name });
        // Now, rather than at the next reconcile: the phone that asked is
        // waiting to see it, and every other machine has the old name in its
        // ssh config until the hub redistributes the roster.
        this.broadcastFrame(T.ROSTER, { roster: rosterOf(this.net) });
        return { id: this.id, name };
      }

      /**
       * What this machine is for, changed by asking the machine itself.
       *
       * Same authorship rule as the name above: `kind` lives on this
       * machine's own roster record, so a CLI or app redesignating a machine
       * asks its daemon - a hub that answered the phone is never asked to
       * write it. pc is a record change; becoming the vm claims an
       * https address first, and failing that fails the whole change.
       */
      // The owner's preferences: the same list on every machine, so any one
      // answers; the keeper's run state lives on the keeper's machine.
      case M.OWNER_GET:
        // `merges`: owner.set takes `base` and keeps changes from other devices.
        return { record: loadOwner(), keeper: this.keeper.status(), merges: true };
      case M.OWNER_SET: {
        const { record, changed, merged } = editOwner({
          lines: p.lines === undefined ? undefined : Array.isArray(p.lines) ? p.lines.map(String) : String(p.lines),
          base: Array.isArray(p.base) ? p.base.map(String) : undefined,
          keeper: typeof p.keeper === 'boolean' ? p.keeper : undefined,
        }, {
          by: 'owner', where: this.name,
          why: p.lines === undefined ? `Keeper turned ${p.keeper ? 'on' : 'off'}` : 'Edited in the app',
        });
        if (changed) this.broadcastFrame(T.OWNER, { record });
        return { record, keeper: this.keeper.status(), merges: true, ...(merged ? { merged } : {}) };
      }
      case M.OWNER_KEEP:
        return { record: loadOwner(), keeper: this.keeper.runNow(), merges: true };
      case M.SESSION_SEARCH: {
        // The first search after install reads every chat log once (a second
        // or two); after that the index follows live events and only logs that grew.
        const list = await this.sessions.list();
        await this.search.ready(list);
        return { results: this.search.search(String(p.query ?? ''), list, { limit: Math.min(50, Number(p.limit) || 20) }) };
      }
      case M.SESSION_FIND: {
        await this.sessions.prepareHistory(p.id);
        this.sessions.events.flushDelta(p.id);
        return { hits: await this.chatFind.find(this.sessions.get(p.id).id, p.query) };
      }
      case M.OWNER_WORDS:
        return ownerWords(await this.sessions.list(), {
          dir: EVENTS_DIR, since: Number(p.since) || 0, read: p.read && typeof p.read === 'object' ? p.read : {},
        });

      case M.MACHINE_SET_KIND:
        return this.setMachineKind(String(p.kind ?? '').toLowerCase(), { address: p.address });

      // Public links. `share.list` is what a hub asks when a link is opened;
      // it carries the password hash so the hub can check a visitor without
      // a round trip here. Apps get `publicShare`, without it.
      case M.SHARE_LIST: {
        const shares = [...listShares(), ...(this.schedules?.share() ? [this.schedules.share()] : [])];
        // Only a hub's own call (no member behind it) gets the hashes. A
        // private link goes only to a hub that says it can keep one private:
        // an older hub would not know the flag and serve it to anyone.
        // `http`: this machine ends a link's tunnel in share-http.js.
        if (p.forHub && !caller) return { shares: p.members ? shares : shares.filter((s) => !s.private), features: ['http'] };
        // `features` tells the app and CLI this machine can make private links.
        return { shares: shares.map(this.#shareView), features: ['private', 'name-check'] };
      }
      case M.SHARE_ADD: {
        const taken = (p.replace ? [] : listShares()).find((x) => x.name === String(p.name ?? '').toLowerCase());
        if (taken) throw new Error(`"${taken.name}" is already shared from here (port ${taken.port}); use replace`);
        const shareNetwork = loadNetwork() ?? this.net;
        await assertShareNameAvailable(p.name, shareNetwork, env =>
          hubRpc(shareNetwork, env, M.SHARE_LIST, {}, { timeout: 4000, budget: 5000 }), this.sendPresence());
        if (Number(p.port) === this.port) throw new Error('Do not share the Helm port. Share the app port instead.');
        await checkSharePort(Number(p.port));
        return { share: this.#shareView(addShare(p)) };
      }
      case M.SHARE_REMOVE:
        // The webhook Spin is not in shares.json: stopping it pauses its tasks.
        if (this.schedules?.shareName && String(p.name ?? '').toLowerCase() === this.schedules.shareName) {
          const paused = this.schedules.closeWebhooks();
          return { removed: paused.length > 0, paused };
        }
        return { removed: removeShare(p.name) };

      case M.FORWARD_LIST:
        return { forwards: this.forwards.list(), ownerSeenAt: ownerSeenAt(), ownerDevice: ownerDevice(), features: ['forward'] };
      case M.FORWARD_ADD:
        return { forward: await this.forwards.add(p) };
      case M.FORWARD_REMOVE:
        return this.forwards.remove(String(p.id ?? ''), { notify: p.notify === true });

      case M.LOCAL_MODELS_CATALOG: return this.localModels.catalog();
      case M.LOCAL_MODELS_LIST: return this.localModelJobs.list();
      case M.LOCAL_MODELS_WORK:
        this.#pairedCaller(caller);
        return this.localModelJobs.submit(p);
      case M.LOCAL_MODELS_JOB: return this.localModelJobs.read(p.id);
      case M.LOCAL_MODELS_OPEN: return this.localModels.open(this.#pairedCaller(caller), p.generation);
      case M.LOCAL_MODELS_ENDPOINT:
        if (caller !== this.id) throw new Error('Open the model address from this machine.');
        return { url: await this.localModelAccounts.endpoint(p.host) };

      case M.FS_LIST:   return fsApi.list(p.path);
      case M.FS_ROOTS:  return fsApi.roots();
      case M.FS_MKDIR:  return fsApi.makeDir(p);
      case M.FS_SEARCH: return fsApi.search(p.query);
      case M.FS_INDEX:  return fsApi.folderIndex({ since: typeof p.since === 'string' ? p.since : null, refresh: p.refresh === true });

      case M.PROJECT_LIST: {
        const byPath = new Map(listProjects().map((x) => [x.path, x]));
        // A worktree is a checkout of a repo that already has a project, so
        // its threads belong under that one rather than under a project each.
        const worktrees = new Map();
        const checked = new Map();
        const check = (path) => {
          if (!checked.has(path)) checked.set(path, fsApi.project(path).catch(() => null));
          return checked.get(path);
        };
        // A quick chat's scratch folder is not a project.
        const folders = (await this.sessions.folders()).map((cwd) => ({ cwd, base: gitq.worktreeBase(cwd) }));
        const found = await Promise.all(folders.map(({ cwd, base }) => check(base ?? cwd)));
        for (const [i, { cwd, base }] of folders.entries()) {
          const project = found[i];
          if (!project) continue;
          if (!byPath.has(project.path)) byPath.set(project.path, project);
          if (base) {
            const set = worktrees.get(project.path) ?? new Set();
            set.add(collapse(expand(cwd)));
            worktrees.set(project.path, set);
          }
        }
        return {
          projects: [...byPath.values()]
            .map((x) => (worktrees.has(x.path) ? { ...x, worktrees: [...worktrees.get(x.path)] } : x))
            .sort((a, b) => a.title.localeCompare(b.title)),
        };
      }

      case M.PROJECT_SAVE: {
        const project = await fsApi.project(p.path);
        const title = String(p.title ?? '').trim();
        if (title) project.title = title;
        return { project: saveProject(project) };
      }

      case M.PROJECT_REMOVE: {
        const path = fsApi.projectPath(p.path);
        for (const s of await this.sessions.list()) {
          if (s.engine === 'shell' || !s.cwd) continue;
          let cwd = collapse(expand(s.cwd));
          try { cwd = (await fsApi.project(s.cwd)).path; } catch {}
          if (cwd === path) throw new Error('delete or move this project’s threads before removing it');
        }
        removeProject(path);
        return { ok: true };
      }

      case M.INTEGRATIONS_LIST: return listIntegrations(p);
      case M.INTEGRATIONS_MCP_ADD: return addMcp(p);
      case M.INTEGRATIONS_MCP_REMOVE: return removeMcp(p);
      case M.INTEGRATIONS_MCP_CONNECT: return connectMcp(p, this.sessions);
      case M.INTEGRATIONS_SKILLS_ADD: return addSkills(p);
      case M.INTEGRATIONS_SKILLS_REMOVE: return removeSkill(p);
      case M.INTEGRATIONS_PLUGINS_ADD: return changePlugin(p);
      case M.INTEGRATIONS_PLUGINS_REMOVE: return changePlugin(p, true);

      case M.CODEX_LOGIN: {
        const net = loadNetwork() ?? this.net;
        if (!caller || !net.devices?.[caller] || net.revoked?.[caller]) throw new Error('Sign in from a paired Helm device.');
        return codexLogin(await getProfiles(), caller, p);
      }

      case M.PROFILE_LIST: {
        // Asked for the list means somebody is looking at what this machine
        // can run - the one moment a stale answer is a wrong one. Discovery
        // is cheap enough to redo every few minutes; between those the saved
        // file answers.
        const found = p.refresh
          ? (await refreshProfiles()).profiles
          : await currentProfiles();
        // Offer only accounts that can sign in: a profile whose CLI says it is
        // signed out is left out until it isn't (auth.js).
        const profiles = await usableProfiles([...found, ...await this.localModelAccounts.sync(found, { fresh: !!p.refresh })], { refresh: !!p.refresh });
        // Each profile carries its account key and model prefs, so the app
        // groups aliases and renders the picker filter with no extra call.
        const cfg = loadSettings();
        return {
          profiles: profiles.map((x) => ({
            ...x, account: accountKey(x), prefs: modelPrefs(x, cfg), defaults: startPrefs(x, cfg),
          })),
          codexSignIns: codexSignIns(found, profiles),
          picker: pickerPrefs(cfg),
        };
      }

      case 'session.helper-offer': {
        this.#pairedCaller(caller);
        const { matchingCheckout, acceptsHelper, helperRoom } = await import('./helper-placement.js');
        const { machineStats } = await import('./machine-stats.js');
        const profile = (await currentProfiles()).find(a => a.id === p.profileId && a.engine === p.engine && !a.disabled);
        if (!profile || pickerPrefs().hidden.includes(accountKey(profile))) return null;
        const recent = readSnapshot().machines?.[this.id]?.sessions ?? [];
        const cwd = await matchingCheckout(p.project, [...listProjects().map(x => x.path), ...recent.map(x => x.cwd)]);
        if (!cwd) return null;
        const [agent] = await agentCatalog([profile], await authStatuses([profile]));
        if (!agent || !acceptsHelper({ ...agent, limits: this.sessions.limits.windows(profile) }, p)) return null;
        return { cwd, room: helperRoom(await machineStats()) };
      }

      case M.AGENT_LIST: {
        const found = p.refresh ? (await refreshProfiles()).profiles : await currentProfiles();
        const local = p.localModels === false ? [] : await this.localModelAccounts.sync(found, { fresh: !!p.refresh || p.localModels === true });
        const profiles = [...found, ...local];
        const statuses = await authStatuses(profiles, { refresh: !!p.refresh });
        this.cliAgents = markShown(await agentCatalog(profiles, statuses, { models: p.models !== false, credentials: true, reasons: authReasons(profiles) }),
          profiles, pickerPrefs().hidden);
        // The last limit readings, so helm delegate and helm spawn can move
        // work off an account that is out (balance.js). No new reading here.
        const limits = this.sessions.limits.report(profiles).accounts;
        for (const row of this.cliAgents) {
          const windows = limits.find((a) => a.aliases.includes(row.id))?.windows;
          if (windows?.length) row.limits = windows.map(({ label, used, resetsAt }) => ({ label, used, resetsAt }));
        }
        return { agents: this.cliAgents, ...(this.inputDelivery?.enabled ? { numberedDelivery: true } : {}) };
      }

      case M.PROFILE_DEFAULTS: {
        const profile = (await getProfiles()).find((x) => x.id === p.profileId);
        if (!profile) throw new Error(`unknown profile: ${p.profileId}`);
        if (p.scope === 'subagent') return { ok: true, subagentDefaults: saveSubagentPrefs(profile, p) };
        return { ok: true, defaults: saveStartPrefs(profile, p) };
      }

      case M.MODEL_LIST: {
        // A picker that saw `refreshing` asks once more and waits here,
        // rather than asking every second until the refresh ends.
        const profile = (await getProfiles()).find((x) => x.id === p.profileId);
        if (p.id) await this.sessions.refreshNativeSettings?.(p.id);
        const native = p.id ? this.sessions.get(p.id) : null;
        if (native?.nativeCli && !(native.nativeChat && native.engine === 'claude')) {
          let nativeEnv = null;
          if (native.nativePid) try { nativeEnv = readProcess(native.nativePid).env; } catch { /* exited */ }
          const account = nativeAccount(native, await getProfiles(), { env: nativeEnv });
          const engine = ENGINES[native.engine];
          const home = native.nativeHome ?? engine?.defaultHome;
          const hasModels = nativeModelChoices(native.engine);
          const catalog = hasModels ? await listModels(native.engine, home, nativeEnv ?? {}, null, { settled: p.settled === true }) : { models: [] };
          const prefs = account ? modelPrefs(account) : null;
          const filtered = applyModelPrefs(catalog, prefs, { all: !!p.all });
          const hasEffort = nativeEffortChoices(native.engine) && !!(catalog.efforts?.length || Object.keys(catalog.effortsByModel ?? {}).length);
          return { ...filtered, default: null, effort: null, defaultMode: null, modes: native.permissionControl === 'bash-guard' ? BASH_GUARD_MODES : [], speeds: [], speedByModel: {},
            ...(!hasEffort ? { efforts: [], effortsByModel: {} } : {}),
            // No "settings" chip: it only jumped to the CLI's own menu, which
            // the terminal button already shows.
            nativeControls: nativeControls(native.engine).filter(kind => kind !== 'settings' &&
              !(kind === 'model' && (filtered.models?.length || filtered.more?.length)) && !(kind === 'effort' && hasEffort)),
            favs: pickerPrefs().favs[native.engine] ?? [], recent: this.sessions.recentModels?.(native.engine) ?? [],
            ...(account ? { prefs, defaults: startPrefs(account), account: accountKey(account), profileId: account.id } : { defaults: {} }) };
        }
        if (native?.nativeChat && native.engine === 'claude') {
          const home = native.nativeHome ?? profile?.env?.CLAUDE_CONFIG_DIR ?? ENGINES.claude.defaultHome;
          const catalog = await listModels('claude', home, {}, null, { settled: p.settled === true });
          // The account this terminal runs as, for its favorites and the
          // defaults new chats start with - the same tray a Helm chat has.
          let nativeEnv = null;
          if (native.nativePid) try { nativeEnv = readProcess(native.nativePid).env; } catch { /* exited or unreadable */ }
          const account = nativeClaudeAccount({ ...native, nativeHome: home }, await getProfiles(), { env: nativeEnv });
          if (account) followNewModels(account, catalog);
          const prefs = account ? modelPrefs(account) : null;
          const filtered = applyModelPrefs(catalog, prefs, { all: !!p.all });
          // Account defaults are not evidence of the terminal's live settings:
          // the chips show what Claude reports, and `default`/`effort` stay
          // empty so they never stand in for it.
          return { ...filtered, default: null, effort: null, modes: modesFor('claude'), defaultMode: null,
            favs: pickerPrefs().favs.claude ?? [], recent: this.sessions.recentModels?.('claude') ?? [],
            ...(account ? { prefs, defaults: startPrefs(account), account: accountKey(account), profileId: account.id, ...modelWatch(account) } : { defaults: {} }) };
        }
        if (!profile) throw new Error(`unknown profile: ${p.profileId}`);
        const engine = ENGINES[profile.engine];
        const spec = materialize(profile);
        const catalog = localProfileCatalog(profile) ?? await listModels(
          profile.engine,
          spec.env?.[engine?.homeEnv] ?? engine?.defaultHome,
          spec.env,
          profile.wraps ? { cmd: spec.cmd, args: spec.args } : null,
          { settled: p.settled === true, launchCheck: this.inputDelivery?.enabled === true },
        );
        // A live agent reports the pickers it actually has - real display
        // names, the levels this session offers - which beats what the CLI
        // can print. The printed list is the fallback for a cold session.
        const live = p.id && !localProfileCatalog(profile) ? this.sessions.catalog(p.id) : null;
        // What the static list claims beyond the live picker is demoted, not
        // deleted: the printed catalogue names rows `set_config_option` then
        // refuses (devin's `models list` shows ~600 uids; the session accepts
        // ~100 plus fuzzy spellings), so they are no longer offered as
        // first-class choices but stay reachable through `more`. `all` keeps
        // the union - the settings editor manages approvals against
        // everything the CLI knows.
        const { models, extra } = mergeLiveModelCatalog(catalog, live, { all: !!p.all });
        // Whether the composer offers a clip at all. A running agent's own
        // answer beats the catalogue's guess: opencode's models.dev entry
        // says what the provider can do, `initialize` says what this agent
        // will actually accept, and only the second one can be right.
        const liveImages = p.id ? this.sessions.acceptsImages(p.id) : null;
        if (liveImages !== null) {
          models.images = liveImages;
          models.imagesByModel = {};
        }
        // The account's approved list trims the picker; `all` skips that for
        // the settings editor, which needs everything to pick from.
        // A model the catalogue just gained joins this account (settings.js).
        followNewModels(profile, catalog);
        const prefs = modelPrefs(profile);
        // `models` is the cached catalogue object - copy before folding in
        // prefs/extras so the cache never carries one session's answer.
        let filtered = applyModelPrefs({ ...models }, prefs, { all: !!p.all });
        if (extra.length) filtered.more = [...(filtered.more ?? []), ...extra.filter(id => id !== prefs?.default)];
        // Models behind a refused sign-in go last; the settings editor still sees all.
        if (!p.all) filtered = setAsideSignedOut(filtered);
        // A stored default the running agent refuses must not read as the
        // session's model.
        if (live?.models?.length && filtered.default && !live.models.includes(filtered.default)) {
          filtered.default = live.current ?? filtered.default;
        }
        // The permission modes this engine offers, so the app never has to know the flags.
        // Starred models and the start defaults ride along, so the in-chat
        // picker can show and change both without a second round trip.
        return {
          ...filtered, prefs, modes: engine?.driver ? live?.modes ?? modesFor(profile.engine) : [], defaultMode: defaultMode(profile.engine),
          favs: pickerPrefs().favs[profile.engine] ?? [], recent: this.sessions.recentModels?.(profile.engine) ?? [], defaults: startPrefs(profile), subagentDefaults: subagentPrefs(profile), account: accountKey(profile),
          ...modelWatch(profile),
        };
      }

      case M.CONTEXT_LIMIT: return contextLimit(await getProfiles(), p);

      case M.PICKER_PREFS: return { ok: true, picker: savePickerPrefs(p) };

      case M.MODEL_PREFS: {
        const profile = (await getProfiles()).find((x) => x.id === p.profileId);
        if (!profile) throw new Error(`unknown profile: ${p.profileId}`);
        return { ok: true, prefs: saveModelPrefs(profile, { default: p.default, approved: p.approved, auto: p.auto, keepApproved: p.keepApproved === true, base: p.base }), ...modelWatch(profile) };
      }

      case M.MODEL_NEWS: {
        const profile = (await getProfiles()).find((x) => x.id === p.profileId);
        if (!profile) throw new Error(`unknown profile: ${p.profileId}`);
        dismissModelNews(profile);
        return { ok: true };
      }

      case M.SESSION_LIST: {
        // Not awaited: one machine that is off held back every helper on this
        // one. A state that changed goes out as the chat's own update.
        if (p.parentId) void this.sessions.reconcileRemoteHelpers(p.parentId);
        const one = p.includeDelegations === true && !p.parentId && !p.projects && FULL_ID.test(p.find) ? this.sessions.listOne(p.find) : null;
        let sessions = one ?? await this.sessions.list({ parentId: p.parentId, includeDelegations: p.includeDelegations === true, includeDetected: p.includeDetected === true, nested: p.nested === true });
        // `helm thread <id>` and the like look for one chat on every machine.
        // The whole list with every helper was megabytes on a slow link.
        if (typeof p.find === 'string' && p.find) sessions = sessions.filter((s) => sessionMatches(s, p.find));
        // A Codex chat's commands name only its thread (codex-caller.js).
        if (typeof p.thread === 'string' && p.thread) sessions = sessions.filter((s) => s.engineSessionId === p.thread);
        if (p.projects !== true) return { ...this.#listReply(sessions, p.have, { first: Number(p.first) || 0, moves: p.moves === true }),
          ...(p.find && this.inputDelivery?.enabled ? { numberedDelivery: true } : {}) };
        // `helm pickup` from another machine: which project each chat's
        // folder holds, worked out here where the folder is.
        const dirs = sessions.flatMap((s) => [s.cwd, s.delegation?.worktree?.repo]);
        return { sessions, projects: await projectKeysFor(dirs) };
      }
      case 'session.coworkers':
        if (p.files !== undefined) this.agentMessages.address(p.id, p.callerThreadId);
        return this.sessions.coworkers(p.id, p);
      case 'session.agent-address': return { address: this.agentMessages.address(p.id, p.callerThreadId) };
      case 'session.agent-messages': return this.agentMessages.list(p.id, p);
      case 'session.agent-send':
        await this.sessionRecovery;
        return this.agentMessages.send(p);
      case 'session.agent-receive':
        await this.sessionRecovery;
        if (!(loadNetwork() ?? this.net).machines?.[caller]) throw new Error('Agent messages must come from a paired machine.');
        return this.agentMessages.receive(p.message, caller, p.legacyDelivery === true);
      case 'session.agent-receipts':
        return this.agentMessages.receipts(p.batch, this.#pairedCaller(caller));
      case 'session.agent-receipt':
        return this.agentMessages.receiveReceipt(p, this.#pairedCaller(caller));
      // Only the keeper starts a hidden helper; one asked for from outside is
      // always a card in its chat, where the owner can see it. A helper with
      // no chat had no card and no one to read its result.
      case 'keys.delegate':
      case M.SESSION_DELEGATE: {
        const { keyPermit, ...request } = p;
        p = request;
        if (method === 'keys.delegate') {
          this.#pairedCaller(caller);
          if (!validToken(keyPermit)) throw new Error('This helper needs a shared key grant.');
          p.keyPermit = keyPermit;
        }
        // Another machine's chat asks for a helper here. The asking machine
        // is the one the network says sent it, never one named in the request.
        if (p?.parentMachine !== undefined) {
          const remoteParent = this.#remoteParent(p, caller);
          const { id: _id, machine: _machine, parent: _parent, parentMachine: _pm, ...ask } = p;
          return this.sessions.delegate({ ...ask, keySource: caller, remoteParent, hidden: false, tour: false });
        }
        if (!p?.id) throw new Error('A helper needs the chat that starts it. To start work on another machine, use helm spawn.');
        if (p.machine && p.machine !== this.id) return this.#delegateAway(p);
        if (p.heavy && !p.machine && !p.keyPermit && !p.cwd && caller === this.id) {
          const reply = await this.#heavyHelper(p);
          if (reply) return reply;
        }
        const { machine: _machine, ...ask } = p;
        return this.sessions.delegate({ ...ask, keySource: caller, hidden: false, tour: false });
      }
      case M.SESSION_HELPER_STATE:
        await this.sessionRecovery;
        return this.sessions.remoteHelperState(this.#pairedCaller(caller), p);
      case M.SESSION_HELPER_RESULT:
        await this.sessionRecovery;
        return this.sessions.remoteHelperResult(this.#pairedCaller(caller), p);
      case M.SESSION_DELEGATION_RESULT: {
        await this.sessionRecovery;
        if (p.parentMachine !== undefined) {
          // The parent's machine reads for its chat. Helper replies wait
          // there, so none are collected here.
          if (p.parentMachine !== this.#pairedCaller(caller)) throw new Error('Only the chat\'s own machine can read this helper.');
          return this.sessions.delegationResult(p.id, p);
        }
        const away = this.sessions.remoteHelper(p.id, { parentId: p.parentId });
        if (away) return this.#remoteResult(p, away);
        const result = this.sessions.delegationResult(p.id, p);
        // Polls that are not returned to the CLI must not consume replies.
        if (result.complete || result.status === 'blocked') {
          const messages = await this.agentMessages.collectResult(p);
          if (messages.length) result.messages = messages;
        }
        return result;
      }
      case M.SESSION_DELEGATION_MESSAGE: return this.sessions.messageDelegation(p.parentId, p.id, p.data);
      case M.SESSION_NATIVE_AGENT: return this.sessions.nativeAgent(p.id, p.agentId, { full: p.full === true, limit: p.limit });
      case M.SESSION_NATIVE_MESSAGE: return this.sessions.messageNative(p.id, p.agentId, p.data);
      case 'keys.start':
      case M.SESSION_START: {
        if (p.brain) throw new Error('Use brain.open to start the single Helm brain on the VM.');
        const { originHandoffId: _originHandoffId, delegation: _delegation, reservedSessionId: _reservedSessionId, launchNotice: _launchNotice, keyPermit, keySource: _keySource, attach, ...start } = p;
        if (method === 'keys.start') {
          start.keySource = this.#pairedCaller(caller);
          if (!validToken(keyPermit)) throw new Error('This chat needs a shared key grant.');
          start.keyPermit = keyPermit;
        }
        await this.sessionRecovery;
        this.startReceipts ??= new StartReceipts(this.sessions);
        const session = await this.startReceipts.start({ ...start, quick: start.quick === true, size: attach ?? null }, caller);
        // A new terminal's first screen comes back with it, so the app can
        // draw it without a second trip - a whole second over a slow link.
        // Its output is pushed only from this view on, so nothing is missed
        // and nothing is drawn twice.
        const first = attach && session.pty
          ? await this.sessions.attach(session.id, { cols: attach.cols, rows: attach.rows, watcher: attach.watcher }).catch(() => null)
          : null;
        return { session, ...(first ? { attach: { text: first.text, position: first.position, pty: true } } : {}),
          ...(this.inputDelivery?.enabled ? { numberedDelivery: true } : {}) };
      }
      case M.SESSION_START_REPLACE:
        this.startReceipts ??= new StartReceipts(this.sessions);
        return this.startReceipts.replace(p.startId, p.replacementId, caller);
      case M.SESSION_LINK:    return this.sessions.linkChild(p.id, p.child);
      // Attaching starts a push stream of the screen (E.SESSION_DATA); the
      // reply carries the current screen so the viewer has something at once.
      case M.SESSION_ATTACH:  return this.sessions.attach(p.id, {
        lines: p.lines ?? 400, ansi: p.ansi ?? true, cols: p.cols, rows: p.rows,
        renew: p.renew === true, watcher: p.watcher,
      });
      case M.SESSION_CONNECT: return { session: await this.sessions.connect(p.id),
        ...(this.inputDelivery?.enabled ? { numberedDelivery: true } : {}) };
      case M.SESSION_DETACH:  return this.sessions.detach(p.id, p.watcher);
      case M.SESSION_RESIZE:  return this.sessions.resize(p.id, p.cols, p.rows);
      case 'session.action-status':
        await this.sessionRecovery;
        if (p.kind === 'input') {
          this.inputDelivery ??= new MachineInputDelivery(this.sessions);
          return p.check === true ? this.inputDelivery.check(p.actionId, caller, p.id) : this.inputDelivery.status(p.actionId, caller, p.id);
        }
        if (p.kind === 'native') {
          this.nativeMessageDelivery ??= new NativeMessageDelivery(this.sessions);
          return this.nativeMessageDelivery.status(p.actionId, caller, { check: p.check === true });
        }
        this.actionDelivery ??= new ActionDelivery(this.sessions);
        return this.actionDelivery.status(p.actionId, caller);
      case 'session.answer-deliver':
        await this.sessionRecovery;
        this.actionDelivery ??= new ActionDelivery(this.sessions);
        return this.actionDelivery.deliver(p, caller);
      case 'session.native-message-deliver':
        await this.sessionRecovery;
        this.nativeMessageDelivery ??= new NativeMessageDelivery(this.sessions);
        return this.nativeMessageDelivery.deliver(p, caller);
      case M.SESSION_DELIVER:
        await this.sessionRecovery;
        this.inputDelivery ??= new MachineInputDelivery(this.sessions);
        return this.inputDelivery.deliver({ ...fillPhotos(p, (id, ref) => this.sessions.events.attachment(id, ref)), machine: this.#sentFrom(p, caller) }, caller);
      case M.SESSION_PHOTO_PUT: return this.sessions.putPhoto(p.id, p);
      case M.SESSION_INPUT:   return this.sessions.input(p.id, p.data, { raw: p.raw, attachments: p.attachments, delivery: p.delivery, references: p.references, machine: this.#sentFrom(p, caller) });
      case M.SESSION_KEYS:    await this.sessions.keys(p.id, p.keys); return { ok: true };
      case M.SESSION_MESSAGES: return this.sessions.messages(p.id, { limit: p.limit, pageBytes: p.pageBytes, known: typeof p.known === 'string' ? p.known : null, photos: p.photos !== 'later' });
      case M.SESSION_KILL:    return this.sessions.kill(p.id);
      case M.SESSION_DISCARD_EMPTY: return this.sessions.discardEmpty(p.id);
      case M.SESSION_TITLE:   return this.sessions.rename(p.id, p.title);
      case M.SESSION_ARCHIVE: return this.sessions.archive(p.id, p.archived !== false);
      case M.SESSION_PIN:     return this.sessions.pin(p.id, p.pinned !== false);
      case M.SESSION_FOLDER:  return this.sessions.changeFolder(p.id, p.cwd, { all: p.all !== false, sketch: p.sketch === true, name: p.name });
      case M.SESSION_DISMISS_CHILD_FAILURES: return this.sessions.dismissChildFailures(p.id);
      case M.SESSION_SEEN:    return this.sessions.markSeen(p.id);
      case M.SESSION_FORK: return { session: await this.sessions.fork(p.id, p.turnId) };
      case M.SESSION_REWIND: return this.sessions.rewind(p.id, p.turnId, { restoreFiles: p.restoreFiles });
      case M.SESSION_REWIND_CHECK: return this.sessions.rewindCheck(p.id, p.turnId);

      // Headless agent sessions.
      case M.SESSION_CANVAS: return this.sessions.openCanvas(p.id, p);
      case M.SESSION_CANVAS_CLOSED: return this.sessions.closeCanvas(p.id, p.requestId);
      case M.SESSION_RENDER: return this.sessions.renderVisual(p.id, p);
      case M.SESSION_RENDER_FILE: return this.sessions.uploadVisualFile(p.id, p);
      case M.SESSION_PHOTO: return this.sessions.photo(p.id, p.ref);
      case M.SESSION_VISUAL: return this.sessions.readVisual(p.id, p.ref, p.file === true ? 'file' : p.page, p.file === true ? p.offset : undefined);
      case M.SESSION_EVENTS: {
        // A page read before anyone opens the chat must never import one.
        if (p.ahead !== true) await this.sessions.prepareHistory(p.id);
        // The app's chat view reads only the status. A chat with many helpers
        // sent more about them than about its messages.
        const page = await this.sessions.history(p.id, {
          since: p.since ?? 0, limit: p.limit ?? 500, tail: p.tail ?? 0, before: p.before ?? 0, pageBytes: p.pageBytes ?? 0,
          deferOutput: p.deferOutput === true, background: true, photos: p.photos !== 'later',
          have: p.tail > 0 && p.have && typeof p.have === 'object' ? p.have : null,
        });
        return p.lean === true ? { ...page, session: { id: page.session?.id, status: page.session?.status } } : page;
      }
      // A view owns its lease. Refreshing or closing one tab cannot cancel
      // another device's stream, even when both use the same login.
      case M.SESSION_WATCH:
      case M.SESSION_UNWATCH: {
        if (p.watchId != null && (typeof p.watchId !== 'string' || !p.watchId || p.watchId.length > 128)) {
          throw new Error('invalid session watch ID');
        }
        const watcher = JSON.stringify([caller ?? 'legacy', p.watchId ?? 'legacy']);
        return method === M.SESSION_WATCH ? this.sessions.watch(p.id, watcher, { photos: p.photos === true }) : this.sessions.unwatch(p.id, watcher);
      }
      case M.SESSION_ANSWER:  return this.sessions.answer(p.id, p.requestId, p.decision ?? {});
      case M.SESSION_INTERRUPT: return this.sessions.interrupt(p.id);
      case M.SESSION_STOP_COMMAND: return this.sessions.stopCommand(p.id, p.commandId);
      case M.SESSION_DEQUEUE:  return this.sessions.dequeue(p.id, p.turnId);
      case M.SESSION_SEND_NOW: return this.sessions.sendNow(p.id, p.turnId);
      case M.SESSION_QUEUE_EDIT: return this.sessions.editQueued(p.id, p.turnId, p.text, p.attachments);
      case M.SESSION_QUEUE_REORDER: return this.sessions.reorderQueue(p.id, p.turnIds);
      case M.SESSION_RECOVERY_ACTION: return this.sessions.recoveryAction(p.id, p.recovery, p.action, p.clone, p.updatedAt);
      case M.SESSION_RECOVER: return this.sessions.recover(p.id, { recoveryAt: p.recoveryAt, reconnect: p.reconnect === true });
      case M.SESSION_SIGN_IN:
        return { session: await this.sessions.signIn(p.profileId) };
      case M.SESSION_AUTO_RESUME: return this.sessions.setAutoResumeLimited(p.id, p.on);
      case M.SCHEDULE_LIST:
      case M.SCHEDULE_SAVE:
      case M.SCHEDULE_DELETE:
      case M.SCHEDULE_RUN:
        if (!this.schedules) throw new Error('Schedules could not load on this machine.');
        if (method === M.SCHEDULE_LIST) return this.schedules.list(p.sessionId, p.includeLinks !== false);
        if (method === M.SCHEDULE_SAVE) return this.schedules.save(p);
        if (method === M.SCHEDULE_DELETE) return this.schedules.remove(p.id);
        return this.schedules.run(p.id);
      // The tool registry: this machine's named commands (helm tools).
      case M.DOT_CHAT: {
        const chat = this.sessions.get(p.id);
        if (p.action === 'send') return this.dot.add({ tag: p.tag, text: p.text, title: chat.title || chat.name, chat: p.id });
        if (p.action === 'read') return this.dot.read({ tag: p.tag, chat: p.id, take: true });
        throw new Error('Invalid Dot request.');
      }
      case M.DOT_INBOX: return dotInbox((this.tools ??= new Tools()).get('dot-task'), p).then(result => {
        if (p.action === 'send') this.dot.add({ tag: p.id.slice(0, 6), text: p.text, title: 'The owner, from the Helm app', task: p.id });
        else for (const m of result.messages) if (m.reply === null) m.delivery = this.dot.stateOf(m.id);
        return result;
      });
      case M.TOOL_LIST: return (this.tools ??= new Tools()).dispatchList({ seen: p.seen === true });
      case M.TOOL_SAVE: return (this.tools ??= new Tools()).save(p);
      case M.TOOL_REMOVE: return (this.tools ??= new Tools()).remove(String(p.name ?? ''));
      case M.SESSION_NOTIFY:   return this.sessions.setNotifyDone(p.id, p.on !== false);
      case M.SESSION_CONTROL: return this.sessions.control(p.id, p.kind);
      case M.SESSION_MODE:    return this.sessions.setMode(p.id, p.mode);
      case M.SESSION_MODEL:   return this.sessions.setModel(p.id, p.model, { pick: p.pick === true, ask: p.ask === true });
      case M.SESSION_EFFORT:  return this.sessions.setEffort(p.id, p.effort);
      case M.SESSION_SPEED:   return this.sessions.setSpeed(p.id, p.speed);

      // Past transcripts from each CLI's own store. Off by default: scanning
      // them is only worth it when you actually want to reopen an old chat.
      case M.SESSION_INVENTORY: {
        // What the owner archived or dismissed applies here too: these rows
        // are the ones most worth getting rid of, since a machine's CLIs
        // remember every session ever run on it.
        const marks = this.sessions.marks();
        const recent = [];
        for (const x of await inventory(await currentProfiles(), { limit: Infinity })) {
          if (this.sessions.isDelegatedConversation(x.engine, x.id) || scratchFolder(x.cwd)) continue;
          const mark = marks[`found:${x.engine}:${x.id}`];
          if (mark === 'removed') continue;
          // Transcript paths are machine-private. The app only needs the
          // ownership signal; opening the row asks Sessions to resolve the
          // path again on the machine.
          const { transcript, writerPid, ...publicRow } = x;
          recent.push(mark === 'archived' ? { ...publicRow, archived: true } : publicRow);
        }
        return inventoryPage(recent, { limit: p.limit, query: p.query });
      }

      // What `/` offers in this session: helm's own actions plus whatever
      // commands the owner has written for this engine, in this directory.
      case M.SESSION_COMMANDS: {
        const s2 = this.sessions.get(p.id);
        const profile = (await getProfiles()).find((x) => x.id === s2.profileId);
        const engine = ENGINES[s2.engine];
        const available = await this.sessions.commands(p.id);
        return {
          commands: listCommands({
            engine: s2.engine,
            cwd: s2.cwd,
            home: s2.nativeHome ?? profile?.env?.[engine?.homeEnv] ?? engine?.defaultHome,
            available,
            native: !!s2.nativeCli || !!s2.nativeChat,
          }),
        };
      }

      // ----------------------------------------------------------- brain
      case M.BRAIN_DIGEST:    return { name: this.name, projects: listProjects(), ...(await this.sessions.digest()) };

      case M.BRAIN_SNAPSHOT: {
        // `cached` serves the picture this machine already had - the app uses
        // it to draw an offline machine's last-known threads without waiting
        // for a refresh that only proves the machine is still down. Those
        // callers read only the snapshot: each open app asks once a minute
        // while a machine is down, and the text was 50 KB of every 265 KB.
        // A device names the machines it cannot reach and the copy it holds.
        if (p.cached) return p.machines || p.have ? snapshotReply(readSnapshot(), p) : { snapshot: readSnapshot() };
        const snap = await this.refreshSnapshot();
        return { text: render(snap, { roster: this.rosterState(snap) }), snapshot: snap };
      }

      case M.BRAIN_OPEN: {
        const net = loadNetwork() ?? this.net;
        const home = brainHost(net.machines);
        if (!home) throw new Error('The Helm brain needs a VM in the network. Designate one with `helm redesignate <machine> vm`.');
        if (home.id !== this.id) {
          const result = await hubRpc(net, home.id, M.BRAIN_OPEN, p, { timeout: 60_000 });
          return { ...result, envId: home.id };
        }
        // Two devices can tap Start at once. Both join one creation.
        if (this.#brainOpening) await this.#brainOpening;
        const opening = this.openNetworkBrain(p);
        this.#brainOpening = opening;
        try { return await opening; }
        finally { if (this.#brainOpening === opening) this.#brainOpening = null; }
      }

      // Picking up a conversation the CLI recorded on its own. The protocol
      // has had a name for this since the beginning and nothing behind it.
      case M.SESSION_RESUME:
        return { session: wire(await this.sessions.resumeExternal(p)) };

      case M.SESSION_TAKEOVER:
        return p.cancel ? this.sessions.cancelTakeOver(p.id) : this.sessions.takeOver(p.id);

      // The device records; the machine holding the key does the rest, so no
      // phone ever has to be trusted with one.
      case M.VOICE_TRANSCRIBE: return transcribe({ audio: p.audio, mime: p.mime, prompt: p.prompt });
      case M.VOICE_DIRECT: return directVoice();
      case M.VOICE_KEY: return setGroqKey(p.key);

      // Nothing to compute: the answer is the round trip itself.
      /**
       * What this machine's agents have spent.
       *
       * Read from each CLI's own records rather than from helm's event log,
       * which is trimmed to the last couple of thousand events - a long thread
       * would otherwise start forgetting what its early turns cost. Answered
       * pre-aggregated: the phone asking may be three network hops away.
       *
       * Every answer is also pushed to the hubs we are attached to, so a hub
       * holding the rollup can keep answering for us after we go to sleep -
       * the same trick digest's snapshot.json plays for the brain.
       */
      case M.USAGE_LIMITS:
        return this.sessions.accountLimits(await currentProfiles());

      case M.USAGE_REPORT: {
        const rollup = await this.#usageRollup(!!p.rebuild);
        this.#shareUsage(rollup);
        return foldBuckets(rollup.buckets, {
          prices: p.prices,
          model: typeof p.model === 'string' ? p.model : null,
          since: p.since ?? null,
          until: p.until ?? null,
          tz: Number(p.tz) || 0,
          by: Array.isArray(p.by) && p.by.length ? p.by : ['engine', 'model'],
          accounts: rollup.accounts,
          scan: rollup.scan,
        });
      }

      // What the agents did, from this machine's own history. One reader at a
      // time: each saves how far it got for the next.
      case M.USAGE_WORK: {
        const day = (d) => /^\d{4}-\d\d-\d\d$/.test(d) ? d : null;
        const options = { since: day(p.since), until: day(p.until), tz: Number(p.tz) || 0 };
        const next = () => workReport(join(HELM_DIR, 'history'), join(HELM_DIR, 'usage-work.json'), options);
        return this.working = (this.working ?? Promise.resolve()).then(next, next);
      }

      // The rollup itself, un-folded. What a hub stores for us; the app only
      // ever asks for a folded report.
      case M.USAGE_BUCKETS:
        return this.#usageRollup(!!p.rebuild);

      case M.CODE_KEY: {
        // Proving the code key is for machines: a handoff's whole chain of
        // custody is machine-to-machine, and a device holds no key anyone
        // would encrypt a workspace to. Missing or revoked callers get the
        // same refusal as devices.
        const net = loadNetwork() ?? this.net;
        if (!caller || !net.machines?.[caller] || net.revoked?.[caller]) {
          throw new Error('code.key is answered for machines of this network only');
        }
        return answerCodeKeyProof(p);
      }
      case M.HANDOFF_ACCEPT:
        return this.handoffs.accept(p, caller);
      case M.SEND_PLAN: return this.sendEngine.plan(p, caller);
      case M.SEND_START: return this.sendEngine.start(p, caller);
      case M.SEND_STATUS: return this.sendEngine.status(p, caller);
      case M.SEND_LIST: return this.sendEngine.list(p, caller);
      case M.SEND_CANCEL: return this.sendEngine.cancel(p, caller);
      case M.SEND_RETRY: return this.sendEngine.retry(p, caller);
      case M.SEND_RECEIPT:
      case M.SEND_CHANGES: {
        const net = loadNetwork() ?? this.net;
        if (!net.machines?.[caller] || net.revoked?.[caller]) throw new Error('send receipts are for current source machines only');
        if (method === M.SEND_CHANGES) return this.copyReceiver.sendReceiver.changes(p, caller);
        return this.copyReceiver.sendReceiver.status(p.jobId, caller);
      }
      case M.TASK_SEND:
        if (p.keyPermit !== undefined && (!validToken(p.keyPermit) || caller !== this.id)) {
          throw new Error('This task needs a shared key grant from this machine.');
        }
        return this.taskTransfers.send(p, caller);
      case M.TASK_COLLECT:
        return this.handoffs.collect(p.handoffId, caller);
      case M.TASK_RETURNED:
        return this.handoffs.returned(p, caller);
      case M.TASK_STATUS:
        return this.taskTransfers.status(p, caller);
      case M.CHAT_MOVE:
        return this.chatMoves.move(p, caller);
      case M.CHAT_MOVE_STATUS:
        return this.chatMoves.status(p, caller);
      case M.CHAT_ADOPT:
        return this.chatMoves.adopt(p, caller);
      case M.TASK_RETRY_RETURN:
        return this.taskTransfers.retryReturn(p, caller);
      case M.HANDOFF_STATUS:
        return this.handoffs.status(p.handoffId, caller);
      case M.TRANSFER_RECEIVE:
        return this.transfers.receive(p, caller);
      case M.TRANSFER_PREVIEW:
        return this.transfers.preview(p, caller);
      case M.TRANSFER_INVITE:
        return this.transfers.invite(p, caller);
      case M.TRANSFER_SEND:
        return this.transfers.send(p, caller);
      case M.TRANSFER_VERIFY:
        return this.transfers.verify(p, caller);
      case M.TRANSFER_ACCEPT:
        return this.transfers.accept(p, caller);

      case M.PING:            return { t: Date.now() };
      case M.MACHINE_STATS:   return (await import('./machine-stats.js')).machineStats();
      case M.NET_ROUTES:      return this.routes();

      case M.SSH_INFO:        return sshInfo();

      default:
        throw Object.assign(new Error(`unknown method: ${method}`), {
          code: 'unknown_method',
        });
    }
  }
}
