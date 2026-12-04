import { Check } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { MapSpinner } from '@/components/ui/VideoLoader';

/** 手机上从涌现来的演示：看一眼大纲就能确认。要改某一页，在输入框里说 */
export function EmergenceOutline({ pages, writing, busy, failed, onConfirm }: {
  /** 还在写的那几页是空的 */ pages: ({ title: string; bullets?: string[] } | undefined)[]; writing: boolean; busy: boolean; /** 上次没生成成 */ failed: boolean; onConfirm: () => void;
}) {
  const ready = pages.filter((page) => page !== undefined);
  return <section className="surface-inset rounded-xl p-4" aria-label="大纲" data-testid="emergence-outline">
    <h2 className="flex items-center gap-2 text-[15px] font-semibold text-token-primary">{writing ? <><MapSpinner size={14} />正在列大纲{ready.length > 0 && `，到第 ${ready.length} 页`}</> : `大纲列好了，${ready.length} 页`}</h2>
    {failed && !writing && <p role="alert" className="mt-1 text-[13px] text-token-secondary">上次没有做成，可以按这份大纲再来一次。</p>}
    {ready.length > 0 && <ol className="mt-3 grid gap-3">{ready.map((page, i) => <li key={i} className="grid grid-cols-[20px_minmax(0,1fr)] gap-2 text-[14px]">
      <span className="tabular-nums text-token-muted">{i + 1}</span><span className="text-token-primary">{page.title}{page.bullets?.[0] && <small className="mt-0.5 block truncate text-[12px] text-token-muted">{page.bullets[0]}</small>}</span></li>)}</ol>}
    {!writing && <Button variant="primary" className="mt-4 min-h-11 w-full" data-testid="emergence-outline-confirm" disabled={busy || !ready.length} onClick={onConfirm}><Check size={15} />{failed ? '重新生成' : '确认，生成 PPT'}</Button>}
  </section>;
}
