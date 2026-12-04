import { useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useNavigate } from 'react-router-dom';
import { Copy, Edit, ExternalLink, GitFork, Globe2, MoreHorizontal, Star, Trash2 } from 'lucide-react';
import type { ToolboxItem } from '@/services';
import { useToolboxStore, NEW_BADGE_WINDOW_MS } from '@/stores/toolboxStore';
import { DesktopDownloadDialog } from '@/components/ui/DesktopDownloadDialog';
import ContextMenu, { type ContextMenuItem } from '@/components/ui/ContextMenu';
import { AgentCardArtwork, getAgentCardTask, hasAgentCardArtwork } from '@/components/agent-shell/AgentCardArtwork';
import { useIsMobile } from '@/hooks/useBreakpoint';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { toast } from '@/lib/toast';
import { systemDialog } from '@/lib/systemDialog';
import { getAccent } from '@/lib/tileAccent';
import type { ToolboxDisplayMode } from '../toolboxDisplayMode';
import { getToolIcon } from './toolIcons';

interface ToolCardProps {
  item: ToolboxItem;
  /**
   * 卡片来源：
   * - 'mine'（默认）：BUILTIN 或用户自己的条目；自建的能编辑、公开、删除
   * - 'marketplace'：他人公开的条目，点击直接用原件，创建副本要在菜单里显式选
   */
  source?: 'mine' | 'marketplace';
  displayMode?: ToolboxDisplayMode;
  /** 不按「开发中」分组时（搜索、筛选），在名称旁写明还在开发 */
  showWip?: boolean;
}

/**
 * 画廊里的一格：插画就是卡片，名称和用途写在下面，不再套面板和描边。
 * 平时只有这两样；收藏和「⋯」移上去才出现，已收藏的星标一直亮着。管理操作都在「⋯」和右键里。
 */
