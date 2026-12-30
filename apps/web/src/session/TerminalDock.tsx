import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import type { Client, Environment, Session } from '../client';
import { ownTerminal } from '../screens/common';
import { beginTerminal } from '../startingTerminals';
import { Icon } from '../Icon';
import { DockClose } from './GitDock';
import { DOCK_WIDTH, SideDock, readLocal, writeLocal } from './SideDock';
import { TerminalOpening } from './StartingTerminalView';

const Terminal = lazy(() => import('../Terminal').then((m) => ({ default: m.Terminal })));

/** What the app gives a chat for its terminal: the machine's terminals (undefined until they are read) and the way to the whole screen. */
export interface ChatTerminals { list?: Session[]; reload: () => void; onFull: (terminal: Session) => void }

/**
 * The chat folder's terminal, beside the chat. It takes the one already open
 * in that folder, so a running server is never doubled. Only the owner's press
 * starts a new one: a page that loads again never does. To close the dock
 * leaves the terminal running.
 */
export function TerminalDock({ client, env, chat, cwd, pressed, terminals, onClose }: {
  client: Client; env: Environment; chat: string; cwd: string; pressed: boolean; terminals: ChatTerminals; onClose: () => void;
}) {
  const key = `helm.dock-terminal.${env.id}:${chat}`;
  const [mine, setMine] = useState(() => readLocal(key));
  const [opening, setOpening] = useState<string | null>(null);
  // Known here before the machine's list has it.
  const [started, setStarted] = useState<Session | null>(null);
  const list = terminals.list?.filter(ownTerminal);
  const listed = list?.find((t) => t.id === mine) ?? list?.find((t) => t.cwd === cwd);
  const seen = useRef(false);
  if (started && listed?.id === started.id) seen.current = true;
  const shown = listed ?? (started && !seen.current ? started : null);
  const open = useCallback(() => {
    const t = beginTerminal(client, env.id, cwd, (done) => {
      if (!done.session) return;
      seen.current = false; setStarted(done.session); setMine(done.session.id); setOpening(null);
      writeLocal(key, done.session.id); terminals.reload();
    });
    setOpening(t.id);
  }, [client, env.id, cwd, key]); // eslint-disable-line react-hooks/exhaustive-deps
  const asked = useRef(false);
  useEffect(() => {
    if (!pressed || asked.current || !terminals.list || !env.online) return;
    asked.current = true;
    if (!shown) open();
  }, [pressed, terminals.list, env.online, shown, open]);

  return <SideDock label="Terminal" widthKey={DOCK_WIDTH} className="terminal-dock" share={0.5} escapeCloses onClose={onClose}>
    <div className="bar">
      <div className="titles"><h1>Terminal</h1><span className="sub">{cwd === '~' ? env.name : cwd.slice(cwd.lastIndexOf('/') + 1)}</span></div>
      {shown && <button className="iconbtn" aria-label="Open terminal full size" title="Open full size" onClick={() => terminals.onFull(shown)}><Icon name="expand" size={16} /></button>}
      <DockClose name="terminal" icon="terminal" onClose={onClose} />
    </div>
    {shown ? <Suspense fallback={<div className="xterm-host" />}><Terminal key={shown.id} client={client} env={env.id} sessionId={shown.id} focus={pressed} /></Suspense>
      : opening ? <TerminalOpening client={client} env={env} openId={opening} onClose={() => { setOpening(null); onClose(); }} />
      : <div className="terminal-dock-none" role="status"><p>{!env.online ? `${env.name} is offline.` : !terminals.list ? 'Reading terminals…' : 'No terminal is open in this folder.'}</p>
        {env.online && terminals.list && <button className="ghost" onClick={open}>Open terminal</button>}</div>}
  </SideDock>;
}
