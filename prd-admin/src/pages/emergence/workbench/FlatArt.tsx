/**
 * 平面插画：行星、作品和星点。图案是纯色几何图形；行星上面只叠一层受光和一圈同色的光，和那颗会发光的核放在一起才像一套。
 * 颜色属于画面，和界面隔离在这一个文件里。
 */
import { memo, useId, type ReactElement } from 'react';

const INK = 'var(--emw-sky)', GOLD = '#ffc467', ORANGE = '#ff8f4d', ROSE = '#ff6f83', TEAL = '#3fcdae', CREAM = '#fff0d8';

/* 行星的颜色和图案分开：底色、暗色、亮色、点缀。同一支方向颜色一样，靠图案区分谁是谁 */
type Paint = { base: string; deep: string; light: string; mid: string };
const PAINTS: Paint[] = [
  { base: ROSE, deep: '#b8304f', light: CREAM, mid: '#ffc4b8' },
  { base: GOLD, deep: '#7a3a12', light: CREAM, mid: ORANGE },
  { base: TEAL, deep: '#14675a', light: CREAM, mid: '#9ce8d6' },
  { base: '#bb95ff', deep: '#6a3cc0', light: CREAM, mid: '#e2d1ff' },
  { base: ORANGE, deep: '#8a2f12', light: CREAM, mid: GOLD },
  { base: '#c9d65a', deep: '#5d7a22', light: CREAM, mid: '#eef29a' },
  { base: '#ffb9a3', deep: '#c24a63', light: CREAM, mid: '#ff8a9c' },
  { base: '#e0a070', deep: '#7a3a22', light: CREAM, mid: GOLD },
];
const PATTERNS: ((p: Paint) => ReactElement)[] = [
  p => <><rect width="100" height="100" fill={p.base} /><path d="M-5 34 Q20 22 48 34 T105 34 V52 Q78 64 50 52 T-5 52Z" fill={p.deep} /><path d="M-5 70 Q22 60 50 70 T105 70 V80 Q80 90 52 80 T-5 80Z" fill={p.light} /></>,
  p => <><rect width="100" height="100" fill={p.base} /><circle cx="64" cy="62" r="40" fill={p.mid} /><circle cx="64" cy="62" r="25" fill={p.base} /><circle cx="64" cy="62" r="11" fill={p.deep} /></>,
  p => <><rect width="100" height="100" fill={p.base} /><path d="M0 0H100V38Q72 52 46 38T0 44Z" fill={p.deep} /><circle cx="32" cy="68" r="10" fill={p.light} /><circle cx="66" cy="64" r="5.5" fill={p.deep} /><circle cx="54" cy="84" r="4" fill={p.light} /></>,
  p => <><rect width="100" height="100" fill={p.base} /><g transform="rotate(-38 50 50)" fill={p.deep}><rect x="-20" y="24" width="140" height="11" /><rect x="-20" y="46" width="140" height="11" /><rect x="-20" y="68" width="140" height="11" /></g></>,
  p => <><rect width="100" height="100" fill={p.base} /><path d="M50 0A50 50 0 0 1 50 100Z" fill={p.deep} /><circle cx="50" cy="50" r="17" fill={p.light} /></>,
  p => <><rect width="100" height="100" fill={p.base} /><path d="M-4 62 20 34 42 58 64 26 104 66V104H-4Z" fill={p.deep} /><circle cx="30" cy="24" r="8" fill={p.light} /></>,
  p => <><rect width="100" height="100" fill={p.base} /><g fill={p.deep}><circle cx="26" cy="28" r="9" /><circle cx="58" cy="22" r="6" /><circle cx="76" cy="50" r="11" /><circle cx="40" cy="56" r="7" /><circle cx="22" cy="78" r="6" /><circle cx="60" cy="82" r="9" /></g></>,
  p => <><rect width="100" height="100" fill={p.base} /><path d="M0 0H50V50H0ZM50 50H100V100H50Z" fill={p.deep} /><circle cx="50" cy="50" r="15" fill={p.mid} /></>,
];
/** 有几种图案：每种花样各有深底、浅底两版。每张卡挑一种，和上一级、和同一层同色的兄弟都不一样 */
export const PATTERN_COUNT = PATTERNS.length * 2;
const faceOf = (index: number, pattern = index) => {
  const paint = PAINTS[index], light = Math.floor(pattern / PATTERNS.length) % 2 === 1;
  return PATTERNS[pattern % PATTERNS.length](light ? { ...paint, base: paint.mid, mid: paint.base } : paint);
};
/* 历史封面只用前五颗 */
export const COVER_FACES = 5;
/* 行星的光：外面一圈同色的晕，球面上朝着核的一侧亮、背着的一侧暗。lit 是核在哪个方向（弧度），没有核的地方当它在左上 */
const UP = -Math.PI * 0.68;
function Lit({ id, lit = UP }: { id: string; lit?: number }) {
  return <radialGradient id={`${id}s`} cx={50 + Math.cos(lit) * 30} cy={50 + Math.sin(lit) * 30} r="60" gradientUnits="userSpaceOnUse">
    <stop offset="0" stopColor="#fff4dc" stopOpacity=".55" /><stop offset=".45" stopColor="#fff4dc" stopOpacity="0" /><stop offset=".72" stopColor={INK} stopOpacity="0" /><stop offset="1" stopColor={INK} stopOpacity=".62" />
  </radialGradient>;
}
const Halo = ({ id, color }: { id: string; color: string }) => <><radialGradient id={`${id}h`}><stop offset=".68" stopColor={color} stopOpacity=".42" /><stop offset=".84" stopColor={color} stopOpacity=".1" /><stop offset="1" stopColor={color} stopOpacity="0" /></radialGradient><circle cx="50" cy="50" r="72" fill={`url(#${id}h)`} data-halo="" /></>;
const Shade = ({ id }: { id: string }) => <circle cx="50" cy="50" r="50" fill={`url(#${id}s)`} data-lit="" />;
export function PlanetFace({ index, pattern, size, lit }: { index: number; /** 不给就用这颗颜色自己的图案 */ pattern?: number; size?: number; lit?: number }) {
  const id = useId();
  return <svg className="emw-planet" data-face={`${index}-${pattern ?? index}`} viewBox="0 0 100 100" aria-hidden="true" style={size ? { width: size, height: size } : undefined}><clipPath id={id}><circle cx="50" cy="50" r="50" /></clipPath><Lit id={id} lit={lit} /><Halo id={id} color={PAINTS[index].base} /><g clipPath={`url(#${id})`}>{faceOf(index, pattern)}<Shade id={id} /></g></svg>;
}

