import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once, EventEmitter } from 'node:events';
import { runDotCommand } from '../packages/connect/src/dot-cli.js';
import { DotRelay } from '../packages/connect/src/dot-relay.js';
import { systemChromium } from '../packages/connect/src/browser-window.js';

// A copy of the parts of the Dot page that Helm uses. Dot answers in pieces.
const PAGE = `<div id="chat"><article class="message-row"><time datetime="2026-01-01"></time>Hello</article></div>
<div class="ProseMirror" aria-label="Message" contenteditable="true"></div><button aria-label="Send" aria-disabled="true">Send</button>
<script>
  window.sent = [];
  const box = document.querySelector('.ProseMirror'), button = document.querySelector('button'), chat = document.querySelector('#chat');
  const row = (self, text) => { const a = document.createElement('article'); a.className = 'message-row' + (self ? ' self' : '');
    if (!self) a.dataset.dotMessage = 'true'; a.innerHTML = '<time datetime="2026-01-02"></time><div class="message-bubble-content"></div>';
    a.lastChild.innerText = text; chat.append(a); return a.lastChild; };
  box.addEventListener('input', () => button.setAttribute('aria-disabled', String(!box.innerText.trim())));
  button.onclick = () => { const text = box.innerText.trim(); window.sent.push(text); box.innerText = ''; row(true, text);
    const tag = text.match(/#[0-9a-f]{6}/)[0]; row(false, 'About other work');
    const quote = text.includes('early') ? text + '\\n\\n' : '';
    const answer = row(false, quote + tag + ' first'); setTimeout(() => { answer.innerText = quote + tag + ' first and last'; }, 300); };
</script>`;

test('each message reaches Dot once and each reply returns to its own chat', { timeout: 60_000 }, async (t) => {
  const { chromium } = await import('playwright');
  const path = process.env.HELM_TEST_CHROMIUM || systemChromium();
  const chrome = await chromium.launch({ headless: true, ...(path ? { executablePath: path } : {}) });
  const dir = mkdtempSync(join(tmpdir(), 'helm-dot-'));
  t.after(async () => { await chrome.close(); rmSync(dir, { recursive: true, force: true }); });
  const page = await chrome.newPage();
  await page.setContent(PAGE);
  const sent = (tag) => page.evaluate((x) => window.sent.filter((m) => m.includes(`#${x}`)).length, tag);

  let on = false, lose = 0;
  const events = new EventEmitter(), woken = [];
  const rpc = async (env, method, params) => {
    if (env === 'off' || env === 'signed-in' && !on) throw new Error('machine is offline');
    // The old Dot tab is frozen: Helm opens a new one.
    if (method === 'browser.list') return { tabs: env === 'signed-in' ? [{ id: 'frozen', url: 'https://chatgpt.com/dots/1' }] : [] };
    if (params.tabId === 'frozen') throw new Error('The browser action timed out.');
    if (method === 'browser.open') return { tab: { id: env, url: params.url } };
    if (method === 'browser.close') return {};
    if (env === 'signed-out') return { value: { ready: false, signedOut: true } };
    const value = await page.evaluate(params.action.evaluate);
    assert.ok(params.action.evaluate.length < 20_000);
    if (/insertText/.test(params.action.evaluate) && lose-- > 0) throw new Error('connection lost');
    return { value };
  };
  const start = () => { const r = new DotRelay({ file: join(dir, 'dot.json'), rpc, fast: 50, slow: 50, settle: 500,
    machines: () => ['off', 'signed-out', 'signed-in'].map((id) => ({ id, name: id })),
    onReply: async (m, replies) => { woken.push([m.chat, ...replies.map((x) => x.text)]); events.emit('reply'); } }); r.start(); return r; };
  let relay = start();
  const run = async (chat, args) => {
    const lines = [];
    await runDotCommand(args, { self: () => 'here', env: { HELM_SESSION_ID: chat }, print: (l) => lines.push(l), pause: 30,
      rpc: async (_env, _method, p) => (p.action === 'send' ? relay.add({ ...p, chat: p.id, title: 'Job' }) : relay.read({ tag: p.tag, chat: p.id, take: true })) });
    return lines;
  };

  // No signed-in computer is on: the message stays, also through a restart.
  relay.add({ tag: 'aaaaa1', text: 'early', chat: 'one', title: 'Job' });
  await relay.stop();
  assert.equal(relay.read({ tag: 'aaaaa1', chat: 'one' }).sent, null);
  on = true; lose = 1;
  const reply = once(events, 'reply');
  relay = start();
  await reply;
  // Dot quoted the message above its answer: the chat gets only the answer.
  // The first answer to the send was lost. The retry sent no second copy.
  assert.equal(await sent('aaaaa1'), 1);
  assert.deepEqual(woken, [['one', '#aaaaa1 first and last']]);

  // Two chats at once, with text on more lines. Each reads its own reply, so nothing wakes them.
  const both = await Promise.all([run('one', ['--', 'a\n  code { x: 1 }']), run('two', ['--', `b ${'long "text"\\n'.repeat(4000)}end`])]);
  for (const [head, answer] of both) assert.equal(answer, `Dot: ${head.match(/#\w+/)[0]} first and last`);
  assert.equal(woken.length, 1);
  assert.ok((await page.evaluate(() => window.sent)).some((m) => m.length > 40_000 && m.includes('end')));
  assert.throws(() => relay.read({ tag: 'aaaaa1', chat: 'two' }), /no Dot message/);

  // Text that the owner is writing stays there, and the message waits.
  await page.evaluate(() => { document.querySelector('.ProseMirror').innerText = 'my own words'; });
  relay.add({ tag: 'aaaaa2', text: 'later', chat: 'two', title: 'Job' });
  while (!relay.read({ tag: 'aaaaa2', chat: 'two' }).problem) await new Promise(setImmediate);
  assert.equal(await page.evaluate(() => document.querySelector('.ProseMirror').innerText), 'my own words');
  assert.equal(await sent('aaaaa2'), 0);
  await relay.stop();
});
