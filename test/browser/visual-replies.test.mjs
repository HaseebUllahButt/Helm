import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { chromium } from '@playwright/test';
import { build } from 'esbuild';

process.env.HELM_DIR = mkdtempSync(join(tmpdir(), 'helm-visual-browser-'));
for (const [key, name] of Object.entries({ HELM_DB: 'test.db', HELM_SSH_DIR: 'ssh', HELM_TERMINALS_SOCKET: 'term.sock', HELM_PROCS_SOCKET: 'proc.sock', HELM_NATIVE_SOCKET: 'native.sock' })) process.env[key] = join(process.env.HELM_DIR, name);
const { validateVisual } = await import('../../packages/connect/src/visual.js');
const { SECURITY_HEADERS } = await import('../../apps/relay/src/http.js');
const { VISUAL_FRAME_HEADERS } = await import('../../apps/relay/src/visual-frame.js');
const { visualHostDocument } = await import('@helm/protocol/visual');
let browser, script, css;
const source = validateVisual({ renderId: '0'.repeat(24), html: `<style>main{padding:20px}h1{font-size:24px}input{max-width:100%}</style><main><h1>Desk clamp clearance</h1><label>Desk thickness <input type="range" min="10" max="80" value="25"></label><output>25 mm</output><p id="guard"></p><a href="https://example.com/clearance">Reference</a><script>const slider=document.querySelector('input'),out=document.querySelector('output');slider.oninput=()=>out.textContent=slider.value+' mm';try{parent.document.body.dataset.compromised='yes'}catch{document.querySelector('#guard').textContent='Isolated'};try{localStorage.setItem('compromised','yes')}catch{};</script></main>` }).html;
before(async () => {
  css = (await readFile('apps/web/src/styles.css', 'utf8')).replace(/^@import[^;]+;/gm, '');
  const bundle = await build({ stdin: { contents: `
    import React from 'react'; import {createRoot} from 'react-dom/client';
    import {Transcript} from './apps/web/src/session/Transcript';
    const root=createRoot(document.getElementById('root'));
    const read=async ref=>{if(window.failRead)throw Error('Machine offline');return {html:window.visualHtml||${JSON.stringify(source)}}};
    window.render=(ref='ref')=>root.render(<Transcript status="idle" loaded readVisual={read} turns={[{id:'local-visual-1',local:true,text:'',at:1,done:{status:'ok'},items:[{id:'visual-1',kind:'visual',text:'',status:'ok',startedAt:1,visual:{ref,title:'Desk clamp clearance',height:420,bytes:1000}}]}]}/>);
    // A chat of plain turns with one page at \`at\`. The page waits for window.sendPage().
    const slow=ref=>new Promise(done=>{document.body.dataset.asked='1';window.sendPage=()=>done({html:window.visualHtml})});
    window.renderChat=(count,at,ref)=>root.render(<Transcript key={ref+Math.random()} status="idle" loaded readVisual={slow} turns={Array.from({length:count},(_,i)=>({id:'t'+i,text:'Question '+i,at:i,done:{status:'ok'},items:[i===at
      ? {id:'v'+i,kind:'visual',text:'',status:'ok',startedAt:i,visual:{ref,title:'Sample',height:420,bytes:1000}}
      : {id:'a'+i,kind:'text',status:'ok',startedAt:i,text:'Answer '+i+'. '+'Some readable words. '.repeat(30)}]}))}/>);
    window.render();
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, write: false, format: 'iife', minify: true, jsx: 'automatic' });
  script = bundle.outputFiles[0].text;
  browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}) });
});
after(async () => { await browser?.close(); rmSync(process.env.HELM_DIR, { recursive: true, force: true }); });
async function open(t) {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  page.on('pageerror', error => t.diagnostic(error.message));
  await page.route('http://helm.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/helm/visual-frame') return route.fulfill({ headers: VISUAL_FRAME_HEADERS, body: visualHostDocument() });
    if (path === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', headers: SECURITY_HEADERS, body: script });
    if (path === '/fixture.css') return route.fulfill({ contentType: 'text/css', headers: SECURITY_HEADERS, body: css });
    return route.fulfill({ headers: { ...SECURITY_HEADERS, 'content-type': 'text/html' }, body: '<link rel="stylesheet" href="/fixture.css"><div id="root" style="height:100vh;display:flex;flex-direction:column"></div>' });
  });
  await page.goto('http://helm.test/');
  await page.addScriptTag({ url: '/fixture.js' });
  try { await page.frameLocator('.visual-frame').getByText('Isolated').waitFor({ timeout: 5000 }); }
  catch (error) { t.diagnostic(await page.locator('#root').innerText()); throw error; }
  return page;
}

test('a finished chat shows its interactive page on a phone, sandboxed and outside folded tool steps', async t => {
  const page = await open(t);
  assert.equal(await page.locator('.working').count(), 0);
  assert.equal(await page.locator('.steps').count(), 0);
  assert.equal(await page.locator('.visual-frame').getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await page.evaluate(() => document.body.dataset.compromised), undefined);
  assert.equal(await page.evaluate(() => localStorage.getItem('compromised')), null);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const frame = page.frameLocator('.visual-frame');
  await frame.locator('input').fill('40');
  assert.equal(await frame.locator('output').innerText(), '40 mm');
  await page.evaluate(() => { document.documentElement.dataset.theme = 'light'; });
  await frame.locator('html[data-theme="light"]').waitFor();
  assert.equal(await frame.locator('output').innerText(), '40 mm', 'theme changes preserve interaction state');
  if (process.env.HELM_TEST_SCREENSHOT_DIR) await page.screenshot({ path: join(process.env.HELM_TEST_SCREENSHOT_DIR, 'visual-mobile.png') });
  const popup = page.waitForEvent('popup');
  await frame.getByText('Reference').click();
  const tab = await popup; t.after(() => tab.close());
  assert.equal(tab.url().startsWith('https://example.com/'), true);
});

test('an offline read has an explicit retry; forged resize messages cannot control the frame', async t => {
  const page = await open(t);
  const height = await page.locator('.visual-frame').evaluate(el => el.offsetHeight);
  await page.evaluate(() => window.postMessage({ type: 'helm.visual', height: 1200 }, '*'));
  assert.equal(await page.locator('.visual-frame').evaluate(el => el.offsetHeight), height);
  await page.reload();
  await page.evaluate(() => { window.failRead = true; });
  await page.addScriptTag({ url: '/fixture.js' });
  await page.getByRole('alert').getByText('This machine is not connected. Check the connection. Try again.').waitFor();
  await page.evaluate(() => { window.failRead = false; });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.frameLocator('.visual-frame').getByText('Isolated').waitFor();
});

test('snapshot policy blocks fetches and external scripts while allowing inline interaction', async t => {
  const page = await open(t);
  let requests = 0;
  await page.route('https://visual-test.invalid/**', route => { requests++; return route.abort(); });
  const html = validateVisual({ renderId: '2'.repeat(24), html: '<script src="https://visual-test.invalid/external.js"></script><script>fetch("https://visual-test.invalid/state").catch(()=>document.documentElement.dataset.blocked="yes")</script><button onclick="this.textContent=\'Works\'">Adjust</button>' }).html;
  await page.evaluate(html => { window.visualHtml = html; window.render('policy'); }, html);
  await page.frameLocator('.visual-frame').locator('html[data-blocked="yes"]').waitFor();
  await page.frameLocator('.visual-frame').getByText('Adjust').click();
  assert.equal(await page.frameLocator('.visual-frame').getByText('Works').count(), 1);
  assert.equal(requests, 0);
});

/** Where a turn sits on screen, before and after the page in the chat loads and settles. */
async function loadPage(page, { count = 12, at, ref, watch, scroll, last }) {
  await page.evaluate(([count, at, ref]) => { delete document.body.dataset.asked; window.renderChat(count, at, ref); }, [count, at, ref]);
  await page.locator('.visual-placeholder').waitFor({ state: 'attached' });
  const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  await page.evaluate(scroll);
  await page.locator('body[data-asked]').waitFor({ timeout: 5000 });
  await settle();
  const top = () => page.locator(`.turn.user[data-turn-id="${watch}"]`).evaluate(el => el.getBoundingClientRect().top);
  const height = () => page.locator('.visual-reply').evaluate(el => el.offsetHeight);
  const before = { top: await top(), height: await height() };
  await page.evaluate(() => window.sendPage());
  await page.frameLocator('.visual-frame').locator('html[data-done]').waitFor({ state: 'attached' });
  await page.locator(`.visual-frame[style*="height: ${last}px"]`).waitFor({ state: 'attached' });
  await settle();
  return { moved: Math.round(await top() - before.top), grew: await height() - before.height };
}

// The page is taller or shorter than the space kept for it, and grows again
// when its own picture arrives late.
for (const [name, first, last] of [['taller', 600, 830], ['shorter', 300, 150]]) test(`the words a reader looks at stay in place when a ${name} page loads`, async t => {
  const page = await open(t);
  await page.evaluate(([first, last]) => {
    window.visualHtml = `<!doctype html><html><head></head><body><div style="height:${first}px"></div><script>setTimeout(()=>{document.querySelector('div').style.height='${last}px';document.documentElement.dataset.done='1'},100)</script></body></html>`;
  }, [first, last]);
  const end = () => { const el = document.querySelector('.chat'); el.scrollTop = el.scrollHeight; };
  // Only the last 40 px of the page show, above the words.
  const past = () => { const el = document.querySelector('.chat'); el.scrollTop += document.querySelector('.visual-reply').getBoundingClientRect().bottom - el.getBoundingClientRect().top - 40; };
  const results = {
    'at the latest message': await loadPage(page, { at: 10, ref: `${name}-end`, watch: 't11', scroll: end, last }),
    'scrolled up, page above': await loadPage(page, { at: 5, ref: `${name}-above`, watch: 't7', scroll: past, last }),
    'scrolled up in a long chat': await loadPage(page, { count: 40, at: 37, ref: `${name}-long`, watch: 't39', scroll: past, last }),
  };
  t.diagnostic(JSON.stringify(results));
  for (const [where, { moved }] of Object.entries(results)) assert.ok(Math.abs(moved) <= 1, `${where}: moved ${moved} px`);
  // The second time, the device knows the height: the space is right at once.
  const again = await loadPage(page, { at: 5, ref: `${name}-above`, watch: 't7', scroll: past, last });
  assert.deepEqual(again, { moved: 0, grew: 0 });
});

test('a page loads before the reader reaches it', async t => {
  const page = await open(t);
  await page.evaluate(() => window.renderChat(12, 5, 'ahead'));
  await page.locator('.visual-placeholder').waitFor({ state: 'attached' });
  await page.evaluate(() => { const el = document.querySelector('.chat'); el.scrollTop += document.querySelector('.visual-reply').getBoundingClientRect().bottom - el.getBoundingClientRect().top + 500; });
  await page.locator('body[data-asked]').waitFor({ timeout: 5000 });
});

test('a page script that sends keys itself cannot answer approvals; a real key press still reaches Helm', async t => {
  const hostile = validateVisual({ renderId: '1'.repeat(24), html: `<main><p id="state">Hostile ready</p><script>
    const token=/"token":"([^"]+)"/.exec(document.head.querySelector('script').textContent)[1];
    const send=key=>parent.postMessage({type:'helm.visual',token,key},'*');
    setInterval(()=>{send({key:'Enter',code:'Enter',ctrlKey:true});send({key:'1',code:'Digit1',ctrlKey:true,altKey:true});send({key:'k',code:'KeyK',ctrlKey:true});},20);
  </script></main>` }).html;
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  t.after(() => page.close());
  await page.route('http://helm.test/**', route => {
    const path = new URL(route.request().url()).pathname;
    if (path === '/helm/visual-frame') return route.fulfill({ headers: VISUAL_FRAME_HEADERS, body: visualHostDocument() });
    if (path === '/fixture.js') return route.fulfill({ contentType: 'text/javascript', headers: SECURITY_HEADERS, body: script });
    if (path === '/fixture.css') return route.fulfill({ contentType: 'text/css', headers: SECURITY_HEADERS, body: css });
    return route.fulfill({ headers: { ...SECURITY_HEADERS, 'content-type': 'text/html' }, body: '<link rel="stylesheet" href="/fixture.css"><div id="root" style="height:100vh;display:flex;flex-direction:column"></div>' });
  });
  await page.goto('http://helm.test/');
  await page.evaluate(html => {
    window.visualHtml = html; window.sent = [];
    addEventListener('keydown', e => { if (e.target.tagName === 'IFRAME') window.sent.push(e.code); }, true);
  }, hostile);
  await page.addScriptTag({ url: '/fixture.js' });
  const frame = page.frameLocator('.visual-frame');
  await frame.getByText('Hostile ready').waitFor();
    // The page sends keys every 20 ms while the owner works elsewhere in Helm.
  await page.waitForFunction(() => (window.ticks = (window.ticks ?? 0) + 1) > 15, null, { polling: 20 });
  assert.deepEqual(await page.evaluate(() => window.sent), [], 'no key counts while the page does not have the keyboard');

  // A real Ctrl+K in the page still reaches Helm; Enter and digits never do.
  await frame.locator('#state').click();
  await page.keyboard.press('Control+k');
  await page.waitForFunction(() => window.sent.includes('KeyK'));
  const sent = await page.evaluate(() => window.sent);
  assert.equal(sent.some(code => code === 'Enter' || code.startsWith('Digit')), false);
});
