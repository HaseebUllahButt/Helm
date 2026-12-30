import { useEffect, useState } from 'react';
import { outUntil, pickRoomiest } from '@helm/protocol/balance';
import type { Client, Environment } from './client';
import type { LimitWindow } from './session/limits';
import { resetPhrase, whenPhrase } from './session/limits';
import { EngineMark } from './EngineMark';
import { engineOf } from './engines';
import { Icon } from './Icon';
import { Card, Empty, Fact, Group, Row } from './SettingsParts';

export interface LimitAccount {
  account: string; engine: string; label: string; displayLabel?: string; aliases: string[];
  /** Who the provider bills, fingerprinted the same on every machine. Absent from older daemons. */
  identity?: string;
  windows: (LimitWindow & { at: number })[];
  /** Codex resets the account has banked; `endsAt` (Unix seconds) when Codex sent the details. */
  resetCredits?: BankedResets;
}
interface BankedResets { available: number; endsAt?: number[]; at: number }
interface LimitsReport { accounts: LimitAccount[]; unsupported: number }

export interface AccountLimitsState {
  reports: Record<string, LimitsReport>;
  failed: Record<string, boolean>;
  now: number;
}

/** What each machine last reported about its accounts' allowances, refreshed every half minute. */
export function useAccountLimits(client: Client, targets: Environment[]): AccountLimitsState {
  const [reports, setReports] = useState<Record<string, LimitsReport>>({});
  const [failed, setFailed] = useState<Record<string, boolean>>({});
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    let live = true;
    const busy = new Set<string>();
    // Only while in sight, and a machine that says the same again draws nothing.
    const refresh = () => {
      if (document.hidden) return;
      setNow(Date.now());
      for (const env of targets) {
        if (busy.has(env.id)) continue;
        busy.add(env.id);
        client.rpc<LimitsReport>(env.id, 'usage.limits', {}, 15_000).then(report => {
          if (!live) return;
          setReports(r => JSON.stringify(r[env.id]) === JSON.stringify(report) ? r : { ...r, [env.id]: report });
          setFailed(f => f[env.id] === false ? f : { ...f, [env.id]: false });
        }).catch(() => {
          if (live) setFailed(f => f[env.id] ? f : { ...f, [env.id]: true });
        }).finally(() => busy.delete(env.id));
      }
    };
    refresh();
    const timer = setInterval(refresh, 30_000);
    document.addEventListener('visibilitychange', refresh);
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', refresh); };
  }, [client, targets.map(e => e.id).join(',')]);
  return { reports, failed, now };
}

/** API-equivalent spend for one login home over the chosen period. */
export interface PlanSpend { key: string; engine: string; profileId: string; costUsd: number; unpriced: boolean }

type Reading = LimitAccount['windows'][number];
/** One account, with the newest reading of each allowance from any machine. */
export interface LimitRow {
  key: string; engine: string; account: LimitAccount;
  /** Every machine's report this row stands for: one account, read in several places. */
  members: LimitAccount[];
  machines: { env: Environment; at: number }[]; windows: Reading[];
  resets?: BankedResets;
}

const nameOf = (a: LimitAccount) => a.displayLabel || a.label;
export const toolName = (engine: string) => engine === 'claude' ? 'Claude' : engineOf(engine).label;
/** "/home/me/.claude" and "~/.claude" name the same login home. */
const tilde = (p: string) => p.replace(/^\/(home|Users)\/[^/|]+/, '~');
const newest = (windows: Reading[]) => windows.length ? Math.max(...windows.map(w => w.at)) : 0;
const sameReadings = (a: Reading[], b: Reading[]) => a.length === b.length
  && a.every(w => b.some(v => v.label === w.label && v.used === w.used && v.resetsAt === w.resetsAt));
/** The short window first, then the week, then anything model-specific. */
const windowOrder = (label: string) => label === '5h' ? 0 : label === '7d' ? 1 : 2;
/** Antigravity reports the week first. Every account shows the short limit first. */
const inOrder = (windows: Reading[]) => [...windows].sort((a, b) => windowOrder(a.label) - windowOrder(b.label));

/** "7d" as a person says it, and how long it lasts. A label can name a model before the time. */
function windowOf(label: string): { name: string; ms: number } {
  const [, model, count, unit] = /^(?:(.+) )?(\d+)([dhm])$/.exec(label) ?? [];
  if (!unit) return { name: label, ms: 0 };
  const n = Number(count);
  const time = unit === 'd' && n === 7 ? 'Week' : `${n} ${{ d: 'day', h: 'hour', m: 'minute' }[unit]}${n === 1 ? '' : 's'}`;
  return { name: model ? `${model} · ${time}` : time, ms: n * { d: 86_400_000, h: 3_600_000, m: 60_000 }[unit as 'd' | 'h' | 'm'] };
}

