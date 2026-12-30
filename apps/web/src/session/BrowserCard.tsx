import { useEffect, useRef, useState } from 'react';
import { LOOPBACK_HOST } from '../client';
import type { PhoneAsk } from './types';
import { phoneRpc } from './phoneShare';

type View = { image: string; view: string };
type Reply = Partial<View> & { pending?: boolean; origin?: string };

let asked: Promise<string | null> | undefined;
/** The machine this window runs on, or null on a phone or through a link. */
function hereMachine() {
  if (!LOOPBACK_HOST.test(location.hostname)) return Promise.resolve(null);
  return asked ??= fetch(`${location.origin}/api/health`, { cache: 'no-store', signal: AbortSignal.timeout(5000) })
    .then(r => r.json()).then(health => typeof health.machine === 'string' ? health.machine as string : null)
    .catch(() => { asked = undefined; return null; });
}

const REFRESH_MS = 3000;
/** So many reads in a row with no picture: say where to finish instead. */
const TRIES = 3;

/**
 * A step in a browser tab that only the owner can do: a sign-in, a payment,
 * or a site that asks if they are human. One design for both. Nobody says
 * "done": Helm sees it in the tab. A site check also shows as a live picture
 * where the tab itself cannot be: on a phone, or for a machine with no screen.
 */
export function BrowserCard({ phone, island, busy, onSkip, check }: {
  phone: PhoneAsk; island: boolean; busy: boolean; onSkip: () => void; check?: () => Promise<void>;
}) {
  const site = phone.check, tab = (phone.step ?? phone.check)!;
  const machine = phone.machine || 'the computer with the tab';
  const [here, setHere] = useState<string | null>();
  useEffect(() => { let live = true; void hereMachine().then(id => { if (live) setHere(id); }); return () => { live = false; }; }, []);
  const screen = tab.window !== false;
  const picture = !!site && here !== undefined && (here !== tab.env || !screen);
  const [lost, setLost] = useState(false);
  const [said, setSaid] = useState('');
  const [showing, setShowing] = useState(false);
  const { env, id, tabId, guest } = tab;
  const show = async (remind: boolean) => {
    setShowing(true);
    try {
      await check?.();
      await phoneRpc()(env, remind ? 'browser.remind' : 'browser.show', { id, tabId, ...(guest ? { guest } : {}) }, 20_000);
      setSaid(here === env ? 'The tab is in front.' : `The tab is in front on ${machine}.`);
    } catch { setSaid(`Helm could not show the tab. Open the browser on ${machine}.`); }
    finally { setShowing(false); }
  };

  const line = said || (picture
    ? lost ? screen ? `Finish this on ${machine}.` : 'Helm cannot show this check now. It tries again.' : 'Tap the check in the picture.'
    : `Do it in the tab${here === env ? '' : ` on ${machine}`}. Helm goes on by itself when you finish.`);
  return <>
    {picture && !(lost && said) && <CheckPicture site={site!} check={check} onLost={setLost} hidden={lost} />}
    <p className="phone-note browser-card-line" role="status">{line}</p>
    <div className={island ? 'island-acts phone-acts' : 'sheet-actions browser-card-acts'}>
      <button type="button" className={island ? '' : 'ghost'} disabled={busy} onClick={onSkip}>{site ? 'Skip this site' : 'I cannot do this'}</button>
      {screen && (!picture || lost) && <button type="button" className={island ? 'island-yes' : 'primary'} disabled={busy || showing} onClick={() => void show(picture)}>{picture ? 'Remind me there' : 'Show the tab'}</button>}
    </div>
  </>;
}

/** The live check. Each picture takes one tap from the owner, and Helm never solves a check. */
function CheckPicture({ site, check, onLost, hidden }: { site: NonNullable<PhoneAsk['check']>; check?: () => Promise<void>; onLost: (lost: boolean) => void; hidden: boolean }) {
  const [view, setView] = useState<View | null>(null);
  const [tapped, setTapped] = useState(false);
  const now = useRef<View | null>(null);
  const reading = useRef<Promise<void> | null>(null);
  const missed = useRef(0), live = useRef(true), busy = useRef(false);
  const { env, id, tabId, checkId, origin, guest } = site;
  const call = (tap?: { view: string; x: number; y: number }): Promise<Reply> =>
    phoneRpc()(env, 'browser.ownerCheck', { id, tabId, checkId, origin, ...(guest ? { guest } : {}), ...(tap ? { tap } : {}) }, 20_000);
  const read = () => reading.current ??= (async () => {
    try {
      const next = await call();
      if (!live.current) return;
      // Between two pictures the site can have none: the old one takes no tap then.
      now.current = next.image && next.view && next.origin === origin ? { image: next.image, view: next.view } : null;
      if (now.current) { missed.current = 0; onLost(false); setView(now.current); }
      else if (!next.pending) throw new Error('no picture');
    } catch {
      now.current = null;
      if (live.current && ++missed.current >= TRIES) { setView(null); onLost(true); }
    } finally { reading.current = null; }
  })();
  useEffect(() => {
    live.current = true;
    let timer: ReturnType<typeof setTimeout>;
    const loop = async () => {
      if (!document.hidden && !busy.current) await read();
      if (live.current) timer = setTimeout(loop, REFRESH_MS);
    };
    void loop();
    return () => { live.current = false; clearTimeout(timer); };
  }, [checkId]);

  const tap = async (x: number, y: number) => {
    if (busy.current || !view) return;
    busy.current = true; setTapped(true);
    try {
      const seen = view.image;
      // A new picture is on its way: the tap counts only if it shows the same.
      if (reading.current) await reading.current;
      const current = now.current as View | null;
      if (current?.image === seen) {
        now.current = null;
        await check?.();
        await call({ view: current.view, x, y });
        // Give the site a moment to answer the tap.
        await new Promise(resolve => setTimeout(resolve, 700));
      }
    } catch { /* The check moved. The next picture shows it as it is now. */ }
    await read();
    busy.current = false;
    if (live.current) setTapped(false);
  };

  if (hidden) return null;
  return <div className="browser-card-view" aria-busy={!view || tapped}>
    {view ? <img src={view.image} alt="The check on the site. Tap it here." draggable={false} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      if (!event.isTrusted || !event.detail || !box.width || !box.height) return;
      void tap((event.clientX - box.left) / box.width, (event.clientY - box.top) / box.height);
    }} /> : <span className="phone-note">Loading the check…</span>}
  </div>;
}
