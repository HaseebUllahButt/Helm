import { Fragment, memo, useContext, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Icon } from '../Icon';
import { highlightCode, loadHighlighting, hasHighlighting } from '../md';
import { NotesPlace, noteLines, useNotes, type DiffNote, type NoteStore } from './diffNotes';

/**
 * Code to read, not edit: a whole file or a diff, drawn as rows with a line
 * number gutter. Wrapped lines stay in the code column instead of running
 * back under the numbers, which is what made diffs hard to read on a phone.
 */

const LANG: Record<string, string> = {
  js: 'js', mjs: 'js', cjs: 'js', jsx: 'jsx', ts: 'ts', mts: 'ts', cts: 'ts', tsx: 'tsx',
  py: 'python', sh: 'bash', bash: 'bash', zsh: 'bash', json: 'json', css: 'css',
  html: 'html', htm: 'html', xml: 'xml', svg: 'xml', go: 'go', rs: 'rust', sql: 'sql',
  yaml: 'yaml', yml: 'yaml', md: 'markdown', diff: 'diff', patch: 'diff',
};
export const langOf = (path: string) => LANG[(/\.([^./]+)$/.exec(path)?.[1] ?? '').toLowerCase()] ?? '';

const escapeHtml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/**
 * Coloured HTML cut into lines. highlight.js spans can cross a newline (a
 * block comment, a long string), so each line closes what is open at its end
 * and the next one reopens it.
 */
function htmlLines(html: string): string[] {
  const lines: string[] = [];
  const open: string[] = [];
  let line = '';
  for (const part of html.split(/(<span[^>]*>|<\/span>|\n)/)) {
    if (part === '\n') { lines.push(line + '</span>'.repeat(open.length)); line = open.join(''); }
    else if (part.startsWith('<span')) { open.push(part); line += part; }
    else if (part === '</span>') { open.pop(); line += part; }
    else line += part;
  }
  lines.push(line);
  return lines;
}

/** One line of HTML per line of `text`, coloured when highlighting is ready. */
function colour(text: string, language: string, ready: boolean): string[] {
  const html = ready && language && text.length <= 400_000 ? highlightCode(text, language) : null;
  return html ? htmlLines(html) : text.split('\n').map(escapeHtml);
}

function useHighlighting() {
  const [ready, setReady] = useState(hasHighlighting);
  useEffect(() => {
    let live = true;
    loadHighlighting().then(() => { if (live) setReady(hasHighlighting()); });
    return () => { live = false; };
  }, []);
  return ready;
}

/** Tabs as two spaces, so indents line up and can be trimmed. */
const untab = (s: string) => s.replace(/^\t+/, (t) => '  '.repeat(t.length));
const indentOf = (s: string) => (s.trim() ? /^ */.exec(s)![0].length : Infinity);

type Row =
  | { kind: 'add' | 'del' | 'ctx'; n: number; text: string }
  | { kind: 'hunk'; n: number; text: string };

/** `@@ -34,6 +34,7 @@ export function x` -> rows with line numbers. File headers are dropped. */
function diffRows(diff: string): Row[] {
  const rows: Row[] = [];
  let oldN = 0, newN = 0, head = true;
  for (const l of diff.split('\n')) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@ ?(.*)$/.exec(l);
    if (hunk) {
      head = false; oldN = Number(hunk[1]); newN = Number(hunk[2]);
      rows.push({ kind: 'hunk', n: newN, text: hunk[3] });
      continue;
    }
    if (head && /^(diff |index |--- |\+\+\+ |new file|deleted file|similarity|rename |old mode|new mode)/.test(l)) continue;
    if (l.startsWith('\\')) continue; // "\ No newline at end of file"
    if (l.startsWith('+')) rows.push({ kind: 'add', n: newN++, text: untab(l.slice(1)) });
    else if (l.startsWith('-')) rows.push({ kind: 'del', n: oldN++, text: untab(l.slice(1)) });
    else if (!head) { rows.push({ kind: 'ctx', n: newN, text: untab(l.slice(1)) }); oldN++; newN++; }
  }
  while (rows.length && rows[rows.length - 1].kind === 'ctx' && !rows[rows.length - 1].text) rows.pop();
  return rows;
}

const SIGN = { add: '+', del: '−', ctx: ' ' };
const mark = (r: Row) => `${r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}${r.text}`;

