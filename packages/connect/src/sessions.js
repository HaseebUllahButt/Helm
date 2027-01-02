import { mergeUsageLimits } from './usage-recovery.js';
import { reportedMode } from './native-settings.js';
import { BASH_GUARD_MODES } from './pi-settings.js';
import { nativeAccount } from './native-account.js';
import { nativeCommands, nativeSettingCommand } from './native-controls.js';
import { readFileSync, writeFileSync, renameSync, existsSync, mkdirSync, rmdirSync, rmSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { HELM_DIR, HOME, expand, quickDir, isQuickDir } from './paths.js';
import { Checkpoints } from './checkpoints/store.js';
import { getProfiles, loadProfiles, materialize } from './profiles.js';
import { nativeActive } from './native-subagents.js';
import { nonAgentClaudeTask, claudeServiceTasks, staleAgentCards } from './claude-tasks.js';
import { ENGINES, conversationKey } from './engines.js';
import { digestLine, hasDigestLine, localDigest, pathWithShim } from './brain.js';
import { breather } from './breather.js';
import { forWire } from './events.js';
import { optionArgs, peekModels, listModels, followNewModels } from './models.js';
import { modelPrefs, startPrefs, saveModelPrefs, accountKey, pickerPrefs } from './settings.js';
import { EventLog } from './events.js';
import { nativeCodexSocket } from './drivers/codex.js';
import { defaultMode, modeFromAuto, modesFor, outsideMode, outsideModeError } from './modes.js';
import { ModeFooter, MODE_FROM_LABEL } from './native-mode.js';
import { TerminalHost, NativeHosts, PROC_SOCKET_PATH, NATIVE_SOCKET_PATH, watchTerminalMemory } from './terminals.js';
import { inventory, scratchFolder } from './inventory.js';
import { watchSessionChanges } from './session-changes.js';
import { opencodeDbs } from './cli-subagents.js';
import { opencodeServiceSessions } from './opencode-service.js';
import { claudeLiveSessions, claudeLiveStatus, descendsFrom, dedupeNativeConversations } from './external-process.js';
import { readProcess } from './takeover.js';
import { startHookServer } from './claude-hooks.js';
import { gitBranch, worktreeHome } from './git-head.js';
import { sameJson, traceJson } from './json-same.js';
import { AccountLimits } from './account-limits.js';
import { CLAUDE_NATIVE_COMMANDS } from './commands.js';
import { canvasPath } from './git.js';
import { validateVisual, imageMime, MAX_ORIGINAL_BYTES, MAX_PDF_FILE_BYTES, FILE_PIECE_BYTES } from './visual.js';
import { DeliveryState } from './delivery-state.js';
import { DRIVERS, pendingSummary, wire } from './session-wire.js';
import { acceptImages, driverTakesImages } from './session-attachments.js';
import { missingClaudeConversation, parentLink } from './session-text.js';
import { SessionTitles } from './session-titles.js';
import { SessionRewind } from './session-rewind.js';
import { SessionSubagents } from './session-subagents.js';
import { SessionDelegation } from './session-delegation.js';
import { readCodexHelperHistory } from './delegation.js';
import { SessionViewers } from './session-viewers.js';
import { LimitRecovery } from './session-limits.js';
import { SessionResume } from './session-resume.js';
import { ExternalSessions } from './session-external.js';
import { NativeSessions } from './session-native.js';
import { DriverEvents } from './session-driver-events.js';
import { SessionDelivery } from './session-delivery.js';
import { SessionWorktrees } from './session-worktrees.js';
import { SessionFolders } from './session-folders.js';
import { realFolder } from './chat-folder.js';
import { runSetup } from './chat-worktree.js';
import { projectKeysFor } from './project-key.js';
import { authStatuses } from './auth.js';
import { checkChatFolder, launchAccount, launchLimitReached, launchModel } from './session-launch.js';
import { messages as readTranscript, savedChatTranscript } from './transcript.js';
import { hostedProcId } from './hosted-process.js';
import { ChatListFile } from './chat-list-file.js';

export { DRIVERS, wire } from './session-wire.js';
export { driverTakesImages, acceptAttachments, saveUploads, acceptImages } from './session-attachments.js';
export { transcriptEvents } from './session-transcript-events.js';
export { priceTurn } from './session-driver-events.js';

const INDEX_FILE = join(HELM_DIR, 'sessions.json');
const waitingForFolder = s => s.queuePaused && s.recovery?.kind === 'error'
  && (s.recovery.errorCode === 'chat_folder_missing'
    || /cannot find the chat folder|could not rebuild this chat.s worktree/i.test(s.recovery.message));
/**
 * Changes to the index are written at most this often. The file is a couple
 * of megabytes on a busy machine and took ~15 ms to write, and it was written
 * on every status change, turn end and setting, so a burst of them held the
 * daemon for whole frames. stop(), process exit and any reader in this
 * process (a second Sessions loading the file) flush first; a step that must
 * be on disk before its next move calls flush() itself.
 */
const SAVE_DELAY_MS = 250;
/** How old Codex's own word on its open chats may be before a list waits for a new one. */
const CODEX_CHECK_MS = 90_000;
/** How long a list waits for that new one otherwise: with 54 chats open, a healthy Codex takes 40 to 95 ms. */
const CODEX_WAIT_MS = 150;
/** How often the chats followed from other programs get a look through the whole history. */
const FOLLOWED_SCAN_MS = 5 * 60_000;
/** Writes waiting for their timer, across every Sessions in this process. */
const pendingSaves = new Set();
/** Put every waiting index write on disk now. */
export function flushSessionIndex() {
  for (const flush of [...pendingSaves]) flush();
}
process.on('exit', flushSessionIndex);
// A headless agent that has been idle this long is closed; the next message
// resumes the same conversation, so nothing is lost but the warm process.
const IDLE_REAP_MS = 30 * 60_000;
const DELEGATION_IDLE_MS = 30_000;
/** How long Helm looks for the end of a sign-in it opened. */
const SIGN_IN_WAIT_MS = 30 * 60_000;
/** How long a chat stays open before its agent wakes. Someone who only looks through chats wakes none. */
const WAKE_MS = 700;

/**
 * Keep archive and delete marks for chats found in a CLI's history.
 */
const EXTERNAL = /^found:/;
/** A look at a chat Helm did not start is forgotten after this long. */
const SEEN_KEEP_MS = 30 * 86_400_000;

const EXTERNAL_INFO_COMMANDS = [
  { name: 'status', description: 'Show chat settings and usage', source: 'helm' },
  { name: 'usage', description: 'Show saved text usage for this chat', source: 'helm' },
];

/**
 * The quick keys above the phone keyboard, as the bytes a terminal expects.
 */
const NAMED_KEYS = {
  Enter: '\r', Escape: '\x1b', Tab: '\t', Backspace: '\x7f', Space: ' ',
  Up: '\x1b[A', Down: '\x1b[B', Right: '\x1b[C', Left: '\x1b[D',
  Home: '\x1b[H', End: '\x1b[F', PageUp: '\x1b[5~', PageDown: '\x1b[6~',
};

const KEY_BYTES = (key) => {
  if (NAMED_KEYS[key]) return NAMED_KEYS[key];
  const ctrl = /^C-([a-z@[\]\\^_])$/i.exec(key);
  if (ctrl) return String.fromCharCode(ctrl[1].toLowerCase().charCodeAt(0) & 0x1f);
  return key;
};

/** Drivers run chats. The terminal host keeps shells and interactive CLIs alive across restarts. */
export class Sessions extends EventEmitter {
  // Session updates can arrive after archive from provider and recovery tasks.
  // Apply the same helper visibility rule as list() to every published update.
  emit(kind, ...args) {
    if (kind === 'session' && args[0]?.delegations) args[0] = { ...args[0], delegations: this.#delegation.visibleDelegations(args[0]) };
    // The log keeps a picture as a reference to its file. A live event sent
    // that way showed the owner's picture as removed on every open screen of
    // an older app. A newer one loads it by its number, so the phone that
    // sent a photo does not download it again.
    if (kind === 'event' && this.events?.hydrate && args[0]?.event?.attachments?.some((a) => a?.ref && !a.data)
      && !this.#viewers.loadPhotos(args[0].id)) {
      args[0] = { ...args[0], event: this.events.hydrate(args[0].id, args[0].event) };
    }
    return super.emit(kind, ...args);
  }
  #index = new Map();
  /** sessionId -> live driver */
  #drivers = new Map();
  checkpoints = new Checkpoints();
  /** sessionId -> reap timer */
  #reapers = new Map();
  #stopped = false;
  /** A resumed task waits for its previous process to finish releasing. */
  #retiring = new Map();
  /** external id -> 'archived' | 'removed', for rows helm does not own */
  #marks = new Map();
  /** When the owner last looked at a chat Helm did not start. */
  #seen = new Map();
  /** When a row was removed, so new activity in its CLI can bring it back. */
  #removedAt = new Map();
  #deliveryState = new DeliveryState();
  /** sessionId -> open command cards (turn.start with local: true). */
  #commandCards = new Map();

  constructor({ events = new EventLog(), makeDriver = null, launchAuth = makeDriver ? async () => new Map() : authStatuses,
    launchAuthWaitMs = 4_000,
    launchModels = makeDriver ? async () => null : listModels, findSavedHistory = makeDriver ? async () => ({}) : savedChatTranscript,
    log = () => {}, terminals = new TerminalHost(), procHost = null, nativeHost = null, nativeDiscovery = !process.env.HELM_NO_SERVICE, turnSettleMs = 1500, waiterGraceMs = 3000, delegationIdleMs = DELEGATION_IDLE_MS, reattachRetryMs = 90_000, reattachConcurrency = 4, nativeRetryMs = 2500 } = {}) {
    super();
    this.#makeParts();
    this.turnSettleMs = turnSettleMs;
    this.waiterGraceMs = waiterGraceMs;
    this.delegationIdleMs = delegationIdleMs;
    this.reattachRetryMs = reattachRetryMs;
    this.nativeRetryMs = nativeRetryMs;
    this.reattachConcurrency = reattachConcurrency;
    this.events = events;
    this.limits = new AccountLimits();
    this.log = log;
    this.nativeDiscovery = nativeDiscovery;
    this.makeDriver = makeDriver ?? ((engine, opts) => new DRIVERS[engine](opts));
    this.launchAuth = launchAuth;
    this.launchAuthWaitMs = launchAuthWaitMs;
    this.signInPollMs = 4_000;
    this.launchModels = launchModels;
    this.findSavedHistory = findSavedHistory;
    this.terminals = terminals;
    this.nativeTerminals = nativeHost ?? new NativeHosts();
    // Agent processes live on a second host behind a second socket, so this
    // feature does not wait on - or cost - whatever the pty host is holding.
    this.procs = procHost ?? new TerminalHost({ socketPath: PROC_SOCKET_PATH, unit: 'helm-procs' });
    this.#load();
    const recovered = this.checkpoints.recover(this.events, this.#index);
    // The journal moves on only once the index it describes is on disk.
    if (recovered.length) { this.#save(); this.flush(); this.checkpoints.finishRecovery(recovered); }
    this.#dropNonAgentTasks();
    // Old hook sockets died with the last daemon. A hook that asks again keeps
    // its card; any other is unanswerable here, and the terminal still asks.
    for (const s of this.#index.values()) if (s.nativeCli) {
      for (const pending of this.events.pending(s.id)) {
        if (!pending.reasks) this.events.append(s.id, { type: 'permission.resolved', requestId: pending.requestId });
      }
    }
    this.terminals.on('data', (d) => this.emit('data', d));
    this.terminals.on('exit', ({ id, code }) => {
      const s = this.#index.get(id);
      if (!s) return;
      this.emit('exit', { id, code });
      this.emit('session', { ...s, status: 'exited', alive: false });
    });
    // Read from the journal after the end: the terminal says the memory
    // guard stopped it (cgroup-scope.js).
    watchTerminalMemory();
    for (const host of [this.terminals, this.nativeTerminals]) {
      host.on?.('memory.stop', ({ id }) => this.emit('exit', { id, code: null, memory: true }));
    }
    // An agent process that dies while no driver holds it still leaves the
    // record: close what it left open so the session stops reading as busy.
    this.procs.on('proc.lost', ({ id }) => this.#resumer.procGone(id, { reason: 'Helm lost contact with the helper process.' }, true));
    this.procs.on('proc.exit', ({ id, ...exit }) => this.#resumer.procGone(id, exit));
    const footers = new Map();
    this.nativeTerminals.on('data', (d) => {
      this.inputDelivery?.activity(d.id);
      this.emit('data', d);
      const s = this.#index.get(d.id);
      if (!s?.nativeChat || s.engine !== 'claude') return;
      let footer = footers.get(d.id);
      if (!footer) footers.set(d.id, footer = new ModeFooter());
      footer.mark(); footer.feed(d.text);
      const mode = MODE_FROM_LABEL[footer.label()];
      if (mode) this.#natives.nativeSettings(s, { mode });
    });
    this.nativeTerminals.on('exit', ({ id }) => footers.delete(id));
    this.nativeTerminals.on('native.open', (s) => this.#natives.adoptNative(s));
    this.nativeTerminals.on('hello', () => {
      for (const s of this.nativeTerminals.nativeSessions()) this.#natives.adoptNative(s);
    });
    this.nativeTerminals.on('exit', ({ id, code }) => {
      const s = this.#index.get(id);
      if (!s?.nativeCli) return;
      this.inputDelivery?.processExited(id, 'The agent closed this terminal.');
      for (const [requestId, ask] of this.#natives.hookAsks) if (ask.id === id) {
        ask.reply(null);
        this.#natives.closeHookAsk(requestId);
      }
      // Its conversation lives on in the CLI's history list; a dead row
      // here would only be a second, unusable copy of it.
      this.#forgetSession(id);
      this.#save();
      this.emit('exit', { id, code });
      this.emit('session', { ...wire(s), status: 'exited', alive: false });
    });
    for (const s of this.nativeTerminals.nativeSessions()) this.#natives.adoptNative(s);
    this.#stopNativeWatch = watchSessionChanges((changes) => this.#sweepNative(changes), {
      roots: () => this.#nativeRoots(),
      onError: (err) => this.log(`native CLI discovery: ${err.message}`),
    });
    this.#scheduleNativeCheck();
    this.hooks = startHookServer((native, event, reply) => this.#natives.onHook(native, event, reply))
      .then((h) => { h.server.unref(); return h; })
      .catch((err) => { this.log(`claude hooks: ${err.message}`); return null; });
  }

  #stopNativeWatch;
  #nativeCheck;
  #nativeViewers = () => true;

  setNativeViewers(connected) { this.#nativeViewers = connected; }

  #nativeClaudeHomes(saved) {
    const homes = new Set([process.env.CLAUDE_CONFIG_DIR || ENGINES.claude.defaultHome,
      ...saved.filter(p => p.engine === 'claude').map(p => p.env?.CLAUDE_CONFIG_DIR).filter(Boolean)]);
    for (const s of this.#index.values()) if (s.nativeHome && s.engine === 'claude') homes.add(s.nativeHome);
    return new Set([...homes].map(expand));
  }

  #nativeRoots() {
    const roots = [];
    const add = (path, group, { recursive = false, match } = {}) =>
      roots.push({ path: resolve(expand(path)), group, recursive, match });
    const saved = loadProfiles()?.profiles ?? [];
    for (const home of this.#nativeClaudeHomes(saved)) {
      add(join(home, 'sessions'), 'claude', { match: name => /^\d+\.json$/.test(name) });
      add(join(home, 'projects'), 'claude-helpers', { recursive: true, match: name => /^agent-.*\.jsonl?$/.test(name) });
    }
    const codexHomes = new Set([process.env.CODEX_HOME || ENGINES.codex.defaultHome,
      ...saved.filter(p => p.engine === 'codex').map(p => p.env?.CODEX_HOME || ENGINES.codex.defaultHome)]);
    for (const home of codexHomes) {
      add(home, 'codex', { match: name => /^state.*\.sqlite(?:-wal)?$/.test(name) });
      add(join(home, 'sessions'), 'codex', { recursive: true, match: name => name.endsWith('.jsonl') });
      add(join(home, 'app-server-control'), 'codex');
      add(join(home, 'thread-writer-locks'), 'codex');
    }
    const state = process.env.XDG_STATE_HOME || join(HOME, '.local', 'state');
    add(join(state, 'opencode'), 'opencode', { match: name => name === 'service.json' });
    add(join(state, 'opencode', 'latest', 'tui'), 'opencode', { match: name => name === 'tabs.json' });
    const data = new Set([process.env.XDG_DATA_HOME || join(HOME, '.local', 'share'),
      ...saved.filter(p => p.engine === 'opencode' || p.engine === 'opencode2').map(p => p.env?.XDG_DATA_HOME).filter(Boolean)]);
    for (const base of data) {
      for (const dir of new Set([join(base, 'opencode'), ...opencodeDbs(base).map(dirname)])) {
        add(dir, 'opencode-db', { match: name => /^opencode\.db(?:-wal)?$/.test(name) });
        add(join(dir, 'storage', 'session'), 'opencode-db', { recursive: true });
      }
    }
    add(dirname(NATIVE_SOCKET_PATH), 'terminal', { match: name => name === basename(NATIVE_SOCKET_PATH) ||
      (name.startsWith('helm-native-') && name.endsWith('.sock')) });
    add(HELM_DIR, 'all', { match: name => name === 'profiles.json' });
    return roots;
  }

  async #sweepNative(changes) {
    const changed = group => changes.has('all') || changes.has(group);
    const refresh = [];
    if (changed('claude')) {
      const homes = new Map();
      if (this.nativeDiscovery && this.#nativeViewers()) {
        const seen = [];
        for (const home of this.#nativeClaudeHomes(loadProfiles()?.profiles ?? [])) {
          const live = claudeLiveSessions(home);
          homes.set(home, live);
          for (const [id, owners] of live) for (const owner of owners) seen.push(JSON.stringify([home, id, owner.pid, owner.status, owner.procStart]));
        }
        const state = JSON.stringify(seen.sort());
        if (state !== this.#claudeState) {
          this.#claudeState = state;
          this.emit('discovery');
        }
      }
      this.#natives.syncNativeClaude(homes);
    }
    for (const s of this.#index.values()) {
      const group = s.engine === 'claude' ? 'claude-helpers' : ['opencode', 'opencode2'].includes(s.engine) ? 'opencode-db' : s.engine;
      if (changed(group) && this.#subagents.hasNative(s) &&
        (['working', 'starting', 'blocked'].includes(s.status) || nativeActive(s.nativeCards))) {
        refresh.push(this.#subagents.refreshNative(s, { force: true }));
      }
    }
    if (changed('opencode')) refresh.push(this.#checkOpenCode());
    else if (changed('opencode-db')) refresh.push(this.#checkOpenCode(true));
    if (this.nativeDiscovery && changed('terminal')) refresh.push(this.nativeTerminals.ensure({ spawn: false }));
    if (this.nativeDiscovery && changed('codex')) refresh.push(this.#discoverChangedCodex());
    const results = await Promise.allSettled(refresh);
    for (const result of results) if (result.status === 'rejected') this.log(`native CLI discovery: ${result.reason?.message ?? result.reason}`);
  }

  async #discoverChangedCodex() {
    const profiles = await getProfiles();
    // A list may already be reading a snapshot taken before this file changed.
    await this.#natives.nativeDiscovery?.catch(() => {});
    if (!this.#stopped) await this.#natives.discoverNativeCodex(profiles);
  }

  async #checkOpenCode(statusOnly = false) {
    const state = await opencodeServiceSessions({ fresh: !statusOnly, statusOnly });
    if (this.#stopped) return;
    this.#openCodeRunning = !!state.running;
    const openCode = JSON.stringify([...state].sort(([a], [b]) => a.localeCompare(b)));
    if (openCode === this.#openCodeState) return;
    this.#openCodeState = openCode;
    this.emit('discovery');
  }

  #claudeState = '[]';
  #openCodeRunning = false;
  #nativeRenewAt = 0;

  #scheduleNativeCheck() {
    const renewMs = Math.min(30_000, Math.max(1, Number(process.env.HELM_NATIVE_ABANDONED_MS) / 2 || 30_000));
    this.#nativeCheck = setTimeout(async () => {
      if (this.#stopped) return;
      const now = Date.now();
      const renew = now >= this.#nativeRenewAt;
      const work = [];
      if (renew) this.#nativeRenewAt = now + renewMs;
      for (const s of this.#index.values()) {
        if (renew && s.nativeChat && ['working', 'blocked'].includes(s.status)) work.push(this.nativeTerminals.renew(s.id));
        if (s.team?.background && s.status === 'idle') void this.#drivers.get(s.id)?.refreshBackground?.();
        // A quiet helper can settle as its last reply ages, without a write.
        if (nativeActive(s.nativeCards) || (!['claude', 'codex', 'opencode', 'opencode2'].includes(s.engine) &&
          this.#subagents.hasNative(s) && ['working', 'starting', 'blocked'].includes(s.status))) {
          work.push(this.#subagents.refreshNative(s));
        }
      }
      // OpenCode can change its in-memory status without writing a file.
      // Only ask while a screen is open, and reuse the known terminal tabs.
      if (this.#openCodeRunning && this.#nativeViewers()) work.push(this.#checkOpenCode(true));
      await Promise.allSettled(work);
      if (!this.#stopped) this.#scheduleNativeCheck();
    }, Math.min(this.#nativeViewers() ? 2500 : 5000, renewMs));
    this.#nativeCheck.unref?.();
  }

  /**
   * The parts of this class kept in their own files (session-*.js). Each
   * part gets this instance, for what is public, and `core`: shared private
   * state and named operations. Delivery state stays behind its owner.
   */
  #titles;
  #rewinder;
  #subagents;
  #delegation;
  #viewers;
  #limitRecovery;
  #resumer;
  #external;
  #natives;
  #driverEvents;
  #delivery;
  #worktrees;
  #folders;
  #makeParts() {
    const sessions = this;
    const core = {
      index: this.#index,
      drivers: this.#drivers,
      reapers: this.#reapers,
      retiring: this.#retiring,
      marks: this.#marks,
      removedAt: this.#removedAt,
      deliveryState: this.#deliveryState,
      commandCards: this.#commandCards,
      terminal: this.#terminal.bind(this),
      setContext: this.#setContext.bind(this),
      get lastDetected() { return sessions.#lastDetected; },
      save: this.#save.bind(this),
      forgetSession: this.#forgetSession.bind(this),
      flush: () => this.flush(),
      startDriven: this.#startDriven.bind(this),
      driverStarts: this.#driverStarts,
      preparing: this.#preparing.bind(this),
      driver: this.#driver.bind(this),
      bindDriver: this.#bindDriver.bind(this),
      settled: this.#settled.bind(this),
      reap: this.#reap.bind(this),
      release: this.#release.bind(this),
      helmStatus: this.#helmStatus.bind(this),
    };
    core.titles = this.#titles = new SessionTitles(this, core);
    core.rewinder = this.#rewinder = new SessionRewind(this, core);
    core.subagents = this.#subagents = new SessionSubagents(this, core);
    core.delegation = this.#delegation = new SessionDelegation(this, core);
    core.viewers = this.#viewers = new SessionViewers(this, core);
    core.limitRecovery = this.#limitRecovery = new LimitRecovery(this, core);
    core.resumer = this.#resumer = new SessionResume(this, core);
    core.external = this.#external = new ExternalSessions(this, core);
    core.natives = this.#natives = new NativeSessions(this, core);
    core.driverEvents = this.#driverEvents = new DriverEvents(this, core);
    core.delivery = this.#delivery = new SessionDelivery(this, core);
    core.worktrees = this.#worktrees = new SessionWorktrees(this, core);
    core.folders = this.#folders = new SessionFolders(this, core);
  }

  #terminal(s) { return s.nativeCli ? this.nativeTerminals : this.terminals; }

  #forgetSession(id) {
    this.#subagents.forget(id);
    this.#driverEvents.forget(id);
    this.#delegation.forget(id);
    this.#viewers.forget(id);
    clearTimeout(this.#reapers.get(id));
    this.#reapers.delete(id);
    return this.#index.delete(id);
  }

  // Usage limits (session-limits.js)
  accountLimits(profiles) { return this.#limitRecovery.accountLimits(profiles); }
  setAutoResumeLimited(id, on) { return this.#limitRecovery.setAutoResumeLimited(id, on); }
  cancelLimitContinuation(session) { return this.#limitRecovery.cancelLimitContinuation(session); }
  startLimitRecovery() { return this.#limitRecovery.startLimitRecovery(); }
  tickLimitRecovery(now) { return this.#limitRecovery.tickLimitRecovery(now); }
  // A separate method keeps older machines from treating a check as a resume.
  async recoveryAction(id, expected, action, clone, updatedAt) {
    const s = this.get(id);
    if (s.archived || s.status === 'blocked' || s.status === 'working') return { skipped: true };
    if (clone) {
      if (s.clone?.state !== 'failed' || s.updatedAt !== updatedAt
        || JSON.stringify(s.clone) !== JSON.stringify(clone)) return { skipped: true };
      if (action === 'Retry') return this.retryClone(id);
      if (action !== 'Dismiss') return { skipped: true };
      s.clone = { ...s.clone, dismissed: true };
      return this.markSeen(id);
    }
    const r = s.recovery;
    if (!r || !expected || !Number.isFinite(r.at) || s.movedAway || s.moving
      || ['at', 'kind', 'message', 'turnId', 'retryTurnId', 'retryHelperTask', 'deliveryTurnId', 'deliveryUncertain', 'deliveryPending', 'errorCode']
        .some(key => expected[key] !== r[key])) return { skipped: true };
    if (action === 'Dismiss') {
      // Keep the same recovery object. A pending retry checks its identity.
      if (r.autoResumeError !== expected.autoResumeError) return { skipped: true };
      r.dismissed = true;
      return this.markSeen(id);
    }
    if (r.deliveryPending || r.deliveryUncertain || r.deliveryTurnId || /could not confirm delivery|the agent may have received this message/i.test(r.message)) {
      if (action !== 'Check') return { skipped: true };
      const ticket = r.deliveryTurnId ?? r.turnId;
      const confirmed = ticket && await this.inputDelivery?.checkTicket(id, ticket);
      return { confirmed: !!confirmed };
    }
    const reconnect = this.#resumer.unreachable(s);
    const intent = reconnect ? 'Check' : r.retryTurnId || r.retryHelperTask ? 'Retry' : 'Resume';
    if (action !== intent) return { skipped: true };
    return this.recover(id, { recoveryAt: r.at, reconnect });
  }

  recover(id, options) {
    const s = this.get(id);
    if (!options?.automatic && (!s.recovery || options?.recoveryAt != null && options.recoveryAt !== s.recovery.at
      || options?.reconnect && !this.#resumer.unreachable(s))) return Promise.resolve({ skipped: true });
    if (!options?.automatic && this.#resumer.unreachable(s)) return this.#resumer.reconnect(s);
    return this.#limitRecovery.recover(id, options);
  }

  /** How full a conversation is: kept on its record, sent to clients as a session update. */
  #setContext(s, used, window, model, full, compacted = false, ttl) {
    if (!(window > 0)) return false;
    // Compacted with the new size not yet known: the ring empties and says so.
    if (compacted && !(used > 0)) {
      if (!s.context || s.context.compacted) return false;
      s.context = { ...s.context, used: 0, window, compacted: true, at: Date.now() };
      if (this.#index.has(s.id)) this.emit('session', s);
      return true;
    }
    if (!(used > 0)) return false;
    // `full` is the model's whole window: the menu's "Full" option, and what "Compact at" can never exceed.
    full = full > 0 ? full : undefined;
    model = typeof model === 'string' && model ? model : undefined;
    // `ttl` is how long Claude keeps the conversation cached (idle-history.js);
    // a reply that wrote nothing new to the cache leaves the last one.
    ttl = ttl > 0 ? ttl : s.context?.ttl;
    const was = s.context;
    if (was?.used === used && was?.window === window && was?.model === model && was?.full === full && was?.ttl === ttl) return false;
    s.context = { used, window, ...(model && { model }), ...(full && { full }), ...(ttl > 0 && { ttl }), at: Date.now() };
    if (this.#index.has(s.id)) this.emit('session', s);
    return true;
  }

  /** What the last look for detected chats found, so opening a row it just showed skips a rescan. */
  #lastDetected = null;
  #openCodeState = '[]';

  /** Several screens list at once; one scan for the same thing serves them. */
  #inventoryScans = new Map();
  #inventory(profiles, options) {
    const key = JSON.stringify([profiles.map((p) => p.id), options?.only?.map((s) => s.id)]);
    if (this.#inventoryScans.has(key)) return this.#inventoryScans.get(key);
    const work = inventory(profiles, options);
    this.#inventoryScans.set(key, work);
    const done = () => { if (this.#inventoryScans.get(key) === work) this.#inventoryScans.delete(key); };
    work.then(done, done);
    return work;
  }

  /**
   * The chats from other programs that a list needs to know about. Asked to
   * show every one, it reads each CLI's history. Else only these matter: chats
   * followed from here, those in a live CLI terminal, and those OpenCode's
   * service runs. One followed chat that ended months ago once cost a look
   * through the whole history of every CLI, for every list.
   */
  async #detected(profiles, { everything, service }) {
    if (everything) {
      const found = await this.#inventory(profiles);
      this.#lastDetected = { at: Date.now(), byId: new Map(found.map((s) => [`${s.engine}:${s.id}`, s])) };
      return found;
    }
    const whole = new Set(service ? ['opencode2'] : []);
    const followed = [];
    for (const s of this.#index.values()) {
      if (s.external) followed.push(s);
      else if (s.nativeCli && this.#terminal(s).has(s.id)) whole.add(s.engine);
    }
    // Now and then look wider: a CLI may have moved a chat to another file.
    if (followed.length && Date.now() - this.#followedScanAt >= FOLLOWED_SCAN_MS) {
      this.#followedScanAt = Date.now();
      for (const s of followed) whole.add(s.engine);
    }
    const only = followed.filter((s) => !whole.has(s.engine));
    const scans = [];
    if (whole.size) scans.push(this.#inventory(profiles.filter((p) => whole.has(p.engine))));
    if (only.length) scans.push(this.#inventory(profiles, { only }));
    return (await Promise.all(scans)).flat();
  }
  #followedScanAt = 0;

  isDriven(s) { return !!s?.driver; }

  /** Ask the live CLI what slash commands it accepts in this session. */
  async commands(id) {
    const s = this.get(id);
    if (s.nativeChat && s.engine === 'claude') return CLAUDE_NATIVE_COMMANDS;
    if (s.nativeCli) return nativeCommands(s.engine);
    if (!s.driver) return [];
    // Starting a second Claude/ACP process merely to populate a menu can
    // contend with the external CLI we are monitoring. These two reads are
    // available immediately; the provider's full dynamic palette appears
    // after Helm owns/resumes the session.
    if (s.external && s.engine !== 'codex') return EXTERNAL_INFO_COMMANDS;
    // A finished helper's worktree is removed once merged. Opening its chat
    // asks for this menu; starting the agent there only wrote a red "folder
    // does not exist" into the chat on every visit. A folder being removed
    // still exists for a moment, and the app asks again as the agent stops.
    if (!this.#drivers.has(s.id) && ((s.cwd && !existsSync(s.cwd)) || this.#worktrees.removing(s))) return [];
    const driver = await this.#driver(s);
    if (driver.wake && !s.external && !s.delegation) this.#wakeSoon(s, driver);
    const available = (await driver.availableCommands?.() ?? []).filter((c) => !['plan', 'plan-mode'].includes(c.name));
    return s.externalSource && s.engine !== 'codex'
      ? [...EXTERNAL_INFO_COMMANDS, ...available]
      : available;
  }

  /**
   * The owner opened this chat: its agent loads the conversation now, not
   * after the first message. That message waited 5 seconds longer in a
   * Codex chat that had rested for half an hour. It uses no tokens.
   */
  #wakeSoon(s, driver) {
    setTimeout(() => {
      if (this.#stopped || this.#drivers.get(s.id) !== driver || this.#retiring.has(s.id) || !this.watching(s.id)) return;
      // A failure is told when a message needs the agent, not to a reader.
      driver.wake().then(() => { if (this.#drivers.get(s.id) === driver && driver.status === 'idle') this.#reap(s, 'idle'); },
        (error) => this.log(`[${s.id}] could not wake the agent early: ${error.message}`));
    }, WAKE_MS).unref?.();
  }

  /** Warm up the terminal host while the app loads machine details. */
  async terminalBackend() {
    if (this.terminals.usable) return 'pty';
    const { loadPty } = await import('./pty.js');
    if (!(await loadPty())) return 'unavailable';
    this.terminals.ensure().catch(() => {});
    return 'pty';
  }

  // ------------------------------------------------------------- persistence

  #load() {
    // Another Sessions in this process may still hold the newest copy.
    flushSessionIndex();
    this.#file = new ChatListFile(INDEX_FILE, { log: (line) => this.log(line) });
    const raw = this.#file.load();
    if (raw) {
      for (const s of raw.sessions) {
        // Saved outside history uses the same chat and tray as live history.
        // This only chooses its view; the provider stays lazy until input.
        if (s.external && !s.driver && ENGINES[s.engine]?.driver) s.driver = s.engine;
        // Completion notifications are the normal behaviour for driven
        // threads. Preserve an explicit opt-out from an older client.
        if (s.driver && s.notifyDone == null) s.notifyDone = !s.delegation;
        // Legacy planning sessions resume as executable tasks, not a plan gate.
        if (s.driver && s.mode === 'plan') s.mode = defaultMode(s.engine);
        // Whatever was compacting before the daemon stopped has said nothing since.
        delete s.compacting;
        // A clone (or the agent's start after it) the restart cut off: the
        // chat says so, and resume() starts it again.
        if (s.clone && !['done', 'failed'].includes(s.clone.state)) {
          s.clone = { ...s.clone, state: 'failed', error: 'Helm restarted before the repo was in.', restarted: true };
          if (s.status === 'starting') s.status = 'idle';
        }
        // Its setup command died with the daemon: it runs again from the
        // start once resumed, and what was sent meanwhile still waits.
        if (s.chatWorktree?.setup === 'running') s.status = 'starting';
        // Only helpers made since helpers have this record get it. One added
        // on load to older helpers (start unknown) made Helm rebuild the
        // folders of long-finished Codex helpers whenever it rejoined them.
        if (s.delegation?.worktree && s.chatWorktree?.start === null) delete s.chatWorktree;
        this.#index.set(s.id, s);
      }
      for (const [id, state] of Object.entries(raw.external || {})) this.#marks.set(id, state);
      for (const [id, at] of Object.entries(raw.seen || {})) if (Number.isFinite(at)) this.#seen.set(id, at);
      for (const [id, at] of Object.entries(raw.removedAt || {})) this.#removedAt.set(id, at);
    }
    if (this.#file.notice) this.#save();
  }

  /**
   * Older daemons counted commands and passive watches as helpers, and kept
   * a helper's first card working after SendMessage woke it again. Repair
   * their saved working/failed counts without dropping actual helper work.
   */
  #dropNonAgentTasks() {
    let changed = false;
    for (const s of this.#index.values()) {
      if (!Object.keys(s.nativeAgents ?? {}).length) continue;
      if (s.engine === 'codex') {
        try {
          if (this.#subagents.logCards(s).repaired) { changed = true; this.#delegation.refreshTeam(s); }
        } catch (error) { this.log(`Cannot read saved Codex helpers for ${s.id}: ${error.message}`); }
        continue;
      }
      if (s.engine !== 'claude') continue;
      let events;
      try { events = this.events.since(s.id, 0); } catch { continue; }
      const services = new Set(events.filter((e) => (e.type === 'item.start' && nonAgentClaudeTask(e))
        || (e.type === 'item.update' && nonAgentClaudeTask(e.agent))).map((e) => e.id));
      // A helper card a later Helm knows has ended (woken again under a new
      // call, or stopped) is also cleared, so the chat stops looking busy.
      const stale = staleAgentCards(events);
      const removed = Object.keys(s.nativeAgents).filter((id) => services.has(id)
        || (stale.has(id) && ['working', 'blocked'].includes(s.nativeAgents[id])));
      for (const id of removed) delete s.nativeAgents[id];
      if (removed.length) { changed = true; this.#delegation.refreshTeam(s); }
      // A long-running shell can finish after its start was trimmed from
      // Helm's log. Read only this conversation, only for unresolved ids.
      const known = new Set(events.filter(e => e.type === 'item.start' || e.type === 'item.update' && e.agent?.type).map(e => e.id));
      const unknown = Object.keys(s.nativeAgents).filter(id => !known.has(id));
      if (unknown.length) {
        const profile = loadProfiles()?.profiles?.find(p => p.id === s.profileId);
        const home = s.nativeHome || s.externalHome || profile?.env?.CLAUDE_CONFIG_DIR || '~/.claude';
        void claudeServiceTasks({ home, cwd: s.cwd, sessionId: s.engineSessionId, ids: unknown }).then(ids => {
          if (this.#index.get(s.id) !== s || !ids.some(id => s.nativeAgents?.[id])) return;
          for (const id of ids) if (s.nativeAgents) delete s.nativeAgents[id];
          this.#delegation.refreshTeam(s);
          this.#save();
        });
      }
    }
    if (changed) this.#save();
  }

  #file = null;
  /** The problem with the saved chat list that the owner has not closed yet. */
  get listNotice() { return this.#file.notice; }
  closeListNotice(id) { this.#file.closeNotice(id); return { ok: true }; }

  #saveTimer = null;
  #flushSave = () => this.flush();
  /** The timer's write in progress, and the number of the newest write. */
  #saving = null;
  #saveNumber = 0;

  /** Mark the index changed; it is written within SAVE_DELAY_MS. */
  #save() {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => this.#saveInBackground(), SAVE_DELAY_MS);
    this.#saveTimer.unref?.();
    pendingSaves.add(this.#flushSave);
  }

  // Most chats stay as they are from one save to the next. Reuse their encoded
  // rows. Replies and delivery flags change in place, so compare what each
  // row was made from (json-same.js).
  #savedRows = new WeakMap();
  #indexBytes() {
    const parts = [Buffer.from('{"version":1,"sessions":[')];
    const comma = Buffer.from(',');
    for (const session of this.#index.values()) {
      if (parts.length > 1) parts.push(comma);
      const saved = this.#savedRows.get(session);
      if (saved && sameJson(saved.trace, session)) {
        parts.push(saved.bytes);
        continue;
      }
      // Subagent cards come from Claude's files, never from the saved list.
      const row = Object.hasOwn(session, 'nativeCards') ? { ...session, nativeCards: undefined } : session;
      const bytes = Buffer.from(JSON.stringify(row));
      parts.push(bytes);
      if (row === session) this.#savedRows.set(session, { trace: traceJson(session), bytes });
    }
    const rest = JSON.stringify({
      external: Object.fromEntries(this.#marks),
      seen: Object.fromEntries(this.#seen),
      removedAt: Object.fromEntries(this.#removedAt),
    });
    parts.push(Buffer.from('],' + rest.slice(1)));
    return Buffer.concat(parts);
  }

  /**
   * The timer's write leaves the daemon free: the list is megabytes on a busy
   * machine, and writing it in place held every request several times a
   * second. Until its rename the change still counts as waiting, so a flush
   * meanwhile writes at once and this older copy is thrown away.
   */
  async #saveInBackground() {
    this.#saveTimer = null;
    if (this.#saving) { this.#save(); return; }
    const number = ++this.#saveNumber, next = `${INDEX_FILE}.${process.pid}-${number}.tmp`;
    try {
      mkdirSync(HELM_DIR, { recursive: true });
      const bytes = this.#indexBytes();
      this.#saving = writeFile(next, bytes, { mode: 0o600 }).then(() => this.#file.keepIfDue());
      await this.#saving;
      if (number === this.#saveNumber && this.#file.ready()) {
        renameSync(next, INDEX_FILE);
        this.#file.saved(bytes.length);
      }
    } catch (error) {
      // A full disk must not end the daemon. The next change tries again.
      this.log(`could not save the session list: ${error.message}`);
    } finally {
      rmSync(next, { force: true });
      this.#saving = null;
      if (!this.#saveTimer) pendingSaves.delete(this.#flushSave);
    }
  }

  /** Write a waiting index change now. Nothing waiting, nothing written. */
  flush() {
    if (!this.#saveTimer && !this.#saving) return true;
    clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#saveNumber++;
    pendingSaves.delete(this.#flushSave);
    try {
      mkdirSync(HELM_DIR, { recursive: true });
      if (!this.#file.ready()) return false;
      const bytes = this.#indexBytes();
      writeFileSync(`${INDEX_FILE}.tmp`, bytes, { mode: 0o600 });
      renameSync(`${INDEX_FILE}.tmp`, INDEX_FILE);
      this.#file.saved(bytes.length);
      return true;
    } catch (error) {
      // Off the caller's stack now, so a full disk must not end the daemon.
      // The next change tries again.
      this.log(`could not save the session list: ${error.message}`);
      return false;
    }
  }

  // ------------------------------------------------------------------- verbs

  /**
   * One chat by its whole id, as the list shows it. Empty when this machine
   * does not have it. Null when only the full list can say: a chat from
   * another program needs the process scan.
   */
  listOne(id) {
    const s = this.#index.get(id);
    if (!s) return [];
    return s.driver && !s.external ? this.#shape([this.#drivenRow(s)], { includeDelegations: true }) : null;
  }

  async list({ includeDelegations = false, parentId = null, includeDetected = false, nested = false } = {}) {
    // One chat's helpers are Helm-driven sessions in the index: answer them
    // straight from it, without the process and history scans a full list
    // needs, so the Subagents panel opens at once. `nested` adds their own
    // helpers, for the team card: it read every helper the machine ever
    // had before, megabytes on a slow link.
    const team = parentId ? this.#team(parentId, nested) : null;
    if (team) {
      const children = [...this.#index.values()].filter((s) => team.has(s.id));
      if (children.every((s) => s.driver && !s.external)) return this.#shape(children.map((s) => this.#drivenRow(s)), { parentId, team });
    }
    const profiles = await getProfiles();
    // A chat just opened in Codex must be in the list, so wait for a healthy
    // answer. A slow one does not hold the list: what it finds reaches every
    // screen by itself. When the last check is old or left something open, wait
    // a second at most. The first check is always waited for.
    const discovery = this.#natives.discoverNativeCodex(profiles).catch((err) => this.log(`native CLI discovery: ${err.message}`));
    if (!this.#natives.nativeDiscovered) await discovery;
    else {
      let timer;
      const most = this.#natives.recentlyDiscovered(CODEX_CHECK_MS) ? CODEX_WAIT_MS : 1000;
      await Promise.race([discovery, new Promise((r) => { timer = setTimeout(r, most); timer.unref?.(); })]);
      clearTimeout(timer);
    }
    await this.nativeTerminals.ensure({ spawn: false }).catch(() => false);
    const liveO2 = !parentId && profiles.some((p) => p.engine === 'opencode2')
      ? await opencodeServiceSessions() : null;
    const detected = await this.#detected(profiles, { everything: includeDetected && !parentId, service: !!liveO2?.size });
    const detectedById = new Map(detected.map((s) => [`${s.engine}:${s.id}`, s]));

    // Everything that waits comes first. The rows are then made in one step,
    // so a chat that changes meanwhile never leaves an older row in the list.
    for (const s of this.#index.values()) {
      if (s.engine === 'opencode2') await this.#external.monitorService(s, detectedById.get(`${s.engine}:${s.engineSessionId}`))
        .catch(err => this.log(`OpenCode 2 monitor: ${err.message}`));
      if (!s.external) continue;
      const profile = profiles.find((p) => p.id === s.profileId);
      s.externalHome = profile?.env?.[ENGINES[s.engine]?.homeEnv] ?? ENGINES[s.engine]?.defaultHome;
      const current = detectedById.get(`${s.engine}:${s.engineSessionId}`);
      if (current) {
        s.externalPid = current.writerPid || null;
        s.externalService = !!current.serviceActive;
        s.transcript = current.transcript || s.transcript;
        s.updatedAt = current.updatedAt;
        if (current.model) s.engineModel = current.model;
        if (current.effort) s.engineEffort = current.effort;
        if (current.mode) s.mode = current.mode;
      }
      await this.#external.refreshExternalActivity(s);
    }

    const out = [];
    for (const s of this.#index.values()) {
      if (s.external) {
        // This record is a read-only window onto another process until its
        // writer lock goes away. Keep it in the ordinary list so an open app
        // continues to receive transcript notifications across refreshes.
        const active = !!s.externalActive;
        out.push({ ...wire(s), alive: active, adopted: true, externalActive: active });
        continue;
      }
      if (s.driver) {
        // Skip building a private helper row and reading its pending
        // questions for each sidebar refresh. Still reserve its native id.
        if (!parentId && !includeDelegations && !this.#listed(s)) continue;
        out.push(this.#drivenRow(s));
        continue;
      }
      if (s.pty) {
        const alive = this.#terminal(s).has(s.id);
        if (s.nativeCli && alive) {
          let nativeEnv = null;
          if (s.nativePid) try { nativeEnv = readProcess(s.nativePid).env; } catch { /* exited or unreadable */ }
          const profile = nativeAccount(s, profiles, { env: nativeEnv });
          const owned = (pid) => !!pid && !!s.nativePid && descendsFrom(pid, s.nativePid);
          const claudeOwners = s.engine === 'claude' && s.nativeHome ? claudeLiveSessions(s.nativeHome) : null;
          // Prefer the terminal's actual process over its previous conversation
          // ID: two terminals may have resumed the same transcript.
          const current = detected.find((x) => x.engine === s.engine &&
            (owned(x.writerPid) || claudeOwners?.get(x.id)?.some((owner) => owned(owner.pid))))
            ?? detected.find((x) => x.engine === s.engine && x.id === s.engineSessionId);
          s.profileId = profile?.id ?? null;
          if (current) {
            s.blank = false;
            s.engineSessionId = current.id;
            s.transcript = current.transcript;
            // A live Pi extension is fresher than the append-only transcript.
            if (!s.permissionControl) this.#natives.nativeSettings(s, {
              ...(current.model ? { model: current.model } : {}),
              ...(current.effort ? { effort: current.effort } : {}),
              ...(current.mode ? { mode: current.mode } : {}),
            });
            const owners = claudeOwners?.get(current.id)?.filter((owner) => owned(owner.pid)) ?? [];
            const status = claudeLiveStatus(owners) ?? current.status ?? s.status;
            // Its hooks say when a turn ends. The transcript also changes without one.
            const hooked = s.nativeChat && s.engine === 'claude';
            const asking = [...this.#natives.hookAsks.values()].some((a) => a.id === s.id);
            if (!hooked) s.status = status;
            else if (!asking) this.#natives.claudeStatus(s, status, { why: 'its session file' });
            s.turns = current.turns;
            if (!s.titleBy) s.title = current.title || s.title;
            if (!hooked || s.status !== 'idle') s.updatedAt = Math.max(s.updatedAt, current.updatedAt || 0);
            this.#save();
          }
        }
        // A question waiting in a hook outranks what the process record says.
        if ([...this.#natives.hookAsks.values()].some((a) => a.id === s.id)) s.status = 'blocked';
        out.push({ ...wire(s), alive, status: alive ? (s.nativeCli ? s.status : 'shell') : 'exited', adopted: false,
          ...pendingSummary(this.events.pending(s.id)) });
        continue;
      }
      // Keep history from older installations without reporting an unreachable prompt as live.
      out.push({ ...wire(s), alive: false, status: 'exited', adopted: false });
    }
    if (!parentId && detected.length) {
      const known = new Set(out.filter((s) => s.engineSessionId).map((s) => conversationKey(s.engine, s.engineSessionId)));
      for (const s of this.#index.values()) {
        if (s.delegation && s.engineSessionId) known.add(conversationKey(s.engine, s.engineSessionId));
      }
      for (const x of detected) {
        // V2 service chats have no terminal for the native discovery path.
        if (!includeDetected && !x.serviceActive) continue;
        if (!this.#showsDetected(x) || known.has(conversationKey(x.engine, x.id))) continue;
        const id = `found:${x.engine}:${x.id}`;
        out.push({ id, engine: x.engine, engineSessionId: x.id, account: x.account,
          title: x.title, cwd: x.cwd, quick: isQuickDir(x.cwd) || undefined, profileId: x.account, model: x.model, engineModel: x.model, engineEffort: x.effort, mode: x.mode,
          status: x.status, turns: x.turns, alive: !!x.active, externalActive: !!x.active,
          adopted: true, archived: this.#marks.get(id) === 'archived', updatedAt: x.updatedAt, seenAt: this.#seen.get(id) });
      }
    }
    // A session's own subagents are found once here, then followed by the
    // watcher; the first read lands as a session event, not a wait. One at a
    // time: just after a start that is every chat on the machine at once.
    for (const s of this.#index.values()) {
      if (this.#subagents.hasNative(s) && !s.archived && !this.#subagents.native.has(s.id)) this.#subagents.firstNativeRead(s);
    }
    return this.#shape(out, { parentId, includeDelegations, team });
  }

  /** Whether a chat has a row in the ordinary list. */
  #listed(s) {
    return !s.delegation?.hidden && (!s.delegation || !!s.pinnedAt || this.#delegation.unhomedDelegation(s));
  }

  /** Whether a chat from another program may have a row. */
  #showsDetected(x) {
    const id = `found:${x.engine}:${x.id}`, removedAt = this.#removedAt.get(id);
    // Removed stays removed - unless it was used again in a terminal since.
    if (this.#marks.get(id) === 'removed' && !(removedAt && x.updatedAt > removedAt + 60_000)) return false;
    // A test's chat under /tmp is not one the owner had.
    return !scratchFolder(x.cwd);
  }

  /** The folder of every chat in the ordinary list, without making the list. */
  async folders() {
    const found = new Set();
    for (const s of this.#index.values()) if (s.engine !== 'shell' && s.cwd && !s.quick && this.#listed(s)) found.add(s.cwd);
    // OpenCode's service runs chats that Helm has no record of.
    const profiles = await getProfiles();
    if (profiles.some((p) => p.engine === 'opencode2') && (await opencodeServiceSessions()).size) {
      const detected = await this.#detected(profiles, { service: true });
      const known = new Set([...this.#index.values()].map((s) => s.engineSessionId && conversationKey(s.engine, s.engineSessionId)));
      for (const x of detected) {
        if (x.serviceActive && x.cwd && !isQuickDir(x.cwd) && this.#showsDetected(x) && !known.has(conversationKey(x.engine, x.id))) found.add(x.cwd);
      }
    }
    return [...found];
  }

  /** The ids of a chat's helpers that are not archived, and with `nested` theirs too. */
  #team(parentId, nested) {
    const team = new Set();
    const children = new Map();
    for (const s of this.#index.values()) {
      const parent = s.delegation?.parentId;
      if (s.archived || !parent || s.id === parentId || (!nested && parent !== parentId)) continue;
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(s.id);
    }
    // Set iteration visits each newly added child once, even in a cycle.
    for (const id of children.get(parentId) ?? []) team.add(id);
    if (nested) for (const id of team) {
      for (const child of children.get(id) ?? []) team.add(child);
    }
    return team;
  }

  /** A Helm-driven session as a list row. */
  #drivenRow(s) {
    const row = wire(s);
    row.archived = !!s.archived;
    row.alive = s.nativeSocket ? !!this.#drivers.get(s.id)?.nativeConnected : this.#drivers.has(s.id);
    row.adopted = false;
    return Object.assign(row, pendingSummary(this.events.pending(s.id)));
  }

  /**
   * Filter, decorate and order list rows. Each row was made for this list, so
   * it is completed in place: copying hundreds of them for each step was a
   * third of the work. What a row points at still belongs to the chat.
   */
  #shape(out, { parentId = null, includeDelegations = false, team = null } = {}) {
    const rows = dedupeNativeConversations(out.filter((s) => !s.delegation?.hidden && (parentId ? !s.archived && (s.delegation?.parentId === parentId || !!team?.has(s.id)) : includeDelegations || this.#listed(s))));
    for (const row of rows) {
      if (row.delegation) {
        row.delegation = { ...row.delegation, status: this.#delegation.listStatus(this.#index.get(row.id)) };
      }
      if (row.delegations) row.delegations = this.#delegation.visibleDelegations(row);
      if (row.delegation && this.#delegation.unhomedDelegation(row)) row.unhomed = true;
      // The branch each thread's folder is on, for the sidebar's third line.
      // A chat in a worktree also says where the repo it came from is, so a
      // new chat "here" starts there (the new-chat keys).
      if (!row.cwd || row.quick || this.#preparing(row)) continue;
      const home = worktreeHome(row.cwd);
      row.branch = gitBranch(row.cwd);
      if (home) row.worktreeHome = home;
    }
    // Anything waiting on a human floats to the top; that is the whole point
    // of watching from a phone.
    const rank = (x) => (x.status === 'blocked' || x.pending ? 0 : x.status === 'working' ? 1 : 2);
    return rows.sort((a, b) => rank(a) - rank(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
  }

  // Publish and compare in one synchronous step. Two agents starting together
  // cannot both see an empty list. Plans are advice, never file locks.
  coworkers(id, { cwd, files } = {}) {
    const self = id ? this.get(id) : null;
    const folder = self?.cwd || (typeof cwd === 'string' && cwd && realFolder(cwd));
    if (!folder) throw new Error('Choose a chat folder.');
    const busy = s => ['working', 'blocked', 'starting'].includes(s.status) || this.events.pending(s.id).length > 0 || this.#deliveryState.isSending(s.id);
    if (files !== undefined) {
      if (!self || !busy(self) || self.stoppedAt || self.archived) throw new Error('Share file names from a working chat.');
      if (!Array.isArray(files)) throw new Error('Give a list of files.');
      const paths = files.map(file => {
        if (typeof file !== 'string' || !file || /[\x00-\x1f]/.test(file)) throw new Error('Give a file name.');
        const path = relative(folder, realFolder(resolve(folder, file)));
        if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) throw new Error('Choose files inside the chat folder.');
        return path;
      });
      if (paths.length) self.editFiles = [...new Set([...(self.editFiles ?? []), ...paths])];
      else delete self.editFiles;
      this.#save();
    }
    const mine = self?.editFiles ?? [];
    const agents = [];
    for (const s of this.#index.values()) {
      if (s === self || !busy(s) || s.stoppedAt || s.archived || s.delegation?.hidden || !s.cwd
        || ENGINES[s.engine]?.answersOnly || (!s.driver && !s.nativeCli)) continue;
      // Helm resolves its own folders when starting or moving a chat.
      if (s.cwd !== folder && (!(s.external || s.nativeCli || s.nativeSocket) || realFolder(expand(s.cwd)) !== folder)) continue;
      const contact = !!s.driver && !s.external && !s.nativeChat && !s.nativeCli;
      const editing = s.editFiles ?? [];
      agents.push({ id: s.id, engine: s.engine, title: s.title, status: s.status, waits: this.events.pending(s.id).length > 0, contact,
        files: editing, overlap: editing.filter(file => mine.includes(file)) });
    }
    return { folder, files: mine, agents };
  }

  // Helpers a chat delegates to (session-delegation.js)
  dismissChildFailures(id) { return this.#delegation.dismissChildFailures(id); }
  isDelegatedConversation(engine, id) { return this.#delegation.isDelegatedConversation(engine, id); }
  hasActiveDelegations(id) { return this.#delegation.hasActiveDelegations(id); }
  waitsForHelpers(id) { return this.#delegation.waitsForHelpers(id); }
  delegate(options) { return this.#delegation.delegate(options); }
  delegationResult(id, options) { return this.#delegation.delegationResult(id, options); }
  messageDelegation(parentId, id, data) { return this.#delegation.messageDelegation(parentId, id, data); }
  // Helpers on other machines (`helm delegate --machine`). agent.js sets
  // `remoteRpc(machine, method, params)` and `machineName(id)`.
  addRemoteHelper(parentId, helper) { return this.#delegation.addRemoteHelper(parentId, helper); }
  reconcileRemoteHelpers(id) { return this.#delegation.reconcileRemoteHelpers(id); }
  remoteHelper(id, options) { return this.#delegation.remoteHelper(id, options); }
  remoteHelperState(machine, params) { return this.#delegation.remoteHelperState(machine, params); }
  remoteHelperResult(machine, params) { return this.#delegation.remoteHelperResult(machine, params); }
  remoteConsumed(parent, id, seq) { return this.#delegation.remoteConsumed(parent, id, seq); }

  // A CLI's own subagents (session-subagents.js)
  nativeAgent(id, agentId, options) { return this.#subagents.nativeAgent(id, agentId, options); }
  messageNative(id, agentId, text, messageId, beforeWrite) { return this.#subagents.messageNative(id, agentId, text, messageId, beforeWrite); }
  checkNativeDelivery(relay, messageId, options) { return this.#subagents.checkNativeDelivery(relay, messageId, options); }

  canReturnTask(id) {
    return ['idle', 'done'].includes(this.get(id).status)
      && !this.#deliveryState.isSending(id) && !this.#deliveryState.hasSettling(id) && !this.get(id).queuePaused && !this.#deliveryState.hasQueue(id)
      && !this.events.activeTurn(id) && !this.events.pending(id).length && !this.hasActiveDelegations(id);
  }

  /** Remove rewind points of deleted chats that a stop or an older Helm left. A chat with a log is not deleted. */
  async cleanCheckpoints() {
    if (!existsSync(this.events.dir)) return 0;
    return this.checkpoints.clean((id) => !this.#index.has(id) && !existsSync(join(this.events.dir, `${id}.jsonl`)));
  }

  // Rewind and fork (session-rewind.js)
  rewindCheck(id, turnId) { return this.#rewinder.rewindCheck(id, turnId); }
  rewind(id, turnId, options) { return this.#rewinder.rewind(id, turnId, options); }
  fork(id, turnId) { return this.#rewinder.fork(id, turnId); }

  /** A new chat is on disk before anyone is told it exists. */
  async start(options) {
    let setupStarted = false;
    try {
      const session = await this.#start({ ...options, onStartSetup: () => { setupStarted = true; } });
      if (options.keyPermit) {
        try { await this.sharedKeys.attach(options.keyPermit, options.keySource, session); }
        catch (error) {
          await this.kill(session.id);
          throw error;
        }
      }
      if (options.reservedSessionId) this.#saveStart(session.id);
      return session;
    } catch (error) {
      // Repeat only before setup, or after the driver confirms full cleanup.
      error.startRetrySafe = !setupStarted || error.startRetrySafe === true;
      throw error;
    } finally { this.flush(); }
  }

  #saveStart(id) {
    this.#save();
    this.flush();
    const saved = JSON.parse(readFileSync(INDEX_FILE, 'utf8'));
    if (!saved.sessions?.some(s => s.id === id)) throw new Error('Cannot save this chat. Check free disk space.');
  }

  async #start({ outsideInput = false, reservedSessionId, onStartSetup, cwd, quick = false, profileId, title, model, auto, effort, mode, speed, brain = false, parent = null, originHandoffId = null, delegation = null, originAutomationId = null, clone = null, size = null, helperWorktree = null, keyPermit, launchNotice }) {
    if (originAutomationId != null) {
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(originAutomationId)) throw new Error('invalid automation identity');
      const existing = this.findAutomationSession(originAutomationId);
      if (existing) return existing;
    }
    if (originHandoffId !== null && !/^[a-f0-9]{24}$/.test(originHandoffId)) {
      throw new Error('invalid origin handoff id');
    }
    if (quick && cwd) throw new Error('a sketch has no folder: send quick or cwd, not both');
    if (!quick && !cwd) throw new Error('which folder? send cwd, or quick for a chat with no folder');
    this.#rewinder.assertRewindUnlocked(null, cwd ? expand(cwd) : null);
    if (!quick && !clone && this.machineInputDelivery?.enabled === true) checkChatFolder(cwd);
    const prepared = await this.prepareLaunch(profileId, model, { pinned: !!(brain || originHandoffId || keyPermit) });
    const profile = prepared.profile;
    profileId = profile.id;
    model = prepared.model;
    launchNotice = [launchNotice, prepared.notice].filter(Boolean).join(' ');
    if (brain && ENGINES[profile.engine]?.answersOnly) throw new Error(`${profile.label || profile.engine} only answers questions; it cannot be the brain`);
    if (quick && (brain || delegation || !ENGINES[profile.engine]?.driver)) {
      throw new Error(`${profile.label || profile.engine} cannot start a sketch: only agents helm drives can`);
    }
    // The account's configured default is what a new session starts with; a
    // model chosen up front always wins.
    if (profile.localModel) {
      if (model && model !== profile.localModel.selector) throw new Error(`Choose ${profile.localModel.selector} for this local account.`);
      model = profile.localModel.selector;
    }
    if (!model && this.machineInputDelivery?.enabled !== true) {
      // A model released since a picker was last opened still becomes the
      // default before this chat starts - from the held catalogue only, so a
      // start never waits on a CLI.
      let held = null;
      try {
        const eng = ENGINES[profile.engine], spec = materialize(profile);
        const home = spec.env?.[eng?.homeEnv] ?? eng?.defaultHome;
        const launcher = profile.wraps ? { cmd: spec.cmd, args: spec.args } : null;
        held = peekModels(profile.engine, home, launcher);
        // OpenCode's own pick can sit behind a refused sign-in (models.js
        // startModel), so its first chat after a restart reads the list once.
        if (!held && /^opencode2?$/.test(profile.engine)) {
          held = await Promise.race([this.launchModels(profile.engine, home, spec.env, launcher),
            new Promise((done) => setTimeout(done, 5_000, null))]).catch(() => null);
        }
        followNewModels(profile, held);
      } catch { /* the default as it was is still fine */ }
      // With no default of its own, a CLI whose pick sits behind a refused
      // sign-in starts on a model that works.
      model = modelPrefs(profile)?.default ?? held?.startModel ?? null;
    }
    const defaults = startPrefs(profile) ?? {};
    if (!effort) effort = defaults.effort ?? null;
    if (mode === 'plan') throw new Error('plan mode is not supported; dispatch the task directly');
    if (outsideInput) {
      mode = outsideMode(profile.engine)?.id;
      if (!mode) throw new Error(outsideModeError(profile));
    }
    if (!mode) mode = defaults.mode === 'plan' ? defaultMode(profile.engine) : defaults.mode ?? null;
    if (!speed) speed = defaults.speed ?? null;
    const lineage = parentLink(parent);
    // A repo still to come from GitHub into `cwd`. The chat is there at
    // once and the clone runs inside it (see #followClone); a CLI Helm only
    // runs in a terminal waits for the clone before it starts instead.
    let cloning = null;
    if (clone) {
      if (quick || brain || delegation) throw new Error('only a new chat in a folder can clone a repo');
      if (!this.cloner) throw new Error('this machine cannot clone from GitHub');
      const login = typeof clone.login === 'string' ? clone.login : null;
      onStartSetup();
      const job = await this.cloner.begin({ repo: clone.repo, target: cwd, login: login ?? undefined });
      if (job.state !== 'done') {
        if (!ENGINES[profile.engine]?.driver) {
          await job.done;
          if (job.state !== 'done') throw new Error(job.error || 'The clone failed.');
        } else cloning = { job, login };
      }
    }
    // A repo whose helm.json asks for it gives every new chat its own
    // worktree (session-worktrees.js); made once the chat has its id.
    const own = await this.#worktrees.plan({ cwd, quick, brain, clone, delegation });
    onStartSetup();
    if (ENGINES[profile.engine]?.driver) return this.#startDriven({ cwd, quick, profile, title, model, effort, mode, speed, auto, brain, parent: lineage, originHandoffId, delegation, originAutomationId, cloning, own, startRetrySafe: !clone && !own, reservedSessionId, chatWorktree: helperWorktree, launchNotice });
    if (brain) throw new Error(`${profile.engine} cannot be the brain: it has no headless driver`);

    if (!await this.terminals.ensure()) throw new Error('Terminal support is missing. Run the Helm installer again on this computer.');
    const spec = materialize(profile);
    // What was chosen in the app, in the CLI's own words. An explicit choice
    // goes after the alias's own arguments so it wins if the two disagree.
    spec.args = [...spec.args, ...optionArgs(profile.engine, { model, auto, effort })];
    let dir = expand(cwd);
    // A CLI in a terminal has no chat to show progress in: its worktree and
    // setup are done before its terminal opens, and problems go to the log.
    const id = reservedSessionId ?? randomBytes(6).toString('hex');
    let chatWorktree;
    if (own && !spec.plain) {
      const made = await this.#worktrees.make(own, id);
      if (made.record) {
        dir = made.cwd;
        chatWorktree = made.record;
        if (own.setup) {
          const result = await runSetup(own.setup, expand(made.record.path));
          if (!result.ok) this.log(`[${id}] the setup command in helm.json failed: ${result.output.slice(-500)}`);
        }
      }
    }

    // A terminal-only CLI can run in the same host as a shell. Pass its
    // arguments directly and bypass the wrappers that would adopt it twice.
    const program = spec.plain ? null : { cmd: spec.cmd, args: spec.args };
    return this.#startTerminal({ dir, profileId, title: title || (program && profile.label), env: spec.env,
      parent: lineage, originHandoffId, size, reservedSessionId: id, program, chatWorktree });
  }

  // ---------------------------------------------------------------- terminals

  /**
   * The next free "Terminal N".
   *
   * The app used to count the terminals it could see and add one, which is
   * a guess made from a list that may not have caught up - open two in quick
   * succession and both are called "Terminal 1", which is what happened.
   * The daemon holds the only list that is actually authoritative, so it
   * does the naming: one past the highest number in use, and a number freed
   * by closing a terminal stays free rather than being handed out twice.
   */
  #nextTerminalName() {
    let highest = 0;
    for (const s of this.#index.values()) {
      const n = /^Terminal (\d+)$/.exec(s.title ?? '');
      if (n) highest = Math.max(highest, Number(n[1]));
    }
    return `Terminal ${highest + 1}`;
  }

  /** Account credentials travel in the new terminal's environment, never its input log. */
  async integrationTerminal({ cwd, title, env, command }) {
    if (!await this.terminals.ensure()) throw new Error('Sign-in needs terminal support on this machine. Open the CLI locally to sign in.');
    const session = await this.#startTerminal({ dir: expand(cwd), profileId: 'shell', title, env });
    await this.input(session.id, `${command}\r`, { raw: true });
    return session;
  }

  async signIn(profileId) {
    const profile = await this.#profileFor(profileId);
    const commands = { claude: ['auth', 'login'], codex: ['login'], devin: ['auth', 'login'], pi: [] };
    const args = Object.hasOwn(commands, profile?.engine) ? commands[profile.engine] : null;
    if (!args || profile.disabled || profile.wraps) throw new Error('Open this agent account in a terminal on this machine to sign in.');
    const spec = materialize(profile);
    const quote = word => "'" + String(word).replaceAll("'", "'\"'\"'") + "'";
    // The command leaves a file when it ends well: a CLI can call a login
    // that its service refused "signed in", before and after.
    const marker = join(HELM_DIR, 'sign-in', randomBytes(8).toString('hex'));
    const leave = process.platform === 'win32' ? '' : ` && mkdir -p ${quote(dirname(marker))} && touch ${quote(marker)}`;
    const before = await this.#signInState(profile) === 'authenticated';
    const terminal = await this.integrationTerminal({ cwd: '~', title: `Sign in to ${profile.id}`, env: spec.env,
      command: [spec.cmd, ...args].map(quote).join(' ') + leave });
    terminal.signIn = { profileId: profile.id, marker, before, at: Date.now() };
    this.#save();
    void this.#afterSignIn(terminal, profile);
    return terminal;
  }

  async #signInState(profile) {
    return (await this.launchAuth([profile], { refresh: true }).catch(() => new Map())).get(profile.id) ?? 'unknown';
  }

  /** The owner signs in: then every chat that stopped for this account goes on by itself. */
  async #afterSignIn(terminal, profile) {
    const { marker, before, at } = terminal.signIn;
    while (this.#index.has(terminal.id) && Date.now() - at < SIGN_IN_WAIT_MS) {
      await new Promise((resolve) => setTimeout(resolve, this.signInPollMs).unref?.());
      const ended = existsSync(marker);
      if (!ended && before) continue;
      const now = await this.#signInState(profile);
      // Some CLIs cannot say who is signed in: then the command's own end counts.
      if (now !== 'authenticated' && !(ended && now !== 'unauthenticated')) continue;
      for (const s of [...this.#index.values()]) {
        if (s.profileId !== profile.id || s.recovery?.errorCode !== 'account_auth_required' || s.archived) continue;
        await this.recover(s.id).catch((error) => this.log(`[${s.id}] could not go on after the sign-in: ${error.message}`));
      }
      break;
    }
    rmSync(marker, { force: true });
    delete terminal.signIn;
    this.#save();
  }

  async #startTerminal({ dir, profileId, title, env, parent = null, originHandoffId = null, size = null, reservedSessionId, program, chatWorktree }) {
    this.#rewinder.assertRewindUnlocked(null, dir);
    const session = {
      id: reservedSessionId ?? randomBytes(6).toString('hex'),
      pty: true,
      chatWorktree,
      profileId,
      engine: 'shell',
      cwd: dir,
      title: title || this.#nextTerminalName(),
      titleBy: title ? 'user' : null,
      status: 'shell',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      parent: parentLink(parent),
      originHandoffId: originHandoffId || undefined,
    };
    // Registered before the await, not after: the name is taken from this
    // same index, and two terminals opened at once would otherwise both read
    // it before either had been added, and both be called "Terminal 1".
    this.#index.set(session.id, session);
    try {
      // Opened at the size the app draws at, so the first prompt fits it.
      const fits = size?.cols > 0 && size?.rows > 0 ? { cols: size.cols, rows: size.rows } : {};
      await this.terminals.open(session.id, { cwd: dir, ...program, ...fits,
        env: program ? { ...env, HELM_NATIVE_BYPASS: '1' } : env });
    } catch (err) {
      this.#forgetSession(session.id);
      throw err;
    }
    this.#save();
    this.emit('session', session);
    return session;
  }

  // ---------------------------------------------------------- headless agents

  async #startDriven({ reservedSessionId, cwd, quick = false, profile, title, model, effort, mode, speed, auto, brain = false, engineSessionId = null, transcript = null, parent = null, originHandoffId = null, forkFrom = null, delegation = null, originAutomationId = null, cloning = null, own = null, startRetrySafe = false, chatWorktree = null, launchNotice }) {
    this.#rewinder.assertRewindUnlocked(null, cwd ? expand(cwd) : null);
    const id = reservedSessionId ?? randomBytes(6).toString('hex');
    // The chat's own worktree, before its agent starts there. When it
    // cannot be made the chat still starts, in the folder asked for, and
    // says why.
    const made = own ? await this.#worktrees.make(own, id) : null;
    // Named after the folder asked for, not the worktree's generated one.
    const named = cwd ? expand(cwd) : null;
    if (made?.record) cwd = made.cwd;
    // A quick chat's folder is made for it, empty, and named by its id. A
    // branch of one keeps its parent's: the CLI files a conversation under
    // the folder it ran in, so that is where the copy has to be read from.
    if (quick && !cwd) {
      cwd = quickDir(id);
      mkdirSync(cwd, { recursive: true, mode: 0o700 });
    }
    // The folder itself, not a symlink to it: the CLI files its history
    // under the real path, and a symlink removed later left the chat with
    // a path that no longer led anywhere.
    const dir = realFolder(expand(cwd));
    const session = {
      id,
      driver: profile.engine,
      profileId: profile.id,
      launchNotice: launchNotice || undefined,
      engine: profile.engine,
      model: model || null,
      effort: effort || null,
      mode: mode || (auto != null ? modeFromAuto(profile.engine, auto) : defaultMode(profile.engine)),
      speed: speed || null,
      cwd: dir,
      // A quick chat's folder name is its id, which says nothing; it waits
      // for the agent or the first prompts to name it.
      title: title || (quick ? 'Sketch' : `${named.split('/').pop() || named}`),
      titleBy: title ? 'user' : null,
      quick: quick || undefined,
      // The brain is a thread like any other - same driver, same events, same
      // permission cards - marked so that it can be found again and so that
      // `input` knows to put the network's state in front of what is typed.
      brain: brain || undefined,
      notifyDone: !delegation,
      delegation: delegation || undefined,
      status: 'idle',
      // Set when picking up a conversation the CLI already has: the driver
      // reads this as "resume", not "start".
      engineSessionId,
      transcript,
      ...(profile.engine === 'codex' && this.nativeDiscovery && nativeCodexSocket(profile)
        ? { nativeSocket: nativeCodexSocket(profile), nativeManaged: true, shared: true } : {}),
      // A branch's first conversation is a copy of another's; cleared once it
      // has had a turn of its own.
      forkFrom: forkFrom || undefined,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      parent: parentLink(parent),
      originAutomationId: originAutomationId || undefined,
      originHandoffId: originHandoffId || undefined,
      chatWorktree: made?.record ? { ...made.record, ...(own.setup ? { setup: 'running' } : {}) } : chatWorktree || undefined,
    };
    if (made?.error) {
      this.#index.set(session.id, session);
      this.#worktrees.say(session, made.error);
    }
    if (session.chatWorktree?.setup) {
      // Like a clone: listed and open at once, saying it is setting up;
      // the agent starts once the repo's setup command is done.
      session.status = 'starting';
      this.#index.set(session.id, session);
      this.#save();
      this.emit('session', session);
      this.#setUp(session, own.setup);
      return session;
    }
    if (cloning) {
      // Listed and open straight away, so the owner can write in it or
      // leave it; the agent starts in the folder once the repo is in, and
      // what was sent meanwhile goes to it then.
      session.status = 'starting';
      session.clone = { repo: cloning.job.repo, login: cloning.login, state: 'cloning', percent: cloning.job.percent ?? 0 };
      this.#index.set(session.id, session);
      this.#save();
      this.emit('session', session);
      void this.#followClone(session, cloning.job);
      return session;
    }
    this.#index.set(session.id, session);
    if (reservedSessionId) this.#saveStart(session.id);
    let driver = null;
    try {
      driver = await this.#driver(session);
      await driver.start();
      // An alias can come back as a full model ID. Only a confirmed
      // refusal can invalidate the account default, never a timeout or rename.
      if (model && driver.refusedModel === model && session.model !== model) {
        try {
          const prefs = modelPrefs(profile);
          if (prefs?.default === model) {
            this.log(`[${session.id}] dropping stale ${profile.engine} default model ${model}`);
            saveModelPrefs(profile, { default: null, approved: prefs.approved });
          }
        } catch { /* a read-only config still gets the session's correction */ }
      }
      // A fresh session takes whatever id the driver minted; a resumed one
      // already had the id that made it a resume, and must keep it.
      session.engineSessionId = engineSessionId ?? driver.engineSessionId;
      if (!session.engineSessionId) throw new Error(`${profile.label || profile.engine} did not create an engine session`);
      // Claude writes nothing to disk until its first message, so until then
      // its id cannot be resumed - a driver rebuilt early (a new effort, a
      // restart) has to start it again instead.
      if (!engineSessionId && !forkFrom) session.unsent = true;
      this.#save();
      this.emit('session', session);
      return session;
    } catch (err) {
      // A failed handshake must not leave a phantom row (or an agent process)
      // behind. The old path persisted the shell before awaiting ACP and
      // returned it with engineSessionId null when startup went wrong.
      this.#drivers.delete(session.id);
      this.#forgetSession(session.id);
      this.#deliveryState.clear(session.id);
      driver?.removeAllListeners?.('event');
      let stopped = true;
      await Promise.resolve(driver?.kill?.()).catch(() => { stopped = false; });
      this.#dropQuickDir(session);
      await this.#worktrees.dropped(session);
      this.#save();
      // No prompt has run. Plain fresh starts can repeat after full cleanup.
      // Clone, worktree and resumed starts keep their setup reservations.
      if (stopped && startRetrySafe && !engineSessionId && !forkFrom) err.startRetrySafe = true;
      throw err;
    }
  }

  /** sessionId -> a driver being created, so concurrent callers share it. */
  #driverStarts = new Map();

  /** sessionId -> the clone running for a chat that started with one. */
  #clones = new Map();

  /** Started with a repo that is not in yet: no agent, and what is sent waits. */
  #preparing(s) { return (!!s.clone && s.clone.state !== 'done') || s.chatWorktree?.setup === 'running'; }

  /** The clone's bar while it runs, then the agent in the new folder. */
  async #followClone(s, job) {
    this.#clones.set(s.id, job);
    let shown = 0;
    const stop = job.onProgress((j) => {
      if (this.#index.get(s.id) !== s || s.clone?.state !== 'cloning') return;
      s.clone.percent = j.percent;
      // Every open app gets each update; twice a second is plenty for a bar.
      if (Date.now() - shown < 500) return;
      shown = Date.now();
      this.emit('session', s);
    });
    await job.done;
    stop();
    if (this.#clones.get(s.id) === job) this.#clones.delete(s.id);
    if (this.#index.get(s.id) !== s) return;
    if (job.state !== 'done') {
      s.clone = { ...s.clone, state: 'failed', error: job.error || 'The clone failed.' };
      s.status = 'idle';
      s.updatedAt = Date.now();
      this.#save();
      this.emit('session', s);
      return;
    }
    await this.#startAfterClone(s);
  }

  async #startAfterClone(s) {
    s.clone = { ...s.clone, state: 'done', percent: 100, error: undefined, dismissed: undefined };
    s.status = 'starting';
    this.emit('session', s);
    // The repo is in; only the agent has to be tried again.
    await this.#startPrepared(s, (err) => { s.clone = { ...s.clone, state: 'failed', cloned: true, error: `The agent did not start: ${err.message}` }; });
  }

  /** The repo's setup command, then the agent; a stopping daemon leaves both for the next one. */
  #setUp(s, command) {
    void this.#worktrees.setup(s, command).then((done) => {
      if (done && this.#index.get(s.id) === s) return this.#startPrepared(s);
    });
  }

  /** The agent of a chat that had something to do first (a clone, a setup command). */
  async #startPrepared(s, failed = (err) => this.#worktrees.say(s, `The agent did not start: ${err.message}`)) {
    let driver = null;
    try {
      driver = await this.#driver(s);
      await driver.start();
      s.engineSessionId = driver.engineSessionId;
      if (!s.engineSessionId) throw new Error('it did not open a conversation');
      s.unsent = true;
      if (s.status === 'starting') s.status = 'idle';
    } catch (err) {
      this.#drivers.delete(s.id);
      driver?.removeAllListeners?.('event');
      await Promise.resolve(driver?.kill?.()).catch(() => {});
      if (this.#index.get(s.id) !== s) return;
      failed(err);
      s.status = 'idle';
    }
    s.updatedAt = Date.now();
    this.#save();
    this.emit('session', s);
    this.#delivery.pump(s);
  }

  /** "Try again" on a chat whose clone, or whose agent after it, failed. */
  async retryClone(id) {
    const s = this.get(id);
    if (!s.clone || s.clone.state !== 'failed') return { ok: true };
    if (s.clone.cloned) { void this.#startAfterClone(s); return { ok: true }; }
    // A clone cut off half way can be cleared: this chat made that folder.
    const job = await this.cloner.begin({ repo: s.clone.repo, target: s.cwd, login: s.clone.login ?? undefined, partialOk: true });
    s.clone = { ...s.clone, state: 'cloning', percent: 0, error: undefined, dismissed: undefined };
    s.status = 'starting';
    this.#save();
    this.emit('session', s);
    if (job.state === 'done') void this.#startAfterClone(s);
    else void this.#followClone(s, job);
    return { ok: true };
  }

  restartSavedChat(s, before = this.events.last(s.id)) {
    s.engineSessionId = null;
    if (this.machineInputDelivery?.enabled !== true) {
      this.#save();
      return;
    }
    s.transcript = null;
    s.savedHistoryBefore = before;
    s.launchNotice = 'The agent lost its saved history. Helm starts a fresh conversation here with recent messages from this chat.';
    this.#save();
    this.emit('session', s);
  }

  async #profileFor(id, engine) {
    const profiles = await getProfiles();
    const saved = profiles.find((p) => p.id === id);
    if (!this.localModelAccounts || !id?.startsWith('local-') || (saved && !saved.localModel)) return saved;
    const active = await this.localModelAccounts.sync(profiles.filter((p) => !p.localModel));
    const profile = active.find((p) => p.id === id && (!engine || p.engine === engine))
      ?? (engine === 'pi' ? active.find((p) => p.id === `${id}@pi` && p.engine === engine) : null);
    if (!profile) throw new Error(`The model account ${id} is unavailable. Check helm models list.`);
    return profile;
  }

  async prepareLaunch(profileId, model, { pinned = false } = {}) {
    const wanted = await this.#profileFor(profileId);
    if (this.machineInputDelivery?.enabled !== true) {
      if (!wanted) throw new Error(`unknown profile: ${profileId}`);
      return { profile: wanted, model };
    }
    if (!wanted || wanted.disabled) throw new Error(`unknown profile: ${profileId}`);
    const windows = profile => {
      const readings = this.limits.windows(profile);
      const latest = Math.max(0, ...readings.map(w => w.at ?? 0));
      const reset = [...this.#index.values()].find(s => s.profileId === profile.id
        && s.recovery?.kind === 'limited' && s.recovery.at >= latest && s.recovery.resetAt > Date.now())?.recovery.resetAt;
      return reset ? [...readings, { used: 100, resetsAt: reset / 1000 }] : readings;
    };
    const checkAuth = async (profiles, options) => {
      let timer;
      try {
        return await Promise.race([this.launchAuth(profiles, { waitMs: this.launchAuthWaitMs, ...options }),
          new Promise(resolve => { timer = setTimeout(() => resolve(new Map(profiles.map(p => [p.id, 'checking']))), this.launchAuthWaitMs); })]);
      } finally { clearTimeout(timer); }
    };
    const auth = await checkAuth([wanted], { retrySignedOut: true });
    const signedOut = auth.get(wanted.id) === 'unauthenticated';
    const limited = launchLimitReached(windows(wanted));
    let profile = wanted, notice;
    const candidatesForTool = async () => {
      if (pinned) return [];
      const hidden = new Set(pickerPrefs().hidden);
      return (await getProfiles()).filter(p => p.engine === wanted.engine && p.id !== wanted.id && !p.disabled && !hidden.has(accountKey(p)));
    };
    // A slow check does not override the owner's selected account.
    if (signedOut || limited) {
      const candidates = await candidatesForTool();
      const statuses = new Map(await Promise.all(candidates.map(async p => [p.id, (await checkAuth([p])).get(p.id)])));
      statuses.set(wanted.id, auth.get(wanted.id));
      ({ profile, notice } = launchAccount(wanted, candidates, statuses, windows));
    }
    let pick = await this.prepareLaunchModel(profile, model);
    if (pick.signedOut && !pinned && profile === wanted) {
      const alternatives = await candidatesForTool();
      const choices = await Promise.all(alternatives.map(async p => [p, await this.prepareLaunchModel(p, model)]));
      const statuses = new Map([[wanted.id, 'unauthenticated'], ...choices.map(([p, candidate]) =>
        [p.id, candidate.signedOut ? 'unauthenticated' : candidate.available ? 'authenticated' : 'unknown'])]);
      ({ profile, notice } = launchAccount(wanted, alternatives, statuses, windows));
      pick = choices.find(([p]) => p.id === profile.id)[1];
    }
    if (pick.signedOut) throw Object.assign(new Error(`${profile.id} has no AI provider signed in. Sign in on this machine and try again.`), { code: 'account_sign_in' });
    return { profile, model: pick.model, notice: [notice, pick.notice].filter(Boolean).join(' ') };
  }

  async prepareLaunchModel(profile, model) {
    if (profile.localModel) return { model: model || profile.localModel.selector, available: true };
    const engine = ENGINES[profile.engine], spec = materialize(profile);
    const home = spec.env?.[engine?.homeEnv] ?? engine?.defaultHome;
    const launcher = profile.wraps ? { cmd: spec.cmd, args: spec.args } : null;
    const explicit = model;
    let preferred = modelPrefs(profile)?.default;
    model ||= preferred;
    const accountCatalog = ['opencode', 'opencode2', 'codex', 'pi'].includes(profile.engine);
    const held = peekModels(profile.engine, home, launcher, { launchCheck: true });
    let catalog = accountCatalog ? peekModels(profile.engine, home, launcher, { fresh: true, launchCheck: true }) : held;
    if (accountCatalog && ((!catalog && (model || profile.engine !== 'codex'))
      || profile.engine === 'pi' && catalog?.selectableModels?.length === 0
      || model && catalog?.selectableModels && !catalog.selectableModels.includes(model))) {
      let timer;
      try {
        catalog = await Promise.race([
          this.launchModels(profile.engine, home, spec.env, launcher, { refresh: !!held, launchCheck: true }).catch(() => null),
          new Promise(resolve => { timer = setTimeout(resolve, 5000, null); }),
        ]);
      } finally { clearTimeout(timer); }
    }
    if (!explicit) {
      try { followNewModels(profile, catalog); } catch { /* use the saved default */ }
      preferred = modelPrefs(profile)?.default;
      model = preferred;
    }
    const available = catalog?.selectableModels?.length > 0;
    return { ...launchModel(model || catalog?.startModel, catalog, preferred), available,
      signedOut: profile.engine === 'pi' && catalog?.selectableModels?.length === 0 };
  }

  /**
   * The live driver for a session, starting (or resuming) one if needed.
   *
   * One at a time per session: a message sent while a restart is still
   * rebinding the surviving process otherwise built a second driver on the
   * same process - two readers of one pipe, and two writers into one thread.
   */
  #driver(s) {
    const retiring = this.#retiring.get(s.id);
    if (retiring) return retiring.then(() => this.#driver(s));
    const live = this.#drivers.get(s.id);
    if (live) return Promise.resolve(live);
    let pending = this.#driverStarts.get(s.id);
    if (!pending) {
      pending = this.#createDriver(s);
      this.#driverStarts.set(s.id, pending);
      const done = () => { if (this.#driverStarts.get(s.id) === pending) this.#driverStarts.delete(s.id); };
      pending.then(done, done);
    }
    return pending;
  }

  async #createDriver(s) {
    if (this.#preparing(s)) throw new Error(s.chatWorktree?.setup === 'running' ? 'The worktree is still being set up.' : 'The repo is not cloned yet.');
    const numbered = this.machineInputDelivery?.enabled === true;
    let d;
    // A thread opened from local history can outlive the provider's
    // transcript. If a previous attempt already proved its id is missing,
    // resend as a fresh conversation instead of retrying the same dead id.
    if (s.engine === 'claude' && missingClaudeConversation(
      this.events.tail(s.id).findLast((e) => e.type === 'turn.done' && e.status === 'error')?.error,
      s.engineSessionId,
    )) {
      if (numbered) this.restartSavedChat(s);
      else { s.engineSessionId = null; this.#save(); }
    }
    const profile = await this.#profileFor(s.profileId, s.engine);
    if (!profile) throw new Error(`the account for this session (${s.profileId}) is gone`);
    const spec = materialize(profile);
    // A quick chat's folder is helm's own; if it went missing (cleaned by
    // hand), an empty one is as good as the old one.
    if (s.quick && isQuickDir(s.cwd)) mkdirSync(expand(s.cwd), { recursive: true, mode: 0o700 });
    // A chat's own worktree is removed once merged; reopened, it is rebuilt.
    const hosted = numbered && this.procs.hasProc?.(hostedProcId(s, spec));
    let runIn = s.cwd;
    if (!numbered || !s.nativeSocket && !s.external) {
      try { await this.#worktrees.ensure(s); }
      catch (err) {
        if (existsSync(expand(s.cwd))) throw err;
        this.log(`[${s.id}] ${err.message}`);
      }
      // A shared Codex process can be alive for a different chat. This
      // chat still needs a usable folder if Codex has to open it again.
      if (!s.external && (!hosted || s.engine === 'codex')) {
        runIn = await this.#folders.prepare(s, profile);
        if (numbered) checkChatFolder(runIn);
      }
    }
    if (numbered && s.hasInput && s.engineSessionId && !hosted && !s.nativeSocket && !s.external && !s.forkFrom && !s.delegation?.codexFork) {
      const history = await this.findSavedHistory(s.engine, s.engineSessionId, spec.env, s.transcript);
      if (history.path && history.path !== s.transcript) { s.transcript = history.path; this.#save(); }
      if (history.missing) this.restartSavedChat(s);
    }
    // The brain's tools are the `helm` command, so which `helm` it finds is
    // the whole question. Give it this daemon's own, ahead of the installed
    // one: a machine that has not been upgraded yet would otherwise hand the
    // brain a CLI that does not have the verbs its brief promises.
    // Every headless agent can reach the network CLI. Brains get the same
    // binary, but ordinary sessions need it too for `helm handoff`: an agent
    // should be able to move its work to another machine without a special
    // kind of conversation. The identity variables let that command recover
    // the current session and its working folder without trusting prose.
    // The mode is deliberately not among them: it changes while a session
    // runs, so a stale copy in the environment would outrank the live
    // record - `helm handoff` asks the session itself instead.
    spec.env = {
      ...spec.env,
      PATH: pathWithShim(spec.env?.PATH),
      HELM_SESSION_ID: s.id,
      HELM_PROFILE_ID: s.profileId,
      HELM_ENGINE: s.engine,
      HELM_CWD: runIn,
    };
    d = this.makeDriver(s.driver, {
      deliveryMode: () => this.machineInputDelivery?.enabled === true || this.inputDelivery?.hasPending?.(s.id) === true,
      cmd: spec.cmd, env: spec.env, args: spec.args, cwd: runIn,
      model: s.nativeSocket && !s.nativeManaged ? null : s.model, effort: s.nativeSocket && !s.nativeManaged ? null : s.effort,
      // A reported native policy is for display. Rejoining must not turn it
      // into a policy override; the provider terminal owns that configuration.
      mode: s.nativeSocket && !s.nativeManaged ? null : s.mode, speed: s.nativeSocket && !s.nativeManaged ? null : s.speed ?? (s.normalSpeed ? 'default' : null),
      engineSessionId: s.engineSessionId,
      nativeSocket: s.nativeSocket,
      nativeManaged: s.nativeManaged,
      projectSelected: s.quick === false,
      unsent: !!s.unsent,
      // helm's brief to the agent - which CLI accounts it can delegate to -
      // as standing instructions rather than glued onto the owner's first
      // message, where it read as something they had typed.
      // A hidden helper is asked one question with all it needs; the brief
      // would only cost it tokens.
      instructions: DRIVERS[s.driver]?.takesInstructions && !s.delegation?.hidden ? (this.delegationBrief?.(s) || null) : null,
      forkFrom: s.forkFrom,
      helperFork: s.delegation?.codexFork,
      helperHistory: s.delegation?.codexFork ? () => readCodexHelperHistory(join(this.events.dir, `${s.id}.jsonl`)) : null,
      transcript: s.transcript,
      ...(numbered && s.hasInput && !s.external && !s.forkFrom && !s.delegation?.codexFork && s.engine === 'codex'
        ? { readSavedHistory: (id, path) => this.findSavedHistory('codex', id, spec.env, path) } : {}),
      monitorOnly: !!s.external,
      delegated: !!s.delegation,
      // Held on the proc host, the process outlives this daemon. The
      // getters answer what the log still has open - read only when the
      // driver actually finds its process there to rebind.
      procHost: this.procs, procId: s.rewindProcId || s.id,
      claudeCommands: s.claudeCommands,
      claudeCapabilities: s.claudeCapabilities,
      openTurn: () => (s.driver === 'webchat' && this.#resumer.webchatDispatch(s, this.events.tail(s.id, 0))
        || this.events.activeTurn(s.id))?.turnId ?? null,
      pendingEvents: () => this.agentCards(s.id),
      resumeEvents: () => this.events.tail(s.id, 0),
      log: (m) => this.log(`[${s.id}] ${m}`),
    });
    // A hosted CLI can survive a restart in the original sketch folder.
    d.inSketch = !!s.quick || (s.quick === false && s.engine !== 'codex' && !!this.procs.hasProc?.(s.id));
    return this.#bindDriver(s, d, profile);
  }

  #bindDriver(s, d, profile) {
    this.#drivers.set(s.id, d);
    // A CLI can accept input while its command is still running. Keep the
    // command separate from both the input state and the number of helpers.
    d.on('background', (background, commands, listed) => {
      if (this.#drivers.get(s.id) !== d || this.#index.get(s.id) !== s) return;
      this.#stillBusy(s, d);
      if (commands) s.claudeCommands = commands;
      const rows = this.#commandRows(s, listed ?? (commands ?? []).map(([id, tool]) => ({ id, tool })));
      const moved = JSON.stringify(rows) !== JSON.stringify(s.backgroundCommands ?? []);
      s.backgroundCommands = rows;
      if (moved || !!s.team?.background !== background) this.#delegation.refreshTeam(s, { background });
      else if (!commands) return;
      this.#save();
    });
    d.on('activity', () => {
      if (this.#drivers.get(s.id) === d) this.inputDelivery?.activity(s.id);
    });
    d.on('historyMissing', () => {
      if (this.#drivers.get(s.id) === d) this.restartSavedChat(s);
    });
    d.on('event', (e) => {
      if ((e.type === 'item.update' || e.type === 'item.done') && this.#drivers.get(s.id) === d) this.#stillBusy(s, d);
      if (e.type === 'limits' && this.#drivers.get(s.id) === d) {
        s.lastLimits = mergeUsageLimits(s.lastLimits, e);
        try { this.limits.record(accountKey(profile), e); }
        catch (err) { this.log(`account limits: ${err.message}`); }
      }
      this.#driverEvents.onDriverEvent(s, d, e);
      if (e.status === 'idle' && (e.type === 'status' || e.type === 'subagent.status')
        && this.#drivers.get(s.id) === d) void d.refreshBackground?.();
    });
    // Both CLIs announce what they actually started with. Keep it: when the
    // owner has not picked a model, this is the only way to say which one is
    // running instead of showing the word "model". It is reported, not
    // chosen, so it stays separate from `model` and never becomes an
    // argument on the next launch.
    d.on('init', (info) => {
      // An adopted idle driver need not emit a status change.
      if (this.#drivers.get(s.id) === d) void d.refreshBackground?.();
      if (!info) return;
      let changed = false;
      if (s.nativeManaged && s.nativeSocket && !d.nativeSocket) {
        delete s.nativeSocket; delete s.nativeManaged; delete s.shared;
        changed = true;
      }
      if (d.transcript && s.transcript !== d.transcript) { s.transcript = d.transcript; changed = true; }
      if (s.delegation?.codexFork && d.engineSessionId && s.engineSessionId !== d.engineSessionId) {
        s.engineSessionId = d.engineSessionId;
        changed = true;
      }
      for (const [key, target] of [['model', 'engineModel'], ['effort', 'engineEffort'], ['effortKeepsCache', 'effortKeepsCache'], ['modelSwitchSignal', 'modelSwitchSignal']]) {
        // A partial init must not erase settings another provider event reported.
        if (info[key] === undefined) continue;
        if (s[target] !== info[key]) { s[target] = info[key]; changed = true; }
        if (['pi', 'omp'].includes(s.engine) && s[key] != null && typeof info[key] === 'string' && s[key] !== info[key]) {
          s[key] = info[key]; changed = true;
        }
      }
      if (info.claudeCapabilities && `${s.claudeCapabilities}` !== `${info.claudeCapabilities}`) {
        s.claudeCapabilities = info.claudeCapabilities;
        changed = true;
      }
      const mode = reportedMode(s.engine, info);
      if (mode && s.mode !== mode) { s.mode = mode; changed = true; }
      if (!changed) return;
      if (this.#index.has(s.id)) this.#save();
      this.emit('session', s);
    });
    return d;
  }

  #settled(id) {
    clearTimeout(this.#deliveryState.clearSettling(id));
  }

  /**
   * Stop an idle agent so its next start reads the chat's record again (a
   * new folder). False, and nothing stopped, while it has work in hand.
   */
  async #release(s) {
    await this.#retiring.get(s.id);
    const d = this.#drivers.get(s.id);
    if (!d) return true;
    if (d.status !== 'idle' || s.status !== 'idle' || d.pending?.size || s.team?.background || d.backgroundTasks > 0 || d.pendingSteerInputs?.length
      || this.#deliveryState.isSending(s.id) || this.#deliveryState.hasQueue(s.id) && !waitingForFolder(s)
      || this.events.pending(s.id).length || this.events.activeTurn(s.id)) return false;
    clearTimeout(this.#reapers.get(s.id));
    this.#reapers.delete(s.id);
    const retiring = Promise.resolve().then(() => d.kill()).then(() => {
      if (this.#drivers.get(s.id) === d) this.#drivers.delete(s.id);
      if (this.#index.has(s.id)) this.emit('session', { ...wire(s), alive: false });
    }).finally(() => { if (this.#retiring.get(s.id) === retiring) this.#retiring.delete(s.id); });
    this.#retiring.set(s.id, retiring);
    await retiring.catch((err) => this.log(`[${s.id}] could not stop the agent: ${err.message}`));
    return !this.#drivers.has(s.id);
  }

  /** Point a chat at another folder; `all` moves the other chats of its folder too. */
  async changeFolder(id, folder, options) {
    const result = await this.#folders.change(id, folder, options);
    const waiting = result.moved.map(chatId => this.get(chatId)).filter(waitingForFolder);
    for (const chat of waiting) {
      delete chat.recovery;
      chat.queuePaused = false;
    }
    if (waiting.length) {
      this.#save();
      for (const chat of waiting) {
        this.emit('session', chat);
        this.#delivery.pump(chat);
      }
    }
    return { ...result, session: wire(result.session) };
  }

  /**
   * A background job reported while its agent is idle. The agent wakes a
   * moment later to read the result, so its idle wait starts again. Without
   * this, a check in that gap closed a working helper (2026-12-25).
   */
  #stillBusy(s, d) {
    if (d.status === 'idle' && !this.#retiring.has(s.id)) this.#reap(s, 'idle');
  }

  /** Finished children release their runtime quickly; their conversation stays resumable. */
  #reap(s, status) {
    if (this.#stopped) return;
    // A turn just ended: its work may have been merged back.
    if (status === 'idle' && s.chatWorktree) setTimeout(() => void this.#worktrees.tidy(s), 3000).unref?.();
    clearTimeout(this.#reapers.get(s.id));
    this.#reapers.delete(s.id);
    // An ephemeral helper stays loaded only while its native client stays
    // connected. Helpers share one held proxy per Codex account.
    if (s.delegation?.codexFork) return;
    if (status !== 'idle' || (s.shared && !s.delegation) || !this.#drivers.has(s.id)) return;
    const t = setTimeout(() => {
      this.#reapers.delete(s.id);
      const d = this.#drivers.get(s.id);
      if (!d || d.status !== 'idle' || s.status !== 'idle' || this.#retiring.has(s.id)) return;
      if (this.#deliveryState.isSending(s.id) || this.#deliveryState.hasQueue(s.id) || d.pending?.size
        || this.events.pending(s.id).length || this.events.activeTurn(s.id) || this.hasActiveDelegations(s.id) || d.pendingSteerInputs?.length
        // A background command or watch it is waiting on dies with it.
        || d.backgroundTasks > 0) {
        this.#reap(s, 'idle'); return;
      }
      // A slow read must not block a new prompt. Only the actual release
      // takes the retirement lock; recheck the chat after the read returns.
      void Promise.resolve().then(() => d.canRelease?.() ?? true).then(eligible => {
        if (this.#stopped || this.#drivers.get(s.id) !== d || this.#reapers.has(s.id)) return;
        if (!eligible || d.status !== 'idle' || s.status !== 'idle'
          || this.#deliveryState.isSending(s.id) || this.#deliveryState.hasQueue(s.id)
          || d.pending?.size || this.events.pending(s.id).length || this.events.activeTurn(s.id)
          || this.hasActiveDelegations(s.id) || d.backgroundTasks > 0 || d.pendingSteerInputs?.length) {
          this.#reap(s, s.status); return;
        }
        const retiring = Promise.resolve().then(() => d.kill()).then(() => {
          if (this.#drivers.get(s.id) === d) this.#drivers.delete(s.id);
          // Codex does not save a rollout until the first prompt. A new,
          // untouched chat must start fresh after its empty runtime closes.
          if (s.engine === 'codex' && s.unsent && !s.hasInput && !s.external && !s.nativeSocket) {
            s.engineSessionId = null; s.transcript = null; this.#save();
          }
          if (this.#index.has(s.id)) this.emit('session', { ...wire(s), alive: false });
        }, error => this.log(`[${s.id}] could not release idle provider: ${error.message}`)).finally(() => {
          if (this.#retiring.get(s.id) === retiring) this.#retiring.delete(s.id);
          if (this.#drivers.get(s.id) === d && this.#index.has(s.id)) this.#reap(s, s.status);
        });
        this.#retiring.set(s.id, retiring);
      }).catch(error => {
        this.log(`[${s.id}] could not check the idle agent: ${error.message}`);
        this.#reap(s, s.status);
      });
    }, s.delegation ? this.delegationIdleMs : IDLE_REAP_MS);
    t.unref?.();
    this.#reapers.set(s.id, t);
  }

  // Conversations a CLI recorded on its own (session-external.js)
  resumeExternal(options) { return this.#external.resumeExternal(options); }
  takeOver(id) { return this.#external.takeOver(id); }
  cancelTakeOver(id) { return this.#external.cancelTakeOver(id); }
  connect(id) { return this.#external.connect(id); }

  /**
   * This machine's contribution to the digest: its live sessions, each with
   * the line `brain.js` derives from its event log. Separate from `list()`
   * on purpose - `list()` is polled by every paired device every 15 seconds,
   * and reading every session's event tail is not something to do on that
   * schedule for people who are not asking for it.
   */
  async digest() {
    const rows = await this.list({ includeDelegations: true });
    // Read each chat's line with pauses first: 530 at once, after a restart,
    // stopped Helm for 6 s. `localDigest` then finds them all read.
    const { due, breathe } = breather();
    for (const s of rows) {
      if (due()) await breathe();
      if (hasDigestLine(s)) try { digestLine(this.events, s.id); } catch { /* no line for this chat */ }
    }
    const sessions = localDigest(rows, this.events);
    // Saved in every machine's snapshot, so `helm pickup` can still match an
    // offline machine's chats to a project.
    const keys = await projectKeysFor(sessions.map((s) => s.cwd));
    return { sessions: sessions.map((s) => (keys[s.cwd]?.length ? { ...s, project: keys[s.cwd] } : s)) };
  }

  /** Preserve former machine brains as ordinary conversations. */
  retireBrains() {
    let changed = false;
    for (const s of this.#index.values()) {
      if (!s.brain) continue;
      delete s.brain;
      changed = true;
    }
    if (changed) this.#save();
  }

  setBrainVersion(id, version) {
    this.get(id).brainVersion = version;
    this.#save();
  }

  /** A missing provider thread can be renewed without deleting Helm history. */
  async resetBrainProvider(id) {
    const s = this.get(id);
    if (!s.brain || s.external || s.nativeSocket || ['working', 'blocked'].includes(s.status)) {
      throw new Error('Only an idle Helm brain with a missing provider conversation can be renewed.');
    }
    const d = this.#drivers.get(id);
    this.#drivers.delete(id);
    d?.removeAllListeners?.();
    await d?.kill?.();
    s.brainPreviousThread = s.engineSessionId;
    s.engineSessionId = null;
    delete s.brainVersion;
    delete s.unsent;
    s.status = 'idle';
    this.#save();
  }

  /** The network brain's thread, only on its home VM. */
  brainSession() {
    for (const s of this.#index.values()) if (s.brain && !s.archived && s.status !== 'exited') return s;
    return null;
  }

  /**
   * Events after `since`, plus what is still waiting on a person.
   *
   * Capped per call: an old chat holds up to 2000 events and a single reply
   * that large is megabytes - enough to exceed the WebRTC data-channel limit
   * even fragmented (and slow over the relay too). Callers page with
   * `since` until `hasMore` is false; each page's last `seq` is the next
   * `since`.
   */
  /**
   * The conversation as a client should see it.
   *
   * `tail` is what an app opening a chat asks for - the end of it - and
   * `before` is how it walks back from there. A plain `since` still pages
   * forward, which is what a client with a cached log wants: everything that
   * happened while it was away. Every shape is budgeted in bytes by
   * `events.window`, so no reply is ever too big to arrive.
   */
  history(id, { since = 0, limit = 500, tail = 0, before = 0, pageBytes = 0, deferOutput = false, have = null, background = false, photos = true } = {}) {
    const s = this.get(id);
    const back = tail > 0 || before > 0;
    const options = {
      since,
      before,
      deferOutput,
      photos,
      tail: tail ? Math.max(1, Math.min(Number(tail), 1000)) : 0,
      // A device fetching a whole chat behind the first screen asks for
      // bigger pages: each page redraws the chat, so 17 small ones stalled
      // a phone 17 times.
      ...(Number(pageBytes) > 0 ? { maxBytes: Math.max(16_000, Math.min(Number(pageBytes), 1_000_000)) } : {}),
    };
    if (background) return this.events.readWindow(s.id, options).then(page => this.#historyPage(this.get(id), page, back, limit, tail > 0 && have));
    return this.#historyPage(s, this.events.windowPage(s.id, options), back, limit, tail > 0 && have);
  }

  #historyPage(s, { window: w, pending, last }, back, limit, have) {
    // `limit` caps a page read forwards. A window taken from the end is
    // already bounded by `tail` and by the byte budget, and slicing it here
    // would cut the newest events off - the ones it was asked for.
    const capped = Math.max(1, Math.min(Number(limit) || 500, 1000));
    let events = back ? w.events : w.events.slice(0, capped);
    // The device holds the chat up to `have.last`. When an event it names is
    // the same one here, inside this unbroken window, only the rest goes.
    if (Number.isSafeInteger(have?.last) && have.last <= last && w.firstSeq <= have.seq
      && events.some((e) => e.seq === have.seq && e.at === have.at && e.type === have.type)) {
      const rest = events.filter((e) => e.seq > have.last);
      // What goes on can have begun before the part the device holds without a
      // gap: a long step without its start would not show.
      const holds = (e) => e.seq === have.seq || (have.first > 0 && e.seq >= have.first);
      const ids = new Set(rest.map((e) => e.id).filter(Boolean));
      const starts = events.filter((e) => e.type === 'item.start' && ids.has(e.id));
      const turns = new Set([...rest, ...starts].map((e) => e.turnId).filter(Boolean));
      // A wider page can put a queue entry before the page and its close
      // inside it, both older than the device's first saved event. Send
      // the close too, or reconnecting puts the message back in the queue.
      for (const e of events) {
        if (e.seq < w.firstSeq && !holds(e) && e.type === 'turn.start' && e.queued) turns.add(e.turnId);
      }
      events = events.filter((e) => e.seq > have.last || (!holds(e) && (e.seq < w.firstSeq
        || starts.includes(e) || (e.type.startsWith('turn.') && turns.has(e.turnId)))));
      return { events, resumed: true, pending: pending.map(forWire), last,
        session: s, hasMore: false, firstSeq: have.last + 1, logFirst: w.logFirst };
    }
    return {
      events,
      // A pending prompt is an event like any other and can carry a diff to
      // approve, so it goes through the same cap.
      pending: pending.map(forWire),
      last,
      session: s,
      hasMore: w.hasMore || events.length < w.events.length,
      // The window's own front, not its first event's: a window that lands
      // inside a long turn carries that turn's opening line from further
      // back, and reporting *that* as the front would claim a conversation
      // with a hole in the middle of it was whole.
      firstSeq: events.length === w.events.length ? w.firstSeq : (events[0]?.seq ?? 0),
      logFirst: w.logFirst,
    };
  }

  /** A photo that travels while the owner still writes its message. */
  putPhoto(id, file) {
    const s = this.get(id);
    const [image] = acceptImages([file]);
    return { ref: this.events.putAttachment(s.id, image).ref };
  }

  /** One picture of a chat, for a device that has only its number. */
  async photo(id, ref) {
    const s = this.get(id);
    // A photo from a phone request: the message to the agent names its file.
    if (/^phone-photo-[\w-]+\.\w+$/.test(ref ?? '')) {
      try { return { data: (await readFile(join(HELM_DIR, 'uploads', s.id, ref))).toString('base64') }; } catch { return { data: null }; }
    }
    if (!/^[a-f0-9]{32}$/.test(ref ?? '')) throw new Error('invalid picture number');
    return { data: this.events.attachment(s.id, ref) ?? (s.driver ? null : await this.#viewers.photo(s.id, ref)) };
  }

  /** An agent can select a project file without needing a browser click. */
  async openCanvas(id, { path, requestId }) {
    const s = this.get(id);
    if (!this.#index.has(id) || s.engine === 'shell') throw new Error('canvas needs a saved agent chat');
    if (s.quick || !s.cwd) throw new Error('this sketch has no project folder; use an HTML file or a spin URL');
    if (!/^[a-f0-9]{24}$/.test(requestId ?? '')) throw new Error('invalid canvas request ID');
    const selected = await canvasPath(s.cwd, path);
    if (s.canvas?.requestId === requestId) {
      if (s.canvas.path !== selected) throw new Error('canvas request ID already used for another file');
      return { canvas: s.canvas };
    }
    // The read above can yield; deletion must not resurrect a removed chat.
    if (!this.#index.has(id)) throw new Error('no such saved agent chat');
    s.canvas = { path: selected, requestId };
    this.#save();
    this.emit('session', s);
    return { canvas: s.canvas };
  }

  /**
   * The owner closed the canvas the agent opened. The chat keeps that, so no
   * device (another browser, a phone) opens the same ask again.
   */
  closeCanvas(id, requestId) {
    const s = this.get(id);
    if (!s.canvas || s.canvas.requestId !== requestId || s.canvas.closed) return { canvas: s.canvas ?? null };
    s.canvas = { ...s.canvas, closed: true };
    this.#save();
    this.emit('session', s);
    return { canvas: s.canvas };
  }

  /**
   * One piece of the original file for a coming `helm canvas`, in order.
   * The render call with `upload: true` and the same render ID keeps it.
   */
  uploadVisualFile(id, { renderId, offset, data }) {
    const s = this.get(id);
    if (!this.#index.has(id) || s.engine === 'shell') throw new Error('visual replies need a saved agent chat');
    if (!/^[a-f0-9]{24}$/.test(renderId ?? '')) throw new Error('invalid render ID');
    const bytes = typeof data === 'string' ? Buffer.from(data, 'base64') : Buffer.alloc(0);
    if (!Number.isInteger(offset) || offset < 0 || !bytes.length || bytes.length > FILE_PIECE_BYTES) throw new Error(`a file piece must be 1 byte to ${FILE_PIECE_BYTES / 1024 / 1024} MiB`);
    if (offset + bytes.length > MAX_ORIGINAL_BYTES) throw new Error(`the file is larger than ${MAX_ORIGINAL_BYTES / 1024 / 1024} MiB`);
    return { size: this.events.appendUpload(id, `upload-${renderId}`, offset, bytes) };
  }

  /** Save a page independently of provider lifetime or background tasks. */
  renderVisual(id, params) {
    const s = this.get(id);
    if (!this.#index.has(id) || s.engine === 'shell') throw new Error('visual replies need a saved agent chat');
    const { html, pages, total, file, name, upload, kind, title, height, renderId, placement, url } = validateVisual(params);
    const itemId = `visual-${renderId}`;
    // The original file, sent in pieces before this call. A retry of a
    // render that already landed finds no upload, or one it does not need.
    let original;
    if (upload) {
      const earlier = this.events.tail(id, 0).find(e => e.type === 'item.start' && e.id === itemId);
      if (earlier) this.events.dropUpload(id, `upload-${renderId}`);
      else {
        original = this.events.finishUpload(id, `upload-${renderId}`);
        if (!original) throw new Error('the file to download did not arrive; send it again');
        const head = this.events.attachmentPiece(id, original.ref, 0, kind === 'pdf' ? 5 : FILE_PIECE_BYTES)?.data ?? Buffer.alloc(0);
        if (kind === 'pdf') { if (head.toString('latin1') !== '%PDF-') throw new Error('the file to download is not a PDF'); original.mime = 'application/pdf'; }
        else if (original.bytes > FILE_PIECE_BYTES) throw new Error('a picture to download must be up to 4 MiB');
        else original.mime = imageMime(head);
      }
    }
    // A PDF keeps each page picture on its own, and a short list of them as
    // its saved copy, so a device loads only the pages it shows.
    const parts = pages?.map(page => ({ ...this.events.putAttachment(id, { filename: `${renderId}.jpg`, mime: page.mime, data: page.data }), mime: page.mime, width: page.width, height: page.height }));
    const whole = parts && file ? this.events.putAttachment(id, { filename: `${renderId}.pdf`, mime: 'application/pdf', data: file }) : parts && original;
    const data = parts
      ? Buffer.from(JSON.stringify({ total, pages: parts.map(({ ref, mime, width, height }) => ({ ref, mime, width, height })), ...(whole ? { file: whole.ref, fileBytes: whole.bytes } : {}) })).toString('base64')
      : Buffer.from(html).toString('base64');
    const ref = createHash('sha256').update(Buffer.from(data, 'base64')).digest('hex').slice(0, 32);
    const prior = this.events.tail(id, 0).find(e => e.type === 'item.start' && e.id === itemId);
    if (prior) {
      if (upload) return { visual: prior.visual };
      if (prior.visual?.ref !== ref || prior.visual.title !== title || prior.visual.height !== height || prior.visual.placement !== placement || prior.visual.url !== url || prior.visual.kind !== kind) throw new Error('render ID already used for a different visual');
      return { visual: prior.visual };
    }
    const stored = this.events.putAttachment(id, parts ? { filename: `${renderId}.json`, mime: 'application/json', data } : { filename: `${renderId}.html`, mime: 'text/html', data });
    const bytes = parts ? parts.reduce((sum, part) => sum + part.bytes, 0) : stored.bytes;
    // `name` is the original file name; `file` says Download can save the original bytes.
    const download = original ?? whole;
    const visual = { ref: stored.ref, title, height, bytes, ...(kind ? { kind, pages: parts.length, total } : {}), ...(placement ? { placement } : {}), ...(url ? { url } : {}),
      ...(name ? { name } : {}), ...(download ? { file: { ref: download.ref, bytes: download.bytes, mime: download.mime ?? 'application/pdf' } } : {}) };
    const active = s.driver && !s.external ? this.events.activeTurn(id) : null;
    const turnId = active?.turnId ?? `local-visual-${renderId}`;
    const append = event => {
      const saved = this.events.append(id, event);
      s.lastSeq = saved.seq;
      this.emit('event', { id, event: saved });
    };
    if (!active) append({ type: 'turn.start', turnId, text: '', local: true });
    append({ type: 'item.start', turnId, id: itemId, kind: 'visual', visual });
    append({ type: 'item.done', turnId, id: itemId, status: 'ok' });
    if (!active) append({ type: 'turn.done', turnId, status: 'ok', local: true });
    if (placement === 'canvas') s.canvas = { requestId: renderId, visual };
    this.#save();
    if (placement === 'canvas') this.emit('session', s);
    this.emit('transcript', { id });
    return { visual };
  }

  /**
   * A saved page, or for a PDF its page list, one page picture by number, or
   * with 'file' the PDF itself. An older PDF kept only its pictures.
   */
  readVisual(id, ref, page, offset) {
    this.get(id);
    if (!this.#index.has(id)) throw new Error('no such saved agent chat');
    const found = /^[a-f0-9]{32}$/.test(ref ?? '') && this.events.tail(id, 0).find(e => e.visual?.ref === ref);
    if (!found) throw new Error('no such visual in this chat');
    const data = this.events.attachment(id, ref);
    if (!data) throw new Error('this visual is no longer stored');
    const text = Buffer.from(data, 'base64').toString('utf8');
    const list = found.visual.kind === 'pdf' ? JSON.parse(text) : null;
    if (page === 'file') {
      // With an offset, one piece and the whole size, so any file size works.
      // Without one, as an older app asks, the whole file if it is small.
      const fileRef = found.visual.file?.ref ?? list?.file;
      if (!fileRef) throw new Error('this visual has no saved file to download');
      if (offset === undefined) {
        const whole = this.events.attachmentPiece(id, fileRef, 0, MAX_PDF_FILE_BYTES + 1);
        if (!whole) throw new Error('this file is no longer stored');
        if (whole.size > MAX_PDF_FILE_BYTES) throw new Error('Update Helm on this device to download large files.');
        return { file: whole.data.toString('base64') };
      }
      if (!Number.isInteger(offset) || offset < 0) throw new Error('invalid file offset');
      const piece = this.events.attachmentPiece(id, fileRef, offset, FILE_PIECE_BYTES);
      if (!piece) throw new Error('this file is no longer stored');
      return { file: piece.data.toString('base64'), offset, size: piece.size, ...(found.visual.name ? { name: found.visual.name } : {}), mime: found.visual.file?.mime ?? 'application/pdf' };
    }
    if (!list) return { html: text };
    // An older app downloads only a PDF it can fetch in one read.
    if (page === undefined) return { total: list.total, pages: list.pages.map(({ width, height }) => ({ width, height })), ...(list.file && (list.fileBytes ?? 0) <= MAX_PDF_FILE_BYTES ? { download: true } : {}) };
    const part = Number.isInteger(page) ? list.pages[page] : undefined;
    if (!part) throw new Error('no such page in this PDF');
    const picture = this.events.attachment(id, part.ref);
    if (!picture) throw new Error('this page is no longer stored');
    return { image: `data:${part.mime};base64,${picture}` };
  }

  /** Backfill images when an existing imported chat is opened after upgrade. */
  async prepareHistory(id) {
    const s = this.get(id);
    if (s.engine === 'opencode2') {
      await opencodeServiceSessions();
      await this.#external.monitorService(s);
    }
    if (s.external || s.engine === 'codex' && s.externalSource && s.transcript && s.externalImagesVersion !== 1) {
      await this.#external.importExternalTranscript(s);
    }
  }

  // Screens and transcripts being watched (session-viewers.js)
  watch(id, watcher, options) { return this.#viewers.watch(id, watcher, options); }
  unwatch(id, watcher) { return this.#viewers.unwatch(id, watcher); }
  watching(id) { return this.#viewers.watching(id); }
  watcherRecipients(id) { return this.#viewers.recipients(id); }
  messages(id, options) { return this.#viewers.messages(id, options); }
  read(id, options) { return this.#viewers.read(id, options); }
  attach(id, options) { return this.#viewers.attach(id, options); }
  detach(id, watcher) { return this.#viewers.detach(id, watcher); }

  async answer(id, requestId, decision) {
    let s;
    try { s = this.get(id); }
    catch (error) { error.deliveryNotSent = true; throw error; }
    // A card Helm asked itself (helm sudo, helm phone, shared keys): Helm answers it, not the agent.
    if (this.helmAsks?.owns(requestId)) return this.helmAsks.answer(id, requestId, decision ?? {});
    const ask = this.#natives.hookAsks.get(requestId);
    const asked = this.events.pending(id).find((request) => request.requestId === requestId)
      ?? this.events.tail(id, 0).findLast((e) => e.type === 'permission.request' && e.requestId === requestId);
    if (s.nativeCli) {
      if (!ask || ask.id !== id) throw Object.assign(new Error('This question was already answered in the terminal.'), { deliveryNotSent: true });
      // The same answer `claude -p` takes, printed by the waiting hook.
      let response;
      if (decision?.option === 'deny') response = { behavior: 'deny', message: decision.message || 'The owner declined this from Helm.' };
      else {
        response = { behavior: 'allow' };
        if (decision?.option === 'always' && ask.raw?.permission_suggestions?.length) response.updatedPermissions = ask.raw.permission_suggestions;
        if (ask.kind === 'question' && decision?.answers) response.updatedInput = { ...ask.raw.input, answers: decision.answers };
        else if (decision?.updatedInput) response.updatedInput = decision.updatedInput;
      }
      ask.reply({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: response } });
      this.#natives.closeHookAsk(requestId, decision?.option);
      return { ok: true, ...await this.#approvalNote(s, requestId, decision, asked, decision?.option === 'deny') };
    }
    const d = this.#drivers.get(id);
    if (!d) throw Object.assign(new Error('The agent stopped. This request is no longer open.'), { deliveryNotSent: true });
    await d.answer(requestId, decision);
    // Only Claude's decline takes the owner's words with the answer.
    const carried = decision?.option === 'deny' && DRIVERS[s.driver] === DRIVERS.claude;
    return { ok: true, ...await this.#approvalNote(s, requestId, decision, asked, carried) };
  }

  /**
   * A card Helm asks itself, not the agent (`helm sudo`, sudo.js). It shows
   * and is answered like an agent's card in every chat kind; `answer` hands
   * it to `helmAsks`. It never changes the chat's status, which says only
   * what the agent does: a blocked chat holds the owner's messages. The open
   * card itself says that the chat waits (`pendingSummary`).
   */
  showHelmAsk(id, card) {
    const s = this.#index.get(id);
    if (!s) throw new Error(`unknown session: ${id}`);
    if (this.events.pending(id).some((p) => p.requestId === card.requestId)) return;
    this.#cardEvent(s, { type: 'permission.request', ...card });
  }

  /** Close a card from showHelmAsk. */
  closeHelmAsk(id, requestId, decision) {
    const s = this.#index.get(id);
    if (!s || !this.events.pending(id).some((p) => p.requestId === requestId)) return;
    this.#cardEvent(s, { type: 'permission.resolved', requestId, ...(decision ? { decision } : {}) });
  }

  #cardEvent(s, fields) {
    const event = this.events.append(s.id, fields);
    s.lastSeq = event.seq;
    s.updatedAt = Date.now();
    this.#save();
    this.emit('event', { id: s.id, event });
    this.emit('session', s);
    if (s.delegation) this.#delegation.updateTeam(s);
  }

  /** Open cards that only an agent process could answer: they end with it. */
  agentCards(id) { return this.events.pending(id).filter((p) => !this.helmAsks?.owns(p.requestId)); }

  #helmStatus(s, status) {
    if (s.status === status) return;
    const from = s.status;
    s.status = status;
    s.updatedAt = Date.now();
    // In the log too: an open chat reads its state from there.
    const event = this.events.append(s.id, { type: 'status', status });
    s.lastSeq = event.seq;
    this.emit('event', { id: s.id, event });
    this.#save();
    this.emit('session', s);
    // Back to idle is not a finished turn: that change would ring "done".
    if (status !== 'idle') this.emit('status', { session: s, from, to: status });
  }

  /**
   * The note the owner added to an approval. Most answers have no place for
   * words, so it goes to the agent as the owner's next message, after the
   * answer was taken. The turn id comes from the card's place in the log: an
   * agent counts its requests from 0 again each time its program starts.
   * A note that fails is said in the chat: the answer itself already counted.
   */
  async #approvalNote(s, requestId, decision, asked, carried) {
    const note = typeof decision?.message === 'string' ? decision.message.trim() : '';
    if (!note || carried || decision?.answers) return {};
    const what = String(asked?.title || 'the request').replace(/[\[\]\n\r]+/g, ' ').trim().slice(0, 80);
    const verb = decision.option === 'deny' ? 'declined' : 'approved';
    const text = `[helm The owner ${verb} "${what}" and added this note.]\n\n${note}`;
    const turnId = `approval-note-${asked?.seq ?? 0}-${String(requestId).replace(/[^A-Za-z0-9._:-]/g, '-')}`.slice(0, 120);
    try {
      // The number keeps a second try from sending the note twice.
      await this.input(s.id, text, { turnId }).catch(async (e) => {
        this.log(`approval note for ${s.id}, first try: ${e.message}`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return this.input(s.id, text, { turnId });
      });
      return { note: 'sent' };
    } catch (e) {
      this.log(`approval note for ${s.id}: ${e.message}`);
      this.events.append(s.id, { type: 'error', message: 'Helm sent your answer, but not your note. Send the note as a message.' });
      return { note: 'failed' };
    }
  }

  /** What the app shows of each command left running: its words, and when it started. */
  #commandRows(s, commands) {
    const known = new Map((s.backgroundCommands ?? []).map((row) => [row.id, row]));
    return commands.map(({ id, tool, text }) => {
      const old = known.get(id);
      if (old?.text) return old;
      let at, input;
      for (const e of tool ? this.events.tail(s.id, 0) : []) {
        if (e.id !== tool) continue;
        if (e.type === 'item.start') at = e.at;
        input = { ...input, ...e.input };
      }
      const words = input?.description || input?.command || text || old?.text;
      return { id, ...(typeof words === 'string' && words ? { text: words.slice(0, 200) } : {}), ...(at ? { at } : {}) };
    });
  }

  /** Stop one command an agent left running. Its chat, its result and its other work stay. */
  async stopCommand(id, commandId) {
    const s = this.get(id);
    // It can end by itself before the press arrives.
    if (!s.backgroundCommands?.some((row) => row.id === commandId)) return { ok: true };
    const d = this.#drivers.get(id);
    if (!d?.stopCommand) throw new Error('Helm cannot stop one command of this agent.');
    await d.stopCommand(commandId);
    return { ok: true };
  }

  async interrupt(id, visited = new Set()) {
    this.#rewinder.assertRewindUnlocked(id);
    if (visited.has(id)) return { ok: true };
    // Stop with a message waiting means "drop this reply, take my next
    // one": only the reply ends, and the waiting message goes straight out.
    if (!visited.size) {
      const next = await this.#delivery.stopReplyForNext(id);
      if (next) return next;
    }
    visited.add(id);
    const session = this.#index.get(id);
    // A helper that already finished keeps its result: only those still at
    // work are stopped, and only they say so.
    const finished = (s) => ['done', 'error', 'interrupted'].includes(s.delegation?.status);
    const running = [...this.#index.values()].filter((child) => child.delegation?.parentId === id && !child.delegation.parentMachine && !finished(child));
    const away = this.#delegation.runningRemote(session);
    if (session) {
      session.stoppedAt = Date.now();
      session.stopGeneration = (session.stopGeneration ?? 0) + 1;
      this.inputDelivery?.cancelUnwritten(id, session.stopGeneration,
        Object.assign(new Error('Helm stopped this chat before the agent read the message.'), { code: 'delivery_cancelled' }));
      // Helpers are mentioned only when there were some to stop.
      session.recovery = {
        kind: 'interrupted', at: Date.now(),
        message: running.length + away.length ? `You stopped this chat. Helm also stopped ${running.length + away.length === 1 ? 'its helper' : 'its helpers'}.` : 'Stopped by you.',
      };
      if (session.delegation && !finished(session)) {
        session.delegation.status = 'interrupted';
        session.delegation.finishedAt = Date.now();
      }
      this.#delegation.updateTeam(session);
      this.#save();
      this.emit('session', session);
    }
    const stopping = running.map((child) => this.interrupt(child.id, visited));
    // A helper on another machine is stopped there. One that cannot be
    // reached works on, but this chat no longer takes its result.
    for (const helper of away) {
      if (!this.remoteRpc) break;
      stopping.push(this.remoteRpc(helper.machine, 'session.interrupt', { id: helper.id })
        .catch((e) => this.log(`[${id}] could not stop helper ${helper.id} on ${helper.machine}: ${e.message}`)));
    }
    // "Stop" stops the queue too, and before the driver is asked: a settled
    // turn is what wakes the pump, so a stop that left the queue intact
    // would fire the next message the moment the interrupt landed. Each
    // waiting bubble disappears because the agent never saw it. Only the
    // actual turn in flight ends as interrupted and earns a "stopped" line.
    const queued = this.#deliveryState.removeQueue(id);
    for (const item of queued) {
      this.inputDelivery?.fail(id, item.turnId, Object.assign(new Error('Helm stopped this chat before the agent read the message.'), { code: 'delivery_cancelled' }), true);
      const event = this.events.append(id, { type: 'turn.remove', turnId: item.turnId });
      this.emit('event', { id, event });
    }
    const handed = this.#deliveryState.steered(id);
    this.#deliveryState.restoreSteered(id, []);
    const pending = [];
    for (const item of handed) {
      if (this.inputDelivery?.state(id, item.turnId)) pending.push(item.turnId);
      const event = this.events.append(id, { type: 'turn.remove', turnId: item.turnId });
      this.emit('event', { id, event });
    }
    const s = this.#index.get(id);
    if (s && (queued.length || handed.length)) s.lastSeq = this.events.last(id);
    const d = this.#drivers.get(id);
    if (d) stopping.push(d.interrupt({ background: true }));
    // A Pi in a terminal has no driver to ask: press Esc, which is how Pi
    // stops a reply. Only mid-turn - a second Esc at Pi's prompt opens its tree.
    else if (s?.nativeCli && s.engine === 'pi' && ['working', 'blocked'].includes(s.status)
      && this.nativeTerminals.has(id)) stopping.push(this.nativeTerminals.write(id, '\x1b'));
    const results = await Promise.allSettled(stopping);
    for (const turnId of pending) {
      this.inputDelivery?.fail(id, turnId, 'Helm stopped this chat before the agent confirmed the message.', false);
    }
    const failed = results.find((result) => result.status === 'rejected');
    if (failed) throw new Error(`Some work could not be stopped: ${failed.reason?.message || failed.reason}`);
    return { ok: true };
  }

  /** Persist the child created by a remote code handoff on the parent host. */
  linkChild(id, child = {}) {
    const s = this.get(id);
    if (!child || typeof child !== 'object') throw new Error('invalid handoff child');
    const text = (value, max = 200) => typeof value === 'string' && value.length > 0
      && value.length <= max && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
    const handoffId = text(child.handoffId, 80);
    const machineId = text(child.machineId, 80);
    const sessionId = text(child.sessionId, 80);
    if (!handoffId || !machineId || !sessionId) throw new Error('handoff link is missing its identity');
    const record = {
      handoffId,
      machineId,
      sessionId,
      title: text(child.title, 120) || null,
      folder: text(child.folder, 1024) || null,
      digest: text(child.digest, 128) || null,
      createdAt: Number.isFinite(child.createdAt) ? child.createdAt : Date.now(),
    };
    s.children = (Array.isArray(s.children) ? s.children.filter((x) => x?.handoffId !== handoffId) : []);
    s.children.push(record);
    s.children = s.children.slice(-100);
    s.updatedAt = Date.now();
    this.#save();
    this.emit('session', s);
    return { ok: true, session: s };
  }

  /** Chats that came here from another machine. */
  movedHere() { return [...this.#index.values()].filter((s) => s.movedFrom); }

  /** Mark a chat moving, moved away, or moved here (chat-move.js). A null field clears it. */
  setMove(id, fields) {
    const session = this.get(id);
    for (const key of ['moving', 'movedAway', 'movedFrom']) {
      if (!(key in fields)) continue;
      if (fields[key]) session[key] = fields[key];
      else delete session[key];
    }
    session.updatedAt = Date.now();
    this.#save();
    this.emit('session', session);
  }

  setTaskTransfer(id, transfer) {
    const session = this.get(id);
    session.taskTransfer = transfer;
    session.updatedAt = Date.now();
    this.#save();
    this.emit('session', session);
  }

  receiveTaskReturn(id, { context, ...transfer }) {
    const session = this.get(id);
    const turnId = `returned-${transfer.handoffId}-${transfer.status}`;
    if (transfer.status === 'returned' && session.taskReturnAppliedId !== turnId) {
      session.taskReturnContext = context;
      session.taskReturnAppliedId = turnId;
      this.#save();
    }
    if (!this.events.turnState(id, turnId)) {
      const message = transfer.status === 'returned'
        ? `Task returned from ${transfer.machineName}. Project changes are applied here.`
        : `Task returned from ${transfer.machineName}. Local changes need review; the returned copy is in ${transfer.folder}.`;
      this.#delivery.emitLocal(session, turnId, message, context);
    }
    this.setTaskTransfer(id, transfer);
  }

  // Terminal CLIs and native Codex threads (session-native.js)
  control(id, kind) { return this.#natives.control(id, kind); }
  refreshNativeSettings(id) { return this.#natives.refreshNativeSettings(id); }

  async setMode(id, mode) {
    this.#rewinder.assertRewindUnlocked(id);
    if (mode === 'plan') throw new Error('plan mode is not supported; dispatch the task directly');
    const s = this.get(id);
    if (s.nativeCli && s.engine === 'pi') {
      if (s.permissionControl !== 'bash-guard' || !BASH_GUARD_MODES.some(m => m.id === mode)) throw new Error('This Pi does not offer bash-guard controls.');
      if (s.mode === mode) return { ok: true, session: wire(s) };
      return this.#natives.nativeWrite(s, '/bash-guard', { confirmedMode: mode });
    }
    if (s.nativeChat && s.engine === 'claude') return this.#natives.nativeMode(s, mode);
    if (!modesFor(s.engine).some(option => option.id === mode)) throw new Error('Choose a permission mode that this agent supports.');
    if (!s.driver) throw new Error('not a headless session');
    const d = this.#drivers.get(id);
    // A driver that says not applied (an ACP refusal, or no answer) keeps
    // the value it last reported; a later report may still change it.
    if (d && (await d.setMode(mode))?.applied === false) return { ok: false, session: s };
    s.mode = mode;
    this.#save();
    this.emit('session', s);
    return { ok: true, session: s };
  }

  async setEffort(id, effort) {
    this.#rewinder.assertRewindUnlocked(id);
    const s = this.get(id);
    if (s.nativeChat && s.engine === 'claude') {
      const level = effort || 'auto';
      if (!['low', 'medium', 'high', 'xhigh', 'max', 'ultracode', 'auto'].includes(level)) throw new Error('invalid Claude thinking effort');
      return this.input(id, `/effort ${level}`);
    }
    if (s.nativeCli) return this.#natives.nativeWrite(s, nativeSettingCommand(s.engine, 'effort', effort));
    if (!s.driver) throw new Error('not a headless session');
    const value = effort === 'auto' ? null : effort || null;
    const d = this.#drivers.get(id);
    if (d && (await d.setEffort(value))?.applied === false) return { ok: false, session: s };
    s.effort = d && ['pi', 'omp'].includes(s.engine) ? d.effort : value;
    if (d && s.engine === 'claude') s.engineEffort = value;
    this.#save();
    this.emit('session', s);
    return { ok: true, session: s };
  }

  async setSpeed(id, speed) {
    this.#rewinder.assertRewindUnlocked(id);
    const s = this.get(id);
    if (!s.driver) throw new Error('not a headless session');
    s.speed = speed || null;
    s.normalSpeed = !s.speed || undefined;
    this.#save();
    const d = this.#drivers.get(id);
    if (d?.setSpeed) await d.setSpeed(s.speed);
    this.emit('session', s);
    return { ok: true, session: s };
  }

  catalog(id) {
    const d = this.#drivers.get(id);
    return d?.catalog?.() ?? null;
  }

  /**
   * Whether a *running* agent can be sent images, or null when no driver is
   * up to ask. ACP agents only answer this at `initialize`, so a session
   * that has not started yet, or is still starting, leaves the app on the
   * model catalogue's guess.
   */
  acceptsImages(id) {
    const d = this.#drivers.get(id);
    if (!d || d.acceptsImages?.() === null) return null;
    return driverTakesImages(d);
  }

  /**
   * `pick`: the owner chose this in the app. `ask` (with `pick`): if Claude
   * says the switch rewrites a warm cache worth a question, hold it back and
   * return `{ ask }` with Claude's figures; `noSignal` means no running
   * Claude can say, and the app falls back to its own estimate. A pick
   * without `ask` is one the owner already confirmed.
   */
  async setModel(id, model, { pick = false, ask = false } = {}) {
    this.#rewinder.assertRewindUnlocked(id);
    const s = this.get(id);
    if (s.nativeChat && s.engine === 'claude') {
      const value = model || 'default';
      if (typeof value !== 'string' || value.length > 200 || !/^[a-zA-Z0-9][a-zA-Z0-9._:/+\[\]-]*$/.test(value)) throw new Error('invalid Claude model');
      // Claude may reject the model or ask for confirmation. Sending bytes
      // is not acknowledgment, so never persist it as the active setting.
      if (!pick) return this.input(id, `/model ${value}`);
      return this.#natives.nativeModelSwitch(s, value, ask);
    }
    if (s.nativeCli) return this.#natives.nativeWrite(s, nativeSettingCommand(s.engine, 'model', model));
    if (!s.driver) throw new Error('not a headless session');
    if (s.profileId?.startsWith('local-')) {
      const profile = await this.#profileFor(s.profileId, s.engine);
      if (profile?.localModel && model !== profile.localModel.selector) {
        throw new Error(`Choose ${profile.localModel.selector} for this local account.`);
      }
    }
    const value = model || null;
    const d = this.#drivers.get(id);
    if (ask && !d?.modelSwitchSignal) return { ok: false, noSignal: true, session: s };
    if (d) {
      const r = await d.setModel(value, { ask });
      if (r?.ask) return { ok: false, ask: r.ask, session: s };
      if (r?.applied === false) return { ok: false, session: s };
    }
    s.model = d && ['pi', 'omp'].includes(s.engine) ? d.model : value;
    this.#save();
    this.emit('session', s);
    return { ok: true, session: s };
  }

  /**
   * The models the owner's own chats on this engine used last, newest first:
   * the model picker puts them at the top. Helpers pick their own, so they
   * do not count.
   */
  recentModels(engine, count = 3) {
    const chats = [...this.#index.values()]
      .filter((s) => s.engine === engine && typeof s.model === 'string' && s.model && !s.delegation)
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return [...new Set(chats.map((s) => s.model))].slice(0, count);
  }

  /** Whether a chat runs the asked model, also when the CLI splits the name into a model and a thinking level. */
  runsModel(id, model) {
    return this.get(id).model === model || this.#drivers.get(id)?.splitModel === model;
  }

  get(id) {
    const s = this.#index.get(id);
    if (!s) throw new Error(`unknown session: ${id}`);
    return s;
  }

  /** Read process roots when the owner opens a local link from this chat. */
  async appProcessRoots(id) {
    const s = this.get(id);
    const terminal = this.#terminal(s);
    const procId = s.driver === 'codex' ? null : (s.rewindProcId || s.id);
    const pids = await Promise.all([terminal.pid?.(s.id), procId ? this.procs.pid?.(procId) : null]);
    return [...new Set([s.nativePid, ...pids].filter(pid => Number.isInteger(pid) && pid > 0))];
  }

  /**
   * The session a code handoff started, found by the handoff id on its
   * record - or, for sessions from before that field existed, its parent
   * link.
   *
   * A receipt written after the session exists can be lost to a crash;
   * the handoff's own id on the session record is how a retry finds what
   * the store never recorded.
   */
  handoffSession(handoffId) {
    return [...this.#index.values()].find(
      (s) => s.originHandoffId === handoffId || s.parent?.handoffId === handoffId,
    ) ?? null;
  }

  /** What the retained log says about a caller-chosen turn id. */
  turnState(id, turnId, options) {
    return this.events.turnState(id, turnId, options);
  }

  deliveryExpired(id, inputId, reason) {
    const chat = this.#index.get(id);
    if (!chat) return;
    this.#delivery.consumed(chat, inputId, reason);
    this.#delivery.confirmed(chat, inputId);
  }

  inputHasLiveTool(id) {
    const driver = this.#drivers.get(id);
    return driver && driver.status !== 'exited' && (driver.pending?.size || this.#deliveryState.hasSteps(id));
  }

  async checkInputDelivery(id, inputId, record) {
    const chat = this.get(id);
    if (record.terminal) {
      if (chat.nativeChat && chat.engine === 'claude' && record.clientId) {
        const messages = await readTranscript({ engine: 'claude', path: chat.transcript });
        if (messages.some(message => message.role === 'user' && message.clientId === record.clientId)) {
          this.inputDelivery?.terminalReceipt(id, record.clientId);
        }
      }
      return;
    }
    if (!['codex', 'claude'].includes(chat.engine) || record.providerConversationId && chat.engineSessionId !== record.providerConversationId) return;
    const driver = await this.#driver(chat);
    if (record.providerConversationId && driver.engineSessionId !== record.providerConversationId) return;
    await driver.checkDelivery?.({ inputId, clientId: record.clientId, providerTurnId: record.providerTurnId, text: record.request?.data });
  }

  // Sending messages (session-delivery.js)
  async input(id, text, options) {
    const s = this.#index.get(id);
    // The conversation lives on the other machine now; a turn here would split it.
    if (s?.movedAway) throw new Error(`This chat moved to ${s.movedAway.machineName}. Continue it there.`);
    if (s?.moving) throw new Error(`Helm is moving this chat to ${s.moving.machineName}. Wait until the move ends.`);
    // The owner's own words, not an agent's or a schedule's (phone.js).
    if (!options?.raw && (options?.source ?? 'user') === 'user') this.emit('owner-input', id);
    return this.#delivery.input(id, text, options);
  }
  dequeue(id, turnId, options) { return this.#delivery.dequeue(id, turnId, options); }
  acknowledgeInput(id, turnId) { return this.#delivery.acknowledgeInput(id, turnId); }
  editQueued(id, turnId, text, attachments) { return this.#delivery.editQueued(id, turnId, text, attachments); }
  reorderQueue(id, turnIds) { return this.#delivery.reorderQueue(id, turnIds); }
  sendNow(id, turnId) { return this.#delivery.sendNow(id, turnId); }

  findAutomationSession(identity) {
    return [...this.#index.values()].find(s => s.originAutomationId === identity) || null;
  }

  resize(id, cols, rows) {
    const s = this.get(id);
    if (s.pty) this.#terminal(s).resize(id, cols, rows);
    return { ok: true };
  }

  keys(id, keys) {
    const s = this.get(id);
    if (!s.pty) throw new Error('This chat has no connected terminal.');
    this.#terminal(s).write(id, keys.map(KEY_BYTES).join(''));
    return { ok: true };
  }

  /** `deleted` on the last session event tells every device with this chat open to leave it. */
  async kill(id) {
    this.#rewinder.assertRewindUnlocked(id);
    // A row read out of a CLI's own history: there is no process to stop and
    // nothing of ours to delete. "Delete" here means stop listing it - the
    // CLI's own transcript is its data, not helm's, and stays where it is.
    if (id.startsWith('found:')) return this.#mark(id, 'removed');
    const s = this.get(id);
    // The CLI keeps its own copy of the conversation, which the history scan
    // would list again as a chat Helm did not start - a deleted chat (a quick
    // one most of all) coming straight back. Deleting it here deletes that row
    // too. An outside chat Helm only watched is left listable.
    if (s.engineSessionId && !s.external) {
      this.#marks.set(`found:${s.engine}:${s.engineSessionId}`, 'removed');
      this.#removedAt.set(`found:${s.engine}:${s.engineSessionId}`, Date.now());
    }
    if (s.external) {
      // Close only Helm's monitor. The external CLI and its transcript are
      // deliberately untouched; its inventory row can be opened again.
      const d = this.#drivers.get(id);
      this.#drivers.delete(id);
      for (const item of this.#deliveryState.queue(id) ?? []) {
        this.inputDelivery?.fail(id, item.turnId, 'Helm closed this chat before sending this message.', true);
      }
      await d?.kill?.();
      this.#forgetSession(id);
      this.#save();
      this.emit('session', { ...s, status: 'exited', alive: false, deleted: true });
      return { ok: true };
    }
    if (s.delegation?.parentMachine && this.remoteRpc) {
      const result = this.#delegation.delegationResult(id);
      s.removed = true;
      await this.remoteRpc(s.delegation.parentMachine, 'session.helper-state', {
        parentId: s.delegation.parentId,
        helper: { id, title: s.title, status: 'interrupted', removed: true,
          result: { ...result, status: 'interrupted', complete: true, pending: null } },
      }).catch(() => {});
    }
    if (s.driver) {
      this.#clones.get(id)?.cancel();
      this.#clones.delete(id);
      const d = this.#drivers.get(id);
      this.#drivers.delete(id);
      this.#deliveryState.clear(id);
      this.#settled(id);
      this.#commandCards.delete(id);
      this.#deliveryState.clearClosedTurns(id);
      this.#rewinder.providerRevisions.delete(id);
      clearTimeout(this.#reapers.get(id));
      if (d) await d.kill();
      this.#forgetSession(id);
      this.#dropQuickDir(s);
      await this.#worktrees.dropped(s);
      // On disk before its log goes, so a crash never lists a chat whose history is gone.
      this.#save();
      this.flush();
      this.#dropFiles(id);
      this.#delegation.updateTeam(s);
      this.emit('session', { ...s, status: 'exited', alive: false, deleted: true });
      return { ok: true };
    }
    if (s.pty) await this.#terminal(s).close(id);
    this.#forgetSession(id);
    this.#save();
    this.flush();
    this.#dropFiles(id);
    this.emit('session', { ...s, status: 'exited', alive: false, deleted: true });
    return { ok: true };
  }

  /** What Helm itself kept for a deleted chat: its log, pictures, files and rewind points. */
  #dropFiles(id) {
    this.events.remove(id);
    void this.checkpoints.clean((owner) => owner === id).catch((err) => this.log(`[${id}] could not remove its rewind points: ${err.message}`));
    for (const kind of ['agent-messages', 'uploads', 'native-images', 'scratch']) rmSync(join(HELM_DIR, kind, id), { recursive: true, force: true });
  }

  /**
   * Deleting a quick chat deletes the folder made for it - unless a branch of
   * it, or a child it started, still works there. Archiving keeps it.
   */
  #dropQuickDir(s) {
    // Once a sketch joins a project, only remove its original empty folder.
    // The project and any earlier files in the sketch belong to the owner.
    if (s.quick == null) return;
    const dir = s.quick ? expand(s.cwd) : quickDir(s.id);
    if (!isQuickDir(dir)) return;
    if ([...this.#index.values()].some((o) => o !== s && expand(o.cwd ?? '') === dir)) return;
    if (!s.quick) {
      try { rmdirSync(dir); } catch { /* missing or still holds work */ }
      return;
    }
    try { rmSync(dir, { recursive: true, force: true }); }
    catch (err) { this.log(`[${s.id}] could not remove ${dir}: ${err.message}`); }
  }

  /**
   * Remove a chat that was opened but never used.
   *
   * This check belongs on the machine, not in the browser: another device
   * may have sent the first prompt after this device last refreshed its
   * session record. Navigation can therefore ask unconditionally and the
   * authoritative input marker makes the operation harmless once the chat
   * contains anything. Brains and terminals are persistent entry points,
   * not throwaway chats, and are deliberately excluded.
   */
  async discardEmpty(id) {
    const s = this.#index.get(id);
    // A chat that clones a repo is kept while the clone runs or failed:
    // leaving it then is the point, and its bar or "Try again" is there.
    // Once the repo is in, an unused one goes like any other; the folder stays.
    // A moved chat holds a whole conversation, though nobody typed in it here.
    if (!s || s.brain || s.engine === 'shell' || s.pty || s.hasInput || (s.prompts ?? 0) > 0 || (s.clone && s.clone.state !== 'done')
      || s.movedFrom || s.movedAway || s.moving) {
      return { ok: true, discarded: false };
    }
    await this.kill(id);
    return { ok: true, discarded: true };
  }

  /** What the owner has filed away or dismissed among the rows helm does not own. */
  marks() { return Object.fromEntries(this.#marks); }

  #mark(id, state) {
    if (state) this.#marks.set(id, state); else this.#marks.delete(id);
    if (state === 'removed') this.#removedAt.set(id, Date.now()); else this.#removedAt.delete(id);
    this.#save();
    const session = { id, adopted: true, archived: state === 'archived', removed: state === 'removed' };
    this.emit('session', session);
    return { ok: true, session };
  }

  // Titles (session-titles.js)
  rename(id, title) { return this.#titles.rename(id, title); }

  /**
   * Whether this thread should announce completed turns. Driven sessions are
   * born on; the owner can silence an individual thread from its header.
   */
  /**
   * The owner looked at this chat, on whichever device. Kept on the machine,
   * not in that browser, so "finished, not opened yet" clears everywhere.
   * The machine's own clock stamps it: it is the clock that wrote updatedAt.
   */
  markSeen(id) {
    const at = Date.now();
    const s = this.#index.get(id);
    if (s) {
      s.seenAt = at;
      this.#save();
      this.emit('session', s);
      return { ok: true, seenAt: at };
    }
    if (!EXTERNAL.test(id)) throw new Error(`unknown session: ${id}`);
    this.#seen.set(id, at);
    const cutoff = at - SEEN_KEEP_MS;
    for (const [key, when] of this.#seen) if (when < cutoff) this.#seen.delete(key);
    this.#save();
    this.emit('session', { id, adopted: true, seenAt: at });
    return { ok: true, seenAt: at };
  }

  setNotifyDone(id, on = true) {
    const s = this.get(id);
    s.notifyDone = !!on;
    if (this.#index.has(id)) this.#save();
    this.emit('session', s);
    return { ok: true, session: wire(s) };
  }

  /** Hide a session from the active list without stopping or deleting it. */
  archive(id, archived = true) {
    this.#rewinder.assertRewindUnlocked(id);
    // Keep archive marks separate from a CLI's own history.
    if (EXTERNAL.test(id)) return this.#mark(id, archived ? 'archived' : null);
    const s = this.get(id);
    s.archived = !!archived;
    s.archivedAt = s.archived ? Date.now() : null;
    if (s.archived && s.recovery?.kind === 'limited') { s.recovery.autoResumeCancelled = true; this.cancelLimitContinuation(s); }
    this.#delegation.updateTeam(s);
    this.#save();
    this.emit('session', s);
    if (s.delegation?.parentId) {
      const parent = this.#index.get(s.delegation.parentId);
      if (parent) this.emit('session', { ...parent, delegations: this.#delegation.visibleDelegations(parent) });
    }
    return { ok: true, session: wire(s) };
  }

  /**
   * Pinned chats sit above every other chat in the sidebar. Kept on the
   * machine, not in one browser, so the pin shows on every device.
   * Pinning does not make a chat newer: updatedAt stays.
   */
  pin(id, pinned = true) {
    if (EXTERNAL.test(id)) throw new Error('Helm cannot pin this chat. Open it in Helm first.');
    const s = this.get(id);
    s.pinnedAt = pinned ? Date.now() : null;
    this.#save();
    this.emit('session', s);
    return { ok: true, session: wire(s) };
  }

  // After a daemon restart (session-resume.js)
  adoptTerminals() { return this.#resumer.adoptTerminals(); }
  continueCutOff(since) { return this.#resumer.continueCutOff(since); }
  async resume({ onRestored } = {}) {
    this.#worktrees.watch();
    await this.#resumer.resume({ onRestored });
    // The owner can still be in the middle of a sign-in.
    for (const s of this.#index.values()) {
      if (s.signIn) void this.#profileFor(s.signIn.profileId).then((profile) => this.#afterSignIn(s, profile)).catch(() => {});
    }
    // A setup the restart cut off runs again before the agent gets anything.
    for (const s of this.#index.values()) {
      if (s.chatWorktree?.setup !== 'running') continue;
      this.emit('session', s);
      this.#setUp(s, this.#worktrees.setupCommand(s));
    }
    // So does a clone. The old git died with the daemon and took its half
    // folder; a part it left is this chat's own, and the retry clears it.
    for (const s of this.#index.values()) {
      if (!s.clone?.restarted || s.clone.state !== 'failed' || !this.cloner) continue;
      delete s.clone.restarted;
      void this.retryClone(s.id).catch((err) => {
        if (this.#index.get(s.id) !== s) return;
        s.clone = { ...s.clone, state: 'failed', error: `Helm could not start the clone again: ${err.message}` };
        s.status = 'idle';
        this.#save();
        this.emit('session', s);
      });
    }
  }

  /**
   * Let an idle chat's agent process go now rather than at the idle reaper.
   * Its conversation stays and the next message starts it again.
   */
  async release(id) {
    clearTimeout(this.#reapers.get(id));
    this.#reapers.delete(id);
    await this.#retiring.get(id);
    const d = this.#drivers.get(id);
    if (!d) return;
    if (d.pendingSteerInputs?.length) { this.#reap(this.get(id), 'idle'); return; }
    // The reaper's own steps, so a message sent meanwhile waits for them.
    const retiring = Promise.resolve().then(() => d.kill()).then(() => {
      if (this.#drivers.get(id) === d) this.#drivers.delete(id);
      const s = this.#index.get(id);
      if (s) this.emit('session', { ...wire(s), alive: false });
    }, (err) => this.log(`[${id}] could not release its agent: ${err.message}`)).finally(() => {
      if (this.#retiring.get(id) === retiring) this.#retiring.delete(id);
    });
    this.#retiring.set(id, retiring);
    await retiring;
  }

  /** Remove a chat's worktree now if its work is merged back (tests, and the sweep's own check). */
  worktreeTidy(id, now) { return this.#worktrees.tidy(this.get(id), now); }

  /** The chat's title changed: its worktree branch may take the name. */
  titled(s) { if (s.chatWorktree) void this.#worktrees.titled(s); }

  /** Daemon going away: hosted procs stay up, local ones die as before. */
  async stop() {
    this.#stopped = true;
    this.flush();
    clearInterval(this.limitRecoveryTimer);
    this.limitRecoveryTimer = null;
    for (const timer of this.#natives.modeReads) clearTimeout(timer);
    this.#natives.modeReads.clear();
    clearTimeout(this.#nativeCheck);
    await this.#stopNativeWatch();
    this.#viewers.stop();
    this.#worktrees.stop();
    for (const timer of this.#reapers.values()) clearTimeout(timer);
    this.#reapers.clear();
    await Promise.allSettled(this.#retiring.values());
    for (const id of this.#deliveryState.settlingIds()) this.#settled(id);
    await (await this.hooks?.catch(() => null))?.close();
    this.nativeDiscovery = false;
    await this.#natives.nativeDiscovery?.catch(() => {});
    await Promise.allSettled([...this.#drivers.values()].map((d) => {
      d.flush?.();
      return d.suspend?.() ?? d.kill();
    }));
    this.#drivers.clear();
    // Let go of the hosts, without closing what they hold: their shells and
    // agents outlive this daemon by design. A socket left open here kept a
    // stopped daemon's process alive indefinitely.
    await this.procs.handOff?.().catch((err) => this.log(`could not keep unread agent output: ${err.message}`));
    this.terminals.detach?.();
    this.nativeTerminals.detach?.();
    this.procs.detach?.();
    this.events.flushDeltas?.();
    // Stopping settles turns and drivers, which change the index again.
    this.flush();
    this.events.close?.();
  }
}
