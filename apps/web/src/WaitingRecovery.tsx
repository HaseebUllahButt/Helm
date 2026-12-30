import { useState } from 'react';
import type { Client, Session } from './client';
import type { Waiting } from './WaitingIsland';
import { canSignIn, needsCloneRetry, needsRecovery } from './format';
import { errorMessage } from './errors';
import { CloneCard } from './session/CloneCard';
import { RecoveryCard } from './session/RecoveryCard';
import { isUnknownSend, plainProblem } from './session/problem';

export type Dismissal = { label: string; run: () => Promise<void> };

export function useDismissFailure(action?: Dismissal, onDone?: (said: string) => void) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const dismiss = async () => {
    if (!action || busy) return;
    setBusy(true);
    setError('');
    try { await action.run(); onDone?.('Dismissed'); }
    catch (e) { setError(errorMessage(e, { fallback: 'Helm cannot dismiss this error. Try again.' })); }
    finally { setBusy(false); }
  };
  return { busy, error, dismiss, label: busy ? 'Dismissing…' : action?.label };
}

export function recoveryLabel(s: Session): string {
  if (needsCloneRetry(s)) return 'Retry';
  const r = s.recovery;
  if (!r || !needsRecovery(s)) return 'Review';
  if (canSignIn(s)) return 'Sign in';
  if (r.deliveryPending || r.deliveryUncertain || r.deliveryTurnId || isUnknownSend(r.message)) return 'Check';
  const problem = plainProblem(r.kind, r.message, true, !!s.delegation);
  if (problem.action === 'Check connection') return 'Check';
  if (!problem.action) return 'Review';
  return r.retryTurnId || r.retryHelperTask ? 'Retry' : 'Resume';
}

export function WaitingRecovery({ client, item, onDone, onOpen }: {
  client: Client; item: Waiting; onDone: (said: string) => void; onOpen: (envId: string, s: Session) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const { envId, online, s } = item;
  const recovery = s.recovery;
  if (s.clone && needsCloneRetry(s)) return <>
    <CloneCard clone={s.clone} agent={s.engine} waiting={0} busy={busy} offline={!online} onRetry={async () => {
      if (busy || !online) return;
      setBusy(true);
      try {
        const result = await client.rpc(envId, 'session.recovery-action', { id: s.id, action: 'Retry', clone: s.clone, updatedAt: s.updatedAt }, 60_000);
        if (result.ok) onDone('Retry started');
        else setNotice('This failure changed. Check the latest update.');
      } catch (error) { setNotice(errorMessage(error)); }
      finally { setBusy(false); }
    }} />
    {notice && <p role="status">{notice}</p>}
  </>;
  if (!recovery) return <p className="island-q">{s.delegation?.summary || 'This failure has changed.'}</p>;
  const action = recoveryLabel(s);
  const signIn = async () => {
    setBusy(true); setNotice('');
    try { onOpen(envId, (await client.rpc<{ session: Session }>(envId, 'session.sign-in', { profileId: s.profileId }, 30_000)).session); }
    catch (error) { setNotice(errorMessage(error)); }
    finally { setBusy(false); }
  };
  const reconnect = plainProblem(recovery.kind, recovery.message, true, !!s.delegation).action === 'Check connection';
  const apply = async () => {
    if (busy || !online) return;
    setBusy(true); setNotice('');
    try {
      const result = await client.rpc(envId, 'session.recovery-action', { id: s.id, recovery, action });
      if (result.skipped) setNotice('This failure changed. Check the latest update.');
      else if (result.confirmed) onDone('Delivery confirmed');
      else if (result.ok) onDone(action === 'Check' ? 'Connected' : action === 'Retry' ? 'Retry started' : 'Resumed');
      else setNotice(reconnect ? 'The agent is still unreachable.' : 'Delivery is still unknown. Helm did not send another copy.');
    } catch (error) { setNotice(errorMessage(error)); }
    finally { setBusy(false); }
  };
  return <>
    <RecoveryCard recovery={recovery} account={s.profileId} machine={item.machine} folder={s.cwd} helper={!!s.delegation} autoResume={s.autoResumeLimited}
      numberedDelivery busy={busy} offline={!online} onSignIn={canSignIn(s) ? () => void signIn() : undefined} onRetry={action === 'Review' ? undefined : apply}
      compactAction={action === 'Check' ? reconnect ? 'Check connection' : 'Check status' : action} />
    {notice && <p className="island-q" role="status">{notice}</p>}
  </>;
}
