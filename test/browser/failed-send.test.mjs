import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { chromium } from '@playwright/test';
import { appScript } from './app-script.mjs';

// A send can take over a minute to fail. If the owner has typed since, the
// failed words cannot go back into the composer, so they wait on a card.
let browser, script;
before(async () => {
  script = await appScript({
    stdin: { contents: `
      import React from 'react'; import { createRoot } from 'react-dom/client';
      import { DrivenSession } from './apps/web/src/session/DrivenSession';
      window.sends=[]; window.answers=[]; window.deliveryIds=[]; window.savedActions=[];
      const listeners=new Set();
      window.changeDelivery=(on)=>listeners.forEach(fn=>fn('laptop','session.delivery-setting',{on}));
      window.checkDelivery=(checking)=>{window.savedActions=checking?[{env:'laptop',params:{id:'failed-send-test'}}]:[];listeners.forEach(fn=>fn('laptop','delivery',{}));};
      window.emitTurn=(turn,received=false)=>listeners.forEach(fn=>fn('laptop','session.event',{id:'failed-send-test',events:[
        {seq:1,at:Date.now(),type:'turn.start',turnId:'local-confirmed',queued:true,...turn},
        ...(received?[{seq:2,at:Date.now(),type:'turn.receipt',turnId:'local-confirmed',messageId:turn.messageId}]:[]),
        ...(turn.failed?[{seq:received?3:2,at:Date.now(),type:'turn.done',turnId:'local-confirmed',status:'error',error:'The send failed.'}]:[]),
      ]}));
      const client={pendingActions:()=>window.savedActions,resumeActions:async()=>[],input:(env,params,_timeout,messageId)=>{window.deliveryIds.push(messageId);return client.rpc(env,'session.input',params);},on:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},subscribe:()=>()=>{},rpc:async(env,method,params)=>{
        if(method==='session.messages')return {messages:[],status:'idle'};
        if(method==='session.events')return {events:[],pending:[],last:0,session:{status:'idle'}};
        if(method==='model.list')return {models:[],default:null};
        if(method==='session.delivery-setting')return {on:false};
        if(method==='session.list')return {sessions:[{id:'other',title:'Other',driver:'codex'}]};
        if(method==='session.input'){
          window.sends.push(params);
          return new Promise((resolve,reject)=>window.answers.push({resolve,reject}));
        }
        return {ok:true,pending:[]};
      }};
      client.retryDraftInput=(env,params,messageId)=>client.input(env,params,undefined,messageId);
      client.retryHistoryInput=client.retryDraftInput;
      createRoot(document.getElementById('root')).render(<DrivenSession client={client} env={{id:'laptop',name:'Laptop',online:true}}
        session={{id:'failed-send-test',engine:'codex',driver:'codex',status:'idle',cwd:'/project',title:'Codex',launchNotice:'Using the backup account.'}}
        onBack={()=>{}} onClosed={()=>{}} onArchived={()=>{}} onSession={()=>{}} />);
    `, resolveDir: process.cwd(), loader: 'tsx' },
  });
  browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}) });
});
after(async () => browser?.close());

test('an open chat follows delivery setting changes without a reload', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.route('http://helm.test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://helm.test/'); await script(page);
  await page.locator('textarea').waitFor();
  const notice = page.getByText('Using the backup account.');
  await page.evaluate(() => window.changeDelivery(true));
  await notice.waitFor();
  await page.evaluate(() => window.changeDelivery(false));
  await notice.waitFor({ state: 'detached' });
});

for (const identified of [false, true]) test(`Send again keeps references with delivery OFF (saved number: ${identified})`, async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  await p.locator('textarea').waitFor();
  await p.evaluate(identified => window.emitTurn({ text: 'Use the other chat', references: ['other'], failed: true, queued: false,
    ...(identified ? { messageId: 'a'.repeat(32) } : {}) }), identified);
  await p.getByRole('button', { name: 'Send again' }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  assert.deepEqual(await p.evaluate(() => window.sends[0].references), ['other']);
  await p.evaluate(() => window.answers[0].resolve({ ok: true }));
});

