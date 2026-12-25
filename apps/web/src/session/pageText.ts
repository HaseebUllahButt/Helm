import type { Node } from '@milkdown/kit/prose/model';

/**
 * Keeps a Markdown file as its owner wrote it. The page editor holds a tree,
 * not text, and its writer has one style of its own. So the file is cut into
 * its top blocks: a block that did not change goes back letter by letter, and
 * in a changed block only the typed part goes into the old text. The result
 * is read again, and a smaller change wins only when it says what the page says.
 */

/** A range of the old list and the range of the new list that replaces it. */
type Change = [from: number, to: number, newFrom: number, newTo: number];

/** The changed ranges between two lists (Myers, in steps, so a long and very different text stays fast). */
export function changes(a: string[], b: string[], step = 400): Change[] {
  const out: Change[] = [];
  let from = 0, start = 0, end = a.length, stop = b.length;
  while (end > 0 && stop > 0 && a[end - 1] === b[stop - 1]) { end--; stop--; }
  const add = (c: Change) => {
    const last = out.at(-1);
    if (last && last[1] === c[0] && last[3] === c[2]) { last[1] = c[1]; last[3] = c[3]; } else out.push(c);
  };
  while (from < end || start < stop) {
    const n = end - from, m = stop - start;
    if (!n || !m) { add([from, end, start, stop]); break; }
    const max = Math.min(n + m, step), mid = max + 1, reach = new Int32Array(2 * max + 3), trace: Int32Array[] = [];
    let far = [0, 0], depth = 0;
    for (let d = 0; d <= max; d++) {
      trace.push(reach.slice(mid - d - 1, mid + d + 2));
      far = [0, 0]; depth = d;
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && reach[mid + k - 1] < reach[mid + k + 1]) ? reach[mid + k + 1] : reach[mid + k - 1] + 1;
        while (x < n && x - k < m && a[from + x] === b[start + x - k]) x++;
        reach[mid + k] = x;
        if (x <= n && x - k <= m && 2 * x - k > far[0] + far[1]) far = [x, x - k];
        if (x >= n && x - k >= m) break;
      }
      if (far[0] === n && far[1] === m) break;
    }
    const path: Change[] = [];
    for (let d = depth, [x, y] = far; d > 0; d--) {
      const at = (k: number) => trace[d][k + d + 1], k = x - y;
      const down = k === -d || (k !== d && at(k - 1) < at(k + 1));
      const px = at(down ? k + 1 : k - 1), py = px - (down ? k + 1 : k - 1);
      path.push([from + px, from + px + (down ? 0 : 1), start + py, start + py + (down ? 1 : 0)]);
      x = px; y = py;
    }
    path.reverse().forEach(add);
    from += far[0]; start += far[1];
  }
  return out;
}

const words = (s: string) => s.match(/[\p{L}\p{N}]+|[ \t]+|[^]/gu) ?? [];
type Style = { source: string[]; written: string[]; changes: Change[] };

/**
 * What the owner typed (`next`, in the editor's style) put into the file's own
 * text. Where the file's style and the typed text differ at one place, the
 * typed text wins. `touch` says what happens where they only meet.
 */
function typedInto({ source, written, changes: style }: Style, next: string[], typed: Change[], touch: 'after' | 'before' | 'win') {
  const all = [...style.map((at) => ({ at, mine: false })), ...typed.map((at) => ({ at, mine: true }))].sort((a, b) =>
    a.at[0] - b.at[0]
    || Number(a.at[1] > a.at[0]) - Number(b.at[1] > b.at[0])
    || (Number(a.mine) - Number(b.mine)) * (touch === 'before' ? -1 : 1));
  let out = '', done = 0;
  for (let i = 0; i < all.length;) {
    const from = all[i].at[0];
    let to = all[i].at[1], j = i + 1;
    while (j < all.length && (all[j].at[0] < to || (touch === 'win' && all[j].at[0] === to))) to = Math.max(to, all[j++].at[1]);
    const group = all.slice(i, j), mine = group.filter((g) => g.mine);
    const use = mine.length ? mine : group, first = use[0].at, last = use[use.length - 1].at;
    out += written.slice(done, from).join('')
      + (mine.length ? next : source).slice(first[2] - (first[0] - from), last[3] + (to - last[1])).join('');
    done = to; i = j;
  }
  return out + written.slice(done).join('');
}

