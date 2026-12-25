import { useCallback, useEffect, useRef, useState } from 'react';
import type { Client, Environment, Session } from '../client';
import type { GitFile, GitStatus } from './gitStatus';
import { DiffView } from './CodeView';
import { FilesPanel } from './Files';
import { GitGraph } from './GitGraph';
import { GitTour, type TourTarget } from './GitTour';
import { BackIcon, Icon } from '../Icon';
import { Route } from '../Route';
import { Pipeline, usePipeline } from './Pipeline';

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
  const i = p.lastIndexOf('/');
  return i < 0 ? { dir: '', name: p } : { dir: p.slice(0, i + 1), name: p.slice(i + 1) };
};

const STATUS_NAME: Record<GitFile['status'], string> = { M: 'Modified', A: 'Added', D: 'Deleted', R: 'Renamed', '?': 'New' };
const TABS = ['graph', 'changes', 'files', 'pipeline'] as const;
type Tab = typeof TABS[number];

export function ChangesPanel({ client, env, cwd, status, reload, onClose, onOpen, sessionId }: {
  client: Client; env: Environment; cwd: string; status: GitStatus; reload: () => void; onClose: () => void;
  onOpen?: (s: Session) => void;
  sessionId?: string;
}) {
  // The badge that opened this counted changed files, so that is where it
  // lands; with nothing changed the graph is the news. Either is one tab away.
  const [tab, setTab] = useState<Tab>(() => ((status.files?.length ?? 0) + (status.more ?? 0) > 0 ? 'changes' : 'graph'));
  const [tour, setTour] = useState<TourTarget | null>(null);
  const [tourScope, setTourScope] = useState<'edits' | 'branch'>(() => status.files?.length ? 'edits' : 'branch');
  const [refresh, setRefresh] = useState(0);
  const [wrap, setWrap] = useState(() => window.matchMedia('(max-width: 599px)').matches);
  const files = status.files ?? [];
  const key = viewedKey(env.id, status.root ?? cwd);
  const [viewed, setViewed] = useState<Record<string, string>>(() => readViewed(key));
  const [open, setOpen] = useState<string | null>(null);
  const [viewing, setViewing] = useState<string | null>(null);
  const [diffs, setDiffs] = useState<Record<string, { version: string; diff: { text: string; truncated: boolean } | 'loading' | 'failed' | 'hidden' }>>({});
  const monitor = usePipeline(client, env, cwd, status.branch, status.head?.commit, sessionId);
  const pr = monitor.snapshot?.pr;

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

  const expand = (f: GitFile, show?: boolean) => setOpen((o) => (show || o !== f.path ? f.path : null));
  const changedPaths = new Set(files.map((f) => f.path));
  const openFile = (path: string) => { setViewing(path); setTab('files'); };
  const showChanges = (path: string) => {
    const f = files.find((x) => x.path === path);
    setTab('changes');
    if (f) { expand(f, true); requestAnimationFrame(() => document.getElementById(`change-${path}`)?.scrollIntoView({ block: 'start' })); }
  };

  const add = files.reduce((n, f) => n + f.add, 0);
  const del = files.reduce((n, f) => n + f.del, 0);
  const seen = files.filter(isViewed).length;
  const total = files.length + (status.more ?? 0);
  const prState = pr ? (pr.draft ? 'draft' : pr.state.toLowerCase()) : '';
  const sync = [status.ahead ? `${status.ahead} ahead` : '', status.behind ? `${status.behind} behind` : ''].filter(Boolean).join(', ');

  const pick = (next: Tab, focus = false) => {
    setTour(null);
    setTab(next);
    if (focus) document.getElementById(`git-${next}-tab`)?.focus();
  };

  return (
    <div className={`changes${wrap ? ' wrap-diffs' : ''}`}>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back to chat" onClick={onClose}><BackIcon /></button>
        <div className="titles">
          <h1>Git</h1>
          <span className="sub"><Route machine={env.name} folder={cwd} /></span>
        </div>
        <button className="git-wrap" aria-label="Wrap long lines" aria-pressed={wrap} onClick={() => setWrap(value => !value)}>Wrap</button>
        <button className="iconbtn" title="Refresh Git" aria-label="Refresh Git" onClick={() => { reload(); monitor.refresh(); setRefresh((n) => n + 1); }}><Icon name="refresh" size={17} /></button>
      </div>
      <div className="git-head"><div className="git-toolbar">
        <div className="git-context">
          <span className="git-branch" title={status.branch ? `On ${status.branch}${status.upstream ? `, tracking ${status.upstream}` : ''}` : 'No branch selected'}>
            <Icon name="branch" size={14} />
            <b>{status.branch ?? 'detached'}</b>
          </span>
          {sync && (
            <span className="git-sync" title={`${sync}${status.upstream ? ` of ${status.upstream}` : ''}`} aria-label={sync}>
              {!!status.ahead && <span>↑{status.ahead}</span>}
              {!!status.behind && <span>↓{status.behind}</span>}
            </span>
          )}
          {status.worktree && <span className="git-wt">Separate project copy</span>}
          {pr?.url && (
            <a className="git-pr" href={pr.url} target="_blank" rel="noreferrer" title={`#${pr.number} ${pr.title}`}
              aria-label={`Pull request #${pr.number}, ${prState}: ${pr.title}`}>
              <span className={`pr-state ${prState}`}>{prState}</span>
              <span className="git-pr-title"><b>#{pr.number}</b> {pr.title}</span>
              <Icon name="forward" size={13} />
            </a>
          )}
        </div>
        {sessionId && <div className="tour-launch"><label><select aria-label="Tour change" value={tourScope} onChange={e => setTourScope(e.target.value as 'edits' | 'branch')}><option value="edits">Uncommitted edits</option><option value="branch">Branch compared with main</option></select></label><button className="ghost" onClick={() => setTour({ scope: tourScope })}>Tour</button></div>}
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
              {name === 'graph' ? 'Graph' : name === 'changes' ? 'Changes' : name === 'files' ? 'Files' : 'Build checks'}
              {name === 'changes' && total > 0 && <>{' '}<span className="git-count">{total}</span></>}
              {name === 'pipeline' && monitor.snapshot?.checksState && ['failure', 'pending'].includes(monitor.snapshot.checksState) && <span className={`pipeline-dot ${monitor.snapshot.checksState}`} aria-label={monitor.snapshot.checksState === 'failure' ? 'Checks failed' : 'Checks running'} />}
            </button>
          ))}
        </div>
      </div></div>
      <div className="scroll"><div className="pad column">
        {tour && sessionId ? <GitTour key={`${tour.scope}:${tour.hash ?? ''}`} client={client} env={env} cwd={cwd} sessionId={sessionId} target={tour} wrap={wrap} onClose={() => setTour(null)} /> : tab === 'graph' ? <div id="git-graph-panel" role="tabpanel" aria-labelledby="git-graph-tab">
          <GitGraph client={client} env={env} cwd={cwd} refreshKey={`${status.head?.commit}:${refresh}`} onOpen={onOpen} wrap={wrap} onTour={sessionId ? hash => setTour({ scope: 'commit', hash }) : undefined} />
        </div> : tab === 'files' ? <div id="git-files-panel" role="tabpanel" aria-labelledby="git-files-tab">
          <FilesPanel client={client} env={env} cwd={cwd} refreshKey={`${status.head?.commit}:${refresh}`} changed={changedPaths} wrap={wrap}
            open={viewing} onOpen={setViewing} onChanges={showChanges} />
        </div> : tab === 'pipeline' ? <div id="git-pipeline-panel" role="tabpanel" aria-labelledby="git-pipeline-tab">
          <Pipeline client={client} env={env} cwd={cwd} sessionId={sessionId} data={monitor.snapshot} error={monitor.error} loading={monitor.loading}
            refresh={monitor.refresh} watch={monitor.watch} watchBusy={monitor.watchBusy} />
        </div> : <div id="git-changes-panel" role="tabpanel" aria-labelledby="git-changes-tab">
        {files.length === 0 ? (
          <div className="git-empty">
            <span className="git-empty-icon ok"><Icon name="check" size={18} /></span>
            <b>No files changed.</b>
            {status.head && <code title={status.head.subject}>{status.head.commit} · {status.head.subject}</code>}
          </div>
        ) : (
          <>
            <div className="changes-sum">
              <span className="changes-count">{files.length} changed file{files.length === 1 ? '' : 's'}</span>
              <span className="gcount"><i className="add">+{add}</i> <i className="del">−{del}</i></span>
              <span className="grow" />
              <span className="changes-seen" aria-label={`${seen} of ${files.length} viewed`}>
                <span className="changes-meter" aria-hidden="true"><i style={{ width: `${(seen / files.length) * 100}%` }} /></span>
                {seen}/{files.length} viewed
              </span>
            </div>
            <div className="rows plain changes-files">
              {files.map((f) => {
                const { dir, name } = splitPath(f.path);
                const d = diffOf(f);
                const shown = open === f.path;
                return (
                  <div key={f.path} id={`change-${f.path}`} className={`fileRow${isViewed(f) ? ' viewed' : ''}${shown ? ' open' : ''}`}>
                    <div className="row tall">
                      <button className="rowmain filemain" onClick={() => expand(f)} aria-expanded={shown} title={f.path}>
                        <span className={`gst s${f.status === '?' ? 'u' : f.status}`} title={STATUS_NAME[f.status]}>{f.status === '?' ? 'U' : f.status}</span>
                        <span className="grow">
                          <span className="rt"><span className="rt-text">{name}</span></span>
                          <span className="rm">{dir || './'}</span>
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
                          : d === 'hidden' ? <div className="git-state">Helm hides files that can contain passwords or keys.</div>
                          : d === 'failed' ? <div className="git-state bad" role="status">
                              Helm cannot read these changes.
                              <button className="linkish" onClick={() => fetchDiff(f)}>Try again</button>
                            </div>
                          : <>
                              <DiffView text={d.text} path={f.path} wrap={wrap} />
                              {d.truncated && <div className="git-state">The rest is too long to show here.</div>}
                              {f.status !== 'D' && <button className="files-chip filediff-open" onClick={() => openFile(f.path)}>
                                <Icon name="read" size={13} />Open full file
                              </button>}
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
    </div>
  );
}
