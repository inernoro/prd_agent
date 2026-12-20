import { useEffect, useRef, useState } from 'react';
import { Download, Upload } from 'lucide-react';
import { apiRequest, ApiError } from '@/lib/api';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from '@/components/ui/dialog';
import {
  assessImprovement, attempts, improvementChanges, improvementMetrics, improvementPageSize, improvementScenarios,
  improvementSources, improvementVerdicts, isTotalMetric, readImprovement,
  type ImprovementInput, type ImprovementReceipt, type ImprovementScenario,
} from '../../../../src/shared/improvements';

const maxEntries = improvementPageSize;
const invalid = '文件格式或统计不符合要求。请对照模板，移除所有未知字段，核对时间窗、样本数、分位数和 SHA-256。';

export function parseMeasurements(text: string): ImprovementInput[] | null {
  let json: unknown;
  try { json = JSON.parse(text); } catch { return null; }
  const rows = Array.isArray(json) ? json : [json];
  if (!rows.length || rows.length > maxEntries) return null;
  const result: ImprovementInput[] = [];
  for (const item of rows) {
    const input = readImprovement(item);
    if (!input) return null;
    result.push(input);
  }
  return result;
}

export async function confirmMeasurement(input: ImprovementInput, response: ImprovementReceipt) {
  if (!response?.record || typeof response.reused !== 'boolean') return false;
  const { publishedAt, revision, digest, ...body } = response.record;
  const canonical = readImprovement(body, publishedAt);
  const expected = JSON.stringify(input);
  if (!Number.isSafeInteger(revision) || revision < 1 || !Number.isSafeInteger(publishedAt)
    || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest) || JSON.stringify(canonical) !== expected) return false;
  // Web Crypto is available on the primary and other secure origins.
  if (!globalThis.crypto?.subtle) return true;
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(expected));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('') === digest;
}

