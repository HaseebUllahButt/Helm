import { HubAuth, browserProofKey, type HubTrust } from './hubAuth';
/**
 * Talking to machines.
 *
 * Every call goes out as an RPC frame and comes back matched by id. Two
 * things underneath are deliberately hidden from the screens above.
 *
 * Which hub we are attached to: every machine in the network runs one and any
 * of them can authenticate us, so we race all the addresses we know and use
 * whichever answers first. A device therefore keeps working when the machine
 * it was originally added from is switched off.
 *
 * Which route a message takes: a direct peer connection is preferred when it
 * is up, and the hub carries the call when it is not.
 */

import { isLegacyInputReceipt, newMessageId, retryableDelivery } from '@helm/protocol/reliable-input';
import { txn, txnKept } from './idb';
import { keep } from './keep';
import { loadList, saveList, type HeldList } from './listStore';
import { keepSent } from './session/photos';
import { workspaceScope } from './workspaceCache';

export type Status = 'idle' | 'working' | 'blocked' | 'done' | 'shell' | 'exited' | 'unknown';

export interface Environment {
  id: string;
  name: string;
  /**
   * What the machine is for; absent on records from before kinds existed.
   * 'nas' is an old word for storage, which Helm no longer has: a pc.
   */
  kind?: 'pc' | 'vm' | 'nas';
  online: boolean;
  /** Machines with a saved local network in common, in sending order. */
  wakeVia?: string[];
  lastSeen: number | null;
  /** Where this machine's own hub answers - the direct path to it. */
  endpoints?: string[];
  info: {
    host?: string;
    /** This machine's home folder, as a full path. */
    home?: string;
    sharedKeys?: boolean;
    platform?: string;
    arch?: string;
    terminals?: 'pty' | 'unavailable';
    /** This machine holds a Groq key, so it can transcribe what you say. */
    voice?: boolean;
    /** Named agent messages and reply history. */
    agentMessages?: boolean;
    dotInbox?: boolean;
    /** A new helper task can carry pasted pictures and files. */
    helperAttachments?: boolean;
    /** Runs helpers for chats on other machines (helm delegate --machine). */
    remoteHelpers?: boolean;
    /** Can send a wake signal on a local network. */
    wakeSender?: boolean;
    runtime?: { name: string };
    /** Which helm this machine runs; null where it is not a git checkout. */
    version?: { commit: string; full?: string; time?: number; dirty?: boolean; dir?: string; branch: string; subject: string; updatable: boolean } | null;
    /** This machine and another both have their own saved changes. */
    sync?: { diverged?: boolean; with?: string; reason?: string } | null;
    /** This machine could not read its saved chat list. The hub's copy can be old: ask the machine. */
    chatListNotice?: { id: string; text: string } | null;
    /** Whether normal `claude`/`codex` commands typed here show up in Helm. */
    cliLink?: { on: boolean; commands: string[] };
  };
}

/** Per-account model picker settings, stored on the machine. */
export interface ModelPrefs {
  default: string | null;
  approved: string[];
}

/** A model that joined an account by itself, until the owner has seen the note. */
export interface ModelNote { id: string; label: string; isDefault: boolean }

export interface Profile {
  id: string;
  label: string;
  engine: string;
  cmd: string;
  args?: string[];
  env?: Record<string, string>;
  envFrom?: string[];
  source: string;
  localModel?: { model: string };
  /** Set when the account is launched through a wrapper script that picks its login. */
  wraps?: string;
  /** authenticated / unknown - signed-out profiles never reach the app. */
  auth?: string;
  /** Account key every alias of the same login shares, from the daemon. */
  account?: string;
  prefs?: ModelPrefs | null;
  /** Session-start defaults stored on the machine, shared by every device. */
  defaults?: { effort?: string; mode?: string; speed?: string } | null;
}

export interface Session {
  /** When the agent began summarising its conversation, while it still is. */
  compacting?: number | boolean;
  id: string;
  title: string;
  cwd: string;
  /** A chat with no folder: `cwd` is an empty scratch folder the machine made for it. */
  quick?: boolean;
  /**
   * Started on a GitHub repo cloned into `cwd`. Until `state` is done the
   * agent has not started and what is sent waits; `cloned` on a failure
   * means the repo is in and only the agent failed to start.
   */
  clone?: { repo: string; login?: string | null; state: 'cloning' | 'done' | 'failed'; percent: number; error?: string; cloned?: boolean; dismissed?: boolean };
  /** The chat's own git worktree, in a repo whose helm.json asks for one. */
  chatWorktree?: { repo: string; path: string; branch: string; base: string; setup?: 'running' | 'failed' };
  /** In a linked worktree: the same folder in the repo it came from. */
  worktreeHome?: string;
  /** The git branch the folder is on, read by the machine; null outside a repo. */
  branch?: string | null;
  /** The agent's latest ask to show something in the canvas: a project file or a page. */
  canvas?: { requestId: string; path?: string; visual?: import('./session/types').Visual; closed?: boolean };
  engine: string;
  profileId: string;
  launchNotice?: string;
  status: Status;
  alive?: boolean;
  /** Set on the last update of a chat that was deleted, from any device. */
  deleted?: boolean;
  createdAt?: number;
  updatedAt?: number;
  /** When the owner last opened it, on any device; the machine keeps it. */
  seenAt?: number;
  queueOrder?: string[];
  /** Delegated children's states, plus native subagents; a card only adds to `working`. */
  team?: { background?: boolean; working: number; blocked: number; failed: number };
  /** Commands the agent left running after its reply (Claude, Codex). Each one can be stopped alone. */
  backgroundCommands?: { id: string; text?: string; at?: number }[];
  /** The helper's machine did not answer. The state is from its last update. */
  offline?: boolean;
  /** Claude Code's own subagents (its Agent/Task tool), read from its files; no Helm session behind them. */
  nativeCards?: NativeAgent[];
  autoResumeLimited?: boolean;
  /** The chat's folder is missing. Candidates are repos that look like it. */
  folderLost?: { path: string; at: number; candidates?: string[] };
  recovery?: { kind: 'limited' | 'error' | 'interrupted' | 'restart'; message: string; at: number; turnId?: string; dismissed?: boolean;
    deliveryTurnId?: string; deliveryPending?: boolean; deliveryUncertain?: boolean; retryHelperTask?: boolean;
    retryTurnId?: string; resetAt?: number | null; autoResumeError?: string; autoResumeCancelled?: boolean; errorCode?: string };
  /** How full the conversation's context is after its latest reply (Claude, Codex). */
  context?: { used: number; window: number; at: number; /** The model that replied (`claude-opus-5-5`). */ model?: string; /** The model's whole window, before the account's "compact at" size cuts it down. */ full?: number; /** Just compacted; the new size comes with the next reply. */ compacted?: boolean; /** How long Claude keeps it cached, in ms. */ ttl?: number };
  /** The machine can compact a big, cold Claude history before a send. */
  compactFirst?: boolean;
  lastUsage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; inputIncludesCache?: boolean; at: number; model?: string };
  /** Set on a headless agent session: which driver runs it. */
  driver?: string;
  /** The machine's driver can prepare a rewind without changing the source. */
  rewindSupported?: boolean;
  /** A managed provider shared by the terminal client and paired apps. */
  shared?: boolean;
  /** The terminal host owns this chat. */
  pty?: boolean;
  /** A normal local CLI launch; app and laptop share its native terminal. */
  nativeCli?: boolean;
  /** A terminal chat with nothing said in it yet; the sidebar leaves it out. */
  blank?: boolean;
  /** Native Claude connected to Helm's conversation UI through its channel. */
  nativeChat?: boolean;
  /** Joined through Codex's existing shared local daemon. */
  nativeCodex?: boolean;
  /** Moving a CLI open before Helm into a shared terminal. */
  takeover?: 'waiting' | null;
  takeoverError?: string | null;
  /** Where a taken-over conversation went. */
  movedTo?: Session;
  model?: string | null;
  /** What the CLI said it actually started with, when nothing was picked. */
  engineModel?: string | null;
  engineEffort?: string | null;
  /** The CLI's word on whether a thinking-level change keeps the prompt cache; null or absent when it has not said. */
  effortKeepsCache?: boolean | null;
  /** A running Claude prices a model switch itself (its PreModelSwitch hook). */
  modelSwitchSignal?: boolean;
  permissionControl?: 'bash-guard' | 'none' | null;
  mode?: string | null;
  speed?: string | null;
  effort?: string | null;
  /** Prompts waiting on a person, for the list view. */
  pending?: number;
  /** What the newest of those prompts is about - the question's first line. */
  ask?: { kind: 'question' | 'command' | 'edit' | 'plan' | 'tool'; text: string; more: number; requestId?: string; whole?: boolean; multiSelect?: boolean; phone?: string } | null;
  adopted?: boolean;
  /** Archived threads stay on the machine but are hidden from active groups. */
  archived?: boolean;
  /** When the owner pinned it above every other chat; null or absent when not pinned. */
  pinnedAt?: number | null;
  /** The network's single agent, hosted on its VM. */
  brain?: boolean;
  /** What the whole thread has cost and how many turns it took, so far. */
  costUsd?: number;
  turns?: number;
  hasInput?: boolean;
  /** Whether this thread announces each completed turn. */
  notifyDone?: boolean;
  /** The id the CLI itself gave this session; matches inventory rows. */
  engineSessionId?: string | null;
  /** On a row read from a CLI's history: the account it was recorded under. */
  account?: string;
  /** A CLI outside Helm currently owns this monitored thread. */
  externalActive?: boolean;
  externalService?: boolean;
  /** This is a transcript monitor which can become driven after handoff. */
  external?: boolean;
  delegation?: { parentId: string | null; task: string; requestedModel: string | null; depth: number; status?: string; summary?: string; finishedAt?: number; dismissedFailureAt?: number;
    /** The parent chat is on this other machine. */
    parentMachine?: string };
  /** This chat's helpers on other machines, with the state each one last sent. */
  removed?: boolean;
  remoteHelpers?: { result?: DelegationResult; removed?: boolean; team?: { background?: boolean; working: number; blocked: number; failed: number }; machine: string; id: string; title?: string; status?: string; /** Has an open card. */ waits?: boolean; startedAt?: number; finishedAt?: number; dismissedFailureAt?: number; archived?: boolean }[];
  taskTransfer?: TaskReturnState & { handoffId: string; role: 'source' | 'destination'; machineId: string; machineName: string };
  parent?: { machineId: string; sessionId: string };
  /** Set while Helm moves this chat to another machine with its conversation. */
  moving?: { moveId: string; machineName: string };
  /** The chat moved there; this copy takes no new messages. */
  movedAway?: { machineId: string; machineName: string; sessionId: string; at: number };
  /** The chat came here from another machine. */
  movedFrom?: { machineId: string; machineName: string; sessionId: string };
  delegations?: string[];
  /** A helper with no thread to sit under (started from a shell, or orphaned), listed on its own. */
  unhomed?: boolean;
}

/**
 * A helper the chat's own CLI started (Claude's Agent tool, Codex's
 * spawn_agent, OpenCode's task...). It opens as a chat; `canMessage` says
 * whether its parent can pass a message on to it.
 */
export interface NativeAgent {
  id: string; native: true; title: string; agentType: string | null; model: string | null;
  /** The CLI it runs in; older machines only reported Claude's. */
  engine?: string;
  canMessage?: boolean;
  /** Known only from what the chat's log saw start. */
  fromLog?: boolean;
  /** `blocked` comes from the chat itself: the subagent waits on an approval there. */
  status: 'working' | 'blocked' | 'done' | 'error' | 'interrupted';
  startedAt: number; updatedAt: number; branch: string | null; toolUseId: string | null;
  /** Its latest step while working, else the start of its final reply. */
  last: string;
}

/** `session.native-agent`: the card plus its final reply and recent steps. */
export interface NativeAgentDetail extends NativeAgent {
  result: string; activity: string[]; task: string; worktree: string | null;
}

export interface CliAgent {
  id: string; label: string; engine: string; account: string;
  auth: 'authenticated' | 'unauthenticated' | 'unknown'; available: boolean;
  authReason?: 'verification_required' | string;
  models?: string[]; labels?: Record<string, string>; defaultModel?: string | null;
  modes: Mode[];
  defaultMode?: string | null;
  defaults?: ModelList['defaults'];
  subagentDefaults?: SubagentDefaults;
  /** One row per account the new-chat picker shows; absent from older machines. */
  shown?: boolean;
}

export interface DelegationResult {
  session: Session; status: string; complete: boolean; output: string;
  truncated?: boolean; error?: string | null;
  /** The helper's last message, without the notes before it. */
  final?: string;
  pending?: { requestId: string; title?: string; kind: string } | null;
}

/** A thread a CLI recorded on its own, whether or not helm started it. */
export interface InventorySession {
  status?: Session['status'];
  turns?: number;
  engine: string;
  account: string;
  id: string;
  title: string;
  cwd: string;
  updatedAt: number;
  model?: string;
  /** The CLI still has the thread's single writer lock. */
  active?: boolean;
  /** Filed away by the owner; the machine remembers, so every device agrees. */
  archived?: boolean;
}

/** A permission mode an engine offers, in words; the daemon knows the flags. */
export interface Mode { id: string; label: string; short?: string; hint?: string; danger?: boolean }
export type NativeControl = 'model' | 'effort' | 'mode' | 'speed' | 'settings';
export interface SubagentDefaults { model?: string; effort?: string; mode?: string }

export interface ModelList {
  /** Controls provided by the running terminal CLI's own dialogs. */
  nativeControls?: NativeControl[];
  default: string | null;
  models: string[];
  /** Public catalog is still arriving; fetch again after showing this answer. */
  refreshing?: boolean;
  /** What the account's approved list filtered out - reachable, not offered first. */
  more?: string[];
  prefs?: ModelPrefs | null;
  /** Add new models to this account by themselves. Older machines do not say. */
  auto?: boolean;
  /** Quiet notes about models that just joined. */
  news?: ModelNote[];
  /** Slug -> the name the CLI shows a person ("GPT-6-Astra"). */
  labels?: Record<string, string>;
  effort?: string | null;
  efforts?: string[];
  /** Not every model offers every level; the picker narrows to the one in use. */
  effortsByModel?: Record<string, string[]>;
  /** codex's service tiers, e.g. ["fast"]. */
  speeds?: string[];
  speedByModel?: Record<string, string[]>;
  /** Whether this engine takes image input at all; per-model when known. */
  images?: boolean;
  imagesByModel?: Record<string, boolean>;
  modes?: Mode[];
  defaultMode?: string | null;
  /** Models starred for this engine on this machine, shared by every device. */
  favs?: string[];
  /** Models this machine's own chats on this engine used last, newest first. */
  recent?: string[];
  /** What a new chat on this account starts with, besides the model. */
  defaults?: { effort?: string; mode?: string; speed?: string } | null;
  subagentDefaults?: SubagentDefaults;
  /** The account key the machine files this account's defaults under. */
  account?: string;
  /** The account a terminal chat runs as, when the chat itself does not name one. */
  profileId?: string;
}

/**
 * What one machine's agents have spent, as the daemon pre-aggregates it.
 *
 * Costs are what the tokens would bill at the published rate on the day they
 * were spent. On a subscription that is not what you paid - it is the
 * API-equivalent figure, and the screen says so.
 */
export type UsagePrices = Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }>;

export interface UsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
  total: number;
  turns: number;
  costUsd: number;
  /** Some model in here has no published rate; its tokens count, its cost does not. */
  unpriced: boolean;
  /** What the cached reads would have cost as fresh input, less what they did. */
  cacheSavedUsd: number;
  /** Writing the cache is billed above the fresh rate; this is that toll. */
  cacheWritePremiumUsd: number;
}

export interface UsageGroup extends UsageTotals {
  engine?: string;
  account?: string;
  model?: string;
  provider?: string;
  project?: string;
}

export interface UsageDay extends UsageTotals { date: string }

export interface UsageReport {
  totals: UsageTotals;
  daily: UsageDay[];
  groups: UsageGroup[];
  accounts: { account: string; engine: string; profileId: string }[];
  scan: Record<string, number>;
  at: number;
  /**
   * The hub answered for a machine that is asleep, folding the rollup it
   * last pushed. A memory, not a reading - the same courtesy this device's
   * own cache gets, surfaced the same way.
   */
  stale?: boolean;
  /**
   * Days whose Claude transcripts were deleted, estimated from Claude Code's
   * daily totals. `id` is the same on every machine holding a copy of one
   * Claude folder, so a merge counts each once.
   */
  estimates?: (UsageGroup & { id: string; date: string })[];
}

/** `first`: how many replies had their first words after 1.1^step milliseconds. */
export interface WorkReport {
  days: { date: string; tools: number; failed: number; first: Record<string, number> }[];
  tools: { tool: string; calls: number }[];
}

/** The share of input tokens that came back out of the prompt cache. */
/**
 * The folder a chat is about, as the owner chose it. A chat with its own
 * worktree runs in a copy named `<repo>-chat-<id>`; this names the repo
 * instead, keeping any subfolder the chat was started in.
 */
export const chatFolder = (s: Pick<Session, 'cwd' | 'chatWorktree'>) => {
  const wt = s.chatWorktree;
  if (!wt || !s.cwd) return s.cwd;
  const copy = '/' + (wt.path.replace(/\/+$/, '').split('/').pop() ?? '');
  const at = s.cwd.lastIndexOf(copy);
  return at < 0 ? wt.repo : wt.repo.replace(/\/+$/, '') + s.cwd.slice(at + copy.length);
};

export const hitRate = (t: Pick<UsageTotals, 'input' | 'cacheRead'>) => {
  const denom = (t.input || 0) + (t.cacheRead || 0);
  return denom ? t.cacheRead / denom : 0;
};

/** What prompt caching actually saved, after the write premium. */
export const cacheSaved = (t: Pick<UsageTotals, 'cacheSavedUsd' | 'cacheWritePremiumUsd'>) =>
  (t.cacheSavedUsd || 0) - (t.cacheWritePremiumUsd || 0);

export interface DirEntry { name: string; path: string; isRepo: boolean; skip: boolean }

/** Send v2: the source daemon owns the job, destination and retry identity. */
export interface SendPlan {
  path: string; name: string; kind: 'folder' | 'file';
  git: { branch: string; dirty: boolean } | null;
  files: number; bytes: number; estimate?: boolean;
  envFiles: string[]; left: { path: string; why: string }[];
  targets: { machineId: string; name: string; online: boolean; destination: string;
    sentBefore: { at: number | string; jobId: string } | null }[];
  defaultTarget: string | null;
}
export interface SendJob {
  id: string; createdAt: number | string; updatedAt: number | string; finishedAt: number | string | null;
  source: { machineId: string; name: string; path: string; kind: 'folder' | 'file' };
  target: { machineId: string; name: string; path: string };
  again: boolean;
  phase: 'preparing' | 'sending' | 'finishing' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  bytes: { total: number | null; sent: number }; files: { total: number | null; sent: number };
  rate: number | null; eta: number | null;
  changed: { files: number; bytes: number } | null;
  route: 'direct' | 'relay' | null; error: string | null;
  left: { path: string; why: string }[];
  /** The other machine has newer work in the folder. An empty one: Helm could not check. */
  conflict?: { files: string[]; count: number; commits: number };
}