/* 组合：左半颗、右半颗，中间留一道缝 */
export function SplitFace({ left, right, patterns = [left, right], size, lit }: { left: number; right: number; patterns?: [number, number]; size?: number; lit?: number }) {
  const id = useId();
  return <svg className="emw-planet" viewBox="0 0 100 100" aria-hidden="true" style={size ? { width: size, height: size } : undefined}>
    <Lit id={id} lit={lit} /><clipPath id={`${id}l`}><path d="M48 0A50 50 0 0 0 48 100Z" /></clipPath><clipPath id={`${id}r`}><path d="M52 0A50 50 0 0 1 52 100Z" /></clipPath>
    <g clipPath={`url(#${id}l)`}>{faceOf(left, patterns[0])}<Shade id={id} /></g><g clipPath={`url(#${id}r)`}>{faceOf(right, patterns[1])}<Shade id={id} /></g></svg>;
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
  video: <><rect x="6" y="7" width="62" height="43" rx="6" fill={ROSE} /><g fill="#8f2440">{[13, 25, 37, 49, 61].map(x => <g key={x}><rect x={x - 3} y="10.5" width="6" height="4.5" rx="1.2" /><rect x={x - 3} y="42" width="6" height="4.5" rx="1.2" /></g>)}</g><path d="M31 20.5 46 28.5 31 36.5Z" fill={CREAM} stroke={CREAM} strokeWidth="3" strokeLinejoin="round" /></>,
  poster: <><rect x="17" y="2" width="40" height="52" rx="5" fill="#bb95ff" /><circle cx="37" cy="21" r="10" fill={GOLD} /><path d="M17 44 29 30l9 9 7-7 12 13v4a5 5 0 0 1-5 5H22a5 5 0 0 1-5-5Z" fill="#6a3cc0" /></>,
  plan: <><rect x="16" y="6" width="42" height="48" rx="6" fill="#c98850" /><rect x="21" y="12" width="32" height="37" rx="3" fill={CREAM} /><rect x="28" y="2" width="18" height="10" rx="4" fill="#5a2a1a" /><path d="m26 24 3 3 5.500-6M26 37l3 3 5.500-6" fill="none" stroke="#1f8f77" strokeWidth="3.200" strokeLinecap="round" strokeLinejoin="round" /><g fill="#c79a6c"><rect x="38" y="22" width="11" height="4" rx="2" /><rect x="38" y="35" width="11" height="4" rx="2" /></g></>,
  trial: <><path d="M30 5h14v16l14 25a5.500 5.500 0 0 1-5 8H21a5.500 5.500 0 0 1-5-8l14-25Z" fill={CREAM} /><path d="M24.500 31h25L58 46a5.500 5.500 0 0 1-5 8H21a5.500 5.500 0 0 1-5-8Z" fill="#c9d65a" /><rect x="26" y="2" width="22" height="6" rx="3" fill="#5d7a22" /><g fill="#5d7a22"><circle cx="31" cy="44" r="4" /><circle cx="43" cy="38" r="2.800" /><circle cx="46" cy="47" r="2" /></g></>,
  knowledge: <><rect x="18" y="3" width="38" height="50" rx="5" fill={CREAM} /><path d="M44 3h7a5 5 0 0 1 5 5v7Z" fill={GOLD} /><g fill="#c79a6c"><rect x="25" y="19" width="18" height="4" rx="2" /><rect x="25" y="28" width="24" height="4" rx="2" /><rect x="25" y="37" width="14" height="4" rx="2" /></g></>,
};
export const OutletArt = ({ kind }: { kind: keyof typeof OUTLETS }) => <svg className="emw-outlet-art" viewBox="0 0 74 56" aria-hidden="true">{OUTLETS[kind]}</svg>;

