import { useEffect, useState } from 'react';
import {
  RefreshCw,
  Trash2,
  ExternalLink,
  GitPullRequest,
  GitPullRequestClosed,
  GitMerge,
  AlertTriangle,
  FileText,
  History,
  ChevronDown,
} from 'lucide-react';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { usePrReviewStore } from './usePrReviewStore';
import { AlignmentPanel } from './AlignmentPanel';
import { SummaryPanel } from './SummaryPanel';
import { PrRawContentModal } from './PrRawContentModal';
import { PrHistoryModal } from './PrHistoryModal';
import type { PrReviewItemDto, PrReviewState } from '@/services/real/prReview';

interface Props {
  item: PrReviewItemDto;
}

function stateVisual(state: PrReviewState | string) {
  switch (state) {
    case 'merged':
      return { label: '已合并', color: 'text-purple-300 border-purple-400/30 bg-purple-400/10', Icon: GitMerge };
    case 'closed':
      return { label: '已关闭', color: 'text-red-300 border-red-400/30 bg-red-400/10', Icon: GitPullRequestClosed };
    case 'open':
    default:
      return { label: '进行中', color: 'text-emerald-300 border-emerald-400/30 bg-emerald-400/10', Icon: GitPullRequest };
  }
}

function formatDateTime(iso?: string | null) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return iso;
  }
}

/**
 * 单条 PR 卡片：
 * - 默认折叠展示基本信息
 * - 点击卡片展开详情 + 笔记编辑
 * - 刷新/删除按钮
 * - 笔记失焦自动保存（乐观更新）
 */
