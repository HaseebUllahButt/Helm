import { errorMessage } from '../errors';
import { Suspense, createContext, lazy, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Client, Environment, Session } from '../client';
import { Icon } from '../Icon';
import { Markdown } from '../Markdown';
import { ago } from '../screens/common';
import { openDock } from './chatPanels';
import { FileView } from './CodeView';
import { FolderList } from './Files';
import { keepLineEnds } from './pageText';
import { DOCK_WIDTH, SideDock, readLocal, useWide, writeLocal } from './SideDock';
import { downloadOriginal, liveUrl, readPieces, saveNamed, saveVisual, usePdfPages, useVisualHtml, VisualFrame, type VisualReader } from './VisualReply';
import type { Visual } from './types';

// The page editor is large; it loads the first time a note is edited.
const PageEditor = lazy(() => import('./PageEditor'));

/**
 * The canvas: a column beside the chat for the project's notes and docs. It
 * opens on the markdown files, shows one as a page, and edits it in place.
 * The agent and the owner can both change a file: the canvas follows the
 * agent's edits while the owner has none, and a save never overwrites a
 * change it did not see. Edits save themselves a moment after typing stops
 * and when the file closes; the canvas speaks up only when a save fails.
 * It also shows pages: a visual the owner moves here, or one the agent sends
 * with `helm canvas`, saved or live. Its first screen lists the chat's pages
 * above the notes, so Back from a page always lands somewhere useful.
 */

interface Tree { root: string; absoluteRoot?: string; start: string; files: string[]; secret: string[]; truncated: boolean }
interface FileText { path: string; size?: number; text?: string; hash?: string; truncated?: boolean; binary?: boolean; hidden?: boolean; same?: boolean }
type Saved = { path: string; hash?: string; size?: number; conflict?: boolean; gone?: boolean; exists?: boolean };
/** A page the agent showed in this chat, and when. */
export type CanvasPageItem = { visual: Visual; at: number };
/** The chat's pages, newest first, each once. */
export function chatPages(found: (CanvasPageItem | null | undefined)[]): CanvasPageItem[] {
  const seen = new Set<string>();
  return found.filter((p): p is CanvasPageItem => !!p).reverse().filter((p) => !seen.has(p.visual.ref) && !!seen.add(p.visual.ref));
}

const openKey = (env: string, session: string) => `helm.canvas.${env}:${session}`;
const OPEN_EVENT = 'helm:canvas';
/** How often an open file is checked for the agent's edits. Only a hash travels when nothing changed. */
const WATCH_MS = 2000;
/** How long typing must pause before the canvas saves. */
const AUTOSAVE_MS = 700;

const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const isMarkdown = (p: string) => /\.(md|mdx|markdown)$/i.test(p);
/** Unsaved edits, by machine, folder and file, for as long as the app is open. */
const drafts = new Map<string, { text: string; base: FileText }>();
const draftKey = (env: string, cwd: string, path: string) => `${env}\0${cwd}\0${path}`;
/** Saves on their way, by draft. A save goes on after its file closes, and the file can open again during it. */
const saves = new Map<string, Promise<void>>();
/** The open files, by draft. An open file saves its own newer text. */
const openFiles = new Map<string, number>();
// Closing the app while text is not saved asks first, also when its file is closed.
globalThis.window?.addEventListener('beforeunload', (e) => { if (drafts.size) e.preventDefault(); });

/** Ctrl/Cmd+Shift+D: D for document. */
export function isCanvasKey(e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'> & { isComposing?: boolean }) {
  return (e.ctrlKey || e.metaKey) && e.shiftKey && !e.altKey && !e.isComposing && e.key.toLowerCase() === 'd';
}

/** Ask the chat on screen to show a file in its canvas: a file name in the chat does this. */
export const openInCanvas = (path: string) => window.dispatchEvent(new CustomEvent(OPEN_EVENT, { detail: { path } }));

/**
 * What the canvas shows: one file or one page, never both. `seen` is the
 * agent's last canvas request already acted on, so a canvas the owner closed
 * stays closed until the agent asks again. Closing also tells the chat, so
 * other devices and browsers do not open that ask either.
 */
type CanvasState = {
  open: boolean; path: string | null; visual: Visual | null; seen?: string;
  /** The project of a file opened from Git, when that is not the chat's folder. Kept until the canvas closes. */
  cwd?: string;
};
const isVisual = (v: any): v is Visual => !!v && typeof v.ref === 'string' && typeof v.title === 'string';
function loadCanvas(key: string): CanvasState {
  try {
    const v = JSON.parse(readLocal(key) || '');
    return { open: !!v.open, path: typeof v.path === 'string' ? v.path : null, visual: isVisual(v.visual) ? v.visual : null, seen: typeof v.seen === 'string' ? v.seen : undefined, cwd: typeof v.cwd === 'string' ? v.cwd : undefined };
  } catch { return { open: false, path: null, visual: null }; }
}

