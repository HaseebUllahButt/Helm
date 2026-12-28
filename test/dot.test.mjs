import test from 'node:test';
import assert from 'node:assert/strict';
import { runDotCommand } from '../packages/connect/src/dot-cli.js';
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
    if (text.includes('SILENT')) return;
    const answer = row(false, tag + ' first'); setTimeout(() => { answer.innerText = tag + ' first and last'; }, 300); };
</script>`;

async function setup(t) {
  const { chromium } = await import('playwright');
  const path = process.env.HELM_TEST_CHROMIUM || systemChromium();
  const chrome = await chromium.launch({ headless: true, ...(path ? { executablePath: path } : {}) });
  t.after(() => chrome.close());
  const page = await chrome.newPage();
  await page.setContent(PAGE);
  const opened = [];
  let lose = 0;
  const rpc = async (env, method, params) => {
    if (env === 'off') throw new Error('machine is offline');
    if (method === 'browser.mode') return {};
    if (method === 'browser.list') return { tabs: [] };
    if (method === 'browser.open') { opened.push(env); return { tab: { id: env, url: params.url } }; }
    if (env === 'here') return { value: { ready: false, signedOut: true } };
    const value = await page.evaluate(params.action.evaluate);
    if (/insertText/.test(params.action.evaluate) && lose-- > 0) throw new Error('connection lost');
    return { value };
  };
  const run = async (args) => {
    const lines = [];
    await runDotCommand(args, { rpc, self: () => 'here', findSession: async () => ({ session: { title: 'My job' } }), machine: (n) => n,
      machines: () => ['here', 'off', 'signed-in'].map((id) => ({ id, name: id })), env: { HELM_SESSION_ID: 'chat' }, print: (l) => lines.push(l) });
    return lines;
  };
  return { page, run, opened, loseNext: () => { lose = 1; } };
}

test('Dot messages reach a signed-in machine once, and each reply returns to its own message', { timeout: 60_000 }, async (t) => {
  const f = await setup(t);
  const both = await Promise.all(['one\n  code { x: 1 }', 'two'].map((m) => f.run(['--', m])));
  for (const [sent, reply] of both) assert.equal(reply, `Dot: ${sent.match(/#\w+/)[0]} first and last`);
  assert.notEqual(both[0][0], both[1][0]);
  assert.ok(f.opened.every((m) => m !== 'off') && f.opened.includes('signed-in'));

  // The answer to the send call is lost: the retry must not send a second copy.
  f.loseNext();
  await f.run(['--tag', 'abc123', '--', 'three']);
  await f.run(['--tag', 'abc123', '--', 'three']);
  assert.equal((await f.page.evaluate('window.sent')).filter((m) => m.includes('#abc123')).length, 1);

  assert.match((await f.run(['--wait', '1', '--tag', 'abc124', '--', 'SILENT'])).at(-1), /No reply yet.*helm dot read abc124/);

  // Text that the owner is writing stays there.
  await f.page.evaluate(`document.querySelector('.ProseMirror').innerText = 'my own words'`);
  await assert.rejects(f.run(['--', 'four']), /unsent text.*Nothing was sent/);
  assert.equal(await f.page.evaluate(`document.querySelector('.ProseMirror').innerText`), 'my own words');
});
