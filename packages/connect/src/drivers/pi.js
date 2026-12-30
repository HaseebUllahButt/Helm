import { MEMORY_STOP } from '../cgroup-scope.js';
import { piChatArgs, BASH_GUARD_MODES } from '../pi-settings.js';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { Driver, checkVersion, assertFolder, waitForExit, cliVersion, semverLess, confirmInputWrite } from './index.js';

/**
 * Pi and OMP, headless: `pi --mode rpc` / `omp --mode rpc`.
 *
 * Not ACP - a JSON-line command/event protocol of pi's own. Commands go to
 * stdin as `{id, type, ...}` and answer as `{type:"response", command,
 * success, data}`; everything else on stdout is an event: agent_start /
 * agent_end / agent_settled bracket a full user-message cycle, while
 * turn_start/turn_end are the inner model+tool loop and are not helm turns.
 *
 * Pi never asks permission for its own tools - approval lives in extensions
 * (bash-guard and friends), which reach us as `extension_ui_request` dialog
 * frames. Those become permission.request cards, answered with
 * `extension_ui_response` on stdin.
 *
 * OMP is the same wire protocol plus its own frames: a `ready` hello,
 * `available_commands_update` pushes, advisor notices, `auto_compaction_*`
 * in place of `compaction_*`, and `prompt_result` for a prompt that never
 * reached the model.
 *
 * A message typed during a reply goes in as a steer (`steer()`): both
 * read it once the current step - the model's message and every tool
 * call in it - is done, before the next model call, and echo it as a
 * user `message_start`. That echo is when it is read.
 *
 * When the session is busy is the agent's to say, never guessed from a
 * quiet stream. agent_end is not the end where the CLI has agent_settled
 * (pi >= 0.80.4): compaction and its retry run after it. A compaction is
 * work whenever it runs. A prompt a command or extension answered without
 * the model - which emits no agent events at all - ends on omp's
 * prompt_result or, for pi, on its own get_state saying it is not running.
 *
 * Written against pi 0.x (docs/rpc.md in the installed package) and
 * omp live on this machine, probed 2026-09.
 */

const MAX_OUTPUT = 32_000;
const clip = (s, n = MAX_OUTPUT) => (typeof s === 'string' && s.length > n ? s.slice(0, n) + `\n… (${s.length - n} more characters)` : s);

/** Tools that spawn a child agent - their card is the parent. */
const SUBAGENT_TOOLS = new Set(['task', 'agent', 'subagent', 'spawn_agent', 'dispatch']);

/** A turn this driver opened - a prompt, or a cycle the agent began itself - as opposed to one of helm's own queue tickets. */
const isDriverTurn = (turnId) => /^(turn|wake)-/.test(String(turnId));

const contentText = (content) =>
  Array.isArray(content) ? content.map((b) => (b?.type === 'text' ? b.text : '')).filter(Boolean).join('\n') : '';

/** Helm attachments as pi's ImageContent; other kinds are dropped. */
const imagesOf = (attachments) => (attachments ?? [])
  .filter((a) => String(a?.mime ?? '').startsWith('image/') && a?.data)
  .map((a) => ({ type: 'image', data: a.data, mimeType: a.mime }));

class PiRpcDriver extends Driver {
  get confirmsInputWrites() { return true; }
  #pipe = null;
  #hosted = false;
  #exited = null;
  #seq = 0;
  /** request id -> resolve, for commands we sent */
  #calls = new Map();
  /** extension_ui_request id -> the request itself */
  #requests = new Map();
  /** Helm's Pi extension named the dialog that comes next; see #dialogState */
  #dialogKey;
  /** toolCallId -> buffered argument JSON so far */
  #toolArgs = new Map();
  /** contentIndex -> open text/thinking item id */
  #blocks = new Map();
  /** content index -> item id of every text block of this message, open or ended */
  #started = new Map();
  /** contentIndex that streamed this message (vs. arrived only in the end snapshot) */
  #seen = new Set();
  /** contentIndex already emitted whole from a snapshot */
  #done = new Set();
  #msgSeq = 0;
  /** Keeps an item id here apart from those that an earlier Helm or Pi process gave. */
  #tag = randomUUID().slice(0, 4);
  #turnId = null;
  /** prompts sent but not yet settled, oldest first - followUps queue */
  #turnQueue = [];
  /** compaction item currently open, if any */
  #compacting = null;
  /** a compact() call in flight - work with no turn of its own */
  #manualCompact = false;
  /** prompts written whose acceptance has not come back yet */
  #inFlight = new Set();
  /** prompt call id -> turnId, for omp's prompt_result */
  #promptCalls = new Map();
  #legacyPromptTickets = new Map();
  #followUps = new Map();
  #recoveredPrompts = new Map();
  /** messages steered into the running reply and not read yet, oldest first */
  #steers = [];
  /** clear_queue drops queued messages (pi >= spec.clearQueueSince) */
  #clearsQueue = false;
  /**
   * This CLI ends a cycle with agent_settled, so agent_end is not the end.
   * Learnt from the version (pi >= spec.settledSince) or from the first
   * agent_settled seen; until then agent_end settles, as older CLIs need.
   */
  #settles = false;
  /** user-message cycle in flight (agent_start .. agent_settled) */
  #working = false;
  #interrupting = false;
  /** Pi can start a follow-up before it settles both prompts. Keep its errors by reply. */
  #replyTurnId;
  #replyEnded = false;
  #replyFailures = new Map();
  #replyPrompts = new Map();
  #idleAfterRead = false;
  /** what all model calls of the reply used so far, for the turn summary */
  #usage = null;
  /** the usage of the message in flight; the next one of it replaces this */
  #callUsage = null;
  /** a message of this cycle was counted, so agent_end only repeats it */
  #counted = false;
  #commands = [];
  /** resolves when the start-up command/level probes have answered */
  #ready = null;
  /** the start in flight, so concurrent callers share it */
  #starting = null;

  constructor(spec, opts) {
    super({ engine: spec.engine, ...opts });
    this.spec = spec;
  }

  get args() {
    const a = [...(this.engine === 'pi' ? piChatArgs(this.profileArgs) : this.profileArgs), '--mode', 'rpc'];
    if (this.engine === 'pi' && this.mode === 'guard-off') a.push('--bash-guard-disabled');
    if (this.model) a.push('--model', this.model);
    if (this.effort) a.push('--thinking', this.effort);
    // Resume is an id, not a path - a path would create an empty session at
    // that location when the file is gone.
    if (this.engineSessionId) a.push('--session', this.engineSessionId);
    return a;
  }

