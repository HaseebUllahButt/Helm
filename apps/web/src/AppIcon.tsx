import { useEffect, useRef, useState } from 'react';
import type { Client } from './client';
import { Icon } from './Icon';
import { errorMessage } from './errors';

type Images = Record<string, string>;

// Crop and re-encode locally. Only the square icons leave the browser.
async function makeIcons(file: File): Promise<Images> {
  const url = URL.createObjectURL(file);
  const image = new Image();
  try {
    image.src = url;
    await image.decode();
    const side = Math.min(image.naturalWidth, image.naturalHeight);
    if (!side) throw new Error();
    const square = (size: number, inset = 0) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = size;
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#000';
      ctx.fillRect(0, 0, size, size);
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, (image.naturalWidth - side) / 2, (image.naturalHeight - side) / 2,
        side, side, inset, inset, size - inset * 2, size - inset * 2);
      return canvas.toDataURL('image/png').split(',')[1];
    };
    return {
      'icon-180.png': square(180), 'icon-192.png': square(192),
      'icon-512.png': square(512), 'icon-maskable-512.png': square(512, 52),
    };
  } finally { URL.revokeObjectURL(url); }
}

const png = (data: string) => 'data:image/png;base64,' + data;

export function AppIcon({ client }: { client: Client }) {
  const homes = [...new Set([location.origin, ...client.endpoints].filter(base => base.startsWith('https://')))];
  const [open, setOpen] = useState(false);
  const [base, setBase] = useState(homes[0] || location.origin);
  return <>
    <button className="row" aria-expanded={open} onClick={() => setOpen(!open)}>
      <span className="grow"><span className="rt">App icon</span>
        <span className="rm">Change the home screen picture</span>
      </span>
      <span className="chev"><Icon name={open ? 'down' : 'forward'} size={15} /></span>
    </button>
    {open && <div className="setup-open" style={{ padding: '0 12px 6px' }}>
      {homes.length > 1 && <select className="field" aria-label="Helm home" value={base} onChange={e => setBase(e.target.value)}>
        {homes.map(home => <option key={home} value={home}>{new URL(home).host}</option>)}
      </select>}
      <IconEditor key={base} base={base} client={client} />
    </div>}
  </>;
}

function IconEditor({ base, client }: { base: string; client: Client }) {
  const [current, setCurrent] = useState<string | null>();
  const [images, setImages] = useState<Images>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const file = useRef<HTMLInputElement>(null);
  useEffect(() => {
    client.appIcon(base).then(r => setCurrent(r.preview)).catch(() => setError('Cannot load the icon. Check that this home has the latest Helm.'));
  }, [base, client]);

  const choose = async (picture: File) => {
    setBusy(true); setError(''); setMessage(''); setImages(undefined);
    try { setImages(await makeIcons(picture)); }
    catch { setError('Choose a PNG, JPEG or WebP picture.'); }
    finally { setBusy(false); }
  };
  const save = async (value: Images | null) => {
    setBusy(true); setError(''); setMessage('');
    try {
      const updated = await client.appIcon(base, value);
      setCurrent(updated.preview); setImages(undefined);
      setMessage(value ? 'Icon saved.' : 'Default icon restored.');
    } catch (e) { setError(errorMessage(e)); }
    finally { setBusy(false); }
  };
  const preview = images?.['icon-192.png'] || current;
  return <>
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingBlock: 8 }}>
      <img alt="App icon preview" width={60} height={60} style={{ borderRadius: 14 }} src={preview ? png(preview) : '/icon.svg'} />
      <span className="note">Anyone who opens {new URL(base).host} can see this icon. Choose a public picture.</span>
    </div>
    <input hidden type="file" ref={file} accept="image/png,image/jpeg,image/webp" onChange={e => {
      const picture = e.target.files?.[0];
      e.target.value = '';
      if (picture) void choose(picture);
    }} />
    <button className="action" disabled={busy || current === undefined} onClick={() => file.current?.click()}>Choose picture</button>
    {images ? <>
      <button className="action" disabled={busy} onClick={() => save(images)}>Save icon</button>
      <button className="action" disabled={busy} onClick={() => setImages(undefined)}>Cancel</button>
    </> : current && <button className="action" disabled={busy} onClick={() => save(null)}>Restore default icon</button>}
    {error && <div className="error">{error}</div>}
    {message && <p className="note" role="status">{message}</p>}
    <p className="note">Close and reopen Helm. Android can take a day or two to update. Keep your phone on Wi-Fi and charge it.</p>
    <details>
      <summary>Still see the old icon?</summary>
      <p className="note">In Chrome on Android, open <code>chrome://webapks</code>. Find Helm and tap Update if available. Close Helm again.</p>
      <p className="note">On iPhone, save a passkey in Devices before you remove the icon. Add Helm to your Home Screen again in Safari.</p>
    </details>
  </>;
}