/** What a send will carry - and what it deliberately will not. */
export interface TransferSkipped { path: string; reason: string }
export interface TransferWarning { code: string; path?: string; message: string }
export interface TransferPreflight {
  files: number;
  bytes: number;
  envFiles: string[];
  skipped: number;
  skippedEntries: TransferSkipped[];
  omittedEntries: number;
  warnings: TransferWarning[];
  requiresAcknowledgement: boolean;
}
export interface TransferPreview {
  sourceMachineId: string;
  rootName: string;
  digest: string;
  git?: { commit?: string; branch?: string; remote?: string } | null;
  preflight: TransferPreflight;
  /** Over the sealed-send cap: only a task send can carry it, by resumable copy. */
  bulk?: { files: number | null; bytes: number; reason: string };
}
export interface ReadinessCheck {
  code: string;
  status: 'pass' | 'warning' | 'fail' | string;
  path?: string;
  message: string;
}
export interface TransferReadiness {
  status: 'needs-setup' | 'unverified' | string;
  verified: boolean;
  checks: ReadinessCheck[];
}
export interface TransferReceipt {
  folder: string;
  files: number;
  bytes: number;
  skipped: number;
  skippedEntries: TransferSkipped[];
  digest: string;
  readiness: TransferReadiness;
  repository?: { remote: string; configured: boolean; error?: string };
}
export interface TransferResult {
  sent: boolean;
  requiresAcknowledgement?: boolean;
  transferId?: string;
  targetMachineId?: string;
  targetName?: string;
  preflight: TransferPreflight;
  receipt?: TransferReceipt;
}
export interface TaskTransferResult {
  sent: boolean;
  requiresAcknowledgement?: boolean;
  status?: 'running' | 'queued' | 'copying' | 'failed';
  error?: string;
  /** A big project copying ahead of its task: how far it got. */
  progress?: { phase: 'pausing' | 'copying' | 'starting' | SendJob['phase']; folder: string; bytes: number; total: number | null; percent?: number; rate?: number | string | null; files?: SendJob['files']; eta?: number | null; jobId?: string };
  handoffId?: string;
  targetMachineId?: string;
  targetName?: string;
  route?: 'direct' | 'relay';
  warning?: string;
  preflight: TransferPreflight;
  receipt?: { sessionId: string; folder: string; files: number; bytes: number };
}
export interface TaskReturnState {
  status: string;
  error?: string;
  folder?: string;
  sourceFolder?: string;
  conflicts?: string[];
  changed?: number;
}

/** `worktrees` are other checkouts of this repo that have threads in them. */
export interface Project { path: string; title: string; worktrees?: string[] }

export interface Tool { name: string; input: string }
export interface Message {
  role: 'user' | 'assistant';
  text: string;
  tools: Tool[];
  thinking?: boolean;
  at?: string | number;
  sourceId?: string;
  visual?: import('./session/types').Visual;
  attachments?: { filename: string; mime: string; data?: string; missing?: boolean }[];
}

type RpcRoute = 'direct' | 'relay' | 'http';
type Pending = {
  resolve: (v: any) => void; reject: (e: Error) => void;
  direct?: Peer; env?: string; hedged?: boolean;
  relay?: WebSocket;
  routes?: Set<RpcRoute>;
  recover?: () => void;
  readKey?: string;
  quietAfter?: number;
  payloadAt?: number;
  /** The machine asked, and the pieces of its reply so far: how fast the link is. */
  machine?: string; partAt?: number; parts?: number;
  /** A photo or recording on its way up in pieces. */
  uploading?: boolean;
  sentAt?: Partial<Record<RpcRoute, number>>;
};
type Listener = (env: string, kind: string, payload: any) => void;

const ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];

/** A direct connection to one environment, with the relay as the fallback. */
interface Peer {
  pc: RTCPeerConnection;
  channel: RTCDataChannel;
  ready: boolean;
  negotiation: string;
  /** Last successful request on this exact channel. */
  answeredAt?: number;
  remoteReady: boolean;
  candidates: RTCIceCandidateInit[];
  fragments: Map<string, { n: number; parts: string[]; got: number }>;
  deadline?: ReturnType<typeof setTimeout>;
  disconnectedTimer?: ReturnType<typeof setTimeout>;
  /** When the channel last carried anything, and whether a check is out. */
  heard?: number;
  checking?: boolean;
  /** Reads the machine's compressed frames (peer.js DeflateLink). */
  inflate?: { write: (bytes: ArrayBuffer) => void; close: () => void };
}

/**
 * Frames from one raw deflate stream of newline-ended JSON, in order. The
 * machine flushes after each frame and may split the bytes anywhere, so they
 * are read as one stream, not message by message.
 */
function inflater(onFrame: (msg: Record<string, any>) => void, onError: () => void) {
  const stream = new DecompressionStream('deflate-raw');
  const writer = stream.writable.getWriter();
  const reader = stream.readable.pipeThrough(new TextDecoderStream()).getReader();
  let text = '';
  void (async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      text += value;
      for (let end = text.indexOf('\n'); end >= 0; end = text.indexOf('\n')) {
        const line = text.slice(0, end);
        text = text.slice(end + 1);
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        if (msg && typeof msg === 'object' && !Array.isArray(msg)) onFrame(msg);
      }
    }
  })().catch(onError);
  return {
    write: (bytes: ArrayBuffer) => { writer.write(new Uint8Array(bytes)).catch(onError); },
    close: () => { writer.abort().catch(() => {}); },
  };
}

/**
 * Mirrors packages/connect/src/peer.js: libdatachannel and browsers cap a
 * single data-channel message (~256KB max, less in practice), while an old
 * chat's history reply can be megabytes. Frames over DC_CHUNK_AT bytes are
 * fragmented into `dc-chunk` pieces and reassembled here. The WebSocket relay
 * path has no such limit and is never fragmented.
 */
const DC_CHUNK_AT = 16_000;
const DC_CHUNK_TYPE = 'dc-chunk';
// Kept narrow. Action status uses the authenticated /api/action route;
// the other reads use /api/read.
// Untracked writes must never acquire replay semantics.
const HTTP_READ_METHODS = new Set([
  'session.events', 'session.messages', 'session.visual', 'session.photo', 'session.list', 'model.list',
  'session.commands', 'env.info', 'session.watch', 'session.unwatch',
  'project.list', 'net.routes', 'session.action-status',
]);
/**
 * Questions that change nothing, so asking twice is safe. When the link
 * drops or Helm restarts, the app waits for the machine and asks once more.
 */
const SAFE_READS = new Set([...HTTP_READ_METHODS,
  'agent.list', 'browser.list', 'chat.move-status', 'cli.versions', 'forward.list', 'fs.index', 'fs.list', 'fs.search',
  'git.account', 'git.accounts', 'git.diff', 'git.file', 'git.files', 'git.graph', 'git.jobs', 'git.pr-detail', 'git.prs', 'git.status',
  'github.find', 'github.repos', 'guest.options', 'integrations.list', 'keys.list', 'machine.stats', 'model.news', 'owner.get',
  'profile.list', 'schedule.list', 'screen.status', 'send.list', 'send.status', 'session.agent-messages', 'session.inventory',
  'session.search', 'share.list', 'sidebar.get', 'task.status', 'tool.list', 'transfer.preview', 'usage.limits', 'usage.report', 'usage.work', 'voice.direct',
]);
for (const live of ['session.watch', 'session.unwatch', 'session.action-status']) SAFE_READS.delete(live);
/** A Helm update restarts a machine in a few seconds. */
const LINK_BACK_MS = 8000;
const lostLink = (error: any) => ['offline', 'disconnected'].includes(error?.code)
  || /^(?:not connected|disconnected|environment is not connected)$|connection (?:closed|lost)|failed to fetch|network ?error|is restarting/i.test(error?.message ?? '');

/** Reads a chat screen sends beside its first page; they wait for it. */
const AFTER_FIRST_PAGE = new Set(['session.list', 'session.commands', 'model.list', 'usage.limits', 'git.status']);
const FIRST_PAGE_WAIT_MS = 4000;
/** The chats a device with no list asks for first. */
const FIRST_ROWS = 40;
/** A reply gets this long on a socket that works before the backup route starts. */
const BUSY_LINK_MS = 12_000;
/** Reply text per ms, before compression. Below this a link is slow: about 30 KB/s on the wire. */
const SLOW_CHARS_PER_MS = 120;
/** One link speed counts this long. */
const PACE_MS = 5 * 60_000;
/** No reply came back faster than this: a weak link, before a large reply can prove it. */
const FAR_MS = 450;
/** Pieces of a photo on their way at once: few on a slow link, so small requests pass. */
const UPLOAD_SLOW = 4, UPLOAD_FAST = 32;

/** A held chat list with a machine's changes applied, or null if they do not fit it. */
function applyListChanges(held: Session[], r: any): Session[] | null {
  if (typeof r?.digest !== 'string') return null;
  if (r.unchanged) return held;
  if (!Array.isArray(r.changed)) return null;
  // Rows that stay keep their order; `at` holds the new place of each changed one.
  if (Array.isArray(r.gone) && Array.isArray(r.at) && r.at.length === r.changed.length) {
    const out = new Set<string>([...r.gone, ...r.changed.map((s: Session) => s.id)]);
    const rows = held.filter((s) => !out.has(s.id));
    const next: Session[] = [];
    let row = 0;
    r.at.forEach((place: number, i: number) => {
      while (next.length < place && row < rows.length) next.push(rows[row++]);
      next.push(r.changed[i]);
    });
    for (; row < rows.length; row++) next.push(rows[row]);
    return next;
  }
  if (!Array.isArray(r.ids)) return null;
  const byId = new Map(held.map((s) => [s.id, s]));
  for (const s of r.changed) byId.set(s.id, s);
  const rebuilt = r.ids.map((id: string) => byId.get(id));
  return rebuilt.every(Boolean) ? rebuilt : null;
}

function sendDirect(channel: RTCDataChannel, frame: string): boolean {
  try {
    if (frame.length <= DC_CHUNK_AT) {
      channel.send(frame);
      return true;
    }
    const gid = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const n = Math.ceil(frame.length / DC_CHUNK_AT);
    for (let i = 0; i < n; i++) {
      channel.send(JSON.stringify({
        t: DC_CHUNK_TYPE, gid, i, n,
        data: frame.slice(i * DC_CHUNK_AT, (i + 1) * DC_CHUNK_AT),
      }));
    }
    return true;
  } catch {
    return false;
  }
}

/** How long to wait for a hub to answer before writing it off for this attempt. */
/**
 * How long to wait before settling for the hubs that have answered.
 *
 * Short, because on a good network every hub answers in milliseconds and this
 * is the cold open of the whole app.
 */
const PROBE_MS = 2500;

/**
 * How long a hub is still allowed to answer.
 *
 * These are two different questions and treating them as one was a bug. The
 * owner's laptop sits behind a VPN exit node in another country, so its own
 * hub answers on loopback in 2ms while the VM's answers in 3-7 seconds. With
 * one 2.5s deadline the VM's hub never answered at all, the laptop's hub won
 * by default - and that hub cannot see the VM, because the VM dials out to it
 * and never the other way round. The app then said the VM was offline while
 * it was serving the phone perfectly well.
 *
 * "Slow" must not be allowed to read as "gone". So a far hub gets until here
 * to reply, and `connect` attaches to the best answer it has at PROBE_MS and
 * upgrades if something with more reach arrives afterwards.
 */
const PROBE_PATIENCE_MS = 30_000;

/** How many addresses to keep for a network. Newest win. */
const MAX_ENDPOINTS = 12;

/** Files up to this many base64 characters stay inside a saved send. Bigger ones go to IndexedDB. */
const INLINE_FILES = 64 * 1024;
const FILES_KEY = 'send-files:';

/**
 * Can this page even try that address? A page served over https is forbidden
 * by the browser from fetching plain-http addresses (mixed content), so
 * probing a LAN hub like `http://192.168.x.x:8787` from the VM-hosted PWA
 * fails every time. Skip those rather than spending a probe timeout on them.
 */
/** The origin this page was served from, if it was served from one. */
const here = (): string[] => (typeof location === 'undefined' || !location.origin ? [] : [location.origin]);

const reachableFromHere = (base: string) => {
  try {
    const url = new URL(base);
    return !url.username && !url.password && !url.search && !url.hash && url.pathname === '/'
      && (url.protocol === 'https:' || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
  } catch { return false; }
};
/** This machine's own Helm: the page and its hub share one computer. */
const onLoopback = (base: string) => {
  try { return LOOPBACK_HOST.test(new URL(base).hostname); } catch { return false; }
};

/** A hub that answered: where it is, how much of the network it can see. */
interface Reached { base: string; reach: number; elapsed: number; machines: Set<string> }

interface ProbeResult {
  best: string | null;
  unauthorized: boolean;
  answered: Set<string>;
  reached: Reached[];
}

/**
 * Most machines visible wins; nearest is only the tie-break. Reach can be
 * asymmetric - the laptop dials out to a VM that cannot dial back in, so the
 * laptop's hub sees only itself while the VM's sees both. Picking the nearest
 * hub would quietly cost you every machine it cannot reach.
 */
const byReach = (a: Reached, b: Reached) => b.reach - a.reach || a.elapsed - b.elapsed;

/**
 * Ask every hub at once, and report what has come back whenever asked.
 *
 * One request per endpoint, ever: the results accumulate as they arrive, so
 * "the best answer so far" and "the best answer there is" are two reads of
 * the same round rather than two rounds.
 */
function startProbes(endpoints: string[], token: string, timeout: number, onReach?: (reached: Reached[]) => void, authorize?: (base: string, signal: AbortSignal) => Promise<Record<string, string>>) {
  const statuses: number[] = [];
  // Answering at all is worth knowing separately from winning: a 401 is a
  // machine that is there and refusing us, which is not a dead address.
  // `learn()` uses this to tell a stale address from a sleeping one.
  const answered = new Set<string>();
  const up: Reached[] = [];
  let first!: () => void;
  const firstReached = new Promise<void>((resolve) => { first = resolve; });

  const probes = endpoints.map(async (base) => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeout);
    const started = performance.now();
    try {
      const proof = await authorize?.(base, ctl.signal);
      const res = await fetch(`${base}/api/network`, {
        redirect: 'error',
        signal: ctl.signal,
        headers: { authorization: `Bearer ${token}`, ...proof },
      });
      statuses.push(res.status);
      answered.add(base);
      if (!res.ok) return;
      const body = await res.json();
      const machines = new Set<string>((body.machines ?? []).filter((m: Environment) => m.online).map((m: Environment) => m.id));
      up.push({
        base,
        reach: machines.size,
        machines,
        elapsed: performance.now() - started,
      });
      first();
      onReach?.(up.slice().sort(byReach));
    } catch (error) { if ((error as { code?: string })?.code === 'unauthorized') statuses.push(401); }
    finally { clearTimeout(timer); }
  });

  return {
    firstReached,
    settled: Promise.allSettled(probes),
    result(): ProbeResult {
      const ranked = up.slice().sort(byReach);
      return {
        best: ranked[0]?.base ?? null,
        // Every machine that answered said no: the token is dead, and saying
        // so beats "retrying" until the end of time.
        unauthorized: !ranked.length && statuses.length > 0 && statuses.every((s) => s === 401),
        answered,
        reached: ranked,
      };
    },
  };
}

/**
 * The best hub we can have quickly, and the best hub there is.
 *
 * `soon` resolves when every probe has settled, or at `settleAfter` if some
 * are still out - the app attaches to whatever has answered by then, which on
 * a normal network is everything. `later` resolves when the last probe
 * finishes, so a hub that was merely far away still gets counted.
 */
function probeInTwoPhases(endpoints: string[], token: string, settleAfter = PROBE_MS, onReach?: (reached: Reached[]) => void, authorize?: (base: string, signal: AbortSignal) => Promise<Record<string, string>>) {
  const round = startProbes(endpoints, token, PROBE_PATIENCE_MS, onReach, authorize);
  let deadlineTimer: ReturnType<typeof setTimeout>;
  let graceTimer: ReturnType<typeof setTimeout>;
  const deadline = new Promise<void>((resolve) => { deadlineTimer = setTimeout(resolve, settleAfter); });
  // One sleeping address must not impose a 2.5s delay on a healthy local hub.
  // Give near-simultaneous replies a brief chance to offer greater reach.
  const first = round.firstReached.then(() => new Promise<void>((resolve) => { graceTimer = setTimeout(resolve, 150); }));
  return {
    soon: Promise.race([round.settled, deadline, first]).then(() => {
      clearTimeout(deadlineTimer); clearTimeout(graceTimer);
      return round.result();
    }),
    available: Promise.race([round.firstReached, round.settled]).then(() => round.result()),
    later: round.settled.then(() => round.result()),
  };
}

export class Client {
  private ws: WebSocket | null = null;
  /** When the hub's socket last brought anything. */
  private heardAt = 0;
  private seq = 0;
  private pending = new Map<string, Pending>();
  private listeners = new Set<Listener>();
  private subscribed = new Set<string>();
  /**
   * Machines whose events the hub holds back because a direct link carries
   * them. Both routes used to deliver every event, so a phone downloaded each
   * one twice. A quiet link is checked (checkDirect); losing it takes the
   * hub's copy back and resyncs what the gap may have missed.
   */
  private quiet = new Set<string>();
  private quietCheck: ReturnType<typeof setInterval> | undefined;
  private backoff = 500;
  private closed = false;
  private connecting = false;
  private connectStartedAt = 0;
  private recoveryTimer: ReturnType<typeof setInterval> | undefined;
  private backgrounded = false;
  /** When the page last came back from the background. */
  private wokeAt = 0;
  private connectVersion = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  private disconnectSocket: ((reason: string, retry?: boolean) => void) | null = null;
  private retireSocket: (() => void) | null = null;
  private socketCleanups = new Set<() => void>();
  private lastGoodHub: string | null = null;
  private probeSocket: ((reset?: boolean) => void) | null = null;
  private failedHubs = new Map<string, number>();
  private httpReads = new Set<() => void>();
  private peers = new Map<string, Peer>();
  private presencePoll: ReturnType<typeof setInterval> | null = null;
  private reachPoll: ReturnType<typeof setInterval> | null = null;
  private reachCheck: Promise<unknown> | null = null;
  private onVisible = (event?: Event) => {
    if (this.closed) return;
    if (document.visibilityState !== 'visible') { this.backgrounded = true; return; }
    const resumed = this.backgrounded || event?.type === 'pageshow' || event?.type === 'resume';
    this.backgrounded = false;
    if (resumed) this.wokeAt = Date.now();
    // Picking the phone back up. It may well be on a different network than
    // it was when you put it down, so anything relaying is worth another go.
    this.retryDirectNow();
    this.checkDirect(true);
    this.probeSocket?.(resumed);
    this.refreshReachability();
    // Coming back to the foreground: the socket is almost certainly dead and
    // the backoff timer may be ten seconds out. Try now.
    this.recoverConnection(true);
  };

