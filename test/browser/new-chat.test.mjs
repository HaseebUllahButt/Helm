import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { StartReceipts } from '../../packages/connect/src/start-receipts.js';
import { chromium } from '@playwright/test';
import { appScript } from './app-script.mjs';

let browser, script;
before(async () => {
  script = await appScript({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { Shell } from './apps/web/src/App';
    const token = 'helm1.' + btoa(JSON.stringify({net:'network',sub:'device'})) + '.test';
    window.mount = (ids = ['laptop','vm']) => {
      const envs = ids.map(id => ({id,name:id,online:true,info:{}}));
      const session = {id:'native',title:'Current chat',cwd:'/work/current',engine:'gemini',profileId:'claude',
        nativeCli:true,pty:true,shared:true,alive:true,status:'idle',turns:1,updatedAt:Date.now()};
      window.calls = [];
      const client = {pendingActions:()=>[],resumeActions:async()=>[],input:(env,params)=>client.rpc(env,'session.input',params),token,relay:'http://helm-test',
        environments:async()=>({environments:envs}), on:()=>()=>{}, subscribe:()=>{}, watchLatency:()=>()=>{},
        openDirect:async()=>{}, directStatus:()=>({state:'not requested'}), route:async()=>null,
        rpc:async(env,method,params)=>{
          window.calls.push({env,method,params});
          if(method==='dot.inbox') return window.pages?.[params.before || 'first'] ?? {messages:[],older:false};
          if(method==='session.delivery-setting') return {on:window.numberedDelivery ?? true};
          if(method==='session.list') return {sessions:env==='laptop'?[session]:[]};
          if(method==='session.events' && params.id==='fresh') return {session:{status:'idle'},events:[],pending:[],last:0};
          if(method==='session.events') return {session,events:[],pending:[],last:0};
          if(method==='session.watch') return {last:0};
          if(method==='model.list') return {models:[],modes:[]};
          if(method==='git.status') return {repo:true,files:[]};
          if(method==='fs.search') return {results:[]};
          if(method==='session.attach') return {pty:true,text:'Ready'};
          if(method==='session.messages') return {messages:[]};
          if(method==='fs.list') return params.path==='~'
            ? {path:'/home/test',entries:[{name:'project',path:'/work/project',isDir:true}, ...(window.replacementFolder?[{name:'replacement',path:'/work/replacement',isDir:true}]:[])]}
            : {path:params.path,entries:[{name:'existing',path:params.path+'/existing',isDir:true}]};
          if(method==='project.list') return {projects:[]};
          if(method==='profile.list' && window.profileFailure) throw new Error('Machine check failed');
          if(method==='profile.list') return window.profileList ?? {profiles:[{id:'claude',engine:'claude',cmd:'claude'}]};
          if(method==='session.sign-in') return {session:{...session,id:'sign-in',engine:'shell',title:'Sign in to Claude'}};
          if(window.startServer && ['session.start','session.start-replace'].includes(method)) {
            const reply = await window.startServer(method,params);
            if(reply.error) throw Object.assign(new Error(reply.error.message), {code:reply.error.code});
            return method==='session.start' ? {session:{...session,...reply.session,cwd:params.cwd,nativeCli:false,pty:false}} : reply;
          }
          if(method==='session.start' && window.startGate) await window.startGate(params);
          if(method==='session.start') return {session:{...session,id:'fresh',cwd:params.quick?'/home/test/.helm/quick/fresh':params.cwd,quick:params.quick,nativeCli:false,pty:false}};
          return {};
        }};
      createRoot(document.getElementById('root')).render(<Shell client={client} conn={{online:true,reachable:true}} onSignOut={()=>{}}/>);
    };
    window.visit = (selected, view) => {
      const state = {helm:1,selected,stack:[view],depth:1};
      history.pushState(state,'');
      dispatchEvent(new PopStateEvent('popstate',{state}));
    };
  `, resolveDir: process.cwd(), loader: 'tsx' }, plugins: [{name:'shell-export',setup(builder) {
    builder.onLoad({filter:/\/App\.tsx$/},async({path})=>({contents:await readFile(path,'utf8')+'\nexport { Shell };',loader:'tsx'}));
  }}] });
  browser = await chromium.launch({headless:true,...(process.env.HELM_TEST_CHROMIUM?{executablePath:process.env.HELM_TEST_CHROMIUM}:{})});
});
after(async()=>browser?.close());

async function pageFor(t, machines, context) {
  const page = context ? await context.newPage() : await browser.newPage({viewport:{width:1280,height:900}});
  t.after(()=>page.close());
  const errors=[];
  page.on('pageerror',e=>errors.push(e.message));
  t.after(()=>assert.deepEqual(errors,[]));
  await page.route('http://helm-test/**',route=>route.fulfill({contentType:'text/html',body:'<meta name="viewport" content="width=device-width, initial-scale=1"><div id="root"></div>'}));
  await page.goto('http://helm-test/');
  await script(page);
  await page.evaluate((machines)=>window.mount(machines),machines);
  await page.locator('.sidebar').waitFor();
  return page;
}

/** Open the new-chat box on the vm's folder step. */
async function folderStep(page) {
  await page.keyboard.press('Control+Shift+o');
  await page.getByRole('option').filter({hasText:'vm'}).click();
  const box=page.getByRole('combobox',{name:'Search folders on vm'});
  await box.waitFor();
  await page.getByRole('option').filter({hasText:'project'}).waitFor();
  return box;
}
const startCall = (page) => page.evaluate(()=>window.calls.find(c=>c.method==='session.start'));

test('leaving an unused chat deletes it only when its box holds no unsent words',async t=>{
  const page=await pageFor(t);
  const leave=async words=>{
    await folderStep(page);
    await page.getByRole('option').filter({hasText:'project'}).click();
    await page.getByRole('combobox',{name:'Search agents'}).waitFor();
    await page.keyboard.press('Enter');
    await page.locator('.main h1').filter({hasText:'Current chat'}).waitFor();
    await page.getByRole('textbox',{name:/^Message /}).fill(words);
    await page.evaluate(()=>{window.calls=[];window.visit('laptop',{kind:'env'});});
  };
  const deleted=()=>window.calls.some(c=>c.method==='session.discard-empty');
  await leave('ten minutes of words');
  await page.locator('.main').getByRole('textbox',{name:/^Message /}).waitFor({state:'detached'});
  // The same chat, now with an empty box: its delete is the first one asked for.
  assert.equal(await page.evaluate(deleted),false);
  await leave('');
  await page.waitForFunction(deleted);
});

test('a new chat opens at once while its agent starts, and what you send then goes in when it is up',async t=>{
  const page=await pageFor(t);
  await page.evaluate(()=>{ window.startGate=()=>new Promise((ok,fail)=>{ window.release=ok; window.refuse=fail; }); });
  await folderStep(page);
  await page.getByRole('option').filter({hasText:'project'}).click();
  await page.getByRole('combobox',{name:'Search agents'}).waitFor();
  await page.keyboard.press('Enter');
  // The picker is gone and the chat is there, saying it is starting.
  await page.locator('.chip.working').filter({hasText:'starting'}).waitFor();
  assert.equal(await page.getByRole('combobox',{name:'Search agents'}).count(),0);
  assert.match(await page.locator('.session-bar').innerText(),/project/);
  const box=page.getByRole('textbox',{name:/^Message /});
  await box.fill('hello there');
  await box.press('Enter');
  await page.locator('.turn.user').filter({hasText:'hello there'}).waitFor();
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.method==='session.input')),false);
  await page.evaluate(()=>window.release());
  await page.waitForFunction(()=>window.calls.some(c=>c.method==='session.input'));
  const input=await page.evaluate(()=>window.calls.find(c=>c.method==='session.input'));
  assert.deepEqual({env:input.env,id:input.params.id,data:input.params.data},{env:'vm',id:'fresh',data:'hello there'});
  await page.locator('.chip.working').filter({hasText:'starting'}).waitFor({state:'detached'});
  await page.locator('.main h1').filter({hasText:'Current chat'}).waitFor();
});

test('an agent that fails to start says why, keeps what you wrote, and can be tried again',async t=>{
  const page=await pageFor(t);
  await page.evaluate(()=>{ window.startGate=()=>new Promise((ok,fail)=>{ window.release=ok; window.refuse=fail; }); });
  await folderStep(page);
  await page.getByRole('option').filter({hasText:'project'}).click();
  await page.getByRole('combobox',{name:'Search agents'}).waitFor();
  await page.keyboard.press('Enter');
  const box=page.getByRole('textbox',{name:/^Message /});
  await box.fill('keep me');
  await page.evaluate(()=>window.refuse(new Error('claude is not logged in')));
  await page.getByRole('alert').filter({hasText:'This account is signed out.'}).waitFor();
  assert.equal(await box.inputValue(),'keep me');
  await page.getByRole('button',{name:'Try again'}).click();
  await page.locator('.chip.working').filter({hasText:'starting'}).waitFor();
  assert.equal(await page.evaluate(()=>window.calls.filter(c=>c.method==='session.start').length),2);
  await page.evaluate(()=>window.release());
  await page.locator('.main h1').filter({hasText:'Current chat'}).waitFor();
  // Never sent, so it becomes the chat's own draft.
  assert.equal(await page.evaluate(()=>localStorage.getItem('helm-draft:vm:fresh')),'keep me');
  assert.equal(await page.evaluate(()=>window.calls.some(c=>c.method==='session.input')),false);
});

test('a missing folder opens the picker and keeps the draft for the new folder', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => { window.startGate = () => { throw Object.assign(new Error('Helm cannot find the chat folder: /work/project.'), { code: 'chat_folder_missing' }); }; });
  await folderStep(page);
  await page.getByRole('option').filter({ hasText: 'project' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('alert').filter({ hasText: 'Helm cannot find the chat folder' }).getByText('/work/project', { exact: true }).waitFor();
  const box = page.getByRole('textbox', { name: /^Message / });
  await box.fill('Keep these words');
  await page.evaluate(() => { delete window.startGate; });
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await page.getByRole('option').filter({ hasText: 'project' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => localStorage.getItem('helm-draft:vm:fresh') === 'Keep these words');
});

test('a signed-out account offers one-tap sign-in and another account', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => { window.startGate = () => { throw Object.assign(new Error('This account is signed out.'), { code: 'account_sign_in' }); }; });
  await folderStep(page);
  await page.getByRole('option').filter({ hasText: 'project' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Switch account' }).waitFor();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.waitForFunction(() => window.calls.some(c => c.method === 'session.sign-in' && c.params.profileId === 'claude'));
});

test('choosing a new folder moves the first message and prevents replay in the old folder', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => { window.startGate = () => new Promise((_, reject) => { window.refuse = reject; }); });
  await folderStep(page);
  await page.getByRole('option').filter({ hasText: 'project' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  const box = page.getByRole('textbox', { name: /^Message / });
  await box.fill('Send in the new folder');
  await page.getByRole('button', { name: 'send', exact: true }).click();
  const old = await page.evaluate(() => Object.keys(localStorage).find(key => key.startsWith('helm.startingChat.v1:')));
  await page.evaluate(() => window.refuse(Object.assign(new Error('Folder is missing'), { code: 'chat_folder_missing' })));
  await page.evaluate(() => { delete window.startGate; window.replacementFolder = true; });
  await page.getByRole('button', { name: 'Choose folder' }).click();
  await page.getByRole('option').filter({ hasText: 'replacement' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => localStorage.getItem('helm-draft:vm:fresh') === 'Send in the new folder');
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.method === 'session.start').at(-1).params.cwd), '/work/replacement');
  assert.equal(await page.evaluate(key => localStorage.getItem(key), old), null);
  await page.reload();
  await script(page);
  await page.evaluate(() => window.mount());
  await page.locator('.sidebar').waitFor();
  assert.equal(await page.evaluate(() => window.calls.some(call => call.method === 'session.input')), false);
});

test('retry in one tab prevents the other tab from moving the queued words', async t => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  t.after(() => context.close());
  const page = await pageFor(t, undefined, context);
  const dir = mkdtempSync(join(tmpdir(), 'helm-browser-start-claim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let missing = true, enter, release;
  const retrying = new Promise(resolve => { enter = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  t.after(release);
  const backend = new StartReceipts({ machineInputDelivery: { enabled: true },
    get() { throw new Error('No old chat'); }, async start({ reservedSessionId, cwd }) {
    if (cwd === '/work/project' && missing) throw Object.assign(new Error('Folder is missing'), { code: 'chat_folder_missing', startRetrySafe: true });
    if (cwd === '/work/project') { enter(); await gate; }
    return { id: reservedSessionId, title: 'Opened chat' };
  } }, dir);
  const rpc = async (method, params) => {
    try { return method === 'session.start' ? { session: await backend.start(params, 'device') }
      : backend.replace(params.startId, params.replacementId, 'device'); }
    catch (error) { return { error: { message: error.message, code: error.code } }; }
  };
  await page.exposeFunction('startServer', rpc);
  await folderStep(page);
  await page.getByRole('option').filter({ hasText: 'project' }).click();
  await page.getByRole('combobox', { name: 'Search agents' }).waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('button', { name: 'Choose folder' }).waitFor();
  await page.getByRole('textbox', { name: /^Message / }).fill('Send once');
  await page.getByRole('button', { name: 'send', exact: true }).click();
  const startId = await page.evaluate(() => window.calls.find(call => call.method === 'session.start').params.startId);
  const other = await context.newPage();
  t.after(() => other.close());
  await other.route('http://helm-test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await other.goto('http://helm-test/');
  await other.exposeFunction('startServer', rpc);
  await script(other);
  await other.evaluate(() => { window.mount(); window.replacementFolder = true; });
  await other.locator('.sidebar').waitFor();
  await other.evaluate(startId => window.visit('vm', { kind: 'starting', startId }), startId);
  await other.getByRole('button', { name: 'Choose folder' }).waitFor();
  missing = false;
  await page.getByRole('button', { name: 'Try again' }).click();
  await retrying;
  try {
    await other.getByRole('button', { name: 'Choose folder' }).click();
    await other.getByRole('option').filter({ hasText: 'replacement' }).click();
    await other.getByRole('combobox', { name: 'Search agents' }).waitFor();
    await other.keyboard.press('Enter');
    await other.getByText(/This chat is already in use/).waitFor();
    assert.equal(await other.evaluate(() => window.calls.some(call => call.method === 'session.start' && call.params.cwd === '/work/replacement')), false);
  } finally { release(); }
  await page.waitForFunction(() => window.calls.some(call => call.method === 'session.input' && call.params.data === 'Send once'));
  assert.equal(await page.evaluate(() => window.calls.filter(call => call.method === 'session.input').length), 1);
});

test('reload restores a queued first message with the same start and delivery numbers', async t => {
  const page = await pageFor(t, ['laptop']);
  await page.evaluate(() => { window.startGate = () => new Promise(() => {}); });
  await page.keyboard.press('Control+Shift+o');
  await page.getByRole('option', { name: 'Chat now', exact: true }).click();
  await page.getByRole('option', { name: /Claude/ }).first().click();
  const box = page.getByRole('textbox', { name: /Message/ });
  await box.fill('keep queued words');
  await page.getByRole('button', { name: 'send', exact: true }).click();
  const held = await page.evaluate(() => JSON.parse(localStorage.getItem(Object.keys(localStorage).find(k => k.startsWith('helm.startingChat.v1:')))));
  assert.equal(held.message, 'keep queued words');
  await page.reload();
  await script(page);
  await page.evaluate(() => window.mount(['laptop']));
  await page.waitForFunction(() => window.calls.some(c => c.method === 'session.input'));
  const start = await startCall(page);
  assert.equal(start.params.startId, held.id);
  assert.equal(start.params.profileId, held.startParams.profileId);
  const send = await page.evaluate(() => window.calls.find(c => c.method === 'session.input'));
  assert.equal(send.params.data, 'keep queued words');
  await page.waitForFunction(() => !Object.keys(localStorage).some(k => k.startsWith('helm.startingChat.v1:')));
});

test('Ctrl+N opens the shared Dot from the machine list without an agent or cached inbox flag', async t => {
  const page = await pageFor(t, ['VM', 'Laptop', 'why']);
  await page.keyboard.press('Control+n');
  const rows = page.getByRole('option');
  await rows.filter({ hasText: 'Laptop' }).waitFor();
  await rows.filter({ hasText: 'Message your Dot' }).click();
  await page.getByRole('textbox', { name: 'Message Dot' }).waitFor();
  await page.getByText('Send a question or a task.', { exact: false }).waitFor();
  assert.equal(await page.evaluate(() => window.calls.find(c => c.method === 'dot.inbox').env), 'VM');
  assert.equal(await startCall(page), undefined);
});

test('Dot shows earlier messages once, without sending them as tasks', async t => {
  const page = await pageFor(t);
  await page.evaluate(() => {
    const created = '2026-12-25 20:10:10';
    window.pages = {
      first: { messages: [{ id:'1234567890abcdef', archived:true, task:null, reply:'Previous answer', created, answered:created }], older:true },
      '1234567890abcdef': { messages: [{ id:'1111111111111111', archived:true, task:'Previous question', reply:null, created, files:['example.pdf'] }], older:false },
    };
  });
  await page.keyboard.press('Control+n');
  await page.getByRole('option').filter({hasText:'Message your Dot'}).click();
  await page.getByRole('button', {name:'Earlier messages'}).click();
  await page.getByText('example.pdf').waitFor();
  await page.getByRole('button', {name:'Refresh messages'}).click();
  await page.waitForFunction(() => window.calls.filter(c => c.method === 'dot.inbox').length >= 3);
  assert.equal(await page.locator('.dot-question').count(), 1);
  assert.equal(await page.locator('.dot-answer').count(), 1);
  assert.equal(await page.getByText('Queued', { exact:false }).count(), 0);
  assert.equal(await page.evaluate(() => window.calls.some(c => c.method === 'dot.inbox' && c.params.action !== 'history')), false);
});
