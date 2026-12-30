import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { ApiError, apiRequest } from '@/lib/api';

type Row = { identity: string; reason: string; created?: string; aliases?: string[]; digests?: string[]; sizeBytesEstimate?: number; projectVersionCount?: number };
type Lookup = { source: string; identity?: string; reason: string };
type History = { offset: number; total: number; lookups: Lookup[] };
type Preview = { projectId: string; items: Row[]; history?: History };
type Result = { status: 'saving' | 'registered' | 'changed' | 'unconfirmed' | 'skipped'; auditId?: string; requestId?: string };
type Project = { id: string; name: string };
const endpoint = '/api/janitor/tasks/images';
const review = 'legacy-image-ownership-needs-review';
const labels: Record<Result['status'], string> = {
  saving: '正在核对身份和仓库', registered: '已登记', changed: '预检后有变化，未登记',
  unconfirmed: '结果未确认，请查审计再预检', skipped: '未提交',
};
const field = 'min-h-11 min-w-0 w-full rounded-md bg-muted px-3 py-2 text-foreground';
const eligible = (row: Row) => idPattern.test(row.identity) && row.reason === review && row.created && Array.isArray(row.aliases) && row.digests?.length;
const idPattern = /^sha256:[a-f0-9]{64}$/;

const timeoutMs = { owners: 15_000, preview: 35_000, save: 110_000 } as const;
type Pending = { stage: keyof typeof timeoutMs; label: string; startedAt: number };

// 只有这一行每秒更新。预检是一次批量请求，后端回包前没有单项进度。
function ReviewWait({ stage, label, startedAt }: Pending) {
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    const tick = () => setElapsed(Math.floor((performance.now() - startedAt) / 1000));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  const limit = timeoutMs[stage] / 1000;
  return <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm">
    <span role="status" className="inline-flex items-center gap-2">
      <span aria-hidden="true" className="size-3 shrink-0 rounded-full border-2 border-current border-t-transparent motion-safe:animate-spin" />
      {label}
    </span>
    <span role="timer" className="text-xs tabular-nums text-muted-foreground">
      已等 {elapsed} 秒 · {stage === 'save' ? '本项' : '本次'}等待上限 {limit} 秒
      {elapsed < limit ? '，最多再等 ' + (limit - elapsed) + ' 秒' : '，正在结束等待'}
    </span>
  </div>;
}

