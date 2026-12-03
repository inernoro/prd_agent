/**
 * 平面插画：花盘、行星和星点。全部是纯色几何图形，没有透视、渐变、阴影和光晕。
 * 颜色属于画面，和界面隔离在这一个文件里。
 */
import { memo, useId } from 'react';

const INK = 'var(--emw-sky)', GOLD = '#ffc467', ORANGE = '#ff8f4d', ROSE = '#ff6f83', TEAL = '#3fcdae', CREAM = '#fff0d8';

/* 平面插画用的色阶：从中心的金，经过橙和玫红，退到夜色里的紫 */
const GLOW: [number, number[]][] = [[0, [255, 217, 138]], [0.2, [255, 196, 103]], [0.42, [255, 143, 77]], [0.64, [242, 89, 107]], [0.84, [140, 47, 95]], [1, [58, 24, 56]]];
const blend = (a: number[], b: number[], t: number) => `rgb(${a.map((v, i) => Math.round(v * (1 - t) + b[i] * t)).join(' ')})`;
const glow = (t: number) => { const i = Math.max(1, GLOW.findIndex(([at]) => t <= at)), [a, b] = [GLOW[i - 1], GLOW[i]]; return blend(a[1], b[1], (t - a[0]) / (b[0] - a[0])); };
/* 花盘：几百粒种子按黄金角一圈圈往外排，每一粒都朝着中心，越往外越细、越暗。同色的合成一条路径，画起来轻 */
const SHADES = 18;
const SEEDS = Array.from({ length: SHADES }, () => '');
for (let n = 42; n < 422; n += 1) {
  const r = 23.2 * Math.sqrt(n), t = Math.min(1, (r - 140) / 336), a = n * 2.399963, x = Math.cos(a), y = Math.sin(a), rx = 33 * (1 - 0.64 * t), ry = 14.4 * (1 - 0.68 * t);
  const at = (d: number) => `${(500 + x * (r + d)).toFixed(1)} ${(500 + y * (r + d)).toFixed(1)}`, arc = `A${rx.toFixed(1)} ${ry.toFixed(1)} ${(a * 180 / Math.PI % 360).toFixed(1)} 0 1 `;
  SEEDS[Math.min(SHADES - 1, Math.floor(t * SHADES))] += `M${at(-rx)}${arc}${at(rx)}${arc}${at(-rx)}Z`;
}

export const Bloom = memo(function Bloom() {
  return <svg className="emw-bloom" viewBox="0 0 1000 1000" aria-hidden="true">
    {SEEDS.map((d, i) => <path key={i} d={d} fill={glow((i + 0.5) / SHADES)} />)}
    <circle cx="500" cy="500" r="104" fill={GOLD} />
  </svg>;
});

/* 五颗行星：同样大的圆，靠图案区分 */
const FACES = [
  <><rect width="100" height="100" fill={ROSE} /><path d="M-5 34 Q20 22 48 34 T105 34 V52 Q78 64 50 52 T-5 52Z" fill="#b8304f" /><path d="M-5 70 Q22 60 50 70 T105 70 V80 Q80 90 52 80 T-5 80Z" fill={CREAM} /></>,
  <><rect width="100" height="100" fill={GOLD} /><circle cx="64" cy="62" r="40" fill={ORANGE} /><circle cx="64" cy="62" r="25" fill={GOLD} /><circle cx="64" cy="62" r="11" fill="#7a3a12" /></>,
  <><rect width="100" height="100" fill={TEAL} /><path d="M0 0H100V38Q72 52 46 38T0 44Z" fill="#14675a" /><circle cx="32" cy="68" r="10" fill={CREAM} /><circle cx="66" cy="64" r="5.5" fill="#14675a" /><circle cx="54" cy="84" r="4" fill={CREAM} /></>,
  <><rect width="100" height="100" fill="#bb95ff" /><g transform="rotate(-38 50 50)" fill="#6a3cc0"><rect x="-20" y="24" width="140" height="11" /><rect x="-20" y="46" width="140" height="11" /><rect x="-20" y="68" width="140" height="11" /></g></>,
  <><rect width="100" height="100" fill={ORANGE} /><path d="M50 0A50 50 0 0 1 50 100Z" fill="#8a2f12" /><circle cx="50" cy="50" r="17" fill={CREAM} /></>,
  <><rect width="100" height="100" fill="#c9d65a" /><path d="M-4 62 20 34 42 58 64 26 104 66V104H-4Z" fill="#5d7a22" /><circle cx="30" cy="24" r="8" fill={CREAM} /></>,
  <><rect width="100" height="100" fill="#ffb9a3" /><g fill="#c24a63"><circle cx="26" cy="28" r="9" /><circle cx="58" cy="22" r="6" /><circle cx="76" cy="50" r="11" /><circle cx="40" cy="56" r="7" /><circle cx="22" cy="78" r="6" /><circle cx="60" cy="82" r="9" /></g></>,
  <><rect width="100" height="100" fill="#e0a070" /><path d="M0 0H50V50H0ZM50 50H100V100H50Z" fill="#7a3a22" /><circle cx="50" cy="50" r="15" fill={GOLD} /></>,
];
/* 历史封面只用前五颗 */
export const COVER_FACES = 5;
export function PlanetFace({ index, size }: { index: number; size?: number }) {
  const id = useId();
  return <svg className="emw-planet" viewBox="0 0 100 100" aria-hidden="true" style={size ? { width: size, height: size } : undefined}><clipPath id={id}><circle cx="50" cy="50" r="50" /></clipPath><g clipPath={`url(#${id})`}>{FACES[index]}</g></svg>;
}

