import { useShallow } from 'zustand/react/shallow';
import { TaskDiscovery } from './components/TaskDiscovery';
import { useEffect, useMemo, useState } from 'react';
import { useHistoryBackedView } from '@/hooks/useHistoryBackedView';
import { Surface } from '@/components/design/Surface';
import { useToolboxStore, BUILTIN_TOOLS, type ToolboxCategory } from '@/stores/toolboxStore';
import {
  Package,
  Search,
  Plus,
  User,
  Star,
  Globe2,
  X,
  LayoutGrid,
  List,
} from 'lucide-react';
import { Button } from '@/components/design/Button';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { isMobileCreationTool, mobileCreationTools } from '@/lib/mobileEntries';
import { useAuthStore } from '@/stores/authStore';
import { ToolCard } from './components/ToolCard';
import { ToolDetail } from './components/ToolDetail';
import { ToolEditor } from './components/ToolEditor';
import { ToolRunner } from './components/ToolRunner';
import { BasicCapabilities } from './components/BasicCapabilities';
import { QuickCreateWizard } from './components/QuickCreateWizard';
import { ToolboxPageShell, type ToolboxSegmentedItem } from './components/ToolboxShell';
import { SegmentPills } from '@/components/design/SegmentPills';
import {
  readToolboxDisplayMode,
  writeToolboxDisplayMode,
  type ToolboxDisplayMode,
} from './toolboxDisplayMode';
import { searchToolboxItems } from './toolboxSearch';
import './toolbox-discovery.css';

// 权属维度（原有）
const CATEGORY_TABS: ToolboxSegmentedItem[] = [
  { key: 'all', label: '全部工具' },
  { key: 'mine', label: '我的创建', icon: <User size={14} /> },
  { key: 'others', label: '公开共享', icon: <Globe2 size={14} /> },
  { key: 'favorite', label: '收藏', icon: <Star size={14} /> },
];

// 功能类型维度（新增）
const KIND_TABS: ToolboxSegmentedItem[] = [
  { key: 'all', label: '全部类型' },
  { key: 'agent', label: '智能体' },
  { key: 'tool', label: '工具' },
];

const DISPLAY_MODES: Array<{
  key: ToolboxDisplayMode;
  label: string;
  description: string;
  icon: typeof LayoutGrid;
}> = [
  { key: 'compact', label: '画廊视图', description: '画廊视图', icon: LayoutGrid },
  { key: 'list', label: '列表视图', description: '列表视图', icon: List },
];

