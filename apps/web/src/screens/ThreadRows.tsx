import { errorMessage } from '../errors';
import { useRowMenu } from '../useRowMenu';
import { memo, useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Confirm, TextPrompt } from '../Modal';
import { useNow, waitingSince } from '../useNow';
import { ThreadStatus, moodOf, useUnread } from '../threadStatus';
import { plainProblem } from '../session/problem';
import { EngineMark } from '../EngineMark';
import { Icon } from '../Icon';
import { chatFolder, type Session } from '../client';
import { needsCloneRetry, needsRecovery, shownTitle, unknownThread } from '../format';
import { engineOf } from '../engines';
import { fadeWhenCut } from '../fadeWhenCut';
import { warmChat } from '../session/useSessionLog';
import { deleteKey } from '../session/chatKeys';
import { ErrorBar } from '../ErrorBar';
import { recoveryLabel, useDismissFailure, type Dismissal } from '../WaitingRecovery';
import { waitingLine } from '../WaitingIsland';

/**
 * A section that can be put away, with what it holds counted on the header.
 *
 * Archived threads are the reason it exists. Filing one away should not mean
 * losing it: it belongs on the screen it came from, behind one tap, rather
 * than in front of the work that is still live. A search opens it, because a
 * thread you are looking for by name is a thread you want found whether or
 * not you remember archiving it - and it stays open afterwards if you closed
 * it yourself, which is the one case where guessing would be rude.
 */
export function Fold({ title, count, note, noteTone, hint, kind, shelf = false, peek, openWhen = false, defaultOpen = false, attention = false, remember, showEmpty = false, actions, command, children }: {
  title: string; count: number; openWhen?: boolean; children: ReactNode;
  /** A key pressed elsewhere: each new `n` opens (`to`), closes, or flips the fold. */
  command?: { n: number; to?: boolean };
  /** The sidebar's way: sentence case, quiet, and the count only once it is folded away. */
  shelf?: boolean;
  /** What stays on show when a shelf is folded - the chat you are in. */
  peek?: ReactNode;
  noteTone?: 'fresh';
  /** A project folder reads as a place, not as a category like "archived". */
  kind?: 'folder';
  /** A word beside the count - a machine name, the newest thread's age. */
  note?: string;
  /** Shown on hover over the name. */
  hint?: string;
  /** Groups that are the reason you opened the screen start open. */
  defaultOpen?: boolean;
  attention?: boolean;
  /** Keep the open state across visits, under this key. */
  remember?: string;
  showEmpty?: boolean;
  actions?: ReactNode;
}) {
  const [open, setOpenRaw] = useState(() => {
    if (remember) {
      try {
        const v = localStorage.getItem(`helm-fold:${remember}`);
        if (v !== null) return v === '1';
      } catch { /* storage denied: folds just forget */ }
    }
    return defaultOpen;
  });
  const setOpen = useCallback((v: boolean | ((p: boolean) => boolean)) => {
    setOpenRaw((prev) => {
      const next = typeof v === 'function' ? v(prev) : v;
      if (remember) {
        try { localStorage.setItem(`helm-fold:${remember}`, next ? '1' : '0'); } catch { /* full */ }
      }
      return next;
    });
  }, [remember]);
  useEffect(() => { if (openWhen) setOpen(true); }, [openWhen, setOpen]);
  // A fold that mounts again (Settled empties, then fills) skips old presses.
  const handled = useRef(command?.n ?? 0);
  useEffect(() => {
    if (!command || command.n === handled.current) return;
    handled.current = command.n;
    setOpen((v) => command.to ?? !v);
  }, [command, setOpen]);
  if (!count && !showEmpty) return null;
  return (
    <div className={`foldwrap${kind ? ` ${kind}` : ''}`}>
      <div className={`section fold${open ? ' open' : ''}${attention ? ' attention' : ''}${kind ? ` ${kind}` : ''}${shelf ? ' shelf' : ''}`}>
        <button
          className="fold-toggle" aria-expanded={open}
          onClick={() => setOpen((v) => !v)}
        >
          <span className="caret"><Icon name="forward" size={13} /></span>
          {kind === 'folder' && <Icon name="folder" size={15} className="foldicon" />}
          <span className="fold-title" title={hint}>{title}</span>
          {count > 0 && (!shelf || !open || attention) && <span className="count">{count}</span>}
          {note && <span className={`note-inline${noteTone ? ` ${noteTone}` : ''}`}>{note}</span>}
        </button>
        {actions && <span className="fold-actions">{actions}</span>}
      </div>
      {open ? children : peek}
    </div>
  );
}