/**
 * One row per account. Rows are per machine report: two machines' rows
 * become one only when they name the same account, or the same credential
 * (the last part of the account key) with exactly the same readings. Two
 * logins sharing a home folder never merge.
 */
export function limitRows(targets: Environment[], reports: AccountLimitsState['reports'], now: number): LimitRow[] {
  const rows: LimitRow[] = [];
  for (const env of targets) for (const account of reports[env.id]?.accounts ?? []) {
    // A machine that names who the provider bills says so outright; without
    // that (an older daemon), only the same credential reading exactly the
    // same numbers is safe to merge.
    const identity = account.identity ? `${account.engine}|${account.identity}` : '';
    const credential = account.account.split('|')[2];
    const twin = identity ? rows.find(r => r.members.some(m => m.identity && `${m.engine}|${m.identity}` === identity))
      : credential ? rows.find(r => r.account.account === account.account && sameReadings(r.windows, account.windows)) : undefined;
    if (twin) {
      twin.members.push(account);
      if (!twin.machines.some(m => m.env.id === env.id)) twin.machines.push({ env, at: newest(account.windows) });
      else twin.machines = twin.machines.map(m => m.env.id === env.id ? { env, at: Math.max(m.at, newest(account.windows)) } : m);
      const merged = new Map(twin.windows.map(w => [w.label, w]));
      for (const w of account.windows) if ((merged.get(w.label)?.at ?? -1) < w.at) merged.set(w.label, w);
      twin.windows = inOrder([...merged.values()]);
      if ((account.resetCredits?.at ?? 0) > (twin.resets?.at ?? 0)) twin.resets = account.resetCredits;
      continue;
    }
    rows.push({ key: `${env.id}:${account.account}`, engine: account.engine, account, members: [account],
      machines: [{ env, at: newest(account.windows) }], windows: inOrder(account.windows), resets: account.resetCredits });
  }
  // The account with the least left first. One with no live reading sinks.
  const live = (r: LimitRow) => liveOf(r, now);
  const least = (r: LimitRow) => Math.min(...live(r).map(w => 100 - w.used));
  return rows.sort((a, b) => Number(!!live(b).length) - Number(!!live(a).length)
    || Number(!!b.windows.length) - Number(!!a.windows.length)
    || (live(a).length ? least(a) - least(b) : 0));
}

/** A window past its reset says nothing true about now, so it is not drawn. */
const liveOf = (r: LimitRow, now: number) => r.windows.filter(w => !w.resetsAt || w.resetsAt * 1000 > now);
/** Whole percents, but never "0% left" for an account that still has some. */
const leftOf = (w: Reading) => w.used >= 100 ? 0 : Math.max(1, Math.round(100 - w.used));

/**
 * At this pace, when the rest is used up, or 0 when it lasts until the
 * reset. Pace is use so far over time so far; a reading in the window's
 * first twentieth is kept from claiming a thousand percent.
 */
function runsOut(w: Reading) {
  const span = windowOf(w.label).ms;
  if (!span || !w.resetsAt || w.used >= 100) return 0;
  const elapsed = Math.min(1, Math.max(0.05, 1 - (w.resetsAt * 1000 - w.at) / span));
  return w.used / elapsed > 100 ? w.at + (100 - w.used) / w.used * elapsed * span : 0;
}

/** "at 2:58 AM" today, "Sat 6:58 PM" this week, "Jan 9" later. */
function clock(at: number, now: number) {
  const when = new Date(at);
  const time = { hour: 'numeric', minute: '2-digit' } as const;
  if (when.toDateString() === new Date(now).toDateString()) return `at ${when.toLocaleTimeString(undefined, time)}`;
  if (at - now > 6 * 86_400_000) return when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return when.toLocaleString(undefined, { weekday: 'short', ...time });
}

function resets(w: Reading, now: number) {
  if (!w.resetsAt) return 'No reset time';
  const minutes = Math.max(1, Math.round((w.resetsAt * 1000 - now) / 60_000));
  if (minutes >= 24 * 60) return `Resets ${clock(w.resetsAt * 1000, now)}`;
  return `Resets in ${minutes >= 60 ? `${Math.floor(minutes / 60)}h${minutes % 60 ? ` ${minutes % 60}m` : ''}` : `${minutes}m`}`;
}

