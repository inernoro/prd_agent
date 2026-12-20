import { memo } from 'react';
import type { LiveIdea, LiveRoom } from '@/services/real/emergenceLive';

export type Topic = { title: string; ideas: LiveIdea[]; slot: number; taken: number };
export const ideaLabel = (n: number) => '#' + String(n).padStart(3, '0');

// 主题顺序沿用智能体首批结果，最后一个位置专留给新主题。未归类的公开发言先汇成花苞。
export function audienceTree(room: LiveRoom) {
  const publicIdeas = room.ideas.filter(i => i.isPublic);
  const lookup = new Map(publicIdeas.map(i => [i.id, i]));
  const seen = new Set<string>();
  const groups = new Map<string, Topic>();
  let next = 0;
  for (const group of room.groups) {
    if (!group.title.trim()) continue;
    const other = group.title === '更多灵感';
    let topic = groups.get(group.title);
    for (const id of group.ideaIds) {
      const idea = lookup.get(id);
      if (!idea || seen.has(id)) continue;
      if (!topic) {
        if (!other && next >= 5) break;
        topic = { title: group.title, slot: other ? 5 : next++, ideas: [], taken: 0 };
        groups.set(group.title, topic);
      }
      topic.ideas.push(idea);
      topic.taken += idea.takes.filter(t => t.state === 'done').length;
      seen.add(id);
    }
  }
  return { topics: [...groups.values()], publicIdeas, pending: publicIdeas.length - seen.size };
}

const centers = [[170,189],[500,110],[830,189],[162,394],[500,331],[838,394]];
const angles = [-2.6,1.6,2.3,1.7,-1.5,-2];

// 每根枝条的小枝、纸叶折痕与落点一次排好，收到新发言只显露新增的部分，既有花冠不会重排。
const crowns = centers.map(([cx, cy], slot) => {
  let seed = 705 + slot * 183;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  const twigs = Array.from({ length: 11 }, (_, i) => {
    const angle = i * .571 + .3 * random() + slot * .37;
    const len = 103 + random() * 39;
    const x = Math.cos(angle) * len * 1.06;
    const y = Math.sin(angle) * len * (slot === 1 ? (Math.sin(angle) < 0 ? .39 : .52) : .68);
    const bend = random() * 11;
    const path = 'M0 10 Q' + (x * .35 + bend) + ' ' + (y * .74 + bend) + ' ' + x + ' ' + y;
    return { angle, x, y, path, weight: 1.2 + random() * 2 };
  });
  const leaves = Array.from({ length: 100 }, (_, i) => {
    const twig = twigs[(i * 7) % twigs.length];
    const offset = (i % 2 === 0 ? 1 : -1) * (6 + random() * 26);
    const size = 1.02 - random() * .42;
    const dist = .65 + random() * .49;
    const x = twig.x * dist + Math.sin(twig.angle) * offset;
    const y = twig.y * dist - Math.cos(twig.angle) * offset * .8;
    const turn = twig.angle * 180 / Math.PI + (i % 2 === 0 ? -1 : 1) * (15 + random() * 66);
    const color = i % 5 === 0 ? 'var(--ga-green)' : i % 3 === 0 ? 'var(--ga-barkEdge)' : 'var(--ga-tone)';
    return <g key={i} transform={`translate(${x} ${y}) rotate(${turn}) scale(${size})`} color={color}>
      <use href="#ga-leaf" className="ga-blade" style={{ transitionDelay: ((i + slot) % 14) * .065 + 's' }} />
    </g>;
  });
  return { x: cx / 10 + '%', y: cy / 7 + '%', at: `translate(${cx} ${cy})`, twigs, leaves };
});

