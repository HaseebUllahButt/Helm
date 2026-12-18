import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { webcrypto } from 'node:crypto';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { Script } from 'node:vm';
import { buildClient } from './delivery-off-ui.mjs';
import { loadCli } from './delivery-off-cli.mjs';
import { pictureData } from './delivery-baseline.mjs';

export const profiles = { codex: 'codex', claude: 'claude', pi: 'pi', acp: 'opencode' };
const ids = { codex: '1'.repeat(12), claude: '2'.repeat(12), pi: '3'.repeat(12), acp: '4'.repeat(12) };
const number = step => (step + 1).toString(16).padStart(32, '0');
const devices = ['app', 'phone'];

export async function loadScenario(repo, { main }) {
  const from = file => import(pathToFileURL(join(repo, file)).href);
  const connect = file => from(`packages/connect/src/${file}.js`);
  const [{ Daemon }, { Sessions }, { Driver }, { EventLog }, { AgentMessages },
    { NativeMessageDelivery, SessionSubagents }, { InputDelivery }, { reliableInput }, clientCode,
    { MachineInputDelivery }] = await Promise.all([
    connect('agent'), connect('sessions'), connect('drivers/index'), connect('events'), connect('agent-messages'),
    connect('session-subagents'), connect('input-delivery'), from('packages/protocol/reliable-input.js'), buildClient(repo),
    main ? {} : connect('machine-input-delivery'),
  ]);
  const runCli = await loadCli(repo, reliableInput);
  const browserCode = new Script(clientCode);
  return async (steps, root, clock) => {
    const work = join(root, 'work');
    mkdirSync(work, { recursive: true });
    const events = new EventLog(join(root, 'events'));
    const agents = new Map();
    const writes = [];
    const expected = [];
    let nextWrite = 0;
    const newAgent = (opts, id) => {
      if (!agents.has(id)) agents.set(id, { turn: 0, active: null });
      return new FakeAgent(opts, id, agents.get(id));
    };
    let sessions, receiver, relay, native;
    let online = true, settingReadable = true, helperOnline = true;
    let dropRequest = false, dropReply = false;
    let draft, queued, refusal, overlap;
    const errors = [], cli = [], settingReads = [];
    const turn = new Map();

    class FakeAgent extends Driver {
      constructor(opts, id, saved) {
        super(opts);
        this.chat = id;
        this.saved = saved;
        this.engineSessionId ||= 'history-' + id;
      }
      get recordsInputAtWrite() { return true; }
      async start() {
        if (!existsSync(this.cwd)) throw new Error(`The folder ${this.cwd} does not exist.`);
        this.saved.driver = this;
      }
      async kill() { this.saved.active = null; }
      async suspend() { this.saved.driver = null; }
      async send(text, opts = {}) {
        return this.sendWithAttachments(text, [], opts);
      }
      async sendWithAttachments(text, attachments, opts = {}) {
        const error = refusal;
        refusal = undefined;
        if (error) {
          if (error !== 'Wait for the current reply.') writes.push([this.chat, text]);
          throw Object.assign(new Error(error), { deliveryNotSent: true });
        }
        await overlap?.release;
        opts.beforeWrite?.();
        writes.push([this.chat, text, ...(attachments.length ? [attachments] : [])]);
        const turnId = `agent-${++this.saved.turn}`;
        this.saved.active = turnId;
        this.push('turn.start', { turnId, text, inputId: opts.inputId });
        this.push('status', { status: 'working' });
      }
      async prepareRewind() { return { engineSessionId: `${this.engineSessionId}-rewound`, unsent: true }; }
      async validateRewind() { await this.start(); }
      async messageSubagent(_helper, text, _number, beforeWrite) {
        if (!helperOnline) throw Object.assign(new Error('The helper link is down.'), { deliveryNotSent: true });
        beforeWrite?.();
        writes.push(['codex-helper', text]);
        return { accepted: true };
      }
      async interrupt() { this.finish('interrupted'); }
      finish(status = 'ok') {
        if (!this.saved.active) return;
        const turnId = this.saved.active;
        this.saved.active = null;
        this.push('turn.done', { turnId, status, ...(status === 'error' ? { error: 'The agent could not finish.' } : {}) });
        this.push('status', { status: 'idle' });
      }
    }

    class Host extends EventEmitter {
      hasProc(id) { return !!agents.get(id)?.active; }
      has() { return false; }
      detach() {}
      nativeSessions() { return []; }
    }
    const clear = () => rmSync(join(root, 'sessions.json'), { force: true });
    const boot = () => {
      const host = new Host();
      const options = { events, terminals: host, procHost: host, nativeHost: host, nativeDiscovery: false,
        turnSettleMs: 1, makeDriver: (_engine, opts) => newAgent(opts, opts.env.HELM_SESSION_ID) };
      // The fixed comparison revision takes a separate event source.
      sessions = main
        ? new Sessions(Object.assign(new EventEmitter(), { watch() {}, listLive: async () => new Map() }), options)
        : new Sessions(options);
      sessions.folderCandidates = async () => [];
      const captureCheckpoint = sessions.checkpoints.capture.bind(sessions.checkpoints);
      sessions.checkpoints.capture = async (chat, item, ...args) => item.images.length
        ? captureCheckpoint(chat, item, ...args) : { id: item.turnId };
      const inbox = { dir: join(root, 'sends') };
      receiver = MachineInputDelivery ? new MachineInputDelivery(sessions, inbox) : new InputDelivery(sessions, inbox);
      if (MachineInputDelivery) assert.equal(receiver.enabled, false);
      relay = new AgentMessages({ sessions, self: 'machine', dir: join(root, 'messages'),
        delivery: receiver.numbered ?? receiver, ...(MachineInputDelivery ? { machineDelivery: receiver } : {}) });
      native = new NativeMessageDelivery(sessions, { dir: join(root, 'native') });
      const helpers = new SessionSubagents(sessions, {
        save: () => sessions.flush(),
        drivers: { get: id => agents.get(id)?.driver },
      });
      helpers.refreshNative = async chat => {
        chat.nativeCards = [{ id: 'assistant', target: 'assistant', title: 'Assistant', canMessage: true }];
      };
      sessions.messageNative = helpers.messageNative.bind(helpers);
      sessions.checkNativeDelivery = helpers.checkNativeDelivery?.bind(helpers);
    };

    const rpc = caller => async (method, params = {}) => {
      if (method === 'session.delivery-setting') {
        if (caller === 'cli') settingReads.push(method);
        if (main || !settingReadable) throw Object.assign(new Error('Unknown method: session.delivery-setting'), { code: 'unknown_method' });
        return { on: receiver.enabled };
      }
      if (method === 'session.list') {
        const sessionsFound = Object.values(ids).filter(id => id.startsWith(params.find ?? '')).map(id => sessions.get(id));
        return { sessions: sessionsFound, ...(settingReadable && !main ? { numberedDelivery: receiver.enabled } : {}) };
      }
      const send = ['session.deliver', 'session.input', 'session.native-message', 'session.native-message-deliver'].includes(method);
      if (send && dropRequest) {
        dropRequest = false;
        throw Object.assign(new Error('Link closed'), { code: 'disconnected' });
      }
      if (overlap && method === 'session.deliver' && ++overlap.requests === 2) overlap.unblock();
      const result = await Daemon.prototype.dispatch.call({
        sessions, inputDelivery: receiver, agentMessages: relay, nativeMessageDelivery: native,
      }, method, params, caller);
      if (send && dropReply) {
        dropReply = false;
        throw Object.assign(new Error('Reply was lost'), { code: 'disconnected' });
      }
      return result;
    };
    const clients = devices.map(device => {
      const module = { exports: {} };
      const storage = new Map();
      let next = 1;
      browserCode.runInNewContext({ module, Date, AbortController, TextEncoder, crypto: {
        subtle: webcrypto.subtle,
        getRandomValues(bytes) { bytes.fill(next++); return bytes; },
      }, setTimeout, clearTimeout, setInterval, clearInterval, localStorage: {
        get length() { return storage.size; },
        key: i => [...storage.keys()][i], getItem: key => storage.get(key) ?? null,
        setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key),
      } });
      const client = new module.exports.Client([], 'test', undefined, {});
      client.call = (_env, method, params) => rpc(device)(method, params);
      client.readHttp = client.call;
      return client;
    });
    const send = (client, params, messageId) => client.input('machine', params, 10_000, messageId);
    const settle = async () => {
      await yieldTurn();
      clock.tick(2);
      await yieldTurn();
    };
    // Advance the same clock while each real RPC retries. A hung operation
    // fails the seed rather than waiting for a real message lease or timeout.
    async function drive(operation, action) {
      let done = false, result, error;
      Promise.resolve().then(operation).then(value => { result = value; }, failure => { error = failure; })
        .finally(() => { done = true; });
      // Some steps also wait for real file or process work. A fixed count of
      // turns through the event loop can expire before that work runs.
      const deadline = performance.now() + 10_000;
      while (!done && performance.now() < deadline) {
        await yieldTurn();
        if (!done) clock.tick(250);
      }
      assert.ok(done, `${main ? 'Main' : 'Branch'} did not settle after ${action}.`);
      if (error) throw error;
      return result;
    }
    const shutdown = async () => {
      native.stop?.();
      receiver.stop();
      await sessions.stop();
      sessions.flush = () => true;
    };
    async function drain() {
      for (let remaining = 20; remaining > 0; remaining--) {
        const active = [...agents.values()].filter(agent => agent.active && agent.driver);
        if (!active.length) break;
        for (const agent of active) agent.driver.finish();
        await settle();
      }
    }
    const snapshots = [];
    const capture = (final = false) => {
      const session = sessions.get(ids.codex);
      snapshots.push({
        errors: errors.splice(0), cli: cli.splice(0), settingReads: settingReads.splice(0),
        writes: writes.slice(nextWrite),
        lost: final ? expected.filter(item => !writes.some(([, text]) =>
          text === item || text.split('\n').includes(item))) : [],
        screen: {
          session: { ...session, ...(online ? {} : { offline: true }),
            ...(helperOnline ? {} : { team: { working: 1 }, remoteHelpers: [
              { id: 'remote-helper', machine: 'remote', status: 'working' },
            ] }) },
          events: events.tail(session.id, 0), helperOnline, settingReadable,
          pending: clients[0].pendingActions(), failed: clients[0].failedActions(),
        },
      });
      nextWrite = writes.length;
    };
    try {
      clear();
      boot();
      for (const [name, profileId] of Object.entries(profiles)) {
        // The fake ACP agent accepts any model. Give it one so launch does not
        // ask the owner's OpenCode binary for a default model.
        await sessions.start({ cwd: work, profileId, title: name, reservedSessionId: ids[name],
          ...(name === 'acp' ? { model: 'fake/default' } : {}) });
      }
      for (const [index, step] of steps.entries()) {
        const { action, engine = 'codex', text = `Message ${index + 1}` } = step;
        const id = ids[engine], messageId = number(index);
        const client = clients[step.phone ? 1 : 0];
        const params = { id, data: text, ...(step.queue ? { delivery: 'queue' } : {}) };
        if (['app send', 'phone send', 'CLI say', 'CLI dictate', 'CLI reply', 'helper say',
          'disconnect', 'lose reply', 'overlap'].includes(action)) expected.push(text);
        if (action === 'overlap') expected.push(text + ' (phone)');
        const command = (verb, extra = {}) => runCli(verb, {
          rpc: rpc('cli'), id, text, messageId, ...extra,
        }).then(result => cli.push(result));
        try {
          await drive(async () => {
            switch (action) {
              case 'app send':
              case 'phone send':
              case 'queue': {
                if (action !== 'queue') await drain();
                const record = { params, id: messageId, client };
                await send(client, params, messageId);
                turn.set(engine, record);
                if (action === 'queue') queued = record;
                break;
              }
              case 'CLI say':
              case 'CLI dictate':
                await drain();
                await command(action === 'CLI say' ? 'say' : 'dictate');
                break;
              case 'helper say':
                await drain();
                await command('say', { senderId: ids.claude });
                turn.set('relay', messageId);
                break;
              case 'CLI reply':
                await command('reply', { id: turn.get('relay'), senderId: ids.codex });
                break;
              case 'helper message': {
                await drain();
                const result = await client.rpc('machine', 'session.native-message', { id, agentId: 'assistant', data: text, actionId: messageId });
                client.ackNativeMessage?.(result.actionId);
                break;
              }
              case 'overlap': {
                await drain();
                const { promise, resolve } = Promise.withResolvers();
                overlap = { release: promise, unblock: resolve, requests: 0 };
                try {
                  await Promise.all([send(clients[0], params, messageId),
                    send(clients[1], { ...params, data: text + ' (phone)', delivery: 'queue' }, number(index + steps.length))]);
                } finally {
                  resolve();
                  overlap = undefined;
                }
                break;
              }
              case 'busy refusal':
              case 'model refusal':
              case '/review refusal':
              case 'rewind refusal': {
                await drain();
                const row = sessions.get(id);
                const data = action === '/review refusal' ? '/review' : text;
                draft = { params: { ...params, data }, id: messageId, client };
                if (action === 'busy refusal') refusal = 'Wait for the current reply.';
                if (action === 'model refusal') refusal = 'This model is unavailable.';
                if (action === '/review refusal') refusal = 'The review was refused.';
                if (action === 'rewind refusal') row.rewindFailure = 'pending';
                try { await send(client, draft.params, messageId); }
                catch (error) { draft.refused = true; throw error; }
                finally {
                  delete row.rewindFailure;
                  refusal = undefined;
                }
                break;
              }
              case 'missing folder': {
                const absent = join(root, 'missing');
                await sessions.start({ cwd: absent, profileId: profiles.codex, title: 'Missing folder' });
                break;
              }
              case 'lost folder':
                await drain();
                rmSync(work, { recursive: true, force: true });
                try { await command('say'); }
                finally { mkdirSync(work, { recursive: true }); }
                break;
              case 'edit draft':
                draft.params = { ...draft.params, data: text };
                break;
              case 'edit queue': {
                const ticket = events.tail(id, 0).find(e => e.type === 'turn.start' && e.messageId === queued?.id && e.queued);
                if (ticket) await rpc('app')('session.queue-edit', { id, turnId: ticket.turnId, text });
                break;
              }
              case 'Retry': {
                const failed = draft.client.failedActions().find(item => item.actionId === draft.id);
                if (failed && failed.failure.safeToRetry !== false && failed.failure.code !== 'delivery_not_found') {
                  await draft.client.retryFailedAction(draft.id);
                }
                break;
              }
              case 'send edited draft':
                // Editing changes the draft revision; Send uses a new number.
                expected.push(draft.params.data);
                await send(draft.client, draft.params, messageId);
                break;
              case 'rewind picture': {
                await drain();
                const attachments = [{ filename: 'photo.png', mime: 'image/png', data: pictureData }];
                const start = writes.length;
                await send(client, { ...params, attachments }, messageId);
                await drain();
                const turn = events.tail(id, 0).findLast(entry => entry.type === 'turn.start'
                  && !entry.turnId.startsWith('local-') && entry.text === text);
                const { draft: restored } = await rpc('app')('session.rewind', { id, turnId: turn?.turnId });
                assert.deepEqual(restored.attachments, attachments);
                await send(client, { id, data: restored.text, attachments: restored.attachments }, number(index + 2 * steps.length));
                assert.deepEqual(writes.slice(start), [[id, text, attachments], [id, text, attachments]]);
                break;
              }
              case 'send restored draft':
                // The app restores the draft only when the send fails.
                if (!draft.refused) break;
                // Reloading without an edit keeps the saved draft number in OFF.
                if (draft.client.retryDraftInput) await draft.client.retryDraftInput('machine', draft.params, draft.id);
                else await send(draft.client, draft.params, messageId);
                break;
              case 'fail reply': agents.get(id)?.driver?.finish('error'); break;
              case 'Send again': {
                const saved = turn.get(engine);
                if (saved?.params) {
                  if (client.retryHistoryInput) await client.retryHistoryInput('machine', saved.params, saved.id);
                  else await send(client, saved.params, messageId);
                }
                break;
              }
              case 'disconnect':
                online = false;
                dropRequest = true;
                await send(client, params, messageId);
                online = true;
                break;
              case 'lose reply':
                dropReply = true;
                if (step.helper) {
                  await drain();
                  const result = await client.rpc('machine', 'session.native-message', { id, agentId: 'assistant', data: text, actionId: messageId });
                  client.ackNativeMessage?.(result.actionId);
                } else await send(client, params, messageId);
                break;
              case 'restart':
                await shutdown();
                boot();
                await sessions.resume();
                receiver.resume();
                native.resume?.();
                break;
              case 'helper disconnect':
                await drain();
                helperOnline = false;
                break;
              case 'unreadable setting': settingReadable = false; break;
              case 'app send without setting': {
                await drain();
                const { id } = await sessions.start({ cwd: work, profileId: profiles.codex,
                  title: 'Unreadable delivery setting', reservedSessionId: '5'.repeat(12) });
                receiver.setEnabled?.(true);
                try {
                  await assert.rejects(client.rpc('machine', 'session.delivery-setting'), { code: 'unknown_method' });
                  const start = writes.length;
                  dropReply = true;
                  await send(client, { ...params, id }, messageId);
                  await drain();
                  assert.deepEqual(writes.slice(start), [[id, text]]);
                  if (!main) {
                    const { delivery } = receiver.status(messageId, step.phone ? 'phone' : 'app', id);
                    assert.equal(delivery?.state, 'done');
                    assert.equal(delivery.messageId, messageId);
                    assert.equal(delivery.accepted, true);
                  }
                  assert.ok(!client.pendingActions().some(action => action.actionId === messageId));
                } finally { receiver.setEnabled?.(false); }
                break;
              }
              case 'finish': await drain(); break;
              default: assert.fail(`Unknown action: ${action}`);
            }
          }, `step ${index + 1} (${action})`);
        } catch (error) {
          if (['TypeError', 'ReferenceError', 'SyntaxError', 'AssertionError'].includes(error.name)) throw error;
          errors.push(error.message);
        }
        await settle();
        capture();
      }
      await drive(drain, 'the final drain');
      assert.ok(writes.length, 'The fake agents did not receive any writes.');
      capture(true);
      return snapshots;
    } finally {
      clients.forEach(client => client.close());
      await shutdown();
      clear();
    }
  };
}
