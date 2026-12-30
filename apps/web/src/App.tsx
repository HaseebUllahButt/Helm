import { errorMessage } from './errors';
import { groqDirect, keepVoice, keptVoice, toBase64, type DirectVoice } from './session/voice';
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { aimAt, PAGE_NAMES, SETTINGS, SETTINGS_PAGES, type SettingsPlace } from './settingsIndex';
import { BesideList } from './SettingsParts';
import { Confirm } from './Modal';
import { openScreen, showScreen, screenReady, type ScreenReady } from './screen';
import { useNow } from './useNow';
import { hasMessages, isUnread, markSeen, seenHere, unseenFinish, useSeenVersion } from './threadStatus';
import { usePageHidden } from './usePageHidden';
import type { PaletteItem, PaletteSearchResults } from './Palette';
import type { Account } from './accounts';
import { loadAppearance, saveAppearance, type Theme } from './appearance';
import { MoveChat, canMove } from './session/MoveChat';
import { BrowserTabs, hasBrowserTabs } from './session/BrowserTabs';
import { canChangeFolder } from './session/FolderCard';
import { FirstCodexLogin } from './CodexLogin';
import { StartingTerminalView } from './session/StartingTerminalView';
import { openDock } from './session/chatPanels';
import { WIDE } from './session/SideDock';
import { beginTerminal, type StartingTerminal } from './startingTerminals';
import { beginChat, startingChatsError, restoreStartingChats, forgetChat, onStartingChat, sendWhenReady, startAgain, type StartingChat } from './startingChats';
import { beginChatRead, readAheadWith } from './session/useSessionLog';
import { loadDraft, unreadDraft } from './draftStore';
import { holdsDraftImages } from './session/useDraftImages';
import { EngineMark } from './EngineMark';
import { clearSignedOut, unsentMessages, unsentWarning } from './signOut';
import { ErrorBar } from './ErrorBar';
import { SidebarScene } from './SidebarSunset';
import { useSidebarHeader } from './useSidebarHeader';
import { WatchHelpers, attentionRows, rowId, type Teams, type AttentionRow } from './WaitingHelpers';
import { MoveMenu, type MoveJob } from './session/MoveMenu';
import { landOn } from './session/chatFind';
import { searchHeld } from './session/heldSearch';
import { chatCommands } from './session/chatCommands';
import { WaitingIsland, waitingKey, type IslandCall } from './WaitingIsland';
import { MachineUpdateNotice } from './MachineUpdateNotice';
import { ChatListNotice } from './ChatListNotice';
import { sameSends, sending, useSendPart, useSendWatch } from './send/store';
import { LiveSendActivity, SendNotice } from './send/SendActivity';
import { Icon } from './Icon';
import { deferredPanel, deferredScreen } from './deferredScreen';
import { loadAuthSync, loadAuthDurable, saveAuth, clearAuth } from './store';
import { loadBrains, saveBrain, forgetBrain, type RememberedBrain } from './brainStore';
import { brainHost } from '@helm/protocol/brain-host';
import { Client, LOOPBACK_HOST, chatFolder, type Environment, type Session, type Project, type NativeAgent } from './client';
import { dismissError } from './session/problem';
import { busyWord, needsAttention, waitsForOwner, needsRecovery, needsCloneRetry, runningThread, settledThread, unknownThread, listedThread } from './format';
import { saveWorkspace, forgetWorkspace, workspaceScope } from './workspaceCache';
import { sameSession, useWorkspaceData } from './useWorkspaceData';
import { engineOf } from './engines';
import { useViewingReport } from './useViewingReport';
import { ownTerminal, byRecent } from './screens/common';
import { Gear } from './screens/icons';
import { SEND_NOTE_AFTER_MS } from './session/DeliveryStatus';
import { whereOf, HomeRow, StatusChip, Fold, NeedCard, PagedRows, SETTLED_FIRST, SETTLED_STEP } from './screens/ThreadRows';
import { shareHopTarget, clearShareHop, ShareHop } from './screens/ShareHop';
import { type Auth, Login } from './screens/Login';
import type { HomeBrain, StartPlace } from './screens/Home';
import { setPhoneRpc } from './session/phoneShare';

// Tests import the model list editor from here, where it used to live.
export { ModelPrefsView };