/** The one thing to know about this account, or nothing. `bad`: the allowances that are the reason. */
function stateOf(row: LimitRow, now: number, next: boolean, brief = false): { text: string; bad?: Reading[] } | null {
  const live = liveOf(row, now);
  if (!live.length) return { text: row.windows.length ? 'No report since the last reset' : 'No limit report yet' };
  const empty = live.filter(w => leftOf(w) === 0);
  if (empty.length) {
    const back = outUntil(empty, now);
    return { text: back ? `Works again ${clock(back * 1000, now)}` : 'No limit left', bad: empty };
  }
  const first = live.filter(w => runsOut(w) > now).sort((a, b) => runsOut(a) - runsOut(b))[0];
  if (first) return { text: `${brief ? 'Runs' : 'At this pace, runs'} out ${clock(runsOut(first), now)}`, bad: [first] };
  const at = newest(row.windows);
  if (now - at > 30 * 60_000) return { text: `Read ${age(at, now)} ago` };
  return next ? { text: 'Next in line' } : null;
}

/** The accounts that new work moves to, one for each tool with several. */
function nextInLine(rows: LimitRow[], now: number) {
  const next = new Set<string>();
  for (const engine of new Set(rows.map(r => r.engine))) {
    const own = rows.filter(r => r.engine === engine);
    const pick = own.length > 1 && pickRoomiest(own.map(r => ({ key: r.key, engine, windows: r.windows })), now);
    if (pick) next.add(pick.key);
  }
  return next;
}

function Name({ row, rows }: { row: LimitRow; rows: LimitRow[] }) {
  const alone = rows.filter(r => r.engine === row.engine).length === 1;
  const name = nameOf(row.account);
  return <>{toolName(row.engine)}{!(alone && name === 'default') && <span className="dim"> {name}</span>}</>;
}

const ABOUT = <p>When an account has no limit left, new work goes to the account of the same tool with the most left. An account that you pick always wins.</p>;
const SHOWN = 4;

/**
 * What each account has left and when it comes back.
 * `brief`: one line for each account, for the Dashboard.
 */
export function Limits({ targets, limits, brief, onUsage }: {
  targets: Environment[]; limits: AccountLimitsState; brief?: boolean; onUsage?: () => void;
}) {
  const { reports, failed, now } = limits;
  const [all, setAll] = useState(false);
  const rows = limitRows(targets, reports, now);
  const next = nextInLine(rows, now);
  // An account that is out, or will be, always shows.
  const need = rows.filter(r => stateOf(r, now, false)?.bad).length;
  const shown = all ? rows : rows.slice(0, Math.max(SHOWN, need));
  const reading = targets.some(e => !reports[e.id] && !failed[e.id]);
  const silent = targets.filter(e => !reports[e.id] && failed[e.id]).map(e => e.name);
  const several = next.size > 0;
  return <Group id="limits" title="Limits" bare help={several ? ABOUT : undefined}
    action={onUsage && <button className="set-text" onClick={onUsage}>Usage<Icon name="forward" size={14} /></button>}>
    {brief ? rows.length > 0 && <Card>{shown.map(row => <BriefRow key={row.key} row={row} rows={rows} now={now} next={next.has(row.key)} onOpen={onUsage} />)}</Card>
      : shown.length > 0 && <div className="lim-grid">
        {shown.map(row => <AccountTile key={row.key} row={row} rows={rows} now={now} next={next.has(row.key)} failed={failed} />)}
      </div>}
    {!rows.length && <Card><Empty>{reading ? 'Reading limits…' : silent.length ? 'No machine sent its limits.' : 'No Claude or Codex account is set up.'}</Empty></Card>}
    {rows.length > shown.length || all && rows.length > SHOWN
      ? <button className="set-text use-more" aria-expanded={all} onClick={() => setAll(!all)}>{all ? 'Show fewer accounts' : `Show all ${rows.length} accounts`}</button> : null}
    {rows.length > 0 && silent.length > 0 && <p className="set-note">No report from {silent.join(', ')}</p>}
  </Group>;
}

function BriefRow({ row, rows, now, next, onOpen }: { row: LimitRow; rows: LimitRow[]; now: number; next: boolean; onOpen?: () => void }) {
  const live = liveOf(row, now);
  const state = stateOf(row, now, next, true);
  const tight = live.length ? Math.min(...live.map(leftOf)) : null;
  return <Row icon={<EngineMark engine={row.engine} />} name={<Name row={row} rows={rows} />}
    second={state && <span className={state.bad ? 'bad' : undefined}>{state.text}</span>}
    value={tight === null ? undefined : <b className={`lim-left${state?.bad ? ' bad' : ''}`}>{tight}% left</b>} onClick={onOpen} />;
}

