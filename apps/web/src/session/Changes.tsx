import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Client, Environment, Session } from '../client';
import type { GitFile, GitStatus } from './gitStatus';
import { DiffView } from './CodeView';
import { GitGraph } from './GitGraph';
import { GitTour, type TourTarget } from './GitTour';
import { BackIcon, Icon } from '../Icon';
import { NotesPlace, readyNotes, useNotes, type NoteStore } from './diffNotes';
import { Route } from '../Route';
import { useDismiss } from '../useDismiss';
import { DockClose } from './GitDock';
import { useGitActions } from './GitActions';
import { olderSteps, useGitSteps } from './gitSteps';
import { Pipeline, usePipeline } from './Pipeline';
import { readLocal, writeLocal } from './SideDock';

/**
 * What the agent has done to the folder, as git sees it: which files, how much,
 * and each one's diff on tap, with a way to tick off the ones you have read.
 *
 * It is asked of the machine (`git.status`), not reconstructed from the
 * transcript, so it also covers what a shell command changed and what happened
 * before this device was looking.
 */

const viewedKey = (envId: string, root: string) => `helm.viewed:${envId}:${root}`;
const signature = (f: GitFile) => `${f.status}:${f.add}:${f.del}${f.mark ? `:${f.mark}` : ''}`;
const readViewed = (k: string): Record<string, string> => { try { return JSON.parse(localStorage.getItem(k) || '{}'); } catch { return {}; } };

/** A diff without its file headers - the path is already on the row above it. */
const hunksOnly = (text: string) => {
  const at = text.search(/^@@/m);
  return at > 0 ? text.slice(at) : text;
};

const splitPath = (p: string) => {
  // A new folder ends with a slash: that is part of its name.
  const i = p.lastIndexOf('/', p.length - 2);
  return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
};

const STATUS_NAME: Record<GitFile['status'], string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'New' };
const TABS = ['graph', 'changes', 'pipeline'] as const;
type Tab = typeof TABS[number];

const WRAP = 'helm.git-wrap';
/** The view and file each chat had open: a look at the canvas or another chat comes back to them. */
const lastPlace = new Map<string, { tab: Tab; open: string | null }>();

