import { useCallback, useEffect, useState } from 'react';
import { brainHost } from '@helm/protocol/brain-host';
import { BackIcon } from './Icon';
import type { Client, Environment } from './client';
import { errorMessage } from './errors';
import { ErrorBar } from './ErrorBar';

type Target = { machine: string; name: string; tool: string };
type Link = { id: string; label: string; targets: Target[]; expires: number; seen: number | null };
type List = { links: Link[]; local: boolean };
const toolName = (tool: string) => tool === 'python' ? 'Python' : tool.startsWith('openai:') ? 'GPT-4.1 mini · ' + tool.slice(7) + ' (paid)' : tool.slice(5);
const keyOf = (t: Target) => t.machine + '/' + t.tool;
const ends = (time: number) => new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export default function GuestAccess({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const home = brainHost(envs) ?? (envs.length === 1 ? envs[0] : null);
  const [list, setList] = useState<List>();
  const [tools, setTools] = useState<Record<string, string[]>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const [label, setLabel] = useState('');
  const [minutes, setMinutes] = useState('60');
  const [created, setCreated] = useState<{ id: string; url: string }>();
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState('');
  const machines = envs.filter(m => m.online).map(m => m.id).join(',');
  useEffect(() => {
    let disposed = false;
    for (const id of machines.split(',').filter(Boolean)) {
      client.rpc<string[]>(id, 'guest.options').catch(() => []).then(options => {
        if (!disposed) setTools(old => ({ ...old, [id]: options }));
      });
    }
    return () => { disposed = true; };
  }, [client, machines]);

  const refresh = useCallback(async () => {
    if (!home?.online) return;
    try { setList(await client.rpc<List>(home.id, 'guest.manage', { action: 'list' })); }
    catch (e) { setError(errorMessage(e)); }
  }, [client, home?.id, home?.online]);
  useEffect(() => {
    void refresh();
    const timer = setInterval(refresh, 5000);
    return () => clearInterval(timer);
  }, [refresh]);

  const options = envs.flatMap(m => m.online ? (tools[m.id] ?? []).map(tool => ({ machine: m.id, name: m.name, tool })) : []);
  const targets = options.filter(t => chosen.includes(keyOf(t)));
  const act = async (action: string, id?: string) => {
    if (!home || busy) return;
    setBusy(true);
    setError('');
    try {
      const result = await client.rpc(home.id, 'guest.manage', { action, id, minutes: Number(minutes), label, targets });
      if (action === 'create') {
        setCreated(result);
        setCopied(false);
        setLabel('');
      }
      await refresh();
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  return <>
    <div className="bar">
      <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
      <div className="titles"><h1>Guest access</h1><span className="sub">{home?.name}</span></div>
    </div>
    <div className="scroll"><div className="pad column">
      {!home ? <p className="note">Choose a VM for your Helm home first.</p>
        : !home.online ? <p className="note">Connect {home.name} to manage guest access.</p>
        : list && <>
          <p className="note">One browser can use each link. Guests can use only the tools you select. Your files and chats stay private.</p>
          {list.local && <p className="error">Only {home.name} can open these links. Add a public HTTPS address to share them.</p>}
          <form className="link-form guest-form" onSubmit={e => { e.preventDefault(); void act('create'); }}>
            <label>Guest name<input className="field" placeholder="Optional" maxLength={80} value={label} onChange={e => setLabel(e.target.value)} /></label>
            <label>Minutes from now<input className="field" type="number" min="1" required value={minutes} onChange={e => setMinutes(e.target.value)} /></label>
            <strong>Machines and tools</strong>
            {envs.map(m => !m.online || !tools[m.id]?.length ? <span className="note" key={m.id}>{m.name} · {!m.online ? 'Offline' : !tools[m.id] ? 'Checking tools' : 'No guest tools available'}</span> : null)}
            {options.map(t => {
              const key = keyOf(t);
              return <label className="guest-choice" key={key}>
                <input type="checkbox" checked={chosen.includes(key)} onChange={e => setChosen(e.target.checked ? [...chosen, key] : chosen.filter(k => k !== key))} />
                {t.name} · {toolName(t.tool)}
              </label>;
            })}
            <p className="note">Python runs in a new folder without internet access. Chats use only the model you select.</p>
            {targets.some(t => t.tool.startsWith('openai:')) && <strong>OpenAI charges your account for guest messages until access ends.</strong>}
            <button className="primary" disabled={busy || !targets.length}>Create guest link</button>
          </form>
          {created && list.links.some(l => l.id === created.id && !l.seen) && <div className="link-form">
            <label>Copy this link before you leave<input className="field" readOnly data-unsaved="" value={created.url} onFocus={e => e.target.select()} /></label>
            <button className="primary" onClick={async () => {
              try { await navigator.clipboard.writeText(created.url); setCopied(true); }
              catch { setError('Select and copy the link.'); }
            }}>{copied ? 'Copied' : 'Copy link'}</button>
          </div>}
          <div className="section">Guest links</div>
          {!list.links.length && <div className="note">No active links.</div>}
          {list.links.map(l => <section className="link-form guest-link" key={l.id}>
            <strong>{l.label}</strong>
            <div>{l.targets.map(t => t.name + ' · ' + toolName(t.tool)).join(', ')}</div>
            <span className="note">{!l.seen ? 'Unused' : Date.now() - l.seen < 16000 ? 'Connected' : 'Disconnected'} · Ends {ends(l.expires)}</span>
            <div className="link-actions">
              <button className="ghost" disabled={busy || !minutes} onClick={() => void act('extend', l.id)}>Add {minutes} min</button>
              <button className="ghost danger-text" disabled={busy} onClick={() => void act('revoke', l.id)}>Revoke</button>
            </div>
          </section>)}
        </>}
      <ErrorBar text={error} onClose={() => setError('')} />
    </div></div>
  </>;
}
