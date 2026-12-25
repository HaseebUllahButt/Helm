import { createInterface } from 'node:readline';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { M, E } from '@helm/protocol';
import { inputDeliveryNote, newMessageId } from '@helm/protocol/reliable-input';
import { CliInput } from './cli-input.js';
import { parseAgentArgs, chooseAgent } from './delegation.js';

const HELP = '\n/allow [request] · /always [request] · /deny [request]\n/answer [request] <question number> <choice number or text>\n/stop: Stop the current step. · /detach: Leave the agent running. · /end: Delete the Helm chat.\nOther text and commands that start with / go to the agent.\n';
// Provider text is data, not terminal escape sequences.
const safe = (value) => String(value ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');
const COMMAND_FAILURE_SHOWN = Symbol('command failure shown');

/** A thin controller of the same session and native request IDs the app uses. */
export class ManagedChat {
  #last = 0;
  #items = new Map();
  #providerFailures = new Set();
  #commandEchoes = new Map();
  #lastError = null;
  #lastTurnId = null;
  #commandAttempt = null;
  #pending = new Map();
  #answers = new Map();
  #buffer = [];
  #ready = false;
  #syncing = null;
  #closed = false;
  constructor(connection, id, { write = (text) => process.stdout.write(text), detach = () => {}, numbered } = {}) {
    Object.assign(this, { connection, id, write, detach });
    this.input = new CliInput(connection.rpc.bind(connection), id,
      { numbered, note: number => `Use /check ${number} or /send-new <message>.` });
    this.onEvent = (kind, payload) => {
      if (kind === M.MESSAGE_DELIVERY_SETTING && typeof payload?.on === 'boolean') this.input.numbered = payload.on;
      if (kind !== E.SESSION_EVENT || payload?.id !== id) return;
      if (!this.#ready || this.#syncing) this.#buffer.push(...payload.events);
      else {
        const events = payload.events.filter((event) => event.seq > this.#last);
        if (events.length && events[0].seq > this.#last + 1) {
          this.#buffer.push(...events);
          void this.sync().catch((error) => this.write(`\n${safe(error.message)}\n`));
        } else this.#consume(events, true);
      }
    };
    connection.on('event', this.onEvent);
  }
  async sync() {
    if (this.#syncing) return this.#syncing;
    const initial = !this.#ready;
    this.#syncing = Promise.resolve().then(async () => {
      let snapshot;
      do {
        snapshot = await this.connection.rpc(M.SESSION_EVENTS, {
          id: this.id, ...(initial ? { tail: 200 } : { since: this.#last, limit: 500 }),
        });
        const before = this.#last;
        this.#consume(snapshot.events, !initial);
        if (initial) this.#last = snapshot.last;
        if (!initial && this.#last < snapshot.last && this.#last === before) {
          // The log was trimmed while this client was away. Fetch its newest
          // window instead of looping over a cursor that no longer exists.
          snapshot = await this.connection.rpc(M.SESSION_EVENTS, { id: this.id, tail: 200 });
          this.#consume(snapshot.events, true);
          this.#last = snapshot.last;
          break;
        }
      } while (!initial && this.#last < snapshot.last);
      this.#replacePending(snapshot.pending ?? []);
      this.#ready = true;
    });
    try { await this.#syncing; }
    finally { this.#syncing = null; }
    const buffered = this.#buffer.splice(0).filter((event) => event.seq > this.#last).sort((a, b) => a.seq - b.seq);
    if (buffered.length && buffered[0].seq > this.#last + 1) {
      this.#buffer.push(...buffered);
      return this.sync();
    }
    this.#consume(buffered, true);
  }
  #consume(events, live) {
    for (const event of [...events].sort((a, b) => a.seq - b.seq)) {
      if (event.seq <= this.#last) continue;
      this.#last = event.seq;
      const attempt = this.#commandAttempt;
      switch (event.type) {
        case 'turn.start':
          this.#lastTurnId = event.turnId;
          if (event.inputId && event.text?.trimStart().startsWith('/')) {
            this.#commandEchoes.set(event.turnId, { inputId: event.inputId });
          }
          if (attempt?.messageId && event.messageId === attempt.messageId) attempt.ticket = event.turnId;
          if (attempt?.ticket && event.inputId === attempt.ticket) attempt.turnId = event.turnId;
          if (attempt?.text && !attempt.turnId && attempt.text === event.text?.trim()) attempt.turnId = event.turnId;
          this.write(`\nYou: ${safe(event.text)}\n`);
          break;
        case 'item.start':
          this.#items.set(event.id, event.kind);
          if (event.kind === 'text') this.write('\nAgent: ');
          else if (!['thinking', 'reasoning'].includes(event.kind)) {
            this.write(`\n[${safe(event.name || event.kind)}] ${safe(event.command || JSON.stringify(event.input ?? {})).slice(0, 8000)}\n`);
          }
          break;
        case 'item.delta':
          if (this.#items.get(event.id) === 'text') this.write(safe(event.text));
          break;
        case 'item.done':
          if (this.#items.get(event.id) === 'text') this.write('\n');
          else if (event.output) this.write(`${safe(event.output).slice(0, 8000)}\n`);
          break;
        case 'turn.done': {
          const echo = this.#commandEchoes.get(event.turnId);
          this.#commandEchoes.delete(event.turnId);
          const earlier = this.#lastError;
          const printed = earlier && earlier.message === event.error && (earlier.seq === event.seq - 1
            || earlier.kind === 'command' && earlier.turnId && earlier.turnId === event.turnId);
          if (printed) this.#lastError = null;
          if (event.status === 'error' && event.error) {
            if (attempt && [attempt.ticket, attempt.turnId].some(id => id && (id === event.turnId || id === echo?.inputId))) {
              attempt.error = event.error;
            }
            // A rejected command can close both its CLI turn and the original input.
            if (echo?.inputId) this.#commandEchoes.set(echo.inputId, { error: event.error });
            if (echo?.error === event.error) break;
          }
          if (!this.#providerFailures.delete(event.turnId)) {
            this.write(`\n[${safe(event.status)}]${event.error && !printed ? ` ${safe(event.error)}` : ''}\n`);
          }
          break;
        }
        case 'permission.request': if (live) this.#replacePending([...this.#pending.values(), event]); break;
        case 'permission.resolved':
          if (this.#pending.delete(event.requestId)) this.write(`\n[Request ${safe(event.requestId)} answered: ${safe(event.decision)}]\n`);
          this.#answers.delete(event.requestId);
          break;
        case 'error':
          if (event.kind === 'provider-reply') {
            if (event.turnId) this.#providerFailures.add(event.turnId);
            this.write(`\n[error] ${safe(event.message)}\n`);
          } else {
            const turnId = event.turnId ?? this.#lastTurnId;
            this.#lastError = { ...event, turnId };
            if (event.kind === 'command' && turnId && attempt?.turnId === turnId) {
              attempt.error = event.message;
            }
            this.write(`\n${safe(event.message)}\n`);
          }
          break;
      }
    }
  }
  #replacePending(requests) {
    const next = new Map(requests.map((request) => [request.requestId, request]));
    for (const request of next.values()) {
      if (this.#pending.has(request.requestId)) continue;
      this.write(`\n[Request ${safe(request.requestId)}] ${safe(request.title)}\n`);
      if (request.detail) this.write(`${safe(typeof request.detail === 'string' ? request.detail : JSON.stringify(request.detail, null, 2))}\n`);
      if (request.kind === 'question') {
        for (const [index, question] of (request.questions ?? []).entries()) {
          this.write(`${index + 1}. ${safe(question.question)}${question.multiSelect ? ' (Separate choices with commas.)' : ''}\n`);
          for (const [choice, option] of (question.options ?? []).entries()) this.write(`   ${choice + 1}) ${safe(option.label)}${option.description ? ` — ${safe(option.description)}` : ''}\n`);
        }
        this.write(`/answer ${safe(request.requestId)} <question number> <choice number or text>\n`);
        if (request.options?.some((option) => option.id === 'deny')) this.write(`/deny ${safe(request.requestId)}\n`);
      } else {
        this.write(`${(request.options ?? []).map((option) => `/${safe(option.id)} ${safe(request.requestId)}`).join(' · ')}\n`);
      }
    }
    for (const id of this.#answers.keys()) if (!next.has(id)) this.#answers.delete(id);
    this.#pending = next;
  }
  #request(id, kind) {
    const matches = [...this.#pending.values()].filter((request) => !kind || request.kind === kind);
    const request = id ? this.#pending.get(id) : matches.length === 1 ? matches[0] : null;
    if (!request || (kind && request.kind !== kind)) throw new Error('choose a pending request ID; it may have been answered on another device');
    return request;
  }
  async line(text, { reportCommandFailure = false } = {}) {
    if (this.#closed) return;
    const match = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const command = match?.[1];
    const rest = match?.[2]?.trim() ?? '';
    if (command === 'detach') { this.#closed = true; this.detach(); return; }
    if (command === 'end') {
      await this.connection.rpc(M.SESSION_KILL, { id: this.id });
      this.#closed = true; this.detach(); return;
    }
    if (command === 'stop') { await this.connection.rpc(M.SESSION_INTERRUPT, { id: this.id }); return; }
    if (['allow', 'always', 'deny'].includes(command)) {
      const request = this.#request(rest);
      if (!(request.options ?? []).some((option) => option.id === command)) throw new Error('that decision is not offered by this request');
      await this.connection.rpc(M.SESSION_ANSWER, { id: this.id, requestId: request.requestId, decision: { option: command } });
      return;
    }
    if (command === 'answer') {
      const parts = rest.split(/\s+/);
      const explicit = parts.length >= 3 && this.#pending.has(parts[0]);
      const request = this.#request(explicit ? parts.shift() : null, 'question');
      const number = Number(parts.shift());
      const question = request.questions?.[number - 1];
      const textAnswer = parts.join(' ');
      if (!Number.isInteger(number) || !question || !textAnswer) throw new Error('use /answer [request] <question number> <choice number or text>');
      const selections = textAnswer.split(',').map((part) => part.trim());
      const answer = selections.map((selection) => {
        if (/^\d+$/.test(selection) && question.options?.[Number(selection) - 1]) return question.options[Number(selection) - 1].label;
        return selection;
      }).join(', ');
      const answers = { ...this.#answers.get(request.requestId), [question.question || question.id]: answer };
      this.#answers.set(request.requestId, answers);
      if (!request.questions.every((q) => Object.hasOwn(answers, q.question || q.id))) {
        this.write('Answer the remaining questions, or answer them in the app.\n'); return;
      }
      await this.connection.rpc(M.SESSION_ANSWER, { id: this.id, requestId: request.requestId, decision: { option: 'allow', answers } });
      return;
    }
    if (!text.trim()) return;
    const numbered = this.input.numbered;
    if (command === 'chat-help') {
      this.write(HELP + (this.input.hasDeliveryCommands ? '/check [message number] · /send-new <message>\n' : ''));
      return;
    }
    if (command === 'check' && this.input.canCheck(rest)) { this.write(`\n${await this.input.check(rest || undefined)}\n`); return; }
    const startNew = command === 'send-new' && this.input.hasDeliveryCommands;
    const body = startNew ? rest : text;
    if (!body.trim()) return;
    const attempt = reportCommandFailure && body.trimStart().startsWith('/')
      ? numbered ? { messageId: newMessageId() } : { text: body.trim() } : null;
    if (attempt) this.#commandAttempt = attempt;
    try {
      if (!numbered) {
        this.input.preparePlainSend(startNew);
        await this.connection.rpc(M.SESSION_INPUT, { id: this.id, data: body });
        return;
      }
      const result = await this.input.send(body, { startNew, messageId: attempt?.messageId, numbered });
      if (result.queued && result.delivery) this.write(`\n${inputDeliveryNote(result)} ${this.input.note(result.delivery.messageId)}\n`);
    } catch (error) {
      if (!attempt) throw error;
      // Read the outcome of this exact command if the live event is late.
      if (attempt.error !== error.message) await this.sync().catch(() => {});
      if (attempt.error !== error.message) throw error;
      return COMMAND_FAILURE_SHOWN;
    } finally {
      if (this.#commandAttempt === attempt) this.#commandAttempt = null;
    }
  }
  close() { this.#closed = true; this.connection.off('event', this.onEvent); }
}

/** Session creation is separate from the foreground controller's lifetime. */
export async function openChat(args, { rpc, cwd = process.cwd() } = {}) {
  const { options, words } = parseAgentArgs(args, { values: ['attach', 'resume', 'cwd', 'model', 'mode', 'effort', 'title'], switches: ['quick'] });
  if (options.quick && (options.cwd || options.resume)) throw new Error('--quick is a chat with no folder; it cannot take --cwd or --resume');
  if (options.attach && (words.length || options.resume || Object.keys(options).length > 1)) throw new Error('use helm chat --attach <Helm session ID>');
  let session, numberedDelivery;
  if (options.attach) {
    ({ session, numberedDelivery } = await rpc(M.SESSION_CONNECT, { id: options.attach }));
  } else {
    const [account, ...prompt] = words;
    if (!account) throw new Error('use helm chat <account> [--quick | --resume <native ID>] [-- <first message>] or helm chat --attach <Helm session ID>');
    const { agents } = await rpc(M.AGENT_LIST, { models: false });
    const agent = chooseAgent(agents, account);
    if (!agent.available) throw new Error(`${agent.id} is signed out; log in through its CLI first`);
    if (options.resume) {
      ({ session } = await rpc(M.SESSION_RESUME, { engine: agent.engine, account: agent.id, id: options.resume }));
    } else {
      ({ session } = await rpc(M.SESSION_START, {
        ...(options.quick ? { quick: true } : { cwd: resolve(options.cwd ?? cwd) }), profileId: agent.id,
        model: options.model, mode: options.mode, effort: options.effort, title: options.title,
      }, 70_000));
    }
    ({ session, numberedDelivery } = await rpc(M.SESSION_CONNECT, { id: session.id }, 70_000));
    return { session, prompt: prompt.join(' '), numberedDelivery };
  }
  return { session, prompt: '', numberedDelivery };
}

export async function runChat(args, { connection, input = process.stdin, output = process.stdout } = {}) {
  let chat, reader, renew, session;
  const watchId = `terminal-${randomUUID()}`;
  let finish, stopped = false, readerClosed = false;
  const done = new Promise((resolve) => { finish = () => { stopped = true; resolve(); }; });
  const lost = (error) => { output.write(`\n${safe(error.message)}. The agent stays on its machine.\n`); finish(); };
  connection.on('disconnect', lost);
  try {
    const opened = await openChat(args, { rpc: connection.rpc.bind(connection) });
    session = opened.session;
    output.write(`\nHelm ${session.id} · ${safe(session.engine)} · ${session.quick ? 'sketch' : safe(session.cwd)}\nThe Helm app shows the same chat and approval requests.\nReconnect: helm chat --attach ${session.id}\n${HELP}`);
    chat = new ManagedChat(connection, session.id, {
      write: (text) => output.write(text), detach: () => finish(), numbered: opened.numberedDelivery === true,
    });
    await connection.rpc(M.SESSION_WATCH, { id: session.id, watchId });
    await chat.sync();
    const line = text => chat.line(text, { reportCommandFailure: true });
    if (opened.prompt && await line(opened.prompt) === COMMAND_FAILURE_SHOWN) {
      process.exitCode = 1;
      return;
    }
    renew = setInterval(() => {
      void connection.rpc(M.SESSION_WATCH, { id: session.id, watchId }).then(() => chat.sync()).catch(lost);
    }, 20_000);
    reader = createInterface({ input, output, prompt: '> ', terminal: !!input.isTTY && !!output.isTTY });
    // RPCs from this frontend are ordered; the other frontends remain free
    // to answer. The daemon's native request ID rejects stale answers.
    let pending = Promise.resolve();
    reader.on('SIGINT', () => { output.write(`\nDetached. Reconnect: helm chat --attach ${session.id}\n`); finish(); });
    reader.on('close', () => { readerClosed = true; void pending.finally(() => finish()); });
    reader.on('line', (text) => {
      pending = pending.then(() => line(text)).catch((error) => output.write(`\n${safe(error.message)}\n`)).then(() => {
        if (!stopped && !readerClosed) reader.prompt();
      });
    });
    reader.prompt();
    await done;
  } finally {
    clearInterval(renew);
    reader?.close();
    chat?.close();
    if (session) await connection.rpc(M.SESSION_UNWATCH, { id: session.id, watchId }, 2000).catch(() => {});
    connection.off('disconnect', lost);
    connection.close();
  }
}
