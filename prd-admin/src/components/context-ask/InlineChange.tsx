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

// 短值留在原句中。整段重写时，先让人能分别读通两句话，再用底色标出差异。
function ParagraphChange({ parts, long }: { parts: DiffSeg[]; long: boolean }) {
  return <span className="rewrite-compare" data-long={long || undefined} role="group" aria-label="改写前后对照">
    {(['del', 'add'] as const).map(side => <span className="rewrite-side" key={side} data-side={side}>
      <span className="rewrite-caption">{side === 'del' ? '原文' : '改后'}</span>
      <span className="rewrite-sentence" dir="auto">
        {parts.map((part, i) => part.type === 'eq' ? part.text : part.type !== side ? null :
          side === 'del' ? <del key={i}>{part.text}</del> : <ins key={i}>{part.text}</ins>)}
      </span>
    </span>)}
  </span>;
}

export function InlineChange({ parts }: { parts: DiffSeg[] }) {
  let groups = 0, removed = 0, added = 0, same = 0;
  for (let i = 0; i < parts.length; i++) {
    const { type, text } = parts[i];
    if (type === 'eq') { same += text.length; continue; }
    if (!i || parts[i - 1].type === 'eq') groups++;
    if (type === 'del') removed += text.length;
    else added += text.length;
  }
  if (groups >= 3 || removed + added >= 28 || (groups > 1 && removed + added >= 18))
    return <ParagraphChange parts={parts} long={same + Math.max(removed, added) > 82} />;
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
