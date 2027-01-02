import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { parseAgentArgs } from './agent-args.js';
import { runBrowserScript } from './browser-script.js';
import { askOwner } from './phone-cli.js';
import { DEFAULT_TIMEOUT_MIN } from './phone.js';
import { STEP_ENDS, untilSpec } from './browser-step.js';
import { CAPTCHA_SLICE_MS } from './browser-targets.js';

export async function runBrowserCommand(args, { rpc, self, findSession, machine, env = process.env, print = console.log, readInput = readStdin, exit = setExit } = {}) {
  const { words, options } = parseAgentArgs(args, { values: ['session', 'output', 'budget', 'note', 'within', 'frame', 'timeout', 'profile', 'machine', 'until'], switches: ['full-page', 'default', 'clear-default', 'restart', 'json'] });
  const show = value => print(options.json ? JSON.stringify(value, null, 2) : browserOutput(value));
  const [command = 'tabs', tabId, source] = words;
  if (['help', '--help'].includes(command)) { print('helm browser open <url> [--profile <name>] [--machine <name>] | tabs | look <tab> [--within <CSS selector>] [--frame <number>] | act <tab> <JSON> | flows | run <tab> <name> key=value ... | script <tab> <file or -> [key=value ...] [--timeout <ms>] | point <tab> <element # or CSS selector> [--note <text>] | captcha <tab> [--timeout <ms>] | handoff <tab> --note <what the owner does> [--until <address, text or control>] [--timeout <min>] | screenshot <tab> [<element # or CSS selector>] --output <path> | close <tab|all> | profiles | logins <profile> [--default] | logins --clear-default | mode [window|extended] | main [name] | setup [--session <chat-id>]'); return; }
  const sessionId = options.session || env.HELM_SESSION_ID || env.HELM_NATIVE_SESSION;
  if (!sessionId && command !== 'main') throw new Error('run browser commands in a Helm chat, or pass --session <chat-id>');
  let target = options.session ? await findSession(sessionId) : { env: self(), session: { id: sessionId } };
  let id = target.session.id;
  // A hand-off asks the owner on a card in this chat, on the chat's own machine.
  const home = { env: target.env, id, rpc };
  // --machine: use the browser of another machine, for example the owner's
  // signed-in browser on a laptop when this machine has no screen. That
  // machine keeps the tabs for this chat as a guest.
  let guest;
  const there = options.machine ? machine(options.machine) : null;
  if (there && there !== target.env) {
    if (['mode', 'main', 'setup', 'logins'].includes(command)) throw new Error(`helm browser ${command} works only on the chat's own machine`);
    const own = options.session ? target.session : (await findSession(sessionId).catch(() => null))?.session || { id: sessionId };
    guest = { chat: id, from: target.env, mode: own.mode || null, title: own.title || own.name || null };
    target = { env: there, session: { id: guestId(target.env, id) } }; id = target.session.id;
    const direct = rpc;
    rpc = (env_, method, params, ms) => direct(env_, method, { ...params, guest }, ms).catch(error => {
      throw /thread not found/.test(error.message) ? new Error('That machine runs an older Helm. Update it, then try again.') : error;
    });
  }
  const captcha = (tab, timeout) => waitForCaptcha({ guest, rpc, env: target.env, id, tabId: tab, timeout, home });
  let result;
  if (command === 'mode') {
    if (tabId && !['window', 'extended'].includes(tabId)) throw new Error('choose a browser mode: window or extended');
    // Only the owner restarts their browser, from Settings: an agent never does.
    if (options.restart) throw new Error('Agents never restart the owner\'s browser. The owner can do it in Settings: open Machines, this machine, then Browser for agents.');
    result = await rpc(target.env, 'browser.mode', { id, ...(tabId ? { mode: tabId } : {}) }, 20000);
  }
  // Only when the owner asks: it opens a page and uses the clipboard on their screen.
  else if (command === 'main') result = await rpc(target.env, 'browser.main', { id, ...(tabId ? { name: words.slice(1).join(' ') } : {}) });
  else if (command === 'setup') result = await rpc(target.env, 'browser.setup', { do: 'open' }, 30000);
  else if (command === 'profiles') result = await rpc(target.env, 'browser.profiles', { id });
  else if (command === 'logins') {
    if (options['clear-default']) { if (tabId || options.default) throw new Error('use --clear-default by itself'); result = await rpc(target.env, 'browser.loginDefault', { id, profileKey: null }); }
    else {
      const profileKey = words.slice(1).join(' '); if (!profileKey) throw new Error('choose a profile from helm browser profiles');
      result = await rpc(target.env, 'browser.importLogins', { id, profileKey }, 60000);
      if (options.default) result = { ...result, ...(await rpc(target.env, 'browser.loginDefault', { id, profileKey })) };
    }
  }
  else if (command === 'tabs') result = await rpc(target.env, 'browser.list', { id });
  else if (command === 'flows') result = await rpc(target.env, 'browser.flows', { id });
  else if (command === 'run') {
    result = await rpc(target.env, 'browser.run', { id, tabId, name: source, with: keyValues(words.slice(3)) }, 60000);
  }
  else if (command === 'script') {
    if (!tabId || !source) throw new Error('script needs a tab and a file (- reads the script from input)');
    const timeout = options.timeout == null ? null : Number(options.timeout);
    if (timeout != null && !(Number.isInteger(timeout) && timeout > 0)) throw new Error('--timeout needs a whole number of milliseconds');
    const handoff = (tab, note, minutes, until) => handOff({ rpc, env: target.env, id, tabId: tab, note, timeout: minutes, until, home, guest, exit });
    result = await runBrowserScript({ source: source === '-' ? await readInput() : await readFile(resolve(source), 'utf8'), file: source, tabId, args: keyValues(words.slice(3)), timeout, handoff, captcha, call: (method, params, ms) => rpc(target.env, method, { id, ...params }, ms) });
    show(result); exit(result.ok ? 0 : 1, !!timeout && !result.ok); return result;
  }
  // A profile that is not open yet takes up to 15 s to load.
  else if (command === 'open') result = await rpc(target.env, 'browser.open', { id, url: tabId || 'about:blank', ...(options.profile ? { profile: options.profile } : {}) }, options.profile ? 50000 : 30000);
  else if (command === 'close' && tabId === 'all') {
    const { tabs = [] } = await rpc(target.env, 'browser.list', { id });
    for (const tab of tabs) await rpc(target.env, 'browser.close', { id, tabId: tab.id });
    result = { closed: tabs.length };
  }
  else if (command === 'close') result = await rpc(target.env, 'browser.close', { id, tabId });
  else if (command === 'captcha') result = await captcha(tabId, options.timeout);
  else if (command === 'handoff') result = await handOff({ rpc, env: target.env, id, tabId, note: options.note, timeout: options.timeout, until: options.until, home, guest, exit });
  else if (['look', 'act', 'screenshot', 'point'].includes(command)) {
    if (command === 'point' && !source) throw new Error('point needs an element number or CSS selector');
    let action = command === 'look' ? { kind: 'look', budget: Number(options.budget ?? 6000), ...(options.within ? { within: options.within } : {}), ...(options.frame != null ? { frame: /^\d+$/.test(options.frame) ? Number(options.frame) : options.frame } : {}) } : command === 'screenshot' ? { kind: 'screenshot', fullPage: !!options['full-page'], ...(source == null ? {} : /^\d+$/.test(source) ? { ref: Number(source) } : { selector: source }) }
      : command === 'point' ? { kind: 'point', ...(/^\d+$/.test(source) ? { ref: Number(source) } : { selector: source }), ...(options.note ? { note: options.note } : {}) } : JSON.parse(source || '{}');
    // A call may ask for more time than the usual minute.
    result = await rpc(target.env, 'browser.action', { id, tabId, action }, Math.max(60000, (Number(action.timeout) || 0) + 15000));
    if (command === 'screenshot') {
      if (!options.output) throw new Error('screenshot needs --output <path>');
      const match = /^data:image\/(?:jpeg|png);base64,(.+)$/.exec(result.image || ''); if (!match) throw new Error('browser did not return a screenshot');
      const path = resolve(options.output); await writeFile(path, Buffer.from(match[1], 'base64')); result = { output: path };
    }
  } else throw new Error(`unknown browser command: ${command}`);
  show(result); return result;
}

