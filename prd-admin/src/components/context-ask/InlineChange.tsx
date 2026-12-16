import type { DiffSeg } from '@/lib/lineDiff';
import { changeSummary } from './editSummary';
import './inlineChange.css';

/** 旧值和新值同在原句中。短值整体换行，长句可自然折行，不压缩另一侧的文字。 */
function ChangePair({ before, after }: { before: string; after: string }) {
  const both = before && after;
  const label = both ? `原文“${before}”，替换为“${after}”` : before ? `删除“${before}”` : `新增“${after}”`;
  return <span className="micro-change" role="group" aria-label={label} dir="ltr">
    {before && <del dir="auto">{before}</del>}
    {both && <span className="micro-arrow" aria-hidden="true"> → </span>}
    {after && <ins dir="auto">{after}</ins>}
  </span>;
}

export function InlineChange({ parts }: { parts: DiffSeg[] }) {
  return <>{parts.map((part, i) => {
    if (part.type === 'eq') return part.text;
    const next = parts[i + 1];
    if (part.type === 'add' && parts[i - 1]?.type === 'del') return null;
    return part.type === 'del'
      ? <ChangePair key={i} before={part.text} after={next?.type === 'add' ? next.text : ''} />
      : <ChangePair key={i} before="" after={part.text} />;
  })}</>;
}

/** 只反转本次操作的方向，撤回栈中始终存原始差异。 */
export function ChangeSummary({ parts, undone }: { parts: DiffSeg[]; undone: boolean }) {
  const { context, from, to, tail } = changeSummary(parts, undone);
  return <>{context && context + ' '}<ChangePair key={JSON.stringify([from, to])} before={from} after={to} />{tail && ' ' + tail}</>;
}
