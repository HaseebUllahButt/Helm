import { errorMessage } from './errors';
import { useEffect, useState } from 'react';
import type { Client, Environment, Profile, Session } from './client';
import { ErrorBar } from './ErrorBar';
import { Empty, Group, Page, Row } from './SettingsParts';
import { updateBlocked, updateState } from './settingsIndex';
import { Confirm } from './Modal';
import { CodingTools } from './CodingTools';

/**
 * Which Helm each machine runs, and the two ways to bring in GitHub's.
 *
 * Nothing here is needed day to day: machines keep each other on the newest
 * version the owner saved, by themselves, over their own network. GitHub is
 * only ever asked for - either by an agent that brings it in and keeps the
 * owner's changes, or by replacing those changes (kept on a backup branch).
 */

type Outcome = { state: 'working' | 'done' | 'same' | 'refused' | 'failed'; text: string };

const order = (a: Environment, b: Environment) =>
  Number(b.kind === 'vm') - Number(a.kind === 'vm') || a.name.localeCompare(b.name);

const AGENT_TASK = `Update this Helm installation from GitHub.
Keep every change made here.
Fetch origin main.
Merge it into the current version.
Do not reset or discard anything.
Resolve conflicts so the local changes still work.
Run the tests (npm test).
Commit the result.
Do not push.
Helm rebuilds after the commit.
The other machines then get the new version automatically.`;

export function UpdatesView({ client, envs, onBack, onRefresh, onOpenSession }: {
  client: Client; envs: Environment[]; onBack: () => void; onRefresh: () => void;
  onOpenSession?: (envId: string, session: Session) => void;
}) {
  const [out, setOut] = useState<Record<string, Outcome>>({});
  const [replacing, setReplacing] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [open, setOpen] = useState('');
  const sorted = [...envs].sort(order);
  const online = sorted.filter((e) => e.online && e.info.version);
  const newest = [...online].sort((a, b) => (b.info.version?.time ?? 0) - (a.info.version?.time ?? 0))[0];

  // A machine that was updated restarts and reconnects on its own; ask again
  // for what it now says it runs.
  useEffect(() => {
    if (!Object.values(out).some((o) => o.state === 'done')) return;
    const timers = [9_000, 20_000, 40_000].map((ms) => setTimeout(onRefresh, ms));
    return () => timers.forEach(clearTimeout);
  }, [out, onRefresh]);

  const replaceAll = async () => {
    setReplacing(false); setBusy(true);
    for (const env of online) {
      setOut((o) => ({ ...o, [env.id]: { state: 'working', text: 'Helm is getting the GitHub version.' } }));
      try {
        const r: any = await client.rpc(env.id, 'env.update', { replace: true }, 300_000);
        const kept = r.backup ? ` Your changes, also the unsaved ones, are on branch ${r.backup}.` : '';
        setOut((o) => ({ ...o, [env.id]: r.updated
          ? { state: 'done', text: `Helm updated.${kept}` }
          : { state: r.reason?.startsWith('already') ? 'same' : 'refused', text: (r.reason?.startsWith('already') ? 'Helm already matches the GitHub version.' : errorMessage(r.reason, { machine: env.name, fallback: 'Helm did not update. Try again.' })) + kept } }));
      } catch (e: any) {
        setOut((o) => ({ ...o, [env.id]: { state: 'failed', text: errorMessage(e, { machine: env.name }) } }));
      }
    }
    setBusy(false);
  };

  const askAgent = async () => {
    setAsking(false);
    const env = newest;
    if (!env?.info.version?.dir) { setError('No machine reported its Helm installation folder.'); return; }
    setBusy(true); setError('');
    try {
      const { profiles } = await client.rpc<{ profiles: Profile[] }>(env.id, 'profile.list');
      const profile = profiles.find((p) => p.engine === 'claude') ?? profiles.find((p) => p.engine === 'codex') ?? profiles.find((p) => p.engine !== 'shell');
      if (!profile) throw new Error(`No agent is set up on ${env.name}.`);
      const r = await client.rpc<{ session: Session }>(env.id, 'session.start', { cwd: env.info.version.dir, profileId: profile.id }, 70_000);
      await client.rpc(env.id, 'session.input', { id: r.session.id, data: AGENT_TASK }, 70_000);
      onOpenSession?.(env.id, r.session);
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const state = updateState(envs);
  return (
    <>
      <Page title="Updates" onBack={onBack}>
        <Group title={state === 'Up to date' ? 'Helm is up to date' : state === 'Updating' ? 'Helm is updating' : 'An update needs you'}>
          {sorted.map((env) => {
            const v = env.info.version;
            const o = out[env.id];
            const behind = !!v && !!newest && v.commit !== newest.info.version?.commit;
            const problem = o ? (o.state === 'working' ? null : o.text)
              : !env.online ? null
              : !v ? 'This Helm version does not report its version.'
              : env.info.sync?.diverged ? `This machine and ${env.info.sync.with} have different changes. Ask your agent to combine them.`
              : env.info.sync?.reason ? errorMessage(env.info.sync.reason, { machine: env.name })
              : v.dirty ? 'This machine has unsaved changes. Helm will share them after you save them.' : null;
            const value = !env.online ? 'Offline' : o?.state === 'working' ? 'Updating' : o?.state === 'failed' || o?.state === 'refused' ? <span className="bad">Not updated</span>
              : updateBlocked(env) ? 'Needs you' : !v ? 'Unknown' : behind ? 'Updating' : state === 'Up to date' ? undefined : 'Up to date';
            return <Row key={env.id} icon={<span className={`mdot ${env.online ? 'on' : 'off'}`} />} name={env.name} value={value} second={problem}
              open={v ? open === env.id : undefined} onClick={v ? () => setOpen(open === env.id ? '' : env.id) : undefined}>
              {open === env.id && v && <>
                <p className="set-plain">{v.subject}</p><p className="set-id">{v.commit}{v.time ? ` · ${new Date(v.time < 1e12 ? v.time * 1000 : v.time).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })}` : ''}</p>
              </>}
            </Row>;
          })}
          {!sorted.length && <Empty>No machines are paired.</Empty>}
        </Group>

        {online.length > 0 && <Group id="coding-tools" title="Coding tools">
          {online.map((env) => <CodingTools key={env.id} client={client} env={env} alone={online.length === 1} />)}
        </Group>}

        <Group title="GitHub">
          <Row name="Ask my agent to update Helm" disabled={busy || !newest} onClick={() => setAsking(true)} />
          <Row name="Replace with GitHub’s version" danger disabled={busy || !online.length} onClick={() => setReplacing(true)} />
        </Group>
        <ErrorBar text={error} onClose={() => setError('')} />
      </Page>
      {asking && (
        <Confirm title="Ask your agent to update Helm?" confirmLabel="Start"
          body={`An agent on ${newest?.name ?? 'your newest machine'} combines the GitHub version with your changes. The agent saves the result. Your other machines then update.`}
          onCancel={() => setAsking(false)} onConfirm={askAgent} />
      )}
      {replacing && (
        <Confirm title="Replace with GitHub’s version?" confirmLabel="Replace" danger
          body="This replaces all your Helm changes. Helm saves a backup. Ask your agent to update Helm to keep your changes in use."
          onCancel={() => setReplacing(false)} onConfirm={replaceAll} />
      )}
    </>
  );
}