/**
 * A page read prints as plain text. Its controls are already lines in that
 * text, so the element list (about four times longer as JSON) is left out.
 * --json prints everything.
 */
export function browserOutput(result) {
  const slim = value => Array.isArray(value) ? value.map(slim) : value && typeof value === 'object'
    ? Object.fromEntries(Object.entries(value).filter(([key]) => !(key === 'elements' && typeof value.text === 'string')).map(([key, item]) => [key, slim(item)])) : value;
  const rest = slim(result); let page = '';
  if (typeof rest?.text === 'string') { page = rest.text; delete rest.text; }
  else if (typeof rest?.page?.text === 'string') { page = rest.page.text; delete rest.page.text; if (!Object.keys(rest.page).length) delete rest.page; }
  const head = rest && typeof rest === 'object' && !Object.keys(rest).length ? '' : JSON.stringify(rest, null, 2);
  return [head, page].filter(Boolean).join('\n\n');
}

/**
 * The agent gives a tab to the owner for a step only they may do: a login, a
 * two-step code or a payment. The tab comes to the front and is held, so no
 * agent step changes it. A card in the chat says what to do. The machine with
 * the tab sees when the step is over (browser-step.js), or the owner presses
 * Done. The card belongs to the chat: when this command stops, the end comes as a message there.
 */
