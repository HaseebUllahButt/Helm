import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const root = mkdtempSync(join(tmpdir(), 'helm-agent-messages-'));
delete process.env.CODEX_THREAD_ID;
Object.assign(process.env, { HELM_DIR: root, HELM_DB: join(root,'db'), HELM_SSH_DIR: join(root,'ssh'),
  HELM_PROCS_SOCKET: join(root,'procs'), HELM_NATIVE_SOCKET: join(root,'native'), HELM_TERMINALS_SOCKET: join(root,'terms'), HELM_NO_SERVICE:'1' });
test.after(() => rmSync(root,{recursive:true,force:true}));
const { AgentMessages } = await import('../packages/connect/src/agent-messages.js');
const { NumberedInputDelivery } = await import('../packages/connect/src/input-delivery.js');
const { MachineInputDelivery } = await import('../packages/connect/src/machine-input-delivery.js');
const { runMessageCommand } = await import('../packages/connect/src/agent-message-cli.js');
const mid = n => n.toString(16).padStart(32,'0');
function setup(t) {
  const dir = mkdtempSync(join(root,'case-')), sent=[], updates=[], queued=new Map();
  const rows=new Map(['parent','one','two','other'].map(id=>[id,{id,title:id,driver:'claude',engine:'claude',model:'opus',status:'idle',
    ...(id==='one'||id==='two'?{delegation:{parentId:'parent'}}:{})}]));
  const sessions={ get:id=>{if(!rows.has(id))throw Error('No such chat');return rows.get(id);},list:async()=>[...rows.values()],
    turnState: (_id, turnId) => queued.has(turnId) ? 'open' : null,
    async input(id, text, options) {
      const ticket = options.turnId;
      sent.push({ id, text, options }); queued.set(ticket, { id, text });
      if (!sessions.waiting) {
        sessions.inputDelivery.claim(id, ticket);
        sessions.inputDelivery.sent(id, ticket);
        sessions.inputDelivery.accept(id, ticket, undefined, { complete: true });
      }
      return { ok: true };
    },
    dequeue(id, turnId) {
      const found = queued.get(turnId)?.id === id && queued.delete(turnId);
      if (found) sessions.inputDelivery.accept(id, turnId, undefined, { inbox: true });
      return { ok: true, found };
    },
  };
  const delivery=new NumberedInputDelivery(sessions,{dir:join(dir,'delivery')});
  const make=()=>new AgentMessages({sessions,delivery,self:'local',dir:join(dir,'messages'),rpc:()=>assert.fail('unexpected remote'),emit:p=>updates.push(p)});
  return {service:make(),make,dir,rows,sent,updates,sessions,delivery,queued};
}

test('a remote helper refusal reaches the sender after it queued the message', async t => {
  const f = setup(t), g = setup(t);
  g.sessions.waiting = true;
  const remote = new AgentMessages({ sessions: g.sessions, delivery: g.delivery, self: 'remote', dir: join(g.dir, 'remote') });
  const local = new AgentMessages({ sessions: f.sessions, delivery: f.delivery, self: 'local', dir: join(f.dir, 'local'), rpc: async (_env, method, p) => {
    if (method === 'session.agent-address') return { address: remote.address(p.id) };
    if (method === 'session.agent-receipts') return remote.receipts(p.batch, 'local');
    return remote.receive(p.message, 'local');
  } });
  const sent = await local.send({ id: 'one', to: { env: 'remote', id: 'two' }, text: 'Check this', messageId: mid(1) });
  assert.equal(sent.message.status, 'queued');
  const ticket = g.sent[0].options.turnId;
  g.delivery.fail('two', ticket, 'The helper refused this prompt.', true);
  assert.deepEqual(remote.receipts([{ from: 'one', to: 'two', id: mid(1) }], 'stranger'), {});
  const [row] = (await local.list('one')).messages;
  assert.equal(row.status, 'failed');
  assert.equal(row.error, 'The helper refused this prompt.');
  assert.equal(g.sent.length, 1);
});

