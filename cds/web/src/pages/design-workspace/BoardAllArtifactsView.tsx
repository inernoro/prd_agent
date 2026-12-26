import {
  ArrowUpRight,
  ExternalLink,
  Layers,
  Link2,
  Maximize2,
  Play,
  Search,
  Share2,
  StickyNote,
  X,
} from 'lucide-react';
import { useMemo, useState } from 'react';
import {
  cleanBoardSheetTitle,
  extractBoardFramePreviewMeta,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardNote,
  type DesignBoardSheet,
} from '../../../../src/shared/design-board';
import type { SheetFreshnessMeta } from './boardSheetFreshness';

export interface LinkedDesignBriefItem {
  id: string;
  title: string;
  status?: string;
  version?: number;
}

export interface LinkedRequirementBriefItem {
  designKey: string;
  title: string;
  status?: string;
}

type OverviewTab = 'all' | 'fresh' | 'decided' | 'notes' | 'linked';
type OverviewSort = 'recent' | 'order';

function cleanFrameLabel(code: string, rawTitle: string): string {
  const trimmed = rawTitle.trim();
  const escaped = code.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) return trimmed;
  const stripped = trimmed
    .replace(new RegExp(`^${escaped}(?:\\s*[·:\\-—]\\s*|\\s+)`, 'i'), '')
    .trim();
  return stripped || trimmed;
}

