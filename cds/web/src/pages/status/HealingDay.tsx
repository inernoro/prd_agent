import { useMemo, useState } from 'react';
import { Activity, ChevronRight, Layers2, Radio } from 'lucide-react';
import { Dialog, DialogBody, DialogContent, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { HealingLive, HealingLiveIssue } from '../../../../src/shared/healing';
import { number, stageLabel } from './HealingFlow';
import { hhmmss, PlatformChecks } from './HealingPulse';
import { dayReport, issueScope, issueTitle, type LiveWindow } from './healing-live';

const dateTime = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
const stamp = (at: number) => dateTime.format(at);

interface Props {
  data: HealingLive;
  rows: HealingLiveIssue[];
  day: LiveWindow;
  filtered: boolean;
  offline: boolean;
  onPick: (id: string) => void;
}

export function HealingDay({ data, rows, day, filtered, offline, onPick }: Props) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { coverage, collector } = data;
  const { diagnosed, verified, followed, common, past } = useMemo(() => dayReport(rows, day), [rows, day]);
  const leading = common[0];
  const attention = coverage?.tasks.filter(item => item.status === 'attention' || item.status === 'failed').length ?? 0;
  const impaired = offline || collector.degraded || collector.dropped || coverage?.stale;
  const status = offline ? '数据未更新' : data.preview ? '演示数据' : impaired ? '采集需检查' : collector.pending ? '写入中' : '采集正常';
  const headline = leading ? `${leading.title} · ${number(leading.branches.size)} 个分支共 ${number(leading.count)} 次`
    : day.total ? `${number(day.total)} 次异常归为 ${number(day.grouped.size)} 个问题`
    : filtered ? '筛选范围内没有新异常' : '过去 24 小时未记录到异常';
  const pick = (id: string) => { setOpen(false); onPick(id); };
  const timeline = useMemo(() => {
    if (!open) return [];
    const steps: { at: number; row: HealingLiveIssue; label: string }[] = [];
    for (const row of rows) {
      const add = (at: number | undefined, label: string) => {
        if (at !== undefined && at >= day.start && at < day.end) steps.push({ at, row, label });
      };
      add(row.lastSeenAt, '最近异常');
      add(row.queuedAt, '进入队列');
      add(row.startedAt, '开始诊断');
      add(row.diagnosedAt, '完成诊断');
      add(row.lastSuccessAt, row.source === 'deployment' ? '分支部署成功' : '请求成功');
      add(row.verifiedAt, '核验恢复');
    }
    return steps.sort((a, b) => b.at - a.at);
  }, [open, rows, day.start, day.end]);

  return <Dialog open={open} onOpenChange={next => { setOpen(next); setExpanded(false); }}>
    <DialogTrigger asChild>
      <button className="pulse-day cds-bl-card" aria-label="查看 24 小时感知与成效">
        <span className="pulse-watch" data-warn={!!impaired}>
          <Radio size={15} /><b>{status}</b>
          {coverage && <><span>{number(coverage.branches)} 个分支 · {number(coverage.jobs)} 项计划 · {coverage.tasks.length} 项巡检</span>
            <time>检查于 {hhmmss(coverage.checkedAt)}</time></>}
          {!!attention && <em>{attention} 项需关注</em>}
        </span>
        <strong><span>{headline}</span><ChevronRight size={17} /></strong>
        <span className="pulse-impact">
          <span>{filtered ? '筛选内 · ' : ''}24 小时{coverage?.deploymentLimit && ' · 仅留存记录'}</span>
          <span>完成诊断 <b>{number(diagnosed.length)}</b></span>
          <span>后续成功 <b>{number(followed.length)}</b></span>
          <span>核验恢复 <b>{number(verified.length)}</b></span>
        </span>
      </button>
    </DialogTrigger>
    <DialogContent frame className="pulse-dialog" style={{ width: '39rem', maxHeight: '88dvh' }} aria-describedby={undefined}>
      <DialogTitle className="px-5 pt-5 pr-12">24 小时感知与成效</DialogTitle>
      <DialogBody className="pulse-review">
        <p>{stamp(day.start)} 至 {stamp(data.asOf)}{filtered && ' · 已按当前筛选统计问题'}{data.preview && ' · 演示数据'}</p>
        <section>
          <h3><Activity size={17} />{headline}</h3>
          <p>发现 {number(day.grouped.size)} 个问题，合并 {number(day.total - day.grouped.size)} 次重复异常。
            完成诊断 {diagnosed.length} 个，核验恢复 {verified.length} 个。</p>
          <p>{followed.length} 个问题有后续成功记录。分支再次部署或请求成功，仍需核实原故障是否恢复。核验恢复仅计入有明确核验记录、且此后没有复发的问题。</p>
          {past.length > 0 && <p>含 {past.length} 个有历史记录的问题。历史观察只供回看，不触发派单，也不计入 Agent 的诊断次数。</p>}
          {coverage?.deploymentLimit && <p>启动时已有项目达到 {coverage.deploymentLimit} 次部署的留存上限。更早清理的记录无法补回，实际异常次数可能更高。</p>}
          {(data.truncated || day.partial) && <p>当前只统计看板中可确认的记录，实际次数可能更高。</p>}
        </section>
        {common.length > 0 && <section>
          <h3><Layers2 size={17} />跨分支共性问题</h3>
          <p>相同故障类型可一起排查。每个分支仍独立跟踪，是否同一根因需核实。</p>
          {common.map(group => <details key={group.issues[0].code} open={group === leading}>
            <summary>{group.title} · {group.branches.size} 个分支 · {number(group.count)} 次</summary>
            <p>{group.advice}</p>
            {group.issues.map(row => <button key={row.id} onClick={() => pick(row.id)}>
              <span>{row.branchId}</span><small>{day.grouped.get(row.id)} 次 · {stageLabel(row)}</small><ChevronRight size={15} />
            </button>)}
          </details>)}
        </section>}
        {coverage && <section>
          <h3><Radio size={17} />{status} · {hhmmss(coverage.checkedAt)} 检查</h3>
          <p>{coverage.projects} 个项目 · {coverage.branches} 个分支 · {coverage.jobs} 项已启用计划 · {coverage.tasks.length} 项平台任务</p>
          <p>持续接收接口、页面、部署、计划任务和平台任务异常。巡检发现需关注事项时单独提示，执行失败才会进入诊断队列。</p>
          {coverage.incidents === 'disabled' && <p>未接入旧接口日志，仅展示采集器留存的接口异常。</p>}
          {coverage.incidents === 'limited' && <p>旧接口日志存在合并或截断，只统计有发生时间的异常记录。</p>}
          {coverage.incidents === 'failed' && <p>接口历史读取失败，系统会持续检查日志库状态。其他来源仍可查看。</p>}
          <PlatformChecks tasks={coverage.tasks} />
        </section>}
        <section>
          <h3>最近流转</h3>
          {!timeline.length && <p>这段时间暂无可回看的流转记录。</p>}
          {timeline.slice(0, expanded ? undefined : 12).map(({ at, row, label }) =>
            <button key={row.id + label} onClick={() => pick(row.id)}>
              <time>{stamp(at)}</time><span>{issueTitle(row)} · {issueScope(row)}</span>
              <small>{label}</small><ChevronRight size={15} />
            </button>)}
          {timeline.length > 12 && <button className="pulse-more" onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起记录' : '查看全部 ' + timeline.length + ' 条记录'}
          </button>}
        </section>
      </DialogBody>
    </DialogContent>
  </Dialog>;
}
