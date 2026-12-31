import { useEffect, useState } from 'react';
import { MapSpinner } from '@/components/ui/VideoLoader';

/** 除非上游有可靠的预计时间，只展示真实阶段和已等待时间。 */
export function AiPending({ label = '正在回答' }: { label?: string }) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setElapsed(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return <span className="inline-flex items-center gap-1.5 text-xs text-token-secondary" role="status">
    <MapSpinner size={14} decorative />
    <span>{label}</span>
    {elapsed >= 2 && <span aria-hidden className="tabular-nums shrink-0">· 已等待 {elapsed} 秒</span>}
  </span>;
}
