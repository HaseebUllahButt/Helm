import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { NativeMessageDelivery } from '../packages/connect/src/session-subagents.js';

const request={actionId:'a'.repeat(32),id:'parent',agentId:'helper',data:'look again'};
function fixture(t) {
  const dir=mkdtempSync(join(tmpdir(),'helm-native-message-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let calls=0, release, entered; const started=new Promise(resolve=>{entered=resolve;});
  const pending=new Promise(resolve=>{release=resolve;});
  const sessions={machineInputDelivery:{enabled:true},messageNative:async(_id,_agent,_text,_number,beforeWrite)=>{beforeWrite(); calls++; entered(); await pending; return {ok:true};}};
  return {dir,sessions,started,release,calls:()=>calls,make:()=>new NativeMessageDelivery(sessions,{dir})};
}

test('lost replies and concurrent retries send one native helper message',async t=>{
  const f=fixture(t), d=f.make();
  const first=d.deliver(request,'phone'), second=d.deliver(request,'phone');
  await f.started; assert.equal(f.calls(),1); f.release();
  assert.equal((await first).state,'done'); assert.equal((await second).state,'done');
  const restarted=f.make();
  assert.equal((await restarted.deliver(request,'phone')).state,'done');
  assert.equal(f.calls(),1);
  await assert.rejects(restarted.deliver({...request,data:'other'},'phone'),{code:'delivery_conflict'});
  assert.equal((await restarted.status(request.actionId,'other')).state,'missing');
});

test('a queued relay needs a receipt for its own message number', async t => {
  const f = fixture(t);
  let receipt;
  f.sessions.messageNative = async (_id, _agent, _data, messageId) => {
    assert.equal(messageId, request.actionId);
    return { ok: true, queued: true };
  };
  f.sessions.checkNativeDelivery = async (_target, messageId) => receipt === messageId ? { result: { ok: true, accepted: true } } : undefined;
  const d = f.make();
  assert.equal((await d.deliver(request, 'phone')).state, 'checking');
  receipt = 'b'.repeat(32);
  assert.equal((await d.status(request.actionId, 'phone')).state, 'checking');
  receipt = request.actionId;
  assert.equal((await f.make().status(request.actionId, 'phone')).result.accepted, true);
});

test('a crash during native delivery stays uncertain and does not resend',async t=>{
  const f=fixture(t), d=f.make(); const running=d.deliver(request,'phone');
  await f.started;
  assert.equal((await f.make().deliver(request,'phone')).state,'checking');
  assert.equal(f.calls(),1); f.release(); await running;
});

test('restart before a helper write keeps the same number and sends once', async t => {
  const f = fixture(t);
  const first = f.make();
  let entered, release, restored, attempts = 0, writes = 0;
  const preparing = new Promise(resolve => { entered = resolve; });
  const written = new Promise(resolve => { restored = resolve; });
  f.sessions.messageNative = async (_id, _agent, _data, number, beforeWrite) => {
    assert.equal(number, request.actionId);
    if (++attempts === 1) { entered(); await new Promise(resolve => { release = resolve; }); }
    beforeWrite();
    writes++;
    restored();
    return { ok: true, accepted: true };
  };
  const interrupted = first.deliver(request, 'phone');
  await preparing;
  first.stop();
  const restarted = f.make();
  restarted.resume();
  await written;
  release();
  await interrupted;
  assert.equal((await restarted.deliver(request, 'phone')).state, 'done');
  assert.equal(writes, 1);
});

test('a restored relay expires and a check reports that the parent did not pass it on', async t => {
  const { SessionSubagents } = await import('../packages/connect/src/session-subagents.js');
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const parent = { id: request.id, engine: 'claude', status: 'idle' };
  f.sessions.get = () => parent;
  f.sessions.events = { activeTurn: () => null };
  f.sessions.inputDelivery = { status: () => ({ delivery: { state: 'done', accepted: true } }) };
  const helpers = new SessionSubagents(f.sessions, {});
  helpers.nativeAgent = async () => ({ events: [{ messageId: 'b'.repeat(32) }] });
  f.sessions.checkNativeDelivery = (...args) => helpers.checkNativeDelivery(...args);
  let writes = 0;
  f.sessions.messageNative = async (_id, _agent, _text, _number, beforeWrite) => {
    beforeWrite();
    writes++;
    return { queued: true };
  };
  const first = new NativeMessageDelivery(f.sessions, { dir: f.dir, receiptMs: 60_000 });
  assert.equal((await first.deliver(request, 'phone')).state, 'checking');
  first.stop();
  t.mock.timers.setTime(61_000);
  const restored = new NativeMessageDelivery(f.sessions, { dir: f.dir, receiptMs: 60_000 });
  restored.resume();
  assert.equal((await restored.status(request.actionId, 'phone')).state, 'uncertain');
  const checked = await restored.status(request.actionId, 'phone', { check: true });
  assert.equal(checked.state, 'done');
  assert.match(checked.error.message, /did not pass this message to the helper/);
  assert.equal(writes, 1);
});

test('a terminal Claude relay ends with an unconfirmed reason even without a parent receipt', async t => {
  const { SessionSubagents } = await import('../packages/connect/src/session-subagents.js');
  const f = fixture(t);
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  f.sessions.get = () => ({ id: request.id, engine: 'claude', nativeCli: true });
  f.sessions.inputDelivery = { status: () => ({ state: 'checking', delivery: { state: 'sent', accepted: false } }) };
  const helpers = new SessionSubagents(f.sessions, {});
  helpers.nativeAgent = async () => ({ events: [] });
  f.sessions.checkNativeDelivery = (...args) => helpers.checkNativeDelivery(...args);
  f.sessions.messageNative = async () => ({ queued: true });
  const delivery = new NativeMessageDelivery(f.sessions, { dir: f.dir, receiptMs: 100 });
  assert.equal((await delivery.deliver(request, 'phone')).state, 'checking');
  t.mock.timers.setTime(1100);
  assert.equal((await delivery.status(request.actionId, 'phone')).state, 'uncertain');
  t.mock.timers.setTime(1200);
  const ended = await delivery.status(request.actionId, 'phone');
  assert.equal(ended.state, 'done');
  assert.equal(ended.error.code, 'helper_delivery_unconfirmed');
  assert.match(ended.error.message, /terminal passed this message/);
});

test('an invalid native message is refused before delivery',async t=>{
  const f=fixture(t), d=f.make();
  await assert.rejects(d.deliver({...request,actionId:'bad'},'phone'),{code:'invalid_argument'});
  await assert.rejects(d.deliver({...request,data:''},'phone'),{code:'invalid_argument'});
  assert.equal(f.calls(),0);
});

for (const scenario of ['missing chat','missing helper','messaging unavailable']) test(`${scenario} is a final failure before any helper send`, async t=>{
  const { SessionSubagents } = await import('../packages/connect/src/session-subagents.js');
  const dir=mkdtempSync(join(tmpdir(),'helm-native-preflight-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let sent=0;
  const session={id:'parent',engine:'codex',driver:'codex',nativeCards:scenario==='missing helper'?[]:[{id:'helper',canMessage:scenario!=='messaging unavailable'}]};
  const sessions={get:()=>{if(scenario==='missing chat')throw Error('No such chat.'); return session;}};
  const core={drivers:new Map([['parent',{messageSubagent:async()=>{sent++;}}]]),save(){}};
  const helpers=new SessionSubagents(sessions,core); helpers.refreshNative=async()=>{};
  sessions.messageNative=(...args)=>helpers.messageNative(...args);
  const delivery=new NativeMessageDelivery(sessions,{dir});
  const result=await delivery.deliver(request,'phone');
  assert.equal(result.state,'done');
  assert.ok(result.error?.message);
  assert.equal(sent,0);
  assert.equal((await delivery.deliver(request,'phone')).state,'done');
});

test('a provider error after sending starts remains uncertain',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'helm-native-uncertain-')); t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let calls=0;
  const d=new NativeMessageDelivery({messageNative:async()=>{calls++;throw Error('reply lost');}},{dir});
  assert.equal((await d.deliver(request,'phone')).state,'checking');
  assert.equal((await d.deliver(request,'phone')).state,'checking');
  assert.equal(calls,1);
});