test('a sent message shows at once, keeps its row when the machine answers, and goes when the send fails', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  page.setDefaultTimeout(5000);
  await page.route('http://helm.test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://helm.test/'); await script(page);
  const box = page.locator('textarea'), sent = page.locator('.chat .turn.user');
  await box.fill('first words'); await box.press('Enter');
  await sent.getByText('first words').waitFor();
  await sent.evaluate(row => { row.dataset.same = 'yes'; });
  assert.equal(await box.inputValue(), '');
  await page.evaluate(() => { window.emitTurn({ text: 'first words', queued: false, messageId: window.deliveryIds[0] }); window.answers[0].resolve({ ok: true }); });
  await page.waitForFunction(() => document.querySelectorAll('[data-turn="local-confirmed"], .turn.user').length > 0);
  await page.waitForTimeout(0);
  assert.equal(await sent.count(), 1);
  assert.equal(await sent.getAttribute('data-same'), 'yes');
  await page.evaluate(() => window.emitTurn({ seq: 3, turnId: 'local-confirmed', text: 'first words', queued: false, messageId: window.deliveryIds[0], failed: true }));
  await box.fill('refused words'); await box.press('Enter');
  await sent.getByText('refused words').waitFor();
  await page.evaluate(() => window.answers[1].reject(Object.assign(new Error('No room.'), { deliveryRejected: true, code: 'delivery_failed' })));
  await sent.getByText('refused words').waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'refused words');
});

test('Send again still checks a numbered receipt after the setting is OFF', async t => {
  const page = await browser.newPage(); t.after(() => page.close());
  await page.route('http://helm.test/**', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://helm.test/'); await script(page);
  await page.locator('textarea').waitFor();
  await page.evaluate(() => window.emitTurn({ text: 'This message already ran', messageId: 'a'.repeat(32), failed: true, queued: false }, true));
  await page.getByRole('button', { name: 'Send again' }).click();
  await page.getByRole('button', { name: 'Check message' }).waitFor();
  assert.equal(await page.evaluate(() => window.sends.length), 0);
});

test('a failed send after the owner typed on is kept on a card, retried as sent, and cleared', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  await box.fill('first message');
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await box.fill('typed while waiting');
  await p.evaluate(() => window.answers[0].reject(new Error('machine did not answer')));

  const card = p.locator('.failed-send');
  await card.waitFor();
  assert.match(await card.innerText(), /Send not confirmed/);
  assert.match(await card.innerText(), /first message/);
  assert.match(await card.innerText(), /Machine did not answer/);
  assert.equal(await box.inputValue(), 'typed while waiting', 'the newer draft is left alone');

  // Retry sends the kept words, not the composer's; a double tap sends once.
  const retry = card.getByRole('button', { name: 'Retry send' });
  await retry.evaluate(button => { button.click(); button.click(); });
  await p.waitForFunction(() => window.sends.length === 2);
  assert.deepEqual(await p.evaluate(() => window.sends[1]),
    { id: 'failed-send-test', data: 'first message', references: [], attachments: [] });
  await p.evaluate(() => window.answers[1].reject(new Error('still nothing')));
  await p.locator('.failed-send', { hasText: 'Still nothing' }).waitFor();
  assert.equal(await p.evaluate(() => window.sends.length), 2);

  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 3);
  assert.equal(await p.evaluate(() => new Set(window.deliveryIds).size), 1, 'all retries retain the first message identity');
  await p.evaluate(() => window.answers[2].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'typed while waiting');

  // Dismiss lets a kept message go.
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 4);
  await box.fill('another draft');
  await p.evaluate(() => window.answers[3].reject(new Error('lost')));
  await card.getByRole('button', { name: 'Dismiss' }).click();
  await card.waitFor({ state: 'detached' });
  assert.equal(await p.evaluate(() => window.sends.length), 4);
});