test('an ON sender sees a read receipt for its message to an OFF receiver', async t => {
  const f = setup(t), g = setup(t);
  const machineDelivery = new MachineInputDelivery(g.sessions, { dir: join(g.dir, 'off-delivery') });
  machineDelivery.enabled = false;
  t.after(() => machineDelivery.stop());
  g.sessions.waiting = true;
  const { EventLog } = await import('../packages/connect/src/events.js');
  g.sessions.events = new EventLog(join(g.dir, 'events'));
  const remote = new AgentMessages({ sessions: g.sessions, machineDelivery, delivery: machineDelivery.numbered,
    self: 'remote', dir: join(g.dir, 'remote') });
  const local = new AgentMessages({ sessions: f.sessions, delivery: f.delivery, self: 'local', dir: join(f.dir, 'local'),
    rpc: async (_env, method, p) => {
      if (method === 'session.agent-address') return { address: remote.address(p.id) };
      if (method === 'session.agent-receipts') return remote.receipts(p.batch, 'local');
      return remote.receive(p.message, 'local');
    } });

  const messageId = mid(97);
  await local.send({ id: 'one', to: { env: 'remote', id: 'two' }, text: 'Check this', messageId });
  assert.equal((await local.list('one')).messages[0].status, 'queued');
  const { turnId } = g.sent[0].options;
  g.sessions.events.append('two', { type: 'turn.start', turnId, messageId, text: g.sent[0].text });
  g.sessions.events.append('two', { type: 'turn.accept', turnId });
  const [receipt] = (await local.list('one')).messages;
  assert.deepEqual([receipt.id, receipt.status, receipt.accepted], [messageId, 'delivered', true]);
});

test('a current sender keeps the saved queue receipt from main', async t => {
  const f = setup(t);
  let sends = 0;
  const remote = { ...f.service.address('two'), env: 'remote' };
  const service = new AgentMessages({ sessions: f.sessions, delivery: f.delivery, self: 'local', dir: join(f.dir, 'mixed'),
    rpc: async (_env, method) => {
      if (method === 'session.agent-address') return { address: remote };
      assert.equal(method, 'session.agent-receive');
      sends++;
      return { ok: true };
    } });
  const request = { id: 'one', to: remote, text: 'Original', messageId: mid(98) };
  assert.equal((await service.send(request)).legacyDelivery, true);
  assert.equal((await service.send(request)).message.status, 'delivered');
  assert.equal(sends, 1);
});

test('reading an unmarked pre-upgrade helper message after switching ON consumes its old queue ticket once', async t => {
  const f = setup(t);
  const machineDelivery = new MachineInputDelivery(f.sessions, { dir: join(f.dir, 'old-queue') });
  machineDelivery.enabled = false;
  t.after(() => machineDelivery.stop());
  f.sessions.waiting = true;
  const dir = join(f.dir, 'mixed-inbox');
  const make = () => new AgentMessages({ sessions: f.sessions, delivery: machineDelivery.numbered, machineDelivery, self: 'local', dir });
  const request = { id: 'one', to: { env: 'local', id: 'two' }, text: 'Read once', messageId: mid(99) };
  const { message } = await make().send(request);
  for (const chat of ['one', 'two']) {
    const path = join(dir, chat, `${String(message.at).padStart(16, '0')}-${message.id}.json`);
    const { legacyDelivery, ...old } = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(path, JSON.stringify(old));
  }
  machineDelivery.enabled = true;
  const reader = make();
  const [read] = (await reader.list('two', { consume: true, unread: true })).messages;
  assert.equal(read.status, 'delivered');
  assert.ok(read.readAt);
  assert.equal(f.queued.size, 0);
  assert.deepEqual((await reader.list('two', { consume: true, unread: true })).messages, []);
  await reader.send(request);
  assert.equal(f.sent.length, 1);
});

