import { memo } from 'react';
import { leafPosition } from './LiveTree';

const wood = [
  'M442 674Q510 614 477 551C439 454 541 413 484 339Q534 386 501 458C474 526 559 589 550 674Z',
  'M493 528C460 392 200 483 118 322C201 466 422 370 501 499Z',
  'M489 452C530 349 764 460 895 262C775 474 560 371 493 488Z',
  'M359 429C243 361 351 247 119 186C353 244 254 350 395 432Z',
  'M306 350C257 200 367 118 235 64C381 126 270 217 318 357Z',
  'M639 398C734 336 638 204 868 153C645 212 776 353 655 401Z',
  'M704 263C723 184 640 118 734 58C651 123 738 190 710 269Z',
  'M490 414C522 310 376 276 453 128C390 280 537 297 501 447Z',
  'M461 317Q398 260 334 230Q413 263 458 303Z',
  'M485 360C514 248 665 279 589 83C676 286 530 248 489 380Z',
  'M597 250Q606 195 662 155Q602 211 600 265Z',
  'M286 301Q200 267 77 289Q181 259 280 295Z',
  'M759 370Q786 295 923 261Q799 294 773 365Z',
  'M477 542Q373 506 267 465Q397 500 481 525Z',
  'M500 567Q578 462 799 460Q601 472 517 580Z',
];

// 每片叶子沿着折痕有明暗两面。枝叶为固定舞台装饰，只有连着真实投稿的枝梢才会长出写字的纸签。
const shoots = [
  [96,287,-26,1], [267,466,12,.86], [140,194,17,.85], [202,408,8,1], [314,367,46,1.2],
  [276,237,-52,.86], [230,63,35,.73], [298,178,-58,.93], [332,229,30,.75],
  [445,138,-50,1], [425,222,10,.68], [394,267,-20,.85], [474,341,8,.89],
  [560,276,116,1.2], [589,88,-68,1], [659,158,-35,.94], [730,62,-35,.86], [697,183,18,.78],
  [852,156,168,.8], [903,267,166,.92], [774,369,153,1.1], [695,304,54,.88],
  [790,460,165,1.09], [603,490,106,.9], [466,500,28,.7], [796,212,175,.79],
];

export const LiveTreeArt = memo(function LiveTreeArt() {
  return <svg className="lv-botany" viewBox="0 0 1000 700" preserveAspectRatio="none" aria-hidden>
    <defs>
      <linearGradient id="lv-wood" x1="0%" x2="100%" y1="0%" y2="25%">
        <stop stopColor="var(--lv-amber)" /><stop offset=".6" stopColor="var(--lv-umber)" /><stop offset="1" stopColor="var(--lv-bark)" />
      </linearGradient>
      <g id="lv-sprig">
        <path d="M11 6Q-32-20-100 0" fill="none" stroke="currentColor" strokeWidth="1.4"/>
        <g fill="currentColor">
          <path d="M-25-6Q-68-54-87-44Q-75-20-25-6M-54-8Q-82 28-120 10Q-94-12-54-8M-69-8Q-98-35-136-15Q-113 5-69-8"/>
          <path d="M-15-4Q-37 36-72 31Q-62 1-15-4M-1 1Q-31-28-32-67Q-3-62-1 1"/>
        </g>
        <path fill="var(--lv-honey)" opacity=".56" d="M-25-6Q-68-54-87-44ZM-54-8Q-82 28-120 10ZM-69-8Q-98-35-136-15ZM-15-4Q-37 36-72 31ZM-1 1Q-31-28-32-67Z"/>
      </g>
    </defs>
    <ellipse cx="491" cy="666" rx="172" ry="12" fill="var(--lv-bark)" opacity=".12" />
    <g className="lv-wood">{wood.map(d => <path key={d} fill="url(#lv-wood)" d={d} />)}
      <path d="M468 647C541 575 454 532 497 442M519 648Q538 610 494 538" stroke="var(--lv-honey)" opacity=".75" strokeWidth="1.6" fill="none" />
    </g>
    {shoots.map(([x,y,a,s], i) => <g key={x} transform={`translate(${x} ${y}) rotate(${a}) scale(${s})`}>
      <use className="lv-leaves" href="#lv-sprig" style={{animationDelay: `-${i * .61}s`}} />
    </g>)}
  </svg>;
});

export function Stem({ slot }: {slot: number}) {
  const [x,y] = leafPosition(slot);
  const start = [[304,330],[701,302],[441,266],[235,414],[771,367],[497,414]][slot];
  const d = `M${start[0]} ${start[1]} Q${x + (slot % 2 ? 53 : -53)} ${y + 145} ${x} ${y}`;
  return <svg className="lv-stem" viewBox="0 0 1000 700" preserveAspectRatio="none" aria-hidden>
    <path pathLength="1" d={d} fill="none" stroke="currentColor" strokeWidth="4" />
  </svg>;
}
