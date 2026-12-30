import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { isSecretPath } from '@helm/protocol/secret-path';
import type { Client, Environment } from '../client';
import { ErrorBar } from '../ErrorBar';
import { Icon } from '../Icon';
import { useDismiss } from '../useDismiss';
import type { GitFile, GitStatus } from './gitStatus';
import { commitWords, gitPlan, stepProblem, type GitSteps, type OpenPull, type StepId } from './gitSteps';

/** Commit words the owner typed and did not use yet, by machine and project, while the app is open. */
const typedWords = new Map<string, string>();

/**
 * Commit, push and pull request: one button with the next step, the others in
 * its menu. A step runs only from the owner's press. A push to the main branch
 * asks once more, because everybody gets it.
 */
export function useGitActions({ client, env, cwd, status, steps, pull, title, working, onDone }: {
  client: Client; env: Environment; cwd: string; status: GitStatus; steps: GitSteps | null; pull?: OpenPull | null;
  /** The chat's name: the first idea for the commit message. */
  title: string; working: boolean;
  onDone: () => void;
}) {
  const [menu, setMenu] = useState(false);
  useDismiss(menu, useCallback(() => setMenu(false), []));
  const [form, setForm] = useState<StepId | null>(null);
  const [busy, setBusy] = useState<StepId | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState<{ text: string; url?: string | null } | null>(null);
  const plan = steps && gitPlan(status, steps, pull);
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  // The step went away under the form, such as a push from another device.
  useEffect(() => { if (form && !busy && plan?.steps.find((s) => s.id === form)?.why) setForm(null); });

  const run = async (id: StepId, params: Record<string, unknown>, said: (result: any) => { text: string; url?: string | null }) => {
    if (busy) return false;
    setBusy(id); setError(''); setNotice(null);
    try {
      const result = await client.rpc<any>(env.id, 'git.publish', { cwd, branch: steps?.branch ?? undefined, ...params, action: id === 'pr' ? 'create' : id }, 180_000);
      if (live.current) { setForm(null); setNotice(said(result)); }
      return true;
    } catch (e) { if (live.current) setError(stepProblem(e, env)); return false; }
    finally { if (live.current) setBusy(null); onDone(); }
  };
  const push = () => run('push', {}, () => ({ text: `Pushed ${steps?.branch} to ${steps?.remote}.` }));
  const start = (id: StepId) => {
    setMenu(false); setError(''); setNotice(null);
    if (id === 'push' && steps?.branch !== steps?.base) { setForm(null); void push(); } else setForm(id);
  };
  const next = plan?.steps.find((step) => step.id === plan.next);
  const button = <div className="git-act">
    <button className={`git-act-main${next && !next.why && form !== next.id ? ' ready' : ''}`} disabled={!plan || !!busy || !env.online || !!form && form === next?.id}
      onClick={() => { if (next && !next.why) start(next.id); else setMenu((v) => !v); }}>
      {busy ? (busy === 'commit' ? 'Committing…' : busy === 'push' ? 'Pushing…' : 'Creating…') : next?.label ?? plan?.rest ?? 'Git'}
    </button>
    <button className="git-act-more" aria-label="Git steps" title="Git steps" aria-haspopup="menu" aria-expanded={menu} disabled={!plan || !!busy}
      onClick={() => setMenu((v) => !v)}><Icon name="down" size={14} /></button>
    {menu && plan && <div className="menu git-act-menu" role="menu">
      {plan.steps.map((step) => <button key={step.id} role="menuitem" aria-disabled={!!step.why || !env.online} onClick={() => { if (!step.why && env.online) start(step.id); }}>
        <span className="rt">{step.label}</span>{step.why && <span className="rm">{step.why}</span>}
      </button>)}
    </div>}
  </div>;

  const cancel = () => { setForm(null); setError(''); };
  // Escape goes back one step, not out of the whole dock. Commit words stay
  // for the next time; a half-written pull request stays open.
  const escape = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== 'Escape' || !form) return;
    e.preventDefault(); e.stopPropagation();
    if (form === 'pr') (e.target as HTMLElement).blur(); else if (!busy) cancel();
  };
  const panel = (form || error || notice) && <section className="git-step" onKeyDown={escape} aria-label={form ? { commit: 'Commit', push: 'Push', pr: 'Create pull request' }[form] : 'Git result'}>
    {form === 'commit' && <CommitForm wordsKey={`${env.id}:${status.root ?? cwd}`} files={status.files ?? []} more={status.more ?? 0} title={title} branch={steps?.branch ?? ''} working={working}
      used={[...(steps?.commits ?? []), status.head?.subject ?? '']} busy={!!busy} onCancel={cancel}
      onCommit={(message, chosen) => run('commit', { message, paths: chosen.flatMap((f) => f.originalPath ? [f.path, f.originalPath] : [f.path]) },
        () => ({ text: `Committed on ${steps?.branch}.` }))} />}
    {form === 'push' && steps && <div className="git-step-form">
      <p>This sends {steps.unpushed === 1 ? '1 commit' : `${steps.unpushed} commits`} to <b>{steps.branch}</b> on {steps.remote}. Everybody who uses this branch gets {steps.unpushed === 1 ? 'it' : 'them'}.</p>
      <div className="git-step-foot"><button className="primary" autoFocus disabled={!!busy} onClick={() => void push()}>{busy ? 'Pushing…' : `Push to ${steps.branch}`}</button><button className="ghost" disabled={!!busy} onClick={cancel}>Cancel</button></div>
    </div>}
    {form === 'pr' && steps && <PullForm title={title} steps={steps} busy={!!busy} onCancel={cancel}
      onCreate={(params) => run('pr', params, (result) => ({ text: `Pull request #${result?.pr?.number ?? ''} is open.`, url: result?.pr?.url }))} />}
    {error && <ErrorBar text={error} onClose={() => setError('')} />}
    {notice && <p className="git-step-said" role="status"><Icon name="check" size={14} /><span>{notice.text}</span>
      {notice.url && <a href={notice.url} target="_blank" rel="noreferrer">Open on GitHub</a>}
      <button className="iconbtn" aria-label="Close message" onClick={() => setNotice(null)}><Icon name="close" size={13} /></button></p>}
  </section>;
  return { button, panel, form };
}

