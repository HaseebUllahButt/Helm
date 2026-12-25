import { PriceEditor, readPrices } from './UsagePrices';
import { cost, count, money } from './usageFormat';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Client, Environment, UsagePrices, UsageDay, UsageReport, UsageGroup, UsageTotals } from './client';
import { hitRate, cacheSaved } from './client';
import { loadUsage, saveUsage, mergeReports, today, daysAgo } from './usageCache';
import { BackIcon, Icon } from './Icon';
import { EngineMark } from './EngineMark';
import { engineOf } from './engines';
import { AccountLimits, useAccountLimits } from './AccountLimits';
import type { PlanSpend } from './AccountLimits';
import { Sheet } from './Modal';

/**
 * What the agents on this network have cost.
 *
 * Read from what each CLI already wrote, not from helm's own event log - that
 * is trimmed to the last couple of thousand events, so a long thread would
 * start forgetting what its early turns cost. The daemon pre-aggregates, so
 * what crosses the wire is day-by-model buckets rather than the gigabytes of
 * transcript behind them.
 *
 * One screen, two scopes: every machine summed, or one machine on its own.
 * The facets are the same either way, because the question ("where did it go?")
 * is the same.
 */

/** The windows a bill is actually read in. */
const WINDOWS = [
  { id: '1d', label: 'Today', from: () => today() },
  { id: '7d', label: '7 days', from: () => daysAgo(6) },
  { id: '30d', label: '30 days', from: () => daysAgo(29) },
  { id: 'all', label: 'All', from: () => '' },
] as const;

const FACETS = [
  { id: 'model', label: 'Model' },
  { id: 'engine', label: 'CLI' },
  { id: 'provider', label: 'Provider' },
  { id: 'project', label: 'Folder' },
  { id: 'machine', label: 'Machine' },
] as const;

type WindowId = typeof WINDOWS[number]['id'];
type FacetId = typeof FACETS[number]['id'];
/** The facets the daemon's own groups can fold onto; machine is a per-report fold. */
type GroupFacet = Exclude<FacetId, 'machine'>;

/** A group to chart: a daemon fold, or one machine's whole report. */
interface ChartGroup extends UsageGroup {
  machine?: string;
  /** Stable identity where the folded fields would not be. */
  key?: string;
}

const METRICS = [
  { id: 'costUsd', label: 'Cost' },
  { id: 'total', label: 'Tokens' },
  { id: 'turns', label: 'Turns' },
] as const;
type Metric = typeof METRICS[number]['id'];
const amount = (t: UsageTotals, metric: Metric) => metric === 'costUsd' ? cost(t) : count(t[metric]);

