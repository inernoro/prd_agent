import { lazy, Suspense, useState } from 'react';
import { ArrowUpRight, Radio } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { PerceptionView } from '../../../../../src/shared/perception-duty';
import { PerceptionDuty, usePerception } from '../PerceptionDuty';

const StartupBoard = lazy(() => import('./StartupBoard').then(m => ({ default: m.StartupBoard })));
const Board = lazy(() => import('./Board').then(m => ({ default: m.Board })));

export function HealingEntry({ source, reduced }: { source?: PerceptionView; reduced: boolean }) {
  const params = new URLSearchParams(window.location.search);
  const [open, setOpen] = useState(params.get('perception') === 'healing');
  const [demo, setDemo] = useState(params.get('mode') === 'exercise');
  const [probe, setProbe] = useState(params.get('mode') === 'probe');
  const initial = params.get('mode');
  const [startup, setStartup] = useState(initial === 'memory' || initial === 'deployment' || initial === 'queue' ? initial : '');
  const { view, issue, reload } = usePerception(open && (startup ? startup === 'deployment' : !demo), source, !startup);
  const choose = (mode: string) => { setStartup(mode === 'business' ? '' : mode); setDemo(false); setProbe(false); };
  return <Dialog open={open} onOpenChange={setOpen}>
    <DialogTrigger asChild>
      <button className="mh-launch" type="button" onClick={() => choose(source?.admission?.starts ? 'deployment' : 'business')}><Radio size={16} />感知与自愈<ArrowUpRight size={15} /></button>
    </DialogTrigger>
    {open && <DialogContent frame className="mh-modal" onOpenAutoFocus={e => {
      if (e.target instanceof HTMLElement) { e.preventDefault(); e.target.focus({ preventScroll: true }); }
    }} style={{ width: '100vw', maxWidth: '100vw', height: '100dvh', maxHeight: '100dvh', borderRadius: 0 }}>
      <DialogTitle className="sr-only">感知系统与自愈系统</DialogTitle>
      <DialogDescription className="sr-only">按同一任务核对信号、处置动作和复测结果。隔离演练不会改变线上服务。</DialogDescription>
      <Suspense fallback={<span role="status">正在读取感知记录…</span>}>
        {startup ? <StartupBoard key={startup} view={view} issue={issue} retry={reload} reduced={reduced}
          replay={startup !== 'deployment'} measured={startup === 'queue'} onMode={choose} /> : <Board onStartup={choose} key={demo ? 'exercise' : 'mounted'} view={view} issue={issue} retry={reload} reduced={reduced} demo={demo} initialProbe={probe}
          onMode={(exercise, probe) => { setDemo(exercise); setProbe(probe); }}
          duty={item => <PerceptionDuty item={item} enabled={view?.canRespond} reload={reload} />} />}
      </Suspense>
    </DialogContent>}
  </Dialog>;
}
