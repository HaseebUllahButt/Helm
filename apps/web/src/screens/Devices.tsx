import { canUsePasskeys, savePasskey } from '../passkeys';
import { errorMessage } from '../errors';
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Confirm } from '../Modal';
import { useNow, waitingSince } from '../useNow';
import { ErrorBar } from '../ErrorBar';
import { Icon } from '../Icon';
import { Card, Empty, Fold, Group, Page, Row } from '../SettingsParts';
// The QR drawing code is only needed here: it loads with the first invite, not with the app.
const QrCode = lazy(() => import('../QrCode').then((m) => ({ default: m.QrCode })));
import { Client, isCleartext, CLEARTEXT_NOTE, type Device } from '../client';
import { AddMachine } from './Login';

/** Opens the helper app. It is not in Google Play, so without it Android comes back here, not to "Item not found". */
const phoneIntent = (link?: string) => `intent://control/#Intent;scheme=helmphone;package=dev.helm.phone;${link ? `S.link=${encodeURIComponent(link)};` : ''}`
  + `S.browser_fallback_url=${encodeURIComponent(`${location.origin}/?no-phone-app`)};end`;

/**
 * Every device that holds a key to this network.
 *
 * Pairing used to end the moment it happened: the phone that paired was
 * trusted forever, and trusting another one meant walking back to a
 * terminal. Here they are listed, named by what they signed in as, and any
 * of them can be removed or another invited - the device doing the asking
 * is marked, because "remove the one I am holding" is a question with a
 * different answer than "remove the old tablet".
 */
