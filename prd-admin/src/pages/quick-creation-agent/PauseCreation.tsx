import { useState } from 'react';
import { Check, Pause, Play } from 'lucide-react';
import { Button } from '@/components/design/Button';
import { cancelDesignArtifactRun } from '@/services/real/webPages';
import type { QcRun } from './types';

const warning = 'm-0 text-sm text-[color:var(--semantic-warning-text)]';

export function PauseCreation({ run, onPending }: { run: QcRun; onPending?: (pending: boolean) => void }) {
  const [step, setStep] = useState<'idle' | 'confirm' | 'sending' | 'waiting'>('idle');
  const [error, setError] = useState('');
  if (!run.isOwner || (run.status !== 'running' && run.status !== 'queued')) return null;
  const queued = run.status === 'queued';
  if (run.pausing || step === 'sending' || step === 'waiting') {
    return <p role="status" className="m-0 text-sm text-token-secondary">
      {queued ? '正在退出排队，稿件和要求会保留。' : '正在暂停，等待这一步结束。已保存的进度会保留。'}
    </p>;
  }
  if (!run.canPause) return null;
  const pause = async () => {
    setStep('sending');
    onPending?.(true);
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
    onPending?.(false);
    setStep('idle');
  };
  return (
    <div className="space-y-2" data-qc="pause">
      {step === 'confirm' ? <>
        <p className="m-0 text-sm text-token-secondary">
          {queued ? '退出后把位置让给下一位。稿件和要求会保留，继续时重新排队。'
            : '暂停后保留稿件和已保存的进度。' + (run.kind === 'web' ? '继续时会用原稿重新制作网页。' : '没有保存进度时，继续会从原稿开始。')}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="secondary" className="max-md:min-h-11" onClick={() => void pause()}>{queued ? '确认退出排队' : '确认暂停'}</Button>
          <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => setStep('idle')}>取消</Button>
        </div>
      </> : <div className="flex flex-wrap items-center justify-between gap-x-2">
        <p className="m-0 flex items-center gap-1.5 text-[12.5px] text-token-secondary" data-qc="saved-notice">
          <Check size={13} className="shrink-0 text-[color:var(--accent-fg-success)]" aria-hidden />
          已保存，可离开后在「我的作品」查看
        </p>
        <Button size="sm" variant="ghost" className="max-md:min-h-11" onClick={() => { setError(''); setStep('confirm'); }}>
          <Pause size={14} aria-hidden />{queued ? '退出排队' : '暂停'}
        </Button>
      </div>}
      {error && <p role="alert" className={warning}>{error}</p>}
    </div>
  );
}

type RecoveryProps = { run: QcRun; busy: boolean; error?: string; onRefresh: () => void };

export function ContinuedFilm({ result, onOpen, onRevise }: {
  result: NonNullable<QcRun['continuation']>;
  onOpen: (id: string) => void;
  onRevise: () => void;
}) {
  const trial = result.status === 'trial-ready';
  return (
    <section className="space-y-2 text-token-primary" data-qc="continued-film">
      <strong className="text-lg">{trial ? '已有试看' : '已有成片'}</strong>
      <p className="m-0 text-sm leading-5">{trial ? '可以直接查看试看，确认后再制作剩余内容。' : '这份原稿已经生成了影片，可以直接播放、编辑或下载。'}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="primary" size="sm" className="max-lg:min-h-11" data-qc="open-continuation" onClick={() => onOpen(result.id)}>
          <Play size={14} aria-hidden />{trial ? '查看试看' : '查看成片'}
        </Button>
        <Button type="button" variant="ghost" size="sm" className="max-lg:min-h-11" data-qc="revise-original" onClick={onRevise}>用原稿新建</Button>
      </div>
    </section>
  );
}

export function PausedCreation({ mobileActions, ...props }: RecoveryProps & { mobileActions?: boolean }) {
  const { run } = props;
  const pause = run.pause;
  const resume = run.failure?.actions.includes('resume');
  const done = run.failure?.completedScenes;
  const waiting = run.scenes?.find(scene => scene.status === 'waiting');
  const at = pause?.at ?? run.updatedAt;
  return (
    <section className="space-y-2 text-token-primary" data-qc="paused">
      <div className="flex items-baseline gap-2">
        <strong className="text-lg">已暂停</strong>
        {at && <time className="text-xs tabular-nums text-token-secondary" dateTime={at}>{new Date(at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })}</time>}
      </div>
      <p className="m-0 text-sm leading-5" role="status">
        {pause?.progressUnknown ? '暂时查不到已保存的进度。请重新检查，或选择从头制作。'
          : resume ? <>{done != null && done > 0 && <>已完成 {done}{pause?.total ? ' / ' + pause.total : ''} 幕{run.scenes?.[0]?.index === 1 ? '（含片头）' : ''}。</>}
            {waiting ? '接下来制作' + waiting.title + '。' : '继续时会沿用已保存的进度。'}</>
          : pause?.from === 'queued' ? '已退出排队，原稿和要求已保留。重新排队后会按新的位置等待。'
          : run.kind === 'video' && pause?.from === 'running' ? '没有可续做的进度。原稿和要求已保留，可以重新生成。'
          : '继续时会用原稿和要求重新制作。'}
      </p>
      {resume && <p className="m-0 text-xs leading-5 text-token-secondary">
        {pause?.progressExpiresAt ? <>请在 <time dateTime={pause.progressExpiresAt}>{new Date(pause.progressExpiresAt).toLocaleString('zh-CN', {
          month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false,
        })}</time> 前继续，之后可用原稿重新生成。</> : '原稿和要求已保留，已完成的画面和配音不会重做。'}
      </p>}
      {!mobileActions && <PauseActions {...props} />}
    </section>
  );
}

export function PauseActions({ run, busy, error, onRefresh }: RecoveryProps) {
  const [restart, setRestart] = useState(false);
  const resume = run.failure?.actions.includes('resume');
  const requeue = run.failure?.actions.includes('requeue');
  const pause = run.pause;
  const form = 'qc-notes-' + run.id;
  return (
    <>
      {run.isOwner && (resume || requeue) && <div className="flex flex-wrap items-center gap-2" data-qc="pause-actions">
        {restart ? <>
          <span className="w-full text-sm">新任务会从头制作，不沿用已完成的进度。原任务仍会保留。</span>
          {/* 确认键与打开确认的按钮分开挂载，避免浏览器在同一次点击中提交表单。 */}
          <Button key="confirm-restart" type="submit" form={form} name="action" value="requeue" size="sm" className="max-md:min-h-11" disabled={busy}>确认从头做</Button>
          <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={busy} key="cancel-restart" onClick={() => setRestart(false)}>取消</Button>
        </> : <>
          {pause?.progressUnknown ? <Button size="sm" disabled={busy} className="max-md:min-h-11" onClick={onRefresh}>重新检查进度</Button> :
            <Button type="submit" form={form} name="action" value={resume ? 'resume' : 'requeue'} variant="primary" size="sm" className="max-md:min-h-11" disabled={busy}>
              <Play size={14} aria-hidden />{pause?.from === 'queued' ? '重新排队' : !resume && run.kind === 'video' && pause?.from === 'running' ? '用原稿重新生成' : '继续'}
            </Button>}
          {(resume || pause?.progressUnknown) && requeue && <Button variant="ghost" size="sm" className="max-md:min-h-11" disabled={busy} key="ask-restart" onClick={() => setRestart(true)}>从头重新做</Button>}
        </>}
      </div>}
      {error && <p role="alert" className={warning}>{error}</p>}
    </>
  );
}
