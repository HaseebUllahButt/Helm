import { Bars, Share, percent, periodBars } from './UsageParts';
import { Work } from './UsageWork';
import { PriceEditor, readPrices } from './UsagePrices';
import { cost, count, modelName, money } from './usageFormat';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Client, Environment, UsagePrices, UsageDay, UsageReport, UsageGroup, UsageTotals } from './client';
import { hitRate, cacheSaved } from './client';
import { loadUsage, saveUsage, mergeReports, today, daysAgo } from './usageCache';
import { Icon } from './Icon';
import { EngineMark } from './EngineMark';
import { engineOf } from './engines';
import { Limits, accountSpend, limitRows, planSpend, toolName, useAccountLimits, useWeekUse } from './AccountLimits';
import type { AccountSpend } from './AccountLimits';
import { Sheet } from './Modal';
import { Card, Choice, Empty, Group, Page, Pick, Row } from './SettingsParts';
import { waitingSince } from './useNow';

/**
 * What each account has left, and what the agents on this network have cost.
 *
 * Read from what each CLI already wrote, not from helm's own event log - that
 * is trimmed to the last couple of thousand events, so a long thread would
 * start forgetting what its early turns cost. The daemon pre-aggregates, so
 * what crosses the wire is day-by-model buckets rather than the gigabytes of
 * transcript behind them.
 *
 * One screen, two scopes: every machine summed, or one machine on its own.
 */

/** The windows a bill is actually read in. */
const WINDOWS = [
  { id: '1d', label: 'Today', from: () => today() },
  { id: '7d', label: '7 days', from: () => daysAgo(6) },
  { id: '30d', label: '30 days', from: () => daysAgo(29) },
  { id: 'all', label: 'All', from: () => '' },
] as const;

const FACETS = [
  ['model', 'Model'], ['account', 'Account'], ['project', 'Folder'],
  ['engine', 'Tool'], ['machine', 'Machine'], ['provider', 'Provider'],
] as const;

type WindowId = typeof WINDOWS[number]['id'];
type FacetId = typeof FACETS[number][0];
/** The facets the daemon's own groups can fold onto. A machine is a whole report; an account is a login home. */
type GroupFacet = Exclude<FacetId, 'machine' | 'account'>;

const METRICS = [['costUsd', 'Cost'], ['total', 'Tokens'], ['turns', 'Turns']] as const;
type Metric = typeof METRICS[number][0];
const metricName = (metric: Metric) => METRICS.find(([id]) => id === metric)![1];
const amount = (t: UsageTotals, metric: Metric) => metric === 'costUsd' ? cost(t) : count(t[metric]);

const shortFolder = (p: string) => {
  if (!p) return 'Unknown folder';
  const parts = p.replaceAll('\\', '/').replace(/\/+$/, '').split('/');
  return parts.slice(-2).join('/') || p;
};