/** Whether the canvas is open and on what, remembered per chat on this device. */
export function useCanvas(client: Client, env: Environment, session: Session, enabled = true) {
  const key = openKey(env.id, session.id);
  const [held, setStateRaw] = useState(() => ({ key, ...loadCanvas(key) }));
  // Another chat in the same screen starts from its own canvas, never this one's.
  let state: CanvasState = held;
  if (held.key !== key) { state = loadCanvas(key); setStateRaw({ key, ...state }); }
  const now = useRef(state); now.current = state;
  const request = enabled ? session.canvas : undefined;
  const ask = useRef(request); ask.current = request;
  const set = useCallback((next: CanvasState) => {
    const was = now.current;
    if (!next.open && next.cwd) next = { ...next, cwd: undefined };
    now.current = next; setStateRaw({ key, ...next }); writeLocal(key, JSON.stringify(next));
    const r = ask.current;
    if (was.open && !next.open && r?.requestId && !r.closed) {
      client.rpc(env.id, 'session.canvas-closed', { id: session.id, requestId: r.requestId }, 15_000).catch(() => {});
    }
  }, [key, client, env.id, session.id]);
  // The agent asked to show something: it opens, closed or not, once per ask,
  // unless the owner already closed that ask on another device.
  useEffect(() => {
    if (!request?.requestId || request.requestId === now.current.seen) return;
    const seen = request.requestId;
    if (request.closed) set({ ...now.current, seen });
    else if (isVisual(request.visual)) set({ open: true, path: null, visual: request.visual, seen });
    else if (typeof request.path === 'string' && request.path) set({ open: true, path: request.path, visual: null, seen });
    else set({ ...now.current, seen });
  }, [request?.requestId, set]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!enabled) return;
    const onKey = (e: KeyboardEvent) => {
      if (!isCanvasKey(e) || (e.target as HTMLElement | null)?.closest?.('.xterm')) return;
      // Stops Chrome's "bookmark all tabs".
      e.preventDefault();
      if (e.repeat) return;
      const modal = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
      if (modal && !modal.matches('.side-dock')) return;
      set({ ...now.current, open: !now.current.open });
    };
    const onOpen = (e: Event) => { const path = (e as CustomEvent).detail?.path; if (typeof path === 'string' && path) set({ ...now.current, open: true, path, visual: null, cwd: undefined }); };
    window.addEventListener('keydown', onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => { window.removeEventListener('keydown', onKey); window.removeEventListener(OPEN_EVENT, onOpen); };
  }, [enabled, set]);
  const showVisual = useCallback((visual: Visual) => set({ ...now.current, open: true, path: null, visual }), [set]);
  return {
    open: state.open, path: state.path, visual: state.visual, cwd: state.cwd,
    /** A file from the Git panel. */
    openFile: (path: string, cwd?: string) => set({ ...now.current, open: true, path, visual: null, cwd }),
    setOpen: (open: boolean) => set({ ...now.current, open }),
    toggle: () => set({ ...now.current, open: !now.current.open }),
    setPath: (path: string | null) => set({ ...now.current, path, visual: null }),
    showVisual,
    setVisual: (visual: Visual | null) => set({ ...now.current, path: null, visual }),
  };
}

export function Canvas({ client, env, cwd, changed, path, onPath, visual, onVisual, read, pages = [], onClose }: {
  client: Client; env: Environment;
  /** The chat's folder; '' for a quick chat that has none. */
  cwd: string;
  /** Files git says are changed, relative to the project's top folder. */
  changed: string[];
  path: string | null; onPath: (path: string | null) => void;
  /** A page shown instead of a file; it reads saved pages through `read`. */
  visual?: Visual | null; onVisual?: (visual: Visual | null) => void; read?: VisualReader;
  /** The chat's pages, listed on the first screen. */
  pages?: CanvasPageItem[];
  onClose: () => void;
}) {
  const [tree, setTree] = useState<Tree | null>(null);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  // Where the owner was in the list, for the way back from a file.
  const [list, setList] = useState<ListPlace>({ dir: null, query: '' });
  useEffect(() => {
    setTree(null);
    if (!cwd) { setError(NO_FOLDER); return; }
    let live = true;
    let retry: ReturnType<typeof setTimeout> | undefined;
    setError('');
    client.rpc<Tree>(env.id, 'git.files', { cwd }, 30_000)
      .then((t) => {
        if (!live) return;
        if (!Array.isArray(t?.files)) { setError('Update Helm on this machine to show files.'); return; }
        setTree(t);
      })
      .catch((e: any) => {
        if (!live) return;
        if (/not connected|disconnected/i.test(e?.message ?? '')) {
          setError('Waiting for this machine…');
          retry = setTimeout(() => setReload((n) => n + 1), WATCH_MS);
        } else setError(/not a git/i.test(e?.message ?? '') ? NOT_GIT : errorMessage(e, { machine: env.name, fallback: 'Helm cannot list the files.' }));
      });
    return () => { live = false; clearTimeout(retry); };
  }, [client, env.id, cwd, reload]);

  // A file named in the chat may be a full path: find it in the project.
  const shown = useMemo(() => {
    if (!path || !/^[/~]/.test(path)) return path;
    if (!tree) return null;
    const root = path.startsWith('~/') ? tree.root : tree.absoluteRoot ?? tree.root;
    const prefix = `${root.replace(/\/+$/, '')}/`;
    if (!path.startsWith(prefix)) return undefined;
    const rel = path.slice(prefix.length);
    return tree.files.includes(rel) ? rel : undefined;
  }, [path, tree]);
  useEffect(() => { if (shown && shown !== path) onPath(shown); }, [shown, path, onPath]);

  const full = useFullscreen();
  return <SideDock label="Canvas" widthKey={DOCK_WIDTH} className={`canvas${full.on ? ' dock-full' : ''}`} share={0.5} escapeCloses onClose={onClose}>
    <Fullscreen.Provider value={full}>
    {visual ? <CanvasPage key={visual.ref} visual={visual} read={read} onBack={() => onVisual?.(null)} onClose={onClose} />
      : shown === undefined
      ? <div className="canvas-pad"><CanvasHead title="Not in this project" sub={path ?? ''} onBack={() => onPath(null)} onClose={onClose} /><div className="git-state">The canvas cannot open files outside this chat’s project.</div></div>
      : shown
        ? <CanvasFile key={shown} client={client} env={env} cwd={cwd} path={shown} changed={changed.includes(shown)} hidden={!!tree?.secret.includes(shown)} onBack={() => { onPath(null); setReload((n) => n + 1); }} onClose={onClose} />
        : <CanvasPicker env={env} cwd={cwd} tree={tree} error={error} changed={changed} client={client} pages={pages} place={list} onPlace={setList} onPage={(v) => onVisual?.(v)}
            onOpen={onPath} onCreated={(p) => { setReload((n) => n + 1); onPath(p); }} onClose={onClose} />}
    </Fullscreen.Provider>
  </SideDock>;
}

