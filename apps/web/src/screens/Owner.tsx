import { errorMessage } from '../errors';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitTextarea } from '../fitTextarea';
import { ErrorBar } from '../ErrorBar';
import { Card, Empty, Group, Page, Row, Switch } from '../SettingsParts';
import type { Client, Environment } from '../client';
import { useLiveInterval } from '../useLiveInterval';
import { ago } from './common';

/** The owner's preferences as every machine holds them (protocol/owner.js). */
type OwnerRecord = {
  lines: string[]; keeper: boolean; updatedAt: number; by: 'seed' | 'owner' | 'keeper';
  where?: string; why?: string; learned?: { at: number; added: string[]; removed: string[] };
};
type KeeperStatus = {
  machine: string | null; name: string | null; here: boolean; on: boolean; running: boolean;
  lastRunAt?: number | null; result?: string | null;
};
/** `merges`: this machine keeps other changes when the box is saved; an older Helm replaces them. */
type OwnerState = {
  record: OwnerRecord; keeper: KeeperStatus; merges?: boolean;
  merged?: { clash: boolean; dropped: string[] };
};

const clean = (text: string) => text.split('\n').map((l) => l.trim()).filter(Boolean).join('\n');

/** What a save did with a change from another device or from Helm. */
const mergeNote = ({ clash, dropped }: NonNullable<OwnerState['merged']>) =>
  !clash ? 'The list also changed on another device or in Helm. Helm kept both changes.'
    : dropped.length ? `Helm also changed the same line. Your text replaced this text: “${dropped.join('” “')}”`
      : 'The same line also changed on another device or in Helm. Helm kept your text and all other text. Check the list.';

const changed = (r: OwnerRecord) => r.by === 'seed' ? `${r.why ?? 'Helm set this list'}.`
  : `${r.by === 'owner' ? 'You' : 'Helm'} changed this list ${ago(r.updatedAt)}${r.where ? ` on ${r.where}` : ''}${r.why ? `. ${r.why}.` : '.'}`;

/** When Helm last read the chats, and what came of it. */
const lastRun = (k: KeeperStatus): { value: string; bad?: string } => {
  if (k.running) return { value: 'Reading now…' };
  if (!k.here) return { value: k.name ? `${k.name} is offline` : 'No machine for it' };
  if (!k.lastRunAt) return { value: 'Never' };
  const r = k.result ?? '';
  return { value: ago(k.lastRunAt), bad: r.startsWith('failed: ') ? `It failed: ${r.slice(8)}` : undefined };
};

/**
 * The owner's preferences: one short list Helm gives every agent it starts,
 * on every machine. The owner edits it here; the keeper also updates it
 * once a day from what the owner says in chats.
 *
 * The list is the same on every machine, so any machine that is on answers.
 * The keeper's last run is known only on its own machine, so that machine
 * is asked when it is on.
 */
