import { errorMessage } from './errors';
import { useCallback, useEffect, useState } from 'react';
import type { Client, Environment } from './client';
import { useLiveInterval } from './useLiveInterval';
import { ErrorBar } from './ErrorBar';
import { Pick, Row } from './SettingsParts';

/** What the machine says about the owner's browser (browser.setup). */
interface BrowserState {
  state: 'connected' | 'off' | 'next-start' | 'closed' | 'one-step' | 'none' | 'no-screen';
  browsers?: { name: string; selected: boolean }[];
  browser?: string | null;
  steps?: string[];
  copied?: boolean;
  opened?: boolean;
}

/**
 * Agents use the owner's own browser, signed in as the owner, through Helm's
 * add-on. Most browsers get it on their own; Google Chrome and Edge need one
 * step from the owner, started here. A machine with no screen shows nothing.
 */
export function OwnBrowser({ client, env }: { client: Client; env: Environment }) {
  const [info, setInfo] = useState<BrowserState | null>(null);
  const [steps, setSteps] = useState<string[] | null>(null);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [open, setOpen] = useState(false);

  const load = useCallback(() => {
    client.rpc<BrowserState>(env.id, 'browser.setup', {})
      .then((r) => { setInfo(r); if (r.state === 'connected') setSteps(null); })
      // A machine on an older Helm has no such row.
      .catch(() => setInfo({ state: 'no-screen' }));
  }, [client, env.id]);
  useEffect(() => { if (env.online) load(); }, [env.online, load]);
  // While the owner sets it up, the row turns to connected by itself.
  useLiveInterval(info && info.state !== 'connected' && info.state !== 'off' && info.state !== 'no-screen' ? 3000 : null, load, [load]);

  const act = async (what: string, params: Record<string, unknown>) => {
    setBusy(what); setError('');
    try {
      const r = await client.rpc<BrowserState>(env.id, 'browser.setup', params, 60_000);
      setInfo(r);
      if (what === 'main') setSteps(null);
      if (what === 'open' && r.state !== 'connected') setSteps(r.steps ?? []);
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(''); }
  };

  if (!env.online || !info || info.state === 'no-screen') return null;
  const name = info.browser || 'your browser';
  // What the row says closed, and the sentence that explains it open.
  const text: Record<BrowserState['state'], [string, string]> = {
    connected: [`${name} · connected`, `Agents use ${name}, signed in as you.`],
    off: ['Helm’s window', 'Agents use Helm’s own browser window.'],
    'next-start': ['Needs a restart', `Until ${name} starts again, agents use Helm’s window. Your tabs come back.`],
    closed: [name, `Helm starts ${name} when an agent needs it.`],
    'one-step': ['Needs one step', 'Until then, agents use Helm’s window.'],
    none: ['No browser found', 'Agents need a Chromium browser on this machine, such as Chrome.'],
    'no-screen': ['', ''],
  };
  const [value, about] = text[info.state];

  return <Row id="browser" name="Browser for agents" value={value} open={open} onClick={() => setOpen(!open)}>
    {open && <>
      <p className="set-plain">{about}</p>
      {(info.browsers?.length ?? 0) > 1 && <Row name="Main browser" control={<Pick label="Main browser" disabled={!!busy} value={info.browser || ''}
        onChange={name => void act('main', { do: 'main', name })} options={info.browsers!.map(b => [b.name, b.name] as const)} />} />}
      {steps && info.state === 'one-step' && <div className="set-steps">
        {info.opened !== false && `Helm opened the add-ons page in ${name} on ${env.name}. `}
        {info.copied !== false && 'Helm copied the folder to paste. '}
        <ol>{steps.map((s) => <li key={s}>{s}</li>)}</ol>
      </div>}
      <div className="set-actions">
        {info.state === 'next-start' && <button className="set-btn" disabled={!!busy} onClick={() => void act('restart', { do: 'restart' })}>
          {busy === 'restart' ? 'Restarting…' : `Restart ${name} now`}</button>}
        {info.state === 'one-step' && <button className="set-btn" disabled={!!busy} onClick={() => void act('open', { do: 'open' })}>
          {busy === 'open' ? 'Opening…' : steps ? 'Open again' : 'Set up'}</button>}
        {info.state === 'off' && <button className="set-btn" disabled={!!busy} onClick={() => void act('mode', { do: 'mode', mode: 'extended' })}>Use my browser</button>}
        {info.state === 'connected' && <button className="set-btn" disabled={!!busy} onClick={() => void act('mode', { do: 'mode', mode: 'window' })}>Use Helm’s window instead</button>}
      </div>
      <ErrorBar text={error} onClose={() => setError('')} />
    </>}
  </Row>;
}