type FullscreenState = { on: boolean; can: boolean; toggle: (from: HTMLElement) => void; leave: () => void };
const Fullscreen = createContext<FullscreenState>({ on: false, can: false, toggle: () => {}, leave: () => {} });

/**
 * The canvas fills the whole screen. Where the browser allows it, the screen
 * itself goes full (no tabs, no bar); elsewhere, as on an iPhone, the canvas
 * covers the window. Escape or the button brings it back beside the chat.
 */
function useFullscreen(): FullscreenState {
  const wide = useWide();
  const [on, setOn] = useState(false);
  const dock = useRef<HTMLElement | null>(null);
  const native = typeof document !== 'undefined' && !!document.fullscreenEnabled;
  const leave = useCallback(() => {
    setOn(false);
    if (document.fullscreenElement && dock.current?.contains(document.fullscreenElement)) document.exitFullscreen().catch(() => {});
  }, []);
  // Closing the canvas while full also leaves full screen.
  useEffect(() => leave, [leave]);
  useEffect(() => {
    if (!on) return;
    const onChange = () => { if (!document.fullscreenElement) setOn(false); };
    // Before every other Escape handler, so Escape leaves full screen and keeps the canvas open.
    const onKey = (e: KeyboardEvent) => { if (e.key !== 'Escape' || e.isComposing || document.querySelector('[aria-modal="true"]:not(.side-dock)')) return; e.preventDefault(); e.stopPropagation(); leave(); };
    document.addEventListener('fullscreenchange', onChange);
    window.addEventListener('keydown', onKey, true);
    return () => { document.removeEventListener('fullscreenchange', onChange); window.removeEventListener('keydown', onKey, true); };
  }, [on, leave]);
  const toggle = useCallback((from: HTMLElement) => {
    if (on) { leave(); return; }
    dock.current = from.closest('.side-dock');
    setOn(true);
    if (native) dock.current?.requestFullscreen?.().catch(() => {});
  }, [on, leave, native]);
  // A phone's canvas already covers the window: the button helps only where the browser can go full screen.
  return { on, can: native || wide, toggle, leave };
}

function FullscreenButton() {
  const full = useContext(Fullscreen);
  if (!full.can) return null;
  const name = full.on ? 'Exit fullscreen' : 'Fullscreen';
  return <button className="iconbtn" aria-label={name} title={full.on ? 'Exit fullscreen (Esc)' : name} aria-pressed={full.on} onClick={(e) => full.toggle(e.currentTarget)}>
    <Icon name={full.on ? 'shrink' : 'expand'} size={17} />
  </button>;
}

/**
 * A page in the canvas. A saved one runs in the same sealed frame as in the
 * chat. A live one is the site itself in its own sandbox, with no access to
 * Helm; sites that refuse to be framed still open in a new tab.
 */
