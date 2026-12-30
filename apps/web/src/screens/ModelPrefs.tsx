import { errorMessage } from '../errors';
import { useEffect, useRef, useState } from 'react';
import type { Account } from '../accounts';
import { newsLines } from '../session/Controls';
import { ErrorBar } from '../ErrorBar';
import { Icon } from '../Icon';
import { Card, Empty, Group, Page, Pick, Row, Switch } from '../SettingsParts';
import { Client, type Environment, type ModelList, type ModelNote } from '../client';
import { loadModels, saveModels } from '../modelCache';
import { followModelRefresh } from '../modelRefresh';
import { engineOf } from '../engines';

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

  const labelOf = (m: string) => list?.labels?.[m] ?? m;
  const twice = new Set(all.filter((m, i) => all.findIndex((x) => labelOf(x) === labelOf(m)) !== i).map(labelOf));
  // The id says something only when two names are the same, or when it is what you searched for.
  const idOf = (m: string) => labelOf(m) !== m && (twice.has(labelOf(m)) || q && !labelOf(m).toLowerCase().includes(q)) ? m : '';
  const row = (m: string) => <button key={m} type="button" role="checkbox" aria-checked={approved.has(m)} className="set-hit set-check" onClick={() => toggle(m)}>
    <span className="set-main"><span className="set-name">{labelOf(m)}</span>
      {idOf(m) && <span className="set-id">{idOf(m)}</span>}
      {!all.includes(m) && <span className="set-second">No longer offered</span>}</span>
    <span className={`set-tick${approved.has(m) ? ' on' : ''}`}>{approved.has(m) && <Icon name="check" size={14} />}</span>
  </button>;
  const pick = (id: string, name: string, value: string, set: (v: string) => void, options: [string, string][]) =>
    <Row id={id} name={name} control={<Pick label={name} value={value} onChange={set} options={options} />} />;
  const base = saved.current;
  const changed = list !== null && (def !== base.default || auto !== base.auto || mode !== base.mode || speed !== base.speed
    || (efforts.includes(effort) ? effort : '') !== (efforts.includes(base.effort) ? base.effort : '')
    || approved.size !== base.approved.length || base.approved.some((m) => !approved.has(m)));
  const undo = () => {
    setDef(base.default); setAuto(base.auto); setMode(base.mode); setSpeed(base.speed); setEffort(base.effort);
    setApproved(new Set(base.approved)); setError('');
  };

  return <Page title={`${eng.label}${account.account === 'default' ? '' : ` ${account.account}`}`} sub={env.name} onBack={onBack}
    foot={changed && <div className="set-foot" data-unsaved="">
      <button className="set-btn" disabled={busy} onClick={undo}>Undo</button>
      <button className="primary" disabled={busy} onClick={save}>{busy ? 'Saving…' : 'Save'}</button>
    </div>}>
    {list === null && !error && <Card><Empty>Loading…</Empty></Card>}
    {news.length > 0 && <Card><Row name={newsLines(news).map((l) => <span className="set-block" key={l}>{l}</span>)}
      control={<button className="set-btn" onClick={() => {
        setNews([]);
        client.rpc(env.id, 'model.news', { profileId: account.profile.id }, 15_000).catch(() => { /* shows once more */ });
      }}>OK</button>} /></Card>}
    {list !== null && <>
      <Group title="New chats start with">
        {pick('model', 'Model', def, setDef, [['', 'Agent default'], ...defaults.map((m): [string, string] => [m, labelOf(m)])])}
        {efforts.length > 0 && pick('effort', 'Thinking', effort, setEffort, [['', 'Agent default'], ...efforts.map((x): [string, string] => [x, x.charAt(0).toUpperCase() + x.slice(1)])])}
        {modes.length > 0 && pick('mode', 'Permissions', mode, setMode, [['', 'Allow all actions'], ...modes.map((x): [string, string] => [x.id, x.label])])}
        {speeds.length > 0 && pick('speed', 'Speed', speed, setSpeed, [['', 'Normal'], ...speeds.map((x): [string, string] => [x, x.charAt(0).toUpperCase() + x.slice(1)])])}
      </Group>
      <Group title="Models in the picker" help={<p>Checked models show first. The others are under More. Check none to show all.</p>}>
        <Row name="Add new models automatically" help={<p>Helm checks each new model on this list. A default that follows the newest model changes too.</p>}
          control={<Switch label="Add new models automatically" on={auto} onChange={() => setAuto(!auto)} />} />
        {all.length > 8 && <input type="search" className="use-search" value={query} onChange={(e) => setQuery(e.target.value)}
          aria-label="Search models" placeholder={`Search ${all.length} models`} autoCapitalize="off" autoCorrect="off" />}
        {on.map(row)}{off.map(row)}
        {q && !on.length && !off.length && <Empty>No model has these words.</Empty>}
      </Group>
    </>}
    <ErrorBar text={error} onClose={() => setError('')} />
  </Page>;
}
