import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { Client, Environment } from '../client';
import { errorMessage } from '../errors';
import { BackIcon, Icon } from '../Icon';
import { Markdown } from '../Markdown';
import { usePageHidden } from '../usePageHidden';
import '../dot.css';

type Message = { id: string; created: string; task: string | null; reply: string | null; answered: string | null;
  archived?: boolean; delivery?: 'sent' | 'waiting' | 'sending' | null; files?: string[]; links?: [string, string][]; quote?: string };
const STAMP = { sent: 'Sent', sending: 'Sending…', waiting: 'Waiting for a computer that is signed in to Dot', none: 'Not sent' };
function ArchivedText({ message, text }: { message: Message; text: string }) {
  return <div className="dot-archive">
    {message.quote && <blockquote>{message.quote}</blockquote>}
    {text}
    {message.files?.map((name, i) => <div className="dot-file" key={i}><Icon name="folder" size={14} /> {name}</div>)}
    {message.links?.map(([label, href], i) => /^https?:\/\//i.test(href) &&
      <a key={i} href={href} rel="noopener noreferrer" target="_blank">{label || href}</a>)}
  </div>;
}
type History = { messages: Message[]; older: boolean };
const time = (value: string) => new Date(value.replace(' ', 'T') + 'Z')
  .toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function DotView({ client, host, onBack }: { client: Client; host?: Environment; onBack: () => void }) {
  const [history, setHistory] = useState<History>();
  const [loadingPast, setLoadingPast] = useState(false);
  const anchor = useRef<{ row: HTMLElement; top: number }>();
  const [refresh, reload] = useState(0);
  const [error, setError] = useState('');
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);
  const pending = useRef<{ id: string; text: string }>();
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const hidden = usePageHidden();
  const target = host?.online ? host.id : null;

  useEffect(() => {
    if (!target || hidden) return;
    let closed = false, timer: ReturnType<typeof setTimeout>;
    const read = async () => {
      try {
        const next = await client.rpc<History>(target, 'dot.inbox', { action: 'history' });
        if (closed) return;
        setHistory(prev => {
          // Refresh the newest page without downloading earlier pages again.
          const overlap = prev?.messages.findIndex(m => m.id === next.messages[0]?.id) ?? -1;
          if (!prev || !next.older || overlap <= 0) return next;
          return { older: prev.older, messages: [...prev.messages.slice(0, overlap), ...next.messages] };
        });
        setError('');
        timer = setTimeout(read, 5000);
      } catch (e) {
        if (!closed) setError(errorMessage(e));
      }
    };
    void read();
    return () => { closed = true; clearTimeout(timer); };
  }, [target, client, refresh, hidden]);

  const earlier = async () => {
    const before = history?.messages[0]?.id;
    if (!target || !before || loadingPast) return;
    setLoadingPast(true);
    try {
      const page = await client.rpc<History>(target, 'dot.inbox', { action: 'history', before });
      const row = scroller.current?.querySelector('article');
      if (row) anchor.current = { row, top: row.getBoundingClientRect().top };
      pinned.current = false;
      setHistory(prev => prev?.messages[0]?.id === before
        ? { older: page.older, messages: [...page.messages, ...prev.messages] } : prev);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setLoadingPast(false);
    }
  };

  useLayoutEffect(() => {
    const el = scroller.current;
    const held = anchor.current;
    anchor.current = undefined;
    if (el && held?.row.isConnected) el.scrollTop += held.row.getBoundingClientRect().top - held.top;
    else if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [history]);

  const send = async () => {
    const text = draft.trim();
    if (!target || sending || !text) return;
    // A lost acknowledgement can leave a message in the inbox. Retry with its original ID.
    if (pending.current?.text !== text) {
      const bytes = crypto.getRandomValues(new Uint8Array(8));
      pending.current = { id: Array.from(bytes, b => b.toString(16).padStart(2, '0')).join(''), text };
    }
    setSending(true);
    try {
      await client.rpc(target, 'dot.inbox', { action: 'send', ...pending.current });
      pending.current = undefined;
      setDraft('');
      pinned.current = true;
      reload(n => n + 1);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setSending(false);
      input.current?.focus();
    }
  };

  return <>
    <div className="bar">
      <button className="iconbtn back" aria-label="Back" onClick={onBack}><BackIcon /></button>
      <img className="dot-mark" src="/dot.png" alt="" />
      <div className="titles"><h1>Dot</h1></div>
      <button className="iconbtn" aria-label="Refresh messages" title="Refresh messages" disabled={!target}
        onClick={() => reload(n => n + 1)}><Icon name="refresh" /></button>
    </div>
    <div className="scroll dot-scroll" ref={scroller} onScroll={e => {
      const el = e.currentTarget;
      pinned.current = el.scrollHeight - el.clientHeight - el.scrollTop < 48;
    }}>
      {!history && target && !error && <p className="dot-note">Loading messages…</p>}
      {history?.messages.length === 0 && <div className="dot-welcome">
        <img className="dot-mark" src="/dot.png" alt="" />
        <h2>Message Dot</h2>
        <p>Send a question or a task. You can continue here from any machine.</p>
      </div>}
      <div className="dot-column" aria-live="polite">
        {history?.older && <button className="linkish" disabled={loadingPast} onClick={() => void earlier()}>
          {loadingPast ? 'Loading…' : 'Earlier messages'}
        </button>}
        {history?.messages.map(m => <article key={m.id}>
          {m.task !== null && <>
            <div className="dot-question">{m.archived ? <ArchivedText message={m} text={m.task} /> : m.task}</div>
            <div className="dot-stamp">{time(m.created)}{!m.archived && m.reply === null && ` · ${STAMP[m.delivery ?? 'none']}`}</div>
          </>}
          {m.reply !== null && <div className="dot-answer">
            <img className="dot-mark" src="/dot.png" alt="" />
            <div><strong>Dot</strong> {m.answered && <time>{time(m.answered)}</time>}
              {m.archived ? <ArchivedText message={m} text={m.reply} /> : <Markdown text={m.reply} />}</div>
          </div>}
        </article>)}
      </div>
    </div>
    <div className="dot-write dot-column">
      {error && <div className="banner warn" role="alert"><span>{error}</span>
        <button className="linkish" onClick={() => reload(n => n + 1)}>Retry</button>
        <button className="iconbtn" aria-label="Close error" onClick={() => setError('')}><Icon name="close" /></button></div>}
      <form onSubmit={e => { e.preventDefault(); void send(); }}>
        <textarea ref={input} aria-label="Message Dot" placeholder="Message Dot" value={draft} readOnly={sending}
          onChange={e => setDraft(e.target.value)} rows={2} onKeyDown={e => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing && !e.shiftKey &&
              (e.metaKey || e.ctrlKey || matchMedia('(pointer: fine)').matches)) {
              e.preventDefault(); void send();
            }
          }} />
        <button type="submit" className="iconbtn" aria-label="Send to Dot" disabled={!target || sending || !draft.trim()}>
          <Icon name="arrow-up" size={20} />
        </button>
      </form>
      <div className="dot-note">{target ? 'Send at any time. Dot can work on many topics at once.' : 'The Dot inbox is offline.'}</div>
    </div>
  </>;
}