export async function handOff({ rpc, env, id, tabId, note, timeout, until, home, guest, signals, exit = () => {} }) {
  if (!tabId) throw new Error('handoff needs a tab: helm browser handoff <tab> --note "<what the owner does>"');
  if (typeof note !== 'string' || !note.trim()) throw new Error('say what the owner must do: --note "Sign in to GitHub"');
  if (timeout != null && !(Number(timeout) > 0)) throw new Error('--timeout is in minutes');
  untilSpec(until);
  const minutes = timeout == null ? DEFAULT_TIMEOUT_MIN : Number(timeout);
  const start = await rpc(env, 'browser.handoff', { id, tabId, note, watch: true, ...(until ? { until } : {}) });
  if (!start?.handedOff) return start;
  const release = () => rpc(env, 'browser.handoff', { id, tabId, release: true, ...(start.stepId ? { stepId: start.stepId } : {}) }).catch(error => ({ error: `The tab was not read: ${error.message}` }));
  let state;
  try {
    state = await askOwner({ sessionId: home.id, type: 'browserStep', question: note.trim(), timeoutMinutes: minutes,
      step: { env, id, tabId, stepId: start.stepId, title: start.tab?.title, url: start.tab?.url, ...(guest ? { guest } : {}) } }, { rpc: home.rpc, self: () => home.env, minutes, ...(signals ? { signals } : {}) });
  } catch (error) { return { done: false, note: `Helm could not ask the owner: ${error.message} Tell the owner what to do in the tab.`, ...(await release()) }; }
  if (state.quit != null) exit(state.quit, true);
  if (state.kept || state.quit != null) return { done: false, waiting: true, note: 'The owner has not finished. The card stays open. Helm sends a message to this chat when the step is over, so end your reply or do other work.' };
  if (state.state !== 'answered') return { done: false, note: state.state === 'refused' ? `The owner cannot do this.${state.message ? ` They said: ${state.message}` : ''}` : state.message || 'The step stopped.', ...(await release()) };
  const { ended } = state.answer ?? {};
  // Helm says what it saw, never that the step worked: the agent reads the page.
  if (ended === 'closed') return { ended, note: `${STEP_ENDS.closed} Open the page again if you still need it.` };
  return { ended, note: `${STEP_ENDS[ended] ?? ''} Read the page. If the step is not finished, hand the tab off again.`.trim(), ...(await release()) };
}

