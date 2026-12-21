import { useMemo, useState } from 'react';
import { Check, Copy, FileJson, Upload } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { classifyPerf, perfCategories, perfCategory, readPerfSnapshotInput, type PerfCategoryKey, type PerfEndpointView, type PerfOverview } from '../../../../src/shared/perf';
import { HistoryChart } from './PerfCharts';
import { EndpointRounds } from './PerfRounds';
import { fx, levelName, ms, perfRow, when } from './perf-model';

export function agentPrompt(projectId: string, projectName: string, branch: string | undefined, first: boolean) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return [
    `/cds-perf 给「${projectName}」（项目 ID ${projectId}）${first ? '铺开' : '更新'}性能：`,
    '1. 读路由、控制器和前端调用，把全部接口整理成 perf-manifest.json，每项写 method、path、traits；带参数的 GET 给出可直接请求的 samplePath；写上 code 里的代码位置。',
    '2. 用 cds_perf.py measure 在能访问的环境采样，再用 check 检查覆盖范围。' + (first ? '这是第一次上传，先把覆盖范围给我确认。' : ''),
    `3. upload 上传后，运行 remeasure --project ${projectId}${branch ? ` --branch ${branch}` : ''} --wait，让 CDS 独立复测。`,
    '4. 按「以前 → 现在」汇报变快、变慢、跨过标准线和分类争议，自报数字不要写成已达标。',
    `页面：${origin}/perf?project=${encodeURIComponent(projectId)}`,
  ].join('\n');
}

function Coverage({ text }: { text: string }) {
  const read = useMemo(() => {
    if (!text.trim()) return undefined;
    try { return readPerfSnapshotInput(JSON.parse(text)); } catch { return { error: '不是有效的 JSON' }; }
  }, [text]);
  if (!read) return null;
  if ('error' in read) return <p className="pf-form-error" role="alert">{read.error}</p>;
  const by = new Map<PerfCategoryKey | 'none', number>();
  const issues: string[] = [];
  for (const m of read.input.measurements) {
    const rule = classifyPerf(m.method, m.traits ?? []);
    const cat = m.category ?? rule?.category;
    by.set(cat ?? 'none', (by.get(cat ?? 'none') ?? 0) + 1);
    if (m.category && rule && rule.category !== m.category) issues.push(`${m.method} ${m.path}：提交为${perfCategory(m.category).name}，规则判为${perfCategory(rule.category).name}，会进入分类裁决`);
    if (m.method === 'GET' && /[{}:]/.test(m.path) && !m.samplePath) issues.push(`GET ${m.path}：没有 samplePath，CDS 无法复测`);
  }
  return <div className="pf-coverage">
    <b>{read.input.measurements.length} 个接口</b>
    <div className="pf-coverage-cats">{[...by].map(([k, n]) => <span key={k}>{k === 'none' ? '未分类' : perfCategory(k).name} {n}</span>)}</div>
    {issues.length > 0 && <ul>{issues.slice(0, 8).map(i => <li key={i}>{i}</li>)}{issues.length > 8 && <li>还有 {issues.length - 8} 条</li>}</ul>}
  </div>;
}

