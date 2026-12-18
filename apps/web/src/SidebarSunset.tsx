import { memo, useEffect, useId, useRef, useState, type ReactNode } from 'react';

// Sky, horizon, distant ridge, near ridge, foreground, sunlight and button.
export const skies = {
  dawn:   ['#302253','#bd648e','#ffc693','#ac597c','#663a6c','#291e47','#fff1c9','#ffcebb'],
  day:    ['#103566','#3488ce','#a1eeff','#4b99bd','#23648c','#0c3254','#fffde2','#a5eaff'],
  sunset: ['#251947','#ad3e74','#ffac56','#bb4b55','#662855','#221738','#fff2b1','#ffcf90'],
  night:  ['#090d29','#273982','#709ff4','#35449c','#20266a','#0c1134','#d9f4ff','#b6ccff'],
  aurora: ['#0d1032','#095567','#5ce3bb','#277387','#233967','#0a1835','#deffff','#8ef4d5'],
  violet: ['#140c38','#6720a8','#fb8cca','#8a3fa6','#442571','#150d39','#fff0ff','#e7b6ff'],
};
export type Sky = keyof typeof skies;
export const scenes = { harbour: 'Harbour', alpine: 'Alpine', city: 'City', orbit: 'Orbit', plain: 'Plain', photo: 'Photo' };
export interface HeaderStyle {
  scene: keyof typeof scenes;
  light: Sky | 'auto';
  size: 'small' | 'medium' | 'large';
  motion: boolean;
  photo?: string;
  position: number;
}
export const original: HeaderStyle = { scene: 'harbour', light: 'auto', size: 'medium', motion: true, position: 50 };
export const headerKey = 'helm.sidebar.header';
export function loadHeader(): HeaderStyle {
  try {
    const v = JSON.parse(localStorage.getItem(headerKey) || '{}');
    const photo = typeof v.photo === 'string' && v.photo.startsWith('data:image/jpeg;base64,') ? v.photo : undefined;
    return {
      scene: Object.hasOwn(scenes, v.scene) && (v.scene !== 'photo' || photo) ? v.scene : original.scene,
      light: Object.hasOwn(skies, v.light) ? v.light : 'auto',
      size: v.size === 'small' || v.size === 'large' ? v.size : 'medium',
      motion: v.motion !== false, photo,
      position: Number.isFinite(v.position) ? Math.max(0, Math.min(100, v.position)) : 50,
    };
  } catch { return original; }
}

export function skyAt(date: Date): Sky {
  const h = date.getHours();
  if (h >= 5 && h < 7) return 'dawn';
  if (h >= 7 && h < 17) return 'day';
  if (h >= 17 && h < 19) return 'sunset';
  return 'night';
}

// Repeatable details stay in place on a resize, a theme change or a new message.
const noise = (n: number) => (Math.sin(n * 43.31) * 1793 % 1 + 1) % 1;
const stars = Array.from({ length: 83 }, (_, i) =>
  <circle key={i} cx={noise(i) * 360} cy={noise(i + 150) * 92} r={i % 8 ? .58 : 1.1} opacity={.25 + noise(i + 5) * .75} />);
const pines = Array.from({ length: 87 }, (_, i) => {
  const x = noise(i) * 360, edge = Math.abs(x - 180) / 180;
  const h = (5 + noise(i + 42) * 48) * edge;
  return <path key={i} transform={`translate(${x} ${127 - 22 * edge}) scale(${h / 36})`}
    d="M0-36L-4-21 -2-22 -7-13 -4-14 -9-5 -5-6 -11 2 -1 1 -1 8H1V1L11 2 5-6 9-5 4-14 7-13 2-22 4-21Z"/>;
});
const towers = Array.from({ length: 42 }, (_, i) => {
  const x = i * 9, h = Math.round(5 + noise(i + 34) * (12 + Math.abs(180 - x) / 6));
  return <g key={i} transform={`translate(${x} ${98 - h})`}>
    <path d={`M0 0h10v${h}H0Z M2 0v-3h5v3`} />
    <path stroke="#ffdc9a" opacity={.4 + noise(i) * .6} strokeWidth="1.7" strokeDasharray="1 3" d={`M2 2v${h - 3} M6 4v${h - 4}`}/>
  </g>;
});
const ripples = Array.from({ length: 80 }, (_, i) => {
  const d = noise(i + 10) * 23;
  return <rect key={i} x={i % 2 ? noise(i) * 360 : 195 + (noise(i) - .5) * (22 + d * 2)}
    y={97 + d} width={1 + noise(i + 2) * 20} height={.35 + noise(i + 5)} rx=".6" opacity={i % 2 ? .24 : .75} />;
});

