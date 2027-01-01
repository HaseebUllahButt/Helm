import { MEMORY_STOP } from '../cgroup-scope.js';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { LineBuffer } from '../line-buffer.js';
import { randomUUID } from 'node:crypto';
import { Driver, checkVersion, assertFolder, waitForExit, confirmInputWrite } from './index.js';
import { modeFor, modesFor } from '../modes.js';
import { HELM_DIR } from '../paths.js';
import { isUsageLimit } from '../usage-recovery.js';

/**
 * Agent Client Protocol, headless.
 *
 * `devin acp` and `opencode acp` both speak ACP v1: newline-delimited
 * JSON-RPC over stdio, one process per session. A prompt is a single
 * `session/prompt` call that resolves when the turn ends; while it runs the
 * agent streams `session/update` notifications and stops on
 * `session/request_permission` requests that we answer by id.
 *
 * Everything engine-specific lives in `spec`, set by the subclass:
 *   args()            argv after the binary ('acp', ...)
 *   min               the CLI version this driver was written against; null
 *                     skips the `--version` probe entirely (antigravity's
 *                     PyInstaller bundle unpacks ~1GB to answer it)
 *   acpMode(mode)     a helm mode's value for configId 'mode' (or null)
 *   effortId          configId that carries thinking level ('effort'), if any
 *   effortAtStart     argv already gives the thinking level to a new agent
 *   fallbackCommands  static palette entries for an agent that advertises none
 *   extraCommands     entries appended to whichever list won, for aliases the
 *                     agent never advertises (devin's /usage)
 *   mapPrompt(text)   the wire text for what the owner typed, when a command
 *                     spelling is really an alias for another
 *   localCommand(driver, text)  null, or () => Promise<markdown> for a
 *                     command helm answers itself - devin's /usage reads the
 *                     account quota API, which `devin acp` never exposes
 *   prepare(driver)   async, before spawn: create dirs/write settings the
 *                     binary needs (antigravity's GEMINI_HOME profile)
 *   spawnEnv(driver, merged)  the final child env, when the agent wants the
 *                     inherited environment scrubbed or rewritten
 *   authMethod        string or (driver) => methodId: when session/new and
 *                     session/load both refuse with an auth error, call
 *                     `authenticate` with this id and retry once
 *   onStdoutLine(driver, line)  consume a non-JSON stdout line (antigravity
 *                     prints its OAuth URL outside the protocol)
 *   onExit(driver)    after the process dies: clean up what prepare made
 *   explainError(message)  null, or the words to show instead of a refused
 *                     session/new (vibe's missing sign-in becomes the step
 *                     the owner takes)
 *   applyMode(driver, id, call)  change the mode of the open session, for an
 *                     agent that offers no mode picker over ACP
 *   startKey(driver)  names the start settings the current mode needs. When
 *                     it changes, the agent starts again before the next
 *                     message. '' is a start with nothing added
 *   resumeVerb        the session-resume method to try before 'session/load'
 *   promptWhileBusy   the agent folds a second session/prompt into the run
 *                     already going instead of refusing it (opencode 1's
 *                     loop reads new user messages at its next step); only
 *                     then does `sendDuringTurn` exist for a subclass to use
 *
 * helm's own permission modes may be wider than what the agent's modes
 * express; a mode with `autoAllow` in modes.js is enforced here by answering
 * matching requests itself instead of showing them on the phone.
 *
 * Written against devin 3000.10.21 and opencode 1.18.26, probed live on both.
 */

/** The protocol's error number for "sign in first". */
const AUTH_REQUIRED = -32000;
const MAX_OUTPUT = 32_000;
/** How long a picker change may wait for the agent. Claude's control limit is 15 s too. */
const OPTION_TIMEOUT_MS = 15_000;
const INIT_TIMEOUT_MS = 30_000;
const CANCEL_WAIT_MS = 5_000;
/** A diff here is whole files, so it needs a tighter cap than output does. */
const MAX_DIFF = 8_000;
const clip = (s, n = MAX_OUTPUT) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

// ACP tool kinds -> helm item kinds.
const KIND = { execute: 'command', edit: 'edit', delete: 'edit', move: 'edit' };

// ACP has no subagent tool kind. The spawn arrives as a tool call named for
// it - devin's is `run_subagent`, opencode's `task` - and what the child then
// runs is marked `cognition.ai/subagent_context` in _meta; those items nest
// under the spawn card, they are not cards themselves.
const SUBAGENT_TOOL = /subagent|spawn.?agent|^task$/i;

/**
 * The token counts of a reply, with no token in two of them. The tools count
 * in two ways: OpenCode gives cached and thinking tokens apart, Devin gives
 * them again inside the input and the output. The total says which one it is.
 */
export function tokensOf(u) {
  const { inputTokens: input = 0, outputTokens: output = 0, totalTokens: total = Infinity } = u;
  const cacheRead = u.cachedReadTokens ?? 0, cacheWrite = u.cachedWriteTokens ?? 0, thought = u.thoughtTokens ?? 0;
  const cache = cacheRead + cacheWrite;
  const cacheInside = cache > 0 && total < input + output + cache;
  const thoughtInside = thought > 0 && total < input + output + thought + (cacheInside ? 0 : cache);
  return {
    input: cacheInside ? Math.max(0, input - cache) : input,
    output: output + (thoughtInside ? 0 : thought),
    cacheRead: u.cachedReadTokens, cacheWrite: u.cachedWriteTokens,
  };
}

/** A turn this driver opened, as opposed to one of helm's own queue tickets. */
const isDriverTurn = (turnId) => String(turnId).startsWith('turn-');

/** The agent says the saved session does not exist (ACP "resource not found", or its own words). */
const sessionGone = (error) => error?.code === -32002
  || /\b(session|chat|conversation)\b.*\b(not found|does not exist|no longer exists|unknown|missing)\b|\bno such (session|chat)\b/i.test(error?.message ?? '');

export class AcpDriver extends Driver {
  get confirmsInputWrites() { return true; }
  /**
   * The agent's stdio, whether the process is our own child or one the
   * terminal host kept alive across a restart: { write, end, kill, onData,
   * onExit, detach }. Same calls either way - the socket hop is the only
   * difference, and it is invisible to the protocol.
   */
  #pipe = null;
  /** The start in flight, so concurrent callers share it. */
  #starting = null;
  /** Gives up the start in flight, for Stop. */
  #stopStart = null;
  /** The stop of an agent that did not have this chat; the next start waits for it. */
  #closing = null;
  #restarting = false;
  /** spec.startKey when this agent started; null when an older Helm can have started it without. */
  #startedWith = null;
  /** This agent was started by an earlier Helm. */
  #adopted = false;
  /** True when the process lives on the host rather than under this daemon. */
  #hosted = false;
  #exited = null;
  #seq = 0;
  /** Per-instance namespace. A late answer meant for the driver that died
   *  cannot resolve a call this one made, and an item here never gets the
   *  id of one that the last Helm showed in the same reply. */
  #tag = randomUUID().slice(0, 4);
  /** request id -> resolve, for calls we sent */
  #calls = new Map();
  /** permission requestId -> { id, options } */
  #requests = new Map();
  /** toolCallId -> { kind, command, changes, output } */
  #items = new Map();
  /** the most recent subagent card; child tool calls nest under it */
  #lastSub = null;
  /** the streaming text/thinking item, while one is open */
  #stream = null;
  #itemSeq = 0;
  #turnId = null;
  #numberedTurn = false;
  #receivedTurn = null;
  #promptMadeProgress = false;
  #writtenInputs = new Set();
  /**
   * The request id of the open turn's session/prompt. A daemon that adopts
   * the process mid-turn did not make that call, so its response - result
   * or error - is recognised by this id, read back from the turn.start
   * event that carried it.
   */
  #promptId = null;
  /** Prompts sent into the open run (`sendDuringTurn`) that have not answered. */
  #injections = new Set();
  /** The run's own answer, held while an injected prompt is still out. */
  #turnResult = null;
  #interrupting = false;
  #cancelWait = null;
  #cancelDone = null;
  #supportsClose = false;
  /** The chat's total cost as the agent last gave it, and as it was when the last reply ended. */
  #cost = null;
  #paid = null;
  /** Token counts of the open reply, for an agent that gives them for each model call (Devin). */
  #used = null;
  #lastCall = '';
  /** session/load replays the transcript as updates; the log already has it. */
  #loading = false;
  /** latest configOptions the agent advertised (model/mode/effort pickers) */
  #options = [];
  /** Slash commands advertised by the ACP agent for this session. */
  #commands = [];
  /**
   * Helm's own model/mode choices have landed on the session. Until then,
   * the agent's mode/model notifications describe the state it loaded,
   * not a change it made, so mirroring them would overwrite the record's
   * choices before they were ever applied.
   */
  #live = false;
  /**
   * Whether this agent said it can take images in a prompt. ACP agents
   * differ - opencode's answer follows the provider behind the model, Devin
   * answers for itself - so it is read from what the agent advertised at
   * `initialize` rather than guessed from the engine's name. Null until it
   * has answered: a "no" sent while the agent is still starting stuck in
   * the composer and refused images the agent would have taken.
   */
  #imagePrompts = null;

  constructor(spec, opts) {
    super({ engine: spec.engine, ...opts });
    this.spec = spec;
  }

  get args() { return [...this.spec.args(this), ...this.profileArgs]; }