/* 背景：一层纯色，上面稀稀落落几颗平的星 */
const seed = (n: number) => { const v = Math.sin(n * 91.7) * 43758.5453; return v - Math.floor(v); };
export const Sky = memo(function Sky() {
  return <svg className="emw-sky" viewBox="0 0 1600 1000" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    <rect width="1600" height="1000" fill={INK} />
    {Array.from({ length: 96 }, (_, i) => <circle key={i} cx={(seed(i) * 1600).toFixed(0)} cy={(90 + seed(i + 200) * 910).toFixed(0)} r={i % 9 === 0 ? 3.2 : i % 3 === 0 ? 2 : 1.3} fill={i % 11 === 0 ? ROSE : i % 13 === 0 ? TEAL : i % 5 === 0 ? GOLD : '#5c5c68'} />)}
    {Array.from({ length: 9 }, (_, i) => { const x = seed(i + 400) * 1600, y = seed(i + 500) * 1000, s = 5 + seed(i + 600) * 6; /* 首页的正文附近不放大星 */ return x < 900 && y > 300 && y < 700 ? null : <path key={i} d={`M${x} ${y - s}L${x + s * 0.28} ${y - s * 0.28}L${x + s} ${y}L${x + s * 0.28} ${y + s * 0.28}L${x} ${y + s}L${x - s * 0.28} ${y + s * 0.28}L${x - s} ${y}L${x - s * 0.28} ${y - s * 0.28}Z`} fill={i % 3 ? '#8a6c5c' : GOLD} />; })}
  </svg>;
});

