import { useCallback, useMemo, useState } from 'react';
import { CheckCircle2, Copy, GitCommitHorizontal, Loader2, Lock, Play, RefreshCw, RotateCcw, Search, Unlock } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { apiRequest, ApiError } from '@/lib/api';
import { copyTextToClipboard } from '@/lib/clipboard';
import { useDrawerRead } from '../useDrawerRead';

export interface BranchGitCommitItem {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

interface GitLogResponse {
  commits: BranchGitCommitItem[];
}

function shortSha(value?: string | null): string {
  return (value || '').trim().slice(0, 7);
}

export function isSameCommitSha(a?: string | null, b?: string | null): boolean {
  const left = (a || '').trim().toLowerCase();
  const right = (b || '').trim().toLowerCase();
  if (!left || !right) return false;
  return left === right || left.startsWith(right) || right.startsWith(left);
}

function formatCommitTime(value?: string | null): string {
  if (!value) return '时间未知';
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleString('zh-CN', {
    hour12: false,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export function BranchCommitsLedger({
  projectId,
  branchId,
  canManageConsole,
  runningCommitSha,
  targetCommitSha,
  githubCommitSha,
  pinnedCommit,
  actionBusy,
  onChanged,
  onRedeploy,
  onToast,
}: {
  projectId: string;
  branchId: string;
  canManageConsole: boolean;
  runningCommitSha?: string | null;
  targetCommitSha?: string | null;
  githubCommitSha?: string | null;
  pinnedCommit?: string | null;
  actionBusy?: boolean;
  onChanged: () => Promise<unknown> | void;
  onRedeploy?: () => void;
  onToast?: (message: string) => void;
}): JSX.Element {
  const scope = useMemo(() => ({ projectId, branchId, canManageConsole }), [projectId, branchId, canManageConsole]);
  const gitLog = useDrawerRead<GitLogResponse>(
    scope,
    branchId ? `/api/branches/${encodeURIComponent(branchId)}/git-log?count=15` : null,
  );
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState(false);
  const [confirmHash, setConfirmHash] = useState<string | null>(null);
  const [confirmUnpin, setConfirmUnpin] = useState(false);
  const [mutatingHash, setMutatingHash] = useState<string | null>(null);
  const [unpinning, setUnpinning] = useState(false);

  const commits = gitLog.data?.commits ?? [];
  const headSha = targetCommitSha || githubCommitSha || commits[0]?.hash || null;
  const runningCommitIndex = useMemo(
    () => (runningCommitSha ? commits.findIndex((item) => isSameCommitSha(item.hash, runningCommitSha)) : -1),
    [commits, runningCommitSha],
  );
  const runningCommitNotInLocalLog = Boolean(
    runningCommitSha && commits.length > 0 && runningCommitIndex === -1,
  );
  const hasVersionDrift = Boolean(
    !pinnedCommit && runningCommitSha && headSha && !isSameCommitSha(runningCommitSha, headSha),
  );

  const filteredCommits = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return commits;
    return commits.filter((item) => (
      item.hash.toLowerCase().includes(keyword)
      || item.subject.toLowerCase().includes(keyword)
      || item.author.toLowerCase().includes(keyword)
      || item.date.toLowerCase().includes(keyword)
    ));
  }, [commits, query]);

  const visibleCommits = useMemo(() => {
    if (expanded || query.trim()) return filteredCommits;
    const topFive = filteredCommits.slice(0, 5);
    if (runningCommitIndex >= 5 && filteredCommits[runningCommitIndex]) {
      return [...topFive, filteredCommits[runningCommitIndex]];
    }
    return topFive;
  }, [expanded, filteredCommits, query, runningCommitIndex]);

  const pinToCommit = useCallback(async (commit: BranchGitCommitItem) => {
    if (!canManageConsole || mutatingHash || unpinning) return;
    setMutatingHash(commit.hash);
    try {
      const res = await apiRequest<{ message?: string; pinnedCommit?: string }>(
        `/api/branches/${encodeURIComponent(branchId)}/checkout/${encodeURIComponent(commit.hash)}`,
        { method: 'POST' },
      );
      setConfirmHash(null);
      onToast?.(res.message || `已锁定到提交 ${shortSha(commit.hash)}，重新部署后生效`);
      await onChanged();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`锁定提交失败：${message}`);
    } finally {
      setMutatingHash(null);
    }
  }, [branchId, canManageConsole, mutatingHash, onChanged, onToast, unpinning]);

  const restoreHead = useCallback(async () => {
    if (!canManageConsole || mutatingHash || unpinning) return;
    setUnpinning(true);
    try {
      const res = await apiRequest<{ message?: string }>(
        `/api/branches/${encodeURIComponent(branchId)}/unpin`,
        { method: 'POST' },
      );
      setConfirmUnpin(false);
      onToast?.(res.message || '已解除提交锁定并切回最新 HEAD，重新部署后生效');
      await onChanged();
    } catch (err) {
      const message = err instanceof ApiError ? err.message : String(err);
      onToast?.(`恢复最新提交失败：${message}`);
    } finally {
      setUnpinning(false);
    }
  }, [branchId, canManageConsole, mutatingHash, onChanged, onToast, unpinning]);

  return (
    <section
      className="overflow-hidden rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-raised))]"
      data-testid="branch-commits-ledger"
    >
      <header className="flex flex-wrap items-center justify-between gap-3 border-b border-[hsl(var(--hairline))] px-4 py-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <GitCommitHorizontal className="h-4 w-4 shrink-0 text-muted-foreground" />
            <h4 className="text-sm font-semibold">代码提交与版本锁定</h4>
            {runningCommitSha ? (
              <span className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.6875rem] text-muted-foreground">
                当前运行 {shortSha(runningCommitSha)}
              </span>
            ) : null}
            {pinnedCommit ? (
              <span className="inline-flex items-center gap-1 rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 font-mono text-[0.6875rem] font-medium text-warn">
                <Lock className="h-3 w-3" />
                已锁定 {shortSha(pinnedCommit)}
              </span>
            ) : runningCommitIndex > 0 ? (
              <span className="rounded border border-info/35 bg-info-soft px-1.5 py-0.5 font-mono text-[0.6875rem] text-info">
                当前运行落后 {runningCommitIndex} 个提交
              </span>
            ) : hasVersionDrift && headSha ? (
              <span className="rounded border border-info/35 bg-info-soft px-1.5 py-0.5 font-mono text-[0.6875rem] text-info">
                远端最新 {shortSha(headSha)}
              </span>
            ) : runningCommitSha ? (
              <span className="inline-flex items-center gap-1 rounded border border-ok/30 bg-ok-soft px-1.5 py-0.5 text-[0.6875rem] text-ok">
                <CheckCircle2 className="h-3 w-3" />
                与最新提交同步
              </span>
            ) : null}
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {pinnedCommit
              ? '当前分支已固定在指定历史提交；解除锁定前不会随远端推送前移。'
              : '支持按提交历史精确锁定或回退分支工作区代码，锁定后重新部署即可按该版本运行。'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canManageConsole && pinnedCommit ? (
            confirmUnpin ? (
              <div className="flex items-center gap-1.5 rounded-md border border-warn/40 bg-warn-soft px-2 py-1 text-xs">
                <span className="text-warn">确认切回最新 HEAD？</span>
                <Button
                  type="button"
                  size="sm"
                  variant="default"
                  disabled={unpinning}
                  onClick={() => void restoreHead()}
                >
                  {unpinning ? <Loader2 className="animate-spin" /> : <Unlock />}
                  确认恢复
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setConfirmUnpin(false)}>
                  取消
                </Button>
              </div>
            ) : (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={unpinning}
                onClick={() => setConfirmUnpin(true)}
              >
                <RotateCcw />
                恢复最新提交
              </Button>
            )
          ) : null}
          {canManageConsole && (hasVersionDrift || (pinnedCommit && !isSameCommitSha(runningCommitSha, pinnedCommit))) && onRedeploy ? (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={Boolean(actionBusy)}
              onClick={onRedeploy}
              title="按目标提交重新构建并启动当前分支"
            >
              <Play />
              部署目标提交
            </Button>
          ) : null}
          <Button
            type="button"
            size="sm"
            variant="ghost"
            onClick={() => void gitLog.refresh()}
            disabled={gitLog.pending}
            title="刷新 Git 提交历史"
          >
            <RefreshCw className={gitLog.pending ? 'animate-spin' : undefined} />
            刷新
          </Button>
        </div>
      </header>

