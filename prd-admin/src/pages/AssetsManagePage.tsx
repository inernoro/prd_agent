import { useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import {
  uploadNoHeadAvatar,
  listHomepageAssets,
  uploadHomepageAsset,
  deleteHomepageAsset,
} from '@/services';
import type { HomepageAssetDto } from '@/services/contracts/homepageAssets';
import { Surface } from '@/components/design/Surface';
import { TabBar } from '@/components/design/TabBar';
import { Select } from '@/components/design/Select';
import { Button } from '@/components/design/Button';
import { Badge } from '@/components/design/Badge';
import {
  FolderOpen,
  Home,
  Image,
  Layers,
  Monitor,
  PanelTop,
  Plus,
  Radar,
  ArrowDown,
  ArrowUp,
  Check,
  Save,
  Sparkles,
  Store,
  Trash2,
  Upload,
  User,
  Video as VideoIcon,
} from 'lucide-react';
import {
  HOMEPAGE_CARD_SLOTS,
  HOMEPAGE_AGENT_SLOTS,
  MARKETPLACE_BG_SLOTS,
  DEMO_VIDEO_SLOTS,
  type DemoVideoSlot,
  buildDefaultCoverUrl,
  buildDefaultVideoUrl,
  type HomepageAgentSlot,
  type MarketplaceBgSlot,
} from '@/lib/homepageAssetSlots';
import { useToolboxStore, BUILTIN_TOOLS } from '@/stores/toolboxStore';
import { useHomepageAssetsStore } from '@/stores/homepageAssetsStore';
import { useAuthStore } from '@/stores/authStore';
import {
  MAX_HOME_QUICK_LINKS,
  useHomeLauncherPreferencesStore,
  type HomeQuickLinkId,
} from '@/stores/homeLauncherPreferencesStore';

function cn(...xs: Array<string | false | null | undefined>) {
  return xs.filter(Boolean).join(' ');
}

import { resolveManagedNoHeadAvatarUrl } from '@/lib/avatar';

function appendCacheBust(url: string, cacheBust: number): string {
  const u = String(url || '').trim();
  if (!u) return '';
  const v = typeof cacheBust === 'number' && Number.isFinite(cacheBust) ? String(Math.floor(cacheBust)) : '';
  if (!v) return u;
  return u.includes('?') ? `${u}&v=${encodeURIComponent(v)}` : `${u}?v=${encodeURIComponent(v)}`;
}

async function copyText(s: string) {
  const text = String(s || '');
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

// 区块标题组件
function SectionTitle({ icon, title, badge }: { icon: React.ReactNode; title: string; badge?: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="text-token-accent">{icon}</span>
      <span className="text-sm font-semibold text-token-primary">
        {title}
      </span>
      {badge && (
        <Badge variant="subtle" size="sm">
          {badge}
        </Badge>
      )}
    </div>
  );
}

type HomepageAssetsMap = Record<string, HomepageAssetDto>;
type AssetsManageTabKey = 'single' | 'homepage' | 'marketplace' | 'poster';

const ASSETS_MANAGE_TABS: Array<{ key: AssetsManageTabKey; label: string; icon: React.ReactNode }> = [
  { key: 'homepage', label: '首页资源', icon: <Home size={14} /> },
  { key: 'poster', label: '海报设计', icon: <Sparkles size={14} /> },
  { key: 'marketplace', label: '海鲜市场背景', icon: <Store size={14} /> },
  { key: 'single', label: '全局资源', icon: <Layers size={14} /> },
];

export default function AssetsManagePage() {
  const { isMobile } = useBreakpoint();
  const [activeTab, setActiveTab] = useState<AssetsManageTabKey>('homepage');
  const [err, setErr] = useState('');

  // 首页资源显示项 + 通用 Agent 封面图/视频
  const [homepageAssets, setHomepageAssets] = useState<HomepageAssetsMap>({});
  const [homepageLoading, setHomepageLoading] = useState(false);
  const [homepageCacheBust, setHomepageCacheBust] = useState<number>(() => Date.now());

  // 动态 Agent 列表：BUILTIN_TOOLS + 用户自建工具箱条目（toolboxStore.items）。
  // 新增 Agent 自动进入上传界面，无需手动在 HOMEPAGE_AGENT_SLOTS 里登记。
  const toolboxItems = useToolboxStore((s) => s.items);
  const loadToolboxItems = useToolboxStore((s) => s.loadItems);
  useEffect(() => {
    if (activeTab === 'homepage' && toolboxItems.length === 0) {
      void loadToolboxItems();
    }
  }, [activeTab, toolboxItems.length, loadToolboxItems]);

  const agentSlotList: HomepageAgentSlot[] = useMemo(() => {
    const meta = new Map<string, HomepageAgentSlot>();
    // 1) 预设清单（保证顺序和展示名）
    HOMEPAGE_AGENT_SLOTS.forEach((s) => meta.set(s.agentKey, { ...s }));
    // 2) BUILTIN_TOOLS：新增内置 Agent（未登记在 HOMEPAGE_AGENT_SLOTS 时补齐）
    BUILTIN_TOOLS.forEach((t) => {
      const key = String(t.agentKey || '').trim();
      if (!key || meta.has(key)) return;
      meta.set(key, { agentKey: key, label: t.name, description: t.description });
    });
    // 3) 工具箱自建条目（含 agentKey）：用户自定义的 Agent
    toolboxItems.forEach((t) => {
      const key = String(t.agentKey || '').trim();
      if (!key || meta.has(key)) return;
      meta.set(key, { agentKey: key, label: t.name, description: t.description });
    });
    // 4) 已上传但本地清单里找不到的 orphan slot（被删除的 Agent 或老残留）→ 也显示，让用户能清理
    Object.keys(homepageAssets).forEach((slot) => {
      const m = /^agent\.(.+)\.(image|video)$/.exec(slot);
      if (!m) return;
      const key = m[1];
      if (!meta.has(key)) meta.set(key, { agentKey: key, label: `(未知 Agent) ${key}`, description: 'slot 记录已存在但未在当前 Agent 清单中' });
    });
    return Array.from(meta.values());
  }, [toolboxItems, homepageAssets]);

  const [cacheBust, setCacheBust] = useState<number>(() => Date.now());
  const [broken, setBroken] = useState<Record<string, boolean>>({});

  const [uploadingId, setUploadingId] = useState<string>('');
  const [uploadTarget, setUploadTarget] = useState<
    | { mode: 'nohead' }
    | { mode: 'homepage'; slot: string }
    | null
  >(null);
  const fileRef = useRef<HTMLInputElement | null>(null);
  const homepageFileRef = useRef<HTMLInputElement | null>(null);

  const reloadHomepage = async () => {
    setHomepageLoading(true);
    try {
      const res = await listHomepageAssets();
      if (!res.success) {
        setErr(res.error?.message || '加载首页资源失败');
        return;
      }
      const map: HomepageAssetsMap = {};
      (Array.isArray(res.data) ? res.data : []).forEach((item) => {
        if (item?.slot) map[item.slot] = item;
      });
      setHomepageAssets(map);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e || '加载失败'));
    } finally {
      setHomepageLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'homepage' || activeTab === 'marketplace') {
      void reloadHomepage();
    }
  }, [activeTab]);

  const chooseHomepageUpload = (slot: string, accept?: string) => {
    setErr('');
    setUploadTarget({ mode: 'homepage', slot });
    const el = homepageFileRef.current;
    if (!el) return;
    el.value = '';
    el.accept = accept || 'image/*,video/mp4,video/webm,video/quicktime';
    el.click();
  };

  const onPickedHomepageFile = async (file: File | null) => {
    if (!file) return;
    if (!uploadTarget || uploadTarget.mode !== 'homepage') {
      setErr('未选择首页资源上传目标');
      return;
    }
    const { slot } = uploadTarget;
    setUploadingId(`homepage::${slot}`);
    setErr('');
    try {
      const res = await uploadHomepageAsset({ slot, file });
      if (!res.success || !res.data) throw new Error(res.error?.message || '上传失败');
      setHomepageAssets((prev) => ({ ...prev, [slot]: res.data as HomepageAssetDto }));
      setHomepageCacheBust(Date.now());
      // 同步全局 store —— 用户回到首页时无需等 refresh，直接看到最新图
      void useHomepageAssetsStore.getState().refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e || '上传失败'));
    } finally {
      setUploadingId('');
      setUploadTarget(null);
    }
  };

  const handleDeleteHomepage = async (slot: string) => {
    if (!window.confirm(`确认清除该资源？\nslot=${slot}\n清除后将回退到默认内置素材。`)) return;
    setUploadingId(`homepage::${slot}`);
    setErr('');
    try {
      const res = await deleteHomepageAsset({ slot });
      if (!res.success) throw new Error(res.error?.message || '删除失败');
      setHomepageAssets((prev) => {
        const next = { ...prev };
        delete next[slot];
        return next;
      });
      setHomepageCacheBust(Date.now());
      // 同步全局 store
      void useHomepageAssetsStore.getState().refresh();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e || '删除失败'));
    } finally {
      setUploadingId('');
    }
  };

  // 这里预览的是对象存储上那张托管图（上传的目标），不是管理端自己打包的同源轻量版：
  // 管理端页面已改用打包版，但服务端 avatarUrl 仍会把托管图下发给其它客户端。
  const noHeadPreviewUrl = useMemo(() => appendCacheBust(resolveManagedNoHeadAvatarUrl(), cacheBust), [cacheBust]);
  const isNoHeadBroken = Boolean(broken?.['__nohead__']);
  const isUploadingNoHead = uploadingId === '__nohead__';

  const chooseNoHeadUpload = () => {
    setErr('');
    setUploadTarget({ mode: 'nohead' });
    const el = fileRef.current;
    if (!el) return;
    el.value = '';
    el.click();
  };

  const onPickedFile = async (file: File | null) => {
    if (!file) return;
    // 首页资源走自己的文件选择器（onPickedHomepageFile）
    if (uploadTarget?.mode !== 'nohead') return;
    setUploadingId('__nohead__');
    setErr('');
    try {
      const res = await uploadNoHeadAvatar({ file });
      if (!res.success) throw new Error(res.error?.message || '上传失败');
      setCacheBust(Date.now());
      setBroken({ __nohead__: false });
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e || '上传失败'));
    } finally {
      setUploadingId('');
    }
  };

  return (
    <div className="h-full min-h-0 flex flex-col gap-5 overflow-x-hidden">
      <input
        ref={fileRef}
        type="file"
        className="hidden"
        onChange={(e) => void onPickedFile(e.target.files?.[0] ?? null)}
      />

      {isMobile ? (
        <div className="surface-nav-bar shrink-0" data-variant="plain">
          <div className="surface-nav-content">
            <div className="surface-nav-title">
              <div className="surface-nav-icon">
                <FolderOpen size={16} />
              </div>
              <span className="surface-nav-title-text">资源</span>
            </div>
            <div className="min-w-0 flex-1">
              <Select
                value={activeTab}
                onValueChange={(key) => setActiveTab(key as AssetsManageTabKey)}
                uiSize="sm"
                aria-label="切换资源分类"
                className="w-full"
              >
                {ASSETS_MANAGE_TABS.map((tab) => (
                  <option key={tab.key} value={tab.key}>{tab.label}</option>
                ))}
              </Select>
            </div>
          </div>
        </div>
      ) : (
        <TabBar
          items={ASSETS_MANAGE_TABS}
          activeKey={activeTab}
          onChange={(key) => setActiveTab(key as AssetsManageTabKey)}
        />
      )}

      {activeTab === 'poster' && <PosterDesignSection />}

      <input
        ref={homepageFileRef}
        type="file"
        className="hidden"
        onChange={(e) => void onPickedHomepageFile(e.target.files?.[0] ?? null)}
      />

      {activeTab === 'homepage' && (
        <HomepageAssetsSection
          assets={homepageAssets}
          agentSlots={agentSlotList}
          uploadingId={uploadingId}
          cacheBust={homepageCacheBust}
          onUpload={chooseHomepageUpload}
          onDelete={handleDeleteHomepage}
          isMobile={isMobile}
        />
      )}

      {activeTab === 'marketplace' && (
        <MarketplaceAssetsSection
          assets={homepageAssets}
          loading={homepageLoading}
          uploadingId={uploadingId}
          cacheBust={homepageCacheBust}
          onUpload={chooseHomepageUpload}
          onDelete={handleDeleteHomepage}
          onReload={() => void reloadHomepage()}
        />
      )}

      {err && (
        <div
          className="surface-state-danger flex items-center gap-2.5 rounded-[12px] px-4 py-3 text-[13px]"
        >
          <div className="h-1.5 w-1.5 shrink-0 rounded-full bg-current" />
          {err}
        </div>
      )}

      {/* ==================== 单文件资源 Tab ==================== */}
      {activeTab === 'single' && (
        <Surface className="overflow-hidden rounded-[16px] p-4">
          <div className="flex items-center justify-between gap-3 mb-5">
            <SectionTitle icon={<User size={16} />} title="无头像兜底" badge="required" />
          </div>
          <p className="mb-5 text-[12px] text-token-muted">
            固定路径 <code className="surface-inset rounded-[6px] px-1.5 py-0.5 font-mono text-[11px]">/icon/backups/head/nohead.png</code>
            <span className="mt-1 block">这张图由服务端下发给其它客户端；管理端网页已改用随前端打包的同源轻量版，不受这里上传的影响。</span>
          </p>

          <div className={cn('flex gap-5', isMobile ? 'flex-col items-stretch' : 'items-start')}>
            {/* 预览 */}
            <div
              className={cn(
                'relative rounded-[14px] overflow-hidden transition-all duration-200 shrink-0',
                isNoHeadBroken ? 'ring-2 ring-red-500/30' : 'ring-1 ring-white/8',
                isMobile && 'mx-auto'
              )}
              style={{
                width: isMobile ? '100px' : '120px',
                height: isMobile ? '100px' : '120px',
                  background: isNoHeadBroken
                    ? 'linear-gradient(135deg, rgba(239,68,68,0.08) 0%, rgba(239,68,68,0.03) 100%)'
                  : 'var(--bg-card)',
              }}
            >
                {noHeadPreviewUrl ? (
                  <img
                    src={noHeadPreviewUrl}
                    alt="无头像预览"
                    className="w-full h-full object-contain p-3"
                    onError={() => setBroken((m) => ({ ...(m || {}), __nohead__: true }))}
                    onLoad={() => setBroken((m) => ({ ...(m || {}), __nohead__: false }))}
                  />
                ) : (
                  <div className="w-full h-full flex items-center justify-center">
                    <span className="text-xs text-token-muted">无 URL</span>
                  </div>
                )}
                {isNoHeadBroken && (
                  <div className="absolute inset-0 flex items-center justify-center bg-red-900/20">
                    <span className="text-xs text-red-400">加载失败</span>
                  </div>
                )}
              </div>

            {/* 信息与操作 */}
            <div className="flex-1 min-w-0">
              <div className="mb-1.5 text-[11px] font-semibold uppercase tracking-wider text-token-muted">当前地址</div>
              <div
                className="surface-inset break-all rounded-[10px] p-2.5 font-mono text-[12px] text-token-secondary"
              >
                {noHeadPreviewUrl || '-'}
              </div>

              <div className="mt-4 flex items-center gap-2 flex-wrap">
                <Button
                  variant="primary"
                  size="xs"
                  onClick={chooseNoHeadUpload}
                  disabled={isUploadingNoHead}
                  className="gap-1.5"
                >
                  <Upload size={13} />
                  {isUploadingNoHead ? '上传中...' : '上传替换'}
                </Button>
                <Button
                  variant="secondary"
                  size="xs"
                  onClick={() => void copyText(noHeadPreviewUrl)}
                  disabled={!noHeadPreviewUrl}
                >
                  复制地址
                </Button>
                <Button
                  variant="ghost"
                  size="xs"
                  onClick={() => window.open(noHeadPreviewUrl, '_blank', 'noopener,noreferrer')}
                  disabled={!noHeadPreviewUrl}
                >
                  查看原图
                </Button>
              </div>

              <p className="mt-3 text-[11px] text-token-muted">
                建议尺寸 128x128+, PNG 透明通道
              </p>
            </div>
          </div>
        </Surface>
      )}
    </div>
  );
}