/** Ctrl/Cmd+Enter sends the form from a text box. */
const sendKey = (e: KeyboardEvent<HTMLElement>) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !e.nativeEvent.isComposing) { e.preventDefault(); (e.currentTarget as HTMLElement).closest('form')?.requestSubmit(); }
};

function CommitForm({ wordsKey, files, more, title, branch, used, working, busy, onCommit, onCancel }: {
  wordsKey: string; files: GitFile[]; more: number; title: string; branch: string; used: string[]; working: boolean; busy: boolean;
  onCommit: (message: string, files: GitFile[]) => Promise<boolean>; onCancel: () => void;
}) {
  // The files on screen when the form opened. A file that the agent adds later
  // shows in the list, but only the owner puts it in the commit.
  const [known] = useState(() => new Set(files.map((f) => f.path)));
  const [picked, setPicked] = useState(() => new Set(files.filter((f) => !isSecretPath(f.path) && !(f.originalPath && isSecretPath(f.originalPath))).map((f) => f.path)));
  const chosen = files.filter((f) => picked.has(f.path));
  const [typed, setTyped] = useState<string | null>(() => typedWords.get(wordsKey) ?? null);
  const idea = useMemo(() => commitWords(title, chosen, used), [title, files, picked]); // eslint-disable-line react-hooks/exhaustive-deps
  const message = typed ?? idea;
  const write = (text: string) => { setTyped(text); typedWords.set(wordsKey, text); };
  const box = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { box.current?.focus(); box.current?.select(); }, []);
  const all = chosen.length === files.length;
  const things = (n: number) => `${n} ${files.some((f) => f.path.endsWith('/')) ? (n === 1 ? 'item' : 'items') : n === 1 ? 'file' : 'files'}`;
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!message.trim() || !chosen.length || busy) return;
    if (await onCommit(message.trim(), chosen)) typedWords.delete(wordsKey);
  };
  return <form className="git-step-form" onSubmit={submit}>
    <label className="git-step-label">Commit message<textarea ref={box} rows={2} maxLength={32000} value={message} onChange={(e) => write(e.target.value)} onKeyDown={sendKey} /></label>
    <fieldset className="git-pick"><legend className="git-pick-head">
      <label><input type="checkbox" checked={all} ref={(el) => { if (el) el.indeterminate = !all && chosen.length > 0; }}
        onChange={() => setPicked(all ? new Set() : new Set(files.map((f) => f.path)))} /><span>{chosen.length} of {things(files.length)}</span></label></legend>
      <div className="git-pick-list">{files.map((f) => {
        const at = f.path.lastIndexOf('/', f.path.length - 2) + 1, note = isSecretPath(f.path) ? 'can hold passwords' : f.path.endsWith('/') ? 'new folder' : !known.has(f.path) ? 'new' : '';
        return <label key={f.path} title={f.originalPath ? `${f.originalPath} → ${f.path}` : f.path}>
          <input type="checkbox" checked={picked.has(f.path)} onChange={(e) => { const next = new Set(picked); if (e.target.checked) next.add(f.path); else next.delete(f.path); setPicked(next); }} />
          <span className="git-pick-path"><b>{f.path.slice(at)}</b>{at > 0 && <small>{f.path.slice(0, at - 1)}</small>}</span>
          {note && <em>{note}</em>}
        </label>;
      })}</div>
    </fieldset>
    {more > 0 && <p className="git-step-note">{more} more changed files are not in this list and not in this commit.</p>}
    {working && <p className="git-step-note">The agent is working. The files can still change.</p>}
    <div className="git-step-foot"><button className="primary" disabled={busy || !message.trim() || !chosen.length}>{busy ? 'Committing…' : chosen.length ? `Commit ${things(chosen.length)}` : 'Commit'}</button>
      <button type="button" className="ghost" disabled={busy} onClick={onCancel}>Cancel</button><span className="git-step-where">on <b>{branch}</b></span></div>
  </form>;
}

