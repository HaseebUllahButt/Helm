import { useRef, useState } from 'react';
import { ErrorBar } from '../ErrorBar';
import { errorMessage } from '../errors';
import type { PhoneAsk } from './types';
import { phoneRpc } from './phoneShare';

type View = { image: string; view: string; origin: string };
type Tap = { view: string; x: number; y: number };

// The image stays in this card. Each view accepts just one point from the owner.
export function BrowserCheck({ site, check, button }: {
  site: NonNullable<PhoneAsk['check']>; check?: () => Promise<void>; button: string;
}) {
  const [view, setView] = useState<View | null>(null);
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('Open the check to tap it here.');
  const [error, setError] = useState('');
  const active = useRef(false);
  async function update(tap?: Tap) {
    if (active.current) return;
    active.current = true;
    setError('');
    setBusy(true);
    try {
      await check?.();
      const { env, ...target } = site;
      const read = () => phoneRpc()(env, 'browser.ownerCheck', target, 15000);
      if (tap) await phoneRpc()(env, 'browser.ownerCheck', { ...target, tap }, 15000);
      const next = await read();
      if (next.pending) {
        setView(null);
        setStatus('Waiting for the site to finish.');
      } else {
        if (next.origin !== site.origin || !next.view || !next.image) throw new Error('Refresh the check.');
        setView(next);
        setStatus('Tap the check. Helm continues when the site accepts it.');
      }
    } catch (e) {
      setView(null);
      setStatus('Use the original browser if the check needs more than a tap.');
      setError(errorMessage(e));
    } finally {
      active.current = false;
      setBusy(false);
    }
  }

  return <div className="phone-approval phone-check">
    <strong>{site.origin}</strong>
    <p aria-live="polite">{busy ? 'Loading…' : status}</p>
    {view && <img key={view.view} src={view.image} alt="Site check" draggable={false} onClick={event => {
      const box = event.currentTarget.getBoundingClientRect();
      if (!event.isTrusted || !event.detail || !box.width || !box.height) return;
      void update({ view: view.view, x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height });
    }} />}
    <ErrorBar text={error} onClose={() => setError('')} />
    <div className="phone-row">
      <button type="button" className={button} disabled={busy} onClick={() => void update()}>{view ? 'Refresh' : 'Open check'}</button>
    </div>
  </div>;
}