export function UsageView({ client, envs, initialEnvId, onBack }: {
  client: Client;
  envs: Environment[];
  initialEnvId?: string;
  onBack: () => void;
}) {
  const [prices, setPrices] = useState(readPrices);
  const [editing, setEditing] = useState<string | null>(null);
  const [scope, setScope] = useState(initialEnvId ?? 'all');
  const [win, setWin] = useState<WindowId>('7d');
  const [facet, setFacet] = useState<FacetId>('model');
  const [model, setModel] = useState<string | null>(null);
  const [choice, setMetric] = useState<Metric>();

  // A machine can leave the network while the screen scoped to it is open;
  // the select is controlled, so the scope falls back to every machine
  // rather than pointing at an option that no longer exists.
  useEffect(() => {
    if (scope !== 'all' && !envs.some((e) => e.id === scope)) setScope('all');
  }, [scope, envs]);
  const picked = scope === 'all' ? undefined : envs.find((e) => e.id === scope);
  const targets = picked ? [picked] : envs;

  const since = WINDOWS.find((w) => w.id === win)!.from();
  const until = today();
  const limits = useAccountLimits(client, targets);
  const { reports, pending, refresh } = useReports(client, targets, win, since, until, prices);
  // The week orders the accounts for each period. The screen opens on it.
  const week = useWeekUse(client, targets, win === '7d' ? reports : NONE);
  useEffect(() => { setModel(null); }, [scope, win, until, targets.map(e => e.id).join(',')]);
  const answered = targets.filter(e => reports[e.id]);
  // Give a copied estimate to the same machine regardless of reply order.
  const merged = useMemo(() => mergeReports(answered.map(e => ({ env: e.id, report: reports[e.id] }))),
    [reports, answered.map(e => e.id).join(',')]);
  const totals = merged.totals;
  const unpriced = [...new Set(merged.groups.filter(g => g.unpriced).map(g => g.model ?? ''))];
  const editable = [...new Set([...unpriced, ...Object.keys(prices)])];
  const metric = choice ?? (totals.total && !totals.costUsd ? 'total' : 'costUsd');
  const missing = targets.filter(e => !reports[e.id] && !pending.has(e.id));
  const saved = answered.filter(e => reports[e.id].stale);
  const busy = pending.size > 0;
  // One line at the end about reports that are late, old or not there. It names a machine once.
  const quiet = targets.filter(e => limits.failed[e.id] && !limits.reports[e.id] && reports[e.id] && !reports[e.id].stale);
  const status = answered.length > 0 && [
    busy && `Reading ${targets.filter(e => pending.has(e.id)).map(e => e.name).join(', ')}…`,
    !busy && saved.length > 0 && `Last report from ${saved.map(e => `${e.name}, ${savedAge(reports[e.id].at)}`).join(' and ')}`,
    missing.length > 0 && `No report from ${missing.map(e => e.name).join(', ')}`,
    quiet.length > 0 && `No limits from ${quiet.map(e => e.name).join(', ')}`,
  ].filter(Boolean).join(' · ');

  return <>
    <Page title="Usage" onBack={onBack} wide action={<>
      {envs.length > 1 && <select aria-label="Machine" value={scope} onChange={e => setScope(e.target.value)}>
        <option value="all">All machines</option>
        {envs.map(env => <option key={env.id} value={env.id}>{env.name}</option>)}
      </select>}
      <button className="iconbtn" aria-label="Read usage again" title="Read usage again" disabled={busy || !targets.length}
        onClick={() => refresh(true)}><Icon name="refresh" size={18} /></button>
    </>}>
      <Limits targets={targets} limits={limits} week={week} />
      <div className="use-money">
        <Group id="spending" title="Spending" bare className="use-spending" help={<>
          <p>Cost is an estimate at pay-per-use prices. Your plan can cost less.</p>
          {!!merged.estimates?.length && <p>Helm estimates the usage of deleted chats from daily totals.</p>}
        </>}>
          <Choice label="Period" value={win} onChange={setWin} options={WINDOWS.map(w => [w.id, w.label] as const)} />
          <Card className="use-card">
            {answered.length ? <>
              <Figure totals={totals} daily={merged.daily} since={since} until={until} metric={metric} onMetric={setMetric} />
              {metric === 'costUsd' && unpriced.length > 0 && <Row name={`${unpriced.length} ${unpriced.length === 1 ? 'model has' : 'models have'} no price`}
                control={<button className="set-btn" onClick={() => setEditing(editable[0])}>Add price</button>} />}
            </> : <Empty><span>{busy ? 'Reading usage…' : targets.length ? 'No machine sent a usage report.' : 'No machine can report usage.'}</span>
              {!busy && !!targets.length && <button className="set-btn" onClick={() => refresh(false)}>Try again</button>}</Empty>}
          </Card>
        </Group>
        {merged.groups.length > 0 && <Group id="spending-by" bare title={`${facet === 'account' ? 'Cost' : metricName(metric)} by`} action={
          <Pick label="Group by" value={facet} onChange={setFacet} options={FACETS.filter(([id]) => id !== 'machine' || targets.length > 1)} />}>
          {facet === 'account'
            ? <Accounts spend={accountSpend(limitRows(targets, limits.reports, limits.now), planSpend(merged.groups, merged.accounts))} win={win} />
            : <Breakdown key={facet} metric={metric} facet={facet} onModel={setModel} groups={facet === 'machine'
              ? answered.map(e => ({ ...merged.machineTotals.get(e.id)!, machine: e.name, key: e.id })) : groupBy(merged.groups, facet)} />}
        </Group>}
      </div>
      <Work client={client} targets={targets} since={since} until={until} />
      {status && <p className="set-note use-status" role="status">{status}</p>}
    </Page>
    {model !== null && <ModelDetail key={model} client={client} targets={targets} model={model} since={since}
      until={until} metric={metric} prices={prices} onPrice={() => { setModel(null); setEditing(model); }} onClose={() => setModel(null)} />}
    {editing !== null && <PriceEditor initial={editing} models={[...new Set([editing, ...editable])]} prices={prices}
      onSave={next => { setPrices(next); setEditing(null); }} onClose={() => setEditing(null)} />}
  </>;
}

const NONE = {};
const savedAge = (at: number) => {
  const age = waitingSince(at);
  return age === 'just now' ? age : `${age} ago`;
};

