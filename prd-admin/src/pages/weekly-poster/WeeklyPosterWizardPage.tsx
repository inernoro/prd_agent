import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

/**
 * 服务器权威性: wizard 本地 state 只是后端 poster 的一个视图。
 * 刷新页面后通过 sessionStorage 中的 posterId 向后端重新拉取,不丢用户的生成结果。
 * (规则 .claude/rules/server-authority.md — 客户端被动、服务器权威)
 */
const DRAFT_ID_STORAGE_KEY = 'weekly-poster-wizard-draft-id';
const WIZARD_PREFS_STORAGE_KEY = 'weekly-poster-wizard-prefs';

function loadDraftId(): string | null {
  try { return sessionStorage.getItem(DRAFT_ID_STORAGE_KEY); } catch { return null; }
}
function saveDraftId(id: string | null) {
  try {
    if (id) sessionStorage.setItem(DRAFT_ID_STORAGE_KEY, id);
    else sessionStorage.removeItem(DRAFT_ID_STORAGE_KEY);
  } catch { /* ignore */ }
}

interface WizardPrefs {
  templateKey?: WeeklyPosterTemplateKey;
  sourceType?: WeeklyPosterSourceType;
  kbEntryId?: string;
  freeformContent?: string;
}
function loadPrefs(): WizardPrefs {
  try {
    const raw = sessionStorage.getItem(WIZARD_PREFS_STORAGE_KEY);
    if (raw) return JSON.parse(raw) as WizardPrefs;
  } catch { /* ignore */ }
  return {};
}
function savePrefs(p: WizardPrefs) {
  try { sessionStorage.setItem(WIZARD_PREFS_STORAGE_KEY, JSON.stringify(p)); } catch { /* ignore */ }
}
import { Button } from '@/components/design/Button';
import { EmptyState } from '@/components/design/ListPage';
import { PageHeader } from '@/components/design/PageHeader';
import {
  Check,
  SlidersHorizontal,
  Play,
  Eye,
  Send,
  RotateCcw,
  RefreshCw,
} from 'lucide-react';
import {
  generateWeeklyPosterPageImage,
  getWeeklyPoster,
  publishWeeklyPoster,
  listWeeklyPosterTemplates,
  listWeeklyPosterKnowledgeEntries,
  type WeeklyPoster,
  type WeeklyPosterPage,
  type WeeklyPosterTemplateKey,
  type WeeklyPosterTemplateMeta,
  type WeeklyPosterSourceType,
  type WeeklyPosterKnowledgeEntryMeta,
} from '@/services';
import {
  POSTER_TEMPLATES_SEED,
  findTemplate,
  SOURCE_TYPES,
} from '@/lib/posterTemplates';
import { PosterCarousel } from '@/components/weekly-poster/WeeklyPosterModal';
import { useWeeklyPosterStore } from '@/stores/weeklyPosterStore';
import { MapSectionLoader, MapSpinner } from '@/components/ui/VideoLoader';
import { useSseStream } from '@/lib/useSseStream';
import { StreamingText } from '@/components/streaming';
import { toast } from '@/lib/toast';

type PageProgress = 'pending' | 'generating-image' | 'done' | 'failed';

/**
 * AI 周报海报工坊 —— 选三下 + 一键生成。
 *
 * 视觉:全面走系统 Surface System(.surface / .surface-inset / .surface-interactive),
 * 不再塞超饱和紫色渐变,避免「AI 生成仪表盘」的套路观感。
 */
