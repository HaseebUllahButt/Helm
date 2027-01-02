import { MEMORY_STOP } from './cgroup-scope.js';
import { loadProfiles, materialize } from './profiles.js';
import { lastStop, describeStop } from './agent-stops.js';
import { activeTurnFromEvents, legacyActiveTurnFromEvents } from './events.js';
import { existsSync } from 'node:fs';
import { uptime } from 'node:os';
import { hostedProcId } from './hosted-process.js';
import { expand } from './paths.js';
import { resultTold } from './session-delegation.js';
import { breather } from './breather.js';
import { outsideSource } from './modes.js';

/** How a recovery note says the agent's state could not be checked. */
const RECONNECT_FAILED = 'Helm did not reconnect to the agent:';
/** What a held native Codex thread says while Helm waits for its daemon. */
const NATIVE_WAIT = 'Codex did not answer. Helm checks again until it answers, and holds new messages until then.';
const DELIVERY_UNKNOWN = 'Helm could not confirm delivery. Check the agent\'s work before sending this again.';
const needsOwner = s => s.queuePaused && (s.recovery?.afterReconnect
  || s.recovery?.errorCode === 'account_auth_required' || s.recovery?.retryHelperTask);

/** Run async jobs at most `n` at a time: `slot(() => work())` returns the job's promise. */
const limiter = (n) => {
  let running = 0;
  const waiting = [];
  const next = () => { running--; waiting.shift()?.(); };
  return (job) => new Promise((resolve, reject) => {
    const run = () => { running++; Promise.resolve().then(job).then(resolve, reject).finally(next); };
    if (running < n) run(); else waiting.push(run);
  });
};

/** A helper's newest finished turn, from its recent events; local status cards do not count. */
const lastTaskResult = (tail) => {
  const cards = new Set(tail.filter((event) => event.type === 'turn.start' && event.local === true).map((event) => event.turnId));
  return tail.findLast((event) => event.type === 'turn.done' && !String(event.turnId).startsWith('local-') && !cards.has(event.turnId)) ?? null;
};

/** How long a restart reads chat logs before it lets waiting requests in. */
const SLICE_MS = 12;
/** Logs the events store keeps open: reading more ahead would push out the first. */
const OPEN_AHEAD = 20;

/**
 * After a daemon restart: find which terminals and agent processes
 * survived, listen to them again, and settle the work that cannot finish.
 */
export class SessionResume {
  #sessions;
  #core;
  #reattaching = new Map();
  constructor(sessions, core) {
    this.#sessions = sessions;
    this.#core = core;
  }

  #legacyMode() { return this.#sessions.machineInputDelivery?.enabled !== true; }

  // OFF chats still finish numbered messages saved before a setting change.
  // Use main's queue rules when there are no such tickets in the log.
  #legacyOnly(s, tail) {
    return this.#legacyMode() && !tail.some(e => e.type === 'turn.start'
      && (this.#sessions.inputDelivery?.state(s.id, e.turnId) || this.#sessions.inputDelivery?.state(s.id, e.inputId)));
  }