const shortFolder = (p: string) => {
  if (!p) return 'unknown';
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
  useEffect(() => { setModel(null); }, [scope, win, until, targets.map(e => e.id).join(',')]);
  const answered = targets.filter(e => reports[e.id]);
  // Give a copied estimate to the same machine regardless of reply order.
  const merged = useMemo(() => mergeReports(answered.map(e => ({ env: e.id, report: reports[e.id] }))),
    [reports, answered.map(e => e.id).join(',')]);
  const scoped = merged.totals;
  const unpriced = [...new Set(merged.groups.filter(g => g.unpriced).map(g => g.model ?? ''))];
  const editable = [...new Set([...unpriced, ...Object.keys(prices)])];
  const metric = choice ?? (scoped.total && !scoped.costUsd ? 'total' : 'costUsd');
  const groups = facet === 'machine'
    ? answered.map(e => ({ ...merged.machineTotals.get(e.id)!, machine: e.name, key: e.id }))
    : groupBy(merged.groups, facet);
  const missing = targets.filter(e => !reports[e.id] && !pending.has(e.id));
  const saved = answered.filter(e => reports[e.id].stale);
  const start = since || merged.daily[0]?.date || until;
  const period = win === '1d' ? dayLabel(until, true) : `${dayLabel(start)} – ${dayLabel(until)}`;
  const busy = pending.size > 0;
  const label = METRICS.find(m => m.id === metric)!.label;

  return <>
    <div className="bar usage-bar">
      <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
      <h1>Usage</h1>
      <select aria-label="Machine" value={scope} onChange={e => setScope(e.target.value)}>
        <option value="all">All machines</option>
        {envs.map(env => <option key={env.id} value={env.id}>{env.name}</option>)}
      </select>
      <button className="iconbtn" aria-label="Read usage again" title="Read usage again" disabled={busy || !targets.length}
        onClick={() => refresh(true)}><Icon name="refresh" size={18} /></button>
    </div>
    <div className="scroll"><div className="pad usage usage-report">
      <div className="usage-controls">
        <Tabs label="Period" items={WINDOWS} value={win} onChange={setWin} />
        <span>{period}</span>
      </div>
      {!answered.length ? busy ? <div className="empty quiet">Helm is reading usage records.</div> :
        <div className="empty quiet">
          <p>{targets.length ? 'No machine has sent a usage report.' : 'No machines can report usage.'}</p>
          {!!targets.length && <button className="linkish" onClick={() => refresh(false)}>Retry usage</button>}
        </div> : <>
        {(busy || !!saved.length || !!missing.length || unpriced.length > 0) && <div className="usage-status" role="status">
          {busy && <div>Reading usage from {targets.filter(e => pending.has(e.id)).map(e => e.name).join(', ')}…</div>}
          {!!missing.length && <div>Missing reports from {missing.map(e => e.name).join(', ')}.</div>}
          {!!saved.length && <div>Using saved reports for {saved.map(e => `${e.name} (${new Date(reports[e.id].at).toLocaleString()})`).join(', ')}.</div>}
          {unpriced.length > 0 && <div className="usage-price-note">
            <span>Cost excludes {unpriced.length} {unpriced.length === 1 ? 'model' : 'models'}.</span>
            <button className="linkish" onClick={() => setEditing(editable[0])}>Add prices</button>
          </div>}
        </div>}
        <div className="usage-overview">
          <section className="usage-card usage-spend" aria-label="Total">
            <Headline totals={scoped} metric={metric} onMetric={setMetric} />
            <DailyBars daily={merged.daily} since={since} until={until} metric={metric} />
            <CacheLine totals={scoped} />
          </section>
          <section className="usage-where" aria-label="Usage by group">
            <div className="usage-where-head">
              <h2 className="section">{label} by</h2>
              <select aria-label="Group by" value={facet} onChange={e => setFacet(e.target.value as FacetId)}>
                {FACETS.map(f => <option key={f.id} value={f.id}>{f.label}</option>)}
              </select>
            </div>
            <Breakdown key={facet} groups={groups} metric={metric} facet={facet} onModel={setModel} />
            {facet === 'model' && !unpriced.length && editable.length > 0 && <div className="usage-price-note">
              <button className="linkish" onClick={() => setEditing(editable[0])}>Edit prices</button>
            </div>}
          </section>
        </div>
        {!!merged.estimates?.length && <p className="usage-note">
          Helm uses Claude Code daily totals to estimate usage for deleted chats. The folder list groups those estimates together.
        </p>}
      </>}
      <AccountLimits targets={targets} limits={limits}
        spend={answered.length ? planSpend(merged.groups, merged.accounts) : undefined} win={answered.length ? win : undefined} />
    </div></div>
    {model !== null && <ModelDetail key={model} client={client} targets={targets} model={model} since={since}
      until={until} metric={metric} prices={prices} onPrice={() => { setModel(null); setEditing(model); }} onClose={() => setModel(null)} />}
    {editing !== null && <PriceEditor initial={editing} models={[...new Set([editing, ...editable])]} prices={prices}
      onSave={next => { setPrices(next); setEditing(null); }} onClose={() => setEditing(null)} />}
  </>;
}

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
  const answered = Object.keys(reports).length;
  const pending = done.length < targets.length;
  return <Sheet label={`${model || 'Unknown model'} usage`} onClose={onClose}>
    <div className="usage-model-detail">
      <div className="modal-head"><div className="modal-title">{model || 'Unknown model'}</div><button className="ghost" onClick={onClose}>Close</button></div>
      {pending && <p role="status" className="usage-limits-note">Helm is reading model history.</p>}
      {answered > 0 && <>
        <Headline totals={t} metric={selected} onMetric={setSelected} />
        <DailyBars daily={merged.daily} since={since} until={until} metric={selected} />
        {Object.values(reports).some(r => r.stale) && <p className="usage-limits-note">Includes saved reports.</p>}
        {(t.unpriced || Object.hasOwn(prices, model)) && <button className="linkish" onClick={onPrice}>
          {t.unpriced ? 'Add model price' : 'Edit model price'}
        </button>}
        <dl className="usage-token-detail">
          {([['Total tokens', t.total], ['Turns', t.turns], ['New input', t.input], ['Output', t.output], ['Reused input', t.cacheRead], ['Input saved for reuse', t.cacheWrite], ['Reasoning', t.reasoning]] as const)
            .map(([label, count]) => <div key={label}><dt title={label === 'Reasoning' ? 'Output includes reasoning tokens when the provider reports them.' : undefined}>{label}</dt><dd>{count.toLocaleString()}</dd></div>)}
        </dl>
      </>}
      {!pending && answered === 0 && <p className="usage-limits-note">Helm cannot get model history. Check machine connections and updates.</p>}
      <p className="usage-limits-note" title={targets.map(e => e.name).join(', ')}>{answered} of {targets.length} {targets.length === 1 ? 'machine' : 'machines'}</p>
    </div>
  </Sheet>;
}