type LineProps = { i: number; kind: 'add' | 'del' | 'ctx'; n: number; html: string; picked: boolean };
/** Redrawn only when it changes: picking lines in a diff of thousands stays quick. */
const Line = memo(function Line({ i, kind, n, html, picked }: LineProps) {
  return <div data-i={i} className={`cv-row ${kind}${picked ? ' picked' : ''}`}>
    <span className="cv-n" aria-hidden="true">{n}</span>
    <span className="cv-s" aria-label={kind === 'add' ? 'added' : kind === 'del' ? 'removed' : undefined}>{SIGN[kind]}</span>
    <code className="cv-c" dangerouslySetInnerHTML={{ __html: html || ' ' }} />
  </div>;
});

/** The picked rows as a note's place: its lines and its code. */
function placeOf(rows: Row[], a: number, b: number): Pick<DiffNote, 'from' | 'to' | 'side' | 'code'> {
  const picked = rows.slice(Math.min(a, b), Math.max(a, b) + 1).filter((r) => r.kind !== 'hunk');
  const fresh = picked.filter((r) => r.kind !== 'del'), of = fresh.length ? fresh : picked;
  return { from: of[0].n, to: of[of.length - 1].n, side: fresh.length ? 'new' : 'old', code: picked.map(mark).join('\n') };
}
/** The rows a note is on now: the same words, nearest to where they were. Null when they are gone. */
function rowsOf(rows: Row[], note: DiffNote): [number, number] | null {
  const lines = note.code.split('\n');
  let best: [number, number] | null = null, far = Infinity;
  for (let i = 0; i + lines.length <= rows.length; i++) {
    if (rows[i].kind === 'hunk' || !lines.every((line, k) => rows[i + k].kind !== 'hunk' && mark(rows[i + k]) === line)) continue;
    const off = Math.abs(rows[i].n - note.from);
    if (off < far) { far = off; best = [i, i + lines.length - 1]; }
  }
  return best;
}
/** The far end of a pick, stopped before the next part of the file: a note is on lines that follow each other. */
function reach(rows: Row[], a: number, b: number) {
  const step = Math.sign(b - a);
  let at = a;
  while (at !== b && rows[at + step].kind !== 'hunk') at += step;
  return at;
}

const canHover = () => window.matchMedia?.('(hover: hover) and (pointer: fine)').matches ?? true;

/**
 * A diff. `trim` cuts the indent every line shares, so a change deep inside
 * a function starts at the left edge instead of half a phone width in.
 *
 * Under a NotesPlace its lines take notes for the agent: drag or click the
 * line numbers, tap a line, or use the arrow keys and Enter.
 */