function CanvasPage({ visual, read, onBack, onClose }: { visual: Visual; read?: VisualReader; onBack: () => void; onClose: () => void }) {
  if (visual.kind === 'pdf') return <CanvasPdf visual={visual} read={read} onBack={onBack} onClose={onClose} />;
  const live = visual.url !== undefined, url = liveUrl(visual);
  // Live apps need their own storage and module origin, never Helm's origin.
  const separateOrigin = url && new URL(url).origin !== location.origin;
  const { html, error, retry } = useVisualHtml(read, visual.ref, !live);
  const full = useContext(Fullscreen);
  // A picture saves as the original picture; a page saves as the page.
  const save = useDownload(visual.file && read ? (progress) => downloadOriginal(read, visual, { title: visual.title, extension: 'png', mime: visual.file!.mime }, progress) : html ? async () => saveVisual(html, visual.title, visual.name) : undefined);
  return <div className="canvas-file canvas-page">
    <div className="canvas-pad canvas-top">
      <CanvasHead title={visual.title} sub={live ? url ?? visual.url ?? '' : visual.name ?? 'Page from the agent'} onBack={onBack} onClose={onClose}>
        {url && <a className="files-chip" href={url} target="_blank" rel="noopener noreferrer">Open in new tab</a>}
        {!live && save.button}
      </CanvasHead>
      {save.problem}
    </div>
    {live
      ? url && separateOrigin ? <iframe key={url} className="visual-frame canvas-live" title={visual.title} src={url} sandbox="allow-scripts allow-forms allow-popups allow-same-origin" referrerPolicy="no-referrer" />
        : <div className="git-state bad" role="alert">{url ? 'Open this Helm address in a new tab.' : 'This page address is not allowed.'}</div>
      : html ? <VisualFrame html={html} title={visual.title} expanded onEscape={full.on ? full.leave : onClose} />
      : <div className={`git-state${error ? ' bad' : ''}`} role={error ? 'alert' : 'status'}>
        {error ? <>{error} <button className="files-chip" onClick={retry}>Retry</button></> : 'Loading visual…'}
      </div>}
  </div>;
}

/**
 * A PDF as its page pictures, one under the other. It is read-only: the
 * canvas offers no edit or save. Only pages near the view load, and a page
 * far from it lets its picture go, so a long PDF stays light on a phone.
 */
function CanvasPdf({ visual, read, onBack, onClose }: { visual: Visual; read?: VisualReader; onBack: () => void; onClose: () => void }) {
  const { list, error, retry } = usePdfPages(read, visual.ref);
  // The real PDF, never the page pictures. An older PDF kept no file: no Download.
  const save = useDownload(read && (visual.file || list?.download) ? (progress) => downloadOriginal(read, visual, { title: visual.title, extension: 'pdf', mime: 'application/pdf' }, progress) : undefined);
  const count = list ? list.pages.length === list.total ? `${list.total} ${list.total === 1 ? 'page' : 'pages'}` : `First ${list.pages.length} of ${list.total} pages` : 'PDF';
  return <div className="canvas-file canvas-page">
    <div className="canvas-pad canvas-top">
      <CanvasHead title={visual.title} sub={visual.name ? `${visual.name} · ${count}` : count} onBack={onBack} onClose={onClose}>
        {save.button}
      </CanvasHead>
      {save.problem}
    </div>
    {list ? <div className="canvas-body canvas-pdf" role="document" aria-label={visual.title}>
        {list.pages.map((page, i) => <PdfPage key={i} read={read!} visualRef={visual.ref} index={i} width={page.width} height={page.height} />)}
      </div>
      : <div className={`git-state${error ? ' bad' : ''}`} role={error ? 'alert' : 'status'}>
        {error ? <>{error} <button className="files-chip" onClick={retry}>Retry</button></> : 'Loading PDF…'}
      </div>}
  </div>;
}

/**
 * The Download button and its error line. `start` saves the file; it gets a
 * progress callback for a file that comes in pieces.
 */
function useDownload(start?: (progress: (done: number, size: number) => void) => Promise<void>, { icon = false } = {}) {
  const [saving, setSaving] = useState<number | null>(null);
  const [problem, setProblem] = useState('');
  const run = async () => {
    if (!start || saving !== null) return;
    setSaving(0); setProblem('');
    try { await start((done, size) => setSaving(size ? Math.floor((done / size) * 100) : 0)); }
    catch (err) { setProblem(errorMessage(err, { fallback: 'Helm cannot download this file.' })); }
    finally { setSaving(null); }
  };
  const label = saving === null ? 'Download' : saving ? `Downloading ${saving}%` : 'Downloading…';
  return {
    // A head with View and Edit has no room for words: the icon keeps the file name readable on a phone.
    button: start && (icon
      ? <button className="iconbtn" aria-label={label} title={label} disabled={saving !== null} onClick={() => void run()}><Icon name="download" size={17} /></button>
      : <button className="files-chip" disabled={saving !== null} onClick={() => void run()}>{label}</button>),
    problem: problem && <div className="git-state bad" role="alert">{problem}</div>,
  };
}

/** How far outside the view a page starts to load, and keeps its picture. */
const NEAR = '150% 0px';

function PdfPage({ read, visualRef, index, width, height }: { read: VisualReader; visualRef: string; index: number; width: number; height: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [image, setImage] = useState<string>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(entries => setNear(entries.some(e => e.isIntersecting)), { root: box.current?.closest('.canvas-pdf'), rootMargin: NEAR });
    if (box.current) observer.observe(box.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!near) { setImage(undefined); return; }
    let stale = false;
    setFailed(false);
    read(visualRef, index).then(r => { if (!stale && typeof r.image === 'string' && r.image.startsWith('data:image/')) setImage(r.image); else if (!stale) setFailed(true); })
      .catch(() => { if (!stale) setFailed(true); });
    return () => { stale = true; };
  }, [near, read, visualRef, index]);
  return <div ref={box} className="pdf-page" style={{ aspectRatio: `${width} / ${height}` }} data-page={index + 1}>
    {image ? <img src={image} alt={`Page ${index + 1}`} draggable={false} />
      : <span className="pdf-page-note" role={failed ? 'alert' : undefined}>{failed ? `Helm cannot load page ${index + 1}.` : `Page ${index + 1}`}</span>}
  </div>;
}

