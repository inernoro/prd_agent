import { useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { HandoffStrip } from './Handoff';
import { ReadAgain } from './ReadAgain';
import { useEmergenceHandoff } from './useHandoff';

/**
 * 视觉创作接手一张海报：还没画时把写好的要求放进输入框，由用户点发送，不自动开始。
 * 不是从涌现来的画布不渲染这一块；别人共享给你的画布读不到交代，也什么都不显示。
 */
export function PosterHandoff({ workId, asked, onDraft }: { workId: string; /** 已经开始画，收起来把地方让给过程和结果 */ asked: boolean; onDraft: (request: string) => void }) {
  const { handoff, error, gone, retry } = useEmergenceHandoff(workId);
  const [open, setOpen] = useState<boolean>();
  const filled = useRef(false), draft = useRef(onDraft);
  draft.current = onDraft;
  useEffect(() => {
    if (!handoff || filled.current || handoff.work.state !== 'draft') return;
    filled.current = true;
    draft.current(handoff.request);
  }, [handoff]);
  if (error && !gone) return <ReadAgain text={error} onRetry={retry} />;
  if (!handoff) return null;
  const shown = open ?? (handoff.work.state === 'draft' && !asked);
  return <section className="emw-poster-handoff" data-testid="poster-handoff" data-open={shown || undefined}>
    <button type="button" aria-expanded={shown} onClick={() => setOpen(!shown)}><span>{shown ? '带来的交代和材料' : `从涌现带入「${handoff.nodeTitle}」`}</span><ChevronDown size={14} aria-hidden /></button>
    {shown && <div><HandoffStrip handoff={handoff} /></div>}
  </section>;
}

/** 海报要竖版：在当前模型给的尺寸里找 2:3，没有就找最接近的竖版。都没有时不动 */
export function portraitSize(options: { size: string; aspectRatio?: string }[]): string | undefined {
  for (const ratio of ['2:3', '3:4', '4:5', '9:16']) {
    const found = options.find((o) => o.aspectRatio === ratio);
    if (found) return found.size;
  }
  return undefined;
}
