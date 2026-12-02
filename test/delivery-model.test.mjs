import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { Script } from 'node:vm';
import { build } from 'esbuild';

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
const { ClaudeDriver } = await import('../packages/connect/src/drivers/claude.js');
const { OpencodeDriver } = await import('../packages/connect/src/drivers/opencode.js');
const { EventLog } = await import('../packages/connect/src/events.js');
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { AgentMessages } = await import('../packages/connect/src/agent-messages.js');
const { NativeMessageDelivery, SessionSubagents } = await import('../packages/connect/src/session-subagents.js');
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

const browserCode = await build({ entryPoints: ['apps/web/src/client.ts'], bundle: true, write: false, format: 'cjs', target: 'node22' });
const browserScript = new Script(browserCode.outputFiles[0].text, { filename: 'client.ts' });

function browser(storage, rpc) {
  const module = { exports: {} };
  browserScript.runInNewContext({ module, Date, AbortController,
    setTimeout: (fn, delay) => setTimeout(fn, Math.max(1, delay / 100)), clearTimeout, setInterval, clearInterval,
    localStorage: { get length() { return storage.size; }, key: i => [...storage.keys()][i],
      getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) },
  });
  const client = new module.exports.Client([], 'test', undefined, {});
  client.call = (_env, method, params) => rpc(method, params);
  client.readHttp = (_env, method, params) => rpc(method, params);
  return client;
}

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
  get confirmsInputWrites() { return true; }
  constructor(opts, process) {
    super(opts);
    this.process = process;
    this.generation = process.generation;
    this.engineSessionId ||= 'model-history';
  }
  async start() {
    if (this.generation !== this.process.generation) throw new Error('The old daemon has stopped.');
    if (this.process.offline) throw new Error('The fake agent link is down.');
    this.process.driver = this;
  }
  async send(text, { inputId, clientId, beforeWrite }) {
    await this.start();
    const written = beforeWrite();
    this.process.write(inputId, clientId);
    written?.();
    this.push('turn.start', { turnId: clientId, inputId, text, tentative: true });
    this.push('status', { status: 'working' });
  }
  async checkDelivery({ clientId, inputId }) {
    if (this.process.receipts.has(clientId)) this.push('input.receipt', { turnId: clientId, inputId, complete: true });
  }
  async interrupt() { this.settle(false, 'interrupted'); }
  async kill() { this.push('status', { status: 'exited' }); }
  async suspend() { if (this.process.driver === this) this.process.driver = null; }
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
  const nativeId = 'native-model';
  const nativeWrites = new Map();
  const nativeReceipts = new Set();
  const nativeRequests = new Set();
  const peer = {
    driver: null, active: null, writes: new Map(), receipts: new Set(), tickets: new Map(), running: false, offline: false, generation: 0,
    write(inputId, clientId) {
      this.writes.set(inputId, (this.writes.get(inputId) ?? 0) + 1);
      this.active = { inputId, clientId };
      this.tickets.set(inputId, this.active);
    },
  };
  let sessions, inbox, messages, native, id, sessionRecovery;
  const tracked = new Map();
  const refusals = new Map();
  const pending = new Set();
  const account = `${engine}-ready`;
  const env = 'receiver';
  const desktop = new Map();
  const rpcFor = caller => (method, params) => {
    if (method === 'session.delivery-setting') return { on: true };
    if (method === 'session.native-message-deliver') nativeRequests.add(`${caller}:${params.actionId}`);
    return Daemon.prototype.dispatch.call({ sessions, inputDelivery: inbox, nativeMessageDelivery: native, sessionRecovery }, method, params, caller);
  };
  const callers = ['desktop', 'desktop', 'phone'];
  const clients = callers.map((caller, i) => browser(i === 2 ? new Map() : desktop, rpcFor(caller)));
  const boot = () => {
    peer.generation++;
    const host = new OfflineHost();
    const procHost = new class extends OfflineHost {
      hasProc() { return peer.running; }
    }();
    const nativeHost = new class extends OfflineHost {
      nativeSessions() { return [{ id: nativeId, engine: 'claude', nativeChat: true, cwd: place, createdAt: 1 }]; }
      has(id) { return id === nativeId; }
      async view() { return ''; }
      unview() {}
      async write(_id, text) {
        const messageId = /<helm-helper-message id="([a-f0-9]{32})">/.exec(text)?.[1];
        if (messageId) nativeWrites.set(messageId, (nativeWrites.get(messageId) ?? 0) + 1);
      }
    }();
    sessions = new Sessions(new Runtime(), {
      events, nativeDiscovery: false, terminals: host, nativeHost, procHost, turnSettleMs: 1,
      makeDriver: (_, opts) => new Agent(opts, peer),
      launchAuth: async rows => new Map(rows.map(p => [p.id, p.id.endsWith('-chosen') ? 'unauthenticated' : 'authenticated'])),
    });
    sessions.machineInputDelivery = { enabled: true };
    events.legacyDelivery = () => false;
    sessions.folderCandidates = async () => [];
    // Workspace backups have their own tests. Do not race directory copies
    // on the real disk against the short, simulated delivery lease.
    sessions.checkpoints.capture = async (_chat, ticket) => ({ id: ticket.turnId });
    inbox = new NumberedInputDelivery(sessions, { dir: join(place, 'sends'), claimMs: 10, receiptMs: 30 });
    messages = new AgentMessages({ sessions, delivery: inbox, self: env, dir: join(place, 'relays') });
    const helpers = new SessionSubagents(sessions, { save: () => sessions.flush() });
    helpers.refreshNative = async chat => { chat.nativeCards = [{ id: 'helper', target: 'helper', title: 'Helper', canMessage: true }]; };
    helpers.nativeAgent = async () => ({ events: [...nativeReceipts].map(messageId => ({ messageId })) });
    sessions.messageNative = helpers.messageNative.bind(helpers);
    sessions.checkNativeDelivery = helpers.checkNativeDelivery.bind(helpers);
    native = new NativeMessageDelivery(sessions, { dir: join(place, 'native-relays'), receiptMs: 150 });
    sessions.on('input-delivery', payload => {
      for (const client of clients) client.deliver(env, 'session.delivery', payload);
    });
  };
  const advance = async () => {
    clock.tick(40);
    await yieldTurn();
    await yieldTurn();
  };
  const shutdown = async () => {
    native.stop();
    inbox.stop();
    await sessions.stop();
    // A real restart exits the old process. A late folder probe from this
    // instance must not overwrite the replacement daemon's session index.
    sessions.flush = () => true;
  };
  const restart = async () => {
    await shutdown();
    boot();
    sessionRecovery = sessions.resume().then(() => {
      inbox.resume();
      native.resume();
    });
    await sessionRecovery;
  };
  const rpc = rpcFor('cli');
  const watch = (request, run) => {
    pending.add(run);
    void run.then(() => refusals.delete(request.messageId), error => refusals.set(request.messageId, error))
      .finally(() => pending.delete(run));
  };
  const send = (request, via) => {
    const { id, messageId, data, delivery } = request;
    if (request.relay) {
      const receiver = messages;
      return watch(request, Promise.resolve(sessionRecovery).then(() => receiver.receive(request.relay, 'sender')));
    }
    if (via === 'cli') return watch(request, reliableInput(rpc, request, { legacy: false, messageId, sleep: advance }));
    const client = clients[via];
    request.views.add(via);
    if (request.native) {
      return watch(request, client.rpc(env, 'session.native-message', { id, agentId: 'helper', data, actionId: messageId })
        .then(result => client.ackNativeMessage(result.actionId)));
    }
    watch(request, client.input(env, { id, data, delivery }, undefined, messageId));
  };
  const check = async (request, via) => {
    const writes = () => [...peer.writes.values(), ...nativeWrites.values()].reduce((sum, n) => sum + n, 0);
    const count = writes();
    const client = clients[via];
    if (request.native) {
      const action = client.nativeMessageActions(env, nativeId, 'helper').find(item => item.actionId === request.messageId);
      if (action) watch(request, client.resumeNativeMessage(action, 500, true).then(result => client.ackNativeMessage(result.actionId)));
    } else {
      const action = client.pendingActions().find(item => item.actionId === request.messageId);
      if (action) watch(request, client.deliverAction(action, 500, true));
      else await rpcFor(callers[via])('session.action-status', { id, kind: 'input', actionId: request.messageId, check: true });
    }
    assert.equal(writes(), count, 'Check again wrote to the process');
  };
  const state = request => inbox.status(request.messageId, request.relay ? 'agent:sender:child' : 'cli', request.id).delivery;
  const invariant = () => {
    const log = events.tail(id, 0);
    for (const request of tracked.values()) {
      if (request.native) {
        assert.ok((nativeWrites.get(request.messageId) ?? 0) <= 1, 'a numbered helper relay wrote twice');
        continue;
      }
      const tickets = new Set(log.filter(e => e.type === 'turn.start' && e.messageId === request.messageId).map(e => e.turnId));
      const writes = [...tickets].map(ticket => [ticket, peer.writes.get(ticket) ?? 0]);
      if (writes.reduce((sum, [, count]) => sum + count, 0) > 1) {
        assert.fail(`message ${request.messageId} wrote twice: ${JSON.stringify(writes)}. Events: ${JSON.stringify(log.filter(e => tickets.has(e.turnId)))}`);
      }
      const delivery = state(request);
      if (!delivery) continue;
      if (delivery.accepted) {
        const write = log.findLast(e => e.type === 'turn.deliver' && tickets.has(e.turnId) && !e.requeued);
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
      const via = (seed + step) % clients.length;
      if (['tab', 'tabs', 'cli', 'relay', 'send-then-restart'].includes(action)) {
        const messageId = (step + 1).toString(16).padStart(32, '0');
        const terminal = action === 'relay' && (seed + step) % 2 === 0;
        const request = { id: terminal ? nativeId : id, messageId, data: 'The same words', delivery: 'queue', views: new Set(), native: terminal };
        if (action === 'relay' && !terminal) request.relay = { id: messageId, to: { id, env }, from: { id: 'child', env: 'sender', title: 'Child' },
          asUser: false, at: Date.now(), replyTo: null, text: request.data };
        tracked.set(messageId, request);
        send(request, action === 'cli' ? 'cli' : via);
        if (action === 'tabs') for (let other = 0; other < clients.length; other++) if (other !== via) send(request, other);
        if (action === 'send-then-restart') { await restart(); send(request, (via + 1) % clients.length); }
      } else if (action === 'check' && held && !held.relay) await check(held, via);
      else if (action === 'retry' && held) {
        if (held.relay) send(held, via);
        else if (held.native) await check(held, via);
        else {
          const client = clients[via];
          if (client.failedActions().some(item => item.actionId === held.messageId)) {
            watch(held, client.retryFailedAction(held.messageId));
          } else {
            const { id, data, delivery, messageId } = held;
            const inDraft = held.views.has(via) && step % 2 === 0;
            watch(held, inDraft ? client.retryDraftInput(env, { id, data, delivery }, messageId)
              : client.retryHistoryInput(env, { id, data, delivery }, messageId));
          }
        }
      }
      else if (action === 'receipt') {
        if (held?.native && nativeWrites.has(held.messageId)) nativeReceipts.add(held.messageId);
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
      if (step === (seed - 1) % 24 && action !== 'restart') {
        trace.push('restart-after-step');
        await restart();
      }
      await advance();
      invariant();
    }
    peer.offline = false;
    const before = sessions.get(id).recovery;
    if (before) await rpc('session.recover', { id, recoveryAt: before.at, reconnect: true });
    // A stopped receiver can lose the RPC before keeping a queue entry.
    // The sender still has the number, and can retry after it reconnects.
    for (const request of tracked.values()) {
      if (request.relay && !state(request) && refusals.get(request.messageId)?.code === 'delivery_pending') send(request, 'cli');
    }
    await advance();
    const unsettled = ['queued', 'claimed', 'sent'];
    for (let i = 0; i <= 2 * tracked.size + 2; i++) {
      peer.driver?.settle(true);
      const recovery = sessions.get(id).recovery;
      if (recovery?.deliveryPending || recovery?.deliveryTurnId) await sessions.recover(id, { recoveryAt: recovery.at });
      await advance();
      if (![...tracked.values()].some(request => !request.native && unsettled.includes(state(request)?.state))) break;
    }
    invariant();
    for (const request of tracked.values()) {
      if (request.native) continue;
      const delivery = state(request);
      const refusal = refusals.get(request.messageId);
      if (!delivery && request.relay && refusal?.code === 'delivery_cancelled') continue;
      if (!delivery || unsettled.includes(delivery.state)) {
        const log = events.tail(id, 0);
        const ticket = log.find(event => event.type === 'turn.start' && event.messageId === request.messageId);
        const entries = ticket && log.filter(event => event.turnId === ticket.turnId || event.inputId === ticket.turnId);
        assert.fail(`message ${request.messageId} cannot settle: ${delivery?.state ?? refusal?.message}; chat ${sessions.get(id).status}, stopped ${!!sessions.get(id).stoppedAt}, held ${!!sessions.get(id).queuePaused}, recovery ${JSON.stringify(sessions.get(id).recovery)}, agent ${peer.driver?.status}/${peer.active?.inputId}, RPCs ${pending.size}; ticket events ${JSON.stringify(entries)}`);
      }
    }
    clock.tick(120_000);
    await advance();
    invariant();
    for (const request of tracked.values()) {
      if (request.native) {
        for (const via of request.views) {
          const caller = callers[via];
          const outcome = await native.status(request.messageId, caller);
          assert.equal(outcome.state, nativeRequests.has(`${caller}:${request.messageId}`) ? 'done' : 'missing', 'terminal helper delivery did not settle');
          if (outcome.result?.accepted) assert.ok(nativeReceipts.has(request.messageId), 'helper accepted without its numbered receipt');
          await check(request, via);
          await advance();
          assert.ok(!clients[via].nativeMessageActions(env, nativeId, 'helper').some(item => item.actionId === request.messageId),
            'app kept a helper message after the server settled it');
        }
        continue;
      }
      const delivery = state(request);
      assert.notEqual(delivery?.state, 'uncertain', `message ${request.messageId} missed its confirmation deadline`);
      for (const via of request.views) {
        const client = clients[via];
        const waits = client.pendingActions().some(item => item.actionId === request.messageId);
        const failed = client.failedActions().some(item => item.actionId === request.messageId);
        assert.equal(waits, false, `app ${via} waits on a settled message ${request.messageId}`);
        assert.equal(failed, delivery?.state === 'failed' && !delivery.accepted, `app ${via} disagrees with the server for ${request.messageId}`);
      }
    }
  } catch (error) {
    throw new Error(`Seed ${seed} (${engine}). ${error.message}\nSteps: ${trace.join(', ')}. Replay with HELM_DELIVERY_SEED=${seed} npm run test:smart -- test/delivery-model.test.mjs`, { cause: error });
  } finally {
    if (sessions && inbox) await shutdown();
    for (const client of clients) client.close();
    clock.tick(120_000);
    await Promise.allSettled(pending);
    rmSync(join(home, 'sessions.json'), { force: true });
    rmSync(place, { recursive: true, force: true });
  }
}

test('seeded sends keep their identity through queue, RPC and restart', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  const replay = process.env.HELM_DELIVERY_SEED;
  const regressions = [199, 472, 742, 565, 1583, 1584, 19, 883, 1115, 1539];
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

test('Stop sends the next message and gives a safe Retry for the Claude message it dropped', { timeout: 5000 }, async t => {
  const place = mkdtempSync(join(root, 'claude-stop-'));
  const wire = new EventEmitter();
  const users = [];
  let receive, exit, driver;
  const report = entry => receive(JSON.stringify(entry) + '\n');
  const echo = user => report({ ...user, isReplay: true });
  const reply = (request, response) => report({ type: 'control_response',
    response: { request_id: request.request_id, subtype: 'success', response } });
  const pipe = {
    onData(fn) { receive = fn; },
    onExit(fn) { exit = fn; },
    write(raw) {
      const entry = JSON.parse(raw);
      if (entry.type === 'user') users.push(entry);
      else if (entry.request?.subtype === 'interrupt') wire.emit('stop', entry);
      else if (entry.type === 'control_request') queueMicrotask(() => reply(entry, {}));
      return true;
    },
    end() { exit({ code: 0 }); },
    detach() {},
  };
  const host = new OfflineHost();
  const procHost = Object.assign(new OfflineHost(), { openProc: async () => {}, procPipe: () => pipe });
  const sessions = new Sessions(new Runtime(), {
    events: new EventLog(join(place, 'events')), terminals: host, nativeHost: host, procHost, nativeDiscovery: false,
    makeDriver: (_, opts) => driver = new ClaudeDriver({ ...opts, cmd: process.execPath }),
  });
  sessions.machineInputDelivery = { enabled: true };
  sessions.checkpoints.capture = async (_chat, ticket) => ({ id: ticket.turnId });
  const inbox = new NumberedInputDelivery(sessions, { dir: join(place, 'sends') });
  const rpc = (method, params) => method === 'session.delivery-setting' ? { on: true }
    : Daemon.prototype.dispatch.call({ sessions, inputDelivery: inbox }, method, params, 'desktop');
  const client = browser(new Map(), rpc);
  const status = number => inbox.status(number, 'desktop').delivery;
  const waitForSend = async number => {
    while (!['sent', 'failed', 'done'].includes(status(number)?.state)) {
      await once(sessions, 'input-delivery', { signal: t.signal });
    }
    assert.equal(status(number).state, 'sent', JSON.stringify(status(number)));
  };
  sessions.on('input-delivery', payload => client.deliver('receiver', 'session.delivery', payload));
  t.after(async () => {
    client.close();
    inbox.stop();
    await sessions.stop();
    rmSync(join(home, 'sessions.json'), { force: true });
  });
  const { id } = await sessions.start({ cwd: place, profileId: 'claude-ready' });
  report({ type: 'system', subtype: 'init', session_id: driver.engineSessionId,
    capabilities: ['interrupt_cancel_queued_v1'], tools: [] });
  await inbox.deliver({ id, messageId: '1'.repeat(32), data: 'First request' }, 'desktop');
  echo(users[0]);
  driver.push('item.start', { id: 'tool', kind: 'tool', name: 'Read', turnId: users[0].uuid });

  const dropped = '2'.repeat(32), queued = '3'.repeat(32);
  const sent = client.input('receiver', { id, data: 'Unread request' }, undefined, dropped);
  void sent.catch(() => {});
  await waitForSend(dropped);
  await sent;
  await inbox.deliver({ id, messageId: queued, data: 'Waiting request', delivery: 'queue' }, 'desktop');
  const request = once(wire, 'stop', { signal: t.signal });
  const stopped = sessions.interrupt(id);
  const [interrupt] = await request;
  assert.equal(interrupt.request.cancel_queued, true);
  reply(interrupt, { cancelled: [users[1].uuid], still_queued: [] });
  report({ type: 'result', subtype: 'error_during_execution', is_error: true });
  assert.deepEqual(await stopped, { ok: true, next: true });
  const failed = inbox.status(dropped, 'desktop').delivery;
  assert.equal(failed.state, 'failed');
  assert.equal(failed.safeToRetry, true);
  assert.equal(failed.noWrite, undefined);
  assert.equal(client.failedActions().find(action => action.actionId === dropped)?.failure.safeToRetry, true);

  await waitForSend(queued);
  echo(users[2]);
  report({ type: 'result', subtype: 'success' });
  const retried = await client.retryFailedAction(dropped);
  assert.equal(retried.delivery.messageId, dropped);
  await waitForSend(dropped);
  assert.deepEqual(users.map(user => user.message.content), [
    'First request', 'Unread request', 'Waiting request', 'Unread request',
  ].map(text => [{ type: 'text', text }]));
  assert.notEqual(users[1].uuid, users[3].uuid);
});

for (const steerRepliesFirst of [false, true]) {
  test(`OpenCode 1 Stop offers Retry for an unread Send now (${steerRepliesFirst ? 'steer' : 'turn'} reply first)`, { timeout: 5_000 }, async t => {
    const place = mkdtempSync(join(root, 'opencode-stop-'));
    const cmd = join(place, 'opencode');
    writeFileSync(cmd, '#!/bin/sh\nprintf "1.19.0\\n"\n', { mode: 0o700 });
    const prompts = [];
    let receive, exit;
    const report = entry => receive(JSON.stringify({ jsonrpc: '2.0', ...entry }) + '\n');
    const reply = (request, result) => report({ id: request.id, result });
    const pipe = {
      onData(fn) { receive = fn; },
      onExit(fn) { exit = fn; },
      write(raw) {
        const request = JSON.parse(raw);
        if (request.method === 'session/prompt') prompts.push(request);
        else if (request.method === 'session/cancel') {
          const cancelled = { stopReason: 'cancelled' };
          if (steerRepliesFirst) reply(prompts[1], cancelled);
          reply(prompts[0], cancelled);
          if (!steerRepliesFirst) reply(prompts[1], cancelled);
        } else if (request.id) queueMicrotask(() => reply(request, { sessionId: 'opencode-test' }));
        return true;
      },
      end() { exit({ code: 0 }); },
      detach() {},
    };
    const host = new OfflineHost();
    const procHost = Object.assign(new OfflineHost(), { openProc: async () => {}, procPipe: () => pipe });
    const sessions = new Sessions(new Runtime(), {
      events: new EventLog(join(place, 'events')), terminals: host, nativeHost: host, procHost, nativeDiscovery: false,
      makeDriver: (_, opts) => new OpencodeDriver({ ...opts, cmd }),
    });
    sessions.machineInputDelivery = { enabled: true };
    const inbox = new NumberedInputDelivery(sessions, { dir: join(place, 'sends') });
    t.after(async () => {
      inbox.stop();
      await sessions.stop();
      rmSync(join(home, 'sessions.json'), { force: true });
    });
    const { id } = await sessions.start({ cwd: place, profileId: 'opencode-ready' });
    const { delivery: first } = await inbox.deliver({ id, messageId: '1'.repeat(32), data: 'First request' });
    assert.equal(first.state, 'sent');
    report({ method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk',
      content: { type: 'text', text: 'Working' } } } });

    const dropped = { id, messageId: '2'.repeat(32), data: 'Unread request', delivery: 'queue' };
    const queued = { id, messageId: '3'.repeat(32), data: 'Waiting request', delivery: 'queue' };
    await inbox.deliver(dropped);
    const ticket = sessions.events.tail(id, 0).find(event => event.messageId === dropped.messageId);
    assert.equal((await sessions.sendNow(id, ticket.turnId)).sent, true);
    await inbox.deliver(queued);
    assert.deepEqual(await sessions.interrupt(id), { ok: true, next: true });

    const status = request => inbox.status(request.messageId).delivery;
    const failed = status(dropped);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.safeToRetry, true);
    assert.equal(failed.noWrite, undefined);
    const waitForState = async (request, state) => {
      while (status(request)?.state !== state) await once(sessions, 'input-delivery', { signal: t.signal });
    };
    await waitForState(queued, 'sent');
    reply(prompts[2], { stopReason: 'end_turn' });
    await waitForState(queued, 'done');
    await inbox.deliver({ ...dropped, retry: true, retryFrom: failed.revision });
    await waitForState(dropped, 'sent');
    assert.deepEqual(prompts.map(prompt => prompt.params.prompt.at(-1).text), [
      'First request', 'Unread request', 'Waiting request', 'Unread request',
    ]);
    assert.notEqual(prompts[1].id, prompts[3].id);
  });
}