export default function WeeklyPosterWizardPage() {
  const [searchParams] = useSearchParams();
  const initialPrefs = useMemo(() => loadPrefs(), []);
  const [templates, setTemplates] = useState<WeeklyPosterTemplateMeta[]>(POSTER_TEMPLATES_SEED);
  const [templateKey, setTemplateKey] = useState<WeeklyPosterTemplateKey>(initialPrefs.templateKey ?? 'release');
  const [sourceType, setSourceType] = useState<WeeklyPosterSourceType>(initialPrefs.sourceType ?? 'changelog-current-week');
  const [freeformContent, setFreeformContent] = useState(initialPrefs.freeformContent ?? '');

  const [phase, setPhase] = useState<'idle' | 'llm' | 'images' | 'ready'>('idle');
  const [phaseLabel, setPhaseLabel] = useState<string>('');
  const [typingText, setTypingText] = useState<string>('');
  const [poster, setPoster] = useState<WeeklyPoster | null>(null);
  const [modelInfo, setModelInfo] = useState<{ model?: string; platform?: string } | null>(null);
  const [kbEntries, setKbEntries] = useState<WeeklyPosterKnowledgeEntryMeta[]>([]);
  const [kbEntryId, setKbEntryId] = useState<string>(initialPrefs.kbEntryId ?? '');
  const [kbLoading, setKbLoading] = useState(false);
  const [sourceSummary, setSourceSummary] = useState<string | null>(null);
  const [pageProgress, setPageProgress] = useState<Record<number, PageProgress>>({});
  const [previewOpen, setPreviewOpen] = useState(false);
  const [publishing, setPublishing] = useState(false);

  const selectedTemplate = useMemo(() => findTemplate(templates, templateKey), [templates, templateKey]);
  const busy = phase === 'llm' || phase === 'images';

  useEffect(() => {
    void listWeeklyPosterTemplates().then((res) => {
      if (res.success && res.data?.items?.length) setTemplates(res.data.items);
    });
  }, []);

  // 刷新恢复:优先看 URL ?id,退而用 sessionStorage 里最近一次草稿 id,
  // 向后端拉最新 poster(服务器权威),重新建立 pageProgress。
  useEffect(() => {
    const urlId = searchParams.get('id');
    const draftId = urlId || loadDraftId();
    if (!draftId) return;
    void getWeeklyPoster(draftId).then((res) => {
      if (!res.success || !res.data) {
        // 可能已被删除 → 清 session
        if (!urlId) saveDraftId(null);
        return;
      }
      const p = res.data;
      setPoster(p);
      const pg: Record<number, PageProgress> = {};
      p.pages.forEach((pg0) => { pg[pg0.order] = pg0.imageUrl ? 'done' : 'pending'; });
      setPageProgress(pg);
      setPhase('ready');
      saveDraftId(p.id);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 用户选择持久化(刷新后仍保留 templateKey/sourceType/freeformContent/kbEntryId)
  useEffect(() => {
    savePrefs({ templateKey, sourceType, kbEntryId, freeformContent });
  }, [templateKey, sourceType, kbEntryId, freeformContent]);

  // 切到知识库数据源时懒加载条目列表
  useEffect(() => {
    if (sourceType !== 'knowledge-base' || kbEntries.length > 0 || kbLoading) return;
    setKbLoading(true);
    void listWeeklyPosterKnowledgeEntries().then((res) => {
      setKbLoading(false);
      if (res.success && res.data) setKbEntries(res.data.items);
    });
  }, [sourceType, kbEntries.length, kbLoading]);

  // ── 图片生成流水线(SSE done 后调用;单页重生也复用) ──
  const runImageGenPipeline = useCallback(
    async (posterId: string, orders: number[]) => {
      setPhase('images');
      await runWithConcurrency(orders, 3, async (order) => {
        setPageProgress((prev) => ({ ...prev, [order]: 'generating-image' }));
        const gen = await generateWeeklyPosterPageImage(posterId, order);
        if (!gen.success || !gen.data) {
          setPageProgress((prev) => ({ ...prev, [order]: 'failed' }));
          return;
        }
        setPoster(gen.data);
        setPageProgress((prev) => ({ ...prev, [order]: 'done' }));
      });
      setPhase('ready');
      toast.success('生成完毕,点「预览」看看效果');
    },
    [],
  );

  // ── SSE 流:阶段 / 数据源 / 模型 / 逐页 / 完成 / 错误 ──
  const sse = useSseStream<unknown>({
    url: '/api/weekly-posters/autopilot/stream',
    method: 'POST',
    onEvent: {
      phase: (data) => {
        const d = data as { label?: string; phase?: string };
        setPhaseLabel(d.label || d.phase || '');
      },
      source: (data) => {
        const d = data as { summary?: string };
        setSourceSummary(d.summary ?? null);
      },
      model: (data) => {
        const d = data as { model?: string; platform?: string };
        setModelInfo({ model: d.model, platform: d.platform });
      },
      chunk: (data) => {
        const d = data as { delta?: string };
        if (d.delta) setTypingText((prev) => prev + d.delta);
      },
      thinking: (data) => {
        const d = data as { delta?: string };
        // 思考内容也一起显示在 typing 区,前缀加灰度提示
        if (d.delta) setTypingText((prev) => prev + d.delta);
      },
      page: (data) => {
        const d = data as { page: WeeklyPosterPage };
        setPoster((prev) => {
          if (!prev) {
            // 未出现过的海报 stub:用当前模板兜底,done 事件会覆盖为完整对象
            return {
              id: '',
              weekKey: '',
              title: '',
              subtitle: null,
              status: 'draft',
              templateKey,
              presentationMode: 'static',
              sourceType,
              sourceRef: null,
              pages: [d.page],
              ctaText: '',
              ctaUrl: '/changelog',
              publishedAt: null,
              updatedAt: new Date().toISOString(),
            };
          }
          if (prev.pages.some((p) => p.order === d.page.order)) return prev;
          return { ...prev, pages: [...prev.pages, d.page].sort((a, b) => a.order - b.order) };
        });
        setPageProgress((prev) => ({ ...prev, [d.page.order]: 'pending' }));
      },
    },
    onDone: (raw) => {
      const data = raw as { poster?: WeeklyPoster };
      if (!data.poster) {
        toast.error('生成响应缺少 poster 字段');
        setPhase('idle');
        return;
      }
      setPoster(data.poster);
      saveDraftId(data.poster.id); // 落库持久化锚点,刷新后可恢复
      const orders = data.poster.pages.map((p) => p.order);
      void runImageGenPipeline(data.poster.id, orders);
    },
    onError: (msg) => {
      setPhase('idle');
      setPhaseLabel('');
      toast.error(msg || '生成失败,换个数据源或稍后再试');
    },
  });

  const handleAutopilot = useCallback(async () => {
    if (busy) return;
    if (sourceType === 'freeform' && freeformContent.trim().length < 40) {
      toast.error('自定义 markdown 至少 40 个字符');
      return;
    }
    if (sourceType === 'knowledge-base' && !kbEntryId) {
      toast.error('请先选一篇知识库文档作为数据源');
      return;
    }

    // 重置
    setPhase('llm');
    setPhaseLabel('连接 AI 模型…');
    setTypingText('');
    setPoster(null);
    setModelInfo(null);
    setSourceSummary(null);
    setPageProgress({});

    await sse.start({
      body: {
        templateKey,
        sourceType,
        freeformContent: sourceType === 'freeform' ? freeformContent : undefined,
        sourceRef: sourceType === 'knowledge-base' ? kbEntryId : undefined,
      },
    });
  }, [busy, templateKey, sourceType, freeformContent, kbEntryId, sse]);

  const handleRegenerateImage = useCallback(async (order: number) => {
    if (!poster || busy) return;
    setPageProgress((prev) => ({ ...prev, [order]: 'generating-image' }));
    const gen = await generateWeeklyPosterPageImage(poster.id, order);
    if (!gen.success || !gen.data) {
      setPageProgress((prev) => ({ ...prev, [order]: 'failed' }));
      toast.error(gen.error?.message || '重新生图失败');
      return;
    }
    setPoster(gen.data);
    setPageProgress((prev) => ({ ...prev, [order]: 'done' }));
  }, [poster, busy]);

  const handlePublish = useCallback(async () => {
    if (!poster) return;
    setPublishing(true);
    const res = await publishWeeklyPoster(poster.id);
    setPublishing(false);
    if (!res.success || !res.data) {
      toast.error(res.error?.message || '发布失败');
      return;
    }
    setPoster(res.data);
    saveDraftId(null); // 发布成功,清锚点,下次进入是新空白
    toast.success('已发布,登录用户下次访问主页即可看到');
    await useWeeklyPosterStore.getState().loadCurrent();
  }, [poster]);

  const pages = poster?.pages ?? [];
  const resetDraft = () => {
    setPoster(null);
    setPageProgress({});
    setTypingText('');
    setModelInfo(null);
    setSourceSummary(null);
    setPhase('idle');
    saveDraftId(null);
  };

  return (
    <div className="flex h-full min-h-0 flex-col gap-4">
      <PageHeader
        title="海报工坊"
        description="选模板和内容来源，AI 写文字并配图，发布后作为主页弹窗"
        actions={(
          <>
            {poster && <Button size="sm" onClick={resetDraft}>新建空白</Button>}
            <Link to="/weekly-poster/advanced" className="button-secondary map-btn map-btn-size-sm inline-flex h-[28px] max-md:min-h-10 whitespace-nowrap items-center gap-2 rounded-[9px] px-3 text-[12px] font-semibold">
              <SlidersHorizontal size={14} /> 高级编辑
            </Link>
            {poster && (
              <>
                <Button size="sm" onClick={() => setPreviewOpen(true)} disabled={pages.length === 0}><Eye size={14} />预览</Button>
                <Button size="sm" variant="primary" onClick={handlePublish} disabled={publishing || phase !== 'ready'}>
                  {publishing ? <MapSpinner size={14} /> : <Send size={14} />}
                  {poster.status === 'published' ? '已发布' : '发布到主页'}
                </Button>
              </>
            )}
          </>
        )}
      />

      <div className="grid min-h-0 flex-1 grid-cols-1 auto-rows-max content-start gap-8 overflow-y-auto lg:auto-rows-auto lg:content-stretch lg:grid-cols-[340px_minmax(0,1fr)] lg:overflow-hidden">
        <div className="flex flex-col gap-4 lg:min-h-0">
          <div className="space-y-6 lg:min-h-0 lg:flex-1 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
            <Section title="模板">
              {templates.map((t) => (
                <ChoiceRow key={t.key} title={t.label} description={t.description} active={t.key === templateKey} disabled={busy} onClick={() => setTemplateKey(t.key)} />
              ))}
            </Section>

            <Section title="内容来源">
              {SOURCE_TYPES.map((item) => (
                <ChoiceRow key={item.key} title={item.label} description={item.description} active={item.key === sourceType} disabled={busy} onClick={() => setSourceType(item.key)} />
              ))}
              {sourceType === 'freeform' && (
                <textarea
                  aria-label="海报内容"
                  value={freeformContent}
                  onChange={(e) => setFreeformContent(e.target.value)}
                  disabled={busy}
                  rows={6}
                  placeholder="粘贴周报原文、发布说明或活动介绍"
                  className="toolbar-fill mt-2 min-h-[140px] w-full px-3 py-2.5 text-[13px] leading-6 text-token-primary"
                />
              )}
              {sourceType === 'knowledge-base' && (
                <div className="mt-2">
                {kbLoading ? (
                  <div className="flex items-center gap-2 text-[12px] text-token-secondary px-3 py-2">
                    <MapSpinner size={12} /> 加载知识库列表…
                  </div>
                ) : kbEntries.length === 0 ? (
                  <div className="text-[12px] text-token-secondary px-3 py-2">
                    知识库里还没有可用文档,去「百宝箱 → 知识库」上传一份再来。
                  </div>
                ) : (
                  <select
                    value={kbEntryId}
                    onChange={(e) => setKbEntryId(e.target.value)}
                    disabled={busy}
                    aria-label="选择知识库文档"
                    className="toolbar-fill h-[34px] w-full px-3 text-[13px] text-token-primary"
                  >
                    <option value="">选一篇文档</option>
                    {kbEntries.map((entry) => (
                      <option key={entry.id} value={entry.id}>
                        {entry.title} （{entry.contentChars} 字）
                      </option>
                    ))}
                  </select>
                )}
                </div>
              )}
            </Section>
          </div>

          <div className="toolbar-actions shrink-0">
            <Button size="sm" variant={phase === 'ready' ? 'secondary' : 'primary'} className="w-full" onClick={handleAutopilot} disabled={busy}>
              {phase === 'llm' ? (
                <><MapSpinner size={14} /> {phaseLabel || '启动中…'}</>
              ) : phase === 'images' ? (
                <><MapSpinner size={14} /> 正在配图 {countDone(pageProgress)}/{Object.keys(pageProgress).length}</>
              ) : phase === 'ready' ? (
                <><RefreshCw size={14} /> 再生成一版</>
              ) : (
                <><Play size={14} /> 生成{selectedTemplate.label}海报</>
              )}
            </Button>
            {modelInfo?.model && (
              <p className="mt-2 truncate text-[12px] text-token-muted">
                {modelInfo.model}{modelInfo.platform ? ` · ${modelInfo.platform}` : ''}{sourceSummary ? `，${sourceSummary}` : ''}
              </p>
            )}
          </div>
        </div>

        <div className="flex flex-col lg:min-h-0 lg:overflow-y-auto" style={{ overscrollBehavior: 'contain' }}>
          {phase === 'llm' && typingText.length > 0 && <TypingPanel text={typingText} />}
          {pages.length > 0 ? (
            <div className="grid gap-x-4 gap-y-6" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))' }}>
              {pages.map((p, i) => (
                <ResultPageCard
                  key={`${p.order ?? `idx-${i}`}`}
                  page={p}
                  progress={pageProgress[p.order] ?? 'pending'}
                  onRegenerate={() => handleRegenerateImage(p.order)}
                  disabled={busy}
                />
              ))}
            </div>
          ) : phase === 'llm' ? (
            typingText.length === 0 && <MapSectionLoader text={phaseLabel || '正在写海报文字…'} />
          ) : (
            <EmptyState title="海报会出现在这里" description="左边选好模板和内容来源，点生成。每一页先出文字，再逐页补上配图，不满意可以单独重新配图。" />
          )}
        </div>
      </div>

      {previewOpen && poster && (
        <PosterCarousel
          poster={poster}
          onDismiss={() => setPreviewOpen(false)}
          navigateOnCta={false}
        />
      )}
    </div>
  );
}

// ────────────────────────────────────────────────────────────

/**
 * 打字机面板 — 把 LLM 流式 chunk 实时显示成滚动文字,
 * 满足 CLAUDE.md #6「LLM 等待时屏幕必须有持续变化的内容」。
 */
function TypingPanel({ text }: { text: string }) {
  // 只留尾部几行，让人看见 AI 正在写什么
  const tailLines = text.split('\n').slice(-4).join('\n');
  return (
    <div className="mb-6 rounded-[14px] bg-token-nested p-4">
      <p className="mb-2 text-[12px] text-token-muted">正在写，已有 {text.length} 字</p>
      <div className="whitespace-pre-wrap break-words text-[13px] leading-6 text-token-secondary">
        <StreamingText text={tailLines} streaming mode="blur" cursor={false} />
      </div>
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section>
      <h2 className="mb-1.5 text-[13px] font-semibold text-token-secondary">{title}</h2>
      {children}
    </section>
  );
}

function ChoiceRow({ title, description, active, disabled, onClick }: {
  title: string;
  description: string;
  active: boolean;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      disabled={disabled}
      className={`flex w-full cursor-pointer items-start gap-3 rounded-[10px] px-3 py-2 text-left disabled:cursor-not-allowed disabled:opacity-60 ${active ? 'bg-token-card-hover' : 'hover-bg-soft'}`}
    >
      <span className="min-w-0 flex-1">
        <span className="block text-[14px] font-medium text-token-primary">{title}</span>
        <span className="block text-[12px] leading-5 text-token-muted">{description}</span>
      </span>
      {active && <Check size={15} aria-hidden className="mt-1 shrink-0 text-[color:var(--accent-primary)]" />}
    </button>
  );
}

function ResultPageCard({
  page,
  progress,
  onRegenerate,
  disabled,
}: {
  page: WeeklyPosterPage;
  progress: PageProgress;
  onRegenerate: () => void;
  disabled: boolean;
}) {
  const accent = page.accentColor || 'rgba(255,255,255,0.15)';
  const showImage = !!page.imageUrl && progress !== 'generating-image';
  return (
    <div
      className="flex flex-col"
    >
      {/* 图片区 */}
      <div
        className="site-thumb relative overflow-hidden"
        style={{
          aspectRatio: '16/10',
          background: page.imageUrl
            ? '#0a0a12'
            : `linear-gradient(135deg, ${accent} 0%, rgba(10,10,18,0.9) 100%)`,
        }}
      >
        {showImage && (
          <img
            src={page.imageUrl!}
            alt=""
            className="absolute inset-0 w-full h-full object-cover"
            draggable={false}
          />
        )}
        {progress === 'generating-image' && (
          <div className="absolute inset-0 flex items-center justify-center">
            <div className="flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px]"
              style={{
                background: 'rgba(0,0,0,0.55)',
                color: 'rgba(255,255,255,0.9)',
              }}>
              <MapSpinner size={10} /> 配图生成中
            </div>
          </div>
        )}
        {progress === 'pending' && !page.imageUrl && (
          <div className="absolute inset-0 flex items-center justify-center text-[10px] tracking-wider"
            style={{ color: 'var(--text-secondary)' }}>
            等待中
          </div>
        )}
        {progress === 'failed' && (
          <button
            type="button"
            onClick={onRegenerate}
            disabled={disabled}
            className="absolute inset-0 flex items-center justify-center text-[11px] transition-colors hover-bg-soft"
            style={{ color: 'var(--text-secondary)' }}
          >
            <RotateCcw size={12} className="mr-1" /> 配图失败，点这里重试
          </button>
        )}
        {progress === 'done' && (
          <button
            type="button"
            onClick={onRegenerate}
            disabled={disabled}
            aria-label="重新生成"
            className="absolute top-2 right-2 w-7 h-7 rounded-full flex items-center justify-center transition-colors hover:bg-black/70"
            style={{
              background: 'rgba(0,0,0,0.4)',
              color: 'rgba(255,255,255,0.85)',
            }}
          >
            <RotateCcw size={12} />
          </button>
        )}
      </div>
      {/* 文字区 */}
      <div className="pt-3">
        <div className="line-clamp-1 text-[14px] font-semibold text-token-primary">{page.order + 1}. {page.title}</div>
        <div className="mt-1 line-clamp-3 text-[13px] leading-5 text-token-muted">
          {page.body}
        </div>
      </div>
    </div>
  );
}

// ────────────────────────────────────────────────────────────

function countDone(progress: Record<number, PageProgress>): number {
  return Object.values(progress).filter((p) => p === 'done').length;
}

async function runWithConcurrency<T>(
  items: T[],
  maxConcurrent: number,
  task: (item: T) => Promise<void>,
): Promise<void> {
  const queue = [...items];
  const workers = Array.from({ length: Math.min(maxConcurrent, queue.length) }, async () => {
    while (queue.length > 0) {
      const next = queue.shift();
      if (next === undefined) break;
      try {
        await task(next);
      } catch {
        /* 单页失败不阻塞其他页 */
      }
    }
  });
  await Promise.all(workers);
}