test('a remote refusal pushed before its initial reply stays failed', async t => {
  const f = setup(t), g = setup(t);
  g.sessions.waiting = true;
  const remote = new AgentMessages({ sessions: g.sessions, delivery: g.delivery, self: 'remote', dir: join(g.dir, 'remote'),
    rpc: async (_env, method, params) => { assert.equal(method, 'session.agent-receipt'); local.receiveReceipt(params, 'remote'); } });
  const local = new AgentMessages({ sessions: f.sessions, delivery: f.delivery, self: 'local', dir: join(f.dir, 'local'), rpc: async (_env, method, p) => {
    if (method === 'session.agent-address') return { address: remote.address(p.id) };
    if (method === 'session.agent-receipts') throw new Error('Offline');
    const result = await remote.receive(p.message, 'local');
    g.delivery.fail('two', g.sent[0].options.turnId, 'The helper refused the message.', false);
    await remote.reportReceipt('two', g.delivery.status(mid(2), 'agent:local:one').delivery);
    return result;
  } });
  await assert.rejects(local.send({ id: 'one', to: { env: 'remote', id: 'two' }, text: 'Check this', messageId: mid(2) }), /helper refused/);
  const [saved] = (await local.list('one')).messages;
  assert.equal(saved.status, 'failed');
  assert.equal(saved.error, 'The helper refused the message.');
});
test('siblings exchange short named messages and replies; parent sees each once, unrelated chats see none',async t=>{
  const f=setup(t);
  await f.service.send({id:'one',to:{env:'local',id:'two'},text:'Does the test pass?',messageId:mid(1)});
  await f.service.send({id:'two',replyTo:mid(1),text:'Yes, 14 passed.',messageId:mid(2)});
  assert.equal(f.sent.length,2);
  assert.match(f.sent[0].text,/From claude agent one/);
  assert.match(f.sent[0].text,new RegExp(`helm reply ${mid(1)}`));
  assert.equal(f.sent[0].options.delivery,'auto');
  assert.equal(f.sent[0].options.source,'agent');
  assert.match(f.sent[1].text,/Reply to/);
  const listing=await f.service.list('parent');
  assert.equal(listing.messages.length,2);
  assert.equal(listing.messages[0].replyTo,mid(1));
  assert.equal((await f.service.list('other')).messages.length,0);
  assert.equal((await f.make().list('parent')).messages.length,2,'survives daemon restart');
  assert.ok(f.updates.every(p=>!('text' in p)),'broadcasts carry no message body');
});
test('concurrent and restarted retries deliver once and reject a changed message',async t=>{
  const f=setup(t), request={id:'one',to:{env:'local',id:'two'},text:'Please check.',messageId:mid(1)};
  await Promise.all([f.service.send(request),f.service.send(request)]);
  await f.make().send(request);
  assert.equal(f.sent.length,1);
  await assert.rejects(f.service.send({...request,text:'Changed'}),{code:'delivery_conflict'});
});