// The device and hub may both remember an offline machine. Keep the newer
// report whichever finishes first, but always prefer a live reading.
function useReports(client: Client, targets: Environment[], win: WindowId, since: string, until: string, prices: UsagePrices) {
  const [reports, setReports] = useState<Record<string, UsageReport>>({});
  const [pending, setPending] = useState(new Set<string>());
  const generation = useRef(0);
  // Never paint a stored total calculated with different rates.
  const cacheVersion = JSON.stringify([since, prices]);
  const refresh = (rebuild: boolean, initial = false) => {
    const request = ++generation.current;
    setPending(new Set(targets.map(e => e.id)));
    if (initial) setReports({});
    for (const { id } of targets) {
      const accept = (report: UsageReport, fromDisk = false) => {
        if (request !== generation.current) return;
        setReports(prev => {
          const cur = prev[id];
          if (report.stale && cur && ((fromDisk && !cur.stale) || cur.at > report.at)) {
            return fromDisk ? prev : { ...prev, [id]: { ...cur, stale: true } };
          }
          return { ...prev, [id]: report };
        });
      };
      if (initial) loadUsage(id, win, cacheVersion).then(hit => {
        if (hit) accept({ ...hit.report, stale: true }, true);
      });
      client.usage(id, { prices, since: since || undefined, until, by: ['engine', 'account', 'model', 'provider', 'project'], rebuild })
        .then(report => {
          if (request !== generation.current) return;
          accept(report);
          if (!report.stale) saveUsage(id, report, win, cacheVersion);
        }).catch(() => {
          if (request !== generation.current) return;
          setReports(prev => prev[id] ? { ...prev, [id]: { ...prev[id], stale: true } } : prev);
        }).finally(() => {
          if (request === generation.current) setPending(p => { const next = new Set(p); next.delete(id); return next; });
        });
    }
  };
  useEffect(() => {
    refresh(false, true);
    return () => { generation.current++; };
  }, [client, targets.map(e => e.id).join(','), win, since, until, prices, targets.map(e => e.online).join(',')]);
  return { reports, pending, refresh };
}

function ModelDetail({ client, targets, model, since, until, metric, prices, onPrice, onClose }: {
  client: Client; targets: Environment[]; model: string; since: string; until: string; metric: Metric; prices: UsagePrices; onPrice: () => void; onClose: () => void;
}) {
  const [reports, setReports] = useState<Record<string, UsageReport>>({});
  const [choice, setSelected] = useState<Metric>();
  const [done, setDone] = useState<string[]>([]);
  useEffect(() => {
    let live = true;
    for (const env of targets) {
      client.usage(env.id, { prices, model, since: since || undefined, until, by: ['model'] }).then(report => {
        // Older daemons ignore unknown filters. Never show their whole bill
        // as this model's history.
        if (report.groups.some(g => g.model !== model) || (!report.groups.length && report.totals.total > 0)) return;
        if (live) setReports(r => ({ ...r, [env.id]: report }));
      }).catch(() => {}).finally(() => { if (live) setDone(d => [...d, env.id]); });
    }
    return () => { live = false; };
  }, [client, model, since, until, prices, targets.map(e => e.id).join(',')]);
  const merged = mergeReports(Object.entries(reports).map(([env, report]) => ({ env, report })));
  const t = merged.totals;
  const selected = choice ?? (metric === 'costUsd' && !t.costUsd && t.total ? 'total' : metric);
  const pending = done.length < targets.length;
  const silent = targets.filter(e => done.includes(e.id) && !reports[e.id]);
  const name = modelName(model);
  const priced = Object.hasOwn(prices, model);
  return <Sheet label={`${name} usage`} onClose={onClose}>
    <div className="set-sheet">
      <div className="modal-head"><div className="modal-title">{name}</div><button className="set-text" onClick={onClose}>Close</button></div>
      {name !== model && model && <p className="set-id">{model}</p>}
      {Object.keys(reports).length > 0 && <>
        <Figure totals={t} daily={merged.daily} since={since} until={until} metric={selected} onMetric={setSelected} />
        <dl className="use-tokens">
          {([['New input', t.input], ['Output', t.output], ['Cached input', t.cacheRead], ['Cache writes', t.cacheWrite], ['Reasoning', t.reasoning]] as const)
            .filter(([label, n]) => label !== 'Reasoning' || n > 0)
            .map(([label, n]) => <div key={label}><dt title={label === 'Reasoning' ? 'Output includes reasoning tokens when the provider reports them.' : undefined}>{label}</dt><dd>{n.toLocaleString()}</dd></div>)}
          {(t.unpriced || priced) && <div><dt>Price</dt><dd><button className="set-btn" onClick={onPrice}>{priced ? 'Edit' : 'Add'}</button></dd></div>}
        </dl>
      </>}
      {pending ? <p className="set-note" role="status">Reading model history…</p>
        : !Object.keys(reports).length ? <p className="set-note">Helm cannot get model history. Check machine connections and updates.</p>
          : silent.length > 0 && <p className="set-note">No report from {silent.map(e => e.name).join(', ')}</p>}
    </div>
  </Sheet>;
}