export const SETTLED_FIRST = 10;

export const SETTLED_STEP = 25;

/** The first few rows, then "Show 25 more". The chat you are in is never left out. */
export function PagedRows<T extends { s: { id: string } }>({ items, isSelected, row, first, step }: {
  items: T[]; isSelected: (x: T) => boolean; row: (x: T) => ReactNode; first: number; step: number;
}) {
  const [limit, setLimit] = useState(first);
  const shown = items.filter((x, i) => i < limit || isSelected(x));
  const left = items.length - Math.min(limit, items.length);
  return (
    <>
      <div className="rows plain">{shown.map(row)}</div>
      {left > 0 && (
        <button type="button" className="shelf-more" onClick={() => setLimit((n) => n + step)}>
          Show {Math.min(step, left)} more
        </button>
      )}
    </>
  );
}

/** What the ⋯ on a chat row can do. */
export type RowActions = {
  onContinue?: () => void; onRename?: (title: string) => void; onPin?: () => void; onArchive?: () => void; onDelete?: () => void; onMove?: () => void;
  /** Pick another folder for the chat. */
  onFolder?: () => void;
  /** The chat's tabs in the browser: show, hold or close them. */
  onBrowserTabs?: () => void;
};

/**
 * The ⋯ on a thread row: continue, rename, pin, move, archive, delete. One component, so
 * the sidebar's rows and the machine screen's rows offer the same things.
 */
export function ThreadActions({ s, onContinue, onRename, onPin, onArchive, onDelete, onMove, onFolder, onBrowserTabs, ending: askedToEnd, setEnding: setAskedToEnd, extra = [], buttonClass = 'rowend' }: RowActions & {
  s: Session;
  /** The delete question, when the row asks it (its Delete key). */
  ending?: boolean; setEnding?: (on: boolean) => void;
  /** Items that come first, such as what a waiting chat needs. */
  extra?: { label: string; onClick: () => void; disabled?: boolean }[];
  buttonClass?: string;
}) {
  const eng = engineOf(s.engine);
  const adopted = s.adopted;
  const found = s.id.startsWith('found:');
  const [menu, setMenu] = useState(false);
  const place = useRowMenu(menu, useCallback(() => setMenu(false), []));
  const [naming, setNaming] = useState(false);
  const [endingHere, setEndingHere] = useState(false);
  const ending = askedToEnd ?? endingHere;
  const setEnding = setAskedToEnd ?? setEndingHere;
  return (
    <>
      <button
        className={buttonClass} title="Show chat actions" aria-label={`Show actions for ${s.title}`} aria-haspopup="menu" aria-expanded={menu}
        onClick={(e) => { e.stopPropagation(); setMenu((open) => !open); }}
      ><Icon name="more" size={16} /></button>
      {menu && (
        <div className="menu row-menu" ref={place} onClick={(e) => e.stopPropagation()}>
          {extra.map((item) => (
            <button key={item.label} disabled={item.disabled} onClick={() => { setMenu(false); item.onClick(); }}>{item.label}</button>
          ))}
          {extra.length > 0 && !!(onContinue || onRename || onPin || onMove || onBrowserTabs || onArchive || onDelete) && <hr className="menu-line" />}
          {onContinue && (
            <button onClick={() => { setMenu(false); onContinue(); }}>Continue in a new chat</button>
          )}
          {onRename && !adopted && (
            <button onClick={() => { setMenu(false); setNaming(true); }}>Rename chat</button>
          )}
          {onPin && (
            <button onClick={() => { setMenu(false); onPin(); }}>{s.pinnedAt ? 'Unpin chat' : 'Pin chat'}</button>
          )}
          {onMove && (
            <button onClick={() => { setMenu(false); onMove(); }}>Move to another machine</button>
          )}
          {onFolder && (
            <button onClick={() => { setMenu(false); onFolder(); }}>Change folder</button>
          )}
          {onBrowserTabs && (
            <button onClick={() => { setMenu(false); onBrowserTabs(); }}>Browser tabs</button>
          )}
          {onArchive && (
            <button onClick={() => { setMenu(false); onArchive(); }}>
              {s.archived ? 'Restore chat' : 'Archive chat'}
            </button>
          )}
          {onDelete && (
            <button className="destructive" onClick={() => { setMenu(false); setEnding(true); }}>
              {found ? 'Remove from Helm' : adopted ? 'Close this terminal' : 'Delete chat'}
            </button>
          )}
        </div>
      )}
      {naming && onRename && (
        <TextPrompt
          title="Name this chat" value={s.title}
          onCancel={() => setNaming(false)}
          onSubmit={(t) => { setNaming(false); if (t !== s.title) onRename(t); }}
        />
      )}
      {ending && onDelete && (
        <Confirm
          title={found ? `Remove "${s.title}"?` : adopted ? `Close "${s.title}"?` : `Delete "${s.title}"?`}
          // Three different things wear this one menu item, so each says
          // what it really does. helm never deletes a CLI's own history:
          // that conversation is the owner's, not our record.
          body={found
            ? `${eng.label} keeps the chat. Helm removes it from the list.`
            : adopted
              ? 'This closes the program in that terminal. Helm did not start it.'
              : 'This stops the agent. Helm permanently removes the chat.'}
          confirmLabel={found ? 'Remove' : adopted ? 'Close' : 'Delete'} danger enterConfirms
          onCancel={() => setEnding(false)}
          onConfirm={() => { setEnding(false); onDelete(); }}
        />
      )}
    </>
  );
}

