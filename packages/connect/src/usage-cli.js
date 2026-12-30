import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { facts } from '@helm/usage/history';
import { priceBucket } from '@helm/usage/pricing';
import { HELM_DIR } from './paths.js';

function localDay(date) {
  return [date.getFullYear(), String(date.getMonth() + 1).padStart(2, '0'), String(date.getDate()).padStart(2, '0')].join('-');
}

function boundary(text, end) {
  if (text == null) return end ? Infinity : 0;
  const date = new Date(text + 'T00:00:00');
  if (localDay(date) !== text) throw new Error('Use a date such as 2026-12-31.');
  if (end) date.setDate(date.getDate() + 1);
  return date.getTime();
}

const dimensions = ['day', 'model', 'account', 'chat', 'folder', 'tool'];
const counts = ['input', 'cacheRead', 'cacheWrite', 'cacheWrite1h', 'output', 'reasoning', 'total'];
function blank() {
  return { calls: 0, turns: 0, tools: 0, failedTools: 0, failedTurns: 0, toolMs: 0, readings: 0,
    ...Object.fromEntries(counts.map(k => [k, 0])), usd: null, unpriced: 0 };
}

function add(sum, row) {
  if (row.kind === 'call' || row.kind === 'growth') {
    // Price it now: a rate that Helm got later or corrected also counts for old calls.
    const usd = priceBucket(row.engine, row.model, row, new Date(row.time).toISOString().slice(0, 10))?.total ?? row.usd;
    if (row.kind === 'call') {
      sum.calls++;
      if (usd == null) sum.unpriced++;
    }
    if (usd != null) sum.usd = (sum.usd ?? 0) + usd;
    for (const k of counts) sum[k] += row[k] ?? 0;
  } else if (row.kind === 'turn') {
    sum.turns++;
    if (row.status === 'error') sum.failedTurns++;
  } else if (row.kind === 'tool') {
    sum.tools++;
    sum.toolMs += row.durationMs;
    if (row.ok === false) sum.failedTools++;
  } else if (row.kind === 'limit') sum.readings++;
}

export async function printUsage(args) {
  const { values } = parseArgs({ args, options: {
    by: { type: 'string', default: 'day' }, since: { type: 'string' }, until: { type: 'string' },
    json: { type: 'boolean' }, path: { type: 'boolean' },
  } });
  const path = join(HELM_DIR, 'history');
  if (values.path) return console.log(values.json ? JSON.stringify({ path }) : path);
  const by = values.by.split(',');
  if (!by.every(k => dimensions.includes(k))) throw new Error('Group by day, model, account, chat, folder or tool.');
  const since = boundary(values.since, false), until = boundary(values.until, true);
  if (since >= until) throw new Error('Use an end date on or after the start date.');
  const groups = new Map(), totals = blank();
  for await (const row of facts(path, since, until)) {
    if (by.includes('tool') && row.kind !== 'tool') continue;
    const fields = by.map(k => k === 'day' ? localDay(new Date(row.time)) : row[k] ?? 'unknown');
    const key = JSON.stringify(fields);
    if (!groups.has(key)) groups.set(key, { ...Object.fromEntries(by.map((k, i) => [k, fields[i]])), ...blank() });
    add(groups.get(key), row);
    add(totals, row);
  }
  const rows = [...groups.keys()].sort().map(key => groups.get(key));
  if (values.json) return console.log(JSON.stringify({ path, by, since: values.since ?? null, until: values.until ?? null, totals, rows }));
  console.log('Local files', path);
  if (!rows.length) return console.log('No saved usage for these dates.');
  const fields = by.includes('tool') ? ['tools', 'failedTools', 'toolMs']
    : ['calls', 'turns', 'tools', 'failedTools', 'total', 'usd', 'unpriced', 'readings'];
  const names = { failedTools: 'Failed tools', total: 'Tokens', usd: 'List price', unpriced: 'No price', toolMs: 'Time (ms)' };
  console.log([...by, ...fields].map(k => names[k] ?? k).join('\t'));
  for (const row of rows) console.log([...by, ...fields].map(k => k === 'usd'
    ? row.usd == null ? '?' : '$' + row.usd.toFixed(6) : String(row[k]).replace(/[\x00-\x1f]/g, ' ')).join('\t'));
}