export function PrItemCard({ item }: Props) {
  const isMobile = useIsMobile();
  const [expanded, setExpanded] = useState(false);
  const [noteDraft, setNoteDraft] = useState(item.note ?? '');
  const [rawOpen, setRawOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);

  const refreshItem = usePrReviewStore((s) => s.refreshItem);
  const updateNote = usePrReviewStore((s) => s.updateNote);
  const deleteItem = usePrReviewStore((s) => s.deleteItem);
  const refreshing = usePrReviewStore((s) => s.refreshingIds.has(item.id));
  const savingNote = usePrReviewStore((s) => s.savingNoteIds.has(item.id));

  // 外部 item.note 变化时同步到本地 draft（刷新/回滚场景）
  useEffect(() => {
    setNoteDraft(item.note ?? '');
  }, [item.note]);

  const snapshot = item.snapshot;
  const visual = stateVisual(snapshot?.state ?? 'open');
  const Icon = visual.Icon;
  const hasError = !!item.lastRefreshError;

  const handleNoteBlur = () => {
    const next = noteDraft.trim() === '' ? null : noteDraft;
    if (next === (item.note ?? null)) return;
    void updateNote(item.id, next);
  };

  return (
    <div
      className={isMobile ? "mx-2 min-w-0 border-b border-token-subtle" : `rounded-xl border ${hasError ? 'border-red-500/30 bg-red-500/5' : 'border-token-subtle bg-token-nested'} transition overflow-hidden`}
    >
      {/* Header: 折叠态（点击区域 + 右上角浮动按钮）*/}
      {isMobile ? (
        <div className="py-2">
          <button type="button" onClick={() => setExpanded(v => !v)} aria-expanded={expanded}
            className="flex w-full flex-col gap-2 pt-2 text-left active:opacity-60 [overflow-wrap:anywhere]">
            <span className="flex w-full items-center gap-2 text-[13px] text-token-secondary">
              <span className="min-w-0 flex-1">{item.owner}/{item.repo} <b>#{item.number}</b></span>
              <span className="inline-flex shrink-0 items-center gap-1 font-medium"
                style={{ color: snapshot?.state === 'closed' ? 'var(--accent-fg-danger)' : snapshot?.state === 'merged' ? 'var(--accent-fg-violet)' : 'var(--accent-fg-success)' }}>
                <Icon size={15} />{snapshot ? visual.label : '等待同步'}
              </span>
              <ChevronDown size={16} className={expanded ? 'rotate-180' : ''} />
            </span>
            <span className={`text-[16px] font-semibold leading-snug text-token-primary ${expanded ? '' : 'line-clamp-2'}`}>
              {snapshot?.title ?? '尚未拉取到标题'}
            </span>
            {hasError && <span className="text-sm text-[color:var(--accent-fg-danger)]">刷新异常，展开查看原因</span>}
            {snapshot && <span className="flex flex-wrap gap-x-3 gap-y-1 text-[13px] text-token-secondary">
              {snapshot.authorLogin && <span>{snapshot.authorLogin}</span>}
              <span>{snapshot.changedFiles} 个文件</span>
              <span className="tabular-nums"><span className="text-[color:var(--accent-fg-success)]">+{snapshot.additions}</span> −{snapshot.deletions}</span>
            </span>}
          </button>
          <div className="flex items-center justify-between gap-2 text-[13px] text-token-muted">
            <span>更新 {formatDateTime(item.updatedAt)}</span>
            <button type="button" className="inline-flex min-h-11 shrink-0 items-center gap-1 text-token-secondary active:opacity-60" onClick={() => setHistoryOpen(true)}>
              <History size={14} />历史
            </button>
          </div>
        </div>
      ) : (
      <div className="relative">
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="w-full px-5 py-4 pr-16 text-left hover-bg-soft transition"
        >
          <div className="flex items-start gap-3">
            <Icon size={18} className={visual.color.split(' ')[0] + ' mt-1 shrink-0'} />
            <div className="flex-1 min-w-0">
              <div className="flex items-center gap-2 text-xs text-token-secondary">
                <span className="font-mono">
                  {item.owner}/{item.repo}#{item.number}
                </span>
                <span className={`px-2 py-0.5 rounded-md border text-[11px] ${visual.color}`}>
                  {visual.label}
                </span>
                {hasError && (
                  <span className="flex items-center gap-1 text-red-300">
                    <AlertTriangle size={12} />
                    刷新异常
                  </span>
                )}
              </div>
              <div className="mt-1 text-sm font-semibold text-token-primary truncate">
                {snapshot?.title ?? '（尚未拉取到标题）'}
              </div>
              {hasError && (
                <div className="mt-1 text-xs text-red-300/80 truncate">
                  {item.lastRefreshError}
                </div>
              )}
              <div className="mt-1 flex items-center gap-3 text-xs text-token-muted">
                {snapshot?.authorLogin && <span>作者 {snapshot.authorLogin}</span>}
                {snapshot && (
                  <span>
                    +{snapshot.additions} / -{snapshot.deletions} · {snapshot.changedFiles} files
                  </span>
                )}
                <span>更新 {formatDateTime(item.updatedAt)}</span>
              </div>
            </div>
          </div>
        </button>

        {/* 右上角悬浮按钮：GitHub 历史记录
            stopPropagation 是必须的 —— 否则点击会穿透到外层按钮触发折叠/展开 */}
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setHistoryOpen(true);
          }}
          title="查看 GitHub 审查历史（commits / reviews / comments / CI）"
          className="absolute top-3 right-3 flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-violet-500/15 text-[color:var(--accent-fg-violet)] text-xs hover:bg-violet-500/25 transition"
        >
          <History size={13} />
          历史
        </button>
      </div>
      )}

      {/* Expanded: 详情 + 笔记 */}
      {expanded && (
        <div className="md:px-5 pb-5 max-md:[overflow-wrap:anywhere] border-t border-token-subtle">
          {/* 元数据网格 */}
          <div className="grid grid-cols-2 md:grid-cols-3 gap-3 mt-4 text-xs">
            <div>
              <div className="text-token-muted">PR 创建</div>
              <div className="text-token-primary">{formatDateTime(snapshot?.createdAt)}</div>
            </div>
            <div>
              <div className="text-token-muted">合并时间</div>
              <div className="text-token-primary">{formatDateTime(snapshot?.mergedAt)}</div>
            </div>
            <div>
              <div className="text-token-muted">最近刷新</div>
              <div className="text-token-primary">{formatDateTime(item.lastRefreshedAt)}</div>
            </div>
            {snapshot?.labels && snapshot.labels.length > 0 && (
              <div className="col-span-full">
                <div className="text-token-muted mb-1">标签</div>
                <div className="flex flex-wrap gap-1">
                  {snapshot.labels.map((l) => (
                    <span key={l} className="px-2 py-0.5 rounded-md bg-token-nested text-token-primary text-[11px]">
                      {l}
                    </span>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* 错误提示 */}
          {hasError && (
            <div className="mt-4 rounded-lg bg-red-500/10 p-3 text-xs text-[color:var(--accent-fg-danger)]">
              <div className="font-semibold mb-1">最近刷新错误</div>
              <div className="md:text-red-200/80">{item.lastRefreshError}</div>
            </div>
          )}

          {/* 笔记 */}
          <div className="mt-4">
            <div className="flex items-center justify-between text-xs text-token-muted mb-1.5">
              <span>我的笔记（Markdown，失焦自动保存）</span>
              {savingNote && (
                <span className="flex items-center gap-1">
                  <MapSpinner size={10} />
                  保存中
                </span>
              )}
            </div>
            <textarea
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              onBlur={handleNoteBlur}
              aria-label="我的笔记"
              placeholder="写下你的审查想法..."
              rows={4}
              className="w-full px-3 py-2 rounded-lg bg-token-nested border border-token-subtle text-token-primary placeholder-token-muted text-base md:text-sm focus:border-[var(--border-hover)] focus:outline-none resize-none"
            />
          </div>

          {/* AI 变更摘要（档 1）*/}
          <div className="mt-4">
            <SummaryPanel itemId={item.id} cached={item.summaryReport} />
          </div>

          {/* AI 对齐度检查（档 3）*/}
          <div className="mt-3">
            <AlignmentPanel itemId={item.id} cached={item.alignmentReport} />
          </div>

          {/* 操作 */}
          <div className="mt-4 flex items-center gap-2 max-md:grid max-md:grid-cols-2 max-md:[&>*]:min-h-11 max-md:[&>*]:justify-center max-md:[&>*]:px-1">
            <button
              type="button"
              onClick={() => setRawOpen(true)}
              disabled={!snapshot}
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-sky-500/15 text-[color:var(--accent-fg-blue)] text-xs hover:bg-sky-500/25 disabled:opacity-40 disabled:cursor-not-allowed transition"
              title={snapshot ? '查看 PR 描述和变更文件' : '尚未拉取到 PR 内容'}
            >
              <FileText size={14} />
              查看原文
            </button>
            <button
              type="button"
              onClick={() => void refreshItem(item.id)}
              disabled={refreshing}
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-token-nested text-token-primary text-xs hover-bg-soft disabled:opacity-50 transition"
            >
              {refreshing ? <MapSpinner size={14} /> : <RefreshCw size={14} />}
              刷新
            </button>
            <a
              href={item.htmlUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="flex items-center gap-2 px-3 py-2 rounded-lg bg-token-nested text-token-primary text-xs hover-bg-soft transition"
            >
              <ExternalLink size={14} />
              在 GitHub 打开
            </a>
            <div className="flex-1 max-md:hidden" />
            <button
              type="button"
              onClick={() => {
                if (window.confirm('删除这条 PR 记录？')) {
                  void deleteItem(item.id);
                }
              }}
              className="flex items-center gap-2 px-3 py-2 rounded-lg text-[color:var(--accent-fg-danger)] text-xs hover:bg-red-500/10 transition"
            >
              <Trash2 size={14} />
              删除
            </button>
          </div>
        </div>
      )}

      {rawOpen && <PrRawContentModal itemId={item.id} onClose={() => setRawOpen(false)} />}
      {historyOpen && (
        <PrHistoryModal
          itemId={item.id}
          htmlUrl={item.htmlUrl}
          onClose={() => setHistoryOpen(false)}
        />
      )}
    </div>
  );
}
