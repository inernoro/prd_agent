import { useState } from 'react';
import { ArrowUpRight, RefreshCw } from 'lucide-react';
import { Planet } from './Stars';
import type { EmergenceTreeSummary } from '@/services/contracts/emergence';

const ideas = [
  [['找同行的人', '如何让每个好点子，找到愿意同行的人？'], ['再扫一次', '顾客再次扫码，怎样让他找回已领的红包，又不会重复发放？'], ['教会新人', '我平时怎么判断一个需求值不值得做，能不能教给新同事？']],
  [['设计一场发布会', '如果发布会只有一张会动的图，怎样讲清我们的产品？'], ['少等一次', '客成提了缺陷，开发还在开会，哪些事可以先做起来？'], ['换个角度', '一个方案大家都赞成，怎样找出最容易被忽略的假设？']],
  [['做张海报', '把夏夜的第一阵风画成一张海报，你会怎么画？'], ['发现异常', '为什么监控看起来一切正常，客户却总是先发现问题？'], ['收集好点子', '怎样让门店每天遇到的小麻烦，变成下一版产品的灵感？']],
];

/** 只预填，点击之前不会覆盖输入，预览和填入都不发送请求。 */
export function HomeIdeas({ onPick, onPreview }: { onPick: (text: string) => void; onPreview: (text: string) => void }) {
  const [batch, setBatch] = useState(0);
  return <div className="emw-ideas" role="group" aria-label="试试这些想法" onPointerLeave={() => onPreview('')} onBlur={() => onPreview('')}>
    {ideas[batch].map(([title, question], index) =>
      <button type="button" key={title} data-testid="idea" aria-label={`填入问题，${question}`}
        onPointerEnter={() => onPreview(question)} onFocus={() => onPreview(question)}
        onClick={() => { onPreview(''); onPick(question); }}>
        <Planet index={(batch * 3 + [1, 0, 2][index]) % 8} size={21} />
        <span>{title}</span>
      </button>)}
    <button type="button" className="emw-ideas-next" title="换一组想法" aria-label="换一组想法"
      onPointerEnter={() => onPreview('')} onClick={() => setBatch((batch + 1) % ideas.length)}>
      <RefreshCw size={14} aria-hidden /><span>换一组</span>
    </button>
  </div>;
}

export type LastStop = { tree: string; node: string; depth: number; frame?: { x: number; y: number; zoom: number } };
const storageKey = (user: string) => 'emergence.stops.' + user;
/** 只记账号名下的树和方向标识，以及相对于可见画布的取景。不缓存用户说过的话。 */
export function stopsOf(user?: string): LastStop[] {
  if (!user) return [];
  try {
    const stored = localStorage.getItem(storageKey(user));
    const rows: LastStop[] = stored ? JSON.parse(stored) : [JSON.parse(sessionStorage.getItem('emergence.stop.' + user) ?? 'null')];
    if (!Array.isArray(rows)) return [];
    return rows.filter(r => r && typeof r.tree === 'string' && typeof r.node === 'string' && r.node &&
      Number.isInteger(r.depth) && r.depth > 0 && (!r.frame || [r.frame.zoom, r.frame.x, r.frame.y].every(Number.isFinite)
        && r.frame.zoom >= .1 && r.frame.zoom <= 2 && Math.abs(r.frame.x) <= 1 && Math.abs(r.frame.y) <= 1));
  } catch { return []; }
}
export function saveStop(user: string, stop: LastStop) {
  const list = stopsOf(user), prior = list.find(item => item.tree === stop.tree);
  const next = prior?.node === stop.node && !stop.frame ? prior : stop;
  if (next === list[0] && next.depth === stop.depth) return;
  try {
    localStorage.setItem(storageKey(user), JSON.stringify([{ ...next, depth: stop.depth }, ...list.filter(item => item.tree !== stop.tree)]));
  } catch { /* 禁用存储时仍能从历史打开 */ }
}
export function forgetStop(user: string | undefined, tree: string) {
  if (!user) return;
  try { localStorage.setItem(storageKey(user), JSON.stringify(stopsOf(user).filter(item => item.tree !== tree))); } catch { /* 存储不可用 */ }
}
export function lastStop(user: string | undefined, history: EmergenceTreeSummary[]) {
  for (const stop of stopsOf(user)) {
    const tree = history.find(item => item.id === stop.tree && item.directions);
    if (tree) return { ...stop, title: tree.title };
  }
}
export function ResumeStop({ stop, onOpen }: { stop: LastStop & { title: string }; onOpen: () => void }) {
  return <button type="button" className="emw-resume" data-testid="resume-stop" onClick={onOpen}>
    <span>接着上次</span><b>{stop.title}</b><span>第 {stop.depth} 层</span><ArrowUpRight size={15} aria-hidden />
  </button>;
}
