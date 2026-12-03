import { buildDocBrowserTree, docBrowserEntryPath } from './docBrowserTree';
import { ProgressiveEntries } from './ProgressiveEntries';
import { useState, useEffect, useCallback, useMemo, useRef, createContext, useContext, Fragment, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { TranscribeStatusCard, type TranscribeStatusRun } from './TranscribeStatusCard';
import { requestRecordingPlay } from './recordingPlayBridge';
import type { FailedTranscriptionNotice } from '@/pages/document-store/recordingVault';
import {
  FilePreview,
  HTML_ZOOM_STORAGE_KEY,
  HTML_ZOOM_MIN,
  HTML_ZOOM_MAX,
  HTML_ZOOM_STEP,
  readStoredHtmlZoom,
} from '@/components/file-preview';
import { WikilinkAutocomplete } from '@/components/doc-browser/WikilinkAutocomplete';
import { CreatePaletteFab } from '@/components/doc-browser/CreatePaletteFab';
import { AnchoredMenu } from '@/components/ui/AnchoredMenu';
import {
  FolderOpen, FolderClosed, Star, Rss, Github,
  Search, ChevronRight, ChevronDown, Pin, PinOff,
  Trash2, FilePlus, FolderPlus,
  Upload, Pencil, Save, X,
  Sparkles, Wand2, Tags, Replace, BookOpen, SlidersHorizontal, Share2, ExternalLink, Copy,
  ClipboardCheck, Globe, Maximize2, Minimize2, Video, AudioLines, FileUp, FileText, MoreHorizontal,
  ZoomIn, ZoomOut,
} from 'lucide-react';
import { parseFrontmatter } from '@/lib/frontmatter';
import { getFileTypeConfig } from '@/lib/fileTypeRegistry';
import { lazy, Suspense } from 'react';
import '@uiw/react-md-editor/markdown-editor.css';
import { MarkdownViewer } from '@/components/file-preview/MarkdownViewer';

// Markdown 所见即所得编辑器（懒加载独立 chunk）。富文本仅对 markdown 类型启用，源码模式仍为 textarea。
const MDEditor = lazy(() => import('@uiw/react-md-editor'));
import { getVerdictConfig } from '@/lib/acceptanceVerdictRegistry';
import { getTagColor, truncateTagDisplay, TAG_PALETTE, type TagColorKey } from '@/lib/tagPalette';
import { useReaderChromeStore } from '@/stores/readerChromeStore';
import { glassMobileHeader } from '@/lib/glassStyles';
import { compareDocBrowserEntries, computeReorderUpdates, type DocBrowserReorderUpdate, type DocBrowserSortMode } from './docBrowserSort';
import { describeTranscriptOutcome } from './transcriptSegments';
import { useNavigate } from 'react-router-dom';

export type { DocBrowserSortMode } from './docBrowserSort';

// Tag 颜色覆盖：用户在编辑器里手动选的颜色，sessionStorage 全局共享
// （后端持久化作为 follow-up，先确保 UI 路径走通）
const TagColorsContext = createContext<{
  colors: Record<string, TagColorKey>;
  setColor: (tag: string, color: TagColorKey | undefined) => void;
}>({ colors: {}, setColor: () => {} });

// Finder 风格颜色选择圆点（编辑器内点击 tag 时弹出）
function TagColorSwatchPicker({
  current,
  onPick,
}: {
  current: TagColorKey;
  onPick: (color: TagColorKey | undefined) => void;
}) {
  const order: TagColorKey[] = ['red', 'orange', 'yellow', 'green', 'teal', 'blue', 'purple', 'gray'];
  return (
    <div
      className="surface-popover absolute z-[80] mt-1 flex items-center gap-1.5 rounded-full px-2 py-1.5"
      style={{ left: 0, top: '100%', boxShadow: '0 4px 16px rgba(0,0,0,0.18)' }}
      onClick={(e) => e.stopPropagation()}
    >
      {order.map(k => {
        const spec = TAG_PALETTE[k];
        const selected = k === current;
        return (
          <button
            key={k}
            onClick={() => onPick(k)}
            title={spec.label}
            className="rounded-full cursor-pointer transition-transform hover:scale-110"
            style={{
              width: 16,
              height: 16,
              background: spec.dot,
              border: selected ? '2px solid #fff' : '2px solid transparent',
              boxShadow: selected ? `0 0 0 1.5px ${spec.dot}` : 'none',
            }}
          />
        );
      })}
      <span style={{ width: 1, height: 14, background: 'var(--border-subtle)', margin: '0 2px' }} />
      <button
        onClick={() => onPick(undefined)}
        title="重置为默认（哈希自动色）"
        className="text-[10px] text-token-muted cursor-pointer hover-text-secondary"
      >
        默认
      </button>
    </div>
  );
}

// 编辑器内的 tag chip：显示当前色 + 点击切换颜色（弹 7 色圆点）+ 删除按钮
function TagPickerChip({ tag, onRemove }: { tag: string; onRemove: () => void }) {
  const { colors, setColor } = useContext(TagColorsContext);
  const [picking, setPicking] = useState(false);
  const c = getTagColor(tag, colors);
  const pickerRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!picking) return;
    const handler = (e: MouseEvent) => {
      if (!pickerRef.current?.contains(e.target as Node)) setPicking(false);
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [picking]);

  return (
    <span ref={pickerRef} className="relative inline-flex items-center">
      <span
        onClick={(e) => { e.stopPropagation(); setPicking(v => !v); }}
        className="inline-flex h-6 items-center gap-1 rounded-[6px] px-2 text-[11px] font-medium cursor-pointer"
        style={{ background: c.bg, color: c.text, border: `1px solid ${c.border}` }}
        title="点击换颜色"
      >
        # {tag}
        <button
          onClick={(e) => { e.stopPropagation(); onRemove(); }}
          className="ml-0.5 flex cursor-pointer items-center justify-center"
          title="移除">
          <X size={10} />
        </button>
      </span>
      {picking && (
        <TagColorSwatchPicker
          current={c.key}
          onPick={(k) => { setColor(tag, k); setPicking(false); }}
        />
      )}
    </span>
  );
}

// 条目行内 tag 小药丸（按名字排序后前 max 个完整渲染 + 多余折叠 +N），颜色读 Context 覆盖。
// max 随侧栏宽度自适应（拖宽后展示更多，不再一律压缩成 +N）。点击药丸 = 按该标签筛选（onToggleTag），
// 与顶部筛选条共用同一份 selectedTags 状态（SSOT）。
function TagRowChips({ tags, onToggleTag, activeTags, max = 2 }: { tags: string[]; onToggleTag?: (tag: string) => void; activeTags?: Set<string>; max?: number }) {
  const { colors } = useContext(TagColorsContext);
  // 标签按名字从左到右排序（中文走本地化 collation）；先排再 slice，保证可见的 N 个与 +N 都基于排序结果
  const sorted = useMemo(() => [...tags].sort((a, b) => a.localeCompare(b, 'zh')), [tags]);
  const visibleCount = Math.max(1, max);
  return (
    <span className="inline-flex items-center gap-[3px] min-w-0">
      {/* 可见 tag 放进 overflow-hidden 内层：单行、超宽裁切；+N 作为外层兄弟恒可见 */}
      <span className="inline-flex items-center gap-[3px] min-w-0 overflow-hidden">
      {sorted.slice(0, visibleCount).map(t => {
        const c = getTagColor(t, colors);
        const active = activeTags?.has(t) ?? false;
        return (
          <span
            key={t}
            role={onToggleTag ? 'button' : undefined}
            onClick={onToggleTag ? (e) => { e.stopPropagation(); onToggleTag(t); } : undefined}
            className={`text-[9px] px-1.5 rounded-full tabular-nums flex-shrink-0 ${onToggleTag ? 'cursor-pointer' : ''}`}
            style={{
              height: 15, lineHeight: '15px', background: c.bg, color: c.text,
              border: `1px solid ${active ? c.text : c.border}`,
              boxShadow: active ? `0 0 0 1px ${c.border}` : 'none',
            }}
            title={onToggleTag ? `#${t} · 点击${active ? '取消筛选' : '按此标签筛选'}` : `#${t}`}
          >
            {truncateTagDisplay(t, visibleCount > 2 ? 6 : 2)}
          </span>
        );
      })}
      </span>
      {sorted.length > visibleCount && (
        <span
          className="text-[9px] tabular-nums flex-shrink-0"
          style={{ color: 'var(--text-muted)', opacity: 0.7 }}
          title={sorted.slice(visibleCount).map(tag => `#${tag}`).join(' ')}
        >
          +{sorted.length - visibleCount}
        </span>
      )}
    </span>
  );
}

// 阅读进度条：贴阅读区顶部，随正文滚动推进（纯展示，不挡点击）。
// key 绑 selectedEntryId，切换文档时重新挂载归零重算；内容尺寸变化用 ResizeObserver 兜底。
function ReadingProgressBar({ scrollRef }: { scrollRef: React.RefObject<HTMLDivElement> }) {
  const [pct, setPct] = useState(0);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onScroll = () => {
      const max = el.scrollHeight - el.clientHeight;
      setPct(max > 4 ? Math.min(100, Math.max(0, (el.scrollTop / max) * 100)) : 0);
    };
    onScroll();
    el.addEventListener('scroll', onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(el);
    return () => { el.removeEventListener('scroll', onScroll); ro.disconnect(); };
  }, [scrollRef]);
  if (pct <= 0) return null;
  return (
    <div aria-hidden style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 2, zIndex: 5, pointerEvents: 'none' }}>
      <div style={{ height: '100%', width: `${pct}%`, background: 'var(--accent-primary, #818cf8)', opacity: 0.9, transition: 'width .08s linear', borderRadius: '0 2px 2px 0' }} />
    </div>
  );
}

import { MapSpinner, MapSectionLoader } from '@/components/ui/VideoLoader';
import { VersionHistoryModal, type VersionApi } from './VersionHistoryModal';
import { RelativeTime } from '@/components/ui/RelativeTime';
import { motion } from 'motion/react';
import ShinyText from '@/components/reactbits/ShinyText';
import { systemDialog } from '@/lib/systemDialog';
import { useViewTracking } from '@/lib/useViewTracking';
import { useContentSelection, type ContentSelectionInfo } from '@/lib/useContentSelection';
import { MessageSquareText, MessageSquarePlus, Check, ChevronLeft, PanelLeftOpen, PanelRight, ImagePlus } from 'lucide-react';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { InlineCommentDrawer, type PendingSelection } from '@/pages/document-store/InlineCommentDrawer';
import type { DocumentInlineComment } from '@/services/contracts/documentStore';
import { AcceptanceEvidenceGraph } from './AcceptanceEvidenceGraph';
import { Workflow, History, AlertTriangle } from 'lucide-react';
import { listInlineComments, createInlineComment, deleteInlineComment } from '@/services';
import { listTranscribeStyles } from '@/services/real/documentStore';
import { toast } from '@/lib/toast';
import { DocToc } from './DocToc';
import { DocEmptyState } from './DocEmptyState';
import { InlineCommentOverlay } from './InlineCommentOverlay';
import { InlineCommentMargin } from './InlineCommentMargin';
import { InlineCommentComposer } from './InlineCommentComposer';
import { InlineCommentConnector } from './InlineCommentConnector';
import { SelectionAiPopover } from './SelectionAiPopover';
import { SelectionImagePopover } from './SelectionImagePopover';
import {
  resolveSelectionRange,
  replaceSelectionInBody,
  insertBlockAfterSelection,
  frontmatterPrefixOf,
  buildImageMarkdown,
  isReplaceSafe,
  stripOuterFence,
  stripDuplicatedBlockPrefix,
  type ResolvedRange,
} from './selectionEdit';
import { useScrollFollowTransform, usePaneRect } from './useOverlayFollow';
import { buildInlineDiffBody } from './selectionDiffMarkup';
import {
  SelectionRewritePrompt,
  InlineDiffReviewBar,
  type InlineRewritePhase,
} from './SelectionRewriteInline';
import {
  SELECTION_OVERLAY_BAR,
  SELECTION_OVERLAY_HIGHLIGHT,
  SELECTION_OVERLAY_LABEL,
} from './selectionOverlayStyle';
import { streamSelectionRewrite } from '@/services/real/documentStore';
import { threadColor, groupKey } from './inlineCommentShared';
import { BulkActionBar } from './BulkActionBar';
import { canOpenSubscriptionPanel, githubDirectoryStatusLabel, subscriptionSyncTone, GITHUB_DIRECTORY_SOURCE } from './subscriptionEntryState';

// ── 类型 ──

/** 划词选区快照：DOM 序号用于同文多处出现时指认用户选的是第几处 */
type SelectionSnapshot = PendingSelection & { domOccurrenceIndex?: number; domOccurrenceTotal?: number };

/** 逐句修改会话：一次「划词 → 说怎么改 → 就地 diff → 采纳/撤销」的全过程状态 */
type RewriteSession = {
  entryId: string;
  sel: SelectionSnapshot;
  /** 选区在正文 body 中的位置，会话开始时定位一次 */
  range: ResolvedRange;
  /** 选区原文，用于 diff 与「撤销即还原」 */
  original: string;
  rect: { top: number; left: number; width: number; height: number };
  rects: Array<{ top: number; left: number; width: number; height: number }>;
  /** prompt=还在问想怎么改（正文未变）；其余阶段正文已就地呈现 diff */
  phase: 'prompt' | InlineRewritePhase;
  actionKey: string;
  instruction?: string;
  text: string;
  model?: string;
  errorMsg?: string;
  startedAt: number;
  applying: boolean;
};

export type EntryPreview = {
  /** 文本内容（Markdown/纯文本/提取后的 Office 文本） */
  text: string | null;
  /** 二进制文件 URL（图片/视频/音频/PDF 等） */
  fileUrl: string | null;
  /** MIME 类型 */
  contentType: string;
};

export type DocBrowserEntry = {
  id: string;
  title: string;
  parentId?: string;
  isFolder: boolean;
  sourceType: string;
  contentType: string;
  fileSize: number;
  tags?: string[];
  /** 分类（知识库一等维度，单值） */
  category?: string;
  createdAt?: string;
  updatedAt?: string;
  /** 作者或发布器指定的书籍顺序，越小越靠前。 */
  sortOrder?: number;
  updatedByName?: string;
  summary?: string;
  syncStatus?: string;
  /** 上次同步失败的原因（GitHub 目录订阅失败时要摊给用户看，不能只留在后台） */
  syncError?: string;
  lastSyncAt?: string;
  /** 是否暂停（订阅类型） */
  isPaused?: boolean;
  /** 最近一次"内容真正发生变化"的时间，用于显示 (new) 徽标 */
  lastChangedAt?: string;
  metadata?: Record<string, string>;
};

/**
 * 阅读区工具栏的尺寸规矩（唯一来源，新增控件一律引用这三个常量）：
 * - 带文字的按钮：28px 高（h-7）、圆角 8、字号 11、图标 12
 * - 纯图标按钮：28x28（手机端 32x32，保证点得中）
 * - 状态药丸（README / 置顶 / 标签 / new / 验收结论）：22px 高，比按钮矮一档，形成两级节奏
 * 历史教训（2026-07-31 用户反馈「按钮忽大忽小，没有任何规矩」）：这一排原本混着
 * h-6 / h-7 / h-8 与 py-0.5 药丸，同一行里三四种高度，看上去毫无章法。
 */
const TOOLBAR_BTN = 'h-7 px-2.5 rounded-[8px] text-[11px] font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer transition-colors flex-shrink-0';
const TOOLBAR_ICON_BTN = 'h-7 w-7 rounded-[8px] inline-flex items-center justify-center cursor-pointer transition-colors flex-shrink-0';
const TOOLBAR_ICON_BTN_MOBILE = 'h-8 w-8 rounded-[9px] inline-flex items-center justify-center cursor-pointer transition-colors flex-shrink-0';
const TOOLBAR_CHIP = 'h-[22px] px-2 rounded-full text-[10px] inline-flex items-center gap-1 flex-shrink-0';

/** 阅读区「更多」菜单项：图标 + 文字，比一排彩色图标钮更好认。 */
function ReaderMoreItem({ icon, label, onClick }: { icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="hover-bg-soft flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2.5 py-1.5 text-left text-[12px] text-token-secondary transition-colors"
    >
      <span className="flex-shrink-0 text-token-muted">{icon}</span>
      <span className="truncate">{label}</span>
    </button>
  );
}

/**
 * 目录排序模式：
 * - 'default'：置顶 → 文件夹 → 主文档 → SortOrder → 自然标题顺序（用于书籍和自定义目录）
 * - 'created-desc'：置顶 → 文件夹 → 按创建时间倒序（用于阅读/分享场景，新内容先看到）
 * - 'updated-desc'：置顶 → 文件夹 → 按更新时间倒序
 */
export type DocBrowserProps = {
  entries: DocBrowserEntry[];
  primaryEntryId?: string;
  pinnedEntryIds?: string[];
  selectedEntryId?: string;
  onSelectEntry: (entryId: string) => void;
  onSetPrimary?: (entryId: string) => void;
  onTogglePin?: (entryId: string, pin: boolean) => void;
  onDeleteEntry?: (entryId: string) => void;
  /** 阅读区「返回」：提供则在阅读头显示返回按钮（如返回当前空间的文档列表）。不传不显示。 */
  onBackToList?: () => void;
  onUpdateEntryTags?: (entryId: string, tags: string[]) => Promise<void>;
  /** 重命名条目（修改 title）。提供时右键菜单会出现"重命名"项。 */
  onRenameEntry?: (entryId: string, newTitle: string) => Promise<void>;
  onMoveEntry?: (entryId: string, targetFolderId: string | null) => void;
  /**
   * 拖拽自定义排序写回（仅 sortMode='default' 书籍顺序下启用）。
   * DocBrowser 负责计算受影响条目的新 SortOrder（见 computeReorderUpdates），
   * 调用方负责乐观更新本地 entries + PUT 落库。不传则拖拽只支持「拖进文件夹」。
   */
  onReorderEntries?: (updates: DocBrowserReorderUpdate[]) => void | Promise<void>;
  /**
   * 写回正文。返回服务端最新 updatedAt（用于把 loadedContentKey 推进到同一版本，
   * 短路掉因 entries.updatedAt 变化触发的内容重拉 —— 避免保存/插入图片后整页闪烁回顶）。
   * 兼容旧返回 void。
   */
  onSaveContent?: (entryId: string, content: string) => Promise<{ updatedAt?: string } | void>;
  /**
   * 版本控制接口（私人/团队知识库可写场景注入）。提供时编辑器顶部显示「历史版本」按钮，
   * 可查看历史、预览、恢复。恢复后由 DocBrowser 直接更新本地 preview，不触发整页重拉。
   */
  versionApi?: VersionApi;
  /** 版本恢复成功后通知页面层同步 entries[].updatedAt（避免随后内容重拉） */
  onEntryContentRestored?: (entryId: string, updatedAt: string) => void;
  /**
   * 划词 AI 局部编辑（改写选区 / 为选区配图）。仅在可写场景（如私人知识库）开启；
   * 需同时提供 onSaveContent（写回走同一条 PUT content 路径，服务端自动重锚定行内评论）。
   */
  enableSelectionAi?: boolean;
  onCreateFolder?: (name: string, parentId?: string) => Promise<void>;
  onCreateDocument?: () => void;
  onCreateWriting?: () => void;
  onUploadFile?: () => void;
  /** 「添加」菜单项：从网页托管导入（提供时显示）。具体选择/导入流程由调用方实现。 */
  onImportFromHosting?: () => void;
  /** 「添加」菜单项：把短视频链接解析成知识库素材资产。 */
  onOpenVideoParser?: () => void;
  /**
   * 加载文档预览数据。
   * 返回包含文本内容 + 二进制文件 URL + MIME 类型的对象，
   * 由 DocBrowser 根据 fileTypeRegistry 的 preview 字段选择渲染方式。
   */
  loadContent: (entryId: string) => Promise<EntryPreview | null>;
  onSearch?: (keyword: string, searchContent: boolean, cursor?: string) => Promise<DocBrowserEntry[] | {
    items: DocBrowserEntry[]; total: number; nextCursor?: string | null;
  } | null>;
  /** 点击订阅条目右侧的状态徽标时触发，用于打开订阅详情面板 */
  onOpenSubscription?: (entryId: string) => void;
  /** 点击"生成字幕"时触发（仅 audio/video/image entries 显示） */
  onGenerateSubtitle?: (entryId: string) => void;
  /** 点击"转录"时触发（仅 audio/video entries 显示）：ASR 转录 + AI 摘要全链路。styleKey 指定整理方式（空 = 智能摘要） */
  onTranscribe?: (entryId: string, styleKey?: string) => void;
  /** 「添加」菜单项：录音转笔记入口（Notion 式录音流程）。调用方决定打开录音面板或音频文件选择。 */
  onUploadAudio?: () => void;
  /** 右下角加号双击快捷录音；与单击菜单里的当前库录音动作分开。 */
  onQuickRecord?: () => void;
  /** 音频结果区「换个整理方式」：对已完成转录的音频免重跑 ASR 重新整理摘要 */
  onRestyleTranscribe?: (entryId: string) => void;
  /**
   * 打开这条录音的独立结果页并开始播放。
   *
   * 阅读器是共享组件，三处宿主（私人知识库 / 分享只读 / 周报）各自的路由语义不同，
   * 所以它不认识路由——由知道路由的那个页面传进来。宿主不传就没有结果页可去，
   * 处理中那一屏自动退回「就地播放」，按钮文案跟着变。
   */
  onOpenRecordingResult?: (audioEntryId: string) => void;
  /** 当前选中音频最近一次转录失败的说明；有值时结果区如实写明原因并把按钮改成重试 */
  transcribeFailure?: FailedTranscriptionNotice | null;
  /** 当前条目那条在途转录 run；有值时结果区顶部显示三阶段进度而不是手动入口 */
  transcribeRun?: TranscribeStatusRun | null;
  /** 点击"再加工"时触发（仅 text entries 显示） */
  onReprocess?: (entryId: string) => void;
  /** 音频原文页的问答入口；可预置带时间引用约束的提问。 */
  onAskRecording?: (entryId: string) => void;
  /** 点击"分享"时触发（仅文档条目显示），分享单篇文档 */
  onShareEntry?: (entryId: string) => void;
  /** 指定后：当该 entry 被选中且内容加载完成时自动进入编辑态（新建文档免再点一次「编辑」） */
  autoEditEntryId?: string;
  /** autoEdit 已被消费的回调（清除一次性标记） */
  onAutoEditConsumed?: () => void;
  /** 点击"替换文件"时触发（仅文件条目显示）。原地替换内容，保留 Id/标签/主文档。 */
  onReplaceFile?: (entryId: string) => void;
  /** 正在再加工的源文档 → 进度(0-100)。提供时对应行显示"加工中 N%"chip。 */
  reprocessingMap?: Record<string, number>;
  /** 已被「单篇分享」的文档 id 集合。命中的行显示黄色"已分享"标识（点击可查看/复制链接）。 */
  sharedEntryIds?: Set<string>;
  emptyState?: React.ReactNode;
  loading?: boolean;
  /**
   * 内容区底部插槽：在文档正文渲染之后、还在可滚动内容区内挂载的 React 节点。
   * MVP 用于挂载 BacklinksPanel（反向链接面板）。
   * 不传则不渲染，对现有调用方无影响。
   */
  contentFooter?: (entryId: string) => React.ReactNode;
  /** 阅读区「更多」菜单顶部自定义插槽（移动端沉浸阅读时页面级信息/动作的收纳处，如 空间信息、分享）。 */
  readerMenuExtra?: ReactNode;
  /** 移动端沉浸阅读（标题接管顶栏 + 单行操作 + 满铺）。默认关闭——嵌入式消费方
   *（pm-agent 知识面板等，宿主自带头部 chrome）不受影响；仅全屏阅读页显式开启（Codex P2）。 */
  immersiveOnMobile?: boolean;
  /**
   * 启用双链编辑器自动补全：编辑模式下输入 [[ 或 @ 弹出本库文档候选。
   * 不传则编辑器无补全。仅 DocumentStorePage 的私人编辑场景传入。
   */
  autocompleteStoreId?: string;
  /** 目录排序模式，默认 'default'（置顶+folder+主文档+SortOrder+自然标题）。 */
  sortMode?: DocBrowserSortMode;
  /**
   * "显示更新时间"的默认值（仅在用户未显式切换过开关时生效）。
   * 默认 false（2026-07-31 用户反馈：「自从有了时间，可见区域就少很多」）——时间会挤掉
   * 标题的可见宽度，改为默认不显示、需要的人去「筛选」面板里打开。
   * 验收库这类以时间为主线的调用方可显式传 true。用户手动开/关后以其 sessionStorage 选择为准。
   */
  showUpdatedTimeDefault?: boolean;
  /**
   * 收进「筛选」面板的调用方控件（排序等纯筛选/排序类）。
   * 与 sidebarHeader 的区别：sidebarHeader 是常驻在搜索框上方的内容（分类 chip、列表标题、
   * 快速新建等**动作**），不能藏进筛选面板；sidebarFilters 才是点开筛选后一屏平铺的选项。
   */
  sidebarFilters?: ReactNode;
  /**
   * 当前选中条目的解析结果回传（含 searchResults 兜底）。
   * 调用方自己 `entries.find()` 会漏掉「只存在于后端搜索结果里的命中」（大库超过首页 200 条时常见），
   * 分享 / 下载的「当前这篇」锚点会因此静默回落到整库 —— 正是本次要防的暴露（Codex P1）。
   */
  onSelectedEntryChange?: (entry: DocBrowserEntry | undefined) => void;
  /**
   * 分享视图传入分享 token，用于私有库读取划词评论气泡（PR #685 Codex P1）。
   * 后端凭此 token 验证调用方确实通过有效分享访问，而非靠"存在分享链"放行。
   * 私人编辑场景（DocumentStorePage）不需要传，走 owner 身份读评论。
   */
  inlineCommentShareToken?: string;
  /**
   * 外观：
   * - 'inset'：默认，单容器无 gap（知识库 / 分享页，连续阅读体验）
   * - 'cards'：左右两个独立圆角卡片 + 12px gap（更新中心-周报，强分区视觉）
   */
  appearance?: 'inset' | 'cards';
  /**
   * 桌面「单行头部」形态：标题、元信息、文档动作合成阅读区唯一的一行，外层不再套圆角框。
   *
   * 传了它，调用方就不该再在外面摆页头 / 文档上下文条 / 状态条——那几条说的是同一件事。
   * 知识库曾经在正文前叠了五层横条（页头、上下文条、索引条、标题行、工具行），第一行正文
   * 在 900px 高的屏上要到 63% 处才出现。移动端不受影响（那边已有沉浸单行顶栏）。
   */
  unifiedHeader?: {
    /** 标题右侧的安静元信息（来源、索引状态…），宽度不够时先让它们收缩 */
    meta?: React.ReactNode;
    /** 行尾动作（分享、智能生成…）；没有选中文档时这一行仍在，只剩这些动作 */
    actions?: React.ReactNode;
  };
  /**
   * 自定义"新鲜"判定（控制条目右侧 NEW 徽章）。
   * 不传时走默认规则（lastChangedAt < 24h）。
   * 更新中心-周报传入「自上次查看以来 cutoff」规则。
   */
  isEntryFresh?: (entry: DocBrowserEntry) => boolean;
  /**
   * 左侧 sidebar 顶部自定义头部内容（搜索框上方）。
   * 用于显示「周报列表 · 按最近提交 · N 篇」这类列表标题 + 计数。
   * 不传则不渲染。
   */
  sidebarHeader?: React.ReactNode;
  /**
   * 列表标题默认显示模式：true=正文第一行(默认)，false=文件名/entry.title。
   * 结构化知识库（用户会主动重命名条目）应传 false，否则重命名被正文首行覆盖、看起来"不生效"。
   * 用户仍可用顶部「正文标题/文件名」开关切换。
   */
  defaultUseContentTitle?: boolean;
  /**
   * 可选：知识库分类清单（一等维度，区别于自由标签）。传入后右键菜单出现「分类」选择。
   * 仅 product-agent 等结构化知识库使用；其他调用方不传则无分类概念。
   */
  categories?: string[];
  /** 设置条目分类（category=null 清除）。需配合 categories 才在右键菜单出现。 */
  onSetEntryCategory?: (entryId: string, category: string | null) => void;
  /**
   * 用户自定义 tag 颜色映射（tagName → 调色板 key）。
   * 不传时回退到 sessionStorage（仅本 tab）；传入时持久化由调用方负责（onTagColorsChange）。
   */
  tagColors?: Record<string, TagColorKey>;
  onTagColorsChange?: (next: Record<string, TagColorKey>) => void;
};

// ── (new) 徽标判定：lastChangedAt 在 24 小时以内 ──
function isRecentlyChanged(iso?: string): boolean {
  if (!iso) return false;
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return false;
  return Date.now() - t < 24 * 60 * 60 * 1000;
}

// ── 时间分组桶：created-desc / updated-desc 模式下按时间给条目分组（今天/昨天/本周/本月/更早） ──
export function timeBucket(iso: string | undefined, now: number): { key: string; label: string } {
  if (!iso) return { key: 'none', label: '未知时间' };
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return { key: 'none', label: '未知时间' };
  const start = new Date(now); start.setHours(0, 0, 0, 0);
  const startMs = start.getTime();
  const day = 24 * 60 * 60 * 1000;
  if (t >= startMs) return { key: 'today', label: '今天' };
  if (t >= startMs - day) return { key: 'yesterday', label: '昨天' };
  if (t >= startMs - 7 * day) return { key: 'week', label: '本周' };
  if (t >= startMs - 30 * day) return { key: 'month', label: '本月' };
  return { key: 'earlier', label: '更早' };
}

