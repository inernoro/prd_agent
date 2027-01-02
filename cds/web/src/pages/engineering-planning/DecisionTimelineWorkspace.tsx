import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  ArrowRight,
  Check,
  ChevronDown,
  Flag,
  GitBranch,
  Plus,
  Search,
  Sparkles,
  X,
} from 'lucide-react';
import type {
  DecisionCategory,
  DecisionRecap,
  PlanningDecisionHistory,
  PlanningMilestone,
} from '../../../../src/shared/engineering-planning';
import { cleanPlainHeadline } from '../../../../src/shared/engineering-planning-text';
import type { PlanningInput } from './planning-ui';
import { decisionLabels } from './planning-ui';
import {
  MilestoneDossierView,
  effectiveCategory,
  initialsOf,
  isMilestoneDecision,
  shortDay,
} from './MilestoneDossierView';
import {
  CONTINUITY_ENTER_MS,
  CONTINUITY_RETURN_MS,
  SharedContinuityController,
} from './sharedContinuity';
import './decision-timeline.css';

export interface DecisionTimelineWorkspaceProps {
  history: PlanningDecisionHistory;
  projectId: string;
  demo?: boolean;
  busy?: boolean;
  submitError?: string;
  onSubmit?: (input: PlanningInput) => Promise<boolean | void> | boolean | void;
  onCurateDesign?: (designId: string) => Promise<void> | void;
  onOpenDetail: (decisionId: string) => void;
}

const DATE_SOURCE_LABELS = { decision: '拍板', acceptance: '确认', entry: '沉淀' } as const;
const CATEGORY_LABELS: Record<DecisionCategory, string> = {
  product: '产品决策',
  tech: '技术决策',
  visual: '视觉决策',
};

const normalize = (value: string) => value.normalize('NFKC').toLocaleLowerCase().trim();

