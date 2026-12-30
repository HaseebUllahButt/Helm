import test from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import vm from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({ entryPoints: ['apps/web/src/session/NativeAgentView.tsx'], bundle: true, write: false, format: 'cjs', external: ['react', 'react/jsx-runtime', './Composer', './Transcript', '../EngineMark', '../Icon', '../Modal', '../ErrorBar', './ErrorBar'] });
function fixture(saved = new Map(), agentId = 'helper', parentId = 'parent', envId = 'pc', actions = [], denyClear = false, controls = {}) {
  const hooks = [], effects = [], cleanups = [];
  let cursor = 0, first = true, resolveSend;
  const sent = [];
  const acknowledged = [];
  const abandoned = [];
  const react = {
    useState(value) { const i = cursor++; if (!(i in hooks)) hooks[i] = typeof value === 'function' ? value() : value; return [hooks[i], next => { hooks[i] = typeof next === 'function' ? next(hooks[i]) : next; }]; },
    useRef(value) { const i = cursor++; return hooks[i] ??= { current: value }; },
    useCallback(fn) { cursor++; return fn; },
    useEffect(fn) { cursor++; if (first) effects.push(fn); },
  };
  const jsx = { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }), Fragment: 'fragment' };
  const Composer = function Composer() {};
  const Confirm = function Confirm() {};
  const modules = { react, 'react/jsx-runtime': jsx, './Composer': { Composer }, './Transcript': { Transcript() {} }, '../EngineMark': { EngineMark() {} }, '../Icon': { BackIcon() {} }, '../Modal': { Confirm }, '../ErrorBar': { ErrorBar() {} } };
  const storage = { getItem: key => saved.get(key) ?? null, setItem: (key, value) => { if (controls.denyWrite) throw Error('denied'); saved.set(key, value); },
    removeItem: key => { if (denyClear && key.startsWith('helm-draft:')) throw Error('denied'); return saved.delete(key); } };
  const module = { exports: {} };
  const handlers = new Map();
  vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require: name => modules[name] ?? {}, localStorage: storage, crypto: webcrypto,
    window: { addEventListener: (name, fn) => handlers.set(name, fn), removeEventListener: name => handlers.delete(name), dispatchEvent: event => handlers.get(event.type)?.(event) },
    CustomEvent: class { constructor(type, opts) { this.type=type; this.detail=opts.detail; } }, setTimeout: (run, ms) => setTimeout(run, ms).unref(), clearTimeout });
  const client = { nativeMessageActions: () => actions, ackNativeMessage: id => { if (actions.some(action => action.actionId===id)) { acknowledged.push(id); actions.splice(0,actions.length); } },
    abandonNativeMessage: (...args) => { abandoned.push(args); actions.splice(0,actions.length); },
    resumeNativeMessage: action => action.fail ? Promise.reject(Object.assign(Error('Checking delivery.'), {code:'delivery_pending'})) : Promise.resolve({ actionId: action.actionId }),
    rpc: async (_env, method, params, _timeout, prepare) => {
      if (method !== 'session.native-message') return new Promise(() => {});
      if (!controls.legacy) {
        params = { ...params, actionId: params.actionId ?? controls.newId ?? '1'.repeat(32) };
        prepare(params.actionId);
      }
      sent.push(params); return new Promise(resolve => { resolveSend = resolve; });
    } };
  const props = { client, env: { id: envId }, parent: { id: parentId, engine: 'codex' }, agent: { id: agentId, status: 'done', canMessage: true }, onBack() {} };
  function find(node) {
    if (!node || typeof node !== 'object') return;
    if (node.type === Composer) return node.props;
    const children = node.props?.children;
    for (const child of Array.isArray(children) ? children : [children]) { const found = find(child); if (found) return found; }
  }
  let tree;
  function render() { cursor = 0; tree = module.exports.NativeAgentView(props); if (first) { first = false; cleanups.push(...effects.map(fn => fn())); } return find(tree); }
  function element(type, label, node) {
    if (Array.isArray(node)) { for (const child of node) { const found=element(type,label,child); if(found) return found; } return; }
    if (!node || typeof node !== 'object') return;
    if (node.type===type && (label===undefined || node.props?.children===label)) return node;
    return element(type,label,node.props?.children);
  }
  return { render, sent, acknowledged, abandoned, Confirm, element: (type, label) => element(type, label, tree),
    resolveSend: () => resolveSend({ ok: true, actionId: sent.at(-1).actionId }), unmount: () => cleanups.forEach(fn => fn?.()) };
}

test('a late helper send reply keeps newer typed words', async () => {
  const view = fixture();
  view.render().setDraft('first');
  view.render().onSend();
  assert.equal(view.sent[0].data, 'first');
  view.render().setDraft('new words');
  view.resolveSend();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.render().draft, 'new words');
  view.unmount();
});

