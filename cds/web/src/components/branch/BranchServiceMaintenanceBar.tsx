import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronUp, Hammer, Loader2, Play, RotateCcw, Save, ShieldCheck, SlidersHorizontal, TerminalSquare, Wrench } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { apiRequest, ApiError } from '@/lib/api';
import { postSse } from '@/lib/sse';
import { statusClass } from '@/lib/statusStyle';
import { useDrawerRead } from '../useDrawerRead';

export interface MaintenanceServiceState {
  profileId: string;
  containerName: string;
  hostPort: number;
  status: string;
  errorMessage?: string;
}

interface ProfileOverridePayload {
  dockerImage?: string;
  command?: string;
  containerWorkDir?: string;
  containerPort?: number;
  env?: Record<string, string>;
  pathPrefixes?: string[];
  activeDeployMode?: string;
  startupSignal?: string;
  dbScope?: 'shared' | 'per-branch';
  notes?: string;
  [extraKey: string]: unknown;
}

interface MaintenanceProfileRow {
  profileId: string;
  profileName?: string;
  hasOverride?: boolean;
  override?: ProfileOverridePayload | null;
  effective?: {
    dockerImage?: string;
    command?: string;
    containerPort?: number;
    pathPrefixes?: string[];
    startupSignal?: string;
  };
}

interface RuntimeVerifyResponse {
  branch: string;
  profile: string;
  container: string;
  processStart?: string;
  latestDll?: { ts: number | null; path: string };
  latestSource?: { ts: number | null; path: string };
  recentLogs?: string;
  warnings?: string[];
}

interface ForceRebuildResponse {
  message: string;
  steps?: Array<{ step: string; ok: boolean; detail?: string }>;
}

function cleanDiagnosticLine(value: string): string {
  return value
    .replace(/^\s*[^a-zA-Z0-9\u4e00-\u9fa5/._-]+\s*/u, '')
    .trim() || value.trim();
}

function formatVerifyLines(result: RuntimeVerifyResponse): string[] {
  const lines = [
    `服务配置: ${result.profile}`,
    `目标容器: ${result.container}`,
    `进程启动: ${result.processStart || '未记录'}`,
    `最新产物: ${result.latestDll?.path || '未检测到编译产物'}`,
    `最新源码: ${result.latestSource?.path || '未检测到源码路径'}`,
  ];
  const warnings = result.warnings || [];
  if (warnings.length > 0) {
    lines.push('核验结论:');
    for (const warning of warnings) {
      lines.push(`- ${cleanDiagnosticLine(warning)}`);
    }
  } else {
    lines.push('核验结论: 容器运行产物与当前分支源码时间戳一致，未发现陈旧产物告警。');
  }
  const tail = (result.recentLogs || '').trim().split('\n').filter(Boolean).slice(-8);
  if (tail.length > 0) {
    lines.push('最近输出:');
    lines.push(...tail);
  }
  return lines;
}

function extractSseLine(event: string, data: unknown): string {
  if (typeof data === 'object' && data !== null) {
    const obj = data as Record<string, unknown>;
    if (typeof obj.title === 'string' && obj.title.trim()) return obj.title.trim();
    if (typeof obj.message === 'string' && obj.message.trim()) return obj.message.trim();
    if (typeof obj.chunk === 'string' && obj.chunk.trim()) return obj.chunk.trim();
    if (typeof obj.step === 'string' && obj.step.trim()) return obj.step.trim();
  }
  if (typeof data === 'string' && data.trim()) return data.trim();
  return event;
}

export interface RuntimeOverrideEdits {
  dockerImage: string;
  command: string;
  containerPort?: number;
  pathPrefixes: string[];
  startupSignal: string;
}

/**
 * 合并本面板负责的 5 个运行时覆写字段，完整保留 readinessProbe / dbInit / resources /
 * activeDeployMode / dbScope / env 等本面板未编辑的既有覆写字段（PUT 接口为整对象替换）。
 */
