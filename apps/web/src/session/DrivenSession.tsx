import { errorMessage, isMissingSavedChat } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { useDismiss } from '../useDismiss';
import { useCallback, useEffect, useMemo, useRef, useState, type SetStateAction } from 'react';
import { Client, chatFolder, type Environment, type Session, type ModelList, type NativeAgent } from '../client';
import { useNow, waitingSince } from '../useNow';
import { LiveComposer, createLiveDraft } from './liveDraft';
import { isImageAttachment, numbered, prepareAttachment } from './image';
import { loadPhoto, withPhotos } from './photos';
import { PhotoLoader } from './TurnPhoto';
import { LeftCommands, leftCommands } from './LeftCommands';
import { PermissionSheet, type QuestionHandle } from './PermissionSheet';
import { TodoStrip, stripTodos } from './Todos';
import { DeliveryStatus, SEND_NOTE_AFTER_MS } from './DeliveryStatus';
import { RecoveryCard } from './RecoveryCard';
import { dismissError, plainProblem } from './problem';
import { useNumberedDelivery } from '../useNumberedDelivery';
import { Controls, trayPrefs, type Kind } from './Controls';
import { Transcript, splitNote, isCompaction } from './Transcript';
import { helmNote } from '@helm/protocol/helm-note';
import { helperMessages } from './agentMessage';
import { useGitStatus } from './gitStatus';
import { changesOf } from './stepWords';
import { expandPastes } from './pasteStore';
import { Confirm, TextPrompt, Sheet } from '../Modal';
import { useDraftStorage } from '../useDraftStorage';
import { UnsavedNote } from '../UnsavedNote';
import { clearDraftSend, draftSend, loadDraft } from '../draftStore';
import { useSentDraft } from './useSentDraft';
import { loadedChat, startedEmpty } from '../startingChats';
import { useDraftImages } from './useDraftImages';
import { recacheCost, recacheWarning } from '@helm/usage/recache';
import type { Transcribe } from './voice';
import { messageDelivery } from '@helm/protocol/message-delivery';
import { newMessageId, retryableDelivery } from '@helm/protocol/reliable-input';
import { canSignIn, money, busyStatus, shownTitle } from '../format';
import { loadModels, peekModels, saveModels } from '../modelCache';
import { followModelRefresh } from '../modelRefresh';
import { useSessionLog } from './useSessionLog';
import { FindBar } from './FindBar';
import { useChatCommands, type ChatCommand } from './chatCommands';
import { landed, messageOf, useLanding, type Hit, type Mark } from './chatFind';
import { HistoryChoice, historySendLabel, useStaleHistory } from './HistoryChoice';
import type { Decision, Item, Permission, Turn } from './types';
import { useThreadTeam } from './TeamSummary';
import { ThreadDetails } from './ThreadDetails';
import { GitDock } from './GitDock';
import { noteStore, readyNotes, withNotes } from './diffNotes';
import { TerminalDock, type ChatTerminals } from './TerminalDock';
import { useChatPanels } from './chatPanels';
import { ExternalSessionNotice } from './ExternalSessionNotice';
import { QueueEdit } from './QueueEdit';
import { BackIcon, Icon } from '../Icon';
import { fadeWhenCut } from '../fadeWhenCut';
import { EmptyChat, useDockLift } from './EmptyChat';
import { CloneCard } from './CloneCard';
import { TaskReturn } from './TaskReturn';
import { LimitsLine } from './LimitsLine';
import { ContextLimit } from './ContextLimit';
import { useAccountLimits } from './useAccountLimits';
import { modeKey, useChatKeys, useDeleteKey } from './chatKeys';
import { Canvas, chatPages, useCanvas } from './Canvas';
import { CanvasContext, type VisualReader, visualPart } from './VisualReply';
import { addSample, streamedChars, tokensPerSecond, type Sample } from './tokenRate';
import { MovedNotice } from './MoveChat';
import { MachineWakeRow } from '../MachineWakeRow';
import { FolderCard } from './FolderCard';
import { BrowserTabs } from './BrowserTabs';

const ENGINE_LABEL: Record<string, string> = {
  claude: 'Claude Code', codex: 'Codex', opencode: 'opencode', opencode2: 'OpenCode 2', devin: 'Devin',
  grok: 'Grok', cursor: 'Cursor', vibe: 'Mistral Vibe', pi: 'Pi', omp: 'OMP',
  agy: 'Antigravity CLI', antigravity: 'Antigravity', gemini: 'Gemini', kimi: 'Kimi', muse: 'Muse',
  webchat: 'Web chat',
};

type Attachment = { name: string; mime: string; data: string; url: string };
/** Words whose send failed after the composer had moved on, kept until sent or dismissed. */
type FailedSend = { id: string; messageId: string; body: string; references: string[]; attachments: Attachment[]; history?: 'compact' | 'full'; error: string; checkReceipt?: boolean; retrying?: boolean; restoredRevision?: number };
const rejectedDelivery = (error: { code?: string; deliveryRejected?: boolean }) => error.deliveryRejected || (!!error.code && !retryableDelivery(error));

/**
 * A headless agent session: the transcript built from helm's own events,
 * the prompt sheet when the agent is waiting, and the model and permission
 * mode changeable from the header while it runs.
 */
const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);

/** The folder of the newest file a chat changed, by its full path. */
function lastEditedDir(turns: Turn[]): string {
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const items = turns[t].items;
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const item = items[i];
      // Only edit steps are read: a command's input is never parsed here.
      if (item.kind !== 'edit' && !(item.kind === 'tool' && EDIT_TOOLS.has(item.name ?? ''))) continue;
      const path = changesOf(item).map((change) => change.path).reverse().find((p) => p?.startsWith('/'));
      if (path) return path.slice(0, path.lastIndexOf('/')) || '/';
    }
  }
  return '';
}

