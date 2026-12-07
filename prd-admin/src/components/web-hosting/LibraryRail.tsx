import { useId, useState } from 'react';
import { ChevronDown, ChevronUp, Folder, FolderOpen, Globe, Hash, LayoutGrid, LibraryBig, Link2, Lock, Plus, X } from 'lucide-react';
import { SegmentPills } from '@/components/design/SegmentPills';
import { WEB_PAGE_MIME } from './SiteCard';
import { buildWebPageFolderSlot } from './folderDrop';
import './LibraryRail.css';

export type SiteVisibilityFilter = 'all' | 'public' | 'restricted';

const VISIBILITY_ICON: Record<SiteVisibilityFilter, React.ReactNode> = {
  all: <LayoutGrid size={14} aria-hidden />,
  public: <Globe size={14} aria-hidden />,
  restricted: <Lock size={14} aria-hidden />,
};

export type LibrarySection = 'library' | 'collections';

/**
 * 主控台常驻左栏：最上面选空间，下面在「资产库」和「合集」之间切换；
 * 资产库再由上往下逐级缩小「我在看哪一批」——可见范围（含「分享中」）→ 文件夹 / 分组 → 标签。
 * 「分享中」是一个筛选，不是另一个工作区：点它右侧换成分享链接列表（2026-12-07 用户要求）。
 *
 * 为什么是常驻栏而不是「筛选」气泡：这几样回答的是「我现在在看哪一批」，
 * 是用户全程都要能看见的定位信息（`.claude/rules/guided-exploration.md`）。移动端仍走筛选抽屉。
 * 栏自己不画底色和竖线：它和正文是同一个面，靠留白分开。
 */