function createMilestoneDraftRef(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `ui-milestone:${crypto.randomUUID()}`;
  }
  return `ui-milestone:${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function reasonPreview(reason?: string): string {
  if (!reason) return '原记录未说明原因。';
  return reason.length > 78 ? reason.match(/^[^。！？\n]+[。！？]/u)?.[0] ?? reason : reason;
}

function isCuratedDecision(row: DecisionRecap): boolean {
  return row.captureOrigin === 'curated';
}

function isCuratedMilestone(ms: PlanningMilestone): boolean {
  return ms.captureOrigin === 'curated';
}

function decisionMatchesQuery(row: DecisionRecap, query: string): boolean {
  const terms = normalize(query).split(/\s+/u).filter(Boolean);
  if (!terms.length) return true;
  const text = normalize([
    row.title,
    row.summary,
    row.rationale,
    row.chosenOption,
    row.humanQuote,
    row.tradeoff,
    row.rejectedOption,
    row.owner,
    row.agent,
    row.branch,
    row.branchTitle,
    row.id,
    row.day,
    ...(row.aliases ?? []),
    ...(row.appliesTo ?? []).map(item => item.ref),
  ].join(' '));
  return terms.every(term => text.includes(term));
}

type TimelineItem =
  | { kind: 'decision'; sortKey: string; row: DecisionRecap; rail: 'main' | 'branch' }
  | { kind: 'milestone'; sortKey: string; milestone: PlanningMilestone }
  | { kind: 'collapsed'; id: string; sortKey: string; count: number; cats: DecisionCategory[] };

export function DecisionTimelineWorkspace({
  history,
  projectId,
  demo,
  busy,
  submitError,
  onSubmit,
  onCurateDesign,
  onOpenDetail,
}: DecisionTimelineWorkspaceProps) {
  const confirmedDecisions = useMemo(
    () => history.decisions.filter(row => row.status !== 'proposed'),
    [history.decisions],
  );
  const allMilestones = history.milestones ?? [];
  const projectBranches = history.projectBranches ?? [];
  const linkedDesigns = history.designs ?? [];
  const canWrite = Boolean(!demo && onSubmit && (
    history.permissions?.includes('write') || history.permissions?.includes('propose')
  ));
  const canCurate = Boolean(!demo && onCurateDesign && (
    history.permissions?.includes('write') || history.permissions?.includes('propose')
  ) && linkedDesigns.length > 0);

  const curatedDecisionsCount = useMemo(
    () => confirmedDecisions.filter(isCuratedDecision).length,
    [confirmedDecisions],
  );
  const curatedMilestonesCount = useMemo(
    () => allMilestones.filter(isCuratedMilestone).length,
    [allMilestones],
  );
  const curatedTotalCount = curatedDecisionsCount + curatedMilestonesCount;
  const liveDecisionsCount = confirmedDecisions.length - curatedDecisionsCount;

  const [showCurated, setShowCurated] = useState(false);
  const [query, setQuery] = useState('');
  const [branchScope, setBranchScope] = useState<string>('all');
  const [layers, setLayers] = useState<Record<DecisionCategory, boolean>>(() => {
    const hasProduct = confirmedDecisions.some(d => !isCuratedDecision(d) && effectiveCategory(d) === 'product');
    return hasProduct
      ? { product: true, tech: false, visual: false }
      : { product: true, tech: true, visual: true };
  });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [engOpen, setEngOpen] = useState(false);
  const [activeMilestoneId, setActiveMilestoneId] = useState<string | null>(null);
  const [justReturnedMsId, setJustReturnedMsId] = useState<string | null>(null);

  // 添加里程碑弹窗状态
  const [addModalOpen, setAddModalOpen] = useState(false);
  const [msTitle, setMsTitle] = useState('');
  const [msGoal, setMsGoal] = useState('');
  const [msTargetDate, setMsTargetDate] = useState('');
  const [msBranchIds, setMsBranchIds] = useState<string[]>([]);
  const [msDraftRef, setMsDraftRef] = useState<string>(() => createMilestoneDraftRef());
  const [copiedPrompt, setCopiedPrompt] = useState(false);

  // 共享元素界面连续性控制器（015-ui-continuity）
  const continuityRef = useRef<SharedContinuityController | null>(null);
  if (!continuityRef.current) continuityRef.current = new SharedContinuityController();
  const outgoingRef = useRef<ReturnType<SharedContinuityController['captureOutgoing']> | null>(null);
  const pendingDurationRef = useRef<number>(CONTINUITY_ENTER_MS);
  const timelineViewRef = useRef<HTMLDivElement | null>(null);
  const dossierViewRef = useRef<HTMLDivElement | null>(null);

  // 分支滑动胶囊定位
  const chipContainerRef = useRef<HTMLDivElement | null>(null);
  const [pillStyle, setPillStyle] = useState<{ left: number; width: number; top: number; ready: boolean }>({
    left: 0,
    width: 0,
    top: 0,
    ready: false,
  });

  useEffect(() => () => {
    continuityRef.current?.cancel();
  }, []);

  useEffect(() => {
    if (!justReturnedMsId) return;
    const timer = window.setTimeout(() => setJustReturnedMsId(null), 900);
    return () => window.clearTimeout(timer);
  }, [justReturnedMsId]);

  useLayoutEffect(() => {
    if (!outgoingRef.current) return;
    const incomingEl = activeMilestoneId ? dossierViewRef.current : timelineViewRef.current;
    const snap = outgoingRef.current;
    outgoingRef.current = null;
    continuityRef.current?.playIncoming(snap, incomingEl, pendingDurationRef.current);
  }, [activeMilestoneId]);

  const originFilteredDecisions = useMemo(
    () => (showCurated ? confirmedDecisions : confirmedDecisions.filter(row => !isCuratedDecision(row))),
    [confirmedDecisions, showCurated],
  );

  const visibleMilestones = useMemo(
    () => (showCurated ? allMilestones : allMilestones.filter(ms => !isCuratedMilestone(ms))),
    [allMilestones, showCurated],
  );

  const activeMilestone = useMemo(
    () => (activeMilestoneId ? allMilestones.find(ms => ms.id === activeMilestoneId) ?? null : null),
    [activeMilestoneId, allMilestones],
  );

  // 分支筛选列表：主线 + 活跃分支
  const branchOptions = useMemo(() => {
    const map = new Map<string, { slug: string; label: string; count: number }>();
    for (const b of projectBranches) {
      if (b.isDefault) continue;
      map.set(b.branch, { slug: b.branch, label: b.label || b.branch, count: 0 });
    }
    for (const row of originFilteredDecisions) {
      if (row.track === 'branch' && row.branch) {
        const existing = map.get(row.branch);
        if (existing) existing.count += 1;
        else map.set(row.branch, { slug: row.branch, label: row.branchTitle || row.branch, count: 1 });
      }
    }
    return Array.from(map.values()).filter(b => b.count > 0 || projectBranches.some(pb => pb.branch === b.slug));
  }, [originFilteredDecisions, projectBranches]);

  const branchScopedDecisions = useMemo(() => {
    return originFilteredDecisions.filter(row => {
      if (!decisionMatchesQuery(row, query)) return false;
      if (branchScope === 'all') return true;
      if (branchScope === 'main') return (row.track ?? 'main') === 'main';
      return row.branch === branchScope || row.mergedFromBranch === branchScope;
    });
  }, [originFilteredDecisions, query, branchScope]);

  const categoryCounts = useMemo(() => {
    const counts: Record<DecisionCategory, number> = { product: 0, tech: 0, visual: 0 };
    for (const row of branchScopedDecisions) {
      counts[effectiveCategory(row)] += 1;
    }
    return counts;
  }, [branchScopedDecisions]);

  const upcomingMilestones = useMemo(
    () => visibleMilestones.filter(ms => ms.status !== 'reached'),
    [visibleMilestones],
  );
  const reachedMilestones = useMemo(
    () => visibleMilestones.filter(ms => ms.status === 'reached'),
    [visibleMilestones],
  );

  // 构建双轨时间线条目（包含已达成里程碑节点与被折叠的次要决策聚合行）
  const timelineItems = useMemo<TimelineItem[]>(() => {
    const raw: (
      | { kind: 'decision'; sortKey: string; row: DecisionRecap; visible: boolean }
      | { kind: 'milestone'; sortKey: string; milestone: PlanningMilestone }
    )[] = [];

    for (const row of branchScopedDecisions) {
      const cat = effectiveCategory(row);
      const visible = Boolean(layers[cat]);
      raw.push({ kind: 'decision', sortKey: `${row.day}T${row.createdAt?.slice(11) ?? '12:00:00'}`, row, visible });
    }
    if (!query.trim() && (branchScope === 'all' || branchScope === 'main')) {
      for (const ms of reachedMilestones) {
        const day = ms.reachedAt?.slice(0, 10) || ms.targetDate || ms.updatedAt.slice(0, 10);
        raw.push({ kind: 'milestone', sortKey: `${day}T23:59:59`, milestone: ms });
      }
    }

    raw.sort((a, b) => b.sortKey.localeCompare(a.sortKey));

    const out: TimelineItem[] = [];
    let hiddenBuf: DecisionRecap[] = [];

    const flushHidden = () => {
      if (hiddenBuf.length === 0) return;
      const cats = Array.from(new Set(hiddenBuf.map(effectiveCategory)));
      out.push({
        kind: 'collapsed',
        id: `collapsed-${hiddenBuf[0].id}`,
        sortKey: hiddenBuf[0].day,
        count: hiddenBuf.length,
        cats,
      });
      hiddenBuf = [];
    };

    for (const entry of raw) {
      if (entry.kind === 'milestone') {
        flushHidden();
        out.push(entry);
      } else if (entry.visible) {
        flushHidden();
        const rail: 'main' | 'branch' = entry.row.track === 'branch' ? 'branch' : 'main';
        out.push({ kind: 'decision', sortKey: entry.sortKey, row: entry.row, rail });
      } else {
        hiddenBuf.push(entry.row);
      }
    }
    flushHidden();
    return out;
  }, [branchScopedDecisions, branchScope, layers, query, reachedMilestones]);

  const visibleDecisionRows = useMemo(
    () => timelineItems.filter((item): item is Extract<TimelineItem, { kind: 'decision' }> => item.kind === 'decision').map(i => i.row),
    [timelineItems],
  );

  const selectedDecision = useMemo(() => {
    if (!visibleDecisionRows.length) return null;
    if (selectedId) {
      const hit = visibleDecisionRows.find(row => row.id === selectedId);
      if (hit) return hit;
    }
    return visibleDecisionRows[0];
  }, [selectedId, visibleDecisionRows]);

  const selectedLinkedMilestone = useMemo(() => {
    if (!selectedDecision) return null;
    return allMilestones.find(ms => isMilestoneDecision(selectedDecision, ms)) ?? null;
  }, [allMilestones, selectedDecision]);

  // 滑动胶囊测量
  useLayoutEffect(() => {
    if (activeMilestone) return;
    const container = chipContainerRef.current;
    if (!container) return;
    const activeBtn = container.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
    if (!activeBtn) return;
    setPillStyle({
      left: activeBtn.offsetLeft,
      top: activeBtn.offsetTop,
      width: activeBtn.offsetWidth,
      ready: true,
    });
  }, [activeMilestone, branchScope, branchOptions.length, showCurated]);

  function openMilestone(milestoneId: string) {
    outgoingRef.current = continuityRef.current?.captureOutgoing(timelineViewRef.current) ?? null;
    pendingDurationRef.current = CONTINUITY_ENTER_MS;
    setActiveMilestoneId(milestoneId);
  }

  function returnToTimeline() {
    const leavingId = activeMilestoneId;
    outgoingRef.current = continuityRef.current?.captureOutgoing(dossierViewRef.current) ?? null;
    pendingDurationRef.current = CONTINUITY_RETURN_MS;
    setJustReturnedMsId(leavingId);
    setActiveMilestoneId(null);
  }

  function toggleLayer(cat: DecisionCategory) {
    setLayers(prev => {
      const next = { ...prev, [cat]: !prev[cat] };
      if (!next.product && !next.tech && !next.visual) return prev;
      return next;
    });
  }

  function expandCollapsedCategories(cats: DecisionCategory[]) {
    setLayers(prev => {
      const next = { ...prev };
      for (const cat of cats) next[cat] = true;
      return next;
    });
  }

  async function handleCreateMilestone(event: React.FormEvent) {
    event.preventDefault();
    if (!onSubmit || !msTitle.trim() || !msGoal.trim()) return;
    const saved = await onSubmit({
      type: 'milestone.create',
      source: { type: 'manual', ref: msDraftRef },
      title: msTitle.trim(),
      goalSummary: msGoal.trim(),
      targetDate: msTargetDate.trim() || undefined,
      status: msBranchIds.length > 0 ? 'active' : 'planned',
      branchIds: msBranchIds,
    });
    if (saved === false) return;
    setMsTitle('');
    setMsGoal('');
    setMsTargetDate('');
    setMsBranchIds([]);
    setMsDraftRef(createMilestoneDraftRef());
    setAddModalOpen(false);
  }

  async function handleBindBranch(milestoneId: string, branchSlug: string) {
    if (!onSubmit) return;
    const ms = allMilestones.find(item => item.id === milestoneId);
    if (!ms) return;
    const nextBranches = Array.from(new Set([...(ms.branchIds ?? []), branchSlug]));
    await onSubmit({
      type: 'milestone.update',
      milestoneId,
      expectedVersion: ms.version,
      branchIds: nextBranches,
    });
  }

  async function handleReachMilestone(milestoneId: string) {
    if (!onSubmit) return;
    const ms = allMilestones.find(item => item.id === milestoneId);
    if (!ms) return;
    await onSubmit({
      type: 'milestone.reach',
      milestoneId,
      expectedVersion: ms.version,
    });
  }

  function copyAgentPrompt() {
    const prompt = `请帮我把接下来这个阶段的里程碑同步到 CDS 工程规划（项目 ${projectId}）：先列出里程碑名称、达成目标和关联的分支，再用 cdscli milestone create 写入。`;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      void navigator.clipboard.writeText(prompt);
    }
    setCopiedPrompt(true);
    window.setTimeout(() => setCopiedPrompt(false), 2000);
  }

  // 视角 2：极简里程碑档案
  if (activeMilestone) {
    return (
      <section className="dt-root" aria-label="决策回顾">
        <div ref={dossierViewRef} className="dt-view">
          <MilestoneDossierView
            milestone={activeMilestone}
            decisions={showCurated ? confirmedDecisions : originFilteredDecisions}
            projectBranches={projectBranches}
            canWrite={canWrite}
            busy={busy}
            onBack={returnToTimeline}
            onBindBranch={(msId, slug) => { void handleBindBranch(msId, slug); }}
            onReachMilestone={msId => { void handleReachMilestone(msId); }}
            onOpenDecisionDetail={onOpenDetail}
          />
        </div>
      </section>
    );
  }

  const branchLineExists = timelineItems.some(item => item.kind === 'decision' && item.rail === 'branch');
  const selectedClean = selectedDecision ? cleanPlainHeadline(selectedDecision.title) : null;
  const selectedRejected = selectedDecision
    ? selectedDecision.rejectedOption
      || selectedDecision.options?.filter(o => o.title !== selectedDecision.chosenOption).map(o => o.title).join('；')
      || ''
    : '';
  const selectedTradeoff = selectedDecision ? (selectedDecision.tradeoff || selectedDecision.consequences || '') : '';
  const primaryDesign = linkedDesigns[0];

  return (
    <section className="dt-root" aria-label="决策回顾">
      <div ref={timelineViewRef} className="dt-view">
        {/* 顶栏：视角标题 + 3 分类图层开关 + 历史整理防淹没开关 + 搜索 */}
        <header className="dt-header">
          <div className="dt-header-left">
            <h2
              className="dt-h1"
              data-shared="view-title"
              data-shared-kind="text-nav"
            >
              决策时间线
            </h2>

            <div className="dt-layers" role="group" aria-label="决策分类图层">
              {(['product', 'tech', 'visual'] as const).map(cat => (
                <button
                  key={cat}
                  type="button"
                  className="dt-layer-btn"
                  data-cat={cat}
                  data-empty={categoryCounts[cat] === 0 ? 'true' : 'false'}
                  aria-pressed={layers[cat]}
                  onClick={() => toggleLayer(cat)}
                >
                  <span className="dt-layer-dot" aria-hidden="true" />
                  <span>{CATEGORY_LABELS[cat]}</span>
                  <span className="dt-layer-count">{categoryCounts[cat]}</span>
                </button>
              ))}
            </div>
          </div>

          <div className="dt-header-right">
            {curatedTotalCount > 0 && (
              <button
                type="button"
                className="dt-curated-toggle"
                aria-pressed={showCurated}
                onClick={() => setShowCurated(prev => !prev)}
                title="历史整理记录默认折叠，避免淹没近期实时沉淀的决策与里程碑"
              >
                <Archive aria-hidden="true" />
                <span>{showCurated ? `已含历史整理 ${curatedTotalCount}` : `历史整理 ${curatedTotalCount}`}</span>
              </button>
            )}
            {curatedTotalCount === 0 && canCurate && primaryDesign && (
              <button
                type="button"
                className="dt-curated-toggle"
                disabled={busy}
                onClick={() => { void onCurateDesign?.(primaryDesign.id); }}
                title={`从设计稿 ${primaryDesign.title} 整理历史目标与讨论，标记为「历史整理」且默认折叠`}
              >
                <Archive aria-hidden="true" />
                <span>整理设计稿历史</span>
              </button>
            )}
            <label className="dt-search">
              <Search aria-hidden="true" />
              <input
                type="search"
                value={query}
                onChange={event => setQuery(event.target.value)}
                aria-label="搜索决策和原因"
                placeholder="搜索决策和原因"
              />
            </label>
          </div>
        </header>

        {/* 规划中里程碑航标带 */}
        {(upcomingMilestones.length > 0 || canWrite) && (
          <section className="dt-ms-shelf" aria-label="规划中的里程碑">
            <div className="dt-ms-shelf-head">
              <span className="dt-ms-shelf-label">
                <Flag aria-hidden="true" />
                <span>规划中的里程碑（点击进入里程碑档案）</span>
              </span>
              {canWrite && (
                <button
                  type="button"
                  className="dt-ms-add-btn"
                  disabled={busy}
                  onClick={() => setAddModalOpen(true)}
                >
                  <Plus aria-hidden="true" />
                  <span>添加里程碑</span>
                </button>
              )}
            </div>
            {upcomingMilestones.length > 0 ? (
              <div className="dt-ms-grid">
                {upcomingMilestones.map(ms => {
                  const linkedCount = originFilteredDecisions.filter(row => isMilestoneDecision(row, ms)).length;
                  const branchCount = (ms.branchIds?.length ?? 0) + (ms.mergedBranches?.length ?? 0);
                  return (
                    <button
                      key={ms.id}
                      type="button"
                      className="dt-ms-card"
                      data-shared={`ms:${ms.id}`}
                      data-shared-accent="primary"
                      data-shared-kicker="规划中里程碑"
                      data-shared-title={ms.title}
                      data-shared-sub={ms.targetDate || '暂未定日期'}
                      data-just-returned={justReturnedMsId === ms.id ? 'true' : undefined}
                      onClick={() => openMilestone(ms.id)}
                    >
                      <div className="dt-ms-card-top">
                        <span className="dt-ms-card-main">
                          <span className="dt-ms-date" data-idea={!ms.targetDate ? 'true' : 'false'}>
                            {ms.targetDate ? shortDay(ms.targetDate) : '待定'}
                          </span>
                          <span className="dt-ms-name">{ms.title}</span>
                          {ms.captureOrigin === 'curated' && <span className="dt-curated-badge">历史整理</span>}
                        </span>
                        <span className="dt-ms-enter" aria-hidden="true"><ArrowRight /></span>
                      </div>
                      <div className="dt-ms-card-sub">
                        <span className="dt-ms-status-dot" data-active={ms.status === 'active' ? 'true' : 'false'} />
                        <span>{branchCount} 条关联分支 · {linkedCount} 条决策</span>
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="dt-ms-card-sub">
                <span>尚未设定阶段里程碑；可点击右上角添加，或在对话中让智能体按开发目标自动挂接分支。</span>
              </div>
            )}
          </section>
        )}

        {/* 主线 / 分支视角筛选栏 + 滑动胶囊 */}
        {(branchOptions.length > 0 || confirmedDecisions.length > 0) && (
          <div className="dt-branch-bar">
            <div className="dt-branch-chips" ref={chipContainerRef} role="group" aria-label="按主线或分支筛选">
              {pillStyle.ready && (
                <span
                  className="dt-sliding-pill"
                  aria-hidden="true"
                  style={{
                    transform: `translate3d(${pillStyle.left}px, ${pillStyle.top}px, 0)`,
                    width: `${pillStyle.width}px`,
                    transition: 'transform 220ms cubic-bezier(0.22, 1, 0.36, 1), width 220ms cubic-bezier(0.22, 1, 0.36, 1)',
                  }}
                />
              )}
              <button
                type="button"
                className="dt-branch-chip"
                aria-pressed={branchScope === 'all'}
                onClick={() => setBranchScope('all')}
              >
                <span>全部轨迹</span>
                <span className="dt-chip-tag dt-chip-tag--quiet">{originFilteredDecisions.length}</span>
              </button>
              <button
                type="button"
                className="dt-branch-chip"
                aria-pressed={branchScope === 'main'}
                onClick={() => setBranchScope('main')}
              >
                <span>只看主线</span>
              </button>
              {branchOptions.map(b => (
                <button
                  key={b.slug}
                  type="button"
                  className="dt-branch-chip"
                  data-shared={`br:${b.slug}`}
                  data-shared-accent="info"
                  data-shared-kicker="进行中分支"
                  data-shared-title={b.label}
                  data-shared-sub={b.slug}
                  aria-pressed={branchScope === b.slug}
                  onClick={() => setBranchScope(b.slug)}
                >
                  <GitBranch aria-hidden="true" />
                  <span>{b.label}</span>
                  {b.count > 0 && <span className="dt-chip-tag">{b.count}</span>}
                </button>
              ))}
            </div>

            <span className="dt-branch-meta" aria-live="polite">
              <span>当前显示 {visibleDecisionRows.length} 条决策</span>
              {!showCurated && curatedTotalCount > 0 && (
                <span>· 已折叠 {curatedTotalCount} 条历史整理</span>
              )}
            </span>
          </div>
        )}

        {/* 主体：左双轨时间线 + 右详情阅读器（0px 顶对齐） */}
        {timelineItems.length === 0 ? (
          <div className="dt-empty" role="status">
            {query.trim() ? (
              <>
                <p>没有找到符合“{query.trim()}”的决策记录</p>
                <p>
                  <button type="button" className="ep-text-button" onClick={() => setQuery('')}>清除搜索条件</button>
                </p>
              </>
            ) : liveDecisionsCount === 0 && curatedTotalCount > 0 && !showCurated ? (
              <>
                <p>当前尚无新增实时决策，另有 {curatedTotalCount} 条历史整理记录已默认折叠</p>
                <p>为避免首屏被历史资料淹没，整理记录不会自动铺满时间线。你可以随时展开查阅，或在对话中由智能体自然沉淀新决策。</p>
                <p style={{ marginTop: '0.6rem' }}>
                  <button type="button" className="dt-ms-add-btn" onClick={() => setShowCurated(true)}>
                    展开 {curatedTotalCount} 条历史整理
                  </button>
                </p>
              </>
            ) : (
              <>
                <p>还没有已沉淀的关键决策</p>
                <p>在开发对话中敲定重要取舍后，智能体会用日常中文静默沉淀到这里，无需手动填表。</p>
              </>
            )}
          </div>
        ) : (
          <>
            <div className="dt-stage-head" aria-hidden="true">
              <div className="dt-tl-head">
                <span className="dt-tl-head-date">日期</span>
                <span className="dt-tl-head-rails">
                  <span className="dt-legend-main-dot" title="主线决策" />
                  <span>主线</span>
                  {branchLineExists && (
                    <>
                      <span className="dt-legend-branch-dot" title="分支决策" />
                      <span>分支</span>
                    </>
                  )}
                </span>
                <span>按时间顺序呈现的人与智能体关键拍板</span>
              </div>
              <span>决策脉络与取舍依据</span>
            </div>

            <div className="dt-stage">
              <div className="dt-timeline" role="list" aria-label="决策时间线列表">
                {timelineItems.map((item, idx) => {
                  const isFirst = idx === 0;
                  const isLast = idx === timelineItems.length - 1;

                  if (item.kind === 'collapsed') {
                    const labelText = item.cats.map(c => CATEGORY_LABELS[c].replace('决策', '')).join(' / ');
                    return (
                      <div key={item.id} className="dt-row" role="listitem">
                        <div className="dt-date dt-date--compact" aria-hidden="true" />
                        <div className="dt-graph-cell" aria-hidden="true">
                          {!isFirst && <span className="dt-spine-main-top" />}
                          {!isLast && <span className="dt-spine-main-bot" />}
                          <span className="dt-node-dot" data-rail="main" data-kind="collapsed" />
                        </div>
                        <div className="dt-card-cell dt-card-cell--compact">
                          <button
                            type="button"
                            className="dt-collapsed-hint"
                            onClick={() => expandCollapsedCategories(item.cats)}
                          >
                            <span className="dt-collapsed-pill">已折叠 {item.count} 条</span>
                            <span>{labelText}细节 · 点击展开查看</span>
                          </button>
                        </div>
                      </div>
                    );
                  }

                  if (item.kind === 'milestone') {
                    const ms = item.milestone;
                    const msDay = ms.reachedAt?.slice(0, 10) || ms.targetDate || ms.updatedAt.slice(0, 10);
                    return (
                      <div key={`ms-${ms.id}`} className="dt-row" role="listitem">
                        <div className="dt-date dt-date--compact">
                          <time dateTime={msDay}><strong>{shortDay(msDay)}</strong></time>
                          <small>里程碑</small>
                        </div>
                        <div className="dt-graph-cell" aria-hidden="true">
                          {!isFirst && <span className="dt-spine-main-top" />}
                          {!isLast && <span className="dt-spine-main-bot" />}
                          <span className="dt-node-dot" data-rail="main" data-kind="milestone" />
                        </div>
                        <div className="dt-card-cell dt-card-cell--compact">
                          <button
                            type="button"
                            className="dt-ms-strip"
                            data-shared={`ms:${ms.id}`}
                            data-shared-accent="ok"
                            data-shared-kicker="已达成里程碑"
                            data-shared-title={ms.title}
                            data-shared-sub={msDay}
                            data-just-returned={justReturnedMsId === ms.id ? 'true' : undefined}
                            onClick={() => openMilestone(ms.id)}
                          >
                            <span className="dt-ms-left">
                              <span className="dt-ms-tag">已达成</span>
                              <strong>{ms.title}</strong>
                              {ms.captureOrigin === 'curated' && <span className="dt-curated-badge">历史整理</span>}
                            </span>
                            <span className="dt-ms-enter-hint">
                              <span>里程碑档案</span>
                              <ArrowRight aria-hidden="true" />
                            </span>
                          </button>
                        </div>
                      </div>
                    );
                  }

                  const { row, rail } = item;
                  const cat = effectiveCategory(row);
                  const isSelected = selectedDecision?.id === row.id;
                  const clean = cleanPlainHeadline(row.title);
                  const linkedMs = allMilestones.find(ms => isMilestoneDecision(row, ms));
                  const nextItem = timelineItems[idx + 1];
                  const prevItem = timelineItems[idx - 1];
                  const prevOnBranch = prevItem?.kind === 'decision' && prevItem.rail === 'branch';
                  const nextOnBranch = nextItem?.kind === 'decision' && nextItem.rail === 'branch';

                  return (
                    <div key={row.id} className="dt-row" role="listitem">
                      <div className="dt-date">
                        <time dateTime={row.day}><strong>{shortDay(row.day)}</strong></time>
                        <small>{DATE_SOURCE_LABELS[row.dateSource]}</small>
                      </div>

                      <div className="dt-graph-cell" aria-hidden="true">
                        {!isFirst && <span className="dt-spine-main-top" />}
                        {!isLast && <span className="dt-spine-main-bot" />}
                        {rail === 'branch' && prevOnBranch && <span className="dt-spine-branch-top" />}
                        {rail === 'branch' && nextOnBranch && <span className="dt-spine-branch-bot" />}
                        {rail === 'branch' && !prevOnBranch && (
                          <svg className="dt-fork-svg" viewBox="0 0 84 24" preserveAspectRatio="none">
                            <path
                              d="M 20 0 C 20 13, 60 11, 60 24"
                              fill="none"
                              stroke="hsl(var(--info) / 0.58)"
                              strokeWidth="2"
                              strokeDasharray="3 3"
                            />
                          </svg>
                        )}
                        <span
                          className="dt-node-dot"
                          data-rail={rail}
                          data-kind={rail === 'branch' ? 'branch-decision' : 'main-decision'}
                        />
                      </div>

                      <div className="dt-card-cell">
                        <button
                          type="button"
                          className="dt-dec-card"
                          data-selected={isSelected ? 'true' : 'false'}
                          data-secondary={cat === 'product' ? 'false' : 'true'}
                          data-shared={`dec:${row.id}`}
                          data-shared-accent={cat === 'product' ? 'primary' : cat === 'tech' ? 'info' : 'ok'}
                          data-shared-kicker={CATEGORY_LABELS[cat]}
                          data-shared-title={clean.headline}
                          data-shared-sub={row.owner ? `${row.owner}${row.agent ? ` · ${row.agent}` : ''}` : row.day}
                          onClick={() => {
                            setSelectedId(row.id);
                            setEngOpen(false);
                          }}
                        >
                          <div className="dt-meta-line">
                            <span className="dt-meta-left">
                              <span className="dt-cat-tag" data-cat={cat}>
                                <i aria-hidden="true" />
                                {CATEGORY_LABELS[cat]}
                              </span>
                              {rail === 'branch' ? (
                                <span className="dt-branch-state">
                                  分支 · {row.branchTitle || row.branch || '开发中'}
                                </span>
                              ) : row.mergedFromBranch ? (
                                <span className="dt-main-state">主线（合自 {row.mergedFromBranch}）</span>
                              ) : (
                                <span className="dt-main-state">主线</span>
                              )}
                              {row.status !== 'accepted' && (
                                <span className="dt-curated-badge">{decisionLabels[row.status]}</span>
                              )}
                              {row.captureOrigin === 'curated' && (
                                <span className="dt-curated-badge">历史整理</span>
                              )}
                              {linkedMs && (
                                <span className="dt-ms-link-chip">
                                  <Flag aria-hidden="true" />
                                  {linkedMs.title}
                                </span>
                              )}
                            </span>
                            {isSelected && <span className="dt-reading-flag">当前阅读</span>}
                          </div>

                          <h3 className="dt-dec-title">{clean.headline}</h3>
                          <p className="dt-dec-summary">{row.summary || reasonPreview(row.rationale)}</p>

                          <div className="dt-dec-foot">
                            <span className="dt-actor-clean">
                              {row.owner ? (
                                <>
                                  <span className="dt-avatar dt-avatar--sm dt-avatar--primary" aria-hidden="true">
                                    {initialsOf(row.owner)}
                                  </span>
                                  <strong>{row.owner}</strong>
                                  {row.agent && <span>与 {row.agent} 拍板</span>}
                                </>
                              ) : row.agent ? (
                                <span>由 {row.agent} 静默沉淀</span>
                              ) : (
                                <span>团队已确认</span>
                              )}
                            </span>
                          </div>
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>

              {/* 右侧详情阅读器 */}
              {selectedDecision && selectedClean && (
                <aside className="dt-reader" aria-label="决策详情阅读器">
                  <div className="dt-reader-top">
                    <div className="dt-meta-line">
                      <span className="dt-meta-left">
                        <span className="dt-cat-tag" data-cat={effectiveCategory(selectedDecision)}>
                          <i aria-hidden="true" />
                          {CATEGORY_LABELS[effectiveCategory(selectedDecision)]}
                        </span>
                        {selectedDecision.track === 'branch' ? (
                          <span className="dt-branch-state">
                            分支 · {selectedDecision.branchTitle || selectedDecision.branch || '开发中'}
                          </span>
                        ) : (
                          <span className="dt-main-state">主线</span>
                        )}
                        {selectedDecision.captureOrigin === 'curated' && (
                          <span className="dt-curated-badge">历史整理</span>
                        )}
                      </span>
                      <time dateTime={selectedDecision.day}>{selectedDecision.day}</time>
                    </div>
                    <h3 className="dt-reader-title">{selectedClean.headline}</h3>
                    <div className="dt-dec-foot">
                      <span className="dt-actor-clean">
                        {selectedDecision.owner ? (
                          <>
                            <span className="dt-avatar dt-avatar--sm dt-avatar--primary" aria-hidden="true">
                              {initialsOf(selectedDecision.owner)}
                            </span>
                            <strong>{selectedDecision.owner}</strong>
                            {selectedDecision.agent && <span>与 {selectedDecision.agent} 对话后确定</span>}
                          </>
                        ) : selectedDecision.agent ? (
                          <span>由 {selectedDecision.agent} 沉淀</span>
                        ) : (
                          <span>项目已确认决策</span>
                        )}
                      </span>
                      {selectedLinkedMilestone && (
                        <button
                          type="button"
                          className="dt-ms-link-chip"
                          style={{ border: 0, cursor: 'pointer' }}
                          onClick={() => openMilestone(selectedLinkedMilestone.id)}
                        >
                          <Flag aria-hidden="true" />
                          <span>{selectedLinkedMilestone.title}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {selectedDecision.humanQuote && (
                    <div className="dt-quote-section">
                      <span className="dt-section-label">当时是怎么拍板的</span>
                      <blockquote className="dt-quote-text">{selectedDecision.humanQuote}</blockquote>
                    </div>
                  )}

                  <div className="dt-section">
                    <span className="dt-section-label">为什么这么定</span>
                    <p>{selectedDecision.rationale || selectedDecision.summary || '原记录未补充背景原因。'}</p>
                  </div>

                  {(selectedTradeoff || selectedRejected) && (
                    <div className="dt-section">
                      <span className="dt-section-label">权衡与放弃</span>
                      <div className="dt-tradeoff-list">
                        {selectedTradeoff && (
                          <div className="dt-tradeoff-row">
                            <strong>代价与影响：</strong>
                            {selectedTradeoff}
                          </div>
                        )}
                        {selectedRejected && (
                          <div className="dt-tradeoff-row">
                            <strong>未采纳方案：</strong>
                            {selectedRejected}
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {selectedDecision.revisitWhen && (
                    <div className="dt-revisit-bar">
                      <strong>什么时候需要重看：</strong>
                      {selectedDecision.revisitWhen}
                    </div>
                  )}

                  {/* 工程依据默认折叠，防止内部编号和代码痕迹干扰日常阅读 */}
                  <div className="dt-eng-wrap">
                    <button
                      type="button"
                      className="dt-eng-toggle"
                      aria-expanded={engOpen}
                      onClick={() => setEngOpen(open => !open)}
                    >
                      <span>工程依据与追溯信息</span>
                      <ChevronDown aria-hidden="true" />
                    </button>
                    {engOpen && (
                      <div className="dt-eng-panel">
                        <div className="dt-eng-kv">
                          <span>记录编号</span>
                          <span>{selectedDecision.id}</span>
                        </div>
                        {selectedDecision.engScope && (
                          <div className="dt-eng-kv">
                            <span>影响范围</span>
                            <span>{selectedDecision.engScope}</span>
                          </div>
                        )}
                        {(selectedDecision.branch || selectedDecision.mergedFromBranch) && (
                          <div className="dt-eng-kv">
                            <span>对应分支</span>
                            <span>{selectedDecision.branch || selectedDecision.mergedFromBranch}</span>
                          </div>
                        )}
                        {selectedClean.metaTags.length > 0 && (
                          <div className="dt-eng-kv">
                            <span>版本标记</span>
                            <span>{selectedClean.metaTags.join(' · ')}</span>
                          </div>
                        )}
                        {selectedDecision.pullRequest && (
                          <div className="dt-eng-kv">
                            <span>关联 PR</span>
                            <a href={selectedDecision.pullRequest.url} target="_blank" rel="noreferrer">
                              {selectedDecision.pullRequest.url}
                            </a>
                          </div>
                        )}
                        {selectedDecision.source?.ref && (
                          <div className="dt-eng-kv">
                            <span>来源线索</span>
                            <span>{selectedDecision.source.ref}</span>
                          </div>
                        )}
                        {selectedDecision.links && selectedDecision.links.length > 0 && (
                          <div className="dt-eng-kv">
                            <span>关联链接</span>
                            <span>
                              {selectedDecision.links.map((link, i) => (
                                <span key={link.url}>
                                  {i > 0 ? ' · ' : ''}
                                  <a href={link.url} target="_blank" rel="noreferrer">{link.title}</a>
                                </span>
                              ))}
                            </span>
                          </div>
                        )}
                        <div style={{ marginTop: '0.25rem' }}>
                          <button
                            type="button"
                            className="dt-eng-chip"
                            onClick={() => onOpenDetail(selectedDecision.id)}
                          >
                            打开完整决策详情与关联计划
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                </aside>
              )}
            </div>
          </>
        )}
      </div>

      {/* 添加里程碑极简 3 字段弹窗 */}
      {addModalOpen && (
        <div
          className="dt-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="dt-ms-modal-title"
          onClick={event => { if (event.target === event.currentTarget) setAddModalOpen(false); }}
        >
          <form className="dt-modal" onSubmit={event => { void handleCreateMilestone(event); }}>
            <div className="dt-modal-head">
              <div>
                <h2 id="dt-ms-modal-title">添加一个里程碑</h2>
                <p className="dt-modal-sub">只填标题和目标即可，分支与决策可以随时自动归集。</p>
              </div>
              <button
                type="button"
                className="dt-modal-close"
                aria-label="关闭弹窗"
                onClick={() => setAddModalOpen(false)}
              >
                <X aria-hidden="true" />
              </button>
            </div>

            {submitError && (
              <p className="ep-error" role="alert" style={{ margin: '0 0 0.75rem' }}>
                {submitError}
              </p>
            )}

            <div className="dt-field">
              <label htmlFor="dt-ms-title">
                里程碑名称 <span>必填</span>
              </label>
              <input
                id="dt-ms-title"
                className="dt-input"
                required
                placeholder="例如：决策时间线与里程碑档案上线"
                value={msTitle}
                onChange={event => setMsTitle(event.target.value)}
              />
            </div>

            <div className="dt-field">
              <label htmlFor="dt-ms-goal">
                达成后意味着什么 <span>必填 · 用日常中文</span>
              </label>
              <textarea
                id="dt-ms-goal"
                className="dt-textarea"
                required
                placeholder="例如：团队进入项目后 3 秒看懂主线方向与各分支关键拍板，不再翻聊天记录找原因。"
                value={msGoal}
                onChange={event => setMsGoal(event.target.value)}
              />
            </div>

            <div className="dt-field">
              <label htmlFor="dt-ms-date">
                预计目标日期 <span>选填</span>
              </label>
              <input
                id="dt-ms-date"
                type="date"
                className="dt-input"
                value={msTargetDate}
                onChange={event => setMsTargetDate(event.target.value)}
              />
            </div>

            {projectBranches.filter(b => !b.isDefault).length > 0 && (
              <div className="dt-field">
                <label>
                  顺手挂接进行中分支 <span>选填 · 挂接后决策自动归集</span>
                </label>
                <div className="dt-chip-group">
                  {projectBranches.filter(b => !b.isDefault).map(b => {
                    const picked = msBranchIds.includes(b.branch);
                    return (
                      <button
                        key={b.branch}
                        type="button"
                        className="dt-quick-chip"
                        aria-pressed={picked}
                        onClick={() => setMsBranchIds(prev => (
                          prev.includes(b.branch) ? prev.filter(item => item !== b.branch) : [...prev, b.branch]
                        ))}
                      >
                        <GitBranch aria-hidden="true" style={{ width: '0.78rem', height: '0.78rem' }} />
                        <span>{b.label || b.branch}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}

            <div className="dt-modal-foot">
              <button type="button" className="dt-agent-tip" onClick={copyAgentPrompt}>
                {copiedPrompt ? <Check aria-hidden="true" /> : <Sparkles aria-hidden="true" />}
                <span>{copiedPrompt ? '已复制提示词，直接发给智能体即可' : '也可以复制提示词，让智能体批量灌入里程碑'}</span>
              </button>
              <div className="dt-modal-btns">
                <button type="button" className="dt-btn-cancel" onClick={() => setAddModalOpen(false)}>取消</button>
                <button type="submit" className="dt-btn-submit" disabled={busy || !msTitle.trim() || !msGoal.trim()}>
                  保存里程碑
                </button>
              </div>
            </div>
          </form>
        </div>
      )}
    </section>
  );
}