test('with the setting off main counts a repeated helper reply once, even after restart', async t => {
  const f = setup(t);
  const machineDelivery = new MachineInputDelivery(f.sessions, { dir: join(f.dir, 'off') });
  t.after(() => machineDelivery.stop());
  assert.equal(machineDelivery.enabled, false);
  const make = () => new AgentMessages({ sessions: f.sessions, delivery: machineDelivery.numbered,
    machineDelivery, self: 'local', dir: join(f.dir, 'off-messages') });
  const service = make();
  await service.send({ id: 'one', to: { env: 'local', id: 'two' }, text: 'Question', messageId: mid(10) });
  const reply = { id: 'two', replyTo: mid(10), text: 'Same answer', messageId: mid(11) };
  const [first, second] = await Promise.all([service.send(reply), service.send({ ...reply, messageId: mid(12) })]);
  const third = await make().send({ ...reply, messageId: mid(13) });
  assert.equal(first.message.status, 'delivered');
  for (const repeated of [second, third]) {
    assert.equal(repeated.message.id, first.message.id);
    assert.equal(repeated.duplicate, true);
  }
  assert.equal(f.sent.filter(item => item.text.endsWith('Same answer')).length, 1);
});
test('rejects wrong reply author, wrong native caller, terminals, stopped recipients and self-messages',async t=>{
  const f=setup(t);
  await f.service.send({id:'one',to:{env:'local',id:'two'},text:'Question',messageId:mid(1)});
  await assert.rejects(f.service.send({id:'other',replyTo:mid(1),text:'Reply',messageId:mid(2)}),/received by/);
  assert.throws(()=>f.service.address('one','wrong-native-thread'),/does not match/);
  await assert.rejects(f.service.send({id:'one',to:{env:'local',id:'one'},text:'Loop',messageId:mid(3)}),/another agent/);
  f.rows.get('two').stoppedAt=Date.now();
  await assert.rejects(f.service.send({id:'one',to:{env:'local',id:'two'},text:'Wake',messageId:mid(4)}),/not woken/);
  assert.equal(f.sent.length,1);
  f.rows.get('other').driver=null;
  assert.throws(()=>f.service.address('other'),/managed by Helm/);
});
test('owner follow-ups are attributed to the owner, and are allowed to resume their helper',async t=>{
  const f=setup(t);f.rows.get('one').stoppedAt=Date.now();
  await f.service.send({id:'parent',to:{env:'local',id:'one'},text:'Continue please',messageId:mid(1),asUser:true});
  assert.match(f.sent[0].text,/From the owner/);
  assert.equal(f.sent[0].options.source,undefined,'user is the normal reliable-input path');
  assert.doesNotMatch(f.sent[0].text,/helm reply/);
});
test('page through saved exchanges without losing earlier messages',async t=>{
  const f=setup(t);
  for(let n=1;n<=4;n++)await f.service.send({id:'one',to:{env:'local',id:'two'},text:`Question ${n}`,messageId:mid(n)});
  const a=await f.service.list('parent',{limit:2}),b=await f.service.list('parent',{before:a.next,limit:2});
  assert.equal(a.messages.length,2);assert.equal(b.messages.length,2);assert.equal(b.next,null);
  assert.equal(new Set([...a.messages,...b.messages].map(m=>m.id)).size,4);
});
test('remote acknowledgement loss is visible; retry finds the recipient receipt without delivering twice',async t=>{
  const f=setup(t),g=setup(t);let drop=true;
  const remote=new AgentMessages({sessions:g.sessions,delivery:g.delivery,self:'remote',dir:join(g.dir,'remote'),rpc:()=>{}});
  const source=new AgentMessages({sessions:f.sessions,delivery:f.delivery,self:'local',dir:join(f.dir,'source'),rpc:async(env,method,p)=>{
    if(method==='session.agent-address')return {address:remote.address(p.id)};
    const r=await remote.receive(p.message,'local');if(drop){drop=false;throw Object.assign(Error('Connection lost'),{code:'disconnected'});}return r;
  }});
  const p={id:'one',to:{env:'remote',id:'two'},text:'Question over network',messageId:mid(1)};
  await assert.rejects(source.send(p),/same message ID/);
  assert.equal((await source.list('one')).messages[0].status,'unconfirmed');
  await source.send(p);assert.equal(g.sent.length,1);
  assert.equal((await source.list('one')).messages[0].status,'delivered');
  await assert.rejects(remote.receive({...((await source.list('one')).messages[0]),id:mid(2)},'wrong-machine'),/Invalid/);
});
test('CLI say names its actual sender and reply routes by message ID',async()=>{
  const calls=[],lines=[];
  const deps={self:'local',senderId:'one',callerThreadId:undefined,findSession:async()=>({env:'remote',session:{id:'two'}}),
    rpc:async(env,method,p)=>{if(method==='session.delivery-setting')return {on:true};calls.push({env,method,p});return {message:{id:p.messageId,accepted:true,to:{title:'Reviewer'}}};},write:s=>lines.push(s)};
  await runMessageCommand('say',['two','--message-id',mid(1),'--','a --literal question'],deps);
  assert.deepEqual(calls[0].p.to,{env:'remote',id:'two'});assert.equal(calls[0].p.id,'one');assert.equal(calls[0].p.text,'a --literal question');
  await runMessageCommand('reply',[mid(1),'--','Answer'],deps);
  assert.equal(calls[1].p.replyTo,mid(1));assert.equal(calls[1].p.to,undefined);
});


test('different payloads cannot share an in-flight message ID before its record is saved',async t=>{
  const f=setup(t),p={id:'one',to:{env:'local',id:'two'},text:'Original',messageId:mid(1)};
  const sending=f.service.send(p);
  await assert.rejects(f.service.send({...p,text:'Different'}),{code:'delivery_conflict'});
  await sending;assert.equal(f.sent.length,1);
});

test('reading the inbox clears only returned incoming agent tickets, not history reads or owner prompts',async t=>{
  const f=setup(t);
  for(let n=1;n<=5;n++)await f.service.send({id:'one',to:{env:'local',id:'parent'},text:`Update ${n}`,messageId:mid(n)});
  await f.service.send({id:'parent',to:{env:'local',id:'one'},text:'Owner followup',messageId:mid(6),asUser:true});
  await f.service.list('parent');
  assert.equal(f.queued.size,6,'the Agents panel does not consume input');
  await assert.rejects(f.service.list('parent',{consume:true,callerThreadId:'wrong'}),/does not match/);
  const page=await f.service.list('parent',{consume:true,limit:2});
  assert.equal(f.queued.size,5,'only one incoming message in this page; owner input stays');
  assert.equal(page.messages.filter(m=>m.readAt).length,1);
  await f.make().list('parent',{consume:true});
  assert.equal(f.queued.size,1);
  await f.make().send({id:'one',to:{env:'local',id:'parent'},text:'Update 1',messageId:mid(1)});
  assert.equal(f.queued.size,1,'an acknowledged ticket is not requeued after restart');
});