function downloadTemplate(scenario: ImprovementScenario) {
  const { sources, metrics } = improvementScenarios[scenario];
  const source = sources[0];
  // Leave required values empty. A template can never be mistaken for an observation.
  const sample = {
    source, from: null, to: null, release: null, evidence: null, script: null, profile: null, cards: null,
    completed: null, failed: 0, timedOut: 0, abandoned: 0, hidden: 0, missingStart: 0, pending: 0,
    stopped: false, httpErrors: source === 'chromium' ? 0 : null,
    measures: metrics.map(metric => {
      const unit = improvementMetrics[metric][1];
      return { metric, n: null, ...(isTotalMetric(metric) ? { value: null }
        : { p50: null, p95: null, ...(unit === 'ms' ? { over5s: null } : {}) }) };
    }),
  };
  const json = JSON.stringify({ schema: 1, scenario, change: 'check', before: sample, after: sample }, null, 2);
  const url = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = 'cds-' + scenario + '-template.json';
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type Props = { onSaved: () => void; onDenied: () => void };
export function PublishMeasurements({ onSaved, onDenied }: Props) {
  const [open, setOpen] = useState(false);
  const [scenario, setScenario] = useState<ImprovementScenario>('design');
  const [rows, setRows] = useState<ImprovementInput[]>([]);
  const [issue, setIssue] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController>();
  const reading = useRef(0);
  useEffect(() => () => { ++reading.current; request.current?.abort(); }, []);

  function toggle(next: boolean) {
    if (request.current) return;
    ++reading.current;
    setOpen(next);
    setRows([]);
    setIssue('');
    setStatus('');
  }

  async function preview(file?: File) {
    const id = ++reading.current;
    setIssue('');
    setRows([]);
    setStatus('');
    if (!file) return;
    if (file.size > 128 * 1024) { setIssue('文件超过 128 KB，请拆分后再选。'); return; }
    const text = await file.text().catch(() => '');
    if (id !== reading.current) return;
    const input = parseMeasurements(text);
    if (input) setRows(input);
    else setIssue(invalid);
  }

  async function publish() {
    if (!rows.length || request.current) return;
    setBusy(true);
    setIssue('');
    const stop = request.current = new AbortController();
    let confirmed = 0;
    let reused = 0;
    try {
      for (const row of rows) {
        setStatus('正在发布 ' + (confirmed + 1) + ' / ' + rows.length);
        const timer = window.setTimeout(() => stop.abort(), 20_000);
        try {
          const response = await apiRequest<ImprovementReceipt>('/api/improvements', {
            method: 'POST', body: row, signal: stop.signal, retryTransient: false,
          });
          if (!await confirmMeasurement(row, response) || stop.signal.aborted || request.current !== stop) throw Error('unknown');
          if (response.reused) ++reused;
          ++confirmed;
        } finally { window.clearTimeout(timer); }
      }
      setRows([]);
      setStatus('已确认 ' + confirmed + ' 条，其中新增 ' + (confirmed - reused) + ' 条，重复 ' + reused + ' 条。');
    } catch (err) {
      if (err instanceof ApiError && (err.status === 401 || err.status === 403)) { onDenied(); return; }
      setRows(prev => prev.slice(confirmed));
      setStatus('已确认 ' + confirmed + ' 条。');
      setIssue('后续记录未确认。请核对历史后再提交剩余记录，相同输入不会重复写入。');
    } finally {
      if (request.current === stop) {
        request.current = undefined;
        setBusy(false);
        onSaved();
      }
    }
  }

  return <>
    <Button variant="outline" size="sm" onClick={() => toggle(true)}><Upload />发布测量</Button>
    <Dialog open={open} onOpenChange={toggle}>
      <DialogContent className="max-h-[88dvh] overflow-y-auto sm:max-w-2xl">
        <DialogTitle>发布测量结果</DialogTitle>
        <DialogDescription>所有已登录且有权访问控制台的成员都能看到已发布的汇总。记录写入后保留历史，只能追加新测量。</DialogDescription>
        <div className="space-y-3 text-sm">
          <div className="flex flex-wrap items-center gap-2">
            <select value={scenario} disabled={busy} onChange={e => setScenario(e.target.value as ImprovementScenario)}
              className="max-w-full rounded-md border bg-background px-2 py-1.5" aria-label="选择测量模板">
              {Object.entries(improvementScenarios).map(([id, s]) => <option key={id} value={id}>{s.title}</option>)}
            </select>
            <Button variant="outline" size="sm" onClick={() => downloadTemplate(scenario)}><Download />下载模板</Button>
          </div>
          <details className="space-y-2 rounded-lg border p-3 text-muted-foreground">
            <summary className="cursor-pointer font-medium text-foreground">填写和核对方法</summary>
            <p>一次导入一个对象或最多 {maxEntries} 条记录的数组。没有基线可删去 before。from、to 用 UTC 时间戳毫秒，含起点不含终点。release 填 40 位构建提交，跨版本填 null。cards 填页面卡片数，无固定数量填 null。</p>
            <p>evidence、script、profile 分别是原始证据、采集脚本和固定条件的 SHA-256。请保留原件。系统校验结构和数字关系，无法独立确认原始证据。相同条件需包括设备、协议、操作、数据量和缓存状态。</p>
            <p>completed、failed、timedOut、abandoned、hidden、missingStart、pending 分别为完成、失败、超时、放弃、隐藏、缺开始和未结，互不重复。stopped 表示提前停止，httpErrors 为请求错误总数。</p>
            <p>n 为有效样本数。计时用毫秒，over5s 为超过 5 秒的次数。达到 100 次时填最近秩 P50 与 P95。少于 100 次删去 p50 和 p95，单次观测用 value。次数和图片总传输量用 value 填整批总数。每 KiB 为 1024 字节。</p>
            <p>来源可选 {improvementScenarios[scenario].sources.map(s => improvementSources[s] + ' ' + s).join('、')}。变更类型 change 可用 check 表示复测，baseline 表示基线。</p>
          </details>
          <label className="block space-y-1 font-medium">
            <span>选择汇总 JSON，先在本机核对</span>
            <input type="file" disabled={busy} className="block w-full min-w-0 max-w-full rounded-lg border p-3 text-sm"
              accept=".json,application/json" onChange={e => { void preview(e.target.files?.[0]); e.target.value = ''; }} />
          </label>
          {rows.length > 0 && <ol className="space-y-2">
            {rows.map((row, i) => {
              const check = assessImprovement(row);
              return <li key={i} className="rounded-lg border p-3" data-measure-preview>
                <p className="font-semibold">{improvementScenarios[row.scenario].title} · {improvementVerdicts[check.verdict]}</p>
                <p>{improvementChanges[row.change]} · {improvementSources[row.after.source]} · {attempts(row.after)} 次</p>
                <p className="text-muted-foreground">{check.reason}</p>
                <details className="mt-2"><summary className="cursor-pointer">查看将要发布的字段</summary>
                  <pre className="whitespace-pre-wrap break-all text-xs">{JSON.stringify(row, null, 2)}</pre>
                </details>
              </li>;
            })}
          </ol>}
          {issue && <p role="alert" className="text-destructive">{issue}</p>}
          <p role="status" aria-live="polite">{status}</p>
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={() => toggle(false)}>关闭</Button>
          {rows.length > 0 && <Button disabled={busy} onClick={() => void publish()}>确认发布 {rows.length} 条</Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}