export default function AiToolboxPage() {
  const { isMobile } = useBreakpoint();
  const [displayMode, setDisplayMode] = useState<ToolboxDisplayMode>(() =>
    readToolboxDisplayMode(typeof window === 'undefined' ? undefined : window.localStorage)
  );
  const {
    view,
    pageTab,
    category,
    searchQuery,
    items: loadedItems,
    selectedItem,
    favoriteIds,
    funcKindFilter,
    activeTagFilter,
    setPageTab,
    setCategory,
    setSearchQuery,
    setFuncKindFilter,
    setActiveTagFilter,
    loadItems,
    startCreate,
  } = useToolboxStore(useShallow((s) => ({ view: s.view, pageTab: s.pageTab, category: s.category, searchQuery: s.searchQuery, items: s.items, selectedItem: s.selectedItem, favoriteIds: s.favoriteIds, funcKindFilter: s.funcKindFilter, activeTagFilter: s.activeTagFilter, setPageTab: s.setPageTab, setCategory: s.setCategory, setSearchQuery: s.setSearchQuery, setFuncKindFilter: s.setFuncKindFilter, setActiveTagFilter: s.setActiveTagFilter, loadItems: s.loadItems, startCreate: s.startCreate })));

  // 接口返回前先用内置清单：首屏立刻有内容，自建和公开的到了再并进来
  const permissions = useAuthStore((s) => s.permissions);
  const isRoot = useAuthStore((s) => s.isRoot);
  const catalog = loadedItems.length > 0 ? loadedItems : BUILTIN_TOOLS;
  const creation = useMemo(() => isMobile
    ? mobileCreationTools(catalog, permissions, isRoot).map(({ tool }) => tool)
    : [], [catalog, permissions, isRoot, isMobile]);
  const items = useMemo(() => isMobile
    ? catalog.filter((item) => !isMobileCreationTool(item) || creation.includes(item))
    : catalog, [catalog, creation, isMobile]);

  useEffect(() => {
    loadItems();
  }, [loadItems]);

  // 网格 -> 详情/创建/编辑/运行 都是全屏级视图切换，必须进浏览器历史：
  // 右滑/浏览器返回 = 关当前视图回网格，而不是跳出整个百宝箱。
  // detail 带 item id（支持恢复）；create/edit/running/quick-create 只记视图名（刷新不恢复，回落网格）。
  useHistoryBackedView({
    param: 'panel',
    value:
      view === 'grid' ? null
      : (view === 'detail' || view === 'running') && selectedItem ? `${view}.${selectedItem.id}`
      : view,
    onExit: () => useToolboxStore.getState().backToGrid(),
    onRestore: (v) => {
      if (v.startsWith('detail.')) {
        const store = useToolboxStore.getState();
        const item = store.items.find((it) => it.id === v.slice('detail.'.length));
        if (!item) return false;
        store.selectItem(item);
        return;
      }
      return false;
    },
  });

  // 筛选：权属 + 类型 + Tag + 搜索
  const filteredItems = useMemo(() => {
    let result = items;

    if (category === 'mine') {
      result = result.filter((item) => item.ownership === 'mine');
    } else if (category === 'others') {
      result = result.filter((item) => item.ownership === 'others');
    } else if (category === 'favorite') {
      result = result.filter((item) => favoriteIds.has(item.id));
    }

    if (funcKindFilter !== 'all') {
      result = result.filter((item) => (item.kind ?? 'agent') === funcKindFilter);
    }

    if (activeTagFilter) {
      const lowerTag = activeTagFilter.toLowerCase();
      result = result.filter((item) =>
        item.tags.some((t) => t.toLowerCase() === lowerTag)
      );
    }

    return searchToolboxItems(result, searchQuery);
  }, [items, category, searchQuery, favoriteIds, funcKindFilter, activeTagFilter]);

  // 只在手机默认视图把创作工具前置，仍保留卡片的开发标识、收藏与菜单。
  const hasActiveFilters = funcKindFilter !== 'all' || !!activeTagFilter || !!searchQuery.trim();
  const pinCreation = creation.length > 0 && category === 'all' && !hasActiveFilters;
  const recentItems = useMemo(
    () => pinCreation ? items.filter((item) => !creation.includes(item)) : items,
    [pinCreation, items, creation],
  );
  const groups = useMemo(() => {
    // 只授权一个入口时用一整行，不让画廊留下半行空白。
    const pinned = pinCreation ? [{ key: 'creation', title: '创作与托管', note: '', items: creation, mode: creation.length === 1 ? 'list' as const : displayMode }] : [];
    const rest = pinCreation ? recentItems : filteredItems;
    if (!rest.length) return pinned;
    const ready = rest.filter((item) => !item.wip);
    const wip = rest.filter((item) => item.wip);
    if (searchQuery.trim() || ready.length === 0 || wip.length === 0) return [...pinned, { key: 'all', title: '', note: '', items: rest, mode: displayMode }];
    return [
      ...pinned,
      { key: 'ready', title: '可以直接用', note: '', items: ready, mode: displayMode },
      { key: 'wip', title: '开发中', note: '可以打开试用，功能还会变', items: wip, mode: displayMode },
    ];
  }, [filteredItems, searchQuery, pinCreation, creation, recentItems, displayMode]);

  // Render based on current view
  if (view === 'detail' && selectedItem) {
    return <ToolDetail />;
  }

  if (view === 'quick-create') {
    return <QuickCreateWizard />;
  }

  if (view === 'create' || view === 'edit') {
    return <ToolEditor />;
  }

  if (view === 'running' && selectedItem) {
    return <ToolRunner />;
  }

  // Render based on page tab
  if (pageTab === 'capabilities') {
    return <BasicCapabilities />;
  }

  const resetFilters = () => {
    setFuncKindFilter('all');
    setActiveTagFilter(null);
    setSearchQuery('');
  };
  const browseAllTools = () => {
    resetFilters();
    setCategory('all');
  };
  const emptyStates = {
    all: { title: '暂无工具', description: '可用工具会显示在这里。' },
    mine: { title: '你还没有创建过智能体', description: '创建一个智能体，保存自己的提示词和配置。' },
    others: { title: '还没有公开共享的智能体', description: '其他用户公开发布后，你可以在这里直接使用。' },
    favorite: { title: '还没有收藏工具', description: '点击工具卡片上的星标，把常用工具留在这里。' },
  };
  const emptyState = hasActiveFilters
    ? { title: '没有找到匹配的工具', description: '试试更短的关键词，或清除筛选后查看当前分类的工具。' }
    : emptyStates[category];

  const handleDisplayModeChange = (mode: ToolboxDisplayMode) => {
    setDisplayMode(mode);
    writeToolboxDisplayMode(
      typeof window === 'undefined' ? undefined : window.localStorage,
      mode,
    );
  };

  const search = (
    <div className="toolbox-discovery-search">
      <Search size={15} aria-hidden />
      <input
        type="search"
        aria-label="搜索工具"
        data-tour-id="toolbox-search"
        placeholder="搜索工具"
        value={searchQuery}
        onChange={(e) => setSearchQuery(e.target.value)}
      />
      {searchQuery && (
        <button type="button" onClick={() => setSearchQuery('')} aria-label="清空搜索"><X size={13} /></button>
      )}
    </div>
  );
  const createButton = <Button variant="primary" size="sm" onClick={startCreate} aria-label="创建智能体"><Plus size={14} />{!isMobile && '创建智能体'}</Button>;

  return (
    <ToolboxPageShell
      pageTab={pageTab}
      onPageTabChange={isMobile ? undefined : setPageTab}
      contentClassName={isMobile ? 'flex-none' : 'overflow-auto'}
      className="toolbox-gallery"
      primaryAction={
        <div className={isMobile ? "toolbox-mobile-head" : "toolbox-header-actions"}>
          {search}
          {createButton}
        </div>
      }
      controls={
        <div className="toolbox-gallery-toolbar">
          <SegmentPills
            semantics="tabs"
            ariaLabel="工具分类"
            options={CATEGORY_TABS.map(({ key, ...tab }) => ({ ...tab, value: key }))}
            value={category}
            onChange={(key) => setCategory(key as ToolboxCategory)}
          />
          <div className="toolbox-gallery-options">
            {/* 按任务筛选与「类型」是同一类动作，收成同一排的下拉；原先单独占一整行 */}
            <TaskDiscovery items={items} compact />
            <select
              className="toolbar-fill"
              aria-label="工具类型"
              value={funcKindFilter}
              onChange={(e) => setFuncKindFilter(e.target.value as 'all' | 'agent' | 'tool')}
            >
              {KIND_TABS.map((kind) => <option key={kind.key} value={kind.key}>{kind.label}</option>)}
            </select>
            <SegmentPills
              ariaLabel="展示方式"
              options={DISPLAY_MODES.map((mode) => ({ value: mode.key, label: mode.label, icon: <mode.icon size={15} aria-hidden />, iconOnly: true }))}
              value={displayMode}
              onChange={handleDisplayModeChange}
            />
            <span className="sr-only" role="status" aria-live="polite">{filteredItems.length} 个工具</span>
          </div>
        </div>
      }
    >
      <TaskDiscovery items={recentItems} recentOnly />
      {hasActiveFilters && (
        <div className="toolbox-results-heading">
          <div className="toolbox-results-title">
            {searchQuery.trim() && <span>搜索结果</span>}
            {activeTagFilter && (
              <button className="toolbox-active-tag-chip" onClick={() => setActiveTagFilter(null)} title="清除标签过滤">
                {activeTagFilter}<X size={11} />
              </button>
            )}
          </div>
          <button type="button" className="toolbox-quick-more" onClick={resetFilters}>清除筛选</button>
        </div>
      )}

      {filteredItems.length === 0 ? (
        <Surface variant="inset" className="toolbox-discovery-empty flex flex-col items-center justify-center gap-4 rounded-xl">
          <div className="toolbox-empty-icon">
            {category === 'favorite' && !hasActiveFilters ? <Star size={25} /> : <Package size={25} />}
          </div>
          <div className="text-center">
            <div className="text-sm font-medium mb-2 text-token-secondary">{emptyState.title}</div>
            <div className="text-xs text-token-muted">{emptyState.description}</div>
          </div>
          {category === 'mine' && !hasActiveFilters ? (
            <Button variant="primary" size="sm" onClick={startCreate}><Plus size={13} />创建智能体</Button>
          ) : (
            <Button variant="secondary" size="sm" onClick={hasActiveFilters ? resetFilters : browseAllTools}>
              {hasActiveFilters ? '清除筛选' : '浏览全部工具'}
            </Button>
          )}
        </Surface>
      ) : (
        groups.map((group) => (
          <section key={group.key} className="toolbox-group" aria-label={group.title}>
            {group.title && <h2 className="toolbox-group-heading">{group.title}<span>{group.items.length}</span>{group.note && <small>{group.note}</small>}</h2>}
            <div className="toolbox-card-grid" data-display-mode={group.mode}>
              {group.items.map((item) => (
                <ToolCard
                  key={item.id}
                  item={item}
                  source={item.ownership === 'others' ? 'marketplace' : 'mine'}
                  displayMode={group.mode}
                  showWip={group.key === 'all' || group.key === 'creation'}
                />
              ))}
            </div>
          </section>
        ))
      )}
    </ToolboxPageShell>
  );
}
