/**
 * 看一次发布的记录，不离开当前画面。浮层关掉就回到原处。
 *
 * 读数顺序：结论一句 → 版本与人 → 步骤和用时 → 关键行 → 还原后的输出（原文按需打开）。
 * 日志从归档接口取（GET /api/releases/runs/:id/logs），取不到时退回记录里留存的部分并如实说明。
 */
import { lastLines } from '@/lib/releaseLogFold';
import { useEffect, useMemo, useState } from 'react';
import { Bot, Copy, ExternalLink, RotateCcw, Stethoscope } from 'lucide-react';
import { Dialog, DialogBody, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { calmOpen, SHEET } from '@/pages/release-hub/dialogKit';
import { Button } from '@/components/ui/button';
import { apiRequest } from '@/lib/api';
import { resolveReleaseSteps } from '@/lib/releaseSteps';
import { ReleaseLogPanel, type ReleaseLogStep } from './ReleaseLogPanel';
import { ReleaseRawLog } from './ReleaseRawLog';
import { Chip, runTone, statusLabel } from './shared';
import { actorName, relTime as formatDateTime, spanMs, spanText, stepTitle } from '@/pages/release-hub/hubModel';
import type { ReleaseCommitMeta, ReleaseLogEntry, ReleaseRun } from './types';
import { briefError } from '@/pages/release-hub/hubModel';
import { isReleaseFailed } from './types';

/** 归档情况：原文还在不在、有多少行 */
export interface ReleaseRunArchive {
  rawLines: number;
  storedLines: number;
  foldedRedraws: number;
  keyLines: number;
  archivedAt?: string;
  /** live = 记录里；archive = 完整原文在归档；pruned = 过了保留期，只剩摘要 */
  location: 'live' | 'archive' | 'pruned';
}
export type ArchivedReleaseRun = ReleaseRun & {
  archive?: ReleaseRunArchive; logCount?: number;
  /** 历史接口带来的显示名；单条接口没有，用 operator 现算 */
  operatorName?: string; subject?: string; targetName?: string; orderNumber?: number; failureReason?: string;
};
/** 发起人的显示名。operator 是编码过的身份串，不能原样显示 */
export function runActor(run: Pick<ArchivedReleaseRun, 'operator' | 'operatorName'>): string {
  if (run.operatorName) return run.operatorName;
  const name = actorName(run.operator);
  try { return decodeURIComponent(name); } catch { return name; }
}

export function releaseRunLink(run: Pick<ReleaseRun, 'projectId' | 'targetId' | 'releaseId'>): string {
  return `/release-center?${new URLSearchParams({ project: run.projectId, run: run.releaseId })}`;
}

/** 这一步花了多久；没跑完的不算 */
const stepMs = (s?: { startedAt?: string; finishedAt?: string }): number | undefined => spanMs(s?.startedAt, s?.finishedAt);

/** 失败排查需要的上下文（不给就只显示从日志里能读出来的部分） */
export interface ReleaseTroubleshoot {
  /** 这个环境现在线上跑的是哪一版，用来回答「线上受影响了吗」 */
  liveVersion?: string;
  /** 已经认出来的失败原因和处理办法 */
  reason?: string;
  fix?: string;
  onDiagnose?: () => void;
}

/**
 * 从日志里挑出说明失败原因的行。脚本失败时服务端会把整段标准输出拼在一条日志后面（--- stdout(tail) --- …），
 * 那是原文，不是原因：先按行拆开、切掉拼接的部分。脚本自己写了「[拦住]」的就只列这些，没有才退回找报错行。
 */
export function failureLines(logs: ReleaseLogEntry[], max = 4): string[] {
  const all = logs.flatMap((l) => l.message.split('\n').map((text) => ({ text: text.trim(), error: l.level === 'error' })));
  const blocked = [...new Set(all.filter((l) => l.text.startsWith('[拦住]')).map((l) => l.text))];
  if (blocked.length) return blocked.slice(0, max);
  const hits = all.filter((l) => l.error || /失败|exit=\d|error|fatal/i.test(l.text)).map((l) => briefError(l.text));
  return [...new Set(hits)].filter((m) => m && !/^[-{[]|truncated/.test(m)).slice(-max);
}

export function RunPreview({ run, targetName, live, canRollback, canRetry = true, commitMeta, busy, troubleshoot, onRetry, onRollback, onClose }: {
  run: ArchivedReleaseRun;
  targetName: string;
  /** 这一版是不是该环境现在线上的那一版 */
  live: boolean;
  canRollback: boolean;
  commitMeta?: ReleaseCommitMeta;
  /** 环境已经不在了（归档、停用）就不能重发 */
  canRetry?: boolean;
  busy: boolean;
  troubleshoot?: ReleaseTroubleshoot;
  onRetry: () => void;
  onRollback: () => void;
  onClose: () => void;
}): JSX.Element {
  const [logs, setLogs] = useState<ReleaseLogEntry[]>(run.logs || []);
  const [complete, setComplete] = useState(run.archive?.location !== 'pruned');
  /* 从第几行开始有：由服务端判定，页面不自己推 */
  const [firstSeq, setFirstSeq] = useState<number>();
  const [loading, setLoading] = useState(true);
  const [raw, setRaw] = useState(false);
  const [following, setFollowing] = useState(false);
  const [toast, setToast] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    apiRequest<{ logs: ReleaseLogEntry[]; complete: boolean; firstEventSeq?: number }>(`/api/releases/runs/${encodeURIComponent(run.releaseId)}/logs`)
      .then((res) => { if (!alive) return; if (res.logs?.length) setLogs(res.logs); setComplete(res.complete !== false); setFirstSeq(res.firstEventSeq); })
      .catch(() => { if (alive) setComplete(false); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [run.releaseId]);

  const failed = isReleaseFailed(run.status);
  const done = run.status === 'success' || run.status === 'rollback_success';
  const progress = resolveReleaseSteps({ ...run, logs });
  const steps: ReleaseLogStep[] = useMemo(() => progress.steps.map((s) => ({
    id: s.id, label: stepTitle(s.id, s.label), state: s.state, durationMs: stepMs(run.progress?.steps?.find((x) => x.id === s.id)),
  })), [run, logs]); // eslint-disable-line react-hooks/exhaustive-deps
  const took = spanMs(run.startedAt, run.finishedAt); const duration = took === undefined ? '' : spanText(took);
  const headline = failed
    ? `发布失败 · ${steps.find((s) => s.state === 'failed')?.label || '执行中断'}`
    : done ? (live ? `线上正在跑这一版` : `曾发布成功，现在线上不是这一版`) : statusLabel(run.status);

  const failedStep = steps.find((s) => s.state === 'failed');
  const why = failed ? failureLines(logs) : [];
  const [handoff, setHandoff] = useState('');
  /* 交给智能体：把现场整理成一段可以直接粘贴的任务（环境、版本、哪一步、原因、最后 40 行），复制不了就摊开让人手动选 */
  const copyHandoff = async (): Promise<void> => {
    const text = [
      `CDS 发布失败，请帮我排查：`,
      `- 环境：${targetName}`, `- 版本：${run.commitSha.slice(0, 7)}${commitMeta?.subject ? ` ${commitMeta.subject}` : ''}`,
      `- 时间：${formatDateTime(run.startedAt)}，发起：${runActor(run)}`,
      `- 失败在：${failedStep?.label ?? '未知步骤'}`,
      troubleshoot?.liveVersion ? `- 线上现在：${troubleshoot.liveVersion}（这次没有成功）` : '',
      troubleshoot?.reason ? `- 已识别原因：${troubleshoot.reason}` : '', troubleshoot?.fix ? `- 建议处理：${troubleshoot.fix}` : '',
      `- 记录链接：${releaseRunLink(run)}`, '', '关键输出：', ...why.map((l) => `  ${l}`), '', '最后 40 行：',
      ...lastLines(logs, 40).map((l) => `  ${l}`),
    ].filter((l) => l !== '').join('\n');
    try { await navigator.clipboard.writeText(text); setToast('现场已复制，粘给智能体即可'); window.setTimeout(() => setToast(''), 2400); }
    catch { setHandoff(text); }
  };

  const copyLink = async (): Promise<void> => {
    try { await navigator.clipboard.writeText(new URL(releaseRunLink(run), window.location.origin).toString()); setToast('已复制这次发布的链接'); }
    catch { setToast('浏览器不允许复制'); }
    window.setTimeout(() => setToast(''), 2400);
  };

  return (
    <>
      <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
        <DialogContent frame aria-describedby={undefined} onOpenAutoFocus={calmOpen} className={`${SHEET} cds-surface-raised outline-none max-w-4xl`} style={{ width: 'calc(100% - 1rem)', height: 'round(down, min(88dvh, 54rem), 1px)' }}>
          <div className="flex shrink-0 flex-col gap-1 pb-2 pl-5 pr-14 pt-5 max-sm:pl-4 max-sm:pt-3" data-run-preview={run.releaseId}>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <Chip tone={failed ? 'bad' : live ? 'ok' : runTone(run.status)}>{failed ? '失败' : live ? '线上' : statusLabel(run.status)}</Chip>
              <DialogTitle className="min-w-0 break-words text-lg font-semibold leading-6">{headline}</DialogTitle>
            </div>
            <p className="min-w-0 break-words text-xs text-muted-foreground">
              <span className="cds-ident text-foreground/85">{run.commitSha.slice(0, 7)}</span>
              {commitMeta?.subject || run.subject ? ` ${commitMeta?.subject || run.subject}` : ''}
            </p>
            <p className="cds-ident text-xs text-muted-foreground">
              {targetName} · {runActor(run)} · {formatDateTime(run.startedAt)}{duration ? ` · 用时 ${duration}` : ''}
            </p>
          </div>
          <DialogBody className="flex min-h-0 scroll-py-3 flex-col gap-3 px-4 py-4 sm:px-5">
            {!complete ? (
              <p className="shrink-0 rounded-md bg-warn-soft px-3 py-2 text-xs text-warn">
                这次发布的完整原文已过保留期，下面只有当时留下的 {logs.length} 行。
              </p>
            ) : null}
            {failed ? (
              <section className="shrink-0 rounded-lg bg-bad-soft p-3 text-xs" aria-label="排查" data-troubleshoot={run.releaseId}>
                <dl className="grid gap-x-3 gap-y-1.5 grid-cols-[4rem_minmax(0,1fr)] [&_dt]:text-muted-foreground">
                  <dt>失败在</dt>
                  <dd className="min-w-0 font-medium text-bad">{failedStep ? `第 ${steps.indexOf(failedStep) + 1} 步 · ${failedStep.label}` : '执行中断'}</dd>
                  <dt>为什么</dt>
                  <dd className="min-w-0">
                    {troubleshoot?.reason ? <p className="break-words">{troubleshoot.reason}</p> : null}
                    {why.length ? <ul className="mt-0.5 flex flex-col gap-0.5">{why.map((l) => <li key={l} className="cds-ident break-all text-xs text-muted-foreground">{l}</li>)}</ul>
                      : troubleshoot?.reason ? null : <p className="text-muted-foreground">{loading ? '正在读输出…' : '输出里没有找到明确的报错行，看下方执行过程或原文。'}</p>}
                  </dd>
                  <dt>影响</dt>
                  <dd className="min-w-0">{troubleshoot?.liveVersion ? `这次没有成功，记录里的线上版本还是 ${troubleshoot.liveVersion}` : '这次没有成功，不算线上版本'}{run.autoRestoredAt ? '；已自动恢复发布前版本并复验通过' : ''}</dd>
                  {troubleshoot?.fix ? <><dt>怎么办</dt><dd className="min-w-0 break-words">{troubleshoot.fix}</dd></> : null}
                </dl>
                <div className="mt-2.5 flex flex-wrap gap-1.5 [&_button:focus-visible]:ring-inset [&_button:focus-visible]:ring-offset-0">
                  <Button size="sm" variant="soft" onClick={() => void copyHandoff()} data-action="handoff-agent"><Bot />交给智能体</Button>
                  {troubleshoot?.onDiagnose ? <Button size="sm" variant="soft" onClick={troubleshoot.onDiagnose} data-action="open-diagnosis"><Stethoscope />看诊断</Button> : null}
                  <Button size="sm" variant="soft" onClick={onRetry} disabled={busy || !canRetry}><RotateCcw />处理完重发</Button>
                </div>
                {handoff ? (
                  <label className="mt-2.5 flex flex-col gap-1 text-xs text-muted-foreground">浏览器不让复制，长按选中下面的文字：
                    <textarea readOnly value={handoff} rows={6} className="cds-ident rounded-md cds-bl-fill p-2 text-xs text-foreground" onFocus={(e) => e.currentTarget.select()} />
                  </label>
                ) : null}
              </section>
            ) : null}
            {progress.degraded ? <p className="shrink-0 text-xs text-muted-foreground">存量记录没有步骤数据，步骤按日志大致还原。</p> : null}
            {/* 手机上排查卡片很高：执行过程给一个固定高度、整页往下滚，不被挤成一条缝 */}
            <div className="flex min-h-0 flex-1 flex-col max-sm:h-[28rem] max-sm:flex-none">
            <ReleaseLogPanel
              logs={logs}
              steps={steps}
              running={false}
              label="执行过程"
              following={following}
              onToggleFollow={() => setFollowing((v) => !v)}
              onOpenRaw={() => setRaw(true)}
              truncatedBefore={complete ? undefined : firstSeq}
              emptyText={loading ? '正在读取归档…' : '这次发布没有留下输出。'}
              compact
              noKeyLines={why.length > 0}
            />
            </div>
          </DialogBody>
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 px-5 py-3 max-sm:px-4 max-sm:pb-[max(0.75rem,env(safe-area-inset-bottom))]">
            <span className="flex flex-wrap items-center gap-2">
              <Button variant="ghost" size="sm" onClick={() => void copyLink()}><Copy />复制链接</Button>
              <Button variant="ghost" size="sm" onClick={() => setRaw(true)} disabled={logs.length === 0}><ExternalLink />原文</Button>
              {toast ? <span role="status" className="text-xs text-muted-foreground">{toast}</span> : null}
            </span>
            <span className="flex flex-wrap items-center gap-2">
              {/* 失败的那次，上面排查里已经有「处理完重发」，这里不再放第二个 */}
              {failed ? null : <Button variant="soft" size="sm" onClick={onRetry} disabled={busy || !canRetry} title={canRetry ? undefined : '这个环境已经停用或归档'}><RotateCcw />重发这一版</Button>}
              {done && canRollback && !live ? <Button variant="soft" size="sm" onClick={onRollback} disabled={busy}>回到这版</Button> : null}
            </span>
          </div>
        </DialogContent>
      </Dialog>
      {raw ? <ReleaseRawLog title={`原文 · ${run.commitSha.slice(0, 7)} → ${targetName}`} subtitle={formatDateTime(run.startedAt)} logs={logs} complete={complete} loading={loading} onClose={() => setRaw(false)} /> : null}
    </>
  );
}
