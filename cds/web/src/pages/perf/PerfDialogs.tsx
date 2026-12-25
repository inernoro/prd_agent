/* 新增性能快照：复制提示词 → 智能体采集 → 覆盖核对（首次）→ 上传后由 CDS 复测并生成对比。 */
import { Button } from '@/components/ui/button';
import { useMemo, useState } from 'react';
import { Check, Copy } from 'lucide-react';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { apiRequest } from '@/lib/api';
import { classifyPerf, perfCategories, perfCategory, readPerfSnapshotInput, type PerfCategoryKey, type PerfMeasurementInput } from '../../../../src/shared/perf';
import { fmtMs } from './board-model';

export function agentPrompt(projectId: string, projectName: string, branch: string | undefined, first: boolean) {
  const origin = typeof window === 'undefined' ? '' : window.location.origin;
  return [
    `/cds-perf 给「${projectName}」（项目 ID ${projectId}）${first ? '铺开' : '更新'}性能：`,
    '1. 读路由、控制器和前端调用，把全部接口整理成 perf-manifest.json，每项写 method、path、traits；带参数的 GET 给出可直接请求的 samplePath；写上 code 里的代码位置。',
    '2. 用 cds_perf.py measure 在能访问的环境采样，再用 check 检查覆盖范围。' + (first ? '这是第一次上传，在 coverage 里写明路由总数和排除的路由及理由，先把覆盖范围给我确认。' : ''),
    `3. upload 上传后，运行 remeasure --project ${projectId}${branch ? ` --branch ${branch}` : ''} --wait，让 CDS 独立复测。`,
    '4. 按「以前 → 现在」汇报变快、变慢、跨过标准线和分类争议，自报数字不要写成已达标。',
    `页面：${origin}/perf?project=${encodeURIComponent(projectId)}`,
  ].join('\n');
}

/** 智能体在快照里附带的覆盖说明：路由总数与排除的路由组。 */
type Coverage = { routes?: number; excluded?: { label: string; count: number; reason: string }[] };
const STEPS = ['复制提示词', '智能体采集', '覆盖核对', 'CDS 复测', '生成对比'] as const;
const catOf = (m: PerfMeasurementInput): PerfCategoryKey | undefined => m.category ?? classifyPerf(m.method, m.traits ?? [])?.category;