  /** The pickers the agent reported, for the app's model/effort sheets.
   *  Null until any have arrived - an empty answer is "not asked yet",
   *  not "the agent takes nothing". */
  catalog() {
    if (!this.#options.length) return null;
    const by = (id) => this.#options.find((o) => o.id === id);
    const model = by('model'), effort = this.spec.effortId && by(this.spec.effortId);
    return {
      models: (model?.options ?? []).map((o) => o.value).filter(Boolean),
      labels: Object.fromEntries((model?.options ?? []).map((o) => [o.value, o.name]).filter(([k, v]) => k && v)),
      efforts: (effort?.options ?? []).map((o) => o.value).filter(Boolean),
      effort: effort?.currentValue ?? null,
      current: model?.currentValue ?? null,
    };
  }

  async availableCommands() {
    await this.start();
    // What the agent advertised always wins; the spec's static list is the
    // fallback for one that never sent available_commands_update, so the
    // palette is not left with only helm's own actions. The spec's extra
    // commands join either way - an alias like devin's /usage is missing
    // from the advertised list by definition, so it cannot wait for the
    // fallback to be the one that runs.
    const base = this.#commands.length ? this.#commands : (this.spec.fallbackCommands ?? []);
    const extra = (this.spec.extraCommands ?? []).filter((c) => c?.name && !base.some((x) => x.name === c.name));
    return extra.length ? [...base, ...extra] : base;
  }

  /** The env the agent actually gets - scrubbed if the spec says so. */
  #spawnEnv() {
    const merged = { ...process.env, ...this.env };
    return this.spec.spawnEnv ? this.spec.spawnEnv(this, merged) : merged;
  }

