import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { STEP_ENDS } from './browser-step.js';
import { HELM_DIR } from './paths.js';

/**
 * `helm phone`: an agent asks the owner for something only the phone has:
 * an approval, an answer, a photo, the location or a sign-in code. The owner
 * sees a card in the chat (and in the waiting box, and as a notification)
 * on every controller, and sends it or refuses.
 *
 * The cards are Helm's own (Sessions.showHelmAsk), like helm sudo. The app
 * sends answers with `phone.give` and photos with `phone.photo`, never
 * through `session.answer`: those answers are kept in browser storage until
 * they arrive, and a photo or a sign-in code must not be. A Refuse can come
 * either way.
 *
 * The need outlives the command that asked. When `helm phone` stops or runs
 * out of time, the card stays, and the answer goes to the chat as a message
 * (`#tell`). An answer reaches the agent one time: by the command or by the
 * message, never both. Open requests and unread answers are kept on disk, so
 * a restart loses none. Deleting or stopping the chat closes its requests.
 *
 * A browser step (`helm browser handoff`) is a card too. Its end comes from
 * the machine that has the tab (`#watchStep`), or from Done on the card.
 * docs/features/phone.md has the rules and the traps.
 */

export const PHONE_DIR = join(HELM_DIR, 'phone');
export const TYPES = ['ask', 'approve', 'photo', 'location', 'code'];
const REQUEST_ID = /^phone-[A-Za-z0-9_-]{8,64}$/;
/** One `phone.wait` call, short enough for any RPC on the way. */
const WAIT_SLICE_MS = 20_000;
/** A `helm phone` that did not ask for this long has stopped. */
const GONE_MS = 3 * 60_000;
/** A command that waits reads its answer at once; one that Helm lost in a restart needs longer. */
const UNREAD_MS = 20_000, RESTART_MS = 100_000;
/** The same tab handed off again within this time is the same step: no second notice. */
const SAME_STEP_MS = 5 * 60_000, SAME_NOTE_MS = 60 * 60_000;
export const DEFAULT_TIMEOUT_MIN = 30;
export const MAX_TIMEOUT_MIN = 24 * 60;
/** A finished request stays this long for a late read; its record a day. */
const KEEP_RESULT_MS = 10 * 60_000, CODE_MS = 60 * 60_000;
const KEEP_RECORD_MS = 24 * 3600_000;
export const MAX_PHOTO_BYTES = 20 * 1024 * 1024;
const PHOTO_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/heic': 'heic', 'image/heif': 'heif' };
const OPEN = 'asking';
const ENDED = ['answered', 'refused', 'cancelled', 'timeout'];

const clean = (v, max) => typeof v === 'string' ? v.replace(/\s+/g, ' ').trim().slice(0, max) : '';
const sentence = (v) => v && !/[.!?]$/.test(v) ? `${v}.` : v;
const noLongerOpen = () => Object.assign(new Error('This request is no longer open.'), { deliveryNotSent: true });

const TOLD = 'The answer is in this chat as a message from Helm.';

/**
 * The owner's decision as a message to the chat, when no command waits for it.
 * The app shows it as one line: keep `helm-note.js` in step. A sign-in code
 * never goes in: a message stays in the chat, in search and in a CLI's files.
 */
export function messageFor(r) {
  const asked = r.question || r.why || r.site;
  const about = asked ? ` (${JSON.stringify(asked)})` : '';
  if (r.state === 'refused') return `[Helm: The owner ${r.type === 'approve' ? 'declined this action. Do not do it' : r.step ? 'cannot do this browser step' : 'refused your request'}${about}.${r.step ? ' You have the tab again.' : ''}]${r.message ? `\n${r.message}` : ''}`;
  const answer = r.answer ?? {};
  if (r.type === 'approve') return `[Helm: The owner approved this exact action, one time. Check the target again before you act. This approval covers nothing else and does not count again.]\nAction: ${answer.action}\nTarget: ${answer.target}`;
  if (r.step) return `[Helm: The browser step is over${about}. ${STEP_ENDS[answer.ended] ?? ''}${answer.ended === 'closed' ? '' : ` You have the tab again: helm browser look ${r.step.tabId}${r.step.guest ? ` --machine ${r.step.env}` : ''}. If the step is not finished, hand the tab off again.`}]`;
  if (r.type === 'photo') return `[Helm: The owner sent the photo you asked for${about}.]\n${answer.path}`;
  if (r.type === 'location') return `[Helm: The owner sent the location you asked for${about}.]\n${answer.latitude} ${answer.longitude}${answer.accuracy != null ? ` (about ${answer.accuracy} m)` : ''}`;
  if (r.type === 'code') return `[Helm: The owner sent the sign-in code${about}. Read it: helm phone code --read ${r.requestId}]`;
  return `[Helm: The owner answered your question${about}.]\n${answer.text}`;
}