  /**
   * Find out which terminals outlived this daemon.
   *
   * The host holds them, so an upgrade or a crash leaves them running - but
   * not forever, and not if the host itself was stopped. Anything the host
   * does not have is genuinely gone, and its record goes with it rather than
   * offering a phone a terminal that no longer exists.
   */
  async adoptTerminals() {
    const ok = await this.#sessions.terminals.ensure({ spawn: false }).catch(() => false);
    await this.#sessions.nativeTerminals.ensure({ spawn: false }).catch(() => false);
    // The proc host's hello carries which agent processes survived; resume()
    // reads that list to leave their open turns and questions standing.
    await this.#sessions.procs.ensure({ spawn: false }).catch(() => false);
    let changed = false;
    for (const s of [...this.#core.index.values()]) {
      if (!s.pty) continue;
      if (this.#core.terminal(s).has(s.id)) continue;
      this.#core.forgetSession(s.id);
      changed = true;
      this.#sessions.emit('session', { ...s, status: 'exited', alive: false });
    }
    if (changed) this.#core.save();
    return ok;
  }

  /**
   * A hosted agent process died while detached, or with no driver ever
   * bound after a restart. The turns and questions it left open are
   * unanswerable now - close them the way `resume` does for a dead process.
   */
  procGone(id, exit = {}, lost = false) {
    const profiles = loadProfiles()?.profiles ?? [];
    for (const s of this.#core.index.values()) {
      if (!s.driver || s.nativeSocket || (lost && !s.delegation) || (!lost && this.#core.drivers.has(s.id))) continue;
      const profile = s.driver === 'codex' ? profiles.find(p => p.id === s.profileId) : null;
      const procId = hostedProcId(s, profile ? materialize(profile) : null);
      if (procId === id) this.#settleGone(s, exit);
    }
  }

  #settleLegacyGone(s, exit) {
    this.#core.delegation.processGone(s, exit);
    const id = s.id;
    const tail = this.#sessions.events.tail(id, 0);
    const closed = new Set(tail.filter((e) => ['turn.done', 'turn.remove', 'turn.accept', 'turn.receipt'].includes(e.type)).map((e) => e.turnId));
    const delivered = new Map(tail.filter(e => e.type === 'turn.deliver').map(e => [e.turnId, e]));
    // A message still waiting in the queue never reached the dead process:
    // it stays queued, and goes to the next one.
    const waiting = new Set((this.#core.deliveryState.queue(id) ?? []).map((item) => item.turnId));
    for (const e of tail) {
      if (e.type !== 'turn.start' || closed.has(e.turnId) || waiting.has(e.turnId)) continue;
      const attempt = delivered.get(e.turnId);
      // An exit can arrive before resume has rebuilt the in-memory queue.
      if (e.queued === true && (!attempt || attempt.requeued)) continue;
      closed.add(e.turnId);
      const uncertain = attempt && !attempt.requeued;
      this.#sessions.events.append(id, { type: 'turn.done', turnId: e.turnId, status: uncertain ? 'error' : 'interrupted',
        error: exit.memory ? MEMORY_STOP : uncertain ? 'Helm could not confirm delivery. Check the agent\'s work before sending this again.' : 'agent exited' });
    }
    for (const p of this.#sessions.agentCards(id)) {
      this.#sessions.events.append(id, { type: 'permission.resolved', requestId: p.requestId, decision: 'cancelled' });
    }
    this.#core.settled(id);
    if (s.status !== 'idle') {
      s.status = 'idle';
      s.updatedAt = Date.now();
      const event = this.#sessions.events.append(id, { type: 'status', status: 'idle' });
      s.lastSeq = event.seq;
      this.#sessions.emit('event', { id, event });
      this.#sessions.emit('session', s);
      this.#core.save();
    }
    this.#core.delivery.pump(s);
  }

  #settleGone(s, exit) {
    // A failed check left the chat idle with its queue held. A confirmed
    // exit ends that wait, but any earlier owner decision still applies.
    if (this.unreachable(s)) {
      this.#cancelReattach(s);
      this.#clearReconnect(s);
      this.#core.save();
      this.#sessions.emit('session', s);
    }
    if (this.#legacyOnly(s, this.#sessions.events.tail(s.id, 0))) {
      this.#settleLegacyGone(s, exit);
      this.#core.delivery.processExited?.(s, 'The agent stopped before finishing.');
      return;
    }
    const legacyMode = this.#legacyMode();
    this.#core.delegation.processGone(s, exit);
    const id = s.id;
    const tail = this.#sessions.events.tail(id, 0);
    const closed = new Set(tail.filter((e) => ['turn.done', 'turn.remove', 'turn.accept', 'turn.receipt'].includes(e.type)).map((e) => e.turnId));
    const delivered = new Map(tail.filter(e => e.type === 'turn.deliver').map(e => [e.turnId, e]));
    // A message still waiting in the queue never reached the dead process:
    // it stays queued, and goes to the next one.
    const waiting = new Set((this.#core.deliveryState.queue(id) ?? []).map((item) => item.turnId));
    for (const e of tail) {
      if (e.type !== 'turn.start' || closed.has(e.turnId) || waiting.has(e.turnId)) continue;
      const state = this.#sessions.inputDelivery?.state(id, e.turnId);
      if (['queued', 'claimed', 'sent', 'uncertain'].includes(state)) continue;
      const attempt = delivered.get(e.turnId);
      const legacy = !state && (legacyMode || this.#sessions.inputDelivery?.holdsLegacy(id, e.turnId));
      // An exit can arrive before resume has rebuilt the in-memory queue.
      if ((e.queued === true || !legacy && e.messageId) && (!attempt || attempt.requeued)) continue;
      closed.add(e.turnId);
      const uncertain = attempt && !attempt.requeued;
      if (legacy) {
        this.#sessions.events.append(id, { type: 'turn.done', turnId: e.turnId, status: uncertain ? 'error' : 'interrupted',
          error: exit.memory ? MEMORY_STOP : uncertain ? DELIVERY_UNKNOWN : 'agent exited' });
        continue;
      }
      const error = uncertain ? DELIVERY_UNKNOWN : exit.memory ? MEMORY_STOP : 'The agent stopped before the reply finished.';
      const event = this.#sessions.events.append(id, { type: 'turn.done', turnId: e.turnId, status: uncertain ? 'error' : 'interrupted', error,
        ...(uncertain ? { deliveryUncertain: true } : {}) });
      s.lastSeq = event.seq;
      this.#sessions.emit('event', { id, event });
      if (uncertain && !s.delegation) {
        s.recovery = { kind: 'error', message: error, at: event.at, deliveryUncertain: true };
        s.queuePaused = true;
      } else if (!s.stoppedAt && !s.delegation && !s.recovery) {
        s.recovery = { kind: 'restart', message: error, at: event.at };
      }
    }
    for (const p of this.#sessions.agentCards(id)) {
      this.#sessions.events.append(id, { type: 'permission.resolved', requestId: p.requestId, decision: 'cancelled' });
    }
    this.#core.delivery.processExited?.(s, 'The agent stopped before finishing.');
    this.#core.settled(id);
    if (!legacyMode && s.recovery && s.status === 'idle') {
      this.#core.save();
      this.#sessions.emit('session', s);
    }
    if (s.status !== 'idle') {
      s.status = 'idle';
      s.updatedAt = Date.now();
      const event = this.#sessions.events.append(id, { type: 'status', status: 'idle' });
      s.lastSeq = event.seq;
      this.#sessions.emit('event', { id, event });
      this.#sessions.emit('session', s);
      this.#core.save();
    }
    this.#core.delivery.pump(s);
  }

  /** Whether the record is holding work because its agent could not be checked. */
  unreachable(s) {
    return s.recovery?.kind === 'error' && [RECONNECT_FAILED, 'Could not reconnect to the agent:']
      .some(prefix => s.recovery.message?.startsWith(prefix));
  }

  /** A failed reattach that has since succeeded no longer needs attention. */
  reconnected(s) {
    if (!this.unreachable(s)) return;
    this.#clearReconnect(s);
    this.#core.delivery.resumeUnconfirmed?.(s);
    this.#core.save();
    this.#sessions.emit('session', s);
  }

  #clearReconnect(s) {
    const held = s.recovery.afterReconnect;
    if (held) s.recovery = held;
    else delete s.recovery;
    s.queuePaused = !!held;
  }