  /**
   * One start at a time. The pipe is bound before the start-up reads have
   * answered, so a second caller - the palette asking for commands while
   * the first message starts the agent - waits for the same start rather
   * than spawn a second process or prompt a half-started one.
   */
  async start() {
    if (this.#starting) return this.#starting;
    if (this.#pipe) return;
    this.#starting = this.#start().finally(() => { this.#starting = null; });
    return this.#starting;
  }

  async #start() {
    const numbered = this.deliveryMode();
    if (!numbered) assertFolder(this);
    if (this.spec.min) void checkVersion(this.engine, this.cmd, this.env, this.spec.min, this.log);
    // Whether agent_end is the end has to be known before the first one
    // arrives, so start waits for the answer. It runs beside the spawn and
    // is cached per binary, so only a daemon's first start pays for it.
    const settles = (this.spec.settledSince && !this.#settles) || this.spec.clearQueueSince
      ? cliVersion(this.cmd, this.env).then((v) => {
          if (!v) return;
          if (this.spec.settledSince && !semverLess(v, this.spec.settledSince)) this.#settles = true;
          if (this.spec.clearQueueSince) this.#clearsQueue = !semverLess(v, this.spec.clearQueueSince);
        }, () => {})
      : null;

    if (this.procId && this.procHost?.hasProc(this.procId)) {
      const pipe = this.procHost.procPipe(this.procId);
      if (pipe) {
        await settles;
        return this.#adoptPipe(pipe);
      }
    }

    if (numbered) assertFolder(this);
    let pipe = null;
    if (this.procId && this.procHost) {
      await this.procHost.openProc(this.procId, {
        cmd: this.cmd, args: this.args, cwd: this.cwd, env: this.env,
      });
      pipe = this.procHost.procPipe(this.procId);
      if (!pipe) throw new Error('could not attach to the agent process host');
    }
    this.#hosted = !!pipe;
    if (!pipe) {
      const child = spawn(this.cmd, this.args, {
        cwd: this.cwd,
        env: { ...process.env, ...this.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      pipe = this.#localPipe(child);
    }
    this.#bindPipe(pipe);

    // There is no handshake to wait on: commands are accepted as soon as the
    // process is up. Read the state the session already has - a resumed one
    // reports its id, model and whether it is mid-run.
    const state = await this.#call('get_state');
    if (state?.success) {
      const d = state.data ?? {};
      this.engineSessionId = d.sessionId ?? this.engineSessionId;
      this.info = {
        // `provider/id` is the selector pi itself takes - the bare id loses
        // which account it runs through.
        model: (d.model?.provider && d.model?.id ? `${d.model.provider}/${d.model.id}` : d.model?.id) ?? this.model,
        effort: d.thinkingLevel ?? this.effort,
      };
      if (d.isStreaming) {
        this.#working = true;
        this.push('status', { status: 'working' });
      }
      if (d.sessionName) this.push('title', { title: d.sessionName });
    }
    await settles;
    this.#ready = Promise.all([
      this.#call('get_commands').then((r) => {
        if (r?.success) this.#commands = this.#palette(r.data?.commands ?? []);
      }),
      this.#call('get_available_thinking_levels').then((r) => {
        if (r?.success && this.info) this.info.efforts = r.data?.levels ?? [];
      }),
    ]);
    this.emit('init', this.info ?? { model: this.model, effort: this.effort });
  }

  /**
   * The pickers the session can offer: the model list lives in models.js,
   * but the effort ladder the live agent answered is the truth for the
   * model it is running - surface it when the probe answered.
   */
  catalog() {
    const efforts = this.info?.efforts;
    return { ...(efforts?.length ? { efforts } : {}), current: this.info?.model ?? null,
      ...(this.permissionControl === 'bash-guard' ? { modes: BASH_GUARD_MODES } : {}) };
  }

  async availableCommands() {
    await this.start();
    await this.#ready;
    return this.#commands;
  }

  #palette(commands) {
    return (commands ?? [])
      .filter((c) => c?.name)
      .map((c) => ({
        name: c.name,
        description: c.description,
        source: c.source ?? this.engine,
      }));
  }

  // -------------------------------------------------------------- transport

  #localPipe(child) {
    child.stdin.on('error', err => this.push('error', { message: `Could not send input to ${this.engine}: ${err.message}`, kind: 'input' }));
    child.stderr.setEncoding('utf8');
    let tail = '';
    child.stderr.on('data', (d) => {
      this.heartbeat();
      tail = (tail + d).slice(-4000);
      if (process.env.HELM_DEBUG_DRIVER) process.stderr.write(d);
    });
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

  #bindPipe(pipe) {
    this.#pipe = pipe;
    this.#exited = new Promise((resolve) => {
      pipe.onExit(({ code, signal, stderr, memory }) => {
        this.#pipe = null;
        for (const resolve of this.#calls.values()) resolve(null);
        this.#calls.clear();
        for (const requestId of [...this.pending.keys()]) {
          clearTimeout(this.#requests.get(requestId)?.timer);
          this.push('permission.resolved', { requestId, decision: 'cancelled' });
        }
        if (memory) this.push('error', { message: MEMORY_STOP, kind: 'exit' });
        else if (code && code !== 0 && !this.killed) {
          this.push('error', { message: `${this.engine} exited with code ${code}${stderr ? `: ${stderr}` : ''}`, kind: 'exit' });
        }
        // Every turn still open dies with the process - a queued followUp
        // as much as the live one.
        const open = [...new Set([this.#turnId, ...this.#turnQueue].filter(Boolean))];
        this.#turnQueue = [];
        this.#turnId = null;
        this.#resetReplyFailures();
        this.#replyPrompts.clear();
        this.#working = false;
        this.#manualCompact = false;
        this.#inFlight.clear();
        this.#promptCalls.clear();
        this.#legacyPromptTickets.clear();
        this.#followUps.clear();
        for (const { text, inputId, legacyEcho } of this.#steers.splice(0)) {
          const failure = legacyEcho ? { error: `${this.spec.label} exited before reading this message.` }
            : { error: `${this.spec.label} stopped before confirming this message.`, deliveryUncertain: true };
          this.push('input.failed', { text, inputId, ...failure });
        }
        if (this.#compacting) {
          this.push('item.done', { id: this.#compacting, status: 'error' });
          this.#compacting = null;
        }
        for (const turnId of open) {
          this.push('turn.done', { turnId, status: 'error', error: `${this.engine} exited`,
            ...(this.deliveryMode() ? { deliveryUncertain: true } : {}) });
        }
        this.push('status', { status: 'exited', code, signal, ...(memory ? { memory: true } : {}) });
        resolve({ code });
      });
    });
    let buf = '';
    pipe.onData((chunk) => {
      this.heartbeat();
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        try {
          const m = JSON.parse(line);
          if (process.env.HELM_DEBUG_DRIVER) this.log(`${this.engine} <- ${line.slice(0, 300)}`);
          this.#onMessage(m);
        }
        catch { this.log(`${this.engine}: ${line.slice(0, 200)}`); }
      }
      if (this.#idleAfterRead) {
        this.#idleAfterRead = false;
        this.#maybeIdle();
      }
    });
  }

  /**
   * Rebind a process the host kept across a restart. Its state is intact -
   * the session is loaded, a turn may still be running - so recover what
   * the event log still holds open, listen, and let get_state say whether
   * it really is still running.
   */
  async #adoptPipe(pipe) {
    this.#hosted = true;
    const events = this.resumeEvents?.() ?? [];
    const open = this.openTurn?.() ?? null;
    if (open && !isDriverTurn(open)) {
      // helm's own ticket, never echoed: the echo goes out before the
      // prompt is written, so this message never reached the agent. A
      // /compact ticket is the exception - compact() writes no echo.
      const ticket = events.findLast((e) => e.type === 'turn.start' && e.turnId === open);
      if (ticket?.compact == null) {
        this.push('turn.done', { turnId: open, status: 'interrupted', error: 'helm restarted before this message reached the agent' });
      }
    }
    this.#turnId = open && isDriverTurn(open) ? open : null;
    if (this.#turnId) { this.#working = true; this.#turnQueue = [this.#turnId]; }
    const closed = new Set(events.filter(e => ['turn.receipt', 'turn.done', 'turn.accept', 'turn.remove'].includes(e.type)).map(e => e.turnId));
    const writes = new Map(events.filter(e => e.type === 'turn.deliver').map(e => [e.turnId, e]));
    const prompts = new Map(events.filter(e => e.type === 'turn.start' && e.tentative && e.inputId).map(e => [e.inputId, e]));
    const helpers = new Map(events.filter(e => e.type === 'turn.start' && e.source === 'agent').map(e => [e.turnId, e.messageId]));
    for (const [inputId, e] of this.deliveryMode() ? writes : []) {
      if (e.requeued || !e.clientId || closed.has(inputId)) continue;
      const prompt = prompts.get(inputId);
      this.#recoveredPrompts.set(`helm-input-${e.clientId}`, { inputId, turnId: prompt?.turnId,
        queued: prompt?.followUp !== false, agentMessageId: prompt ? undefined : helpers.get(inputId) });
    }
    this.#restoreItems();
    this.#bindPipe(pipe);
    for (const e of this.pendingEvents?.() ?? []) {
      this.#requests.set(e.requestId, { id: e.requestId, method: e.dialogMethod });
      this.pending.set(e.requestId, e);
      this.#closeInTime(e);
    }
    // Whatever the process said while nobody listened is replayed first;
    // the state read lands after it. Then the agent's own word decides -
    // the record's remembered status may be stale either way.
    const state = await this.#call('get_state');
    if (!state?.success || !this.#pipe) return;
    await Promise.all([...this.#recoveredPrompts.keys()].map(async id => {
      const receipt = await pipe.receipt?.(id);
      if (receipt) this.#recoverPrompt(receipt);
    }));
    const d = state.data ?? {};
    this.#takeState(d);
    if (d.isStreaming || d.isCompacting) {
      this.#working = !!d.isStreaming || this.#working;
      this.push('status', { status: this.pending.size ? 'blocked' : 'working' });
      return;
    }
    if (this.pending.size) { this.push('status', { status: 'blocked' }); return; }
    // Not running, nothing asked, yet a turn is open: it ended while no
    // daemon was listening and its end was lost on the way.
    this.#working = false;
    for (const { inputId } of this.#recoveredPrompts.values()) this.push('input.unconfirmed', { inputId });
    if (this.#turnQueue.length) this.#settleTurns(this.#turnQueue.length, 'ok');
    else this.push('status', { status: 'idle' });
  }

  /** The message that Pi was writing, so that its end does not show it a second time. */
  #restoreItems() {
    const items = this.itemsOf(this.#turnId);
    this.#usage = (this.resumeEvents?.() ?? []).findLast((e) => e.type === 'reply.usage' && e.turnId === this.#turnId)?.usage ?? null;
    const part = (id) => /^[mk](.+):(\d+)$/.exec(id) ?? [];
    const message = part(items.findLast((e) => ['text', 'thinking'].includes(e.kind))?.id)[1];
    for (const e of items) {
      if (e.name === 'compact') { if (e.open) this.#compacting = e.id; continue; }
      const [, of, index] = part(e.id);
      if (!of || of !== message) continue;
      this.#seen.add(Number(index));
      this.#started.set(Number(index), e.id);
      if (e.open) this.#blocks.set(Number(index), e.id);
    }
  }

  #write(obj, receiptId, written) {
    if (!this.#pipe) throw new Error(`${this.engine} is not running`);
    confirmInputWrite(written, this.#pipe.write(JSON.stringify(obj) + '\n', receiptId, typeof written === 'function'));
  }

  /**
   * A command and its response. Reads give up after 20s; a prompt (its
   * answer can wait behind a pre-prompt compaction) and a compaction are
   * work, so they wait as long as the work does - or until the exit.
   */
  #call(type, fields = {}, { timeout = 20_000, id = `helm-${++this.#seq}`, receiptId, written } = {}) {
    return new Promise((resolve) => {
      const timer = timeout ? setTimeout(() => { if (this.#calls.delete(id)) resolve(null); }, timeout) : null;
      timer?.unref?.();
      this.#calls.set(id, response => { clearTimeout(timer); resolve(response); });
      try { this.#write({ id, type, ...fields }, receiptId, written); }
      catch (e) { clearTimeout(timer); this.#calls.delete(id); resolve(null); }
    });
  }

  // ----------------------------------------------------------------- verbs

  async send(text, identity = {}) {
    await this.#bringUp();
    return this.#prompt(text, { message: text }, identity);
  }

  async sendWithAttachments(text, attachments, identity = {}) {
    const images = imagesOf(attachments);
    if (!images.length) return this.send(text || '(empty message)', identity);
    await this.#bringUp();
    return this.#prompt(text, { message: text || '', images }, identity);
  }

  /** Starting the agent is part of answering: working from here, idle again if it fails. */
  async #bringUp() {
    if ((!this.#pipe || this.#starting) && !this.pending.size) this.push('status', { status: 'working' });
    try {
      await this.start();
    } catch (err) {
      if (this.status !== 'exited' && !this.#busy() && !this.pending.size) this.push('status', { status: 'idle' });
      throw err;
    }
  }

  #wake() {
    const turnId = `wake-${randomUUID().slice(0, 8)}`;
    this.#turnQueue.push(turnId);
    this.#turnId = turnId;
    this.#usage = null;
    this.push('turn.start', { turnId, text: '', wake: true });
  }

  /** Ask to write. A refusal, for example by a Stop while Pi started, leaves nothing to work on. */
  #mayWrite(beforeWrite) {
    try { return beforeWrite?.(); }
    catch (error) { this.#maybeIdle(); throw error; }
  }

  async #prompt(text, fields, { inputId, clientId, beforeWrite, numbered = this.deliveryMode() }) {
    const written = this.#mayWrite(beforeWrite);
    // A Stop with no reply open must not mark this one as stopped.
    if (!this.#busy()) this.#interrupting = false;
    const turnId = `turn-${randomUUID().slice(0, 8)}`;
    const receiptId = numbered && clientId ? `helm-input-${clientId}` : undefined;
    const id = receiptId || `helm-${++this.#seq}`;
    const startedBefore = this.#working;
    if (numbered && startedBefore) this.#followUps.set(turnId, receiptId);
    this.#turnQueue.push(turnId);
    this.#turnId ??= turnId;
    this.#replyPrompts.set(turnId, numbered ? null : text.trim());
    // Only a fresh cycle clears the counters; a followUp queued behind a
    // live turn must not zero the usage that turn is still accumulating.
    if (!this.#working) this.#usage = null;
    this.push('turn.start', { turnId, text, inputId, tentative: true, followUp: startedBefore });
    if (!this.pending.size) this.push('status', { status: 'working' });
    this.#inFlight.add(turnId);
    this.#promptCalls.set(id, turnId);
    if (!numbered && inputId?.startsWith('local-message-')) {
      this.#legacyPromptTickets.set(turnId, { inputId, followUp: startedBefore });
    }
    // A prompt sent while the agent is running is queued behind the current
    // cycle rather than steering it - followUp is helm's send-while-busy
    // semantics. Commands (/name) execute immediately either way.
    const r = await this.#call('prompt', {
      ...fields,
      ...(startedBefore ? { streamingBehavior: 'followUp' } : {}),
    }, { timeout: 0, id, receiptId, written });
    this.#inFlight.delete(turnId);
    if (r && !r.success) {
      this.#promptCalls.delete(id);
      this.push('error', { message: r.error ?? `${this.engine} refused the prompt`, kind: 'turn' });
      this.#turnDone('error', r.error, turnId);
      if (receiptId) void this.#pipe?.receipt?.(receiptId, true);
      return;
    }
    // Accepted. Usually the model is already running it; an extension
    // command or input handler may instead have answered it outright, and
    // then no agent event will ever come to end it. Ask rather than wait.
    if (r?.success && this.spec.stateProbe && !startedBefore && !this.#working && this.#turnQueue[0] === turnId) {
      const state = await this.#call('get_state');
      if (state?.success && !state.data?.isStreaming && !state.data?.isCompacting
          && !this.#working && this.#turnQueue[0] === turnId && !this.pending.size) {
        this.#promptCalls.delete(id);
        this.#turnDone('ok', undefined, turnId);
      }
    }
  }

  acceptsImages() { return true; }

  /**
   * A message for the reply in flight, read after the current step (see
   * the header). It goes as a prompt with streamingBehavior 'steer', not
   * as the `steer` command: if the reply ends first, the prompt starts a
   * cycle of its own instead of waiting unread for the next prompt. The
   * response to that request identifies which message the agent took.
   */
  async steer(text, attachments = [], { inputId, clientId, beforeWrite, legacyEcho = !beforeWrite, agentMessageId } = {}) {
    if (!this.#pipe || !this.#working) {
      throw Object.assign(new Error(`${this.spec.label} has no reply to add this message to.`), { deliveryNotSent: true });
    }
    const images = imagesOf(attachments);
    const message = text || (images.length ? '' : '(empty message)');
    const receiptId = !legacyEcho && clientId && `helm-input-${clientId}`;
    const callId = receiptId || `helm-${++this.#seq}`;
    // Recorded before the call: the echo can come before the answer.
    const entry = { text: message, inputId, callId, receiptId, legacyEcho, agentMessageId, sent: null, taken: false };
    const written = beforeWrite?.();
    this.#steers.push(entry);
    entry.sent = this.#call('prompt', {
      message, ...(images.length ? { images } : {}), streamingBehavior: 'steer',
    }, { timeout: 0, id: callId, receiptId, written });
    const r = await entry.sent;
    if (!this.#steers.includes(entry)) return; // read already, or failed with the exit
    if (r?.success) {
      entry.taken = true;
      // An input handler took it: no echo will come, and no reply waits for it.
      if (r.data?.disposition === 'handled') this.#steerRead(entry);
      return;
    }
    this.#steers.splice(this.#steers.indexOf(entry), 1);
    if (r && receiptId) await this.#pipe?.receipt?.(receiptId, true);
    if (r && receiptId && !agentMessageId) {
      this.push('input.failed', { inputId, error: r.error || `${this.spec.label} did not take the message.` });
      return;
    }
    // A refusal leaves the helper unread. Let the queue send it after the reply.
    throw Object.assign(new Error(r?.error ?? `${this.spec.label} did not take the message.`), { deliveryNotSent: !!r });
  }

  /** The agent read a steered message: from here it is part of the conversation. */
  #steerRead(entry) {
    const at = this.#steers.indexOf(entry);
    if (at < 0) return;
    this.#steers.splice(at, 1);
    this.push('input.consumed', { text: entry.text, inputId: entry.inputId });
    if (entry.receiptId) void this.#pipe?.receipt?.(entry.receiptId, true);
  }

  /** An echo identifies the next prompt in Pi's queue when no steer can share it. */
  #onUserMessage(message) {
    const text = (typeof message?.content === 'string' ? message.content : contentText(message?.content)).trim();
    const at = Math.max(0, this.#turnQueue.indexOf(this.#replyTurnId ?? this.#turnId));
    const prompts = this.#turnQueue.slice(at).filter(id => this.#replyPrompts.has(id));
    if (!this.deliveryMode()) {
      const entry = this.#steers.find(e => e.legacyEcho && e.text.trim() === text);
      if (entry) { this.#steerRead(entry); return; }
      const reply = prompts.find(id => this.#replyPrompts.get(id) === text)
        ?? (this.engine === 'pi' && !this.#steers.length ? prompts[0] : undefined);
      if (reply) {
        this.#legacyPromptRead(reply);
        this.#replyPrompts.delete(reply);
        this.#replyTurnId = reply;
        this.#replyEnded = false;
      }
      return;
    }
    const messageId = /^\[Helm agent message ([a-f0-9]{32})\]/m.exec(text)?.[1];
    if (messageId) for (const [id, prompt] of this.#recoveredPrompts) {
      if (prompt.agentMessageId !== messageId) continue;
      this.#recoveredPrompts.delete(id);
      this.push('input.consumed', { inputId: prompt.inputId });
      void this.#pipe?.receipt?.(id, true);
      return;
    }
    // A single queued steer with its own successful response takes the
    // echo only when no ordinary prompt is waiting for an echo too.
    if (this.#steers.length) {
      const entry = this.#steers.find(e => messageId && e.agentMessageId === messageId || e.legacyEcho && e.text.trim() === text);
      if (entry) { this.#steerRead(entry); return; }
      if (this.#steers.length === 1 && !this.#replyPrompts.size && this.#steers[0].taken) this.#steerRead(this.#steers[0]);
      return;
    }
    const reply = prompts[0];
    if (!reply) return;
    this.#replyPrompts.delete(reply);
    this.#replyTurnId = reply;
    this.#replyEnded = false;
    this.#confirmFollowUp(reply);
  }

  #confirmFollowUp(turnId) {
    if (!this.#followUps.has(turnId) || this.#steers.length) return;
    const receipt = this.#followUps.get(turnId);
    this.#followUps.delete(turnId);
    this.push('input.receipt', { turnId });
    if (receipt) void this.#pipe?.receipt?.(receipt, true);
  }

  #legacyPromptRead(turnId) {
    const prompt = this.#legacyPromptTickets.get(turnId);
    if (!prompt) return;
    this.#legacyPromptTickets.delete(turnId);
    this.push('input.receipt', { turnId, inputId: prompt.inputId });
  }

  /**
   * Pi keeps steered messages it has not read through an abort, and puts
   * them in front of the next prompt. Helm takes them back on a stop, so
   * Pi must drop them too. OMP has no way to drop them: it runs them in a
   * new cycle after the abort.
   */
  get dropsHandedOnInterrupt() { return this.#clearsQueue; }

  get pendingSteerInputs() {
    return this.#pendingSteers().map(entry => entry.inputId);
  }

  #pendingSteers() {
    const recovered = [...this.#recoveredPrompts].filter(([, entry]) => !entry.turnId)
      .map(([receiptId, entry]) => ({ ...entry, receiptId, recovered: true }));
    return [...this.#steers, ...recovered];
  }

  /** Pull unread input back from Pi's queue. */
  async withdrawQueuedSteers(inputId, canRestore) {
    const unavailable = () => new Error('Pi still holds this message. Try reading the inbox after its current step.');
    if (!this.#pipe || !this.#clearsQueue || this.#steers.some(entry => !entry.taken)) throw unavailable();
    const probe = await this.#call('get_state');
    const entries = this.#pendingSteers();
    if (!entries.some(entry => entry.inputId === inputId)) return [];
    // Pi clears the whole queue. Leave it alone if any other queued
    // prompt cannot go back to Helm with its full payload.
    if (probe?.data?.pendingMessageCount !== entries.length || this.#followUps.size
      || entries.some(entry => entry.inputId !== inputId && !canRestore(entry.inputId))) throw unavailable();
    const result = await this.#call('clear_queue');
    if (!result?.success || !Array.isArray(result.data?.steering)) throw unavailable();
    const remaining = this.#pendingSteers();
    const pulled = [];
    for (const text of result.data.steering) {
      const messageId = /^\[Helm agent message ([a-f0-9]{32})\]/m.exec(text)?.[1];
      const index = remaining.findIndex(entry => entry.recovered
        ? messageId && entry.agentMessageId === messageId
        : entry.text === text);
      if (index >= 0) pulled.push(remaining.splice(index, 1)[0]);
    }
    const cleared = new Set(pulled.map(entry => entry.inputId));
    this.#steers = this.#steers.filter(entry => !cleared.has(entry.inputId));
    await Promise.all(pulled.map(entry => {
      if (entry.recovered) this.#recoveredPrompts.delete(entry.receiptId);
      return entry.receiptId && this.#pipe?.receipt?.(entry.receiptId, true, true);
    }));
    return [...cleared];
  }

  /**
   * Pi reads a steer only after the tool batch, so the owner's message stops
   * the step and goes as the next prompt (owner, 2026-11-20). OMP's steer
   * already moves a running bash to the background and is read at once.
   */
  get stopsForNow() { return this.engine !== 'omp'; }

  /**
   * Answer an extension dialog. The wire shape depends on the method the
   * extension called: confirm wants `confirmed`, select/input/editor want
   * `value`, and any of them may take `cancelled`.
   */
  async answer(requestId, decision) {
    const req = this.pending.get(requestId);
    const raw = this.#requests.get(requestId);
    if (!req || !raw) throw Object.assign(new Error('This request is no longer open.'), { deliveryNotSent: true });
    let response;
    if (decision.option === 'deny') {
      response = raw.method === 'confirm' ? { confirmed: false } : { cancelled: true };
    } else if (raw.method === 'confirm') {
      response = { confirmed: true };
    } else {
      // select, input, editor: the picked label or the typed text. The
      // QuestionSheet puts it in answers keyed by the question we sent.
      const answers = decision.answers ?? {};
      const value = answers[req.title] ?? Object.values(answers)[0] ?? decision.message ?? '';
      response = { value };
    }
    this.#write({ type: 'extension_ui_response', id: raw.id, ...response });
    this.#closeCard(requestId, decision.option);
  }

  /** Pi goes on by itself when the time for an answer is over, and does not say so. */
  #closeInTime({ requestId, expiresAt }) {
    if (!expiresAt) return;
    const timer = setTimeout(() => this.#closeCard(requestId), Math.max(0, Math.min(expiresAt - Date.now(), 2 ** 31 - 1)));
    timer.unref?.();
    this.#requests.get(requestId).timer = timer;
  }

  #closeCard(requestId, decision = 'cancelled') {
    clearTimeout(this.#requests.get(requestId)?.timer);
    this.#requests.delete(requestId);
    this.push('permission.resolved', { requestId, decision });
    // Another dialog may still be open; and a dialog asked from outside any
    // run (an extension command between prompts) leaves nothing working.
    this.push('status', { status: this.pending.size ? 'blocked' : this.#busy() ? 'working' : 'idle' });
  }

  /** Anything running the owner would call work: a turn, a cycle, a compaction. */
  #busy() {
    return !!(this.#turnQueue.length || this.#turnId || this.#working || this.#compacting || this.#manualCompact);
  }

  /** Idle once nothing is running and nothing is asked. */
  #maybeIdle() {
    if (!this.#busy() && !this.pending.size && this.status !== 'exited') this.push('status', { status: 'idle' });
  }

  async interrupt({ preserveNumberedSteers = false } = {}) {
    if (!this.#pipe) return;
    this.#interrupting = true;
    // Pi keeps its queue across abort. Leave numbered steers there so the
    // next turn can read them without Helm writing the same message twice.
    const keptSteers = preserveNumberedSteers;
    if (!keptSteers && (this.#steers.length || this.#followUps.size) && this.#clearsQueue) await this.#dropSteers();
    if (!this.#pipe) return;
    this.#write({ type: 'abort' });
    // Pi waits for the answer to an open question, also after an abort.
    const open = [...this.pending.keys()].filter((requestId) => this.#requests.has(requestId));
    for (const requestId of open) {
      this.#write({ type: 'extension_ui_response', id: this.#requests.get(requestId).id, cancelled: true });
      this.#closeCard(requestId);
    }
    return { keptSteers };
  }

  /**
   * Take the unread steered messages back from Pi before an abort.
   * OFF keeps the old ordered queue check. ON requires a numbered receipt.
   */
  async #dropSteers() {
    await Promise.all(this.#steers.map((e) => e.sent));
    if ((!this.#steers.length && !this.#followUps.size) || !this.#pipe) return;
    const r = await this.#call('clear_queue');
    if (!r?.success) return;
    if (Array.isArray(r.data?.steering)) {
      const unread = r.data.steering.map(text => String(text).trim());
      for (const entry of [...this.#steers]) {
        const at = unread.indexOf(entry.text.trim());
        if (at >= 0) unread.splice(at, 1);
        else if (entry.legacyEcho) this.#steerRead(entry);
      }
    }
    this.#steers = [];
  }

  #takeState(d) {
    const model = d.model?.provider && d.model?.id ? `${d.model.provider}/${d.model.id}` : d.model?.id;
    this.info = { ...this.info, ...(model ? { model } : {}),
      ...(d.thinkingLevel !== undefined ? { effort: d.thinkingLevel } : {}) };
    this.emit('init', this.info);
  }

  async #refreshSettings() {
    const state = await this.#call('get_state');
    if (!state?.success) throw new Error(state?.error || 'Pi did not report its settings.');
    this.#takeState(state.data ?? {});
  }

  async setModel(model) {
    if (!this.#pipe || !model) { this.model = model || null; return; }
    const [provider, ...rest] = model.split('/');
    const r = rest.length
      ? await this.#call('set_model', { provider, modelId: rest.join('/') })
      : await this.#call('set_model', { modelId: model });
    if (!r?.success) throw new Error(r?.error || 'Pi did not confirm the model change.');
    await this.#refreshSettings();
    this.model = this.info?.model ?? model;
  }

  async setEffort(effort) {
    if (!this.#pipe || !effort) { this.effort = effort || null; return; }
    const r = await this.#call('set_thinking_level', { level: effort });
    if (!r?.success) throw new Error(r?.error || 'Pi did not confirm the thinking change.');
    await this.#refreshSettings();
    this.effort = this.info?.effort ?? effort;
  }

  async setMode(id) {
    if (this.permissionControl !== 'bash-guard' || !BASH_GUARD_MODES.some(m => m.id === id)) throw new Error('This Pi does not offer bash-guard controls.');
    if (this.mode === id) return;
    const r = await this.#call('prompt', { message: '/bash-guard' });
    if (!r?.success) throw new Error(r?.error || 'bash-guard did not accept the command.');
    const end = Date.now() + 3500;
    while (this.mode !== id && this.#pipe && Date.now() < end) await new Promise(resolve => setTimeout(resolve, 30));
    if (this.mode !== id) throw new Error('bash-guard did not report the requested state.');
  }

  /**
   * Compaction is a command, not a prompt: no agent cycle brackets it, so
   * the session is working for as long as the command runs - a long
   * history takes well over a minute to summarise.
   */
  async compact(hint, { beforeWrite } = {}) {
    await this.#bringUp();
    const written = this.#mayWrite(beforeWrite);
    this.#manualCompact = true;
    if (!this.pending.size) this.push('status', { status: 'working' });
    let r;
    try {
      r = await this.#call('compact', hint ? { customInstructions: hint } : {}, { timeout: 0, written });
    } finally {
      this.#manualCompact = false;
    }
    if (r && !r.success) this.push('error', { message: r.error ?? `${this.engine} could not compact`, kind: 'compact' });
    this.#maybeIdle();
    if (!r?.success) throw new Error(r?.error ?? 'Pi could not compact this chat.');
    return { accepted: true };
  }

  async kill() {
    this.killed = true;
    const pipe = this.#pipe;
    if (!pipe) return;
    for (const requestId of [...this.pending.keys()]) {
      try { await this.answer(requestId, { option: 'deny' }); } catch { /* already gone */ }
    }
    try { pipe.end(); } catch { /* closed */ }
    const done = await waitForExit(this.#exited, 3000);
    if (!done) pipe.kill('SIGTERM');
    const done2 = await waitForExit(this.#exited, 2000);
    if (!done2) pipe.kill('SIGKILL');
    await waitForExit(this.#exited, 2000);
  }

  /** Keep a hosted process alive while this daemon is being replaced. */
  async suspend() {
    for (const { timer } of this.#requests.values()) clearTimeout(timer);
    if (this.#hosted && this.#pipe) {
      this.#pipe.detach();
      this.#pipe = null;
      return;
    }
    return this.kill();
  }

  // ------------------------------------------------------------- the stream

  #recoverPrompt(m) {
    const prompt = this.#recoveredPrompts.get(m.id);
    if (!prompt || m.command !== 'prompt' || typeof m.success !== 'boolean') return;
    if (m.success && prompt.queued && (m.disposition ?? m.data?.disposition) !== 'handled') return;
    this.#recoveredPrompts.delete(m.id);
    const { inputId, turnId } = prompt;
    if (!m.success) this.push('input.failed', { inputId, error: m.error || `${this.spec.label} did not take the message.` });
    else if (turnId) this.push('input.receipt', { turnId, inputId, complete: !this.#turnQueue.includes(turnId) });
    else this.push('input.consumed', { inputId });
    void this.#pipe?.receipt?.(m.id, true);
  }

  #onMessage(m) {
    // A command response, correlated by id.
    if (m.type === 'response') {
      const resolve = m.id !== undefined ? this.#calls.get(m.id) : null;
      if (resolve) {
        // Settlement can arrive in the same read as the prompt response.
        // Record acceptance before the next event, not when the caller resumes.
        if (m.success && m.command === 'prompt') {
          const turnId = this.#promptCalls.get(m.id);
          this.#inFlight.delete(turnId);
          const legacy = this.#legacyPromptTickets.get(turnId);
          if (legacy && (!legacy.followUp || m.data?.disposition === 'handled')) this.#legacyPromptRead(turnId);
          if (turnId && this.deliveryMode() && (!this.#followUps.has(turnId) || m.data?.disposition === 'handled')) {
            this.#followUps.delete(turnId);
            this.push('input.receipt', { turnId });
            if (m.id.startsWith('helm-input-')) void this.#pipe?.receipt?.(m.id, true);
          }
          const steered = this.#steers.find(entry => entry.callId === m.id);
          if (steered && !steered.legacyEcho) {
            steered.taken = true;
            if (m.data?.disposition === 'handled') this.#steerRead(steered);
          }
        }
        this.#calls.delete(m.id);
        resolve(m);
        return;
      }
      this.#recoverPrompt(m);
      // omp answers a prompt at once and reports a later failure as a
      // second response under the same id.
      const steer = m.success === false && m.id !== undefined ? this.#steers.find((e) => e.callId === m.id) : null;
      if (steer) {
        this.#steers.splice(this.#steers.indexOf(steer), 1);
        this.push('input.failed', { text: steer.text, inputId: steer.inputId, error: m.error || `${this.spec.label} did not take the message.` });
      }
      return;
    }
    switch (m.type) {
      // omp's hello; pi emits nothing until asked.
      case 'ready': return;
      case 'available_commands_update':
        this.#commands = this.#palette(m.commands);
        return;
      case 'agent_start':
        // A cycle with no prompt of ours behind it is the agent working on
        // its own (a background task or an extension continuing). It is a
        // turn of its own, ended by the cycle's own agent_settled - never by
        // a quiet stream.
        if (!this.#working && !this.#turnQueue.length && !this.#turnId) this.#wake();
        if (this.#replyTurnId === undefined) this.#replyTurnId = this.#turnId;
        else if (this.#replyEnded) {
          const at = this.#turnQueue.indexOf(this.#replyTurnId);
          this.#replyTurnId = at >= 0 ? this.#turnQueue[at + 1] ?? null : null;
          this.#confirmFollowUp(this.#replyTurnId);
        } else this.#replyFailures.delete(this.#replyTurnId);
        this.#replyEnded = false;
        this.#counted = false;
        this.#working = true;
        if (!this.pending.size) this.push('status', { status: 'working' });
        return;
      case 'agent_end': {
        // The final messages carry the last word on text and usage - a
        // model that does not stream deltas still reports them here.
        const last = Array.isArray(m.messages) ? m.messages.filter((x) => x?.role === 'assistant').at(-1) : null;
        const reply = this.#replyTurnId === undefined ? this.#turnId : this.#replyTurnId;
        if (last?.stopReason === 'error' && reply) {
          this.#replyFailures.set(reply, last.errorMessage || 'The AI service did not finish this reply.');
        }
        this.#replyEnded = !m.willRetry && !m.willContinue;
        if (!this.#counted) for (const x of m.messages ?? []) if (x?.role === 'assistant') this.#count(x.usage);
        if (last) this.#onAssistantSnapshot(last, true);
        // willRetry (pi) / willContinue (omp) mean the cycle is not over.
        if (m.willRetry || m.willContinue) return;
        // pi follows with agent_settled once compaction, its retry and any
        // queued continuation are done; until then the turn is running.
        if (this.#settles) return;
        // omp never sends agent_settled; agent_end with no continuation
        // flagged settles the turn.
        return this.#settled();
      }
      case 'agent_settled':
        this.#settles = true;
        return this.#settled(true, m.aborted);
      case 'turn_start': case 'turn_end':
        return; // the model+tool loop inside one agent cycle
      case 'message_start':
        if (m.message?.role === 'user') this.#onUserMessage(m.message);
        if (this.deliveryMode() && m.message?.role === 'assistant') {
          const reply = this.#replyTurnId ?? this.#turnId;
          this.#replyPrompts.delete(reply);
          this.#confirmFollowUp(reply);
        }
        this.#msgSeq += 1;
        this.#blocks = new Map();
        this.#started = new Map();
        this.#seen = new Set();
        this.#done = new Set();
        // The message at message_start can already carry partial text; only
        // tool inputs are authoritative this early.
        this.#onAssistantSnapshot(m.message, false);
        return;
      case 'message_update': {
        if (m.usage) this.#callUsage = m.usage;
        return this.#onDelta(m.assistantMessageEvent);
      }
      case 'message_end':
        // Close any content block still open, then apply the final message
        // (complete tool inputs, final text) as the authoritative snapshot.
        for (const id of this.#blocks.values()) this.push('item.done', { id, status: 'ok' });
        this.#blocks.clear();
        if (!['user', 'toolResult'].includes(m.message?.role)) this.#count(m.message?.usage ?? this.#callUsage);
        this.#onAssistantSnapshot(m.message, true);
        return;
      case 'tool_execution_start': {
        if (this.deliveryMode()) {
          const reply = this.#replyTurnId ?? this.#turnId;
          this.#replyPrompts.delete(reply);
          this.#confirmFollowUp(reply);
        }
        const kind = SUBAGENT_TOOLS.has(m.toolName) ? 'subagent' : 'tool';
        this.#toolArgs.delete(m.toolCallId);
        this.push('item.start', {
          id: m.toolCallId, kind, turnId: this.#turnId,
          name: m.toolName, input: m.args ?? {},
        });
        return;
      }
      case 'tool_execution_update': {
        const text = contentText(m.partialResult?.content);
        if (text) this.push('item.update', { id: m.toolCallId, output: clip(text) });
        return;
      }
      case 'tool_execution_end': {
        const text = contentText(m.result?.content);
        this.push('item.done', {
          id: m.toolCallId,
          status: m.isError ? 'error' : 'ok',
          output: clip(text),
        });
        return;
      }
      case 'extension_ui_request': return this.#onUiRequest(m);
      case 'extension_error':
        this.push('error', { message: m.error ?? m.message ?? 'extension error', kind: 'extension' });
        return;
      // pi says compaction_*, omp auto_compaction_*. Either way it is the
      // agent working - also when it runs after the turn's agent_end.
      case 'compaction_start': case 'auto_compaction_start': {
        if (this.#compacting) this.push('item.done', { id: this.#compacting, status: 'ok' });
        const id = `compact-${randomUUID().slice(0, 8)}`;
        this.#compacting = id;
        this.push('item.start', { id, kind: 'tool', turnId: this.#turnId, name: 'compact', input: {} });
        if (!this.pending.size) this.push('status', { status: 'working' });
        return;
      }
      case 'compaction_end': case 'auto_compaction_end':
        if (this.#compacting) {
          const failed = !m.aborted && !m.skipped && (m.errorMessage || m.error);
          this.push('item.done', {
            id: this.#compacting,
            status: m.aborted ? 'declined' : failed ? 'error' : 'ok',
            ...(failed ? { error: String(m.errorMessage ?? m.error) } : {}),
          });
          this.#compacting = null;
        }
        // willRetry: the prompt runs again on the compacted context.
        if (m.willRetry) this.#replyEnded = false;
        else this.#maybeIdle();
        return;
      // omp: the prompt was handled without the model (a command, an
      // extension) - no agent cycle will come to end its turn.
      case 'prompt_result': {
        const turnId = m.id !== undefined ? this.#promptCalls.get(m.id) : null;
        if (m.id !== undefined) this.#promptCalls.delete(m.id);
        if (m.agentInvoked !== false || !turnId || !this.#turnQueue.includes(turnId)) return;
        if (this.#turnQueue[0] === turnId && this.#working) return;
        return this.#turnDone('ok', undefined, turnId);
      }
      case 'auto_retry_start':
        this.#replyEnded = false;
        this.push('status', { status: 'working' });
        return;
      case 'auto_retry_end': {
        const reply = this.#replyTurnId === undefined ? this.#turnId : this.#replyTurnId;
        if (!reply) return;
        if (m.success === false) {
          const error = m.finalError || m.error;
          if (!this.#interrupting && error !== 'Retry cancelled') {
            this.#replyFailures.set(reply, error || this.#replyFailures.get(reply) || 'The AI service could not finish the reply after several attempts.');
            this.#replyEnded = true;
          }
        } else if (m.success === true) this.#replyFailures.delete(reply);
        return;
      }
      // queue_update, bash_execution_update, summarization_retry_* - client
      // plumbing the transcript does not need.
      default: return;
    }
  }

  #ask(m, card) {
    this.#requests.set(m.id, m);
    const expiresAt = m.timeout > 0 ? Date.now() + m.timeout : undefined;
    const dialogKey = this.#dialogKey;
    this.#dialogKey = undefined;
    this.push('permission.request', { requestId: m.id, dialogMethod: m.method, ...card,
      ...(expiresAt ? { expiresAt } : {}), ...(dialogKey ? { dialogKey } : {}) });
    this.push('status', { status: 'blocked' });
    this.#closeInTime({ requestId: m.id, expiresAt });
  }

  /**
   * Pi drops a dialog that its extension cancels and sends nothing. Helm's
   * own extension (helm-settings.ts) names each dialog that can be cancelled
   * just before Pi sends it, and says when it is over. The key is in the
   * event log, so it still finds the card after a restart.
   */
  #dialogState({ open, closed }) {
    if (open) { this.#dialogKey = open; return; }
    if (!closed) return;
    if (this.#dialogKey === closed) this.#dialogKey = undefined;
    for (const [requestId, card] of this.pending) {
      if (card.dialogKey === closed) return this.#closeCard(requestId);
    }
  }

  /**
   * An extension is asking the owner something. Dialog methods block the
   * agent until `extension_ui_response` arrives; fire-and-forget ones are
   * surfaced but never answered.
   */
  #onUiRequest(m) {
    switch (m.method) {
      case 'confirm': {
        this.#ask(m, {
          kind: 'tool', title: m.title ?? 'Allow?',
          detail: m.message, options: [
            { id: 'allow', role: 'allow', label: 'Yes' },
            { id: 'deny', role: 'deny', label: 'No' },
          ], defaultTo: 'allow',
        });
        return;
      }
      case 'select': {
        this.#ask(m, {
          kind: 'question',
          title: m.title ?? 'Choose',
          questions: [{
            question: m.title ?? 'Choose',
            options: (m.options ?? []).map((o) => ({ label: String(o) })),
          }],
          options: [], defaultTo: 'allow',
        });
        return;
      }
      case 'input': case 'editor': {
        this.#ask(m, {
          kind: 'question',
          title: m.title ?? (m.method === 'editor' ? 'Edit text' : 'Enter a value'),
          questions: [{ question: m.title ?? 'Input', options: [] }],
          options: [], defaultTo: 'allow',
        });
        return;
      }
      // omp: the extension cancelled its dialog, or its time is over.
      case 'cancel':
        if (this.pending.has(m.targetId)) this.#closeCard(m.targetId);
        return;
      case 'setStatus':
        if (m.statusKey === 'helm-dialog') {
          let state;
          try { state = JSON.parse(m.statusText); } catch { return; /* not from Helm's extension */ }
          return this.#dialogState(state ?? {});
        }
        if (m.statusKey === 'helm-settings') {
          try {
            const state = JSON.parse(m.statusText);
            this.#takeState({ model: state.model ? { provider: state.model.split('/')[0], id: state.model.split('/').slice(1).join('/') } : undefined, thinkingLevel: state.effort });
            this.permissionControl = state.permissionControl;
            this.mode = state.mode;
            this.push('settings', { permissionControl: state.permissionControl, mode: state.mode });
          } catch { /* another extension's status is not a settings snapshot */ }
        }
        return;
      case 'notify':
        this.push('error', { message: m.message ?? 'notification', kind: 'notify' });
        return;
      // setStatus, setWidget, setTitle, set_editor_text - composer furniture
      // with no phone equivalent.
      default: return;
    }
  }

  /**
   * omp answers again from the start when its connection fails in the middle:
   * a block number comes a second time in the same message. The text of the
   * failed try goes, from that block on; the new text fills its place.
   */
  #startBlock(key, id, kind) {
    let again = false;
    for (const [at, old] of this.#started) {
      if (at < key) continue;
      this.push('item.delta', { id: old, text: '', replace: true });
      if (old === id) again = true;
      else if (this.#blocks.get(at) === old) { this.#blocks.delete(at); this.push('item.done', { id: old, status: 'ok' }); }
    }
    this.#started.set(key, id);
    this.#blocks.set(key, id);
    this.#seen.add(key);
    if (!again) this.push('item.start', { id, kind, turnId: this.#turnId });
  }

  /** One streamed content block inside an assistant message. */
  #onDelta(e) {
    if (!e) return;
    const key = e.contentIndex ?? 0;
    switch (e.type) {
      case 'text_start': {
        this.#startBlock(key, `m${this.#tag}-${this.#msgSeq}:${key}`, 'text');
        return;
      }
      case 'thinking_start': {
        this.#startBlock(key, `k${this.#tag}-${this.#msgSeq}:${key}`, 'thinking');
        return;
      }
      case 'text_delta': case 'thinking_delta': {
        const id = this.#blocks.get(key);
        if (id && e.delta) this.push('item.delta', { id, text: e.delta });
        return;
      }
      case 'text_end': case 'thinking_end': {
        const id = this.#blocks.get(key);
        if (id) { this.push('item.done', { id, status: 'ok' }); this.#blocks.delete(key); }
        return;
      }
      case 'toolcall_start': {
        this.#toolArgs.set(e.id, '');
        const kind = SUBAGENT_TOOLS.has(e.toolName) ? 'subagent' : 'tool';
        this.push('item.start', { id: e.id, kind, turnId: this.#turnId, name: e.toolName, input: {} });
        return;
      }
      case 'toolcall_delta': {
        if (!e.id) return;
        const soFar = (this.#toolArgs.get(e.id) ?? '') + (e.delta ?? '');
        this.#toolArgs.set(e.id, soFar);
        if (e.delta) this.push('item.delta', { id: e.id, text: e.delta });
        return;
      }
      case 'toolcall_end': {
        this.#toolArgs.delete(e.id);
        const input = e.toolCall?.args ?? e.toolCall?.arguments ?? {};
        this.push('item.update', { id: e.id ?? e.toolCall?.id, input });
        return;
      }
      default: return;
    }
  }

  /**
   * A completed message carries authoritative content - the streaming deltas
   * may have skipped blocks entirely (a model that answers in one shot, or
   * a tool that never got a toolcall_start). Emit whole any text/thinking
   * block that never streamed and update the input of any tool we know.
   */
  #onAssistantSnapshot(message, final) {
    if (!message || message.role !== 'assistant') return;
    for (const [i, block] of (message.content ?? []).entries()) {
      if (block?.type === 'toolCall') {
        if (block.id) this.push('item.update', { id: block.id, input: block.args ?? block.arguments ?? {} });
        continue;
      }
      // Whole-block emit only once the message is complete - message_start
      // can already carry a partial block whose own text_start then streams.
      if (!final) continue;
      // omp calls a thinking block's body `thinking`; pi uses `text`.
      const body = block?.type === 'thinking' ? (block.thinking ?? block.text) : block?.text;
      if ((block?.type !== 'text' && block?.type !== 'thinking') || !body) continue;
      if (this.#seen.has(i) || this.#done.has(i)) continue;
      this.#done.add(i);
      const id = `${block.type === 'thinking' ? 'k' : 'm'}${this.#tag}-${this.#msgSeq}:${i}`;
      const kind = block.type === 'thinking' ? 'thinking' : 'text';
      this.push('item.start', { id, kind, turnId: this.#turnId });
      this.push('item.delta', { id, text: body });
      this.push('item.done', { id, status: 'ok' });
    }
  }

  /**
   * The agent's whole cycle settled. The front of the queue is the prompt
   * it was answering; a queued followUp becomes the live turn next.
   */
  #settled(all = false, aborted = false) {
    this.#working = false;
    const numbered = this.deliveryMode();
    const interrupted = this.#interrupting || numbered && aborted;
    const hadFailure = this.#replyFailures.size > 0;
    const failures = !interrupted && !aborted ? new Map(this.#replyFailures) : null;
    this.#resetReplyFailures();
    // Both agents read every steered message they took before a cycle
    // ends on its own. One still here was read under other words - an
    // extension input handler can rewrite it. One not answered yet starts
    // a cycle of its own, and its echo comes there.
    if (!interrupted) for (const entry of this.#steers.filter((e) => e.taken)) this.#steerRead(entry);
    this.#interrupting = false;
    // agent_settled: nothing the agent accepted is still queued - a followUp
    // drained inside the same cycle is answered too. A prompt still on its
    // way in starts a cycle of its own.
    let n = 1;
    if (all) {
      n = 0;
      while (n < this.#turnQueue.length && !this.#inFlight.has(this.#turnQueue[n])) n++;
    }
    this.#settleTurns(n, interrupted ? 'interrupted' : 'ok', failures, all && (numbered || hadFailure));
  }

  /** Add one model call to the reply. Logged, so that a restart of Helm in the middle keeps it. */
  #count(usage) {
    this.#callUsage = null;
    if (!usage) return;
    this.#counted = true;
    const add = (key) => (this.#usage?.[key] || 0) + (usage[key] || 0);
    const cost = usage.cost?.total == null ? this.#usage?.cost : { total: (this.#usage?.cost?.total ?? 0) + usage.cost.total };
    this.#usage = { input: add('input'), output: add('output'), cacheRead: add('cacheRead'), cacheWrite: add('cacheWrite'), cost };
    if (this.#turnId) this.push('reply.usage', { turnId: this.#turnId, usage: this.#usage });
  }

  #spent(u = this.#usage) {
    return u ? { usage: { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite },
      costUsd: u.cost ? Math.round(u.cost.total * 1e6) / 1e6 : undefined } : {};
  }

  #resetReplyFailures() {
    this.#replyFailures.clear();
    this.#replyTurnId = undefined;
    this.#replyEnded = false;
  }

  /** Close the oldest n open turns; the usage so far belongs to the last. */
  #settleTurns(n, status, failures, deferIdle = false) {
    const done = this.#turnQueue.splice(0, n);
    if (!done.length && n && this.#turnId && !this.#turnQueue.includes(this.#turnId)) done.push(this.#turnId);
    if (done.length) this.flush();
    done.forEach((turnId, i) => {
      if (status === 'ok') this.#legacyPromptRead(turnId);
      else this.#legacyPromptTickets.delete(turnId);
      this.#replyPrompts.delete(turnId);
      if (this.#followUps.has(turnId)) {
        const receiptId = this.#followUps.get(turnId);
        this.#followUps.delete(turnId);
        if (status !== 'interrupted' && !this.#inFlight.has(turnId)) this.push('input.receipt', { turnId });
        if (receiptId) void this.#pipe?.receipt?.(receiptId, true);
      }
      const error = failures?.get(turnId);
      if (error) this.push('error', { kind: 'provider-reply', turnId, message: error });
      const last = i === done.length - 1;
      // A surviving old host can lose its numbered response when the
      // output buffer rolls over. An ended reply frees the queue. Only
      // the numbered result can settle the earlier message as read.
      const unknown = [...this.#recoveredPrompts.values()].find(prompt => prompt.turnId === turnId);
      if (unknown) this.push('input.unconfirmed', { inputId: unknown.inputId });
      this.push('turn.done', {
        turnId, status: error ? 'error' : status,
        ...(unknown ? { receiptUnknown: true } : {}),
        ...(error ? { error, errorKind: 'provider-reply' } : {}),
        ...(last ? this.#spent() : {}),
      });
    });
    this.#turnId = this.#turnQueue[0] ?? null;
    if (done.length) this.#usage = null;
    if (this.pending.size) return;
    if (this.#busy()) this.push('status', { status: 'working' });
    else if (deferIdle) this.#idleAfterRead = true;
    else this.push('status', { status: 'idle' });
  }

  #turnDone(status, error, which = null) {
    const turnId = which ?? this.#turnQueue[0] ?? this.#turnId;
    if (!turnId) return;
    if (status === 'ok') this.#legacyPromptRead(turnId);
    else this.#legacyPromptTickets.delete(turnId);
    this.#followUps.delete(turnId);
    this.#replyPrompts.delete(turnId);
    const at = this.#turnQueue.indexOf(turnId);
    if (at >= 0) this.#turnQueue.splice(at, 1);
    if (this.#turnId === turnId) this.#turnId = this.#turnQueue[0] ?? null;
    this.#interrupting = false;
    this.flush();
    this.push('turn.done', { turnId, status, error, ...this.#spent() });
    if (!this.pending.size && !this.#busy()) this.push('status', { status: 'idle' });
  }
}

export class PiDriver extends PiRpcDriver {
  constructor(opts) {
    // agent_settled arrived in pi 0.80.4. get_state's isStreaming is true
    // from the moment a prompt is accepted for the model, which is what
    // makes it a fair test of "handled without the model".
    // clear_queue arrived in pi 0.84.4.
    super({ engine: 'pi', label: 'Pi', settledSince: '0.80.4', clearQueueSince: '0.84.4', stateProbe: true }, opts);
  }
}

/** OMP is the same wire protocol with extra frames; the base driver covers it. */
export class OmpDriver extends PiRpcDriver {
  constructor(opts) {
    super({ engine: 'omp', label: 'OMP' }, opts);
  }
}
