import { createContext, useContext, useEffect, useRef, useState } from 'react';
import { Icon } from '../Icon';
import { photoNow } from './photos';

/** How the open chat gets a picture that its message only names. */
export const PhotoLoader = createContext<((ref: string) => Promise<string | null>) | undefined>(undefined);

/** A sent picture Helm has since deleted: one quiet line, not a box of text. */
export function GoneImage({ filename }: { filename?: string }) {
  return (
    <span className="turn-image-gone" title={`${filename ? `${filename}: ` : ''}Helm deleted this image to save space.`}>
      <Icon name="image" size={13} />Image removed
    </span>
  );
}

type Photo = { filename: string; mime: string; data?: string; ref?: string; missing?: boolean };

/** One picture of a message. One that the message only names loads when it comes near the screen. */
export function TurnPhoto({ photo, number }: { photo: Photo; number: number }) {
  const load = useContext(PhotoLoader);
  const { ref, filename, mime } = photo;
  const [data, setData] = useState(() => photo.data ?? (ref ? photoNow(ref) : undefined));
  const [state, setState] = useState<'wait' | 'gone' | 'failed'>('wait');
  const [tries, setTries] = useState(0);
  const box = useRef<HTMLButtonElement>(null);
  const shown = photo.data ?? data;
  const later = !shown && !!ref && !photo.missing && !!load && state !== 'gone';
  useEffect(() => {
    if (!later || !box.current) return;
    let stopped = false;
    const seen = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      seen.disconnect();
      load!(ref!).then((bytes) => { if (!stopped) bytes ? setData(bytes) : setState('gone'); },
        () => { if (!stopped) setState('failed'); });
    }, { rootMargin: '300px' });
    seen.observe(box.current);
    return () => { stopped = true; seen.disconnect(); };
  }, [later, ref, load, tries]);
  if (shown) {
    return <img className="turn-image" src={`data:${mime};base64,${shown}`} alt={filename}
      title={`Image #${number}${filename ? ` · ${filename}` : ''}`} loading="lazy" decoding="async" />;
  }
  // A blob the log has swept past still has its name, and saying so beats a
  // browser's broken-image glyph.
  if (!later) return <GoneImage filename={filename} />;
  return <button ref={box} type="button" className="turn-image waiting" disabled={state !== 'failed'}
    onClick={() => { setState('wait'); setTries((n) => n + 1); }}>
    <Icon name="image" size={18} /><span role="status">{state === 'failed' ? 'Load the photo again' : 'Loading photo…'}</span>
  </button>;
}
