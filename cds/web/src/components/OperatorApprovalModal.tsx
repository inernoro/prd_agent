/*
 * 运维操作审批全局弹窗(挂在 AppShell,任何页面都能弹)
 *
 * 2026-05-28 用户反馈:不希望进 UI 一个个点 op,要 AI 发起 + 全局弹窗 +
 * 允许本次、按同一凭据与实际参数复用、拒绝或稍后处理。
 *
 * 工作原理:
 *   - 订阅 useCdsEvents.lastOperatorRequest(从 self.status 之外的 operator.*
 *     事件投影来)
 *   - 看到 pending request → 显示 Modal
 *   - 用户点按钮 → POST approve/reject + 关闭 Modal
 *   - 显示 caller 来源 / op danger 等级 / args / 估时
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, ShieldCheck, ShieldX } from 'lucide-react';
import { operatorReview } from '../../../src/shared/operator-review';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { apiRequest, ApiError } from '@/lib/api';
import { useApprovalWakeup } from '@/hooks/useApprovalWakeup';
import { nextUnseenApproval, deferApprovalBatch, createApprovalPollingGate, type OperatorInbox, type OperatorAlert } from '@/hooks/approvalPolling';

interface PendingRequest {
  id: string;
  opId: string;
  opName: string;
  opDanger: 'safe' | 'sensitive' | 'destructive';
  args?: Record<string, unknown>;
  requestedBy: string;
  requestedFromIp?: string;
  requestedAt: string;
  purpose?: string;
  reuseNotice?: string;
  status: string;
}

function LogRestoreSummary({ args }: { args: Record<string, unknown> }) {
  // 只显示主控预检产生的核对项。即使接口将来增加字段，也不渲染日志原文。
  const windows: unknown[] = Array.isArray(args.windows) ? args.windows : [];
  return (
    <div className="mt-3 space-y-2 break-all text-xs leading-5">
      <strong>补回 {windows.length} 笔发布的 {String(args.missingLines)} 行日志</strong>
      <div className="text-muted-foreground">项目 {String(args.projectId)} · 现有日志和发布状态保持不变</div>
      {windows.map((entry, index) => {
        if (!entry || typeof entry !== 'object') return null;
        const item = entry as Record<string, unknown>;
        return (
          <section className="border-t border-border pt-2" key={index}>
            <div className="font-medium">第 {String(item.first)} 至 {String(item.last)} 行 · 末尾 {String(item.overlap)} 行已核对</div>
            <div className="select-text font-mono">发布 {String(item.releaseId)} · 目标 {String(item.targetId)}</div>
            <div className="select-text font-mono">提交 {String(item.commitSha)}</div>
            <div className="text-muted-foreground">完整日志窗口的 SHA-256</div>
            <code className="block select-all">{String(item.digest)}</code>
          </section>
        );
      })}
    </div>
  );
}

const DANGER_META: Record<string, { label: string; tone: string; icon: React.ReactNode }> = {
  safe: { label: '安全/只读', tone: 'text-ok', icon: <ShieldCheck className="h-4 w-4" /> },
  sensitive: { label: '会更改运行配置', tone: 'text-warn', icon: <AlertTriangle className="h-4 w-4" /> },
  destructive: { label: '高危', tone: 'text-destructive', icon: <ShieldX className="h-4 w-4" /> },
};

export function OperatorApprovalModal({ onInboxChange, openRequest }: {
  onInboxChange: (inbox: OperatorInbox) => void;
  openRequest?: { id: string };
}): JSX.Element | null {
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const titleRef = useRef<HTMLHeadingElement>(null);
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const [actionError, setActionError] = useState('');
  // 关闭只表示稍后处理，不改变服务端审批状态；当前控制台会话不再自动抢焦点。
  const deferred = useRef(new Set<string>());
  const unknownResults = useRef(new Set<string>());
  const [refreshError, setRefreshError] = useState('');
  const [refreshGate] = useState(() => createApprovalPollingGate<{ pending: PendingRequest[]; alerts?: OperatorAlert[]; grants?: OperatorInbox['grants'] }>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const refresh = useCallback(async (fresh = false) => {
    // 仅能用写入结束后发出的新 GET 核验该次操作。
    const checkingIds = fresh ? new Set(unknownResults.current) : new Set<string>();
    try {
      const read = (signal: AbortSignal) => apiRequest<{ pending: PendingRequest[]; alerts?: OperatorAlert[]; grants?: OperatorInbox['grants'] }>(
        '/api/cds-system/operator/requests?view=inbox', { signal });
      const result = await (fresh ? refreshGate.runFresh(read) : refreshGate.run(read));
      if (!mounted.current) return;
      setRefreshError('');
      if (checkingIds.size) { for (const id of checkingIds) unknownResults.current.delete(id); setActionError(''); }
      if (result.kind === 'forbidden') {
        setRequests([]); setPending(null); onInboxChange({ pending: [], alerts: [] }); return;
      }
      const data = result.data;
      const list = (data.pending || []).filter((r) => r.status === 'pending');
      setRequests(list);
      onInboxChange({
        pending: list.map(item => ({ id: item.id, requestedAt: item.requestedAt, purpose: item.purpose,
          opName: operatorReview(item.opId, item.args).title })),
        grants: data.grants,
        alerts: data.alerts ?? [],
      });
      const activeIds = new Set(list.map(request => request.id));
      for (const id of deferred.current) if (!activeIds.has(id)) deferred.current.delete(id);
      setPending(current => nextUnseenApproval(list, deferred.current, current?.id) ?? null);
    } catch (error) {
      if (!mounted.current) return;
      if (error instanceof ApiError && error.status === 401) { setRequests([]); setPending(null); onInboxChange({ pending: [], alerts: [] }); }
      setRefreshError(error instanceof Error ? error.message : '请求失败，请稍后重试');
    }
  }, [refreshGate, onInboxChange]);

  useApprovalWakeup('operator', refresh);
  useEffect(() => {
    if (!openRequest) return;
    setActionError('');
    // Only reopen the requested item, even if the newest item changed while the bell was open.
    setPending(requests.find(row => row.id === openRequest.id) ?? null);
    void refresh(true);
  }, [openRequest]);

  const deferPending = (): void => {
    if (busy) return;
    deferApprovalBatch(requests, deferred.current);
    setPending(null);
    setActionError('');
  };

  const approve = useCallback(async (scope: 'once' | 'session') => {
    if (!pending || busy) return;
    setBusy(true);
    setActionError('');
    try {
      await apiRequest(`/api/cds-system/operator/requests/${encodeURIComponent(pending.id)}/approve`, {
        method: 'POST',
        body: { scope },
      });
      deferred.current.add(pending.id);
      setPending(null);
      void refresh(true);
    } catch (error) {
      unknownResults.current.add(pending.id);
      setActionError(error instanceof Error ? error.message : '请求中断');
      void refresh(true);
    } finally {
      setBusy(false);
    }
  }, [pending, busy, refresh]);

  const reject = useCallback(async () => {
    if (!pending || busy) return;
    setBusy(true);
    setActionError('');
    try {
      await apiRequest(`/api/cds-system/operator/requests/${encodeURIComponent(pending.id)}/reject`, {
        method: 'POST',
      });
      deferred.current.add(pending.id);
      setPending(null);
      void refresh(true);
    } catch (error) {
      unknownResults.current.add(pending.id);
      setActionError(error instanceof Error ? error.message : '请求中断');
      void refresh(true);
    } finally {
      setBusy(false);
    }
  }, [pending, busy, refresh]);

  if (refreshError) return <section role="alert" className="fixed bottom-4 right-4 z-[80] max-w-sm rounded-lg border border-destructive/30 bg-background p-3 text-sm shadow-lg">
    <p>运维审批请求读取失败：{refreshError}</p><Button variant="outline" size="sm" className="mt-2" onClick={() => void refresh()}>重试</Button>
  </section>;
  if (!pending) return null;
  const pendingUnconfirmed = unknownResults.current.has(pending.id);
  const meta = DANGER_META[pending.opDanger] ?? DANGER_META.safe;
  const target = pending.args?.databaseTarget as { runtime?: string; database?: string; port?: number; containerId?: string; migrationLogin?: string; commitSha?: string; owner?: string } | undefined;
  const createDatabase = pending.opId === 'database.sql' && target?.runtime === 'sqlserver';
  const upgrade = pending.opId === 'database.sqlserver-upgrade' ? pending.args : undefined;
  const upgradeTarget = upgrade?.databaseTarget as { pending?: string[]; applied?: string[]; previous?: string[] } | undefined;
  const columns = Object.values((upgrade?.tables ?? {}) as Record<string, string[]>);
  const newReads = Array.isArray(upgrade?.readTables) ? upgrade.readTables.filter(t => !upgradeTarget?.previous?.includes(t)) : [];
  const retireExample = pending.opId === 'database.sqlserver-retire';
  const closeUpgrade = pending.opId === 'database.sqlserver-close';
  const addReads = pending.opId === 'database.sqlserver-reads';
  const addExamples = pending.opId === 'database.sqlserver-examples';
  const maintenance = retireExample || closeUpgrade || addReads || addExamples;
  const change = target as { previous?: string[]; businessLogin?: string; failedCommit?: string; sampleCommit?: string;
    tool?: { ref?: string; id?: string; dll?: string; registry?: boolean } } | undefined;
  const selected = pending.args?.[addExamples ? 'insertTables' : 'readTables'];
  const initPreview = pending.opId === 'database.sqlserver-preview';
  const restoreLogs = pending.opId === 'release.restore-logs';
  const index = pending.opId === 'maintenance.build-index' ? pending.args : undefined;
  const review = operatorReview(pending.opId, pending.args);
  const command = pending.opId === 'shell.run' ? pending.args?.command : pending.opId === 'database.sql' && !createDatabase ? pending.args?.sql : undefined;
  const write = pending.opId === 'database.mongo' ? pending.args?.write : undefined;
  const executable = typeof command === 'string' ? command : write ? JSON.stringify(write, null, 2) : '';
  const stamp = Date.parse(pending.requestedAt);
  const issued = Number.isFinite(stamp) ? new Date(stamp).toLocaleString('zh-CN', { hour12: false }) : '';
  const missing = !review.known || (maintenance && (!pending.purpose || !target?.database || !target.commitSha ||
    (retireExample ? !change?.sampleCommit || !pending.args?.startedAt : closeUpgrade ? !change?.failedCommit || !pending.args?.backupId || !pending.args?.failedRunId :
      !Array.isArray(selected) || !selected.length || (addExamples ? !change?.tool?.id || !change.tool.ref || !change.tool.dll || !pending.args?.expectedRows : !change?.businessLogin)))) || ((pending.opId === 'shell.run' || pending.opId === 'database.sql' && !createDatabase) && !executable.trim());

  return (
    <Dialog key={pending.id} open={!!pending} onOpenChange={(open) => { if (!open) deferPending(); }}>
      <DialogContent
        frame
        onOpenAutoFocus={event => {
          event.preventDefault();
          titleRef.current?.focus({ preventScroll: true });
        }}
        className="max-w-2xl overflow-hidden max-lg:[&_button]:min-h-[var(--cds-touch-min,3.25rem)] max-lg:[&>button]:min-w-[var(--cds-touch-min,3.25rem)] max-lg:[&>button]:top-1 max-lg:[&>button]:right-1 max-lg:[&_summary]:min-h-[var(--cds-touch-min,3.25rem)] max-lg:[&_summary]:py-3"
        style={{ maxHeight: 'min(47.5rem, calc(100dvh - 2rem))' }}
      >
        <DialogHeader className="shrink-0 px-5 pb-3 pt-5 text-left">
          <DialogTitle ref={titleRef} tabIndex={-1} className="flex flex-wrap items-center gap-2 pr-8 outline-none" aria-label={`需要你的明确授权，${review.title}，${meta.label}`}>
            {review.title}
            <span className={`inline-flex items-center gap-1 text-xs ${meta.tone}`}>
              {meta.icon}{restoreLogs ? '补写日志' : meta.label}
            </span>
          </DialogTitle>
        </DialogHeader>
        <div key={pending.id} className="min-h-0 overflow-y-auto overscroll-contain px-5 pb-1">
          <DialogDescription className="break-words text-left max-lg:text-[0.9375rem]">
            {requests.length > 1 ? `共 ${requests.length} 笔待授权 · ` : ''}
            {pending.requestedBy === 'ai' ? '智能体' : pending.requestedBy} · {issued}{!maintenance && <> · 申请编号 <code className="select-all break-all">{pending.id}</code></>}
          </DialogDescription>

          <div className="mt-3 min-w-0 space-y-3 text-sm leading-6 max-lg:text-base">
            <div className="rounded-lg bg-muted/50 px-3 py-2">
              <p className="break-words font-medium"><span className="font-normal text-muted-foreground">申请原因　</span>{pending.purpose || '发起方未说明具体原因，请先核对操作内容。'}</p>
              <p className="break-words"><span className="text-muted-foreground">执行目标　</span>{review.target}</p>
              <p><span className="text-muted-foreground">实际影响　</span>{review.impact}</p>
            </div>
            {executable && <div>
              <p className="mb-1 text-xs font-medium">{pending.opId === 'shell.run' ? '执行命令' : write ? '写入内容' : '执行 SQL'}</p>
              <pre dir="ltr" tabIndex={0} aria-label="要执行的内容" className="max-h-52 select-text overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs leading-5 max-lg:text-[0.9375rem]">{executable}</pre>
              {executable.includes('***') && <p className="text-xs text-warn">部分内容可能已隐藏。无法核对时请拒绝并要求重新申请。</p>}
            </div>}
            {missing && <p role="alert" className="text-destructive">缺少可核对的执行内容，请联系发起方重新申请。</p>}
            <div>
              {target ? <p className="mt-2 break-words text-xs" role="note">
                {createDatabase ? '仅创建 SQL Server 数据库' : '审批目标 · ' + target.runtime} · {target.database}{target.port ? ' · 端口 ' + target.port : ''} · 实例 {target.containerId?.slice(0, 12)}
              </p> : null}
              {maintenance && <div className="mt-2 space-y-1 break-all text-sm leading-5">
                {retireExample ? <>
                  <p>原任务提交 <code>{change?.sampleCommit}</code></p>
                  <p>原任务开始于 {new Date(Number(pending.args?.startedAt)).toLocaleString('zh-CN', { hour12: false })}。请另核对样本数量和业务回读。</p>
                </> : closeUpgrade ? <>
                  <p>失败的部署 <code>{String(pending.args?.failedRunId)}</code> · <code>{change?.failedCommit}</code></p>
                  <p>保留备份 <code>{String(pending.args?.backupId)}</code>。不会还原数据库或重放迁移。</p>
                  <p>结构核对不包含业务行，请先确认原样本和未完成写入。</p>
                </> : <>
                  {addExamples ? <>
                    <p className="break-words">仅执行一次 <code>dotnet {change?.tool?.dll} examples</code></p>
                    {change?.tool?.registry && <p>批准后从项目 CNB 仓库拉取，核对摘要和入口后才创建临时账号。</p>}
                    <p>独立镜像 <code>{change?.tool?.ref}</code> · <code>{change?.tool?.id}</code></p>
                  </> : <p>业务账号 <code>{change?.businessLogin}</code> · 已有 {change?.previous?.length} 张表继续可读，不增加写权限。</p>}
                  <p>{addExamples ? '临时查询和新增（SELECT、INSERT）' : '新增只读'} {Array.isArray(selected) && selected.length} 张表</p>
                  <ul>{Array.isArray(selected) && selected.map(t => <li key={String(t)}><code>{String(t)}</code></li>)}</ul>
                </>}
                <p>当前提交 <code>{target?.commitSha}</code></p>
                <p>申请编号 <code className="select-all">{pending.id}</code></p>
              </div>}
              {upgrade && <div className="mt-2 space-y-1 break-words text-sm leading-5">
                <p className="break-all">{String(upgrade.projectId)} · {String(upgrade.branchId)} · {String(upgrade.profileId)}</p>
                <p>原库已应用 {upgradeTarget?.applied?.length} 条迁移。本次追加 <strong>{upgradeTarget?.pending?.length} 条</strong>，目标为 {columns.length} 张表、{columns.reduce((n, c) => n + c.length, 0)} 列。</p>
                <p className="break-all">待执行 <code>{upgradeTarget?.pending?.join('、')}</code></p>
                <p className="break-all">新增可读表 <code>{newReads.join('、') || '无'}</code></p>
                <p className="break-all">仅提交 <code>{target?.commitSha}</code> 可执行。部署时先备份并校验原库，关闭种子，由应用执行迁移。</p>
                <details>
                  <summary className="cursor-pointer text-xs">核对已有读权和目标结构</summary>
                  <p className="break-all">已有可读表 {upgradeTarget?.previous?.join('、')}</p>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all text-xs">{JSON.stringify(upgrade.tables, null, 2)}</pre>
                </details>
              </div>}
              {initPreview && <div className="mt-2 space-y-1 break-all text-xs leading-5">
                <p>{pending.args?.mode === 'create' ? '新建专用空库' : '使用现有空库'}，创建业务登录 <code>{String(pending.args?.login)}</code> 和迁移登录 <code>{target?.migrationLogin}</code>。</p>
                <p>归属值 <code>{target?.owner}</code></p>
                <p>仅向提交 <code>{target?.commitSha}</code> 的指定服务交付迁移连接和 Redis 配置。迁移账号可建表、修改 dbo 架构、读取及插入数据。</p>
                <p>检测到 EF 迁移后，业务账号仅获准查询 <code>{Array.isArray(pending.args?.readTables) && pending.args.readTables.join('、')}</code>。</p>
              </div>}
              {upgrade ? null : index ? <div className="mt-2 space-y-1 break-words text-sm leading-5">
                <p className="break-all">{String(index.projectId)} · {String(index.branchId)} · 库 {String(index.dbName)}</p>
                <p className="break-all"><strong>仅建 1 条</strong> <code>{String(index.indexId)}</code></p>
                <p>约 {Number(index.docCount).toLocaleString('zh-CN')} 条文档。{String(index.impact)}</p>
                <p>不删除文档，不设置过期时间，不添加唯一约束。审批时重新核实数据库容器和清单。</p>
                <details><summary className="cursor-pointer text-xs">查看索引定义与清单版本</summary>
                  <code className="block break-all text-xs">{String(index.definition)}</code>
                  <p className="break-all text-xs">服务 {String(index.profileId)} · 清单 {String(index.catalogSha)}</p>
                </details>
              </div> : restoreLogs ? <LogRestoreSummary args={pending.args ?? {}} /> : null}
            </div>
            <div className="space-y-1 text-xs leading-5 text-muted-foreground max-lg:text-[0.9375rem]">
              {pending.reuseNotice && <p className="font-medium text-foreground">{pending.reuseNotice}</p>}
              {index ? <p>完成后会回读索引并保留审计。结果未确认时请先查看建索引记录。</p> :
                restoreLogs ? <p>主控重启后需要重新提交原文。</p> :
                upgrade ? <p>批准后 24 小时内可交付一次迁移连接。核验通过后，项目成员可按表查看 7 天。</p> :
                initPreview ? <p>批准后 24 小时内可交付迁移配置，不会自动部署或开启迁移。迁移成功后，项目成员可按表查看 7 天。</p> :
                !review.once && !missing ? <p>7 天内仅同一凭据、同一目标和相同执行参数免确认。可在信息中心撤销。</p> : null}
              <p>稍后处理会收起这批提醒，仍可在信息中心查看。</p>
              <details>
                <summary className="w-fit cursor-pointer">查看请求来源</summary>
                <p className="select-text break-all font-mono">{pending.opId}{pending.requestedFromIp && ` · 来源 ${pending.requestedFromIp}`}</p>
              </details>
            </div>
          </div>

          {pendingUnconfirmed ? <p role="alert" className="text-sm text-destructive">操作结果尚未确认：{actionError || '正在核验服务端实际状态'}。正在重新读取实际状态；确认仍待处理后才能再次决定。<Button type="button" variant="outline" size="sm" className="ml-2" onClick={() => void refresh(true)}>确认实际状态</Button></p> : null}
        </div>
        <DialogFooter className="grid shrink-0 grid-cols-2 gap-2 px-5 pb-5 pt-3 sm:flex sm:flex-wrap sm:space-x-0 max-lg:[&_button]:h-auto max-lg:[&_button]:whitespace-normal max-lg:[&_button]:px-1 max-lg:[&_button]:text-[0.9375rem]">
          <Button type="button" variant="ghost" onClick={deferPending} disabled={busy}>
            稍后处理
          </Button>
          <Button type="button" variant="outline" onClick={reject} disabled={busy || pendingUnconfirmed}>
            拒绝
          </Button>
          {!review.once && !missing && <Button
            type="button"
            variant="outline"
            onClick={() => approve('session')}
            disabled={busy || pendingUnconfirmed}
          >
            <span>{review.reuseLabel}授权 7 天</span>
          </Button>}
          <Button type="button" variant="default" className={review.once || missing ? 'col-span-2' : ''} onClick={() => approve('once')} disabled={busy || pendingUnconfirmed || missing}>
            允许本次
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