test('an OFF helper send works when there is no space for a message number', async () => {
  const controls = { legacy: true };
  const view = fixture(new Map(), 'helper', 'parent', 'pc', [], false, controls);
  view.render().setDraft('owner message');
  controls.denyWrite = true;
  view.render().onSend();
  assert.equal(view.sent[0].data, 'owner message');
  assert.equal(view.sent[0].actionId, undefined);
  view.resolveSend();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(view.render().draft, '');
  view.unmount();
});

test('helper drafts survive leaving', () => {
  const saved = new Map();
  const view = fixture(saved);
  view.render().setDraft('keep these words');
  view.unmount();
  assert.equal(fixture(saved).render().draft, 'keep these words');
});

test('a send that finishes after leaving keeps its receipt and draft', async () => {
  const saved=new Map(), view=fixture(saved);
  view.render().setDraft('first'); view.render().onSend(); view.unmount(); view.resolveSend();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.acknowledged,[]);
  assert.equal(fixture(saved).render().draft,'first');
});

test('returning to a confirmed send clears only its unchanged draft', async () => {
  const saved=new Map(), original=fixture(saved);
  original.render().setDraft('first'); original.render().onSend(); original.unmount();
  const action={actionId:original.sent[0].actionId,numbered:true,confirmed:true,params:{data:'first'}};
  const returned=fixture(saved,'helper','parent','pc',[action]); returned.render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(returned.render().draft,'');
  assert.deepEqual(returned.acknowledged,[action.actionId]);
  returned.unmount();
});

test('a receipt leaves a fresh draft with the same words', async () => {
  const saved = new Map(), original = fixture(saved);
  original.render().setDraft('first'); original.render().onSend(); original.unmount();
  const action = { actionId: original.sent[0].actionId, numbered: true, confirmed: true, params: { data: 'first' } };
  const next = fixture(saved);
  next.render().setDraft('first'); next.unmount();
  const returned = fixture(saved, 'helper', 'parent', 'pc', [action]);
  returned.render();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(returned.render().draft, 'first');
  assert.deepEqual(returned.acknowledged, [action.actionId]);
  returned.unmount();
});

test('a failed draft clear keeps the confirmed receipt for the next visit', async () => {
  const saved=new Map(), actions=[], view=fixture(saved,'helper','parent','pc',actions,true);
  view.render().setDraft('first'); view.render().onSend();
  const action={actionId:view.sent[0].actionId,confirmed:true,params:{data:'first'}};
  actions.push(action);
  view.resolveSend();
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.acknowledged,[]);
  assert.equal(fixture(saved).render().draft,'first');
  view.unmount();
  const returned=fixture(saved,'helper','parent','pc',actions);
  returned.render();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(returned.render().draft,'');
  assert.deepEqual(returned.acknowledged,[action.actionId]);
  returned.unmount();
});

test('an unsaved newer draft keeps its receipt until the words can be saved', async () => {
  const saved=new Map(), actions=[], controls={};
  const view=fixture(saved,'helper','parent','pc',actions,false,controls);
  view.render().setDraft('first'); view.render().onSend();
  controls.denyWrite=true; view.render().setDraft('new words');
  const actionId=view.sent[0].actionId;
  actions.push({actionId,confirmed:true,params:{data:'first'}});
  view.resolveSend(); await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(view.acknowledged,[]);
  assert.equal(view.render().draft,'new words');
  controls.denyWrite=false; view.render().setDraft('new words saved');
  assert.deepEqual(view.acknowledged,[actionId]);
  view.unmount();
});

test('an uncertain send requires a warning and explicit confirmation to clear', async () => {
  const actions=[{actionId:'message',params:{data:'first'},fail:true}];
  const view=fixture(new Map(),'helper','parent','pc',actions);
  view.render(); await new Promise(resolve=>setImmediate(resolve)); view.render();
  view.element('button','Check the previous message').props.onClick(); view.render();
  const confirmation=view.element(view.Confirm);
  assert.deepEqual(view.abandoned,[]);
  confirmation.props.onConfirm();
  assert.deepEqual(view.abandoned,[['pc','parent','helper','message']]);
  view.unmount();
});

test('sending the same draft after clearing a helper check uses a fresh number', async () => {
  const saved = new Map();
  const first = fixture(saved);
  first.render().setDraft('Send these words');
  first.render().onSend();
  const blocked = first.sent[0].actionId;
  first.unmount();
  const view = fixture(saved, 'helper', 'parent', 'pc', [{ actionId: blocked, fail: true }], false, { newId: '2'.repeat(32) });
  view.render();
  await new Promise(resolve => setImmediate(resolve));
  view.render();
  view.element('button', 'Check the previous message').props.onClick();
  view.render();
  view.element(view.Confirm).props.onConfirm();
  view.render().onSend();
  assert.equal(view.sent[0].data, 'Send these words');
  assert.notEqual(view.sent[0].actionId, blocked);
  view.unmount();
});
