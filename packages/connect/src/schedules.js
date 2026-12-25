import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes, createHmac, createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { HELM_DIR } from './paths.js';
import { outsideModeError } from './modes.js';
import { EventTriggers } from './event-triggers.js';

const MAX_BODY = 16384, MAX_TASKS = 128, MAX_DELIVERIES = 32;
const token = () => randomBytes(24).toString('hex');
const isWebhook = record => record.type === 'webhook' || record.event?.kind === 'webhook';
const same = (a, b) => typeof a === 'string' && typeof b === 'string' && timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());
const secretName = /authorization|cookie|token|secret|signature|password|key/i;
export function renderWebhookPrompt(prompt, { body, headers = {}, query = {} }) {
  let parsed; try { parsed = JSON.parse(body); } catch { parsed = Object.fromEntries(new URLSearchParams(body)); }
  const clean = values => Object.fromEntries(Object.entries(values).filter(([key]) => !secretName.test(key)));
  const roots = { body: parsed, headers: clean(headers), query: clean(query) };
  return prompt.replace(/\{\{\s*(body|headers|query)([\w.-]*)\s*\}\}/g, (_, root, path) => {
    if (root === 'body' && !path) return body;
    let value = roots[root];
    for (const key of path.replace(/^\./, '').split('.').filter(Boolean)) value = value && Object.hasOwn(value, key) ? value[key] : undefined;
    return value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
  });
}

// Minute resolution, IANA zone and weekdays (Sunday=0). Scanning real minutes
// handles DST gaps and repeated hours without inventing a nonexistent local time.
export function nextScheduledRun(record, from) {
  if (record.type === 'webhook') return null;
  if (record.type !== 'fixed_time') return from + record.intervalMinutes * 60000;
  const format = new Intl.DateTimeFormat('en-US', { timeZone: record.timeZone, hourCycle: 'h23', hour: '2-digit', minute: '2-digit', weekday: 'short', year: 'numeric', month: '2-digit', day: '2-digit' });
  const fromParts = Object.fromEntries(format.formatToParts(from).map(p => [p.type, p.value]));
  const dateKey = parts => `${parts.year}-${parts.month}-${parts.day}`;
  const passedToday = `${fromParts.hour}:${fromParts.minute}` >= record.timeOfDay;
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  for (let at = Math.floor(from / 60000) * 60000 + 60000, end = at + 15 * 86400000; at <= end; at += 60000) {
    const parts = Object.fromEntries(format.formatToParts(at).map(p => [p.type, p.value]));
    if (passedToday && dateKey(parts) === dateKey(fromParts)) continue;
    if (`${parts.hour}:${parts.minute}` === record.timeOfDay && (!record.weekdays?.length || record.weekdays.includes(days.indexOf(parts.weekday)))) return at;
  }
  throw new Error('could not find the next scheduled time');
}

const CHAT_ERROR = 'The chat stopped with an error. Continue it to run this task.';

