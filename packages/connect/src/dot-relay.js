// Keeps this machine's messages to the owner's Dot until Dot has them, and
// returns each reply to the chat that asked. One tab in a signed-in browser,
// here or on another machine, serves every chat. A tag in the text ties a
// reply to its message, so many topics run at once.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { browserFor } from './webchat/worker.js';
import { DOT_HOME, dotReplies, dotSend, dotState, dotText, inPage } from './dot-page.js';

const DAY = 86_400_000, PART = 6000;
// The Dot page keeps a connection open, so do not wait for a quiet network.
const ask = (page, fn, arg) => page.evaluate(inPage(fn, arg), { settle: false });
export const validTag = (tag) => /^[0-9a-f]{6}$/.test(tag ?? '');

export class DotRelay {
  #items = []; #page = null; #timer = null; #running = null; #again = false; #stopped = false; #used = 0;

  /**
   * `onReply(item, replies)` gives new replies to the chat or the app. It
   * throws when it could not, and the relay offers them again.
   */
  constructor({ file, rpc, machines, onReply, home = DOT_HOME, fast = 2000, slow = 15_000, keepTab = 600_000, settle = 3000, now = Date.now }) {
    Object.assign(this, { file, rpc, machines, onReply, home, fast, slow, keepTab, settle, now });
    try { this.#items = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none saved */ }
  }

  start() { if (this.#items.length) this.#plan(0); }
  async stop() { this.#stopped = true; clearTimeout(this.#timer); await this.#running; }

  #save() {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.#items), { mode: 0o600 });
    renameSync(`${this.file}.tmp`, this.file);
  }

  /** Save a message for Dot. The same tag again never sends a second copy. */
  add({ tag, text, title, chat = null, task = null }) {
    if (!validTag(tag)) throw new Error('A Dot tag has 6 characters: 0-9 and a-f.');
    if (typeof text !== 'string' || !text.trim()) throw new Error('Enter a message for Dot.');
    const old = this.#items.find((m) => m.tag === tag);
    if (old && (old.text !== text.trim() || old.chat !== chat)) throw new Error('This Dot tag belongs to another message.');
    if (!old) {
      const name = String(title || 'Helm').replace(/\s+/g, ' ').slice(0, 60);
      this.#items.push({ tag, text: text.trim(), title: name, chat, task, at: this.now(), sent: null, replies: [], given: 0 });
      this.#save();
    }
    this.#plan(0);
    return this.read({ tag, chat });
  }

  /** What Dot has answered. A chat that reads here now needs no wake for it. */
  read({ tag, chat = null, take = false }) {
    const item = this.#items.find((m) => m.tag === tag && m.chat === chat);
    if (!item) throw new Error('Helm has no Dot message with this tag in this chat.');
    if (take) {
      item.reading = this.now();
      if (item.given < item.replies.length) { item.given = item.replies.length; this.#save(); }
    }
    return { tag, sent: item.sent, problem: item.sent ? null : item.problem ?? null, replies: item.replies.map((r) => r.text) };
  }

  /** For the app: sent, waiting for a computer, sending, or null for a message this relay never had. */
  stateOf(task) {
    const m = this.#items.find((x) => x.task === task);
    return m ? (m.sent ? 'sent' : m.problem ? 'waiting' : 'sending') : null;
  }

  #plan(ms) {
    if (this.#stopped) return;
    if (this.#running) { if (!ms) this.#again = true; return; }
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => {
      this.#running = this.#tick().catch((error) => console.error('[helm] Dot:', error.message)).finally(() => {
        this.#running = null;
        const again = this.#again; this.#again = false;
        if (again) return this.#plan(0);
        const recent = this.#items.some((m) => this.now() - m.at < 120_000);
        if (this.#items.length || this.#page) this.#plan(recent ? this.fast : this.slow);
      });
    }, ms);
    this.#timer.unref?.();
  }

  async #open() {
    if (this.#page) {
      try { if ((await ask(this.#page, dotState)).ready) return this.#page; } catch { /* the tab or its machine is gone */ }
      this.#page = null;
    }
    const problems = [];
    const reach = async (m) => {
      const browser = await browserFor({ rpc: this.rpc, self: () => 'helm-dot', findSession: async () => ({ session: { title: 'Dot' } }),
        machine: () => m.id, sessionId: 'dot', machineName: m.name });
      try { return { m, browser, tabs: await Promise.race([browser.tabs(), new Promise((_, no) => { setTimeout(no, 6000, new Error('did not answer')).unref(); })]) }; }
      catch (error) { problems.push(`${m.name}: ${error.message}`); return null; }
    };
    const enter = async ({ m, browser, tabs }) => {
      let page = null, opened = false;
      try {
        // The newest one: an older tab can be frozen. One that does not answer gets a new tab in its place.
        const old = tabs.findLast((t) => t.url?.startsWith(`${new URL(this.home).origin}/dots/`));
        if (old) { page = browser.tab(old.id); await ask(page, dotState).catch(() => { page = null; }); }
        if (!page) { page = browser.tab((await browser.open(this.home)).tab.id); opened = true; }
        for (const end = this.now() + 25_000; this.now() < end;) {
          const now = await ask(page, dotState);
          if (now.ready) return this.#page = page;
          if (now.signedOut) throw new Error('ChatGPT is signed out');
          await new Promise((r) => setTimeout(r, 250));
        }
        throw new Error('the Dot chat did not load');
      } catch (error) {
        problems.push(`${m.name}: ${error.message}`);
        if (opened) await page?.close().catch(() => {});
        return null;
      }
    };
    // This machine first. Then ask the others together: one that is off must not delay one that is on.
    const [first, ...others] = this.machines();
    const near = first && await reach(first);
    if (near && await enter(near)) return this.#page;
    for (const found of (await Promise.all(others.map(reach))).filter(Boolean)) if (await enter(found)) return this.#page;
    throw new Error(`No computer that is on can open Dot. ${problems.join('. ')}`);
  }

  async #tick() {
    const kept = this.#items.filter((m) => !m.sent || this.now() - m.sent < DAY);
    if (kept.length !== this.#items.length) { this.#items = kept; this.#save(); }
    if (!this.#items.length) {
      if (this.now() - this.#used > this.keepTab) { await this.#page?.close().catch(() => {}); this.#page = null; }
      return;
    }
    this.#used = this.now();
    let page;
    try { page = await this.#open(); } catch (error) {
      for (const m of this.#items) if (!m.sent) m.problem = error.message;
      return;
    }
    for (const m of this.#items.filter((x) => !x.sent)) {
      const short = m.chat ? '. Answer only what I asked, in 60 words or fewer. If I asked for a full or exact text, send all of it, at any length. If I asked nothing, do not reply.' : '';
      const text = `[Helm · ${m.title} · #${m.tag}]\n${m.text}\n\n(Start each reply about this with #${m.tag}${short})`;
      try {
        for (let at = 0; at < text.length; at += PART) await ask(page, dotText, { tag: m.tag, part: text.slice(at, at + PART), first: !at });
        const done = await ask(page, dotSend, { tag: m.tag });
        if (done.ok) { m.sent = this.now(); delete m.problem; this.#save(); } else m.problem = done.reason;
      } catch (error) { m.problem = error.message; }
    }
    const waiting = this.#items.filter((m) => m.sent);
    if (!waiting.length) return;
    const found = await ask(page, dotReplies, { tags: waiting.map((m) => m.tag) });
    for (const m of waiting) {
      for (const r of found.filter((x) => x.tag === m.tag)) {
        // Dot can quote our message above its answer. Keep only the answer.
        r.text = r.text.replace(/^\[Helm · [\s\S]*?\(Start each reply about this with #[^)]*\)\s*(?=\S)/, '');
        if (m.replies.some((x) => x.id === r.id)) continue;
        // Dot writes in pieces: take a reply when its text stops changing.
        const draft = (m.draft ??= {})[r.id];
        if (draft?.text !== r.text) m.draft[r.id] = { text: r.text, at: this.now() };
        else if (this.now() - draft.at >= this.settle) { m.replies.push({ id: r.id, text: r.text }); delete m.draft[r.id]; this.#save(); }
      }
      if (m.given < m.replies.length && !(this.now() - (m.reading ?? 0) < 10_000)) {
        const count = m.replies.length;
        try { await this.onReply(m, m.replies.slice(m.given)); m.given = Math.max(m.given, count); this.#save(); }
        catch (error) { console.error(`[helm] Dot reply #${m.tag}:`, error.message); }
      }
    }
  }
}
