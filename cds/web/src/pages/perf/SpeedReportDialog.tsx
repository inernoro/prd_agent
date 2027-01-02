import { useState } from 'react';
import { Check, Copy, FileText, Sparkles } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { LoadingBlock } from '@/pages/cds-settings/components';
import { HEALTH_GOAL, fmtMs, okPercent, type SpeedKind, type SpeedReportData } from '../../../../src/shared/speed';
import { usePlanningRead } from '../engineering-planning/planning-ui';
import { fmtVisitsCount, fmtVisitsParts, nameOf, overText } from './speed-view';

/** 项目级持续优化分析报告：按综合影响排序列出最值得先改的慢点，一键交给智能体执行与闭环验证。 */
export function SpeedReportDialog({ open, onOpenChange, projectId, projectName, site, kind, reload, onOpenEndpoint }: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  projectId: string;
  projectName: string;
  site?: string;
  kind?: SpeedKind | '';
  reload: number;
  onOpenEndpoint: (key: string) => void;
}) {
  const qs = new URLSearchParams({ format: 'json' });
  if (site) qs.set('site', site);
  if (kind) qs.set('kind', kind);
  const url = open && projectId ? `/api/projects/${encodeURIComponent(projectId)}/speed/report?${qs}` : '';
  const { data, error } = usePlanningRead<SpeedReportData>(url, reload);
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState('');

  async function copyReport() {
    if (!data?.brief) return;
    try {
      await navigator.clipboard.writeText(data.brief);
      setCopied(true);
      setFailed('');
      window.setTimeout(() => setCopied(false), 2600);
    } catch {
      setFailed('浏览器不允许复制，请检查剪贴板权限后重试');
    }
  }

  const s = data?.summary;
  const cases = Array.isArray(data?.cases) ? data.cases : [];
  const topFixCount = Math.min(5, cases.length);
  const projectedTop5 = s && topFixCount > 0
    ? okPercent({ ok: (s.ok + s.fixed) + topFixCount, slow: Math.max(0, s.slow - topFixCount) })
    : null;
  const visitParts = s ? fmtVisitsParts(s.visits30d) : null;

  return <Dialog open={open} onOpenChange={onOpenChange}>
    <DialogContent className="sp-dialog sp-report-dialog" frame style={{ width: '56rem', maxWidth: '56rem' }}>
      <div className="sp-d-head">
        <DialogTitle asChild>
          <h2 className="sp-report-title"><FileText aria-hidden />{projectName} · 性能分析报告</h2>
        </DialogTitle>
        <DialogDescription>按综合影响（真实访问频次与超标幅度）自动排序，可直接复制给智能体按 CDS 技能排查并验证</DialogDescription>
      </div>
      <div className="sp-d-body">
        {error && <p className="sp-error" role="alert">{error}</p>}
        {!data && !error && <LoadingBlock label="正在汇总性能分析报告" />}
        {data && s && <>
          <section className="sp-report-summary">
            <div>
              <span>当前达标率</span>
              <strong data-bad={s.percent !== null && s.percent < HEALTH_GOAL || undefined}>{s.percent === null ? '—' : `${s.percent}%`}</strong>
              <small>{s.gap > 0 ? `离 ${HEALTH_GOAL}% 目标差 ${s.gap}%` : '已达到健康目标'}</small>
            </div>
            <div>
              <span>待优化慢接口</span>
              <strong data-bad={s.slow > 0 || undefined}>{s.slow}<i>个</i></strong>
              <small>共评估 {s.total} 个，已改好 {s.fixed} 个</small>
            </div>
            <div>
              <span>修完前 {topFixCount || 0} 项预计</span>
              <strong data-good={projectedTop5 !== null && projectedTop5 > (s.percent ?? 0) || undefined}>
                {projectedTop5 === null ? '已全部达标' : `${projectedTop5}%`}
              </strong>
              <small>{projectedTop5 !== null && s.percent !== null ? `预计拉升 +${projectedTop5 - s.percent}%` : '继续保持监控'}</small>
            </div>
            <div>
              <span>近 30 天真实样本</span>
              <strong>{visitParts?.value}<i>{visitParts?.unit}</i></strong>
              <small>另有 {s.few} 个访问不足 {data.cycle.verifySamples} 次</small>
            </div>
          </section>

          {cases.length === 0 ? <div className="sp-report-clean">
            <Sparkles aria-hidden />
            <div>
              <b>当前范围没有超标接口</b>
              <p>所有满 {data.cycle.verifySamples} 次访问的接口均在全局标准以内，CDS 将持续自动监控后续版本变化。</p>
            </div>
          </div> : <section className="sp-report-list">
            <h3>优先优化清单（Top {cases.length}）</h3>
            <ol>
              {cases.map((c, idx) => {
                const n = nameOf(c.key);
                const meta = [n.tag !== c.kindName ? n.tag : '', c.kindName, `标准 ${fmtMs(c.std)}`, `近 30 天 ${fmtVisitsCount(c.visits30d)}`].filter(Boolean).join(' · ');
                return <li key={c.key} className="sp-report-item">
                  <div className="sp-report-item-head">
                    <span className="sp-rank">{idx + 1}</span>
                    <button type="button" className="sp-report-key" onClick={() => { onOpenChange(false); onOpenEndpoint(c.key); }}>
                      <code>{n.path}</code>
                      <small>{meta}</small>
                    </button>
                    <span className="sp-time">
                      <b>{fmtMs(c.p75)}</b>
                      <small>{overText(c.ratio)}</small>
                    </span>
                  </div>
                  {c.findings.length > 0 && <ul className="sp-report-findings">
                    {c.findings.slice(0, 2).map(f => <li key={f.fact}><b>{f.fact}</b><span>{f.todo}</span></li>)}
                  </ul>}
                </li>;
              })}
            </ol>
          </section>}

          <section className="sp-verify-box">
            <h3>改完后的预期与验证机制</h3>
            <dl>
              <div><dt>影响哪些指标</dt><dd>本接口 P75 降到标准以内，同步拉升所属大类、当前网站/项目及全局达标率。</dd></div>
              <div><dt>什么时候看到效果</dt><dd>推送部署后，在分支预览触发满 {data.cycle.verifySamples} 次真实访问，约 {data.cycle.refreshMinutes} 分钟刷新分支读数；合并主分支承接流量后转入「已改好」。</dd></div>
              <div><dt>效果怎么展示</dt><dd>单接口走势落回标准线以下 → 自动进入「已改好」灰绿对比榜 → 拉升系统与全局 {data.cycle.curveDays} 天提升曲线。</dd></div>
              <div><dt>统计周期</dt><dd>P75 判定（每 4 次有 1 次超标即慢）；当前值取近 2 天最近 {data.cycle.nowSamples} 次；日曲线北京时间 00:00 切点留 {data.cycle.curveDays} 天；{data.cycle.carryDays} 天无访问退出活跃统计。</dd></div>
            </dl>
          </section>
        </>}
      </div>
      <div className="sp-d-foot">
        <span role={failed ? 'alert' : undefined}>{failed || '智能体可通过 cdscli speed report / verify 自动定位并核验结果'}</span>
        <Button disabled={!data?.brief || cases.length === 0} onClick={() => void copyReport()}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? '已复制完整分析报告' : '复制报告交给智能体'}
        </Button>
      </div>
    </DialogContent>
  </Dialog>;
}
