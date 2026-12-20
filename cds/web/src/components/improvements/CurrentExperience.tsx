import { useState } from 'react';
import { RefreshCw } from 'lucide-react';
import { historyBase, useOpsRead } from '../monitoring/useMonitoringData';
import { pageLabels, type OpsVisits, type OpsVisit } from '../../../../src/shared/ops-history';
import { Button } from '@/components/ui/button';

const operations: Array<[OpsVisit['route'], OpsVisit['origin']]> = [
  ['projects', 'navigation'], ['design', 'navigation'], ['branches', 'navigation'],
  ['branch-detail', 'action'], ['system-logs', 'action'],
];

function DailyVisits() {
  const [refresh, setRefresh] = useState(0);
  const data = useOpsRead<OpsVisits>(historyBase + 'visits?period=24h&source=browser', refresh, 60_000);
  const sha = (window as { __CDS_EVIDENCE_BUILD__?: string }).__CDS_EVIDENCE_BUILD__;
  const value = data?.value;
  const rows = value?.rows.filter(x => x.sha === sha) ?? [];
  return <div className="mt-3 space-y-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <span className="text-muted-foreground">
        {sha ? '当前页面版本 ' + sha.slice(0, 10) : '版本待确认'}
        {value && ' · 截至 ' + new Date(value.to).toLocaleString('zh-CN')}
      </span>
      <Button variant="outline" size="sm" onClick={() => setRefresh(x => x + 1)}><RefreshCw />重新读取</Button>
    </div>
    {data?.issue && <p role="alert">{data.issue}{value ? '。当前数据来自上次读取。' : ''}</p>}
    {!data && <p role="status">正在读取日常访问…</p>}
    {value && <>
      <p>只看最近 24 小时与当前版本一致的日常访问结束记录，不含自动化和诊断。每分钟更新，样本不足 100 次不显示分位数。</p>
      {(value.truncated || value.excluded > 0) && <p className="font-medium">
        {value.truncated && '已达到读取上限，较早记录可能不完整。'}{value.excluded > 0 && '已排除版本或时间等条件不符的记录 ' + value.excluded + ' 条。'}
      </p>}
      <ul className="divide-y">
        {operations.map(([route, origin]) => {
          const list = rows.filter(v => v.route === route && v.origin === origin);
          const ready = list.filter(v => v.phase === 'ready').map(v => v.ms).sort((a, b) => a - b);
          const errors = list.filter(v => v.phase === 'error').length;
          const abandoned = list.filter(v => v.phase === 'abandoned').length;
          return <li key={route} className="flex flex-wrap items-baseline justify-between gap-2 py-2 tabular-nums">
            <strong>{pageLabels[route]} · {origin === 'action' ? '点击' : '直达'}</strong>
            {list.length ? <>
              <span>就绪 {ready.length} · 错误 {errors} · 放弃 {abandoned} · 就绪超 5 秒 {ready.filter(x => x > 5000).length}</span>
              <span>{ready.length < 100 ? '小样本观察' : 'P95 ' + Math.round(ready[Math.ceil(ready.length * .95) - 1]) + ' 毫秒'}</span>
            </> : <span className="text-muted-foreground">暂无结束记录</span>}
          </li>;
        })}
      </ul>
      <p className="text-muted-foreground">未到达终点的访问可能不会上报。这里不做逐次配对，也不用于发布验收。</p>
    </>}
  </div>;
}

/** Keep the existing owner-only reader separate from summaries intentionally published to members. */
export function CurrentExperience() {
  const [open, setOpen] = useState(false);
  return <details className="cds-surface-raised cds-hairline my-3 rounded-lg p-4 text-sm"
    onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer font-semibold">日常访问 · 最近 24 小时
      <span className="ml-2 text-xs font-normal text-muted-foreground">仅所有者</span>
    </summary>
    {open && <DailyVisits />}
  </details>;
}