for (const cut of ['queued', 'claimed', 'reading draft', 'before terminal write', 'after terminal write', 'sent', 'accepted']) {
  test(`terminal delivery survives restart at ${cut}`, { timeout: 5_000 }, async t => {
    const place = mkdtempSync(join(root, 'native-write-'));
    const id = 'native-cut', messageId = '7'.repeat(32);
    const request = { id, messageId, data: 'Restore work once' };
    const gate = Promise.withResolvers(), resume = Promise.withResolvers();
    const received = new Map();
    let daemon, first = true, writes = 0;
    const crash = label => {
      if (!first || label !== cut) return;
      const delivery = daemon.inbox.status(messageId).delivery;
      first = false;
      daemon.inbox.stop();
      gate.resolve(delivery);
    };
    const host = new class extends OfflineHost {
      nativeSessions() { return [{ id, engine: 'claude', nativeChat: true, cwd: place, createdAt: 1 }]; }
      has(key) { return key === id; }
      async view() {
        if (first && cut === 'reading draft') { crash('reading draft'); await resume.promise; }
        return '';
      }
      unview() {}
      confirmsInputWrites() { return true; }
      async inputStatus(_id, number) {
        if (received.has(number)) await received.get(number);
        return { written: received.has(number) };
      }
      async writeInput(_id, data, number) {
        assert.match(data, /Restore work once/);
        if (!received.has(number)) {
          const job = Promise.resolve().then(async () => {
            if (first && cut === 'before terminal write') { crash('before terminal write'); await resume.promise; }
            writes++;
            if (first && cut === 'after terminal write') { crash('after terminal write'); await resume.promise; }
          });
          received.set(number, job);
        }
        await received.get(number);
      }
      async write() { assert.fail('a numbered send used the old terminal writer'); }
    }();
    const boot = () => {
      const sessions = new Sessions(new Runtime(), { nativeDiscovery: false, nativeHost: host, terminals: new OfflineHost(),
        procHost: new OfflineHost(), events: new EventLog(join(place, 'events')) });
      sessions.machineInputDelivery = { enabled: true };
      const inbox = new NumberedInputDelivery(sessions, { dir: join(place, 'sends') });
      sessions.on('input-delivery', ({ delivery }) => {
        if (delivery.accepted) crash('accepted');
        else crash(delivery.state);
      });
      return { sessions, inbox };
    };
    daemon = boot();
    t.after(async () => {
      daemon.inbox.stop();
      resume.resolve();
      await daemon.sessions.stop();
      rmSync(join(home, 'sessions.json'), { force: true });
      rmSync(place, { recursive: true, force: true });
    });
    const original = daemon.inbox.deliver(request).catch(error => error);
    if (cut === 'accepted') {
      assert.equal((await original).delivery.state, 'sent');
      daemon.inbox.terminalReceipt(id, [...received.keys()][0]);
    }
    const interrupted = await gate.promise;
    assert.equal(interrupted.accepted, cut === 'accepted');
    if (['reading draft', 'before terminal write', 'after terminal write'].includes(cut)) {
      assert.equal(interrupted.state, 'claimed', 'Helm reported a write before its terminal host confirmed it');
    }
    await daemon.sessions.stop();
    daemon = boot();
    await daemon.sessions.resume();
    daemon.inbox.resume();
    resume.resolve();
    await original;
    const outcome = await daemon.inbox.deliver(request);
    assert.equal(writes, 1);
    assert.equal(outcome.delivery.state, cut === 'accepted' ? 'done' : 'sent');
    assert.equal(outcome.delivery.accepted, cut === 'accepted');
    daemon.inbox.terminalReceipt(id, [...received.keys()][0]);
    assert.equal(daemon.inbox.status(messageId).delivery.accepted, true);
  });
}
