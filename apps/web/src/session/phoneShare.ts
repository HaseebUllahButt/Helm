/**
 * helm phone (phone.js) on the app side: the way the card reaches its
 * machine, and text the owner shares to Helm from another app.
 *
 * The card sends its answers with its own calls (`phone.give`,
 * `phone.photo`), not with `session.answer`: those are kept in browser
 * storage until they arrive, and a photo or a sign-in code must not be.
 */

type Rpc = (env: string, method: string, params: any, timeout?: number) => Promise<any>;
let current: Rpc | null = null;

/** App.tsx gives its client here when it signs in. */
export function setPhoneRpc(rpc: Rpc | null) { current = rpc; }
export function phoneRpc(): Rpc {
  if (!current) throw new Error('Helm is not connected yet. Try again.');
  return current;
}

const KEY = 'helm.phone-share';
const KEEP_MS = 15 * 60_000;
export const SHARE_EVENT = 'helm:phone-share';

/**
 * The installed app is a share target (manifest.webmanifest): Android opens
 * it as /?share-text=... when the owner shares a text message to Helm. Keep
 * the text for an open sign-in code card, and take it out of the address.
 */
export function takeSharedText(loc: Location = location) {
  let params: URLSearchParams;
  try { params = new URLSearchParams(loc.search); } catch { return; }
  const parts = ['share-title', 'share-text', 'share-url'].map((k) => params.get(k)?.trim()).filter(Boolean);
  if (!parts.length && !params.has('share-text')) return;
  for (const k of ['share-title', 'share-text', 'share-url']) params.delete(k);
  const rest = params.toString();
  try { history.replaceState(history.state, '', loc.pathname + (rest ? `?${rest}` : '') + loc.hash); } catch { /* keep the address */ }
  if (!parts.length) return;
  try { sessionStorage.setItem(KEY, JSON.stringify({ text: parts.join('\n'), at: Date.now() })); } catch { /* no storage: nothing to keep */ }
  try { window.dispatchEvent(new Event(SHARE_EVENT)); } catch { /* not in a page */ }
}

/** Text shared to Helm in the last 15 minutes, or null. */
export function sharedText(): string | null {
  try {
    const held = JSON.parse(sessionStorage.getItem(KEY) ?? 'null');
    if (held && typeof held.text === 'string' && Date.now() - held.at < KEEP_MS) return held.text;
  } catch { /* nothing kept */ }
  return null;
}

export function forgetSharedText() {
  try { sessionStorage.removeItem(KEY); } catch { /* nothing kept */ }
}

/** Money words that stand next to an amount, never next to a code. */
const MONEY = '(?:[$€£₹¥]|\\b(?:pkr|rs|inr|usd|eur|gbp|aed|sar|cad|aud)\\b\\.?)';
const CODE_WORD = '\\b(?:code|otp|pin|passcode|password)\\b';
/** How much a group in a message looks like its code: `before` and `after` are the words around it. */
function codeScore(found: string, before: string, after: string): number {
  const digits = found.replace(/\D/g, ''), parts = /^(\d{1,4})[ -](\d{1,2})[ -](\d{1,4})$/.exec(found)?.slice(1).map(Number);
  // 12-24-2026, 24 12 26 or 2026-12-24.
  const date = parts && Math.min(...parts) <= 12 && (parts[0] > 1900 ? parts[2] <= 31 : parts[0] <= 31 && parts[1] <= 31 && !(parts[2] > 99 && parts[2] < 1900));
  const money = new RegExp(`${MONEY}\\s*$`, 'i').test(before) || new RegExp(`^\\s*${MONEY}`, 'i').test(after);
  let score = date || money ? -6 : 0;
  if (new RegExp(`${CODE_WORD}.{0,20}$`, 'is').test(before)) score += 3;
  if (new RegExp(`(?:\\bis|${CODE_WORD})\\W{0,3}$`, 'i').test(before)) score += 2;
  if (new RegExp(`^.{0,20}${CODE_WORD}`, 'is').test(after)) score += 2;
  if (/^[A-Z]{1,3}-/i.test(found)) score += 2;
  if (digits.length === 6) score += 1;
  if (/^(?:19|20)\d\d$/.test(found) || /[A-Z]/i.test(found.replace(/^[A-Z]{1,3}-/i, ''))) score -= 1;
  return score;
}

/**
 * The code in a pasted or shared text message, without the dashes and spaces
 * inside it. A message can also hold a date, an amount or an order number:
 * the group that stands closest to a word like "code" wins. The whole text
 * when nothing looks like a code. Keep it the same in phone.js.
 */
export function findCode(text: string): string {
  const t = String(text ?? '').trim();
  if (!t) return '';
  if (/^[A-Za-z0-9-]{3,12}$/.test(t)) return t;
  // Up to three letters and a dash can come first (Google writes G-482913).
  const groups = /(?<![\w-]|\d[.,:/])(?:[A-Z]{1,3}-\d{4,10}|\d{2,4}(?:[ -]\d{2,4}){1,3}|\d(?:[ -]\d){3,9}|\d{4,10})(?![\w-]|[.,:/]\d)/gi;
  const words = /(?<![\w/.+-])(?=[A-Z0-9]*\d)(?=[A-Z0-9]*[A-Z])[A-Z0-9]{4,10}(?![\w/+-])/gi;
  let best: { score: number; code: string } | null = null;
  for (const m of [...t.matchAll(groups), ...t.matchAll(words)]) {
    const score = codeScore(m[0], t.slice(0, m.index), t.slice(m.index + m[0].length));
    if (score >= -1 && score > (best?.score ?? -Infinity)) best = { score, code: /^[A-Z]/i.test(m[0]) ? m[0] : m[0].replace(/[ -]/g, '') };
  }
  return best && best.code.length <= 14 ? best.code : t.slice(0, 200);
}

/** What the waiting box says a chat wants. */
export const PHONE_WANTS: Record<string, string> = {
  browserStep: 'needs you in the browser', browserCheck: 'needs a site check', approve: 'needs your approval', ask: 'asks you a question', photo: 'wants a photo', location: 'wants your location', code: 'wants a sign-in code',
};
