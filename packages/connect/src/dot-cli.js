// helm dot: talk to the owner's ChatGPT Dot in its real chat (dot-relay.js).
import { randomBytes } from 'node:crypto';
import { parseAgentArgs } from './agent-args.js';

const USAGE = 'helm dot [--wait <seconds>] -- "message" | helm dot read <tag> [--wait <seconds>]';

export async function runDotCommand(args, { rpc, self, env = process.env, print = console.log, pause = 1000 } = {}) {
  const { words, options } = parseAgentArgs(args, { values: ['wait', 'tag'] });
  const id = env.HELM_SESSION_ID;
  if (!id) throw new Error('Run helm dot in a Helm chat.');
  const reading = words[0] === 'read' && words.length === 2 && /^#?[0-9a-f]{6}$/.test(words[1]);
  const wait = Number(options.wait ?? (reading ? 0 : 45));
  if (!words.length || !(wait >= 0)) throw new Error(USAGE);
  const tag = reading ? words[1].replace('#', '') : options.tag ?? randomBytes(3).toString('hex');
  const read = () => rpc(self(), 'dot.chat', { action: 'read', id, tag });
  let now;
  if (reading) now = await read();
  else {
    try { now = await rpc(self(), 'dot.chat', { action: 'send', id, tag, text: words.join(' ') }); }
    catch (error) { throw new Error(`${error.message}\nTo try again safely, repeat the same text with --tag ${tag}.`); }
  }
  // Wait for Dot's chat to show the message, then for the first reply.
  const start = Date.now(), had = reading && wait ? now.replies.length : 0;
  let told = reading;
  for (;;) {
    if (!told && now.sent) { print(`Sent to Dot #${tag}`); told = true; }
    if (now.replies.length > had || Date.now() - start >= (now.sent ? wait : Math.max(wait, 25)) * 1000) break;
    await new Promise((r) => setTimeout(r, pause));
    now = await read();
  }
  for (const text of now.replies) print(`Dot: ${text}`);
  if (!now.sent) print(`Dot does not have message #${tag} yet. Helm keeps it and sends it when it can.${now.problem ? `\n${now.problem}` : ''}`);
  else if (now.replies.length <= had) print(`No new reply yet. Helm sends it to this chat when Dot answers. To look now: helm dot read ${tag}`);
}
