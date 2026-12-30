import type { Client, Session } from '../client';
import { needsCloneRetry } from '../format';
import { errorMessage, isMissingSavedChat, isSignedOut, missingFolderPath, SAFETY_BLOCK } from '../errors';

export async function dismissError(client: Client, env: string, s: Session) {
  const failure = needsCloneRetry(s) ? { clone: s.clone, updatedAt: s.updatedAt } : { recovery: s.recovery };
  const result = await client.rpc(env, 'session.recovery-action', { id: s.id, action: 'Dismiss', ...failure });
  if (!result.ok) throw new Error('Helm could not dismiss this error. Check the latest update.');
}

/** A task outcome, with a safe message and a way to continue. */
export interface Problem { title: string; text: string; action?: string; changeModel?: boolean; newChat?: 'account' | 'folder' | 'chat'; raw?: string }
type Kind = 'limited' | 'error' | 'interrupted' | 'restart';

function tidy(message: string): string {
  const line = message.split('\n').find((l) => l.trim()) ?? '';
  const t = line
    .replace(/^\s*\w+ exited with code \d+:\s*/i, '')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/\s+([.,:])/g, '$1').replace(/[:\s]+$/, '').replace(/\s+/g, ' ').trim();
  return t.length > 140 ? `${t.slice(0, 139)}…` : t;
}

function resetTime(message: string): string {
  const epoch = message.match(/\|(\d{10})\b/);
  if (epoch) {
    const at = new Date(Number(epoch[1]) * 1000);
    if (!Number.isNaN(at.getTime())) return at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  }
  return message.match(/resets? (?:at )?(\d{1,2}(?::\d{2})?\s*[ap]m)\b/i)?.[1]?.trim() ?? '';
}

export function plainError(message: string, numberedDelivery = false): string {
  return errorMessage(message, { numberedDelivery, fallback: 'The agent stopped before the task finished. Try again.' });
}

const UNKNOWN_SEND = /could not confirm delivery|the agent may have received this message/i;
export const isUnknownSend = (message?: string) => UNKNOWN_SEND.test(message ?? '');
export function canResendProblem(message: string) {
  return !SAFETY_BLOCK.test(message) && !isUnknownSend(message) && !isMissingSavedChat(message);
}

/** Who the failure is about. `signedOut` comes from the machine, not from the words. */
export interface Who { account?: string; machine?: string; signedOut?: boolean }

export function plainProblem(kind: Kind, message: string, numberedDelivery = false, helper = false, who: Who = {}): Problem {
  const raw = message?.trim() || undefined;
  const error = () => plainError(message ?? '', numberedDelivery);
  const signedOut = (): Problem => ({
    title: 'Check this account', action: who.signedOut ? 'Resume' : 'Try again', ...(numberedDelivery && { newChat: 'account' }), raw,
    text: errorMessage(who.signedOut ? 'account_auth_required' : message, { ...who, numberedDelivery }),
  });
  if (who.signedOut) return signedOut();
  if (kind === 'restart') return {
    title: 'Response interrupted', action: 'Continue',
    text: numberedDelivery && /memory/i.test(message) ? error() : 'The agent stopped before this reply finished. Continue from the saved chat.',
    ...(numberedDelivery && { raw }),
  };
  if (kind === 'interrupted') return {
    title: 'Task stopped', action: 'Continue',
    text: raw && !/^the task was stopped\.?$/i.test(raw) ? tidy(raw) : 'You stopped this task.',
  };
  if (kind === 'limited') {
    const when = resetTime(message ?? '');
    if (!numberedDelivery) return {
      title: 'Usage limit reached', action: 'Resume', raw,
      text: when ? `This account’s limit resets at ${when}. Waiting messages stay until you continue.` : 'This account reached its usage limit. Waiting messages stay until you continue.',
    };
    return {
      title: 'Usage limit reached', action: 'Resume',
      changeModel: /free usage limit/i.test(message),
      newChat: 'account',
      raw,
      text: when ? `This account’s limit resets at ${when}. Waiting messages stay until you resume.`
        : /free usage limit/i.test(message) ? 'The free model reached its limit. Choose another model or try again later.'
          : 'Wait for the limit to reset, or start a chat with another account. Waiting messages stay here.',
    };
  }
  if (SAFETY_BLOCK.test(message ?? '')) return { title: 'Blocked for safety', ...(!numberedDelivery && { action: 'Try again' }), text: error(), raw };
  if ((numberedDelivery || helper) && /^(?:Helm did not reconnect|Could not reconnect) to the agent:/i.test(message)) return {
    title: 'Helm lost its link to the agent', action: 'Check connection',
    text: 'The agent may still be working. Helm holds new messages until it can check the agent.', raw,
  };
  if (isUnknownSend(message)) return {
    title: 'Message delivery unknown', action: 'Continue',
    text: 'Check the agent’s work before you send the message again. Continue to release any waiting messages.', raw,
  };
  if (/cannot find the helper process after restart/i.test(message)
    || numberedDelivery && /helper process exited|lost contact with the helper process/i.test(message)) return {
    title: 'Helper stopped', action: 'Continue',
    text: 'The helper stopped before it finished. Continue from its saved chat.', raw,
  };
  const folder = missingFolderPath(message ?? '', numberedDelivery);
  if (folder || numberedDelivery && /folder .*does not exist|could not rebuild this chat.s worktree|cannot find the (?:chat|project) folder|can.t access working directory/i.test(message)) return {
    title: 'Chat folder missing', action: 'Try again', ...(numberedDelivery && { newChat: 'folder' }),
    text: folder ? `Restore the folder ${folder} on the chat’s machine. Then try again.`
      : 'Restore this folder and try again, or choose another folder.', raw,
  };
  if (isMissingSavedChat(message)) return {
    title: 'Saved chat missing', ...(numberedDelivery && { newChat: 'chat' }), text: error(), raw,
  };
  if (isSignedOut(message ?? '') || /missing api key|no api key found|api[_ ]key[_ ](?:has[_ ])?expired/i.test(message)) return signedOut();
  if (/model.*(?:not supported|not enabled|not available|unavailable|at capacity)|does not offer/i.test(message)) return {
    title: 'Model unavailable', action: 'Try again', changeModel: true, text: error(), raw,
  };
  return { title: 'Task failed', action: 'Try again', text: error(), raw };
}
