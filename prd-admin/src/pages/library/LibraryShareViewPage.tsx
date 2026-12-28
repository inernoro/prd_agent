import { searchDocStoreShareEntries } from '@/services/real/documentStore';
/**
 * LibraryShareViewPage — 知识库 / 单篇文档「分享链接」公开展示页
 *
 * 路径：/s/lib/:token （统一分享路由，对齐 /s/wp/、/s/skill/）
 *
 * 直接复用知识库的 DocBrowser 组件（只读模式：不传任何写操作 callback，
 * UI 自动隐藏新建/上传/编辑/删除/重命名等入口）。这样：
 *   - 样式/能力与 DocumentStorePage 永远一致
 *   - 后续 DocBrowser 的优化（懒加载、TOC、搜索高亮、响应式）分享页自动获得
 *   - 不再有「分享页和知识库自己看长得不一样」的漂移
 *
 * 数据层走 main 的 token 门禁匿名端点（getDocStoreShareView / listDocStoreShareEntries /
 * getDocStoreShareEntryContent），可展示「私有库的分享」，支持两种范围：
 *   - 整库分享（entryId 为空）：文件树 + 全部文档只读浏览
 *   - 单篇分享（entryId 非空）：只展示那一篇
 */
import { useEffect, useState, useCallback, useMemo, type MouseEventHandler, type ReactNode } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { ArrowLeft, ArrowRight, ShieldCheck, BookOpen, AlertCircle, Eye, FileText, Orbit, Network, KeyRound, Lock } from 'lucide-react';
import { useAuthStore } from '@/stores/authStore';
import { SegmentPills } from '@/components/design/SegmentPills';
import { DocBrowser } from '@/components/doc-browser/DocBrowser';
import type { DocBrowserEntry, EntryPreview } from '@/components/doc-browser/DocBrowser';
import type { DocBrowserSortMode } from '@/components/doc-browser/docBrowserSort';
import { DocumentGalaxyView, type GalaxyLabelMode } from '@/pages/document-store/DocumentGalaxyView';
import { UniverseGraphPage } from '@/pages/document-store/UniverseGraphPage';
import {
  getDocStoreShareView,
  listDocStoreShareEntries,
  getDocStoreShareEntryContent,
  getDocStoreShareGraph,
  getDocumentStore,
} from '@/services';
import type { DocStoreShareView, DocumentEntry } from '@/services/contracts/documentStore';
import { MapSectionLoader } from '@/components/ui/VideoLoader';
import { ThemeModeToggle } from '@/components/ui/ThemeModeToggle';
import { setWikilinkEntries } from '@/lib/wikilinkCache';
import { transitionThemeMode } from '@/lib/themeTransition';
import { useApplyDocumentTheme } from '@/hooks/useApplyDocumentTheme';
import { useMobileThemeStore, useResolvedThemeMode } from '@/stores/mobileThemeStore';
import { useReaderChromeStore } from '@/stores/readerChromeStore';
import { useIsMobile } from '@/hooks/useBreakpoint';
import {
  parseLibraryShareViewMode,
  resolveShareKnowledgeBaseReturnPath,
  resolveControlledSharedEntryId,
  resolveInitialSharedEntryId,
  resolveLibraryShareSortMode,
  resolveSharedWikilinkEntryId,
  withLibraryShareEntry,
  withLibraryShareSortMode,
  withLibraryShareViewMode,
  type LibraryShareViewMode,
} from './libraryShareViewMode';

const SANS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