export function SnapshotDialog({ open, onOpenChange, projectId, projectName, branch, first, canWrite, onUploaded }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string; projectName: string; branch?: string; first: boolean;
  canWrite: boolean; onUploaded: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [confirmFirst, setConfirmFirst] = useState(false);
  const prompt = agentPrompt(projectId, projectName, branch, first);
  async function copy() {
    try { await navigator.clipboard.writeText(prompt); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { setError('浏览器没有允许复制，请手动选中提示词复制'); }
  }
  async function upload() {
    setError('');
    let body: unknown;
    try { body = JSON.parse(text); } catch { setError('不是有效的 JSON'); return; }
    const read = readPerfSnapshotInput(body);
    if ('error' in read) { setError(read.error); return; }
    if (first && !confirmFirst) { setError('第一次上传请先核对上面的覆盖范围，并勾选确认'); return; }
    setBusy(true);
    try {
      const result = await apiRequest<{ count: number }>(`/api/projects/${encodeURIComponent(projectId)}/perf/snapshots`,
        { method: 'POST', body: { label: '手工导入', ...(body as object) }, retryTransient: false });
      setText(''); setConfirmFirst(false);
      onOpenChange(false);
      onUploaded(`已导入 ${result.count} 个接口，记为自报。发起复测后才计入达标率。`);
    } catch (e) { setError(e instanceof Error ? e.message : '上传失败，请稍后重试'); }
    finally { setBusy(false); }
  }
  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="pf-dialog" style={{ width: 'calc(100vw - 2rem)', maxWidth: '42rem', maxHeight: '88vh', overflowY: 'auto', overscrollBehavior: 'contain' }}>
      <DialogTitle>新增性能快照</DialogTitle>
      <DialogDescription>让智能体按代码把接口找全并自测。上传的数字记为自报，只有 CDS 复测后的值才计入达标率。</DialogDescription>
      <section className="pf-step">
        <header><span className="pf-step-n">1</span><b>复制给智能体</b><small>它会用 cds-perf 技能整理清单、采样、上传并请求复测</small></header>
        <pre className="pf-prompt" tabIndex={0}>{prompt}</pre>
        <button type="button" className="pf-btn" onClick={copy}>{copied ? <Check aria-hidden /> : <Copy aria-hidden />}{copied ? '已复制' : '复制提示词'}</button>
      </section>
      <section className="pf-step">
        <header><span className="pf-step-n">2</span><b>或直接粘贴快照 JSON</b><small>格式见 cds-perf 技能，至少包含 measurements</small></header>
        {canWrite ? <>
          <textarea className="pf-textarea" value={text} onChange={e => setText(e.target.value)} spellCheck={false} aria-label="快照 JSON"
            placeholder={'{"measurements":[{"method":"GET","path":"/api/orders","traits":["collection"],"samples":[120,180,240]}]}'} />
          <Coverage text={text} />
          {first && text.trim() && <label className="pf-confirm"><input type="checkbox" checked={confirmFirst} onChange={e => setConfirmFirst(e.target.checked)} />
            我已核对覆盖范围，这是项目的第一次上传</label>}
          {error && <p className="pf-form-error" role="alert">{error}</p>}
          <div className="pf-dialog-foot">
            <button type="button" className="pf-btn" onClick={() => onOpenChange(false)}>取消</button>
            <button type="button" className="pf-btn pf-btn--primary" disabled={busy || !text.trim()} onClick={upload}>
              {busy ? <FileJson aria-hidden /> : <Upload aria-hidden />}{busy ? '正在上传' : '上传为自报'}</button>
          </div>
        </> : <p className="pf-muted">当前账号只能查看，上传需要项目成员或带项目权限的 Agent Key。</p>}
      </section>
    </DialogContent>
  </Dialog>;
}

export function EndpointDossier({ endpoint, view, onClose, canApprove, onRuled }: {
  endpoint?: PerfEndpointView; view: PerfOverview; onClose: () => void; canApprove: boolean; onRuled: (message: string) => void;
}) {
  if (!endpoint) return null;
  const row = perfRow(endpoint);
  const cat = perfCategory(endpoint.category);
  const rows = view.snapshots.map((s, i) => ({ s, v: endpoint.history[i], level: endpoint.levels[i] })).filter(r => r.level !== null).reverse();
  return <Dialog open onOpenChange={next => { if (!next) onClose(); }}>
    <DialogContent className="pf-dialog pf-dossier" style={{ width: 'calc(100vw - 2rem)', maxWidth: '56rem', maxHeight: '88vh', overflowY: 'auto', overscrollBehavior: 'contain' }}>
      <DialogTitle><span className="pf-method">{endpoint.method}</span> <span className="pf-mono">{endpoint.path}</span></DialogTitle>
      <DialogDescription>{cat.name} · 标准 P75 ≤ {ms(cat.thresholdMs)} · {cat.span}</DialogDescription>
      <div className="pf-dossier-kpis">
        <div data-tone={row.tone}><small>现在</small><b>{fx(row.now)}</b><span>{row.counted ? `P75 ${ms(endpoint.current?.p75)}` : endpoint.self ? `自报 ${ms(endpoint.self.p75)}，未计入` : '未测'}</span></div>
        <div><small>上次</small><b>{fx(row.before)}</b><span>{row.delta !== undefined ? `${row.delta < 0 ? '快了' : '慢了'} ${Math.abs(Math.round(row.delta * 100))}%` : '没有可比的上次'}</span></div>
        <div><small>证据</small><b className="pf-level" data-level={endpoint.level}>L{endpoint.level}</b><span>{levelName(endpoint.level)}</span></div>
        <div><small>分布</small><b className="pf-num">{endpoint.current ? `${endpoint.current.n}` : '-'}</b><span>{endpoint.current ? `P50 ${ms(endpoint.current.p50)} · P95 ${ms(endpoint.current.p95)}` : '样本数'}</span></div>
      </div>
      <HistoryChart e={endpoint} threshold={cat.thresholdMs} snapshots={view.snapshots} />
      <EndpointRounds endpointKey={endpoint.key} rounds={view.rounds} />
      {endpoint.claim && <Ruling endpoint={endpoint} projectId={view.projectId} canApprove={canApprove} onRuled={message => { onRuled(message); onClose(); }} />}
      {endpoint.code && <dl className="pf-code">{Object.entries({ 路由: endpoint.code.route, 后端: endpoint.code.backend, 数据: endpoint.code.data, 前端: endpoint.code.frontend, 页面: endpoint.code.page })
        .filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="pf-mono">{v}</dd></div>)}</dl>}
      <table className="pf-table pf-table--compact">
        <thead><tr><th>快照</th><th>时间</th><th>证据</th><th className="pf-r">P75</th><th className="pf-r">倍数</th></tr></thead>
        <tbody>{rows.map(({ s, v, level }) => <tr key={s.id}>
          <td>{s.label}</td><td className="pf-num">{when(s.at)}</td><td><span className="pf-level" data-level={level}>L{level}</span> {levelName(level ?? 0)}</td>
          <td className="pf-r pf-num">{v != null ? ms(v) : '自报不计'}</td><td className="pf-r pf-num">{v != null ? fx(v / cat.thresholdMs) : '-'}</td>
        </tr>)}</tbody>
      </table>
    </DialogContent>
  </Dialog>;
}

