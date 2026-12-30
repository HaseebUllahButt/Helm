import { parseAgentArgs } from './delegation.js';
import { historySize } from '@helm/usage/idle-history';
import { newMessageId, numberedDeliveryEnabled, retryableDelivery } from '@helm/protocol/reliable-input';
import { CliInput } from './cli-input.js';
import { newMessageDelivery } from './settings.js';

/** CLI messages inherit a real sender; ordinary owner prompts keep the old say path. */
export async function runMessageCommand(command, args, { rpc, self, findSession,
  senderId = process.env.HELM_SESSION_ID, callerThreadId = process.env.CODEX_THREAD_ID,
  localNumbered = newMessageDelivery, write = console.log } = {}) {
  if (command === 'coworkers') {
    const { options, words } = parseAgentArgs(args, { switches: ['edit', 'clear', 'json'] });
    if (options.edit ? options.clear || !words.length : words.length) throw new Error('Use helm coworkers [--edit <files...> | --clear] [--json].');
    const files = options.edit ? words : options.clear ? [] : undefined;
    const id = senderId || process.env.HELM_NATIVE_SESSION;
    if (files && !id) throw new Error('Share file names from a working Helm chat.');
    const result = await rpc(self, 'session.coworkers', { id, callerThreadId, files, ...(!id && { cwd: process.cwd() }) });
    if (options.json) return write(JSON.stringify(result));
    write(result.folder);
    if (result.files.length) write(`Your files: ${result.files.join(', ')}`);
    for (const a of result.agents) {
      write(`${a.id}  ${a.engine}  ${a.waits ? 'waits for the owner' : a.status}  ${JSON.stringify(a.title)}`);
      if (a.files.length) write(`  Plans to edit: ${a.files.join(', ')}`);
      if (a.overlap.length) write(`  Both of you plan to edit ${a.overlap.join(', ')}. Agree on the changes first.`);
      write(a.contact ? `  helm say ${a.id} -- "text"` : '  This chat cannot receive agent messages.');
    }
    if (!result.agents.length) write('No other agents are working here.');
    return;
  }
  const { options, words } = parseAgentArgs(args, { values: ['message-id'], switches: ['json', 'full-history', 'send-new'] });
  if (command === 'messages') {
    if (words.length > 1 || (!words[0] && !senderId)) throw new Error('helm messages <chat-id> [--json]');
    const target = words[0] ? await findSession(words[0]) : { env: self, session: { id: senderId } };
    const own = target.env === self && target.session.id === senderId;
    const result = await rpc(target.env, 'session.agent-messages', { id: target.session.id,
      ...(own ? { consume: true, ...(callerThreadId ? { callerThreadId } : {}) } : {}) });
    if (options.json) write(JSON.stringify(result));
    else {
      for (const m of result.messages.toReversed()) write(`${m.id}  ${m.asUser ? 'You' : m.from.title} → ${m.to.title} (${m.status})${m.replyTo ? ` · reply to ${m.replyTo}` : ''}\n${m.text}`);
      if (!result.messages.length) write('No agent messages yet.');
      if (result.next) write('This list shows the latest messages. Open Agents for older messages.');
    }
    return;
  }
  if (!senderId) throw new Error('Agent replies run inside a Helm chat. Use helm say <chat-id> <text> for an owner prompt.');
  const [target, ...parts] = words;
  const text = parts.join(' ');
  if (!target || !text.trim()) throw new Error(`helm ${command} <${command === 'reply' ? 'message' : 'chat'}-id> [--message-id <id>] [--full-history] -- "text"`);
  let to, receiverNumbered;
  if (command !== 'reply') {
    const found = await findSession(target);
    to = { env: found.env, id: found.session.id };
    receiverNumbered = found.numberedDelivery === true;
  }
  const note = id => `Use helm ${command} ${target} --message-id ${id} -- <same text>. Use --send-new for a new message.`;
  const route = { id: senderId, to, ...(command === 'reply' ? { replyTo: target } : {}), ...(callerThreadId ? { callerThreadId } : {}) };
  const pending = new CliInput(null, JSON.stringify([self, senderId, command, to?.env, to?.id ?? target]), { note });
  const requestedId = options['message-id'];
  const startNew = options['send-new'];
  const resumesPending = requestedId != null && requestedId === pending.pending();
  const numbered = resumesPending || localNumbered() && (to ? receiverNumbered
    : await numberedDeliveryEnabled((method, params, timeout) => rpc(self, method, { ...params, relay: route }, timeout)));
  if (!numbered) pending.preparePlainSend(startNew);
  const messageId = numbered ? pending.reserve(requestedId, { startNew }) : requestedId ?? newMessageId();
  let result;
  try { result = await rpc(self, 'session.agent-send', { ...route, text, messageId, ...(!numbered ? { legacyDelivery: true } : {}),
    ...(startNew ? { startNew: true } : {}),
    ...(options['full-history'] ? { fullHistory: true } : {}) }, 70_000); }
  catch (error) {
    if (!numbered) throw new Error(`${error.message}\nRetry this same message with: helm ${command} ${target} --message-id ${messageId} -- <same text>`);
    if (!retryableDelivery(error) && error.code !== 'delivery_conflict') pending.clear(messageId);
    throw new Error(`${error.message}\n${note(messageId)}`);
  }
  // A big history whose cache expired: the receiver compacted it first.
  const compacted = result.compacted > 0
    ? ` Its chat was idle with ${historySize(result.compacted)} tokens of history, so Claude compacts that history first. Add --full-history to keep all of it.`
    : '';
  const resolvedId = result.duplicate === true && (result.queued || result.message.accepted === true)
    ? result.message.id : messageId;
  const accepted = result.message.id === resolvedId && (result.message.accepted === true
    || result.delivery?.messageId === resolvedId && result.delivery.accepted === true);
  // Main can finish an older copy of this answer and return its own number.
  const sameReply = command === 'reply' && result.message.replyTo === target
    && result.message.from?.id === senderId && result.message.from?.env === self && result.message.text === text.trim();
  const oldQueueReceipt = !result.delivery && result.message.accepted === undefined && result.message.status === 'delivered'
    && (result.message.id === messageId || sameReply);
  if (result.legacyDelivery || oldQueueReceipt || !numbered && !result.delivery && result.message.accepted === undefined && !result.queued) {
    pending.clear(messageId);
    const status = result.duplicate ? 'already delivered' : 'delivered';
    const { legacyDelivery: _legacy, ...receipt } = result;
    return write(options.json ? JSON.stringify(numbered ? result : receipt) : `Message ${result.message.id ?? messageId} ${status} to ${result.message.to.title}. The receiving agent reads it after its current step.${compacted}`);
  }
  if (result.message.id === resolvedId && (accepted || result.queued)) pending.clear(messageId);
  const status = accepted ? `delivered to ${result.message.to.title}`
    : result.queued ? `is waiting for the agent in ${result.message.to.title}` : 'has no receipt from the agent';
  write(options.json ? JSON.stringify(result) : `Message ${resolvedId} ${status}.${compacted}`);
}
