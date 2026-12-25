import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';
process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-canvas-browser-'));
process.env.HELM_DB = join(process.env.HELM_DIR, 'test.db');
const { SECURITY_HEADERS } = await import('../../apps/relay/src/http.js');
import { VISUAL_FRAME_HEADERS } from '../../apps/relay/src/visual-frame.js';
import { visualHostDocument } from '@helm/protocol/visual';

// A real chat screen with a fake machine: the canvas is driven through the
// chat's `canvas` record exactly as the machine sends it.
let browser, script, css;
before(async () => {
  const bundle = await build({ stdin: { contents: `
    import React, {useState} from 'react';
    import {createRoot} from 'react-dom/client';
    import {DrivenSession} from './apps/web/src/session/DrivenSession';
    const env={id:'canvas-test',name:'Laptop',online:true,info:{}};
    const base={cwd:'/project',engine:'claude',profileId:'claude',driver:'claude',status:'idle'};
    window.chats={a:{...base,id:'a',title:'Chat A'},b:{...base,id:'b',title:'Chat B'}};
    const page=(text)=>'<main><h1>'+text+'</h1><script>document.body.dataset.ran="yes"</script></main>';
    const pages={inline:page('Inline chart'),board:page('Agent board')};
    const visual=(ref,title,extra)=>({ref,title,height:300,bytes:100,...extra});
    window.visual=visual;
    window.note={text:'# Plan\\n\\nShip the canvas.',hash:'h1'};
    window.writes=[];
    const events=[
      {seq:1,at:1,type:'turn.start',turnId:'t1',text:'Draw it'},
      {seq:2,at:2,type:'item.start',turnId:'t1',id:'visual-1',kind:'visual',visual:visual('inline','Inline chart')},
      {seq:3,at:3,type:'item.done',turnId:'t1',id:'visual-1',status:'ok'},
      {seq:4,at:4,type:'item.start',turnId:'t1',id:'visual-2',kind:'visual',visual:visual('live','Live site',{placement:'canvas',url:'http://live.test/'})},
      {seq:5,at:5,type:'item.done',turnId:'t1',id:'visual-2',status:'ok'},
      {seq:6,at:6,type:'turn.done',turnId:'t1',status:'ok'},
    ];
    const client={pendingActions:()=>[],resumeActions:async()=>[],on:()=>()=>{},subscribe:()=>{},rpc:async(_env,method,params)=>{
      if(method==='session.visual')return {html:pages[params.ref]};
      if(method==='session.events')return {session:window.chats[params.id],events:params.since||params.id!=='a'?[]:events,pending:[],last:params.id==='a'?6:0};
      if(method==='session.watch')return {last:0};
      if(method==='model.list')return {models:[],modes:[]};
      if(method==='git.files')return {root:'/project',start:'',files:['notes/plan.md'],secret:[],truncated:false};
      if(method==='git.file')return params.since===window.note.hash?{path:params.path,same:true}:{path:params.path,...window.note};
      if(method==='git.write'){
        window.writes.push(params);
        await window.holdWrites;
        if(params.base!==window.note.hash)return {path:params.path,conflict:true};
        window.note={text:params.text,hash:'h'+(window.writes.length+1)};
        return {path:params.path,hash:window.note.hash};
      }
      return {ok:true};
    }};
    function Chat(){
      const [session,setSession]=useState(window.chats.a);
      window.show=(id,patch)=>{window.chats[id]={...window.chats[id],...patch};setSession(window.chats[id]);};
      return <DrivenSession key={session.id} client={client} env={env} session={session} onSession={()=>{}} onBack={()=>{}} onClosed={()=>{}} onArchived={()=>{}}/>;
    }
    createRoot(document.getElementById('root')).render(<Chat/>);
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'iife', jsx: 'automatic' });
  script = bundle.outputFiles[0].text;
  css = (await readFile('apps/web/src/styles.css', 'utf8')).replace(/^@import[^;]+;/gm, '') + await readFile('apps/web/src/session/side-dock.css', 'utf8');
  browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}) });
});
after(async () => { await browser?.close(); rmSync(process.env.HELM_DIR, { recursive: true, force: true }); });

async function open(t, width) {
  const page = await browser.newPage({ viewport: { width, height: 844 } });
  t.after(() => page.close());
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => t.diagnostic(error.stack));
  await page.route('http://live.test/**', route => route.fulfill({ contentType: 'text/html', body: '<h1>Live site</h1><script>try{parent.document.title="owned"}catch{document.body.dataset.isolated="yes"};localStorage.setItem("live-storage","works");document.body.dataset.storage=localStorage.getItem("live-storage")</script>' }));
  await page.route('http://helm.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/helm/visual-frame') return route.fulfill({ headers: VISUAL_FRAME_HEADERS, body: visualHostDocument() });
    if (path === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', headers: SECURITY_HEADERS, body: script });
    if (path === '/fixture.css') return route.fulfill({ contentType: 'text/css', headers: SECURITY_HEADERS, body: css });
    return route.fulfill({ headers: { ...SECURITY_HEADERS, 'content-type': 'text/html' }, body: '<meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="/fixture.css"><section class="main showing" id="root" style="height:100vh"></section>' });
  });
  await page.goto('http://helm.test/');
  await page.addScriptTag({ url: '/fixture.js' });
  await page.getByRole('button', { name: 'Open Inline chart in canvas' }).waitFor();
  return page;
}

const canvas = page => page.getByRole('complementary', { name: 'Canvas' });
const request = (page, id, canvasRecord, patch = {}) => page.evaluate(([id, canvasRecord, patch]) => window.show(id, { canvas: canvasRecord, ...patch }), [id, canvasRecord, patch]);
const agentBoard = { requestId: 'r1', visual: { ref: 'board', title: 'Agent board', height: 300, bytes: 100, placement: 'canvas' } };

test('canvas pages stay sealed: saved pages run sandboxed, live sites cannot reach Helm', async t => {
  const page = await open(t, 1280);
  await page.getByRole('button', { name: 'Open Inline chart in canvas' }).click();
  const frame = canvas(page).locator('iframe.visual-frame');
  await page.frameLocator('.canvas iframe.visual-frame').locator('body[data-ran="yes"] h1', { hasText: 'Inline chart' }).waitFor();
  assert.equal(await frame.getAttribute('sandbox'), 'allow-scripts', 'the saved page keeps its sealed frame');
  assert.equal(await page.locator('.messages iframe.visual-frame, .visual-reply iframe.visual-frame').count(), 0, 'the page is not shown twice');
  // A live page is a card in the chat, never a running site inline.
  const card = page.locator('.visual-link');
  assert.equal(await card.locator('iframe').count(), 0);
  await card.getByRole('button', { name: 'Open in canvas' }).click();
  const live = canvas(page).locator('iframe.canvas-live');
  assert.equal(await live.getAttribute('sandbox'), 'allow-scripts allow-forms allow-popups allow-same-origin');
  assert.equal(await live.getAttribute('src'), 'http://live.test/');
  await page.frameLocator('.canvas-live').locator('body[data-isolated="yes"]').waitFor();
  assert.notEqual(await page.title(), 'owned');
  assert.equal(await page.frameLocator('.canvas-live').locator('body').getAttribute('data-storage'), 'works');
  assert.equal(await page.evaluate(() => localStorage.getItem('live-storage')), null, 'the live site cannot write Helm storage');
  // Helm's own address is never framed as a live site.
  await request(page, 'a', { requestId: 'same-origin', visual: { ...agentBoard.visual, url: 'http://helm.test/' } });
  await canvas(page).getByText('Open this Helm address in a new tab.').waitFor();
  assert.equal(await canvas(page).locator('iframe').count(), 0);
});

/** Opens the note in the canvas with the cursor at the end of the paragraph that has these words. */
async function openNote(page, text, words) {
  await page.evaluate(text => { window.note = { text, hash: 'h1' }; }, text);
  await page.getByRole('button', { name: 'Canvas', exact: true }).click();
  await canvas(page).getByText('plan.md').click();
  await canvas(page).locator('.ProseMirror p', { hasText: words }).click();
  await page.keyboard.press('End');
}

test('one typed word in a Markdown note changes nothing else in the file', async t => {
  const page = await open(t, 1280);
  // A header, a link list, odd marks and mixed line ends: the editor's own writer would change each of them.
  const note = '---\nname: deploy\ntags: [a, b]\n---\n\n# Deploy\n\nRead [the guide][g] first.\n\n2 * 3 * 4 = 24\n\n'
    + '1) build\r\n2) send\r\n\n* one\n    * two\n\n| a   | b |\n|-----|---|\n| 1   | 2 |\n\nLast * line\n\n[g]: https://example.com/guide\n';
  await openNote(page, note, 'Last');
  await page.keyboard.type(' NEW');
  await page.waitForFunction(() => window.writes.some(w => w.text.includes('NEW')));
  assert.equal(await page.evaluate(() => window.writes.at(-1).text), note.replace('Last * line', 'Last * line NEW'));
  // The header has its own box, and stays a header.
  await canvas(page).getByLabel('Header of plan.md').fill('---\nname: ship\n---');
  await page.waitForFunction(() => window.writes.at(-1).text.startsWith('---\nname: ship\n---\n\n# Deploy\n'));
});

test('words typed during a save are saved after the canvas closes', async t => {
  const page = await open(t, 1280);
  await openNote(page, 'Start\n', 'Start');
  await page.evaluate(() => { window.holdWrites = new Promise(done => { window.letWrites = done; }); });
  await page.keyboard.type(' FIRST');
  await page.waitForFunction(() => window.writes.length === 1);
  await page.keyboard.type(' LAST');
  await canvas(page).getByRole('button', { name: 'Close canvas' }).click();
  await page.evaluate(() => window.letWrites());
  await page.waitForFunction(() => window.note.text === 'Start FIRST LAST\n');
  assert.equal(await page.evaluate(() => window.writes.length), 2);
});
