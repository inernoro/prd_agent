import { useMemo, useState } from 'react';
import { ArrowLeft, CheckCircle2, ChevronDown, Flag, GitBranch, Plus } from 'lucide-react';
import type {
  DecisionCategory,
  DecisionRecap,
  PlanningMilestone,
  PlanningProjectBranch,
} from '../../../../src/shared/engineering-planning';
import { cleanPlainHeadline } from '../../../../src/shared/engineering-planning-text';

export interface MilestoneDossierViewProps {
  milestone: PlanningMilestone;
  decisions: DecisionRecap[];
  projectBranches: PlanningProjectBranch[];
  canWrite: boolean;
  busy?: boolean;
  onBack: () => void;
  onBindBranch: (milestoneId: string, branchSlug: string) => void;
  onReachMilestone: (milestoneId: string) => void;
  onOpenDecisionDetail?: (decisionId: string) => void;
}

const CATEGORY_ORDER: Record<DecisionCategory, number> = {
  product: 0,
  visual: 1,
  tech: 2,
};

const CATEGORY_LABEL: Record<DecisionCategory, string> = {
  product: '产品决策',
  tech: '技术决策',
  visual: '视觉决策',
};

const AVATAR_TONES = ['primary', 'info', 'ok', 'warn'] as const;

export function effectiveCategory(row: DecisionRecap): DecisionCategory {
  return row.category ?? 'product';
}