  /**
   * The network underneath us changed - Wi-Fi to cellular, one LAN to
   * another. A socket can survive that looking open while reaching nothing,
   * and the hub that was the right one to hold may not be reachable at all
   * any more. Drop it and race the addresses again; closing here goes through
   * `onclose`, which is what schedules the fresh attempt.
   */
  private onNetworkChange = () => {
    if (this.closed) return;
    this.backoff = 500;
    this.failedHubs.clear();
    // Moving between networks is exactly when a direct connection that was
    // impossible becomes possible - the phone that just joined the wifi the
    // machine is on. Do not make it wait out a backoff to find that out.
    for (const env of [...this.peers.keys()]) this.dropDirect(env);
    this.pace.clear();
    this.connectVersion++;
    for (const cleanup of this.socketCleanups) cleanup();
    this.disconnectSocket?.('network changed', false);
    this.connecting = false;
    this.connect().catch(() => {});
  };
  private onOffline = () => {
    if (this.closed) return;
    this.connectVersion++;
    for (const cleanup of this.socketCleanups) cleanup();
    for (const env of [...this.peers.keys()]) this.dropDirect(env);
    this.disconnectSocket?.('network offline', false);
    this.connecting = false;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    this.emit('', 'connection', { online: false, reachable: false, hub: this.relay });
    this.scheduleReconnect();
  };
  // Browsers can move between Wi-Fi and mobile data without going offline.
  // Connection quality changes also fire this event, so probe healthy links
  // instead of discarding them on every bandwidth estimate.
  private onConnectionChange = () => {
    if (this.closed) return;
    this.probeSocket?.();
    this.retryDirectNow();
    this.refreshReachability();
    this.recoverConnection(true);
  };
  private browserConnection = typeof navigator === 'undefined' ? undefined
    : (navigator as Navigator & { connection?: EventTarget }).connection;
  /** What the last connection attempt ran into, for the diagnostics line. */
  public lastError = '';

  /** The hub we are currently attached to. */
  public relay: string;

  /** Which machines are currently reachable without going through a hub. */
  directTo(env: string) { return this.peers.get(env)?.ready ?? false; }

  /**
   * What one round trip to a machine costs, in milliseconds.
   *
   * Worth measuring rather than assuming, because the two routes differ by
   * two orders of magnitude. A direct peer connection on the same wifi is a
   * few milliseconds; the same phone relaying through a hub on the other
   * side of the world was measured at 1.1 seconds a round trip, every leg of
   * it crossing the same slow link twice. The terminal reads this to decide
   * how to draw, and the sidebar shows it so a bad connection looks like a
   * bad connection instead of like broken software.
   */
  private rttSamples = new Map<string, number[]>();
  private readDurations = new Map<string, number>();
  private rttTimers = new Map<string, ReturnType<typeof setInterval>>();

  /**
   * The lowest of the last few samples, not an average of them.
   *
   * What we want to know is what the path costs, and every source of error
   * only ever adds: a busy main thread, a page still loading, a daemon
   * reading a file. Averaging folds all of that in, and smoothing spreads
   * it over the next minute - the first version of this showed "947ms" on a
   * connection that was actually 3ms, for forty seconds after opening the
   * machine, which is exactly the wrong thing to tell someone wondering why
   * their terminal feels slow. The minimum is the honest floor and it
   * recovers the moment one clean sample lands.
   */
  private static RTT_KEEP = 8;

  latency(env: string): number | null {
    const samples = this.rttSamples.get(env);
    return samples?.length ? Math.min(...samples) : null;
  }

