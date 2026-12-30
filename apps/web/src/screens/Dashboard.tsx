import type { Client, Environment } from '../client';
import { Limits, useAccountLimits, useWeekUse } from '../AccountLimits';
import { Icon } from '../Icon';
import { bytes, memoryShare, useMachineStats, type MachineStats, type StatsState } from '../machineStats';
import { Card, Empty, Group, Page } from '../SettingsParts';
import { waitingSince } from '../useNow';
import type { HomeMachine } from './Home';
import { MachineWakeRow } from '../MachineWakeRow';

/** How often the screen asks each machine for its load. */
const EVERY_MS = 4000;
/** Below this the free disk space shows by itself. */
const LOW_DISK = 10e9;

/** Every machine and how busy it is, then what each AI account has left. */
export function DashboardView({ client, envs, machines, onBack, onOpenMachine, onUsage }: {
  client: Client;
  envs: Environment[];
  machines: HomeMachine[];
  onBack: () => void;
  onOpenMachine: (envId: string) => void;
  onUsage: () => void;
}) {
  const stats = useMachineStats(client, envs, EVERY_MS);
  const limits = useAccountLimits(client, envs);
  const week = useWeekUse(client, envs);
  const online = envs.filter((e) => e.online);
  const answered = online.map((e) => stats[e.id]).filter((s): s is MachineStats => !!s && typeof s === 'object');
  const cores = answered.reduce((n, s) => n + s.cpu.cores, 0);
  const busyCores = answered.reduce((n, s) => n + (s.cpu.used ?? 0) / 100 * s.cpu.cores, 0);
  const memTotal = answered.reduce((n, s) => n + s.memory.total, 0);
  const memUsed = answered.reduce((n, s) => n + s.memory.used, 0);
  // One machine says all of this itself.
  const whole = envs.length > 1 && [`${online.length} of ${envs.length} online`,
    cores > 0 && `CPU ${Math.round(busyCores / cores * 100)}%`,
    memTotal > 0 && `memory ${Math.round(memUsed / memTotal * 100)}%`].filter(Boolean).join(' · ');

  return (
    <Page title="Dashboard" onBack={onBack} wide>
      <Group title="Machines" bare>
        {whole && <p className="set-note dash-whole">{whole}</p>}
        {machines.length ? <div className="lim-grid">
          {machines.map((m) => <MachineTile key={m.env.id} client={client} envs={envs} machine={m}
            stats={stats[m.env.id]} onOpen={() => onOpenMachine(m.env.id)} />)}
        </div> : <Card><Empty>No machines yet. Run <code>helm add pc</code> on a computer in your network.</Empty></Card>}
      </Group>
      <Limits targets={envs} limits={limits} week={week} brief onUsage={onUsage} />
    </Page>
  );
}

/** A meter with its number. Amber from 80%, red from 95%. */
function Meter({ label, used, value, title }: { label: string; used: number | null; value: string; title?: string }) {
  const level = used === null ? '' : used >= 95 ? ' full' : used >= 80 ? ' high' : '';
  return (
    <div className={`dash-meter${level}`} title={title}>
      <span className="lim-name">{label}</span>
      <div className="use-track" role="meter" aria-label={`${label} in use`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={used ?? 0}>
        <span style={{ width: `${Math.max(0, Math.min(100, used ?? 0))}%` }} />
      </div>
      <span className="dash-value">{value}</span>
    </div>
  );
}

function MachineTile({ client, envs, machine: { env, running, waiting }, stats, onOpen }: {
  client: Client; envs: Environment[]; machine: HomeMachine; stats: StatsState | undefined; onOpen: () => void;
}) {
  const s = env.online && typeof stats === 'object' ? stats : null;
  const state = !env.online ? env.lastSeen ? `Offline for ${waitingSince(env.lastSeen).replace('just now', '1m')}` : 'Never connected'
    : waiting ? `${waiting} ${waiting === 1 ? 'needs' : 'need'} you` : running ? `${running} running` : '';
  const facts = s && [`${s.cpu.cores} cores`, s.disk && `${bytes(s.disk.free)} disk free`, s.uptime > 0 && `on for ${upFor(s.uptime)}`].filter(Boolean).join(' · ');
  return (
    <section className="set-card dash-machine">
      <MachineWakeRow client={client} env={env} machines={envs}>
        <button type="button" className="lim-head" onClick={onOpen} title={facts || `Open ${env.name}`}>
          <span className={`mdot ${env.online ? 'on' : 'off'}`} />
          <span className="set-main"><span className="set-name">{env.name}</span></span>
          {state && <span className={`set-value${waiting && env.online ? ' dash-need' : ''}`}>{state}</span>}
          <Icon name="forward" size={15} className="set-chev" />
        </button>
      </MachineWakeRow>
      {env.online && !s && <p className="set-empty">{stats === 'old' ? 'Update Helm on this machine to see its load.'
        : stats === 'silent' ? 'This machine did not send its load.' : 'Loading…'}</p>}
      {s && <div className="dash-meters">
        <Meter label="CPU" used={s.cpu.used} value={s.cpu.used === null ? 'No reading' : `${Math.round(s.cpu.used)}%`} />
        <Meter label="Memory" used={memoryShare(s)} value={`${bytes(s.memory.used)} of ${bytes(s.memory.total)}`} />
        {s.gpus.map((g, i) => (
          <Meter key={i} label={s.gpus.length > 1 ? `GPU ${i + 1}` : 'GPU'} used={g.used} value={g.used === null ? 'No reading' : `${Math.round(g.used)}%`}
            title={[g.name, g.memory && `${bytes(g.memory.used)} of ${bytes(g.memory.total)} memory`].filter(Boolean).join(' · ')} />
        ))}
        {s.disk && s.disk.free < LOW_DISK && <p className="set-warn">Only {bytes(s.disk.free)} of disk space is free</p>}
      </div>}
    </section>
  );
}

export function upFor(seconds: number) {
  const h = Math.floor(seconds / 3600);
  return h >= 48 ? `${Math.floor(h / 24)} days` : h >= 1 ? `${h}h` : `${Math.max(1, Math.floor(seconds / 60))}m`;
}
