import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Editor, rootCtx, defaultValueCtx, editorViewCtx, editorViewOptionsCtx, parserCtx, remarkCtx, remarkStringifyOptionsCtx, schemaCtx, serializerCtx } from '@milkdown/kit/core';
import type { Ctx } from '@milkdown/kit/ctx';
import { commonmark } from '@milkdown/kit/preset/commonmark';
import { gfm, remarkGFMPlugin } from '@milkdown/kit/preset/gfm';
import { history } from '@milkdown/kit/plugin/history';
import { clipboard } from '@milkdown/kit/plugin/clipboard';
import { Plugin } from '@milkdown/kit/prose/state';
import type { Node } from '@milkdown/kit/prose/model';
import { fixTables } from '@milkdown/kit/prose/tables';
import { $prose, replaceAll } from '@milkdown/kit/utils';
import { openPage, pageText, splitHeader, type OpenPage, type PageCodec } from './pageText';

/** Table rule rows as people write them (`| --- |`), not one dash per cell. Left is the usual side and needs no mark. */
const tidy = (md: string) => md.replace(/^\|(?: *:?-+:? *\|)+ *$/gm, (row) =>
  row.replace(/(:?)-+(:?)/g, (_, left: string, right: string) => `${right && left}---${right}`));
const plainEnds = (text: string) => text.replace(/\r\n?/g, '\n');
const blocksOf = (doc: Node) => { const out: Node[] = []; doc.forEach((node) => { out.push(node); }); return out; };

type Marks = { type: string; position?: { start: { offset?: number }; end: { offset?: number } }; children?: Marks[] };
/** The writer's options, which follow the text that is written. The editor reads this object on each write. */
type WriteStyle = { bullet: '-' | '*' | '+'; bulletOrdered: '.' | ')'; incrementListMarker: boolean; fence: '`' | '~'; rule: '-' };

function pageCodec(ctx: Ctx, style: WriteStyle): PageCodec {
  return {
    read: (markdown) => blocksOf(ctx.get(parserCtx)(markdown)!),
    map(markdown) {
      const links: string[] = [], notes: string[] = [], spans: [number, number][] = [];
      const at = (node: Marks): [number, number] => [node.position!.start.offset!, node.position!.end.offset!];
      const look = (node: Marks, top: boolean) => {
        if (node.type === 'definition') links.push(markdown.slice(...at(node)));
        else if (top) spans.push(at(node));
        if (node.type === 'footnoteDefinition') notes.push(markdown.slice(...at(node)));
        node.children?.forEach((child) => look(child, false));
      };
      (ctx.get(remarkCtx).parse(markdown) as Marks).children?.forEach((node) => look(node, true));
      return { spans, links, notes };
    },
    write(blocks, like) {
      style.bullet = (/^[ \t>]*([-*+])[ \t]+(?![-*_ \t]*$)/m.exec(like)?.[1] ?? '-') as WriteStyle['bullet'];
      const numbers = [...like.matchAll(/^[ \t>]*(\d+)([.)])[ \t]/gm)];
      style.bulletOrdered = numbers[0]?.[2] === ')' ? ')' : '.';
      style.incrementListMarker = !(numbers.length > 1 && numbers[0][1] === numbers[1][1]);
      style.fence = /^[ \t>]*~~~/m.test(like) && !/^[ \t>]*```/m.test(like) ? '~' : '`';
      return tidy(ctx.get(serializerCtx)(ctx.get(schemaCtx).topNodeType.create(null, blocks))).replace(/\n$/, '');
    },
  };
}

/**
 * A Markdown file shown as its page, which the owner reads and types into.
 * Only what the owner types changes in the file: every other line goes back
 * as it was (`pageText`). The header at the top (`---`, name, description)
 * is not Markdown, so it has its own plain box. When the page cannot be found
 * in the file's text, `onPlain` asks for the plain text editor. The page takes
 * focus only when `focus` is set (a new, empty note), so an agent opening a
 * note never pulls the cursor out of the chat. Ctrl/⌘ click opens a link.
 */
