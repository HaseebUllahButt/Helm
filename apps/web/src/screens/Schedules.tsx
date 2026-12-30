import { useEffect, useState } from 'react';
import { Client, type Environment } from '../client';
import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { Card, Empty, Group, Page, Row } from '../SettingsParts';
import { waitingSince } from '../useNow';
import { Offline } from './Settings';

interface Schedule {
  id: string;
  name: string;
  enabled: boolean;
  type: string;
  event?: { label?: string };
  intervalMinutes?: number;
  timeOfDay?: string;
  timeZone?: string;
  lastRunAt?: number;
  lastResult?: { state: 'running' | 'succeeded' | 'failed'; message?: string };
  lastError?: string;
  checkError?: string;
  pausedAfterFailures?: boolean;
}
interface MachineSchedules { schedules: Schedule[]; error?: string }
const resultLabel = { running: 'running now', succeeded: 'succeeded', failed: 'failed' };

function startsOn(task: Schedule) {
  if (task.event) return task.event.label ?? 'Event';
  if (task.type === 'webhook') return 'On a webhook';
  if (task.type === 'fixed_time') return `At ${task.timeOfDay}`;
  return `Every ${task.intervalMinutes} min`;
}

export function SchedulesView({ client, envs, onBack }: { client: Client; envs: Environment[]; onBack: () => void }) {
  const [byMachine, setByMachine] = useState<Record<string, MachineSchedules>>({});
  const machineKey = envs.map(env => `${env.id}:${env.online}`).join(',');
  useEffect(() => {
    let closed = false;
    let next: ReturnType<typeof setTimeout>;
    async function load() {
      await Promise.all(envs.filter(env => env.online).map(async env => {
        try {
          const data: MachineSchedules = await client.rpc(env.id, 'schedule.list', { includeLinks: false });
          if (!closed) setByMachine(all => ({ ...all, [env.id]: data }));
        } catch (error) {
          if (!closed) setByMachine(all => ({ ...all, [env.id]: {
            schedules: all[env.id]?.schedules ?? [], error: errorMessage(error, { machine: env.name }),
          } }));
        }
      }));
      if (!closed) next = setTimeout(load, 5000);
    }
    void load();
    return () => { closed = true; clearTimeout(next); };
  }, [client, machineKey]); // A new roster object alone does not change the machines to ask.

  const online = envs.filter(env => env.online);
  const having = online.filter(env => byMachine[env.id]?.schedules.length);
  const none = online.filter(env => byMachine[env.id] && !byMachine[env.id].schedules.length && !byMachine[env.id].error);
  return <Page title="Schedules" onBack={onBack}>
    {having.map(env => <Group key={env.id} title={env.name}>
      {byMachine[env.id].schedules.map(task => {
        const result = task.lastResult;
        const when = task.lastRunAt ? waitingSince(task.lastRunAt) : '';
        const problem = task.checkError || task.lastError || (result?.state === 'failed' ? result.message : undefined);
        return <Row key={task.id} name={task.name} value={task.enabled ? startsOn(task) : 'Paused'} title={task.type === 'fixed_time' ? task.timeZone : undefined}
          second={<>
            {when ? `Last run ${when === 'just now' ? when : `${when} ago`}` : 'Not run yet'}{result && <> · <span className={result.state === 'failed' ? 'bad' : undefined}>{resultLabel[result.state]}</span></>}
            {task.pausedAfterFailures && <span className="set-block">Helm paused it after three failures.</span>}
            {problem && <span className="set-block">{problem}</span>}
          </>} />;
      })}
    </Group>)}
    {online.some(env => !byMachine[env.id]) && <Card><Empty>Loading…</Empty></Card>}
    {!having.length && none.length > 0 && none.length === online.length && <Card><Empty>No schedules. Ask an agent to make one.</Empty></Card>}
    {having.length > 0 && none.length > 0 && <p className="set-note">No schedules on {none.map(env => env.name).join(', ')}</p>}
    {!envs.length && <Card><Empty>No machines yet.</Empty></Card>}
    {online.map(env => <ErrorBar key={env.id} text={byMachine[env.id]?.error} />)}
    <Offline envs={envs} />
  </Page>;
}