  #holdReconnect(s, message) {
    const retry = this.unreachable(s);
    const held = retry ? s.recovery.afterReconnect : needsOwner(s) ? s.recovery : null;
    s.queuePaused = true;
    s.recovery = { kind: 'error', message: `${RECONNECT_FAILED} ${message}`, at: retry ? s.recovery.at : Date.now(),
      ...(held ? { afterReconnect: held } : {}) };
  }

  /** Rebuild unsent tickets from the log and settle turns that cannot resume. */
  #restoreLegacyOpenTurns(s, tail, processAlive) {
    const edits = new Map(tail.filter((event) => event.type === 'turn.edit').map((event) => [event.turnId, event]));
    tail = tail.map((event) => {
      const edit = event.type === 'turn.start' && edits.get(event.turnId);
      return edit ? { ...event, text: edit.text, ...(edit.attachments ? { attachments: edit.attachments } : {}) } : event;
    });
    const closed = new Set(tail.filter((e) => e.type === 'turn.done').map((e) => e.turnId));
    const removed = new Set(tail.filter((e) => e.type === 'turn.remove').map((e) => e.turnId));
    const accepted = new Set(tail.filter((e) => ['turn.accept', 'turn.receipt'].includes(e.type)).map((e) => e.turnId));
    const delivered = new Map(tail.filter((e) => e.type === 'turn.deliver').map((e) => [e.turnId, e]));
    const echoes = tail.filter((e) => e.type === 'turn.start'
      && !e.wake && !String(e.turnId).startsWith('local-') && e.queued !== true);
    const open = tail.filter((e) => e.type === 'turn.start'
      && !closed.has(e.turnId) && !removed.has(e.turnId));
    // A hosted process may still be in its current real turn. Queued local
    // turns can follow it in the log, so use the last real turn, not simply
    // the last open turn, as the one to leave running.
    const active = processAlive ? legacyActiveTurnFromEvents(tail) : null;
    // The provider moved past any of its turns older than its newest one;
    // those finished with the run that followed, whatever became of it.
    const latest = echoes.findLast((e) => !e.local);
    const revive = [], unconfirmed = [];
    // A delegated task finishes with its newest work, not with whichever
    // old card happens to be tidied first - and not at all while its live
    // turn is being kept.
    let finished = null;
    const settle = (turnId, status, error, { ends = true } = {}) => {
      if (ends) finished = status;
      const event = this.#sessions.events.append(s.id, { type: 'turn.done', turnId, status, ...(error ? { error } : {}) });
      s.lastSeq = event.seq;
      this.#sessions.emit('event', { id: s.id, event });
    };

    for (const e of open) {
      // A local status card is not work held by the surviving CLI. Older
      // logs can contain an unfinished card; settle it without manufacturing
      // either an active provider turn or a restart recovery warning.
      if (e.local === true) { settle(e.turnId, 'ok', null, { ends: false }); continue; }
      // A queued ticket under a caller-chosen id is still a ticket.
      const local = String(e.turnId).startsWith('local-') || e.queued === true;
      const attempt = delivered.get(e.turnId);
      const mine = (e.text ?? '').trim();
      const echoIndex = local ? echoes.findIndex((x) => x.seq > e.seq && (x.inputId != null
        ? x.inputId === e.turnId
        : attempt && !attempt.requeued ? !!attempt.clientId && (x.clientId ?? x.turnId) === attempt.clientId
        : (x.text ?? '').trim() === mine || (mine && (x.text ?? '').trim().startsWith(mine + '\n'))
      )) : -1;
      const echoed = echoIndex >= 0;
      if (echoed) echoes.splice(echoIndex, 1);

      if (local && (accepted.has(e.turnId) || attempt && !attempt.requeued && echoed)) {
        settle(e.turnId, 'ok', null, { ends: false });
        continue;
      }
      if (local && attempt && !attempt.requeued) {
        // The CLI may have received it, but a send attempt is not a receipt.
        // Keep a live agent's ticket open; a dead one needs an honest result.
        if (!processAlive) settle(e.turnId, 'error', 'Helm could not confirm delivery. Check the agent\'s work before sending this again.', { ends: false });
        else unconfirmed.push({ turnId: e.turnId, clientId: attempt.clientId });
        continue;
      }
      if (local && e.queued === true && !echoed) {
        // A result ticket drops the results the parent read since.
        const kept = { text: e.text ?? '' };
        if (this.#core.delegation.discardConsumedResult(s, e.turnId, kept)) continue;
        // The event log is the queue. Recover the text, compact command, and
        // image bytes from it in sequence order; the small attachment refs
        // themselves are deliberately not enough to send to a driver.
        let text = kept.text;
        if (s.brain) {
          const body = text.replace(/^\[helm [^\]\n]*\]\n\n/, '');
          const line = this.#sessions.brief?.();
          text = line ? `${line}\n\n${body}` : body;
        }
        const images = (e.attachments ?? [])
          .map((a) => ({
            filename: a.filename,
            mime: a.mime,
            data: a.data ?? (a.ref ? this.#sessions.events.attachment(s.id, a.ref) : null),
          }))
          .filter((a) => a.data);
        if (!text && !images.length) {
          settle(e.turnId, 'interrupted', 'queued message could not be restored after restart', { ends: false });
          continue;
        }
        revive.push({
          source: e.source,
          turnId: e.turnId,
          text,
          images,
          compact: e.compact ?? null,
          delivery: e.delivery ?? 'auto',
          references: e.references ?? [],
          referenceContext: e.referenceContext,
          introduce: e.introduce === true,
          machine: e.machine,
          stopGeneration: s.stopGeneration ?? 0,
          queued: true,
        });
        continue;
      }
      if (processAlive && active?.turnId === e.turnId) continue;
      if (latest && latest.seq > e.seq) { settle(e.turnId, 'ok', null, { ends: false }); continue; }
      // Helm never owned a native thread's process, so its restart did not
      // stop it; the daemon check settles those turns from Codex's record.
      // An echoed ticket is a leftover; the echo is the turn that counts.
      settle(e.turnId, echoed ? 'ok' : 'interrupted', echoed ? null : s.nativeSocket ? 'Codex is no longer running this turn.' : 'helm restarted', { ends: !echoed });
      if (!echoed && !processAlive && !s.nativeSocket && !needsOwner(s)) {
        s.recovery = { kind: 'restart', message: 'The agent stopped. Resume from the saved conversation.', at: Date.now() };
      }
    }
    if (finished && !(processAlive && active) && s.delegation && !['done', 'error', 'interrupted'].includes(s.delegation.status)) {
      s.delegation.status = finished === 'ok' ? 'done' : finished;
    }

    this.#core.delivery.restoreUnconfirmed(s, unconfirmed);
    if (revive.length) {
      const order = new Map((s.queueOrder ?? []).map((turnId, index) => [turnId, index]));
      revive.sort((left, right) => (order.get(left.turnId) ?? Infinity) - (order.get(right.turnId) ?? Infinity));
      this.#core.deliveryState.restoreQueue(s.id, [...(this.#core.deliveryState.queue(s.id) ?? []), ...revive]);
    }
  }

  #restoreOpenTurns(s, tail, processAlive) {
    if (s.driver === 'webchat') {
      // The local prompt and its browser turn are two records. A browser
      // error can end the turn before the worker sends a receipt. Close the
      // linked prompt too, so reattach does not replace the browser error.
      const done = new Map(tail.filter(e => e.type === 'turn.done').map(e => [e.turnId, e]));
      const removed = new Set(tail.filter(e => e.type === 'turn.remove').map(e => e.turnId));
      const prompts = new Set(tail.filter(e => e.type === 'turn.start').map(e => e.turnId));
      const settled = [];
      for (const e of tail) {
        if (e.type !== 'turn.start' || !prompts.has(e.inputId) || done.has(e.inputId) || removed.has(e.inputId)
          || this.#sessions.inputDelivery?.state(s.id, e.inputId)) continue;
        const failure = done.get(e.turnId);
        if (failure?.status !== 'error' || !failure.error) continue;
        const event = this.#sessions.events.append(s.id, { type: 'turn.done', turnId: e.inputId, status: 'error', error: failure.error });
        done.set(e.inputId, event);
        settled.push(event);
        this.#sessions.emit('event', { id: s.id, event });
      }
      if (settled.length) tail = tail.concat(settled);
    }
    if (this.#legacyOnly(s, tail)) return this.#restoreLegacyOpenTurns(s, tail, processAlive);
    const legacyMode = this.#legacyMode();
    // Rebuild delivery holds from the actual outstanding messages below.
    // An old hold can survive the receipt watchdog or outlive its agent.
    const numberedHold = !legacyMode || (s.recovery?.deliveryTurnId
      ? this.#sessions.inputDelivery?.state(s.id, s.recovery.deliveryTurnId)
      : s.recovery?.deliveryPending && tail.some(e => e.type === 'turn.start'
        && ['sent', 'uncertain'].includes(this.#sessions.inputDelivery?.state(s.id, e.turnId))));
    if (numberedHold && (s.recovery?.deliveryPending || s.recovery?.deliveryTurnId || !processAlive && s.recovery?.kind === 'restart')) {
      delete s.recovery;
      s.queuePaused = false;
    }
    const edits = new Map(tail.filter((event) => event.type === 'turn.edit').map((event) => [event.turnId, event]));
    tail = tail.map((event) => {
      const edit = event.type === 'turn.start' && edits.get(event.turnId);
      return edit ? { ...event, text: edit.text, ...(edit.attachments ? { attachments: edit.attachments } : {}) } : event;
    });
    const closed = new Set(tail.filter((e) => e.type === 'turn.done').map((e) => e.turnId));
    const removed = new Set(tail.filter((e) => e.type === 'turn.remove').map((e) => e.turnId));
    const accepted = new Set(tail.filter(e => e.type === 'turn.accept' || e.type === 'turn.receipt').map(e => e.turnId));
    const receipts = new Set(tail.filter(e => e.type === 'turn.receipt').map(e => e.turnId));
    const delivered = new Map(tail.filter((e) => e.type === 'turn.deliver').map((e) => [e.turnId, e]));
    const echoes = tail.filter((e) => e.type === 'turn.start'
      && !e.wake && !e.tentative && !String(e.turnId).startsWith('local-') && e.queued !== true);
    const legacyEchoes = this.#sessions.machineInputDelivery ? tail.filter((e) => e.type === 'turn.start'
      && !e.wake && !String(e.turnId).startsWith('local-') && e.queued !== true
      && (!e.tentative || closed.has(e.turnId))) : [];
    const open = tail.filter((e) => e.type === 'turn.start'
      && !closed.has(e.turnId) && !removed.has(e.turnId));
    // A hosted process may still be in its current real turn. Queued local
    // turns can follow it in the log, so use the last real turn, not simply
    // the last open turn, as the one to leave running.
    const browserTurn = processAlive ? this.webchatDispatch(s, tail) : null;
    const active = processAlive ? browserTurn ?? activeTurnFromEvents(tail) : null;
    // The provider moved past any of its turns older than its newest one;
    // those finished with the run that followed, whatever became of it.
    const latest = echoes.findLast((e) => !e.local);
    const legacyLatest = legacyEchoes.findLast((e) => !e.local);
    const revive = [], unconfirmed = [];
    // A delegated task finishes with its newest work, not with whichever
    // old card happens to be tidied first - and not at all while its live
    // turn is being kept.
    let finished = null;
    const settle = (turnId, status, error, { ends = true, deliveryUncertain = false } = {}) => {
      if (ends) finished = status;
      const event = this.#sessions.events.append(s.id, { type: 'turn.done', turnId, status, ...(error ? { error } : {}),
        ...(deliveryUncertain ? { deliveryUncertain: true } : {}) });
      s.lastSeq = event.seq;
      this.#sessions.emit('event', { id: s.id, event });
    };

    for (const e of open) {
      if (e === browserTurn) continue;
      const state = this.#sessions.inputDelivery?.state(s.id, e.turnId);
      const legacy = !state && !this.#sessions.inputDelivery?.state(s.id, e.inputId)
        && (legacyMode || this.#sessions.inputDelivery?.holdsLegacy(s.id, e.turnId));
      // A local status card is not work held by the surviving CLI. Older
      // logs can contain an unfinished card; settle it without manufacturing
      // either an active provider turn or a restart recovery warning.
      if (e.local === true && (legacy || !e.messageId)) { settle(e.turnId, 'ok', null, { ends: false }); continue; }
      // A queued ticket under a caller-chosen id is still a ticket.
      const local = String(e.turnId).startsWith('local-') || e.queued === true;
      const attempt = delivered.get(e.turnId);
      if (e.tentative && e.inputId && ['queued', 'claimed'].includes(this.#sessions.inputDelivery?.state(s.id, e.inputId))) {
        settle(e.turnId, 'interrupted', null, { ends: false });
        continue;
      }
      const legacyEcho = local && legacy ? legacyEchoes.findIndex(x => x.seq > e.seq && (x.inputId != null
        ? x.inputId === e.turnId
        : attempt && !attempt.requeued ? !!attempt.clientId && (x.clientId ?? x.turnId) === attempt.clientId
        : (x.text ?? '').trim() === (e.text ?? '').trim() || !!e.text?.trim() && (x.text ?? '').trim().startsWith(e.text.trim() + '\n')
      )) : -1;
      const echoed = legacy ? legacyEcho >= 0 : local && echoes.some(x => x.seq > e.seq && (x.inputId === e.turnId
        || !attempt?.requeued && attempt?.clientId && (x.clientId ?? x.turnId) === attempt.clientId));
      if (legacyEcho >= 0) legacyEchoes.splice(legacyEcho, 1);
      const hasReceipt = legacy ? accepted.has(e.turnId) || attempt && !attempt.requeued && echoed
        : state ? state === 'accepted' || state === 'done'
        : e.messageId ? receipts.has(e.turnId) : accepted.has(e.turnId) || echoed;
      if (local && hasReceipt) {
        settle(e.turnId, 'ok', null, { ends: false });
        continue;
      }
      if (local && state === 'failed') {
        settle(e.turnId, 'error', 'Helm could not send this message.', { ends: false });
        continue;
      }
      if (local && (['sent', 'uncertain'].includes(state) || !state && attempt && !attempt.requeued)) {
        if (state && !processAlive) {
          const reason = 'The agent process stopped before it confirmed this message.';
          this.#sessions.inputDelivery.fail(s.id, e.turnId, reason, false);
          settle(e.turnId, 'error', reason, { ends: false });
          if (s.recovery?.deliveryTurnId === e.turnId || s.recovery?.deliveryPending) {
            delete s.recovery;
            s.queuePaused = false;
          }
        } else if (legacy && !processAlive) settle(e.turnId, 'error', DELIVERY_UNKNOWN, { ends: false });
        else if (!state && !processAlive) {
          settle(e.turnId, 'error', DELIVERY_UNKNOWN, { ends: false, deliveryUncertain: true });
          if (!s.delegation) {
            s.recovery = { kind: 'error', message: DELIVERY_UNKNOWN, at: Date.now(), deliveryUncertain: true };
            s.queuePaused = true;
          }
        } else unconfirmed.push({ turnId: e.turnId, clientId: attempt?.clientId });
        continue;
      }
      const waiting = legacy ? e.queued === true
        : state === 'queued' || state === 'claimed' || !state && (e.queued === true || e.messageId && (!attempt || attempt.requeued));
      if (local && waiting && !echoed) {
        // A result ticket drops the results the parent read since.
        const kept = { text: e.text ?? '' };
        if (this.#core.delegation.discardConsumedResult(s, e.turnId, kept)) continue;
        // The event log is the queue. Recover the text, compact command, and
        // image bytes from it in sequence order; the small attachment refs
        // themselves are deliberately not enough to send to a driver.
        let text = kept.text;
        if (s.brain) {
          const body = text.replace(/^\[helm [^\]\n]*\]\n\n/, '');
          const line = this.#sessions.brief?.();
          text = line ? `${line}\n\n${body}` : body;
        }
        const images = (e.attachments ?? [])
          .map((a) => ({
            filename: a.filename,
            mime: a.mime,
            data: a.data ?? (a.ref ? this.#sessions.events.attachment(s.id, a.ref) : null),
          }))
          .filter((a) => a.data);
        if (!text && !images.length) {
          settle(e.turnId, 'interrupted', 'queued message could not be restored after restart', { ends: false });
          continue;
        }
        revive.push({
          source: e.source,
          turnId: e.turnId,
          messageId: e.messageId,
          text,
          images,
          compact: e.compact ?? null,
          delivery: e.delivery ?? 'auto',
          references: e.references ?? [],
          referenceContext: e.referenceContext,
          introduce: e.introduce === true,
          machine: e.machine,
          stopGeneration: s.stopGeneration ?? 0,
          queued: true,
        });
        continue;
      }
      if (processAlive && active?.turnId === e.turnId) continue;
      const newer = legacy ? legacyLatest : latest;
      if (newer && newer.seq > e.seq) { settle(e.turnId, 'ok', null, { ends: false }); continue; }
      // Helm never owned a native thread's process, so its restart did not
      // stop it; the daemon check settles those turns from Codex's record.
      // An echoed ticket is a leftover; the echo is the turn that counts.
      settle(e.turnId, echoed ? 'ok' : 'interrupted', echoed ? null : s.nativeSocket ? 'Codex is no longer running this turn.' : 'helm restarted', { ends: !echoed });
      if (legacy) {
        if (!echoed && !processAlive && !s.nativeSocket && !needsOwner(s)) {
          s.recovery = { kind: 'restart', message: 'The agent stopped. Resume from the saved conversation.', at: Date.now() };
        }
        continue;
      }
      const folderHold = s.recovery?.errorCode === 'chat_folder_missing'
        || /cannot find the chat folder|could not rebuild this chat.s worktree/i.test(s.recovery?.message ?? '');
      if (!echoed && !processAlive && !s.nativeSocket && !s.stoppedAt && !s.recovery?.deliveryUncertain
        && !needsOwner(s) && !(s.queuePaused && (s.recovery?.kind === 'limited' || folderHold))) {
        s.recovery = { kind: 'restart', message: 'The agent stopped. Resume from the saved conversation.', at: Date.now() };
        s.queuePaused = false;
      }
    }
    if (finished && !(processAlive && active) && s.delegation && !['done', 'error', 'interrupted'].includes(s.delegation.status)) {
      s.delegation.status = finished === 'ok' ? 'done' : finished;
    }

    this.#core.delivery.restoreUnconfirmed(s, unconfirmed);
    if (revive.length) {
      const order = new Map((s.queueOrder ?? []).map((turnId, index) => [turnId, index]));
      revive.sort((left, right) => (order.get(left.turnId) ?? Infinity) - (order.get(right.turnId) ?? Infinity));
      this.#core.deliveryState.restoreQueue(s.id, [...(this.#core.deliveryState.queue(s.id) ?? []), ...revive]);
    }
  }

  /** The worker can still be opening the site when the daemon restarts. */
  webchatDispatch(s, tail) {
    if (s.driver !== 'webchat' || !this.#sessions.inputDelivery) return null;
    const turn = tail.findLast(e => e.type === 'turn.start' && e.tentative && e.inputId && !e.local);
    if (!turn || tail.some(e => e.type === 'turn.done' && e.turnId === turn.turnId)) return null;
    return this.#sessions.inputDelivery.isDispatching(s.id, turn.inputId) ? turn : null;
  }

  /**
   * Work the agent still owes: a turn the log has not seen the end of, a
   * question, or queued messages. The log is asked as well as the status,
   * because a native thread's status is only what its daemon last said.
   */
  #inFlight(s) {
    return ['working', 'blocked', 'starting'].includes(s.status)
      || this.#sessions.events.pending(s.id).length > 0
      || (this.#core.deliveryState.queue(s.id)?.length ?? 0) > 0
      || !!activeTurnFromEvents(this.#sessions.events.tail(s.id, 0));
  }

  /** Nothing runs, waits, asks or needs a new connection. Only a new message needs its agent. */
  atRest(s) {
    return !['background', 'working', 'blocked'].some((key) => s.team?.[key]) && !this.unreachable(s) && !this.#inFlight(s);
  }

  /** Its lead has what it needs from this helper, so Helm let go of the agent (`#reap` in sessions.js). */
  finishedHelper(s) {
    return !!s.delegation && !['working', 'blocked', 'starting'].includes(s.delegation.status) && this.atRest(s);
  }

  #savedHelperTask(seen) {
    return seen.turns.findLast(e => e.type === 'turn.start' && !e.local && !e.wake
      && e.queued !== true && !String(e.turnId).startsWith('local-'));
  }

  #restoreHelperResult(s, task, seen) {
    if (!task || seen.pending.length) return;
    const done = seen.turns.findLast(e => e.type === 'turn.done' && e.turnId === task.turnId && e.seq > task.seq);
    const activeTurn = this.#legacyOnly(s, seen.turns) ? legacyActiveTurnFromEvents : activeTurnFromEvents;
    if (!done || activeTurn(seen.turns)) return;
    // The last reply reached disk before the helper's record was saved.
    const status = done.status === 'ok' ? 'done' : done.status;
    Object.assign(s.delegation, { status, settledStatus: status, finishedAt: done.at });
    if (status !== 'done' && done.error) {
      s.delegation.summary = done.error.slice(-500);
      if (!s.recovery || this.unreachable(s)) {
        s.recovery = { kind: status, message: done.error, at: done.at, turnId: done.turnId };
        s.queuePaused = false;
      }
    }
    this.#restoreIdle(s);
  }

  #restoreIdle(s) {
    if (s.status === 'idle' || this.#core.preparing(s)) return;
    s.status = 'idle';
    s.updatedAt = Date.now();
    const event = this.#sessions.events.append(s.id, { type: 'status', status: 'idle' });
    s.lastSeq = event.seq;
    this.#sessions.emit('event', { id: s.id, event });
    this.#sessions.emit('session', s);
  }

  #cancelReattach(s) {
    const key = `reattach:${s.id}`;
    clearTimeout(this.#core.reapers.get(key));
    this.#core.reapers.delete(key);
  }

  /**
   * Listen again to an agent process that outlived the daemon. A failed
   * check is not a failed task: an idle thread with nothing in flight stays
   * idle and attaches on its next message, quietly. One that was working,
   * asking, or holding queued messages is held and marked until a retry
   * (three, ninety seconds apart) reaches it - a machine busy enough to time
   * out a read is usually fine a minute later.
   */
  #reattach(s, attempt) {
    const pending = this.#reattaching.get(s.id);
    if (pending) return pending;
    this.#cancelReattach(s);
    const result = this.#tryReattach(s, attempt).finally(() => this.#reattaching.delete(s.id));
    this.#reattaching.set(s.id, result);
    return result;
  }

  async reconnect(s) {
    if (s.nativeSocket && this.#core.natives.nativeUnknown.has(s.profileId)) {
      await this.#core.natives.discoverNativeCodex(loadProfiles()?.profiles ?? []);
      if (this.#core.natives.nativeUnknown.has(s.profileId)) return { ok: false };
      if (!this.#core.natives.nativeLoaded.has(s.engineSessionId)) {
        this.reconnected(s);
        this.#core.delivery.pump(s);
        return { ok: true };
      }
    }
    await this.#reattach(s, 0);
    return { ok: !this.unreachable(s) };
  }

  async #tryReattach(s, attempt) {
    try {
      const d = await this.#core.driver(s);
      // Drivers start idle and suppress duplicate status events. Seed the
      // persisted state so an adopted idle process corrects a stale busy row.
      d.status = s.status;
      await d.start();
      this.reconnected(s);
      this.#core.delivery.pump(s);
      this.#core.reap(s, d.status);
    } catch (err) {
      if (!this.#core.index.has(s.id)) return;
      this.#sessions.log(`[${s.id}] could not reattach surviving agent: ${err.message}`);
      this.#core.drivers.delete(s.id);
      const busy = this.#inFlight(s);
      if (busy && attempt < 3) {
        const timer = setTimeout(() => { this.#core.reapers.delete(`reattach:${s.id}`); void this.#reattach(s, attempt + 1); }, this.#sessions.reattachRetryMs);
        timer.unref?.();
        this.#core.reapers.set(`reattach:${s.id}`, timer);
      }
      // An account process may be alive while this thread cannot be
      // checked. Hold the queue so nothing replays into work that may still
      // be running, and say so - but only when there is work to hold.
      s.status = 'idle';
      if (busy) {
        this.#holdReconnect(s, err.message);
      } else if (this.unreachable(s)) {
        // A mark left by an earlier restart, on a thread with nothing to hold.
        this.#clearReconnect(s);
      }
      const event = this.#sessions.events.append(s.id, { type: 'status', status: 'idle' });
      s.lastSeq = event.seq;
      this.#core.save();
      this.#sessions.emit('event', { id: s.id, event });
      this.#sessions.emit('session', s);
    }
  }

  /**
   * Check again, until the Codex daemon answers, on a thread it did not
   * answer for at restart. There is no end: the wait doubles from 2.5
   * seconds to at most a minute between checks. Once the daemon answers,
   * a thread it still holds is reattached; one it does not hold, or a daemon
   * that is proven gone, is settled by the check itself (discoverNativeCodex),
   * which tells a helper's lead once.
   */
  #awaitDaemon(s, delay = this.#sessions.nativeRetryMs ?? 2500) {
    const key = `native-wait:${s.id}`;
    clearTimeout(this.#core.reapers.get(key));
    const timer = setTimeout(async () => {
      this.#core.reapers.delete(key);
      if (!this.#core.index.has(s.id) || !this.unreachable(s)) return;
      try { await this.#core.natives.discoverNativeCodex(loadProfiles()?.profiles ?? []); }
      catch (err) { this.#sessions.log(`[${s.id}] could not check Codex: ${err.message}`); }
      if (!this.#core.index.has(s.id)) return;
      if (this.#core.natives.nativeUnknown.has(s.profileId)) { this.#awaitDaemon(s, Math.min(delay * 2, 60_000)); return; }
      if (this.#core.natives.nativeLoaded.has(s.engineSessionId) && !this.#core.drivers.get(s.id)?.nativeConnected) await this.#reattach(s, 0);
      else { this.reconnected(s); this.#core.delivery.pump(s); }
    }, delay);
    timer.unref?.();
    this.#core.reapers.set(key, timer);
  }

  /**
   * Nothing runs, waits or is queued, and the log is the one an earlier
   * start read. Reading all 1,626 logs at each start froze Helm for half a
   * minute, twice, and no message got an answer (2026-12-25).
   */
  #finishedBefore(s) {
    return this.#canRest(s) && s.finishedLog && s.finishedLog === this.#sessions.events.stamp(s.id);
  }

  #canRest(s) {
    return s.status === 'idle' && !s.nativeSocket && !s.nativeAgents && !s.delegation?.codexFork && !s.queuePaused
      && !['working', 'blocked', 'starting'].includes(s.delegation?.status)
      && !['background', 'working', 'blocked'].some((key) => s.team?.[key]) && !this.unreachable(s);
  }

  #markFinished(s) {
    delete s.finishedLog;
    if (!this.#canRest(s) || this.#core.deliveryState.queue(s.id)?.length) return;
    // Only its turns: a full read of each log is what this mark saves.
    const { pending, turns } = this.#sessions.events.glance(s.id);
    if (!pending.length && !activeTurnFromEvents(turns)) s.finishedLog = this.#sessions.events.stamp(s.id);
  }

  /**
   * Read the logs a restart needs, and change nothing. The app gets its
   * answers meanwhile; read inside the pass below, they held every request
   * until the last of a thousand chats was done.
   */
  async #readAhead(profiles) {
    const { due, breathe } = breather(SLICE_MS);
    let opened = 0;
    for (const s of [...this.#core.index.values()]) {
      if (due()) await breathe();
      if (s.pty || s.external || !s.driver || this.#finishedBefore(s)) continue;
      try {
        const profile = s.driver === 'codex' ? profiles.find((p) => p.id === s.profileId) : null;
        const procId = hostedProcId(s, profile ? materialize(profile) : null);
        const alive = s.nativeSocket ? this.#core.natives.nativeLoaded.has(s.engineSessionId) : procId && this.#sessions.procs.hasProc(procId);
        if (alive && opened < OPEN_AHEAD) { this.#sessions.events.tail(s.id, 0); opened++; }
        else this.#sessions.events.glance(s.id);
      } catch { /* The pass below meets the same fault, and handles it. */ }
    }
  }

  /**
   * A restart cut these replies off. The owner did not stop them, so they go
   * on by themselves. Once in six hours: a chat that takes the computer down
   * must not do it again and again. Helpers report to their lead instead,
   * and work that an outside message started waits for the owner.
   */
  async continueCutOff(since) {
    const window = 6 * 3600_000;
    for (const s of [...this.#core.index.values()]) {
      const r = s.recovery;
      if (r?.kind !== 'restart' || r.at < since || r.dismissed || r.deliveryUncertain || r.deliveryPending || r.deliveryTurnId
        || !s.driver || s.delegation || s.archived || s.external || s.nativeSocket || s.stoppedAt || s.queuePaused
        || Date.now() - (s.continuedAt ?? 0) < window) continue;
      const cut = this.#sessions.events.tail(s.id, 0).findLast((e) => e.type === 'turn.start');
      if (!cut || Date.now() - cut.at > window || outsideSource(cut)) continue;
      s.continuedAt = Date.now();
      this.#core.save();
      try { await this.#sessions.recover(s.id, { recoveryAt: r.at }); }
      catch (error) { this.#sessions.log(`[${s.id}] could not continue after the restart: ${error.message}`); }
    }
  }

  /**
   * Reconnect to running chats after a daemon restart. `onRestored` runs
   * once every saved chat is back in order, before the agents reconnect: a
   * slow reconnect must hold only its own chat, never new chats or sends.
   */
  async resume({ onRestored } = {}) {
    const reattaching = [];
    // One gate per account, not one for the machine: the crowd that timed
    // out was forty threads on one app-server, and a slow account must not
    // hold back the others' reconnects.
    const gates = new Map();
    const reattachSlot = (s, job) => {
      if (!gates.has(s.profileId)) gates.set(s.profileId, limiter(this.#sessions.reattachConcurrency));
      return gates.get(s.profileId)(job);
    };
    const profiles = loadProfiles()?.profiles ?? [];
    // Native Codex belongs to its terminal daemon, not Helm's proc host.
    // Discover its real loaded threads before deciding which turns survived.
    if (this.#sessions.nativeDiscovery) await this.#core.natives.discoverNativeCodex(profiles);
    await this.#readAhead(profiles);
    // One unbroken pass from here: a message that went out, or a result that
    // reached its lead, before every chat was back in order was lost or sent
    // twice. Read what a chat needs in #readAhead, never with an await here.
    /** Chats whose logs did not change since a start that found them finished. */
    const unchanged = new Set();
    for (const s of this.#core.index.values()) {
      // A terminal lives in the host process, which outlives us - so its
      // record stays until `adoptTerminals()` has asked what really survived.
      if (s.pty) continue;
      if (s.external) {
        // The old daemon owned the wait and its cancellation handle.
        if (s.takeover) {
          s.takeover = null;
          this.#sessions.emit('session', s);
        }
        await this.#core.external.refreshExternalActivity(s);
        continue;
      }
      if (!s.driver) continue;
      // An agent process the host kept is still running whatever it was
      // running: its active turn and questions are still answerable. Any
      // unmatched queued tickets are rebuilt from the log for when it settles.
      const profile = profiles.find((p) => p.id === s.profileId);
      const procId = hostedProcId(s, s.driver === 'codex' && profile ? materialize(profile) : null);
      if (this.#finishedBefore(s) && (s.driver === 'codex' || !(procId && this.#sessions.procs.hasProc(procId)))) {
        this.#sessions.events.trustFinished(s.id);
        delete s.claudeCommands;
        delete s.backgroundCommands;
        unchanged.add(s.id);
        continue;
      }
      const activeHelper = ['working', 'blocked', 'starting'].includes(s.delegation?.status);
      const helperLog = activeHelper ? this.#sessions.events.glance(s.id) : null;
      const helperTask = helperLog && this.#savedHelperTask(helperLog);
      if (helperLog) this.#restoreHelperResult(s, helperTask, helperLog);
      // A thread its terminal still has open is alive even when attaching
      // to it just failed: settling its turn or replaying its queue would
      // put a second writer on work that is still running.
      const nativeAlive = s.nativeSocket && (this.#core.drivers.get(s.id)?.nativeConnected || this.#core.natives.nativeLoaded.has(s.engineSessionId));
      if (s.nativeSocket && !nativeAlive && this.#core.natives.nativeUnknown.has(s.profileId)) {
        // Its daemon is there but did not answer, so whether the thread is
        // still working is unknown. Keep its turn, question and status as
        // they were; hold the queue so nothing is sent into work that may
        // still be running. The next answer from the daemon settles it.
        if (s.recovery?.kind === 'restart') delete s.recovery;
        this.#restoreOpenTurns(s, this.#sessions.events.tail(s.id, 0), true);
        // Only a thread with work in flight has anything to hold; an idle
        // one simply carries on at its next message. A helper is not failed
        // here: "did not answer" is not "gone", and its lead would start the
        // same work again beside a thread that may still run it.
        if (this.#inFlight(s)) {
          this.#holdReconnect(s, NATIVE_WAIT);
          this.#awaitDaemon(s);
        } else if (this.unreachable(s)) {
          // A mark left by an earlier restart, on a thread with nothing to hold.
          this.#clearReconnect(s);
        }
        s.lastSeq = this.#sessions.events.last(s.id);
        this.#sessions.emit('session', s);
        continue;
      }
      const hosted = !s.nativeSocket && procId && this.#sessions.procs.hasProc(procId);
      // An idle agent whose worktree folder is gone (removed by hand while
      // it ran) is closed, not reattached: reattaching rebuilds the folder
      // of work that is done. Its next message rebuilds it.
      if (hosted && !nativeAlive && s.chatWorktree && !existsSync(expand(s.chatWorktree.path)) && !this.#inFlight(s)) {
        await this.#sessions.procs.close(procId).catch((err) => this.#sessions.log(`[${s.id}] could not close its agent: ${err.message}`));
      } else if (nativeAlive || hosted || (s.delegation?.codexFork && this.#inFlight(s))) {
        // A Codex helper fork with nothing in flight is not reattached: after
        // a reboot its terminal's Codex is gone, so this would only open an
        // app-server for finished work. Its next message starts it as usual.
        if (s.recovery?.kind === 'restart') delete s.recovery;
        const tail = this.#sessions.events.tail(s.id, 0);
        this.#restoreOpenTurns(s, tail, true);
        s.lastSeq = this.#sessions.events.last(s.id);
        // One Codex server holds every chat of the account, so all of them
        // look alive. A chat with nothing to do attaches at its next message.
        // Asking for all 131 at each restart held the busy ones back for
        // minutes, and chats whose history is gone failed every time.
        // A terminal can write in its own chat, so Helm listens to an idle
        // one there, but not to a finished helper.
        if (s.driver === 'codex' && (s.nativeSocket ? this.finishedHelper(s) : this.atRest(s))) {
          this.#markFinished(s);
          continue;
        }
        // Listen immediately, including to unattended threads. Otherwise a
        // turn that finishes during the update stays busy until someone opens
        // the thread, and its queued messages never get delivered.
        // A few at a time per account: forty threads asking one app-server at
        // once on a busy machine all timed out together, and every one of
        // them read as a failed task.
        reattaching.push(reattachSlot(s, () => this.#reattach(s, 0)));
        continue;
      }
      // The process that asked died with the previous daemon; a prompt it
      // left open cannot be answered any more, so close it out here rather
      // than show a phone a question nobody can act on.
      // Only its turns and questions matter here, and most threads have
      // neither open: glancing at them leaves the rest of each log unread.
      const seen = helperLog ?? this.#sessions.events.glance(s.id);
      for (const p of seen.pending) {
        this.#sessions.events.append(s.id, { type: 'permission.resolved', requestId: p.requestId, decision: 'cancelled' });
      }
      // The active turn died with the old daemon. Unsent queued tickets are
      // different: `#restoreOpenTurns` puts them back into the outbox rather
      // than closing them as though the agent had already seen them.
      if (activeHelper && ['working', 'blocked', 'starting'].includes(s.delegation.status)) {
        const stop = procId ? lastStop(procId) : null;
        const recent = stop && Date.now() - stop.at < 7 * 24 * 3600_000 && stop.at >= (helperTask?.at ?? 0);
        const rebooted = helperTask?.at && helperTask.at + 3000 < Date.now() - uptime() * 1000;
        const detail = recent ? ` ${describeStop(stop)}` : rebooted ? ' The computer restarted after this helper began.' : '';
        const reason = `Helm cannot find the helper process after restart.${detail} Continue from the saved chat.`;
        this.#core.delegation.processGone(s, { reason });
      }
      this.#restoreOpenTurns(s, s.delegation ? this.#sessions.events.glance(s.id).turns : seen.turns, false);
      // The process a failed reconnect was about is gone; so is the mark.
      // Anything it was doing is settled just above, as "restart" if need be.
      if (this.unreachable(s)) this.#clearReconnect(s);
      // A worktree whose setup the restart cut off stays "setting up": it
      // runs again (Sessions.resume) before its agent ever starts.
      // The viewer replays the log, so record idle after closing its turns.
      this.#restoreIdle(s);
      s.lastSeq = this.#sessions.events.last(s.id);
      delete s.claudeCommands;
      if (s.nativeAgents || s.team?.background || s.team?.working) {
        delete s.nativeAgents;
        this.#core.delegation.refreshTeam(s, { background: false });
      }
      this.#core.delivery.pump(s);
      this.#markFinished(s);
    }
    this.#core.save();
    onRestored?.();
    await Promise.allSettled(reattaching);
    // One count per lead, not one per helper: each count reads every chat,
    // and a lead with fifty helpers was counted fifty times.
    const counted = new Set(), reports = [];
    const { due, breathe } = breather();
    for (const child of this.#core.index.values()) {
      if (!child.delegation) continue;
      // Its lead has this result, and nothing happened since.
      if (unchanged.has(child.id) && resultTold(child.delegation)) continue;
      if (due()) await breathe();
      if (this.#core.index.get(child.id) !== child) continue;
      const lead = child.delegation.parentMachine ? child.id : child.delegation.parentId;
      if (!child.removed && !counted.has(lead)) { counted.add(lead); this.#core.delegation.updateTeam(child); }
      // notifyParent would drop these too, but only after their log was read.
      if (child.delegation.notifyParent !== true || child.archived || child.stoppedAt) continue;
      // Seqs are contiguous in a log's tail, so these are its last 500 events' turns.
      const { seq, turns } = this.#sessions.events.glance(child.id);
      const completed = lastTaskResult(turns.filter((event) => event.seq > seq - 500));
      if (completed && !(child.delegation.notifiedSeq >= completed.seq || child.delegation.consumedSeq >= completed.seq)) reports.push([child, completed]);
    }
    // All in one go: results that arrive together share one turn of the lead.
    for (const [child, completed] of reports) {
      if (this.#core.index.get(child.id) === child && !this.#sessions.hasActiveDelegations(child.id)
        && !['working', 'blocked', 'starting'].includes(child.status)) {
        void this.#core.delegation.notifyParent(child, completed);
      }
    }
  }
}
