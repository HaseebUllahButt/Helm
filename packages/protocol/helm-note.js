/**
 * A message that Helm itself gives the agent, after the owner answered a card
 * that no command waited for (phone.js `messageFor`, shared-keys.js). The
 * agent reads all of it. The owner sees one quiet line, in the app and in
 * search. It is read from the words, because a terminal CLI's own record
 * holds only the words.
 */
const QUOTED = String.raw`(?: \(("(?:[^"\\]|\\.)*")\))?`;
const words = (json) => { try { return json ? JSON.parse(json) : ''; } catch { return ''; } };
const flat = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const ENDS = [
  [/^The owner closed the tab\./, 'You closed the tab.'],
  [/^The owner gave the tab back\./, 'You gave the tab back.'],
  [/^The owner says the step is done\./, 'You said the step is done.'],
  [/^The owner wrote a message/, 'Your message ended the browser step.'],
];
const NOTES = [
  [new RegExp(String.raw`^\[Helm: The browser step is over${QUOTED}\. ?([^\n]*)\]$`),
    (m) => ({ line: ENDS.find(([end]) => end.test(m[2]))?.[1] ?? 'You finished the browser step.' })],
  [new RegExp(String.raw`^\[Helm: The owner cannot do this browser step${QUOTED}\.[^\n]*\](?:\n([\s\S]*))?$`),
    (m) => ({ icon: 'close', line: 'You cannot do this step.', more: m[2] })],
  [new RegExp(String.raw`^\[Helm: The owner declined this action\. Do not do it${QUOTED}\.\](?:\n([\s\S]*))?$`),
    (m) => ({ icon: 'close', line: `You declined this: ${flat(words(m[1]))}`, more: m[2] })],
  [new RegExp(String.raw`^\[Helm: The owner refused your request${QUOTED}\.\](?:\n([\s\S]*))?$`),
    (m) => ({ icon: 'close', line: words(m[1]) ? `You refused this: ${flat(words(m[1]))}` : 'You refused the request.', more: m[2] })],
  [/^\[Helm: The owner approved this exact action, one time\.[^\n]*\]\nAction: ([\s\S]*)\nTarget: ([^\n]*)$/,
    (m) => ({ line: `You approved this one time: ${flat(m[1])} (${flat(m[2])})` })],
  [new RegExp(String.raw`^\[Helm: The owner sent the photo you asked for${QUOTED}\.\]\n(?:[^\n]*[\\/])?([^\n\\/]+)$`),
    (m) => ({ icon: 'image', line: 'You sent a photo.', photo: m[2] })],
  [new RegExp(String.raw`^\[Helm: The owner sent the location you asked for${QUOTED}\.\]\n[^\n]*$`), () => ({ line: 'You sent your location.' })],
  // Never the code, whatever the message holds.
  [new RegExp(String.raw`^\[Helm: The owner sent the sign-in code${QUOTED}\.[\s\S]*$`),
    (m) => ({ line: words(m[1]) ? `You sent the sign-in code for ${flat(words(m[1]))}.` : 'You sent the sign-in code.' })],
  [new RegExp(String.raw`^\[Helm: The owner answered your question${QUOTED}\.\]\n([\s\S]*)$`), (m) => ({ line: `You answered: ${m[2].trim()}` })],
  [/^\[Helm: The owner denied the use of ([^\n]+)\.\]$/, (m) => ({ icon: 'close', line: `You denied the use of ${m[1]}.` })],
  [/^\[Helm: The owner allowed ([^\n]+?) for (the new|this) chat\.[^\n]*\]$/, (m) => ({ line: `You allowed ${m[1]} for ${m[2]} chat.` })],
];
const TAIL = /(?:\s*<helm_(reminder|note|input_number)>[\s\S]*?<\/helm_\1>)+\s*$/;

/** `{ line, icon, photo? }` for a message from Helm, or null when it is anyone else's. */
export function helmNote(text) {
  if (typeof text !== 'string' || !text.trimStart().startsWith('[Helm: The ')) return null;
  const body = text.replace(TAIL, '').trim();
  for (const [shape, say] of NOTES) {
    const match = shape.exec(body);
    if (!match) continue;
    const { icon = 'check', line, more, photo } = say(match);
    return { icon, line: more?.trim() ? `${line}\n${more.trim()}` : line, ...(photo ? { photo } : {}) };
  }
  return null;
}
