import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { chromium } from '@playwright/test';
import { appScript } from './app-script.mjs';
let browser, script;
before(async () => {
  script = await appScript({
    stdin: { contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client'; import { flushSync } from 'react-dom';
      import { SessionView } from './apps/web/src/App';
      import { DrivenSession } from './apps/web/src/session/DrivenSession';
      import { QueueEdit } from './apps/web/src/session/QueueEdit';
      import { pastedFiles } from './apps/web/src/session/image';
      window.pastedFiles = pastedFiles;
      window.calls=[]; window.messageNumbers=[]; window.fail=false;
      window.pending=[];
      const client={pendingActions:()=>window.pending,resumeActions:async()=>[],input:(env,params,_timeout,id)=>{window.messageNumbers.push(id);return client.rpc(env,'session.input',params);},on:()=>()=>{},subscribe:()=>()=>{},rpc:async(env,method,params)=>{
        if(method==='session.messages')return {messages:[],status:'idle'};
        if(method==='session.pending')return {pending:[]};
        if(method==='session.events')return {events:[],pending:[],last:0,session:{status:'idle'}};
        if(method==='model.list')return {models:[],default:null};
        if(method==='session.input'){
          window.calls.push({env,method,params});
          if(window.fail)throw Error('upload failed');
          if(window.hold)return new Promise((resolve,reject)=>{window.resolveSend=resolve;window.rejectSend=reject;});
        }
        return {ok:true,pending:[]};
      }};
      client.retryDraftInput=(env,params,id)=>client.input(env,params,undefined,id);
      const root=createRoot(document.getElementById('root'));
      const mount=element=>flushSync(()=>root.render(element));
      window.showDriven=(env='laptop',id='driven-image-test')=>mount(<DrivenSession key={env+':'+id} client={client} env={{id:env,name:'Laptop',online:true}}
        session={{id,engine:'codex',driver:'codex',status:'idle',cwd:'/project',title:'Codex'}}
        onBack={()=>{}} onClosed={()=>{}} onArchived={()=>{}} onSession={()=>{}} />);
      window.showQueue=()=>mount(<QueueEdit turn={{id:'queued',text:'Queued'}} onCancel={()=>{}}
        onSave={(text,attachments)=>window.saved={text,attachments}} />);
      window.showNative=(env='laptop',id='native-image-test')=>mount(<SessionView key={env+':'+id} client={client} env={{id:env,name:'Laptop',online:true}}
        session={{id,engine:'claude',nativeChat:true,nativeCli:true,pty:true,status:'idle',cwd:'/project',title:'Native Claude'}}
        onBack={()=>{}} onClosed={()=>{}} onArchived={()=>{}} onSession={()=>{}} />);
      window.showNative();
    `, resolveDir: process.cwd(), loader:'tsx' },
    plugins:[{name:'test-session-view',setup(b){ b.onLoad({filter:/\/App\.tsx$/}, async a=>({contents:await readFile(a.path,'utf8')+'\nexport { SessionView };',loader:'tsx'})); }}],
  });
  browser=await chromium.launch({headless:true,...(process.env.HELM_TEST_CHROMIUM?{executablePath:process.env.HELM_TEST_CHROMIUM}:{})});
});
after(async()=>browser?.close());
async function pageFor(t){
  const p=await browser.newPage();t.after(()=>p.close()); p.on("pageerror", e=>t.diagnostic(e.message));
  await p.route('http://helm.test/**',r=>r.fulfill({contentType:'text/html',body:'<div id="root"></div>'}));
  await p.goto('http://helm.test/');await script(p);await p.locator('textarea').waitFor();
  await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));return p;
}
async function paste(p, count=1){
  await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));
  await p.evaluate(async count=>{
  const c=document.createElement('canvas');c.width=32;c.height=24;c.getContext('2d').fillRect(0,0,32,24);
  const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
  const dt=new DataTransfer();
  for(let i=0;i<count;i++)dt.items.add(new File([blob],`screen-${i}.png`,{type:'image/png'}));
  document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));
},count);
  // The quick preview shows first; the paste is done once the smaller picture replaces it.
  await p.locator('.attach-preview img').first().waitFor();
  await p.waitForFunction(()=>!document.querySelector('.attach-preview[aria-busy]')); }
async function reload(p,mode){
  await p.reload();await script(p);
  if(mode==='Driven')await p.evaluate(()=>window.showDriven());
  await p.locator('textarea').waitFor();
  await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));
}
for(const mode of ['Native','Driven']){
  test(`${mode} draft images survive reload, removals and failed sends; successful sends clear them`,async t=>{
    const p=await pageFor(t);if(mode==='Driven')await p.evaluate(()=>window.showDriven());
    await paste(p,9);
    await p.waitForFunction(()=>document.querySelector('textarea').value.includes('[Image #9]'));
    const sources=await p.locator('.attach-preview img').evaluateAll(images=>images.map(image=>image.src));
    await reload(p,mode);
    await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===9);
    assert.deepEqual(await p.locator('.attach-preview img').evaluateAll(images=>images.map(image=>image.src)),sources);
    assert.match(await p.locator('textarea').inputValue(),/Image #9/);
    await p.getByRole('button',{name:'Remove Image #2',exact:true}).click();
    await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===8);
    await reload(p,mode);
    await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===8);
    assert.doesNotMatch(await p.locator('textarea').inputValue(),/Image #9/);
    await p.evaluate(()=>window.fail=true);
    await p.getByRole('button',{name:'send',exact:true}).click();
    await (mode==='Driven' ? p.locator('.failed-send') : p.getByRole('alert')).waitFor();
    const failedId = await p.evaluate(() => window.messageNumbers[0]);
    await reload(p,mode);
    await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===8);
    await p.getByRole('button',{name:'send',exact:true}).click();
    await p.waitForFunction(()=>window.calls.length===1&&!document.querySelector('.attach-preview'));
    if (mode === 'Driven') assert.equal(await p.evaluate(() => window.messageNumbers[0]), failedId);
    // The pictures leave the screen before the browser has saved that.
    await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));
    await reload(p,mode);
    assert.equal(await p.locator('.attach-preview').count(),0);
    assert.equal(await p.locator('textarea').inputValue(),'');
  });
}
test('Native two quick pastes both stay, numbered in order',async t=>{
  const p=await pageFor(t);
  await p.evaluate(async()=>{
    const c=document.createElement('canvas');c.width=32;c.height=24;c.getContext('2d').fillRect(0,0,32,24);
    const blob=await new Promise(resolve=>c.toBlob(resolve,'image/png'));
    const ta=document.querySelector('textarea');ta.focus();
    for(const name of ['a.png','b.png']){const dt=new DataTransfer();dt.items.add(new File([blob],name,{type:'image/png'}));ta.dispatchEvent(new ClipboardEvent('paste',{clipboardData:dt,bubbles:true,cancelable:true}));}
    // The preview shows before the picture is made smaller.
    if(!document.querySelector('.attach-preview img'))await new Promise(resolve=>requestAnimationFrame(resolve));
    window.shownAtOnce=document.querySelectorAll('.attach-preview img').length;
  });
  assert.equal(await p.evaluate(()=>window.shownAtOnce),2);
  // Each paste swaps its own quick preview for the smaller picture; wait for both swaps.
  await p.waitForFunction(()=>document.querySelector('textarea').value.trim()==='[Image #1] [Image #2]'&&!document.querySelector('.attach-preview[aria-busy]'));
  assert.equal(await p.locator('.attach-preview').count(),2);
  // One Backspace takes the last picture only; two pastes once shared one label and both went.
  await p.locator('textarea').press('End');await p.locator('textarea').press('Backspace');
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===1);
  assert.equal((await p.locator('textarea').inputValue()).trim(),'[Image #1]');
});
test('Driven draft images stay with their machine and chat',async t=>{
  const p=await pageFor(t);await p.evaluate(()=>window.showDriven());
  await paste(p);
  await p.waitForFunction(()=>document.querySelector('textarea').value.includes('[Image #1]'));
  // A chat switch loads saved draft pictures; that is not "making images smaller".
  await p.evaluate(()=>{window.sawShrink=false;new MutationObserver(()=>{if(document.body.innerText.includes('Making images smaller'))window.sawShrink=true;}).observe(document.body,{subtree:true,childList:true,characterData:true});});
  for(const [env,id] of [['other-machine','driven-image-test'],['laptop','other-chat']]){
    await p.evaluate(({env,id})=>window.showDriven(env,id),{env,id});
    await p.waitForFunction(()=>!document.querySelector('.attach-preview')&&!document.querySelector('[data-preparing]'));
    assert.equal(await p.locator('textarea').inputValue(),'');
  }
  assert.equal(await p.evaluate(()=>window.sawShrink),false);
  await p.evaluate(()=>window.showDriven());
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===1);
});
test('Driven chat opened again during a picture send has an empty box, and keeps the next message when the send ends',async t=>{
  const p=await pageFor(t);await p.evaluate(()=>window.showDriven());
  await paste(p);
  await p.waitForFunction(()=>document.querySelector('textarea').value.includes('[Image #1]'));
  await p.evaluate(()=>window.hold=true);
  await p.getByRole('button',{name:'send',exact:true}).click();
  await p.waitForFunction(()=>window.calls.length===1);
  await p.evaluate(()=>{window.pending=[{env:'laptop',method:'session.deliver',actionId:window.messageNumbers[0],params:window.calls[0].params}];});
  const visit=async()=>{for(const id of ['other-chat','driven-image-test'])await p.evaluate(id=>window.showDriven('laptop',id),id);
    await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));};
  await visit();
  await p.waitForFunction(()=>document.querySelector('textarea').value===''&&!document.querySelector('.attach-preview'));
  await p.locator('textarea').fill('the next message');
  await p.evaluate(async()=>{window.pending=[];window.resolveSend({ok:true});await new Promise(resolve=>setTimeout(resolve));});
  await visit();
  assert.equal(await p.locator('textarea').inputValue(),'the next message');
});
test('Native message that is still on its way leaves the box, so Send cannot repeat it',async t=>{
  const p=await pageFor(t);
  await p.locator('textarea').fill('restart the server');
  await p.evaluate(()=>window.hold=true);
  await p.getByRole('button',{name:'send',exact:true}).click();
  await p.waitForFunction(()=>window.calls.length===1);
  // Two minutes without an answer: the app keeps the message and keeps trying.
  await p.evaluate(()=>{
    window.pending=[{env:'laptop',method:'session.deliver',actionId:window.messageNumbers[0],params:window.calls[0].params}];
    window.rejectSend(Object.assign(new Error('Checking delivery.'),{code:'delivery_pending'}));
  });
  await p.waitForFunction(()=>!document.querySelector('[data-preparing]'));
  assert.equal(await p.locator('textarea').inputValue(),'');
});
test('Driven reload during an unconfirmed send keeps the image draft',async t=>{
  const p=await pageFor(t);await p.evaluate(()=>window.showDriven());
  await paste(p);await p.evaluate(()=>window.hold=true);
  await p.getByRole('button',{name:'send',exact:true}).click();
  await p.waitForFunction(()=>window.calls.length===1);
  await reload(p,'Driven');
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===1);
  assert.match(await p.locator('textarea').inputValue(),/Image #1/);
});
for(const mode of ['Queue'])test(`${mode} messages keep more than four images across additions`,async t=>{
  const p=await pageFor(t);await p.evaluate(mode=>window[`show${mode}`](),mode);
  await paste(p,9);
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===9);
  await paste(p,2);
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===11);
  await p.getByRole('button',{name:mode==='Queue'?'Save':'send',exact:true}).click();
  await p.waitForFunction(mode=>mode==='Queue'?!!window.saved:window.calls.length===1,mode);
  assert.equal(await p.evaluate(mode=>mode==='Queue'?window.saved.attachments.length:window.calls[0].params.attachments.length,mode),11);
});
test('native Claude paste prepares a preview and sends image bytes to the thread host',async t=>{
  const p=await pageFor(t);await paste(p);
  await p.getByRole('button',{name:'send',exact:true}).click();
  await p.waitForFunction(()=>window.calls.length===1);
  const call=await p.evaluate(()=>window.calls[0]);assert.equal(call.env,'laptop');
  assert.equal(call.params.attachments.length,1);assert.equal(call.params.attachments[0].mime,'image/jpeg');
  assert.ok(Buffer.from(call.params.attachments[0].data,'base64').length>100);
  await p.waitForFunction(()=>!document.querySelector('.attach-preview'));
});
test('clipboard file items work when the clipboard file list is empty, without duplicating normal files',async t=>{
  const p=await pageFor(t);const counts=await p.evaluate(()=>{
    const file=new File(['x'],'s.png',{type:'image/png'});const items=[{kind:'file',getAsFile:()=>file}];
    return [window.pastedFiles({files:[],items}).length,window.pastedFiles({files:[file],items}).length];
  });assert.deepEqual(counts,[1,1]);
  // Copied cells come with a picture of themselves; a copied file comes with its name or path.
  const kept=await p.evaluate(()=>{
    const cells=new File(['x'],'image.png',{type:'image/png'});const doc=new File(['x'],'my plan.pdf',{type:'application/pdf'});
    const from=(file,text)=>window.pastedFiles({files:[file],items:[],getData:()=>text}).length;
    return [from(cells,'Name\tTotal\nAlice\t42'),from(cells,''),from(doc,'my plan.pdf'),from(doc,'/home/me/my plan.pdf'),from(doc,'file:///home/me/my%20plan.pdf')];
  });assert.deepEqual(kept,[0,1,1,1,1]);
});
for(const mode of ['Driven'])test(`${mode} documents dropped anywhere on the chat become file chips and send as they are`,async t=>{
  const p=await pageFor(t);if(mode==='Driven')await p.evaluate(()=>window.showDriven());
  await p.evaluate(()=>document.getElementById('root').classList.add('main'));
  await paste(p);
  // Dropped on the chat, not the box: it still lands in the box.
  await p.evaluate(()=>{
    const dt=new DataTransfer();dt.items.add(new File(['%PDF-1.4 notes'],'notes.pdf',{type:'application/pdf'}));
    const target=document.querySelector('#root > *');
    target.dispatchEvent(new DragEvent('dragover',{dataTransfer:dt,bubbles:true,cancelable:true}));
    target.dispatchEvent(new DragEvent('drop',{dataTransfer:dt,bubbles:true,cancelable:true}));
  });
  await p.locator('.attach-preview.file').waitFor();
  assert.match(await p.locator('textarea').inputValue(),/\[Image #1\] \[File: notes\.pdf\]/);
  // A second picture is still Image #2: files do not take picture numbers.
  await paste(p);
  await p.waitForFunction(()=>document.querySelector('textarea').value.includes('[Image #2]'));
  await p.getByRole('button',{name:'Remove Image #1',exact:true}).click();
  await p.waitForFunction(()=>document.querySelectorAll('.attach-preview').length===2);
  assert.match(await p.locator('textarea').inputValue(),/^\[File: notes\.pdf\] \[Image #1\]/);
  await p.getByRole('button',{name:'send',exact:true}).click();
  await p.waitForFunction(()=>window.calls.length===1);
  const sent=await p.evaluate(()=>window.calls[0].params.attachments);
  assert.deepEqual(sent.map(a=>a.mime),['application/pdf','image/jpeg']);
  assert.equal(Buffer.from(sent[0].data,'base64').toString(),'%PDF-1.4 notes');
});
test('a waiting edit cannot save while its pasted image is still loading', async t => {
  const p = await pageFor(t); await p.evaluate(() => window.showQueue());
  await p.getByRole('button', { name: 'Save', exact: true }).waitFor();
  await p.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 32;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const decode = window.createImageBitmap.bind(window);
    window.createImageBitmap = (...args) => new Promise(resolve => { window.releaseImage = () => resolve(decode(...args)); });
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'queued.png', { type: 'image/png' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    document.querySelector('form').requestSubmit();
  });
  await p.getByRole('status').filter({ hasText: 'Preparing images' }).waitFor();
  assert.equal(await p.getByRole('button', { name: 'Save', exact: true }).isDisabled(), true);
  assert.equal(await p.evaluate(() => window.saved), undefined, 'even a same-event submit must wait');
  await p.evaluate(() => window.releaseImage());
  await p.locator('.attach-preview img').waitFor();
  await p.getByRole('button', { name: 'Save', exact: true }).click();
  await p.waitForFunction(() => !!window.saved);
  assert.equal(await p.evaluate(() => window.saved.attachments.length), 1);
  assert.match(await p.evaluate(() => window.saved.text), /Image #1/);
});