/** What a block says, without the marks the editor adds and the spaces Markdown cannot hold. */
const said = new WeakMap<Node, string>();
export function meaning(node: Node): string {
  const known = said.get(node);
  if (known !== undefined) return known;
  const { id: _id, label: _label, listType: _type, spread: _spread, ...rest } = node.attrs;
  const attrs: Record<string, unknown> = rest;
  // A table column with no side is on the left, and the browser can write it so.
  if (attrs.alignment === 'left') attrs.alignment = null;
  let parts: string[] = [];
  if (node.isTextblock && !node.type.spec.code) {
    const text: [marks: string, text: string][] = [];
    const add = (marks: string, t: string) => {
      const last = text.at(-1);
      if (t && last?.[0] === marks) last[1] += t; else if (t) text.push([marks, t]);
    };
    node.forEach((child) => {
      const marks = JSON.stringify(child.marks.map((m) => [m.type.name, m.attrs]));
      // A line end in the text is an inline break when it is read again.
      if (child.attrs.isInline) { add('[]', '\n'); return; }
      if (!child.isText) { add(`${marks}${child.type.name}`, meaning(child)); return; }
      // Bold and other marks cannot start or end with a space, so the writer puts it outside.
      const [, before, inside, after] = /^(\s*)([^]*?)(\s*)$/.exec(child.text!)!;
      if (child.marks.some((m) => m.type.spec.code)) add(marks, child.text!);
      else { add('[]', before); add(marks, inside); add('[]', after); }
    });
    // Markdown drops the spaces at the two ends of a line.
    text.forEach((t, i) => {
      if (!i || /hardbreak$/.test(text[i - 1][0])) t[1] = t[1].trimStart();
      if (i === text.length - 1 || /hardbreak$/.test(text[i + 1][0])) t[1] = t[1].trimEnd();
    });
    // The browser can turn a line end in inline code into a space.
    parts = text.filter(([, t]) => t).map(([m, t]) => `${m}\u0001${m === '[]' ? t.replace(/[ \t]*\n[ \t]*/g, '\n') : t.replace(/\n/g, ' ')}`);
  } else if (node.isText || node.type.spec.code) parts = [node.textContent];
  else {
    node.forEach((child) => { parts.push(meaning(child)); });
    // The editor makes a short table row whole. Its empty cells are not an edit.
    if (/table.*row/.test(node.type.name)) while (parts.length && !node.child(parts.length - 1).textContent && node.child(parts.length - 1).content.size <= 2) parts.pop();
  }
  const out = `${node.type.name}${JSON.stringify(attrs)}\u0002${parts.join('\u0003')}\u0004`;
  said.set(node, out);
  return out;
}

/** Where each top block of a text is. `links` are link targets, which the page does not show. `notes` are footnotes. */
export interface PageMap { spans: [from: number, to: number][]; links: string[]; notes: string[] }
/** The editor's reader and writer. The writer copies the list and code style of `like`. */
export interface PageCodec { read(markdown: string): Node[]; map(markdown: string): PageMap; write(blocks: Node[], like: string): string }
export interface OpenPage extends PageMap { text: string; blocks: Node[]; styles: Map<string, Style> }