const Trunk = memo(function Trunk() {
  return <>
      <defs>
        <linearGradient id="ga-wood" x1="0" x2="1" y1=".6" y2=".3">
          <stop stopColor="var(--ga-barkEdge)" offset="0"/><stop stopColor="var(--ga-bark)" offset=".5"/><stop stopColor="var(--ga-deepBark)" offset="1"/>
        </linearGradient>
        <linearGradient id="ga-bead" x1="0" y1="0" x2=".75" y2="1"><stop stopColor="var(--ga-lemon)"/><stop offset=".55" stopColor="var(--ga-sun)"/><stop offset="1" stopColor="var(--lv-rust)"/></linearGradient>
        <radialGradient id="ga-floor"><stop stopColor="var(--ga-shadow)" stopOpacity=".72"/><stop offset="1" stopColor="var(--ga-shadow)" stopOpacity="0"/></radialGradient>
        <g id="ga-leaf">
          <path d="M0 0Q2-15 39-3Q23 15 0 0Z" fill="currentColor"/>
          <path d="M0 0Q2-15 39-3Q21 0 0 0Z" fill="var(--ga-shine)" opacity=".57"/>
          <path d="M0 0Q13 1 39-3Q18 5 0 0" fill="var(--ga-fold)" opacity=".35"/>
        </g>
        <g id="ga-fruit"><path d="M1-4Q12-28 19-23M4-8Q-10-29-26-22Q-14-4 4-8Z" stroke="var(--ga-bark)" fill="var(--ga-green)" strokeWidth="2.4"/><circle cy="9" r="14" fill="url(#ga-bead)"/><ellipse cx="-5" cy="4" rx="3" ry="5" transform="rotate(25)" fill="var(--ga-shine)"/></g>
      </defs>
      <ellipse cx="495" cy="662" rx="348" ry="26" fill="url(#ga-floor)"/>
      <g className="ga-wood" fill="url(#ga-wood)">
        <path d="M404 656C501 606 425 549 466 463C520 364 442 322 498 211C476 320 558 353 500 463C460 542 546 595 583 656Z"/>
        <path d="M474 550C432 433 205 540 85 347C201 499 416 387 488 515Z"/>
        <path d="M458 480C475 323 268 450 199 244C292 416 503 307 484 460Z"/>
        <path d="M330 389C233 312 333 241 119 163C330 215 273 309 370 389Z"/>
        <path d="M472 552C542 392 728 550 940 309C810 540 593 444 496 575Z"/>
        <path d="M477 499C509 335 748 411 835 216C758 434 566 362 484 526Z"/>
        <path d="M633 395C727 293 629 246 905 152C664 255 767 302 660 400Z"/>
        <path d="M488 354C428 268 339 310 311 193C341 302 475 260 501 338Z"/>
        <path d="M486 287C467 218 352 184 401 57C369 173 481 169 488 274Z"/>
        <path d="M489 254C483 155 618 195 581 49C639 182 507 180 486 283Z"/>
        <path d="M485 355C557 246 659 311 689 175C675 301 548 279 505 374Z"/>
        <path d="M463 562Q315 555 275 494Q309 535 471 544ZM506 586Q651 553 720 511Q687 548 516 604Z"/>
        <path d="M277 275Q321 201 236 104Q320 244 271 277ZM730 271Q686 157 774 82Q677 150 718 290Z"/>
        <path d="M213 452Q173 410 84 439Q171 417 235 463ZM762 464Q806 375 949 426Q820 397 792 455Z"/>
        <path d="M463 644C532 577 400 537 523 409C415 529 546 588 463 644M537 647C521 593 485 577 491 525C490 574 540 588 537 647" fill="var(--ga-shine)" opacity=".72"/>
      </g>
    {crowns.map(({ at, twigs }) => <g key={at} transform={at}>
      {twigs.map(({ path, weight, x, y, angle }) => <g key={path}>
        <path d={path} fill="none" stroke="var(--ga-barkEdge)" strokeWidth={weight} opacity=".68" />
        <g transform={`translate(${x} ${y}) rotate(${angle * 180 / Math.PI})`} opacity=".78">
          <use href="#ga-leaf" transform="rotate(30) scale(.82)" color="var(--ga-barkEdge)" />
          <use href="#ga-leaf" transform="rotate(-29) scale(.65)" color="var(--ga-green)" />
        </g>
      </g>)}
    </g>)}
  </>;
});

const Crown = memo(function Crown({ slot, count, buds, fruit }: { slot: number; count: number; buds: number; fruit: number }) {
  const { at, twigs, leaves } = crowns[slot];
  return <g className="ga-crown" transform={at} data-slot={slot}>
    {leaves.slice(0, count)}
    {[0,4,8,2,6,10].slice(0,buds).map(i => {
      const { x,y,angle } = twigs[i];
      return <g key={i} transform={`translate(${x} ${y}) rotate(${angle * 180 / Math.PI + 90})`}>
        <g className="ga-bud">
          <circle r="22" fill="var(--ga-sun)" opacity=".22" />
          <path d="M0 9Q-22 5 -13 -13Q-1 -8 0 9M0 9Q20 6 13 -13Q0 -8 0 9" fill="var(--ga-barkEdge)" />
          <path d="M0 10Q-17 -2 0 -25Q17 -2 0 10" fill="url(#ga-bead)" />
          <ellipse cy="-10" cx="-2" rx="2" ry="6" fill="var(--ga-lemon)" />
        </g>
      </g>;
    })}
    {[0, -60, 60].slice(0,fruit).map(x =>
      <g key={x} transform={`translate(${x} 70)`}><use href="#ga-fruit" className="ga-fruit" /></g>)}
  </g>;
});

export function LiveAudienceTree({ topics, pending, selected, onSelect, ending }: {
  topics: Topic[]; pending: number; selected?: string; onSelect: (idea: LiveIdea) => void; ending: boolean;
}) {
  const buds = Math.min(36, Math.ceil(Math.sqrt(pending) * 1.6));
  return <>
    <svg className="ga-tree" viewBox="0 0 1000 700" preserveAspectRatio="none" aria-hidden>
      <Trunk />
      {crowns.map((_, slot) => {
        const topic = topics.find(t => t.slot === slot);
        return <Crown key={slot} slot={slot} count={Math.min(100,topic?.ideas.length ?? 0)}
          buds={Math.ceil((buds - slot) / 6)} fruit={Math.min(3,topic?.taken ?? 0)} />;
      })}
    </svg>
    {topics.map(({ title, ideas, slot }) => <button type="button" data-testid="live-branch" className="ga-label"
      data-slot={slot} key={title} data-group={title} aria-pressed={title === selected} disabled={ending}
      aria-label={`选读${title}，共 ${ideas.length} 条`} onClick={() => onSelect(ideas[0])}
      style={{ left: crowns[slot].x, top: crowns[slot].y, rotate: title === selected ? '0deg' : angles[slot] + 'deg' }}>
      <span>{title}</span><b>{ideas.length}</b>
    </button>)}
  </>;
}
