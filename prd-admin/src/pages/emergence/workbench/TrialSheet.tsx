import { useState } from 'react';
import { Check, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { useSession, useWorkbench } from './store';

/** 试一次：把这条方向还靠不住的地方排成几问，去找人试，再把结果写回来。有问题的变成限制，一直带着 */
export function TrialSheet() {
  const session = useSession();
  const trying = useWorkbench((s) => s.trying);
  const { patch, markTrial, settleTrial } = useWorkbench.getState();
  const [settling, setSettling] = useState(false);
  const work = session.works.find((w) => w.id === trying);
  if (!work?.rows) return null;
  const { rows } = work, settled = Boolean(work.settledAt), left = rows.filter((r) => r.held == null).length, failed = rows.filter((r) => r.held === false).length;
  const direction = session.directions.find((d) => d.id === work.nodeId), close = () => patch({ trying: undefined });
  const settle = async () => {
    setSettling(true);
    const done = await settleTrial(work.id);
    setSettling(false);
    if (!done) return;
    close();
    toast.success('结果写回方向了', failed ? `${failed} 件有问题的成了限制，往下长和做作品都会避开` : direction?.title);
  };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) close(); }} title={`试一次「${work.title}」`} maxWidth={620} mobileHeight="full" content={
    <div className="emw-trial" data-testid="trial" data-left={left} data-done={settled || undefined}>
      <p>{settled ? '结果已经写回方向。方向后来改了，这里仍是当时试的那几件。' : '这几件事还靠不住。找真实的人试，试完一件写一件，写过的会留着。'}</p>
      <ol>{rows.map((r) => <li key={r.id} data-testid="trial-row" data-held={r.held ?? undefined}>
        <div><small>{r.from}</small><strong>{r.ask}</strong><p>{r.how}</p></div>
        <span role="group" aria-label={`${r.ask}，结果`}>
          <button type="button" data-testid="held" aria-pressed={r.held === true} disabled={settled} onClick={() => void markTrial(work.id, r.id, r.held === true ? null : true)}><Check size={15} aria-hidden />没问题</button>
          <button type="button" data-testid="failed" aria-pressed={r.held === false} disabled={settled} onClick={() => void markTrial(work.id, r.id, r.held === false ? null : false)}><X size={15} aria-hidden />有问题</button></span></li>)}</ol>
      <footer><span>{settled ? '有问题的已经成了限制，往下长和做作品都会避开' : left ? `还有 ${left} 件没写结果` : failed ? '有问题的会变成这条方向的限制' : '都没问题，写回去就算试过了'}</span>
        {settled ? <Button variant="secondary" size="sm" onClick={close}>回到画布</Button>
          : <Button variant="primary" size="sm" data-testid="trial-settle" disabled={left > 0 || settling} onClick={() => void settle()}>{settling && <MapSpinner size={14} />}写回方向</Button>}</footer>
    </div>} />;
}