/** The app's segmented control: one choice of a few, the chosen one lit. */
function Tabs<T extends string>({ label, items, value, onChange }: {
  label: string; items: readonly { id: T; label: string }[]; value: T; onChange: (id: T) => void;
}) {
  return <div className="segmented usage-tabs" role="group" aria-label={label}>
    {items.map((item) => <button key={item.id} className={item.id === value ? 'on' : ''} aria-pressed={item.id === value}
      onClick={() => onChange(item.id)}>{item.label}</button>)}
  </div>;
}

const DAY_MS = 86_400_000;
const dayLabel = (date: string, long = false) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined,
  { weekday: long ? 'short' : undefined, month: 'short', day: 'numeric',
    year: date.slice(0, 4) !== today().slice(0, 4) ? 'numeric' : undefined });

function Headline({ totals, metric, onMetric }: {
  totals: UsageTotals; metric: Metric; onMetric: (metric: Metric) => void;
}) {
  return <div className="usage-hero" role="group" aria-label="Measure">
    {METRICS.map(({ id, label }) => <button key={id} aria-pressed={metric === id} onClick={() => onMetric(id)}
      title={id === 'costUsd' ? 'Estimated at pay-per-use prices' : totals[id].toLocaleString()}>
      <span>{id === 'costUsd' ? 'Est. cost' : label}</span>
      <b className={id === 'costUsd' ? 'usage-hero-fig' : undefined} data-long={amount(totals, id).length > 7}>
        {amount(totals, id)}
      </b>
    </button>)}
  </div>;
}

function CacheLine({ totals }: { totals: UsageTotals }) {
  const saved = cacheSaved(totals);
  return <div className="usage-cache">
    <span>At pay-per-use prices</span>
    {(totals.cacheRead > 0 || totals.cacheWrite > 0) && <span>
      {percent(hitRate(totals))} cached
      {saved !== 0 && <> · <b>{money(Math.abs(saved))} {saved < 0 ? 'extra' : 'saved'}</b></>}
    </span>}
  </div>;
}

