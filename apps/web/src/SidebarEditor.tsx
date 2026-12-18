import { useRef, useState } from 'react';
import { Icon } from './Icon';
import { Sheet } from './Modal';
import { original, scenes, sceneUrl, SidebarScene, skies, type HeaderStyle } from './SidebarSunset';

const lights = ['auto', ...Object.keys(skies)] as HeaderStyle['light'][];
const views = Object.keys(scenes) as HeaderStyle['scene'][];
const paintings = views.filter(scene => scene !== 'plain' && scene !== 'photo');

// Save just the small header image. Keep enough height to
// reposition a portrait without saving the full camera file or its metadata.
async function readPhoto(file: File) {
  const image = new Image();
  const url = URL.createObjectURL(file);
  try {
    image.src = url;
    await image.decode();
    const canvas = document.createElement('canvas');
    const scale = Math.min(1, 768 / image.naturalWidth, 1024 / image.naturalHeight);
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
    canvas.getContext('2d')!.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.toDataURL('image/jpeg', .77);
  } finally { URL.revokeObjectURL(url); }
}

export function SidebarEditor({ value, close, save }: {
  value: HeaderStyle; close: () => void; save: (next: HeaderStyle) => Promise<void>;
}) {
  const [draft, set] = useState<HeaderStyle>();
  const look = draft ?? value;
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const photo = look.scene === 'photo';
  const plain = look.scene === 'plain';
  const choose = async (file: File) => {
    setBusy(true); setError('');
    try {
      const photo = await readPhoto(file);
      set(previous => ({ ...(previous ?? value), scene: 'photo', photo, position: 50 }));
    } catch { setError('Cannot open this picture. Try another file.'); }
    finally { setBusy(false); }
  };
  const apply = async () => {
    setBusy(true); setError('');
    try { await save(look); close(); }
    catch { setError('Cannot save the sidebar. Check your connection and try again.'); }
    finally { setBusy(false); }
  };
  return <Sheet label="Sidebar header" onClose={close}>
    <div className="scene-editor">
      <div className="scene-preview">
        <SidebarScene look={look}>
          <div className="scene-title"><strong>Sidebar header</strong>
            <button className="iconbtn" aria-label="Close" onClick={close}><Icon name="close"/></button>
          </div>
        </SidebarScene>
      </div>
      <div className="scene-options">
        <div className="scene-label">Scene</div>
        <div className="scene-views" role="group" aria-label="Scene">
          {views.map(scene => <button key={scene} aria-pressed={scene === look.scene} disabled={busy}
            onClick={() => scene === 'photo' && !look.photo ? input.current?.click() : set({...look, scene})}>
            {scene === 'plain' || (scene === 'photo' && !look.photo)
              ? <Icon name={scene === 'plain' ? 'sidebar' : 'image'} size={20}/>
              : scene === 'photo' ? <SidebarScene look={{...look, scene, light: 'art', motion: false}}/>
              : <span className="scene-thumb" style={{
                  backgroundImage: `url(${sceneUrl('previews')})`, backgroundSize: `auto ${paintings.length * 100}%`,
                  backgroundPosition: `center ${paintings.indexOf(scene) * 100 / (paintings.length - 1)}%`,
                }}/>}
            <span>{scenes[scene]}</span>
            {scene === look.scene && <i><Icon name="check" size={13}/></i>}
          </button>)}
        </div>
        <input type="file" accept="image/*" hidden ref={input} onChange={event => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (file) void choose(file);
        }}/>
        {photo && <div className="scene-photo">
          <label>Position<input type="range" value={look.position} min={0} max={100}
            onChange={e => set({...look, position: Number(e.target.value)})}/></label>
          <button disabled={busy} onClick={() => input.current?.click()}>Change photo</button>
          <button disabled={busy} onClick={() => set({...look, scene: 'harbour', photo: undefined})}>Remove photo</button>
        </div>}
        {!plain && !photo && <>
          <div className="scene-label">Lighting{look.light === 'art' && <small>Original colours</small>}{look.light === 'auto' && <small>Follows your clock</small>}</div>
          <div className="scene-lights" role="group" aria-label="Lighting">
            {lights.map(light => {
              const [top, mid, low] = skies[light === 'auto' ? 'day' : light];
              return <button key={light} aria-pressed={light === look.light} onClick={() => set({...look, light})}>
                <i style={{background: light === 'auto' ? 'conic-gradient(#7bdfff, #ffd48a, #ff8464, #8a63ee, #7bdfff)' :
                  `linear-gradient(165deg,${top},${mid} 50%,${low} 90%)`}}>
                  {light === look.light && <Icon name="check" size={17}/>}</i>
                {light[0].toUpperCase() + light.slice(1)}
              </button>;
            })}
          </div>
        </>}
        {!plain && <div className="scene-line">Height
          <span className="segmented" role="group" aria-label="Height">
            {(['small', 'medium', 'large'] as const).map((size, i) =>
              <button key={size} aria-pressed={look.size === size} className={look.size === size ? 'on' : ''}
                onClick={() => set({...look, size})}>{['Short', 'Normal', 'Tall'][i]}</button>)}
          </span>
        </div>}
        {!plain && !photo && <div className="scene-line">Motion
          <button className="scene-switch" role="switch" aria-label="Motion" aria-checked={look.motion} onClick={() => set({...look, motion: !look.motion})}><i/></button>
        </div>}
        {error && <p role="alert">{error}</p>}
      </div>
      <div className="scene-footer">
        <button disabled={busy} onClick={() => { set({ ...original, photo: look.photo }); setError(''); }}>Reset</button>
        <button className="primary" disabled={busy} onClick={apply}>Save on all devices</button>
      </div>
    </div>
  </Sheet>;
}
