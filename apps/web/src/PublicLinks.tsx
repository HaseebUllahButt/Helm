import { errorMessage } from './errors';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Client, Environment } from './client';
import { Icon } from './Icon';
import { ErrorBar } from './ErrorBar';
import { openPrivateLink } from './privateLink';
import { Card, Empty, Group, Page, Pick, Row, Switch } from './SettingsParts';

interface Share { name: string; port: number; password: boolean; private?: boolean; automation?: boolean; url: string | null; createdAt: number; expiresAt?: number }
/** What one machine shares. An older one cannot make a private link: it would take the word as unknown and make the link public. */
interface Shares { list: Share[]; canPrivate: boolean; error?: string }

/** "2h 10m left", or that it stays. */
const timeLeft = (s: Share) => {
  if (!s.expiresAt) return 'open until you stop it';
  const mins = Math.max(1, Math.round((s.expiresAt - Date.now()) / 60_000));
  return mins >= 60 ? `${Math.floor(mins / 60)}h${mins % 60 ? ` ${mins % 60}m` : ''} left` : `${mins}m left`;
};
const audience = (s: Share) => s.private ? 'Only your devices' : s.password ? 'With a password' : 'Anyone with the link';

/**
 * Every machine's public links (`helm share`): something running on one of
 * its ports, opened by anyone with the address - through your VM, not a
 * third party. Each can have a password, or be private: only devices signed
 * in to this Helm get in. Stopping one ends it at once.
 */
export function LinksView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const [shares, setShares] = useState<Record<string, Shares>>({});
  const [adding, setAdding] = useState(false);
  const [open, setOpen] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [copied, setCopied] = useState('');
  const [notice, setNotice] = useState('');
  const online = envs.filter(e => e.online);
  const key = online.map(e => e.id).join(',');

  const load = useCallback((id: string) => {
    client.rpc<{ shares: Share[]; features?: string[] }>(id, 'share.list')
      .then(r => setShares(all => ({ ...all, [id]: { list: r.shares, canPrivate: !!r.features?.includes('private') } })))
      // A machine on an older Helm has no links to list.
      .catch(e => setShares(all => ({ ...all, [id]: { list: [], canPrivate: false,
        error: /unknown|not supported|method/i.test(e.message) ? undefined : errorMessage(e, { machine: envs.find(x => x.id === id)?.name }) } })));
  }, [client]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { for (const id of key.split(',').filter(Boolean)) load(id); }, [key, load]);

  const stop = async (env: Environment, s: Share) => {
    setBusy(true); setError(''); setNotice('');
    try {
      const { removed } = await client.rpc<{ removed?: boolean }>(env.id, 'share.remove', { name: s.name });
      // The webhook Spin belongs to scheduled tasks. Stop pauses them; an
      // older Helm cannot, and says nothing, so say it here.
      if (s.automation) {
        if (removed) setNotice('Helm paused the webhook tasks. Their links take no posts. To start one again, run helm schedule list, then helm schedule resume <id>.');
        else setError('This machine runs an older Helm that cannot stop this Spin. Update Helm on it.');
      }
      load(env.id);
    } catch (err) { setError(errorMessage(err)); }
    finally { setBusy(false); }
  };
  /**
   * A private link wants a pass from this device's Helm first. The window
   * opens now, while the tap still counts, and is cut off from this one so
   * the shared page cannot reach back into Helm.
   */
  const openPrivate = async (s: Share) => {
    const u = new URL(s.url!);
    const w = window.open('', '_blank');
    if (!w) { window.location.href = s.url!; return; }
    w.opener = null;
    try {
      openPrivateLink(await client.shareGrant({ name: s.name, host: u.hostname.slice(s.name.length + 1) }), w);
    } catch {
      // An older hub cannot give a pass; the link sends the browser through
      // the Helm app for one instead.
      w.location.href = s.url!;
    }
  };
  const copy = (url: string) => {
    void navigator.clipboard?.writeText(url).then(() => { setCopied(url); setTimeout(() => setCopied(''), 1500); });
  };

  const having = online.filter(e => shares[e.id]?.list.length);
  const loading = online.some(e => !shares[e.id]);
  return <Page title="Spins" onBack={onBack}>
    <Group title="Links to your machines" bare help={<p>A Spin is a link to something that runs on your machine. It ends after 3 hours unless you keep it.</p>}
      action={!adding && online.length > 0 && <button className="set-text" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> New Spin</button>}>
      {adding && <Card><NewSpin client={client} machines={online} shares={shares} onClose={() => setAdding(false)} onMade={id => { setAdding(false); load(id); }} /></Card>}
      {!having.length && !adding && <Card><Empty>{loading ? 'Loading…' : 'No Spins now.'}</Empty></Card>}
      {having.map(env => <div className="set-stack" key={env.id}>
        {envs.length > 1 && <h3 className="set-sub">{env.name}</h3>}
        <Card>{shares[env.id].list.map(s => {
          const id = `${env.id}/${s.name}`;
          return <Row key={id} name={s.name} title={`Port ${s.port}`} open={open === id} onClick={() => setOpen(open === id ? '' : id)}
            second={s.automation ? 'For webhook tasks. Stop pauses them.' : `${audience(s)} · ${timeLeft(s)}`}
            control={s.url && <button className="set-btn" aria-label={`Copy the link of ${s.name}`} onClick={() => copy(s.url!)}>{copied === s.url ? 'Copied' : 'Copy'}</button>}>
            {open === id && <>
              <p className="set-id">{s.url ?? `Port ${s.port}`}</p>
              {!s.url && <p className="set-plain">No machine has a public address. This Spin does not open outside your network.</p>}
              <div className="set-actions">
                <button className="set-btn bad" disabled={busy} onClick={() => void stop(env, s)}>Stop</button>
                {s.url && (s.private ? <button className="set-btn" aria-label={`Open ${s.name}`} onClick={() => void openPrivate(s)}>Open</button>
                  : <a className="set-btn" href={s.url} target="_blank" rel="noreferrer">Open</a>)}
              </div>
            </>}
          </Row>;
        })}</Card>
      </div>)}
    </Group>
    {notice && <p className="set-note" role="status">{notice}</p>}
    <ErrorBar text={error || online.map(e => shares[e.id]?.error).find(Boolean)} onClose={error ? () => setError('') : undefined} />
  </Page>;
}