const Panorama = memo(function Panorama({ scene, sky }: { scene: HeaderStyle['scene']; sky: Sky }) {
  // Stretch the horizon to fit the panel, but keep the sun and planets round.
  const svg = useRef<SVGSVGElement>(null);
  useEffect(() => {
    const node = svg.current!;
    const observer = new ResizeObserver(([{ contentRect: { width, height } }]) => {
      if (!width || !height) return;
      node.style.setProperty('--round-x', String(360 * height / (160 * width)));
    });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  const id = useId().replace(/[^a-z0-9]/gi, '');
  const [top, mid, horizon, far, near, dark, sun] = skies[sky];
  const night = ['night', 'aurora', 'violet'].includes(sky) || scene === 'orbit';
  const paint = (key: string) => `url(#${id}-${key})`;
  const mountain = scene === 'alpine';
  return <svg ref={svg} viewBox="0 0 360 160" preserveAspectRatio="none" aria-hidden="true">
    <defs>
      <linearGradient id={id+'-sky'} x2="0" y2="1">
        <stop stopColor={top}/><stop offset=".59" stopColor={mid}/><stop offset="1" stopColor={horizon}/>
      </linearGradient>
      <radialGradient id={id+'-halo'}>
        <stop stopColor={sun} stopOpacity=".86"/><stop offset=".36" stopColor={horizon} stopOpacity=".55"/>
        <stop offset="1" stopColor={horizon} stopOpacity="0"/>
      </radialGradient>
      <linearGradient id={id+'-lake'} x2="0" y2="1">
        <stop stopColor={horizon}/><stop offset=".24" stopColor={far}/><stop offset=".66" stopColor={near}/><stop offset="1" stopColor={dark}/>
      </linearGradient>
      <linearGradient id={id+'-planet'} x1=".72" y1=".1" x2=".3" y2=".93">
        <stop stopColor={sun}/><stop offset=".22" stopColor={horizon}/><stop offset=".64" stopColor={mid}/><stop offset="1" stopColor={top}/>
      </linearGradient>
      <linearGradient id={id+'-beam'}>
        <stop stopColor="#ffedbc" stopOpacity="0"/><stop offset="1" stopColor="#fffacc" stopOpacity=".72"/>
      </linearGradient>
    </defs>
    <path fill={paint('sky')} d="M0 0H360V97H0Z"/>
    {night && <g className="sky-stars" fill="#fff">{stars}
      <path d="M124 38l1 4 4 1-4 1-1 4-1-4-4-1 4-1zM241 14v6m-3-3h6M321 47v6m-3-3h6" stroke="#fff" strokeWidth=".65"/>
    </g>}
    {sky === 'aurora' && <g className="sky-lights" fill="none" stroke="#65ffcd" opacity=".68">
      <path strokeWidth="15" d="M-32 20Q70 102 176 36T391 44"/>
      <path strokeWidth="12" stroke="#b08cff" d="M90 -15Q147 69 285 16T391 34"/>
    </g>}
    <ellipse cx="204" cy="80" rx="113" ry="63" fill={paint('halo')}/>
    {scene === 'orbit' ? <g transform="translate(185 73)"><g className="sky-round"><g className="sky-orbit" transform="rotate(-17)">
      <circle r="34" fill={paint('planet')}/>
      <path d="M-31-5C-113 1-50 11 0 11S113 1 31-5" fill="none" stroke={sun} strokeWidth="3.8" opacity=".83"/>
      <path d="M-32-6C-130 1-57 16 0 16S130 1 32-6" fill="none" stroke={sun} strokeWidth=".8"/>
      <circle cx="-79" cy="-29" r="7" fill={paint('planet')}/>
    </g></g></g> : <>
      <g transform={`translate(204 ${night ? 70 : 78})`}>
        <circle className="sky-round" r={night ? 12 : 17} fill={sun}/>
      </g>
      <g className="sky-clouds" fill={sun} opacity={night ? .19 : .48}>
        <path d="M-20 62l59-3 8-3 13 1 10 3 35 2zM92 74l39-2 5-2 13 1 8 2 32 1zM188 84l57-2 16 2zM236 56l30-2 13-4 8 1 6-2 13 4 60 3zM298 70l95-3v3z"/>
      </g>
      <path stroke={dark} fill="none" strokeWidth="1.4" strokeLinecap="round" d="M136 58q5 0 7 4 1-4 6-5m7-6q3 0 5 3 1-3 5-4m-40 17q3 0 4 2 2-3 4-3"/>
    </>}
    <path fill={far} d="M0 78L50 64 86 78 106 71 145 86 167 82 192 92 225 87 246 75 259 79 305 57 348 71 360 68V101H0Z"/>
    {mountain && <>
      <path fill={near} d="M0 62L47 80 104 40 125 61 131 60 148 75 157 71 188 92 243 71 266 48 292 73 328 58 360 72V99H0Z"/>
      <path fill={sun} opacity=".8" d="M66 67l38-27 21 21 6-1 17 15-24-10-7 1-15-15-8 9 2-7zM235 80l31-32 18 17-15-8-3 7-4-6z"/>
    </>}
    <path fill={near} d="M0 65L31 71 58 84 90 80 148 94 183 96 227 93 280 81 300 84 360 64V100H0Z"/>
    <path fill={paint('lake')} d="M0 96H360V160H0Z"/>
    <g className="sky-water" fill={sun}>{ripples}</g>
    {scene === 'city' && <g fill={dark}>
      {towers}
      <path d="M273 98L281 61H279V56H282V43H284V56H287V61H285L293 98Z"/>
      <path stroke="#ff9684" strokeWidth="2" d="M279 58h8m-7 9h6m-8 8h10m-12 8h14M283 43v-5"/>
      <path stroke={sun} strokeDasharray="1 4" d="M1 100H360M3 103H360"/>
    </g>}
    <g fill={dark}>
      <path d="M0 82L11 83 24 89 46 90 61 96 71 96 96 101 110 101 118 103 76 104 59 106 0 118ZM360 82L349 85 336 86 326 90 305 89 274 94 261 99 245 101 291 102 297 104 360 112Z"/>
      {mountain && <g transform="translate(0 -6)">{pines}</g>}
      {scene === 'harbour' && <path d="M6 87l4-31 4 31m4 1 4-25 4 26m4 2 3-16 3 17m6 0 2-12 3 14m5-1 3-8 3 10M330 91l4-20 3 18m2-1 4-26 4 25m0-2 6-33 5 36"/>}
      {scene === 'harbour' && <>
        <path fill={paint('beam')} className="sky-beam" d="M229 51L296 65V68L229 73Z"/>
        <path d="M288 96l5-26h-2v-2h2v-7h-2l6-5v-4h1v4l6 5h-2v7h2v2h-2l4 24Z"/>
        <path fill="#ffead3" d="M294 71h6l1 6h-8ZM292 84h10l1 7h-12Z"/>
        <path fill="#ff6d4f" d="M293 77h8l1 7h-10Z"/>
        <path fill="#fff7af" d="M294 62h7v6h-7z"/>
        <circle fill="#ffdf89" opacity=".26" cx="297" cy="65" r="8"/>
        <path d="M274 98v-9l6-5 7 5v9Z"/><path fill={sun} d="M280 90h3v3h-3z"/>
        <g className="sky-boat"><path d="M144 103h27l-5 4h-17zM158 102V79L146 101Z"/>
          <path fill={sun} d="M160 84l9 17h-9Z"/></g>
      </>}
      <path d="M0 104L27 103 47 105 83 108 71 110 103 112 137 118 167 122 216 119 248 115 292 111 271 109 317 106 348 102 360 101V160H0Z"/>
    </g>
  </svg>;
});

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
  return <div className="sidebar-scene" data-scene={look.scene} data-sky={sky} data-size={look.size}
    data-motion={look.motion} style={{ '--scene-accent': skies[sky][7] } as React.CSSProperties}>
    {look.scene !== 'plain' && <div className="scene-art" aria-hidden="true">
      {look.scene === 'photo' ? <img src={look.photo} alt="" style={{objectPosition: `50% ${look.position}%`}}/>
        : <Panorama scene={look.scene} sky={sky} />}
    </div>}
    {children}
  </div>;
}