/** The one number of a period, a line that explains it, and its days. */
function Figure({ totals, daily, since, until, metric, onMetric }: {
  totals: UsageTotals; daily: UsageDay[]; since: string; until: string; metric: Metric; onMetric: (metric: Metric) => void;
}) {
  const [active, setActive] = useState<string | null>(null);
  const { length, weekly, bars } = useMemo(() => {
    const byDate = new Map(daily.map(d => [d.date, d]));
    return periodBars(since || daily[0]?.date, until, dates => {
      const days = dates.map(date => byDate.get(date));
      const value = days.reduce((sum, day) => sum + (day?.[metric] ?? 0), 0);
      return { value, amount: metric === 'costUsd' ? cost({ costUsd: value, unpriced: !value && days.some(day => day?.unpriced) }) : count(value) };
    });
  }, [daily, since, until, metric]);
  const on = bars.find(b => b.date === active);
  const mean = totals[metric] / length;
  const average = metric === 'costUsd' ? money(mean) : mean < 0.1 ? '<0.1' : count(Math.round(mean * 10) / 10);
  const saved = cacheSaved(totals);
  const facts = [
    bars.length > 0 && totals[metric] > 0 && `${average} a day`,
    metric === 'costUsd' && saved !== 0 && (saved > 0 ? `cache saved ${money(saved)}` : `cache cost ${money(-saved)} extra`),
    metric === 'total' && totals.cacheRead > 0 && `${percent(hitRate(totals))} of input from cache`,
  ].filter(Boolean);
  return <div className="use-figure">
    <Pick className="use-measure" label="Measure" value={metric} onChange={onMetric} options={METRICS} />
    <b className="use-number" title={metric === 'costUsd' ? 'Estimated at pay-per-use prices' : totals[metric].toLocaleString()}>{amount(totals, metric)}</b>
    {(on || facts.length > 0 || !totals.turns) && <p className="use-facts">{on ? <>{on.label} · <b>{on.amount}</b></> : totals.turns || totals.total ? facts.join(' · ') : 'No usage in this period'}</p>}
    <Bars bars={bars} title={`${metricName(metric)} per ${weekly ? 'week' : 'day'}`} every={length <= 7} unit={metric === 'costUsd' ? '$' : ''}
      active={active} onActive={setActive} />
  </div>;
}

const PLAN_KEY = 'helm.plans.v1';
const readPlans = (): Record<string, number> => {
  try { return JSON.parse(localStorage.getItem(PLAN_KEY) || '{}') ?? {}; } catch { return {}; }
};

/** The cost of each account beside the price of its plan. */
function Accounts({ spend, win }: { spend: AccountSpend[]; win: WindowId }) {
  const [plans, setPlans] = useState<Record<string, number>>(readPlans);
  const [open, setOpen] = useState('');
  const setPlan = (key: string, value: string) => {
    const n = Number(value);
    // Another window may have saved a price since this one opened.
    const kept = readPlans();
    const next = { ...(Object.keys(kept).length ? kept : plans) };
    if (value.trim() && Number.isFinite(n) && n > 0) next[key] = n; else delete next[key];
    setPlans(next);
    try { localStorage.setItem(PLAN_KEY, JSON.stringify(next)); } catch { /* shown, not kept */ }
  };
  if (!spend.length) return <Card><Empty>No Claude or Codex usage in this period.</Empty></Card>;
  const whole = spend.reduce((sum, s) => sum + s.costUsd, 0);
  // What this period says about a week, to compare with the plan. "All" has no length.
  const perWeek = win === '7d' ? 1 : win === '1d' ? 7 : win === '30d' ? 7 / 30 : null;
  return <Card className="use-list"><ul>{spend.map(s => {
    const price = plans[s.key];
    const times = price && perWeek !== null && !s.unpriced ? s.costUsd * perWeek / (price * 12 / 52) : null;
    return <Share key={s.key} icon={<EngineMark engine={s.engine} />} name={<>{toolName(s.engine)}{(s.name !== 'default' || spend.filter(o => o.engine === s.engine).length > 1) && <span className="dim"> {s.name}</span>}</>}
      second={[s.second, times !== null && `${times.toFixed(1)}× your plan price`].filter(Boolean).join(' · ') || undefined}
      value={cost(s)} fraction={whole ? s.costUsd / whole : 0} open={open === s.key} onClick={() => setOpen(open === s.key ? '' : s.key)}>
      {open === s.key && <label className="set-field use-plan">Plan price for one month, in dollars
        <input type="number" inputMode="decimal" min="0" step="1" placeholder="Example: 200" value={price ?? ''} onChange={e => setPlan(s.key, e.target.value)} />
      </label>}
    </Share>;
  })}</ul></Card>;
}

