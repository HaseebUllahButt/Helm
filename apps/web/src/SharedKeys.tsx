import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { errorMessage } from './errors';
import { sharedKeyPacket } from './sharedKeyPacket';
import { type Client, type Environment } from './client';
import { Empty, Group, Page, Row } from './SettingsParts';
import { ErrorBar } from './ErrorBar';
import { Icon } from './Icon';

type SharedKey = { name: string; machines: string[]; lastUse: number | null };
type Grant = { id: string; name: string; chat: string; title?: string; machine: string };
type KeyList = { keys: SharedKey[]; grants: Grant[] };

/** "today", "on 2 Dec", for the last time a key was used. */
const usedOn = (at: number) => new Date(at).toDateString() === new Date().toDateString() ? 'today'
  : `on ${new Date(at).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;

/** Keys that chats on every machine can use without seeing them. */
export function KeysView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const env = envs.find(machine => machine.online && machine.info.sharedKeys)?.id;
  const [info, setInfo] = useState<KeyList | null>(null);
  const [adding, setAdding] = useState(false);
  const [name, setName] = useState('');
  const [value, setValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    if (env) setInfo(await client.rpc<KeyList>(env, 'keys.list', {}));
  }, [client, env]);
  useEffect(() => {
    setInfo(null);
    setError('');
    void load().catch(problem => setError(errorMessage(problem)));
  }, [load]);

  const cancel = () => {
    setAdding(false);
    setName('');
    setValue('');
  };
  const act = async (method: string, params: Record<string, string> = {}) => {
    if (!env || busy) return;
    setBusy(true);
    setError('');
    try {
      if (method === 'keys.set') {
        const { publicKey } = await client.rpc<{ publicKey: string }>(env, 'keys.public', {});
        let sealed;
        try { sealed = await sharedKeyPacket(name, value, publicKey); }
        catch { throw new Error('This browser could not encrypt the key. Use helm keys set in your terminal.'); }
        await client.rpc(env, method, { name, sealed });
        cancel();
      } else await client.rpc(env, method, params);
      await load();
    } catch (problem) { setError(errorMessage(problem)); }
    finally { setBusy(false); }
  };
  const save = (event: FormEvent) => {
    event.preventDefault();
    if (name && value) void act('keys.set');
  };

  return <Page title="Shared keys" onBack={onBack}>
    <Group title="Keys" action={env && !adding && <button className="set-text" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> Add key</button>}
      help={<p>A chat can use a key without seeing its value.</p>}>
      {adding && <form className="set-form set-pad" onSubmit={save} autoComplete="off">
        <label>Key name<input className="field" value={name} disabled={busy} autoFocus autoCapitalize="off" spellCheck={false}
          pattern="[A-Za-z_][A-Za-z0-9_]{0,127}" placeholder="Example: OPENAI_API_KEY" onChange={event => setName(event.target.value)} /></label>
        <label>Key value<input className="field" type="password" maxLength={8192} value={value} disabled={busy}
          autoComplete="new-password" onChange={event => setValue(event.target.value)} /></label>
        <div className="set-actions">
          <button type="button" className="set-btn" disabled={busy} onClick={cancel}>Cancel</button>
          <button className="primary" disabled={busy || !name || !value}>{info?.keys.some(key => key.name === name) ? 'Replace key' : 'Save key'}</button>
        </div>
      </form>}
      {info?.keys.map(key => <Row key={key.name} name={key.name}
        second={key.lastUse ? `Used ${usedOn(key.lastUse)}${key.machines.length ? ` on ${key.machines.join(', ')}` : ''}` : 'Never used'}
        control={<button type="button" className="set-btn" aria-label={`Remove key ${key.name}`} disabled={busy || !env}
          onClick={() => void act('keys.remove', { name: key.name })}>Remove</button>} />)}
      {!env ? <Empty>Connect a machine that supports shared keys.</Empty>
        : !info ? !error && <Empty>Loading…</Empty> : !info.keys.length && !adding && <Empty>No shared keys.</Empty>}
    </Group>
    {info && !!info.grants.length && <Group title="Chats with access">
      {info.grants.map(grant => <Row key={grant.id} name={grant.title || grant.chat} second={`${grant.name} · ${grant.machine}`}
        control={<button type="button" className="set-btn" aria-label={`Remove access to ${grant.name} for ${grant.title || grant.chat}`}
          disabled={busy || !env} onClick={() => void act('keys.revoke', { id: grant.id })}>Remove</button>} />)}
    </Group>}
    <ErrorBar text={error} onClose={() => setError('')} />
  </Page>;
}