export function OwnerView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const [state, setState] = useState<OwnerState | null>(null);
  // `base`: the list that the text was made from. Helm needs it to keep a
  // change that another device or the keeper saves while the owner types.
  const [edit, setEdit] = useState({ text: '', base: [] as string[] });
  const { text } = edit;
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  // An answer that was asked for before a save must not bring the old list back.
  const writes = useRef(0);
  // The box grows with the list, so every line reads whole on a phone.
  useLayoutEffect(() => {
    if (box.current) fitTextarea(box.current, Infinity, 2);
  }, [text, !!state]);
  const online = envs.filter((e) => e.online);
  const onlineKey = online.map((e) => e.id).join(',');

  const target = useCallback((keeper?: KeeperStatus | null) =>
    online.find((e) => e.id === keeper?.machine) ?? online[0], [onlineKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // A newer list (the keeper's, another device's) replaces the box unless
  // the owner has an edit of their own in it. `sent`: the text just saved;
  // what the owner typed after that stays an edit, made from that text.
  const take = (next: OwnerState, sent?: string) => {
    // Read again every few seconds: the same list draws nothing.
    setState((was) => was && JSON.stringify(was) === JSON.stringify(next) ? was : next);
    const { lines } = next.record;
    setEdit((was) => {
      const base = sent === undefined ? was.base : clean(sent).split('\n').filter(Boolean);
      if (sent === undefined ? clean(was.text) !== base.join('\n') : was.text !== sent) return { ...was, base };
      return was.base.join('\n') === lines.join('\n') && sent === undefined ? was : { text: lines.join('\n'), base: lines };
    });
  };

  const load = useCallback(async () => {
    const first = target(state?.keeper);
    if (!first) return;
    const at = writes.current;
    try {
      let next = await client.rpc<OwnerState>(first.id, 'owner.get', {});
      const keeper = target(next.keeper);
      if (keeper && keeper.id !== first.id) next = await client.rpc<OwnerState>(keeper.id, 'owner.get', {});
      if (at !== writes.current) return;
      take(next);
      setError('');
    } catch (err: any) {
      // The list on screen stays; the next look can work.
      if (state) return;
      setError(/unknown method/i.test(err?.message ?? '') ? 'Update Helm on this machine first.' : errorMessage(err, { fallback: 'Helm cannot read the list.' }));
    }
  }, [client, target, state?.keeper?.machine]); // eslint-disable-line react-hooks/exhaustive-deps

  // A machine that goes on or off reads the list again; an unsaved edit stays.
  useEffect(() => { void load(); }, [client, onlineKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Nothing pushes a change here, so an open screen looks for one: often
  // while the keeper reads, else now and then and when the owner comes back.
  const reading = useRef(false);
  useLiveInterval(state?.keeper?.running ? 3000 : 15_000, () => {
    if (reading.current || busy) return;
    reading.current = true;
    void load().finally(() => { reading.current = false; });
  });

  const call = async (method: string, params: Record<string, unknown>) => {
    const env = target(state?.keeper);
    if (!env) { setSaveError('No machines are online.'); return; }
    writes.current++;
    setBusy(true); setSaveError(''); setNote('');
    try {
      const { merged, ...next } = await client.rpc<OwnerState>(env.id, method, params);
      take(next, params.lines === undefined ? undefined : text);
      if (merged) setNote(mergeNote(merged));
    } catch (err: any) { setSaveError(errorMessage(err, { fallback: 'Helm cannot save the list.' })); }
    finally { writes.current++; setBusy(false); }
  };

  const record = state?.record;
  const keeper = state?.keeper;
  const dirty = !!record && clean(text) !== edit.base.join('\n') && clean(text) !== record.lines.join('\n');
  // The saved list is no longer the one that this edit started from.
  const moved = dirty && edit.base.join('\n') !== record.lines.join('\n');

  const last = keeper && lastRun(keeper);
  const learned = record?.learned && record.learned.added.length + record.learned.removed.length > 0 ? record.learned : undefined;

  return <Page title="Your preferences" onBack={onBack}>
    <p className="set-note set-lead">Every agent gets this list. Write one short line for each preference.</p>
    {!record && <Card><Empty>{!online.length ? 'No machine is online.' : error ? 'The list is not here.' : 'Loading…'}</Empty></Card>}
    {record && <Card className="own-card">
      <textarea ref={box} data-saved={dirty ? undefined : ''} className="own-lines" aria-label="Your preferences, one on each line" rows={4}
        value={text} onChange={(e) => { const next = e.target.value; setNote(''); setEdit((was) => ({ ...was, text: next })); }} placeholder="Plain English, short replies" spellCheck />
      <div className="own-foot">
        <span>{changed(record)}{moved && (state?.merges
          ? ' Save keeps your text and that change.' : ' Save replaces that change. Update Helm on this machine to keep both.')}</span>
        {dirty && <span className="set-actions">
          <button className="set-btn" disabled={busy} onClick={() => { setSaveError(''); setNote(''); setEdit({ text: record.lines.join('\n'), base: record.lines }); }}>Undo</button>
          <button className="primary" disabled={busy} onClick={() => call('owner.set', { lines: text.split('\n'), base: edit.base })}>Save</button>
        </span>}
      </div>
      {note && <p className="set-empty" role="status">{note}</p>}
    </Card>}
    <ErrorBar text={saveError || error} onClose={() => { setSaveError(''); setError(''); }} />

    {record && keeper && last && <Group title="Updates from your chats">
      <Row id="learn" name="Learn from my chats" help={<p>Helm reads new chats once a day{keeper.name ? ` on ${keeper.name}` : ''} with a small model. It updates this list.</p>}
        control={<Switch label="Learn from my chats" on={record.keeper} disabled={busy} onChange={() => void call('owner.set', { keeper: !record.keeper })} />} />
      {(record.keeper || !!keeper.lastRunAt) && <Row name="Last read" value={last.value} second={last.bad && <span className="bad">{last.bad}</span>}
        control={keeper.here && record.keeper && <button className="set-btn" disabled={busy || keeper.running} onClick={() => call('owner.keep', {})}>Run now</button>} />}
      {learned && <div className="own-learned">
        <span className="set-name">Last changes, {ago(learned.at)}</span>
        {learned.added.map((l) => <div key={`+${l}`} className="own-added">+ {l}</div>)}
        {learned.removed.map((l) => <div key={`-${l}`} className="own-removed">− {l}</div>)}
      </div>}
    </Group>}
  </Page>;
}