export function BoardAllArtifactsView({
  board,
  sheets,
  activeSheetId,
  freshnessById,
  linkedDesigns = [],
  linkedRequirement,
  onOpenSheet,
  onPresentFrame,
  onOpenDesign,
  onOpenBrief,
  onOpenSharePanel,
  onCloseOverview,
}: {
  board: DesignBoardEntry;
  sheets: DesignBoardSheet[];
  activeSheetId: string;
  freshnessById: Record<string, SheetFreshnessMeta>;
  linkedDesigns?: LinkedDesignBriefItem[];
  linkedRequirement?: LinkedRequirementBriefItem;
  onOpenSheet: (sheetId: string, focusFrameCode?: string) => void;
  onPresentFrame: (sheetId: string, frameCode: string) => void;
  onOpenDesign: (designId: string) => void;
  onOpenBrief?: (designKey: string) => void;
  onOpenSharePanel: () => void;
  onCloseOverview: () => void;
}) {
  const [activeTab, setActiveTab] = useState<OverviewTab>('all');
  const [sortMode, setSortMode] = useState<OverviewSort>('recent');
  const [searchQuery, setSearchQuery] = useState('');

  const normalizedQuery = searchQuery.trim().toLowerCase();

  const sortedSheets = useMemo(() => {
    const list = sheets.map((sheet, idx) => ({
      sheet,
      idx,
      displayTitle: cleanBoardSheetTitle(sheet.title, idx),
      freshness: freshnessById[sheet.id],
    }));
    if (sortMode === 'recent') {
      list.sort((a, b) => {
        const aUnseen = a.freshness?.unseen ? 1 : 0;
        const bUnseen = b.freshness?.unseen ? 1 : 0;
        if (aUnseen !== bUnseen) return bUnseen - aUnseen;
        return b.sheet.updatedAt.localeCompare(a.sheet.updatedAt);
      });
    }
    return list;
  }, [sheets, freshnessById, sortMode]);

  const frameMatchesFresh = (sheet: DesignBoardSheet, frame: DesignBoardFrame): boolean => {
    const fresh = freshnessById[sheet.id];
    const codeLower = frame.code.toLowerCase();
    const hasExplicitCodes = Boolean(sheet.lastChangedFrameCodes?.length);
    const inChangedCodes = Boolean(
      sheet.lastChangedFrameCodes?.some(c => c.toLowerCase() === codeLower),
    );
    if (fresh?.unseen) {
      if (hasExplicitCodes) return inChangedCodes;
      if (frame.updatedAt && sheet.updatedAt && frame.updatedAt === sheet.updatedAt) return true;
      return !sheet.lastChangeSummary;
    }
    if (fresh?.freshLevel === 'hot' && inChangedCodes && sheet.updatedBy?.kind === 'agent') {
      return true;
    }
    return false;
  };

  const frameFreshBadge = (
    sheet: DesignBoardSheet,
    frame: DesignBoardFrame,
  ): { label: string; byAgent: boolean } | null => {
    if (!frameMatchesFresh(sheet, frame)) return null;
    const byAgent =
      frame.updatedBy?.kind === 'agent' ||
      (!frame.updatedBy && sheet.updatedBy?.kind === 'agent');
    return {
      label: byAgent ? 'Agent 刚改' : '刚更新',
      byAgent,
    };
  };

  const frameIsDecided = (sheet: DesignBoardSheet, frame: DesignBoardFrame): boolean =>
    sheet.winnerFrameId === frame.id ||
    (frame.votes?.length ?? 0) > 0 ||
    (frame.comments?.length ?? 0) > 0;

  const stats = useMemo(() => {
    let totalFrames = 0;
    let freshFrames = 0;
    let decidedFrames = 0;
    const allNotes: Array<{
      sheetId: string;
      sheetTitle: string;
      note: DesignBoardNote;
    }> = [];

    for (let idx = 0; idx < sheets.length; idx += 1) {
      const sheet = sheets[idx]!;
      const sTitle = cleanBoardSheetTitle(sheet.title, idx);
      for (const frame of sheet.frames) {
        totalFrames += 1;
        if (frameMatchesFresh(sheet, frame)) freshFrames += 1;
        if (frameIsDecided(sheet, frame)) decidedFrames += 1;
      }
      for (const note of sheet.notes ?? []) {
        allNotes.push({ sheetId: sheet.id, sheetTitle: sTitle, note });
      }
    }

    const activeShares = (board.shares ?? []).filter(s => !s.revokedAt);
    const resolvedDesigns: LinkedDesignBriefItem[] = [];
    const seenDesignIds = new Set<string>();
    const refIds = [
      ...(board.referencedByDesignIds ?? []),
      ...(board.referencedByDesignId ? [board.referencedByDesignId] : []),
    ];
    for (const d of linkedDesigns) {
      if (!seenDesignIds.has(d.id)) {
        seenDesignIds.add(d.id);
        resolvedDesigns.push(d);
      }
    }
    for (const id of refIds) {
      if (!seenDesignIds.has(id)) {
        seenDesignIds.add(id);
        resolvedDesigns.push({ id, title: `关联正式设计稿 ${id}` });
      }
    }
    const resolvedReq =
      linkedRequirement ??
      (board.promotedDesignKey
        ? { designKey: board.promotedDesignKey, title: `已转入正式需求 ${board.promotedDesignKey}` }
        : undefined);
    const linkedCount =
      resolvedDesigns.length + (resolvedReq ? 1 : 0) + activeShares.length + (board.versions?.length ?? 0);

    return {
      totalFrames,
      freshFrames,
      decidedFrames,
      allNotes,
      activeShares,
      resolvedDesigns,
      resolvedReq,
      linkedCount,
    };
  }, [board, sheets, freshnessById, linkedDesigns, linkedRequirement]);

  const filteredSections = useMemo(() => {
    return sortedSheets
      .map(entry => {
        const notesByFrameId = new Map<string, string[]>();
        if (normalizedQuery && entry.sheet.notes?.length) {
          for (const note of entry.sheet.notes) {
            if (!note.linkedFrameId) continue;
            const noteText = `${note.title} ${note.definition ?? ''} ${note.approach ?? ''} ${note.tradeoff ?? ''} ${note.text ?? ''}`;
            const bucket = notesByFrameId.get(note.linkedFrameId) ?? [];
            bucket.push(noteText);
            notesByFrameId.set(note.linkedFrameId, bucket);
          }
        }
        const frames = entry.sheet.frames.filter(frame => {
          if (activeTab === 'fresh' && !frameMatchesFresh(entry.sheet, frame)) return false;
          if (activeTab === 'decided' && !frameIsDecided(entry.sheet, frame)) return false;
          if (normalizedQuery) {
            const linkedNoteText = (notesByFrameId.get(frame.id) ?? []).join(' ');
            const haystack = `${entry.displayTitle} ${frame.code} ${frame.title} ${linkedNoteText}`.toLowerCase();
            if (!haystack.includes(normalizedQuery)) return false;
          }
          return true;
        });
        return { ...entry, frames };
      })
      .filter(sec => sec.frames.length > 0);
  }, [sortedSheets, activeTab, normalizedQuery, freshnessById]);

  const filteredNotes = useMemo(() => {
    if (!normalizedQuery) return stats.allNotes;
    return stats.allNotes.filter(({ sheetTitle, note }) =>
      `${sheetTitle} ${note.title} ${note.definition ?? ''} ${note.approach ?? ''} ${note.tradeoff ?? ''} ${note.text ?? ''}`
        .toLowerCase()
        .includes(normalizedQuery),
    );
  }, [stats.allNotes, normalizedQuery]);

  const firstVisibleFrame = filteredSections[0]?.frames[0];
  const firstVisibleSheetId = filteredSections[0]?.sheet.id ?? activeSheetId;

  return (
    <div
      className="db-all-overview"
      data-testid="board-all-artifacts-view"
      role="region"
      aria-label={`草稿 ${board.title} 全部稿件全景总览`}
    >
      <div className="db-all-overview-inner">
        <div className="db-all-toolbar">
          <div className="db-all-tabs" role="tablist" aria-label="草稿全部资产筛选">
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'all'}
              data-testid="all-artifacts-tab-all"
              className={`db-all-tab${activeTab === 'all' ? ' db-all-tab--on' : ''}`}
              onClick={() => setActiveTab('all')}
            >
              <span>全部画面</span>
              <small className="db-all-tab-count">{stats.totalFrames}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'fresh'}
              data-testid="all-artifacts-tab-fresh"
              className={`db-all-tab${activeTab === 'fresh' ? ' db-all-tab--on' : ''}`}
              onClick={() => setActiveTab('fresh')}
            >
              {stats.freshFrames > 0 && <i className="db-dot-orange" aria-hidden="true" />}
              <span>刚更新</span>
              <small className="db-all-tab-count">{stats.freshFrames}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'decided'}
              data-testid="all-artifacts-tab-decided"
              className={`db-all-tab${activeTab === 'decided' ? ' db-all-tab--on' : ''}`}
              onClick={() => setActiveTab('decided')}
            >
              <span>已拍板与评审</span>
              <small className="db-all-tab-count">{stats.decidedFrames}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'notes'}
              data-testid="all-artifacts-tab-notes"
              className={`db-all-tab${activeTab === 'notes' ? ' db-all-tab--on' : ''}`}
              onClick={() => setActiveTab('notes')}
            >
              <span>便签与说明</span>
              <small className="db-all-tab-count">{stats.allNotes.length}</small>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === 'linked'}
              data-testid="all-artifacts-tab-linked"
              className={`db-all-tab${activeTab === 'linked' ? ' db-all-tab--on' : ''}`}
              onClick={() => setActiveTab('linked')}
            >
              <span>关联正式稿与交付</span>
              <small className="db-all-tab-count">{stats.linkedCount}</small>
            </button>
          </div>

          <div className="db-all-toolbar-right">
            <label className="db-all-search-wrap">
              <Search size={14} className="db-all-search-icon" aria-hidden="true" />
              <input
                type="search"
                className="db-all-search-input"
                data-testid="all-artifacts-search"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                placeholder="搜本草稿内画面、代号或便签..."
                aria-label="搜索草稿内全部稿件"
              />
              {searchQuery && (
                <button
                  type="button"
                  className="db-all-search-clear"
                  aria-label="清空搜索"
                  onClick={() => setSearchQuery('')}
                >
                  <X size={13} />
                </button>
              )}
            </label>

            {(activeTab === 'all' || activeTab === 'fresh' || activeTab === 'decided') && (
              <div className="db-all-sort-seg" role="group" aria-label="稿纸排序">
                <button
                  type="button"
                  data-testid="all-artifacts-sort-recent"
                  className={`db-all-sort-btn${sortMode === 'recent' ? ' db-all-sort-btn--on' : ''}`}
                  onClick={() => setSortMode('recent')}
                >
                  按最新更新
                </button>
                <button
                  type="button"
                  data-testid="all-artifacts-sort-order"
                  className={`db-all-sort-btn${sortMode === 'order' ? ' db-all-sort-btn--on' : ''}`}
                  onClick={() => setSortMode('order')}
                >
                  按稿纸顺序
                </button>
              </div>
            )}

            {firstVisibleFrame && (
              <button
                type="button"
                className="db-dock-btn db-dock-btn--outline db-mobile-fill-ctrl"
                data-testid="all-artifacts-present-btn"
                onClick={() => onPresentFrame(firstVisibleSheetId, firstVisibleFrame.code)}
              >
                <Play size={14} />
                <span>演示首屏</span>
              </button>
            )}
          </div>
        </div>

        {/* Compact Linked Formal Artifacts Strip (shown on 'all' tab whenever linked items exist) */}
        {activeTab === 'all' && stats.linkedCount > 0 && (
          <div className="db-all-linked-strip" data-testid="all-artifacts-linked-strip">
            <span className="db-all-linked-label">本草稿衍生与关联</span>
            {stats.resolvedDesigns.map(design => (
              <button
                key={design.id}
                type="button"
                className="db-all-linked-chip"
                onClick={() => onOpenDesign(design.id)}
              >
                <Link2 size={13} />
                <code>{design.id}</code>
                <span className="truncate">{design.title}</span>
                {design.status && <span className="db-pill-new">{design.status}</span>}
                <ArrowUpRight size={13} />
              </button>
            ))}
            {stats.resolvedReq && (
              <button
                type="button"
                className="db-all-linked-chip"
                onClick={() => onOpenBrief?.(stats.resolvedReq!.designKey)}
              >
                <Link2 size={13} />
                <code>{stats.resolvedReq.designKey}</code>
                <span className="truncate">{stats.resolvedReq.title}</span>
                <ArrowUpRight size={13} />
              </button>
            )}
            {stats.activeShares.length > 0 && (
              <button
                type="button"
                className="db-all-linked-chip"
                onClick={onOpenSharePanel}
              >
                <Share2 size={13} />
                <span>对外只读分享</span>
                <small>{`${stats.activeShares.length} 条有效链接`}</small>
              </button>
            )}
          </div>
        )}

        {/* Tab Content: Notes across all sheets */}
        {activeTab === 'notes' && (
          <div className="db-all-notes-section" data-testid="all-artifacts-notes-list">
            {filteredNotes.length === 0 ? (
              <div className="db-all-empty">
                <StickyNote size={20} />
                <p>{normalizedQuery ? '未找到匹配的方案便签' : '这份草稿各稿纸中暂未添加方案便签'}</p>
                <button type="button" className="db-dock-btn db-dock-btn--outline" onClick={onCloseOverview}>
                  返回当前画布
                </button>
              </div>
            ) : (
              <div className="db-all-notes-grid">
                {filteredNotes.map(({ sheetId, sheetTitle, note }) => (
                  <article
                    key={`${sheetId}:${note.id}`}
                    className="db-all-note-card"
                    onClick={() => onOpenSheet(sheetId)}
                  >
                    <div className="db-all-note-card-top">
                      <span className="db-pill-muted">
                        <Layers size={12} />
                        <span>{sheetTitle}</span>
                      </span>
                      <span className="db-all-note-jump">前往稿纸</span>
                    </div>
                    <h4>{note.title}</h4>
                    {note.definition && (
                      <p>
                        <strong>定义：</strong>
                        {note.definition}
                      </p>
                    )}
                    {note.approach && (
                      <p>
                        <strong>做法：</strong>
                        {note.approach}
                      </p>
                    )}
                    {note.tradeoff && (
                      <p>
                        <strong>代价：</strong>
                        {note.tradeoff}
                      </p>
                    )}
                    {note.text && !note.definition && <p>{note.text}</p>}
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab Content: Linked formal designs, promoted briefs, external shares & legacy milestones */}
        {activeTab === 'linked' && (
          <div className="db-all-notes-section" data-testid="all-artifacts-linked-list">
            {stats.linkedCount === 0 ? (
              <div className="db-all-empty">
                <Link2 size={20} />
                <p>当前草稿尚未关联正式设计稿、转入需求或对外只读分享链接</p>
                <div className="db-all-empty-actions">
                  <button
                    type="button"
                    className="db-dock-btn db-dock-btn--outline"
                    onClick={onOpenSharePanel}
                  >
                    <Share2 size={14} />
                    <span>创建对外只读分享</span>
                  </button>
                  <button
                    type="button"
                    className="db-dock-btn db-dock-btn--outline"
                    onClick={onCloseOverview}
                  >
                    返回画布拍板转需求
                  </button>
                </div>
              </div>
            ) : (
              <div className="db-all-notes-grid">
                {stats.resolvedDesigns.map(design => (
                  <article
                    key={design.id}
                    className="db-all-note-card"
                    onClick={() => onOpenDesign(design.id)}
                  >
                    <div className="db-all-note-card-top">
                      <span className="db-pill-new">正式设计稿</span>
                      <ExternalLink size={14} />
                    </div>
                    <h4>
                      <code>{design.id}</code> · {design.title}
                    </h4>
                    <p>
                      {design.version ? `当前版本 V${design.version}` : '已关联本草稿作为设计来源'}
                      {design.status ? ` · ${design.status}` : ''}
                    </p>
                  </article>
                ))}
                {stats.resolvedReq && (
                  <article
                    className="db-all-note-card"
                    onClick={() => onOpenBrief?.(stats.resolvedReq!.designKey)}
                  >
                    <div className="db-all-note-card-top">
                      <span className="db-pill-agent">已转正式需求</span>
                      <ExternalLink size={14} />
                    </div>
                    <h4>
                      <code>{stats.resolvedReq.designKey}</code> · {stats.resolvedReq.title}
                    </h4>
                    <p>由草稿定版方案直接转入正式待出稿队列，保留原画面与评审记录。</p>
                  </article>
                )}
                {stats.activeShares.map(share => (
                  <article
                    key={share.id}
                    className="db-all-note-card"
                    onClick={onOpenSharePanel}
                  >
                    <div className="db-all-note-card-top">
                      <span className="db-pill-muted">对外只读分享</span>
                      <Share2 size={14} />
                    </div>
                    <h4>{share.label || `只读分享令牌 ${share.tokenPrefix}...`}</h4>
                    <p>{`由 ${share.createdBy.label} 创建 · 有效期至 ${share.expiresAt.slice(0, 10)}`}</p>
                  </article>
                ))}
                {(board.versions ?? []).map(ver => (
                  <article
                    key={`ver-${ver.version}`}
                    className="db-all-note-card"
                    onClick={onCloseOverview}
                  >
                    <div className="db-all-note-card-top">
                      <span className="db-pill-muted">历史里程碑快照</span>
                      <code>{`v${ver.version}`}</code>
                    </div>
                    <h4>{ver.label}</h4>
                    <p>{`${ver.frameCount} 屏 · ${ver.author.label}${ver.note ? ` · ${ver.note}` : ''}`}</p>
                  </article>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Tab Content: Sheet-Grouped All-Frames Matrix ('all' / 'fresh' / 'decided') */}
        {(activeTab === 'all' || activeTab === 'fresh' || activeTab === 'decided') && (
          <div className="db-all-sections" data-testid="all-artifacts-frame-sections">
            {filteredSections.length === 0 && !(activeTab === 'all' && normalizedQuery && filteredNotes.length > 0) ? (
              <div className="db-all-empty">
                <Layers size={20} />
                <p>
                  {normalizedQuery
                    ? `未找到包含「${searchQuery}」的画面或便签`
                    : activeTab === 'fresh'
                      ? '所有稿纸均已查看完毕，暂无未读新更新'
                      : '当前草稿尚未有已拍板或带评审记录的画面'}
                </p>
                <button
                  type="button"
                  className="db-dock-btn db-dock-btn--outline"
                  onClick={() => {
                    setSearchQuery('');
                    setActiveTab('all');
                  }}
                >
                  查看全部画面
                </button>
              </div>
            ) : (
              <>
                {filteredSections.map(({ sheet, displayTitle, freshness, frames }) => (
                  <section
                    key={sheet.id}
                    className="db-all-sheet-sec"
                    data-testid={`all-artifacts-sheet-${sheet.id}`}
                  >
                    <header className="db-all-sheet-head">
                      <div className="db-all-sheet-head-left">
                        {freshness?.unseen && <i className="db-dot-orange" aria-hidden="true" />}
                        <h3 className="db-all-sheet-title">{displayTitle}</h3>
                        {freshness?.isNewest && <span className="db-pill-new">最新</span>}
                        {freshness?.unseen && freshness.byAgent && (
                          <span className="db-pill-agent">Agent 刚改</span>
                        )}
                        {freshness?.unseen && !freshness.byAgent && (
                          <span className="db-pill-new">有新更新</span>
                        )}
                        {sheet.id === activeSheetId && <span className="db-pill-muted">当前</span>}
                        <span className="db-all-sheet-meta">
                          {sheet.lastChangeSummary
                            ? `${sheet.lastChangeSummary} · ${freshness?.relativeTime ?? ''}`
                            : `${freshness?.relativeTime ?? ''} · 共 ${sheet.frames.length} 屏`}
                        </span>
                      </div>
                      <button
                        type="button"
                        className="db-all-sheet-open-btn"
                        data-testid={`all-artifacts-open-sheet-${sheet.id}`}
                        onClick={() => onOpenSheet(sheet.id)}
                      >
                        <span>{`打开此纸画布 (${sheet.frames.length} 屏)`}</span>
                        <ArrowUpRight size={14} />
                      </button>
                    </header>

                    <div className="db-all-frames-grid">
                      {frames.map(frame => {
                        const meta = extractBoardFramePreviewMeta(frame);
                        const freshBadge = frameFreshBadge(sheet, frame);
                        const isWin = sheet.winnerFrameId === frame.id;
                        const votes = frame.votes?.length ?? 0;
                        const comments = frame.comments?.length ?? 0;
                        const isPortrait = frame.width <= 440 && frame.height >= 620;
                        const label = cleanFrameLabel(frame.code, frame.title);
                        return (
                          <article
                            key={`${sheet.id}:${frame.id}`}
                            className="db-all-frame-card"
                            data-testid={`all-artifacts-card-${sheet.id}-${frame.code}`}
                            onClick={() => onOpenSheet(sheet.id, frame.code)}
                          >
                            <div
                              className="db-all-frame-thumb"
                              data-dark={meta.dark ? 'true' : undefined}
                              data-portrait={isPortrait ? 'true' : undefined}
                              style={{ background: meta.bg }}
                            >
                              <div
                                className="db-all-mini-chrome"
                                style={{ background: meta.surface }}
                              >
                                <span
                                  className="db-all-mini-dot"
                                  style={{ background: meta.accent }}
                                />
                                <span
                                  className="db-all-mini-line"
                                  style={{ background: meta.ink, opacity: 0.24, width: '48%' }}
                                />
                              </div>
                              <div className="db-all-mini-body">
                                <div
                                  className="db-all-mini-card"
                                  style={{ background: meta.surface }}
                                >
                                  <span
                                    className="db-all-mini-heading"
                                    style={{ color: meta.ink }}
                                  >
                                    {meta.headings?.[0] || label}
                                  </span>
                                  <span
                                    className="db-all-mini-bar"
                                    style={{ background: meta.accent, opacity: 0.78 }}
                                  />
                                </div>
                              </div>

                              <div className="db-all-frame-badges">
                                {freshBadge && (
                                  <span
                                    className={freshBadge.byAgent ? 'db-pill-agent' : 'db-pill-new'}
                                    data-testid={`all-artifacts-fresh-badge-${sheet.id}-${frame.code}`}
                                  >
                                    {freshBadge.label}
                                  </span>
                                )}
                                {isWin && <span className="db-pill-new">已定版</span>}
                              </div>

                              <button
                                type="button"
                                className="db-all-frame-present-btn"
                                data-testid={`all-artifacts-present-${sheet.id}-${frame.code}`}
                                title="全屏演示查看此画面"
                                onClick={event => {
                                  event.stopPropagation();
                                  onPresentFrame(sheet.id, frame.code);
                                }}
                              >
                                <Maximize2 size={13} />
                                <span>全屏</span>
                              </button>
                            </div>

                            <footer className="db-all-frame-foot">
                              <div className="db-all-frame-name" title={frame.title}>
                                {label}
                              </div>
                              <div className="db-all-frame-meta">
                                <code>{frame.code}</code>
                                <span>
                                  {votes > 0 || comments > 0
                                    ? `${votes > 0 ? `${votes} 赞同` : ''}${votes > 0 && comments > 0 ? ' · ' : ''}${comments > 0 ? `${comments} 评` : ''}`
                                    : `${frame.width}×${frame.height}`}
                                </span>
                              </div>
                            </footer>
                          </article>
                        );
                      })}
                    </div>
                  </section>
                ))}

                {activeTab === 'all' && normalizedQuery && filteredNotes.length > 0 && (
                  <section
                    className="db-all-sheet-sec"
                    data-testid="all-artifacts-search-notes-sec"
                  >
                    <header className="db-all-sheet-head">
                      <div className="db-all-sheet-head-left">
                        <h3 className="db-all-sheet-title">{`匹配的方案便签 (${filteredNotes.length})`}</h3>
                        <span className="db-all-sheet-meta">点击跳转到所在稿纸画布</span>
                      </div>
                    </header>
                    <div className="db-all-notes-grid">
                      {filteredNotes.map(({ sheetId, sheetTitle, note }) => (
                        <article
                          key={`search-note:${sheetId}:${note.id}`}
                          className="db-all-note-card"
                          onClick={() => onOpenSheet(sheetId)}
                        >
                          <div className="db-all-note-card-top">
                            <span className="db-pill-muted">
                              <Layers size={12} />
                              <span>{sheetTitle}</span>
                            </span>
                            <span className="db-all-note-jump">前往稿纸</span>
                          </div>
                          <h4>{note.title}</h4>
                          {note.definition && (
                            <p>
                              <strong>定义：</strong>
                              {note.definition}
                            </p>
                          )}
                          {note.approach && (
                            <p>
                              <strong>做法：</strong>
                              {note.approach}
                            </p>
                          )}
                          {note.tradeoff && (
                            <p>
                              <strong>代价：</strong>
                              {note.tradeoff}
                            </p>
                          )}
                          {note.text && !note.definition && <p>{note.text}</p>}
                        </article>
                      ))}
                    </div>
                  </section>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