test('collecting a helper result returns every unread reply and removes its queued copies once',async t=>{
  const f=setup(t);
  for(let n=1;n<=55;n++)await f.service.send({id:'one',to:{env:'local',id:'parent'},text:`Update ${n}`,messageId:mid(n)});
  await f.service.send({id:'two',to:{env:'local',id:'parent'},text:'Unrelated progress',messageId:mid(60)});
  assert.deepEqual(await f.service.collectResult({id:'one',parentId:'parent'}),[]);
  const messages=await f.service.collectResult({id:'one',parentId:'parent',consume:true});
  assert.equal(messages.length,55,'no silent loss at the history page boundary');
  assert.equal(messages[0].text,'Update 1');assert.equal(messages.at(-1).text,'Update 55');
  assert.equal(f.queued.size,1,'other helpers remain queued');
  assert.deepEqual(await f.make().collectResult({id:'one',parentId:'parent',consume:true}),[]);
  assert.equal((await f.service.list('parent')).messages.length,30,'history is preserved');
  f.rows.get('parent').stopGeneration=1;
  assert.deepEqual(await f.service.collectResult({id:'two',parentId:'parent',consume:true}),[]);
  assert.equal(f.queued.size,1,'stale result collectors cannot clear new work');
});

test('the same reply uses one number, and changed answers or questions use new numbers',async t=>{
  const f=setup(t);
  await f.service.send({id:'parent',to:{env:'local',id:'one'},text:'Status?',messageId:mid(1)});
  const reply={id:'one',replyTo:mid(1),text:'All checks passed.'};
  const results=await Promise.all([2,2,3].map(n=>f.service.send({...reply,messageId:mid(n)})));
  assert.equal(f.sent.length,2,'one question and one reply');
  assert.deepEqual(results.map(r=>r.message.id),[mid(2),mid(2),mid(2)]);
  assert.ok(results.every(r=>r.message.accepted));
  assert.equal((await f.make().send({...reply,messageId:mid(2)})).message.id,mid(2));
  await f.service.send({...reply,text:'One check now fails.',messageId:mid(8)});
  await f.service.send({id:'parent',to:{env:'local',id:'one'},text:'Status?',messageId:mid(9)});
  await f.service.send({...reply,replyTo:mid(9),messageId:mid(10)});
  assert.equal(f.sent.length,5);
});

for (const startedOn of [true, false]) test(`a queued reply keeps one ticket ${startedOn ? 'with ON' : 'when OFF changes to ON'}`, async t => {
  const f = setup(t);
  const machineDelivery = new MachineInputDelivery(f.sessions, { dir: join(f.dir, 'replies') });
  machineDelivery.enabled = startedOn;
  t.after(() => machineDelivery.stop());
  const make = () => new AgentMessages({ sessions: f.sessions, delivery: machineDelivery.numbered,
    machineDelivery, self: 'local', dir: join(f.dir, 'saved-replies') });
  await make().send({ id: 'parent', to: { env: 'local', id: 'one' }, text: 'Question', messageId: mid(30) });
  f.sessions.waiting = true;
  const reply = { id: 'one', replyTo: mid(30), text: 'One answer', messageId: mid(31) };
  await make().send(reply);
  machineDelivery.enabled = true;
  const repeated = await make().send({ ...reply, messageId: mid(32) });
  assert.equal(repeated.message.id, reply.messageId);
  assert.equal(repeated.duplicate, true);
  assert.equal(f.sent.filter(item => item.text.endsWith(reply.text)).length, 1);
});

test('retry finds one reply when an older daemon saved two copies', async t => {
  const f = setup(t);
  await f.service.send({ id: 'parent', to: { env: 'local', id: 'one' }, text: 'Question', messageId: mid(33) });
  f.sessions.waiting = true;
  const reply = { id: 'one', replyTo: mid(33), text: 'One answer', messageId: mid(34) };
  const { message } = await f.service.send(reply);
  const extra = { ...message, id: mid(35), at: message.at + 1 };
  writeFileSync(join(f.dir, 'messages', 'one', `${String(extra.at).padStart(16, '0')}-${extra.id}.json`), JSON.stringify(extra));

  const retry = await f.make().send({ ...reply, messageId: mid(36) });
  assert.equal(retry.message.id, reply.messageId);
  assert.equal(retry.duplicate, true);
  assert.equal(f.sent.filter(item => item.text.endsWith(reply.text)).length, 1);
});

