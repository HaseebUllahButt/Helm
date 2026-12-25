import { M } from '@helm/protocol';

// Commands that act for the chat that runs them. One that is missing here
// works as if the owner typed it, without the chat's approvals.
export const CHAT_COMMANDS = new Set(['run', 'exec', 'spawn', 'send-task', 'keys', 'sudo', 'phone', 'browser', 'canvas', 'render', 'preview', 'delegate', 'delegate-result', 'say', 'reply', 'messages', 'coworkers', 'handoff', 'transfer', 'dispatch', 'delete', 'share', 'pickup', 'chat-folder']);

/**
 * A Codex chat that Helm rejoined on the account's own Codex server runs its
 * commands without HELM_SESSION_ID: that server keeps the settings of the
 * client that opened the thread. Codex still names the thread in
 * CODEX_THREAD_ID, so find the chat by it. Sangi's brain lost every
 * `helm delegate` to this and started full chats with `helm spawn` instead.
 */
export async function findCodexCaller({ rpc, self, env = process.env }) {
  const thread = env.CODEX_THREAD_ID;
  if (env.HELM_SESSION_ID || !thread) return null;
  let sessions;
  try { ({ sessions = [] } = await rpc(self, M.SESSION_LIST, { includeDelegations: true, thread }, 15_000)); }
  catch { return null; }
  const chat = sessions.find((s) => s.engine === 'codex' && s.engineSessionId === thread && !s.removed);
  if (!chat) return null;
  Object.assign(env, { HELM_SESSION_ID: chat.id, HELM_ENGINE: 'codex',
    ...(chat.profileId ? { HELM_PROFILE_ID: chat.profileId } : {}), ...(chat.cwd ? { HELM_CWD: chat.cwd } : {}) });
  return chat;
}