export function ChangesPanel({ client, env, cwd, status, reload, onClose, onOpen, sessionId, onFile, file, notes, docked = false, title = '', working = false }: {
  client: Client; env: Environment; cwd: string; status: GitStatus; reload: () => void; onClose: () => void;
  /** Beside the chat: it closes with a cross. Alone on the screen it has a way back. */
  docked?: boolean;
  /** The chat's name: the first idea for a commit message. */
  title?: string; working?: boolean;
  onOpen?: (s: Session) => void;
  sessionId?: string;
  /** Opens a whole file, in the canvas. */
  onFile?: (path: string) => void;
  /** The changed file to open at. */
  file?: string;
  /** Where notes on lines wait for the next message. Absent when this chat has no message box. */
  notes?: NoteStore;
}) {
  // The badge that opened this counted changed files, so that is where it
  // lands; with nothing changed the graph is the news. Either is one tab away.
  const placeKey = `${env.id}:${sessionId ?? ''}:${cwd}`;
  const was = file ? undefined : lastPlace.get(placeKey);
  const [tab, setTab] = useState<Tab>(() => file ? 'changes' : was?.tab ?? ((status.files?.length ?? 0) + (status.more ?? 0) > 0 ? 'changes' : 'graph'));
  const [tour, setTour] = useState<TourTarget | null>(null);
  const [tourMenu, setTourMenu] = useState(false);
  useDismiss(tourMenu, useCallback(() => setTourMenu(false), []));
  const [refresh, setRefresh] = useState(0);
  const [wrap, setWrapRaw] = useState(() => readLocal(WRAP) !== 'off');
  const setWrap = (on: boolean) => { setWrapRaw(on); writeLocal(WRAP, on ? 'on' : 'off'); };
  const files = status.files ?? [];
  const key = viewedKey(env.id, status.root ?? cwd);
  const [viewed, setViewed] = useState<Record<string, string>>(() => readViewed(key));
  const root = status.root ?? cwd;
  const place = useMemo(() => notes ? { store: notes, root } : null, [notes, root]);
  const written = useNotes(notes).filter((n) => n.root === root && !n.commit);
  const ready = readyNotes(useNotes(notes)).length;
  // An unfinished note from before a reload is on screen again at once.
  const [open, setOpen] = useState<string | null>(() => file ?? was?.open ?? written.find((n) => n.draft && files.some((f) => f.path === n.path))?.path ?? null);
  const [diffs, setDiffs] = useState<Record<string, { version: string; diff: { text: string; truncated: boolean } | 'loading' | 'failed' | 'hidden' }>>({});
  const monitor = usePipeline(client, env, cwd, status.branch, status.head?.commit, sessionId);
  const pr = monitor.snapshot?.pr;
  const asked = useGitSteps(client, env, cwd, status);
  const steps = asked === 'old' ? olderSteps(status, !!monitor.snapshot?.supported) : asked;
  const act = useGitActions({ client, env, cwd, status, steps, pull: pr, title, working, onDone: () => { reload(); monitor.refresh(); } });

  const isViewed = (f: GitFile) => viewed[f.path] === signature(f);
  const toggleViewed = (f: GitFile) => {
    const next = { ...viewed };
    if (isViewed(f)) delete next[f.path]; else next[f.path] = signature(f);
    setViewed(next);
    try { localStorage.setItem(key, JSON.stringify(next)); } catch { /* full */ }
  };

  // A kept diff is good for one edit of the file on one commit. A machine that
  // sends no mark cannot tell its edits apart, so each new status counts.
  const run = useRef({ status, n: 0 });
  if (run.current.status !== status) run.current = { status, n: run.current.n + 1 };
  const version = (f: GitFile) => `${signature(f)}|${f.mark ? status.head?.commit ?? '' : run.current.n}`;
  const diffOf = (f: GitFile) => (diffs[f.path]?.version === version(f) ? diffs[f.path].diff : undefined);
  const fetchDiff = (f: GitFile) => {
    const { path } = f, at = version(f);
    const keep = (diff: typeof diffs[string]['diff']) => setDiffs((current) => (diff !== 'loading' && current[path]?.version !== at
      ? current : { ...current, [path]: { version: at, diff } }));
    keep('loading');
    client.rpc<{ hidden: true } | { hidden?: false; diff: string; truncated: boolean }>(env.id, 'git.diff', { cwd, path }, 20_000)
      .then((result) => keep(result.hidden ? 'hidden' : { text: hunksOnly(result.diff), truncated: result.truncated }))
      .catch(() => keep('failed'));
  };
  // The open file follows the status, so its text is never from an older edit.
  useEffect(() => {
    const f = files.find((x) => x.path === open);
    if (!f) return;
    const kept = diffOf(f);
    if (!kept || kept === 'failed') fetchDiff(f);
  }, [open, status]); // eslint-disable-line react-hooks/exhaustive-deps

  const expand = (f: GitFile) => setOpen((o) => (o !== f.path ? f.path : null));
  useEffect(() => { lastPlace.set(placeKey, { tab, open }); }, [placeKey, tab, open]);
  const showFile = (path: string) => { setTour(null); setTab('changes'); setOpen(path); requestAnimationFrame(() => document.getElementById(`change-${path}`)?.scrollIntoView({ block: 'start' })); };
  useEffect(() => { if (file) showFile(file); }, [file]); // eslint-disable-line react-hooks/exhaustive-deps

  const touch = !window.matchMedia('(hover: hover)').matches;
  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  const seen = files.filter(isViewed).length;
  const total = files.length + (status.more ?? 0);
  const prState = pr ? (pr.draft ? 'draft' : pr.state.toLowerCase()) : '';
  const sync = [status.ahead ? `${status.ahead} ahead` : '', status.behind ? `${status.behind} behind` : ''].filter(Boolean).join(', ');
  const startTour = (scope: 'edits' | 'branch') => { setTourMenu(false); setTour({ scope }); };

  const pick = (next: Tab, focus = false) => {
    setTour(null);
    setTab(next);
    if (focus) document.getElementById(`git-${next}-tab`)?.focus();
  };

  return (
    <NotesPlace.Provider value={place}><div className={`changes${wrap ? ' wrap-diffs' : ''}`}>
      <div className="bar git-bar">
        {!docked && <button className="iconbtn back" aria-label="Back to chat" onClick={onClose}><BackIcon /></button>}
        <div className="titles">
          <h1 className="git-branch" title={status.branch ? `On ${status.branch}${status.upstream ? `, tracking ${status.upstream}` : ''}` : 'No branch selected'}>
            <Icon name="branch" size={15} /><span>{status.branch ?? 'No branch'}</span>
            {sync && <small title={`${sync}${status.upstream ? ` of ${status.upstream}` : ''}`} aria-label={sync}>
              {!!status.ahead && <span>↑{status.ahead}</span>}{!!status.behind && <span>↓{status.behind}</span>}</small>}
          </h1>
          <span className="sub"><Route machine={env.name} folder={cwd} />{status.worktree && ' · Separate project copy'}</span>
        </div>
        {act.button}
        <button className="iconbtn" title="Refresh Git" aria-label="Refresh Git" onClick={() => { reload(); monitor.refresh(); setRefresh((n) => n + 1); }}><Icon name="refresh" size={17} /></button>
        {docked && <DockClose name="Git" icon="git" onClose={onClose} />}
      </div>
      <div className="git-head"><div className="git-toolbar">
        <div className="git-tabs" role="tablist" aria-label="Git views" onKeyDown={(event) => {
          if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
          event.preventDefault();
          const index = TABS.indexOf(tab);
          pick(TABS[event.key === 'Home' ? 0 : event.key === 'End' ? TABS.length - 1 : (index + (event.key === 'ArrowRight' ? 1 : TABS.length - 1)) % TABS.length], true);
        }}>
          {TABS.map((name) => (
            <button key={name} id={`git-${name}-tab`} role="tab" tabIndex={tab === name ? 0 : -1} aria-selected={tab === name}
              aria-label={name === 'pipeline' ? 'Build checks' : undefined}
              // Only the open view's panel is drawn; pointing at the others
              // sent screen readers to an element that does not exist.
              aria-controls={!tour && tab === name ? `git-${name}-panel` : undefined} onClick={() => pick(name)}>
              {name === 'graph' ? 'Graph' : name === 'changes' ? 'Changes' : 'Build checks'}
              {name === 'changes' && total > 0 && <>{' '}<span className="git-count">{total}</span></>}
              {name === 'pipeline' && monitor.snapshot?.checksState && ['failure', 'pending'].includes(monitor.snapshot.checksState) && <span className={`pipeline-dot ${monitor.snapshot.checksState}`} aria-label={monitor.snapshot.checksState === 'failure' ? 'Checks failed' : 'Checks running'} />}
            </button>
          ))}
        </div>
        {pr?.url && (
          <a className="git-pr" href={pr.url} target="_blank" rel="noreferrer" title={`#${pr.number} ${pr.title}`}
            aria-label={`Pull request #${pr.number}, ${prState}: ${pr.title}`}>
            <span className={`pr-state ${prState}`}>{prState}</span>
            <span className="git-pr-title"><b>#{pr.number}</b> {pr.title}</span>
            <Icon name="forward" size={13} />
          </a>
        )}
      </div></div>
      <div className="scroll"><div className="pad column">
        {act.panel}
        {tour && sessionId ? <GitTour key={`${tour.scope}:${tour.hash ?? ''}`} client={client} env={env} cwd={cwd} sessionId={sessionId} target={tour} wrap={wrap} onClose={() => setTour(null)} /> : tab === 'graph' ? <div id="git-graph-panel" role="tabpanel" aria-labelledby="git-graph-tab">
          <GitGraph client={client} env={env} cwd={cwd} refreshKey={`${status.head?.commit}:${refresh}`} onOpen={onOpen} wrap={wrap} onTour={sessionId ? hash => setTour({ scope: 'commit', hash }) : undefined} />
        </div> : tab === 'pipeline' ? <div id="git-pipeline-panel" role="tabpanel" aria-labelledby="git-pipeline-tab">
          <Pipeline client={client} env={env} cwd={cwd} sessionId={sessionId} data={monitor.snapshot} error={monitor.error} loading={monitor.loading}
            refresh={monitor.refresh} watch={monitor.watch} watchBusy={monitor.watchBusy} />
        </div> : <div id="git-changes-panel" role="tabpanel" aria-labelledby="git-changes-tab">
        <div className="changes-sum">
          <span className="changes-count">{files.length ? `${files.length} changed file${files.length === 1 ? '' : 's'}` : 'No files changed'}</span>
          {files.length > 0 && <span className="gcount"><i className="add">+{add}</i> <i className="del">−{del}</i></span>}
          <span className="grow" />
          {files.length > 0 && <span className="changes-seen" aria-label={`${seen} of ${files.length} viewed`}>
            <span className="changes-meter" aria-hidden="true"><i style={{ width: `${(seen / files.length) * 100}%` }} /></span>
            {seen}/{files.length} viewed
          </span>}
          {files.length > 0 && <button className="changes-tool" aria-label="Wrap long lines" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>Wrap</button>}
          {sessionId && <span className="changes-tour">
            <button className="changes-tool" aria-haspopup="menu" aria-expanded={tourMenu} onClick={() => setTourMenu((v) => !v)}>Tour<Icon name="down" size={12} /></button>
            {tourMenu && <span className="menu" role="menu">
              {files.length > 0 && <button role="menuitem" onClick={() => startTour('edits')}>Uncommitted edits</button>}
              <button role="menuitem" onClick={() => startTour('branch')}>Branch compared with main</button>
            </span>}
          </span>}
        </div>
        {files.length === 0 ? (
          <div className="git-empty">
            <span className="git-empty-icon ok"><Icon name="check" size={18} /></span>
            {status.head && <code title={status.head.subject}>{status.head.commit} · {status.head.subject}</code>}
          </div>
        ) : (
          <>
            <div className="rows plain changes-files">
              {files.map((f) => {
                const { dir, name } = splitPath(f.path);
                const d = diffOf(f);
                const shown = open === f.path, noted = written.filter((n) => n.path === f.path).length;
                return (
                  <div key={f.path} id={`change-${f.path}`} className={`fileRow${isViewed(f) ? ' viewed' : ''}${shown ? ' open' : ''}`}>
                    <div className="row tall">
                      <button className="rowmain filemain" onClick={() => expand(f)} aria-expanded={shown} title={f.path}>
                        <span className={`gst s${f.status === '?' ? 'u' : f.status}`} title={STATUS_NAME[f.status]}>{f.status === '?' ? 'U' : f.status}</span>
                        <span className="grow">
                          <span className="rt"><span className="rt-text">{name}</span></span>
                          <span className="rm">{noted > 0 && <em className="git-noted">{noted} {noted === 1 ? 'note' : 'notes'} · </em>}{f.conflict && <em className="git-conflict">Conflict · </em>}{dir || './'}</span>
                        </span>
                        <span className="gcount"><i className="add">+{f.add}</i> <i className="del">−{f.del}</i></span>
                      </button>
                      <button
                        className={`viewedbox${isViewed(f) ? ' on' : ''}`} onClick={() => toggleViewed(f)}
                        aria-pressed={isViewed(f)} aria-label={`Mark ${f.path} as read`} title={isViewed(f) ? 'Viewed' : 'Mark as read'}
                      ><span>{isViewed(f) && <Icon name="check" size={13} />}</span></button>
                    </div>
                    {shown && (
                      <div className="filediff">
                        {d === 'loading' || !d ? <div className="git-state" role="status">Loading changes…</div>
                          : f.path.endsWith('/') ? <div className="git-state">This is a new folder. Open its files in the canvas.</div>
                          : d === 'hidden' ? <div className="git-state">Helm hides files that can contain passwords or keys.</div>
                          : d === 'failed' ? <div className="git-state bad" role="status">
                              Helm cannot read these changes.
                              <button className="linkish" onClick={() => fetchDiff(f)}>Try again</button>
                            </div>
                          : <>
                              <DiffView text={d.text} path={f.path} wrap={wrap} />
                              {d.truncated && <div className="git-state">The rest is too long to show here.</div>}
                              {f.status !== 'D' && onFile && <button className="files-chip filediff-open" onClick={() => onFile(f.path)}>
                                <Icon name="read" size={13} />Open full file
                              </button>}
                              {notes && !noted && <span className="filediff-hint">{touch ? 'Tap a line to write a note for the agent.' : 'Select line numbers to write a note for the agent.'}</span>}
                            </>}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
            {!!status.more && <div className="note git-tail">And {status.more} more files</div>}
          </>
        )}
        </div>}
      </div></div>
      {/* Alone on the screen, Git hides the message box: say where the notes went. */}
      {!docked && ready > 0 && <button className="note-bar" onClick={onClose}><span>{ready} {ready === 1 ? 'note' : 'notes'} in your message</span><b>Go to message</b></button>}
    </div></NotesPlace.Provider>
  );
}