/** Desktop gets both panes at once; a phone shows one at a time. */
function useWide(from = 900) {
  const [wide, setWide] = useState(() => window.innerWidth >= from);
  useEffect(() => {
    const mq = window.matchMedia(`(min-width: ${from}px)`);
    const on = () => setWide(mq.matches);
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, []);
  return wide;
}

// The first screen of a phone is its chat list. Everything behind a tap loads
// right after the list (see listReady), so it is here before the tap.
const EnvView = deferredScreen('Machine', () => import('./screens/EnvView').then(m => ({ default: m.EnvView })));
const Home = deferredScreen('Home', () => import('./screens/Home').then(m => ({ default: m.Home })));
const DotView = deferredScreen('Dot', () => import('./screens/Dot').then(m => ({ default: m.DotView })));
const BrainView = deferredScreen('Brain', () => import('./screens/Brain').then(m => ({ default: m.BrainView })));
const Start = deferredScreen('New chat', () => import('./screens/Start').then(m => ({ default: m.Start })));
const NewChat = deferredPanel(() => import('./NewChat').then(m => ({ default: m.NewChat })));
const Palette = deferredPanel(() => import('./Palette').then(m => ({ default: m.Palette })));
const ShortcutsHelp = deferredPanel(() => import('./Palette').then(m => ({ default: m.ShortcutsHelp })));
const SidebarEditor = deferredPanel(() => import('./SidebarEditor').then(m => ({ default: m.SidebarEditor })));
// A computer opens on one of these two.
if (typeof window !== 'undefined' && window.innerWidth >= 900) { void EnvView.preload(); void Home.preload(); }
const UsageView = deferredScreen('Usage', () => import('./Usage').then(m => ({ default: m.UsageView })));
const DashboardView = deferredScreen('Dashboard', () => import('./screens/Dashboard').then(m => ({ default: m.DashboardView })));
const UpdatesView = deferredScreen('Updates', () => import('./Updates').then(m => ({ default: m.UpdatesView })));
const IntegrationsView = deferredScreen('Connectors & skills', () => import('./Integrations').then(m => ({ default: m.IntegrationsView })));
const TransferView = deferredScreen('Send a project', () => import('./Transfer').then(m => ({ default: m.TransferView })));
const VerifyView = deferredScreen('Check setup', () => import('./Transfer').then(m => ({ default: m.VerifyView })));
const DevicesView = deferredScreen('Devices', () => import('./screens/Devices').then(m => ({ default: m.DevicesView })));
const EnvSettings = deferredScreen('Machine settings', () => import('./screens/MachineSettings').then(m => ({ default: m.EnvSettings })));
const SettingsNav = deferredPanel(() => import('./screens/Settings').then(m => ({ default: m.SettingsNav })));
const MachinesView = deferredScreen('Machines', () => import('./screens/Settings').then(m => ({ default: m.MachinesView })));
const AppearanceView = deferredScreen('Appearance', () => import('./AppearanceSettings').then(m => ({ default: m.AppearanceView })));
const KeysView = deferredScreen('Shared keys', () => import('./SharedKeys').then(m => ({ default: m.KeysView })));
const VoiceView = deferredScreen('Voice typing', () => import('./DictationKey').then(m => ({ default: m.VoiceView })));
const ConnectionView = deferredScreen('Connection', () => import('./ConnectionCheck').then(m => ({ default: m.ConnectionView })));
const SettingsView = deferredScreen('Settings', () => import('./screens/Settings').then(m => ({ default: m.SettingsView })));
const GuestAccess = deferredScreen('Guest access', () => import('./GuestAccess'));
const LinksView = deferredScreen('Spins', () => import('./PublicLinks').then(m => ({ default: m.LinksView })));
const SchedulesView = deferredScreen('Schedules', () => import('./screens/Schedules').then(m => ({ default: m.SchedulesView })));
const ToolsView = deferredScreen('Tools', () => import('./screens/Tools').then(m => ({ default: m.ToolsView })));
const NetworkSettings = deferredScreen('Agent defaults', () => import('./screens/Settings').then(m => ({ default: m.NetworkSettings })));
const OwnerView = deferredScreen('Your preferences', () => import('./screens/Owner').then(m => ({ default: m.OwnerView })));
const ModelPrefsView = deferredScreen('Models', () => import('./screens/ModelPrefs').then(m => ({ default: m.ModelPrefsView })));
const Browse = deferredScreen('Folders', () => import('./screens/Browse').then(m => ({ default: m.Browse })));

const DONE_FOR_MS = 3 * 24 * 60 * 60_000;

// ---------------------------------------------------------------------- app

export function App() {
  const [auth, setAuth] = useState<Auth | null | undefined>(loadAuthSync);
  const [client, setClient] = useState<Client | null>(null);
  const [conn, setConn] = useState<{ online: boolean; reachable: boolean; error?: string }>({ online: false, reachable: true });
  const [notice, setNotice] = useState('');

  // The join command can open a new tab while an earlier tab still
  // shows the pairing screen. Both use this origin's browser key.
  useEffect(() => {
    if (auth) {
      if (location.hash.startsWith('#pair=desktop-')) history.replaceState(null, '', location.pathname + location.search);
      return;
    }
    const receive = () => {
      const saved = loadAuthSync();
      if (saved) setAuth(current => current ?? saved);
    };
    window.addEventListener('storage', receive);
    return () => window.removeEventListener('storage', receive);
  }, [auth]);

  // localStorage was empty: check the durable copy. It must never replace a
  // pairing made while it was being read - that read can take long enough
  // for a person to pair in the meantime, and then a stale "nothing stored"
  // would sign them straight back out.
  useEffect(() => {
    if (auth) return;
    let cancelled = false;
    loadAuthDurable().then((a) => { if (!cancelled && a) setAuth((cur) => cur ?? a); });
    return () => { cancelled = true; };
  }, []);

  const leaving = useRef<'signed out' | 'refused' | null>(null);
  useEffect(() => {
    if (!auth) return;
    const c = new Client(auth.endpoints, auth.token, auth.trust);
    readAheadWith(c);
    setPhoneRpc((env, method, params, timeout) => c.rpc(env, method, params, timeout));
    const off = c.on((_e, kind, payload) => {
      if (kind === 'connection') setConn({ online: !!payload.online, reachable: payload.reachable ?? !!payload.online, error: payload.error });
      if (kind === 'endpoints') saveAuth({ ...auth, endpoints: payload.endpoints, trust: c.auth.trust });
      if (kind === 'trust') saveAuth({ ...auth, endpoints: c.endpoints, trust: payload.trust });
      if (kind === 'unauthorized') {
        forgetWorkspace(workspaceScope(auth.token));
        clearAuth();
        leaving.current = 'refused';
        setNotice('Sign in again. If you removed this device, use a new pairing link.');
        setAuth(null); setClient(null);
      }
    });
    c.connect().catch(() => {});
    setClient(c);
    return () => { off(); setPhoneRpc(null); c.close?.(); };
  }, [auth]);

  const signOut = () => { forgetWorkspace(workspaceScope(auth?.token)); clearAuth(); leaving.current = 'signed out'; setAuth(null); setClient(null); };
  // After the chats have left the screen: a chat saves itself as it closes.
  useEffect(() => {
    if (auth || !leaving.current) return;
    const unsent = leaving.current === 'signed out';
    leaving.current = null;
    void clearSignedOut(unsent);
  }, [auth]);
  const [shareHop, setShareHop] = useState(shareHopTarget);
  const leaveShareHop = () => { clearShareHop(); history.replaceState(null, '', location.pathname + location.search); setShareHop(null); };
  useEffect(() => {
    // A link opened in an existing Helm tab can change only the fragment.
    const hop = () => { const target = shareHopTarget(); if (target) setShareHop(target); };
    window.addEventListener('hashchange', hop);
    return () => window.removeEventListener('hashchange', hop);
  }, []);

  if (auth === undefined) return null;
  if (!auth) {
    return <Login notice={notice} onDone={(a) => { setNotice(''); saveAuth(a); setAuth(a); }} />;
  }
  if (!client) return null;
  if (shareHop) return <ShareHop client={client} target={shareHop} onDone={leaveShareHop} />;
  return <Shell key={workspaceScope(auth.token)} client={client} conn={conn} onSignOut={signOut} />;
}

// ------------------------------------------------------------------- shell

export type MainView =
  /** `place` is set on a phone, where this screen is New chat. */
  | { kind: 'quick'; place?: StartPlace }
  | { kind: 'env' }
  | { kind: 'integrations' }
  // Every machine summed, or one machine's own scope. Same screen, same
  // facets - the question is the same, only the scope changes.
  | { kind: 'usage'; envId?: string }
  // Every machine's load and every account's limit left, in one screen.
  | { kind: 'dashboard' }
  | { kind: 'dot' }
  | { kind: 'brain' }
  | { kind: 'new'; path?: string }
  | { kind: 'browse'; path?: string }
  | { kind: 'transfer-browse'; path?: string }
  // Pick another folder for a chat whose folder moved or is missing.
  | { kind: 'chat-folder'; session: Session; path?: string }
  | { kind: 'transfer'; cwd: string; session?: Session; jobId?: string }
  | { kind: 'verify'; path: string }
  // `quick`: a chat with no folder; `cwd` is then unused.
  | { kind: 'start'; cwd: string; quick?: boolean }
  | { kind: 'settings' }
  | { kind: 'network-settings' }
  | { kind: 'schedules' }
  // Every machine's public and private links (`helm share`) in one list.
  | { kind: 'guests' }
  | { kind: 'links' }
  | { kind: 'tools' }
  // Which helm each machine runs, and updating them from here.
  | { kind: 'updates' }
  // The owner's preferences every agent gets, and the keeper that updates them.
  | { kind: 'owner' }
  | { kind: 'models'; account: Account }
  // Which phones and browsers hold a key to this network: pair another, or
  // stop trusting one.
  | { kind: 'devices'; /** Android found no helper app for phone control. */ noPhoneApp?: boolean }
  // One page for everything that is not the day's work: machine defaults,
  // what it has all cost, and this device's pairing, alerts and install.
  | { kind: 'app-settings' }
  // Its other pages: this device's look and voice, shared keys, each
  // machine's settings, and the state of the connection.
  | { kind: 'appearance' } | { kind: 'keys' } | { kind: 'voice' } | { kind: 'machines' } | { kind: 'connection' }
  | { kind: 'session'; session: Session; reviewChildren?: number }
  // One of Claude Code's own subagents, opened from its chat; read only.
  | { kind: 'native-agent'; parent: Session; agent: NativeAgent }
  // A new chat whose agent is still starting; becomes the chat once it is.
  | { kind: 'starting'; startId: string }
  // A new terminal whose machine has not answered yet; becomes it once it has.
  | { kind: 'terminal-opening'; openId: string };

/** A page of Settings, or its front page: it belongs to no machine. */
const inSettings = (view: MainView) => view.kind === 'app-settings' || SETTINGS_PAGES.has(view.kind);

const VIEW_KINDS: Record<MainView['kind'], true> = {
  quick: true, env: true, integrations: true, usage: true, dashboard: true, dot: true, brain: true, new: true,
  browse: true, 'transfer-browse': true, 'chat-folder': true, transfer: true, verify: true,
  start: true, settings: true, 'network-settings': true, links: true, guests: true, schedules: true, tools: true,
  updates: true, owner: true, models: true, devices: true, 'app-settings': true,
  appearance: true, keys: true, voice: true, machines: true, connection: true,
  session: true, 'native-agent': true, starting: true,
  'terminal-opening': true,
};
/** History can outlive the screen that wrote it across an app update. */
function supportedViews(views: MainView[]): MainView[] {
  const supported = views.filter(view => view && Object.hasOwn(VIEW_KINDS, view.kind));
  return supported.length ? supported : [{ kind: 'env' }];
}

const DrivenSession = deferredScreen('Chat', () => import('./session/chatScreens').then(m => ({ default: m.DrivenSession })));
const SessionView = deferredScreen('Chat', () => import('./session/chatScreens').then(m => ({ default: m.SessionView })));
const NativeAgentView = deferredScreen('Chat', () => import('./session/chatScreens').then(m => ({ default: m.NativeAgentView })));
const StartingChatView = deferredScreen('Chat', () => import('./session/chatScreens').then(m => ({ default: m.StartingChatView })));

function Shell({ client, conn, onSignOut }: {
  client: Client; conn: { online: boolean; reachable: boolean; error?: string }; onSignOut: () => void;
}) {
  const wide = useWide();
  const roomy = useWide(1160);
  const scope = workspaceScope(client.token);
  const {
    cached, envs, sessions, loadEnvs, loadSessions, recordSession, envError,
    liveEnvsSeen, liveListsSeen, restoredView, removeSession, markVoice,
  } = useWorkspaceData(client, conn.online);
  // Let the first list paint while the chat tools load. A restored chat
  // requests the same module immediately, without waiting for the frame.
  const listReady = Object.keys(sessions).length > 0;
  useEffect(() => {
    if (!listReady) return;
    const frame = requestAnimationFrame(() => {
      void DrivenSession.preload();
      void Home.preload();
      void SessionView.preload();
      void NativeAgentView.preload();
      void StartingChatView.preload();
      for (const part of [NewChat, Palette, ShortcutsHelp, EnvView, Home, Start, SidebarEditor, DotView, BrainView]) void part.preload();
      void import('./md').then((m) => m.loadHighlighting()).catch(() => {});
      window.dispatchEvent(new Event('helm:list-ready'));
    });
    return () => cancelAnimationFrame(frame);
  }, [listReady]);
  const sessionsNow = useRef(sessions);
  sessionsNow.current = sessions;
  // Older machine lists omit the inbox flag. Use the network VM until the live list arrives.
  const dotHost = envs.filter(e => e.info.dotInbox).sort((a, b) => a.id.localeCompare(b.id))[0] ?? brainHost(envs) ?? undefined;
  const envsNow = useRef(envs);
  envsNow.current = envs;
  const [savedSend] = useState(() => history.state?.helm && history.state.stack?.at(-1)?.kind === 'transfer'
    ? history.state : null);
  const [selected, setSelected] = useState<string | null>(savedSend?.selected ?? cached.view?.envId ?? null);
  const [stack, setStack] = useState<MainView[]>(() => savedSend ? supportedViews(savedSend.stack) : (cached.view
    ? [{ kind: 'env' }, { kind: 'session', session: cached.view.session }] : [{ kind: 'env' }]));
  // Only which sends exist and where they go: their progress redraws the
  // send rows alone, not every chat and sidebar row with them.
  const sendStore = useSendWatch(client, envs);
  const sends = {
    store: sendStore,
    notices: useSendPart(sendStore, snapshot => snapshot.notices),
    running: useSendPart(sendStore, snapshot => snapshot.jobs.filter(sending), sameSends),
    done: useSendPart(sendStore, snapshot => snapshot.jobs.filter(job => job.phase === 'done'), sameSends),
  };
  const [error, setError] = useState('');
  useEffect(() => {
    if (!savedSend && !cached.view && restoredView && !location.hash && nav.current.depth === 0 && nav.current.stack.length === 1) {
      restate([{ kind: 'env' }, { kind: 'session', session: restoredView.session }], restoredView.envId);
    }
  }, [restoredView]);
  const [downSince, setDownSince] = useState<number | null>(null);
  /** A chat that just started waiting, and one the owner picked to answer:
      each opens the waiting box at the top on that chat. */
  const [islandPing, setIslandPing] = useState<IslandCall | null>(null);
  const [islandPick, setIslandPick] = useState<IslandCall | null>(null);
  const { header, save: saveHeader, label: headerLabel } = useSidebarHeader(client, scope);
  const [editHeader, setEditHeader] = useState(false);
  const [palette, setPalette] = useState(false);
  /** The keyboard new-chat box; a folder skips straight to the agent picker. */
  const [newChat, setNewChat] = useState<{ envId?: string; folder?: string; quick?: boolean; draft?: string; replaces?: string; pick?: boolean } | null>(null);
  const [lastFolder, setLastFolder] = useState<{ envId: string; folder: string } | null>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(`helm.last-folder:${scope}`) || 'null');
      return typeof saved?.envId === 'string' && typeof saved?.folder === 'string' && saved.folder
        ? saved : null;
    } catch { return null; }
  });
  const rememberChatFolder = useCallback((envId: string, folder: string) => {
    setLastFolder(current => current?.envId === envId && current.folder === folder ? current : { envId, folder });
    try { localStorage.setItem(`helm.last-folder:${scope}`, JSON.stringify({ envId, folder })); } catch { /* full */ }
  }, [scope]);
  // Snooze is gone (owner, 2026-11-03). Older builds kept snoozed chats in
  // this browser value; forget it once, so no chat that needs you stays hidden.
  useEffect(() => { try { localStorage.removeItem('helm.snoozed'); } catch { /* blocked */ } }, []);
  const tick = useNow(30_000);
  /** The chat just archived from Home, for as long as taking it back is one tap. */
  const [archiveUndo, setArchiveUndo] = useState<{ envId: string; s: Session } | null>(null);
  const [moveChat, setMoveChat] = useState<{ envId: string; s: Session } | null>(null);
  const [moveAsk, setMoveAsk] = useState<{ envId: string; s: Session } | null>(null);
  const [browserTabsOf, setBrowserTabsOf] = useState<{ envId: string; s: Session } | null>(null);
  useEffect(() => {
    if (!archiveUndo) return;
    const timer = setTimeout(() => setArchiveUndo(null), 7000);
    return () => clearTimeout(timer);
  }, [archiveUndo]);
  const [help, setHelp] = useState(false);
  /** Every machine's last-said session list, for the ones that are asleep. */
  const [snap, setSnap] = useState<{ machines: Record<string, { name: string; at: number; sessions: Session[] }> } | null>(null);
  /** The one in-app yes/no currently up: unpairing this device. */
  const [unpairing, setUnpairing] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(() => {
    try { return localStorage.getItem('helm.sidebar-collapsed') === '1'; } catch { return false; }
  });
  const collapseSidebar = (collapsed: boolean | ((was: boolean) => boolean)) => {
    setSidebarCollapsed((was) => {
      const next = typeof collapsed === 'function' ? collapsed(was) : collapsed;
      try { localStorage.setItem('helm.sidebar-collapsed', next ? '1' : '0'); } catch { /* full */ }
      return next;
    });
  };

  /**
   * Navigation lives in the browser history, so the phone's back button
   * walks back through views instead of closing the installed app. Each
   * entry snapshots the view stack and the selected machine together -
   * "where you are" is both - and popstate is the only thing that moves
   * backward, whether it came from the ‹ button or the system gesture.
   * `nav` mirrors the state for code that cannot wait a render.
   */
  const nav = useRef<{ stack: MainView[]; selected: string | null; depth: number }>(
    { stack, selected, depth: 0 });
  /** A machine the wide layout showed by itself, not one you went to. */
  const autoPicked = useRef<string | null>(null);

  /**
   * Unused chats let go on the way out, by session id or placeholder id.
   * Going back or forward to one starts the same chat again, so it is still
   * a new chat to write in, not an empty page.
   */
  const letGo = useRef(new Set<string>());
  const reopen = useRef<(key: string) => void>(() => {});

  /**
   * Whether this device holds something the owner wrote in this chat: a
   * message on its way or failed, or unsent words or pictures. The machine
   * has not seen any of it, so it calls the chat empty. Leaving such a chat
   * deleted it with the message still waiting (2026-11-18, four first
   * messages to the laptop), and left unsent words with no chat to open them
   * in. A read error keeps the chat too.
   */
  const writtenHere = useCallback((envId: string, id: string) => {
    try { return !!(client.holdsDelivery?.(envId, id) || unreadDraft(envId, id)?.trim() || loadDraft(envId, id).trim()); }
    catch { return true; }
  }, [client]);
  /**
   * Leaving an unused chat should not leave an empty row behind. The machine
   * re-checks that no input has reached the chat, so a send from another
   * device between our last refresh and this navigation can never be lost.
   */
  const discardUnused = useCallback(async (envId: string, id: string, key = id) => {
    if (writtenHere(envId, id) || await holdsDraftImages(envId, id)) return;
    const top = nav.current.stack.at(-1);
    if (nav.current.selected === envId && top?.kind === 'session' && top.session.id === id) return; // Opened again meanwhile.
    try {
      const r = await client.rpc<{ discarded: boolean }>(envId, 'session.discard-empty', { id }, 10_000);
      if (!r.discarded) return;
      removeSession(envId, id);
      letGo.current.add(key);
      reopen.current(key);
    } catch { /* offline: the still-empty chat remains recoverable */ }
  }, [client, removeSession, writtenHere]);
  const discardEmpty = useCallback((from: typeof nav.current, to?: MainView[]) => {
    const current = from.stack[from.stack.length - 1];
    const next = to?.[to.length - 1];
    if (current?.kind !== 'session' || current.session.brain || current.session.engine === 'shell') return;
    if (next?.kind === 'session' && next.session.id === current.session.id) return;
    if (from.selected) void discardUnused(from.selected, current.session.id);
  }, [discardUnused]);

  useEffect(() => {
    history.replaceState({ helm: 1, ...nav.current }, '');
    const onPop = (e: PopStateEvent) => {
      const s = e.state;
      if (!s?.helm || !Array.isArray(s.stack)) return;
      s.stack = supportedViews(s.stack);
      discardEmpty(nav.current, s.stack);
      nav.current = { stack: s.stack, selected: s.selected, depth: s.depth };
      setStack(s.stack);
      setSelected(s.selected);
      const top = s.stack.at(-1);
      saveWorkspace(scope, { view: s.selected && top?.kind === 'session' && top.session.engine !== 'shell'
        ? { envId: s.selected, session: top.session } : undefined });
      const key = top?.kind === 'session' ? top.session.id : top?.kind === 'starting' ? top.startId : null;
      if (key) reopen.current(key);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [discardEmpty]);

  /** A real move: new view, new history entry, phone-back returns from it. */
  const navigate = (next: MainView[], sel = nav.current.selected) => {
    autoPicked.current = null;
    const top = next.at(-1);
    const current = nav.current.stack.at(-1);
    if (sel && top?.kind === 'session' && (current?.kind !== 'session'
      || current.session.id !== top.session.id || nav.current.selected !== sel)) beginChatRead(client, sel, top.session);
    discardEmpty(nav.current, next);
    const depth = nav.current.depth + 1;
    nav.current = { stack: next, selected: sel, depth };
    setStack(next);
    setSelected(sel);
    history.pushState({ helm: 1, depth, stack: next, selected: sel }, '');
    saveWorkspace(scope, { view: sel && top?.kind === 'session' && top.session.engine !== 'shell'
      ? { envId: sel, session: top.session } : undefined });
  };

  /** Same place, fresher snapshot: session records change under a view. */
  const restate = (next: MainView[], sel = nav.current.selected) => {
    autoPicked.current = null;
    nav.current = { ...nav.current, stack: next, selected: sel };
    setStack(next);
    setSelected(sel);
    history.replaceState({ helm: 1, depth: nav.current.depth, stack: next, selected: sel }, '');
    const top = next.at(-1);
    saveWorkspace(scope, { view: sel && top?.kind === 'session' && top.session.engine !== 'shell'
      ? { envId: sel, session: top.session } : undefined });
  };

  // An unused chat that was let go is on screen again: start it the same
  // way, with what was typed in its box, in place of the empty page.
  reopen.current = (key) => {
    const envId = nav.current.selected;
    const top = nav.current.stack.at(-1);
    const shown = top?.kind === 'session' ? top.session : null;
    if (!envId || !letGo.current.has(key) || (shown?.id ?? (top?.kind === 'starting' ? top.startId : null)) !== key) return;
    let draft = '';
    try { draft = shown ? loadDraft(envId, shown.id) : ''; }
    catch (failure) { setError(errorMessage(failure)); return; }
    // A chat that cloned a repo starts again in that folder, without cloning it twice.
    const chat = (shown?.clone ? undefined : startAgain(client, key, draft)) ?? (shown ? startLike(envId, shown, draft) : undefined);
    if (!chat) return;
    letGo.current.delete(key);
    restate([...nav.current.stack.slice(0, -1), { kind: 'starting', startId: chat.id }], chat.envId);
  };
  /** A chat started before this page loaded: the same folder, agent and settings, read from its record. */
  const startLike = (envId: string, s: Session, draft: string) => {
    const folder = s.chatWorktree?.repo ?? s.cwd;
    const params = {
      ...(s.quick ? { quick: true } : { cwd: folder }), profileId: s.profileId,
      model: s.model || undefined, effort: s.effort || undefined, speed: s.speed || undefined,
      mode: s.mode && s.mode !== 'plan' ? s.mode : undefined,
    };
    return beginChat(client, {
      startParams: params, envId, title: s.quick ? 'Sketch' : whereOf(s), folder: s.quick ? null : folder,
      account: s.account ?? s.profileId, profileId: s.profileId, engine: s.engine, agent: engineOf(s.engine).label,
    }, () => client.rpc<{ session: Session }>(envId, 'session.start', params, 70_000).then((r) => r.session), draft);
  };

  /**
   * Opening straight onto the session a notification was about.
   *
   * Two ways in, because a phone can be in either state: the app was closed
   * and the service worker opened it at `#open=<env>/<session>`, or the app
   * was already open and the worker posted a message to it. Both land here.
   * A chat the list has opens at once. On a fresh start the list may not have
   * arrived yet, so the target is parked and the effect below spends it. A
   * chat no list has is asked for by its id, and the owner hears it is gone.
   * The machine changes only together with the chat: changed first, it put
   * the open chat, and what is sent from it, under the other machine.
   */
  const wanted = useRef<{ envId: string; sessionId: string; asked?: boolean } | null>(null);
  const openWanted = useRef<(ask?: boolean) => void>(() => {});
  openWanted.current = (ask = false) => {
    const want = wanted.current;
    if (!want) return;
    const show = (found: Session) => {
      wanted.current = null;
      const orchestrator = !listedThread(found) && found.delegation?.parentId
        ? (sessionsNow.current[want.envId] ?? []).find((s) => s.id === found.delegation?.parentId) : null;
      if (!listedThread(found) && !orchestrator) return;
      navigate([{ kind: 'env' }, { kind: 'session', session: orchestrator ?? found }], want.envId);
    };
    const found = (sessionsNow.current[want.envId] ?? []).find((x) => x.id === want.sessionId);
    if (found) { show(found); return; }
    if (want.asked || (!ask && !liveListsSeen.current.has(want.envId))) return;
    want.asked = true;
    client.rpc<{ session?: Session }>(want.envId, 'session.events', { id: want.sessionId, limit: 1 }, 15_000).then(
      (r) => { if (wanted.current === want && r.session) show(r.session); },
      (failure) => {
        if (wanted.current !== want) return;
        wanted.current = null;
        const name = envsNow.current.find((e) => e.id === want.envId)?.name;
        setScreenNote({ text: /unknown session/i.test(failure?.message ?? '')
          ? `This chat is no longer on ${name ?? 'that machine'}.`
          : `Helm cannot open the chat${name ? ` on ${name}` : ''}. ${errorMessage(failure)}` });
      });
  };
  useEffect(() => {
    const take = (envId?: string, sessionId?: string, first = false) => {
      if (!envId || !sessionId) return;
      wanted.current = { envId, sessionId };
      openWanted.current(!first);
    };
    // "A new device paired" is about the list of devices, not a session.
    const devicesScreen = () => navigate([{ kind: 'app-settings' }, { kind: 'devices' }]);
    const schedulesScreen = () => navigate([{ kind: 'app-settings' }, { kind: 'schedules' }]);
    const m = /^#open=([^/]+)\/(.+)$/.exec(location.hash);
    if (m) {
      take(m[1], m[2], true);
      history.replaceState(history.state, '', location.pathname + location.search);
    } else if (location.hash === '#devices') {
      devicesScreen();
      history.replaceState(history.state, '', location.pathname + location.search);
    } else if (location.search === '?no-phone-app') {
      history.replaceState(history.state, '', location.pathname);
      navigate([{ kind: 'app-settings' }, { kind: 'devices', noPhoneApp: true }]);
    } else if (location.hash === '#schedules') {
      schedulesScreen();
      history.replaceState(history.state, '', location.pathname + location.search);
    }
    const onMessage = (e: MessageEvent) => {
      if (e.data?.type !== 'helm:open') return;
      if (e.data.view === 'devices') devicesScreen();
      else if (e.data.view === 'voice-key') navigate([{ kind: 'app-settings' }, { kind: 'voice' }]);
      else if (e.data.view === 'schedules') schedulesScreen();
      else take(e.data.envId, e.data.sessionId);
    };
    navigator.serviceWorker?.addEventListener('message', onMessage);
    window.addEventListener('helm:open', onMessage as EventListener);
    return () => {
      navigator.serviceWorker?.removeEventListener('message', onMessage);
      window.removeEventListener('helm:open', onMessage as EventListener);
    };
  }, []);

  useEffect(() => { openWanted.current(); }, [sessions, envs, tick]);

  // Unconfirmed sends keep going while the app is open, in every chat, not
  // only the one on screen. Each keeps its number; the machine drops repeats.
  const onlineNow = useRef<(env: string) => boolean>(() => true);
  onlineNow.current = (env) => envs.some((e) => e.id === env && e.online);
  useEffect(() => {
    const resume = () => { void client.resumeAllActions?.((env) => onlineNow.current(env)); };
    const off = client.on((e, kind, payload) => {
      if ((kind === 'connection' && payload?.online) || (e && kind === 'presence' && payload?.online)
        || (e && kind === 'transport' && payload?.direct)) resume();
    });
    const timer = setInterval(() => { if (!document.hidden) resume(); }, 15_000);
    resume();
    return () => { off(); clearInterval(timer); };
  }, [client]);
  // After the app opens, the machines show as online a moment after the
  // connection does. A waiting message goes then, not at the next 15 s check.
  const onlineIds = envs.filter((e) => e.online).map((e) => e.id).join(',');
  useEffect(() => { if (onlineIds) void client.resumeAllActions?.((env) => onlineNow.current(env)); }, [client, onlineIds]);

  useEffect(() => {
    if (conn.online) { setDownSince(null); return; }
    setDownSince((t) => t ?? Date.now());
  }, [conn.online]);
  // A weak signal drops for a moment many times an hour. Words that come and
  // go each time say nothing, so only a drop that lasts is shown.
  const [downShown, setDownShown] = useState(false);
  useEffect(() => {
    if (conn.online) { setDownShown(false); return; }
    const timer = setTimeout(() => setDownShown(true), 800);
    return () => clearTimeout(timer);
  }, [conn.online]);
  const calmConn = useMemo(() => conn.online || downShown ? conn : { online: true, reachable: true }, [conn, downShown]);

  // Chats with a message that this device could not send yet, for their rows.
  const [unsentIn, setUnsentIn] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const look = () => {
      timer = undefined;
      const now = Date.now(), waiting = (client.pendingActions?.() ?? []).filter((item: any) => item.method === 'session.deliver');
      const late = new Set<string>(waiting.filter((item: any) => now - (item.savedAt ?? 0) >= SEND_NOTE_AFTER_MS && !item.delivery).map((item: any) => `${item.env}:${item.params.id}`));
      setUnsentIn((was) => was.size === late.size && [...late].every((key) => was.has(key)) ? was : late);
      if (waiting.length) timer = setTimeout(look, SEND_NOTE_AFTER_MS);
    };
    look();
    const off = client.on((_env, kind) => { if (kind === 'delivery' || kind === 'connection') timer ??= setTimeout(look, 500); });
    return () => { off(); clearTimeout(timer); };
  }, [client]);

  useEffect(() => {
    return client.on((e, kind, payload) => {
      if (kind === 'session.update' && e) {
        const update = payload?.session as Session | undefined;
        if (update?.movedTo) {
          const top = nav.current.stack[nav.current.stack.length - 1];
          if (top?.kind === 'session' && top.session.id === update.id) openSession(e, update.movedTo);
        }
        // A session that just started waiting, on a machine this window is
        // not looking at, earns a tap-target in front of whatever is open -
        // on a phone the sidebar that would say so is hidden behind the
        // session you are in. The sheet inside that session is the notice
        // for the one you are looking at, so it is not toasted about.
        // A machine that knows what was asked follows "blocked" a moment
        // later with `asked`; that fills in the notice already showing, or
        // raises one for a second prompt in a thread that was already waiting.
        const s = update;
        if ((payload?.transition?.to === 'blocked' || payload?.asked) && s && !s.archived) {
          const top = nav.current.stack[nav.current.stack.length - 1];
          const looking = top?.kind === 'session' && top.session.id === s.id;
          if (!looking) {
            setIslandPing((cur) => {
              const same = cur?.envId === e && cur.id === s.id && Date.now() - cur.at < 3000;
              if (same) return cur;
              try { navigator.vibrate?.(60); } catch { /* no haptics here */ }
              return { envId: e, id: s.id, at: Date.now() };
            });
          }
        }
      }
    });
  }, [client]);


  // A wide screen opens on the first machine once. After that, no machine
  // selected is the home the logo leads to, so it is never picked again.
  const autoPickDone = useRef(false);
  useEffect(() => {
    if (!wide || !envs.length || autoPickDone.current) return;
    autoPickDone.current = true;
    if (!nav.current.selected) { restate(nav.current.stack, envs[0].id); autoPicked.current = envs[0].id; }
  }, [wide, selected, envs]);

  // Keys, on a keyboard. Every one needs Ctrl/Cmd - never a bare key, which
  // the owner hit by accident. Ctrl/Cmd+K opens the palette; Ctrl/Cmd+N
  // starts a new chat. In an ordinary browser tab the browser keeps Ctrl+N,
  // so Ctrl/Cmd+Shift+O does the same there. Ctrl/Cmd+[ and ] walk back and
  // forward; Ctrl/Cmd+/ lists them. A phone never sends any of them.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && (e.key === 'k' || e.key === 'K')) { e.preventDefault(); setPalette((v) => !v); return; }
      // The key list. Every shortcut needs Ctrl/Cmd (the owner's rule); with
      // Shift held, some layouts report "/" as "?".
      if (mod && !e.altKey && (e.key === '/' || e.key === '?') && !el?.closest?.('.xterm')) { e.preventDefault(); setPalette(false); setHelp((v) => !v); return; }
      // A terminal keeps Ctrl+N: it is "next line" to a shell.
      const ctrlN = !e.shiftKey && (e.key === 'n' || e.key === 'N') && !el?.closest?.('.xterm');
      // A new chat from the start: machine first. "In this folder" is Ctrl+Shift+N.
      if (mod && (ctrlN || (e.shiftKey && (e.key === 'o' || e.key === 'O')))) { e.preventDefault(); setPalette(false); setNewChat({}); return; }
      // Fold or unfold the sidebar (the owner's choice of key). A terminal
      // keeps Ctrl+S: it pauses output there. A file in the canvas keeps it
      // to save the file you type in; a page in the canvas does not.
      if (mod && !e.shiftKey && !e.altKey && e.code === 'KeyS' && !el?.closest?.('.xterm, .canvas-file:not(.canvas-page)')) { e.preventDefault(); collapseSidebar((was) => !was); return; }
      if (mod && e.key === '[') { e.preventDefault(); history.back(); return; }
      if (mod && e.key === ']') { e.preventDefault(); history.forward(); return; }
      // Settings and usage from anywhere. Letters with Ctrl/Cmd+Shift that
      // nothing else wants: Ctrl+, zooms on some layouts and Ctrl+Shift+U is
      // Linux's "type a Unicode character", which is what the owner got.
      if (mod && e.shiftKey && !e.altKey && !el?.closest?.('.xterm')) {
        if (e.key === 's' || e.key === 'S') { e.preventDefault(); setPalette(false); navigate([{ kind: 'app-settings' }]); return; }
        // The $ key (Shift+4), by position so any layout works; Ctrl+Shift+L
        // locked the owner's screen.
        if (e.code === 'Digit4' || e.key === '$') { e.preventDefault(); setPalette(false); navigate([{ kind: 'usage' }]); return; }
        if (e.code === 'KeyD') { e.preventDefault(); setPalette(false); navigate([{ kind: 'dashboard' }]); return; }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const quickChat = () => {
    const box = document.querySelector<HTMLTextAreaElement>('.main.showing .home-ask textarea');
    if (box) box.focus();
    else navigate([{ kind: 'quick', place: wide ? undefined : { folder: '' } }], null);
  };
  /** New chat. A phone gets one screen, ready to type; a computer asks where first. */
  const startNew = (envId?: string) => {
    if (wide) setNewChat({ envId });
    else navigate([{ kind: 'quick', place: { envId } }], null);
  };

  /** Everything the palette can find, built when it opens. */
  /** Set further down; the search list needs it first. */
  const openTerminal = useRef<(envId: string, cwd?: string, inFolder?: boolean) => void>(() => {});
  const paletteItems = (): PaletteItem[] => {
    const items: PaletteItem[] = [];
    for (const e of envs) {
      items.push({
        id: `m:${e.id}`, group: 'machine', title: e.name,
        sub: e.online ? 'online' : 'offline', keywords: 'machine computer',
        run: () => openEnv(e.id),
      });
      const liveThreads = agentsOf(e.id);
      const liveIds = !e.online ? new Set(liveThreads.map(thread => thread.id)) : null;
      const snapshotThreads = liveIds
        ? (snap?.machines?.[e.id]?.sessions ?? []).filter((thread) => listedThread(thread) && thread.engine !== 'shell'
          && !thread.archived && !liveIds.has(thread.id))
        : [];
      for (const s of [...liveThreads, ...snapshotThreads]) {
        if (s.brain) continue; // "Helm brain" below opens it the checked way
        items.push({
          id: `t:${e.id}:${s.id}`, group: 'thread', title: s.title, engine: s.engine, at: s.updatedAt,
          sub: `${whereOf(s)} · ${e.name}${needsAttention(s) ? ' · needs you' : runningThread(s) ? ` · ${busyWord(s.status, s.compacting)}` : unknownThread(s) ? ' · status unavailable' : ''}${!e.online ? ' · offline' : ''}`,
          keywords: `${s.quick ? 'sketch' : s.cwd} ${engineOf(s.engine).label}`,
          run: () => openSession(e.id, s),
        });
      }
      if (e.online) {
        items.push({
          id: `new:${e.id}`, group: 'action', title: `New chat on ${e.name}`, keywords: 'start create agent session',
          run: () => startNew(e.id),
        });
        items.push({ id: `integrations:${e.id}`, group: 'action', title: `Connectors & skills on ${e.name}`, keywords: 'mcp servers plugins integrations', run: () => navigate([{ kind: 'env' }, { kind: 'integrations' }], e.id) });
        // A screen of the computer you sit at would only show itself.
        if (e.id !== hereId) items.push({ id: `screen:${e.id}`, group: 'action', title: `Screen of ${e.name}`, keywords: 'remote desktop screen view control rdp vnc', run: () => { if (hereId) void openScreenOn(e.id); else void askScreen.current(); } });
        items.push({
          id: `send:${e.id}`, group: 'action', title: `Send a project from ${e.name}`,
          keywords: 'transfer env copy move folder', run: () => navigate([{ kind: 'env' }, { kind: 'transfer-browse' }], e.id),
        });
      }
    }
    items.push({ id: 'a:new', group: 'action', title: 'New chat', keywords: 'start create agent session', run: () => startNew() });
    if (brainEnv) items.push({ id: 'a:brain', group: 'action', title: 'Helm brain', keywords: 'brain network agent', run: () => void openBrain() });
    // A chat in no folder, on the machine on screen (or asked, when that one is not there).
    items.push({
      id: 'a:quick', group: 'action', title: 'Chat now', keywords: 'start new agent question scratch quick chat project sketch no folder',
      run: quickChat,
    });
    // The folder of the open chat: beside the chat where there is room, else on a screen of its own.
    if (env && viewSession && !viewSession.brain && viewSession.engine !== 'shell') {
      const { cwd, quick } = viewSession, id = env.id;
      items.push({ id: 'a:terminal', group: 'action', title: 'Terminal here', sub: quick || !cwd ? env.name : cwd, keywords: 'shell command line console folder',
        run: () => { if (matchMedia(WIDE).matches) openDock('terminal'); else openTerminal.current(id, quick || !cwd ? '~' : cwd, !quick && !!cwd); } });
    }
    const go = (id: string, title: string, keywords: string, stack: MainView[]) =>
      items.push({ id, group: 'action', title, keywords, run: () => navigate(stack) });
    go('a:settings', 'Settings', 'preferences', [{ kind: 'app-settings' }]);
    // The same list as the search box in Settings. A setting says which page it is on.
    for (const s of SETTINGS) if (s.place !== 'brain') items.push({ id: `set:${s.place}:${s.name}`, group: 'action', title: s.name, keywords: `${s.words} settings`,
      sub: s.row ? `${PAGE_NAMES[s.place]} settings` : undefined, run: () => openSetting(s.place, s.row) });
    for (const [t, name] of [['light', 'Light'], ['dark', 'Dark'], ['tokyo', 'Tokyo Night'], ['system', 'System']] as [Theme, string][]) {
      items.push({
        id: `theme:${t}`, group: 'action', title: `Theme: ${name}`, keywords: 'appearance colour',
        run: () => saveAppearance({ ...loadAppearance(), theme: t }),
      });
    }
    items.push({ id: 'a:screen', group: 'action', title: 'Open a screen', sub: 'See and use the desktop of a machine.', keywords: 'remote desktop screen view control rdp vnc', run: () => void askScreen.current() });
    items.push({ id: 'a:keys', group: 'action', title: 'Keyboard shortcuts', keywords: 'keys help', run: () => setHelp(true) });
    // What the open chat can do: the same list as its ⋯ menu. A terminal has only Pin.
    const chatItems = env && viewSession ? chatCommands(`${env.id}:${viewSession.id}`) : [];
    for (const c of chatItems) items.push({ id: `chat:${c.id}`, group: 'chat', title: c.title, sub: viewSession!.title, keywords: `chat ${c.keywords ?? ''}`, keys: c.keys, off: c.off, run: c.run });
    if (!chatItems.length && env && viewSession && hasBrowserTabs(viewSession)) {
      const open = { envId: env.id, s: viewSession };
      items.push({ id: 'a:browser-tabs', group: 'chat', title: 'Browser tabs', sub: viewSession.title, keywords: 'browser tabs web pages hold show close', run: () => setBrowserTabsOf(open) });
    }
    if (!chatItems.length && viewSession && togglePin) items.push({ id: 'a:pin', group: 'chat', title: viewSession.pinnedAt ? 'Unpin chat' : 'Pin chat', sub: viewSession.title, keywords: 'pin unpin pinned top sidebar', keys: 'Ctrl/⌘ Shift P', run: togglePin });
    return items;
  };

  /**
   * The search box, past titles: every online machine is asked which of its
   * chats said these words (`session.search`, from search-index.js). A chat
   * found this way opens like any other row; one whose title already matched
   * is marked `same` so the palette shows it once.
   */
  const searchSaid = useCallback(async (query: string, onResults?: (results: PaletteSearchResults) => void): Promise<PaletteSearchResults> => {
    type Hit = { id: string; title: string; cwd: string; quick: boolean; engine: string; archived: boolean; who: 'you' | 'agent' | 'title'; snippet: string; at: number; updatedAt: number; seq?: number };
    const live = envs.filter((e) => e.online);
    const away = envs.filter((e) => !e.online && sessionsNow.current[e.id]?.length).map((e) => e.name);
    const found: PaletteItem[] = [];
    const failedMachines: string[] = [];
    const results = (): PaletteSearchResults => ({
      items: [...found].sort((a, b) => (b.at ?? 0) - (a.at ?? 0)), failedMachines: [...failedMachines], away,
    });
    await Promise.all(live.map(async (e) => {
      try {
        const r = await client.rpc<{ results: Hit[] }>(e.id, 'session.search', { query, limit: 12 }, 8000);
        found.push(...(r.results ?? []).map((hit): PaletteItem => {
          const known = sessionsNow.current[e.id]?.find((s) => s.id === hit.id);
          const session = known ?? ({ id: hit.id, title: hit.title, cwd: hit.cwd, quick: hit.quick, engine: hit.engine, archived: hit.archived, updatedAt: hit.updatedAt } as Session);
          const who = hit.who === 'you' ? 'You: ' : hit.who === 'agent' ? 'Agent: ' : '';
          return {
            id: `said:${e.id}:${hit.id}`, same: `t:${e.id}:${hit.id}`, group: 'said', title: hit.title || 'Untitled chat', engine: hit.engine, at: hit.at,
            sub: `${hit.snippet ? `${who}${hit.snippet}` : hit.quick ? 'sketch' : hit.cwd} · ${e.name}${hit.archived ? ' · archived' : ''}`,
            run: () => { if (hit.seq && hit.who !== 'title') landOn(e.id, hit.id, hit.seq, query); openSessionRef.current(e.id, session); },
          };
        }));
      } catch { failedMachines.push(e.name); }
      onResults?.(results());
    }));
    // A machine that is away cannot look. This device has the chats it opened.
    if (away.length) {
      const known = new Map<string, { e: Environment; s: Session }>(envs.filter((e) => !e.online).flatMap((e) => (sessionsNow.current[e.id] ?? []).map((s) => [`${e.id}:${s.id}`, { e, s }] as [string, { e: Environment; s: Session }])));
      for (const hit of await searchHeld(known.keys(), query, 12)) {
        const { e, s } = known.get(hit.key)!;
        found.push({
          id: `said:${e.id}:${s.id}`, same: `t:${e.id}:${s.id}`, group: 'said', title: s.title || 'Untitled chat', engine: s.engine, at: hit.at,
          sub: `${hit.you ? 'You' : 'Agent'}: ${hit.snippet} · ${e.name} · away`,
          run: () => { landOn(e.id, s.id, hit.seq, query); openSessionRef.current(e.id, s); },
        });
      }
    }
    return results();
  }, [envs, client]);

  /** Every way this chat, its work or its folder can go somewhere else. */
  const moveJobs = (e: Environment, s: Session): MoveJob[] => {
    const at = [{ kind: 'env' }, { kind: 'session', session: s }] as MainView[];
    // Inside the chat, Back returns to the chat. From the sidebar, Back returns to the sidebar.
    const show = (v: MainView) => (onTop(e.id, s.id) ? push(v) : navigate([...at, v], e.id));
    const real = !s.quick && !!s.cwd && !s.id.startsWith('found:') && !s.id.startsWith('pane:');
    const jobs: (MoveJob | false)[] = [
      canChangeFolder(s) && { id: 'folder', label: 'Another folder', hint: 'The chat works in the folder that you pick.', icon: 'folder', off: !e.online, run: () => show({ kind: 'chat-folder', session: s }) },
      canMove(e, s) && { id: 'machine', label: 'Another machine', hint: 'The chat goes there with its messages.', icon: 'machine', run: () => setMoveChat({ envId: e.id, s }) },
      real && !s.external && !s.brain && s.engine !== 'shell' && { id: 'task', label: canMove(e, s) ? 'Send the task to another machine' : 'Another machine',
        hint: 'A new chat there gets the task.', icon: 'transfer', off: !e.online, run: () => show({ kind: 'transfer', cwd: s.cwd, session: s }) },
      real && { id: 'send', label: 'Send the folder', hint: 'Copy the files to another machine.', icon: 'folder', off: !e.online, run: () => show({ kind: 'transfer', cwd: s.cwd }) },
    ];
    return jobs.filter((job): job is MoveJob => !!job);
  };
  const askMove = (e: Environment, s: Session) => moveJobs(e, s).length ? () => setMoveAsk({ envId: e.id, s }) : undefined;

  // The sidebar's ⋯: the machine screen's three, plus carrying on. The list
  // is reloaded either way, so a row that would not go stays and says so.
  const threadActions = (e: Environment, s: Session) => {
    const act = async (method: string, params: object) => {
      try { await client.rpc(e.id, method, params, 20_000); return true; }
      catch (err) { setScreenNote({ text: `Helm could not change ${s.title} on ${e.name}. ${errorMessage(err)}` }); return false; }
      finally { loadSessions(e.id); }
    };
    // A finished chat carries on in a fresh one: no handoff file, the new
    // agent reads where this one stopped with `helm pickup` (pickup.js).
    const done = !s.adopted && !s.quick && !!s.cwd && !s.id.startsWith('found:') && !['working', 'blocked'].includes(s.status);
    return {
      onContinue: done ? () => setNewChat({ envId: e.id, folder: s.cwd,
        draft: `Continue the work of the chat "${s.title}". Run \`helm pickup ${s.id}\` first.` }) : undefined,
      onRename: (title: string) => act('session.title', { id: s.id, title }),
      // A chat Helm has no record of (a found CLI chat, a terminal pane) has nothing to pin.
      onPin: /^(pane:|found:)/.test(s.id) ? undefined : () => act('session.pin', { id: s.id, pinned: !s.pinnedAt }),
      // Archiving is a tap on a small ⋯ menu item and the row just goes:
      // say what happened and leave the way back in reach.
      onArchive: async () => { if (await act('session.archive', { id: s.id, archived: !s.archived }) && !s.archived) setArchiveUndo({ envId: e.id, s }); },
      onDelete: () => act('session.kill', { id: s.id }),
      onMove: askMove(e, s),
      onBrowserTabs: hasBrowserTabs(s) ? () => setBrowserTabsOf({ envId: e.id, s }) : undefined,
    };
  };

  const env = envs.find((e) => e.id === selected) ?? null;
  /** The machine open before Home, where Home's box starts. */
  const lastMachine = useRef<string | null>(null);
  if (selected) lastMachine.current = selected;
  const view = stack[stack.length - 1];
  const viewSession = view.kind === 'session'
    ? (sessions[selected ?? ''] ?? []).find(s => s.id === view.session.id) ?? view.session : null;
  // A quick chat's scratch folder is not a place anyone would start in again.
  const inQuick = !!viewSession?.quick || (view.kind === 'start' && !!view.quick);
  // A chat in its own worktree: "here" is the repo the worktree came from.
  const currentFolder = inQuick ? undefined
    : viewSession ? viewSession.chatWorktree?.repo ?? viewSession.worktreeHome ?? viewSession.cwd
    : view.kind === 'start' || view.kind === 'transfer' ? view.cwd
    : view.kind === 'verify' ? view.path
    : view.kind === 'new' || view.kind === 'browse' || view.kind === 'transfer-browse' ? view.path ?? '~'
    : undefined;

  useEffect(() => {
    if (selected && currentFolder) rememberChatFolder(selected, currentFolder);
  }, [selected, currentFolder, rememberChatFolder]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== 'n') return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      // From a quick chat, "the same place" is another quick chat.
      const target = selected && inQuick ? { envId: selected, quick: true }
        : selected && currentFolder ? { envId: selected, folder: currentFolder } : lastFolder;
      setPalette(false);
      setNewChat(target ?? {});
    };
    // Capture before a focused terminal handles the key as terminal input.
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [selected, currentFolder, inQuick, lastFolder]);

  /** Pin or unpin the open chat; null when the screen shows no chat. */
  const togglePin = env && viewSession ? () => {
    const pin = threadActions(env, viewSession).onPin;
    if (pin) void pin();
    else setScreenNote({ text: `Helm did not start "${viewSession.title}", so it cannot pin it.` });
  } : null;
  const pinOpenChat = useRef(togglePin);
  pinOpenChat.current = togglePin;
  // Ctrl/Cmd+Shift+P pins or unpins the open chat, also from its terminal.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyP' || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.isComposing
          || !pinOpenChat.current || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) pinOpenChat.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  useViewingReport(client, view, selected);

  /**
   * The tab's title answers "is anything waiting" from the app switcher
   * alone, and names the thread a notification lands on - the one place a
   * session's name matters outside the app itself.
   */
  const blockedCount = envs.reduce((n, e) =>
    n + (sessions[e.id] ?? []).filter((s) => listedThread(s) && s.engine !== 'shell' && !s.archived && needsAttention(s)).length, 0);
  useEffect(() => {
    const parts: string[] = [];
    if (view?.kind === 'session') parts.push(view.session.title);
    else if (view?.kind === 'env' && env) parts.push(env.name);
    if (blockedCount) parts.unshift(`${blockedCount} waiting`);
    if (!conn.online) parts.push('offline');
    document.title = parts.length ? `${parts.join(' · ')} · helm` : 'helm';
    return () => { document.title = 'helm'; };
  }, [view, env?.id, blockedCount, conn.online]);

  /**
   * What an offline machine last said about itself.
   *
   * The snapshot is merged on whichever machine answers - usually the
   * always-on home - so asking any live machine yields every machine's
   * last-known sessions, timestamped. It is re-read while the app is open
   * rather than once: a laptop that went to sleep ten minutes ago has a
   * fresher memory than the file that booted the app.
   */
  const firstOnline = envs.find((e) => e.online)?.id;
  // Its only reader is the "last known" section on a machine that cannot be
  // asked - when nothing is down, the answer would arrive and be thrown away.
  const offlineIds = envs.filter((e) => !e.online).map((e) => e.id).sort().join(',');
  useEffect(() => {
    if (!conn.online || !firstOnline || !offlineIds) { setSnap(null); return; }
    let stale = false;
    // Only the machines that cannot be asked, and only when that changed:
    // the whole snapshot each minute filled a slow link (brain.js snapshotReply).
    let have: string | undefined;
    const ask = () => client.rpc<any>(firstOnline, 'brain.snapshot', { cached: true, machines: offlineIds.split(','), ...(have ? { have } : {}) }, 15_000)
      .then((r) => {
        if (stale || r?.unchanged) return;
        if (typeof r?.digest === 'string') have = r.digest;
        if (r?.snapshot) setSnap(r.snapshot);
      })
      .catch(() => {});
    ask();
    const timer = setInterval(() => { if (!document.hidden) ask(); }, 60_000);
    return () => { stale = true; clearInterval(timer); };
  }, [client, conn.online, firstOnline, offlineIds]);

  // Stable per machine. Handed to EnvView, which lists it as an effect
  // dependency: a fresh arrow on every render would repeatedly re-list the
  // sessions.
  const reloadEnv = useCallback(() => {
    if (env) loadSessions(env.id);
  }, [loadSessions, env?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  /** One setting: its page, with its row in sight. With one machine, that machine's page opens at once. */
  const openSetting = (place: SettingsPlace, row?: string) => {
    aimAt(row);
    const only = envs.length === 1 ? envs[0].id : undefined;
    if (place === 'brain') void openBrain([{ kind: 'app-settings' }]);
    else if (place === 'usage' || place === 'dashboard') navigate([{ kind: 'app-settings' }, { kind: place }]);
    else if (place === 'app-settings') navigate([{ kind: place }]);
    else if (place === 'machine') navigate([{ kind: 'app-settings' }, { kind: 'machines' }, ...(only ? [{ kind: 'settings' } as const] : [])], only);
    // Beside the list, one page replaces another: Back leaves Settings at once.
    else (besideNow.current ? restate : navigate)([{ kind: 'app-settings' }, { kind: place }]);
  };
  const besideNow = useRef(false);
  const openEnv = (id: string) => {
    // The one screen can also be the Dashboard or another page of its own.
    if (id === nav.current.selected && nav.current.stack.length === 1 && nav.current.stack[0].kind === 'env') return;
    navigate([{ kind: 'env' }], id);
  };
  const attentionVisit = useRef(0);
  // Reached from callbacks made earlier (the search box), so they always open with today's screens.
  const openSessionRef = useRef<(envId: string, s: Session) => void>(() => {});
  const openSession = (envId: string, s: Session, reviewChildren = false) => {
    if (s.id.startsWith('found:')) {
      // The tap is the look. Opening a chat Helm did not start can be slow
      // or fail, and the "new" tick stayed until it had opened.
      if (markSeen(s.id)) client.rpc(envId, 'session.seen', { id: s.id }).catch(() => { /* an older machine: this device still knows */ });
      void resumeFound(envId, s);
      return;
    }
    navigate([{ kind: 'env' }, { kind: 'session', session: s, reviewChildren: reviewChildren ? ++attentionVisit.current : undefined }], envId);
  };
  openSessionRef.current = openSession;
  // A sidebar row keeps its handlers while its chat is unchanged, so an
  // update to one chat redraws that row, not every row in the sidebar.
  // The handlers call today's functions, never the ones the row was made with.
  const rowLatest = useRef({ openSession, threadActions });
  rowLatest.current = { openSession, threadActions };
  const rowCalls = useRef(new WeakMap<Session, { env: Environment; onOpen: () => void; actions: ReturnType<typeof threadActions> }>());
  const rowCallsFor = (e: Environment, s: Session) => {
    const known = rowCalls.current.get(s);
    // Which actions a row has depends on its machine too (Move needs it online).
    if (known?.env === e) return known;
    // Each action the row has now, calling the newest version of itself.
    type Actions = ReturnType<typeof threadActions>;
    const actions = Object.fromEntries(Object.entries(threadActions(e, s)).map(([key, act]) => [key, act
      && ((...args: unknown[]) => (rowLatest.current.threadActions(e, s)[key as keyof Actions] as ((...args: unknown[]) => unknown) | undefined)?.(...args))])) as Actions;
    const made = { env: e, onOpen: () => rowLatest.current.openSession(e.id, s), actions };
    rowCalls.current.set(s, made);
    return made;
  };
  // The pushed record already holds the change. Asking for every chat again
  // here downloaded a whole list for each update to the open chat.
  const onSessionChanged = (envId: string) => (s: Session) => {
    recordSession(envId, s);
    let changed = false;
    const next = nav.current.stack.map((v) => {
      if (v.kind !== 'session' || v.session.id !== s.id || sameSession(v.session, s)) return v;
      changed = true;
      return { ...v, session: { ...v.session, ...s, recovery: s.recovery } };
    });
    if (changed) restate(next);
  };
  const push = (v: MainView) => navigate([...nav.current.stack, v]);
  const goHome = () => {
    if (nav.current.selected === null && nav.current.stack.length === 1 && nav.current.stack[0].kind === 'env') return;
    navigate([{ kind: 'env' }], null);
  };

  // A chat that was starting in the background is up: open it in place of
  // its placeholder, or, if nobody is looking and nothing was written, let
  // it go the way an unused chat does.
  const chatStarted = useRef<(chat: StartingChat) => void>(() => {});
  chatStarted.current = (chat) => {
    if (chat.state !== 'started' || !chat.session) return;
    const session = chat.session;
    loadSessions(chat.envId);
    const top = nav.current.stack.at(-1);
    if (nav.current.selected === chat.envId && top?.kind === 'starting' && top.startId === chat.id) {
      restate([...nav.current.stack.slice(0, -1), { kind: 'session', session }]);
    } else if (!chat.message && !chat.draft.trim()) void discardUnused(chat.envId, session.id, chat.id);
    forgetChat(chat.id);
  };
  useEffect(() => onStartingChat((chat) => chatStarted.current(chat)), []);
  const toldStarts = useRef('');
  useEffect(() => {
    const restored = restoreStartingChats(client, envs.filter(e => e.online).map(e => e.id));
    // This runs with every change of the machine list. Say a problem once.
    const problem = startingChatsError();
    if (problem && problem !== toldStarts.current) setError(problem);
    toldStarts.current = problem;
    const latest = restored.sort((a, b) => b.since - a.since)[0];
    if (latest && nav.current.stack.at(-1)?.kind === 'env') {
      navigate([{ kind: 'env' }, { kind: 'starting', startId: latest.id }], latest.envId);
    }
  }, [client, envs]);
  const back = () => {
    // One history entry per push, so any stack deeper than its root has
    // somewhere to pop to. At the root there is no such entry; there the ‹
    // means "back to the machine list" on a phone and nothing on desktop.
    if (nav.current.depth > 0) history.back();
    else if (nav.current.stack.length > 1) restate([{ kind: 'env' }]);
    else if (!wide) restate([{ kind: 'env' }], null);
  };

  /** Whether this chat is still the one on screen. A slow machine answers after the owner moved on. */
  const onTop = (envId: string, id: string) => {
    const top = nav.current.stack.at(-1);
    return nav.current.selected === envId && top?.kind === 'session' && top.session.id === id;
  };
  /** True while the owner has not gone anywhere since this was called. */
  const stillHere = () => {
    const { depth, selected: at, stack: views } = nav.current;
    const kind = views.at(-1)?.kind;
    return () => nav.current.depth === depth && nav.current.selected === at && nav.current.stack.at(-1)?.kind === kind;
  };

  const openRelatedSession = (envId: string, session: Session) => {
    loadSessions(envId);
    const current = nav.current.stack.at(-1);
    if (nav.current.selected === envId && current?.kind === 'session') {
      if (current.session.delegation?.parentId === session.id) {
        let parentIndex = -1;
        nav.current.stack.forEach((v, index) => {
          if (v.kind === 'session' && v.session.id === session.id) parentIndex = index;
        });
        const steps = nav.current.stack.length - 1 - parentIndex;
        if (parentIndex >= 0 && steps > 0 && nav.current.depth >= steps) history.go(-steps);
        // A restored or directly opened child has no parent entry to pop.
        // Replace it so Back cannot send the owner straight into it again.
        else restate([{ kind: 'env' }, { kind: 'session', session }], envId);
        return;
      }
      if (session.delegation?.parentId === current.session.id) {
        navigate([...nav.current.stack, { kind: 'session', session }], envId);
        return;
      }
    }
    navigate([{ kind: 'env' }, { kind: 'session', session }], envId);
  };

  const agentsOf = (id: string) => (sessions[id] ?? []).filter((s) => listedThread(s) && s.engine !== 'shell' && !s.archived);
  const workingThreadsOn = (machine: Environment) =>
    machine.online ? agentsOf(machine.id).filter((thread) => !needsAttention(thread) && runningThread(thread)) : [];
  const waitingCountOn = (machine: Environment) => agentsOf(machine.id).filter(s => needsAttention(s)).length;

  /**
   * Turning a recording into words, on whichever machine can.
   *
   * The key lives on a machine, never on this device, so the device's job is
   * to find a machine that has one. The session's own machine first - it is
   * already connected and probably nearest - then any other that is online
   * and says it can. That fallback is not hypothetical: the owner's VM is the
   * always-on machine and its Groq key is the one that was expired, so the
   * laptop is what answers.
   */
  /**
   * Continue a conversation that was started at a keyboard.
   *
   * Opening reads the exact conversation without starting or stopping an
   * agent. Sending later hands the conversation to Helm when its CLI is idle.
   */
  const [resuming, setResuming] = useState<string | null>(null);
  const resumeFound = async (envId: string, s: Session) => {
    if (resuming) return;
    setResuming(s.id);
    setError('');
    const waiting = stillHere();
    try {
      const r = await client.rpc<{ session: Session }>(envId, 'session.resume', {
        engine: s.engine, account: (s as any).account,
        id: s.engineSessionId, cwd: s.cwd,
      }, 60_000);
      loadSessions(envId);
      if (waiting()) navigate([...nav.current.stack, { kind: 'session', session: r.session }], envId);
    } catch (e: any) {
      setError(errorMessage(e, { fallback: 'Helm cannot continue this chat. Try again.' }));
    } finally { setResuming(null); }
  };

  const voiceEnvs = envs.filter((e) => e.online && e.info.voice);
  /**
   * Speech to text runs on this device: it calls Groq itself with the key a
   * machine handed over once (see voice.ts). A machine is only asked for the
   * key, or - when the direct call cannot be made - to transcribe as before,
   * the quickest one to reach first and the chat's own machine on a tie.
   */
  const transcribeVia = (preferred?: string) => {
    if (!voiceEnvs.length && !keptVoice()) return undefined;
    const byReach = () => {
      const speed = (id: string) => client.latency(id) ?? Infinity;
      return [...voiceEnvs].sort((a, b) => speed(a.id) - speed(b.id)
        || Number(b.id === preferred) - Number(a.id === preferred));
    };
    let asking: Promise<DirectVoice | null> | null = null;
    /** The key of the nearest machine that has one other than those Groq refused. */
    const fetchKey = (refused: string[] = []) => asking ??= (async () => {
      for (const e of byReach()) {
        try {
          const v = await client.rpc<DirectVoice>(e.id, 'voice.direct', {}, 20_000);
          if (refused.includes(v.key)) continue;
          keepVoice(v);
          return v;
        } catch { /* an older machine, or no key there */ }
      }
      return null;
    })().finally(() => { asking = null; });
    const run = async (audio: Blob, mime: string) => {
      const refused: string[] = [];
      let direct = keptVoice() ?? await fetchKey();
      while (direct) {
        try { return await groqDirect(direct, audio, mime); }
        catch (err: any) {
          if (err?.status !== 401 && err?.status !== 403) break;
          // Groq refused this key. Another machine can have a good one.
          refused.push(direct.key);
          keepVoice(null);
          direct = await fetchKey(refused);
        }
      }
      if (refused.length) {
        const names = byReach().map((e) => e.name).join(' and ');
        throw Object.assign(new Error(`Groq refused the dictation key${names ? ` on ${names}` : ''}. Replace it.`), { fix: 'voice-key' });
      }
      const data = toBase64(await audio.arrayBuffer());
      let last = '';
      for (const e of byReach()) {
        try {
          const r = await client.rpc<{ text: string }>(e.id, 'voice.transcribe', { audio: data, mime }, 60_000);
          return r.text;
        } catch (err: any) { last = errorMessage(err, { fallback: 'Helm cannot convert the recording to text.' }); }
      }
      throw new Error(last || 'No machine can convert this recording to text.');
    };
    // While you speak: fetch the key if this device has none yet, and time
    // the machines in case the direct call has to fall back.
    const warm = () => {
      if (keptVoice()) return () => {};
      void fetchKey();
      const stops = voiceEnvs.map((e) => client.watchLatency(e.id));
      return () => stops.forEach((stop) => stop());
    };
    return Object.assign(run, { warm });
  };

  // The brain always belongs to the VM, even while it is asleep. Saved
  // sessions are signposts until that machine's live list arrives.
  const brainEnv = brainHost(envs);
  const [remembered, setRemembered] = useState<RememberedBrain[]>(loadBrains);
  const [brainOpening, setBrainOpening] = useState(false);
  useEffect(() => {
    let next = remembered;
    for (const e of brainEnv ? [brainEnv] : []) {
      const list = sessions[e.id];
      if (!list || !e.online) continue; // no fresh answer from the brain host
      const s = list.find((x) => x.brain) ?? null;
      const had = next.find((b) => b.envId === e.id);
      if (s) {
        if (had && had.session.id === s.id && had.session.model === s.model
          && had.session.status === s.status) continue;
        saveBrain(e.id, s);
        next = [...next.filter((b) => b.envId !== e.id), { envId: e.id, session: s }];
      } else if (had) {
        forgetBrain(e.id);
        next = next.filter((b) => b.envId !== e.id);
      }
    }
    if (next !== remembered) setRemembered(next);
  }, [brainEnv, sessions, remembered]);

  /** This machine's brain, live record if there is one and signpost if not. */
  const brainOn = (envId: string): Session | null =>
    (sessions[envId] ?? []).find((s) => s.brain)
    ?? remembered.find((b) => b.envId === envId)?.session
    ?? null;

  const openBrain = async (from: MainView[] = []) => {
    if (!brainEnv || brainOpening) return;
    const s = brainOn(brainEnv.id);
    if (!s) { (from.length && besideNow.current ? restate : navigate)([...from, { kind: 'brain' }], brainEnv.id); return; }
    if (!brainEnv.online) { navigate([...from, { kind: 'session', session: s }], brainEnv.id); return; }
    setBrainOpening(true);
    setError('');
    const waiting = stillHere();
    try {
      const r = await client.rpc<{ session: Session }>(brainEnv.id, 'brain.open', {}, 60_000);
      rememberBrain(brainEnv.id, r.session);
      loadSessions(brainEnv.id);
      if (waiting()) navigate([...from, { kind: 'session', session: r.session }], brainEnv.id);
    } catch (e: any) { setError(errorMessage(e, { fallback: 'Helm cannot open its brain. Try again.' })); }
    finally { setBrainOpening(false); }
  };
  /** The brain's row on Home: it left the sidebar, which is only an inbox now. */
  const brainRow = (): HomeBrain | undefined => {
    const s = brainEnv && brainOn(brainEnv.id);
    if (!brainEnv || !s) return;
    const news = brainOpening ? 'opening'
      : waitsForOwner(s) ? 'needs you'
      : brainEnv.online && runningThread(s) ? busyWord(s.status, s.compacting)
      : !brainEnv.online ? 'offline' : undefined;
    return {
      where: `${brainEnv.name} · ${engineOf(s.engine).label}`,
      engine: engineOf(s.engine).cls, news, disabled: brainOpening, onOpen: () => void openBrain(),
    };
  };
  /** What Settings says about it: nothing once it runs. */
  const brainWord = !brainEnv ? 'Needs a VM' : brainOn(brainEnv.id) ? undefined : 'Not set up';
  const rememberBrain = (envId: string, s: Session) => {
    saveBrain(envId, s);
    setRemembered((prev) => [...prev.filter((b) => b.envId !== envId), { envId, session: s }]);
  };
  const dropBrain = (envId: string) => {
    forgetBrain(envId);
    setRemembered((prev) => prev.filter((b) => b.envId !== envId));
  };

  const [teams, setTeams] = useState<Teams>({});
  const publishTeam = useCallback((key: string, team?: Teams[string]) => {
    setTeams(old => {
      if (old[key] === team) return old;
      const next = { ...old };
      if (team) next[key] = team;
      else delete next[key];
      return next;
    });
  }, []);
  const roots = envs.flatMap((e) => agentsOf(e.id).filter(needsAttention).map((s) => ({ env: e, s })));
  const blocked = attentionRows(roots, teams, envs);
  // Home is one list across every machine: what needs you, and what is
  // running. A brain has its own place under "brains".
  const everyone = envs.flatMap((e) => agentsOf(e.id).filter((s) => !s.brain).map((s) => ({ env: e, s })));
  const byNewest = (a: { s: Session }, b: { s: Session }) => (b.s.updatedAt ?? 0) - (a.s.updatedAt ?? 0);
  const runningNow = everyone.filter(({ env: machine, s: thread }) => machine.online && !needsAttention(thread) && runningThread(thread)).sort(byNewest);
  // Ctrl/Cmd+Shift+E opens a terminal, next to Shift+B for the browser (T is
  // the browser's own "reopen tab" and cannot be taken). From a chat it is
  // that chat's folder; the same key in a terminal goes back to where you
  // were. A terminal already open there is reused, so a running build or
  // server is never cut off.
  //
  // A new terminal is on screen at once, saying it is opening, and becomes
  // the terminal when its machine answers - or says why it could not.
  const terminalOpened = useRef<(t: StartingTerminal) => void>(() => {});
  terminalOpened.current = (t) => {
    loadSessions(t.envId);
    const top = nav.current.stack.at(-1);
    if (t.session && nav.current.selected === t.envId && top?.kind === 'terminal-opening' && top.openId === t.id) {
      restate([...nav.current.stack.slice(0, -1), { kind: 'session', session: t.session }]);
    }
  };
  /** `inPlace`: from a terminal, the new one takes its place in the history. */
  const newTerminal = useRef<(envId: string, cwd: string, inPlace?: boolean) => void>(() => {});
  newTerminal.current = (envId, cwd, inPlace = false) => {
    const t = beginTerminal(client, envId, cwd, (done) => terminalOpened.current(done));
    const view: MainView = { kind: 'terminal-opening', openId: t.id };
    if (inPlace) restate([...nav.current.stack.slice(0, -1), view]);
    else navigate([{ kind: 'env' }, view], envId);
  };
  /** Back to the newest terminal on a machine (or the one in `cwd`), else a new one there. */
  const openTerminalOn = useCallback((envId: string, cwd = '~', inFolder = false) => {
    const open = (sessions[envId] ?? []).filter(ownTerminal).sort(byRecent);
    const reuse = inFolder ? open.find((s) => s.cwd === cwd) : open[0];
    if (reuse) { openSession(envId, reuse); return; }
    newTerminal.current(envId, cwd);
  }, [sessions, openSession]);
  openTerminal.current = openTerminalOn;
  // The machine this window runs on, when it is one of yours: the laptop's
  // own app window is served by the laptop at a loopback address.
  // Helm restarts on every update, and the window can open from its cache
  // while Helm is down, so a failed ask is tried again until Helm answers.
  // The answer is the machine id, null from an older machine that does not
  // say, or undefined when Helm did not answer.
  const [hereId, setHereId] = useState<string | null>(null);
  const hereAsk = useRef<Promise<string | null | undefined> | null>(null);
  const findHere = useCallback((): Promise<string | null | undefined> => {
    if (!LOOPBACK_HOST.test(location.hostname)) return Promise.resolve(null);
    hereAsk.current ??= fetch(`${location.origin}/api/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
      .then((r) => r.ok ? r.json() : undefined)
      .then((health) => {
        if (!health) return undefined;
        const id = typeof health.machine === 'string' ? health.machine : null;
        if (id) setHereId(id);
        return id;
      })
      .catch(() => undefined)
      .finally(() => { hereAsk.current = null; });
    return hereAsk.current;
  }, []);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => void findHere().then((id) => { if (!stopped && id === undefined) timer = setTimeout(ask, 3000); });
    ask();
    return () => { stopped = true; clearTimeout(timer); };
  }, [findHere]);
  // Ctrl/Cmd+Alt+T: a new terminal right away, like a desktop's own key.
  // On the machine you are in; with none chosen, this computer when the app
  // runs on one of your machines, else where you last used a terminal, else
  // the first machine that is on.
  const instantTerminal = useRef<() => void>(() => {});
  instantTerminal.current = () => {
    const online = envs.filter((e) => e.online);
    const current = nav.current.stack.at(-1);
    const global = !current || (inSettings(current) || ['usage', 'dashboard', 'dot', 'brain', 'models'].includes(current.kind))
      && !(current.kind === 'usage' && current.envId);
    const chosen = !global && nav.current.selected !== autoPicked.current ? nav.current.selected : null;
    const lastUsed = (e: Environment) => Math.max(0, ...(sessions[e.id] ?? []).filter(ownTerminal).map((s) => s.updatedAt ?? 0));
    const machine = online.find((e) => e.id === chosen)
      ?? online.find((e) => e.id === hereId)
      ?? [...online].sort((a, b) => lastUsed(b) - lastUsed(a)).find((e) => lastUsed(e) > 0)
      ?? online[0];
    if (!machine) return;
    const chat = current?.kind === 'session' && !current.session.quick && current.session.engine !== 'shell' && machine.id === chosen ? current.session : null;
    newTerminal.current(machine.id, chat?.cwd || '~');
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyT' || !(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey || event.isComposing
          || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      instantTerminal.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // Ctrl/Cmd+Alt+S opens or closes Settled. A folded sidebar unfolds with
  // Settled open, since the shelf is not on show there.
  const [settledCommand, setSettledCommand] = useState<{ n: number; to?: boolean }>({ n: 0 });
  const toggleSettled = useRef<() => void>(() => {});
  toggleSettled.current = () => {
    const folded = wide && sidebarCollapsed;
    if (folded) collapseSidebar(false);
    setSettledCommand(({ n }) => ({ n: n + 1, to: folded ? true : undefined }));
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyS' || !(event.ctrlKey || event.metaKey) || !event.altKey || event.shiftKey || event.isComposing
          || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      toggleSettled.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // Ctrl/Cmd+Shift+R: pick a machine, see and use its screen in its own
  // window. Inside Helm only: in a browser tab it replaces hard reload.
  const [screenPicker, setScreenPicker] = useState(false);
  const [screenNote, setScreenNote] = useState<{ text: string; busy?: boolean } | null>(null);
  const [screenSetup, setScreenSetup] = useState<{ envId: string; name: string; packages: string[]; canInstall: boolean; keys?: boolean; busy?: boolean } | null>(null);
  // Each machine says first whether its screen can open, so the menu
  // lists those first and tells why for the rest.
  const [screenReadiness, setScreenReadiness] = useState<Record<string, ScreenReady>>({});
  const askScreen = useRef<() => Promise<void>>(async () => {});
  askScreen.current = async () => {
    setPalette(false);
    const here = hereId ?? await findHere();
    if (!here) {
      setScreenNote({ text: 'Screens open in the Helm app on a computer with Helm. This window does not run on one of your machines.' });
      return;
    }
    const others = envs.filter((e) => e.id !== here);
    setScreenReadiness(Object.fromEntries(others.map((e) => [e.id, { state: 'checking' } as ScreenReady])));
    for (const e of others) {
      void screenReady(client, { machine: e.id, name: e.name, online: !!e.online })
        .then((ready) => setScreenReadiness((now) => ({ ...now, [e.id]: ready })));
    }
    setScreenPicker(true);
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyR' || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.isComposing
          || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      void askScreen.current();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  const openScreenOn = useCallback(async (envId: string, withoutKeys = false) => {
    const env = envs.find((e) => e.id === envId);
    const here = envs.find((e) => e.id === hereId);
    if (!env || !here) return;
    setScreenPicker(false);
    if (env.id === here.id) { setScreenNote({ text: `You use ${env.name} now. Pick another machine to see its screen.` }); return; }
    setScreenNote({ text: `Opening the screen of ${env.name}…`, busy: true });
    const r = await openScreen(client, { machine: env.id, name: env.name, here: here.id, hereName: here.name, withoutKeys });
    if ('needs' in r) { setScreenNote(null); setScreenSetup({ envId: env.id, name: env.name, packages: r.packages, canInstall: r.canInstall, keys: r.keys }); return; }
    if ('error' in r) { setScreenNote({ text: r.error }); return; }
    const shown = await showScreen(client, here.id, r.url, env.id);
    setScreenNote(shown ? null : { text: `Helm could not open a window for the screen of ${env.name}. Allow pop-ups for Helm, then try again.` });
  }, [envs, hereId, client]);
  const setUpScreen = useCallback(async () => {
    if (!screenSetup) return;
    const { envId, name } = screenSetup;
    setScreenSetup({ ...screenSetup, busy: true });
    try {
      await client.rpc(envId, 'screen.setup', {}, 20 * 60_000);
      setScreenSetup(null);
      await openScreenOn(envId);
    } catch (err: any) {
      setScreenSetup(null);
      setScreenNote({ text: `${name} could not set up its screen: ${err.message}` });
    }
  }, [screenSetup, client, openScreenOn]);
  // Ctrl/Cmd+Shift+T: pick a device, land in its terminal. Only the Helm app
  // window gets this key; an ordinary browser tab keeps it for "reopen tab".
  const [terminalPicker, setTerminalPicker] = useState<'input' | 'dialog' | null>(null);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyT' || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.isComposing
          || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      setPalette(false);
      setTerminalPicker('input');
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.code !== 'KeyE' || !(event.ctrlKey || event.metaKey) || !event.shiftKey || event.altKey || event.isComposing
          || document.querySelector('[aria-modal="true"]')) return;
      event.preventDefault();
      event.stopPropagation();
      const current = nav.current.stack.at(-1);
      if ((current?.kind === 'session' && current.session.engine === 'shell') || current?.kind === 'terminal-opening') { history.back(); return; }
      const envId = nav.current.selected ?? envs.find((e) => e.online)?.id;
      if (!envId) return;
      const chat = current?.kind === 'session' && !current.session.quick ? current.session : null;
      openTerminalOn(envId, chat?.cwd || '~', !!chat);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [envs, openTerminalOn]);
  // A thread that stops working leaves "running" for "done" rather than
  // vanishing from the sidebar. Keep the latest three days in date order;
  // older work stays available on its machine and through search.
  //
  // Only machines that are on, like Working: a machine that is off is known
  // here only from what this device happened to save the last time it saw
  // it, so each phone and computer counted a different, frozen list. Until
  // the live machine list arrives (or with no connection at all) the saved
  // lists are all there is, and they show, marked as saved.
  // A chat that cloned a repo stays listed before its first message: the
  // owner leaves it while the repo comes down and comes back to it here. So
  // does a chat with unsent words: this row is the only way back to them.
  const doneNow = everyone.filter(({ env: machine, s }) => ((s.driver || s.adopted) && (hasMessages(s) || !!s.clone || writtenHere(machine.id, s.id)) || s.nativeCli && s.alive && !s.blank)
    && (machine.online || !liveEnvsSeen.current)
    && settledThread(s)
    && tick - (s.updatedAt ?? 0) < DONE_FOR_MS).sort(byNewest);
  const savedIn = (list: typeof doneNow) => list.some(({ env }) => !env.online || !liveListsSeen.current.has(env.id));
  useSeenVersion();
  const isOpen = ({ env: e, s }: { env: Environment; s: Session }) => selected === e.id && view.kind === 'session' && view.session.id === s.id;
  const homeRow = (x: { env: Environment; s: Session }, slim = false) => {
    const calls = rowCallsFor(x.env, x.s);
    return <HomeRow envId={x.env.id} key={x.s.id} s={x.s} machine={x.env.name} slim={slim} note={unsentIn.has(`${x.env.id}:${x.s.id}`) ? 'Not sent yet' : undefined} selected={isOpen(x)} onOpen={calls.onOpen} actions={calls.actions} />;
  };
  // A chat you have open is a chat you have seen, including what it finishes while you watch.
  const openId = view.kind === 'session' ? view.session.id : null;
  const openStamp = everyone.find(({ s }) => s.id === openId)?.s;
  // The sidebar is an inbox. Finished holds the chats that stopped since you
  // last looked. The open chat stays there while you read it or prompt it
  // again; it goes to Settled when you open something else (owner, 2026-10-30).
  const reviewing = useRef<{ open: string | null; keep: boolean }>({ open: null, keep: false });
  if (reviewing.current.open !== openId) reviewing.current = { open: openId, keep: false };
  if (openStamp && (isUnread(openStamp) || !settledThread(openStamp))) reviewing.current.keep = true;
  const finishedNow = doneNow.filter(({ s }) => isUnread(s) || (s.id === openId && reviewing.current.keep));
  const finishedSet = new Set(finishedNow);
  const settledNow = doneNow.filter((x) => !finishedSet.has(x));
  // Pinned chats sit above every other shelf, whatever they are doing, and
  // leave the other shelves (owner, 2026-10-31). The newest pin is on top.
  // The waiting box still sees them; the folded rail and Ctrl+Tab put them first.
  type Row = { env: Environment; s: Session };
  const unpinned = (x: Row) => !x.s.pinnedAt;
  const dismissalFor = ({ env, s, lead }: AttentionRow) => {
    if (!waitsForOwner(s) && !lead && (needsRecovery(s) || needsCloneRetry(s))) {
      return { label: 'Dismiss error', run: () => dismissError(client, env.id, s) };
    }
    const helper = lead && !waitsForOwner(s);
    if (!helper && !s.team?.failed) return;
    const owner = lead ?? { env, s };
    const label = helper ? 'Dismiss all helper failures in this chat'
      : s.team?.failed === 1 ? 'Dismiss helper failure' : 'Dismiss helper failures';
    return { label, run: async () => {
      await client.rpc(owner.env.id, 'session.dismiss-child-failures', { id: owner.s.id });
      await Promise.all((owner.s.remoteHelpers ?? []).filter(h => !h.archived && h.team?.failed)
        .map(h => client.rpc(h.machine, 'session.dismiss-child-failures', { id: h.id })));
    } };
  };
  const waiting = ({ env: e, s, lead }: AttentionRow) => ({
    dismissal: dismissalFor({ env: e, s, lead }),
    envId: e.id, machine: e.name, s, current: isOpen({ env: e, s }),
    online: conn.online && e.online && !s.offline,
  });
  const pickNeed = (row: Row) => setIslandPick({
    envId: row.env.id, id: row.s.id, at: Date.now(), requestKey: waitingKey(waiting(row)),
  });
  const needRow = (row: AttentionRow) => {
    const { env: e, s, lead } = row;
    const owner = lead ?? row;
    return <NeedCard key={rowId(row)} s={s} machine={e.name} selected={isOpen(row)}
      onOpen={() => openSession(e.id, s)} onPick={() => pickNeed(row)}
      onReview={() => openSession(owner.env.id, owner.s, true)}
      helperFailure={!!lead && !waitsForOwner(s) && !!s.recovery}
      actions={rowCallsFor(e, s).actions}
      dismissal={dismissalFor(row)} />;
  };
  const byId = new Map(blocked.map(row => [rowId(row), row]));
  const pinnedNow = everyone.filter(({ env: machine, s }) => !!s.pinnedAt && (machine.online || !liveEnvsSeen.current || needsAttention(s)))
    .sort((a, b) => (b.s.pinnedAt ?? 0) - (a.s.pinnedAt ?? 0));
  const pinnedNeed = (x: Row) => byId.get(rowId(x)) ?? blocked.find(r => r.root && rowId(r.root) === rowId(x));
  const needShelf = blocked.filter(x => unpinned(x) && !(x.root?.s.pinnedAt && pinnedNeed(x.root) === x));
  const finishedShelf = finishedNow.filter(unpinned);
  const runningShelf = runningNow.filter(unpinned);
  const settledShelf = settledNow.filter(unpinned);
  const pinnedRow = (x: Row) => {
    const need = pinnedNeed(x);
    return need ? needRow(need) : homeRow(x, !runningThread(x.s));
  };
  // Alt+1, Alt+2 and Alt+3 open the top chat of Finished, Running and
  // Settled, in sidebar order. The folded rail then shows the pinned chats
  // and the picked group: Needs you with Finished (the default), Running on
  // its own, or Settled. Ctrl+Tab and Ctrl+Shift+Tab walk exactly what is
  // shown, top to bottom, pinned chats as ordinary rows (owner, 2026-11-01).
  const shelves = { finished: finishedShelf, running: runningShelf, settled: settledShelf };
  type Group = keyof typeof shelves;
  const [pickedShelf, setPickedShelf] = useState<Group>('finished');
  type RailRow = Row & { need: boolean; word: string; cls: string };
  const railRowsFor = (group: Group): RailRow[] => [
    ...pinnedNow.map((x) => pinnedNeed(x) ? { ...pinnedNeed(x)!, need: true, word: 'needs you', cls: 'rail-need' }
      : finishedNow.includes(x) ? { ...x, need: false, word: 'finished', cls: 'rail-finished' }
      : runningNow.includes(x) ? { ...x, need: false, word: 'working', cls: 'rail-working' }
      : { ...x, need: false, word: 'pinned', cls: 'rail-settled' }),
    ...(group === 'settled' ? settledShelf.map((x) => ({ ...x, need: false, word: 'settled', cls: 'rail-settled' }))
      : group === 'running' ? runningShelf.map((x) => ({ ...x, need: false, word: 'working', cls: 'rail-working' })) : [
        ...needShelf.map((x) => ({ ...x, need: true, word: 'needs you', cls: 'rail-need' })),
        ...finishedShelf.map((x) => ({ ...x, need: false, word: 'finished', cls: 'rail-finished' })),
      ]),
  ];
  const railRows = railRowsFor(pickedShelf);
  const openRailRow = ({ env: e, s, need }: RailRow) =>
    need ? pickNeed({ env: e, s }) : openSession(e.id, s);
  // The keys always open the chat itself, also one that needs you: the answer
  // box would stop the next Ctrl+Tab (owner, 2026-12-25).
  const openWalked = ({ env: e, s }: Row) => openSession(e.id, s);
  const walk = useRef({ rows: railRowsFor, open: openWalked });
  walk.current = { rows: railRowsFor, open: openWalked };
  const shelfOf = useRef<(x: Row) => Group | null>(() => null);
  shelfOf.current = (x) => {
    const has = (list: Row[]) => list.some((y) => y.s.id === x.s.id && y.env.id === x.env.id);
    return has(settledShelf) ? 'settled' : has(runningShelf) ? 'running' : has(needShelf) || has(finishedShelf) ? 'finished' : null;
  };
  const tops = useRef(shelves);
  tops.current = shelves;
  const picked = useRef(pickedShelf);
  picked.current = pickedShelf;
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || document.querySelector('[aria-modal="true"]:not(.island)')) return;
      const jump = event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey
        ? ({ Digit1: 'finished', Digit2: 'running', Digit3: 'settled' } as const)[event.code as 'Digit1'] : undefined;
      const step = event.key === 'Tab' && event.ctrlKey && !event.metaKey && !event.altKey;
      if (!jump && !step) return;
      const current = nav.current.stack.at(-1);
      const isCurrent = ({ env, s }: Row) => env.id === nav.current.selected && current?.kind === 'session' && s.id === current.session.id;
      if (jump) {
        // Capture before a composer or a terminal takes the key.
        event.preventDefault();
        event.stopPropagation();
        setPickedShelf(jump);
        const top = tops.current[jump][0];
        if (top && !isCurrent(top)) walk.current.open(top);
        return;
      }
      // In a terminal, Ctrl+Tab walks that machine's terminals (SessionView).
      if (current?.kind === 'session' && current.session.engine === 'shell') return;
      const open = current?.kind === 'session' && nav.current.selected
        ? { env: { id: nav.current.selected } as Environment, s: current.session } : null;
      // The group of the open chat; a pinned chat keeps the last pick.
      const group = (open && shelfOf.current(open)) || picked.current;
      if (group !== picked.current) setPickedShelf(group);
      const list = walk.current.rows(group);
      if (!list.length) return;
      event.preventDefault();
      event.stopPropagation();
      const index = list.findIndex(isCurrent);
      const next = index < 0 ? (event.shiftKey ? list.length - 1 : 0)
        : (index + (event.shiftKey ? -1 : 1) + list.length) % list.length;
      if (index !== next) walk.current.open(list[next]);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);
  // The machine keeps the look too, so the tick clears on every device.
  // Only a finish the machine has not seen yet needs telling: each tell is
  // saved and sent to every screen, and a working chat changes every second.
  // A hidden page has seen nothing; it tells when it is back in sight.
  const pageHidden = usePageHidden();
  useEffect(() => {
    if (!openId || !selected || !openStamp || pageHidden || !unseenFinish(openStamp)) return;
    if (markSeen(openId)) client.rpc(selected, 'session.seen', { id: openId }).catch(() => { /* an older machine: this device still knows */ });
  }, [openId, openStamp?.updatedAt, openStamp?.status, openStamp?.seenAt, pageHidden]);
  // Chats this device opened before its machine kept the look: hand each
  // over once, so a chat read here stops showing as new everywhere else.
  const handedOver = useRef(new Set<string>());
  const doneKey = doneNow.map(({ s }) => `${s.id}:${s.updatedAt}:${s.seenAt}`).join();
  useEffect(() => {
    for (const { env: machine, s } of doneNow) {
      if (!machine.online || handedOver.current.has(s.id) || (s.seenAt ?? 0) >= (s.updatedAt ?? 0)) continue;
      if (seenHere(s.id) < (s.updatedAt ?? 0)) continue;
      handedOver.current.add(s.id);
      client.rpc(machine.id, 'session.seen', { id: s.id }).catch(() => { /* an older machine: this device still knows */ });
    }
  }, [doneKey]);

  // On a phone the two panes are one screen at a time: the main pane is shown
  // once a machine is selected, and every view - the brain included - belongs
  // to one.
  // Usage across every machine is a main-pane view that belongs to no machine,
  // so it has to open the main pane on a phone without one being selected -
  // and what devices hold keys, and the settings they live under, belong to
  // no machine either.
  const showMain = wide || view.kind === 'quick' || !!selected || view.kind === 'usage' || view.kind === 'dashboard' || view.kind === 'dot' || inSettings(view);
  // With room, a page of Settings sits beside the list of all of them.
  const beside = roomy && stack[0]?.kind === 'app-settings' && (inSettings(view) || view.kind === 'brain' || view.kind === 'settings' || view.kind === 'models');
  besideNow.current = beside;
  const inFrame = (screen: ReactNode) => !beside ? screen : <div className="set-frame">
    <SettingsNav client={client} envs={envs} brain={brainWord} onBack={back} onOpen={openSetting} onUnpair={() => setUnpairing(true)}
      here={view.kind === 'app-settings' ? 'owner' : view.kind === 'settings' ? 'machines' : view.kind === 'models' ? 'network-settings' : view.kind} />
    <BesideList.Provider value={stack.length <= 2}><div className="set-pane">{screen}</div></BesideList.Provider>
  </div>;

  // Honest connection words. A dropped socket with a hub that still answers
  // HTTP is "reconnecting", quietly; only a long silence from everything
  // deserves red.
  const downFor = downSince ? Date.now() - downSince : 0;
  const status = calmConn.online ? 'live' : conn.reachable ? 'reconnecting' : downFor > 12_000 ? 'offline' : 'connecting';

  const hasOnlineMachine = envs.some((e) => e.online);
  const homeMachines = envs.map((e) => ({ env: e, running: workingThreadsOn(e).length, waiting: e.online ? waitingCountOn(e) : 0 }));

  return (
    <div className="shell">
      <aside className={`sidebar${!showMain ? ' showing' : ''}${wide && sidebarCollapsed ? ' collapsed' : ''}`}>
        <SidebarScene look={header} ready={listReady}>
          <div className="bar side">
            {/* The logo goes home: on a wide screen the machines overview,
                on a phone this list. Nothing else leaves a machine. */}
            <div className="brand">
              <button type="button" className="brand-home" onClick={goHome} title="Home" aria-label="Home">
                <b className="wordmark">helm</b>
              </button>
            </div>
            {status !== 'live' && (
              <span className={`conn ${status}`} title={conn.error ? errorMessage(conn.error) : status} role="status">
                <i />{status}
              </span>
            )}
            <span className="side-tools">
              <button
                className="iconbtn settings-toggle" title="Settings" aria-label="Settings"
                onClick={() => navigate([{ kind: 'app-settings' }])}
              ><Gear /></button>
              <button
                className="iconbtn collapse-toggle"
                title={sidebarCollapsed ? 'Expand sidebar (Ctrl+S)' : 'Collapse sidebar (Ctrl+S)'}
                aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'} aria-keyshortcuts="Control+S Meta+S"
                onClick={() => collapseSidebar(!sidebarCollapsed)}
              ><Icon name="sidebar" size={17} /></button>
            </span>
          </div>
          <div className="side-actions">
            <button
              type="button" className="home-search" onClick={() => setPalette(true)}
              aria-label="Search chats, machines, and folders" aria-keyshortcuts="/ Control+K Meta+K"
              title="Search chats, machines, and folders"
            >
              <Icon name="search" size={17} />
              <span className="grow">Search<span className="search-detail"> anything</span></span>
            </button>
            {!wide && (
              <button
                type="button" className="home-search terminal" onClick={() => setTerminalPicker('dialog')}
                disabled={!hasOnlineMachine} aria-haspopup="dialog"
              >
                <Icon name="terminal" size={18} />
                Terminal
              </button>
            )}
            <button
              type="button" className="home-search new" onClick={() => startNew()}
              disabled={!hasOnlineMachine}
              aria-label="New chat" aria-keyshortcuts="Control+N Meta+N Control+Shift+N Meta+Shift+N Control+Shift+O Meta+Shift+O" title="New chat (Ctrl+N); in current folder (Ctrl+Shift+N)"
            >
              <Icon name="plus" size={20} />
            </button>
          </div>
        </SidebarScene>

        {/* Folded, the sidebar keeps the inbox: a new chat, the pinned chats,
            then each chat that needs you or finished - or, after Alt+2, each
            working chat; after Alt+3, each settled chat - as its agent's mark. */}
        {wide && sidebarCollapsed && (
          <nav className="side-rail" aria-label="Active chats">
            <button
              type="button" className="iconbtn rail-new" onClick={() => setNewChat({})}
              disabled={!hasOnlineMachine} aria-label="New chat" title="New chat (Ctrl+N)"
            ><Icon name="plus" size={17} /></button>
            {railRows.map((row) => {
              const { env: e, s, word, cls } = row;
              const open = isOpen({ env: e, s });
              return (
                <button
                  key={`${e.id}:${s.id}`} type="button" className={`rail-chat ${cls}${open ? ' active' : ''}`}
                  aria-current={open ? 'page' : undefined} aria-label={`${s.title}, ${e.name}, ${word}`} title={`${s.title}\n${e.name} · ${word}`}
                  onClick={() => openRailRow(row)}
                >
                  <EngineMark engine={engineOf(s.engine).cls} />
                  <i className="rail-dot" aria-hidden="true" />
                </button>
              );
            })}
          </nav>
        )}

        <div className="scroll">
          <div className="side-pad">
            {!showMain && sends.notices.slice(-1).map(job => <SendNotice key={job.id} job={job}
              onDismiss={() => sends.store.dismiss(job.id)} onOpen={() => {
                sends.store.dismiss(job.id);
                navigate([{ kind: 'env' }, { kind: 'transfer', cwd: job.source.path, jobId: job.id }], job.source.machineId);
              }} />)}
            <ErrorBar calm text={status !== 'offline' ? '' : navigator.onLine === false ? 'This device has no internet connection.'
              : 'Your machines do not answer. Helm tries again by itself.'} />

            {envs.map(e => e.online && e.info.chatListNotice && <ChatListNotice key={`${e.id}:${e.info.chatListNotice.id}`} client={client} env={e} />)}

            {pinnedNow.length > 0 && (
              <Fold
                shelf defaultOpen title="Pinned" count={pinnedNow.length} remember="sidebar:pinned"
                note={savedIn(pinnedNow) ? 'saved' : undefined}
                peek={pinnedNow.some(isOpen) ? <div className="rows plain">{pinnedNow.filter(isOpen).map(pinnedRow)}</div> : undefined}
              >
                <div className="rows plain">{pinnedNow.map(pinnedRow)}</div>
              </Fold>
            )}

            {needShelf.length > 0 && (
              <Fold shelf attention defaultOpen title="Needs you" count={needShelf.length} remember="sidebar:needs">
                {needShelf.map(needRow)}
              </Fold>
            )}

            {finishedShelf.length > 0 && (
              <Fold
                shelf defaultOpen title="Finished" count={finishedShelf.length} remember="sidebar:finished"
                note={savedIn(finishedShelf) ? 'saved' : undefined}
                peek={finishedShelf.some(isOpen) ? <div className="rows plain">{finishedShelf.filter(isOpen).map((x) => homeRow(x, true))}</div> : undefined}
              >
                <div className="rows plain">{finishedShelf.map((x) => homeRow(x, true))}</div>
              </Fold>
            )}

            {runningShelf.length > 0 && (
              <Fold
                shelf defaultOpen title="Running" count={runningShelf.length} remember="sidebar:working"
                peek={runningShelf.some(isOpen) ? <div className="rows plain">{runningShelf.filter(isOpen).map((x) => homeRow(x))}</div> : undefined}
              >
                <div className="rows plain">{runningShelf.map((x) => homeRow(x))}</div>
              </Fold>
            )}

            {/* A first open, or every chat gone: say so, and where to start.
                Only once a machine has answered, so loading never looks like
                nothing. Search and Dashboard list the machines. */}
            {!envs.length && !error && (
              <div className="rows plain">
                <div className="empty quiet">
                  You have no machines yet.
                  <div className="note">Run <code>helm add pc</code> on a machine in your network.</div>
                </div>
              </div>
            )}
            {everyone.length === 0 && envs.some((e) => e.online && (liveListsSeen.current.has(e.id) || e.id in sessions)) && (
              <div className="rows plain">
                <div className="empty quiet" role="status">
                  You have no chats yet.
                  <div className="note">Select New chat to start.</div>
                  {envs.length === 1 && envs[0].online && <FirstCodexLogin key={envs[0].id} client={client} env={envs[0]} />}
                </div>
              </div>
            )}

            <LiveSendActivity store={sends.store} onOpen={(job) => navigate([
              { kind: 'env' }, { kind: 'transfer', cwd: job.source.path, jobId: job.id },
            ], job.source.machineId)} />

            {/* Setup, spend and pairing are a page of their own now - the
                gear up top. */}
            <ErrorBar text={error} onClose={() => setError('')} />
            {envError && status !== 'offline' && <p className="note" role="status">{envs.length ? 'Helm shows saved chats and is reconnecting.' : 'Helm is connecting to your machines.'}</p>}
          </div>
          {/* Settled sits at the foot of the sidebar, folded at first: the
              chats you already looked at (owner, 2026-10-30). */}
          <div className="side-pad side-bottom">
            {settledShelf.length > 0 && (
              <Fold
                shelf title="Settled" count={settledShelf.length} remember="sidebar:settled-folded" command={settledCommand}
                note={savedIn(settledShelf) ? 'saved' : undefined}
                peek={settledShelf.some(isOpen) ? <div className="rows plain">{settledShelf.filter(isOpen).map((x) => homeRow(x, true))}</div> : undefined}
              >
                <PagedRows
                  items={settledShelf} isSelected={isOpen} row={(x) => homeRow(x, true)}
                  first={SETTLED_FIRST} step={SETTLED_STEP}
                />
              </Fold>
            )}
          </div>
        </div>
      </aside>

      <section className={`main${showMain ? ' showing' : ''}`}>
        {sends.notices.slice(-1).map(job => <SendNotice key={job.id} job={job}
          onDismiss={() => sends.store.dismiss(job.id)} onOpen={() => {
            sends.store.dismiss(job.id);
            navigate([{ kind: 'env' }, { kind: 'transfer', cwd: job.source.path, jobId: job.id }], job.source.machineId);
          }} />)}
        {view.kind !== 'transfer' && sends.running.length > 0 && <div className="send-mobile-status">
          <button className="linkish" onClick={() => {
            const job = sends.running[0];
            navigate([{ kind: 'env' }, { kind: 'transfer', cwd: job.source.path, jobId: job.id }], job.source.machineId);
          }}>{sends.running.length > 1 ? `${sends.running.length} sends in progress`
            : `Sending to ${sends.running[0].target.name} · View`}</button>
        </div>}
        <MachineUpdateNotice envs={envs} onOpen={() => push({ kind: 'updates' })} />
        {inFrame(view.kind === 'app-settings' && !beside ? (
          <SettingsView client={client} envs={envs} brain={brainWord} onBack={back} onOpen={openSetting} onUnpair={() => setUnpairing(true)} />
        ) : view.kind === 'appearance' ? (
          <AppearanceView onBack={back} onHeader={() => setEditHeader(true)} headerLabel={headerLabel} />
        ) : view.kind === 'keys' ? (
          <KeysView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'voice' ? (
          <VoiceView client={client} envs={envs} onBack={back} onSaved={markVoice} />
        ) : view.kind === 'connection' ? (
          <ConnectionView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'machines' ? (
          <MachinesView envs={envs} onBack={back} onOpen={id => navigate([{ kind: 'app-settings' }, { kind: 'machines' }, { kind: 'settings' }], id)} />
        ) : view.kind === 'usage' ? (
          <UsageView client={client} envs={envs} initialEnvId={view.envId} onBack={back} />
        ) : view.kind === 'dot' ? (
          <DotView client={client} host={dotHost} onBack={back} />
        ) : view.kind === 'dashboard' ? (
          <DashboardView client={client} envs={envs} machines={homeMachines} onBack={back} onOpenMachine={openEnv} onUsage={() => push({ kind: 'usage' })} />
        ) : view.kind === 'devices' ? (
          <DevicesView client={client} onBack={back} noPhoneApp={view.noPhoneApp} />
        ) : view.kind === 'updates' ? (
          <UpdatesView client={client} envs={envs} onBack={back} onRefresh={loadEnvs} onOpenSession={openSession} />
        ) : view.kind === 'guests' ? (
          <GuestAccess client={client} envs={envs} onBack={back} />
        ) : view.kind === 'links' ? (
          <LinksView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'schedules' ? (
          <SchedulesView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'tools' ? (
          <ToolsView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'owner' || view.kind === 'app-settings' ? (
          <OwnerView client={client} envs={envs} onBack={back} />
        ) : view.kind === 'network-settings' ? (
          <NetworkSettings
            client={client} envs={envs} onBack={back}
            onOpen={(envId, account) => navigate([{ kind: 'app-settings' }, { kind: 'network-settings' }, { kind: 'models', account }], envId)}
          />
        ) : !showMain ? null : !env || view.kind === 'quick' ? (
          <Home
            needs={blocked.length ? blocked.map(needRow) : null}
            client={client} near={lastMachine.current} onBack={!wide ? back : undefined}
            place={!wide && view.kind === 'quick' ? view.place : undefined} last={lastFolder}
            onOtherFolder={(envId) => setNewChat({ envId, pick: true })} onFolder={rememberChatFolder}
            onDot={dotHost ? () => push({ kind: 'dot' }) : undefined}
            machines={homeMachines}
            onDashboard={() => push({ kind: 'dashboard' })}
            brain={brainRow()}
            onOpenMachine={openEnv}
            onStart={(info, run, message) => {
              const chat = beginChat(client, info, run);
              if (message) sendWhenReady(chat.id, message);
              navigate([{ kind: 'env' }, { kind: 'starting', startId: chat.id }], info.envId);
            }}
          />
        ) : view.kind === 'brain' ? (
          <BrainView
            key={env.id}
            client={client} env={env} brain={brainOn(env.id)} onBack={back}
            // Replaces this screen rather than stacking on it: choosing a
            // network brain happens once, and going back to a form offering
            // to start the thing you just started is nonsense.
            onStarted={(s) => {
              rememberBrain(env.id, s);
              loadSessions(env.id);
              restate([{ kind: 'session', session: s }], env.id);
            }}
            onReplaced={() => loadSessions(env.id)}
          />
        ) : view.kind === 'env' ? (
          <EnvView
            needs={list => {
              const ids = new Set(list.map(s => s.id));
              const rows = blocked.filter(x => x.env.id === env.id && ids.has(x.s.id)
                || x.root?.env.id === env.id && ids.has(x.root.s.id));
              return rows.length ? rows.map(needRow) : null;
            }}
            key={env.id}
            client={client} env={env} wide={wide} onBack={back}
            sendJobs={sends.done} sendTarget={envs.find(e => e.id !== env.id && e.name.toLowerCase() === 'vm')?.name ?? envs.find(e => e.id !== env.id && e.online)?.name}
            sessions={(sessions[env.id] ?? []).filter(listedThread)} reload={reloadEnv}
            remembered={env.online ? undefined : snap?.machines?.[env.id]?.sessions.filter((s) => listedThread(s)
              && !(sessions[env.id] ?? []).some(known => known.id === s.id))}
            rememberedAt={env.online ? undefined : snap?.machines?.[env.id]?.at}
            onResume={(s) => resumeFound(env.id, s)} resuming={resuming}
            onNewSession={() => startNew(env.id)}
            onAddProject={() => push({ kind: 'browse' })}
            onIntegrations={() => push({ kind: 'integrations' })}
            onSendProject={(cwd) => push(cwd ? { kind: 'transfer', cwd } : { kind: 'transfer-browse' })}
            onCheckProject={(path) => push({ kind: 'verify', path })}
            onStart={(cwd) => push({ kind: 'start', cwd })}
            onSettings={() => push({ kind: 'settings' })}
            onUsage={() => push({ kind: 'usage', envId: env.id })}
            onOpen={(s) => push({ kind: 'session', session: s })}
            onNewTerminal={() => newTerminal.current(env.id, '~')}
            onScreen={env.id === hereId ? undefined : () => { if (hereId) void openScreenOn(env.id); else void askScreen.current(); }}
          />
        ) : view.kind === 'integrations' ? (
          <IntegrationsView key={env.id} client={client} env={env} onBack={back} onOpenSession={(s) => openSession(env.id, s)} />
        ) : view.kind === 'starting' ? (
          <StartingChatView key={view.startId} client={client} env={env} startId={view.startId} onBack={back}
            onOpen={session => push({ kind: 'session', session })} onChooseFolder={() => setNewChat({ envId: env.id, replaces: view.startId })}
            onSwitchAccount={folder => setNewChat({ envId: env.id, folder: folder ?? undefined, quick: !folder, replaces: view.startId })} />
        ) : view.kind === 'terminal-opening' ? (
          <StartingTerminalView key={view.openId} client={client} env={env} openId={view.openId} onBack={back} />
        ) : view.kind === 'native-agent' ? (
          <NativeAgentView key={`${env.id}:${view.parent.id}:${view.agent.id}`} client={client} env={env} parent={view.parent} agent={view.agent} onBack={back} />
        ) : view.kind === 'settings' ? (
          <EnvSettings
            client={client} env={env} onBack={back}
            onRenamed={loadEnvs} onSpins={() => navigate([{ kind: 'app-settings' }, { kind: 'links' }])}
            onEdit={(account) => push({ kind: 'models', account })}
          />
        ) : view.kind === 'models' ? (
          <ModelPrefsView client={client} env={env} account={view.account} onBack={back} />
        ) : view.kind === 'new' ? (
          <Browse
            client={client} env={env} path={view.path} onBack={back}
            title="New chat" action="Pick this folder"
            onInto={(path) => push({ kind: 'new', path })}
            onPick={(cwd) => push({ kind: 'start', cwd })}
            onQuick={() => push({ kind: 'start', cwd: '', quick: true })}
          />
        ) : view.kind === 'browse' ? (
          <Browse
            client={client} env={env} path={view.path} onBack={back}
            title="Add project" action="Add this project" onSend={(cwd) => push({ kind: 'transfer', cwd })}
            onInto={(path) => push({ kind: 'browse', path })}
            onPick={async (cwd) => {
              await client.rpc<{ project: Project }>(env.id, 'project.save', { path: cwd }, 20_000);
              restate([{ kind: 'env' }]);
            }}
          />
        ) : view.kind === 'chat-folder' ? (
          <Browse
            client={client} env={env} path={view.path} onBack={back}
            title="Chat folder" action="Use this folder"
            onInto={(path) => push({ kind: 'chat-folder', session: view.session, path })}
            onPick={async (cwd) => {
              const r = await client.rpc<{ session: Session }>(env.id, 'session.folder', { id: view.session.id, cwd, all: !view.session.quick }, view.session.quick ? 180_000 : 30_000);
              onSessionChanged(env.id)(r.session);
              loadSessions(env.id);
              const stack = nav.current.stack;
              let at = stack.length;
              while (at > 0 && stack[at - 1].kind === 'chat-folder') at--;
              restate(at > 0 ? stack.slice(0, at) : [{ kind: 'env' }, { kind: 'session', session: r.session }]);
            }}
          />
        ) : view.kind === 'transfer-browse' ? (
          <Browse
            client={client} env={env} path={view.path} onBack={back}
            title="Send" action="Send this folder" sendFiles
            onInto={(path) => push({ kind: 'transfer-browse', path })}
            onPick={(cwd) => push({ kind: 'transfer', cwd })}
          />
        ) : view.kind === 'transfer' ? (
          <TransferView
            key={`${env.id}:${view.cwd}`}
            client={client} source={env} envs={envs} folder={view.cwd} session={view.session} jobId={view.jobId} onBack={back}
            onJob={(job) => restate([...nav.current.stack.slice(0, -1), { kind: 'transfer', cwd: job.source.path, jobId: job.id }])}
            onAgain={() => restate([...nav.current.stack.slice(0, -1), { kind: 'transfer', cwd: view.cwd }])}
            onOpenFolder={(targetId, path) => navigate([{ kind: 'env' }, { kind: 'browse', path }], targetId)}
            onStartChat={(targetId, path) => navigate([{ kind: 'env' }, { kind: 'start', cwd: path }], targetId)}
            onOpenSession={(targetId, session) => navigate([
              { kind: 'env' }, { kind: 'session', session },
            ], targetId)}
          />
        ) : view.kind === 'verify' ? (
          <VerifyView
            client={client} env={env} folder={view.path} onBack={back}
            onOpenSession={(envId, session) => navigate([
              { kind: 'env' }, { kind: 'session', session },
            ], envId)}
          />
        ) : view.kind === 'start' ? (
          <Start
            client={client} env={env} cwd={view.cwd} quick={view.quick} onBack={back}
            onStarted={(s) => {
              loadSessions(env.id);
              // The browsing chain collapses into the session it produced:
              // this entry is replaced so back lands on the folder picker,
              // not on a form for a session that already exists.
              restate([{ kind: 'env' }, { kind: 'session', session: s }]);
            }}
          />
        ) : (view.session.driver || (sessions[env.id] ?? []).find((s) => s.id === view.session.id)?.driver) ? (
          <DrivenSession
            key={`${env.id}:${view.session.id}`}
            chatTerminals={{ list: sessions[env.id], reload: () => loadSessions(env.id), onFull: (t) => openSession(env.id, t) }}
            client={client} env={env} machines={envs} conn={calmConn} onTranscribe={transcribeVia(env.id)} reviewChildren={view.reviewChildren}
            onMove={viewSession ? askMove(env, viewSession) : undefined}
            onNewChat={pickFolder => setNewChat({ envId: env.id, quick: !pickFolder && view.session.quick,
              folder: pickFolder || view.session.quick ? undefined : chatFolder(view.session) })}
            onFolder={viewSession && canChangeFolder(viewSession) ? () => push({ kind: 'chat-folder', session: viewSession }) : undefined}
            session={(sessions[env.id] ?? []).find((s) => s.id === view.session.id) ?? view.session}
            onBack={back}
            onSettings={() => navigate([{ kind: 'brain' }], env.id)}
            onOpenSession={(s, envId) => openRelatedSession(envId ?? env.id, s)}
            onOpenNative={(agent) => push({ kind: 'native-agent', parent: view.session, agent })}
            onOpenMachineSession={openSession}
            onClosed={() => { if (view.session.brain) dropBrain(env.id); loadSessions(env.id); if (onTop(env.id, view.session.id)) back(); }}
            onArchived={() => { loadSessions(env.id); if (onTop(env.id, view.session.id)) back(); }}
            onSession={onSessionChanged(env.id)}
          />
        ) : (
          <SessionView
            key={`${env.id}:${view.session.id}`}
            chatTerminals={{ list: sessions[env.id], reload: () => loadSessions(env.id), onFull: (t) => openSession(env.id, t) }}
            client={client} env={env} machines={envs} onTranscribe={transcribeVia(env.id)}
            onMove={viewSession ? askMove(env, viewSession) : undefined}
            session={(sessions[env.id] ?? []).find((s) => s.id === view.session.id) ?? view.session}
            terminals={(sessions[env.id] ?? []).filter(ownTerminal).sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0))}
            onSwitch={(s) => restate([...nav.current.stack.slice(0, -1), { kind: 'session', session: s }])}
            onOpenNative={(agent) => push({ kind: 'native-agent', parent: view.session, agent })}
            onNewTerminal={async () => newTerminal.current(env.id, '~', true)}
            onBack={back}
            onClosed={() => {
              // A closed terminal leaves the list now, before its machine answers.
              if (view.session.engine === 'shell') removeSession(env.id, view.session.id);
              loadSessions(env.id);
              if (!onTop(env.id, view.session.id)) return;
              // Closing one terminal of several lands on a neighbour, not the machine.
              const next = view.session.engine === 'shell'
                ? (sessions[env.id] ?? []).filter((s) => ownTerminal(s) && s.id !== view.session.id).sort(byRecent)[0]
                : undefined;
              if (next) restate([...nav.current.stack.slice(0, -1), { kind: 'session', session: next }]);
              else back();
            }}
            onArchived={() => { loadSessions(env.id); if (onTop(env.id, view.session.id)) back(); }}
            onSession={onSessionChanged(env.id)}
          />
        ))}
      </section>

      {roots.filter(({ s }) => s.team?.blocked || s.team?.failed).map(row =>
        <WatchHelpers key={rowId(row)} client={client} row={row} publish={publishTeam} />)}
      <WaitingIsland
        client={client} ping={islandPing} pick={islandPick}
        items={blocked.map(waiting)}
        onOpen={(envId, s) => openSession(envId, s, !waitsForOwner(s) && !needsRecovery(s) && !needsCloneRetry(s) && !!(s.team?.blocked || s.team?.failed))}
      />

      {browserTabsOf && envs.some((e) => e.id === browserTabsOf.envId) && (
        <BrowserTabs client={client} env={browserTabsOf.envId} sessionId={browserTabsOf.s.id} title={browserTabsOf.s.title}
          online={!!envs.find((e) => e.id === browserTabsOf.envId)?.online} onClose={() => setBrowserTabsOf(null)} />
      )}
      {moveAsk && envs.some((e) => e.id === moveAsk.envId) && (
        <MoveMenu title={moveAsk.s.title} jobs={moveJobs(envs.find((e) => e.id === moveAsk.envId)!, moveAsk.s)} onClose={() => setMoveAsk(null)} />
      )}
      {moveChat && envs.some((e) => e.id === moveChat.envId) && (
        <MoveChat client={client} source={envs.find((e) => e.id === moveChat.envId)!} machines={envs}
          session={(sessions[moveChat.envId] ?? []).find((s) => s.id === moveChat.s.id) ?? moveChat.s}
          onClose={() => { loadSessions(moveChat.envId); setMoveChat(null); }} onOpen={openSession} />
      )}
      {archiveUndo && (
        <div className="undo" role="status">
          <span className="undo-text">Archived <b>{archiveUndo.s.title}</b></span>
          <button onClick={() => {
            const { envId, s } = archiveUndo; setArchiveUndo(null);
            client.rpc(envId, 'session.archive', { id: s.id, archived: false }, 20_000).catch((err) => setScreenNote({ text: `Helm could not bring back ${s.title}. ${errorMessage(err)}` })).finally(() => loadSessions(envId));
          }}>Undo</button>
        </div>
      )}
      {editHeader && <SidebarEditor value={header} close={() => setEditHeader(false)} save={saveHeader} />}
      {palette && <Palette items={paletteItems()} search={searchSaid} onClose={() => setPalette(false)} engineOf={engineOf} />}
      {screenPicker && <Palette heading="Open a screen" placeholder="Pick a machine" engineOf={engineOf}
        none="No other machine is online. A screen shows another machine, not this one."
        onClose={() => setScreenPicker(false)}
        items={envs.filter((e) => e.id !== hereId)
          .map((e) => ({ e, ready: screenReadiness[e.id] ?? { state: 'checking' } as ScreenReady }))
          // Machines that can show a screen first, then the rest with the reason.
          .sort((a, b) => Number(a.ready.state === 'off') - Number(b.ready.state === 'off'))
          .map(({ e, ready }) => ({
            id: `screen:${e.id}`, group: 'machine' as const, title: e.name, off: ready.state === 'off',
            sub: ready.state === 'off' ? ready.sub : ready.state === 'checking' ? 'checking…'
              : ready.setup ? 'see and use its desktop · first open sets it up' : 'see and use its desktop',
            keywords: 'device machine screen desktop',
            run: () => { if (ready.state === 'off') setScreenNote({ text: ready.note }); else void openScreenOn(e.id); },
          }))} />}
      {screenSetup && (
        <Confirm stacked enterConfirms busy={screenSetup.busy}
          title={!screenSetup.canInstall ? `${screenSetup.name} needs packages`
            : screenSetup.packages.length ? `Set up the screen of ${screenSetup.name}?` : `Turn on shortcuts for ${screenSetup.name}?`}
          confirmLabel={!screenSetup.canInstall ? 'OK' : screenSetup.packages.length ? 'Set up and open' : 'Turn on shortcuts'}
          busyLabel="Setting up…"
          other={screenSetup.keys && !screenSetup.packages.length ? { label: 'Open without shortcuts', onClick: () => { const { envId } = screenSetup; setScreenSetup(null); void openScreenOn(envId, true); } } : undefined}
          body={screenSetup.canInstall
            ? screenSetup.packages.length
              ? <>Helm installs the missing packages on {screenSetup.name} and builds the screen program. This needs admin rights once and takes 1 to 3 minutes.</>
              : <>Super shortcuts, like Super+T, need admin rights on {screenSetup.name} once. Typing and the mouse work without it.</>
            : <>{screenSetup.name} needs a C++ compiler, make, pkg-config, x264, libwebsockets and the display libraries. Helm cannot install them on this Linux. Install them, then try again.</>}
          onCancel={() => { if (!screenSetup.busy) setScreenSetup(null); }}
          onConfirm={() => { if (screenSetup.canInstall) void setUpScreen(); else setScreenSetup(null); }} />
      )}
      {screenNote && (
        <div className="undo" role="status">
          <span className="undo-text whole">{screenNote.text}</span>
          {!screenNote.busy && <button onClick={() => setScreenNote(null)}>Close</button>}
        </div>
      )}
      {terminalPicker && <Palette heading="Open a terminal" placeholder="Pick a machine" engineOf={engineOf}
        initialFocus={terminalPicker} none="No machines are online."
        onClose={() => setTerminalPicker(null)}
        items={envs.filter((e) => e.online).map((e) => {
          const open = (sessions[e.id] ?? []).filter(ownTerminal).length;
          return { id: `term:${e.id}`, group: 'machine' as const, title: e.name,
            sub: open ? `${open} terminal${open === 1 ? '' : 's'} open` : 'new terminal', keywords: 'device machine terminal shell',
            run: () => openTerminalOn(e.id) };
        })} />}
      {newChat && (
        <NewChat
          key={`${newChat.envId ?? ''}:${newChat.folder ?? ''}:${newChat.quick ? 'quick' : ''}`}
          client={client} envs={envs} envId={newChat.envId} initialFolder={newChat.folder} quick={newChat.quick} near={selected} engineOf={engineOf}
          onDot={dotHost ? () => { setNewChat(null); push({ kind: 'dot' }); } : undefined}
          onFolder={rememberChatFolder}
          onPicked={newChat.pick ? (envId, folder) => { setNewChat(null); restate([{ kind: 'quick', place: { envId, folder } }], null); } : undefined}
          onClose={() => setNewChat(null)}
          onStarting={(info, run) => { const chat = beginChat(client, info, run, newChat.draft, newChat.replaces); navigate([{ kind: 'env' }, { kind: 'starting', startId: chat.id }], info.envId); }}
        />
      )}
      {help && <ShortcutsHelp onClose={() => setHelp(false)} />}

      {unpairing && (
        <Confirm
          title="Sign out this device?"
          body={`${unsentWarning(unsentMessages(client))}Helm deletes the saved chats from this browser. Your machines keep them. Sign in again with a saved passkey or a new pairing link. To block access, remove this device in Devices.`}
          confirmLabel="Sign out" danger
          onCancel={() => setUnpairing(false)}
          onConfirm={() => { setUnpairing(false); onSignOut(); }}
        />
      )}
    </div>
  );
}
