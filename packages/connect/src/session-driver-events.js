import { MEMORY_STOP } from './cgroup-scope.js';
import { usageResetAt, isUsageLimit, isAccountAuthError } from './usage-recovery.js';
import { nonAgentClaudeTask } from './claude-tasks.js';
import { isWakeTurn, trackDelegationReply, unreadHelperTask } from './delegation.js';
import { priceBucket } from '@helm/usage/pricing';
import { promptTitle } from './titles.js';
import { missingClaudeConversation } from './session-text.js';

/**
 * What one turn's tokens cost at list price, or null when the model is not
 * in the table. Codex counts cached tokens inside `input`; Claude does not.
 */
export function priceTurn(engine, model, usage) {
  if (!model || !usage) return null;
  const cacheRead = usage.cacheRead || 0;
  const input = Math.max(0, (usage.input || 0) - (usage.inputIncludesCache ? cacheRead : 0));
  const priced = priceBucket(engine, model, { input, output: usage.output || 0, cacheRead, cacheWrite: usage.cacheWrite || 0 }, new Date().toISOString().slice(0, 10));
  return priced && priced.total > 0 ? Math.round(priced.total * 1e6) / 1e6 : null;
}

/**
 * What a headless driver reports, turned into the chat: each event goes to
 * the log and to every client, and moves the session's status, team counts,
 * title and queue along.
 */
export class DriverEvents {
  #sessions;
  #core;
  constructor(sessions, core) {
    this.#sessions = sessions;
    this.#core = core;
  }

  /** session id -> the compaction item open in it */
  #compactions = new Map();
  /** session id -> the last usage reading written to its log */
  #limits = new Map();

  forget(id) {
    this.#limits.delete(id);
    this.#compactions.delete(id);
  }

