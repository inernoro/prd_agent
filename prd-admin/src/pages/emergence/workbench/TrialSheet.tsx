import { useEffect, useRef, useState } from 'react';
import { Check, X } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { ResponsiveDialog } from '@/components/ui/ResponsiveDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import type { EmergenceTrialRow } from '@/services/contracts/emergence';
import { foundOf, isAnswer, isOpenRow, needsFinding } from './model';
import { useSession, useWorkbench } from './store';

/** 停下来这么久就存一次。关掉、离开输入框时马上存 */
const SAVE_MS = 700;

/** 这一件要带的一句话。后面的作品只看得到它，看不到上面那个问题 */
function Finding({ row, settled, onType, onSave }: { row: EmergenceTrialRow; settled: boolean; onType: (text: string) => void; onSave: (text: string) => void }) {
  const [text, setText] = useState(row.finding ?? '');
  const saved = useRef(text), now = useRef(text), save = useRef(onSave);
  now.current = text; save.current = onSave;
  const flush = useRef(() => { if (now.current.trim() !== saved.current.trim()) { saved.current = now.current; save.current(now.current.trim()); } });
  useEffect(() => { const timer = window.setTimeout(() => flush.current(), SAVE_MS); return () => window.clearTimeout(timer); }, [text]);
  useEffect(() => { const last = flush.current; return () => last(); }, []);
  const answer = isAnswer(row);
  return <label className="emw-finding"><span>{answer ? '答案是什么' : '试出来怎样'}</span>
    <input data-testid="finding" value={text} readOnly={settled} maxLength={120} placeholder={answer ? '一句话写完整，写回后成为一条要求' : '一句话写完整，写回后成为一条限制'}
      onChange={(e) => { setText(e.target.value); onType(e.target.value); }} onBlur={() => flush.current()} onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) e.currentTarget.blur(); }} /></label>;
}

/** 试一次：把这条方向还靠不住的地方排成几问，去找人试，再把结果写回来。有问题的变成限制，弄清了的变成要求，一直带着 */
export function TrialSheet() {
  const session = useSession();
  const trying = useWorkbench((s) => s.trying);
  const { patch, markTrial, settleTrial } = useWorkbench.getState();
  const [settling, setSettling] = useState(false);
  /* 正在写、还没存的。写回的按钮跟着它走，不用等存完 */
  const [typed, setTyped] = useState<Record<string, string>>({});
  useEffect(() => setTyped({}), [trying]);
  const work = session.works.find((w) => w.id === trying);
  if (!work?.rows) return null;
  const rows = work.rows.map((r) => ({ ...r, finding: typed[r.id] ?? r.finding })), settled = Boolean(work.settledAt);
  const left = rows.filter(isOpenRow).length, blank = rows.filter((r) => r.held == null).length, found = rows.filter(foundOf).length;
  const direction = session.directions.find((d) => d.id === work.nodeId), close = () => patch({ trying: undefined });
  const settle = async () => {
    setSettling(true);
    const done = await settleTrial(work.id);
    setSettling(false);
    if (!done) return;
    close();
    toast.success('结果写回方向了', found ? `${found} 句话留在方向上，往下长和做作品都会带着` : direction?.title);
  };
  return <ResponsiveDialog open onOpenChange={(open) => { if (!open) close(); }} title={`试一次「${work.title}」`} maxWidth={620} mobileHeight="full" content={
    <div className="emw-trial" data-testid="trial" data-left={left} data-done={settled || undefined}>
      <p>{settled ? '结果已经写回方向。方向后来改了，这里仍是当时试的那几件。' : '这几件事还靠不住。找真实的人试，试完一件写一件，写过的会留着。'}</p>
      <ol>{rows.map((r) => <li key={r.id} data-testid="trial-row" data-held={r.held ?? undefined}>
        <div><small>{r.from}</small><strong>{r.ask}</strong><p>{r.how}</p></div>
        <span role="group" aria-label={`${r.ask}，结果`}>
          <button type="button" data-testid="held" aria-pressed={r.held === true} disabled={settled} onClick={() => void markTrial(work.id, r.id, r.held === true ? null : true)}><Check size={15} aria-hidden />没问题</button>
          <button type="button" data-testid="failed" aria-pressed={r.held === false} disabled={settled} onClick={() => void markTrial(work.id, r.id, r.held === false ? null : false)}><X size={15} aria-hidden />有问题</button></span>
        {needsFinding(r) && (!settled || foundOf(r)) && <Finding key={String(r.held)} row={work.rows!.find((x) => x.id === r.id)!} settled={settled} onType={(text) => setTyped((t) => ({ ...t, [r.id]: text }))} onSave={(text) => void markTrial(work.id, r.id, r.held ?? null, text)} />}</li>)}</ol>
      <footer><span>{settled ? found ? '写下的几句话留在方向上，往下长和做作品都会带着' : '都没问题' : blank ? `还有 ${blank} 件没写结果` : left ? `还有 ${left} 件没写那一句话` : found ? '有问题的成为限制，弄清了的成为要求' : '都没问题，写回去就算试过了'}</span>
        {settled ? <Button variant="secondary" size="sm" onClick={close}>回到画布</Button>
          : <Button variant="primary" size="sm" data-testid="trial-settle" disabled={left > 0 || settling} onClick={() => void settle()}>{settling && <MapSpinner size={14} />}写回方向</Button>}</footer>
    </div>} />;
}
