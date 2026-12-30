/**
 * Telling the owner's phone that something is waiting on them.
 *
 * This is the whole point of helm stated in one file: an agent that asks a
 * question four minutes in and then sits idle is the problem, and a
 * notification is the only thing that reaches someone who has walked away
 * from the desk with the app closed.
 *
 * Notification previews carry a short human label, never raw tool input.
 * Full questions, commands and paths belong in the conversation they open.
 */

import { agentLabel, notificationContext, notificationLine } from '@helm/protocol/notifications';

/** "Claude Code has a question · laptop": who, what happened, and where. */
const whoWhere = (session, action) => [`${agentLabel(session?.engine)} ${action}`, session?.machine].filter(Boolean).join(' · ');

/**
 * What the notification should say, from the event the driver produced. The
 * title is the chat, which is what the owner knows it by. A question is the
 * agent's own words and goes under it; a command or a file stays in the chat.
 */
/** helm phone (phone.js): what the owner's phone is asked for. */
export const PHONE_ACTIONS = { browserStep: 'needs you in the browser', browserCheck: 'needs a site check', approve: 'needs your approval', ask: 'asks you a question', photo: 'wants a photo', location: 'wants your location', code: 'wants a sign-in code' };

export function describe(session, event) {
  if (event.phone) {
    const asked = event.phone.type === 'approve' ? 'Review one action in Helm.' : notificationLine(event.phone.question ?? event.reason ?? '');
    return {
      title: notificationContext(session),
      body: [whoWhere(session, PHONE_ACTIONS[event.phone.type] ?? 'needs your phone'), asked].filter(Boolean).join('\n'),
      tag: `helm-${session?.id ?? 'session'}-${event.requestId ?? event.seq ?? ''}`,
      envId: session?.envId ?? null,
      sessionId: session?.id ?? null,
    };
  }
  const question = event.kind === 'question' || !!event.question || !!event.questions?.length;
  const action = question ? 'has a question'
    : event.kind === 'plan' ? 'has a plan for you to check'
      : event.kind === 'command' ? 'wants to run a command'
        : event.kind === 'edit' ? 'wants to change a file' : 'needs your approval';
  const asked = question ? notificationLine(event.questions?.[0]?.question ?? event.question) : '';
  return {
    title: notificationContext(session),
    body: [whoWhere(session, action), asked].filter(Boolean).join('\n'),
    tag: `helm-${session?.id ?? 'session'}-${event.requestId ?? event.seq ?? ''}`,
    envId: session?.envId ?? null,
    sessionId: session?.id ?? null,
  };
}

/**
 * What a waiting prompt is about, for the owner's own screens: the in-app
 * notice and the "Needs you" card. Those are the app, behind its sign-in, so
 * unlike a lock-screen push they can carry the question itself - the first
 * line of it, never the whole tool input.
 */
export function askPreview(event) {
  if (event?.type !== 'permission.request') return null;
  const line = (v) => {
    const t = String(v ?? '').split('\n').find((l) => l.trim())?.replace(/\s+/g, ' ').trim() ?? '';
    return t.length > 120 ? `${t.slice(0, 119)}…` : t;
  };
  // A command of more lines says so: its first line alone can look harmless.
  const commandLine = (v) => { const t = line(v); return /\n\s*\S/.test(v) && !t.endsWith('…') ? `${t} …` : t; };
  // helm phone: the card is answered on its own, so the notice says what it wants.
  if (event.phone) return { kind: 'tool', phone: event.phone.type, text: line(event.phone.question || event.title), more: 0 };
  const question = event.kind === 'question' || !!event.questions?.length;
  const kind = question ? 'question' : ['command', 'edit', 'plan'].includes(event.kind) ? event.kind : 'tool';
  // helm sudo (sudo.js): the notice says the command runs as admin.
  const admin = kind === 'command' && event.tool === 'sudo';
  const text = question ? line(event.questions?.[0]?.question)
    : kind === 'command' ? commandLine((admin ? 'As admin: ' : '') + String(event.detail ?? '').trim())
    : kind === 'edit' ? line(event.title)
    : kind === 'plan' ? ''
    : line(event.title || event.tool);
  // A command shown whole can be allowed from the notice; a cut one is read in the chat.
  const whole = kind === 'command' && !admin && !!text && text === String(event.detail ?? '').trim();
  return { kind, text, ...(question && event.questions?.[0]?.multiSelect ? { multiSelect: true } : {}), more: question ? Math.max(0, (event.questions?.length ?? 1) - 1) : 0, ...(whole ? { whole } : {}) };
}

/** A page in the chat's browser shows a CAPTCHA: the owner solves it, and the agent waits. */
export function describeCaptcha(session, tag) {
  return {
    title: notificationContext(session), body: [whoWhere(session, 'needs you to solve a CAPTCHA'), 'Look for the pointer in the browser.'].join('\n'),
    tag, envId: session?.envId ?? null, sessionId: session?.id ?? null,
  };
}

/** The owner chose "Remind me there" on the phone: this computer has the tab in front. */
export function describeReminder(session, tag, note = '') {
  return {
    title: notificationContext(session), body: ['Finish this in the browser tab in front.', notificationLine(note)].filter(Boolean).join('\n'),
    tag, envId: session?.envId ?? null, sessionId: session?.id ?? null,
  };
}

/** A finished chat: its name, then the first line of what the agent said last. */
export function describeDone(session, at = Date.now(), reply = '') {
  return {
    title: notificationContext(session), body: [whoWhere(session, 'finished'), notificationLine(reply)].filter(Boolean).join('\n'),
    tag: `helm-done-${session.id}-${at}`, envId: session.envId ?? null, sessionId: session.id,
  };
}
