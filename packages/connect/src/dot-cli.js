// helm dot: talk to the owner's ChatGPT Dot in its real chat.
import { randomBytes } from 'node:crypto';
import { parseAgentArgs } from './agent-args.js';
import { browserFor } from './webchat/worker.js';
import { DOT_HOME, dotState, dotSend, dotReplies, inPage } from './dot-page.js';

const USAGE = 'helm dot [--wait <seconds>] [--machine <name>] -- "message" | helm dot read <tag> [--wait <seconds>]';
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function openDot(browser, home) {
  const site = new URL(home).origin;
  let tab = (await browser.tabs()).find((t) => t.url?.startsWith(`${site}/dots/`));
  tab ??= (await browser.open(home)).tab;
  const page = browser.tab(tab.id);
  for (let i = 0; i < 40; i++) {
    const now = await page.evaluate(inPage(dotState));
    if (now.ready) return page;
    if (now.signedOut) throw new Error('ChatGPT is signed out');
    await pause(500);
  }
  throw new Error('the Dot chat did not load');
}

/**
 * The Dot chat in a signed-in browser: this machine first, then each other
 * machine that is on. Nothing is sent here, so trying the next one is safe.
 */
async function findDot({ rpc, self, findSession, machine, machines, sessionId, only, home }) {
  const here = self();
  const all = only ? [{ id: machine(only), name: only }] : machines();
  const own = all.filter((m) => m.id === here), others = all.filter((m) => m.id !== here);
  const problems = [];
  const attempt = async (m) => {
    try {
      const browser = await browserFor({ rpc, self, findSession, machine: () => m.id, sessionId, machineName: m.name });
      return await openDot(browser, home);
    } catch (error) { problems.push(`${m.name}: ${error.message}`); return null; }
  };
  for (const m of own) { const page = await attempt(m); if (page) return page; }
  // A machine that is off must not delay one that is on.
  const online = (await Promise.all(others.map((m) => rpc(m.id, 'browser.mode', { id: null }, 5000).then(() => m,
    (error) => (/offline|timed? ?out|unreachable|not connected|did not answer/i.test(error.message) ? null : m))))).filter(Boolean);
  for (const m of online) { const page = await attempt(m); if (page) return page; }
  throw new Error(`No computer that is on can open Dot. Nothing was sent.${problems.length ? `\n${problems.join('\n')}` : ''}`);
}

async function waitReply(page, tag, seconds) {
  const end = Date.now() + seconds * 1000;
  do {
    const left = Math.max(0, end - Date.now());
    const found = await page.evaluate(inPage(dotReplies, { tag, ms: Math.min(left, 20_000) }));
    if (found.length) return found;
  } while (Date.now() < end);
  return [];
}

export async function runDotCommand(args, { rpc, self, findSession, machine, machines, env = process.env, print = console.log, home = DOT_HOME } = {}) {
  const { words, options } = parseAgentArgs(args, { values: ['wait', 'machine', 'tag'] });
  const sessionId = env.HELM_SESSION_ID;
  if (!sessionId) throw new Error('Run helm dot in a Helm chat.');
  const wait = Number(options.wait ?? 45);
  if (!words.length || !(wait >= 0)) throw new Error(USAGE);
  const reading = words[0] === 'read' && /^#?[0-9a-f]{6}$/.test(words[1] ?? '') && words.length === 2;
  const tag = reading ? words[1].replace('#', '') : options.tag ?? randomBytes(3).toString('hex');
  if (!/^[0-9a-f]{6}$/.test(tag)) throw new Error('A tag has 6 characters: 0-9 and a-f.');
  const page = await findDot({ rpc, self, findSession, machine, machines, sessionId, only: options.machine, home });
  if (!reading) {
    const chat = (await findSession(sessionId).catch(() => null))?.session;
    const title = String(chat?.title || chat?.name || 'Helm chat').replace(/\s+/g, ' ').slice(0, 60);
    const text = `[Helm · ${title} · #${tag}]\n${words.join(' ').trim()}\n\n(Start each reply about this with #${tag})`;
    const send = () => page.evaluate(inPage(dotSend, { text, tag }));
    // The page skips a tag it already shows, so a second try cannot send twice.
    const sent = await send().catch(() => send()).catch((error) => ({ ok: false, sent: null, reason: error.message }));
    if (!sent.ok) throw new Error(`${sent.reason} ${sent.sent === false ? 'Nothing was sent.' : `Send the same text again with --tag ${tag}. It cannot arrive twice.`}`);
    print(`Sent to Dot #${tag}`);
  }
  const replies = await waitReply(page, tag, wait);
  for (const m of replies) print(`Dot: ${m.text}`);
  if (!replies.length && (wait || reading)) print(`No reply yet. Read it later with: helm dot read ${tag}`);
}
