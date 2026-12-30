/**
 * Finding words in a chat, the same way on the machine and on the device.
 *
 * The machine searches the saved text and the device marks the text on
 * screen, so both must see the same words: Markdown signs do not show, and a
 * line end is a space.
 */

/** A reply as it reads on screen: no Markdown signs, no link addresses. */
export function readable(text) {
  return String(text ?? '')
    .replace(/!?\[([^\]\n]*)\]\([^)\s]*(?:\s+"[^"\n]*")?\)/g, '$1')
    .replace(/^[ \t]*(?:```|~~~).*$/gm, ' ')
    .replace(/^[ \t]*(?:#{1,6}|>+|[-*+])[ \t]+/gm, '')
    .replace(/\*\*|__|~~|`/g, '')
    .replace(/(^|[\s(])\*(?=\S)|(\S)\*(?=[\s).,;:!?]|$)/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
}

/** Small letters, each in its old place: a place found here is a place in the text. */
export function foldCase(text) {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  let out = '';
  for (let i = 0; i < text.length; i++) { const c = text[i].toLowerCase(); out += c.length === 1 ? c : text[i]; }
  return out;
}

/** The words typed, ready to look for. Empty when there is nothing to find. */
export const findQuery = (query) => foldCase(String(query ?? '').replace(/\s+/g, ' ').trim());

/** Each place `needle` starts in a text that `foldCase` made. */
export function places(folded, needle) {
  const out = [];
  if (needle) for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + needle.length)) out.push(at);
  return out;
}