test('CLI inbox reads acknowledge only its own chat, with the native caller identity',async()=>{
  const calls=[];
  const deps={self:'local',senderId:'parent',callerThreadId:'native-thread',findSession:async()=>({env:'remote',session:{id:'other'}}),
    rpc:async(env,method,p)=>{calls.push({env,method,p});return {messages:[]};},write:()=>{}};
  await runMessageCommand('messages',['--json'],deps);
  assert.deepEqual(calls[0].p,{id:'parent',consume:true,callerThreadId:'native-thread'});
  await runMessageCommand('messages',['other','--json'],deps);
  assert.deepEqual(calls[1].p,{id:'other'});
});

test('a reply retried with its number after a lost remote receipt sends once',async t=>{
 const f=setup(t),g=setup(t);let loseReply=true;
 const local=new AgentMessages({sessions:f.sessions,delivery:f.delivery,self:'local',dir:join(f.dir,'local'),rpc:async(_env,method,p)=>method==='session.agent-address'?{address:remote.address(p.id)}:remote.receive(p.message,'local')});
 const remote=new AgentMessages({sessions:g.sessions,delivery:g.delivery,self:'remote',dir:join(g.dir,'remote'),rpc:async(_env,method,p)=>{
  if(method==='session.agent-address')return {address:local.address(p.id)};
  const result=await local.receive(p.message,'remote');
  if(loseReply){loseReply=false;throw Error('Acknowledgement lost');}return result;
 }});
 await local.send({id:'one',to:{env:'remote',id:'two'},text:'Status?',messageId:mid(1)});
 const reply={id:'two',replyTo:mid(1),text:'All passed.'};
 await assert.rejects(remote.send({...reply,messageId:mid(2)}),/unconfirmed/);
 await remote.send({...reply,messageId:mid(2)});
 assert.equal(f.sent.length,1);
 assert.equal((await remote.list('two')).messages.find(m=>m.replyTo)?.id,mid(2));
});

test('a legacy reply to another message number supplies no receipt',async()=>{
 const lines=[];
 await runMessageCommand('reply',[mid(1),'--message-id',mid(9),'--','Same answer'],{
  self:'local',senderId:'one',callerThreadId:undefined,write:s=>lines.push(s),
  localNumbered: () => true,
  rpc: async (_env, method) => method === 'session.delivery-setting' ? { on: true }
    : { duplicate: true, message: { id: mid(2), to: { title: 'Parent' } } }
 });
 assert.match(lines[0],new RegExp(`Message ${mid(9)} has no receipt from the agent`));
});

test('a queued agent message stays waiting in the CLI until the agent receives it', async t => {
  const f = setup(t), lines = [];
  f.sessions.waiting = true;
  const deps = {
    self: 'local', senderId: 'one', callerThreadId: undefined, write: line => lines.push(line),
    findSession: async id => ({ env: 'local', session: { id } }),
    rpc: (_env, _method, params) => f.service.send(params),
  };
  const send = () => runMessageCommand('say', ['two', '--message-id', mid(10), '--', 'Check this'], deps);
  await send();
  await send();
  assert.ok(lines.every(line => line.includes('is waiting for the agent')));
  assert.equal(f.sent.length, 1);
  const ticket = f.sent[0].options.turnId;
  f.delivery.claim('two', ticket);
  f.delivery.sent('two', ticket);
  f.delivery.accept('two', ticket, undefined, { complete: true });
  await send();
  assert.match(lines.at(-1), /delivered to two/);
  assert.equal(f.sent.length, 1);
});

