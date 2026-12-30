import { CodexLogin } from '../CodexLogin';
import type { LoginChoice } from '../accountsCache';
import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { accountsFrom, loadPrefs, recentFolders, rememberFolder, savePrefs, type Account, type PickerPrefs } from '../accounts';
import { watchAccounts } from '../accountsCache';
import { type Client, type Environment, type ModelList, type Session } from '../client';
import { EngineMark } from '../EngineMark';
import { engineOf } from '../engines';
import { BackIcon, Icon } from '../Icon';
import { loadModels, saveModels } from '../modelCache';
import { followModelRefresh } from '../modelRefresh';
import { ChoiceSheet, Controls, trayPrefs, type Kind } from '../session/Controls';
import type { StartInfo } from '../startingChats';
import { useDraftStorage } from '../useDraftStorage';
import { ErrorBar } from '../ErrorBar';
import { errorMessage } from '../errors';
import { UnsavedNote } from '../UnsavedNote';
import { ago } from './common';
import { useAccountLimits } from '../AccountLimits';
import { balanced } from '../balancer';
import { loadPhrase, useMachineStats } from '../machineStats';
import { MachineWakeRow } from '../MachineWakeRow';
import { whenPhrase } from '../session/limits';

/** The Helm brain's row on Home, under the machines. */
export interface HomeBrain {
  /** "VM · Codex". */
  where: string;
  engine: string;
  /** "needs you", "working" or "opening": a word only for news. */
  news?: string;
  /** It is opening. */
  disabled?: boolean;
  onOpen: () => void;
}

export interface HomeMachine {
  env: Environment;
  running: number;
  waiting: number;
}

const PICKED = 'helm:home-machine';
const savedPick = () => { try { return localStorage.getItem(PICKED); } catch { return null; } };

/** Where the phone's New chat screen starts. `folder` is '' for a chat with no folder. */
export interface StartPlace { envId?: string; folder?: string }
const DOT = 'dot:';
const leaf = (path: string) => path.replace(/\/+$/, '').split('/').pop() || path;

type Picks = { model?: string; effort?: string; mode?: string; speed?: string };

/**
 * Home on a wide screen, where the logo leads. The box starts a quick chat
 * at once, with the same chips as the message box: machine, agent, model,
 * thinking, permissions. Under it, one row per machine opens that machine.
 * Waiting chats also appear here so the owner can answer without leaving Home.
 */