/** Shown until the next run. The task stays on. */
function missedRun(record, why) {
  const at = new Date(record.nextRunAt), format = { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  let when;
  try { when = at.toLocaleString('en-US', { ...format, timeZone: record.timeZone }); } catch { when = at.toLocaleString('en-US', format); }
  return `Helm missed the run of ${when}. ${why || 'The machine was off or asleep, or the chat was stopped.'}`;
}

export class Schedules {
  constructor({ sessions, directory = HELM_DIR, now = Date.now, shareName, publicOrigin = () => null, triggers } = {}) {
    this.sessions = sessions; this.directory = directory; this.filename = join(directory, 'schedules.json');
    this.now = now; this.shareName = shareName; this.publicOrigin = publicOrigin;
    this.records = []; this.running = new Set(); this.generation = 0; this.rates = new Map();
    /** When the moving due time of a waiting task was last saved: once a minute is enough. */
    this.waitingSaved = new Map();
    if (existsSync(this.filename)) {
      const data = JSON.parse(readFileSync(this.filename, 'utf8'));
      if (!Array.isArray(data) || data.length > MAX_TASKS) throw new Error('saved schedules are invalid');
      this.records = data;
    }
    this.triggers = new EventTriggers({ ...triggers, schedules: this, sessions, now });
  }
  persist() {
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(`${this.filename}.tmp`, JSON.stringify(this.records), { mode: 0o600 });
    renameSync(`${this.filename}.tmp`, this.filename);
  }
  view(record, includeLinks = true) {
    const { webhookToken, hmacSecret, deliveries, ...visible } = record;
    const path = webhookToken ? `/hooks/${record.id}/${webhookToken}` : null;
    const result = record.type === 'event' ? this.triggers.visible(record) : visible;
    if (!path) return result;
    const origin = this.publicOrigin();
    return { ...result, webhook: { hasSecret: !!hmacSecret, error: this.listenerError || null,
      ...(includeLinks ? { path, url: this.port && origin ? `${origin}${path}` : null,
        ...(record.type === 'event' && this.port ? { localUrl: `http://127.0.0.1:${this.port}${path}` } : {}) } : {}) },
      deliveries: (deliveries || []).map(({ prompt, ...receipt }) => receipt) };
  }
  list(sessionId, includeLinks) {
    return { supportsTriggers: true, schedules: this.records.filter(r => !sessionId || r.sessionId === sessionId).map(r => this.view(r, includeLinks)), timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, error: this.backgroundError || this.triggerError || null };
  }
  observeChat(session, event) {
    try {
      if (event) this.triggers.observeChat(session, event);
      else this.triggers.observeNative(session);
    } catch (error) { this.triggerError = error.message; }
  }
  async saveTrigger(input) {
    if (this.records.length >= MAX_TASKS) throw new Error('This machine has too many scheduled tasks.');
    const generation = this.generation;
    if (input.event?.kind === 'webhook') await this.listen();
    const record = await this.triggers.create(input, randomBytes(8).toString('hex'), token());
    if (generation !== this.generation) throw new Error('Helm is stopping. Try again after it starts.');
    if (this.records.length >= MAX_TASKS) throw new Error('This machine has too many scheduled tasks.');
    this.records.push(record);
    this.persist();
    this.triggers.background(record);
    return { schedule: this.view(record, false) };
  }
  save(input) {
    const current = input.id ? this.records.find(r => r.id === input.id) : null;
    if (input.id && !current) throw new Error('schedule not found');
    if (!current && input.type === 'event') return this.saveTrigger(input);
    if (current?.type === 'event') {
      if (typeof input.enabled !== 'boolean' || Object.keys(input).some(key => key !== 'id' && key !== 'enabled')) throw new Error('Use helm when to pause or resume this trigger.');
      this.triggers.setEnabled(current, input.enabled);
      if (input.enabled) this.triggers.background(current);
      return { schedule: this.view(current, false) };
    }
    // Pausing needs no checks: it must work while a run is sending, and for a
    // chat that is archived or deleted.
    if (current && input.enabled === false && Object.keys(input).every(key => key === 'id' || key === 'enabled')) {
      current.enabled = false; this.persist(); return { schedule: this.view(current) };
    }
    if (!current && this.records.length >= MAX_TASKS) throw new Error('too many scheduled tasks');
    if (current && this.running.has(current.id)) throw new Error('wait for the current dispatch to finish');
    const next = { ...current, ...input };
    const session = this.sessions.get(next.sessionId);
    if (!session.driver || session.external || session.archived || session.delegation || session.nativeChat || session.nativeCli) throw new Error('choose an active Helm thread for scheduled work');
    if (typeof next.prompt !== 'string' || !next.prompt.trim() || next.prompt.length > 32000) throw new Error('a scheduled task needs 1–32000 characters');
    const type = next.type || 'interval';
    if (!['interval', 'fixed_time', 'webhook'].includes(type)) throw new Error('invalid trigger');
    if (type === 'interval' && (!Number.isInteger(next.intervalMinutes) || next.intervalMinutes < 5 || next.intervalMinutes > 525600)) throw new Error('choose an interval between 5 minutes and one year');
    if (type === 'fixed_time') {
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(next.timeOfDay)) throw new Error('choose a time in HH:MM format');
      try { new Intl.DateTimeFormat('en-US', { timeZone: next.timeZone }).format(); } catch { throw new Error('choose an IANA time zone'); }
      if (next.weekdays != null && (!Array.isArray(next.weekdays) || next.weekdays.length > 7 || next.weekdays.some(d => !Number.isInteger(d) || d < 0 || d > 6))) throw new Error('invalid weekdays');
    }
    for (const key of ['enabled', 'freshThread', 'rotateToken']) if (next[key] != null && typeof next[key] !== 'boolean') throw new Error(`${key} must be true or false`);
    if (next.nextRunAt != null && (!Number.isFinite(next.nextRunAt) || next.nextRunAt <= 0)) throw new Error('invalid next run time');
    if (input.hmacSecret != null && (typeof input.hmacSecret !== 'string' || input.hmacSecret.length > 256 || input.hmacSecret && input.hmacSecret.length < 16)) throw new Error('HMAC secret needs 16–256 characters');
    const record = {
      id: current?.id ?? randomBytes(8).toString('hex'), sessionId: session.id,
      name: String(next.name || 'Scheduled task').slice(0, 100), prompt: next.prompt.trim(), type,
      intervalMinutes: next.intervalMinutes, timeOfDay: next.timeOfDay,
      timeZone: next.timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone, weekdays: [...new Set(next.weekdays || [])],
      freshThread: next.freshThread ?? false, enabled: next.enabled ?? true,
      createdAt: current?.createdAt ?? this.now(), lastRunAt: current?.lastRunAt, lastSessionId: current?.lastSessionId,
      lastTurnId: current?.lastTurnId, lastError: current?.lastError, dispatching: current?.dispatching,
      ...(type === 'webhook' ? { webhookToken: input.rotateToken ? token() : current?.webhookToken || token(), hmacSecret: input.hmacSecret ?? current?.hmacSecret ?? '',
        deliveries: input.rotateToken ? [] : current?.deliveries || [] } : {}),
    };
    const changed = !current || ['type', 'intervalMinutes', 'timeOfDay', 'timeZone', 'weekdays'].some(key => JSON.stringify(record[key]) !== JSON.stringify(current[key] ?? (key === 'type' ? 'interval' : key === 'weekdays' ? [] : undefined)));
    record.nextRunAt = type === 'webhook' ? null : input.nextRunAt ?? (!changed ? current.nextRunAt : nextScheduledRun(record, this.now()));
    // Edits invalidate queued webhook payloads rendered against the previous template.
    if (current && (current.prompt !== record.prompt || current.sessionId !== record.sessionId || current.freshThread !== record.freshThread || input.hmacSecret != null)) record.deliveries = [];
    this.records = [...this.records.filter(r => r.id !== record.id), record]; this.persist();
    return { schedule: this.view(record) };
  }
  remove(id) {
    const record = this.records.find(r => r.id === id);
    if (this.running.has(id) || this.triggers.checking.has(id) && record?.run) throw new Error('wait for the current dispatch to finish');
    if (record?.type === 'event') record.enabled = false;
    this.records = this.records.filter(r => r.id !== id); this.rates.delete(id); this.waitingSaved.delete(id); this.persist(); return { ok: true };
  }
  /** An error that nobody handled yet blocks its own chat. An error that the owner dismissed does not. */
  errorBlocks(chat) { return !!chat?.recovery && !chat.recovery.dismissed; }
  /** A new chat does not need the last one to be well, but it would meet the same usage limit. */
  limitBlocks(chat) { return this.errorBlocks(chat) && chat.recovery.kind === 'limited' && chat.recovery.resetAt > this.now(); }
  chatError(record) {
    if (record.freshThread) return null;
    try { return this.errorBlocks(this.sessions.get(record.sessionId)) ? CHAT_ERROR : null; } catch { return null; }
  }
  async run(id, manual = true, delivery = null) {
    const record = this.records.find(r => r.id === id);
    if (!record) throw new Error('schedule not found');
    if (record.type === 'event') throw new Error('This task starts when its event happens.');
    if (this.running.has(id)) return { skipped: true, reason: 'This task is already dispatching.' };
    if (record.type === 'webhook' && !delivery) {
      delivery = record.deliveries?.find(d => d.status === 'pending' || d.status === 'error');
      if (!delivery) throw new Error('Webhook tasks need a delivery. POST to the secret URL.');
    }
    const source = this.sessions.get(record.sessionId);
    let last; try { last = record.lastSessionId && this.sessions.get(record.lastSessionId); } catch { /* deleted result */ }
    const failed = record.freshThread ? this.limitBlocks(source) || this.limitBlocks(last) : this.errorBlocks(source);
    if (source.archived || source.stoppedAt || failed || (record.freshThread ? last && !last.archived && (last.stoppedAt || !this.sessions.canReturnTask(last.id)) : !this.sessions.canReturnTask(source.id))) {
      // A busy chat runs a timed task as soon as it is free, however long that
      // takes: the due time moves along with it. A stopped chat's does not.
      const held = source.archived || source.stoppedAt || failed || record.freshThread && last?.stoppedAt;
      const error = !source.archived && !source.stoppedAt && this.chatError(record);
      if (!manual && error && !record.lastError?.endsWith(error)) { record.lastError = error; this.persist(); }
      if (!manual && record.type === 'fixed_time' && !held) {
        const saved = this.waitingSaved.get(id) ?? 0;
        record.nextRunAt = this.now();
        if (record.nextRunAt - saved >= 60000) { this.waitingSaved.set(id, record.nextRunAt); this.persist(); }
      }
      return { skipped: true, reason: error || 'The thread is busy, stopped, or needs attention.' };
    }
    const generation = this.generation;
    const stopGeneration = source.stopGeneration ?? 0;
    const turnId = delivery?.turnId || record.dispatching || `local-schedule-${id}-${this.now()}-${randomBytes(3).toString('hex')}`;
    // No work can start before this synchronous save. Keep the task due
    // when storage fails so the next tick can retry without a restart.
    const previous = record.dispatching;
    record.dispatching = turnId;
    try { this.persist(); }
    catch (error) {
      record.dispatching = previous;
      record.lastError = error.message;
      error.interrupted = true;
      throw error;
    }
    this.running.add(id);
    try {
      let session = source;
      if (record.freshThread) {
        session = this.sessions.findAutomationSession?.(turnId) || await this.sessions.start({
          cwd: source.quick ? undefined : source.cwd, quick: !!source.quick, profileId: source.profileId, model: source.model,
          outsideInput: !!delivery, mode: source.mode, effort: source.effort, speed: source.speed, title: record.name, originAutomationId: turnId,
        });
      }
      if (generation !== this.generation || source.stoppedAt || source.archived || (source.stopGeneration ?? 0) !== stopGeneration) throw new Error('automation cancelled before dispatch');
      const accepted = this.sessions.events?.turnState(session.id, turnId);
      if (record.freshThread && (session.archived || session.stoppedAt || this.errorBlocks(session) || !accepted && !this.sessions.canReturnTask(session.id))) return { skipped: true, reason: 'The execution thread is waiting for startup or approval.' };
      if (delivery && !accepted) {
        const error = outsideModeError(session);
        if (error) throw new Error(error);
      }
      await this.sessions.input(session.id, delivery?.prompt || record.prompt, { turnId, delivery: 'queue', source: delivery ? 'webhook' : 'schedule' });
      record.lastTurnId = turnId; record.lastSessionId = session.id; record.lastRunAt = this.now();
      record.nextRunAt = nextScheduledRun(record, this.now()); delete record.lastError; delete record.dispatching;
      if (delivery) { delivery.status = 'sent'; delivery.sessionId = session.id; delete delivery.prompt; }
      this.persist(); return { ok: true, sessionId: session.id, turnId };
    } catch (error) {
      // A Helm restart is not a task failure. Keep the task on and keep its
      // dispatch identity, so the next Helm resumes the same turn once.
      if (generation !== this.generation) error.interrupted = true;
      else { record.lastError = error.message; record.enabled = false; }
      // Retain the durable dispatch identity: resuming after uncertain delivery
      // must reuse the same turn/thread rather than duplicate the work.
      if (delivery) delivery.status = 'error';
      const target = record.freshThread ? this.sessions.findAutomationSession?.(turnId) : source;
      const state = target && this.sessions.events?.turnState(target.id, turnId);
      if (state === 'failed' || state === 'removed') {
        delete record.dispatching;
        if (delivery) delivery.turnId = `local-hook-${record.id}-${randomBytes(12).toString('hex')}`;
      }
      this.persist(); throw error;
    } finally { this.running.delete(id); }
  }
  async receive(id, suppliedToken, { body = '', rawBody, headers = {}, query = {} } = {}) {
    const record = this.records.find(r => r.id === id && isWebhook(r));
    if (!record || !same(record.webhookToken, suppliedToken)) return { status: 404, error: 'Webhook not found' };
    if ((rawBody?.length ?? Buffer.byteLength(body)) > MAX_BODY) return { status: 413, error: 'Webhook body exceeds 16 KiB' };
    if (record.type === 'event') return this.triggers.webhook(record, body, headers, rawBody);
    if (!record.enabled) return { status: 409, error: 'Automation is paused' };
    if (record.hmacSecret) {
      const expected = `sha256=${createHmac('sha256', record.hmacSecret).update(rawBody || body).digest('hex')}`;
      if (!same(expected, headers['x-hub-signature-256'])) return { status: 401, error: 'Invalid signature' };
    }
    const deliveryId = String(headers['x-github-delivery'] || headers['idempotency-key'] || token());
    if (deliveryId.length > 128) return { status: 400, error: 'Delivery ID exceeds 128 characters' };
    const prior = record.deliveries?.find(d => d.id === deliveryId);
    if (prior) return { status: 202, deliveryId, state: prior.status, duplicate: true };
    const rate = this.rates.get(id);
    const bucket = rate && rate.at > this.now() - 60000 ? rate : { at: this.now(), count: 0 };
    this.rates.set(id, bucket);
    if (++bucket.count > 30 || (record.deliveries || []).filter(d => d.status === 'pending').length >= 8) return { status: 429, error: 'Webhook queue is full; retry later' };
    const prompt = renderWebhookPrompt(record.prompt, { body, headers, query });
    if (!prompt.trim() || prompt.length > 32000) return { status: 413, error: 'Rendered task exceeds 32000 characters' };
    const delivery = { id: deliveryId, at: this.now(), status: 'pending', prompt, turnId: `local-hook-${record.id}-${randomBytes(12).toString('hex')}` };
    const oldDeliveries = record.deliveries;
    record.deliveries = [...(oldDeliveries || []).slice(-(MAX_DELIVERIES - 1)), delivery];
    try { this.persist(); }
    catch (error) {
      if (oldDeliveries === undefined) delete record.deliveries;
      else record.deliveries = oldDeliveries;
      throw error;
    }
    this.backgroundTick(); return { status: 202, deliveryId, state: 'pending' };
  }
  async tick() {
    if (this.ticking) return;
    this.ticking = true;
    const generation = this.generation;
    try {
      for (const record of [...this.records]) {
        if (generation !== this.generation) break;
        if (record.type === 'event' || !record.enabled || this.running.has(record.id)) continue;
        if (record.type === 'fixed_time' && !record.dispatching && this.now() - record.nextRunAt > 600000) record.lastError = missedRun(record, this.chatError(record));
        const delivery = record.type === 'webhook' ? record.deliveries?.find(d => d.status === 'pending' || d.status === 'error') : null;
        if (record.type === 'webhook' ? !delivery : record.nextRunAt > this.now()) continue;
        try {
          if (record.type === 'fixed_time' && !record.dispatching && this.now() - record.nextRunAt > 600000) {
            record.nextRunAt = nextScheduledRun(record, this.now()); this.persist(); continue;
          }
          await this.run(record.id, false, delivery);
        }
        catch (error) { if (!error.interrupted) { record.lastError = error.message; record.enabled = false; this.persist(); } }
      }
    } finally { this.ticking = false; }
  }
  // The webhook Spin is open while a webhook task is on. Stop on it pauses
  // them all; `helm schedule resume` opens it again.
  share() {
    return this.port && this.records.some(r => isWebhook(r) && r.enabled) ? { name: this.shareName, port: this.port, automation: true, createdAt: 0 } : null;
  }
  closeWebhooks() {
    const paused = this.records.filter(r => isWebhook(r) && r.enabled);
    for (const record of paused) record.enabled = false;
    if (paused.length) this.persist();
    return paused.map(({ id, name }) => ({ id, name }));
  }
  listen() {
    if (!this.shareName) return Promise.resolve();
    this.listening ??= this.openListener().catch(error => {
      this.listenerError = error.message;
      this.listening = null;
      throw error;
    });
    return this.listening;
  }
  async openListener() {
    this.server = createServer({ maxHeaderSize: 8192, requestTimeout: 10000, headersTimeout: 10000 }, (req, res) => {
      const reply = (status, data) => { res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(data)); };
      let url; try { url = new URL(req.url, 'http://localhost'); } catch { reply(400, { error: 'Invalid URL' }); return; }
      const match = /^\/hooks\/([a-f0-9]{16})\/([a-f0-9]{48})$/.exec(url.pathname);
      if (!match) { reply(404, { error: 'Webhook not found' }); return; }
      if (req.method !== 'POST') { reply(405, { error: 'Use POST' }); return; }
      const record = this.records.find(r => r.id === match[1]);
      if (!record || !same(record.webhookToken, match[2])) { reply(404, { error: 'Webhook not found' }); return; }
      const chunks = []; let bytes = 0, rejected = false;
      req.on('data', chunk => { bytes += chunk.length; if (bytes > MAX_BODY) { if (!rejected) reply(413, { error: 'Webhook body exceeds 16 KiB' }); rejected = true; } else chunks.push(chunk); });
      req.on('error', () => { if (!res.headersSent) reply(400, { error: 'Incomplete request' }); });
      req.on('end', () => {
        if (rejected) return;
        const rawBody = Buffer.concat(chunks), body = rawBody.toString('utf8');
        this.receive(match[1], match[2], { body, rawBody, headers: req.headers, query: Object.fromEntries(url.searchParams) })
          .then(({ status, ...data }) => reply(status, data)).catch(() => reply(503, { error: 'Automation unavailable' }));
      });
    });
    const server = this.server;
    const portFile = join(this.directory, 'webhook-port');
    const preferred = existsSync(portFile) ? Number(readFileSync(portFile, 'utf8')) : 0;
    const bind = port => new Promise((resolve, reject) => {
      const ready = () => { server.off('error', failed); resolve(); };
      const failed = error => { server.off('listening', ready); reject(error); };
      server.once('error', failed);
      server.listen(port, '127.0.0.1', ready);
    });
    try { await bind(Number.isInteger(preferred) && preferred >= 0 && preferred <= 65535 ? preferred : 0); }
    catch (error) {
      if (error.code !== 'EADDRINUSE') throw error;
      await bind(0);
    }
    if (this.server !== server) { server.close(); return; }
    this.port = server.address().port; server.unref();
    this.listenerError = null;
    mkdirSync(this.directory, { recursive: true });
    writeFileSync(portFile, String(this.port), { mode: 0o600 });
  }
  backgroundTick() { void this.tick().then(() => { this.backgroundError = null; }).catch(error => { this.backgroundError = error.message; }); }
  start() {
    if (this.timer) return;
    void this.listen().catch(error => { this.listenerError = error.message; });
    this.timer = setInterval(() => this.backgroundTick(), 15000); this.timer.unref?.(); this.backgroundTick();
    this.triggerTimer = setInterval(() => {
      void this.triggers.tick().then(() => { this.triggerError = null; }).catch(error => { this.triggerError = error.message; });
    }, 5000);
    this.triggerTimer.unref?.();
  }
  stop() {
    this.generation += 1;
    clearInterval(this.timer); this.timer = null;
    clearInterval(this.triggerTimer); this.triggers.stop();
    this.server?.close(); this.server = null; this.port = null; this.listening = null;
  }
}