function CanvasHead({ title, sub, onBack, onClose, children }: { title: string; sub: ReactNode; onBack?: () => void; onClose: () => void; children?: ReactNode }) {
  return <div className="canvas-head">
    {onBack && <button className="iconbtn" aria-label="Back to the canvas list" title="Back" onClick={onBack}><Icon name="back" size={17} /></button>}
    <div className="canvas-titles"><b>{title}</b><small>{sub}</small></div>
    {children}
    <FullscreenButton />
    {/* The desktop app window has its own cross in this corner: there the canvas shows its panel icon instead. */}
    <button className="iconbtn canvas-close" aria-label="Close canvas" title="Close canvas (Ctrl/⌘ Shift D)" onClick={onClose}><Icon name="close" size={17} className="when-page" /><Icon name="canvas" size={17} className="when-window" /></button>
  </div>;
}

/** Not problems, just what this chat's canvas holds: said quietly, never in red. */
const NO_FOLDER = 'This sketch has no folder, so there are no notes to show.';
const NOT_GIT = 'Notes and docs show here when the chat’s folder is a Git project.';

/** The open folder of the full file list, null for the notes, and the search words. */
type ListPlace = { dir: string | null; query: string };

function CanvasPicker({ client, env, cwd, tree, error, changed, pages, place, onPlace, onPage, onOpen, onCreated, onClose }: {
  client: Client; env: Environment; cwd: string; tree: Tree | null; error: string; changed: string[];
  pages: CanvasPageItem[]; onPage: (visual: Visual) => void;
  place: ListPlace; onPlace: (place: ListPlace) => void;
  onOpen: (path: string) => void; onCreated: (path: string) => void; onClose: () => void;
}) {
  const { query, dir } = place;
  const [naming, setNaming] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const changedSet = useMemo(() => new Set(changed), [changed]);
  const unsaved = (p: string) => drafts.has(draftKey(env.id, cwd, p));
  // Markdown first: the agent's changes and unsaved edits on top, then the chat's own folder, then the rest.
  const docs = useMemo(() => {
    if (!tree) return [];
    const near = tree.start ? `${tree.start}/` : '';
    const rank = (p: string) => (changedSet.has(p) || unsaved(p) ? 0 : near && p.startsWith(near) ? 1 : 2);
    return tree.files.filter(isMarkdown).sort((a, b) => rank(a) - rank(b) || a.split('/').length - b.split('/').length || a.localeCompare(b));
  }, [tree, changedSet]);
  const found = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!tree || !q) return null;
    const byName = tree.files.filter((p) => base(p).toLowerCase().includes(q));
    const byPath = tree.files.filter((p) => !base(p).toLowerCase().includes(q) && p.toLowerCase().includes(q));
    return [...byName, ...byPath].slice(0, 100);
  }, [tree, query]);

  const create = async (name: string) => {
    let rel = name.trim().replace(/^\.?\/+/, '');
    if (!rel) return;
    if (!/\.[^./]+$/.test(rel)) rel += '.md';
    setBusy(true); setProblem('');
    try {
      const r = await client.rpc<Saved>(env.id, 'git.write', { cwd, path: rel, text: '', base: null }, 30_000);
      if (r.exists) { setNaming(null); onOpen(rel); return; }
      setNaming(null); onCreated(rel);
    } catch (e: any) { setProblem(/unknown|not supported/i.test(e?.message ?? '') ? 'Update Helm on this machine to create files here.' : errorMessage(e, { machine: env.name, fallback: 'Helm cannot create the file.' })); }
    finally { setBusy(false); }
  };

  const row = (p: string, showDir = true) => {
    const slash = p.lastIndexOf('/');
    return <button key={p} className="files-row" onClick={() => onOpen(p)} title={p}>
      <span className="files-ic"><Icon name={tree?.secret.includes(p) ? 'lock' : isMarkdown(p) ? 'read' : 'raw'} size={15} /></span>
      <span className="files-name">{base(p)}{showDir && slash > 0 && <small>{p.slice(0, slash)}</small>}</span>
      {unsaved(p) ? <span className="files-meta canvas-unsaved">unsaved</span> : tree?.secret.includes(p) ? <span className="files-meta">hidden</span> : changedSet.has(p) && <span className="files-dot" aria-label="changed" />}
    </button>;
  };
  const LIMIT = 300;
  const quiet = error === NO_FOLDER || error === NOT_GIT;
  const pageList = !found && pages.length > 0 && <>
    <div className="canvas-label">Pictures and pages</div>
    <div className="files-list">
      {pages.map(({ visual, at }) => <button key={visual.ref} className="files-row" onClick={() => onPage(visual)} title={visual.url ?? visual.title}>
        <span className="files-ic"><Icon name={visual.url ? 'web' : 'image'} size={15} /></span>
        <span className="files-name">{visual.title}{visual.url && <small>{visual.url}</small>}</span>
        <span className="files-meta">{ago(at)}</span>
      </button>)}
    </div>
  </>;

  return <div className="canvas-pad">
    <CanvasHead title="Canvas" sub={tree ? `${env.name} · ${tree.root}` : env.name} onClose={onClose}>
      {tree && <button className="files-chip" onClick={() => setNaming(naming === null ? (tree.start ? `${tree.start}/` : '') : null)}><Icon name="plus" size={13} />Create file</button>}
    </CanvasHead>
    {error ? <>{pageList}<div className={`git-state${quiet ? '' : ' bad'}`} role="status">{error}</div></>
      : !tree ? <div className="git-state" role="status">Listing files…</div>
      : <>
        {naming !== null && <form className="canvas-new" onSubmit={(e) => { e.preventDefault(); void create(naming); }}>
          <input autoFocus aria-label="New file name" placeholder="notes/plan.md" value={naming} disabled={busy}
            onChange={(e) => setNaming(e.target.value)} onKeyDown={(e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setNaming(null); } }} />
          <button type="submit" className="files-chip" disabled={busy || !naming.trim()}>{busy ? 'Creating…' : 'Create'}</button>
        </form>}
        {problem && <div className="git-state bad" role="alert">{problem}</div>}
        <label className="files-search">
          <Icon name="search" size={15} />
          <input type="search" placeholder="Find any file" aria-label="Find any file" value={query} onChange={(e) => onPlace({ ...place, query: e.target.value })} />
        </label>
        {dir === null && pageList}
        {found ? <div className="files-list">
          {found.length ? found.map((p) => row(p)) : <div className="git-state">No file matches “{query.trim()}”.</div>}
        </div> : <>
          <div className="segmented canvas-lists" role="group" aria-label="Show">
            <button className={dir === null ? 'on' : ''} aria-pressed={dir === null} onClick={() => onPlace({ ...place, dir: null })}>Notes</button>
            <button className={dir !== null ? 'on' : ''} aria-pressed={dir !== null} onClick={() => { if (dir === null) onPlace({ ...place, dir: tree.start }); }}>All files</button>
          </div>
          {dir !== null ? <>
            <FolderList root={tree.root} files={tree.files} changed={changedSet} dir={dir} onDir={(to) => onPlace({ ...place, dir: to })} row={(p) => row(p, false)} />
            {tree.truncated && <div className="note git-tail">Only the first {tree.files.length.toLocaleString()} files are listed.</div>}
          </> : <>
          <div className="files-list">
            {docs.length ? docs.slice(0, LIMIT).map((p) => row(p)) : <div className="git-state">This folder has no Markdown text files. Select New to create one.</div>}
          </div>
          {docs.length > LIMIT && <div className="note git-tail">{(docs.length - LIMIT).toLocaleString()} more. Search to find them.</div>}
          </>}
        </>}
      </>}
  </div>;
}