  /**
   * Which pair of addresses a direct connection actually settled on.
   *
   * "Direct" is not one thing. A pair of `host` candidates on the same wifi
   * is a millisecond; a pair of `srflx` ones is a trip out to whatever the
   * internet thinks your address is and back, which behind a VPN means a
   * datacentre on another continent - measured here at 575ms while the app
   * cheerfully said "direct connection". Worth being able to see.
   */
  async route(env: string): Promise<{ local?: string; remote?: string; rttMs?: number } | null> {
    const peer = this.peers.get(env);
    if (!peer?.ready) return null;
    try {
      const stats = await peer.pc.getStats();
      let pair: any = null;
      stats.forEach((r: any) => {
        if (r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded') pair = r;
      });
      if (!pair) return null;
      const find = (id: string) => { let out: any = null; stats.forEach((r: any) => { if (r.id === id) out = r; }); return out; };
      return {
        local: find(pair.localCandidateId)?.candidateType,
        remote: find(pair.remoteCandidateId)?.candidateType,
        rttMs: pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Start measuring, and keep measuring, until every watcher has stopped.
   *
   * Refcounted because two things want this at once - the machine header,
   * which shows the number, and the terminal, which uses it to decide
   * whether to draw keystrokes before they land. Without the count, closing
   * one would silently stop the other's measurements and the terminal would
   * quietly go back to feeling slow.
   */
  private rttWatchers = new Map<string, number>();

  watchLatency(env: string) {
    this.rttWatchers.set(env, (this.rttWatchers.get(env) ?? 0) + 1);
    if (this.rttTimers.has(env)) return () => this.unwatchLatency(env);
    let pending = false;
    const ping = async () => {
      if (pending || (!this.connected && !this.directTo(env))) return;
      pending = true;
      const started = performance.now();
      try {
        await this.rpc(env, 'ping', {}, 15_000);
        const sample = performance.now() - started;
        const samples = this.rttSamples.get(env) ?? [];
        samples.push(sample);
        // A bounded window, so moving from wifi to cellular shows up rather
        // than being outvoted forever by one good sample from before.
        while (samples.length > Client.RTT_KEEP) samples.shift();
        this.rttSamples.set(env, samples);
      } catch {
        this.rttSamples.delete(env);
      }
      finally { pending = false; }
      this.emit(env, 'latency', { env, ms: this.latency(env) });
    };
    ping();
    // Often enough that the window fills while you are still looking at the
    // machine you just opened, and cheap: the reply is a timestamp. Skipped
    // while hidden - a latency nobody can see is not worth a radio wake-up.
    const timer = setInterval(() => { if (!document.hidden) ping(); }, 3_000);
    this.rttTimers.set(env, timer);
    return () => this.unwatchLatency(env);
  }

  private unwatchLatency(env: string) {
    const left = (this.rttWatchers.get(env) ?? 1) - 1;
    if (left > 0) { this.rttWatchers.set(env, left); return; }
    this.rttWatchers.delete(env);
    const timer = this.rttTimers.get(env);
    if (timer) clearInterval(timer);
    this.rttTimers.delete(env);
    this.rttSamples.delete(env);
  }

  constructor(public endpoints: string[], public token: string, trust?: HubTrust, public auth = new HubAuth(token, trust)) {
    // Wherever this page came from is a hub that works: it just served the
    // page. Stored endpoints can be years of addresses old, so it goes in
    // whether or not the list remembers it.
    this.endpoints = [...new Set([...here(), ...endpoints])].slice(0, MAX_ENDPOINTS);
    this.relay = this.endpoints[0];
    // Known before the first message goes out.
    void hereMachine();
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisible);
      document.addEventListener('resume', this.onVisible);
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('online', this.onNetworkChange);
      window.addEventListener('offline', this.onOffline);
      window.addEventListener('pageshow', this.onVisible);
      window.addEventListener('focus', this.onVisible);
    }
    this.browserConnection?.addEventListener('change', this.onConnectionChange);
  }

  /**
   * While the socket is down but a hub still answers HTTP, keep presence
   * honest by asking over HTTP. A carrier that mangles WebSocket upgrades
   * should degrade the app to "a bit slower", not to "everything is offline".
   */
  private startPresencePoll() {
    if (this.presencePoll) return;
    this.presencePoll = setInterval(() => {
      if (this.connected || this.closed || document.hidden) return;
      const version = this.connectVersion;
      this.environments()
        .then((r) => {
          // This snapshot may have been in flight while a new socket opened.
          if (this.closed || this.connected || version !== this.connectVersion) return;
          for (const env of r.environments) {
            this.emit(env.id, 'presence', { env: env.id, online: env.online, info: env.info, name: env.name });
          }
          // Said once. Each repeat redrew the app, and the machine list
          // asked the hub again for what this poll had just read.
          const told = this.told;
          if (told?.online !== false || told.reachable !== true || told.error) {
            this.emit('', 'connection', { online: false, reachable: true, hub: this.relay });
          }
        })
        .catch(() => {});
    }, 10_000);
  }
  private stopPresencePoll() {
    if (this.presencePoll) clearInterval(this.presencePoll);
    this.presencePoll = null;
  }

  /**
   * Move to another hub for more reach, or for the same reach clearly
   * faster - the same rule the machines use between themselves: under 70%
   * of the current hub's time and at least 20ms quicker, and not within 30
   * seconds of the last move, so one slow answer never makes it flap.
   */
  private upgradeHub(reached: Reached[], version: number, hub: string) {
    if (this.closed || !this.connected || version !== this.connectVersion || this.relay !== hub) return;
    const current = reached.find(candidate => candidate.base === hub);
    if (!current) return;
    // Equal counts can describe disjoint machines. Preserve every route we
    // have now, including the one carrying an open terminal.
    const eligible = reached.filter(c => [...current.machines].every(id => c.machines.has(id)));
    const faster = eligible.filter(c => c.reach === current.reach && c.base !== hub
      && c.elapsed < current.elapsed * 0.7 && current.elapsed - c.elapsed > 20)
      .sort((a, b) => a.elapsed - b.elapsed)[0];
    const broader = eligible.find(c => c.reach > current.reach);
    const best = broader ?? (faster && Date.now() - this.hubMovedAt >= 30_000 ? faster : null);
    if (!best || best.base === hub) return;
    this.hubMovedAt = Date.now();
    this.backoff = 500;
    void this.connect(best.base).catch(() => {});
  }
  private hubMovedAt = 0;

  private refreshReachability() {
    if (this.closed || !this.connected || this.reachCheck || document.hidden) return;
    const version = this.connectVersion;
    const hub = this.relay;
    const endpoints = this.endpoints.filter(base => reachableFromHere(base)
      && (base === hub || (this.failedHubs.get(base) ?? 0) <= Date.now()));
    const round = startProbes(endpoints, this.token, PROBE_PATIENCE_MS,
      reached => this.upgradeHub(reached, version, hub), (base, signal) => this.auth.headers(base, 'GET', '/api/network', signal));
    this.reachCheck = round.settled.finally(() => { this.reachCheck = null; });
  }

  get connected() { return this.ws?.readyState === WebSocket.OPEN; }

  /**
   * Keep trying to connect until it works or the client is closed.
   *
   * The retry has to be re-armed on *every* failure path. Failing to find any
   * reachable hub - a phone in airplane mode, the VM rebooting - throws before
   * a WebSocket ever exists, so the socket's own close handler cannot be the
   * only thing that schedules the next attempt; that is how the app used to
   * end up showing "retrying" forever while retrying nothing.
   */
  private scheduleReconnect() {
    if (this.closed || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      this.connect().catch(() => {});
    }, this.backoff);
    this.backoff = Math.min(this.backoff * 2, 15_000);
  }

  private recoverConnection(immediate = false) {
    if (this.closed || this.connected) return;
    if (this.connecting) {
      if (Date.now() - this.connectStartedAt < 60_000) return;
      this.connectVersion++;
      for (const cleanup of this.socketCleanups) cleanup();
      this.connecting = false;
    }
    if (this.ws) this.disconnectSocket?.('connection closed without notification', false);
    if (!immediate && this.reconnectTimer) return;
    if (immediate) this.backoff = 500;
    void this.connect().catch(() => {});
  }

  private prepareSocket(hub: string) {
    if (!reachableFromHere(hub)) throw new Error('Use HTTPS to connect to another machine.');
    let ws: WebSocket | undefined;
    let cancelled = false;
    let finishSocket: ((error?: Error) => void) | undefined;
    const cancel = () => { cancelled = true; finishSocket?.(new Error('connection superseded')); };
    this.socketCleanups.add(cancel);
    const ready = this.auth.protocols(hub).then(protocols => new Promise<WebSocket>((resolve, reject) => {
      if (cancelled) { reject(new Error('connection superseded')); return; }
      ws = new WebSocket(`${hub.replace(/^http/, 'ws')}/ws?chunks=1&pieces=1`, protocols);
      const timer = setTimeout(() => finishSocket?.(new Error('socket connection timed out')), 20_000);
      finishSocket = (error?: Error) => {
        clearTimeout(timer); this.socketCleanups.delete(cancel);
        ws!.onopen = ws!.onerror = ws!.onclose = null;
        if (error) { try { ws!.close(); } catch {} reject(error); } else resolve(ws!);
      };
      ws.onopen = () => finishSocket?.();
      ws.onerror = ws.onclose = () => finishSocket?.(new Error('could not reach the hub'));
    })).finally(() => this.socketCleanups.delete(cancel));
    return { get ws() { return ws; }, ready, cancel };
  }

  async connect(hubHint: string | null = null): Promise<void> {
    if (this.closed || this.connecting || (this.connected && !hubHint)) return;
    if (this.auth.needsPairing) { this.emit('', 'unauthorized', {}); return; }
    if (!this.recoveryTimer) this.recoveryTimer = setInterval(() => this.recoverConnection(), 5000);
    const migrating = this.connected;
    clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    const version = ++this.connectVersion;
    this.connecting = true;
    this.connectStartedAt = Date.now();

    let hub: string | null = null;
    let prepared: ReturnType<Client['prepareSocket']> | undefined;
    let reached: Reached[] = [];
    let unauthorized = false;
    try {
      // What was actually tried, and what actually answered. `learn()` needs
      // both: an address it skipped is not an address that failed.
      const candidates = this.endpoints.filter(reachableFromHere);
      const healthy = candidates.filter(base => (this.failedHubs.get(base) ?? 0) <= Date.now());
      // HTTP can work where WebSocket upgrades fail. Give another hub a
      // chance after a broken socket instead of selecting the same HTTP
      // winner forever. With only one option, continue trying that option.
      const tried = healthy.length ? healthy : candidates;
      this.tried = new Set(tried);

      if (hubHint && tried.includes(hubHint)) hub = hubHint;

      if (!hub) {
        const warmHub = this.lastGoodHub ?? here().find(base => candidates.includes(base));
        if (warmHub && candidates.includes(warmHub)) prepared = this.prepareSocket(warmHub);
        let offerAlternative!: (base: string) => void;
        const alternative = new Promise<string>(resolve => { offerAlternative = resolve; });
        const { soon, available, later } = probeInTwoPhases(tried, this.token, PROBE_MS,
          results => {
            reached = results;
            const other = results.find(candidate => candidate.base !== warmHub);
            if (other) offerAlternative(other.base);
            if (hub) this.upgradeHub(results, version, hub);
          }, (base, signal) => this.auth.headers(base, 'GET', '/api/network', signal));
        const selection = soon.then(probe => probe.best ? probe : available);
        const warm = prepared?.ready.then(() => {
          return { best: warmHub!, unauthorized: false, answered: new Set([warmHub!]) };
        })
          .catch(() => selection);
        let probe = await (warm ? Promise.race([selection, warm]) : selection);
        // A slow network is still a network. If no hub has answered yet,
        // consume the same round's eventual answer instead of discarding it
        // and repeating a 2.5s deadline that can never succeed.
        if (!probe.best) probe = await available;
        if (!probe.best && prepared) {
          try {
            await prepared.ready;
            probe = { ...probe, best: warmHub!, unauthorized: false };
          } catch {}
        }
        ({ best: hub, unauthorized } = probe);
        if (prepared && hub !== warmHub) { prepared.cancel(); prepared = undefined; }
        if (prepared && prepared.ws?.readyState !== WebSocket.OPEN) {
          try {
            hub = await Promise.race([prepared.ready.then(() => hub), alternative]);
            if (hub !== warmHub) { prepared.cancel(); prepared = undefined; }
          }
          catch { prepared = undefined; }
        }
        this.answered = probe.answered;

        // A hub that was still thinking when we settled may see more of the
        // network than the one we took. Attaching to a hub that cannot see a
        // machine makes that machine look switched off - which is exactly
        // what a VPN'd laptop did, showing its own VM as offline while the
        // phone was talking to it happily. Worth one reconnect to move, but
        // only for strictly more reach, never for a few milliseconds.
        const settledOn = hub;
        later.then((full) => {
          if (settledOn) this.upgradeHub(full.reached, version, settledOn);
        }).catch(() => {});
      }
    } finally {
      if (!hub && version === this.connectVersion && !this.closed) {
        this.connecting = false;
        if (unauthorized) {
          // Every machine that answered said no. The token is dead; say so
          // instead of showing "retrying" until the end of time.
          this.closed = true;
          this.emit('', 'unauthorized', {});
        } else {
          this.lastError = 'no hub answered';
          this.emit('', 'connection', { online: false, reachable: false });
          this.scheduleReconnect();
        }
      }
    }
    if (version !== this.connectVersion) { prepared?.cancel(); return; }
    if (!hub) throw new Error('no machine in this network is reachable right now');
    if (!reachableFromHere(hub)) throw new Error('Use HTTPS to connect to another machine.');
    if (this.closed) { prepared?.cancel(); this.connecting = false; return; }
    if (!migrating) this.relay = hub;

    let protocols: string[] | undefined;
    try { protocols = prepared?.ws ? undefined : await this.auth.protocols(hub); }
    catch (error) {
      this.connecting = false;
      if ((error as { code?: string })?.code === 'unauthorized') this.emit('', 'unauthorized', {});
      else if (!migrating) { this.lastError = String((error as Error)?.message || error); this.scheduleReconnect(); }
      throw error;
    }
    if (this.closed || version !== this.connectVersion) { prepared?.cancel(); return; }
    await new Promise<void>((resolve, reject) => {
      const url = `${hub.replace(/^http/, 'ws')}/ws?chunks=1&pieces=1`;
      // Keep credentials out of URLs and access logs.
      const ws = prepared?.ws ?? new WebSocket(url, protocols);
      if (!migrating) this.ws = ws;
      const assembly: Pick<Peer, 'fragments'> = { fragments: new Map() };
      let settled = false, stopped = false;
      let drain: ReturnType<typeof setTimeout> | undefined;
      let lastReceived = Date.now(), awaiting = false;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      let woke: ReturnType<typeof setTimeout> | undefined;
      const hasPending = () => [...this.pending.values()].some(p => p.relay === ws && p.routes?.has('relay'));
      const settle = (err?: Error) => {
        if (settled) return;
        settled = true;
        err ? reject(err) : resolve();
      };
      const stop = (reason: string, retry = true) => {
        if (stopped) return;
        stopped = true;
        assembly.fragments.clear();
        clearTimeout(handshake); clearInterval(heartbeat); clearTimeout(drain); clearTimeout(woke);
        this.socketCleanups.delete(cleanup);
        ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
        if (this.ws === ws) {
          this.ws = null;
          if (version === this.connectVersion) this.connecting = false;
          this.disconnectSocket = this.probeSocket = null;
          this.retireSocket = null;
          this.lastError = reason;
          if (retry) this.failedHubs.set(hub, Date.now() + 15_000);
          if (!this.closed) {
            this.emit('', 'connection', { online: false, reachable: true, hub, error: reason });
            this.startPresencePoll();
            if (retry && !this.connecting) this.scheduleReconnect();
          }
        } else if (!settled && version === this.connectVersion) {
          this.connecting = false;
          if (retry) this.failedHubs.set(hub, Date.now() + 15_000);
          if (!this.connected && !this.closed && retry) this.scheduleReconnect();
        }
        // A replaced hub can still hold writes in flight. A close belongs
        // only to requests sent on this socket; other hubs keep their work.
        for (const [id, pending] of this.pending) {
          if (pending.relay !== ws) continue;
          pending.relay = undefined;
          pending.routes?.delete('relay');
          // A dropped direct peer leaves 'direct' in routes; it cannot answer.
          if (pending.direct?.ready || pending.routes?.has('http')) continue;
          if (!this.closed && pending.recover) { pending.recover(); continue; }
          this.pending.delete(id);
          pending.reject(new Error('disconnected'));
        }
        try { ws.close(); } catch { /* already closed */ }
        settle(new Error(reason));
      };
      // Browsers may leave an upgrade CONNECTING for minutes. HTTP having
      // worked does not prove WebSocket upgrades work on this network.
      const handshake = setTimeout(() => stop('socket connection timed out'), 20_000);
      const cleanup = () => stop('connection superseded', false);
      this.socketCleanups.add(cleanup);
      if (!migrating) this.disconnectSocket = stop;
      const beat = (force = false) => {
        if (stopped || !this.connected || (!force && document.hidden)) return;
        const idle = Date.now() - lastReceived;
        if (awaiting && idle >= 15_000) { stop('connection stopped responding'); return; }
        if (!awaiting && (force || idle >= 10_000)) {
          awaiting = true;
          // Measure the grace from the ping, not from the preceding idle gap.
          lastReceived = Date.now();
          try { this.ping(ws); } catch { stop('connection stopped responding'); }
        }
      };
      const probeSocket = (reset = false) => {
        // Timers may have slept with the page. Give a fresh ping its full
        // grace period instead of declaring a healthy socket dead on wake.
        if (reset) { awaiting = false; lastReceived = Date.now(); }
        beat(true);
        // An unlocked phone often holds a socket its network dropped during
        // sleep. It still looks open, and the usual 15 s wait for its pong
        // left the screen stale that long. After waking, 1.2 s of silence
        // opens a fresh socket beside it (connect() moves over when it opens
        // and retires this one), and 3 s drops this one outright. A slow
        // answer costs one reconnect, so the hub is not marked as failed.
        if (!reset || !awaiting) return;
        clearTimeout(woke);
        woke = setTimeout(() => {
          if (stopped || !awaiting || this.ws !== ws) return;
          void this.connect(hub).catch(() => {});
          woke = setTimeout(() => {
            if (stopped || !awaiting || this.ws !== ws) return;
            stop('connection did not answer after waking', false);
            this.recoverConnection(true);
          }, 1800);
        }, 1200);
      };
      ws.onopen = () => {
        if (stopped || this.closed || version !== this.connectVersion) { stop('connection superseded', false); return; }
        clearTimeout(handshake);
        const retire = this.retireSocket;
        this.ws = ws;
        this.relay = hub;
        this.lastGoodHub = hub;
        this.disconnectSocket = stop;
        this.probeSocket = probeSocket;
        this.retireSocket = () => {
          clearInterval(heartbeat);
          if (!hasPending()) cleanup();
          else drain = setTimeout(cleanup, 60_000);
        };
        retire?.();
        this.connecting = false;
        this.backoff = 500;
        this.lastError = '';
        this.failedHubs.delete(hub);
        lastReceived = Date.now();
        this.stopPresencePoll();
        if (!this.reachPoll) this.reachPoll = setInterval(() => this.refreshReachability(), 15_000);
        for (const env of this.subscribed) if (!this.quiet.has(env)) ws.send(JSON.stringify({ t: 'subscribe', env }));
        // The laptop can sleep with the tab still focused. A missed
        // heartbeat then gives us the only wake signal.
        let previousBeat = Date.now();
        heartbeat = setInterval(() => {
          const previous = previousBeat;
          previousBeat = Date.now();
          if (!document.hidden && previousBeat - previous > 15_000 && previousBeat - lastReceived > 15_000) {
            this.wokeAt = previousBeat;
            probeSocket(true);
          } else beat();
        }, 5000);
        for (const [env, peer] of this.peers) if (!peer.ready) this.dropDirect(env, peer);
        this.retryDirectNow();
        this.emit('', 'connection', { online: true, hub });
        settle();
      };
      ws.onmessage = (ev) => {
        if (stopped) return;
        const msg = this.accumulate(assembly, ev.data, rid => {
          lastReceived = Date.now(); awaiting = false;
          if (this.ws === ws) this.heardAt = lastReceived;
          this.notePayload(ws, rid);
        });
        if (!msg) return;
        lastReceived = Date.now(); awaiting = false;
        if (this.ws === ws) this.heardAt = lastReceived;
        if (msg.t === 'ping') { ws.send(JSON.stringify({ t: 'pong' })); return; }
        if (msg.t === 'pong') { this.pings.get(ws)?.shift()?.(); return; }
        if (msg.t === 'welcome') { if (msg.pieces === 1) this.joins.add(ws); return; }
        if (msg.t === 'rpcResult') {
          if (this.pending.get(msg.id)?.relay === ws) this.receiveRpc(msg, 'relay');
          if (this.ws !== ws && !hasPending()) cleanup();
          return;
        }
        if (this.ws !== ws) return;
        if (msg.t === 'event') this.deliver(msg.env, msg.kind, msg.payload, msg.eid);
        if (msg.t === 'presence') this.emit(msg.env, 'presence', msg);
        if (msg.t === 'signal') this.onSignal(msg.env, msg.payload).catch(() => {});
      };
      ws.onerror = () => stop('could not reach any machine');
      ws.onclose = (ev) => stop(`socket closed (${ev.code}${ev.reason ? ` ${ev.reason}` : ''})`);
      if (ws.readyState === WebSocket.OPEN) ws.onopen({} as Event);
    });

    this.upgradeHub(reached, version, hub);

    // Machines come and go, and each one advertises fresh addresses as it
    // moves; folding them in here is what keeps a device working after the
    // address it was first added on has stopped existing.
    this.network()
      .then((n) => { if (n.endpoints?.length) this.learn(n.endpoints, n.trust); })
      .catch(() => {});
  }

  /** What the last probe tried, and which of those answered. */
  private tried = new Set<string>();
  private answered = new Set<string>();

  /**
   * Remember addresses we did not previously know about, and forget the ones
   * that have stopped being either.
   *
   * Capped, and newest first. A laptop that travels advertises a different
   * private address on every network it joins, and an uncapped list means
   * every cafe it ever visited gets probed on every single connect - slower
   * every time, forever.
   *
   * Dropping is the other half, and it only happens here - after a *successful*
   * connect, holding a freshly advertised list from a hub that answered. An
   * address goes only if the network no longer advertises it AND it was just
   * tried AND it did not answer. So nothing is ever dropped while it works,
   * nothing is dropped that a sleeping machine still advertises, and nothing
   * is dropped on the strength of a failure that might just have been this
   * device being offline - because if it were, we would not be here.
   */
  learn(endpoints: string[], trust?: HubTrust) {
    if (trust) { this.auth.acceptTrust(trust); this.emit('', 'trust', { trust: this.auth.trust }); }
    // `here()` leads, because the cap is a real eviction: two machines
    // advertising a LAN address, a tailnet address, a public one and whatever
    // they had last week is already more than twelve, and the address that
    // served the page was being pushed off the end of the list. The desktop
    // app then sat on "reconnecting" while probing two LAN addresses this
    // laptop had not had for days - with a working hub on the other end of
    // the socket that had just handed it the page.
    const advertised = new Set([...here(), ...endpoints]);
    const alive = this.endpoints.filter(
      (e) => advertised.has(e) || this.answered.has(e) || !this.tried.has(e));
    const merged = [...new Set([...here(), ...endpoints, ...alive])].filter(base => this.auth.allowed(base)).slice(0, MAX_ENDPOINTS);
    const same =
      merged.length === this.endpoints.length &&
      merged.every((e, i) => e === this.endpoints[i]);
    if (same) return;
    this.endpoints = merged;
    this.emit('', 'endpoints', { endpoints: merged });
    this.refreshReachability();
  }

  /** The connection state last told to the screens. */
  private told: { online: boolean; reachable: boolean; error?: string } | null = null;

  private emit(env: string, kind: string, payload: any) {
    if (kind === 'connection') {
      this.told = { online: !!payload.online, reachable: payload.reachable ?? !!payload.online, error: payload.error };
    }
    if (kind === 'presence') { if (payload?.online) this.away.delete(env); else if (!this.away.has(env)) this.away.set(env, Date.now()); }
    for (const l of this.listeners) l(env, kind, payload);
  }

  on(listener: Listener) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /** Tear everything down; used when the signed-in account changes. */
  close() {
    this.closed = true;
    this.connectVersion++;
    for (const cleanup of this.socketCleanups) cleanup();
    clearTimeout(this.reconnectTimer); this.reconnectTimer = undefined;
    clearInterval(this.recoveryTimer); this.recoveryTimer = undefined;
    this.disconnectSocket?.('client closed', false);
    for (const cancel of this.httpReads) cancel();
    for (const p of this.pending.values()) p.reject(new Error('client closed'));
    this.pending.clear();
    this.stopPresencePoll();
    if (this.reachPoll) clearInterval(this.reachPoll);
    this.reachPoll = null;
    clearInterval(this.quietCheck); this.quietCheck = undefined;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisible);
      document.removeEventListener('resume', this.onVisible);
    }
    if (typeof window !== 'undefined') {
      window.removeEventListener('online', this.onNetworkChange);
      window.removeEventListener('offline', this.onOffline);
      window.removeEventListener('pageshow', this.onVisible);
      window.removeEventListener('focus', this.onVisible);
    }
    this.wantDirect.clear();
    this.browserConnection?.removeEventListener('change', this.onConnectionChange);
    for (const timer of this.directRetry.values()) clearTimeout(timer);
    this.directRetry.clear();
    for (const timer of this.rttTimers.values()) clearInterval(timer);
    this.rttTimers.clear(); this.rttWatchers.clear();
    for (const env of [...this.peers.keys()]) this.dropDirect(env);
    try { this.ws?.close(); } catch { /* already closing */ }
  }

  subscribe(env: string) {
    if (this.subscribed.has(env)) return;
    this.subscribed.add(env);
    const peer = this.peers.get(env);
    if (peer?.ready) this.quietHub(env, false);
    else if (this.connected) this.ws!.send(JSON.stringify({ t: 'subscribe', env }));
  }

  /** The direct link carries this machine's events: the hub stops sending them. */
  private quietHub(env: string, subscribedThere = true) {
    if (!this.subscribed.has(env) || this.quiet.has(env)) return;
    this.quiet.add(env);
    if (subscribedThere && this.connected) try { this.ws!.send(JSON.stringify({ t: 'unsubscribe', env })); } catch { /* resubscribed on reconnect */ }
    this.quietCheck ??= setInterval(() => this.checkDirect(), 5000);
  }

  /** The hub sends this machine's events again. True when it had stopped. */
  private wakeHub(env: string) {
    if (!this.quiet.delete(env)) return false;
    if (!this.quiet.size) { clearInterval(this.quietCheck); this.quietCheck = undefined; }
    if (this.connected) try { this.ws!.send(JSON.stringify({ t: 'subscribe', env })); } catch { /* resubscribed on reconnect */ }
    return true;
  }

  /**
   * A direct link can look open and carry nothing: a phone that changed
   * networks, a laptop that slept. While the hub is quiet that would freeze
   * the screen, so a link silent for 10 s gets a ping. No answer in 5 s
   * drops the link (the call's own timeout), which wakes the hub. Skipped
   * while the page is hidden; coming back checks at once.
   */
  private checkDirect(force = false) {
    if (typeof document !== 'undefined' && document.hidden) return;
    const now = Date.now();
    for (const env of this.quiet) {
      const peer = this.peers.get(env);
      if (!peer?.ready || peer.checking || (!force && now - (peer.heard ?? 0) < 10_000)) continue;
      peer.checking = true;
      this.call(env, 'ping', {}, 5000).catch(() => {}).finally(() => { peer.checking = false; });
    }
  }

  /**
   * One machine's usage. Slow the first time on a machine with a long history
   * - it is reading every transcript the CLIs ever wrote - and milliseconds
   * after that, because the daemon keeps a per-file index. The timeout is
   * generous for exactly that first call.
   */
  usage(env: string, opts: { prices?: UsagePrices; model?: string; since?: string; until?: string; by?: string[]; rebuild?: boolean } = {}) {
    // Days are cut at this device's midnight, not the machine's or UTC's.
    const tz = -new Date().getTimezoneOffset();
    return this.rpc<UsageReport>(env, 'usage.report', { ...opts, tz }, 120_000);
  }

  /** What one machine's agents did each day: tool calls, failed tools and the time to first words. */
  work(env: string, opts: { since?: string; until?: string }) {
    return this.rpc<WorkReport>(env, 'usage.work', { ...opts, tz: -new Date().getTimezoneOffset() }, 60_000);
  }

  /** Pull a machine to the newest helm. It restarts a few seconds after answering. */
  updateEnv(env: string) {
    return this.rpc<{ updated: boolean; reason?: string; restarting?: string[]; failed?: string[] }>(
      env, 'env.update', {}, 140_000);
  }

  /** What a project send would carry, before any grant is minted. */
  transferPreview(env: string, folder: string, includeEnv = false) {
    return this.rpc<TransferPreview>(env, 'transfer.preview', { folder, includeEnv }, 120_000);
  }

  sendPlan(env: string, path: string, targetMachineId?: string) {
    return this.rpc<SendPlan>(env, 'send.plan', { path, targetMachineId }, 120_000);
  }
  sendStart(env: string, params: { path: string; targetMachineId: string; destination?: string; includeEnv?: boolean }) {
    return this.rpc<{ job: SendJob }>(env, 'send.start', params, 30_000);
  }
  sendList(env: string, limit = 30) { return this.rpc<{ jobs: SendJob[] }>(env, 'send.list', { limit }); }
  sendStatus(env: string, jobId: string) { return this.rpc<{ job: SendJob }>(env, 'send.status', { jobId }); }
  sendCancel(env: string, jobId: string) { return this.rpc<{ job: SendJob }>(env, 'send.cancel', { jobId }); }
  sendRetry(env: string, jobId: string, choice: { overwrite?: boolean; newFolder?: boolean } = {}) { return this.rpc<{ job: SendJob }>(env, 'send.retry', { jobId, ...choice }); }

  /** Ask the target for the one-time invitation this send will be bound to. */
  transferInvite(env: string, sourceMachineId: string) {
    return this.rpc<{ grant: string; expiresAt: number }>(
      env, 'transfer.invite', { sourceMachineId }, 30_000);
  }

  /** Source-side send: snapshot, sign, seal to the grant key and deliver. */
  transferSend(env: string, params: {
    folder: string; targetMachineId: string; targetFolder?: string;
    includeEnv?: boolean; grant: string; allowSkipped?: boolean;
  }) {
    return this.rpc<TransferResult>(env, 'transfer.send', params, 300_000);
  }

  /** Static setup inspection on the machine holding the folder. Never runs it. */
  transferVerify(env: string, folder: string) {
    return this.rpc<TransferReadiness>(env, 'transfer.verify', { folder }, 60_000);
  }

  private deliveryKey() { return 'helm.pending-actions.' + this.token; }
  /** Records of messages that this device can no longer read, by storage key. */
  private damagedActions: string[] = [];
  /** How many unsent messages cannot be read. The owner looks once, then removes them. */
  damagedDeliveries() { this.savedActions(); return this.damagedActions.length; }
  removeDamagedDeliveries() { this.savedActions(); for (const key of this.damagedActions) keep.remove(key); }
  private savedActions(): any[] {
    const prefix = this.deliveryKey() + '.';
    const saved = [];
    this.damagedActions = [];
    for (const key of keep.keys(prefix)) {
      let action: any;
      try { action = JSON.parse(keep.get(key) || 'null'); } catch { action = null; }
      // One record that cannot be read must not stop the others, or every new send.
      if (!/^[a-f0-9]{32}$/.test(action?.actionId ?? '') || typeof action.env !== 'string'
        || !['session.deliver', 'session.answer-deliver', 'session.native-message-deliver'].includes(action.method) || typeof action.params?.id !== 'string'
        || (action.method === 'session.deliver' && typeof action.params.data !== 'string')
        || (action.legacyRetryId != null && !/^[a-f0-9]{32}$/.test(action.legacyRetryId))
        || (action.method === 'session.native-message-deliver' && (typeof action.params.agentId !== 'string'
          || typeof action.params.data !== 'string' || action.params.actionId !== action.actionId))
        || (action.params.attachments !== undefined && (!Array.isArray(action.params.attachments)
          || action.params.attachments.some((file: any) => typeof file?.filename !== 'string'
            || typeof file?.mime !== 'string' || typeof file?.data !== 'string')))) {
        this.damagedActions.push(key);
        continue;
      }
      saved.push(this.withFiles(action));
    }
    return saved;
  }
  /**
   * Files of unconfirmed sends, by action number. localStorage holds about
   * 5 MB for the whole app, so one PDF used to fill it and block the send.
   * The record there keeps only each file's name and size; the bytes wait
   * here, and in IndexedDB for a reload.
   */
  private sendFiles = new Map<string, any[]>();
  private withoutFiles(action: any) {
    const files: any[] = action.params.attachments ?? [];
    if (files.some(file => file.stored) || files.reduce((sum, file) => sum + file.data.length, 0) <= INLINE_FILES) return action;
    if (!this.sendFiles.has(action.actionId)) {
      this.sendFiles.set(action.actionId, files);
      // A failed write costs only the resend after a reload, which then says so.
      txnKept(store => store.put(files, FILES_KEY + action.actionId)).catch(() => {});
    }
    return { ...action, params: { ...action.params, attachments: files.map(({ data, ...file }) => ({ ...file, data: '', stored: data.length })) } };
  }
  private withFiles(action: any) {
    const files = action.params.attachments?.some((file: any) => file.stored) && this.sendFiles.get(action.actionId);
    return files ? { ...action, params: { ...action.params, attachments: files } } : action;
  }
  /** The complete request, with its files read back after a reload. */
  private async loadFiles(actionId: string, params: any) {
    if (!params.attachments?.some((file: any) => file.stored)) return params;
    const files = this.sendFiles.get(actionId)
      ?? await txn<any[] | undefined>('kv', 'readonly', store => store.get(FILES_KEY + actionId)).catch(() => undefined);
    if (!files) throw Object.assign(new Error('This device no longer has the attached file. Attach it again.'), { code: 'files_missing' });
    this.sendFiles.set(actionId, files);
    return { ...params, attachments: files };
  }
  pendingActions(): any[] {
    return this.savedActions().filter(action => action.method !== 'session.native-message-deliver' && !action.failure);
  }
  failedActions(): any[] {
    return this.savedActions().filter(action => action.method !== 'session.native-message-deliver' && action.failure);
  }
  dismissFailedAction(actionId: string) {
    const action = this.failedActions().find(item => item.actionId === actionId);
    if (action) this.saveAction(action, true);
  }
  private finishAction(action: any, result?: any) {
    // The helper's box still has the words: the receipt stays until they are gone.
    if (action.method === 'session.native-message-deliver') this.saveAction({ ...action, confirmed: true, result });
    else this.saveAction(action, true);
  }
  /** False when only this page has the failure. */
  private failAction(action: any, error: any): boolean {
    // Keep the complete message until the owner can read and dismiss its failure.
    return this.saveAction({ ...action, failure: { message: String(error.message ?? error), code: error.code,
      safeToRetry: error.safeToRetry, noWrite: error.noWrite === true } });
  }
  private saveAction(action: any, remove = false): boolean {
    // Separate records keep simultaneous tabs from replacing each other's work.
    const key = this.deliveryKey() + '.' + action.actionId;
    let saved: boolean;
    if (remove) {
      saved = keep.remove(key);
      if (action.params.attachments?.length) {
        this.sendFiles.delete(action.actionId);
        txn('kv', 'readwrite', store => store.delete(FILES_KEY + action.actionId)).catch(() => {});
      }
    } else saved = keep.set(key, JSON.stringify(this.withoutFiles(action)));
    this.emit(action.env, 'delivery', { id: action.params.id });
    return saved;
  }
  resumeActions(env: string, id: string, check = false) {
    return Promise.allSettled(this.pendingActions().filter(item => item.env === env && item.params.id === id)
      .map(item => this.deliverAction(item, undefined, check)));
  }
  /**
   * Try every unconfirmed send again, in every chat: after a reconnect, a
   * new route, or a check that ran out of time. Each keeps its number, so
   * the machine drops a repeat. A first message used to wait for the owner
   * to open its chat again (2026-11-18).
   */
  resumeAllActions(online?: (env: string) => boolean) {
    let actions: any[];
    try { actions = this.pendingActions(); } catch { return Promise.resolve([]); }
    return Promise.allSettled(actions.filter(item => !online || online(item.env)).map(item => this.deliverAction(item)));
  }
  /** Whether this device still holds a message or answer for the chat, unconfirmed or failed. */
  holdsDelivery(env: string, id: string) {
    const mine = (item: any) => item.env === env && item.params?.id === id;
    return this.pendingActions().some(mine) || this.failedActions().some(mine);
  }
  /** A missing record can still arrive. Send the saved request with its original number. */
  async retryFailedAction(actionId: string) {
    const action = this.failedActions().find(item => item.actionId === actionId);
    if (!action || action.method !== 'session.deliver') throw new Error('Helm cannot find this message.');
    if (!action.numbered && !action.delivery && !action.failure.noWrite
      && !['delivery_not_found', 'delivery_failed'].includes(action.failure.code)) {
      const { messageId: _old, ...params } = await this.loadFiles(actionId, action.params);
      const next = newMessageId();
      const fresh = { env: action.env, method: 'session.deliver', actionId: next,
        params: { ...params, messageId: next }, savedAt: Date.now() };
      this.saveAction(fresh);
      this.dismissFailedAction(actionId);
      return this.deliverAction(fresh);
    }
    const status = await this.checkInput(action.env, action.params.id, actionId);
    if (await this.legacyStartFailure(action.env, action.params.id, status)) return this.retryLegacyStart(action.env, action.params, actionId, status.attemptId);
    const retry = this.canRetryInput(status, actionId);
    const missing = status.state === 'missing' && (status.chatScoped === true || status.legacyDelivery) && action.failure.safeToRetry !== false
      && !['sent', 'uncertain', 'accepted', 'done'].includes(action.delivery?.state);
    if (!retry && !missing) throw new Error(this.retryInputProblem(status));
    const { failure: _failure, started: _started, delivery: _delivery, ...held } = action;
    const { retry: _oldRetry, retryFrom: _oldAttempt, ...original } = held.params;
    const next = { ...held, params: { ...original, ...(retry ? this.inputRetry(status) : {}) } };
    this.saveAction(next);
    return this.deliverAction(next);
  }

  async retryHistoryInput(env: string, params: any, messageId: string) {
    const status = await this.checkInput(env, params.id, messageId);
    if (await this.legacyStartFailure(env, params.id, status)) return this.retryLegacyStart(env, params, messageId, status.attemptId);
    if (this.canRetryInput(status, messageId)) return this.input(env, { ...params, ...this.inputRetry(status) }, 120_000, messageId);
    // Send again is an explicit new send in main. An older receiver can
    // return missing for a message sent from another device.
    const legacy = status.legacyDelivery || (!status.delivery && !status.result?.delivery && status.chatScoped !== true);
    if (legacy && ['done', 'missing'].includes(status.state)) return this.input(env, params);
    throw new Error(this.retryInputProblem(status));
  }
  async retryDraftInput(env: string, params: any, messageId: string) {
    if (this.failedActions().some(action => action.env === env && action.params.id === params.id && action.actionId === messageId)) {
      return this.retryFailedAction(messageId);
    }
    const status = await this.checkInput(env, params.id, messageId);
    if (await this.legacyStartFailure(env, params.id, status)) return this.retryLegacyStart(env, params, messageId, status.attemptId);
    if (this.canRetryInput(status, messageId)) return this.input(env, { ...params, ...this.inputRetry(status) }, 120_000, messageId);
    if (status.state === 'missing' && (status.chatScoped === true || status.legacyDelivery)) return this.input(env, params, 120_000, messageId);
    throw new Error(this.retryInputProblem(status));
  }
  private async checkInput(env: string, id: string, actionId: string) {
    const attemptId = this.savedInput(env, id, actionId)?.legacyRetryId ?? actionId;
    const status = await this.call<any>(env, 'session.action-status', { id, actionId: attemptId, kind: 'input', check: true });
    if (status.delivery?.messageId === attemptId) this.receiveDelivery(env, id, status.delivery);
    return { ...status, attemptId, delivery: this.draftDelivery(status.delivery, actionId, attemptId),
      ...(status.state === 'done' && isLegacyInputReceipt(status) ? { legacyDelivery: true } : {}) };
  }
  private savedInput(env: string, id: string, actionId: string) {
    return this.savedActions().find(action => action.method === 'session.deliver'
      && action.env === env && action.params.id === id && action.actionId === actionId);
  }
  private async legacyStartFailure(env: string, id: string, status: any) {
    if (status.state !== 'done' || status.delivery || status.result?.delivery || !status.error || status.error.noWrite !== undefined) return false;
    // Main's rewind guard runs before it can record a send. Its old receipt
    // has only this error and no turn number or proof about the write.
    const rewindRefusal = status.error.message === 'This conversation is being rewound.';
    const written = new Set<string>(), failed = new Set<string>();
    let before = 0;
    for (;;) {
      const page = await this.call<any>(env, 'session.events', { id, tail: 500, ...(before ? { before } : {}) });
      const { firstSeq, logFirst } = page;
      if (firstSeq === 0 && !page.events?.length) return rewindRefusal;
      if (!Number.isSafeInteger(firstSeq) || firstSeq < 1 || before && firstSeq >= before) return false;
      for (const event of (page.events ?? []).toReversed()) {
        // A page can repeat an older turn header without its intervening rows.
        if (event.seq < firstSeq || !event.turnId) continue;
        if (event.type === 'turn.start') {
          if (event.messageId === status.attemptId && event.turnId.startsWith('local-message-')) {
            return failed.has(event.turnId) && !written.has(event.turnId);
          }
          if (event.inputId && !event.tentative) written.add(event.inputId);
        }
        if (event.type === 'turn.receipt' || event.type === 'turn.accept' || event.type === 'turn.deliver' && !event.requeued) written.add(event.turnId);
        if (event.type === 'turn.done' && event.status === 'error' && !event.deliveryUncertain) failed.add(event.turnId);
      }
      if (firstSeq <= logFirst) return rewindRefusal;
      before = firstSeq;
    }
  }
  private async retryLegacyStart(env: string, params: any, actionId: string, failedAttempt: string) {
    // Main keeps failed receipts forever. Keep the draft number and use one
    // repeatable queue number for this retry, even in two tabs or on reload.
    const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`helm:retry-start:${failedAttempt}`)));
    const attemptId = Array.from(bytes.slice(0, 16), byte => byte.toString(16).padStart(2, '0')).join('');
    const held = this.savedInput(env, params.id, actionId);
    if (held?.legacyRetryId && held.legacyRetryId !== failedAttempt && !held.failure) return this.deliverAction(held);
    const action = { env, method: 'session.deliver', actionId, params: { ...params, messageId: actionId },
      legacyRetryId: attemptId, savedAt: Date.now() };
    this.saveAction(action);
    return this.deliverAction(action);
  }
  private draftDelivery(delivery: any, actionId: string, attemptId: string) {
    return delivery?.messageId === attemptId && attemptId !== actionId ? { ...delivery, messageId: actionId } : delivery;
  }
  private canRetryInput(status: any, actionId: string) {
    if (status.legacyDelivery && status.state === 'done' && status.error?.noWrite === true) return true;
    return status.delivery?.messageId === actionId && status.delivery.state === 'failed'
      && (status.delivery.safeToRetry === true || status.delivery.noWrite === true) && !status.delivery.accepted;
  }
  private inputRetry(status: any) {
    return { retry: true, retryFrom: status.delivery?.revision ?? status.attempt ?? 0 };
  }
  private retryInputProblem(status: any) {
    return status.delivery?.accepted ? 'The agent already read this message. Check its work before sending a new message.'
      : 'The agent may have received this message. Check its work before sending again.';
  }
  nativeMessageActions(env: string, id: string, agentId: string): any[] {
    const actions = new Map(this.savedActions().filter(item => item.method === 'session.native-message-deliver'
      && item.env === env && item.params.id === id && item.params.agentId === agentId && !item.failure)
      .map(item => [item.actionId, item]));
    return [...actions.values()];
  }
  ackNativeMessage(actionId: string) {
    const action = this.savedActions().find(item => item.actionId === actionId
      && item.method === 'session.native-message-deliver' && item.confirmed);
    if (!action?.confirmed) return;
    this.saveAction(action, true);
  }
  abandonNativeMessage(env: string, id: string, agentId: string, actionId: string) {
    const action = this.nativeMessageActions(env, id, agentId).find(item => item.actionId === actionId);
    if (!action || action.confirmed) throw new Error('Cannot clear this message. Check the helper again.');
    if (this.delivering.has(actionId)) throw new Error('Helm is still checking this message. Try again after it stops.');
    this.saveAction(action, true);
  }
  resumeNativeMessage(action: any, timeout = 70_000, check = false): Promise<any> {
    const done = action.confirmed ? Promise.resolve(action.result) : this.deliverAction(action, timeout, check);
    return done.then(result => ({ ...result, actionId: action.actionId }));
  }
  private delivering = new Map<string, Promise<any>>();
  private deliveryProof = new Map<string, (delivery?: any) => void>();
  private numberedDelivery = new Set<string>();

  confirmDelivered(env: string, id: string, actionId: string) {
    let action;
    try { action = this.savedInput(env, id, actionId); } catch { return; }
    if (!action || action.legacy || action.numbered || action.delivery || action.failure) return;
    this.deliveryProof.get(actionId)?.();
    this.finishAction(action);
  }
  private rememberNumberedDelivery(env: string, on: boolean) {
    if (on) this.numberedDelivery.add(env);
    else this.numberedDelivery.delete(env);
  }

  private receiveDelivery(env: string, id: string, delivery: any) {
    const actionId = delivery?.messageId;
    if (typeof actionId !== 'string' || !/^[a-f0-9]{32}$/.test(actionId)) return;
    let action: any;
    try {
      action = JSON.parse(keep.get(this.deliveryKey() + '.' + actionId) || 'null')
        ?? this.savedActions().find(item => item.legacyRetryId === actionId && item.env === env && item.params.id === id);
    } catch { return; }
    if (!action || action.env !== env || action.params?.id !== id || (action.legacyRetryId ?? action.actionId) !== actionId
      || action.method !== 'session.deliver' || action.legacy) return;
    this.storeDelivery(action, this.draftDelivery(delivery, action.actionId, actionId));
  }

  private storeDelivery(action: any, delivery: any) {
    if (delivery?.messageId !== action.actionId) return;
    let saved: any;
    try { saved = JSON.parse(keep.get(this.deliveryKey() + '.' + action.actionId) || 'null'); } catch { return; }
    if (!saved || (saved.delivery?.revision ?? 0) > (delivery.revision ?? 0)) return;
    if ((delivery.accepted === true && ['accepted', 'done', 'failed'].includes(delivery.state))
        || (delivery.handledLocally === true && delivery.state === 'done')) {
      this.deliveryProof.get(action.actionId)?.(delivery);
      this.finishAction(action, { ok: true, delivery });
    } else if (delivery.state === 'failed') {
      this.failAction(saved, { message: delivery.reason ?? 'The agent could not take this message.', code: 'delivery_failed',
        safeToRetry: delivery.safeToRetry, noWrite: delivery.noWrite });
    } else if (JSON.stringify(saved.delivery) !== JSON.stringify(delivery)) {
      this.saveAction({ ...saved, delivery });
    }
  }
  /**
   * Photos on their way to a chat before its message, by their bytes. The
   * owner writes for some seconds after a photo is added; on a weak link that
   * is most of the time the photo needs.
   */
  private early = new Map<string, { id: string; ref: Promise<string | null> }>();
  private earlyTurn: Promise<unknown> = Promise.resolve();
  private noEarly = new Set<string>();
  sendPhotoEarly(env: string, chat: string, file: { name: string; mime: string; data: string }) {
    const key = `${env}:${chat}:${file.data}`;
    if (file.data.length <= DC_CHUNK_AT || !file.mime.startsWith('image/') || this.early.has(key) || this.noEarly.has(env)
      || !this.ws || !this.joins.has(this.ws)) return;
    const id = newMessageId();
    // One at a time: two photos on one slow link both come late.
    const ref = this.earlyTurn.then(() => this.early.has(key)
      ? this.call<{ ref: string }>(env, 'session.photo-put', { id: chat, messageId: id, filename: file.name, mime: file.mime, data: file.data }, 30_000) : null)
      .then((r) => r?.ref ?? null, (error) => {
        if (/unknown method|not supported/i.test(error?.message ?? '')) this.noEarly.add(env);
        this.early.delete(key);
        return null; // The message brings the photo itself.
      }).finally(() => this.uploaded.delete(id));
    this.earlyTurn = ref;
    this.early.set(key, { id, ref });
    while (this.early.size > 12) this.early.delete(this.early.keys().next().value!);
  }
  /** The same message, with the number of each photo that is there already. Waits for one on its way. */
  private async namePhotos(env: string, request: any, messageId: string): Promise<any> {
    const attachments = [];
    for (const file of request.attachments ?? []) {
      const sent = file.data && this.early.get(`${env}:${request.id}:${file.data}`);
      if (sent) this.earlyFor.set(messageId, sent.id);
      const ref = sent ? await sent.ref : null;
      const { data: _data, ...name } = file;
      attachments.push(ref ? { ...name, ref } : file);
    }
    this.earlyFor.delete(messageId);
    return attachments.some((file) => file.ref) ? { ...request, attachments } : request;
  }
  /** message -> the early photo it waits for, for the percentage. */
  private earlyFor = new Map<string, string>();
  /** chat -> the photo on its way there. */
  private uploads = new Map<string, Promise<void>>();
  private deliverAction(action: any, timeout = 120_000, manualCheck = false): Promise<any> {
    const active = this.delivering.get(action.actionId);
    if (active) return active;
    // A resumed action is already saved. A full store must not block its receipt check.
    if (!action.started) this.saveAction(action);
    const stop = new AbortController();
    const proof = new Promise(resolve => this.deliveryProof.set(action.actionId, delivery => {
      stop.abort();
      resolve(delivery ? { ok: true, confirmed: delivery.handledLocally ? 'local' : 'receipt', delivery }
        : { ok: true, confirmed: 'log' });
    }));
    const running = Promise.race([proof, this.checkAction(action, timeout, stop.signal, manualCheck)]).finally(() => {
      this.delivering.delete(action.actionId);
      this.deliveryProof.delete(action.actionId);
    });
    this.delivering.set(action.actionId, running);
    return running;
  }
  private async checkAction(action: any, timeout: number, signal: AbortSignal, manualCheck: boolean): Promise<any> {
    const { env, method, params, actionId } = action;
    const attemptId = action.legacyRetryId ?? actionId;
    let request = action.legacyRetryId ? { ...params, messageId: attemptId } : params;
    if (action.failure) throw Object.assign(new Error(action.failure.message), { code: action.failure.code, deliveryRejected: true });
    if (action.legacy) throw Object.assign(new Error('Checking delivery. Check the terminal before sending again.'), { code: 'delivery_pending' });
    let firstAttempt = !manualCheck && !action.started;
    if (firstAttempt) { action.started = true; this.saveAction(action); }
    let deadline = Date.now() + timeout;
    let finalFailure = false;
    const native = method === 'session.native-message-deliver';
    const helperUncertain = () => Object.assign(new Error('The helper has not confirmed this message. Check again.'), {
      code: 'helper_delivery_uncertain',
    });
    while (!this.closed && !signal.aborted && Date.now() < deadline) {
      try {
        const wait = Math.max(1, Math.min(10_000, deadline - Date.now()));
        const status = firstAttempt ? { state: 'missing' } : await this.call<any>(env, 'session.action-status',
          { actionId: attemptId, kind: method === 'session.deliver' ? 'input' : method === 'session.native-message-deliver' ? 'native' : 'answer',
            ...(method === 'session.deliver' ? { id: params.id } : {}),
            ...(manualCheck && (method === 'session.deliver' || native) ? { check: true } : {}) }, wait);
        if (signal.aborted) return;
        firstAttempt = false;
        if (native && status.state === 'uncertain') throw helperUncertain();
        if (status.state === 'done') {
          if (status.error) {
            finalFailure = true;
            throw Object.assign(new Error(typeof status.error === 'string' ? status.error : status.error.message),
              { code: status.error.code ?? 'delivery_failed', safeToRetry: status.delivery?.safeToRetry ?? status.error.noWrite,
                noWrite: status.delivery?.noWrite ?? status.error.noWrite });
          }
          if (method === 'session.deliver') {
            if (isLegacyInputReceipt(status)) {
              const result = status.result ?? { ok: true };
              this.finishAction(action, result);
              return result;
            }
            const delivery = this.draftDelivery(status.delivery ?? status.result?.delivery, actionId, attemptId)
              ?? { messageId: actionId, state: 'sent', accepted: false };
            this.storeDelivery(action, delivery);
            return { ...status.result, ok: true, queued: !delivery.accepted && !delivery.handledLocally, delivery };
          }
          this.finishAction(action, status.result);
          return status.result;
        }
        if (method === 'session.deliver' && status.delivery?.messageId === attemptId) {
          const delivery = this.draftDelivery(status.delivery, actionId, attemptId);
          this.storeDelivery(action, delivery);
          return { ok: true, queued: !delivery.accepted && !delivery.handledLocally, delivery };
        }
        if (status.state === 'missing') {
          let delivered: any;
          if (manualCheck) {
            if (native) throw helperUncertain();
            finalFailure = true;
            throw Object.assign(new Error(method === 'session.deliver' ? 'Message not found on this machine.' : 'Answer not found on this machine.'),
              { code: 'delivery_not_found', safeToRetry: !action.delivery });
          }
          // An attempt without a receipt must keep its number.
          if (method === 'session.deliver' && ['sent', 'uncertain'].includes(action.delivery?.state)) {
            return { ok: true, queued: true, delivery: action.delivery };
          }
          try { request = await this.loadFiles(actionId, request); }
          catch (error) { finalFailure = true; throw Object.assign(error as Error, { safeToRetry: false, noWrite: true }); }
          // Messages of one chat arrive in the order they were sent. A short
          // one waits for the photo before it.
          const chat = `${env}:${params.id}`, large = (r: any) => (r.attachments ?? []).some((file: any) => (file.data?.length ?? 0) > DC_CHUNK_AT);
          for (let ahead; (ahead = this.uploads.get(chat));) {
            await ahead;
            if (signal.aborted) return;
            deadline = Math.max(deadline, Date.now() + 30_000);
          }
          const machine = method === 'session.deliver' ? knownHere() : null;
          if (machine) request = { ...request, machine };
          let wire = request;
          if (method === 'session.deliver' && large(request) && this.ws && this.joins.has(this.ws)) {
            // No backup copy beside it: two photos on one slow link both came too late.
            let done = () => {};
            this.uploads.set(chat, new Promise<void>((resolve) => { done = resolve; }));
            try {
              wire = await this.namePhotos(env, request, attemptId);
              if (signal.aborted) return;
              deadline = Math.max(deadline, Date.now() + 30_000);
              if (wire !== request) delivered = await this.call(env, method, wire, 30_000).catch((error) => {
                // The machine no longer has it: this message brings it.
                if (error?.code !== 'photo_missing') throw error;
                wire = request;
              });
              if (!delivered) delivered = await this.call(env, method, wire, 30_000);
            } finally { this.uploads.delete(chat); this.uploaded.delete(attemptId); done(); }
          }
          // Both routes use the receiver's saved action ID. Give the web
          // backup a head start after 1.5 s without expiring the live call.
          // A backup failure must not discard a slower successful live reply.
          const backup = new AbortController();
          let timer: ReturnType<typeof setTimeout> | undefined;
          let result: any;
          try {
            result = delivered ?? (method === 'session.native-message-deliver' ? await this.call(env, method, params, wait) : await Promise.any([
              this.call(env, method, wire, wait),
              new Promise((resolve, reject) => {
                const delay = Math.min(1500, wait / 2);
                timer = setTimeout(() => {
                  if (signal.aborted) { resolve({ ok: true }); return; }
                  this.readHttp(env, method, wire, wait - delay, backup.signal, '/api/action').then(resolve, reject);
                }, delay);
              }),
            ]));
          } catch (error: any) {
            throw error.errors?.find((item: any) => item.code) ?? error.errors?.[0] ?? error;
          } finally { clearTimeout(timer); backup.abort(); }
          if (method === 'session.deliver') {
            if (isLegacyInputReceipt(result)) {
              const receipt = result;
              this.finishAction(action, receipt);
              return receipt;
            }
            const delivery = result?.delivery?.messageId === attemptId ? this.draftDelivery(result.delivery, actionId, attemptId)
              : { messageId: actionId, state: 'sent', accepted: false };
            this.storeDelivery(action, delivery);
            return { ...result, ok: true, queued: !delivery.accepted && !delivery.handledLocally, delivery };
          }
          if (native && result.state === 'uncertain') throw helperUncertain();
          if (result.state === 'done') {
            if (result.error) {
              finalFailure = true;
              throw Object.assign(new Error(typeof result.error === 'string' ? result.error : result.error.message),
                { code: result.error.code ?? 'delivery_failed' });
            }
            this.finishAction(action, result.result);
            return result.result;
          }
        }
      } catch (error: any) {
        if (signal.aborted) return;
        if (native && !finalFailure && ['helper_delivery_uncertain', 'helper_delivery_unconfirmed'].includes(error?.code)) throw error;
        if (method === 'session.deliver' && error?.code === 'delivery_unsupported') {
          const { messageId: _messageId, retry: _retry, retryFrom: _retryFrom, ...input } = request;
          this.saveAction({ ...action, legacy: true });
          const result = await this.call(env, 'session.input', input, Math.max(1, deadline - Date.now()));
          this.finishAction(action, result);
          return result;
        }
        if (method === 'session.native-message-deliver' && error?.code === 'unknown_method') {
          this.saveAction(action, true);
          throw Object.assign(new Error('Update this machine before sending to its helper.'), { code: 'unknown_method' });
        }
        if (method === 'session.native-message-deliver'
          && (finalFailure || ['invalid_argument', 'delivery_conflict'].includes(error?.code))) {
          this.saveAction(action, true);
          error.deliveryRejected = true;
          throw error;
        }
        // The machine refused before it saved anything: the chat is gone.
        // Retrying would ask forever for a chat nobody can open.
        if (method === 'session.deliver' && /^unknown session: /.test(String(error?.message ?? ''))) finalFailure = true;
        // Other coded failures can follow acceptance, such as a full receiver disk.
        // Read the receipt before treating those failures as final.
        if (finalFailure || ['invalid_argument', 'delivery_conflict', 'unknown_method'].includes(error?.code)) {
          error.deliveryRejected = true;
          error.deliveryPersisted = this.failAction(action, error);
          error.deliveryRetained = true;
          throw error;
        }
      }
      if (signal.aborted) return;
      this.emit(env, 'delivery', { id: params.id });
      await new Promise(resolve => setTimeout(resolve, 500));
    }
    throw Object.assign(new Error('Checking delivery. Open this chat to check again.'), { code: 'delivery_pending' });
  }
  input(env: string, params: any, timeout = 120_000, messageId?: string, checkSaved = false): Promise<any> {
    if (checkSaved && messageId) return this.retryDraftInput(env, params, messageId);
    if (params.raw) return this.call(env, 'session.input', params, timeout);
    const actionId = messageId ?? newMessageId();
    void keepSent(params.attachments);
    const frozen = JSON.parse(JSON.stringify({ ...params, messageId: actionId }));
    const held = this.pendingActions().find(item => item.env === env && item.actionId === actionId);
    // After a reload the held record has only the names and sizes of its files.
    const same = held?.params.attachments?.some((file: any) => file.stored)
      ? { ...frozen, attachments: frozen.attachments?.map(({ data, ...file }: any) => ({ ...file, data: '', stored: data.length })) } : frozen;
    if (held && JSON.stringify(held.params) !== JSON.stringify(same)) {
      return Promise.reject(new Error('This message number belongs to another message.'));
    }
    if (held && same !== frozen) this.sendFiles.set(actionId, frozen.attachments);
    return this.deliverAction(held ?? { env, method: 'session.deliver', actionId, params: frozen, savedAt: Date.now(), numbered: this.numberedDelivery.has(env) }, timeout);
  }

  async sendNativeMessage(env: string, params: { id: string; agentId: string; data: string; actionId?: string },
    timeout: number, prepare?: (actionId: string) => void) {
    const held = this.nativeMessageActions(env, params.id, params.agentId)[0];
    if (held && (held.actionId === params.actionId || (!params.actionId && !held.numbered && !this.numberedDelivery.has(env) && held.params.data === params.data))) {
      prepare?.(held.actionId);
      return this.resumeNativeMessage(held, timeout);
    }
    if (held) throw new Error('Checking the previous message. Check this helper before sending again.');
    const actionId = params.actionId ?? newMessageId();
    prepare?.(actionId);
    return this.resumeNativeMessage({ env, method: 'session.native-message-deliver', actionId,
      params: JSON.parse(JSON.stringify({ ...params, actionId })), numbered: this.numberedDelivery.has(env) }, timeout);
  }

  rpc<T = any>(env: string, method: string, params: any = {}, timeout = 30_000, prepareNativeMessage?: (actionId: string) => void): Promise<T> {
    if (method === 'session.delivery-setting') {
      return this.read<T>(env, method, params, timeout).then(result => {
        this.rememberNumberedDelivery(env, (result as { on?: boolean })?.on === true);
        return result;
      }, error => { this.numberedDelivery.delete(env); throw error; });
    }
    if (method === 'session.native-message') {
      return this.sendNativeMessage(env, params, timeout, prepareNativeMessage) as Promise<T>;
    }
    if (method === 'session.answer') {
      const held = this.pendingActions().find(item => item.env === env && item.method === 'session.answer-deliver'
        && item.params.id === params.id && item.params.requestId === params.requestId);
      if (held && JSON.stringify(held.params.decision) !== JSON.stringify(params.decision)) {
        return Promise.reject(new Error('Checking delivery of the previous answer. Wait before choosing another answer.'));
      }
      const actionId = held?.actionId ?? newMessageId();
      return this.deliverAction(held ?? { env, method: 'session.answer-deliver', actionId,
        params: JSON.parse(JSON.stringify({ ...params, actionId })) }, timeout);
    }
    // A chat's first page goes alone; the reads beside it follow (see firstPages).
    if (method === 'session.events' && params?.tail) return this.firstPage<T>(env, this.call<T>(env, method, params, timeout));
    const page = AFTER_FIRST_PAGE.has(method) ? this.firstPages.get(env) : undefined;
    if (page) return page.then(() => this.read<T>(env, method, params, timeout));
    return this.read<T>(env, method, params, timeout);
  }

  /** When each request that a person may wait for went out, by request. */
  private asked = new Map<object, number>();
  private lastAsked = 0;

  /** The owner's own requests are on their way, or went out a moment ago. */
  waiting(): boolean {
    const now = Date.now();
    // A request may wait on the machine for minutes. Only its start counts.
    for (const at of this.asked.values()) if (now - at < 8000) return true;
    return now - this.lastAsked < 400;
  }

  /**
   * Read the end of a chat that nobody has opened yet. It takes one route
   * only, holds no other read back, and tells the machine that no person
   * opened the chat, so the machine imports nothing for it.
   */
  readAhead<T>(env: string, params: any, timeout = 30_000): Promise<T> {
    const direct = this.peers.get(env)?.channel.readyState === 'open';
    if (!direct && !this.connected) return Promise.reject(new Error('not connected'));
    return this.call<T>(env, 'session.events', { ...params, ahead: true }, timeout);
  }

  /** machine -> when it last went offline. */
  private away = new Map<string, number>();
  /** Wait for a machine that was here a moment ago. False when it is really away. */
  private linkBack(env: string): Promise<boolean> {
    const here = () => (this.connected || this.peers.get(env)?.channel.readyState === 'open') && !this.away.has(env);
    const left = this.away.get(env);
    if (this.closed || (left !== undefined && Date.now() - left > LINK_BACK_MS)) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (back: boolean) => { clearTimeout(timer); clearTimeout(soon); off(); resolve(back && !this.closed); };
      const timer = setTimeout(() => done(false), LINK_BACK_MS);
      // The machine can drop off a moment after the request did.
      let soon = setTimeout(() => { if (here()) done(true); }, 700);
      const off = this.on((machine, kind, payload) => {
        if ((kind === 'connection' || (kind === 'presence' && machine === env)) && payload?.online) {
          clearTimeout(soon); soon = setTimeout(() => { if (here()) done(true); }, 50);
        }
      });
    });
  }

  private async read<T>(env: string, method: string, params: any, timeout: number): Promise<T> {
    try { return await this.readOnce<T>(env, method, params, timeout); }
    catch (error) {
      if (!SAFE_READS.has(method) || !lostLink(error) || !(await this.linkBack(env))) throw error;
      return this.readOnce<T>(env, method, params, timeout);
    }
  }

  private readOnce<T>(env: string, method: string, params: any, timeout: number): Promise<T> {
    if (method === 'session.list' && params?.projects !== true) return this.listSessions(env, params, timeout) as Promise<T>;
    return this.call<T>(env, method, params, timeout);
  }

  /**
   * machine -> the first page of a chat on its way from there.
   *
   * Opening a chat asks for its messages and, in the same instant, for its
   * helpers, models, commands, limits and changed files. They share one
   * link, and the machine answers in the order it finishes: a 200 KB helper
   * list ahead of the messages held them back four seconds on the owner's
   * 50 KB/s link to the VM (2026-11-09). T3 Code opens a chat with its
   * detail read alone; here the other reads wait for the page, or for
   * FIRST_PAGE_WAIT_MS on a link too slow to wait longer. Writes never wait.
   */
  private firstPages = new Map<string, Promise<void>>();

  private firstPage<T>(env: string, page: Promise<T>): Promise<T> {
    let release = () => {};
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const timer = setTimeout(release, FIRST_PAGE_WAIT_MS);
    this.firstPages.set(env, gate);
    const done = () => {
      clearTimeout(timer); release();
      if (this.firstPages.get(env) === gate) this.firstPages.delete(env);
    };
    page.then(done, done);
    void gate.then(() => { if (this.firstPages.get(env) === gate) this.firstPages.delete(env); });
    return page;
  }

  /**
   * The chat list this device holds for a machine: the one the sidebar
   * keeps fresh. The `@` picker asked the machine for it on every chat
   * open, and building it there holds every other answer for 0.1 to 0.5 s.
   * Asks only when the device holds none yet.
   */
  sessionsHeld(env: string): Promise<{ sessions: Session[] }> {
    const params = { includeDetected: true };
    const held = this.lists.get(`${env}|${JSON.stringify(params)}`);
    return held && !held.more ? Promise.resolve({ sessions: [...held.sessions] }) : this.rpc(env, 'session.list', params);
  }

  /** The last chat list each screen's filter got, by machine. */
  private lists = new Map<string, HeldList>();

  /**
   * A chat list, sent as only its changes when this device holds an earlier
   * one (agent.js #listReply). A machine too old to know `have`, or one that
   * no longer has that list, answers in full as before.
   */
  private async listSessions(env: string, { part, ...params }: any = {}, timeout: number): Promise<any> {
    const key = `${env}|${JSON.stringify(params ?? {})}`;
    const saved = params?.includeDetected === true && Object.keys(params).length === 1 ? `${workspaceScope(this.token)}:${key}` : '';
    // The first list after a start continues the one this device saved.
    const held = this.lists.get(key) ?? (saved ? await loadList(saved) : undefined);
    const keep = (list: HeldList) => {
      const same = this.lists.get(key)?.digest === list.digest;
      this.lists.set(key, list);
      if (saved && !same && !this.closed) saveList(saved, list);
    };
    // A screen that can show a part gets the newest chats first. On a slow
    // link the rest follows in a few parts, so an opened chat passes between.
    const first = !part || held && !held.more ? 0 : !held ? FIRST_ROWS : this.slowLink(env) ? held.sessions.length * 3 : 0;
    const ask = { ...params, ...(first ? { first } : {}) };
    let r = await this.call<any>(env, 'session.list', held ? { ...ask, have: held.digest, moves: true } : ask, timeout);
    if (r && typeof r === 'object' && 'base' in r) {
      const rebuilt = held && r.base === held.digest ? applyListChanges(held.sessions, r) : null;
      if (rebuilt) {
        const more = r.more ? { more: true } : {};
        keep({ digest: r.digest, sessions: rebuilt, ...more });
        return { sessions: [...rebuilt], ...more };
      }
      r = await this.call<any>(env, 'session.list', ask, timeout);
    }
    if (typeof r?.digest === 'string' && Array.isArray(r.sessions)) keep({ digest: r.digest, sessions: r.sessions, ...(r.more ? { more: true } : {}) });
    else this.lists.delete(key);
    return r;
  }

  private readKey(env: string, method: string, params: any = {}) {
    const shape = method === 'session.events'
      ? `:${params.before !== undefined ? 'before' : params.since !== undefined ? 'since' : 'tail'}:${params.pageBytes ?? 'default'}` : '';
    return `${env}:${method}${shape}`;
  }

  private readGrace(env: string, method: string, timeout: number, params: any = {}) {
    const samples = this.rttSamples?.get(env);
    const rtt = samples?.length ? Math.min(...samples) : 0;
    const previous = this.readDurations?.get(this.readKey(env, method, params)) || 0;
    const justWoke = this.wokeAt > 0 && Date.now() - this.wokeAt < 5000;
    return justWoke ? 500 : Math.min(8000, Math.max(1500, rtt * 2 + 250, previous * 1.5 + 250), timeout / 2);
  }

  private call<T = any>(env: string, method: string, params: any = {}, timeout = 30_000): Promise<T> {
    // Watching an open chat includes restored tabs and deep links, which
    // never visit the machine screen that originally started direct links.
    // A try that failed waits its turn: each watch would skip that wait.
    if (method === 'session.watch' && !this.directRetry?.has(env)) void this.openDirect(env).catch(() => {});
    if (this.closed) return Promise.reject(new Error('client closed'));
    const peer = this.peers.get(env);
    // Use a recently proven direct link for settings and starts too. An open channel
    // alone is insufficient after a network change. Never replay a write.
    const directAnswered = peer?.answeredAt !== undefined && Date.now() - peer.answeredAt < 60_000
      && peer.heard !== undefined && Date.now() - peer.heard < 10_000;
    const settingsWrite = ['session.start', 'profile.defaults', 'model.prefs', 'picker.prefs',
      'session.model', 'session.effort', 'session.mode', 'session.speed'].includes(method);
    // Image uploads can fill the data channel's send buffer while its
    // synchronous chunk loop is still running. Use the hub for these writes
    // when connected, choosing the route before sending any prompt bytes.
    // A recording is the same shape of write: one large frame.
    const imageUpload = (['session.input', 'session.deliver', 'session.queue-edit'].includes(method)
      && params.attachments?.some((image: { data?: string }) => (image.data?.length ?? 0) > DC_CHUNK_AT))
      || (method === 'session.photo-put' && (params.data?.length ?? 0) > DC_CHUNK_AT)
      || (method === 'voice.transcribe' && (params.audio?.length ?? 0) > DC_CHUNK_AT)
      || (method === 'phone.photo' && (params.data?.length ?? 0) > DC_CHUNK_AT);
    const direct = peer?.ready && peer.channel.readyState === 'open'
      && !(((settingsWrite && !directAnswered) || imageUpload) && this.connected);
    if (!direct && !this.connected) {
      return HTTP_READ_METHODS.has(method)
        ? this.readHttp<T>(env, method, params, timeout)
        : Promise.reject(new Error('not connected'));
    }

    const id = `w${++this.seq}`;
    // A model list asked with `settled` waits on the machine for its refresh
    // to end. That wait is not a stalled route, so it is never raced.
    const background = method === 'session.events' && params.ahead === true;
    const hedge = HTTP_READ_METHODS.has(method) && !background && !(method === 'model.list' && params?.settled === true);
    const hedgeAfter = this.readGrace(env, method, timeout, params);
    return new Promise<T>((resolve, reject) => {
      const started = Date.now();
      const expires = () => {
        const waiting = this.pending.get(id), progress = waiting?.payloadAt;
        // A photo takes as long as it takes, while the hub gets its pieces.
        if (waiting?.uploading) return progress! + timeout;
        return HTTP_READ_METHODS.has(method) && progress !== undefined
          ? Math.min(started + Math.max(timeout, 120_000), progress + timeout) : started + timeout;
      };
      let deadline: ReturnType<typeof setTimeout> | undefined;
      let fallback: ReturnType<typeof setTimeout> | undefined;
      const http = HTTP_READ_METHODS.has(method) ? new AbortController() : undefined;
      const asked = {};
      if (!background) (this.asked ||= new Map()).set(asked, this.lastAsked = started);
      const clear = () => { clearTimeout(deadline); clearTimeout(fallback); http?.abort(); this.asked?.delete(asked); };
      this.pending.set(id, {
        resolve: (value) => { clear(); if (!imageUpload) this.noteTrip(env, Date.now() - started); resolve(value as T); },
        reject: (error) => { clear(); reject(error); },
        machine: env,
        ...(direct ? { direct: peer, env } : { relay: this.ws! }),
        routes: new Set([direct ? 'direct' : 'relay']),
        ...(hedge ? { readKey: this.readKey(env, method, params), quietAfter: hedgeAfter, sentAt: { [direct ? 'direct' : 'relay']: started } } : {}),
      });
      const frame = JSON.stringify({ t: 'rpc', id, env, method, params });
      // Prefer the direct channel: relaying costs two internet round trips
      // per call, which is what makes a remote session feel dead. A large
      // frame (image attachments, old-chat history) is fragmented; if the
      // direct send fails outright, fall back to the relay in the same call.
      let sent = false;
      if (direct) sent = sendDirect(peer!.channel, frame);
      if (!sent) {
        const pending = this.pending.get(id);
        if (pending) { pending.direct = undefined; pending.relay = this.ws!; pending.routes = new Set(['relay']); if (pending.sentAt) pending.sentAt = { relay: started }; }
        if (!this.connected) {
          this.pending.delete(id); clear();
          reject(new Error('not connected'));
          return;
        }
        try {
          if (imageUpload && this.joins.has(this.ws!)) {
            Object.assign(this.pending.get(id)!, { uploading: true, payloadAt: started });
            void this.upload(this.ws!, frame, id, env, params);
          } else this.ws!.send(frame);
        } catch (e: any) {
          this.pending.delete(id); clear();
          reject(e);
          return;
        }
      }
      if (!this.pending.has(id)) return;
      // A suspended laptop can leave a data channel looking open but silent.
      // These reads (and the idempotent view lease) are safe to race over the
      // hub too; never replay prompts, approvals, or other writes this way.
      if (hedge) {
        const httpFallback = () => {
          const pending = this.pending.get(id);
          if (!pending || pending.routes?.has('http')) return;
          clearTimeout(fallback);
          pending.recover = undefined;
          pending.hedged = true;
          pending.routes?.add('http');
          if (pending.sentAt) pending.sentAt.http = Date.now();
          this.readHttp<T>(env, method, params, Math.max(1, expires() - Date.now()), http?.signal).then(
            result => this.receiveRpc({ id, ok: true, result }, 'http'),
            error => this.receiveRpc({ id, ok: false, error }, 'http'),
          );
        };
        this.pending.get(id)!.recover = () => httpFallback();
        const recover = () => {
          if (!this.pending.has(id)) return;
          // Fragments and compressed data prove that the direct path still
          // works. Duplicating a slow reply would consume the same upload.
          const payloadAt = this.pending.get(id)?.payloadAt;
          if (payloadAt !== undefined && Date.now() - payloadAt < hedgeAfter) {
            fallback = setTimeout(recover, hedgeAfter);
            return;
          }
          // The hub's socket works, so this reply is only slow: other replies
          // share the link. The web route goes to the same hub over the same
          // link, and a second copy of a chat list made both twice as late.
          const relay = this.pending.get(id)?.relay;
          if (relay && relay === this.ws && this.heardAt > started && Date.now() - started < BUSY_LINK_MS) {
            fallback = setTimeout(recover, hedgeAfter);
            return;
          }
          // Use one backup path. Sending over the hub socket and HTTP at
          // once makes the remote machine upload the same reply twice.
          httpFallback();
        };
        // Older pages are background work. A lost route can still recover,
        // but a slow page must not compete with its own duplicate upload.
        if (!(method === 'session.events' && params.before !== undefined && params.pageBytes)) {
          fallback = setTimeout(recover, hedgeAfter);
        }
      }
      const expire = () => {
        if (!this.pending.has(id)) return;
        const remaining = expires() - Date.now();
        if (remaining > 0) { deadline = setTimeout(expire, remaining); return; }
        clear();
        if (this.pending.delete(id)) reject(new Error(`${method} timed out`));
        // Durable delivery can finish on its other route. Its short attempt
        // budget is not evidence that the channel itself has stopped.
        if (sent && peer && !['session.deliver', 'session.answer'].includes(method)
          && (peer.heard === undefined || Date.now() - peer.heard >= hedgeAfter)) this.dropDirect(env, peer);
      };
      deadline = setTimeout(expire, timeout);
    });
  }

  private async readHttp<T>(env: string, method: string, params: any, timeout: number, signal?: AbortSignal, path = '/api/read'): Promise<T> {
    if (method === 'session.action-status') path = '/api/action';
    if (this.closed) throw new Error('client closed');
    if (signal?.aborted) throw new Error('read cancelled');
    const bases = [...new Set([this.relay, ...this.endpoints])].filter(Boolean).filter(reachableFromHere);
    if (!bases.length) throw new Error('not connected');
    const started = Date.now();
    const staggerAfter = path === '/api/read'
      ? Math.max(3000, this.readGrace(env, method, timeout, params)) : 400;
    // A reconnect may find another hub while this read is already waiting on
    // an obsolete relay. Race known, eligible endpoints with a short head
    // start for the current one; authentication and the body stay
    // identical. Action writes also use this route, with receiver-backed IDs.
    // Errors from one hub cannot defeat another hub's success.
    return new Promise<T>((resolve, reject) => {
      let settled = false, next = 0, active = 0;
      let lastError: Error = new Error('not connected');
      let stagger: ReturnType<typeof setTimeout> | undefined;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const controllers = new Set<AbortController>();
      const done = (error?: Error, result?: T) => {
        if (settled) return;
        settled = true;
        clearTimeout(stagger); clearTimeout(deadline);
        this.httpReads.delete(cancel);
        signal?.removeEventListener('abort', cancel);
        for (const controller of controllers) controller.abort();
        error ? reject(error) : resolve(result as T);
      };
      const cancel = () => done(new Error(this.closed ? 'client closed' : 'read cancelled'));
      this.httpReads.add(cancel);
      signal?.addEventListener('abort', cancel, { once: true });
      const launch = () => {
        clearTimeout(stagger); stagger = undefined;
        if (settled) return;
        if (this.closed) { cancel(); return; }
        if (next >= bases.length) { if (!active) done(lastError); return; }
        const base = bases[next++], controller = new AbortController();
        controllers.add(controller); active++;
        this.httpAt<{ result: T }>(base, path, {
          method: 'POST', body: JSON.stringify({ env, method, params,
            ...(path === '/api/read' ? { timeoutMs: Math.max(1, timeout - (Date.now() - started)) } : {}) }),
          signal: controller.signal,
        }).then(reply => done(undefined, reply.result)).catch(error => {
          if (settled) return;
          lastError = error; active--;
          controllers.delete(controller);
          if (next < bases.length) launch();
          else if (!active) done(lastError);
        });
        // This machine's own Helm is never an old route, and the other hubs
        // reach the same machine over the same slow link: racing them sent
        // a big reply twice. Move on from it only when it fails.
        if (next < bases.length && !onLoopback(base)) stagger = setTimeout(launch, Math.min(staggerAfter, Math.max(1, timeout / 2)));
      };
      deadline = setTimeout(() => done(new Error(`${method} timed out`)), timeout);
      launch();
    });
  }

  private receiveRpc(msg: any, route: RpcRoute) {
    const pending = this.pending.get(msg.id);
    if (!pending) return;
    pending.routes?.delete(route);
    if (msg.ok && route === 'direct' && pending.direct) pending.direct.answeredAt = Date.now();
    if (!msg.ok && route === 'relay' && msg.error?.code === 'offline' && pending.recover) {
      pending.recover();
      this.refreshReachability();
      return;
    }
    // The relay may not see a machine that the direct route can reach. An
    // early hedge error must not beat the other route's successful answer.
    if (!msg.ok && pending.routes?.size) return;
    if (msg.ok && pending.readKey && pending.sentAt?.[route] !== undefined) {
      // Winning-route delivery includes payload transfer time, so a low-RTT
      // connection with poor bandwidth also learns a suitable read grace.
      (this.readDurations ||= new Map()).set(pending.readKey, Date.now() - pending.sentAt[route]!);
      if (this.readDurations.size > 128) this.readDurations.delete(this.readDurations.keys().next().value!);
    }
    this.pending.delete(msg.id);
    if (msg.ok && route !== 'http') this.notePace(pending);
    msg.ok ? pending.resolve(msg.result) : pending.reject(Object.assign(new Error(msg.error?.message ?? 'failed'), { code: msg.error?.code }));
    // Retire the unresponsive peer after its fallback succeeds, so the next
    // chat does not pay the same hedge delay again.
    if (msg.ok && route !== 'direct' && pending.hedged && pending.env && pending.direct
      && (pending.direct.heard === undefined || Date.now() - pending.direct.heard >= (pending.quietAfter ?? 1500))) {
      this.dropDirect(pending.env, pending.direct);
    }
  }

  // ------------------------------------------------------------ direct path

  /**
   * Try to reach an environment directly. Safe to call repeatedly; if it
   * fails or never completes, everything keeps working over the relay.
   */
  /**
   * Machines we would like a direct connection to, and how long to wait
   * before the next attempt.
   *
   * A direct connection is attempted once when you open a machine, and if it
   * fails everything keeps working over the relay - which is correct, and was
   * also the end of it. Nothing ever tried again. So a phone that failed to
   * pair once stayed relayed for the life of the page: walk in the door,
   * swap from cellular to the same wifi as the laptop, and helm would still
   * be going through a hub on another continent. The owner's phone did
   * exactly this for a day.
   *
   * Now it keeps trying, backing off to every half minute, and starts over
   * immediately when the browser says the network changed - which is the
   * moment the answer is most likely to have changed too.
   */
  private wantDirect = new Set<string>();
  private directRetry = new Map<string, ReturnType<typeof setTimeout>>();
  private directWait = new Map<string, number>();
  private directErrors = new Map<string, string>();
  private static DIRECT_FIRST_MS = 4_000;
  private static DIRECT_MAX_MS = 30_000;

  directStatus(env: string) {
    const peer = this.peers.get(env);
    return { state: peer?.ready ? 'connected' : peer ? 'connecting' : this.wantDirect.has(env) ? 'trying again' : 'not requested',
      reason: this.directErrors.get(env) };
  }

  private retryDirect(env: string) {
    if (!this.wantDirect.has(env) || this.closed) return;
    if (this.directRetry.has(env) || this.peers.has(env)) return;
    const wait = this.directWait.get(env) ?? Client.DIRECT_FIRST_MS;
    this.directWait.set(env, Math.min(wait * 2, Client.DIRECT_MAX_MS));
    const timer = setTimeout(() => {
      this.directRetry.delete(env);
      this.openDirect(env).catch(() => {});
    }, wait);
    this.directRetry.set(env, timer);
  }

  /** The network moved under us: everything we know about routes is stale. */
  private retryDirectNow() {
    for (const peer of this.peers.values()) peer.answeredAt = undefined;
    for (const env of this.wantDirect) {
      const timer = this.directRetry.get(env);
      if (timer) clearTimeout(timer);
      this.directRetry.delete(env);
      this.directWait.delete(env);
      this.openDirect(env).catch(() => {});
    }
  }

  async openDirect(env: string) {
    this.wantDirect.add(env);
    if (this.peers.has(env) || !this.connected) { this.retryDirect(env); return; }

    let pc: RTCPeerConnection;
    let channel: RTCDataChannel;
    try {
      pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
      try { channel = pc.createDataChannel('helm', { ordered: true }); }
      catch (error) { pc.close(); throw error; }
      channel.binaryType = 'arraybuffer';
    } catch {
      this.directErrors.set(env, 'This browser could not start the direct link.');
      this.retryDirect(env);
      return;
    }
    const negotiation = `${Date.now().toString(36)}-${++this.seq}`;
    const peer: Peer = { pc, channel, ready: false, fragments: new Map(), negotiation, remoteReady: false, candidates: [] };
    let offerSent = false;
    const localCandidates: RTCIceCandidateInit[] = [];
    this.peers.set(env, peer);
    // Failed signalling can leave the browser's peer in "new" forever,
    // which otherwise blocks every retry because peers.has(env) stays true.
    peer.deadline = setTimeout(() => this.dropDirect(env, peer, peer.remoteReady
      ? 'The machines exchanged addresses, but the direct link did not open.'
      : 'The machine did not answer the direct connection request.'), 15_000);

    pc.onicecandidate = ({ candidate }) => {
      if (!candidate || this.peers.get(env) !== peer) return;
      if (offerSent) this.signal(env, { type: 'candidate', candidate: candidate.toJSON(), negotiation });
      else localCandidates.push(candidate.toJSON());
    };
    pc.onconnectionstatechange = () => {
      clearTimeout(peer.disconnectedTimer);
      if (['failed', 'closed'].includes(pc.connectionState)) {
        this.dropDirect(env, peer, 'The direct link closed. Helm is using the backup connection.');
      } else if (pc.connectionState === 'disconnected') {
        const check = () => {
          if (this.peers.get(env) !== peer || pc.connectionState !== 'disconnected') return;
          if (peer.heard !== undefined && Date.now() - peer.heard < 5000) {
            peer.disconnectedTimer = setTimeout(check, 5000);
          } else this.dropDirect(env, peer, 'The direct link stopped answering. Helm is using the backup connection.');
        };
        peer.disconnectedTimer = setTimeout(check, 5000);
      }
    };

    channel.onopen = () => {
      if (this.peers.get(env) !== peer || this.closed) return;
      clearTimeout(peer.deadline);
      peer.ready = true;
      this.directErrors.delete(env);
      // It worked, so the next failure starts its backoff from scratch.
      this.directWait.delete(env);
      peer.heard = Date.now();
      // Ask for compressed frames where this browser can read them. An older
      // machine ignores the hello and keeps sending text.
      if (typeof DecompressionStream === 'function' && typeof TextDecoderStream === 'function') {
        try {
          peer.inflate = inflater(handle, () => this.dropDirect(env, peer, 'The direct link sent data Helm could not read.'));
          channel.send(JSON.stringify({ t: 'hello', zip: 'deflate-raw' }));
        } catch { peer.inflate = undefined; }
      }
      this.quietHub(env);
      this.emit(env, 'transport', { direct: true });
    };
    channel.onclose = () => this.dropDirect(env, peer);
    const handle = (msg: Record<string, any>) => {
      if (msg.t === 'dc-progress') { this.notePayload(peer, msg.rid); return; }
      if (msg.t === 'rpcResult') {
        this.receiveRpc(msg, 'direct');
        return;
      }
      if (msg.t === 'event') this.deliver(env, msg.kind, msg.payload, msg.eid);
    };
    channel.onmessage = (ev) => {
      peer.heard = Date.now();
      if (typeof ev.data !== 'string') { peer.inflate?.write(ev.data); return; }
      const msg = this.accumulate(peer, ev.data, rid => this.notePayload(peer, rid));
      if (msg != null) handle(msg);
    };

    try {
      const offer = await pc.createOffer();
      await pc.setLocalDescription(offer);
      if (this.peers.get(env) === peer) {
        this.signal(env, { type: 'offer', ...await this.auth.offer(env, { sdp: pc.localDescription!.sdp, negotiation }) });
        offerSent = true;
        for (const candidate of localCandidates) this.signal(env, { type: 'candidate', candidate, negotiation });
        localCandidates.length = 0;
      }
    } catch { this.dropDirect(env, peer, 'This browser could not start the direct link.'); }
  }

  /** Ids of events already handed on, so the second copy is ignored. */
  private seenEvents = new Set<string>();
  private seenOrder: string[] = [];

  /**
   * Deliver an event once.
   *
   * The same push arrives over the hub and over the direct peer channel,
   * because a direct connection is preferred for sending but does not
   * replace the hub subscription. Without this, a terminal wrote every
   * keystroke's echo twice. Events from a daemon too old to stamp an id are
   * passed through rather than dropped.
   */
  private deliver(env: string, kind: string, payload: any, eid?: string) {
    if (eid) {
      if (this.seenEvents.has(eid)) return;
      this.seenEvents.add(eid);
      this.seenOrder.push(eid);
      // Only the recent past can duplicate; the rest is not worth remembering.
      if (this.seenOrder.length > 500) {
        this.seenEvents.delete(this.seenOrder.shift()!);
      }
    }
    if (kind === 'session.delivery') this.receiveDelivery(env, payload?.id, payload?.delivery);
    if (kind === 'session.delivery-setting' && typeof payload?.on === 'boolean') this.rememberNumberedDelivery(env, payload.on);
    if (kind === 'session.event') {
      for (const event of payload?.events ?? []) {
        if (event.type === 'turn.start' && event.messageId && !event.numbered && !event.tentative) {
          this.confirmDelivered(env, payload.id, event.messageId);
        }
      }
    }
    this.emit(env, kind, payload);
  }

  private signal(env: string, payload: any) {
    if (this.connected) this.ws!.send(JSON.stringify({ t: 'signal', env, payload }));
  }

  private async onSignal(env: string, payload: any) {
    const peer = this.peers.get(env);
    if (!peer) return;
    if (payload?.negotiation && payload.negotiation !== peer.negotiation) return;
    if (payload?.type === 'answer') {
      try {
        await peer.pc.setRemoteDescription({ type: 'answer', sdp: payload.sdp });
        if (this.peers.get(env) !== peer) return;
        peer.remoteReady = true;
        for (const candidate of peer.candidates.splice(0)) await peer.pc.addIceCandidate(candidate).catch(() => {});
      } catch { this.dropDirect(env, peer, 'The direct connection reply could not be read.'); }
    } else if (payload?.type === 'candidate' && payload.candidate) {
      if (peer.remoteReady) await peer.pc.addIceCandidate(payload.candidate).catch(() => {});
      else if (peer.candidates.length < 128) peer.candidates.push(payload.candidate);
    }
  }

  /**
   * Parse a possibly-fragmented direct-channel frame once. Returns the
   * message when complete, or null while waiting for more pieces.
   */
  private notePayload(source: Peer | WebSocket, id: unknown) {
    // Only progress for this exact request can postpone its backup.
    const pending = typeof id === 'string' ? this.pending.get(id) : undefined;
    if (pending && (pending.direct === source || pending.relay === source)) {
      pending.payloadAt = Date.now();
      pending.partAt ??= pending.payloadAt;
      pending.parts = (pending.parts ?? 0) + 1;
    }
  }

  /** machine -> how fast its last large reply arrived here, in characters per ms. */
  private pace = new Map<string, { rate: number; at: number }>();
  private notePace(pending: Pending) {
    if (!pending.machine || !pending.partAt || (pending.parts ?? 0) < 3) return;
    const at = Date.now();
    this.pace.set(pending.machine, { rate: (pending.parts! - 1) * DC_CHUNK_AT / Math.max(1, at - pending.partAt), at });
  }
  private paceOf(env: string) {
    const known = this.pace?.get(env);
    return known && Date.now() - known.at < PACE_MS ? known.rate : undefined;
  }
  /** machine -> how long its last replies took, in ms. The fastest one tells about the link, the others about the work. */
  private trips = new Map<string, number[]>();
  private noteTrip(env: string, ms: number) {
    const trips = (this.trips ??= new Map()).get(env) ?? [];
    trips.push(ms);
    this.trips.set(env, trips.slice(-6));
  }
  private farLink(env: string) {
    const trips = this.trips?.get(env) ?? [];
    return trips.length >= 3 && Math.min(...trips) > FAR_MS;
  }
  /** This machine's replies arrive slowly, or the owner asked apps to save data. */
  slowLink(env: string): boolean {
    const link = this.browserConnection as { saveData?: boolean; effectiveType?: string } | undefined;
    return link?.saveData === true || /2g$/.test(link?.effectiveType ?? '') || (this.paceOf(env) ?? (this.farLink(env) ? 0 : Infinity)) < SLOW_CHARS_PER_MS;
  }
  /** A large reply proved that this link is fast. Unknown is not fast. */
  quickLink(env: string): boolean { return !this.slowLink(env) && this.paceOf(env) !== undefined; }

  /** Sockets whose hub joins the pieces of one large request. */
  private joins = new WeakSet<WebSocket>();
  /** What waits for each answer to a ping, in the order they went out. */
  private pings = new WeakMap<WebSocket, (() => void)[]>();
  private ping(ws: WebSocket, answered = () => {}) {
    const waiting = this.pings.get(ws) ?? [];
    this.pings.set(ws, waiting);
    ws.send(JSON.stringify({ t: 'ping' }));
    waiting.push(answered);
  }

  /** message number -> the part of its files that the hub has, from 0 to 1. */
  private uploaded = new Map<string, number>();
  uploadedPart(messageId: string): number | undefined { return this.uploaded.get(this.earlyFor.get(messageId) ?? messageId); }

  /**
   * One large request in pieces. The hub answers a ping behind each piece.
   * Sent whole, a photo filled a slow upload for minutes: nothing else got
   * out, the link check got no answer, and the app dropped a good link.
   */
  private async upload(ws: WebSocket, frame: string, id: string, env: string, params: any) {
    const gid = `${id}-${Math.random().toString(36).slice(2, 8)}`, n = Math.ceil(frame.length / DC_CHUNK_AT);
    const name = typeof params?.messageId === 'string' ? params.messageId : '';
    let sent = 0, there = 0, most = UPLOAD_SLOW, wake = () => {};
    while (sent < n) {
      const pending = this.pending.get(id);
      if (!pending || pending.relay !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (sent - there >= most) { await new Promise<void>((resolve) => { wake = resolve; }); continue; }
      const i = sent++, at = Date.now();
      try {
        ws.send(JSON.stringify({ t: DC_CHUNK_TYPE, gid, i, n, data: frame.slice(i * DC_CHUNK_AT, (i + 1) * DC_CHUNK_AT) }));
        this.ping(ws, () => {
          there = i + 1;
          most = Date.now() - at < 1500 ? UPLOAD_FAST : UPLOAD_SLOW;
          const waiting = this.pending.get(id);
          if (waiting) {
            waiting.payloadAt = Date.now();
            if (name) { this.uploaded.set(name, there / n); this.emit(env, 'delivery', { id: params.id }); }
          }
          wake();
        });
      } catch { return; /* the closing socket ends this request */ }
    }
  }

  private accumulate(peer: Pick<Peer, 'fragments'>, raw: any, onPartial?: (rid: unknown) => void): Record<string, any> | null {
    if (typeof raw !== 'string') return null;
    let msg: any;
    try { msg = JSON.parse(raw); } catch { return null; }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return null;
    if (msg.t !== DC_CHUNK_TYPE) return msg;
    if (typeof msg.gid !== 'string') return null;
    const { gid, i, n, data } = msg;
    if (gid.length > 100 || typeof data !== 'string' || data.length > DC_CHUNK_AT) return null;
    if (!Number.isInteger(n) || n <= 1 || n > 2000) return null;
    if (!Number.isInteger(i) || i < 0 || i >= n) return null;
    let entry = peer.fragments.get(gid);
    if (!entry) {
      entry = { n, parts: new Array(n), got: 0 };
      peer.fragments.set(gid, entry);
    }
    if (entry.n !== n || entry.parts[i] !== undefined) return null;
    entry.parts[i] = data;
    entry.got++;
    onPartial?.(msg.rid);
    if (peer.fragments.size > 8) {
      const oldest = peer.fragments.keys().next().value as string | undefined;
      if (oldest !== undefined) peer.fragments.delete(oldest);
    }
    if (entry.got < entry.n) return null;
    peer.fragments.delete(gid);
    try { msg = JSON.parse(entry.parts.join('')); } catch { return null; }
    return msg && typeof msg === 'object' && !Array.isArray(msg) ? msg : null;
  }

  dropDirect(env: string, expected?: Peer, reason?: string) {
    const peer = this.peers.get(env);
    if (!peer || (expected && peer !== expected)) return;
    this.peers.delete(env);
    const carried = peer.ready;
    peer.ready = false;
    clearTimeout(peer.deadline);
    clearTimeout(peer.disconnectedTimer);
    if (reason) this.directErrors.set(env, reason);
    try { peer.channel.close(); peer.pc.close(); } catch { /* already gone */ }
    peer.inflate?.close();
    const gap = this.wakeHub(env);
    // A link that never opened carried nothing, so no route changed. Telling
    // open chats would make each renew its watch, which tries the link again.
    if (carried || gap) this.emit(env, 'transport', { direct: false, gap });
    // The machine-scoped transport notice catches up its open chats. Other
    // machines did not lose their link and must not download history again.
    // Losing it is not the end of trying for it.
    this.retryDirect(env);
  }

  // ------------------------------------------------------------- REST helpers

  private async http<T>(path: string, init: RequestInit = {}): Promise<T> {
    return this.httpAt<T>(this.relay, path, init);
  }

  private async httpAt<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
    if (!reachableFromHere(base)) throw new Error('Use HTTPS to connect to another machine.');
    const proof = await this.auth.headers(base, init.method ?? 'GET', path, init.signal ?? undefined);
    const res = await fetch(`${base}${path}`, {
      ...init,
      redirect: 'error',
      signal: init.signal ?? AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${this.token}`, ...init.headers, ...proof },
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({}));
      throw Object.assign(new Error(body.error ?? `HTTP ${res.status}`), { code: body.code });
    }
    return res.json();
  }

  /**
   * A one-use pass into a private link, from the hub at `base` (this
   * client's hub by default). The answer says where to post it.
   */
  shareGrant(params: { name: string; host: string; next?: string }, base = this.relay) {
    return this.httpAt<{ action: string; grant: string; next: string }>(base, '/api/share/grant', {
      method: 'POST', body: JSON.stringify(params),
    });
  }

  network() {
    return this.http<{
      id: string; self: string; you: string;
      machines: Environment[]; devices: Device[]; endpoints: string[]; trust?: HubTrust;
    }>('/api/network');
  }

  async environments(): Promise<{ environments: Environment[] }> {
    const hub = this.relay;
    try {
      const result = await this.httpAt<{ machines: Environment[] }>(hub, '/api/machines');
      if (!this.closed && hub !== this.relay) return this.environments();
      if (result.machines.some(machine => !machine.online)) this.refreshReachability();
      return { environments: result.machines };
    } catch (error) {
      if (!this.closed && hub !== this.relay) return this.environments();
      throw error;
    }
  }

  async downloadPhoneControl() {
    // Not every machine keeps the installer. The address Helm was opened from is the other one to ask.
    const ask = (base: string) => this.httpAt<{ apk: string }>(base, '/api/phone-control/installer', { method: 'POST' });
    const { apk } = await ask(this.relay).catch(error => {
      if (this.relay === location.origin) throw error;
      return ask(location.origin).catch(() => { throw error; });
    });
    const bytes = Uint8Array.from(atob(apk), c => c.charCodeAt(0));
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([bytes], { type: 'application/vnd.android.package-archive' }));
    link.download = 'Helm.apk';
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  unlinkPhone(name: string) {
    return this.http('/api/phone-control/disconnect', { method: 'POST', body: JSON.stringify({ name }) });
  }

  async linkPhone(name: string) {
    const base = this.relay;
    if (!base.startsWith('https://')) throw new Error('Open Helm on your phone over HTTPS.');
    const { code } = await this.httpAt<{ code: string }>(base, '/api/phone-control/connect', {
      method: 'POST', body: JSON.stringify({ name }),
    });
    return `${base}/#phone=${code}`;
  }

  // Passkeys belong to the site the browser opened, even if the live
  // connection has moved to another machine.
  passkey<T = { saved: boolean }>(action: 'register' | 'save' | 'remove' | 'status', body: object = {}) {
    return this.httpAt<T>(location.origin, '/api/passkey/' + action, { method: 'POST', body: JSON.stringify(body) });
  }

  devices(base = this.relay) { return this.httpAt<{ devices: Device[] }>(base, '/api/devices'); }

  /** An invite for adding another machine. Carries the network key. */
  async invite(role: 'pc' | 'vm' = 'pc') {
    // Invites belong to the hub that minted them. A localhost link cannot
    // be redeemed on another computer; mint at a public home and carry that
    // same address, rather than replacing it with a different hub's address.
    const homes = [...new Set([this.relay, ...this.endpoints])].filter((base) => base.startsWith('https://'));
    if (!homes.length) throw new Error('This network needs a reachable HTTPS home. Run helm setup on its always-on VM first.');
    let last: unknown;
    for (const base of homes) {
      try {
        const invite = await this.httpAt<{ code: string; expiresAt: number; role: string; endpoints: string[] }>(
          base, '/api/invite', { method: 'POST', body: JSON.stringify({ role }) });
        return { ...invite, base };
      } catch (error) { last = error; }
    }
    throw last;
  }

  /** Close the pairing window now; devices already paired are untouched. */
  closePairing(base = this.relay) { return this.httpAt(base, '/api/auth/close', { method: 'POST' }); }

  /** A new short-lived password, for signing in another phone or browser. */
  async newPassword(ttlMs?: number) {
    const homes = [...new Set([this.relay, ...this.endpoints])]
      .filter((base) => { try { return !LOOPBACK_HOST.test(new URL(base).hostname); } catch { return false; } })
      .sort((a, b) => Number(!a.startsWith('https://')) - Number(!b.startsWith('https://')));
    let last: unknown;
    for (const base of homes) {
      try {
        const current = await this.devices(base);
        const invite = await this.httpAt<{ password: string; expiresAt: number }>(base, '/api/auth/rotate', {
          method: 'POST', body: JSON.stringify({ ttlMs }),
        });
        return { ...invite, base, knownDeviceIds: current.devices.map((device) => device.id) };
      } catch (error) { last = error; }
    }
    throw last ?? new Error('No address is reachable from another device. Run helm setup on your home first.');
  }

  /**
   * Change what a machine is called.
   *
   * Deliberately an RPC to that machine rather than a call to the hub: a
   * machine's roster record has one author, itself, and a name written
   * anywhere else reaches every machine in the network except the one it
   * describes. So a machine that is not connected cannot be renamed, and the
   * screen says so rather than pretending the edit landed.
   */
  renameMachine(env: string, name: string) {
    return this.rpc<{ id: string; name: string }>(env, 'env.rename', { name }, 15_000);
  }

  /**
   * What a machine is for, changed by asking the machine itself.
   *
   * Same authorship rule as the name: `kind` lives on the machine's own
   * roster record, which only it may write, so this is an RPC to it rather
   * than an edit at whatever hub answered. Becoming the vm can take a
   * moment - the machine claims an https address before it answers.
   */
  setMachineKind(env: string, kind: 'pc' | 'vm') {
    return this.rpc<{ id: string; kind: string; from?: string; changed: boolean; notes?: string[] }>(
      env, 'machine.set_kind', { kind }, 90_000
    );
  }

  removeMachine(id: string) { return this.http(`/api/machines/${id}`, { method: 'DELETE' }); }
  removeDevice(id: string) { return this.http(`/api/devices/${id}`, { method: 'DELETE' }); }

  digests(limit = 50) { return this.http<{ digests: any[] }>(`/api/digests?limit=${limit}`); }

  /** The hub's VAPID public key: what a browser checks push signatures against. */
  pushKey() { return this.http<{ key: string }>('/api/push/key'); }

  /** Remember where to reach this browser when the app is closed. */
  /**
   * A Helm window on this computer, held open at its own hub: says what it
   * shows, and comes back with a chat to open when a desktop notification is
   * clicked. Only the page's own origin can answer for this computer.
   */
  desktopWait(body: { window: string; focused: boolean; envId: string | null; sessionId: string | null }, signal: AbortSignal) {
    return this.httpAt<{ open: { envId: string | null; sessionId: string | null; view?: string } | null; desktop: boolean }>(
      location.origin, '/api/desktop/wait', { method: 'POST', body: JSON.stringify(body), signal });
  }

  pushSubscribe(body: { endpoint: string; keys: unknown; label?: string }) {
    return this.http<{ ok: true }>('/api/push/subscribe', {
      method: 'POST', body: JSON.stringify(body),
    });
  }

  pushUnsubscribe(endpoint?: string) {
    return this.http<{ ok: true }>('/api/push/unsubscribe', {
      method: 'POST', body: JSON.stringify({ endpoint }),
    });
  }
}

/**
 * What a machine may be called, checked here so the form can say so before
 * the round trip. The daemon checks the same thing and is the one that
 * decides; this is the copy that makes the button honest.
 *
 * The rule itself is in `@helm/protocol/network` (`machineName`), where the
 * reason for it lives: a machine's name is also its ssh Host alias.
 */
export const MACHINE_NAME_RULE =
  'a letter or number first, then letters, numbers, dots, dashes or underscores';

export const validMachineName = (value: string) =>
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value.trim());