function AccountTile({ row, rows, now, next, failed }: {
  row: LimitRow; rows: LimitRow[]; now: number; next: boolean; failed: AccountLimitsState['failed'];
}) {
  const [open, setOpen] = useState(false);
  const live = liveOf(row, now);
  const state = stateOf(row, now, next);
  const banked = row.resets && bankedLine(row.resets, now);
  return <section className="set-card lim-account" data-account={row.key}>
    <button type="button" className="lim-head" aria-expanded={open} onClick={() => setOpen(!open)}>
      <EngineMark engine={row.engine} />
      <span className="set-main"><span className="set-name"><Name row={row} rows={rows} /></span>
        {state && <span className={state.bad ? 'set-second bad' : 'set-second'}>{state.text}</span>}</span>
      <Icon name="down" size={15} className={`set-chev${open ? ' open' : ''}`} />
    </button>
    {live.length > 0 && <div className="lim-windows">{live.map(w => {
      const left = leftOf(w);
      return <div className={`lim-window${state?.bad?.includes(w) ? ' bad' : ''}`} key={w.label}>
        <span className="lim-name">{windowOf(w.label).name}</span><b className="lim-left">{left}% left</b>
        <div className="use-track" role="meter" aria-label={`${toolName(row.engine)} ${nameOf(row.account)}, ${windowOf(w.label).name}, left`}
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={left}><span style={{ width: `${left}%` }} /></div>
        <span className="lim-reset" title={resetPhrase(w.resetsAt, now)}>{resets(w, now)}</span>
      </div>;
    })}</div>}
    {open && <div className="lim-more">
      {live.filter(w => w.resetsAt).map(w => <Fact key={w.label} name={`${windowOf(w.label).name} resets`}>{whenPhrase(w.resetsAt! * 1000, now).replace(/^in [^,]+, (at )?/, '')}</Fact>)}
      {banked && <Fact name="Banked resets">{banked}</Fact>}
      <Fact name="Read on">{row.machines.map(({ env, at }) => `${env.name}${failed[env.id] ? ' (does not answer)' : at ? `, ${age(at, now)} ago` : ''}`).join(' · ')}</Fact>
    </div>}
  </section>;
}

/** What one account, or one login home that several share, cost in a period. */
export interface AccountSpend { key: string; engine: string; name: string; second?: string; costUsd: number; unpriced: boolean }

/**
 * Spend is counted per login home. It belongs to an account only when
 * exactly one account uses that home; a shared home gets a row of its own.
 */
export function accountSpend(rows: LimitRow[], spend: PlanSpend[]): AccountSpend[] {
  const out: AccountSpend[] = [];
  const byAccount = new Map<string, AccountSpend>();
  for (const s of spend) {
    const owners = rows.filter(({ members }) => members.some(a => a.engine === s.engine
      && (tilde(a.account.split('|')[1] ?? '') === s.key.slice(s.engine.length + 1) || a.aliases.includes(s.profileId))));
    // The same account read on several machines is still one account.
    const one = owners.length > 0 && owners.every(o => o.account.account === owners[0].account.account);
    const same = one ? byAccount.get(owners[0].key) : undefined;
    // One account used from homes with different names (~/.claude-personal
    // here, ~/.claude there) is still one bill: add the homes together.
    if (same) { same.costUsd += s.costUsd; same.unpriced ||= s.unpriced; continue; }
    const row: AccountSpend = { key: s.key, engine: s.engine, costUsd: s.costUsd, unpriced: s.unpriced,
      name: one ? nameOf(owners[0].account) : (owners.length ? s.key.split('|')[1] : s.profileId) || 'default',
      second: one || !owners.length ? undefined : `Shared by ${owners.map(o => nameOf(o.account)).join(', ')}` };
    if (one) byAccount.set(owners[0].key, row);
    out.push(row);
  }
  return out.filter(s => s.costUsd > 0 || s.unpriced).sort((a, b) => b.costUsd - a.costUsd);
}

/** "2, the next one ends Nov 30", without the ones already ended. */
function bankedLine(resets: BankedResets, now: number) {
  const ended = resets.endsAt?.filter(at => at * 1000 <= now).length ?? 0;
  const count = Math.max(0, resets.available - ended);
  if (!count) return null;
  const next = resets.endsAt?.find(at => at * 1000 > now);
  const ends = next && (next * 1000 - now < 2 * 86_400_000 ? whenPhrase(next * 1000, now)
    : new Date(next * 1000).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }));
  return `${count}${ends ? `, the next one ends ${ends}` : ''}`;
}

function age(at: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000));
  return minutes < 1 ? '1m' : minutes < 60 ? `${minutes}m` : minutes < 1440 ? `${Math.floor(minutes / 60)}h` : `${Math.floor(minutes / 1440)}d`;
}
