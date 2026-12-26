import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { appScript } from './app-script.mjs';
import { chromium } from '@playwright/test';

/** Chats read before a tap: which ones, when, and that an old copy never wins. */
let browser, script;
before(async () => {
  script = await appScript({ stdin: { contents: `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { useSessionLog } from './apps/web/src/session/useSessionLog';
    import { startReadAhead } from './apps/web/src/session/readAhead';
    import * as cache from './apps/web/src/session/logCache';
    // One machine. It answers like history() in sessions.js; an old one ignores \`have\`.
    window.turn = (seq, words) => [{ seq, at: seq * 10, type: 'turn.start', turnId: 't' + seq, text: 'Question' },
      { seq: seq + 1, at: seq * 10 + 1, type: 'item.start', turnId: 't' + seq, id: 'a' + seq, kind: 'text' },
      { seq: seq + 2, at: seq * 10 + 2, type: 'item.delta', id: 'a' + seq, text: words },
      { seq: seq + 3, at: seq * 10 + 3, type: 'item.done', id: 'a' + seq, status: 'ok' }];
    window.logs = {}; window.calls = []; window.old = false; window.busy = false;
    const answer = ({ id, tail, have }) => {
      const log = window.logs[id], events = log.slice(-tail), last = log.at(-1).seq;
      const base = { last, logFirst: 1, pending: [], session: { status: 'idle' } };
      if (!window.old && have && events.some(e => e.seq === have.seq && e.at === have.at && e.type === have.type)) {
        return { ...base, resumed: true, events: events.filter(e => e.seq > have.last), firstSeq: have.last + 1 };
      }
      return { ...base, events, firstSeq: events[0].seq };
    };
    const client = { subscribe() {}, on: () => () => {}, connected: true, waiting: () => window.busy,
      readAhead: async (env, params) => { window.calls.push({ ahead: true, ...params }); await window.gate; return answer(params); },
      rpc: async (_env, method, params) => {
        window.calls.push({ method, ...params });
        if (method === 'session.events') { await window.gate; return answer(params); }
        return { last: window.logs[params.id].at(-1).seq };
      } };
    window.rows = [];
    window.chat = (id, more = {}) => ({ id, title: id, cwd: '/', driver: 'claude', engine: 'claude', profileId: 'p', status: 'idle',
      updatedAt: Date.now(), lastSeq: window.logs[id]?.at(-1).seq, ...more });
    window.start = () => { window.ahead = startReadAhead(client, () => ({ envs: [{ id: 'm', online: true }], sessions: { m: window.rows }, live: new Set(['m']) })); };
    function Probe({ id }) {
      const state = useSessionLog(client, 'm', id);
      window.state = state;
      const words = state.log.turns.flatMap(t => t.items).map(i => i.text).join(' ');
      window.first ??= words;
      return <output>{words}</output>;
    }
    const root = createRoot(document.getElementById('root'));
    window.mount = id => { window.first = undefined; root.render(<Probe key={id} id={id} />); };
    window.unmount = () => root.render(null);
    window.cache = cache;
  `, loader: 'tsx', resolveDir: process.cwd() } });
  browser = await chromium.launch({ headless: true, ...(process.env.HELM_TEST_CHROMIUM ? { executablePath: process.env.HELM_TEST_CHROMIUM } : {}) });
});
after(async () => browser?.close());

async function device(t) {
  const context = await browser.newContext();
  t.after(() => context.close());
  const page = await context.newPage();
  const errors = []; page.on('pageerror', e => errors.push(e.message));
  t.after(() => assert.deepEqual(errors, []));
  await page.route('http://helm-test/**', r => r.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }));
  await page.goto('http://helm-test/');
  await page.evaluate(() => {
    window.hidden = false;
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => window.hidden });
  });
  await script(page);
  return page;
}
const saved = (page, id, last) => page.waitForFunction(([id, last]) => window.cache.savedLast('m', id) === last, [id, last]);

