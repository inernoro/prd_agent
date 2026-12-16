import { useState } from 'react';
import { Pause } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { cancelDesignArtifactRun } from '@/services/real/webPages';
import type { QcRun } from './types';

/** 取消当前执行，不删除稿件。只有服务器确认停止后才能发起下一次制作。 */
export function PauseCreation({ run }: { run: QcRun }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'sending' | 'waiting'>('idle');
  const [error, setError] = useState('');
  if (!run.isOwner || (run.status !== 'running' && run.status !== 'queued')) return null;
  if (run.pausing || step === 'sending' || step === 'waiting') {
    return <p role="status" className="m-0 text-sm text-token-secondary">
      {step === 'sending' ? '正在请求暂停…' : '正在暂停，等待生成服务确认。稿件已保留。'}
    </p>;
  }
  if (!run.canPause) return null;
  const pause = async () => {
    setStep('sending');
    setError('');
    try {
      const result = await cancelDesignArtifactRun(run.id);
      if (result.success && (result.data.cancelRequested || result.data.status?.toLowerCase() === 'cancelled')) {
        setStep('waiting');
        return;
      }
      setError(result.success ? '暂停尚未确认，请核对任务进度。' : result.error.message);
    } catch {
      setError('暂时无法确认暂停结果，请刷新查看进度。');
    }
    setStep('idle');
  };
  return (
    <div className="space-y-2" data-qc="pause">
      {step === 'confirm' ? <>
        <p className="m-0 text-sm text-token-secondary">
          {run.status === 'queued' ? '暂停后会退出队列。继续时用原稿重新排队。'
            : '暂停会停止本次生成。继续时优先使用已保存的进度，没有进度时从原稿重新开始。'}
        </p>
        <div className="flex gap-2">
          <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => void pause()}>确认暂停</Button>
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setStep('idle')}>取消</Button>
        </div>
      </> : <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => setStep('confirm')}>
        <Pause size={14} aria-hidden />暂停创作
      </Button>}
      {error && <p className="m-0 text-sm text-token-secondary" role="alert">{error}</p>}
    </div>
  );
}
