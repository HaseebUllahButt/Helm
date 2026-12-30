import { errorMessage } from '../errors';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { fitTextarea } from '../fitTextarea';
import { BackIcon, Icon } from '../Icon';
import type { Client, Environment } from '../client';
import { useLiveInterval } from '../useLiveInterval';
import { ago } from './common';
import { ErrorBar } from '../ErrorBar';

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

const lastRun = (k: KeeperStatus) => {
  if (k.running) return 'Reading new chats now…';
  if (!k.here) return k.name ? `Runs on ${k.name}. That machine is offline.` : 'No machines are available.';
  if (!k.lastRunAt) return 'Helm has not read your chats yet.';
  const r = k.result ?? '';
  const what = r === 'nothing new' ? 'no new chats' : r === 'no change' ? 'nothing to change'
    : r === 'changed' ? 'it changed the list' : r.startsWith('failed: ') ? `it failed: ${r.slice(8)}` : r;
  return `Last run ${ago(k.lastRunAt)}: ${what}`;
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
  useLiveInterval(state?.keeper.running ? 3000 : 15_000, () => {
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

  return (
    <>
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles"><h1>Your preferences</h1><span className="sub">every chat, every machine</span></div>
      </div>
      <div className="scroll"><div className="pad column">
        <p className="note">Helm gives this list to every agent it starts. Write one short preference on each line.</p>
        {!online.length && <div className="empty quiet">No machines are online.</div>}
        {online.length > 0 && !record && !error && <div className="empty quiet">Reading the list…</div>}
        {record && (
          <div className="owner-list">
            <textarea ref={box} data-saved={dirty ? undefined : ''} className="owner-lines" aria-label="Your preferences, one on each line" rows={4}
              value={text} onChange={(e) => { const next = e.target.value; setNote(''); setEdit((was) => ({ ...was, text: next })); }} placeholder="Plain English, short replies" spellCheck />
            <div className="owner-foot">
              <span className="note">{changed(record)}{moved && (state?.merges
                ? ' Save keeps your text and that change.' : ' Save replaces that change. Update Helm on this machine to keep both.')}</span>
              {dirty && (
                <span className="link-actions">
                  <button className="ghost" disabled={busy} onClick={() => { setSaveError(''); setNote(''); setEdit({ text: record.lines.join('\n'), base: record.lines }); }}>Undo</button>
                  <button className="primary" disabled={busy} onClick={() => call('owner.set', { lines: text.split('\n'), base: edit.base })}>
                    <Icon name="check" size={14} /> Save
                  </button>
                </span>
              )}
            </div>
            {note && <p className="note" role="status">{note}</p>}
            <ErrorBar text={saveError} onClose={() => setSaveError('')} />
          </div>
        )}

        {record && keeper && (
          <>
            <div className="section">Preference updates</div>
            <div className="rows">
              <div className="row toggle">
                <span className="grow">
                  <span className="rt">Learn from my chats</span>
                  <span className="rm wrap">Helm reads new chats once a day{keeper.name ? ` on ${keeper.name}` : ''} with a small model. It updates this list.</span>
                </span>
                <button className={`switch${record.keeper ? ' on' : ''}`} role="switch" aria-checked={record.keeper}
                  aria-label="Learn from my chats" disabled={busy} onClick={() => call('owner.set', { keeper: !record.keeper })}><i /></button>
              </div>
              <div className="row">
                <span className="grow"><span className="rm wrap">{lastRun(keeper)}</span></span>
                {keeper.here && record.keeper && (
                  <button className="ghost" style={{ width: 'auto', margin: 0 }} disabled={busy || keeper.running}
                    onClick={() => call('owner.keep', {})}>Run now</button>
                )}
              </div>
            </div>
            {record.learned && (record.learned.added.length > 0 || record.learned.removed.length > 0) && (
              <div className="owner-learned">
                <span className="note">Last preference changes, {ago(record.learned.at)}:</span>
                {record.learned.added.map((l) => <div key={`+${l}`} className="owner-added">+ {l}</div>)}
                {record.learned.removed.map((l) => <div key={`-${l}`} className="owner-removed">− {l}</div>)}
              </div>
            )}
          </>
        )}
        <ErrorBar text={error} onClose={() => setError('')} />
      </div></div>
    </>
  );
}