test('reads own chats ahead, brings a finished one up to date, and leaves the rest alone', async t => {
  const page = await device(t);
  await page.evaluate(() => {
    for (const id of ['mine', 'native', 'helper', 'outside']) window.logs[id] = window.turn(1, 'Text of ' + id);
    window.rows = [window.chat('outside', { external: true }), window.chat('native', { driver: undefined }),
      window.chat('helper', { delegation: { parentId: 'mine' } }), window.chat('mine')];
    window.hidden = true; window.start();
  });
  await page.waitForFunction(() => window.cache.loadHeads().then(() => true));
  await page.evaluate(() => { window.hidden = false; window.busy = true; document.dispatchEvent(new Event('visibilitychange')); });
  // The screen has a request of its own on its way: nothing goes out beside it.
  await page.evaluate(() => new Promise(done => { const wait = performance.now() + 1600; const look = () => performance.now() > wait ? done() : requestAnimationFrame(look); look(); }));
  assert.equal(await page.evaluate(() => window.calls.length), 0);
  await page.evaluate(() => { window.busy = false; });
  await saved(page, 'mine', 4);
  await page.evaluate(() => { window.logs.mine.push(...window.turn(5, 'and more')); window.rows = [...window.rows.slice(0, 3), window.chat('mine')]; window.ahead.poke(); });
  await saved(page, 'mine', 8);
  const calls = await page.evaluate(() => window.calls);
  assert.deepEqual([...new Set(calls.map(c => c.id))], ['mine']);
  assert.equal(calls.length, 2);
  assert.equal(calls[1].have.last, 4, 'the second read asks only for the rest');
  await page.evaluate(() => { window.calls = []; window.gate = new Promise(done => { window.release = done; }); window.mount('mine'); });
  await page.waitForFunction(() => document.querySelector('output')?.textContent === 'Text of mine and more');
  assert.equal(await page.evaluate(() => window.first), 'Text of mine and more', 'the first frame shows the chat');
  assert.equal(await page.evaluate(() => window.state.syncing), true, 'the machine has not confirmed it yet');
});

for (const old of [false, true]) test(`a log written again on ${old ? 'an old' : 'a new'} machine replaces the saved copy`, async t => {
  const page = await device(t);
  await page.evaluate(async old => {
    window.old = old;
    window.logs.mine = [...window.turn(1, 'Kept.'), ...window.turn(5, 'Lost in a crash.')];
    window.rows = [window.chat('mine')]; window.start();
  }, old);
  await saved(page, 'mine', 8);
  await page.evaluate(() => {
    // The machine lost its last lines and used their numbers again.
    window.logs.mine = [...window.turn(1, 'Kept.'), ...window.turn(5, 'Written again.').map(e => ({ ...e, at: e.at + 1000 })), ...window.turn(9, 'New.')];
    window.rows = [window.chat('mine')]; window.ahead.poke();
  });
  await saved(page, 'mine', 12);
  await page.evaluate(() => window.mount('mine'));
  await page.waitForFunction(() => window.state?.log.loaded && !window.state.syncing);
  assert.equal(await page.locator('output').innerText(), 'Kept. Written again. New.');
});

test('a chat left a short time ago keeps its older part and gets the new end', async t => {
  const page = await device(t);
  await page.evaluate(() => { window.logs.mine = window.turn(1, 'One.'); window.mount('mine'); });
  await page.waitForFunction(() => window.state?.log.loaded && !window.state.syncing);
  await page.evaluate(() => {
    window.unmount();
    window.logs.mine.push(...window.turn(5, 'Two.'));
    window.rows = [window.chat('mine')]; window.start();
  });
  await saved(page, 'mine', 8);
  await page.evaluate(() => { window.gate = new Promise(() => {}); window.mount('mine'); });
  await page.waitForFunction(() => window.first !== undefined);
  assert.equal(await page.evaluate(() => window.first), 'One. Two.');
});

test('a chat left a short time ago does not keep replies that the machine wrote again', async t => {
  const page = await device(t);
  await page.evaluate(() => { window.logs.mine = [...window.turn(1, 'Kept.'), ...window.turn(5, 'Lost in a crash.')]; window.mount('mine'); });
  await page.waitForFunction(() => window.state?.log.loaded && !window.state.syncing);
  await page.evaluate(() => {
    window.unmount();
    window.logs.mine = [...window.turn(1, 'Kept.'), ...window.turn(5, 'Written again.').map(e => ({ ...e, at: e.at + 1000 })), ...window.turn(9, 'New.')];
    window.rows = [window.chat('mine')]; window.start();
  });
  await saved(page, 'mine', 12);
  await page.evaluate(() => { window.gate = new Promise(() => {}); window.mount('mine'); });
  await page.waitForFunction(() => window.first !== undefined);
  assert.equal(await page.evaluate(() => window.first), 'Kept. Written again. New.');
});