export function DrivenSession({ chatTerminals, client, env, machines, session, conn, onBack, onClosed, onArchived, onSession, onTranscribe, onSettings, onOpenSession, onMove, onFolder, onNewChat, onOpenMachineSession, onOpenNative, reviewChildren }: {
  client: Client; env: Environment; session: Session;
  /** Every machine, for settings that belong to the account and so apply on all of them. */
  machines?: Environment[];
  /** A new attention-card visit opens the child task details, even in the current chat. */
  reviewChildren?: number;
  /** The socket's own health, so a dropped connection shows where it matters. */
  conn?: { online: boolean; reachable: boolean };
  onBack: () => void; onClosed: () => void; onArchived: () => void; onSession: (s: Session) => void;
  /** Absent when no machine in the network holds a Groq key. */
  onTranscribe?: Transcribe;
  /** Only on the brain: the way to what it is made of. */
  onSettings?: () => void;
  /** Open a branch, subagent, or its parent conversation. */
  onOpenSession?: (s: Session, envId?: string) => void;
  /** Open one of Claude Code's own subagents as a read-only chat. */
  onOpenNative?: (agent: NativeAgent) => void;
  /** Ask where this chat, its task or its folder goes. */
  onMove?: () => void;
  onNewChat?: (pickFolder: boolean) => void;
  /** Pick another folder for this chat. Absent where a chat has no folder of its own. */
  onFolder?: () => void;
  onOpenMachineSession?: (machineId: string, session: Session) => void;
  chatTerminals?: ChatTerminals;
}) {
  const numberedDelivery = useNumberedDelivery(client, env);
  const { log, readOutput, error: logError, syncing, earlier, loadingEarlier, loadEarlier, refresh, part, reveal, loadLater, toLatest } = useSessionLog(client, env.id, session.id, { numbered: numberedDelivery });
  // Just up from its placeholder with nothing said: it is empty for certain,
  // so the empty page it already showed stays put while the history loads.
  const [cameUpEmpty] = useState(() => startedEmpty(session.id));
  useEffect(() => { if (log.loaded) loadedChat(session.id); }, [log.loaded, session.id]);
  const loaded = log.loaded || cameUpEmpty;
  const readVisual = useCallback<VisualReader>((ref, page, offset) => client.rpc(env.id, 'session.visual', { id: session.id, ref, ...visualPart(page, offset) }, 60_000), [client, env.id, session.id]);
  // The draft outlives the view: leaving to answer another thread and coming
  // back finds the sentence where it was left, not an empty composer.
  // Typing must not redraw the conversation, so the words live outside this
  // screen's state; only the composer listens to them.
  const storage = useDraftStorage(env.id, session.id);
  const [live] = useState(() => createLiveDraft(storage.initial));
  // Deleted here or on another device: leave the chat once, not twice.
  const closed = useRef(false);
  const closeOnce = useCallback(() => { if (closed.current) return; closed.current = true; onClosed(); }, [onClosed]);
  useEffect(() => { if (session.deleted) closeOnce(); }, [session.deleted, closeOnce]);
  const editRevision = useRef(0);
  const setDraft = useCallback((v: string, messageId?: string) => {
    editRevision.current += 1;
    live.set(v);
    storage.save(v, messageId);
    if (v) wakeAgent.current();
  }, [live, storage.save]);
  const quote = useCallback((words: string) => {
    setDraft(`${[live.get().trimEnd(), words].filter(Boolean).join('\n\n')}\n\n`);
    // After the box has the words: the cursor goes under the quote.
    requestAnimationFrame(() => {
      const box = document.querySelector<HTMLTextAreaElement>('textarea[data-composer]');
      box?.focus({ preventScroll: true });
      box?.setSelectionRange(box.value.length, box.value.length);
      if (box) box.scrollTop = box.scrollHeight;
    });
  }, [live, setDraft]);
  // Its agent went to sleep while the chat stayed open. The first letter wakes
  // it, so the message does not wait for that.
  const wakeAgent = useRef(() => {}), asleep = useRef(false);
  wakeAgent.current = () => {
    if (session.alive !== false) { asleep.current = false; return; }
    if (asleep.current || !env.online) return;
    asleep.current = true;
    client.rpc(env.id, 'session.commands', { id: session.id }, 20_000).catch(() => {});
  };
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const draftFiles = useDraftImages<Attachment>(env.id, session.id);
  const { images: attachments, setImages: setAttachmentsRaw, loading: loadingImages } = draftFiles;
  const setAttachments = useCallback((next: SetStateAction<Attachment[]>) => {
    editRevision.current += 1;
    return setAttachmentsRaw(next);
  }, [setAttachmentsRaw]);
  // A photo starts to travel when it is added, not when its message is sent.
  useEffect(() => { for (const file of attachments) client.sendPhotoEarly?.(env.id, session.id, file); }, [client, env.id, session.id, attachments]);
  const [preparingImages, setPreparingImages] = useState(0);
  const [sendingImages, setSendingImages] = useState(false);
  const [busy, setBusy] = useState(false);
  /** The first words are on their way: the greeting steps aside before the agent echoes them. */
  const [sentFirst, setSentFirst] = useState(false);
  const [menu, setMenu] = useState<null | 'more'>(null);
  const [browserTabs, setBrowserTabs] = useState(false);
  const canvas = useCanvas(client, env, session, !session.brain);
  const panels = useChatPanels(env.id, session.id, canvas, reviewChildren ? 'agents' : null);
  const { details, setDetails } = panels;
  const notes = session.brain ? undefined : noteStore(env.id, session.id);
  const canvasVisuals = useMemo(() => session.brain ? undefined : { shown: canvas.open ? canvas.visual?.ref : undefined, show: canvas.showVisual },
    [session.brain, canvas.open, canvas.visual?.ref, canvas.showVisual]);
  useEffect(() => { if (reviewChildren) setDetails('agents'); }, [reviewChildren]);
  const [reviewNative, setReviewNative] = useState(false);
  const [focusItem, setFocusItem] = useState<{ id: string; visit: number }>();
  // Words shown in the chat: a search result for a moment, or Find in chat.
  const [mark, setMark] = useState<Mark | null>(null);
  const [finding, setFinding] = useState(0);
  const find = useCallback(() => { setMark(null); setFinding(n => n + 1); }, []);
  const closeFind = useCallback(() => {
    setFinding(0); setMark(null);
    if (matchMedia('(hover: hover)').matches) document.querySelector<HTMLElement>('[data-composer]')?.focus({ preventScroll: true });
  }, []);
  const landing = useLanding(env.id, session.id);
  const visit = useRef(0);
  useEffect(() => {
    if (!landing || !log.loaded) return;
    landed(env.id, session.id);
    setFinding(0);
    const slow = setTimeout(() => setNotice('Helm is loading the message.'), 400);
    const lost = () => setError(env.online ? 'Helm cannot find this message. It is no longer in the saved chat.'
      : `This message is not on this device, and ${env.name} is away.`);
    reveal(landing.seq).then(({ event, turns }) => {
      const at = messageOf(turns, event, landing.words);
      if (at) setMark({ ...at, needles: landing.words, nth: 0, visit: ++visit.current, brief: true });
      else lost();
    }, lost).finally(() => { clearTimeout(slow); setNotice(now => now === 'Helm is loading the message.' ? '' : now); });
  }, [landing, log.loaded]);
  const goTo = useCallback(async (hit: Hit, nth: number, words: string) => {
    let at = hit.at ?? null;
    if (hit.seq !== undefined) {
      try { const { event, turns } = await reveal(hit.seq); at = messageOf(turns, event, [words]); }
      catch (e) { setError(errorMessage(e, { machine: env.name })); return false; }
    }
    if (at) setMark({ ...at, needles: [words], nth, visit: ++visit.current });
    return !!at;
  }, [reveal]);
  const [editingQueue, setEditingQueue] = useState<Turn | null>(null);
  const [references, setReferencesRaw] = useState<{ id: string; title: string }[]>([]);
  const setReferences = useCallback((next: SetStateAction<{ id: string; title: string }[]>) => {
    editRevision.current += 1;
    setReferencesRaw(next);
  }, []);
  const [referenceOptions, setReferenceOptions] = useState<{ id: string; title: string }[]>([]);
  const [failedSends, setFailedSends] = useState<FailedSend[]>([]);
  const [confirmResend, setConfirmResend] = useState<Turn | null>(null);
  const failedSendSeq = useRef(0);
  const retryingSends = useRef(new Set<string>());
  const [savedRetry] = useState(() => draftSend(env.id, session.id));
  const retryDraft = useRef<{ revision: number; messageId: string; checkReceipt?: boolean } | null>(savedRetry ? { revision: 0, messageId: savedRetry, checkReceipt: true } : null);
  const editDraftParts = () => {
    if (!retryDraft.current && !draftSend(env.id, session.id)) return;
    retryDraft.current = null;
    clearDraftSend(env.id, session.id);
  };
  const sent = useSentDraft(client, env.id, session.id, () => {
    retryDraft.current = null;
    setDraft('');
    void setAttachments([]);
  });
  const team = useThreadTeam(client, env.id, session.id, session.remoteHelpers);
  // The CLI's own subagents have no Helm session, so they ride on this one.
  const agentCount = team.length + (session.nativeCards?.length ?? 0);
  // A spawn step in the chat opens the helper it started, by the tool call
  // that started it or, for Codex, the thread the step names.
  const nativeCards = session.nativeCards;
  // The screen above passes a new onOpenNative each time it draws. Read
  // through a ref, so every tool row in the chat does not redraw with it.
  const openNative = useRef(onOpenNative);
  openNative.current = onOpenNative;
  const canOpenNative = !!onOpenNative;
  const openAgent = useCallback((item: Item) => {
    const card = canOpenNative && nativeCards?.find((agent) => agent.toolUseId === item.id || (!!item.agent?.id && agent.id === item.agent.id));
    return card ? { card, open: () => openNative.current?.(card) } : null;
  }, [nativeCards, canOpenNative]);
  useEffect(() => {
    let stale = false;
    // The sidebar's own list, as this device holds it: no request.
    (client.sessionsHeld?.(env.id) ?? client.rpc<{ sessions: Session[] }>(env.id, 'session.list', { includeDetected: true })).then((result) => {
      if (!stale) setReferenceOptions((result.sessions ?? []).filter((item) => item.id !== session.id && !!item.driver && !item.archived).map(({ id, title }) => ({ id, title })));
    }).catch(() => {});
    return () => { stale = true; };
  }, [client, env.id, session.id]);
  const openChild = useRef(onOpenSession);
  openChild.current = onOpenSession;
  const canOpenChild = !!onOpenSession;
  const startedHelpers = useMemo(() => team.filter((member) => !member.depth).map(({ session: child, envId }) => ({
    key: `${envId}/${child.id}`, title: child.title, state: child.delegation?.status ?? child.status, at: child.createdAt ?? 0,
    open: canOpenChild && !child.removed ? () => openChild.current?.(child, envId) : undefined,
  })).sort((a, b) => a.at - b.at), [team, canOpenChild]);
  /** The message a branch was asked for from, while the confirmation is up. */
  const [rewinding, setRewinding] = useState<{ turn: Turn; allowed: boolean; restore: boolean; reason?: string } | null>(null);
  const [branching, setBranching] = useState<Turn | null>(null);
  useDismiss(menu !== null, useCallback(() => setMenu(null), []));
  const [options, setOptions] = useState<ModelList | null>(() => peekModels(env.id, session.profileId));
  const [commands, setCommands] = useState<{ name: string; description?: string; source?: string }[]>([]);
  const engine = ENGINE_LABEL[session.engine] ?? session.engine;
  const status = log.loaded ? log.status : session.status;
  // Starting is work in progress too: Stop is the useful button, and a
  // stale problem card from the last run is not.
  const workingChildren = team.filter(({ session: child }) => ['working', 'starting'].includes(child.delegation?.status ?? child.status));
  const offlineWorking = (session.remoteHelpers ?? []).reduce((count, helper) => {
    const host = machines?.find(machine => machine.id === helper.machine);
    const saved = team.find(({ session: child }) => child.id === helper.id)?.session;
    return !helper.archived && (host?.online === false || saved?.offline)
      ? count + Number(helper.team?.background || ['working', 'starting'].includes(helper.status ?? '')) + (helper.team?.working ?? 0) : count;
  }, 0);
  const childrenWorking = !numberedDelivery
    ? !!session.team?.working || workingChildren.length > 0
    : (session.team?.working ?? 0) > offlineWorking || workingChildren.some(({ session: child, envId }) =>
      !child.offline && machines?.find(machine => machine.id === envId)?.online !== false);
  // A repo still coming down is not the agent at work: nothing to stop
  // yet, and the chat reads as a new one you can already write in.
  const settingUp = session.chatWorktree?.setup === 'running';
  const preparing = (!!session.clone && session.clone.state !== 'done') || settingUp;
  const cloning = session.clone?.state === 'cloning';
  const working = (busyStatus(status) && !preparing) || !!session.team?.background || childrenWorking;
  const leftovers = busyStatus(status) || preparing ? [] : leftCommands([{ session, envId: env.id }, ...team]);
  const [reviewingRequest, setReviewingRequest] = useState(() => session.ask?.requestId ?? '');
  useEffect(() => { setReviewingRequest(session.ask?.requestId ?? ''); }, [session.id]);
  const pending = log.pending.find(request => request.requestId === reviewingRequest) ?? log.pending[0];
  // An idle Claude chat with a big history whose cache expired: the next
  // send compacts it first unless the owner keeps it (HistoryChoice.tsx).
  const staleHistoryNow = useStaleHistory(session, working || !!pending || preparing);
  const [keepFullHistory, setKeepFullHistory] = useState(false);
  const permissionBox = useRef<HTMLDivElement>(null);
  // A question in the composer takes its free-text answer from the box you type in.
  const questionHandle = useRef<QuestionHandle | null>(null);
  const holdQuestion = useCallback((handle: QuestionHandle | null) => { questionHandle.current = handle; }, []);
  const reviewRequest = useCallback((requestId: string) => setReviewingRequest(requestId), []);
  useEffect(() => {
    if (!reviewingRequest || pending?.requestId !== reviewingRequest) return;
    permissionBox.current?.scrollIntoView({ block: 'nearest' });
    permissionBox.current?.querySelector<HTMLElement>('button:not(:disabled), input, textarea')?.focus({ preventScroll: true });
  }, [reviewingRequest, pending?.requestId]);
  // Helm's own cards never hold a message back.
  const asks = !pending ? undefined : ['phone', 'sudo', 'keys'].includes(pending.tool ?? '') ? 'card' : pending.kind === 'question' ? 'question' : 'approval';
  const childrenWaiting = team.filter(({ session: child }) => (child.delegation?.status ?? child.status) === 'blocked' || !!child.pending);
  useEffect(() => {
    if (!reviewNative) return;
    if (logError) { setError(logError); setReviewNative(false); return; }
    if (!log.loaded) return;
    const request = log.pending.find(request => request.parentId);
    const item = [...log.turns.flatMap(turn => turn.items)].reverse().find(item =>
      request ? item.id === request.parentId
        : ['failed', 'error'].includes(item.agent?.status ?? '') || item.kind === 'subagent' && item.status === 'error');
    if (item) {
      setFocusItem({ id: item.id, visit: reviewChildren ?? 0 });
      if (request) reviewRequest(request.requestId);
      setReviewNative(false);
    } else if (earlier && !loadingEarlier) void loadEarlier();
    else if (!earlier && !loadingEarlier) {
      setError('Helper task details are no longer available in this chat.');
      setReviewNative(false);
    }
  }, [reviewNative, log, logError, earlier, loadingEarlier, loadEarlier, reviewChildren, reviewRequest]);
  // Queued messages are the daemon's outbox rendered in the composer, not
  // transcript turns: they only become a bubble once the agent echoes them.
  const queueOrder = new Map((session.queueOrder ?? []).map((id, index) => [id, index]));
  const queuedTurns = log.turns.filter((turn) => turn.queued && !turn.done).sort((left, right) => (queueOrder.get(left.id) ?? Infinity) - (queueOrder.get(right.id) ?? Infinity));
  // Other agents' messages wait in the same line but are not the owner's.
  const waitingNotes = (text: string) => {
    const told = helmNote(text);
    return told ? [{ from: 'Helm', text: told.line }] : helperMessages(text);
  };
  const helperTurns = queuedTurns.filter((turn) => !turn.delivered && waitingNotes(turn.text).length);
  const ownQueued = queuedTurns.filter((turn) => !helperTurns.includes(turn));
  const transcriptTurns = log.turns.filter((turn) => !turn.queued);
  const partTurns = useMemo(() => part?.log.turns.filter((turn) => !turn.queued), [part]);
  // The message just sent, until the machine's own copy arrives. Over a far
  // machine the box emptied and nothing showed for half a second.
  const [echo, setEcho] = useState<Turn | null>(null);
  const echoing = !!echo && !log.turns.some((turn) => turn.messageId === echo.messageId);
  // The machine has the message and its agent is still waking up.
  const newest = transcriptTurns.at(-1);
  const waking = status === 'idle' && !session.recovery && newest?.queued === false && !newest.done && !newest.local
    && !newest.items.length && !!newest.text && Date.now() - newest.at < 60_000;

  // The catalogue this device last heard, then the machine's answer behind it.
  // Without the first half the model chip reads "default" and the picker is
  // empty until a CLI has been spawned and a round trip has come back.
  // Each chat has its own screen, so this starts from the list in memory.
  // It changes only when the chat moves to another account.
  const optionsFor = useRef(`${env.id}:${session.profileId}`);
  useEffect(() => {
    if (optionsFor.current === `${env.id}:${session.profileId}`) return;
    optionsFor.current = `${env.id}:${session.profileId}`;
    setOptions(peekModels(env.id, session.profileId));
  }, [env.id, session.profileId]);
  useEffect(() => {
    let stale = false;
    loadModels(env.id, session.profileId).then((cached) => {
      if (!stale && cached) setOptions((now) => now ?? cached);
    });
    const catalog = followModelRefresh(
      (settled) => client.rpc<ModelList>(env.id, 'model.list', { profileId: session.profileId, id: session.id, ...(settled ? { settled } : {}) }, 30_000),
      (r) => { setOptions(r); saveModels(env.id, session.profileId, r); },
      () => setOptions((now) => now ?? { default: null, models: [] }),
    );
    const off = client.on((e, kind, payload: any) => {
      if ((kind === 'connection' && payload?.online) || (e === env.id && kind === 'transport' && payload?.direct)) void catalog.refresh();
    });
    return () => { stale = true; catalog.stop(); off(); };
  }, [client, env.id, session.profileId, session.id, session.model, session.engineModel]);

  // What `/` offers. Read from the machine because that is where the
  // commands are: files beside the project, or in that account's config.
  useEffect(() => {
    let stale = false;
    let timer: ReturnType<typeof setTimeout>;
    const load = (tries = 1) => client.rpc<{ commands: typeof commands }>(env.id, 'session.commands', { id: session.id }, 20_000)
      .then((r) => { if (!stale) setCommands(r.commands ?? []); })
      .catch(() => {
        // A cold machine can time the RPC out while the lazy driver boots
        // the CLI; one retry is the difference between a palette and none.
        if (stale) return;
        if (tries > 0) timer = setTimeout(() => load(tries - 1), 4_000);
        else setCommands([]);
      });
    void load();
    // A daemon upgrade can add commands while this conversation remains
    // open. Refresh after either the hub reconnects or this machine's direct
    // route comes back, so `/` changes without requiring a page reload.
    const off = client.on((e, kind, payload: any) => {
      if ((kind === 'connection' && payload?.online) || (e === env.id && kind === 'transport' && payload?.direct)) void load();
    });
    return () => { stale = true; clearTimeout(timer); off(); };
  }, [client, env.id, session.id]);

  // The record changes without us asking: the CLI reports which model it
  // actually started with, and another device may change a setting. Take
  // those, or the chips describe a session that no longer exists.
  useEffect(() => client.on((e, kind, payload: any) => {
    if (e === env.id && kind === 'session.update' && payload?.session?.id === session.id) {
      onSession(payload.session);
    }
  }), [client, env.id, session.id, onSession]);

  const call = async (fn: () => Promise<unknown>) => {
    setBusy(true); setError('');
    try { await fn(); } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  // An orphaned helper is listed on its own; its parent is gone, so there is no thread to go back to.
  const parentThread = !!session.delegation?.parentId && !session.unhomed;
  const openParent = () => {
    const parentId = session.delegation?.parentId;
    if (!parentId || !onOpenSession) return;
    // A helper for a chat on another machine goes back to that machine.
    const home = session.delegation?.parentMachine ?? env.id;
    void call(async () => {
      const r = await client.rpc<{ session: Session }>(home, 'session.events', { id: parentId, limit: 1 });
      onOpenSession(r.session, home);
    });
  };

  /**
   * Picked, pasted or dropped files: images compressed in the browser,
   * anything else sent as it is, to be saved where the agent can read it.
   *
   * Every failure says so; all chosen files are prepared.
   */
  const onAttach = async (files: FileList | File[]) => {
    // No busy guard: a paste during a save or a send used to vanish without
    // a word. Draft writes queue in order, and a send removes only its own.
    const chosen = Array.from(files);
    if (!chosen.length) return [];
    const failures: string[] = [];
    const next: typeof attachments = [];
    setPreparingImages((count) => count + 1);
    setError('');
    try {
      for (const f of chosen) {
        try {
          next.push(await prepareAttachment(f, client.slowLink?.(env.id)));
        } catch (e: any) {
          failures.push(`${f.name}: ${errorMessage(e, { fallback: 'Helm cannot read the file.' })}`);
        }
      }
      let before = 0;
      if (next.length) {
        editDraftParts();
        await setAttachments((current) => { before = current.filter(isImageAttachment).length; return [...current, ...next]; });
      }
      if (failures.length) setError(`Not added — ${failures.join('; ')}`);
      return numbered(next, before);
    } finally {
      setPreparingImages((count) => Math.max(0, count - 1));
    }
  };
  // A lost reply is confirmed only by this send's identity. Other devices
  // can send the same words, pictures or references as a separate message.
  useEffect(() => {
    const restore = (event: Event) => {
      const { env: machine, id, text } = (event as CustomEvent).detail;
      if (machine === env.id && id === session.id) setDraft([text, live.get()].filter(Boolean).join('\n\n'));
    };
    const retried = (event: Event) => {
      const { env: machine, id, messageId } = (event as CustomEvent).detail;
      const held = retryDraft.current;
      if (machine === env.id && id === session.id && held && held.messageId === messageId && held.revision === editRevision.current) setDraft('');
    };
    window.addEventListener('helm:restore-draft', restore);
    window.addEventListener('helm:retried-send', retried);
    return () => { window.removeEventListener('helm:restore-draft', restore); window.removeEventListener('helm:retried-send', retried); };
  }, [env.id, session.id]);
  useEffect(() => {
    if (numberedDelivery) return;
    for (const turn of log.turns) {
      if (turn.messageId && !turn.numbered) client.confirmDelivered?.(env.id, session.id, turn.messageId);
    }
  }, [client, env.id, session.id, log.last, numberedDelivery]);
  const sendText = async (body: string, atts: Attachment[], sentReferences = references) => {
    // A big, cold history: compact it first, or keep it as the owner chose.
    const history = staleHistoryNow && !body.startsWith('/') ? (keepFullHistory ? 'full' as const : 'compact' as const) : undefined;
    const held = retryDraft.current;
    const retry = held?.revision === editRevision.current;
    const messageId = retry ? held.messageId : newMessageId();
    retryDraft.current = null;
    setSentFirst(true);
    setReferences([]);
    if (!atts.length) setDraft('');
    if (atts.length) { setSendingImages(true); sent.begin(messageId); }
    if (!atts.length && !body.startsWith('/') && history !== 'compact' && !working && !pending && !preparing && !queuedTurns.length) {
      toLatest();
      setEcho({ id: `sending-${messageId}`, messageId, text: body, at: Date.now(), items: [], queued: false, references: sentReferences.map(item => item.id) });
      // Later the note above the box says that it is on its way.
      setTimeout(() => setEcho(current => current?.messageId === messageId ? null : current), SEND_NOTE_AFTER_MS);
    }
    const clearedAt = editRevision.current;
    // The owner can open another chat while pictures upload. Then the saved
    // draft says whether these words are still in the box, not this screen.
    const untouched = () => sent.mounted.current ? editRevision.current === clearedAt : sent.owns(messageId);
    const clearSent = async () => {
      if (!atts.length) return;
      const clear = untouched();
      if (clear) setDraft('');
      if (clear || sent.mounted.current) await setAttachments(current => current.filter(image => !atts.includes(image)));
    };
    try {
      const params = { id: session.id, data: body, references: sentReferences.map(item => item.id),
        attachments: atts.map(a => ({ filename: a.name, mime: a.mime, data: a.data })), ...(history ? { history } : {}) };
      await client.input(env.id, params, 120_000, messageId, retry && (numberedDelivery || held.checkReceipt));
      if (history) setKeepFullHistory(false);
      setFailedSends(current => current.filter(item => item.messageId !== messageId));
      await clearSent();
    }
    catch (e: any) {
      setEcho(current => current?.messageId === messageId ? null : current);
      // Still saved as on its way: the app keeps sending it and the chat
      // shows it with a note. Putting the words back too would invite a
      // second copy.
      if (!rejectedDelivery(e) && sent.onItsWay(messageId)) { await clearSent(); return; }
      const rejected = rejectedDelivery(e);
      const checkReceipt = numberedDelivery || e.noWrite === true || e.deliveryRetained === true;
      const retryId = rejected && !checkReceipt ? newMessageId() : messageId;
      const problem = errorMessage(e, { machine: env.name, numberedDelivery });
      setError(rejected ? problem : '');
      setSentFirst(false);
      // Only restore the failed send if the composer is still exactly in the
      // state produced by clearing it. A newer draft or attachment edit -
      // including one from another pending send - belongs to the owner and
      // must not be overwritten by a late RPC failure.
      // After a chat switch, a box with other words stays as it is: the
      // failed message is on its own card.
      const boxEmpty = () => { try { return !atts.length && !loadDraft(env.id, session.id); } catch { return false; } };
      const restore = untouched() || (!sent.mounted.current && boxEmpty());
      if (restore) {
        setDraft(body, retryId === messageId ? messageId : undefined);
        setReferences(sentReferences);
        retryDraft.current = { revision: editRevision.current, messageId: retryId, checkReceipt };
      }
      if (!rejected || !restore) {
        // Keep the complete request, even if the owner edits the restored
        // draft. Retrying an unknown result must use the same identity.
        failedSendSeq.current += 1;
        const failed = { id: `failed-${failedSendSeq.current}`, messageId: retryId, body, checkReceipt, references: sentReferences.map((item) => item.id), attachments: atts, ...(history ? { history } : {}), error: problem, ...(restore ? { restoredRevision: editRevision.current } : {}) };
        setFailedSends((current) => [...current.filter(item => item.messageId !== messageId), failed]);
      }
    } finally { if (atts.length) { setSendingImages(false); sent.end(messageId); } }
  };
  // The log mutates its turns in place. Its sequence changes when a late
  // confirmation arrives, even when the turns array stays the same.
  /** Sends exactly what failed - never whatever is in the composer now. */
  const retryFailedSend = async (failed: FailedSend) => {
    if (retryingSends.current.has(failed.id)) return;
    retryingSends.current.add(failed.id);
    setFailedSends((current) => current.map((item) => item.id === failed.id ? { ...item, retrying: true } : item));
    try {
      const revision = editRevision.current;
      const restoredDraft = failed.restoredRevision === revision;
      const params = { id: session.id, data: failed.body, references: failed.references,
        attachments: failed.attachments.map(a => ({ filename: a.name, mime: a.mime, data: a.data })), ...(failed.history ? { history: failed.history } : {}) };
      await client.input(env.id, params, 120_000, failed.messageId, numberedDelivery || failed.checkReceipt);
      if (restoredDraft && editRevision.current === revision) { setDraft(''); setReferences([]); }
      if (failed.attachments.length) await setAttachments(current => current.filter(image => !failed.attachments.includes(image)));
      if (retryDraft.current?.messageId === failed.messageId) retryDraft.current = null;
      setFailedSends((current) => current.filter((item) => item.id !== failed.id));
    } catch (e: any) {
      setFailedSends((current) => current.map((item) => item.id === failed.id ? { ...item, error: errorMessage(e, { machine: env.name }), retrying: false } : item));
    } finally { retryingSends.current.delete(failed.id); }
  };
  const send = async () => {
    let body = expandPastes(live.get().trim());
    // Notes wait while the words are a command: a command takes no notes.
    const going = notes && !body.startsWith('/') ? readyNotes(notes.list()) : [];
    if (preparingImages || loadingImages || sendingImages) return;
    if (!body && !attachments.length && !going.length) return;
    // Typing while a question is open answers it; the words are not a new message.
    if (pending?.kind === 'question' && body && !attachments.length && questionHandle.current) {
      if (questionHandle.current.submit(body) === 'sent') setDraft('');
      return;
    }
    // `/model` on its own means "let me choose", in every CLI: Helm's own
    // picker, not a line of usage text from the CLI.
    if (/^\/model$/i.test(body) && !attachments.length && controls.show('model')) {
      setDraft('');
      return;
    }
    if (going.length) {
      // The draft holds the notes before their chips go, so no moment loses them.
      body = withNotes(body, going);
      setDraft(body);
      notes!.remove(...going.map((note) => note.id));
    }
    await sendText(body, attachments);
  };
  /**
   * The "resend" on a failed turn. The words are taken from the turn itself,
   * attachments included when their bytes were kept - so what goes out is
   * what went in, not a paraphrase typed a second time.
   */
  const referencesFor = (turn: Turn) => (turn.references ?? []).map(id => referenceOptions.find(item => item.id === id) ?? { id, title: id });
  const loadChatPhoto = useCallback((ref: string) => loadPhoto(client, env.id, session.id, ref), [client, env.id, session.id]);
  const attachmentsFor = async (turn: Turn) => (await withPhotos(client, env.id, session.id, turn.attachments ?? [])).filter(a => a.data)
    .map(a => ({ name: a.filename, mime: a.mime, data: a.data!, url: `data:${a.mime};base64,${a.data}` }));
  // The editor sends back every picture it holds, so it opens with all of them.
  const editQueued = async (turn: Turn) => {
    try { setEditingQueue({ ...turn, attachments: await withPhotos(client, env.id, session.id, turn.attachments ?? []) }); }
    catch (e: any) { setError(errorMessage(e)); }
  };
  const retryHistory = (turn: Turn, messageId: string, atts: Attachment[]) => call(() => client.retryHistoryInput(env.id,
    { id: session.id, data: turn.text.trim(), references: turn.references ?? [],
      attachments: atts.map(a => ({ filename: a.name, mime: a.mime, data: a.data })), ...(turn.delivery ? { delivery: turn.delivery } : {}) }, messageId));
  const resend = async (turn: Turn) => {
    if (!numberedDelivery && !turn.numbered) {
      if (turn.messageId) return retryHistory(turn, turn.messageId, await attachmentsFor(turn));
      return sendText(turn.text.trim(), await attachmentsFor(turn), referencesFor(turn));
    }
    setConfirmResend(turn);
  };
  const checkResend = async (turn: Turn) => {
    setConfirmResend(null);
    const atts = await attachmentsFor(turn);
    if (!turn.messageId) {
      setDraft([live.get(), turn.text.trim()].filter(Boolean).join('\n\n'));
      setReferences(current => [...current, ...referencesFor(turn).filter(ref => !current.some(item => item.id === ref.id))].slice(0, 3));
      if (atts.length) await setAttachments(current => [...current, ...atts]);
      return;
    }
    await retryHistory(turn, turn.messageId, atts);
  };
  // A failed turn is sent again as it was written; anything else (a pause,
  // a limit, a stop) carries on from the saved conversation.
  // The last message's turn, past a bare turn holding only the error line.
  const dismissFailure = () => void call(() => dismissError(client, env.id, session));
  const recovery = session.recovery;
  const recoveryAction = recovery && plainProblem(recovery.kind, recovery.message, numberedDelivery, !!session.delegation).action;
  const reconnecting = recoveryAction === 'Check connection';
  const lastTurn = numberedDelivery && recovery?.turnId
    ? transcriptTurns.find((turn) => turn.id === recovery.turnId)
    : [...transcriptTurns].reverse().find((turn) => turn.text?.trim());
  const retry = recoveryAction === 'Try again' && recovery?.kind === 'error' && recovery.errorCode !== 'account_auth_required' && lastTurn?.done?.status === 'error'
    && (!numberedDelivery || !recovery.retryTurnId)
    ? () => resend(lastTurn)
    : () => void call(() => client.rpc(env.id, 'session.recover', numberedDelivery || reconnecting
      ? { id: session.id, recoveryAt: recovery?.at, reconnect: reconnecting } : { id: session.id }));

  // A queue action in flight, by ticket: the daemon's events are the source
  // of truth for what left the queue, so the button just waits it out.
  const [queueBusy, setQueueBusy] = useState('');
  const queueAction = async (turn: Turn, method: string, params: object = {}) => {
    if (queueBusy) return false;
    setQueueBusy(turn.id); setError('');
    // Send now may first have to wait for the CLI to stop its reply.
    try {
      const result: any = await client.rpc(env.id, method, { id: session.id, turnId: turn.id, ...params }, method === 'session.send-now' ? 70_000 : undefined);
      // Too late to take back: the agent has it. Say so rather than do nothing.
      if (method === 'session.dequeue' && result?.found === false && !result.removed) setError('The agent received this message. You cannot take it back.');
      return true;
    }
    catch (failure: any) { setError(errorMessage(failure)); return false; }
    finally { setQueueBusy(''); }
  };
  const moveQueued = (turn: Turn, direction: -1 | 1) => {
    const ids = ownQueued.filter((entry) => !entry.delivered).map((entry) => entry.id);
    const index = ids.indexOf(turn.id);
    const next = index + direction;
    if (index < 0 || next < 0 || next >= ids.length) return;
    [ids[index], ids[next]] = [ids[next], ids[index]];
    // Helpers' messages keep their places; only the owner's swap.
    const mine = new Set(ids);
    let at = 0;
    const order = queuedTurns.filter((entry) => !entry.delivered).map((entry) => mine.has(entry.id) ? ids[at++] : entry.id);
    void queueAction(turn, 'session.queue-reorder', { turnIds: order });
  };

  /**
   * Pull a queued message back before the agent sees it: the daemon drops
   * it from the queue and closes the bubble, and the words go back into the
   * draft - behind whatever is already typed there, not over it. helm's own
   * note is not restored: it was never the owner's typing.
   */
  const withdraw = async (turn: Turn) => {
    if (queueBusy) return;
    setQueueBusy(turn.id);
    try {
      // Before the message leaves the machine, and its pictures with it.
      const files = await attachmentsFor(turn);
      const r: any = await client.rpc(env.id, 'session.dequeue', { id: session.id, turnId: turn.id });
      if (r?.found) {
        const back = splitNote(turn.text).text ?? turn.text;
        setDraft(live.get() ? `${live.get().replace(/\s*$/, '')}\n${back}` : back);
        if (turn.references?.length) setReferences((current) => [...current, ...turn.references!.filter((id) => !current.some((item) => item.id === id)).map((id) => referenceOptions.find((item) => item.id === id) ?? { id, title: id })].slice(0, 3));
        if (files.length) setAttachments((current) => [...current, ...files]);
      }
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setQueueBusy(''); }
  };

  const answer = (d: Decision) => pending && call(() => client.rpc(env.id, 'session.answer', { id: session.id, requestId: pending.requestId, decision: d }));
  // The button answers at once: a stop sent to another machine can take
  // seconds to come back. It clears when the work ends, when the stop sent
  // the waiting message instead, or a few seconds after the machine took
  // the stop, so an agent that did not stop can be stopped again.
  const [stopping, setStopping] = useState(false);
  const stopTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => { if (!working) setStopping(false); }, [working]);
  useEffect(() => { setStopping(false); return () => clearTimeout(stopTimer.current); }, [session.id]);
  const stop = async () => {
    clearTimeout(stopTimer.current);
    setStopping(true);
    setBusy(true); setError('');
    try {
      const r: any = await client.rpc(env.id, 'session.interrupt', { id: session.id });
      if (r?.next) setStopping(false);
      else stopTimer.current = setTimeout(() => setStopping(false), 5000);
    } catch (e: any) { setStopping(false); setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  // model / thinking / permissions / speed all go the same way: tell the
  // daemon, take the session it hands back. Nothing restarts that the driver
  // cannot resume.
  const RPC: Record<Kind, string> = {
    model: 'session.model', effort: 'session.effort',
    mode: 'session.mode', speed: 'session.speed',
  };
  /**
   * A model switch always breaks the provider's prompt cache: caches belong
   * to one model. Whether it is worth a question is Claude's to say where it
   * can: a running Claude prices the switch in its PreModelSwitch hook (is
   * the cache still warm, what writing it again costs), so the daemon asks
   * it first and comes back with `ask` only when it is warm and big. Helm's
   * own estimate below is only for chats no CLI speaks for - Codex, the ACP
   * agents, an older Claude, or a Claude whose process is not running.
   * A thinking-level change only asks when the CLI says it rewrites the
   * cache (`effortKeepsCache === false`); Helm does not guess for a CLI that
   * says nothing. The estimated size is the one the CLI reports now, so a
   * compacted chat is not priced at its old size. Below the threshold in
   * `recache.ts` none of this is worth a dialog.
   */
  const [ask, setAsk] = useState<null | 'kill' | 'rename' | { kind: Kind; value: string; warn: string }>(null);
  const [savingSetting, setSavingSetting] = useState<{ kind: Kind; value: string; preview: boolean } | null>(null);
  const settingInFlight = useRef(false);
  const change = async (kind: Kind, value: string, extra: Record<string, unknown> = {}) => {
    if (settingInFlight.current) return;
    settingInFlight.current = true;
    // Keep the choice local until acknowledged; other devices and the
    // permission policy still see the machine's accepted settings.
    setSavingSetting({ kind, value, preview: !extra.ask && (kind === 'model' || kind === 'effort' || kind === 'speed') });
    let noSignal = false;
    try {
      await call(async () => {
        const r: any = await client.rpc(env.id, RPC[kind], { id: session.id, [kind]: value, ...extra });
        if (r?.ask) { setAsk({ kind, value, warn: recacheWarning('model', r.ask, true) }); return; }
        if (r?.noSignal && kind === 'model') { noSignal = true; return; }
        if (r?.session) onSession(r.session);
      });
    } finally {
      settingInFlight.current = false;
      setSavingSetting(null);
    }
    if (noSignal) estimate('model', value);
  };
  const estimate = (kind: 'model' | 'effort', value: string) => {
    const size = session.context ? (session.context.compacted ? 0 : session.context.used) : undefined;
    const cost = recacheCost(log.turns, modelNow, session.engine, undefined, size);
    if (cost) setAsk({ kind, value, warn: recacheWarning(kind, cost) });
    else void change(kind, value, kind === 'model' ? { pick: true } : {});
  };
  const pick = (kind: Kind, value: string) => {
    if (kind === 'model' && session.modelSwitchSignal) { void change(kind, value, { pick: true, ask: true }); return; }
    if (kind === 'model' || (kind === 'effort' && session.effortKeepsCache === false)) { estimate(kind, value); return; }
    void change(kind, value);
  };
  const confirmPick = () => {
    if (typeof ask === 'object' && ask) {
      const { kind, value } = ask;
      setAsk(null);
      void change(kind, value, kind === 'model' ? { pick: true } : {});
    }
  };
  const kill = async () => {
    setMenu(null);
    setAsk('kill');
  };

  const archive = async () => {
    setMenu(null);
    await call(async () => { await client.rpc(env.id, 'session.archive', { id: session.id, archived: !session.archived }); onArchived(); });
  };
  const pin = async () => {
    setMenu(null);
    await call(async () => {
      const r = await client.rpc<{ session: Session }>(env.id, 'session.pin', { id: session.id, pinned: !session.pinnedAt });
      onSession(r.session);
    });
  };

  // The name a session gave itself is a good guess from two prompts; this is
  // how a guess gets corrected. What is typed here is never overwritten.
  const rename = async (next: string) => {
    if (!next || next === session.title) return;
    await call(async () => {
      const r: any = await client.rpc(env.id, 'session.title', { id: session.id, title: next });
      onSession(r.session);
    });
  };

  // Double-clicking the title in the header renames it in place; the menu's
  // "Rename thread" is the same thing for touch and keyboard.
  const [renaming, setRenaming] = useState(false);
  const [nameDraft, setNameDraft] = useState('');
  const finishRename = (save: boolean) => {
    if (!renaming) return;
    setRenaming(false);
    const next = nameDraft.trim();
    if (save && next) void rename(next);
  };

  // "Ping me when it finishes": one ring, once, the next time the thread
  // settles. New sessions start enabled; the owner can silence this thread.
  const toggleNotify = () => call(async () => {
    const r: any = await client.rpc(env.id, 'session.notify', { id: session.id, on: !session.notifyDone });
    onSession(r.session);
  });

  const all = options?.modes ?? [];
  const mode = all.find((m) => m.id === session.mode);

  // shift+tab, the way Claude Code does it at the keyboard. Every mode the
  // agent offers is on the ring, bypass included: the owner asked for it,
  // and the composer turns red the moment it lands there.
  const cycle = useCallback(() => {
    const ring = all;
    if (ring.length < 2) return;
    const at = ring.findIndex((m) => m.id === session.mode);
    pick('mode', ring[(at + 1) % ring.length].id);
  }, [all, session.mode]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!modeKey(e)) return;
      e.preventDefault();
      cycle();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [cycle]);
  // How long the turn in flight has been going - "working" alone cannot
  // tell a turn that just started from one that has been thinking for a
  // while. The open turn's own start beats the record's last transition,
  // which also moves when a permission is answered.
  const openTurn = transcriptTurns.filter((t) => !t.done).at(-1);
  const taskList = stripTodos(transcriptTurns);
  // The machine says so for every CLI; an older machine only has the item.
  const liveCompaction = working ? [...transcriptTurns].reverse().flatMap((turn) => turn.items)
    .find((item) => isCompaction(item) && item.status === 'streaming') : undefined;
  const compacting = working && (session.compacting || liveCompaction?.startedAt || !!liveCompaction);

  const prefs = trayPrefs({ client, env: env.id, engine: session.engine, profileId: session.profileId, options, setOptions, setError });
  const controls = Controls({ options,
    session: savingSetting?.preview ? { ...session, [savingSetting.kind]: savingSetting.value } : session,
    pending: savingSetting?.kind, busy, onPick: pick, ...prefs });
  // Pressed again over its own panel, the agents key closes it; over the
  // Git tab it switches to agents.
  useChatKeys({
    effort: () => controls.step('effort'),
    model: () => controls.step('model'),
    agents: () => setDetails((open) => open === 'agents' ? null : 'agents'),
    stop: () => { if (working && !stopping) void stop(); },
    find,
  });
  useDeleteKey(() => { void kill(); });
  const limits = useAccountLimits(client, env.id, session.engine, session.brain ? null : session.profileId, log.limits);
  // Which account this chat runs on: with several logins per CLI the mark
  // alone does not say whose plan is being spent. It sits with that plan's
  // limits under the composer rather than crowding the title.
  const account = session.profileId && !session.brain && session.engine !== 'shell' ? session.profileId : '';

  // Everything this chat runs with - the account, model, thinking, permissions
  // and speed - becomes what a new chat on this machine starts with, for
  // every device, until it is changed again.
  const saveAsDefaults = () => call(async () => {
    if (!options) throw new Error('Helm is loading chat settings. Try again soon.');
    // What the model chip shows is what this chat runs with.
    const model = session.model || session.engineModel || options.default || '';
    const effort = session.effort || session.engineEffort || '';
    const mode = session.mode && session.mode !== 'plan' ? session.mode : '';
    const speed = session.speed || '';
    if (model) {
      const r: any = await client.rpc(env.id, 'model.prefs', {
        profileId: session.profileId, default: model, approved: options.prefs?.approved ?? [],
        keepApproved: true,
      }, 15_000);
      setOptions((now) => now && { ...now, prefs: r.prefs });
    }
    const d: any = await client.rpc(env.id, 'profile.defaults', {
      profileId: session.profileId, effort: effort || undefined, mode: mode || undefined, speed: speed || undefined,
    }, 15_000);
    setOptions((now) => now && { ...now, defaults: d.defaults });
    if (options.account) await client.rpc(env.id, 'picker.prefs', { agent: options.account }, 15_000);
    const label = (m: string) => options.labels?.[m] ?? m;
    setNotice(`New chats on ${env.name} now start with ${[engine, model && label(model), effort, mode && (options.modes?.find((x) => x.id === mode)?.short ?? mode), speed].filter(Boolean).join(' · ')}.`);
    setTimeout(() => setNotice(''), 5000);
  });
  // What the folder looks like to git. Asked again whenever a turn ends,
  // which is when something has usually just changed. A quick chat has no
  // folder of its own to ask about.
  const gitKey = working ? 'working' : `rest:${session.updatedAt ?? 0}`;
  const ownGit = useGitStatus(client, env, session.quick ? '' : session.cwd, gitKey);
  // A chat started in a folder that is not a Git project (a config folder, a
  // quick chat) often edits one somewhere else. That project is its Git.
  // The log is updated in place, so this is a walk back from the newest step
  // on each render, stopping at the first edit.
  const editedDir = lastEditedDir(log.turns);
  const otherGit = useGitStatus(client, env, ownGit.status?.repo ? '' : editedDir, gitKey);
  const git = !ownGit.status?.repo && otherGit.status?.repo ? otherGit : ownGit;
  // Empty when there is nowhere to read Git: a quick chat that has not edited anything.
  const gitCwd = git === otherGit ? otherGit.status?.root ?? editedDir : session.quick ? editedDir : session.cwd;
  // The canvas reads the chat's own folder, Git or not: an agent names its
  // files from there. Only a quick chat, which has none, borrows the Git above.
  const canvasCwd = session.quick ? gitCwd : session.cwd;
  const changed = git.status?.repo ? (git.status.files?.length ?? 0) + (git.status.more ?? 0) : 0;
  const changedPaths = useMemo(() => git.status?.files?.map((f) => f.path) ?? [], [git.status]);

  // The ⋯ menu and the search box (Ctrl/Cmd+K) offer the same actions, from this list.
  const chatActions: ChatCommand[] = [
    ...(working ? [{ id: 'stop', title: 'Stop the agent', keywords: 'cancel interrupt halt', keys: 'Ctrl/⌘ .', button: true, off: stopping, run: () => { if (!stopping) void stop(); } }] : []),
    { id: 'find', title: 'Find in chat', keywords: 'search words text', keys: 'Ctrl/⌘ F', run: find },
    { id: 'rename', title: 'Rename chat', keywords: 'title name', run: () => setAsk('rename') },
    ...(!session.brain ? [{ id: 'git', title: 'Git changes', keywords: 'diff files commit', button: true, run: () => setDetails('changes') }] : []),
    { id: 'agents', title: 'Agents', keywords: 'helpers subagents repeats', keys: 'Ctrl/⌘ Shift A', button: true, run: () => setDetails('agents') },
    ...(!session.brain ? [{ id: 'canvas', title: canvas.open ? 'Close canvas' : 'Open canvas', keywords: 'notes documents', keys: 'Ctrl/⌘ Shift D', button: true, run: () => toggleCanvas() }] : []),
    ...(onMove ? [{ id: 'move', title: 'Move…', keywords: 'change folder send task another machine project directory copy', run: onMove }] : []),
    ...(!session.brain ? [{ id: 'defaults', title: 'Use these settings for new chats', keywords: 'default model thinking', run: () => void saveAsDefaults() }] : []),
    { id: 'browser-tabs', title: 'Browser tabs', keywords: 'web pages hold show close', run: () => setBrowserTabs(true) },
    { id: 'alerts', title: session.notifyDone ? 'Turn completion alerts off' : 'Turn completion alerts on', keywords: 'notify notification', run: () => void toggleNotify() },
    ...(parentThread && onOpenSession ? [{ id: 'main-chat', title: 'Open main chat', keywords: 'parent', run: openParent }] : []),
    ...(!session.brain ? [{ id: 'pin', title: session.pinnedAt ? 'Unpin chat' : 'Pin chat', keywords: 'top sidebar', keys: 'Ctrl/⌘ Shift P', run: () => void pin() }] : []),
    { id: 'archive', title: session.archived ? 'Restore chat' : 'Archive chat', keywords: 'hide close', run: () => void archive() },
    { id: 'delete', title: session.nativeCodex ? 'Remove from Helm' : 'Delete chat', keywords: 'remove', danger: true, run: () => void kill() },
  ];
  useChatCommands(`${env.id}:${session.id}`, chatActions);

  // The clip is only offered when the running model can see images;
  // the daemon enforces the same rule, so this is presentation, not trust.
  const modelNow = session.model || session.engineModel || options?.default || '';
  // Last resort only: `model.list` reports the running driver's own answer
  // once there is one, and the catalogue's before that. This is what is left
  // when neither has said anything yet - a brand-new session whose agent has
  // not started. Every engine helm drives takes images, and a wrong "yes"
  // now ends in a message saying the agent cannot see them, while a wrong
  // "no" means no clip at all on the first message, which is exactly when
  // you want to send a screenshot.
  const canAttach = options?.imagesByModel?.[modelNow] ?? options?.images ?? true;

  // Nothing said yet: the composer sits mid-page under a greeting.
  const firstMessage = loaded && !logError && transcriptTurns.length === 0 && queuedTurns.length === 0
    && !sentFirst && !working && !pending && !session.external && (session.alive !== false || preparing) && failedSends.length === 0 && !session.recovery;
  const dockAnchor = useDockLift(firstMessage);
  const toggleCanvas = canvas.toggle;
  const where = [env.name, session.quick ? 'sketch' : chatFolder(session), session.nativeCodex ? 'Live agent program' : '',
    session.brain ? engine : '', money(session.costUsd)].filter(Boolean).join(' · ');
  // Only a state that needs a look gets a line under the title.
  const barNotice = !numberedDelivery ? (
    log.loaded && (logError || !env.online && syncing) ? <span className="offline" role="status">Saved chat · reconnecting…</span>
      : !env.online && !log.loaded ? <span className="offline">Machine offline</span>
      : env.online && conn && !conn.online && !logError ? <span className="offline">Live updates reconnecting…</span>
      : syncing && !(cameUpEmpty && !log.loaded) ? <span role="status">Syncing chat…</span>
      : null
  ) : log.loaded && conn?.reachable === false ? <span className="offline" role="status">Saved chat · reconnecting…</span>
    : !env.online ? <MachineWakeRow client={client} env={env} machines={machines ?? []}>
      <span className="offline" role="status">{log.loaded ? 'Machine offline · Saved chat' : 'Machine offline'}</span>
    </MachineWakeRow>
    : log.loaded && logError
    ? <span className="offline" role="status">Saved chat · reconnecting…</span>
    : env.online && conn && !conn.online && !logError ? <span className="offline">Live updates reconnecting…</span>
    : syncing && !(cameUpEmpty && !log.loaded) ? <span role="status">Syncing chat…</span>
    : null;

  return (
    <>
      <div className="bar session-bar">
        <button className="iconbtn back" aria-label={parentThread && onOpenSession ? 'Back to main chat' : 'Back'}
          onClick={parentThread && onOpenSession ? openParent : onBack}><BackIcon /></button>
        {/* The bar holds only the title and what needs a look now. Where the
            chat runs and what it costs are a hover away and in the ⋯ menu. */}
        <div className="titles" title={where}>
          <div className="crumb">
            {renaming ? (
              <input
                className="crumb-edit" aria-label="Chat name" value={nameDraft} maxLength={200}
                autoFocus onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setNameDraft(e.target.value)}
                onBlur={() => finishRename(true)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === 'Enter') { e.preventDefault(); finishRename(true); }
                  else if (e.key === 'Escape') { e.preventDefault(); finishRename(false); }
                }}
              />
            ) : (
              <h1 dir="auto" className={`crumb-title${shownTitle(session.title).cut ? ' cut' : ''}`} ref={fadeWhenCut} title={session.title}
                onDoubleClick={() => { setNameDraft(session.title); setRenaming(true); }}>{shownTitle(session.title).text}</h1>
            )}
          </div>
          {barNotice && <span className="sub">{barNotice}</span>}
        </div>
        {cloning ? <span className="chip working" role="status"><i />Copying project {session.clone!.percent}%</span>
          : settingUp ? <span className="chip working" role="status"><i />setting up</span> : <WorkingChip status={status} working={working} childrenWorking={childrenWorking} commandRuns={!!session.team?.background} compacting={!!compacting} turn={openTurn} updatedAt={session.updatedAt} />}
        {/* Git gets its own button with the count of changed files: it is
            the thing most often checked. The other opens agents and repeats.
            It is always there, Git project or not: hiding it when a folder was
            not one made it vanish more than once. The sheet says why instead. */}
        {!session.brain && (
          <button className="iconbtn thread-details-launch" aria-label={changed > 0 ? `Git: ${changed} changed files` : 'Git'} title={`${panels.dock === 'git' ? 'Close' : 'Open'} Git`}
            aria-pressed={panels.dock === 'git'} onClick={() => panels.toggle('git')}><Icon name="git" size={17} />{changed > 0 && <b className="cbadge">{changed > 99 ? '99+' : changed}</b>}</button>
        )}
        <button className="iconbtn thread-details-launch" aria-label="Agents" title="Agents (Ctrl/⌘ Shift A)"
          onClick={() => setDetails('agents')}><Icon name="subagents" size={17} />{agentCount > 0 && <b className="cbadge quiet">{agentCount}</b>}</button>
        {!session.brain && <button className="iconbtn" title={`${canvas.open ? 'Close' : 'Open'} canvas (Ctrl/⌘ Shift D)`} aria-label="Canvas" aria-pressed={canvas.open}
          onClick={toggleCanvas}><Icon name="canvas" size={17} /></button>}
        {panels.wide && chatTerminals && !session.brain && <button className="iconbtn" aria-label="Terminal here" title={panels.dock === 'terminal' ? 'Close terminal. It keeps running.' : 'Terminal here'} aria-pressed={panels.dock === 'terminal'}
          onClick={() => panels.toggle('terminal')}><Icon name="terminal" size={17} /></button>}
        {/* The brain has no folder to go back to and no siblings to compare
            it with, so what it is made of has to be reachable from inside it.
            Ordinary threads keep the ⋯ menu alone. */}
        {session.brain && onSettings && (
          <button className="iconbtn" title="Open brain settings" aria-label="Open brain settings" onClick={onSettings}>
            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor"
                 strokeWidth="1.8" strokeLinecap="round" aria-hidden="true">
              <circle cx="12" cy="12" r="3.2" />
              <path d="M12 2.8v2.6M12 18.6v2.6M4.5 4.5l1.9 1.9M17.6 17.6l1.9 1.9M2.8 12h2.6M18.6 12h2.6M4.5 19.5l1.9-1.9M17.6 6.4l1.9-1.9" />
            </svg>
          </button>
        )}
        <button className="iconbtn" title="more" aria-label="more" aria-haspopup="menu" aria-expanded={menu === 'more'} onClick={() => setMenu(menu === 'more' ? null : 'more')}><Icon name="more" size={18} /></button>
        {/* Only what the buttons beside it do not already reach. */}
        {menu === 'more' && (
          <div className="menu" onClick={() => setMenu(null)}>
            {chatActions.filter(c => !c.button).map(c => (
              <button key={c.id} disabled={c.off} className={c.danger ? 'destructive' : undefined} onClick={() => { setMenu(null); c.run(); }}>{c.title}</button>
            ))}
            <p className="menu-facts">{where}</p>
          </div>
        )}
      </div>

      {finding > 0 && <FindBar key={session.id} client={client} env={env} sessionId={session.id} turns={transcriptTurns} partial={earlier} visit={finding} onGo={goTo} onClose={closeFind} />}
      {browserTabs && <BrowserTabs client={client} env={env.id} sessionId={session.id} title={session.title} online={env.online} onClose={() => setBrowserTabs(false)} />}
      <MovedNotice client={client} session={session} onOpenSession={onOpenMachineSession} />
      <TaskReturn client={client} envId={env.id} transfer={session.taskTransfer}
        original={session.parent} onOpenSession={onOpenMachineSession} />
      <ExternalSessionNotice session={session}
        onTakeOver={(cancel) => client.rpc(env.id, 'session.takeover', { id: session.id, cancel }, 20_000)} />
      <span ref={dockAnchor} hidden />
      {firstMessage && <EmptyChat cwd={chatFolder(session)} quick={session.quick} brain={session.brain} machine={env.name} agent={engine} model={options?.labels?.[modelNow] ?? modelNow} still={cameUpEmpty} />}
      <CanvasContext.Provider value={canvasVisuals}><PhotoLoader.Provider value={loadChatPhoto}><Transcript place={`${env.id}:${session.id}`}
        turns={partTurns ?? (echoing ? [...transcriptTurns, echo] : transcriptTurns)} status={partTurns ? 'idle' : echoing || waking ? 'working' : status} loaded={log.loaded} numberedDelivery={numberedDelivery}
        readVisual={readVisual} readOutput={readOutput} openAgent={openAgent} helpers={startedHelpers}
        pending={log.pending} onReviewRequest={reviewRequest} focusItem={focusItem}
        onQuote={quote} mark={mark} onLater={part ? loadLater : undefined} onLatest={part ? toLatest : undefined}
        earlier={part ? part.earlier : earlier} loadingEarlier={loadingEarlier} onEarlier={loadEarlier}
        onResend={recovery?.errorCode === 'account_auth_required' || isMissingSavedChat(recovery?.message) ? undefined : resend}
        onWithdraw={withdraw}
        onRewind={session.rewindSupported && !working && !busy && !pending && !queuedTurns.length ? (turn) => {
          void call(async () => {
            const check = await client.rpc<{ restoreFiles: boolean; reason?: string }>(env.id, 'session.rewind-check', { id: session.id, turnId: turn.id });
            setRewinding({ turn, allowed: check.restoreFiles, restore: false, reason: check.reason });
          });
        } : undefined}
        onBranch={session.engine === 'claude' && onOpenSession ? setBranching : undefined}
        empty={preparing ? '' : session.alive === false ? 'Your next message continues this chat.' : sentFirst ? 'Waiting for the agent…' : undefined}
      /></PhotoLoader.Provider></CanvasContext.Provider>

      {confirmResend && <Confirm
        title="Check the earlier message?"
        body={confirmResend.messageId
          ? 'The agent may already have started work. Helm checks the original message number before it sends anything.'
          : 'This message has no saved number. Check what the agent did before you send the words again.'}
        confirmLabel={confirmResend.messageId ? 'Check message' : 'Copy to draft'}
        onCancel={() => setConfirmResend(null)} onConfirm={() => void checkResend(confirmResend)}
      />}

      <DeliveryStatus client={client} env={env.id} id={session.id} machine={env.name} numbered={numberedDelivery} />
      {failedSends.map((failed) => <div key={failed.id} className="thread-recovery failed-send" role="status"><div>
        <strong>Send not confirmed</strong>
        <p className="failed-send-text">{failed.body}</p>
        {failed.attachments.length > 0 && <p>{failed.attachments.length} {failed.attachments.length === 1 ? 'attached file' : 'attached files'}</p>}
        <p>{failed.error}</p>
      </div>
        <span className="failed-send-actions">
          <button disabled={failed.retrying} onClick={() => void retryFailedSend(failed)}>{failed.retrying ? 'Sending…' : 'Retry send'}</button>
          <button disabled={failed.retrying} onClick={() => setFailedSends((current) => current.filter((item) => item.id !== failed.id))}>Dismiss</button>
        </span>
      </div>)}
      <LiveComposer
        suggestion={env.online && !syncing && !queuedTurns.length ? log.turns.at(-1)?.suggestion : undefined}
        onTranscribe={onTranscribe}
        live={live} setDraft={setDraft} notes={notes} onSend={send} onStop={stop} stopping={stopping} working={working}
        engine={engine} keys={false} waiting={!!pending} ask={asks}
        shoulder={taskList && <TodoStrip todos={taskList} />}
        banner={pending && <div ref={permissionBox} className="ask-box"><PermissionSheet key={pending.requestId} variant="banner" permission={pending} onAnswer={answer} busy={busy} onHandle={holdQuestion}
          savePassword={(password) => client.rpc(env.id, 'sudo.setup', { do: 'save', password }, 30_000)} /></div>}
        danger={mode?.danger} compacting={compacting || undefined}
        beforeSend={staleHistoryNow && <HistoryChoice stale={staleHistoryNow} keepFull={keepFullHistory} onToggle={() => setKeepFullHistory((v) => !v)} />}
        sendLabel={staleHistoryNow ? historySendLabel(keepFullHistory) : undefined}
        foot={controls.chips} statusLine={account || limits.length > 0 || session.context ? <LimitsLine windows={limits} account={account} context={session.context && <ContextLimit client={client} env={env} machines={machines} session={session} />} /> : undefined} canAttach={canAttach} preparing={preparingImages > 0 || loadingImages || sendingImages} shrinking={preparingImages > 0}
        onAttach={onAttach} attachments={attachments} onRemoveAttachment={(i) => { editDraftParts(); return setAttachments(a => a.filter((_, j) => j !== i)); }}
        onAttachUnsupported={() => setError(`${engine} cannot receive images in this chat.`)}
        commands={commands}
        referenceOptions={referenceOptions} references={references}
        onReference={(id) => { const item = referenceOptions.find((option) => option.id === id); if (item) { editDraftParts(); setReferences((current) => [...current, item].slice(0, 3)); } }}
        onRemoveReference={(id) => { editDraftParts(); setReferences((current) => current.filter((item) => item.id !== id)); }}
        helpers={helperTurns.flatMap((turn) => waitingNotes(turn.text).map((report, i) => ({ id: i ? `${turn.id}:${i}` : turn.id, ...report })))}
        queued={ownQueued.map((turn) => ({
          turn, text: splitNote(turn.text).text ?? turn.text,
          attachments: turn.attachments?.length ?? 0, delivered: turn.delivered,
        }))}
        onWithdrawQueued={withdraw}
        onEditQueued={editQueued}
        onRemoveQueued={(turn) => void queueAction(turn, 'session.dequeue')}
        onMoveQueued={moveQueued}
        onSendQueued={preparing ? undefined : (turn) => void queueAction(turn, 'session.send-now')}
        pendingLabel={settingUp ? 'After setup finishes' : preparing ? 'When the project is ready' : messageDelivery(session.engine).pending}
        queueBusy={queueBusy}
        history={log.turns.map((turn) => helmNote(turn.text) ? '' : splitNote(turn.text).text ?? '').filter(Boolean)}
      >
        {/* Above the input, not under it: below the composer it landed in
            the home-bar zone and pushed the input up. */}
        <ErrorBar className="floating" text={error || (!log.loaded && logError) || ''} onClose={error ? () => setError('') : undefined} />
        <UnsavedNote words={storage.unsaved} files={draftFiles.unsaved} unread={draftFiles.unread} onRetry={draftFiles.retry} />
        <ErrorBar calm className="floating" once={`launch:${session.id}`} text={numberedDelivery && !error ? session.launchNotice : ''} />
        {notice && !error && <div className="notice floating" role="status" onClick={() => setNotice('')}><Icon name="check" size={14} />{notice}</div>}
        {controls.sheet}
        {session.clone && session.clone.state !== 'done' && (
          <CloneCard key={session.clone.state} clone={session.clone} onDismiss={dismissFailure} agent={engine} waiting={queuedTurns.length} busy={busy} offline={!env.online}
            onRetry={() => void call(() => client.rpc(env.id, 'session.cloneRetry', { id: session.id }, 60_000))} />
        )}
        {/* A reply you stopped already says so in the chat ("You stopped
            after…"); a card asking to continue it was one more thing to dismiss. */}
        {session.folderLost && !working && (
          <FolderCard key={session.folderLost.at} lost={session.folderLost} numberedDelivery={numberedDelivery} busy={busy} offline={!env.online} onPick={onFolder}
            onUse={(cwd) => void call(async () => onSession((await client.rpc<{ session: Session }>(env.id, 'session.folder', { id: session.id, cwd }, 30_000)).session))} />
        )}
        {session.recovery && session.recovery.kind !== 'interrupted' && (reconnecting || !working && !pending) && (
          <RecoveryCard key={session.recovery.at} account={session.profileId} machine={env.name} onDismiss={dismissFailure} recovery={session.recovery} folder={session.cwd} numberedDelivery={numberedDelivery} helper={!!session.delegation} busy={busy} offline={!env.online} onRetry={retry} autoResume={session.autoResumeLimited}
            onChangeModel={controls.hasPicker('model') ? () => controls.show('model') : undefined}
            onNewChat={onNewChat}
            onFolder={onFolder}
            onSignIn={onOpenSession && canSignIn(session) ? () => void call(async () =>
              onOpenSession((await client.rpc<{ session: Session }>(env.id, 'session.sign-in', { profileId: session.profileId }, 30_000)).session)) : undefined}
            onAutoResume={(!numberedDelivery || session.driver && !session.external && !session.delegation && !session.nativeChat && !session.nativeCli) ? on => {
              void client.rpc(env.id, 'session.auto-resume', { id: session.id, on }).catch((e: any) => setError(errorMessage(e)));
            } : undefined} />
        )}
        {/* The reply is over and only a command keeps the chat at work: say so. */}
        {leftovers.length > 0 && <div className="child-requests left-commands" role="group" aria-label="Commands still running">
          {leftovers.map(({ session: owner, envId = env.id }) => <LeftCommands key={`${envId}/${owner.id}`} client={client} envId={envId} session={owner}
            name={owner.id === session.id ? undefined : owner.title} />)}
        </div>}
        {onOpenSession && childrenWaiting.length > 0 && <div className="child-requests" role="group" aria-label="Helpers need your answer">
          {childrenWaiting.map(({ session: child, envId = env.id }) => <HelperRequestCard key={`${envId}/${child.id}`} client={client} child={child}
            machine={envId} name={envId === env.id ? env.name : machines?.find(machine => machine.id === envId)?.name ?? 'the helper’s machine'} onOpen={onOpenSession} />)}
        </div>}
        {log.pending.length > 1 && <div className="child-requests" role="group" aria-label="Other requests need your answer">
          {log.pending.filter(request => request.requestId !== pending?.requestId).map(request => <button key={request.requestId} onClick={() => reviewRequest(request.requestId)}>
            <Icon name="forward" size={14} /><span>{request.title}</span>
          </button>)}
        </div>}
      </LiveComposer>

      {canvas.open && !session.brain && <Canvas client={client} env={env} cwd={canvas.cwd ?? canvasCwd} changed={(canvas.cwd ?? canvasCwd) === gitCwd ? changedPaths : []} path={canvas.path} onPath={canvas.setPath}
          visual={canvas.visual} onVisual={canvas.setVisual} read={readVisual} onClose={() => canvas.setOpen(false)}
          pages={chatPages(log.turns.flatMap((turn) => turn.items.map((item) => item.visual && { visual: item.visual, at: item.startedAt })))} />}
      {panels.dock === 'git' && !session.brain && <GitDock wide={panels.wide} client={client} env={env} cwd={gitCwd} sessionId={session.id} notes={notes} file={panels.file} onFile={(path) => canvas.openFile(path, gitCwd === canvasCwd ? undefined : gitCwd)} git={git.status} reload={git.reload}
        title={shownTitle(session.title).text} working={working} onClose={panels.close} onOpen={onOpenSession ? (item) => { if (!panels.wide) panels.close(); onOpenSession(item); } : undefined} />}
      {panels.dock === 'terminal' && chatTerminals && !session.brain && <TerminalDock client={client} env={env} chat={session.id} cwd={session.quick || !session.cwd ? '~' : session.cwd}
        pressed={panels.pressed} terminals={chatTerminals} onClose={panels.close} />}
      {details && <ThreadDetails onNativeAttention={() => { setDetails(null); setReviewNative(true); }} reviewAttention={!!reviewChildren} key={reviewChildren} client={client} env={env} machines={machines} team={team} session={session} onClose={() => setDetails(null)}
        onOpen={onOpenSession ? (item, envId) => { setDetails(null); onOpenSession(item, envId); } : undefined}
        onOpenNative={onOpenNative ? (agent) => { setDetails(null); onOpenNative(agent); } : undefined} />}
      {editingQueue && <QueueEdit turn={editingQueue} busy={!!queueBusy} onCancel={() => setEditingQueue(null)} onSave={async (text, attachments) => {
        if (await queueAction(editingQueue, 'session.queue-edit', { text, attachments })) setEditingQueue(null);
      }} />}

      {rewinding && <Sheet label="Edit from here" onClose={() => { if (!busy) setRewinding(null); }}>
        <div className="modal-title">Edit from here?</div>
        <div className="modal-body">
          <p>Helm removes this message and later replies. It returns the message to your draft. The machine keeps the old history.</p>
          {(live.get().trim() || attachments.length > 0) && <p>This replaces your draft.</p>}
          <label className="rewind-files"><input type="checkbox" checked={rewinding.restore} disabled={!rewinding.allowed || busy} onChange={event => setRewinding({ ...rewinding, restore: event.target.checked })} />Restore files to before this message</label>
          <p>{rewinding.allowed ? 'This includes new files and files selected for commit. Files that Git ignores stay unchanged.' : errorMessage(rewinding.reason, { fallback: 'Helm cannot restore files for this message.' })}</p>
          <ErrorBar text={error} onClose={() => setError('')} />
        </div>
        <div className="modal-actions">
          <button className="ghost" disabled={busy} onClick={() => setRewinding(null)}>Cancel</button>
          <button className="primary" disabled={busy || working || !!pending || !!queuedTurns.length} onClick={() => {
            const choice = rewinding;
            void call(async () => {
              const result = await client.rpc<{ session: Session; draft: { text: string; attachments: { filename: string; mime: string; data: string }[]; references: string[] } }>(env.id, 'session.rewind', { id: session.id, turnId: choice.turn.id, restoreFiles: choice.restore }, 120_000);
              setDraft(splitNote(result.draft.text).text ?? result.draft.text);
              await setAttachments(result.draft.attachments.map(image => ({ name: image.filename || 'image', mime: image.mime, data: image.data, url: `data:${image.mime};base64,${image.data}` })));
              setReferences(result.draft.references.map(id => ({ id, title: referenceOptions.find(option => option.id === id)?.title ?? 'Chat' })));
              onSession(result.session);
              setRewinding(null);
              await refresh();
              setNotice('Chat restored. Edit your draft and send it.');
            });
          }}>{busy ? 'Restoring…' : 'Edit from here'}</button>
        </div>
      </Sheet>}

      {branching && (
        <Confirm
          title="Start a chat from here?"
          body="Start a chat from before this message. This chat and your files stay unchanged. The new chat uses your current files."
          confirmLabel="Start chat" busy={busy}
          onCancel={() => setBranching(null)}
          onConfirm={async () => {
            const turn = branching;
            setBranching(null);
            await call(async () => {
              const r = await client.rpc<{ session: Session }>(env.id, 'session.fork', { id: session.id, turnId: turn.id }, 70_000);
              onOpenSession?.(r.session);
            });
          }}
        />
      )}

      {ask === 'kill' && (
        <Confirm
          title={session.nativeCodex ? `Remove "${session.title}" from Helm?` : `Delete "${session.title}"?`}
          body={session.nativeCodex ? 'It stays in Codex and its terminal keeps running.' : 'The agent stops and this chat leaves Helm.'}
          confirmLabel={session.nativeCodex ? 'Remove' : 'Delete'} danger busy={busy} enterConfirms
          onCancel={() => setAsk(null)}
          onConfirm={async () => {
            setAsk(null);
            await call(async () => { await client.rpc(env.id, 'session.kill', { id: session.id }); closeOnce(); });
          }}
        />
      )}
      {ask === 'rename' && (
        <TextPrompt
          title="Name this chat" value={session.title} submitLabel="Rename" busy={busy}
          onCancel={() => setAsk(null)}
          onSubmit={async (v) => { setAsk(null); await rename(v); }}
        />
      )}
      {typeof ask === 'object' && ask && (
        <Confirm
          title="Change it anyway?"
          body={ask.warn}
          confirmLabel="Change" busy={busy}
          onCancel={() => setAsk(null)}
          onConfirm={confirmPick}
        />
      )}
    </>
  );
}

