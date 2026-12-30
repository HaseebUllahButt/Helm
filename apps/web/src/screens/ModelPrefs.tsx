import { errorMessage } from '../errors';
import { useEffect, useRef, useState } from 'react';
import type { Account } from '../accounts';
import { newsLines } from '../session/Controls';
import { BackIcon, Icon } from '../Icon';
import { Client, type Environment, type ModelList, type ModelNote } from '../client';
import { loadModels, saveModels } from '../modelCache';
import { followModelRefresh } from '../modelRefresh';
import { engineOf } from '../engines';
import { ErrorBar } from '../ErrorBar';

/** The owner's changes to the list `was`, on the list as it is now. An empty list means "all models", so it is never merged. */
function withChanges(mine: Set<string>, was: string[], next: string[]) {
  if (mine.size === was.length && was.every((m) => mine.has(m))) return new Set(next);
  if (!mine.size || !next.length) return mine;
  const out = new Set([...next.filter((m) => mine.has(m) || !was.includes(m)), ...[...mine].filter((m) => !was.includes(m))]);
  return out.size ? out : mine;
}

/**
 * The model prefs editor for one account: a checklist over the CLI's full
 * list - long for opencode, so it filters - plus the model new sessions
 * start with. Checking nothing means "offer everything", the state the
 * account was in before this screen existed.
 */