export function DevicesView({ client, onBack, noPhoneApp = false }: { client: Client; onBack: () => void; noPhoneApp?: boolean }) {
  const [devices, setDevices] = useState<Device[] | null>(null);
  const [error, setError] = useState('');
  const [removing, setRemoving] = useState<Device | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const control = devices?.find(device => device.self)?.control;
  const [phoneName, setPhoneName] = useState('');
  const [phoneSetup, setPhoneSetup] = useState(noPhoneApp);
  const [phoneLink, setPhoneLink] = useState('');
  const [busy, setBusy] = useState(false);
  const [invite, setInvite] = useState<{ link: string; expiresAt: number } | null>(null);
  const [copied, setCopied] = useState(false);
  /** The browser would not copy: the link shows as text. */
  const [uncopied, setUncopied] = useState(false);
  /** Someone used the link: said once. `closed` is whether the hub confirmed it. */
  const [arrived, setArrived] = useState<{ label: string; closed: boolean } | null>(null);
  // Who was already paired when the link was made, so anyone else who shows
  // up while it is open is known to have come through it.
  const knownAtInvite = useRef<Set<string>>(new Set());
  const pairingBase = useRef(client.relay);
  const now = useNow();

  const load = useCallback(() => {
    client.devices()
      .then((r) => setDevices(r.devices))
      .catch((e) => setError(errorMessage(e)));
  }, [client]);
  useEffect(load, [load]);
  useEffect(() => {
    const refresh = () => { if (!document.hidden) load(); };
    document.addEventListener('visibilitychange', refresh);
    return () => document.removeEventListener('visibilitychange', refresh);
  }, [load]);

  // Resolves to whether the hub really closed it. The screen leaves the link
  // either way - it also dies on its own, and a failure must not strand the
  // person on a link they have finished with - but what it *says* follows the
  // answer: a hub that has not been upgraded has no such route, and claiming
  // a link is dead while it still works would be the one lie this screen
  // cannot afford.
  const closeLink = useCallback(async () => {
    setInvite(null); setCopied(false);
    return client.closePairing(pairingBase.current).then(() => true, () => false);
  }, [client]);

  // While a link is out, watch for it being used. The password is not spent by
  // a login, so a link that has done its job is still a way in until it times
  // out - closing it the moment someone arrives makes "my phone paired" and
  // "nobody else can" the same fact instead of ten minutes apart.
  useEffect(() => {
    if (!invite) return;
    let asking = false;
    const timer = setInterval(async () => {
      if (asking) return;
      asking = true;
      try {
        const r = await client.devices(pairingBase.current);
        // This check runs out of sight too, to close a used link at once;
        // the same list again draws nothing.
        setDevices((was) => JSON.stringify(was) === JSON.stringify(r.devices) ? was : r.devices);
        const fresh = r.devices.find((d) => !knownAtInvite.current.has(d.id));
        if (fresh) {
          setInvite(null);
          setArrived({ label: fresh.label, closed: await closeLink() });
        }
      } catch { /* the next tick tries again */ }
      finally { asking = false; }
    }, 4_000);
    return () => clearInterval(timer);
  }, [client, invite, closeLink]);

  const pair = async () => {
    setBusy(true); setError(''); setArrived(null);
    try {
      // Never from a list that has not arrived: an empty snapshot would make
      // every device already paired look like it had just used the link.
      // Asked fresh, not read from what the screen last drew: a device that
      // paired since would look like it had just used this link, and close it.
      const current = (await client.devices()).devices;
      knownAtInvite.current = new Set(current.map((d) => d.id));
      const r = await client.newPassword(10 * 60_000);
      pairingBase.current = r.base;
      knownAtInvite.current = new Set(r.knownDeviceIds);
      setInvite({ link: `${r.base}/#pair=${encodeURIComponent(r.password)}`, expiresAt: r.expiresAt });
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  const remove = async () => {
    const d = removing;
    if (!d) return;
    setBusy(true); setError('');
    try {
      await client.removeDevice(d.id);
      setRemoving(null);
      if (d.self) { onBack(); location.reload(); return; } // this device's own key is gone
      load();
    } catch (e: any) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };

  // Everything except the device in hand. The lost-phone answer: one tap
  // instead of finding each old entry, and it cannot lock you out because it
  // cannot include the device doing the asking.
  const others = (devices ?? []).filter((d) => !d.self);
  const signOutOthers = async () => {
    setBusy(true); setError('');
    const results = await Promise.allSettled(others.map((d) => client.removeDevice(d.id)));
    const failed = results.filter((r) => r.status === 'rejected').length;
    setBusy(false); setSigningOut(false);
    if (failed) setError(`Helm did not remove ${failed} of ${others.length} devices. Try again.`);
    load();
  };

  // This device first, then whoever is connected, then the most recently seen:
  // the top of the list is who is using the network, the bottom is what might
  // be safe to remove.
  const ordered = [...(devices ?? [])].sort((a, b) =>
    Number(!!b.self) - Number(!!a.self)
    || Number(!!b.online) - Number(!!a.online)
    || (b.lastSeen ?? b.addedAt) - (a.lastSeen ?? a.addedAt));
  const ago = (ts: number) => (waitingSince(ts, now) === 'just now' ? 'just now' : `${waitingSince(ts, now)} ago`);
  const STALE_MS = 30 * 24 * 3600_000;

  // The clock is read here, not taken from the shared ticker: that one can be
  // fifteen seconds old, which turned a ten-minute link into "about 11 min".
  const msLeft = invite ? invite.expiresAt - Date.now() : 0;
  const minutesLeft = Math.max(1, Math.round(msLeft / 60_000));
  const expired = !!invite && msLeft <= 0;
  // The owner still looks at the code, so make a new one. After three, nobody does.
  const renewed = useRef(0);
  const renews = expired && renewed.current < 3 && !error;
  useEffect(() => { if (renews && !document.hidden && !busy) { renewed.current += 1; void pair(); } }, [renews, now]);

  const me = ordered.find((d) => d.self);
  const android = /Android/i.test(navigator.userAgent);
  const when = (d: Device) => d.online ? 'Online' : d.lastSeen == null ? 'Not seen lately'
    : now - d.lastSeen > STALE_MS ? 'Over 30 days ago' : ago(d.lastSeen);

  return (
    <>
      <Page title="Devices" onBack={onBack}>
        {isCleartext(client.relay) && <div className="banner warn">{CLEARTEXT_NOTE}</div>}
        {arrived && (
          <div className={`banner${arrived.closed ? '' : ' warn'}`}>
            <span><b>{arrived.label}</b> paired with your link.{' '}
              {arrived.closed
                ? 'The link is closed.'
                : 'The link still works until it expires. Did you add this device?'}</span>
            <button className="iconbtn" aria-label="Close" onClick={() => setArrived(null)}><Icon name="close" size={15} /></button>
          </div>
        )}
        {invite && <Group title="Pair a device">
          <div className="dev-pair">
            {expired ? <p role="status">{renews || busy ? 'Helm is making a new link.' : 'This link expired.'}</p> : <>
              <Suspense fallback={<div className="qr-wait" aria-hidden="true" />}>
                <QrCode value={invite.link} label="Scan this code with the new device." />
              </Suspense>
              <p><b>Scan with the new device.</b> Ends in {minutesLeft} {minutesLeft === 1 ? 'minute' : 'minutes'}.<br />Keep the link secret. It works once.</p>
              {uncopied && <p className="set-id">{invite.link}</p>}
            </>}
            <div className="set-actions">
              {!expired && <button className="set-btn" onClick={async () => {
                try { await navigator.clipboard.writeText(invite.link); setCopied(true); }
                catch { setUncopied(true); }
              }}>{copied ? 'Copied' : 'Copy link'}</button>}
              <button className="set-btn" onClick={() => { setUncopied(false); void closeLink(); }}>Close</button>
            </div>
          </div>
        </Group>}

        <Group title="This device">
          {me && <Row icon={<span className="mdot on" />} name={me.label} title={`Paired ${ago(me.addedAt)}`}
            control={<button className="iconbtn" title={`Remove ${me.label}`} aria-label={`Remove ${me.label}`} onClick={() => setRemoving(me)}><Icon name="close" size={15} /></button>} />}
          {devices === null && <Empty>{error ? 'The list is not here.' : 'Loading…'}</Empty>}
          {canUsePasskeys() && <DevicePasskey client={client} />}
          {android && (control ? <Row name="Phone control" second={control.name} value={control.online ? 'On' : 'Paused or offline'}>
            <div className="set-actions">
              <button className="set-btn bad" disabled={busy} onClick={async () => {
                setBusy(true);
                try { await client.unlinkPhone(control.name); setPhoneLink(''); setPhoneSetup(false); load(); }
                catch (e) { setError(errorMessage(e)); }
                finally { setBusy(false); }
              }}>Disconnect</button>
              <a className="set-btn" href={phoneIntent()}>Open</a>
            </div>
          </Row> : <Row name="Phone control" value={phoneSetup ? undefined : 'Not set up'} open={phoneSetup} onClick={() => { setPhoneSetup(!phoneSetup); setPhoneLink(''); }}>
            {phoneSetup && <div className="set-form">
              {noPhoneApp && !phoneLink && <p role="status">The helper app is not on this phone yet. Start with step 1.</p>}
              <div className="set-steps"><ol>
                <li>Download the helper app. Open Helm.apk from your downloads and install it. Android asks if you allow apps from this source.</li>
                <li>Come back here, name this phone and connect it.</li>
                <li>Open Android setup and turn on Helm phone control under Accessibility.</li>
              </ol></div>
              <p>Agents can see and use this screen while control is on. The notification has a Stop button.</p>
              <button className="set-btn" onClick={() => client.downloadPhoneControl().catch(e => setError(errorMessage(e)))}>Download the helper app</button>
              {phoneLink ? (
                <a className="set-btn" href={phoneIntent(phoneLink)}>Open Android setup</a>
              ) : <>
                <label>Phone name<input className="field" aria-label="Phone name" maxLength={40} placeholder="Infinix"
                  value={phoneName} onChange={e => setPhoneName(e.target.value)} /></label>
                <div className="set-actions"><button className="primary" disabled={busy || !phoneName.trim()} onClick={async () => {
                  setBusy(true); setError('');
                  try { setPhoneLink(await client.linkPhone(phoneName.trim())); }
                  catch (e) { setError(errorMessage(e)); }
                  finally { setBusy(false); }
                }}>Connect this phone</button></div>
              </>}
            </div>}
          </Row>)}
        </Group>

        <Group id="pair" title="Other devices" action={!invite && <button className="set-text" disabled={busy} onClick={pair}><Icon name="plus" size={14} /> {busy ? 'Working…' : 'Pair a device'}</button>}>
          {ordered.filter((d) => !d.self).map((d) => <Row key={d.id} icon={<span className={`mdot ${d.online ? 'on' : 'off'}`} />} name={d.label} title={`Paired ${ago(d.addedAt)}`}
            second={d.control && `${d.control.name} · phone control ${d.control.online ? 'on' : 'paused or offline'}`} value={when(d)}
            control={<button className="iconbtn" title={`Remove ${d.label}`} aria-label={`Remove ${d.label}`} onClick={() => setRemoving(d)}><Icon name="close" size={15} /></button>} />)}
          {devices !== null && !others.length && <Empty>No other device is paired.</Empty>}
          {others.length > 1 && <Row quiet name="Sign out all other devices" disabled={busy} onClick={() => setSigningOut(true)} />}
        </Group>
        <ErrorBar text={error} onClose={() => setError('')} />
        <Card><Fold id="computer" name="Add a computer"><AddMachine client={client} /></Fold></Card>
      </Page>

      {removing && (
        <Confirm
          title={removing.self ? 'Remove this device?' : `Remove ${removing.label}?`}
          body={removing.self
            ? 'This signs you out and blocks this device’s passkey on all browsers. Pair again to reconnect.'
            : 'This device and its passkey lose access to every machine.'}
          confirmLabel="Remove" danger busy={busy}
          onCancel={() => setRemoving(null)}
          onConfirm={remove}
        />
      )}
      {signingOut && (
        <Confirm
          title={others.length === 1 ? 'Sign out the other device?' : `Sign out ${others.length} other devices?`}
          body="These devices lose access to every machine at once. This device stays signed in."
          confirmLabel="Sign out" danger busy={busy}
          onCancel={() => setSigningOut(false)}
          onConfirm={signOutOthers}
        />
      )}
    </>
  );
}

function DevicePasskey({ client }: { client: Client }) {
  const [saved, setSaved] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    client.passkey('status').then(r => setSaved(r.saved)).catch(() => {});
  }, [client]);

  const change = async () => {
    setBusy(true); setError('');
    try {
      if (saved) await client.passkey('remove');
      else await savePasskey(client);
      setSaved(!saved);
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); setConfirm(false); }
  };
  if (saved === null) return null;
  return <>
    <Row id="passkey" name="Sign in with screen lock" value={saved ? 'On' : undefined}
      help={<p>Your screen lock signs you back in after you reinstall Helm. Synced copies use this same device entry.</p>}
      control={<button className="set-btn" aria-label={saved ? 'Remove passkey' : 'Save a passkey'} disabled={busy} onClick={() => saved ? setConfirm(true) : change()}>{saved ? 'Remove' : 'Set up'}</button>} />
    <ErrorBar text={error} onClose={() => setError('')} />
    {confirm && <Confirm title="Remove passkey?" confirmLabel="Remove" danger busy={busy}
      body="Helm will stop accepting this passkey. Browsers stay signed in until you remove the device."
      onCancel={() => setConfirm(false)} onConfirm={change} />}
  </>;
}
