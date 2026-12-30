import { useEffect, useRef, useState } from 'react';
import type { Client, Session } from './client';
import { EngineMark } from './EngineMark';
import { engineOf } from './engines';
import { Icon } from './Icon';
import { ErrorBar } from './ErrorBar';
import { needsCloneRetry, needsRecovery, waitsForOwner } from './format';
import { WaitingRecovery, useDismissFailure, type Dismissal } from './WaitingRecovery';
import { WaitingHelpers } from './WaitingHelpers';
import { errorMessage } from './errors';
import { useFreshTapGuard } from './useFreshTapGuard';
import { plainProblem } from './session/problem';
import { deferredPanel } from './deferredScreen';
import type { Decision, Permission } from './session/types';
import { whereOf } from './screens/ThreadRows';
import { notificationContext } from '@helm/protocol/notifications';
import { PhoneSheet } from './session/PhoneSheet';
import { PHONE_WANTS } from './session/phoneShare';

const PermissionSheet = deferredPanel(() => import('./session/chatScreens').then(m => ({ default: m.PermissionSheet })));

/** "has a question", "wants to run a command" - what a waiting thread wants. */
export function askAction(ask: Session['ask']): string {
  if (ask?.phone) return PHONE_WANTS[ask.phone] ?? 'needs your phone';
  switch (ask?.kind) {
    case 'question': return 'has a question';
    case 'command': return 'wants to run a command';
    case 'edit': return 'wants to change a file';
    case 'plan': return 'has a plan';
    case 'tool': return 'needs your approval';
    default: return 'needs you';
  }
}

/** What a waiting chat wants, as a line of its own: "Wants to run a command". */
export function waitingLine(s: Session): string {
  if (waitsForOwner(s) && s.ask) { const a = askAction(s.ask); return a[0].toUpperCase() + a.slice(1); }
  if (needsCloneRetry(s)) return s.clone?.error || 'Could not copy the project.';
  if (s.team?.blocked) return `${s.team.blocked} ${s.team.blocked === 1 ? 'helper needs' : 'helpers need'} approval`;
  if (!waitsForOwner(s) && needsRecovery(s) && s.recovery) {
    const p = plainProblem(s.recovery.kind, s.recovery.message, true, !!s.delegation);
    return p.title === 'Task failed' ? p.text : p.title;
  }
  if (s.team?.failed) return `${s.team.failed} ${s.team.failed === 1 ? 'helper' : 'helpers'} failed`;
  return 'Needs you';
}

export interface Waiting { envId: string; machine: string; s: Session; online: boolean; current?: boolean; dismissal?: Dismissal }
/** A chat to show: `at` makes the same chat asked for twice a new request. */
export interface IslandCall { envId: string; id: string; at: number; requestKey?: string }

/** How long the box stays open by itself when a chat starts waiting. */
const PEEK_MS = 12000;
/** A machine that restarts is back within this time. Only then is it "offline". */
const RECONNECT_MS = 15000;
const FLASH_MS = 1100;

export function waitingKey({ envId, s }: Waiting) {
  return JSON.stringify([envId, s.id, waitsForOwner(s) ? ['ask', s.ask?.requestId, s.ask?.kind, s.ask?.text]
    : needsCloneRetry(s) ? ['clone', s.clone, s.updatedAt]
    : needsRecovery(s) && s.recovery ? ['failure', s.recovery.at, s.recovery.kind, s.recovery.message] : ['helpers']]);
}

/**
 * Every chat that waits on you, in one black box at the top of the screen.
 * Closed, it is a pill: the first chat and how many more wait. A chat that
 * just started waiting opens it for a while without taking the keyboard.
 * Opened by the owner, it dims the screen and takes the keys: Ctrl+Enter
 * says yes, Ctrl+1..9 (or Ctrl+Alt+1..9) picks an answer, Esc closes. An answer moves on to
 * the next waiting chat.
 */