/** The header between two `---` lines at the top of a file, with its line end. Programs read it. */
export function splitHeader(text: string): [header: string, body: string] {
  const found = /^\uFEFF?(---|\+\+\+)[ \t]*\n(?=(?:#.*\n)*"?[\w.$-]+"?[ \t]*(?::\s|=)|\1)(?:[^]*?\n)??(?:\1|\.\.\.)[ \t]*(?:\n|$)/.exec(text)?.[0]
    ?? (text.startsWith('\uFEFF') ? '\uFEFF' : '');
  return [found, text.slice(found.length)];
}

const isEmpty = (blocks: Node[]) => blocks.every((b) => b.type.name === 'paragraph' && !b.content.size);

/** Opens a page. Null when Helm cannot find the page's blocks in the text: then only plain text is safe. */
export function openPage(text: string, codec: PageCodec, shown: Node[]): OpenPage | null {
  const map = codec.map(text), read = codec.read(text), styles = new Map();
  if (!map.spans.length) return isEmpty(shown) ? { ...map, blocks: [], text, styles } : null;
  if (map.spans.length !== read.length || shown.length !== read.length) return null;
  if (shown.some((b, i) => meaning(b) !== meaning(read[i]))) return null;
  // The shown blocks: the editor can have made a table whole, and that is not an edit.
  return { ...map, blocks: shown, text, styles };
}

/** The file's text for the page as it is now: the opened text with only the typed changes in it. */
export function pageText(page: OpenPage, now: Node[], codec: PageCodec): string {
  const { text, spans, blocks } = page, count = blocks.length;
  // An empty line is only the place where the owner types next. The writer would put `<br />` there.
  if (!blocks.some((b) => isEmpty([b]))) now = now.filter((b) => !isEmpty([b]));
  const want = now.map(meaning), runs = changes(blocks.map(meaning), want);
  if (!runs.length) return text;
  if (!now.length) return page.links.length ? `${page.links.join('\n')}\n` : '';
  if (!count) return codec.write(now, text) + (text.trim() ? `\n\n${text.trimStart()}` : '\n');

  const source = (from: number, to: number) => (from < to ? text.slice(spans[from][0], spans[to - 1][1]) : '');
  /** What is between a block and the next one. The file's start and end count too. */
  const gap = (i: number) => text.slice(i < 0 ? 0 : spans[i][1], spans[i + 1]?.[0] ?? text.length);
  const blank = (between: string) => /\n[ \t]*\n/.test(between);

  /** The texts that can stand for a changed range, the smallest change first. */
  function* bodies([from, to, a, b]: Change): Generator<string> {
    if (a === b) { yield ''; return; }
    const old = source(from, to), plain = codec.write(now.slice(a, b), old || text);
    if (old) {
      const key = `${from}:${to}`;
      let style = page.styles.get(key);
      if (!style) {
        const s = words(old), w = words(codec.write(blocks.slice(from, to), old));
        page.styles.set(key, style = { source: s, written: w, changes: changes(w, s) });
      }
      const next = words(plain), { written } = style;
      const typed = changes(written, next).filter(([w, wEnd, n, nEnd]) =>
        !(written.slice(w, wEnd).join('') === '\n' && next.slice(n, nEnd).join('') === ' '));
      for (const touch of ['after', 'before', 'win'] as const) yield typedInto(style, next, typed, touch);
    }
    yield plain;
  }

  /** The space before and after a changed range. `apart` puts a blank line where the file has none. */
  const around = ([from, to, a, b]: Change, apart: boolean): [string, string] => {
    const before = gap(from - 1), after = gap(to - 1);
    const open = (between: string) => (apart && !blank(between) ? `${between.trimEnd()}\n\n` : between);
    if (from === to) return from ? ['\n\n', to < count && !blank(after) ? '\n\n' : after] : [before, '\n\n'];
    if (a < b) return [from ? open(before) : before, to < count ? open(after) : after];
    if (to === count) return ['', from ? after : ''];
    return ['', !from ? before : before.trim() ? before + after : after.trim() || !blank(before) ? after : before];
  };

  // A block that names a link target or a footnote needs it to be read on its own.
  const about = [...page.links, ...page.notes].map((t) => `\n\n${t}`).join('');
  type Part = { at: Change; text: string };
  /** The new text of a changed range: the first one that says what the page says, read with the blocks next to it. */
  const fit = (at: Change, least: boolean): Part | null => {
    const [from, to, a, b] = at, first = from ? from - 1 : 0, last = Math.min(to + 1, count);
    const meant = [...blocks.slice(first, from).map(meaning), ...want.slice(a, b), ...blocks.slice(to, last).map(meaning)];
    const tried = [...new Set([false, true].map((apart) => around(at, apart).join('\0')))].map((x) => x.split('\0'));
    for (const [before, after] of tried) for (const body of bodies(at)) {
      const part = before + body + after;
      const got = codec.read(source(first, from) + part + source(to, last) + about);
      if (got.length === meant.length + page.notes.length && meant.every((m, i) => meaning(got[i]) === m)) return { at, text: part };
    }
    if (!least) return null;
    const [before, after] = tried[0];
    return { at, text: before + bodies(at).next().value + after };
  };

  let parts = runs.map((run) => fit(run, false));
  if (parts.includes(null)) {
    // Some neighbours only stay apart when they are written together (two lists in a row).
    const wide: Change[] = [];
    for (const [from, to, a, b] of runs) {
      const before = from && a ? 1 : 0, next = to < count && b < now.length ? 1 : 0;
      const last = wide.at(-1);
      if (last && from - before <= last[1]) { last[1] = to + next; last[3] = b + next; }
      else wide.push([from - before, to + next, a - before, b + next]);
    }
    const together = wide.map((run) => fit(run, false));
    parts = together.includes(null) ? parts.map((part, i) => part ?? fit(runs[i], true)) : together;
  }

  let out = parts[0]!.at[0] ? gap(-1) : '', done = 0;
  for (const { at: [from, to], text: part } of parts as Part[]) {
    out += source(done, from) + part;
    done = to;
  }
  if (done < count) out += source(done, count) + gap(count - 1);
  // A link target stays, also when the text around it went away.
  const lost = page.links.filter((link) => !out.includes(link));
  return lost.length ? `${out.trimEnd()}\n\n${lost.join('\n')}\n` : out;
}

/** Puts the file's own line ends back into text from an edit box, which has only plain ones. */
export function keepLineEnds(was: string, text: string): string {
  if (!was.includes('\r')) return text;
  const cut = (s: string) => s.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const bare = (line: string) => line.replace(/[\r\n]+$/, '');
  const old = cut(was), now = cut(text), usual = was.includes('\r\n') ? '\r\n' : '\r';
  let out = '', at = 0, done = 0;
  const line = (i: number, from?: string) => { out += bare(now[i]) + (now[i] === bare(now[i]) ? '' : (from && from.slice(bare(from).length)) || usual); };
  for (const [from, to, a, b] of [...changes(old.map(bare), now.map(bare)), [old.length, old.length, now.length, now.length]]) {
    while (done < a) line(done++, old[at++]);
    // A line typed over keeps its line end.
    while (done < b) line(done, old[Math.min(from + done++ - a, to - 1)]);
    at = to;
  }
  return out;
}