/** What the card says at the top, for each kind of request. */
export function cardTitle(type, site = '') {
  if (type === 'browserStep') return 'Your turn in the browser';
  if (type === 'browserCheck') return site ? `${site} asks if you are human` : 'A site asks if you are human';
  if (type === 'approve') return 'Approve this action?';
  if (type === 'photo') return 'Send a photo';
  if (type === 'location') return 'Share your location';
  if (type === 'code') return site ? `Send the sign-in code for ${site}` : 'Send a sign-in code';
  return 'Answer a question';
}

const siteOf = (origin) => { try { return new URL(origin).host.replace(/^www\./, ''); } catch { return ''; } };

/** Money words that stand next to an amount, never next to a code. */
const MONEY = '(?:[$€£₹¥]|\\b(?:pkr|rs|inr|usd|eur|gbp|aed|sar|cad|aud)\\b\\.?)';
const CODE_WORD = '\\b(?:code|otp|pin|passcode|password)\\b';
/** How much a group in a message looks like its code: `before` and `after` are the words around it. */
function codeScore(found, before, after) {
  const digits = found.replace(/\D/g, ''), parts = /^(\d{1,4})[ -](\d{1,2})[ -](\d{1,4})$/.exec(found)?.slice(1).map(Number);
  // 12-24-2026, 24 12 26 or 2026-12-24.
  const date = parts && Math.min(...parts) <= 12 && (parts[0] > 1900 ? parts[2] <= 31 : parts[0] <= 31 && parts[1] <= 31 && !(parts[2] > 99 && parts[2] < 1900));
  const money = new RegExp(`${MONEY}\\s*$`, 'i').test(before) || new RegExp(`^\\s*${MONEY}`, 'i').test(after);
  let score = date || money ? -6 : 0;
  if (new RegExp(`${CODE_WORD}.{0,20}$`, 'is').test(before)) score += 3;
  if (new RegExp(`(?:\\bis|${CODE_WORD})\\W{0,3}$`, 'i').test(before)) score += 2;
  if (new RegExp(`^.{0,20}${CODE_WORD}`, 'is').test(after)) score += 2;
  if (/^[A-Z]{1,3}-/i.test(found)) score += 2;
  if (digits.length === 6) score += 1;
  if (/^(?:19|20)\d\d$/.test(found) || /[A-Z]/i.test(found.replace(/^[A-Z]{1,3}-/i, ''))) score -= 1;
  return score;
}

/**
 * The code in a pasted or shared text message, without the dashes and spaces
 * inside it. A message can also hold a date, an amount or an order number:
 * the group that stands closest to a word like "code" wins. The whole text
 * when nothing looks like a code. Keep it the same in apps/web/src/session/phoneShare.ts.
 */
export function findCode(text) {
  const t = String(text ?? '').trim();
  if (!t) return '';
  if (/^[A-Za-z0-9-]{3,12}$/.test(t)) return t;
  // Up to three letters and a dash can come first (Google writes G-482913).
  const groups = /(?<![\w-]|\d[.,:/])(?:[A-Z]{1,3}-\d{4,10}|\d{2,4}(?:[ -]\d{2,4}){1,3}|\d(?:[ -]\d){3,9}|\d{4,10})(?![\w-]|[.,:/]\d)/gi;
  const words = /(?<![\w/.+-])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{4,10}(?![\w/+-])/gi;
  let best = null;
  for (const m of [...t.matchAll(groups), ...t.matchAll(words)]) {
    const score = codeScore(m[0], t.slice(0, m.index), t.slice(m.index + m[0].length));
    if (score >= -1 && score > (best?.score ?? -Infinity)) best = { score, code: /^[A-Z]/i.test(m[0]) ? m[0] : m[0].replace(/[ -]/g, '') };
  }
  return best && best.code.length <= 14 ? best.code : t.slice(0, 200);
}

/** The requests on this machine. `sessions` is Sessions (sessions.js). */
export class PhoneRequests {
  #requests = new Map();
  #records;
  #recordFile;
  #sweep;
  #onSession;
  #onOwner;
  #stopped = false;

