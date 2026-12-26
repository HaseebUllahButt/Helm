/**
 * Has this record changed since it was last encoded? The chat list and its
 * saved file ask that of every chat, several times a minute. Encoding each
 * chat to find out was most of their cost.
 *
 * Records change in place, so a reference proves nothing. A trace is the
 * record laid out flat: its keys and values in order, sharing the text itself,
 * so long unchanged text costs one comparison of a pointer. Anything doubtful
 * (another key order, a Date) counts as changed, which only costs an encoding.
 */
const OPEN = Symbol('{'), CLOSE = Symbol('}'), LIST = Symbol('[');

const plain = (v) => {
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};

function write(value, out) {
  if (value === null || typeof value !== 'object') out.push(value);
  else if (Array.isArray(value)) {
    out.push(LIST, value.length);
    for (let i = 0; i < value.length; i++) write(value[i], out);
  } else if (plain(value)) {
    out.push(OPEN);
    for (const key in value) { out.push(key); write(value[key], out); }
    out.push(CLOSE);
  } else out.push(NaN); // equal to nothing, itself included
}

export function traceJson(value) {
  const out = [];
  write(value, out);
  return out;
}

let at = 0;
function matches(value, saved) {
  if (value === null || typeof value !== 'object') return saved[at++] === value;
  if (Array.isArray(value)) {
    if (saved[at++] !== LIST || saved[at++] !== value.length) return false;
    for (let i = 0; i < value.length; i++) if (!matches(value[i], saved)) return false;
    return true;
  }
  if (saved[at++] !== OPEN || !plain(value)) return false;
  for (const key in value) if (saved[at++] !== key || !matches(value[key], saved)) return false;
  return saved[at++] === CLOSE;
}

export function sameJson(saved, value) {
  at = 0;
  return matches(value, saved) && at === saved.length;
}