const SHOWN = 6;

/** A model run from several CLIs has no one engine: its maker's mark stands in. */
const MAKERS: [RegExp, string][] = [[/^claude-/, 'claude'], [/^(gpt-|o\d)/, 'codex'], [/^grok-/, 'grok'], [/^gemini-/, 'gemini'], [/^kimi-/, 'kimi']];
function makerOf(model?: string) {
  const id = (model ?? '').split('/').pop()!.toLowerCase();
  return MAKERS.find(([re]) => re.test(id))?.[1];
}

/** A group to list: a daemon fold, or one machine's whole report. */
interface ListGroup extends UsageGroup {
  machine?: string;
  /** Stable identity where the folded fields would not be. */
  key?: string;
}

function Breakdown({ groups, metric, facet, onModel }: {
  groups: ListGroup[]; metric: Metric; facet: Exclude<FacetId, 'account'>; onModel: (model: string) => void;
}) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const sorted = groups.filter(g => g.costUsd || g.total || g.turns)
    .sort((a, b) => b[metric] - a[metric] || b.total - a.total);
  if (!sorted.length) return <Card><Empty>No usage in this period.</Empty></Card>;

  const whole = sorted.reduce((s, g) => s + g[metric], 0);
  const raw = (g: ListGroup) => (facet === 'machine' ? g.machine : g[facet]) || '';
  const name = (g: ListGroup) => facet === 'project' ? shortFolder(raw(g)) : facet === 'engine' ? engineOf(g.engine).label
    : facet === 'model' ? modelName(raw(g)) : raw(g) || 'Unknown';
  const term = query.trim().toLowerCase();
  const shown = term ? sorted.filter(g => `${raw(g)} ${name(g)}`.toLowerCase().includes(term)) : all ? sorted : sorted.slice(0, SHOWN);

  return <Card className="use-list">
    {(sorted.length > 12 || query) && <input type="search" className="use-search" aria-label="Search this list" placeholder="Search" value={query} onChange={e => setQuery(e.target.value)} />}
    {!shown.length && <Empty>No results.</Empty>}
    <ul>
      {shown.map(g => {
        const fraction = whole ? g[metric] / whole : 0;
        const details = `${cost(g)}, ${count(g.total)} tokens, ${count(g.turns)} ${g.turns === 1 ? 'turn' : 'turns'}`;
        return <Share key={g.key ?? raw(g)} name={name(g)} value={amount(g, metric)} fraction={fraction}
          title={[raw(g), details].filter(Boolean).join('\n')} label={facet === 'model' ? `${raw(g)}, ${name(g)}, ${details}` : undefined}
          icon={(facet === 'model' || facet === 'engine') && <EngineMark engine={g.engine ?? makerOf(g.model)} />}
          onClick={facet === 'model' ? () => onModel(g.model ?? '') : undefined} />;
      })}
    </ul>
    {!term && sorted.length > SHOWN && <button className="set-text use-more" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? 'Show fewer' : `Show ${sorted.length - SHOWN} more`}
    </button>}
  </Card>;
}

/** Fold the daemon's groups down to one dimension. */
function groupBy(groups: UsageGroup[], facet: GroupFacet): UsageGroup[] {
  const out = new Map<string, UsageGroup>();
  for (const g of groups) {
    const k = g[facet] ?? '';
    const cur = out.get(k);
    if (!cur) { out.set(k, { ...g }); continue; }
    for (const f of ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning', 'total', 'turns',
      'costUsd', 'cacheSavedUsd', 'cacheWritePremiumUsd'] as const) {
      cur[f] += g[f] || 0;
    }
    if (g.unpriced) cur.unpriced = true;
    // Once a fold spans engines, the dot would be a lie about which one.
    if (cur.engine !== g.engine) cur.engine = undefined;
  }
  return [...out.values()];
}