// 列表渲染项（条目 / 时间分组头）
export type DocBrowserDisplayItem =
  | { kind: 'entry'; entry: DocBrowserEntry }
  | { kind: 'header'; bucketKey: string; label: string; count: number };

// 把根级条目构造为渲染项序列：groupByTime 时按时间桶插入分组头（文件夹不参与分组，遇文件夹重置桶边界）。
// 纯函数便于单测；传 now 固定"今天"基准。
export function buildDisplayItems(
  roots: DocBrowserEntry[],
  opts: { groupByTime: boolean; timeField: 'createdAt' | 'updatedAt'; now?: number },
): DocBrowserDisplayItem[] {
  if (!opts.groupByTime) return roots.map(e => ({ kind: 'entry', entry: e }));
  const now = opts.now ?? Date.now();
  const items: DocBrowserDisplayItem[] = [];
  let lastKey: string | null = null;
  let headerIdx = -1; // 当前连续段分组头在 items 中的下标，用于回填本段（非全库）条数
  for (const e of roots) {
    if (e.isFolder) { items.push({ kind: 'entry', entry: e }); lastKey = null; headerIdx = -1; continue; }
    const b = timeBucket(e[opts.timeField], now);
    if (b.key !== lastKey) {
      headerIdx = items.length;
      items.push({ kind: 'header', bucketKey: b.key, label: b.label, count: 0 });
      lastKey = b.key;
    }
    items.push({ kind: 'entry', entry: e });
    // 文件夹会重置桶边界（同一桶可能被拆成多段），count 只数本段、不数全库——
    // 否则被文件夹拆开的同名桶头都显示全库总数（Bugbot Medium「Time header count not sectional」）
    const h = items[headerIdx];
    if (h && h.kind === 'header') h.count += 1;
  }
  return items;
}

// ── 文件图标（所有类型映射通过 FILE_TYPE_REGISTRY 注册表） ──

function isAcceptanceEntry(entry: DocBrowserEntry): boolean {
  if (entry.isFolder) return false;
  const metadata = entry.metadata ?? {};
  if (metadata.kind === 'acceptance-report' || metadata.type === 'acceptance-report') return true;
  if (getVerdictConfig(metadata.verdict)) return true;
  return (entry.tags ?? []).some(tag => tag === '视觉验收' || tag === '验收报告');
}

function EntryIcon({ entry, isPrimary, isPinned, isOpen }: { entry: DocBrowserEntry; isPrimary: boolean; isPinned: boolean; isOpen?: boolean }) {
  if (entry.isFolder) {
    return isOpen
      ? <FolderOpen size={14} style={{ color: 'var(--semantic-warning-text)' }} />
      : <FolderClosed size={14} style={{ color: 'var(--semantic-warning-text)' }} />;
  }
  if (isAcceptanceEntry(entry)) {
    return (
      <ClipboardCheck size={14} style={{ color: 'rgba(45,212,191,0.95)' }} aria-label="验收报告">
        <title>验收报告</title>
      </ClipboardCheck>
    );
  }
  if (isPrimary) return <Star size={14} style={{ color: 'var(--semantic-warning-text)' }} />;
  if (isPinned) return <Pin size={14} style={{ color: 'var(--selection-text)' }} />;
  // GitHub 目录订阅：沿用下面订阅源同一套「用图标颜色表达同步状态」的约定。
  // 之前这里恒为紫色，后台同步失败在文件树里完全看不出来（验收 P2）。
  if (entry.sourceType === GITHUB_DIRECTORY_SOURCE) {
    const ghTone = subscriptionSyncTone(entry);
    const ghColor = ghTone === 'error' ? 'rgba(248,113,113,0.95)'
      : ghTone === 'paused' ? 'var(--semantic-warning-text)'
      : ghTone === 'syncing' ? 'rgba(96,165,250,0.95)'
      : 'rgba(130,80,223,0.7)';
    const ghLabel = githubDirectoryStatusLabel(ghTone);
    return (
      <Github size={14} style={{ color: ghColor }} aria-label={ghLabel}>
        <title>{ghLabel}</title>
      </Github>
    );
  }
  // 订阅源：用 Rss 图标本身的颜色表达同步状态（替代此前会独占一行徽章行的状态小圆点）。
  // 健康=中性灰（不啰嗦），出错=红，暂停=琥珀，同步中=蓝；让异常状态在文档树里直接可见。
  if (entry.sourceType === 'subscription') {
    const color = entry.syncStatus === 'error' ? 'rgba(248,113,113,0.95)'
      : entry.isPaused ? 'var(--semantic-warning-text)'
      : entry.syncStatus === 'syncing' ? 'rgba(96,165,250,0.95)'
      : 'var(--text-muted)';
    const title = entry.syncStatus === 'error' ? '订阅同步出错'
      : entry.isPaused ? '订阅已暂停'
      : entry.syncStatus === 'syncing' ? '订阅同步中'
      : '订阅源';
    return <Rss size={14} style={{ color }} aria-label={title}><title>{title}</title></Rss>;
  }

  // 通过注册表按文件名/MIME 类型查找对应图标
  const cfg = getFileTypeConfig(entry.title, entry.contentType);
  const Icon = cfg.icon;
  return <Icon size={14} style={{ color: cfg.color }} />;
}

// ── 获取文档显示标题 ──
function getDisplayTitle(entry: DocBrowserEntry, useContentTitle: boolean, contentFirstLines: Map<string, string>): string {
  if (entry.isFolder) return entry.title;
  if (!useContentTitle) return entry.title;
  const firstLine = contentFirstLines.get(entry.id);
  if (firstLine) return firstLine;
  return entry.title;
}

// ── 判断 entry 可以发起的 Agent 操作 ──
function canGenerateSubtitle(entry: DocBrowserEntry): boolean {
  if (entry.isFolder) return false;
  const ct = (entry.contentType ?? '').toLowerCase();
  return ct.startsWith('audio/') || ct.startsWith('video/') || ct.startsWith('image/');
}

function canTranscribe(entry: DocBrowserEntry): boolean {
  if (entry.isFolder) return false;
  const ct = (entry.contentType ?? '').toLowerCase();
  return ct.startsWith('audio/') || ct.startsWith('video/');
}

/**
 * 体积读成人话。拿不到（旧条目没记体积、或就是 0）时返回 null，
 * 界面据此**整段不显示**，而不是印一个「0 B」出来充数。
 */
function formatFileSizeLabel(bytes?: number): string | null {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(kb < 10 ? 1 : 0)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(mb < 10 ? 1 : 0)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

function canReprocess(entry: DocBrowserEntry): boolean {
  if (entry.isFolder) return false;
  // Reference 类条目（如"转存自网页托管"）只在 metadata 里存了 sourceUrl，
  // 本地既无 documentId 也无 attachmentId，后端 ContentReprocessProcessor
  // 在读 sourceContent 时拿不到正文会抛 "源文档无正文可供再加工"。
  // 既然必失败，直接在 UI 隐藏入口，避免误触 + 浪费一次 Run。
  if ((entry.sourceType ?? '') === 'reference' && entry.metadata?.sourceUrl) return false;
  const ct = (entry.contentType ?? '').toLowerCase();
  // 文字类（markdown / 字幕 / 纯文本 / JSON / YAML 等）才能再加工
  return ct.startsWith('text/') || ct.includes('markdown') || ct === '';
}

function formatMetaTime(iso?: string): string {
  if (!iso) return '未知时间';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '未知时间';
  return date.toLocaleString('zh-CN', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// ── 右键/⋯ 菜单 ──
function ContextMenu({
  x, y, entry, isPrimary, isPinned,
  onSetPrimary, onTogglePin, onDelete, onEditTags, onRename,
  onGenerateSubtitle, onTranscribe, onReprocess, onShareEntry, onReplaceFile,
  categories, onSetCategory,
  onClose,
}: {
  x: number;
  y: number;
  entry: DocBrowserEntry;
  isPrimary: boolean;
  isPinned: boolean;
  onSetPrimary?: (entryId: string) => void;
  onTogglePin?: (entryId: string, pin: boolean) => void;
  onDelete?: (entryId: string) => void;
  onEditTags?: (entry: DocBrowserEntry) => void;
  onRename?: (entry: DocBrowserEntry) => void;
  onGenerateSubtitle?: (entryId: string) => void;
  onTranscribe?: (entryId: string) => void;
  onReprocess?: (entryId: string) => void;
  onShareEntry?: (entryId: string) => void;
  onReplaceFile?: (entryId: string) => void;
  categories?: string[];
  onSetCategory?: (entryId: string, category: string | null) => void;
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handleClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) onClose();
    };
    document.addEventListener('mousedown', handleClick);
    return () => document.removeEventListener('mousedown', handleClick);
  }, [onClose]);

  const showSubtitle = canGenerateSubtitle(entry) && !!onGenerateSubtitle;
  const showTranscribe = canTranscribe(entry) && !!onTranscribe;
  const showReprocess = canReprocess(entry) && !!onReprocess;
  const showShare = !entry.isFolder && !!onShareEntry;

  // 只读项（即使所有写回调都为空也始终可用）：
  // - 在新窗口打开（只有非文件夹有效）
  // - 复制条目链接（带 ?entry=ID 高亮）
  // 这两条在 share readonly 模式下也保证菜单有内容,不再是空壳。
  const showOpenInNewWindow = !entry.isFolder;
  const showCopyEntryLink = !entry.isFolder;

  // createPortal 挂 body + z-[10000]：合规 frontend-modal 规则;
  // 旧版 z-50 会被 modal/drawer (z-[100]~z-[10000]) 盖住;且祖先 overflow:hidden 会裁剪。
  const menu = (
    <div ref={menuRef} className="surface-popover fixed z-[10000] min-w-[170px] rounded-[10px] py-1" style={{ left: x, top: y }}>
      {showOpenInNewWindow && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => {
            // 当前页 URL 上换 ?entry={id}，方便对方/自己分享/记忆条目锚点
            const u = new URL(window.location.href);
            u.searchParams.set('entry', entry.id);
            window.open(u.toString(), '_blank', 'noopener');
            onClose();
          }}>
          <ExternalLink size={12} />
          在新窗口打开
        </button>
      )}
      {showCopyEntryLink && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => {
            const u = new URL(window.location.href);
            u.searchParams.set('entry', entry.id);
            navigator.clipboard.writeText(u.toString()).catch(() => {});
            onClose();
          }}>
          <Copy size={12} />
          复制条目链接
        </button>
      )}
      {(showOpenInNewWindow || showCopyEntryLink) && (showSubtitle || showTranscribe || showReprocess || showShare || onRename || onTogglePin || onEditTags || onSetPrimary || onReplaceFile || onDelete) && (
        <div className="my-1 border-t border-token-subtle" />
      )}
      {showTranscribe && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-accent transition-colors hover-bg-soft"
          onClick={() => { onTranscribe!(entry.id); onClose(); }}>
          <AudioLines size={12} />
          转录并生成摘要
        </button>
      )}
      {showSubtitle && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-accent transition-colors hover-bg-soft"
          onClick={() => { onGenerateSubtitle!(entry.id); onClose(); }}>
          <Sparkles size={12} />
          生成字幕
        </button>
      )}
      {showReprocess && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-accent transition-colors hover-bg-soft"
          onClick={() => { onReprocess!(entry.id); onClose(); }}>
          <Wand2 size={12} />
          智能体
        </button>
      )}
      {showShare && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-accent transition-colors hover-bg-soft"
          onClick={() => { onShareEntry!(entry.id); onClose(); }}>
          <Share2 size={12} />
          分享
        </button>
      )}
      {(showSubtitle || showReprocess || showShare) && (
        <div className="my-1 border-t border-token-subtle" />
      )}
      {onRename && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => { onRename(entry); onClose(); }}>
          <Pencil size={12} />
          重命名
        </button>
      )}
      {!entry.isFolder && onSetCategory && categories && categories.length > 0 && (
        <div className="px-3 py-1.5">
          <div className="text-[11px] text-token-muted mb-1">分类</div>
          <div className="flex flex-wrap gap-1">
            <button
              onClick={() => { onSetCategory(entry.id, null); onClose(); }}
              className={`px-1.5 py-0.5 rounded text-[11px] border ${!entry.category ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' : 'text-token-secondary border-token-subtle hover-bg-soft'}`}>
              无分类
            </button>
            {categories.map((c) => (
              <button
                key={c}
                onClick={() => { onSetCategory(entry.id, c); onClose(); }}
                className={`px-1.5 py-0.5 rounded text-[11px] border ${entry.category === c ? 'bg-cyan-500/15 text-cyan-300 border-cyan-500/30' : 'text-token-secondary border-token-subtle hover-bg-soft'}`}>
                {c}
              </button>
            ))}
          </div>
        </div>
      )}
      {!entry.isFolder && onTogglePin && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => { onTogglePin(entry.id, !isPinned); onClose(); }}>
          {isPinned ? <PinOff size={12} /> : <Pin size={12} />}
          {isPinned ? '取消置顶' : '置顶文档'}
        </button>
      )}
      {!entry.isFolder && onEditTags && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => { onEditTags(entry); onClose(); }}>
          <Tags size={12} />
          打标签
        </button>
      )}
      {!entry.isFolder && onSetPrimary && !isPrimary && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => { onSetPrimary(entry.id); onClose(); }}>
          <Star size={12} />
          设为主文档
        </button>
      )}
      {!entry.isFolder
        && entry.sourceType !== 'subscription'
        && entry.sourceType !== 'github_directory'
        && onReplaceFile && (
        <button
          className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-secondary transition-colors hover-bg-soft"
          onClick={() => { onReplaceFile(entry.id); onClose(); }}>
          <Replace size={12} />
          替换文件
        </button>
      )}
      {onDelete && (
        <>
          <div className="my-1 border-t border-token-subtle" />
          <button
            className="flex w-full cursor-pointer items-center gap-2 px-3 py-1.5 text-left text-[12px] text-token-error transition-colors hover-bg-soft"
            onClick={() => { onDelete(entry.id); onClose(); }}>
            <Trash2 size={12} />
            删除
          </button>
        </>
      )}
    </div>
  );

  // createPortal 到 document.body,避免被祖先 overflow:hidden 裁剪 / 被低 z-index 容器盖住
  return createPortal(menu, document.body);
}

function EntryTagEditor({
  entry,
  onClose,
  onSave,
}: {
  entry: DocBrowserEntry;
  onClose: () => void;
  onSave: (tags: string[]) => Promise<void>;
}) {
  const [tags, setTags] = useState<string[]>(entry.tags ?? []);
  const [tagInput, setTagInput] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const addTag = useCallback((raw: string) => {
    const trimmed = raw.trim().replace(/^#/, '');
    if (!trimmed) return;
    if (trimmed.length > 20) { setError('单个标签最多 20 个字'); return; }
    if (tags.includes(trimmed)) { setTagInput(''); return; }
    if (tags.length >= 10) { setError('最多 10 个标签'); return; }
    setError('');
    setTags(prev => [...prev, trimmed]);
    setTagInput('');
  }, [tags]);

  const removeTag = useCallback((target: string) => {
    setTags(prev => prev.filter(tag => tag !== target));
    setError('');
  }, []);

  const handleTagKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter' || e.key === ',' || e.key === '，') {
      e.preventDefault();
      addTag(tagInput);
    } else if (e.key === 'Backspace' && !tagInput && tags.length > 0) {
      removeTag(tags[tags.length - 1]);
    }
  }, [addTag, removeTag, tagInput, tags]);

  const handleSave = useCallback(async () => {
    const pending = tagInput.trim().replace(/^#/, '');
    if (pending.length > 20) { setError('单个标签最多 20 个字'); return; }
    const finalTags = pending && !tags.includes(pending) ? [...tags, pending] : tags;
    if (finalTags.length > 10) { setError('最多 10 个标签'); return; }
    setSaving(true);
    setError('');
    try {
      await onSave(finalTags);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }, [onClose, onSave, tagInput, tags]);

  return (
    <div className="surface-backdrop fixed inset-0 z-[60] flex items-center justify-center"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="surface-popover w-[440px] max-w-[92vw] rounded-[16px] p-6">
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="surface-action-accent flex h-8 w-8 items-center justify-center rounded-[10px]">
              <Tags size={14} />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold text-token-primary">
                文档标签
              </div>
              <div className="truncate text-[11px] text-token-muted">
                {entry.title}
              </div>
            </div>
          </div>
          <button onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-[8px] text-token-muted transition-colors duration-200 hover-bg-soft">
            <X size={15} />
          </button>
        </div>

        <div className="mb-4">
          <label className="mb-1.5 block text-[12px] text-token-muted">
            标签 <span className="text-[10px] text-token-muted">（回车或逗号分隔，最多 10 个；点击标签可换颜色）</span>
          </label>
          <div
            className="prd-field flex min-h-9 flex-wrap items-center gap-1.5 rounded-[10px] px-2 py-1.5">
            {tags.map(tag => (
              <TagPickerChip key={tag} tag={tag} onRemove={() => removeTag(tag)} />
            ))}
            <input
              autoFocus
              value={tagInput}
              onChange={e => setTagInput(e.target.value)}
              onKeyDown={handleTagKeyDown}
              placeholder={tags.length === 0 ? '如：架构、需求、API' : ''}
              className="h-6 min-w-[80px] flex-1 bg-transparent text-[12px] text-token-primary outline-none"
            />
          </div>
        </div>

        {error && <p className="mb-3 text-[12px] text-token-error">{error}</p>}

        <div className="flex justify-end gap-2">
          <button
            onClick={onClose}
            className="surface-action h-8 cursor-pointer rounded-[8px] px-3 text-[12px] font-semibold">
            取消
          </button>
          <button
            onClick={handleSave}
            disabled={saving}
            className="surface-action-accent h-8 cursor-pointer rounded-[8px] px-3 text-[12px] font-semibold disabled:opacity-60">
            {saving ? '保存中…' : '保存'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 重命名条目对话框 ──

function EntryRenameDialog({
  entry,
  onClose,
  onSave,
}: {
  entry: DocBrowserEntry;
  onClose: () => void;
  onSave: (newTitle: string) => Promise<void>;
}) {
  const [title, setTitle] = useState(entry.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    // 打开后聚焦并选中整个标题，方便直接覆盖输入
    const t = window.setTimeout(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    }, 50);
    return () => window.clearTimeout(t);
  }, []);

  const handleSave = useCallback(async () => {
    const trimmed = title.trim();
    if (!trimmed) { setError('标题不能为空'); return; }
    if (trimmed === entry.title) { onClose(); return; }
    if (trimmed.length > 200) { setError('标题不超过 200 字'); return; }
    setSaving(true);
    setError('');
    try {
      await onSave(trimmed);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : '保存失败');
    } finally {
      setSaving(false);
    }
  }, [entry.title, onClose, onSave, title]);

  const handleKeyDown = useCallback((e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      void handleSave();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      onClose();
    }
  }, [handleSave, onClose]);

  return (
    <div className="surface-backdrop fixed inset-0 z-[60] flex items-center justify-center"
      onClick={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div className="surface-popover w-[440px] max-w-[92vw] rounded-[16px] p-6">
        <div className="flex items-center justify-between mb-5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="surface-action-accent flex h-8 w-8 items-center justify-center rounded-[10px]">
              <Pencil size={14} />
            </div>
            <div className="min-w-0">
              <div className="truncate text-[15px] font-semibold text-token-primary">重命名</div>
              <div className="truncate text-[11px] text-token-muted">{entry.title}</div>
            </div>
          </div>
          <button onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-[8px] text-token-muted transition-colors duration-200 hover-bg-soft">
            <X size={15} />
          </button>
        </div>

        <div className="mb-4">
          <label className="mb-1.5 block text-[12px] text-token-muted">新标题</label>
          <div className="prd-field flex items-center rounded-[10px] px-3 py-1.5">
            <input
              ref={inputRef}
              type="text"
              value={title}
              onChange={(e) => { setTitle(e.target.value); if (error) setError(''); }}
              onKeyDown={handleKeyDown}
              maxLength={200}
              placeholder="输入新标题"
              className="h-6 w-full bg-transparent text-[13px] text-token-primary outline-none"
            />
          </div>
          {error && <p className="mt-1.5 text-[11px]" style={{ color: '#ef4444' }}>{error}</p>}
        </div>

        <div className="flex items-center justify-end gap-2">
          <button onClick={onClose}
            className="h-8 px-4 rounded-[8px] text-[12px] text-token-secondary transition-colors duration-200 hover-bg-soft">
            取消
          </button>
          <button
            onClick={handleSave}
            disabled={saving || !title.trim()}
            className="h-8 px-4 rounded-[8px] text-[12px] font-medium surface-action-primary inline-flex items-center gap-1.5 disabled:opacity-50">
            {saving ? <MapSpinner size={12} /> : <Save size={12} />}
            保存
          </button>
        </div>
      </div>
    </div>
  );
}

// ── 树节点递归组件 ──

function TreeNode({
  entry,
  childrenMap,
  revealPath,
  depth,
  selectedEntryId,
  returnEntryId,
  primaryEntryId,
  pinnedEntryIds,
  folderPrimaryMap,
  expandedFolders,
  useContentTitle,
  showUpdatedTime,
  timeField,
  contentFirstLines,
  contentMatchIds,
  reprocessingMap,
  sharedEntryIds,
  onToggleFolder,
  onSelectEntry,
  onContextMenu,
  onRequestRename,
  inlineRenameId,
  onInlineRenameSubmit,
  onInlineRenameCancel,
  onShareEntry,
  onMoveEntry,
  onReorderDrop,
  onOpenSubscription,
  isEntryFresh,
  onToggleTag,
  activeTags,
  tagMax,
  selectedIds,
  onToggleSelect,
  selectionActive,
}: {
  entry: DocBrowserEntry;
  childrenMap: Map<string, DocBrowserEntry[]>;
  revealPath: ReadonlySet<string>;
  depth: number;
  selectedEntryId?: string;
  /** 从正文退回列表后保留的来源行，只做浅色定位，不代表仍处于选中态。 */
  returnEntryId?: string;
  isEntryFresh?: (entry: DocBrowserEntry) => boolean;
  primaryEntryId?: string;
  pinnedEntryIds: Set<string>;
  folderPrimaryMap: Map<string, string>;
  expandedFolders: Set<string>;
  useContentTitle: boolean;
  showUpdatedTime: boolean;
  timeField: 'createdAt' | 'updatedAt';
  contentFirstLines: Map<string, string>;
  contentMatchIds: Set<string>;
  reprocessingMap?: Record<string, number>;
  sharedEntryIds?: Set<string>;
  onToggleFolder: (id: string) => void;
  onSelectEntry: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, entry: DocBrowserEntry) => void;
  /** 双击文件名触发重命名（不传则双击无操作） */
  onRequestRename?: (entry: DocBrowserEntry) => void;
  /** 行内重命名中的条目 id（双击触发，原地 input 改名，不弹框） */
  inlineRenameId?: string | null;
  onInlineRenameSubmit?: (entryId: string, title: string) => Promise<void>;
  onInlineRenameCancel?: () => void;
  onShareEntry?: (entryId: string) => void;
  onMoveEntry?: (entryId: string, targetFolderId: string | null) => void;
  /** 书籍顺序模式下的拖拽换位：把 draggedId 放到本行 before/after。不传则文档行不是排序放置目标 */
  onReorderDrop?: (draggedId: string, targetId: string, position: 'before' | 'after') => void;
  onOpenSubscription?: (entryId: string) => void;
  onToggleTag?: (tag: string) => void;
  activeTags?: Set<string>;
  tagMax?: number;
  selectedIds?: Set<string>;
  onToggleSelect?: (id: string) => void;
  selectionActive?: boolean;
}) {
  const isFolder = entry.isFolder;
  const isOpen = expandedFolders.has(entry.id);
  const isSelected = entry.id === selectedEntryId;
  const isReturnContext = !isSelected && entry.id === returnEntryId;
  const isPrimary = entry.id === primaryEntryId || (entry.parentId ? folderPrimaryMap.get(entry.parentId) === entry.id : false);
  const isPinned = pinnedEntryIds.has(entry.id);
  const children = childrenMap.get(entry.id) ?? [];
  const displayTitle = getDisplayTitle(entry, useContentTitle, contentFirstLines);
  const reprocessing = !isFolder ? reprocessingMap?.[entry.id] : undefined;
  const isChecked = !isFolder && (selectedIds?.has(entry.id) ?? false);
  const isShared = !isFolder && (sharedEntryIds?.has(entry.id) ?? false);
  const reserveSelectSpace = isChecked || !!selectionActive;
  const [dragOver, setDragOver] = useState(false);
  // 排序放置提示：拖到本行上半 = 插到前面（顶部指示线），下半 = 插到后面（底部指示线）
  const [reorderHint, setReorderHint] = useState<'before' | 'after' | null>(null);

  // 是否需要渲染右上角徽章行
  const verdictForRow = !isFolder ? getVerdictConfig(entry.metadata?.verdict) : null;
  const isFreshForRow = !isFolder && (isEntryFresh ? isEntryFresh(entry) : isRecentlyChanged(entry.lastChangedAt));
  const isContentMatch = !isFolder && contentMatchIds.has(entry.id);
  const hasTags = !isFolder && (entry.tags?.length ?? 0) > 0;
  const hasBadgeRow =
    !isFolder && (
      isShared || reprocessing !== undefined || !!verdictForRow ||
      hasTags || isContentMatch ||
      isPrimary
    );


  return (
    <>
      <button
        data-entry-id={entry.id}
        onClick={() => {
          if (isFolder) onToggleFolder(entry.id);
          else onSelectEntry(entry.id);
        }}
        onContextMenu={(e) => {
          e.preventDefault();
          onContextMenu(e, entry);
        }}
        onDoubleClick={() => {
          // 双击文件名重命名（文件夹双击仍是展开/收起，不抢交互）
          if (!isFolder && onRequestRename) onRequestRename(entry);
        }}
        draggable={!isFolder || !!onReorderDrop}
        onDragStart={(e) => {
          if (isFolder && !onReorderDrop) return;
          e.dataTransfer.setData('text/plain', entry.id);
          // 文件夹拖拽打类型标记：dragover 阶段读不到 data，只能靠 types 区分「拖的是文件夹」
          if (isFolder) e.dataTransfer.setData('application/x-kb-folder', '1');
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => {
          const folderDrag = e.dataTransfer.types.includes('application/x-kb-folder');
          if (isFolder) {
            if (folderDrag) {
              // 文件夹拖到文件夹上：上/下半区 = 章节换位（拖拽不做嵌套，嵌套心智留给「拖文档进文件夹」）
              if (!onReorderDrop) return;
              e.preventDefault();
              e.dataTransfer.dropEffect = 'move';
              const rect = e.currentTarget.getBoundingClientRect();
              setReorderHint(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
              return;
            }
            e.preventDefault();
            e.dataTransfer.dropEffect = 'move';
            setDragOver(true);
            return;
          }
          // 书籍顺序下文档行也是放置目标：上半行插前、下半行插后（文件夹不插进文档行之间）
          if (!onReorderDrop || folderDrag) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          const rect = e.currentTarget.getBoundingClientRect();
          setReorderHint(e.clientY < rect.top + rect.height / 2 ? 'before' : 'after');
        }}
        onDragLeave={() => { setDragOver(false); setReorderHint(null); }}
        onDrop={(e) => {
          const draggedId = e.dataTransfer.getData('text/plain');
          const folderDrag = e.dataTransfer.types.includes('application/x-kb-folder');
          if (isFolder) {
            e.preventDefault();
            if (folderDrag) {
              const position = reorderHint ?? 'after';
              setReorderHint(null);
              if (onReorderDrop && draggedId && draggedId !== entry.id) onReorderDrop(draggedId, entry.id, position);
              return;
            }
            setDragOver(false);
            if (draggedId && draggedId !== entry.id && onMoveEntry) {
              onMoveEntry(draggedId, entry.id);
            }
            return;
          }
          if (!onReorderDrop || folderDrag) return;
          e.preventDefault();
          const position = reorderHint ?? 'after';
          setReorderHint(null);
          if (draggedId && draggedId !== entry.id) onReorderDrop(draggedId, entry.id, position);
        }}
        className={`relative flex flex-col justify-center text-left cursor-pointer transition-all duration-150 group ${isFolder ? 'py-[7px] hover-bg-soft' : 'gap-1 py-[8px] hover-bg-soft'}`}
        style={{
          // 整块圆角高亮：左右留 6px 内缩，hover/选中不贴边。
          // 宽度扣掉左右 12px 外边距，避免 w-full(100%)+margin 超出容器、撑出横向滚动条。
          width: 'calc(100% - 12px)',
          paddingLeft: `${10 + depth * 14}px`,
          paddingRight: '10px',
          marginLeft: '6px',
          marginRight: '6px',
          // 非文件夹条目固定 minHeight，避免「有 badges 的两层 vs 无 badges 的单行」导致列表高度跳变
          minHeight: isFolder ? undefined : 44,
          // 仅在拖拽/选中时显式给背景，未高亮时留空让 hover-bg-soft 类的 :hover 生效
          background: dragOver
            ? 'var(--accent-soft, rgba(99,102,241,0.14))'
            : (isSelected && !isFolder
                ? 'var(--selection-bg)'
                : isReturnContext && !isFolder
                  ? 'rgba(99,102,241,0.08)'
                  : undefined),
          outline: dragOver ? '1px dashed var(--accent-primary, var(--accent-gold))' : 'none',
          // 排序放置指示线：目标行顶/底一条 2px 主题色插入线（Notion/语雀式拖拽换位反馈）
          boxShadow: reorderHint === 'before'
            ? 'inset 0 2px 0 0 var(--accent-primary, #818cf8)'
            : reorderHint === 'after'
              ? 'inset 0 -2px 0 0 var(--accent-primary, #818cf8)'
              : (isSelected && !isFolder
                  ? 'inset 0 0 0 1px var(--selection-border)'
                  : isReturnContext && !isFolder
                    ? 'inset 0 0 0 1px rgba(99,102,241,0.22)'
                    : undefined),
          // 文件夹「章节分组」标题：上方单条细分隔线 + 克制留白，更接近文档站目录观感
          ...(isFolder
            ? {
                marginTop: depth === 0 ? '8px' : '4px',
                borderTop: '1px solid var(--border-faint)',
                borderRadius: 0,
              }
            : {
                borderRadius: '9px',
                // 条目之间一条淡分隔线（内缩对齐圆角块），让两行布局下相邻条目不糊在一起
                borderBottom: '1px solid var(--border-faint)',
              }),
        }}
        title={isFolder ? '点击展开/折叠（可拖拽文件到此）' : isPrimary ? '主文档' : '右键打开菜单'}
      >
        {/* 第一行：图标 + 标题独占整行（标题增强：更亮更粗略放大），徽章移到第二行，避免挤占标题宽度 */}
        <div className="flex items-center gap-2 w-full min-w-0">
          {/* 图标位 = 勾选框位：hover（或已勾选）时勾选框顶掉文件图标，二者共用同一个 15px 槽。
              2026-07-31 用户反馈「行首出现一个黑方块」：旧实现是把不透明近黑的勾选框 absolute
              盖在图标上、再加一圈近黑 ring，暗色下就成了一块挖空似的黑疙瘩，还把图标糊住。
              改成同槽互斥后既没有黑块，也不产生布局跳动（槽宽恒定）。 */}
          <span className="relative flex-shrink-0 inline-flex items-center justify-center" style={{ width: 15, height: 15 }}>
            <span
              className={`inline-flex items-center justify-center transition-opacity ${!isFolder && onToggleSelect && !reserveSelectSpace ? (isChecked ? 'opacity-0' : 'group-hover:opacity-0') : ''}`}
              style={{ width: 14, height: 14 }}
            >
              <EntryIcon entry={entry} isPrimary={isPrimary} isPinned={isPinned} isOpen={isOpen} />
            </span>
            {!isFolder && onToggleSelect && (
              <span
                role="checkbox"
                aria-checked={isChecked}
                onClick={(e) => { e.stopPropagation(); onToggleSelect(entry.id); }}
                className={`absolute inset-0 inline-flex items-center justify-center cursor-pointer transition-opacity ${reserveSelectSpace || isChecked ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'}`}
                style={{
                  borderRadius: 4,
                  border: `1.5px solid ${isChecked ? 'var(--accent-primary, #818cf8)' : 'var(--border-strong)'}`,
                  background: isChecked ? 'var(--accent-primary, #818cf8)' : 'var(--selection-checkbox-bg)',
                }}
                title={isChecked ? '取消选择' : '选择（批量操作）'}
              >
                {isChecked && <Check size={10} style={{ color: '#fff' }} />}
              </span>
            )}
          </span>

          {/* 非文件夹标题不再 flex-1 撑满：取自然宽度，让 NEW 紧贴标题末尾（时间靠 ml-auto 顶右）。
              双击进入行内重命名（原地 input，Enter 保存 / Esc 取消，不弹框） */}
          {!isFolder && inlineRenameId === entry.id ? (
            <input
              autoFocus
              defaultValue={entry.title}
              className="flex-1 min-w-0 text-[13px] rounded-[6px] px-1.5 py-0.5 outline-none"
              style={{ background: 'var(--bg-input)', border: '1px solid var(--accent-primary, #818cf8)', color: 'var(--text-primary)' }}
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  const v = (e.target as HTMLInputElement).value.trim();
                  if (v && v !== entry.title) void onInlineRenameSubmit?.(entry.id, v);
                  else onInlineRenameCancel?.();
                } else if (e.key === 'Escape') onInlineRenameCancel?.();
              }}
              onBlur={(e) => {
                const v = e.target.value.trim();
                if (v && v !== entry.title) void onInlineRenameSubmit?.(entry.id, v);
                else onInlineRenameCancel?.();
              }}
            />
          ) : (
          <span className={`${isFolder ? 'flex-1 ' : ''}truncate min-w-0`}
            style={{
              color: isFolder ? 'var(--text-muted)' : (isSelected ? 'var(--selection-text)' : 'var(--text-primary)'),
              fontWeight: isFolder ? 600 : (isSelected ? 700 : 600),
              fontSize: isFolder ? '10.5px' : '13px',
              letterSpacing: isFolder ? '0.06em' : '-0.01em',
              textTransform: isFolder ? 'uppercase' : 'none',
            }}>
            {displayTitle}
          </span>
          )}

          {/* NEW 与标题同行、贴标题末尾：标题过长截断时与标题一起省略，并与右侧时间归为"近期"信号 */}
          {isFreshForRow && (
            <span
              className="text-[9px] px-1.5 rounded-full flex-shrink-0 font-bold"
              style={{ height: 15, lineHeight: '15px', background: 'rgba(34,197,94,0.12)', letterSpacing: '0.3px' }}
              title={`最近更新: ${entry.lastChangedAt ? new Date(entry.lastChangedAt).toLocaleString('zh-CN') : ''}`}
            >
              <ShinyText text="NEW" speed={2.4} color="rgba(74,222,128,0.95)" shineColor="rgba(255,255,255,0.95)" spread={120} />
            </span>
          )}

          {/* 文件夹的计数 + 折叠箭头（第一行右侧） */}
          {isFolder && (
            <span className="flex items-center gap-1.5 flex-shrink-0">
              <span className="text-[10px] tabular-nums" style={{ color: 'var(--text-muted)', opacity: 0.7 }}>
                {children.length}
              </span>
              {isOpen
                ? <ChevronDown size={13} style={{ color: 'var(--text-muted)' }} />
                : <ChevronRight size={13} style={{ color: 'var(--text-muted)' }} />}
            </span>
          )}

          {/* 无徽章行时：时间紧贴标题右侧，避免出现空旷的第二行 */}
          {!isFolder && !hasBadgeRow && showUpdatedTime && entry[timeField] && (
            <span className="flex-shrink-0 ml-auto" style={{ paddingLeft: '6px', opacity: 0.6 }}>
              <RelativeTime
                value={entry[timeField]!}
                refreshIntervalMs={0}
                mode="compact"
                className="text-[9.5px] tabular-nums text-token-muted"
                title={`${timeField === 'createdAt' ? '创建于' : '最后更新'}：${new Date(entry[timeField]!).toLocaleString('zh-CN')}${timeField === 'updatedAt' && entry.updatedByName ? ` · ${entry.updatedByName}` : ''}`}
              />
            </span>
          )}
        </div>

        {/* 第二行：徽章（左对齐，tag 按名字排序）+ 时间（右对齐）。仅非文件夹且有徽章时渲染，缩进对齐标题下方 */}
        {hasBadgeRow && (
        <div className="flex items-center gap-1.5 w-full" style={{ paddingLeft: '22px' }}>
        {/* 已分享：icon-only 节省宽度，hover/点击复用原行为 */}
        {isShared && (
          <span
            onClick={onShareEntry ? (e) => { e.stopPropagation(); onShareEntry(entry.id); } : undefined}
            className="flex-shrink-0 cursor-pointer"
            style={{ color: 'var(--semantic-warning-text)' }}
            title="已分享 · 点击查看或复制链接"
          >
            <Share2 size={11} />
          </span>
        )}

        {/* 再加工进行中：保留文字让用户看进度 */}
        {!isFolder && reprocessing !== undefined && (
          <span
            className="inline-flex items-center gap-1 text-[9px] px-1.5 rounded-full flex-shrink-0 font-semibold tabular-nums"
            style={{
              height: 15,
              lineHeight: '15px',
              background: 'rgba(59,130,246,0.12)',
              color: 'var(--accent-fg-blue)',
            }}
            title="智能体处理中"
          >
            <MapSpinner size={9} />
            {Math.round(reprocessing)}%
          </span>
        )}

        {/* 验收结论：保留小药丸（"通过 L1" 是关键扫读信号） */}
        {!isFolder && (() => {
          const vc = getVerdictConfig(entry.metadata?.verdict);
          if (!vc) return null;
          const tier = entry.metadata?.tier;
          return (
            <span
              className="text-[9px] px-1.5 rounded-full flex-shrink-0 font-bold tabular-nums"
              style={{ height: 15, lineHeight: '15px', background: vc.background, color: vc.color, border: vc.border }}
              title={`验收结论：${vc.label}${tier ? ` · 档位 ${tier}` : ''}`}
            >
              {vc.label}{tier ? ` ${tier}` : ''}
            </span>
          );
        })()}

        {/* tag：每个 tag 一个小药丸，颜色走 tagPalette + 用户覆盖；点击按该标签筛选 */}
        {!isFolder && (entry.tags?.length ?? 0) > 0 && (
          <TagRowChips tags={entry.tags!} onToggleTag={onToggleTag} activeTags={activeTags} max={tagMax} />
        )}

        {/* 内容命中标记 */}
        {!isFolder && contentMatchIds.has(entry.id) && (
          <span
            className="text-[9px] px-1.5 rounded-full flex-shrink-0"
            style={{
              height: 15,
              lineHeight: '15px',
              background: 'var(--bg-tertiary)',
              color: 'var(--text-muted)',
              letterSpacing: '0.2px',
            }}
            title="该文件因正文内容命中而被搜出（标题未含关键词）"
          >
            内容包含
          </span>
        )}

        {/* README 保留为文字徽章；置顶状态已由行首 Pin 图标表达，避免重复。 */}
        {!isFolder && isPrimary && (
          <span className="flex-shrink-0" title="主文档（README）" style={{ color: 'var(--semantic-warning-text)', fontSize: 9, fontWeight: 700, letterSpacing: '0.04em' }}>
            README
          </span>
        )}
        {/* 时间：第二行右对齐，跟随排序键显示 createdAt 或 updatedAt */}
        {showUpdatedTime && entry[timeField] && (
          <span className="ml-auto flex-shrink-0" style={{ opacity: 0.65 }}>
            <RelativeTime
              value={entry[timeField]!}
              refreshIntervalMs={0}
              mode="compact"
              className="text-[9.5px] tabular-nums text-token-muted"
              title={`${timeField === 'createdAt' ? '创建于' : '最后更新'}：${new Date(entry[timeField]!).toLocaleString('zh-CN')}${timeField === 'updatedAt' && entry.updatedByName ? ` · ${entry.updatedByName}` : ''}`}
            />
          </span>
        )}
        </div>
        )}
      </button>

      {/* 子节点 */}
      {isFolder && isOpen && <ProgressiveEntries items={children} itemKey={child => child.id}
        revealIndex={children.findIndex(child => revealPath.has(child.id))}
        render={child => (
        <TreeNode
          key={child.id}
          entry={child}
          childrenMap={childrenMap}
          revealPath={revealPath}
          depth={depth + 1}
          selectedEntryId={selectedEntryId}
          returnEntryId={returnEntryId}
          primaryEntryId={primaryEntryId}
          pinnedEntryIds={pinnedEntryIds}
          folderPrimaryMap={folderPrimaryMap}
          expandedFolders={expandedFolders}
          useContentTitle={useContentTitle}
          showUpdatedTime={showUpdatedTime}
          timeField={timeField}
          contentFirstLines={contentFirstLines}
          contentMatchIds={contentMatchIds}
          reprocessingMap={reprocessingMap}
          sharedEntryIds={sharedEntryIds}
          onToggleFolder={onToggleFolder}
          onSelectEntry={onSelectEntry}
          onContextMenu={onContextMenu}
          onRequestRename={onRequestRename}
          inlineRenameId={inlineRenameId}
          onInlineRenameSubmit={onInlineRenameSubmit}
          onInlineRenameCancel={onInlineRenameCancel}
          onShareEntry={onShareEntry}
          onMoveEntry={onMoveEntry}
          onReorderDrop={onReorderDrop}
          onOpenSubscription={onOpenSubscription}
          isEntryFresh={isEntryFresh}
          onToggleTag={onToggleTag}
          activeTags={activeTags}
          tagMax={tagMax}
          selectedIds={selectedIds}
          onToggleSelect={onToggleSelect}
          selectionActive={selectionActive}
        />
      )} />}
    </>
  );
}