/* 论点牌：米白的纸牌，和行星分得开。内置六张各有图，自己放进来的用第一个字 */
const LENS = [
  <><path d="M30 12a20 20 0 0 0-11 34l7-11-6-7 10-8Z" /><path d="M38 15a20 20 0 0 1-12 36l6-12-5-7 11-8Z" /></>,
  <><path d="M17 33a9 9 0 0 1 2-17 13 13 0 0 1 24 3 7.500 7.500 0 0 1 0 14Z" /><path d="M33 31 22 45h7l-3 10 12-15h-8l4-9Z" fill="#d8503a" /></>,
  <><circle cx="30" cy="31" r="18" fill="none" stroke="var(--emw-ink)" strokeWidth="4" /><path d="M30 13a18 18 0 0 0 0 36Z" /></>,
  <><path d="M9 16v30l17-15Z" /><path d="M51 16v30L34 31Z" fill="#d8503a" /></>,
  <><path d="m9 27 41-12 1.500 5-41 12Z" /><circle cx="14" cy="41" r="8" /><circle cx="46" cy="28" r="6" fill="#d8503a" /><path d="M28 24h4l4 26H24Z" /></>,
  <><path d="M16 11h4v41h-4Z" /><path d="M20 12h27l-7 9.500 7 9.500H20Z" fill="#d8503a" /></>,
  /* 关键假设八张：网络、部署、外部系统、规模、使用者、身份、数据、值守 */
  <><path d="M9 14h12v8H9ZM24 14h12v8H24ZM9 25h5v8H9ZM17 25h12v8H17ZM9 36h12v8H9ZM24 36h5v8h-5Z" /><path d="m36 27 15 6-7 2.500-3 7Z" fill="#d8503a" /></>,
  <><path d="m30 10 19 9-19 9-19-9Z" /><path d="m11 28 5-2.400 14 6.600 14-6.600 5 2.400-19 9Z" /><path d="m16 41 5-2.400 14 6.600 14-6.600 5 2.400-19 9Z" fill="#d8503a" /></>,
  <><path d="M7 27h13v8H7Z" /><path d="M20 21h8v20h-8a0 0 0 0 1 0 0Z" /><path d="M40 21h-3v5h-5v3h5v4h-5v3h5v5h3a10 10 0 0 0 0-20Z" fill="#d8503a" /><path d="M49 28h6v6h-6Z" fill="#d8503a" /></>,
  <><path d="M10 38h8v12h-8ZM22 31h8v19h-8ZM34 22h8v28h-8Z" /><path d="M46 8h7v42h-7Z" fill="#d8503a" /></>,
  <><circle cx="22" cy="22" r="8" /><path d="M8 49a14 14 0 0 1 28 0Z" /><circle cx="43" cy="26" r="6" fill="#d8503a" /><path d="M39 49a18 18 0 0 0-4-12 11 11 0 0 1 19 12Z" fill="#d8503a" /></>,
  <><circle cx="20" cy="31" r="11" /><circle cx="20" cy="31" r="4" fill={CREAM} /><path d="M30 28h23v6h-4v7h-6v-7h-3v5h-6v-5h-4Z" fill="#d8503a" /></>,
  <><path d="M10 13h18v8H10ZM32 13h18v8H32ZM10 25h18v8H10ZM10 37h18v8H10ZM32 37h18v8H32Z" /><path d="M32 25h18v8H32Z" fill="none" stroke="#d8503a" strokeWidth="2.500" strokeDasharray="3.500 2.500" /></>,
  <><path d="M30 10a13 13 0 0 0-13 13v12l-5 7h36l-5-7V23a13 13 0 0 0-13-13Z" /><path d="M24 45h12a6 6 0 0 1-12 0Z" fill="#d8503a" /></>,
  /* 常驻三张：假设崩塌（底下那块歪了）、实时推演（时间轴往前走）、进攻推演（一支箭打在盾上） */
  <><path d="M19 10h22v10H19Z" /><path d="M16 23h28v10H16Z" /><path d="m13 39 30-5 2.500 11-30 5Z" fill="#d8503a" /></>,
  <><path d="M21 9v22l18-11Z" /><path d="M7 42h46v4H7Z" /><circle cx="13" cy="44" r="5" /><circle cx="30" cy="44" r="5" /><circle cx="47" cy="44" r="5" fill="#d8503a" /></>,
  <><path d="M38 11 53 16v11c0 10-6 17-15 21-9-4-15-11-15-21V16Z" /><path d="m5 46 19-13-2.500-3.500 9.500-1-3 9-2.500-3.500L6.500 47.500Z" fill="#d8503a" /></>,
];
export function LensArt({ glyph, letter, severe }: { glyph?: number; letter: string; severe?: boolean }) {
  return <svg className="emw-lens-art" viewBox="0 0 60 62" aria-hidden="true"><rect x="1" y="1" width="58" height="60" rx="11" fill={CREAM} />
    {glyph === undefined ? <text x="30" y="41" textAnchor="middle" fontSize="28" fontWeight="700" fill={severe ? '#c23b25' : 'var(--emw-ink)'}>{letter}</text> : <g fill="var(--emw-ink)">{LENS[glyph]}</g>}</svg>;
}
/** 整副牌 */
export const DeckArt = () => <svg className="emw-lens-art" viewBox="0 0 60 62" aria-hidden="true"><g transform="rotate(-11 30 34)"><rect x="9" y="8" width="38" height="46" rx="8" fill="#c79a6c" /></g><g transform="rotate(7 30 34)"><rect x="12" y="7" width="38" height="46" rx="8" fill="#e8c9a0" /></g><rect x="11" y="9" width="38" height="46" rx="8" fill={CREAM} /><path d="M30 18 35 29h11l-9 7 3.500 11L30 40.500 19.500 47 23 36l-9-7h11Z" fill="#d8503a" /></svg>;
/* 裂缝：问出来还没处理的是深色，加固过的用金色补上 */
const CRACKS = ['M66 -2 56 17 67 30 51 47 58 60', 'M-2 60 17 55 25 68 41 62 48 78', 'M102 74 85 69 79 82 62 78 57 100', 'M20 4 27 20 17 30 30 42'];
export function Cracks({ states }: { states: ('open' | 'firm' | 'grown')[] }) {
  const id = useId();
  if (!states.length) return null;
  return <svg className="emw-planet emw-cracks" viewBox="0 0 100 100" aria-hidden="true" data-cracks={states.length}><clipPath id={id}><circle cx="50" cy="50" r="50" /></clipPath>
    <g clipPath={`url(#${id})`} fill="none" strokeLinejoin="round">{states.slice(0, 4).map((s, i) => <g key={i}><path d={CRACKS[i]} stroke={INK} strokeWidth={s === 'open' ? 6 : 8.500} />{s !== 'open' && <path d={CRACKS[i]} stroke="#ffd778" strokeWidth="4.600" className="emw-mend" pathLength={1} />}</g>)}</g></svg>;
}
