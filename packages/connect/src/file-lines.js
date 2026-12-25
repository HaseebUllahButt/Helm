import { createReadStream } from 'node:fs';

/**
 * Read a JSON-lines file one line at a time. Only a line break ends a line:
 * Node's readline also cuts at U+2028 and U+2029, which JSON text may hold,
 * and that turns one saved record into two broken ones.
 */
export async function* fileLines(path) {
  let parts = [];
  const line = () => {
    const text = parts.join('');
    parts = [];
    return text.endsWith('\r') ? text.slice(0, -1) : text;
  };
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    let start = 0;
    for (let cut; (cut = chunk.indexOf('\n', start)) !== -1; start = cut + 1) {
      parts.push(chunk.slice(start, cut));
      yield line();
    }
    if (start < chunk.length) parts.push(chunk.slice(start));
  }
  if (parts.length) yield line();
}
