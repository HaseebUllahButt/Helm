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
export const collections = ['Classical', 'Flowers', 'Scenery', 'More'] as const;
export type Collection = typeof collections[number];

// Each museum image is a detail of the public-domain scan from The Met.
function artwork(collection: Exclude<Collection, 'More'>, name: string, id: number, artist: string, title = name) {
  return { collection, name, credit: { artist, title, url: `https://www.metmuseum.org/art/collection/search/${id}` } };
}
function option(name: string) {
  return { collection: 'More' as const, name, credit: null };
}
export const scenes = {
  chariot: artwork('Classical', 'The Chariot', 438026, 'Giovanni Battista Tiepolo', 'The Chariot of Aurora'),
  socrates: artwork('Classical', 'Socrates', 436105, 'Jacques Louis David', 'The Death of Socrates'),
  rome: artwork('Classical', 'Ancient Rome', 437244, 'Giovanni Paolo Panini'),
  musicians: artwork('Classical', 'The Musicians', 435844, 'Caravaggio'),
  orion: artwork('Classical', 'Blind Orion', 437326, 'Nicolas Poussin', 'Blind Orion Searching for the Rising Sun'),
  toledo: artwork('Classical', 'Toledo', 436575, 'El Greco', 'View of Toledo'),
  cypresses: artwork('Scenery', 'Cypresses', 436535, 'Vincent van Gogh', 'Wheat Field with Cypresses'),
  peak: artwork('Scenery', 'Lander’s Peak', 10154, 'Albert Bierstadt', 'The Rocky Mountains, Lander’s Peak'),
  venice: artwork('Scenery', 'Venice', 437853, 'J. M. W. Turner', 'Venice, from the Porch of Madonna della Salute'),
  olives: artwork('Scenery', 'Olive Trees', 437998, 'Vincent van Gogh'),
  jungle: artwork('Scenery', 'Jungle', 438822, 'Henri Rousseau', 'The Repast of the Lion'),
  oxbow: artwork('Scenery', 'The Oxbow', 10497, 'Thomas Cole'),
  bouquet: artwork('Flowers', 'Bouquet', 437379, 'Odilon Redon', 'Bouquet of Flowers'),
  blueiris: artwork('Flowers', 'Blue Irises', 436528, 'Vincent van Gogh', 'Irises'),
  roses: artwork('Flowers', 'Roses', 436534, 'Vincent van Gogh'),
  vase: artwork('Flowers', 'Vase of Flowers', 437382, 'Odilon Redon', 'Vase of Flowers (Pink Background)'),
  sunflowers: artwork('Flowers', 'Sunflowers', 436524, 'Vincent van Gogh'),
  blossoms: artwork('Flowers', 'Apple Blossoms', 11051, 'Martin Johnson Heade', 'Hummingbird and Apple Blossoms'),
  alpine: option('Alpine'), irises: option('Irises'), plain: option('Plain'), photo: option('Photo'),
};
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

export function SidebarScene({ look, children }: { look: HeaderStyle; children?: ReactNode }) {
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
    {look.scene !== 'plain' && <div className="scene-art" aria-hidden="true">
      <img src={photo ? look.photo : sceneUrl(look.scene)} alt=""
        style={photo ? {objectPosition: `50% ${look.position}%`} : undefined}/>
    </div>}
    {children}
  </div>;
}