test('retyping helm say after a lost reply keeps the first message number', async () => {
  const calls = [];
  const deps = { self: 'local', senderId: 'timeout-sender', callerThreadId: null, write() {},
    localNumbered: () => true,
    findSession: async () => ({ env: 'local', session: { id: 'timeout-receiver' }, numberedDelivery: true }),
    rpc: async (_env, method, p) => {
      if (method === 'session.delivery-setting') return { on: true };
      calls.push(p);
      if (calls.length === 1) throw Object.assign(new Error('The reply timed out.'), { code: 'timeout' });
      return { message: { id: p.messageId, accepted: true, to: { title: 'Helper' } } };
    } };
  const words = ['timeout-receiver', '--', 'Keep this'];
  await assert.rejects(runMessageCommand('say', words, deps), /--message-id [a-f0-9]{32}/);
  const number = calls[0].messageId;
  await assert.rejects(runMessageCommand('say', words, deps), new RegExp(number));
  assert.equal(calls.length, 1);
  await runMessageCommand('say', [words[0], '--message-id', number, ...words.slice(1)], deps);
  assert.deepEqual(calls.map(call => call.messageId), [number, number]);
});

for (const command of ['say', 'reply']) {
  test(`helm ${command} keeps a lost receipt after delivery turns off`, async t => {
    const f = setup(t), calls = [];
    const question = mid(99);
    if (command === 'reply') {
      await f.service.send({ id: 'two', to: { env: 'local', id: 'one' }, text: 'What did you find?', messageId: question });
    }
    let on = true;
    const deps = { self: 'local', senderId: 'one', callerThreadId: null, write() {},
      localNumbered: () => on,
      findSession: async () => ({ env: 'local', session: { id: 'two' }, numberedDelivery: on }),
      rpc: async (_env, method, params) => {
        if (method === 'session.delivery-setting') return { on };
        calls.push(params);
        const result = await f.service.send(params);
        if (calls.length === 1) throw Object.assign(new Error('The reply timed out.'), { code: 'timeout' });
        return result;
      } };
    const target = command === 'reply' ? question : 'two';
    const send = (...args) => runMessageCommand(command, [target, ...args, '--', 'Keep this'], deps);
    await assert.rejects(send(), /--message-id [a-f0-9]{32}/);
    const [{ messageId }] = calls;
    on = false;
    await assert.rejects(send(), { code: 'cli_send_held', message: new RegExp(messageId) });
    assert.equal(calls.length, 1);
    await send('--message-id', messageId);
    assert.deepEqual(calls.map(call => [call.messageId, call.legacyDelivery]), [[messageId, undefined], [messageId, undefined]]);
    assert.equal(f.sent.filter(row => row.id === 'two').length, 1);
    await send();
    assert.equal(calls[2].legacyDelivery, true);
  });
}

for (const canRead of [true, false]) test(`helm reply can send again after a stopped recipient resumes ${canRead ? 'with numbered delivery' : 'when the setting cannot be read'}`, async t => {
  const f = setup(t);
  const question = mid(98);
  await f.service.send({ id: 'one', to: { env: 'local', id: 'two' }, text: 'What did you find?', messageId: question });
  f.rows.get('one').stoppedAt = Date.now();
  const deps = { self: 'local', senderId: 'two', localNumbered: () => true, write() {}, rpc: async (_env, method, params) => {
    if (method === 'session.delivery-setting') {
      if (!canRead && !f.rows.get('one').stoppedAt) throw new Error('Cannot read the setting');
      return { on: true };
    }
    return f.service.send(params);
  } };
  const reply = opts => runMessageCommand('reply', [question, ...opts, '--', 'Here is the result'], deps);
  await assert.rejects(reply([]), /recipient is stopped/);
  delete f.rows.get('one').stoppedAt;
  await assert.rejects(reply([]), /recipient is stopped/);
  await reply(['--send-new']);
  await reply(['--send-new']);
  assert.equal(f.sent.filter(row => row.id === 'one').length, 1);
});

test('a helper message refused after queueing shows the refusal and stays failed', async t => {
  const f = setup(t);
  f.sessions.waiting = true;
  const request = { id: 'one', to: { env: 'local', id: 'two' }, text: 'Check this', messageId: mid(20) };
  assert.equal((await f.service.send(request)).queued, true);
  const ticket = f.sent[0].options.turnId;
  f.delivery.claim('two', ticket);
  f.delivery.sent('two', ticket);
  f.delivery.bind('two', ticket, 'provider-turn');
  f.delivery.finish('two', 'provider-turn', 'OpenCode refused the prompt.');
  await assert.rejects(f.service.send(request), /OpenCode refused the prompt/);
  const [message] = (await f.service.list('parent')).messages;
  assert.equal(message.status, 'failed');
  assert.equal(message.error, 'OpenCode refused the prompt.');
  assert.equal(f.sent.length, 1);
});