test('an unconfirmed timeout keeps the draft and offers a safe retry with the same ID', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  await box.fill('only message');
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('session.deliver timed out; message 63d6b99d80dbbf70b29db7d320c8d800 is still unconfirmed - retry with the same delivery ID'), { code: 'timeout' })));
  await p.waitForFunction(() => document.querySelector('textarea').value === 'only message');
  const card = p.locator('.failed-send');
  assert.match(await card.innerText(), /did not get a reply in time/);
  assert.doesNotMatch(await p.locator('body').innerText(), /session\.deliver|63d6b99d|delivery ID/);
  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  assert.equal(await p.evaluate(() => new Set(window.deliveryIds).size), 1);
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), '');
});

test('draft retry keeps the message number even after a refusal before any write', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  const send = () => p.getByRole('button', { name: 'send', exact: true }).click();
  await box.fill('repeat these words'); await send();
  await p.waitForFunction(() => window.sends.length === 1);
  const firstNumber = await p.evaluate(() => window.deliveryIds[0]);
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('provider rejected it before launch'), { code: 'provider_busy', safeToRetry: true, noWrite: true })));
  await p.waitForFunction(() => document.querySelector('textarea').value === 'repeat these words');
  await p.reload(); await script(p);
  assert.equal(await box.inputValue(), 'repeat these words');
  await send(); await p.waitForFunction(() => window.sends.length === 1);
  assert.equal(await p.evaluate(() => window.deliveryIds[0]), firstNumber, 'the restored draft has the same message number');
  await box.fill('a newer draft');
  await p.evaluate(() => window.answers[0].reject(new Error('unknown result')));
  const card = p.locator('.failed-send'); await card.waitFor();
  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  assert.equal(...await p.evaluate(() => window.deliveryIds.slice(0, 2)), 'an uncertain retry retains its ID');
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
  await box.fill('repeat these words'); await send();
  await p.waitForFunction(() => window.sends.length === 3);
  assert.notEqual(...await p.evaluate(() => [window.deliveryIds[1], window.deliveryIds[2]]), 'a later intentional repeat is a new message');
  await p.evaluate(() => window.answers[2].resolve({ ok: true }));
});

test('retry keeps original attachments and leaves a newer draft in place', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  await box.waitFor();
  await p.waitForFunction(() => !document.querySelector('[data-preparing]'));
  await p.evaluate(() => {
    const dt = new DataTransfer();
    dt.items.add(new File(['original document'], 'original.txt', { type: 'text/plain' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await p.locator('.attach-preview').waitFor();
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await box.fill('a newer draft');
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('not connected'), { code: 'offline' })));
  const card = p.locator('.failed-send');
  await card.waitFor();
  assert.match(await card.innerText(), /Laptop is not connected/);
  await p.getByRole('button', { name: /Remove .*original.txt/ }).click();
  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  assert.deepEqual(await p.evaluate(() => window.sends[1].attachments), await p.evaluate(() => window.sends[0].attachments));
  assert.equal(await p.evaluate(() => new Set(window.deliveryIds).size), 1);
  await box.fill('typed during retry');
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), 'typed during retry');
});