function NewSpin({ client, machines, shares, onClose, onMade }: {
  client: Client; machines: Environment[]; shares: Record<string, Shares>; onClose: () => void; onMade: (envId: string) => void;
}) {
  const [machine, setMachine] = useState(machines[0].id);
  const [port, setPort] = useState('');
  const [name, setName] = useState('');
  const [password, setPassword] = useState('');
  const [members, setMembers] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const canPrivate = !!shares[machine]?.canPrivate;
  const add = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await client.rpc(machine, 'share.add', members && canPrivate
        ? { port: Number(port), name: name.trim() || undefined, private: true }
        : { port: Number(port), name: name.trim() || undefined, password: password || undefined });
      onMade(machine);
    } catch (err) { setError(errorMessage(err)); setBusy(false); }
  };
  return <form className="set-form set-pad" onSubmit={add}>
    {machines.length > 1 && <label>Machine<Pick className="set-boxed" label="Machine" value={machine} onChange={setMachine} options={machines.map(m => [m.id, m.name] as const)} /></label>}
    <label>Port<input className="field" inputMode="numeric" placeholder="Example: 3000" value={port} autoFocus onChange={(e) => setPort(e.target.value.replace(/\D/g, ''))} /></label>
    <label>Name<input className="field" placeholder="Optional" value={name} autoCapitalize="off" autoCorrect="off" spellCheck={false} onChange={(e) => setName(e.target.value.toLowerCase())} /></label>
    {canPrivate && <Row name="Only my Helm devices" control={<Switch label="Only my Helm devices" on={members} onChange={() => setMembers(!members)} />} />}
    {!(members && canPrivate) && <label>Password<input className="field" type="password" placeholder="Optional" value={password} autoComplete="new-password" onChange={(e) => setPassword(e.target.value)} /></label>}
    <ErrorBar text={error} onClose={() => setError('')} />
    <div className="set-actions">
      <button type="button" className="set-btn" onClick={onClose}>Cancel</button>
      <button className="primary" disabled={busy || !port}>{busy ? 'Creating…' : 'Create Spin'}</button>
    </div>
  </form>;
}
