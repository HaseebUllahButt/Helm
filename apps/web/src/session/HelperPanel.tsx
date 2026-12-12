import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import type { Client, Environment, NativeAgent, Session } from '../client';
import { EngineMark } from '../EngineMark';
import { BackIcon, Icon } from '../Icon';
import { NativeAgentView } from './NativeAgentView';
import { SideDock, useWide } from './SideDock';
import { helperState, type TeamMember } from './TeamSummary';

type Tab = { key: string; title: string; engine: string; status: string; detail: string; preview?: string; expand: () => void; render: () => ReactNode };
type Selection = { keys: string[]; active: string };
const empty: Selection = { keys: [], active: '' };
const labels: Record<string, string> = {
  working: 'Working', starting: 'Starting', blocked: 'Needs you', waiting: 'Waiting', done: 'Finished',
  error: 'Failed', interrupted: 'Stopped', idle: 'Ready', offline: 'Offline',
};

function restore(key: string): Selection {
  try {
    const saved = JSON.parse(sessionStorage.getItem(key) || 'null');
    if (Array.isArray(saved?.keys) && saved.keys.every((id: unknown) => typeof id === 'string') &&
      typeof saved.active === 'string') return saved;
  } catch { /* Tabs still work without browser storage. */ }
  return empty;
}

type Options = {
  client: Client; env: Environment; parent: Session; canvasOpen: boolean;
  openMain?: (agent: NativeAgent) => void; showAgents: () => void;
  team?: TeamMember[]; machines?: Environment[];
  openChat?: (session: Session, machine?: string) => void;
  renderChat?: (session: Session, machine: Environment, close: () => void) => ReactNode;
};

// Store only identities in this window. Resolve them against the parent's
// own helpers each time. Only the selected chat subscribes to its log.
export function useHelperPanel({ client, env, parent, canvasOpen, openMain, showAgents, team, machines, openChat, renderChat }: Options) {
  const wide = useWide();
  const storageKey = 'helm.helper-tabs:' + JSON.stringify([env.id, parent.id]);
  const enabled = !!(openMain || openChat);
  const [selection, set] = useState(() => enabled ? restore(storageKey) : empty);
  const [opened, setOpened] = useState(wide && !canvasOpen && !!selection.active);
  const close = () => { set(empty); setOpened(false); };
  useEffect(() => { if (canvasOpen) setOpened(false); }, [canvasOpen]);
  useEffect(() => {
    if (!enabled) return;
    try {
      if (selection.keys.length) sessionStorage.setItem(storageKey, JSON.stringify({ keys: selection.keys, active: opened ? selection.active : '' }));
      else sessionStorage.removeItem(storageKey);
    }
    catch { /* Private mode. */ }
  }, [enabled, storageKey, selection, opened]);

  const select = (key: string) => {
    set(prev => ({ active: key, keys: prev.keys.includes(key) ? prev.keys : [...prev.keys, key] }));
    setOpened(true);
  };
  const available = new Map<string, Tab>();
  // Codex can replace a spawn card with a saved child. Keep the original
  // identifier for an open draft and for any outstanding delivery receipt.
  const nativeKey = (a: NativeAgent) => a.toolUseId && selection.keys.includes('native/' + a.toolUseId)
    ? 'native/' + a.toolUseId : 'native/' + a.id;
  const open = openMain && ((agent: NativeAgent, main = false) => {
    if (main || !wide || canvasOpen) openMain(agent);
    else select(nativeKey(agent));
  });
  if (openMain) for (const card of parent.nativeCards ?? []) {
    const key = nativeKey(card);
    const agent = key === 'native/' + card.id ? card : { ...card, id: card.toolUseId! };
    available.set(key, {
      key, title: card.title, preview: card.last, status: card.status, engine: card.engine ?? parent.engine,
      detail: [card.agentType || 'helper', card.model].filter(Boolean).join(' · '),
      expand: () => openMain(agent),
      render: () => <NativeAgentView key={key} client={client} env={env} parent={parent} agent={agent}
        liveStatus={card.status} embedded onBack={close} />,
    });
  }
  const chatKey = (id: string, machine = env.id) => JSON.stringify([machine, id]);
  if (openChat && renderChat) for (const { session, envId = env.id } of team ?? []) {
    const machine = envId === env.id ? env : machines?.find(m => m.id === envId);
    if (!machine || !session.driver || session.removed || session.archived) continue;
    const key = chatKey(session.id, envId);
    available.set(key, {
      key, title: session.title, preview: session.delegation?.summary, engine: session.engine, detail: [machine.name, session.model || session.engineModel].filter(Boolean).join(' · '),
      status: !machine.online || session.offline ? 'offline' : helperState(session),
      expand: () => openChat(session, envId),
      render: () => renderChat(session, machine, () => remove(key)),
    });
  }
  const openSession = openChat && ((session: Session, machine?: string, main = false) => {
    const key = chatKey(session.id, machine);
    if (main || !wide || canvasOpen || !available.has(key)) openChat(session, machine);
    else select(key);
  });
  const tabs = selection.keys.flatMap(key => available.get(key) ?? []);
  // Never switch the message target while a remote helper is reconnecting.
  const active = available.get(selection.active);
  const remove = (key: string) => {
    const index = tabs.findIndex(tab => tab.key === key);
    const next = active?.key !== key ? active : tabs[index + 1] ?? tabs[index - 1];
    set({ keys: selection.keys.filter(id => id !== key), active: next?.key ?? '' });
    if (!next) close();
  };
  const panel = opened && active && !canvasOpen && (
    <SideDock label="Helper" widthKey="helm.helper-width" className="helper-panel" escapeCloses onClose={close}>
      <HelperBar tabs={tabs} active={active} select={select} remove={remove} showAgents={showAgents} close={close} />
      {active.render()}
    </SideDock>
  );
  const activeId = panel ? parent.nativeCards?.find(a => nativeKey(a) === active.key)?.id : undefined;
  return { open, openSession, panel, activeId };
}