const dirName = (p = '') => p.replace(/\/+$/, '').split('/').pop() || '~';

/** Where a thread runs, in a word: its folder, or "quick chat" when it has none. */
export const whereOf = (s: Session) => (s.quick ? 'sketch' : dirName(chatFolder(s)));

/** Keep the action and its context in one target. Opening the chat is optional. */
export function NeedCard({ s, machine, helperFailure, selected = false, onOpen, onPick, dismissal, onReview, actions }: {
  s: Session; machine: string; selected?: boolean; onOpen: () => void; onPick?: () => void;
  helperFailure?: boolean;
  dismissal?: Dismissal;
  /** Open the chat at the helper that failed or waits. */
  onReview?: () => void;
  actions?: RowActions;
}) {
  const clear = useDismissFailure(dismissal);
  const ask = s.status === 'blocked' ? s.ask : null;
  const problem = s.status !== 'blocked' && needsRecovery(s) && s.recovery
    ? plainProblem(s.recovery.kind, s.recovery.message, true, !!s.delegation) : null;
  const cloneError = s.status !== 'blocked' && needsCloneRetry(s) && s.clone
    ? errorMessage(s.clone.error, { fallback: 'Could not copy the project.' }) : '';
  const line = ask?.text || cloneError || (problem?.title === 'Task failed' ? problem.text : problem?.title)
    || (helperFailure && !ask ? s.delegation?.summary || 'Helper failed' : waitingLine(s));
  const failed = helperFailure ? 1 : s.team?.failed ?? 0;
  const failure = problem || cloneError || (!ask && !s.team?.blocked && failed);
  const action = !onPick ? 'Open' : failure ? recoveryLabel(s)
    : ask?.kind === 'question' ? (ask.multiSelect ? 'Choose' : 'Answer')
    : ask?.phone === 'ask' ? 'Answer' : 'Review';
  const icon = failure ? 'alert' : ask?.kind === 'command' ? 'terminal'
    : ask?.kind === 'edit' || ask?.kind === 'plan' ? ask.kind : 'ask';
  const extra = [
    ...(onPick ? [{ label: 'Open chat', onClick: onOpen }] : []),
    ...(failed && onReview ? [{ label: failed === 1 ? 'See why the helper failed' : 'See why the helpers failed', onClick: onReview }] : []),
    ...(s.team?.blocked && onReview ? [{ label: 'Answer the helper', onClick: onReview }] : []),
    ...(clear.label ? [{ label: clear.label, onClick: clear.dismiss, disabled: clear.busy }] : []),
  ];
  return (
    <div className={`need${failure ? ' need-recovery' : ''}${selected ? ' active' : ''}`}>
      <div className="need-row">
        <button className="need-main" onClick={onPick ?? onOpen} title={`${s.title} · ${machine}\n${line}`} aria-haspopup={onPick ? 'dialog' : undefined}>
          <Icon name={icon} size={17} />
          <span className="need-info">
            <span className="need-context">
              <span dir="auto" className="need-title">{s.title}</span>
              {s.delegation && <span className="need-helper">· Helper</span>}
              <span className="need-machine">· {machine}</span>
              {(s.pending ?? 0) > 1 && <span className="need-count">{s.pending}</span>}
            </span>
            <span className="need-what">{line}</span>
          </span>
          <span className="need-action">{action}</span>
        </button>
        {(actions || extra.length > 0) && <ThreadActions s={s} {...actions} extra={extra} buttonClass="need-more" />}
      </div>
      <ErrorBar text={clear.error} />
    </div>
  );
}

