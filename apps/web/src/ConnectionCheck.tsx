import { useEffect, useState } from 'react';
import { connectionChecks, connectionSupport, type ConnectionRoutes } from '@helm/protocol/connection-report';
import type { Client, Environment } from './client';
import { errorMessage } from './errors';
import { Empty, Fact, Fold, Group, Page, Row } from './SettingsParts';

type Result = { id: string; name: string; routes?: ConnectionRoutes; failed?: boolean };

const EVENTS: Record<string, string> = { connected: 'connection found', disconnected: 'connection lost' };

/** Can this device reach each machine, and what to do when it cannot. */
export function ConnectionView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const [busy, setBusy] = useState(false);
  const [results, setResults] = useState<Result[] | null>(null);
  const [saved, setSaved] = useState(false);
  const [checkedAt, setCheckedAt] = useState<string | null>(null);
  const [liveConnection, setLiveConnection] = useState(false);
  const run = async () => {
    setBusy(true); setSaved(false); setResults(null);
    const next = await Promise.all(envs.map(async env => {
      try {
        const routes = await client.rpc(env.id, 'net.routes', {}, 8000) as ConnectionRoutes;
        if (!Array.isArray(routes?.machines)) throw new Error('No report');
        return { id: env.id, name: env.name, routes };
      } catch { return { id: env.id, name: env.name, failed: true }; }
    }));
    setCheckedAt(new Date().toISOString()); setLiveConnection(client.connected);
    setResults(next); setBusy(false);
  };
  useEffect(() => { void run(); }, [client]); // eslint-disable-line react-hooks/exhaustive-deps
  const download = () => {
    const ids = [...new Set([...(results ?? []).map(r => r.id),
      ...(results ?? []).flatMap(r => r.routes?.machines.map(m => m.env).filter((id): id is string => typeof id === 'string') ?? [])])];
    const at = checkedAt ? Date.parse(checkedAt) : Date.now();
    const report = { checkedAt, liveConnection,
      machines: results?.map(r => ({ machine: `Machine ${ids.indexOf(r.id) + 1}`, ...(r.routes
        ? connectionSupport(r.routes, at, ids) : { failed: true }) })) };
    const url = URL.createObjectURL(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }));
    const link = document.createElement('a');
    link.href = url; link.download = 'helm-connection-report.json'; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setSaved(true);
  };
  /** A machine that is on, but that this one cannot reach. An offline machine is no fault. */
  const lost = (r: Result) => r.routes ? connectionChecks({ ...r.routes, machines: r.routes.machines
    .filter(m => envs.find(e => e.id === m.env)?.online) }).filter(c => c.state !== 'ok') : [];
  const off = (id: string) => !envs.find(e => e.id === id)?.online;
  const failed = results?.filter(r => r.failed && !off(r.id)) ?? [];
  // Two machines can report the same change.
  const seen = new Set<string>();
  const history = (results ?? []).flatMap(r => (r.routes?.history ?? []).map(event => ({ ...event,
    name: r.routes!.machines.find(m => m.env === event.env)?.name ?? 'Removed machine' })))
    .sort((a, b) => b.at - a.at).filter(e => { const k = `${e.env}${e.state}${Math.round(e.at / 60_000)}`; return !seen.has(k) && !!seen.add(k); }).slice(0, 10);
  return <Page title="Connection" onBack={onBack}>
    <Group title={busy || !results ? 'Checking…' : !client.connected ? 'This device has no live connection'
      : failed.length ? `This device cannot reach ${failed.map(r => r.name).join(', ')}` : 'This device is connected'}
      action={<button className="set-text" disabled={busy} onClick={() => void run()}>Check again</button>}>
      {!envs.length && <Empty>No machines to check.</Empty>}
      {envs.map(env => {
        const r = results?.find(x => x.id === env.id);
        const bad = !!r?.failed && env.online;
        const notes = r ? lost(r) : [];
        return <Row key={env.id} icon={<span className={`mdot ${env.online ? 'on' : 'off'}`} />} name={env.name}
          value={!env.online ? 'Offline' : !r ? 'Checking…' : bad ? <span className="bad">Cannot reach</span>
            : 'Connected'}
          second={bad ? 'Check that the machine is awake. Then run helm doctor there.'
            : notes.length ? notes.map(c => <span className="set-block" key={c.id}>{c.message} {c.action}</span>) : undefined} />;
      })}
    </Group>
    <Group title="More" hidden>
      <Fold name="Details">
        <Fact name="Helm home">{client.relay}</Fact>
        <Fact name="App address">{location.origin}</Fact>
        <Fact name="App version">{document.querySelector<HTMLScriptElement>('script[type="module"]')?.src.split('/').at(-1) ?? 'development'}</Fact>
        {client.lastError && <Fact name="Last problem">{errorMessage(client.lastError)}</Fact>}
        {envs.filter(env => env.online).map(env => {
          const direct = client.directStatus(env.id);
          return direct.state === 'not requested' ? null
            : <Fact key={env.id} name={`Direct link to ${env.name}`}>{direct.state.charAt(0).toUpperCase() + direct.state.slice(1)}{direct.reason ? `. ${direct.reason}` : ''}</Fact>;
        })}
        {history.length > 0 && <h3 className="set-sub">Recent changes</h3>}
        {history.map((event, n) => <Fact key={n} name={`${event.name}: ${EVENTS[event.state] ?? 'connection path changed'}`}>
          {new Date(event.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</Fact>)}
      </Fold>
      <Row id="report" name="Save support report" plain disabled={!results} onClick={download} value={saved ? 'Saved' : undefined}
        help={<p>The report has no machine names, addresses, passwords, pairing links or chat text.</p>} />
    </Group>
  </Page>;
}
