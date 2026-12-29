import { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { Loader2 } from 'lucide-react';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { Button } from '@/components/ui/button';
import { apiRequest, ApiError } from '@/lib/api';
import { coolingRule, coolingConditions, coolingSeconds, memoryScheduling, type SchedulerReading } from '@/lib/schedulerPolicy';

export function CoolPolicyEditorModal({ onClose }: { onClose: () => void }): JSX.Element {
  const [minutes, setMinutes] = useState('');
  const [enabled, setEnabled] = useState(false);
  const [dynamic, setDynamic] = useState(false);
  const [exactSeconds, setExactSeconds] = useState<number>();
  const [phase, setPhase] = useState<'loading' | 'ready' | 'saving' | 'saved' | 'error'>('loading');
  const [message, setMessage] = useState('');
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    const controller = new AbortController();
    apiRequest<SchedulerReading>('/api/scheduler/state?view=display', { signal:controller.signal })
      .then((snap) => {
        if (controller.signal.aborted) return;
        const current = coolingRule(snap);
        setDynamic(memoryScheduling(snap));
        setMinutes(current.minutes);
        setExactSeconds(current.exactSeconds);
        setEnabled(current.enabled);
        setPhase('ready');
      })
      .catch((err) => {
        if (controller.signal.aborted) return;
        setMessage(err instanceof ApiError ? err.message : String(err));
        setPhase('error');
      });
    return () => controller.abort();
  }, []);
  useEffect(() => {
    if (phase !== 'saved') return;
    const timer = window.setTimeout(onClose, 1200);
    return () => window.clearTimeout(timer);
  }, [phase, onClose]);
  const save = async (): Promise<void> => {
    if (phase !== 'ready') return;
    let seconds:number;
    try { seconds = coolingSeconds(minutes, exactSeconds); }
    catch (err) { setMessage(err instanceof Error ? err.message : String(err)); return; }
    setPhase('saving');
    setMessage('');
    try {
      const result = await apiRequest<SchedulerReading>('/api/scheduler/config', { method: 'PUT', body: { enabled, idleTTLSeconds: seconds } });
      if (coolingRule(result).enabled !== enabled || result.config?.idleTTLSeconds !== seconds) throw new Error('回执与本次修改不一致');
      setMessage('已保存，下一轮调度使用新规则');
      setPhase('saved');
    } catch (err) {
      const rejected = err instanceof ApiError && err.status >= 400 && err.status < 500 && err.status !== 408;
      setMessage(rejected ? err.message : '保存结果未确认，请关闭后重新读取。');
      setPhase(rejected ? 'ready' : 'error');
    }
  };
  return createPortal(
    <div className="fixed inset-0 z-[300] flex items-center justify-center bg-[hsl(var(--scrim)/0.5)] p-4" onClick={onClose}>
      <div role="dialog" aria-modal="true" aria-label="设置降温条件" className="w-full max-w-sm rounded-xl border border-[hsl(var(--hairline))] bg-background p-4 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="mb-1 text-sm font-semibold">设置降温条件</div>
        <p className="mb-3 text-xs text-muted-foreground">
          适用于全部项目。休眠保留分支，过期删除另有规则。
        </p>
        {phase === 'loading' ? <ContentLoading label="读取降温配置" variant="rows" /> : phase === 'error' ? null : (
          <fieldset disabled={phase !== 'ready'}>
            <p className="mb-3 text-xs text-muted-foreground">{coolingConditions(dynamic)}唤醒成功后重新计算空闲时间。</p>
            <div className="flex items-center gap-2">
              <label className="text-xs text-muted-foreground" htmlFor="cool-idle-minutes">常规空闲门槛</label>
              <input
                id="cool-idle-minutes"
                className="h-9 w-24 rounded-md border border-input bg-background px-3 font-mono text-sm outline-none focus:ring-2 focus:ring-ring"
                value={minutes}
                inputMode="decimal"
                onChange={(e) => setMinutes(e.target.value)}
              />
              <span className="text-xs text-muted-foreground">分钟</span>
            </div>
            {exactSeconds !== undefined && <p className="mt-2 text-xs text-muted-foreground">当前 {exactSeconds} 秒，保持原值或改为整分钟。</p>}
            <label className="mt-3 flex items-center gap-2 text-xs text-muted-foreground">
              <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              启用调度器自动休眠
            </label>
          </fieldset>
        )}
        {message ? <div role={phase === 'saved' ? 'status' : 'alert'} className={`mt-3 text-xs ${message.startsWith('已保存') ? 'text-ok' : 'text-destructive'}`}>{message}</div> : null}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" size="sm" variant="outline" onClick={onClose}>取消</Button>
          <Button type="button" size="sm" disabled={phase !== 'ready'} onClick={() => void save()}>
            {phase === 'saving' ? <Loader2 className="animate-spin" /> : null}
            保存并生效
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
