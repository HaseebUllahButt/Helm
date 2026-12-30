import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { useEffect, useRef, useState } from 'react';
import type { Client, Environment, NativeAgent, NativeAgentDetail, Session } from '../client';
import { EngineMark } from '../EngineMark';
import { BackIcon } from '../Icon';
import { Confirm } from '../Modal';
import { useDraftStorage } from '../useDraftStorage';
import { UnsavedNote } from '../UnsavedNote';
import { clearDraftSend, draftSend, markDraftSend } from '../draftStore';
import { Composer } from './Composer';
import { Transcript } from './Transcript';
import { apply, emptyLog, type HelmEvent, type LogState } from './types';

const POLL_MS = 3000;
// After a message goes in, the parent passes it on and the helper wakes:
// keep looking that long even while its record still says finished.
const AFTER_SEND_MS = 90_000;

/**
 * One of the CLI's own subagents, opened like any chat: its whole
 * conversation, read from the record its CLI keeps. A message typed here
 * reaches the helper (Codex directly; the others through the chat that
 * started it, with their own tool for that), and it carries on with
 * everything it knew.
 */
export function NativeAgentView({ client, env, parent, agent, onBack }: {
  client: Client; env: Environment; parent: Session; agent: NativeAgent; onBack: () => void;
}) {
  const [log, setLog] = useState<LogState>(emptyLog);
  const [card, setCard] = useState<NativeAgent>(agent);
  const [more, setMore] = useState(false);
  const [error, setError] = useState('');
  const [loadError, setLoadError] = useState('');
  const draftKey = `native:${JSON.stringify([parent.id, agent.id])}`;
  const storage = useDraftStorage(env.id, draftKey);
  const [draft, setDraft] = useState(storage.initial);
  const revision = useRef(0);
  const words = useRef(draft);
  const mounted = useRef(false);
  const sendingRef = useRef(false);
  const editDraft = (text: string) => {
    revision.current += 1; words.current = text; setDraft(text);
    const saved = storage.save(text);
    if (saved) {
      try {
        for (const action of client.nativeMessageActions(env.id, parent.id, agent.id)) {
          if (action.confirmed) client.ackNativeMessage(action.actionId);
        }
      } catch (failure) { setError(errorMessage(failure)); }
    }
    return saved;
  };
  const [sending, setSending] = useState(false);
  const [sentAt, setSentAt] = useState(0);
  const [uncertain, setUncertain] = useState('');
  const [confirmClear, setConfirmClear] = useState(false);

  /** The message is still on its way: say so in grey. The buttons below check it. */
  const [checking, setChecking] = useState('');
  const fail = (failure: any) => {
    const waiting = ['delivery_pending', 'helper_delivery_uncertain', 'helper_delivery_unconfirmed'].includes(failure?.code);
    setChecking(waiting ? 'The helper has not confirmed your last message.' : '');
    setError(waiting ? '' : errorMessage(failure, { machine: env.name }));
    showUncertain();
  };

  const showUncertain = () => {
    try {
      setUncertain(client.nativeMessageActions(env.id, parent.id, agent.id).find(action => !action.confirmed)?.actionId ?? '');
    } catch { /* The delivery error already says storage is unavailable. */ }
  };

  const resumeSaved = async (action: { actionId: string; numbered?: boolean; params?: { data?: string } }, check: boolean, isCurrent: () => boolean) => {
    const savedRevision = revision.current;
    const result = await client.resumeNativeMessage(action, undefined, check);
    if (!isCurrent()) return;
    const owner = draftSend(env.id, draftKey);
    const unchanged = revision.current === savedRevision && result.actionId === action.actionId
      && (owner === action.actionId || !owner && action.numbered == null && words.current.trim() === action.params?.data);
    const cleared = unchanged ? editDraft('') : storage.isSaved();
    if (cleared) client.ackNativeMessage(result.actionId);
    setError(''); setChecking(''); setUncertain(''); setSentAt(Date.now());
  };

  useEffect(() => {
    mounted.current = true;
    let stopped = false;
    const recover = async () => {
      try {
        for (const action of client.nativeMessageActions(env.id, parent.id, agent.id)) {
          if (stopped) return;
          sendingRef.current = true; setSending(true); setChecking('Checking the previous message.');
          await resumeSaved(action, false, () => !stopped);
        }
      } catch (failure) { if (!stopped) fail(failure); }
      finally { if (!stopped) { sendingRef.current = false; setSending(false); } }
    };
    void recover();
    return () => { stopped = true; mounted.current = false; };
  }, [client, env.id, parent.id, agent.id]);

  const [historyLimit, setHistoryLimit] = useState(40);
  const [readingEarlier, setReadingEarlier] = useState(false);
  useEffect(() => {
    let stopped = false, timer: ReturnType<typeof setTimeout> | undefined, seen = '';
    const load = async () => {
      try {
        const r = await client.rpc<{ agent: NativeAgentDetail; events: HelmEvent[]; more?: boolean }>(
          env.id, 'session.native-agent', { id: parent.id, agentId: agent.id, full: true, limit: historyLimit }, 30_000);
        if (stopped) return;
        setLoadError('');
        setCard(r.agent);
        // Redrawn whole each time it moves: the record is the only one.
        const stamp = `${r.agent.status}:${r.agent.updatedAt}:${r.events.length}`;
        if (stamp !== seen) {
          seen = stamp;
          const next = emptyLog();
          for (const event of r.events) apply(next, event);
          next.loaded = true;
          setLog(next);
          setMore(!!r.more);
        }
        setReadingEarlier(false);
        if (r.agent.status === 'working' || r.agent.status === 'blocked' || Date.now() - sentAt < AFTER_SEND_MS) timer = setTimeout(load, POLL_MS);
      } catch (failure) {
        if (stopped) return;
        setLoadError(errorMessage(failure));
        setReadingEarlier(false);
        setLog((current) => current.loaded ? current : { ...current, loaded: true });
        timer = setTimeout(load, POLL_MS * 3);
      }
    };
    void load();
    return () => { stopped = true; clearTimeout(timer); };
  }, [client, env.id, parent.id, agent.id, sentAt, historyLimit]);

  const send = async () => {
    const text = draft.trim();
    if (!text || sendingRef.current) return;
    if (uncertain) { setError('Check the previous helper message first.'); return; }
    const sentRevision = revision.current;
    sendingRef.current = true;
    setSending(true); setError(''); setChecking('');
    try {
      let actionId: string | undefined;
      let marked = false;
      const savedId = draftSend(env.id, draftKey);
      const result = await client.rpc<{ actionId: string }>(env.id, 'session.native-message', { id: parent.id, agentId: agent.id, data: text,
        ...(savedId ? { actionId: savedId } : {}) }, 70_000, id => {
        actionId = id;
        if (revision.current === sentRevision && storage.isSaved()) {
          markDraftSend(env.id, draftKey, id);
          marked = true;
        }
      });
      if (!mounted.current) return;
      const unchanged = revision.current === sentRevision && (!actionId || result.actionId === actionId);
      let cleared = storage.isSaved();
      // Words that another tab now owns stay saved. All other sent words go, also from memory.
      if (unchanged && (!marked || draftSend(env.id, draftKey) === actionId)) cleared = editDraft('');
      if (cleared && result.actionId) client.ackNativeMessage(result.actionId);
      setUncertain('');
      setSentAt(Date.now());
    } catch (failure) {
      if (mounted.current) fail(failure);
    } finally { if (mounted.current) { sendingRef.current = false; setSending(false); } }
  };

  const checkAgain = async () => {
    if (sendingRef.current) return;
    sendingRef.current = true;
    setSending(true);
    try {
      const action = client.nativeMessageActions(env.id, parent.id, agent.id).find(item => item.actionId === uncertain);
      if (action) await resumeSaved(action, true, () => mounted.current);
      else showUncertain();
    } catch (failure) {
      if (mounted.current) fail(failure);
    } finally {
      if (mounted.current) { sendingRef.current = false; setSending(false); }
    }
  };

  const engine = card.engine ?? agent.engine ?? parent.engine;
  const working = card.status === 'working' || card.status === 'blocked';
  const state = { working: 'Working', blocked: 'Waiting for approval', done: 'Finished', error: 'Failed', interrupted: 'Stopped' }[card.status] ?? card.status;
  const canMessage = card.canMessage ?? agent.canMessage;

  return (
    <>
      <div className="bar session-bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        <div className="titles">
          <div className="crumb">
            <EngineMark engine={engine} />
            <h1 dir="auto" className="crumb-title" title={card.title}>{card.title}</h1>
          </div>
          <span className="sub">{[state, card.agentType || 'helper', card.model || 'Agent default'].join(' · ')}</span>
        </div>
      </div>
      <ErrorBar className="native-error" text={error} onClose={() => setError('')} />
      <ErrorBar calm className="native-error" text={checking} />
      <ErrorBar className="native-error" text={loadError} />
      {uncertain && !sending && <button className="ghost native-error" onClick={() => void checkAgain()}>Check again</button>}
      {uncertain && !sending && <button className="ghost native-error" onClick={() => setConfirmClear(true)}>Check the previous message</button>}
      <UnsavedNote className="native-error" words={storage.unsaved} />
      {confirmClear && <Confirm title="Clear the delivery check?"
        body="The previous message may already have reached the helper. Check the helper first. If you send it again, it may arrive twice."
        confirmLabel="I checked the helper" onCancel={() => setConfirmClear(false)} onConfirm={() => {
          try {
            if (draftSend(env.id, draftKey) === uncertain) clearDraftSend(env.id, draftKey);
            client.abandonNativeMessage(env.id, parent.id, agent.id, uncertain);
            setUncertain(''); setError(''); setConfirmClear(false);
          }
          catch (failure) { setError(errorMessage(failure)); setConfirmClear(false); }
        }} />}
      <Transcript
        turns={log.turns} status={working ? 'working' : 'idle'} loaded={log.loaded}
        earlier={more} loadingEarlier={readingEarlier} onEarlier={() => { setReadingEarlier(true); setHistoryLimit(n => n + 40); }}
        empty={working ? 'Waiting for the helper…' : 'This helper left no messages.'}
      />
      {canMessage ? (
        <Composer
          draft={draft} setDraft={editDraft} engine={engine} keys={false} canAttach={false} preparing={sending}
          onSend={() => void send()}
          statusLine={<span className="native-foot-line">{engine === 'codex'
            ? 'Send directly to this helper'
            : <>Sent through <b>{parent.title || 'the main chat'}</b></>}</span>}
        />
      ) : (
        <p className="native-foot" role="note">
          {card.fromLog || !parent.driver && !parent.nativeChat
            ? <>Started inside <b>{parent.title || 'its chat'}</b>. Message it from that chat.</>
            : <>This agent program cannot send messages to its helpers.</>}
        </p>
      )}
    </>
  );
}
