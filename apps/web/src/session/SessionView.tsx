import { errorMessage } from '../errors';
import { ErrorBar } from '../ErrorBar';
import { WindowedRow, useEarlierOnScroll } from './WindowedRow';
import { useCopySelection } from '../useCopySelection';
import type { Transcribe } from './voice';
import { useDismiss } from '../useDismiss';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, lazy, Suspense, type ReactNode, type SetStateAction } from 'react';
import { Confirm, TextPrompt } from '../Modal';
import { recacheWarning, type Recache } from '@helm/usage/recache';
import { Markdown } from '../Markdown';
import { MessageText } from '../leftToRight';
import { DeliveryStatus } from './DeliveryStatus';
import { Composer } from './Composer';
import { Controls, trayPrefs, type Kind } from './Controls';
import { LimitsLine } from './LimitsLine';
import { ContextLimit } from './ContextLimit';
import { useAccountLimits } from './useAccountLimits';
import { nativeConversation } from './nativeView';
import { CompactionLine } from './Transcript';
import { loadPhoto } from './photos';
import { PhotoLoader, TurnPhoto } from './TurnPhoto';
import { CanvasContext, VisualReply, Visuals, type CanvasVisuals, type VisualReader, visualPart } from './VisualReply';
import { modeKey, useChatKeys, useDeleteKey } from './chatKeys';
import { Canvas, chatPages, useCanvas } from './Canvas';
import { isImageAttachment, numbered, prepareAttachment } from './image';
import { useDraftImages } from './useDraftImages';
import { useDraftStorage } from '../useDraftStorage';
import { UnsavedNote } from '../UnsavedNote';
import { useSentDraft } from './useSentDraft';
import { newMessageId } from '@helm/protocol/reliable-input';
import { userMessage } from './userMessage';
import { useGitStatus } from './gitStatus';
import { ThreadDetails } from './ThreadDetails';
import { GitDock } from './GitDock';
import { noteStore, readyNotes, withNotes } from './diffNotes';
import { TerminalDock, type ChatTerminals } from './TerminalDock';
import { useChatPanels } from './chatPanels';
import { useThreadTeam } from './TeamSummary';
import { ExternalSessionNotice } from './ExternalSessionNotice';
import { useSessionLog } from './useSessionLog';
import { PermissionSheet, type QuestionHandle } from './PermissionSheet';
import type { Decision } from './types';
import { BackIcon, Icon, toolKind } from '../Icon';
import { Client, chatFolder, type Environment, type Session, type Message, type ModelList, type NativeControl, type NativeAgent } from '../client';
import { followModelRefresh } from '../modelRefresh';
import { peekModels, saveModels } from '../modelCache';
import { loadMessages, saveMessages } from './logCache';
import { engineOf } from '../engines';
import { useLiveInterval } from '../useLiveInterval';
import { StatusChip } from '../screens/ThreadRows';
import { BrowserTabs } from './BrowserTabs';

/**
 * xterm is a third of this app's JavaScript and matters only once a terminal
 * is open, so it is fetched then rather than on every cold start. The wait is
 * hidden behind the round trip that opens the pty anyway.
 */
const Terminal = lazy(() => import('../Terminal').then((m) => ({ default: m.Terminal })));

/**
 * The chats left most recently, as they were on screen. Coming back to one
 * shows it at once: a long chat's saved copy is too big for the storage's
 * memory and took half a second to read back (owner, 2026-11-01).
 */
const keptMessages = new Map<string, Message[]>();
function keepMessages(key: string, messages: Message[]) {
  keptMessages.delete(key);
  keptMessages.set(key, messages);
  while (keptMessages.size > 10) keptMessages.delete(keptMessages.keys().next().value!);
}

