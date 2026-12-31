import { lazy, Suspense, useState } from 'react';
import { ArrowUpRight, Radio } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { PerceptionView } from '../../../../../src/shared/perception-duty';
import { PerceptionDuty, usePerception } from '../PerceptionDuty';
import { initialSignalMode } from './SourcePicker';

const StartupBoard = lazy(() => import('./StartupBoard').then(m => ({ default: m.StartupBoard })));
const Board = lazy(() => import('./Board').then(m => ({ default: m.Board })));

export function HealingEntry({ source, reduced }: { source?: PerceptionView; reduced: boolean }) {
  const params = new URLSearchParams(window.location.search);
  const [open, setOpen] = useState(params.get('perception') === 'healing');
  const [mode, choose] = useState(() => initialSignalMode(params.get('mode')));
  const startup = mode === 'deployment';
  const { view, issue, reload } = usePerception(open, source, !startup);
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button className="mh-launch" type="button" onClick={() => choose(source?.admission?.starts ? 'deployment' : 'business')}><Radio size={16} />感知与自愈<ArrowUpRight size={15} /></button>
    </DialogTrigger>
    {open && <DialogContent frame className="mh-modal" onOpenAutoFocus={e => {
      if (e.target instanceof HTMLElement) { e.preventDefault(); e.target.focus({ preventScroll: true }); }
    }} style={{ width: '100vw', maxWidth: '100vw', height: '100dvh', maxHeight: '100dvh', borderRadius: 0 }}>
      <DialogTitle className="sr-only">感知系统与自愈系统</DialogTitle>
      <DialogDescription className="sr-only">按同一任务核对信号、处置动作和复测结果。</DialogDescription>
      <Suspense fallback={<span role="status">正在读取感知记录…</span>}>
        {startup ? <StartupBoard view={view} issue={issue} retry={reload} reduced={reduced} onMode={choose} />
          : <Board key={mode} view={view} issue={issue} retry={reload} reduced={reduced} mode={mode} onMode={choose}
          duty={item => <PerceptionDuty item={item} enabled={view?.canRespond} reload={reload} />} />}
      </Suspense>
    </DialogContent>}
  </Dialog>;
}