export function ToolCard({ item, source = 'mine', displayMode = 'compact', showWip = false }: ToolCardProps) {
  const {
    selectItem, toggleFavorite, favorited, startEdit, forkItem, setCategory, togglePublish, deleteItem,
    awaitingPublish, dismissNewUnpublished, trackRecentlyUsed,
  } = useToolboxStore(useShallow((s) => ({
    selectItem: s.selectItem, toggleFavorite: s.toggleFavorite, favorited: s.favoriteIds.has(item.id), startEdit: s.startEdit,
    forkItem: s.forkItem, setCategory: s.setCategory, togglePublish: s.togglePublish, deleteItem: s.deleteItem,
    awaitingPublish: s.newUnpublishedIds.has(item.id), dismissNewUnpublished: s.dismissNewUnpublished, trackRecentlyUsed: s.trackRecentlyUsed,
  })));
  const navigate = useNavigate();
  const isMobile = useIsMobile();
  const moreRef = useRef<HTMLButtonElement>(null);
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | null>(null);
  const [downloadDialogOpen, setDownloadDialogOpen] = useState(false);
  const [forking, setForking] = useState(false);
  const [togglingPublish, setTogglingPublish] = useState(false);

  const accent = getAccent(item.icon);
  const ToolIcon = getToolIcon(item.icon);
  const hasArtwork = hasAgentCardArtwork(item.agentKey);
  const isCustomized = !!item.routePath;
  const isShared = source === 'marketplace';
  const isBuiltin = item.type === 'builtin';
  // 「我自建的」严格判定：不是 BUILTIN，且是 custom 或有后端返回的创建者 id。
  // 不能拿 createdByName 兜底：内置的代码审查员写着「官方」，会被误判成自建草稿。
  const isOwn = source === 'mine' && !isBuiltin && (item.type === 'custom' || !!item.createdByUserId || !!item.createdBy);
  /** 内置但没有独立页面的普通版，可以复制一份自己改 */
  const isForkableBuiltin = source === 'mine' && isBuiltin && !item.routePath && item.agentKey !== 'prd-agent';
  const isNewShared = isShared && !!item.createdAt && Date.now() - new Date(item.createdAt).getTime() < NEW_BADGE_WINDOW_MS;
  const authorId = item.createdByUserId || item.createdBy;
  // 后端查不到作者时写「用户 #末六位」，不写会误导人的「匿名用户」
  const authorName = item.createdByName || (authorId ? `用户 #${authorId.slice(-6)}` : '官方');
  const pcOnly = !!item.routePath && resolveMobileCompat(item.routePath)?.level === 'pc-only';
  /** 用途前面的一个词：谁做的，或者谁看得见。内置的不写。 */
  const origin = isMobile && pcOnly ? '建议用电脑' : isShared ? authorName : isOwn ? (item.isPublic ? '已公开' : '仅自己可见') : '';
  const purpose = getAgentCardTask(item.agentKey) ?? item.description;

  const handleFork = async () => {
    if (forking) return;
    // 显式二次确认 —— 避免用户误点"拿来吧"后反复创建副本（反人类设计的历史教训）
    const ok = await systemDialog.confirm({
      title: `创建「${item.name}」的副本？`,
      message:
        '复制后你将拥有独立的副本，可以自由修改提示词、模型等参数；原作者的更新不会再同步给你。\n\n' +
        '如果只是想使用原版，直接在详情里对话即可，不需要创建副本。',
      confirmText: '创建副本',
      cancelText: '取消',
    });
    if (!ok) return;
    setForking(true);
    try {
      const forked = await forkItem(item.id);
      if (forked) {
        // 跳到「我的」让用户立刻看到 Fork 出来的副本
        setCategory('mine');
        toast.success('已创建副本', '你的副本已出现在「我的」筛选里');
      } else {
        toast.error('创建副本失败');
      }
    } finally {
      setForking(false);
    }
  };

  const handleClick = () => {
    if (item.agentKey === 'prd-agent') {
      setDownloadDialogOpen(true);
      return;
    }
    trackRecentlyUsed(item.id);
    if (isCustomized && item.routePath) {
      if (item.agentKey === 'cds-agent') {
        window.location.assign(item.routePath);
        return;
      }
      navigate(item.routePath);
    } else {
      selectItem(item);
    }
  };

  const handleTogglePublish = async () => {
    dismissNewUnpublished(item.id);
    if (togglingPublish) return;
    const newValue = !item.isPublic;
    if (newValue) {
      const ok = await systemDialog.confirm({
        title: '确认公开发布',
        message:
          '公开发布后，其他用户会在百宝箱首页的「全部 / 别人的」里看到这个智能体' +
          '（包含名称、描述、提示词、标签；7 天内标「新」）。\n\n' +
          '其他用户默认使用原版（数据存自己名下）；显式「创建副本」才会复制一份。',
        confirmText: '公开发布',
        cancelText: '取消',
      });
      if (!ok) return;
    }
    setTogglingPublish(true);
    try {
      const ok = await togglePublish(item.id, newValue);
      if (ok) toast.success(newValue ? '已公开发布到市场' : '已取消公开');
      else toast.error('操作失败，请稍后重试');
    } finally {
      setTogglingPublish(false);
    }
  };

  const handleDelete = async () => {
    const ok = await systemDialog.confirm({
      title: `删除「${item.name}」？`,
      message: '此操作不可恢复。该智能体下你自己的所有会话与消息也会失去入口（数据会短暂保留但无法继续对话）。',
      tone: 'danger',
      confirmText: '删除',
      cancelText: '取消',
    });
    if (!ok) return;
    const success = await deleteItem(item.id);
    if (success) toast.success('已删除');
    else toast.error('删除失败');
  };

  const copyBuiltin = () => startEdit({
    ...item,
    id: '', // 空 id = 新建
    name: `${item.name}（我的副本）`,
    category: 'custom',
    type: 'custom',
    prompt: item.systemPrompt,
  } as ToolboxItem);

  const menuItems: ContextMenuItem[] = [
    { key: 'open', label: '打开', icon: <ExternalLink size={15} />, onClick: handleClick },
    { key: 'favorite', label: favorited ? '取消收藏' : '收藏', icon: <Star size={15} />, onClick: () => toggleFavorite(item.id) },
    ...(isOwn ? [
      { key: 'edit', label: '编辑', icon: <Edit size={15} />, onClick: () => startEdit(item) },
      { key: 'publish', label: item.isPublic ? '取消公开' : '公开发布', icon: <Globe2 size={15} />, disabled: togglingPublish, onClick: () => { void handleTogglePublish(); } },
      { key: 'delete', label: '删除', icon: <Trash2 size={15} />, danger: true, onClick: () => { void handleDelete(); } },
    ] : []),
    ...(isForkableBuiltin ? [{ key: 'copy', label: '复制并编辑', icon: <Copy size={15} />, onClick: copyBuiltin }] : []),
    ...(isShared ? [{ key: 'fork', label: forking ? '复制中…' : '创建副本', icon: <GitFork size={15} />, disabled: forking, onClick: () => { void handleFork(); } }] : []),
  ];
  const facts = [
    item.description,
    item.tags.length > 0 && `标签：${item.tags.join('、')}`,
    item.usageCount > 0 && `用过 ${item.usageCount} 次`,
    isShared && (item.forkCount ?? 0) > 0 && `被复制 ${item.forkCount} 次`,
  ].filter(Boolean).join('\n');

  return (
    <article
      className="tool-tile"
      data-display-mode={displayMode}
      data-has-artwork={hasArtwork}
      title={facts}
      onClick={handleClick}
      onContextMenu={(event) => { event.preventDefault(); setMenuAt({ x: event.clientX, y: event.clientY }); }}
    >
      <div className="tool-tile-art" style={hasArtwork ? undefined : { background: accent.soft, color: accent.color }}>
        {hasArtwork ? <AgentCardArtwork agentKey={item.agentKey} tint={accent.color} /> : <ToolIcon size={34} strokeWidth={1.6} />}
      </div>
      <div className="tool-tile-body">
        <div className="min-w-0 flex-1">
          <h3 className="tool-tile-title">
            <button type="button" className="tool-tile-name" onClick={(event) => { event.stopPropagation(); handleClick(); }}>{item.name}</button>
            {isNewShared && <span className="tool-tile-mark" data-kind="new" title="七天内新公开">新</span>}
            {showWip && isBuiltin && item.wip && <span className="tool-tile-mark">开发中</span>}
          </h3>
          <p className="tool-tile-desc">{origin && <span>{origin}</span>}{purpose}</p>
        </div>
        <div className="tool-tile-actions" onClick={(event) => event.stopPropagation()}>
          {/* 刚建好还没公开的，把「公开发布」直接摆出来，点过一次就收回菜单 */}
          {isOwn && !item.isPublic && awaitingPublish && (
            <button type="button" className="tool-tile-publish" disabled={togglingPublish} onClick={() => { void handleTogglePublish(); }}>公开发布</button>
          )}
          <button type="button" className="tool-tile-action" data-quiet={favorited ? undefined : true} aria-pressed={favorited}
            aria-label={`${favorited ? '取消收藏' : '收藏'}${item.name}`} title={favorited ? '取消收藏' : '收藏'} onClick={() => toggleFavorite(item.id)}>
            <Star size={16} fill={favorited ? 'currentColor' : 'none'} />
          </button>
          <button ref={moreRef} type="button" className="tool-tile-action" data-quiet={menuAt ? undefined : true} aria-haspopup="menu" aria-expanded={!!menuAt}
            aria-label={`${item.name}的更多操作`} title="更多操作"
            onClick={(event) => { const box = event.currentTarget.getBoundingClientRect(); setMenuAt(menuAt ? null : { x: box.left, y: box.bottom + 4 }); }}>
            <MoreHorizontal size={16} />
          </button>
        </div>
      </div>
      {/* 菜单和下载框挂在 body 上，但点击仍会沿组件树冒泡回卡片，在这里拦住 */}
      <div className="contents" onClick={(event) => event.stopPropagation()} onContextMenu={(event) => event.stopPropagation()}>
        {menuAt && <ContextMenu items={menuItems} x={menuAt.x} y={menuAt.y} anchorRef={moreRef} onClose={() => setMenuAt(null)} label={`${item.name}的操作`} />}
        <DesktopDownloadDialog open={downloadDialogOpen} onOpenChange={setDownloadDialogOpen} />
      </div>
    </article>
  );
}