// ==================== 首页资源：显示项 + 通用 Agent 封面 ====================

function appendHomepageCache(url: string, bust: number): string {
  const u = String(url || '').trim();
  if (!u) return '';
  const v = Number.isFinite(bust) ? String(Math.floor(bust)) : '';
  if (!v) return u;
  return u.includes('?') ? `${u}&v=${encodeURIComponent(v)}` : `${u}?v=${encodeURIComponent(v)}`;
}

function humanSize(bytes?: number | null) {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function HomepageAssetsSection({
  assets,
  agentSlots,
  uploadingId,
  cacheBust,
  onUpload,
  onDelete,
  isMobile,
}: {
  assets: Record<string, HomepageAssetDto>;
  agentSlots: HomepageAgentSlot[];
  uploadingId: string;
  cacheBust: number;
  onUpload: (slot: string, accept?: string) => void;
  onDelete: (slot: string) => void;
  isMobile: boolean;
}) {
  // CDN 基址：用于给未上传的 Agent slot 合成「当前默认」预览
  const cdnBase = useAuthStore((s) => s.cdnBaseUrl ?? '');
  const quickLinkIds = useHomeLauncherPreferencesStore((s) => s.quickLinkIds);
  const setQuickLinkIds = useHomeLauncherPreferencesStore((s) => s.setQuickLinkIds);
  const loadHomeLauncherPreferences = useHomeLauncherPreferencesStore((s) => s.loadFromServer);

  useEffect(() => {
    void loadHomeLauncherPreferences();
  }, [loadHomeLauncherPreferences]);

  const quickLinkIconMap: Record<string, React.ReactNode> = {
    marketplace: <Store size={14} />,
    library: <Layers size={14} />,
    voc: <Radar size={14} />,
    showcase: <Sparkles size={14} />,
    updates: <PanelTop size={14} />,
    'document-store': <Layers size={14} />,
    'my-assets': <FolderOpen size={14} />,
    'workflow-agent': <Home size={14} />,
    'web-pages': <Monitor size={14} />,
    'open-platform': <Save size={14} />,
    models: <PanelTop size={14} />,
    teams: <User size={14} />,
  };

  function toggleQuickLink(id: HomeQuickLinkId) {
    if (quickLinkIds.includes(id)) {
      setQuickLinkIds(quickLinkIds.filter((x) => x !== id));
      return;
    }
    if (quickLinkIds.length >= MAX_HOME_QUICK_LINKS) return;
    setQuickLinkIds([...quickLinkIds, id]);
  }

  function moveQuickLink(id: HomeQuickLinkId, direction: -1 | 1) {
    const index = quickLinkIds.indexOf(id);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= quickLinkIds.length) return;
    const next = [...quickLinkIds];
    [next[index], next[nextIndex]] = [next[nextIndex], next[index]];
    setQuickLinkIds(next);
  }

  const selectedQuickLinks = quickLinkIds.flatMap((id) => {
    const card = HOMEPAGE_CARD_SLOTS.find((item) => item.id === id);
    return card ? [card] : [];
  });
  const canAddMoreQuickLinks = quickLinkIds.length < MAX_HOME_QUICK_LINKS;

  return (
    <div className="flex flex-col gap-4">
      {/* 快捷卡显示与背景 */}
      <Surface className="overflow-hidden rounded-[16px] p-4">
        <div className="flex items-center justify-between gap-3 mb-4">
          <SectionTitle icon={<Home size={16} />} title="首页快捷入口" badge={`${quickLinkIds.length}/${MAX_HOME_QUICK_LINKS} 已启用`} />
        </div>
        <p className="mb-4 text-[12px] text-token-muted">
          这里决定登录后首页顶部展示哪些入口，以及从左到右的顺序。它只控制入口，不再管理图片背景。
        </p>

        <div className={cn('mb-4 grid gap-3', isMobile ? 'grid-cols-1' : 'grid-cols-[minmax(0,1fr)_280px]')}>
          <div className="surface-inset rounded-[14px] p-3">
            <div className="mb-3 flex items-center justify-between gap-3">
              <div className="text-[12px] font-semibold text-token-primary">当前首页展示</div>
              <div className="text-[11px] text-token-muted">按顺序显示，最多 {MAX_HOME_QUICK_LINKS} 个</div>
            </div>
            {selectedQuickLinks.length > 0 ? (
              <div className={cn('grid gap-2', isMobile ? 'grid-cols-1' : 'grid-cols-2 xl:grid-cols-3')}>
                {selectedQuickLinks.map((card, index) => (
                  <div
                    key={card.id}
                    className="group rounded-[12px] border border-token-subtle bg-token-nested px-3 py-2.5"
                  >
                    <div className="flex items-start gap-3">
                      <span
                        className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px]"
                        style={{
                          color: 'var(--accent-gold)',
                          background: 'rgba(245, 158, 11, 0.14)',
                        }}
                      >
                        {quickLinkIconMap[card.id] ?? <Home size={14} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-2">
                          <span className="truncate text-[13px] font-semibold text-token-primary">{card.label}</span>
                          <span className="shrink-0 rounded-full bg-[rgba(245,158,11,0.14)] px-2 py-0.5 text-[10px] text-[var(--accent-gold)]">
                            第 {index + 1} 位
                          </span>
                        </span>
                        <span className="mt-0.5 block line-clamp-1 text-[11px] text-token-muted">{card.hint}</span>
                      </span>
                    </div>
                    <div className="mt-2 flex items-center justify-between gap-2 border-t border-token-subtle pt-2">
                      <button
                        type="button"
                        onClick={() => toggleQuickLink(card.id)}
                        className="rounded-[8px] px-2 py-1 text-[11px] text-token-muted transition-colors hover-bg-soft hover:text-token-primary"
                      >
                        移除
                      </button>
                      <span className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() => moveQuickLink(card.id, -1)}
                          disabled={index === 0}
                          className={cn(
                            'inline-flex h-7 w-8 items-center justify-center rounded-[8px] transition-colors',
                            index === 0 ? 'cursor-not-allowed opacity-35' : 'hover-bg-soft'
                          )}
                          aria-label={`${card.label} 上移`}
                        >
                          <ArrowUp size={13} />
                        </button>
                        <button
                          type="button"
                          onClick={() => moveQuickLink(card.id, 1)}
                          disabled={index === selectedQuickLinks.length - 1}
                          className={cn(
                            'inline-flex h-7 w-8 items-center justify-center rounded-[8px] transition-colors',
                            index === selectedQuickLinks.length - 1 ? 'cursor-not-allowed opacity-35' : 'hover-bg-soft'
                          )}
                          aria-label={`${card.label} 下移`}
                        >
                          <ArrowDown size={13} />
                        </button>
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            ) : (
              <div className="rounded-[12px] border border-dashed border-token-subtle px-4 py-8 text-center text-[12px] text-token-muted">
                尚未选择入口。请在下方入口池中添加。
              </div>
            )}
          </div>

          <div className="surface-inset rounded-[14px] p-3">
            <div className="mb-2 text-[12px] font-semibold text-token-primary">规则</div>
            <div className="space-y-2 text-[11px] text-token-muted">
              <div className="flex items-center justify-between gap-3">
                <span>首页入口数量</span>
                <span className="text-token-primary">{quickLinkIds.length}/{MAX_HOME_QUICK_LINKS}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>排序方式</span>
                <span className="text-token-primary">从左到右</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>视觉背景</span>
                <span className="text-token-primary">首页统一生成</span>
              </div>
            </div>
          </div>
        </div>

        <div className="mb-2 flex items-center justify-between gap-3">
          <div className="text-[12px] font-semibold text-token-primary">入口池</div>
          <div className="text-[11px] text-token-muted">
            {canAddMoreQuickLinks ? '点击添加或移除' : '已达上限，先移除一个再添加'}
          </div>
        </div>
        <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
          {HOMEPAGE_CARD_SLOTS.map((card) => {
            const active = quickLinkIds.includes(card.id);
            const order = active ? quickLinkIds.indexOf(card.id) + 1 : null;
            return (
              <div
                key={card.id}
                role="button"
                tabIndex={0}
                onClick={() => toggleQuickLink(card.id)}
                onKeyDown={(e) => {
                  if (e.key !== 'Enter' && e.key !== ' ') return;
                  e.preventDefault();
                  toggleQuickLink(card.id);
                }}
                className={cn(
                  'surface-inset flex min-h-[58px] cursor-pointer items-center gap-3 rounded-[12px] px-3 py-2 text-left transition-all duration-150',
                  active
                    ? 'ring-1 ring-[var(--accent-gold)]/45'
                    : quickLinkIds.length >= MAX_HOME_QUICK_LINKS
                      ? 'opacity-60'
                      : 'hover:ring-1 hover:ring-white/15'
                )}
              >
                <span
                  className="grid h-8 w-8 shrink-0 place-items-center rounded-[10px]"
                  style={{
                    color: active ? 'var(--accent-gold)' : 'var(--text-muted)',
                    background: active ? 'rgba(245, 158, 11, 0.14)' : 'var(--nested-block-bg)',
                  }}
                >
                  {quickLinkIconMap[card.id] ?? <Home size={14} />}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="flex items-center gap-2 text-[12px] font-semibold text-token-primary">
                    <span className="truncate">{card.label}</span>
                    {order && (
                      <span className="rounded-full bg-[rgba(245,158,11,0.14)] px-2 py-0.5 text-[10px] text-[var(--accent-gold)]">
                        {order}
                      </span>
                    )}
                  </span>
                  <span className="mt-0.5 block line-clamp-1 text-[11px] text-token-muted">{card.hint}</span>
                </span>
                <span
                  className={cn(
                    'grid h-7 w-7 shrink-0 place-items-center rounded-[9px]',
                    active ? 'bg-[rgba(245,158,11,0.14)] text-[var(--accent-gold)]' : 'text-token-muted'
                  )}
                >
                  {active ? <Check size={14} /> : <Plus size={14} />}
                </span>
              </div>
            );
          })}
        </div>
      </Surface>

      {/* 通用 Agent 封面图 + 视频 */}
      <Surface className="overflow-hidden rounded-[16px] p-4">
        <div className="flex items-center justify-between gap-3 mb-4">
          <SectionTitle icon={<Sparkles size={16} />} title="通用 Agent 封面（图片 + 动态视频）" badge={`${agentSlots.length} 个`} />
        </div>
        <p className="mb-4 text-[12px] text-token-muted">
          这些素材用于百宝箱等通用 Agent 卡片，不影响首页简约卡片。每个 Agent 支持上传一张封面图（静态）+ 一段短视频（hover 时播放）。未上传时回退到 CDN 内置素材。
          视频建议 mp4 / webm，时长 3–6 秒，单文件 &lt;= 20MB。
        </p>

        <div
          className="grid gap-3"
          style={{
            gridTemplateColumns: isMobile ? '1fr' : 'repeat(auto-fill, minmax(200px, 1fr))',
          }}
        >
          {agentSlots.map((agent: HomepageAgentSlot) => {
            const imageSlot = `agent.${agent.agentKey}.image`;
            const videoSlot = `agent.${agent.agentKey}.video`;
            const defaultImage = buildDefaultCoverUrl(cdnBase, agent.agentKey);
            const defaultVideo = buildDefaultVideoUrl(cdnBase, agent.agentKey);
            return (
              <div
                key={agent.agentKey}
                className="surface-inset rounded-[12px] p-3"
              >
                <div className="flex items-center gap-2 mb-2">
                  <span className="truncate text-[13px] font-semibold text-token-primary">
                    {agent.label}
                  </span>
                  <code className="truncate font-mono text-[10px] text-token-muted">
                    {agent.agentKey}
                  </code>
                </div>
                {agent.description && (
                  <div className="mb-2 line-clamp-1 text-[11px] text-token-muted">
                    {agent.description}
                  </div>
                )}
                <div className="grid grid-cols-2 gap-2">
                  <HomepageSlotTile
                    slot={imageSlot}
                    label="封面图"
                    hint="静态 · 默认展示"
                    asset={assets[imageSlot]}
                    defaultUrl={defaultImage}
                    allowDelete={false}
                    cacheBust={cacheBust}
                    uploading={uploadingId === `homepage::${imageSlot}`}
                    accept="image/*"
                    previewAspect="16 / 9"
                    icon={<Image size={12} />}
                    onUpload={() => onUpload(imageSlot, 'image/*')}
                    onDelete={() => onDelete(imageSlot)}
                  />
                  <HomepageSlotTile
                    slot={videoSlot}
                    label="动态视频"
                    hint="hover 播放"
                    asset={assets[videoSlot]}
                    defaultUrl={defaultVideo}
                    allowDelete={false}
                    cacheBust={cacheBust}
                    uploading={uploadingId === `homepage::${videoSlot}`}
                    accept="video/mp4,video/webm,video/quicktime"
                    previewAspect="16 / 9"
                    icon={<VideoIcon size={12} />}
                    onUpload={() => onUpload(videoSlot, 'video/mp4,video/webm,video/quicktime')}
                    onDelete={() => onDelete(videoSlot)}
                  />
                </div>
              </div>
            );
          })}
        </div>
      </Surface>
    </div>
  );
}

// ==================== 海鲜市场背景 ====================

function MarketplaceAssetsSection({
  assets,
  loading,
  uploadingId,
  cacheBust,
  onUpload,
  onDelete,
  onReload,
}: {
  assets: Record<string, HomepageAssetDto>;
  loading: boolean;
  uploadingId: string;
  cacheBust: number;
  onUpload: (slot: string, accept?: string) => void;
  onDelete: (slot: string) => void;
  onReload: () => void;
}) {
  return (
    <div className="flex flex-col gap-4">
      <Surface className="overflow-hidden rounded-[16px] p-4">
        <div className="flex items-center justify-between gap-3 mb-4">
          <SectionTitle
            icon={<Store size={16} />}
            title="海鲜市场海报背景"
            badge={`${MARKETPLACE_BG_SLOTS.length} 张`}
          />
          <Button variant="ghost" size="xs" onClick={onReload} disabled={loading}>
            {loading ? '加载中…' : '刷新'}
          </Button>
        </div>
        <p className="mb-4 text-[12px] text-token-muted">
          海鲜市场整页的大气海报背景。建议 1920×1080 以上、深色海洋主题（深蓝 / 青绿 / 暗夜色），图片会叠一层半透明暗色保证卡片可读性。
          未上传时使用内置深海蓝渐变。
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          {MARKETPLACE_BG_SLOTS.map((bg: MarketplaceBgSlot) => (
            <HomepageSlotTile
              key={bg.slot}
              slot={bg.slot}
              label={bg.label}
              hint={bg.hint}
              asset={assets[bg.slot]}
              cacheBust={cacheBust}
              uploading={uploadingId === `homepage::${bg.slot}`}
              accept="image/*"
              previewAspect="16 / 9"
              onUpload={() => onUpload(bg.slot, 'image/*')}
              onDelete={() => onDelete(bg.slot)}
            />
          ))}
        </div>
      </Surface>

      {/* 演示视频：通用基础设施分区，所有功能都可以往 DEMO_VIDEO_SLOTS 登记 */}
      <Surface className="overflow-hidden rounded-[16px] p-4">
        <div className="flex items-center justify-between gap-3 mb-4">
          <SectionTitle
            icon={<VideoIcon size={16} />}
            title="演示视频"
            badge={`${DEMO_VIDEO_SLOTS.length} 条`}
          />
          <Button variant="ghost" size="xs" onClick={onReload} disabled={loading}>
            {loading ? '加载中…' : '刷新'}
          </Button>
        </div>
        <p className="mb-4 text-[12px] text-token-muted">
          通用「演示视频」槽位 —— 各功能在流程关键步骤上方嵌入一段实操录屏，消除
          用户"点下一步会发生什么"的困惑。支持 MP4 / WebM，推荐 16:9、≤ 20 MB。
          未上传时前端显示静态占位卡，不影响功能可用性。
        </p>
        <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 gap-3">
          {DEMO_VIDEO_SLOTS.map((demo: DemoVideoSlot) => (
            <HomepageSlotTile
              key={demo.slot}
              slot={demo.slot}
              label={demo.label}
              hint={demo.hint}
              asset={assets[demo.slot]}
              cacheBust={cacheBust}
              uploading={uploadingId === `homepage::${demo.slot}`}
              accept="video/*"
              previewAspect="16 / 9"
              onUpload={() => onUpload(demo.slot, 'video/*')}
              onDelete={() => onDelete(demo.slot)}
            />
          ))}
        </div>
      </Surface>
    </div>
  );
}

function HomepageSlotTile({
  slot,
  label,
  hint,
  asset,
  defaultUrl,
  allowDelete = true,
  cacheBust,
  uploading,
  previewAspect,
  icon,
  onUpload,
  onDelete,
}: {
  slot: string;
  label: string;
  hint?: string;
  asset?: HomepageAssetDto;
  /** 未上传时的默认 CDN 预览地址（存量素材）。图片能加载 = 老系统已有；加载失败 = 老系统也没有 */
  defaultUrl?: string | null;
  /**
   * 是否允许「清除」：
   * - card.* 走独立 COS 路径（icon/homepage/...），清除即回到首页渐变，安全，允许
   * - agent.* 直接覆盖了老 CDN 对象（icon/backups/agent/...），清除只能删 DB 记录，
   *   CDN 文件仍是上次上传的版本，不等于「回到原图」→ 禁用清除避免误导
   */
  allowDelete?: boolean;
  cacheBust: number;
  uploading: boolean;
  /** 预留：由父组件在 onUpload 中传给 <input accept=""/> */
  accept?: string;
  previewAspect: string;
  icon?: React.ReactNode;
  onUpload: () => void;
  onDelete: () => void;
}) {
  const hasUpload = Boolean(asset);
  const uploadedUrl = asset?.url ? appendHomepageCache(asset.url, cacheBust) : '';
  const uploadedIsVideo = Boolean(asset?.mime && asset.mime.startsWith('video/'));
  // 默认态：尝试加载老系统已有素材；若 onError 则回退到空白上传态
  const [defaultFailed, setDefaultFailed] = useState(false);
  const defaultIsVideo = Boolean(defaultUrl && /\.(mp4|webm|mov)(\?|$)/i.test(defaultUrl));
  const showDefault = !hasUpload && !!defaultUrl && !defaultFailed;
  const url = hasUpload ? uploadedUrl : showDefault ? defaultUrl! : '';
  const isVideo = hasUpload ? uploadedIsVideo : defaultIsVideo;
  const statusBadge = hasUpload ? '已替换' : showDefault ? '默认' : '';

  return (
    <div className="surface-inset flex flex-col gap-1.5 rounded-[12px] p-2">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-1.5 min-w-0">
          {icon}
          <span className="truncate text-[11px] font-semibold text-token-secondary">
            {label}
          </span>
        </div>
        {hint && (
          <span className="truncate text-[10px] text-token-muted">
            {hint}
          </span>
        )}
      </div>

      <button
        type="button"
        onClick={onUpload}
        disabled={uploading}
        className={cn(
          'surface-inset relative w-full overflow-hidden rounded-[10px] transition-all duration-200',
          'hover:ring-2 hover:ring-[var(--accent-gold)]/40',
          url ? 'ring-1 ring-white/10' : 'ring-1 ring-dashed ring-white/15',
          uploading && 'opacity-60 cursor-wait'
        )}
        style={{
          aspectRatio: previewAspect,
          background: url ? 'rgba(0,0,0,0.35)' : undefined,
        }}
        title={uploading ? '上传中...' : url ? `点击替换\n${url}` : '点击上传'}
      >
        {url ? (
          isVideo ? (
            <video
              src={url}
              className="w-full h-full object-cover"
              muted
              loop
              autoPlay
              playsInline
              onError={() => !hasUpload && setDefaultFailed(true)}
            />
          ) : (
            <img
              src={url}
              alt={label}
              className="w-full h-full object-cover"
              onError={() => !hasUpload && setDefaultFailed(true)}
            />
          )
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-1 pointer-events-none">
            <Upload size={16} className="text-token-muted" />
            <span className="text-[10px] text-token-muted">
              {uploading ? '上传中…' : '点击上传'}
            </span>
          </div>
        )}
        {statusBadge && (
          <span
            className="absolute top-1 left-1 px-1.5 py-0.5 rounded text-[9px] font-semibold pointer-events-none"
            style={{
              background: hasUpload ? 'rgba(34,197,94,0.25)' : 'rgba(148,163,184,0.25)',
              color: hasUpload ? 'rgba(134,239,172,0.95)' : 'rgba(226,232,240,0.9)',
              border: `1px solid ${hasUpload ? 'rgba(34,197,94,0.4)' : 'rgba(148,163,184,0.35)'}`,
            }}
          >
            {statusBadge}
          </span>
        )}
      </button>

      <div className="flex items-center justify-between gap-2 min-h-[18px]">
        <code className="truncate font-mono text-[9px] text-token-muted">
          {slot}
        </code>
        <div className="flex items-center gap-2">
          {asset && (
            <span className="text-[9px] text-token-muted">
              {humanSize(asset.sizeBytes)}
            </span>
          )}
          {asset && allowDelete && (
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onDelete();
              }}
              disabled={uploading}
              className="surface-action surface-action-danger hover-bg-soft inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[9px] transition-colors"
            >
              <Trash2 size={9} />
              清除
            </button>
          )}
          {asset && !allowDelete && (
            <span
              className="text-[9px] text-token-muted"
              title="Agent 封面直接覆盖了老 CDN 文件，无法一键回到原图。如需更换请直接上传新文件"
            >
              替换即可
            </span>
          )}
        </div>
      </div>
    </div>
  );
}