function PullForm({ title, steps, busy, onCreate, onCancel }: { title: string; steps: GitSteps; busy: boolean; onCreate: (params: Record<string, unknown>) => void; onCancel: () => void }) {
  const [name, setName] = useState(() => (steps.commits.length === 1 ? steps.commits[0] : title.trim() || steps.commits.at(-1) || steps.branch || '').slice(0, 256));
  const [body, setBody] = useState(() => steps.commits.length > 1 ? [...steps.commits].reverse().map((line) => `- ${line}`).join('\n') : '');
  const [base, setBase] = useState(steps.base ?? '');
  const [draft, setDraft] = useState(false);
  return <form className="git-step-form" onSubmit={(e) => { e.preventDefault(); if (!busy && name.trim()) onCreate({ title: name.trim(), body, base: base.trim() || undefined, draft }); }}>
    <label className="git-step-label">Title<input required autoFocus maxLength={256} value={name} onChange={(e) => setName(e.target.value)} /></label>
    <label className="git-step-label">Description<textarea rows={4} maxLength={32000} value={body} onChange={(e) => setBody(e.target.value)} onKeyDown={sendKey} /></label>
    <label className="git-step-label">Into branch<input maxLength={200} value={base} placeholder="Project default" onChange={(e) => setBase(e.target.value)} /></label>
    <label className="git-step-check"><input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />Draft</label>
    <div className="git-step-foot"><button className="primary" disabled={busy || !name.trim()}>{busy ? 'Creating…' : 'Create pull request'}</button>
      <button type="button" className="ghost" disabled={busy} onClick={onCancel}>Cancel</button></div>
  </form>;
}