/* 组合：左半颗、右半颗，中间留一道缝 */
export function SplitFace({ left, right, size }: { left: number; right: number; size?: number }) {
  const id = useId();
  return <svg className="emw-planet" viewBox="0 0 100 100" aria-hidden="true" style={size ? { width: size, height: size } : undefined}>
    <clipPath id={`${id}l`}><path d="M48 0A50 50 0 0 0 48 100Z" /></clipPath><clipPath id={`${id}r`}><path d="M52 0A50 50 0 0 1 52 100Z" /></clipPath>
    <g clipPath={`url(#${id}l)`}>{FACES[left]}</g><g clipPath={`url(#${id}r)`}>{FACES[right]}</g></svg>;
}
/* 设想：还没长实，只有一圈圆点和一个核 */
export function DreamFace({ size }: { size?: number }) {
  return <svg className="emw-planet" viewBox="0 0 100 100" aria-hidden="true" style={size ? { width: size, height: size } : undefined}>
    <circle cx="50" cy="50" r="50" fill={INK} />
    {Array.from({ length: 18 }, (_, i) => { const a = i / 18 * Math.PI * 2; return <circle key={i} cx={(50 + Math.cos(a) * 44).toFixed(1)} cy={(50 + Math.sin(a) * 44).toFixed(1)} r="4.6" fill="#bb95ff" />; })}
    {Array.from({ length: 10 }, (_, i) => { const a = i / 10 * Math.PI * 2; return <circle key={i} cx={(50 + Math.cos(a) * 25).toFixed(1)} cy={(50 + Math.sin(a) * 25).toFixed(1)} r="3.4" fill="#7c53c9" />; })}
    <circle cx="50" cy="50" r="9" fill={CREAM} /></svg>;
}

/* 能做成的作品：同一条底线、同样的块面。加一种作品就加一张 */
const OUTLETS = {
  web: <><rect x="6" y="7" width="62" height="43" rx="6" fill={TEAL} /><path d="M6 18v-5a6 6 0 0 1 6-6h50a6 6 0 0 1 6 6v5Z" fill="#14675a" /><g fill={CREAM}><circle cx="13" cy="12.5" r="2" /><circle cx="20" cy="12.5" r="2" /><rect x="13" y="25" width="24" height="5" rx="2.5" /><rect x="13" y="35" width="16" height="5" rx="2.5" /></g><circle cx="53" cy="34" r="9" fill={GOLD} /></>,
  knowledge: <><rect x="18" y="3" width="38" height="50" rx="5" fill={CREAM} /><path d="M44 3h7a5 5 0 0 1 5 5v7Z" fill={GOLD} /><g fill="#c79a6c"><rect x="25" y="19" width="18" height="4" rx="2" /><rect x="25" y="28" width="24" height="4" rx="2" /><rect x="25" y="37" width="14" height="4" rx="2" /></g></>,
};
export const OutletArt = ({ kind }: { kind: keyof typeof OUTLETS }) => <svg className="emw-outlet-art" viewBox="0 0 74 56" aria-hidden="true">{OUTLETS[kind]}</svg>;

/* 背景：一层纯色，上面稀稀落落几颗平的星 */
const seed = (n: number) => { const v = Math.sin(n * 91.7) * 43758.5453; return v - Math.floor(v); };
export const Sky = memo(function Sky() {
  return <svg className="emw-sky" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="1600" height="1000" fill={INK} />
    {Array.from({ length: 96 }, (_, i) => <circle key={i} cx={(seed(i) * 1600).toFixed(0)} cy={(90 + seed(i + 200) * 910).toFixed(0)} r={i % 9 === 0 ? 3.2 : i % 3 === 0 ? 2 : 1.3} fill={i % 11 === 0 ? ROSE : i % 13 === 0 ? TEAL : i % 5 === 0 ? GOLD : '#6b5550'} />)}
    {Array.from({ length: 9 }, (_, i) => { const x = seed(i + 400) * 1600, y = seed(i + 500) * 1000, s = 5 + seed(i + 600) * 6; /* 首页的正文附近不放大星 */ return x < 900 && y > 300 && y < 700 ? null : <path key={i} d={`M${x} ${y - s}L${x + s * 0.28} ${y - s * 0.28}L${x + s} ${y}L${x + s * 0.28} ${y + s * 0.28}L${x} ${y + s}L${x - s * 0.28} ${y + s * 0.28}L${x - s} ${y}L${x - s * 0.28} ${y - s * 0.28}Z`} fill={i % 3 ? '#8a6c5c' : GOLD} />; })}
  </svg>;
});