export function ModelPrefsView({ client, env, account, onBack }: {
  client: Client; env: Environment; account: Account; onBack: () => void;
}) {
  const [list, setList] = useState<ModelList | null>(null);
  const [approved, setApproved] = useState<Set<string>>(new Set());
  const [def, setDef] = useState('');
  // On unless the owner switched it off; an older machine says nothing, and acts as on.
  const [auto, setAuto] = useState(true);
  const [news, setNews] = useState<ModelNote[]>([]);
  const [effort, setEffort] = useState(account.defaults?.effort ?? '');
  const [mode, setMode] = useState(account.defaults?.mode === 'plan' ? '' : account.defaults?.mode ?? '');
  const [speed, setSpeed] = useState(account.defaults?.speed ?? '');
  const [query, setQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const eng = engineOf(account.engine);
  // The saved values under the owner's changes. The machine then saves only
  // those changes, and keeps what another device saved.
  const saved = useRef({ default: '', approved: [] as string[], auto: true, effort, mode, speed });

  useEffect(() => {
    let stale = false;
    let initialized = false;
    const take = (r: ModelList, remembered?: boolean) => {
      if (stale) return;
      setList(r);
      if (!initialized) {
        setNews(r.news ?? []);
        // A change made on the remembered values stays when the real ones land.
        const was = saved.current, real = r.defaults === undefined ? was : r.defaults;
        const next = {
          default: r.prefs?.default ?? '', approved: r.prefs?.approved ?? [], auto: r.auto !== false,
          effort: real?.effort ?? '', mode: real?.mode === 'plan' ? '' : real?.mode ?? '', speed: real?.speed ?? '',
        };
        saved.current = next;
        const keep = <T,>(before: T, after: T) => (now: T) => now === before ? after : now;
        setApproved((now) => withChanges(now, was.approved, next.approved));
        setDef(keep(was.default, next.default));
        setAuto(keep(was.auto, next.auto));
        setEffort(keep(was.effort, next.effort));
        setMode(keep(was.mode, next.mode));
        setSpeed(keep(was.speed, next.speed));
      }
      if (!remembered) initialized = true;
      if (!remembered) saveModels(env.id, account.profile.id, r, true);
    };
    // Paint the catalogue this device already knows - the whole list, which is
    // the slowest thing the app asks for - and let the real answer replace it.
    loadModels(env.id, account.profile.id, true).then((c) => { if (c && !initialized) take(c, true); });
    const catalog = followModelRefresh(
      (settled) => client.rpc<ModelList>(env.id, 'model.list', { profileId: account.profile.id, all: true, ...(settled ? { settled } : {}) }, 45_000),
      (r) => take(r),
      (e) => { if (!list) setError(errorMessage(e)); },
    );
    return () => { stale = true; catalog.stop(); };
  }, [client, env.id, account.profile.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggle = (m: string) => {
    const next = new Set(approved);
    if (next.has(m)) next.delete(m); else next.add(m);
    // A default has to be something the picker offers - unless the picker
    // offers everything, which is what an empty list means.
    if (def && next.size && !next.has(def)) setDef('');
    setApproved(next);
  };

  const save = async () => {
    setBusy(true); setError('');
    const base = saved.current;
    try {
      await Promise.all([
        client.rpc(env.id, 'model.prefs', {
          profileId: account.profile.id,
          default: def || null,
          approved: [...approved],
          auto: auto === base.auto ? undefined : auto,
          base: { default: base.default, approved: base.approved },
        }, 20_000),
        client.rpc(env.id, 'profile.defaults', {
          profileId: account.profile.id,
          effort: efforts.includes(effort) ? effort : null,
          mode: mode || null,
          speed: speed || null,
          base: { effort: base.effort, mode: base.mode, speed: base.speed },
        }, 20_000),
      ]);
      onBack();
    } catch (e: any) { setError(errorMessage(e)); setBusy(false); }
  };

  const all = list?.models ?? [];
  const q = query.trim().toLowerCase();
  const match = (m: string) =>
    !q || m.toLowerCase().includes(q) || (list?.labels?.[m] ?? '').toLowerCase().includes(q);
  // Approved first in the CLI's own order, including any the CLI no longer
  // offers (kept visible so a stale entry can be unchecked, not hidden).
  const on = [...all.filter((m) => approved.has(m)), ...[...approved].filter((m) => !all.includes(m))]
    .filter(match);
  const off = all.filter((m) => !approved.has(m)).filter(match);
  // Approving nothing leaves the picker whole, so the default may be any
  // model the CLI offers: "start me on the big one" is a setting on its own,
  // and the daemon stores it as one.
  const defaults = approved.size ? all.filter((m) => approved.has(m)) : [...all];
  // A stored default the CLI stopped offering is still what sessions start
  // with - keep it selectable rather than silently dropping it.
  if (def && !defaults.includes(def)) defaults.push(def);
  const selectedModel = def || list?.default || list?.models?.[0] || '';
  const efforts = list?.effortsByModel?.[selectedModel] ?? list?.efforts ?? [];
  useEffect(() => {
    if (list && effort && !efforts.includes(effort)) setEffort('');
  }, [list, selectedModel, effort]);
  const speeds = [...new Set([
    ...(list?.speedByModel?.[selectedModel] ?? list?.speeds ?? []),
    ...(speed ? [speed] : []),
  ])];
  const modes = (list?.modes ?? []).filter((m) => m.id !== 'plan');
  if (mode && mode !== 'plan' && !modes.some((m) => m.id === mode)) modes.push({ id: mode, label: mode });

  const row = (m: string, checked: boolean) => (
    <button key={m} className={`row tall${checked ? ' active' : ''}`} onClick={() => toggle(m)}>
      <span className="grow">
        <span className="rt"><span className="rt-text">{list?.labels?.[m] ?? m}</span></span>
        {(list?.labels?.[m] && list.labels[m] !== m) && <span className="rm">{m}</span>}
        {!all.includes(m) && <span className="rm">The agent program no longer offers this model.</span>}
      </span>
      {checked && <span className="check"><Icon name="check" size={16} /></span>}
    </button>
  );

  return (
    <>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles"><h1>Agent defaults</h1><span className="sub">{eng.label} · {account.account} · {env.name}</span></div>
      </div>
      <div className="scroll"><div className="pad column">
        {list === null && !error && <div className="empty quiet">Loading models…</div>}

        {list !== null && (
          <>
            {news.length > 0 && (
              <div className="model-news" role="status">
                <span className="grow">{newsLines(news).map((l) => <span key={l}>{l}</span>)}</span>
                <button onClick={() => {
                  setNews([]);
                  client.rpc(env.id, 'model.news', { profileId: account.profile.id }, 15_000).catch(() => { /* shows once more */ });
                }}>OK</button>
              </div>
            )}
            <div className="section">Start new chats with</div>
            <select value={def} onChange={(e) => setDef(e.target.value)} disabled={!defaults.length}>
              <option value="">Agent default</option>
              {defaults.map((m) => <option key={m} value={m}>{list.labels?.[m] ?? m}</option>)}
            </select>
            {efforts.length > 0 && (
              <label className="field-label">Thinking
                <select value={effort} onChange={(e) => setEffort(e.target.value)}>
                  <option value="">Agent default</option>
                  {efforts.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
            )}
            {modes.length > 0 && (
              <label className="field-label">Permissions
                <select value={mode} onChange={(e) => setMode(e.target.value)}>
                  <option value="">Allow all actions (default)</option>
                  {modes.map((x) => <option key={x.id} value={x.id}>{x.label}</option>)}
                </select>
              </label>
            )}
            {speeds.length > 0 && (
              <label className="field-label">Speed
                <select value={speed} onChange={(e) => setSpeed(e.target.value)}>
                  <option value="">normal</option>
                  {speeds.map((x) => <option key={x} value={x}>{x}</option>)}
                </select>
              </label>
            )}

            <div className="section">Model list</div>
            <input
              value={query} onChange={(e) => setQuery(e.target.value)}
              placeholder={`Search ${all.length} models`} autoCapitalize="off" autoCorrect="off"
            />
            {on.length > 0 && <div className="rows">{on.map((m) => row(m, true))}</div>}
            {on.length > 0 && off.length > 0 && <div className="section">Other models</div>}
            <div className="rows">{off.map((m) => row(m, false))}</div>
            {q && !on.length && !off.length && <div className="empty quiet">Nothing matches.</div>}

            <div className="section">new models</div>
            <div className="rows">
              <button className="row tall toggle" role="switch" aria-checked={auto} onClick={() => setAuto(!auto)}>
                <span className="grow">
                  <span className="rt">Add new models automatically</span>
                  <span className="rm wrap">Helm selects new models. It also updates defaults that follow the newest model.</span>
                </span>
                <span className={`switch${auto ? ' on' : ''}`}><i /></span>
              </button>
            </div>

            <p className="note">
              Selected models show first. Find other models under More. Clear all selections to show all models.
            </p>
            <button className="primary big" disabled={busy} onClick={save}>
              {busy ? 'saving…' : 'Save'}
            </button>
          </>
        )}
        <ErrorBar text={error} onClose={() => setError('')} />
      </div></div>
    </>
  );
}