export function WaitingIsland({ client, items, ping, pick, onOpen }: {
  client: Client; items: Waiting[];
  /** A chat that just started waiting. */
  ping: IslandCall | null;
  /** The owner chose a waiting chat somewhere else, such as the sidebar. */
  pick: IslandCall | null;
  onOpen: (envId: string, s: Session) => void;
}) {
  const [mode, setMode] = useState<'closed' | 'peek' | 'open'>('closed');
  const [target, setTarget] = useState<Waiting | null>(null);
  const selected = target ? waitingKey(target) : '';
  const [held, setHeld] = useState(false);
  const [flash, setFlash] = useState('');
  /** What the last answer did, beside the next request. */
  const [said, setSaid] = useState('');
  const [answered, setAnswered] = useState<Set<string>>(() => new Set());
  const box = useRef<HTMLDivElement>(null);
  const awaySince = useRef(new Map<string, number>());
  for (const { envId, online } of items) {
    if (online) awaySince.current.delete(envId);
    else if (!awaySince.current.has(envId)) awaySince.current.set(envId, Date.now());
  }
  const list = items.filter(w => (!w.current || (mode === 'open' && waitingKey(w) === selected)) && !answered.has(waitingKey(w)));
  // The list previews only the newest question in each chat. Keep the
  // previous form while both wait. Request checks its ID again before send.
  if (mode === 'open' && target?.s.ask?.requestId) {
    const latest = items.find(w => w.envId === target.envId && w.s.id === target.s.id);
    if (latest && (latest.s.pending ?? 0) > 1 && latest.s.ask?.requestId !== target.s.ask.requestId) {
      list.unshift({ ...target, online: latest.online });
    }
  }
  useEffect(() => {
    if (!answered.size) return;
    const remaining = new Set(items.map(waitingKey).filter(key => answered.has(key)));
    if (remaining.size !== answered.size) setAnswered(remaining);
  }, [items, answered]);
  const index = mode === 'closed' ? 0 : list.findIndex(w => waitingKey(w) === selected);
  const w = list[index] as Waiting | undefined;
  const s = w?.s;
  const shown = mode !== 'closed' && !flash;

  // New alerts must never replace a form under the owner's fingers.
  const select = (call: IslandCall, open: boolean) => {
    const item = items.find(w => w.envId === call.envId && w.s.id === call.id
      && (!call.requestKey || waitingKey(w) === call.requestKey));
    if (!item || (!open && item.current)) return;
    setTarget(item);
    setFlash('');
    setMode(open ? 'open' : 'peek');
  };
  useEffect(() => { if (ping && mode !== 'open' && !held && !flash) select(ping, false); }, [ping]);
  useEffect(() => { if (pick) select(pick, true); }, [pick]);
  useEffect(() => {
    if (mode !== 'peek' || held) return;
    const timer = setTimeout(() => setMode('closed'), PEEK_MS);
    return () => clearTimeout(timer);
  }, [mode, held, selected, ping]);
  useEffect(() => {
    if (!flash) return;
    const timer = setTimeout(() => setFlash(''), FLASH_MS);
    return () => clearTimeout(timer);
  }, [flash]);
  useEffect(() => {
    if (!said) return;
    const timer = setTimeout(() => setSaid(''), FLASH_MS);
    return () => clearTimeout(timer);
  }, [said, selected]);
  useEffect(() => {
    if (mode === 'open' && !flash && !box.current?.contains(document.activeElement)) box.current?.focus({ preventScroll: true });
  }, [mode, selected, flash]);

  const close = () => { setMode('closed'); setTarget(null); setHeld(false); };
  // A site check or a browser step ends in the browser, without a button here.
  useEffect(() => {
    if (shown && !w && ['browserCheck', 'browserStep'].includes(target?.s.ask?.phone ?? '')) {
      setFlash('The agent goes on');
      close();
    }
  }, [shown, w, target]);
  const open = () => { if (w) { setTarget(w); setMode('open'); } };
  const step = (by: number) => {
    const n = list[(index + by + list.length) % list.length];
    if (n) setTarget(n);
  };
  const goToChat = () => { if (w) { close(); onOpen(w.envId, w.s); } };
  const active = useRef('');
  active.current = shown ? selected : '';
  const moveOn = (words: string) => {
    if (!w || active.current !== selected) return;
    const next = list[index + 1] ?? list[index - 1];
    setAnswered(a => new Set(a).add(selected));
    // The next request comes at once. The note shares a line that is always there, so no button moves.
    if (next) { setTarget(next); setSaid(words); }
    else { setFlash(words); close(); }
  };

  // Ctrl+Tab and Alt+1..3 go to another chat (App), so the box gets out of the
  // way. The listener stays in place: App draws again before this one runs, and
  // a listener replaced by that draw would miss the key.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.metaKey || document.querySelector('[aria-modal="true"]:not(.island)')) return;
      if (e.ctrlKey ? !e.altKey && e.key === 'Tab' : e.altKey && !e.shiftKey && /^Digit[123]$/.test(e.code)) close();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useEffect(() => {
    if (mode !== 'open' || flash) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.defaultPrevented || e.repeat) return;
      if (document.querySelector('[aria-modal="true"]:not(.island)')) return;
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
      if (!(e.ctrlKey || e.metaKey) || e.getModifierState('AltGraph') || e.shiftKey) return;
      // A key sent on from a page in the chat (VisualReply) never approves.
      if ((e.target as HTMLElement)?.matches?.('input,textarea,select,[contenteditable],iframe')) return;
      // Use the visible buttons, including their edits and disabled state.
      const digit = /^Digit([1-9])$/.exec(e.code)?.[1];
      const button = digit ? box.current?.querySelectorAll<HTMLButtonElement>('.q-opt')[Number(digit) - 1]
        : e.key === 'Enter' ? box.current?.querySelector<HTMLButtonElement>('.sheet-actions .primary, .q-actions .primary') : null;
      if (button) { e.preventDefault(); e.stopPropagation(); button.click(); }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  });

  if (!w && !flash && mode !== 'open') return null;
  const eng = s ? engineOf(s.engine) : null;
  const want = s ? waitingLine(s) : '';
  const hold = { onPointerEnter: () => setHeld(true), onPointerLeave: () => setHeld(false), onFocus: () => setHeld(true), onBlur: () => setHeld(false) };

  return <>
    {mode === 'open' && !flash && <div className="island-shade" onClick={close} />}
    <div
      ref={box} tabIndex={shown ? -1 : 0}
      onKeyDown={e => { if (!shown && !flash && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open(); } }}
      onFocusCapture={() => { if (mode === 'peek') open(); }} {...hold}
      className={`island${shown ? ' open' : ''}${flash ? ' flash' : ''}`}
      aria-modal={mode === 'open' && !flash || undefined}
      role={shown ? 'dialog' : flash ? 'status' : 'button'} aria-label={s ? `${s.title}: ${want}` : flash}
      onClick={mode === 'open' || flash ? undefined : open}
    >
      {flash ? (
        <div className="island-flash"><span className="island-tick"><Icon name="check" size={13} /></span>{flash}</div>
      ) : !s || !eng || !w ? (
        <div className="island-pill"><span className="grow">This request changed or ended.</span>
          <button className="island-x" aria-label="Close" onClick={close}><Icon name="close" size={14} /></button>
        </div>
      ) : <>
        <div className="island-pill">
          <span className="island-logo"><EngineMark engine={eng.cls} /></span>
          {shown ? <button className="island-title island-chat" title={s.title} onClick={(e) => { e.stopPropagation(); goToChat(); }}>{notificationContext(s)}</button>
            : <b className="island-title">{s.ask?.text || want}</b>}
          {!shown && list.length > 1 && <span className="island-more">+{list.length - 1}</span>}
          {shown && list.length > 1 && <span className="island-nav">
            <button aria-label="Previous waiting chat" onClick={(e) => { e.stopPropagation(); step(-1); }}><Icon name="back" size={14} /></button>
            <span>{index + 1} of {list.length}</span>
            <button aria-label="Next waiting chat" onClick={(e) => { e.stopPropagation(); step(1); }}><Icon name="forward" size={14} /></button>
          </span>}
          {shown && <button className="island-x" aria-label="Close" onClick={(e) => { e.stopPropagation(); close(); }}><Icon name="close" size={14} /></button>}
        </div>
        {shown && <div className="island-body" key={selected}>
          <div className="island-where"><p role="status">{said ? <><Icon name="check" size={12} /> {said}</> : [eng.label, s.delegation && 'Helper', whereOf(s), w.machine].filter(Boolean).join(' · ')}</p>
            {/* The way to say something else instead of an answer here. */}
            <button className="island-go" onClick={(e) => { e.stopPropagation(); goToChat(); }}>Open chat<Icon name="forward" size={12} /></button></div>
          {w.online === false && <Away key={w.envId} machine={w.machine} since={awaySince.current.get(w.envId) ?? 0} />}
          {waitsForOwner(s)
            ? <Request client={client} item={w} onDone={moveOn} peek={mode === 'peek'} justAnswered={!!said} />
            : needsRecovery(s) || needsCloneRetry(s) ? <WaitingRecovery client={client} item={w} onDone={moveOn} onOpen={(env, chat) => { close(); onOpen(env, chat); }} />
            : <WaitingHelpers client={client} item={w} onOpen={(env, chat) => { close(); onOpen(env, chat); }} />}
          {w.dismissal && !waitsForOwner(s) && <div className="island-acts"><DismissFailure item={w} onDone={moveOn} /></div>}
        </div>}
      </>}
    </div>
  </>;
}

