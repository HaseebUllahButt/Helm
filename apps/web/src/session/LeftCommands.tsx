import { useState } from 'react';
import type { Client, Session } from '../client';
import { ErrorBar } from '../ErrorBar';
import { errorMessage } from '../errors';
import { busyStatus } from '../format';
import { useNow, waitingSince } from '../useNow';

/** Chats whose reply is over while a command they started still runs. */
export const leftCommands = <T extends { session: Session }>(members: T[]) => members.filter(({ session }) =>
  session.team?.background && !session.offline && !busyStatus(session.delegation?.status ?? session.status) && !busyStatus(session.status));

/** Why a quiet chat still works, and a way to stop that one command. `name`: the helper that started it. */
export function LeftCommands({ client, envId, session, name }: { client: Client; envId: string; session: Session; name?: string }) {
  const now = useNow();
  const [stopping, setStopping] = useState('');
  const [error, setError] = useState('');
  const stop = async (commandId: string) => {
    setStopping(commandId); setError('');
    try { await client.rpc(envId, 'session.stop-command', { id: session.id, commandId }, 20_000); }
    catch (failure) { setError(errorMessage(failure)); }
    finally { setStopping(''); }
  };
  const who = name ? `The helper “${name}” is done, but its command still runs` : 'The reply is done, but a command still runs';
  // An older machine says only that a command runs, not which one.
  const rows: NonNullable<Session['backgroundCommands']> = session.backgroundCommands?.length ? session.backgroundCommands : [{ id: '' }];
  return <div>
    {rows.map((row) => {
      const age = waitingSince(row.at, now);
      return <div className="left-command" key={row.id}>
        <span>{who}{age && age !== 'just now' ? ` (${age})` : ''}.{row.text && <small dir="auto">{row.text}</small>}</span>
        {row.id && <button type="button" className="ghost" disabled={!!stopping} onClick={() => void stop(row.id)}
          title="Stop only this command. The chat stays.">{stopping === row.id ? 'Stopping…' : 'Stop command'}</button>}
      </div>;
    })}
    <ErrorBar text={error} onClose={() => setError('')} />
  </div>;
}