export function DiffView({ text, path, wrap, trim = wrap, commit }: { text: string; path: string; wrap: boolean; trim?: boolean; commit?: string }) {
  const ready = useHighlighting();
  const language = langOf(path);
  const rows = useMemo(() => diffRows(text), [text]);
  const html = useMemo(() => {
    // The new side and the old side are each coloured as a whole, so a
    // comment or string that spans lines is coloured right on both.
    const side = (keep: 'add' | 'del') => {
      const picked = rows.filter((r) => r.kind === 'ctx' || r.kind === keep);
      const lines = colour(picked.map((r) => r.text).join('\n'), language, ready);
      return new Map(picked.map((r, i) => [r, lines[i]]));
    };
    const after = side('add'), before = side('del');
    return (r: Row) => after.get(r) ?? before.get(r) ?? escapeHtml(r.text);
  }, [rows, language, ready]);
  const cut = useMemo(() => {
    if (!trim) return 0;
    const n = Math.min(...rows.filter((r) => r.kind !== 'hunk').map((r) => indentOf(r.text)));
    return Number.isFinite(n) ? n : 0;
  }, [rows, trim]);
  const shown = useMemo(() => rows.map((r) => (r.kind === 'hunk' ? '' : trimHtml(html(r), cut))), [rows, html, cut]);

  const place = useContext(NotesPlace);
  const every = useNotes(place?.store);
  const mine = useMemo(() => place ? every.filter((n) => n.path === path && n.root === place.root && n.commit === commit).map((note) => ({ note, at: rowsOf(rows, note) })) : [],
    [every, place, path, commit, rows]);
  const [pick, setPick] = useState<[number, number] | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const drag = useRef<number | null>(null);
  useEffect(() => { setPick(null); drag.current = null; }, [rows]);
  if (!rows.length) return <div className="cv-empty">The text did not change.</div>;

  const store = place?.store;
  /** Writes on the picked lines. An open note with no words yet moves here instead of a second one. */
  const begin = (a: number, b: number) => {
    if (!store || !place) return;
    const empty = store.list().filter((n) => n.draft && !n.text.trim()).map((n) => n.id);
    if (empty.length) store.remove(...empty);
    const id = `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    store.put({ id, root: place.root, path, ...(commit ? { commit } : {}), ...placeOf(rows, a, b), text: '', draft: true });
    setPick(null); setEditing(id);
  };
  const rowAt = (target: EventTarget | null) => {
    const i = Number((target as HTMLElement | null)?.closest?.('.cv-row')?.getAttribute('data-i') ?? NaN);
    return Number.isInteger(i) ? i : null;
  };
  /** The open note here that a next tap can make longer. */
  const openDraft = () => mine.find(({ note, at }) => note.draft && at && note.id === editing);
  const grow = (i: number) => {
    const open = openDraft();
    if (!open?.at || !store) return false;
    const [a, b] = open.at, from = i < a ? reach(rows, a, i) : a, to = i > b ? reach(rows, b, i) : b;
    if ((i < a && from !== i) || (i > b && to !== i)) return false;
    store.put({ ...open.note, ...placeOf(rows, from, to) });
    return true;
  };
  const back = () => body.current?.focus({ preventScroll: true });
  const under = new Map<number, typeof mine>();
  for (const item of mine) { const at = item.at?.[1] ?? -1; under.set(at, [...(under.get(at) ?? []), item]); }
  const lit = [...(pick ? [[Math.min(...pick), Math.max(...pick)]] : []), ...mine.filter((m) => m.note.draft && m.at).map((m) => m.at!)];
  const cards = (at: number) => store && under.get(at)?.map(({ note }) => note.draft || editing === note.id
    ? <NoteEditor key={note.id} note={note} store={store} focus={editing === note.id} onDone={() => { setEditing(null); if (canHover()) back(); }} />
    : <div key={note.id} className="cv-note"><p><b>{at < 0 ? `${noteLines(note)}, changed since` : noteLines(note)}</b>{note.text}</p>
      <button className="iconbtn" aria-label="Edit note" title="Edit note" onClick={() => setEditing(note.id)}><Icon name="edit" size={14} /></button>
      <button className="iconbtn" aria-label="Remove note" title="Remove note" onClick={() => store.remove(note.id)}><Icon name="close" size={14} /></button></div>);

  const digits = String(Math.max(...rows.map((r) => r.n), 1)).length;
  const noteable = store ? {
    tabIndex: 0, role: 'group', 'aria-label': `Changed lines of ${path}. Select lines with the arrow keys and Shift. Press Enter to write a note.`,
    onPointerDown: (e: React.PointerEvent) => {
      if (e.pointerType !== 'mouse' || e.button !== 0 || !(e.target as HTMLElement).closest('.cv-n')) return;
      const i = rowAt(e.target);
      if (i === null) return;
      e.preventDefault();
      if (e.shiftKey && grow(i)) return;
      drag.current = i; setPick([i, i]);
      const move = (m: PointerEvent) => { const to = rowAt(document.elementFromPoint(m.clientX, m.clientY)); if (to !== null) setPick([i, reach(rows, i, to)]); };
      const stop = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', cancel); };
      const up = (u: PointerEvent) => { stop(); if (drag.current === null) return; drag.current = null; const to = rowAt(document.elementFromPoint(u.clientX, u.clientY)); begin(i, to === null ? i : reach(rows, i, to)); };
      const cancel = () => { stop(); drag.current = null; setPick(null); };
      window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', cancel);
    },
    // A finger scrolls first, so only a finished tap picks a line.
    onClick: (e: React.MouseEvent) => {
      const tool = (e.nativeEvent as PointerEvent).pointerType;
      if (tool ? tool === 'mouse' : canHover()) return;
      const i = rowAt(e.target);
      if (i === null || !document.getSelection()?.isCollapsed) return;
      if (!grow(i)) begin(i, i);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      if (e.target !== e.currentTarget || e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === 'Enter' && pick) { e.preventDefault(); begin(...pick); return; }
      if (e.key === 'Escape' && pick) { e.preventDefault(); setPick(null); return; }
      if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
      e.preventDefault();
      const step = e.key === 'ArrowDown' ? 1 : -1;
      let to = pick ? pick[1] + step : Math.max(0, rows.findIndex((r) => r.kind === 'add' || r.kind === 'del'));
      if (!(pick && e.shiftKey)) while (rows[to]?.kind === 'hunk') to += step;
      if (!rows[to]) return;
      setPick(pick && e.shiftKey ? [pick[0], reach(rows, pick[1], to)] : [to, to]);
      body.current?.querySelector(`[data-i="${to}"]`)?.scrollIntoView({ block: 'nearest' });
    },
    onBlur: () => { if (drag.current === null) setPick(null); },
  } : {};
  return (
    <div className={`cv diff-view${wrap ? ' wrap' : ''}${store ? ' takes-notes' : ''}`} style={{ '--cv-digits': `${digits}ch` } as CSSProperties}>
      <div className="cv-in" ref={body} {...noteable}>
        {cards(-1)}
        {rows.map((r, i) => <Fragment key={i}>{r.kind === 'hunk'
          ? <div className="cv-hunk"><span>Line {r.n}</span>{r.text && <code>{r.text.trim()}</code>}</div>
          : <Line i={i} kind={r.kind} n={r.n} html={shown[i]} picked={lit.some(([a, b]) => i >= a && i <= b)} />}{under.has(i) && cards(i)}</Fragment>)}
      </div>
    </div>
  );
}

/** The box under the picked lines. Every letter is saved; the note goes to the message box when it is added. */
function NoteEditor({ note, store, focus, onDone }: { note: DiffNote; store: NoteStore; focus: boolean; onDone: () => void }) {
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focus) box.current?.focus({ preventScroll: true }); box.current?.closest('.cv-note-edit')?.scrollIntoView({ block: 'nearest' }); }, [focus]);
  const add = () => {
    if (!note.text.trim()) return;
    const { draft, ...done } = note;
    store.put(done); onDone();
  };
  const cancel = () => { if (note.draft) store.remove(note.id); onDone(); };
  return <div className="cv-note-edit" onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
    <label><span>{noteLines(note)}{!canHover() && note.draft && !note.text ? ' · tap another line to add it' : ''}</span>
      <textarea ref={box} rows={2} placeholder="Write a note for the agent" value={note.text} onChange={(e) => store.put({ ...note, text: e.target.value })}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!e.shiftKey && canHover()))) { e.preventDefault(); add(); }
          // Escape never throws words away.
          else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (note.text.trim()) box.current?.blur(); else cancel(); }
        }} /></label>
    <div><button className="primary" disabled={!note.text.trim()} onClick={add}>{note.draft ? 'Add to message' : 'Save note'}</button>
      {note.draft && <button className="ghost" onClick={cancel}>{note.text.trim() ? 'Delete' : 'Cancel'}</button>}</div>
  </div>;
}

/** Drops `n` leading spaces from a line of HTML whose first characters are the indent. */
function trimHtml(html: string, n: number): string {
  if (!n) return html;
  let i = 0, dropped = 0, out = '';
  while (i < html.length && dropped < n) {
    if (html[i] === '<') { const end = html.indexOf('>', i); out += html.slice(i, end + 1); i = end + 1; }
    else if (html[i] === ' ') { i++; dropped++; }
    else break;
  }
  return out + html.slice(i);
}

/** A whole file, with `mark` lines (1-based, inclusive) picked out. */
export function FileView({ text, path, wrap, mark }: { text: string; path: string; wrap: boolean; mark?: [number, number] }) {
  const ready = useHighlighting();
  const lines = useMemo(() => colour(text.replace(/\n$/, '').split('\n').map(untab).join('\n'), langOf(path), ready), [text, path, ready]);
  useEffect(() => {
    if (mark) document.getElementById(`cv-line-${mark[0]}`)?.scrollIntoView({ block: 'center' });
  }, [mark, lines.length]);
  return (
    <div className={`cv file-view${wrap ? ' wrap' : ''}`} style={{ '--cv-digits': `${String(lines.length).length}ch` } as CSSProperties}>
      <div className="cv-in">
        {lines.map((l, i) => (
          <div key={i} id={`cv-line-${i + 1}`} className={`cv-row${mark && i + 1 >= mark[0] && i + 1 <= mark[1] ? ' mark' : ''}`}>
            <span className="cv-n" aria-hidden="true">{i + 1}</span>
            <code className="cv-c" dangerouslySetInnerHTML={{ __html: l || ' ' }} />
          </div>
        ))}
      </div>
    </div>
  );
}