export function LibraryShareViewPage() {
  // 移动端沉浸阅读：分享页无 AppShell，自己消费 DocBrowser 的顶栏接管
  //（文档标题 + 返回一条顶栏，标题条/简介条/查看方式条全部让位）
  const isMobileViewport = useIsMobile();
  const readerOverride = useReaderChromeStore((s) => s.override);
  const { token } = useParams<{ token: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  // 「随系统」下必须按当前真正显示的明暗来翻面，否则点了没反应
  const resolvedThemeMode = useResolvedThemeMode();
  const setThemeMode = useMobileThemeStore((s) => s.setMode);
  const [searchParams, setSearchParams] = useSearchParams();
  // URL ?entry={id} 优先级最高：归档脚本/外部链接可指定一打开就高亮某篇
  const entryFromUrl = searchParams.get('entry');
  const viewFromUrl = searchParams.get('view');
  const sortFromUrl = searchParams.get('sort');

  const [view, setView] = useState<DocStoreShareView | null>(null);
  const [entries, setEntries] = useState<DocumentEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [unlockedCode, setUnlockedCode] = useState<{ token: string; code: string } | null>(null);
  const [draftAccessCode, setDraftAccessCode] = useState<string>('');
  const [selectedEntryId, setSelectedEntryId] = useState<string | undefined>(undefined);
  const activeAccessCode = token && unlockedCode?.token === token ? unlockedCode.code : '';
  const [galaxyLabelMode, setGalaxyLabelMode] = useState<GalaxyLabelMode>('content');
  const [canOpenStore, setCanOpenStore] = useState(false);

  // 这一页在 AppShell 之外，壳层的主题接线够不着它 —— 用共享 hook，
  // 它把解析后的明暗也放进 deps，'system' 偏好下系统一变这里会重新落 DOM。
  useApplyDocumentTheme(location.pathname);

  useEffect(
    () => () => document.documentElement.removeAttribute('data-theme'),
    [],
  );

  const toggleTheme = useCallback<MouseEventHandler<HTMLButtonElement>>((event) => {
    transitionThemeMode({
      mode: resolvedThemeMode === 'light' ? 'dark' : 'light',
      pathname: location.pathname,
      origin: event,
      commit: setThemeMode,
    });
  }, [location.pathname, setThemeMode, resolvedThemeMode]);

  const shareSortMode = useMemo(
    () => resolveLibraryShareSortMode(
      sortFromUrl,
      entries.some((entry) => Number.isFinite(entry.sortOrder)),
    ),
    [entries, sortFromUrl],
  );

  // 切换分享 token 时立即清空草稿与旧分享解锁态，避免把上一个分享的提取码误发给新分享
  useEffect(() => {
    setDraftAccessCode('');
    setUnlockedCode((prev) => (prev && prev.token === token ? prev : null));
    setSelectedEntryId(undefined);
  }, [token]);

  useEffect(() => {
    if (!token) return;
    let mounted = true;
    setLoading(true);
    setError(null);
    setErrorCode(null);
    Promise.all([
      getDocStoreShareView(token, activeAccessCode || undefined),
      listDocStoreShareEntries(token, activeAccessCode || undefined),
    ]).then(([viewRes, entriesRes]) => {
      if (!mounted) return;
      if (viewRes.success) {
        setView(viewRes.data);
      } else {
        setErrorCode(viewRes.error?.code ?? null);
        setError(viewRes.error?.message ?? '分享链接不存在或已撤销');
      }
      if (entriesRes.success) setEntries(entriesRes.data.items);
      setLoading(false);
    });
    return () => { mounted = false; };
  }, [token, activeAccessCode]);

  // 分享 token 只授权匿名分享端点，不能推导登录用户也能读取后台知识库详情。
  // 复用 GetStore 的服务端权限判断（owner/public/team/project）；失败时保持安全回退列表。
  useEffect(() => {
    let mounted = true;
    setCanOpenStore(false);
    if (!isAuthenticated || !view?.store.id) return () => { mounted = false; };

    getDocumentStore(view.store.id).then((response) => {
      if (mounted) setCanOpenStore(response.success);
    });
    return () => { mounted = false; };
  }, [isAuthenticated, view?.store.id]);

  // 默认选中服从阅读排序：书籍顺序先打开主文档；时间模式打开相应的最新文档。
  const initialSelectedId = useMemo<string | undefined>(() => {
    if (!view || entries.length === 0) return undefined;
    return resolveInitialSharedEntryId(entries, {
      entryFromUrl,
      sharedEntryId: view.entryId,
      primaryEntryId: view.store.primaryEntryId,
      sortMode: shareSortMode,
    });
  }, [view, entries, entryFromUrl, shareSortMode]);

  useEffect(() => {
    if (!initialSelectedId) return;
    if (entryFromUrl) {
      if (selectedEntryId !== initialSelectedId) setSelectedEntryId(initialSelectedId);
      return;
    }
    if (!selectedEntryId) setSelectedEntryId(initialSelectedId);
  }, [entryFromUrl, initialSelectedId, selectedEntryId]);

  // DocBrowser 会在自己的首次 effect 中选择默认文档，而父组件同步 URL 的 effect
  // 要到提交后才执行。直接把有效深链作为受控值传下去，避免子 effect 抢先把
  // ?entry= 覆盖成 README；浏览器前进/后退时也由 URL 在首帧取得优先级。
  const controlledSelectedEntryId = resolveControlledSharedEntryId(
    selectedEntryId,
    initialSelectedId,
    Boolean(entryFromUrl),
  );

  // 公开阅读页与后台知识库共用 MarkdownViewer，因此也必须装载当前分享范围的双链索引。
  // 这里只写入匿名端点已经返回的条目，任何未被分享的文档都无法被解析或跳转。
  useEffect(() => {
    setWikilinkEntries(entries.filter((entry) => !entry.isFolder).map((entry) => ({
      id: entry.id,
      title: entry.title,
      summary: entry.summary,
      updatedAt: entry.updatedAt,
    })));
    return () => setWikilinkEntries([]);
  }, [entries]);

  const selectSharedEntry = useCallback((entryId: string) => {
    setSelectedEntryId(entryId);
    setSearchParams((current) => withLibraryShareEntry(current, entryId));
  }, [setSearchParams]);

  // MarkdownViewer 把 [[章节标题]] 派发为全局事件。公开页只在当前分享列表内解析，
  // 命中后同步内容和 URL，保证刷新、复制链接及浏览器前进后退都可复现。
  useEffect(() => {
    const handleWikilinkClick = (event: Event) => {
      const detail = (event as CustomEvent<{ title?: string; entryId?: string }>).detail ?? {};
      const entryId = resolveSharedWikilinkEntryId(entries, detail);
      if (entryId) selectSharedEntry(entryId);
    };
    document.addEventListener('wikilink:click', handleWikilinkClick);
    return () => document.removeEventListener('wikilink:click', handleWikilinkClick);
  }, [entries, selectSharedEntry]);

  const loadContent = useCallback(async (entryId: string): Promise<EntryPreview | null> => {
    if (!token) return null;
    const res = await getDocStoreShareEntryContent(token, entryId, activeAccessCode || undefined);
    if (!res.success) return null;
    const allowDownload = view?.allowDownload ?? true;
    return {
      text: res.data.hasContent ? res.data.content : null,
      fileUrl: allowDownload ? res.data.fileUrl : null,
      contentType: res.data.contentType,
    };
  }, [token, activeAccessCode, view?.allowDownload]);

  const loadGalaxyContent = useCallback((entryId: string) => {
    return getDocStoreShareEntryContent(token ?? '', entryId, activeAccessCode || undefined);
  }, [token, activeAccessCode]);

  const listGalaxyEntries = useCallback(() => {
    return listDocStoreShareEntries(token ?? '', activeAccessCode || undefined);
  }, [token, activeAccessCode]);

  const loadShareGraph = useCallback(() => {
    return getDocStoreShareGraph(token ?? '', activeAccessCode || undefined);
  }, [token, activeAccessCode]);

  const setShareViewMode = useCallback((mode: LibraryShareViewMode) => {
    // 视图模式切换用 replace，避免每次切换都往 history 堆条目
    setSearchParams(withLibraryShareViewMode(searchParams, mode), { replace: true });
  }, [searchParams, setSearchParams]);

  const setShareSortMode = useCallback((mode: DocBrowserSortMode) => {
    setSearchParams((current) => withLibraryShareSortMode(current, mode), { replace: true });
  }, [setSearchParams]);

  // DocumentEntry 字段是 DocBrowserEntry 的超集，可直接传入
  const browserEntries = entries as unknown as DocBrowserEntry[];

  if (loading) {
    return (
      <div style={{ height: '100vh', background: 'var(--bg-primary)', display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
        <MapSectionLoader text="正在打开分享..." />
      </div>
    );
  }

  if (errorCode === 'SHARE_CODE_REQUIRED') {
    return (
      <div style={{ height: '100vh', background: 'var(--bg-primary)', fontFamily: SANS, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 20 }}>
        <div style={{
          width: 56, height: 56, borderRadius: '50%',
          background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <KeyRound size={24} style={{ color: 'var(--text-primary)' }} />
        </div>
        <div style={{ textAlign: 'center', maxWidth: 320 }}>
          <h2 style={{ color: 'var(--text-primary)', fontSize: 16, fontWeight: 600, margin: '0 0 6px' }}>
            该分享受提取码保护
          </h2>
          <p style={{ color: 'var(--text-muted)', fontSize: 13, margin: 0 }}>
            {error ?? '请输入分享创建者提供的提取码后继续查看'}
          </p>
        </div>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            if (token && draftAccessCode.trim()) {
              setUnlockedCode({ token, code: draftAccessCode.trim() });
            }
          }}
          style={{ display: 'flex', gap: 8, width: '100%', maxWidth: 320 }}
        >
          <input
            type="password"
            value={draftAccessCode}
            onChange={(e) => setDraftAccessCode(e.target.value)}
            placeholder="输入提取码"
            autoFocus
            className="prd-field"
            style={{ flex: 1, height: 38, borderRadius: 8, padding: '0 12px', fontSize: 13, outline: 'none' }}
          />
          <button
            type="submit"
            disabled={!draftAccessCode.trim()}
            className="surface-action-accent"
            style={{ height: 38, padding: '0 16px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
          >
            解锁查看
          </button>
        </form>
      </div>
    );
  }

  if (errorCode === 'SHARE_LOGIN_REQUIRED' || errorCode === 'SHARE_TEAM_RESTRICTED') {
    return (
      <div style={{ height: '100vh', background: 'var(--bg-primary)', fontFamily: SANS, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 16, padding: 20 }}>
        <div style={{
          width: 56, height: 56, borderRadius: '50%',
          background: 'var(--bg-secondary)', border: '1px solid var(--border-subtle)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <Lock size={24} style={{ color: 'var(--text-primary)' }} />
        </div>
        <p style={{ color: 'var(--text-muted)', fontSize: 14, margin: 0, textAlign: 'center', maxWidth: 360 }}>
          {error ?? '该分享仅限授权账号访问，请先登录'}
        </p>
        {!isAuthenticated ? (
          <button
            onClick={() => navigate(`/login?redirect=${encodeURIComponent(location.pathname + location.search)}`)}
            className="surface-action-accent"
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 18px', borderRadius: 8, fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
          >
            前往登录 <ArrowRight size={14} />
          </button>
        ) : (
          <button
            onClick={() => navigate('/document-store')}
            style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '8px 16px', borderRadius: 8, border: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', color: 'var(--text-primary)', fontSize: 13, cursor: 'pointer' }}
          >
            返回我的知识库 <ArrowRight size={14} />
          </button>
        )}
      </div>
    );
  }

  if (error || !view) {
    return (
      <div style={{ height: '100vh', background: 'var(--bg-primary)', fontFamily: SANS, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 18 }}>
        <div style={{
          width: 64, height: 64, borderRadius: '50%',
          background: 'rgba(239, 68, 68, 0.15)',
          display: 'flex', alignItems: 'center', justifyContent: 'center',
        }}>
          <AlertCircle size={30} color="rgba(239, 68, 68, 0.9)" />
        </div>
        <p style={{ color: 'var(--text-muted)', fontSize: 15, margin: 0 }}>
          {error ?? '分享链接不存在或已撤销'}
        </p>
        <button
          onClick={() => navigate('/library')}
          style={{
            display: 'flex', alignItems: 'center', gap: 6,
            padding: '8px 16px', borderRadius: 8, border: '1px solid var(--border-subtle)',
            background: 'var(--bg-secondary)', color: 'var(--text-primary)',
            fontSize: 13, cursor: 'pointer',
          }}
        >
          去智识殿堂逛逛 <ArrowRight size={14} />
        </button>
      </div>
    );
  }

  const store = view.store;
  const isSingleDoc = Boolean(view.entryId);
  const activeView = parseLibraryShareViewMode(viewFromUrl, isSingleDoc);
  const title = isSingleDoc ? (view.entryTitle ?? store.name) : (view.title || store.name);
  const desc = view.description || store.description;
  const documentCount = entries.filter(entry => !entry.isFolder && entry.sourceType !== 'github_directory').length;
  const hasMeta = Boolean(desc) || (!isSingleDoc && documentCount > 0) || store.viewCount > 0;
  const knowledgeBaseReturnPath = resolveShareKnowledgeBaseReturnPath(store.id, canOpenStore);
  const knowledgeBaseReturnLabel = canOpenStore
    ? '返回知识库'
    : isAuthenticated
      ? '我的知识库'
      : '登录后进入知识库';
  const knowledgeBaseReturnTitle = canOpenStore
    ? `以我的身份打开「${store.name}」`
    : isAuthenticated
      ? '当前账号不能直接打开该知识库，返回我的知识库列表'
      : '登录后进入我的知识库列表';

  const immersiveReading = isMobileViewport && activeView === 'read' && !!readerOverride;

  return (
    <div style={{ height: '100vh', display: 'flex', flexDirection: 'column', background: 'var(--bg-primary)', color: 'var(--text-primary)', fontFamily: SANS }}>
      {/* 移动端沉浸阅读：DocBrowser 自绘 fixed 沉浸顶栏（返回 + 标题 + 字号/全屏/更多），
          分享页只需给它留出等高占位，并隐藏下方三条头部行 */}
      {immersiveReading && (
        <div
          aria-hidden
          style={{ height: 'calc(var(--mobile-header-height, 48px) + env(safe-area-inset-top, 0px))', flexShrink: 0 }}
        />
      )}
      {/* 顶栏：跟随全局主题偏好 */}
      {!immersiveReading && (
      <div style={{
        padding: '10px 16px',
        display: 'flex',
        alignItems: 'center',
        gap: 16,
        background: 'var(--panel-solid)',
        backdropFilter: 'blur(12px)',
        WebkitBackdropFilter: 'blur(12px)',
        borderBottom: '1px solid var(--border-faint)',
        flexShrink: 0,
      }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
          <ShieldCheck size={14} color="rgba(34, 197, 94, 0.8)" style={{ flexShrink: 0 }} />
          {view.createdByName && (
            <span style={{ color: 'rgba(34, 197, 94, 0.9)', fontSize: 13, fontWeight: 600, flexShrink: 0 }}>
              {view.createdByName}
            </span>
          )}
          <span style={{
            color: 'var(--text-primary)', fontSize: 14, fontWeight: 500,
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0,
          }}>
            {view.createdByName ? `分享给你的「${title}」` : title}
          </span>
          <span
            className="hidden sm:inline-flex"
            style={{
              alignItems: 'center', gap: 4, flexShrink: 0,
              padding: '2px 8px', borderRadius: 999,
              background: 'var(--bg-secondary)', color: 'var(--text-muted)',
              fontSize: 11, fontWeight: 600,
            }}
          >
            {isSingleDoc ? <><FileText size={11} /> 单篇</> : <><BookOpen size={11} /> 知识库</>}
          </span>
        </div>
        <div style={{ marginLeft: 'auto', flexShrink: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
          <ThemeModeToggle mode={resolvedThemeMode} onToggle={toggleTheme} variant="inline" />
          {/* 只有服务端 GetStore 权限探针通过才进入当前知识库；分享 token 接收者安全回退列表。 */}
          <button
            onClick={() => navigate(knowledgeBaseReturnPath)}
            className="transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/60"
            style={{
              flexShrink: 0,
              display: 'inline-flex', alignItems: 'center', gap: 6,
              minHeight: 36, padding: '6px 12px', borderRadius: 9,
              border: '1px solid var(--border-subtle)',
              background: 'var(--bg-secondary)', color: 'var(--text-primary)',
              fontSize: 13, cursor: 'pointer', whiteSpace: 'nowrap',
            }}
            title={knowledgeBaseReturnTitle}
          >
            <ArrowLeft size={14} /> {knowledgeBaseReturnLabel}
          </button>
        </div>
      </div>
      )}

      {/* 简介条：低饱和度 */}
      {hasMeta && !immersiveReading && (
        <div style={{
          padding: '8px 16px',
          display: 'flex', alignItems: 'center', gap: 14, flexWrap: 'wrap',
          background: 'var(--bg-nested)',
          borderBottom: '1px solid var(--border-faint)',
          flexShrink: 0,
          fontSize: 12,
          color: 'var(--text-muted)',
        }}>
          <BookOpen size={12} style={{ flexShrink: 0 }} />
          {desc && (
            <span style={{ color: 'var(--text-secondary)', maxWidth: 640, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {desc}
            </span>
          )}
          {!isSingleDoc && <span>{documentCount} 篇文档</span>}
          <span style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
            <Eye size={12} /> {store.viewCount} 次浏览
          </span>
        </div>
      )}

      {!isSingleDoc && !immersiveReading && (
        <nav
          aria-label="知识库查看方式"
          style={{
            flexShrink: 0,
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            padding: '7px 16px',
            overflowX: 'auto',
            background: 'var(--bg-nested)',
            borderBottom: '1px solid var(--border-faint)',
          }}
        >
          <span className="hidden shrink-0 text-[11px] font-medium text-token-muted sm:inline">查看方式</span>
          <div
            role="tablist"
            aria-label="知识库视图"
            className="surface-inset flex shrink-0 items-center gap-1 rounded-[10px] p-1"
          >
            <ShareModeButton active={activeView === 'read'} icon={<BookOpen size={14} />} label="阅读" onClick={() => setShareViewMode('read')} />
            <ShareModeButton active={activeView === 'galaxy'} icon={<Orbit size={14} />} label="知识星球" onClick={() => setShareViewMode('galaxy')} />
            <ShareModeButton active={activeView === 'universe'} icon={<Network size={14} />} label="双链图" title="Obsidian 风格双链图" onClick={() => setShareViewMode('universe')} />
          </div>
        </nav>
      )}

      <div className="flex-1 min-h-0 flex flex-col">
        {activeView === 'read' && (
          <DocBrowser
            entries={browserEntries}
            onSearch={async (keyword, _content, cursor) => {
              const result = await searchDocStoreShareEntries(token ?? '', keyword, cursor, activeAccessCode || undefined);
              if (!result.success) throw new Error(result.error.message);
              return result.data;
            }}
            immersiveOnMobile
            primaryEntryId={store.primaryEntryId}
            pinnedEntryIds={store.pinnedEntryIds ?? []}
            selectedEntryId={controlledSelectedEntryId}
            onSelectEntry={selectSharedEntry}
            loadContent={loadContent}
            sortMode={shareSortMode}
            sidebarFilters={
              <ReaderSortControl value={shareSortMode} onChange={setShareSortMode} />
            }
            inlineCommentShareToken={token ?? undefined}
          />
        )}
        {activeView === 'galaxy' && (
          <DocumentGalaxyView
            storeId={store.id}
            storeName={store.name}
            listEntries={listGalaxyEntries}
            loadGraph={loadShareGraph}
            loadContent={loadGalaxyContent}
            labelMode={galaxyLabelMode}
            onBack={() => setShareViewMode('read')}
            onToggleLabelMode={() => setGalaxyLabelMode((m) => (m === 'content' ? 'structural' : 'content'))}
          />
        )}
        {activeView === 'universe' && (
          <UniverseGraphPage
            storeIdOverride={store.id}
            storeNameOverride={store.name}
            loadGraph={() => loadShareGraph()}
            loadContent={loadGalaxyContent}
            onBack={() => setShareViewMode('read')}
            onOpenGalaxy={() => setShareViewMode('galaxy')}
          />
        )}
      </div>
    </div>
  );
}

function ReaderSortControl({ value, onChange }: { value: DocBrowserSortMode; onChange: (mode: DocBrowserSortMode) => void }) {
  return (
    <SegmentPills dense ariaLabel="排序方式"
      options={[{ value: 'default', label: '书籍顺序' }, { value: 'created-desc', label: '最新创建' }, { value: 'updated-desc', label: '最近更新' }]}
      value={value} onChange={onChange} />
  );
}

function ShareModeButton({ active, icon, label, title, onClick }: {
  active: boolean;
  icon: ReactNode;
  label: string;
  title?: string;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      title={title}
      onClick={onClick}
      className={`inline-flex h-9 cursor-pointer items-center gap-1.5 rounded-[8px] px-3 text-[12px] font-semibold transition-colors duration-200 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-blue-400/60 ${active ? 'surface-action-accent text-token-primary' : 'text-token-muted hover-bg-soft'}`}
    >
      {icon}
      {label}
    </button>
  );
}

export default LibraryShareViewPage;
