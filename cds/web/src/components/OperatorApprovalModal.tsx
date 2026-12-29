/*
 * 运维操作审批全局弹窗(挂在 AppShell,任何页面都能弹)
 *
 * 2026-05-28 用户反馈:不希望进 UI 一个个点 op,要 AI 发起 + 全局弹窗 +
 * 「允许本次 / 允许本 session 所有同类 / 拒绝」三按钮。
 *
 * 工作原理:
 *   - 订阅 useCdsEvents.lastOperatorRequest(从 self.status 之外的 operator.*
 *     事件投影来)
 *   - 看到 pending request → 显示 Modal
 *   - 用户点按钮 → POST approve/reject + 关闭 Modal
 *   - 显示 caller 来源 / op danger 等级 / args / 估时
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertTriangle, Bot, ShieldCheck, ShieldX, Wrench } from 'lucide-react';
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
  callerKey: string;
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
  sensitive: { label: '会改运行时', tone: 'text-warn', icon: <AlertTriangle className="h-4 w-4" /> },
  destructive: { label: '高危', tone: 'text-destructive', icon: <ShieldX className="h-4 w-4" /> },
};

export function OperatorApprovalModal({ onInboxChange, openRequest }: {
  onInboxChange: (inbox: OperatorInbox) => void;
  openRequest?: { id: string };
}): JSX.Element | null {
  const [pending, setPending] = useState<PendingRequest | null>(null);
  const [busy, setBusy] = useState(false);
  const [requests, setRequests] = useState<PendingRequest[]>([]);
  const [actionError, setActionError] = useState('');
  // 关闭只表示稍后处理，不改变服务端审批状态；当前控制台会话不再自动抢焦点。
  const deferred = useRef(new Set<string>());
  const unknownResults = useRef(new Set<string>());
  const [refreshError, setRefreshError] = useState('');
  const [refreshGate] = useState(() => createApprovalPollingGate<{ pending: PendingRequest[]; alerts?: OperatorAlert[] }>());
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const refresh = useCallback(async (fresh = false) => {
    // 仅能用写入结束后发出的新 GET 核验该次操作。
    const checkingIds = fresh ? new Set(unknownResults.current) : new Set<string>();
    try {
      const read = (signal: AbortSignal) => apiRequest<{ pending: PendingRequest[]; alerts?: OperatorAlert[] }>(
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
        pending: list.map(({ id, opName, requestedAt }) => ({ id, opName, requestedAt })),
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
  const initPreview = pending.opId === 'database.sqlserver-preview';
  const restoreLogs = pending.opId === 'release.restore-logs';
  const index = pending.opId === 'maintenance.build-index' ? pending.args : undefined;
  const visibleArgs = pending.args && Object.fromEntries(Object.entries(pending.args).filter(([key]) => key !== 'databaseTarget'));

  return (
    <Dialog open={!!pending} onOpenChange={(open) => { if (!open) deferPending(); }}>
      <DialogContent
        className="max-w-2xl overflow-hidden"
        style={{ maxHeight: 'min(47.5rem, calc(100dvh - 2rem))' }}
      >
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="h-5 w-5 text-warn" />
            需要你的明确授权
          </DialogTitle>
          <DialogDescription>
            {requests.length > 1
              ? `共 ${requests.length} 笔待授权。请核对当前申请编号后再决定。`
              : 'AI 智能体正在等待你决定是否执行运维操作'}
          </DialogDescription>
        </DialogHeader>

        <div className="rounded-lg border border-warn/35 bg-warn-soft p-4">
          <div className="flex items-start gap-3">
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-warn-soft">
              <Bot className="h-5 w-5 text-warn" />
            </div>
            <div className="min-w-0 text-sm">
              <div className="font-semibold text-foreground">
                {pending.requestedBy} 请求执行“{pending.opName}”
              </div>
              <div className="mt-1 text-xs leading-5 text-muted-foreground">
                发起者：<code className="font-mono">{pending.requestedBy}</code>
            {pending.requestedFromIp ? <> · IP <code className="font-mono">{pending.requestedFromIp}</code></> : null}
              </div>
            </div>
          </div>
        </div>

        <div className="space-y-3">
          <div className="cds-surface-sunken cds-hairline rounded-md p-3">
            <div className="mb-2 flex items-center gap-2">
              <Wrench className="h-4 w-4 text-muted-foreground" />
              <span className="text-sm font-semibold">{pending.opName}</span>
              <span className={`ml-auto inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[0.6875rem] ${meta.tone}`}>
                {meta.icon}
                {restoreLogs ? '补写日志' : meta.label}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-3 gap-y-1 break-all text-xs text-muted-foreground">
              <code className="font-mono">{pending.opId}</code>
              <span>申请编号 <code className="select-all font-mono">{pending.id}</code></span>
            </div>
            {target ? <p className="mt-2 break-words text-xs" role="note">
              {createDatabase ? '仅创建 SQL Server 数据库' : '审批目标 · ' + target.runtime} · {target.database}{target.port ? ' · 端口 ' + target.port : ''} · 实例 {target.containerId?.slice(0, 12)}
            </p> : null}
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
            </div> : restoreLogs ? <LogRestoreSummary args={pending.args ?? {}} /> : visibleArgs && Object.keys(visibleArgs).length > 0 ? (
              <details className="mt-2" open={pending.opId.startsWith('database.') ? true : undefined}>
                <summary className="cursor-pointer text-xs text-foreground/70">参数</summary>
                <pre className="mt-1 max-h-40 whitespace-pre-wrap break-words overflow-auto rounded bg-background/50 p-2 text-[0.625rem]">
                  {JSON.stringify(visibleArgs, null, 2)}
                </pre>
              </details>
            ) : null}
          </div>

          <p className="text-xs leading-5 text-muted-foreground">
            关闭会收起当前这批提醒，不会批准或拒绝。可从信息中心按编号逐笔处理。<br />
            选择「<strong>允许本次</strong>」只放行这一次请求。<br />
            {index ? '完成后会回读索引并保留审计。结果未确认时请先查看建索引记录。' :
              restoreLogs ? '仅补回缺失的日志前缀。请核对备份来源、发布编号、行号及摘要。主控重启后需要重新提交原文。' :
              upgrade ? '批准后 24 小时内可交付一次迁移连接。批准不会自动部署。核验通过后，项目成员可按表查看 7 天。' :
              initPreview ? '迁移成功后，项目成员可按表查看 7 天。请确认业务配置、数据库和登录名均已隔离。批准后 24 小时内可交付迁移配置。不会自动部署或开启迁移，窗口结束后需撤回迁移权限。' :
              createDatabase ? '建库仅限本次。建表、写入数据和开放公网访问均不在本次授权范围内。' :
              <>选择「<strong>授权 7 天</strong>」仅放行接下来 7 天内同一发起方、同一操作且参数完全相同的请求。更换目标或 SQL 需要重新批准。</>}
          </p>
        </div>

        {pendingUnconfirmed ? <p role="alert" className="text-sm text-destructive">操作结果尚未确认：{actionError || '正在核验服务端实际状态'}。正在重新读取实际状态；确认仍待处理后才能再次决定。<Button type="button" variant="outline" size="sm" className="ml-2" onClick={() => void refresh(true)}>确认实际状态</Button></p> : null}
        <DialogFooter className="flex-wrap gap-2">
          <Button type="button" variant="ghost" onClick={deferPending} disabled={busy}>
            稍后处理
          </Button>
          <Button type="button" variant="outline" onClick={reject} disabled={busy || pendingUnconfirmed}>
            拒绝
          </Button>
          {!createDatabase && !initPreview && !upgrade && !restoreLogs && !index && <Button
            type="button"
            variant={pending.opDanger === 'destructive' ? 'destructive' : 'outline'}
            onClick={() => approve('session')}
            disabled={busy || pendingUnconfirmed}
          >
            授权 7 天
          </Button>}
          <Button type="button" variant="default" onClick={() => approve('once')} disabled={busy || pendingUnconfirmed}>
            允许本次
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