/** Every update restarts Helm, so a short gap is a reconnect, not a fault. */
function Away({ machine, since }: { machine: string; since: number }) {
  const [gone, setGone] = useState(() => Date.now() - since >= RECONNECT_MS);
  useEffect(() => {
    if (gone) return;
    const timer = setTimeout(() => setGone(true), Math.max(0, since + RECONNECT_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [gone, since]);
  return gone ? <p role="alert">{machine} is offline.</p> : <p className="island-away" role="status">Connecting to {machine}…</p>;
}

function DismissFailure({ item, onDone }: { item: Waiting; onDone: (said: string) => void }) {
  const clear = useDismissFailure(item.dismissal, onDone);
  return <>
    <button disabled={!item.online || clear.busy} onClick={clear.dismiss}>{clear.label}</button>
    <ErrorBar text={clear.error} />
  </>;
}

/** Keep the card mounted across unrelated list updates and reconnects. */
function Request({ client, item, onDone, peek, justAnswered }: {
  client: Client; item: Waiting; onDone: (said: string) => void; peek: boolean;
  /** It took the place of a request the owner answered just now. */
  justAnswered: boolean;
}) {
  const { envId, s, online } = item;
  const id = s.id;
  const requestId = s.ask?.requestId;
  const [perm, setPerm] = useState<Permission>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reload, setReload] = useState(0);
  const live = useRef(false);
  const guardTap = useFreshTapGuard(!!perm, justAnswered);
  const read = async () => {
    if (!requestId) throw new Error('Open the chat to check this request.');
    const r = await client.rpc<{ pending: Permission[] }>(envId, 'session.events', { id, tail: 1 });
    const p = r.pending?.find(x => x.requestId === requestId);
    if (!p || p.kind !== s.ask?.kind) throw new Error('This request changed or ended.');
    if (p.kind === 'question' && !p.phone && !p.questions?.length) throw new Error('Open the chat to see this question.');
    return p;
  };
  useEffect(() => {
    if (online === false) return;
    live.current = true;
    let cancelled = false;
    if (!perm) {
      setError('');
      read().then(p => { if (!cancelled) setPerm(p); }, e => { if (!cancelled) setError(errorMessage(e)); });
    }
    return () => { cancelled = true; live.current = false; };
  }, [online, reload]);

  const check = async () => {
    const current = await read();
    if (!live.current || JSON.stringify(current) !== JSON.stringify(perm)) throw new Error('This request changed. Close it and check again.');
  };
  const answer = async (decision: Decision) => {
    if (!perm || !live.current || busy) return;
    setBusy(true); setError('');
    try {
      await check();
      await client.rpc(envId, 'session.answer', { id, requestId, decision });
      const q = perm.questions?.length === 1 ? perm.questions[0] : null;
      onDone(q && !q.secret && !q.multiSelect ? 'Answered: ' + decision.answers?.[q.question]
        : decision.answers ? 'Answered' : decision.option === 'deny' ? 'Declined' : 'Allowed');
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const savePassword = async (password: string) => {
    await check();
    return client.rpc(envId, 'sudo.setup', { do: 'save', password }, 30_000);
  };

  return <>
    {!perm ? <p className="island-q">{s.ask?.text || waitingLine(s)}</p>
      : peek && perm.passwordNeeded ? <p className="island-q">{perm.title}</p>
      : <fieldset disabled={online === false} onClickCapture={guardTap}>
        {perm.phone ? <PhoneSheet permission={perm} variant="island" envId={envId} onSent={onDone} check={check} />
          : <PermissionSheet permission={perm} variant="island" busy={busy || online === false} savePassword={savePassword} onAnswer={answer} />}
      </fieldset>}
    {error && <p className="error" role="alert">{error}</p>}
    {!perm && error && online !== false && requestId && <button className="ghost" onClick={() => setReload(n => n + 1)}>Check again</button>}
  </>;
}
