import { useEffect, useRef, useState } from 'react';
import type { Client } from '../client';
import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';

/** A send is quiet this long before the chat says it is still on its way. */
export const SEND_NOTE_AFTER_MS = 3000;
/** A round trip this slow makes the note say the link is slow. */
export const SLOW_LINK_MS = 1500;
/** While a message waits, try again this often. The receiver drops repeats. */
const RESEND_EVERY_MS = 15_000;

/**
 * Messages and answers this device sent that the machine has not confirmed.
 *
 * Each unconfirmed message shows its own words and a short note after a few
 * seconds, so a slow link looks slow, not lost (owner, 2026-11-18: four first
 * messages to the laptop waited minutes behind a slow hub with nothing on
 * screen). A failed one keeps its words with Retry and Dismiss.
 */
export function DeliveryStatus({ client, env, id, machine, numbered = false }: { client: Client; env: string; id: string; machine?: string; numbered?: boolean }) {
  const [pending, setPending] = useState<any[]>([]);
  const [failures, setFailures] = useState<any[]>([]);
  const [problem, setProblem] = useState('');
  const [damaged, setDamaged] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const [slow, setSlow] = useState(false);
  const retry = useRef((_check?: boolean) => {});
  const [retrying, setRetrying] = useState(false);
  const [lastCheck, setLastCheck] = useState(0);
  const [resending, setResending] = useState<Set<string>>(() => new Set());
  useEffect(() => {
    let mounted = true;
    let running = false;
    const refresh = () => {
      setPending(client.pendingActions().filter(item => item.env === env && item.params.id === id));
      setFailures((client.failedActions?.() ?? []).filter(item => item.env === env && item.params.id === id));
      setDamaged(client.damagedDeliveries?.() ?? 0);
    };
    const resume = (check = false) => {
      if (running) return;
      refresh();
      running = true;
      setRetrying(true);
      // Keep the original action number. A lost reply must not send twice.
      Promise.resolve().then(() => client.resumeActions(env, id, check)).catch(() => {}).finally(() => {
        running = false;
        if (mounted) { setRetrying(false); setLastCheck(Date.now()); refresh(); }
      });
    };
    retry.current = resume;
    const off = client.on((machineId, kind, payload) => {
      if (machineId === env && kind === 'delivery') refresh();
      if (machineId === env && kind === 'latency') setSlow((payload?.ms ?? 0) >= SLOW_LINK_MS);
      if ((kind === 'connection' && payload?.online)
        || (machineId === env && ((kind === 'presence' && payload?.online)
          || (kind === 'transport' && payload?.direct)))) resume();
    });
    const visible = () => { if (!document.hidden) resume(); };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('online', visible);
    resume();
    return () => {
      mounted = false;
      retry.current = () => {};
      off();
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('online', visible);
    };
  }, [client, env, id]);

  const waiting = pending.length > 0;
  // While something waits: tick for the 3 s note, measure the link, and
  // keep trying. A check that ran out of time must not leave it parked.
  useEffect(() => {
    if (!waiting) { setSlow(false); return; }
    const unwatch = client.watchLatency?.(env);
    const latency = client.latency?.(env);
    if (typeof latency === 'number') setSlow(latency >= SLOW_LINK_MS);
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const again = setInterval(() => { if (!document.hidden) retry.current(); }, RESEND_EVERY_MS);
    return () => { clearInterval(tick); clearInterval(again); unwatch?.(); };
  }, [client, env, waiting]);

  const name = machine || 'the machine';
  const quiet = (action: any) => now - (typeof action.savedAt === 'number' ? action.savedAt : 0) >= SEND_NOTE_AFTER_MS;
  const messages = pending.filter(action => action.method === 'session.deliver' && typeof action.params.data === 'string');
  const others = pending.filter(action => !messages.includes(action));
  const note = slow ? `${machine ? `${machine}'s` : 'The'} link is slow. Your message waits to send.` : `Sending to ${name}…`;
  const sentPart = (action: any) => client.uploadedPart?.(action.legacyRetryId ?? action.actionId);
  const checked = (numbered || pending.some(action => action.delivery) || failures.some(action => action.delivery)) && lastCheck
    ? `Last check ${new Date(lastCheck).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', second: '2-digit' })}` : '';
  const retryFailed = (action: any) => {
    setResending(current => new Set(current).add(action.actionId));
    // The failed words may also be back in the box. Clear them there, so one
    // tap does not become two sends.
    window.dispatchEvent(new CustomEvent('helm:retried-send', { detail: { env, id, messageId: action.actionId } }));
    Promise.resolve().then(() => client.retryFailedAction(action.actionId))
      .catch((failure) => setProblem(errorMessage(failure, { machine })))
      .finally(() => setResending(current => { const next = new Set(current); next.delete(action.actionId); return next; }));
  };
  return <>
    {messages.filter(quiet).map(action => <div key={action.actionId} className="thread-recovery sending-message" role="status">
      <div>
        <p className="failed-send-text">{action.params.data}</p>
        {action.params.attachments?.length > 0 && <p>{action.params.attachments.length === 1 ? '1 attached file' : `${action.params.attachments.length} attached files`}</p>}
        <p className="sending-note"><span className="sending-dot" aria-hidden="true" />{
          action.delivery?.reason || (action.delivery?.state === 'sent' ? 'The agent has not confirmed this message.'
            : action.delivery?.state === 'queued' ? 'Waiting for the agent.'
            : sentPart(action) !== undefined ? `Sending to ${name}… ${Math.floor(sentPart(action)! * 100)}%` : note)
        }</p>
        {checked && <p>{checked}</p>}
      </div>
      <button disabled={retrying} onClick={() => retry.current(true)}>Check again</button>
    </div>)}
    {others.length > 0 && <div className="thread-recovery" role="status">
      <span>{others.some(action => action.method === 'session.answer-deliver') ? `Sending your answer to ${name}…` : 'Checking delivery…'}{checked && <small> · {checked}</small>}</span>
      <button disabled={retrying} onClick={() => retry.current(true)}>Check again</button>
    </div>}
    <ErrorBar className="floating" text={problem} onClose={() => setProblem('')} />
    <ErrorBar className="floating" text={damaged ? `Helm cannot read ${damaged === 1 ? 'an unsent message' : `${damaged} unsent messages`} on this device. Check your last chats before you send again.` : ''}
      action={{ label: 'Remove', run: () => { client.removeDamagedDeliveries(); setDamaged(0); } }} />
    {failures.map(action => <div key={action.actionId} className="thread-recovery failed-delivery" role="alert">
      <div>
        <strong>{action.method === 'session.deliver' ? 'Send failed' : 'Answer failed'}</strong>
        {action.params.data && <p className="failed-send-text">{action.params.data}</p>}
        {action.params.attachments?.map((file: any, index: number) => <p key={index}>{file.filename}</p>)}
        <p>{errorMessage(action.failure, { machine })}</p>
      </div>
      <span className="failed-send-actions">
        {action.method === 'session.deliver' && typeof action.params.data === 'string' && action.failure.safeToRetry !== false
          && <button disabled={resending.has(action.actionId)} onClick={() => retryFailed(action)}>{resending.has(action.actionId) ? 'Sending…' : action.failure.code === 'delivery_not_found' ? 'Send' : 'Retry'}</button>}
        <button disabled={resending.has(action.actionId)} onClick={() => client.dismissFailedAction(action.actionId)}>Dismiss</button>
      </span>
    </div>)}
  </>;
}
