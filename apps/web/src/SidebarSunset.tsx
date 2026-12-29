import { useEffect, useState, type ReactNode } from 'react';

// Light at the top, middle and bottom of the painting, then the New chat button.
export const skies = {
  art:    ['#eeeae3','#968f86','#443e3a','#ffcf90'],
  dawn:   ['#302253','#bd648e','#ffc693','#ffcebb'],
  day:    ['#103566','#3488ce','#a1eeff','#a5eaff'],
  sunset: ['#251947','#ad3e74','#ffac56','#ffcf90'],
  night:  ['#090d29','#273982','#709ff4','#b6ccff'],
  aurora: ['#0d1032','#095567','#5ce3bb','#8ef4d5'],
  violet: ['#140c38','#6720a8','#fb8cca','#e7b6ff'],
};
export type Sky = keyof typeof skies;
export const scenes = { alpine: 'Alpine', irises: 'Irises', plain: 'Plain', photo: 'Photo' };
// Change this when replacing artwork. The service worker keeps each version.
export const sceneUrl = (name: string) => `/scenes/${name}.webp?v=2`;
export interface HeaderStyle {
  scene: keyof typeof scenes;
  light: Sky | 'auto';
  size: 'small' | 'medium' | 'large';
  motion: boolean;
  photo?: string;
  position: number;
}
export const original: HeaderStyle = { scene: 'alpine', light: 'art', size: 'medium', motion: true, position: 50 };
export function parseHeader(v: any): HeaderStyle {
  if (!v) return original;
  const photo = typeof v.photo === 'string' && v.photo.startsWith('data:image/jpeg;base64,') ? v.photo : undefined;
  return {
    scene: Object.hasOwn(scenes, v.scene) && (v.scene !== 'photo' || photo) ? v.scene : original.scene,
    light: v.light === 'auto' || Object.hasOwn(skies, v.light) ? v.light : original.light,
    size: v.size === 'small' || v.size === 'large' ? v.size : 'medium',
    motion: v.motion !== false, photo,
    position: Number.isFinite(v.position) ? Math.max(0, Math.min(100, v.position)) : 50,
  };
}

export function skyAt(date: Date): Sky {
  const h = date.getHours();
  if (h >= 5 && h < 7) return 'dawn';
  if (h >= 7 && h < 17) return 'day';
  if (h >= 17 && h < 19) return 'sunset';
  return 'night';
}

/**
 * With `ready` false the painting waits, so on a first visit over a slow link
 * it does not hold back the chats. A page with a service worker has it saved.
 */
export function SidebarScene({ look, ready = true, children }: { look: HeaderStyle; ready?: boolean; children?: ReactNode }) {
  const [art, setArt] = useState(() => ready || !!navigator.serviceWorker?.controller);
  useEffect(() => {
    if (ready) { setArt(true); return; }
    const timer = setTimeout(() => setArt(true), 15_000);
    return () => clearTimeout(timer);
  }, [ready]);
  const [time, setTime] = useState(() => skyAt(new Date()));
  useEffect(() => {
    if (look.light !== 'auto') return;
    const tick = () => setTime(skyAt(new Date()));
    tick();
    const timer = setInterval(tick, 60_000);
    return () => clearInterval(timer);
  }, [look.light]);
  const sky = look.light === 'auto' ? time : look.light;
  const [top, mid, low, accent] = skies[sky];
  const photo = look.scene === 'photo';
  return <div className="sidebar-scene" data-scene={look.scene} data-sky={sky} data-size={look.size}
    data-motion={look.motion && !photo} style={{
      '--scene-accent': accent,
      '--scene-light': sky === 'art' || photo ? 'none' : `linear-gradient(165deg, ${top}, ${mid}, ${low})`,
    } as React.CSSProperties}>
    {look.scene !== 'plain' && art && <div className="scene-art" aria-hidden="true">
      <img src={photo ? look.photo : sceneUrl(look.scene)} alt=""
        style={photo ? {objectPosition: `50% ${look.position}%`} : undefined}/>
    </div>}
    {children}
  </div>;
}
