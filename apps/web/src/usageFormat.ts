import type { UsageTotals } from './client';

const compact = new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1 });

export const count = (n: number) => n >= 10_000 ? compact.format(n) : n.toLocaleString();

export function money(n: number) {
  if (n > 0 && n < 0.01) return '<$0.01';
  return '$' + n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

/** The known part of a cost. The screen says beside it when a price is missing. */
export function cost(t: Pick<UsageTotals, 'costUsd' | 'unpriced'>) {
  if (!t.unpriced) return money(t.costUsd);
  return t.costUsd ? money(t.costUsd) : 'No price';
}

const word = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** A model id as its maker writes the name. An unknown shape stays as it is. */
export function modelName(id = '') {
  if (!id) return 'Unknown model';
  const base = id.split('/').pop()!.replace(/-\d{8}$/, '');
  const claude = /^claude-(opus|sonnet|haiku|fable|mythos)-(\d+)(?:-(\d{1,2}))?$/.exec(base);
  if (claude) return `Claude ${word(claude[1])} ${claude[2]}${claude[3] ? `.${claude[3]}` : ''}`;
  const old = /^claude-(\d)(?:-(\d))?-(opus|sonnet|haiku)$/.exec(base);
  if (old) return `Claude ${word(old[3])} ${old[1]}${old[2] ? `.${old[2]}` : ''}`;
  const other = /^(gpt|gemini|grok)-(\d[\w.]*)((?:-[a-z]+)*)$/.exec(base);
  if (other) return `${other[1] === 'gpt' ? 'GPT-' : `${word(other[1])} `}${other[2]}${other[3].split('-').map(word).join(' ')}`;
  // Gemini Helium has no number.
  const named = /^gemini-([a-z]+)$/.exec(base);
  if (named) return `Gemini ${word(named[1])}`;
  return id;
}