  constructor({ sessions, envId = () => null, dir = PHONE_DIR, uploads = join(HELM_DIR, 'uploads'), log = () => {}, now = Date.now, tell = null, step = null, machineName = null, stepRetryMs = 5000 } = {}) {
    // tell(sessionId, messageId, text): a message to the chat, taken once per id.
    // step(method, step, params): a browser call on the machine that has the tab.
    Object.assign(this, { sessions, envId, dir, uploads, log, now, tell, step, machineName, stepRetryMs, startedAt: now() });
    this.#recordFile = join(dir, 'requests.json');
    this.#records = this.#readRecords();
    // The last Helm stopped with these cards open: show them again. The
    // waiting `helm phone` asks again with the same id and gets its answer.
    for (const [requestId, record] of Object.entries(this.#records)) {
      if (record.state !== OPEN) continue;
      const r = { ...record, requestId, waiters: new Set(), polledAt: this.now() };
      if (!this.#chat(r.sessionId)) { this.#finish(r, 'cancelled', { message: 'The chat ended.' }); continue; }
      this.#requests.set(requestId, r);
      this.#show(r);
      void this.#watchStep(r);
    }
    // Deleting or stopping a chat closes its requests.
    this.#onSession = (s) => { if (s?.id) this.#chatChanged(s); };
    sessions?.on?.('session', this.#onSession);
    // The owner writes in the chat: they are done with the tab, or want something else.
    this.#onOwner = (id) => { for (const r of this.#requests.values()) if (r.step && r.sessionId === id && r.state === OPEN) this.#endStep(r, 'wrote'); };
    sessions?.on?.('owner-input', this.#onOwner);
    this.#sweep = setInterval(() => this.sweep(), 30_000);
    this.#sweep.unref?.();
  }

  stop() {
    this.#stopped = true;
    clearInterval(this.#sweep);
    this.sessions?.off?.('owner-input', this.#onOwner);
    this.sessions?.off?.('session', this.#onSession);
    for (const r of this.#requests.values()) this.#wake(r);
  }

  owns(requestId) { return typeof requestId === 'string' && REQUEST_ID.test(requestId); }

  // ------------------------------------------------------------ records

  #readRecords() {
    try {
      const data = JSON.parse(readFileSync(this.#recordFile, 'utf8'));
      return data && typeof data === 'object' && !Array.isArray(data) ? data : {};
    } catch { return {}; }
  }

  #writeRecords() {
    const cutoff = this.now() - KEEP_RECORD_MS;
    for (const [id, record] of Object.entries(this.#records)) {
      if (record.state !== OPEN && !record.owed && !(record.endedAt > cutoff)) delete this.#records[id];
    }
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const temp = `${this.#recordFile}.${randomBytes(6).toString('hex')}`;
      writeFileSync(temp, JSON.stringify(this.#records), { mode: 0o600 });
      renameSync(temp, this.#recordFile);
      return true;
    } catch (error) { this.log(`phone: could not save requests: ${error.message}`); return false; }
  }

  /** What survives a restart. An answer stays only until the agent reads it. */
  #record(r) {
    const keep = ['sessionId', 'type', 'question', 'target', 'check', 'step', 'choices', 'why', 'site', 'chat', 'at', 'until', 'state', 'endedAt', 'message', 'left', 'owed'];
    const record = Object.fromEntries(keep.filter((k) => r[k] != null && r[k] !== '').map((k) => [k, r[k]]));
    if (r.answer && !r.readAt) record.answer = r.answer;
    this.#records[r.requestId] = record;
    return this.#writeRecords();
  }

  // ------------------------------------------------------------ cards

  #chat(sessionId) {
    try { return this.sessions.get(sessionId); } catch { return null; }
  }

  #card(r) {
    const approval = r.type === 'approve';
    return {
      requestId: r.requestId, kind: 'tool', tool: 'phone',
      title: cardTitle(r.type, r.check ? siteOf(r.check.origin) : r.site),
      ...(r.why ? { reason: sentence(r.why) } : {}),
      phone: {
        type: r.type,
        ...(r.check ? { check: r.check } : {}),
        ...(r.step ? { step: r.step } : {}),
        ...(this.machineName && (r.check ?? r.step) ? { machine: this.machineName((r.check ?? r.step).env) ?? undefined } : {}),
        ...(approval ? { target: r.target } : {}),
        ...(r.question ? { question: r.question } : {}),
        ...(r.choices?.length ? { choices: r.choices } : {}),
        ...(r.site ? { site: r.site } : {}),
        ...(r.chat ? { chat: r.chat } : {}),
        // Where the app sends the answer: the machine of this chat.
        ...(this.envId() ? { envId: this.envId() } : {}),
        until: r.until,
      },
      // `done` also tells the app that this Helm takes it: an older one does not.
      options: r.check ? [{ id: 'refuse', role: 'deny', label: 'Skip this site' }] : r.step ? [
        { id: 'done', role: 'allow', label: 'Done' },
        { id: 'refuse', role: 'deny', label: 'I cannot do this' },
      ] : [
        { id: 'send', role: 'allow', label: approval ? 'Approve once' : 'Send' },
        { id: 'refuse', role: 'deny', label: approval ? 'Decline' : 'Refuse' },
      ],
      ...(r.quiet ? { quiet: true } : {}), defaultTo: approval || r.check || r.step ? 'deny' : 'allow', allowEdit: false, ownLabels: true, at: r.at,
    };
  }

  #show(r) {
    try { this.sessions.showHelmAsk(r.sessionId, this.#card(r)); }
    catch (error) { this.log(`phone: could not show a card in ${r.sessionId}: ${error.message}`); }
  }

  #closeCard(r, decision) {
    try { this.sessions.closeHelmAsk(r.sessionId, r.requestId, decision); }
    catch (error) { this.log(`phone: could not close a card in ${r.sessionId}: ${error.message}`); }
  }

  // ------------------------------------------------------------ requests

  #wake(r) { for (const done of [...(r.waiters ?? [])]) done(); }

  #finish(r, state, fields = {}, { silent = false } = {}) {
    if (ENDED.includes(r.state)) return;
    Object.assign(r, { state, ...fields, endedAt: this.now() });
    this.#closeCard(r, state === 'answered' ? 'allow' : state === 'refused' ? 'deny' : 'cancelled');
    if (r.partFile) { rmSync(r.partFile, { force: true }); r.partFile = null; }
    // What the owner decided is owed to the agent until something reads it.
    r.owed = !!this.tell && !silent && !r.check && ['answered', 'refused'].includes(state);
    this.#record(r);
    if (r.step && state !== 'answered') void this.step?.('browser.handoff', r.step, { release: true, stepId: r.step.stepId }).catch(() => {});
    this.#wake(r);
    if (r.owed) setTimeout(() => void this.#tellOwed(r), r.left ? 0 : UNREAD_MS).unref?.();
  }

  // ------------------------------------------------------------ the answer as a message

  /** The command is gone: give the chat what the owner decided. One time, also across a restart. */
  async #tellOwed(r) {
    if (this.#stopped || !r.owed || r.telling || r.readAt) return;
    r.telling = true;
    // From here no command can read it too. An approval must not count twice.
    r.left = true;
    if (!this.#record(r)) { r.telling = false; return; }
    try {
      await this.tell(r.sessionId, createHash('sha256').update(r.requestId).digest('hex').slice(0, 32), messageFor(r));
      r.owed = false;
      // The agent still has to read a code (`helm phone code --read`).
      if (r.type !== 'code') delete r.answer;
      this.#record(r);
    } catch (error) {
      this.log(`phone: could not give an answer to ${r.sessionId}: ${error.message}`);
      if (!this.#chat(r.sessionId)) { r.owed = false; delete r.answer; this.#record(r); }
    } finally { r.telling = false; }
  }

  /** Answers no command read: from this run, or from before a restart. */
  #tellAllOwed() {
    const now = this.now();
    for (const [requestId, record] of Object.entries(this.#records)) {
      if (!record.owed) continue;
      if (!record.left && now - Math.max(record.endedAt, this.startedAt) < (record.endedAt < this.startedAt ? RESTART_MS : UNREAD_MS)) continue;
      const r = this.#requests.get(requestId) ?? { ...record, requestId };
      this.#requests.set(requestId, r);
      void this.#tellOwed(r);
    }
  }

  // ------------------------------------------------------------ a step in the browser

  #endStep(r, ended) {
    // The owner's own message starts the reply: a second one says nothing new.
    const silent = ended === 'wrote' && r.left;
    if (ended === 'wrote' || ended === 'done') void this.step?.('browser.handoff', r.step, { release: true, stepId: r.step.stepId }).catch(() => {});
    this.#finish(r, 'answered', { answer: { ended } }, { silent });
  }

  /** Ask the machine that has the tab until the step is over, however long that takes. */
  async #watchStep(r) {
    if (!r.step || !this.step) return;
    const open = () => !this.#stopped && r.state === OPEN;
    const pause = () => new Promise((resolve) => setTimeout(resolve, this.stepRetryMs).unref?.());
    while (open()) {
      let ended = null;
      try {
        if (r.step.stepId) ended = (await this.step('browser.step', r.step, { stepId: r.step.stepId, wait: WAIT_SLICE_MS }))?.ended;
        else {
          // An older Helm has the tab: it only knows if the tab is still handed off.
          await pause();
          const tab = (await this.step('browser.list', r.step, {}))?.tabs?.find((t) => t.id === r.step.tabId);
          ended = !tab ? 'closed' : tab.held?.by !== 'handoff' ? 'back' : null;
        }
      } catch (error) {
        // The machine is away, or Helm restarts there. The step waits with it.
        await pause();
      }
      if (ended && open()) this.#endStep(r, ended);
    }
  }

  #told(r) {
    // The chat has it, or gets it now, as a message.
    if (r.state !== OPEN && r.owed && r.left || r.state === 'answered' && !r.answer && !r.readAt && r.type !== 'approve') return { requestId: r.requestId, state: 'cancelled', message: TOLD };
    // Only one waiter may act on this decision, including across a restart.
    if (r.type === 'approve' && r.state === 'answered') {
      if (!r.answer) return { requestId: r.requestId, state: 'cancelled', message: 'The approval was read already.' };
      const answer = r.answer;
      delete r.answer;
      r.owed = false;
      if (!this.#record(r)) return { requestId: r.requestId, state: 'cancelled', message: 'Helm could not save this decision. Do not proceed.' };
      return { requestId: r.requestId, state: 'answered', answer };
    }
    return {
      requestId: r.requestId, state: r.state,
      ...(r.state === 'answered' && r.answer ? { answer: r.answer } : {}),
      ...(r.message ? { message: r.message } : {}),
      ...(r.state === OPEN ? { until: r.until } : {}),
    };
  }

  /** What the record says about a request this Helm no longer holds. */
  #fromRecord(requestId, sessionId) {
    const record = this.#records[requestId];
    if (!record || record.state === OPEN) return null;
    if ((sessionId || record.type === 'approve') && record.sessionId !== sessionId) throw new Error('This request belongs to another chat.');
    if (record.type === 'approve') return this.#told({ ...record, requestId });
    if (record.owed) return this.#told(this.#requests.get(requestId) ?? { ...record, requestId });
    if (record.state === 'answered' && !record.answer) return { requestId, state: 'cancelled', message: 'The answer was read already.' };
    return { requestId, state: record.state, ...(record.answer ? { answer: record.answer } : {}), ...(record.message ? { message: record.message } : {}) };
  }

  async ask(p) {
    const { sessionId, requestId } = p ?? {};
    if (!this.owns(requestId)) throw new Error('A phone request needs a request id.');
    if (typeof sessionId !== 'string' || !sessionId) throw new Error('Run helm phone in a Helm chat.');
    const type = p.type;
    let check, step;
    if (type === 'browserCheck') {
      const { env, id, tabId, checkId, origin, window, guest } = p.check ?? {};
      if (![env, id, tabId, checkId, origin].every(s => typeof s === 'string' && s.length && s.length <= 500) ||
          !/^[a-f0-9]{32}$/.test(checkId) || !/^https?:\/\//.test(origin) || new URL(origin).origin !== origin) {
        throw new Error('Open the site in the original browser.');
      }
      check = { env, id, tabId, checkId, origin, ...(window === false ? { window } : {}), ...(guest && typeof guest === 'object' ? { guest } : {}) };
    } else if (type === 'browserStep') {
      const { env, id, tabId, stepId, title, url, guest } = p.step ?? {};
      if (![env, id, tabId].every(s => typeof s === 'string' && s && s.length <= 500)) throw new Error('Choose a browser tab.');
      step = { env, id, tabId, ...(typeof stepId === 'string' ? { stepId } : {}), title: clean(title, 200), url: String(url ?? '').slice(0, 500), ...(guest && typeof guest === 'object' ? { guest } : {}) };
    } else if (!TYPES.includes(type)) throw new Error(`Ask for one of: ${TYPES.join(', ')}.`);
    const approval = type === 'approve';
    // Never shorten the scope or collapse spaces in the text the owner reviews.
    const question = approval ? p.question : clean(p.question, 1000);
    const target = approval ? p.target : undefined;
    if (approval) {
      if (typeof question !== 'string' || !question.trim() || question.length > 1000) throw new Error('Give one action in 1 to 1000 characters.');
      if (typeof target !== 'string' || !target.trim() || target.length > 500) throw new Error('Give a target in 1 to 500 characters.');
      if (p.why != null && (typeof p.why !== 'string' || p.why.length > 500)) throw new Error('Use up to 500 characters for the reason.');
    }
    if (type === 'ask' && !question) throw new Error('Give the question: helm phone ask "<question>"');
    const choices = Array.isArray(p.choices) ? [...new Set(p.choices.map((c) => clean(c, 120)).filter(Boolean))].slice(0, 9) : [];
    const minutes = Number.isFinite(p.timeoutMinutes) && p.timeoutMinutes > 0 ? Math.min(p.timeoutMinutes, MAX_TIMEOUT_MIN) : DEFAULT_TIMEOUT_MIN;

    // Asked again after its command stopped: the same card goes on.
    const same = (r) => r.state === OPEN && r.sessionId === sessionId && r.type === type && (step ? r.step.tabId === step.tabId && r.step.env === step.env && r.step.stepId === step.stepId
      : r.left && (r.question ?? '') === (question ?? '') && r.target === target && r.site === clean(p.site, 120)
        && r.why === (approval ? p.why : clean(p.why, 500)) && JSON.stringify(r.choices ?? []) === JSON.stringify(choices));
    const held = this.#requests.get(requestId) ?? (check ? undefined : [...this.#requests.values()].find(same));
    const prior = held || this.#records[requestId];
    if (prior && (approval || prior.type === 'approve') &&
        (prior.type !== type || prior.question !== question || prior.target !== target || (prior.why || '') !== (p.why || ''))) {
      throw new Error('The action changed. Ask for a new approval.');
    }
    if (held) {
      if (held.sessionId !== sessionId) throw new Error('This request belongs to another chat.');
      held.polledAt = this.now();
      if (held.state === OPEN) {
        if (held.requestId !== requestId) held.until = this.now() + minutes * 60_000;
        this.#wait(held);
        this.#show(held);
      }
      return this.#told(held);
    }
    const known = this.#fromRecord(requestId, sessionId);
    if (known) return known;
    const session = this.#chat(sessionId);
    if (!session || session.adopted) throw new Error('Run helm phone in a Helm chat on this machine.');
    const r = {
      requestId, sessionId, type, question, target, check, step, quiet: !!step && this.#sameStep(sessionId, step, question), choices, why: approval ? p.why : clean(p.why, 500), site: clean(p.site, 120),
      chat: clean(session.title || session.name, 120),
      at: this.now(), until: this.now() + minutes * 60_000,
      state: OPEN, waiters: new Set(), polledAt: this.now(),
    };
    this.#requests.set(requestId, r);
    this.#record(r);
    this.#show(r);
    void this.#watchStep(r);
    return this.#told(r);
  }

  /** The owner already had a notice for this step: Helm ended it too early, or it had one more page. */
  #sameStep(sessionId, step, note) {
    const now = this.now();
    return Object.values(this.#records).some((old) => old.step?.tabId === step.tabId && old.sessionId === sessionId && old.state === 'answered'
      && now - old.endedAt < (old.question === note ? SAME_NOTE_MS : SAME_STEP_MS));
  }

  /** A command waits for this card (again). */
  #wait(r) { if (r.left && r.state === OPEN) { r.left = false; this.#record(r); } }


  async wait(p) {
    const { requestId } = p ?? {};
    if (!this.owns(requestId)) throw new Error('A phone request needs a request id.');
    const slice = Number.isInteger(p?.wait) ? Math.max(0, Math.min(p.wait, WAIT_SLICE_MS)) : WAIT_SLICE_MS;
    const r = this.#requests.get(requestId);
    if (!r) return this.#fromRecord(requestId, p.sessionId) ?? { requestId, state: 'unknown' };
    if ((p.sessionId || r.type === 'approve') && r.sessionId !== p.sessionId) throw new Error('This request belongs to another chat.');
    r.polledAt = this.now();
    this.#wait(r);
    // A chat that lost the card (its agent restarted) gets it back.
    if (r.state === OPEN && !this.sessions.events.pending(r.sessionId).some((x) => x.requestId === requestId)) this.#show(r);
    if (r.state === OPEN && slice) {
      await new Promise((resolve) => {
        const done = () => { clearTimeout(timer); r.waiters.delete(done); resolve(); };
        const timer = setTimeout(done, Math.min(slice, Math.max(0, r.until - this.now()) + 50));
        r.waiters.add(done);
      });
    }
    r.polledAt = this.now();
    if (r.state === OPEN && this.now() >= r.until) {
      if (r.check) this.#finish(r, 'timeout', { message: 'The owner did not answer in time.' });
      // The command has waited long enough. The owner has not: the card stays.
      else { this.leave({ requestId, sessionId: r.sessionId }); return { requestId, state: 'timeout', kept: true }; }
    }
    const told = this.#told(r);
    if (r.state !== OPEN && !r.readAt && told.message !== TOLD) { r.readAt = this.now(); r.owed = false; this.#record(r); }
    return told;
  }

  /** The command stops waiting. The card stays, and the answer goes to the chat. */
  leave(p) {
    const r = this.#requests.get(p?.requestId);
    if (!r || r.sessionId !== p.sessionId) return { requestId: p?.requestId, state: 'unknown' };
    if (r.check) return this.cancel(p);
    if (r.state === OPEN && !r.left) { r.left = true; this.#record(r); }
    else if (r.owed) void this.#tellOwed(r);
    return { requestId: r.requestId, state: r.state };
  }

  /** `helm phone cancel`: the need is over. */
  cancel(p) {
    const r = this.#requests.get(p?.requestId);
    // A late cancel must not collect a decision meant for the waiting chat.
    const prior = r || this.#records[p?.requestId];
    if (prior?.type === 'approve' && prior.state !== OPEN) throw noLongerOpen();
    if (!r) return this.#fromRecord(p?.requestId) ?? { requestId: p?.requestId, state: 'unknown' };
    if (r.state === OPEN) this.#finish(r, 'cancelled', { message: clean(p?.message, 200) || 'The agent stopped asking.' });
    return this.#told(r);
  }

  /** Open requests on this machine, for `helm phone list`. */
  list() {
    return [...this.#requests.values()].filter((r) => r.state === OPEN)
      .map((r) => ({ requestId: r.requestId, sessionId: r.sessionId, chat: r.chat || null, type: r.type, title: cardTitle(r.type, r.site),
        ...(r.question ? { question: r.question } : {}), ...(r.target ? { target: r.target } : {}), ...(r.why ? { why: r.why } : {}), at: r.at, until: r.until }));
  }

  #open(requestId, sessionId) {
    const r = this.#requests.get(requestId);
    if (!r || r.state !== OPEN || (sessionId && r.sessionId !== sessionId)) throw noLongerOpen();
    return r;
  }

  /**
   * A Refuse, or a typed answer, from `session.answer` (the waiting box, a
   * notification, an older app). Anything else is sent from the card.
   */
  async answer(id, requestId, decision = {}) {
    const r = this.#requests.get(requestId);
    if (!r || r.sessionId !== id || r.state !== OPEN) {
      try { this.sessions.closeHelmAsk(id, requestId, 'cancelled'); } catch { /* gone */ }
      throw noLongerOpen();
    }
    if (decision.option === 'deny') { this.#finish(r, 'refused', note(decision.message)); return { ok: true }; }
    if (r.step && decision.option === 'allow') return this.give({ requestId, done: true });
    const typed = typeof decision.message === 'string' ? decision.message
      : Object.values(decision.answers ?? {}).find((v) => typeof v === 'string') ?? '';
    if (r.type === 'ask' && typed.trim()) return this.give({ requestId, text: typed });
    if (r.type === 'code' && typed.trim()) return this.give({ requestId, code: typed });
    throw Object.assign(new Error('Answer this on its card in the chat.'), { deliveryNotSent: true });
  }

  /** The owner's answer from the card: text, a code, a location, a finished browser step, or a refusal. */
  give(p = {}, ownerDevice = false) {
    const r = this.#open(p.requestId, p.sessionId);
    if (p.refuse) { this.#finish(r, 'refused', note(p.note)); return { ok: true }; }
    if (r.check) throw new Error('Complete the check on the site.');
    if (r.step) {
      if (p.done !== true) throw new Error('Finish the step in the browser, then press Done.');
      this.#endStep(r, 'done');
      return { ok: true };
    }
    let answer;
    if (r.type === 'approve') {
      if (!ownerDevice || p.approved !== true) throw new Error('Approve once on the card in the Helm app.');
      if (p.action !== r.question || p.target !== r.target) throw new Error('The action changed. Open the current card.');
      answer = { approved: true, action: r.question, target: r.target };
    } else if (r.type === 'ask') {
      const text = typeof p.text === 'string' ? p.text.trim().slice(0, 4000) : '';
      if (!text) throw new Error('Type or choose an answer.');
      answer = { text, ...(r.choices?.includes(text) ? { choice: r.choices.indexOf(text) + 1 } : {}) };
    } else if (r.type === 'code') {
      const code = findCode(p.code);
      if (!code) throw new Error('Paste or type the code.');
      answer = { code };
    } else if (r.type === 'location') {
      const lat = Number(p.latitude), lon = Number(p.longitude), acc = Number(p.accuracy);
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new Error('The phone did not give a location.');
      answer = { latitude: lat, longitude: lon, ...(Number.isFinite(acc) && acc >= 0 ? { accuracy: Math.round(acc) } : {}) };
    } else throw new Error('Send the photo from the card.');
    this.#finish(r, 'answered', { answer });
    return { ok: true };
  }

  /**
   * One piece of a photo from the card, base64. Pieces come in order from
   * 0; piece 0 again starts over. The last piece saves the file with the
   * chat's other uploads (deleted with the chat) and answers the request.
   */
  photo(p = {}) {
    const r = this.#open(p.requestId, p.sessionId);
    if (r.type !== 'photo') throw new Error('This request does not want a photo.');
    const part = Number.isInteger(p.part) && p.part >= 0 ? p.part : -1;
    if (part !== 0 && part !== r.nextPart) throw new Error('A piece of the photo was lost. Send it again.');
    const ext = PHOTO_TYPES[String(p.mime ?? '').toLowerCase()];
    if (part === 0) {
      if (!ext) throw new Error('Send a JPEG, PNG, WebP, GIF or HEIC photo.');
      if (r.partFile) rmSync(r.partFile, { force: true });
      const folder = join(this.uploads, r.sessionId);
      mkdirSync(folder, { recursive: true, mode: 0o700 });
      r.partFile = join(folder, `.${r.requestId}.part`);
      r.photoExt = ext; r.photoBytes = 0;
      writeFileSync(r.partFile, '', { mode: 0o600 });
    }
    const data = Buffer.from(typeof p.data === 'string' ? p.data : '', 'base64');
    if (r.photoBytes + data.length > MAX_PHOTO_BYTES) {
      rmSync(r.partFile, { force: true }); r.partFile = null; r.nextPart = 0;
      throw new Error('The photo is larger than 20 MB.');
    }
    appendFileSync(r.partFile, data);
    r.photoBytes += data.length;
    r.nextPart = part + 1;
    if (!p.last) return { ok: true, next: r.nextPart };
    if (!r.photoBytes) throw new Error('The photo is empty.');
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-').slice(0, 19);
    const path = join(this.uploads, r.sessionId, `phone-photo-${stamp}-${r.requestId.slice(-6)}.${r.photoExt}`);
    renameSync(r.partFile, path);
    r.partFile = null;
    this.#finish(r, 'answered', { answer: { path, bytes: statSync(path).size } });
    return { ok: true, path };
  }

  // ------------------------------------------------------------ endings

  #chatChanged(s) {
    for (const r of this.#requests.values()) {
      if (r.state !== OPEN || r.sessionId !== s.id) continue;
      const live = s.deleted ? null : this.#chat(r.sessionId);
      if (!live) this.#finish(r, 'cancelled', { message: 'The chat ended.' });
      else if ((live.stoppedAt ?? 0) > r.at) this.#finish(r, 'cancelled', { message: 'The owner stopped the chat.' });
    }
  }

  sweep() {
    const now = this.now();
    for (const [id, r] of this.#requests) {
      if (r.state === OPEN && r.check && now >= r.until) this.#finish(r, 'timeout', { message: 'The owner did not answer in time.' });
      else if (r.state === OPEN && r.check && now - r.polledAt > GONE_MS) this.#finish(r, 'cancelled', { message: 'The agent stopped asking.' });
      else if (r.state === OPEN && !r.left && now - r.polledAt > GONE_MS) { r.left = true; this.#record(r); }
      else if (r.state === OPEN && !this.#chat(r.sessionId)) this.#finish(r, 'cancelled', { message: 'The chat ended.' });
      if (r.state !== OPEN && !r.owed && now - (r.readAt ?? r.endedAt ?? now) > KEEP_RESULT_MS) this.#requests.delete(id);
    }
    // A code that no agent read is of no use after this time.
    for (const [id, record] of Object.entries(this.#records)) {
      if (record.type !== 'code' || !record.answer || now - record.endedAt < CODE_MS) continue;
      delete record.answer; record.owed = false;
      this.#requests.delete(id);
      this.#writeRecords();
    }
    this.#tellAllOwed();
  }

  /**
   * `phone.*` calls. `trusted` is true only for this machine's own `helm`
   * and the owner's devices (agent.js decides).
   */
  async dispatch(method, p, { trusted, ownerDevice = false } = {}) {
    if (!trusted) throw new Error('Only this machine and the owner\'s devices can use phone requests here.');
    if (method === 'phone.ask') return this.ask(p);
    if (method === 'phone.wait') return this.wait(p);
    if (method === 'phone.leave') return this.leave(p);
    if (method === 'phone.cancel') return this.cancel(p);
    if (method === 'phone.list') return { requests: this.list() };
    if (method === 'phone.give') return this.give(p, ownerDevice);
    if (method === 'phone.photo') return this.photo(p);
    throw new Error(`unknown phone method: ${method}`);
  }
}

/** A refusal may carry a short note for the agent. */
function note(text) {
  const t = clean(text, 1000);
  return t ? { message: t } : {};
}