export function mergeRuntimeOverrideFields(
  existing: ProfileOverridePayload | null | undefined,
  edits: RuntimeOverrideEdits,
): ProfileOverridePayload {
  const next: ProfileOverridePayload = { ...(existing || {}) };

  if (edits.dockerImage.trim()) next.dockerImage = edits.dockerImage.trim();
  else delete next.dockerImage;

  if (edits.command.trim()) next.command = edits.command.trim();
  else delete next.command;

  if (typeof edits.containerPort === 'number' && edits.containerPort > 0) next.containerPort = edits.containerPort;
  else delete next.containerPort;

  if (edits.pathPrefixes.length > 0) next.pathPrefixes = edits.pathPrefixes;
  else delete next.pathPrefixes;

  if (edits.startupSignal.trim()) next.startupSignal = edits.startupSignal.trim();
  else delete next.startupSignal;

  // PUT /profile-overrides/:profileId 仅在请求体省略 subdomain / webEntry 时保留手动入口路由；
  // 若随整对象回传反而会绕过后端的 body.subdomain === undefined 保留分支导致路由丢失（Bugbot High）。
  delete next.subdomain;
  delete next.webEntry;

  for (const [k, v] of Object.entries(next)) {
    if (v === undefined || v === null) delete next[k];
  }
  return next;
}

export function resolveSingleServiceSseOutcome(
  events: Array<{ event: string; data: unknown }>,
  profileId: string,
): { ok: true; acceptedStatus: 'merged' | 'joined' | null } | { ok: false; message: string } {
  let terminal: 'ok' | 'failed' | null = null;
  let acceptedStatus: 'merged' | 'joined' | null = null;
  let failureDetail = '';

  for (const { event, data } of events) {
    if (event === 'error') {
      terminal = 'failed';
      const line = extractSseLine(event, data);
      if (line && line !== 'error') failureDetail = line;
    } else if (event === 'complete') {
      const obj = data && typeof data === 'object' ? (data as Record<string, unknown>) : null;
      const explicitNotOk = Boolean(obj && 'ok' in obj && !obj.ok);
      const opStatus = obj?.operationStatus;
      if (explicitNotOk || opStatus === 'failed' || opStatus === 'error' || opStatus === 'cancelled') {
        terminal = 'failed';
        const line = extractSseLine(event, data);
        if (line && line !== 'complete') failureDetail = line;
      } else {
        terminal = 'ok';
        if (opStatus === 'merged' || opStatus === 'joined') {
          acceptedStatus = opStatus;
        }
      }
    }
  }

  if (terminal === 'failed') {
    return {
      ok: false,
      message: failureDetail || `${profileId} 单服务重部署未通过，请查看诊断输出或容器日志`,
    };
  }
  if (terminal === null) {
    return {
      ok: false,
      message: `${profileId} 部署流在收到终态前中断，请查看容器日志确认状态`,
    };
  }
  return { ok: true, acceptedStatus };
}

function statusText(status: string): string {
  const map: Record<string, string> = {
    idle: '未运行',
    building: '构建中',
    starting: '启动中',
    running: '运行中',
    restarting: '重启中',
    stopping: '停止中',
    stopped: '已停止',
    error: '异常',
  };
  return map[status] || status;
}

