import { randomBytes } from 'node:crypto';
import { DEFAULT_TIMEOUT_MIN, MAX_TIMEOUT_MIN, TYPES } from './phone.js';

export const PHONE_USAGE = 'helm phone approve "<action>" --target "<who or what>" | ask "<question>" [--choice <a>]... | photo ["<why>"] | location ["<why>"] | code ["<site>" | --read <id>] | list | cancel <id|all>';

/** Errors that mean "Helm is restarting or the link dropped": ask again. */
const LOST = /timed out|timeout|not connected|did not respond|ECONN|socket|closed|offline|unreachable|restarting|starting/i;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Exit codes an agent can test. */
export const EXIT = { answered: 0, refused: 1, usage: 2, timeout: 3, stopped: 130 };

/** `--choice` may come many times; every other flag once. */
export function parsePhoneArgs(args) {
  const options = { choices: [] }, words = [];
  const values = ['choice', 'why', 'timeout', 'site', 'target', 'read'];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') { words.push(...args.slice(i + 1)); break; }
    if (arg === '--json') { options.json = true; continue; }
    if (!arg.startsWith('--')) { words.push(arg); continue; }
    const [name, inline] = arg.slice(2).split(/=(.*)/s);
    if (!values.includes(name)) throw new Error(`unknown option: --${name}`);
    const value = inline ?? args[++i];
    if (value == null || (inline == null && value.startsWith('--'))) throw new Error(`--${name} needs a value`);
    if (name === 'choice') { options.choices.push(value); continue; }
    if (Object.hasOwn(options, name)) throw new Error(`--${name} was given more than once`);
    options[name] = value;
  }
  return { options, words };
}

/**
 * `helm phone`. An agent asks the owner for an answer, a photo, the
 * location or a sign-in code. The owner answers on a card in the Helm app,
 * on the phone or any other controller. This prints the answer.
 */
export async function runPhoneCommand(args, {
  rpc, self, env = process.env, out = process.stdout, err = process.stderr, signals = process, retryMs = 1000,
} = {}) {
  const print = (line) => out.write(`${line}\n`);
  const say = (line) => err.write(`${line}\n`);
  if (['control', 'connect', 'disconnect'].includes(args[0])) {
    const { androidPhone } = await import('./phone-android.js');
    try { await androidPhone(args, print); return 0; }
    catch (error) { say(error.message); return EXIT.usage; }
  }
  let parsed;
  try { parsed = parsePhoneArgs(args); } catch (error) { say(error.message); say(`Use: ${PHONE_USAGE}`); return EXIT.usage; }
  const { options, words } = parsed;
  const [type, ...rest] = words;

  if (type === 'list') {
    const { requests = [] } = await rpc(self(), 'phone.list', {});
    if (options.json) { print(JSON.stringify(requests)); return 0; }
    if (!requests.length) { print('No phone requests are open on this machine.'); return 0; }
    for (const r of requests) {
      const since = Math.max(0, Math.round((Date.now() - r.at) / 60_000));
      print(`${r.requestId}  ${r.title}${r.question ? `: ${r.question}` : ''}`);
      if (r.target) print(`  Target: ${r.target}`);
      print(`  Chat: ${r.chat || r.sessionId}. Asked ${since} min ago.${r.why ? ` Why: ${r.why}` : ''}`);
    }
    return 0;
  }
  if (type === 'cancel') {
    const which = rest[0];
    if (!which) { say('Say which request to close: helm phone cancel <id|all>. helm phone list shows them.'); return EXIT.usage; }
    const { requests = [] } = await rpc(self(), 'phone.list', {});
    const pick = which === 'all' ? requests : requests.filter((r) => r.requestId === which || r.requestId.startsWith(which));
    if (!pick.length) { print('No open phone request matches that.'); return 0; }
    for (const r of pick) await rpc(self(), 'phone.cancel', { requestId: r.requestId, message: 'The request was closed with helm phone cancel.' });
    print(pick.length === 1 ? 'Closed 1 phone request.' : `Closed ${pick.length} phone requests.`);
    return 0;
  }
  if (!TYPES.includes(type)) {
    say(type ? `helm phone cannot ask for "${type}".` : 'Say what to ask for.');
    say(`Use: ${PHONE_USAGE}`);
    return EXIT.usage;
  }
  if (rest.length > 1) { say('Put the text in quotes, as one word.'); return EXIT.usage; }
  if (options.choices.length && type !== 'ask') { say('--choice is only for helm phone ask.'); return EXIT.usage; }
  if (options.site && type !== 'code') { say('--site is only for helm phone code.'); return EXIT.usage; }
  if (options.read != null && type !== 'code') { say('--read is only for helm phone code.'); return EXIT.usage; }
  if (options.target != null && type !== 'approve') { say('--target is only for helm phone approve.'); return EXIT.usage; }
  let minutes = DEFAULT_TIMEOUT_MIN;
  if (options.timeout != null) {
    minutes = Number(options.timeout);
    if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TIMEOUT_MIN) { say(`--timeout is in minutes, from 1 to ${MAX_TIMEOUT_MIN}.`); return EXIT.usage; }
  }
  const text = rest[0] ?? '';
  if (type === 'approve' && (!text.trim() || !options.target?.trim())) {
    say('Give one action and its target: helm phone approve "<action>" --target "<who or what>"');
    return EXIT.usage;
  }
  if (type === 'ask' && !text.trim()) { say('Give the question: helm phone ask "<question>"'); return EXIT.usage; }

  const sessionId = env.HELM_SESSION_ID || env.HELM_NATIVE_SESSION;
  if (!sessionId) { say('Run helm phone in a Helm chat. The owner answers on a card in that chat.'); return 1; }
  if (options.read != null) {
    // The owner sent it after the command that asked had ended.
    const { state, answer, message } = await rpc(self(), 'phone.wait', { requestId: options.read, sessionId, wait: 0 });
    if (state === 'answered' && answer?.code) return printAnswer(type, answer, { print, json: options.json });
    say(message || 'No code waits under this id.');
    return 1;
  }
  const ask = {
    sessionId, type, timeoutMinutes: minutes,
    ...(type === 'ask' ? { question: text, choices: options.choices } : {}),
    ...(type === 'approve' ? { question: text, target: options.target } : {}),
    ...(type === 'code' ? { site: options.site ?? text } : {}),
    ...(['photo', 'location'].includes(type) && text ? { why: text } : {}),
    ...(options.why ? { why: options.why } : {}),
  };

  const state = await askOwner(ask, { rpc, self, signals, retryMs, say, minutes });
  if (state.quit != null) return state.quit;
  if (state.state === 'answered') {
    const answer = state.answer ?? {};
    if (type === 'approve' && (answer.approved !== true || answer.action !== text || answer.target !== options.target)) {
      say('No matching approval. Do not proceed.');
      return EXIT.refused;
    }
    return printAnswer(type, answer, { print, json: options.json });
  }
  if (state.state === 'refused') { say(state.message ? `The owner refused: ${state.message}` : 'The owner refused.'); return EXIT.refused; }
  if (state.state === 'timeout') {
    say(state.kept ? `The owner did not answer in ${minutes} min. The card stays open. The answer comes to this chat as a message, so do not ask again.${type === 'approve' ? ' Do not proceed before that.' : ''}`
      : type === 'approve' ? 'The approval expired. Do not proceed.' : `The owner did not answer in ${minutes} min.`);
    return EXIT.timeout;
  }
  if (state.state === 'cancelled') { say(state.message || 'The request was closed.'); return EXIT.stopped; }
  say(`Unexpected answer from Helm: ${state.state}`);
  return 1;
}