function exportReview(preview: Preview, at: string, results: Record<string, Result>) {
  const data = { projectId: preview.projectId, history: preview.history, previewedAt: at, exportedAt: new Date().toISOString(),
    items: preview.items.map(({ identity, reason, created, aliases, digests, sizeBytesEstimate, projectVersionCount }) =>
      ({ identity, reason, created, aliases, digests, sizeBytesEstimate, projectVersionCount, result: results[identity] || { status: 'not-submitted' } })) };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const link = document.createElement('a');
  link.href = URL.createObjectURL(blob);
  link.download = 'cds-image-review-' + preview.projectId + '.json';
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

export function ImageAdoptionReview({ onClose, reasons, suggestions, bytes }: {
  onClose: () => void; reasons: Record<string, string>; suggestions: string[]; bytes: (n?: number) => string;
}) {
  const [projects, setProjects] = useState<Project[]>();
  const [projectId, setProject] = useState('');
  const [input, setInput] = useState('');
  const [preview, setPreview] = useState<(Preview & { at: string }) | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [evidence, setEvidence] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [pending, setPending] = useState<Pending | null>(null);
  const busy = pending?.stage;
  const [error, setError] = useState('');
  const active = useRef<AbortController | null>(null);
  const stop = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setPending({ stage: 'owners', label: '正在读取可选项目', startedAt: performance.now() });
    const timer = setTimeout(() => controller.abort(), timeoutMs.owners);
    let disposed = false;
    void apiRequest<{ projects: Project[] }>(endpoint + '/owners', { signal: controller.signal })
      .then(response => { if (!disposed) setProjects(response.projects); })
      .catch(() => { if (!disposed) setError('无法读取项目，请返回后重试。'); })
      .finally(() => { clearTimeout(timer); if (!disposed) setPending(null); });
    return () => {
      disposed = true; clearTimeout(timer); controller.abort();
      stop.current = true; active.current?.abort(); active.current = null;
    };
  }, []);

  const identities = input.trim().split(/[\s,，]+/).filter(Boolean);
  const valid = identities.length > 0 && identities.length <= 8 && identities.every(id => idPattern.test(id))
    && new Set(identities).size === identities.length;
  const submitted = Object.keys(results).length > 0;
  function reset() {
    setPreview(null); setResults({}); setConfirmed(false); setSelected([]); setEvidence(''); setError('');
  }
  const history = preview?.history;
  const end = history ? history.offset + history.lookups.length : 0;
  const unresolved = history?.lookups.filter(item => !item.identity) ?? [];
  async function inspect(historyOffset?: number) {
    if (active.current || !projectId || (historyOffset === undefined && !valid)) return;
    const request = active.current = new AbortController();
    const timer = setTimeout(() => request.abort(), timeoutMs.preview);
    reset();
    const batch = historyOffset === undefined ? '本批 ' + identities.length + ' 项'
      : '第 ' + (1 + historyOffset / 8) + ' 批 · 最多 8 个来源';
    setPending({ stage: 'preview', label: '只读预检 · ' + batch, startedAt: performance.now() });
    try {
      const data = await apiRequest<Preview>(endpoint + '/adopt/preview', {
        method: 'POST', retryTransient: false, signal: request.signal, body: historyOffset === undefined ? { projectId, identities } : { projectId, historyOffset },
      });
      if (active.current !== request) return;
      if (data.projectId !== projectId || !Array.isArray(data.items) || data.items.length > 8
        || data.items.some(row => !row?.reason || !idPattern.test(row.identity))
        || new Set(data.items.map(row => row.identity)).size !== data.items.length) throw new Error();
      if (historyOffset === undefined) {
        if (data.history || data.items.length !== identities.length || identities.some((id, i) => data.items[i].identity !== id)) throw new Error();
      } else {
        const batch = data.history;
        if (!batch || batch.offset !== historyOffset || !Number.isSafeInteger(batch.total) || !Array.isArray(batch.lookups)
          || batch.lookups.length !== Math.min(8, Math.max(0, batch.total - historyOffset))
          || data.items.some(row => !batch.lookups.some(item => item.identity === row.identity && row.digests?.includes(item.source)))) throw new Error();
      }
      setPreview({ ...data, at: new Date().toISOString() });
    } catch {
      if (active.current === request) setError('未取得本项目完整的预检结果，请核对权限、项目和宿主状态。没有提交登记。');
    } finally {
      clearTimeout(timer);
      if (active.current === request) { active.current = null; setPending(null); }
    }
  }

  async function register() {
    if (active.current || submitted || !preview || preview.projectId !== projectId || !confirmed || !evidence.trim()) return;
    const rows = preview.items.filter(row => eligible(row) && selected.includes(row.identity));
    if (!rows.length || rows.length !== selected.length) return;
    const request = active.current = new AbortController();
    stop.current = false;
    const report = (id: string, result: Result) => setResults(previous => ({ ...previous, [id]: result }));
    try {
      for (const [index, { identity, created, aliases, digests }] of rows.entries()) {
        if (active.current !== request) break;
        if (stop.current || request.signal.aborted) { report(identity, { status: 'skipped' }); continue; }
        report(identity, { status: 'saving' });
        setPending({ stage: 'save', label: '核对归属并登记 · 第 ' + (index + 1) + ' / ' + rows.length + ' 项', startedAt: performance.now() });
        const timer = setTimeout(() => request.abort(), timeoutMs.save);
        try {
          const receipt = await apiRequest<{ registered: boolean; identity: string; deletionAuthorized: boolean; registryAuditId?: string }>(
            endpoint + '/adopt', { method: 'POST', retryTransient: false, signal: request.signal, body: {
              identity, created, aliases, digests, projectId, reviewProjectId: preview.projectId,
              ownershipEvidence: evidence.trim(), dataDisposition: 'reproducible-artifact',
            } });
          if (receipt.registered !== true || receipt.identity !== identity || receipt.deletionAuthorized !== false) throw new Error();
          report(identity, { status: 'registered', auditId: receipt.registryAuditId });
        } catch (err) {
          if (active.current !== request) break;
          const code = err instanceof ApiError ? (err.body as { code?: string } | null)?.code : undefined;
          const changed = code === 'review-image-changed' || code === 'review-project-changed';
          report(identity, { status: changed ? 'changed' : 'unconfirmed', requestId: err instanceof ApiError ? err.requestId : undefined });
          if (code !== 'review-image-changed') {
            stop.current = true;
            setError('已停止提交后续镜像。请先导出结果并核对记录，系统不会自动重试。');
          }
        } finally { clearTimeout(timer); }
      }
    } finally {
      if (active.current === request) { active.current = null; setPending(null); setConfirmed(false); setEvidence(''); }
    }
  }

  return <section className="min-w-0 space-y-3 p-3 text-sm" aria-label="历史镜像归属">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-medium">历史镜像归属</h3>
      <Button size="sm" variant="outline" disabled={busy === 'save'} onClick={onClose}>返回镜像总量与引用</Button>
    </div>
    <p className="text-muted-foreground">只读核对指定镜像及引用。项目由你指定，预检无法自动证明归属。登记后镜像进入保留策略，本次不删除。</p>
    <label className="grid min-w-0 gap-1">拟归属项目
      <select className={field} disabled={!!busy || !projects} value={projectId}
        onChange={e => { reset(); setInput(''); setProject(e.target.value); }}>
        <option value="">{projects ? '请选择项目' : error ? '读取失败' : '正在读取项目'}</option>
        {projects?.map(p => <option key={p.id} value={p.id}>{p.name} · {p.id}</option>)}
      </select>
    </label>
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={!!busy || !projectId} onClick={() => void inspect(0)}>从项目历史查找</Button>
      <span className="text-xs text-muted-foreground">从最早保留的固定来源开始，每次最多 8 个。只查本机，不拉取。</span>
    </div>
    <details>
      <summary className="cursor-pointer py-2">或指定镜像 ID</summary>
      <label className="grid min-w-0 gap-1">完整镜像 ID，每行一个，最多 8 个
      <textarea className={field + ' font-mono text-xs'} disabled={!!busy} value={input} rows={3} maxLength={1024}
        placeholder="sha256:…" onChange={e => { reset(); setInput(e.target.value); }}/>
    </label>
    {input.trim() && !valid && <p role="alert" className="text-bad">请填入 1 至 8 个不重复的完整 sha256 镜像 ID。</p>}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" disabled={!!busy || !projectId || !valid} onClick={() => void inspect()}>
        {preview && !history ? '重新预检' : '只读预检'}
      </Button>
      {!!suggestions.length && !preview && <Button size="sm" variant="outline" disabled={!!busy}
        onClick={() => { reset(); setInput(suggestions.join('\n')); }}>填入本次盘点前 {suggestions.length} 项</Button>}
      </div>
    </details>
    {pending && pending.stage !== 'save' && <ReviewWait key={pending.label} {...pending} />}
    {preview && <>
      <div className="flex flex-wrap items-center gap-2">
        {history && <>
          <Button size="sm" variant="outline" disabled={!!busy || !history.offset} onClick={() => void inspect(Math.max(0, history.offset - 8))}>上一批</Button>
          <span>{history.lookups.length ? '来源 ' + (history.offset + 1) + '–' + end + ' / ' + history.total : '本批没有固定来源'}</span>
          <Button size="sm" variant="outline" disabled={!!busy || end >= history.total} onClick={() => void inspect(end)}>下一批</Button>
        </>}
        <Button size="sm" variant="outline" disabled={!!busy}
          onClick={() => exportReview(preview, preview.at, results)}>导出逐项结果</Button>
      </div>
      {submitted && <p className="text-muted-foreground">重新预检、翻页或离开前可导出本批结果。已登记的归属会保留。</p>}
      {!!unresolved.length && <details>
        <summary className="cursor-pointer py-2">未匹配到本地镜像的来源 {unresolved.length} 个</summary>
        {unresolved.map(item => <p key={item.source} className="break-all py-1 text-xs">
          {reasons[item.reason] || '无法核对'} · {item.source}
        </p>)}
      </details>}
      <p role="status">共 {preview.items.length} 项 · 可核对 {preview.items.filter(eligible).length} 项 ·
        {submitted ? ' 已登记 ' + Object.values(results).filter(r => r.status === 'registered').length + ' 项' : ' 已选 ' + selected.length + ' 项'}</p>
      <ul className="space-y-1">
        {preview.items.map(row => {
          const result = results[row.identity];
          return <li key={row.identity} className="min-w-0 space-y-1 rounded-md px-2 py-2 hover:bg-muted/60">
            <label className="flex min-h-11 items-center gap-2">
              <input type="checkbox" aria-label={'核对 ' + row.identity} checked={selected.includes(row.identity)}
                disabled={!!busy || submitted || !eligible(row)} onChange={e => {
                  setConfirmed(false);
                  setSelected(e.target.checked ? [...selected, row.identity] : selected.filter(v => v !== row.identity));
                }}/>
              <span className="min-w-0 break-all font-mono text-xs">{row.identity}</span>
            </label>
            <p className={result && ['changed','unconfirmed'].includes(result.status) ? 'text-bad' : 'font-medium'}>
              {result ? labels[result.status] : eligible(row) ? '待人工核对归属' : reasons[row.reason] || '身份未确认，保持保护'}
              {row.sizeBytesEstimate !== undefined && ' · 逻辑大小 ' + bytes(row.sizeBytesEstimate)}
            </p>
            {!!row.digests?.length && <p className="text-xs text-muted-foreground">{row.projectVersionCount
              ? '本项目有 ' + row.projectVersionCount + ' 个版本记录使用该固定来源'
              : '未匹配本项目保留的版本记录，请另行核实归属'}</p>}
            {row.created && <p className="break-all text-xs text-muted-foreground">创建于 {row.created}</p>}
            {row.aliases?.map(alias => <p key={alias} className="break-all text-xs">{alias}</p>)}
            {row.digests?.map(ref => <p key={ref} className="break-all text-xs text-muted-foreground">{ref}</p>)}
            {result?.auditId && <p className="break-all text-xs">审计 {result.auditId}</p>}
            {result?.requestId && <p className="break-all text-xs">请求 {result.requestId}</p>}
          </li>;
        })}
      </ul>
      {!!selected.length && !submitted && <>
        <label className="grid gap-1">所选镜像的归属及可再生成依据
          <textarea className={field} disabled={!!busy} value={evidence} maxLength={2000}
            placeholder="填写构建记录或固定版本，不要填写凭据" onChange={e => { setEvidence(e.target.value); setConfirmed(false); }}/>
        </label>
        <label className="flex min-h-11 items-start gap-2">
          <input type="checkbox" disabled={!!busy} checked={confirmed} onChange={e => setConfirmed(e.target.checked)}/>
          已逐项核对所选镜像归属，可从固定来源重新获取，不含唯一业务数据
        </label>
        <Button size="sm" disabled={!!busy || !confirmed || !evidence.trim()} onClick={() => void register()}>确认登记 {selected.length} 项</Button>
      </>}
      {pending?.stage === 'save' && <ReviewWait key={pending.label} {...pending} />}
      {busy === 'save' && <Button size="sm" variant="outline" onClick={() => { stop.current = true; setError('当前项核对结束后停止。'); }}>停止后续登记</Button>}
    </>}
    {error && <p role="alert" className="text-bad">{error}</p>}
  </section>;
}