export function initialsOf(name: string): string {
  const clean = name.trim();
  if (!clean) return '协';
  if (/[\u4e00-\u9fa5]/u.test(clean)) return clean.slice(-2);
  const parts = clean.split(/[\s._-]+/).filter(Boolean);
  if (parts.length >= 2) return (parts[0][0] + parts[1][0]).toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

export function shortDay(day?: string): string {
  if (!day) return '待定';
  const m = day.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return day;
  return `${m[2]}-${m[3]}`;
}

export function isMilestoneDecision(row: DecisionRecap, milestone: PlanningMilestone): boolean {
  if (row.milestoneId === milestone.id) return true;
  if (milestone.decisionIds?.includes(row.id)) return true;
  const branchSet = new Set([
    ...(milestone.branchIds ?? []),
    ...(milestone.mergedBranches ?? []).map(b => b.slug),
  ]);
  if (row.branch && branchSet.has(row.branch)) return true;
  if (row.mergedFromBranch && branchSet.has(row.mergedFromBranch)) return true;
  return false;
}

export function MilestoneDossierView({
  milestone,
  decisions,
  projectBranches,
  canWrite,
  busy,
  onBack,
  onBindBranch,
  onReachMilestone,
  onOpenDecisionDetail,
}: MilestoneDossierViewProps) {
  const [bindMenuOpen, setBindMenuOpen] = useState(false);
  const [catFilter, setCatFilter] = useState<'all' | DecisionCategory>('all');
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const isReached = milestone.status === 'reached';

  const milestoneDecisions = useMemo(() => {
    const matched = decisions.filter(row => row.status !== 'proposed' && isMilestoneDecision(row, milestone));
    return matched.sort((a, b) => {
      const catDiff = CATEGORY_ORDER[effectiveCategory(a)] - CATEGORY_ORDER[effectiveCategory(b)];
      if (catDiff !== 0) return catDiff;
      return b.day.localeCompare(a.day);
    });
  }, [decisions, milestone]);

  const counts = useMemo(() => {
    let product = 0;
    let tech = 0;
    let visual = 0;
    for (const row of milestoneDecisions) {
      const cat = effectiveCategory(row);
      if (cat === 'product') product += 1;
      else if (cat === 'tech') tech += 1;
      else visual += 1;
    }
    return { product, tech, visual, total: milestoneDecisions.length };
  }, [milestoneDecisions]);

  const visibleDecisions = useMemo(
    () => (catFilter === 'all' ? milestoneDecisions : milestoneDecisions.filter(row => effectiveCategory(row) === catFilter)),
    [milestoneDecisions, catFilter],
  );

  const activeExpandedId = expandedId === '__none__'
    ? null
    : expandedId && visibleDecisions.some(d => d.id === expandedId)
      ? expandedId
      : visibleDecisions[0]?.id ?? null;

  const owners = useMemo(() => {
    const seen = new Map<string, { name: string; initials: string }>();
    for (const o of milestone.owners ?? []) {
      const key = o.name.trim();
      if (key && !seen.has(key)) seen.set(key, { name: key, initials: o.initials || initialsOf(key) });
    }
    for (const row of milestoneDecisions) {
      const key = row.owner?.trim();
      if (key && !seen.has(key)) seen.set(key, { name: key, initials: initialsOf(key) });
    }
    return Array.from(seen.values());
  }, [milestone.owners, milestoneDecisions]);

  const agents = useMemo(() => {
    const set = new Set<string>();
    for (const row of milestoneDecisions) {
      if (row.agent?.trim()) set.add(row.agent.trim());
    }
    return Array.from(set);
  }, [milestoneDecisions]);

  const boundBranches = useMemo(() => {
    const projectMap = new Map(projectBranches.map(b => [b.branch, b]));
    const mergedMap = new Map((milestone.mergedBranches ?? []).filter(m => m.slug).map(m => [m.slug, m]));
    const rows: {
      slug: string;
      title: string;
      merged: boolean;
      owner?: string;
      agent?: string;
      decCount: number;
    }[] = [];
    const seen = new Set<string>();

    for (const slug of milestone.branchIds ?? []) {
      if (!slug || seen.has(slug)) continue;
      seen.add(slug);
      const archived = mergedMap.get(slug);
      const info = projectMap.get(slug);
      const archivedTitle = archived?.title && archived.title !== slug ? archived.title : undefined;
      const decCount = archived?.decCount
        ?? milestoneDecisions.filter(d => d.branch === slug || d.mergedFromBranch === slug).length;
      rows.push({
        slug,
        title: archivedTitle || info?.label || archived?.title || slug,
        merged: Boolean(archived) || isReached,
        owner: info?.owner || archived?.owner,
        agent: info?.agent || archived?.agent,
        decCount,
      });
    }
    for (const merged of milestone.mergedBranches ?? []) {
      if (!merged.slug || seen.has(merged.slug)) continue;
      seen.add(merged.slug);
      const decCount = merged.decCount
        ?? milestoneDecisions.filter(d => d.branch === merged.slug || d.mergedFromBranch === merged.slug).length;
      rows.push({
        slug: merged.slug,
        title: merged.title || merged.slug,
        merged: true,
        owner: merged.owner,
        agent: merged.agent,
        decCount,
      });
    }
    return rows;
  }, [isReached, milestone.branchIds, milestone.mergedBranches, milestoneDecisions, projectBranches]);

  const availableToBind = useMemo(() => {
    const bound = new Set(boundBranches.map(b => b.slug));
    return projectBranches.filter(b => !b.isDefault && !bound.has(b.branch));
  }, [boundBranches, projectBranches]);

  const statusLabel = isReached
    ? `已达成${milestone.reachedAt ? ` · ${milestone.reachedAt.slice(0, 10)}` : ''}`
    : milestone.status === 'active'
      ? '进行中'
      : '规划中';

  return (
    <div className="dt-dossier" data-testid="milestone-dossier-view">
      <div className="dt-nav-row">
        <button
          type="button"
          className="dt-back-btn"
          data-shared="view-title"
          data-shared-kind="text-nav"
          onClick={onBack}
        >
          <ArrowLeft aria-hidden="true" />
          <span>返回决策时间线</span>
        </button>

        {canWrite && !isReached && (
          <button
            type="button"
            className="dt-reach-btn"
            data-enter-only="1"
            disabled={busy}
            onClick={() => onReachMilestone(milestone.id)}
          >
            <CheckCircle2 aria-hidden="true" />
            <span>标记为已达成</span>
          </button>
        )}
      </div>

      <section className="dt-hero" data-reached={isReached ? 'true' : 'false'}>
        <div
          className="dt-hero-top"
          data-shared={`ms:${milestone.id}`}
          data-shared-accent={isReached ? 'ok' : 'primary'}
          data-shared-kicker={isReached ? '已达成里程碑' : '规划中里程碑'}
          data-shared-title={milestone.title}
          data-shared-sub={milestone.targetDate || ''}
        >
          <span className="dt-emblem" aria-hidden="true">
            {isReached ? <CheckCircle2 /> : <Flag />}
          </span>
          <div className="dt-title-wrap">
            <div className="dt-title-line">
              <h2 className="dt-title">{milestone.title}</h2>
              {milestone.captureOrigin === 'curated' && (
                <span className="dt-curated-badge">历史整理</span>
              )}
            </div>
            <p className="dt-goal">{milestone.goalSummary}</p>
          </div>
        </div>

        <div className="dt-props-strip" data-enter-only="1" aria-label="里程碑核心属性">
          <div className="dt-prop">
            <span className="dt-prop-label">当前状态</span>
            <span className="dt-prop-val">{statusLabel}</span>
          </div>
          <div className="dt-prop">
            <span className="dt-prop-label">{isReached ? '达成日期' : '目标日期'}</span>
            <span className="dt-prop-val">
              {isReached ? (milestone.reachedAt?.slice(0, 10) || milestone.targetDate || '未记录') : (milestone.targetDate || '暂未定日期')}
            </span>
          </div>
          <div className="dt-prop">
            <span className="dt-prop-label">参与协作</span>
            <span className="dt-prop-val">
              {owners.length > 0 ? (
                <>
                  <span className="dt-avatar-stack" aria-hidden="true">
                    {owners.slice(0, 3).map((owner, index) => (
                      <span
                        key={owner.name}
                        className={`dt-avatar dt-avatar--sm dt-avatar--${AVATAR_TONES[index % AVATAR_TONES.length]}`}
                        title={owner.name}
                      >
                        {owner.initials}
                      </span>
                    ))}
                  </span>
                  <span className="dt-avatar-note">
                    {owners.map(o => o.name).slice(0, 2).join('、')}
                    {owners.length > 2 ? ` 等 ${owners.length} 人` : ''}
                    {agents.length > 0 ? ` · ${agents[0]}` : ''}
                  </span>
                </>
              ) : (
                <span className="dt-avatar-note">{agents.length > 0 ? `智能体 · ${agents[0]}` : '待分支产生活动'}</span>
              )}
            </span>
          </div>
          <div className="dt-prop">
            <span className="dt-prop-label">决策构成</span>
            <div className="dt-ratio-row">
              <div className="dt-ratio-bar" aria-hidden="true">
                {counts.total > 0 && (
                  <>
                    {counts.product > 0 && (
                      <span className="dt-ratio-seg--p" style={{ width: `${(counts.product / counts.total) * 100}%` }} />
                    )}
                    {counts.tech > 0 && (
                      <span className="dt-ratio-seg--t" style={{ width: `${(counts.tech / counts.total) * 100}%` }} />
                    )}
                    {counts.visual > 0 && (
                      <span className="dt-ratio-seg--v" style={{ width: `${(counts.visual / counts.total) * 100}%` }} />
                    )}
                  </>
                )}
              </div>
              <span className="dt-ratio-text">
                产品 {counts.product} · 技术 {counts.tech} · 视觉 {counts.visual}
              </span>
            </div>
          </div>
        </div>
      </section>

      <div className="dt-body">
        <aside className="dt-col" aria-label="关联分支">
          <div className="dt-col-head" data-enter-only="1">
            <div className="dt-col-title-group">
              <h3 className="dt-col-title">关联分支</h3>
              <span className="dt-col-count">{boundBranches.length} 条</span>
            </div>
          </div>

          <div className="dt-branch-surface" data-surface-fade="1">
            {boundBranches.length === 0 ? (
              <div className="dt-b-row">
                <span className="dt-avatar-note">
                  暂未挂接开发分支。挂接后，分支上自动沉淀的决策会实时归集到此里程碑。
                </span>
              </div>
            ) : (
              boundBranches.map(b => (
                <div
                  key={b.slug}
                  className="dt-b-row"
                  data-shared={`br:${b.slug}`}
                  data-shared-accent="info"
                  data-shared-kicker={b.merged ? '已合入分支' : '进行中分支'}
                  data-shared-title={b.title}
                  data-shared-sub={b.slug}
                >
                  <div className="dt-b-top">
                    <span className="dt-b-title">
                      <GitBranch aria-hidden="true" />
                      <span>{b.title}</span>
                    </span>
                    <span className="dt-b-status" data-merged={b.merged ? 'true' : 'false'}>
                      <i aria-hidden="true" />
                      {b.merged ? '已合入' : '进行中'}
                    </span>
                  </div>
                  <div className="dt-b-bot">
                    <span className="dt-b-slug">{b.slug}</span>
                    <span className="dt-b-right-meta">
                      {b.owner ? `${b.owner} · ` : ''}
                      {b.decCount} 条决策
                    </span>
                  </div>
                </div>
              ))
            )}

            {canWrite && !isReached && (
              <div className="dt-bind-wrap" data-enter-only="1">
                <button
                  type="button"
                  className="dt-bind-trigger"
                  disabled={busy || availableToBind.length === 0}
                  aria-expanded={bindMenuOpen}
                  onClick={() => setBindMenuOpen(open => !open)}
                >
                  <Plus aria-hidden="true" />
                  <span>
                    {availableToBind.length > 0 ? '挂接进行中分支' : '当前没有更多可挂接分支'}
                  </span>
                </button>
                {bindMenuOpen && availableToBind.length > 0 && (
                  <div className="dt-bind-menu" role="menu" aria-label="选择要挂接的分支">
                    {availableToBind.map(b => (
                      <button
                        key={b.branch}
                        type="button"
                        role="menuitem"
                        className="dt-bind-option"
                        onClick={() => {
                          setBindMenuOpen(false);
                          onBindBranch(milestone.id, b.branch);
                        }}
                      >
                        <span>{b.label || b.branch}</span>
                        <small>{b.branch}</small>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </aside>

        <section className="dt-col" aria-label="里程碑下的关键决策">
          <div className="dt-col-head" data-enter-only="1">
            <div className="dt-col-title-group">
              <h3 className="dt-col-title">归属的关键决策</h3>
              <span className="dt-col-count">{visibleDecisions.length} 条</span>
            </div>
            {counts.total > 0 && (
              <div className="dt-layers" role="group" aria-label="按类别筛选里程碑决策">
                <button
                  type="button"
                  className="dt-layer-btn"
                  aria-pressed={catFilter === 'all'}
                  onClick={() => setCatFilter('all')}
                >
                  全部 <span className="dt-layer-count">{counts.total}</span>
                </button>
                {(['product', 'tech', 'visual'] as const).map(cat => (
                  <button
                    key={cat}
                    type="button"
                    className="dt-layer-btn"
                    data-cat={cat}
                    data-empty={counts[cat] === 0 ? 'true' : 'false'}
                    aria-pressed={catFilter === cat}
                    onClick={() => setCatFilter(cat)}
                  >
                    <span className="dt-layer-dot" aria-hidden="true" />
                    {cat === 'product' ? '产品' : cat === 'tech' ? '技术' : '视觉'}
                    <span className="dt-layer-count">{counts[cat]}</span>
                  </button>
                ))}
              </div>
            )}
          </div>

          {visibleDecisions.length === 0 ? (
            <div className="dt-empty" data-surface-fade="1">
              <p>这个里程碑下还没有归属决策</p>
              <p>在关联分支上与智能体拍板并沉淀决策后，会自动出现在这里。</p>
            </div>
          ) : (
            <div className="dt-dec-sheet" data-surface-fade="1">
              {visibleDecisions.map(row => {
                const cat = effectiveCategory(row);
                const isExpanded = activeExpandedId === row.id;
                const clean = cleanPlainHeadline(row.title);
                const rejectedText = row.rejectedOption
                  || row.options?.filter(o => o.title !== row.chosenOption).map(o => o.title).join('；')
                  || '';
                const tradeoffText = row.tradeoff || row.consequences || '';
                const quoteText = row.humanQuote || row.summary || '';
                return (
                  <article
                    key={row.id}
                    className="dt-dec-item"
                    data-expanded={isExpanded ? 'true' : 'false'}
                    data-secondary={cat === 'product' ? 'false' : 'true'}
                    data-shared={`dec:${row.id}`}
                    data-shared-accent={cat === 'product' ? 'primary' : cat === 'tech' ? 'info' : 'ok'}
                    data-shared-kicker={CATEGORY_LABEL[cat]}
                    data-shared-title={clean.headline}
                    data-shared-sub={row.owner ? `${row.owner}${row.agent ? ` · ${row.agent}` : ''}` : row.day}
                  >
                    <button
                      type="button"
                      className="dt-dec-row-btn"
                      aria-expanded={isExpanded}
                      onClick={() => setExpandedId(isExpanded ? '__none__' : row.id)}
                    >
                      <div className="dt-dec-r1">
                        <span className="dt-dec-h">
                          <span className="dt-dec-dot" data-cat={cat} aria-hidden="true" />
                          <h4 className="dt-dec-item-title">{clean.headline}</h4>
                        </span>
                        <time className="dt-dec-time" dateTime={row.day}>{shortDay(row.day)}</time>
                      </div>
                      <div className="dt-dec-r2">
                        <span className="dt-dec-sub-left">
                          <span>{CATEGORY_LABEL[cat]}</span>
                          {row.owner && (
                            <>
                              <span>·</span>
                              <strong>{row.owner}</strong>
                            </>
                          )}
                          {row.agent && <span>协同 {row.agent}</span>}
                          {row.captureOrigin === 'curated' && <span className="dt-curated-badge">历史整理</span>}
                        </span>
                        <span className="dt-dec-expand-cue">
                          <span>{isExpanded ? '收起' : '展开'}</span>
                          <ChevronDown aria-hidden="true" />
                        </span>
                      </div>
                    </button>

                    {isExpanded && (
                      <div className="dt-dec-detail">
                        {quoteText && <blockquote className="dt-quote-clean">{quoteText}</blockquote>}
                        <div className="dt-trio">
                          <div className="dt-trio-col">
                            <span className="dt-trio-label">为什么这么定</span>
                            <p className="dt-trio-val">{row.rationale || '原记录未补充背景原因。'}</p>
                          </div>
                          {tradeoffText && (
                            <div className="dt-trio-col">
                              <span className="dt-trio-label">权衡与代价</span>
                              <p className="dt-trio-val">{tradeoffText}</p>
                            </div>
                          )}
                          {rejectedText && (
                            <div className="dt-trio-col">
                              <span className="dt-trio-label">没有采用的方案</span>
                              <p className="dt-trio-val">{rejectedText}</p>
                            </div>
                          )}
                        </div>
                        <div className="dt-detail-foot">
                          <span>
                            {row.revisitWhen && (
                              <span className="dt-revisit-inline">什么时候重看：{row.revisitWhen}</span>
                            )}
                          </span>
                          {onOpenDecisionDetail && (
                            <button
                              type="button"
                              className="dt-eng-chip"
                              onClick={() => onOpenDecisionDetail(row.id)}
                            >
                              查看完整记录与关联
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </article>
                );
              })}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
