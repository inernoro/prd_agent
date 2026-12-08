import { useState } from 'react';
import { ArrowRight, PencilLine, Star } from 'lucide-react';
import '../ask/askAnswerFooter.css';

/**
 * 每一轮做完后的下一步，照网页提问的回答尾巴：先评这一轮，再给三条可以接着改的方向。
 * 方向只填进输入框，不直接发：一次修改要跑一分多钟，用户看过、改两个字再发更有把握。
 */
export const EDIT_DIRECTIONS = [
  '把资料里还没写进页面的内容补成完整的章节，每节写满，不要只留标题。',
  '每个章节补上资料里的具体例子、数字或原话，让内容更扎实。',
  '把大段文字拆成小标题、要点和对比表格，方便快速扫读。',
  '首屏标题和导语改得更直接，一眼看出这页讲什么、对谁有用。',
  '结尾加一段下一步建议，读完知道该做什么。',
  '统一配色和字号层级，突出重点，整页更干净。',
  '检查手机上的排版：窄屏不挤、不溢出，表格能横向滑动。',
] as const;

function directionKey(text: string) {
  return text.trim().replace(/\s+/g, '').replace(/[。.！!？?]+$/u, '');
}

/** 没说过的方向里挑三条；每多做一轮换一批，同一轮刷新也不变 */
export function nextDirections(sent: ReadonlyArray<string | null | undefined>, round: number): string[] {
  const used = new Set(sent.filter((x): x is string => Boolean(x)).map(directionKey));
  const left = EDIT_DIRECTIONS.filter((x) => !used.has(directionKey(x)));
  if (left.length === 0) return [];
  const start = ((round % left.length) + left.length) % left.length;
  return [...left.slice(start), ...left.slice(0, start)].slice(0, 3);
}

export function EditRoundFooter({ rating, directions, blocked, onRate, onPick }: {
  rating?: number | null;
  directions: string[];
  blocked: boolean;
  onRate: (rating: number) => Promise<void>;
  onPick: (direction: string) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const rate = async (value: number) => {
    if (busy) return;
    setBusy(true); setError('');
    try { await onRate(value); }
    catch (e) { setError(e instanceof Error ? e.message : '评分没有保存，请重试。'); }
    finally { setBusy(false); }
  };

  return <section className="ask-answer-footer" aria-label="这一轮的评价与后续修改方向">
    <div className="ask-answer-rating" role="group" aria-label="评价这一轮修改">
      <span>{busy ? '正在保存…' : rating ? `已评 ${rating} 分` : '这一版改得怎么样？'}</span>
      <div>{[1, 2, 3, 4, 5].map((value) => <button type="button" key={value} aria-label={`评 ${value} 分`}
        aria-pressed={rating === value} disabled={busy} title={`${value} 分`}
        onClick={() => void rate(value)} className={value <= (rating ?? 0) ? 'is-rated' : ''}>
        <Star size={15} fill={value <= (rating ?? 0) ? 'currentColor' : 'none'} />
      </button>)}</div>
    </div>
    {error && <div className="ask-rating-error" role="alert">{error}</div>}
    {directions.length > 0 && <div className="ask-answer-next" aria-label="还可以改">
      <div className="ask-answer-next-label">还可以改（点一下填进输入框，看过再发）</div>
      {directions.map((direction) => <button key={direction} type="button" className="ask-answer-followup"
        onClick={() => onPick(direction)} disabled={blocked} title={direction}>
        <PencilLine size={13} aria-hidden="true" /><span>{direction}</span><ArrowRight size={13} aria-hidden="true" />
      </button>)}
    </div>}
  </section>;
}