function HelperRequestCard({ client, child, machine, name, onOpen }: {
  client: Client; child: Session; machine: string; name: string; onOpen: (session: Session, machine: string) => void;
}) {
  const [state, setState] = useState<'ready' | 'loading' | 'unreachable'>('ready');
  const mounted = useRef(false);
  const label = child.ask?.kind === 'question' ? 'Answer question' : 'Review request';
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const open = async () => {
    if (state === 'loading') return;
    setState('loading');
    try {
      const { session, pending } = await client.rpc<{ session: Session; pending: Permission[] }>(
        machine, 'session.events', { id: child.id, limit: 1 }, 10_000);
      if (!mounted.current) return;
      setState('ready');
      const request = pending.find(item => item.requestId === child.ask?.requestId) ?? pending[0];
      onOpen({ ...session, ask: request ? { kind: request.kind, text: request.title, requestId: request.requestId, more: pending.length - 1 } : null }, machine);
    } catch {
      if (mounted.current) setState('unreachable');
    }
  };
  return <div>
    <button type="button" aria-busy={state === 'loading'} onClick={() => void open()}>
      <Icon name="subagents" size={15} />
      <span><b>{child.title}</b><small>{state === 'loading' ? 'Loading request…' : `${label}${child.ask?.text ? ` · ${child.ask.text}` : ''}`}</small></span>
      <Icon name="forward" size={14} />
    </button>
    <ErrorBar text={state === 'unreachable' ? `${name} does not answer now.` : ''} onClose={() => setState('ready')} action={{ label: 'Try again', run: () => void open() }} />
  </div>;
}