export function LibraryRail({
  spaceSwitcher,
  visibility,
  visibilityOptions,
  countsReady,
  onVisibility,
  section,
  onSection,
  sharesActive,
  shareCount,
  onShares,
  folders,
  activeFolder,
  onFolder,
  folderCounts,
  onCreateFolder,
  teamTree,
  tags,
  activeTag,
  onTag,
  filterCount,
  onClearFilters,
  footer,
}: {
  spaceSwitcher: React.ReactNode;
  visibility: SiteVisibilityFilter;
  visibilityOptions: readonly { key: SiteVisibilityFilter; label: string; count: number }[];
  /** 列表还没回来时不报数字 */
  countsReady: boolean;
  onVisibility: (value: SiteVisibilityFilter) => void;
  section: LibrarySection;
  onSection: (value: LibrarySection) => void;
  /** 右侧正在显示分享链接列表 */
  sharesActive: boolean;
  /** 有效分享链接数；还没读回来时传 null */
  shareCount: number | null;
  onShares: () => void;
  /** 个人空间的文件夹清单；团队空间传 undefined，改用 teamTree */
  folders?: string[];
  activeFolder?: string | null;
  onFolder?: (folder: string | null) => void;
  folderCounts?: Map<string, number>;
  onCreateFolder?: (name: string) => Promise<boolean>;
  /** 团队空间的专题/分类树（页面传入已配好回调的 TeamGroupsTree） */
  teamTree?: React.ReactNode;
  tags: { tag: string; count: number }[];
  activeTag: string | null;
  onTag: (tag: string | null) => void;
  filterCount: number;
  onClearFilters: () => void;
  footer?: React.ReactNode;
}) {
  const [tagsExpanded, setTagsExpanded] = useState(false);
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderName, setFolderName] = useState('');
  const [creatingFolderPending, setCreatingFolderPending] = useState(false);
  const VISIBLE_TAGS = 8;
  const tagListId = useId();
  // 收起时仍保留当前筛选，避免已选的长尾标签从导航中消失。
  const shownTags = tagsExpanded ? tags : tags.filter((tag, index) => index < VISIBLE_TAGS || tag.tag === activeTag);
  const restTags = tags.length - shownTags.length;

  const submitFolder = async () => {
    const name = folderName.trim();
    if (!name || !onCreateFolder || creatingFolderPending) return;
    setCreatingFolderPending(true);
    try {
      const created = await onCreateFolder(name);
      if (created) {
        setFolderName('');
        setCreatingFolder(false);
      }
    } finally {
      setCreatingFolderPending(false);
    }
  };

  return (
    <aside data-tour-id="webpages-library-rail" className="web-library-rail">
      <div className="shrink-0 pb-2">{spaceSwitcher}</div>
      <SegmentPills
        ariaLabel="资产库或合集"
        className="web-library-rail__section"
        options={[
          { value: 'library', label: '资产库', icon: <FolderOpen size={13} />, dataTourId: 'webpages-tab-library' },
          { value: 'collections', label: '合集', icon: <LibraryBig size={13} />, dataTourId: 'webpages-tab-collections' },
        ]}
        value={section}
        onChange={onSection}
      />
      <div className="web-library-rail__scroll">
      {section === 'library' && <>
      <div className="side-nav" role="group" aria-label="网页筛选" title="按已载入的网页统计，筛选不改变分享权限">
        {visibilityOptions.map(({ key, label, count }) => (
          <button key={key} type="button" className="side-nav-item" aria-pressed={!sharesActive && visibility === key} onClick={() => onVisibility(key)}>
            {VISIBILITY_ICON[key]}
            <span className="truncate">{label}</span>
            <span className="side-nav-count">{countsReady ? count : '—'}</span>
          </button>
        ))}
        {/* 数字要说清是哪一档，否则用户不知道过期的算不算 */}
        <button type="button" className="side-nav-item" aria-pressed={sharesActive} onClick={onShares}
          data-tour-id="webpages-tab-shares" title="查看有效、已过期和已撤销的分享链接">
          <Link2 size={14} aria-hidden />
          <span className="truncate">分享中</span>
          <span className="side-nav-count">{shareCount === null ? '—' : `有效 ${shareCount}`}</span>
        </button>
      </div>

      <div>
        <div className="side-nav-heading">
          <span>{teamTree ? '分组' : '文件夹'}</span>
          <div className="flex items-center gap-1">
            {onCreateFolder && (
              <button
                type="button"
                onClick={() => { setCreatingFolder((value) => !value); setFolderName(''); }}
                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded text-token-muted transition-colors hover-bg-soft hover-text-primary"
                title="创建一个可拖入网页的文件夹"
                aria-label="创建文件夹"
                data-tour-id="webpages-create-folder"
              >
                {creatingFolder ? <X size={13} /> : <Plus size={13} />}
              </button>
            )}
            {filterCount > 0 && (
              <button
                type="button"
                onClick={onClearFilters}
                className="text-[11px]"
                style={{ color: 'var(--text-muted)' }}
                data-clear-filters
                title="清空文件夹、标签、来源和公开状态筛选"
              >
                清空筛选 {filterCount}
              </button>
            )}
          </div>
        </div>
        {teamTree ?? (
          <div className="side-nav" data-tour-id="webpages-folders">
            {creatingFolder && (
              <div className="mb-1 flex items-center gap-1">
                <input
                  autoFocus
                  value={folderName}
                  disabled={creatingFolderPending}
                  onChange={(event) => setFolderName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter') void submitFolder();
                    if (event.key === 'Escape') { setCreatingFolder(false); setFolderName(''); }
                  }}
                  placeholder="文件夹名称"
                  aria-label="文件夹名称"
                  className="h-7 min-w-0 flex-1 rounded-md px-2 text-[11px] outline-none"
                  style={{ background: 'var(--bg-input)', border: '1px solid var(--accent-primary)', color: 'var(--text-primary)' }}
                />
                <button
                  type="button"
                  disabled={!folderName.trim() || creatingFolderPending}
                  onClick={() => void submitFolder()}
                  className="h-7 shrink-0 rounded-md px-2 text-[10px] font-semibold disabled:opacity-40"
                  style={{ background: 'var(--accent-primary)', color: 'var(--accent-on-primary)' }}
                >
                  创建
                </button>
              </div>
            )}
            {(folders ?? []).map((f) => (
              <button
                key={f}
                type="button"
                onClick={() => onFolder?.(activeFolder === f ? null : f)}
                aria-pressed={activeFolder === f}
                className="web-folder-drop-target side-nav-item"
                data-dock-slot={buildWebPageFolderSlot(f)}
                data-dock-mime={WEB_PAGE_MIME}
                data-tour-id="webpages-folder-drop-target"
              >
                <Folder size={14} aria-hidden />
                <span className="min-w-0 flex-1 truncate">{f}</span>
                {folderCounts?.get(f) !== undefined && (
                  <span className="web-folder-drop-target__count side-nav-count">{folderCounts.get(f)}</span>
                )}
                <span className="web-folder-drop-target__hint">松开移入</span>
              </button>
            ))}
            {(folders ?? []).length === 0 && (
              <div className="px-2.5 py-1 text-[12px] leading-5 text-token-muted">
                新建文件夹后，把网页卡片拖进来就能归类
              </div>
            )}
          </div>
        )}
      </div>

      {tags.length > 0 && (
        <section aria-label="标签筛选" className="web-library-tags">
          <div className="side-nav-heading">
            <span>标签</span>
            {activeTag && <button type="button" onClick={() => onTag(null)} aria-label="清除标签筛选" title="清除标签筛选" className="web-library-tags__clear">
              <X size={12} aria-hidden="true" />
            </button>}
          </div>
          <div id={tagListId} className="side-nav">
            {shownTags.map(({ tag, count }) => (
              <button key={tag} type="button" className="web-library-tags__item side-nav-item"
                aria-pressed={activeTag === tag} title={`${tag} · ${count} 个网页`}
                onClick={() => onTag(activeTag === tag ? null : tag)}>
                <Hash size={14} aria-hidden="true" />
                <span className="web-library-tags__name">{tag}</span>
                <span className="web-library-tags__count side-nav-count">{count}</span>
              </button>
            ))}
          </div>
          {tags.length > VISIBLE_TAGS && (tagsExpanded || restTags > 0) && (
            <button type="button" className="web-library-tags__more side-nav-item" aria-expanded={tagsExpanded} aria-controls={tagListId}
              onClick={() => setTagsExpanded((expanded) => !expanded)}>
              {tagsExpanded ? <ChevronUp size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />}
              {tagsExpanded ? '收起标签' : `更多标签 · ${restTags}`}
            </button>
          )}
        </section>
      )}

      {footer}
      </>}
      </div>
    </aside>
  );
}
