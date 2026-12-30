import { useEffect, useMemo, useState } from 'react';
import type { Client, Environment, WorkReport } from './client';
import { Bars, Share, periodBars } from './UsageParts';
import { count } from './usageFormat';
import { Card, Group, Pick } from './SettingsParts';

const MEASURES = [['tools', 'Tool calls'], ['failed', 'Failed tools'], ['first', 'First words']] as const;
type Measure = typeof MEASURES[number][0];
type Day = WorkReport['days'][number];

/** Each tool program has its own word for the same work. */
const NAMES: [RegExp, string][] = [
  [/^(bash|command|exec|execute|shell|run_command|run_terminal_cmd|sudo)$/i, 'Commands'],
  [/^(read|read_file|view_file)$/i, 'Read files'],
  [/^(edit|write|multiedit|apply_patch|write_file|edit_file|notebookedit)$/i, 'Edit files'],
  [/^(grep|glob|search|list_dir|toolsearch)$/i, 'Search files and tools'],
  [/^(websearch|web_search|search_web)$/i, 'Search the web'],
  [/^(webfetch|web_fetch)$/i, 'Read web pages'],
  [/^(agent|task|subagent|sendmessage)$/i, 'Helpers'],
  [/^imageview$/i, 'Look at pictures'], [/^imagegeneration$/i, 'Make pictures'],
  [/^(taskstop|taskoutput|get_output|monitor|sleep)$/i, 'Watch background work'],
  [/^compact$/i, 'Shorten a long chat'],
];
const toolName = (tool: string) => tool === 'unknown' ? 'Unknown' : /^mcp__(.+?)__/.exec(tool)?.[1].replace(/[-_]+/g, ' ') ?? NAMES.find(([re]) => re.test(tool))?.[1] ?? tool;

/** Half of the replies started sooner than this, in seconds. */
function middle(days: (Day | undefined)[]) {
  const steps = new Map<number, number>();
  for (const day of days) for (const [at, n] of Object.entries(day?.first ?? {})) steps.set(+at, (steps.get(+at) ?? 0) + n);
  let left = [...steps.values()].reduce((sum, n) => sum + n, 0) / 2;
  for (const [at, n] of [...steps].sort((a, b) => a[0] - b[0])) if ((left -= n) <= 0) return 1.1 ** at / 1000;
  return 0;
}
const seconds = (s: number) => !s ? 'No replies' : s < 10 ? `${s.toFixed(1)} s` : s < 90 ? `${Math.round(s)} s` : `${Math.round(s / 60)} min`;
const sum = (days: (Day | undefined)[], key: 'tools' | 'failed') => days.reduce((n, day) => n + (day?.[key] ?? 0), 0);

/** What the agents did in the period. Nothing shows for machines that keep no history. */
export function Work({ client, targets, since, until }: { client: Client; targets: Environment[]; since: string; until: string }) {
  const [reports, setReports] = useState<Record<string, WorkReport>>({});
  const [measure, setMeasure] = useState<Measure>('tools');
  const [active, setActive] = useState<string | null>(null);
  const period = `${since}|${until}`;
  useEffect(() => {
    let live = true;
    // The last period stays in sight until the first machine answers for the new one.
    let fresh = true;
    setActive(null);
    for (const { id } of targets) client.work(id, { since: since || undefined, until }).then(report => {
      if (!live) return;
      const clear = fresh;
      fresh = false;
      setReports(old => ({ ...(clear ? {} : old), [id]: report }));
    }).catch(() => { /* offline, or an older Helm */ });
    return () => { live = false; };
  }, [client, period, targets.map(e => `${e.id}:${e.online}`).join(',')]);

  const { days, tools } = useMemo(() => {
    const days = new Map<string, Day>(), tools = new Map<string, number>();
    for (const id of targets.map(e => e.id)) {
      for (const day of reports[id]?.days ?? []) {
        const at = days.get(day.date) ?? { date: day.date, tools: 0, failed: 0, first: {} };
        const first = { ...at.first };
        for (const [step, n] of Object.entries(day.first)) first[step] = (first[step] ?? 0) + n;
        days.set(day.date, { date: day.date, tools: at.tools + day.tools, failed: at.failed + day.failed, first });
      }
      for (const { tool, calls } of reports[id]?.tools ?? []) tools.set(toolName(tool), (tools.get(toolName(tool)) ?? 0) + calls);
    }
    return { days, tools: [...tools].sort((a, b) => b[1] - a[1]) };
  }, [reports, targets.map(e => e.id).join(',')]);
  const all = [...days.values()];
  const amount = (list: (Day | undefined)[]) => measure === 'first' ? seconds(middle(list)) : count(sum(list, measure));
  const { length, weekly, bars } = periodBars(since || [...days.keys()].sort()[0], until, dates => {
    const list = dates.map(date => days.get(date));
    return { value: measure === 'first' ? middle(list) : sum(list, measure), amount: amount(list) };
  });
  const calls = sum(all, 'tools');
  if (!calls && !middle(all)) return null;
  const on = bars.find(b => b.date === active);
  const failed = sum(all, 'failed');
  const facts = measure === 'tools' ? bars.length > 0 && `${count(Math.round(calls / length))} a day`
    : measure === 'failed' ? calls > 0 && `${(100 * failed / calls).toFixed(1)}% of ${count(calls)} tool calls`
    : 'Half of the replies start sooner';
  const name = MEASURES.find(([id]) => id === measure)![1];
  return <div className="use-money">
    <Group id="work" title="Work" bare help={<p>These numbers come from the history on each machine that is online. A tool also counts as failed when its command ends with an error.</p>}>
      <Card className="use-card">
        <div className="use-figure">
          <Pick className="use-measure" label="Measure of work" value={measure} onChange={m => { setMeasure(m); setActive(null); }} options={MEASURES} />
          <b className="use-number">{amount(all)}</b>
          {(on || facts) && <p className="use-facts">{on ? <>{on.label} · <b>{on.amount}</b></> : facts}</p>}
          <Bars bars={bars} title={`${name} per ${weekly ? 'week' : 'day'}`} every={length <= 7} unit={measure === 'first' ? 's' : ''} active={active} onActive={setActive} />
        </div>
      </Card>
    </Group>
    {tools.length > 0 && <Group id="tools-used" title="Most used tools" bare>
      <Card className="use-list"><ul>{tools.slice(0, 6).map(([tool, n]) => <Share key={tool} name={tool} value={count(n)} fraction={n / calls} />)}</ul></Card>
    </Group>}
  </div>;
}