export default function PageEditor({ text, label, focus, onChange, onPlain }: {
  text: string; label: string; focus?: boolean;
  onChange: (text: string) => void; onPlain: () => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const editor = useRef<Editor | null>(null);
  // The text the editor shows now, in its two parts, and the page as it was opened.
  const shown = useRef<{ header: string; body: string }>(null!);
  if (!shown.current) { const [header, body] = splitHeader(plainEnds(text)); shown.current = { header, body }; }
  const [header, setHeader] = useState(shown.current.header);
  const headerBox = useRef<HTMLTextAreaElement>(null);
  const opened = useRef<OpenPage | null>(null);
  const codec = useRef<PageCodec | null>(null);
  const replacing = useRef(false);
  const calls = useRef({ onChange, onPlain }); calls.current = { onChange, onPlain };
  const whole = () => shown.current.header + shown.current.body;

  const open = (e: Editor) => {
    const view = e.action((ctx) => ctx.get(editorViewCtx));
    // Make each table whole now. During the first edit it would be a part of what Undo takes back.
    const whole = fixTables(view.state);
    if (whole) view.dispatch(whole.setMeta('addToHistory', false));
    opened.current = openPage(shown.current.body, codec.current!, blocksOf(view.state.doc));
    if (!opened.current) calls.current.onPlain();
  };

  useEffect(() => {
    const root = host.current;
    if (!root) return;
    let alive = true;
    const style: WriteStyle = { bullet: '-', bulletOrdered: '.', incrementListMarker: true, fence: '`', rule: '-' };
    const made = Editor.make()
      .config((ctx) => {
        ctx.set(rootCtx, root);
        ctx.set(defaultValueCtx, shown.current.body);
        ctx.update(remarkStringifyOptionsCtx, (o) => Object.assign(style, o, { ...style }));
        ctx.set(remarkGFMPlugin.options.key, { tablePipeAlign: false });
        ctx.update(editorViewOptionsCtx, (o) => ({
          ...o, attributes: { class: 'md canvas-md', spellcheck: 'true', 'aria-label': label, role: 'textbox', 'aria-multiline': 'true' },
        }));
        codec.current = pageCodec(ctx, style);
      })
      // Each change goes out at once, so Ctrl/⌘ S right after typing saves it.
      .use($prose(() => new Plugin({ view: () => ({ update: (view, before) => {
        // The editor's own fixes while it opens (a table made whole) are not edits.
        if (!opened.current || replacing.current || view.state.doc.eq(before.doc)) return;
        const body = pageText(opened.current, blocksOf(view.state.doc), codec.current!);
        if (body === shown.current.body) return;
        shown.current.body = body;
        calls.current.onChange(whole());
      } }) })))
      .use(commonmark).use(gfm).use(history).use(clipboard);
    made.create().then((e) => {
      if (!alive) { void e.destroy(); return; }
      editor.current = e;
      open(e);
      if (focus) e.action((ctx) => ctx.get(editorViewCtx).focus());
    }).catch(() => { if (alive) calls.current.onPlain(); });
    return () => { alive = false; void editor.current?.destroy(); editor.current = null; };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // The file changed under the editor (the agent wrote it, or the owner chose
  // the new file): show that text instead.
  useEffect(() => {
    if (plainEnds(text) === whole()) return;
    const [head, body] = splitHeader(plainEnds(text));
    const same = body === shown.current.body;
    shown.current = { header: head, body };
    setHeader(head);
    const e = editor.current;
    if (!e || same) return;
    replacing.current = true;
    try { e.action(replaceAll(body, true)); open(e); }
    catch { calls.current.onPlain(); }
    finally { replacing.current = false; }
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps

  // The header box is as tall as its text.
  useLayoutEffect(() => {
    const box = headerBox.current;
    if (!box) return;
    box.style.height = 'auto';
    box.style.height = `${box.scrollHeight}px`;
  }, [header]);
  const mark = header.startsWith('\uFEFF') ? '\uFEFF' : '';
  const boxed = useRef(false);
  if (header.length > mark.length) boxed.current = true;

  return <div className="canvas-body canvas-page-edit"
    onClick={(e) => {
      const link = (e.target as HTMLElement).closest('a');
      if (!link?.href || !(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      window.open(link.href, '_blank', 'noopener');
    }}
    onKeyDown={(e) => {
      // Escape leaves the page instead of closing the canvas.
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); (document.activeElement as HTMLElement | null)?.blur(); }
    }}>
    {boxed.current && <textarea ref={headerBox} className="canvas-header" rows={1} spellCheck={false} aria-label={`Header of ${label}`}
      value={header.slice(mark.length).replace(/\n$/, '')}
      onChange={(e) => {
        const next = mark + (e.target.value && `${e.target.value}\n`);
        shown.current.header = next;
        setHeader(next);
        calls.current.onChange(whole());
      }} />}
    <div ref={host} />
  </div>;
}
