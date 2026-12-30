import { useEffect, useState } from 'react';
import { ErrorBar } from './ErrorBar';

type Session = { expires: number; now: number; targets: { name: string; tool: string; online: boolean }[] };
type Message = { content: string; role: 'user' | 'assistant' };
const [id, token] = location.hash.slice('#guest='.length).split('.');
const storage = 'guest.' + id;
const browser = sessionStorage.getItem(storage) || btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
  .replaceAll('+', '-').replaceAll('/', '_').replace('=', '');
sessionStorage.setItem(storage, browser);

export default function GuestWorkspace() {
  const [session, setSession] = useState<Session>();
  const [ended, setEnded] = useState(false);
  const [error, setError] = useState('');
  const [offline, setOffline] = useState(false);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState(0);
  const [code, setCode] = useState('print("Hello from Helm!")');
  const [output, setOutput] = useState('');
  const [message, setMessage] = useState('');
  const [chats, setChats] = useState<Record<number, Message[]>>({});
  const chat = chats[target] ?? [];
  const tool = session?.targets[target];
  const python = tool?.tool === 'python';
  async function request(action: string, data = {}) {
    const res = await fetch('/api/guest', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      credentials: 'omit', redirect: 'error',
      body: JSON.stringify({ action, id, browser, token: action === 'join' ? token : undefined, ...data }),
    });
    if (res.status === 403) setEnded(true);
    const result = await res.json();
    if (!res.ok) throw new Error(result.error);
    return result;
  }
  async function join() {
    setBusy(true);
    try {
      setSession(await request('join'));
      history.replaceState(null, '', '/#guest=' + id);
      setError('');
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }
  const connected = !!session && !ended;
  useEffect(() => {
    if (!connected) return;
    const timer = setInterval(() => {
      void request('status').then(value => { setSession(value); setOffline(false); }).catch(() => setOffline(true));
    }, 5000);
    return () => clearInterval(timer);
  }, [connected]);

  const run = async () => {
    const messages: Message[] = [...chat, { role: 'user', content: message }];
    setBusy(true);
    setError('');
    if (python) setOutput('');
    try {
      const result = await request('run', { target, input: python ? code : messages });
      if (python) setOutput(result.output);
      else {
        setChats({ ...chats, [target]: [...messages, { role: 'assistant', content: result.output }] });
        setMessage('');
      }
    } catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  };

  return <main className="guest-page"><div className="pad column">
    <div className="section">Helm · Guest access</div>
    {ended ? <h1>This link has ended or another browser used it.</h1>
      : !session ? <>
        <h1>Guest workspace</h1>
        <p>Only this tab can use the link after you open it. Keep the tab open while you work.</p>
        <button className="primary" disabled={busy} onClick={() => void join()}>Open workspace</button>
      </> : <>
        <h1>Guest workspace</h1>
        <p className="note">Access ends {new Date(session.expires).toLocaleString()}. Copy your work before you leave.</p>
        <div className="link-form">
          <label>Machine and tool<select className="field" value={target} disabled={busy} onChange={e => { setTarget(Number(e.target.value)); setOutput(''); setError(''); }}>
            {session.targets.map((t, i) => <option key={i} value={i}>{t.name} · {t.tool === 'python' ? 'Python' : t.tool.slice(5)}{!t.online && ' (offline)'}</option>)}
          </select></label>
          {python ? <>
            <label>Python code<textarea className="field" spellCheck={false} rows={9} value={code} onChange={e => setCode(e.target.value)} /></label>
            <span className="note">Each run starts fresh. No network. Up to 30 seconds, 256 MB of memory and 64 KB of output.</span>
          </> : <>
            {chat.map((m, i) => <div key={i}><strong>{m.role === 'user' ? 'You' : 'Assistant'}</strong><pre>{m.content}</pre></div>)}
            <label>Message<textarea className="field" rows={4} value={message} onChange={e => setMessage(e.target.value)} /></label>
            <span className="note">One reply at a time. Each reply can take up to two minutes.</span>
          </>}
          {busy ? <button className="ghost" onClick={() => void request('stop').catch(() => setError('Cannot reach Helm.'))}>Stop</button>
            : <button className="primary" disabled={offline || !tool?.online || !(python ? code : message).trim()} onClick={() => void run()}>{python ? 'Run code' : 'Send'}</button>}
          {python && output && <div><strong>Output</strong><pre>{output}</pre></div>}
          {!python && !!chat.length && <button className="ghost" disabled={busy} onClick={() => setChats({ ...chats, [target]: [] })}>New chat</button>}
        </div>
      </>}
    <ErrorBar calm text={!ended && offline ? 'Helm lost the connection. Helm tries again by itself.' : ''} />
    <ErrorBar text={ended ? '' : error} onClose={() => setError('')} />
  </div></main>;
}
