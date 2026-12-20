import JSZip from 'jszip';
import { ImageGenerationCancelActions } from '@/components/visual-agent/ImageGenerationCancelActions';
import { Button } from '@/components/design/Button';
import { glassTooltip } from '@/lib/glassStyles';
import { useBreakpoint } from '@/hooks/useBreakpoint';
import { saveVisualAgentWorkspaceViewport } from '@/services';
import { Switch } from '@/components/design/Switch';
import { Dialog } from '@/components/ui/Dialog';
import { PrdPetalBreathingLoader } from '@/components/ui/PrdPetalBreathingLoader';
import { GenDevelopLoader } from '@/components/ui/GenDevelopLoader'; // 生图等待动效=显影（进度画在画框上，替换旧流光进度条）
import { anchorRectOf, FALLBACK_ITEM_SIZE, findAlignedFreeTopLeft, occupiedRects, type PlacementRect } from '@/lib/canvasPlacement';
import { mergeSendCanvas } from '@/lib/sendCanvasMerge'; // 发送时把「刚加、还没刷」的元素并进画布 // 新图贴着锚点共边落位
import { PosterHandoff, portraitSize } from '@/components/emergence/PosterHandoff';
import type { VisualAgentTransfer } from '@/hooks/useVisualAgentHandoff';
import { recordGenDurationMs } from '@/lib/genTiming';
import { TwoPhaseRichComposer, type TwoPhaseRichComposerRef, type ImageOption } from '@/components/RichComposer';
import { WatermarkSettingsPanel, type WatermarkSettingsPanelHandle } from '@/components/watermark/WatermarkSettingsPanel';
import {
  ConfigManagementDialogBase,
  MarketplaceWatermarkCard,
  type ConfigManagementDialogHandle as ConfigDialogHandle,
  type ConfigColumn,
  type MarketplaceCardContext,
} from '@/components/config-management';
import type { MarketplaceWatermarkConfig } from '@/services/contracts/watermark';
import * as DropdownMenu from '@radix-ui/react-dropdown-menu';
import * as Popover from '@radix-ui/react-popover';
import {
  deleteVisualAgentWorkspaceAsset,
  createWorkspaceImageGenRun,
  reconcileVisualAgentWorkspaceCanvas,
  generateVisualAgentWorkspaceTitle,
  getVisualAgentWorkspaceDetail,
  listVisualAgentWorkspaceMessages,
  getImageGenRun,
  getUserPreferences,
  getVisualAgentAdapterInfo,
  getVisualAgentImageGenModels,
  getWatermarkByApp,
  listWatermarksMarketplace,
  forkWatermark,
  clarifyImageGenPrompt,
  refreshVisualAgentWorkspaceCover,
  saveVisualAgentWorkspaceCanvas,
  updateVisualAgentPreferences,
  updateVisualAgentWorkspace,
  uploadVisualAgentWorkspaceAsset,
} from '@/services';
import type { ModelGroupForApp } from '@/types/modelGroup';
import type { QuickActionConfig } from '@/services/contracts/userPreferences';
import {
  ImageQuickActionBar,
  ImageQuickEditInput,
  QuickActionConfigPanel,
  MaskPaintCanvas,
  DrawingBoardDialog,
  BUILTIN_QUICK_ACTIONS,
  type QuickAction,
} from '@/components/visual-agent';
import { streamImageGenRunWithRetry } from '@/services';
import { systemDialog } from '@/lib/systemDialog';
import { MapSpinner } from '@/components/ui/VideoLoader';
import { toast } from '@/lib/toast';
import { ASPECT_OPTIONS, getSizeForTier } from '@/lib/imageAspectOptions';
import { prepareVisualUpload, requireVisualAsset } from '@/lib/visualUpload';
import {
  cleanDisplayTitle,
  computeRequestedSizeByRefRatio,
  extractSizeToken,
  parseInlinePrompt,
  tryParseWxH,
} from '@/lib/visualAgentPromptUtils';
import { resolveImageRefs, buildRequestText } from '@/lib/imageRefResolver';
import { parseVisualMessageDisplay, visualUploadNotice } from '@/lib/visualMessageDisplay';
import { serializeImageReferenceMessage } from '@/lib/chipTokenText';
import { glassToolbar } from '@/lib/glassStyles';
import { canvasSaveCooldownRemaining, CANVAS_SAVE_DEBOUNCE_MS } from '@/lib/canvasSaveSchedule';
import { CANVAS_GENERATOR_LABEL, CANVAS_SHAPE_LABEL_MAP, CANVAS_TEXT_LABEL } from '@/lib/canvasElementLabels';
import {
  checkLayerSourcesReadable,
  createCompositePngBlob,
  createFramePsdBlob,
  createLayeredPsdBlob,
  decomposeImageToLayers,
  downloadBlob,
  downloadLayeredPsd,
  type LayerSourceInput,
} from '@/lib/layeredPsd';
import { SemanticLayerPanel, type SemanticLayerPanelLayer } from './components/SemanticLayerPanel';
import {
  aiLayerDisplayName,
  aiLayerExportName,
  aiLayerSubtitle,
  clampLayerCount,
  LAYER_COUNT_DEFAULT,
  SOURCE_REFERENCE_LAYER_NAME,
} from '@/lib/aiLayerNaming';
import {
  buildLayerContentVerdicts,
  describeLayerContent,
  sampleLayerRgba,
  trimLayerToContent,
  type LayerContentKind,
} from '@/lib/layerContentAnalysis';
import { boundsToCanvasRect } from '@/lib/layerTrim';
import {
  collectSemanticLayerFrames,
  computeHorizontalClampShift,
  computeVerticalClampShift,
  createLiveGroupOrigin,
  planLayeredCopyRect,
  planSemanticLayerFrame,
  selectExportableLayers,
} from '@/lib/semanticLayerFrame';
import type { CanvasImageItem as ContractCanvasItem, ChipRef } from '@/lib/imageRefContract';
import { moveUp, moveDown, bringToFront, sendToBack } from '@/lib/canvasLayerUtils';
import {
  assignMissingRefIds,
  canvasToPersistedV1,
  confirmCanvasUploads,
  getMaxRefId,
  pendingCanvasUploadIds,
  recordCanvasUpload,
  persistedV1ToCanvas,
  PERSIST_SCHEMA_VERSION,
  type PersistedCanvasStateV1,
} from '@/lib/visualAgentCanvasPersist';
import type { ImageAsset, ReconcileCanvasItem, VisualAgentCanvas, VisualAgentWorkspace } from '@/services/contracts/visualAgent';
import type { ImageGenRunStreamPayload } from '@/services/contracts/imageGen';
import type { Model } from '@/types/admin';
import {
  ArrowUpToLine,
  ArrowDownToLine,
  Bug,
  Check,
  ChevronRight,
  ChevronUp,
  ChevronDown,
  Clipboard,
  Copy,
  Download,
  Eye,
  FileImage,
  Grid3X3,
  Hand,
  ImagePlus,
  Layers,
  MapPin,
  Maximize2,
  MessageSquare,
  MousePointer2,
  Palette,
  Plus,
  RefreshCw,
  Send,
  Settings,
  Share,
  Sparkles,
  Square,
  Type,
  Trash,
  PenTool,
  ZoomIn,
  ZoomOut,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from 'react';
import { useAuthStore } from '@/stores/authStore';
import { useLayoutStore } from '@/stores/layoutStore';
import { useGlobalDefectStore } from '@/stores/globalDefectStore';
import { useVisualAgentPrefsStore } from '@/stores/visualAgentPrefsStore';
import { VisualModelIcon, VisualModelOptionContent, VisualModelMenuHeading, VisualModelMenuHint, VisualModelMenuControl, VISUAL_MODEL_DESKTOP_MENU } from '@/components/visual-agent/VisualModelOptionContent';
import { buildVisualAgentModelOptions, normalizeVisualModelOptionId, selectVisualModel, type VisualAgentModelOption } from './visualAgentModelOptions';

import { MessageContentRenderer } from './components/MessageContentRenderer';
import { ChatMessageItem } from './components/ChatMessageItem';
import { LlmLogsPanel } from '@/pages/LlmLogsPage';
import { cancelViewportAnimation, createViewportUiSync } from './viewportUiSync';
import { getVisualAgentLogsReal, getVisualAgentLogsMetaReal, getVisualAgentLogDetailReal } from '@/services/real/visualAgent';
import { autoSubmitImages } from '@/services/real/submissions';
import { downloadGeneratedImage } from '@/lib/generatedImageDownload';

type CanvasImageItem = {
  key: string;
  createdAt: number;
  prompt: string;
  src: string;
  canvasPreviewUrl?: string;
  status: 'done' | 'error' | 'running';
  kind?: 'image' | 'generator' | 'shape' | 'text';
  /** 关联的生图任务 ID，用于刷新页面后同步状态 */
  runId?: string;
  /** 用户手动调整过尺寸（避免 onLoad 用 natural 覆盖 w/h） */
  userResized?: boolean;
  errorMessage?: string | null;
  refId?: number;
  checked?: boolean;
  checkedAt?: number;
  assetId?: string;
  sha256?: string;
  /** 原图 URL（无水印）。用于作为参考图时避免水印叠加。 */
  originalSrc?: string;
  /** 原图 SHA256。用于参考图查询。 */
  originalSha256?: string;
  /** 生成时使用的参考图 key（用于重试时恢复参考图） */
  refImageKey?: string;
  /** 生成时使用的参考图 originalSha256（用于重试时恢复参考图） */
  refImageSha256?: string;
  /** 图片内容是否已持久化到后端资产（再由后端落本地或 COS）；避免刷新丢失 */
  syncStatus?: 'pending' | 'synced' | 'failed';
  syncError?: string | null;
  naturalW?: number;
  naturalH?: number;
  // image-gen meta（用于 UI 提示 requested -> effective）
  requestedSize?: string | null;
  effectiveSize?: string | null;
  sizeAdjusted?: boolean;
  ratioAdjusted?: boolean;
  // “开放世界”画布位置/尺寸（基础单位，渲染时乘以 zoom）
  x?: number;
  y?: number;
  w?: number;
  h?: number;

  // shape
  shapeType?: 'rect' | 'circle' | 'triangle' | 'star';
  fill?: string;
  stroke?: string;

  // text
  text?: string;
  fontSize?: number;
  textColor?: string;

  // AI 语义分层 Frame。图层仍是普通图片，可单独选择、编辑、移动和复用。
  /** 通用编组标识（Cmd+G 编组 / Cmd+Shift+G 解组）。AI 分层落地时与 layerGroupId 同值。 */
  frameId?: string;
  layerGroupId?: string;
  layerSourceKey?: string;
  layerIndex?: number;
  layerRole?: 'source' | 'layer';
  /** 图层面板里被关掉了眼睛：合成预览、合成 PNG、PSD 都跳过它。 */
  layerHidden?: boolean;
  /** 图层不透明度 0–1，缺省视为 1。 */
  layerOpacity?: number;
  /** 叠放次序（小的在下）。缺省回落到 layerIndex，保证旧数据仍有确定顺序。 */
  layerZ?: number;
  /** 内容判定：普通图层 / 近乎空层 / 近乎纯色 / 整张原图。判定可见且可由用户改回。 */
  layerContentKind?: LayerContentKind;
  /** 不透明像素占比 0–1，面板每行显示它——这是把各层区分开的最直接事实。 */
  layerCoverage?: number;
  /** 本次向模型请求的层数。层数是期望值，实到几层由模型决定。 */
  layerRequestedCount?: number;
  /**
   * 这一块的「原位」——即它在可拆解副本里的最小非透明外接矩形。
   *
   * 用户把它拖走之后，x/y 就不再是原位了；从「平铺展开」切回「原位叠放」时必须靠这组
   * 数字把它放回去。存四个数而不是重新量一遍，是因为量像素是异步的，
   * 切换视图不能卡在读图上。
   */
  layerHomeX?: number;
  layerHomeY?: number;
  layerHomeW?: number;
  layerHomeH?: number;
  /** 本次分层实际落到的模型（网关解析结果）。用户有权知道这一层是谁拆的。 */
  layerModel?: string;
  /** 用户这次用自然语言说的拆法；空表示没指定，由模型自行判断。 */
  layerIntent?: string;
  /** 这一组当前的摆法。必须按组存，不能靠几何反推——见 spreadLayerGroupIds 处的说明。 */
  layerLayout?: 'stacked' | 'spread';
};

/**
 * 分层层数的**默认**值。真实层数由用户在图层面板选（2-8），这里只是没选过时的起点。
 * 早先它是写死的常量：一张只拆得出两三层的图硬凑 4 层，就会多出近乎全暗的空层白占位置。
 */
const AI_LAYER_COUNT = LAYER_COUNT_DEFAULT;

/*
 * 右侧浮层的几何，一处定义。
 *
 * 这一页右边其实有**两个**浮层，都锚在右边：对话（absolute right-3、宽 420、z-30）
 * 和图层面板（z-40）。层级高的那个直接盖住低的——用户截图里「Hi，我是你的 AI 设计师」
 * 被切掉半句就是这么来的。和刚修完的「卡片上角三层抢同一个角」是同一个形状，
 * 只是搬到了页面级。
 *
 * 所以图层面板要给对话让位：贴在对话左侧，两者留一个间距。下面三个值都从同一组
 * 常量推导——把「对话有多宽」抄成两份，是这类布局最典型的漂移源。
 */
const CHAT_PANEL_INSET = 12; // 对话浮层的 right-3
const CHAT_PANEL_WIDTH = 420; // 对话浮层桌面端宽度
const PANEL_GAP = 12;
/** 图层面板距画布右缘多远：让开整个对话浮层。手机端对话是全屏浮层，不参与，见挂载处。 */
const LAYER_PANEL_RIGHT = CHAT_PANEL_INSET + CHAT_PANEL_WIDTH + PANEL_GAP;
const LAYER_PANEL_WIDTH = 300;
/**
 * 图层面板占掉的右侧宽度：视角适配要让出来，不能把产物摆到面板底下。
 * 让位之后这个值必须跟着变大，否则产物会被摆到面板（甚至对话）底下——
 * 面板挪了、预留没挪，是典型的「改一处忘一处」。
 */
const LAYER_PANEL_RESERVED_WIDTH = LAYER_PANEL_RIGHT + LAYER_PANEL_WIDTH;

/** 透明底纹：与图层面板同一套，保证画布和面板里的「透明」长得一样。 */
const CANVAS_CHECKERBOARD: React.CSSProperties = {
  backgroundImage:
    'linear-gradient(45deg, rgba(128,128,128,0.28) 25%, transparent 25%),'
    + 'linear-gradient(-45deg, rgba(128,128,128,0.28) 25%, transparent 25%),'
    + 'linear-gradient(45deg, transparent 75%, rgba(128,128,128,0.28) 75%),'
    + 'linear-gradient(-45deg, transparent 75%, rgba(128,128,128,0.28) 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0px',
  backgroundColor: 'var(--bg-tertiary)',
};

function computeObjectFitContainRect(containerW: number, containerH: number, contentW: number, contentH: number) {
  const cw = Number.isFinite(containerW) ? Math.max(0, containerW) : 0;
  const ch = Number.isFinite(containerH) ? Math.max(0, containerH) : 0;
  const iw = Number.isFinite(contentW) ? Math.max(0, contentW) : 0;
  const ih = Number.isFinite(contentH) ? Math.max(0, contentH) : 0;
  if (!cw || !ch || !iw || !ih) return { x: 0, y: 0, w: cw, h: ch };
  const scale = Math.min(cw / iw, ch / ih);
  const w = Math.max(0, iw * scale);
  const h = Math.max(0, ih * scale);
  const x = (cw - w) / 2;
  const y = (ch - h) / 2;
  return { x, y, w, h };
}

function clampRadius(r: number, w: number, h: number) {
  const rr = Number.isFinite(r) ? Math.max(0, r) : 0;
  const ww = Number.isFinite(w) ? Math.max(0, w) : 0;
  const hh = Number.isFinite(h) ? Math.max(0, h) : 0;
  return Math.min(rr, ww / 2, hh / 2);
}

function normalize2(x: number, y: number) {
  const xx = Number.isFinite(x) ? x : 0;
  const yy = Number.isFinite(y) ? y : 0;
  const len = Math.hypot(xx, yy);
  if (len < 1e-6) return { x: 0, y: 0, len: 0 };
  return { x: xx / len, y: yy / len, len };
}

function shrinkDirForCorner(corner: 'nw' | 'ne' | 'sw' | 'se') {
  // “缩小”方向：从当前角点指向对角（对角线）
  if (corner === 'se') return { x: -1, y: -1 };
  if (corner === 'nw') return { x: 1, y: 1 };
  if (corner === 'ne') return { x: -1, y: 1 };
  return { x: 1, y: -1 }; // sw
}


function safeJsonParse<T>(s: string): T | null {
  const raw = String(s ?? '').trim();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

/**
 * 把后端画布对账结果按 key 局部应用到本地画布。
 * 只动被对账命中的元素，绝不整盘覆盖，避免清掉用户正在进行的位置/选区编辑。
 */
function applyReconcileReport(
  reconciled: ReconcileCanvasItem[],
  setCanvas: (updater: (prev: CanvasImageItem[]) => CanvasImageItem[]) => void,
) {
  for (const r of reconciled) {
    if (r.action === 'recovered' && r.src) {
      const src = r.src;
      setCanvas((prev) =>
        prev.map((x) =>
          x.key === r.key
            ? {
                ...x,
                status: 'done' as const,
                kind: 'image' as const,
                src,
                originalSrc: r.originalSrc || src,
                assetId: r.assetId || x.assetId,
                sha256: r.sha256 || x.sha256,
                originalSha256: r.originalSha256 || x.originalSha256,
                syncStatus: 'synced' as const,
                syncError: null,
              }
            : x
        )
      );
    } else if (r.action === 'marked-error' || r.action === 'already-error') {
      const msg = r.errorMessage || '生成失败';
      setCanvas((prev) =>
        prev.map((x) => (x.key === r.key && x.status === 'running' ? { ...x, status: 'error' as const, errorMessage: msg } : x))
      );
    }
    // in-progress / no-run：后端仍在处理或无对应 run，保留占位
  }
}

type UiMsg = {
  id: string;
  role: 'User' | 'Assistant';
  content: string;
  ts: number;
};

// 图片生成结果/错误的富消息编码 —— 持久化在 content 字符串中
const GEN_ERROR_PREFIX = '[GEN_ERROR]';
const GEN_DONE_PREFIX = '[GEN_DONE]';
// genType: 生成类型 - text2img(纯文生图) | img2img(单图参考) | vision(多图)
// imageRefShas: 所有参考图的 sha256 数组（用于重试时恢复图片引用）
type GenErrorMeta = {
  msg: string;
  refSrc?: string;
  prompt?: string;
  runId?: string;
  modelPool?: string;
  genType?: 'text2img' | 'img2img' | 'vision';
  imageRefShas?: string[];
};
type GenDoneMeta = {
  src: string;
  refSrc?: string;
  prompt?: string;
  runId?: string;
  modelPool?: string;
  /** 视觉创作选择的稳定逻辑模型公开 ID。Provider 与 Offering 只在 Gateway 日志展示。 */
  logicalModelPublicId?: string;
  /** 后端实际调度后使用的上游模型，仅用于诊断元数据，不覆盖逻辑模型展示。 */
  actualModel?: string;
  /** 后端实际调度命中的模型池名 */
  actualModelPool?: string;
  /** 后端返回的实际出图尺寸（WxH），优先于请求尺寸展示，修复"请求 1:1 但实际 16:9" */
  effectiveSize?: string;
  /** 后端判断此次调用使用的是自适应模型（前端应显示"自适应"而不是具体 WxH） */
  isAdaptive?: boolean;
  genType?: 'text2img' | 'img2img' | 'vision';
  imageRefShas?: string[];
};
function buildGenErrorContent(meta: GenErrorMeta): string {
  return `${GEN_ERROR_PREFIX}${JSON.stringify(meta)}`;
}
function buildGenDoneContent(meta: GenDoneMeta): string {
  return `${GEN_DONE_PREFIX}${JSON.stringify(meta)}`;
}
type CanvasTool = 'select' | 'hand' | 'mark';
type CanvasPlacing =
  | null
  | { kind: 'shape'; shapeType: NonNullable<CanvasImageItem['shapeType']> }
  | { kind: 'text' };

const clampZoom = (z: number) => Math.max(0.05, Math.min(3, z));
const clampZoomFactor = (f: number) => Math.max(0.93, Math.min(1.07, f));

const zoomFactorFromDeltaY = (deltaY: number) => {
  // 更细腻：factor = exp(-dy*k)，并限制单次变化幅度，避免"一滚就跳"
  // k=0.0024 适配 macOS 触控板手势（原 0.0016 提速 1.5 倍）
  const k = 0.003;
  return clampZoomFactor(Math.exp(-deltaY * k));
};


function guessRefName(ref: CanvasImageItem | null): string {
  // 清洗后再做引用名，避免把上一代的拼接标题/引用块再次带进来（断递归）
  const p = cleanDisplayTitle(String(ref?.prompt ?? ''), 80);
  if (p) return p;

  const src = String(ref?.src ?? '').trim();
  if (src) {
    try {
      const u = new URL(src);
      const base = (u.pathname.split('/').pop() ?? '').trim();
      const decoded = base ? decodeURIComponent(base) : '';
      if (decoded) return decoded.length > 80 ? decoded.slice(0, 80) : decoded;
    } catch {
      // ignore
    }
    const base = (src.split('?')[0]?.split('#')[0]?.split('/').pop() ?? '').trim();
    if (base) return base.length > 80 ? base.slice(0, 80) : base;
  }

  const sha = String(ref?.sha256 ?? '').trim().toLowerCase();
  if (sha && sha.length >= 8) return `参考图 ${sha.slice(0, 8)}`;
  return '参考图';
}

async function copyToClipboard(text: string) {
  const t = String(text ?? '');
  if (!t) return;
  try {
    await navigator.clipboard.writeText(t);
    return;
  } catch {
    // fallback
  }
  const ta = document.createElement('textarea');
  ta.value = t;
  ta.style.position = 'fixed';
  ta.style.left = '-9999px';
  ta.style.top = '0';
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  try {
    document.execCommand('copy');
  } catch {
    // ignore
  } finally {
    document.body.removeChild(ta);
  }
}

async function copyImageToClipboard(src: string) {
  if (!src) return;
  try {
    const response = await fetch(src, { mode: 'cors' });
    if (!response.ok) throw new Error('Fetch failed');
    const blob = await response.blob();
    // ClipboardItem 要求 image/png 格式
    let pngBlob = blob;
    if (blob.type !== 'image/png') {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      const loaded = await new Promise<HTMLImageElement>((resolve, reject) => {
        img.onload = () => resolve(img);
        img.onerror = reject;
        img.src = URL.createObjectURL(blob);
      });
      const cvs = document.createElement('canvas');
      cvs.width = loaded.naturalWidth;
      cvs.height = loaded.naturalHeight;
      const ctx = cvs.getContext('2d')!;
      ctx.drawImage(loaded, 0, 0);
      URL.revokeObjectURL(img.src);
      pngBlob = await new Promise<Blob>((resolve, reject) =>
        cvs.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), 'image/png')
      );
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
  } catch {
    // fallback：复制图片链接
    await copyToClipboard(src);
  }
}

async function exportImageAs(src: string, filename: string, format: 'jpg' | 'png' | 'svg') {
  if (!src) return;
  const safe = String(filename || 'image')
    .trim()
    .replaceAll('/', '-')
    .replaceAll('\\', '-')
    .replaceAll(':', '-')
    .replaceAll('*', '-')
    .replaceAll('?', '-')
    .replaceAll('"', '-')
    .replaceAll('<', '-')
    .replaceAll('>', '-')
    .replaceAll('|', '-')
    .slice(0, 80);

  if (format === 'svg') {
    // SVG 导出：将图片嵌入 SVG 内联
    try {
      const response = await fetch(src, { mode: 'cors' });
      if (!response.ok) throw new Error('Fetch failed');
      const blob = await response.blob();
      const dataUrl = await new Promise<string>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as string);
        reader.readAsDataURL(blob);
      });
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise<void>((resolve, reject) => {
        img.onload = () => resolve();
        img.onerror = reject;
        img.src = dataUrl;
      });
      const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="${img.naturalWidth}" height="${img.naturalHeight}"><image href="${dataUrl}" width="${img.naturalWidth}" height="${img.naturalHeight}"/></svg>`;
      const svgBlob = new Blob([svgContent], { type: 'image/svg+xml' });
      const blobUrl = URL.createObjectURL(svgBlob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = `${safe || 'image'}.svg`;
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
    } catch {
      // fallback
      void downloadGeneratedImage(src, safe);
    }
    return;
  }

  // PNG / JPG 导出
  try {
    const response = await fetch(src, { mode: 'cors' });
    if (!response.ok) throw new Error('Fetch failed');
    const blob = await response.blob();
    const img = new Image();
    img.crossOrigin = 'anonymous';
    const loaded = await new Promise<HTMLImageElement>((resolve, reject) => {
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = URL.createObjectURL(blob);
    });
    const cvs = document.createElement('canvas');
    cvs.width = loaded.naturalWidth;
    cvs.height = loaded.naturalHeight;
    const ctx = cvs.getContext('2d')!;
    if (format === 'jpg') {
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, cvs.width, cvs.height);
    }
    ctx.drawImage(loaded, 0, 0);
    URL.revokeObjectURL(img.src);
    const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
    const ext = format === 'jpg' ? 'jpg' : 'png';
    const exported = await new Promise<Blob>((resolve, reject) =>
      cvs.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), mime, format === 'jpg' ? 0.92 : undefined)
    );
    const blobUrl = URL.createObjectURL(exported);
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = `${safe || 'image'}.${ext}`;
    a.rel = 'noopener';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
  } catch {
    void downloadGeneratedImage(src, safe);
  }
}


function filenameSafe(s: string) {
  return String(s || '')
    .trim()
    .replaceAll('/', '-')
    .replaceAll('\\', '-')
    .replaceAll(':', '-')
    .replaceAll('*', '-')
    .replaceAll('?', '-')
    .replaceAll('"', '-')
    .replaceAll('<', '-')
    .replaceAll('>', '-')
    .replaceAll('|', '-')
    .slice(0, 80);
}

function base64ToUint8Array(b64: string) {
  const clean = (b64 || '').trim();
  const comma = clean.indexOf(',');
  const data = clean.startsWith('data:') && comma >= 0 ? clean.slice(comma + 1) : clean;
  const binStr = atob(data);
  const len = binStr.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) bytes[i] = binStr.charCodeAt(i);
  return bytes;
}

async function downloadAllAsZip(items: { src: string; filename: string }[], zipName: string) {
  const zip = new JSZip();
  let okCount = 0;
  const nameCounts: Record<string, number> = {};

  const dedupeFilename = (finalName: string) => {
    const key = finalName.toLowerCase();
    const prev = nameCounts[key] ?? 0;
    nameCounts[key] = prev + 1;
    if (prev === 0) return finalName;
    const dot = finalName.lastIndexOf('.');
    const base = dot > 0 ? finalName.slice(0, dot) : finalName;
    const ext = dot > 0 ? finalName.slice(dot) : '';
    return `${base}_${prev + 1}${ext}`;
  };

  for (const it of items) {
    const src = (it.src || '').trim();
    const name = filenameSafe(it.filename) || 'image';
    const finalName0 = name.endsWith('.png') || name.endsWith('.jpg') || name.endsWith('.jpeg') ? name : `${name}.png`;
    const finalName = dedupeFilename(finalName0);
    if (!src) continue;

    try {
      if (src.startsWith('data:') || /^[A-Za-z0-9+/=]+$/.test(src)) {
        const bytes = base64ToUint8Array(src);
        zip.file(finalName, bytes);
        okCount++;
        continue;
      }

      const res = await fetch(src, { mode: 'cors' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      zip.file(finalName, blob);
      okCount++;
    } catch {
      // ignore failed file
    }
  }

  if (okCount === 0) {
    toast.warning('没有可下载的图片（可能被跨域限制）');
    return;
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (filenameSafe(zipName) || 'images') + '.zip';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

async function exportAllAsZip(items: { src: string; filename: string }[], zipName: string, format: 'png' | 'jpg' | 'svg') {
  const zip = new JSZip();
  let okCount = 0;
  const nameCounts: Record<string, number> = {};

  const dedupeFilename = (finalName: string) => {
    const key = finalName.toLowerCase();
    const prev = nameCounts[key] ?? 0;
    nameCounts[key] = prev + 1;
    if (prev === 0) return finalName;
    const dot = finalName.lastIndexOf('.');
    const base = dot > 0 ? finalName.slice(0, dot) : finalName;
    const ext = dot > 0 ? finalName.slice(dot) : '';
    return `${base}_${prev + 1}${ext}`;
  };

  for (const it of items) {
    const src = (it.src || '').trim();
    if (!src) continue;
    const name = filenameSafe(it.filename) || 'image';

    try {
      const response = await fetch(src, { mode: 'cors' });
      if (!response.ok) throw new Error('Fetch failed');
      const srcBlob = await response.blob();

      if (format === 'svg') {
        const dataUrl = await new Promise<string>((resolve) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result as string);
          reader.readAsDataURL(srcBlob);
        });
        const img = new Image();
        img.crossOrigin = 'anonymous';
        await new Promise<void>((resolve, reject) => {
          img.onload = () => resolve();
          img.onerror = reject;
          img.src = dataUrl;
        });
        const svgContent = `<svg xmlns="http://www.w3.org/2000/svg" width="${img.naturalWidth}" height="${img.naturalHeight}"><image href="${dataUrl}" width="${img.naturalWidth}" height="${img.naturalHeight}"/></svg>`;
        zip.file(dedupeFilename(`${name}.svg`), svgContent);
        okCount++;
      } else {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        const loaded = await new Promise<HTMLImageElement>((resolve, reject) => {
          img.onload = () => resolve(img);
          img.onerror = reject;
          img.src = URL.createObjectURL(srcBlob);
        });
        const cvs = document.createElement('canvas');
        cvs.width = loaded.naturalWidth;
        cvs.height = loaded.naturalHeight;
        const ctx = cvs.getContext('2d')!;
        if (format === 'jpg') {
          ctx.fillStyle = '#ffffff';
          ctx.fillRect(0, 0, cvs.width, cvs.height);
        }
        ctx.drawImage(loaded, 0, 0);
        URL.revokeObjectURL(img.src);
        const mime = format === 'jpg' ? 'image/jpeg' : 'image/png';
        const ext = format === 'jpg' ? 'jpg' : 'png';
        const exported = await new Promise<Blob>((resolve, reject) =>
          cvs.toBlob((b) => (b ? resolve(b) : reject(new Error('toBlob failed'))), mime, format === 'jpg' ? 0.92 : undefined)
        );
        zip.file(dedupeFilename(`${name}.${ext}`), exported);
        okCount++;
      }
    } catch {
      // ignore failed file
    }
  }

  if (okCount === 0) {
    toast.warning('没有可导出的图片（可能被跨域限制）');
    return;
  }

  const blob = await zip.generateAsync({ type: 'blob' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = (filenameSafe(zipName) || 'images') + `.${format}.zip`;
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

// 从尺寸字符串检测档位
function detectTierFromSize(size: string): '1k' | '2k' | '4k' {
  const s = (size || '').trim().toLowerCase();
  for (const opt of ASPECT_OPTIONS) {
    if (opt.size4k.toLowerCase() === s) return '4k';
    if (opt.size2k.toLowerCase() === s) return '2k';
    if (opt.size1k.toLowerCase() === s) return '1k';
  }
  return '1k';
}

// 从尺寸字符串检测比例（仅匹配标准比例，不使用 GCD 计算避免用户误解）
function detectAspectFromSize(size: string): string {
  const s = (size || '').trim().toLowerCase();
  // 从 ASPECT_OPTIONS 精确匹配
  for (const opt of ASPECT_OPTIONS) {
    if (opt.size1k.toLowerCase() === s || opt.size2k.toLowerCase() === s || opt.size4k.toLowerCase() === s) {
      return opt.id;
    }
  }
  // 不使用 GCD 计算，返回默认值（调用方应优先使用 sizeToAspectMap）
  return '1:1';
}

async function blobToDataUrl(blob: Blob): Promise<string> {
  return await new Promise<string>((resolve) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => resolve('');
    reader.readAsDataURL(blob);
  });
}

function buildTemplate(name: string) {
  if (name === 'wine') {
    return `为一家精品红酒商店设计一张海报：\n- 风格：高级、克制、现代\n- 主色：深酒红 + 金色点缀\n- 文案：Wine List / 2026 Spring Collection\n- 版式：留白，中心主视觉\n请输出：设计要点 + 生图提示词`;
  }
  if (name === 'coffee') {
    return `为咖啡店做品牌视觉：\n- 风格：手作感、温暖、轻复古\n- 元素：咖啡杯、豆子、纸张纹理\n- Logo：简洁字标\n请输出：设计方向 + 生图提示词`;
  }
  if (name === 'story') {
    return `为短片做分镜首帧图：\n- 画面：室内夜景，窗外雨，暖光\n- 情绪：克制、孤独\n- 镜头：中景，人物背影\n请输出：分镜描述 + 首帧生图提示词`;
  }
  return '';
}

function StageClampedQuickActionBar({
  stageRef,
  obstacleRef,
  zoom,
  positionKey,
  children,
}: {
  stageRef: RefObject<HTMLDivElement | null>;
  obstacleRef?: RefObject<HTMLDivElement | null>;
  zoom: number;
  positionKey: string;
  children: ReactNode;
}) {
  const barRef = useRef<HTMLDivElement | null>(null);
  const [shiftWorldX, setShiftWorldX] = useState(0);
  const [shiftWorldY, setShiftWorldY] = useState(0);

  useLayoutEffect(() => {
    const frame = window.requestAnimationFrame(() => {
      const stage = stageRef.current;
      const bar = barRef.current;
      if (!stage || !bar) return;
      const stageRect = stage.getBoundingClientRect();
      const obstacleRect = obstacleRef?.current?.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      const currentShift = shiftWorldX * Math.max(zoom, 0.01);
      const nextShiftScreen = computeHorizontalClampShift({
        stageLeft: stageRect.left,
        stageRight: obstacleRect && obstacleRect.width > 0
          ? Math.min(stageRect.right, obstacleRect.left)
          : stageRect.right,
        elementLeft: barRect.left,
        elementRight: barRect.right,
        currentShift,
      });
      const nextShiftWorld = nextShiftScreen / Math.max(zoom, 0.01);
      setShiftWorldX((current) => Math.abs(current - nextShiftWorld) < 0.25 ? current : nextShiftWorld);
      const currentShiftY = shiftWorldY * Math.max(zoom, 0.01);
      const nextShiftYScreen = computeVerticalClampShift({
        stageTop: stageRect.top,
        stageBottom: stageRect.bottom,
        elementTop: barRect.top,
        elementBottom: barRect.bottom,
        currentShift: currentShiftY,
      });
      const nextShiftWorldY = nextShiftYScreen / Math.max(zoom, 0.01);
      setShiftWorldY((current) => Math.abs(current - nextShiftWorldY) < 0.25 ? current : nextShiftWorldY);
    });
    return () => window.cancelAnimationFrame(frame);
  }, [obstacleRef, positionKey, shiftWorldX, shiftWorldY, stageRef, zoom]);

  return (
    <div
      ref={barRef}
      style={{
        position: 'absolute',
        left: `calc(50% + ${shiftWorldX}px)`,
        top: shiftWorldY,
        transform: 'translate(-50%, calc(-100% - 104px)) scale(var(--invZoom))',
        transformOrigin: 'center bottom',
        pointerEvents: 'auto',
      }}
      onPointerDown={(event) => event.stopPropagation()}
    >
      {children}
    </div>
  );
}

export default function AdvancedVisualAgentTab(props: { workspaceId: string; initialPrompt?: string; transfer?: VisualAgentTransfer | null }) {
  // workspaceId：视觉创作 Agent 的稳定主键（用于替代易漂移的 sessionId）
  const workspaceId = String(props.workspaceId ?? '').trim();
  const initialPromptFromProps = String(props.initialPrompt ?? '').trim();
  const [workspace, setWorkspace] = useState<VisualAgentWorkspace | null>(null);
  const [booting, setBooting] = useState(true);
  // 应用资格属于当前工作区，不是「曾经恢复过一次」。失败与切换均不能借用旧资格。
  const canvasBootedRef = useRef<string | null>(null);
  const workspaceIdRef = useRef(workspaceId);
  workspaceIdRef.current = workspaceId;
  const workspaceReady = !booting && workspace?.id === workspaceId && canvasBootedRef.current === workspaceId;
  const workspaceReadyRef = useRef(workspaceReady);
  workspaceReadyRef.current = workspaceReady;
  // 回调可能跨越弹窗等待或保留旧闭包；提交时同时核对最新 readiness 和归属。
  const canEditCanvas = useCallback(
    () => workspaceReadyRef.current && workspaceIdRef.current === workspaceId,
    [workspaceId],
  );
  const { isMobile } = useBreakpoint();
  const [mobileShowChat, setMobileShowChat] = useState(false);
  // 移动端默认使用 hand 工具，以便直接拖拽画布
  const [activeTool, setActiveTool] = useState<CanvasTool>(
    typeof window !== 'undefined' && window.innerWidth < 768 ? 'hand' : 'select'
  );
  const DEFAULT_ZOOM = 0.5;

  const [modelsLoading, setModelsLoading] = useState(true);
  const [modelsError, setModelsError] = useState<{ message: string; requestId?: string | null } | null>(null);
  // 业务模型目录，模型池只属于网关内部调度，不进入创作选择器。
  const [imageGenPools, setImageGenPools] = useState<ModelGroupForApp[]>([]);

  // 将模型目录转换为 Model 兼容对象，用于选择器展示
  // 扩展 Model 类型以包含来源标记
  type ModelWithSource = VisualAgentModelOption;
  // 使用后端授权的业务模型列表
  const filteredPools = useMemo(() => {
    return imageGenPools;
  }, [imageGenPools]);

  const poolModels = useMemo<ModelWithSource[]>(() => {
    return buildVisualAgentModelOptions(filteredPools);
  }, [filteredPools]);

  // 只展示逻辑模型，不将默认池包装成可选模型。
  const allImageGenModels = useMemo<ModelWithSource[]>(() => {
    return poolModels;
  }, [poolModels]);

  const serverDefaultModel = useMemo(() => {
    // 排序与默认互不相关；默认不可用也不能偷偷改选另一型号。
    return selectVisualModel(allImageGenModels, true);
  }, [allImageGenModels]);

  const userId = useAuthStore((s) => s.user?.userId ?? '');
  // 默认尺寸：从 sessionStorage 读取用户偏好，fallback 到 1K 方形
  const defaultSizeKey = userId ? `prdAdmin.visualAgent.defaultSize.${userId}` : '';
  const [savedDefaultSize, _setSavedDefaultSize] = useState<string>(() => {
    if (!defaultSizeKey) return '1024x1024';
    try { return sessionStorage.getItem(defaultSizeKey) || '1024x1024'; } catch { return '1024x1024'; }
  });
  const setSavedDefaultSize = useCallback((size: string) => {
    _setSavedDefaultSize(size);
    if (defaultSizeKey) { try { sessionStorage.setItem(defaultSizeKey, size); } catch { /* ignore */ } }
  }, [defaultSizeKey]);
  const imageGenSize = savedDefaultSize;
  const setFullBleedMain = useLayoutStore((s) => s.setFullBleedMain);
  // 专注模式属于临时态：离开页面必须恢复，避免影响其他页面布局
  useEffect(() => {
    return () => setFullBleedMain(false);
  }, [setFullBleedMain]);
  const splitKey = userId ? `prdAdmin.visualAgent.splitWidth.${userId}` : '';
  const SPLIT_MIN = 240;
  const SPLIT_MAX = 360;

  // 模型偏好：按账号持久化到数据库
  const [modelPrefOpen, setModelPrefOpen] = useState(false);
  // 画布智能输入框的模型/尺寸选择面板
  const [quickModelOpen, setQuickModelOpen] = useState(false);
  const [quickSizeOpen, setQuickSizeOpen] = useState(false);
  const [modelPrefAuto, setModelPrefAuto] = useState(true);
  const [modelPrefModelId, setModelPrefModelId] = useState<string>('');
  const [modelPrefReady, setModelPrefReady] = useState(false);
  // 用户偏好：智能切换（遇到不可用模型时是否弹窗询问）；默认 true，关闭则进入严格模式
  const smartModelFallback = useVisualAgentPrefsStore((s) => s.smartModelFallback);
  const setSmartModelFallback = useVisualAgentPrefsStore((s) => s.setSmartModelFallback);
  // 模型切换确认对话框
  type FallbackPrompt = {
    original: { id: string; label: string };
    suggestion: { id: string; label: string } | null;
    resolve: (choice: 'switch' | 'keep' | 'cancel') => void;
  };
  const [fallbackPrompt, setFallbackPrompt] = useState<FallbackPrompt | null>(null);
  const modelPrefSaveRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sizeSelectorOpen, setSizeSelectorOpen] = useState(false);

  // 水印配置
  const [watermarkStatus, setWatermarkStatus] = useState<{ enabled: boolean; name?: string | null }>({ enabled: false });
  const handleWatermarkStatusChange = useCallback((status: { hasActiveConfig: boolean; activeId?: string; activeName?: string }) => {
    setWatermarkStatus({ enabled: status.hasActiveConfig, name: status.activeName ?? null });
  }, []);
  const watermarkPanelRef = useRef<WatermarkSettingsPanelHandle | null>(null);
  const configDialogRef = useRef<ConfigDialogHandle | null>(null);
  const enabledImageModels = useMemo(() => allImageGenModels.filter((m) => m.enabled), [allImageGenModels]);

  // 风格统一
  const [stylePrompt, setStylePrompt] = useState('');
  const [stylePopoverOpen, setStylePopoverOpen] = useState(false);
  const [stylePromptDraft, setStylePromptDraft] = useState('');
  const stylePromptActive = stylePrompt.trim().length > 0;

  // ── 快捷操作 (Quick Actions) ──
  const [diyQuickActions, setDiyQuickActions] = useState<QuickActionConfig[]>([]);
  const diyQuickActionsReadyRef = useRef(false);
  /** 合并后的快捷操作列表：内置 + DIY */
  const mergedQuickActions = useMemo<QuickAction[]>(() => {
    const diyMapped: QuickAction[] = diyQuickActions
      .filter((a) => a.name.trim() && a.prompt.trim())
      .map((a) => ({ ...a, isDiy: true }));
    return [...BUILTIN_QUICK_ACTIONS, ...diyMapped];
  }, [diyQuickActions]);
  const [quickEditRunning, setQuickEditRunning] = useState(false);
  const [quickActionDialogOpen, setQuickActionDialogOpen] = useState(false);
  const [layeringProgress, setLayeringProgress] = useState<{
    sourceKey: string;
    /** 进度要显示在右侧那个 Frame 的头部，所以必须能对上是哪一组。 */
    groupId: string;
    phase: string;
    completed?: number;
    total?: number;
  } | null>(null);
  // 分层的并发闸门用 ref 而不是 state：导出 PSD 会在同一个 tick 里接着调分层，
  // 读 state 会读到上一轮渲染的旧值。
  const layeringRunningRef = useRef(false);
  /** 图层面板当前挂在哪个分层组上；null = 面板收起。 */
  const [layerPanelGroupId, setLayerPanelGroupId] = useState<string | null>(null);
  // 拆几层由用户定。纯 UI 偏好、发版后用旧值无害，按 no-localstorage 的例外清单可用 localStorage。
  // 摆放方式是纯 UI 偏好（发版后用旧值无害），按 no-localstorage 规则可以进 localStorage。
  const [layerLayoutMode, setLayerLayoutMode] = useState<'stacked' | 'spread'>(() => {
    try { return localStorage.getItem('prdAdmin.visualAgent.layerLayout') === 'spread' ? 'spread' : 'stacked'; }
    catch { return 'stacked'; }
  });
  const [layerCountPref, setLayerCountPref] = useState<number>(() => {
    try { return clampLayerCount(localStorage.getItem('prdAdmin.visualAgent.layerCount')); }
    catch { return AI_LAYER_COUNT; }
  });
  const updateLayerCountPref = useCallback((value: number) => {
    const next = clampLayerCount(value);
    setLayerCountPref(next);
    try { localStorage.setItem('prdAdmin.visualAgent.layerCount', String(next)); } catch { /* 存不下不影响本次使用 */ }
  }, []);
  /**
   * 用自己的话说想怎么拆（「把人物和风景分开」）。
   *
   * 层数不该是唯一入口——「我就想把人物和冰淇淋分开」用数字根本表达不了，
   * 选 2 层很可能拆出人物和冰淇淋而不是人物和风景（2026-08-10 用户原话）。
   * 所以自然语言是主入口，层数退居可选提示。
   *
   * 存 sessionStorage，**不能**跟层数/摆法一样进 localStorage。我原来把它一并归成
   * 「纯 UI 偏好」是自己给自己开脱：层数是个数字、摆法是个枚举，旧值无害；而这行字是
   * **用户写的、会被当成模型输入去跑一次要花钱的调用**。落 localStorage 就会跨登出留存，
   * 共用浏览器时下一个账号打开面板，默认拆法是上一个人写的内容，还会静默改变他那次
   * 付费调用的结果——内容跨账号泄漏 + 结果被悄悄改（Codex PR #1363 P1）。
   * no-localstorage 的默认档就是 sessionStorage，这里回到默认档。
   */
  const [layerIntentPref, setLayerIntentPref] = useState<string>(() => {
    try { return sessionStorage.getItem('prdAdmin.visualAgent.layerIntent') ?? ''; }
    catch { return ''; }
  });
  const updateLayerIntentPref = useCallback((value: string) => {
    const next = String(value ?? '').slice(0, 200);
    setLayerIntentPref(next);
    try { sessionStorage.setItem('prdAdmin.visualAgent.layerIntent', next); } catch { /* 存不下不影响本次使用 */ }
  }, []);
  // 一次性清掉旧版留在 localStorage 里的那份，否则老用户的浏览器里它会一直躺着。
  useEffect(() => {
    try { localStorage.removeItem('prdAdmin.visualAgent.layerIntent'); } catch { /* 清不掉就算了 */ }
  }, []);
  const [layerExportBusy, setLayerExportBusy] = useState<string | null>(null);
  // 分层完成后要把 Frame 收进视野，但视角函数定义在下面，用 ref 打通前后引用顺序。
  const animateCameraToFitRectRef = useRef<
    ((rect: { x: number; y: number; w: number; h: number }, opts?: { maxZoom?: number; rightInset?: number }) => void) | null
  >(null);
  // 局部重绘（Inpainting）状态
  const [inpaintTarget, setInpaintTarget] = useState<CanvasImageItem | null>(null);
  // 提示词模式：按账号持久化（不写 DB）
  // - 开启（智能优化）：调用 clarify API 将用户输入改写为英文生图提示词，再生图
  // - 关闭（直连模式）：跳过 AI 处理，直接把输入原样作为 prompt 发给生图模型
  const directPromptKey = userId ? `prdAdmin.visualAgent.directPrompt.${userId}` : '';
  // 需求：默认关闭智能优化；仅用户手动开启才生效；程序不得自动变更此值
  const [directPrompt, setDirectPrompt] = useState(false);
  const [directPromptReady, setDirectPromptReady] = useState(false);
  const effectiveModel = useMemo(() => {
    return selectVisualModel(allImageGenModels, modelPrefAuto, modelPrefModelId);
  }, [allImageGenModels, modelPrefAuto, modelPrefModelId]);

  // 尺寸选项（后端按分辨率分组返回，前端直接使用，无需转换）
  type SizeOption = { size: string; aspectRatio: string };
  type SizesByResolutionType = Record<'1k' | '2k' | '4k', SizeOption[]>;
  const [sizesByResolution, setSizesByResolution] = useState<SizesByResolutionType>({ '1k': [], '2k': [], '4k': [] });
  // 仅“尺寸语义不适用”的模型隐藏选择器；提示词传输型自适应模型仍允许用户选尺寸。
  const [currentModelSizesNotApplicable, setCurrentModelSizesNotApplicable] = useState(false);
  const [currentModelInpainting, setCurrentModelInpainting] = useState<boolean | null>(null);

  useEffect(() => {
    // 生成和尺寸查询均使用业务模型标识；adapter-info 转发网关发布的能力，
    // 前端不自行选择池成员或猜测上游型号。
    let cancelled = false;
    setSizesByResolution({ '1k': [], '2k': [], '4k': [] });
    setCurrentModelSizesNotApplicable(false);
    setCurrentModelInpainting(null);
    setInpaintTarget(null);
    const modelCode = effectiveModel?.actualModelId || effectiveModel?.modelName;
    if (!modelCode) {
      setSizesByResolution({ '1k': [], '2k': [], '4k': [] });
      setCurrentModelSizesNotApplicable(false);
      return;
    }

    getVisualAgentAdapterInfo(modelCode)
      .then((res) => {
        if (cancelled) return;
        setCurrentModelInpainting(res.success && res.data?.matched ? res.data.supportsInpainting === true : null);
        if (res.success && res.data?.matched && res.data.sizesByResolution) {
          const data = res.data.sizesByResolution;
          setSizesByResolution({
            '1k': Array.isArray(data['1k']) ? data['1k'] : [],
            '2k': Array.isArray(data['2k']) ? data['2k'] : [],
            '4k': Array.isArray(data['4k']) ? data['4k'] : [],
          });
          setCurrentModelSizesNotApplicable(res.data.sizesNotApplicable === true);
        } else {
          setSizesByResolution({ '1k': [], '2k': [], '4k': [] });
          setCurrentModelSizesNotApplicable(false);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setSizesByResolution({ '1k': [], '2k': [], '4k': [] });
        setCurrentModelSizesNotApplicable(false);
      });
    return () => { cancelled = true; };
  }, [effectiveModel]);

  // 按比例分组，每个比例只保留一个尺寸
  const ratiosByResolution = useMemo(() => {
    const result: Record<'1k' | '2k' | '4k', Map<string, SizeOption>> = {
      '1k': new Map(),
      '2k': new Map(),
      '4k': new Map(),
    };
    for (const tier of ['1k', '2k', '4k'] as const) {
      for (const opt of sizesByResolution[tier]) {
        const ratio = opt.aspectRatio || 'unknown';
        if (!result[tier].has(ratio)) result[tier].set(ratio, opt);
      }
    }
    return result;
  }, [sizesByResolution]);

  // 尺寸到比例的映射（使用后端返回的 aspectRatio，避免 GCD 计算偏差）
  const sizeToAspectMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const tier of ['1k', '2k', '4k'] as const) {
      for (const opt of sizesByResolution[tier]) {
        if (opt.size && opt.aspectRatio) {
          map.set(opt.size.toLowerCase(), opt.aspectRatio);
        }
      }
    }
    return map;
  }, [sizesByResolution]);

  // 所有尺寸的扁平列表（用于验证）
  const allSizeOptions = useMemo(() => {
    return [...sizesByResolution['1k'], ...sizesByResolution['2k'], ...sizesByResolution['4k']];
  }, [sizesByResolution]);

  // 初始化水印配置
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await getWatermarkByApp({ appKey: 'visual-agent' });
      if (cancelled) return;
      if (res?.success && res.data) {
        const config = res.data;
        setWatermarkStatus({
          enabled: true,
          name: config.name || config.text || null,
        });
      } else {
        setWatermarkStatus({ enabled: false, name: null });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const INITIAL_MSG_LIMIT = 50;
  const LOAD_MORE_LIMIT = 50;

  const [messages, setMessages] = useState<UiMsg[]>([
    {
      id: 'assistant-hello',
      role: 'Assistant',
      content:
        'Hi，我是你的 AI 设计师。描述你想要的画面，我会自动将你的描述优化为专业的生图提示词，然后把生成结果放到左侧画板。你可以用中文、英文或任何方式表达创意！',
      ts: Date.now(),
    },
  ]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const loadingMoreRef = useRef(false);

  const [uploadToast, setUploadToast] = useState<{ text: string } | null>(null);
  const uploadToastTimerRef = useRef<number | null>(null);
  const uploadToastPriorityRef = useRef<'info' | 'warning'>('info');
  const showUploadToast = useCallback((text: string, priority: 'info' | 'warning' = 'info') => {
    const t = String(text ?? '').trim();
    if (!t) return;
    // 批量上传仍在异步完成时，成功提示不能抹掉“部分输入未上传”的警告。
    if (priority === 'info' && uploadToastPriorityRef.current === 'warning') return;
    uploadToastPriorityRef.current = priority;
    setUploadToast({ text: t });
    if (uploadToastTimerRef.current != null) {
      window.clearTimeout(uploadToastTimerRef.current);
      uploadToastTimerRef.current = null;
    }
    uploadToastTimerRef.current = window.setTimeout(() => {
      setUploadToast(null);
      uploadToastTimerRef.current = null;
      uploadToastPriorityRef.current = 'info';
    }, priority === 'warning' ? 6000 : 1600);
  }, []);
  useEffect(() => {
    return () => {
      if (uploadToastTimerRef.current != null) window.clearTimeout(uploadToastTimerRef.current);
      uploadToastTimerRef.current = null;
    };
  }, []);

  // 右侧对话输入（与画布快捷输入互不影响）
  const [input, setInput] = useState('');
  // 画布快捷输入（仅在选中生成器区域时出现）
  const [quickInput, setQuickInput] = useState('');
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const quickInputRef = useRef<HTMLTextAreaElement | null>(null);
  const quickPanelRef = useRef<HTMLDivElement | null>(null); // 快捷输入框容器，用于 GPU 加速更新
  const activeComposerRef = useRef<'right' | 'quick'>('right');

  // 两阶段选择富文本编辑器 ref
  const richComposerRef = useRef<TwoPhaseRichComposerRef | null>(null);
  const composingRef = useRef(false);
  const [composerSize, setComposerSize] = useState<string | null>(null);
  const composerSizeAutoRef = useRef(true);
  /** 用户手动选择尺寸时调用：同时更新 composerSize + savedDefaultSize（持久化偏好） */
  const setComposerSizeManual = useCallback((size: string) => {
    composerSizeAutoRef.current = false;
    setComposerSize(size);
    setSavedDefaultSize(size);
  }, []);
  const inputPanelRef = useRef<HTMLDivElement | null>(null);
  const MIN_TA_HEIGHT = 132; // 默认高度较之前下降约 1/4（177 -> 132）
  const [mentionOpen, setMentionOpen] = useState(false);
  const [mentionQuery, setMentionQuery] = useState('');
  const [mentionAtPos, setMentionAtPos] = useState<number | null>(null);
  const [asciiOpen, setAsciiOpen] = useState(false);
  const [asciiSource, setAsciiSource] = useState('');
  const [drawingBoardOpen, setDrawingBoardOpen] = useState(false);

  const [canvas, setCanvas] = useState<CanvasImageItem[]>([]);
  const canvasRef = useRef<CanvasImageItem[]>([]);
  // 已上传的参考图会直接进入生成，不再有网络等待让 React 提交画布。
  // 同步更新供生成前保存的快照。若还有排队中的编辑，在最新状态上重放本次增量。
  const updateCanvasForSend = useCallback((update: (items: CanvasImageItem[]) => CanvasImageItem[]) => {
    const before = canvasRef.current;
    const next = update(before);
    canvasRef.current = next;
    setCanvas(prev => prev === before ? next : update(prev));
  }, []);
  const onCanvasImageError = (item: CanvasImageItem) => {
    setCanvas(prev => prev.map(x => {
      if (x.key !== item.key || x.src !== item.src || x.canvasPreviewUrl !== item.canvasPreviewUrl) return x;
      if (x.canvasPreviewUrl) return { ...x, canvasPreviewUrl: undefined };
      return { ...x, status: 'error', errorMessage: x.errorMessage || '图片不可用（可能已删除或地址失效）' };
    }));
  };
  const semanticLayerFrames = useMemo(() => collectSemanticLayerFrames(canvas), [canvas]);

  // 图片选项（用于 @ 下拉菜单）
  const imageOptions = useMemo<ImageOption[]>(() => {
    return canvas
      .filter((it) => (it.kind ?? 'image') === 'image' && it.src)
      .map((it) => {
        const id = it.refId ?? 0;
        return {
          key: it.key,
          refId: id,
          src: it.canvasPreviewUrl || it.src || '',
          label: guessRefName(it) || `img${id}`,
        };
      })
      .filter((opt) => opt.refId > 0);
  }, [canvas]);

  const [selectedKeys, setSelectedKeys] = useState<string[]>([]);
  const selectedKeysRef = useRef<string[]>([]);
  useEffect(() => {
    selectedKeysRef.current = selectedKeys;
  }, [selectedKeys]);
  const primarySelectedKey = selectedKeys[0] ?? '';
  const selected = useMemo(() => canvas.find((x) => x.key === primarySelectedKey) ?? null, [canvas, primarySelectedKey]);
  const isSelectedKey = (k: string) => selectedKeys.includes(k);

  // 两阶段选择：跟踪当前有 pending chip 的图片 key（灰色，待确认）
  // 通过 TwoPhaseRichComposer 的 onPendingKeysChange 回调自动更新
  const [pendingChipKeys, setPendingChipKeys] = useState<Set<string>>(new Set());
  const isPendingKey = (k: string) => pendingChipKeys.has(k);
  const handlePendingKeysChange = useCallback((keys: Set<string>) => {
    setPendingChipKeys(keys);
  }, []);

  // [已废弃] clearPendingChips - 应使用 selectionManagerRef.current.clear() 代替

  /**
   * ============================================================
   * 选择状态管理器 - 所有修改 selectedKeys 的操作必须通过这里
   * ============================================================
   *
   * 设计原则：
   * - 禁止直接调用 setSelectedKeys（除了这个管理器内部）
   * - 所有选择操作通过 selectionManager 进行
   * - 自动判断是否需要同步 chip（只有图片类型需要）
   */
  const selectionManagerRef = useRef<{
    /** 清空选中（四个球 + chip 一起清除） */
    clear: () => void;
    /** 设置选中（替换模式，自动同步 chip） */
    set: (keys: string[]) => void;
    /** 添加选中（追加模式，自动同步 chip） */
    add: (keys: string[]) => void;
    /** 移除选中（自动同步 chip） */
    remove: (keys: string[]) => void;
    /** 设置选中但不同步 chip（仅用于非图片类型如 generator/shape/text） */
    setWithoutChip: (keys: string[]) => void;
  } | null>(null);

  const selectedSingleImageForComposer = useMemo(() => {
    if (selectedKeys.length !== 1) return null;
    const it = selected;
    if (!it) return null;
    if ((it.kind ?? 'image') !== 'image') return null;
    const src = String(it.src ?? '').trim();
    if (!src) return null;
    return it;
  }, [selected, selectedKeys.length]);

  // 注：已删除 selectedImagesForComposer（老代码），现在使用 TwoPhaseRichComposer 管理 chip 显示

  const autoSizeForSelectedImage = useMemo(() => {
    const it = selectedSingleImageForComposer;
    if (!it) return null;
    const dim =
      it.naturalW && it.naturalH
        ? { w: Math.max(1, Math.round(it.naturalW)), h: Math.max(1, Math.round(it.naturalH)) }
        : null;
    return computeRequestedSizeByRefRatio(dim) ?? '1024x1024';
  }, [selectedSingleImageForComposer]);

  // 单选图片时：默认尺寸随选中图自动推断；用户手动更换后，仅对本次发送有效
  const composerRefKeyRef = useRef<string>('');
  useEffect(() => {
    const k = selectedSingleImageForComposer?.key ?? '';
    const autoSize = autoSizeForSelectedImage ?? '1024x1024';
    if (!k) {
      composerRefKeyRef.current = '';
      composerSizeAutoRef.current = true;
      setComposerSize(null);
      return;
    }
    if (composerRefKeyRef.current !== k) {
      composerRefKeyRef.current = k;
      composerSizeAutoRef.current = true;
      setComposerSize(autoSize);
      return;
    }
    // 同一张图：仅在“自动模式”下跟随像素尺寸变化（例如图片 onLoad 后 naturalW/H 刚补齐）
    if (composerSizeAutoRef.current) setComposerSize(autoSize);
  }, [autoSizeForSelectedImage, selectedSingleImageForComposer?.key]);

  // 当 sizesByResolution 变化时，如果当前尺寸不在支持列表中，自动选择一个有效尺寸
  useEffect(() => {
    if (allSizeOptions.length === 0) return;
    const currentSize = composerSize ?? imageGenSize;
    const isCurrentValid = allSizeOptions.some((opt) => opt.size?.toLowerCase() === currentSize.toLowerCase());
    if (!isCurrentValid) {
      // 先尝试保持当前比例，切换到支持的分辨率
      const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
      const priorities = ['2k', '1k', '4k'] as const;
      // 第一轮：找相同比例的
      for (const tier of priorities) {
        const sameAspectOpt = ratiosByResolution[tier].get(currentAspect);
        if (sameAspectOpt?.size) {
          composerSizeAutoRef.current = false;
          setComposerSize(sameAspectOpt.size);
          return;
        }
      }
      // 第二轮：退而求其次，选择任意可用尺寸
      for (const tier of priorities) {
        const firstOpt = ratiosByResolution[tier].values().next().value;
        if (firstOpt?.size) {
          composerSizeAutoRef.current = false;
          setComposerSize(firstOpt.size);
          return;
        }
      }
    }
  }, [allSizeOptions, ratiosByResolution, composerSize, sizeToAspectMap]);

  // 从涌现带来的海报要竖版：每次打开等当前模型的尺寸读到以后放一次，重试也按竖版；之后用户改的不覆盖
  const [wantsPortrait, setWantsPortrait] = useState(false);
  const fromEmergence = Boolean(workspace?.emergenceWorkId);
  useEffect(() => { if (fromEmergence) setWantsPortrait(true); }, [fromEmergence]);
  useEffect(() => {
    if (!wantsPortrait || allSizeOptions.length === 0) return;
    setWantsPortrait(false);
    const portrait = portraitSize([...sizesByResolution['2k'], ...sizesByResolution['1k'], ...sizesByResolution['4k']]);
    if (!portrait) return;
    composerSizeAutoRef.current = false;
    setComposerSize(portrait);
  }, [wantsPortrait, allSizeOptions, sizesByResolution]);

  // 尺寸联动：当通过智能面板修改 composerSize 时，同步更新画布上选中的 Generator 的尺寸
  // 使用 ref 追踪上一次的 composerSize，避免在 canvas 变化时重复触发
  const prevComposerSizeRef = useRef<string | null>(null);
  useEffect(() => {
    if (!canEditCanvas()) return;
    if (!composerSize) return;
    // 仅在用户手动选择尺寸时（非自动模式）才联动
    if (composerSizeAutoRef.current) return;
    // 仅在 composerSize 实际变化时才执行
    if (prevComposerSizeRef.current === composerSize) return;
    prevComposerSizeRef.current = composerSize;

    const k = selectedKeys[0];
    if (!k) return;
    const it = canvas.find((x) => x.key === k);
    if (!it || (it.kind ?? 'image') !== 'generator') return;
    // 解析尺寸字符串（如 "768x1024"）
    const m = /^(\d+)\s*[xX×]\s*(\d+)$/i.exec(composerSize);
    if (!m) return;
    const newW = parseInt(m[1], 10);
    const newH = parseInt(m[2], 10);
    const oldW = it.w ?? 1024;
    const oldH = it.h ?? 1024;
    // 避免重复更新
    if (oldW === newW && oldH === newH) return;
    // 围绕中心点变化：调整 x, y 使中心点保持不变
    const oldCx = (it.x ?? 0) + oldW / 2;
    const oldCy = (it.y ?? 0) + oldH / 2;
    const newX = oldCx - newW / 2;
    const newY = oldCy - newH / 2;
    setCanvas((prev) =>
      prev.map((x) => (x.key === k ? { ...x, x: newX, y: newY, w: newW, h: newH } : x))
    );
  }, [composerSize, selectedKeys, canvas, canEditCanvas, workspaceReady]);

  // 注：已删除老代码的 selectedImagesForComposer 显示区域
  // TwoPhaseRichComposer 内部自己管理 chip 显示，不需要外部 padding
  const composerMetaPadTop = 0;

  const HOVER_MENU_CLOSE_DELAY_MS = 320;

  // activeTool 已在上方通过 isMobile 初始化：移动端默认 'hand'，桌面端默认 'select'
  const [toolMenuOpen, setToolMenuOpen] = useState(false);
  const toolMenuCloseTimerRef = useRef<number | null>(null);
  const [shapeMenuOpen, setShapeMenuOpen] = useState(false);
  const shapeMenuCloseTimerRef = useRef<number | null>(null);

  const [placing, setPlacing] = useState<CanvasPlacing>(null);
  const [textEdit, setTextEdit] = useState<{ open: boolean; key: string; value: string }>({ open: false, key: '', value: '' });

  // 画布（无限平面）视口：camera + zoom
  // 性能关键：高频交互（wheel/pan/drag）不走 React setState，否则会触发整棵画布重渲染导致“不跟手”
  // 用 ref + rAF 直接更新 worldRef 的 transform；state 仅用于 UI 展示（低频同步）
  const [zoom, setZoom] = useState(DEFAULT_ZOOM);
  const cameraAnimRef = useRef<number | null>(null);
  const [camera, setCamera] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const zoomRef = useRef(DEFAULT_ZOOM);
  const cameraRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });
  const rafTransformRef = useRef<number | null>(null);
  const viewportUiSync = useMemo(() => createViewportUiSync(() => {
    setZoom(zoomRef.current);
    setCamera({ ...cameraRef.current });
  }), []);
  useEffect(() => () => {
    cancelViewportAnimation(cameraAnimRef);
    viewportUiSync.cancel();
    if (rafTransformRef.current != null) window.cancelAnimationFrame(rafTransformRef.current);
    rafTransformRef.current = null;
  }, [viewportUiSync]);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const chatPanelRef = useRef<HTMLDivElement | null>(null);
  const worldRef = useRef<HTMLDivElement | null>(null);
  const worldUiRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ w: number; h: number }>({ w: 0, h: 0 });
  const stageSizeRef = useRef<{ w: number; h: number }>({ w: 0, h: 0 });
  const canvasOpLockRef = useRef<Promise<void>>(Promise.resolve());

  // 用于精确计算“文件名/尺寸”标签的文本宽度（避免窗口缩放时裁剪不准）
  const labelMeasureCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const labelFontRef = useRef<{ font: string; letterSpacingPx: number } | null>(null);
  useLayoutEffect(() => {
    try {
      const span = document.createElement('span');
      span.className = 'text-[11px] font-semibold';
      span.style.position = 'fixed';
      span.style.left = '-9999px';
      span.style.top = '-9999px';
      span.style.visibility = 'hidden';
      span.style.whiteSpace = 'nowrap';
      span.textContent = 'X';
      document.body.appendChild(span);
      const cs = window.getComputedStyle(span);
      const font = cs.font || `${cs.fontWeight} ${cs.fontSize} ${cs.fontFamily}`;
      const ls = cs.letterSpacing;
      let letterSpacingPx = 0;
      if (ls && ls !== 'normal') {
        const n = Number.parseFloat(ls);
        if (Number.isFinite(n)) letterSpacingPx = n;
      }
      labelFontRef.current = { font, letterSpacingPx };
      document.body.removeChild(span);
    } catch {
      // ignore：回退到粗略估算
      labelFontRef.current = { font: '600 11px system-ui', letterSpacingPx: 0 };
    }
  }, []);

  const measureLabelTextPx = useCallback((text: string): number => {
    const t = String(text ?? '');
    if (!t) return 0;
    const info = labelFontRef.current;
    const font = info?.font || '600 11px system-ui';
    const letterSpacingPx = info?.letterSpacingPx || 0;
    let canvas = labelMeasureCanvasRef.current;
    if (!canvas) {
      canvas = document.createElement('canvas');
      labelMeasureCanvasRef.current = canvas;
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return Math.ceil(t.length * 7);
    ctx.font = font;
    const w = ctx.measureText(t).width;
    const w2 = w + Math.max(0, t.length - 1) * letterSpacingPx;
    return Math.ceil(w2);
  }, []);

  useEffect(() => {
    canvasRef.current = canvas;
  }, [canvas]);

  const applyWorldTransform = useCallback(() => {
    const el = worldRef.current;
    const ui = worldUiRef.current;
    if (!el) return;
    const z = zoomRef.current;
    const cam = cameraRef.current;
    const tf = `translate(${Math.round(cam.x)}px, ${Math.round(cam.y)}px) scale(${z})`;
    el.style.transform = tf;
    el.style.transformOrigin = '0 0';
    el.style.setProperty('--zoom', String(z));
    el.style.setProperty('--invZoom', String(1 / Math.max(0.0001, z)));
    if (ui) {
      ui.style.transform = tf;
      ui.style.transformOrigin = '0 0';
      ui.style.setProperty('--zoom', String(z));
      ui.style.setProperty('--invZoom', String(1 / Math.max(0.0001, z)));
    }
    // 同步画布背景网格（点阵随 pan/zoom 运动）
    const stageEl = stageRef.current;
    if (stageEl) {
      const gridBase = 48;
      const sz = gridBase * z;
      stageEl.style.backgroundSize = `${sz}px ${sz}px`;
      stageEl.style.backgroundPosition = `${cam.x % sz}px ${cam.y % sz}px`;
    }
    // 同步更新快捷输入框位置（避免 React 状态延迟导致不跟手）
    const quickPanel = quickPanelRef.current;
    const gen = selectedGeneratorRef.current;
    if (quickPanel && gen) {
      const x = Math.round(((gen.x ?? 0) + (gen.w ?? 1024) / 2) * z + cam.x);
      const y = Math.round(((gen.y ?? 0) + (gen.h ?? 1024)) * z + cam.y + 26);
      quickPanel.style.transform = `translate(${x}px, ${y}px) translate(-50%, 0)`;
    }
  }, []);

  const scheduleWorldTransform = useCallback(
    (syncUi = false) => {
      if (rafTransformRef.current != null) return;
      rafTransformRef.current = window.requestAnimationFrame(() => {
        rafTransformRef.current = null;
        applyWorldTransform();
        // 保持低频更新，同时保证最后一次缩放/平移同步到进度层和比例数字。
        viewportUiSync.schedule(syncUi);
      });
    },
    [applyWorldTransform, viewportUiSync]
  );

  const setViewport = useCallback(
    (nextZoom: number, nextCamera: { x: number; y: number }, opts?: { syncUi?: boolean }) => {
      zoomRef.current = nextZoom;
      cameraRef.current = nextCamera;
      scheduleWorldTransform(Boolean(opts?.syncUi));
    },
    [scheduleWorldTransform]
  );

  // Space 平移 + 框选
  const [spacePressed, setSpacePressed] = useState(false);
  const [panning, setPanning] = useState(false);
  const effectiveTool: CanvasTool = spacePressed ? 'hand' : activeTool;
  const tempHand = spacePressed && activeTool !== 'hand';
  const panRef = useRef<{ active: boolean; pointerId: number; startX: number; startY: number; baseCamX: number; baseCamY: number }>({
    active: false,
    pointerId: -1,
    startX: 0,
    startY: 0,
    baseCamX: 0,
    baseCamY: 0,
  });
  const dragItemsRef = useRef<{
    active: boolean;
    confirmed: boolean; // 移动端拖拽死区：超过阈值后才确认拖拽意图
    pointerId: number;
    startClientX: number;
    startClientY: number;
    keys: string[];
    /**
     * 拖拽起点。除了当前位置，还要记住「原位」(layerHome*)——
     * 那是切回原位叠放 / 平铺展开时的锚点，拖动必须让它跟着走。
     */
    base: Record<string, { x: number; y: number; homeX?: number; homeY?: number }>;
  }>({ active: false, confirmed: false, pointerId: -1, startClientX: 0, startClientY: 0, keys: [], base: {} });
  // 双指捏合进行中标志：捏合期间 React 侧 pointerdown 处理器（框选/元素拖拽/resize）必须让位，
  // 否则第二根手指的同一事件会在原生监听清理后又被委托处理器重新武装（Codex review P2）
  const pinchActiveRef = useRef(false);

  type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';
  const [resizing, setResizing] = useState(false);
  const resizeRef = useRef<{
    active: boolean;
    pointerId: number;
    key: string;
    corner: ResizeCorner;
    lockAspect?: boolean;
    aspectRatio?: number;
    startClientX: number;
    startClientY: number;
    baseX: number;
    baseY: number;
    baseW: number;
    baseH: number;
  }>({
    active: false,
    pointerId: -1,
    key: '',
    corner: 'se',
    lockAspect: false,
    aspectRatio: undefined,
    startClientX: 0,
    startClientY: 0,
    baseX: 0,
    baseY: 0,
    baseW: 0,
    baseH: 0,
  });

  const applyResizeFromClient = useCallback((clientX: number, clientY: number) => {
    if (!canEditCanvas()) return;
    const rz = resizeRef.current;
    if (!rz.active) return;
    const dx = (clientX - rz.startClientX) / zoomRef.current;
    const dy = (clientY - rz.startClientY) / zoomRef.current;
    const minSize = 40;
    const baseLeft = rz.baseX;
    const baseTop = rz.baseY;
    const baseRight = rz.baseX + rz.baseW;
    const baseBottom = rz.baseY + rz.baseH;

    let left = baseLeft;
    let top = baseTop;
    let right = baseRight;
    let bottom = baseBottom;

    if (rz.corner === 'se') {
      right = baseRight + dx;
      bottom = baseBottom + dy;
      right = Math.max(baseLeft + minSize, right);
      bottom = Math.max(baseTop + minSize, bottom);
    } else if (rz.corner === 'nw') {
      left = baseLeft + dx;
      top = baseTop + dy;
      left = Math.min(baseRight - minSize, left);
      top = Math.min(baseBottom - minSize, top);
    } else if (rz.corner === 'ne') {
      right = baseRight + dx;
      top = baseTop + dy;
      right = Math.max(baseLeft + minSize, right);
      top = Math.min(baseBottom - minSize, top);
    } else if (rz.corner === 'sw') {
      left = baseLeft + dx;
      bottom = baseBottom + dy;
      left = Math.min(baseRight - minSize, left);
      bottom = Math.max(baseTop + minSize, bottom);
    }

    const nextW = Math.max(minSize, right - left);
    const nextH = Math.max(minSize, bottom - top);

    let outLeft = left;
    let outTop = top;
    let outW = nextW;
    let outH = nextH;

    // 对图片/生成器默认锁定比例（避免 object-fit: contain 产生“留白幽灵框”）
    if (rz.lockAspect && typeof rz.aspectRatio === 'number' && Number.isFinite(rz.aspectRatio) && rz.aspectRatio > 0) {
      const ratio = rz.aspectRatio;
      // 选择更“贴手”的维度作为主导：变化更大的那个
      const dw = Math.abs(nextW - rz.baseW);
      const dh = Math.abs(nextH - rz.baseH);

      let w2: number;
      let h2: number;
      if (dw >= dh) {
        w2 = nextW;
        h2 = w2 / ratio;
      } else {
        h2 = nextH;
        w2 = h2 * ratio;
      }

      // 双边最小尺寸约束
      const scaleUp = Math.max(minSize / Math.max(0.0001, w2), minSize / Math.max(0.0001, h2), 1);
      w2 *= scaleUp;
      h2 *= scaleUp;

      // 以“对角固定点”为 anchor 重算 left/top（角点拖拽）
      if (rz.corner === 'se') {
        outLeft = baseLeft;
        outTop = baseTop;
      } else if (rz.corner === 'nw') {
        outLeft = baseRight - w2;
        outTop = baseBottom - h2;
      } else if (rz.corner === 'ne') {
        outLeft = baseLeft;
        outTop = baseBottom - h2;
      } else if (rz.corner === 'sw') {
        outLeft = baseRight - w2;
        outTop = baseTop;
      }
      outW = w2;
      outH = h2;
    }

    // 角点缩放的“对角线锥形约束”（cone constraint）：只在接近对角线方向时允许缩小，避免手抖导致跳变
    // - 仅对“锁比例”的图片/生成器启用
    // - enlarge 不限制（用户手不直也能放大），shrink 需要接近对角线
    if (rz.lockAspect) {
      const eps = 0.5;
      const isShrinking = outW < (rz.baseW - eps) || outH < (rz.baseH - eps);
      if (isShrinking) {
        const v = normalize2(dx, dy);
        const d0 = shrinkDirForCorner(rz.corner);
        const d = normalize2(d0.x, d0.y);
        // 角度阈值：越小越“只允许对角线”，常见体验是 20-30 度
        const COS_TH = Math.cos((25 * Math.PI) / 180);
        const cos = v.len > 0 && d.len > 0 ? v.x * d.x + v.y * d.y : -1;
        if (!(cos >= COS_TH)) {
          outLeft = baseLeft;
          outTop = baseTop;
          outW = rz.baseW;
          outH = rz.baseH;
        }
      }
    }

    setCanvas((prev) =>
      prev.map((it) =>
        it.key === rz.key
          ? {
              ...it,
              x: outLeft,
              y: outTop,
              w: outW,
              h: outH,
              userResized: true,
            }
          : it
      )
    );
  }, [canEditCanvas]);

  useEffect(() => {
    if (!resizing) return;

    const onMove = (e: PointerEvent) => {
      const rz = resizeRef.current;
      if (!rz.active) return;
      if (rz.pointerId !== e.pointerId) return;
      applyResizeFromClient(e.clientX, e.clientY);
      // 避免拖拽时触发选中文本/滚动等
      try {
        e.preventDefault();
      } catch {
        // ignore
      }
    };

    const end = (e: PointerEvent) => {
      const rz = resizeRef.current;
      if (!rz.active) return;
      if (rz.pointerId !== e.pointerId) return;
      resizeRef.current.active = false;
      setResizing(false);
      document.body.style.cursor = '';
    };

    window.addEventListener('pointermove', onMove, { passive: false });
    window.addEventListener('pointerup', end, { passive: true });
    window.addEventListener('pointercancel', end, { passive: true });

    return () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', end);
      window.removeEventListener('pointercancel', end);
    };
  }, [applyResizeFromClient, resizing]);
  const [marquee, setMarquee] = useState<{
    active: boolean;
    startX: number;
    startY: number;
    x: number;
    y: number;
    w: number;
    h: number;
    shift: boolean;
  }>({ active: false, startX: 0, startY: 0, x: 0, y: 0, w: 0, h: 0, shift: false });

  // @imgN 占位符
  const [showLogs, setShowLogs] = useState(false);
  const [nextRefId, setNextRefId] = useState(1);
  const canvasDirtyRef = useRef(false);

  const ensureRefIdForKey = useCallback(
    (key: string) => {
      if (!canEditCanvas()) return null;
      const it = canvas.find((x) => x.key === key) ?? null;
      if (!it) return null;
      if (typeof it.refId === 'number' && Number.isFinite(it.refId) && it.refId > 0) return it.refId;

      const maxExisting = canvas.reduce((acc, x) => (typeof x.refId === 'number' && x.refId > acc ? x.refId : acc), 0);
      const id = Math.max(nextRefId, maxExisting + 1);
      setNextRefId(id + 1);
      setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, refId: id } : x)));
      return id;
    },
    [canvas, nextRefId, canEditCanvas]
  );

  /**
   * ============================================================
   * 选择管理器实现 - 同步 selectedKeys（四个球）和 chip（对勾）
   * ============================================================
   */

  // 内部方法：同步 chip 到当前选中的图片
  const syncChipsToSelection = useCallback((newKeys: string[]) => {
    richComposerRef.current?.clearPending();

    for (const key of newKeys) {
      // 优先从 canvasRef 获取（避免闭包问题）
      const item = canvasRef.current.find(x => x.key === key);
      if (item && (item.kind ?? 'image') === 'image' && item.src) {
        const refId = item.refId ?? ensureRefIdForKey(key);
        if (refId) {
          richComposerRef.current?.insertImageChip(
            { key, refId, src: item.canvasPreviewUrl || item.src, label: item.prompt || `img${refId}` },
            { preserveFocus: true }
          );
        }
      }
    }
  }, [ensureRefIdForKey]);

  // 清空选中（四个球 + chip 一起清除）
  const clearSelection = useCallback(() => {
    setSelectedKeys([]);
    richComposerRef.current?.clearPending();
  }, []);

  // 设置选中（替换模式，自动同步 chip）
  const setSelection = useCallback((keys: string[]) => {
    setSelectedKeys(keys);
    syncChipsToSelection(keys);
  }, [syncChipsToSelection]);

  // 添加选中（追加模式，自动同步 chip）
  const addSelection = useCallback((keys: string[]) => {
    const currentKeys = selectedKeysRef.current;
    const newKeys = [...new Set([...currentKeys, ...keys])];
    setSelectedKeys(newKeys);
    syncChipsToSelection(newKeys);
  }, [syncChipsToSelection]);

  // 移除选中（自动同步 chip）
  const removeSelection = useCallback((keys: string[]) => {
    const currentKeys = selectedKeysRef.current;
    const removeSet = new Set(keys);
    const newKeys = currentKeys.filter(k => !removeSet.has(k));
    setSelectedKeys(newKeys);
    syncChipsToSelection(newKeys);
  }, [syncChipsToSelection]);

  // 设置选中但不同步 chip（仅用于非图片类型）
  const setSelectionWithoutChip = useCallback((keys: string[]) => {
    setSelectedKeys(keys);
    // 不同步 chip - 用于 generator/shape/text 等非图片类型
  }, []);

  // 更新 ref 以便在回调中使用最新方法
  selectionManagerRef.current = {
    clear: clearSelection,
    set: setSelection,
    add: addSelection,
    remove: removeSelection,
    setWithoutChip: setSelectionWithoutChip,
  };

  // 兼容旧代码的别名
  const clearSelectionWithChips = clearSelection;
  const updateSelectionWithChips = useCallback((
    keys: string[],
    mode: 'replace' | 'add' | 'remove' = 'replace'
  ) => {
    if (mode === 'replace') setSelection(keys);
    else if (mode === 'add') addSelection(keys);
    else removeSelection(keys);
    // chip 插入会触发 Lexical 编辑器抢焦点，延迟恢复画布焦点
    requestAnimationFrame(() => {
      try { stageRef.current?.focus({ preventScroll: true }); } catch { /* ignore */ }
    });
  }, [setSelection, addSelection, removeSelection]);

  const focusComposer = useCallback(() => {
    try {
      inputPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
    } catch {
      // ignore
    }
    requestAnimationFrame(() => {
      // 优先使用富文本编辑器
      if (richComposerRef.current) {
        richComposerRef.current.focus();
      } else {
        inputRef.current?.focus();
      }
    });
  }, []);

  const focusStage = useCallback(() => {
    try {
      stageRef.current?.focus({ preventScroll: true });
    } catch {
      stageRef.current?.focus();
    }
  }, []);

  // 「对话优先」聚焦输入框的逻辑放在 workspace 启动恢复完成点（applyCanvasFocus，见下方 boot 效应），
  // 不再用独立定时器：那样既无法随 workspace 切换重跑（一次性 ref 守卫永久失效），
  // 又会在画布异步水合前用 1200ms 定时器误判空画布抢焦点。见 chief-designer-usability.md 第一/四原则。
  // isMobile 走 ref 读取：boot 效应不应因跨断点缩放（isMobile 翻转）整体重跑重拉 workspace。
  const isMobileRef = useRef(isMobile);
  isMobileRef.current = isMobile;

  const startResize = useCallback(
    (e: ReactPointerEvent, it: CanvasImageItem, corner: ResizeCorner) => {
      if (!canEditCanvas()) return;
      // 捏合进行中不启动 resize（第二根手指可能正好落在控制点上）
      if (e.pointerType === 'touch' && pinchActiveRef.current) return;
      if (effectiveTool === 'hand' && !isMobile) return;
      // 仅在单选时允许 resize（避免多选整体 resize 的复杂交互）
      if (selectedKeysRef.current.length !== 1 || selectedKeysRef.current[0] !== it.key) return;

      const x = it.x ?? 0;
      const y = it.y ?? 0;
      const w = Math.max(1, it.w ?? 1);
      const h = Math.max(1, it.h ?? 1);
      const kind = it.kind ?? 'image';
      const nw = typeof it.naturalW === 'number' ? it.naturalW : 0;
      const nh = typeof it.naturalH === 'number' ? it.naturalH : 0;
      const ratio =
        nw > 0 && nh > 0 ? nw / nh : w > 0 && h > 0 ? w / h : 0;
      // 简化交互：图片/生成器默认锁比例；按住 Shift 临时解锁（便于特殊需求）
      const lockAspect = (kind === 'image' || kind === 'generator') && ratio > 0 && !e.shiftKey;

      resizeRef.current = {
        active: true,
        pointerId: e.pointerId,
        key: it.key,
        corner,
        lockAspect,
        aspectRatio: ratio > 0 ? ratio : undefined,
        startClientX: e.clientX,
        startClientY: e.clientY,
        baseX: x,
        baseY: y,
        baseW: w,
        baseH: h,
      };

      try {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }

      setResizing(true);
      document.body.style.cursor = corner === 'se' || corner === 'nw' ? 'nwse-resize' : 'nesw-resize';

      e.stopPropagation();
      e.preventDefault();
    },
    [effectiveTool, isMobile, canEditCanvas]
  );


  // splitter：右侧宽度（px）
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [rightWidth, setRightWidth] = useState(0);
  const dragRef = useRef<{ dragging: boolean; startX: number; startRight: number } | null>(null);

  const [_busy, setBusy] = useState(false);
  const [error, setError] = useState<string>('');
  const [defectFlash, setDefectFlash] = useState(false);
  const autoSubmitEnabled = workspace?.id === workspaceId && !workspace.suppressAutoSubmit;
  const autoSubmitEnabledRef = useRef(false);
  autoSubmitEnabledRef.current = autoSubmitEnabled;
  const [savingAutoSubmit, setSavingAutoSubmit] = useState(false);
  const [manualSubmitting, setManualSubmitting] = useState(false);

  const handleToggleAutoSubmit = useCallback(async () => {
    if (!canEditCanvas() || savingAutoSubmit) return;
    setSavingAutoSubmit(true);
    try {
      const res = await updateVisualAgentWorkspace({ id: workspaceId, suppressAutoSubmit: autoSubmitEnabled });
      if (!res.success) {
        toast.error(res.error?.message || '投稿设置保存失败，请重试');
        return;
      }
      if (workspaceIdRef.current === workspaceId) setWorkspace(res.data.workspace);
      toast.success(res.data.workspace.suppressAutoSubmit ? '已关闭自动投稿，并从作品广场撤回本工作区作品' : '已开启自动投稿');
    } catch {
      toast.error('投稿设置保存失败，请重试');
    } finally {
      setSavingAutoSubmit(false);
    }
  }, [autoSubmitEnabled, canEditCanvas, savingAutoSubmit, workspaceId]);

  // 手动投稿：将当前画布上所有已生成的图片一次性投稿到作品广场
  const handleManualSubmit = useCallback(async () => {
    if (!canEditCanvas()) return;
    const assetIds = canvasRef.current
      .filter((it) => (it.kind ?? 'image') === 'image' && it.status === 'done' && it.assetId)
      .map((it) => it.assetId!);
    if (assetIds.length === 0) {
      toast.warning('当前画布上没有已生成的图片');
      return;
    }
    setManualSubmitting(true);
    try {
      const res = await autoSubmitImages(assetIds, 'manual');
      if (res.success) {
        const count = res.data.submitted;
        if (count > 0) {
          toast.success(`已投稿 ${count} 张图片到作品广场`);
        } else {
          toast.info('所有图片均已投稿过');
        }
      } else {
        toast.error(res.error?.message || '投稿失败，请重试');
      }
    } catch {
      toast.error('投稿失败，请重试');
    } finally {
      setManualSubmitting(false);
    }
  }, [canEditCanvas]);
  const initWorkspaceRef = useRef<{ workspaceId: string; started: boolean }>({ workspaceId: '', started: false });

  // 触发缺陷提交按钮闪烁（生图失败时调用，持续闪烁直到用户点击）
  const triggerDefectFlash = useCallback(() => {
    setDefectFlash(true);
  }, []);
  // debug logs removed

  // 重要：pushMsg 需要稳定引用（供多个 useEffect 依赖），并且不能直接依赖 workspace state（否则每次 render 变更都触发 effect）
  const workspaceRef = useRef<VisualAgentWorkspace | null>(null);
  const titleGenTriggeredRef = useRef(false);
  useEffect(() => {
    workspaceRef.current = workspace;
  }, [workspace]);

  // pushMsg：仅更新本地 UI 状态（消息持久化由后端 CreateRun / Worker 自动完成）
  const pushMsg = useCallback((role: UiMsg['role'], content: string) => {
    const msg: UiMsg = { id: `${role}-${Date.now()}`, role, content, ts: Date.now() };
    setMessages((prev) => prev.concat(msg));
  }, []);

  const MAX_GEN_CONCURRENCY = 3;
  type GenJob = {
    id: string;
    displayText: string;
    /** 含稳定图片身份的消息快照，仅用于用户消息存储，不进入模型或重试提示词。 */
    messageText: string;
    requestText: string;
    /** 所有引用的图片（按顺序），第一个为主图 */
    imageRefs: CanvasImageItem[];
    seedSelectedKey: string;
    sizeOverride?: string | null;
  };
  const pendingJobsRef = useRef<GenJob[]>([]);
  const sendGuardRef = useRef<{ text: string; at: number } | null>(null);
  const [pendingCount, setPendingCount] = useState(0);
  const runningCountRef = useRef(0);
  const [runningCount, setRunningCount] = useState(0);

  // 生图耗时采样：占位 running → done 时记录真实耗时，刷新「平均预期时长」(getGenAvgMs 滑动平均)。
  // 集中在一个 effect 做，不侵入散落各处的回填路径；用 createdAt 作为起点（占位创建即开始计时）。
  const genStartRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    const m = genStartRef.current;
    const stillRunning = new Set<string>();
    for (const it of canvas) {
      if (it.status === 'running') {
        stillRunning.add(it.key);
        if (!m.has(it.key)) m.set(it.key, it.createdAt && it.createdAt > 0 ? it.createdAt : Date.now());
      }
    }
    for (const [key, start] of [...m.entries()]) {
      if (stillRunning.has(key)) continue;
      const item = canvas.find((x) => x.key === key);
      if (item && item.status === 'done' && !!item.src) {
        recordGenDurationMs(Date.now() - start); // 成功出图计入平均
        m.delete(key);
      } else if (item && item.status === 'error') {
        // 暂存：error 可能被看门狗/对账治愈回 done（transient SSE/查询失败误标），
        // 留住起点，等治愈后这条 effect 再命中 done 分支记录耗时（Bugbot 2026-06-23）。
        continue;
      } else {
        // item 已从画布移除 / 变成非生成态 → 丢弃，不计入平均
        m.delete(key);
      }
    }
  }, [canvas]);

  const fileRef = useRef<HTMLInputElement | null>(null);
  const openImageFilePicker = useCallback(() => {
    if (!canEditCanvas()) return;
    const input = fileRef.current;
    if (!input) return;

    // Chrome/Edge 在 overflow 容器内打开 file picker 后，可能会把最近一次触发的元素滚动到可视区，
    // 在专注模式（full-bleed）下表现为“整页上移”。这里在文件选择器关闭后恢复 main 的 scrollTop。
    const mainEl = document.querySelector('main') as HTMLElement | null;
    const prevTop = mainEl?.scrollTop ?? 0;
    const restore = () => {
      if (!mainEl) return;
      mainEl.scrollTop = prevTop;
    };

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      window.removeEventListener('focus', onWindowFocus, true);
      input.removeEventListener('change', onInputChange);
    };

    const onWindowFocus = () => {
      // 文件选择器关闭后 window 会重新获得焦点
      requestAnimationFrame(restore);
      window.setTimeout(restore, 0);
      cleanup();
    };

    const onInputChange = () => {
      // 选择文件后 change 触发（有些浏览器先触发 change 再 focus）
      requestAnimationFrame(restore);
      window.setTimeout(restore, 0);
      cleanup();
    };

    window.addEventListener('focus', onWindowFocus, true);
    input.addEventListener('change', onInputChange);
    input.click();
  }, [canEditCanvas]);

  const [preview, setPreview] = useState<{ open: boolean; src: string; prompt: string; runId?: string }>({ open: false, src: '', prompt: '' });

  // ── Stable callbacks for memoized ChatMessageItem ──────────────────
  const handleMsgPreview = useCallback((src: string, prompt: string, runId?: string) => {
    setPreview({ open: true, src, prompt, runId });
  }, []);

  // Retry: uses a ref so the callback identity never changes even when sendText/canvas update
  const retryRef = useRef<(prompt: string, imageRefShas: string[], canvasSnapshot: { key: string; sha256?: string; originalSha256?: string; src: string; refId?: number }[]) => void>(() => {});

  const handleMsgRetry = useCallback(
    (prompt: string, imageRefShas: string[], canvasSnapshot: { key: string; sha256?: string; originalSha256?: string; src: string; refId?: number }[]) => {
      retryRef.current(prompt, imageRefShas, canvasSnapshot);
    },
    [],
  );

  // 图片右键菜单状态
  const [imgContextMenu, setImgContextMenu] = useState<{
    open: boolean;
    x: number;
    y: number;
    src: string;
    prompt: string;
    key: string; // 右键点击的元素 key，用于图层操作
  }>({ open: false, x: 0, y: 0, src: '', prompt: '', key: '' });

  /**
   * 语义分层：提交那一刻就在原图右侧铺出 Frame + 占位卡，模型每吐一层点亮一张。
   *
   * 分层不是「只在后台跑的任务」——它和生图一样要在画布上看得见：占位卡复用生图那套
   * 流光动效，用户看着图层一张张长出来，而不是盯着一条 toast 猜进度（产物即体验）。
   *
   * 返回落到画布上的图层（失败或被占用返回 null）。PSD 导出复用这批结果，
   * 不再自己重跑一遍分层——两个入口共用同一条链路，也就不会「导出时又偷偷拆一次」。
   */
  const decomposeImageIntoFrame = useCallback(async (input: {
    key: string;
    src: string;
    prompt: string;
    /** 重拆标记：同样的层数再拆一次要落到新的 run 上，否则命中幂等键原样返回上次结果。 */
    attempt?: string | number;
    /** 用自己的话说的拆法；不传就用面板里当前那句。 */
    intent?: string;
  }): Promise<Array<{ name: string; source: string }> | null> => {
    if (!canEditCanvas()) return null;
    if (layeringRunningRef.current) {
      toast.info('分层进行中', '已经有一张图片在拆分图层，等它完成再试。');
      return null;
    }
    if (!workspaceId) {
      toast.error('AI 分层失败', '当前画布尚未创建工作区');
      return null;
    }

    const sourceItem = canvasRef.current.find((candidate) => candidate.key === input.key);
    if (!sourceItem) {
      toast.error('AI 分层失败', '画布中找不到当前图片');
      return null;
    }

    // 同一张图可以反复拆——拆几次都行。
    // 早先这里有个「已有图层就直接复用、不再调模型」的短路，本意是省一次调用，
    // 实际把重拆整个堵死了：用户想换个拆法（换层数、换意图）点下去只会看到
    // 「已复用 N 个可编辑图层」，模型根本没跑（2026-08-10 用户反馈：「不应该绑定，
    // 我想拆多次」）。省调用不该以「不让用户重来」为代价——它本来也不是用户要的。
    const source = String(sourceItem.originalSrc || input.src || '').trim();
    if (!source) {
      toast.error('AI 分层失败', '当前图片没有可读取的原图');
      return null;
    }

    layeringRunningRef.current = true;
    const groupId = `layer_group_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const createdAt = Date.now();
    const waitForSourceSha = async (): Promise<string | null> => {
      // 刚拖进来的图还在同步，此时既没 sha 也不是 https 外链，后端读不到原图。
      // 旧行为是直接弹「请先等待图片同步完成再分层」——把系统的时序问题甩给用户。
      // 现在改成排队：意图先记下，同步一完成自动开跑（预期管理 / 少绕路）。
      const readSha = () => {
        const latest = canvasRef.current.find((candidate) => candidate.key === sourceItem.key);
        return String(latest?.originalSha256 || latest?.sha256 || '').trim() || null;
      };
      const existing = readSha();
      // 只有「已经有 sha」才提前返回。
      // 这里原来还放行 https 外链——那是「有直链就能拆」还成立时的写法；分层现在一律
      // 要求原图已落盘（Worker 读参考图只认 sha），再放行等于让还在同步的 https 图
      // 一秒都不等就报错，而不是像文案承诺的那样等它同步完（Codex PR #1363 P2）。
      // 这一条是我上一版「要求 sha」改动带出来的回归，一并修掉。
      if (existing) return existing;

      setLayeringProgress({
        sourceKey: sourceItem.key,
        groupId,
        phase: '正在等待原图同步完成',
        completed: 0,
        total: AI_LAYER_COUNT,
      });
      // 上传通常几秒内完成；给 60 秒上限，超时如实报错而不是无限等。
      for (let attempt = 0; attempt < 120; attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        const sha = readSha();
        if (sha) return sha;
      }
      return null;
    };
    const maxRefId = canvasRef.current.reduce(
      (max, candidate) => typeof candidate.refId === 'number' ? Math.max(max, candidate.refId) : max,
      0,
    );
    const requestedLayerCount = clampLayerCount(layerCountPref);
    const layerIntent = String(input.intent ?? layerIntentPref ?? '').trim();
    // 副本落在原图右侧的第一块空地上。原图不动、也不藏——用户要的是「原图还在，
    // 右边多出一个看起来一模一样、但可以拆的副本」（西瓜切了很多刀，外观分毫不变）。
    const copyRect = planLayeredCopyRect({ source: sourceItem, occupied: canvasRef.current });
    // 这一组**此刻**落在哪。copyRect 只在开跑那一刻成立，用户可能中途把 Frame 拖走；
    // 后到的图层必须跟着走，判据与理由见 createLiveGroupOrigin。
    const readLiveRect = createLiveGroupOrigin(groupId, copyRect);
    const currentRect = () => readLiveRect(canvasRef.current);
    const layerKeyAt = (index: number) => `${groupId}_layer_${index + 1}`;
    // 图层的 prompt 只保留来源信息；显示名由序号决定，不再把序号拼进这串文字
    // ——拼进去会被显示层的 60 字截断切掉，四层退化成同一串（2026-08-07 实测）。
    const layerPromptAt = () => String(input.prompt || '图片');
    const buildPlaceholders = (count: number): CanvasImageItem[] => {
      const layout = planSemanticLayerFrame(sourceItem, count, layerLayoutMode, currentRect());
      return Array.from({ length: count }, (_, index) => ({
        key: layerKeyAt(index),
        createdAt: createdAt + index,
        prompt: layerPromptAt(),
        src: '',
        status: 'running' as const,
        kind: 'image' as const,
        // 卡片尺寸由 Frame 排版决定，不能等图片 onLoad 用 natural 尺寸覆盖掉。
        userResized: true,
        refId: maxRefId + index + 1,
        ...layout.placements[index]!,
        frameId: groupId,
        layerGroupId: groupId,
        // 摆法按组存：几何反推不出来（叠放态每层各在自己的最小矩形上）。
        layerLayout: layerLayoutMode,
        layerSourceKey: sourceItem.key,
        layerIndex: index + 1,
        layerRole: 'layer' as const,
        // 请求层数与拆法意图挂在图层身上，不挂原图——一张图可以被拆很多次，
        // 挂在原图上只记得住最后一次，前面几组的面板就会显示别人的参数。
        layerRequestedCount: requestedLayerCount,
        layerIntent: layerIntent || undefined,
      }));
    };

    // 先落占位：右侧当场出现一个和原图等大的「图层分离中」框。
    // 一上来就铺 N 张空卡是错的——层数要等模型回话才知道，先铺 4 个空盒子既是猜、
    // 又让用户以为已经拆好了（2026-08-07 反馈）。等图层真的回来再按实际张数展开。
    const ensureSlots = (count: number) => {
      const wanted = Math.max(1, Math.min(10, count));
      const seats = buildPlaceholders(wanted);
      const seatByKey = new Map(seats.map((seat) => [seat.key, seat]));
      setCanvas((previous) => {
        const survivors = previous.filter((candidate) => candidate.layerGroupId !== groupId
          || candidate.layerRole !== 'layer'
          || seatByKey.has(candidate.key));
        const existing = new Set(survivors.map((candidate) => candidate.key));
        // 叠放模式下所有座位本来就是同一个点，**不要**去吸附已有卡片——
        // 那一步会把用户中途拖走的整组硬拉回最初那块地（用户实测到的现象）。
        // 平铺模式的座位随层数变化，才需要重排。
        const repositioned = layerLayoutMode !== 'spread' ? survivors : survivors.map((candidate) => {
          const seat = seatByKey.get(candidate.key);
          return seat && candidate.layerRole === 'layer'
            ? { ...candidate, x: seat.x, y: seat.y, w: seat.w, h: seat.h }
            : candidate;
        });
        return [...repositioned, ...seats.filter((seat) => !existing.has(seat.key))];
      });
    };

    // 原图**一个字段都不动**：不打组号、不改角色、更不隐藏。
    // 它就是那颗没被切过的西瓜，永远留在原地当参照；每次分层只是在右边多长出一个副本。
    // （2026-08-11 反馈：「我重新生成新的图层时候，他居然将原来的清理掉了？这是bug吗」
    //  ——是。旧实现把原图打上最新的组号、把上一组图层整组删掉，两者都是这次一并撤掉的。）
    ensureSlots(1);
    setNextRefId(maxRefId + requestedLayerCount + 1);
    // 组装台跟着一起开：拆分的下一步就是排图层，别让用户拆完还要自己找面板在哪。
    setLayerPanelGroupId(groupId);
    setLayeringProgress({
      sourceKey: sourceItem.key,
      groupId,
      phase: '正在提交分层任务',
      completed: 0,
      total: requestedLayerCount,
    });

    try {
      const readySha = await waitForSourceSha();
      if (!readySha && !/^https:\/\//i.test(source)) {
        throw new Error('原图同步超时，还没能保存到服务器。稍后重试，或先确认网络是否正常。');
      }
      const result = await decomposeImageToLayers({
        workspaceId,
        targetKey: sourceItem.key,
        source,
        sourceSha256: readySha,
        layerCount: requestedLayerCount,
        intent: layerIntent,
        // 每次点击都是一次真实重拆：不带变化的标记会命中上一轮的幂等键，原样返回旧结果。
        attempt: input.attempt ?? `${createdAt}`,
        // 分层要跑几十秒，等待期必须一直有东西在动（禁止静止的「加载中」）。
        onProgress: ({ phase, completed, total }) =>
          setLayeringProgress({ sourceKey: sourceItem.key, groupId, phase, completed, total }),
        // 谁拆的这一组要落到图层身上：换了模型再拆一次，两组各自记着自己的模型，
        // 用户才比较得出「哪个模型拆得更合心意」（这也是「兼容多个分层模型」的可见面）。
        onModel: (model) => setCanvas((previous) => previous.map((candidate) => candidate.layerGroupId === groupId
          && candidate.layerRole === 'layer'
          ? { ...candidate, layerModel: model }
          : candidate)),
        // 出一层点亮一张占位卡。此时用的是模型直出地址，落资产后再换成资产地址。
        onLayer: ({ index, url }) => {
          if (!url || index < 0 || index >= 10) return;
          // 层数以模型实际吐出来的为准：先把座位补够，再点亮这一张。
          ensureSlots(index + 1);
          setCanvas((previous) => previous.map((candidate) => candidate.key === layerKeyAt(index)
            ? { ...candidate, src: url, status: 'done' as const, syncStatus: 'pending' as const, syncError: null }
            : candidate));
        },
      });
      if (!result.success) throw new Error(result.error?.message || '图片分层请求失败');

      const remoteLayers = (result.data?.images ?? [])
        .map((image) => String(image.originalUrl || image.url || '').trim())
        .filter((url) => !!url);
      if (remoteLayers.length === 0) throw new Error('分层模型未返回可用图层');

      // 以模型实际返回的张数为准收口：多的座位撤掉，少的补上。
      ensureSlots(remoteLayers.length);

      // 带上 sha：导出前的可读性自检与读图都优先走同源资产地址绕开对象存储的 CORS，
      // 只给 url 会让「现拆现导」这条分支退回裸 fetch 模型直链。
      const layerSources: LayerSourceInput[] = [];
      // 判定用的样本清单：地址与 sha 都取自上传返回值，不再回头去画布上捞（会读到未刷新的旧值）。
      const layerSamples: Array<{ key: string; src: string; sha256?: string | null }> = [];
      for (let index = 0; index < remoteLayers.length; index += 1) {
        const name = aiLayerExportName(index);
        setLayeringProgress({
          sourceKey: sourceItem.key,
          groupId,
          phase: `正在保存图层 ${index + 1}/${remoteLayers.length}`,
          completed: index,
          total: remoteLayers.length,
        });
        // 兜底点亮：流早断、走查询补回来的那几层，这里才第一次拿到地址。
        setCanvas((previous) => previous.map((candidate) => candidate.key === layerKeyAt(index) && !candidate.src
          ? { ...candidate, src: remoteLayers[index]!, status: 'done' as const, syncStatus: 'pending' as const }
          : candidate));
        const upload = await uploadVisualAgentWorkspaceAsset({
          id: workspaceId,
          sourceUrl: remoteLayers[index]!,
          prompt: layerPromptAt(),
          idempotencyKey: `semantic_layer_${sourceItem.key}_${index}_${createdAt}`,
        });
        if (!upload.success) throw new Error(upload.error?.message || `${name} 保存失败`);
        const asset = upload.data.asset;
        setCanvas((previous) => previous.map((candidate) => candidate.key === layerKeyAt(index)
          ? {
              ...candidate,
              src: asset.url,
              status: 'done' as const,
              assetId: asset.id,
              sha256: asset.sha256,
              naturalW: asset.width,
              naturalH: asset.height,
              syncStatus: 'synced' as const,
              syncError: null,
            }
          : candidate));
        // ---- 透明裁剪：把满幅图层裁成最小非透明外接矩形，并让**产物本身**变成那个矩形。
        // 只算包围盒不裁产物是不够的（那正是上一版的漏）：画布上框住的仍是一整张满是
        // 空气的方图，想拖 logo 却按到一大片透明（2026-08-11 用户圈图指出）。
        // 裁不动 / 读不到都如实回落成满幅，绝不猜。
        let trimmedAsset: { url: string; id: string; sha256?: string; width?: number; height?: number } | null = null;
        let emptyLayer = false;
        const trimmed = await trimLayerToContent(asset.url, asset.sha256);
        if (trimmed?.empty) {
          // 模型返回了一层，但里面一个不透明像素都没有。这种层不该出现在画布上，
          // 但也不能静默吞掉——标成空层、默认隐藏，面板照样列出来让用户看见。
          emptyLayer = true;
        } else if (trimmed?.bounds && trimmed.dataUrl) {
          const cropUpload = await uploadVisualAgentWorkspaceAsset({
            id: workspaceId,
            data: trimmed.dataUrl,
            prompt: layerPromptAt(),
            idempotencyKey: `semantic_layer_trim_${sourceItem.key}_${index}_${createdAt}`,
          });
          if (cropUpload.success) {
            const cropped = cropUpload.data.asset;
            trimmedAsset = {
              url: cropped.url ?? '',
              id: cropped.id,
              sha256: cropped.sha256,
              width: cropped.width,
              height: cropped.height,
            };
          }
        }
        // 位置在**所有 await 之后**才读。裁剪要解码整张图、裁完还要上传，这两拍加起来
        // 是肉眼可见的一段时间，用户完全可能正好在这期间把 Frame 拖走。
        // 早先这一句在裁剪之前，于是这一层会按拖走**之前**的坐标落位——
        // 和用户报的「拖走了图层还回原位渲染」是同一个症状，只是窗口更窄
        // （Codex PR #1363 P2）。读得越晚越准，没有理由提前读。
        const anchorRect = currentRect();
        let placed = { x: anchorRect.x, y: anchorRect.y, w: anchorRect.w, h: anchorRect.h };
        if (trimmedAsset && trimmed?.bounds) {
          placed = boundsToCanvasRect({
            bounds: trimmed.bounds,
            layerWidth: trimmed.scanWidth,
            layerHeight: trimmed.scanHeight,
            canvasX: anchorRect.x,
            canvasY: anchorRect.y,
            canvasW: anchorRect.w,
            canvasH: anchorRect.h,
          });
        }

        setCanvas((previous) => previous.map((candidate) => candidate.key === layerKeyAt(index)
          ? {
              ...candidate,
              ...(trimmedAsset?.url
                ? {
                    src: trimmedAsset.url,
                    assetId: trimmedAsset.id,
                    sha256: trimmedAsset.sha256,
                    naturalW: trimmedAsset.width,
                    naturalH: trimmedAsset.height,
                    // 满幅原件留一份：画布上要的是裁好的小块（好抓、好拖），
                    // 但导出要的是满幅——PSD 与合成 PNG 把每层按原图尺寸对齐叠放，
                    // 喂裁剪版进去会被拉伸铺满整张画布（Codex PR #1363 P1，实测
                    // 覆盖 14% 的那层在 PSD 里占到 1021x1024）。
                    // buildLayeredPsdDocument 本来就会按 alpha 包围盒把每层裁紧，
                    // 所以喂满幅既位置正确、每层又仍是紧包围盒，两头都不亏。
                    originalSrc: asset.url,
                    originalSha256: asset.sha256,
                  }
                : {}),
              x: placed.x,
              y: placed.y,
              w: placed.w,
              h: placed.h,
              // 原位记在身上：拖走之后要放得回来，切换摆法也靠它。
              layerHomeX: placed.x,
              layerHomeY: placed.y,
              layerHomeW: placed.w,
              layerHomeH: placed.h,
              ...(emptyLayer ? { layerContentKind: 'empty' as const, layerHidden: true } : {}),
            }
          : candidate));

        // 这个数组只有一个去处：右键「导出分层 PSD」时画布上还没有图层，先拆再导，
        // 拿的就是它（见 decomposeImageIntoFrame 的返回值）。导出链路按原图尺寸对齐叠放，
        // 必须给**满幅**那一版——裁剪版是给画布用的，喂进去会被拉伸铺满、位置也错。
        // 同一个毛病的第三个出口：图层面板导出、右键菜单的缓存分支都已改过，
        // 这条「现拆现导」的分支漏了（Codex PR #1363 P1 第二次指同一件事）。
        layerSources.push({ name, source: asset.url, sha256: asset.sha256 ?? null });
        // 判定要用的地址与 sha 在这里就是确定的，当场记下来。
        // 早先是等循环跑完再去 canvasRef 里捞——而 setCanvas 还没刷进 ref，
        // 最后一层捞到的仍是模型直出的跨域直链且没有 sha；对象存储不给 CORS 头，
        // 读像素必然被浏览器拦掉，那一行就永远停在「正在识别内容…」（用户截图实测）。
        layerSamples.push({ key: layerKeyAt(index), src: asset.url, sha256: asset.sha256 });
      }

      // 内容判定：每一层到底装了什么（覆盖率 + 是否近乎纯色 / 空层 / 整张原图）。
      // 每层都要回写——面板每行都要显示覆盖率，只回写异常层会让普通层那行没有事实可显示。
      // 判定失败不影响主流程（拿不到样本就保持普通层），用户始终能自己开关。
      void (async () => {
        const verdicts = await buildLayerContentVerdicts({
          layers: layerSamples,
          source: { src: source, sha256: readySha },
          sampler: sampleLayerRgba,
        });
        if (verdicts.length === 0) return;
        const byKey = new Map(verdicts.map((verdict) => [verdict.key, verdict]));
        setCanvas((previous) => previous.map((candidate) => {
          const verdict = byKey.get(candidate.key);
          if (!verdict) return candidate;
          return {
            ...candidate,
            layerContentKind: verdict.kind,
            layerCoverage: verdict.stats ? verdict.stats.coverage : undefined,
            layerHidden: verdict.hidden ? true : candidate.layerHidden,
          };
        }));
      })();

      setSelectionWithoutChip([layerKeyAt(0)]);
      // 拆完把「原图 + 副本」一起收进视野（避开右侧面板）：用户要做的第一件事就是
      // 两边对照——副本表观上和原图一模一样，区别只在它可以被拆开。
      const finalRect = currentRect();
      const left = Math.min(Number(sourceItem.x ?? 0), finalRect.x);
      const right = Math.max(Number(sourceItem.x ?? 0) + Number(sourceItem.w ?? finalRect.w), finalRect.x + finalRect.w);
      animateCameraToFitRectRef.current?.(
        { x: left - 40, y: finalRect.y - 80, w: right - left + 80, h: finalRect.h + 160 },
        { maxZoom: 1, rightInset: LAYER_PANEL_RESERVED_WIDTH },
      );
      const emptyCount = canvasRef.current.filter((candidate) => candidate.layerGroupId === groupId
        && candidate.layerContentKind === 'empty').length;
      toast.success(
        'AI 分层完成',
        `原图右侧多了一个可拆解副本：表观上和原图一致，但每一块都能单独选中、拖动。`
        + (emptyCount > 0 ? `模型这次多给了 ${emptyCount} 个空层，已标注并隐藏。` : ''),
        7000,
      );
      return layerSources;
    } catch (error) {
      const message = error instanceof Error ? error.message : '图片分层或资产保存失败';
      // 没填上的占位卡转成错误态：失败也要留在画布上说清楚，不能凭空消失。
      setCanvas((previous) => previous.map((candidate) => candidate.layerGroupId === groupId
        && candidate.layerRole === 'layer'
        && candidate.status === 'running'
        ? { ...candidate, status: 'error' as const, errorMessage: message }
        : candidate));
      toast.error('AI 分层失败', message);
      return null;
    } finally {
      layeringRunningRef.current = false;
      setLayeringProgress(null);
    }
    // layerIntentPref 必须进依赖：函数体内用它兜底（input.intent ?? layerIntentPref），
    // 漏掉就会把上一次的拆法带进这次调用。调用方另有显式传参，这里是第二道保险。
  }, [layerCountPref, layerIntentPref, layerLayoutMode, setSelectionWithoutChip, workspaceId, canEditCanvas]);

  const exportAiLayeredPsd = useCallback(async (input: {
    key: string;
    src: string;
    prompt: string;
  }) => {
    const item = canvasRef.current.find((candidate) => candidate.key === input.key);
    const groupId = String(item?.layerGroupId ?? '').trim();
    // 同一 layerIndex 可能并存「原始图层」和「快捷编辑后的新版本」，只导出最新那版。
    const cachedLayers = selectExportableLayers(canvasRef.current, groupId);
    // 原图按 layerSourceKey 反查（一张图能被拆多次，原图身上只记得住最后一个组号）。
    const cachedSourceKey = String(cachedLayers[0]?.layerSourceKey ?? '').trim();
    const cachedSource = cachedSourceKey
      ? canvasRef.current.find((candidate) => candidate.key === cachedSourceKey)
      : item;
    const source = String(cachedSource?.originalSrc || cachedSource?.src || input.src || '').trim();
    if (!source) {
      toast.error('PSD 导出失败', '当前图片没有可读取的原图');
      return;
    }

    // 导出必须复刻图层面板此刻的样子（顺序 / 显隐 / 不透明度），
    // 否则「面板上看到的」和「下载下来的」是两个东西。
    let layerSources: LayerSourceInput[] = cachedLayers.map((layer, index) => ({
      name: aiLayerExportName(index, aiLayerSubtitle(cleanDisplayTitle(layer.prompt))),
      // 和图层面板那条导出口径**必须一致**：取满幅那一版。裁剪版是给画布用的，
      // 导出链路按原图尺寸对齐叠放，喂裁剪版会被拉伸铺满、位置也错。
      // 我上一轮只改了面板那个入口，右键菜单这个入口漏了——同一个毛病、第二个入口
      // （Codex PR #1363 P1）。没裁过的层两者是同一个值。
      source: layer.originalSrc || layer.src,
      sha256: layer.originalSha256 || layer.sha256 || null,
      opacity: layer.layerOpacity,
      hidden: layer.layerHidden === true,
    }));

    if (layerSources.length === 0) {
      // 画布上还没有图层：走和右键「AI 分层」完全相同的那条路——先把图层铺到原图右侧
      // 让用户看着它长出来，再拿这批结果组装 PSD。拆分不再是藏在一条 toast 后面的后台任务。
      const produced = await decomposeImageIntoFrame({
        key: String(cachedSource?.key || item?.key || input.key || '').trim(),
        src: source,
        prompt: input.prompt,
      });
      // 失败原因已经由分层链路 toast 过，这里不再重复报一次。
      if (!produced || produced.length === 0) return;
      layerSources = produced;
    }

    const loadingId = toast.loading(
      '正在组装 PSD',
      `正在用画布中的 ${layerSources.length} 个图层写 PSD，不会再次调用模型。`,
    );

    try {
      const blob = await createLayeredPsdBlob({ source, layerSources });
      downloadLayeredPsd(blob, input.prompt || 'visual-agent-layered');
      toast.success(
        'PSD 已生成',
        `包含 ${layerSources.length} 个默认可见的 AI 图层和 1 个隐藏原图参考层。`,
        6000,
      );
    } catch (error) {
      toast.error(
        'PSD 导出失败',
        error instanceof Error ? error.message : '图片分层或 PSD 写入失败',
      );
    } finally {
      toast.dismiss(loadingId);
    }
  }, [decomposeImageIntoFrame]);

  // ── 图层面板（组装台）─────────────────────────────────────────────
  // 面板、画布合成、PSD、合成 PNG、ZIP 全都读这一份排好序的图层视图，
  // 谁也不许自己再排一遍——否则「预览是这样、导出是那样」。
  const layerPanelLayers = useMemo(
    () => (layerPanelGroupId ? selectExportableLayers(canvas, layerPanelGroupId, { includeEmpty: true }) : []),
    [canvas, layerPanelGroupId],
  );

  /**
   * 切到哪一组，输入框就显示哪一组当初用的拆法。
   *
   * 拆法本来就按组存在图层身上（layerIntent，也落盘），但面板一直绑的是那个
   * 会话级的全局值。画布上有多次分层时，打开旧的那个 Frame，输入框显示的是**另一组**
   * 的文字，点「重新拆分」就把别人的拆法当成这一组的送进一次要花钱的调用
   * （Codex PR #1363 P1）。
   *
   * 这和上一轮修的是同一个病的另一半：上一轮把跨**账号**的留存收进 sessionStorage，
   * 这一轮收的是跨**组**的串味——存对了地方还不够，读的时候也得认组。
   * 只在组切换时重新播种，不干扰用户正在敲的字。
   */
  const seededIntentGroupRef = useRef<string | null>(null);
  useEffect(() => {
    if (!layerPanelGroupId) { seededIntentGroupRef.current = null; return; }
    if (seededIntentGroupRef.current === layerPanelGroupId) return;
    seededIntentGroupRef.current = layerPanelGroupId;
    const groupIntent = layerPanelLayers.find((layer) => typeof layer.layerIntent === 'string' && layer.layerIntent)?.layerIntent;
    setLayerIntentPref(String(groupIntent ?? ''));
  }, [layerPanelGroupId, layerPanelLayers]);

  // 原图靠图层身上的 layerSourceKey 反查，**不**靠「原图身上打了哪个组号」——
  // 一张图能被拆很多次，原图身上只记得住最后一个组号，早先那几组就全指到别人身上了。
  const layerPanelSource = useMemo(() => {
    if (!layerPanelGroupId) return undefined;
    const sourceKey = String(layerPanelLayers[0]?.layerSourceKey ?? '').trim();
    return sourceKey ? canvas.find((candidate) => candidate.key === sourceKey) : undefined;
  }, [canvas, layerPanelGroupId, layerPanelLayers]);

  const layerPanelModel = useMemo<SemanticLayerPanelLayer[]>(
    () => layerPanelLayers.map((layer, index) => ({
      key: layer.key,
      // 名字只由序号决定：源提示词再长也不影响分辨。
      name: layer.layerContentKind === 'source-reference'
        ? SOURCE_REFERENCE_LAYER_NAME
        : aiLayerDisplayName(index),
      // 副标题写「这一层装了什么」而不是来源——来源只有一个，写在这里会让每行显示同一串
      // 文字，白占一行（2026-08-10 实测：三行副标题全是同一个文件名）。面板标题已经带来源。
      subtitle: layer.layerContentKind || typeof layer.layerCoverage === 'number'
        ? describeLayerContent(layer.layerContentKind ?? 'layer', layer.layerCoverage)
        : '正在识别内容…',
      note: undefined,
      src: layer.src,
      // 合成预览要满幅那一版，理由见 SemanticLayerPanelLayer.compositeSrc。
      // 和两个导出入口取的是同一个值——这条不变量到此有四个出口，全部走满幅。
      compositeSrc: layer.originalSrc || layer.src,
      pending: layer.status === 'running',
      failed: layer.status === 'error',
      hidden: layer.layerHidden === true,
      opacity: typeof layer.layerOpacity === 'number' && Number.isFinite(layer.layerOpacity)
        ? Math.min(1, Math.max(0, layer.layerOpacity))
        : 1,
    })),
    [layerPanelLayers],
  );

  /**
   * 把一组画布元素导成分层 PSD。
   *
   * 两个入口共用它：Frame 头部的「导出 PSD」（成员 = 该 Frame 的元素），
   * 以及多选之后的导出（成员 = 选中的元素）。用户要的是「自由一些」——
   * 有 Frame 就在 Frame 上导，没 Frame 就框几个直接导，不必先编组。
   */
  const exportElementsAsPsd = useCallback(async (keys: string[], label: string) => {
    const wanted = new Set(keys);
    const members = (canvasRef.current ?? []).filter((item) => wanted.has(item.key)
      && (item.kind ?? 'image') === 'image'
      && !!item.src
      && item.status === 'done');
    if (members.length === 0) {
      toast.error('导出失败', '这一组里没有可导出的图片元素（生成中或失败的不算）。');
      return;
    }
    const originX = Math.min(...members.map((item) => Number(item.x ?? 0)));
    const originY = Math.min(...members.map((item) => Number(item.y ?? 0)));
    const right = Math.max(...members.map((item) => Number(item.x ?? 0) + Number(item.w ?? 0)));
    const bottom = Math.max(...members.map((item) => Number(item.y ?? 0) + Number(item.h ?? 0)));

    const loadingId = toast.loading('正在组装 PSD', `正在把 ${members.length} 个元素写成分层 PSD。`);
    try {
      const blob = await createFramePsdBlob({
        width: Math.round(right - originX),
        height: Math.round(bottom - originY),
        originX,
        originY,
        // 画布上层级越靠后越在上面；PSD 图层组内同样是后写的在上，顺序天然一致。
        elements: members.map((item, index) => ({
          name: `${String(index + 1).padStart(2, '0')} · ${cleanDisplayTitle(item.prompt || '') || '元素'}`.slice(0, 60),
          source: item.src,
          sha256: item.sha256 || item.originalSha256 || null,
          x: Number(item.x ?? 0),
          y: Number(item.y ?? 0),
          w: Number(item.w ?? 0),
          h: Number(item.h ?? 0),
          opacity: item.layerOpacity,
          hidden: item.layerHidden === true,
        })),
      });
      downloadLayeredPsd(blob, label || 'frame');
      toast.success('PSD 已生成', `包含 ${members.length} 个可编辑图层，每层各自带包围盒。`, 6000);
    } catch (error) {
      toast.error('PSD 导出失败', error instanceof Error ? error.message : 'PSD 写入失败');
    } finally {
      toast.dismiss(loadingId);
    }
  }, []);

  /** 多选打包 ZIP：每个元素一张 PNG，文件名带序号，解压后顺序一眼可读。 */
  const exportSelectionAsZip = useCallback(async () => {
    const wanted = new Set(selectedKeysRef.current ?? []);
    const members = (canvasRef.current ?? []).filter((item) => wanted.has(item.key)
      && (item.kind ?? 'image') === 'image' && !!item.src && item.status === 'done');
    if (members.length === 0) {
      toast.error('打包失败', '选中的元素里没有可打包的图片。');
      return;
    }
    try {
      await exportAllAsZip(
        members.map((item, index) => ({
          src: item.src,
          filename: `${String(index + 1).padStart(2, '0')}-${cleanDisplayTitle(item.prompt || '') || '元素'}`.slice(0, 60),
        })),
        '选中元素',
        'png',
      );
    } catch (error) {
      toast.error('打包失败', error instanceof Error ? error.message : 'ZIP 打包失败');
    }
  }, []);

  const exportFrameAsPsd = useCallback((frameId: string, label: string) => {
    const members = (canvasRef.current ?? []).filter((item) => item.frameId === frameId).map((item) => item.key);
    return exportElementsAsPsd(members, label);
  }, [exportElementsAsPsd]);

  /** Cmd/Ctrl+A：全选画布元素。没有它，「多选几个一起编组 / 导出」就无从谈起。 */
  const selectAllOnCanvas = useCallback(() => {
    const keys = (canvasRef.current ?? []).map((item) => item.key);
    if (keys.length === 0) return;
    setSelectionWithoutChip(keys);
  }, [setSelectionWithoutChip]);

  /**
   * Cmd+G 编组 / Cmd+Shift+G 解组（对齐 Figma 的肌肉记忆）。
   *
   * 编组只写 frameId 这一个字段，不动坐标、不动层级、不动任何产物血缘：
   * 「框在一起」是组织意图，随时可以撤，撤了之后各元素还是它自己。
   * 解组同理只抹 frameId——AI 分层产物的 layerGroupId 保留，
   * 所以解完组再重新编组，它还认得出自己是同一次分层的产物。
   */
  const groupSelection = useCallback(() => {
    if (!canEditCanvas()) return;
    const keys = selectedKeysRef.current ?? [];
    if (keys.length < 2) {
      toast.info('选中至少两个元素再编组', '选中多个元素后按 Cmd/Ctrl+G 把它们框成一个 Frame。');
      return;
    }
    const frameId = `frame_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const inGroup = new Set(keys);
    setCanvas((previous) => previous.map((item) => inGroup.has(item.key) ? { ...item, frameId } : item));
    toast.success('已编组', `${keys.length} 个元素已框成一个 Frame，Cmd/Ctrl+Shift+G 可解组。`, 4000);
  }, [canEditCanvas]);

  const ungroupSelection = useCallback(() => {
    if (!canEditCanvas()) return;
    const keys = new Set(selectedKeysRef.current ?? []);
    if (keys.size === 0) return;
    const items = canvasRef.current ?? [];
    // 选中任意一个成员就解散它所在的整个 Frame——Figma 就是这个行为，
    // 不需要用户先把一组元素全选中。
    const frameIds = new Set(items
      .filter((item) => keys.has(item.key) && String(item.frameId ?? '').trim())
      .map((item) => String(item.frameId)));
    if (frameIds.size === 0) {
      toast.info('选中的元素不在任何 Frame 里', '先用 Cmd/Ctrl+G 编组，再用 Cmd/Ctrl+Shift+G 解组。');
      return;
    }
    setCanvas((previous) => previous.map((item) => item.frameId && frameIds.has(item.frameId)
      ? { ...item, frameId: undefined }
      : item));
    setLayerPanelGroupId((current) => (current && frameIds.has(current) ? null : current));
    toast.success('已解组', `${frameIds.size} 个 Frame 已拆开，元素本身没有任何变化。`, 4000);
  }, [canEditCanvas]);

  /** 切换摆放方式：就地把这一组图层重新摆一遍，不重新生成。 */
  const applyLayerLayout = useCallback((groupId: string, mode: 'stacked' | 'spread') => {
    if (!canEditCanvas()) return;
    setLayerLayoutMode(mode);
    try { localStorage.setItem('prdAdmin.visualAgent.layerLayout', mode); } catch { /* 偏好写不进去不影响功能 */ }
    const items = canvasRef.current;
    const layers = selectExportableLayers(items, groupId, { includeEmpty: true });
    if (layers.length === 0) return;

    if (mode === 'stacked') {
      // 回原位 = 各自回到自己的最小外接矩形，**不是**都摊平成同一个大方块。
      // 用 layerHome*（分层时量好的）而不是现场重量：量像素是异步的，切视图不能卡在读图上。
      setCanvas((previous) => previous.map((candidate) => {
        if (candidate.layerGroupId !== groupId || candidate.layerRole !== 'layer') return candidate;
        if (![candidate.layerHomeX, candidate.layerHomeY, candidate.layerHomeW, candidate.layerHomeH]
          .every((value) => typeof value === 'number' && Number.isFinite(value))) return candidate;
        return {
          ...candidate,
          layerLayout: 'stacked' as const,
          x: candidate.layerHomeX,
          y: candidate.layerHomeY,
          w: candidate.layerHomeW,
          h: candidate.layerHomeH,
          userResized: true,
        };
      }));
      return;
    }

    // 摊开：按副本那块地为起点排一排。副本的位置由本组图层的原位并集决定。
    const homes = layers
      .map((layer) => ({ x: layer.layerHomeX, y: layer.layerHomeY, w: layer.layerHomeW, h: layer.layerHomeH }))
      .filter((home) => [home.x, home.y, home.w, home.h].every((v) => typeof v === 'number' && Number.isFinite(v)));
    const anchor = homes.length > 0
      ? {
          x: Math.min(...homes.map((home) => home.x!)),
          y: Math.min(...homes.map((home) => home.y!)),
          w: Math.max(...homes.map((home) => home.x! + home.w!)) - Math.min(...homes.map((home) => home.x!)),
          h: Math.max(...homes.map((home) => home.y! + home.h!)) - Math.min(...homes.map((home) => home.y!)),
        }
      : null;
    if (!anchor) return;
    const { placements } = planSemanticLayerFrame(anchor, layers.length, mode, anchor);
    const placementByKey = new Map(layers.map((layer, index) => [layer.key, placements[index]!]));
    setCanvas((previous) => previous.map((candidate) => {
      const placement = placementByKey.get(candidate.key);
      return placement ? { ...candidate, ...placement, layerLayout: 'spread' as const, userResized: true } : candidate;
    }));
  }, [canEditCanvas]);

  /**
   * 画布绘制顺序。
   *
   * 原位叠放后，谁压着谁**看得见**了，所以必须按图层面板的叠放次序（layerZ）绘制；
   * 摊开摆放时各块不重叠，这一步没有可见效果，但保持一致省得两套心智。
   * 只在同一分层组内部重排，其它元素的相对位置一律不动。
   */
  const canvasInPaintOrder = useMemo(() => {
    const groups = new Map<string, CanvasImageItem[]>();
    for (const item of canvas) {
      if (item.layerRole !== 'layer' || !item.layerGroupId) continue;
      const bucket = groups.get(item.layerGroupId) ?? [];
      bucket.push(item);
      groups.set(item.layerGroupId, bucket);
    }
    if (groups.size === 0) return canvas;
    const zOf = (item: CanvasImageItem) => (typeof item.layerZ === 'number' && Number.isFinite(item.layerZ)
      ? item.layerZ
      : (typeof item.layerIndex === 'number' ? item.layerIndex : 0));
    for (const bucket of groups.values()) bucket.sort((a, b) => zOf(a) - zOf(b));
    const cursor = new Map<string, number>();
    return canvas.map((item) => {
      if (item.layerRole !== 'layer' || !item.layerGroupId) return item;
      const bucket = groups.get(item.layerGroupId)!;
      const at = cursor.get(item.layerGroupId) ?? 0;
      cursor.set(item.layerGroupId, at + 1);
      return bucket[at] ?? item;
    });
  }, [canvas]);

  /**
   * 叠放时只让最底下那块铺透明棋盘格。
   * 棋盘底纹带的是不透明底色，每块都铺的话上面那张会把下面全盖住——
   * 摊开时各块不重叠所以看不出来，一叠起来整幅就只剩最上层 + 一片棋盘。
   */
  /**
   * 哪些组是摊开的——读**按组存下来的摆法**，不靠几何反推。
   *
   * 我上一版用「图层坐标是否散开」来推，那是错的：原位叠放的组在裁剪之后，每一层本来
   * 就各自回到自己的最小外接矩形（applyLayerLayout 的 stacked 分支写得很清楚——
   * 「各自回到自己的最小外接矩形，不是都摊平成同一个大方块」），坐标天然互不相同。
   * 于是几乎每个拆完的组都会被判成「平铺」，每层都铺上不透明棋盘格盖住下面的层，
   * 面板还显示「平铺展开」——比我当初要修的那个 bug 影响面更大（Codex PR #1363 P1）。
   *
   * 当初选几何推断是想躲开「标志位和真实状态漂移」，但前提没验：我没确认过叠放态的
   * 几何长什么样。写的时候只有 applyLayerLayout 一个地方改摆法，按组存就够稳。
   */
  const spreadLayerGroupIds = useMemo(() => {
    const spread = new Set<string>();
    for (const item of canvas) {
      if (item.layerRole !== 'layer' || !item.layerGroupId) continue;
      if (item.layerLayout === 'spread') spread.add(item.layerGroupId);
    }
    return spread;
  }, [canvas]);

  const bottomStackedLayerKeys = useMemo(() => {
    const bottom = new Map<string, { key: string; z: number }>();
    for (const item of canvas) {
      if (item.layerRole !== 'layer' || !item.layerGroupId) continue;
      const z = typeof item.layerZ === 'number' && Number.isFinite(item.layerZ)
        ? item.layerZ
        : (typeof item.layerIndex === 'number' ? item.layerIndex : 0);
      const current = bottom.get(item.layerGroupId);
      if (!current || z < current.z) bottom.set(item.layerGroupId, { key: item.key, z });
    }
    return new Set([...bottom.values()].map((entry) => entry.key));
  }, [canvas]);

  const patchLayer = useCallback((key: string, patch: Partial<CanvasImageItem>) => {
    if (!canEditCanvas()) return;
    setCanvas((previous) => previous.map((candidate) => candidate.key === key ? { ...candidate, ...patch } : candidate));
  }, [canEditCanvas]);

  const moveLayerInStack = useCallback((key: string, direction: 'up' | 'down') => {
    if (!canEditCanvas()) return;
    const ordered = layerPanelLayers.map((layer) => layer.key);
    const index = ordered.indexOf(key);
    if (index < 0) return;
    const target = direction === 'up' ? index + 1 : index - 1;
    if (target < 0 || target >= ordered.length) return;
    const reordered = [...ordered];
    reordered[index] = ordered[target]!;
    reordered[target] = ordered[index]!;
    // 交换后整组重排一遍 layerZ：只改被点的那两个会让旧数据（layerZ 为空、
    // 按 layerIndex 回落）和新值混着比，顺序变得不可预测。
    const zByKey = new Map(reordered.map((layerKey, position) => [layerKey, position + 1]));
    setCanvas((previous) => previous.map((candidate) => zByKey.has(candidate.key)
      ? { ...candidate, layerZ: zByKey.get(candidate.key) }
      : candidate));
  }, [layerPanelLayers, canEditCanvas]);

  /** 面板底部三个下载出口共用：拿到原图 + 当前这份图层视图，拿不齐就明确报错。 */
  const readLayerExportInput = useCallback(() => {
    const source = String(layerPanelSource?.originalSrc || layerPanelSource?.src || '').trim();
    if (!source) throw new Error('缺少原图，无法按原始尺寸对齐导出');
    // sha 一起带上：导出要把图读成像素，带 sha 才能走同源资产地址，
    // 否则对象存储部署上会撞 CORS，用户只会看到一句没头没尾的 Failed to fetch。
    const sourceSha256 = layerPanelSource?.originalSha256 || layerPanelSource?.sha256 || null;
    const layerSources: LayerSourceInput[] = layerPanelLayers
      .filter((layer) => !!layer.src)
      .map((layer, index) => ({
        name: aiLayerExportName(index, aiLayerSubtitle(cleanDisplayTitle(layer.prompt))),
        // 导出取**满幅**那一版：裁剪版是给画布用的，导出链路按原图尺寸对齐叠放，
        // 喂裁剪版会被拉伸铺满（Codex PR #1363 P1）。没裁过的层两者是同一个值。
        source: layer.originalSrc || layer.src,
        sha256: layer.originalSha256 || layer.sha256 || null,
        opacity: layer.layerOpacity,
        hidden: layer.layerHidden === true,
      }));
    if (layerSources.length === 0) throw new Error('还没有出图的图层可以导出');
    const pending = layerPanelLayers.filter((layer) => layer.status === 'running');
    if (pending.length > 0) throw new Error(`还有 ${pending.length} 个图层在生成中，等它们出图再导出`);
    return { source, sourceSha256, layerSources };
  }, [layerPanelLayers, layerPanelSource]);

  const exportName = useMemo(
    () => cleanDisplayTitle(layerPanelSource?.prompt || '') || 'visual-agent-layered',
    [layerPanelSource],
  );

  const handleLayerPanelExportPsd = useCallback(async () => {
    setLayerExportBusy('正在写 PSD');
    try {
      const { source, sourceSha256, layerSources } = readLayerExportInput();
      const blob = await createLayeredPsdBlob({ source, sourceSha256, layerSources });
      downloadLayeredPsd(blob, exportName);
      const visible = layerSources.filter((layer) => !layer.hidden).length;
      toast.success('PSD 已生成', `${layerSources.length} 个图层（${visible} 个可见）+ 1 个隐藏原图参考层。`, 6000);
    } catch (error) {
      toast.error('PSD 导出失败', error instanceof Error ? error.message : 'PSD 写入失败');
    } finally {
      setLayerExportBusy(null);
    }
  }, [exportName, readLayerExportInput]);

  const handleLayerPanelExportComposite = useCallback(async () => {
    setLayerExportBusy('正在拍平合成图');
    try {
      const { source, sourceSha256, layerSources } = readLayerExportInput();
      const blob = await createCompositePngBlob({ source, sourceSha256, layerSources });
      downloadBlob(blob, `${exportName}-合成`, 'png');
      toast.success('合成 PNG 已生成', '与面板预览一致：只包含当前可见图层，并带上不透明度。', 5000);
    } catch (error) {
      toast.error('合成图导出失败', error instanceof Error ? error.message : '合成失败');
    } finally {
      setLayerExportBusy(null);
    }
  }, [exportName, readLayerExportInput]);

  const handleLayerPanelExportZip = useCallback(async () => {
    setLayerExportBusy('正在打包 ZIP');
    try {
      const items = layerPanelLayers
        .filter((layer) => !!layer.src)
        .map((layer, index) => ({
          src: layer.src,
          // 带序号，解压后顺序一眼可读（01 在最下层）。
          filename: aiLayerExportName(index, aiLayerSubtitle(cleanDisplayTitle(layer.prompt))),
        }));
      if (items.length === 0) throw new Error('还没有出图的图层可以打包');
      await exportAllAsZip(items, `${exportName}-图层`, 'png');
    } catch (error) {
      toast.error('打包失败', error instanceof Error ? error.message : 'ZIP 打包失败');
    } finally {
      setLayerExportBusy(null);
    }
  }, [exportName, layerPanelLayers]);

  const handleLayerPanelSelfCheck = useCallback(async () => {
    setLayerExportBusy('正在自检图层可读性');
    try {
      const { source, sourceSha256, layerSources } = readLayerExportInput();
      const rows = await checkLayerSourcesReadable({ source, sourceSha256, layerSources });
      const bad = rows.filter((row) => !row.ok);
      if (bad.length === 0) {
        toast.success('自检通过', `原图与 ${layerSources.length} 个图层都读得到，可以导出。`, 5000);
        return;
      }
      toast.error(
        `自检未通过（${bad.length}/${rows.length} 项读不到）`,
        bad.map((row) => `${row.name}：${row.detail}`).join('；'),
      );
    } catch (error) {
      toast.error('自检未通过', error instanceof Error ? error.message : '无法读取图层');
    } finally {
      setLayerExportBusy(null);
    }
  }, [readLayerExportInput]);

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const msgContentRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);

  const canvasSaveTimerRef = useRef<number | null>(null);
  const lastSavedJsonRef = useRef<string>('');
  const lastSaveAtRef = useRef<number>(0);
  const pendingLocalOnlyWarnRef = useRef<number>(0);
  // 视口（zoom/camera）持久化走服务器：避免“未回放前就用默认值写回服务器”导致覆盖
  const viewportHydratedRef = useRef(false);
  const lastViewportSavedRef = useRef<{ z: number; x: number; y: number } | null>(null);

  const reloadWorkspace = useCallback(async () => {
    if (!workspaceId) return;
    const detail = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: INITIAL_MSG_LIMIT, assetLimit: 200 });
    if (!detail.success) return;
    setWorkspace(detail.data.workspace);
    setHasMoreMessages(!!detail.data.hasMoreMessages);

    // 服务器下发视口（缩放/相机）：优先回放（避免每次回到默认 50%）
    const vp = detail.data.viewport;
    if (vp && typeof vp.z === 'number' && typeof vp.x === 'number' && typeof vp.y === 'number') {
      lastViewportSavedRef.current = { z: vp.z, x: vp.x, y: vp.y };
      setViewport(clampZoom(vp.z), { x: vp.x, y: vp.y }, { syncUi: true });
    }
    viewportHydratedRef.current = true;

    const ms = Array.isArray(detail.data.messages) ? detail.data.messages : [];
    if (ms.length > 0) {
      setMessages(
        ms.map((m) => ({
          id: m.id,
          role: m.role === 'Assistant' ? 'Assistant' : 'User',
          content: String(m.content ?? ''),
          ts: Number.isFinite(Date.parse(m.createdAt)) ? Date.parse(m.createdAt) : Date.now(),
        }))
      );
    }

    const assets = Array.isArray(detail.data.assets) ? detail.data.assets : [];
    const assetsList = assets as ImageAsset[];
    const canvasObj = detail.data.canvas;
    if (canvasObj?.payloadJson) {
      const parsed = safeJsonParse<PersistedCanvasStateV1>(canvasObj.payloadJson);
      if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.elements)) {
        const restored = persistedV1ToCanvas(parsed, assetsList);
        // 为没有 refId 的图片分配新的 refId（老数据迁移）
        const refIdChanged = assignMissingRefIds(restored.canvas);
        setCanvas(restored.canvas);
        // 更新 nextRefId 为当前最大值 + 1
        const maxRef = getMaxRefId(restored.canvas);
        if (maxRef > 0) {
          setNextRefId(maxRef + 1);
        }
        // 如果有 refId 变更，标记需要保存
        if (refIdChanged) {
          canvasDirtyRef.current = true;
        }
        clearSelectionWithChips();
        return;
      }
    }
    setCanvas([]);
    clearSelectionWithChips();
  }, [setViewport, workspaceId, clearSelectionWithChips]);

  const confirmAndDeleteSelectedKeys = useCallback(
    async (keysArg?: string[]) => {
      if (!canEditCanvas()) return;
      const keys = Array.from(new Set((keysArg ?? selectedKeysRef.current ?? []).filter(Boolean)));
      if (keys.length === 0) return;

      const ok = await systemDialog.confirm({
        title: '确认删除',
        message: `确认删除选中的 ${keys.length} 项？`,
        tone: 'danger',
        confirmText: '删除',
        cancelText: '取消',
      });
      if (!ok || !canEditCanvas()) return;

      const set = new Set(keys);
      const snapshot = (canvasRef.current ?? []).filter((it) => set.has(it.key));
      const assetIds = Array.from(
        new Set(
          snapshot
            .filter((it) => (it.kind ?? 'image') === 'image')
            .map((it) => (it.assetId ?? '').trim())
            .filter((x) => !!x)
        )
      );

      // 同步更新 state 与 ref。自动保存、生成回调和删除确认都读取 canvasRef；若只更新
      // React state，删除后的首个保存可能仍把旧元素写回服务端，刷新后图片会复活。
      const nextCanvas = (canvasRef.current ?? []).filter((it) => !set.has(it.key));
      canvasRef.current = nextCanvas;
      setCanvas(nextCanvas);
      clearSelectionWithChips();

      if (assetIds.length > 0) {
        const results = await Promise.all(assetIds.map((id) => deleteVisualAgentWorkspaceAsset({ id: workspaceId, assetId: id })));
        // 只关注真正的失败，忽略"资产不存在"（ASSET_NOT_FOUND）因为目标已达成
        const realFailed = results.find((r) => !r.success && r.error?.code !== 'ASSET_NOT_FOUND') ?? null;
        if (realFailed) {
          toast.error(realFailed.error?.message || '删除失败');
          await reloadWorkspace();
          return;
        }
        // 刚上传就删除时，后续快照不会再含有这些 ID。只清除本次已确认删除的记录。
        confirmCanvasUploads(workspaceId, snapshot);
      }

      // 资产删除成功后立即持久化同一份删除后快照，不依赖 debounce 的时序。这样接口成功、
      // 画布保存与刷新恢复三者形成一个可等待的完成点。
      if (canvasSaveTimerRef.current != null) {
        window.clearTimeout(canvasSaveTimerRef.current);
        canvasSaveTimerRef.current = null;
      }
      const built = canvasToPersistedV1(nextCanvas);
      const json = JSON.stringify(built.state);
      const saved = await saveVisualAgentWorkspaceCanvas({
        id: workspaceId,
        schemaVersion: PERSIST_SCHEMA_VERSION,
        payloadJson: json,
        idempotencyKey: `delete_${Date.now()}`,
      });
      if (!saved.success) {
        toast.error(saved.error?.message || '图片已删除，但画布同步失败，正在重新加载');
        await reloadWorkspace();
        return;
      }
      lastSavedJsonRef.current = json;
      lastSaveAtRef.current = Date.now();
    },
    [reloadWorkspace, workspaceId, clearSelectionWithChips, canEditCanvas]
  );

  // 只刷新模型目录，不触发上游探活或生成请求。失败时保留旧目录，避免一次网关抖动把当前页面锁死。
  const reloadImageGenModels = useCallback(async () => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      const poolsRes = await getVisualAgentImageGenModels();
      if (poolsRes.success) {
        setImageGenPools(poolsRes.data ?? []);
        return;
      }
      setModelsError({
        message: poolsRes.error?.message || '模型网关暂时不可用，请稍后重试。',
        requestId: poolsRes.error?.requestId,
      });
    } catch (error) {
      setModelsError({
        message: error instanceof Error && error.message ? error.message : '模型目录加载失败，请稍后重试。',
      });
    } finally {
      setModelsLoading(false);
    }
  }, []);

  useEffect(() => {
    void reloadImageGenModels();
  }, [reloadImageGenModels]);

  // 读取模型偏好（从后端）
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    void (async () => {
      try {
        const res = await getUserPreferences();
        if (cancelled) return;
        if (res.success && res.data.visualAgentPreferences) {
          const prefs = res.data.visualAgentPreferences;
          // 首页刚交接过模型就不许回填：那次偏好写可能失败了，服务端还是旧值。
          if (!handedModelIdRef.current) {
            setModelPrefAuto(prefs.modelAuto ?? true);
            setModelPrefModelId(prefs.modelId ?? '');
          }
          // 加载 DIY 快捷指令
          if (Array.isArray(prefs.quickActions)) {
            setDiyQuickActions(prefs.quickActions);
          }
          diyQuickActionsReadyRef.current = true;
        }
      } catch {
        // ignore
      } finally {
        if (!cancelled) {
          setModelPrefReady(true);
          diyQuickActionsReadyRef.current = true;
        }
      }
    })();
    return () => { cancelled = true; };
  }, [userId]);

  // 写入模型偏好（防抖保存到后端）
  useEffect(() => {
    if (!userId) return;
    // 必须等加载完成后才保存，避免初始值覆盖
    if (!modelPrefReady) return;
    // 防抖：避免快速切换导致频繁请求
    if (modelPrefSaveRef.current) {
      clearTimeout(modelPrefSaveRef.current);
    }
    modelPrefSaveRef.current = setTimeout(() => {
      void updateVisualAgentPreferences({
        modelAuto: modelPrefAuto,
        modelId: modelPrefModelId || undefined,
        quickActions: diyQuickActions,
      }).catch(() => {
        // 静默失败，不影响用户操作
      });
    }, 500);
    return () => {
      if (modelPrefSaveRef.current) {
        clearTimeout(modelPrefSaveRef.current);
      }
    };
  }, [modelPrefAuto, modelPrefModelId, modelPrefReady, userId, diyQuickActions]);

  // 读取直连模式（仅在有 userId 时）
  useEffect(() => {
    if (!directPromptKey) return;
    try {
      setDirectPromptReady(false);
      const stored = sessionStorage.getItem(directPromptKey);
      // 默认关闭智能优化；仅用户显式开启过才恢复为 true
      setDirectPrompt(stored === null ? false : stored === '1');
      setDirectPromptReady(true);
    } catch {
      // ignore
      setDirectPrompt(false);
      setDirectPromptReady(true);
    }
  }, [directPromptKey]);

  // 写入直连模式
  useEffect(() => {
    if (!directPromptKey) return;
    // 重要：必须先读完本地偏好，避免初始值覆盖用户历史配置
    if (!directPromptReady) return;
    try {
      sessionStorage.setItem(directPromptKey, directPrompt ? '1' : '0');
    } catch {
      // ignore
    }
  }, [directPrompt, directPromptKey, directPromptReady]);

  // 已选模型被撤回时保留偏好并要求用户重选，不自动改写为默认模型。

  // 启动时：加载 workspace 并回放历史消息+画布（workspaceId 为稳定主键）
  useEffect(() => {
    if (!workspaceId) return;
    if (initWorkspaceRef.current.workspaceId === workspaceId && initWorkspaceRef.current.started) return;
    initWorkspaceRef.current = { workspaceId, started: true };
    canvasBootedRef.current = null;
    workspaceReadyRef.current = false;

    // 重置视口 hydration：避免进入页面时用默认值覆写服务器保存的 viewport
    viewportHydratedRef.current = false;
    lastViewportSavedRef.current = null;

    let cancelled = false;
    setBooting(true);
    (async () => {
      const detail = await getVisualAgentWorkspaceDetail({ id: workspaceId, messageLimit: INITIAL_MSG_LIMIT, assetLimit: 200 });
      if (!detail.success) {
        if (!cancelled) setError(detail.error?.message || '加载 Workspace 失败');
        return;
      }
      if (cancelled || workspaceIdRef.current !== workspaceId) return;
      setWorkspace(detail.data.workspace);
      setHasMoreMessages(!!detail.data.hasMoreMessages);
      // 从 workspace 恢复风格统一提示词
      if (detail.data.workspace.stylePrompt) {
        setStylePrompt(detail.data.workspace.stylePrompt);
        setStylePromptDraft(detail.data.workspace.stylePrompt);
      }

      // 服务器下发视口（缩放/相机）：首次进入也要回放，否则会永远停在 DEFAULT_ZOOM=0.5
      const vp = detail.data.viewport;
      if (vp && typeof vp.z === 'number' && typeof vp.x === 'number' && typeof vp.y === 'number') {
        lastViewportSavedRef.current = { z: vp.z, x: vp.x, y: vp.y };
        setViewport(clampZoom(vp.z), { x: vp.x, y: vp.y }, { syncUi: true });
      }
      viewportHydratedRef.current = true;

      const ms = Array.isArray(detail.data.messages) ? detail.data.messages : [];
      if (ms.length > 0) {
        setMessages(
          ms.map((m) => ({
            id: m.id,
            role: m.role === 'Assistant' ? 'Assistant' : 'User',
            content: String(m.content ?? ''),
            ts: Number.isFinite(Date.parse(m.createdAt)) ? Date.parse(m.createdAt) : Date.now(),
          }))
        );
      }

      const assets = Array.isArray(detail.data.assets) ? detail.data.assets : [];
      const assetsList = assets as ImageAsset[];

      const applyCanvasFocus = (items: CanvasImageItem[]) => {
        setCanvas(items);
        // 更新 nextRefId 为当前最大值 + 1
        const maxRef = getMaxRefId(items);
        if (maxRef > 0) {
          setNextRefId(maxRef + 1);
        }
        canvasBootedRef.current = workspaceId;
        // 修复：初始化时不自动选中第一张图片，而是清空选中
        clearSelectionWithChips();

        if (items.length > 0) {
          requestAnimationFrame(() => {
            if (cancelled) return; // 已切 workspace / 卸载 → 陈旧回调不抢焦点
            const ae = document.activeElement as HTMLElement | null;
            const tag = (ae?.tagName ?? '').toLowerCase();
            const isEditable =
              tag === 'textarea' ||
              tag === 'input' ||
              Boolean(ae?.isContentEditable) ||
              Boolean(ae?.getAttribute?.('contenteditable'));
            if (isEditable) return;
            focusStage();
          });
        } else if (!isMobileRef.current) {
          // 画布恢复完成且确认无产物 →「对话优先」聚焦输入框，让用户进来就能「描述即生成」。
          // 放在恢复完成点（非定时器）：随 workspace 切换每次 boot 重跑，且不会在水合前误判空画布。
          // 手机端走 pc-only 门槛（见 VisualAgentFullscreenPage），不抢焦点。
          requestAnimationFrame(() => {
            // 切 workspace / 卸载后这帧若才跑 → cancelled=true，避免陈旧回调把另一个正在加载的
            // workspace 滚动并抢焦点到 composer（Bugbot 2026-06-23）。
            if (cancelled) return;
            const ae = document.activeElement as HTMLElement | null;
            const tag = (ae?.tagName ?? '').toLowerCase();
            const isEditable =
              tag === 'textarea' ||
              tag === 'input' ||
              Boolean(ae?.isContentEditable) ||
              Boolean(ae?.getAttribute?.('contenteditable'));
            if (isEditable) return; // 用户已在某输入框，不抢
            focusComposer();
          });
        }
      };

      const fromAsset = (a: ImageAsset): CanvasImageItem => ({
        key: a.id,
        assetId: a.id,
        sha256: a.sha256,
        createdAt: Number.isFinite(Date.parse(a.createdAt)) ? Date.parse(a.createdAt) : Date.now(),
        prompt: a.prompt ?? '',
        src: a.url || '',
        canvasPreviewUrl: a.canvasPreviewUrl || undefined,
        status: 'done' as const,
        kind: 'image' as const,
        syncStatus: 'synced' as const,
        syncError: null,
        w: typeof a.width === 'number' && a.width > 0 ? a.width : undefined,
        h: typeof a.height === 'number' && a.height > 0 ? a.height : undefined,
        naturalW: typeof a.width === 'number' && a.width > 0 ? a.width : undefined,
        naturalH: typeof a.height === 'number' && a.height > 0 ? a.height : undefined,
      });

      const appendAsset = (items: CanvasImageItem[], asset: ImageAsset) => {
        const item = fromAsset(asset);
        const rects = occupiedRects(items);
        const anchor = rects.at(-1);
        const aligned = anchor && findAlignedFreeTopLeft(rects, item.w ?? FALLBACK_ITEM_SIZE, item.h ?? FALLBACK_ITEM_SIZE, anchor);
        const pos = aligned ?? { x: Math.max(0, ...rects.map(r => r.x + r.w + 24)), y: anchor?.y ?? 0 };
        items.push({ ...item, ...pos });
      };

      const canvasObj: VisualAgentCanvas | null = detail.data.canvas ?? null;
      if (canvasObj && String(canvasObj.payloadJson ?? '').trim()) {
        const parsed = safeJsonParse<PersistedCanvasStateV1>(String(canvasObj.payloadJson ?? ''));
        if (parsed && parsed.schemaVersion === 1 && Array.isArray(parsed.elements)) {
          const restored = persistedV1ToCanvas(parsed, assetsList);
          confirmCanvasUploads(workspaceId, restored.canvas);
          // 仅补回上次中断时已经上传、但尚未出现在服务器快照里的原件。
          const pendingIds = pendingCanvasUploadIds(workspaceId);
          for (const id of pendingIds) {
            if (restored.canvas.length >= 60) break;
            const asset = assetsList.find(a => a.id === id);
            if (!asset?.url) continue;
            appendAsset(restored.canvas, asset);
          }
          // 为没有 refId 的图片分配新的 refId（老数据迁移）
          const refIdChanged = assignMissingRefIds(restored.canvas);
          applyCanvasFocus(restored.canvas);

          // 加载即对账：修复历史上 runId 未落库 / 后端失败未回填导致的卡死占位（running / 无图 error）。
          // 走 workspace 级对账（按 TargetCanvasKey 反查），不依赖前端持久化的 runId。
          const hasStuck = restored.canvas.some((el) => el.status === 'running' || (el.status === 'error' && !el.src));
          if (hasStuck && workspaceId) {
            const reconcileWid = workspaceId;
            void reconcileVisualAgentWorkspaceCanvas({ id: reconcileWid, dryRun: false })
              .then((res) => {
                // 防串台：响应回来时若已切换 workspace / 卸载，丢弃，避免把别的 workspace 的对账结果套到当前画布
                if (cancelled || workspaceId !== reconcileWid) return;
                if (res.success && res.data?.reconciled?.length) {
                  applyReconcileReport(res.data.reconciled, setCanvas);
                }
              })
              .catch(() => {
                // 对账失败：watchdog 会再试
              });
          }

          if (restored.missingAssets > 0 || restored.localOnlyImages > 0) {
            pushMsg(
              'Assistant',
              `画布已恢复。${restored.missingAssets > 0 ? `有 ${restored.missingAssets} 个图片资产缺失已跳过。` : ''}${restored.localOnlyImages > 0 ? `有 ${restored.localOnlyImages} 张本地未持久化图片无法恢复。` : ''}`
            );
          }
          lastSavedJsonRef.current = canvasObj.payloadJson;
          pendingLocalOnlyWarnRef.current = Number((parsed.meta as { skippedLocalOnlyImages?: unknown } | undefined)?.skippedLocalOnlyImages ?? 0) || 0;
          // 如果有 refId 变更（老数据迁移），标记需要保存
          if (refIdChanged) {
            canvasDirtyRef.current = true;
          }
          return;
        }
        pushMsg('Assistant', '检测到画布数据格式异常，已回退到资产列表并重新建立画布。');
      }

      const fallbackItems: CanvasImageItem[] = [];
      for (const asset of assetsList.filter(a => a.url).slice(0, 60)) appendAsset(fallbackItems, asset);
      assignMissingRefIds(fallbackItems);
      applyCanvasFocus(fallbackItems);
      // 资产列表本身可以重建此快照。首次编辑再保存，避免启动时的写入晚于生成占位。
      const built = canvasToPersistedV1(fallbackItems);
      const json = JSON.stringify(built.state);
      lastSavedJsonRef.current = json;
    })()
      .catch((e) => {
        if (cancelled || workspaceIdRef.current !== workspaceId) return;
        canvasBootedRef.current = null;
        setError(e instanceof Error ? e.message : '加载 Workspace 失败');
      })
      .finally(() => {
        if (!cancelled && workspaceIdRef.current === workspaceId) setBooting(false);
      });

    return () => {
      cancelled = true;
      workspaceReadyRef.current = false;
      // React 18 StrictMode(dev) 会在 mount 后立刻执行一次 cleanup 再执行 effect 第二次。
      // 这里如果不重置 started，第二次 effect 会被守卫跳过，导致 workspace 永远不落地（表现为空白页）。
      if (initWorkspaceRef.current.workspaceId === workspaceId) {
        initWorkspaceRef.current.started = false;
      }
    };
  }, [focusStage, focusComposer, pushMsg, setViewport, workspaceId]);

  // 拿到 runId 后立即把含 runId 的画布落盘（不等 debounce）：避免用户在 debounce 刷盘前关页/切走，
  // 导致占位落库缺 runId。三条生图路径（主生成 / 快捷操作 / 草图）统一复用，避免只在主路径补 runId。
  const persistRunIdImmediately = useCallback(
    (key: string, runId: string) => {
      void (async () => {
        try {
          const next = (canvasRef.current ?? []).map((x) => (x.key === key ? { ...x, runId } : x));
          const built = canvasToPersistedV1(next);
          const json = JSON.stringify(built.state);
          if (json !== lastSavedJsonRef.current) {
            const r = await saveVisualAgentWorkspaceCanvas({
              id: workspaceId,
              schemaVersion: PERSIST_SCHEMA_VERSION,
              payloadJson: json,
              idempotencyKey: `runIdSave_${key}_${runId}`,
            });
            // 仅保存成功才更新已存标记：失败保留旧标记让 debounce 重试，避免误判已存导致 runId 永不落库。
            if (r.success) {
              lastSavedJsonRef.current = json;
              lastSaveAtRef.current = Date.now();
            }
          }
        } catch {
          // 立即保存失败不阻断生成；debounce 自动保存仍会兜底
        }
      })();
    },
    [workspaceId]
  );

  // 画布对账兜底：按 run.TargetCanvasKey 反查真实结果，修复 running / 无图 error 的卡死占位。
  // 关键：后端按"画布元素 id == TargetCanvasKey"匹配，不依赖前端 runId，
  // 因此能拯救历史上 runId 未落库的孤儿占位（详见 backend ReconcileWorkspaceCanvas）。
  const reconcileStuckCanvas = useCallback(async () => {
    const wid = workspaceId;
    if (!wid) return;
    const items = canvasRef.current ?? [];
    const hasStuck = items.some((el) => el.status === 'running' || (el.status === 'error' && !el.src));
    if (!hasStuck) return;
    try {
      const res = await reconcileVisualAgentWorkspaceCanvas({ id: wid, dryRun: false });
      // 防串台：响应回来时若已切换 workspace，丢弃，避免把别的 workspace 的对账结果套到当前画布
      if (workspaceIdRef.current !== wid) return;
      if (res.success && res.data?.reconciled?.length) {
        applyReconcileReport(res.data.reconciled, setCanvas);
      }
    } catch {
      // 对账失败：下次 watchdog / 下次加载再试
    }
  }, [workspaceId]);

  const reconcileStuckCanvasRef = useRef(reconcileStuckCanvas);
  useEffect(() => {
    reconcileStuckCanvasRef.current = reconcileStuckCanvas;
  }, [reconcileStuckCanvas]);

  // Watchdog：定期检查画布上卡住的 running / 无图 error 占位并自动恢复。
  // 两条路径缺一不可：
  //  A) 有 runId 的占位 → 直查 run 状态同步本地。覆盖"SSE 掉线但 worker 已成功"的 desync：
  //     此时 server 画布已是 done，workspace 对账只扫 server 端仍卡死的元素、扫不到它，
  //     必须靠直查 run 把本地从 running 拉成 done（否则本地永远转圈）。
  //  B) 无 runId 的占位（历史孤儿）→ 走 workspace 级对账（按 TargetCanvasKey 反查）。
  useEffect(() => {
    const WATCHDOG_INTERVAL = 15_000; // 每 15 秒检查一次
    const STALE_THRESHOLD = 45_000; // 占位超过 45 秒未出结果即触发恢复（旧值 120s 过长）

    const tid = window.setInterval(() => {
      const items = canvasRef.current;
      const stale = items.filter(
        (el) =>
          (el.status === 'running' || (el.status === 'error' && !el.src)) &&
          el.createdAt &&
          Date.now() - el.createdAt > STALE_THRESHOLD
      );
      if (stale.length === 0) return;

      const wid0 = workspaceIdRef.current;

      // A) 有 runId 的卡死元素：直查 run 真实状态，同步本地（覆盖 SSE 掉线 desync）。
      //    healable 同时含 running 与"无图 error"：transient SSE/查询失败可能把仍在生成的占位误标 error，
      //    待 run 实际 Completed 时必须能从 error 翻回 done，否则会卡在 error 直到刷新。
      const healable = (x: CanvasImageItem) => x.status === 'running' || (x.status === 'error' && !x.src);
      for (const el of stale) {
        if (!el.runId) continue;
        const runId = el.runId;
        const key = el.key;
        void getImageGenRun({ runId, includeItems: true, includeImages: true })
          .then((res) => {
            if (workspaceIdRef.current !== wid0) return; // 防串台：已切换 workspace
            if (!res.success || !res.data?.run) return;
            const run = res.data.run;
            if (run.status === 'Completed') {
              const it = res.data.items?.find((i) => i.url);
              if (it?.url) {
                const u = it.url;
                setCanvas((prev) =>
                  prev.map((x) =>
                    x.key === key && healable(x)
                      ? { ...x, status: 'done', kind: 'image', src: u, originalSrc: u, syncStatus: 'synced' as const, syncError: null }
                      : x
                  )
                );
              } else {
                setCanvas((prev) =>
                  prev.map((x) => (x.key === key && x.status === 'running' ? { ...x, status: 'error', errorMessage: '生成完成但无图片数据' } : x))
                );
              }
            } else if (run.status === 'Failed' || run.status === 'Cancelled') {
              const errItem = res.data.items?.find((i) => i.errorMessage);
              const msg = run.status === 'Cancelled' ? '已取消' : (errItem?.errorMessage || '生成失败');
              setCanvas((prev) =>
                prev.map((x) => (x.key === key && x.status === 'running' ? { ...x, status: 'error', errorMessage: msg } : x))
              );
            }
            // Queued/Running：后端仍在处理，保留占位
          })
          .catch(() => {
            // 查询失败，下次 watchdog 再试
          });
      }

      // B) 无 runId 的卡死元素（历史孤儿）→ workspace 级对账
      if (stale.some((el) => !el.runId)) {
        void reconcileStuckCanvasRef.current();
      }
    }, WATCHDOG_INTERVAL);

    return () => window.clearInterval(tid);
  }, []); // 无依赖，组件生命周期内常驻

  // 自动保存画布（debounce）
  useEffect(() => {
    if (!workspaceId) return;
    if (!canEditCanvas()) return;

    if (canvasSaveTimerRef.current != null) {
      window.clearTimeout(canvasSaveTimerRef.current);
      canvasSaveTimerRef.current = null;
    }

    const runSave = () => {
      canvasSaveTimerRef.current = null;
      if (!canEditCanvas()) return;
      const snapshot = canvasRef.current ?? [];
      const built = canvasToPersistedV1(snapshot);
      const json = JSON.stringify(built.state);
      if (json === lastSavedJsonRef.current) return;

      const now = Date.now();
      // 距上次落盘不足冷却时间就**改期**，绝不直接放弃。
      // 早先这里是 `return`：这次改动就此消失，而后面若没有新的画布变化，
      // 再也没有人来救它。时序判断抽在 canvasSaveSchedule 里，那边有单测钉着。
      const cooldown = canvasSaveCooldownRemaining({ now, lastSavedAt: lastSaveAtRef.current });
      if (cooldown > 0) {
        canvasSaveTimerRef.current = window.setTimeout(runSave, cooldown);
        return;
      }
      lastSaveAtRef.current = now;
      lastSavedJsonRef.current = json;

      // 本地图片（data: / 非远程且无 assetId）在持久化前会被跳过，以避免把大内容写进画布 payload。
      // 体验修复：上传完成后要明确提示“已同步完成”，并重置计数，避免用户以为仍未持久化。
      if (built.skippedLocalOnlyImages === 0 && pendingLocalOnlyWarnRef.current > 0) {
        pendingLocalOnlyWarnRef.current = 0;
        pushMsg('Assistant', '同步完成：本地图片已持久化并纳入保存。');
      } else if (built.skippedLocalOnlyImages > 0 && pendingLocalOnlyWarnRef.current !== built.skippedLocalOnlyImages) {
        pendingLocalOnlyWarnRef.current = built.skippedLocalOnlyImages;
        pushMsg(
          'Assistant',
          `提示：有 ${built.skippedLocalOnlyImages} 张图片仍是本地临时内容（未持久化），不会被保存到画布。等待“同步中”完成后会自动纳入保存。`
        );
      }

      void saveVisualAgentWorkspaceCanvas({
        id: workspaceId,
        schemaVersion: PERSIST_SCHEMA_VERSION,
        payloadJson: json,
        idempotencyKey: `autosave_${Math.floor(now / 1000)}`,
      }).then(result => {
        if (result.success) confirmCanvasUploads(workspaceId, snapshot);
      }).catch(() => { /* 下次打开画板时仍可恢复尚未确认的原件 */ });
    };

    canvasSaveTimerRef.current = window.setTimeout(runSave, CANVAS_SAVE_DEBOUNCE_MS);

    return () => {
      if (canvasSaveTimerRef.current != null) {
        window.clearTimeout(canvasSaveTimerRef.current);
        canvasSaveTimerRef.current = null;
      }
    };
  }, [canvas, pushMsg, workspaceId, workspaceReady, canEditCanvas]);

  // 初始化右侧宽度：sessionStorage 优先，否则默认 20%
  useEffect(() => {
    const el = containerRef.current;
    const cw = el?.clientWidth ?? 0;
    const fallback = Math.round((cw || 1200) * 0.2);
    const def = Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, fallback));
    let next = def;
    if (splitKey) {
      const raw = sessionStorage.getItem(splitKey);
      const n = raw ? Number(raw) : NaN;
      if (Number.isFinite(n) && n > 0) next = Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round(n)));
    }
    setRightWidth(next);
  }, [splitKey]);

  // 视口持久化改为走服务器：getWorkspaceDetail 返回 viewport；交互时 debounce PUT /viewport
  const viewportSaveTimerRef = useRef<number | null>(null);
  useEffect(() => {
    if (!workspaceId) return;
    // 尚未从服务器回放 viewport 前，不允许写回（否则会把默认 0.5 写回覆盖用户保存值）
    if (!viewportHydratedRef.current) return;

    const near = (a: number, b: number, eps: number) => Math.abs(a - b) <= eps;
    const same = (a: { z: number; x: number; y: number }, b: { z: number; x: number; y: number }) =>
      near(a.z, b.z, 1e-6) && near(a.x, b.x, 0.02) && near(a.y, b.y, 0.02);
    const cur = { z: clampZoom(zoomRef.current), x: cameraRef.current.x, y: cameraRef.current.y };
    const def = { z: DEFAULT_ZOOM, x: 0, y: 0 };
    const last = lastViewportSavedRef.current;
    // 1) 未保存过且仍是默认值：不写（避免“进入页面就 PUT 一次”）
    if (!last && same(cur, def)) return;
    // 2) 与服务器已知值一致：不写
    if (last && same(cur, last)) return;

    if (viewportSaveTimerRef.current != null) {
      window.clearTimeout(viewportSaveTimerRef.current);
      viewportSaveTimerRef.current = null;
    }
    viewportSaveTimerRef.current = window.setTimeout(() => {
      viewportSaveTimerRef.current = null;
      const next = { z: clampZoom(zoomRef.current), x: cameraRef.current.x, y: cameraRef.current.y };
      const last2 = lastViewportSavedRef.current;
      if (!last2 && same(next, def)) return;
      if (last2 && same(next, last2)) return;
      void (async () => {
        const res = await saveVisualAgentWorkspaceViewport({
          id: workspaceId,
          z: next.z,
          x: next.x,
          y: next.y,
          idempotencyKey: `viewport_${Date.now()}`,
        });
        if (!res.success) return;
        const vp = res.data?.viewport;
        if (vp && typeof vp.z === 'number' && typeof vp.x === 'number' && typeof vp.y === 'number') {
          lastViewportSavedRef.current = { z: vp.z, x: vp.x, y: vp.y };
        }
      })();
    }, 600);
    return () => {
      if (viewportSaveTimerRef.current != null) window.clearTimeout(viewportSaveTimerRef.current);
      viewportSaveTimerRef.current = null;
    };
    // 依赖 zoom/camera state（低频同步后的值），避免每帧触发
  }, [camera, workspaceId, zoom]);

  // 拖拽 splitter
  useEffect(() => {
    const onMove = (e: MouseEvent) => {
      const st = dragRef.current;
      if (!st?.dragging) return;
      const dx = e.clientX - st.startX;
      const next = st.startRight - dx;
      setRightWidth(Math.max(SPLIT_MIN, Math.min(SPLIT_MAX, Math.round(next))));
      e.preventDefault();
    };
    const onUp = () => {
      const st = dragRef.current;
      if (!st?.dragging) return;
      dragRef.current = { dragging: false, startX: 0, startRight: 0 };
      if (splitKey) {
        try {
          sessionStorage.setItem(splitKey, String(rightWidth));
        } catch {
          // ignore
        }
      }
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [rightWidth, splitKey]);

  // 滚动到消息列表底部
  // ResizeObserver 监听消息内容高度变化（图片加载 / 新消息追加），自动滚动到底部
  const shouldAutoScrollRef = useRef(true);
  const programmaticScrollRef = useRef(false); // 标记是否为程序触发的滚动

  // 稳定 effect：只在 mount 时创建一次 ResizeObserver + scroll listener
  useEffect(() => {
    const scrollEl = scrollRef.current;
    const contentEl = msgContentRef.current;
    if (!scrollEl || !contentEl) return;

    const checkAutoScroll = () => {
      if (programmaticScrollRef.current) return;
      const threshold = 100;
      shouldAutoScrollRef.current = scrollEl.scrollHeight - scrollEl.scrollTop - scrollEl.clientHeight < threshold;
    };

    const scrollToBottom = () => {
      if (!shouldAutoScrollRef.current) return;
      programmaticScrollRef.current = true;
      scrollEl.scrollTop = scrollEl.scrollHeight;
      requestAnimationFrame(() => {
        programmaticScrollRef.current = false;
      });
    };

    scrollEl.addEventListener('scroll', checkAutoScroll);

    // ResizeObserver 自动捕捉新消息 DOM 插入和图片加载导致的高度变化
    const ro = new ResizeObserver(() => {
      scrollToBottom();
    });
    ro.observe(contentEl);

    // 初始滚动
    shouldAutoScrollRef.current = true;
    scrollToBottom();

    return () => {
      scrollEl.removeEventListener('scroll', checkAutoScroll);
      ro.disconnect();
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps -- mount-only, ResizeObserver handles dynamic content

  // ── 向上滚动加载更早消息 ──────────────────────────────────────────
  const loadOlderMessages = useCallback(async () => {
    if (loadingMoreRef.current || !hasMoreMessages || !workspaceId) return;
    loadingMoreRef.current = true;

    try {
      // 取最早消息的时间戳作为游标
      const oldest = messages[0];
      if (!oldest) return;
      const beforeTs = new Date(oldest.ts).toISOString();

      const res = await listVisualAgentWorkspaceMessages({
        id: workspaceId,
        before: beforeTs,
        limit: LOAD_MORE_LIMIT,
      });

      if (!res.success || !Array.isArray(res.data?.messages)) return;

      const olderMsgs: UiMsg[] = res.data.messages.map((m) => ({
        id: m.id,
        role: m.role === 'Assistant' ? ('Assistant' as const) : ('User' as const),
        content: String(m.content ?? ''),
        ts: Number.isFinite(Date.parse(m.createdAt)) ? Date.parse(m.createdAt) : Date.now(),
      }));

      if (olderMsgs.length === 0) {
        setHasMoreMessages(false);
        return;
      }

      setHasMoreMessages(res.data.hasMore);

      // 保留滚动位置：记住 prepend 前的 scrollHeight
      const scrollEl = scrollRef.current;
      const prevScrollHeight = scrollEl?.scrollHeight ?? 0;

      setMessages((prev) => [...olderMsgs, ...prev]);

      // Prepend 后恢复滚动位置（保持用户看到的内容不跳动）
      requestAnimationFrame(() => {
        if (scrollEl) {
          const newScrollHeight = scrollEl.scrollHeight;
          scrollEl.scrollTop += newScrollHeight - prevScrollHeight;
        }
      });
    } finally {
      loadingMoreRef.current = false;
    }
  }, [hasMoreMessages, messages, workspaceId]);

  // 滚动到顶部时触发加载
  useEffect(() => {
    const scrollEl = scrollRef.current;
    if (!scrollEl) return;

    const onScroll = () => {
      // 距离顶部 80px 以内时触发加载
      if (scrollEl.scrollTop < 80 && hasMoreMessages && !loadingMoreRef.current) {
        void loadOlderMessages();
      }
    };

    scrollEl.addEventListener('scroll', onScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', onScroll);
  }, [hasMoreMessages, loadOlderMessages]);

  // 监听画布尺寸变化（用于居中/适配）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      const next = { w: el.clientWidth || 0, h: el.clientHeight || 0 };
      stageSizeRef.current = next;
      setStageSize(next);
    });
    ro.observe(el);
    const next = { w: el.clientWidth || 0, h: el.clientHeight || 0 };
    stageSizeRef.current = next;
    setStageSize(next);
    return () => ro.disconnect();
  }, []);

  // Space 键：按住拖拽平移（像 Figma）
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.code === 'Space') {
        // 输入控件内不拦截 Space，避免无法输入空格
        const ae = document.activeElement as HTMLElement | null;
        const tag = (ae?.tagName ?? '').toLowerCase();
        const isEditable =
          tag === 'textarea' ||
          tag === 'input' ||
          Boolean(ae?.isContentEditable) ||
          Boolean(ae?.getAttribute?.('contenteditable'));
        if (isEditable) return;

        // 避免 Space 滚动页面
        e.preventDefault();
        setSpacePressed(true);
      }
    };
    const onUp = (e: KeyboardEvent) => {
      if (e.key === ' ' || e.code === 'Space') {
        // 输入控件内不拦截 Space，避免无法输入空格
        const ae = document.activeElement as HTMLElement | null;
        const tag = (ae?.tagName ?? '').toLowerCase();
        const isEditable =
          tag === 'textarea' ||
          tag === 'input' ||
          Boolean(ae?.isContentEditable) ||
          Boolean(ae?.getAttribute?.('contenteditable'));
        if (isEditable) return;

        e.preventDefault();
        setSpacePressed(false);
      }
    };
    const opts: AddEventListenerOptions = { passive: false };
    window.addEventListener('keydown', onDown, opts);
    window.addEventListener('keyup', onUp, opts);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
    };
  }, []);

  // 画布快捷键兜底（当焦点不在画布上，但存在选中项时也应可操作）
  useEffect(() => {
    const deletingRef = { current: false };
    const onDown = (e: KeyboardEvent) => {
      // 若焦点已经在画布上，则交由画布自身 onKeyDown 处理，避免重复
      const stageEl = stageRef.current;
      const ae = document.activeElement as HTMLElement | null;
      if (stageEl && ae && stageEl.contains(ae)) return;

      // 输入控件内不处理，避免 Delete/Backspace 误删元素
      const tag = (ae?.tagName ?? '').toLowerCase();
      const isEditable =
        tag === 'textarea' ||
        tag === 'input' ||
        Boolean(ae?.isContentEditable) ||
        Boolean(ae?.getAttribute?.('contenteditable'));
      if (isEditable) return;

      const keys = selectedKeysRef.current;
      if (!keys || keys.length === 0) return;

      // Delete / Backspace：删除选中
      if (e.key === 'Delete' || e.key === 'Backspace') {
        if (deletingRef.current) return;
        deletingRef.current = true;
        e.preventDefault();
        void (async () => {
          try {
            await confirmAndDeleteSelectedKeys([...keys]);
          } finally {
            deletingRef.current = false;
          }
        })();
        return;
      }

      // Escape：取消选中，同时清除 pending chips
      if (e.key === 'Escape') {
        e.preventDefault();
        clearSelectionWithChips();
        return;
      }

      // 方向键：微调（Figma-ish）
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
        if (!canEditCanvas()) return;
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1;
        const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
        const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
        const set = new Set(keys);
        setCanvas((prev) => prev.map((it) => (set.has(it.key) ? { ...it, x: (it.x ?? 0) + dx, y: (it.y ?? 0) + dy } : it)));
      }
    };
    // capture：尽量早于其它元素拿到事件，但仍遵守“输入控件不处理”的规则
    const opts = { capture: true } as const;
    window.addEventListener('keydown', onDown, opts);
    return () => window.removeEventListener('keydown', onDown, opts);
  }, [confirmAndDeleteSelectedKeys, focusStage, clearSelectionWithChips, canEditCanvas]);

  const zoomAt = useCallback((clientX: number, clientY: number, nextZoom: number) => {
    cancelViewportAnimation(cameraAnimRef);
    const el = stageRef.current;
    if (!el) {
      setViewport(nextZoom, cameraRef.current, { syncUi: true });
      return;
    }
    const rect = el.getBoundingClientRect();
    const sx = clientX - rect.left;
    const sy = clientY - rect.top;
    const curZ = zoomRef.current;
    const curCam = cameraRef.current;
    const wx = (sx - curCam.x) / curZ;
    const wy = (sy - curCam.y) / curZ;
    // 保持鼠标所在世界点不动：sx = wx*next + camX'
    const nextCamX = sx - wx * nextZoom;
    const nextCamY = sy - wy * nextZoom;
    setViewport(nextZoom, { x: nextCamX, y: nextCamY });
  }, [setViewport]);

  const stageCenterClient = useCallback(() => {
    const el = stageRef.current;
    if (!el) return { x: 0, y: 0 };
    const rect = el.getBoundingClientRect();
    return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
  }, []);

  const stageCenterWorld = useCallback(() => {
    const z = zoomRef.current;
    const cam = cameraRef.current;
    // 关键：stageSize 初始可能为 0（ResizeObserver 尚未触发），这会导致 nearWorld 落在 (0,0) 造成“覆盖/堆叠”假象
    const sw = stageSizeRef.current.w || stageRef.current?.clientWidth || 900;
    const sh = stageSizeRef.current.h || stageRef.current?.clientHeight || 700;
    const cx = (sw / 2 - cam.x) / Math.max(0.0001, z);
    const cy = (sh / 2 - cam.y) / Math.max(0.0001, z);
    return { x: cx, y: cy };
  }, []);

  const findNearestFreeTopLeft = useCallback(
    (
      existing: Array<{ x: number; y: number; w: number; h: number }>,
      desiredW: number,
      desiredH: number,
      nearWorld: { x: number; y: number }
    ) => {
      const intersects = (
        a: { x: number; y: number; w: number; h: number },
        b: { x: number; y: number; w: number; h: number },
        pad = 16
      ) => {
        const ax0 = a.x - pad;
        const ay0 = a.y - pad;
        const ax1 = a.x + a.w + pad;
        const ay1 = a.y + a.h + pad;
        const bx0 = b.x;
        const by0 = b.y;
        const bx1 = b.x + b.w;
        const by1 = b.y + b.h;
        return ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
      };

      const w = Math.max(1, Math.round(desiredW));
      const h = Math.max(1, Math.round(desiredH));
      const step = 48;
      // 自适应搜索半径
      const viewSpan = Math.max(stageSizeRef.current.w || 900, stageSizeRef.current.h || 700);
      const existingMax = existing.length ? Math.max(...existing.map((r) => Math.max(r.w, r.h))) : 0;
      const maxDim = Math.max(viewSpan * 2, existingMax * 2, w * 2, h * 2);
      const maxSteps = Math.max(26, Math.ceil((maxDim + 240) / step));

      // 使用欧氏距离优先的搜索：生成候选位置并按欧氏距离排序
      // 这样可以确保选择真正几何距离最近的空闲位置
      type Candidate = { gx: number; gy: number; dist: number };
      const candidates: Candidate[] = [];
      const seen = new Set<string>();

      // 生成网格候选位置（从中心向外扩展）
      for (let r = 0; r <= maxSteps; r++) {
        for (let gx = -r; gx <= r; gx++) {
          for (let gy = -r; gy <= r; gy++) {
            // 只取当前环上的点（曼哈顿距离 == r 或 首次出现）
            const key = `${gx},${gy}`;
            if (seen.has(key)) continue;
            seen.add(key);
            // 欧氏距离
            const dist = Math.sqrt(gx * gx + gy * gy);
            candidates.push({ gx, gy, dist });
          }
        }
      }

      // 按欧氏距离排序（最近的在前）
      candidates.sort((a, b) => a.dist - b.dist);

      // 依次检查候选位置，返回第一个不重叠的
      for (const c of candidates) {
        const worldCx = nearWorld.x + c.gx * step;
        const worldCy = nearWorld.y + c.gy * step;
        const x = Math.round(worldCx - w / 2);
        const y = Math.round(worldCy - h / 2);
        const cand = { x, y, w, h };
        const hit = existing.some((r) => intersects(r, cand, 18));
        if (!hit) return { x, y };
      }

      // fallback：直接放在中心
      return { x: Math.round(nearWorld.x - w / 2), y: Math.round(nearWorld.y - h / 2) };
    },
    []
  );

  const placeAtPointer = useCallback(
    (e: ReactPointerEvent<HTMLDivElement>) => {
      if (!placing) return false;
      if (!canEditCanvas()) return false;
      stageRef.current?.focus();
      const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const wx = (sx - cameraRef.current.x) / zoomRef.current;
      const wy = (sy - cameraRef.current.y) / zoomRef.current;
      const key = `${placing.kind}_${Date.now()}`;

      if (placing.kind === 'shape') {
        const st = placing.shapeType;
        const w = st === 'circle' ? 180 : 240;
        const h = st === 'circle' ? 180 : 160;
        const next: CanvasImageItem = {
          key,
          kind: 'shape',
          shapeType: st,
          createdAt: Date.now(),
          prompt: CANVAS_SHAPE_LABEL_MAP[st],
          src: '',
          status: 'done',
          x: Math.round(wx - w / 2),
          y: Math.round(wy - h / 2),
          w,
          h,
          fill: 'rgba(255,255,255,0.86)',
          stroke: 'rgba(0,0,0,0.14)',
        };
        setCanvas((prev) => [next, ...prev].slice(0, 120));
        setSelectionWithoutChip([key]); // 形状不需要 chip
        setPlacing(null);
        return true;
      }

      const w = 320;
      const h = 88;
      const next: CanvasImageItem = {
        key,
        kind: 'text',
        createdAt: Date.now(),
        prompt: CANVAS_TEXT_LABEL,
        src: '',
        status: 'done',
        x: Math.round(wx - w / 2),
        y: Math.round(wy - h / 2),
        w,
        h,
        text: CANVAS_TEXT_LABEL,
        fontSize: 26,
        textColor: 'rgba(11,11,15,0.92)',
        fill: 'rgba(255,255,255,0.90)',
        stroke: 'rgba(0,0,0,0.10)',
      };
      setCanvas((prev) => [next, ...prev].slice(0, 120));
      setSelectionWithoutChip([key]); // 文字不需要 chip
      setPlacing(null);
      setTextEdit({ open: true, key, value: next.text || CANVAS_TEXT_LABEL });
      return true;
    },
    [placing, canEditCanvas]
  );

  const animateCameraToWorldCenter = useCallback(
    (worldCx: number, worldCy: number) => {
      if (!stageSize.w || !stageSize.h) return;
      const z = zoomRef.current;
      const from = { ...cameraRef.current };
      const to = {
        x: stageSize.w / 2 - worldCx * z,
        y: stageSize.h / 2 - worldCy * z,
      };
      if (cameraAnimRef.current != null) cancelAnimationFrame(cameraAnimRef.current);
      const start = performance.now();
      const dur = 260;
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / dur);
        const k = easeOutCubic(t);
        const next = { x: from.x + (to.x - from.x) * k, y: from.y + (to.y - from.y) * k };
        setViewport(zoomRef.current, next, { syncUi: t >= 1 });
        if (t < 1) cameraAnimRef.current = requestAnimationFrame(tick);
        else cameraAnimRef.current = null;
      };
      cameraAnimRef.current = requestAnimationFrame(tick);
    },
    [setViewport, stageSize.h, stageSize.w]
  );

  /** 动画移动视角并适配尺寸，使指定矩形区域完整显示在视口中 */
  const animateCameraToFitRect = useCallback(
    (rect: { x: number; y: number; w: number; h: number }, opts?: { maxZoom?: number; rightInset?: number }) => {
      if (!stageSize.w || !stageSize.h) return;
      const pad = 60; // 留边距
      // 右侧被图层面板这类常驻浮层占掉的宽度：可视区要相应收窄，
      // 否则「适配到视口」会把产物摆到面板底下——看着像居中，其实被盖住了。
      const rightInset = Math.max(0, Math.min(opts?.rightInset ?? 0, stageSize.w * 0.5));
      const usableW = Math.max(1, stageSize.w - rightInset);
      const viewW = Math.max(1, usableW - pad * 2);
      const viewH = Math.max(1, stageSize.h - pad * 2);
      const rectW = Math.max(1, rect.w);
      const rectH = Math.max(1, rect.h);
      const maxZ = opts?.maxZoom ?? 1;
      // 计算合适的缩放比例，使矩形能够完整显示
      const targetZoom = clampZoom(Math.min(viewW / rectW, viewH / rectH, maxZ));
      const worldCx = rect.x + rectW / 2;
      const worldCy = rect.y + rectH / 2;
      const fromZoom = zoomRef.current;
      const fromCam = { ...cameraRef.current };
      const toZoom = targetZoom;
      const toCam = {
        x: usableW / 2 - worldCx * toZoom,
        y: stageSize.h / 2 - worldCy * toZoom,
      };
      if (cameraAnimRef.current != null) cancelAnimationFrame(cameraAnimRef.current);
      const start = performance.now();
      const dur = 320; // 稍长一点的动画时间
      const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
      const tick = (now: number) => {
        const t = Math.min(1, (now - start) / dur);
        const k = easeOutCubic(t);
        const nextZoom = fromZoom + (toZoom - fromZoom) * k;
        const nextCam = { x: fromCam.x + (toCam.x - fromCam.x) * k, y: fromCam.y + (toCam.y - fromCam.y) * k };
        setViewport(nextZoom, nextCam, { syncUi: t >= 1 });
        if (t < 1) cameraAnimRef.current = requestAnimationFrame(tick);
        else cameraAnimRef.current = null;
      };
      cameraAnimRef.current = requestAnimationFrame(tick);
    },
    [setViewport, stageSize.h, stageSize.w]
  );

  useEffect(() => {
    animateCameraToFitRectRef.current = animateCameraToFitRect;
  }, [animateCameraToFitRect]);

  const pickNearestGeneratorKey = useCallback(
    (items: CanvasImageItem[], nearWorld: { x: number; y: number }) => {
      const gens = items.filter((x) => (x.kind ?? 'image') === 'generator');
      if (gens.length === 0) return null;
      let best: { k: string; d: number } | null = null;
      for (const g of gens) {
        const cx = (g.x ?? 0) + (g.w ?? 1024) / 2;
        const cy = (g.y ?? 0) + (g.h ?? 1024) / 2;
        const d = Math.hypot(cx - nearWorld.x, cy - nearWorld.y);
        if (!best || d < best.d) best = { k: g.key, d };
      }
      return best?.k ?? null;
    },
    []
  );

  // Mac 触控板捏合缩放（Chrome/Edge 通常体现为 ctrlKey + wheel）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const onWheel = (ev: WheelEvent) => {
      // 空态不缩放
      if (canvas.length === 0) return;
      // pinch / ctrl+wheel：缩放
      if (ev.ctrlKey || ev.metaKey) {
        ev.preventDefault();
        const next = clampZoom(zoomRef.current * zoomFactorFromDeltaY(ev.deltaY));
        zoomAt(ev.clientX, ev.clientY, next);
        return;
      }
      // 双指滑动：平移（trackpad pan）
      ev.preventDefault();
      const cam = cameraRef.current;
      setViewport(zoomRef.current, { x: cam.x - ev.deltaX, y: cam.y - ev.deltaY });
    };

    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel as EventListener);
  }, [canvas.length, setViewport, zoomAt]);

  // 触屏双指捏合缩放 + 双指平移（gesture-unification：pinch = 缩放；配合 stage 的 touch-action:none）
  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;

    const pointers = new Map<number, { x: number; y: number }>();
    let pinch: { baseDist: number; baseZoom: number; wx: number; wy: number } | null = null;

    const midOf = () => {
      const pts = Array.from(pointers.values());
      return { x: (pts[0].x + pts[1].x) / 2, y: (pts[0].y + pts[1].y) / 2 };
    };
    const distOf = () => {
      const pts = Array.from(pointers.values());
      return Math.max(1, Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y));
    };

    const onDown = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (pointers.size !== 2) return;
      // 第二根手指落下即进入捏合：清掉单指已启动的平移/拖拽/框选，手势归捏合接管；
      // 同时置起 pinchActiveRef，让 React 侧 pointerdown 处理器（在本原生监听之后触达）不再武装新交互
      pinchActiveRef.current = true;
      panRef.current.active = false;
      dragItemsRef.current.active = false;
      resizeRef.current.active = false;
      setResizing(false);
      setPanning(false);
      setMarquee((prev) => (prev.active ? { ...prev, active: false, w: 0, h: 0 } : prev));
      const rect = el.getBoundingClientRect();
      const mid = midOf();
      const sx = mid.x - rect.left;
      const sy = mid.y - rect.top;
      const z = zoomRef.current;
      const cam = cameraRef.current;
      pinch = {
        baseDist: distOf(),
        baseZoom: z,
        wx: (sx - cam.x) / z,
        wy: (sy - cam.y) / z,
      };
    };
    const onMove = (e: PointerEvent) => {
      if (e.pointerType !== 'touch' || !pointers.has(e.pointerId)) return;
      pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (!pinch || pointers.size !== 2) return;
      const rect = el.getBoundingClientRect();
      const mid = midOf();
      const sx = mid.x - rect.left;
      const sy = mid.y - rect.top;
      const nextZoom = clampZoom(pinch.baseZoom * (distOf() / pinch.baseDist));
      // 捏合起点的世界坐标始终跟随两指中点：一个手势同时完成缩放与平移
      setViewport(nextZoom, { x: sx - pinch.wx * nextZoom, y: sy - pinch.wy * nextZoom });
      e.preventDefault();
    };
    const onUp = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') return;
      pointers.delete(e.pointerId);
      if (pointers.size < 2) {
        pinch = null;
        pinchActiveRef.current = false;
      }
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    return () => {
      pinchActiveRef.current = false;
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
  }, [canvas.length, setViewport]);

  // 初始化/刷新时：确保 DOM transform 与 state/ref 一致
  useEffect(() => {
    zoomRef.current = zoom;
    cameraRef.current = camera;
    scheduleWorldTransform(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);


  const setActiveValue = (next: string) => {
    if (activeComposerRef.current === 'quick') setQuickInput(next);
    else setInput(next);
  };

  const getActiveTa = () => {
    if (activeComposerRef.current === 'quick') return quickInputRef.current;
    return inputRef.current;
  };

  const focusQuickComposer = () => {
    const ta = quickInputRef.current;
    if (!ta) return;
    requestAnimationFrame(() => {
      ta.focus();
    });
  };

  const replaceMentionAtCursor = (replacement: string) => {
    const ta = getActiveTa();
    if (!ta) return;
    const value = ta.value ?? '';
    const start = mentionAtPos ?? (ta.selectionStart ?? value.length);
    const end = ta.selectionStart ?? value.length;
    const next = value.slice(0, start) + replacement + value.slice(end);
    setActiveValue(next);
    setMentionOpen(false);
    setMentionQuery('');
    setMentionAtPos(null);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + replacement.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const findAtomicTagRangeAt = (s: string, caret: number) => {
    const patterns = [
      /@model\([^)]+\)\s?/g,
      /@vision\([^)]+\)\s?/g,
      /@img\d+\s?/g,
      /\(\s*@size\s*:\s*\d{2,5}\s*[xX×＊*]\s*\d{2,5}\s*\)\s?/g,
    ];
    for (const rx of patterns) {
      let m: RegExpExecArray | null;
      while ((m = rx.exec(s))) {
        const start = m.index;
        const end = start + m[0].length;
        if (caret > start && caret < end) return { start, end };
        if (caret === end) return { start, end };
      }
    }
    return null;
  };

  const applyAtomicDelete = (taArg?: HTMLTextAreaElement | null) => {
    const ta = taArg ?? getActiveTa();
    if (!ta) return false;
    const value = ta.value ?? '';
    const start = ta.selectionStart ?? value.length;
    const end = ta.selectionEnd ?? start;
    if (start !== end) return false;
    const caret = start;
    const range = findAtomicTagRangeAt(value, caret);
    if (!range) return false;
    // backspace 删除时：caret 可能在 token 中或 token 末尾；delete 也同理
    const next = value.slice(0, range.start) + value.slice(range.end);
    setActiveValue(next);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(range.start, range.start);
    });
    return true;
  };

  const makeAsciiArt = (text: string) => {
    const lines = String(text ?? '')
      .replaceAll('\r\n', '\n')
      .split('\n')
      .map((x) => x.replaceAll('\t', '    '));
    const width = Math.min(72, Math.max(12, Math.max(...lines.map((l) => l.length), 0)));
    const padLine = (l: string) => (l.length >= width ? l.slice(0, width) : l + ' '.repeat(width - l.length));
    const top = `┌${'─'.repeat(width)}┐`;
    const bottom = `└${'─'.repeat(width)}┘`;
    const body = lines.map((l) => `│${padLine(l)}│`).join('\n');
    return `${top}\n${body}\n${bottom}`;
  };

  const extractForcedImageModel = (text: string): { forced: Model | null; clean: string } => {
    const s = String(text ?? '');
    const re = /@model\(([^)]+)\)/gi;
    let m: RegExpExecArray | null = null;
    let last: string | null = null;
    while ((m = re.exec(s))) {
      last = String(m[1] ?? '').trim();
    }
    // 同类多次 @model(...)：取最后一个生效；其余从文本中剔除
    const all = Array.from(s.matchAll(re));
    const lastFull = all.length > 0 ? String(all[all.length - 1]?.[0] ?? '') : '';
    const keepLast = lastFull ? s.replace(lastFull, '__KEEP_LAST_MODEL__') : s;
    const clean = keepLast
      .replace(re, '')
      .replace('__KEEP_LAST_MODEL__', lastFull)
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (!last) return { forced: null, clean };
    const key = last.toLowerCase();
    const forced =
      enabledImageModels.find((x) => String(x.name || '').trim().toLowerCase() === key) ??
      enabledImageModels.find((x) => String(x.modelName || '').trim().toLowerCase() === key) ??
      enabledImageModels.find((x) => String(x.name || x.modelName || '').toLowerCase().includes(key)) ??
      null;
    return { forced, clean };
  };

  // RichComposer 自动处理高度，已移除 recomputeTextareaHeight 相关逻辑

  const runFromText = async (
    displayText: string,
    requestText: string,
    imageRefs: CanvasImageItem[],
    seedSelectedKey?: string,
    sizeOverride?: string | null,
    messageText?: string
  ) => {
    if (!canEditCanvas()) return;
    const display = String(displayText ?? '').trim();
    // 直连模式：解析 @model(...) 只用于"强制选模型"，不应当把标记本身发给生图 prompt
    const stripModelMention = (s: string) => String(s ?? '').replace(/@model\([^)]*\)/gi, '').replace(/\s{2,}/g, ' ').trim();

    const forcedPick = extractForcedImageModel(directPrompt ? displayText : requestText);
    const reqText = String(forcedPick.clean ?? '').trim();
    if (!reqText) return;
    let pickedModel = forcedPick.forced ?? effectiveModel;
    if (!pickedModel) {
      const msg = modelsLoading ? '模型加载中' : '当前模型未配置或已停止开放，请重新选择；管理员可在视觉创作的模型设置中配置默认模型。';
      setError(msg);
      pushMsg('Assistant', msg);
      return;
    }

    // ===== 发送前健康预检（非严格模式才检查）=====
    // 原则："picker 能选就代表可用"被 healthStatus 动态打破时，由前端明确询问用户，
    // 避免后端静默切换造成"选 A 给 B"的黑盒体验。严格模式下跳过该预检。
    if (smartModelFallback && !pickedModel.enabled) {
      const suggestion = allImageGenModels.find((x) => x.enabled && x.id !== pickedModel!.id) ?? null;
      const originalLabel = pickedModel.name || pickedModel.modelName || '当前模型';
      const suggestionLabel = suggestion ? (suggestion.name || suggestion.modelName || '') : '';
      const choice = await new Promise<'switch' | 'keep' | 'cancel'>((resolve) => {
        setFallbackPrompt({
          original: { id: pickedModel!.id, label: originalLabel },
          suggestion: suggestion ? { id: suggestion.id, label: suggestionLabel } : null,
          resolve,
        });
      });
      setFallbackPrompt(null);
      if (choice === 'cancel') return;
      if (choice === 'switch' && suggestion) {
        pickedModel = suggestion;
        setModelPrefAuto(false);
        setModelPrefModelId(suggestion.id);
      }
      // 'keep' → 保留原选择继续
    }
    if (!canEditCanvas()) return;

    setError('');
    const seedKey = String(seedSelectedKey ?? '').trim();
    const selectedAtSend = seedKey ? (canvasRef.current.find((x) => x.key === seedKey) ?? null) : null;
    // 主引用图（第一张）用于尺寸推算等
    const primaryRef = imageRefs[0] ?? null;
    const refForUi = (primaryRef ?? selectedAtSend) as CanvasImageItem | null;
    const refSrc = String(refForUi?.src ?? '').trim();
    // 注意：不再使用 [IMAGE src=... name=...] 标记
    // 因为用户输入的 @imgN 引用已由 MessageContentRenderer 渲染为 Chip
    const forcedSize = (() => {
      const s = String(sizeOverride ?? '').trim();
      if (!s) return null;
      const parsed = tryParseWxH(s);
      return parsed ? `${parsed.w}x${parsed.h}` : s;
    })();
    const uiSizeToken = forcedSize ? `(@size:${forcedSize}) ` : '';
    const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
    const uiModelToken = modelPoolName ? `(@model:${modelPoolName}) ` : '';
    // 展示/存储的用户消息绝不回退到 reqText 原文（含【引用图片】文字块 + 文件名，模型层专用）。
    // display 为空时用"@imgN 引用标记 + 清洗后的正文"兜底：引用由渲染层还原为视觉 chip。
    const displayForMsg =
      String(messageText ?? '').trim() ||
      display ||
      [
        imageRefs
          .filter((r) => typeof r.refId === 'number' && r.refId > 0)
          .map((r) => `@img${r.refId}`)
          .join(' '),
        parseVisualMessageDisplay(reqText).text,
      ]
        .filter(Boolean)
        .join(' ')
        .trim();
    const userMsgForBackend = `${uiSizeToken}${uiModelToken}${displayForMsg}`;
    pushMsg('User', userMsgForBackend);

    // ========== 统一图片引用：如果有选中图片但没有 @imgN，也加入 imageRefs ==========
    // 这样后端只需处理 imageRefs，无需区分 initImageAssetSha256
    let unifiedImageRefs = [...imageRefs];
    if (unifiedImageRefs.length === 0 && selectedAtSend) {
      const selSha = selectedAtSend.originalSha256 || selectedAtSend.sha256 || '';
      if (selSha.length === 64) {
        // 将选中的图片作为隐式的 @img1 加入引用列表
        unifiedImageRefs = [{ ...selectedAtSend, refId: 1 } as CanvasImageItem];
      }
    }

    // 收集所有参考图的 sha256（用于重试时恢复）
    const imageRefShas = unifiedImageRefs
      .map((img) => img.originalSha256 || img.sha256 || '')
      .filter((sha) => sha.length === 64);

    let firstPrompt = '';
    // 用户原始提示词（display 层，含 @imgN 标记），用于 UI 展示、GEN_DONE/GEN_ERROR
    // 元数据与「重试」。历史 bug（2026-07-19 用户截图，重试后内容反复变异）：这里
    // 曾优先存模型层 reqText（含【引用图片】文字块）甚至英文澄清稿——重试把它当
    // 新输入回炉，buildRequestText 再叠一层引用块，每重试一次气泡就变异一次。
    // 铁律：display 层与模型层物理分离，进 UI/重试链的只能是 display 文本；
    // reqText 兜底也必须先过 parseVisualMessageDisplay 清洗。
    const displayPrompt =
      stripModelMention(display) ||
      parseVisualMessageDisplay(stripModelMention(reqText)).text;
    if (directPrompt) {
      firstPrompt = stripModelMention(reqText) || stripModelMention(display) || '';
      if (!firstPrompt) {
        const msg = '内容为空';
        pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, imageRefShas }));
        return;
      }
      // 提示词澄清：将用户自由输入改写为明确的英文生图提示词，降低失败率。
      // 澄清稿只进模型层（firstPrompt），不改写 displayPrompt——否则重试后
      // 用户气泡从中文变英文（内容变异的另一形态）。
      try {
        const clarifyRes = await clarifyImageGenPrompt({
          prompt: firstPrompt,
          hasReferenceImage: unifiedImageRefs.length > 0,
        });
        if (clarifyRes.success && clarifyRes.data?.wasModified && clarifyRes.data.clarifiedPrompt) {
          firstPrompt = clarifyRes.data.clarifiedPrompt;
        }
      } catch {
        // 澄清失败不阻断生图流程，静默降级使用原始 prompt
      }
      // 智能模式也需要追加生图意图前缀，与直连模式保持一致
      firstPrompt = `Generate an image based on the following description:\n${firstPrompt}`;
    } else {
      // 直连模式：跳过 AI 处理，仅加生图意图前缀后直接发给生图模型
      firstPrompt = stripModelMention(reqText) || stripModelMention(display) || '';
      if (!firstPrompt) {
        const msg = '内容为空';
        pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, imageRefShas }));
        return;
      }
      firstPrompt = `Generate an image based on the following description:\n${firstPrompt}`;
    }

    const refDim =
      (primaryRef?.naturalW && primaryRef?.naturalH ? { w: primaryRef.naturalW, h: primaryRef.naturalH } : null) ??
      (selectedAtSend?.naturalW && selectedAtSend?.naturalH ? { w: selectedAtSend.naturalW, h: selectedAtSend.naturalH } : null);
    const resolvedSizeForGen = forcedSize ?? computeRequestedSizeByRefRatio(refDim) ?? imageGenSize;

    // 用户要求移除右侧“本次使用模型/直连模式/参考图...”类提示，不再 push 该类 Assistant 消息

    // 画板占位
    if (!canEditCanvas()) return;
    const near = stageCenterWorld();
    const selectedFirstKey = seedKey;
    const selectedIsGenerator = selectedFirstKey
      ? (canvasRef.current.find((x) => x.key === selectedFirstKey)?.kind ?? 'image') === 'generator'
      : false;
    const generatorExistingKey = selectedIsGenerator
      ? selectedFirstKey
      : pickNearestGeneratorKey(canvasRef.current, near);
    const key = generatorExistingKey ?? `gen_${Date.now()}`;
    // 获取参考图（选中图）的位置信息，用于联合适配
    const refItem = primaryRef ?? selectedAtSend;
    const refRect = anchorRectOf(refItem) ?? undefined;
    // 保存参考图信息，用于重试时恢复
    const refImageKey = refItem?.key;
    const refImageSha256 = refItem?.originalSha256 ?? refItem?.sha256;

    updateCanvasForSend((prev) => {
      const existingRects = occupiedRects(prev);
      // 占位尺寸随 requested size（保持比例），避免"永远 1K 方形"的观感
      const parsedSize = tryParseWxH(resolvedSizeForGen);
      const genW = parsedSize?.w ?? 1024;
      const genH = parsedSize?.h ?? 1024;
      // 如果命中生成器区域：把生成结果写回同一个 key（不再新建一张图）
      if (generatorExistingKey) {
        const found = prev.find((x) => x.key === generatorExistingKey) ?? null;
        const gx = found?.x ?? near.x - genW / 2;
        const gy = found?.y ?? near.y - genH / 2;
        const gw = found?.w ?? genW;
        const gh = found?.h ?? genH;
        focusKeyRef.current = { key, cx: gx + gw / 2, cy: gy + gh / 2, w: gw, h: gh, refRect };
        return prev.map((x) =>
          x.key === generatorExistingKey
            ? {
                ...x,
                // 需求：一旦开始生成，生成器立即转换为"普通图片"（running）
                // 这样底部白色快捷输入框会消失，同时仍保持加载动画与可选中行为
                kind: 'image',
                createdAt: Date.now(),
                prompt: displayPrompt,
                status: 'running',
                errorMessage: null,
                // 保持面板位置与尺寸
                w: gw,
                h: gh,
                // 清空旧图，进入加载态（running）
                src: '',
                // 保存参考图信息，用于重试时恢复
                refImageKey,
                refImageSha256,
              }
            : x
        );
      }

      // 否则：新建一张图，**贴着参考图共边落位**（和上传路径同一套规则）。
      //
      // 这里以前直接用最近空位搜索，没有锚点：结果是新图落在「离视口中心最近的那个 48px 格子」，
      // 和参考图的边差几十像素，用户看到的是「紧挨在一起」而不是「左右排排坐」。
      // 对齐车道全占满时才退回最近空位（见 lib/canvasPlacement.ts）。
      const alignedPos = refRect ? findAlignedFreeTopLeft(existingRects, genW, genH, refRect) : null;
      const pos = alignedPos ?? findNearestFreeTopLeft(existingRects, genW, genH, near);
      const placeholder: CanvasImageItem = {
        key,
        kind: 'image',
        createdAt: Date.now(),
        prompt: displayPrompt,
        src: '',
        status: 'running',
        w: genW,
        h: genH,
        x: pos.x,
        y: pos.y,
        // 保存参考图信息，用于重试时恢复
        refImageKey,
        refImageSha256,
      };
      focusKeyRef.current = { key, cx: pos.x + genW / 2, cy: pos.y + genH / 2, w: genW, h: genH, refRect };
      // 重要：新元素要在最上层 => 放到数组末尾（后渲染覆盖先渲染）
      return [...prev, placeholder].slice(-60);
    });
    // 体验：开始生成就把视角移动到占位图位置（避免用户找不到新图）。
    // 但**不选中**它：选中会在等待卡外面再套一圈蓝色选择框，和进度画框贴在一起，
    // 用户原话「这三个边框给用户感觉就挺累的」。而且这个选中是系统替用户做的决定——
    // 他选的是参考图，没说要选这张还没画出来的。镜头已经把它推到眼前，不需要再框一次。
    // 用户自己点一下当然还是能选中。
    requestAnimationFrame(() => {
      const f = focusKeyRef.current;
      if (!f || f.key !== key) return;
      // 新图：只缩小适应或平移，不放大（避免用户每次生成后都要手动缩小视野）
      // maxZoom 限制为当前缩放级别，确保只会缩小或保持不变
      const curZoom = zoomRef.current;
      if (f.w && f.h) {
        const targetRect = { x: f.cx - f.w / 2, y: f.cy - f.h / 2, w: f.w, h: f.h };
        if (f.refRect) {
          // 计算联合边界框
          const minX = Math.min(targetRect.x, f.refRect.x);
          const minY = Math.min(targetRect.y, f.refRect.y);
          const maxX = Math.max(targetRect.x + targetRect.w, f.refRect.x + f.refRect.w);
          const maxY = Math.max(targetRect.y + targetRect.h, f.refRect.y + f.refRect.h);
          animateCameraToFitRect({ x: minX, y: minY, w: maxX - minX, h: maxY - minY }, { maxZoom: curZoom });
        } else {
          animateCameraToFitRect(targetRect, { maxZoom: curZoom });
        }
      } else {
        animateCameraToWorldCenter(f.cx, f.cy);
      }
    });

    try {
      const refForInit = (primaryRef ?? selected) as CanvasImageItem | null;
      const initSrc = (refForInit?.src ?? '').trim();
      const initSha = (refForInit?.sha256 ?? '').trim();
      let initImageBase64: string | undefined;
      let initImageUrl: string | undefined;
      let initImageAssetSha256: string | undefined;

      if (initSrc && initSrc.startsWith('data:')) {
        // 本地粘贴/未持久化：直接传 dataURL
        initImageBase64 = initSrc;
      } else if (initSha && initSha.length === 64) {
        // 已持久化资产：优先传原图 sha256，让服务端直接读文件（避免浏览器 CORS / 省流量 / 水印叠加）
        initImageAssetSha256 = initSha;
      } else if (initSrc) {
        // 若是自托管 file URL：解析 sha 后走 sha 逻辑（仍由服务端读取）
        const m = /\/api\/v1\/admin\/image-master\/assets\/file\/([^/?#]+)/.exec(initSrc);
        const name = (m?.[1] ?? '').trim();
        const sha = (name.split('.')[0] ?? '').trim().toLowerCase();
        if (sha.length === 64) {
          initImageAssetSha256 = sha;
        } else if (/^https?:\/\//i.test(initSrc)) {
          // 外链：直接传 url，让服务端下载转 base64（不会受浏览器 CORS 限制）
          initImageUrl = initSrc;
        }
      }

      // 新策略：将“生图 + 落盘”交给服务端后台任务 runId
      // - 服务端会：生图 -> 落 COS -> 写入 workspace 资产 -> 回填画布元素（key）
      // - 前端关闭页面不影响后台继续；下次打开 workspace 会直接看到结果

      // 若选择了首帧但还未持久化到资产（dataUrl/外链），先上传一次拿到 sha256（服务端 run 只接受 sha）
      // 关键修复：当引用图“看似有 sha”但其实还没落到本 workspace（或仍处于 pending/failed）时，也必须先确保落盘，
      // 否则后端会报“参考图不存在/不可用”，并且封面/保存都会缺失。
      if (refForInit) {
        const needEnsure =
          !initImageAssetSha256 ||
          refForInit.syncStatus !== 'synced' ||
          !refForInit.assetId ||
          !refForInit.sha256;

        if (needEnsure) {
          let data: string | undefined = initImageBase64;
          let sourceUrl: string | undefined = initImageUrl;

          // 若引用的是自托管 file URL（可能来自别的画板/别的 workspace），则从浏览器 fetch 出 blob 再上传进当前 workspace
          if (!data && initSrc.startsWith('/api/visual-agent/image-master/assets/file/')) {
            try {
              const r = await fetch(initSrc);
              if (r.ok) {
                const b = await r.blob();
                const d = await blobToDataUrl(b);
                if (d && d.startsWith('data:')) data = d;
              }
            } catch {
              // ignore
            }
          }

          // 若是 http(s) 但不允许服务端直下（或你希望统一走服务端存储），浏览器也可抓取后走 data
          if (!data && !sourceUrl && /^https?:\/\//i.test(initSrc)) {
            // 先尝试浏览器抓取（同源/可访问时更稳），失败再退回 sourceUrl 让服务端尝试下载
            try {
              const r = await fetch(initSrc);
              if (r.ok) {
                const b = await r.blob();
                const d = await blobToDataUrl(b);
                if (d && d.startsWith('data:')) data = d;
              }
            } catch {
              sourceUrl = initSrc;
            }
          }

          if (data || sourceUrl) {
            const up = await uploadVisualAgentWorkspaceAsset({
              id: workspaceId,
              data,
              sourceUrl,
              prompt: (refForInit?.prompt ?? '').trim() || 'reference',
              width: refForInit?.naturalW,
              height: refForInit?.naturalH,
            });
            if (up.success) {
              initImageAssetSha256 = up.data.asset.sha256;
              const a = up.data.asset;
              const refKey = refForInit?.key;
              if (refKey) {
                setCanvas((prev) =>
                  prev.map((x) =>
                    x.key === refKey
                      ? { ...x, assetId: a.id, sha256: a.sha256, src: a.url || x.src, syncStatus: 'synced', syncError: null }
                      : x
                  )
                );
              }
              // best-effort：刷新封面（尤其当这是该 workspace 第一张图时）
              void (async () => {
                const r2 = await refreshVisualAgentWorkspaceCover({ id: workspaceId, idempotencyKey: `cover_${Date.now()}` });
                if (r2.success) setWorkspace(r2.data.workspace);
              })();
            } else {
              const msg2 = up.error?.message || '参考图持久化失败';
              // 避免继续传入“看似有 sha 但不可用”的引用，导致后端直接报错
              initImageAssetSha256 = undefined;
              const refKey = refForInit?.key;
              if (refKey) {
                setCanvas((prev) =>
                  prev.map((x) => (x.key === refKey ? { ...x, syncStatus: 'failed', syncError: msg2 } : x))
                );
              }
              pushMsg('Assistant', `参考图未能持久化到后端资产：${msg2}`);
            }
          }
        }
      }

      const cur = canvasRef.current.find((x) => x.key === key) ?? null;

      // 关键：在调用后端生成任务前，强制立即保存 canvas（确保占位元素已持久化）
      // 避免用户关闭页面后，后端回填时找不到目标元素
      {
        const built = canvasToPersistedV1(canvasRef.current ?? []);
        const json = JSON.stringify(built.state);
        if (json !== lastSavedJsonRef.current) {
          lastSavedJsonRef.current = json;
          lastSaveAtRef.current = Date.now();
          await saveVisualAgentWorkspaceCanvas({
            id: workspaceId,
            schemaVersion: PERSIST_SCHEMA_VERSION,
            payloadJson: json,
            idempotencyKey: `preGenSave_${key}`,
          });
        }
      }

      // ========== 统一构建 imageRefs（使用 unifiedImageRefs）==========
      // 如果通过选中图片触发且刚上传成功，需要更新 unifiedImageRefs 中的 sha256
      if (initImageAssetSha256 && unifiedImageRefs.length > 0 && !unifiedImageRefs[0].sha256) {
        unifiedImageRefs = unifiedImageRefs.map((img, idx) =>
          idx === 0 ? { ...img, sha256: initImageAssetSha256, originalSha256: initImageAssetSha256 } : img
        );
      }

      // 构建发送给后端的 imageRefs
      // label 使用顺序号（第1张图、第2张图），避免 VLM 描述与用户称呼不一致导致语义混乱
      const imageRefsForBackend = unifiedImageRefs
        .filter((img) => img.sha256 || img.originalSha256) // 只传有 sha256 的图片
        .map((img, idx) => ({
          refId: img.refId ?? (idx + 1),
          assetSha256: img.originalSha256 || img.sha256 || '',
          url: img.originalSrc || img.src || '',
          label: `第${idx + 1}张图`,
        }));

      // 用户给了参考图，但一张都没能带到后端 —— 停在这里，不要发这次生成。
      //
      // 上面那个失败分支把 initImageAssetSha256 清成 undefined 再往下走，于是
      // imageRefsForBackend 被过滤成空数组，`imageRefs: undefined` 交出去，
      // 后端照常跑一次**纯文字**生成：用户要的是「按这张图改」，拿到的是照着
      // 文字重画的另一张图，而且是花了钱的（Codex PR #1476 P1）。
      //
      // 手机端那条上一轮已经改成失败即停，桌面端这条是它的兄弟，当时没一起改——
      // 「修了一个消费方、漏了兄弟」这个形状本轮已经重复出现过好几次。
      //
      // 判据用「参考图是否完整」而不是「是不是从首页交接过来的」：
      // 后者要知道来路，前者直接说的就是要防的那件事，编辑器内选图重绘同样成立。
      if (unifiedImageRefs.length !== imageRefsForBackend.length) {
        const msg = '参考图没能带上来，这次没有生成';
        setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
        pushMsg('Assistant', `${msg}。提示词留着了，重试一次；或者去掉参考图，改成纯文字生成——那是另一件事，得你自己定。`);
        triggerDefectFlash();
        return;
      }

      const runRes = await createWorkspaceImageGenRun({
        id: workspaceId,
        input: {
          prompt: firstPrompt,
          targetKey: key,
          x: typeof cur?.x === 'number' ? cur!.x : undefined,
          y: typeof cur?.y === 'number' ? cur!.y : undefined,
          w: typeof cur?.w === 'number' ? cur!.w : undefined,
          h: typeof cur?.h === 'number' ? cur!.h : undefined,
          ...(pickedModel!.id.startsWith('pool_')
            ? { platformId: pickedModel!.platformId, modelId: pickedModel!.modelName }
            : { configModelId: pickedModel!.id }),
          size: resolvedSizeForGen,
          responseFormat: 'url',
          // 统一使用 imageRefs（后端兼容层会处理 initImageAssetSha256）
          imageRefs: imageRefsForBackend.length > 0 ? imageRefsForBackend : undefined,
          expectedImageRefCount: unifiedImageRefs.length,
          userMessageContent: userMsgForBackend,
        },
        idempotencyKey: `imRun_${workspaceId}_${key}`,
      });
      if (!runRes.success) {
        const msg = runRes.error?.message || '生成失败';
        setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
        pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, imageRefShas }));
        triggerDefectFlash();
        return;
      }

      const runId = String(runRes.data?.runId ?? '').trim();
      if (!runId) {
        const msg = '未返回 runId';
        setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
        pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, imageRefShas }));
        triggerDefectFlash();
        return;
      }

      // 保存 runId 到画布元素，用于刷新页面后同步状态
      setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, runId } : x)));
      // 立即落盘含 runId 的画布（不等 debounce），三条生图路径统一复用
      persistRunIdImmediately(key, runId);

      // 可选：订阅进度并实时替换（关闭页面也没关系，服务端会最终回填）
      const ac = new AbortController();
      streamImageGenRunWithRetry({
        runId,
        maxAttempts: 20,
        signal: ac.signal,
        onEvent: (evt) => {
          const data = String(evt.data ?? '').trim();
          if (!data) return;
          let obj: unknown = null;
          try {
            obj = JSON.parse(data) as unknown;
          } catch {
            return;
          }
          const o = obj as ImageGenRunStreamPayload;
          const t = String(o.type ?? '');
          if (t === 'imageDone') {
            const assetRaw = o.asset ?? null;
            const asset = assetRaw
              ? {
                  id: String(assetRaw.id ?? ''),
                  sha256: String(assetRaw.sha256 ?? ''),
                  url: String(assetRaw.url ?? ''),
                  originalUrl: String(assetRaw.originalUrl ?? ''),
                  originalSha256: String(assetRaw.originalSha256 ?? ''),
                }
              : null;
            const u = String(asset?.url ?? o.url ?? '');
            // 原图信息：优先用 asset（后端持久化的），否则用 SSE 顶层字段
            const originalU = String(asset?.originalUrl || o.originalUrl || u || '');
            const originalSha = String(asset?.originalSha256 || o.originalSha256 || asset?.sha256 || '');
            if (!u) {
              // imageDone 但 URL 为空 — 视为失败，避免幽灵状态（既不成功也不失败）
              const emptyMsg = '生成完成但图片数据为空，请重试';
              setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: emptyMsg } : x)));
              const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
              pushMsg('Assistant', buildGenErrorContent({ msg: emptyMsg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, runId, modelPool: modelPoolName, imageRefShas }));
              triggerDefectFlash();
              return;
            }
            setCanvas((prev) =>
              prev.map((x) =>
                x.key === key
                  ? {
                      ...x,
                      kind: 'image',
                      status: 'done',
                      src: u,
                      originalSrc: originalU,
                      assetId: (asset?.id || '').trim() || x.assetId,
                      sha256: (asset?.sha256 || '').trim() || x.sha256,
                      originalSha256: originalSha.trim() || x.originalSha256,
                      requestedSize: String(o.requestedSize ?? '').trim() || x.requestedSize,
                      effectiveSize: String(o.effectiveSize ?? '').trim() || x.effectiveSize,
                      sizeAdjusted: o.sizeAdjusted === true,
                      ratioAdjusted: o.ratioAdjusted === true,
                      syncStatus: 'synced',
                      syncError: null,
                    }
                  : x
              )
            );
            const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
            // 优先用后端 imageDone 事件携带的实际调度结果（actualModel + isAdaptive + 真实尺寸/平台）
            const actualModelFromSse = String(o.modelId ?? '').trim() || undefined;
            const actualPoolFromSse = String(o.modelGroupName ?? '').trim() || undefined;
            const isAdaptiveFromSse = o.isAdaptive === true;
            const effectiveSizeFromSse = String(o.effectiveSize ?? '').trim() || undefined;
            pushMsg('Assistant', buildGenDoneContent({
              src: u,
              refSrc: refSrc || undefined,
              prompt: displayPrompt || undefined,
              runId,
              modelPool: modelPoolName,
              logicalModelPublicId: String(o.logicalModelPublicId ?? '').trim()
                || (pickedModel?.platformId === 'logical-model' ? pickedModel.modelName : undefined),
              actualModel: actualModelFromSse,
              actualModelPool: actualPoolFromSse,
              effectiveSize: effectiveSizeFromSse,
              isAdaptive: isAdaptiveFromSse,
              imageRefShas,
            }));
            // 自动投稿：生图完成后自动提交到作品广场（受开关控制）
            if (asset?.id && autoSubmitEnabledRef.current) {
              autoSubmitImages([asset.id]).catch(() => {});
            }
          } else if (t === 'imageError' || t === 'error') {
            const msg = String(o.errorMessage ?? '生成失败');
            setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
            const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
            pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, runId, modelPool: modelPoolName, imageRefShas }));
            triggerDefectFlash();
          }
        },
      }).then(async () => {
        // SSE 流"结束"≠生成失败：代理 EOF / 重试耗尽都会走到这里，而后端（服务器权威）可能仍在生成。
        // 因此不再盲目标 error，先查后端真实状态：成功→回填图；仍在跑→保留占位交给看门狗/对账；确认失败/查不到→才标 error。
        if ((canvasRef.current.find((x) => x.key === key)?.status) !== 'running') return;
        // 默认按"超时/连接中断"处理；若后端能给出真实失败原因，则覆盖为真实原因（不再一律显示超时）。
        let failMsg = '生成超时或连接中断，请重试';
        try {
          const res = await getImageGenRun({ runId, includeItems: true, includeImages: true });
          if (res.success && res.data?.run) {
            const run = res.data.run;
            if (run.status === 'Completed') {
              const it = res.data.items?.find((i) => i.url);
              if (it?.url) {
                const u = it.url;
                setCanvas((prev) =>
                  prev.map((x) =>
                    x.key === key && x.status === 'running'
                      ? { ...x, status: 'done', kind: 'image', src: u, originalSrc: u, syncStatus: 'synced' as const }
                      : x
                  )
                );
                return;
              }
              failMsg = '生成完成但无图片数据，请重试';
            } else if (run.status === 'ScopedQueued' || run.status === 'Queued' || run.status === 'Running') {
              // 后端仍在跑：保留 running，交给看门狗/对账
              return;
            } else if (run.status === 'Failed' || run.status === 'Cancelled') {
              // surface 真实失败原因，而不是误报"超时"
              const errItem = res.data.items?.find((i) => i.errorMessage);
              failMsg = run.status === 'Cancelled' ? '已取消' : (errItem?.errorMessage || '生成失败');
            }
          }
        } catch {
          // 查询失败：沿用默认超时文案
        }
        setCanvas((prev) => {
          const item = prev.find((x) => x.key === key);
          if (item && item.status === 'running') {
            pushMsg('Assistant', buildGenErrorContent({ msg: failMsg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, runId, modelPool: pickedModel?.name || pickedModel?.modelName || '', imageRefShas }));
            triggerDefectFlash();
          }
          return prev.map((x) =>
            x.key === key && x.status === 'running'
              ? { ...x, status: 'error', errorMessage: failMsg }
              : x
          );
        });
      });
    } catch (e) {
      const msg = e instanceof Error ? e.message : '生成失败';
      setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
      pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt: displayPrompt || undefined, imageRefShas }));
      triggerDefectFlash();
    }
  };

  // ── 快捷操作执行（写入消息列表以便追溯） ──
  const executeQuickAction = useCallback(
    async (prompt: string, sourceItem: CanvasImageItem, sizeOverride?: string, maskBase64?: string, actionLabel?: string) => {
      if (!canEditCanvas()) return;
      if (!prompt.trim()) return;
      const pickedModel = effectiveModel;
      if (!pickedModel) {
        toast.error('暂无可用生图模型');
        return;
      }
      // 记录用户操作到消息面板（包含参考图引用，便于追溯）
      const label = actionLabel || '快捷编辑';
      const refSrc = sourceItem.originalSrc || sourceItem.src || '';
      const refTag = sourceItem.refId ? ` @img${sourceItem.refId}` : '';
      const qaUserMsg = `[${label}]${refTag} ${prompt}`;
      pushMsg('User', qaUserMsg);
      // 标记：后端消息会在上传后用 COS URL 重新构建（qaMsgForBackend）
      let qaMsgForBackend = qaUserMsg;
      // 尺寸自适应：基于源图原始尺寸（支持外部覆盖，如 HD 放大需要升档）
      const refDim =
        sourceItem.naturalW && sourceItem.naturalH
          ? { w: sourceItem.naturalW, h: sourceItem.naturalH }
          : null;
      const resolvedSize = sizeOverride ?? computeRequestedSizeByRefRatio(refDim) ?? imageGenSize;
      const parsedSize = tryParseWxH(resolvedSize);
      const genW = parsedSize?.w ?? 1024;
      const genH = parsedSize?.h ?? 1024;

      // 确保源图有 sha256（若未持久化，先上传）
      let assetSha256 = sourceItem.originalSha256 || sourceItem.sha256 || '';
      if (!assetSha256 || assetSha256.length !== 64) {
        const srcUrl = sourceItem.src || '';
        let data: string | undefined;
        if (srcUrl.startsWith('data:')) {
          data = srcUrl;
        } else if (srcUrl) {
          try {
            const r = await fetch(srcUrl);
            if (r.ok) {
              const b = await r.blob();
              const d = await blobToDataUrl(b);
              if (d?.startsWith('data:')) data = d;
            }
          } catch { /* ignore */ }
        }
        if (data) {
          const up = await uploadVisualAgentWorkspaceAsset({
            id: workspaceId,
            data,
            prompt: sourceItem.prompt || 'reference',
            width: sourceItem.naturalW,
            height: sourceItem.naturalH,
          });
          if (up.success) {
            assetSha256 = up.data.asset.sha256;
            // 用 COS URL 重建后端消息（刷新后不再依赖 canvas refId）
            const cosUrl = up.data.asset.url || '';
            if (cosUrl) {
              const imgTag = maskBase64 ? `[IMG:${cosUrl}|参考图] [蒙版已应用]` : `[IMG:${cosUrl}|参考图]`;
              qaMsgForBackend = `[${label}] ${imgTag} ${prompt}`;
            }
            // 更新源图的 syncStatus
            setCanvas((prev) =>
              prev.map((x) =>
                x.key === sourceItem.key
                  ? { ...x, assetId: up.data.asset.id, sha256: up.data.asset.sha256, syncStatus: 'synced' as const, syncError: null }
                  : x
              )
            );
          } else {
            toast.error('参考图上传失败：' + (up.error?.message || '未知错误'));
            return;
          }
        } else {
          toast.error('无法获取参考图数据');
          return;
        }
      }

      // 画布占位：固定放在源图右侧（间距 24px），与源图顶部对齐
      const key = `qa_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
      const sourceX = sourceItem.x ?? 0;
      const sourceY = sourceItem.y ?? 0;
      const sourceW = sourceItem.w ?? 320;
      const newX = sourceX + sourceW + 24;
      const newY = sourceY;

      setCanvas((prev) => {
        const placeholder: CanvasImageItem = {
          key,
          kind: 'image',
          createdAt: Date.now(),
          prompt: prompt,
          src: '',
          status: 'running',
          w: genW,
          h: genH,
          x: newX,
          y: newY,
          // 编辑的是某个 AI 分层图层时，产物必须继承同一层的归属，
          // 否则它在画布上看得见、Frame 导出 PSD 时却只认原始图层（编辑结果静默丢失）。
          // 不摘除原图层：同 layerIndex 两版并存，由 selectExportableLayers 取最新，
          // 这样生成还在跑或失败时（src 为空）导出会自动回落到原图层。
          ...(sourceItem.layerRole === 'layer' && sourceItem.layerGroupId
            ? {
                // frameId 也要继承：编组身份现在只认 frameId（layerGroupId 的兜底已被去掉，
                // 否则解组后刷新 Frame 会复活）。少带这一个字段，编辑产物就不算 Frame 成员——
                // 画布上看得见，Frame 导出与包围盒却仍按原图层算，编辑结果静默丢失；
                // 而且新记录带着 frameMigrated 落盘，读回时会被当成「用户主动解过组」
                // 而不是「漏了」（Codex PR #1363 P1）。
                frameId: sourceItem.frameId,
                layerGroupId: sourceItem.layerGroupId,
                layerSourceKey: sourceItem.layerSourceKey,
                layerIndex: sourceItem.layerIndex,
                layerRole: 'layer' as const,
              }
            : {}),
        };
        return [...prev, placeholder].slice(-60);
      });
      // 不自动选中：这是系统替用户做的决定，而选中会在等待卡外面再套一圈蓝色选择框，
      // 和进度画框贴在一起（用户原话「这三个边框给用户感觉就挺累的」）。同上，见 4840 附近。

      // 强制保存 canvas（确保占位元素已持久化）
      {
        const built = canvasToPersistedV1(canvasRef.current ?? []);
        const json = JSON.stringify(built.state);
        if (json !== lastSavedJsonRef.current) {
          lastSavedJsonRef.current = json;
          lastSaveAtRef.current = Date.now();
          await saveVisualAgentWorkspaceCanvas({
            id: workspaceId,
            schemaVersion: PERSIST_SCHEMA_VERSION,
            payloadJson: json,
            idempotencyKey: `qaPreSave_${key}`,
          });
        }
      }

      // 调用后端生成
      try {
        const runRes = await createWorkspaceImageGenRun({
          id: workspaceId,
          input: {
            prompt,
            targetKey: key,
            ...(pickedModel.id.startsWith('pool_')
              ? { platformId: pickedModel.platformId, modelId: pickedModel.modelName }
              : { configModelId: pickedModel.id }),
            size: resolvedSize,
            responseFormat: 'url',
            imageRefs: [
              {
                refId: 1,
                assetSha256,
                url: sourceItem.originalSrc || sourceItem.src || '',
                label: '原图',
              },
            ],
            expectedImageRefCount: 1,
            maskBase64: maskBase64 || undefined,
            userMessageContent: qaMsgForBackend,
          },
          idempotencyKey: `qaRun_${workspaceId}_${key}`,
        });
        if (!runRes.success) {
          const msg = runRes.error?.message || '快捷操作失败';
          setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
          pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt }));
          return;
        }
        const runId = String(runRes.data?.runId ?? '').trim();
        if (!runId) {
          setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: '未返回 runId' } : x)));
          pushMsg('Assistant', buildGenErrorContent({ msg: '未返回 runId', refSrc: refSrc || undefined, prompt }));
          return;
        }
        const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
        setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, runId } : x)));
        persistRunIdImmediately(key, runId);

        // 订阅 SSE 流
        const ac = new AbortController();
        void streamImageGenRunWithRetry({
          runId,
          maxAttempts: 20,
          signal: ac.signal,
          onEvent: (evt) => {
            const data = String(evt.data ?? '').trim();
            if (!data) return;
            let obj: unknown = null;
            try { obj = JSON.parse(data); } catch { return; }
            const o = obj as ImageGenRunStreamPayload;
            const t = String(o.type ?? '');
            if (t === 'imageDone') {
              const assetRaw = o.asset ?? null;
              const asset = assetRaw
                ? { id: String(assetRaw.id ?? ''), sha256: String(assetRaw.sha256 ?? ''), url: String(assetRaw.url ?? ''), originalUrl: String(assetRaw.originalUrl ?? ''), originalSha256: String(assetRaw.originalSha256 ?? '') }
                : null;
              const u = String(asset?.url ?? o.url ?? '');
              const originalU = String(asset?.originalUrl || o.originalUrl || u || '');
              const originalSha = String(asset?.originalSha256 || o.originalSha256 || asset?.sha256 || '');
              if (!u) return;
              setCanvas((prev) =>
                prev.map((x) =>
                  x.key === key
                    ? { ...x, kind: 'image', status: 'done', src: u, originalSrc: originalU, assetId: (asset?.id || '').trim() || x.assetId, sha256: (asset?.sha256 || '').trim() || x.sha256, originalSha256: originalSha.trim() || x.originalSha256, requestedSize: String(o.requestedSize ?? '').trim() || x.requestedSize, effectiveSize: String(o.effectiveSize ?? '').trim() || x.effectiveSize, sizeAdjusted: o.sizeAdjusted === true, ratioAdjusted: o.ratioAdjusted === true, syncStatus: 'synced', syncError: null }
                    : x
                )
              );
              pushMsg('Assistant', buildGenDoneContent({
                src: u,
                refSrc: refSrc || undefined,
                prompt,
                runId,
                modelPool: modelPoolName,
                logicalModelPublicId: String(o.logicalModelPublicId ?? '').trim()
                  || (pickedModel?.platformId === 'logical-model' ? pickedModel.modelName : undefined),
                actualModel: String(o.modelId ?? '').trim() || undefined,
                actualModelPool: String(o.modelGroupName ?? '').trim() || undefined,
                effectiveSize: String(o.effectiveSize ?? '').trim() || undefined,
                isAdaptive: o.isAdaptive === true,
              }));
            } else if (t === 'imageError' || t === 'error') {
              const msg = String(o.errorMessage ?? '快捷操作失败');
              setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
              pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt, runId, modelPool: modelPoolName }));
            }
          },
        }).then(async () => {
          // SSE 流结束先查后端真实状态，避免代理 EOF / 重试耗尽时误标 error（后端可能仍在生成）。
          if ((canvasRef.current.find((x) => x.key === key)?.status) !== 'running') return;
          let failMsg = '生成超时或连接中断，请重试';
          try {
            const res = await getImageGenRun({ runId, includeItems: true, includeImages: true });
            if (res.success && res.data?.run) {
              const run = res.data.run;
              if (run.status === 'Completed') {
                const it = res.data.items?.find((i) => i.url);
                if (it?.url) {
                  const u = it.url;
                  setCanvas((prev) =>
                    prev.map((x) =>
                      x.key === key && x.status === 'running'
                        ? { ...x, status: 'done', kind: 'image', src: u, originalSrc: u, syncStatus: 'synced' as const }
                        : x
                    )
                  );
                  return;
                }
                failMsg = '生成完成但无图片数据，请重试';
              } else if (run.status === 'ScopedQueued' || run.status === 'Queued' || run.status === 'Running') {
                return;
              } else if (run.status === 'Failed' || run.status === 'Cancelled') {
                const errItem = res.data.items?.find((i) => i.errorMessage);
                failMsg = run.status === 'Cancelled' ? '已取消' : (errItem?.errorMessage || '生成失败');
              }
            }
          } catch {
            // 查询失败：沿用默认超时文案
          }
          setCanvas((prev) => {
            const item = prev.find((x) => x.key === key);
            if (item && item.status === 'running') {
              pushMsg('Assistant', buildGenErrorContent({ msg: failMsg, refSrc: refSrc || undefined, prompt, modelPool: modelPoolName }));
            }
            return prev.map((x) =>
              x.key === key && x.status === 'running'
                ? { ...x, status: 'error', errorMessage: failMsg }
                : x
            );
          });
        });
      } catch (e) {
        const msg = e instanceof Error ? e.message : '快捷操作失败';
        setCanvas((prev) => prev.map((x) => (x.key === key ? { ...x, status: 'error', errorMessage: msg } : x)));
        pushMsg('Assistant', buildGenErrorContent({ msg, refSrc: refSrc || undefined, prompt }));
      }
    },
    [effectiveModel, imageGenSize, workspaceId, setSelectionWithoutChip, pushMsg, persistRunIdImmediately, canEditCanvas],
  );

  /** 快捷操作栏：点击内置/DIY 操作 */
  const handleQuickAction = useCallback(
    (action: QuickAction) => {
      if (!selected || selected.status !== 'done' || !selected.src) {
        toast.error('请先选中一张已完成的图片');
        return;
      }
      // HD 放大：自动升级尺寸档位（1K→2K, 2K→4K）
      let sizeOverride: string | undefined;
      if (action.id === 'hd-upscale') {
        const refDim =
          selected.naturalW && selected.naturalH
            ? { w: selected.naturalW, h: selected.naturalH }
            : null;
        const currentSize = computeRequestedSizeByRefRatio(refDim) ?? imageGenSize;
        const currentTier = detectTierFromSize(currentSize);
        if (currentTier) {
          // 找到当前比例
          const matchedAspect = ASPECT_OPTIONS.find((opt) => {
            const s = currentTier === '1k' ? opt.size1k : currentTier === '2k' ? opt.size2k : opt.size4k;
            return s.toLowerCase() === currentSize.toLowerCase();
          });
          if (matchedAspect) {
            const nextTier = currentTier === '1k' ? '2k' : currentTier === '2k' ? '4k' : '4k';
            sizeOverride = getSizeForTier(matchedAspect.id, nextTier);
          }
        }
      }
      void executeQuickAction(action.prompt, selected, sizeOverride, undefined, action.name);
    },
    [selected, executeQuickAction, imageGenSize],
  );

  /** 快捷编辑：用户在输入框描述编辑内容 */
  const handleQuickEditSubmit = useCallback(
    (text: string) => {
      if (!selected || selected.status !== 'done' || !selected.src) {
        toast.error('请先选中一张已完成的图片');
        return;
      }
      setQuickEditRunning(true);
      void executeQuickAction(text, selected, undefined, undefined, '快捷编辑').finally(() => setQuickEditRunning(false));
    },
    [selected, executeQuickAction],
  );

  const transfer = initialPromptFromProps ? null : props.transfer;
  const [batchProgress, setBatchProgress] = useState('');
  const pendingUploads = useRef(0);
  const uploadingReference = transfer?.status === 'uploading' || !!batchProgress;
  const initialPromptHandledRef = useRef(false);
  const initialAssetIdRef = useRef<string | null>(null);
  const initialImageSizeRef = useRef<{ w: number; h: number } | null>(null);
  const handedModelIdRef = useRef('');
  const [initialPrompt, setInitialPrompt] = useState<ReturnType<typeof parseInlinePrompt> | null>(null);

  useEffect(() => {
    if (initialPromptFromProps) {
      setInitialPrompt(parseInlinePrompt(initialPromptFromProps));
      return;
    }
    if (!transfer) return;
    const { handoff } = transfer;
    // 首页明确选过的模型优先于异步返回的账号偏好。
    const handedModelId = normalizeVisualModelOptionId(handoff.modelId);
    if (handedModelId) {
      handedModelIdRef.current = handedModelId;
      setModelPrefAuto(false);
      setModelPrefModelId(handedModelId);
    }
    if (transfer.status !== 'ready') return;
    initialAssetIdRef.current = handoff.assetId;
    initialImageSizeRef.current = handoff.imageSize;
    setInitialPrompt(handoff.prompt);
  }, [transfer, initialPromptFromProps]);

  useEffect(() => {
    if (transfer?.status !== 'failed' || !workspaceReady || initialPromptHandledRef.current) return;
    const frame = requestAnimationFrame(() => {
      if (!canEditCanvas()) return;
      initialPromptHandledRef.current = true;
      transfer?.consume();
      toast.error('参考图没能带进来，这次没有发送', '请重新选择参考图后再试。');
      richComposerRef.current?.focus();
      richComposerRef.current?.insertText(transfer.handoff.prompt.text);
      if (transfer.handoff.prompt.size) setComposerSize(transfer.handoff.prompt.size);
    });
    return () => cancelAnimationFrame(frame);
  }, [transfer, workspaceReady, canEditCanvas]);

  // 首页带入处理（入口3）
  useEffect(() => {
    if (!initialPrompt?.text) return;
    if (initialPromptHandledRef.current) return;
    if (!workspace) return;
    if (modelsLoading || uploadingReference || !canEditCanvas()) return;

    // 正常上传由进度更新取消本帧，队列清空后重试。刚拖入还没渲染进度时也不能抢跑。
    let frame = requestAnimationFrame(function submitWhenIdle() {
      if (!canEditCanvas() || initialPromptHandledRef.current) return;
      if (pendingUploads.current > 0) {
        frame = requestAnimationFrame(submitWhenIdle);
        return;
      }
      const inline = initialPrompt.inlineImage;
      // 这一拍刚加进画布 / 刚选中的东西。setCanvas 与 setSelectedKeys 都要到下一次渲染
      // 才生效，所以必须原样递给 sendText，否则解析器在旧画布里找不到它。
      let pendingItem: CanvasImageItem | null = null;
      let pendingKey = '';

      // 如果有内联图片，先添加到 canvas
      if (inline?.src) {
        // 图片上传和画板初始化并行。资产列表若已包含它，复用同一张卡。
        const wantAssetId = initialAssetIdRef.current;
        const already = canvasRef.current.find((x) => {
          if ((x.kind ?? 'image') !== 'image') return false;
          if (wantAssetId && x.assetId) return x.assetId === wantAssetId;
          return Boolean(x.src) && x.src === inline.src;
        });

        if (already) {
          // 已经在画布上了：复用它，只补选中与 chip。多出来的那张从来就不该存在。
          const reuseRefId = typeof already.refId === 'number' ? already.refId : nextRefId;
          if (typeof already.refId !== 'number') setNextRefId(reuseRefId + 1);
          setSelectedKeys([already.key]);
          pendingItem = already;
          pendingKey = already.key;
          richComposerRef.current?.clearPending();
          richComposerRef.current?.insertImageChip(
            { key: already.key, refId: reuseRefId, src: already.canvasPreviewUrl || already.src, label: inline.name || `img${reuseRefId}` },
            { preserveFocus: true }
          );
        } else {
        const inlineKey = `inline_${Date.now()}`;
        // 为新图片分配 refId
        const maxExisting = canvasRef.current.reduce((acc, x) => (typeof x.refId === 'number' && x.refId > acc ? x.refId : acc), 0);
        const newRefId = Math.max(nextRefId, maxExisting + 1);
        setNextRefId(newRefId + 1);

        // 首页量好的像素尺寸。缺了这张卡就是「尺寸未知」，落位时只能按兜底档算体积，
        // 新生成的图排出来会偏；有了它，第一帧的体积就是真的。
        const handedSize = initialImageSizeRef.current;
        // 显式落位。不落位的元素坐标是 undefined，到处按 (0,0) 渲染，
        // 更要命的是它当不了对齐锚点（anchorRectOf 要求真有坐标），
        // 于是紧接着生成的那张图只能退回最近空位搜索——用户看到的就是「没排排坐」。
        const inlineW = handedSize?.w ?? FALLBACK_ITEM_SIZE;
        const inlineH = handedSize?.h ?? FALLBACK_ITEM_SIZE;
        const inlinePos = findNearestFreeTopLeft(
          occupiedRects(canvasRef.current),
          inlineW,
          inlineH,
          stageCenterWorld()
        );
        const inlineCanvasItem: CanvasImageItem = {
          key: inlineKey,
          createdAt: Date.now(),
          prompt: inline.name || '参考图',
          src: inline.src,
          canvasPreviewUrl: transfer?.asset?.canvasPreviewUrl || undefined,
          status: 'done',
          kind: 'image',
          refId: newRefId,
          x: inlinePos.x,
          y: inlinePos.y,
          w: inlineW,
          h: inlineH,
          ...(handedSize ? { naturalW: handedSize.w, naturalH: handedSize.h } : {}),
          // 旧交接包中的 data URL 仍由生成前的落盘逻辑处理。
          ...(initialAssetIdRef.current
            ? { assetId: initialAssetIdRef.current, sha256: transfer?.asset?.sha256, syncStatus: 'synced' as const }
            : { syncStatus: 'pending' as const }),
        };
        updateCanvasForSend((prev) => [...prev, inlineCanvasItem]);
        // 手动同步选中和 chip（因为 setCanvas 是异步的）
        setSelectedKeys([inlineKey]);
        pendingItem = inlineCanvasItem;
        pendingKey = inlineKey;
        richComposerRef.current?.clearPending();
        richComposerRef.current?.insertImageChip(
          { key: inlineKey, refId: newRefId, src: transfer?.asset?.canvasPreviewUrl || inline.src, label: inline.name || `img${newRefId}` },
          { preserveFocus: true }
        );
        }
      }

      // 通过统一守门员发送。
      //
      // **必须把刚加的那张图直接递进去**：上面的 setCanvas / setSelectedKeys 是异步的，
      // sendText 闭包读到的 canvas 与 selectedKeys 都还是旧的，解析器在旧画布里找不到
      // 这张图，第一次生成就会静默变成纯文字——用户在首页传的照片被整个忽略。
      // 旧代码能侥幸工作是因为当时首页会先上传，图经由资产列表重建先进了画布；
      // 现在跳转不再等上传，这条侥幸没了。
      void sendText(initialPrompt.text, {
        sizeOverride: initialPrompt.size,
        inlineImage: inline,
        extraCanvas: pendingItem ? [pendingItem] : undefined,
        selectedKeysOverride: pendingKey ? [pendingKey] : undefined,
      }).then(accepted => {
        if (!accepted) {
          setInitialPrompt(null);
          richComposerRef.current?.focus();
          richComposerRef.current?.insertText(initialPrompt.text);
          if (initialPrompt.size) setComposerSize(initialPrompt.size);
        }
        // 入队或退回草稿都结束本次自动提交，切换编辑器不能绕过引用校验再发一次。
        initialPromptHandledRef.current = true;
        transfer?.consume();
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [initialPrompt, workspace, modelsLoading, uploadingReference, workspaceReady, canEditCanvas, transfer, updateCanvasForSend]);

  const insertAtCursor = (text: string) => {
    const ta = inputRef.current;
    if (!ta) return;
    const value = ta.value ?? '';
    const start = ta.selectionStart ?? value.length;
    const end = ta.selectionEnd ?? value.length;
    const next = value.slice(0, start) + text + value.slice(end);
    setInput(next);
    requestAnimationFrame(() => {
      ta.focus();
      const pos = start + text.length;
      ta.setSelectionRange(pos, pos);
    });
  };

  const drainGenQueue = () => {
    while (runningCountRef.current < MAX_GEN_CONCURRENCY && pendingJobsRef.current.length > 0) {
      const job = pendingJobsRef.current.shift()!;
      setPendingCount(pendingJobsRef.current.length);
      runningCountRef.current += 1;
      setRunningCount(runningCountRef.current);
      setBusy(runningCountRef.current > 0);

      void (async () => {
        try {
          await runFromText(job.displayText, job.requestText, job.imageRefs, job.seedSelectedKey, job.sizeOverride, job.messageText);
        } finally {
          runningCountRef.current = Math.max(0, runningCountRef.current - 1);
          setRunningCount(runningCountRef.current);
          setBusy(runningCountRef.current > 0);
          setPendingCount(pendingJobsRef.current.length);
          drainGenQueue();
        }
      })();
    }
  };

  /**
   * 统一发送函数（三入口守门员）
   * @param rawText 原始文本
   * @param opts.chipRefs 来自 RichComposer 的 chip 引用
   * @param opts.inlineImage 首页带入的内联图片
   */
  const sendText = async (rawText: string, opts?: {
    sizeOverride?: string | null;
    chipRefs?: ChipRef[];
    inlineImage?: { src: string; name?: string };
    /**
     * 刚加进画布、但 setCanvas 还没刷出来的元素。
     *
     * setCanvas / setSelectedKeys 是异步的，同一个 tick 里紧接着调 sendText，
     * 这个闭包读到的 `canvas` 和 `selectedKeys` 都还是旧的——首页带图进来那条路
     * 正是这样：图刚 setCanvas 进去就发送，解析器在旧画布里找不到它，
     * 于是**第一次生成完全没有参考图，静默退化成纯文字**（Codex PR #1476 P1）。
     *
     * canvasRef / selectedKeysRef 也救不了：它们是在 useEffect 里同步的，同一个 tick 同样是旧值。
     * 所以只能由调用方把「刚加的这一个」直接递进来，不依赖任何刷新时机。
     */
    extraCanvas?: CanvasImageItem[];
    /** 同上：刚设置、还没刷出来的选中键。 */
    selectedKeysOverride?: string[];
  }) => {
    if (!canEditCanvas() || uploadingReference || pendingUploads.current > 0) return;
    const raw = String(rawText ?? '').trim();
    if (!raw) return;
    const now = Date.now();
    const last = sendGuardRef.current;
    if (last && last.text === raw && now - last.at < 500) return;
    sendGuardRef.current = { text: raw, at: now };
    const sized = extractSizeToken(raw);
    const cleanDisplay = String(sized.cleanText ?? '').trim();
    if (!cleanDisplay) return;

    // 解析用的画布 = 已刷出来的 state + 调用方递进来的「刚加的、还没刷」。
    // 后者去重放在前面之后，key 相同时以 extraCanvas 为准。
    const sendCanvas: CanvasImageItem[] = mergeSendCanvas(canvas, opts?.extraCanvas);
    const sendSelectedKeys = opts?.selectedKeysOverride ?? selectedKeys;

    // 使用统一解析器
    const contractCanvas: ContractCanvasItem[] = sendCanvas
      .filter((it) => (it.kind ?? 'image') === 'image' && it.src)
      .map((it) => ({
        key: it.key,
        refId: it.refId ?? 0,
        src: it.src!,
        label: it.prompt || '',
      }));

    const resolveResult = resolveImageRefs({
      rawText: cleanDisplay,
      chipRefs: opts?.chipRefs ?? [],
      selectedKeys: sendSelectedKeys,
      inlineImage: opts?.inlineImage,
      canvas: contractCanvas,
    });
    if (!resolveResult.ok) {
      toast.error('这次没有生成', resolveResult.errors.join(' '));
      return false;
    }

    // 使用新的 buildRequestText
    const { requestText } = buildRequestText(
      resolveResult.cleanText,
      resolveResult.refs
    );

    // 转换所有 refs 为 CanvasImageItem（用于 UI 显示和生成）
    // 回查也必须走同一份合并后的画布：解析出了 ref 却在这里找不到实体，
    // imageRefs 依旧是空的——半截修复比不修更难查。
    const imageRefs: CanvasImageItem[] = resolveResult.refs
      .map((ref) => sendCanvas.find((c) => c.key === ref.canvasKey))
      .filter((c): c is CanvasImageItem => !!c);

    if (opts?.inlineImage && !imageRefs.length) {
      toast.error('未找到参考图，这次没有发送');
      return false;
    }
    const seedSelectedKey = String(sendSelectedKeys[0] ?? selectedKeysRef.current?.[0] ?? '').trim();
    const sizeOverride = sized.size ?? opts?.sizeOverride ?? composerSize ?? autoSizeForSelectedImage ?? null;
    const job: GenJob = {
      id: `job_${Date.now()}_${Math.random().toString(16).slice(2)}`,
      displayText: resolveResult.cleanText,
      messageText: serializeImageReferenceMessage(resolveResult.cleanText, resolveResult.refs),
      requestText,
      imageRefs,
      seedSelectedKey,
      sizeOverride,
    };
    pendingJobsRef.current.push(job);
    setPendingCount(pendingJobsRef.current.length);
    drainGenQueue();

    // 首次发送时，自动生成工作区标题
    if (!titleGenTriggeredRef.current && workspaceId) {
      const ws = workspaceRef.current;
      if (!ws || ws.title === '未命名' || !ws.title) {
        titleGenTriggeredRef.current = true;
        generateVisualAgentWorkspaceTitle(workspaceId, cleanDisplay).then((res) => {
          if (res.success && res.data?.title) {
            setWorkspace((prev) => prev ? { ...prev, title: res.data.title } : prev);
          }
        }).catch(() => { /* ignore */ });
      }
    }
    return true;
  };

  // ── Keep retryRef in sync with latest sendText + canvas ──────────
  retryRef.current = (prompt, imageRefShas, canvasSnapshot) => {
    if (!prompt) return;
    const shas = imageRefShas || [];
    if (shas.length === 0) {
      void sendText(prompt);
      return;
    }
    const refIdMatches = [...prompt.matchAll(/@img(\d+)/gi)];
    const originalRefIds = refIdMatches.map((m) => parseInt(m[1], 10));
    const foundItems = shas
      .map((sha) => canvasSnapshot.find((c) => c.sha256 === sha || c.originalSha256 === sha))
      .filter((c): c is NonNullable<typeof c> => !!c && !!c.src);
    if (foundItems.length === shas.length) {
      const chipRefs = foundItems.map((c, idx) => ({
        refId: originalRefIds[idx] ?? c.refId ?? (idx + 1),
        canvasKey: c.key,
      }));
      void sendText(prompt, { chipRefs });
    } else {
      toast.error('参考图已失效，这次没有生成', '请重新选择原参考图后再试。');
    }
  };

  // ====== 两阶段选择：画布点击 → 预选（灰色 chip） → 点击输入框确认（蓝色） ======
  // 逻辑已封装在 TwoPhaseRichComposer 组件中

  /**
   * 画布图片预选（两阶段第一步）
   * 点击画布图片 → 使用统一方法同时更新 selectedKeys 和 pending chips
   */
  const handleCanvasImagePreselect = useCallback((it: CanvasImageItem) => {
    const kind = it.kind ?? 'image';
    if (kind !== 'image' || !it.src) {
      return;
    }

    // 确保有 refId
    ensureRefIdForKey(it.key);

    // 使用统一方法同时更新四个球和 chip
    updateSelectionWithChips([it.key], 'replace');
  }, [ensureRefIdForKey, updateSelectionWithChips]);

  // 富文本编辑器发送（入口1）
  // 注意：TwoPhaseRichComposer 的 onSubmit 回调会自动确认 pending chips
  const onSendRich = async () => {
    if (!canEditCanvas()) return;
    const composer = richComposerRef.current;
    if (!composer) return;

    // 获取结构化内容（包含 imageRefs）
    // TwoPhaseRichComposer 已在 onSubmit 中自动调用 confirmPending()
    const { text, imageRefs } = composer.getStructuredContent();
    if (!text.trim()) return;

    // 只有 (@size:...) 而没有实际内容时，不应发送
    const clean = String(extractSizeToken(text).cleanText ?? '').trim();
    if (!clean) return;

    // 引用校验通过后再清空，失效图片的恢复操作需要保留原输入。
    if (!await sendText(text, { chipRefs: imageRefs })) return;
    composer.clear();
    setInput('');
    composerSizeAutoRef.current = true;
    if (selectedSingleImageForComposer) setComposerSize(autoSizeForSelectedImage ?? '1024x1024');

  };

  const onSendQuick = async () => {
    if (!canEditCanvas()) return;
    const raw = quickInput.trim();
    if (!raw) return;
    const clean = String(extractSizeToken(raw).cleanText ?? '').trim();
    if (!clean) return;
    if (!await sendText(raw)) return;
    setQuickInput('');
    composerSizeAutoRef.current = true;
    if (selectedSingleImageForComposer) setComposerSize(autoSizeForSelectedImage ?? '1024x1024');
  };

  const onUploadImages = async (files: File[]) => {
    // 工作区初始画布仍在回放时接收上传，会被稍后返回的服务器快照覆盖：界面提示
    // “已加入”但图片随即消失。入口和处理函数双重门禁，覆盖文件选择、拖放与粘贴路径。
    if (!canEditCanvas()) {
      showUploadToast('画板正在恢复，请稍后再上传图片');
      return;
    }
    const imageFiles = (files ?? []).filter((f) => f && f.type && f.type.startsWith('image/'));
    if (!imageFiles.length) return;
    const run = async () => {
      if (!canEditCanvas()) return;
      // 文件、尺寸读取和原图上传共用一个队列。只保留已落盘的 URL，慢文件不会改变顺序。
      const remaining = Math.max(0, 60 - canvasRef.current.length);
      const batch = imageFiles.slice(0, Math.min(20, remaining));
      const skipped = imageFiles.length - batch.length;
      if (skipped) {
        const reason = remaining < 20 ? '画板空间不足' : '一次最多上传 20 张';
        showUploadToast(`${reason}，有 ${skipped} 张未上传，请分批添加或新建画板`, 'warning');
      }
      const added: CanvasImageItem[] = [];
      const failures: string[] = [];
      for (const [index, file] of batch.entries()) {
        if (!canEditCanvas()) return;
        setBatchProgress(`正在保存原图 ${index + 1} / ${batch.length}`);
        try {
          const prepared = await prepareVisualUpload(file);
          if (!canEditCanvas()) return;
          const asset = requireVisualAsset(await uploadVisualAgentWorkspaceAsset({ id: workspaceId, ...prepared }));
          recordCanvasUpload(workspaceId, asset.id);
          added.push({
            key: `upload_${asset.id}`, assetId: asset.id, sha256: asset.sha256, createdAt: Date.now(),
            prompt: prepared.prompt, src: asset.url, canvasPreviewUrl: asset.canvasPreviewUrl || undefined,
            status: 'done', syncStatus: 'synced', syncError: null,
            w: prepared.width, h: prepared.height, naturalW: prepared.width, naturalH: prepared.height,
          });
        } catch (err) {
          failures.push(`${file.name} · ${err instanceof Error ? err.message : '请重新上传'}`);
        }
      }
      if (!canEditCanvas()) return;
      if (failures.length) {
        toast.error(`${failures.length} 张上传失败`, failures[0]);
        pushMsg('Assistant', `以下图片未添加，请重试。\n${failures.join('\n')}`);
      }
      if (!added.length) return;
      // 首张是否真的贴着选中图落位（不是「有没有选中」——四个方向被占满时会退回最近空位，
      // 那时说「已贴着选中图」就是假话）。收尾文案按这个说，不按选中状态说。
      let placedAlongsideSelection = false;
      {
        const prev = canvasRef.current;
        // 兜底仍是“最近空位”：只在四个方向的对齐车道全被占满时才用（见 lib/canvasPlacement.ts）
        const near = stageCenterWorld();
        const existingRects = occupiedRects(prev);
        const placed: CanvasImageItem[] = [];
        let focus: { key: string; cx: number; cy: number; w?: number; h?: number } | null = null;
        // 锚点：选中的那张图。上传时选中一张，新图就贴着它摆，而不是丢到视口中心附近
        // 找到的第一个空格里——那样每张的边都差几十像素，画布很快就乱了。
        // 只认「已经有坐标和尺寸」的选中项；选了多张或选中的是没落位的对象就没有锚点。
        let anchor: PlacementRect | null = (() => {
          if (selectedKeys.length !== 1) return null;
          return anchorRectOf(prev.find((x) => x.key === selectedKeys[0]));
        })();
        for (const it of added) {
          const w = it.w ?? 1;
          const h = it.h ?? 1;
          const aligned = anchor ? findAlignedFreeTopLeft(existingRects, w, h, anchor) : null;
          if (aligned && placed.length === 0 && selectedKeys.length === 1) placedAlongsideSelection = true;
          const pos = aligned ?? findNearestFreeTopLeft(existingRects, w, h, near);
          const nextIt: CanvasImageItem = { ...it, w, h, x: pos.x, y: pos.y };
          placed.push(nextIt);
          existingRects.push({ x: pos.x, y: pos.y, w, h });
          // 链式：下一张贴着这一张，多张一次上传会排成等距的一行/一列，而不是各找各的空格。
          anchor = { x: pos.x, y: pos.y, w, h };
          focus = { key: it.key, cx: pos.x + w / 2, cy: pos.y + h / 2, w, h };
        }
        // 重要：新元素要在最上层 => 放到数组末尾（后渲染覆盖先渲染）
        const merged = [...prev, ...placed];
        if (focus) focusKeyRef.current = focus;
        canvasRef.current = merged;
        setCanvas(merged);
      }
      // 默认选中最新一张（放在最上层的那张）并同步 chip
      // 注意：setCanvas 是异步的，所以我们直接从 added 数组获取图片信息
      const lastAdded = added[added.length - 1]!;
      const lastAddedKey = lastAdded.key;
      // 为新图片分配 refId（这会更新 canvas，但我们直接使用返回值）
      const maxExisting = canvasRef.current.reduce((acc, x) => (typeof x.refId === 'number' && x.refId > acc ? x.refId : acc), 0);
      const newRefId = Math.max(nextRefId, maxExisting + 1);
      setNextRefId(newRefId + 1);
      // 更新 canvas 中的 refId（使用 canvasRef 避免闭包问题）
      setCanvas((prev) => prev.map((x) => (x.key === lastAddedKey ? { ...x, refId: newRefId } : x)));
      // 同步选中和 chip
      setSelectedKeys([lastAddedKey]);
      richComposerRef.current?.clearPending();
      if ((lastAdded.kind ?? 'image') === 'image' && lastAdded.src) {
        richComposerRef.current?.insertImageChip(
          { key: lastAddedKey, refId: newRefId, src: lastAdded.canvasPreviewUrl || lastAdded.src, label: lastAdded.prompt || `img${newRefId}` },
          { preserveFocus: true }
        );
      }
      requestAnimationFrame(() => {
        const f = focusKeyRef.current;
        if (!f) return;
        // 新图：只缩小适应或平移，不放大
        if (f.w && f.h) {
          animateCameraToFitRect({ x: f.cx - f.w / 2, y: f.cy - f.h / 2, w: f.w, h: f.h }, { maxZoom: zoomRef.current });
        } else {
          animateCameraToWorldCenter(f.cx, f.cy);
        }
      });
      if (placedAlongsideSelection) showUploadToast(`已在选中图旁新增 ${added.length} 张，原图保留`);
      else showUploadToast(`已保存 ${added.length} 张原图`);
      pushMsg('Assistant', visualUploadNotice(added.length, placedAlongsideSelection));
    };

    pendingUploads.current++;
    canvasOpLockRef.current = canvasOpLockRef.current.then(run, run);
    try {
      await canvasOpLockRef.current;
    } finally {
      if (--pendingUploads.current === 0) setBatchProgress('');
    }
  };

  const stageHoverRef = useRef(false);
  const onUploadImagesRef = useRef(onUploadImages);
  useEffect(() => {
    onUploadImagesRef.current = onUploadImages;
  });

  // 画板支持 Ctrl/Cmd+V 粘贴图片（与拖放、选文件同一条路径：一律新增，从不替换）
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData;
      if (!cd) return;

      // 正在编辑输入框时，不劫持粘贴（允许用户在文本框内粘贴文本/图片）
      const ae = document.activeElement as HTMLElement | null;
      const tag = (ae?.tagName ?? '').toLowerCase();
      const isEditable =
        tag === 'textarea' ||
        tag === 'input' ||
        Boolean(ae?.isContentEditable) ||
        Boolean(ae?.getAttribute?.('contenteditable'));
      if (isEditable) return;

      // 只有“在画板上操作”时才接管粘贴：画板 hover 或画板获得焦点
      const stageEl = stageRef.current;
      const isInStage =
        (stageEl && ae && stageEl.contains(ae)) ||
        stageHoverRef.current;
      if (!isInStage) return;

      const items = Array.from(cd.items ?? []);
      const clipboardFiles = items
        .filter((it) => it.kind === 'file' && (it.type || '').startsWith('image/'))
        .map((it) => it.getAsFile())
        .filter((x): x is File => Boolean(x));
      if (clipboardFiles.length === 0) return;

      e.preventDefault();

      const now = Date.now();
      const files = clipboardFiles.map((f, idx) => {
        const type = (f.type || 'image/png').toLowerCase();
        const ext = type.includes('png') ? 'png' : type.includes('jpeg') || type.includes('jpg') ? 'jpg' : type.includes('webp') ? 'webp' : 'png';
        const name = (f.name && f.name.trim()) ? f.name : `clipboard_${now}_${idx}.${ext}`;
        return new File([f], name, { type });
      });

      void onUploadImagesRef.current(files);
    };

    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, []);

  const templates = [
    { id: 'wine', title: 'Wine List', desc: '生成一张高级红酒海报（克制、留白、金色点缀）' },
    { id: 'coffee', title: 'Coffee Shop Branding', desc: '为咖啡店生成品牌视觉方向与主视觉' },
    { id: 'story', title: 'Story Board', desc: '生成短片分镜首帧图（情绪与镜头）' },
  ] as const;

  /** 适配指定内容到视口（Figma 风格）*/
  const fitItemsToViewport = useCallback(
    (items: CanvasImageItem[]) => {
      cancelViewportAnimation(cameraAnimRef);
      if (items.length === 0) {
        // 回到原点附近
        setViewport(DEFAULT_ZOOM, { x: Math.round(stageSize.w / 2), y: Math.round(stageSize.h / 2) }, { syncUi: true });
        return;
      }
      const minX = Math.min(...items.map((it) => it.x ?? 0));
      const minY = Math.min(...items.map((it) => it.y ?? 0));
      const maxX = Math.max(...items.map((it) => (it.x ?? 0) + (it.w ?? 320)));
      const maxY = Math.max(...items.map((it) => (it.y ?? 0) + (it.h ?? 220)));
      const bboxW = Math.max(1, maxX - minX);
      const bboxH = Math.max(1, maxY - minY);
      const pad = 80;
      const viewW = Math.max(1, stageSize.w - pad * 2);
      const viewH = Math.max(1, stageSize.h - pad * 2);
      const nextZoom = clampZoom(Math.min(viewW / bboxW, viewH / bboxH));
      const cx = minX + bboxW / 2;
      const cy = minY + bboxH / 2;
      const camX = stageSize.w / 2 - cx * nextZoom;
      const camY = stageSize.h / 2 - cy * nextZoom;
      setViewport(nextZoom, { x: camX, y: camY }, { syncUi: true });
    },
    [setViewport, stageSize.h, stageSize.w]
  );

  /** 获取所有可见画布元素 */
  const getVisibleCanvasItems = useCallback(() => {
    return canvas.filter(
      (x) =>
        ((x.kind ?? 'image') === 'generator' ||
          (x.kind ?? 'image') === 'shape' ||
          (x.kind ?? 'image') === 'text' ||
          !!x.src ||
          x.status === 'running' ||
          x.status === 'error')
    );
  }, [canvas]);

  /** Shift+1: 适配选中内容（无选中时适配全部） */
  const fitToSelection = useCallback(() => {
    const itemsAll = getVisibleCanvasItems();
    const items = selectedKeys.length > 0 ? itemsAll.filter((x) => selectedKeys.includes(x.key)) : itemsAll;
    fitItemsToViewport(items);
  }, [fitItemsToViewport, getVisibleCanvasItems, selectedKeys]);

  /** Cmd/Ctrl+0: 适配全部内容 */
  const fitToAll = useCallback(() => {
    const items = getVisibleCanvasItems();
    fitItemsToViewport(items);
  }, [fitItemsToViewport, getVisibleCanvasItems]);

  /** Cmd/Ctrl+1: 缩放到 100%（保持当前视口中心不变） */
  const zoomTo100 = useCallback(() => {
    cancelViewportAnimation(cameraAnimRef);
    // 计算当前视口中心对应的世界坐标
    const currentZoom = zoomRef.current;
    const currentCam = cameraRef.current;
    const viewCenterX = stageSize.w / 2;
    const viewCenterY = stageSize.h / 2;
    // 视口中心对应的世界坐标
    const worldCx = (viewCenterX - currentCam.x) / currentZoom;
    const worldCy = (viewCenterY - currentCam.y) / currentZoom;
    // 设置新的 camera 使得相同的世界坐标仍然在视口中心（但 zoom = 1）
    const newCamX = viewCenterX - worldCx * 1;
    const newCamY = viewCenterY - worldCy * 1;
    setViewport(1, { x: newCamX, y: newCamY }, { syncUi: true });
  }, [setViewport, stageSize.h, stageSize.w]);

  /** 自动排列：紧凑网格布局（最大化利用空间） */
  const arrangeGrid = useCallback(() => {
    if (!canEditCanvas()) return;
    const items = canvasRef.current.filter(
      (it) =>
        (it.kind ?? 'image') === 'image' ||
        (it.kind ?? 'image') === 'generator' ||
        (it.kind ?? 'image') === 'shape' ||
        (it.kind ?? 'image') === 'text'
    );
    if (items.length === 0) return;

    // 按创建时间排序（旧→新，左上→右下）
    const sorted = [...items].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));

    const gap = 20; // 间距

    // 使用接近正方形的网格：列数 = ceil(sqrt(n))
    // 例如：4张→2列, 6张→3列, 9张→3列, 12张→4列
    const n = sorted.length;
    const cols = Math.max(1, Math.ceil(Math.sqrt(n)));

    // 计算图片的最大宽度
    const maxW = Math.max(...sorted.map((it) => it.w ?? 320));

    // 可用宽度 = 列数 × (最大宽度 + 间距)，确保每行能放下指定列数的图片
    const availableW = cols * (maxW + gap);

    // 桌面图标式紧凑布局算法：
    // 1. 按行堆叠，每行高度取该行最高元素
    // 2. 从左到右放置，超出宽度则换行
    // 3. 一次性计算所有位置
    type RowItem = { item: typeof sorted[0]; x: number };
    const rows: { items: RowItem[]; maxH: number }[] = [];
    let currentRow: RowItem[] = [];
    let currentRowX = 0;
    let currentRowMaxH = 0;

    for (const it of sorted) {
      const w = it.w ?? 320;
      const h = it.h ?? 220;

      // 检查是否需要换行
      if (currentRow.length > 0 && currentRowX + w > availableW) {
        // 保存当前行
        rows.push({ items: [...currentRow], maxH: currentRowMaxH });
        currentRow = [];
        currentRowX = 0;
        currentRowMaxH = 0;
      }

      // 添加到当前行
      currentRow.push({ item: it, x: currentRowX });
      currentRowX += w + gap;
      currentRowMaxH = Math.max(currentRowMaxH, h);
    }

    // 保存最后一行
    if (currentRow.length > 0) {
      rows.push({ items: currentRow, maxH: currentRowMaxH });
    }

    // 计算总高度和总宽度
    let totalH = 0;
    let maxRowW = 0;
    for (const row of rows) {
      totalH += row.maxH + gap;
      const rowW = row.items.length > 0
        ? row.items[row.items.length - 1].x + (row.items[row.items.length - 1].item.w ?? 320)
        : 0;
      maxRowW = Math.max(maxRowW, rowW);
    }
    totalH -= gap; // 去掉最后一个gap

    // 固定起点：以世界坐标原点为中心，确保每次布局结果一致
    const startX = -maxRowW / 2;
    const startY = -totalH / 2;

    // 分配所有位置（一次性计算）
    const updates: Record<string, { x: number; y: number }> = {};
    let currentY = startY;

    for (const row of rows) {
      for (const { item, x } of row.items) {
        updates[item.key] = { x: startX + x, y: currentY };
      }
      currentY += row.maxH + gap;
    }

    // 更新画布
    setCanvas((prev) => {
      const next = prev.map((it) =>
        updates[it.key] ? { ...it, x: updates[it.key].x, y: updates[it.key].y } : it
      );
      canvasRef.current = next;
      return next;
    });

    // 适配视口 - 直接使用计算好的新位置，避免异步状态问题
    const updatedItems = sorted.map((it) => ({
      ...it,
      x: updates[it.key]?.x ?? it.x,
      y: updates[it.key]?.y ?? it.y,
    }));
    requestAnimationFrame(() => {
      fitItemsToViewport(updatedItems);
    });
  }, [fitItemsToViewport, stageSize.w, stageSize.h, canEditCanvas]);

  // 图层操作回调
  const layerMoveUp = useCallback(() => {
    if (!canEditCanvas()) return;
    if (selectedKeys.length === 0) return;
    setCanvas((prev) => {
      const next = moveUp(prev, selectedKeys);
      canvasRef.current = next;
      return next;
    });
  }, [selectedKeys, canEditCanvas]);

  const layerMoveDown = useCallback(() => {
    if (!canEditCanvas()) return;
    if (selectedKeys.length === 0) return;
    setCanvas((prev) => {
      const next = moveDown(prev, selectedKeys);
      canvasRef.current = next;
      return next;
    });
  }, [selectedKeys, canEditCanvas]);

  const layerBringToFront = useCallback(() => {
    if (!canEditCanvas()) return;
    if (selectedKeys.length === 0) return;
    setCanvas((prev) => {
      const next = bringToFront(prev, selectedKeys);
      canvasRef.current = next;
      return next;
    });
  }, [selectedKeys, canEditCanvas]);

  const layerSendToBack = useCallback(() => {
    if (!canEditCanvas()) return;
    if (selectedKeys.length === 0) return;
    setCanvas((prev) => {
      const next = sendToBack(prev, selectedKeys);
      canvasRef.current = next;
      return next;
    });
  }, [selectedKeys, canEditCanvas]);

  // Figma 风格快捷键（仅在画布区域操作时生效）
  // - Shift+1: 适配全部内容 (Zoom to Fit)
  // - Shift+2: 适配选中内容 (Zoom to Selection)，无选中时等同于 Shift+1
  // - Shift+0: 缩放到 100% (Zoom to 100%)
  // - Cmd/Ctrl+]: 上移一层
  // - Cmd/Ctrl+[: 下移一层
  // - Cmd/Ctrl+Shift+]: 置于顶层
  // - Cmd/Ctrl+Shift+[: 置于底层
  useEffect(() => {
    const onDown = (e: KeyboardEvent) => {
      // 输入控件内不处理，避免抢占用户输入
      const ae = document.activeElement as HTMLElement | null;
      const tag = (ae?.tagName ?? '').toLowerCase();
      const isEditable =
        tag === 'textarea' ||
        tag === 'input' ||
        Boolean(ae?.isContentEditable) ||
        Boolean(ae?.getAttribute?.('contenteditable'));
      if (isEditable) return;

      // 仅当"在画板上操作"时才响应：画板 hover 或画板获得焦点
      const stageEl = stageRef.current;
      const isInStage = (stageEl && ae && stageEl.contains(ae)) || stageHoverRef.current;
      if (!isInStage) return;

      const isMod = e.metaKey || e.ctrlKey;
      const is0 = e.key === '0' || e.code === 'Digit0';
      const is1 = e.key === '1' || e.code === 'Digit1';
      const is2 = e.key === '2' || e.code === 'Digit2';
      const isBracketRight = e.key === ']' || e.code === 'BracketRight';
      const isBracketLeft = e.key === '[' || e.code === 'BracketLeft';
      const isG = e.key === 'g' || e.key === 'G' || e.code === 'KeyG';
      const isA = e.key === 'a' || e.key === 'A' || e.code === 'KeyA';
      const isH = e.key === 'h' || e.key === 'H' || e.code === 'KeyH';
      const isV = e.key === 'v' || e.key === 'V' || e.code === 'KeyV';

      // 工具菜单已经把 H / V 展示给用户，因此这里必须实现同一份快捷键合同。
      // 只在画板获得焦点或鼠标位于画板内时响应，避免抢占页面其它区域。
      if (!isMod && !e.altKey && isH) {
        e.preventDefault();
        setPlacing(null);
        setActiveTool('hand');
        return;
      }

      if (!isMod && !e.altKey && isV) {
        e.preventDefault();
        setPlacing(null);
        setActiveTool('select');
        return;
      }

      // Cmd/Ctrl+A: 全选画布元素（Figma 同款；没有它就没法「选几个一起编组/导出」）
      if (isMod && !e.shiftKey && !e.altKey && isA) {
        e.preventDefault();
        selectAllOnCanvas();
        return;
      }

      // Cmd/Ctrl+Shift+G: 解组（Figma 同款）
      if (isMod && e.shiftKey && !e.altKey && isG) {
        e.preventDefault();
        ungroupSelection();
        return;
      }

      // Cmd/Ctrl+G: 编组
      if (isMod && !e.shiftKey && !e.altKey && isG) {
        e.preventDefault();
        groupSelection();
        return;
      }

      // Cmd/Ctrl+Shift+]: 置于顶层
      if (isMod && e.shiftKey && !e.altKey && isBracketRight) {
        e.preventDefault();
        layerBringToFront();
        return;
      }

      // Cmd/Ctrl+Shift+[: 置于底层
      if (isMod && e.shiftKey && !e.altKey && isBracketLeft) {
        e.preventDefault();
        layerSendToBack();
        return;
      }

      // Cmd/Ctrl+]: 上移一层
      if (isMod && !e.shiftKey && !e.altKey && isBracketRight) {
        e.preventDefault();
        layerMoveUp();
        return;
      }

      // Cmd/Ctrl+[: 下移一层
      if (isMod && !e.shiftKey && !e.altKey && isBracketLeft) {
        e.preventDefault();
        layerMoveDown();
        return;
      }

      // Shift+0: 缩放到 100%
      if (e.shiftKey && !isMod && !e.altKey && is0) {
        e.preventDefault();
        zoomTo100();
        return;
      }

      // Shift+1: 适配全部内容
      if (e.shiftKey && !isMod && !e.altKey && is1) {
        e.preventDefault();
        fitToAll();
        return;
      }

      // Shift+2: 适配选中内容（无选中时适配全部）
      if (e.shiftKey && !isMod && !e.altKey && is2) {
        e.preventDefault();
        fitToSelection();
        return;
      }
    };
    const opts = { capture: true } as const;
    window.addEventListener('keydown', onDown, opts);
    return () => window.removeEventListener('keydown', onDown, opts);
  }, [fitToAll, fitToSelection, zoomTo100, layerMoveUp, layerMoveDown, layerBringToFront, layerSendToBack,
    groupSelection, ungroupSelection, selectAllOnCanvas]);

  const focusKeyRef = useRef<{
    key: string;
    cx: number;
    cy: number;
    w?: number;
    h?: number;
    /** 参考图/选中图的位置，用于联合适配 */
    refRect?: { x: number; y: number; w: number; h: number };
  } | null>(null);

  const selectedGenerator = useMemo(() => {
    const k = selectedKeys[0];
    if (!k) return null;
    const it = canvas.find((x) => x.key === k) ?? null;
    if (!it) return null;
    if ((it.kind ?? 'image') !== 'generator') return null;
    return it;
  }, [canvas, selectedKeys]);

  // 同步 selectedGenerator 到 ref，供 applyWorldTransform 使用（避免 React 状态延迟）
  const selectedGeneratorRef = useRef<typeof selectedGenerator>(null);
  useEffect(() => {
    selectedGeneratorRef.current = selectedGenerator;
  }, [selectedGenerator]);

  return (
    <div ref={containerRef} data-tour-id="visual-editor-root" className="h-full min-h-0 bg-token-nested">
      {uploadToast || uploadingReference ? (
        <div
          className="fixed left-1/2 z-9999 w-max max-w-[calc(100vw-24px)]"
          style={{
            top: 18,
            transform: 'translateX(-50%)',
            pointerEvents: 'none',
          }}
          aria-live="polite"
          aria-atomic="true"
        >
          <div className="surface-popover text-token-primary inline-flex min-h-10 max-w-full items-center gap-2 rounded-2xl px-4 py-2 text-[13px] font-semibold">
            {uploadingReference ? <MapSpinner size={16} /> : <Check size={16} className="shrink-0" />}
            <span className="min-w-0 max-w-[520px] whitespace-normal break-words">{uploadingReference ? batchProgress || '正在上传参考图…' : uploadToast?.text}
              {uploadingReference && uploadToast && <span className="block">{uploadToast.text}</span>}</span>
          </div>
        </div>
      ) : null}
      {/* 单一框架：左右无缝拼接 */}
      <div className="h-full min-h-0 overflow-hidden">
        <div className="h-full min-h-0 flex">
          {/* 左侧：画板 */}
          <div className="flex-1 min-w-0 min-h-0">
        <div className="h-full min-h-0 relative">
          {/* 主画布（无限视口） */}
          <div
            ref={stageRef}
            data-tour-id="visual-editor-canvas"
            aria-busy={booting}
            className="absolute inset-0 overflow-hidden outline-none focus:outline-none focus-visible:outline-none! focus-visible:shadow-none!"
            style={{
              backgroundColor: 'var(--bg-base)',
              backgroundImage: 'radial-gradient(circle, var(--border-subtle) 1px, transparent 1px)',
              backgroundSize: '48px 48px',
              backgroundPosition: '0px 0px',
              cursor: panning ? 'grabbing' : effectiveTool === 'hand' ? 'grab' : 'default',
              userSelect: 'none',
              WebkitUserSelect: 'none',
              // 触屏：阻止浏览器接管单指滚动/双指手势，否则 PointerEvents 拖拽会被 pointercancel 打断
              touchAction: 'none',
            }}
            onContextMenu={(e) => e.preventDefault()}
            tabIndex={0}
            onPointerEnter={() => {
              stageHoverRef.current = true;
            }}
            onPointerDownCapture={(e) => {
              // 捏合进行中：触摸事件全部让位给捏合手势，不再武装平移/框选/拖拽
              if (e.pointerType === 'touch' && pinchActiveRef.current) {
                e.preventDefault();
                e.stopPropagation();
                return;
              }
              // placing 优先
              if (placing) {
                const placed = placeAtPointer(e);
                if (!placed) return;
                e.preventDefault();
                e.stopPropagation();
                return;
              }

              // Space/Hand：在捕获阶段接管拖拽，避免子元素（图片）stopPropagation 导致无法平移
              // 移动端例外：手型工具在图片上时，让事件透传到子元素，实现"点图选图、空白平移"
              if (effectiveTool === 'hand') {
                if (isMobile) {
                  // 移动端：检查是否点在画布元素上（含扩展热区），是则不截获，让 item handler 处理
                  const target = e.target as HTMLElement;
                  if (target.closest('.group\\/citem')) return;
                }
                stageRef.current?.focus();
                panRef.current = {
                  active: true,
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  baseCamX: cameraRef.current.x,
                  baseCamY: cameraRef.current.y,
                };
                setPanning(true);
                (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
                e.preventDefault();
                e.stopPropagation();
              }
            }}
            onMouseDown={() => stageRef.current?.focus()}
            onBlur={() => {
              // 失焦时清掉框选残留
              setMarquee((prev) => (prev.active ? { ...prev, active: false, w: 0, h: 0 } : prev));
              panRef.current.active = false;
              setPanning(false);
              dragItemsRef.current.active = false;
            }}
            onPointerDown={(e) => {
              // 捏合进行中：第二根手指的事件到达这里时原生监听已置起标志，禁止启动框选/平移
              if (e.pointerType === 'touch' && pinchActiveRef.current) {
                e.preventDefault();
                return;
              }
              stageRef.current?.focus();

              // Hand tool / Space + 拖拽：平移（Hand 模式允许在任意元素上拖动）
              if (effectiveTool === 'hand') {
                panRef.current = {
                  active: true,
                  pointerId: e.pointerId,
                  startX: e.clientX,
                  startY: e.clientY,
                  baseCamX: cameraRef.current.x,
                  baseCamY: cameraRef.current.y,
                };
                setPanning(true);
                (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
                e.preventDefault();
                return;
              }

              // 只处理“空白区域”的 pointerdown；点击图片会 stopPropagation
              const isBlank = e.target === e.currentTarget || e.target === worldRef.current;
              if (!isBlank) return;

              // 空白拖拽：框选（Marquee）
              const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
              const sx = e.clientX - rect.left;
              const sy = e.clientY - rect.top;
              setMarquee({ active: true, startX: sx, startY: sy, x: sx, y: sy, w: 0, h: 0, shift: e.shiftKey });
              (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
              e.preventDefault();
            }}
            onPointerCancel={(e) => {
              // pointer 被系统取消时（例如手势/滚动打断），清理所有交互态，避免“长方形框选”残留
              dragItemsRef.current.active = false;
              panRef.current.active = false;
              setPanning(false);
              setMarquee((prev) => (prev.active ? { ...prev, active: false, w: 0, h: 0 } : prev));
              try {
                (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
              } catch {
                // ignore
              }
            }}
            onPointerLeave={(e) => {
              stageHoverRef.current = false;
              // 离开画布也清理 marquee（极端情况下 pointerup 没触发）
              if (!marquee.active) return;
              setMarquee((prev) => ({ ...prev, active: false, w: 0, h: 0 }));
              try {
                (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
              } catch {
                // ignore
              }
            }}
            onPointerMove={(e) => {
              // dragging selected items
              const drag = dragItemsRef.current;
              if (drag.active && drag.pointerId === e.pointerId) {
                if (!canEditCanvas()) return;
                const rawDx = e.clientX - drag.startClientX;
                const rawDy = e.clientY - drag.startClientY;
                // 移动端拖拽死区：触摸需超过 10px 屏幕像素才开始拖拽，防止点选时误触
                if (!drag.confirmed) {
                  const dist = Math.sqrt(rawDx * rawDx + rawDy * rawDy);
                  if (dist < (isMobile ? 10 : 3)) return;
                  drag.confirmed = true;
                }
                const dx = rawDx / zoomRef.current;
                const dy = rawDy / zoomRef.current;
                const set = new Set(drag.keys);
                setCanvas((prev) =>
                  prev.map((it) => {
                    if (!set.has(it.key)) return it;
                    const b = drag.base[it.key] ?? { x: it.x ?? 0, y: it.y ?? 0 };
                    const moved = { ...it, x: b.x + dx, y: b.y + dy };
                    // 原位要跟着一起走。它是「原位叠放 / 平铺展开」互切时的锚点，
                    // 只挪 x/y 不挪原位的话，拖完再切一次摆法整组就弹回拖之前那块地；
                    // 若这个 Frame 是在生成途中被拖走的，先到的图层记的是旧原位、
                    // 后到的记的是新原位，切摆法还会把一组图层撕到两个地方去
                    // （Codex PR #1363 P1）。这正是用户报的「图层回到最初 Frame 位置」
                    // 换一条路径重现——落位那条我已经修了，这条是同一个病的另一半。
                    if (Number.isFinite(b.homeX as number) && Number.isFinite(b.homeY as number)) {
                      moved.layerHomeX = (b.homeX as number) + dx;
                      moved.layerHomeY = (b.homeY as number) + dy;
                    }
                    return moved;
                  })
                );
                e.preventDefault();
                return;
              }
              // pan
              const pan = panRef.current;
              if (pan.active && pan.pointerId === e.pointerId) {
                const dx = e.clientX - pan.startX;
                const dy = e.clientY - pan.startY;
                setViewport(zoomRef.current, { x: pan.baseCamX + dx, y: pan.baseCamY + dy });
                e.preventDefault();
                return;
              }
              // marquee
              if (marquee.active) {
                const rect = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
                const sx = e.clientX - rect.left;
                const sy = e.clientY - rect.top;
                const x = Math.min(marquee.startX, sx);
                const y = Math.min(marquee.startY, sy);
                const w = Math.abs(sx - marquee.startX);
                const h = Math.abs(sy - marquee.startY);
                setMarquee((prev) => ({ ...prev, x, y, w, h }));
                e.preventDefault();
              }
            }}
            onPointerUp={(e) => {
              // end dragging items
              const drag = dragItemsRef.current;
              if (drag.active && drag.pointerId === e.pointerId) {
                dragItemsRef.current.active = false;
                try {
                  (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                e.preventDefault();
                return;
              }
              // end pan
              const pan = panRef.current;
              if (pan.active && pan.pointerId === e.pointerId) {
                panRef.current.active = false;
                setPanning(false);
                try {
                  (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
                } catch {
                  // ignore
                }
                e.preventDefault();
                return;
              }
              // end marquee
              if (!marquee.active) return;
              const box = marquee;
              setMarquee((prev) => ({ ...prev, active: false, w: 0, h: 0 }));

              const isClick = box.w < 6 && box.h < 6;
              if (isClick) {
                // 点击空白：取消选中，同时清除 pending chips
                if (!box.shift) {
                  clearSelectionWithChips();
                }
                return;
              }

              // 框选：转世界坐标并命中图片 bbox
              const x0 = (box.x - cameraRef.current.x) / zoomRef.current;
              const y0 = (box.y - cameraRef.current.y) / zoomRef.current;
              const x1 = (box.x + box.w - cameraRef.current.x) / zoomRef.current;
              const y1 = (box.y + box.h - cameraRef.current.y) / zoomRef.current;
              const minX = Math.min(x0, x1);
              const minY = Math.min(y0, y1);
              const maxX = Math.max(x0, x1);
              const maxY = Math.max(y0, y1);
              const hits = canvas
                .filter(
                  (it) =>
                    ((it.kind ?? 'image') === 'generator' ||
                      (it.kind ?? 'image') === 'shape' ||
                      (it.kind ?? 'image') === 'text' ||
                      !!it.src ||
                      it.status === 'running' ||
                      it.status === 'error')
                )
                .filter((it) => {
                  const ix0 = it.x ?? 0;
                  const iy0 = it.y ?? 0;
                  const ix1 = ix0 + (it.w ?? 320);
                  const iy1 = iy0 + (it.h ?? 220);
                  const inter = ix0 <= maxX && ix1 >= minX && iy0 <= maxY && iy1 >= minY;
                  return inter;
                })
                .map((it) => it.key);

              // 确保所有框选的图片都有 refId
              for (const key of hits) {
                ensureRefIdForKey(key);
              }

              if (!box.shift) {
                // 非 Shift：使用统一方法替换选中
                updateSelectionWithChips(hits, 'replace');
              } else {
                // Shift：使用统一方法追加选中
                updateSelectionWithChips(hits, 'add');
              }

              try {
                (e.currentTarget as HTMLDivElement).releasePointerCapture(e.pointerId);
              } catch {
                // ignore
              }
            }}
            onDragOver={(e) => {
              e.preventDefault();
            }}
            onDrop={(e) => {
              e.preventDefault();
              const fs = Array.from(e.dataTransfer.files ?? []);
              void onUploadImages(fs);
            }}
            onKeyDown={(e) => {
              // 重要：当焦点在输入控件时，不处理画布快捷键（否则 Backspace/Delete 会误触发删图确认）
              const t = e.target as HTMLElement | null;
              const tag = t?.tagName?.toLowerCase();
              if (tag === 'textarea' || tag === 'input' || (t as HTMLElement | null)?.isContentEditable) return;

              // Delete / Backspace：删除选中
              if ((e.key === 'Delete' || e.key === 'Backspace') && selectedKeys.length > 0) {
                // 避免在输入框中删除字符：这里只在画布获得焦点时触发
                e.preventDefault();
                void confirmAndDeleteSelectedKeys([...selectedKeys]);
                return;
              }

              // 方向键微调（Figma-ish）
              if (e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'ArrowUp' || e.key === 'ArrowDown') {
                if (!canEditCanvas()) return;
                if (selectedKeys.length === 0) return;
                e.preventDefault();
                const step = e.shiftKey ? 10 : 1;
                const dx = e.key === 'ArrowLeft' ? -step : e.key === 'ArrowRight' ? step : 0;
                const dy = e.key === 'ArrowUp' ? -step : e.key === 'ArrowDown' ? step : 0;
                const set = new Set(selectedKeys);
                setCanvas((prev) =>
                  prev.map((it) => (set.has(it.key) ? { ...it, x: (it.x ?? 0) + dx, y: (it.y ?? 0) + dy } : it))
                );
                return;
              }

              const isMod = e.metaKey || e.ctrlKey;
              if (!isMod) return;

              // Ctrl/Cmd + C：复制选中图片到剪贴板
              if (e.key === 'c' || e.key === 'C') {
                if (selectedKeys.length === 1) {
                  const it = canvas.find((x) => x.key === selectedKeys[0]);
                  if (it && (it.kind ?? 'image') === 'image' && it.src) {
                    e.preventDefault();
                    void copyImageToClipboard(it.src);
                  }
                }
                return;
              }

              if (e.key === '+' || e.key === '=') {
                e.preventDefault();
                const c = stageCenterClient();
                zoomAt(c.x, c.y, clampZoom(zoomRef.current * 1.07));
              } else if (e.key === '-') {
                e.preventDefault();
                const c = stageCenterClient();
                zoomAt(c.x, c.y, clampZoom(zoomRef.current / 1.07));
              } else if (e.key === '0') {
                e.preventDefault();
                const c = stageCenterClient();
                zoomAt(c.x, c.y, 1);
              }
            }}
          >
            <div
              ref={worldRef}
              className="absolute inset-0"
              style={{ transformOrigin: '0 0' }}
            >
              {canvasInPaintOrder.map((it) => {
                const kind = it.kind ?? 'image';
                // 错误态：仍需要渲染占位框（否则用户不知道尺寸，也无法直接选中/删除）
                if (kind === 'image' && !it.src && it.status !== 'running' && it.status !== 'error') return null;
                const x = it.x ?? 0;
                const y = it.y ?? 0;
                const w = it.w ?? 320;
                const h = it.h ?? 220;
                const active = isSelectedKey(it.key);
                const isPending = isPendingKey(it.key); // 两阶段选择：pending 状态
                const showSelectOverlay = (effectiveTool !== 'hand' || isMobile) && active && (kind === 'image' || kind === 'generator');
                // 单选时显示可交互的四角控制点；多选时也显示但仅作为视觉标识（不可 resize）
                const isSingleSelect = selectedKeys.length === 1;
                const showHandles = showSelectOverlay; // 多选时也显示四角圆点
                const canResize = showSelectOverlay && isSingleSelect; // 仅单选可交互
                const boxW = Math.max(40, Math.round(w));
                const boxH = Math.max(40, Math.round(h));
                const nw = typeof it.naturalW === 'number' ? it.naturalW : 0;
                const nh = typeof it.naturalH === 'number' ? it.naturalH : 0;
                const hasNatural = nw > 0 && nh > 0;
                // 仅在“实际有图且可显示”的情况下，把选中框贴合 object-fit: contain 的图片本体（排除留白区域）
                const fitToImage =
                  (kind === 'image' || kind === 'generator') && it.status === 'done' && Boolean(it.src) && hasNatural;
                const inner = fitToImage ? computeObjectFitContainRect(boxW, boxH, nw, nh) : { x: 0, y: 0, w: boxW, h: boxH };
                const selX = inner.x;
                const selY = inner.y;
                const selW = Math.max(1, inner.w);
                const selH = Math.max(1, inner.h);
                const selRadius = clampRadius(fitToImage ? 14 : 16, selW, selH);
                const handleSize = isMobile ? 20 : 12;
                const handleBase: React.CSSProperties = {
                  width: handleSize,
                  height: handleSize,
                  borderRadius: 999,
                  background: 'rgba(255,255,255,0.92)',
                  border: '2px solid rgba(96,165,250,0.95)',
                  boxShadow: '0 10px 22px rgba(0,0,0,0.28)',
                };
                // 动态计算边框宽度：确保屏幕像素永远 >= 2px（参考四角控制点的缩放策略）
                const invZoom = 1 / Math.max(0.0001, zoom);
                // 基准宽度 * invZoom，确保最小 2px 屏幕像素
                const strokeOuter = Math.max(2, 4 * invZoom);
                const strokeInner = Math.max(2, 2.5 * invZoom);
                return (
                  <div
                    key={it.key}
                    className="absolute rounded-[16px] group/citem"
                    // 结构标记：让端到端冒烟能直接判「哪个分层组、第几层、是不是原图」，
                    // 而不是靠图片尺寸倒猜。倒猜过一次，猜错了整整两轮
                    //（2026-08-11：把「多出一组幽灵图层」误读成「排版没落盘」）。
                    data-canvas-key={it.key}
                    data-frame-id={it.frameId || undefined}
                    data-layer-group={it.layerGroupId || undefined}
                    data-layer-index={typeof it.layerIndex === 'number' ? it.layerIndex : undefined}
                    data-layer-role={it.layerRole || undefined}
                    data-layer-status={it.status || undefined}
                    style={{
                      left: Math.round(x) - (isMobile ? 12 : 0),
                      top: Math.round(y) - (isMobile ? 12 : 0),
                      width: boxW,
                      height: boxH,
                      // 移动端：用 padding 扩大触摸热区（12px），content-box 让内容尺寸不变
                      padding: isMobile ? 12 : 0,
                      boxSizing: 'content-box',
                      // 外层容器仅负责布局/拖拽命中；边框应贴合图片本体，因此容器不画边框
                      border: '1px solid transparent',
                      // 根因：这里的 background/boxShadow 会永远渲染一个"长方形卡片"
                      // 需求：元素本体就是图片本身，不应出现任何额外长方形框 => 直接去掉
                      background: 'transparent',
                      boxShadow: 'none',
                      overflow: 'visible',
                      cursor: panning || (effectiveTool === 'hand' && !isMobile) ? 'inherit' : 'pointer',
                    }}
                    onContextMenu={(e) => {
                      // 阻止默认右键菜单，避免选中整个页面
                      e.preventDefault();
                      e.stopPropagation();
                      // 显示右键菜单（图层操作对所有类型都可用）
                      setImgContextMenu({
                        open: true,
                        x: e.clientX,
                        y: e.clientY,
                        src: it.src || '',
                        prompt: it.prompt || 'image',
                        key: it.key,
                      });
                      // 如果当前元素未被选中，则单选它（便于后续图层操作）
                      if (!selectedKeys.includes(it.key)) {
                        // 根据类型决定是否同步 chip
                        if (kind === 'image' && it.src) {
                          setSelection([it.key]);
                        } else {
                          setSelectionWithoutChip([it.key]);
                        }
                      }
                    }}
                    onMouseDown={(e) => {
                      if (effectiveTool !== 'hand' || isMobile) e.stopPropagation();
                    }}
                    onPointerDown={(e) => {
                      if (!canEditCanvas()) return;
                      // 捏合进行中：不启动元素选择/拖拽（第二根手指落在图片上时让位给捏合）
                      if (e.pointerType === 'touch' && pinchActiveRef.current) {
                        e.stopPropagation();
                        return;
                      }
                      // 桌面端手型工具不处理元素交互；移动端允许（手型 = 空白平移 + 图上选择）
                      if (effectiveTool === 'hand' && !isMobile) return;
                      // 右键点击不启动拖拽，让 contextmenu 事件正常触发
                      if (e.button === 2) return;
                      focusStage();
                      e.stopPropagation();

                      // Cmd/Ctrl + 点击：直接插入就绪的 @imgN 引用（跳过两阶段，不同步 pending chip）
                      // 2026-01-31: 先暂时这样，以后单击+选中，则是选中画面的元素，而非选中
                      /*
                      if (kind === 'image' && (e.metaKey || e.ctrlKey)) {
                        // 只更新四个球，不影响 pending chip（因为这是直接插入确认的引用）
                        const currentKeys = selectedKeysRef.current;
                        if (!currentKeys.includes(it.key)) {
                          setSelectionWithoutChip([...currentKeys, it.key]);
                        }
                        const id = ensureRefIdForKey(it.key);
                        if (id) insertAtCursor(`@img${id} `);
                        focusComposer();
                        // 不启动拖拽
                        return;
                      }
                      */

                      // 确定本次拖拽涉及的选中集合（按 Figma：未选中则先选中）
                      // 将 Ctrl/Cmd 映射为 Shift 功能（多选）
                      const shift = e.shiftKey || e.metaKey || e.ctrlKey;
                      const wasSelected = selectedKeys.includes(it.key);
                      let nextKeys: string[];

                      if (shift) {
                        // Shift+点击：追加选中（不取消已选中的）
                        nextKeys = wasSelected ? selectedKeys : [...selectedKeys, it.key];
                        if (!wasSelected) {
                          // 确保有 refId
                          ensureRefIdForKey(it.key);
                          // 使用统一方法：追加选中并同步 chip
                          updateSelectionWithChips([it.key], 'add');
                        }
                      } else {
                        // 普通点击：替换选中
                        nextKeys = wasSelected ? selectedKeys : [it.key];
                        if (kind === 'image' && it.src) {
                          // 确保有 refId
                          ensureRefIdForKey(it.key);
                          // 使用统一方法：替换选中并同步 chip
                          updateSelectionWithChips([it.key], 'replace');
                        } else {
                          // 非图片：只更新 selectedKeys，不同步 chip
                          setSelectionWithoutChip([it.key]);
                        }
                      }
                      // 开始拖拽（多选整体移动）
                      const base: Record<string, { x: number; y: number; homeX?: number; homeY?: number }> = {};
                      for (const k of nextKeys) {
                        const found = canvas.find((x) => x.key === k);
                        base[k] = {
                          x: found?.x ?? 0,
                          y: found?.y ?? 0,
                          homeX: found?.layerHomeX,
                          homeY: found?.layerHomeY,
                        };
                      }
                      dragItemsRef.current = {
                        active: true,
                        confirmed: false, // 需要超过死区阈值才确认拖拽
                        pointerId: e.pointerId,
                        startClientX: e.clientX,
                        startClientY: e.clientY,
                        keys: nextKeys,
                        base,
                      };
                      (stageRef.current as HTMLDivElement | null)?.setPointerCapture(e.pointerId);
                      e.preventDefault();
                    }}
                    onClick={(e) => {
                      focusStage();
                      e.stopPropagation();
                      if (effectiveTool === 'hand' && !isMobile) {
                        return;
                      }
                      // 注意：由于 onPointerDown 中的 e.preventDefault()，onClick 实际上不会触发
                      // 但为了代码一致性，仍保留这些处理

                      // 生成器区域：仅做选中，不做 @img 引用插入
                      if (kind === 'generator') {
                        if (e.shiftKey) {
                          const currentKeys = selectedKeysRef.current;
                          const set = new Set(currentKeys);
                          if (set.has(it.key)) set.delete(it.key);
                          else set.add(it.key);
                          setSelectionWithoutChip(Array.from(set));
                        } else {
                          setSelectionWithoutChip([it.key]);
                        }
                        focusComposer();
                        return;
                      }
                      // Cmd/Ctrl + 点击：直接插入就绪的 @imgN 引用（跳过两阶段）
                      // 2026-01-31: 先暂时这样，以后单击+选中，则是选中画面的元素，而非选中
                      /*
                      if (kind === 'image' && (e.metaKey || e.ctrlKey)) {
                        const currentKeys = selectedKeysRef.current;
                        if (!currentKeys.includes(it.key)) {
                          setSelectionWithoutChip([...currentKeys, it.key]);
                        }
                        const id = ensureRefIdForKey(it.key);
                        if (id) insertAtCursor(`@img${id} `);
                        focusComposer();
                        return;
                      }
                      */
                      // Shift (或 Ctrl/Cmd) 点击：多选
                      if (e.shiftKey || e.metaKey || e.ctrlKey) {
                        const alreadySelected = selectedKeys.includes(it.key);
                        if (alreadySelected) {
                          removeSelection([it.key]);
                        } else {
                          addSelection([it.key]);
                        }
                        return;
                      }
                      // 普通点击图片：两阶段预选
                      if (kind === 'image' && it.src) {
                        handleCanvasImagePreselect(it);
                        return;
                      }
                      // 其他类型（shape/text 等）：仅选中
                      setSelectionWithoutChip([it.key]);
                    }}
                    title={(it.kind ?? 'image') === 'image' ? cleanDisplayTitle(it.prompt, 300) : it.prompt}
                  >
                    {/* 多选 checkbox（开放世界也保留） */}
                    {/* 已移除：左上角“+选择引用”按钮（用户反馈不需要） */}

                    {kind === 'generator' ? (
                      <div
                        className="w-full h-full rounded-[16px] relative"
                        style={{
                          background: 'rgba(96,165,250,0.16)',
                          border: '1px solid rgba(96,165,250,0.25)',
                          boxShadow: 'none',
                        }}
                      >
                        {it.status === 'done' && it.sizeAdjusted ? (
                          <div
                            className="absolute left-3 top-3 text-[11px] font-extrabold rounded-full px-2.5 h-6 inline-flex items-center"
                            style={{
                              background: 'color-mix(in srgb, var(--semantic-purple-text) 12%, var(--bg-elevated))',
                              border: '1px solid var(--semantic-purple-border)',
                              color: 'var(--semantic-purple-text)',
                            }}
                            title={
                              it.ratioAdjusted
                                ? `比例已微调：${String(it.requestedSize || '')} → ${String(it.effectiveSize || '')}`
                                : `尺寸已替换：${String(it.requestedSize || '')} → ${String(it.effectiveSize || '')}`
                            }
                          >
                            {it.ratioAdjusted ? '比例已微调' : '尺寸已替换'}
                          </div>
                        ) : null}
                        {it.status === 'running' ? (
                          <GenDevelopLoader
                            createdAt={it.createdAt}
                            screenW={w * zoom}
                            screenH={h * zoom}
                            worldW={w}
                            worldH={h}
                            sizeLabel={`${Math.round(w)} × ${Math.round(h)}`}
                            viewportRef={stageRef}
                          />
                        ) : it.status === 'error' ? (
                          <div className="absolute inset-0">
                            {/* 灰色静止花瓣背景 */}
                            <PrdPetalBreathingLoader fill paused grayscale className="absolute inset-0" />
                            {/* 错误提示 */}
                            <div
                              className="absolute inset-0 flex items-end justify-center pb-[8%]"
                              style={{ zIndex: 200 }}
                            >
                              <div className="max-w-[90%] text-center truncate" style={{ color: 'var(--text-primary)', fontSize: '3.5cqw' }} title={it.errorMessage || '生成失败'}>
                                {it.errorMessage || '生成失败'}
                              </div>
                            </div>
                          </div>
                        ) : it.src ? (
                          <div className="absolute inset-0 flex items-center justify-center">
                            <img
                              data-testid="canvas-image"
                              src={it.canvasPreviewUrl || it.src}
                              alt={cleanDisplayTitle(it.prompt, 300) || '画板图片'}
                              className="w-full h-full block"
                              style={{ objectFit: 'contain', borderRadius: 14 }}
                              onError={() => onCanvasImageError(it)}
                              onLoad={(e) => {
                                const img = e.currentTarget;
                                const nw = (it.canvasPreviewUrl && it.naturalW) || img.naturalWidth || 0;
                                const nh = (it.canvasPreviewUrl && it.naturalH) || img.naturalHeight || 0;
                                if (!nw || !nh) return;
                                setCanvas((prev) =>
                                  prev.map((x) => (x.key === it.key ? { ...x, naturalW: nw, naturalH: nh } : x))
                                );
                              }}
                            />
                          </div>
                        ) : (
                          <div className="absolute inset-0 flex items-center justify-center" style={{ color: 'rgba(96,165,250,0.35)' }}>
                            <ImagePlus size={54} />
                          </div>
                        )}
                      </div>
                    ) : it.status === 'running' ? (
                      <div
                        className="w-full h-full rounded-[16px] relative"
                        // 需求：加载中要有“占位框”，告诉用户会在这里生成一张这么大的图。
                        // 这个框现在由 GenDevelopLoader 自己画（描边即进度，按屏幕像素恒定），
                        // 所以这里**不再画 border**——两条边一个在世界坐标一个在屏幕坐标，
                        // 叠在一起低倍下必然错开半像素、看着发毛。底纱也归 loader 管。
                        style={{ background: 'transparent', border: 'none', boxShadow: 'none' }}
                      >
                        {/* 尺寸、阶段、剩余时间原来是三处各自反缩放的标签（左上角徽章 + 底部黑胶囊），
                            和 Frame 头部、图层面板按钮四件东西抢同一张卡，缩放一低必打架
                            （2026-08-11 用户截图：徽章正压在进度条上；PR #1458 打的就是这个补丁）。
                            现在合并成 loader 底边的一行，四个角全部还给卡片——那个冲突不是被修好，
                            是结构上不存在了。 */}
                        <GenDevelopLoader
                          createdAt={it.createdAt}
                          screenW={w * zoom}
                          screenH={h * zoom}
                          worldW={w}
                          worldH={h}
                          sizeLabel={`${Math.round(w)} × ${Math.round(h)}`}
                          mode={it.layerRole === 'layer' ? 'layer' : 'image'}
                          viewportRef={stageRef}
                        />
                      </div>
                    ) : kind === 'shape' ? (
                      <div className="w-full h-full flex items-center justify-center">
                        <div
                          className="w-full h-full"
                          style={{
                            background: it.fill ?? 'rgba(255,255,255,0.86)',
                            border:
                              active
                                ? '2px solid rgba(96,165,250,0.85)'
                                : `1px solid ${it.stroke ?? 'rgba(0,0,0,0.14)'}`,
                            borderRadius: it.shapeType === 'circle' ? 999 : 14,
                            clipPath:
                              it.shapeType === 'triangle'
                                ? 'polygon(50% 12%, 8% 88%, 92% 88%)'
                                : it.shapeType === 'star'
                                  ? 'polygon(50% 8%, 61% 36%, 92% 36%, 67% 55%, 78% 90%, 50% 70%, 22% 90%, 33% 55%, 8% 36%, 39% 36%)'
                                  : undefined,
                            filter: active
                              ? 'drop-shadow(0 0 2px rgba(96,165,250,0.95)) drop-shadow(0 0 14px rgba(96,165,250,0.35))'
                              : 'none',
                          }}
                        />
                      </div>
                    ) : kind === 'text' ? (
                      <div className="w-full h-full flex items-center justify-center">
                        <div
                          className="w-full h-full rounded-[14px] px-3 inline-flex items-center justify-center text-center"
                          style={{
                            background: it.fill ?? 'rgba(255,255,255,0.90)',
                            border:
                              active
                                ? '2px solid rgba(96,165,250,0.85)'
                                : `1px solid ${it.stroke ?? 'rgba(0,0,0,0.10)'}`,
                            color: it.textColor ?? 'rgba(11,11,15,0.92)',
                            fontSize: it.fontSize ?? 26,
                            fontWeight: 800,
                            lineHeight: 1.1,
                            filter: active
                              ? 'drop-shadow(0 0 2px rgba(96,165,250,0.95)) drop-shadow(0 0 14px rgba(96,165,250,0.35))'
                              : 'none',
                          }}
                        >
                          {String(it.text ?? CANVAS_TEXT_LABEL)}
                        </div>
                      </div>
                    ) : (
                      <div className="w-full h-full flex items-center justify-center">
                        {it.status === 'error' ? (
                          <div
                            className="w-full h-full rounded-[16px] relative"
                            style={{
                              background: 'rgba(0,0,0,0.18)',
                              border: active ? '2px solid rgba(250,204,21,0.75)' : '1px solid rgba(255,255,255,0.12)',
                              boxShadow: active ? '0 0 0 1px rgba(0,0,0,0.22) inset, 0 0 18px rgba(250,204,21,0.30)' : 'none',
                              overflow: 'hidden',
                            }}
                          >
                            {/* 灰色静止花瓣背景 */}
                            <PrdPetalBreathingLoader fill paused grayscale className="absolute inset-0" />
                            {/* 错误提示 */}
                            <div
                              className="absolute inset-0 flex items-end justify-center pb-[8%]"
                              style={{ zIndex: 200 }}
                            >
                              <div className="max-w-[90%] text-center truncate" style={{ color: 'var(--text-primary)', fontSize: '3.5cqw' }} title={it.errorMessage || '图片加载失败'}>
                                {it.errorMessage || '图片加载失败'}
                              </div>
                            </div>
                          </div>
                        ) : (
                          <div
                            className={`w-full h-full relative ${it.syncStatus === 'pending' ? 'prd-upload-wave' : ''}`}
                            // 分层产物是 RGBA：直接摆在深色画布上看着就是一张黑图，
                            // 铺棋盘格才看得出「这一层是透明的」。
                            // 用「这一组实际是不是摊开的」判，不用全局偏好——
                            // 全局值会让另一个仍在叠放的组整组铺上不透明棋盘格。
                            style={it.layerRole === 'layer'
                              && ((it.layerGroupId ? spreadLayerGroupIds.has(it.layerGroupId) : false)
                                || bottomStackedLayerKeys.has(it.key))
                              ? { ...CANVAS_CHECKERBOARD, borderRadius: 14 }
                              : undefined}
                          >
                            {it.syncStatus && it.syncStatus !== 'synced' ? (
                              <div
                                className="absolute right-3 top-3 text-[12px] font-extrabold rounded-full px-2.5 h-6 inline-flex items-center pointer-events-none"
                                style={{
                                  background: it.syncStatus === 'failed' ? 'rgba(239,68,68,0.22)' : 'rgba(0,0,0,0.28)',
                                  border: it.syncStatus === 'failed' ? '1px solid rgba(239,68,68,0.35)' : '1px solid rgba(255,255,255,0.10)',
                                  color: it.syncStatus === 'failed' ? 'rgba(255,255,255,0.90)' : 'rgba(255,255,255,0.78)',
                                  transform: 'scale(var(--invZoom))',
                                  transformOrigin: 'right top',
                                }}
                                title={
                                  it.syncStatus === 'failed'
                                    ? `图片未能持久化到后端资产，刷新可能丢失：${String(it.syncError || '未知原因')}`
                                    : '图片正在持久化到后端资产（完成后可跨刷新/跨设备稳定访问）'
                                }
                              >
                                {it.syncStatus === 'failed' ? '未持久化' : '同步中'}
                              </div>
                            ) : null}
                            <img
                              data-testid="canvas-image"
                              src={it.canvasPreviewUrl || it.src}
                              alt={cleanDisplayTitle(it.prompt, 300) || '画板图片'}
                              className="w-full h-full block"
                              style={{
                                objectFit: 'contain',
                                borderRadius: 14,
                                // 图层面板改的显隐/不透明度在画布上也要看得见，
                                // 否则面板和画布是两套真相。
                                //
                                // 隐藏层的**像素必须真的不画**（0 而不是 0.18）：导出的合成 PNG 和
                                // PSD 都把隐藏层完全排除，画布再留 18% 就成了「所见 ≠ 所得」；
                                // 而空层/实色层是默认隐藏的，那 18% 会给「表观和原图一致」的副本
                                // 蒙上一层底色，正好毁掉本功能的核心承诺（Codex PR #1363 P1）。
                                // 「卡片不能凭空消失」的顾虑由外层卡片承担——边框、选中框、
                                // 图层面板那一行都还在，元素照样选得中、拖得动。
                                opacity: it.layerRole === 'layer'
                                  ? (it.layerHidden ? 0 : (typeof it.layerOpacity === 'number' ? it.layerOpacity : 1))
                                  : 1,
                                // 选中态由“蓝色描边+角点”统一表达（避免光晕不明显）
                                filter: 'none',
                              }}
                              onLoad={(e) => {
                                const img = e.currentTarget;
                                const nw = (it.canvasPreviewUrl && it.naturalW) || img.naturalWidth || 0;
                                const nh = (it.canvasPreviewUrl && it.naturalH) || img.naturalHeight || 0;
                                if (!nw || !nh) return;
                                setCanvas((prev) =>
                                  prev.map((x) => {
                                    if (x.key !== it.key) return x;
                                    // 规则：图片的显示尺寸 = natural 像素尺寸（比例关系只由画布 zoom 改变）
                                    if (x.userResized) return { ...x, naturalW: nw, naturalH: nh, status: x.status === 'error' ? 'done' : x.status };
                                    return { ...x, naturalW: nw, naturalH: nh, w: nw, h: nh, status: x.status === 'error' ? 'done' : x.status };
                                  })
                                );
                              }}
                              onError={() => onCanvasImageError(it)}
                            />
                          </div>
                        )}
                      </div>
                    )}

                    {/* 鼠标悬停边框效果（仅未选中 + 非 pending 时显示） */}
                    {!active && !isPending && (kind === 'image' || kind === 'generator') && it.src ? (
                      <div
                        className="absolute rounded-[14px] opacity-0 group-hover/citem:opacity-100 transition-all duration-200 pointer-events-none"
                        style={{
                          left: selX,
                          top: selY,
                          width: selW,
                          height: selH,
                          border: '2px solid rgba(147,197,253,0.55)',
                          boxShadow: '0 0 16px rgba(96,165,250,0.18), inset 0 0 8px rgba(96,165,250,0.06)',
                          zIndex: 30,
                        }}
                      />
                    ) : null}

                    {/* 两阶段选择：pending 状态遮罩（灰色边框 + 对勾标记） */}
                    {isPending && kind === 'image' ? (
                      <div
                        className="absolute rounded-[14px]"
                        style={{
                          left: selX,
                          top: selY,
                          width: selW,
                          height: selH,
                          background: 'rgba(156, 163, 175, 0.25)',
                          border: '2px solid rgba(156, 163, 175, 0.6)',
                          pointerEvents: 'none',
                          zIndex: 35,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Check
                          aria-hidden="true"
                          size={Math.max(20, Math.min(selW, selH) * 0.15)}
                          strokeWidth={3}
                          style={{
                            color: 'white',
                            filter: 'drop-shadow(0 2px 4px rgba(0,0,0,0.5))',
                          }}
                        />
                      </div>
                    ) : null}

                    {/* 选中覆盖层：蓝色描边 + 四角圆点（单选可 resize） */}
                    {showSelectOverlay ? (
                      <div
                        className="absolute"
                        style={{ left: selX, top: selY, width: selW, height: selH, pointerEvents: 'none', zIndex: 40 }}
                      >
                        <svg
                          width="100%"
                          height="100%"
                          viewBox={`0 0 ${selW} ${selH}`}
                          preserveAspectRatio="none"
                          overflow="visible"
                          style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
                        >
                          {/* 外描边：深色更粗，提升在大图/复杂背景下的可见性（动态宽度确保 >= 2px 屏幕像素） */}
                          <rect
                            x="0"
                            y="0"
                            width={selW}
                            height={selH}
                            rx={selRadius}
                            ry={selRadius}
                            fill="none"
                            stroke="rgba(0,0,0,0.45)"
                            strokeWidth={strokeOuter}
                          />
                          <rect
                            x="0"
                            y="0"
                            width={selW}
                            height={selH}
                            rx={selRadius}
                            ry={selRadius}
                            fill="none"
                            stroke="rgba(96,165,250,0.95)"
                            strokeWidth={strokeInner}
                          />
                        </svg>

                        {showHandles ? (
                          <>
                            {/* 四角控制点：单选时可交互 resize，多选时仅作为视觉标识 */}
                            <div
                              role={canResize ? 'button' : undefined}
                              aria-label={canResize ? 'resize-nw' : undefined}
                              style={{
                                position: 'absolute',
                                left: 0,
                                top: 0,
                                pointerEvents: canResize ? 'auto' : 'none',
                                cursor: canResize ? 'nwse-resize' : 'default',
                                transform: 'translate(-50%, -50%) scale(var(--invZoom))',
                                transformOrigin: 'center',
                                ...handleBase,
                                // 多选时半透明以区分不可交互
                                opacity: canResize ? 1 : 0.7,
                              }}
                              onPointerDown={canResize ? (e) => startResize(e, it, 'nw') : undefined}
                            />
                            <div
                              role={canResize ? 'button' : undefined}
                              aria-label={canResize ? 'resize-ne' : undefined}
                              style={{
                                position: 'absolute',
                                left: '100%',
                                top: 0,
                                pointerEvents: canResize ? 'auto' : 'none',
                                cursor: canResize ? 'nesw-resize' : 'default',
                                transform: 'translate(-50%, -50%) scale(var(--invZoom))',
                                transformOrigin: 'center',
                                ...handleBase,
                                opacity: canResize ? 1 : 0.7,
                              }}
                              onPointerDown={canResize ? (e) => startResize(e, it, 'ne') : undefined}
                            />
                            <div
                              role={canResize ? 'button' : undefined}
                              aria-label={canResize ? 'resize-sw' : undefined}
                              style={{
                                position: 'absolute',
                                left: 0,
                                top: '100%',
                                pointerEvents: canResize ? 'auto' : 'none',
                                cursor: canResize ? 'nesw-resize' : 'default',
                                transform: 'translate(-50%, -50%) scale(var(--invZoom))',
                                transformOrigin: 'center',
                                ...handleBase,
                                opacity: canResize ? 1 : 0.7,
                              }}
                              onPointerDown={canResize ? (e) => startResize(e, it, 'sw') : undefined}
                            />
                            <div
                              role={canResize ? 'button' : undefined}
                              aria-label={canResize ? 'resize-se' : undefined}
                              style={{
                                position: 'absolute',
                                left: '100%',
                                top: '100%',
                                pointerEvents: canResize ? 'auto' : 'none',
                                cursor: canResize ? 'nwse-resize' : 'default',
                                transform: 'translate(-50%, -50%) scale(var(--invZoom))',
                                transformOrigin: 'center',
                                ...handleBase,
                                opacity: canResize ? 1 : 0.7,
                              }}
                              onPointerDown={canResize ? (e) => startResize(e, it, 'se') : undefined}
                            />

                            {/* 多选时显示选中顺序角标 */}
                            {selectedKeys.length > 1 && (() => {
                              const selectionOrder = selectedKeys.indexOf(it.key) + 1;
                              if (selectionOrder <= 0) return null;
                              return (
                                <div
                                  style={{
                                    position: 'absolute',
                                    right: 0,
                                    top: 0,
                                    transform: 'translate(50%, -50%) scale(var(--invZoom))',
                                    transformOrigin: 'center',
                                    minWidth: 20,
                                    height: 20,
                                    padding: '0 6px',
                                    borderRadius: 999,
                                    background: 'rgba(96, 165, 250, 0.95)',
                                    color: '#fff',
                                    fontSize: 11,
                                    fontWeight: 600,
                                    display: 'flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    boxShadow: '0 2px 8px rgba(0,0,0,0.25)',
                                    pointerEvents: 'none',
                                    userSelect: 'none',
                                  }}
                                  title={`选中顺序: ${selectionOrder}`}
                                >
                                  {selectionOrder}
                                </div>
                              );
                            })()}
                          </>
                        ) : null}
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>

            {/* 画布 UI 覆盖层：随 camera/zoom 移动；分为“展示层（不吃事件）”与“交互层（可输入）” */}
            <div ref={worldUiRef} className="absolute inset-0 z-30 pointer-events-none" style={{ transformOrigin: '0 0' }}>
              {/* 展示层：永远可读且压在图片上方 */}
              <div className="absolute inset-0 pointer-events-none">
                {semanticLayerFrames.map((frame) => {
                  // 拆分进度就写在这个 Frame 的头部：产物在哪长，进度就在哪显示。
                  const layering = layeringProgress?.groupId === frame.id ? layeringProgress : null;
                  // 头部的文字与按钮都用 scale(1/zoom) 反向放大以保持屏幕尺寸恒定，
                  // 所以缩得越小、它们占 Frame 的比例越大。低倍下三者会互相压住
                  // （冒烟实测：35% 起头部撞按钮，23% 起连「图层分离中」也一起撞）。
                  // 按 Frame 在屏幕上的实际宽度分档收起：先收文字、再收按钮标签。
                  const frameScreenW = frame.w * zoom;
                  const compactHeadline = frameScreenW < 420;
                  const iconOnlyButton = frameScreenW < 260;
                  const isAiFrame = frame.kind === 'ai-layers';
                  const fullHeadline = layering
                    ? (layering.total
                        ? `Frame · ${layering.phase} · ${layering.completed ?? 0}/${layering.total}`
                        : `Frame · ${layering.phase}`)
                    : isAiFrame
                      ? `Frame · AI 分层 · ${frame.layerKeys.length} 个图层`
                      : `Frame · ${frame.layerKeys.length} 个元素`;
                  const headline = compactHeadline
                    ? (layering
                        ? (layering.total ? `分层中 ${layering.completed ?? 0}/${layering.total}` : '分层中')
                        : isAiFrame ? `${frame.layerKeys.length} 层` : `${frame.layerKeys.length} 个`)
                    : fullHeadline;
                  // 文字区留出按钮的位置，超出就截断——绝不允许压到按钮底下。
                  const buttonReserveScreen = iconOnlyButton ? 34 : 92;
                  const headlineMaxWidth = Math.max(0, frameScreenW - buttonReserveScreen - 28) / Math.max(0.0001, zoom);
                  return (
                  <div
                    key={`semantic_frame_${frame.id}`}
                    className="absolute rounded-[18px]"
                    style={{
                      left: Math.round(frame.x),
                      top: Math.round(frame.y),
                      width: Math.round(frame.w),
                      height: Math.round(frame.h),
                      border: '1px dashed rgba(var(--accent-primary-rgb), 0.72)',
                      background: 'rgba(var(--accent-primary-rgb), 0.035)',
                      boxShadow: '0 0 0 1px rgba(var(--accent-primary-rgb), 0.06) inset',
                    }}
                  >
                    {/* 抓头部就能整组拖走（Figma 心智：拖 Frame = 拖它的全部子元素）。
                        叠放之后各部件精确重合，想「一起挪」靠逐个 shift 点选很别扭，
                        Frame 头部才是那个自然的抓手（2026-08-11 用户标注：「图层要能选中一起拖拽」）。 */}
                    <div
                      role={layering ? 'status' : undefined}
                      aria-live={layering ? 'polite' : undefined}
                      className="absolute left-3 top-2 min-w-0 flex items-center gap-2 overflow-hidden"
                      data-frame-handle={frame.id}
                      style={{
                        color: 'var(--text-primary)',
                        transform: 'scale(var(--invZoom))',
                        transformOrigin: 'left top',
                        maxWidth: headlineMaxWidth,
                        pointerEvents: 'auto',
                        cursor: 'move',
                      }}
                      title="拖这里可以整组移动"
                      onPointerDown={(event) => {
                        event.stopPropagation();
                        if (!canEditCanvas()) return;
                        const keys = frame.layerKeys;
                        if (keys.length === 0) return;
                        setSelectionWithoutChip(keys);
                        const base: Record<string, { x: number; y: number; homeX?: number; homeY?: number }> = {};
                        for (const key of keys) {
                          const found = canvasRef.current.find((candidate) => candidate.key === key);
                          base[key] = {
                            x: found?.x ?? 0,
                            y: found?.y ?? 0,
                            homeX: found?.layerHomeX,
                            homeY: found?.layerHomeY,
                          };
                        }
                        dragItemsRef.current = {
                          active: true,
                          confirmed: false,
                          pointerId: event.pointerId,
                          startClientX: event.clientX,
                          startClientY: event.clientY,
                          keys,
                          base,
                        };
                        (stageRef.current as HTMLDivElement | null)?.setPointerCapture(event.pointerId);
                        event.preventDefault();
                      }}
                    >
                      <Layers size={15} className={`shrink-0 ${layering ? 'animate-pulse' : ''}`} />
                      <span
                        className="truncate text-[12px] font-semibold"
                        title={`${frame.name}｜${fullHeadline}`}
                      >
                        {headline}
                      </span>
                    </div>
                    <button
                      type="button"
                      className={`absolute right-3 top-2 pointer-events-auto h-7 rounded-[8px] inline-flex items-center gap-1.5 text-[11px] font-semibold transition-colors hover-bg-soft ${iconOnlyButton ? 'w-7 justify-center px-0' : 'px-2.5'}`}
                      style={{
                        color: 'var(--text-primary)',
                        // 高亮判据与上面的 panelKey 同源，否则面板开着按钮却不高亮。
                        background: layerPanelGroupId === (frame.layerGroupId || frame.id)
                          ? 'rgba(var(--accent-primary-rgb), 0.20)'
                          : 'var(--panel-solid)',
                        border: '1px solid rgba(var(--accent-primary-rgb), 0.28)',
                        transform: 'scale(var(--invZoom))',
                        transformOrigin: 'right top',
                      }}
                      // AI 分层框的导出入口收进图层面板：那里能先看清叠放和显隐，再决定导什么。
                      // 普通编组没有图层语义，直接给「导出 PSD」——每个成员一层，
                      // 这正是用户要的「有 frame 就能直接下 PSD」。
                      title={isAiFrame
                        ? '打开图层面板：排顺序、开关图层、导出 PSD / 合成 PNG / ZIP'
                        : '把这个 Frame 里的元素导出成一个分层 PSD'}
                      onPointerDown={(event) => event.stopPropagation()}
                      // 同上：iconOnlyButton 会把文字整个去掉，冒烟必须按钩子找。
                      data-testid="frame-panel-button"
                      onClick={() => {
                        if (isAiFrame) {
                          // 面板按 layerGroupId 选图层（那是产物血统，解组不丢），
                          // 而 frame.id 是编组意图——用户解组再编组之后它变成新的 frame_*，
                          // 拿它去选会选出 0 层，面板的 length > 0 渲染门就让面板打不开
                          // （Codex PR #1363 P1）。这正是我把两个 id 拆开时留下的口子。
                          const panelKey = frame.layerGroupId || frame.id;
                          setLayerPanelGroupId((current) => current === panelKey ? null : panelKey);
                          return;
                        }
                        void exportFrameAsPsd(frame.id, frame.name);
                      }}
                    >
                      {isAiFrame ? <Layers size={13} /> : <Download size={13} />}
                      {iconOnlyButton ? null : (isAiFrame ? '图层面板' : '导出 PSD')}
                    </button>
                  </div>
                  );
                })}

                {canvas
                  .filter((x) => (x.kind ?? 'image') === 'generator')
                  .map((g) => {
                    const x = g.x ?? 0;
                    const y = g.y ?? 0;
                    const w = g.w ?? 1024;
                    const h = g.h ?? 1024;
                    return (
                      <div key={`ui_${g.key}`} className="absolute" style={{ left: Math.round(x), top: Math.round(y), width: Math.round(w), height: Math.round(h) }}>
                        <div
                          className="absolute text-[11px] font-semibold"
                          style={{
                            left: 0,
                            top: 0,
                            transform: 'translateY(calc(-100% - 10px)) scale(var(--invZoom))',
                            transformOrigin: 'left bottom',
                            color: 'rgba(255,255,255,0.86)',
                            textShadow: '0 2px 10px rgba(0,0,0,0.55)',
                          }}
                        >
                          {CANVAS_GENERATOR_LABEL}
                        </div>
                        <div
                          className="absolute text-[11px] font-semibold"
                          style={{
                            right: 0,
                            top: 0,
                            transform: 'translateY(calc(-100% - 10px)) scale(var(--invZoom))',
                            transformOrigin: 'right bottom',
                            color: 'rgba(255,255,255,0.78)',
                            textShadow: '0 2px 10px rgba(0,0,0,0.55)',
                          }}
                        >
                          {Math.round(w)} × {Math.round(h)}
                        </div>
                      </div>
                    );
                  })}

                {/* 普通图片：选中时也显示“名字 + 尺寸”（智能图片已有固定 UI） */}
                {selectedKeys.length === 1
                  ? canvas
                      .filter((it) => (it.kind ?? 'image') === 'image' && isSelectedKey(it.key))
                      .map((it) => {
                        const x = it.x ?? 0;
                        const y = it.y ?? 0;
                        const w = it.w ?? 320;
                        const h = it.h ?? 220;
                        // 展示标题统一走 cleanDisplayTitle：剥掉引用块/标记、对重复片段去重，
                        // 修复"手绘草图:… 变成…【引用图片（按顺序）】- 手绘草图:… : 手…"的自我拼接
                        const nameRaw = cleanDisplayTitle(String(it.prompt ?? ''));
                        const name = nameRaw || '图片';
                        const pxW = typeof it.naturalW === 'number' ? it.naturalW : 0;
                        const pxH = typeof it.naturalH === 'number' ? it.naturalH : 0;
                        const hasPixel = pxW > 0 && pxH > 0;
                        const sizeText = hasPixel ? `${Math.round(pxW)} × ${Math.round(pxH)}` : `${Math.round(w)} × ${Math.round(h)}`;
                        const boxW = Math.max(40, Math.round(w));
                        const boxH = Math.max(40, Math.round(h));
                        const inner = hasPixel ? computeObjectFitContainRect(boxW, boxH, pxW, pxH) : { x: 0, y: 0, w: boxW, h: boxH };
                        const selX = Math.round(inner.x);
                        const selY = Math.round(inner.y);
                        const selW = Math.max(1, Math.round(inner.w));
                        const selH = Math.max(1, Math.round(inner.h));
                        // 顶部标签宽度计算
                        const gap = 8;
                        const pad = 16; // label 左右 padding 合计（8+8）
                        const sizeTextPx = measureLabelTextPx(sizeText);
                        const nameTextPx = measureLabelTextPx(name);
                        const sizeLabelW0 = Math.min(220, Math.max(60, sizeTextPx + pad + 14));
                        const screenLeft = Math.round((Math.round(x) + selX) * zoom + camera.x);
                        const stageW = stageSize.w || stageRef.current?.clientWidth || 0;
                        const maxByViewport = stageW > 0 ? Math.max(80, Math.floor(stageW - 12 - screenLeft)) : 9999;
                        const labelHardMax = 920;
                        const screenSelW = Math.max(40, Math.floor(selW * zoom));
                        const labelBoxW = Math.max(80, Math.min(labelHardMax, maxByViewport, screenSelW));
                        const sizeLabelW = Math.min(sizeLabelW0, Math.max(52, labelBoxW - gap - 48));
                        const nameNeedW = Math.min(labelBoxW - sizeLabelW - gap, nameTextPx + pad + 14);
                        const nameBoxW = Math.max(48, Math.floor(Math.min(labelBoxW - sizeLabelW - gap, Math.max(48, nameNeedW))));
                        // 如果名字中包含 @imgN 引用，则尝试使用 MessageContentRenderer 渲染为 Chip
                        const isChipLabel = name.match(/@img\d+/);

                        // ── 一张卡的同一个角只允许一个主人 ──
                        //
                        // 这张卡的两个上角各有**三个互不知情的图层**在抢：Frame 头部（左上标题 +
                        // 右上「图层面板」按钮）、这里的选中标签（左上名字 + 右上尺寸）、
                        // 以及生成中的 loader。三者都按 scale(1/zoom) 反缩放贴同一个角。
                        //
                        // 上一版只把 loader **自己**的三个标签合并成底行，就宣称「四个角全部
                        // 还给卡片、冲突结构上不存在了」——只修了三个主张者里的一个，
                        // 另外两层根本没动，于是「给我换成正面」和 Frame 标题叠在一起、
                        // 「1024 × 1024」压在「图层面板」按钮上（后者还是同一个数字的第二份，
                        // 底行已经写过一遍，是我上次亲手造出来的重复）。
                        //
                        // 所以判据改成归属而不是位置：谁占了这个角，别人就得让开。
                        const inFrame = Boolean(it.frameId || it.layerGroupId);
                        const isRunning = it.status === 'running';
                        // 左上：属于 Frame 就归 Frame 标题。它和 item 名字内容本来就近乎重复
                        // （headline 取的就是这条 prompt），让位不丢信息。
                        const showNameLabel = !inFrame;
                        // 右上：生成中归 loader 底行（那里已有尺寸）；属于 Frame 归面板按钮。
                        const showSizeLabel = !isRunning && !inFrame;

                        return (
                          <div
                            key={`ui_sel_${it.key}`}
                            className="absolute"
                            style={{
                              left: Math.round(x) + selX,
                              top: Math.round(y) + selY,
                              width: selW,
                              height: selH,
                            }}
                          >
                            {showNameLabel ? (
                            <div
                              className="absolute text-[11px] font-semibold"
                              style={{
                                left: 0,
                                top: 0,
                                transform: 'translateY(calc(-100% - 10px)) scale(var(--invZoom))',
                                transformOrigin: 'left bottom',
                                width: nameBoxW,
                                maxWidth: nameBoxW,
                                boxSizing: 'border-box',
                                padding: '4px 8px',
                                height: 22,
                                display: 'flex',
                                alignItems: 'center',
                                borderRadius: 10,
                                background: 'transparent',
                                border: 'none',
                                color: 'rgba(255,255,255,0.86)',
                                textShadow: 'none',
                                pointerEvents: 'auto', // 允许点击 Chip
                                minWidth: 0,
                              }}
                              title={name}
                            >
                              <span
                                style={{
                                  display: 'block',
                                  minWidth: 0,
                                  overflow: 'hidden',
                                  textOverflow: 'ellipsis',
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {isChipLabel ? (
                                  <MessageContentRenderer
                                    content={name}
                                    canvasItems={canvas}
                                    onPreview={(src, prompt) => setPreview({ open: true, src, prompt })}
                                  />
                                ) : (
                                  name
                                )}
                              </span>
                            </div>
                            ) : null}

                            {showSizeLabel ? (
                            <div
                              className="absolute text-[11px] font-semibold"
                              style={{
                                right: 0,
                                top: 0,
                                transform: 'translateY(calc(-100% - 10px)) scale(var(--invZoom))',
                                transformOrigin: 'right bottom',
                                width: sizeLabelW,
                                maxWidth: sizeLabelW,
                                boxSizing: 'border-box',
                                padding: '4px 8px',
                                height: 22,
                                display: 'flex',
                                alignItems: 'center',
                                justifyContent: 'flex-end',
                                borderRadius: 10,
                                background: 'transparent',
                                border: 'none',
                                color: 'rgba(255,255,255,0.78)',
                                textShadow: 'none',
                                pointerEvents: 'none',
                                whiteSpace: 'nowrap',
                              }}
                              title={hasPixel ? '图片像素尺寸（natural）' : '图片尺寸（未解析到像素，暂用画布占位）'}
                            >
                              {sizeText}
                            </div>
                            ) : null}
                          </div>
                        );
                      })
                  : null}

                {/* ── 快捷操作栏 + 快捷编辑输入框（世界坐标，跟随画布 transform） ── */}
                {selectedKeys.length === 1 &&
                  !imgContextMenu.open &&
                  effectiveTool !== 'hand' &&
                  !panning
                  ? canvas
                      .filter(
                        (it) =>
                          (it.kind ?? 'image') === 'image' &&
                          isSelectedKey(it.key) &&
                          it.status === 'done' &&
                          Boolean(it.src),
                      )
                      .map((it) => {
                        const ix = it.x ?? 0;
                        const iy = it.y ?? 0;
                        const iw = it.w ?? 320;
                        const ih = it.h ?? 220;
                        const bW = Math.max(40, Math.round(iw));
                        const bH = Math.max(40, Math.round(ih));
                        const nw = typeof it.naturalW === 'number' ? it.naturalW : 0;
                        const nh = typeof it.naturalH === 'number' ? it.naturalH : 0;
                        const hasN = nw > 0 && nh > 0;
                        const fitImg = it.status === 'done' && Boolean(it.src) && hasN;
                        const inn = fitImg ? computeObjectFitContainRect(bW, bH, nw, nh) : { x: 0, y: 0, w: bW, h: bH };
                        const sX = inn.x;
                        const sY = inn.y;
                        const sW = Math.max(1, inn.w);
                        const sH = Math.max(1, inn.h);
                        return (
                          <div
                            key={`quickbar_${it.key}`}
                            className="absolute"
                            style={{
                              left: Math.round(ix) + sX,
                              top: Math.round(iy) + sY,
                              width: sW,
                              height: sH,
                              pointerEvents: 'none',
                            }}
                          >
                            {/* 快捷操作栏：选区上方居中 */}
                            <StageClampedQuickActionBar
                              stageRef={stageRef}
                              obstacleRef={chatPanelRef}
                              zoom={zoom}
                              positionKey={`${it.key}:${ix}:${iy}:${sW}:${camera.x}:${camera.y}:${stageSize.w}:${stageSize.h}`}
                            >
                              <ImageQuickActionBar
                                actions={mergedQuickActions}
                                onAction={handleQuickAction}
                                onLayer={(intent) => {
                                  // 记住这次的拆法：面板里「重新拆分」默认沿用它，不用再打一遍。
                                  updateLayerIntentPref(intent);
                                  void decomposeImageIntoFrame({
                                    key: it.key,
                                    src: it.src,
                                    prompt: it.prompt || '图片',
                                    intent,
                                  });
                                }}
                                defaultLayerIntent={layerIntentPref}
                                layering={layeringProgress?.sourceKey === it.key}
                                onDownload={() => void downloadGeneratedImage(it.src, it.prompt || 'image')}
                                onOpenConfig={() => setQuickActionDialogOpen(true)}
                                onInpaint={() => {
                                  if (it.status !== 'done' || !it.src) {
                                    toast.error('请先选中一张已完成的图片');
                                    return;
                                  }
                                  if (currentModelInpainting !== true) {
                                    toast.warning(currentModelInpainting === false
                                      ? '当前模型不支持局部重绘，请在“模型偏好”选择支持蒙版的模型。'
                                      : '正在确认模型的局部重绘能力，请稍后重试。');
                                    return;
                                  }
                                  setInpaintTarget(it);
                                }}
                              />
                            </StageClampedQuickActionBar>

                            {/* 快捷编辑输入框：选区下方居中 */}
                            <div
                              style={{
                                position: 'absolute',
                                left: '50%',
                                bottom: 0,
                                transform: 'translate(-50%, calc(100% + 26px)) scale(var(--invZoom))',
                                transformOrigin: 'center top',
                                pointerEvents: 'auto',
                              }}
                              onPointerDown={(e) => e.stopPropagation()}
                            >
                              <ImageQuickEditInput
                                onSubmit={handleQuickEditSubmit}
                                running={quickEditRunning}
                              />
                            </div>
                          </div>
                        );
                      })
                  : null}
              </div>
            </div>

            {/* 图层面板（组装台）：画布 Frame 管单层编辑，这里管叠放、显隐与导出 */}
            {workspaceReady && layerPanelGroupId && layerPanelModel.length > 0 ? (
              <SemanticLayerPanel
                // 方案 B：从画布右缘推出，让开右侧的对话浮层——两个浮层不再抢同一片区域。
                // 手机端对话是覆盖全屏、可开关的（mobileShowChat），没有「常驻占位」可让，
                // 硬让 444 只会把面板挤到左半屏，所以那一档仍贴右缘。
                rightInset={isMobile ? 16 : LAYER_PANEL_RIGHT}
                layers={layerPanelModel}
                sourceSrc={String(layerPanelSource?.originalSrc || layerPanelSource?.src || '')}
                title={cleanDisplayTitle(layerPanelSource?.prompt || '') || 'AI 分层'}
                aspectRatio={(() => {
                  const w = layerPanelSource?.naturalW || layerPanelSource?.w || 0;
                  const h = layerPanelSource?.naturalH || layerPanelSource?.h || 0;
                  return w > 0 && h > 0 ? w / h : 1;
                })()}
                busy={!!layerExportBusy}
                busyText={layerExportBusy || undefined}
                layerCount={layerCountPref}
                // 请求层数 / 拆法 / 模型都挂在图层身上，不挂原图——一张图能被拆多次，
                // 挂原图上只记得住最后一次，面板会显示别组的参数。
                requestedLayerCount={layerPanelLayers[0]?.layerRequestedCount}
                usedModel={layerPanelLayers.find((layer) => !!layer.layerModel)?.layerModel}
                // 面板显示这一组**实际**的摆法，不显示全局偏好：两个 Frame 时全局值
                // 只对最后操作的那一组成立，另一组会显示成错的。
                layoutMode={layerPanelGroupId && spreadLayerGroupIds.has(layerPanelGroupId) ? 'spread' : 'stacked'}
                onLayoutModeChange={(mode) => { if (layerPanelGroupId) applyLayerLayout(layerPanelGroupId, mode); }}
                onLayerCountChange={updateLayerCountPref}
                intent={layerIntentPref}
                onIntentChange={updateLayerIntentPref}
                onResplit={() => {
                  const sourceItem = layerPanelSource;
                  if (!sourceItem) return;
                  void decomposeImageIntoFrame({
                    key: sourceItem.key,
                    src: sourceItem.originalSrc || sourceItem.src,
                    prompt: sourceItem.prompt || '图片',
                    // 「重新拆分」必须真的再跑一次：不带这个标记会命中上一次的幂等键，
                    // 原样返回旧图层，用户看到的是「点了没反应」。
                    attempt: Date.now(),
                    // 拆法要显式传当前值，不能靠 decomposeImageIntoFrame 的闭包去读。
                    // 那个回调按 [layerCountPref, layerLayoutMode, ...] 记忆化，用户只改了
                    // 输入框里的拆法、没动层数时回调不会重建，闭包里还是上一次的文字——
                    // 于是这次**花钱的**模型调用拿到的是旧拆法，而屏幕上明明写着新的
                    // （Codex PR #1363 P1）。
                    intent: layerIntentPref,
                  });
                }}
                selectedKey={selectedKeys.length === 1 ? selectedKeys[0] : undefined}
                onSelect={(key) => setSelectionWithoutChip([key])}
                onToggleHidden={(key) => {
                  const current = layerPanelLayers.find((layer) => layer.key === key);
                  patchLayer(key, { layerHidden: !(current?.layerHidden === true) });
                }}
                onOpacityChange={(key, opacity) => patchLayer(key, { layerOpacity: opacity })}
                onMove={moveLayerInStack}
                onDownloadLayer={(key) => {
                  const layer = layerPanelLayers.find((candidate) => candidate.key === key);
                  if (!layer?.src) return;
                  void downloadGeneratedImage(layer.src, cleanDisplayTitle(layer.prompt) || 'ai-layer');
                }}
                onExportPsd={() => void handleLayerPanelExportPsd()}
                onExportComposite={() => void handleLayerPanelExportComposite()}
                onExportZip={() => void handleLayerPanelExportZip()}
                onSelfCheck={() => void handleLayerPanelSelfCheck()}
                onClose={() => setLayerPanelGroupId(null)}
              />
            ) : null}

            {/* 多选浮条：编组与导出必须**看得见**，不能只藏在快捷键里。
                快捷键给熟手省事，浮条让第一次用的人知道「原来可以这么做」
                （guided-exploration：陌生页面 3 秒内知道下一步点哪）。 */}
            {selectedKeys.length >= 2 ? (
              <div
                className="absolute left-1/2 -translate-x-1/2 bottom-6 z-40 pointer-events-auto flex items-center gap-1 rounded-[12px] px-1.5 h-[38px]"
                style={{ ...glassToolbar }}
                onPointerDown={(event) => event.stopPropagation()}
              >
                <span className="px-1.5 text-[11px]" style={{ color: 'var(--text-muted)' }}>
                  {`已选 ${selectedKeys.length} 个`}
                </span>
                <div className="w-px h-4 mx-0.5" style={{ background: 'var(--border-subtle)' }} />
                <button
                  type="button"
                  className="h-[28px] px-2 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 hover-bg-soft"
                  style={{ color: 'var(--text-primary)' }}
                  title="把选中的元素框成一个 Frame（⌘/Ctrl+G）"
                  onClick={groupSelection}
                >
                  <Layers size={14} />
                  编组
                </button>
                <button
                  type="button"
                  className="h-[28px] px-2 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 hover-bg-soft"
                  style={{ color: 'var(--text-primary)' }}
                  title="解散选中元素所在的 Frame（⌘/Ctrl+Shift+G）"
                  onClick={ungroupSelection}
                >
                  解组
                </button>
                <div className="w-px h-4 mx-0.5" style={{ background: 'var(--border-subtle)' }} />
                <button
                  type="button"
                  className="h-[28px] px-2 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 hover-bg-soft"
                  style={{ color: 'var(--text-primary)' }}
                  title="把选中的元素导成一个分层 PSD，每个元素一层"
                  onClick={() => void exportElementsAsPsd(selectedKeys, '选中元素')}
                >
                  <Download size={14} />
                  PSD
                </button>
                <button
                  type="button"
                  className="h-[28px] px-2 rounded-[7px] text-[12px] font-medium inline-flex items-center gap-1.5 hover-bg-soft"
                  style={{ color: 'var(--text-primary)' }}
                  title="把选中的元素逐个打包成 PNG"
                  onClick={() => void exportSelectionAsZip()}
                >
                  ZIP
                </button>
              </div>
            ) : null}

            {/* 交互层：选中生成器时显示快捷输入（可输入/可删除/可发送）
                注意：不能用“全屏覆盖层”接收事件，否则会挡住画布工具栏/缩放条。
                这里用屏幕坐标定位一个“仅自身大小”的浮层。 */}
            {selectedGenerator ? (
              <div
                ref={quickPanelRef}
                className="absolute z-40"
                style={{
                  left: 0,
                  top: 0,
                  // 初始位置通过 React 设置，后续拖动时由 applyWorldTransform 直接更新 DOM 避免延迟
                  transform: `translate(${Math.round(((selectedGenerator.x ?? 0) + (selectedGenerator.w ?? 1024) / 2) * zoom + camera.x)}px, ${Math.round(((selectedGenerator.y ?? 0) + (selectedGenerator.h ?? 1024)) * zoom + camera.y + 26)}px) translate(-50%, 0)`,
                  willChange: 'transform',
                  pointerEvents: 'auto',
                }}
                onPointerDown={(e) => e.stopPropagation()}
                onClick={() => {
                  activeComposerRef.current = 'quick';
                  focusQuickComposer();
                }}
              >
                <div className="surface-popover w-[560px] max-w-[82vw] min-h-[148px] rounded-[12px] p-3">
                  <textarea
                    ref={quickInputRef}
                    value={quickInput}
                    onFocus={() => {
                      activeComposerRef.current = 'quick';
                    }}
                    onCompositionStart={() => {
                      composingRef.current = true;
                    }}
                    onCompositionEnd={() => {
                      composingRef.current = false;
                    }}
                    onChange={(e) => {
                      setQuickInput(e.target.value);
                    }}
                    onKeyDown={(e) => {
                      // 防止按键冒泡到画布层触发删图/移动等快捷键
                      e.stopPropagation();
                      if (e.key === 'Backspace') {
                        if (applyAtomicDelete(e.currentTarget)) {
                          e.preventDefault();
                          return;
                        }
                      }
                      if (e.key === 'Delete') {
                        if (applyAtomicDelete(e.currentTarget)) {
                          e.preventDefault();
                          return;
                        }
                      }
                      if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
                        e.preventDefault();
                        e.currentTarget.select();
                        return;
                      }
                      if (e.key === 'Enter' && !e.shiftKey) {
                        // IME 合成输入时：Enter 代表“确认候选”，不应触发发送/生成
                        const ne = e.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number };
                        if (composingRef.current || ne.isComposing || ne.keyCode === 229) return;
                        e.preventDefault();
                        void onSendQuick();
                      }
                    }}
                    placeholder="请输入你的设计需求（Enter 发送，Shift+Enter 换行）"
                    className="h-[88px] w-full resize-none border-0 bg-transparent p-0 text-[14px] font-medium leading-5 text-token-primary outline-none shadow-none focus:outline-none focus-visible:outline-none"
                  />

                  <div className="mt-2 flex items-center justify-between gap-2">
                    {/* 尺寸选择器 */}
                    {/* 尺寸不适用的模型：渲染非交互静态 chip。提示词传输型模型仍走正常选择器。 */}
                    {currentModelSizesNotApplicable ? (
                      <span
                        className="inline-flex items-center gap-1 rounded-full px-2.5 h-6 text-[11px] font-medium"
                        style={{
                          background: 'rgba(34, 197, 94, 0.08)',
                          border: '1px solid rgba(34, 197, 94, 0.25)',
                          color: 'var(--accent-fg-success)',
                        }}
                        title="该模型为自适应尺寸，具体尺寸由 prompt 描述决定（可在 prompt 中写「横版 16:9」等）"
                      >
                        <span style={{ whiteSpace: 'nowrap' }}>自适应</span>
                      </span>
                    ) : (
                    <Popover.Root open={quickSizeOpen} onOpenChange={(open) => {
                      setQuickSizeOpen(open);
                      // 打开时检查并自动修正不支持的尺寸
                      if (open && allSizeOptions.length > 0) {
                        const currentSize = composerSize ?? imageGenSize;
                        const isCurrentValid = allSizeOptions.some((opt) => opt.size?.toLowerCase() === currentSize.toLowerCase());
                        if (!isCurrentValid) {
                          const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
                          const priorities = ['2k', '1k', '4k'] as const;
                          for (const tier of priorities) {
                            const sameAspectOpt = ratiosByResolution[tier].get(currentAspect);
                            if (sameAspectOpt?.size) {
                              composerSizeAutoRef.current = false;
                              setComposerSize(sameAspectOpt.size);
                              return;
                            }
                          }
                          for (const tier of priorities) {
                            const firstOpt = ratiosByResolution[tier].values().next().value;
                            if (firstOpt?.size) {
                              composerSizeAutoRef.current = false;
                              setComposerSize(firstOpt.size);
                              return;
                            }
                          }
                        }
                      }
                    }}>
                      <Popover.Trigger asChild>
                        <button
                          type="button"
                          className="inline-flex items-center gap-1 rounded-full px-2.5 h-6 text-[11px] font-medium cursor-pointer hover:opacity-80 transition-opacity"
                          style={{
                            background: 'rgba(34, 197, 94, 0.12)',
                            border: '1px solid rgba(34, 197, 94, 0.35)',
                            color: 'var(--accent-fg-success)',
                          }}
                          title="选择尺寸"
                          onClick={(e) => e.stopPropagation()}
                        >
                          {(() => {
                            const size = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                            const tier = detectTierFromSize(size);
                            const aspect = sizeToAspectMap.get(size.toLowerCase()) || detectAspectFromSize(size);
                            // 如果当前分辨率不可用，显示实际会使用的分辨率
                            const availableTiers = (['1k', '2k', '4k'] as const).filter((t) => ratiosByResolution[t].size > 0);
                            const effectiveTier = availableTiers.length > 0 && !availableTiers.includes(tier) ? availableTiers[0] : tier;
                            const tierLabel = effectiveTier === '4k' ? '4K' : effectiveTier === '2k' ? '2K' : '1K';
                            return <span style={{ whiteSpace: 'nowrap' }}>{tierLabel} · {aspect || '1:1'}</span>;
                          })()}
                          <span className="text-[8px] ml-0.5" style={{ opacity: 0.6 }}>▾</span>
                        </button>
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Content
                          side="top"
                          align="start"
                          sideOffset={10}
                          className="surface-popover z-50 w-[280px] rounded-[16px] p-3"
                          onPointerDownOutside={(e) => e.preventDefault()}
                          onInteractOutside={(e) => e.preventDefault()}
                          onFocusOutside={(e) => e.preventDefault()}
                        >
                          {/* 分辨率 */}
                          <div className="mb-1.5 text-[11px] font-semibold text-token-muted">分辨率</div>
                          <div className="flex gap-1.5 mb-3">
                            {(() => {
                              const currentSize = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                              const currentTier = detectTierFromSize(currentSize);
                              const availableTiers = (['1k', '2k', '4k'] as const).filter((t) => ratiosByResolution[t].size > 0);
                              // 如果当前分辨率不可用，计算实际应该选中的分辨率
                              const effectiveTier = availableTiers.includes(currentTier) ? currentTier : availableTiers[0];
                              return availableTiers.map((tier) => {
                                const isSelected = effectiveTier === tier;
                                const label = tier === '4k' ? '4K' : tier === '2k' ? '2K' : '1K';
                                return (
                                  <button
                                    key={tier}
                                    type="button"
                                    className={`flex-1 h-7 rounded-[8px] text-[12px] font-semibold transition-colors ${isSelected ? 'surface-action-accent border' : 'surface-action'}`}
                                    style={{ color: isSelected ? 'var(--selection-text)' : 'var(--text-primary)' }}
                                    onClick={() => {
                                      const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
                                      const targetOpt = ratiosByResolution[tier].get(currentAspect);
                                      if (targetOpt) {
                                        setComposerSizeManual(targetOpt.size);
                                      } else {
                                        const first = ratiosByResolution[tier].values().next().value;
                                        if (first) {
                                          setComposerSizeManual(first.size);
                                        }
                                      }
                                    }}
                                  >
                                    {label}
                                  </button>
                                );
                              });
                            })()}
                          </div>
                          {/* 比例 */}
                          <div className="mb-1.5 text-[11px] font-semibold text-token-muted">Size</div>
                          <div className="grid grid-cols-4 gap-1.5">
                            {(() => {
                              const currentSize = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                              const currentTier = detectTierFromSize(currentSize);
                              const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
                              // 如果当前分辨率不可用，回退到第一个可用的分辨率
                              let ratios = ratiosByResolution[currentTier];
                              if (ratios.size === 0) {
                                for (const tier of ['2k', '1k', '4k'] as const) {
                                  if (ratiosByResolution[tier].size > 0) {
                                    ratios = ratiosByResolution[tier];
                                    break;
                                  }
                                }
                              }
                              return Array.from(ratios.entries()).map(([ratio, opt]) => {
                                const isSelected = ratio === currentAspect;
                                const [rw, rh] = ratio.includes(':') ? ratio.split(':').map(Number) : [1, 1];
                                const aspectVal = rw && rh ? rw / rh : 1;
                                const iconW = aspectVal >= 1 ? 20 : Math.round(20 * aspectVal);
                                const iconH = aspectVal <= 1 ? 20 : Math.round(20 / aspectVal);
                                return (
                                  <button
                                    key={ratio}
                                    type="button"
                                    className={`flex flex-col items-center justify-center gap-1 py-2 rounded-[8px] transition-colors ${isSelected ? 'surface-action-accent border' : 'surface-action'}`}
                                    style={{ color: isSelected ? 'var(--selection-text)' : 'var(--text-primary)' }}
                                    onClick={() => {
                                      setComposerSizeManual(opt.size);
                                      setQuickSizeOpen(false);
                                    }}
                                  >
                                    <div style={{ width: iconW, height: iconH, border: '1.5px solid currentColor', borderRadius: 3, opacity: 0.7 }} />
                                    <span className="text-[10px] font-medium">{ratio}</span>
                                  </button>
                                );
                              });
                            })()}
                          </div>
                        </Popover.Content>
                      </Popover.Portal>
                    </Popover.Root>
                    )}

                    {/* 模型选择器 */}
                    <DropdownMenu.Root open={quickModelOpen} onOpenChange={setQuickModelOpen}>
                      <DropdownMenu.Trigger asChild>
                        <button
                          type="button"
                          className="text-[11px] font-medium inline-flex items-center gap-1 rounded-full px-2.5 h-6 hover-bg-soft transition-colors"
                          style={{
                            background: 'rgba(99, 102, 241, 0.12)',
                            border: '1px solid rgba(99, 102, 241, 0.35)',
                            color: 'var(--accent-fg-blue)',
                          }}
                          title="切换绘图模型"
                          onClick={(e) => e.stopPropagation()}
                        >
                          <VisualModelIcon model={effectiveModel} size={14} />
                          <span className="truncate max-w-[140px]">
                            {effectiveModel?.name || effectiveModel?.modelName || '选择模型'}
                          </span>
                          <span className="text-[8px] ml-0.5" style={{ opacity: 0.6 }}>▾</span>
                        </button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content
                          side="top"
                          align="start"
                          sideOffset={6}
                          className="surface-popover z-50 rounded-[16px] p-1.5"
                          style={{ width: isMobile ? 360 : VISUAL_MODEL_DESKTOP_MENU.width, padding: isMobile ? 6 : 0, maxWidth: 'calc(100vw - 16px)', maxHeight: isMobile ? 'var(--radix-dropdown-menu-content-available-height)' : `min(${VISUAL_MODEL_DESKTOP_MENU.maxHeight}px, var(--radix-dropdown-menu-content-available-height))`, display: 'flex', flexDirection: 'column' }}
                        >
                          <VisualModelMenuHeading compact={!isMobile} count={allImageGenModels.length} />

                          {isMobile ? (<>
                          {/* 智能切换开关：遇到不可用模型时，默认会弹窗询问是否切换；关闭后进入严格模式，直接按用户选择发送 */}
                          <div className="surface-inset mx-1 mb-1 flex items-center justify-between gap-2 rounded-[10px] px-2 py-1.5">
                            <div className="min-w-0 flex-1">
                              <div className="text-[11px] font-medium text-token-primary">
                                智能切换
                              </div>
                              <div className="mt-0.5 text-[10px] text-token-muted">
                                {smartModelFallback
                                  ? '发送前若当前模型不可用，会询问是否切换到其他可用模型'
                                  : '严格模式：直接使用你选的模型，不做任何切换/提示'}
                              </div>
                            </div>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={smartModelFallback}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSmartModelFallback(!smartModelFallback);
                              }}
                              className="shrink-0 relative inline-flex items-center rounded-full transition-colors"
                              style={{
                                width: 32,
                                height: 18,
                                background: smartModelFallback ? 'rgba(129, 140, 248, 0.7)' : 'rgba(255,255,255,0.15)',
                              }}
                              title={smartModelFallback ? '关闭后进入严格模式' : '打开后遇到不可用模型会询问切换'}
                            >
                              <span
                                className="absolute top-0.5 rounded-full bg-white transition-transform"
                                style={{
                                  width: 14,
                                  height: 14,
                                  transform: smartModelFallback ? 'translateX(15px)' : 'translateX(2px)',
                                }}
                              />
                            </button>
                          </div>
                          </>) : null}
                          <div className="overflow-auto p-1" style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
                              {allImageGenModels.length === 0 ? (
                                <div className="rounded-[12px] px-3 py-3 text-[11px] leading-relaxed text-token-muted" style={{ border: '1px dashed rgba(255,255,255,0.12)' }}>
                                  {modelsError ? (
                                    <>
                                      <div className="font-semibold" style={{ color: 'var(--color-danger, #f87171)' }}>模型网关连接异常</div>
                                      <div className="mt-1">{modelsError.message}</div>
                                      {modelsError.requestId ? <div className="mt-1 font-mono">请求编号：{modelsError.requestId}</div> : null}
                                    </>
                                  ) : '尚未开放业务模型，请管理员返回视觉创作首页，在“模型设置”中开放模型并指定默认项。'}
                                  <button
                                    type="button"
                                    className="mt-3 inline-flex h-7 items-center gap-1.5 rounded-full border border-token-subtle px-2.5 text-[10px] font-medium text-token-secondary transition-colors hover-bg-soft disabled:cursor-not-allowed disabled:opacity-50"
                                    onClick={() => void reloadImageGenModels()}
                                    disabled={modelsLoading}
                                  >
                                    <RefreshCw size={11} className={modelsLoading ? 'animate-spin' : ''} />
                                    {modelsLoading ? '正在加载目录' : '重新加载模型目录'}
                                  </button>
                                </div>
                              ) : allImageGenModels
                              .slice()
                              .sort(
                                (a, b) =>
                                  Number(Boolean(b.enabled)) - Number(Boolean(a.enabled)) ||
                                  Number(a.priority ?? 1e9) - Number(b.priority ?? 1e9) ||
                                  String(a.name || a.modelName || '').localeCompare(String(b.name || b.modelName || ''), undefined, { numeric: true })
                              )
                              .map((m) => {
                                const disabled = !m.enabled;
                                const using = modelPrefAuto ? effectiveModel?.id === m.id : modelPrefModelId === m.id;
                                return (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className="w-full text-left rounded-[12px] px-3 py-3 hover-bg-soft disabled:opacity-70 disabled:cursor-not-allowed transition-colors"
                                    disabled={disabled}
                                    aria-pressed={using}
                                    style={{
                                      padding: isMobile ? undefined : VISUAL_MODEL_DESKTOP_MENU.rowPadding,
                                      border: using ? '1px solid var(--report-accent-border)' : '1px solid transparent',
                                      background: using ? 'var(--report-accent-soft)' : 'transparent',
                                    }}
                                    onClick={() => {
                                      setModelPrefAuto(false);
                                      setModelPrefModelId(m.id);
                                      setQuickModelOpen(false);
                                    }}
                                  >
                                    <VisualModelOptionContent compact={!isMobile} model={m} selected={using} />
                                  </button>
                                );
                              })}
                          </div>
                          {!isMobile && <VisualModelMenuControl label="智能切换" description={smartModelFallback ? '发送前若当前模型不可用，会询问是否切换到其他可用模型' : '严格模式：直接使用你选的模型，不做任何切换'}>
                            <button
                              type="button"
                              role="switch"
                              aria-checked={smartModelFallback}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSmartModelFallback(!smartModelFallback);
                              }}
                              className="shrink-0 relative inline-flex items-center rounded-full transition-colors"
                              style={{
                                width: 32,
                                height: 18,
                                background: smartModelFallback ? 'rgba(129, 140, 248, 0.7)' : 'rgba(255,255,255,0.15)',
                              }}
                              title={smartModelFallback ? '关闭后进入严格模式' : '打开后遇到不可用模型会询问切换'}
                            >
                              <span
                                className="absolute top-0.5 rounded-full bg-white transition-transform"
                                style={{
                                  width: 14,
                                  height: 14,
                                  transform: smartModelFallback ? 'translateX(15px)' : 'translateX(2px)',
                                }}
                              />
                            </button>                          </VisualModelMenuControl>}
                          <VisualModelMenuHint compact={!isMobile} />
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>

                    <div className="flex-1" />
                    <div className="text-[10px] text-token-muted">
                      Enter 发送
                    </div>
                  </div>
                </div>
              </div>
            ) : null}

            {/* 框选矩形（屏幕坐标） */}
            {marquee.active && marquee.w > 0 && marquee.h > 0 ? (
              <div
                className="absolute"
                style={{
                  left: Math.round(marquee.x),
                  top: Math.round(marquee.y),
                  width: Math.round(marquee.w),
                  height: Math.round(marquee.h),
                  border: '1px solid rgba(96,165,250,0.75)',
                  background: 'rgba(96,165,250,0.10)',
                  boxShadow: '0 0 0 1px rgba(0,0,0,0.35) inset',
                  pointerEvents: 'none',
                }}
              />
            ) : null}
          </div>

          {/* 右上：专注模式按钮（已隐藏 - 功能暂时不需要） */}

          {/* 固定缩放控件高于画布标签层（z-30），图片移到顶部时仍可连续缩放。 */}
          <div className="absolute top-4 left-1/2 -translate-x-1/2 z-40">
            <div className="surface-popover inline-flex h-9 items-center gap-1 whitespace-nowrap rounded-full px-1.5 text-token-secondary">
              <button
                type="button"
                className="h-8 w-8 rounded-[999px] inline-flex items-center justify-center hover-bg-soft shrink-0"
                onClick={() => {
                  const c = stageCenterClient();
                  zoomAt(c.x, c.y, clampZoom(zoomRef.current / 1.07));
                }}
                title="缩小"
                aria-label="缩小"
                disabled={canvas.length === 0}
              >
                <ZoomOut size={16} />
              </button>
              <div className="px-1 text-[10px] font-semibold tabular-nums shrink-0" title="缩放比例">
                {Math.round(zoom * 100)}%
              </div>
              <button
                type="button"
                className="h-8 w-8 rounded-[999px] inline-flex items-center justify-center hover-bg-soft shrink-0"
                onClick={() => {
                  const c = stageCenterClient();
                  zoomAt(c.x, c.y, clampZoom(zoomRef.current * 1.07));
                }}
                title="放大"
                aria-label="放大"
                disabled={canvas.length === 0}
              >
                <ZoomIn size={16} />
              </button>
              {/* 移动端精简：只保留 适配 按钮，隐藏 100% 和排列 */}
              <button
                type="button"
                className="h-8 px-2 rounded-[999px] text-[10px] font-semibold hover-bg-soft whitespace-nowrap shrink-0"
                onClick={fitToSelection}
                disabled={canvas.length === 0}
                title="适配选中/全部 (Shift+2) | 适配全部 (Shift+1) | 100% (Shift+0)"
              >
                适配
              </button>
              {!isMobile && (
                <>
                  <button
                    type="button"
                    className="h-8 px-2 rounded-[999px] text-[10px] font-semibold hover-bg-soft whitespace-nowrap shrink-0"
                    onClick={() => {
                      const c = stageCenterClient();
                      zoomAt(c.x, c.y, 1);
                    }}
                    disabled={canvas.length === 0}
                    title="回到 100%"
                  >
                    100%
                  </button>
                  <div className="h-4 w-px shrink-0 border-l border-token-subtle mx-0.5" />
                  <button
                    type="button"
                    className="h-8 w-8 rounded-[999px] inline-flex items-center justify-center hover-bg-soft shrink-0"
                    onClick={arrangeGrid}
                    disabled={!workspaceReady || canvas.length === 0}
                    title="自动排列（网格布局）"
                    aria-label="自动排列"
                  >
                    <Grid3X3 size={14} />
                  </button>
                </>
              )}
            </div>
          </div>

          {/* 左侧工具栏（液态大玻璃风格，上下半圆圆角）— 移动端隐藏 */}
          <div className={`absolute left-3 top-1/2 -translate-y-1/2 z-20 ${isMobile ? 'hidden' : ''}`}>
            <div className="surface-popover flex flex-col gap-1.5 rounded-full p-1.5">
              {/* 工具（hover 弹出：Select / Hand / Mark[禁用]） */}
              <div
                onPointerEnter={() => {
                  if (toolMenuCloseTimerRef.current != null) {
                    window.clearTimeout(toolMenuCloseTimerRef.current);
                    toolMenuCloseTimerRef.current = null;
                  }
                  setToolMenuOpen(true);
                }}
                onPointerLeave={() => {
                  if (toolMenuCloseTimerRef.current != null) window.clearTimeout(toolMenuCloseTimerRef.current);
                  toolMenuCloseTimerRef.current = window.setTimeout(() => {
                    setToolMenuOpen(false);
                    toolMenuCloseTimerRef.current = null;
                  }, HOVER_MENU_CLOSE_DELAY_MS);
                }}
              >
                <DropdownMenu.Root
                  modal={false}
                  open={toolMenuOpen}
                  onOpenChange={(open) => {
                    // hover 模式：仅允许外部关闭，不要让 Radix 的 open=true 干扰 hover 状态
                    if (!open) setToolMenuOpen(false);
                  }}
                >
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className={`h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent transition-colors hover-bg-soft ${
                        tempHand ? 'bg-token-nested' : ''
                      } text-token-secondary`}
                      title={
                        effectiveTool === 'hand'
                          ? tempHand
                            ? 'Hand tool (Space)'
                            : 'Hand tool'
                          : effectiveTool === 'mark'
                            ? 'Mark'
                            : 'Select'
                      }
                      aria-label="工具"
                      onClick={() => stageRef.current?.focus()}
                    >
                      {effectiveTool === 'hand' ? <Hand size={18} /> : effectiveTool === 'mark' ? <MapPin size={18} /> : <MousePointer2 size={18} />}
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      side="right"
                      align="start"
                      sideOffset={8}
                      className="surface-popover z-50 min-w-[220px] rounded-[18px] p-2 text-token-primary"
                      onPointerEnter={() => {
                        if (toolMenuCloseTimerRef.current != null) {
                          window.clearTimeout(toolMenuCloseTimerRef.current);
                          toolMenuCloseTimerRef.current = null;
                        }
                      }}
                      onPointerLeave={() => {
                        if (toolMenuCloseTimerRef.current != null) window.clearTimeout(toolMenuCloseTimerRef.current);
                        toolMenuCloseTimerRef.current = window.setTimeout(() => {
                          setToolMenuOpen(false);
                          toolMenuCloseTimerRef.current = null;
                        }, HOVER_MENU_CLOSE_DELAY_MS);
                      }}
                    >
                      <div className="px-2 pb-2">
                        <div className="text-[12px] font-semibold text-token-muted">
                          悬浮 - 展开菜单
                        </div>
                        <div className="mt-0.5 text-[12px] font-semibold text-token-muted">
                          点按 - 选择工具
                        </div>
                        <div className="mt-2 h-px border-t border-token-subtle" />
                      </div>
                      <button
                        type="button"
                        className="flex w-full items-center gap-3 rounded-[14px] px-3 py-2 text-token-primary hover-bg-soft"
                        onClick={() => {
                          setActiveTool('select');
                          setToolMenuOpen(false);
                          stageRef.current?.focus();
                        }}
                      >
                        <MousePointer2 size={18} />
                        <span className="text-[16px] font-semibold">
                          Select
                        </span>
                        <span className="ml-auto inline-flex items-center gap-2 text-[14px] font-semibold text-token-muted">
                          <span>-</span>
                          <span>V</span>
                        </span>
                      </button>
                      <button
                        type="button"
                        className="flex w-full items-center gap-3 rounded-[14px] px-3 py-2 text-token-primary hover-bg-soft"
                        onClick={() => {
                          setActiveTool('hand');
                          setToolMenuOpen(false);
                          stageRef.current?.focus();
                        }}
                      >
                        <Hand size={18} />
                        <span className="text-[16px] font-semibold">
                          Hand tool
                        </span>
                        <span className="ml-auto inline-flex items-center gap-2 text-[14px] font-semibold text-token-muted">
                          <span>-</span>
                          <span>H</span>
                        </span>
                      </button>
                                          </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>

              {/* 上传图片（原"新增"下拉收敛为直接上传：去掉只剩单项的菜单 +
                  移除未开发的"上传视频/智能画板"禁用占位，见 .claude/rules/chief-designer-usability.md 奥卡姆原则）*/}
              <button
                type="button"
                className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft disabled:cursor-wait disabled:opacity-50"
                title={workspaceReady ? '上传图片（保存原图及其元数据，每张最多 15 MB）' : booting ? '画板正在恢复' : '恢复失败，请重新打开画板'}
                aria-label="上传图片"
                disabled={!workspaceReady}
                onClick={() => openImageFilePicker()}
              >
                <ImagePlus size={18} />
              </button>

              {/* 形状 */}
              <div
                onPointerEnter={() => {
                  if (shapeMenuCloseTimerRef.current != null) {
                    window.clearTimeout(shapeMenuCloseTimerRef.current);
                    shapeMenuCloseTimerRef.current = null;
                  }
                  if (canEditCanvas()) setShapeMenuOpen(true);
                }}
                onPointerLeave={() => {
                  if (shapeMenuCloseTimerRef.current != null) window.clearTimeout(shapeMenuCloseTimerRef.current);
                  shapeMenuCloseTimerRef.current = window.setTimeout(() => {
                    setShapeMenuOpen(false);
                    shapeMenuCloseTimerRef.current = null;
                  }, HOVER_MENU_CLOSE_DELAY_MS);
                }}
              >
                <DropdownMenu.Root
                  modal={false}
                  open={shapeMenuOpen}
                  onOpenChange={(open) => {
                    if (!open) setShapeMenuOpen(false);
                  }}
                >
                  <DropdownMenu.Trigger asChild>
                    <button
                      type="button"
                      className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft"
                      title="形状"
                      aria-label="形状"
                      disabled={!workspaceReady}
                    >
                      <Square size={18} />
                    </button>
                  </DropdownMenu.Trigger>
                  <DropdownMenu.Portal>
                    <DropdownMenu.Content
                      side="right"
                      align="start"
                      sideOffset={8}
                      className="surface-popover z-50 min-w-[320px] rounded-[18px] p-3 text-token-primary"
                      onPointerEnter={() => {
                        if (shapeMenuCloseTimerRef.current != null) {
                          window.clearTimeout(shapeMenuCloseTimerRef.current);
                          shapeMenuCloseTimerRef.current = null;
                        }
                      }}
                      onPointerLeave={() => {
                        if (shapeMenuCloseTimerRef.current != null) window.clearTimeout(shapeMenuCloseTimerRef.current);
                        shapeMenuCloseTimerRef.current = window.setTimeout(() => {
                          setShapeMenuOpen(false);
                          shapeMenuCloseTimerRef.current = null;
                        }, HOVER_MENU_CLOSE_DELAY_MS);
                      }}
                    >
                      <div className="text-[14px] font-semibold text-token-primary">
                        形状
                      </div>
                      <div className="mt-2 text-[12px] font-semibold text-token-muted">
                        悬浮 - 展开菜单
                      </div>
                      <div className="mt-0.5 text-[12px] font-semibold text-token-muted">
                        点按 - 在画布放置
                      </div>
                      <div className="mt-2 h-px border-t border-token-subtle" />

                      <div className="mt-3 grid grid-cols-4 gap-3">
                        <button
                          type="button"
                          className="surface-inset h-12 rounded-[14px] border border-token-subtle hover:opacity-90"
                          title={CANVAS_SHAPE_LABEL_MAP.rect}
                          aria-label={CANVAS_SHAPE_LABEL_MAP.rect}
                          onClick={() => {
                            setShapeMenuOpen(false);
                            setActiveTool('select');
                            setPlacing({ kind: 'shape', shapeType: 'rect' });
                            stageRef.current?.focus();
                          }}
                        />
                        <button
                          type="button"
                          className="surface-inset h-12 rounded-full border border-token-subtle hover:opacity-90"
                          title={CANVAS_SHAPE_LABEL_MAP.circle}
                          aria-label={CANVAS_SHAPE_LABEL_MAP.circle}
                          onClick={() => {
                            setShapeMenuOpen(false);
                            setActiveTool('select');
                            setPlacing({ kind: 'shape', shapeType: 'circle' });
                            stageRef.current?.focus();
                          }}
                        />
                        <button
                          type="button"
                          className="surface-inset h-12 rounded-[14px] border border-token-subtle hover:opacity-90"
                          style={{ clipPath: 'polygon(50% 15%, 10% 85%, 90% 85%)' }}
                          title={CANVAS_SHAPE_LABEL_MAP.triangle}
                          aria-label={CANVAS_SHAPE_LABEL_MAP.triangle}
                          onClick={() => {
                            setShapeMenuOpen(false);
                            setActiveTool('select');
                            setPlacing({ kind: 'shape', shapeType: 'triangle' });
                            stageRef.current?.focus();
                          }}
                        />
                        <button
                          type="button"
                          className="surface-inset h-12 rounded-[14px] border border-token-subtle hover:opacity-90"
                          style={{ clipPath: 'polygon(50% 10%, 61% 38%, 90% 38%, 66% 56%, 76% 86%, 50% 68%, 24% 86%, 34% 56%, 10% 38%, 39% 38%)' }}
                          title={CANVAS_SHAPE_LABEL_MAP.star}
                          aria-label={CANVAS_SHAPE_LABEL_MAP.star}
                          onClick={() => {
                            setShapeMenuOpen(false);
                            setActiveTool('select');
                            setPlacing({ kind: 'shape', shapeType: 'star' });
                            stageRef.current?.focus();
                          }}
                        />
                      </div>
                                          </DropdownMenu.Content>
                  </DropdownMenu.Portal>
                </DropdownMenu.Root>
              </div>

              {/* 文字 */}
              <button
                type="button"
                className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft"
                title="文字（T）"
                aria-label="文字"
                disabled={!workspaceReady}
                onClick={() => {
                  if (!canEditCanvas()) return;
                  setActiveTool('select');
                  setPlacing({ kind: 'text' });
                  stageRef.current?.focus();
                }}
              >
                <Type size={18} />
              </button>

              {/* 分隔线（图1 中间那根杠）：区分“编辑工具”与“生成器/媒体” */}
              <div className="my-1 h-px border-t border-token-subtle" aria-hidden="true" />

              {/* 图像生成器 */}
              <button
                type="button"
                className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft"
                title="图像生成器（A）"
                aria-label="图像生成器"
                disabled={!workspaceReady}
                onClick={() => {
                  if (!canEditCanvas()) return;
                  // 允许创建多个"生成器区域"：每次点击都新建一个（不覆盖旧的）
                  const w = 1024;
                  const h = 1024;
                  const near = stageCenterWorld();
                  const key = `generator_${Date.now()}`;
                  setCanvas((prev) => {
                    const existingRects = occupiedRects(prev);
                    const pos = findNearestFreeTopLeft(existingRects, w, h, near);
                    const next: CanvasImageItem = {
                      key,
                      kind: 'generator',
                      createdAt: Date.now(),
                      prompt: CANVAS_GENERATOR_LABEL,
                      src: '',
                      status: 'done',
                      x: pos.x,
                      y: pos.y,
                      w,
                      h,
                    };
                    focusKeyRef.current = { key, cx: pos.x + w / 2, cy: pos.y + h / 2, w, h };
                    return [next, ...prev].slice(0, 80);
                  });
                  setSelectionWithoutChip([key]); // generator 不需要 chip
                  requestAnimationFrame(() => {
                    const f = focusKeyRef.current;
                    if (!f || f.key !== key) return;
                    // 生成器区域固定缩放 30%，避免过大
                    if (f.w && f.h) {
                      animateCameraToFitRect({ x: f.cx - f.w / 2, y: f.cy - f.h / 2, w: f.w, h: f.h }, { maxZoom: 0.3 });
                    } else {
                      animateCameraToWorldCenter(f.cx, f.cy);
                    }
                  });
                  focusQuickComposer();
                }}
              >
                <ImagePlus size={18} />
              </button>

              {/* 手绘板 */}
              <button
                type="button"
                className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft"
                title="手绘板"
                aria-label="手绘板"
                onClick={() => setDrawingBoardOpen(true)}
              >
                <PenTool size={18} />
              </button>

              {/* 删除选中（放到底部） */}
              <button
                type="button"
                className="h-11 w-11 rounded-[14px] inline-flex items-center justify-center bg-transparent text-token-secondary transition-colors hover-bg-soft disabled:opacity-50 disabled:cursor-not-allowed"
                onClick={() => void confirmAndDeleteSelectedKeys([...selectedKeys])}
                disabled={!workspaceReady || selectedKeys.length === 0}
                title="删除选中"
                aria-label="删除选中"
              >
                <Trash size={18} />
              </button>
            </div>
          </div>

          {/* 底部缩略图条：你想要“开放世界”，默认不再显示；如未来需要可在这里恢复 */}

          <input
            ref={fileRef}
            type="file"
            className="hidden"
            accept="image/*"
            multiple
            disabled={!workspaceReady}
            onChange={(e) => {
              const fs = Array.from(e.currentTarget.files ?? []);
              e.currentTarget.value = '';
              void onUploadImages(fs);
            }}
          />
        </div>
          </div>

          {/* 移动端：底部工具栏 (替代隐藏的左侧工具栏) */}
          {isMobile && (
            <div className="surface-popover absolute left-1/2 bottom-3 z-40 inline-flex h-12 -translate-x-1/2 items-center gap-1 rounded-full px-1.5">
              {/* 手型工具 — 拖拽画布 */}
              <button
                type="button"
                onClick={() => { setActiveTool('hand'); setMobileShowChat(false); }}
                className={`h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full ${activeTool === 'hand' && !mobileShowChat ? 'bg-token-nested text-token-primary' : 'text-token-muted'}`}
                aria-label="拖拽画布"
              >
                <Hand size={18} />
              </button>
              {/* 选择工具 — 选中/移动图片 */}
              <button
                type="button"
                onClick={() => { setActiveTool('select'); setMobileShowChat(false); }}
                className={`h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full ${activeTool === 'select' && !mobileShowChat ? 'bg-token-nested text-token-primary' : 'text-token-muted'}`}
                aria-label="选择/移动"
              >
                <MousePointer2 size={18} />
              </button>
              <div className="h-5 w-px shrink-0 border-l border-token-subtle" />
              {/* 上传图片 */}
              <button
                type="button"
                onClick={() => openImageFilePicker()}
                className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full text-token-muted"
                aria-label="上传图片"
                disabled={!workspaceReady}
              >
                <ImagePlus size={18} />
              </button>
              {/* 手绘板 */}
              <button
                type="button"
                onClick={() => setDrawingBoardOpen(true)}
                className="h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full text-token-muted"
                aria-label="手绘板"
              >
                <PenTool size={18} />
              </button>
              <div className="h-5 w-px shrink-0 border-l border-token-subtle" />
              {/* 聊天面板切换 */}
              <button
                type="button"
                onClick={() => setMobileShowChat((v) => !v)}
                className={`h-10 w-10 shrink-0 inline-flex items-center justify-center rounded-full ${mobileShowChat ? 'surface-action-accent' : 'text-token-muted'}`}
                aria-label={mobileShowChat ? '返回画布' : '打开聊天'}
              >
                <MessageSquare size={18} />
              </button>
            </div>
          )}

          {/* 右侧：浮动对话面板（液态大玻璃效果）— 移动端全屏覆盖 / 桌面端浮动 */}
          <div
            ref={chatPanelRef}
            className={`${isMobile ? 'surface-tone-dark absolute inset-0' : 'absolute top-3'} z-30 flex flex-col`}
            style={{
              // right / width 走同一组常量：图层面板要按它们算让位量，抄成两份必漂。
              right: isMobile ? undefined : CHAT_PANEL_INSET,
              width: isMobile ? '100%' : CHAT_PANEL_WIDTH,
              height: isMobile ? '100%' : 'calc(100% - 24px)',
              display: isMobile && !mobileShowChat ? 'none' : undefined,
              // 移动端：底部留出工具栏空间
              paddingBottom: isMobile ? 60 : undefined,
            }}
          >
            <div
              className={`flex h-full flex-col ${isMobile ? 'rounded-[18px] p-3' : 'surface-popover rounded-[14px] p-2.5'}`}
              style={isMobile
                ? {
                  background: 'rgba(24, 25, 31, 0.88)',
                  border: '1px solid rgba(255,255,255,0.14)',
                  boxShadow: '0 18px 48px rgba(0,0,0,0.42), inset 0 1px 0 rgba(255,255,255,0.08)',
                  backdropFilter: 'blur(22px) saturate(155%)',
                  WebkitBackdropFilter: 'blur(22px) saturate(155%)',
                }
                : undefined}
            >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-semibold text-token-primary">
                  Hi，我是你的 AI 设计师
                </div>
                {!isMobile && (
                  <div className="mt-0.5 text-[9px] leading-tight text-token-muted">
                    点画板图片即可选中，未来可作为图生图首帧。
                  </div>
                )}
              </div>
              <div className="flex items-center gap-0.5 shrink-0">
                <button
                  type="button"
                  onClick={() => setShowLogs(true)}
                  className="h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md text-token-muted transition-colors duration-200 hover-bg-soft"
                  aria-label="查看 LLM 日志"
                  title="查看 LLM 日志"
                >
                  <Eye size={14} />
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setDefectFlash(false);
                    useGlobalDefectStore.getState().openDialog();
                  }}
                  className="h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md text-token-muted transition-colors duration-200 hover-bg-soft"
                  aria-label="提交缺陷"
                  title="提交缺陷"
                >
                  <Bug size={14} className={defectFlash ? 'defect-submit-flash' : ''} />
                </button>
                <button
                  type="button"
                  onClick={() => void handleToggleAutoSubmit()}
                  disabled={!workspaceReady || savingAutoSubmit}
                  className={`h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md transition-colors duration-200 hover-bg-soft ${autoSubmitEnabled ? 'surface-action-success' : 'text-token-muted'}`}
                  aria-label={autoSubmitEnabled ? '投稿已开启（点击关闭）' : '投稿已关闭（点击开启）'}
                  title={autoSubmitEnabled ? '关闭自动投稿，并从作品广场撤回本工作区已投稿作品' : '投稿已关闭 — 点击开启后，仅新生成的图片会自动投稿'}
                >
                  <Send size={14} />
                </button>
                <button
                  type="button"
                  onClick={handleManualSubmit}
                  disabled={!workspaceReady || manualSubmitting}
                  className="surface-action-accent h-6 shrink-0 inline-flex items-center gap-1 rounded-md px-1.5 text-[11px] transition-colors duration-200 hover:opacity-90 disabled:opacity-50"
                  title="将当前画布上所有已生成的图片投稿到作品广场"
                >
                  <Send size={11} />
                  <span>{manualSubmitting ? '投稿中…' : '投稿当前'}</span>
                </button>
                {/* 移动端：关闭聊天面板按钮 */}
                {isMobile && (
                  <button
                    type="button"
                    onClick={() => setMobileShowChat(false)}
                    className="h-6 w-6 shrink-0 inline-flex items-center justify-center rounded-md text-token-muted transition-colors duration-200 hover-bg-soft"
                    aria-label="关闭聊天"
                  >
                    <ChevronDown size={14} />
                  </button>
                )}
              </div>
            </div>

            {(!input.trim() && messages.length === 0) ? (
              <div className="mt-2 grid gap-1.5">
                {templates.map((t) => (
                  <button
                    key={t.id}
                    type="button"
                    className="surface-row w-full rounded-[10px] border border-token-subtle px-2.5 py-2 text-left transition-colors"
                    onClick={() => {
                      const text = buildTemplate(t.id);
                      setInput(text);
                      requestAnimationFrame(() => inputRef.current?.focus());
                    }}
                  >
                    <div className="text-[11px] font-semibold text-token-primary">
                      {t.title}
                    </div>
                    <div className="mt-0.5 text-[9px] text-token-muted">
                      {t.desc}
                    </div>
                  </button>
                ))}
              </div>
            ) : null}

            <div ref={scrollRef} className="mt-2 flex-1 min-h-0 overflow-auto pr-1">
              <div ref={msgContentRef} className="space-y-1.5">
              {/* 向上滚动加载指示器 */}
              {hasMoreMessages ? (
                <div className="flex justify-center py-2">
                  <button
                    type="button"
                    className="surface-action rounded-full px-3 py-1 text-[10px] transition-colors hover:opacity-90"
                    onClick={() => void loadOlderMessages()}
                  >
                    {loadingMoreRef.current ? '加载中…' : '加载更早的消息'}
                  </button>
                </div>
              ) : null}
              {messages.map((m) => (
                <ChatMessageItem
                  key={m.id}
                  msg={m}
                  allMessages={messages}
                  canvas={canvas}
                  sizeToAspectMap={sizeToAspectMap}
                  onPreview={handleMsgPreview}
                  onRetry={handleMsgRetry}
                />
              ))}
              <div ref={bottomRef} />
              </div>
            </div>

            {error ? (
              <div className="mt-2 text-[10px] text-token-error">
                {error}
              </div>
            ) : null}

            <ImageGenerationCancelActions key={workspaceId || ''} items={workspaceReady ? canvas : []}
              onCancelled={(runId) => {
                if (workspaceIdRef.current !== workspaceId) return;
                setCanvas((prev) => prev.map((item) => item.runId === runId && item.status === 'running'
                  ? { ...item, status: 'error' as const, errorMessage: '已取消' } : item));
              }} />

            {!workspaceReady ? (
              <div role="status" className={`mt-2 text-[10px] text-token-muted ${booting ? 'animate-pulse' : ''}`}>
                {booting ? '画板正在恢复，完成后可编辑与提交；可先准备描述。' : '画板恢复未完成，请重新打开后再编辑；描述草稿仍可继续准备。'}
              </div>
            ) : null}

            {workspace?.emergenceWorkId ? (
              <PosterHandoff key={`handoff-${workspace.emergenceWorkId}`} workId={workspace.emergenceWorkId} asked={messages.some((m) => m.role === 'User')} onDraft={(request) => {
                // 用户已经写了东西就不放，免得把他的话和要求混在一起
                if (richComposerRef.current?.getPlainText().trim()) return;
                richComposerRef.current?.focus();
                window.setTimeout(() => richComposerRef.current?.insertText(request), 80);
              }} />
            ) : null}

            <div
              ref={inputPanelRef}
              onKeyDownCapture={(event) => {
                if (canEditCanvas() || event.key !== 'Enter' || event.shiftKey) return;
                const native = event.nativeEvent;
                if (composingRef.current || native.isComposing || native.keyCode === 229) return;
                if (!(event.target as HTMLElement).closest('[contenteditable="true"]')) return;
                // 必须先于 TwoPhase 的 confirmPending 和 Lexical 默认换行：拒绝发送不能改变草稿或引用状态。
                event.preventDefault();
                event.stopPropagation();
              }}
              className={`surface-inset relative mt-2 shrink-0 rounded-[12px] p-2 ${directPrompt ? 'border-token-subtle' : ''}`}
              style={isMobile
                ? {
                  background: 'rgba(34, 35, 42, 0.92)',
                  border: '1px solid rgba(255,255,255,0.14)',
                  backdropFilter: 'blur(18px) saturate(150%)',
                  WebkitBackdropFilter: 'blur(18px) saturate(150%)',
                }
                : undefined}
            >
              {/* 智能优化开启时：AUTO 徽章提示，表明 AI 正在自动优化提示词 */}
              {directPrompt ? (
                <div
                  className="absolute z-30 inline-flex items-center gap-1 rounded-full px-2 h-5 text-[10px] font-extrabold tracking-wide"
                  style={{
                    left: 12,
                    top: -10,
                    background: 'rgba(251,146,60,0.16)',
                    border: '1px solid rgba(251,146,60,0.42)',
                    color: 'var(--accent-fg-warning)',
                    boxShadow: '0 10px 28px rgba(0,0,0,0.35)',
                    pointerEvents: 'none',
                  }}
                >
                  <Sparkles size={12} className="shrink-0" />
                  AUTO
                </div>
              ) : null}

              {/* 两阶段选择：待确认计数提示 */}
              {pendingChipKeys.size > 0 ? (
                <div
                  className="absolute z-30 inline-flex items-center gap-1 rounded-full px-2 h-5 text-[10px] font-medium"
                  style={{
                    right: 12,
                    top: -10,
                    background: 'rgba(156, 163, 175, 0.16)',
                    border: '1px solid rgba(156, 163, 175, 0.42)',
                    color: 'rgba(156, 163, 175, 1)',
                    boxShadow: '0 10px 28px rgba(0,0,0,0.35)',
                  }}
                >
                  <span>待确认 {pendingChipKeys.size} 张</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      // 清除按钮：同时清除四个球和钩子
                      selectionManagerRef.current?.clear();
                    }}
                    style={{
                      marginLeft: 4,
                      padding: '1px 4px',
                      fontSize: 9,
                      background: 'rgba(156, 163, 175, 0.25)',
                      border: '1px solid rgba(156, 163, 175, 0.4)',
                      borderRadius: 3,
                      color: 'rgba(156, 163, 175, 1)',
                      cursor: 'pointer',
                    }}
                  >
                    清除
                  </button>
                </div>
              ) : null}

              {/* 两阶段选择富文本编辑器 - 内置容器点击确认 pending chips
                  注：已删除老代码的 selectedImagesForComposer chip 显示区域，
                  现在完全由 TwoPhaseRichComposer 内部管理 chip 显示 */}
              <TwoPhaseRichComposer
                ref={richComposerRef}
                placeholder="请输入你的设计需求（Enter 发送，Shift+Enter 换行）"
                imageOptions={imageOptions}
                onChange={(text) => {
                  activeComposerRef.current = 'right';
                  setInput(text);
                }}
                onSubmit={() => {
                  // IME 合成输入时不触发发送
                  if (composingRef.current || !canEditCanvas()) return false;
                  void onSendRich();
                  return true;
                }}
                onPasteImage={(file) => {
                  // 粘贴图片到文本框时，上传到画板（与画板粘贴行为一致）
                  const now = Date.now();
                  const type = (file.type || 'image/png').toLowerCase();
                  const ext = type.includes('png') ? 'png' : type.includes('jpeg') || type.includes('jpg') ? 'jpg' : type.includes('webp') ? 'webp' : 'png';
                  const name = (file.name && file.name.trim()) ? file.name : `clipboard_${now}.${ext}`;
                  const normalizedFile = new File([file], name, { type });
                  void onUploadImages([normalizedFile]);
                  return true;
                }}
                onPendingKeysChange={handlePendingKeysChange}
                style={{
                  paddingTop: composerMetaPadTop,
                }}
                minHeight={MIN_TA_HEIGHT}
                maxHeight={120}
              />

              {mentionOpen ? (
                <div
                  className="surface-popover absolute left-2 right-2 bottom-14 z-30 overflow-hidden rounded-[14px]"
                >
                  <div className="px-3 py-2 text-[12px] text-token-muted">
                    @ 提示（输入 @model / @vision / @ascii）
                  </div>
                  <div className="max-h-[220px] overflow-auto">
                    {(() => {
                      const q = mentionQuery || '';
                      const showModel = q === '' || 'model'.startsWith(q) || q.startsWith('m');
                      const showVision = q === '' || 'vision'.startsWith(q) || q.startsWith('v');
                      const showAscii = q === '' || 'ascii'.startsWith(q) || q.startsWith('a');
                      const visionModels: ModelWithSource[] = []; // 视觉模型通过 Gateway 自动调度，暂不支持 @mention 选择
                      const imageModels = enabledImageModels;
                      return (
                        <div className="p-2 space-y-2">
                          {showModel ? (
                            <div>
                              <div className="px-2 py-1 text-[11px] text-token-muted">
                                生图模型（强制）
                              </div>
                              {imageModels.length === 0 ? (
                                <div className="px-2 py-1.5 text-[12px] text-token-secondary">
                                  暂无启用的 isImageGen 模型（可在 LLM Gateway 控制台设置）
                                </div>
                              ) : (
                                imageModels.map((m) => (
                                    <button
                                      key={m.id}
                                      type="button"
                                      className="w-full rounded-[10px] px-2 py-1.5 text-left text-token-primary hover-bg-soft"
                                      onClick={() => {
                                        replaceMentionAtCursor(`@model(${m.modelName}) `);
                                      }}
                                    >
                                      <div className="text-[13px] font-semibold truncate">{m.name || m.modelName}</div>
                                      <div className="mt-0.5 text-[11px] text-token-muted">
                                        插入 @model(...) 标记（将覆盖模型偏好）
                                      </div>
                                    </button>
                                  ))
                              )}
                            </div>
                          ) : null}

                          {showVision ? (
                            <div>
                              <div className="px-2 py-1 text-[11px] text-token-muted">
                                视觉模型
                              </div>
                              {visionModels.length === 0 ? (
                                <div className="px-2 py-1.5 text-[12px] text-token-secondary">
                                  暂无启用的 isVision 模型（可在 LLM Gateway 控制台设置）
                                </div>
                              ) : (
                                visionModels.map((m) => (
                                  <button
                                    key={m.id}
                                    type="button"
                                    className="w-full rounded-[10px] px-2 py-1.5 text-left text-token-primary hover-bg-soft"
                                    onClick={() => {
                                      replaceMentionAtCursor(`@vision(${m.name || m.modelName}) `);
                                    }}
                                  >
                                    <div className="text-[13px] font-semibold truncate">{m.name || m.modelName}</div>
                                    <div className="mt-0.5 text-[11px] text-token-muted">
                                      插入 @vision(...) 标记
                                    </div>
                                  </button>
                                ))
                              )}
                            </div>
                          ) : null}

                          {showAscii ? (
                            <div>
                              <div className="px-2 py-1 text-[11px] text-token-muted">
                                字符画
                              </div>
                              <button
                                type="button"
                                className="w-full rounded-[10px] px-2 py-1.5 text-left text-token-primary hover-bg-soft"
                                onClick={() => {
                                  setMentionOpen(false);
                                  setMentionQuery('');
                                  setAsciiOpen(true);
                                }}
                              >
                                <div className="text-[13px] font-semibold">@ascii（生成字符画并插入）</div>
                                <div className="mt-0.5 text-[11px] text-token-muted">
                                  等宽字体预览，避免字符漂移
                                </div>
                              </button>
                            </div>
                          ) : null}
                        </div>
                      );
                    })()}
                  </div>
                </div>
              ) : null}

              <div className="mt-1 flex items-center justify-between gap-1.5">
                {/* 左侧：尺寸/比例选择器 */}
                <Popover.Root open={sizeSelectorOpen && (!isMobile || mobileShowChat)} onOpenChange={setSizeSelectorOpen}>
                  <Popover.Trigger asChild>
                  <button
                    type="button"
                    className={`inline-flex h-7 items-center gap-1 rounded-full px-2 text-[11px] font-semibold ${sizeSelectorOpen ? 'surface-action-accent' : 'surface-action'} ${currentModelSizesNotApplicable ? 'cursor-default opacity-70' : 'cursor-pointer'}`}
                    aria-label="尺寸比例"
                    title={currentModelSizesNotApplicable ? '该模型不提供尺寸选择' : '选择分辨率和比例'}
                    disabled={currentModelSizesNotApplicable}
                  >
                    {(() => {
                      if (currentModelSizesNotApplicable) {
                        return <span style={{ whiteSpace: 'nowrap' }}>自适应</span>;
                      }
                      const size = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                      const tier = detectTierFromSize(size);
                      // 优先使用后端返回的 aspectRatio，避免 GCD 计算偏差（如 1344x768 应该是 16:9 而不是 7:4）
                      const aspect = sizeToAspectMap.get(size.toLowerCase()) || detectAspectFromSize(size);
                      const tierLabel = tier === '4k' ? '4K' : tier === '2k' ? '2K' : '1K';
                      return (
                        <span style={{ whiteSpace: 'nowrap' }}>{tierLabel} · {aspect || '1:1'}</span>
                      );
                    })()}
                    {currentModelSizesNotApplicable ? null : (
                      <span className="text-[9px] text-token-muted">▾</span>
                    )}
                  </button>
                  </Popover.Trigger>

                  {/* 尺寸/比例 Popover */}
                  <Popover.Portal>
                      <Popover.Content
                        side="top"
                        align="end"
                        sideOffset={8}
                        collisionPadding={8}
                        className={`${isMobile ? 'surface-tone-dark ' : ''}surface-popover z-50 rounded-[14px] p-3`}
                        style={{
                          width: 'min(260px, calc(100vw - 16px))',
                          maxHeight: 'var(--radix-popover-content-available-height)',
                          minHeight: 0,
                          overflowY: 'auto',
                          overscrollBehavior: 'contain',
                        }}
                      >
                        {/* 分辨率（档位）- 只显示模型支持的分辨率 */}
                        {(() => {
                          const availableTiers = (['1k', '2k', '4k'] as const).filter((t) => ratiosByResolution[t].size > 0);
                          if (availableTiers.length === 0) return null;
                          return (
                            <>
                              <div className="mb-1.5 text-[11px] font-semibold text-token-muted">分辨率</div>
                              <div className="flex gap-1.5 mb-3">
                                {availableTiers.map((tier) => {
                                  const currentSize = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                                  const currentTier = detectTierFromSize(currentSize);
                                  const isSelected = currentTier === tier;
                                  const label = tier === '4k' ? '4K' : tier === '2k' ? '2K' : '1K';
                                  return (
                                    <button
                                      key={tier}
                                      type="button"
                                      className={`h-7 flex-1 rounded-[8px] text-[12px] font-semibold transition-colors ${isSelected ? 'surface-action-accent border' : 'surface-action'}`}
                                      style={{ color: isSelected ? 'var(--selection-text)' : 'var(--text-primary)' }}
                                      onClick={() => {
                                        // 优先使用后端返回的 aspectRatio
                                        const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
                                        const targetOpt = ratiosByResolution[tier].get(currentAspect);
                                        if (targetOpt) {
                                          setComposerSizeManual(targetOpt.size);
                                        } else {
                                          // 当前比例在目标分辨率不存在，选第一个
                                          const first = ratiosByResolution[tier].values().next().value;
                                          if (first) {
                                            setComposerSizeManual(first.size);
                                          }
                                        }
                                      }}
                                    >
                                      {label}
                                    </button>
                                  );
                                })}
                              </div>
                            </>
                          );
                        })()}

                        {/* 比例 */}
                        <div className="mb-1.5 text-[11px] font-semibold text-token-muted">Size</div>
                        <div className="grid grid-cols-4 gap-1.5">
                          {(() => {
                            const currentSize = composerSize ?? autoSizeForSelectedImage ?? imageGenSize;
                            const currentTier = detectTierFromSize(currentSize);
                            // 优先使用后端返回的 aspectRatio
                            const currentAspect = sizeToAspectMap.get(currentSize.toLowerCase()) || detectAspectFromSize(currentSize);
                            const ratios = ratiosByResolution[currentTier];

                            return Array.from(ratios.entries()).map(([ratio, opt]) => {
                              const isSelected = ratio === currentAspect;
                              const [rw, rh] = ratio.includes(':') ? ratio.split(':').map(Number) : [1, 1];
                              const aspectVal = rw && rh ? rw / rh : 1;
                              const iconW = aspectVal >= 1 ? 24 : Math.round(24 * aspectVal);
                              const iconH = aspectVal <= 1 ? 24 : Math.round(24 / aspectVal);
                              return (
                                <button
                                  key={ratio}
                                  type="button"
                                  className={`flex flex-col items-center justify-center gap-1 py-2 rounded-[8px] transition-colors ${isSelected ? 'surface-action-accent border' : 'surface-action'}`}
                                  style={{ color: isSelected ? 'var(--selection-text)' : 'var(--text-primary)' }}
                                  onClick={() => {
                                    setComposerSizeManual(opt.size);
                                    setSizeSelectorOpen(false);
                                  }}
                                >
                                  <div style={{ width: iconW, height: iconH, border: '1.5px solid currentColor', borderRadius: 3, opacity: 0.7 }} />
                                  <span className="text-[10px] font-medium">{ratio}</span>
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>

                {/* 右侧：模型偏好 + 水印 */}
                <div className="flex items-center gap-1.5">
                  {/* 模型名称 + 模型偏好下拉菜单 */}
                  <DropdownMenu.Root open={modelPrefOpen} onOpenChange={setModelPrefOpen}>
                    <DropdownMenu.Trigger asChild>
                      <button
                        type="button"
                        className="surface-action-accent inline-flex h-7 max-w-[140px] cursor-pointer items-center gap-1 truncate rounded-full px-2 text-[11px] font-medium transition-opacity hover:opacity-80"
                        aria-label="模型偏好"
                        title={effectiveModel ? `${effectiveModel.name || effectiveModel.modelName || ''} - 点击切换模型` : '选择模型'}
                      >
                        <VisualModelIcon model={effectiveModel} size={14} />
                        <span className="truncate">{effectiveModel?.name || '选择模型'}</span>
                        <span className="text-[8px] ml-0.5" style={{ opacity: 0.6 }}>▾</span>
                      </button>
                    </DropdownMenu.Trigger>
                    <DropdownMenu.Portal>
                      <DropdownMenu.Content
                        side="top"
                        align="end"
                        sideOffset={6}
                        className="surface-popover z-50 flex min-h-0 flex-col rounded-[16px] p-1.5"
                        style={{ width: isMobile ? 360 : VISUAL_MODEL_DESKTOP_MENU.width, padding: isMobile ? 6 : 0, maxWidth: 'calc(100vw - 16px)', maxHeight: isMobile ? 'var(--radix-dropdown-menu-content-available-height)' : `min(${VISUAL_MODEL_DESKTOP_MENU.maxHeight}px, var(--radix-dropdown-menu-content-available-height))` }}
                      >
                        {isMobile ? (<>
                        <div className="flex shrink-0 items-center justify-between gap-3 px-3 py-2">
                          <div className="min-w-0">
                            <div className="truncate text-[13px] font-semibold text-token-primary">
                              提示词模式
                            </div>
                            <div className="mt-0.5 text-[12px] text-token-muted">
                              {directPrompt
                                ? '智能优化：自动将输入改写为明确的英文生图提示词'
                                : '直连模式：跳过 AI 处理，直接将原始输入发给生图模型'}
                            </div>
                          </div>
                          <div className="flex items-center gap-2 shrink-0">
                            <span className="text-[12px] font-semibold" style={{ color: directPrompt ? 'var(--color-success, #22c55e)' : 'var(--text-secondary)' }}>
                              {directPrompt ? '智能优化' : '直连'}
                            </span>
                            <Switch
                              checked={directPrompt}
                              onCheckedChange={(v) => setDirectPrompt(v)}
                              ariaLabel="提示词模式"
                            />
                          </div>
                        </div>

                        </>) : null}

                        <VisualModelMenuHeading compact={!isMobile} count={allImageGenModels.length} />

                        <div className="min-h-0 overflow-auto p-1" style={{ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' }}>
                          {allImageGenModels.length === 0 ? (
                            <div className="rounded-[14px] px-3 py-4 text-center text-[12px] text-token-muted" style={{ border: '1px dashed var(--border-subtle)' }}>
                              {modelsError ? (
                                <>
                                  <div className="font-semibold" style={{ color: 'var(--color-danger, #f87171)' }}>模型网关连接异常</div>
                                  <div className="mt-1 leading-relaxed">{modelsError.message}</div>
                                  {modelsError.requestId ? <div className="mt-1 font-mono">请求编号：{modelsError.requestId}</div> : null}
                                </>
                              ) : '尚未开放业务模型，请管理员返回视觉创作首页，在“模型设置”中开放模型并指定默认项。'}
                              <button
                                type="button"
                                className="mt-3 inline-flex h-8 items-center gap-1.5 rounded-full border border-token-subtle px-3 text-[11px] font-medium text-token-secondary transition-colors hover-bg-soft disabled:cursor-not-allowed disabled:opacity-50"
                                onClick={() => void reloadImageGenModels()}
                                disabled={modelsLoading}
                              >
                                <RefreshCw size={12} className={modelsLoading ? 'animate-spin' : ''} />
                                {modelsLoading ? '正在加载目录' : '重新加载模型目录'}
                              </button>
                            </div>
                          ) : (
                            <div className={isMobile ? "space-y-1.5" : undefined}>
                              {allImageGenModels.map((m) => {
                                  const picked = (!modelPrefAuto && modelPrefModelId === m.id) || (modelPrefAuto && serverDefaultModel?.id === m.id);
                                  return (
                                    <button
                                      key={m.id}
                                      type="button"
                                      disabled={!m.enabled}
                                      aria-pressed={picked}
                                      className="w-full text-left rounded-[12px] px-3 py-3 hover-bg-soft disabled:opacity-70 disabled:cursor-not-allowed transition-colors"
                                      style={{
                                        padding: isMobile ? undefined : VISUAL_MODEL_DESKTOP_MENU.rowPadding,
                                        border: picked ? '1px solid var(--report-accent-border)' : '1px solid transparent',
                                        background: picked ? 'var(--report-accent-soft)' : 'transparent',
                                      }}
                                      onClick={() => {
                                        setModelPrefAuto(false);
                                        setModelPrefModelId(m.id);
                                        setModelPrefOpen(false);
                                      }}
                                    >
                                      <VisualModelOptionContent compact={!isMobile} model={m} selected={picked} />
                                    </button>
                                  );
                                })}
                            </div>
                          )}
                        </div>
                        {!isMobile && <VisualModelMenuControl label="优化提示词" description="开启后自动优化生图提示词；关闭后直接使用原始输入。业务模型不会静默切换，服务线路由网关管理。">
                          <Switch checked={directPrompt} onCheckedChange={setDirectPrompt} ariaLabel="提示词模式" />
                        </VisualModelMenuControl>}
                        <VisualModelMenuHint compact={!isMobile} />
                        {isMobile && <div className="shrink-0 px-3 pb-2 text-[10px] leading-relaxed text-token-muted-faint">
                          选择的是业务模型；实际服务线路由网关管理，不会静默切换到其他业务模型。
                        </div>}

                      </DropdownMenu.Content>
                    </DropdownMenu.Portal>
                  </DropdownMenu.Root>

                  {/* 风格统一按钮 */}
                  <Popover.Root open={stylePopoverOpen} onOpenChange={setStylePopoverOpen}>
                    <Popover.Trigger asChild>
                      <button
                        type="button"
                        className="h-7 w-7 rounded-full inline-flex items-center justify-center"
                        style={{
                          border: stylePromptActive ? '1px solid rgba(168, 85, 247, 0.45)' : '1px solid rgba(255,255,255,0.10)',
                          background: stylePromptActive ? 'rgba(168, 85, 247, 0.14)' : 'rgba(255,255,255,0.04)',
                          color: stylePromptActive ? 'rgba(192, 132, 252, 0.95)' : 'var(--text-secondary)',
                        }}
                        aria-label="风格统一"
                        title={stylePromptActive ? `风格统一: ${stylePrompt}` : '风格统一（为所有生图自动添加统一风格描述）'}
                        onClick={() => {
                          setStylePromptDraft(stylePrompt);
                          setStylePopoverOpen(true);
                        }}
                      >
                        <Palette size={14} />
                      </button>
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Content
                        side="top"
                        align="end"
                        sideOffset={8}
                        className="surface-popover z-50 w-[300px] rounded-[14px] p-3"
                        onOpenAutoFocus={(e) => e.preventDefault()}
                      >
                        <div className="mb-2 text-[12px] font-semibold text-token-secondary">
                          风格统一
                        </div>
                        <div className="mb-2 text-[10px] text-token-muted">
                          设置后，本工作区所有生图请求将自动附加风格描述
                        </div>

                        {/* 快捷预设 */}
                        <div className="flex flex-wrap gap-1 mb-2">
                          {[
                            { label: '水彩', value: '水彩画风格，柔和的色彩渐变，纸质纹理' },
                            { label: '赛博朋克', value: '赛博朋克风格，霓虹灯光，暗色调，未来科技感' },
                            { label: '扁平插画', value: '现代扁平插画风格，简洁几何形状，明快配色' },
                            { label: '油画', value: '古典油画风格，浓郁笔触，丰富层次感' },
                            { label: '极简', value: '极简主义风格，大量留白，克制的色彩' },
                            { label: '日式动漫', value: '日式动漫风格，精致线条，鲜艳色彩' },
                          ].map((preset) => (
                            <button
                              key={preset.label}
                              type="button"
                              className="h-5 px-2 rounded-full text-[10px] font-medium transition-colors hover-bg-soft"
                              style={{
                                border: stylePromptDraft === preset.value ? '1px solid rgba(168, 85, 247, 0.5)' : '1px solid rgba(255,255,255,0.12)',
                                background: stylePromptDraft === preset.value ? 'rgba(168, 85, 247, 0.15)' : 'rgba(255,255,255,0.04)',
                                color: stylePromptDraft === preset.value ? 'rgba(192, 132, 252, 0.95)' : 'rgba(255,255,255,0.60)',
                              }}
                              onClick={() => setStylePromptDraft(preset.value)}
                            >
                              {preset.label}
                            </button>
                          ))}
                        </div>

                        <textarea
                          className="prd-field min-h-[60px] max-h-[120px] w-full resize-none rounded-[8px] px-2.5 py-2 text-[12px] outline-none"
                          placeholder="如：水彩风格、暖色调、柔和光影..."
                          value={stylePromptDraft}
                          onChange={(e) => setStylePromptDraft(e.target.value)}
                          maxLength={500}
                        />

                        <div className="mt-2 flex items-center justify-between">
                          <span className="text-[10px] text-token-muted-faint">
                            {stylePromptDraft.trim().length}/500
                          </span>
                          <div className="flex gap-1.5">
                            {stylePromptActive ? (
                              <button
                                type="button"
                                className="h-6 px-2.5 rounded-full text-[11px] font-medium transition-colors hover-bg-soft"
                                style={{
                                  border: '1px solid rgba(239, 68, 68, 0.35)',
                                  background: 'rgba(239, 68, 68, 0.10)',
                                  color: 'var(--accent-fg-danger)',
                                }}
                                onClick={() => {
                                  if (!canEditCanvas()) return;
                                  setStylePrompt('');
                                  setStylePromptDraft('');
                                  setStylePopoverOpen(false);
                                  if (workspaceId) {
                                    void updateVisualAgentWorkspace({ id: workspaceId, stylePrompt: '' });
                                  }
                                }}
                                disabled={!workspaceReady}
                              >
                                清除
                              </button>
                            ) : null}
                            <button
                              type="button"
                              className="h-6 px-3 rounded-full text-[11px] font-semibold transition-colors"
                              style={{
                                background: stylePromptDraft.trim() ? 'rgba(168, 85, 247, 0.85)' : 'rgba(255,255,255,0.08)',
                                border: stylePromptDraft.trim() ? '1px solid rgba(168, 85, 247, 0.65)' : '1px solid rgba(255,255,255,0.12)',
                                color: stylePromptDraft.trim() ? 'rgba(255, 255, 255, 0.95)' : 'rgba(255,255,255,0.35)',
                              }}
                              disabled={!workspaceReady || !stylePromptDraft.trim()}
                              onClick={() => {
                                if (!canEditCanvas()) return;
                                const val = stylePromptDraft.trim();
                                setStylePrompt(val);
                                setStylePopoverOpen(false);
                                if (workspaceId) {
                                  void updateVisualAgentWorkspace({ id: workspaceId, stylePrompt: val });
                                }
                              }}
                            >
                              应用
                            </button>
                          </div>
                        </div>
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>

                  {/* 设置按钮 */}
                  <button
                    type="button"
                    className="h-7 w-7 rounded-full inline-flex items-center justify-center"
                    style={{
                      border: watermarkStatus.enabled ? '1px solid rgba(245, 158, 11, 0.35)' : '1px solid rgba(255,255,255,0.10)',
                      background: watermarkStatus.enabled ? 'rgba(245, 158, 11, 0.12)' : 'rgba(255,255,255,0.04)',
                      color: watermarkStatus.enabled ? 'rgba(245, 158, 11, 0.85)' : 'var(--text-secondary)',
                    }}
                    aria-label="设置"
                    title={watermarkStatus.enabled ? `设置 (水印: ${watermarkStatus.name || '已启用'})` : '设置'}
                    onClick={() => configDialogRef.current?.open()}
                  >
                    <Settings size={14} />
                  </button>

                  {(runningCount > 0 || pendingCount > 0) ? (
                    <div
                      className="surface-action inline-flex h-7 items-center rounded-full px-1.5 text-[9px]"
                      title="生成队列：运行中 / 排队"
                      aria-label="生成队列"
                    >
                      {runningCount}/{pendingCount}
                    </div>
                  ) : null}

                  {/* 发送按钮 */}
                  <button
                    type="button"
                    className="surface-action-accent inline-flex h-7 w-7 items-center justify-center rounded-full transition-all hover:brightness-110"
                    aria-label="发送"
                    disabled={!workspaceReady}
                    title="发送（Enter）"
                    onClick={() => void onSendRich()}
                  >
                    <Send size={14} />
                  </button>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>

      {/* 快捷操作栏 + 快捷编辑输入框 已移至 worldUiRef 层 */}

      {/* 图片右键菜单 */}
      {imgContextMenu.open ? (
        <div
          className="fixed inset-0 z-[9999]"
          onClick={() => setImgContextMenu((p) => ({ ...p, open: false }))}
          onContextMenu={(e) => {
            e.preventDefault();
            setImgContextMenu((p) => ({ ...p, open: false }));
          }}
        >
          <div
            className="surface-tone-dark absolute rounded-[12px] py-1.5 min-w-[170px] shadow-2xl"
            style={{
              ...glassTooltip,
              left: imgContextMenu.x,
              top: imgContextMenu.y,
              background: 'rgba(32,32,38,0.96)',
              border: '1px solid rgba(255,255,255,0.12)',
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              onClick={() => {
                const multiSelected = selectedKeys.length > 1;
                if (multiSelected) {
                  const items = canvas
                    .filter((it) => selectedKeys.includes(it.key) && it.src)
                    .map((it, idx) => ({ src: it.src, filename: it.prompt || `image_${idx + 1}` }));
                  void downloadAllAsZip(items, `visual-agent_${Date.now()}`);
                } else {
                  void downloadGeneratedImage(imgContextMenu.src, imgContextMenu.prompt || 'image');
                }
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <Download size={16} />
              {selectedKeys.length > 1 ? `下载 ${selectedKeys.length} 张图片` : '下载图片'}
            </button>
            {imgContextMenu.src ? (
              <button
                type="button"
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
                style={{ color: 'rgba(255,255,255,0.88)' }}
                onClick={() => {
                  void copyImageToClipboard(imgContextMenu.src);
                  setImgContextMenu((p) => ({ ...p, open: false }));
                }}
              >
                <Clipboard size={16} />
                复制到剪贴板
              </button>
            ) : null}
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              onClick={() => {
                if (selectedKeys.length > 1) {
                  const prompts = canvas
                    .filter((it) => selectedKeys.includes(it.key) && it.prompt)
                    .map((it) => it.prompt);
                  void copyToClipboard(prompts.join('\n'));
                } else {
                  void copyToClipboard(imgContextMenu.prompt || '');
                }
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <Copy size={16} />
              {selectedKeys.length > 1 ? `复制 ${selectedKeys.length} 条提示词` : '复制提示词'}
            </button>
            {imgContextMenu.src ? (
              <button
                type="button"
                className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
                style={{ color: 'rgba(255,255,255,0.88)' }}
                onClick={() => {
                  setPreview({ open: true, src: imgContextMenu.src, prompt: imgContextMenu.prompt });
                  setImgContextMenu((p) => ({ ...p, open: false }));
                }}
              >
                <Maximize2 size={16} />
                预览大图
              </button>
            ) : null}

            {/* 导出子菜单 */}
            {imgContextMenu.src ? (
              <>
                <div className="my-1.5 mx-2 h-px" style={{ background: 'rgba(255,255,255,0.12)' }} />
                <div className="group/export relative">
                  <button
                    type="button"
                    className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
                    style={{ color: 'rgba(255,255,255,0.88)' }}
                  >
                    <Share size={16} />
                    导出
                    <ChevronRight size={14} className="ml-auto opacity-50" />
                  </button>
                  <div
                    className="surface-tone-dark absolute left-full top-0 ml-1 rounded-[10px] py-1 min-w-[160px] shadow-2xl opacity-0 pointer-events-none group-hover/export:opacity-100 group-hover/export:pointer-events-auto transition-opacity duration-150"
                    style={{
                      ...glassTooltip,
                      background: 'rgba(32,32,38,0.96)',
                      border: '1px solid rgba(255,255,255,0.12)',
                    }}
                  >
                    <button
                      type="button"
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] font-medium hover-bg-soft transition-colors"
                      style={{ color: 'rgba(255,255,255,0.88)' }}
                      onClick={() => {
                        if (selectedKeys.length > 1) {
                          const items = canvas
                            .filter((it) => selectedKeys.includes(it.key) && it.src)
                            .map((it, idx) => ({ src: it.src, filename: it.prompt || `image_${idx + 1}` }));
                          void exportAllAsZip(items, `visual-agent_${Date.now()}`, 'png');
                        } else {
                          void exportImageAs(imgContextMenu.src, imgContextMenu.prompt || 'image', 'png');
                        }
                        setImgContextMenu((p) => ({ ...p, open: false }));
                      }}
                    >
                      <FileImage size={14} />
                      PNG
                    </button>
                    <button
                      type="button"
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] font-medium hover-bg-soft transition-colors"
                      style={{ color: 'rgba(255,255,255,0.88)' }}
                      onClick={() => {
                        if (selectedKeys.length > 1) {
                          const items = canvas
                            .filter((it) => selectedKeys.includes(it.key) && it.src)
                            .map((it, idx) => ({ src: it.src, filename: it.prompt || `image_${idx + 1}` }));
                          void exportAllAsZip(items, `visual-agent_${Date.now()}`, 'jpg');
                        } else {
                          void exportImageAs(imgContextMenu.src, imgContextMenu.prompt || 'image', 'jpg');
                        }
                        setImgContextMenu((p) => ({ ...p, open: false }));
                      }}
                    >
                      <FileImage size={14} />
                      JPG
                    </button>
                    <button
                      type="button"
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] font-medium hover-bg-soft transition-colors"
                      style={{ color: 'rgba(255,255,255,0.88)' }}
                      onClick={() => {
                        if (selectedKeys.length > 1) {
                          const items = canvas
                            .filter((it) => selectedKeys.includes(it.key) && it.src)
                            .map((it, idx) => ({ src: it.src, filename: it.prompt || `image_${idx + 1}` }));
                          void exportAllAsZip(items, `visual-agent_${Date.now()}`, 'svg');
                        } else {
                          void exportImageAs(imgContextMenu.src, imgContextMenu.prompt || 'image', 'svg');
                        }
                        setImgContextMenu((p) => ({ ...p, open: false }));
                      }}
                    >
                      <FileImage size={14} />
                      SVG
                    </button>
                    <button
                      type="button"
                      className="w-full flex items-center gap-2.5 px-3 py-1.5 text-[13px] font-medium hover-bg-soft transition-colors"
                      style={{ color: 'var(--text-primary)' }}
                      onClick={() => {
                        void exportAiLayeredPsd({
                          key: imgContextMenu.key,
                          src: imgContextMenu.src,
                          prompt: imgContextMenu.prompt || 'image',
                        });
                        setImgContextMenu((p) => ({ ...p, open: false }));
                      }}
                    >
                      <Layers size={14} />
                      PSD（AI 分层）
                    </button>
                  </div>
                </div>
              </>
            ) : null}

            {/* 分隔线 */}
            <div className="my-1.5 mx-2 h-px" style={{ background: 'rgba(255,255,255,0.12)' }} />

            {/* 图层操作 */}
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              disabled={!workspaceReady}
              onClick={() => {
                layerBringToFront();
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <ArrowUpToLine size={16} />
              置于顶层
              <span className="ml-auto text-[11px] opacity-50">Cmd+Shift+]</span>
            </button>
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              disabled={!workspaceReady}
              onClick={() => {
                layerMoveUp();
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <ChevronUp size={16} />
              上移一层
              <span className="ml-auto text-[11px] opacity-50">Cmd+]</span>
            </button>
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              disabled={!workspaceReady}
              onClick={() => {
                layerMoveDown();
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <ChevronDown size={16} />
              下移一层
              <span className="ml-auto text-[11px] opacity-50">Cmd+[</span>
            </button>
            <button
              type="button"
              className="w-full flex items-center gap-2.5 px-3 py-2 text-[14px] font-medium hover-bg-soft transition-colors"
              style={{ color: 'rgba(255,255,255,0.88)' }}
              disabled={!workspaceReady}
              onClick={() => {
                layerSendToBack();
                setImgContextMenu((p) => ({ ...p, open: false }));
              }}
            >
              <ArrowDownToLine size={16} />
              置于底层
              <span className="ml-auto text-[11px] opacity-50">Cmd+Shift+[</span>
            </button>
          </div>
        </div>
      ) : null}

      {/* 模型不可用 · 切换确认对话框（智能切换开启时出现；严格模式下不会到这里） */}
      <Dialog
        open={fallbackPrompt !== null}
        onOpenChange={(open) => {
          if (!open && fallbackPrompt) {
            // 对话框被关闭（蒙版/ESC）→ 视为取消
            fallbackPrompt.resolve('cancel');
          }
        }}
        title="当前模型不可用"
        maxWidth={460}
        content={
          fallbackPrompt ? (
            <div className="flex flex-col gap-3">
              <div className="text-[13px]" style={{ color: 'var(--text-primary)' }}>
                你选择的 <span className="font-semibold" style={{ color: 'rgba(165,180,252,0.95)' }}>{fallbackPrompt.original.label}</span> 当前被标记为不可用。
                {fallbackPrompt.suggestion ? (
                  <> 是否改用 <span className="font-semibold" style={{ color: 'rgba(74,222,128,0.95)' }}>{fallbackPrompt.suggestion.label}</span>？</>
                ) : (
                  <> 暂时没有其他可用模型可切换。</>
                )}
              </div>
              <div className="text-[11px]" style={{ color: 'var(--text-muted)' }}>
                在模型面板中可关闭「智能切换」进入严格模式，遇到不可用模型时直接按你选的发送、不再提示。
              </div>
              <div className="flex items-center justify-end gap-2 mt-1">
                <Button variant="secondary" size="sm" onClick={() => fallbackPrompt.resolve('cancel')}>
                  取消
                </Button>
                <Button variant="secondary" size="sm" onClick={() => fallbackPrompt.resolve('keep')}>
                  仍使用 {fallbackPrompt.original.label}
                </Button>
                {fallbackPrompt.suggestion ? (
                  <Button variant="primary" size="sm" onClick={() => fallbackPrompt.resolve('switch')}>
                    切换到 {fallbackPrompt.suggestion.label}
                  </Button>
                ) : null}
              </div>
            </div>
          ) : null
        }
      />

      <Dialog
        open={preview.open}
        onOpenChange={(open) => setPreview((p) => ({ ...p, open }))}
        title="图片预览"
        description="完整显示（不裁切）"
        maxWidth={1100}
        contentStyle={{ height: 'min(90vh, 880px)' }}
        content={
          <div className="h-full min-h-0 flex flex-col">
            <div className="flex items-center justify-end gap-2 pb-2">
              <Button variant="secondary" size="sm" onClick={() => void downloadGeneratedImage(preview.src, preview.prompt || 'image')} disabled={!preview.src}>
                <Download size={16} />
                下载
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void copyToClipboard(preview.prompt || '')} disabled={!preview.prompt}>
                <Copy size={16} />
                复制提示词
              </Button>
              <Button variant="secondary" size="sm" onClick={() => void copyToClipboard(preview.src || '')} disabled={!preview.src} title="复制图片 dataURL（或原始 URL）">
                <Copy size={16} />
                复制链接
              </Button>
              {preview.runId ? (
                <Button variant="secondary" size="sm" onClick={() => void copyToClipboard(preview.runId || '')} title="复制请求ID（用于后台日志排查）">
                  <Copy size={16} />
                  复制请求ID
                </Button>
              ) : null}
            </div>

            <div className="flex-1 min-h-0 overflow-auto rounded-[14px] p-3" style={{ border: '1px solid rgba(255,255,255,0.10)' }}>
              {preview.src ? (
                <div className="w-full h-full flex items-center justify-center">
                  <img
                    src={preview.src}
                    alt={cleanDisplayTitle(preview.prompt, 300) || '图片预览'}
                    className="block"
                    style={{ maxWidth: '100%', maxHeight: '100%', width: 'auto', height: 'auto', objectFit: 'contain' }}
                  />
                </div>
              ) : (
                <div className="h-full min-h-[220px] flex items-center justify-center text-sm" style={{ color: 'var(--text-muted)' }}>
                  （无图片）
                </div>
              )}
            </div>
          </div>
        }
      />

      <Dialog
        open={asciiOpen}
        onOpenChange={(open) => setAsciiOpen(open)}
        title="字符画"
        description="等宽字体预览；确认后会插入到输入框当前位置"
        maxWidth={920}
        contentStyle={{ height: 'min(86vh, 760px)' }}
        content={
          <div className="h-full min-h-0 flex flex-col gap-3">
            <textarea
              value={asciiSource}
              onChange={(e) => setAsciiSource(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
                  e.preventDefault();
                  e.currentTarget.select();
                }
              }}
              className="w-full min-h-[96px] resize-none rounded-[14px] px-3 py-2.5 text-sm outline-none"
              style={{ background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(255,255,255,0.10)', color: 'var(--text-primary)' }}
              placeholder="输入要生成字符画的内容（建议英文/数字；中文也可尝试但可能宽度不一致）"
            />
            <div
              className="flex-1 min-h-0 overflow-auto rounded-[14px] p-3"
              style={{ border: '1px solid rgba(255,255,255,0.10)', background: 'rgba(0,0,0,0.16)' }}
            >
              <pre
                className="text-[12px] leading-tight whitespace-pre"
                style={{
                  color: 'rgba(255,255,255,0.86)',
                  fontFamily:
                    'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
                  fontVariantLigatures: 'none',
                }}
              >
                {makeAsciiArt(asciiSource || 'ASCII')}
              </pre>
            </div>
            <div className="flex items-center justify-end gap-2">
              <Button variant="secondary" onClick={() => setAsciiOpen(false)}>
                取消
              </Button>
              <Button
                variant="primary"
                onClick={() => {
                  const art = makeAsciiArt(asciiSource || 'ASCII');
                  if (mentionAtPos != null) {
                    replaceMentionAtCursor(`@ascii\n${art}\n`);
                  } else {
                    insertAtCursor(`\n@ascii\n${art}\n`);
                  }
                  setAsciiOpen(false);
                  setAsciiSource('');
                }}
              >
                插入
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={textEdit.open}
        onOpenChange={(open) => setTextEdit((p) => ({ ...p, open }))}
        title="编辑文字"
        description="确认后会写入画布文本元素"
        maxWidth={640}
        content={
          <div className="h-full min-h-0 flex flex-col gap-3">
            <textarea
              value={textEdit.value}
              onChange={(e) => setTextEdit((p) => ({ ...p, value: e.target.value }))}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && (e.key === 'a' || e.key === 'A')) {
                  e.preventDefault();
                  e.currentTarget.select();
                  return;
                }
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                }
              }}
              className="w-full min-h-[120px] resize-none rounded-[14px] px-3 py-2.5 text-sm outline-none"
              style={{ background: 'rgba(0,0,0,0.18)', border: '1px solid rgba(255,255,255,0.10)', color: 'var(--text-primary)' }}
              placeholder="输入文本（Enter=确认，Shift+Enter=换行）"
            />
            <div className="flex items-center justify-end gap-2">
              <Button
                variant="secondary"
                onClick={() => {
                  setTextEdit({ open: false, key: '', value: '' });
                }}
              >
                取消
              </Button>
              <Button
                variant="primary"
                disabled={!workspaceReady}
                onClick={() => {
                  if (!canEditCanvas()) return;
                  const key = textEdit.key;
                  if (!key) {
                    setTextEdit({ open: false, key: '', value: '' });
                    return;
                  }
                  const val = String(textEdit.value ?? '').trim() || CANVAS_TEXT_LABEL;
                  setCanvas((prev) =>
                    prev.map((it) => (it.key === key ? { ...it, kind: 'text', text: val, prompt: val } : it))
                  );
                  setTextEdit({ open: false, key: '', value: '' });
                }}
              >
                确认
              </Button>
            </div>
          </div>
        }
      />

      <Dialog
        open={showLogs}
        onOpenChange={setShowLogs}
        title="LLM 调用日志 (Visual Agent)"
        maxWidth={1200}
        contentStyle={{ height: '80vh' }}
        content={
          <LlmLogsPanel
            embedded
            defaultAppKey="visual-agent"
            customApis={{
              getLogs: getVisualAgentLogsReal,
              getMeta: getVisualAgentLogsMetaReal,
              getDetail: getVisualAgentLogDetailReal,
            }}
          />
        }
      />
      </div>

      {/* 设置对话框 - 使用通用 ConfigManagementDialogBase */}
      <ConfigManagementDialogBase
        ref={configDialogRef}
        mineTitle="配置管理"
        mineDescription="水印设置"
        maxWidth={1200}
        showColumnDividers={false}
        columns={[
          {
            key: 'watermark',
            title: '水印设置',
            filterLabel: '水印',
            titleAction: (
              <Button variant="secondary" size="xs" onClick={() => watermarkPanelRef.current?.addSpec()}>
                <Plus size={14} />
                新增配置
              </Button>
            ),
            renderMineContent: () => (
              <WatermarkSettingsPanel
                ref={watermarkPanelRef}
                appKey="visual-agent"
                onStatusChange={handleWatermarkStatusChange}
                hideAddButton
                cardWidth={460}
              />
            ),
            loadMarketplace: async ({ keyword, sort }) => {
              const res = await listWatermarksMarketplace({ keyword, sort });
              return res.success && res.data?.items ? res.data.items : [];
            },
            renderMarketplaceCard: (config: MarketplaceWatermarkConfig, ctx: MarketplaceCardContext) => (
              <MarketplaceWatermarkCard
                key={config.id}
                config={config}
                ctx={ctx}
                onFork={async () => {
                  const res = await forkWatermark({ id: config.id });
                  if (res.success) {
                    toast.success('下载成功，已添加到「我的」');
                    return true;
                  }
                  return false;
                }}
              />
            ),
          } as ConfigColumn<MarketplaceWatermarkConfig>,
        ]}
      />

      {/* 快捷指令管理弹窗 */}
      <QuickActionConfigPanel
        open={quickActionDialogOpen}
        onOpenChange={setQuickActionDialogOpen}
        actions={diyQuickActions}
        onChange={setDiyQuickActions}
      />

      {/* 局部重绘蒙版编辑器 */}
      {inpaintTarget && inpaintTarget.src && (
        <MaskPaintCanvas
          imageSrc={inpaintTarget.originalSrc || inpaintTarget.src}
          imageWidth={inpaintTarget.naturalW || inpaintTarget.w || 1024}
          imageHeight={inpaintTarget.naturalH || inpaintTarget.h || 1024}
          onCancel={() => setInpaintTarget(null)}
          onConfirm={async (maskDataUri) => {
            if (!canEditCanvas()) return;
            const target = inpaintTarget;
            setInpaintTarget(null);
            // 弹出提示词输入
            const desc = await systemDialog.prompt({
              title: '局部重绘',
              message: '请输入重绘区域的描述',
              placeholder: '如：将这里替换为蓝色的天空',
            });
            if (!canEditCanvas()) return;
            if (!desc?.trim()) {
              toast.error('请输入重绘描述');
              return;
            }
            void executeQuickAction(desc.trim(), target, undefined, maskDataUri, '局部重绘');
          }}
        />
      )}

      {/* 手绘板 */}
      <DrawingBoardDialog
        open={drawingBoardOpen}
        onOpenChange={setDrawingBoardOpen}
        canSubmit={workspaceReady}
        onConfirm={async (dataUri, chatHistory, sizeHint) => {
          if (!canEditCanvas()) {
            toast.info('画板尚未恢复，草图已保留', '恢复完成后再提交；恢复失败时请重新打开画板。');
            return;
          }

          // 弹出提示词输入
          const desc = await systemDialog.prompt({
            title: '草图生成',
            message: '请描述你想基于这张草图生成的图片',
            placeholder: '如：一只猫坐在窗台上，水彩风格',
          });
          if (!canEditCanvas()) return;
          if (!desc?.trim()) {
            toast.error('请输入生成描述');
            return;
          }

          const pickedModel = effectiveModel;
          if (!pickedModel) {
            toast.error('暂无可用生图模型');
            return;
          }
          setDrawingBoardOpen(false);
          // 提交被接受后才关闭草图并同步对话；拒绝提交不能清空用户准备的内容。
          if (chatHistory.length > 0) {
            const chatSummary = chatHistory.map(m => `${m.role === 'user' ? '我' : 'AI'}: ${m.content.length > 200 ? m.content.slice(0, 200) + '…' : m.content}`).join('\n');
            pushMsg('User', `[手绘板对话]\n${chatSummary}`);
          }
          const modelPoolName = pickedModel?.name || pickedModel?.modelName || '';
          const sketchUserMsg = `[手绘板生图] ${desc.trim()}`;
          pushMsg('User', sketchUserMsg);
          // 后端消息会在上传后用 COS URL 重建
          let sketchMsgForBackend = sketchUserMsg;

          // 添加草图到画布（用于展示参考）
          const sketchKey = `sketch_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const near = stageCenterWorld();
          const sketchParsed = tryParseWxH(sizeHint);
          const sketchW = sketchParsed?.w ?? 640;
          const sketchH = sketchParsed?.h ?? 480;
          setCanvas(prev => [
            ...prev,
            {
              key: sketchKey,
              kind: 'image' as const,
              createdAt: Date.now(),
              prompt: `手绘草图: ${desc.trim()}`,
              src: dataUri,
              status: 'done' as const,
              syncStatus: 'pending' as const,
              syncError: null,
              w: sketchW,
              h: sketchH,
              naturalW: sketchW,
              naturalH: sketchH,
              x: near.x - sketchW / 2 - sketchW / 2 - 16,
              y: near.y - sketchH / 2,
            },
          ].slice(-60));

          // 上传草图作为资产
          const up = await uploadVisualAgentWorkspaceAsset({
            id: workspaceId,
            data: dataUri,
            prompt: `手绘草图: ${desc.trim()}`,
            width: sketchW,
            height: sketchH,
          });

          if (!up.success) {
            const msg = '草图上传失败：' + (up.error?.message || '未知错误');
            pushMsg('Assistant', buildGenErrorContent({ msg, prompt: desc.trim() }));
            return;
          }

          const assetSha256 = up.data.asset.sha256;
          const refSrc = up.data.asset.url || '';
          // 用 COS URL 重建后端消息（刷新后可直接展示草图缩略图）
          if (refSrc) {
            sketchMsgForBackend = `[手绘板生图] [IMG:${refSrc}|手绘草图] ${desc.trim()}`;
          }
          setCanvas(prev =>
            prev.map(x =>
              x.key === sketchKey
                ? { ...x, assetId: up.data.asset.id, sha256: up.data.asset.sha256, src: refSrc || x.src, syncStatus: 'synced' as const, syncError: null }
                : x
            )
          );

          // 生成占位
          const genKey = `sketch_gen_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
          const resolvedSize = sizeHint || imageGenSize;
          const parsedSize = tryParseWxH(resolvedSize);
          const genW = parsedSize?.w ?? 1024;
          const genH = parsedSize?.h ?? 1024;

          setCanvas(prev => [
            ...prev,
            {
              key: genKey,
              kind: 'image' as const,
              createdAt: Date.now(),
              prompt: desc.trim(),
              src: '',
              status: 'running' as const,
              w: genW,
              h: genH,
              x: near.x - genW / 2 + genW / 2 + 16,
              y: near.y - genH / 2,
            },
          ].slice(-60));
          // 不自动选中：这是系统替用户做的决定，而选中会在等待卡外面再套一圈蓝色选择框，
          // 和进度画框贴在一起（用户原话「这三个边框给用户感觉就挺累的」）。同上，见 4840 附近。

          // 创建生图任务
          try {
            const runRes = await createWorkspaceImageGenRun({
              id: workspaceId,
              input: {
                prompt: desc.trim(),
                targetKey: genKey,
                ...(pickedModel.id.startsWith('pool_')
                  ? { platformId: pickedModel.platformId, modelId: pickedModel.modelName }
                  : { configModelId: pickedModel.id }),
                size: resolvedSize,
                responseFormat: 'url',
                imageRefs: [
                  {
                    refId: 1,
                    assetSha256,
                    url: refSrc,
                    label: '手绘草图',
                  },
                ],
                expectedImageRefCount: 1,
                userMessageContent: sketchMsgForBackend,
              },
              idempotencyKey: `sketchRun_${workspaceId}_${genKey}`,
            });

            if (!runRes.success) {
              const msg = runRes.error?.message || '草图生图失败';
              setCanvas(prev => prev.map(x => x.key === genKey ? { ...x, status: 'error' as const } : x));
              pushMsg('Assistant', buildGenErrorContent({ msg, refSrc, prompt: desc.trim() }));
              return;
            }

            // 订阅 Run 事件流
            const runId = runRes.data.runId;
            setCanvas(prev => prev.map(x => x.key === genKey ? { ...x, runId } : x));
            persistRunIdImmediately(genKey, runId);
            const sketchAc = new AbortController();
            void streamImageGenRunWithRetry({
              runId,
              maxAttempts: 20,
              signal: sketchAc.signal,
              onEvent: (evt) => {
                const evData = String(evt.data ?? '').trim();
                if (!evData) return;
                let obj: unknown = null;
                try { obj = JSON.parse(evData); } catch { return; }
                const o = obj as ImageGenRunStreamPayload;
                const t = String(o.type ?? '');
                if (t === 'imageDone') {
                  const assetRaw = o.asset ?? null;
                  const asset = assetRaw
                    ? { id: String(assetRaw.id ?? ''), sha256: String(assetRaw.sha256 ?? ''), url: String(assetRaw.url ?? ''), originalUrl: String(assetRaw.originalUrl ?? ''), originalSha256: String(assetRaw.originalSha256 ?? '') }
                    : null;
                  const u = String(asset?.url ?? o.url ?? '');
                  const originalU = String(asset?.originalUrl || o.originalUrl || u || '');
                  const originalSha = String(asset?.originalSha256 || o.originalSha256 || asset?.sha256 || '');
                  if (!u) return;
                  setCanvas(prev => prev.map(x =>
                    x.key === genKey
                      ? { ...x, kind: 'image' as const, status: 'done' as const, src: u, originalSrc: originalU, assetId: (asset?.id || '').trim() || x.assetId, sha256: (asset?.sha256 || '').trim() || x.sha256, originalSha256: originalSha.trim() || x.originalSha256, requestedSize: String(o.requestedSize ?? '').trim() || x.requestedSize, effectiveSize: String(o.effectiveSize ?? '').trim() || x.effectiveSize, sizeAdjusted: o.sizeAdjusted === true, ratioAdjusted: o.ratioAdjusted === true, syncStatus: 'synced' as const, syncError: null }
                      : x
                  ));
                  pushMsg('Assistant', buildGenDoneContent({
                    src: u,
                    refSrc,
                    prompt: desc.trim(),
                    runId,
                    modelPool: modelPoolName,
                    logicalModelPublicId: String(o.logicalModelPublicId ?? '').trim()
                      || (pickedModel?.platformId === 'logical-model' ? pickedModel.modelName : undefined),
                    actualModel: String(o.modelId ?? '').trim() || undefined,
                    actualModelPool: String(o.modelGroupName ?? '').trim() || undefined,
                    effectiveSize: String(o.effectiveSize ?? '').trim() || undefined,
                    isAdaptive: o.isAdaptive === true,
                  }));
                } else if (t === 'imageError' || t === 'error') {
                  const msg = String(o.errorMessage ?? '草图生图失败');
                  setCanvas(prev => prev.map(x => x.key === genKey ? { ...x, status: 'error' as const, errorMessage: msg } : x));
                  pushMsg('Assistant', buildGenErrorContent({ msg, refSrc, prompt: desc.trim(), runId, modelPool: modelPoolName }));
                }
              },
            }).then(async () => {
              // SSE 流结束先查后端真实状态，避免代理 EOF / 重试耗尽时误标 error（后端可能仍在生成）。
              if ((canvasRef.current.find(x => x.key === genKey)?.status) !== 'running') return;
              let failMsg = '生成超时或连接中断，请重试';
              try {
                const res = await getImageGenRun({ runId, includeItems: true, includeImages: true });
                if (res.success && res.data?.run) {
                  const run = res.data.run;
                  if (run.status === 'Completed') {
                    const it = res.data.items?.find(i => i.url);
                    if (it?.url) {
                      const u = it.url;
                      setCanvas(prev => prev.map(x =>
                        x.key === genKey && x.status === 'running'
                          ? { ...x, status: 'done' as const, kind: 'image' as const, src: u, originalSrc: u, syncStatus: 'synced' as const }
                          : x
                      ));
                      return;
                    }
                    failMsg = '生成完成但无图片数据，请重试';
                  } else if (run.status === 'ScopedQueued' || run.status === 'Queued' || run.status === 'Running') {
                    return;
                  } else if (run.status === 'Failed' || run.status === 'Cancelled') {
                    const errItem = res.data.items?.find(i => i.errorMessage);
                    failMsg = run.status === 'Cancelled' ? '已取消' : (errItem?.errorMessage || '生成失败');
                  }
                }
              } catch {
                // 查询失败：沿用默认超时文案
              }
              setCanvas(prev => {
                const item = prev.find(x => x.key === genKey);
                if (item && item.status === 'running') {
                  pushMsg('Assistant', buildGenErrorContent({ msg: failMsg, refSrc, prompt: desc.trim(), modelPool: modelPoolName }));
                }
                return prev.map(x =>
                  x.key === genKey && x.status === 'running'
                    ? { ...x, status: 'error' as const, errorMessage: failMsg }
                    : x
                );
              });
            });
          } catch (e) {
            const msg = (e as Error).message || '草图生图异常';
            setCanvas(prev => prev.map(x => x.key === genKey ? { ...x, status: 'error' as const } : x));
            pushMsg('Assistant', buildGenErrorContent({ msg, refSrc, prompt: desc.trim() }));
          }
        }}
      />
    </div>
  );
}
