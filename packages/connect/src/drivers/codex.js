import { MEMORY_STOP, CODEX_SCOPE_PREFIX, stoppedForMemory } from '../cgroup-scope.js';
import { execFile, spawn } from 'node:child_process';
import { LineBuffer } from '../line-buffer.js';
import { fileLines } from '../file-lines.js';
import { mkdirSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import WebSocket from 'ws';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pendingCodexInstall } from '../cli-updates.js';
import { codexProcId } from '../hosted-process.js';
import { stageCodexRewind } from './rewind.js';
import { Driver, readJsonLines, checkVersion, confirmInputWrite } from './index.js';
import { reportedMode } from '../native-settings.js';
import { modeFor } from '../modes.js';
import { HelperUsage } from '@helm/usage/codex-helpers';
import { HELM_DIR, expand } from '../paths.js';
import { codexSessionState, savedChatTranscript } from '../transcript.js';
import { setTimeout as delay } from 'node:timers/promises';
import { formatReset, planName, quotaBar, windowLabel } from '../quota.js';
import { resetCredits } from '../codex-limits.js';
import { codexHelperHistory } from '../delegation.js';
import { parse as parseToml } from 'smol-toml';
import { tagHelperMessage } from '../cli-subagents.js';
import { driverMessageId } from '../input-delivery.js';
import { codexReadLimit } from '../read-limits.js';

/**
 * Codex, headless.
 *
 * `codex app-server --stdio` speaks newline-delimited JSON-RPC and can host
 * many threads, so there is one server per account (per CODEX_HOME) and one
 * driver per thread. Text, reasoning and command output arrive as deltas;
 * approvals arrive as server-to-client requests we answer by id.
 *
 * Written against codex-cli 0.154.0 and the streams recorded in
 * test/fixtures/codex by scripts/record-driver.mjs. The server omits
 * `jsonrpc` on what it sends and does not require it on what it receives.
 */

export const CODEX_MIN_VERSION = '0.154.0';

/** Codex keeps its thinking to itself unless asked; its own app asks for the full notes. */
const THINKING_NOTES = 'detailed';
// Helm holds its subscription for the existing idle period. Once released,
// Codex must not hold the same chat for another thirty minutes.
const SERVER_ARGS = ['app-server', '--stdio', '-c', 'thread_unload_delay_secs=0'];
/**
 * Codex summarizes a chat when its last call reached this size. It matches
 * Codex's own usable window (95% of 272K), so a chat Helm starts and a
 * terminal chat compact at the same point.
 */
export const CODEX_COMPACT_LIMIT = 258_000;
const MAX_OUTPUT = 32_000;
/** A diff is read in a fold on a phone, and `events.js` caps it there too. */
const MAX_DIFF = 8_000;
const clip = (s, n = MAX_OUTPUT) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);
/**
 * Codex reads a steer only when the tool call in flight returns, and a
 * command wait can hold it for 30 s (exec_command) or 5 min (an empty
 * write_stdin). How long the owner's message may wait on one before Helm
 * moves the turn on, and how often it looks again while Codex thinks.
 */
const READ_SOON_MS = 1_000;
/** The end of a command's output Helm hands back after a move: the stopped wait's share is lost to Codex. */
const MOVE_OUTPUT = 2_000;

/**
 * Codex's slash commands live in its TUI, not in app-server. Unlike Claude
 * and ACP, app-server therefore has no "available commands" notification for
 * us to relay. These are the commands Helm can perform faithfully through
 * app-server (or locally for read-only workspace facts). Terminal-only UI
 * actions such as /theme, /copy and /quit deliberately do not pretend to
 * exist in a web conversation.
 */
export const CODEX_COMMANDS = [
  { name: 'help', description: 'Show the commands available in this chat', source: 'codex' },
  { name: 'model', description: 'List models, or switch with /model <id>', source: 'codex' },
  { name: 'permissions', description: 'Show permissions, or switch ask, auto-review, edit, full, or readonly', source: 'codex' },
  { name: 'fast', description: 'Turn fast mode on or off with /fast on|off', source: 'codex' },
  { name: 'review', description: 'Review uncommitted changes, or add custom instructions', source: 'codex' },
  { name: 'rename', description: 'Rename this chat with /rename <title>', source: 'codex' },
  { name: 'status', description: 'Show chat settings and account limits', source: 'codex' },
  { name: 'usage', description: 'Show account limits and text usage for a day, week or all time', source: 'codex' },
  { name: 'diff', description: 'Show project changes without commits', source: 'codex' },
  { name: 'skills', description: 'List skills for this project', source: 'codex' },
  { name: 'mcp', description: 'List tool connections (MCP) and their status', source: 'codex' },
  { name: 'apps', description: 'List apps available to Codex', source: 'codex' },
  { name: 'plugins', description: 'List installed Codex plugins', source: 'codex' },
  { name: 'pwd', description: 'Show the current folder', source: 'codex' },
  { name: 'cwd', description: 'Show the current folder', source: 'codex' },
];

const commandNames = new Set(CODEX_COMMANDS.map((c) => c.name));
const SIDEBAND_COMMANDS = new Set([
  'help', 'status', 'usage', 'diff', 'skills', 'mcp', 'apps', 'plugins', 'pwd', 'cwd',
]);
const sidebandCommand = (command) => !!command && (
  SIDEBAND_COMMANDS.has(command.name) ||
  (!command.args && (command.name === 'model' || command.name === 'permissions'))
);
const slashCommand = (text) => {
  const m = /^\/(\S+)(?:\s+([\s\S]*?))?\s*$/.exec(text.trim());
  return m && commandNames.has(m[1].toLowerCase())
    ? { name: m[1].toLowerCase(), args: (m[2] ?? '').trim() }
    : null;
};

const EXTERNAL_INSPECTION_COMMANDS = new Set([
  'help', 'status', 'usage', 'diff', 'skills', 'plugins', 'pwd', 'cwd',
]);

/** Commands that can be answered without acquiring the thread's writer. */
export function canInspectExternalCodex(text) {
  const command = slashCommand(text);
  return !!command && (
    EXTERNAL_INSPECTION_COMMANDS.has(command.name) ||
    (!command.args && (command.name === 'model' || command.name === 'permissions'))
  );
}

const runFile = (file, args, options = {}) => new Promise((resolve, reject) => {
  execFile(file, args, { timeout: 15_000, maxBuffer: MAX_OUTPUT * 4, ...options }, (err, stdout, stderr) => {
    if (err && !stdout && !stderr) return reject(err);
    resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code: err?.code ?? 0 });
  });
});

const number = (value) => Number(value ?? 0).toLocaleString('en-US');

