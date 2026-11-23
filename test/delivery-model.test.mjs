import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';

const root = mkdtempSync(join(tmpdir(), 'helm-model-'));
const home = join(root, 'helm');
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, {
  HELM_DIR: home, HELM_DB: join(root, 'hub.sqlite'), HELM_SSH_DIR: join(root, 'ssh'),
  HELM_PROCS_SOCKET: join(root, 'p.sock'), HELM_TERMINALS_SOCKET: join(root, 't.sock'),
  HELM_NATIVE_SOCKET: join(root, 'n.sock'), HELM_NO_SERVICE: '1', HELM_NO_SYSTEMD_RUN: '1', HELM_NO_UPDATE: '1',
});
test.after(() => rmSync(root, { recursive: true, force: true }));

const { Daemon } = await import('../packages/connect/src/agent.js');
const { Sessions } = await import('../packages/connect/src/sessions.js');
const { Driver } = await import('../packages/connect/src/drivers/index.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { InputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { AgentMessages } = await import('../packages/connect/src/agent-messages.js');
const { accountKey, savePickerPrefs } = await import('../packages/connect/src/settings.js');
const { reliableInput } = await import('../packages/protocol/reliable-input.js');
const { ENGINES } = await import('../packages/connect/src/engines.js');

const engines = ['claude', 'codex', 'pi', 'opencode', 'agy', 'webchat'];
mkdirSync(home, { recursive: true });
const profiles = engines.flatMap(engine => ['chosen', 'hidden', 'ready'].map(name => ({
  id: `${engine}-${name}`, engine, source: 'alias',
  cmd: ENGINES[engine].bin || 'webchat',
  env: { [ENGINES[engine].homeEnv]: join(root, engine, name) },
})));
writeFileSync(join(home, 'profiles.json'), JSON.stringify({ version: 1, profiles }));
savePickerPrefs({ hidden: profiles.filter(p => p.id.endsWith('-hidden')).map(accountKey) });

function rng(seed) {
  let value = seed >>> 0 || 0x9e3779b9;
  return n => {
    value ^= value << 13;
    value ^= value >>> 17;
    value ^= value << 5;
    return (value >>> 0) % n;
  };
}

class OfflineHost extends EventEmitter {
  has() { return false; }
  hasProc() { return false; }
  nativeSessions() { return []; }
  detach() {}
}
class Runtime extends EventEmitter {
  async listLive() { return new Map(); }
  watch() {}
}

// This models the process boundary. The session, queue, send records, RPC,
// CLI retry, account fallback, and daemon replacement all use production code.
class Agent extends Driver {
  constructor(opts, process) {
    super(opts);
    this.process = process;
    this.engineSessionId ||= 'model-history';
  }
  async start() {
    if (this.process.offline) throw new Error('The fake agent link is down.');
    this.process.driver = this;
  }
  async send(text, { inputId, clientId, beforeWrite }) {
    await this.start();
    beforeWrite();
    this.process.write(inputId, clientId);
    this.push('turn.start', { turnId: clientId, inputId, text, tentative: true });
    this.push('status', { status: 'working' });
  }
  async checkDelivery({ clientId, inputId }) {
    if (this.process.receipts.has(clientId)) this.push('input.receipt', { turnId: clientId, inputId, complete: true });
  }
  async interrupt() { this.settle(false, 'interrupted'); }
  async kill() { this.push('status', { status: 'exited' }); }
  async suspend() { this.process.driver = null; }
  ambiguous() {
    if (!this.process.active) return;
    this.push('input.failed', { inputId: this.process.active.inputId, error: 'Unnumbered refusal', deliveryUncertain: true });
    this.push('status', { status: 'idle' });
  }
  settle(accepted, status = 'ok') {
    const active = this.process.active;
    if (active && accepted) {
      this.process.receipts.add(active.clientId);
      this.push('input.receipt', { turnId: active.clientId, inputId: active.inputId });
    }
    if (active) this.push('turn.done', { turnId: active.clientId, status, ...(status === 'error' ? { error: 'Request refused' } : {}) });
    this.process.active = null;
    this.push('status', { status: 'idle' });
  }
}

async function scenario(seed, clock) {
  const pick = rng(seed);
  const engine = engines[seed % engines.length];
  const place = mkdtempSync(join(root, 'case-'));
  const folder = join(place, 'work'), replacement = join(place, 'new');
  mkdirSync(folder); mkdirSync(replacement);
  const events = new EventLog(join(place, 'events'));
  const trace = [];
  const peer = {
    driver: null, active: null, writes: new Map(), receipts: new Set(), tickets: new Map(), running: false, offline: false,
    write(inputId, clientId) {
      this.writes.set(inputId, (this.writes.get(inputId) ?? 0) + 1);
      this.active = { inputId, clientId };
      this.tickets.set(inputId, this.active);
    },
  };
  let sessions, inbox, messages, id;
  const tracked = new Map();
  const refusals = new Map();
  const pending = new Set();
  const account = `${engine}-ready`;
  const boot = () => {
    const host = new OfflineHost();
    const procHost = new class extends OfflineHost {
      hasProc() { return peer.running; }
    }();
    sessions = new Sessions(new Runtime(), {
      events, nativeDiscovery: false, terminals: host, nativeHost: host, procHost, turnSettleMs: 1,
      makeDriver: (_, opts) => new Agent(opts, peer),
      launchAuth: async rows => new Map(rows.map(p => [p.id, p.id.endsWith('-chosen') ? 'unauthenticated' : 'authenticated'])),
    });
    sessions.folderCandidates = async () => [];
    // Workspace backups have their own tests. Do not race directory copies
    // on the real disk against the short, simulated delivery lease.
    sessions.checkpoints.capture = async (_chat, ticket) => ({ id: ticket.turnId });
    inbox = new InputDelivery(sessions, { dir: join(place, 'sends'), claimMs: 10, receiptMs: 30 });
    messages = new AgentMessages({ sessions, delivery: inbox, self: 'receiver', dir: join(place, 'relays') });
  };
  const advance = async () => {
    clock.tick(40);
    await yieldTurn();
    await yieldTurn();
  };
  const shutdown = async () => {
    inbox.stop();
    await sessions.stop();
    // A real restart exits the old process. A late folder probe from this
    // instance must not overwrite the replacement daemon's session index.
    sessions.flush = () => true;
  };
  const restart = async () => {
    await shutdown();
    boot();
    await sessions.resume();
    inbox.resume();
  };
  const rpc = (method, params) => Daemon.prototype.dispatch.call({ sessions, inputDelivery: inbox }, method, params, 'phone');
  const send = (request, cli = false) => {
    const run = request.relay ? messages.receive(request.relay, 'sender')
      : cli ? reliableInput(rpc, request, { messageId: request.messageId, sleep: advance }) : rpc('session.deliver', request);
    pending.add(run);
    void run.then(() => refusals.delete(request.messageId), error => refusals.set(request.messageId, error))
      .finally(() => pending.delete(run));
  };
  const check = async request => {
    const count = [...peer.writes.values()].reduce((sum, n) => sum + n, 0);
    await rpc('session.action-status', { kind: 'input', actionId: request.messageId, check: true });
    assert.equal([...peer.writes.values()].reduce((sum, n) => sum + n, 0), count, 'Check again wrote to the process');
  };
  const invariant = () => {
    for (const count of peer.writes.values()) assert.ok(count <= 1, 'a numbered send wrote twice');
    const log = events.tail(id, 0);
    for (const request of tracked.values()) {
      const { delivery } = inbox.status(request.messageId, request.relay ? 'agent:sender:child' : 'phone');
      if (!delivery) continue;
      if (delivery.accepted) {
        const ticket = log.find(e => e.type === 'turn.start' && e.messageId === request.messageId);
        const write = log.findLast(e => e.type === 'turn.deliver' && e.turnId === ticket?.turnId && !e.requeued);
        assert.ok(write?.clientId && peer.receipts.has(write.clientId), 'acceptance without this message’s receipt');
      }
      if (['uncertain', 'failed'].includes(delivery.state)) assert.ok(delivery.reason, 'a blocked send has no reason');
    }
    assert.equal(sessions.get(id).profileId, account, 'a hidden or signed-out account ran the chat');
  };
  const stages = ['tab', 'tabs', 'cli', 'relay', 'check', 'retry', 'receipt', 'refuse', 'ambiguous', 'lose',
    'restart', 'send-then-restart', 'reconnect', 'stop', 'delete-folder', 'move'];
  try {
    boot();
    const chat = await sessions.start({ cwd: folder, profileId: `${engine}-chosen` });
    id = chat.id;
    for (let step = 0; step < 24; step++) {
      const action = stages[pick(stages.length)];
      trace.push(action);
      const held = [...tracked.values()][pick(Math.max(1, tracked.size))];
      if (['tab', 'tabs', 'cli', 'relay', 'send-then-restart'].includes(action)) {
        const messageId = (step + 1).toString(16).padStart(32, '0');
        const request = { id, messageId, data: 'The same words', delivery: 'queue' };
        if (action === 'relay') request.relay = { id: messageId, to: { id, env: 'receiver' }, from: { id: 'child', env: 'sender', title: 'Child' },
          asUser: false, at: Date.now(), replyTo: null, text: request.data };
        tracked.set(messageId, request);
        send(request, action === 'cli');
        if (action === 'tabs') send(request);
        if (action === 'send-then-restart') { await restart(); send(request); }
      } else if (action === 'check' && held && !held.relay) await check(held);
      else if (action === 'retry' && held) { if (!held.relay) await check(held); send(held); }
      else if (action === 'receipt') {
        if (step % 3 === 0 && peer.driver && peer.tickets.size) {
          const tickets = [...peer.tickets.values()];
          const ticket = tickets[(step + seed) % tickets.length];
          peer.receipts.add(ticket.clientId);
          peer.driver.push('input.receipt', { turnId: ticket.clientId, inputId: ticket.inputId, complete: ticket !== peer.active });
          trace[trace.length - 1] = 'late-receipt';
        } else peer.driver?.settle(true);
      }
      else if (action === 'refuse') peer.driver?.settle(false, 'error');
      else if (action === 'ambiguous') peer.driver?.ambiguous();
      else if (action === 'lose') peer.driver?.settle(false);
      else if (action === 'restart') {
        peer.running = pick(2) === 0 && !!peer.active;
        peer.offline = peer.running && pick(3) === 0;
        if (!peer.running) peer.active = null;
        await restart();
      } else if (action === 'reconnect') {
        peer.offline = false;
        const recovery = sessions.get(id).recovery;
        if (recovery) await rpc('session.recover', { id, recoveryAt: recovery.at, reconnect: true });
      } else if (action === 'stop') await sessions.interrupt(id);
      else if (action === 'delete-folder') {
        const cwd = sessions.get(id).cwd;
        if ([folder, replacement].includes(cwd) && existsSync(cwd)) rmSync(cwd, { recursive: true });
      }
      else if (action === 'move' && sessions.get(id).status === 'idle') {
        mkdirSync(replacement, { recursive: true });
        await sessions.changeFolder(id, replacement).catch(() => {});
      }
      await advance();
      invariant();
    }
    peer.offline = false;
    const before = sessions.get(id).recovery;
    if (before) await rpc('session.recover', { id, recoveryAt: before.at, reconnect: true });
    for (let i = 0; i <= tracked.size; i++) {
      peer.driver?.settle(true);
      const recovery = sessions.get(id).recovery;
      if (recovery?.deliveryPending || recovery?.deliveryTurnId) await sessions.recover(id, { recoveryAt: recovery.at });
      await advance();
    }
    invariant();
    for (const request of tracked.values()) {
      const { delivery } = inbox.status(request.messageId, request.relay ? 'agent:sender:child' : 'phone');
      const refusal = refusals.get(request.messageId);
      if (!delivery && request.relay && refusal?.code === 'delivery_cancelled') continue;
      assert.ok(delivery && !['queued', 'claimed', 'sent'].includes(delivery.state),
        `message ${request.messageId} cannot settle: ${delivery?.state ?? refusal?.message}; chat ${sessions.get(id).status}, stopped ${!!sessions.get(id).stoppedAt}, held ${!!sessions.get(id).queuePaused}, recovery ${JSON.stringify(sessions.get(id).recovery)}, RPCs ${pending.size}`);
    }
    clock.tick(120_000);
    await advance();
    invariant();
    for (const request of tracked.values()) {
      const { delivery } = inbox.status(request.messageId, request.relay ? 'agent:sender:child' : 'phone');
      assert.notEqual(delivery?.state, 'uncertain', `message ${request.messageId} missed its confirmation deadline`);
    }
  } catch (error) {
    throw new Error(`Seed ${seed} (${engine}). ${error.message}\nSteps: ${trace.join(', ')}. Replay with HELM_DELIVERY_SEED=${seed} npm run test:smart -- test/delivery-model.test.mjs`, { cause: error });
  } finally {
    if (sessions && inbox) await shutdown();
    await Promise.allSettled(pending);
    rmSync(join(home, 'sessions.json'), { force: true });
    rmSync(place, { recursive: true, force: true });
  }
}

test('seeded sends keep their identity through queue, RPC and restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const replay = process.env.HELM_DELIVERY_SEED;
  const regressions = [199, 472, 742, 565, 1583, 1584];
  const count = replay ? 1 : Number(process.env.HELM_DELIVERY_RUNS || 15);
  assert.ok(Number.isSafeInteger(count) && count > 0);
  const start = performance.now();
  const failures = [];
  let next = 1;
  for (let n = 0; n < count; n++) {
    while (regressions.includes(next)) next++;
    const seed = replay ? Number(replay) : regressions[n] ?? next++;
    try { await scenario(seed, t.mock.timers); }
    catch (error) { failures.push(error); }
  }
  t.diagnostic(`${count} seeds in ${((performance.now() - start) / 1000).toFixed(2)} seconds`);
  if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('\n'));
});
