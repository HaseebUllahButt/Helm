import { useEffect, useRef, useState } from 'react';
import type { Client, Environment } from '../client';
import { errorMessage } from '../errors';
import { BackIcon, Icon } from '../Icon';
import { Markdown } from '../Markdown';
import { usePageHidden } from '../usePageHidden';
import '../dot.css';

type Message = { id: string; created: string; task: string; reply: string | null; answered: string | null };
type History = { messages: Message[]; older: boolean };
const time = (value: string) => new Date(value.replace(' ', 'T') + 'Z')
  .toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

export function DotView({ client, host, onBack }: { client: Client; host?: Environment; onBack: () => void }) {
  const [history, setHistory] = useState<History>();
  const [limit, setLimit] = useState(50);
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
        const next = await client.rpc<History>(target, 'dot.inbox', { action: 'history', limit });
        if (closed) return;
        setHistory(next);
        setError('');
        timer = setTimeout(read, 5000);
      } catch (e) {
        if (!closed) setError(errorMessage(e));
      }
    };
    void read();
    return () => { closed = true; clearTimeout(timer); };
  }, [target, client, limit, refresh, hidden]);

  useEffect(() => {
    const el = scroller.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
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
        {history?.older && <button className="linkish" onClick={() => { pinned.current = false; setLimit(n => n + 50); }}>Earlier messages</button>}
        {history?.messages.map(m => <article key={m.id}>
          <div className="dot-question">{m.task}</div>
          <div className="dot-stamp">{time(m.created)}{m.reply === null && ' · Queued'}</div>
          {m.reply !== null && <div className="dot-answer">
            <img className="dot-mark" src="/dot.png" alt="" />
            <div><strong>Dot</strong> {m.answered && <time>{time(m.answered)}</time>}
              <Markdown text={m.reply} /></div>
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
      <div className="dot-note">{target ? 'Dot receives messages when it checks its inbox.' : 'The Dot inbox is offline.'}</div>
    </div>
  </>;
}