export function Ruling({ endpoint, projectId, canApprove, onRuled }: {
  endpoint: PerfEndpointView; projectId: string; canApprove: boolean; onRuled: (message: string) => void;
}) {
  const claim = endpoint.claim!;
  const [category, setCategory] = useState<PerfCategoryKey>(claim.rule);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit() {
    setBusy(true); setError('');
    try {
      await apiRequest(`/api/projects/${encodeURIComponent(projectId)}/perf/rulings`, { method: 'POST', body: { key: endpoint.key, category, reason }, retryTransient: false });
      onRuled(`已裁决 ${endpoint.path} 为${perfCategory(category).name}`);
    } catch (e) { setError(e instanceof Error ? e.message : '裁决未保存'); }
    finally { setBusy(false); }
  }
  const ms75 = endpoint.current?.p75 ?? endpoint.self?.p75;
  return <div className="pf-ruling">
    <div className="pf-ruling-sides">
      {[{ key: claim.rule, by: `规则 ${claim.ruleId ?? ''}` }, { key: claim.submitted, by: '提交方' }].map(side => {
        const t = perfCategory(side.key).thresholdMs;
        return <button type="button" key={side.by} className="pf-ruling-side" aria-pressed={category === side.key} disabled={!canApprove}
          onClick={() => setCategory(side.key)}>
          <small>{side.by}</small><b>{perfCategory(side.key).name}</b>
          <span>标准 {ms(t)} · 按此{ms75 !== undefined ? (ms75 <= t ? '达标' : `超标 ${fx(ms75 / t)}`) : '判定'}</span>
        </button>;
      })}
    </div>
    {canApprove ? <>
      <select className="pf-select" value={category} onChange={e => setCategory(e.target.value as PerfCategoryKey)} aria-label="裁决为">
        {perfCategories.map(c => <option key={c.key} value={c.key}>{c.name}（{ms(c.thresholdMs)}）</option>)}
      </select>
      <input className="pf-input" value={reason} onChange={e => setReason(e.target.value)} placeholder="裁决理由，例如：返回分页数组，属列表加载" aria-label="裁决理由" />
      <button type="button" className="pf-btn pf-btn--primary" disabled={busy || reason.trim().length < 2} onClick={submit}>{busy ? '正在保存' : '确认裁决'}</button>
      {error && <p className="pf-form-error" role="alert">{error}</p>}
    </> : <p className="pf-muted">分类裁决需要项目成员本人确认。</p>}
  </div>;
}