export function SessionView({ chatTerminals, client, env, machines, session, terminals = [], onSwitch, onNewTerminal, onBack, onClosed, onArchived, onSession, onTranscribe, onSendTask, onSendFolder, onOpenNative }: {
  chatTerminals?: ChatTerminals;
  client: Client; env: Environment; session: Session;
  /** Every machine, for settings that belong to the account. */
  machines?: Environment[];
  onSendTask?: () => void; onSendFolder?: () => void;
  onOpenNative?: (agent: NativeAgent) => void;
  /** This machine's open terminals, for the tabs above one. */
  terminals?: Session[];
  onSwitch?: (s: Session) => void;
  onNewTerminal?: () => Promise<void>;
  onBack: () => void; onClosed: () => void; onArchived: () => void; onSession: (s: Session) => void;
  /** Absent when no machine in the network holds a Groq key. */
  onTranscribe?: Transcribe;
}) {
  const isShell = session.engine === 'shell';
  const isExternal = !!session.external;
  const readVisual = useCallback<VisualReader>((ref, page, offset) => client.rpc(env.id, 'session.visual', { id: session.id, ref, ...visualPart(page, offset) }, 60_000), [client, env.id, session.id]);
  const [messages, setMessages] = useState<Message[] | null>(() => keptMessages.get(`${env.id}:${session.id}`) ?? null);
  // What is on screen stays in memory for the next visit (see keptMessages).
  useEffect(() => { if (messages?.length) keepMessages(`${env.id}:${session.id}`, messages); }, [messages, env.id, session.id]);
  const currentMessages = useRef(messages);
  currentMessages.current = messages;
  const messageLimit = useRef(Math.max(40, messages?.length ?? 0));
  const [moreMessages, setMoreMessages] = useState(!!messages?.length);
  const historyRequested = useRef(false);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [readError, setReadError] = useState('');
  const reading = useRef(false), readAgain = useRef(false), mounted = useRef(true);
  /** The messages last shown, as text: a read that brings back the same chat changes nothing. */
  const shown = useRef({ id: '', text: '', version: '' });
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const [raw, setRaw] = useState(isShell || !!session.nativeCli && !session.nativeChat && !nativeConversation(session.engine));
  // Git and Agents open the same panels a Helm chat has.
  const team = useThreadTeam(client, env.id, session.id);
  const agentCount = team.length + (session.nativeCards?.length ?? 0);
  const canvas = useCanvas(client, env, session);
  const panels = useChatPanels(env.id, session.id, canvas);
  const { details, setDetails } = panels;
  const notes = isShell ? undefined : noteStore(env.id, session.id);
  const canvasVisuals = useMemo(() => isShell ? undefined : { shown: canvas.open ? canvas.visual?.ref : undefined, show: canvas.showVisual },
    [isShell, canvas.open, canvas.visual?.ref, canvas.showVisual]);
  const [status, setStatus] = useState(session.status);
  const [compacting, setCompacting] = useState(session.compacting || false);
  // When it entered the status it is in, for "working 14m" beside the word.
  const [statusAt, setStatusAt] = useState(session.updatedAt);
  const storage = useDraftStorage(env.id, session.id);
  const [draft, setDraftValue] = useState(storage.initial);
  const draftRef = useRef(draft);
  const setDraft = (next: SetStateAction<string>) => {
    const value = typeof next === 'function' ? next(draftRef.current) : next;
    draftRef.current = value;
    setDraftValue(value);
    storage.save(value);
  };
  useEffect(() => {
    const restore = (event: Event) => {
      const { env: machine, id, text } = (event as CustomEvent).detail;
      if (machine === env.id && id === session.id) setDraft(current => [text, current].filter(Boolean).join('\n\n'));
    };
    window.addEventListener('helm:restore-draft', restore);
    return () => window.removeEventListener('helm:restore-draft', restore);
  }, [env.id, session.id]);
  const [error, setError] = useState('');
  const [menu, setMenu] = useState(false);
  useDismiss(menu, useCallback(() => setMenu(false), []));
  const eng = engineOf(session.engine);
  // Git is read again whenever the chat starts or stops working, which is
  // when something has usually just changed. A quick chat has no folder.
  const git = useGitStatus(client, env, session.quick ? '' : session.cwd, status === 'working' ? 'working' : `rest:${statusAt ?? 0}`);
  const changed = git.status?.repo ? (git.status.files?.length ?? 0) + (git.status.more ?? 0) : 0;
  const changedPaths = useMemo(() => git.status?.files?.map((f) => f.path) ?? [], [git.status]);

  // A terminal chat's list, kept per account like a Helm chat's: each chat
  // switch starts a new screen, and without it the model chip flashed a raw
  // name or nothing until the machine answered (owner, 2026-10-31).
  const nativeKey = `native:${session.profileId || session.engine}`;
  const [nativeOptions, setNativeOptions] = useState<ModelList | null>(() => session.nativeCli ? peekModels(env.id, nativeKey) : null);
  const [nativeCommands, setNativeCommands] = useState<{ name: string; description?: string; source?: string }[]>([]);
  const [settingBusy, setSettingBusy] = useState(false);
  const [nativeNotice, setNativeNotice] = useState('');
  useEffect(() => {
    setNativeOptions(session.nativeCli ? peekModels(env.id, nativeKey) : null); setNativeCommands([]);
    if (!session.nativeCli) return;
    let stale = false;
    const catalog = followModelRefresh(
      (settled) => client.rpc<ModelList>(env.id, 'model.list', { id: session.id, profileId: session.profileId, ...(settled ? { settled } : {}) }, 30_000),
      (options) => {
        // The same tray a Helm chat has. `default` and `effort` stay empty:
        // the chips show what Claude itself reports, never an account guess.
        if (stale || !Array.isArray(options.models)) return;
        const list = { ...options, default: null, effort: null, speeds: [], speedByModel: {} };
        void saveModels(env.id, nativeKey, list);
        setNativeOptions(list);
      },
      () => {},
    );
    const loadCommands = () => client.rpc<{ commands: typeof nativeCommands }>(env.id, 'session.commands', { id: session.id }, 20_000)
      .then((result) => { if (!stale) setNativeCommands(result.commands ?? []); }).catch(() => {});
    void loadCommands();
    const off = client.on((machine, kind, payload) => {
      if ((kind === 'connection' && payload?.online) || (machine === env.id && kind === 'presence' && payload?.online)) {
        void catalog.refresh(); void loadCommands();
      }
    });
    return () => { stale = true; catalog.stop(); off(); };
  }, [client, env.id, session.id, session.profileId, session.nativeCli, session.engineModel, session.permissionControl, nativeKey]);

  const nativeCommand = async (command: string) => {
    if (settingBusy || sending) return;
    setSettingBusy(true); setError('');
    try {
      await client.input(env.id, { id: session.id, data: command });
      setNativeNotice(command);
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setSettingBusy(false); }
  };
  // A model picked here is checked with Claude first: its PreModelSwitch
  // hook says whether the switch rewrites a warm cache, and only then does
  // Helm ask, with Claude's figures. Helm makes no estimate of its own here.
  const [switchAsk, setSwitchAsk] = useState<{ value: string; warn: string } | null>(null);
  const pickNative = async (kind: Kind, value: string, confirmed = false) => {
    if (settingBusy || sending || kind === 'speed' || status === 'blocked' || !env.online) return;
    setSettingBusy(true); setError('');
    try {
      const check = kind === 'model' && session.nativeChat && session.engine === 'claude' ? { pick: true, ...(confirmed ? {} : { ask: true }) } : {};
      const r = await client.rpc<{ session?: Session; ask?: Recache }>(env.id, `session.${kind}`, { id: session.id, [kind]: value, ...check }, 70_000);
      if (r?.ask) { setSwitchAsk({ value, warn: recacheWarning('model', r.ask, true) }); return; }
      // The machine reads Claude's footer after each shift+tab, so a mode
      // that comes back is one Claude is showing.
      if (kind === 'mode') { if (r?.session) onSession(r.session); }
      // Writing a command is not confirmation that Claude applied it.
      // Keep the reported setting and let the user inspect native output.
      else {
        setNativeNotice(`/${kind} ${value}`);
        if (!session.nativeChat) setRaw(true);
      }
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setSettingBusy(false); }
  };

  // Read back from the CLI's own transcript, so this chat costs a round trip
  // to say anything at all. Paint the copy on the device first: what you read
  // last time is a better opening than a blank screen, and the refresh behind
  // it is usually a second or two.
  const refresh = useCallback(async (): Promise<void> => {
    if (isShell || !mounted.current) return;
    // A hidden page reads nothing. Each read also keeps the machine watching
    // this chat for us; it stops once we stop asking, and the page reads
    // once when it is back in sight.
    if (document.hidden) return;
    if (reading.current) { readAgain.current = true; return; }
    reading.current = true;
    let success = false;
    try {
      // The machine answers `unchanged` when the version we hold is current,
      // so a quiet chat costs a few bytes, not the whole list.
      const older = historyRequested.current;
      const limit = older ? messageLimit.current : 40;
      const known = shown.current.id === session.id ? shown.current.version : '';
      const r = await client.rpc<{ messages?: Message[]; unchanged?: boolean; version?: string; hasMore?: boolean; status?: Session['status'] }>(
        env.id, 'session.messages', { id: session.id, limit, photos: 'later', ...(older ? { pageBytes: (4 << 20) * Math.ceil(limit / 40) } : {}), ...(known ? { known } : {}) }, 15_000);
      if (!mounted.current) return;
      // Most reads repeat the chat on screen. A new list redrew every
      // message, rewrote the saved copy and, for a reader scrolled up,
      // showed "new" when nothing was.
      if (!r.unchanged && r.messages) {
        const text = JSON.stringify(r.messages);
        if (shown.current.id !== session.id || shown.current.text !== text) {
          const fresh = r.messages;
          // A message that did not change keeps its old copy, so only the new and changed ones draw again.
          const now = currentMessages.current;
          const first = fresh.find(m => !m.visual);
          const overlap = !older && now && first ? now.findIndex(m => !m.visual && messageKey(m) === messageKey(first)) : -1;
          const prefix = overlap > 0 ? now!.slice(0, overlap) : [];
          const visuals = new Set(prefix.flatMap(m => m.visual ? [m.visual.ref] : []));
          const merged = keepSameMessages(now, [...prefix, ...fresh.filter(m => !m.visual || !visuals.has(m.visual.ref))]);
          currentMessages.current = merged;
          setMessages(merged);
          if (overlap <= 0 || older) setMoreMessages(r.hasMore ?? fresh.length >= limit);
          saveMessages(env.id, session.id, merged);
        }
        shown.current = { id: session.id, text, version: r.version ?? '' };
      }
      if (older && limit === messageLimit.current) { historyRequested.current = false; setLoadingMessages(false); }
      else if (!older && historyRequested.current) readAgain.current = true;
      if (r.status) setStatus(r.status);
      setReadError(''); success = true;
    } catch (e: any) { if (mounted.current) { setReadError(errorMessage(e)); historyRequested.current = false; setLoadingMessages(false); } }
    finally {
      reading.current = false;
      const again = readAgain.current; readAgain.current = false;
      if (success && again && mounted.current) void refresh();
    }
  }, [client, env.id, session.id, isShell]);

  const readEarlierMessages = async () => {
    if (loadingMessages || historyRequested.current) return;
    messageLimit.current = Math.max(messageLimit.current, messages?.length ?? 0) + 40;
    historyRequested.current = true;
    shown.current.version = '';
    setLoadingMessages(true);
    await refresh();
  };

  useEffect(() => {
    if (isShell || keptMessages.has(`${env.id}:${session.id}`)) return;
    let stale = false;
    loadMessages<Message>(env.id, session.id).then((cached) => {
      if (!stale && cached?.length) {
        messageLimit.current = Math.max(messageLimit.current, cached.length);
        setMessages((now) => now ?? cached);
        setMoreMessages(true);
      }
    });
    return () => { stale = true; };
  }, [env.id, session.id, isShell]);

  useEffect(() => {
    refresh();
    const off = client.on((e, kind, payload) => {
      if (kind === 'connection' && payload?.online) void refresh();
      if (e !== env.id) return;
      if (kind === 'transport' || (kind === 'presence' && payload?.online)) void refresh();
      if (kind === 'session.transcript' && payload?.id === session.id) refresh();
      if (kind === 'session.update' && payload.session?.id === session.id) {
        setStatus(payload.session.status);
        setCompacting(payload.session.compacting || false);
        setStatusAt(payload.session.updatedAt ?? Date.now());
        refresh();
      }
    });
    const catchUp = () => { if (!document.hidden) void refresh(); };
    window.addEventListener('focus', catchUp);
    window.addEventListener('online', catchUp);
    document.addEventListener('visibilitychange', catchUp);
    return () => {
      off(); window.removeEventListener('focus', catchUp); window.removeEventListener('online', catchUp);
      document.removeEventListener('visibilitychange', catchUp);
    };
  }, [client, env.id, session.id, refresh]);

  // The transcript events above are the live stream; the poll is only the
  // reconciliation for a frame that got lost, so it can be slow - and a
  // transcript whose process is gone cannot change at all.
  useLiveInterval(status === 'exited' ? null : 15_000, refresh, [status, refresh]);

  const [sending, setSending] = useState(false);
  const [echo, setEcho] = useState<Message | null>(null);
  const draftFiles = useDraftImages<{ name: string; mime: string; data: string; url: string }>(env.id, session.id);
  const { images, setImages, loading: loadingImages } = draftFiles;
  const unsavedNote = <UnsavedNote words={storage.unsaved} files={draftFiles.unsaved} unread={draftFiles.unread} onRetry={draftFiles.retry} />;
  // A photo starts to travel when it is added, not when its message is sent.
  useEffect(() => { for (const file of images) client.sendPhotoEarly?.(env.id, session.id, file); }, [client, env.id, session.id, images]);
  const sent = useSentDraft(client, env.id, session.id, () => { setDraft(''); void setImages([]); });
  useEffect(() => {
    // Retry on the failure card sends the same words: they leave the box.
    const retried = (event: Event) => {
      const { env: machine, id, messageId } = (event as CustomEvent).detail;
      if (machine === env.id && id === session.id && sent.owns(messageId)) { setDraft(''); void setImages([]); }
    };
    window.addEventListener('helm:retried-send', retried);
    return () => window.removeEventListener('helm:retried-send', retried);
  }, [env.id, session.id]);
  const [preparingImages, setPreparingImages] = useState(false);
  const imageBusy = useRef(0);
  const attachImages = async (files: FileList | File[]) => {
    // A second paste while the first is still being made smaller, saved or
    // sent is added too; it used to be dropped without a word.
    const picked = Array.from(files);
    if (!picked.length) return [];
    imageBusy.current++; setPreparingImages(true); setError('');
    const ready: { name: string; mime: string; data: string; url: string }[] = [];
    const failures: string[] = [];
    try {
      for (const file of picked) {
        try { ready.push(await prepareAttachment(file, client.slowLink?.(env.id))); }
        catch (e: any) { failures.push(`${file.name}: ${errorMessage(e)}`); }
      }
      let before = 0;
      if (ready.length) await setImages(current => { before = current.filter(isImageAttachment).length; return [...current, ...ready]; });
      if (failures.length) setError(`Not added — ${failures.join('; ')}`);
      return numbered(ready, before);
    } finally { imageBusy.current--; setPreparingImages(imageBusy.current > 0); }
  };
  const questionHandle = useRef<QuestionHandle | null>(null);
  const send = async () => {
    let body = draft;
    const attachments = images;
    // Notes wait while the words are a command: a command takes no notes.
    const going = notes && !body.trimStart().startsWith('/') ? readyNotes(notes.list()) : [];
    if ((!body.trim() && !attachments.length && !going.length) || sending || settingBusy || imageBusy.current > 0 || loadingImages) return;
    // While Claude's question is on screen, typing is the answer to it.
    if (questionHandle.current && body.trim() && !attachments.length) {
      if (questionHandle.current.submit(body.trim()) === 'sent') setDraft('');
      return;
    }
    // `/model` on its own opens the model picker, as it does in a Helm chat.
    if (session.nativeCli && /^\/model$/i.test(body.trim()) && !attachments.length && nativeControls.show('model')) {
      setDraft('');
      return;
    }
    if (going.length) {
      // The draft holds the notes before their chips go, so no moment loses them.
      body = withNotes(body.trim(), going);
      setDraft(body);
      notes!.remove(...going.map((note) => note.id));
    }
    setSending(true); setError('');
    const messageId = newMessageId();
    // Shown at the tap, not after the machine answers. A failure takes it away again.
    if (!attachments.length && !body.trimStart().startsWith('/') && status !== 'working') setEcho({ role: 'user', text: body, tools: [], at: Date.now() });
    sent.begin(messageId);
    const clearSent = async () => {
      // After a chat switch the saved draft can hold the next message.
      if (!sent.mounted.current && !sent.owns(messageId)) return;
      setDraft(current => current === body ? '' : current);
      await setImages(current => current.filter(image => !attachments.includes(image)));
    };
    try {
      const result = await client.input(env.id, { id: session.id, data: body + '\n',
        ...(attachments.length ? { attachments: attachments.map(image => ({ filename: image.name, mime: image.mime, data: image.data })) } : {}) }, 120_000, messageId);
      await clearSent();
      if (session.nativeChat && (result?.terminal || body.trimStart().startsWith('/'))) setNativeNotice(body.trim());
      else {
        // The next read replaces this guess, as it always did.
        shown.current = { id: '', text: '', version: '' };
        setMessages((m) => m ? [...m, { role: 'user', text: body, tools: [], at: Date.now(),
          attachments: attachments.map(image => ({ filename: image.name, mime: image.mime, data: image.data })) }] : m);
      }
      setTimeout(refresh, 600);
    } catch (e: any) {
      // Still on its way: the app keeps sending it and the chat shows it.
      // Words left in the box would invite a second copy.
      if (sent.onItsWay(messageId)) await clearSent();
      else setError(errorMessage(e));
    }
    finally { sent.end(messageId); setSending(false); setEcho(null); }
  };

  const key = async (k: string) => {
    try { await client.rpc(env.id, 'session.keys', { id: session.id, keys: [k] }); }
    catch (e: any) { setError(errorMessage(e)); }
  };

  const [killing, setKilling] = useState(false);
  const [naming, setNaming] = useState(false);
  const [browserTabs, setBrowserTabs] = useState(false);
  const [opening, setOpening] = useState(false);
  const newTerminal = async () => {
    if (!onNewTerminal) return;
    setOpening(true);
    try { await onNewTerminal(); } catch (e: any) { setError(errorMessage(e)); } finally { setOpening(false); }
  };

  const stopNative = async () => {
    try { await client.rpc(env.id, 'session.interrupt', { id: session.id }); }
    catch (e: any) { setError(errorMessage(e)); }
  };

  // Deleted here or on another device: leave the chat once, not twice.
  const closed = useRef(false);
  const closeOnce = useCallback(() => { if (closed.current) return; closed.current = true; onClosed(); }, [onClosed]);
  useEffect(() => { if (session.deleted) closeOnce(); }, [session.deleted, closeOnce]);
  const kill = async () => {
    // A terminal closes at once, like a terminal app's tab. Its machine may
    // be off (a shutdown ends the shell anyway) and then never answers, or
    // answers only after a long wait.
    if (isShell) {
      client.rpc(env.id, 'session.kill', { id: session.id }).catch(() => {});
      closeOnce();
      return;
    }
    try { await client.rpc(env.id, 'session.kill', { id: session.id }); closeOnce(); }
    catch (e: any) { setError(errorMessage(e)); }
  };

  // A terminal's own tab keys, the way a terminal app has them: Ctrl/Cmd+T a
  // new one, Ctrl/Cmd+W closes this one, Ctrl(+Shift)+Tab walks them. Taken
  // before xterm sees them, so the shell's Ctrl+W (delete a word) and Ctrl+T
  // give way here. Only the Helm app window gets these keys; an ordinary
  // browser tab keeps them for itself.
  const terminalKeys = useRef({ newTerminal, kill, terminals, session, onSwitch, opening });
  terminalKeys.current = { newTerminal, kill, terminals, session, onSwitch, opening };
  useEffect(() => {
    if (!isShell) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.altKey || event.isComposing || document.querySelector('[aria-modal="true"]')) return;
      const { newTerminal, kill, terminals, session, onSwitch, opening } = terminalKeys.current;
      const mod = event.ctrlKey || event.metaKey;
      const key = event.key.toLowerCase();
      if (event.key === 'Tab' && event.ctrlKey && !event.metaKey) {
        event.preventDefault(); event.stopPropagation();
        const at = terminals.findIndex((t) => t.id === session.id);
        if (terminals.length < 2 || at < 0) return;
        const next = terminals[(at + (event.shiftKey ? -1 : 1) + terminals.length) % terminals.length];
        onSwitch?.(next);
      } else if (mod && !event.shiftKey && key === 't') {
        event.preventDefault(); event.stopPropagation();
        if (!opening) void newTerminal();
      } else if (mod && !event.shiftKey && key === 'w') {
        event.preventDefault(); event.stopPropagation();
        void kill();
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [isShell]);

  const archive = async () => {
    setMenu(false);
    try { await client.rpc(env.id, 'session.archive', { id: session.id, archived: !session.archived }); onArchived(); }
    catch (e: any) { setError(errorMessage(e)); }
  };
  // A chat Helm has no record of (a found CLI chat, a terminal pane) has nothing to pin.
  const pinnable = !/^(pane:|found:)/.test(session.id);
  const pin = async () => {
    setMenu(false);
    try { onSession((await client.rpc<{ session: Session }>(env.id, 'session.pin', { id: session.id, pinned: !session.pinnedAt })).session); }
    catch (e: any) { setError(errorMessage(e)); }
  };

  // Terminals are named by the machine ("Terminal 3") and agents by their
  // first prompts; both are guesses worth correcting.
  const renameThread = async (next: string) => {
    if (next === session.title) return;
    try {
      const r: any = await client.rpc(env.id, 'session.title', { id: session.id, title: next });
      onSession(r.session);
    } catch (e: any) { setError(errorMessage(e)); }
  };

  const nativeProfile = nativeOptions?.profileId ?? session.profileId;
  const limits = useAccountLimits(client, env.id, session.engine, nativeProfile);

  const nativePrefs = trayPrefs({ client, env: env.id, engine: session.engine, profileId: nativeOptions?.profileId,
    options: nativeOptions, setOptions: setNativeOptions, setError });
  const openNativeControl = async (kind: NativeControl) => {
    if (settingBusy || sending || status === 'blocked' || status === 'working' || !env.online) return;
    setSettingBusy(true); setError('');
    try {
      await client.rpc(env.id, 'session.control', { id: session.id, kind }, 70_000);
      setRaw(true);
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setSettingBusy(false); }
  };
  const nativeControls = Controls({ options: nativeOptions, session,
    busy: settingBusy || sending || status === 'blocked' || (!session.nativeChat && status === 'working') || !env.online,
    onPick: pickNative, onNativeControl: openNativeControl, ...nativePrefs });
  // The same keys as a Helm chat, wherever this tray is shown.
  useChatKeys(session.nativeCli ? {
    effort: () => nativeControls.step('effort'),
    model: () => nativeControls.step('model'),
    ...(session.nativeChat ? { agents: () => setDetails((open) => open === 'agents' ? null : 'agents') } : {}),
  } : {});
  useDeleteKey(isShell ? null : () => setKilling(true));

  useEffect(() => {
    if (!session.nativeChat || raw) return;
    const onKey = (event: KeyboardEvent) => {
      if (!modeKey(event) || settingBusy || sending || status === 'blocked' || !env.online) return;
      const ring = (nativeOptions?.modes ?? []).filter(mode => mode.id !== 'plan');
      if (ring.length < 2) return;
      event.preventDefault();
      const at = ring.findIndex(mode => mode.id === session.mode);
      void pickNative('mode', ring[(at + 1) % ring.length].id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [session.nativeChat, session.mode, raw, nativeOptions, settingBusy, sending, status, env.online]);


  const composer = (ask: { banner?: ReactNode; ask?: 'question' | 'approval' } = {}) => (
    <Composer
      {...ask}
      onTranscribe={onTranscribe}
      draft={draft} setDraft={setDraft} notes={notes} onSend={send} onKey={key}
      // The phone key row is for typing into a plain terminal; an agent chat
      // has its own controls. A terminal Pi stops on Esc (sessions.interrupt).
      keys={isShell} preparing={sending || preparingImages || loadingImages} shrinking={preparingImages}
      commands={session.nativeCli ? nativeCommands : undefined}
      foot={session.nativeCli ? nativeControls.chips : undefined}
      statusLine={nativeProfile || limits.length || session.context ? <LimitsLine windows={limits} account={nativeProfile || undefined} context={session.context && <ContextLimit client={client} env={env} machines={machines} session={session} />} /> : undefined}
      compacting={compacting || undefined}
      onAttach={session.nativeChat ? attachImages : undefined} attachments={images}
      onRemoveAttachment={index => setImages(current => current.filter((_, i) => i !== index))}
      canAttach={!!session.nativeChat}
      onAttachUnsupported={() => setError('This terminal cannot receive images from chat. Open a Claude or Codex chat to attach images.')}
      waiting={status === 'blocked'} engine={eng.label}
      working={status === 'working' || status === 'blocked'}
      onStop={session.nativeCli && session.engine === 'pi' ? stopNative : undefined}
      history={(messages ?? []).filter((message) => message.role === 'user').map((message) => message.text)}
    >
      {nativeControls.sheet}
      {switchAsk && (
        <Confirm
          title="Change it anyway?"
          body={switchAsk.warn}
          confirmLabel="Change" busy={settingBusy}
          onCancel={() => setSwitchAsk(null)}
          onConfirm={() => { const { value } = switchAsk; setSwitchAsk(null); void pickNative('model', value, true); }}
        />
      )}
      <ErrorBar className="floating" text={error || (!messages && readError) || ''} onClose={error ? () => setError('') : undefined} />
      {unsavedNote}
    </Composer>
  );

  const toggleCanvas = canvas.toggle;
  const shownMessages = useMemo(() => echo && messages ? [...messages, echo] : messages, [messages, echo]);
  const loadChatPhoto = useCallback((ref: string) => loadPhoto(client, env.id, session.id, ref), [client, env.id, session.id]);
  const where = [env.name, session.quick ? 'sketch' : chatFolder(session), eng.label, (session as any).model ?? ''].filter(Boolean).join(' · ');

  return (
    <>
      <DeliveryStatus client={client} env={env.id} id={session.id} machine={env.name} />
      <div className="bar">
        <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
        {/* As in a Helm chat: the title and what needs a look now. Where it
            runs and with what are a hover away and in the ⋯ menu. */}
        <div className="titles" title={where}>
          <h1 dir="auto">{session.title}</h1>
          {!isShell && messages && (readError || !env.online) && <span className="sub"><span className="offline" role="status">Saved chat · reconnecting…</span></span>}
        </div>
        <StatusChip status={compacting && status === 'working' ? 'compacting' : status} at={statusAt} />
        {/* Git is in every chat's header, as in a Helm chat, terminal or not.
            Hiding it here made it look gone. The sheet says when there is no Git. */}
        <button className="iconbtn thread-details-launch" aria-label={changed > 0 ? `Git: ${changed} changed files` : 'Git'} title={`${panels.dock === 'git' ? 'Close' : 'Open'} Git`}
          aria-pressed={panels.dock === 'git'} onClick={() => panels.toggle('git')}><Icon name="git" size={17} />{changed > 0 && <b className="cbadge">{changed > 99 ? '99+' : changed}</b>}</button>
        {!isShell && <button className="iconbtn" title={`${canvas.open ? 'Close' : 'Open'} canvas (Ctrl/⌘ Shift D)`} aria-label="Canvas" aria-pressed={canvas.open}
          onClick={toggleCanvas}><Icon name="canvas" size={17} /></button>}
        {!isShell && !isExternal && (
          <button className="iconbtn" title={raw ? 'Show chat' : 'Show terminal'} aria-label={raw ? 'Show chat' : 'Show terminal'} onClick={() => setRaw((v) => !v)}>
            <Icon name={raw ? 'raw' : 'terminal'} size={18} />
          </button>
        )}
        {/* A Claude terminal chat starts Helm helpers like any chat. Another
            CLI's terminal only lists the helpers that CLI ran itself. */}
        {!isShell && (agentCount > 0 || session.nativeChat || !!session.nativeCards?.length) && (
          <button className="iconbtn thread-details-launch" aria-label="Agents" title="Agents" onClick={() => setDetails('agents')}>
            <Icon name="subagents" size={17} />{agentCount > 0 && <b className="cbadge quiet">{agentCount}</b>}
          </button>
        )}
        {isShell && onNewTerminal && (
          <button className="iconbtn" title="New terminal" aria-label="New terminal" disabled={opening} onClick={() => void newTerminal()}>
            <Icon name="plus" size={18} />
          </button>
        )}
        <button className="iconbtn" title="more" aria-label="more" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu((v) => !v)}><Icon name="more" size={18} /></button>
        {menu && (isShell ? (
          <div className="menu" onClick={() => setMenu(false)}>
            <button onClick={() => setNaming(true)}>Rename terminal</button>
            {onSendFolder && <button disabled={!env.online} onClick={onSendFolder}>Send folder</button>}
            <button className="destructive" onClick={() => setKilling(true)}>Close terminal</button>
          </div>
        ) : (
          <div className="menu" onClick={() => setMenu(false)}>
            <button onClick={() => setNaming(true)}>Rename chat</button>
            {session.nativeChat && <>
              <button disabled={settingBusy || sending || status === 'blocked' || !env.online} onClick={() => void nativeCommand('/permissions')}>Claude permissions</button>
              <button disabled={settingBusy || sending || status === 'blocked' || !env.online} onClick={() => void nativeCommand('/config')}>Claude settings</button>
            </>}
            {onSendFolder && <button disabled={!env.online} onClick={onSendFolder}>Send folder</button>}
            <button onClick={() => setBrowserTabs(true)}>Browser tabs</button>
            {panels.wide && chatTerminals && <button onClick={() => panels.toggle('terminal')}>{panels.dock === 'terminal' ? 'Close terminal beside chat' : 'Terminal here'}</button>}
            {!isExternal && onSendTask && <button disabled={!env.online} onClick={onSendTask}>Send task to another machine</button>}
            {pinnable && <button onClick={pin}>{session.pinnedAt ? 'Unpin chat' : 'Pin chat'}</button>}
            <button onClick={archive}>{session.archived ? 'Restore chat' : 'Archive chat'}</button>
            <button className="destructive" onClick={() => setKilling(true)}>{session.nativeCli ? 'Stop chat' : 'Delete chat'}</button>
            <p className="menu-facts">{where}</p>
          </div>
        ))}
      </div>

      {panels.dock === 'git' && <GitDock wide={panels.wide} client={client} env={env} cwd={session.quick ? '' : session.cwd} sessionId={session.id} notes={notes} file={panels.file} onFile={canvas.openFile} git={git.status} reload={git.reload}
        title={isShell ? '' : session.title} working={status === 'working'} onClose={panels.close} />}
      {panels.dock === 'terminal' && chatTerminals && !isShell && <TerminalDock client={client} env={env} chat={session.id} cwd={session.quick || !session.cwd ? '~' : session.cwd}
        pressed={panels.pressed} terminals={chatTerminals} onClose={panels.close} />}
      {details && <ThreadDetails client={client} env={env} team={team} session={session} nativeOnly={!session.nativeChat} onClose={() => setDetails(null)}
        onOpenNative={onOpenNative ? (agent) => { setDetails(null); onOpenNative(agent); } : undefined} />}
      {canvas.open && <Canvas client={client} env={env} cwd={session.quick ? '' : session.cwd} changed={changedPaths} path={canvas.path} onPath={canvas.setPath}
          visual={canvas.visual} onVisual={canvas.setVisual} read={readVisual} onClose={() => canvas.setOpen(false)}
          pages={chatPages((messages ?? []).map((m) => m.visual && { visual: m.visual, at: typeof m.at === 'number' ? m.at : Date.parse(m.at ?? '') }))} />}

      {/* Every open terminal on this machine, one tap apart. */}
      {isShell && terminals.length > 1 && (
        <div className="termtabs" role="tablist" aria-label="Open terminals">
          {terminals.map((t) => (
            <button key={t.id} role="tab" aria-selected={t.id === session.id}
              className={t.id === session.id ? 'on' : undefined}
              onClick={() => { if (t.id !== session.id) onSwitch?.(t); }}>
              <Icon name="terminal" size={13} />{t.title}
            </button>
          ))}
        </div>
      )}

      {browserTabs && <BrowserTabs client={client} env={env.id} sessionId={session.id} title={session.title} online={env.online} onClose={() => setBrowserTabs(false)} />}
      {naming && (
        <TextPrompt
          title={isShell ? 'Name this terminal' : 'Name this chat'} value={session.title}
          onCancel={() => setNaming(false)} onSubmit={renameThread}
        />
      )}
      {killing && (
        <Confirm
          title={isShell ? `Close "${session.title}"?` : session.nativeCli ? `End "${session.title}"?` : `Delete "${session.title}"?`}
          body={isShell
            ? 'All programs in this terminal stop.'
            : session.nativeCli ? 'This stops the agent program on your laptop. Close this view to leave it running.' : 'The agent stops and this chat leaves Helm.'}
          confirmLabel={isShell ? 'Close' : session.nativeCli ? 'Stop chat' : 'Delete'} danger enterConfirms
          onCancel={() => setKilling(false)}
          onConfirm={() => { setKilling(false); kill(); }}
        />
      )}

      <ExternalSessionNotice session={session}
        onTakeOver={(cancel) => client.rpc(env.id, 'session.takeover', { id: session.id, cancel }, 20_000)} />
      {raw
        ? <Suspense fallback={<div className="xterm-host" />}>
            <Terminal client={client} env={env.id} sessionId={session.id} />
          </Suspense>
        : <PhotoLoader.Provider value={loadChatPhoto}><Chat messages={shownMessages} earlier={moreMessages} loadingEarlier={loadingMessages} onEarlier={readEarlierMessages} status={status} compacting={compacting} readVisual={readVisual} canvas={canvasVisuals} /></PhotoLoader.Provider>}

      {session.nativeChat && raw && !session.nativeCli && <NativeClaudeApprovals client={client} env={env.id} sessionId={session.id} />}
      {session.nativeChat && !raw && nativeNotice && (
        <div className="composer-wrap"><div className="composer-col">
          <div className="banner native-command" role="status">
            <span>Sent <code>{nativeNotice}</code> to {eng.label}.</span>
            <button className="ghost" onClick={() => setRaw(true)}>View in terminal</button>
            <button className="iconbtn" aria-label="Dismiss command notice" onClick={() => setNativeNotice('')}><Icon name="close" size={14} /></button>
          </div>
        </div></div>
      )}
      {(!raw || session.nativeCli) && (session.nativeChat
        ? <NativeClaudeApprovals client={client} env={env.id} sessionId={session.id} handle={questionHandle}>{composer}</NativeClaudeApprovals>
        : composer())}
      {raw && !session.nativeCli && <ErrorBar className="floating" text={error} onClose={() => setError('')} />}
      {raw && !session.nativeCli && unsavedNote}
    </>
  );
}

function NativeClaudeApprovals({ client, env, sessionId, handle, children }: {
  client: Client; env: string; sessionId: string;
  /** Where a question banner leaves the way to answer it with what is typed in the composer. */
  handle?: React.MutableRefObject<QuestionHandle | null>;
  /** With a render function the request becomes the top of that composer; without, it stands alone. */
  children?: (ask: { banner?: ReactNode; ask?: 'question' | 'approval' }) => ReactNode;
}) {
  const { log, refresh } = useSessionLog(client, env, sessionId);
  const pending = log.pending[0];
  const [busy, setBusy] = useState(false), [error, setError] = useState('');
  const answer = async (decision: Decision) => {
    if (!pending) return;
    setBusy(true); setError('');
    try { await client.rpc(env, 'session.answer', { id: sessionId, requestId: pending.requestId, decision }); await refresh(); }
    catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const hold = useCallback((h: QuestionHandle | null) => { if (handle) handle.current = h; }, [handle]);
  if (children) {
    return <>{children({
      ask: pending ? (pending.kind === 'question' ? 'question' : 'approval') : undefined,
      banner: pending ? <div className="ask-box">
        <PermissionSheet key={pending.requestId} variant="banner" permission={pending} busy={busy} onAnswer={d => void answer(d)} onHandle={hold}
          savePassword={(password) => client.rpc(env, 'sudo.setup', { do: 'save', password }, 30_000)} />
        <ErrorBar text={error} onClose={() => setError('')} />
      </div> : undefined,
    })}</>;
  }
  if (!pending && !error) return null;
  return <div className="composer-wrap"><div className="composer-col">
    {pending && <PermissionSheet key={pending.requestId} permission={pending} busy={busy} onAnswer={d => void answer(d)}
      savePassword={(password) => client.rpc(env, 'sudo.setup', { do: 'save', password }, 30_000)} />}
    <ErrorBar text={error} onClose={() => setError('')} />
  </div></div>;
}

function messageKey(m?: Message): string {
  return m?.sourceId ?? JSON.stringify([m?.at, m?.role, m?.text, m?.tools]);
}

function keepSameMessages(was: Message[] | null, next: Message[]): Message[] {
  if (!was?.length) return next;
  const saved = new Map(was.map(m => [JSON.stringify(m), m]));
  return next.map(m => saved.get(JSON.stringify(m)) ?? m);
}

const Chat = memo(function Chat({ messages, earlier, loadingEarlier, onEarlier, status, compacting = false, readVisual, canvas }: {
  messages: Message[] | null; earlier: boolean; loadingEarlier: boolean; onEarlier: () => Promise<void>;
  status: string; compacting?: number | boolean; readVisual?: VisualReader; canvas?: CanvasVisuals;
}) {
  const box = useRef<HTMLDivElement>(null);
  useCopySelection(box);
  useEarlierOnScroll(box, earlier, loadingEarlier, onEarlier);
  const stuck = useRef(true);
  const [unread, setUnread] = useState(false);
  const count = messages?.length ?? 0;
  const anchor = useRef<{ node: Element; top: number }>();
  const mark = () => {
    const el = box.current;
    if (!el) return;
    const top = el.getBoundingClientRect().top;
    for (const node of el.querySelectorAll('.timeline-row')) {
      if (node.getBoundingClientRect().bottom > top) {
        anchor.current = { node, top: node.getBoundingClientRect().top - top }; break;
      }
    }
  };
  const onScroll = () => {
    const el = box.current;
    if (!el) return;
    stuck.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    if (stuck.current) setUnread(false);
    else mark();
  };
  const last = useRef<Message | undefined>();
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    if (stuck.current) el.scrollTop = el.scrollHeight;
    else {
      const held = anchor.current;
      if (held?.node.isConnected) el.scrollTop += held.node.getBoundingClientRect().top - el.getBoundingClientRect().top - held.top;
      if (last.current && messageKey(last.current) !== messageKey(messages?.at(-1))) setUnread(true);
      mark();
    }
    last.current = messages?.at(-1);
  }, [messages, status]);
  const occurrences = new Map<string, number>();
  const keys = (messages ?? []).map(m => {
    const key = m.sourceId ?? JSON.stringify([m.at, m.role]), n = occurrences.get(key) ?? 0;
    occurrences.set(key, n + 1); return `${key}:${n}`;
  });

  const jump = () => {
    const el = box.current;
    if (el) { el.scrollTop = el.scrollHeight; stuck.current = true; setUnread(false); }
  };

  return (
    <div className="chat-wrap">
      <div className="chat" ref={box} onScroll={onScroll}>
        <div className="timeline">
          {earlier && <button className="earlier" onClick={onEarlier} disabled={loadingEarlier}>{loadingEarlier ? 'Loading…' : 'Earlier in this chat'}</button>}
          {messages === null && <p className="placeholder">Loading chat…</p>}
          {messages?.length === 0 && (
            <p className="placeholder">
              {status === 'blocked' || status === 'working'
                ? 'This chat has no messages. Open the terminal view to see the agent’s work.'
                : 'Send a message to start the chat.'}
            </p>
          )}
          <Visuals.Provider value={readVisual}><CanvasContext.Provider value={canvas}>{messages?.map((m, i) => <WindowedRow key={keys[i]} enabled={count > 24} eager={i >= count - 8}><Turn m={m} /></WindowedRow>)}</CanvasContext.Provider></Visuals.Provider>
          {compacting ? <CompactionLine live />
            : status === 'working' && <div className="working"><span className="shine">Working…</span></div>}
        </div>
      </div>
      {unread && <button className="jump" onClick={jump}><Icon name="arrow-down" size={14} />new</button>}
    </div>
  );
});

const Turn = memo(function Turn({ m }: { m: Message }) {
  if (m.visual) return <div className="turn assistant"><VisualReply visual={m.visual} /></div>;
  if (m.role === 'user') {
    const display = userMessage(m.text, m.attachments);
    return (
      <div className="turn user">
        <div className="bubble">{!!display.attachments?.length && <div className="turn-images">{display.attachments.map((a, i) => <TurnPhoto key={i} photo={a} number={i + 1} />)}</div>}<MessageText text={display.text ?? ''} /></div>
      </div>
    );
  }
  // Every step folds into one line you can open, whatever the count.
  const kinds = new Map<string, number>();
  for (const t of m.tools) { const k = toolKind(t.name); kinds.set(k, (kinds.get(k) ?? 0) + 1); }
  const word = (k: string, n: number) => k === 'read' ? (n === 1 ? 'Read 1 file' : `Read ${n} files`)
    : k === 'edit' ? (n === 1 ? 'Edited 1 file' : `Edited ${n} files`)
    : k === 'run' ? (n === 1 ? 'Ran 1 command' : `Ran ${n} commands`)
    : k === 'search' ? (n === 1 ? 'Searched' : `Searched ${n} times`)
    : (n === 1 ? 'Used 1 tool' : `Used ${n} tools`);
  const summary = [...kinds].map(([k, n]) => word(k, n)).join(' · ');
  const many = m.tools.length > 1;
  const rows = m.tools.map((t, j) => (
    <div key={j} className="act">
      <span className="aicon"><Icon name={toolKind(t.name)} size={15} /></span>
      <span className="alabel"><b>{t.name}</b>{t.input && <> {t.input}</>}</span>
    </div>
  ));
  return (
    <div className="turn assistant">
      {m.tools.length > 0 && (many
        ? <details className="actgroup"><summary><span className="aicon"><Icon name="tool" size={15} /></span><span className="alabel">{summary}</span><span className="achev"><Icon name="forward" size={13} /></span></summary>{rows}</details>
        : rows)}
      {m.text && <Markdown text={m.text} className="prose" />}
      {!m.text && !m.tools.length && m.thinking && <div className="act"><span className="aicon"><Icon name="think" size={15} /></span><span className="alabel">Thinking</span></div>}
    </div>
  );
});