/**
 * Swipe a row to the left with a finger to archive the chat. The row follows
 * the finger. Past a third of its width the phone buzzes, and lifting the
 * finger archives; before that the row goes back. Undo shows after it.
 */
function useSwipeAway(run?: () => void) {
  const row = useRef<HTMLDivElement>(null);
  const press = useRef<{ id: number; x: number; y: number; on: boolean; armed: boolean }>();
  const swiped = useRef(false);
  const place = (x: number) => {
    row.current?.style.setProperty('--swipe', `${x}px`);
    row.current?.toggleAttribute('data-swipe', x < 0);
  };
  const end = (commit: boolean) => {
    const was = press.current;
    press.current = undefined;
    if (!was?.on) return;
    row.current?.removeAttribute('data-armed');
    place(0);
    if (commit && was.armed) run?.();
  };
  return !run ? { ref: row } : {
    ref: row,
    onPointerDown: (e: React.PointerEvent) => {
      swiped.current = false;
      if (e.pointerType === 'touch' && e.isPrimary) press.current = { id: e.pointerId, x: e.clientX, y: e.clientY, on: false, armed: false };
    },
    onPointerMove: (e: React.PointerEvent) => {
      const at = press.current;
      if (!at || at.id !== e.pointerId) return;
      const x = e.clientX - at.x, y = e.clientY - at.y;
      if (!at.on) {
        if (x > -12 || Math.abs(x) < Math.abs(y) * 1.5) return;
        at.on = swiped.current = true;
        row.current?.setPointerCapture(e.pointerId);
      }
      place(Math.min(0, x));
      const armed = -x > (row.current?.clientWidth ?? Infinity) / 3;
      if (armed === at.armed) return;
      at.armed = armed;
      row.current?.toggleAttribute('data-armed', armed);
      if (armed) try { navigator.vibrate?.(12); } catch { /* no buzz here */ }
    },
    onPointerUp: () => end(true),
    onPointerCancel: () => end(false),
    // The finger that swiped also ends in a tap on the row.
    onClickCapture: (e: React.MouseEvent) => { if (swiped.current) { swiped.current = false; e.preventDefault(); e.stopPropagation(); } },
  };
}

/**
 * A chat in the sidebar. A settled chat is one line: the agent, the title,
 * and one status at the right edge (its age, "new", or a word that says
 * more). A running chat has its status dot before the title, so the title
 * gets the whole line; the second line has the agent, folder, machine,
 * branch and its clock.
 */