export function SnapshotDialog({ open, onOpenChange, projectId, projectName, branch, first, canWrite, onUploaded }: {
  open: boolean; onOpenChange: (open: boolean) => void; projectId: string; projectName: string; branch?: string; first: boolean;
  canWrite: boolean; onUploaded: (message: string) => void;
}) {
  const [step, setStep] = useState(0);
  const [copied, setCopied] = useState(false);
  const [text, setText] = useState('');
  const [off, setOff] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const prompt = agentPrompt(projectId, projectName, branch, first);
  const parsed = useMemo(() => {
    if (!text.trim()) return undefined;
    let raw: unknown;
    try { raw = JSON.parse(text); } catch { return { error: '不是有效的 JSON' }; }
    const read = readPerfSnapshotInput(raw);
    if ('error' in read) return read;
    const cov = (raw as { coverage?: Coverage }).coverage;
    return { ...read, coverage: cov && typeof cov === 'object' ? cov : undefined, raw: raw as Record<string, unknown> };
  }, [text]);
  const ok = parsed && !('error' in parsed) ? parsed : undefined;
  const list = ok?.input.measurements ?? [];
  const keyOf = (m: PerfMeasurementInput) => `${m.method} ${m.path}`;
  const kept = list.filter(m => !off.has(keyOf(m)));
  const pages = kept.filter(m => m.method === 'PAGE').length;
  const issues = list.flatMap(m => {
    const rule = classifyPerf(m.method, m.traits ?? []);
    const out: string[] = [];
    if (m.category && rule && rule.category !== m.category) out.push(`${keyOf(m)}：提交为${perfCategory(m.category).name}，规则判为${perfCategory(rule.category).name}，会进入分类裁决`);
    if (m.method === 'GET' && /[{}:]/.test(m.path) && !m.samplePath) out.push(`${keyOf(m)}：没有 samplePath，CDS 无法复测`);
    return out;
  });
  const excluded = ok?.coverage?.excluded ?? [];
  function close(v: boolean) { onOpenChange(v); if (!v) { setStep(0); setError(''); } }
  async function copy() {
    try { await navigator.clipboard.writeText(prompt); setCopied(true); setTimeout(() => setCopied(false), 1800); }
    catch { setError('浏览器没有允许复制，请手动选中提示词复制'); }
  }
  async function upload() {
    if (!ok) return;
    setBusy(true); setError('');
    try {
      const body = { ...ok.raw, label: (ok.raw.label as string | undefined) ?? '手工导入', measurements: (ok.raw.measurements as unknown[]).filter((_, i) => !off.has(keyOf(list[i]))) };
      const result = await apiRequest<{ count: number }>(`/api/projects/${encodeURIComponent(projectId)}/perf/snapshots`, { method: 'POST', body, retryTransient: false });
      setText(''); setOff(new Set()); close(false);
      onUploaded(`已导入 ${result.count} 个接口，记为自报。点「CDS 复测」后才计入达标率，并和上次生成对比。`);
    } catch (e) { setError(e instanceof Error ? e.message : '上传失败，请稍后重试'); }
    finally { setBusy(false); }
  }
  const showCover = step === 2;
  return <Dialog open={open} onOpenChange={close}>
    <DialogContent frame className="pf-dialog pf-wizard" data-wide={showCover ? 'true' : 'false'}
      style={{ width: 'calc(100vw - 2rem)', maxWidth: showCover ? '54rem' : '42rem', maxHeight: '90vh', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div className="pf-wz-h"><DialogTitle>新增性能快照</DialogTitle><DialogDescription>由智能体按 /cds-perf 采集并上传，自报数字要经 CDS 复测才计入</DialogDescription></div>
      <ol className="pf-wz-steps">{STEPS.map((s, i) => {
        const label = i === 2 ? `${s}${first ? '（首次）' : ''}` : s;
        return <li key={s} data-state={i < step ? 'done' : i === step ? 'now' : 'todo'}><span className="n">{i < step ? <Check aria-hidden /> : i + 1}</span>{label}</li>;
      })}</ol>
      <div className="pf-wz-b" style={{ flex: '1 1 auto', minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
        {step === 0 && <section className="pf-step">
          <header><b>复制给智能体</b><small>它会用 cds-perf 技能按代码整理接口、本地采样并上传</small></header>
          <pre className="pf-prompt" tabIndex={0}>{prompt}</pre>
          <Button variant="outline" size="sm" onClick={copy}>{copied ? <Check aria-hidden /> : <Copy aria-hidden />}{copied ? '已复制' : '复制提示词'}</Button>
        </section>}
        {step === 1 && <section className="pf-step">
          <header><b>智能体上传后会自动出现在概览</b><small>也可以把它生成的快照 JSON 粘贴到这里，先核对再上传</small></header>
          {canWrite ? <textarea className="pf-textarea" value={text} onChange={e => { setText(e.target.value); setOff(new Set()); }} spellCheck={false} aria-label="快照 JSON"
            placeholder={'{"measurements":[{"method":"GET","path":"/api/orders","traits":["collection"],"samples":[120,180,240]}],"coverage":{"routes":214}}'} />
            : <p className="pf-muted">当前账号只能查看，上传需要项目成员或带项目权限的 Agent Key。</p>}
          {parsed && 'error' in parsed && <p className="pf-form-error" role="alert">{parsed.error}</p>}
          {ok && <p className="pf-muted pf-small">识别到 {list.length} 个接口{ok.coverage?.routes ? `，路由表共 ${ok.coverage.routes} 条` : ''}。下一步逐类核对要纳入哪些。</p>}
        </section>}
        {step === 2 && ok && <div className="pf-cover">
          <div className="pf-cover-kpi">
            <div><span>路由表</span><b>{ok.coverage?.routes ?? '—'}<small>{ok.coverage?.routes ? ' 条' : ' 未提供'}</small></b></div>
            <div><span>纳入测量</span><b data-t="ok">{kept.length}<small> 个{pages ? `（含 ${pages} 个页面）` : ''}</small></b></div>
            <div><span>建议排除</span><b>{excluded.reduce((n, g) => n + g.count, 0)}<small> 条，理由见下</small></b></div>
            <div><span>需要你看一眼</span><b data-t={issues.length ? 'warn' : 'ok'}>{issues.length}<small> 个</small></b></div>
          </div>
          <div className="pf-cover-cols">
            <div><h4>纳入的接口（按分类，可取消勾选）</h4>
              {perfCategories.map(c => {
                const ms = list.filter(m => catOf(m) === c.key);
                if (!ms.length) return null;
                const on = ms.filter(m => !off.has(keyOf(m))).length;
                const toggleAll = () => setOff(s => { const n = new Set(s); ms.forEach(m => on === ms.length ? n.add(keyOf(m)) : n.delete(keyOf(m))); return n; });
                return <section key={c.key} className="pf-cov-g">
                  <label className="h"><input type="checkbox" checked={on === ms.length} ref={el => { if (el) el.indeterminate = on > 0 && on < ms.length; }} onChange={toggleAll} />
                    <b>{c.name}</b><span>≤ {fmtMs(c.thresholdMs)}</span><em>{on} 个</em></label>
                  <div className="ls">{ms.map(m => {
                    const k = keyOf(m), flag = issues.find(i => i.startsWith(`${k}：`));
                    return <label key={k} title={flag ?? k}><input type="checkbox" checked={!off.has(k)} onChange={() => setOff(s => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; })} />
                      <span className="m">{m.method}</span><span className="p">{m.path}</span>{flag && <span className="pf-cov-flag">{flag.includes('samplePath') ? '无法复测' : '分类有争议'}</span>}</label>;
                  })}</div>
                </section>;
              })}
              {list.some(m => !catOf(m)) && <p className="pf-form-error pf-small">{list.filter(m => !catOf(m)).length} 个接口按规则判不出分类，请让智能体补 traits 或 category。</p>}
            </div>
            <div><h4>排除的路由</h4>
              {excluded.length ? <div className="pf-cov-ex">{excluded.map(g => <div key={g.label}><b>{g.label}</b><span className="pv-num">{g.count}</span><small>{g.reason}</small></div>)}</div>
                : <p className="pf-muted pf-small">快照里没有附带排除说明。路由表与纳入数对不上时，请让智能体在 coverage.excluded 里写明。</p>}
              <h4>覆盖是否完整，可以这样判断</h4>
              <ul className="pf-cov-tips"><li>用户在页面上会等的操作，都应在左侧出现</li><li>没有前端调用方的接口默认不纳入：没有真实路径就测不出用户体验</li><li>低频接口建议仍纳入，后续可设例外</li></ul>
              {issues.length > 0 && <><h4>需要你看一眼</h4><ul className="pf-cov-tips">{issues.slice(0, 6).map(i => <li key={i}>{i}</li>)}{issues.length > 6 && <li>还有 {issues.length - 6} 条</li>}</ul></>}
            </div>
          </div>
        </div>}
        {error && <p className="pf-form-error" role="alert">{error}</p>}
      </div>
      <div className="pf-dialog-foot">
        {step === 2 && <span className="pf-muted pf-small pf-foot-note">确认后这 {kept.length} 项成为覆盖基线，之后每次快照都按它对比</span>}
        <Button variant="outline" size="sm" onClick={() => step ? setStep(step - 1) : close(false)}>{step ? '上一步' : '关闭'}</Button>
        {step === 0 && <Button size="sm" onClick={() => setStep(1)}>已交给智能体</Button>}
        {step === 1 && <Button size="sm" disabled={!ok} onClick={() => setStep(2)}>核对覆盖</Button>}
        {step === 2 && <Button size="sm" disabled={busy || !kept.length} onClick={upload}>{busy ? '正在上传' : `确认覆盖 ${kept.length} 项并上传`}</Button>}
      </div>
    </DialogContent>
  </Dialog>;
}