// Only the status readout listens to its clocks. A second passing must not
// rebuild the transcript or the composer's actions.
function WorkingChip({ status: s, working, childrenWorking, commandRuns, compacting, turn, updatedAt }: {
  status: string; working: boolean; childrenWorking: boolean; commandRuns: boolean; compacting: boolean; turn?: Turn; updatedAt?: number;
}) {
  const now = useNow();
  const since = working && turn ? turn.at : updatedAt;
  const age = since ? waitingSince(since, now) : '';
  const rate = useTokenRate(turn, s === 'working');
  const ago = age && age !== 'just now' ? ` ${age}` : '';
  return s === 'blocked' ? <span className="chip blocked"><i />waiting{ago}</span>
    : s === 'starting' ? <span className="chip working"><i />starting</span>
    : s === 'working' && compacting ? <span className="chip working"><i />Summarizing chat</span>
    // Plain work is only a blue dot. The time and speed are a hover away.
    : s === 'working' ? <span className="chip working dot-only" role="img" aria-label={`Working${ago}`}
        title={`Working${ago}${rate ? ` · ${rate} tok/s` : ''}`}><i /></span>
    // Its own turn is over, but child tasks are not: the sidebar calls
    // this working, so the open chat must not look finished.
    : childrenWorking ? <span className="chip working dot-only" role="img" aria-label="Helpers are still working" title="Helpers are still working"><i /></span>
    : commandRuns ? <span className="chip working dot-only" role="img" aria-label="A command still runs" title="A command still runs"><i /></span>
    : s === 'unknown' ? <span className="chip exited" title="The machine cannot report if this agent is working.">Status unknown</span>
    : null;
}

/**
 * The live tok/s for the turn being written, read once a second so the
 * figure holds still long enough to read. Null when nothing is streaming.
 */
function useTokenRate(turn: Turn | undefined, working: boolean): number | null {
  const samples = useRef<Sample[]>([]);
  const watching = useRef('');
  const chars = streamedChars(turn);
  useEffect(() => {
    const id = working ? turn?.id ?? '' : '';
    if (id !== watching.current) { watching.current = id; samples.current = []; }
    if (id) samples.current = addSample(samples.current, Date.now(), chars);
  }, [turn?.id, working, chars]);
  const [rate, setRate] = useState<number | null>(null);
  const second = useNow(1000, working);
  useEffect(() => {
    setRate(working ? tokensPerSecond(samples.current, Date.now()) : null);
  }, [working, second]);
  return rate;
}
