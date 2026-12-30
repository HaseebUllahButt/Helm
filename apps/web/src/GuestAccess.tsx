import { useCallback, useEffect, useState } from 'react';
import { brainHost } from '@helm/protocol/brain-host';
import { ErrorBar } from './ErrorBar';
import { Icon } from './Icon';
import { Card, Choice, Empty, Group, Page, Row } from './SettingsParts';
import type { Client, Environment } from './client';
import { errorMessage } from './errors';

type Target = { machine: string; name: string; tool: string };
type Link = { id: string; label: string; targets: Target[]; expires: number; seen: number | null };
type List = { links: Link[]; local: boolean };
const toolName = (tool: string) => tool === 'python' ? 'Python' : tool.startsWith('openai:') ? 'GPT-4.1 mini · ' + tool.slice(7) + ' (paid)' : tool.slice(5);
const keyOf = (t: Target) => t.machine + '/' + t.tool;
const HOUR = 60;
const TIMES = [['60', '1 hour'], ['1440', '1 day'], ['10080', '7 days'], ['', 'Other']] as const;
const ends = (time: number) => new Date(time).toDateString() === new Date().toDateString()
  ? `Ends at ${new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`
  : `Ends ${new Date(time).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;

export default function GuestAccess({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const home = brainHost(envs) ?? (envs.length === 1 ? envs[0] : null);
  const [list, setList] = useState<List>();
  const [tools, setTools] = useState<Record<string, string[]>>({});
  const [chosen, setChosen] = useState<string[]>([]);
  const [label, setLabel] = useState('');
  const [minutes, setMinutes] = useState('60');
  /** A time that is not on the list, in hours. */
  const [other, setOther] = useState(false);
  const [adding, setAdding] = useState(false);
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
      const result = await client.rpc(home.id, 'guest.manage', { action, id, minutes: action === 'extend' ? HOUR : Number(minutes), label, targets });
      if (action === 'create') {
        setCreated(result);
        setCopied(false);
        setLabel('');
        setAdding(false);
      }
      await refresh();
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const asked = envs.filter(m => m.online).every(m => tools[m.id]);
  const none = asked && !options.length;
  const fresh = created && list?.links.some(l => l.id === created.id && !l.seen) ? created : undefined;
  return <Page title="Guest access" onBack={onBack}>
    <Group title="Guest links" bare help={<p>One browser can use each link. A guest can use only the tools that you select. Your files and chats stay private.</p>}
      action={list && !adding && options.length > 0 && <button className="set-text" onClick={() => setAdding(true)}><Icon name="plus" size={14} /> New link</button>}>
      {list?.local && options.length > 0 && <p className="set-note">Only {home?.name} can open these links. Add a public HTTPS address to share them.</p>}
      {adding && <Card><form className="set-form set-pad" onSubmit={e => { e.preventDefault(); void act('create'); }}>
        <fieldset className="set-field"><legend>The guest can use</legend>
          {options.map(t => {
            const key = keyOf(t);
            const on = chosen.includes(key);
            return <button type="button" role="checkbox" aria-checked={on} className="set-hit set-check" key={key} onClick={() => setChosen(on ? chosen.filter(k => k !== key) : [...chosen, key])}>
              <span className="set-main"><span className="set-name">{toolName(t.tool)}{envs.length > 1 && <span className="dim"> {t.name}</span>}</span></span>
              <span className={`set-tick${on ? ' on' : ''}`}>{on && <Icon name="check" size={14} />}</span>
            </button>;
          })}
        </fieldset>
        {targets.some(t => t.tool === 'python') && <p>Python runs in a new folder without internet access.</p>}
        {targets.some(t => t.tool.startsWith('openai:')) && <strong>OpenAI charges your account for guest messages until access ends.</strong>}
        <div className="set-field">For<Choice label="For" value={other ? '' : minutes as '60'} options={TIMES} onChange={v => { setOther(!v); setMinutes(v || '120'); }} />
          {other && <label>Hours<input className="field" type="number" min="1" max="8760" required value={minutes ? Number(minutes) / HOUR : ''} onChange={e => setMinutes(e.target.value ? String(Number(e.target.value) * HOUR) : '')} /></label>}
        </div>
        <label>Guest name<input className="field" placeholder="Optional" maxLength={80} value={label} onChange={e => setLabel(e.target.value)} /></label>
        <div className="set-actions">
          <button type="button" className="set-btn" onClick={() => setAdding(false)}>Cancel</button>
          <button className="primary" disabled={busy || !targets.length || !minutes}>{busy ? 'Creating…' : 'Create link'}</button>
        </div>
      </form></Card>}
      {fresh && <Card><div className="set-form set-pad">
        <label>Copy this link before you leave<input className="field" readOnly data-unsaved="" value={fresh.url} onFocus={e => e.target.select()} /></label>
        <div className="set-actions"><button className="primary" onClick={async () => {
          try { await navigator.clipboard.writeText(fresh.url); setCopied(true); }
          catch { setError('Select and copy the link.'); }
        }}>{copied ? 'Copied' : 'Copy link'}</button></div>
      </div></Card>}
      <Card>
        {!home ? <Empty>Choose a VM for your Helm home first.</Empty>
          : !home.online ? <Empty>{home.name} is offline. It holds the guest links.</Empty>
          : !list ? <Empty>Loading…</Empty>
          : !list.links.length && <Empty>{none ? 'No machine has a guest tool.' : 'No guest links.'}</Empty>}
        {list?.links.map(l => <Row key={l.id} name={l.label || 'Guest'} value={!l.seen ? 'Not used yet' : Date.now() - l.seen < 16000 ? 'Connected' : 'Away'}
          second={<><span className="set-block">{l.targets.map(t => `${toolName(t.tool)} on ${t.name}`).join(', ')}</span><span className="set-block">{ends(l.expires)}</span></>}>
          <div className="set-actions">
            <button className="set-btn bad" disabled={busy} onClick={() => void act('revoke', l.id)}>End access</button>
            <button className="set-btn" disabled={busy} onClick={() => void act('extend', l.id)}>Add 1 hour</button>
          </div>
        </Row>)}
      </Card>
    </Group>
    <ErrorBar text={error} onClose={() => setError('')} />
  </Page>;
}
