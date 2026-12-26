import { useEffect, useState } from 'react';
import type { Client, Environment, Session } from './client';
import type { Waiting } from './WaitingIsland';
import { deferredPanel } from './deferredScreen';
import { helperState, useThreadTeam, type TeamMember } from './session/TeamSummary';
import { failureUnseen } from './session/helperFailures';
import { needsAttention } from './format';

const Subagents = deferredPanel(() => import('./session/chatScreens').then(m => ({ default: m.Subagents })));

export type AttentionRow = { env: Environment; s: Session; root?: { env: Environment; s: Session }; lead?: { env: Environment; s: Session } };
export type Teams = Record<string, TeamMember[]>;
export const rowId = ({ env, s }: AttentionRow) => env.id + '/' + s.id;

// Only subscribe to trees which report a waiting helper. The normal chat
// list omits helpers. Use the same live, cross-machine tree as Subagents.
export function WatchHelpers({ client, row, publish }: {
  client: Client; row: AttentionRow; publish: (key: string, team?: TeamMember[]) => void;
}) {
  const team = useThreadTeam(client, row.env.id, row.s.id, row.s.remoteHelpers);
  const key = rowId(row);
  useEffect(() => { publish(key, team); }, [publish, key, team]);
  useEffect(() => () => publish(key), [publish, key]);
  return null;
}

export function attentionRows(roots: AttentionRow[], teams: Teams, machines: Environment[]) {
  const rows = new Map<string, AttentionRow>();
  for (const root of roots) {
    const { s } = root;
    const team = teams[rowId(root)] ?? [];
    let blocked = s.team?.blocked ?? 0;
    let failed = s.team?.failed ?? 0;
    for (const member of team) {
      const child = member.session;
      const env = machines.find(m => m.id === member.envId);
      if (!env || child.removed || child.archived) continue;
      const host = child.delegation?.parentMachine || env.id;
      const parent = team.find(m => m.envId === host && m.session.id === child.delegation?.parentId);
      const lead = parent ? { env: machines.find(m => m.id === host) ?? root.env, s: parent.session } : root;
      if (blocked > 0 && helperState(child) === 'blocked' && child.status === 'blocked') blocked--;
      else if (blocked > 0 && helperState(child) === 'error' && child.recovery && !child.recovery.dismissed && failureUnseen(child, lead.s.remoteHelpers)) failed--;
      else continue;
      const row = { env, s: child, lead, root };
      rows.set(rowId(row), row);
    }
    // Older machines, native helpers and failures without recovery data
    // still have a review in Subagents. Keep that route until accounted for.
    if (blocked > 0 || failed > 0 || needsAttention({ ...s, team: undefined })) {
      rows.set(rowId(root), root);
    }
  }
  return [...rows.values()];
}

export function WaitingHelpers({ item, client, onOpen }: {
  item: Waiting; client: Client; onOpen: (envId: string, s: Session) => void;
}) {
  // Once read, the list stays through a reconnect. It cannot be used until then.
  const [read, setRead] = useState(item.online);
  if (item.online && !read) setRead(true);
  if (!read) return null;
  const env: Environment = { id: item.envId, name: item.machine, online: item.online, lastSeen: null, info: {} };
  return <div {...(item.online ? {} : { inert: '' })} className={item.online ? undefined : 'island-paused'}>
    <Subagents client={client} env={env} parent={item.s} embedded reviewAttention
      onClose={() => {}} onOpen={(s, machine) => onOpen(machine ?? item.envId, s)} />
  </div>;
}
