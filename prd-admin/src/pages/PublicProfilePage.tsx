import { useEffect, useMemo, useState } from 'react';
import { useParams } from 'react-router-dom';
import { fetchPublicProfile } from '@/services';
import type {
  PublicProfile,
  PublicSite,
  PublicSkill,
  PublicProfileDocumentStore,
  PublicLiteraryPrompt,
  PublicWorkspace,
  PublicEmergenceTree,
  PublicWorkflow,
} from '@/services';
import {
  Globe,
  Sparkles,
  FileText,
  Feather,
  Image as ImageIcon,
  Zap,
  Workflow as WorkflowIcon,
  ExternalLink,
  Eye,
  Download,
  Inbox,
  UserX,
  Loader2,
  type LucideIcon,
} from 'lucide-react';
import { SitePreview } from '@/components/SitePreview';
import { PdfThumbnail } from '@/components/PdfThumbnail';
import { useAuthStore } from '@/stores/authStore';
import { resolveBackgroundTheme } from './public-profile/profileBackgrounds';
import { OwnerDecorator } from './public-profile/OwnerDecorator';
import { RetractButton } from './public-profile/RetractButton';
import { PlazaCard } from './public-profile/PlazaCard';
import type { RetractDomain } from '@/services';

function fmtDate(s: string | null | undefined) {
  if (!s) return '';
  const d = new Date(s);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type TabKey = 'sites' | 'skills' | 'documents' | 'prompts' | 'workspaces' | 'emergences' | 'workflows';

interface TabDef {
  key: TabKey;
  label: string;
  icon: LucideIcon;
}

const TAB_DEFS: TabDef[] = [
  { key: 'sites',       label: '网页',       icon: Globe },
  { key: 'skills',      label: '技能',       icon: Sparkles },
  { key: 'documents',   label: '文档',       icon: FileText },
  { key: 'prompts',     label: '文学提示词', icon: Feather },
  { key: 'workspaces',  label: '视觉创作',   icon: ImageIcon },
  { key: 'emergences',  label: '涌现',       icon: Zap },
  { key: 'workflows',   label: '工作流',     icon: WorkflowIcon },
];

export default function PublicProfilePage() {
  const { username } = useParams<{ username: string }>();
  const [data, setData] = useState<PublicProfile | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabKey>('sites');
  const authUser = useAuthStore((s) => s.user);
  const isSelf = !!(
    authUser?.username &&
    username &&
    authUser.username.toLowerCase() === username.toLowerCase()
  );

  useEffect(() => {
    let cancelled = false;
    if (!username) {
      setError('用户名无效');
      setLoading(false);
      return;
    }
    setLoading(true);
    setError(null);
    fetchPublicProfile(username)
      .then((res) => {
        if (cancelled) return;
        if (res.success) setData(res.data);
        else setError(res.error?.message || '加载失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [username]);

  const visibleTabs = useMemo(() => {
    if (!data) return TAB_DEFS;
    return TAB_DEFS.filter((t) => (data[t.key]?.total ?? 0) > 0);
  }, [data]);

  useEffect(() => {
    if (data && visibleTabs.length > 0 && !visibleTabs.find((t) => t.key === activeTab)) {
      setActiveTab(visibleTabs[0].key);
    }
  }, [data, visibleTabs, activeTab]);

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0a0b0f] text-token-secondary">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 size={16} className="animate-spin" />
          <span>正在加载公开页…</span>
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-[#0a0b0f] text-token-secondary">
        <div className="flex flex-col items-center gap-3 text-center">
          <UserX size={48} strokeWidth={1.5} className="text-token-muted" />
          <div className="text-lg font-medium text-token-primary">用户不存在</div>
          <div className="text-sm text-token-secondary">{error || '找不到这个用户'}</div>
          <a
            href="/"
            className="mobile-tap-target mt-2 inline-flex items-center gap-1.5 rounded-lg border border-token-subtle bg-token-nested px-3 py-1.5 text-xs text-token-secondary hover-text-primary hover-bg-soft"
          >
            回到首页
          </a>
        </div>
      </div>
    );
  }

  const { user } = data;
  const totalPublic = TAB_DEFS.reduce((sum, t) => sum + (data[t.key]?.total ?? 0), 0);
  const theme = resolveBackgroundTheme(user.profileBackground);

  const removeItem = (domain: RetractDomain, id: string) => {
    setData((prev) => {
      if (!prev) return prev;
      const section = prev[domain];
      const nextItems = section.items.filter((it: { id: string }) => it.id !== id);
      return {
        ...prev,
        [domain]: { items: nextItems, total: Math.max(0, section.total - 1) },
      } as PublicProfile;
    });
  };

  return (
    <div className="relative min-h-screen text-token-primary" style={{ background: theme.base }}>
      {/* 全页环境光：让主题色延伸到整个页面而不只是头部 */}
      <div
        className="pointer-events-none fixed inset-0 -z-0"
        style={{ background: theme.banner, opacity: 0.55 }}
        aria-hidden
      />
      <div className="relative z-[1]">
      <div className="relative overflow-hidden border-b border-token-subtle">
        <div className="absolute inset-0" style={{ background: theme.banner, opacity: 0.9 }} />
        <div className="relative mx-auto flex max-w-5xl items-start gap-5 px-6 py-10 max-md:grid max-md:grid-cols-[auto_minmax(0,1fr)_auto] max-md:gap-3 max-md:px-4 max-md:py-5">
          <div className="flex h-20 w-20 shrink-0 max-md:size-12 items-center justify-center rounded-2xl bg-gradient-to-br from-sky-500/30 to-violet-500/20 text-2xl font-bold text-token-primary ring-1 ring-inset ring-white/15">
            {user.displayName?.[0]?.toUpperCase() || user.username[0]?.toUpperCase() || '?'}
          </div>
          <div className="min-w-0 flex-1 max-md:contents">
            <div className="max-md:min-w-0 md:contents">
              <div className="flex items-center gap-2 max-md:flex-wrap max-md:gap-1.5 max-md:whitespace-nowrap text-sm text-token-secondary">
                <Globe size={14} />
                <span>公开主页</span>
                {isSelf && (
                  <span className="rounded-full max-md:shrink-0 bg-sky-500/20 px-2 py-0.5 text-[10px] text-[color:var(--accent-fg-blue)] ring-1 ring-inset ring-sky-400/40">
                    这是你
                  </span>
                )}
              </div>
              <h1 className="mt-1 truncate text-2xl max-md:text-xl font-semibold tracking-tight">
                {user.displayName}
              </h1>
              <div className="mt-1 max-md:[overflow-wrap:anywhere] text-sm text-token-secondary">@{user.username}</div>
            </div>
            {user.bio && (
              <p className="mt-3 max-w-2xl max-md:col-span-full max-md:mt-0 max-md:[overflow-wrap:anywhere] whitespace-pre-line text-[13px] leading-relaxed text-token-secondary">
                {user.bio}
              </p>
            )}
            <div className="mt-3 flex flex-wrap items-center gap-3 text-xs text-token-secondary max-md:col-span-full max-md:mt-0 max-md:gap-2 max-md:text-sm">
              <span className="inline-flex items-center gap-1">
                <Inbox size={12} />
                共 {totalPublic} 个公开资源
              </span>
              {visibleTabs.length > 0 && (
                <span className="inline-flex items-center gap-1 text-token-muted">
                  · 分布在 {visibleTabs.length} 个领域
                </span>
              )}
            </div>
          </div>
          {isSelf && (
            <div className="shrink-0 max-md:contents">
              <OwnerDecorator
                initialBio={user.bio}
                initialBackground={user.profileBackground}
                onSaved={(patch) => {
                  setData((prev) =>
                    prev
                      ? {
                          ...prev,
                          user: {
                            ...prev.user,
                            bio: patch.bio,
                            profileBackground: patch.profileBackground,
                          },
                        }
                      : prev,
                  );
                }}
              />
            </div>
          )}
        </div>
      </div>

      {visibleTabs.length > 0 && (
        <div
          className="sticky top-0 z-10 border-b border-token-subtle backdrop-blur-xl"
          style={{ background: `${theme.base}bf` }}
        >
          <div className="mx-auto flex max-w-5xl items-center gap-1 overflow-x-auto px-4 py-2 text-[13px]">
            {visibleTabs.map((t) => {
              const Icon = t.icon;
              const isActive = t.key === activeTab;
              const count = data[t.key]?.total ?? 0;
              return (
                <button
                  key={t.key}
                  onClick={() => setActiveTab(t.key)}
                  className={[
                    'mobile-tap-target group inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 transition-all max-md:text-sm max-md:font-medium',
                    isActive
                      ? 'bg-token-nested text-token-primary shadow-[inset_0_0_0_1px_rgba(255,255,255,0.15)]'
                      : 'text-token-secondary hover-bg-soft hover-text-primary',
                  ].join(' ')}
                >
                  <Icon size={14} />
                  <span>{t.label}</span>
                  <span
                    className={[
                      'inline-flex min-w-[18px] items-center justify-center rounded-full px-1 py-0.5 text-[10px] font-semibold',
                      isActive ? 'bg-sky-500/35 text-sky-50' : 'bg-token-nested text-token-secondary',
                    ].join(' ')}
                  >
                    {count}
                  </span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="mx-auto max-w-5xl px-6 py-8 max-md:p-4">
        {totalPublic === 0 ? (
          <EmptyState />
        ) : activeTab === 'sites' ? (
          <SitesGrid
            items={data.sites.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('sites', id)}
          />
        ) : activeTab === 'skills' ? (
          <SkillsGrid
            username={user.username}
            items={data.skills.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('skills', id)}
          />
        ) : activeTab === 'documents' ? (
          <DocumentsGrid
            items={data.documents.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('documents', id)}
          />
        ) : activeTab === 'prompts' ? (
          <PromptsGrid
            items={data.prompts.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('prompts', id)}
          />
        ) : activeTab === 'workspaces' ? (
          <WorkspacesGrid
            items={data.workspaces.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('workspaces', id)}
          />
        ) : activeTab === 'emergences' ? (
          <EmergencesGrid
            items={data.emergences.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('emergences', id)}
          />
        ) : (
          <WorkflowsGrid
            items={data.workflows.items}
            isSelf={isSelf}
            onRetracted={(id) => removeItem('workflows', id)}
          />
        )}
      </div>

      <div className="mx-auto max-w-5xl px-6 py-6 text-center text-[10px] text-token-muted">
        由 PRD Agent · 拖资源到投放面板「公开」槽位即可发布到此页
      </div>
      </div>
    </div>
  );
}

function EmptyState() {
  return (
    <div className="flex flex-col items-center justify-center gap-3 rounded-2xl border border-dashed border-token-subtle bg-token-nested py-20 text-center text-token-secondary">
      <Inbox size={48} strokeWidth={1.5} className="text-token-muted" />
      <div className="text-base font-medium text-token-secondary">还没有公开资源</div>
      <div className="text-xs text-token-muted">用户尚未公开任何内容</div>
    </div>
  );
}

function TagsList({ tags, max = 3 }: { tags: string[]; max?: number }) {
  if (!tags || tags.length === 0) return null;
  return (
    <div className="mt-1 flex flex-wrap gap-1">
      {tags.slice(0, max).map((t) => (
        <span key={t} className="rounded-full bg-token-nested px-1.5 py-0.5 text-[9px] text-token-secondary">
          {t}
        </span>
      ))}
      {tags.length > max && <span className="text-[9px] text-token-muted">+{tags.length - max}</span>}
    </div>
  );
}

function Meta({ children }: { children: React.ReactNode }) {
  return (
    <div className="mt-auto flex items-center gap-3 pt-2 text-[10px] text-token-muted">{children}</div>
  );
}

const GRID_CLS = 'grid gap-4 grid-cols-[repeat(auto-fill,minmax(260px,1fr))]';
/** 广场风格卡片网格：移动 1 列 / 平板 2 列 / 桌面 3 列。
 *  使用 Grid 而非 CSS multi-column，避免单行极宽场景下无法分列。 */
const PLAZA_GRID_CLS = 'grid gap-4 grid-cols-1 sm:grid-cols-2 lg:grid-cols-3';

function SitesGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicSite[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={GRID_CLS}>
      {items.map((s) => (
        <a
          key={s.id}
          href={s.siteUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="group flex flex-col overflow-hidden rounded-2xl border border-token-subtle bg-token-nested transition-all hover-border-token hover-bg-soft hover:shadow-[0_0_24px_rgba(56,189,248,0.15)]"
        >
          <div className="surface-tone-dark relative overflow-hidden" style={{ aspectRatio: '16 / 9', background: '#0f1014' }}>
            {s.coverImageUrl ? (
              <img
                src={s.coverImageUrl}
                alt={s.title}
                className="absolute inset-0 h-full w-full object-cover transition-transform duration-300 group-hover:scale-105"
              />
            ) : s.isPdfWrapper ? (
              <PdfThumbnail sizeBytes={s.totalSize} className="absolute inset-0 h-full w-full" />
            ) : (
              <SitePreview url={s.siteUrl} className="h-full w-full" />
            )}
            <div className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full bg-black/60 px-2 py-1 text-[10px] text-token-primary opacity-0 backdrop-blur-sm transition-opacity group-hover:opacity-100">
              <ExternalLink size={10} /> 访问
            </div>
            {isSelf && (
              <div className="absolute left-2 top-2">
                <RetractButton domain="sites" itemKey={s.id} label={s.title} onRetracted={() => onRetracted(s.id)} />
              </div>
            )}
          </div>
          <div className="flex flex-1 flex-col gap-1 p-3">
            <h3 className="truncate text-sm font-medium text-token-primary">{s.title}</h3>
            {s.description && (
              <p className="line-clamp-2 text-[11px] text-token-secondary">{s.description}</p>
            )}
            <Meta>
              <span className="inline-flex items-center gap-0.5">
                <Eye size={10} />
                {s.viewCount}
              </span>
              {s.publishedAt && <span>公开于 {fmtDate(s.publishedAt)}</span>}
            </Meta>
            <TagsList tags={s.tags} />
          </div>
        </a>
      ))}
    </div>
  );
}

function SkillsGrid({
  username,
  items,
  isSelf,
  onRetracted,
}: {
  username: string;
  items: PublicSkill[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  const download = (s: PublicSkill) => {
    const payload = {
      skillKey: s.skillKey,
      title: s.title,
      description: s.description,
      icon: s.icon,
      category: s.category,
      tags: s.tags,
      author: username,
      importHint: '通过 `/api/skills/:id/fork` 将此技能复制到你的技能库（需登录）',
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${s.skillKey || s.id}.skill.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className={GRID_CLS}>
      {items.map((s) => (
        <div
          key={s.id}
          className="group relative flex flex-col overflow-hidden rounded-2xl border border-token-subtle bg-token-nested p-4 transition-all hover-border-token hover-bg-soft"
        >
          {isSelf && (
            <div className="absolute right-2 top-2">
              <RetractButton
                domain="skills"
                itemKey={s.skillKey}
                label={s.title}
                onRetracted={() => onRetracted(s.id)}
              />
            </div>
          )}
          <div className={`mb-2 flex items-start gap-3${isSelf ? ' max-md:pr-20' : ''}`}>
            <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-violet-500/30 to-fuchsia-500/20 text-xl ring-1 ring-inset ring-white/10">
              {s.icon || '✨'}
            </div>
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-sm font-medium text-token-primary">{s.title}</h3>
              <div className="truncate text-[10px] text-token-muted">{s.category}</div>
            </div>
          </div>
          {s.description && (
            <p className="line-clamp-3 flex-1 text-[11px] text-token-secondary">{s.description}</p>
          )}
          <TagsList tags={s.tags} />
          <Meta>
            <span className="inline-flex items-center gap-0.5">
              <Sparkles size={10} />
              使用 {s.usageCount}
            </span>
            {s.publishedAt && <span>公开于 {fmtDate(s.publishedAt)}</span>}
            <button
              onClick={() => download(s)}
              className="ml-auto inline-flex items-center gap-1 rounded-md border border-violet-400/25 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-[color:var(--accent-fg-violet)] transition-all hover:bg-violet-500/20 hover:text-[color:var(--accent-fg-violet)]"
              title="下载技能描述文件（JSON）"
            >
              <Download size={10} /> 下载
            </button>
          </Meta>
        </div>
      ))}
    </div>
  );
}

function DocumentsGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicProfileDocumentStore[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={PLAZA_GRID_CLS}>
      {items.map((d) => (
        <div key={d.id} className="mb-4 break-inside-avoid">
          <PlazaCard
            id={d.id}
            title={d.name}
            coverUrl={d.coverImageUrl}
            aspect="16/10"
            noCoverDecoration={<FileText size={48} className="text-token-muted" />}
            topOverlay={
              isSelf ? (
                <RetractButton
                  domain="documents"
                  itemKey={d.id}
                  label={d.name}
                  onRetracted={() => onRetracted(d.id)}
                />
              ) : undefined
            }
            bottomOverlay={
              <>
                <div className="flex items-center gap-2 text-[10px] text-token-secondary drop-shadow">
                  <FileText size={11} className="text-emerald-300/80" />
                  <span>文档空间</span>
                  <span className="text-token-muted">· {d.documentCount} 篇</span>
                </div>
                <h3
                  className="line-clamp-2 text-[15px] font-bold leading-snug drop-shadow-lg"
                  style={{ color: '#fff', textShadow: '0 1px 6px rgba(0,0,0,0.5)' }}
                >
                  {d.name || '未命名'}
                </h3>
                {d.primaryEntry && (
                  <p className="line-clamp-2 text-[11px] leading-relaxed text-token-secondary drop-shadow">
                    <span className="text-emerald-200/90">{d.primaryEntry.title}</span>
                    {d.primaryEntry.summary ? ` · ${d.primaryEntry.summary}` : ''}
                  </p>
                )}
                <div className="flex items-center gap-3 text-[10px] text-token-secondary drop-shadow">
                  <span className="inline-flex items-center gap-0.5">
                    <Eye size={10} />
                    {d.viewCount}
                  </span>
                </div>
              </>
            }
          />
        </div>
      ))}
    </div>
  );
}

function PromptsGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicLiteraryPrompt[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={PLAZA_GRID_CLS}>
      {items.map((p) => (
        <div key={p.id} className="mb-4 break-inside-avoid">
          <PlazaCard
            id={p.id}
            title={p.title}
            aspect="4/5"
            noCoverDecoration={
              <span
                className="select-none font-serif leading-none"
                style={{ fontSize: 120, color: 'var(--text-muted)' }}
              >
                &ldquo;
              </span>
            }
            topOverlay={
              isSelf ? (
                <RetractButton
                  domain="prompts"
                  itemKey={p.id}
                  label={p.title}
                  onRetracted={() => onRetracted(p.id)}
                />
              ) : undefined
            }
            bottomOverlay={
              <>
                <div className="flex items-center gap-2 text-[10px] text-token-secondary drop-shadow">
                  <Feather size={11} className="text-amber-300/80" />
                  <span>文学提示词</span>
                  {p.scenarioType && (
                    <span className="rounded-full bg-amber-500/20 px-1.5 py-0.5 text-[color:var(--accent-fg-amber)]">
                      {p.scenarioType}
                    </span>
                  )}
                </div>
                <h3
                  className="line-clamp-2 text-[15px] font-bold leading-snug drop-shadow-lg"
                  style={{ color: '#fff', textShadow: '0 1px 6px rgba(0,0,0,0.5)' }}
                >
                  {p.title || '未命名'}
                </h3>
                {p.preview && (
                  <p className="line-clamp-3 whitespace-pre-wrap text-[11px] leading-relaxed text-token-secondary drop-shadow">
                    {p.preview}
                  </p>
                )}
                <div className="flex items-center gap-2 text-[10px] text-token-secondary drop-shadow">
                  <span>被 fork {p.forkCount} 次</span>
                </div>
              </>
            }
          />
        </div>
      ))}
    </div>
  );
}

function WorkspacesGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicWorkspace[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={PLAZA_GRID_CLS}>
      {items.map((w) => (
        <div key={w.id} className="mb-4 break-inside-avoid">
          <PlazaCard
            id={w.id}
            title={w.title}
            coverUrl={w.coverUrl}
            coverWidth={w.coverWidth}
            coverHeight={w.coverHeight}
            noCoverDecoration={<ImageIcon size={48} className="text-token-muted" />}
            topOverlay={
              isSelf ? (
                <RetractButton
                  domain="workspaces"
                  itemKey={w.id}
                  label={w.title}
                  onRetracted={() => onRetracted(w.id)}
                />
              ) : undefined
            }
            meta={w.publishedAt && <span>公开于 {fmtDate(w.publishedAt)}</span>}
          />
        </div>
      ))}
    </div>
  );
}

function EmergencesGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicEmergenceTree[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={GRID_CLS}>
      {items.map((e) => (
        <div
          key={e.id}
          className="relative flex flex-col gap-2 rounded-2xl border border-token-subtle bg-token-nested p-4 transition-all hover-border-token hover-bg-soft"
        >
          {isSelf && (
            <div className="absolute right-2 top-2">
              <RetractButton
                domain="emergences"
                itemKey={e.id}
                label={e.title}
                onRetracted={() => onRetracted(e.id)}
              />
            </div>
          )}
          <div className="flex items-start gap-2 pr-20">
            <Zap size={16} className="mt-0.5 shrink-0 text-indigo-300/80" />
            <h3 className="line-clamp-2 text-sm font-medium text-token-primary">{e.title}</h3>
          </div>
          {e.description && (
            <p className="line-clamp-2 text-[11px] text-token-secondary">{e.description}</p>
          )}
          {e.seedPreview && (
            <div className="rounded-md border border-indigo-400/10 bg-indigo-500/[0.04] p-2">
              <div className="mb-1 flex items-center gap-1 text-[10px] text-indigo-200/70">
                <Zap size={10} />
                <span>种子</span>
              </div>
              <p className="line-clamp-3 whitespace-pre-wrap text-[11px] leading-relaxed text-token-secondary">
                {e.seedPreview}
              </p>
            </div>
          )}
          <div className="mt-auto flex items-center gap-3 text-[10px] text-token-muted">
            <span>{e.nodeCount} 个节点</span>
          </div>
        </div>
      ))}
    </div>
  );
}

function WorkflowsGrid({
  items,
  isSelf,
  onRetracted,
}: {
  items: PublicWorkflow[];
  isSelf: boolean;
  onRetracted: (id: string) => void;
}) {
  return (
    <div className={GRID_CLS}>
      {items.map((w) => (
        <div
          key={w.id}
          className="relative flex flex-col gap-2 rounded-2xl border border-token-subtle bg-token-nested p-4 transition-all hover-border-token hover-bg-soft"
        >
          {isSelf && (
            <div className="absolute right-2 top-2">
              <RetractButton
                domain="workflows"
                itemKey={w.id}
                label={w.name}
                onRetracted={() => onRetracted(w.id)}
              />
            </div>
          )}
          <div className="flex items-start gap-2 pr-20">
            {w.avatarUrl ? (
              <img
                src={w.avatarUrl}
                alt=""
                className="h-8 w-8 shrink-0 rounded-lg object-cover ring-1 ring-inset ring-white/10"
              />
            ) : (
              <WorkflowIcon size={16} className="mt-0.5 shrink-0 text-cyan-300/80" />
            )}
            <h3 className="line-clamp-2 text-sm font-medium text-token-primary">{w.name}</h3>
          </div>
          {w.description && (
            <p className="line-clamp-2 text-[11px] text-token-secondary">{w.description}</p>
          )}
          {w.nodeTypes && w.nodeTypes.length > 0 && (
            <div className="flex flex-wrap items-center gap-1 rounded-md border border-cyan-400/10 bg-cyan-500/[0.04] px-2 py-1.5">
              {w.nodeTypes.map((t, i) => (
                <span key={`${t}-${i}`} className="inline-flex items-center gap-1">
                  <span className="rounded bg-cyan-500/15 px-1.5 py-0.5 font-mono text-[9.5px] text-[color:var(--accent-fg-blue)]">
                    {t}
                  </span>
                  {i < w.nodeTypes!.length - 1 && (
                    <span className="text-[9px] text-cyan-200/40">→</span>
                  )}
                </span>
              ))}
              {typeof w.nodeCount === 'number' && w.nodeCount > w.nodeTypes.length && (
                <span className="text-[9px] text-token-muted">
                  +{w.nodeCount - w.nodeTypes.length} 节点
                </span>
              )}
            </div>
          )}
          <TagsList tags={w.tags} />
          <Meta>
            {typeof w.nodeCount === 'number' && w.nodeCount > 0 && (
              <span>{w.nodeCount} 个节点</span>
            )}
            <span>运行 {w.executionCount} 次</span>
          </Meta>
        </div>
      ))}
    </div>
  );
}