test('retry keeps a replacement file and its caption in the draft', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  p.setDefaultTimeout(5000);
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  await box.waitFor();
  await p.waitForFunction(() => !document.querySelector('[data-preparing]'));
  const pasteFile = data => p.evaluate(data => {
    const dt = new DataTransfer();
    dt.items.add(new File([data], 'same.txt', { type: 'text/plain' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  }, data);
  await box.fill('keep this caption');
  await pasteFile('original file');
  await p.locator('.attach-preview').waitFor();
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  const caption = await p.evaluate(() => window.sends[0].data);
  await p.evaluate(() => window.answers[0].reject(new Error('not connected')));
  await p.locator('.failed-send').waitFor();
  await p.getByRole('button', { name: /Remove .*same.txt/ }).click();
  await p.locator('.attach-preview').waitFor({ state: 'detached' });
  await box.focus();
  await box.press('Control+End');
  await pasteFile('replacement file');
  await p.locator('.attach-preview').waitFor();
  await p.waitForFunction(() => document.querySelector('textarea').value.endsWith('[File: same.txt] '));
  const replacementDraft = await box.inputValue();
  assert.equal(replacementDraft.trim(), caption);
  assert.equal(await p.locator('.attach-preview').count(), 1);
  await p.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await p.locator('.failed-send').waitFor({ state: 'detached' });
  assert.equal(await box.inputValue(), replacementDraft);
  assert.equal(await p.locator('.attach-preview').count(), 1);
  assert.deepEqual(await p.evaluate(() => window.sends[1].attachments), await p.evaluate(() => window.sends[0].attachments));
});

test('even a matching history receipt cannot clear a failed send', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  await p.locator('textarea').fill('continue');
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('reply lost'), { code: 'timeout' })));
  const card = p.locator('.failed-send');
  await card.waitFor();
  await p.evaluate(() => window.emitTurn({ text: 'continue', messageId: window.deliveryIds[0] }, true));
  await p.locator('.queued-row').waitFor();
  assert.equal(await card.count(), 1);
  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  assert.equal(new Set(await p.evaluate(() => window.deliveryIds)).size, 1);
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
});

for (const identified of [true, false]) test(`another device's matching words cannot confirm a failed send (identified: ${identified})`, async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea');
  await box.fill('continue'); await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await box.fill('keep this newer draft');
  await p.evaluate(identified => window.emitTurn({ text: 'continue', ...(identified ? { messageId: 'b'.repeat(32) } : {}) }), identified);
  await p.locator('.queued-row').waitFor();
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('reply lost'), { code: 'timeout' })));
  const card = p.locator('.failed-send'); await card.waitFor();
  assert.equal(await box.inputValue(), 'keep this newer draft');
  await card.getByRole('button', { name: 'Retry send' }).click();
  await p.waitForFunction(() => window.sends.length === 2);
  assert.equal(...await p.evaluate(() => window.deliveryIds), 'the safe retry retains its identity');
  await p.evaluate(() => window.answers[1].resolve({ ok: true }));
  await card.waitFor({ state: 'detached' });
});

test('a matching history entry leaves the failed message and its image draft available', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  const box = p.locator('textarea'); await box.waitFor();
  await p.waitForFunction(() => !document.querySelector('[data-preparing]'));
  await p.evaluate(async () => {
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 32;
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    const dt = new DataTransfer(); dt.items.add(new File([blob], 'picture.png', { type: 'image/png' }));
    document.querySelector('textarea').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
  });
  await p.locator('.attach-preview').waitFor();
  await p.getByRole('button', { name: 'send', exact: true }).click();
  await p.waitForFunction(() => window.sends.length === 1);
  await p.evaluate(() => window.answers[0].reject(Object.assign(new Error('reply lost'), { code: 'timeout' })));
  await p.locator('.failed-send').waitFor(); await box.fill('keep this newer draft [Image #1]');
  await p.evaluate(() => window.emitTurn({ text: window.sends[0].data, messageId: window.deliveryIds[0], attachments: window.sends[0].attachments }, true));
  await p.locator('.queued-row').waitFor();
  assert.equal(await p.locator('.failed-send').count(), 1);
  assert.equal(await box.inputValue(), 'keep this newer draft [Image #1]');
});


test('the chat shows Checking delivery until the saved result is confirmed', async t => {
  const p = await browser.newPage(); t.after(() => p.close());
  await p.route('http://helm.test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await p.goto('http://helm.test/'); await script(p);
  await p.locator('textarea').waitFor();
  await p.evaluate(() => window.checkDelivery(true));
  await p.getByRole('status').filter({ hasText: 'Checking delivery' }).waitFor();
  await p.evaluate(() => window.checkDelivery(false));
  await p.getByText('Checking delivery…', { exact: true }).waitFor({ state: 'detached' });
});