// Include quiet days. Each point keeps its date so an arriving report can
// extend the history without changing which date the user selected.
function DailyBars({ daily, since, until, metric }: {
  daily: UsageDay[]; since: string; until: string; metric: Metric;
}) {
  const [active, setActive] = useState<string | null>(null);
  const first = since || daily[0]?.date;
  const length = (Date.parse(until) - Date.parse(first)) / DAY_MS + 1;
  const weekly = length > 62;
  const bars = useMemo(() => {
    if (!first || length < 2 || !Number.isFinite(length)) return [];
    const byDate = new Map(daily.map(d => [d.date, d]));
    const out = [];
    for (let i = 0; i < length; i += weekly ? 7 : 1) {
      const date = new Date(Date.parse(first) + i * DAY_MS).toISOString().slice(0, 10);
      let value = 0, unpriced = false, end = date;
      for (let j = i; j < Math.min(length, i + (weekly ? 7 : 1)); j++) {
        end = new Date(Date.parse(first) + j * DAY_MS).toISOString().slice(0, 10);
        const day = byDate.get(end);
        value += day?.[metric] ?? 0;
        if (day?.unpriced) unpriced = true;
      }
      out.push({
        date, value,
        label: weekly ? `${dayLabel(date)} – ${dayLabel(end)}` : dayLabel(date, true),
        short: length <= 7 ? new Date(date + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' }) : dayLabel(date),
        amount: metric === 'costUsd' ? cost({ costUsd: value, unpriced }) : count(value),
      });
    }
    return out;
  }, [daily, first, length, weekly, metric]);
  if (!bars.length) return null;
  const peak = bars.reduce((a, b) => b.value > a.value ? b : a);
  if (!peak.value) return null;
  const selected = bars.find(b => b.date === active);
  const shown = selected || peak;
  const title = `${METRICS.find(m => m.id === metric)!.label} per ${weekly ? 'week' : 'day'}`;
  const every = length <= 7;
  const dailyAverage = bars.reduce((sum, b) => sum + b.value, 0) / length;
  const average = metric === 'costUsd' ? money(dailyAverage)
    : dailyAverage < 0.1 ? '<0.1' : count(Math.round(dailyAverage * 10) / 10);
  const unit = 10 ** Math.floor(Math.log10(peak.value / 4));
  const half = Math.ceil(peak.value / unit) * unit / 2;
  const step = metric === 'costUsd' ? half : Math.ceil(half);
  const ceiling = step * 2;
  const tick = (n: number) => (metric === 'costUsd' ? '$' : '') + (n < 10 ? +n.toPrecision(3) : count(n));
  const ticks = every ? bars : [bars[0], bars[Math.floor(bars.length / 2)], bars[bars.length - 1]];
  return <div className="usage-days">
    <div className="usage-days-head">
      <span>{weekly ? title : `${average} / day`}</span>
      <span>{!selected && 'Peak · '}{shown.label} <b>{shown.amount}</b></span>
    </div>
    <div className="usage-plot">
      <div className="usage-scale" aria-hidden="true"><span>{tick(ceiling)}</span><span>{tick(step)}</span><span>0</span></div>
      <div className="usage-days-bars" role="group" aria-label={title} onMouseLeave={() => setActive(null)}>
        {bars.map(b => <button key={b.date} type="button" className="usage-day" aria-pressed={b === shown}
          aria-label={`${b.label}, ${b.amount}`} onMouseEnter={() => setActive(b.date)} onFocus={() => setActive(b.date)}
          onBlur={() => setActive(null)} onClick={() => setActive(b.date)}>
          {b.value > 0 && <span style={{ height: `${100 * b.value / ceiling}%` }} />}
        </button>)}
      </div>
      <div className={`usage-days-axis${every ? ' every' : ''}`} aria-hidden="true">
        {ticks.map(b => <span key={b.date}>{b.short}</span>)}
      </div>
    </div>
  </div>;
}

/**
 * A share that is not exact must never round up to a whole: 99.96% cached is
 * not 100%, and a rounded "100%" would claim a rate the raw counts deny.
 */
const percent = (rate: number) => {
  if (rate <= 0) return '0%';
  if (rate >= 1) return '100%';
  if (rate < 0.001) return '<0.1%';
  return `${Math.min(99.9, Math.round(rate * 1000) / 10)}%`;
};

/**
 * API-equivalent spend per login home, summed across machines that share it,
 * for the account rows to set beside each allowance. Usage is counted per
 * login home, so several logins sharing one config folder are one line here.
 */
const PLAN_ENGINES = new Set(['claude', 'codex']);
/** "/home/me/.claude" and "~/.claude" name the same account. */
const tilde = (p: string) => p.replace(/^\/(home|Users)\/[^/|]+/, '~');

function planSpend(groups: ChartGroup[], accounts: UsageReport['accounts']): PlanSpend[] {
  const spend = new Map<string, PlanSpend>();
  const at = (engine: string, account: string, profileId: string) => {
    const key = `${engine}|${tilde(account.split('|')[1] ?? '')}`;
    if (!spend.has(key)) spend.set(key, { key, engine, profileId, costUsd: 0, unpriced: false });
    return spend.get(key)!;
  };
  for (const a of accounts) if (PLAN_ENGINES.has(a.engine)) at(a.engine, a.account, a.profileId);
  for (const g of groups) {
    if (!g.account || !g.engine || !PLAN_ENGINES.has(g.engine)) continue;
    const cur = at(g.engine, g.account, '');
    cur.costUsd += g.costUsd || 0;
    if (g.unpriced) cur.unpriced = true;
  }
  return [...spend.values()].sort((a, b) => b.costUsd - a.costUsd);
}

const SHOWN = 6;

/** A model run from several CLIs has no one engine: its maker's mark stands in. */
const MAKERS: [RegExp, string][] = [[/^claude-/, 'claude'], [/^(gpt-|o\d)/, 'codex'], [/^grok-/, 'grok'], [/^gemini-/, 'gemini'], [/^kimi-/, 'kimi']];
function makerOf(model?: string) {
  const id = (model ?? '').split('/').pop()!.toLowerCase();
  return MAKERS.find(([re]) => re.test(id))?.[1];
}

function Breakdown({ groups, metric, facet, onModel }: {
  groups: ChartGroup[]; metric: Metric; facet: FacetId; onModel: (model: string) => void;
}) {
  const [all, setAll] = useState(false);
  const [query, setQuery] = useState('');
  const sorted = groups.filter(g => g.costUsd || g.total || g.turns)
    .sort((a, b) => b[metric] - a[metric] || b.total - a.total);
  if (!sorted.length) return <div className="empty quiet">No usage in this period.</div>;

  const whole = sorted.reduce((s, g) => s + g[metric], 0);
  const name = (g: ChartGroup) =>
    facet === 'project' ? shortFolder(g.project || '')
      : facet === 'machine' ? g.machine || 'Unknown'
        : facet === 'engine' ? engineOf(g.engine).label
          : g[facet] || 'Unknown';
  const marked = facet === 'model' || facet === 'engine';
  const term = query.trim().toLowerCase();
  const shown = term ? sorted.filter(g => (facet === 'project' ? g.project || name(g) : name(g)).toLowerCase().includes(term))
    : all ? sorted : sorted.slice(0, SHOWN);

  return <>
    {(sorted.length > SHOWN || query) && <div className="usage-filter">
      <input type="search" aria-label="Filter results" placeholder="Filter results" value={query} onChange={e => setQuery(e.target.value)} />
    </div>}
    {!shown.length && <p className="usage-limits-note">No results match this filter.</p>}
    <ul className="usage-shares">
      {shown.map(g => {
        const fraction = whole ? g[metric] / whole : 0;
        const share = fraction ? percent(fraction) : '';
        const details = [
          metric !== 'costUsd' && cost(g),
          metric !== 'total' && `${count(g.total)} tokens`,
          metric !== 'turns' && `${count(g.turns)} ${g.turns === 1 ? 'turn' : 'turns'}`,
        ].filter(Boolean).join(' · ');
        const body = <>
          {marked && <EngineMark engine={g.engine ?? makerOf(g.model)} className="usage-share-mark" />}
          <span className="usage-share-main">
            <span className="usage-share-name" title={facet === 'project' ? g.project : name(g)}>{name(g)}</span>
            {/* A model opens its own page with these numbers. */}
            {facet !== 'model' && <small>{details}</small>}
          </span>
          <span className="usage-share-value">{amount(g, metric)}<small>{share}</small></span>
          {facet === 'model' && <Icon name="forward" size={14} className="usage-share-go" />}
          {!!whole && <span className="usage-share-track" aria-hidden><span style={{ width: `${fraction * 100}%` }} /></span>}
        </>;
        return <li key={g.key ?? g[facet] ?? ''}>
          {facet === 'model'
            ? <button className="usage-share" aria-label={`${name(g)}, ${amount(g, metric)}, ${share}, ${details}`} onClick={() => onModel(g.model ?? '')}>{body}</button>
            : <div className="usage-share">{body}</div>}
        </li>;
      })}
    </ul>
    {!term && sorted.length > SHOWN && <button className="linkish usage-more" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? 'Show fewer' : `Show ${sorted.length - SHOWN} more`}
    </button>}
  </>;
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