      {runningCommitNotInLocalLog && runningCommitSha ? (
        <div className="border-b border-[hsl(var(--hairline))] bg-info-soft/60 px-4 py-2 text-xs text-foreground/85">
          当前运行提交 <code className="font-mono font-semibold">{shortSha(runningCommitSha)}</code> 不在最近 {commits.length} 条提交范围内（可能落后超过 {commits.length} 个提交，或远端新推送尚未拉取）。
        </div>
      ) : null}

      {commits.length > 3 ? (
        <div className="border-b border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/35 px-4 py-2">
          <div className="relative">
            <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" />
            <input
              type="text"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="按 SHA、提交说明或作者过滤提交…"
              className="h-8 w-full rounded-md border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-base))] pl-8 pr-3 text-xs outline-none focus:border-primary"
              spellCheck={false}
            />
          </div>
        </div>
      ) : null}

      {gitLog.pending && commits.length === 0 ? (
        <div className="p-4">
          <ContentLoading label="读取 Git 提交历史" variant="rows" />
        </div>
      ) : gitLog.error && commits.length === 0 ? (
        <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-xs text-muted-foreground">
          <span>提交历史暂未就绪：{gitLog.error}</span>
          <Button type="button" size="sm" variant="outline" onClick={() => void gitLog.refresh()}>
            重试
          </Button>
        </div>
      ) : filteredCommits.length === 0 ? (
        <div className="px-4 py-5 text-center text-xs text-muted-foreground">
          {query.trim() ? '没有匹配的 Git 提交记录。' : '当前分支暂无本地工作区提交记录，首次拉取或部署后将展示最近提交。'}
        </div>
      ) : (
        <>
          <div className="divide-y divide-[hsl(var(--hairline))]">
            {visibleCommits.map((commit, index) => {
              const isRunning = isSameCommitSha(commit.hash, runningCommitSha);
              const isPinned = isSameCommitSha(commit.hash, pinnedCommit);
              const isHead = index === 0 && !query.trim() && isSameCommitSha(commit.hash, headSha);
              const confirming = confirmHash === commit.hash;
              const busy = mutatingHash === commit.hash;
              return (
                <div key={commit.hash} className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <code className="rounded border border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))] px-1.5 py-0.5 font-mono text-[0.6875rem] font-semibold text-foreground">
                        {shortSha(commit.hash)}
                      </code>
                      {isRunning ? (
                        <span className="rounded border border-ok/35 bg-ok-soft px-1.5 py-0.5 text-[0.6875rem] font-medium text-ok">
                          当前运行
                        </span>
                      ) : null}
                      {isPinned ? (
                        <span className="rounded border border-warn/40 bg-warn-soft px-1.5 py-0.5 text-[0.6875rem] font-medium text-warn">
                          已锁定
                        </span>
                      ) : null}
                      {isHead && !isRunning ? (
                        <span className="rounded border border-info/35 bg-info-soft px-1.5 py-0.5 text-[0.6875rem] text-info">
                          最新 HEAD
                        </span>
                      ) : null}
                      <span className="min-w-0 truncate font-medium text-foreground" title={commit.subject}>
                        {commit.subject || '（无提交标题）'}
                      </span>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-[0.6875rem] text-muted-foreground">
                      <span>{commit.author || '未知作者'}</span>
                      <span>{formatCommitTime(commit.date)}</span>
                    </div>
                  </div>

                  <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      title={`复制完整提交号 ${commit.hash}`}
                      onClick={() => {
                        void copyTextToClipboard(commit.hash)
                          .then(() => onToast?.(`已复制提交 ${shortSha(commit.hash)}`))
                          .catch(() => onToast?.('复制失败，请手动选择复制'));
                      }}
                    >
                      <Copy />
                      复制
                    </Button>
                    {canManageConsole && !isPinned ? (
                      confirming ? (
                        <div className="flex items-center gap-1 rounded border border-warn/40 bg-warn-soft px-2 py-0.5">
                          <span className="text-[0.6875rem] text-warn">锁定到此提交？</span>
                          <Button
                            type="button"
                            size="sm"
                            variant="default"
                            disabled={busy}
                            onClick={() => void pinToCommit(commit)}
                          >
                            {busy ? <Loader2 className="animate-spin" /> : <Lock />}
                            确认
                          </Button>
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={busy}
                            onClick={() => setConfirmHash(null)}
                          >
                            取消
                          </Button>
                        </div>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={Boolean(mutatingHash || unpinning)}
                          onClick={() => setConfirmHash(commit.hash)}
                        >
                          <Lock />
                          固定到此提交
                        </Button>
                      )
                    ) : null}
                  </div>
                </div>
              );
            })}
          </div>
          {!query.trim() && filteredCommits.length > 5 ? (
            <footer className="border-t border-[hsl(var(--hairline))] bg-[hsl(var(--surface-sunken))]/30 px-4 py-2 text-right">
              <button
                type="button"
                className="text-xs font-medium text-primary hover:underline"
                onClick={() => setExpanded((prev) => !prev)}
              >
                {expanded ? '收起较早提交' : `展开全部 ${filteredCommits.length} 条提交`}
              </button>
            </footer>
          ) : null}
        </>
      )}
    </section>
  );
}