/**
 * Put a card in the chat and wait for the owner. The card belongs to the
 * chat, not to this command: a stop signal only ends the waiting here, and
 * the answer then goes to the chat as a message (phone.js).
 */
export async function askOwner(ask, { rpc, self, signals = process, retryMs = 1000, say = () => {}, minutes }) {
  const { sessionId } = ask;
  let requestId = `phone-${randomBytes(12).toString('hex')}`, told = false, quit = null, stopped = false;
  const call = async (method, params, ms) => {
    for (;;) {
      try { return await rpc(self(), method, params, ms); }
      catch (error) {
        if (!LOST.test(error.message ?? '')) throw error;
        if (!told) { say('Helm is not answering. It may be restarting. Waiting for it.'); told = true; }
        await pause(retryMs);
      }
    }
  };
  const end = (code) => () => { stopped = true; void rpc(self(), 'phone.leave', { requestId, sessionId }, 5_000).catch(() => {}).finally(() => quit?.({ quit: code })); };
  const onInt = end(EXIT.stopped), onTerm = end(143), onHup = end(129);
  signals.on?.('SIGINT', onInt); signals.on?.('SIGTERM', onTerm); signals.on?.('SIGHUP', onHup);
  try {
    return await new Promise((resolve, reject) => {
      quit = resolve;
      (async () => {
        const start = async () => {
          const state = await call('phone.ask', { ...ask, requestId }, 30_000);
          // The same request already had a card, from a command that stopped.
          if (state.requestId) requestId = state.requestId;
          return state;
        };
        let state = await start();
        if (state.state === 'asking') say(`Waiting for the owner to answer on the phone (up to ${minutes} min).`);
        for (;;) {
          // Helm lost the request (a restart with no record): ask again with the same id.
          if (state.state === 'unknown') state = await start();
          if (stopped || state.state !== 'asking') return state;
          state = await call('phone.wait', { requestId, sessionId, wait: 20_000 }, 60_000);
        }
      })().then(resolve, reject);
    });
  } finally {
    signals.off?.('SIGINT', onInt); signals.off?.('SIGTERM', onTerm); signals.off?.('SIGHUP', onHup);
  }
}

/** The answer, plain for a person or a script, or JSON with --json. */
export function printAnswer(type, answer, { print, json = false }) {
  if (json) { print(JSON.stringify(answer)); return EXIT.answered; }
  if (type === 'ask') print(answer.text ?? '');
  else if (type === 'approve') print(`Approved once: ${answer.action}\nTarget: ${answer.target}`);
  else if (type === 'code') print(answer.code ?? '');
  else if (type === 'photo') print(answer.path ?? '');
  else if (type === 'location') {
    print(`${answer.latitude.toFixed(6)} ${answer.longitude.toFixed(6)}`);
    if (answer.accuracy != null) print(`Accuracy: about ${answer.accuracy} m`);
  }
  return EXIT.answered;
}