const sizeWords = (n = 0) => (n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${Math.round(n / 1024)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`);

function CanvasFile({ client, env, cwd, path, changed, hidden, onBack, onClose }: {
  client: Client; env: Environment; cwd: string; path: string; changed: boolean; hidden: boolean; onBack: () => void; onClose: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const copyPath = () => { void navigator.clipboard?.writeText(path).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1200); }, () => {}); };
  const dkey = draftKey(env.id, cwd, path);
  const [file, setFile] = useState<FileText | 'loading' | { error: string }>(() => drafts.get(dkey)?.base ?? 'loading');
  const [draft, setDraftRaw] = useState<string | null>(() => drafts.get(dkey)?.text ?? null);
  const [editing, setEditing] = useState(() => drafts.has(dkey));
  // The file as it now is on disk, when that moved on under unsaved edits.
  const [theirs, setTheirs] = useState<FileText | null>(null);
  // The page editor cannot keep this file's text as it is, so the plain text editor opens it.
  const [plain, setPlain] = useState(false);
  const [saving, setSaving] = useState(false);
  const [problem, setProblem] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  const savingNow = useRef(false);
  const revision = useRef(0);

  const loaded = typeof file === 'object' && 'text' in file && file.text != null ? file : null;
  const dirty = draft != null && loaded != null && draft !== loaded.text;
  const setDraft = (text: string | null) => {
    if (text != null && loaded?.text != null) text = keepLineEnds(loaded.text, text);
    setDraftRaw(text);
    // Text put back as it was during a save is still a change from what that save writes.
    if (text == null || (loaded && text === loaded.text && !saves.has(dkey))) drafts.delete(dkey);
    else if (loaded) drafts.set(dkey, { text, base: loaded });
  };
  const live = useRef({ file, dirty, theirs }); live.current = { file, dirty, theirs };

  useEffect(() => {
    let alive = true;
    if (hidden) { setFile({ path, hidden: true }); return; }
    let at = revision.current;
    openFiles.set(dkey, (openFiles.get(dkey) ?? 0) + 1);
    // A save from before this file closed ends first, or its text looks like another person's edit.
    (saves.get(dkey) ?? Promise.resolve())
      .then(() => { at = revision.current; return client.rpc<FileText>(env.id, 'git.file', { cwd, path }, 30_000); })
      .then((f) => {
        if (!alive || at !== revision.current) return;
        revision.current++;
        const kept = drafts.get(dkey);
        if (kept && kept.base.hash !== f.hash) setTheirs(f);
        else setFile(f);
      })
      .catch((e: any) => {
        if (!alive || at !== revision.current) return;
        if (drafts.has(dkey)) setProblem(errorMessage(e, { fallback: 'Helm cannot open this file.' }));
        else setFile({ error: errorMessage(e, { fallback: 'Helm cannot open this file.' }) });
      });
    return () => {
      alive = false;
      const left = openFiles.get(dkey)! - 1;
      if (left) openFiles.set(dkey, left); else openFiles.delete(dkey);
    };
  }, [client, env.id, cwd, path, hidden]);

  // Follow the agent's edits. With none of the owner's pending, the page just
  // updates; under unsaved edits the canvas says so and lets the owner choose.
  useEffect(() => {
    if (hidden) return;
    let alive = true, busy = false;
    const tick = async () => {
      const f = live.current.file;
      if (busy || savingNow.current || document.visibilityState !== 'visible' || typeof f !== 'object') return;
      busy = true;
      try {
        const at = revision.current;
        const since = live.current.theirs?.hash ?? ('hash' in f ? f.hash : undefined);
        const next = await client.rpc<FileText>(env.id, 'git.file', { cwd, path, since }, 15_000);
        if (!alive || at !== revision.current || savingNow.current) return;
        setProblem('');
        if (next.same) return;
        revision.current++;
        if (live.current.dirty) setTheirs(next);
        else { setFile(next); setDraftRaw((d) => (d == null ? d : next.text ?? '')); }
      } catch (e: any) {
        if (alive && /no such file|not a file/i.test(e?.message ?? '')) setProblem('This file was deleted or moved. Your text stays here until you leave.');
      }
      finally { busy = false; }
    };
    const timer = setInterval(() => void tick(), WATCH_MS);
    return () => { alive = false; clearInterval(timer); };
  }, [client, env.id, cwd, path, hidden]);

  const save = async (over?: FileText) => {
    if (!drafts.has(dkey) || savingNow.current) return;
    savingNow.current = true;
    setSaving(true); setProblem('');
    // The kept draft, not this render's text: a later word can be in it.
    const run = async () => {
      await saves.get(dkey);
      revision.current++;
      for (let tries = 1; ;) {
        const draft = drafts.get(dkey);
        if (!draft) return;
        const { text, base } = draft;
        let r: Saved;
        try { r = await client.rpc<Saved>(env.id, 'git.write', { cwd, path, text, base: over?.hash ?? base.hash ?? '' }, 30_000); }
        catch (e) {
          // No one sees an error of a closed file, so Helm tries again for a while.
          if (openFiles.has(dkey) || tries > 5) throw e;
          await new Promise((again) => setTimeout(again, 2000 * tries++));
          continue;
        }
        if (r.conflict) {
          if (r.gone) { setProblem('This file was deleted or moved. Copy your text before you leave.'); return; }
          const now = await client.rpc<FileText>(env.id, 'git.file', { cwd, path }, 30_000);
          // The same text: an earlier try did save it, and only its answer was lost.
          if (now.text !== text) { setTheirs(now); return; }
          r = { path, hash: now.hash, size: now.size };
        }
        over = undefined;
        const saved = { ...base, text, hash: r.hash, size: r.size };
        setFile(saved);
        setTheirs(null);
        const kept = drafts.get(dkey);
        if (kept && kept.text !== text) drafts.set(dkey, { text: kept.text, base: saved });
        else drafts.delete(dkey);
        // Words typed during the save: an open file waits for a pause in the typing, a closed one saves them now.
        if (openFiles.has(dkey)) return;
      }
    };
    const going = run().catch((e: any) => {
      setProblem(/unknown|not supported/i.test(e?.message ?? '') ? 'Update Helm on this machine to save files here.' : errorMessage(e, { machine: env.name, fallback: 'Helm cannot save the file.' }));
    }).finally(() => {
      if (saves.get(dkey) === going) saves.delete(dkey);
      savingNow.current = false; revision.current++; setSaving(false);
    });
    saves.set(dkey, going);
    await going;
  };
  // Save once typing pauses. A clash or a failed save waits for the owner.
  useEffect(() => {
    if (!dirty || theirs || saving || problem) return;
    const t = setTimeout(() => void save(), AUTOSAVE_MS);
    return () => clearTimeout(t);
  }, [draft, dirty, theirs, saving, problem]); // eslint-disable-line react-hooks/exhaustive-deps
  // Leaving the file (Back, Close, another file) saves what is left.
  const leave = useRef({ dirty, theirs, save }); leave.current = { dirty, theirs, save };
  useEffect(() => () => { const l = leave.current; if (l.dirty && !l.theirs) void l.save(); }, []);

  const startEdit = () => {
    if (!loaded || loaded.truncated || !loaded.hash) return;
    if (draft == null) setDraftRaw(loaded.text ?? '');
    setEditing(true);
    requestAnimationFrame(() => area.current?.focus());
  };
  // An empty file (a new note) has nothing to read: it opens ready to type.
  const empty = loaded?.text === '' && !!loaded.hash;
  useEffect(() => { if (empty && !editing) startEdit(); }, [empty]); // eslint-disable-line react-hooks/exhaustive-deps
  const md = isMarkdown(path), page = md && !plain;
  const slash = path.lastIndexOf('/');
  const canEdit = !!loaded && !loaded.truncated && !!loaded.hash;
  const text = draft ?? loaded?.text ?? '';
  // The file as it is on the machine, in pieces, so a large file works too. Unsaved edits save first.
  const ready = typeof file === 'object' && !('error' in file) && !file.hidden;
  const download = useDownload(ready ? async (progress) => {
    if (dirty) await save();
    const parts = await readPieces((offset) => client.rpc<{ data: string; size: number }>(env.id, 'git.download', { cwd, path, offset }, 60_000)
      .catch((e: any) => { throw /unknown|not supported/i.test(e?.message ?? '') ? new Error('Update Helm on this machine to download files.') : e; }), progress);
    saveNamed(new Blob(parts as BlobPart[], { type: 'application/octet-stream' }), base(path));
  } : undefined, { icon: canEdit && !page });

  useEffect(() => {
    const onSave = (e: KeyboardEvent) => {
      if (e.isComposing || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 's') return;
      const modal = [...document.querySelectorAll('[aria-modal="true"]')].at(-1);
      if (modal && !modal.matches('.canvas')) return;
      e.preventDefault();
      if (dirty) void save();
    };
    window.addEventListener('keydown', onSave);
    return () => window.removeEventListener('keydown', onSave);
  });

  return <div className="canvas-file" data-saved={dirty ? undefined : ''}>
    <div className="canvas-pad canvas-top">
      <CanvasHead title={base(path)} onBack={onBack} onClose={onClose}
        sub={<button className="canvas-path" title={`Copy path: ${path}`} aria-label={`Copy path: ${path}`} onClick={copyPath}>{copied ? 'Copied' : <>{slash > 0 ? path.slice(0, slash) : './'}{loaded?.size != null && ` · ${sizeWords(loaded.size)}`}</>}</button>}>
        {changed && <button className="iconbtn" aria-label="See changes" title="See changes" onClick={() => openDock('git', path)}><Icon name="git" size={16} /></button>}
        {canEdit && !page && <div className="segmented canvas-mode" role="group" aria-label="Show">
          <button className={!editing ? 'on' : ''} aria-pressed={!editing} onClick={() => setEditing(false)}>View</button>
          <button className={editing ? 'on' : ''} aria-pressed={editing} onClick={startEdit}>Edit</button>
        </div>}
        {download.button}
      </CanvasHead>
      {download.problem}
      {problem && <div className="canvas-save" role="status">
        <span className="bad">{problem}</span>
        {dirty && <button className="files-chip canvas-save-btn" disabled={saving} onClick={() => void save()}>Try again</button>}
      </div>}
      {theirs && dirty && <div className="canvas-clash" role="alert">
        <span>The file changed on the machine after you started editing.</span>
        <button className="files-chip" onClick={() => { setFile(theirs); setDraft(null); setTheirs(null); }}>Use the new file</button>
        <button className="files-chip" disabled={saving} onClick={() => void save(theirs)}>Save mine over it</button>
      </div>}
    </div>
    {file === 'loading' ? <div className="git-state" role="status">Opening…</div>
      : 'error' in file ? <div className="git-state bad" role="status">{file.error}</div>
      : file.hidden ? <div className="git-state">Helm hides files that can contain passwords or keys.</div>
      : file.binary ? <div className="git-state">This is not a text file{file.size != null && ` (${sizeWords(file.size)})`}.</div>
      // A note is one page: read it and type into it, with no mode to switch.
      : canEdit && page
        ? <Suspense fallback={<div className="canvas-body"><Markdown text={text} className="canvas-md" /></div>}>
            <PageEditor text={text} label={base(path)} focus={empty} onChange={setDraft} onPlain={() => setPlain(true)} />
          </Suspense>
      : editing && canEdit
        ? <textarea ref={area} className="canvas-edit" spellCheck={md} value={text} placeholder="Start writing…" aria-label={`Edit ${base(path)}`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              // Tab indents here instead of leaving the box; Escape goes back to reading.
              if (e.key === 'Tab' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
                e.preventDefault();
                const el = e.currentTarget, at = el.selectionStart;
                el.setRangeText('  ', at, el.selectionEnd, 'end');
                setDraft(el.value);
              } else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setEditing(false); }
            }} />
        : <div className="canvas-body">
            {md ? <Markdown text={text} className="canvas-md" /> : <FileView text={text} path={path} wrap />}
            {loaded?.truncated && <div className="git-state">This file is too large to edit in the canvas. Helm shows only part of it.</div>}
          </div>}
  </div>;
}
