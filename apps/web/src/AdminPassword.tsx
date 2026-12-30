import { errorMessage } from './errors';
import { useCallback, useEffect, useState, type FormEvent } from 'react';
import type { Client, Environment } from './client';
import { ErrorBar } from './ErrorBar';
import { Row } from './SettingsParts';

/** What the machine says about its admin password (sudo.setup). Never the password. */
interface AdminState {
  supported?: boolean;
  saved?: boolean;
  needsPassword?: boolean | null;
  root?: boolean;
  allows?: { id: string; title: string | null; until: number }[];
}

/**
 * The admin password of one machine, for `helm sudo`: agents ask to run a
 * command as admin, the owner allows each one on a card, and Helm types
 * this password for them. The machine checks it with sudo before it saves
 * it, sealed on that machine only. A machine on an older Helm, or with no
 * sudo, shows nothing.
 */
export function AdminPassword({ client, env }: { client: Client; env: Environment }) {
  const [info, setInfo] = useState<AdminState | null>(null);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState('');
  const [done, setDone] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    client.rpc<AdminState>(env.id, 'sudo.setup', { do: 'status' })
      .then(setInfo)
      .catch(() => setInfo({ supported: false }));
  }, [client, env.id]);
  useEffect(() => { if (env.online) load(); }, [env.online, load]);

  const act = async (what: 'save' | 'forget' | 'stop', params: Record<string, unknown>) => {
    setBusy(what); setError(''); setDone('');
    try {
      const r = await client.rpc<AdminState>(env.id, 'sudo.setup', { do: what, ...params }, 30_000);
      setInfo(r);
      setPassword('');
      if (what !== 'stop') setOpen(false);
      setDone(what === 'save' ? 'Saved and checked' : '');
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(''); }
  };
  const save = (e: FormEvent) => { e.preventDefault(); if (password) void act('save', { password }); };

  if (!env.online || !info || info.supported === false) return null;
  const value = info.root || info.needsPassword === false ? 'Not needed here' : done || (info.saved ? 'Saved' : 'Not saved');

  return <>
    <Row id="admin" name="Admin password" value={value} open={info.root ? undefined : open} onClick={info.root ? undefined : () => setOpen(!open)}>
      {open && <form className="set-form" onSubmit={save}>
        <p>Helm types it when you allow an admin command. Agents never see it.</p>
        <input className="field" type="password" value={password} disabled={!!busy} autoFocus
          autoComplete="new-password" aria-label={`Admin password for ${env.name}`}
          placeholder={info.saved ? 'New password' : `Password of your user on ${env.name}`}
          onChange={(e) => { setPassword(e.target.value); setError(''); }} />
        <ErrorBar text={error} onClose={() => setError('')} />
        <div className="set-actions">
          {info.saved && <button type="button" className="set-btn bad" disabled={!!busy} onClick={() => void act('forget', {})}>{busy === 'forget' ? 'Forgetting…' : 'Forget'}</button>}
          <button className="primary" disabled={!!busy || !password}>{busy === 'save' ? 'Checking…' : info.saved ? 'Replace' : 'Save'}</button>
        </div>
      </form>}
    </Row>
    {info.allows?.map((a) => <Row key={a.id} name={a.title || 'A chat'}
      second={`Can run admin commands until ${new Date(a.until).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`}
      control={<button className="set-btn" disabled={!!busy} onClick={() => void act('stop', { sessionId: a.id })}>End</button>} />)}
    {!open && <ErrorBar text={error} onClose={() => setError('')} />}
  </>;
}