export function BranchServiceMaintenanceBar({
  projectId,
  branchId,
  branchRunning,
  canManageConsole,
  services,
  focusProfileId,
  onFocusConsumed,
  onOpenServiceLogs,
  onBranchRefresh,
  onConfigMutated,
  onToast,
}: {
  projectId: string;
  branchId: string;
  branchRunning: boolean;
  canManageConsole: boolean;
  services: Record<string, MaintenanceServiceState>;
  focusProfileId?: string | null;
  onFocusConsumed?: () => void;
  onOpenServiceLogs?: (profileId: string) => void;
  onBranchRefresh: () => Promise<unknown> | void;
  onConfigMutated?: (reason: string) => void;
  onToast?: (message: string) => void;
}): JSX.Element | null {
  const scope = useMemo(() => ({ projectId, branchId, canManageConsole }), [projectId, branchId, canManageConsole]);
  const overridesRead = useDrawerRead<{ profiles: MaintenanceProfileRow[] }>(
    scope,
    branchId && canManageConsole ? `/api/branches/${encodeURIComponent(branchId)}/profile-overrides` : null,
  );
  const serviceList = useMemo(() => Object.values(services || {}), [services]);
  const profiles = overridesRead.data?.profiles ?? [];

  const allIds = useMemo(() => {
    const ids: string[] = [];
    for (const sv of serviceList) {
      if (sv.profileId && !ids.includes(sv.profileId)) ids.push(sv.profileId);
    }
    for (const p of profiles) {
      if (p.profileId && !ids.includes(p.profileId)) ids.push(p.profileId);
    }
    return ids;
  }, [profiles, serviceList]);

  const defaultId = useMemo(() => {
    const errored = serviceList.find((item) => item.status === 'error')?.profileId;
    return errored || allIds[0] || '';
  }, [allIds, serviceList]);

  const [selectedId, setSelectedId] = useState<string>(focusProfileId || defaultId);
  const barRef = useRef<HTMLElement | null>(null);
  const syncTimerRef = useRef<number | null>(null);
  const [justSynced, setJustSynced] = useState(false);
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [confirmCleanRebuild, setConfirmCleanRebuild] = useState(false);
  const [confirmResetOverride, setConfirmResetOverride] = useState(false);
  const [taskState, setTaskState] = useState<{
    kind: 'deploy' | 'verify' | 'rebuild';
    status: 'running' | 'done' | 'error';
    headline: string;
    lines: string[];
  } | null>(null);

  useEffect(() => () => {
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
  }, []);

  useEffect(() => {
    if (!focusProfileId || !allIds.includes(focusProfileId)) return;
    setSelectedId(focusProfileId);
    setJustSynced(true);
    if (syncTimerRef.current !== null) {
      window.clearTimeout(syncTimerRef.current);
    }
    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = null;
      setJustSynced(false);
    }, 1600);
    barRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    onFocusConsumed?.();
  }, [allIds, focusProfileId, onFocusConsumed]);

  useEffect(() => {
    if (!selectedId || !allIds.includes(selectedId)) {
      setSelectedId(defaultId);
    }
  }, [allIds, defaultId, selectedId]);

  const selectedService = serviceList.find((item) => item.profileId === selectedId) || null;
  const selectedProfile = profiles.find((item) => item.profileId === selectedId) || null;

  const [draftImage, setDraftImage] = useState('');
  const [draftCommand, setDraftCommand] = useState('');
  const [draftPort, setDraftPort] = useState('');
  const [draftPrefixes, setDraftPrefixes] = useState('');
  const [draftSignal, setDraftSignal] = useState('');
  const [savingOverride, setSavingOverride] = useState(false);

  useEffect(() => {
    setConfirmCleanRebuild(false);
    setConfirmResetOverride(false);
    const ov = selectedProfile?.override;
    setDraftImage(ov?.dockerImage ?? '');
    setDraftCommand(ov?.command ?? '');
    setDraftPort(ov?.containerPort ? String(ov.containerPort) : '');
    setDraftPrefixes((ov?.pathPrefixes ?? []).join(', '));
    setDraftSignal(ov?.startupSignal ?? '');
  }, [selectedId, selectedProfile]);

  const customFieldCount = useMemo(() => {
    const ov = selectedProfile?.override;
    if (!ov) return 0;
    let count = 0;
    if (ov.dockerImage) count += 1;
    if (ov.command) count += 1;
    if (ov.containerPort) count += 1;
    if (ov.pathPrefixes && ov.pathPrefixes.length > 0) count += 1;
    if (ov.startupSignal) count += 1;
    return count;
  }, [selectedProfile]);

  const deploySingleService = useCallback(async (profileId: string) => {
    if (!canManageConsole || !profileId) return;
    setTaskState({
      kind: 'deploy',
      status: 'running',
      headline: `正在单服务重部署 ${profileId}…`,
      lines: [],
    });
    try {
      const seenEvents: Array<{ event: string; data: unknown }> = [];
      await postSse(
        `/api/branches/${encodeURIComponent(branchId)}/deploy/${encodeURIComponent(profileId)}`,
        {},
        (event, data) => {
          seenEvents.push({ event, data });
          const line = extractSseLine(event, data);
          if (line) {
            setTaskState((prev) => prev ? {
              ...prev,
              lines: [...prev.lines.slice(-40), line],
            } : prev);
          }
        },
      );
      const outcome = resolveSingleServiceSseOutcome(seenEvents, profileId);
      if (!outcome.ok) {
        throw new Error(outcome.message);
      }
      const doneMsg = outcome.acceptedStatus === 'joined'
        ? '同一提交的部署已在进行中，本次请求已并入在途部署'
        : outcome.acceptedStatus === 'merged'
          ? '部署请求已合并，当前部署完成后自动执行'
          : `${profileId} 单服务重部署完成`;
      setTaskState((prev) => ({
        kind: 'deploy',
        status: 'done',
        headline: doneMsg,
        lines: prev?.lines.slice(-12) ?? [],
      }));
      onToast?.(doneMsg);
      await onBranchRefresh();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : err instanceof Error ? err.message : String(err);
      setTaskState((prev) => ({
        kind: 'deploy',
        status: 'error',
        headline: `${profileId} 重部署失败：${message}`,
        lines: prev?.lines ?? [],
      }));
      onToast?.(`${profileId} 重部署失败：${message}`);
    }
  }, [branchId, canManageConsole, onBranchRefresh, onToast]);

  const verifyServiceRuntime = useCallback(async (profileId: string) => {
    if (!canManageConsole || !profileId) return;
    setTaskState({
      kind: 'verify',
      status: 'running',
      headline: `正在核验 ${profileId} 容器内运行产物…`,
      lines: [],
    });
    try {
      const res = await apiRequest<RuntimeVerifyResponse>(
        `/api/branches/${encodeURIComponent(branchId)}/verify-runtime/${encodeURIComponent(profileId)}`,
        { method: 'POST' },
      );
      setTaskState({
        kind: 'verify',
        status: 'done',
        headline: `${profileId} 运行时产物核验完成`,
        lines: formatVerifyLines(res),
      });
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setTaskState({
        kind: 'verify',
        status: 'error',
        headline: `${profileId} 产物核验失败：${message}`,
        lines: [],
      });
      onToast?.(`产物核验失败：${message}`);
    }
  }, [branchId, canManageConsole, onToast]);

  const cleanRebuildService = useCallback(async (profileId: string) => {
    if (!canManageConsole || !profileId) return;
    setConfirmCleanRebuild(false);
    setTaskState({
      kind: 'rebuild',
      status: 'running',
      headline: `正在清理 ${profileId} 构建缓存并准备重建…`,
      lines: [],
    });
    try {
      const res = await apiRequest<ForceRebuildResponse>(
        `/api/branches/${encodeURIComponent(branchId)}/force-rebuild/${encodeURIComponent(profileId)}?reserveDeploy=1`,
        { method: 'POST' },
      );
      const steps = res.steps || [];
      const failed = steps.some((step) => !step.ok);
      const stepLines = steps.map((step) => `[${step.ok ? '通过' : '失败'}] ${step.step}${step.detail ? ` — ${step.detail}` : ''}`);
      if (failed) {
        setTaskState({
          kind: 'rebuild',
          status: 'error',
          headline: `${profileId} 缓存清理部分步骤未通过`,
          lines: [...stepLines, '建议检查上方失败步骤；若仅因旧容器已退出，可直接点击「单服务重部署」。'],
        });
        onToast?.(`${profileId} 清理部分失败，请查看诊断明细`);
        await onBranchRefresh();
        return;
      }
      onToast?.(`${profileId} 已清理构建缓存，开始重新部署`);
      await deploySingleService(profileId);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      setTaskState({
        kind: 'rebuild',
        status: 'error',
        headline: `${profileId} 干净重建失败：${message}`,
        lines: [],
      });
      onToast?.(`干净重建失败：${message}`);
    }
  }, [branchId, canManageConsole, deploySingleService, onBranchRefresh, onToast]);

  const saveRuntimeOverride = useCallback(async (): Promise<boolean> => {
    if (!canManageConsole || !selectedProfile) return false;
    const trimmedPort = draftPort.trim();
    let parsedPort: number | undefined;
    if (trimmedPort) {
      const num = Number.parseInt(trimmedPort, 10);
      if (!Number.isFinite(num) || num <= 0) {
        onToast?.('容器端口覆写必须是正整数');
        return false;
      }
      parsedPort = num;
    }
    const prefixes = draftPrefixes.split(',').map((item) => item.trim()).filter(Boolean);
    const merged = mergeRuntimeOverrideFields(selectedProfile.override, {
      dockerImage: draftImage,
      command: draftCommand,
      containerPort: parsedPort,
      pathPrefixes: prefixes,
      startupSignal: draftSignal,
    });

    setSavingOverride(true);
    try {
      if (Object.keys(merged).length === 0) {
        await apiRequest(
          `/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(selectedProfile.profileId)}`,
          { method: 'DELETE' },
        );
      } else {
        await apiRequest(
          `/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(selectedProfile.profileId)}`,
          { method: 'PUT', body: merged },
        );
      }
      onToast?.(`${selectedProfile.profileId} 单容器覆写已保存，重部署该服务后生效`);
      if (branchRunning) {
        onConfigMutated?.(`服务 ${selectedProfile.profileId} 的启动参数覆写已保存，需重新部署后对运行中容器生效。`);
      }
      await Promise.all([overridesRead.refresh(), onBranchRefresh()]);
      return true;
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`保存容器覆写失败：${message}`);
      return false;
    } finally {
      setSavingOverride(false);
    }
  }, [
    branchId,
    branchRunning,
    canManageConsole,
    draftCommand,
    draftImage,
    draftPort,
    draftPrefixes,
    draftSignal,
    onBranchRefresh,
    onConfigMutated,
    onToast,
    overridesRead,
    selectedProfile,
  ]);

  const resetAllOverrides = useCallback(async () => {
    if (!canManageConsole || !selectedProfile) return;
    setSavingOverride(true);
    try {
      await apiRequest(
        `/api/branches/${encodeURIComponent(branchId)}/profile-overrides/${encodeURIComponent(selectedProfile.profileId)}`,
        { method: 'DELETE' },
      );
      setConfirmResetOverride(false);
      onToast?.(`${selectedProfile.profileId} 已恢复继承项目公共配置`);
      if (branchRunning) {
        onConfigMutated?.(`服务 ${selectedProfile.profileId} 已恢复公共配置，需重部署后对运行中容器生效。`);
      }
      await Promise.all([overridesRead.refresh(), onBranchRefresh()]);
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`恢复公共配置失败：${message}`);
    } finally {
      setSavingOverride(false);
    }
  }, [branchId, branchRunning, canManageConsole, onBranchRefresh, onConfigMutated, onToast, overridesRead, selectedProfile]);

  if (!canManageConsole || allIds.length === 0) return null;

  const taskBusy = taskState?.status === 'running';

  return (
    <section
      ref={barRef}
      className={`mt-4 overflow-hidden rounded-lg border bg-[hsl(var(--surface-raised))] transition-shadow ${
        justSynced
          ? 'border-primary/50 ring-2 ring-primary/25'
          : 'border-[hsl(var(--hairline))]'
      }`}
      data-testid="service-maintenance-bar"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
        <div>
          <div className="flex items-center gap-2">
            <Wrench className="h-4 w-4 text-muted-foreground" />
            <h4 className="text-sm font-semibold">单服务精细操控与启动覆写</h4>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            无需整分支重编，可针对单个服务执行重部署、容器产物字节码核验、清缓存重建或覆写启动命令与端口。
          </p>
        </div>
        {selectedService ? (
          <span className={`rounded border px-2 py-0.5 text-xs ${statusClass(selectedService.status)}`}>
            {selectedService.profileId} · {statusText(selectedService.status)}
            {selectedService.hostPort ? ` :${selectedService.hostPort}` : ''}
          </span>
        ) : null}
      </header>

      <div className="space-y-3 p-4">
        <div className="flex flex-wrap items-center gap-2">
          {allIds.map((id) => {
            const svc = serviceList.find((item) => item.profileId === id);
            const prof = profiles.find((item) => item.profileId === id);
            const active = id === selectedId;
            const hasOv = Boolean(
              prof?.override?.command
              || prof?.override?.dockerImage
              || prof?.override?.containerPort
              || (prof?.override?.pathPrefixes && prof.override.pathPrefixes.length > 0)
              || prof?.override?.startupSignal,
            );
            return (
              <button
                key={id}
                type="button"
                onClick={() => setSelectedId(id)}
                className={`inline-flex min-h-8 items-center gap-2 rounded-md border px-3 py-1 text-xs transition-colors ${
                  active
                    ? 'border-primary bg-primary/12 font-semibold text-foreground'
                    : 'border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/50 text-muted-foreground hover:text-foreground'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    svc?.status === 'running'
                      ? 'bg-ok'
                      : svc?.status === 'error'
                        ? 'bg-destructive'
                        : 'bg-muted-foreground/45'
                  }`}
                />
                <span className="font-mono">{id}</span>
                {hasOv ? (
                  <span className="rounded border border-warn/40 bg-warn-soft px-1 py-px text-[0.625rem] text-warn">
                    覆写
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>

        {selectedService?.errorMessage ? (
          <div className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            当前服务异常：{selectedService.errorMessage}
          </div>
        ) : null}

        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={!selectedId || taskBusy}
            onClick={() => void deploySingleService(selectedId)}
            title="仅拉起或重新部署所选服务容器，不影响分支下其他正常运行的服务"
          >
            {taskBusy && taskState?.kind === 'deploy' ? <Loader2 className="animate-spin" /> : <Play />}
            单服务重部署
          </Button>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!selectedId || taskBusy}
            onClick={() => void verifyServiceRuntime(selectedId)}
            title="核验容器内进程启动时刻、编译产物时间戳与最新源码是否一致"
          >
            {taskBusy && taskState?.kind === 'verify' ? <Loader2 className="animate-spin" /> : <ShieldCheck />}
            运行时产物核验
          </Button>
          {confirmCleanRebuild ? (
            <div className="inline-flex flex-wrap items-center gap-1.5 rounded-md border border-warn/40 bg-warn-soft px-2.5 py-1 text-xs">
              <span className="text-warn">确认停止 {selectedId} 并清除 bin/obj 缓存后重建？</span>
              <Button
                type="button"
                size="sm"
                variant="default"
                disabled={taskBusy}
                onClick={() => void cleanRebuildService(selectedId)}
              >
                确认重建
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmCleanRebuild(false)}>
                取消
              </Button>
            </div>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={!selectedId || taskBusy}
              onClick={() => setConfirmCleanRebuild(true)}
              title="停止该服务容器并清理工作区编译缓存后干净重部署"
            >
              {taskBusy && taskState?.kind === 'rebuild' ? <Loader2 className="animate-spin" /> : <Hammer />}
              清理缓存重建
            </Button>
          )}
          {onOpenServiceLogs && selectedId ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => onOpenServiceLogs(selectedId)}
            >
              <TerminalSquare />
              查看容器日志
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="ml-auto"
            onClick={() => setOverrideOpen((prev) => !prev)}
          >
            <SlidersHorizontal />
            启动参数覆写{customFieldCount > 0 ? ` (${customFieldCount})` : ''}
            {overrideOpen ? <ChevronUp /> : <ChevronDown />}
          </Button>
        </div>

        {taskState ? (
          <div
            className={`rounded-md border px-3 py-2.5 text-xs ${
              taskState.status === 'error'
                ? 'border-destructive/35 bg-destructive/10 text-destructive'
                : taskState.status === 'done'
                  ? 'border-ok/30 bg-ok-soft/50 text-foreground'
                  : 'border-info/35 bg-info-soft/50 text-foreground'
            }`}
          >
            <div className="flex items-center justify-between gap-2 font-medium">
              <span className="flex items-center gap-1.5">
                {taskState.status === 'running' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                {taskState.headline}
              </span>
              {taskState.status !== 'running' ? (
                <button
                  type="button"
                  className="text-[0.6875rem] text-muted-foreground hover:text-foreground"
                  onClick={() => setTaskState(null)}
                >
                  关闭回执
                </button>
              ) : null}
            </div>
            {taskState.lines.length > 0 ? (
              <pre className="mt-2 max-h-44 overflow-auto whitespace-pre-wrap break-words rounded border border-[hsl(var(--hairline-strong))]/55 bg-[hsl(var(--code-bg))] px-3 py-2 font-mono text-xs font-medium leading-[1.45rem] text-[hsl(var(--code-fg))]">
                {taskState.lines.join('\n')}
              </pre>
            ) : null}
          </div>
        ) : null}

        {overrideOpen ? (
          <div className="rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/40 p-3">
            {overridesRead.pending && !selectedProfile ? (
              <ContentLoading label="读取服务覆写配置" variant="rows" />
            ) : !selectedProfile ? (
              <p className="text-xs text-muted-foreground">未找到该服务的构建配置记录。</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="font-medium text-foreground">
                    仅对当前分支的 <code className="font-mono">{selectedProfile.profileId}</code> 生效；留空项自动继承项目公共 BuildProfile。
                  </span>
                  {selectedProfile.hasOverride ? (
                    confirmResetOverride ? (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="text-warn">清空该容器全部分支覆写？</span>
                        <Button type="button" size="sm" variant="default" disabled={savingOverride} onClick={() => void resetAllOverrides()}>
                          确认恢复
                        </Button>
                        <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmResetOverride(false)}>
                          取消
                        </Button>
                      </span>
                    ) : (
                      <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmResetOverride(true)}>
                        <RotateCcw />
                        恢复公共配置
                      </Button>
                    )
                  ) : null}
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted-foreground">启动命令覆写 (command)</span>
                    <input
                      type="text"
                      value={draftCommand}
                      onChange={(e) => setDraftCommand(e.target.value)}
                      placeholder={selectedProfile.effective?.command || '留空继承公共启动命令'}
                      className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2.5 font-mono text-xs outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted-foreground">Docker 镜像覆写 (dockerImage)</span>
                    <input
                      type="text"
                      value={draftImage}
                      onChange={(e) => setDraftImage(e.target.value)}
                      placeholder={selectedProfile.effective?.dockerImage || '留空继承公共镜像'}
                      className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2.5 font-mono text-xs outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted-foreground">容器端口覆写 (containerPort)</span>
                    <input
                      type="text"
                      inputMode="numeric"
                      value={draftPort}
                      onChange={(e) => setDraftPort(e.target.value)}
                      placeholder={selectedProfile.effective?.containerPort ? String(selectedProfile.effective.containerPort) : '留空继承公共端口'}
                      className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2.5 font-mono text-xs outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1 text-xs">
                    <span className="text-muted-foreground">路由路径前缀 (逗号分隔)</span>
                    <input
                      type="text"
                      value={draftPrefixes}
                      onChange={(e) => setDraftPrefixes(e.target.value)}
                      placeholder={(selectedProfile.effective?.pathPrefixes || []).join(', ') || '例如 /api/, /hubs/'}
                      className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2.5 font-mono text-xs outline-none focus:border-primary"
                    />
                  </label>
                  <label className="block space-y-1 text-xs sm:col-span-2">
                    <span className="text-muted-foreground">就绪日志信号 (startupSignal，匹配到该输出即判定就绪)</span>
                    <input
                      type="text"
                      value={draftSignal}
                      onChange={(e) => setDraftSignal(e.target.value)}
                      placeholder={selectedProfile.effective?.startupSignal || '留空使用默认 HTTP 探针，例如 Listening on 或 ready in'}
                      className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] px-2.5 font-mono text-xs outline-none focus:border-primary"
                    />
                  </label>
                </div>
                <div className="flex flex-wrap items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="default"
                    disabled={savingOverride}
                    onClick={() => void saveRuntimeOverride()}
                  >
                    {savingOverride ? <Loader2 className="animate-spin" /> : <Save />}
                    保存覆写
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={savingOverride || taskBusy}
                    onClick={() => {
                      void (async () => {
                        const saved = await saveRuntimeOverride();
                        if (saved) await deploySingleService(selectedProfile.profileId);
                      })();
                    }}
                  >
                    <Play />
                    保存并重部署该服务
                  </Button>
                </div>
              </div>
            )}
          </div>
        ) : null}
      </div>
    </section>
  );
}