  onDriverEvent(s, d, e) {
    const current = this.#core.drivers.get(s.id);
    if (current !== d && (current || e.type !== 'status')) return;
    // Everything below may read the log: give it the streamed text first.
    if (e.type !== 'item.delta') this.#sessions.events.flushDelta(s.id);
    // Codex reports the same usage again and again. On 2026-10-19, 82% of
    // the limits rows in the owner's logs only repeated the row before, and
    // some chats held nothing else. Account limits still record every report.
    if (e.type === 'limits') {
      const reading = JSON.stringify(e);
      if (this.#limits.get(s.id) === reading) return;
      this.#limits.set(s.id, reading);
    }
    if (!['limits', 'title', 'settings', 'context'].includes(e.type)) this.#core.rewinder.providerRevisions.set(s.id, (this.#core.rewinder.providerRevisions.get(s.id) ?? 0) + 1);
    // A command card (/status, /usage) answers beside the task. It is not
    // the task's reply, and its end is not the task's end.
    if (e.type === 'turn.start' && e.local === true) {
      const cards = this.#core.commandCards.get(s.id) ?? new Set();
      this.#core.commandCards.set(s.id, cards.add(e.turnId));
    }
    const card = e.type === 'turn.start' ? e.local === true
      : e.type === 'item.start' ? !!this.#core.commandCards.get(s.id)?.has(e.turnId)
        : e.type === 'turn.done' && this.#commandCard(s.id, e.turnId);
    // A driver that closes one turn twice must not count it twice: its cost,
    // its place in the title count, and the notice to a parent are all
    // per-turn.
    if (e.type === 'turn.done' && e.turnId && !card && !this.#closeTurn(s.id, e.turnId)) return;
    // A success naming no turn, with no turn open, closes nothing: it is a
    // finish said again. (A failure still counts: it may be the only record
    // of a message the CLI refused before it echoed it.)
    if (e.type === 'turn.done' && !e.turnId && e.status === 'ok' && !card && !this.#sessions.events.activeTurn(s.id)) return;
    if (!card) trackDelegationReply(s, e);
    let forwarded = e;
    const ledger = this.#sessions.inputDelivery;
    const legacy = this.#sessions.machineInputDelivery?.enabled !== true;
    const numbered = !legacy || ledger?.hasPending(s.id);
    const numberedTicket = id => !!ledger?.state(s.id, id);
    let recoveredAfterAppend;
    if (numbered && (e.type.startsWith('item.') || e.type === 'permission.request' || e.type === 'turn.start' && !e.tentative)) ledger?.activity?.(s.id);
    // A helper started: from now on this chat's log is one place its
    // subagents are found, whatever CLI it is.
    if (e.type === 'item.start' && e.kind === 'subagent' && !s.spawned) { s.spawned = true; this.#core.save(); }
    // Claude runs a helper woken by SendMessage under that call, not the one
    // that started it; the task id names the helper either way.
    if (e.type === 'item.update' && e.agent?.id && e.id && e.id !== e.agent.id) {
      const tools = this.#core.subagents.agentTools.get(s.id) ?? new Map();
      this.#core.subagents.agentTools.set(s.id, tools.set(e.agent.id, (tools.get(e.agent.id) ?? new Set()).add(e.id)));
    }
    if (s.engine === 'claude' && e.type === 'item.update' && nonAgentClaudeTask(e.agent) && s.nativeAgents?.[e.id]) {
      delete s.nativeAgents[e.id];
      this.#core.delegation.refreshTeam(s);
      this.#core.save();
    }
    if (e.type === 'subagent.status' || (e.type === 'permission.request' && e.parentId)) {
      const id = e.type === 'subagent.status' ? e.id : e.parentId;
      let status = e.type === 'subagent.status' ? e.status : 'blocked';
      if (status === 'working' && this.#sessions.events.pending(s.id).some(p => p.parentId === id)) status = 'blocked';
      s.nativeAgents ??= {};
      // "idle" for a card with no state is a finish said again: nothing to save.
      if (s.nativeAgents[id] !== status && !(status === 'idle' && !(id in s.nativeAgents))) {
        if (status === 'idle') delete s.nativeAgents[id];
        else s.nativeAgents[id] = status;
        this.#core.delegation.refreshTeam(s);
        this.#core.save();
      }
    }
    if (e.type === 'permission.resolved') {
      const ask = this.#sessions.events.pending(s.id).find(p => p.requestId === e.requestId);
      if (ask?.parentId && s.nativeAgents?.[ask.parentId] === 'blocked'
        && !this.#sessions.events.pending(s.id).some(p => p.requestId !== e.requestId && p.parentId === ask.parentId)) {
        s.nativeAgents[ask.parentId] = 'working';
        this.#core.delegation.refreshTeam(s);
        this.#core.save();
      }
    }
    if ((e.type === 'turn.done' && e.status === 'interrupted') || (e.type === 'status' && e.status === 'exited')) {
      if (e.status === 'exited') delete s.claudeCommands;
      if (s.nativeAgents || (e.status === 'exited' && s.team?.background)) {
        delete s.nativeAgents;
        this.#core.delegation.refreshTeam(s, { background: e.status === 'exited' ? false : s.team?.background });
        this.#core.save();
      }
    }
    const staleClaudeConversation = s.engine === 'claude'
      && e.type === 'turn.done'
      && e.status === 'error'
      && missingClaudeConversation(e.error, s.engineSessionId);
    if (staleClaudeConversation) {
      // The CLI can fail before echoing the user message, leaving turnId
      // empty. Close Helm's optimistic bubble with the same failure so the
      // composer offers the original text for resend.
      const open = this.#sessions.events.openTurn(s.id);
      if (!e.turnId && open) forwarded = { ...e, turnId: open.turnId };
      if (numbered) this.#sessions.restartSavedChat(s);
      else s.engineSessionId = null;
      d.engineSessionId = null;
      d.resume = false;
      this.#core.save();
    }
    // Slash commands such as /model and /permissions change the same live
    // driver settings as the composer's pickers. Persist them here so every
    // connected client and the next resumed process sees the same choice.
    if (e.type === 'settings') {
      for (const key of ['model', 'effort', 'mode', 'speed', 'permissionControl']) {
        if (Object.hasOwn(e, key)) s[key] = e[key] || null;
      }
      // Remembered, so it holds after the agent starts again (codex.js `setSpeed`).
      if (Object.hasOwn(e, 'speed')) s.normalSpeed = !s.speed || undefined;
      if (this.#core.index.has(s.id)) this.#core.save();
      this.#sessions.emit('session', s);
      return;
    }
    // How full the conversation is. It is a fact about the thread, not a line
    // in it: kept on the record (written out when the turn ends, with the
    // rest) and sent to clients as a session update.
    if (e.type === 'context') {
      this.#core.setContext(s, e.used, e.window, e.model, e.full, e.compacted === true, e.ttl);
      return;
    }
    if (e.type === 'status') {
      if (e.status === 'exited' && current === d && !d.killed && !s.delegation && !s.external) this.#endLostTurn(s, d, e);
      if (e.status === 'exited' && current === d) this.#core.delegation.processGone(s, { code: e.code, signal: e.signal, memory: e.memory === true });
      // A closed process is not a closed conversation: the next message
      // resumes it. Only an explicit kill removes the session.
      // A card Helm asked itself (helm sudo) still waits: the agent working
      // on does not answer it, so the chat keeps reading as waiting.
      const helmCard = e.status === 'working' && this.#sessions.events.pending(s.id).some((p) => this.#sessions.helmAsks?.owns(p.requestId));
      const status = e.status === 'exited' ? 'idle' : helmCard ? 'blocked' : e.status;
      if (helmCard) forwarded = { ...forwarded, status };
      if (s.delegation && !s.stoppedAt && ['working', 'blocked'].includes(status)) s.delegation.status = status;
      if (s.delegation) this.#core.delegation.updateTeam(s);
      if (e.status === 'exited' && this.#core.drivers.get(s.id) === d) {
        this.#core.drivers.delete(s.id);
        this.#core.deliveryState.clearAwaitingEcho(s.id);
        if (numbered) this.#core.delivery.processExited(s, 'The agent stopped before finishing.');
      }
      // An idle ACP connection does not own a chat resumed in O2's service.
      if (s.external && s.engine === 'opencode2') return;
      if (e.status === 'exited' && s.shared) this.#sessions.emit('session', { ...s, alive: false });
      this.#core.reap(s, status);
      if (status !== s.status && this.#core.index.has(s.id)) {
        const previous = s.status;
        s.status = status;
        if (s.editFiles && (status === 'idle' || previous === 'idle')) delete s.editFiles;
        s.updatedAt = Date.now();
        this.#core.save();
        this.#sessions.emit('session', s);
        this.#sessions.emit('status', { session: s, from: previous, to: status });
      }
      // A settled turn is what a queued message waits behind - even when the
      // turn ended badly. `exited` counts too: delivery respawns the driver,
      // which is how a queue survives the process dying mid-turn. The pump
      // reads s.status to know the agent is free, so it runs after it lands.
      if (status === 'idle' || e.status === 'exited') this.#core.deliveryState.clearSteps(s.id);
      if (e.status === 'idle' && this.#finishing(s)) this.#awaitTurnDone(s);
      else {
        this.#core.settled(s.id);
        if (status === 'idle') this.#core.delivery.pump(s);
      }
      if (e.status === 'exited') return;
    }
    // The CLI used a message handed to it mid-turn: from here it is part of
    // the conversation, at this point in it.
    if (e.type === 'input.consumed') return legacy && !numberedTicket(e.inputId)
      ? this.#core.delivery.legacyConsumed(s, e.text, e.inputId) : this.#core.delivery.consumed(s, e.inputId);
    if (e.type === 'input.unconfirmed') return numberedTicket(e.inputId) && this.#core.delivery.finishUnconfirmed(s, e.inputId);
    if (e.type === 'input.receipt') return this.#core.delivery.providerReceipt(s, e.turnId, e.inputId, { complete: e.complete });
    if (e.type === 'input.local-result') return numbered && ledger?.completeLocal(s.id, e.inputId);
    if (e.type === 'input.finished') return numbered && ledger?.finish(s.id, e.turnId, e.error, { uncertain: e.deliveryUncertain });
    if (e.type === 'input.observed') {
      const ticket = ledger?.observed(s.id, e.clientId);
      if (ticket) this.#core.delivery.consumed(s, ticket);
      else {
        const recovered = this.#core.delivery.matchUnconfirmed(s, undefined, e.clientId);
        if (recovered) this.#core.delivery.confirmUnconfirmed(s, recovered);
      }
      return;
    }
    if (e.type === 'input.discarded') {
      const ticket = e.inputId ?? ledger?.observed(s.id, e.clientId);
      const error = Object.assign(new Error(e.error), { deliveryDiscarded: true });
      return this.#core.delivery.consumed(s, ticket, error);
    }
    if (e.type === 'input.failed') {
      const ticket = e.inputId ?? ledger?.ticket(s.id, e.turnId);
      if (legacy && !numberedTicket(ticket)) return this.#core.delivery.legacyConsumed(s, e.text, ticket, e.error || 'The CLI did not take this message.');
      return this.#core.delivery.consumed(s, ticket, e.error || 'The agent did not take this message.', e.deliveryUncertain);
    }
    // Compacting is part of where the thread stands - its row, its chip and
    // the bar over the composer say so, for every CLI - from the compaction
    // item's start until it ends, the agent takes its next step, or the CLI
    // stops or exits.
    const compaction = e.type === 'item.start' && e.name === 'compact' && !e.parentId ? Date.now()
      : (e.type === 'item.done' && e.id === this.#compactions.get(s.id))
        || (e.type === 'item.start' && !e.parentId)
        || (e.type === 'status' && ['idle', 'exited'].includes(e.status)) ? 0 : null;
    if (compaction != null && (!!compaction !== !!s.compacting)) {
      if (compaction) { s.compacting = compaction; this.#compactions.set(s.id, e.id); }
      else { delete s.compacting; this.#compactions.delete(s.id); }
      if (this.#core.index.has(s.id)) { this.#core.save(); this.#sessions.emit('session', s); }
    }
    // A compaction is not a step: nothing waiting should go in while the CLI rewrites its context.
    if (e.type === 'item.start' && !e.parentId && !['text', 'thinking'].includes(e.kind) && e.name !== 'compact') {
      this.#core.deliveryState.addStep(s.id, e.id);
      void this.#core.delivery.handOver(s);
    }
    if (e.type === 'item.done') this.#core.deliveryState.removeStep(s.id, e.id);
    if (e.type === 'turn.done') this.#core.deliveryState.clearSteps(s.id);
    if (e.type === 'turn.start' && !e.wake) {
      const marked = e.inputId ?? ledger?.observed(s.id, e.clientId);
      if (legacy && !numberedTicket(marked)) {
        ({ forwarded, recovered: recoveredAfterAppend } = this.#legacyStart(s, d, e, numberedTicket));
      } else {
        const ticket = marked ?? this.#core.delivery.matchUnconfirmed(s, undefined, e.clientId ?? e.turnId);
        if (ticket) {
          const entry = this.#core.deliveryState.removeAwaitingEcho(s.id, ticket, d);
          this.#core.deliveryState.removeSteered(s.id, ticket);
          ledger?.bind(s.id, ticket, e.turnId);
          if (!e.tentative) {
            entry?.accept();
            this.#core.delivery.recordReceipt(s, ticket, e.turnId);
            this.#core.delivery.confirmUnconfirmed(s, ticket, true);
          }
          forwarded = { ...e, inputId: ticket, ...(entry?.source === 'agent' ? { source: 'agent' } : {}),
            ...(entry?.ownerText !== undefined ? { ownerText: entry.ownerText } : {}),
            ...(entry?.checkpoint ? { checkpoint: entry.checkpoint } : {}) };
        }
      }
    }
    if (numbered && e.type === 'turn.done' && e.turnId && !e.receiptUnknown) {
      let error = e.status === 'ok' ? undefined : e.error || 'The agent stopped before finishing.';
      const ticket = e.deliveryNotSent && ledger?.ticket(s.id, e.turnId);
      if (ticket && error) error = Object.assign(new Error(error), { deliveryNotSent: true });
      ledger?.finish(s.id, e.turnId, error, {
        uncertain: e.deliveryUncertain || e.status === 'interrupted', canCheck: !!d.checkDelivery,
      });
      if (ticket && error) {
        this.#core.delivery.confirmUnconfirmed(s, ticket, false, error.message);
        this.#core.delivery.confirmed(s, ticket);
      }
    }
    if (e.type === 'title') return this.#core.titles.titled(s, e.title, 'agent');
    // Every turn has always said what it cost and nothing added them up.
    // Accumulated on the record rather than summed from the log, which is
    // trimmed to the last few hundred events - a long thread would start
    // forgetting what its early turns cost.
    //
    // Claude reports a running total instead, and a resumed conversation
    // carries its saved total into the first result. Summing those counted
    // turn one again on every later turn - twenty equal turns showed ~10x.
    // The difference from the last total is the turn; a total that went
    // *down* is a fresh count (a /clear, or a conversation that was lost).
    if (e.type === 'turn.done' && e.costTotalUsd != null && s.forkFrom && s.costTotalUsd == null) {
      // A branch's first result carries the running total of the conversation
      // it was copied from. Start counting from it rather than bill the
      // branch for everything its parent ever cost.
      s.costTotalUsd = e.costTotalUsd;
      forwarded = { ...forwarded, costUsd: 0 };
    } else if (e.type === 'turn.done' && e.costTotalUsd != null) {
      const last = s.costTotalUsd ?? 0;
      const turn = e.costTotalUsd >= last ? e.costTotalUsd - last : e.costTotalUsd;
      s.costTotalUsd = e.costTotalUsd;
      forwarded = { ...forwarded, costUsd: Math.round(turn * 1e6) / 1e6 };
    }
    if (e.type === 'turn.done' && s.forkFrom) delete s.forkFrom;
    if (e.type === 'turn.done' && card) this.#core.commandCards.get(s.id)?.delete(e.turnId);
    const reconnected = numbered && e.type === 'turn.done' && this.#core.index.has(s.id) && !card && this.#core.resumer.unreachable(s);
    if (e.type === 'turn.done' && this.#core.index.has(s.id) && !card) {
      if (reconnected) this.#core.resumer.reconnected(s);
      // Work the agent began by itself (a background task finishing) after it
      // had reported: it is not a new run of the task. The task keeps the
      // outcome it reported, and the wake-up is not a prompt answered.
      const wake = this.#wakeTurn(s.id, e.turnId);
      if (s.delegation) {
        const settled = s.stoppedAt ? 'interrupted' : e.status === 'ok' ? 'done' : e.status;
        s.delegation.status = wake ? s.stoppedAt ? 'interrupted' : s.delegation.settledStatus ?? settled : settled;
        if (!wake) s.delegation.settledStatus = settled;
        s.delegation.summary = (s.delegationReply?.output || e.error || '').slice(-500);
        if (!wake) s.delegation.finishedAt = Date.now();
        this.#core.delegation.updateTeam(s);
      }
      // A wake-up that was cut short is not the task being stopped.
      const deliveryPending = s.recovery?.deliveryTurnId || s.recovery?.deliveryPending;
      const at = Date.now();
      const limited = e.status === 'error' && isUsageLimit(e);
      const auth = e.status === 'error' && isAccountAuthError(e);
      const resetAt = limited ? usageResetAt(e, s.lastLimits, at) : null;
      // A transient provider error belongs to its reply. An account that
      // needs new credentials cannot take the waiting messages.
      const replyOnly = e.errorKind === 'provider-reply' && !resetAt && !auth;
      if (!deliveryPending && !replyOnly && (e.status === 'error' || (e.status === 'interrupted' && !wake))) {
        // A stop the owner asked for already says so (and whether helpers
        // were stopped too); the driver's own end-of-turn keeps those words.
        const stopped = e.status === 'interrupted' && s.recovery?.kind === 'interrupted' ? s.recovery.message : 'The task was stopped.';
        s.recovery = { kind: limited ? 'limited' : e.status, message: e.error || stopped, at, ...(limited || numbered ? { turnId: e.turnId } : {}) };
        for (const key of ['errorCode', 'errorKind', 'retryable']) {
          if (Object.hasOwn(e, key)) s.recovery[key] = e[key];
        }
        if (limited) {
          s.recovery.resetAt = resetAt;
          s.queuePaused = true;
        }
        if (auth) {
          s.recovery.errorCode = 'account_auth_required';
          s.queuePaused = true;
        }
        if (s.delegation && e.deliveryNotSent && unreadHelperTask(s, [...this.#sessions.events.tail(s.id, 0), e])) {
          s.recovery.retryHelperTask = true;
          s.queuePaused = true;
        }
      } else if (!deliveryPending && !wake && !s.stoppedAt) delete s.recovery;
      if (e.usage) s.lastUsage = { ...e.usage, at: Date.now(), model: s.model || s.engineModel };
      // A CLI that reports tokens but no price (Codex, and most others)
      // still gets a figure, at the same published rates the Usage screen
      // uses, so every chat can say what it cost.
      if (forwarded.costUsd == null && e.usage && e.status !== 'interrupted') {
        const priced = priceTurn(s.engine, s.model || s.engineModel || e.usage.model, e.usage);
        if (priced != null) forwarded = { ...forwarded, costUsd: priced };
      }
      if (!wake) {
        s.turns = (s.turns ?? 0) + 1;
        // A prompt and its first completed reply are two messages. Providers
        // that never emit a title must not leave this chat named for its folder.
        const name = s.generatedTitle || promptTitle(s.promptSample);
        if (name) this.#core.titles.titled(s, name, s.generatedTitle ? 'agent' : 'auto');
      }
      const cost = forwarded.costUsd;
      if (cost > 0) s.costUsd = Math.round(((s.costUsd ?? 0) + cost) * 1e6) / 1e6;
      this.#core.save();
      if (s.delegation) this.#sessions.emit('session', s);
    }
    if (!staleClaudeConversation && d.engineSessionId && d.engineSessionId !== s.engineSessionId) {
      s.engineSessionId = d.engineSessionId;
      this.#core.save();
    }
    if (forwarded.type === 'turn.start' && !forwarded.model) forwarded = { ...forwarded, model: s.model || s.engineModel };
    if (forwarded.type === 'item.delta') {
      this.#sessions.events.appendDelta(s.id, forwarded, (event) => {
        s.lastSeq = event.seq;
        this.#sessions.emit('event', { id: s.id, event });
      });
      return;
    }
    const event = this.#sessions.events.append(s.id, forwarded);
    s.lastSeq = event.seq;
    // Read after append so the last helper cannot leave a stale working card.
    const finishedHelper = e.type === 'subagent.status' && e.status !== 'working'
      || e.type === 'turn.done' && s.nativeCards?.some(c => c.fromLog && c.status === 'working');
    if (finishedHelper || e.type === 'subagent.status' || (e.type === 'item.start' && e.kind === 'subagent')
      || (e.type === 'item.done' && s.nativeCards?.some((card) => card.toolUseId === e.id))) {
      void this.#core.subagents.refreshNative(s, { force: !!finishedHelper });
    }
    this.#sessions.emit('event', { id: s.id, event });
    if (recoveredAfterAppend) this.#core.delivery.confirmUnconfirmed(s, recoveredAfterAppend, true);
    if (e.type === 'subagent.status' && e.status === 'idle' && s.delegation && !this.#sessions.hasActiveDelegations(s.id)
      && !['working', 'blocked', 'starting'].includes(s.status)) {
      const done = this.#sessions.events.tail(s.id, 500).findLast(entry => entry.type === 'turn.done');
      if (done) void this.#core.delegation.notifyParent(s, done);
    }
    // A CLI that reads input inside its running loop takes a waiting
    // message as soon as it is working again (see `messageDelivery`).
    if (e.type === 'status' && e.status === 'working') void this.#core.delivery.handOver(s);
    if (e.type === 'turn.done') {
      this.#sessions.emit('session', s);
      if (reconnected && s.status === 'idle') this.#core.delivery.pump(s);
      if (s.delegation && !card) void this.#core.delegation.notifyParent(s, event);
      if (this.#core.deliveryState.hasSettling(s.id) && !this.#finishing(s)) {
        this.#core.settled(s.id);
        if (s.status === 'idle') this.#core.delivery.pump(s);
      }
    }
  }

  #legacyStart(s, driver, event, numberedTicket) {
    if (event.local && !event.text) return { forwarded: event };
    const state = this.#core.deliveryState;
    const delivery = this.#core.delivery;
    const echo = (event.text ?? '').trim();
    const matches = (entry, inputId, prefix) => !numberedTicket(entry.turnId) && (inputId != null
      ? entry.turnId === inputId : entry.text?.trim() === echo || prefix && entry.text && echo.startsWith(`${entry.text.trim()}\n`));
    const entry = state.awaitingEcho(s.id).find(item => item.driver === driver && matches(item, event.inputId, true));
    if (entry) state.removeAwaitingEcho(s.id, entry.turnId, driver);
    const steer = state.steered(s.id).find(item => matches(item, entry?.turnId ?? event.inputId, false));
    if (steer) state.removeSteered(s.id, steer.turnId);
    const ticket = entry?.turnId ?? steer?.turnId ?? event.inputId;
    if (ticket && !event.tentative) {
      entry?.accept?.();
      delivery.recordReceipt(s, ticket, event.turnId);
    }
    const recovered = !entry && !steer && !event.tentative
      ? delivery.matchUnconfirmed(s, event.inputId, event.clientId ?? event.turnId) : undefined;
    if (recovered && numberedTicket(recovered)) return { forwarded: event };
    return { forwarded: ticket || recovered ? { ...event, inputId: ticket ?? recovered,
      ...(entry?.source === 'agent' ? { source: 'agent' } : {}),
      ...(entry?.checkpoint ? { checkpoint: entry.checkpoint } : {}) } : event, recovered };
  }

  /**
   * The agent died in the middle of a reply and its driver did not end that
   * reply. End it here, so the chat says so and offers to resume. A helper's
   * lost work is closed by processGone.
   */
  #endLostTurn(s, d, exit) {
    const turn = this.#sessions.events.activeTurn(s.id);
    // A message the agent never confirmed is settled by its delivery record.
    if (!turn || String(turn.turnId).startsWith('local-')) return;
    const { forkFrom } = s;
    this.onDriverEvent(s, d, { type: 'turn.done', turnId: turn.turnId, status: s.stoppedAt ? 'interrupted' : 'error',
      ...(s.stoppedAt ? {} : { error: exit.memory ? MEMORY_STOP : 'The agent stopped before the reply finished.' }) });
    // The branch may not be saved yet: its next start checks (drivers/claude.js).
    if (forkFrom) { s.forkFrom = forkFrom; this.#core.save(); }
  }

  /** Record a driver's turn.done; false when that turn was already closed. */
  #closeTurn(id, turnId) {
    // After a restart the set starts from what the log already shows closed,
    // so a driver replaying a completion it said before cannot count it again.
    this.#core.deliveryState.seedClosedTurns(id,
      () => this.#sessions.events.tail(id, 0).filter((e) => e.type === 'turn.done' && e.turnId).map((e) => e.turnId));
    return this.#core.deliveryState.closeTurn(id, turnId);
  }

  /** Whether this turn began by itself (the agent woke), not from a message of ours. */
  #wakeTurn(id, turnId) {
    return isWakeTurn({ turnId })
      || !!turnId && this.#sessions.events.tail(id, 0).some((e) => e.type === 'turn.start' && e.turnId === turnId && e.wake === true);
  }

  /** Whether this turn is a command card: a local answer, not agent work. */
  #commandCard(id, turnId) {
    if (this.#core.commandCards.get(id)?.has(turnId)) return true;
    return !!turnId && this.#sessions.events.tail(id, 0).some((e) => e.type === 'turn.start' && e.turnId === turnId && e.local === true);
  }

  /** Whether the agent's newest turn is still open in the log. */
  #finishing(s) {
    const turn = this.#sessions.events.activeTurn(s.id);
    return !!turn && !String(turn.turnId).startsWith('local-');
  }

  #awaitTurnDone(s) {
    if (this.#core.deliveryState.hasSettling(s.id)) return;
    const timer = setTimeout(() => {
      if (this.#core.deliveryState.settling(s.id) !== timer) return;
      this.#core.deliveryState.clearSettling(s.id);
      this.#sessions.log(`[${s.id}] idle without finishing its turn; sending what is queued`);
      if (s.status === 'idle') this.#core.delivery.pump(s);
    }, this.#sessions.turnSettleMs);
    timer.unref?.();
    this.#core.deliveryState.setSettling(s.id, timer);
  }
}
