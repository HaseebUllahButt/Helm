import type { UsageTotals } from './client';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export const count = (n: number) => n >= 10_000 ? compact.format(n) : n.toLocaleString();

export function money(n: number) {
  if (n > 0 && n < 0.001) return '<$0.001';
  const digits = n > 0 && n < 1 ? 3 : 2;
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function cost(t: Pick<UsageTotals, 'costUsd' | 'unpriced'>) {
  if (!t.unpriced) return money(t.costUsd);
  return t.costUsd ? money(t.costUsd) + '+' : 'Unpriced';
}