function HelperBar({ tabs, active, select, remove, showAgents, close }: {
  tabs: Tab[]; active: Tab; select: (key: string) => void; remove: (key: string) => void;
  showAgents: () => void; close: () => void;
}) {
  const bar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    bar.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [active.key, tabs.length]);
  const describe = (tab: Tab) => [labels[tab.status] ?? tab.status, tab.detail].filter(Boolean).join(' · ');
  return <div className="bar session-bar helper-bar">
    <button className="iconbtn back" aria-label="Back to agents" title="Show agents" onClick={showAgents}><BackIcon /></button>
    {tabs.length === 1 ? <div className="titles">
      <div className="crumb"><EngineMark engine={active.engine} /><h1 className="crumb-title" title={active.title}>{active.title}</h1></div>
      <span className="sub">{describe(active)}</span>
    </div> : <div className="helper-tabs" role="tablist" aria-label="Open helpers" ref={bar}
      onWheel={e => { if (!e.deltaX && !e.ctrlKey) e.currentTarget.scrollLeft += e.deltaY; }}>
      {tabs.map((tab, i) => <div className="helper-tab" key={tab.key} data-status={tab.status}
        onMouseDown={e => { if (e.button === 1) e.preventDefault(); }}
        onAuxClick={e => { if (e.button === 1) { e.preventDefault(); remove(tab.key); } }}>
        <button type="button" role="tab" aria-selected={tab === active} tabIndex={tab === active ? 0 : -1}
          title={[tab.title, describe(tab), tab.preview].filter(Boolean).join('\n')} aria-label={tab.title + ', ' + describe(tab)}
          onClick={e => { if (e.metaKey || e.ctrlKey) tab.expand(); else select(tab.key); }} onKeyDown={e => {
            const next = e.key === 'ArrowRight' ? (i + 1) % tabs.length : e.key === 'ArrowLeft' ? (i + tabs.length - 1) % tabs.length
              : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : -1;
            if (next >= 0) {
              e.preventDefault();
              select(tabs[next].key);
              bar.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
            } else if (e.key === 'Delete') { e.preventDefault(); remove(tab.key); }
          }}>
          <i /><span>{tab.title}</span>
        </button>
        <button type="button" className="tab-close" aria-label={'Close tab ' + tab.title} title="Close tab" onClick={() => remove(tab.key)}><Icon name="close" size={13} /></button>
      </div>)}
    </div>}
    <button className="iconbtn helper-expand" title="Open in main view" aria-label="Open in main view" onClick={active.expand}><Icon name="expand" /></button>
    <button className="iconbtn" title="Close helper panel" aria-label="Close helper panel" onClick={close}><Icon name="close" /></button>
  </div>;
}