// 阅读列全屏包裹：非全屏原位渲染；全屏时 createPortal 到 body 铺满视口（fixed inset-0）。
// 物理脱离 AgentFullscreenLayout 等祖先布局上下文，杜绝「点全屏不展开」。
function ReaderColumnFrame({ fullscreen, children }: { fullscreen: boolean; children: ReactNode }) {
  if (!fullscreen) return <>{children}</>;
  return createPortal(
    // 100dvh：移动端浏览器工具栏收展时 100vh 会比可视视口高（底部被吃掉一条），
    // dvh 跟随动态视口；不支持 dvh 的浏览器忽略该声明，由 inset-0 兜底撑满。
    <div className="fixed inset-0 z-[100] flex flex-col" style={{ height: '100dvh', background: 'var(--bg-base)' }}>
      {children}
    </div>,
    document.body,
  );
}

// ── DocBrowser 主组件 ──

export function DocBrowser({
  entries,
  primaryEntryId,
  pinnedEntryIds: pinnedIds = [],
  selectedEntryId,
  onSelectEntry,
  onSetPrimary,
  onTogglePin,
  onDeleteEntry,
  onBackToList,
  onUpdateEntryTags,
  onRenameEntry,
  onMoveEntry,
  onReorderEntries,
  onSaveContent,
  versionApi,
  onEntryContentRestored,
  enableSelectionAi,
  loadContent,
  onCreateFolder,
  onCreateDocument,
  onCreateWriting,
  onUploadFile,
  onImportFromHosting,
  onOpenVideoParser,
  onSearch,
  onOpenSubscription,
  onGenerateSubtitle,
  onTranscribe,
  onUploadAudio,
  onQuickRecord,
  onRestyleTranscribe,
  onOpenRecordingResult,
  transcribeFailure,
  transcribeRun,
  onReprocess,
  onAskRecording,
  onShareEntry,
  autoEditEntryId,
  onAutoEditConsumed,
  onReplaceFile,
  reprocessingMap,
  sharedEntryIds,
  emptyState,
  loading,
  sortMode = 'default',
  showUpdatedTimeDefault = false,
  sidebarFilters,
  onSelectedEntryChange,
  appearance = 'inset',
  unifiedHeader,
  isEntryFresh,
  sidebarHeader,
  defaultUseContentTitle,
  categories: docCategories,
  onSetEntryCategory,
  tagColors: tagColorsProp,
  onTagColorsChange,
  inlineCommentShareToken,
  contentFooter,
  readerMenuExtra,
  immersiveOnMobile,
  autocompleteStoreId,
}: DocBrowserProps) {
  const [search, setSearch] = useState('');
  const [searchResults, setSearchResults] = useState<DocBrowserEntry[] | null>(null);
  const [searchCursor, setSearchCursor] = useState<string | null>(null);
  const [searchTotal, setSearchTotal] = useState(0);
  const [searchError, setSearchError] = useState<string | null>(null);
  const navigationTree = useMemo(() => buildDocBrowserTree(entries), [entries]);
  const [searching, setSearching] = useState(false);
  const [preview, setPreview] = useState<EntryPreview | null>(null);
  // 音频条目的转录笔记 markdown（歌词滚轮跟读数据源；无笔记为 null）
  const [transcriptNoteMd, setTranscriptNoteMd] = useState<string | null>(null);
  // 「查看服务状态」的去处：系统告警落在通知中心，不另造一个状态页
  const navigate = useNavigate();
  /*
    正在重新整理时要点名到具体那一种（稿面 cap-S6）。整理方式清单是后端注册表，
    这里只在真的需要显示时拉一次，绝不在前端另抄一份 key → 名字的映射
    （frontend-architecture：前端不维护业务映射表）。
  */
  const [transcribeStyleNames, setTranscribeStyleNames] = useState<Record<string, string>>({});
  /*
   * 只拉一次，用 ref 记住「拉过了」——**不能**把 `transcribeStyleNames` 放进依赖：
   * 后端返回空清单（或字段缺失）时 `next` 是一个新的 `{}`，长度仍为 0，
   * 于是守卫拦不住、依赖又变了，effect 立刻再跑一遍 —— 每帧一次网络请求的死循环。
   * 发布门禁抓到的正是它：整屏被这条循环拖住，首个可用结果从 2.5 秒变成 7.7 秒，
   * 卡片还会被反复卸载重挂（元素 detach）。
   */
  const transcribeStyleNamesLoadedRef = useRef(false);
  useEffect(() => {
    if (transcribeStyleNamesLoadedRef.current) return;
    transcribeStyleNamesLoadedRef.current = true;
    let stale = false;
    void listTranscribeStyles().then((res) => {
      if (stale || !res.success) return;
      const next: Record<string, string> = {};
      for (const item of res.data?.items ?? []) next[item.key] = item.label;
      // 空清单不写回：写了也只是把一个空对象换成另一个空对象，白白多一次渲染
      if (Object.keys(next).length > 0) setTranscribeStyleNames(next);
    }).catch(() => undefined);
    return () => { stale = true; };
  }, []);
  // preview 的 ref 镜像：loadEntryContent 的「刚保存豁免」要读当前 preview.text，但不能把 preview 放进
  // 它的 deps —— 否则 setPreview(null)（切文档）会改变回调标识，触发下方 effect 二次 loadContent，大文档被下载两次（Codex P2）。
  const previewRef = useRef<EntryPreview | null>(null);
  useEffect(() => { previewRef.current = preview; }, [preview]);
  const [contentLoading, setContentLoading] = useState(false);
  // 内容加载缓存键：以 entryId + updatedAt 组合作内容版本，替换文件后 updatedAt 变化即触发重载
  const [loadedContentKey, setLoadedContentKey] = useState<string | null>(null);
  // 内容加载序号：防过期响应。每次 loadEntryContent / commitLocalSave 自增，落后的 loadContent
  // 回来时若序号已变就丢弃，避免旧请求覆盖刚保存的 preview/loadedContentKey（闪烁回顶）。
  const contentFetchIdRef = useRef(0);
  // 刚本地保存的内容快照：当 onSaveContent 不返回 updatedAt（部分调用方返回 void）时，loadedContentKey
  // 无法推进，但 preview 已是权威内容。此时若 effect 因 entries.updatedAt 变化要重拉，凭这份快照直接
  // 采纳新 key、跳过 setPreview(null)+重拉，避免保存后闪烁回顶（Bugbot）。
  const lastSavedContentRef = useRef<{ entryId: string; text: string } | null>(null);
  const [versionHistoryOpen, setVersionHistoryOpen] = useState(false);
  const [expandedFolders, setExpandedFolders] = useState<Set<string>>(new Set());
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [newFolderName, setNewFolderName] = useState('');
  const [useContentTitle, setUseContentTitle] = useState(defaultUseContentTitle ?? true);
  const [showUpdatedTime, setShowUpdatedTime] = useState<boolean>(() => {
    const saved = sessionStorage.getItem('doc-browser-show-updated-time');
    if (saved === '1') return true;
    if (saved === '0') return false;
    return showUpdatedTimeDefault; // 用户未显式选择时走调用方默认（默认关；验收库可显式打开）
  });
  // 列表时间显示哪个字段：跟随排序键，避免"按创建排序却显更新时间"的错位。
  const timeField: 'createdAt' | 'updatedAt' = sortMode === 'created-desc' ? 'createdAt' : 'updatedAt';
  const [readerMoreOpen, setReaderMoreOpen] = useState(false);
  const readerMoreRef = useRef<HTMLDivElement>(null);
  const [showFilterPanel, setShowFilterPanel] = useState(false);
  const filterAnchorRef = useRef<HTMLDivElement>(null);
  const [contentFirstLines, setContentFirstLines] = useState<Map<string, string>>(new Map());
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; entry: DocBrowserEntry } | null>(null);
  const [editMode, setEditMode] = useState(false);
  const [editContent, setEditContent] = useState('');
  const [saving, setSaving] = useState(false);
  const [tagEditEntry, setTagEditEntry] = useState<DocBrowserEntry | null>(null);
  const [renameEntry, setRenameEntry] = useState<DocBrowserEntry | null>(null);
  // 双击行内重命名中的条目（与右键菜单的弹框重命名并存）
  const [inlineRenameId, setInlineRenameId] = useState<string | null>(null);
  // Markdown 编辑模式：rich=所见即所得（MDEditor），source=纯文本（保留 [[wikilink]] 自动补全）
  const [mdEditRich, setMdEditRich] = useState(true);
  // 阅读区全屏：用 createPortal 到 body 的 CSS 全屏覆盖层（不走原生 Fullscreen API）。
  // 原生 requestFullscreen 在 AgentFullscreenLayout（h-screen、不走 AppShell）这类深层嵌套
  // 上下文里不可靠，会出现「点全屏不展开」。createPortal + fixed inset-0 物理脱离祖先，
  // 在任何嵌套上下文都铺满视口（遵守 .claude/rules/frontend-modal.md）。
  const [readerFullscreen, setReaderFullscreen] = useState(false);
  const toggleReaderFullscreen = useCallback(() => setReaderFullscreen((v) => !v), []);
  // HTML 报告字号档位（移动端工具栏 ± 控件；FilePreview 受控应用到 srcDoc body）。
  // 纯 UI 偏好 → localStorage 记忆（no-localstorage.md 例外清单）
  const [htmlZoom, setHtmlZoom] = useState<number>(readStoredHtmlZoom);
  useEffect(() => {
    try { localStorage.setItem(HTML_ZOOM_STORAGE_KEY, String(htmlZoom)); } catch { /* ignore */ }
  }, [htmlZoom]);
  // 右侧栏（本页章节 TOC / 批注栏）可收起，给正文让出宽度。纯 UI 偏好，sessionStorage 持久化
  const [rightPanelCollapsed, setRightPanelCollapsed] = useState(() => sessionStorage.getItem('doc-browser-right-collapsed') === '1');
  const toggleRightPanel = useCallback(() => setRightPanelCollapsed((v) => {
    const next = !v;
    sessionStorage.setItem('doc-browser-right-collapsed', next ? '1' : '0');
    return next;
  }), []);
  // ESC 退出全屏
  useEffect(() => {
    if (!readerFullscreen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setReaderFullscreen(false); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [readerFullscreen]);
  // 左侧面板宽度（可拖拽调整，sessionStorage 持久化）
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    const saved = sessionStorage.getItem('doc-browser-sidebar-width');
    return saved ? parseInt(saved, 10) : 280;
  });
  // tag 筛选（多选，sessionStorage 持久化）
  const [selectedTags, setSelectedTags] = useState<Set<string>>(() => {
    try {
      const saved = sessionStorage.getItem('doc-browser-selected-tags');
      return saved ? new Set(JSON.parse(saved) as string[]) : new Set();
    } catch { return new Set(); }
  });
  // 筛选按钮高亮条件：有标签在筛，或打开了更新时间（默认关）——让「我改过设置」这件事看得见
  const filtersDirty = selectedTags.size > 0 || showUpdatedTime;
  useEffect(() => {
    sessionStorage.setItem('doc-browser-selected-tags', JSON.stringify([...selectedTags]));
  }, [selectedTags]);
  const toggleTag = useCallback((tag: string) => {
    setSelectedTags(prev => {
      const next = new Set(prev);
      if (next.has(tag)) next.delete(tag); else next.add(tag);
      return next;
    });
  }, []);
  // tag 颜色覆盖：受控优先（onTagColorsChange 用于持久化到后端），
  // 否则回退 sessionStorage（仅本 tab 生效）
  const [tagColorMapLocal, setTagColorMapLocal] = useState<Record<string, TagColorKey>>(() => {
    if (tagColorsProp) return tagColorsProp;
    try {
      const saved = sessionStorage.getItem('doc-browser-tag-colors');
      return saved ? JSON.parse(saved) : {};
    } catch { return {}; }
  });
  // 受控时跟随 prop 同步
  useEffect(() => {
    if (tagColorsProp) setTagColorMapLocal(tagColorsProp);
  }, [tagColorsProp]);
  const tagColorMap = tagColorsProp ?? tagColorMapLocal;
  // intentRef 跟踪"最新想要的"色板状态，避免快速连点两个 tag 时，第二次回调从
  // 过时的 prop/state 起始 spread，丢掉第一次的改动（Bugbot Medium）。
  const tagColorIntentRef = useRef(tagColorMap);
  useEffect(() => { tagColorIntentRef.current = tagColorMap; }, [tagColorMap]);
  const setTagColor = useCallback((tag: string, color: TagColorKey | undefined) => {
    const next = { ...tagColorIntentRef.current };
    if (color) next[tag] = color; else delete next[tag];
    tagColorIntentRef.current = next;
    if (onTagColorsChange) {
      // 受控：先本地立即反映（让 UI 不等 parent 来回 round-trip），再上报
      setTagColorMapLocal(next);
      onTagColorsChange(next);
    } else {
      setTagColorMapLocal(next);
      sessionStorage.setItem('doc-browser-tag-colors', JSON.stringify(next));
    }
  }, [onTagColorsChange]);
  const tagColorsCtxValue = useMemo(() => ({ colors: tagColorMap, setColor: setTagColor }), [tagColorMap, setTagColor]);
  const [resizing, setResizing] = useState(false);
  // 侧栏 DOM 引用 + 拖拽起始时量出的真实左边界，避免用写死偏移导致"不跟手/跳动"
  const sidebarRef = useRef<HTMLDivElement>(null);
  const resizeBaseLeftRef = useRef(0);
  const sidebarWidthRef = useRef(sidebarWidth);
  sidebarWidthRef.current = sidebarWidth;

  // ── 移动端主从布局：正文为主，目录用左侧抽屉承载。桌面端 isMobile=false 时不改动原布局。──
  const { isMobile, isDesktop } = useBreakpoint();
  // 沉浸阅读是调用方显式开启的能力：未开启的嵌入式消费方在移动端保持原工具栏行为
  const immersiveActive = !!immersiveOnMobile && isMobile;
  const [mobileDetail, setMobileDetail] = useState(false);
  const [mobileDirectoryOpen, setMobileDirectoryOpen] = useState(false);
  const [lastVisitedEntryId, setLastVisitedEntryId] = useState<string | undefined>(selectedEntryId);
  const prevSelForMobileRef = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (selectedEntryId) setLastVisitedEntryId(selectedEntryId);
    if (!isMobile) return;
    if (!selectedEntryId) {
      setMobileDetail(false);
      setMobileDirectoryOpen(false);
      prevSelForMobileRef.current = undefined;
      return;
    }
    // 选中新文档（含分享深链 ?entry= 初次带值）→ 自动进正文。
    if (selectedEntryId && selectedEntryId !== prevSelForMobileRef.current) setMobileDetail(true);
    prevSelForMobileRef.current = selectedEntryId;
  }, [isMobile, selectedEntryId]);
  useEffect(() => {
    if (!isMobile) setMobileDirectoryOpen(false);
  }, [isMobile]);
  const handleSelectEntry = useCallback((id: string) => {
    onSelectEntry(id);
    if (isMobile) {
      setMobileDetail(true);
      setMobileDirectoryOpen(false);
    }
  }, [onSelectEntry, isMobile]);

  const searchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 搜索请求序号：异步响应回来时只有仍是最新一次搜索才采纳，丢弃陈旧响应
  const searchSeqRef = useRef(0);
  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);

  // 解析"当前选中条目"的数据：优先主 entries，回退搜索结果（后端搜索命中的条目可能
  // 不在已加载的 entries 里，如 200 条分页之外、或 github_directory 这类靠搜索才浮现的条目）。
  const selectedEntryData = useMemo(
    () => entries.find(e => e.id === selectedEntryId) ?? searchResults?.find(e => e.id === selectedEntryId),
    [entries, searchResults, selectedEntryId],
  );
  // 把解析结果回传调用方，让「当前这篇」的范围锚点也能覆盖搜索命中
  useEffect(() => { onSelectedEntryChange?.(selectedEntryData); }, [selectedEntryData, onSelectedEntryChange]);

  // ── 移动端沉浸阅读：接管 AppShell 顶栏（文档标题替代应用名 + 返回箭头回列表），
  //    调用方页面同时据此隐藏自己的头部行（stores/readerChromeStore.ts，2026-08-10 用户确认交互）──
  const setReaderChrome = useReaderChromeStore((s) => s.setOverride);
  const clearReaderChrome = useReaderChromeStore((s) => s.clearOverride);
  useEffect(() => {
    if (!(immersiveActive && mobileDetail && selectedEntryData && !selectedEntryData.isFolder)) {
      clearReaderChrome();
      return;
    }
    setReaderChrome({
      title: getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines),
      onBack: () => {
        setMobileDetail(false);
        setMobileDirectoryOpen(false);
      },
    });
    return () => clearReaderChrome();
  }, [immersiveActive, mobileDetail, selectedEntryData, useContentTitle, contentFirstLines, setReaderChrome, clearReaderChrome]);

  // 父链映射（entryId → parentId），用于展开选中条目的所有祖先文件夹。
  // 合并 searchResults：搜索命中 / 深链 ?entry 的条目可能不在已加载的 entries 里，
  // 否则祖先链断、文件夹不展开、滚不到位。
  const parentMap = useMemo(() => {
    const m = new Map<string, string | undefined>();
    for (const [id, parent] of navigationTree.parentIds) m.set(id, parent);
    for (const e of (searchResults ?? [])) if (!m.has(e.id)) m.set(e.id, e.parentId);
    return m;
  }, [navigationTree, searchResults]);
  const revealPath = useMemo(() => docBrowserEntryPath(parentMap, selectedEntryId ?? lastVisitedEntryId),
    [parentMap, selectedEntryId, lastVisitedEntryId]);

  // 选中条目自动展开祖先；退回列表后继续滚到刚才阅读的来源行，保留空间记忆。
  useEffect(() => {
    const focusEntryId = selectedEntryId ?? lastVisitedEntryId;
    if (!focusEntryId) return;
    const ancestors: string[] = [];
    let pid = parentMap.get(focusEntryId);
    let guard = 0;
    while (pid && guard++ < 50) {
      ancestors.push(pid);
      pid = parentMap.get(pid);
    }
    if (ancestors.length) {
      setExpandedFolders(prev => {
        let changed = false;
        const next = new Set(prev);
        for (const a of ancestors) if (!next.has(a)) { next.add(a); changed = true; }
        return changed ? next : prev;
      });
    }
    // 展开后下一帧把选中行滚到可见区
    const t = setTimeout(() => {
      const el = sidebarRef.current?.querySelector(`[data-entry-id="${focusEntryId}"]`);
      el?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }, 80);
    return () => clearTimeout(t);
  }, [selectedEntryId, lastVisitedEntryId, parentMap]);

  // 批次 C：只对选中的非文件夹条目埋点
  const trackedEntryId = useMemo(() => {
    if (!selectedEntryId) return null;
    const e = entries.find(x => x.id === selectedEntryId);
    return e && !e.isFolder ? selectedEntryId : null;
  }, [selectedEntryId, entries]);
  useViewTracking(trackedEntryId);

  // 批次 D：划词评论
  const contentAreaRef = useRef<HTMLDivElement>(null);
  // 双链编辑器自动补全用的 textarea ref（只在编辑模式生效）
  const editTextareaRef = useRef<HTMLTextAreaElement>(null);
  const [inlineCommentsOpen, setInlineCommentsOpen] = useState(false);
  const [evidenceGraphOpen, setEvidenceGraphOpen] = useState(false);
  const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
  // 2026-05-28 用户反馈："看不到别人留在这里的评论气泡"。
  // 进入条目时主动预拉评论计数，让正文上方常驻一颗 chip：
  //   "N 条评论" 点击打开 InlineCommentDrawer。
  // 仅 best-effort：失败/无权（私有库无分享访问）默认 0，不影响主流程。
  const [commentCount, setCommentCount] = useState(0);
  // 评论全量列表（驱动行内高亮气泡 InlineCommentOverlay；commentCount 仍用于上方 chip）
  const [inlineCommentItems, setInlineCommentItems] = useState<DocumentInlineComment[]>([]);
  // 评论计数 fetchIdRef 守卫（PR #685 Bugbot Low）：切换条目 / onClose 重拉时，
  // 旧 entry 的慢响应不覆盖新 entry 已设的计数。
  const commentCountFetchIdRef = useRef(0);
  // 划词评论展示：默认「内联」（正文高亮 + 头像气泡）；点击某条评论 → 右侧「批注栏」展开该线程；
  // 关掉批注栏（或再点一次该气泡）→ 回到内联。整套由 activeCommentKey 单独驱动，不再有布局开关。
  const [commentsCanCreate, setCommentsCanCreate] = useState(false);
  // 删除权限逐条判定用（公开库 canCreate 对任意登录者为 true，但删除仅作者/库主，Codex P2）
  const [commentsIsOwner, setCommentsIsOwner] = useState(false);
  const [commentsViewerId, setCommentsViewerId] = useState<string | null>(null);
  // 其它面板（批注栏/内联/composer）增删评论后自增，驱动已打开的抽屉重拉，避免抽屉与正文数据脱节（Bugbot Medium）
  const [commentsSyncTick, setCommentsSyncTick] = useState(0);
  // 批注栏 ↔ 正文高亮联动：hover 某条批注卡 → 命中分组 key → 对应高亮微亮
  const [hoveredCommentKey, setHoveredCommentKey] = useState<string | null>(null);
  // 批注栏是否展开（与「当前激活线程」解耦：点 inline 气泡打开，点关闭按钮收起）。
  // 解耦的原因：右侧批注卡点击也会 onActivate，若直接用 activeKey 控制可见性，
  // 点正在读的那张卡会把 key toggle 成 null → 整个面板被卸载（Codex P2）。
  const [commentPanelOpen, setCommentPanelOpen] = useState(false);
  // 激活态（点正文气泡或点批注卡）：高亮加亮 + 批注卡升起 + 画连线，一次只激活一条
  const [activeCommentKey, setActiveCommentKey] = useState<string | null>(null);
  // 划词后就地输入浮层（取代甩到右侧抽屉）
  // rects: 选区在打开浮层瞬间的所有 client rect（多行选区需要多个矩形），用于保留正文里的高亮覆盖层
  const [composer, setComposer] = useState<{
    entryId: string;
    sel: PendingSelection;
    rect: { top: number; left: number; width: number; height: number };
    rects: Array<{ top: number; left: number; width: number; height: number }>;
  } | null>(null);
  // 划词 AI 改写浮层（与 composer 同构：捕获选区快照 + rect，portal 到 body）。
  // sel 比评论多带 domOccurrence*（DOM 序号）：同文多处出现时指认用户真正选的是第几处
  const [aiPopover, setAiPopover] = useState<{
    entryId: string;
    sel: PendingSelection & { domOccurrenceIndex?: number; domOccurrenceTotal?: number };
    rect: { top: number; left: number; width: number; height: number };
    rects: Array<{ top: number; left: number; width: number; height: number }>;
  } | null>(null);
  // 划词配图浮层（右侧悬浮卡片内嵌视觉创作 mini 面板）
  const [imagePopover, setImagePopover] = useState<{
    entryId: string;
    sel: PendingSelection & { domOccurrenceIndex?: number; domOccurrenceTotal?: number };
    rects: Array<{ top: number; left: number; width: number; height: number }>;
  } | null>(null);
  // 逐句修改（就地 diff 改写）会话：划词 → 说想怎么改 → 改动直接长在正文里 → 采纳/撤销。
  // 与 aiPopover 的区别是「结果在哪」：这里结果就是文章本身的变化，浮层只剩操作条。
  const [rewrite, setRewrite] = useState<RewriteSession | null>(null);
  const rewriteAbortRef = useRef<(() => void) | null>(null);
  // 流式增量先落 ref，再节流刷新 state：每个 chunk 都重渲染整篇 markdown 会把长文档拖垮
  const rewriteTextRef = useRef('');
  const rewriteFlushRef = useRef<number | null>(null);
  const cancelRewriteStream = useCallback(() => {
    rewriteAbortRef.current?.();
    rewriteAbortRef.current = null;
    if (rewriteFlushRef.current != null) {
      window.clearTimeout(rewriteFlushRef.current);
      rewriteFlushRef.current = null;
    }
  }, []);
  // 卸载时收掉在途的流，避免组件没了还在往下写
  useEffect(() => () => cancelRewriteStream(), [cancelRewriteStream]);

  // 进入编辑模式 / 切到别的条目时强制收掉 composer 状态，避免 rect 与已经被 textarea
  // 替换 / 已经卸载的正文不同步（Bugbot Medium）。只渲染守卫不够：退出 editMode 时
  // composer 状态还在会让覆盖层"复活"在过时位置。AI 浮层同理。
  useEffect(() => {
    if (editMode) {
      setComposer(null);
      setAiPopover(null);
      setImagePopover(null);
      cancelRewriteStream();
      setRewrite(null);
    }
  }, [editMode, cancelRewriteStream]);
  useEffect(() => {
    setComposer(null);
    setAiPopover(null);
    setImagePopover(null);
    cancelRewriteStream();
    setRewrite(null);
  }, [selectedEntryId, cancelRewriteStream]);
  // 选区 offset 必须基于"实际渲染的正文"解析：文本类预览渲染的是
  // parseFrontmatter(text).body（已剥 frontmatter），若把含 frontmatter 的
  // 原文喂给 useContentSelection，选中同时出现在 frontmatter 的文字（如标题）
  // 会先匹配到 frontmatter 块，导致 offset/上下文错位、评论锚点定位错误。
  // 与 tocContent / MarkdownViewer 共用 parseFrontmatter（SSOT）。
  const selectionRawContent = useMemo(() => {
    const text = preview?.text;
    if (!text) return text ?? undefined;
    const e = selectedEntryData; // 用带 searchResults 兜底的 SSOT：仅存在于搜索结果的命中也能正确解析选区（Bugbot）
    if (!e || e.isFolder) return text;
    const cfg = getFileTypeConfig(e.title, e.contentType);
    return cfg.preview === 'text' ? parseFrontmatter(text).body : text;
  }, [preview, selectedEntryData]);
  const { selection: liveSelection, clear: clearLiveSelection } = useContentSelection(
    contentAreaRef,
    selectionRawContent,
    Boolean(selectedEntryId && !contentLoading && !editMode),
  );
  const trackedEntryForComments = useMemo(() => {
    // 用带 searchResults 兜底的 selectedEntryData：仅存在于后端搜索结果的命中也能拉评论（Bugbot Medium）
    const e = selectedEntryData;
    return e && !e.isFolder ? e : null;
  }, [selectedEntryData]);
  // 仅用稳定的 entryId 作为「切条目」信号：trackedEntryForComments 对象会因 entries/searchResults
  // 后台刷新拿到新数组引用而重算（同一 entryId 也变），不能用对象做 effect 依赖，否则后台刷新会
  // 误触发下面的复位、把正在写的就地浮层/草稿清掉（Bugbot Medium）
  const entryIdForComments = trackedEntryForComments?.id ?? null;

  // 进入条目时预拉评论 + 复位上一条目的临时 UI 态。只在 entryId / shareToken 真正变化时跑。
  useEffect(() => {
    // 切文档复位：收起批注栏 + 清未发完的就地输入浮层、激活/hover 态（回到内联）
    setCommentPanelOpen(false);
    setComposer(null);
    setActiveCommentKey(null);
    setHoveredCommentKey(null);
    if (!entryIdForComments) {
      setCommentCount(0);
      setInlineCommentItems([]);
      setCommentsCanCreate(false);
      setCommentsIsOwner(false);
      setCommentsViewerId(null);
      return;
    }
    const myId = ++commentCountFetchIdRef.current;
    // 切到新文档先清空上一篇的评论：避免新文档 listInlineComments 失败/无权（success:false）时
    // 旧评论残留，甚至因正文文本碰巧匹配把旧高亮/气泡画到新文档上（Codex P2）
    setCommentCount(0);
    setInlineCommentItems([]);
    setCommentsCanCreate(false);
    setCommentsIsOwner(false);
    setCommentsViewerId(null);
    (async () => {
      try {
        const res = await listInlineComments(entryIdForComments, inlineCommentShareToken);
        if (myId === commentCountFetchIdRef.current && res.success) {
          setCommentCount(res.data.items.length);
          setInlineCommentItems(res.data.items);
          setCommentsCanCreate(res.data.canCreate);
          setCommentsIsOwner(!!res.data.isOwner);
          setCommentsViewerId(res.data.viewerUserId ?? null);
        }
      } catch { /* 私有库 + 无分享 + 非 owner 会 404，正常 */ }
    })();
  }, [entryIdForComments, inlineCommentShareToken]);

  // 评论的增/删后重拉（margin/inline/composer 共用一条刷新路径），带 fetchIdRef 守卫防串档
  const refreshComments = useCallback(async () => {
    if (!trackedEntryForComments) return;
    const myId = ++commentCountFetchIdRef.current;
    const res = await listInlineComments(trackedEntryForComments.id, inlineCommentShareToken);
    if (myId === commentCountFetchIdRef.current && res.success) {
      setCommentCount(res.data.items.length);
      setInlineCommentItems(res.data.items);
      setCommentsCanCreate(res.data.canCreate);
      setCommentsIsOwner(!!res.data.isOwner);
      setCommentsViewerId(res.data.viewerUserId ?? null);
      setCommentsSyncTick((t) => t + 1);
    }
  }, [trackedEntryForComments, inlineCommentShareToken]);

  // 逐条删除权限：库主可删任意；作者可删自己。公开库 canCreate 对任意登录者为 true，不能当 canDelete（Codex P2）
  const canDeleteComment = useCallback(
    (c: DocumentInlineComment) => commentsIsOwner || (!!commentsViewerId && c.authorUserId === commentsViewerId),
    [commentsIsOwner, commentsViewerId],
  );

  // ── 划词 AI 局部编辑（改写选区 / 为选区配图）──
  // 仅当：开关开 + 可保存 + 当前条目是可编辑的文本类型 + 正文已加载，才在划词浮层露出 AI 按钮。
  // 非文本类型（PDF/图片等）改不了正文，不露入口。
  const selectionAiAvailable = useMemo(() => {
    if (!enableSelectionAi || !onSaveContent) return false;
    const e = selectedEntryData;
    if (!e || e.isFolder) return false;
    const cfg = getFileTypeConfig(e.title, e.contentType);
    return cfg.editable && cfg.preview === 'text' && typeof selectionRawContent === 'string' && !!preview?.text;
  }, [enableSelectionAi, onSaveContent, selectedEntryData, selectionRawContent, preview]);

  // 捕获当前选区快照（选区文本 + 偏移 + 所有 client rect），供评论 composer 与 AI 浮层共用。
  // rects 用于打开浮层后保留正文高亮（浏览器选区会在浮层拿 focus 后被清掉）。
  // domOccurrence*：同样的文字在正文出现多次时，useContentSelection 的 offset/contextBefore
  // 恒指向"第一处 indexOf"而非用户真实选区（Bugbot High 2026-06-12）——唯一可信的指认是
  // 从真实 DOM Range 数出"选区之前同文出现了几次"。在这里捕获，喂给 resolveSelectionRange。
  const captureSelectionSnapshot = useCallback(() => {
    if (!liveSelection || !trackedEntryForComments) return null;
    const r = liveSelection.rect;
    const sel = window.getSelection();
    const range = sel && sel.rangeCount > 0 ? sel.getRangeAt(0) : null;
    const clientRects = range ? Array.from(range.getClientRects()) : [];
    const rects = clientRects.length > 0
      ? clientRects.map((cr) => ({ top: cr.top, left: cr.left, width: cr.width, height: cr.height }))
      : [{ top: r.top, left: r.left, width: r.width, height: r.height }];
    let domOccurrenceIndex: number | undefined;
    let domOccurrenceTotal: number | undefined;
    const container = contentAreaRef.current;
    if (range && container && liveSelection.selectedText) {
      try {
        const pre = document.createRange();
        pre.selectNodeContents(container);
        pre.setEnd(range.startContainer, range.startOffset);
        const prefixText = pre.toString();
        const fullText = container.textContent ?? '';
        const needle = liveSelection.selectedText;
        const countIn = (s: string) => {
          let i = 0; let n = 0;
          while ((i = s.indexOf(needle, i)) >= 0) { n += 1; i += needle.length; }
          return n;
        };
        domOccurrenceIndex = countIn(prefixText);
        domOccurrenceTotal = countIn(fullText);
      } catch { /* 序号算不出就不带，resolveSelectionRange 会按"无法定位"禁用替换 */ }
    }
    return {
      entryId: trackedEntryForComments.id,
      sel: {
        selectedText: liveSelection.selectedText,
        contextBefore: liveSelection.contextBefore,
        contextAfter: liveSelection.contextAfter,
        startOffset: liveSelection.startOffset,
        endOffset: liveSelection.endOffset,
        domOccurrenceIndex,
        domOccurrenceTotal,
      },
      rect: { top: r.top, left: r.left, width: r.width, height: r.height },
      rects,
    };
  }, [liveSelection, trackedEntryForComments]);

  // 本地保存提交：写回正文后，立即把 preview 更新为刚保存的权威内容，并将 loadedContentKey
  // 推进到服务端返回的新 updatedAt。这样后续因父级 entries[].updatedAt 变化触发的
  // loadEntryContent(`${id}:${newUpdatedAt}`) 会命中缓存键短路（contentKey === loadedContentKey）,
  // 不再 setPreview(null) 重新拉取 —— 根除"保存/划词配图后整页闪烁、滚动回到顶部、
  // （github 订阅文档）插入的图片被服务端旧正文盖掉而消失"三连症状。
  // 返回是否成功；失败时不动 preview/key，由调用方按既有逻辑处理。
  const commitLocalSave = useCallback(async (entryId: string, content: string): Promise<boolean> => {
    if (!onSaveContent) return false;
    let result: { updatedAt?: string } | void;
    try {
      result = await onSaveContent(entryId, content);
    } catch {
      return false; // toast 由页面层 onSaveContent 内部抛出
    }
    // 让任何在途的 loadEntryContent 作废：避免它晚一步回来用旧正文覆盖刚保存的 preview/key（闪烁回顶）。
    // 同时清掉 contentLoading：被作废的旧加载会走过期分支、跳过它自己的 setContentLoading(false)，
    // 不清的话内容区会卡在 loading 占位（Codex P2）。preview 此刻已是权威内容，本就不该 loading。
    contentFetchIdRef.current++;
    setContentLoading(false);
    lastSavedContentRef.current = { entryId, text: content };
    setPreview(prev => (prev ? { ...prev, text: content } : prev));
    const ua = result && typeof result === 'object' ? result.updatedAt : undefined;
    if (ua) {
      setLoadedContentKey(`${entryId}:${ua}`);
      // 同步内部 searchResults 的 updatedAt：搜索命中的条目走 searchResults 兜底（父级只更新 entries），
      // 不同步会让 selectedEntryData.updatedAt 停在旧值 → contentKey 与刚推进的 key 不一致，之后被迫整页重拉闪烁（Bugbot）。
      setSearchResults(prev => prev ? prev.map(e => e.id === entryId ? { ...e, updatedAt: ua } : e) : prev);
    }
    return true;
  }, [onSaveContent]);

  // AI 编辑写回：基于选区在正文 body 中重定位（offset 校验 → 唯一 indexOf → 上下文消歧），
  // 替换/插入后拼回 frontmatter 前缀，走既有 onSaveContent（PUT content，服务端自动
  // 重锚定行内评论 + 重算双链账本）。歧义无法消除时拒绝替换，宁缺毋错。
  const applySelectionAiEdit = useCallback(async (
    target: {
      entryId: string;
      sel: PendingSelection & { domOccurrenceIndex?: number; domOccurrenceTotal?: number };
      /** 会话开始时已定位好的区间。与 original 一起传，且区间内容仍等于 original 时直接复用——
       *  预览画的和写回的必须是同一个区间，重新定位一次等于让同一件事有两处判据
       *  （predicate-and-wiring-discipline.md 形状 3） */
      range?: ResolvedRange;
      /** 会话开始时该区间里的原文，用来确认区间还指着同一段文字 */
      original?: string;
    },
    mode: 'replace' | 'insert-after',
    newText: string,
  ): Promise<boolean> => {
    if (!onSaveContent) return false; // commitLocalSave 内部亦校验，此处早退避免无谓重定位
    if (target.entryId !== selectedEntryId || !preview?.text || typeof selectionRawContent !== 'string') {
      toast.error('文档已切换', '请重新划选后再试');
      return false;
    }
    const raw = preview.text;
    const body = selectionRawContent;
    // 复用已知区间前先确认它在当前正文里还指着同一段文字；对不上就老老实实重新定位
    const known = target.range;
    const knownStillValid = known != null
      && target.original != null
      && body.slice(known.start, known.end) === target.original;
    const range = knownStillValid ? known : resolveSelectionRange(body, target.sel);
    let newBody: string;
    if (mode === 'replace') {
      if (!range) {
        toast.error('无法定位选区', '原文可能已变化，请重新划选');
        return false;
      }
      if (!isReplaceSafe(body, range)) {
        toast.error('选区在链接/双链标记内部', '整段替换会破坏语法，请改用插入或调整选区');
        return false;
      }
      newBody = replaceSelectionInBody(body, range, newText);
    } else {
      newBody = range
        ? insertBlockAfterSelection(body, range, newText)
        : `${body.replace(/\n+$/, '')}\n\n${newText}\n`;
    }
    const newFull = frontmatterPrefixOf(raw, body) + newBody;
    const ok = await commitLocalSave(target.entryId, newFull);
    if (!ok) return false; // 失败提示由 onSaveContent 调用方（页面层）toast
    // 写回已触发服务端行内评论重锚定，重拉一次让本地高亮位置跟上
    void refreshComments();
    return true;
  }, [onSaveContent, commitLocalSave, selectedEntryId, preview, selectionRawContent, refreshComments]);

  // 会话与写回函数走 ref 读取：改写流的回调活得比某一次渲染长，闭包捕获会读到旧会话
  const rewriteRef = useRef<RewriteSession | null>(null);
  rewriteRef.current = rewrite;
  const applySelectionAiEditRef = useRef(applySelectionAiEdit);
  applySelectionAiEditRef.current = applySelectionAiEdit;

  // ── 逐句修改：发起改写流 ──
  // 结果不进浮层，直接以 <ins>/<del> 标记就地长在正文里；用户看到的等待过程就是文章在变
  const runRewrite = useCallback((actionKey: string, instruction?: string) => {
    cancelRewriteStream();
    rewriteTextRef.current = '';
    const startedAt = Date.now();
    setRewrite((s) => (s ? { ...s, phase: 'streaming', actionKey, instruction, text: '', errorMsg: undefined, startedAt } : s));

    // 节流刷新：最多 ~10fps 重渲染正文，长文档也不掉帧
    const flush = () => {
      rewriteFlushRef.current = null;
      const text = rewriteTextRef.current;
      setRewrite((s) => (s && s.phase === 'streaming' ? { ...s, text } : s));
    };
    const scheduleFlush = () => {
      if (rewriteFlushRef.current == null) rewriteFlushRef.current = window.setTimeout(flush, 100);
    };

    const session = rewriteRef.current;
    if (!session) return;
    rewriteAbortRef.current = streamSelectionRewrite(session.entryId, {
      selectedText: session.sel.selectedText,
      contextBefore: session.sel.contextBefore,
      contextAfter: session.sel.contextAfter,
      startOffset: session.sel.startOffset,
      endOffset: session.sel.endOffset,
      occurrenceIndex: session.sel.domOccurrenceIndex,
      occurrenceTotal: session.sel.domOccurrenceTotal,
      actionKey,
      instruction,
      onStart: (info) => setRewrite((s) => (s ? { ...s, model: info.model } : s)),
      onText: (c) => { rewriteTextRef.current += c; scheduleFlush(); },
      onError: (msg) => {
        cancelRewriteStream();
        setRewrite((s) => (s ? { ...s, phase: 'error', errorMsg: msg } : s));
      },
      onDone: () => {
        cancelRewriteStream();
        // 模型偶发用代码围栏包整段输出，剥掉再进 diff/替换（与兜底浮层同一处理，SSOT）
        const cleaned = stripOuterFence(rewriteTextRef.current).trim();
        rewriteTextRef.current = cleaned;
        setRewrite((s) => (s
          ? cleaned
            ? { ...s, phase: 'review', text: cleaned }
            : { ...s, phase: 'error', errorMsg: '模型没有返回内容，请重试' }
          : s));
      },
    });
  }, [cancelRewriteStream]);

  // 采纳：把改动写回文档（复用既有替换写回路径，服务端会重锚定评论与双链）
  const acceptRewrite = useCallback(async () => {
    const session = rewriteRef.current;
    const output = rewriteOutputRef.current.trim();
    if (!session || session.applying || !output) return;
    setRewrite((s) => (s ? { ...s, applying: true } : s));
    const ok = await applySelectionAiEditRef.current(session, 'replace', output);
    if (ok) {
      toast.success('已采纳', '改动已保存到文档');
      setRewrite(null);
    } else {
      setRewrite((s) => (s ? { ...s, applying: false } : s));
    }
  }, []);

  // 撤销：丢弃这次改动。正文从未被写过，收掉会话即还原（这也是「撤销」零风险的原因）
  const discardRewrite = useCallback(() => {
    cancelRewriteStream();
    setRewrite(null);
  }, [cancelRewriteStream]);

  // 就地 diff 正文：会话进入 streaming 之后，正文渲染的就是「带 <ins>/<del> 标记的改动版」。
  // 返回 null 表示这次改动不能安全地画在正文上（切档 / 正文被别的路径改过），
  // 此时不画、并由下面的 effect 取消会话——宁可明说取消，不可把 diff 画到错位置。
  // 模型输出的规范化只做一次：预览画的、采纳写回的，必须是同一个字符串
  // （predicate-and-wiring-discipline.md 形状 6：判据读的值要就是真正生效的那个值）
  const rewriteOutput = useMemo(() => {
    if (!rewrite || typeof selectionRawContent !== 'string') return '';
    return stripDuplicatedBlockPrefix(selectionRawContent, rewrite.range, rewrite.text);
  }, [rewrite, selectionRawContent]);
  const rewriteOutputRef = useRef(rewriteOutput);
  rewriteOutputRef.current = rewriteOutput;

  /*
   * 等待档的正文：只把选区整体压灰（--streaming 那档 CSS），一个半成品的字都不渲染。
   *
   * 2026-08-25 用户："一次性完成，其实无需流式输出，不然最后一闪，用户不知道哪些内容发生了变更。"
   * 逐字长出来的过程看着热闹，但它和最终的 diff 是两套画面 —— 切换那一下整段重排，
   * 用户刚追着读的位置全变了，反而看不清到底改了哪儿。改成：等 AI 写完，diff 一次性出现。
   * 等待期的反馈交给条子（正在改写 · 已等待 Xs · 可停止）+ 选区压灰，不是静止的转圈。
   *
   * 依赖项只有「选区在哪」，所以整个等待期返回同一个对象，正文一次都不重渲染。
   */
  const waitingRangeStart = rewrite?.range.start;
  const waitingRangeEnd = rewrite?.range.end;
  const waitingDiff = useMemo(() => {
    if (typeof selectionRawContent !== 'string') return null;
    if (waitingRangeStart == null || waitingRangeEnd == null) return null;
    // newText 传空串 = 整个选区都算「待替换」，全部标 del；流式档的 CSS 把 del 画成压灰无删除线
    return buildInlineDiffBody(selectionRawContent, { start: waitingRangeStart, end: waitingRangeEnd }, '');
  }, [selectionRawContent, waitingRangeStart, waitingRangeEnd]);

  const rewriteDiff = useMemo(() => {
    if (!rewrite || rewrite.phase === 'prompt') return null;
    if (rewrite.entryId !== selectedEntryId) return null;
    if (typeof selectionRawContent !== 'string' || !preview?.text) return null;
    if (selectionRawContent.slice(rewrite.range.start, rewrite.range.end) !== rewrite.original) return null;
    // 一个字都没吐出来就失败了：此时 diff 会把整段选区标成删除，用户看到自己的段落
    // 挂着删除线、条子上写「改写失败」，像是内容已经被删掉了（2026-08-21 code review）。
    // 拿原文当结果算 diff —— 零增零删，正文原样，只有条子报错。
    if (rewrite.phase === 'error' && !rewriteOutput) {
      return buildInlineDiffBody(selectionRawContent, rewrite.range, rewrite.original);
    }
    // 还在等 AI：正文只把选区压灰，不渲染半成品（见 waitingDiff 的注释）
    if (rewrite.phase === 'streaming') return waitingDiff;
    return buildInlineDiffBody(selectionRawContent, rewrite.range, rewriteOutput);
  }, [rewrite, rewriteOutput, waitingDiff, selectionRawContent, preview, selectedEntryId]);

  // 采纳落库那一瞬间正文已换成新内容、diff 失效，这属于成功路径，不能报「文档已变化」
  const rewriteDiffBroken = !!rewrite && rewrite.phase !== 'prompt' && !rewrite.applying && !rewriteDiff;
  useEffect(() => {
    if (!rewriteDiffBroken) return;
    cancelRewriteStream();
    setRewrite(null);
    toast.error('改写已取消', '文档内容已变化，请重新划选');
  }, [rewriteDiffBroken, cancelRewriteStream]);

  // 正文渲染源：会话期间喂「带标记的正文」，其余时间照常。frontmatter 前缀要拼回去，
  // 否则渲染器会把正文首行当成新的 frontmatter 分隔（selectionRawContent 是剥过的 body）
  // 采纳保存期间 diff 已失效（正文换成新内容），操作条要继续显示「正在保存」，
  // 所以统计数留一份最后有效值兜底，不让操作条在保存中途凭空消失
  const lastDiffStatsRef = useRef({ added: 0, removed: 0, codeChangeUnmarked: false });
  if (rewriteDiff) {
    lastDiffStatsRef.current = {
      added: rewriteDiff.added,
      removed: rewriteDiff.removed,
      codeChangeUnmarked: rewriteDiff.codeChangeUnmarked,
    };
  }

  const previewForRender = useMemo(() => {
    if (!preview || !rewriteDiff || typeof selectionRawContent !== 'string') return preview;
    return { ...preview, text: frontmatterPrefixOf(preview.text ?? '', selectionRawContent) + rewriteDiff.body };
  }, [preview, rewriteDiff, selectionRawContent]);


  // 划词配图：生成的图片以 markdown 形式插入选区所在段落之后
  const handleInsertSelectionImage = useCallback(async (url: string, name?: string) => {
    if (!imagePopover) return;
    const ok = await applySelectionAiEdit(imagePopover, 'insert-after', buildImageMarkdown(url, name));
    if (ok) {
      toast.success('配图已插入', '已插入到选中段落之后');
      setImagePopover(null);
    }
  }, [imagePopover, applySelectionAiEdit]);

  const handleCreateComment = useCallback(async (input: {
    selectedText: string;
    contextBefore?: string;
    contextAfter?: string;
    startOffset: number;
    endOffset: number;
    content: string;
  }, entryIdOverride?: string): Promise<boolean> => {
    // 评论必须落到“产生这段选区的那个条目”。composer 打开时已捕获 entryId，
    // 用它而非提交时的当前条目，避免切档后把旧选区/偏移写到新文档（Bugbot High）。
    const targetId = entryIdOverride ?? trackedEntryForComments?.id;
    if (!targetId) return false;
    const res = await createInlineComment(targetId, input);
    if (res.success) {
      // 仅当目标条目仍是当前正在看的条目才更新本地状态，避免改到别的文档
      if (targetId === trackedEntryForComments?.id) {
        // 乐观插入：即使随后 refresh 拿到 success:false，新评论也立即可见，
        // 不会出现“提交成功但列表/计数仍旧、要手动刷新才出现”（Bugbot Medium）
        const created = res.data;
        setInlineCommentItems((prev) => (prev.some((c) => c.id === created.id) ? prev : [...prev, created]));
        setCommentCount((c) => c + 1);
        // 自动激活新评论的线程 → 触发 InlineCommentConnector 入场动画（从正文气泡画连线到右侧卡），
        // 用户不用再手动点气泡才看到联系。groupKey 必须和 Overlay/Margin 同一函数，否则 activeKey 对不上。
        if (input.selectedText) {
          // 新建即展开批注栏并激活该线程 → 自动画连线，用户不用再手动点气泡。
          // 右侧栏曾收起时同样要展开，否则新评论的连线/卡片无处可挂（同 Codex P2）。
          setRightPanelCollapsed(false);
          sessionStorage.setItem('doc-browser-right-collapsed', '0');
          setCommentPanelOpen(true);
          setActiveCommentKey(groupKey(input.selectedText));
        }
        await refreshComments(); // 与服务器对账：成功则覆盖为真值，失败则保留乐观结果
      }
      return true;
    }
    toast.error('添加失败', res.error?.message);
    return false;
  }, [trackedEntryForComments, refreshComments]);

  const handleDeleteComment = useCallback(async (comment: DocumentInlineComment) => {
    // 删除前确认：margin/inline 的「删除」按钮小、易误点，与抽屉路径保持同样的二次确认（Codex P2）
    const ok = await systemDialog.confirm({
      title: '删除评论',
      message: `确认删除这条评论吗？\n\n"${comment.content.slice(0, 80)}"`,
      tone: 'danger',
      confirmText: '删除',
      cancelText: '取消',
    });
    if (!ok) return;
    const res = await deleteInlineComment(comment.id);
    if (res.success) {
      // 慢删除可能在切档后才返回：仅当该评论属于当前条目才动列表/计数（Bugbot Medium）
      if (comment.entryId === trackedEntryForComments?.id) {
        // 先 bump fetchId：作废所有在途的 refreshComments（抽屉关闭/创建后刷新）响应，
        // 否则它们带着删除前的服务器快照晚到，会把已删评论“复活”回列表/计数（Bugbot Medium）
        commentCountFetchIdRef.current += 1;
        setInlineCommentItems((prev) => prev.filter((c) => c.id !== comment.id));
        setCommentCount((c) => Math.max(0, c - 1));
        setCommentsSyncTick((t) => t + 1);
      }
    } else {
      toast.error('删除失败', res.error?.message);
    }
  }, [trackedEntryForComments]);

  // 点正文气泡 / 批注卡 → 展开批注栏并选中该线程（高亮 + 连线）。
  // 只「打开 + 选中」，不在此 toggle 关闭：关闭统一走批注栏的关闭按钮（onClose），
  // 否则点正在读的那张卡会把面板关掉（Codex P2）。重复点同一条 = 维持打开（幂等）。
  const handleActivateComment = useCallback((key: string) => {
    // 桌面端批注栏挂在右侧栏下，右侧栏曾被收起时需要同步展开；
    // 移动端批注走底部面板，不写入桌面右栏偏好，避免手机操作污染桌面布局。
    if (!isMobile) {
      setRightPanelCollapsed(false);
      sessionStorage.setItem('doc-browser-right-collapsed', '0');
    }
    setCommentPanelOpen(true);
    setActiveCommentKey(key);
  }, [isMobile]);

  // 激活后把正文锚点滚到眼前：用 overlay 已按 findTextRange（去空白 + contextBefore 消歧）放置的
  // data-active-hl 元素，而非 raw indexOf（会被空白归一化/重复短语坑，Bugbot Medium）。
  // 仅在激活（非置空）时滚，取消激活不跳视口（Bugbot Low）。下一帧 data 属性才就绪，故走 rAF。
  useEffect(() => {
    if (!activeCommentKey) return;
    const raf = requestAnimationFrame(() => {
      (document.querySelector('[data-active-hl="1"]') as HTMLElement | null)
        ?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    });
    return () => cancelAnimationFrame(raf);
  }, [activeCommentKey]);

  // 激活的分组若已不存在于当前评论列表（删光该处批注 / 刷新后消失）→ 清掉激活/hover，
  // 避免连线层、hover 联动指向幽灵分组（Bugbot Low：active key survives deletion）
  useEffect(() => {
    if (!activeCommentKey) return;
    const stillThere = inlineCommentItems.some(
      (c) => !c.isWholeDocument && c.selectedText && groupKey(c.selectedText) === activeCommentKey,
    );
    if (!stillThere) {
      setActiveCommentKey(null);
      setHoveredCommentKey(null);
    }
  }, [inlineCommentItems, activeCommentKey]);

  // F1：仅当当前预览是文本类（Markdown/提取文本）时，给右侧 TOC 提供正文
  const tocContent = useMemo(() => {
    const e = selectedEntryData; // 同上：带 searchResults 兜底，搜索命中也正确生成 TOC（Bugbot）
    if (!e || e.isFolder) return null;
    const text = preview?.text;
    if (!text) return null;
    const cfg = getFileTypeConfig(e.title, e.contentType);
    // 与 MarkdownViewer 一致：剥掉 frontmatter，TOC 不把 ---/title: 当标题
    return cfg.preview === 'text' ? parseFrontmatter(text).body : null;
  }, [selectedEntryData, preview]);

  // 拖拽调整宽度
  useEffect(() => {
    if (!resizing) return;
    const handleMove = (e: MouseEvent) => {
      // 以拖拽开始时量出的侧栏真实左边界为基准，宽度 = 鼠标 X - 左边界，1:1 跟手
      const newWidth = Math.min(560, Math.max(200, e.clientX - resizeBaseLeftRef.current));
      setSidebarWidth(newWidth);
    };
    const handleUp = () => {
      setResizing(false);
      sessionStorage.setItem('doc-browser-sidebar-width', String(sidebarWidthRef.current));
    };
    document.addEventListener('mousemove', handleMove);
    document.addEventListener('mouseup', handleUp);
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    return () => {
      document.removeEventListener('mousemove', handleMove);
      document.removeEventListener('mouseup', handleUp);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
  }, [resizing]);

  // 从 entries 的 metadata 中构建每个文件夹的主文档映射
  const folderPrimaryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const e of entries) {
      if (e.isFolder && e.metadata?.primaryChildId) {
        map.set(e.id, e.metadata.primaryChildId);
      }
    }
    return map;
  }, [entries]);

  // 构建树结构
  const { rootEntries, childrenMap, fileCount } = useMemo(() => {
    const roots = [...navigationTree.rootEntries];
    const cMap = new Map([...navigationTree.childrenMap].map(([id, children]) => [id, [...children]]));

    // 排序 SSOT：默认模式消费服务端 SortOrder，未设置时按自然标题兜底。
    const sortFn = (a: DocBrowserEntry, b: DocBrowserEntry) => compareDocBrowserEntries(a, b, {
      mode: sortMode,
      primaryEntryId,
      pinnedEntryIds: pinnedSet,
    });
    roots.sort(sortFn);
    for (const [, children] of cMap) children.sort(sortFn);

    const fCount = entries.filter(e => !e.isFolder && e.sourceType !== 'github_directory').length;

    return { rootEntries: roots, childrenMap: cMap, fileCount: fCount };
  }, [entries, navigationTree, primaryEntryId, pinnedSet, sortMode]);

  // 拖拽自定义排序：仅书籍顺序（消费 SortOrder 的模式）+ 非后端搜索态启用。
  // 时间排序下位置由时间决定，拖了也会弹回，不如不给放置目标（预期管理）。
  const reorderEnabled = sortMode === 'default' && !!onReorderEntries && searchResults === null;
  const handleReorderDrop = useCallback((draggedId: string, targetId: string, position: 'before' | 'after') => {
    if (!onReorderEntries) return;
    const dragged = entries.find(e => e.id === draggedId);
    const target = entries.find(e => e.id === targetId);
    if (!dragged || !target) return;
    // 文档只与文档换位、文件夹只与文件夹换位（TreeNode 的 dragover 已按类型过滤，这里兜底）
    if (dragged.isFolder !== target.isFolder) return;
    if (dragged.isFolder) {
      // 文件夹（章节）仅支持同父级换位；拖拽不做嵌套
      if ((dragged.parentId ?? null) !== (target.parentId ?? null)) return;
      const siblings = (target.parentId ? (childrenMap.get(target.parentId) ?? []) : rootEntries)
        .filter(e => e.isFolder);
      const updates = computeReorderUpdates(siblings, draggedId, targetId, position);
      if (updates.length > 0) void onReorderEntries(updates);
      return;
    }
    // 以目标所在父级的「当前视觉顺序」计算新 SortOrder；被拖条目跨文件夹时先移动再定位
    const siblings = (target.parentId ? (childrenMap.get(target.parentId) ?? []) : rootEntries)
      .filter(e => !e.isFolder);
    const updates = computeReorderUpdates(siblings, draggedId, targetId, position);
    if ((dragged.parentId ?? null) !== (target.parentId ?? null)) {
      onMoveEntry?.(draggedId, target.parentId ?? null);
    }
    if (updates.length > 0) void onReorderEntries(updates);
  }, [entries, childrenMap, rootEntries, onMoveEntry, onReorderEntries]);

  // 从 summary 提取显示标题：优先 YAML frontmatter 的 title（去引号），
  // 没有 frontmatter / 没有 title 时回退到 frontmatter 之后的首个正文标题，
  // 再不行回退到首个非空行（去掉行首 # 号）。与正文渲染共用 parseFrontmatter。
  useEffect(() => {
    const lines = new Map<string, string>();
    for (const e of entries) {
      if (e.isFolder || !e.summary) continue;
      // 只跳过 HTML/XML 等「summary 是源码片段」的类型（首行常为 <!DOCTYPE html> / 标签），不参与正文标题推导；
      // PDF / Word / PPT 等的 summary 是后端提取出的纯正文，应参与（否则上传 PDF 后标题回退显示文件名）。
      if (getFileTypeConfig(e.title, e.contentType).preview === 'html' || e.summary.trimStart().startsWith('<')) continue;
      const { title, body } = parseFrontmatter(e.summary);
      let display = (title ?? '').trim();
      if (!display) {
        const firstLine = body.split('\n').find(l => l.trim());
        if (firstLine) display = firstLine.replace(/^#+\s*/, '').trim();
      }
      if (display) lines.set(e.id, display);
    }
    setContentFirstLines(lines);
  }, [entries]);

  // 搜索过滤（本地 title 搜索 + 可选后端内容搜索） + tag 过滤
  const { filteredRoots, filteredChildrenMap } = useMemo(() => {
    const hasTagFilter = selectedTags.size > 0;
    const kw = search.trim().toLowerCase();
    const hasLocalSearch = kw.length > 0 && searchResults === null;

    // 无过滤 → 原样
    if (!hasLocalSearch && !hasTagFilter) {
      if (searchResults !== null) return { filteredRoots: searchResults, filteredChildrenMap: new Map() };
      return { filteredRoots: rootEntries, filteredChildrenMap: childrenMap };
    }

    // 后端搜索结果：仅叠加 tag 过滤
    if (searchResults !== null) {
      const list = hasTagFilter
        ? searchResults.filter(e => (e.tags ?? []).some(t => selectedTags.has(t)))
        : searchResults;
      return { filteredRoots: list, filteredChildrenMap: new Map() };
    }

    // 本地搜索 / tag 过滤（两者 AND）
    const matchIds = new Set<string>();
    for (const e of entries) {
      let searchHit = !hasLocalSearch;
      if (hasLocalSearch) {
        const titleMatch = e.title.toLowerCase().includes(kw);
        const summaryMatch = e.summary?.toLowerCase().includes(kw) ?? false;
        const firstLineMatch = contentFirstLines.get(e.id)?.toLowerCase().includes(kw) ?? false;
        searchHit = titleMatch || summaryMatch || firstLineMatch;
      }
      // 文件夹本身不参与 tag 过滤（无 tag），但若其后代命中则保留
      const tagHit = !hasTagFilter || (!e.isFolder && (e.tags ?? []).some(t => selectedTags.has(t)));
      if (searchHit && tagHit && !e.isFolder) {
        for (const id of docBrowserEntryPath(parentMap, e.id)) matchIds.add(id);
      } else if (hasLocalSearch && !hasTagFilter && e.isFolder && e.title.toLowerCase().includes(kw)) {
        // 仅文本搜索时文件夹标题命中仍保留（与原逻辑保持兼容）
        matchIds.add(e.id);
      }
    }

    const fRoots = rootEntries.filter(e => matchIds.has(e.id));
    const fMap = new Map<string, DocBrowserEntry[]>();
    for (const [parentId, children] of childrenMap) {
      const filtered = children.filter(e => matchIds.has(e.id));
      if (filtered.length > 0) fMap.set(parentId, filtered);
    }

    return { filteredRoots: fRoots, filteredChildrenMap: fMap };
  }, [search, selectedTags, searchResults, rootEntries, childrenMap, entries, contentFirstLines, parentMap]);

  // 收集 entries 中所有出现过的 tag（按出现频次排序，热门 tag 排前）
  const allTagsRanked = useMemo(() => {
    const counts = new Map<string, number>();
    for (const e of entries) {
      if (e.isFolder) continue;
      for (const t of e.tags ?? []) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    return [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => tag);
  }, [entries]);

  // 列表渲染项：chronological 排序（created/updated-desc）且非搜索态时按时间桶插入分组小标题；
  // 否则纯条目列表（default 文件夹树 / 搜索结果保持原序）。逻辑提取为 buildDisplayItems 便于单测。
  const displayItems = useMemo(
    () => buildDisplayItems(filteredRoots, { groupByTime: sortMode !== 'default' && !search.trim(), timeField }),
    [filteredRoots, sortMode, search, timeField],
  );

  // 行内标签可见数随侧栏宽度自适应：侧栏越宽展示越多标签（拖宽后不再压缩成 +N）
  // 窄栏更激进地收进 +N，保证徽章行恒为单行（绝不竖直堆叠）；宽栏才逐步多展示
  const rowTagMax = sidebarWidth >= 560 ? 12 : sidebarWidth >= 460 ? 6 : sidebarWidth >= 380 ? 4 : sidebarWidth >= 340 ? 3 : sidebarWidth >= 300 ? 2 : 1;

  // 自动剔除当前 entries 不存在的已选 tag：
  // sessionStorage 是全局共享（DocBrowser 三处调用），跨知识库切换时上一个库选的 tag 可能
  // 当前库根本没有 → filter 拒绝所有文件 + chip 条因 allTagsRanked 为空不渲染，用户卡死无法清空。
  // 等 entries 加载完后剔除幽灵 tag。entries 为空（加载中）时不动，避免误清。
  useEffect(() => {
    if (entries.length === 0) return;
    const available = new Set(allTagsRanked);
    setSelectedTags(prev => {
      let changed = false;
      const next = new Set<string>();
      for (const t of prev) {
        if (available.has(t)) next.add(t); else changed = true;
      }
      return changed ? next : prev;
    });
  }, [allTagsRanked, entries.length]);

  // 内容命中标记：搜索时若条目在结果中但关键词不在标题里 → 标「（内容包含）」
  const contentMatchIds = useMemo(() => {
    const ids = new Set<string>();
    const kw = search.trim().toLowerCase();
    if (!kw) return ids;
    // 后端搜索模式：searchResults 已是扁平的全部命中条目。
    // 本地搜索模式（searchResults === null）：filteredRoots 只含根级条目，
    // 文件夹内嵌套文件不在其中——必须并入 filteredChildrenMap 各 value 数组，
    // 否则展开的子文件永远拿不到「内容包含」标记（Bugbot-L）。
    let list: DocBrowserEntry[];
    if (searchResults !== null) {
      list = searchResults;
    } else {
      list = [...filteredRoots];
      for (const children of filteredChildrenMap.values()) list.push(...children);
    }
    for (const e of list) {
      if (e.isFolder) continue;
      const titleHit = (e.title ?? '').toLowerCase().includes(kw);
      const contentTitleHit = (contentFirstLines.get(e.id) ?? '').toLowerCase().includes(kw);
      if (!titleHit && !contentTitleHit) ids.add(e.id);
    }
    return ids;
  }, [search, searchResults, filteredRoots, filteredChildrenMap, contentFirstLines]);

  // 搜索处理：正文检索只读，游标继续加载；过时响应不得覆盖新查询。
  const handleSearchChange = useCallback((value: string) => {
    setSearch(value);
    setSearchResults(value.trim() && onSearch ? [] : null);
    setSearchCursor(null);
    setSearchError(null);

    if (searchTimerRef.current) clearTimeout(searchTimerRef.current);

    const trimmed = value.trim();
    // 每次输入变化都推进序号：在途响应回来时若序号已变即视为陈旧并丢弃
    const reqId = ++searchSeqRef.current;

    if (trimmed && onSearch) {
      setSearching(true);
      searchTimerRef.current = setTimeout(async () => {
        try {
          const results = await onSearch(trimmed, true);
          // 仅当这仍是最新一次搜索才采纳，否则丢弃陈旧响应
          if (reqId !== searchSeqRef.current) return;
          setSearchResults(Array.isArray(results) || results == null ? results : results.items);
          setSearchCursor(results && !Array.isArray(results) ? results.nextCursor ?? null : null);
          setSearchTotal(results && !Array.isArray(results) ? results.total : results?.length ?? 0);
        } catch (error) {
          if (reqId !== searchSeqRef.current) return;
          setSearchResults([]);
          setSearchError(error instanceof Error ? error.message : '搜索失败，请重试');
        } finally {
          // 仅最新请求负责收起 spinner：陈旧响应不动它（更新的在途请求会收），
          // 但 onSearch 抛错时最新请求也必须解除 loading，避免 spinner 永久卡住。
          if (reqId === searchSeqRef.current) setSearching(false);
        }
      }, 150);
    } else {
      // 搜索框被清空：立即回到本地全量树，并让任何在途响应作废
      setSearchResults(null);
      setSearching(false);
    }
  }, [onSearch]);

  const loadMoreSearchResults = useCallback(async () => {
    if (!onSearch || !searchCursor || searching) return;
    const reqId = searchSeqRef.current;
    setSearching(true);
    setSearchError(null);
    try {
      const result = await onSearch(search.trim(), true, searchCursor);
      if (reqId !== searchSeqRef.current) return;
      if (!result || Array.isArray(result)) throw new Error('搜索分页失效，请重新搜索');
      setSearchResults(previous => [...new Map([...(previous ?? []), ...result.items].map(e => [e.id, e])).values()]);
      setSearchCursor(result.nextCursor ?? null);
      setSearchTotal(result.total);
    } catch (error) {
      if (reqId === searchSeqRef.current) setSearchError(error instanceof Error ? error.message : '加载失败，请重试');
    } finally {
      if (reqId === searchSeqRef.current) setSearching(false);
    }
  }, [onSearch, searchCursor, search, searching]);

  const toggleFolder = useCallback((folderId: string) => {
    setExpandedFolders(prev => {
      const next = new Set(prev);
      if (next.has(folderId)) next.delete(folderId);
      else next.add(folderId);
      return next;
    });
  }, []);

  // 搜索时自动展开所有文件夹（后端结果为扁平列表时无需展开，但展开无副作用）
  useEffect(() => {
    if (search.trim() && !onSearch) {
      const allFolderIds = entries.filter(e => e.isFolder).map(e => e.id);
      setExpandedFolders(new Set(allFolderIds));
    }
  }, [search, entries, onSearch]);

  // 加载内容
  // contentKey = `${entryId}:${updatedAt}`：替换文件后后端会更新 updatedAt，
  // 缓存键随之变化，命中失败 → 重新拉取新正文（修复"替换后预览不刷新"）
  const loadEntryContent = useCallback(async (entryId: string, contentKey: string) => {
    if (contentKey === loadedContentKey) return;
    // 刚本地保存过且 preview 已是该内容（onSaveContent 没回 updatedAt 时走这里）：直接采纳新 key，
    // 不 setPreview(null) 不重拉，避免保存后闪烁回顶（Bugbot）。
    // 一次性：用完即清。只豁免「保存紧接着的那一次」重拉；之后订阅同步等再 bump updatedAt 时，
    // ref 已空 → 正常重拉，不会一直拿本地旧文盖掉服务端已被同步覆盖的新内容（Bugbot）。
    const saved = lastSavedContentRef.current;
    if (saved && saved.entryId === entryId && previewRef.current?.text === saved.text) {
      lastSavedContentRef.current = null;
      setLoadedContentKey(contentKey);
      return;
    }
    const fid = ++contentFetchIdRef.current;
    // 同一篇文档的 updatedAt 可能因录音转录、云端归档、订阅同步连续变化。
    // 保留当前可用内容并在后台拉取新版本，只有切换文档时才清空预览。
    // 否则每次元数据变化都会露出整块加载页，视觉上像页面反复刷新。
    const refreshInBackground = loadedContentKey?.startsWith(`${entryId}:`)
      && previewRef.current !== null;
    if (!refreshInBackground) {
      setContentLoading(true);
      setPreview(null);
    }
    try {
      const data = await loadContent(entryId);
      if (fid !== contentFetchIdRef.current) return; // 过期：更晚的加载/本地保存已发生，丢弃本次结果
      setPreview(data);
      setLoadedContentKey(contentKey);
    } catch {
      if (fid === contentFetchIdRef.current && !refreshInBackground) setPreview(null);
    }
    if (fid === contentFetchIdRef.current && !refreshInBackground) setContentLoading(false);
  }, [loadContent, loadedContentKey]);

  useEffect(() => {
    if (selectedEntryId) {
      // 用 selectedEntryData（含 searchResults 回退），否则搜索命中、不在已加载 entries 里的
      // 条目不会触发 loadContent，preview 停在上一篇，正文/证据图显示错位（Bugbot High）。
      const entry = selectedEntryData;
      if (entry && !entry.isFolder) {
        loadEntryContent(selectedEntryId, `${selectedEntryId}:${entry.updatedAt ?? ''}`);
      }
    }
  }, [selectedEntryId, loadEntryContent, selectedEntryData]);

  // 音频条目 + 已生成转录笔记 → 懒加载笔记 markdown 喂给歌词滚轮跟读播放器
  const audioNoteId = selectedEntryData && !selectedEntryData.isFolder
    && (selectedEntryData.contentType ?? '').toLowerCase().startsWith('audio/')
    ? selectedEntryData.metadata?.transcribe_entry_id
    : undefined;
  useEffect(() => {
    if (!audioNoteId) { setTranscriptNoteMd(null); return; }
    if (audioNoteId === selectedEntryData?.id) {
      setTranscriptNoteMd(preview?.text ?? null);
      return;
    }
    let stale = false;
    loadContent(audioNoteId)
      .then((p) => { if (!stale) setTranscriptNoteMd(p?.text ?? null); })
      .catch(() => { if (!stale) setTranscriptNoteMd(null); });
    return () => { stale = true; };
  }, [audioNoteId, loadContent, preview?.text, selectedEntryData?.id]);

  // 新建文档默认进入编辑态：autoEditEntryId 命中且内容加载完成后自动开编辑（一次性）
  useEffect(() => {
    if (!autoEditEntryId || selectedEntryId !== autoEditEntryId || contentLoading) return;
    // 必须确认当前 preview 已是该 entry 的内容，否则会把上一篇的旧正文带进新文档
    // （selectedEntryId 刚切换那一帧 contentLoading 仍为 false，preview 还是旧的）——Bugbot 报告
    if (!loadedContentKey || !loadedContentKey.startsWith(autoEditEntryId + ':')) return;
    const entry = entries.find(e => e.id === autoEditEntryId);
    if (!entry || entry.isFolder) return;
    const cfg = getFileTypeConfig(entry.title, entry.contentType);
    if (cfg.editable && onSaveContent) {
      setEditContent(preview?.text ?? '');
      setEditMode(true);
    }
    onAutoEditConsumed?.();
  }, [autoEditEntryId, selectedEntryId, contentLoading, loadedContentKey, preview, entries, onSaveContent, onAutoEditConsumed]);

  // 内容版本键变化时强制退出编辑态：
  // loadedContentKey = `${entryId}:${updatedAt}`。当"同一个 entry"的 updatedAt
  // 变了（左侧右键"替换文件"覆盖当前选中文档 / 外部更新），loadEntryContent
  // 已重新拉取新正文，但 editMode/editContent 仍持有替换前的旧文本，此时若用户
  // 点保存会把旧文本写回覆盖刚解析的新文档 → 替换像丢数据。这里在"同 entry 内容
  // 换了版本"时清掉编辑态，回到新内容预览。
  // 只针对"同 entry 且 key 真的变了"生效：首次加载（prev=null）、切换到不同
  // entry 都不处理（切文件本就保留既有行为，用户正常进入/中途编辑不受影响）。
  const prevLoadedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    const prev = prevLoadedKeyRef.current;
    const cur = loadedContentKey;
    prevLoadedKeyRef.current = cur;
    if (!prev || !cur || prev === cur) return;
    const prevEntryId = prev.slice(0, prev.indexOf(':'));
    const curEntryId = cur.slice(0, cur.indexOf(':'));
    // 不同 entry = 切换文件，沿用既有行为，不在此处干预
    if (prevEntryId !== curEntryId) return;
    // 同一 entry 但版本键变了 = 内容被替换/外部更新，退出编辑态避免旧文本覆盖
    setEditMode(false);
    setEditContent('');
  }, [loadedContentKey]);

  // 自动选中主文档 + 展开其父文件夹链。每次进入空间只自动选一次：
  // StoreDetailView 按 selectedStoreId 条件渲染 → 切空间会重挂 DocBrowser、本 ref 自然归零，对新空间仍会自动选；
  // 显式「返回列表」清空选中后不再自动重选——即便此后该空间主文档 id 变化（新设 README）也不打回（Codex/Bugbot）。
  // 没有主文档时（桌面端）兜底选中排序后的第一篇文档——打开知识库右侧不再空白等待
  // （2026-07-16 用户反馈；移动端保持「先看目录」的主从节奏，不自动跳正文）。
  const didAutoSelectRef = useRef(false);
  useEffect(() => {
    if (didAutoSelectRef.current) return;
    if (selectedEntryId) { didAutoSelectRef.current = true; return; }      // 已有选中（含深链）→ 视为已初始化、不覆盖
    const autoSelect = (entryId: string) => {
      didAutoSelectRef.current = true;
      onSelectEntry(entryId);
      const toExpand = new Set<string>();
      let parent = parentMap.get(entryId);
      while (parent && !toExpand.has(parent)) {
        toExpand.add(parent);
        parent = parentMap.get(parent);
      }
      if (toExpand.size > 0) {
        setExpandedFolders(prev => new Set([...prev, ...toExpand]));
      }
    };
    if (primaryEntryId && entries.some(e => e.id === primaryEntryId)) {
      autoSelect(primaryEntryId);
      return;
    }
    if (isMobile || entries.length === 0) return;
    // 按当前树序（视觉顺序）中序 DFS 找第一篇文档：遇到文件夹先下钻再看后续兄弟——
    // 书籍型知识库「第一章」在排序最前的文件夹里，不能被根级散文档抢先（Codex P2）
    const findFirstDoc = (list: DocBrowserEntry[]): DocBrowserEntry | undefined => {
      for (const e of list) {
        if (!e.isFolder) return e;
        const hit = findFirstDoc(childrenMap.get(e.id) ?? []);
        if (hit) return hit;
      }
      return undefined;
    };
    const first = findFirstDoc(rootEntries);
    if (first) autoSelect(first.id);
  }, [primaryEntryId, entries, selectedEntryId, onSelectEntry, isMobile, rootEntries, childrenMap, parentMap]);

  const handleCreateFolder = useCallback(async () => {
    if (!newFolderName.trim() || !onCreateFolder) return;
    await onCreateFolder(newFolderName.trim());
    setNewFolderName('');
    setCreatingFolder(false);
  }, [newFolderName, onCreateFolder]);

  // 批量多选（仅非文件夹条目）：勾选若干条 → 底部浮出 BulkActionBar 批量删除
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const toggleSelect = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  }, []);
  const clearSelection = useCallback(() => setSelectedIds(new Set()), []);
  const selectionActive = selectedIds.size > 0;
  // 列表变化（刷新 / 别处删除 / 切换空间）时剔除已不在树里的选中 id：
  // 避免批量条停留显示陈旧数量、批量删除命中已不存在的 id（Bugbot Medium）
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(entries.map((e) => e.id));
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) { if (live.has(id)) next.add(id); else changed = true; }
      return changed ? next : prev;
    });
  }, [entries]);
  const handleBulkDelete = useCallback(async () => {
    if (!onDeleteEntry || selectedIds.size === 0) return;
    const ids = Array.from(selectedIds);
    const confirmed = await systemDialog.confirm({
      title: '批量删除文档',
      message: `将选中的 ${ids.length} 个文件移入回收站，30 天内可恢复。`,
      tone: 'danger',
      confirmText: `移入回收站 ${ids.length} 个`,
      cancelText: '取消',
    });
    if (!confirmed) return;
    for (const id of ids) {
      try { await onDeleteEntry(id); } catch { /* 单个失败不阻断其余 */ }
    }
    setSelectedIds(new Set());
  }, [onDeleteEntry, selectedIds]);

  const handleContextMenu = useCallback((e: React.MouseEvent, entry: DocBrowserEntry) => {
    const canonical = entries.find(item => item.id === entry.id) ?? entry;
    setContextMenu({ x: e.clientX, y: e.clientY, entry: canonical });
  }, [entries]);

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center" style={{ minHeight: 0, height: '100%' }}>
        <MapSectionLoader />
      </div>
    );
  }

  if (entries.length === 0 && emptyState) {
    return <>{emptyState}</>;
  }

  const isCards = appearance === 'cards';
  const unified = !!unifiedHeader && !isMobile;
  /*
   * 录音工作台：有音频、有逐句原文、宽屏。这一形态里原文与右栏各自滚动、播放条停靠在底部，
   * 所以阅读区必须把确定高度一路交下去，自己不再滚（外层一滚，里面的两栏就都塌成内容高度，
   * 播放条跟着滚走——这正是录音页「又矮又乱」的根因）。
   */
  const recordingReader = !editMode && !contentLoading
    && !!selectedEntryData && !selectedEntryData.isFolder
    && (selectedEntryData.contentType ?? '').toLowerCase().startsWith('audio/')
    && !!preview?.fileUrl
    && !!(transcriptNoteMd?.trim() || selectedEntryData.metadata?.liveTranscript?.trim());
  const recordingWorkbench = isDesktop && recordingReader;
  const quietToolStyle: React.CSSProperties = { background: 'transparent', border: '1px solid transparent', color: 'var(--text-secondary)' };
  const mobileHasSelectedEntry = Boolean(selectedEntryId);
  const sidebarAsMobileDrawer = isMobile && mobileDetail && mobileDirectoryOpen && mobileHasSelectedEntry;
  const sidebarHiddenForMobileDetail = isMobile && mobileDetail && !mobileDirectoryOpen && mobileHasSelectedEntry;
  // 沉浸阅读态（移动端正文打开）：外层卡片 chrome（p-3 / 圆角 / 浮起面）全部去掉，
  // 正文从沉浸顶栏下边缘直接开始、左右满铺（2026-08-10 用户「主页面尽可能的大」）
  const mobileDetailChromeless = immersiveActive && mobileDetail && mobileHasSelectedEntry;
  // cards: 双独立圆角卡片 + 中间 12px 可拖拽分隔条（周报风格）；inset: 单容器无 gap（知识库/分享）
  // cards 模式不再用 gap-3，改由两卡片之间的 ResizeHandle（宽 12px）承担间距 + 拖拽调宽
  const rootClass = isCards
    ? (mobileDetailChromeless ? 'flex flex-1 overflow-hidden' : 'flex flex-1 overflow-hidden p-3 rounded-2xl surface-raised')
    : unified
      ? 'flex flex-1 gap-0 overflow-hidden'
      : (mobileDetailChromeless ? 'surface-inset flex flex-1 gap-0 overflow-hidden' : 'surface-inset flex flex-1 gap-0 overflow-hidden rounded-[12px]');
  // cards 模式下左右各自包圆角卡片；inset 模式下走原生分隔线
  const sidebarClass = isCards
    ? 'surface-reading relative flex flex-shrink-0 flex-col rounded-xl overflow-hidden'
    : 'bg-token-nested relative flex flex-shrink-0 flex-col border-r border-token-subtle';

  // ── 沉浸阅读单行顶栏（移动端）：返回 + 标题 + 字号 + 全屏 + 更多合成一行，
  //    替代「AppShell 顶栏 + 阅读工具栏」两行（2026-08-10 用户「还有这么多空间没有利用到」）──
  const mobileImmersiveReading = immersiveActive && mobileDetail && !!selectedEntryData && !selectedEntryData.isFolder;
  const selectedIsHtmlPreview = !!selectedEntryData && !selectedEntryData.isFolder
    && (getFileTypeConfig(selectedEntryData.title, selectedEntryData.contentType).preview === 'html'
      || (selectedEntryData.contentType ?? '').toLowerCase().includes('html')
      || /\.html?$/i.test(selectedEntryData.title));
  // 字号仅对 srcDoc 型 HTML 生效：fileUrl 型上传附件走最严 sandbox 跨域 iframe，
  // zoom 注入不进去，显示控件会变成"改了百分比却没效果"的假开关（Codex P2）
  const selectedIsZoomableHtml = selectedIsHtmlPreview && !!preview?.text && !preview?.fileUrl;

  // 字号控件（srcDoc 型 HTML 专属）：沉浸态渲染在顶栏、非沉浸移动端渲染在工具栏行——同一份节点
  const zoomControlsNode = (!editMode && selectedIsZoomableHtml) ? (
    <>
      <button
        type="button"
        aria-label="缩小字号"
        disabled={htmlZoom <= HTML_ZOOM_MIN}
        onClick={() => setHtmlZoom(z => Math.max(HTML_ZOOM_MIN, Math.round((z - HTML_ZOOM_STEP) * 100) / 100))}
        className={`${TOOLBAR_ICON_BTN_MOBILE} disabled:opacity-40`}
        style={{ color: 'var(--text-secondary)' }}
        title={`缩小字号（当前 ${Math.round(htmlZoom * 100)}%）`}>
        <ZoomOut size={16} />
      </button>
      {htmlZoom !== 1 && (
        <span className="text-[10px] tabular-nums flex-shrink-0" style={{ color: 'var(--text-muted)' }}>
          {Math.round(htmlZoom * 100)}%
        </span>
      )}
      <button
        type="button"
        aria-label="放大字号"
        disabled={htmlZoom >= HTML_ZOOM_MAX}
        onClick={() => setHtmlZoom(z => Math.min(HTML_ZOOM_MAX, Math.round((z + HTML_ZOOM_STEP) * 100) / 100))}
        className={`${TOOLBAR_ICON_BTN_MOBILE} disabled:opacity-40`}
        style={{ color: 'var(--text-secondary)' }}
        title={`放大字号（当前 ${Math.round(htmlZoom * 100)}%）`}>
        <ZoomIn size={16} />
      </button>
    </>
  ) : null;

  // 「更多」按钮 + 菜单：桌面渲染在工具栏尾部、移动端渲染在沉浸顶栏——同一份节点，杜绝双份漂移
  const readerMoreNode = (() => {
    const sel = selectedEntryData;
    if (!sel || sel.isFolder) return null;
    const showSubtitle = canGenerateSubtitle(sel) && !!onGenerateSubtitle;
    const showTranscribe = canTranscribe(sel) && !!onTranscribe;
    const showReprocess = canReprocess(sel) && !!onReprocess;
    const isAcc = !!(sel.metadata?.kind === 'acceptance-report' || sel.metadata?.verdict);
    const showEvidence = isAcc && !!preview?.text && !editMode;
    const showVersions = !!versionApi && !isMobile && !editMode;
    // GitHub 目录父条目也是订阅：它才是「立即同步 / 暂停 / 看同步日志」真正该作用的对象。
    // 之前这里只认 sourceType==='subscription'，于是目录条目菜单里根本没有同步入口，
    // 用户拿一个同步失败的目录无处可点（验收 P1）。
    const isSubscription = canOpenSubscriptionPanel(sel);
    const githubSha = sel.metadata?.github_sha;
    const showSubscription = isSubscription && !!onOpenSubscription;
    // 移动端把低频动作（目录 / 划词评论 / 编辑）折进菜单，顶栏只留 字号/全屏/更多
    const showDirectoryItem = isMobile;
    const showCommentsItem = isMobile && !!trackedEntryForComments;
    const showEditItem = isMobile && !!onSaveContent
      && getFileTypeConfig(sel.title, sel.contentType).editable && !editMode;
    // 原工具栏 chips（验收结论 / README / 置顶 / new / 标签）折进菜单顶部信息区
    const vc = getVerdictConfig(sel.metadata?.verdict);
    const tier = sel.metadata?.tier;
    const isReadme = sel.id === primaryEntryId;
    const isPinnedItem = pinnedSet.has(sel.id) && !isReadme;
    const infoTags = sel.tags ?? [];
    const recentlyChanged = isRecentlyChanged(sel.lastChangedAt);
    const infoAny = !!vc || isReadme || isPinnedItem || infoTags.length > 0 || recentlyChanged;
    const any = showSubtitle || showTranscribe || showReprocess || showEvidence || showVersions
      || showSubscription || showDirectoryItem || showCommentsItem || showEditItem || infoAny || !!readerMenuExtra;
    if (!any) return null;
    return (
      <div ref={readerMoreRef} className="relative flex-shrink-0" style={{ marginLeft: 'auto' }}>
        <button
          onClick={() => setReaderMoreOpen(v => !v)}
          className={isMobile ? TOOLBAR_ICON_BTN_MOBILE : TOOLBAR_ICON_BTN}
          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}
          title="更多操作">
          <MoreHorizontal size={13} />
        </button>
        <AnchoredMenu open={readerMoreOpen} onClose={() => setReaderMoreOpen(false)}
          anchorRef={readerMoreRef} minWidth={190}
          className="surface-popover rounded-[10px] p-1.5"
          style={{ maxHeight: 'min(70vh, 480px)', overflowY: 'auto', overscrollBehavior: 'contain' }}>
          {infoAny && (
            <div
              className="flex flex-wrap items-center gap-1.5 px-2 pt-1.5 pb-2 mb-1"
              style={{ borderBottom: '1px solid var(--border-faint)' }}
            >
              {vc && (
                <span className={`${TOOLBAR_CHIP} font-bold tabular-nums`}
                  style={{ background: vc.background, color: vc.color, border: vc.border }}
                  title={`验收结论：${vc.label}${tier ? ` · 档位 ${tier}` : ''}`}>
                  {vc.label}{tier ? ` ${tier}` : ''}
                </span>
              )}
              {isReadme && (
                <span className={TOOLBAR_CHIP}
                  style={{ background: 'var(--semantic-warning-soft)', color: 'var(--semantic-warning-text)', border: '1px solid var(--semantic-warning-border)' }}>
                  README
                </span>
              )}
              {isPinnedItem && (
                <span className={TOOLBAR_CHIP}
                  style={{ background: 'var(--selection-bg)', color: 'var(--selection-text)', border: '1px solid var(--selection-border)' }}>
                  置顶
                </span>
              )}
              {recentlyChanged && (
                <span className={`${TOOLBAR_CHIP} font-bold`}
                  style={{ background: 'var(--semantic-success-soft)', color: 'var(--semantic-success-text)', border: '1px solid var(--semantic-success-border)', letterSpacing: '0.3px' }}
                  title={sel.lastChangedAt ? `最近更新: ${new Date(sel.lastChangedAt).toLocaleString('zh-CN')}` : ''}>
                  new
                </span>
              )}
              {infoTags.map(tag => {
                const c = getTagColor(tag, tagColorMap);
                return (
                  <span key={tag} className={TOOLBAR_CHIP}
                    style={{ background: c.bg, color: c.text, border: `1px solid ${c.border}` }}>
                    #{tag}
                  </span>
                );
              })}
            </div>
          )}
          {readerMenuExtra != null && (
            <div onClick={() => setReaderMoreOpen(false)}>
              {readerMenuExtra}
            </div>
          )}
          {showDirectoryItem && (
            <ReaderMoreItem icon={<PanelLeftOpen size={13} />} label="文档目录"
              onClick={() => { setReaderMoreOpen(false); setMobileDirectoryOpen(true); }} />
          )}
          {showCommentsItem && (
            <ReaderMoreItem icon={<MessageSquareText size={13} />}
              label={commentCount > 0 ? `划词评论 · ${commentCount} 条` : '划词评论'}
              onClick={() => { setReaderMoreOpen(false); setInlineCommentsOpen(true); }} />
          )}
          {showEditItem && (
            <ReaderMoreItem icon={<Pencil size={13} />} label="编辑文档"
              onClick={() => { setReaderMoreOpen(false); setEditContent(preview?.text ?? ''); setEditMode(true); }} />
          )}
          {showTranscribe && (
            <ReaderMoreItem icon={<AudioLines size={13} />} label="转录并生成摘要"
              onClick={() => { setReaderMoreOpen(false); onTranscribe!(sel.id); }} />
          )}
          {showSubtitle && (
            <ReaderMoreItem icon={<Sparkles size={13} />} label="生成字幕"
              onClick={() => { setReaderMoreOpen(false); onGenerateSubtitle!(sel.id); }} />
          )}
          {showReprocess && (
            <ReaderMoreItem icon={<Wand2 size={13} />} label="用智能体加工"
              onClick={() => { setReaderMoreOpen(false); onReprocess!(sel.id); }} />
          )}
          {showEvidence && (
            <ReaderMoreItem icon={<Workflow size={13} />} label="证据板"
              onClick={() => { setReaderMoreOpen(false); setEvidenceGraphOpen(true); }} />
          )}
          {showVersions && (
            <ReaderMoreItem icon={<History size={13} />} label="历史版本"
              onClick={() => { setReaderMoreOpen(false); setVersionHistoryOpen(true); }} />
          )}
          {showSubscription && (
            <ReaderMoreItem icon={<Rss size={13} />}
              label={githubSha ? `订阅信息 · #${githubSha.slice(0, 7)}` : '订阅信息'}
              onClick={() => { setReaderMoreOpen(false); onOpenSubscription!(sel.id); }} />
          )}
        </AnchoredMenu>
      </div>
    );
  })();

  return (
    <TagColorsContext.Provider value={tagColorsCtxValue}>
    <div className={rootClass} style={{ minHeight: 0 }}>
      {/* ── 沉浸阅读单行顶栏（移动端，portal 到 body）：返回 + 标题 + 字号 + 全屏 + 更多。
          AppShell 顶栏与阅读工具栏两行合一，编辑态只留 返回 + 标题（保存/取消在下方工具栏行）。 ── */}
      {mobileImmersiveReading && !readerFullscreen && createPortal(
        <header
          className="fixed top-0 left-0 right-0 z-100 flex items-center gap-1 pl-1 pr-2"
          style={{
            ...glassMobileHeader,
            height: 'calc(var(--mobile-header-height, 48px) + env(safe-area-inset-top, 0px))',
            paddingTop: 'env(safe-area-inset-top, 0px)',
          }}
        >
          <button
            type="button"
            onClick={() => { setMobileDetail(false); setMobileDirectoryOpen(false); }}
            className="h-9 w-9 shrink-0 inline-flex items-center justify-center rounded-xl"
            style={{ color: 'var(--text-primary)' }}
            aria-label="返回列表"
          >
            <ChevronLeft size={22} />
          </button>
          <span
            className="min-w-0 flex-1 truncate text-[15px] font-semibold leading-none"
            style={{ color: 'var(--text-primary)' }}
            title={selectedEntryData ? getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines) : undefined}
          >
            {selectedEntryData ? getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines) : ''}
          </span>
          {!editMode && (
            <>
              {zoomControlsNode}
              <button
                type="button"
                aria-label="全屏阅读"
                onClick={toggleReaderFullscreen}
                className={TOOLBAR_ICON_BTN_MOBILE}
                style={{ color: 'var(--text-secondary)' }}
                title="全屏阅读">
                <Maximize2 size={16} />
              </button>
              {readerMoreNode}
            </>
          )}
        </header>,
        document.body,
      )}
      {sidebarAsMobileDrawer && (
        <div
          className="fixed inset-0 z-[130]"
          style={{ background: 'rgba(0,0,0,0.48)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
          onClick={() => setMobileDirectoryOpen(false)}
          aria-hidden
        />
      )}

      {/* 左侧：文件树。移动端阅读时转为左侧抽屉，不再用返回按钮打断正文。 */}
      <div ref={sidebarRef} className={sidebarClass}
        style={{
          width: isMobile ? (sidebarAsMobileDrawer ? 'min(86vw, 340px)' : '100%') : `${sidebarWidth}px`,
          minHeight: 0,
          display: sidebarHiddenForMobileDetail ? 'none' : undefined,
          position: sidebarAsMobileDrawer ? 'fixed' : undefined,
          inset: sidebarAsMobileDrawer ? '0 auto 0 0' : undefined,
          zIndex: sidebarAsMobileDrawer ? 140 : undefined,
          height: sidebarAsMobileDrawer ? '100dvh' : undefined,
          maxHeight: sidebarAsMobileDrawer ? '100dvh' : undefined,
          borderRadius: sidebarAsMobileDrawer ? 0 : undefined,
          background: sidebarAsMobileDrawer ? 'var(--overlay-panel-solid)' : undefined,
          backdropFilter: sidebarAsMobileDrawer ? 'blur(22px) saturate(160%)' : undefined,
          WebkitBackdropFilter: sidebarAsMobileDrawer ? 'blur(22px) saturate(160%)' : undefined,
          boxShadow: sidebarAsMobileDrawer ? '28px 0 64px rgba(0,0,0,0.45)' : undefined,
        }}>
        {sidebarAsMobileDrawer && (
          <div
            className="flex shrink-0 items-center justify-between px-4 py-3"
            style={{ borderBottom: '1px solid var(--border-faint)' }}
          >
            <span className="text-[14px] font-semibold text-token-primary">目录</span>
            <button
              type="button"
              onClick={() => setMobileDirectoryOpen(false)}
              className="surface-action flex h-8 w-8 cursor-pointer items-center justify-center rounded-[9px]"
              aria-label="关闭目录"
              title="关闭目录"
            >
              <X size={15} />
            </button>
          </div>
        )}

        {/* 批量操作条：选中条目后浮在侧栏底部，支持批量删除（取消即清空选择） */}
        {selectionActive && onDeleteEntry && (
          <div style={{ position: 'absolute', left: 8, right: 8, bottom: 10, zIndex: 20 }}>
            <BulkActionBar
              count={selectedIds.size}
              onDelete={handleBulkDelete}
              onCancel={clearSelection}
            />
          </div>
        )}

        {/* 顶部只留「搜索 + 筛选」一行：排序 / 标题显示 / 更新时间 / 标签筛选 全部收进筛选面板。
            2026-07-31 用户要求「折叠成一个高级筛选，但尽量减少点击次数，最好一次性完成」——
            所以面板是一屏平铺（不再套二级菜单），点开即可把所有选项一次调完。
            已选中的标签仍在外面留一行 chip，保证「当前正被筛选」这件事不会藏起来。 */}
        <div className="surface-panel-header px-3 py-3">
          {/* 常驻头部内容（分类 chip / 列表标题 / 快速新建等动作）——不属于筛选，不进面板 */}
          {sidebarHeader && <div className="mb-2">{sidebarHeader}</div>}
          <div className="flex items-center gap-1.5">
            <div className="relative flex-1 min-w-0">
              <Search size={13} className="absolute left-3 top-1/2 -translate-y-1/2 text-token-muted" />
              <input
                value={search} onChange={e => handleSearchChange(e.target.value)}
                placeholder="搜索标题或内容…"
                className="h-8 w-full rounded-[9px] pl-8 pr-3 text-[11.5px] outline-none transition-colors"
                style={{
                  background: 'var(--bg-input)',
                  border: '1px solid var(--border-faint)',
                  color: 'var(--text-primary)',
                }}
              />
              {searching && (
                <span className="absolute right-3 top-1/2 -translate-y-1/2">
                  <MapSpinner size={12} />
                </span>
              )}
            </div>
            <div ref={filterAnchorRef} className="shrink-0">
              <button
                onClick={() => setShowFilterPanel(v => !v)}
                className="flex h-8 cursor-pointer items-center gap-1 rounded-[9px] px-2.5 text-[11px] font-semibold transition-colors"
                style={filtersDirty
                  ? { background: 'var(--selection-bg)', border: '1px solid var(--selection-border)', color: 'var(--selection-text)' }
                  : { background: 'var(--bg-input)', border: '1px solid var(--border-faint)', color: 'var(--text-muted)' }}
                title="筛选与显示：排序 / 标题显示 / 更新时间 / 标签">
                <SlidersHorizontal size={12} />
                筛选{selectedTags.size > 0 ? ` · ${selectedTags.size}` : ''}
              </button>
            </div>
          </div>

          {/* 已选标签：留在外面，避免「筛着却看不出在筛」 */}
          {selectedTags.size > 0 && (
            <div className="mt-2 flex items-center gap-1 overflow-x-auto" style={{ paddingBottom: 2 }}>
              {[...selectedTags].map(tag => {
                const c = getTagColor(tag, tagColorMap);
                return (
                  <button key={tag} onClick={() => toggleTag(tag)}
                    className="flex-shrink-0 cursor-pointer rounded-full px-2 text-[10px] font-medium"
                    style={{ height: 20, lineHeight: '20px', color: 'white', background: c.dot, border: `1px solid ${c.dot}` }}
                    title="点击取消该标签筛选">
                    {truncateTagDisplay(tag)} ×
                  </button>
                );
              })}
              <button onClick={() => setSelectedTags(new Set())}
                className="flex-shrink-0 cursor-pointer rounded-full px-1.5 text-[9.5px]"
                style={{ height: 18, lineHeight: '18px', color: 'var(--text-muted)', background: 'var(--bg-input)', border: '1px solid var(--border-faint)' }}
                title="清空标签筛选">
                清空
              </button>
            </div>
          )}

          <AnchoredMenu open={showFilterPanel} onClose={() => setShowFilterPanel(false)}
            anchorRef={filterAnchorRef} minWidth={260}
            className="surface-popover max-h-[70vh] w-[300px] max-w-[92vw] overflow-y-auto rounded-[12px] p-3">
            {sidebarFilters && (
              <div className="mb-3">
                <div className="mb-1.5 text-[11px] font-semibold text-token-primary">排序</div>
                {sidebarFilters}
              </div>
            )}

            <div className="mb-3">
              <div className="mb-1.5 text-[11px] font-semibold text-token-primary">标题显示</div>
              {/* 段控尺寸与排序段控严格一致（p-0.5 容器 + px-2 py-1 + 11px 字），
                  2026-07-31 用户：「这些大小应该一致吧，我偏向小的那个」 */}
              <div className="inline-flex items-center gap-0.5 rounded-[8px] p-0.5" style={{ background: 'rgba(148,163,184,0.10)' }}>
                <button onClick={() => setUseContentTitle(true)}
                  className="cursor-pointer whitespace-nowrap rounded-[6px] px-2 py-1 text-[11px] transition-colors"
                  style={useContentTitle
                    ? { background: 'var(--selection-bg)', color: 'var(--selection-text)', fontWeight: 600 }
                    : { color: 'var(--text-muted)' }}
                  title="用正文第一行作为列表标题">正文标题</button>
                <button onClick={() => setUseContentTitle(false)}
                  className="cursor-pointer whitespace-nowrap rounded-[6px] px-2 py-1 text-[11px] transition-colors"
                  style={!useContentTitle
                    ? { background: 'var(--selection-bg)', color: 'var(--selection-text)', fontWeight: 600 }
                    : { color: 'var(--text-muted)' }}
                  title="用文件名作为列表标题">文件名</button>
              </div>
            </div>

            <label className="mb-3 flex cursor-pointer items-start gap-2 text-[11px] text-token-secondary">
              <input
                type="checkbox"
                checked={showUpdatedTime}
                onChange={(e) => {
                  const next = e.target.checked;
                  setShowUpdatedTime(next);
                  sessionStorage.setItem('doc-browser-show-updated-time', next ? '1' : '0');
                }}
                className="mt-0.5 h-3 w-3 cursor-pointer accent-current"
              />
              <span>
                <span className="block font-semibold text-token-primary">显示更新时间</span>
                <span className="block text-[10px] text-token-muted">默认关闭：时间会占掉标题的可见宽度，需要时再打开。</span>
              </span>
            </label>

            {allTagsRanked.length > 0 && (
              <div>
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="text-[11px] font-semibold text-token-primary">标签</span>
                  {selectedTags.size > 0 && (
                    <button onClick={() => setSelectedTags(new Set())}
                      className="ml-auto cursor-pointer text-[10px] text-token-muted hover-text-primary">清空</button>
                  )}
                </div>
                <div className="flex flex-wrap gap-1">
                  {allTagsRanked.map(tag => {
                    const c = getTagColor(tag, tagColorMap);
                    const active = selectedTags.has(tag);
                    return (
                      <button
                        key={tag}
                        onClick={() => toggleTag(tag)}
                        className="cursor-pointer rounded-full px-2 text-[10px] font-medium transition-all"
                        style={{
                          height: 20,
                          lineHeight: '20px',
                          color: active ? 'white' : c.text,
                          background: active ? c.dot : c.bg,
                          border: `1px solid ${active ? c.dot : c.border}`,
                        }}
                        title={`#${tag}`}
                      >
                        {truncateTagDisplay(tag)}
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </AnchoredMenu>

          {creatingFolder && (
            <div className="flex gap-1.5">
              <input
                value={newFolderName}
                onChange={e => setNewFolderName(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && handleCreateFolder()}
                placeholder="文件夹名称..."
                autoFocus
                className="flex-1 h-7 px-2.5 rounded-[8px] text-[11px] outline-none"
                style={{ background: 'var(--bg-input)', border: '1px solid var(--border-subtle)', color: 'var(--text-primary)' }}
              />
              <button onClick={handleCreateFolder}
                className="h-7 px-2.5 rounded-[8px] text-[10px] font-semibold cursor-pointer"
                style={{ background: 'var(--semantic-warning-soft)', color: 'var(--semantic-warning-text)', border: '1px solid var(--semantic-warning-border)' }}>
                创建
              </button>
            </div>
          )}
        </div>

        {/* 文件树 */}
        <div
          className="flex-1 py-1"
          style={{ minHeight: 0, overflowY: 'auto', overflowX: 'hidden' }}
        >
          {filteredRoots.length === 0 ? (
            <div className="px-3 py-10 flex flex-col items-center gap-3 text-center">
              {search ? (
                <>
                  <div className="h-10 w-10 rounded-full flex items-center justify-center"
                    style={{ background: 'var(--bg-card)' }}>
                    <Search size={18} style={{ color: 'var(--text-muted)' }} />
                  </div>
                  <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                    {searching ? '搜索中...' : '无匹配文件'}
                  </p>
                </>
              ) : (
                <>
                  {/* 空状态引导 — 符合 guided-exploration.md 原则 */}
                  <div className="h-12 w-12 rounded-[14px] flex items-center justify-center relative"
                    style={{
                      background: 'linear-gradient(135deg, rgba(168,85,247,0.12), rgba(59,130,246,0.10))',
                      border: '1px solid rgba(168,85,247,0.18)',
                    }}>
                    <FolderPlus size={20} style={{ color: 'rgba(216,180,254,0.95)' }} />
                  </div>
                  <div className="space-y-1">
                    <p className="text-[12px] font-semibold text-token-primary">
                      还是空的
                    </p>
                    <p className="text-[10.5px] leading-relaxed" style={{ color: 'var(--text-muted)', maxWidth: '220px' }}>
                      把音频/视频/PDF 拖到这里,或点击下方按钮添加第一个文档
                    </p>
                  </div>
                  {(onUploadFile || onCreateDocument) && (
                    <div className="flex items-center gap-1.5 mt-1">
                      {onUploadFile && (
                        <button onClick={onUploadFile}
                          className="text-[10.5px] px-2.5 py-1 rounded-[8px] cursor-pointer transition-all"
                          style={{
                            background: 'rgba(168,85,247,0.14)',
                            border: '1px solid rgba(168,85,247,0.25)',
                            color: 'var(--accent-fg-violet)',
                          }}>
                          上传文件
                        </button>
                      )}
                      {onCreateDocument && (
                        <button onClick={onCreateDocument}
                          className="text-[10.5px] px-2.5 py-1 rounded-[8px] cursor-pointer text-token-muted hover-text-primary"
                          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)' }}>
                          新建文档
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ) : <ProgressiveEntries key={`${search}|${[...selectedTags].join(',')}|${sortMode}`}
            items={displayItems} itemKey={(item, idx) => item.kind === 'header' ? `grp-${item.bucketKey}-${idx}` : item.entry.id}
            revealIndex={displayItems.findIndex(item => item.kind === 'entry' && revealPath.has(item.entry.id))}
            render={(item, idx) => (
            item.kind === 'header' ? (
              <div
                key={`grp-${item.bucketKey}-${idx}`}
                className="flex items-center justify-between"
                style={{
                  fontSize: '10px', fontWeight: 600, letterSpacing: '0.08em', textTransform: 'uppercase',
                  color: 'var(--text-muted)', padding: '12px 12px 5px',
                  borderTop: idx === 0 ? 'none' : '1px solid var(--border-faint)',
                }}
              >
                <span>{item.label}</span>
                <span style={{ fontWeight: 500, letterSpacing: 0, opacity: 0.8 }}>{item.count} 篇</span>
              </div>
            ) : (
            <motion.div
              key={item.entry.id}
              /* layout="position"：拖拽换位 / 置顶 / 切排序时 FLIP 位移动画，行滑到新位置
                 而非瞬移（与列表页卡片同一套「看得见去哪了」反馈）。layout 动画单独给
                 无延迟的 spring——不能吃入场 stagger 的 delay，否则重排像多米诺 */
              layout={search.trim() ? false : 'position'}
              initial={search.trim() ? false : { opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{
                duration: 0.28,
                delay: search.trim() ? 0 : Math.min(idx * 0.018, 0.5),
                ease: [0.25, 0.1, 0.25, 1],
                layout: { type: 'spring', stiffness: 420, damping: 38, delay: 0 },
              }}
            >
            <TreeNode
              entry={item.entry}
              revealPath={revealPath}
              childrenMap={search.trim() && searchResults !== null ? new Map() : (search.trim() || selectedTags.size > 0 ? filteredChildrenMap : childrenMap)}
              depth={0}
              selectedEntryId={selectedEntryId}
              returnEntryId={!selectedEntryId ? lastVisitedEntryId : undefined}
              primaryEntryId={primaryEntryId}
              pinnedEntryIds={pinnedSet}
              folderPrimaryMap={folderPrimaryMap}
              expandedFolders={expandedFolders}
              useContentTitle={useContentTitle}
              showUpdatedTime={showUpdatedTime}
              timeField={timeField}
              contentFirstLines={contentFirstLines}
              contentMatchIds={contentMatchIds}
              reprocessingMap={reprocessingMap}
              sharedEntryIds={sharedEntryIds}
              onToggleFolder={toggleFolder}
              onSelectEntry={handleSelectEntry}
              onContextMenu={handleContextMenu}
              onRequestRename={onRenameEntry ? (entry) => setInlineRenameId(entry.id) : undefined}
              inlineRenameId={inlineRenameId}
              onInlineRenameSubmit={onRenameEntry ? async (entryId, title) => {
                try { await onRenameEntry(entryId, title); } finally { setInlineRenameId(null); }
              } : undefined}
              onInlineRenameCancel={() => setInlineRenameId(null)}
              onShareEntry={onShareEntry}
              onMoveEntry={onMoveEntry}
              onReorderDrop={reorderEnabled ? handleReorderDrop : undefined}
              onOpenSubscription={onOpenSubscription}
              isEntryFresh={isEntryFresh}
              onToggleTag={toggleTag}
              activeTags={selectedTags}
              tagMax={rowTagMax}
              selectedIds={selectedIds}
              onToggleSelect={onDeleteEntry ? toggleSelect : undefined}
              selectionActive={selectionActive}
            />
            </motion.div>
            )
          )} />}
          {searchError && <div role="alert" className="px-3 py-2 text-[11px] text-token-muted">{searchError}</div>}
          {searchResults !== null && searchCursor && <button type="button" disabled={searching}
            className="w-full px-3 py-2 text-[11px] text-token-muted hover-text-primary"
            onClick={() => void loadMoreSearchResults()}>
            {searching ? '正在加载…' : `加载更多搜索结果（已加载 ${searchResults.length} / ${searchTotal}）`}
          </button>}
        </div>
        {/* 根级放置区域 - 允许拖到根级别 */}
        {onMoveEntry && (
          <div
            className="h-2"
            onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
            onDrop={(e) => {
              e.preventDefault();
              const draggedId = e.dataTransfer.getData('text/plain');
              if (draggedId) onMoveEntry(draggedId, null);
            }}
          />
        )}

        {/* 底部统计 */}
        <div
          className="flex items-center gap-1.5 px-3.5 py-2.5 text-[10px]"
          style={{ borderTop: '1px solid var(--border-faint)', color: 'var(--text-muted)' }}
        >
          <FolderOpen size={11} style={{ opacity: 0.7 }} />
          <span className="tabular-nums">{fileCount}</span>
          <span style={{ opacity: 0.8 }}>个文件</span>
        </div>

        {/* 拖拽调整宽度的把手（仅 inset 模式）。cards 模式下双卡片有 12px gap，
            把手挂在 sidebar 内部右边缘会被 overflow-hidden + rounded-xl 剪成孤立小方块，
            视觉怪异。cards 场景以阅读为主，固定宽度足够，故 cards 模式下不渲染。
            移动端单栏布局无需拖拽调宽，故 isMobile 时也不渲染。 */}
        {!isCards && !isMobile && (
          <div
            className="absolute top-0 right-0 h-full w-1 cursor-col-resize group/resize"
            onMouseDown={(e) => {
              e.preventDefault();
              resizeBaseLeftRef.current = sidebarRef.current?.getBoundingClientRect().left ?? 0;
              setResizing(true);
            }}
            style={{ zIndex: 10 }}
          >
            <div
              className="absolute top-0 left-0 h-full transition-all duration-150"
              style={{
                width: resizing ? '2px' : '1px',
                background: resizing ? 'rgba(var(--accent-primary-rgb), 0.6)' : 'transparent',
              }}
            />
            <div className="absolute top-0 left-0 h-full w-1 group-hover/resize:bg-[var(--border-focus)] transition-colors duration-150" />
          </div>
        )}
      </div>

      {/* cards 模式：两卡片之间的可拖拽分隔条（宽 12px，兼作视觉间距）。
          与 inset 模式的 sidebar 内嵌把手共用同一套 resize 逻辑（resizeBaseLeftRef + setResizing）。
          不挂在 sidebar 内部（会被其 overflow-hidden+rounded 裁切），改作独立 flex 兄弟。
          移动端单栏布局无需拖拽分隔条，isMobile 时不渲染。 */}
      {isCards && !isMobile && (
        <div
          className="relative flex-shrink-0 self-stretch group/resize"
          style={{ width: 12, cursor: 'col-resize' }}
          onMouseDown={(e) => {
            e.preventDefault();
            resizeBaseLeftRef.current = sidebarRef.current?.getBoundingClientRect().left ?? 0;
            setResizing(true);
          }}
          title="拖拽调整列表宽度"
        >
          <div
            className="absolute top-0 bottom-0 left-1/2 -translate-x-1/2 rounded-full transition-all duration-150 group-hover/resize:bg-[var(--border-focus)]"
            style={{
              width: resizing ? 3 : 2,
              background: resizing ? 'rgba(var(--accent-primary-rgb), 0.6)' : 'var(--border-faint)',
            }}
          />
        </div>
      )}

      {/* 右侧：文档预览。移动端：占满整宽，仅在「进正文(mobileDetail)」时显示，否则让列表占满。
          全屏时整列经 ReaderColumnFrame createPortal 到 body 铺满视口。 */}
      <ReaderColumnFrame fullscreen={readerFullscreen}>
      <div
        className={`flex-1 min-w-0 flex flex-col overflow-hidden${isCards ? (mobileDetailChromeless ? ' surface-reading' : ' surface-reading rounded-xl') : ''}`}
        style={{ minHeight: 0, display: isMobile && (!mobileDetail || !selectedEntryId) ? 'none' : undefined }}
      >
        {selectedEntryId ? (
          <>
            {/* 阅读头（2026-08-10 用户确认的重构）：
                - 桌面：行1 = 文档标题（替代面包屑；父文件夹作浅色前缀保层级）+ 更新于/更新者；
                        行2 = 主操作图标行。徽标/标签 chips 全部折进「更多」。
                - 移动：标题已上移到 AppShell 顶栏（readerChromeStore 接管），本处只剩单行主操作。
                全屏阅读 = 整页只留内容：整块隐藏，退出走半透明浮动钮；编辑态例外（保存/取消在行2上）。 */}
            {(!readerFullscreen || editMode) && (
            <>
            {!isMobile && !unified && selectedEntryData && (
              <div
                className="flex items-center gap-2 py-2 px-5"
                style={{ borderBottom: '1px solid var(--border-faint)' }}
              >
                {(() => {
                  const parent = selectedEntryData.parentId
                    ? entries.find(e => e.id === selectedEntryData.parentId)
                    : undefined;
                  if (!parent) return null;
                  return (
                    <span
                      className="text-[11px] flex-shrink-0 max-w-[180px] truncate"
                      style={{ color: 'var(--text-muted)' }}
                      title={`所在文件夹：${parent.title}`}
                    >
                      {parent.title} ›
                    </span>
                  );
                })()}
                <span
                  className="min-w-0 truncate text-[14px] font-semibold"
                  style={{ color: 'var(--text-primary)' }}
                  title={getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines)}
                >
                  {getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines)}
                </span>
                {!selectedEntryData.isFolder && (
                  <div className="ml-auto flex items-center gap-3 min-w-0 flex-shrink-0">
                    <span className="text-[10px] whitespace-nowrap" style={{ color: 'var(--text-muted)' }}>
                      更新于 <RelativeTime value={selectedEntryData.updatedAt} fallback="未知时间" title={`最后更新时间：${formatMetaTime(selectedEntryData.updatedAt)}`} />
                    </span>
                    {/* 作者未知时不显示「更新者 未知用户」，减少噪音 */}
                    {selectedEntryData.updatedByName && (
                      <span
                        className="text-[10px] truncate max-w-[160px]"
                        style={{ color: 'var(--text-muted)' }}
                        title={`更新者：${selectedEntryData.updatedByName}`}
                      >
                        更新者 {selectedEntryData.updatedByName}
                      </span>
                    )}
                  </div>
                )}
              </div>
            )}
            {/* 行2：主操作行。移动端非编辑态不渲染——动作全部并入沉浸顶栏一行
                （2026-08-10 用户「还有这么多空间没有利用到」）；编辑态保留（保存/取消在此）。 */}
            {(!immersiveActive || editMode) && (
            <div
              className={unified
                ? 'flex h-12 shrink-0 flex-nowrap items-center gap-1 px-4'
                : `flex items-center gap-2 py-2.5 ${isMobile ? 'px-3 flex-nowrap overflow-x-auto' : 'px-5 flex-wrap'}`}
              data-reader-header={unified ? 'unified' : undefined}
              style={{
                borderBottom: '1px solid var(--border-subtle)',
                scrollbarWidth: isMobile ? 'none' : undefined,
                // 横滑到尽头不把手势链给祖先（iOS 会整页橡皮筋，体感"页面在左右滑"）
                overscrollBehaviorX: isMobile ? 'contain' : undefined,
              }}
            >
              {/* 移动端目录抽屉入口（沉浸态由顶栏/菜单承载，此按钮只在非沉浸或编辑态出现） */}
              {isMobile && (
                <button
                  onClick={() => setMobileDirectoryOpen(true)}
                  className={`${TOOLBAR_ICON_BTN_MOBILE} hover:opacity-80`}
                  style={{ background: 'var(--bg-input)', border: '1px solid var(--border-faint)', color: 'var(--text-secondary)' }}
                  aria-label="打开目录"
                  title="打开目录"
                >
                  <PanelLeftOpen size={15} />
                </button>
              )}
              {/* 阅读区返回按钮：返回当前空间的文档列表（上一层），仅调用方传 onBackToList 才显示 */}
              {onBackToList && !isMobile && (
                <button
                  onClick={onBackToList}
                  aria-label="返回列表"
                  className={unified ? `${TOOLBAR_ICON_BTN} hover-bg-soft` : `${TOOLBAR_BTN} hover:opacity-80`}
                  style={unified ? quietToolStyle : { background: 'var(--bg-input)', border: '1px solid var(--border-faint)', color: 'var(--text-secondary)' }}
                  title="返回文档列表"
                >
                  <ChevronLeft size={unified ? 16 : 12} />{unified ? null : ' 返回列表'}
                </button>
              )}
              {/* 单行头部：标题 + 元信息就住在这一行里，占掉剩余宽度，把动作推到行尾 */}
              {unified && selectedEntryData && (
                <div className="mr-3 flex min-w-0 flex-1 items-center gap-2.5">
                  {(() => {
                    const parent = selectedEntryData.parentId
                      ? entries.find(e => e.id === selectedEntryData.parentId)
                      : undefined;
                    const title = getDisplayTitle(selectedEntryData, useContentTitle, contentFirstLines);
                    return (
                      <h1
                        className="m-0 min-w-0 truncate text-[15px] font-semibold text-token-primary"
                        title={parent ? `${parent.title} / ${title}` : title}
                      >
                        {title}
                      </h1>
                    );
                  })()}
                  {!selectedEntryData.isFolder && (
                    <div className="hidden min-w-0 shrink-[4] items-center gap-2.5 overflow-hidden whitespace-nowrap text-[12px] text-token-muted xl:flex">
                      {unifiedHeader?.meta}
                      <span className="shrink-0">
                        更新于 <RelativeTime value={selectedEntryData.updatedAt} fallback="未知时间" title={`最后更新时间：${formatMetaTime(selectedEntryData.updatedAt)}`} />
                      </span>
                      {selectedEntryData.updatedByName && (
                        <span className="truncate" title={`更新者：${selectedEntryData.updatedByName}`}>{selectedEntryData.updatedByName}</span>
                      )}
                    </div>
                  )}
                </div>
              )}
              {/* 批次 D：划词评论开关按钮（移动端折进「更多」菜单，不占工具栏位） */}
              {trackedEntryForComments && !isMobile && (
                <button
                  onClick={() => setInlineCommentsOpen(true)}
                  // 图标化：无评论时纯图标方钮；有评论时图标 + 数字（数字是关键信息，不能丢）
                  className={`${commentCount > 0 ? TOOLBAR_BTN : TOOLBAR_ICON_BTN}${unified ? ' hover-bg-soft' : ''}`}
                  style={unified ? quietToolStyle : {
                    background: 'rgba(168,85,247,0.08)',
                    border: '1px solid rgba(168,85,247,0.18)',
                    color: 'var(--accent-fg-violet)',
                  }}
                  title={commentCount > 0 ? `已有 ${commentCount} 条评论 — 点击查看 / 添加` : '划词评论 — 选中文本后浮起「添加评论」'}
                >
                  <MessageSquareText size={13} />
                  {commentCount > 0 ? commentCount : null}
                </button>
              )}
              {/* 收起/展开右侧栏（本页章节 / 批注栏），给正文让宽 */}
              {selectedEntryId && !entries.find(e => e.id === selectedEntryId)?.isFolder && tocContent && !isMobile && (
                <button
                  onClick={toggleRightPanel}
                  className={unified ? `${TOOLBAR_ICON_BTN} hover-bg-soft` : TOOLBAR_BTN}
                  aria-pressed={!rightPanelCollapsed}
                  aria-label={rightPanelCollapsed ? '显示本页章节' : '收起本页章节'}
                  style={unified ? (rightPanelCollapsed ? quietToolStyle : { ...quietToolStyle, color: 'var(--text-primary)', background: 'var(--bg-card-hover)' }) : {
                    background: rightPanelCollapsed ? 'var(--nested-block-bg)' : 'var(--selection-bg)',
                    border: `1px solid ${rightPanelCollapsed ? 'var(--nested-block-border)' : 'var(--selection-border)'}`,
                    color: rightPanelCollapsed ? 'var(--text-muted)' : 'var(--selection-text)',
                  }}
                  title={rightPanelCollapsed ? '显示本页章节 / 批注栏' : '收起本页章节 / 批注栏'}>
                  <PanelRight size={unified ? 14 : 12} />{unified ? null : ` ${rightPanelCollapsed ? '章节' : '收起'}`}
                </button>
              )}
              {/* 非沉浸移动端：字号控件仍在工具栏行 */}
              {isMobile && !immersiveActive && zoomControlsNode}
              {/* 全屏阅读（CSS 全屏覆盖层，ESC / 再点一次退出）。沉浸态移动端入口在沉浸顶栏。 */}
              {selectedEntryId && (!isMobile || !immersiveActive) && !entries.find(e => e.id === selectedEntryId)?.isFolder && (
                <button
                  onClick={toggleReaderFullscreen}
                  className={isMobile ? TOOLBAR_ICON_BTN_MOBILE : `${TOOLBAR_ICON_BTN}${unified ? ' hover-bg-soft' : ''}`}
                  aria-label={readerFullscreen ? '退出全屏' : '全屏阅读'}
                  style={unified && !readerFullscreen ? quietToolStyle : {
                    background: readerFullscreen ? 'var(--selection-bg)' : 'var(--bg-card)',
                    border: `1px solid ${readerFullscreen ? 'var(--selection-border)' : 'var(--border-subtle)'}`,
                    color: readerFullscreen ? 'var(--selection-text)' : 'var(--text-muted)',
                  }}
                  title={readerFullscreen ? '退出全屏（ESC）' : '全屏阅读（ESC 退出）'}>
                  {readerFullscreen ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
                </button>
              )}
              {/* 编辑/保存按钮（仅对可编辑类型显示） */}
              {(() => {
                const sel = entries.find(e => e.id === selectedEntryId);
                if (!sel || sel.isFolder || !onSaveContent) return null;
                const cfg = getFileTypeConfig(sel.title, sel.contentType);
                if (!cfg.editable) return null;
                return (
                  <div className="flex items-center gap-1.5">
                    {editMode ? (
                      <>
                        {/* Markdown：富文本（所见即所得）/ 源码（支持 [[ 自动补全）双模式 */}
                        {getFileTypeConfig(sel.title, sel.contentType).label === 'Markdown' && (
                          <button
                            onClick={() => setMdEditRich((v) => !v)}
                            className={TOOLBAR_BTN}
                            style={{ background: 'rgba(168,85,247,0.08)', border: '1px solid rgba(168,85,247,0.18)', color: 'var(--accent-fg-violet)' }}
                            title={mdEditRich ? '切换到源码模式（支持 [[ 引用自动补全）' : '切换到富文本（所见即所得）'}>
                            {mdEditRich ? '源码' : '富文本'}
                          </button>
                        )}
                        <button
                          onClick={async () => {
                            if (!selectedEntryId) return;
                            setSaving(true);
                            try {
                              const ok = await commitLocalSave(selectedEntryId, editContent);
                              if (ok) setEditMode(false);
                            } finally {
                              setSaving(false);
                            }
                          }}
                          disabled={saving}
                          className={TOOLBAR_BTN}
                          style={{ background: 'rgba(34,197,94,0.1)', border: '1px solid rgba(34,197,94,0.2)', color: 'var(--accent-fg-success)' }}>
                          {saving ? <MapSpinner size={12} color="rgba(34,197,94,0.9)" /> : <Save size={12} />}
                          保存
                        </button>
                        <button
                          onClick={() => setEditMode(false)}
                          className={TOOLBAR_BTN}
                          style={{ background: 'var(--bg-card)', border: '1px solid var(--border-subtle)', color: 'var(--text-muted)' }}>
                          <X size={12} /> 取消
                        </button>
                      </>
                    ) : !isMobile ? (
                      <button
                        onClick={() => { setEditContent(preview?.text ?? ''); setEditMode(true); }}
                        className={`${TOOLBAR_ICON_BTN}${unified ? ' hover-bg-soft' : ''}`}
                        aria-label="编辑文档"
                        style={unified ? quietToolStyle : { background: 'var(--selection-bg)', border: '1px solid var(--selection-border)', color: 'var(--selection-text)' }}
                        title="编辑文档">
                        <Pencil size={13} />
                      </button>
                    ) : null}
                  </div>
                );
              })()}
              {/* 「更多」置尾（沉浸态移动端渲染在沉浸顶栏，共享同一节点） */}
              {unified && !editMode && unifiedHeader?.actions && (
                <div className="ml-2 flex shrink-0 items-center gap-1.5">{unifiedHeader.actions}</div>
              )}
              {(!isMobile || !immersiveActive) && readerMoreNode}
            </div>
            )}
            </>
            )}
            {/* 全屏沉浸态：半透明浮动退出钮（fixed 挂在 portal 树内，z 高于全屏覆盖层） */}
            {readerFullscreen && !editMode && (
              <button
                type="button"
                onClick={toggleReaderFullscreen}
                aria-label="退出全屏"
                title="退出全屏（ESC）"
                className="fixed inline-flex items-center justify-center rounded-full cursor-pointer transition-opacity active:opacity-70"
                style={{
                  top: 'calc(env(safe-area-inset-top, 0px) + 10px)',
                  right: 12,
                  zIndex: 130,
                  width: 38,
                  height: 38,
                  background: 'color-mix(in srgb, var(--bg-elevated) 68%, transparent)',
                  backdropFilter: 'blur(10px)',
                  WebkitBackdropFilter: 'blur(10px)',
                  border: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)',
                }}
              >
                <Minimize2 size={16} />
              </button>
            )}
            {/* 内容区 + 右侧本页章节导航（F1）。 */}
            <div className="flex-1 flex min-w-0 relative" style={{
              minHeight: 0,
              // 录音自带一套配色（recording-design-palette），底下再垫一层半透明灰，两套灰叠在一起就脏了
              background: unified || recordingReader ? 'transparent' : 'var(--bg-card)',
            }}>
              {/* 内容列包裹：让进度条 absolute 限定在本列宽度内，不跨到右侧 TOC 列（Bugbot Low） */}
              <div className="flex-1 min-w-0 relative flex flex-col" style={{ minHeight: 0 }}>
              {/* 阅读进度条（仅正文预览态）；切文档时按 key 重挂归零 */}
              {!editMode && !contentLoading && !recordingWorkbench && (
                <ReadingProgressBar key={selectedEntryId} scrollRef={contentAreaRef} />
              )}
              {/* 订阅/同步文档警示：该文档由外部源定期自动拉取，手动修改可能被下次同步覆盖。
                  改动会留存到历史版本可恢复，但仍提前提醒用户，避免「插入配图后被同步覆盖」的困惑。 */}
              {selectedEntryData && !selectedEntryData.isFolder && onSaveContent && (() => {
                // GitHub 目录同步的子文档 sourceType=subscription，但 metadata 带 github_* 标识；
                // 纯 RSS/URL 订阅只有 sourceType=subscription。父级配置才是 github_directory。
                const st = selectedEntryData.sourceType;
                const meta = selectedEntryData.metadata ?? {};
                const isGithub = st === 'github_directory' || Object.keys(meta).some(k => k.startsWith('github_'));
                const isSub = isGithub || st === 'subscription' || !!selectedEntryData.syncStatus;
                if (!isSub) return null;
                const src = isGithub ? '每日从 GitHub 仓库自动同步' : '定期从订阅源自动拉取更新';
                return (
                  <div
                    className="shrink-0 flex items-start gap-2 mx-6 mt-3 px-3 py-2 rounded-[8px] text-[11.5px] leading-relaxed"
                    style={{ background: 'var(--semantic-warning-soft)', border: '1px solid var(--semantic-warning-border)', color: 'var(--semantic-warning-text)' }}>
                    <AlertTriangle size={14} className="shrink-0 mt-0.5" />
                    <span>
                      此文档{src}，<b>手动修改（含插入配图）可能在下次同步时被远端内容覆盖</b>。
                      你的每次改动都会留存到「历史版本」，被覆盖后可一键恢复。
                    </span>
                  </div>
                );
              })()}
              <div
                ref={contentAreaRef}
                className={`flex-1 min-w-0 relative ${recordingWorkbench ? 'flex flex-col' : `${isMobile ? 'px-4' : 'px-6'} py-4`}`
                  // 就地 diff 的着色挂在容器类上：正文里的 <ins>/<del> 会被 sanitize 剥掉 class，
                  // 只能由容器按标签选择（styles/doc-diff.css）。
                  // 流式期间额外挂 --streaming：原文只是「正在被替换」，还没被删掉，
                  // 此时全篇红删除线会让人以为内容已经没了（2026-08-25 用户对着截图说「什么雷霆布局」）。
                  // 那一档按 ChatGPT canvas 的做法：原文整体压灰，新内容照常蓝色长出来。
                  + (rewriteDiff ? ' doc-inline-diff' : '')
                  + (rewrite?.phase === 'streaming' ? ' doc-inline-diff--streaming' : '')}
                style={{ minHeight: 0, overflowY: recordingWorkbench ? 'hidden' : 'auto', overscrollBehavior: 'contain' }}
              >
                {/* 生成产物（转录笔记/字幕/再加工）→ 来源文件快速跳转：
                    从笔记一键回到源音频/源文档（2026-07-13 用户确认交互） */}
                {!contentLoading && !editMode && selectedEntryData && (() => {
                  const srcId = selectedEntryData.metadata?.source_entry_id;
                  if (!srcId) return null;
                  const srcEntry = entries.find(e => e.id === srcId);
                  if (!srcEntry) return null;
                  const isAudioSrc = (srcEntry.contentType ?? '').toLowerCase().startsWith('audio/');
                  return (
                    <button
                      onClick={() => handleSelectEntry(srcId)}
                      className="mb-3 flex max-w-full cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-[11.5px] font-semibold transition-colors hover-bg-soft"
                      style={{
                        // 无紫色（设计稿硬约束）：来源文件与录音结果同屏，配色必须一致
                        background: 'var(--bg-elevated)',
                        border: '1px solid var(--border-faint)',
                        color: 'var(--text-secondary)',
                      }}
                      title="打开来源文件">
                      {isAudioSrc ? <AudioLines size={12} className="shrink-0" /> : <FileText size={12} className="shrink-0" />}
                      <span className="truncate">来源文件：{srcEntry.title}</span>
                      <ChevronRight size={12} className="shrink-0" />
                    </button>
                  );
                })()}

                {/* 录音转录入口卡（Notion 式）：音/视频条目正文顶部常驻——
                    未转录时给「开始转录」主按钮，已转录时给「查看转录笔记」直达 */}
                {!contentLoading && !editMode && selectedEntryData && canTranscribe(selectedEntryData)
                  && (onTranscribe || selectedEntryData.metadata?.transcribe_entry_id) && (
                  /* 工作台里这张卡不参与滚动：封顶高度，别让一张状态卡把原文挤没 */
                  <div className={recordingWorkbench ? 'max-h-[40%] shrink-0 overflow-y-auto px-5 empty:hidden [&>*]:mb-0! [&>*]:mt-3!' : 'contents'}>
                  <TranscribeStatusCard
                    hideWhenSettled={recordingWorkbench}
                    currentEntryId={selectedEntryData.id}
                    noteEntryId={selectedEntryData.metadata?.transcribe_entry_id}
                    subtitleEntryId={selectedEntryData.metadata?.subtitle_entry_id}
                    activeRun={transcribeRun}
                    lastFailure={transcribeFailure}
                    audioTitle={selectedEntryData.title}
                    audioSizeLabel={formatFileSizeLabel(selectedEntryData.fileSize)}
                    /* 录制日期（稿面 cap-A4/A5 编在音频卡标题里）：条目自己的创建时刻，不另造 */
                    audioDateLabel={selectedEntryData.createdAt
                      ? new Date(selectedEntryData.createdAt).toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' })
                      : null}
                    transcriptPreview={transcribeRun?.transcriptPreview}
                    generatedSentences={transcribeRun?.transcriptSentenceCount}
                    /*
                      转录跑完那条绿卡（稿面 v2-S3 / cap-S5）的口径全部数自这份原文本身：
                      句数、说话人数、有没有纪要与待办。数不出来（还没加载到原文）就传 null，
                      卡片不出现——不摆一个「132 句」的示例数。
                    */
                    completion={transcriptNoteMd ? describeTranscriptOutcome(transcriptNoteMd) : null}
                    onOpenServiceStatus={() => navigate('/notifications')}
                    /*
                      正在重新整理时点名到具体那一种（稿面 cap-S6）。名字来自笔记条目上
                      记着的整理方式，不在这里另抄一份清单——清单是后端注册表。
                    */
                    organizeStyleLabel={transcribeStyleNames[
                      String(selectedEntryData.metadata?.transcribe_style_key ?? '')
                    ] ?? null}
                    // 「重新录制」走的就是这个库的录音入口，不另开一条路径
                    onReRecord={onQuickRecord ?? onUploadAudio}
                    // 「下载音频」用的是这条音频真实的下载地址；没加载到就不给按钮
                    onDownloadAudio={preview?.fileUrl ? () => {
                      const link = document.createElement('a');
                      link.href = preview.fileUrl!;
                      link.download = selectedEntryData.title || '录音';
                      document.body.appendChild(link);
                      link.click();
                      link.remove();
                    } : undefined}
                    /*
                      「复制原文」（稿面 cap-S8）：整理挂了但原文好好的，先把原文拿走自己整理。
                      拿不到原文就不给这颗按钮——不给一个点了什么都不发生的出口。
                    */
                    onCopyTranscript={transcriptNoteMd
                      ? () => {
                        void navigator.clipboard?.writeText(transcriptNoteMd).then(
                          () => toast.success('原文已复制'),
                          () => toast.error('复制失败，请手动选中原文复制'),
                        );
                      }
                      : undefined}
                    // 「联系支持」（稿面 cap-S10）落到缺陷智能体：那是这套系统里真实的报障入口
                    onContactSupport={() => navigate('/defect-agent')}
                    onEnterResult={onOpenRecordingResult
                      ? () => onOpenRecordingResult(selectedEntryData.id)
                      : undefined}
                    onPlayRequest={requestRecordingPlay}
                    onStart={onTranscribe ? (styleKey) => onTranscribe(selectedEntryData.id, styleKey) : undefined}
                    onOpenNote={(noteId) => handleSelectEntry(noteId)}
                    onRestyle={onRestyleTranscribe ? () => onRestyleTranscribe(selectedEntryData.id) : undefined}
                  />
                  </div>
                )}
                {contentLoading ? (
                  <MapSectionLoader text="加载文档内容…" />
                ) : editMode ? (
                  (() => {
                    const selEntry = entries.find(e => e.id === selectedEntryId);
                    const isMd = !!selEntry && getFileTypeConfig(selEntry.title, selEntry.contentType).label === 'Markdown';
                    if (isMd && mdEditRich) {
                      const colorMode = typeof document !== 'undefined' && document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
                      return (
                        <div data-color-mode={colorMode} className="h-full" style={{ minHeight: 0 }}>
                          <Suspense fallback={<MapSectionLoader text="加载编辑器…" />}>
                            <MDEditor
                              value={editContent}
                              onChange={(v) => setEditContent(v ?? '')}
                              height="100%"
                              // 移动端屏幕放不下双栏 live（源码+预览各挤成一条窄柱，没法编辑，
                              // 2026-07-13 用户截图反馈）→ 单栏编辑，预览走保存后的阅读态
                              preview={isMobile ? 'edit' : 'live'}
                              components={{ preview: (source) => <MarkdownViewer content={source} compact /> }}
                              visibleDragbar={false}
                            />
                          </Suspense>
                        </div>
                      );
                    }
                    return (
                  <>
                    <textarea
                      ref={editTextareaRef}
                      value={editContent}
                      onChange={(e) => setEditContent(e.target.value)}
                      spellCheck={false}
                      className="w-full h-full min-h-[400px] resize-none outline-none text-[13px] font-mono leading-relaxed"
                      style={{
                        background: 'var(--bg-input)',
                        border: '1px solid var(--border-subtle)',
                        borderRadius: '8px',
                        padding: '12px 16px',
                        color: 'var(--text-primary)',
                      }}
                      placeholder={autocompleteStoreId ? '输入正文，可写 [[标题]] 引用其他文档（试试 [[ 自动补全）...' : '在此编辑文档内容...'}
                    />
                    {autocompleteStoreId && (
                      <WikilinkAutocomplete
                        textareaRef={editTextareaRef}
                        value={editContent}
                        storeId={autocompleteStoreId}
                        onInsert={(next, cursor) => {
                          setEditContent(next);
                          // 异步把光标定位到插入后
                          window.setTimeout(() => {
                            const ta = editTextareaRef.current;
                            if (ta) {
                              ta.focus();
                              ta.setSelectionRange(cursor, cursor);
                            }
                          }, 0);
                        }}
                      />
                    )}
                  </>
                    );
                  })()
                ) : (preview
                      || selectedEntryData?.sourceType === 'github_directory'
                      || selectedEntryData?.contentType === 'application/x-github-directory') ? (
                  <FilePreview
                    entry={selectedEntryData}
                    // 逐句修改会话期间渲染的是「带标记的改动版」正文（未落库，撤销即还原）
                    preview={previewForRender}
                    // 移动端内容区 px-4（16px）：HTML 报告纸面用负 margin 抵消它满铺卡片宽
                    htmlBleedX={16}
                    // 字号档位只在移动端生效：桌面无调节控件，若把移动端的档位带过去
                    // 会放大后无处重置（Codex P2）——桌面恒传 1
                    htmlZoom={isMobile ? htmlZoom : 1}
                    transcriptNoteMd={transcriptNoteMd}
                    fillHeight={recordingWorkbench}
                    // 工作台里外层不滚，底部插槽（反向链接等）得跟着原文那一列一起滚
                    transcriptFooter={recordingWorkbench && contentFooter && selectedEntryId ? contentFooter(selectedEntryId) : undefined}
                    onSaveTranscriptNote={audioNoteId && onSaveContent ? async (nextNoteMd) => {
                      const saved = audioNoteId === selectedEntryData?.id
                        ? await commitLocalSave(audioNoteId, nextNoteMd)
                        : await onSaveContent(audioNoteId, nextNoteMd).then(() => true).catch(() => false);
                      if (saved) setTranscriptNoteMd(nextNoteMd);
                      return saved;
                    } : undefined}
                    onAskRecording={selectedEntryData && onAskRecording
                      ? () => onAskRecording(selectedEntryData.id)
                      : undefined}
                    onRestyleTranscript={onRestyleTranscribe && selectedEntryData
                      ? () => onRestyleTranscribe(selectedEntryData.id)
                      : undefined}
                  />
                ) : (
                  <div className="flex flex-col items-center justify-center h-full text-center text-gray-400 gap-2">
                    <FolderOpen size={48} className="opacity-20 mb-2" />
                    <p className="text-[13px]">{selectedEntryData?.isFolder ? '这是一个目录' : '无法预览该文件'}</p>
                  </div>
                )}
                {/* 内容底部插槽：阅读态 + 非文件夹 + 选中条目 时挂载（如反向链接面板） */}
                {!editMode && !contentLoading && !recordingWorkbench && contentFooter && selectedEntryId && !selectedEntryData?.isFolder && (
                  <div style={{ marginTop: 8 }}>
                    {contentFooter(selectedEntryId)}
                  </div>
                )}
                {/* 划词选中时的浮层动作条——评论按钮仅有评论权限时出现（只读访客不弹，
                    避免写了提交才 403，Codex P2）；AI 改写/配图按钮仅可写 + 文本类条目时出现 */}
                {liveSelection && !composer && !aiPopover && !imagePopover && !rewrite && !editMode
                  && (commentsCanCreate || selectionAiAvailable) && (
                  <SelectionActionPopover
                    selection={liveSelection}
                    onAddComment={commentsCanCreate ? () => {
                      // 就地输入：在选区旁展开 composer，不再甩到右侧抽屉。
                      // 捕获选区所有 client rect（多行选区需要多个矩形）用于保留高亮覆盖层：
                      // 浮层拿 focus 后浏览器选区被清，PendingSelectionHighlight 兜底高亮不消失
                      const snap = captureSelectionSnapshot();
                      if (!snap) return;
                      setComposer(snap);
                      clearLiveSelection();
                    } : undefined}
                    onAiRewrite={selectionAiAvailable ? () => {
                      const snap = captureSelectionSnapshot();
                      if (!snap) return;
                      // 能安全整段替换 → 走「逐句修改」：改动就地长在正文里，采纳前不落库。
                      // 定位不了 / 选区卡在链接标记内部 → 退回老浮层（那里还能插入到原文后 / 复制），
                      // 不硬把 diff 画到一个指认不了的位置（selectionEdit.ts 的一贯口径）。
                      const body = selectionRawContent ?? '';
                      const range = resolveSelectionRange(body, snap.sel);
                      if (range && isReplaceSafe(body, range)) {
                        setRewrite({
                          entryId: snap.entryId,
                          sel: snap.sel,
                          range,
                          original: body.slice(range.start, range.end),
                          rect: snap.rect,
                          rects: snap.rects,
                          phase: 'prompt',
                          actionKey: '',
                          text: '',
                          startedAt: Date.now(),
                          applying: false,
                        });
                      } else {
                        setAiPopover(snap);
                      }
                      clearLiveSelection();
                    } : undefined}
                    onAiImage={selectionAiAvailable ? () => {
                      const snap = captureSelectionSnapshot();
                      if (!snap) return;
                      setImagePopover({ entryId: snap.entryId, sel: snap.sel, rects: snap.rects });
                      clearLiveSelection();
                    } : undefined}
                  />
                )}
                {/* 逐句修改：划词后原地问「想怎么改」（正文此时还没动） */}
                {rewrite && rewrite.phase === 'prompt' && !editMode && (
                  <>
                    <PendingSelectionHighlight rects={rewrite.rects} scrollRef={contentAreaRef} />
                    <SelectionRewritePrompt
                      anchorRect={rewrite.rect}
                      scrollRef={contentAreaRef}
                      selectedText={rewrite.sel.selectedText}
                      onSubmit={runRewrite}
                      onClose={discardRewrite}
                    />
                  </>
                )}
                {/* 逐句修改：改动已就地长在正文里 → 只剩操作条（撤销 / 采纳）。
                    这里不再画选区高亮：正文里的 del/ins 着色本身就是「选了哪段、改了什么」 */}
                {rewrite && rewrite.phase !== 'prompt' && (rewriteDiff || rewrite.applying) && !editMode && (
                  <InlineDiffReviewBar
                    scrollRef={contentAreaRef}
                    phase={rewrite.phase}
                    model={rewrite.model}
                    added={(rewriteDiff ?? lastDiffStatsRef.current).added}
                    removed={(rewriteDiff ?? lastDiffStatsRef.current).removed}
                    codeChangeUnmarked={(rewriteDiff ?? lastDiffStatsRef.current).codeChangeUnmarked}
                    startedAt={rewrite.startedAt}
                    errorMsg={rewrite.errorMsg}
                    applying={rewrite.applying}
                    onAccept={acceptRewrite}
                    onDiscard={discardRewrite}
                    onRetry={() => setRewrite((s) => (s ? { ...s, phase: 'prompt', text: '', errorMsg: undefined } : s))}
                    onStop={() => {
                      cancelRewriteStream();
                      const text = stripOuterFence(rewriteTextRef.current).trim();
                      setRewrite((s) => (s
                        ? text
                          ? { ...s, phase: 'review', text }
                          : { ...s, phase: 'prompt', text: '' }
                        : s));
                    }}
                  />
                )}
                {/* 行内评论高亮 + 气泡：把他人评论锚回正文，边读边可见。始终内联呈现；
                    点击气泡走 onActivate 打开右侧批注栏（mode="margin" → 不就地展开卡片）。
                    就地 diff 期间不挂：正文文本已临时改变，按原文搜索的锚点会画到错位置 */}
                {!editMode && !contentLoading && !rewriteDiff && tocContent && inlineCommentItems.length > 0 && (
                  <InlineCommentOverlay
                    containerRef={contentAreaRef}
                    comments={inlineCommentItems}
                    reflowKey={`${selectedEntryId ?? ''}:${preview?.text?.length ?? 0}`}
                    mode="margin"
                    hoveredKey={hoveredCommentKey}
                    activeKey={activeCommentKey}
                    onActivate={handleActivateComment}
                    canCreate={commentsCanCreate}
                    canDelete={canDeleteComment}
                    onCreate={handleCreateComment}
                    onDelete={handleDeleteComment}
                  />
                )}
                {/* 划词后就地输入浮层（createPortal 到 body）。!editMode 守卫：进入编辑模式
                    后正文被 textarea 替换，原选区 rect 与现内容已经对不上，浮层和高亮覆盖层
                    必须同时收掉，否则旧覆盖层会飘在 textarea 上（Bugbot Medium） */}
                {composer && !editMode && (
                  <>
                    {/* 保留正文里的选区高亮：textarea 拿 focus 后浏览器选区会消失，
                        用 fixed 覆盖层模拟选区颜色，跟随滚动；用户写到一半依然能看到选了哪段 */}
                    <PendingSelectionHighlight rects={composer.rects} scrollRef={contentAreaRef} />
                    <InlineCommentComposer
                      selectedText={composer.sel.selectedText}
                      anchorRect={composer.rect}
                      scrollRef={contentAreaRef}
                      onSubmit={(content) => handleCreateComment({
                        selectedText: composer.sel.selectedText,
                        contextBefore: composer.sel.contextBefore,
                        contextAfter: composer.sel.contextAfter,
                        startOffset: composer.sel.startOffset,
                        endOffset: composer.sel.endOffset,
                        content,
                      }, composer.entryId)}
                      onClose={() => setComposer(null)}
                    />
                  </>
                )}
                {/* 划词 AI 改写浮层（流式生成 + diff 预览 + 替换/插入）。
                    canReplace 每次渲染按"当前正文"实时算（不在打开时冻结），正文变化后
                    按钮可用性即时跟上（Bugbot Medium：stale canReplace）；并叠加
                    isReplaceSafe 守卫（选区落在 wikilink/链接标记内部时禁替换） */}
                {aiPopover && !editMode && (() => {
                  const aiBody = selectionRawContent ?? '';
                  const aiRange = resolveSelectionRange(aiBody, aiPopover.sel);
                  const canReplaceNow = !!aiRange && isReplaceSafe(aiBody, aiRange);
                  return (
                    <>
                      <PendingSelectionHighlight rects={aiPopover.rects} scrollRef={contentAreaRef} />
                      <SelectionAiPopover
                        entryId={aiPopover.entryId}
                        anchor={aiPopover.sel}
                        anchorRect={aiPopover.rect}
                        scrollRef={contentAreaRef}
                        canReplace={canReplaceNow}
                        onApply={(mode, text) => applySelectionAiEdit(aiPopover, mode, text)}
                        onClose={() => setAiPopover(null)}
                      />
                    </>
                  );
                })()}
                {/* 划词配图浮层（真实视觉创作 mini 面板，生成后插入选区段落之后） */}
                {imagePopover && !editMode && (
                  <>
                    <PendingSelectionHighlight rects={imagePopover.rects} scrollRef={contentAreaRef} />
                    <SelectionImagePopover
                      docTitle={selectedEntryData?.title ?? ''}
                      docContent={(selectionRawContent ?? '').slice(0, 40000)}
                      selectedText={imagePopover.sel.selectedText}
                      onInsertImage={handleInsertSelectionImage}
                      onClose={() => setImagePopover(null)}
                    />
                  </>
                )}
              </div>
              </div>
              {/* 右侧栏：margin 布局且有评论 → 批注栏常驻（取代 TOC）；否则 → 本页章节导航。
                  移动端单栏阅读不挂右侧 TOC（否则又把正文挤窄），isMobile 时隐藏 DocToc。
                  rightPanelCollapsed 时整列收起，给正文让宽（工具栏「收起/章节」切换）。 */}
              {!rightPanelCollapsed && (() => {
                // 点开某条评论 → 批注栏展开（commentPanelOpen，与激活线程解耦）；否则维持本页章节导航
                const showMargin = commentPanelOpen && !contentLoading && !editMode
                  && !!tocContent && inlineCommentItems.length > 0;
                if (showMargin) {
                  if (isMobile) {
                    return typeof document !== 'undefined' ? createPortal(
                      <>
                        <div
                          className="fixed inset-0 z-[150]"
                          style={{ background: 'rgba(0,0,0,0.46)', backdropFilter: 'blur(8px)', WebkitBackdropFilter: 'blur(8px)' }}
                          onClick={() => { setCommentPanelOpen(false); setActiveCommentKey(null); }}
                          aria-hidden
                        />
                        <div
                          className="fixed inset-x-0 bottom-0 z-[151] overflow-hidden rounded-t-[22px]"
                          style={{
                            height: 'min(76dvh, 620px)',
                            border: '1px solid var(--border-subtle)',
                            borderBottom: 0,
                            boxShadow: '0 -24px 64px rgba(0,0,0,0.42)',
                          }}
                          onClick={(e) => e.stopPropagation()}
                        >
                          <InlineCommentMargin
                            comments={inlineCommentItems}
                            canCreate={commentsCanCreate}
                            canDelete={canDeleteComment}
                            hoveredKey={hoveredCommentKey}
                            activeKey={activeCommentKey}
                            onHoverKey={setHoveredCommentKey}
                            onActivate={handleActivateComment}
                            onCreate={handleCreateComment}
                            onDelete={handleDeleteComment}
                            onClose={() => { setCommentPanelOpen(false); setActiveCommentKey(null); }}
                            width="100%"
                            variant="sheet"
                            expandAll
                          />
                        </div>
                      </>,
                      document.body,
                    ) : null;
                  }
                  return (
                    <InlineCommentMargin
                      comments={inlineCommentItems}
                      canCreate={commentsCanCreate}
                      canDelete={canDeleteComment}
                      hoveredKey={hoveredCommentKey}
                      activeKey={activeCommentKey}
                      onHoverKey={setHoveredCommentKey}
                      onActivate={handleActivateComment}
                      onCreate={handleCreateComment}
                      onDelete={handleDeleteComment}
                      onClose={() => { setCommentPanelOpen(false); setActiveCommentKey(null); }}
                    />
                  );
                }
                return (!contentLoading && !editMode && tocContent && !isMobile) ? (
                  <DocToc content={tocContent} scrollContainerRef={contentAreaRef} />
                ) : null;
              })()}
              {/* 激活批注的牵引连线（active-only，业界 Word/Figma 做法）：批注栏展开且有激活项才出现 */}
              {commentPanelOpen && !isMobile && !rightPanelCollapsed && !editMode && !contentLoading
                && tocContent && inlineCommentItems.length > 0 && activeCommentKey && (
                <InlineCommentConnector activeKey={activeCommentKey} color={threadColor(activeCommentKey)} boundsRef={contentAreaRef} />)}
            </div>
          </>
        ) : (
          <>
          {/* 没选文档时头部仍在原位：动作不该随选中状态跳来跳去 */}
          {unified && unifiedHeader?.actions && (
            <div className="flex h-12 shrink-0 items-center justify-end gap-1.5 px-4" style={{ borderBottom: '1px solid var(--border-subtle)' }}>
              {unifiedHeader.actions}
            </div>
          )}
          <div className="flex-1 flex items-center justify-center">
            {entries.length === 0 ? (
              /* 空知识库：宽阔的右栏放完整首访引导（左侧 sidebar 太窄放不下） */
              <DocEmptyState
                title="这是你的知识库"
                description="汇总文档，按结论与时间归档，支持全文搜索与标签筛选。"
                onCreateDocument={onCreateDocument}
                onUploadFile={onUploadFile}
              />
            ) : (
              <div className="text-center">
                <BookOpen size={34} className="mx-auto mb-3" style={{ color: 'var(--text-muted)' }} />
                <p className="text-[13px] mb-1" style={{ color: 'var(--text-muted)' }}>
                  选择左侧文件查看内容
                </p>
                <p className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  右键文件可置顶或设为主文档
                </p>
              </div>
            )}
          </div>
          </>
        )}
      </div>
      </ReaderColumnFrame>

      {/* 库内唯一「新增」入口：右下角竖排 FAB 菜单（有任一写回调才渲染；只读调用方自动无 FAB）。
          上传/导入类动作归入「上传与导入」分组，点分组展开子项、再点收起（2026-07-12 用户确认）。 */}
      {(onCreateDocument || onUploadAudio || onUploadFile || onOpenVideoParser || onCreateFolder || onImportFromHosting)
        && !(isMobile && selectedEntryData
          && (selectedEntryData.contentType ?? '').toLowerCase().startsWith('audio/')
          && transcriptNoteMd) && (
        <CreatePaletteFab
          inlineCorner={recordingWorkbench}
          onDoubleActivation={onQuickRecord ?? onUploadAudio}
          actions={[
            ...(onCreateWriting ? [{ key: 'writing', label: '按模版成文', icon: FilePlus, onClick: onCreateWriting }] : []),
            ...(onCreateDocument ? [{ key: 'doc', label: '写文章', icon: FilePlus, onClick: onCreateDocument }] : []),
            ...(onUploadAudio ? [{ key: 'audio', label: '录音转笔记', icon: AudioLines, onClick: onUploadAudio, hue: 'rgba(34,197,94,0.92)' }] : []),
            ...((onUploadFile || onOpenVideoParser || onImportFromHosting) ? [{
              key: 'import-group',
              label: '上传与导入',
              icon: Upload,
              hue: 'rgba(14,165,233,0.92)',
              children: [
                ...(onUploadFile ? [{ key: 'upload', label: '上传文件', icon: FileUp, onClick: onUploadFile }] : []),
                ...(onOpenVideoParser ? [{ key: 'video', label: '解析短视频', icon: Video, onClick: onOpenVideoParser, hue: 'rgba(168,85,247,0.92)' }] : []),
                ...(onImportFromHosting ? [{ key: 'hosting', label: '从网页托管导入', icon: Globe, onClick: onImportFromHosting }] : []),
              ],
            }] : []),
            ...(onCreateFolder ? [{ key: 'folder', label: '新建文件夹', icon: FolderPlus, onClick: () => setCreatingFolder(true), hue: 'rgba(234,179,8,0.92)' }] : []),
          ]}
        />
      )}

      {/* 右键菜单 */}
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          entry={contextMenu.entry}
          isPrimary={contextMenu.entry.id === primaryEntryId || (contextMenu.entry.parentId ? folderPrimaryMap.get(contextMenu.entry.parentId) === contextMenu.entry.id : false)}
          isPinned={pinnedSet.has(contextMenu.entry.id)}
          onSetPrimary={onSetPrimary}
          onTogglePin={onTogglePin}
          onDelete={onDeleteEntry ? async (entryId) => {
            const target = contextMenu.entry;
            const isFolder = target.isFolder;
            const isGithub = target.sourceType === 'github_directory';
            const isSubscription = target.sourceType === 'subscription' || isGithub;
            const consequence = isGithub
              ? '所有同步来的子文档、解析正文、附件、同步日志'
              : isFolder
                ? '文件夹下所有子文档、解析正文、附件、同步日志'
                : isSubscription
                  ? '解析正文、同步日志'
                  : '解析正文、附件文件';
            const confirmed = await systemDialog.confirm({
              title: `确认删除${isFolder ? '文件夹' : '文档'}`,
              message: `将「${target.title}」移入回收站：\n  · ${consequence}\n\n30 天内可在知识库回收站恢复。`,
              tone: 'danger',
              confirmText: '移入回收站',
              cancelText: '取消',
            });
            if (confirmed) onDeleteEntry(entryId);
          } : undefined}
          onEditTags={onUpdateEntryTags ? (entry) => setTagEditEntry(entry) : undefined}
          onRename={onRenameEntry ? (entry) => setRenameEntry(entry) : undefined}
          onGenerateSubtitle={onGenerateSubtitle}
          onTranscribe={onTranscribe}
          onReprocess={onReprocess}
          onShareEntry={onShareEntry}
          onReplaceFile={onReplaceFile}
          categories={docCategories}
          onSetCategory={onSetEntryCategory}
          onClose={() => setContextMenu(null)}
        />
      )}

      {tagEditEntry && onUpdateEntryTags && (
        <EntryTagEditor
          entry={tagEditEntry}
          onClose={() => setTagEditEntry(null)}
          onSave={async (tags) => {
            await onUpdateEntryTags(tagEditEntry.id, tags);
          }}
        />
      )}

      {renameEntry && onRenameEntry && (
        <EntryRenameDialog
          entry={renameEntry}
          onClose={() => setRenameEntry(null)}
          onSave={async (newTitle) => {
            await onRenameEntry(renameEntry.id, newTitle);
          }}
        />
      )}

      {/* 验收报告证据关系图（探案证据板） */}
      {evidenceGraphOpen && preview?.text && (
        <AcceptanceEvidenceGraph
          content={preview.text}
          title={entries.find(e => e.id === selectedEntryId)?.title ?? '验收报告'}
          onClose={() => setEvidenceGraphOpen(false)}
        />
      )}

      {/* 批次 D：划词评论抽屉 */}
      {inlineCommentsOpen && trackedEntryForComments && (
        <InlineCommentDrawer
          entryId={trackedEntryForComments.id}
          entryTitle={trackedEntryForComments.title}
          shareToken={inlineCommentShareToken}
          syncTick={commentsSyncTick}
          onChanged={() => { void refreshComments(); }}
          pendingSelection={pendingSelection}
          onClearPending={() => setPendingSelection(null)}
          onLocate={(text) => {
            // 在 content area 的 DOM 里查找文本并 scroll / 高亮
            scrollToTextInContainer(contentAreaRef.current, text);
          }}
          onClose={() => {
            setInlineCommentsOpen(false);
            setPendingSelection(null);
            // 关闭时刷新评论（新建/删除/无变化都通用）。走 refreshComments 统一路径：
            // 它同时更新 count / items / commentsCanCreate（之前漏同步 canCreate，导致抽屉里
            // 能评论、关掉后 margin/composer/overlay 仍按只读禁写，Bugbot Medium），并带 fetchIdRef 守卫。
            void refreshComments();
          }}
        />
      )}
      {versionHistoryOpen && versionApi && selectedEntryData && !selectedEntryData.isFolder && (
        <VersionHistoryModal
          entryId={selectedEntryData.id}
          entryTitle={selectedEntryData.title}
          api={versionApi}
          onRestored={(content, updatedAt, restoredEntryId) => {
            // 仅当恢复的就是当前选中条目时才就地刷新当前页（在途切换条目则不画到当前页，避免画错文档，Bugbot）
            if (restoredEntryId === selectedEntryId) {
              contentFetchIdRef.current++;        // 作废在途加载，防慢响应覆盖恢复结果（Bugbot）
              setContentLoading(false);
              lastSavedContentRef.current = { entryId: restoredEntryId, text: content };
              // preview 为 null（内容仍在加载）时也要写出恢复内容，否则配合下面推进的 key 会让正文页空白（Bugbot High）
              setPreview(prev => (prev ? { ...prev, text: content } : { text: content, fileUrl: null, contentType: 'text/markdown' }));
              setLoadedContentKey(`${restoredEntryId}:${updatedAt}`);
              if (editMode) { setEditMode(false); setEditContent(''); }
            }
            // 无论当前是否还选中该条目，都更新对应行的 updatedAt（用于列表/大小徽章刷新）
            onEntryContentRestored?.(restoredEntryId, updatedAt);
          }}
          onClose={() => setVersionHistoryOpen(false)}
        />
      )}
    </div>
    </TagColorsContext.Provider>
  );
}

// 打开就地输入浮层期间，正文里的待评论选区高亮覆盖层。
// 浏览器原生 selection 在 textarea 拿到 focus 后会被清掉，写到一半就忘了选了哪段——
// 用 fixed 定位、createPortal 到 body，按打开浮层瞬间捕获的 client rect 画选区色块，
// 跟随正文滚动平移（与 InlineCommentComposer 同一套 scrollDy 逻辑）。
function PendingSelectionHighlight({
  rects,
  scrollRef,
}: {
  rects: Array<{ top: number; left: number; width: number; height: number }>;
  scrollRef?: React.RefObject<HTMLElement>;
}) {
  const layerRef = useRef<HTMLDivElement>(null);
  // 跟随滚动**直写 DOM**，不走 state：这是整条链上面积最大的浮层，
  // 原来每个 scroll 事件都 setState 两次（clip 每次还是新对象，必定重渲染），
  // 而且走 state 意味着高亮永远慢正文一帧——正是「浮动窗卡卡的」里最重的一份。
  useScrollFollowTransform(layerRef, scrollRef);
  // 滚动容器在视口里的位置：拿它当裁剪框，避免选区滚出正文后还在 toolbar/sidebar 上继续画。
  // 它只在侧栏收放 / 窗口缩放时才变，走 state 完全够用。
  const clip = usePaneRect(scrollRef);
  if (rects.length === 0) return null;
  return createPortal(
    // 外层钉在正文区上并裁剪：用 overflow:hidden 代替逐块算 clipPath——
    // 同样的效果，少一坨每帧都要重算的数学。
    <div
      aria-hidden
      style={{
        position: 'fixed',
        top: clip?.top ?? 0,
        left: clip?.left ?? 0,
        width: clip ? clip.width : '100vw',
        height: clip ? clip.height : '100vh',
        overflow: 'hidden',
        pointerEvents: 'none',
        zIndex: 115,
      }}
    >
      <div ref={layerRef} style={{ position: 'absolute', inset: 0 }}>
        {rects.map((r, i) => (
          <div
            key={i}
            style={{
              position: 'absolute',
              top: r.top - (clip?.top ?? 0),
              left: r.left - (clip?.left ?? 0),
              width: r.width,
              height: r.height,
              ...SELECTION_OVERLAY_HIGHLIGHT,
              borderRadius: 2,
            }}
          />
        ))}
      </div>
    </div>,
    document.body,
  );
}

// ── 批次 D：划词选中时的浮层按钮 ──

function SelectionActionPopover({
  selection,
  onAddComment,
  onAiRewrite,
  onAiImage,
}: {
  selection: ContentSelectionInfo;
  /** 有评论权限时提供 */
  onAddComment?: () => void;
  /** 可写 + 文本类条目时提供：划词 AI 改写 */
  onAiRewrite?: () => void;
  /** 可写 + 文本类条目时提供：为选中内容配图 */
  onAiImage?: () => void;
}) {
  const actions = [
    onAddComment && { key: 'comment', icon: <MessageSquarePlus size={13} />, label: '评论', onClick: onAddComment },
    onAiRewrite && { key: 'rewrite', icon: <Sparkles size={13} />, label: 'AI 改写', onClick: onAiRewrite },
    onAiImage && { key: 'image', icon: <ImagePlus size={13} />, label: '配图', onClick: onAiImage },
  ].filter(Boolean) as Array<{ key: string; icon: ReactNode; label: string; onClick: () => void }>;
  if (actions.length === 0) return null;

  // 浮层定位：选中区上方；按动作数估宽，贴边时夹紧
  const estWidth = actions.length * 86 + 16;
  const top = Math.max(8, selection.rect.top - 38);
  const left = Math.max(8, Math.min(window.innerWidth - estWidth - 8, selection.rect.left + selection.rect.width / 2 - estWidth / 2));
  return (
    <div
      className="fixed z-40 h-8 px-1.5 flex items-center transition-all"
      style={{ top, left, ...SELECTION_OVERLAY_BAR }}
      onMouseDown={(e) => e.preventDefault()}
    >
      {actions.map((a, i) => (
        <Fragment key={a.key}>
          {i > 0 && <span className="w-px h-4 mx-0.5" style={{ background: 'var(--border-subtle)' }} />}
          <button
            onClick={a.onClick}
            className="h-6.5 px-2 rounded-[8px] flex items-center gap-1.5 cursor-pointer hover-bg-soft transition-colors"
            style={{ color: SELECTION_OVERLAY_LABEL }}
          >
            {a.icon}
            <span className="text-[11px] font-semibold whitespace-nowrap">{a.label}</span>
          </button>
        </Fragment>
      ))}
    </div>
  );
}

/**
 * 批次 D：在容器 DOM 里查找指定文本并 scroll + 闪烁高亮。
 * 使用 TreeWalker 遍历所有 text node，找到第一处匹配即停。
 */
function scrollToTextInContainer(container: HTMLElement | null, text: string) {
  if (!container || !text) return;
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    const textContent = node.textContent ?? '';
    const idx = textContent.indexOf(text);
    if (idx >= 0) {
      const range = document.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + text.length);
      const el = (node.parentElement ?? container) as HTMLElement;
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // 闪烁高亮：短暂添加一个 class
      const originalBg = el.style.backgroundColor;
      const originalTransition = el.style.transition;
      el.style.transition = 'background-color 0.6s';
      el.style.backgroundColor = 'rgba(168,85,247,0.22)';
      window.setTimeout(() => {
        el.style.backgroundColor = originalBg;
        window.setTimeout(() => { el.style.transition = originalTransition; }, 600);
      }, 1200);
      return;
    }
  }
}
