/** 夜空里的三样东西：贯穿全程的核、代表方向的行星、历史封面。图形在 FlatArt */
import { useState, type CSSProperties } from 'react';
import coreLarge from '@/assets/emergence/core.webp';
import coreSmall from '@/assets/emergence/core-small.webp';
import bareStar from '@/assets/emergence/star.webp';
import { SitePreview } from '@/components/SitePreview';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';
import { parentsOf, WORK_LABEL, type Direction, type Tree } from './model';
import { COVER_FACES, DreamFace, PlanetFace, SplitFace } from './FlatArt';
import { WORK_REGISTRY } from '@/components/emergence/works';

/** 主方向各有一颗自己的行星，挂在下面的跟着它 */
export const planetOf = (s: Pick<Tree, 'directions'>, d: Direction): number => {
  if (d.kind === 'dream') return 3;
  if (d.face !== undefined) return d.face;
  const up = s.directions.find(x => x.id === (d.kind === 'combo' ? d.parents![0] : d.parentId));
  return up ? planetOf(s, up) : 0;
};
export const Planet = PlanetFace;
/** 一条方向的脸：普通方向是一颗行星，组合是两颗各出一半，设想只有一圈轮廓 */
export function DirectionFace({ session, direction, size, lit }: { session: Pick<Tree, 'directions'>; direction: Direction; size?: number; /** 核在它的哪个方向 */ lit?: number }) {
  if (direction.kind === 'dream') return <DreamFace size={size} />;
  if (direction.kind === 'combo') { const [a, b] = parentsOf(session, direction); if (a && b) return <SplitFace left={planetOf(session, a)} right={planetOf(session, b)} size={size} lit={lit} />; }
  return <PlanetFace index={planetOf(session, direction)} size={size} lit={lit} />;
}

/**
 * 那颗核的小版本：和首页主视觉同一段着色器，烤成带透明的静态图（scripts/bake-emergence-core.mjs）。
 * 盒子就是星体的直径，外面那圈光尘伸到盒子外面。首页之外都用它，整页只有一块画布在动
 */
export const Sun = ({ large }: { large?: boolean }) => <span className="emw-star" aria-hidden="true"><img src={large ? coreLarge : coreSmall} alt="" /></span>;
/** 同一颗核从首页走到画布：位置和大小由页面所处的阶段决定，不会消失再出现。汇聚时光尘已经落完，只剩星 */
export const Core = () => <div className="emw-core emw-star" aria-hidden="true"><img src={coreLarge} alt="" /><img className="emw-star-bare" src={bareStar} alt="" /></div>;

/** 攒进来的原文排在核外面的一圈：一段一颗，颜色认材料 */
export function Orbits({ tones }: { tones: string[] }) {
  return <svg className="emw-orbits" viewBox="-100 -100 200 200" aria-hidden="true">
    <circle r="90" className="emw-orbit" />
    {tones.slice(0, 12).map((tone, i) => { const a = -Math.PI / 2 + i * 0.52; return <circle key={i} cx={Math.cos(a) * 90} cy={Math.sin(a) * 90} r="7" style={{ '--tone': tone } as CSSProperties} className="emw-orbit-dot" />; })}
  </svg>;
}

/** 作品的画面放进横着的小框。网页截图看顶上那一屏；竖图（海报、竖版短片）整张放进去不裁，背后用同一张放大虚化垫底 */
export function WorkPicture({ src, onBroken }: { src: string; onBroken: () => void }) {
  const [tall, setTall] = useState(false);
  return <>{tall && <img src={src} alt="" className="emw-behind" />}<img src={src} alt="" loading="lazy" data-tall={tall || undefined} onLoad={e => setTall(e.currentTarget.naturalHeight > e.currentTarget.naturalWidth)} onError={onBroken} /></>;
}

/** 作品标签最多放几个，再多写「+几」。按手机上最窄的封面算 */
const COVER_WORKS = 2;
/** 历史封面：有做好的作品就用它的样子，没有就是那次的行星和最关键的一句原文；还没长出方向的，是一颗小太阳和上次问的那句。做出过作品的，写明做成了什么 */
export function HistoryCover({ item }: { item: EmergenceTreeSummary }) {
  const [broken, setBroken] = useState(false);
  const picture = !broken && item.imageUrl, page = item.page;
  const seed = [...item.id].reduce((n, c) => n + c.charCodeAt(0), 0);
  const lead = seed % COVER_FACES, works = item.works.length > COVER_WORKS + 1 ? item.works.slice(0, COVER_WORKS) : item.works, rest = item.works.length - works.length;
  return <span className="emw-cover" data-planet={lead} data-turn={seed % 2} data-works={item.works.length || undefined}>
    {picture ? <WorkPicture src={picture} onBroken={() => setBroken(true)} /> : page ? <SitePreview site={page} url={page.siteUrl} className="emw-cover-page" style={{ position: 'absolute', inset: 0 }} decorative /> : item.directions > 0 ? <><Planet index={lead} /><Planet index={(lead + 2) % COVER_FACES} /></> : <Sun />}
    {!picture && !page && item.quote && <q>{item.quote}</q>}
    {item.works.length > 0 && <span className="emw-cover-works">{works.map(kind => { const Icon = WORK_REGISTRY[kind].icon; return <em key={kind}><Icon size={12} aria-hidden />{WORK_LABEL[kind]}</em>; })}{rest > 0 && <em title={item.works.slice(COVER_WORKS).map(kind => WORK_LABEL[kind]).join('、')}>+{rest}</em>}</span>}
  </span>;
}
