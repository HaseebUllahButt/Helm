import { today } from './usageCache';
import { count } from './usageFormat';
import { Row } from './SettingsParts';

const DAY_MS = 86_400_000;
const dayLabel = (date: string, long = false) => new Date(`${date}T12:00:00`).toLocaleDateString(undefined,
  { weekday: long ? 'short' : undefined, month: 'short', day: 'numeric',
    year: date.slice(0, 4) !== today().slice(0, 4) ? 'numeric' : undefined });

/**
 * The bars of a period, one for each day, or for each week of a long one.
 * Quiet days stay in, and each bar keeps its date, so an arriving report can
 * extend the history without changing which day is selected.
 */
export function periodBars(first: string | undefined, until: string, read: (dates: string[]) => { value: number; amount: string }) {
  const length = first ? (Date.parse(until) - Date.parse(first)) / DAY_MS + 1 : 0;
  const weekly = length > 62, size = weekly ? 7 : 1;
  const bars: Bar[] = [];
  if (first && length >= 2 && Number.isFinite(length)) for (let i = 0; i < length; i += size) {
    const dates = Array.from({ length: Math.min(size, length - i) }, (_, j) => new Date(Date.parse(first) + (i + j) * DAY_MS).toISOString().slice(0, 10));
    bars.push({ date: dates[0], ...read(dates),
      label: weekly ? `${dayLabel(dates[0])} – ${dayLabel(dates[dates.length - 1])}` : dayLabel(dates[0], true),
      short: length <= 7 ? new Date(dates[0] + 'T12:00:00').toLocaleDateString(undefined, { weekday: 'short' }) : dayLabel(dates[0]) });
  }
  return { length, weekly, bars };
}

export interface Bar { date: string; value: number; label: string; short: string; amount: string }
/** `unit`: '$' stands before the numbers of the scale, 's' after them. */
export function Bars({ bars, title, every, unit: mark, active, onActive }: {
  bars: Bar[]; title: string; every: boolean; unit: '' | '$' | 's'; active: string | null; onActive: (date: string | null) => void;
}) {
  const peak = Math.max(0, ...bars.map(b => b.value));
  if (!peak) return null;
  const unit = 10 ** Math.floor(Math.log10(peak / 4));
  const half = Math.ceil(peak / unit) * unit / 2;
  const step = mark ? half : Math.ceil(half);
  const ceiling = step * 2;
  const tick = (n: number) => (mark === '$' ? '$' : '') + (n < 10 ? +n.toPrecision(3) : count(n)) + (mark === 's' ? ' s' : '');
  const ticks = every ? bars : [bars[0], bars[Math.floor(bars.length / 2)], bars[bars.length - 1]];
  return <div className="use-plot">
    <div className="use-scale" aria-hidden="true"><span>{tick(ceiling)}</span><span>{tick(step)}</span><span>0</span></div>
    <div className={`use-bars${active ? ' picking' : ''}`} role="group" aria-label={title} onMouseLeave={() => onActive(null)}>
      {bars.map(b => <button key={b.date} type="button" className="use-bar" aria-pressed={b.date === active}
        aria-label={`${b.label}, ${b.amount}`} onMouseEnter={() => onActive(b.date)} onFocus={() => onActive(b.date)}
        onBlur={() => onActive(null)} onClick={() => onActive(b.date)}>
        {b.value > 0 && <span style={{ height: `${100 * b.value / ceiling}%` }} />}
      </button>)}
    </div>
    <div className={`use-axis${every ? ' every' : ''}`} aria-hidden="true">
      {ticks.map(b => <span key={b.date}>{b.short}</span>)}
    </div>
  </div>;
}

/**
 * A share that is not exact must never round up to a whole: 99.96% cached is
 * not 100%, and a rounded "100%" would claim a rate the raw counts deny.
 */
export const percent = (rate: number) => {
  if (rate <= 0) return '0%';
  if (rate >= 1) return '100%';
  if (rate < 0.01) return '<1%';
  return `${Math.min(99, Math.round(rate * 100))}%`;
};

/** A line with its share of the whole under it. */
export function Share({ icon, name, second, value, fraction, title, label, open, onClick, children }: {
  icon?: React.ReactNode; name: React.ReactNode; second?: string; value: string; fraction: number;
  title?: string; label?: string; open?: boolean; onClick?: () => void; children?: React.ReactNode;
}) {
  const share = fraction ? percent(fraction) : '';
  return <li className="use-share">
    <Row icon={icon} name={name} second={second} title={title} label={label} open={open} onClick={onClick}
      value={<><b>{value}</b>{share && <span className="use-part">{share}</span>}</>} />
    <span className="use-track" aria-hidden><span style={{ width: `${fraction * 100}%` }} /></span>
    {children}
  </li>;
}