/** The name a chat has on another machine whose browser it uses. */
export const guestId = (machine, chat) => `guest-${String(machine).replace(/[^\w-]/g, '').slice(0, 40)}-${String(chat).replace(/[^\w-]/g, '').slice(0, 100)}`;

const keyValues = words => Object.fromEntries(words.map(value => { const at = value.indexOf('='); if (at < 1) throw new Error('parameters use key=value'); return [value.slice(0, at), value.slice(at + 1)]; }));
async function readStdin() { let text = ''; process.stdin.setEncoding('utf8'); for await (const chunk of process.stdin) text += chunk; return text; }
// A script that timed out can still hold steps in flight: end the process once the answer is out.
function setExit(code, now) { process.exitCode = code; if (now) process.stdout.write('', () => process.exit(code)); }

/**
 * The owner solves a CAPTCHA while this waits: 10 minutes unless --timeout
 * (ms) says otherwise. A call through the hub ends after 130 s, so the wait
 * is many shorter calls. Each one only reads, so a lost call is asked again.
 */
export async function waitForCaptcha({ guest, rpc, env, id, tabId, timeout, home, slice = CAPTCHA_SLICE_MS }) {
  if (!tabId) throw new Error('captcha needs a tab: helm browser captcha <tab>');
  const total = timeout == null ? 600000 : Number(timeout);
  if (!Number.isInteger(total) || total < 1 || total > 3600000) throw new Error('--timeout is milliseconds, from 1 to 3600000 (one hour)');
  const end = Date.now() + total;
  const request = { sessionId: home?.id, requestId: 'phone-' + randomBytes(12).toString('hex') };
  const card = (method, extra = {}) => home.rpc(home.env, method, { ...request, ...extra }, 15000);
  let first = !!home, checkId;
  try {
    for (let lost = 0; ;) {
      const left = Math.max(0, end - Date.now());
      const wait = first ? 0 : Math.min(slice, checkId ? 3000 : Infinity, left);
      let result;
      try {
        result = await rpc(env, 'browser.captcha', { id, tabId, wait, last: !first && left <= wait,
          ...(first ? { phone: true } : checkId ? { checkId } : {}) }, wait + 30000);
        lost = 0;
      } catch (error) {
        if (++lost > 5 || Date.now() >= end || !/timed out|timeout|not connected|did not respond|ECONN|socket|closed/i.test(error.message)) throw error;
        continue;
      }
      const asked = checkId ? (await card('phone.wait', { wait: 0 })).state : 'asking';
      if (asked === 'refused') return { solved: false, skipped: true, note: 'The owner chose to skip this site. Go on without it.' };
      if (asked !== 'asking') {
        return { solved: false, note: 'The site check stopped. Read the tab again before continuing.' };
      }
      if (!result?.waiting) return result;
      if (first) {
        first = false;
        checkId = result.checkId;
        // Older machines use their original screen notice.
        if (!checkId) continue;
        try {
          await card('phone.ask', { type: 'browserCheck', timeoutMinutes: Math.max(1, end - Date.now()) / 60000,
            check: { env, id, tabId, checkId, origin: result.origin, window: result.window !== false, ...(guest ? { guest } : {}) } });
        } catch (error) {
          // Native chats and older chat machines can still use the screen.
          if (!/Run helm phone in a Helm chat|Ask for one of:|Open the site in the original browser/.test(error.message)) throw error;
          await rpc(env, 'browser.captcha', { id, tabId, checkId, stop: true, wait: 0 }, 15000);
          checkId = undefined;
        }
      }
    }
  } finally {
    if (checkId) await Promise.allSettled([
      card('phone.cancel'), rpc(env, 'browser.captcha', { id, tabId, checkId, stop: true, wait: 0 }, 15000),
    ]);
  }
}