export const HomeRow = memo(function HomeRow({ envId, s, machine, onOpen, note, selected = false, slim = false, actions }: {
  envId: string; s: Session; machine: string; onOpen: () => void; note?: string; selected?: boolean;
  /** One line: the title, its status and the agent. */
  slim?: boolean;
  /** Rename, archive, delete - the same ⋯ the machine screen's rows have. */
  actions?: RowActions;
}) {
  const eng = engineOf(s.engine);
  const mood = moodOf(s, useUnread(s));
  // The age is the only thing here that changes with time, and an age in
  // hours or days turns over far less often than one in minutes.
  const age = Date.now() - (s.updatedAt ?? 0);
  const now = useNow(age < 3_600_000 ? 15_000 : age < 86_400_000 ? 60_000 : 600_000, mood !== 'working' && mood !== 'needs' && mood !== 'failed' && !(note && slim));
  const name = shownTitle(s.title);
  const where = [whereOf(s), machine, s.branch, eng.label].filter(Boolean).join(' · ');
  // A word that says more than the age does takes its place.
  const chip = mood === 'working' || mood === 'needs' || mood === 'failed' ? null
    : s.recovery?.kind === 'interrupted' ? <span className="chip exited">stopped</span>
    : unknownThread(s) ? <StatusChip status="unknown" /> : null;
  const title = <span dir="auto" className={`tri-title${name.cut ? ' cut' : ''}`} ref={fadeWhenCut}>{name.text}</span>;
  const status = note && slim ? <span className="tstat quiet" data-mood="quiet">{note}</span> : chip ?? <ThreadStatus s={s} mood={mood} now={now} />;
  const mark = <EngineMark engine={eng.cls} className="tri-mark" />;
  const hover = useRef<ReturnType<typeof setTimeout>>();
  const cancelHover = () => clearTimeout(hover.current);
  useEffect(() => cancelHover, [envId, s.id]);
  // A row with focus takes the Delete key for its own chat, before the open chat can.
  const [ending, setEnding] = useState(false);
  const swipe = useSwipeAway(mood === 'working' || mood === 'needs' || s.archived ? undefined : actions?.onArchive);
  return (
    <div {...swipe} className={`row tall rowx tri-row mood-${mood}${slim ? ' slim' : ''}${selected ? ' active' : ''}`}>
      <button
        className={`rowmain thread-row tri${slim ? ' slim' : ''}${selected ? ' active' : ''}`} aria-current={selected ? 'page' : undefined} onClick={onOpen}
        onPointerEnter={e => {
          if (!selected && e.pointerType === 'mouse') hover.current = setTimeout(() => warmChat(envId, s), 150);
        }}
        onPointerLeave={cancelHover}
        onPointerDown={e => {
          cancelHover();
          if (selected) return;
          // A finger that starts to scroll also presses a row first. The
          // browser then cancels the press, before this short wait ends.
          if (e.pointerType === 'mouse') warmChat(envId, s);
          else hover.current = setTimeout(() => warmChat(envId, s), 60);
        }}
        onPointerCancel={cancelHover}
        onKeyDown={actions?.onDelete ? (e) => { if (deleteKey(e, e.currentTarget)) { e.preventDefault(); setEnding(true); } } : undefined}
        title={`${s.title}\n${where}`} data-where={where}
      >
        {slim ? <>{mark}{title}{status}</> : <>
          <span className="tri-top">{title}</span>
          <span className="tri-bot">
            {mark}
            <span className="tri-where">{[whereOf(s), machine].filter(Boolean).join(' · ')}</span>
            {note && <span className="tri-note">{note}</span>}
            <span className="tri-end">{status}<i className="tri-dot" /></span>
          </span>
        </>}
      </button>
      {actions && <ThreadActions s={s} {...actions} ending={ending} setEnding={setEnding} />}
    </div>
  );
});

export function StatusChip({ status, at }: { status: string; at?: number }) {
  // `at` is when the thread entered this status: "working" gains "14m",
  // which is the difference between a turn that just started and one that
  // has been chewing for a while. Under a minute it says nothing - the
  // word alone is already the whole story.
  const now = useNow();
  const ago = at ? waitingSince(at, now) : '';
  const age = ago && ago !== 'just now' ? ` ${ago}` : '';
  if (status === 'blocked') return <span className="chip blocked"><i />waiting{age}</span>;
  if (status === 'working') return <span className="chip working"><i />working{age}</span>;
  if (status === 'compacting') return <span className="chip working"><i />Summarizing chat</span>;
  if (status === 'starting') return <span className="chip working"><i />starting</span>;
  if (status === 'done') return <span className="chip done"><i />done</span>;
  if (status === 'exited') return <span className="chip exited">ended</span>;
  if (status === 'unknown') return <span className="chip exited" title="The machine cannot report if this agent is working.">Status unknown</span>;
  return null;
}