function PosterDesignSection() {
  return (
    <div className="space-y-4">
      <Surface className="rounded-[16px] p-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0">
            <div className="text-[16px] font-bold text-token-primary">
              海报设计工作台
            </div>
            <div className="mt-1 text-[12px] text-token-muted">
              已升级为独立工作台，建议从左侧导航直接进入；也可以在「导航顺序」里把“海报设计”拖到常用位置。
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Link to="/weekly-poster">
              <Button variant="primary" size="sm">
                <Sparkles size={14} />
                打开工作台
              </Button>
            </Link>
            <Link to="/weekly-poster/advanced">
              <Button variant="secondary" size="sm">
                <Layers size={14} />
                高级编辑
              </Button>
            </Link>
          </div>
        </div>
      </Surface>

      <div className="grid gap-4 lg:grid-cols-3">
        <Surface variant="inset" className="rounded-[14px] p-4">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-token-primary">
            <PanelTop size={16} />
            独立入口
          </div>
          <div className="mt-2 text-[12px] text-token-muted">
            海报设计不再建议内嵌在资源管理页里使用，独立工作台会占满主内容区，布局更接近真实设计器。
          </div>
        </Surface>

        <Surface variant="inset" className="rounded-[14px] p-4">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-token-primary">
            <Sparkles size={16} />
            导航顺序可配置
          </div>
          <div className="mt-2 text-[12px] text-token-muted">
            拥有 `report-agent.template.manage` 权限的管理员，现在可以在导航顺序里把“海报设计”加入左侧导航。
          </div>
        </Surface>

        <Surface variant="inset" className="rounded-[14px] p-4">
          <div className="flex items-center gap-2 text-[13px] font-semibold text-token-primary">
            <Home size={16} />
            现有能力保留
          </div>
          <div className="mt-2 text-[12px] text-token-muted">
            自动保存、AI 生图、上传、粘贴截图、预览和发布都还在，只是入口位置更明确。
          </div>
        </Surface>
      </div>
    </div>
  );
}