export interface Device {
  control?: { name: string; online: boolean };
  id: string;
  label: string;
  addedAt: number;
  self?: boolean;
  /** Connected to the hub that answered, right now. Not a claim about other hubs. */
  online?: boolean;
  /** When that hub last had it connected; null if it never has since tracking began. */
  lastSeen?: number | null;
}

/**
 * A host that is this computer talking to itself: the whole of what "local"
 * means for a sign-in. Matched whole, never as a prefix - `localhost.evil.com`
 * and `127.evil.com` both start like it, and the hub refuses them for exactly
 * that reason (see `/api/auth/local`). Keep the two in step.
 */
export const LOOPBACK_HOST = /^(127(?:\.\d{1,3}){3}|localhost|\[::1\])$/;

let hereAsked: Promise<string | null> | undefined;
let hereId: string | null | undefined;
/** The machine this window runs on, or null on a phone or through a link. */
export function hereMachine(): Promise<string | null> {
  if (typeof location === 'undefined' || !LOOPBACK_HOST.test(location.hostname)) return Promise.resolve(null);
  return hereAsked ??= fetch(`${location.origin}/api/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    .then(r => r.json()).then(health => hereId = typeof health.machine === 'string' ? health.machine as string : null)
    .catch(() => { hereAsked = undefined; return null; });
}
/** The same, without a wait: a message never waits for this answer. */
function knownHere() {
  if (hereId === undefined) void hereMachine();
  return hereId;
}

/**
 * Would a secret sent to this address cross a network in the clear?
 *
 * Remote HTTP is refused. Loopback HTTP stays available for local access.
 */
export function isCleartext(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' && !LOOPBACK_HOST.test(u.hostname);
  } catch { return false; }
}

export const CLEARTEXT_NOTE =
  'Use HTTPS to connect to another machine.';

/**
 * Sign in.
 *
 * The password is spent here and never needed again: what comes back is a
 * token signed with the network key, which every machine in the network will
 * accept - including ones that have never seen this device, and ones added
 * long after it. Along with it comes the list of addresses to try in future,
 * so this device is no longer tied to whichever machine signed it in.
 */
/**
 * Sign in to a machine.
 *
 * Normally that means a pairing password from `helm add controller`. On the
 * machine itself, `helm open` supplies its local key instead - the daemon
 * accepts it only from loopback, and only if it matches the file in ~/.helm
 * that just handed it to us.
 */
export async function login(endpoint: string, password: string, local?: string, proofKey?: string) {
  const base = endpoint.replace(/\/$/, '');
  if (!reachableFromHere(base)) throw new Error('Use HTTPS to connect to another machine.');
  const res = await fetch(`${base}/api/auth/login`, {
    redirect: 'error',
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password, local, proofKey: proofKey ?? await browserProofKey(), label: deviceLabel() }),
    // A stalled network must not leave the sign-in button busy for ever.
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({} as any));
    throw new Error(
      body.error ?? (res.status === 401 ? 'wrong password' : `the machine returned ${res.status}`)
    );
  }
  const { token, deviceId, endpoints, trust } = await res.json();
  return {
    token: token as string,
    deviceId: deviceId as string,
    trust: trust as HubTrust | undefined,
    endpoints: [...new Set<string>([base, ...(endpoints ?? [])])],
  };
}

/** Something recognisable in the devices list, so removing one is unambiguous. */
function deviceLabel() {
  const ua = navigator.userAgent;
  const os = /iPhone|iPad/.test(ua) ? 'iPhone'
    : /Android/.test(ua) ? 'Android'
    : /Mac/.test(ua) ? 'Mac'
    : /Windows/.test(ua) ? 'Windows'
    : /Linux/.test(ua) ? 'Linux' : 'device';
  const browser = /CriOS|Chrome/.test(ua) ? 'Chrome'
    : /Firefox/.test(ua) ? 'Firefox'
    : /Safari/.test(ua) ? 'Safari' : 'browser';
  const standalone = window.matchMedia?.('(display-mode: standalone)').matches;
  return standalone ? `${os} app` : `${os} ${browser}`;
}