  /**
   * One start at a time. The pipe is bound before the handshake finishes,
   * so a second caller - the palette asking for commands while the first
   * message is starting the agent - must wait for the same start rather
   * than see a pipe and prompt a session that does not exist yet.
   */
  async start() {
    if (this.#closing) await this.#closing;
    if (this.#starting) return this.#starting;
    if (this.#pipe) return;
    const stopped = new Promise((_, reject) => { this.#stopStart = reject; });
    this.#starting = Promise.race([this.#start(), stopped]).catch(async (error) => {
      // A refused handshake leaves a live pipe without a usable session.
      // Close that process before another caller can retry from initialize.
      if (this.#pipe) await this.#stopPipe(this.#pipe, this.#exited);
      else this.spec.onStartError?.(this);
      if (this.procId) rmSync(this.#startMark, { force: true });
      throw error;
    }).finally(() => { this.#starting = null; this.#stopStart = null; });
    return this.#starting;
  }

  async #start() {
    const numbered = this.deliveryMode();
    if (!numbered) assertFolder(this);
    if (this.spec.min) void checkVersion(this.engine, this.cmd, this.env, this.spec.min, this.log);
    await this.spec.prepare?.(this);

    // The process may already be running: the terminal host holds agent
    // processes the way it holds ptys, so a daemon restart leaves the
    // conversation standing. Rebind its stream rather than starting over.
    if (this.procId && this.procHost?.hasProc(this.procId)) {
      const pipe = this.procHost.procPipe(this.procId);
      // Unless Helm restarted before that agent had opened this chat: it
      // would refuse every message. Nothing was sent to it, so start again.
      const open = this.openTurn?.() ?? null;
      if (this.spec.canAdopt?.(this) !== false && pipe && (open && isDriverTurn(open) || !existsSync(this.#startMark))) return this.#adoptPipe(pipe);
      if (pipe) {
        this.log(`${this.engine}: the agent had not opened this chat before Helm restarted; starting it again`);
        const exited = new Promise((resolve) => pipe.onExit(resolve));
        pipe.onData(() => {});
        await this.#stopPipe(pipe, exited);
      }
    }

    if (numbered) assertFolder(this);
    await this.spec.checkStart?.(this);
    this.#startedWith = this.spec.startKey?.(this) ?? null;
    let pipe = null;
    if (this.procId && this.procHost) {
      mkdirSync(join(HELM_DIR, 'agent-starts'), { recursive: true });
      writeFileSync(this.#startMark, '');
      this.spec.onBeforeOpen?.(this);
      await this.procHost.openProc(this.procId, {
        cmd: this.cmd, args: this.args, cwd: this.cwd, env: this.#spawnEnv(),
      });
      pipe = this.procHost.procPipe(this.procId);
      if (!pipe) throw new Error('could not attach to the agent process host');
    }
    this.#hosted = !!pipe;
    if (!pipe) {
      const child = spawn(this.cmd, this.args, {
        cwd: this.cwd,
        env: this.#spawnEnv(),
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      pipe = this.#localPipe(child);
    }
    // A fresh agent reports the state it loaded before helm's choices are
    // applied below; that reporting must not pass for a change it made.
    this.#live = false;
    this.#adopted = false;
    this.#options = [];
    this.#commands = [];
    this.#imagePrompts = null;
    this.#bindPipe(pipe);
    if (this.killed) throw new Error(`${this.engine} stopped while starting`);

    // fs and terminal are left unadvertised on purpose: with no client to
    // delegate to, the agent runs its own tools and only stops for
    // permission - which is the one thing a phone is for.
    const init = await this.#timedCall('initialize', {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: { name: 'helm', title: 'Helm', version: '0.1.0' },
    }, INIT_TIMEOUT_MS);
    if (this.killed) throw new Error(`${this.engine} stopped while starting`);
    if (init.error) {
      this.push('error', { message: `${this.engine} initialize failed: ${init.error.message}`, kind: 'init' });
      throw new Error(`${this.engine} initialize failed: ${init.error.message}`);
    }
    this.#imagePrompts = init.result?.agentCapabilities?.promptCapabilities?.image === true;
    this.#supportsClose = !!init.result?.agentCapabilities?.sessionCapabilities?.close;

    // An agent that wants sign-in answers auth_required until a client
    // calls `authenticate` - antigravity is the case today. That refusal
    // can come back from session/load just as well as session/new, so the
    // resume gets the same authenticate-and-retry as the fresh start; the
    // method may run a browser flow while we wait, so this can take minutes.
    let authenticated = false;
    let res = this.engineSessionId ? await this.#load(this.engineSessionId) : null;
    if (res?.error && this.spec.authMethod && this.#needsAuth(res.error)) {
      authenticated = await this.#authenticate();
      if (authenticated) res = await this.#load(this.engineSessionId);
    }
    if (res?.result) {
      this.#takeOptions(res.result);
      this.#takeCommands(res.result);
    } else {
      // A failed resume is not permission to replace the saved chat. The
      // next message must retry that chat, with its history still intact -
      // unless the agent says that chat no longer exists. Then every retry
      // would fail the same way, so the chat goes on in a new session and
      // says so; what was said before stays in Helm.
      if (res?.error && !sessionGone(res.error)) {
        const message = `Helm cannot open the saved ${this.spec.label ?? this.engine} chat. ${res.error.message}`;
        this.push('error', { message, kind: 'init' });
        throw new Error(message);
      }
      if (res?.error) {
        this.log(`${this.engine}: saved chat ${this.engineSessionId} is gone (${res.error.message}); starting a new session`);
        this.push('error', { kind: 'resume', message: `${this.spec.label ?? this.engine} no longer has this chat's earlier session. The chat goes on in a new session. Earlier messages stay here, but the agent does not remember them.` });
      }
      let created = await this.#call('session/new', { cwd: this.cwd, mcpServers: [] });
      if (created.error && this.spec.authMethod && !authenticated && this.#needsAuth(created.error)) {
        authenticated = await this.#authenticate();
        if (authenticated) created = await this.#call('session/new', { cwd: this.cwd, mcpServers: [] });
      }
      if (created.error) {
        const message = this.spec.explainError?.(created.error.message)
          ?? `${this.engine} session/new failed: ${created.error.message}`;
        this.push('error', { message, kind: 'init' });
        throw new Error(message);
      }
      this.engineSessionId = created.result.sessionId;
      this.#paid = 0;
      this.#takeOptions(created.result);
      this.#takeCommands(created.result);
    }

    // The choices made in the app land on the live session. The agent may
    // lack the option entirely (an unknown model, a mode it does not have);
    // a refused set is worth a log line, not a dead session.
    const startupEffort = this.effort;
    const modelOk = this.model
      ? await this.#applyModel(this.model, { preserveEffort: !!startupEffort && !this.spec.effortAtStart })
      : true;
    const mode = this.spec.acpMode(this.mode);
    if (mode) {
      const r = await this.#applyMode(this.mode);
      this.modeUnconfirmed = !!r.error;
      if (r.error) this.#refused('mode', mode, r.error);
      else this.#takeOptions(r.result);
    }
    if (startupEffort && !this.spec.effortAtStart && modelOk !== false) await this.#applyEffort(startupEffort);
    // From here the agent's own switches - its /code, /fast, and the like -
    // are real changes, mirrored into settings by #modeChanged/#optionsChanged.
    this.#live = true;

    const opt = (id) => this.#options.find((o) => o.id === id)?.currentValue;
    this.info = { model: opt('model'), effort: this.spec.effortId ? opt(this.spec.effortId) : null };
    this.emit('init', { ...this.info, mode: this.mode });
    if (this.#hosted) rmSync(this.#startMark, { force: true });
  }

  /** On disk from the start of a hosted agent until this chat is open in it. */
  get #startMark() { return join(HELM_DIR, 'agent-starts', this.procId); }

  async #load(sessionId) {
    this.#loading = true;
    try {
      // Agents disagree on the resume verb: ACP v1 is session/load, Google's
      // antigravity agent answers session/resume. Try the spec's choice,
      // then both, once each.
      const verbs = [this.spec.resumeVerb, 'session/load', 'session/resume']
        .filter((v, i, a) => v && a.indexOf(v) === i);
      let last = null;
      for (const verb of verbs) {
        const res = await this.#call(verb, { sessionId, cwd: this.cwd, mcpServers: [] });
        if (!res.error) return res;
        last = res;
        // Only a missing method calls for a different verb. Auth, invalid
        // parameters and load failures must keep their original error.
        if (res.error.code !== -32601) return res;
      }
      return last;
    } finally {
      this.#loading = false;
    }
  }

  /** True when the refusal is the agent asking for sign-in, not a failure. */
  #needsAuth(error) {
    return !!error && (error.code === AUTH_REQUIRED || /auth|sign.?in/i.test(error.message ?? ''));
  }

  /**
   * Run `authenticate` with the spec's method and report the outcome as an
   * event - the URL itself arrives off-protocol through onStdoutLine while
   * this call is pending, so `authPending` tells that hook it is live.
   */
  async #authenticate() {
    const methodId = typeof this.spec.authMethod === 'function'
      ? this.spec.authMethod(this)
      : this.spec.authMethod;
    if (!methodId) return false;
    this.authPending = true;
    this.push('error', {
      message: `Sign in to ${this.spec.label ?? this.engine} before starting a chat.`,
      kind: 'auth',
    });
    // A message waiting on this start is waiting on the owner now, not on
    // the agent: say "needs you" until the sign-in lands.
    const waiting = this.status === 'working';
    if (waiting) this.push('status', { status: 'blocked' });
    const res = await this.#call('authenticate', { methodId });
    this.authPending = false;
    if (waiting && this.status === 'blocked' && !this.pending.size) this.push('status', { status: 'working' });
    if (res.error) {
      this.push('error', { message: `${this.spec.label ?? this.engine} sign-in failed: ${res.error.message}`, kind: 'auth' });
      return false;
    }
    return true;
  }

  /**
   * The agent said no to a set - a model name its printed catalogue lists
   * but its session picker does not, say. Two things must not happen: the
   * refusal going by silently while the owner believes they switched, and
   * the record claiming the refused value is what is running. So say it in
   * the transcript, and correct the stored choice to what the agent reports
   * it is actually on.
   */
  #refused(configId, value, error) {
    this.log(`${this.engine}: set ${configId}=${value} refused: ${error.message}`);
    const current = this.#options.find((o) => o.id === configId)?.currentValue ?? null;
    this.push('error', {
      // No answer is not a refusal: the change can still land, and a late
      // answer moves the picker then. Do not name a value it stays on.
      message: error.timeout
        ? `${this.spec.label ?? this.engine} did not confirm "${value}" in time. Check the current setting before you try again.`
        : `${this.spec.label ?? this.engine} does not offer "${value}" here - it stays on ${current ?? 'its default'}. (${error.message})`,
      kind: 'settings',
    });
    // No reported value is no news: the caller keeps the last one it had.
    if (configId === 'model' && current != null && current !== this.model) {
      this.model = current;
      this.push('settings', { model: current });
    } else if (configId === this.spec.effortId && current != null && current !== this.effort) {
      this.effort = current;
      this.push('settings', { effort: current });
    } else if (configId === 'mode') {
      const back = modesFor(this.engine).find((m) => this.spec.acpMode(m.id) === current);
      if (back && back.id !== this.mode) {
        this.mode = back.id;
        this.push('settings', { mode: back.id });
      }
    }
    this.#syncInfo();
  }

  /**
   * Merge freshly advertised pickers into the known set - an update may
   * carry the whole picker set or just the one that changed. Returns the
   * entries whose value actually moved: first sight of a picker is its
   * baseline, not a change.
   *
   * ACP has two ways to expose pickers. Current agents answer with
   * `configOptions`; earlier ones - and several third-party harnesses -
   * carry `modes`/`models` blocks on session/new and take set_mode/set_model
   * calls. Fold them into the same option shape, flagged with the verb the
   * wire actually wants, so everything downstream (catalog, setModel,
   * setMode, refusal handling) treats them identically.
   */
  #configOptions(result) {
    const options = Array.isArray(result?.configOptions) ? result.configOptions : [];
    const seen = new Set();
    return options.flatMap((option) => {
      if (!option?.id) return [];
      // Categories describe the picker; ids are agent-defined wire values.
      // Older agents omit categories, so their familiar ids still work.
      const category = option.type == null || option.type === 'select' ? option.category : null;
      const id = category === 'model' || category === 'mode' ? category
        : category === 'thought_level' && this.spec.effortId ? this.spec.effortId : option.id;
      if (seen.has(id)) return [];
      seen.add(id);
      return [{ ...option, id, _configId: option._configId ?? option.id,
        options: (option.options ?? []).flatMap((entry) => Array.isArray(entry?.options) ? entry.options : [entry]),
      }];
    });
  }

  #takeOptions(result) {
    const merged = this.#configOptions(result);
    // Agents that answer with both - devin does - carry modes/models as a
    // legacy mirror of the same pickers. They fill a picker only when
    // configOptions never carried one; overwriting it would silently switch
    // the wire verb to set_mode/set_model.
    const present = (id) =>
      merged.some((o) => o?.id === id) || this.#options.some((o) => o.id === id && !o._legacy);
    if (!present('mode') && Array.isArray(result?.modes?.availableModes)) {
      merged.push({
        id: 'mode',
        currentValue: result.modes.currentModeId,
        options: result.modes.availableModes
          .map((m) => ({ value: m?.id, name: m?.name ?? m?.id }))
          .filter((o) => o.value),
        _legacy: 'session/set_mode',
      });
    }
    if (!present('model') && Array.isArray(result?.models?.availableModels)) {
      merged.push({
        id: 'model',
        currentValue: result.models.currentModelId,
        options: result.models.availableModels
          .map((m) => ({ value: m?.modelId ?? m?.id, name: m?.name ?? m?.modelId ?? m?.id }))
          .filter((o) => o.value),
        _legacy: 'session/set_model',
      });
    }
    if (!merged.length) return [];
    const byId = new Map(this.#options.map((o) => [o.id, o]));
    const changed = [];
    const nextModel = merged.find((o) => o?.id === 'model')?.currentValue;
    const modelChanged = nextModel && nextModel !== byId.get('model')?.currentValue;
    // Effort options describe one model. A switch that does not advertise
    // an effort picker must not inherit the previous model's picker.
    if (modelChanged
        && this.spec.effortId && byId.has(this.spec.effortId)
        && !merged.some((o) => o?.id === this.spec.effortId)) {
      byId.delete(this.spec.effortId);
      changed.push({ id: this.spec.effortId, currentValue: null });
    }
    for (const o of merged) {
      if (!o?.id) continue;
      const known = byId.get(o.id);
      if ((known && o.currentValue !== known.currentValue)
          || (!known && (modelChanged || this.#live) && o.id === this.spec.effortId)) changed.push(o);
      byId.set(o.id, o);
    }
    this.#options = [...byId.values()];
    return changed;
  }

  /**
   * Some agents put the slash-command palette on the session result itself
   * instead of pushing available_commands_update - same fields, same fold.
   */
  #takeCommands(result) {
    const list = result?.availableCommands ?? result?.commands;
    if (!Array.isArray(list)) return;
    this.#onUpdate({ update: { sessionUpdate: 'available_commands_update', availableCommands: list } });
  }

  /**
   * Set a picker value by whichever verb this session advertised.
   *
   * An agent busy with a turn can leave this unanswered. The owner's
   * "saving" then never ended, and each new try added another waiting call.
   * After OPTION_TIMEOUT_MS the call ends unconfirmed, like Claude's own
   * limit; a late answer still moves the pickers to what the agent reports.
   */
  async #setOption(configId, value) {
    const option = this.#options.find((o) => o.id === configId);
    const [method, params] = option?._legacy === 'session/set_mode'
      ? ['session/set_mode', { sessionId: this.engineSessionId, modeId: value }]
      : option?._legacy === 'session/set_model'
        ? ['session/set_model', { sessionId: this.engineSessionId, modelId: value }]
        : ['session/set_config_option', { sessionId: this.engineSessionId, configId: option?._configId ?? configId, value }];
    return this.#timedCall(method, params);
  }

  /** Put one of Helm's modes on the open session. */
  async #applyMode(id) {
    return this.spec.applyMode ? this.spec.applyMode(this, id, (method, params) => this.#timedCall(method, params))
      : this.#setOption('mode', this.spec.acpMode(id));
  }

  /** A settings call that gives up waiting, and still takes a late answer. */
  async #timedCall(method, params, timeoutMs = OPTION_TIMEOUT_MS) {
    const id = this.#nextId();
    const timer = setTimeout(() => {
      const waiting = this.#calls.get(id);
      if (!waiting) return;
      this.#calls.set(id, (late) => { if (late?.result) this.#optionsChanged(late.result); });
      waiting({ error: { message: `no answer in ${timeoutMs / 1000} s`, timeout: true } });
    }, timeoutMs);
    timer.unref?.();
    try { return await this.#call(method, params, id); }
    finally { clearTimeout(timer); }
  }

  #syncInfo() {
    if (!this.info) return;
    const model = this.#options.find((o) => o.id === 'model')?.currentValue;
    const effort = this.spec.effortId ? this.#options.find((o) => o.id === this.spec.effortId)?.currentValue : null;
    this.info = { ...this.info, model: model ?? this.model, effort: effort ?? null };
  }

  async #applyModel(requested, { preserveEffort = false } = {}) {
    const normalized = this.spec.normalizeModel?.(requested, this.catalog()) ?? null;
    const model = normalized?.model ?? requested;
    const resolvedEffort = preserveEffort ? null : (normalized?.effort ?? null);
    const before = this.model;
    this.model = requested || null;
    const cached = this.#options.find((o) => o.id === 'model');
    const cachedValue = cached?.currentValue;
    if (!this.#pipe || !this.engineSessionId || !requested) return;
    if (this.spec.validateOptions && cached?.options?.length && !cached.options.some((o) => o.value === model)) {
      this.refusedModel = requested;
      this.#refused('model', requested, { message: 'not listed for this account' });
      if (this.model === (requested || null)) this.model = before;
      return false;
    }
    const r = await this.#setOption('model', model);
    if (r.error) {
      if (!r.error.timeout) this.refusedModel = requested;
      this.#refused('model', requested, r.error);
      if (this.model === (requested || null)) this.model = before;
      return false;
    }
    const changed = this.#optionsChanged(r.result);
    const responseOption = this.#configOptions(r.result).find((o) => o.id === 'model');
    const responseValue = Object.hasOwn(responseOption ?? {}, 'currentValue')
      ? responseOption.currentValue
      : Object.hasOwn(r.result?.models ?? {}, 'currentModelId') ? r.result.models.currentModelId : undefined;
    const current = this.#options.find((o) => o.id === 'model')?.currentValue;
    const moved = current != null && current !== cachedValue;
    const actual = responseValue ?? (moved ? current : model);
    if (cached && actual !== this.#options.find((o) => o.id === 'model')?.currentValue) {
      const configOptions = [{ ...cached, currentValue: actual }];
      const effort = this.#options.find((o) => o.id === this.spec.effortId);
      if (effort) configOptions.push(effort);
      changed.push(...this.#optionsChanged({ configOptions }));
    }
    this.model = actual;
    this.#syncInfo();
    if (requested !== actual && (!this.#live || (!changed.some((o) => o.id === 'model') && !moved))) {
      this.push('settings', { model: actual });
    }
    const effortSet = resolvedEffort ? await this.#applyEffort(resolvedEffort, true) : true;
    // One name can hold a model and a thinking level. Remember it only when both took.
    this.splitModel = normalized && actual === model && effortSet !== false ? requested : null;
    return true;
  }

  async #applyEffort(effort, forceSettings = false) {
    if (effort && !this.spec.effortId) {
      if (this.#live) this.push('error', { kind: 'settings', message: `${this.spec.label ?? this.engine} has no thinking level that Helm can change.` });
      return false;
    }
    const before = this.effort;
    this.effort = effort || null;
    const cached = this.#options.find((o) => o.id === this.spec.effortId);
    const cachedValue = cached?.currentValue;
    if (!this.#pipe || !this.engineSessionId || !this.spec.effortId || !effort) return;
    if (this.spec.validateOptions && cached?.options?.length && !cached.options.some((o) => o.value === effort)) {
      this.#refused(this.spec.effortId, effort, { message: 'not listed for this model' });
      if (this.effort === (effort || null)) this.effort = before;
      return false;
    }
    const r = await this.#setOption(this.spec.effortId, effort);
    if (r.error) {
      this.#refused(this.spec.effortId, effort, r.error);
      if (this.effort === (effort || null)) this.effort = before;
      return false;
    }
    const changed = this.#optionsChanged(r.result);
    const responseOption = this.#configOptions(r.result).find((o) => o.id === this.spec.effortId);
    const responseValue = Object.hasOwn(responseOption ?? {}, 'currentValue') ? responseOption.currentValue : undefined;
    const current = this.#options.find((o) => o.id === this.spec.effortId)?.currentValue;
    const moved = current != null && current !== cachedValue;
    const actual = responseValue ?? (moved ? current : effort);
    if (cached && actual !== this.#options.find((o) => o.id === this.spec.effortId)?.currentValue) {
      changed.push(...this.#optionsChanged({ configOptions: [{ ...cached, currentValue: actual }] }));
    }
    this.effort = actual;
    this.#syncInfo();
    if ((forceSettings || effort !== actual) && (!this.#live || !changed.some((o) => o.id === this.spec.effortId))) {
      this.push('settings', { effort: actual });
    }
    return true;
  }

  /**
   * A pipe the daemon owns outright - the pre-host way, for machines where
   * no host is listening. Shape matches what `TerminalHost.procPipe` hands
   * back so everything downstream is identical.
   */
  #localPipe(child) {
    child.stdin.on('error', err => this.push('error', { message: `Could not send input to ${this.engine}: ${err.message}`, kind: 'input' }));
    child.stderr.setEncoding('utf8');
    let tail = '';
    child.stderr.on('data', (d) => {
      this.heartbeat();
      tail = (tail + d).slice(-4000); if (process.env.HELM_DEBUG_DRIVER) process.stderr.write(d); });
    let exitResult = null;
    let exitHandler = null;
    const finish = (result) => {
      if (exitResult) return;
      exitResult = result;
      if (exitHandler) exitHandler(result);
    };
    child.on('exit', (code, signal) => finish({ code, signal, stderr: tail.trim().split('\n').pop() || null }));
    child.on('error', (err) => {
      const message = `could not start ${this.cmd}: ${err.message}`;
      tail = (tail + message).slice(-4000);
      this.push('error', { message, kind: 'spawn' });
      finish({ code: -1, signal: null, stderr: message });
    });
    return {
      write: (d) => child.stdin.write(d),
      end: () => child.stdin.end(),
      kill: (s) => child.kill(s),
      onData: (cb) => child.stdout.setEncoding('utf8').on('data', cb),
      onExit: (cb) => {
        exitHandler = cb;
        if (exitResult) queueMicrotask(() => cb(exitResult));
      },
      detach: () => {},
    };
  }

  /** Wire a pipe - fresh or adopted - into the driver's message loop. */
  #bindPipe(pipe) {
    this.#pipe = pipe;
    this.#loading = false;
    this.#exited = new Promise((resolve) => {
      pipe.onExit(({ code, signal, stderr, memory }) => {
        this.#pipe = null;
        // A turn adopted from a previous daemon has no call here to fail;
        // the process dying is its end all the same.
        const adopted = this.#turnId && !(this.#promptId != null && this.#calls.has(this.#promptId)) ? this.#turnId : null;
        // Messages sent into the run die with it, said once each, before
        // the run itself ends below.
        for (const { text, inputId, numbered } of this.#injections) this.push('input.failed', {
          text, inputId, ...(numbered
            ? { error: `${this.engine} stopped before confirming this message.`, deliveryUncertain: true }
            : { error: `${this.engine} exited before reading this message.` }),
        });
        this.#injections.clear();
        const held = this.#turnResult;
        this.#turnResult = null;
        const exit = { error: { message: `${this.engine} exited`, ...(this.#numberedTurn && { deliveryUncertain: true }) } };
        for (const resolve of this.#calls.values()) resolve(exit);
        if (held) this.#turnDone(held.turnId, held.res);
        this.#calls.clear();
        for (const requestId of [...this.pending.keys()]) {
          this.push('permission.resolved', { requestId, decision: 'cancelled' });
        }
        if (adopted) this.#turnDone(adopted, exit);
        this.#resolveCancel();
        if (memory) this.push('error', { message: MEMORY_STOP, kind: 'exit' });
        else if (code && code !== 0 && !this.killed) {
          this.push('error', { message: `${this.engine} exited with code ${code}${stderr ? `: ${stderr}` : ''}`, kind: 'exit' });
        }
        // Sessions drops a driver that says it exited, and then an answer on
        // a card finds nobody. This one starts again at once.
        if (!this.#restarting) this.push('status', { status: 'exited', code, signal, ...(memory ? { memory: true } : {}) });
        try { this.spec.onExit?.(this); } catch { /* cleanup is best effort */ }
        resolve({ code });
      });
    });
    const lines = new LineBuffer();
    pipe.onData((chunk) => {
      this.heartbeat();
      lines.write(chunk);
      let line;
      while ((line = lines.read()) !== null) {
        if (!line.trim()) continue;
        // Some agents print outside the protocol - antigravity's OAuth URL
        // is a plain stdout line, not JSON-RPC. The spec claims those.
        if (this.spec.onStdoutLine?.(this, line)) continue;
        try { this.#onMessage(JSON.parse(line)); }
        catch { this.unreadableMessage(); }
      }
    });
  }

  /**
   * Rebind a process the host kept across a restart. The agent's own state
   * is intact - the session is loaded, the turn may still be running - so
   * there is no initialize, no session/load; just recover what the event
   * log was still holding open and carry on listening.
   */
  async #adoptPipe(pipe) {
    this.#startedWith = this.spec.startKey?.(this) === '' ? '' : null;
    this.#hosted = true;
    this.#adopted = true;
    this.#live = true;
    this.#bindPipe(pipe);
    const open = this.openTurn?.() ?? null;
    if (open && !isDriverTurn(open)) {
      // The log's open turn is helm's own ticket, never echoed by a driver.
      // The echo goes out before session/prompt is written, so this message
      // never reached the agent: close it as undelivered rather than keep
      // a turn "running" that the agent knows nothing about.
      this.push('turn.done', { turnId: open, status: 'interrupted', error: 'helm restarted before this message reached the agent' });
    }
    this.#turnId = open && isDriverTurn(open) ? open : null;
    this.#restoreItems();
    this.#numberedTurn = !!this.#turnId && this.deliveryMode();
    this.#promptId = this.#turnId
      ? (this.resumeEvents?.() ?? []).findLast(e => e.turnId === this.#turnId && e.acpPromptId
        && (this.#numberedTurn || e.type === 'turn.start'))?.acpPromptId ?? null
      : null;
    for (const e of this.pendingEvents?.() ?? []) {
      this.#requests.set(e.requestId, { id: e.acpId ?? e.requestId, options: e.acpOptions ?? [] });
      this.pending.set(e.requestId, e);
    }
    // What the log holds open is the state: a question still waiting is
    // "needs you", a turn still running is working, and with neither the
    // agent is between prompts - ACP agents only work inside one. The
    // record's remembered status may be stale either way.
    this.push('status', { status: this.pending.size ? 'blocked' : this.#turnId ? 'working' : 'idle' });

    // Say the mode again: an older Helm could show one that the agent did not
    // have. The line goes out before any later message, so nothing waits.
    if (this.spec.applyMode && this.engineSessionId && this.spec.acpMode(this.mode)) {
      this.modeUnconfirmed = true;
      void this.#applyMode(this.mode).then((r) => {
        this.modeUnconfirmed = !!r.error;
        if (r.error) this.log(`${this.engine}: could not confirm the mode after a restart (${r.error.message})`);
      });
    }

    const choice = this.spec.adoptOption?.(this) ?? null;
    if (choice && this.engineSessionId) {
      await Promise.resolve();
      if (!this.#options.length) {
        const [configId, value] = choice;
        const r = await this.#setOption(configId, value);
        if (r.error) {
          this.log(`${this.engine}: adoption config refresh unavailable (${r.error.message})`);
        } else {
          this.#optionsChanged(r.result);
        }
      }
      const catalog = this.catalog();
      this.info = {
        model: catalog?.current ?? this.model,
        effort: catalog?.effort ?? this.effort ?? null,
      };
    }
    this.emit('init', this.info ?? { model: this.model, effort: this.effort });
  }

  /** The open steps of the adopted reply, and the text that was being written. */
  #restoreItems() {
    const items = this.itemsOf(this.#turnId);
    const events = this.#turnId ? this.resumeEvents?.() ?? [] : [];
    const lastLimits = events.slice(events.findLastIndex((e) => e.type === 'turn.start' && e.turnId === this.#turnId))
      .findLast((e) => e.type === 'limits' && e[this.engine]?.reply)?.[this.engine];
    this.#used = lastLimits?.reply ?? null;
    this.#lastCall = typeof lastLimits?.lastCall === 'string' ? lastLimits.lastCall : '';
    const last = items.at(-1);
    if (last?.open && ['text', 'thinking'].includes(last.kind)) this.#stream = { id: last.id, kind: last.kind };
    for (const e of items) {
      if (e.kind === 'subagent') this.#lastSub = e.id;
      if (!e.open || ['text', 'thinking'].includes(e.kind) || e.name === 'compact') continue;
      // A later notice carries only what changed, so give back the rest.
      const named = e.kind === 'subagent' || (e.kind !== 'tool' && !['Bash', 'Edit'].includes(e.name));
      const acp = { kind: { command: 'execute', edit: 'edit' }[e.kind], title: e.agent?.description ?? e.command ?? e.name, rawInput: e.input,
        _meta: { ...(named ? { 'cognition.ai/inferenceToolName': e.name } : {}), ...(e.cwd ? { 'cognition.ai/cwd': e.cwd } : {}),
          ...(e.parentId ? { 'cognition.ai/subagent_context': true } : {}) } };
      this.#items.set(e.id, { acp, kind: e.kind, command: e.command, changes: e.changes ?? [], name: named ? e.name : null, output: e.output ?? '' });
    }
  }

  // ------------------------------------------------------------------ wire

  #write(obj, written) {
    if (!this.#pipe) throw new Error(`${this.engine} is not running`);
    confirmInputWrite(written, this.#pipe.write(JSON.stringify(obj) + '\n', undefined, typeof written === 'function'));
  }

  #nextId() { return `helm-${this.#tag}-${++this.#seq}`; }

  #call(method, params, id = this.#nextId(), written) {
    return new Promise((resolve) => {
      this.#calls.set(id, resolve);
      try { this.#write({ jsonrpc: '2.0', id, method, params }, written); }
      catch (e) { this.#calls.delete(id); resolve({ error: { message: e.message } }); }
    });
  }

  #notify(method, params) {
    try { this.#write({ jsonrpc: '2.0', method, params }); } catch { /* closing */ }
  }

  #respond(id, result) {
    try { this.#write({ jsonrpc: '2.0', id, result }); } catch { /* gone */ }
  }

  // ----------------------------------------------------------------- verbs

  async send(text, { inputId, beforeWrite, numbered = this.deliveryMode() } = {}) {
    const local = this.spec.localCommand?.(this, text);
    if (local) return this.#localCommand(text, local, inputId, beforeWrite);
    if (!(await this.#ready())) throw Object.assign(new Error('The agent could not start this chat.'), { deliveryNotSent: true });
    // A spec alias rewrites only the wire text - devin's /usage goes out as
    // /session-stats - while the turn keeps the spelling the owner typed,
    // so the bubble and the optimistic echo match what was sent for them.
    const promptText = this.spec.mapPrompt?.(text) ?? text;
    this.#prompt(text, [{ type: 'text', text: promptText }], inputId, beforeWrite, numbered);
  }

  /**
   * ACP has no word for compaction, so the /compact prompt's own turn is
   * the compaction: it is open until the agent answers that prompt.
   */
  async compact(hint, identity) {
    await this.send('/compact' + (hint ? ` ${hint}` : ''), identity);
    if (this.#turnId) this.compactionStarted(this.#turnId);
  }

  /**
   * Bring the agent up for a prompt. Starting is part of answering - the
   * spawn, the handshake, a session/load replaying a long history - so the
   * session reads as working from here, not from when the prompt goes out.
   * False (and settled back to idle) when there is no session to prompt.
   */
  async #ready() {
    if (this.#turnId && this.#interrupting) {
      if (this.#cancelWait) {
        let timer;
        await Promise.race([
          this.#cancelWait,
          new Promise((resolve) => { timer = setTimeout(resolve, CANCEL_WAIT_MS); timer.unref?.(); }),
        ]);
        clearTimeout(timer);
      }
      if (this.#turnId && this.#interrupting && this.#pipe) {
        await this.#stopForRestart();
      }
    }
    if (this.#pipe && !this.#starting && !this.#turnId && !this.pending.size && this.#needsNewStart()) {
      await this.#stopForRestart();
    }
    if ((!this.#pipe || this.#starting) && !this.pending.size) this.push('status', { status: 'working' });
    try {
      await this.start();
      // Mode or start settings may change while starting (for example YOLO -> Ask),
      // and an older Helm can leave a hosted process with no open chat id.
      while (this.#pipe && !this.#turnId && !this.pending.size
        && (this.#needsNewStart() || (this.#adopted && !this.engineSessionId))) {
        await this.#stopForRestart();
        await this.start();
      }
    } catch (err) {
      this.#settleIdle();
      throw err;
    }
    if (!this.engineSessionId || !this.#pipe) {
      this.push('error', { message: `${this.engine} has no session; it never finished starting`, kind: 'init' });
      this.#settleIdle();
      return false;
    }
    return true;
  }

  /** End the agent so that the next start() makes a new one for this chat. */
  async #stopForRestart() {
    this.#restarting = true;
    try { await this.#stopPipe(this.#pipe, this.#exited); }
    finally { this.#restarting = false; }
  }

  /** The running agent has other start settings than the current mode needs. */
  #needsNewStart() {
    return !!this.spec.startKey && this.spec.startKey(this) !== this.#startedWith;
  }

  /** Idle, unless something is still open - a question or a live turn. */
  #settleIdle() {
    if (this.status === 'exited' || this.pending.size || this.#turnId) return;
    this.push('status', { status: 'idle' });
  }

  /** Open a turn and send its prompt; the response is the turn's end. */
  #prompt(text, prompt, inputId, beforeWrite, numbered) {
    if (numbered && inputId && this.#writtenInputs.has(inputId)) return this.#settleIdle();
    let written;
    // Refused, for example by a Stop while the agent started: no prompt goes out.
    try { written = beforeWrite?.(); }
    catch (error) { this.#settleIdle(); throw error; }
    // A Stop with no reply open must not mark this one as stopped.
    if (!this.#turnId) this.#interrupting = false;
    if (numbered && inputId) this.#writtenInputs.add(inputId);
    const turnId = `turn-${randomUUID().slice(0, 8)}`;
    const promptId = this.#nextId();
    this.#turnId = turnId;
    this.#promptId = promptId;
    this.#numberedTurn = numbered;
    this.#promptMadeProgress = false;
    this.#used = null;
    this.push('turn.start', { turnId, text, inputId, acpPromptId: promptId, tentative: true });
    if (!this.pending.size) this.push('status', { status: 'working' });
    // The response only arrives when the turn ends - which may be a
    // permission answer away - so it cannot be awaited here.
    this.#awaitPrompt(turnId, promptId, prompt, inputId, numbered, prompt, written);
  }

  /**
   * A free-model refusal can continue the same turn on a different model.
   * The continuation has its own RPC reply, but belongs to the same send.
   */
  #awaitPrompt(turnId, promptId, original, inputId, numbered, prompt, written) {
    const mayRetry = () => this.#turnId === turnId && this.#promptId === promptId && this.#pipe
      && !this.#interrupting;
    const identity = numbered && inputId && this.spec.retry ? { _meta: { 'helm/messageId': inputId } } : {};
    this.#call('session/prompt', { sessionId: this.engineSessionId, prompt, ...identity }, promptId, written).then(async (res) => {
      if (res.id === promptId && res.error && !res.error.deliveryUncertain && this.spec.retry && mayRetry()) {
        const next = await this.spec.retry(this, res.error).catch(() => null);
        if (next && mayRetry()) {
          const again = this.#nextId();
          this.#promptId = again;
          if (numbered) this.push('turn.request', { turnId, acpPromptId: again });
          const continuation = !numbered || this.#promptMadeProgress ? next : [
            { type: 'text', text: 'The first model refused this request before it started. Do the original request below.' },
            ...original,
          ];
          this.#awaitPrompt(turnId, again, original, inputId, numbered, continuation);
          return;
        }
      }
      this.#turnDone(turnId, res);
      // An older Helm left no mark of an unfinished start. This agent does
      // not have the chat, so the next message starts one that opens it.
      const pipe = this.#pipe;
      if (this.#adopted && pipe && !res.error?.deliveryUncertain && sessionGone(res.error)) {
        this.#closing = this.#stopPipe(pipe, this.#exited).finally(() => { this.#closing = null; });
      }
    });
  }

  /**
   * A command helm answers without the agent. It emits the same events as
   * a turn so the optimistic message is adopted rather than duplicated,
   * and it never starts or touches the agent process - a session that has
   * not spun up yet can still show its quota.
   */
  async #localCommand(text, run, inputId, beforeWrite) {
    beforeWrite?.({ local: true });
    const turnId = `command-${randomUUID()}`;
    // local: the answer is complete on arrival, so the app renders it inside
    // whatever turn is still streaming rather than pinned after it.
    this.push('turn.start', { turnId, text, inputId, local: true, tentative: true });
    try {
      const body = await run();
      const itemId = `command-result-${randomUUID()}`;
      this.push('item.start', { id: itemId, turnId, kind: 'text' });
      this.push('item.delta', { id: itemId, text: body || 'Done.' });
      this.push('item.done', { id: itemId, status: 'ok' });
      if (inputId) this.push('input.local-result', { inputId });
      this.push('turn.done', { turnId, status: 'ok' });
    } catch (err) {
      const message = String(err?.message || err);
      this.push('error', { message, kind: 'command' });
      this.push('turn.done', { turnId, status: 'error', error: message });
      throw err;
    }
  }

  /** A local command is a read: it runs beside a live turn, never queued. */
  canRunWhileBusy(text) {
    return !!this.spec.localCommand?.(this, text);
  }

  /** What `initialize` advertised; null until the agent has answered. */
  acceptsImages() { return this.#imagePrompts; }

  /**
   * Text plus image blocks in one prompt. ACP carries an image as its own
   * content block - `{ type: 'image', mimeType, data }` with the bytes
   * base64 inline - so nothing has to be written to a file the agent might
   * not be allowed to read. Anything without image bytes is skipped.
   */
  async sendWithAttachments(text, attachments, { inputId, beforeWrite, numbered = this.deliveryMode() } = {}) {
    const local = this.spec.localCommand?.(this, text);
    if (local) return this.#localCommand(text, local, inputId, beforeWrite);
    if (!(await this.#ready())) throw Object.assign(new Error('The agent could not start this chat.'), { deliveryNotSent: true });
    const prompt = text ? [{ type: 'text', text }] : [];
    // Labelled in order, so "[Image #2]" in the message names this one.
    let n = 0;
    for (const a of attachments ?? []) {
      if (!String(a?.mime ?? '').startsWith('image/') || !a?.data) continue;
      prompt.push({ type: 'text', text: `[Image #${++n}]` });
      prompt.push({ type: 'image', mimeType: a.mime, data: a.data });
    }
    if (!prompt.length) return this.send('(empty message)', { inputId, beforeWrite, numbered });
    this.#prompt(text, prompt, inputId, beforeWrite, numbered);
  }

  /**
   * A message for the run already going, sent as a second session/prompt.
   * Only for an agent that folds it into that run (`promptWhileBusy`); its
   * answer comes when the run ends, which is when it is known to have been
   * read - or refused. The run is not over until both have answered.
   */
  async sendDuringTurn(text, attachments = [], { inputId, beforeWrite, legacyEcho } = {}) {
    if (!this.spec.promptWhileBusy || !this.#pipe || !this.#turnId || !this.engineSessionId) {
      throw new Error(`${this.engine} has no active turn to steer`);
    }
    if (attachments?.length && !this.#imagePrompts) throw new Error(`${this.engine} cannot take images in this session`);
    const prompt = text ? [{ type: 'text', text }] : [];
    // Labelled in order, so "[Image #2]" in the message names this one.
    let n = 0;
    for (const a of attachments ?? []) {
      if (!String(a?.mime ?? '').startsWith('image/') || !a?.data) continue;
      prompt.push({ type: 'text', text: `[Image #${++n}]` });
      prompt.push({ type: 'image', mimeType: a.mime, data: a.data });
    }
    if (!prompt.length) prompt.push({ type: 'text', text: '(empty message)' });
    const entry = { turnId: this.#turnId, text: text || '(empty message)', inputId, numbered: legacyEcho !== true };
    const written = beforeWrite?.();
    this.#promptMadeProgress = true;
    this.#injections.add(entry);
    this.#call('session/prompt', { sessionId: this.engineSessionId, prompt }, undefined, written).then((res) => {
      const stop = res.result?.stopReason;
      const error = res.error?.message || (stop && stop !== 'end_turn' ? `stopped: ${stop}` : null);
      const failure = error ? { error, deliveryUncertain: res.error?.deliveryUncertain } : null;
      if (!this.#settleInjection(entry, stop === 'cancelled', failure)) return;
      const held = this.#turnResult;
      if (held && ![...this.#injections].some((input) => input.turnId === held.turnId)) {
        this.#turnResult = null;
        this.#turnDone(held.turnId, held.res);
      }
    });
  }

  #settleInjection(input, cancelled, failure) {
    if (!this.#injections.delete(input)) return false;
    const { text, inputId, numbered } = input;
    if (numbered && cancelled && this.#interrupting && this.deliveryMode()) {
      this.push('input.discarded', { inputId, error: `${this.engine} dropped this message before reading it.` });
    } else {
      this.push(failure ? 'input.failed' : 'input.consumed', { text, inputId, ...failure });
    }
    return true;
  }

  /** The prompt response: the turn is over, one way or another. */
  #turnDone(turnId, res) {
    if (this.#turnId !== turnId) return;
    if (!res.error && res.result && res.result.stopReason !== 'cancelled') this.#receipt(turnId);
    // A message sent into this run is still being worked on - unless the
    // run was cancelled or failed, when nothing more will come of it.
    const waiting = [...this.#injections].filter((input) => input.turnId === turnId);
    if (waiting.length && !res.error && res.result?.stopReason !== 'cancelled' && !this.#interrupting) {
      this.#turnResult = { turnId, res };
      return;
    }
    for (const input of waiting) {
      this.#settleInjection(input, res.result?.stopReason === 'cancelled',
        { error: res.error?.message || 'The run ended before reading this message.' });
    }
    this.#closeStream();
    const plan = `plan-${turnId}`;
    if (this.#items.delete(plan)) {
      const reason = res.result?.stopReason;
      this.push('item.done', { id: plan, status: res.error ? 'error' : reason === 'cancelled' ? 'declined'
        : reason && reason !== 'end_turn' ? 'error' : 'ok' });
    }
    this.compactionEnded(res.error ? 'error' : res.result?.stopReason === 'cancelled' ? 'declined' : 'ok', res.error?.message);
    this.#turnId = null;
    this.#promptId = null;
    this.#interrupting = false;
    this.#resolveCancel();
    // Unknown until one total was seen: a loaded chat can have cost something before.
    const cost = this.#cost != null && this.#paid != null ? Math.round((this.#cost - this.#paid) * 1e6) / 1e6 : 0;
    this.#paid = this.#cost ?? this.#paid;
    const costUsd = cost > 0 ? cost : undefined;
    // A permission request lives inside its prompt. Once the prompt has
    // answered, nothing on the agent side is waiting on a card still shown -
    // close it rather than leave an idle session saying "needs you".
    for (const requestId of [...this.pending.keys()]) {
      this.#requests.delete(requestId);
      this.push('permission.resolved', { requestId, decision: 'cancelled' });
    }
    if (res.error) {
      const data = res.error.data;
      const details = {
        ...(typeof res.error.code === 'number' ? { errorCode: res.error.code } : {}),
        ...(typeof data?.['cognition.ai/errorKind'] === 'string' ? { errorKind: data['cognition.ai/errorKind'] }
          // The protocol's number for "sign in first". The words alone can be
          // as short as "Access denied", so the waiting messages went out too.
          : res.error.code === AUTH_REQUIRED && !isUsageLimit({ error: res.error.message }) ? { errorKind: 'account_auth_required' } : {}),
        ...(typeof data?.['cognition.ai/retryable'] === 'boolean' ? { retryable: data['cognition.ai/retryable'] } : {}),
      };
      this.push('error', { message: res.error.message, kind: 'turn', ...details });
      this.push('turn.done', { turnId, status: 'error', error: res.error.message, usage: this.#used ? tokensOf(this.#used) : undefined, costUsd, ...details,
        ...(this.#numberedTurn && (res.error.deliveryUncertain || this.#promptMadeProgress) ? { deliveryUncertain: true } : {}) });
      this.push('status', { status: 'idle' });
      return;
    }
    const r = res.result ?? {};
    // Devin's result has only the last model call of the reply.
    const u = this.#used && this.#used.totalTokens >= (r.usage?.totalTokens ?? 0) ? this.#used : r.usage;
    const interrupted = r.stopReason === 'cancelled';
    this.push('turn.done', {
      turnId,
      status: interrupted ? 'interrupted' : r.stopReason && r.stopReason !== 'end_turn' ? 'error' : 'ok',
      error: r.stopReason && !['end_turn', 'cancelled'].includes(r.stopReason) ? `stopped: ${r.stopReason}` : undefined,
      usage: u && tokensOf(u),
      costUsd: r.usage?.cost?.amount ?? r.usage?._meta?.['cognition.ai/totalCreditCost'] ?? costUsd,
    });
    this.push('status', { status: 'idle' });
  }

  async answer(requestId, decision) {
    const req = this.pending.get(requestId);
    const raw = this.#requests.get(requestId);
    if (!req || !raw) throw Object.assign(new Error('This request is no longer open.'), { deliveryNotSent: true });
    const pick = (kind) => raw.options.find((o) => o.kind === kind)?.optionId;
    let outcome;
    if (decision.option === 'deny') {
      const optionId = pick('reject_once') ?? pick('reject_always');
      outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    } else {
      const optionId = (decision.option === 'always' ? pick('allow_always') : null) ?? pick('allow_once');
      outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' };
    }
    this.#write({ jsonrpc: '2.0', id: raw.id, result: { outcome } });
    this.#requests.delete(requestId);
    this.push('permission.resolved', { requestId, decision: decision.option });
    // Parallel tool calls - a subagent's beside its parent's - can each be
    // waiting on a card. Answering one leaves the turn waiting on the rest.
    this.push('status', { status: this.pending.size ? 'blocked' : 'working' });
  }

  async interrupt() {
    // A message waits for the agent to start. The agent can leave the start
    // unanswered for good (a sign-in, for example), so Stop ends that agent.
    if (this.#stopStart && this.#pipe && !this.#adopted && !this.#turnId && ['working', 'blocked'].includes(this.status)) {
      this.#calls.clear();
      this.authPending = false;
      this.#stopStart(Object.assign(new Error('Helm stopped this chat before the agent read the message.'), { code: 'delivery_cancelled', deliveryNotSent: true }));
      await this.#starting.catch(() => {});
      return;
    }
    if (!this.#pipe || !this.engineSessionId) return;
    this.#interrupting = true;
    if (this.#turnId && !this.#cancelWait) {
      this.#cancelWait = new Promise((resolve) => { this.#cancelDone = resolve; });
    }
    this.#notify('session/cancel', { sessionId: this.engineSessionId });
    // ACP: on cancel the client must answer every permission request still
    // open with `cancelled`. An agent parked on one never returns from the
    // prompt otherwise, and the card would sit there with nobody to answer.
    // The turn is not over until the prompt answers - it stays working.
    for (const [requestId, raw] of [...this.#requests]) {
      if (!this.pending.has(requestId)) continue;
      this.#respond(raw.id, { outcome: { outcome: 'cancelled' } });
      this.#requests.delete(requestId);
      this.push('permission.resolved', { requestId, decision: 'cancelled' });
    }
    if (this.status === 'blocked' && !this.pending.size) this.push('status', { status: 'working' });
  }

  // `{ applied: false }`: the agent refused the change or did not answer.
  // Sessions then keep the last reported value instead of the request.
  async setModel(model) {
    return await this.#applyModel(model) === false ? { applied: false } : {};
  }

  async setMode(id) {
    const mode = this.spec.acpMode(id);
    if (this.#pipe && this.engineSessionId && mode) {
      this.modeUnconfirmed = true;
      const r = await this.#applyMode(id);
      if (r.error) {
        this.#refused('mode', mode, r.error);
        return { applied: false };
      }
      this.modeUnconfirmed = false;
      this.mode = id;
      this.#takeOptions(r.result);
    } else this.mode = id;
    if (this.#turnId && this.#needsNewStart()) {
      this.push('error', { kind: 'settings',
        message: `${this.spec.label ?? this.engine} uses this permission mode after the current reply ends.` });
    }
    return {};
  }

  async setEffort(effort) {
    return await this.#applyEffort(effort) === false ? { applied: false } : {};
  }

  #resolveCancel() {
    const done = this.#cancelDone;
    this.#cancelDone = null;
    this.#cancelWait = null;
    done?.();
  }

  async kill() {
    this.killed = true;
    const pipe = this.#pipe;
    if (!pipe) return;
    for (const requestId of [...this.pending.keys()]) {
      try { await this.answer(requestId, { option: 'deny' }); } catch { /* already gone */ }
    }
    if (this.status === 'working') this.#notify('session/cancel', { sessionId: this.engineSessionId });
    if (this.#supportsClose && this.engineSessionId) {
      let timer;
      await Promise.race([
        this.#call('session/close', { sessionId: this.engineSessionId }).catch(() => {}),
        new Promise((resolve) => { timer = setTimeout(resolve, 1500); timer.unref?.(); }),
      ]);
      clearTimeout(timer);
    }
    await this.#stopPipe(pipe, this.#exited);
  }

  /** Close one process, including a process whose startup failed. */
  async #stopPipe(pipe, exited) {
    try { pipe.end(); } catch { /* closed */ }
    const done = await waitForExit(exited, 3000);
    if (!done) pipe.kill('SIGTERM');
    const done2 = await waitForExit(exited, 2000);
    if (!done2) pipe.kill('SIGKILL');
    // The exit notice crosses the host's socket when the process is hosted;
    // a dead socket would leave this promise waiting on a death nobody can
    // see, so the last wait is bounded too.
    await waitForExit(exited, 2000);
  }

  /**
   * The daemon is going away; a hosted process must not. Hand the stream
   * back untouched - the next daemon binds it again through the host.
   * A process that is ours to begin with has no one to outlive into.
   */
  async suspend() {
    if (this.#hosted && this.#pipe) { this.#pipe.detach(); this.#pipe = null; return; }
    return this.kill();
  }

  // ------------------------------------------------------------- the stream

  #onMessage(m) {
    if (m.id !== undefined && m.method) return this.#onRequest(m);
    if (m.id !== undefined) {
      const resolve = this.#calls.get(m.id);
      if (resolve) { this.#calls.delete(m.id); resolve(m); return; }
      // A response to a call a previous daemon made. The open turn's prompt
      // is known by id - an error ends it as surely as a stopReason does.
      // An older log without that id still has the stopReason to go on.
      if (this.#turnId && this.#promptId != null) {
        if (m.id === this.#promptId) this.#turnDone(this.#turnId, m);
        return;
      }
      if (m.result?.stopReason !== undefined) {
        if (this.#turnId) return this.#turnDone(this.#turnId, m);
        // A prompt nobody here had open has ended: whatever was running is not.
        this.#settleIdle();
      }
      return;
    }
    if (m.method === 'session/update') return this.#onUpdate(m.params);
    // Everything else - mcp/server notices, devin's _cognition.ai/* stream -
    // is bookkeeping the transcript does not need.
  }

  /** A request from the agent. Permissions are the only ones we answer. */
  #onRequest(m) {
    if (m.method === 'session/request_permission') {
      if (!m.params?.sessionId || m.params.sessionId === this.engineSessionId) this.#promptProgress();
      return this.#onPermission(m);
    }
    try { this.#write({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `helm does not serve ${m.method}` } }); } catch { /* gone */ }
  }

  #onUpdate(p) {
    const u = p?.update;
    if (!u) return;
    if (u.sessionUpdate === 'available_commands_update') {
      this.#commands = (u.availableCommands ?? [])
        .filter((command) => command?.name)
        .map((command) => ({
          name: command.name,
          description: command.description,
          source: this.engine,
        }));
      return;
    }
    if (this.#loading) {
      // A replayed transcript is history the event log already holds; the
      // pickers are still worth taking.
      if (u.sessionUpdate === 'config_option_update') this.#takeOptions(u);
      if (u.sessionUpdate === 'usage_update') this.#paid = u.cost?.amount ?? this.#paid;
      return;
    }
    if ((!p.sessionId || p.sessionId === this.engineSessionId)
      && ['agent_message_chunk', 'agent_thought_chunk', 'tool_call', 'tool_call_update', 'plan'].includes(u.sessionUpdate)) {
      this.#promptProgress();
    }
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': return this.#chunk('text', u.content);
      case 'agent_thought_chunk': return this.#chunk('thinking', u.content);
      case 'tool_call': return this.#toolCall(u);
      case 'tool_call_update': return this.#toolUpdate(u);
      case 'plan': return this.#plan(u);
      case 'config_option_update': return this.#optionsChanged(u);
      case 'current_mode_update': return this.#modeChanged(u.currentModeId);
      case 'usage_update':
        this.#cost = u.cost?.amount ?? this.#cost;
        this.#modelCall(u);
        this.push('limits', { [this.engine]: { used: u.used, size: u.size, cost: u.cost,
          ...(this.#used ? { reply: this.#used, ...(this.#lastCall ? { lastCall: this.#lastCall } : {}) } : {}) } });
        return;
      case 'session_info_update': {
        // The name the agent gave its session. It arrives more than once -
        // first a copy of the prompt, then the real title once the model has
        // written one - so whoever listens takes the latest, not the first.
        const title = typeof u.title === 'string' ? u.title.trim() : '';
        // Vibe's first name is the start of the prompt, which is Helm's own
        // <helm_instructions> block, cut short. That is not a name.
        if (title && !/^<[\w-]*instructions\b/i.test(title)) this.push('title', { title });
        return;
      }
      default: return; // user_message_chunk and friends
    }
  }

  /** Add one model call to the counts of the open reply. */
  #modelCall(u) {
    if (this.spec.replyUsage) {
      const reply = this.spec.replyUsage(u);
      if (reply && this.#turnId) this.#used = reply;
      return;
    }
    const { _meta: meta } = u;
    const count = (name) => meta?.[`cognition.ai/${name}`];
    if (!this.#turnId || count('inputTokens') == null) return;
    const call = { inputTokens: count('inputTokens'), outputTokens: count('outputTokens') ?? 0,
      cachedReadTokens: count('cachedReadTokens') ?? 0, cachedWriteTokens: count('cachedWriteTokens') ?? 0 };
    // Devin says each call of its main agent a second time, as its subagent view.
    const said = JSON.stringify(call), again = said === this.#lastCall && meta['cognition.ai/subagent_context'];
    this.#lastCall = again ? '' : said;
    if (again) return;
    const sum = this.#used ?? { totalTokens: 0 };
    this.#used = Object.fromEntries(Object.entries({ ...call, totalTokens: call.inputTokens + call.outputTokens })
      .map(([name, n]) => [name, (sum[name] ?? 0) + n]));
  }

  #promptProgress() {
    if (!this.#turnId) return;
    this.#promptMadeProgress = true;
    // ACP updates name the chat, not a prompt. With two requests open,
    // only their own replies can confirm which request arrived.
    if (!this.#injections.size) this.#receipt(this.#turnId);
  }

  #receipt(turnId) {
    if (!turnId || this.#receivedTurn === turnId) return;
    this.#receivedTurn = turnId;
    this.push('input.receipt', { turnId });
  }

  /**
   * A config_option_update always refreshes the pickers; a settings event
   * only when a value the agent had already reported actually moved. That
   * is the agent switching something itself - devin's /fast changes the
   * model, /code the mode - and helm's record should follow.
   */
  #optionsChanged(u) {
    const changed = this.#takeOptions(u);
    if (!this.#live) return changed;
    for (const o of changed) {
      if (o.id === this.spec.effortId) {
        this.effort = o.currentValue || null;
        this.push('settings', { effort: this.effort });
        continue;
      }
      if (!o?.currentValue) continue;
      if (o.id === 'model') {
        this.model = o.currentValue;
        this.push('settings', { model: o.currentValue });
      } else if (o.id === 'mode') {
        this.#modeChanged(o.currentValue);
      }
    }
    this.#syncInfo();
    return changed;
  }

  /**
   * The agent switched its own session mode (devin's /ask, /code, ... do
   * it agent-side, with no set_config_option from us). The acp word is
   * reversed through the spec's own acpMode so a mode helm never sent is
   * simply ignored, and when the current helm mode already maps to that
   * word - opencode folds three helm modes into 'build' - the agent is
   * agreeing, not changing.
   */
  #modeChanged(acpId) {
    if (!acpId || !this.#live) return;
    if (this.spec.acpMode(this.mode) === acpId) return;
    const mode = modesFor(this.engine).find((m) => this.spec.acpMode(m.id) === acpId);
    if (!mode || mode.id === this.mode) return;
    this.mode = mode.id;
    this.push('settings', { mode: mode.id });
  }

  /** A run of prose or thinking, opened on its first chunk and closed by
   *  anything that is not the same kind. */
  #chunk(kind, content) {
    const text = content?.type === 'text' ? content.text : '';
    if (!text) return;
    if (!this.#stream || this.#stream.kind !== kind) {
      this.#closeStream();
      const id = `${this.#turnId ?? 's'}-${kind === 'text' ? 'm' : 'k'}-${this.#tag}-${++this.#itemSeq}`;
      this.#stream = { id, kind };
      this.push('item.start', { id, kind, turnId: this.#turnId });
    }
    this.push('item.delta', { id: this.#stream.id, text });
  }

  #closeStream() {
    if (!this.#stream) return;
    this.push('item.done', { id: this.#stream.id, status: 'ok' });
    this.#stream = null;
  }

  #toolCall(u) {
    this.#toolUpdate({ ...u, toolCallId: u.toolCallId ?? `tool-${this.#tag}-${++this.#itemSeq}` });
  }

  #toolUpdate(u) {
    const id = u.toolCallId;
    if (!id) return;
    this.#closeStream();
    const previous = this.#items.get(id);
    // Every field in an ACP update is optional. Keep the last supplied
    // value, including details that arrive after the first tool notice.
    const acp = { ...previous?.acp, ...u };
    acp._meta = { ...previous?.acp?._meta, ...u._meta };
    // Keep only the displayed content. Whole-file diffs can be very large.
    delete acp.content;
    delete acp.rawOutput;
    const input = acp.rawInput ?? {};
    const name = acp._meta?.['cognition.ai/inferenceToolName'] ?? input.tool ?? acp.name ?? null;
    const isSpawn = SUBAGENT_TOOL.test(name ?? acp.title ?? '');
    const inChild = !isSpawn && !!acp._meta?.['cognition.ai/subagent_context'];
    const changes = this.#nextChanges(u.content, previous);
    const rawCmd = input.command ?? input.CommandLine ?? input.cmd;
    const kind = isSpawn ? 'subagent' : KIND[acp.kind] ?? (rawCmd ? 'command' : changes.length ? 'edit' : 'tool');
    if (isSpawn) this.#lastSub = id;
    const script = (u.content ?? []).find((c) =>
      c?.type === 'content' && c.content?.type === 'resource' &&
      (c.content?._meta?.['cognition.ai/preview_is_shell_command'] || c.content?.resource?.mimeType === 'text/x-shellscript')
    )?.content?.resource?.text;
    const command = rawCmd
      ?? acp._meta?.['cognition.ai/editableCommand']
      ?? script
      ?? previous?.command
      ?? (kind === 'command' ? acp.title : undefined);
    const contentText = this.#contentText(u.content);
    const rawOut = typeof u.rawOutput === 'string' ? u.rawOutput : typeof u.rawOutput?.output === 'string' ? u.rawOutput.output : '';
    const output = contentText ? clip(contentText) : (rawOut ? clip(rawOut) : u.content?.length === 0 ? '' : (previous?.output ?? ''));
    const item = { acp, kind, command, changes, name, output };
    this.#items.set(id, item);
    const fields = {
      kind,
      name: name ?? (kind === 'command' ? 'Bash' : kind === 'edit' ? 'Edit' : acp.title ?? 'tool'),
      input: Object.keys(input).length ? input : undefined,
      command, cwd: acp._meta?.['cognition.ai/cwd'] ?? input.cwd,
      changes,
      parentId: inChild ? this.#lastSub : undefined,
      agent: isSpawn ? { status: 'running', description: acp.title } : undefined,
    };
    if (!previous) this.push('item.start', { id, turnId: this.#turnId, ...fields });
    if (previous || output) this.push('item.update', { id, ...fields, output });
    if (u.status === 'completed' || u.status === 'failed') this.#toolDone(id, u);
  }

  #toolDone(id, u) {
    const item = this.#items.get(id) ?? {};
    const output = clip(item.output || this.#contentText(u.content));
    this.push('item.done', {
      id,
      status: u.status === 'failed' ? (/declined|denied|rejected/i.test(output) ? 'declined' : 'error') : 'ok',
      output,
      changes: item.changes?.length ? item.changes : undefined,
    });
    this.#items.delete(id);
  }

  /** `content` entries -> the text worth showing under a tool card. */
  #contentText(content) {
    if (!Array.isArray(content)) return '';
    const parts = [];
    for (const c of content) {
      if (c?.type === 'content' && c.content?.type === 'text') parts.push(c.content.text);
      else if (c?.type === 'content' && c.content?.type === 'resource') {
        const resource = c.content.resource;
        if (resource?.text && !resource.uri?.startsWith('tool://')) parts.push(resource.text);
      }
    }
    return parts.join('\n');
  }

  /** `content` diff entries -> helm's {path, kind, diff} change list. */
  /** An update with only text keeps the diffs shown before. An empty list clears them. */
  #nextChanges(content, item) {
    const next = this.#changes(content ?? []);
    return next.length || content?.length === 0 ? next : (item?.changes ?? []);
  }

  /**
   * `content` entries -> the file changes worth showing under a tool card.
   *
   * ACP hands over whole files, not hunks: every line of the old one and
   * every line of the new one. Written out unbounded - which this did until
   * 2026-09-17 - one edit of a 2000-line file is 140KB, and the same array
   * rides on the item's start, each update and its done. A devin thread on
   * the owner's VM reached 6.8MB that way, 95% of it here, and became a chat
   * that could not be opened over the network at all.
   *
   * So a diff is clipped like every other payload a driver produces. What is
   * cut is the middle of a wall of changed lines, on a screen where it is
   * behind a fold; what is kept is which file, what kind of change, and
   * enough of it to recognise.
   */
  #changes(content) {
    if (!Array.isArray(content)) return [];
    const out = [];
    for (const c of content) {
      if (c?.type !== 'diff' || !c.path) continue;
      const kind = !c.oldText ? 'add' : !c.newText ? 'delete' : 'update';
      const diff = [
        `--- ${c.path}`, `+++ ${c.path}`, '@@',
        ...(c.oldText ? String(c.oldText).replace(/\n$/, '').split('\n').map((l) => '-' + l) : []),
        ...(c.newText ? String(c.newText).replace(/\n$/, '').split('\n').map((l) => '+' + l) : []),
      ].join('\n');
      out.push({ path: c.path, kind, diff: clip(diff, MAX_DIFF) });
    }
    return out;
  }

  /** The todo list an agent publishes, kept as one updating card. */
  #plan(u) {
    const text = (u.entries ?? [])
      .map((e) => `${e.status === 'completed' ? '☑' : e.status === 'in_progress' ? '▸' : '☐'} ${e.content}`)
      .join('\n');
    const id = `plan-${this.#turnId}`;
    if (!this.#items.has(id)) {
      this.#closeStream();
      this.#items.set(id, { kind: 'tool' });
      this.push('item.start', { id, kind: 'tool', turnId: this.#turnId, name: 'plan' });
    }
    this.push('item.update', { id, output: clip(text, 8000) });
  }

  #onPermission(m) {
    const p = m.params ?? {};
    if (this.#interrupting) {
      this.#respond(m.id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    const requestId = String(m.id);
    const options = p.options ?? [];
    this.#requests.set(requestId, { id: m.id, options });

    const id = p.toolCall?.toolCallId;
    const item = (id && this.#items.get(id)) || {};
    // ACP permission requests carry a tool-call update. An agent need not
    // send a tool_call first, and this update can refine an earlier card.
    const changes = this.#nextChanges(p.toolCall?.content, item);
    const rawCmd = p.toolCall?.rawInput?.command ?? p.toolCall?.rawInput?.CommandLine ?? p.toolCall?.rawInput?.cmd;
    const kind = KIND[p.toolCall?.kind] ?? (item.kind === 'command' || item.kind === 'edit' ? item.kind
      : rawCmd ? 'command' : changes.length ? 'edit' : 'tool');
    const tool = p.toolCall?._meta?.['cognition.ai/inferenceToolName'] ?? p.toolCall?.name ?? item.name ?? 'tool';
    const title = p.toolCall?.title || (kind === 'command' ? 'Run a command' : kind === 'edit' ? 'Edit files' : `${this.spec.label ?? this.engine} wants permission`);
    const detail = kind === 'command'
      ? (rawCmd ?? p.toolCall?._meta?.['cognition.ai/editableCommand'] ?? item.command ?? title)
      : kind === 'edit' ? { changes }
      : clip(JSON.stringify(p.toolCall?.rawInput ?? p.toolCall ?? {}, null, 2), 4000);

    // The mode may let helm answer this itself; then the phone never sees it.
    const auto = modeFor(this.engine, this.mode)?.autoAllow;
    const allowId = options.find((o) => o.kind === 'allow_once')?.optionId;
    if (allowId && (auto === 'all' || (Array.isArray(auto) && auto.includes(kind)))) {
      this.#requests.delete(requestId);
      this.#respond(m.id, { outcome: { outcome: 'selected', optionId: allowId } });
      return;
    }

    const shown = [];
    const allow = options.find((o) => o.kind === 'allow_once');
    if (allow) shown.push({ id: 'allow', role: 'allow', label: allow.name ?? 'Allow' });
    const always = options.find((o) => o.kind === 'allow_always');
    if (always) shown.push({ id: 'always', role: 'allow-always', label: always.name ?? 'Always allow' });
    const deny = options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
    if (deny) shown.push({ id: 'deny', role: 'deny', label: deny.name ?? 'Deny' });

    this.push('status', { status: 'blocked' });
    this.push('permission.request', {
      requestId, itemId: id, kind, tool, title, detail,
      parentId: p.toolCall?._meta?.['cognition.ai/subagent_context'] ? this.#lastSub : undefined,
      options: shown, defaultTo: allow || always ? 'allow' : 'deny', allowEdit: false,
      // What the wire needs to answer this - kept on the event so a daemon
      // that adopted the process mid-question can still complete the reply.
      acpId: m.id, acpOptions: options,
    });
  }
}