export function Home({ client, machines, needs, brain, near, place, last, onOtherFolder, onFolder, onDot, onOpenMachine, onDashboard, onStart, onBack }: {
  onBack?: () => void;
  /** Set on a phone, where this screen is New chat: it also offers the folder. */
  place?: StartPlace;
  /** The folder of the last chat, on its machine. */
  last?: { envId: string; folder: string } | null;
  /** Look for a folder that is not in the short list. */
  onOtherFolder?: (envId: string) => void;
  onFolder?: (envId: string, folder: string) => void;
  onDot?: () => void;
  client: Client;
  machines: HomeMachine[];
  needs?: ReactNode;
  /** Nothing until the owner sets it up. */
  brain?: HomeBrain;
  /** The machine open before Home: the box starts there. */
  near: string | null;
  onOpenMachine: (envId: string) => void;
  onDashboard: () => void;
  /** The chat opens now; `message` is sent once its agent is up. */
  onStart: (info: StartInfo, run: () => Promise<Session>, message: string) => void;
}) {
  const envs = machines.map((m) => m.env);
  const online = envs.filter((env) => env.online);
  const [picked, setPicked] = useState<string | null>(() => (place ? place.envId ?? last?.envId : null) ?? near ?? savedPick());
  const machine = online.find((e) => e.id === picked) ?? online.find((e) => e.id === savedPick()) ?? online[0] ?? null;
  const [logins, setLogins] = useState<LoginChoice[]>([]);
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [picker, setPicker] = useState<(PickerPrefs & { onMachine: boolean }) | null>(null);
  const [account, setAccount] = useState('');
  const [catalog, setCatalog] = useState<ModelList | null>(null);
  const [picks, setPicks] = useState<Picks>({});
  const [sheet, setSheet] = useState<'machine' | 'agent' | 'folder' | null>(null);
  // The folder of the last chat on this machine, unless one was picked here.
  const [chosen, setChosen] = useState<StartPlace | null>(place?.folder !== undefined ? place : null);
  useEffect(() => { if (place?.folder !== undefined) { setChosen(place); if (place.envId) setPicked(place.envId); } }, [place]);
  const folder = !place || !machine ? '' : chosen && (!chosen.envId || chosen.envId === machine.id) ? chosen.folder ?? ''
    : last?.envId === machine.id ? last.folder : recentFolders(machine.id)[0] ?? '';
  // The words outlive this screen, like a chat's.
  const storage = useDraftStorage('home', 'new-chat');
  const [text, setTextNow] = useState(storage.initial);
  const setText = (next: string) => { setTextNow(next); storage.save(next); };
  const [error, setError] = useState('');
  const box = useRef<HTMLTextAreaElement>(null);

  // The machine's agents: what this device remembers first, then its answer.
  useEffect(() => {
    setLogins([]); setAccounts(null); setPicker(null); setAccount('');
    if (!machine) return;
    let stale = false;
    const stop = watchAccounts(client, machine.id, (r) => {
      if (stale) return;
      const local = loadPrefs()[machine.id];
      setPicker({ ...(r.picker ?? { hidden: local?.hidden ?? [], last: local?.account ?? null }), onMachine: !!r.picker });
      setLogins(r.codexSignIns ?? []);
      setAccounts(accountsFrom(r.profiles));
    }, (message) => { if (!stale) { setAccounts((now) => now ?? []); setError(message); } });
    return () => { stale = true; stop(); };
  }, [client, machine?.id]);
  const shown = (accounts ?? []).filter((a) => !picker?.hidden.includes(a.key));
  // The one picked here wins. Otherwise the machine's default, else the last
  // one used - unless it is out of limit and another account of the same
  // tool has limit left (the limit balancer).
  const hand = shown.find((a) => a.key === account) ?? null;
  const usual = shown.find((a) => a.key === picker?.agent) ?? shown.find((a) => a.key === picker?.last) ?? shown[0] ?? null;
  const limits = useAccountLimits(client, machine ? [machine] : []);
  const moved = !hand && usual ? balanced(shown, usual, machine ? limits.reports[machine.id]?.accounts : [], limits.now) : null;
  const agent = hand ?? moved?.account ?? usual;
  const loads = useMachineStats(client, envs, 15_000);

  // The agent's models, thinking levels and permissions, as a chat asks for them.
  useEffect(() => {
    setCatalog(null); setPicks({});
    if (!machine || !agent) return;
    let stale = false;
    const env = machine.id, profileId = agent.profile.id;
    loadModels(env, profileId).then((cached) => { if (!stale && cached) setCatalog((now) => now ?? cached); });
    const refresh = followModelRefresh(
      (settled) => client.rpc<ModelList>(env, 'model.list', { profileId, ...(settled ? { settled } : {}) }, 30_000),
      (list) => {
        if (stale || !Array.isArray(list?.models)) return;
        setCatalog(list); void saveModels(env, profileId, list);
      },
      () => { /* the remembered list stays */ },
    );
    return () => { stale = true; refresh.stop(); };
  }, [client, machine?.id, agent?.profile.id]);

  // What a new chat on this account starts with, unless picked here.
  const now: Picks = {
    model: (catalog ? catalog.prefs?.default : agent?.prefs?.default) || undefined,
    effort: agent?.defaults?.effort || undefined,
    mode: agent?.defaults?.mode && agent.defaults.mode !== 'plan' ? agent.defaults.mode : undefined,
    speed: agent?.defaults?.speed || undefined,
    ...picks,
  };
  const draft = { engine: agent?.engine ?? '', profileId: agent?.profile.id, ...now } as Session;
  const pick = (kind: Kind, id: string) => {
    if (kind === 'model') {
      // A thinking level the new model does not offer is not kept.
      const levels = catalog?.effortsByModel?.[id] ?? catalog?.efforts ?? [];
      setPicks((p) => ({ ...p, model: id, ...(now.effort && !levels.includes(now.effort) ? { effort: '' } : {}) }));
    } else setPicks((p) => ({ ...p, [kind]: id }));
    box.current?.focus();
  };
  const prefs = trayPrefs({
    client, env: machine?.id ?? '', engine: agent?.engine ?? '', profileId: agent?.profile.id ?? null,
    options: catalog, setOptions: (update) => setCatalog((list) => update(list)), setError,
  });
  const controls = Controls({ options: catalog, session: draft, onPick: pick, ...prefs });

  const start = () => {
    if (!machine || !agent) return;
    if (picker?.onMachine) client.rpc(machine.id, 'picker.prefs', { last: agent.key }, 15_000).catch(() => { /* only a default */ });
    else {
      const local = loadPrefs();
      savePrefs({ ...local, [machine.id]: { ...local[machine.id], account: agent.key } });
    }
    const env = machine.id;
    const params = {
      ...(folder ? { cwd: folder } : { quick: true }), profileId: agent.profile.id,
      model: picks.model || undefined, effort: now.effort || undefined,
      mode: now.mode && now.mode !== 'plan' ? now.mode : undefined, speed: now.speed || undefined,
    };
    if (folder) { rememberFolder(env, folder); onFolder?.(env, folder); }
    try { onStart(
      { startParams: params, envId: env, machine: machine.name, title: folder ? leaf(folder) : 'Sketch', folder: folder || null, account: agent.account, profileId: agent.profile.id, engine: agent.engine, agent: engineOf(agent.engine).label },
      () => client.rpc<{ session: Session }>(env, 'session.start', params, 70_000).then((r) => r.session),
      text.trim(),
    ); setText(''); } catch (e) { setError(errorMessage(e, { machine: machine.name })); }
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) { e.preventDefault(); start(); }
  };
  const open = (which: 'machine' | 'agent' | 'folder') => { controls.close(); setSheet((s) => s === which ? null : which); };

  const running = machines.reduce((n, m) => n + m.running, 0);
  const waiting = machines.reduce((n, m) => n + m.waiting, 0);
  const ready = !!machine && !!agent;
  // "Claude", or "Claude · work" when the agent has more than its default login.
  // Two accounts with the same name also show the alias that starts each.
  const agentName = (a: Account) => {
    const twin = shown.some((b) => b !== a && b.engine === a.engine && b.account === a.account);
    const name = a.account === 'default' ? engineOf(a.engine).label : `${engineOf(a.engine).label} · ${a.account}`;
    return twin ? `${name} (${a.profile.id})` : name;
  };

  return (
    <>
    {onBack && <div className="bar">
      <button type="button" className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
      <div className="titles"><h1>New chat</h1></div>
    </div>}
    <div className="scroll"><div className="pad column home">
      <div className="home-hero">
        <h2 className="home-title">What should we build?</h2>
        <p className={`home-state${online.length ? '' : ' down'}`}>
          <i className={`mdot ${online.length ? 'on' : 'off'}`} />
          {online.length} of {machines.length} {machines.length === 1 ? 'machine' : 'machines'} online
          {running > 0 && ` · ${running} running`}
          {waiting > 0 && <span className="attention">&nbsp;· {waiting} {waiting === 1 ? 'needs' : 'need'} you</span>}
        </p>
      </div>

      <div className="home-ask-wrap">
        {sheet === 'machine' && machine ? (
          <ChoiceSheet
            title="Machine" current={machine.id}
            choices={[...online.map((e) => ({ id: e.id, label: e.name, icon: <Icon name="machine" size={14} /> })),
              ...(place && onDot ? [{ id: DOT, label: 'Dot', hint: 'Message your Dot', icon: <Icon name="chat" size={14} /> }] : [])]}
            onPick={(id) => {
              if (id === DOT) { onDot?.(); return; }
              setPicked(id); setSheet(null); setError('');
              try { localStorage.setItem(PICKED, id); } catch { /* this visit only */ }
              box.current?.focus();
            }}
            onClose={() => setSheet(null)}
          />
        ) : sheet === 'agent' && agent && machine ? (
          <ChoiceSheet
            title={`Agent on ${machine.name}`} current={agent.key}
            choices={shown.map((a) => ({ id: a.key, label: engineOf(a.engine).label, hint: a.account, icon: <EngineMark engine={engineOf(a.engine).cls} /> }))}
            onPick={(id) => { setAccount(id); setSheet(null); box.current?.focus(); }}
            onClose={() => setSheet(null)}
          />
        ) : sheet === 'folder' && machine ? (
          <ChoiceSheet
            title={`Folder on ${machine.name}`} current={folder}
            choices={[{ id: '', label: 'No folder', hint: 'A sketch', icon: <Icon name="chat" size={14} /> },
              ...[...new Set([folder, last?.envId === machine.id ? last.folder : '', ...recentFolders(machine.id)])].filter(Boolean)
                .map((path) => ({ id: path, label: leaf(path), hint: path, icon: <Icon name="folder" size={14} /> }))]}
            onPick={(path) => { setChosen({ envId: machine.id, folder: path }); setSheet(null); box.current?.focus(); }}
            onClose={() => setSheet(null)}
            footer={onOtherFolder && <button type="button" className="linkish home-other" onClick={() => { setSheet(null); onOtherFolder(machine.id); }}>Other folder…</button>}
          />
        ) : controls.sheet}
        <form className="home-ask" onSubmit={(e) => { e.preventDefault(); start(); }}>
          <textarea
            data-saved="" ref={box} rows={2} value={text} autoFocus
            placeholder={machine ? place ? 'Ask anything…' : 'Name a project or describe the work…' : 'No machine is online.'} aria-label="Ask anything"
            disabled={!machine} onChange={(e) => setText(e.target.value)} onKeyDown={onKey}
          />
          <div className="home-ask-bar">
            <span className="chips home-chips">
              <button type="button" className={`chip-pick${sheet === 'machine' ? ' on' : ''}`} disabled={!machine}
                aria-label={`Machine: ${machine?.name ?? 'none online'}`} title="Pick the machine" onClick={() => open('machine')}>
                <i className="cg"><Icon name="machine" size={13} /></i>
                <span className="chip-label">{machine?.name ?? 'No machine'}</span>
              </button>
              {place && <button type="button" className={`chip-pick${sheet === 'folder' ? ' on' : ''}`} disabled={!machine}
                aria-label={`Folder: ${folder || 'none'}`} title="Pick the folder" onClick={() => open('folder')}>
                <i className="cg"><Icon name="folder" size={13} /></i>
                <span className="chip-label">{folder ? leaf(folder) : 'No folder'}</span>
              </button>}
              <button type="button" className={`chip-pick account${sheet === 'agent' ? ' on' : ''}`} disabled={!machine || !shown.length}
                aria-label={`Agent: ${agent ? agentName(agent) : accounts ? 'none' : 'finding agents'}`} title="Pick the agent" onClick={() => open('agent')}>
                {agent && <EngineMark engine={engineOf(agent.engine).cls} />}
                <span className="chip-label">{agent ? agentName(agent) : accounts ? 'No agent' : 'Finding agents…'}</span>
              </button>
              {agent && <span className="home-chip-rest" onClickCapture={() => setSheet(null)}>{controls.chips}</span>}
            </span>
            <button type="submit" className="home-send" disabled={!ready} aria-label="Start chat" title="Start chat (Enter)">
              <Icon name="arrow-up" size={16} />
            </button>
          </div>
        </form>
      </div>
      {machine && <CodexLogin key={machine.id} client={client} env={machine} choices={logins} onReady={() => setAccount('')} />}
      <ErrorBar text={error} onClose={() => setError('')} />
      <UnsavedNote className="" words={storage.unsaved && !!text.trim()} />
      {moved?.until !== undefined && <p className="home-balance" role="status">
        {agentName(moved.from ?? moved.account)} is out of limit{moved.until ? `, back ${whenPhrase(moved.until * 1000, limits.now)}` : ''}.
        {moved.from && <> This chat uses {agentName(moved.account)}. <button type="button" className="linkish"
          onClick={() => { setAccount(moved.from!.key); box.current?.focus(); }}>Use {agentName(moved.from)} anyway</button></>}
      </p>}

      {needs && <>
        <div className="section">Needs you</div>
        <div className="home-needs">{needs}</div>
      </>}

      <div className="section home-machines-head">Machines
        <button type="button" className="linkish" onClick={onDashboard} title="Machine load and account limits (Ctrl+Shift+D)">Dashboard</button>
      </div>
      {machines.length ? (
        <div className="rows plain">
          {machines.map(({ env: e, running: run, waiting: wait }) => (
            <MachineWakeRow key={e.id} client={client} env={e} machines={envs}>
              <button type="button" className={`row tall machine${e.online ? '' : ' offline'}`} onClick={() => onOpenMachine(e.id)}>
                <span className={`mdot ${e.online ? 'on' : 'off'}`} />
                <span className="grow">
                  <span className="rt"><span className="rt-text">{e.name}</span></span>
                  <span className="rm">
                    {!e.online ? (e.lastSeen ? `Offline · seen ${ago(e.lastSeen)}` : 'Never connected')
                      : loadPhrase(loads[e.id]) ? `${run ? `${run} running` : 'Idle'} · ${loadPhrase(loads[e.id])}`
                      : run ? `${run} running` : 'Nothing is running.'}
                  </span>
                </span>
                {wait > 0 && <span className="badge" title={`${wait} ${wait === 1 ? 'needs' : 'need'} you`}>{wait}</span>}
                <span className="chev"><Icon name="forward" size={15} /></span>
              </button>
            </MachineWakeRow>
          ))}
        </div>
      ) : (
        <div className="empty quiet">
          You have no machines yet.
          <div className="note">Run <code>helm add pc</code> on a machine in your network.</div>
        </div>
      )}

      {brain && <div className="rows plain home-brain">
        <button type="button" className="row tall" disabled={brain.disabled} onClick={brain.onOpen} title="Open the Helm brain">
          <EngineMark engine={brain.engine} />
          <span className="grow">
            <span className="rt"><span className="rt-text">Helm brain</span></span>
            <span className="rm">{brain.where}</span>
          </span>
          {brain.news && <span className={brain.news === 'needs you' ? 'tag' : 'rm'}>{brain.news}</span>}
          {!brain.disabled && <span className="chev"><Icon name="forward" size={15} /></span>}
        </button>
      </div>}
    </div></div>
    </>
  );
}