// Command answers render through the transcript's Markdown, so whatever a
// provider or API hands back is escaped while the labels stay markup.
const mdEscape = (value) => String(value ?? '').replace(/([\\`*_{}\[\]()<>#+.!|])/g, '\\$1');
const mdCode = (value) => `\`${String(value ?? '').replace(/`/g, '\\`')}\``;
const mdLines = (title, lines) => `### ${title}\n\n${lines.map((line) => `- ${line}`).join('\n')}`;

function sandboxName(policy) {
  if (!policy) return 'default';
  if (typeof policy === 'string') return policy;
  return policy.type ?? 'default';
}

/**
 * The quota card shared by `/status` and `/usage` - the same bars Codex's
 * own status card draws: the 5-hour bucket, the weekly bucket, then
 * credits and plan. `result` is an `account/rateLimits/read` response, or
 * a bare RateLimitSnapshot from the rolling `account/rateLimits/updated`
 * notification.
 */
export function formatRateLimits(result, { now = Date.now() } = {}) {
  if (!result) return '';
  const byLimitId = result.rateLimitsByLimitId;
  const snapshots = byLimitId && Object.keys(byLimitId).length
    ? Object.values(byLimitId)
    : [result.rateLimits ?? (result.primary || result.secondary || result.credits ? result : null)];
  const sections = [];
  const many = snapshots.filter(Boolean).length > 1;
  for (const snap of snapshots.filter(Boolean)) {
    const lines = [];
    const line = (label, w) => {
      const used = Math.round(w.usedPercent ?? w.used_percent ?? 0);
      const reset = formatReset(w.resetsAt ?? w.resets_at, now);
      return `**${mdEscape(label)}** ${quotaBar(used)} ${used}% used${reset ? ` · resets ${reset}` : ''}`;
    };
    if (snap.primary) lines.push(line(windowLabel(snap.primary, 'Primary limit'), snap.primary));
    if (snap.secondary) lines.push(line(windowLabel(snap.secondary, 'Secondary limit'), snap.secondary));
    if (snap.individualLimit) {
      const spend = snap.individualLimit;
      const used = 100 - (Number(spend.remainingPercent ?? spend.remaining_percent) || 0);
      const reset = formatReset(spend.resetsAt ?? spend.resets_at, now);
      const amounts = spend.limit ? ` (${mdEscape(spend.used ?? '0')} of ${mdEscape(spend.limit)})` : '';
      lines.push(`**Spend limit** ${quotaBar(used)} ${used}% used${amounts}${reset ? ` · resets ${reset}` : ''}`);
    }
    if (snap.credits?.hasCredits ?? snap.credits?.has_credits) {
      const c = snap.credits;
      lines.push(`**Credits:** ${c.unlimited ? 'unlimited' : mdEscape(c.balance ?? 'unknown')}`);
    }
    if (snap.planType ?? snap.plan_type) lines.push(`**Plan:** ${mdEscape(planName(snap.planType ?? snap.plan_type))}`);
    if (!lines.length) continue;
    const name = snap.limitName || snap.limitId || snap.limit_name || snap.limit_id;
    sections.push(many && name ? `*${mdEscape(name)}*  \n${lines.join('  \n')}` : lines.join('  \n'));
  }
  const banked = resetCredits(result.rateLimitResetCredits);
  if (banked) {
    const next = banked.endsAt?.find((at) => at * 1000 > now);
    sections.push(`**Banked resets:** ${banked.available || 'none'}${banked.available && next ? ` · the next one ends ${formatReset(next, now)}` : ''}`);
  }
  return sections.length ? `### Limits\n\n${sections.join('\n\n')}` : '';
}

const day = (date) => new Date(`${date}T00:00:00Z`);
const isoDay = (date) => date.toISOString().slice(0, 10);

/** Format the account activity returned by app-server's `account/usage/read`. */
export function formatAccountUsage(result, view = '', rateLimits = null) {
  const buckets = [...(result?.dailyUsageBuckets ?? [])]
    .filter((x) => x?.startDate && Number.isFinite(Number(x.tokens)))
    .sort((a, b) => a.startDate.localeCompare(b.startDate));
  const summary = result?.summary ?? {};
  const recent = buckets.slice(-14);
  const today = new Date().toISOString().slice(0, 10);
  const todayTokens = buckets.find((x) => x.startDate === today)?.tokens ?? 0;
  const sevenDay = buckets.slice(-7).reduce((sum, x) => sum + Number(x.tokens), 0);
  const limits = formatRateLimits(rateLimits);

  if (view === 'daily') {
    return recent.length
      ? `### Daily tokens (text units)\n\n| Date | Tokens |\n| --- | --- |\n${recent.map((x) => `| ${x.startDate} | ${number(x.tokens)} |`).join('\n')}`
      : 'Daily token usage is not available.';
  }
  if (view === 'weekly') {
    const weeks = new Map();
    for (const bucket of buckets) {
      const d = day(bucket.startDate);
      const monday = new Date(d);
      monday.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      const key = isoDay(monday);
      weeks.set(key, (weeks.get(key) ?? 0) + Number(bucket.tokens));
    }
    const rows = [...weeks].slice(-12);
    return rows.length
      ? `### Weekly tokens (text units)\n\n| Week starting | Tokens |\n| --- | --- |\n${rows.map(([date, tokens]) => `| ${date} | ${number(tokens)} |`).join('\n')}`
      : 'Weekly token usage is not available.';
  }
  if (view === 'cumulative') {
    return `### All-time usage\n\n${[
      `**All-time tokens (text units):** ${summary.lifetimeTokens == null ? 'unavailable' : number(summary.lifetimeTokens)}`,
      `**Highest daily usage:** ${summary.peakDailyTokens == null ? 'unavailable' : number(summary.peakDailyTokens)}`,
      `**Consecutive days so far:** ${summary.currentStreakDays == null ? 'unavailable' : `${number(summary.currentStreakDays)} days`}`,
      `**Most consecutive days:** ${summary.longestStreakDays == null ? 'unavailable' : `${number(summary.longestStreakDays)} days`}`,
    ].join('  \n')}`;
  }
  // Quota first: that is what /usage means in the TUI. The token activity
  // is the breakdown underneath it.
  return [
    ...(limits ? [limits, ''] : []),
    '### Account usage',
    '',
    [
      `**Today:** ${number(todayTokens)} tokens`,
      `**Last 7 days:** ${number(sevenDay)} tokens`,
      `**Lifetime:** ${summary.lifetimeTokens == null ? 'unavailable' : number(summary.lifetimeTokens)} tokens`,
    ].join('  \n'),
    '',
    '*Views:* `/usage daily` · `/usage weekly` · `/usage cumulative`',
  ].join('\n');
}

const REVIEW_NOTIFICATIONS = new Set(['item/autoApprovalReview/started', 'item/autoApprovalReview/completed', 'guardianWarning']);
/** What a chat used between two running totals, or null when the first is unknown or newer. */
function usedSince(paid, total) {
  if (!paid || !total || total.inputTokens == null || total.inputTokens < (paid.inputTokens ?? 0)) return null;
  const used = (key) => (total[key] == null ? undefined : Math.max(0, total[key] - (paid[key] ?? 0)));
  return { inputTokens: used('inputTokens'), outputTokens: used('outputTokens'),
    cachedInputTokens: used('cachedInputTokens'), cacheWriteInputTokens: used('cacheWriteInputTokens') };
}

const isReviewRequest = (e) => e.codex?.method === 'thread/approveGuardianDeniedAction';

/** The approval API takes protocol fields, not the camelCase notification. */
function guardianAction(action) {
  const snake = (v) => {
    if (Array.isArray(v)) return v.map(snake);
    if (!v || typeof v !== 'object') return v;
    return Object.fromEntries(Object.entries(v).map(([k, value]) => [k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`), snake(value)]));
  };
  const out = snake(action);
  for (const key of ['type', 'source', 'protocol']) {
    if (typeof out[key] === 'string') out[key] = out[key].replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
  }
  return out;
}

function guardianEvent(p) {
  return { id: p.reviewId, target_item_id: p.targetItemId ?? null, turn_id: p.turnId,
    started_at_ms: p.startedAtMs, completed_at_ms: p.completedAtMs,
    status: p.review.status.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`),
    risk_level: p.review.riskLevel ?? null, user_authorization: p.review.userAuthorization ?? null,
    rationale: p.review.rationale ?? null, decision_source: p.decisionSource ?? null,
    action: guardianAction(p.action) };
}

function reviewAction(action = {}) {
  switch (action.type) {
    case 'command': return action.command;
    case 'execve': return [action.program, ...(action.argv ?? []).slice(1)].join(' ');
    case 'writeStdin': return `Send input to a running command: ${action.stdin ?? ''}`;
    case 'applyPatch': return `Change ${(action.files ?? []).join(', ') || 'files'}`;
    case 'networkAccess': return `Connect to ${action.target || action.host}`;
    case 'mcpToolCall': return action.toolTitle || `${action.server}: ${action.toolName}`;
    case 'requestPermissions': return action.reason || 'Use more access';
    default: return 'Review an action';
  }
}

// -------------------------------------------------------------- the server

const servers = new Map();

// The variables that say which helm session is asking. One app-server serves
// every thread on an account, so these cannot live in its environment: the
// first thread's id would be stamped on every other thread's commands, and a
// `helm delegate` from one chat would file its subagents under another.
// Each thread sets its own through Codex's shell environment policy instead.
const THREAD_VARS = ['HELM_SESSION_ID', 'HELM_PROFILE_ID', 'HELM_ENGINE', 'HELM_CWD'];
const serverEnv = (env = {}) => Object.fromEntries(Object.entries(env).filter(([k]) => !THREAD_VARS.includes(k)));

/**
 * Online MCP servers (a `url` in the account's config.toml) and ChatGPT apps
 * (ChatGPT's own links to GitHub and the like) cost a new chat seconds of
 * connecting before its first answer. Helm's chats start without them; local
 * servers and plugins stay. Codex takes the override per thread, so the
 * owner's config.toml and their own Codex are unchanged. Read at each start,
 * so an edit to config.toml counts at once.
 */
export function codexOnlineOff(env = {}) {
  const off = { 'features.apps': false };
  let config;
  try { config = parseToml(readFileSync(join(expand(env.CODEX_HOME || '~/.codex'), 'config.toml'), 'utf8')); } catch { return off; }
  const servers = config?.mcp_servers;
  if (!servers || typeof servers !== 'object') return off;
  // A dot in a name would split the override path, so such a server stays on.
  return { ...off, ...Object.fromEntries(Object.entries(servers)
    .filter(([name, c]) => !name.includes('.') && c && typeof c.url === 'string' && c.enabled !== false)
    .map(([name]) => [`mcp_servers.${name}.enabled`, false])) };
}

/** One app-server process, shared by every thread on the same account. */
/** Codex's queue was full, so it refused the request without reading it. */
const codexFull = (error) => error?.code === -32001 || /^server overloaded/i.test(error?.message ?? '');

/** What a send waits on when Stop ends the wait. */
const STOPPED = Symbol('stopped');

export class CodexServer {
  #child = null;
  #pipe = null;
  #hosted = false;
  #adopted = false;
  /** The handshake of an app-server that an earlier Helm started but never greeted. */
  #greeting = null;
  #seq = 0;
  /** id -> resolve for requests we sent */
  #calls = new Map();
  /** threadId -> driver */
  #drivers = new Map();
  /** spawned child threadId -> the driver that owns its parent thread */
  #aliases = new Map();
  #starting = null;
  #socket = null;
  /**
   * threadId -> server requests (and their `serverRequest/resolved`) that
   * reached a hosted server before any driver held their thread: the replay
   * after a restart reaches the first driver to bind, not every thread.
   * Saved to disk, as the server outlives this daemon and the next one too.
   */
  #held = new Map();
  /** A check that the server still answers, after a call it never answered. */
  #probing = false;

  constructor(cmd, env, log, procHost, nativeSocket = null, nativeProxy = false) {
    Object.assign(this, { cmd, env, log, procHost, nativeSocket, nativeProxy });
    this.procId = codexProcId(cmd, env) + (nativeProxy ? '-native' : '');
  }

  static for(cmd, env, log, procHost, nativeSocket = null, nativeProxy = false) {
    const home = env.CODEX_HOME ?? '';
    const key = `${cmd}|${home}|${nativeSocket ?? ''}|${nativeProxy}`;
    if (!servers.has(key)) servers.set(key, new CodexServer(cmd, env, log, procHost, nativeSocket, nativeProxy));
    else servers.get(key).procHost = procHost ?? servers.get(key).procHost;
    return servers.get(key);
  }

  get nativeConnected() { return this.#socket?.readyState === WebSocket.OPEN || !!(this.nativeProxy && this.#pipe); }

  attach(driver) {
    // A fresh driver connects before thread/start gives it an id. Replace its
    // temporary per-driver registration once the server returns the real
    // thread. Several chats can be starting before any has an id.
    for (const [threadId, existing] of this.#drivers) if (existing === driver) this.#drivers.delete(threadId);
    this.#drivers.set(driver.threadId ?? driver, driver);
    if (driver.threadId) this.#release(driver.threadId, driver);
  }
  detach(driver, { stop = true } = {}) {
    for (const [key, existing] of this.#drivers) if (existing === driver) this.#drivers.delete(key);
    for (const [tid, d] of this.#aliases) if (d === driver) this.#aliases.delete(tid);
    if (stop && !this.#drivers.size) this.#stop();
  }

  releaseNativeDiscovery() {
    if (this.nativeSocket && !this.#drivers.size) this.#stop();
  }

  /**
   * The daemon is going away, but a hosted app-server is not. Drop this
   * daemon's reader so the proc host can buffer output for its replacement.
   */
  suspend(driver) {
    this.detach(driver, { stop: false });
    if (this.#drivers.size) return;
    if (this.#hosted && this.#pipe) {
      this.#pipe.detach();
      this.#pipe = null;
      // Saved already: the next daemon to bind reads them from disk.
      this.#held.clear();
      return;
    }
    this.#stop();
  }

  /** Route a spawned agent's thread to the driver that spawned it. */
  alias(threadId, driver) { this.#aliases.set(threadId, driver); this.#release(threadId, driver); }
  #route(threadId) { return this.#drivers.get(threadId) ?? this.#aliases.get(threadId); }

  #hold(threadId, m) {
    const held = this.#held.get(threadId) ?? [];
    // Answered elsewhere while held: neither needs delivering.
    const asked = m.method === 'serverRequest/resolved'
      ? held.findIndex((x) => x.id !== undefined && String(x.id) === String(m.params?.requestId)) : -1;
    if (asked >= 0) held.splice(asked, 1); else held.push(m);
    if (held.length) this.#held.set(threadId, held); else this.#held.delete(threadId);
    this.#saveHeld();
  }

  #release(threadId, driver) {
    const held = this.#held.get(threadId);
    if (!held) return;
    // Forgotten only once the driver has put each one in its chat's log.
    while (held.length) {
      const m = held[0];
      if (m.id !== undefined) driver.onServerRequest(m);
      else driver.onNotification(m.method, m.params);
      held.shift();
    }
    this.#held.delete(threadId);
    this.#saveHeld();
  }

  get #heldFile() { return join(HELM_DIR, 'codex-held', `${this.procId}.json`); }

  #saveHeld() {
    if (!this.#hosted) return;
    const file = this.#heldFile;
    try {
      if (!this.#held.size) { unlinkSync(file); return; }
      mkdirSync(join(HELM_DIR, 'codex-held'), { recursive: true });
      writeFileSync(`${file}.tmp`, JSON.stringify(Object.fromEntries(this.#held)), { mode: 0o600 });
      renameSync(`${file}.tmp`, file);
    } catch (err) { if (err.code !== 'ENOENT') this.log(`codex: could not save held questions: ${err.message}`); }
  }

  /** What an earlier daemon held for this same app-server, handed to whoever is already here. */
  #loadHeld() {
    let saved = null;
    try { saved = JSON.parse(readFileSync(this.#heldFile, 'utf8')); } catch { return; }
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return;
    for (const [threadId, messages] of Object.entries(saved)) {
      if (!Array.isArray(messages)) continue;
      const valid = messages.filter((m) => m && typeof m.method === 'string');
      if (valid.length) this.#held.set(threadId, [...valid, ...(this.#held.get(threadId) ?? [])]);
    }
    for (const threadId of [...this.#held.keys()]) {
      const driver = this.#route(threadId);
      if (driver) this.#release(threadId, driver);
    }
  }

  /** A fresh app-server asked none of them; request ids start over in it. */
  #forgetHeld() {
    this.#held.clear();
    try { unlinkSync(this.#heldFile); } catch { /* none */ }
  }

  async ensure() {
    if (this.#starting) return this.#starting;
    if (this.#child || this.#pipe || this.#socket?.readyState === WebSocket.OPEN) return this.#adopted;
    if (this.#starting) return this.#starting;
    this.#starting = (async () => {
      if (this.nativeSocket && !this.nativeProxy) {
        const ws = new WebSocket(`ws+unix://${this.nativeSocket}:/`);
        this.#socket = ws;
        ws.on('message', (raw) => {
          if (this.#socket !== ws) return;
          try { this.#onMessage(JSON.parse(String(raw))); } catch (err) { this.log(`codex native: ${err.message}`); }
        });
        ws.on('error', (err) => this.log(`codex native: ${err.message}`));
        ws.on('close', () => {
          if (this.#socket !== ws) return;
          this.#socket = null;
          for (const resolve of this.#calls.values()) resolve({ error: { message: 'Codex native connection closed', deliveryUncertain: true } });
          this.#calls.clear();
          const drivers = [...this.#drivers.values()];
          for (const d of drivers) d.serverExited(null, 'local daemon connection closed');
          // The daemon may have been stopped by the memory guard; the
          // journal says, a moment later.
          void stoppedForMemory([CODEX_SCOPE_PREFIX], { since: Date.now() - 30_000, waits: [1000] }).then((memory) => {
            if (memory) for (const d of drivers) d.serverExited(null, 'local daemon connection closed', null, true);
          });
        });
        await new Promise((resolve, reject) => {
          const timer = setTimeout(() => { ws.terminate(); reject(new Error('Codex native daemon connection timed out')); }, 3000);
          ws.once('open', () => { clearTimeout(timer); resolve(); });
          ws.once('error', (err) => { clearTimeout(timer); reject(err); });
        });
        const init = await this.call('initialize', {
          clientInfo: { name: 'helm', title: 'Helm', version: '0.1.0' }, capabilities: { experimentalApi: true },
        });
        if (init.error) { ws.close(); throw new Error(init.error.message); }
        this.notify('initialized');
        return false;
      }
      const install = pendingCodexInstall();
      if (install && !this.nativeProxy && !this.procHost?.hasProc(this.procId)) await install;
      // Diagnostic only: a slow wrapper's --version must not hold up a
      // usable app-server (or reconnection to one that is already running).
      void checkVersion('codex', this.cmd, this.env, CODEX_MIN_VERSION, this.log);
      // The server exits if its home does not exist yet.
      if (this.env.CODEX_HOME) mkdirSync(expand(this.env.CODEX_HOME), { recursive: true });
      if (this.procHost) {
        // No fallback to a child of the daemon: it would die with the next
        // update, taking its turns and questions along.
        const adopted = this.procHost.hasProc(this.procId);
        if (!adopted) {
          this.#forgetHeld();
          await this.procHost.openProc(this.procId, {
            cmd: this.nativeProxy ? process.execPath : this.cmd,
            args: this.nativeProxy ? [fileURLToPath(new URL('../../bin/helm-codex-proxy.js', import.meta.url)), this.nativeSocket] : SERVER_ARGS,
            cwd: undefined, env: serverEnv(this.env),
          });
        }
        const pipe = this.procHost.procPipe(this.procId);
        if (!pipe) throw new Error('codex: the process host lost the app-server before Helm could connect');
        this.#hosted = true;
        this.#adopted = adopted;
        this.#greeting = null;
        // Older than anything the replay below brings.
        if (adopted) this.#loadHeld();
        this.#bindPipe(pipe);
        // A newly opened hosted proc still needs the normal app-server
        // handshake; only an already-running proc has been initialized.
        if (this.#adopted) return true;
      } else {
        const child = spawn(this.cmd, SERVER_ARGS, {
          env: serverEnv({ ...process.env, ...this.env }),
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        this.#child = child;
        child.stdin.on('error', err => {
          for (const d of this.#drivers.values()) d.push('error', { message: `Could not send input to Codex: ${err.message}`, kind: 'input' });
        });
        this.#hosted = false;
        this.#adopted = false;
        let stderr = '';
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d) => { stderr = (stderr + d).slice(-4000); });
        readJsonLines(child.stdout, (m) => this.#onMessage(m), () => this.unreadableMessage());
        const finish = (code, detail = stderr, message = 'codex exited') => {
          if (this.#child !== child) return;
          this.#child = null;
          for (const resolve of this.#calls.values()) resolve({ error: { message, deliveryUncertain: true } });
          this.#calls.clear();
          for (const d of this.#drivers.values()) d.serverExited(code, detail);
        };
        child.on('exit', (code) => finish(code));
        child.on('error', (err) => {
          for (const d of this.#drivers.values()) d.push('error', { message: `could not start ${this.cmd}: ${err.message}`, kind: 'spawn' });
          finish(-1, err.message, err.message);
        });
      }
      const init = await this.#greet();
      if (init.error) throw new Error(`codex initialize failed: ${init.error.message}`);
      return false;
    })();
    try { return await this.#starting; } finally { this.#starting = null; }
  }

  /** The handshake. A server takes nothing else before it. */
  async #greet() {
    const init = await this.call('initialize', {
      clientInfo: { name: 'helm', title: 'Helm', version: '0.1.0' },
      capabilities: { experimentalApi: true },
    });
    if (!init.error) this.notify('initialized');
    return init;
  }

  #stop() {
    if (this.#socket) { this.#socket.close(); return; }
    const child = this.#child;
    const pipe = this.#pipe;
    if (!child && !pipe) return;
    try { (pipe ?? child.stdin).end(); } catch { /* closed */ }
    setTimeout(() => {
      if (child && this.#child === child) child.kill('SIGTERM');
      if (pipe && this.#pipe === pipe) pipe.kill('SIGTERM');
    }, 3000).unref?.();
  }

  write(obj, confirm = false) {
    if (this.#socket?.readyState === WebSocket.OPEN) return this.#socket.send(JSON.stringify(obj));
    if (this.#pipe) return this.#pipe.write(JSON.stringify(obj) + '\n', undefined, confirm);
    if (!this.#child?.stdin.writable) throw new Error('codex is not running');
    this.#child.stdin.write(JSON.stringify(obj) + '\n');
  }

  // Opening a chat can load tools and plugins. Keep quick discovery reads
  // short, but give chat setup time to finish before the UI's 120 s wait.
  // Helm's own app-server gets the same limit for opening a chat: an answer
  // that never came held a reconnect, and the chats behind it, for minutes.
  // Every other call there gets a minute. A turn can run for hours, but
  // turn/start answers as soon as the turn begins: a frozen server once held
  // a message on "working" with no reply, and Stop could not end it.
  //
  // A full Codex refuses a request before it reads it, so the request goes
  // out again, a little later each time, until its time limit. Without this
  // a message failed whenever something else filled the queue.
  async call(method, params, timeout = /^thread\/(start|resume|fork)$/.test(method) ? 90_000
    : this.nativeSocket ? 5000 : 60_000, written) {
    const end = Date.now() + (timeout ?? Infinity);
    for (let wait = 50; ; wait = Math.min(wait * 2, 2000)) {
      let res = await this.#request(method, params, timeout == null ? null : Math.max(1, end - Date.now()), written);
      // The last Helm stopped between the start of this app-server and its
      // handshake. It refuses every request unread, so do that step now.
      if (this.#adopted && method !== 'initialize' && /^not initialized$/i.test(res.error?.message ?? '')) {
        await (this.#greeting ??= this.#greet());
        res = await this.#request(method, params, timeout == null ? null : Math.max(1, end - Date.now()), written);
      }
      const pause = wait * (0.5 + Math.random());
      if (!codexFull(res.error) || Date.now() + pause >= end) return res;
      written = undefined;
      await new Promise((resolve) => { setTimeout(resolve, pause); });
    }
  }

  #request(method, params, timeout, written) {
    const id = ++this.#seq;
    return new Promise((resolve) => {
      let timer;
      this.#calls.set(id, (message) => { clearTimeout(timer); resolve(message); });
      if (timeout != null) timer = setTimeout(() => {
        if (!this.#calls.delete(id)) return;
        resolve({ error: { message: `Codex ${this.nativeSocket ? 'native ' : ''}${method} timed out`, deliveryUncertain: true } });
        void this.#restartIfFrozen(method);
      }, timeout);
      timer?.unref?.();
      try { confirmInputWrite(written, this.write({ jsonrpc: '2.0', id, method, params }, typeof written === 'function')); }
      catch (e) { clearTimeout(timer); this.#calls.delete(id); resolve({ error: { message: e.message, deliveryNotSent: true } }); }
    });
  }

  /**
   * Helm's own app-server left a call unanswered. A server that also ignores
   * a quick check is frozen: every chat on it waits forever, so it is stopped
   * and the next message starts a new one. A server that answers is busy, and
   * its running turns stay untouched. The owner's own Codex is never stopped.
   */
  async #restartIfFrozen(method) {
    if (this.nativeSocket || this.#probing) return;
    const child = this.#child, pipe = this.#pipe;
    if (!child && !pipe) return;
    this.#probing = true;
    let check;
    try { check = await this.call('thread/loaded/list', {}, 15_000); } finally { this.#probing = false; }
    if (!check.error?.deliveryUncertain || this.#child !== child || this.#pipe !== pipe) return;
    this.log(`codex: the app-server did not answer ${method} or a check; restarting it`);
    for (const d of this.#drivers.values()) d.push('error', { message: 'Codex stopped answering, so Helm restarted it.', kind: 'exit' });
    if (pipe) void pipe.kill('SIGKILL');
    else child.kill('SIGKILL');
  }

  notify(method, params) { this.write(params ? { jsonrpc: '2.0', method, params } : { jsonrpc: '2.0', method }); }

  respond(id, result) { this.write({ jsonrpc: '2.0', id, result }); }

  #bindPipe(pipe) {
    this.#pipe = pipe;
    pipe.onExit(({ code, signal, stderr, memory }) => {
      this.#pipe = null;
      this.#forgetHeld();
      for (const resolve of this.#calls.values()) resolve({ error: { message: 'codex exited', deliveryUncertain: true } });
      this.#calls.clear();
      for (const d of this.#drivers.values()) d.serverExited(code, stderr, signal, memory);
    });
    const lines = new LineBuffer();
    pipe.onData((chunk) => {
      lines.write(chunk);
      let line;
      while ((line = lines.read()) !== null) {
        if (!line.trim()) continue;
        try { this.#onMessage(JSON.parse(line)); }
        catch { this.unreadableMessage(); }
      }
    });
  }

  #onMessage(m) {
    if (m.id !== undefined && m.method) {
      // The server is asking us something (an approval).
      const d = this.#route(m.params?.threadId);
      if (d) d.onServerRequest(m);
      // Whoever drives this thread next answers it; the server outlives us.
      else if (this.#hosted && m.params?.threadId) this.#hold(m.params.threadId, m);
      else if (!this.nativeSocket) this.respond(m.id, { decision: 'decline' });
      return;
    }
    if (m.id !== undefined) {
      const resolve = this.#calls.get(m.id);
      if (resolve) { this.#calls.delete(m.id); resolve(m); }
      return;
    }
    if (m.method) {
      const threadId = m.params?.threadId;
      const d = threadId && this.#route(threadId);
      if (d) d.onNotification(m.method, m.params);
      else if (threadId && this.#hosted && (m.method === 'serverRequest/resolved' || REVIEW_NOTIFICATIONS.has(m.method))) this.#hold(threadId, m);
      else if (!threadId && m.method === 'account/login/completed') {
        for (const d of this.#drivers.values()) d.onLoginCompleted?.(m.params);
      }
      else if (!threadId && m.method === 'account/rateLimits/updated') {
        for (const d of this.#drivers.values()) d.onRateLimits(m.params?.rateLimits);
      }
    }
  }
}

/** Read the native daemon, without creating one or acquiring another writer. */
export function nativeCodexSocket(profile) {
  const socket = join(expand(profile.env?.CODEX_HOME || '~/.codex'), 'app-server-control', 'app-server-control.sock');
  return existsSync(socket) ? socket : null;
}

/**
 * What a native daemon has open: `loaded`, every thread id it holds, and
 * `threads`, the ones Helm can show and drive. `null` means there is no
 * daemon - its socket is gone or nothing listens on it, so nothing is
 * open. A daemon that is there but does not answer, in full, throws: that
 * is unknown, not "nothing is running", and must not close a single turn
 * or question.
 */
export async function nativeCodexThreads(profile, log = () => {}) {
  const socket = nativeCodexSocket(profile);
  if (!socket) return null;
  const server = CodexServer.for(profile.cmd || 'codex', profile.env || {}, log, null, socket);
  try {
    try { await server.ensure(); } catch (err) {
      // Nothing listens on the socket: the daemon died (on 2026-11-11 the
      // memory guard killed it) and left its file. That is proof it is gone,
      // with every turn it ran - not a daemon that is slow to answer.
      if (['ECONNREFUSED', 'ENOENT'].includes(err.code)) { log(`codex native discovery: no daemon listens (${err.code})`); return null; }
      throw err;
    }
    const loaded = await server.call('thread/loaded/list', {});
    if (loaded.error) throw new Error(loaded.error.message);
    const ids = loaded.result.data || [];
    // Any thread at work, helpers and hidden ones too: a daemon restart would end it.
    let busy = false;
    // A few at a time: Codex queues about 128 requests for everyone, and 165
    // reads at once made it refuse the owner's messages (2026-12-22).
    const readThread = async (id) => {
      const read = await server.call('thread/read', { threadId: id, includeTurns: false });
      const thread = read.result?.thread;
      if (read.error || !thread) throw new Error(`thread ${id} could not be read: ${read.error?.message ?? 'no thread'}`);
      if (thread.status?.type === 'active') busy = true;
      return !thread.parentThreadId && !thread.ephemeral && thread.canAcceptDirectInput === true
        ? { ...thread, path: thread.path && existsSync(thread.path) ? thread.path : null, nativeSocket: socket, profileId: profile.id } : null;
    };
    const threads = [];
    for (let i = 0; i < ids.length; i += 16) threads.push(...await Promise.all(ids.slice(i, i + 16).map(readThread)));
    return { loaded: ids, threads: threads.filter(Boolean), busy, socket };
  } catch (err) { log(`codex native discovery: ${err.message}`); throw err; }
  finally { server.releaseNativeDiscovery(); }
}

/**
 * Whether Codex still has this thread open, from its list alone. Codex
 * closes an idle thread a minute after its last listener left, so the
 * answer of `nativeCodexThreads` ages. No answer counts as open.
 */
export async function nativeCodexHolds(profile, threadId, log = () => {}) {
  const socket = nativeCodexSocket(profile);
  if (!socket) return false;
  const server = CodexServer.for(profile.cmd || 'codex', profile.env || {}, log, null, socket);
  try {
    await server.ensure();
    const loaded = await server.call('thread/loaded/list', {});
    return !Array.isArray(loaded.result?.data) || loaded.result.data.includes(threadId);
  } catch { return true; }
  finally { server.releaseNativeDiscovery(); }
}

const TURN_OUTCOME = { completed: 'ok', interrupted: 'interrupted', failed: 'error', inProgress: 'running' };

/**
 * What a Codex rollout records about one turn: 'ok', 'interrupted',
 * 'running' (started, never finished), or null when it does not mention it.
 * The rollout is Codex's own record, so it can settle a turn that ended
 * while nothing was listening.
 */
async function codexTurnRecord(path, turnId) {
  if (!path || !turnId) return null;
  // A rollout can be hundreds of megabytes. Streamed, the scan yields
  // between chunks instead of holding the file and stalling other chats.
  let outcome = null, reply = '';
  try {
    for await (const line of fileLines(path)) {
      if (!line.includes(turnId)) continue;
      let p;
      try { p = JSON.parse(line)?.payload; } catch { continue; }
      if (p?.turn_id !== turnId) continue;
      if (['task_complete', 'task_completed', 'turn_complete'].includes(p.type)) {
        outcome = 'ok';
        if (typeof p.last_agent_message === 'string') reply = p.last_agent_message;
      } else if (p.type === 'agent_message' && typeof p.message === 'string') reply = p.message;
      else if (p.type === 'turn_aborted') outcome = 'interrupted';
      else if (['task_started', 'turn_started'].includes(p.type)) outcome ??= 'running';
    }
  } catch { return null; }
  return { outcome, reply };
}

export async function codexTurnOutcome(path, turnId) {
  return (await codexTurnRecord(path, turnId))?.outcome ?? null;
}

// -------------------------------------------------------------- the driver

/**
 * The words of a shell line, or null when it holds more than plain quoted
 * words (`;`, `|`, `$x`, ...).
 */
function plainWords(line) {
  const words = [];
  let word = null;
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (c === ' ') { if (word !== null) words.push(word); word = null; continue; }
    word ??= '';
    if (c === "'") {
      const end = line.indexOf("'", i + 1);
      if (end < 0) return null;
      word += line.slice(i + 1, end); i = end;
    } else if (c === '"') {
      for (i += 1; line[i] !== '"'; i += 1) {
        if (i >= line.length || line[i] === '$' || line[i] === '`') return null;
        if (line[i] === '\\' && '$`"\\'.includes(line[i + 1] ?? ' ')) i += 1;
        word += line[i];
      }
    } else if (/[\w@%+=:,./-]/.test(c)) word += c;
    else return null;
  }
  if (word !== null) words.push(word);
  return words;
}

/**
 * The whole command Codex will run. Its `commandActions` are a summary that
 * leaves out parts (`| tee file`, `| awk ...`), so nothing the owner approves
 * may come from them. Only the system shell that Codex puts around a command
 * is taken off, and only when what is left is exactly what that shell gets.
 */
function wholeCommand(command) {
  if (typeof command !== 'string' || !/^\/(?:usr\/(?:local\/)?|opt\/homebrew\/)?bin\/(?:ba|z|da)?sh -l?c /.test(command)) return command;
  const words = plainWords(command);
  return words?.length === 3 && words[2].trim() ? words[2] : command;
}

const ELICITATION = 'mcpServer/elicitation/request';
const SKIP = 'Skip';

/** The choices of one form field: { label, value }. Empty when the owner types the answer. */
function fieldChoices(field) {
  const list = field.type === 'array' ? field.items ?? {} : field;
  const titled = list.oneOf ?? list.anyOf;
  if (Array.isArray(titled)) return titled.map((o) => ({ label: String(o.title ?? o.const), value: o.const }));
  if (Array.isArray(list.enum)) return list.enum.map((value, i) => ({ label: String(list.enumNames?.[i] ?? value), value }));
  if (field.type === 'boolean') return [{ label: 'Yes', value: true }, { label: 'No', value: false }];
  return field.default != null && field.type !== 'array' ? [{ label: String(field.default), value: field.default }] : [];
}

/** The fields of a form that a connected tool server sent, as questions. */
function formFields({ message, requestedSchema }) {
  const required = new Set(requestedSchema?.required ?? []);
  const fields = Object.entries(requestedSchema?.properties ?? {}).filter(([, field]) => field && typeof field === 'object');
  return fields.map(([id, field], i) => {
    const name = [field.title || id, field.description].filter(Boolean).join(': ');
    const twice = fields.some(([other, f]) => other !== id && [f.title || other, f.description].filter(Boolean).join(': ') === name);
    const choices = fieldChoices(field);
    return { id, field, name: field.title || id, choices, optional: !required.has(id),
      question: [i === 0 && message, twice ? `${name} (${id})` : name].filter(Boolean).join('\n') };
  });
}

/** The owner's answers in the form's own values. An answer that the form cannot take keeps the card open. */
function formContent(params, decision) {
  const content = {};
  for (const { id, field, name, choices, optional, question } of formFields(params)) {
    const typed = decision.answers?.[question] ?? decision.answers?.[id];
    const list = decision.answerLists?.[question] ?? decision.answerLists?.[id]
      ?? (typed == null ? [] : field.type === 'array' ? String(typed).split(',').map((s) => s.trim()).filter(Boolean) : [String(typed)]);
    if (!list.length || optional && list.length === 1 && list[0] === SKIP) {
      if (optional) continue;
      throw new Error(`Answer “${name}” first.`);
    }
    const values = list.map((label) => {
      const choice = choices.find((c) => c.label === label);
      if (choice) return choice.value;
      if (field.type === 'number' || field.type === 'integer') {
        const number = Number(label);
        if (!label.trim() || !Number.isFinite(number)) throw new Error(`Type a number for “${name}”.`);
        return number;
      }
      if (field.type === 'boolean' || field.type === 'array' || field.enum || field.oneOf) throw new Error(`Choose one of the answers for “${name}”.`);
      return label;
    });
    content[id] = field.type === 'array' ? values : values[0];
  }
  return content;
}

/** What answering a server request needs from it, kept on its card in the log. */
const savedParams = (p) => ({
  ...(p.serverName ? { turnId: p.turnId, serverName: p.serverName, message: p.message, requestedSchema: p.requestedSchema,
    persist: [p._meta?.persist].flat().includes('session') } : {}),
  ...(p.availableDecisions ? { availableDecisions: p.availableDecisions } : {}),
  ...(p.permissions ? { permissions: p.permissions } : {}),
  ...(p.questions ? { questions: p.questions.map((q) => ({ id: q.id, question: q.question })) } : {}),
});

/**
 * The server request behind a saved card. Cards saved before they carried
 * it are rebuilt from what they show, so an update does not strand them.
 */
function savedRequest(e) {
  if (e.codex) return e.codex;
  const id = /^\d+$/.test(e.requestId) ? Number(e.requestId) : e.requestId;
  if (e.kind === 'question') return { id, method: 'item/tool/requestUserInput', params: { questions: e.questions ?? [] } };
  const params = {};
  if (e.tool === 'permissions') {
    try { params.permissions = JSON.parse(e.detail).permissions ?? {}; } catch { params.permissions = {}; }
  }
  return { id, method: `item/${e.tool}/requestApproval`, params };
}

/**
 * What a child agent's item should be called on its parent's trail.
 *
 * Codex reports nothing about a spawned agent between "running" and its final
 * summary, so the only evidence of what it did is the items arriving on its
 * own thread. Naming each one on the spawn card is what gives a folded
 * subagent something to show. Prose and reasoning are not steps.
 */
function childStep(item) {
  switch (item.type) {
    case 'userMessage': case 'agentMessage': case 'reasoning': return null;
    case 'collabAgentToolCall': case 'collabToolCall': case 'subAgentActivity': return 'spawn';
    case 'fileChange': return 'edit';
    case 'commandExecution': {
      const c = item.command ?? item.commandActions?.map((a) => a.command).find(Boolean) ?? '';
      return String(c).trim().split(/\s+/)[0] || 'command';
    }
    default: return item.type;
  }
}

export class CodexDriver extends Driver {
  get confirmsInputWrites() { return true; }
  static canRewind = true;

  async prepareRewind({ turnId }) {
    if (this.nativeSocket || this.monitorOnly) throw new Error('Rewind is unavailable for a provider controlled outside Helm.');
    await this.start();
    const historyMode = await this.#rewindIdle();
    return stageCodexRewind(async (method, params) => {
      const response = await this.#server.call(method, params);
      if (response.error) throw Object.assign(new Error(response.error.message), { code: response.error.code });
      return response.result;
    }, this.threadId, turnId, historyMode);
  }

  async #rewindIdle() {
    const response = await this.#server.call('thread/read', { threadId: this.threadId, includeTurns: false });
    if (response.error || response.result?.thread?.status?.type !== 'idle') throw new Error('Codex could not confirm an idle conversation for rewind.');
    return response.result.thread.historyMode;
  }

  async validateRewind() { await this.start(); await this.#rewindIdle(); }
  /** helm's brief rides in the developer instructions, not the first message. */
  static takesInstructions = true;
  #server = null;
  #serverAdopted = false;
  #started = false;
  #turnId = null;
  #turnStateRevision = 0;
  #usage = null;
  /** The chat's running total when its last reply ended; undefined while unknown. */
  #paid;
  #rateLimits = null;
  #rolloutState = null;
  #interrupting = false;
  /** itemId -> what we know about it (kind, changes) */
  #items = new Map();
  #completedReviews = null;
  /** spawned child threadId -> the collab item that spawned it */
  #subagentThreads = new Map();
  /** server request id -> { method, params } */
  #requests = new Map();
  /** Questions taken from the log, not yet confirmed by the server holding them. */
  #restored = new Set();
  /** { clientId, inputId, turnId, text } handed to the running turn that Codex has not used yet. */
  #steers = [];
  /** Codex turn id -> called when its completion arrives: a turn Helm moved on for a message. */
  #movedTurns = new Map();
  /** Codex turns Helm moved on: their completions close nothing. */
  #movedAway = new Set();
  /** The turn whose owner's messages Helm is watching (`#readSoon`). */
  #readSoonTurn = null;
  /** The owner pressed Stop while a turn was being moved on. */
  #moveStop = false;
  /** Settles when a move in progress has its next turn (or failed). */
  #moving = null;
  #nativeTurnStarts = new Set();
  #nativeSubscribed = false;
  /** turn/start or review/start calls awaiting their reply. */
  #opening = 0;
  /** Ends each wait for a turn/start or review/start answer, for Stop. */
  #openingStops = new Set();
  /** Codex turn id -> the visible turn it belongs to (a /review's card). */
  #shownTurns = new Map();
  /** The /review card waiting to learn its Codex turn id. */
  #pendingReview = null;
  /** Codex turn ids helm can account for: it started them, or it already shows them. */
  #knownTurns = new Set();
  /** Visible turns already closed, so a completion that repeats closes nothing twice. */
  #closedTurns = new Set();
  /** A compaction helm asked for runs as a turn of Codex's own; until then, not a wake-up. */
  #compactUntil = 0;
  #helperSeed = '';
  #helperFirst = false;
  #helperForkUnavailable = false;
  /** Where the counts of a temporary helper thread go, which Codex does not save. */
  #helperUsage = null;
  #helperSending = 0;
  #continuingTurn = null;

  constructor(opts) {
    super({ engine: 'codex', ...opts });
    this.threadId = this.engineSessionId ?? null;
    this.monitorOnly = !!opts.monitorOnly;
    this.speed = opts.speed || null;
    this.nativeManaged = !!opts.nativeManaged;
    this.projectSelected = !!opts.projectSelected;
    this.helperFork = opts.helperFork || null;
    this.helperHistory = opts.helperHistory || null;
    this.readSavedHistory = opts.readSavedHistory;
    this.nativeSocket = opts.nativeSocket || this.helperFork?.nativeSocket || null;
    this.instructions = opts.instructions || null;
    for (const event of this.helperFork ? this.resumeEvents?.() ?? [] : []) {
      if (event.type === 'turn.recover') this.#shownTurns.set(event.providerTurnId, event.turnId);
    }
  }

  get nativeConnected() { return !!this.#server?.nativeConnected; }

  async #subscribeNative() {
    if (!this.nativeSocket || this.#nativeSubscribed) return;
    if (this.helperFork) return;
    const res = await (await this.#link()).call('thread/resume', { threadId: this.threadId, excludeTurns: true });
    if (!res.error) this.#nativeSubscribed = true;
  }

  #policy() {
    if (this.nativeSocket && !this.mode) return { approvalPolicy: undefined, sandbox: this.info?.sandbox, sandboxPolicy: undefined };
    const mode = modeFor('codex', this.mode);
    return {
      approvalPolicy: mode?.approvalPolicy ?? 'on-request',
      approvalsReviewer: mode?.approvalsReviewer ?? 'user',
      sandbox: mode?.sandbox ?? 'workspace-write',
      sandboxPolicy: mode?.sandboxPolicy ?? { type: 'workspaceWrite' },
    };
  }

  #starting = null;
  #startAgains = 0;

  /** The link dropped while this chat started: start once or twice more, then say so. */
  #startAgain() {
    if (++this.#startAgains > 2) {
      this.#startAgains = 0;
      throw new Error('Codex closed its connection to Helm while this chat started. Send the message again.');
    }
    this.#started = false;
    this.#nativeSubscribed = false;
    return this.#start();
  }

  /** The link for a call. One that dropped since the chat started is opened again. */
  async #link() {
    if (this.#server) return this.#server;
    this.#nativeSubscribed = false;
    return this.#connectOnly();
  }

  async prepareSend() {
    for (const wait of [0, 150, 300]) {
      if (wait) await delay(wait);
      if (this.nativeSocket && this.#server && !this.#server.nativeConnected) {
        this.#server = null;
        this.#started = false;
        this.#nativeSubscribed = false;
      }
      try { await this.start(); return; }
      catch (error) {
        const transient = ['ENOENT', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT'].includes(error.code)
          || /native daemon connection timed out|native connection closed/i.test(error.message);
        if (!transient || wait === 300) throw Object.assign(error, { deliveryNotSent: true });
      }
    }
  }

  async start() {
    if (this.#starting) return this.#starting;
    this.#starting = this.#start();
    try { return await this.#starting; }
    finally { this.#starting = null; }
  }

  async #start() {
    if (this.#started && this.#server && (!this.nativeSocket || this.#nativeSubscribed)) return;
    const server = await this.#connectOnly();
    const startRevision = this.#turnStateRevision;
    if (this.#serverAdopted && this.threadId) {
      // The account server being alive does not prove this thread is busy.
      // Read its actual turn instead of reviving an unfinished log record.
      // This is read-only: resuming the thread could race a surviving turn.
      const revision = this.#turnStateRevision;
      let state = await server.call('thread/read', { threadId: this.threadId, includeTurns: true }, 10_000);
      // Older ephemeral threads expose their live status but cannot list
      // persisted turns. A status-only read still proves whether they work.
      if (state.error && /list_turns is not supported|ephemeral threads do not support includeTurns/i.test(state.error.message)) {
        state = await server.call('thread/read', { threadId: this.threadId, includeTurns: false }, 10_000);
      }
      if (state.error && this.helperFork && this.#helperMissing(state.error)) {
        this.#serverAdopted = false;
        return this.#start();
      }
      if (state.error && await this.#replaceMissingHistory(state.error)) return this.#start();
      if (state.error) throw new Error(`codex live thread read failed: ${state.error.message}`);
      const thread = state.result.thread;
      if (this.helperFork && thread.status?.type === 'notLoaded') {
        this.#serverAdopted = false;
        return this.#start();
      }
      // Settled during the gap, while another thread took the replay: the
      // thread no longer waits on anyone. A helper's questions wait on its
      // own thread, so only this one's are judged here.
      const flags = thread.status?.activeFlags;
      if (thread.status && (thread.status.type !== 'active' || Array.isArray(flags))
        && !flags?.some((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput')) {
        this.#dropRestored((e) => !e.parentId);
      }
      await this.#restoreAgents(this.#helperTurns(thread.turns));
      this.#rolloutState = await codexSessionState(this.transcript);
      this.#usage = this.#rolloutState.usage ?? this.#usage;
      this.info = {
        model: this.model ?? this.#rolloutState.settings?.model ?? null,
        effort: this.effort ?? this.#rolloutState.settings?.effort ?? null,
        approvalPolicy: this.nativeSocket ? this.#rolloutState.settings?.approvalPolicy : this.#policy().approvalPolicy,
        approvalsReviewer: this.#policy().approvalsReviewer,
        sandbox: this.nativeSocket ? this.#rolloutState.settings?.sandboxPolicy : this.#policy().sandbox,
        cliVersion: this.#rolloutState.cliVersion,
      };
      if (this.#server !== server) return this.#startAgain();
      this.#startAgains = 0;
      this.#started = true;
      // Notifications delivered during the read are newer than its snapshot.
      const saved = revision === this.#turnStateRevision ? await this.#reconcileSavedTurn(thread.turns, revision) : null;
      if (revision === this.#turnStateRevision) {
        const liveTurn = thread.turns?.findLast((turn) => turn.status === 'inProgress')?.id;
        const active = thread.status ? thread.status.type === 'active' : !!liveTurn;
        this.#turnId = active ? liveTurn ?? saved : null;
        if (!active) this.#paid = this.#usage?.total;
        const blocked = thread.status?.activeFlags?.some((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput');
        this.push('status', { status: this.pending.size || blocked ? 'blocked'
          : active ? 'working' : 'idle' });
      }
      this.emit('init', this.info);
      return;
    }
    const { approvalPolicy, sandbox } = this.#policy();
    const common = this.#threadParams();
    // A newly opened TUI has a loaded thread before its first prompt creates
    // a rollout. Resume is invalid until then; direct input still works.
    const nativeEmpty = this.nativeSocket && (this.helperFork || !this.transcript || !existsSync(this.transcript));
    let forked = null;
    if (!this.threadId && this.helperFork && this.nativeSocket && !this.#helperForkUnavailable) {
      try {
        // Changing developer instructions breaks the parent's cache prefix.
        const { developerInstructions, ...inherited } = common;
        // Codex caches per model: a copy on another model reuses nothing.
        // A model left unset on either side is the account default.
        const { parentModel } = this.helperFork;
        let fallback = null;
        if (!inherited.model || !parentModel) {
          const config = await server.call('config/read', { cwd: this.cwd, includeLayers: false });
          fallback = config.result?.config?.model || null;
        }
        if (!inherited.model) {
          if (!fallback) throw new Error('Codex did not give the helper default model.');
          inherited.model = fallback;
        }
        const source = parentModel || fallback;
        if (source && source !== inherited.model) {
          throw new Error(`the helper runs on ${inherited.model} and its parent on ${source}, so a copy reuses no cache.`);
        }
        forked = await server.call('thread/fork', { ...inherited, threadId: this.helperFork.threadId,
          ephemeral: true, excludeTurns: true });
        if (forked.error) throw new Error(forked.error.message);
        this.#helperFirst = true;
      } catch (error) {
        this.log(`Start the helper with a new Codex chat: ${error.message}`);
        forked = null;
      }
    }
    let res = forked ?? (this.threadId
      ? nativeEmpty
        ? await server.call('thread/read', { threadId: this.threadId, includeTurns: false })
        : await server.call('thread/resume', { threadId: this.threadId, excludeTurns: true, ...(this.nativeSocket && !this.projectSelected ? {} : common) })
      : await server.call('thread/start', common));
    if (this.helperFork && this.threadId && res.result?.thread?.ephemeral === false) {
      res = await server.call('thread/resume', { threadId: this.threadId, excludeTurns: true, ...common });
    }
    if (res.error && this.helperFork && this.threadId && this.#helperMissing(res.error)) {
      const history = await this.helperHistory?.() || codexHelperHistory(this.resumeEvents?.() ?? []);
      this.#helperSeed = `Continue this helper chat. Codex lost its earlier context. Use this helper's saved history below. Do not repeat completed work.\n\n${history}`;
      this.#usage = null;
      this.#nativeSubscribed = false;
      this.#turnId = null;
      this.#dropRestored(() => true);
      for (const requestId of [...this.pending.keys()]) this.push('permission.resolved', { requestId, decision: 'cancelled' });
      this.#requests.clear();
      res = await server.call('thread/start', common);
    }
    if (res.error && await this.#replaceMissingHistory(res.error)) return this.#start();
    if (res.error) throw new Error(`codex ${this.threadId ? 'resume' : 'start'} failed: ${res.error.message}`);
    const fresh = !this.threadId && !forked;
    this.threadId = res.result.thread.id;
    this.engineSessionId = this.threadId;
    this.transcript = res.result.thread.path ?? this.transcript;
    this.#helperUsage = null;
    if (forked && res.result.thread.ephemeral !== false) {
      this.#helperUsage = new HelperUsage(expand(this.env?.CODEX_HOME ?? '~/.codex'), this.threadId);
      try { this.#helperUsage.open(this.model ?? res.result.model, this.cwd); }
      catch (error) { this.log(`Helm cannot save the usage of this helper: ${error.message}`); }
    }
    server.attach(this);
    this.#rolloutState = await codexSessionState(this.transcript);
    this.#usage = this.#rolloutState.usage ?? this.#usage;
    if (res.result.thread.status?.type !== 'active') this.#paid = fresh ? {} : this.#usage?.total;
    // A rateLimits/updated notification may already have arrived; the
    // rollout's tail-of-turn snapshot is the fallback, not the fresher read.
    if (!this.#rateLimits && this.#rolloutState.rateLimits) {
      this.#rateLimits = { rateLimits: this.#rolloutState.rateLimits };
    }
    this.info = {
      model: res.result.model ?? res.result.thread?.model ?? this.#rolloutState.settings?.model,
      effort: res.result.reasoningEffort ?? res.result.thread?.reasoningEffort ?? this.#rolloutState.settings?.effort,
      approvalsReviewer: res.result.approvalsReviewer,
      approvalPolicy: res.result.approvalPolicy ?? this.#rolloutState.settings?.approvalPolicy ?? (this.nativeSocket ? undefined : approvalPolicy),
      sandbox: res.result.sandbox ?? this.#rolloutState.settings?.sandboxPolicy ?? (this.nativeSocket ? undefined : sandbox),
      cliVersion: res.result.thread?.cliVersion ?? this.#rolloutState.cliVersion,
    };
    // Codex's own service can drop the link while a chat starts. Counting the
    // chat as started with no link failed its first message with "Cannot read
    // properties of null" (2026-11-11). Start again on a new link instead.
    if (this.#server !== server) return this.#startAgain();
    this.#startAgains = 0;
    this.#started = true;
    if (this.nativeSocket) this.#nativeSubscribed = !nativeEmpty;
    if (this.nativeSocket) {
      // The terminal's daemon kept running while Helm was away: a turn the
      // log still shows open may have finished, and another may be live.
      // Ask Codex rather than trust the log.
      const status = res.result.thread?.status;
      const savedTurn = this.openTurn?.();
      let turns = null;
      if ((savedTurn && !savedTurn.startsWith('local-')) || status?.type === 'active') {
        const read = await server.call('thread/read', { threadId: this.threadId, includeTurns: true });
        turns = read.result?.thread?.turns ?? null;
      }
      const saved = await this.#reconcileSavedTurn(turns, startRevision);
      // A notification since the snapshot already said what is newer.
      if (startRevision === this.#turnStateRevision) {
        const liveTurn = turns?.findLast((turn) => turn.status === 'inProgress')?.id ?? null;
        this.#turnId = status?.type === 'active' ? liveTurn ?? saved : null;
        const blocked = status?.activeFlags?.some((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput');
        this.push('status', { status: blocked ? 'blocked' : status?.type === 'active' ? 'working' : 'idle' });
      }
    }
    await this.#restoreAgents(this.#helperTurns(res.result.thread?.turns));
    this.emit('init', this.info);
    if (this.#helperSeed && !this.#helperSending) {
      const open = this.openTurn?.();
      if (open && !String(open).startsWith('local-')) {
        this.#continuingTurn = open;
        await this.#sendText('Continue the task from the saved history.');
      }
    }
  }

  /** Save one model call of a temporary helper. Counts of a turn that is not its own are its lead's. */
  #countHelper({ turnId, tokenUsage }) {
    if (!this.helperFork || !this.threadId || !tokenUsage) return;
    this.#helperUsage ??= new HelperUsage(expand(this.env?.CODEX_HOME ?? '~/.codex'), this.threadId);
    if (!this.#helperUsage.exists) return;
    // The counts can come in the same read as the answer that names the turn.
    const own = this.#opening || (turnId ? turnId === this.#turnId || this.#knownTurns.has(turnId) || this.#shownTurns.has(turnId)
      || this.resumeEvents?.().some((e) => e.type === 'turn.start' && e.turnId === turnId) : this.#turnId);
    if (own) this.#helperUsage.add(tokenUsage, this.model ?? this.info?.model, this.cwd);
  }

  #helperMissing(error) { return /(?:no rollout found|thread not found|thread not loaded|unknown thread)/i.test(error?.message ?? ''); }

  async #replaceMissingHistory(error) {
    if (this.nativeSocket || this.monitorOnly || !this.threadId || !this.readSavedHistory || !this.#helperMissing(error)) return false;
    const history = await this.readSavedHistory(this.threadId, this.transcript);
    if (!history.missing) return false;
    this.threadId = this.engineSessionId = this.transcript = null;
    this.emit('historyMissing');
    return true;
  }

  #helperTurns(turns) {
    if (!this.helperFork) return turns;
    const own = new Set((this.resumeEvents?.() ?? []).filter(e => e.type === 'turn.start').map(e => e.turnId));
    for (const [provider, shown] of this.#shownTurns) if (own.has(shown)) own.add(provider);
    return turns?.filter(turn => own.has(turn.id));
  }

  #mapContinuation(providerTurnId) {
    if (!this.#continuingTurn || this.#shownTurns.get(providerTurnId) === this.#continuingTurn) return;
    this.#shownTurns.set(providerTurnId, this.#continuingTurn);
    this.push('turn.recover', { turnId: this.#continuingTurn, providerTurnId });
  }

  #helperInput(input) {
    const note = this.#helperSeed || (this.#helperFirst ? this.helperFork?.note : '');
    return note ? [{ type: 'text', text: note, text_elements: [] }, ...input] : input;
  }

  /**
   * Close the log's open turn if it ended while no daemon was listening,
   * from Codex's own record: the thread's turns, else the rollout. Returns
   * the turn id when it may still be running, null once it is settled.
   * Nothing is closed on a guess - an unknown turn stays open.
   */
  async #reconcileSavedTurn(turns, revision) {
    const saved = this.openTurn?.();
    if (!saved || saved.startsWith('local-')) return null;
    // A turn Helm moved on for a message goes on under Codex's newest id for it.
    if (![...this.#shownTurns.values()].includes(saved)) {
      for (const e of this.resumeEvents?.() ?? []) {
        if (e.type === 'turn.recover' && e.turnId === saved && e.providerTurnId) this.#shownTurns.set(e.providerTurnId, saved);
      }
    }
    const provider = [...this.#shownTurns].findLast(([, shown]) => shown === saved)?.[0] ?? saved;
    const known = turns?.find((turn) => turn.id === provider);
    const savedRecord = known ? null : await codexTurnRecord(this.transcript, provider);
    const outcome = known ? TURN_OUTCOME[known.status] ?? null : savedRecord?.outcome;
    if (!outcome || outcome === 'running') return saved;
    if (revision !== this.#turnStateRevision) return null;
    if (this.deliveryMode()) this.#restoreSavedReply(saved, known?.items, savedRecord?.reply);
    this.#closedTurns.add(saved);
    this.#closedTurns.add(saved.replace(/^wake-/, ''));
    this.push('turn.done', { turnId: saved, status: outcome,
      ...(outcome === 'error' ? { error: known?.error?.message ?? 'turn failed' } : {}) });
    return null;
  }

  /** What a thread is opened with, on start and on a later reload. */
  #threadParams() {
    const { approvalPolicy, approvalsReviewer, sandbox } = this.#policy();
    const config = { ...codexOnlineOff(this.env), model_auto_compact_token_limit: CODEX_COMPACT_LIMIT, ...codexReadLimit(this.env), ...(!this.nativeSocket ? { thread_unload_delay_secs: 0 } : {}), ...Object.fromEntries(THREAD_VARS.filter((k) => this.env?.[k])
      .map((k) => [`shell_environment_policy.set.${k}`, this.env[k]])) };
    return { cwd: this.cwd, approvalPolicy, approvalsReviewer, sandbox, ...(this.model ? { model: this.model } : {}),
      ...(this.instructions ? { developerInstructions: this.instructions } : {}),
      ...(Object.keys(config).length ? { config } : {}) };
  }

  /**
   * A call that addresses this thread. An adopted account server reads an
   * idle thread without loading it ("notLoaded"), and then refuses work on
   * it as "thread not found". The thread is loaded once and the call retried.
   */
  async #callThread(method, params, beforeWrite, numbered = this.deliveryMode()) {
    if (this.projectSelected && method === 'turn/start') params.cwd = this.cwd;
    let server;
    try { server = await this.#link(); }
    catch (error) { throw Object.assign(error, { deliveryNotSent: true }); }
    const written = beforeWrite?.();
    let res = await server.call(method, params, undefined, written);
    if (numbered && res.error?.deliveryUncertain && method === 'turn/start' && params.clientUserMessageId) {
      // Match the original message number. Equal words do not prove this send arrived.
      let state;
      try {
        if (server.nativeSocket && !server.nativeConnected) {
          // Rejoin only to read. Starting or resuming a thread here could change
          // the context while the original message is still running.
          await server.ensure();
          this.#server = server;
        }
        state = await server.call('thread/read', { threadId: params.threadId, includeTurns: true });
      } catch { /* Delivery stays unknown if the original server cannot answer. */ }
      const turn = state?.result?.thread?.turns?.find(entry => entry.items?.some(item =>
        item.type === 'userMessage' && (item.clientUserMessageId ?? item.clientId) === params.clientUserMessageId));
      if (turn) res = { result: { turn }, receiptRead: true };
    }
    if (res.error?.deliveryUncertain) return res;
    if (res.error && this.helperFork && method === 'turn/start' && this.#helperMissing(res.error)) {
      this.#started = false;
      await this.#start();
      return (await this.#link()).call(method, { ...params, threadId: this.threadId, input: this.#helperInput(params.input) });
    }
    if (!res.error || this.nativeSocket || !/thread not found/i.test(res.error.message)) return res;
    const resumed = await (await this.#link()).call('thread/resume', { threadId: this.threadId, excludeTurns: true, ...this.#threadParams() });
    if (resumed.error) return res;
    return (await this.#link()).call(method, params);
  }

  /** Initialize app-server for account reads without resuming the thread. */
  async #connectOnly() {
    if (this.#server) return this.#server;
    const server = CodexServer.for(this.cmd, this.env, this.log, this.procHost, this.nativeSocket, !!(this.helperFork && this.nativeSocket && this.procHost));
    // Before the replay below can settle one of them.
    if (this.threadId) this.#restorePending();
    // Register before binding the pipe: ensure() synchronously replays the
    // host's buffered notifications, including completions during downtime.
    server.attach(this);
    try {
      this.#serverAdopted = await server.ensure();
      this.#server = server;
    } catch (err) {
      server.detach(this, { stop: false });
      const open = this.openTurn?.();
      if (this.deliveryMode() && this.nativeManaged && this.nativeSocket && !this.monitorOnly && !this.#turnId && !this.pending.size
        && (!open || open.startsWith('local-')) && ['ECONNREFUSED', 'ENOENT'].includes(err.code)) {
        this.nativeSocket = null;
        this.#nativeSubscribed = false;
        const history = await savedChatTranscript('codex', this.threadId, this.env, this.transcript);
        if (history.path) this.transcript = history.path;
        if (history.missing) {
          this.threadId = this.engineSessionId = this.transcript = null;
          this.emit('historyMissing');
        }
        return this.#connectOnly();
      }
      if (this.helperFork && this.nativeSocket && (!this.threadId || !existsSync(this.nativeSocket)
        || ['ECONNREFUSED', 'ENOENT'].includes(err.code))) {
        this.nativeSocket = null;
        this.#helperForkUnavailable = true;
        return this.#connectOnly();
      }
      throw err;
    }
    // A server this daemon started never asked them: whoever did is gone.
    if (!this.#serverAdopted) this.#dropRestored(() => true);
    return server;
  }

  /**
   * Questions the log still holds open. The app-server that asked them
   * outlived the daemon on the same pipe and is still waiting, so the
   * saved request id answers it.
   */
  #restorePending() {
    for (const e of this.pendingEvents?.() ?? []) {
      if (this.pending.has(e.requestId)) continue;
      if (!this.procHost && !isReviewRequest(e)) continue;
      this.#requests.set(e.requestId, savedRequest(e));
      this.pending.set(e.requestId, e);
      this.#restored.add(e.requestId);
    }
  }

  #dropRestored(stale) {
    for (const requestId of [...this.#restored]) {
      const e = this.pending.get(requestId);
      if (e && (isReviewRequest(e) || !stale(e))) continue;
      this.#restored.delete(requestId);
      if (!e) continue;
      this.#requests.delete(requestId);
      this.push('permission.resolved', { requestId, decision: 'cancelled' });
    }
  }

  /** Called after Sessions has safely released the external writer. */
  enableWriting() { this.monitorOnly = false; }

  serverExited(code, stderr, signal = null, memory = false) {
    this.#server = null;
    // The memory guard stopped the Codex daemon or this connection: say so,
    // and end the run even on a shared daemon, so a helper's lead is told.
    if (memory) {
      if (this.nativeSocket) { this.#started = false; this.#nativeSubscribed = false; }
      for (const requestId of [...this.pending.keys()]) this.push('permission.resolved', { requestId, decision: 'cancelled' });
      for (const { text, inputId } of this.#steers.splice(0)) this.push('input.failed', { text, inputId, error: 'Codex exited before reading this message.' });
      this.push('error', { message: MEMORY_STOP, kind: 'exit' });
      this.push('status', { status: 'exited', code, signal, memory: true });
      return;
    }
    if (this.nativeSocket) {
      this.#started = false;
      this.#nativeSubscribed = false;
      return;
    }
    for (const requestId of [...this.pending.keys()]) this.push('permission.resolved', { requestId, decision: 'cancelled' });
    // Handed over mid-turn but never read: the process that had them is gone.
    for (const { text, inputId } of this.#steers.splice(0)) this.push('input.failed', { text, inputId, error: 'Codex exited before reading this message.' });
    if (!this.killed) this.push('error', { message: `codex exited with code ${code}${stderr ? `: ${stderr.trim().split('\n').pop()}` : ''}`, kind: 'exit' });
    this.push('status', { status: 'exited', code, signal });
  }

  // ----------------------------------------------------------------- verbs

  async send(text, identity) {
    const command = slashCommand(text);
    if (command) return this.#runSlash(text, command, { sideband: sidebandCommand(command), ...identity });
    this.#helperSending++;
    try {
      if (identity?.numbered === false) await this.start();
      else await this.prepareSend();
      return await this.#sendText(text, identity);
    }
    finally { this.#helperSending--; }
  }

  async #sendText(text, { inputId, clientId = randomUUID(), beforeWrite, numbered } = {}) {
    // Per-turn overrides stick to the thread, so a mode or model changed
    // mid-session takes effect on the next message - the sandbox included,
    // which is the half that makes "act without asking" true rather than
    // merely quiet.
    const policy = this.#policy();
    const params = {
      threadId: this.threadId,
      input: this.#helperInput([{ type: 'text', text, text_elements: [] }]),
      clientUserMessageId: clientId,
      approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer,
      sandboxPolicy: policy.sandboxPolicy,
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      ...(this.speed ? { serviceTier: this.#tier } : {}),
      summary: THINKING_NOTES,
    };
    const wasWorking = this.status === 'working';
    if (!this.pending.size) this.push('status', { status: 'working' });
    const res = await this.#openTurn('turn/start', params, beforeWrite, numbered);
    if (res.error) {
      this.push('error', { message: res.error.message, kind: 'turn' });
      // Only unwind the status this call set: when a turn was already
      // running, "idle" would be a lie - that turn is still going, and its
      // own completion is what says otherwise.
      if (!wasWorking) this.push('status', { status: 'idle' });
      // The send failed, and the caller's optimistic turn has to know it:
      // returning quietly leaves a message that looks sent but was not.
      throw Object.assign(new Error(res.error.message), {
        deliveryUncertain: !!res.error.deliveryUncertain, deliveryNotSent: !res.error.deliveryUncertain,
        startRefused: !res.error.deliveryUncertain,
      });
    }
    this.#turnId = res.result.turn.id;
    this.#knownTurns.add(this.#turnId);
    this.#helperSeed = '';
    this.#helperFirst = false;
    if (this.#continuingTurn) {
      if (this.#closedTurns.has(this.#continuingTurn)) {
        this.#turnId = null;
        this.push('status', { status: 'idle' });
      } else this.#mapContinuation(this.#turnId);
      this.#continuingTurn = null;
      if (this.#turnId) this.#nativeTurnStarts.add(this.#turnId);
      return;
    }
    await this.#linkSend(res, text, inputId);
  }

  /**
   * Starts a turn and waits for Codex to say it began. Stop ends the wait:
   * the message then reads as not confirmed, and a turn that Codex starts
   * after the Stop is stopped too.
   */
  async #openTurn(method, params, beforeWrite, numbered) {
    this.#opening++;
    let stop;
    const stopped = new Promise((resolve) => { stop = () => resolve(STOPPED); });
    this.#openingStops.add(stop);
    const call = this.#callThread(method, params, beforeWrite, numbered);
    try {
      const res = await Promise.race([call, stopped]);
      if (res !== STOPPED) return res;
      void call.then((late) => {
        const turnId = late?.result?.turn?.id;
        if (turnId) void this.#server?.call('turn/interrupt', { threadId: this.threadId, turnId });
      }, () => {});
      return { error: { message: 'Stopped before Codex confirmed this message.', deliveryUncertain: true } };
    } catch (error) {
      // Refused before the write, for example by a Stop while Codex started.
      if (this.#opening === 1 && !this.#turnId && !this.pending.size && this.status === 'working') this.push('status', { status: 'idle' });
      throw error;
    } finally {
      this.#opening--;
      this.#openingStops.delete(stop);
    }
  }

  async #linkSend(res, text, inputId) {
    const turn = res.result.turn, turnId = turn.id;
    if (!this.nativeSocket || !this.#nativeTurnStarts.has(turnId)) {
      this.push('turn.start', { turnId, text, inputId });
      if (this.nativeSocket) this.#nativeTurnStarts.add(turnId);
    } else if (inputId) {
      this.push('turn.start', { turnId, text, inputId });
    }
    if (res.receiptRead) this.#settleReadReceipt(turn);
    else if (inputId && this.#closedTurns.has(turnId)) this.push('input.finished', { turnId });
    await this.#subscribeNative();
  }

  async checkDelivery({ clientId, providerTurnId, inputId, text }) {
    if (!this.threadId || (!clientId && !providerTurnId)) return;
    const server = await this.#connectOnly();
    const res = await server.call('thread/read', { threadId: this.threadId, includeTurns: true });
    const turn = res.result?.thread?.turns?.find(t => providerTurnId && t.id === providerTurnId || clientId && t.items?.some(item =>
      item.type === 'userMessage' && (item.clientUserMessageId ?? item.clientId) === clientId));
    if (!turn) return;
    // A steer can be part of a turn opened by a different message.
    const user = turn.items?.find(item => item.type === 'userMessage');
    if (turn.id !== providerTurnId && (user?.clientUserMessageId ?? user?.clientId) !== clientId) {
      this.push('input.consumed', { inputId });
      return;
    }
    this.push('turn.start', { turnId: turn.id, text, inputId });
    this.#settleReadReceipt(turn);
  }

  #restoreSavedReply(turnId, items, savedText) {
    const events = this.resumeEvents?.() ?? [];
    const known = new Set(events.filter(e => e.type === 'item.start').map(e => e.id));
    const lastText = events.findLast(e => e.type === 'item.start' && e.turnId === turnId && e.kind === 'text' && !e.parentId)?.id;
    const contents = items ?? (savedText ? [{ type: 'agentMessage', id: lastText ?? `saved-reply-${turnId}`, text: savedText }] : []);
    for (const item of contents) {
      if (item.type !== 'agentMessage' || typeof item.text !== 'string' || !item.text) continue;
      if (!known.has(item.id) && !this.#items.has(item.id)) {
        this.push('item.start', { id: item.id, turnId, kind: 'text' });
      }
      this.push('item.delta', { id: item.id, text: item.text, replace: true });
      this.push('item.done', { id: item.id, status: 'ok' });
      this.#items.delete(item.id);
    }
  }

  #settleReadReceipt(turn) {
    if (!['completed', 'interrupted', 'failed'].includes(turn.status)) return;
    this.#restoreSavedReply(this.#shownTurns.get(turn.id) ?? turn.id, turn.items);
    if (!this.#closedTurns.has(turn.id)) this.onNotification('turn/completed', { threadId: this.threadId, turn });
    else {
      this.push('input.finished', { turnId: turn.id, ...(turn.status === 'completed' ? {} : { error: turn.error?.message || 'Codex stopped before finishing.' }) });
      if (this.#turnId === turn.id) { this.#turnId = null; this.push('status', { status: 'idle' }); }
    }
  }

  /**
   * A message straight to one of this thread's own helpers, the way Codex's
   * own app switches to an agent's thread: a turn on the child thread, or a
   * steer while it is mid-turn. It goes through this thread's server
   * because that one holds the child - another process is refused as a
   * second writer. A child it does not hold (after a restart) is resumed.
   */
  async messageSubagent(threadId, text, messageId, beforeWrite) {
    await this.start();
    const input = [{ type: 'text', text: messageId ? tagHelperMessage(messageId, text) : text, text_elements: [] }];
    const policy = this.#policy();
    const params = { threadId, input, clientUserMessageId: messageId ? driverMessageId(messageId) : randomUUID(), approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer, sandboxPolicy: policy.sandboxPolicy };
    beforeWrite?.();
    let res = await this.#server.call('turn/start', params);
    if (res.error && /thread not found/i.test(res.error.message)) {
      const resumed = await this.#server.call('thread/resume', { threadId, excludeTurns: true });
      if (resumed.error) throw new Error(resumed.error.message);
      res = await this.#server.call('turn/start', params);
    }
    if (messageId && res.error?.deliveryUncertain) throw new Error(res.error.message);
    const accepted = !!res.result?.turn?.id;
    if (res.error) {
      // Busy: what it is doing now takes the message, as a typed-in steer would.
      const read = await this.#server.call('thread/read', { threadId, includeTurns: true }, 10_000);
      const turn = [...(read.result?.thread?.turns ?? [])].reverse().find((t) => t.status === 'inProgress');
      if (!turn) throw new Error(res.error.message);
      const steer = await this.#server.call('turn/steer', { threadId, expectedTurnId: turn.id, input,
        clientUserMessageId: messageId ? params.clientUserMessageId : randomUUID() });
      if (steer.error) throw new Error(steer.error.message);
    }
    this.#server.alias(threadId, this);
    return { accepted, queued: !accepted };
  }

  /** app-server does not advertise these: they are client-side in Codex TUI. */
  async availableCommands() { return CODEX_COMMANDS; }

  /** Load a saved conversation before its next message (Sessions.commands). A terminal's own Codex is awake already. */
  async wake() {
    if (this.threadId && !this.nativeSocket && !this.helperFork) await this.start();
  }

  canRunWhileBusy(text) {
    const command = slashCommand(text);
    return sidebandCommand(command);
  }

  /** Native compaction, rather than sending the string `/compact` as a prompt. */
  async compact(_hint, { beforeWrite, numbered = this.deliveryMode() } = {}) {
    await this.start();
    this.#compactUntil = Date.now() + 30_000;
    const res = await this.#callThread('thread/compact/start', { threadId: this.threadId }, beforeWrite);
    if (res.error) { this.#compactUntil = 0; throw new Error(res.error.message); }
    if (numbered) return { accepted: true };
  }

  /**
   * Give client-side Codex commands the same event shape as an ordinary turn,
   * so the optimistic message posted by Sessions is adopted instead of being
   * duplicated. /review is special: it starts a real app-server turn, whose
   * subsequent item and completion notifications finish this visible turn.
   */
  async #runSlash(text, { name, args }, { sideband = false, inputId, beforeWrite } = {}) {
    if (this.monitorOnly && sideband) await this.#connectOnly();
    else await this.start();
    if (name !== 'review') beforeWrite?.({ local: true });
    const commandTurn = `command-${randomUUID()}`;
    if (!sideband) this.push('status', { status: 'working' });
    // A sideband answer is complete on arrival (local): it renders inside a
    // turn still streaming, not pinned after it. /review is a real turn and
    // keeps the ordinary shape.
    this.push('turn.start', { turnId: commandTurn, text, inputId, tentative: true, ...(sideband ? { local: true } : {}) });

    if (name === 'review') {
      const target = args ? { type: 'custom', instructions: args } : { type: 'uncommittedChanges' };
      // The review runs as a Codex turn with its own id. Its items and its
      // completion belong to this card; otherwise the card never closes and
      // the chat reads as busy for good.
      this.#pendingReview = commandTurn;
      if (this.nativeSocket) this.#nativeTurnStarts.add(commandTurn);
      let res;
      try { res = await this.#openTurn('review/start', { threadId: this.threadId, target }, beforeWrite); }
      catch (error) {
        this.push('turn.done', { turnId: commandTurn, status: 'error', error: error.message, receiptUnknown: true });
        throw error;
      }
      finally { this.#pendingReview = null; }
      if (res.error) {
        const deliveryUncertain = !!res.error.deliveryUncertain || [...this.#shownTurns.values()].includes(commandTurn);
        // Close the review card. The send path owns the receipt for the
        // original message and can reopen it after an explicit refusal.
        this.push('turn.done', { turnId: commandTurn, status: 'error', error: res.error.message, receiptUnknown: true });
        this.push('status', { status: 'idle' });
        throw Object.assign(new Error(res.error.message), {
          deliveryUncertain, deliveryNotSent: !deliveryUncertain, startRefused: !deliveryUncertain,
        });
      }
      this.#shownTurns.set(res.result.turn.id, commandTurn);
      this.#knownTurns.add(res.result.turn.id);
      this.#turnId = res.result.turn.id;
      this.push('input.receipt', { turnId: commandTurn });
      return;
    }

    try {
      const body = await this.#slashResult(name, args);
      if (inputId) this.push('input.local-result', { inputId });
      const itemId = `command-result-${randomUUID()}`;
      this.push('item.start', { id: itemId, turnId: commandTurn, kind: 'text' });
      this.push('item.delta', { id: itemId, text: body || 'Done.' });
      this.push('item.done', { id: itemId, status: 'ok' });
      this.push('turn.done', { turnId: commandTurn, status: 'ok' });
    } catch (err) {
      const message = String(err?.message || err);
      this.push('error', { message, turnId: commandTurn, kind: 'command' });
      this.push('turn.done', { turnId: commandTurn, status: 'error', error: message });
      throw err;
    } finally {
      if (!sideband) this.push('status', { status: 'idle' });
    }
  }

  async #call(method, params = {}) {
    const res = await (await this.#link()).call(method, params);
    if (res.error) {
      // A proxy can occasionally return an HTML challenge page. Keep that
      // out of a chat transcript while retaining the useful first sentence.
      const message = String(res.error.message ?? 'Codex command failed')
        .replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
      throw new Error(clip(message, 500));
    }
    return res.result;
  }

  async #slashResult(name, args) {
    switch (name) {
      case 'help':
        return mdLines('Available commands',
          CODEX_COMMANDS.map((c) => `${mdCode(`/${c.name}`)} — ${mdEscape(c.description)}`));
      case 'pwd':
      case 'cwd':
        return `**Current folder:** ${mdCode(this.cwd)}`;
      case 'status': {
        // Refresh the rollout in case the external CLI wrote another token
        // count immediately before releasing its writer lock.
        this.#rolloutState = await codexSessionState(this.transcript);
        if (this.#rolloutState.usage) this.#usage = this.#rolloutState.usage;
        const settings = this.#rolloutState.settings ?? {};
        const last = this.#usage?.last;
        const total = this.#usage?.total;
        const window = this.#usage?.modelContextWindow;
        const context = last?.totalTokens != null && window
          ? `${number(last.totalTokens)} / ${number(window)} tokens (${Math.max(0, Math.round((1 - last.totalTokens / window) * 100))}% left)`
          : 'available after the first agent reply';
        // Live account reads are what the TUI's status card shows - quota
        // and the signed-in account. Older app-servers may lack them, and
        // the rollout's snapshot is the fallback either way.
        const account = await this.#call('account/read', {}).catch(() => null);
        const live = await this.#call('account/rateLimits/read', null).catch(() => null);
        if (live) { this.#rateLimits = live; this.#tookLimits(live); }
        else if (!this.#rateLimits && this.#rolloutState.rateLimits) {
          this.#rateLimits = { rateLimits: this.#rolloutState.rateLimits };
        }
        const limits = formatRateLimits(this.#rateLimits);
        const acct = account?.account;
        const accountLine = !acct ? null
          : acct.type === 'chatgpt'
            ? `${mdEscape(acct.email ?? 'ChatGPT')}${acct.planType ? ` (${mdEscape(planName(acct.planType))})` : ''}`
            : acct.type === 'apiKey' ? 'API key' : mdEscape(acct.type);
        return [
          '### Chat status',
          '',
          [
            `**Model:** ${mdEscape(this.model || this.info?.model || settings.model || 'default')}`,
            `**Thinking:** ${mdEscape(this.effort || this.info?.effort || settings.effort || 'default')}`,
            `**Permissions:** ${mdEscape(this.mode || settings.permissionProfile?.name || settings.approvalPolicy || 'ask')}`,
            `**File access limits:** ${mdEscape(sandboxName(this.info?.sandbox ?? settings.sandboxPolicy))}`,
            `**Speed:** ${mdEscape(this.speed ? this.#tier ?? 'normal' : settings.serviceTier || 'normal')}`,
            `**Folder:** ${mdCode(this.cwd || settings.cwd)}`,
            `**Chat:** ${mdCode(this.threadId)}`,
            ...(accountLine ? [`**Account:** ${accountLine}`] : []),
            ...(this.info?.cliVersion ? [`**Codex:** ${mdEscape(this.info.cliVersion)}`] : []),
            `**Chat history:** ${context}`,
            ...(total?.totalTokens != null ? [`**Reply tokens (text units):** ${number(total.totalTokens)}`] : []),
          ].join('  \n'),
          ...(limits ? ['', limits] : []),
        ].join('\n');
      }
      case 'model': {
        if (args) {
          await this.setModel(args);
          this.push('settings', { model: this.model });
          return `**Model:** set to ${mdCode(this.model)}.`;
        }
        const result = await this.#call('model/list', {});
        const models = (result.data ?? []).map((m) =>
          `${mdCode(m.id)}${m.isDefault ? ' **default**' : ''} — ${mdEscape(m.description || m.displayName)}`);
        return models.length ? mdLines('Models', models) : 'The agent reported no models.';
      }
      case 'permissions': {
        const modes = ['ask', 'auto-review', 'edit', 'full', 'readonly'];
        if (!args) return `### Permissions\n\n**Current:** ${mdEscape(this.mode || 'ask')}  \n**Available:** ${modes.map(mdEscape).join(', ')}`;
        const picked = args.toLowerCase();
        if (!modes.includes(picked)) throw new Error(`Unknown permissions mode "${args}". Use ${modes.join(', ')}.`);
        await this.setMode(picked);
        this.push('settings', { mode: this.mode });
        return `**Permissions:** set to ${mdCode(picked)}.`;
      }
      case 'fast': {
        const value = args.toLowerCase();
        if (value && !['on', 'off', 'fast', 'normal'].includes(value)) throw new Error('Use /fast, /fast on, or /fast off.');
        const speed = value === 'off' || value === 'normal' ? null : value === 'on' || value === 'fast' ? 'fast' : (this.speed === 'fast' ? null : 'fast');
        await this.setSpeed(speed);
        this.push('settings', { speed });
        return `**Fast mode:** ${this.speed === 'fast' ? 'on' : 'off'}.`;
      }
      case 'rename': {
        if (!args) throw new Error('Give the conversation a name: /rename <title>');
        await this.#call('thread/name/set', { threadId: this.threadId, name: args });
        this.push('title', { title: args });
        return `**Renamed:** ${mdEscape(args)}.`;
      }
      case 'skills': {
        const result = await this.#call('skills/list', { cwds: [this.cwd] });
        const skills = (result.data ?? []).flatMap((entry) => entry.skills ?? []);
        return skills.length
          ? mdLines('Skills', skills.map((s) => `**${mdEscape(s.name)}** ${s.enabled ? 'enabled' : 'disabled'} — ${mdEscape(s.description)}`))
          : 'Helm found no skills.';
      }
      case 'mcp': {
        const result = await this.#call('mcpServerStatus/list', { threadId: this.threadId });
        const rows = (result.data ?? []).map((s) => {
          const state = typeof s.runtimeStatus === 'string' ? s.runtimeStatus : (s.runtimeStatus?.type ?? (s.toolsError ? 'error' : 'configured'));
          return `**${mdEscape(s.name)}** — ${mdEscape(state)}${s.toolsError ? `: ${mdEscape(s.toolsError)}` : ''}`;
        });
        return rows.length ? mdLines('Tool connections (MCP)', rows) : 'No tool connections (MCP) are set up.';
      }
      case 'apps': {
        const result = await this.#call('app/list', { threadId: this.threadId });
        const rows = (result.data ?? []).map((a) =>
          `**${mdEscape(a.name || a.displayName || a.id)}**${a.description ? ` — ${mdEscape(a.description)}` : ''}`);
        return rows.length ? mdLines('Apps', rows) : 'No apps are available.';
      }
      case 'plugins': {
        const result = await this.#call('plugin/list', { cwds: [this.cwd] });
        const plugins = (result.marketplaces ?? []).flatMap((m) => m.plugins ?? []).filter((p) => p.installed);
        return plugins.length
          ? mdLines('Plugins', plugins.map((p) => `**${mdEscape(p.name || p.id)}**${p.version ? ` ${mdEscape(p.version)}` : ''}`))
          : 'Helm found no installed plugins.';
      }
      case 'usage': {
        const view = args.toLowerCase();
        if (view && !['daily', 'weekly', 'cumulative'].includes(view)) {
          throw new Error('Use /usage, /usage daily, /usage weekly, or /usage cumulative.');
        }
        const [activity, rateLimits] = await Promise.all([
          this.#call('account/usage/read', {}),
          this.#call('account/rateLimits/read', null).catch(() => null),
        ]);
        if (rateLimits) this.#tookLimits(rateLimits);
        return formatAccountUsage(activity, view, rateLimits);
      }
      case 'diff': {
        const status = await runFile('git', ['-C', this.cwd, 'status', '--short']);
        const diff = await runFile('git', ['-C', this.cwd, 'diff', '--no-ext-diff', '--stat', '--patch']);
        // A ``` run inside git output would break the fence it lands in.
        const fence = (lang, body) => `\`\`\`${lang}\n${body.replace(/```/g, "'''")}\n\`\`\``;
        const parts = [
          status.stdout.trim() && `### Status\n\n${fence('text', status.stdout.trim())}`,
          diff.stdout.trim() && `### Diff\n\n${fence('diff', diff.stdout.trim())}`,
        ].filter(Boolean);
        return clip(parts.join('\n\n') || 'The project has no changes without commits.');
      }
      default:
        throw new Error(`Unsupported Codex command: /${name}`);
    }
  }

  /**
   * Text plus images in one turn. The app-server takes images as a `url`
   * (verified against codex-cli 0.154.0 - a bare `path` is rejected, and
   * the model API rejects `file://`, so bytes go inline as a data URL).
   * Anything without image bytes is skipped.
   */
  async sendWithAttachments(text, attachments, { inputId, clientId = randomUUID(), beforeWrite, numbered } = {}) {
    if (numbered === false) await this.start();
    else await this.prepareSend();
    const policy = this.#policy();
    const input = text ? [{ type: 'text', text, text_elements: [] }] : [];
    // Labelled in order, so "[Image #2]" in the message names this one.
    let n = 0;
    for (const a of attachments ?? []) {
      if (!String(a?.mime ?? '').startsWith('image/') || !a?.data) continue;
      input.push({ type: 'text', text: `[Image #${++n}]`, text_elements: [] });
      input.push({ type: 'image', url: `data:${a.mime};base64,${a.data}` });
    }
    if (!input.length) return this.send('(empty message)', { inputId, clientId, beforeWrite, numbered });
    const params = {
      threadId: this.threadId,
      input,
      clientUserMessageId: clientId,
      approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer,
      sandboxPolicy: policy.sandboxPolicy,
      ...(this.model ? { model: this.model } : {}),
      ...(this.effort ? { effort: this.effort } : {}),
      ...(this.speed ? { serviceTier: this.#tier } : {}),
      summary: THINKING_NOTES,
    };
    const wasWorking = this.status === 'working';
    if (!this.pending.size) this.push('status', { status: 'working' });
    const res = await this.#openTurn('turn/start', params, beforeWrite, numbered);
    if (res.error) {
      this.push('error', { message: res.error.message, kind: 'turn' });
      if (!wasWorking) this.push('status', { status: 'idle' });
      throw Object.assign(new Error(res.error.message), {
        deliveryUncertain: !!res.error.deliveryUncertain, deliveryNotSent: !res.error.deliveryUncertain,
        startRefused: !res.error.deliveryUncertain,
      });
    }
    this.#turnId = res.result.turn.id;
    this.#knownTurns.add(this.#turnId);
    await this.#linkSend(res, text, inputId);
  }

  /**
   * A message handed to the turn already running. app-server's turn/steer
   * injects it without interrupting, so a queued message does not have to
   * wait for the turn it was typed behind. It is the same input blocks a
   * turn/start takes; there is deliberately no status or turn event here -
   * the running turn's stream covers what the message becomes.
   *
   * `now`: the owner wants it read at once. Codex reads a steer only when
   * the tool call in flight returns, so a long command wait would hold it.
   * Then Helm moves the turn on (`#moveOn`); the command keeps running.
   */
  async steer(text, attachments = [], { inputId, clientId, beforeWrite, now = false, legacyEcho = !beforeWrite, agentMessageId } = {}) {
    await this.start();
    // A message sent while the turn is moved on goes to the next one.
    await this.#moving?.catch(() => {});
    if (!this.#turnId) throw Object.assign(new Error('Codex has no active turn to receive this message.'), { deliveryNotSent: true });
    const input = text ? [{ type: 'text', text, text_elements: [] }] : [];
    // Labelled in order, so "[Image #2]" in the message names this one.
    let n = 0;
    for (const a of attachments ?? []) {
      if (!String(a?.mime ?? '').startsWith('image/') || !a?.data) continue;
      input.push({ type: 'text', text: `[Image #${++n}]`, text_elements: [] });
      input.push({ type: 'image', url: `data:${a.mime};base64,${a.data}` });
    }
    if (!input.length) input.push({ type: 'text', text: '(empty message)', text_elements: [] });
    // Recorded before the call: Codex can report using it before it answers.
    const entry = {
      clientId: clientId ?? randomUUID(), inputId, turnId: this.#turnId, input, now, legacyEcho, agentMessageId,
      text: input.filter((b) => b.type === 'text').map((b) => b.text).join('\n'),
    };
    if (now && beforeWrite && !legacyEcho && !this.nativeSocket && !this.monitorOnly && !this.#readSoonTurn) {
      // Move the command first for a numbered send. An unread steer on a
      // lost link could otherwise be written again when the new turn opens.
      entry.write = () => {
        const written = beforeWrite();
        entry.dispatched = true;
        return written;
      };
      this.#steers.push(entry);
      await this.#readSoon(entry.turnId);
      if (entry.dispatched) return;
      const index = this.#steers.indexOf(entry);
      if (index >= 0) this.#steers.splice(index, 1);
      delete entry.write;
      if (!this.#turnId || this.#moveStop || !this.#server) {
        throw Object.assign(new Error('Codex stopped before taking this message.'), { deliveryNotSent: true });
      }
      entry.turnId = this.#turnId;
    }
    const written = beforeWrite?.();
    this.#steers.push(entry);
    const res = await this.#server.call('turn/steer', {
      threadId: this.threadId,
      expectedTurnId: entry.turnId,
      input,
      clientUserMessageId: entry.clientId,
    }, undefined, written);
    if (res.error) {
      const index = this.#steers.indexOf(entry);
      if (index >= 0) this.#steers.splice(index, 1);
      throw Object.assign(new Error(res.error.message), { deliveryNotSent: !res.error.deliveryUncertain, deliveryUncertain: !!res.error.deliveryUncertain });
    }
    entry.queuedByCodex = true;
    this.#discardStoppedSteer(entry);
    if (now && legacyEcho) void this.#readSoon(entry.turnId);
  }

  #discardStoppedSteer(entry) {
    if (!entry.stoppedUnread || !entry.queuedByCodex || entry.echoUnknown) return;
    const index = this.#steers.indexOf(entry);
    if (index < 0) return;
    this.#steers.splice(index, 1);
    this.push('input.discarded', { inputId: entry.inputId, error: 'Codex dropped this message before reading it.' });
  }

  #discardStoppedSteers(turnId) {
    if (this.nativeSocket || this.monitorOnly) return;
    // On the local server, a steer that reached the turn has an echo before
    // the interrupted completion. The steer call can still be answering.
    for (const entry of this.#steers.filter(entry => entry.turnId === turnId && !entry.legacyEcho)) {
      entry.stoppedUnread = true;
      this.#discardStoppedSteer(entry);
    }
  }

  /**
   * Watch a turn while the owner's message in it is unread, and move the
   * turn on: the commands keep running, the rest of the step stops. Only a
   * file edit in progress is waited out.
   */
  async #readSoon(turnId) {
    if (this.#readSoonTurn === turnId || this.nativeSocket || this.monitorOnly) return;
    this.#readSoonTurn = turnId;
    try {
      for (;;) {
        await new Promise((resolve) => setTimeout(resolve, READ_SOON_MS));
        if (this.killed || !this.#server || this.#turnId !== turnId) return;
        if (!this.#steers.some((entry) => entry.now && entry.turnId === turnId)) return;
        this.#moving = this.#moveOn(turnId);
        const moved = await this.#moving.finally(() => { this.#moving = null; });
        if (moved !== 'wait') return;
      }
    } catch (err) {
      this.log(`Could not give Codex the message at once: ${err.message}`);
    } finally {
      if (this.#readSoonTurn === turnId) this.#readSoonTurn = null;
    }
  }

  /**
   * Codex's commands outlive its turn: an interrupt stops the wait, not the
   * command, and the command stays in Codex's background list (measured on
   * codex-cli 0.171.0). So when only such commands hold a turn, Helm stops
   * the turn and starts the next one with the unread messages. Codex drops
   * a steer it did not read when its turn stops, so they are sent again.
   * The chat shows one turn throughout. Returns 'wait' to look again,
   * 'moved', or 'no' when this Codex cannot do it.
   */
  async #moveOn(turnId) {
    this.#moveStop = false;
    if (this.pending.size || this.#opening || this.status !== 'working') return 'wait';
    // The owner asked for a stop (2026-11-20: "interrupt chat and then send
    // message"): thinking, writing and tool calls are cut. A file edit is
    // written in a moment and never cut in half.
    const editing = () => [...this.#items.values()].some((item) => item.kind === 'edit');
    if (editing()) return 'wait';
    const running = [...this.#items].filter(([, item]) => item.kind === 'command').map(([id]) => id);
    const listed = await this.#server.call('thread/backgroundTerminals/list', { threadId: this.threadId }, 10_000);
    if (listed.error || !Array.isArray(listed.result?.data)) return 'no';
    const before = new Map(listed.result.data.map((t) => [t.itemId, t]));
    // A command outside the list would end with the turn.
    if (!running.every((id) => before.has(id))) return 'wait';
    if (this.#turnId !== turnId || this.pending.size || this.#opening || this.status !== 'working'
      || editing() || [...this.#items].some(([id, item]) => item.kind === 'command' && !running.includes(id))
      || !this.#steers.some((entry) => entry.now && entry.turnId === turnId)) return 'wait';
    if (this.#moveStop) return 'no';

    const shown = this.#shownTurns.get(turnId) ?? turnId;
    const server = this.#server;
    const stopped = new Promise((resolve) => this.#movedTurns.set(turnId, resolve));
    this.#movedAway.add(turnId);
    if (this.#movedAway.size > 200) this.#movedAway.delete(this.#movedAway.values().next().value);
    // Nothing between the two turns may read as the chat going idle.
    this.#opening++;
    try {
      const interrupt = await this.#server.call('turn/interrupt', { threadId: this.threadId, turnId });
      if (interrupt.error) {
        this.#movedTurns.delete(turnId);
        this.#movedAway.delete(turnId);
        this.log(`Codex did not stop its step for the message: ${interrupt.error.message}`);
        return 'no';
      }
      let timer;
      const ended = await Promise.race([stopped,
        new Promise((resolve) => { timer = setTimeout(resolve, 10_000, false); })]);
      clearTimeout(timer);
      if (!ended) {
        this.#movedTurns.delete(turnId);
        this.#movedAway.delete(turnId);
        this.log('Codex did not stop its step for the message in 10 s.');
        return 'no';
      }
      // The old turn's checklist would never close; the next turn sends its own.
      if (this.#items.delete(`plan-${turnId}`)) this.push('item.done', { id: `plan-${turnId}`, status: 'ok' });
      if (this.#moveStop) {
        if (ended.status === 'interrupted' && server === this.#server) this.#discardStoppedSteers(turnId);
        this.#turnId = null;
        this.#closedTurns.add(shown);
        this.push('turn.done', { turnId: shown, status: 'interrupted' });
        this.push('status', { status: 'idle' });
        return 'no';
      }
      // What Codex read before it stopped is in the conversation already.
      const remaining = this.#steers.filter((entry) => entry.turnId === turnId);
      const deferred = remaining.filter(entry => entry.write);
      // The live server sends prompt echoes before the interruption. A
      // helper still in its queue is discarded when that turn is stopped.
      // Keep those inputs with the new turn, under the owner's fresh number.
      const helpers = ended.status === 'interrupted' && server === this.#server
        ? remaining.filter(entry => !entry.now && entry.queuedByCodex && !entry.echoUnknown) : [];
      const unread = deferred.length ? [...deferred, ...helpers] : remaining;
      for (const entry of remaining) if (!unread.includes(entry)) {
        this.push('input.unconfirmed', { inputId: entry.inputId });
      }
      const after = await this.#server.call('thread/backgroundTerminals/list', { threadId: this.threadId }, 10_000);
      const still = new Map((after.result?.data ?? []).map((t) => [t.itemId, t]));
      const note = this.#moveNote(running.map((id) => before.get(id)), still);
      const [first, ...rest] = unread;
      for (const entry of rest) entry.joined = first.clientId;
      const policy = this.#policy();
      const params = {
        threadId: this.threadId,
        input: unread.flatMap((entry) => entry.input),
        ...(first ? { clientUserMessageId: first.clientId } : {}),
        additionalContext: { helm: { kind: 'application', value: note } },
        approvalPolicy: policy.approvalPolicy, approvalsReviewer: policy.approvalsReviewer,
        sandboxPolicy: policy.sandboxPolicy,
        ...(this.model ? { model: this.model } : {}),
        ...(this.effort ? { effort: this.effort } : {}),
        ...(this.speed ? { serviceTier: this.#tier } : {}),
        summary: THINKING_NOTES,
      };
      let res = await this.#callThread('turn/start', params, () => {
        const writes = unread.map(entry => entry.write?.()).filter(fn => typeof fn === 'function');
        if (writes.length) return error => { for (const written of writes) written(error); };
      });
      // An older Codex can refuse the note; the message matters more.
      if (res.error && /additionalContext|unknown field/i.test(res.error.message)) {
        delete params.additionalContext;
        res = await this.#callThread('turn/start', params);
      }
      if (res.error) {
        // The step stopped and nothing took its place: say so, as a Stop would.
        for (const entry of unread) {
          if (this.#steers.includes(entry)) this.#steers.splice(this.#steers.indexOf(entry), 1);
          this.push('input.failed', { text: entry.text, inputId: entry.inputId, error: `Codex did not take this message: ${res.error.message}` });
        }
        this.#turnId = null;
        this.#closedTurns.add(shown);
        this.push('turn.done', { turnId: shown, status: 'interrupted' });
        this.push('status', { status: this.pending.size ? 'blocked' : 'idle' });
        return 'no';
      }
      const next = res.result.turn.id;
      this.#turnId = next;
      this.#knownTurns.add(next);
      this.#shownTurns.set(next, shown);
      this.push('turn.recover', { turnId: shown, providerTurnId: next });
      for (const entry of unread) {
        entry.turnId = next;
        if (entry.dispatched || helpers.includes(entry)) this.push('input.receipt', { inputId: entry.inputId, turnId: next, complete: true });
      }
      this.log(`codex: moved the turn on so the message is read now; ${still.size} command(s) still run`);
      if (this.#moveStop) void this.interrupt();
      return 'moved';
    } finally {
      this.#opening--;
    }
  }

  /**
   * What Codex learns with the moved turn. Its own record says the owner
   * stopped the turn and the stopped wait's output is gone, so Helm says
   * why, what still runs, and gives back the end of each command's output.
   */
  #moveNote(commands, still) {
    const lines = ["Helm stopped your last step to give you the owner's message at once. The owner did not stop you."];
    for (const command of commands) {
      const output = this.#items.get(command.itemId)?.output ?? '';
      const tail = output.length > MOVE_OUTPUT ? `…${output.slice(-MOVE_OUTPUT)}` : output;
      lines.push(still.has(command.itemId)
        ? `This command still runs as session ${command.processId}: ${command.command}`
        : `This command stopped: ${command.command}`);
      if (tail.trim()) lines.push(`Its last output, from Helm (you may have seen part of it):\n${tail}`);
    }
    lines.push('Do what the message asks first. Then continue your earlier work. To read new output from a command that still runs, call write_stdin with its session ID and empty chars.');
    return lines.join('\n');
  }

  async answer(requestId, decision) {
    if (this.nativeSocket && !this.nativeConnected) await this.start();
    const req = this.pending.get(requestId);
    const raw = this.#requests.get(requestId);
    if (!req || !raw) throw Object.assign(new Error('This request is no longer open.'), { deliveryNotSent: true });
    if (raw.method === 'thread/approveGuardianDeniedAction') {
      if (!['allow', 'deny'].includes(decision.option)) throw new Error('Choose Allow anyway or Keep denied.');
      if (decision.option === 'allow') {
        if (!this.#server) await this.#connectOnly();
        const res = await this.#server.call(raw.method, raw.params);
        if (res.error) throw new Error(`Codex could not allow this step: ${res.error.message}`);
      }
      this.#requests.delete(requestId);
      this.#restored.delete(requestId);
      this.push('permission.resolved', { requestId, decision: decision.option });
      return;
    }
    let result;
    switch (raw.method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval': {
        const available = raw.params.availableDecisions ?? [];
        const amend = available.find((d) => typeof d === 'object' && d.acceptWithExecpolicyAmendment);
        result = decision.option === 'deny' ? { decision: this.nativeSocket && available.includes('cancel') && !available.includes('decline') ? 'cancel' : 'decline' }
          : decision.option === 'always' ? { decision: amend ?? 'acceptForSession' }
          : { decision: 'accept' };
        break;
      }
      case 'item/permissions/requestApproval':
        result = decision.option === 'deny'
          ? { permissions: {}, scope: 'turn' }
          : { permissions: raw.params.permissions, scope: decision.option === 'always' ? 'session' : 'turn' };
        break;
      case 'item/tool/requestUserInput': {
        const answers = {};
        for (const q of raw.params.questions ?? []) {
          const list = decision.answerLists?.[q.question] ?? decision.answerLists?.[q.id];
          const a = decision.answers?.[q.question] ?? decision.answers?.[q.id];
          if (Array.isArray(list) && list.every(value => typeof value === 'string')) answers[q.id] = { answers: list };
          else if (a != null) answers[q.id] = { answers: String(a).split(',').map((s) => s.trim()).filter(Boolean) };
        }
        result = { answers };
        break;
      }
      case ELICITATION:
        result = decision.option === 'deny' ? { action: 'decline', content: null, _meta: null }
          : { action: 'accept', content: formContent(raw.params, decision), _meta: decision.option === 'always' ? { persist: 'session' } : null };
        break;
      default:
        result = { decision: decision.option === 'deny' ? 'decline' : 'accept' };
    }
    this.#server.respond(raw.id, result);
    this.#requests.delete(requestId);
    this.push('permission.resolved', { requestId, decision: decision.option });
    this.push('status', { status: this.pending.size ? 'blocked' : 'working' });
  }

  async interrupt({ background = false } = {}) {
    for (const stop of this.#openingStops) stop();
    if (!this.#server) return;
    // A Stop while Helm moves the turn on for a message ends it there.
    if (this.#moving) this.#moveStop = true;
    const stops = [];
    if (this.#turnId) {
      this.#interrupting = true;
      stops.push(this.#server.call('turn/interrupt', { threadId: this.threadId, turnId: this.#turnId }));
    }
    // An older Codex without this call still stops the reply.
    if (background && this.threadId) {
      stops.push(this.#server.call('thread/backgroundTerminals/clean', { threadId: this.threadId }).catch(() => {}));
    }
    await Promise.all(stops);
  }

  async setModel(model) { this.model = model || null; }
  async setMode(id) { this.mode = id; }
  /** Rides `turn/start`, so the next message uses it; nothing to restart. */
  async setEffort(effort) { this.effort = effort || null; }

  /**
   * codex's service tier - what the TUI calls /fast. Also per-turn, and Codex
   * keeps the last one in the saved chat: only a null takes it back to normal.
   */
  async setSpeed(speed) { this.speed = speed || 'default'; }
  get #tier() { return ['normal', 'default'].includes(this.speed) ? null : this.speed; }

  /** The commands still running: a list, false for none, null when Codex cannot say. */
  async #commandsOf(server, threadId, { allowMissing = false } = {}) {
    const work = await server.call('thread/backgroundTerminals/list', { threadId }, 10_000);
    // Unknown is neither evidence of work nor proof it is safe to stop.
    if (allowMissing && work.error && /thread .*not (?:loaded|found)|no rollout|thread .*does not exist/i.test(work.error.message)) return false;
    if (work.error || !Array.isArray(work.result?.data)) return null;
    if (!work.result.data.length && !work.result.nextCursor) return false;
    return work.result.data.map((t) => ({ id: `${threadId}/${t.processId}`, tool: t.itemId, text: t.command }));
  }

  /** Stop one command left running. The reply and all other work go on. */
  async stopCommand(id) {
    const cut = id.lastIndexOf('/');
    const threadId = id.slice(0, cut), processId = id.slice(cut + 1);
    if (!this.#server || (threadId !== this.threadId && !this.#subagentThreads.has(threadId))) throw new Error('Codex is not connected. The command can still run.');
    const result = await this.#server.call('thread/backgroundTerminals/terminate', { threadId, processId }, 15_000);
    if (result.error) {
      throw new Error(result.error.code === -32601 || /unknown (?:variant|method)|experimentalApi/i.test(result.error.message)
        ? 'This Codex version cannot stop one command. Update Codex.' : `Codex did not stop the command: ${result.error.message}`);
    }
    // `terminated: false` is a command that had already ended.
    await this.refreshBackground();
  }

  #backgroundRead;
  async refreshBackground() {
    const server = this.#server, revision = this.#turnStateRevision;
    if (!server || !this.threadId || this.status !== 'idle') return;
    if (this.#backgroundRead?.server === server && this.#backgroundRead.revision === revision) return;
    const read = this.#backgroundRead = { server, revision };
    try {
      // Check the command list, even for a silent process. Ignore an answer
      // from before another turn, a reconnect or a newer check.
      let active = false;
      const commands = [];
      for (const threadId of [this.threadId, ...this.#subagentThreads.keys()]) {
        const result = await this.#commandsOf(server, threadId, { allowMissing: true }).catch(() => null);
        // Repeated idle reports can also change the revision. A new turn
        // either made us busy or started its own read when it finished.
        if (server !== this.#server || read !== this.#backgroundRead || this.status !== 'idle') return;
        if (result) { active = true; commands.push(...result); }
        else if (result === null && !active) active = null;
      }
      if (active !== null) this.emit('background', active, null, commands);
    } finally {
      if (this.#backgroundRead === read) this.#backgroundRead = null;
    }
  }

  /** An idle parent may still own commands or native helpers. */
  async canRelease() {
    if (!this.#server || !this.threadId) return true;
    for (const threadId of [this.threadId, ...this.#subagentThreads.keys()]) {
      const state = await this.#server.call('thread/read', { threadId, includeTurns: false }, 10_000);
      if (state.result?.thread?.status?.type === 'notLoaded') continue;
      if (state.error) {
        if (threadId !== this.threadId && /not found|no rollout|does not exist/i.test(state.error.message)) continue;
        this.log(`Keep the Codex chat running: ${state.error.message}`); return false;
      }
      if (state.result?.thread?.status?.type !== 'idle') return false;
      const commands = await this.#commandsOf(this.#server, threadId);
      if (commands === null) this.log('Keep the Codex chat running. Codex cannot confirm background work.');
      if (commands !== false) return false;
    }
    return this.status === 'idle' && !this.pending.size;
  }

  async kill() {
    this.killed = true;
    if (!this.#server) return;
    if (this.nativeSocket) {
      if (this.helperFork) {
        await this.interrupt();
        await this.#server.call('thread/unsubscribe', { threadId: this.threadId }).catch(() => {});
      }
      this.#server.detach(this);
      this.#server = null;
      this.push('status', { status: 'exited' });
      return;
    }
    for (const requestId of [...this.pending.keys()]) {
      try { await this.answer(requestId, { option: 'deny' }); } catch { /* gone */ }
    }
    if (this.#turnId && this.status === 'working') {
      try { await this.#server.call('turn/interrupt', { threadId: this.threadId, turnId: this.#turnId }); } catch { /* fine */ }
    }
    if (this.threadId) {
      const reply = await this.#server.call('thread/unsubscribe', { threadId: this.threadId }, 10_000);
      // Old Codex builds may not support this call. Detaching still closes
      // the account process when this was its last chat.
      if (reply.error) this.log(`Could not release the Codex chat: ${reply.error.message}`);
    }
    this.#server.detach(this);
    this.#server = null;
    this.push('status', { status: 'exited' });
  }

  /** Keep a hosted app-server alive while this daemon is being replaced. */
  async suspend() {
    const server = this.#server;
    if (!server) return;
    this.#server = null;
    this.#started = false;
    server.suspend(this);
  }

  // ------------------------------------------------------------- the stream

  onNotification(method, p) {
    this.heartbeat();
    if (REVIEW_NOTIFICATIONS.has(method)) {
      if (p.threadId && p.threadId !== this.threadId && !this.#subagentThreads.has(p.threadId)) return;
      return this.#reviewNotification(method, p);
    }
    if (p.threadId && p.threadId !== this.threadId) {
      // A spawned agent's own thread: its items fold under the spawn card,
      // but its turns, status and usage are not this session's.
      const parentId = this.#subagentThreads.get(p.threadId);
      if (!parentId) return;
      switch (method) {
        case 'turn/started':
          this.push('subagent.status', { id: parentId, status: 'working' });
          this.push('item.update', { id: parentId, agent: { status: 'running' } });
          return;
        case 'turn/completed':
          this.push('subagent.status', { id: parentId, status: p.turn?.status === 'failed' ? 'error' : 'idle' });
          this.push('item.update', { id: parentId, agent: { status: p.turn?.status === 'failed' ? 'errored' : 'completed' } });
          return;
        case 'thread/status/changed': {
          const flags = p.status?.activeFlags ?? [];
          const blocked = flags.includes('waitingOnApproval') || flags.includes('waitingOnUserInput');
          if (blocked || ['active', 'idle', 'notLoaded'].includes(p.status?.type)) {
            this.push('subagent.status', { id: parentId, status: blocked ? 'blocked' : p.status.type === 'active' ? 'working' : 'idle' });
            this.push('item.update', { id: parentId, agent: { status: blocked ? 'blocked' : p.status.type === 'active' ? 'running' : 'completed' } });
          }
          return;
        }
        case 'item/started': return this.#onItemStarted(p.item, this.#turnId, parentId);
        case 'item/completed': return this.#onItemCompleted(p.item);
        case 'item/reasoning/summaryPartAdded':
          if (p.summaryIndex > 0) this.push('item.delta', { id: p.itemId, text: '\n\n' });
          return;
        case 'item/agentMessage/delta':
        case 'item/reasoning/textDelta':
        case 'item/reasoning/summaryTextDelta':
        case 'item/commandExecution/outputDelta':
          if (p.delta) this.push('item.delta', { id: p.itemId, text: p.delta });
          return;
        default: return;
      }
    }
    const continuing = p.turnId ?? p.turn?.id;
    if (this.#continuingTurn && continuing) this.#mapContinuation(continuing);
    switch (method) {
      case 'thread/settings/updated': {
        const settings = p.threadSettings ?? {};
        this.info = { ...this.info, ...settings };
        if (this.nativeSocket) {
          const mode = reportedMode('codex', settings);
          if (mode) { this.mode = mode; this.push('settings', { mode }); }
        }
        return;
      }
      case 'thread/name/updated':
        if (typeof p.threadName === 'string' && p.threadName.trim()) {
          this.push('title', { title: p.threadName.trim() });
        }
        return;
      case 'turn/started':
        this.#turnStateRevision++;
        if (this.#pendingReview && p.turn?.id) this.#shownTurns.set(p.turn.id, this.#pendingReview);
        // A terminal attached to the same server shows its own turns by the
        // message that opened them; for any other the first item tells.
        if (!this.nativeSocket) this.#wake(p.turn?.id);
        this.#turnId = p.turn?.id ?? this.#turnId;
        this.push('status', { status: 'working' });
        return;
      case 'thread/status/changed': {
        const status = p.status;
        if (!status?.type) return;
        this.#turnStateRevision++;
        // An idle report that was in flight while the next turn was being
        // started describes the turn before it.
        if (status.type !== 'active' && this.#opening) return;
        if (status?.type !== 'active') this.#turnId = null;
        const blocked = status?.activeFlags?.some((flag) => flag === 'waitingOnApproval' || flag === 'waitingOnUserInput');
        this.push('status', { status: blocked ? 'blocked' : status?.type === 'active' ? 'working' : 'idle' });
        return;
      }
      case 'item/started': return this.#onItemStarted(p.item, p.turnId);
      case 'item/completed': return this.#onItemCompleted(p.item);
      case 'item/reasoning/summaryPartAdded':
        if (p.summaryIndex > 0) this.push('item.delta', { id: p.itemId, text: '\n\n' });
        return;
      case 'item/commandExecution/outputDelta': {
        // The end of it goes back to Codex if a move stops the wait reading it.
        const known = this.#items.get(p.itemId);
        if (known?.kind === 'command' && p.delta) known.output = ((known.output ?? '') + p.delta).slice(-2 * MOVE_OUTPUT);
        if (p.delta) this.push('item.delta', { id: p.itemId, text: p.delta });
        return;
      }
      case 'item/agentMessage/delta':
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta':
        if (p.delta) this.push('item.delta', { id: p.itemId, text: p.delta });
        return;
      case 'item/fileChange/patchUpdated':
        this.push('item.update', { id: p.itemId, changes: this.#changes(p.changes) });
        return;
      case 'turn/plan/updated':
        this.#plan(p);
        return;
      case 'thread/tokenUsage/updated': {
        this.#usage = p.tokenUsage;
        try { this.#countHelper(p); }
        catch (error) { this.log(`Helm cannot save the usage of this helper: ${error.message}`); }
        // Between replies it only repeats what the chat used before.
        if (!this.#turnId && !this.#opening) this.#paid = p.tokenUsage?.total;
        // The latest call is what the conversation weighs right now.
        const last = p.tokenUsage?.last, full = p.tokenUsage?.modelContextWindow;
        // A chat Helm started summarizes at CODEX_COMPACT_LIMIT, so the ring
        // fills against that. A terminal chat keeps its own limit.
        const window = full > 0 && !this.nativeSocket ? Math.min(full, CODEX_COMPACT_LIMIT) : full;
        const used = last?.totalTokens ?? ((last?.inputTokens ?? 0) + (last?.outputTokens ?? 0));
        // Codex has no "compact at" size to choose here, so no model/full:
        // the app shows the meter without the menu.
        if (used > 0 && window > 0) this.push('context', { used, window });
        // Right after a compaction Codex reports an empty last call: the old
        // size is gone and the new one is known only after the next reply.
        else if (last && window > 0 && p.tokenUsage?.total?.totalTokens > 0) this.push('context', { used: 0, window, compacted: true });
        return;
      }
      case 'turn/completed': {
        this.#turnStateRevision++;
        const t = p.turn ?? {};
        // Stopped by Helm to give a message: the chat's turn goes on, also
        // when this completion is heard again.
        if (t.id && this.#movedAway.has(t.id)) {
          this.#movedTurns.get(t.id)?.(t);
          this.#movedTurns.delete(t.id);
          return;
        }
        const status = t.status === 'interrupted' ? 'interrupted' : t.status === 'failed' ? 'error' : 'ok';
        if (this.#interrupting && status === 'interrupted') this.#discardStoppedSteers(t.id ?? this.#turnId);
        this.#interrupting = false;
        const total = this.#usage?.total;
        const finished = t.id ?? this.#turnId;
        this.#wake(finished);
        // The to-do card has no item of its own to complete; the turn closes it.
        if (this.#items.delete(`plan-${finished}`)) this.push('item.done', { id: `plan-${finished}`, status: 'ok' });
        // The same completion can be heard twice (replayed after a restart,
        // or after the thread was read): the turn is closed once.
        const shown = this.#shownTurns.get(finished) ?? finished;
        if (this.#closedTurns.has(shown) || this.#closedTurns.has(finished)) return;
        if (shown) this.#closedTurns.add(shown);
        if (finished) this.#closedTurns.add(finished);
        if (this.#closedTurns.size > 200) this.#closedTurns.delete(this.#closedTurns.values().next().value);
        // A completion can land after the next turn has started (or while it
        // is being started). It closes its own turn; the newer one is still
        // running, so the session is not idle.
        const superseded = this.#opening > 0 || (!!t.id && !!this.#turnId && this.#turnId !== t.id);
        // A reply with tools makes many model calls: count them all. After a
        // Helm restart in the middle of a reply, its start comes from the log.
        const ended = this.#paid ? null : (this.resumeEvents?.() ?? []).filter((e) => e.type === 'turn.done' && !e.local);
        const paid = this.#paid ?? (ended.length || this.helperFork ? ended.at(-1)?.codexTotal : {});
        const last = usedSince(paid, total) ?? this.#usage?.last;
        if (total) this.#paid = total;
        this.push('turn.done', {
          turnId: shown,
          status,
          codexTotal: total,
          usage: last && { input: last.inputTokens, output: last.outputTokens, cacheRead: last.cachedInputTokens, cacheWrite: last.cacheWriteInputTokens, inputIncludesCache: true },
          durationMs: t.durationMs ?? undefined,
          error: status === 'error' ? (t.error?.message ?? 'turn failed') : undefined,
        });
        this.#shownTurns.delete(finished);
        if (superseded) return;
        this.#turnId = null;
        this.push('status', { status: 'idle' });
        return;
      }
      case 'serverRequest/resolved': {
        const requestId = String(p.requestId);
        if (this.pending.has(requestId)) {
          this.#requests.delete(requestId);
          this.push('permission.resolved', { requestId, decision: 'elsewhere' });
        }
        return;
      }
      case 'error': {
        // "Reconnecting... 2/5" alone hides why: the reason (OpenAI's "high
        // demand", a 503) rides in additionalDetails.
        const message = p.error?.message ?? 'codex error';
        const details = String(p.error?.additionalDetails ?? '').trim();
        this.push('error', { message: details && !message.includes(details) ? `${message} — ${details}` : message,
          kind: p.willRetry ? 'retrying' : 'turn' });
        return;
      }
      default: return;
    }
  }

  #reviewNotification(method, p) {
    if (method === 'guardianWarning') {
      const id = `codex-review-warning-${randomUUID()}`;
      this.push('item.start', { id, turnId: this.#shownTurns.get(this.#turnId) ?? this.#turnId, kind: 'tool', name: 'codexReview', input: { action: 'Check the review warning', reviewStatus: 'warning' } });
      this.push('item.done', { id, status: 'error', output: p.message });
      return;
    }
    if (!p.reviewId || !p.review || !p.action) return;
    const id = `codex-review-${p.threadId}-${p.reviewId}`;
    this.#completedReviews ??= new Set((this.resumeEvents?.() ?? []).filter((e) => e.type === 'item.done' && e.id?.startsWith('codex-review-')).map((e) => e.id));
    if (this.#completedReviews.has(id)) return;
    const parentId = p.threadId !== this.threadId ? this.#subagentThreads.get(p.threadId) : undefined;
    const own = parentId ? this.#turnId : p.turnId;
    if (!parentId) this.#wake(own);
    const action = reviewAction(p.action);
    if (!this.#items.has(id)) {
      this.#items.set(id, { kind: 'tool' });
      this.push('item.start', { id, turnId: this.#shownTurns.get(own) ?? own, parentId,
        kind: 'tool', name: 'codexReview', input: { action, reviewStatus: p.review.status } });
    } else this.push('item.update', { id, input: { action, reviewStatus: p.review.status } });
    if (method.endsWith('/started')) return;
    this.#completedReviews.add(id);
    this.#items.delete(id);
    this.push('item.done', { id, status: p.review.status === 'approved' ? 'ok' : 'error', output: p.review.rationale ?? '' });
    const requestId = id;
    if (p.review.status !== 'denied' || this.pending.has(requestId)) return;
    // This is an optional retry grant. Codex has already denied the action;
    // do not interrupt or change the state of its current turn.
    const params = { threadId: p.threadId, event: guardianEvent(p) };
    this.#requests.set(requestId, { method: 'thread/approveGuardianDeniedAction', params });
    this.push('permission.request', { requestId, itemId: id, parentId, kind: 'tool',
      title: 'Codex denied this step', detail: action,
      reason: p.review.rationale || 'Codex did not approve this step.',
      options: [{ id: 'deny', role: 'deny', label: 'Keep denied' }, { id: 'allow', role: 'allow', label: 'Allow anyway' }],
      defaultTo: 'deny', allowEdit: false,
      codex: { method: 'thread/approveGuardianDeniedAction', params } });
  }

  /** A full read also names the banked resets, which the Usage screen keeps. */
  #tookLimits(live) {
    if (live.rateLimits || live.rateLimitResetCredits) {
      this.push('limits', { ...(live.rateLimits ? { codex: live.rateLimits } : {}), ...(live.rateLimitResetCredits ? { codexResets: live.rateLimitResetCredits } : {}) });
    }
  }

  onRateLimits(rateLimits) {
    if (rateLimits) {
      // A rolling update is sparse - nulls in it do not clear what the last
      // account/rateLimits/read said - so it merges into the snapshot helm
      // holds rather than replacing it.
      const sparse = Object.fromEntries(Object.entries(rateLimits).filter(([, v]) => v != null));
      const prev = this.#rateLimits ?? {};
      const key = sparse.limitId;
      this.#rateLimits = {
        ...prev,
        rateLimits: { ...(prev.rateLimits ?? {}), ...sparse },
        ...(key && prev.rateLimitsByLimitId?.[key]
          ? { rateLimitsByLimitId: { ...prev.rateLimitsByLimitId, [key]: { ...prev.rateLimitsByLimitId[key], ...sparse } } }
          : {}),
      };
    }
    this.push('limits', { codex: rateLimits });
  }

  #changes(changes) {
    return (changes ?? []).map((c) => ({ path: c.path, kind: c.kind?.type ?? 'update', diff: clip(c.diff, MAX_DIFF) }));
  }

  /**
   * A Codex turn nobody here asked for - a background command finishing, a
   * goal carrying on - is a turn of its own, shown as `wake-<id>`. Folded into
   * the turn before it, each one closed that turn again and a delegated task
   * reported "finished" once per wake-up.
   */
  #wake(codexTurn) {
    if (!codexTurn || this.#knownTurns.has(codexTurn) || this.#shownTurns.has(codexTurn)
      || this.#nativeTurnStarts.has(codexTurn) || this.#opening > 0) return;
    this.#knownTurns.add(codexTurn);
    if (Date.now() < this.#compactUntil) { this.#compactUntil = 0; return; }
    // Seen before a restart: the log already shows it, under either id.
    const shown = `wake-${codexTurn}`;
    const log = this.resumeEvents?.() ?? [];
    if (log.some((e) => e.type === 'turn.start' && e.turnId === codexTurn)) return;
    this.#shownTurns.set(codexTurn, shown);
    if (log.some((e) => e.type === 'turn.start' && e.turnId === shown)) return;
    this.push('turn.start', { turnId: shown, text: '', wake: true });
  }

  /**
   * Codex's to-do list, as one card that updates in place. It is written the
   * way the ACP drivers write theirs, so the app draws both as one checklist.
   */
  #plan(p) {
    const own = p.turnId ?? this.#turnId;
    if (!own || !Array.isArray(p.plan)) return;
    const turnId = this.#shownTurns.get(own) ?? own;
    const id = `plan-${own}`;
    const text = p.plan
      .map((s) => `${s.status === 'completed' ? '☑' : s.status === 'inProgress' ? '▸' : '☐'} ${s.step}`)
      .join('\n');
    if (!this.#items.has(id)) {
      this.#items.set(id, { kind: 'tool' });
      this.push('item.start', { id, turnId, kind: 'tool', name: 'plan' });
    }
    this.push('item.update', { id, output: clip(text, 8000) });
  }

  #onItemStarted(item, turnId, parentId) {
    if (item?.type === 'subAgentActivity') return this.#agentActivity(item, turnId, parentId);
    if (!item) return;
    if (parentId) {
      const step = childStep(item);
      if (step) this.push('item.update', { id: parentId, agent: { lastTool: step } });
    }
    // Work in a turn nobody here asked for is a wake-up. A terminal's own
    // message opens its turn below, with that message as its text.
    if (!parentId && !(this.nativeSocket && item.type === 'userMessage')) this.#wake(turnId ?? this.#turnId);
    const own = turnId ?? this.#turnId;
    const base = { id: item.id, turnId: this.#shownTurns.get(own) ?? own, parentId };
    switch (item.type) {
      // Codex records a steered message when it uses it: after the step in
      // flight, before the next. That is where it joins the conversation.
      case 'userMessage': {
        if (parentId) return;
        const text = (item.content ?? []).filter((b) => b?.type === 'text').map((b) => b.text).join('\n');
        // A native prompt can use the same words as a Helm send.
        const clientId = item.clientId ?? item.clientUserMessageId;
        const agentMessageId = /^\[Helm agent message ([a-f0-9]{32})\]/m.exec(text)?.[1];
        const i = this.#steers.findIndex(entry => clientId != null ? entry.clientId === clientId : entry.turnId === own
          && (agentMessageId && entry.agentMessageId === agentMessageId || entry.legacyEcho && entry.text === text));
        if (i < 0) {
          if (clientId == null) for (const entry of this.#steers) {
            if (entry.turnId === own && !entry.legacyEcho) entry.echoUnknown = true;
          }
          if (this.nativeSocket && !this.helperFork && base.turnId && !this.#nativeTurnStarts.has(base.turnId)) {
            this.#nativeTurnStarts.add(base.turnId);
            this.push('turn.start', { turnId: base.turnId, text, clientId });
          } else if (clientId != null) this.push('input.observed', { clientId, turnId: base.turnId });
          return;
        }
        const [entry] = this.#steers.splice(i, 1);
        const together = this.#steers.some((e) => e.joined === entry.clientId);
        this.push('input.consumed', { text: together ? entry.text : text, inputId: entry.inputId });
        // Messages sent again together after a move are read together.
        for (let j; (j = this.#steers.findIndex((e) => e.joined === entry.clientId)) >= 0;) {
          const [joined] = this.#steers.splice(j, 1);
          this.push('input.consumed', { text: joined.text, inputId: joined.inputId });
        }
        return;
      }
      // One agent spawning another (spawn_agent | send_input | resume_agent
      // | wait | close_agent). The card is the child; what it does arrives on
      // the child's own threadId, which we alias back to here.
      case 'collabAgentToolCall':
      case 'collabToolCall': {
        this.#items.set(item.id, { kind: 'subagent' });
        this.push('item.start', {
          ...base, kind: 'subagent',
          name: item.tool ?? item.type,
          input: item.prompt || item.model ? { prompt: item.prompt, model: item.model } : undefined,
          agent: { status: 'running' },
        });
        this.#trackAgents(item);
        return;
      }
      case 'agentMessage':
        this.#items.set(item.id, { kind: 'text' });
        this.push('item.start', { ...base, kind: 'text' });
        return;
      case 'reasoning':
        this.#items.set(item.id, { kind: 'thinking' });
        this.push('item.start', { ...base, kind: 'thinking' });
        return;
      case 'commandExecution': {
        const command = wholeCommand(item.command);
        this.#items.set(item.id, { kind: 'command', command });
        // What Codex itself says the command does (read / search / listFiles),
        // so the chat can say "Read app.ts" instead of a raw shell line.
        const actions = (item.commandActions ?? []).filter((a) => a?.type).slice(0, 8)
          .map((a) => ({ type: a.type, name: a.name, path: a.path, query: a.query }));
        this.push('item.start', { ...base, kind: 'command', command, cwd: item.cwd, ...(actions.length ? { actions } : {}) });
        return;
      }
      case 'fileChange': {
        const changes = this.#changes(item.changes);
        this.#items.set(item.id, { kind: 'edit', changes });
        this.push('item.start', { ...base, kind: 'edit', changes });
        return;
      }
      // Codex's own compaction, whether it chose to or helm asked.
      case 'contextCompaction':
        this.#items.set(item.id, { kind: 'tool' });
        this.push('item.start', { ...base, kind: 'tool', name: 'compact', input: {} });
        return;
      default:
        this.#items.set(item.id, { kind: 'tool' });
        this.push('item.start', { ...base, kind: 'tool', name: item.type, input: item.arguments ?? item.input ?? undefined });
    }
  }

  #onItemCompleted(item) {
    if (item?.type === 'subAgentActivity') return this.#agentActivity(item);
    if (!item || item.type === 'userMessage') return;
    const known = this.#items.get(item.id);
    if (!known) {
      // A resumed or summarised item we never saw start: show it whole.
      this.#onItemStarted(item);
      if (item.type === 'agentMessage' && item.text) this.push('item.delta', { id: item.id, text: item.text });
      const notes = item.type === 'reasoning' && Array.isArray(item.summary) ? item.summary.filter((t) => typeof t === 'string' && t).join('\n\n') : '';
      if (notes) this.push('item.delta', { id: item.id, text: notes });
    }
    const status = item.status === 'failed' ? 'error' : item.status === 'declined' ? 'declined' : 'ok';
    switch (item.type) {
      case 'commandExecution':
        this.push('item.done', { id: item.id, status, output: clip(item.aggregatedOutput ?? ''), exitCode: item.exitCode ?? undefined });
        break;
      case 'fileChange':
        this.push('item.done', { id: item.id, status, changes: this.#changes(item.changes) });
        break;
      case 'collabAgentToolCall':
      case 'collabToolCall': {
        this.#trackAgents(item);
        const states = Object.values(item.agentsStates ?? {});
        const summary = states.map((s) => s?.message).filter(Boolean).join('\n');
        this.push('item.update', { id: item.id, agent: { status: states.some(s => ['running', 'pendingInit'].includes(s?.status)) ? 'running' : item.status ?? 'completed', summary: summary || undefined } });
        this.push('item.done', { id: item.id, status, output: clip(summary) || undefined });
        break;
      }
      default:
        this.push('item.done', { id: item.id, status: 'ok' });
    }
    this.#items.delete(item.id);
  }

  // A spawn may report its child only on completion, in either field.
  // A wait can name several children. Never guess which spawn owns one.
  *#agentStates(item) {
    const spawn = /spawn/i.test(item.tool ?? '');
    const states = item.agentsStates ?? {};
    const ids = new Set(Object.keys(states));
    if (spawn && item.status !== 'failed') {
      for (const id of item.receiverThreadIds ?? []) ids.add(id);
    }
    for (const id of ids) {
      if (!id || id === this.threadId || id === item.senderThreadId) continue;
      const known = this.#subagentThreads.get(id);
      const card = known ?? (spawn ? item.id : null);
      if (!card) continue;
      if (!known) {
        this.#subagentThreads.set(id, card);
        this.#server?.alias(id, this);
      }
      if (states[id] || !known) yield [id, card, states[id] ?? { status: 'pendingInit' }];
    }
  }

  #trackAgents(item) {
    for (const [threadId, card, state] of this.#agentStates(item)) {
      const status = ['pendingInit', 'running'].includes(state?.status) ? 'working'
        : ['completed', 'shutdown', 'notFound'].includes(state?.status) ? 'idle'
          : state?.status === 'errored' ? 'error' : null;
      if (!status) continue;
      this.push('subagent.status', { id: card, status });
      this.push('item.update', { id: card, agent: { id: threadId, status: state.status, summary: state.message ?? undefined } });
    }
  }

  /** v2 reports the child's life, rather than a spawn tool's running state. */
  #agentActivity(item, turnId, parentId) {
    const threadId = item.agentThreadId;
    if (!threadId || threadId === this.threadId || !['started', 'interacted', 'interrupted', 'completed'].includes(item.kind)) return;
    const finished = ['completed', 'interrupted'].includes(item.kind);
    const status = item.kind === 'interrupted' ? 'shutdown' : finished ? 'completed' : 'running';
    let card = this.#subagentThreads.get(threadId);
    if (!card && finished) return;
    if (!finished && !parentId && turnId) this.#wake(turnId);
    if (!card) {
      card = item.id;
      this.#subagentThreads.set(threadId, card);
      this.#server?.alias(threadId, this);
      this.#items.set(card, { kind: 'subagent' });
      this.push('item.start', { id: card, turnId: turnId ?? this.#turnId, parentId, kind: 'subagent', name: 'spawn_agent',
        input: { description: item.agentPath, model: item.model }, agent: { id: threadId, status } });
    }
    this.push('subagent.status', { id: card, status: finished ? 'idle' : 'working' });
    this.push('item.update', { id: card, agent: { id: threadId, status } });
    if (!finished) this.#items.set(card, { kind: 'subagent' });
    if (finished && this.#items.has(card)) {
      this.push('item.done', { id: card, status: item.kind === 'interrupted' ? 'interrupted' : 'ok' });
      this.#items.delete(card);
    }
  }

  async #restoreAgents(turns) {
    const active = new Map();
    const savedActive = new Set();
    for (const e of this.resumeEvents?.() ?? []) {
      if (e.type === 'subagent.status') {
        if (['working', 'blocked'].includes(e.status)) savedActive.add(e.id);
        else savedActive.delete(e.id);
      }
      if (e.type === 'item.update' && e.agent) {
        if (e.agent.id === this.threadId) {
          if (savedActive.has(e.id)) this.push('subagent.status', { id: e.id, status: 'idle' });
          savedActive.delete(e.id);
          continue;
        }
        if (e.agent.id) {
          this.#subagentThreads.set(e.agent.id, e.id);
          this.#server?.alias(e.agent.id, this);
        }
        const id = e.agent.id ?? [...this.#subagentThreads].find(([, card]) => card === e.id)?.[0];
        if (id && e.agent.status) active.set(id, ['running', 'pendingInit', 'blocked'].includes(e.agent.status));
      }
    }
    for (const turn of turns ?? []) for (const item of turn.items ?? []) {
      if (item.type === 'subAgentActivity' && item.agentThreadId) {
        const id = item.agentThreadId;
        if (id === this.threadId) continue;
        const running = ['started', 'interacted'].includes(item.kind);
        if (!running && !this.#subagentThreads.has(id)) continue;
        this.#subagentThreads.set(id, this.#subagentThreads.get(id) ?? item.id);
        this.#server?.alias(id, this);
        active.set(id, running);
        continue;
      }
      if (!['collabAgentToolCall', 'collabToolCall'].includes(item.type)) continue;
      for (const [id, , state] of this.#agentStates(item)) {
        active.set(id, ['running', 'pendingInit'].includes(state?.status));
      }
    }
    // Restore current work together, never replay historical transitions that
    // could make an old failed helper need attention or return a result early.
    for (const [id, running] of active) if (running) this.push('subagent.status', { id: this.#subagentThreads.get(id), status: 'working' });
    for (const [id, running] of active) if (!running && savedActive.has(this.#subagentThreads.get(id))) this.push('subagent.status', { id: this.#subagentThreads.get(id), status: 'idle' });
    await Promise.all([...active].filter(([, running]) => running).map(async ([id]) => {
      const read = await this.#server.call('thread/read', { threadId: id, includeTurns: false }, 3000).catch(() => null);
      if (read?.result?.thread?.status) this.onNotification('thread/status/changed', { threadId: id, status: read.result.thread.status });
    }));
  }

  onServerRequest(m) {
    this.heartbeat();
    const requestId = String(m.id);
    const p = m.params ?? {};
    if (this.nativeSocket && p.turnId) this.#turnId = p.turnId;
    this.#requests.set(requestId, { id: m.id, method: m.method, params: p });
    const saved = this.pending.get(requestId);
    if (saved) {
      this.#restored.delete(requestId);
      // The card the log already shows for this very request.
      // A card saved by an older Helm can hold only a part of the command.
      const part = m.method === 'item/commandExecution/requestApproval' && p.command && saved.detail !== wholeCommand(p.command)
        || m.method === ELICITATION && JSON.stringify(saved.codex?.params) !== JSON.stringify(savedParams(p));
      if (savedRequest(saved).method === m.method && saved.itemId === p.itemId && !part) {
        if (p.isBlocking !== false) this.push('status', { status: 'blocked' });
        return;
      }
      // A new server reuses ids; the old question died with the old one.
      this.push('permission.resolved', { requestId, decision: 'cancelled' });
    }
    const known = this.#items.get(p.itemId) ?? {};
    let kind, title, detail, questions, tool = m.method.split('/')[1], reason = p.reason ?? undefined;
    const options = [{ id: 'allow', role: 'allow', label: 'Allow' }];
    const available = p.availableDecisions ?? [];
    const amend = available.find((d) => typeof d === 'object' && d.acceptWithExecpolicyAmendment);

    switch (m.method) {
      case 'item/commandExecution/requestApproval':
        kind = 'command';
        title = p.kind === 'writeStdin' ? 'Send input to a running command'
          : p.networkApprovalContext?.host ? `Connect to ${p.networkApprovalContext.host}` : 'Run a command';
        if (p.additionalPermissions) reason = [reason, `Extra access: ${JSON.stringify(p.additionalPermissions)}`].filter(Boolean).join(' · ');
        detail = wholeCommand(p.command) || known.command || 'Codex did not say which command.';
        if (amend) options.push({ id: 'always', role: 'allow-always', label: `Always allow ${amend.acceptWithExecpolicyAmendment.execpolicy_amendment?.[0] ?? 'this'}` });
        else if (available.includes('acceptForSession')) options.push({ id: 'always', role: 'allow-always', label: 'Allow for this session' });
        break;
      case 'item/fileChange/requestApproval':
        kind = 'edit';
        title = `Change ${known.changes?.length === 1 ? known.changes[0].path.split('/').pop() : `${known.changes?.length ?? ''} files`.trim()}`;
        detail = { changes: known.changes ?? [] };
        options.push({ id: 'always', role: 'allow-always', label: 'Allow edits this session' });
        break;
      case 'item/permissions/requestApproval':
        kind = 'tool';
        title = 'Codex wants more access';
        detail = clip(JSON.stringify({ reason: p.reason, permissions: p.permissions }, null, 2), 4000);
        options.push({ id: 'always', role: 'allow-always', label: 'Allow for this session' });
        break;
      case 'item/tool/requestUserInput':
        kind = 'question';
        title = 'Codex has a question';
        options.length = 0;
        questions = (p.questions ?? []).map((q) => ({
          question: q.question, header: q.header, id: q.id, secret: !!q.isSecret, multiSelect: false,
          options: (q.options ?? []).map((o) => ({ label: o.label ?? String(o), description: o.description })),
        }));
        break;
      case ELICITATION: {
        // Codex asks before it uses a connected tool, or the tool's server
        // asks the owner something itself: a form, or a page to open.
        const server = tool = p.serverName;
        const name = p._meta?.codex_approval_kind === 'mcp_tool_call' && p._meta.tool_name;
        const fields = name ? [] : formFields(p);
        if (fields.length) {
          kind = 'question';
          title = `${server} asks`;
          options.length = 0;
          options.push({ id: 'deny', role: 'deny', label: 'Decline' });
          questions = fields.map((f) => ({ question: f.question, id: f.id, multiSelect: f.field.type === 'array',
            options: [...f.choices.map((c) => ({ label: c.label })), ...(f.optional ? [{ label: SKIP }] : [])] }));
          break;
        }
        kind = 'tool';
        if (name) {
          title = `Use ${name} from ${server}`;
          reason = p._meta.tool_description || undefined;
          const input = p._meta.tool_params;
          detail = input && Object.keys(input).length ? clip(JSON.stringify(input, null, 2), 4000) : undefined;
          if (savedParams(p).persist) options.push({ id: 'always', role: 'allow-always', label: 'Allow for this session' });
        } else {
          title = p.url ? `${server} asks you to open a page` : `${server} asks`;
          detail = [p.message, p.url].filter(Boolean).join('\n');
          if (p.url) options[0].label = 'I opened the page';
        }
        break;
      }
      default:
        kind = 'tool';
        title = m.method;
        detail = clip(JSON.stringify(p, null, 2), 4000);
    }
    if (kind !== 'question') options.push({ id: 'deny', role: 'deny', label: 'Deny' });

    if (p.isBlocking !== false) this.push('status', { status: 'blocked' });
    this.push('permission.request', {
      requestId, itemId: p.itemId, kind, tool, title, detail,
      parentId: p.threadId && p.threadId !== this.threadId ? this.#subagentThreads.get(p.threadId) : undefined,
      reason, questions, options, defaultTo: 'allow', allowEdit: false,
      codex: { id: m.id, method: m.method, params: savedParams(p) },
    });
  }
}
