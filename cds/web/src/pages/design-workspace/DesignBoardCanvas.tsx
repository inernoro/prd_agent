/* CDS 设计 · 设计草稿（含多张纸张 Sheets）2D 多 HTML 沙箱画布、方案便签与流程连线、画框投票拍板、免登录签名分享、MCP 交接与多格式真导出工作台 */
import {
  Award,
  BookOpen,
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Compass,
  Copy,
  Download,
  Edit3,
  FileCode2,
  GitBranch,
  Globe,
  Grid2X2,
  Hand,
  Layers,
  LayoutGrid,
  Link2,
  Map as MapIcon,
  Maximize2,
  MessageSquare,
  Minus,
  MoreHorizontal,
  MousePointer,
  MousePointerClick,
  Play,
  Plus,
  RotateCcw,
  Rows3,
  Share2,
  SlidersHorizontal,
  StickyNote,
  ThumbsUp,
  Trash2,
  Undo2,
  Upload,
  X,
} from 'lucide-react';
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ComponentPropsWithoutRef,
  type DragEvent,
  type HTMLAttributes,
  type ReactNode,
} from 'react';
import { createPortal } from 'react-dom';
import { CdsGem } from '@/components/brand/CdsGem';
import { AgentAssistBar } from './AgentAssistBar';
import {
  BoardAllArtifactsView,
  type LinkedDesignBriefItem,
  type LinkedRequirementBriefItem,
} from './BoardAllArtifactsView';
import { BoardFrameThumb } from './BoardFrameThumb';
import {
  collectUnseenSheetFrameCodes,
  detectBackgroundSheetUpdates,
  evaluateBoardSheetsFreshness,
  markAllSheetsSeenInState,
  markSheetSeenInState,
  readBoardSheetSeenState,
  writeBoardSheetSeenState,
  type BackgroundSheetUpdateNotice,
  type BoardSheetSeenState,
} from './boardSheetFreshness';
import { RouteMotionCommit } from '@/components/layout/RouteMotion';
import { AnchoredPopover, useAnchoredPosition } from '@/components/ui/anchored-popover';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';

function BoardDialog({
  open,
  onOpenChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  children: ReactNode;
}) {
  if (typeof document === 'undefined') return open ? <>{children}</> : null;
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {children}
    </Dialog>
  );
}

function BoardDialogContent({
  className,
  children,
  frame,
  overlayClassName,
  ...props
}: ComponentPropsWithoutRef<typeof DialogContent>) {
  if (typeof document === 'undefined') {
    return (
      <div role="dialog" className={className} {...(props as HTMLAttributes<HTMLDivElement>)}>
        {children}
      </div>
    );
  }
  return (
    <DialogContent className={className} frame={frame} overlayClassName={overlayClassName} {...props}>
      {children}
    </DialogContent>
  );
}

function BoardDialogTitle({ children, className }: { children: ReactNode; className?: string }) {
  if (typeof document === 'undefined') return <h2 className={className}>{children}</h2>;
  return <DialogTitle className={className}>{children}</DialogTitle>;
}

function BoardDialogDescription({ children, className }: { children: ReactNode; className?: string }) {
  if (typeof document === 'undefined') return <p className={className}>{children}</p>;
  return <DialogDescription className={className}>{children}</DialogDescription>;
}
import { apiUrl } from '@/lib/api';
import { syncScrollEdgeFade } from '@/lib/scrollEdgeFade';
import {
  computeCenteredReelScrollLeft,
  createReelMotionController,
  type ReelMotionController,
} from './filmstripSmoothScroll';
import {
  GOVERNANCE_TIERS,
  PRIMARY_SYSTEM_FRAMEWORK_IDS,
  resolveFrameworkProfileById,
} from '../../../../src/shared/design-framework-profile';
import type {
  DesignFramework,
  DesignModuleRef,
  DesignSystem,
  DesignTeamGroup,
} from '../../../../src/shared/design-workspace';
import {
  BOARD_PINCH_MAX_STEP,
  activateBoardSheet,
  alignNotesToFrames,
  applyJsonCanvasDocument,
  canvasBoardSource,
  classifyBoardWheelEvent,
  cleanBoardSheetTitle,
  computeBoardPinchZoomStep,
  computeFrameMaxHeaderScale,
  computeNextGridFramePosition,
  computeNextPresentZoom,
  computeNextPresentZoomByRatio,
  createBoardWheelStreamState,
  defaultBoardSheetTitle,
  detectMacLikePlatform,
  ensureBoardSheets,
  ensureSafeRowVerticalClearance,
  extractBoardFramePreviewMeta,
  sameBoardSource,
  syncBoardSheetsFromActiveRoot,
  type BoardSource,
  type DesignBoardInputMode,
  arrangeBoardFrames,
  buildBoardFrameRuntimeBridge,
  buildBoardZipBytes,
  buildW3cDesignTokensJson,
  clampBoardCameraToContent,
  describeBoardLayoutMode,
  evaluateBoardCameraVisibility,
  formatBoardVisualTweakPatch,
  isDesignBoardLayoutMode,
  mergeParsedPortableBoards,
  parseBoardZipBytes,
  parsePortableDcHtml,
  resolveBoardComparePairs,
  resolveBoardFrameSrcDoc,
  resolveBoardSiblingFrameTarget,
  sanitizeBoardTags,
  summarizeBoardDeviceHint,
  toJsonCanvasDocument,
  toPortableDcHtml,
  type BoardElementMetrics,
  type BoardPickedElementSnapshot,
  type BoardProtoNavInput,
  type BoardVisualTweakItem,
  type DesignBoardComparePair,
  type DesignBoardEdge,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardLayoutMode,
  type DesignBoardNote,
  type DesignBoardShareRecord,
  type DesignBoardSheet,
  type JsonCanvasDocument,
  type OffscreenCompassDirection,
  type ParsedPortableBoard,
} from '../../../../src/shared/design-board';

export type BoardPanelKind =
  | ''
  | 'export'
  | 'share'
  | 'spec'
  | 'note'
  | 'frame-edit'
  | 'review'
  | 'sheets'
  | 'versions'
  | 'import';

export interface MapHostedPageListItem {
  siteId: string;
  title: string;
  description?: string;
  folder?: string | null;
  tags?: string[];
  url?: string;
  createdAt?: string;
}

const PREFERRED_LAYOUT_STORAGE_KEY = 'cds-board-preferred-layout';
const PREFERRED_INPUT_MODE_STORAGE_KEY = 'cds-board-input-mode';
const BOARD_CAMERA_STORAGE_PREFIX = 'cds-board-camera:';
const MAP_ORIGIN_STORAGE_KEY = 'cds-board-map-origin';

export function readPreferredBoardInputMode(): DesignBoardInputMode {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(PREFERRED_INPUT_MODE_STORAGE_KEY);
      if (saved === 'auto' || saved === 'trackpad' || saved === 'mouse') {
        return saved;
      }
    }
  } catch {
    /* ignore storage access restriction */
  }
  return 'auto';
}

function savePreferredBoardInputMode(mode: DesignBoardInputMode): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(PREFERRED_INPUT_MODE_STORAGE_KEY, mode);
    }
  } catch {
    /* ignore storage access restriction */
  }
}

interface WebKitGestureEvent extends Event {
  readonly scale?: number;
  readonly rotation?: number;
  readonly clientX?: number;
  readonly clientY?: number;
}

function readStoredPreferredBoardLayout(): DesignBoardLayoutMode | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved =
        window.localStorage.getItem(PREFERRED_LAYOUT_STORAGE_KEY) ??
        window.localStorage.getItem('cds.design.board.preferred-layout');
      if (isDesignBoardLayoutMode(saved)) {
        return saved;
      }
    }
  } catch {
    /* ignore storage access restriction */
  }
  return null;
}

export function readPreferredBoardLayout(
  fallback: DesignBoardLayoutMode = 'grid',
): DesignBoardLayoutMode {
  return readStoredPreferredBoardLayout() ?? (fallback || 'grid');
}

function savePreferredBoardLayout(mode: DesignBoardLayoutMode | null): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      if (mode) {
        window.localStorage.setItem(PREFERRED_LAYOUT_STORAGE_KEY, mode);
        window.localStorage.setItem('cds.design.board.preferred-layout', mode);
      } else {
        window.localStorage.removeItem(PREFERRED_LAYOUT_STORAGE_KEY);
        window.localStorage.removeItem('cds.design.board.preferred-layout');
      }
    }
  } catch {
    /* ignore storage access restriction */
  }
}

interface SavedBoardCamera {
  x: number;
  y: number;
  zoom: number;
}

const MIN_CANVAS_ZOOM = 0.05;
const MAX_CANVAS_ZOOM = 2;

function readSavedBoardCamera(
  projectId: string,
  boardId: string,
  sheetId?: string,
): SavedBoardCamera | null {
  try {
    if (typeof window !== 'undefined' && window.localStorage && projectId && boardId) {
      const sheetKey = sheetId
        ? `${BOARD_CAMERA_STORAGE_PREFIX}${projectId}:${boardId}:${sheetId}`
        : '';
      const raw =
        (sheetKey ? window.localStorage.getItem(sheetKey) : null) ??
        (!sheetId || sheetId === 'sheet-1'
          ? window.localStorage.getItem(`${BOARD_CAMERA_STORAGE_PREFIX}${projectId}:${boardId}`)
          : null);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Partial<SavedBoardCamera>;
      if (
        typeof parsed.x === 'number' &&
        Number.isFinite(parsed.x) &&
        typeof parsed.y === 'number' &&
        Number.isFinite(parsed.y) &&
        typeof parsed.zoom === 'number' &&
        Number.isFinite(parsed.zoom) &&
        parsed.zoom >= MIN_CANVAS_ZOOM &&
        parsed.zoom <= 2.5
      ) {
        return { x: parsed.x, y: parsed.y, zoom: parsed.zoom };
      }
    }
  } catch {
    /* ignore storage parse error */
  }
  return null;
}

function saveBoardCamera(
  projectId: string,
  boardId: string,
  cam: SavedBoardCamera,
  sheetId?: string,
): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage && projectId && boardId) {
      const suffix = sheetId ? `:${sheetId}` : '';
      window.localStorage.setItem(
        `${BOARD_CAMERA_STORAGE_PREFIX}${projectId}:${boardId}${suffix}`,
        JSON.stringify({
          x: Math.round(cam.x),
          y: Math.round(cam.y),
          zoom: Number(cam.zoom.toFixed(4)),
        }),
      );
    }
  } catch {
    /* ignore storage quota error */
  }
}

function clearSavedBoardCamera(projectId: string, boardId: string, sheetId?: string): void {
  try {
    if (typeof window !== 'undefined' && window.localStorage && projectId && boardId) {
      if (sheetId) {
        window.localStorage.removeItem(`${BOARD_CAMERA_STORAGE_PREFIX}${projectId}:${boardId}:${sheetId}`);
      }
      if (!sheetId || sheetId === 'sheet-1') {
        window.localStorage.removeItem(`${BOARD_CAMERA_STORAGE_PREFIX}${projectId}:${boardId}`);
      }
    }
  } catch {
    /* ignore storage access error */
  }
}

export type BoardSaveStatus = 'idle' | 'saving' | 'saved' | 'error';

export interface BoardUpdateOptions {
  immediate?: boolean;
}

export interface BoardFrameDecisionInput {
  action: 'vote' | 'comment' | 'select-winner' | 'promote-requirement';
  sheetId?: string;
  comment?: string;
  visualPatch?: { tweaks: BoardVisualTweakItem[]; intentNote?: string };
  winner?: boolean;
  designKey?: string;
  title?: string;
}

export interface BoardShareCreationResult {
  share: DesignBoardShareRecord;
  token?: string;
  sharePath?: string;
}

function isOfflineSandboxHost(): boolean {
  return (
    typeof window !== 'undefined' &&
    (Boolean(window.location?.hostname?.endsWith('.invalid')) ||
      window.location?.protocol === 'about:' ||
      window.location?.origin === 'null' ||
      Boolean(typeof document !== 'undefined' && document?.querySelector?.('meta[name="cds-prototype-build"]')))
  );
}

/**
 * 浏览器本地离线 2x PNG 光栅化兜底（当处于离线原型沙箱或服务端未启用快照接口时，生成真实 2x PNG 二进制）
 */
async function renderBrowser2xBoardPngBlob(
  board: DesignBoardEntry,
  background: 'dots' | 'solid',
  singleFrame?: DesignBoardFrame,
): Promise<Blob> {
  const frames = singleFrame ? [singleFrame] : board.frames;
  const notes = singleFrame
    ? (board.notes ?? []).filter(n => n.linkedFrameId === singleFrame.id)
    : board.notes ?? [];

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of frames) {
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.width);
    maxY = Math.max(maxY, f.y + f.height + 84);
  }
  for (const n of notes) {
    minX = Math.min(minX, n.x);
    minY = Math.min(minY, n.y);
    maxX = Math.max(maxX, n.x + n.width);
    maxY = Math.max(maxY, n.y + n.height);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 960;
    maxY = 640;
  }

  const pad = 44;
  const topHeader = 54;
  const logicalW = Math.min(2400, Math.max(540, Math.round(maxX - minX + pad * 2)));
  const logicalH = Math.min(1800, Math.max(460, Math.round(maxY - minY + pad * 2 + topHeader)));
  const scale = 2; // 2x Retina PNG

  const canvas = document.createElement('canvas');
  canvas.width = logicalW * scale;
  canvas.height = logicalH * scale;
  const ctx = canvas.getContext('2d')!;
  ctx.scale(scale, scale);

  // Background
  ctx.fillStyle = background === 'solid' ? '#f6f5f0' : '#efede7';
  ctx.fillRect(0, 0, logicalW, logicalH);
  if (background === 'dots') {
    ctx.fillStyle = 'rgba(28, 25, 23, 0.14)';
    for (let y = 16; y < logicalH; y += 24) {
      for (let x = 16; x < logicalW; x += 24) {
        ctx.beginPath();
        ctx.arc(x, y, 1.25, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  const ox = pad - minX;
  const oy = pad + topHeader - minY;

  // Board Header Capsule
  ctx.fillStyle = '#ffffff';
  ctx.strokeStyle = 'rgba(28, 25, 23, 0.16)';
  ctx.lineWidth = 1;
  ctx.beginPath();
  ctx.roundRect(24, 16, Math.min(logicalW - 48, 520), 34, 17);
  ctx.fill();
  ctx.stroke();
  ctx.fillStyle = '#1c1917';
  ctx.font = '700 9.75pt Inter, system-ui, sans-serif';
  ctx.fillText(`${board.id} · ${board.title} (2x PNG 评审快照)`, 38, 37);

  // Notes
  for (const note of notes) {
    const nx = note.x + ox;
    const ny = note.y + oy;
    ctx.fillStyle = '#faf9f5';
    ctx.strokeStyle = 'rgba(28, 25, 23, 0.18)';
    ctx.beginPath();
    ctx.roundRect(nx, ny, note.width, note.height, 12);
    ctx.fill();
    ctx.stroke();
    ctx.fillStyle = '#1c1917';
    ctx.font = '700 9pt Inter, system-ui, sans-serif';
    ctx.fillText(note.title.slice(0, 34), nx + 12, ny + 22);
    ctx.fillStyle = '#57534e';
    ctx.font = '500 8.25pt Inter, system-ui, sans-serif';
    if (note.definition) ctx.fillText(`定义：${note.definition.slice(0, 38)}`, nx + 12, ny + 44);
    if (note.approach) ctx.fillText(`做法：${note.approach.slice(0, 38)}`, nx + 12, ny + 64);
    if (note.tradeoff) ctx.fillText(`代价：${note.tradeoff.slice(0, 38)}`, nx + 12, ny + 84);
  }

  // Frames
  for (const frame of frames) {
    const fx = frame.x + ox;
    const fy = frame.y + oy;
    const isWin = board.winnerFrameId === frame.id;
    ctx.fillStyle = '#ffffff';
    ctx.strokeStyle = isWin ? '#1c1917' : 'rgba(28, 25, 23, 0.16)';
    ctx.lineWidth = isWin ? 1.6 : 1;
    ctx.beginPath();
    ctx.roundRect(fx, fy, frame.width, 32, 8);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#1c1917';
    ctx.font = '700 9pt Inter, system-ui, sans-serif';
    ctx.fillText(
      `${frame.code} · ${frame.title.slice(0, 22)}${isWin ? ' [已拍板]' : ''}`,
      fx + 10,
      fy + 20,
    );

    ctx.fillStyle = '#161618';
    ctx.strokeStyle = isWin ? '#1c1917' : 'rgba(28, 25, 23, 0.2)';
    ctx.beginPath();
    ctx.roundRect(fx, fy + 38, frame.width, frame.height, 16);
    ctx.fill();
    ctx.stroke();

    ctx.fillStyle = '#222226';
    ctx.beginPath();
    ctx.roundRect(fx + 16, fy + 58, frame.width - 32, 68, 12);
    ctx.fill();
    ctx.fillStyle = '#f4f4f5';
    ctx.font = '600 9.75pt Inter, system-ui, sans-serif';
    ctx.fillText(frame.title.slice(0, 28), fx + 28, fy + 86);
    ctx.fillStyle = '#a1a1aa';
    ctx.font = '500 8.25pt monospace';
    ctx.fillText(`${frame.file} · ${frame.width}x${frame.height}`, fx + 28, fy + 108);
  }

  return new Promise<Blob>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob) resolve(blob);
      else reject(new Error('PNG Blob 生成失败'));
    }, 'image/png');
  });
}

/**
 * 浏览器本地离线多页 PDF 讲义生成兜底（一帧一页标准 %PDF-1.4）
 */
function renderBrowserPdfBlob(board: DesignBoardEntry, singleFrame?: DesignBoardFrame): Blob {
  const frames = singleFrame ? [singleFrame] : board.frames;
  const esc = (s: string) =>
    s
      .replace(/[^\x20-\x7e]/g, '?')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  const objects: string[] = ['<< /Type /Catalog /Pages 2 0 R >>', ''];
  const pageNums: number[] = [];
  const fontObj = 3 + frames.length * 2;

  frames.forEach((f, idx) => {
    const pNum = 3 + idx * 2;
    const cNum = pNum + 1;
    pageNums.push(pNum);
    const isWin = board.winnerFrameId === f.id;
    const hLine = esc(
      `${board.id} | Page ${idx + 1}/${frames.length} | ${f.code} (${f.file}) [${f.width}x${f.height}]${isWin ? ' [WINNER]' : ''}`,
    );
    const stream = [
      '0.95 0.96 0.98 rg 24 24 794 547 re f',
      '0.09 0.11 0.16 rg 56 76 730 400 re f',
      `BT /F1 14 Tf 0.1 0.12 0.18 rg 44 534 Td (${hLine}) Tj ET`,
    ].join('\n');
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 842 595] /Resources << /Font << /F1 ${fontObj} 0 R >> >> /Contents ${cNum} 0 R >>`,
    );
    objects.push(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`);
  });
  objects[1] = `<< /Type /Pages /Kids [${pageNums.map(n => `${n} 0 R`).join(' ')}] /Count ${pageNums.length} >>`;
  objects.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');

  let pdf = '%PDF-1.4\n';
  const offsets = [0];
  objects.forEach((b, i) => {
    offsets.push(pdf.length);
    pdf += `${i + 1} 0 obj\n${b}\nendobj\n`;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (let i = 1; i < offsets.length; i++) {
    pdf += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return new Blob([pdf], { type: 'application/pdf' });
}

function resolveBoardFrameByCode(board: DesignBoardEntry, code?: string): DesignBoardFrame | null {
  if (code) {
    const hit = board.frames.find(
      f => f.code.toLowerCase() === code.toLowerCase() || f.id === code,
    );
    if (hit) return hit;
  }
  return board.frames[0] ?? null;
}

function resolveBoardNoteById(board: DesignBoardEntry, noteId?: string): DesignBoardNote | null {
  if (noteId) {
    const hit = (board.notes ?? []).find(n => n.id === noteId);
    if (hit) return hit;
  }
  return board.notes?.[0] ?? null;
}

const BOARD_HINT = '可直接点击画面内部按钮交互 · 支持键盘方向键切帧 · Esc 退出回 2D 草稿画布';

function computeAdaptiveGridStep(z: number): number {
  let step = 24 * z;
  while (step < 16) step *= 2;
  while (step > 48) step /= 2;
  return Number(step.toFixed(2));
}

type BoardGeometrySnapshot = {
  label: string;
  defaultLayout: DesignBoardLayoutMode | undefined;
  layoutMode: DesignBoardLayoutMode;
  preferredLayout: DesignBoardLayoutMode | null;
  deviceHint: string | undefined;
  camera?: { x: number; y: number; zoom: number };
  restoreCamera?: boolean;
  frames: Array<{ id: string; x: number; y: number; width: number; height: number; manualPos?: boolean }>;
  notes?: Array<{ id: string; x: number; y: number }>;
};

export type BoardGeometryHistoryState = {
  key: string;
  undo: BoardGeometrySnapshot[];
  redo: BoardGeometrySnapshot[];
  initialSizes?: Record<string, { width: number; height: number }>;
};

function hasBoardGeometryChange(
  prev: Pick<DesignBoardEntry, 'defaultLayout' | 'frames' | 'notes'>,
  next: Pick<DesignBoardEntry, 'defaultLayout' | 'frames' | 'notes'>,
): boolean {
  if ((prev.defaultLayout ?? '') !== (next.defaultLayout ?? '')) return true;
  if (prev.frames.length !== next.frames.length) return true;
  for (let i = 0; i < prev.frames.length; i += 1) {
    const a = prev.frames[i]!;
    const b = next.frames[i]!;
    if (
      a.id !== b.id ||
      Math.round(a.x) !== Math.round(b.x) ||
      Math.round(a.y) !== Math.round(b.y) ||
      Math.round(a.width) !== Math.round(b.width) ||
      Math.round(a.height) !== Math.round(b.height) ||
      Boolean(a.manualPos) !== Boolean(b.manualPos)
    ) {
      return true;
    }
  }
  const prevNotes = prev.notes ?? [];
  const nextNotes = next.notes ?? [];
  if (prevNotes.length !== nextNotes.length) return true;
  for (let i = 0; i < prevNotes.length; i += 1) {
    const a = prevNotes[i]!;
    const b = nextNotes[i]!;
    if (a.id !== b.id || Math.round(a.x) !== Math.round(b.x) || Math.round(a.y) !== Math.round(b.y)) {
      return true;
    }
  }
  return false;
}

function buildViewportWidthPresets(frame: DesignBoardFrame, initialWidth?: number): number[] {
  const base = initialWidth ?? frame.width;
  const raw =
    base >= 900
      ? [base, 768, 375]
      : base >= 560
        ? [base, 1440, 375]
        : [base, 430, 768, 1440];
  return Array.from(new Set(raw.filter(w => w >= 240 && w <= 2560)));
}

function cleanFrameDisplayTitle(code: string, rawTitle: string, orderIndex?: number): string {
  const trimmed = rawTitle.trim();
  let next = trimmed;
  const escaped = code.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (escaped) {
    next = next.replace(new RegExp(`^${escaped}(?:\\s*[·:\\-—]\\s*|\\s+)`, 'i'), '').trim() || next;
  }
  if (typeof orderIndex === 'number' && orderIndex >= 0) {
    const padded = String(orderIndex + 1).padStart(2, '0');
    const plain = String(orderIndex + 1);
    // 仅在存在两位数零补齐编号（如 "01 浅色" / "09 移动"）或显式分隔符（如 "1 · 概览"）时去重，
    // 保留自然标题里的裸数字（如 "1 分钟快速上手"）。
    const numPattern =
      orderIndex < 9
        ? new RegExp(`^(?:${padded}(?:\\s*[·:\\-—.]\\s*|\\s+)|${plain}\\s*[·:\\-—.]\\s*)`)
        : new RegExp(`^${plain}(?:\\s*[·:\\-—.]\\s*|\\s+)`);
    const strippedNum = next.replace(numPattern, '').trim();
    if (strippedNum) next = strippedNum;
  }
  return next || trimmed;
}

function injectBoardCanvasBridge(srcDoc: string, frameId: string): string {
  const bridge = buildBoardFrameRuntimeBridge('__cdsBoardBridge', frameId, 'data-cds-bridge-style');
  const lastBodyIdx = srcDoc.toLowerCase().lastIndexOf('</body>');
  if (lastBodyIdx >= 0) {
    return `${srcDoc.slice(0, lastBodyIdx)}${bridge}${srcDoc.slice(lastBodyIdx)}`;
  }
  return `${srcDoc}${bridge}`;
}

const MemoBoardFrameIframe = memo(
  function BoardFrameIframe({
    frame,
    interactive,
  }: {
    frame: DesignBoardFrame;
    interactive: boolean;
  }) {
    const usesDefaultDoc = !frame.html && !frame.template;
    const srcDoc = useMemo(
      () => injectBoardCanvasBridge(resolveBoardFrameSrcDoc(frame), frame.id),
      [
        frame.id,
        frame.html,
        frame.template,
        frame.code,
        frame.title,
        frame.file,
        usesDefaultDoc ? frame.width : 0,
        usesDefaultDoc ? frame.height : 0,
      ],
    );
    return (
      <iframe
        className="db-frame-iframe"
        title={`${frame.code} ${frame.title}`}
        sandbox="allow-scripts"
        referrerPolicy="no-referrer"
        srcDoc={srcDoc}
        style={{ pointerEvents: interactive ? 'auto' : 'none' }}
      />
    );
  },
  (prev, next) => {
    const usesDefault = !next.frame.html && !next.frame.template;
    return (
      prev.interactive === next.interactive &&
      prev.frame.id === next.frame.id &&
      prev.frame.html === next.frame.html &&
      prev.frame.template === next.frame.template &&
      prev.frame.code === next.frame.code &&
      prev.frame.title === next.frame.title &&
      prev.frame.file === next.frame.file &&
      (!usesDefault ||
        (prev.frame.width === next.frame.width && prev.frame.height === next.frame.height))
    );
  },
);

function isMobileBoardViewport(): boolean {
  if (typeof window === 'undefined') return false;
  return window.innerWidth < 768;
}

export function DesignBoardCanvas({
  projectId,
  boards,
  activeBoard: rawActiveBoard,
  frameworks = [],
  teams = [],
  linkedDesigns = [],
  linkedRequirement,
  initialFrameCode,
  initialNoteId,
  initialMinimapOpen = false,
  initialAllArtifactsOpen = false,
  onOverviewOpenChange,
  initialPresentScope = 'sheet',
  initialPresentView = 'slides',
  presentReturnToOverview = false,
  presentMode,
  fullscreenMode = true,
  embedMode = false,
  canWrite = true,
  canManageOwnership,
  canPromoteDesign,
  actorId = 'u-member',
  actorLabel = '成员',
  panel,
  onSelectBoard,
  onOpenPanel,
  onTogglePresent,
  onToggleFullscreen,
  onBackToLibrary,
  onOpenDesign,
  onOpenBrief,
  onUpdateBoard: rawOnUpdateBoard,
  saveStatus = 'idle',
  onForkBoard,
  onDecideFrame,
  onCreateShare,
  onRevokeShare,
  onCreateSheet,
  onUpdateSheet,
  onDeleteSheet,
  onSelectSheetUrl,
  onMergeDraft,
  onDeleteBoard,
  onImportFromMap,
  geometryHistoryRef: externalGeometryHistoryRef,
  geometryHistoryResetSeq = 0,
}: {
  projectId: string;
  boards: DesignBoardEntry[];
  activeBoard: DesignBoardEntry;
  frameworks?: DesignFramework[];
  teams?: DesignTeamGroup[];
  linkedDesigns?: LinkedDesignBriefItem[];
  linkedRequirement?: LinkedRequirementBriefItem;
  initialFrameCode?: string;
  initialNoteId?: string;
  initialMinimapOpen?: boolean;
  initialAllArtifactsOpen?: boolean;
  onOverviewOpenChange?: (open: boolean) => void;
  initialPresentScope?: 'all' | 'sheet';
  initialPresentView?: 'slides' | 'curtain';
  presentReturnToOverview?: boolean;
  presentMode: boolean;
  fullscreenMode?: boolean;
  embedMode?: boolean;
  canWrite?: boolean;
  canManageOwnership?: boolean;
  canPromoteDesign?: boolean;
  actorId?: string;
  actorLabel?: string;
  panel: BoardPanelKind;
  onSelectBoard: (boardId: string) => void;
  onOpenPanel: (next: BoardPanelKind) => void;
  onTogglePresent: (
    present: boolean,
    frameCode?: string,
    sheetId?: string,
    opts?: { scope?: 'all' | 'sheet'; fromOverview?: boolean; view?: 'slides' | 'curtain' },
  ) => void;
  onToggleFullscreen?: (fullscreen: boolean) => void;
  onBackToLibrary?: () => void;
  onOpenDesign: (designId: string) => void;
  onOpenBrief?: (designKey: string) => void;
  onUpdateBoard: (updated: DesignBoardEntry, options?: BoardUpdateOptions) => void;
  saveStatus?: BoardSaveStatus;
  onForkBoard?: (board: DesignBoardEntry) => void | Promise<void>;
  onDecideFrame?: (frameId: string, input: BoardFrameDecisionInput) => Promise<DesignBoardEntry | void>;
  onCreateShare?: (expiresInHours: number, label?: string) => Promise<BoardShareCreationResult | void>;
  onRevokeShare?: (shareId: string) => Promise<DesignBoardEntry | void>;
  onCreateSheet?: (title?: string, fromSheetId?: string) => Promise<DesignBoardEntry | void>;
  onUpdateSheet?: (
    sheetId: string,
    patch: { title?: string; activate?: boolean; order?: number },
  ) => Promise<DesignBoardEntry | void>;
  onDeleteSheet?: (sheetId: string) => Promise<DesignBoardEntry | void>;
  onSelectSheetUrl?: (sheetId: string) => void;
  onMergeDraft?: (sourceBoardId: string, deleteSource?: boolean) => Promise<DesignBoardEntry | void>;
  onDeleteBoard?: (boardId: string) => Promise<boolean | void>;
  onImportFromMap?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  geometryHistoryRef?: { current: BoardGeometryHistoryState | null };
  geometryHistoryResetSeq?: number;
}) {
  const rawDisplayedSheetId =
    rawActiveBoard.viewedSheetId ?? rawActiveBoard.sheetId ?? rawActiveBoard.activeSheetId;
  const [manuallyPositionedFrameIds, setManuallyPositionedFrameIds] = useState<Set<string>>(
    () => new Set(),
  );
  useEffect(() => {
    setManuallyPositionedFrameIds(prev => (prev.size > 0 ? new Set() : prev));
  }, [rawActiveBoard.id, rawDisplayedSheetId]);

  const activeBoard = useMemo<DesignBoardEntry>(() => {
    const safeFrames = ensureSafeRowVerticalClearance(
      rawActiveBoard.frames,
      manuallyPositionedFrameIds.size > 0 ? manuallyPositionedFrameIds : undefined,
    );
    const deltaByFrameId = new Map<string, number>();
    rawActiveBoard.frames.forEach((orig, idx) => {
      const aligned = safeFrames[idx];
      if (aligned && aligned.id === orig.id && aligned.y !== orig.y) {
        deltaByFrameId.set(orig.id, aligned.y - orig.y);
      }
    });
    if (deltaByFrameId.size === 0) return rawActiveBoard;
    const safeNotes = rawActiveBoard.notes?.length
      ? rawActiveBoard.notes.map(n => {
          const dy = n.linkedFrameId ? deltaByFrameId.get(n.linkedFrameId) : undefined;
          return dy ? { ...n, y: n.y + dy } : n;
        })
      : rawActiveBoard.notes;
    return {
      ...rawActiveBoard,
      frames: safeFrames,
      ...(safeNotes ? { notes: safeNotes } : {}),
    };
  }, [rawActiveBoard, manuallyPositionedFrameIds]);

  const activeBoardRef = useRef(activeBoard);
  activeBoardRef.current = activeBoard;
  const invalidateGeometryHistoryRef = useRef<() => void>(() => {});

  const commitGeometryBoardUpdate = useCallback(
    (updated: DesignBoardEntry, options?: BoardUpdateOptions) => {
      rawOnUpdateBoard(syncBoardSheetsFromActiveRoot(updated), options);
    },
    [rawOnUpdateBoard],
  );

  const onUpdateBoard = useCallback(
    (updated: DesignBoardEntry, options?: BoardUpdateOptions) => {
      if (hasBoardGeometryChange(activeBoardRef.current, updated)) {
        invalidateGeometryHistoryRef.current();
      }
      rawOnUpdateBoard(syncBoardSheetsFromActiveRoot(updated), options);
    },
    [rawOnUpdateBoard],
  );
  const stageRef = useRef<HTMLDivElement>(null);
  const gridLayerRef = useRef<HTMLDivElement>(null);
  const worldRef = useRef<HTMLDivElement>(null);
  const presentSpotlightRef = useRef<HTMLDivElement>(null);
  const activePresentTabRef = useRef<HTMLButtonElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [sheetPopoverOpen, setSheetPopoverOpen] = useState(false);
  const [sheetPopoverSort, setSheetPopoverSort] = useState<'recent' | 'order'>('recent');
  const [presentSheetMenuOpen, setPresentSheetMenuOpen] = useState(false);
  const [mobileMoreSheetOpen, setMobileMoreSheetOpen] = useState(false);
  const presentSheetMenuRef = useRef<HTMLDivElement>(null);
  const presentSheetPanelRef = useRef<HTMLDivElement>(null);
  const overviewPresentStartRef = useRef<{ sheetId: string; frameCode: string } | null>(null);
  const [allArtifactsOpen, setAllArtifactsOpenState] = useState(() => Boolean(initialAllArtifactsOpen));
  const allArtifactsOpenRef = useRef(allArtifactsOpen);
  allArtifactsOpenRef.current = allArtifactsOpen;
  const setAllArtifactsOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const prev = allArtifactsOpenRef.current;
      const resolved = typeof next === 'function' ? next(prev) : next;
      allArtifactsOpenRef.current = resolved;
      setAllArtifactsOpenState(resolved);
      if (resolved !== prev) onOverviewOpenChange?.(resolved);
    },
    [onOverviewOpenChange],
  );
  useEffect(() => {
    const next = Boolean(initialAllArtifactsOpen);
    allArtifactsOpenRef.current = next;
    setAllArtifactsOpenState(next);
  }, [initialAllArtifactsOpen]);
  const [inlineTitleEditing, setInlineTitleEditing] = useState(false);
  const [inlineTitleDraft, setInlineTitleDraft] = useState(rawActiveBoard.title);
  const inlineTitleComposingRef = useRef(false);
  const inlineTitleHandledRef = useRef(false);
  const sheetPopoverRef = useRef<HTMLDivElement>(null);
  const pendingFocusTargetRef = useRef<{ sheetId: string; frameCode: string } | null>(null);
  const [agentUpdateToast, setAgentUpdateToast] = useState<BackgroundSheetUpdateNotice | null>(null);
  const [pulsingFrameCodes, setPulsingFrameCodes] = useState<string[]>([]);
  const pulseTimerRef = useRef<number | null>(null);
  const resolveInitialBaselineIso = (board: DesignBoardEntry, preferredSheetId?: string): string => {
    const sheets = ensureBoardSheets(board);
    const active =
      (preferredSheetId ? sheets.find(s => s.id === preferredSheetId) : undefined) ??
      sheets.find(s => s.id === board.activeSheetId) ??
      sheets[0];
    return active?.updatedAt || board.updatedAt;
  };
  const [sheetSeenState, setSheetSeenState] = useState<BoardSheetSeenState>(() =>
    readBoardSheetSeenState(
      projectId,
      rawActiveBoard.id,
      resolveInitialBaselineIso(rawActiveBoard, rawDisplayedSheetId),
      actorId,
    ),
  );
  const prevBoardSyncRef = useRef<{
    boardId: string;
    revision: number;
    sheets: DesignBoardSheet[];
  }>({
    boardId: rawActiveBoard.id,
    revision: rawActiveBoard.revision ?? 1,
    sheets: ensureBoardSheets(rawActiveBoard),
  });

  const boardSessionKeyRef = useRef(`${projectId}:${rawActiveBoard.id}:${actorId}`);

  useEffect(() => {
    const nextSessionKey = `${projectId}:${rawActiveBoard.id}:${actorId}`;
    if (boardSessionKeyRef.current === nextSessionKey) return;
    boardSessionKeyRef.current = nextSessionKey;
    setInlineTitleDraft(rawActiveBoard.title);
    setInlineTitleEditing(false);
    setSheetPopoverOpen(false);
    allArtifactsOpenRef.current = Boolean(initialAllArtifactsOpen);
    setAllArtifactsOpenState(Boolean(initialAllArtifactsOpen));
    setAgentUpdateToast(null);
    setPulsingFrameCodes([]);
    setSheetSeenState(
      readBoardSheetSeenState(
        projectId,
        rawActiveBoard.id,
        resolveInitialBaselineIso(rawActiveBoard, rawDisplayedSheetId),
        actorId,
      ),
    );
    prevBoardSyncRef.current = {
      boardId: rawActiveBoard.id,
      revision: rawActiveBoard.revision ?? 1,
      sheets: ensureBoardSheets(rawActiveBoard),
    };
  }, [projectId, rawActiveBoard.id, actorId]);

  const [isMobile, setIsMobile] = useState(isMobileBoardViewport);
  const [mobileStageWidth, setMobileStageWidth] = useState<number>(() =>
    typeof window !== 'undefined'
      ? Math.max(180, Math.floor((document.documentElement?.clientWidth || window.innerWidth) - 28))
      : 347,
  );
  useEffect(() => {
    const syncMobile = () => setIsMobile(isMobileBoardViewport());
    syncMobile();
    window.addEventListener('resize', syncMobile);
    return () => {
      window.removeEventListener('resize', syncMobile);
    };
  }, []);
  useEffect(() => {
    setPresentSheetMenuOpen(false);
    setMobileMoreSheetOpen(false);
  }, [presentMode, rawActiveBoard.id, isMobile]);
  useEffect(() => {
    if (!presentSheetMenuOpen || isMobile) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && (presentSheetMenuRef.current?.contains(target) || presentSheetPanelRef.current?.contains(target))) {
        return;
      }
      setPresentSheetMenuOpen(false);
    };
    const onWindowBlur = () => setPresentSheetMenuOpen(false);
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('blur', onWindowBlur);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('blur', onWindowBlur);
    };
  }, [presentSheetMenuOpen, isMobile]);
  useEffect(() => {
    if (!isMobile || presentMode) return undefined;
    const measureMobileStage = () => {
      const el = stageRef.current;
      if (el && el.clientWidth >= 180) {
        const cs = window.getComputedStyle(el);
        const padX = (parseFloat(cs.paddingLeft) || 0) + (parseFloat(cs.paddingRight) || 0);
        const avail = Math.max(180, Math.floor(el.clientWidth - padX));
        setMobileStageWidth(prev => (prev === avail ? prev : avail));
        return;
      }
      const docW = document.documentElement?.clientWidth || window.innerWidth;
      const fallback = Math.max(180, Math.floor(docW - 28));
      setMobileStageWidth(prev => (prev === fallback ? prev : fallback));
    };
    measureMobileStage();
    window.addEventListener('resize', measureMobileStage);
    const el = stageRef.current;
    const ro =
      el && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => measureMobileStage())
        : null;
    if (el && ro) ro.observe(el);
    return () => {
      window.removeEventListener('resize', measureMobileStage);
      ro?.disconnect();
    };
  }, [isMobile, presentMode]);

  const [layoutMode, setLayoutMode] = useState<DesignBoardLayoutMode>(() =>
    activeBoard.defaultLayout || readPreferredBoardLayout('grid'),
  );
  const layoutModeRef = useRef<DesignBoardLayoutMode>(layoutMode);
  layoutModeRef.current = layoutMode;
  const [toolMode, setToolMode] = useState<'select' | 'hand' | 'connect'>('select');
  const [connectSourceId, setConnectSourceId] = useState<string | null>(null);
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [interactiveFrameId, setInteractiveFrameId] = useState<string | null>(null);
  const [tweakFrameId, setTweakFrameId] = useState<string | null>(null);
  const tweakFrameIdRef = useRef<string | null>(null);
  tweakFrameIdRef.current = tweakFrameId;
  const [pickedElement, setPickedElement] = useState<BoardPickedElementSnapshot | null>(null);
  const [tweaksByFrame, setTweaksByFrame] = useState<Record<string, BoardVisualTweakItem[]>>({});
  const [tweakIntentsByFrame, setTweakIntentsByFrame] = useState<Record<string, string>>({});
  const preDrillCamRef = useRef<{ x: number; y: number; zoom: number } | null>(null);
  const [hudToast, setHudToast] = useState<{ kbd?: string; msg: string } | null>(null);
  const hudTimerRef = useRef<number | null>(null);
  const lastInvZRef = useRef<number>(-1);
  const [presentFit, setPresentFit] = useState<'fit' | 'actual'>('fit');
  const [presentZoom, setPresentZoom] = useState<number>(1);
  const [presentScope, setPresentScope] = useState<'all' | 'sheet'>(() => initialPresentScope);
  useEffect(() => {
    setPresentScope(initialPresentScope);
  }, [initialPresentScope, presentMode, activeBoard.id]);
  const [reviewingSheetId, setReviewingSheetId] = useState<string | null>(null);
  const presentTheaterRef = useRef<HTMLElement | null>(null);
  const presentReelTrackRef = useRef<HTMLDivElement | null>(null);
  const reelMotionRef = useRef<ReelMotionController | null>(null);
  const reelLastKeyRef = useRef<string | null>(null);
  const reelLastScopeRef = useRef<'all' | 'sheet' | null>(null);
  const reelSuppressClickUntilRef = useRef<number>(0);
  const lastPointerRef = useRef<{ x: number; y: number } | null>(null);
  const [presentStageSize, setPresentStageSize] = useState<{ w: number; h: number }>({ w: 1280, h: 720 });
  const [zoom, setZoom] = useState(0.86);
  const [pan, setPan] = useState({ x: 48, y: 78 });
  const cameraRef = useRef({ x: 48, y: 78, zoom: 0.86 });
  const camAnimRafRef = useRef<number | null>(null);
  const inertiaRafRef = useRef<number | null>(null);
  const camSettleTimerRef = useRef<number | null>(null);
  const lastGridStepRef = useRef<number>(0);
  const lastGridOpRef = useRef<number>(-1);
  const zoomReadoutRef = useRef<HTMLSpanElement | null>(null);
  const userMovedCameraRef = useRef<boolean>(false);
  const [notesVisible, setNotesVisible] = useState<boolean>(() => panel === 'note');
  const notesVisibleRef = useRef<boolean>(notesVisible);
  notesVisibleRef.current = notesVisible;
  const dragRafRef = useRef<number | null>(null);
  const [draftGeometry, setDraftGeometry] = useState<{
    frames: Map<string, { x: number; y: number; width: number; height: number }>;
    notes: Map<string, { x: number; y: number }>;
  } | null>(null);
  const draftGeometryRef = useRef<{
    frames: Map<string, { x: number; y: number; width: number; height: number }>;
    notes: Map<string, { x: number; y: number }>;
  } | null>(null);
  const [snapY, setSnapY] = useState<number | null>(null);
  const [panning, setPanning] = useState(false);
  const [draggingFrame, setDraggingFrame] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const [marquee, setMarquee] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [multiSelectedIds, setMultiSelectedIds] = useState<string[]>([]);
  const [minimapOpen, setMinimapOpen] = useState(() => Boolean(initialMinimapOpen));
  const [offscreenDirection, setOffscreenDirection] = useState<OffscreenCompassDirection | null>(null);

  // Geometry Undo / Redo Stack (frame move, resize, auto-layout; owned by workspace ref across Present toggles)
  const currentUndoSheetKey = activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId ?? '';
  const geometryHistoryKey = `${projectId}:${activeBoard.id}:${currentUndoSheetKey}`;
  const geometryHistoryKeyRef = useRef(geometryHistoryKey);
  geometryHistoryKeyRef.current = geometryHistoryKey;
  const fallbackGeometryHistoryRef = useRef<BoardGeometryHistoryState | null>(null);
  const geometryHistoryHolderRef = useRef<{ current: BoardGeometryHistoryState | null }>(
    externalGeometryHistoryRef ?? fallbackGeometryHistoryRef,
  );
  geometryHistoryHolderRef.current = externalGeometryHistoryRef ?? fallbackGeometryHistoryRef;

  const readActiveHistoryState = useCallback((): BoardGeometryHistoryState | null => {
    const cur = geometryHistoryHolderRef.current.current;
    return cur && cur.key === geometryHistoryKeyRef.current ? cur : null;
  }, []);

  const ensureActiveHistoryState = useCallback((): BoardGeometryHistoryState => {
    const key = geometryHistoryKeyRef.current;
    const holder = geometryHistoryHolderRef.current;
    const cur = holder.current;
    if (cur && cur.key === key) return cur;
    const fresh: BoardGeometryHistoryState = { key, undo: [], redo: [] };
    holder.current = fresh;
    return fresh;
  }, []);

  const [undoDepth, setUndoDepth] = useState(() => {
    const cur = geometryHistoryHolderRef.current.current;
    return cur && cur.key === geometryHistoryKey ? cur.undo.length : 0;
  });
  const [undoToast, setUndoToast] = useState<{ label: string } | null>(null);
  const undoToastTimerRef = useRef<number | null>(null);
  invalidateGeometryHistoryRef.current = () => {
    geometryHistoryHolderRef.current.current = null;
    setUndoDepth(0);
    setUndoToast(null);
    if (undoToastTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(undoToastTimerRef.current);
      undoToastTimerRef.current = null;
    }
  };

  // Remember each frame's initial (width, height) in session geometry history so 1-click restore survives Present toggles
  // and resets cleanly whenever leaving the board/sheet or receiving external updates.
  const recordFrameInitialSize = useCallback(
    (frame: Pick<DesignBoardFrame, 'id' | 'width' | 'height'>) => {
      const bucket = ensureActiveHistoryState();
      if (!bucket.initialSizes) bucket.initialSizes = {};
      if (!bucket.initialSizes[frame.id]) {
        bucket.initialSizes[frame.id] = { width: frame.width, height: frame.height };
      }
    },
    [ensureActiveHistoryState],
  );

  const getFrameInitialSize = useCallback(
    (frame: Pick<DesignBoardFrame, 'id' | 'width' | 'height'>): { width: number; height: number } => {
      const cur = geometryHistoryHolderRef.current.current;
      if (cur && cur.key === geometryHistoryKeyRef.current && cur.initialSizes?.[frame.id]) {
        return cur.initialSizes[frame.id]!;
      }
      return { width: frame.width, height: frame.height };
    },
    [],
  );

  const captureGeometrySnapshot = useCallback(
    (board: DesignBoardEntry, label: string, opts?: { restoreCamera?: boolean }): BoardGeometrySnapshot => ({
      label,
      defaultLayout: board.defaultLayout,
      layoutMode: layoutModeRef.current,
      preferredLayout: readStoredPreferredBoardLayout(),
      deviceHint: board.deviceHint,
      camera: { ...cameraRef.current },
      restoreCamera: Boolean(opts?.restoreCamera),
      frames: board.frames.map(f => ({
        id: f.id,
        x: f.x,
        y: f.y,
        width: f.width,
        height: f.height,
        manualPos: f.manualPos,
      })),
      notes: board.notes?.map(n => ({ id: n.id, x: n.x, y: n.y })),
    }),
    [],
  );

  const pushGeometryUndo = useCallback(
    (beforeBoard: DesignBoardEntry, label: string, opts?: { restoreCamera?: boolean }) => {
      const bucket = ensureActiveHistoryState();
      const snap = captureGeometrySnapshot(beforeBoard, label, opts);
      bucket.undo = [...bucket.undo.slice(-29), snap];
      bucket.redo = [];
      setUndoDepth(bucket.undo.length);
      setUndoToast({ label });
      if (typeof window !== 'undefined') {
        if (undoToastTimerRef.current !== null) window.clearTimeout(undoToastTimerRef.current);
        undoToastTimerRef.current = window.setTimeout(() => {
          undoToastTimerRef.current = null;
          setUndoToast(null);
        }, 6000);
      }
    },
    [captureGeometrySnapshot, ensureActiveHistoryState],
  );

  const applyGeometrySnapshot = useCallback(
    (snap: BoardGeometrySnapshot, verb: string) => {
      const curBoard = gestureCtxRef.current.activeBoard;
      const frameMap = new Map(snap.frames.map(f => [f.id, f]));
      const noteMap = new Map((snap.notes ?? []).map(n => [n.id, n]));
      const restoredFrames = curBoard.frames.map(f => {
        const prev = frameMap.get(f.id);
        return prev
          ? {
              ...f,
              x: prev.x,
              y: prev.y,
              width: prev.width,
              height: prev.height,
              // 显式写入 boolean（含 false），确保服务端 sanitizeFrame 解除原手工位置锁。
              manualPos: Boolean(prev.manualPos),
            }
          : f;
      });
      const restoredNotes = curBoard.notes?.map(n => {
        const prev = noteMap.get(n.id);
        return prev ? { ...n, x: prev.x, y: prev.y } : n;
      });
      setManuallyPositionedFrameIds(new Set(restoredFrames.filter(f => f.manualPos).map(f => f.id)));
      setLayoutMode(snap.layoutMode);
      if (snap.restoreCamera) {
        savePreferredBoardLayout(snap.preferredLayout);
      }
      const restoredBoard: DesignBoardEntry = {
        ...curBoard,
        defaultLayout: snap.defaultLayout ?? snap.layoutMode,
        frames: restoredFrames,
        ...(restoredNotes ? { notes: restoredNotes } : {}),
      };
      if (snap.deviceHint !== undefined) {
        restoredBoard.deviceHint = snap.deviceHint;
      } else {
        delete (restoredBoard as Partial<DesignBoardEntry>).deviceHint;
      }
      gestureCtxRef.current.onCommitGeometryBoard(restoredBoard, { immediate: true });
      if (typeof window !== 'undefined') {
        window.requestAnimationFrame(() => {
          const stageEl = stageRef.current;
          const stageW = stageEl ? stageEl.clientWidth || stageEl.getBoundingClientRect().width : 0;
          const stageH = stageEl ? stageEl.clientHeight || stageEl.getBoundingClientRect().height : 0;
          const visibleNotes = notesVisibleRef.current ? restoredNotes : undefined;
          if (stageW >= 120 && stageH >= 120) {
            if (
              snap.restoreCamera &&
              snap.camera &&
              evaluateBoardCameraVisibility(snap.camera, stageW, stageH, restoredFrames, visibleNotes).hasVisibleFrame
            ) {
              animateCameraTo(snap.camera.x, snap.camera.y, snap.camera.zoom);
              return;
            }
            const curVis = evaluateBoardCameraVisibility(
              cameraRef.current,
              stageW,
              stageH,
              restoredFrames,
              visibleNotes,
            );
            if (!curVis.hasVisibleFrame && (restoredFrames.length > 0 || (visibleNotes?.length ?? 0) > 0)) {
              fitAllFrames(restoredFrames, restoredNotes);
              return;
            }
          }
          syncMinimapViewportDom(cameraRef.current.x, cameraRef.current.y, cameraRef.current.zoom);
        });
      }
      flashHud(verb, snap.label);
      announce(`${verb}：${snap.label}`);
    },
    [],
  );

  const handleUndoGeometry = useCallback(() => {
    const bucket = readActiveHistoryState();
    if (!bucket || bucket.undo.length === 0) return;
    const prev = bucket.undo[bucket.undo.length - 1]!;
    bucket.undo = bucket.undo.slice(0, -1);
    bucket.redo = [
      ...bucket.redo.slice(-29),
      captureGeometrySnapshot(gestureCtxRef.current.activeBoard, prev.label, {
        restoreCamera: prev.restoreCamera,
      }),
    ];
    setUndoDepth(bucket.undo.length);
    setUndoToast(null);
    if (undoToastTimerRef.current !== null && typeof window !== 'undefined') {
      window.clearTimeout(undoToastTimerRef.current);
      undoToastTimerRef.current = null;
    }
    applyGeometrySnapshot(prev, '已撤销');
  }, [applyGeometrySnapshot, captureGeometrySnapshot, readActiveHistoryState]);

  const handleRedoGeometry = useCallback(() => {
    const bucket = readActiveHistoryState();
    if (!bucket || bucket.redo.length === 0) return;
    const next = bucket.redo[bucket.redo.length - 1]!;
    bucket.redo = bucket.redo.slice(0, -1);
    bucket.undo = [
      ...bucket.undo.slice(-29),
      captureGeometrySnapshot(gestureCtxRef.current.activeBoard, next.label, {
        restoreCamera: next.restoreCamera,
      }),
    ];
    setUndoDepth(bucket.undo.length);
    applyGeometrySnapshot(next, '已重做');
  }, [applyGeometrySnapshot, captureGeometrySnapshot, readActiveHistoryState]);

  useEffect(() => {
    const holder = geometryHistoryHolderRef.current;
    const cur = holder.current;
    if (cur && cur.key !== geometryHistoryKey) {
      holder.current = null;
      setUndoDepth(0);
    } else {
      setUndoDepth(cur ? cur.undo.length : 0);
    }
    setUndoToast(null);
    return () => {
      if (undoToastTimerRef.current !== null && typeof window !== 'undefined') {
        window.clearTimeout(undoToastTimerRef.current);
        undoToastTimerRef.current = null;
      }
    };
  }, [geometryHistoryKey, geometryHistoryResetSeq, externalGeometryHistoryRef]);
  const hasManualPins = useMemo(
    () => activeBoard.frames.some(f => Boolean(f.manualPos)),
    [activeBoard.frames],
  );
  const [localFullscreen, setLocalFullscreen] = useState(false);
  const isFullscreen = Boolean(fullscreenMode ?? localFullscreen);
  const toggleFullscreenCanvas = useCallback(
    (next?: boolean) => {
      const target = typeof next === 'boolean' ? next : !isFullscreen;
      if (onToggleFullscreen) {
        onToggleFullscreen(target);
      } else {
        setLocalFullscreen(target);
      }
    },
    [isFullscreen, onToggleFullscreen],
  );

  // Dialog states for Note Editor, Single-Frame Editor, and Frame Review/Vote
  const [editingNote, setEditingNote] = useState<DesignBoardNote | null>(() =>
    panel === 'note' ? resolveBoardNoteById(activeBoard, initialNoteId) : null,
  );
  const [editingFrame, setEditingFrame] = useState<DesignBoardFrame | null>(() =>
    panel === 'frame-edit' ? resolveBoardFrameByCode(activeBoard, initialFrameCode) : null,
  );
  const [reviewingFrameId, setReviewingFrameId] = useState<string | null>(() =>
    panel === 'review' ? (resolveBoardFrameByCode(activeBoard, initialFrameCode)?.id ?? null) : null,
  );
  const [commentDraft, setCommentDraft] = useState('');

  useEffect(() => {
    setMinimapOpen(Boolean(initialMinimapOpen));
  }, [activeBoard.id, initialMinimapOpen]);

  useEffect(() => {
    if (panel === 'note') {
      setNotesVisible(true);
      setEditingNote(resolveBoardNoteById(activeBoard, initialNoteId));
      setEditingFrame(null);
      setReviewingFrameId(null);
    } else if (panel === 'frame-edit') {
      setEditingFrame(resolveBoardFrameByCode(activeBoard, initialFrameCode));
      setEditingNote(null);
      setReviewingFrameId(null);
    } else if (panel === 'review') {
      setReviewingFrameId(resolveBoardFrameByCode(activeBoard, initialFrameCode)?.id ?? null);
      setEditingNote(null);
      setEditingFrame(null);
    } else {
      setEditingNote(null);
      setEditingFrame(null);
      setReviewingFrameId(null);
    }
  }, [activeBoard.id, panel, initialNoteId, initialFrameCode]);

  // Export, Public Share, Mini Framework Spec, Versions & MAP Import states
  const [exportScope, setExportScope] = useState<'all' | 'frame'>('all');
  const [pngMode, setPngMode] = useState('2x-dots');
  const [exportingSnapshot, setExportingSnapshot] = useState(false);
  const [shareHours, setShareHours] = useState(168);
  const [shareLabel, setShareLabel] = useState('飞书评审文档只读内嵌');
  const [latestShareUrl, setLatestShareUrl] = useState<string>('');
  const [creatingShare, setCreatingShare] = useState(false);

  const defaultSpecFwId = useMemo(() => {
    const sys = activeBoard.scope?.systemId?.toLowerCase() ?? '';
    if (sys.includes('map') || sys.includes('prd')) return 'FW-MAP-ADMIN';
    if (sys.includes('llm') || sys.includes('gw')) return 'FW-LLMGW';
    if (sys.includes('mob') || sys.includes('field')) return 'FW-FIELD-MOBILE';
    if (frameworks[0]?.id) return frameworks[0].id;
    return 'FW-CDS-UI';
  }, [activeBoard.scope?.systemId, frameworks]);
  const [specFrameworkId, setSpecFrameworkId] = useState<string>(defaultSpecFwId);
  useEffect(() => {
    setSpecFrameworkId(defaultSpecFwId);
  }, [defaultSpecFwId]);

  const [newSheetTitleDraft, setNewSheetTitleDraft] = useState('');
  const [renamingSheetId, setRenamingSheetId] = useState<string | null>(null);
  const [renameSheetDraft, setRenameSheetDraft] = useState('');
  const [draftTitleInput, setDraftTitleInput] = useState(activeBoard.title);
  const [mergeSourceBoardId, setMergeSourceBoardId] = useState('');
  const [mergeDeleteSource, setMergeDeleteSource] = useState(false);
  const [confirmDeleteDraft, setConfirmDeleteDraft] = useState(false);
  const [sheetBusy, setSheetBusy] = useState(false);
  const [sheetError, setSheetError] = useState('');

  useEffect(() => {
    setDraftTitleInput(activeBoard.title);
    setConfirmDeleteDraft(false);
    setRenamingSheetId(null);
    setSheetError('');
  }, [activeBoard.id, activeBoard.title]);

  const [importTab, setImportTab] = useState<'local' | 'map'>('local');
  const [mapMode, setMapMode] = useState<'share' | 'apikey'>('share');
  const [mapOrigin, setMapOrigin] = useState<string>(() => {
    try {
      return (typeof window !== 'undefined' && window.localStorage?.getItem(MAP_ORIGIN_STORAGE_KEY)) || '';
    } catch {
      return '';
    }
  });
  const [mapAccessKey, setMapAccessKey] = useState('');
  const [mapKeyword, setMapKeyword] = useState('');
  const [mapShareUrl, setMapShareUrl] = useState('');
  const [mapSharePassword, setMapSharePassword] = useState('');
  const [mapPages, setMapPages] = useState<MapHostedPageListItem[]>([]);
  const [mapSelectedIds, setMapSelectedIds] = useState<string[]>([]);
  const [mapSharePreview, setMapSharePreview] = useState<{
    title?: string;
    shareType?: string;
    sites?: Array<{ siteId: string; title: string; description?: string }>;
  } | null>(null);
  const [mapBusy, setMapBusy] = useState(false);
  const [mapIssue, setMapIssue] = useState('');

  useEffect(() => {
    if (panel !== 'import' || importTab !== 'map' || !onImportFromMap || isOfflineSandboxHost()) return;
    if (mapOrigin.trim()) return;
    let cancelled = false;
    void onImportFromMap({ action: 'config' })
      .then(res => {
        if (cancelled) return;
        const defaultOrigin = typeof res?.defaultMapOrigin === 'string' ? res.defaultMapOrigin.trim() : '';
        if (defaultOrigin) setMapOrigin(cur => cur.trim() || defaultOrigin);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [panel, importTab, mapOrigin, onImportFromMap]);

  const [statusMessage, setStatusMessage] = useState(BOARD_HINT);

  const announce = useCallback((msg: string) => {
    setStatusMessage(msg);
  }, []);

  const flashHud = useCallback((kbd: string, msg: string) => {
    setHudToast({ kbd: kbd || undefined, msg });
    if (typeof window !== 'undefined') {
      if (hudTimerRef.current !== null) window.clearTimeout(hudTimerRef.current);
      hudTimerRef.current = window.setTimeout(() => {
        hudTimerRef.current = null;
        setHudToast(null);
      }, 1750);
    }
  }, []);

  const postFrameBridgeCmd = useCallback((fid: string, payload: Record<string, unknown>) => {
    if (!fid || typeof window === 'undefined') return;
    const ifr = stageRef.current?.querySelector<HTMLIFrameElement>(
      `.db-frame-node[data-frame-id="${CSS.escape(fid)}"] iframe`,
    );
    ifr?.contentWindow?.postMessage({ __cdsBridgeCmd: true, frameId: fid, ...payload }, '*');
  }, []);

  const shareOrigin = useMemo(() => {
    if (
      typeof window !== 'undefined' &&
      !isOfflineSandboxHost() &&
      window.location?.origin
    ) {
      return window.location.origin;
    }
    return 'https://console.example.org';
  }, []);

  const copyToClipboard = useCallback(async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
    } catch {
      /* sandboxed or permission-denied fallback keeps status readout */
    }
  }, []);

  const initialSelected = useMemo(() => {
    if (initialFrameCode) {
      const hit = activeBoard.frames.find(
        f => f.code.toLowerCase() === initialFrameCode.toLowerCase() || f.id === initialFrameCode,
      );
      if (hit) return hit.id;
    }
    if (presentMode) {
      return activeBoard.winnerFrameId ?? activeBoard.frames[0]?.id ?? '';
    }
    return activeBoard.winnerFrameId ?? '';
  }, [activeBoard.frames, activeBoard.winnerFrameId, initialFrameCode, presentMode]);

  const displayedSheetId = activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId;
  const [selectedFrameId, setSelectedFrameId] = useState(initialSelected);
  useEffect(() => {
    setSelectedFrameId(initialSelected);
    setMultiSelectedIds([]);
    setConnectSourceId(null);
    setInteractiveFrameId(null);
    setTweakFrameId(null);
    tweakFrameIdRef.current = null;
    setPickedElement(null);
    setTweaksByFrame({});
    setTweakIntentsByFrame({});
    preDrillCamRef.current = null;
    draftGeometryRef.current = null;
    setDraftGeometry(null);
  }, [activeBoard.id, displayedSheetId, initialSelected]);

  useEffect(() => {
    setLayoutMode(activeBoard.defaultLayout || readPreferredBoardLayout('grid'));
  }, [activeBoard.id, displayedSheetId, activeBoard.defaultLayout]);

  useEffect(() => {
    setNotesVisible(panel === 'note');
  }, [activeBoard.id]);

  useEffect(() => {
    setLatestShareUrl('');
  }, [projectId, activeBoard.id]);

  const selectedFrame = useMemo(
    () =>
      activeBoard.frames.find(f => f.id === selectedFrameId) ??
      (activeBoard.winnerFrameId
        ? activeBoard.frames.find(f => f.id === activeBoard.winnerFrameId)
        : undefined) ??
      activeBoard.frames[0],
    [activeBoard.frames, activeBoard.winnerFrameId, selectedFrameId],
  );

  // 跨纸张演示播放列表（支持「全部 N 屏」连续跨全部稿纸连播与「本纸 M 屏」切换）
  const presentSheets = useMemo(() => {
    const sheets = ensureBoardSheets(activeBoard);
    const activeId = displayedSheetId ?? sheets[0]?.id;
    return sheets.map(sheet =>
      sheet.id === activeId
        ? { ...sheet, frames: activeBoard.frames, winnerFrameId: activeBoard.winnerFrameId }
        : sheet,
    );
  }, [activeBoard, displayedSheetId]);

  const presentSheetPosition = useAnchoredPosition({
    open: !!presentMode && !isMobile && presentSheetMenuOpen && presentSheets.length > 1,
    anchorRef: presentSheetMenuRef,
    panelRef: presentSheetPanelRef,
    widthRem: 21,
    align: 'center',
    gap: 8,
  });

  const totalPresentAllFrames = useMemo(
    () => presentSheets.reduce((sum, sheet) => sum + sheet.frames.length, 0),
    [presentSheets],
  );

  const effectivePresentScope: 'all' | 'sheet' =
    presentScope === 'all' && presentSheets.length > 1 ? 'all' : 'sheet';

  const presentPlaylist = useMemo(() => {
    const out: Array<{
      key: string;
      sheet: DesignBoardSheet;
      sheetIndex: number;
      sheetTitle: string;
      frame: DesignBoardFrame;
      frameTitle: string;
      meta: ReturnType<typeof extractBoardFramePreviewMeta>;
      frameIndexInSheet: number;
      isFirstInSheet: boolean;
    }> = [];
    if (effectivePresentScope === 'all') {
      presentSheets.forEach((sheet, sheetIndex) => {
        const sheetTitle = cleanBoardSheetTitle(sheet.title, sheetIndex);
        sheet.frames.forEach((frame, frameIndexInSheet) => {
          out.push({
            key: `${sheet.id}::${frame.id}`,
            sheet,
            sheetIndex,
            sheetTitle,
            frame,
            frameTitle: cleanFrameDisplayTitle(frame.code, frame.title),
            meta: extractBoardFramePreviewMeta(frame),
            frameIndexInSheet,
            isFirstInSheet: frameIndexInSheet === 0,
          });
        });
      });
    } else {
      const idx = Math.max(
        0,
        presentSheets.findIndex(s => s.id === displayedSheetId),
      );
      const currentSheet = presentSheets[idx];
      if (currentSheet) {
        const sheetTitle = cleanBoardSheetTitle(currentSheet.title, idx);
        currentSheet.frames.forEach((frame, frameIndexInSheet) => {
          out.push({
            key: `${currentSheet.id}::${frame.id}`,
            sheet: currentSheet,
            sheetIndex: idx,
            sheetTitle,
            frame,
            frameTitle: cleanFrameDisplayTitle(frame.code, frame.title),
            meta: extractBoardFramePreviewMeta(frame),
            frameIndexInSheet,
            isFirstInSheet: frameIndexInSheet === 0,
          });
        });
      }
    }
    return out;
  }, [effectivePresentScope, presentSheets, displayedSheetId]);

  const resolveInitialPresentKey = useCallback((): string => {
    if (!presentPlaylist.length) return '';
    const targetSheetId = displayedSheetId ?? presentSheets[0]?.id;
    if (initialFrameCode) {
      const exactInSheet = presentPlaylist.find(
        item =>
          item.sheet.id === targetSheetId &&
          (item.frame.code.toLowerCase() === initialFrameCode.toLowerCase() ||
            item.frame.id === initialFrameCode),
      );
      if (exactInSheet) return exactInSheet.key;
      const anySheetMatch = presentPlaylist.find(
        item =>
          item.frame.code.toLowerCase() === initialFrameCode.toLowerCase() ||
          item.frame.id === initialFrameCode,
      );
      if (anySheetMatch) return anySheetMatch.key;
    }
    if (selectedFrame) {
      const selectedMatch = presentPlaylist.find(
        item => item.sheet.id === targetSheetId && item.frame.id === selectedFrame.id,
      );
      if (selectedMatch) return selectedMatch.key;
    }
    return presentPlaylist[0]?.key ?? '';
  }, [presentPlaylist, displayedSheetId, presentSheets, initialFrameCode, selectedFrame]);

  const [activePresentKey, setActivePresentKey] = useState<string>(() => resolveInitialPresentKey());
  const pendingSheetNarrowRef = useRef<{ sheetId: string; key: string } | null>(null);
  const prevPresentSeedRef = useRef<{
    boardId: string;
    initialFrameCode: string | undefined;
    displayedSheetId: string | undefined;
  }>({
    boardId: activeBoard.id,
    initialFrameCode,
    displayedSheetId,
  });
  useEffect(() => {
    if (!presentMode) return;
    setActivePresentKey(prev => {
      if (prev && presentPlaylist.some(item => item.key === prev)) return prev;
      return resolveInitialPresentKey();
    });
  }, [presentMode, presentPlaylist, resolveInitialPresentKey]);

  useEffect(() => {
    if (!presentMode) return;
    const prevSeed = prevPresentSeedRef.current;
    const boardOrInitialChanged =
      prevSeed.boardId !== activeBoard.id || prevSeed.initialFrameCode !== initialFrameCode;
    const sheetChanged = prevSeed.displayedSheetId !== displayedSheetId;
    prevPresentSeedRef.current = {
      boardId: activeBoard.id,
      initialFrameCode,
      displayedSheetId,
    };

    const pendingNarrow = pendingSheetNarrowRef.current;
    if (pendingNarrow && displayedSheetId === pendingNarrow.sheetId) {
      pendingSheetNarrowRef.current = null;
      setPresentScope('sheet');
      setActivePresentKey(pendingNarrow.key);
      return;
    }

    if (boardOrInitialChanged) {
      pendingSheetNarrowRef.current = null;
      setActivePresentKey(resolveInitialPresentKey());
      return;
    }

    if (sheetChanged && effectivePresentScope === 'sheet') {
      const targetSheet = presentSheets.find(s => s.id === displayedSheetId);
      const firstFrame = targetSheet?.frames[0];
      if (targetSheet && firstFrame) {
        setActivePresentKey(`${targetSheet.id}::${firstFrame.id}`);
      } else {
        setActivePresentKey(resolveInitialPresentKey());
      }
    }
  }, [presentMode, activeBoard.id, displayedSheetId, initialFrameCode, effectivePresentScope, presentSheets, resolveInitialPresentKey]);

  const activePresentItem = useMemo(
    () =>
      presentPlaylist.find(item => item.key === activePresentKey) ??
      presentPlaylist[0] ??
      null,
    [presentPlaylist, activePresentKey],
  );

  // 新旧对照配对（支持显式 compareGroup/compareRole 与旧版 *-before/*-after 自动识别）
  const activeSheetComparePairs = useMemo(
    () => resolveBoardComparePairs(activeBoard.frames),
    [activeBoard.frames],
  );
  const frameComparePairMap = useMemo(() => {
    const map = new Map<string, { pair: DesignBoardComparePair; role: 'before' | 'after' }>();
    for (const pair of activeSheetComparePairs) {
      map.set(pair.before.id, { pair, role: 'before' });
      map.set(pair.after.id, { pair, role: 'after' });
    }
    return map;
  }, [activeSheetComparePairs]);

  const presentComparePairs = useMemo(() => {
    const out: Array<{
      key: string;
      sheet: DesignBoardSheet;
      sheetIndex: number;
      sheetTitle: string;
      pair: DesignBoardComparePair;
    }> = [];
    const targetSheets =
      effectivePresentScope === 'all'
        ? presentSheets.map((sheet, sheetIndex) => ({ sheet, sheetIndex }))
        : (() => {
            const idx = Math.max(
              0,
              presentSheets.findIndex(s => s.id === displayedSheetId),
            );
            const cur = presentSheets[idx];
            return cur ? [{ sheet: cur, sheetIndex: idx }] : [];
          })();
    for (const { sheet, sheetIndex } of targetSheets) {
      const sheetTitle = cleanBoardSheetTitle(sheet.title, sheetIndex);
      const pairs = resolveBoardComparePairs(sheet.frames);
      for (const pair of pairs) {
        out.push({
          key: `${sheet.id}::${pair.id}`,
          sheet,
          sheetIndex,
          sheetTitle,
          pair,
        });
      }
    }
    return out;
  }, [effectivePresentScope, presentSheets, displayedSheetId]);

  const [presentViewMode, setPresentViewMode] = useState<'slides' | 'curtain'>(() =>
    initialPresentView === 'curtain' ? 'curtain' : 'slides',
  );
  const [curtainPairKey, setCurtainPairKey] = useState<string>('');
  const [curtainPct, setCurtainPct] = useState<number>(50);
  const [curtainDragging, setCurtainDragging] = useState<boolean>(false);
  const curtainViewportRef = useRef<HTMLDivElement | null>(null);
  const pendingEnterCurtainRef = useRef<{ pairKey?: string } | null>(null);
  const appliedInitialCurtainSeedRef = useRef<string>('');

  useEffect(() => {
    if (!presentMode) {
      setPresentViewMode('slides');
      setCurtainDragging(false);
      appliedInitialCurtainSeedRef.current = '';
      return;
    }
    const pending = pendingEnterCurtainRef.current;
    if (pending) {
      pendingEnterCurtainRef.current = null;
      if (presentComparePairs.length > 0) {
        setPresentViewMode('curtain');
        setCurtainPct(50);
        const match = pending.pairKey
          ? presentComparePairs.find(item => item.key === pending.pairKey)
          : undefined;
        setCurtainPairKey(match?.key ?? presentComparePairs[0]!.key);
      } else {
        setPresentViewMode('slides');
      }
      return;
    }
    if (presentComparePairs.length === 0) {
      if (presentViewMode === 'curtain') setPresentViewMode('slides');
      return;
    }
    const seedKey = `${activeBoard.id}::${displayedSheetId ?? ''}::${initialPresentView}::${initialFrameCode ?? ''}`;
    if (initialPresentView === 'curtain' && appliedInitialCurtainSeedRef.current !== seedKey) {
      appliedInitialCurtainSeedRef.current = seedKey;
      setPresentViewMode('curtain');
      const matched = initialFrameCode
        ? (
            (displayedSheetId
              ? presentComparePairs.find(
                  item =>
                    item.sheet.id === displayedSheetId &&
                    (item.pair.after.code.toLowerCase() === initialFrameCode.toLowerCase() ||
                      item.pair.before.code.toLowerCase() === initialFrameCode.toLowerCase()),
                )
              : undefined) ??
            presentComparePairs.find(
              item =>
                item.pair.after.code.toLowerCase() === initialFrameCode.toLowerCase() ||
                item.pair.before.code.toLowerCase() === initialFrameCode.toLowerCase(),
            )
          )
        : (displayedSheetId
            ? presentComparePairs.find(item => item.sheet.id === displayedSheetId)
            : undefined);
      setCurtainPairKey(prev =>
        matched?.key ??
        (prev && presentComparePairs.some(item => item.key === prev) ? prev : presentComparePairs[0]!.key),
      );
      return;
    }
    setCurtainPairKey(prev =>
      prev && presentComparePairs.some(item => item.key === prev) ? prev : presentComparePairs[0]!.key,
    );
  }, [presentMode, presentViewMode, activeBoard.id, displayedSheetId, initialPresentView, initialFrameCode, presentComparePairs]);

  const activeCurtainItem = useMemo(
    () =>
      presentComparePairs.find(item => item.key === curtainPairKey) ??
      presentComparePairs[0] ??
      null,
    [presentComparePairs, curtainPairKey],
  );
  const isCurtainActive =
    presentMode && presentViewMode === 'curtain' && Boolean(activeCurtainItem);

  const selectCurtainPair = useCallback(
    (item: (typeof presentComparePairs)[number]) => {
      setCurtainPairKey(item.key);
      setCurtainPct(50);
      appliedInitialCurtainSeedRef.current = `${activeBoard.id}::${displayedSheetId ?? ''}::curtain::${item.pair.after.code}`;
      onTogglePresent(true, item.pair.after.code, item.sheet.id, {
        scope: effectivePresentScope,
        fromOverview: presentReturnToOverview,
        view: 'curtain',
      });
    },
    [activeBoard.id, displayedSheetId, effectivePresentScope, onTogglePresent, presentReturnToOverview],
  );

  const openCurtainCompare = useCallback(
    (explicitPair?: DesignBoardComparePair, explicitSheetId?: string) => {
      const sheetId = explicitSheetId ?? displayedSheetId ?? presentSheets[0]?.id ?? 'sheet-1';
      const pair =
        explicitPair ??
        (selectedFrame ? frameComparePairMap.get(selectedFrame.id)?.pair : undefined) ??
        activeSheetComparePairs[0];
      if (!pair) return;
      const targetKey = `${sheetId}::${pair.id}`;
      setCurtainPct(50);
      setCurtainPairKey(targetKey);
      if (presentMode) {
        setPresentViewMode('curtain');
        return;
      }
      pendingEnterCurtainRef.current = { pairKey: targetKey };
      onTogglePresent(true, pair.after.code, sheetId, { view: 'curtain' });
    },
    [
      activeSheetComparePairs,
      displayedSheetId,
      frameComparePairMap,
      onTogglePresent,
      presentMode,
      presentSheets,
      selectedFrame,
    ],
  );

  const updateCurtainPctFromClientX = useCallback((clientX: number) => {
    const el = curtainViewportRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0) return;
    const raw = ((clientX - rect.left) / rect.width) * 100;
    const clamped = Math.max(0, Math.min(100, Math.round(raw * 2) / 2));
    setCurtainPct(clamped);
  }, []);

  const reviewingFrameEntry = useMemo(() => {
    if (!reviewingFrameId) return null;
    if (reviewingSheetId) {
      const s = presentSheets.find(sheet => sheet.id === reviewingSheetId);
      const f = s?.frames.find(frame => frame.id === reviewingFrameId);
      if (s && f) return { sheet: s, frame: f };
    }
    const local = activeBoard.frames.find(f => f.id === reviewingFrameId);
    if (local) {
      const s = presentSheets.find(sheet => sheet.id === displayedSheetId) ?? presentSheets[0];
      return { sheet: s, frame: local };
    }
    for (const s of presentSheets) {
      const f = s.frames.find(frame => frame.id === reviewingFrameId);
      if (f) return { sheet: s, frame: f };
    }
    return null;
  }, [activeBoard.frames, displayedSheetId, presentSheets, reviewingFrameId, reviewingSheetId]);

  const reviewingFrame = reviewingFrameEntry?.frame ?? null;

  const worldBounds = useMemo(() => {
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const f of activeBoard.frames) {
      minX = Math.min(minX, f.x);
      minY = Math.min(minY, f.y);
      maxX = Math.max(maxX, f.x + f.width);
      maxY = Math.max(maxY, f.y + f.height + 86);
    }
    if (notesVisible) {
      for (const n of activeBoard.notes ?? []) {
        minX = Math.min(minX, n.x);
        minY = Math.min(minY, n.y);
        maxX = Math.max(maxX, n.x + n.width);
        maxY = Math.max(maxY, n.y + n.height);
      }
    }
    if (!Number.isFinite(minX)) return { minX: 0, minY: 0, maxX: 1200, maxY: 800 };
    return { minX, minY, maxX, maxY };
  }, [activeBoard.frames, activeBoard.notes, notesVisible]);

  const MINIMAP_W = 176;
  const MINIMAP_H = 110;
  const MINIMAP_PAD = 80;
  const minimapMetrics = useMemo(() => {
    const spanW = Math.max(400, worldBounds.maxX - worldBounds.minX + MINIMAP_PAD * 2);
    const spanH = Math.max(400, worldBounds.maxY - worldBounds.minY + MINIMAP_PAD * 2);
    const scale = Math.min((MINIMAP_W - 16) / spanW, (MINIMAP_H - 16) / spanH);
    const ox = (MINIMAP_W - spanW * scale) / 2 - (worldBounds.minX - MINIMAP_PAD) * scale;
    const oy = (MINIMAP_H - spanH * scale) / 2 - (worldBounds.minY - MINIMAP_PAD) * scale;
    return { width: MINIMAP_W, height: MINIMAP_H, scale, ox, oy };
  }, [worldBounds]);
  const minimapMetricsRef = useRef(minimapMetrics);
  minimapMetricsRef.current = minimapMetrics;
  const minimapViewportRef = useRef<SVGRectElement | null>(null);
  const minimapDragRef = useRef<{ pointerId: number; box: DOMRect } | null>(null);

  const syncMinimapViewportDom = useCallback((camX: number, camY: number, camZ: number) => {
    const rectEl = minimapViewportRef.current;
    const stageEl = stageRef.current;
    if (!rectEl || !stageEl) return;
    const stageW = stageEl.clientWidth || stageEl.getBoundingClientRect().width;
    const stageH = stageEl.clientHeight || stageEl.getBoundingClientRect().height;
    if (stageW < 10 || stageH < 10 || camZ <= 0) return;
    const m = minimapMetricsRef.current;
    const worldLeft = -camX / camZ;
    const worldTop = -camY / camZ;
    const worldW = stageW / camZ;
    const worldH = stageH / camZ;
    const rawX = worldLeft * m.scale + m.ox;
    const rawY = worldTop * m.scale + m.oy;
    const rawW = worldW * m.scale;
    const rawH = worldH * m.scale;
    const clampedX = Math.max(1, Math.min(m.width - 9, rawX));
    const clampedY = Math.max(1, Math.min(m.height - 7, rawY));
    const clampedW = Math.max(8, Math.min(m.width - clampedX - 1, rawX + rawW - clampedX));
    const clampedH = Math.max(6, Math.min(m.height - clampedY - 1, rawY + rawH - clampedY));
    rectEl.setAttribute('x', clampedX.toFixed(1));
    rectEl.setAttribute('y', clampedY.toFixed(1));
    rectEl.setAttribute('width', clampedW.toFixed(1));
    rectEl.setAttribute('height', clampedH.toFixed(1));
  }, []);

  useLayoutEffect(() => {
    if (!minimapOpen) return;
    const cur = cameraRef.current;
    syncMinimapViewportDom(cur.x, cur.y, cur.zoom);
  }, [minimapOpen, minimapMetrics, zoom, pan, syncMinimapViewportDom]);

  // Keep active drag state & latest gesture inputs in refs so mid-drag state updates
  // never reinstall listeners, drop gestures, or fire mid-drag HTTP PUTs
  const boardRootRef = useRef<HTMLElement | null>(null);
  const moreToolsRef = useRef<HTMLDetailsElement | null>(null);
  const presentSheetMenuOpenRef = useRef<boolean>(false);
  presentSheetMenuOpenRef.current = presentSheetMenuOpen;
  const [inputMode, setInputMode] = useState<DesignBoardInputMode>(() => readPreferredBoardInputMode());
  const inputModeRef = useRef<DesignBoardInputMode>(inputMode);
  inputModeRef.current = inputMode;
  const wheelStreamRef = useRef(createBoardWheelStreamState());
  const isMacPlatformRef = useRef<boolean>(detectMacLikePlatform());
  const dragStateRef = useRef<
    | {
        kind: 'pan';
        pointerId: number;
        startX: number;
        startY: number;
        origX: number;
        origY: number;
        selectCandidateFrameId?: string;
        handStarted?: boolean;
        moved: boolean;
        startedWithButtons?: boolean;
        samples: Array<{ x: number; y: number; t: number }>;
      }
    | {
        kind: 'move-nodes';
        pointerId: number;
        primaryId: string;
        startX: number;
        startY: number;
        frameOrigins: Map<string, { x: number; y: number; width: number; height: number }>;
        noteOrigins: Map<string, { x: number; y: number }>;
        moved: boolean;
        startedWithButtons?: boolean;
      }
    | {
        kind: 'resize-frame';
        pointerId: number;
        frameId: string;
        startX: number;
        startY: number;
        origX: number;
        origY: number;
        origW: number;
        origH: number;
        moved: boolean;
        startedWithButtons?: boolean;
      }
    | {
        kind: 'marquee';
        pointerId: number;
        stageLeft: number;
        stageTop: number;
        startX: number;
        startY: number;
        startedWithButtons?: boolean;
      }
    | null
  >(null);
  const gestureCtxRef = useRef({
    toolMode,
    spaceHeld,
    pan,
    zoom,
    activeBoard,
    displayedSheetId,
    presentMode,
    isCurtainActive,
    presentPlaylist,
    activePresentItem,
    presentReturnToOverview,
    allArtifactsOpen,
    selectedFrame,
    canWrite,
    embedMode,
    multiSelectedIds,
    interactiveFrameId,
    onUpdateBoard,
    onCommitGeometryBoard: commitGeometryBoardUpdate,
    onTogglePresent,
  });
  gestureCtxRef.current = {
    toolMode,
    spaceHeld,
    pan: { x: cameraRef.current.x, y: cameraRef.current.y },
    zoom: cameraRef.current.zoom,
    activeBoard,
    displayedSheetId,
    presentMode,
    isCurtainActive,
    presentPlaylist,
    activePresentItem,
    presentReturnToOverview,
    allArtifactsOpen,
    selectedFrame,
    canWrite,
    embedMode,
    multiSelectedIds,
    interactiveFrameId,
    onUpdateBoard,
    onCommitGeometryBoard: commitGeometryBoardUpdate,
    onTogglePresent,
  };

  const cancelCameraAnim = useCallback(() => {
    if (typeof window !== 'undefined') {
      let stopped = false;
      if (camAnimRafRef.current !== null) {
        window.cancelAnimationFrame(camAnimRafRef.current);
        camAnimRafRef.current = null;
        stopped = true;
      }
      if (inertiaRafRef.current !== null) {
        window.cancelAnimationFrame(inertiaRafRef.current);
        inertiaRafRef.current = null;
        stopped = true;
      }
      if (stopped) {
        stageRef.current?.removeAttribute('data-moving');
      }
    }
  }, []);

  const flushCameraReactState = useCallback(() => {
    if (typeof window !== 'undefined' && camSettleTimerRef.current !== null) {
      window.clearTimeout(camSettleTimerRef.current);
      camSettleTimerRef.current = null;
    }
    stageRef.current?.removeAttribute('data-moving');
    const c = cameraRef.current;
    if (worldRef.current) {
      worldRef.current.style.transform = `translate(${c.x.toFixed(2)}px, ${c.y.toFixed(2)}px) scale(${c.zoom})`;
    }
    const curBoard = gestureCtxRef.current.activeBoard;
    const el = stageRef.current;
    const stageW = el ? el.clientWidth || el.getBoundingClientRect().width : 0;
    const stageH = el ? el.clientHeight || el.getBoundingClientRect().height : 0;
    const visibleNotes = isMobile || notesVisibleRef.current ? curBoard.notes : undefined;
    const hasContent = curBoard.frames.length > 0 || (visibleNotes?.length ?? 0) > 0;
    const vis =
      !presentMode && hasContent && stageW >= 120 && stageH >= 120
        ? evaluateBoardCameraVisibility(c, stageW, stageH, curBoard.frames, visibleNotes)
        : { visibleFrameCount: curBoard.frames.length, hasVisibleFrame: true, compassDirection: '右下方' as const };
    setOffscreenDirection(!vis.hasVisibleFrame && hasContent ? vis.compassDirection : null);
    if (userMovedCameraRef.current && !embedMode && (vis.hasVisibleFrame || !hasContent)) {
      saveBoardCamera(
        projectId,
        curBoard.id,
        c,
        curBoard.viewedSheetId ?? curBoard.sheetId ?? curBoard.activeSheetId,
      );
    }
    setZoom(c.zoom);
    setPan({ x: Math.round(c.x), y: Math.round(c.y) });
  }, [embedMode, isMobile, presentMode, projectId]);

  // 用户手势接管时，屏幕上的位置就是这次动画的终点。替换动画和卸载时只取消，
  // 不向新画板或新纸张提交旧镜头。
  const stopCameraAnim = useCallback(() => {
    const interrupted =
      camAnimRafRef.current !== null ||
      inertiaRafRef.current !== null ||
      camSettleTimerRef.current !== null ||
      Boolean(stageRef.current?.hasAttribute('data-moving'));
    cancelCameraAnim();
    if (interrupted) flushCameraReactState();
  }, [cancelCameraAnim, flushCameraReactState]);

  const applyCameraDom = useCallback((rawX: number, rawY: number, nextZ: number, syncReact = true) => {
    const clampedZ = Number(Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, nextZ)).toFixed(4));
    const curBoard = gestureCtxRef.current.activeBoard;
    const el = stageRef.current;
    const stageW = el ? el.clientWidth || el.getBoundingClientRect().width : 0;
    const stageH = el ? el.clientHeight || el.getBoundingClientRect().height : 0;
    const visibleNotes = isMobile || notesVisibleRef.current ? curBoard.notes : undefined;
    const hasContent = curBoard.frames.length > 0 || (visibleNotes?.length ?? 0) > 0;
    const clampedPos =
      !presentMode && hasContent && stageW >= 120 && stageH >= 120
        ? clampBoardCameraToContent(
            { x: rawX, y: rawY, zoom: clampedZ },
            stageW,
            stageH,
            curBoard.frames,
            visibleNotes,
          )
        : { x: rawX, y: rawY };
    const nextX = clampedPos.x;
    const nextY = clampedPos.y;
    cameraRef.current = { x: nextX, y: nextY, zoom: clampedZ };
    gestureCtxRef.current.pan = { x: nextX, y: nextY };
    gestureCtxRef.current.zoom = clampedZ;

    if (worldRef.current) {
      const invZ =
        Math.abs(clampedZ - 1) > 0.01
          ? Number((1 / Math.max(0.14, Math.min(2.2, clampedZ))).toFixed(3))
          : 1;
      if (invZ !== lastInvZRef.current) {
        lastInvZRef.current = invZ;
        worldRef.current.style.setProperty('--inv-z', String(invZ));
      }
      if (syncReact) {
        stageRef.current?.removeAttribute('data-moving');
        worldRef.current.style.transform = `translate(${nextX.toFixed(2)}px, ${nextY.toFixed(2)}px) scale(${clampedZ})`;
      } else {
        stageRef.current?.setAttribute('data-moving', 'true');
        worldRef.current.style.transform = `translate3d(${nextX.toFixed(2)}px, ${nextY.toFixed(2)}px, 0) scale(${clampedZ})`;
      }
    }
    if (gridLayerRef.current) {
      const rawOp = clampedZ <= 0.88 ? 0 : Math.min(1, (clampedZ - 0.88) / 0.5);
      const opRound = Math.round(rawOp * 100) / 100;
      if (opRound !== lastGridOpRef.current) {
        lastGridOpRef.current = opRound;
        gridLayerRef.current.style.opacity = String(opRound);
      }
      if (opRound > 0) {
        const step = computeAdaptiveGridStep(clampedZ);
        if (step !== lastGridStepRef.current) {
          lastGridStepRef.current = step;
          gridLayerRef.current.style.backgroundSize = `${step}px ${step}px`;
        }
        const modX = ((nextX % step) + step) % step;
        const modY = ((nextY % step) + step) % step;
        gridLayerRef.current.style.backgroundPosition = `${modX.toFixed(2)}px ${modY.toFixed(2)}px`;
      }
    }
    if (zoomReadoutRef.current) {
      zoomReadoutRef.current.textContent = `${Math.round(clampedZ * 100)}%`;
    }
    syncMinimapViewportDom(nextX, nextY, clampedZ);

    if (typeof window !== 'undefined') {
      if (syncReact) {
        // 终帧的显示和持久化必须在同一帧完成，避免紧接着的刷新读到旧镜头。
        flushCameraReactState();
      } else {
        if (camSettleTimerRef.current !== null) {
          window.clearTimeout(camSettleTimerRef.current);
        }
        // 慢帧下，动画帧间隔可能超过手势防抖时间。镜头动画由终帧提交，不能提前保存中间位置。
        if (camAnimRafRef.current !== null) {
          camSettleTimerRef.current = null;
          return;
        }
        camSettleTimerRef.current = window.setTimeout(() => {
          camSettleTimerRef.current = null;
          flushCameraReactState();
        }, 90);
      }
    }
  }, [flushCameraReactState, isMobile, presentMode]);

  const animateCameraTo = useCallback(
    (targetX: number, targetY: number, targetZoom: number, immediate = false) => {
      cancelCameraAnim();
      const clampedZ = Number(Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, targetZoom)).toFixed(4));
      const reducedMotion =
        typeof window !== 'undefined' &&
        Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
      if (immediate || reducedMotion || typeof window === 'undefined') {
        applyCameraDom(targetX, targetY, clampedZ, true);
        return;
      }
      const startX = cameraRef.current.x;
      const startY = cameraRef.current.y;
      const startZ = cameraRef.current.zoom;
      if (
        Math.abs(targetX - startX) < 1 &&
        Math.abs(targetY - startY) < 1 &&
        Math.abs(clampedZ - startZ) < 0.002
      ) {
        applyCameraDom(targetX, targetY, clampedZ, true);
        return;
      }
      const startTime = performance.now();
      const durationMs = 200;
      const tick = (now: number) => {
        const raw = Math.min(1, (now - startTime) / durationMs);
        const ease = 1 - Math.pow(1 - raw, 3);
        const curX = startX + (targetX - startX) * ease;
        const curY = startY + (targetY - startY) * ease;
        const curZ = startZ + (clampedZ - startZ) * ease;
        if (raw < 1) {
          applyCameraDom(curX, curY, curZ, false);
          camAnimRafRef.current = window.requestAnimationFrame(tick);
        } else {
          camAnimRafRef.current = null;
          applyCameraDom(targetX, targetY, clampedZ, true);
        }
      };
      camAnimRafRef.current = window.requestAnimationFrame(tick);
    },
    [applyCameraDom, cancelCameraAnim],
  );

  useEffect(() => {
    return () => {
      cancelCameraAnim();
      if (typeof window !== 'undefined') {
        if (camSettleTimerRef.current !== null) {
          window.clearTimeout(camSettleTimerRef.current);
        }
        if (dragRafRef.current !== null) {
          window.cancelAnimationFrame(dragRafRef.current);
        }
        if (hudTimerRef.current !== null) {
          window.clearTimeout(hudTimerRef.current);
        }
      }
    };
  }, [cancelCameraAnim]);

  const drillToPickedElement = useCallback(
    (fid: string, snap: BoardPickedElementSnapshot) => {
      const stage = stageRef.current;
      if (!stage || !snap.rect) return;
      const vp = stage.querySelector<HTMLElement>(
        `.db-frame-node[data-frame-id="${CSS.escape(fid)}"] .db-frame-viewport`,
      );
      if (!vp) return;
      if (!preDrillCamRef.current) {
        preDrillCamRef.current = { ...cameraRef.current };
      }
      userMovedCameraRef.current = true;
      const sRect = stage.getBoundingClientRect();
      const vRect = vp.getBoundingClientRect();
      const cur = cameraRef.current;
      const sx = vRect.left - sRect.left + (snap.rect.x + snap.rect.width / 2) * cur.zoom;
      const sy = vRect.top - sRect.top + (snap.rect.y + snap.rect.height / 2) * cur.zoom;
      const wx = (sx - cur.x) / cur.zoom;
      const wy = (sy - cur.y) / cur.zoom;
      const targetZ = 2;
      const availCenterX = Math.max(180, (sRect.width - 300) / 2);
      const availCenterY = Math.max(150, sRect.height / 2);
      animateCameraTo(
        Math.round(availCenterX - wx * targetZ),
        Math.round(availCenterY - wy * targetZ),
        targetZ,
      );
      flashHud('200%', '元素级像素对齐视角 · 按 Esc 还原');
    },
    [animateCameraTo, flashHud],
  );

  const clearTweakSession = useCallback(
    (restoreCamera: boolean) => {
      if (tweakFrameIdRef.current) {
        postFrameBridgeCmd(tweakFrameIdRef.current, { cmd: 'set-inspect', enabled: false });
      }
      tweakFrameIdRef.current = null;
      setTweakFrameId(null);
      setPickedElement(null);
      if (preDrillCamRef.current) {
        const restore = preDrillCamRef.current;
        preDrillCamRef.current = null;
        if (restoreCamera) {
          animateCameraTo(restore.x, restore.y, restore.zoom);
        }
      }
    },
    [animateCameraTo, postFrameBridgeCmd],
  );

  const toggleFrameTweakMode = useCallback(
    (fid: string | null) => {
      const prevTweak = tweakFrameIdRef.current;
      if (!fid) {
        clearTweakSession(true);
        return;
      }
      if (prevTweak && prevTweak !== fid) {
        postFrameBridgeCmd(prevTweak, { cmd: 'set-inspect', enabled: false });
        setPickedElement(null);
        preDrillCamRef.current = null;
      }
      setSelectedFrameId(fid);
      setInteractiveFrameId(fid);
      tweakFrameIdRef.current = fid;
      setTweakFrameId(fid);
      postFrameBridgeCmd(fid, { cmd: 'set-inspect', enabled: true });
      const targetFrame = gestureCtxRef.current.activeBoard.frames.find(f => f.id === fid);
      if (targetFrame) {
        announce(`已开启「${targetFrame.code}」元素微调模式：单击元素实时调样式，双击直达 200% 精修视角`);
      }
    },
    [announce, clearTweakSession, postFrameBridgeCmd],
  );

  const exitInteractiveAndTweak = useCallback(() => {
    const hadDrill = Boolean(preDrillCamRef.current);
    const hadTweak = Boolean(tweakFrameIdRef.current);
    clearTweakSession(true);
    setInteractiveFrameId(null);
    if (hadTweak || hadDrill) {
      flashHud('Esc', hadDrill ? '已退出元素微调并还原视角' : '已退出元素微调模式');
    } else {
      flashHud('Esc', '已返回全画布自由平移与缩放');
    }
    announce('已退出帧内交互模式，恢复全画布自由平移与缩放');
  }, [announce, clearTweakSession, flashHud]);

  const hasPresentSelectedFrame = Boolean(activePresentItem);

  // Present spotlight ResizeObserver — 只测量舞台可用尺寸，不强拉底部放映小地图滚位
  useEffect(() => {
    if (!presentMode) return undefined;
    const el = presentSpotlightRef.current;
    if (!el) return undefined;
    const measureStage = () => {
      const nextW = Math.floor(el.clientWidth);
      const nextH = Math.floor(el.clientHeight);
      if (nextW > 120 && nextH > 120) {
        setPresentStageSize(prev => (prev.w === nextW && prev.h === nextH ? prev : { w: nextW, h: nextH }));
      }
    };
    measureStage();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measureStage);
    ro.observe(el);
    return () => ro.disconnect();
  }, [presentMode, hasPresentSelectedFrame]);

  // Present filmstrip silky rAF controller + smooth wheel + click-drag pan with release coast
  useEffect(() => {
    if (!presentMode) {
      reelLastKeyRef.current = null;
      reelLastScopeRef.current = null;
      reelMotionRef.current?.dispose();
      reelMotionRef.current = null;
      return undefined;
    }
    const track = presentReelTrackRef.current;
    if (!track) return undefined;

    const dock = track.closest<HTMLElement>('[data-cds-fade-host]');
    const syncReelFadeFast = (liveTrack: HTMLElement) => {
      const maxScroll = liveTrack.scrollWidth - liveTrack.clientWidth;
      let nextFade: 'left' | 'right' | 'both' | null = null;
      if (maxScroll > 3) {
        const canLeft = liveTrack.scrollLeft > 2;
        const canRight = liveTrack.scrollLeft < maxScroll - 2;
        nextFade = canLeft && canRight ? 'both' : canLeft ? 'left' : canRight ? 'right' : null;
      }
      if (nextFade === liveTrack.getAttribute('data-cds-fade-x')) return;
      if (nextFade === null) {
        liveTrack.removeAttribute('data-cds-fade-x');
      } else {
        liveTrack.setAttribute('data-cds-fade-x', nextFade);
      }
      if (dock) {
        if (nextFade === 'left' || nextFade === 'both') {
          dock.setAttribute('data-fade-left', 'true');
        } else {
          dock.removeAttribute('data-fade-left');
        }
        if (nextFade === 'right' || nextFade === 'both') {
          dock.setAttribute('data-fade-right', 'true');
        } else {
          dock.removeAttribute('data-fade-right');
        }
      }
    };

    const controller = createReelMotionController(
      () => presentReelTrackRef.current,
      liveTrack => {
        syncReelFadeFast(liveTrack);
      },
    );
    reelMotionRef.current = controller;
    syncScrollEdgeFade(track);

    const onReelWheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (Math.abs(event.deltaX) > Math.abs(event.deltaY)) {
        // 原生双指横滑 / 横滚轮：立刻交还控制权给系统 120fps 惯性
        controller.cancel();
        return;
      }
      if (event.deltaY === 0) return;
      if (track.scrollWidth <= track.clientWidth + 2) return;
      event.preventDefault();
      const normalized =
        event.deltaMode === 1
          ? event.deltaY * 32
          : event.deltaMode === 2
            ? event.deltaY * track.clientWidth
            : event.deltaY;
      controller.impulseWheel(normalized * 1.15);
    };

    let dragState: {
      pointerId: number;
      startX: number;
      startScrollLeft: number;
      lastX: number;
      lastAt: number;
      velocity: number;
      dragging: boolean;
    } | null = null;

    const onPointerDown = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || event.button !== 0) return;
      if (track.scrollWidth <= track.clientWidth + 2) return;
      dragState = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startScrollLeft: track.scrollLeft,
        lastX: event.clientX,
        lastAt: performance.now(),
        velocity: 0,
        dragging: false,
      };
    };

    const onPointerMove = (event: PointerEvent) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      if ((event.buttons & 1) === 0) {
        finishDrag(event);
        return;
      }
      const dx = event.clientX - dragState.startX;
      if (!dragState.dragging) {
        if (Math.abs(dx) < 6) return;
        dragState.dragging = true;
        controller.cancel();
        // 达到拖拽阈值才取消进行中的动画并重新锚定当前滚位，避免跳回 pointerdown 时的旧位置
        dragState.startX = event.clientX;
        dragState.startScrollLeft = track.scrollLeft;
        dragState.lastX = event.clientX;
        dragState.lastAt = performance.now();
        dragState.velocity = 0;
        track.dataset.dragging = 'true';
        try {
          track.setPointerCapture(event.pointerId);
        } catch {
          // ignore capture failure on synthetic pointers
        }
        return;
      }
      const now = performance.now();
      const dt = Math.max(4, now - dragState.lastAt);
      const stepDx = event.clientX - dragState.lastX;
      dragState.velocity = dragState.velocity * 0.45 + (stepDx / dt) * 0.55;
      dragState.lastX = event.clientX;
      dragState.lastAt = now;
      const maxScroll = Math.max(0, track.scrollWidth - track.clientWidth);
      track.scrollLeft = Math.max(0, Math.min(maxScroll, dragState.startScrollLeft - dx));
      syncReelFadeFast(track);
    };

    const finishDrag = (event: PointerEvent) => {
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      const wasDragging = dragState.dragging;
      const idleMs = performance.now() - dragState.lastAt;
      const releaseVelocity = idleMs < 80 ? dragState.velocity : 0;
      dragState = null;
      delete track.dataset.dragging;
      if (wasDragging) {
        reelSuppressClickUntilRef.current = performance.now() + 90;
        try {
          if (track.hasPointerCapture(event.pointerId)) {
            track.releasePointerCapture(event.pointerId);
          }
        } catch {
          // ignore
        }
        if (Math.abs(releaseVelocity) >= 0.08) {
          controller.startCoast(-releaseVelocity);
        }
      }
    };

    const onTouchStart = () => {
      controller.cancel();
    };

    // 仅在窗口/轨道宽度或内容总宽发生真实布局变化时（如拖窄窗口、横竖屏旋转或样式/字体就绪），
    // 若当前高亮卡被挤出视野则立即回中，绝不干扰用户手动滚轮/拖拽浏览小地图。
    let lastTrackWidth = track.clientWidth;
    let lastTrackScrollWidth = track.scrollWidth;
    const trackRo =
      typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver(() => {
            const nextWidth = track.clientWidth;
            const nextScrollWidth = track.scrollWidth;
            const geomChanged =
              Math.abs(nextWidth - lastTrackWidth) > 2 ||
              Math.abs(nextScrollWidth - lastTrackScrollWidth) > 2;
            if (!geomChanged) {
              syncScrollEdgeFade(track);
              return;
            }
            lastTrackWidth = nextWidth;
            lastTrackScrollWidth = nextScrollWidth;
            const activeTab = activePresentTabRef.current;
            if (activeTab && track.contains(activeTab)) {
              const tabRect = activeTab.getBoundingClientRect();
              const trackRect = track.getBoundingClientRect();
              if (tabRect.left < trackRect.left + 2 || tabRect.right > trackRect.right - 2) {
                const targetLeft = computeCenteredReelScrollLeft({
                  cardLeft: tabRect.left,
                  cardWidth: tabRect.width,
                  trackLeft: trackRect.left,
                  trackWidth: trackRect.width,
                  currentScrollLeft: track.scrollLeft,
                  scrollWidth: track.scrollWidth,
                });
                controller.glideTo(targetLeft, { immediate: true });
              }
            }
            syncScrollEdgeFade(track);
          })
        : null;
    trackRo?.observe(track);

    track.addEventListener('wheel', onReelWheel, { passive: false });
    track.addEventListener('pointerdown', onPointerDown);
    track.addEventListener('pointermove', onPointerMove);
    track.addEventListener('pointerup', finishDrag);
    track.addEventListener('pointercancel', finishDrag);
    window.addEventListener('pointerup', finishDrag);
    window.addEventListener('pointercancel', finishDrag);
    track.addEventListener('touchstart', onTouchStart, { passive: true });

    return () => {
      trackRo?.disconnect();
      track.removeEventListener('wheel', onReelWheel);
      track.removeEventListener('pointerdown', onPointerDown);
      track.removeEventListener('pointermove', onPointerMove);
      track.removeEventListener('pointerup', finishDrag);
      track.removeEventListener('pointercancel', finishDrag);
      window.removeEventListener('pointerup', finishDrag);
      window.removeEventListener('pointercancel', finishDrag);
      track.removeEventListener('touchstart', onTouchStart);
      delete track.dataset.dragging;
      controller.dispose();
      if (reelMotionRef.current === controller) {
        reelMotionRef.current = null;
      }
    };
  }, [presentMode, hasPresentSelectedFrame]);

  // 首尾循环等跨屏跳转时，在画面绘制前直接定位，避免一路掠过无关画框。
  useLayoutEffect(() => {
    if (!presentMode) return;
    const track = presentReelTrackRef.current;
    const tab = activePresentTabRef.current;
    const key = activePresentItem?.key ?? null;
    if (!track || !tab || !key) return;

    const isInitialOrScopeSwitch =
      reelLastKeyRef.current === null || reelLastScopeRef.current !== effectivePresentScope;
    reelLastKeyRef.current = key;
    reelLastScopeRef.current = effectivePresentScope;

    const tabRect = tab.getBoundingClientRect();
    const trackRect = track.getBoundingClientRect();
    const targetLeft = computeCenteredReelScrollLeft({
      cardLeft: tabRect.left,
      cardWidth: tabRect.width,
      trackLeft: trackRect.left,
      trackWidth: trackRect.width,
      currentScrollLeft: track.scrollLeft,
      scrollWidth: track.scrollWidth,
    });

    if (reelMotionRef.current) {
      const crossesViewport = Math.abs(targetLeft - track.scrollLeft) >= track.clientWidth;
      reelMotionRef.current.glideTo(targetLeft, { immediate: isInitialOrScopeSwitch || crossesViewport });
    } else {
      track.scrollLeft = targetLeft;
    }
    syncScrollEdgeFade(track);
  }, [presentMode, activePresentItem?.key, effectivePresentScope, presentPlaylist.length]);

  // Reset Present mode pinch multiplier whenever changing frame, fit mode, or exiting Present mode.
  useEffect(() => {
    setPresentZoom(1);
  }, [presentMode, activePresentItem?.key, presentFit]);

  // Present mode Apple Mac trackpad two-finger pinch-to-zoom (Ctrl+Wheel & Safari GestureEvent; per .claude/rules/gesture-unification.md).
  useEffect(() => {
    if (!presentMode) return undefined;
    const theater = presentTheaterRef.current;
    let presentSafariActive = false;
    let presentSafariLastScale = 1;
    let presentSafariLastAt = 0;

    const resetPresentSafari = () => {
      presentSafariActive = false;
      presentSafariLastScale = 1;
      presentSafariLastAt = 0;
    };

    const isPresentSafariActive = () => {
      if (!presentSafariActive) return false;
      if (performance.now() - presentSafariLastAt > 1500) {
        resetPresentSafari();
        return false;
      }
      return true;
    };

    const isInsideTheater = (target: EventTarget | null) => {
      if (!theater) return false;
      if (target instanceof Element && target.closest('[role="dialog"]')) return false;
      return target instanceof Node && theater.contains(target);
    };

    const onPresentWheel = (event: WheelEvent) => {
      if (event.defaultPrevented || !isInsideTheater(event.target)) return;
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      if (isPresentSafariActive()) return;
      setPresentZoom(prev => computeNextPresentZoom(prev, event.deltaY, event.deltaMode));
    };

    const onPresentGestureStart = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isInsideTheater(rawEvent.target)) return;
      const event = rawEvent as WebKitGestureEvent;
      event.preventDefault();
      presentSafariActive = true;
      presentSafariLastAt = performance.now();
      presentSafariLastScale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
    };

    const onPresentGestureChange = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isInsideTheater(rawEvent.target)) return;
      const event = rawEvent as WebKitGestureEvent;
      event.preventDefault();
      if (!presentSafariActive) return;
      presentSafariLastAt = performance.now();
      const curScale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
      const ratio = presentSafariLastScale > 0 ? curScale / presentSafariLastScale : 1;
      presentSafariLastScale = curScale;
      if (Math.abs(ratio - 1) <= 0.0005) return;
      setPresentZoom(prev => computeNextPresentZoomByRatio(prev, ratio));
    };

    const onPresentGestureEnd = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isInsideTheater(rawEvent.target)) return;
      rawEvent.preventDefault();
      resetPresentSafari();
    };

    theater?.addEventListener('wheel', onPresentWheel, { passive: false });
    theater?.addEventListener('gesturestart', onPresentGestureStart, { passive: false });
    theater?.addEventListener('gesturechange', onPresentGestureChange, { passive: false });
    theater?.addEventListener('gestureend', onPresentGestureEnd, { passive: false });
    window.addEventListener('blur', resetPresentSafari);
    return () => {
      theater?.removeEventListener('wheel', onPresentWheel);
      theater?.removeEventListener('gesturestart', onPresentGestureStart);
      theater?.removeEventListener('gesturechange', onPresentGestureChange);
      theater?.removeEventListener('gestureend', onPresentGestureEnd);
      window.removeEventListener('blur', resetPresentSafari);
    };
  }, [presentMode, hasPresentSelectedFrame]);

  const focusSingleFrameRef = useRef<(frameId: string, immediate?: boolean) => void>(() => {});

  // Listen for bridge messages (Escape / Arrow / Prototype Nav Guard / Ctrl+Wheel pinch / Real-DOM Inspector) from active sandboxed iframe
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const data = event.data;
      if (!data || typeof data !== 'object' || data.__cdsBoardBridge !== true) return;
      if (data.kind === 'bridge-ready' && typeof data.frameId === 'string') {
        if (tweakFrameIdRef.current === data.frameId) {
          postFrameBridgeCmd(data.frameId, { cmd: 'set-inspect', enabled: true });
        }
      } else if (data.kind === 'frame-pointerdown') {
        if (moreToolsRef.current?.open) {
          moreToolsRef.current.open = false;
        }
      } else if (data.kind === 'escape') {
        if (moreToolsRef.current?.open) {
          moreToolsRef.current.open = false;
          return;
        }
        if (gestureCtxRef.current.presentMode) {
          if (presentSheetMenuOpenRef.current) {
            setPresentSheetMenuOpen(false);
            return;
          }
          const curItem = gestureCtxRef.current.activePresentItem;
          gestureCtxRef.current.onTogglePresent(false, curItem?.frame.code, curItem?.sheet.id, {
            fromOverview: gestureCtxRef.current.presentReturnToOverview,
          });
        } else {
          exitInteractiveAndTweak();
        }
      } else if (
        data.kind === 'arrow-step' &&
        (data.key === 'ArrowLeft' || data.key === 'ArrowRight') &&
        gestureCtxRef.current.presentMode
      ) {
        if (gestureCtxRef.current.isCurtainActive) {
          setCurtainPct(prev =>
            Math.max(0, Math.min(100, prev + (data.key === 'ArrowRight' ? 5 : -5))),
          );
          return;
        }
        const list = gestureCtxRef.current.presentPlaylist;
        if (!list.length) return;
        const curKey = gestureCtxRef.current.activePresentItem?.key ?? list[0].key;
        const idx = Math.max(0, list.findIndex(item => item.key === curKey));
        const nextIdx =
          data.key === 'ArrowRight'
            ? (idx + 1) % list.length
            : (idx - 1 + list.length) % list.length;
        const nextItem = list[nextIdx];
        if (nextItem) {
          pendingSheetNarrowRef.current = null;
          setActivePresentKey(nextItem.key);
          if (nextItem.sheet.id === gestureCtxRef.current.displayedSheetId) {
            setSelectedFrameId(nextItem.frame.id);
          }
        }
      } else if (data.kind === 'proto-nav') {
        const ctx = gestureCtxRef.current;
        const curPresentSheet = ctx.presentMode ? ctx.activePresentItem?.sheet : undefined;
        const siblingFrames = curPresentSheet ? curPresentSheet.frames : ctx.activeBoard.frames;
        const sourceFrameId =
          typeof data.frameId === 'string'
            ? data.frameId
            : (ctx.presentMode ? ctx.activePresentItem?.frame.id : ctx.selectedFrame?.id) ?? '';
        const navInput: BoardProtoNavInput = {
          navKind: data.navKind,
          href: typeof data.href === 'string' ? data.href : '',
          frameHint: typeof data.frameHint === 'string' ? data.frameHint : '',
          label: typeof data.label === 'string' ? data.label : '',
          isNav: Boolean(data.isNav),
        };
        const resolved = resolveBoardSiblingFrameTarget(siblingFrames, sourceFrameId, navInput);
        if (resolved?.kind === 'switch') {
          const target = resolved.frame;
          const cleanTitle = cleanFrameDisplayTitle(target.code, target.title);
          if (ctx.presentMode && curPresentSheet) {
            pendingSheetNarrowRef.current = null;
            setActivePresentKey(`${curPresentSheet.id}::${target.id}`);
            if (curPresentSheet.id === ctx.displayedSheetId) {
              setSelectedFrameId(target.id);
            }
          } else {
            setSelectedFrameId(target.id);
            setInteractiveFrameId(target.id);
            focusSingleFrameRef.current(target.id);
          }
          const msg = `已跳转至草稿关联画面「${cleanTitle}」`;
          flashHud(target.code, msg);
          announce(`${target.code} · ${msg}`);
        } else if (resolved?.kind === 'current') {
          flashHud(resolved.frame.code, '当前已在此画面');
        } else {
          const labelText = navInput.label ? `「${navInput.label}」` : '';
          const msg =
            navInput.navKind === 'external'
              ? `沙箱演示已拦截外部跳转${labelText}，保持当前画面`
              : navInput.navKind === 'form'
                ? '静态原型已拦截表单提交，保持当前画面'
                : navInput.isNav && labelText
                  ? `当前纸张未包含${labelText}独立画面，已保留在当前帧`
                  : `${labelText ? `${labelText}为` : '该项为'}静态原型占位链接，已保留在当前帧`;
          flashHud('原型占位', msg);
          announce(msg);
        }
      } else if (
        data.kind === 'element-picked' ||
        data.kind === 'tweaks-updated' ||
        data.kind === 'inspect-state'
      ) {
        if (typeof data.frameId === 'string' && Array.isArray(data.tweaks)) {
          const nextList = data.tweaks as BoardVisualTweakItem[];
          setTweaksByFrame(prev => ({ ...prev, [data.frameId]: nextList }));
        }
        if (typeof data.frameId === 'string' && data.frameId === tweakFrameIdRef.current) {
          if (data.picked !== undefined) {
            const snap = (data.picked as BoardPickedElementSnapshot | null) ?? null;
            setPickedElement(snap);
            if (data.kind === 'element-picked' && snap?.drillRequested) {
              drillToPickedElement(data.frameId, snap);
            }
          }
        }
      } else if (data.kind === 'pinch' && typeof data.deltaY === 'number') {
        const dMode = typeof data.deltaMode === 'number' ? data.deltaMode : 0;
        if (gestureCtxRef.current.presentMode) {
          setPresentZoom(prev => computeNextPresentZoom(prev, data.deltaY, dMode));
          return;
        }
        const stage = stageRef.current;
        if (!stage) return;
        stopCameraAnim();
        userMovedCameraRef.current = true;
        const rect = stage.getBoundingClientRect();
        const cur = cameraRef.current;
        let sx = rect.width / 2;
        let sy = rect.height / 2;
        if (
          typeof data.frameId === 'string' &&
          typeof data.clientX === 'number' &&
          typeof data.clientY === 'number'
        ) {
          const frameNode = stage.querySelector<HTMLElement>(
            `.db-frame-node[data-frame-id="${CSS.escape(data.frameId)}"] .db-frame-viewport`,
          );
          if (frameNode) {
            const fr = frameNode.getBoundingClientRect();
            sx = fr.left - rect.left + data.clientX * cur.zoom;
            sy = fr.top - rect.top + data.clientY * cur.zoom;
          }
        }
        const clampedStep = computeBoardPinchZoomStep(data.deltaY, dMode);
        const nextZ = Number(
          Math.min(
            MAX_CANVAS_ZOOM,
            Math.max(MIN_CANVAS_ZOOM, cur.zoom * Math.exp(clampedStep)),
          ).toFixed(4),
        );
        const wx = (sx - cur.x) / cur.zoom;
        const wy = (sy - cur.y) / cur.zoom;
        applyCameraDom(sx - wx * nextZ, sy - wy * nextZ, nextZ, false);
      } else if (data.kind === 'safari-pinch' && typeof data.scaleRatio === 'number' && data.scaleRatio > 0) {
        if (gestureCtxRef.current.presentMode) {
          setPresentZoom(prev => computeNextPresentZoomByRatio(prev, data.scaleRatio));
          return;
        }
        const stage = stageRef.current;
        if (!stage) return;
        stopCameraAnim();
        userMovedCameraRef.current = true;
        const rect = stage.getBoundingClientRect();
        const cur = cameraRef.current;
        let sx = rect.width / 2;
        let sy = rect.height / 2;
        if (typeof data.frameId === 'string') {
          const frameNode = stage.querySelector<HTMLElement>(
            `.db-frame-node[data-frame-id="${CSS.escape(data.frameId)}"] .db-frame-viewport`,
          );
          if (frameNode) {
            const fr = frameNode.getBoundingClientRect();
            const hasPoint =
              typeof data.clientX === 'number' &&
              typeof data.clientY === 'number' &&
              (data.clientX !== 0 || data.clientY !== 0);
            sx = hasPoint ? fr.left - rect.left + data.clientX * cur.zoom : fr.left - rect.left + fr.width / 2;
            sy = hasPoint ? fr.top - rect.top + data.clientY * cur.zoom : fr.top - rect.top + fr.height / 2;
          }
        } else if (lastPointerRef.current) {
          sx = Math.max(0, Math.min(rect.width, lastPointerRef.current.x - rect.left));
          sy = Math.max(0, Math.min(rect.height, lastPointerRef.current.y - rect.top));
        }
        const nextZ = Number(
          Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, cur.zoom * data.scaleRatio)).toFixed(4),
        );
        const wx = (sx - cur.x) / cur.zoom;
        const wy = (sy - cur.y) / cur.zoom;
        applyCameraDom(sx - wx * nextZ, sy - wy * nextZ, nextZ, false);
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [applyCameraDom, drillToPickedElement, exitInteractiveAndTweak, postFrameBridgeCmd, stopCameraAnim]);

  const fitAllFrames = useCallback(
    (
      frames: readonly DesignBoardFrame[] = gestureCtxRef.current.activeBoard.frames,
      notes: readonly DesignBoardNote[] | undefined = gestureCtxRef.current.activeBoard.notes,
      immediate = false,
    ) => {
      const el = stageRef.current;
      const includeNotes = notesVisibleRef.current && (notes?.length ?? 0) > 0;
      if (!el || (!frames.length && !includeNotes) || isMobileBoardViewport()) return;
      // 使用未受 RouteMotion 卡片展开缩放影响的本地布局宽高，防止首帧 getBoundingClientRect 被缩窄导致多列偏右
      const stageW = el.clientWidth || el.getBoundingClientRect().width;
      const stageH = el.clientHeight || el.getBoundingClientRect().height;
      if (stageW < 120 || stageH < 120) return;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      const frameFooterH = embedMode ? 40 : 74;
      for (const f of frames) {
        const headerOffset = f.width >= 720 ? 236 : 168;
        minX = Math.min(minX, f.x);
        minY = Math.min(minY, f.y);
        maxX = Math.max(maxX, f.x + f.width);
        maxY = Math.max(maxY, f.y + headerOffset + f.height + frameFooterH);
      }
      if (notesVisibleRef.current) {
        for (const n of notes ?? []) {
          minX = Math.min(minX, n.x);
          minY = Math.min(minY, n.y);
          maxX = Math.max(maxX, n.x + n.width);
          maxY = Math.max(maxY, n.y + n.height);
        }
      }

      const contentW = Math.max(240, maxX - minX);
      const contentH = Math.max(240, maxY - minY);
      const padX = 28;
      const padTop = notesVisibleRef.current ? 24 : 52;
      const padBottom = 58;
      const availW = Math.max(200, stageW - padX * 2);
      const availH = Math.max(200, stageH - padTop - padBottom);
      const nextZoom = Number(
        Math.min(1.04, Math.max(MIN_CANVAS_ZOOM, Math.min(availW / contentW, availH / contentH))).toFixed(4),
      );
      const centeredX = Math.round((stageW - contentW * nextZoom) / 2 - minX * nextZoom);
      const centeredY = Math.round(padTop + (availH - contentH * nextZoom) / 2 - minY * nextZoom);
      preDrillCamRef.current = null;
      if (!immediate) userMovedCameraRef.current = true;
      animateCameraTo(centeredX, centeredY, nextZoom, immediate);
    },
    [embedMode, animateCameraTo],
  );

  const fitReadingView = useCallback(
    (
      frames: readonly DesignBoardFrame[] = gestureCtxRef.current.activeBoard.frames,
      notes: readonly DesignBoardNote[] | undefined = gestureCtxRef.current.activeBoard.notes,
      immediate = false,
    ) => {
      const el = stageRef.current;
      const includeNotes = notesVisibleRef.current && (notes?.length ?? 0) > 0;
      if (!el || (!frames.length && !includeNotes) || isMobileBoardViewport()) return;
      if (!frames.length) {
        fitAllFrames(frames, notes, immediate);
        return;
      }
      const stageW = el.clientWidth || el.getBoundingClientRect().width;
      const stageH = el.clientHeight || el.getBoundingClientRect().height;
      if (stageW < 120 || stageH < 120) return;

      const ordered = [...frames].sort((a, b) => (Math.abs(a.y - b.y) > 120 ? a.y - b.y : a.x - b.x));
      const hasWideDesktop = ordered.some(f => f.width >= 720);
      const sliceCount = hasWideDesktop ? Math.min(2, ordered.length) : Math.min(4, ordered.length);
      const slice = ordered.slice(0, sliceCount);
      const sliceIds = new Set(slice.map(f => f.id));
      const frameFooterH = embedMode ? 40 : 74;

      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const f of slice) {
        minX = Math.min(minX, f.x);
        minY = Math.min(minY, f.y);
        maxX = Math.max(maxX, f.x + f.width);
        maxY = Math.max(maxY, f.y + f.height + frameFooterH);
      }
      const sliceMinX = minX;
      const sliceMaxX = maxX;
      if (notesVisibleRef.current) {
        for (const n of notes ?? []) {
          const linkedToSlice = Boolean(n.linkedFrameId && sliceIds.has(n.linkedFrameId));
          const unlinkedNearSlice =
            !n.linkedFrameId && n.x + n.width >= sliceMinX - 160 && n.x <= sliceMaxX + 160;
          if (linkedToSlice || unlinkedNearSlice) {
            minX = Math.min(minX, n.x);
            minY = Math.min(minY, n.y);
            maxX = Math.max(maxX, n.x + n.width);
            maxY = Math.max(maxY, n.y + n.height);
          }
        }
      }

      const contentW = Math.max(240, maxX - minX);
      const contentH = Math.max(240, maxY - minY);
      const padX = 28;
      const padTop = notesVisibleRef.current ? 24 : 52;
      const padBottom = 58;
      const availW = Math.max(200, stageW - padX * 2);
      const availH = Math.max(200, stageH - padTop - padBottom);
      const nextZoom = Number(
        Math.min(1, Math.max(0.28, Math.min(availW / contentW, availH / contentH))).toFixed(4),
      );
      const targetX = Math.round((stageW - contentW * nextZoom) / 2 - minX * nextZoom);
      const targetY = Math.round(padTop + (availH - contentH * nextZoom) / 2 - minY * nextZoom);
      preDrillCamRef.current = null;
      if (!immediate) userMovedCameraRef.current = true;
      animateCameraTo(targetX, targetY, nextZoom, immediate);
    },
    [embedMode, animateCameraTo, fitAllFrames],
  );

  const focusSingleFrame = useCallback(
    (frameId: string, immediate = false) => {
      const el = stageRef.current;
      const board = gestureCtxRef.current.activeBoard;
      const target = board.frames.find(f => f.id === frameId);
      if (!target) return;
      setSelectedFrameId(frameId);
      if (!el || isMobileBoardViewport()) return;
      const stageW = el.clientWidth || el.getBoundingClientRect().width;
      const stageH = el.clientHeight || el.getBoundingClientRect().height;
      const linkedNote = notesVisibleRef.current
        ? (board.notes ?? []).find(n => n.linkedFrameId === target.id)
        : undefined;
      const topWorldY = linkedNote ? Math.min(target.y, linkedNote.y) : target.y;
      const noteLeadWorldH = Math.max(0, target.y - topWorldY);
      const worldArtboardH = Math.max(200, target.height + noteLeadWorldH);
      const padTop = 20;
      const padBottom = 72;
      const padX = 36;
      const chromeTopPx = 40;
      const chromeBottomPx = embedMode ? 12 : 46;
      const chromeScreenH = chromeTopPx + chromeBottomPx;
      const availW = Math.max(200, stageW - padX * 2);
      const availScreenH = Math.max(220, stageH - padTop - padBottom);
      const availArtboardH = Math.max(150, availScreenH - chromeScreenH);
      const nextZoom = Number(
        Math.min(1.0, Math.max(0.22, Math.min(availW / target.width, availArtboardH / worldArtboardH))).toFixed(4),
      );
      const totalRenderedScreenH = worldArtboardH * nextZoom + chromeScreenH;
      const topScreenY = padTop + Math.max(0, (availScreenH - totalRenderedScreenH) / 2);
      const targetPanX = Math.round(stageW / 2 - (target.x + target.width / 2) * nextZoom);
      const targetPanY = Math.round(topScreenY - topWorldY * nextZoom);
      preDrillCamRef.current = null;
      userMovedCameraRef.current = true;
      animateCameraTo(targetPanX, targetPanY, nextZoom, immediate);
      announce(`已居中聚焦画框 ${target.code} · ${cleanFrameDisplayTitle(target.code, target.title)}`);
    },
    [embedMode, announce, animateCameraTo],
  );
  focusSingleFrameRef.current = focusSingleFrame;

  useEffect(() => {
    // 即使新纸张已有恢复点、无需另启动动画，也要撤掉旧纸张尚未执行的帧。
    cancelCameraAnim();
    if (presentMode || isMobile) return undefined;
    userMovedCameraRef.current = false;
    const currentBoard = gestureCtxRef.current.activeBoard;
    if (initialFrameCode) {
      const hit = currentBoard.frames.find(
        f => f.code.toLowerCase() === initialFrameCode.toLowerCase() || f.id === initialFrameCode,
      );
      if (hit) {
        focusSingleFrame(hit.id, true);
        return undefined;
      }
    }
    const sheetKeyForCam =
      currentBoard.viewedSheetId ?? currentBoard.sheetId ?? currentBoard.activeSheetId;
    const remembered = !embedMode
      ? readSavedBoardCamera(projectId, currentBoard.id, sheetKeyForCam)
      : null;
    if (remembered) {
      const stageEl = stageRef.current;
      const stageW = stageEl ? stageEl.clientWidth || stageEl.getBoundingClientRect().width : 0;
      const stageH = stageEl ? stageEl.clientHeight || stageEl.getBoundingClientRect().height : 0;
      const visibleNotes = isMobile || notesVisibleRef.current ? currentBoard.notes : undefined;
      const hasFullContent =
        !currentBoard.summaryProjection &&
        !currentBoard.frames.some(f => f.htmlOmitted) &&
        (currentBoard.frames.length > 0 || (visibleNotes?.length ?? 0) > 0);
      if (hasFullContent && stageW >= 120 && stageH >= 120) {
        const vis = evaluateBoardCameraVisibility(
          remembered,
          stageW,
          stageH,
          currentBoard.frames,
          visibleNotes,
        );
        if (!vis.hasVisibleFrame) {
          clearSavedBoardCamera(projectId, currentBoard.id, sheetKeyForCam);
        } else {
          userMovedCameraRef.current = true;
          applyCameraDom(remembered.x, remembered.y, remembered.zoom, true);
          return undefined;
        }
      } else {
        userMovedCameraRef.current = true;
        applyCameraDom(remembered.x, remembered.y, remembered.zoom, true);
        return undefined;
      }
    }
    // 首次打开未记录镜头或旧记忆镜头整屏无画框可见时，完整居中适配当前屏幕（绝不改变任何已保存画框坐标）
    fitAllFrames(currentBoard.frames, currentBoard.notes, true);
    const el = stageRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    let lastW = Math.round(el.clientWidth);
    let lastH = Math.round(el.clientHeight);
    const ro = new ResizeObserver(entries => {
      const cr = entries[0]?.contentRect;
      const w = Math.round(cr?.width ?? 0);
      const h = Math.round(cr?.height ?? 0);
      if (
        !dragStateRef.current &&
        !userMovedCameraRef.current &&
        w >= 720 &&
        (Math.abs(w - lastW) > 24 || Math.abs(h - lastH) > 24)
      ) {
        lastW = w;
        lastH = h;
        const latest = gestureCtxRef.current.activeBoard;
        fitAllFrames(latest.frames, latest.notes, true);
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [activeBoard.id, displayedSheetId, projectId, embedMode, isFullscreen, isMobile, presentMode, initialFrameCode, cancelCameraAnim, applyCameraDom, fitAllFrames, focusSingleFrame]);

  // 异步水合对齐守卫：仅针对从主页截断摘要（frames.length < totalFrameCount 或 0 -> N）首次水合完整帧的那一次自动重算居中镜头；正常拖拽摆位、调宽或增删画框绝不干扰镜头
  const boardSheetKey = `${activeBoard.id}:${displayedSheetId}`;
  const isSummaryProjection =
    activeBoard.frames.length === 0 ||
    Boolean(activeBoard.summaryProjection) ||
    activeBoard.frames.some(f => f.htmlOmitted);
  const pendingHydrationFitRef = useRef<{ key: string; armed: boolean }>({
    key: boardSheetKey,
    armed: isSummaryProjection,
  });
  if (pendingHydrationFitRef.current.key !== boardSheetKey) {
    pendingHydrationFitRef.current = { key: boardSheetKey, armed: isSummaryProjection };
  } else if (isSummaryProjection) {
    pendingHydrationFitRef.current.armed = true;
  }
  useEffect(() => {
    if (!pendingHydrationFitRef.current.armed || isSummaryProjection) return;
    pendingHydrationFitRef.current.armed = false;
    if (presentMode || isMobile || initialFrameCode) return;
    const currentBoard = gestureCtxRef.current.activeBoard;
    const sheetKeyForCam =
      currentBoard.viewedSheetId ?? currentBoard.sheetId ?? currentBoard.activeSheetId;
    const remembered = !embedMode
      ? readSavedBoardCamera(projectId, currentBoard.id, sheetKeyForCam)
      : null;
    if (remembered) {
      const stageEl = stageRef.current;
      const stageW = stageEl ? stageEl.clientWidth || stageEl.getBoundingClientRect().width : 0;
      const stageH = stageEl ? stageEl.clientHeight || stageEl.getBoundingClientRect().height : 0;
      const visibleNotes = isMobile || notesVisibleRef.current ? currentBoard.notes : undefined;
      if ((currentBoard.frames.length > 0 || (visibleNotes?.length ?? 0) > 0) && stageW >= 120 && stageH >= 120) {
        const vis = evaluateBoardCameraVisibility(
          remembered,
          stageW,
          stageH,
          currentBoard.frames,
          visibleNotes,
        );
        if (vis.hasVisibleFrame) {
          userMovedCameraRef.current = true;
          applyCameraDom(remembered.x, remembered.y, remembered.zoom, true);
          return;
        }
        clearSavedBoardCamera(projectId, currentBoard.id, sheetKeyForCam);
        userMovedCameraRef.current = false;
      } else {
        return;
      }
    }
    if (userMovedCameraRef.current) return;
    fitAllFrames(currentBoard.frames, currentBoard.notes, true);
  }, [boardSheetKey, isSummaryProjection, activeBoard.frames.length, presentMode, isMobile, initialFrameCode, embedMode, projectId, applyCameraDom, fitAllFrames]);

  // 120fps GPU Pan/Zoom, Canvas-First Hit Shield, Local-Draft Node Drag (single commit on mouseup), and Smooth Exponential Pinch/Wheel
  useEffect(() => {
    if (presentMode) return undefined;
    const stage = stageRef.current;
    if (!stage) return undefined;

    const clearNativeSelection = () => {
      try {
        const sel = window.getSelection?.();
        if (sel && sel.rangeCount > 0) sel.removeAllRanges();
      } catch {
        /* ignore selection access errors */
      }
    };

    const preventNativeDragOrSelect = (event: Event) => {
      if (isMobileBoardViewport()) return;
      const target = event.target as HTMLElement | null;
      if (target?.closest('input, textarea, [contenteditable="true"]')) return;
      event.preventDefault();
    };

    const resetDragUi = (pointerId?: number) => {
      const active = dragStateRef.current;
      dragStateRef.current = null;
      const pid = pointerId ?? active?.pointerId;
      try {
        if (typeof pid === 'number' && stage.hasPointerCapture?.(pid)) {
          stage.releasePointerCapture(pid);
        }
      } catch {
        /* ignore already released pointer */
      }
      setPanning(false);
      setDraggingFrame(false);
      setSnapY(null);
      setMarquee(null);
    };

    const captureStagePointer = (pointerId: number) => {
      try {
        stage.setPointerCapture?.(pointerId);
      } catch {
        /* synthetic test events without hardware pointerId proceed cleanly */
      }
    };

    const onDown = (event: PointerEvent) => {
      if (isMobileBoardViewport()) return;
      if (dragStateRef.current) return;
      // On macOS, Control + Left Click opens native contextmenu without reliable pointerup.
      if (
        event.pointerType === 'mouse' &&
        ((event.button !== 0 && event.button !== 1) ||
          (isMacPlatformRef.current && event.button === 0 && event.ctrlKey))
      ) {
        return;
      }
      const startedWithButtons = typeof event.buttons === 'number' && event.buttons > 0;
      const target = event.target as HTMLElement | null;
      if (!target || target.closest('.db-float-bar, .db-minimap-dock, .db-interact-banner, .db-tweak-capsule')) return;
      const ctx = gestureCtxRef.current;
      const handActive = ctx.toolMode === 'hand' || ctx.spaceHeld || event.button === 1;

      if (ctx.interactiveFrameId) {
        const ownerArticle = target.closest<HTMLElement>('.db-frame-node');
        if (!ownerArticle || ownerArticle.dataset.frameId !== ctx.interactiveFrameId || handActive) {
          clearTweakSession(true);
          setInteractiveFrameId(null);
        }
      }

      const resizer = target.closest<HTMLElement>('[data-frame-resize]');
      if (resizer && ctx.canWrite && !ctx.embedMode && !handActive && event.button === 0) {
        event.preventDefault();
        event.stopPropagation();
        clearNativeSelection();
        stopCameraAnim();
        const frameId = resizer.dataset.frameResize!;
        const frame = ctx.activeBoard.frames.find(f => f.id === frameId);
        if (!frame) return;
        captureStagePointer(event.pointerId);
        setSelectedFrameId(frameId);
        setDraggingFrame(true);
        dragStateRef.current = {
          kind: 'resize-frame',
          pointerId: event.pointerId,
          frameId,
          startX: event.clientX,
          startY: event.clientY,
          origX: frame.x,
          origY: frame.y,
          origW: frame.width,
          origH: frame.height,
          moved: false,
          startedWithButtons,
        };
        return;
      }

      const frameHandle = target.closest<HTMLElement>('[data-frame-drag]');
      const noteHandle = target.closest<HTMLElement>('[data-note-drag]');
      if (
        (frameHandle || noteHandle) &&
        ctx.canWrite &&
        !ctx.embedMode &&
        !handActive &&
        ctx.toolMode !== 'connect' &&
        event.button === 0 &&
        !target.closest('button')
      ) {
        event.preventDefault();
        clearNativeSelection();
        stopCameraAnim();
        const primaryId = frameHandle ? frameHandle.dataset.frameDrag! : noteHandle!.dataset.noteDrag!;
        if (frameHandle) setSelectedFrameId(primaryId);
        const batchSet =
          ctx.multiSelectedIds.includes(primaryId) && ctx.multiSelectedIds.length > 1
            ? new Set(ctx.multiSelectedIds)
            : new Set([primaryId]);
        const frameOrigins = new Map<string, { x: number; y: number; width: number; height: number }>();
        const noteOrigins = new Map<string, { x: number; y: number }>();
        for (const f of ctx.activeBoard.frames) {
          if (batchSet.has(f.id)) frameOrigins.set(f.id, { x: f.x, y: f.y, width: f.width, height: f.height });
        }
        for (const n of ctx.activeBoard.notes ?? []) {
          if (batchSet.has(n.id) || (n.linkedFrameId && frameOrigins.has(n.linkedFrameId))) {
            noteOrigins.set(n.id, { x: n.x, y: n.y });
          }
        }
        setDraggingFrame(true);
        dragStateRef.current = {
          kind: 'move-nodes',
          pointerId: event.pointerId,
          primaryId,
          startX: event.clientX,
          startY: event.clientY,
          frameOrigins,
          noteOrigins,
          moved: false,
          startedWithButtons,
        };
        return;
      }

      // Shift + Left-Drag on empty canvas => Marquee multi-selection
      if (
        ctx.toolMode === 'select' &&
        event.shiftKey &&
        !handActive &&
        event.button === 0 &&
        !target.closest('.db-frame-node, .db-note-card, .db-edge-pill')
      ) {
        event.preventDefault();
        clearNativeSelection();
        stopCameraAnim();
        captureStagePointer(event.pointerId);
        const rect = stage.getBoundingClientRect();
        const sx = event.clientX - rect.left;
        const sy = event.clientY - rect.top;
        setMultiSelectedIds([]);
        setMarquee({ x: sx, y: sy, w: 0, h: 0 });
        dragStateRef.current = {
          kind: 'marquee',
          pointerId: event.pointerId,
          stageLeft: rect.left,
          stageTop: rect.top,
          startX: sx,
          startY: sy,
          startedWithButtons,
        };
        return;
      }

      // Claude Design / FigJam natural pan: Left-drag on empty canvas, read-only notes, OR non-interactive frame shield pans immediately!
      const shield = target.closest<HTMLElement>('[data-frame-shield]');
      const readOnlyNote = (!ctx.canWrite || ctx.embedMode) && Boolean(target.closest('.db-note-card'));
      if (
        handActive ||
        (event.button === 0 &&
          ctx.toolMode !== 'connect' &&
          (Boolean(shield) ||
            (readOnlyNote && !target.closest('button')) ||
            !target.closest('.db-frame-node, .db-note-card, .db-edge-pill, button')))
      ) {
        event.preventDefault();
        clearNativeSelection();
        stopCameraAnim();
        const cur = cameraRef.current;
        dragStateRef.current = {
          kind: 'pan',
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          origX: cur.x,
          origY: cur.y,
          selectCandidateFrameId: shield?.dataset.frameShield,
          handStarted: handActive,
          moved: false,
          startedWithButtons,
          samples: [{ x: event.clientX, y: event.clientY, t: performance.now() }],
        };
      }
    };

    const scheduleDraftSync = () => {
      if (dragRafRef.current !== null) return;
      dragRafRef.current = window.requestAnimationFrame(() => {
        dragRafRef.current = null;
        setDraftGeometry(
          draftGeometryRef.current
            ? {
                frames: new Map(draftGeometryRef.current.frames),
                notes: new Map(draftGeometryRef.current.notes),
              }
            : null,
        );
      });
    };

    const onMove = (event: PointerEvent) => {
      if (typeof event.clientX === 'number' && typeof event.clientY === 'number') {
        lastPointerRef.current = { x: event.clientX, y: event.clientY };
      }
      const dragState = dragStateRef.current;
      if (!dragState || event.pointerId !== dragState.pointerId) return;
      if (
        dragState.startedWithButtons &&
        event.pointerType === 'mouse' &&
        typeof event.buttons === 'number' &&
        event.buttons === 0
      ) {
        onUp(event);
        return;
      }
      const ctx = gestureCtxRef.current;
      if (dragState.kind === 'pan') {
        const dxScreen = event.clientX - dragState.startX;
        const dyScreen = event.clientY - dragState.startY;
        if (!dragState.moved && Math.hypot(dxScreen, dyScreen) < 2.5) return;
        if (!dragState.moved) {
          dragState.moved = true;
          userMovedCameraRef.current = true;
          captureStagePointer(event.pointerId);
          clearNativeSelection();
          setPanning(true);
        }
        const now = performance.now();
        dragState.samples.push({ x: event.clientX, y: event.clientY, t: now });
        while (dragState.samples.length > 6 || (dragState.samples.length > 2 && now - dragState.samples[0].t > 90)) {
          dragState.samples.shift();
        }
        applyCameraDom(dragState.origX + dxScreen, dragState.origY + dyScreen, cameraRef.current.zoom, false);
      } else if (dragState.kind === 'resize-frame') {
        const dw = (event.clientX - dragState.startX) / cameraRef.current.zoom;
        const dh = (event.clientY - dragState.startY) / cameraRef.current.zoom;
        const nextW = Math.min(1800, Math.max(280, Math.round(dragState.origW + dw)));
        const nextH = Math.min(1800, Math.max(280, Math.round(dragState.origH + dh)));
        dragState.moved = true;
        const framesMap = new Map<string, { x: number; y: number; width: number; height: number }>();
        framesMap.set(dragState.frameId, {
          x: dragState.origX,
          y: dragState.origY,
          width: nextW,
          height: nextH,
        });
        draftGeometryRef.current = { frames: framesMap, notes: new Map() };
        scheduleDraftSync();
      } else if (dragState.kind === 'move-nodes') {
        let dx = Math.round((event.clientX - dragState.startX) / cameraRef.current.zoom);
        let dy = Math.round((event.clientY - dragState.startY) / cameraRef.current.zoom);
        if (!dragState.moved && Math.abs(dx) < 2 && Math.abs(dy) < 2) return;
        if (!dragState.moved) {
          dragState.moved = true;
          captureStagePointer(event.pointerId);
        }
        let aligned: number | null = null;
        const primaryOrig = dragState.frameOrigins.get(dragState.primaryId);
        if (primaryOrig && dragState.frameOrigins.size === 1) {
          const candidateY = primaryOrig.y + dy;
          for (const sibling of ctx.activeBoard.frames) {
            if (sibling.id !== dragState.primaryId && Math.abs(sibling.y - candidateY) < 12) {
              dy = sibling.y - primaryOrig.y;
              aligned = sibling.y;
              break;
            }
          }
        }
        setSnapY(aligned);
        const framesMap = new Map<string, { x: number; y: number; width: number; height: number }>();
        for (const [fid, orig] of dragState.frameOrigins) {
          framesMap.set(fid, { x: orig.x + dx, y: orig.y + dy, width: orig.width, height: orig.height });
        }
        const notesMap = new Map<string, { x: number; y: number }>();
        for (const [nid, orig] of dragState.noteOrigins) {
          notesMap.set(nid, { x: orig.x + dx, y: orig.y + dy });
        }
        draftGeometryRef.current = { frames: framesMap, notes: notesMap };
        scheduleDraftSync();
      } else if (dragState.kind === 'marquee') {
        const cx = event.clientX - dragState.stageLeft;
        const cy = event.clientY - dragState.stageTop;
        const x = Math.min(dragState.startX, cx);
        const y = Math.min(dragState.startY, cy);
        const w = Math.abs(cx - dragState.startX);
        const h = Math.abs(cy - dragState.startY);
        setMarquee({ x, y, w, h });

        if (w > 6 || h > 6) {
          const cam = cameraRef.current;
          const wx0 = (x - cam.x) / cam.zoom;
          const wy0 = (y - cam.y) / cam.zoom;
          const wx1 = (x + w - cam.x) / cam.zoom;
          const wy1 = (y + h - cam.y) / cam.zoom;
          const hits: string[] = [];
          for (const f of ctx.activeBoard.frames) {
            if (f.x + f.width >= wx0 && f.x <= wx1 && f.y + f.height + 70 >= wy0 && f.y <= wy1) {
              hits.push(f.id);
            }
          }
          if (notesVisibleRef.current) {
            for (const n of ctx.activeBoard.notes ?? []) {
              if (n.x + n.width >= wx0 && n.x <= wx1 && n.y + n.height >= wy0 && n.y <= wy1) {
                hits.push(n.id);
              }
            }
          }
          setMultiSelectedIds(hits);
        }
      }
    };

    const onUp = (event?: PointerEvent | FocusEvent) => {
      if (event && event.type === 'lostpointercapture' && event.target !== stage) return;
      const dragState = dragStateRef.current;
      if (!dragState) return;
      if (event && 'pointerId' in event && event.pointerId !== dragState.pointerId) return;
      const pendingGeo = draftGeometryRef.current;
      const ctx = gestureCtxRef.current;
      draftGeometryRef.current = null;
      setDraftGeometry(null);
      resetDragUi(dragState.pointerId);
      stopCameraAnim();

      if (dragState.kind === 'pan') {
        if (!dragState.moved && dragState.selectCandidateFrameId && event?.type === 'pointerup') {
          setSelectedFrameId(dragState.selectCandidateFrameId);
          if (!dragState.handStarted && ctx.toolMode === 'select' && !ctx.spaceHeld) {
            clearTweakSession(false);
            setInteractiveFrameId(dragState.selectCandidateFrameId);
            const hitFrame = ctx.activeBoard.frames.find(f => f.id === dragState.selectCandidateFrameId);
            if (hitFrame) {
              announce(
                `已激活「${hitFrame.code}」帧内交互，可直接点击画面内部控件（点空白处或按 Esc 返回画布）`,
              );
            }
          }
        } else if (dragState.moved && dragState.samples.length >= 2) {
          const reducedMotion = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
          const first = dragState.samples[0];
          const last = dragState.samples[dragState.samples.length - 1];
          const now = performance.now();
          const dt = last.t - first.t;
          if (!reducedMotion && dt >= 8 && now - last.t < 65) {
            let vx = Math.max(-64, Math.min(64, ((last.x - first.x) / dt) * 16.667));
            let vy = Math.max(-64, Math.min(64, ((last.y - first.y) / dt) * 16.667));
            if (Math.hypot(vx, vy) > 1.6) {
              let prevT = now;
              const glide = (ts: number) => {
                const frameDt = Math.min(48, Math.max(1, ts - prevT));
                prevT = ts;
                const scale = frameDt / 16.667;
                const nextX = cameraRef.current.x + vx * scale;
                const nextY = cameraRef.current.y + vy * scale;
                const decay = Math.pow(0.91, scale);
                vx *= decay;
                vy *= decay;
                if (Math.hypot(vx, vy) >= 0.22) {
                  applyCameraDom(nextX, nextY, cameraRef.current.zoom, false);
                  inertiaRafRef.current = window.requestAnimationFrame(glide);
                } else {
                  inertiaRafRef.current = null;
                  applyCameraDom(nextX, nextY, cameraRef.current.zoom, true);
                }
              };
              inertiaRafRef.current = window.requestAnimationFrame(glide);
            } else {
              flushCameraReactState();
            }
          } else {
            flushCameraReactState();
          }
        }
      } else if (
        (dragState.kind === 'move-nodes' || dragState.kind === 'resize-frame') &&
        dragState.moved &&
        pendingGeo
      ) {
        if (ctx.interactiveFrameId) {
          clearTweakSession(false);
          setInteractiveFrameId(null);
        }
        if (pendingGeo.frames.size > 0) {
          setManuallyPositionedFrameIds(prev => {
            const next = new Set(prev);
            for (const fid of pendingGeo.frames.keys()) next.add(fid);
            return next;
          });
        }
        const nextFrames = ctx.activeBoard.frames.map(f => {
          const g = pendingGeo.frames.get(f.id);
          return g ? { ...f, x: g.x, y: g.y, width: g.width, height: g.height, manualPos: true } : f;
        });
        const nextNotes = ctx.activeBoard.notes?.map(n => {
          const g = pendingGeo.notes.get(n.id);
          return g ? { ...n, x: g.x, y: g.y } : n;
        });
        const nextBoardPayload: DesignBoardEntry = {
          ...ctx.activeBoard,
          ...(dragState.kind === 'resize-frame'
            ? { deviceHint: summarizeBoardDeviceHint(nextFrames) }
            : {}),
          frames: nextFrames,
          ...(nextNotes ? { notes: nextNotes } : {}),
        };
        if (dragState.kind === 'resize-frame') {
          for (const fid of pendingGeo.frames.keys()) {
            const origFrame = ctx.activeBoard.frames.find(f => f.id === fid);
            if (origFrame) recordFrameInitialSize(origFrame);
          }
        }
        pushGeometryUndo(
          ctx.activeBoard,
          dragState.kind === 'resize-frame' ? '已调整画框尺寸' : '已移动画框',
        );
        ctx.onCommitGeometryBoard(nextBoardPayload, { immediate: true });
      }
    };

    // Safari native trackpad GestureEvent pinch + Smooth Analog Exponential Pinch / Mouse Wheel Zoom + 120fps Two-Finger Mac Trackpad 2D Pan
    // (Aligned with `.claude/rules/gesture-unification.md`.)
    let safariPinchActive = false;
    let safariLastScale = 1;
    let safariPinchLastAt = 0;
    let safariCooldownUntil = 0;

    const resetSafariPinch = () => {
      safariPinchActive = false;
      safariLastScale = 1;
      safariPinchLastAt = 0;
    };

    const isSafariPinchActive = (now: number) => {
      if (!safariPinchActive) return false;
      if (now - safariPinchLastAt > 1500) {
        resetSafariPinch();
        return false;
      }
      return true;
    };

    const onWindowBlur = () => {
      resetSafariPinch();
      onUp();
    };

    const resolveCanvasFocal = (clientX: unknown, clientY: unknown, rect: DOMRect) => {
      const hasEventPoint =
        typeof clientX === 'number' &&
        typeof clientY === 'number' &&
        (clientX !== 0 || clientY !== 0);
      if (hasEventPoint) {
        return {
          sx: Math.max(0, Math.min(rect.width, clientX - rect.left)),
          sy: Math.max(0, Math.min(rect.height, clientY - rect.top)),
        };
      }
      const ptr = lastPointerRef.current;
      if (ptr) {
        return {
          sx: Math.max(0, Math.min(rect.width, ptr.x - rect.left)),
          sy: Math.max(0, Math.min(rect.height, ptr.y - rect.top)),
        };
      }
      return { sx: rect.width / 2, sy: rect.height / 2 };
    };

    const onSafariGestureStart = (rawEvent: Event) => {
      if (isMobileBoardViewport() || rawEvent.defaultPrevented) return;
      const event = rawEvent as WebKitGestureEvent;
      event.preventDefault();
      stopCameraAnim();
      userMovedCameraRef.current = true;
      safariPinchActive = true;
      safariPinchLastAt = performance.now();
      safariLastScale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
    };

    const onSafariGestureChange = (rawEvent: Event) => {
      if (isMobileBoardViewport() || rawEvent.defaultPrevented) return;
      const event = rawEvent as WebKitGestureEvent;
      event.preventDefault();
      if (!safariPinchActive) return;
      safariPinchLastAt = performance.now();
      const curScale = typeof event.scale === 'number' && event.scale > 0 ? event.scale : 1;
      const ratio = safariLastScale > 0 ? curScale / safariLastScale : 1;
      safariLastScale = curScale;
      if (Math.abs(ratio - 1) <= 0.0005) return;
      const cur = cameraRef.current;
      const rect = stage.getBoundingClientRect();
      const { sx, sy } = resolveCanvasFocal(event.clientX, event.clientY, rect);
      const nextZoom = Number(
        Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, cur.zoom * ratio)).toFixed(4),
      );
      const wx = (sx - cur.x) / cur.zoom;
      const wy = (sy - cur.y) / cur.zoom;
      applyCameraDom(sx - wx * nextZoom, sy - wy * nextZoom, nextZoom, false);
    };

    const onSafariGestureEnd = (rawEvent: Event) => {
      if (isMobileBoardViewport() || rawEvent.defaultPrevented) return;
      rawEvent.preventDefault();
      resetSafariPinch();
      safariCooldownUntil = performance.now() + 120;
    };

    const onContextMenu = () => {
      if (dragStateRef.current) {
        resetDragUi();
        flushCameraReactState();
      }
    };

    const applyCanvasPinchWheel = (event: WheelEvent) => {
      const now = performance.now();
      const cur = cameraRef.current;
      const legacyWheelDeltaY = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
      const classified = classifyBoardWheelEvent(
        {
          deltaX: event.deltaX,
          deltaY: event.deltaY,
          deltaMode: event.deltaMode,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          wheelDeltaY: typeof legacyWheelDeltaY === 'number' ? legacyWheelDeltaY : undefined,
          timeStamp: now,
          isMac: isMacPlatformRef.current,
        },
        wheelStreamRef.current,
        inputModeRef.current,
      );
      if (classified.action === 'zoom') {
        const rect = stage.getBoundingClientRect();
        const { sx, sy } = resolveCanvasFocal(event.clientX, event.clientY, rect);
        const maxStep = classified.source === 'pinch' ? BOARD_PINCH_MAX_STEP : 0.22;
        const clampedStep = Math.max(
          -maxStep,
          Math.min(maxStep, -classified.normY * classified.zoomSensitivity),
        );
        const nextZoom = Number(
          Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, cur.zoom * Math.exp(clampedStep))).toFixed(4),
        );
        const wx = (sx - cur.x) / cur.zoom;
        const wy = (sy - cur.y) / cur.zoom;
        applyCameraDom(sx - wx * nextZoom, sy - wy * nextZoom, nextZoom, false);
      } else {
        applyCameraDom(cur.x - classified.panDx, cur.y - classified.panDy, cur.zoom, false);
      }
    };

    const onWheel = (event: WheelEvent) => {
      if (isMobileBoardViewport()) return;
      event.preventDefault();
      const now = performance.now();
      const isPinchOrMod = event.ctrlKey || event.metaKey;
      // Suppress synthetic Safari wheel events while native gesturechange owns the pinch.
      if (isSafariPinchActive(now) || (!isPinchOrMod && now < safariCooldownUntil)) return;
      stopCameraAnim();
      userMovedCameraRef.current = true;
      applyCanvasPinchWheel(event);
    };

    const rootEl = boardRootRef.current;
    const isCanvasShellGuardActive = (target: EventTarget | null) => {
      if (isMobileBoardViewport() || gestureCtxRef.current.allArtifactsOpen) return false;
      if (!rootEl || !(target instanceof Node) || !rootEl.contains(target)) return false;
      if (target instanceof Element && target.closest('[role="dialog"]')) return false;
      return true;
    };

    const onRootHorizontalOverscrollGuard = (event: WheelEvent) => {
      if (event.defaultPrevented || !isCanvasShellGuardActive(event.target)) return;
      // Intercept Mac trackpad pinch / Cmd+Wheel anywhere inside the canvas shell (topbar, dock, margin)
      // without hijacking surrounding CDS chrome or host pages in embed mode.
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        if (isSafariPinchActive(performance.now())) return;
        stopCameraAnim();
        userMovedCameraRef.current = true;
        applyCanvasPinchWheel(event);
        return;
      }
      if (Math.abs(event.deltaX) <= Math.abs(event.deltaY) || Math.abs(event.deltaX) === 0) return;
      const target = event.target as HTMLElement | null;
      // Allow horizontal scroll inside overflow strips (e.g. sheet tabs) until reaching scroll edge.
      let node: HTMLElement | null = target;
      while (node && node !== rootEl) {
        if (node.scrollWidth > node.clientWidth + 1) {
          const cs = window.getComputedStyle(node);
          if (cs.overflowX === 'auto' || cs.overflowX === 'scroll') {
            const canLeft = event.deltaX < 0 && node.scrollLeft > 0;
            const canRight =
              event.deltaX > 0 && node.scrollLeft + node.clientWidth < node.scrollWidth - 1;
            if (canLeft || canRight) return;
          }
        }
        node = node.parentElement;
      }
      event.preventDefault();
    };

    const onRootSafariGestureStart = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isCanvasShellGuardActive(rawEvent.target)) return;
      onSafariGestureStart(rawEvent);
    };
    const onRootSafariGestureChange = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isCanvasShellGuardActive(rawEvent.target)) return;
      onSafariGestureChange(rawEvent);
    };
    const onRootSafariGestureEnd = (rawEvent: Event) => {
      if (rawEvent.defaultPrevented || !isCanvasShellGuardActive(rawEvent.target)) return;
      onSafariGestureEnd(rawEvent);
    };

    stage.addEventListener('pointerdown', onDown);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
    stage.addEventListener('lostpointercapture', onUp);
    stage.addEventListener('contextmenu', onContextMenu);
    stage.addEventListener('dragstart', preventNativeDragOrSelect);
    stage.addEventListener('selectstart', preventNativeDragOrSelect);
    window.addEventListener('blur', onWindowBlur);
    stage.addEventListener('wheel', onWheel, { passive: false });
    stage.addEventListener('gesturestart', onSafariGestureStart, { passive: false });
    stage.addEventListener('gesturechange', onSafariGestureChange, { passive: false });
    stage.addEventListener('gestureend', onSafariGestureEnd, { passive: false });
    rootEl?.addEventListener('wheel', onRootHorizontalOverscrollGuard, { passive: false });
    rootEl?.addEventListener('gesturestart', onRootSafariGestureStart, { passive: false });
    rootEl?.addEventListener('gesturechange', onRootSafariGestureChange, { passive: false });
    rootEl?.addEventListener('gestureend', onRootSafariGestureEnd, { passive: false });
    return () => {
      stage.removeEventListener('pointerdown', onDown);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      stage.removeEventListener('lostpointercapture', onUp);
      stage.removeEventListener('contextmenu', onContextMenu);
      stage.removeEventListener('dragstart', preventNativeDragOrSelect);
      stage.removeEventListener('selectstart', preventNativeDragOrSelect);
      window.removeEventListener('blur', onWindowBlur);
      stage.removeEventListener('wheel', onWheel);
      stage.removeEventListener('gesturestart', onSafariGestureStart);
      stage.removeEventListener('gesturechange', onSafariGestureChange);
      stage.removeEventListener('gestureend', onSafariGestureEnd);
      rootEl?.removeEventListener('wheel', onRootHorizontalOverscrollGuard);
      rootEl?.removeEventListener('gesturestart', onRootSafariGestureStart);
      rootEl?.removeEventListener('gesturechange', onRootSafariGestureChange);
      rootEl?.removeEventListener('gestureend', onRootSafariGestureEnd);
      cancelCameraAnim();
      resetDragUi();
    };
  }, [presentMode, isFullscreen, activeBoard.id, applyCameraDom, flushCameraReactState, cancelCameraAnim, stopCameraAnim]);

  // Close desktop '...' popover when clicking outside and clear canvas interactive frame upon entering Present mode
  useEffect(() => {
    if (presentMode) {
      clearTweakSession(false);
      setInteractiveFrameId(null);
    }
  }, [presentMode, clearTweakSession]);

  useEffect(() => {
    const onDocPointerDown = (event: PointerEvent) => {
      const det = moreToolsRef.current;
      if (!det || !det.open) return;
      const target = event.target as Node | null;
      if (!target || !det.contains(target)) {
        det.open = false;
      }
    };
    const onWinBlur = () => {
      const det = moreToolsRef.current;
      if (det && det.open) det.open = false;
    };
    document.addEventListener('pointerdown', onDocPointerDown);
    window.addEventListener('blur', onWinBlur);
    return () => {
      document.removeEventListener('pointerdown', onDocPointerDown);
      window.removeEventListener('blur', onWinBlur);
    };
  }, []);

  // International FigJam / Claude Design Keyboard Shortcuts
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (
        target?.matches('input, textarea, select') ||
        target?.isContentEditable ||
        Boolean(target?.closest('[contenteditable="true"], [contenteditable=""]'))
      ) {
        return;
      }
      const modalVisible =
        typeof document !== 'undefined' &&
        [...document.querySelectorAll('[role="dialog"]')].some(
          dialog => !dialog.closest('details:not([open])') && dialog.getClientRects().length > 0,
        );
      if (event.key === 'Escape') {
        if (moreToolsRef.current?.open) {
          moreToolsRef.current.open = false;
          return;
        }
        if (presentSheetMenuOpen) {
          setPresentSheetMenuOpen(false);
          return;
        }
        if (mobileMoreSheetOpen) {
          setMobileMoreSheetOpen(false);
          return;
        }
      }
      if (modalVisible) return;

      if (presentMode) {
        if (isCurtainActive && activeCurtainItem) {
          const step = event.shiftKey ? 1 : 5;
          if (event.key === 'ArrowLeft') {
            event.preventDefault();
            setCurtainPct(prev => Math.max(0, Math.round((prev - step) * 2) / 2));
            return;
          }
          if (event.key === 'ArrowRight') {
            event.preventDefault();
            setCurtainPct(prev => Math.min(100, Math.round((prev + step) * 2) / 2));
            return;
          }
          if (event.key === 'Home') {
            event.preventDefault();
            setCurtainPct(0);
            return;
          }
          if (event.key === 'End') {
            event.preventDefault();
            setCurtainPct(100);
            return;
          }
          if ((event.key === '[' || event.key === 'ArrowUp') && presentComparePairs.length > 1) {
            event.preventDefault();
            const cIdx = Math.max(0, presentComparePairs.findIndex(p => p.key === activeCurtainItem.key));
            const prevPair = presentComparePairs[(cIdx - 1 + presentComparePairs.length) % presentComparePairs.length];
            if (prevPair) selectCurtainPair(prevPair);
            return;
          }
          if ((event.key === ']' || event.key === 'ArrowDown') && presentComparePairs.length > 1) {
            event.preventDefault();
            const cIdx = Math.max(0, presentComparePairs.findIndex(p => p.key === activeCurtainItem.key));
            const nextPair = presentComparePairs[(cIdx + 1) % presentComparePairs.length];
            if (nextPair) selectCurtainPair(nextPair);
            return;
          }
          if (event.key === 'Escape') {
            if (presentSheetMenuOpen) {
              setPresentSheetMenuOpen(false);
              return;
            }
            onTogglePresent(
              false,
              activeCurtainItem.pair.after.code,
              activeCurtainItem.sheet.id,
              { fromOverview: presentReturnToOverview },
            );
          }
          return;
        }
        if (!presentPlaylist.length) {
          if (event.key === 'Escape') {
            onTogglePresent(false, undefined, undefined, { fromOverview: presentReturnToOverview });
          }
          return;
        }
        const idx = Math.max(0, presentPlaylist.findIndex(item => item.key === activePresentItem?.key));
        if (event.key === 'ArrowRight') {
          const next = presentPlaylist[(idx + 1) % presentPlaylist.length];
          if (next) {
            setActivePresentKey(next.key);
            if (next.sheet.id === displayedSheetId) setSelectedFrameId(next.frame.id);
          }
        } else if (event.key === 'ArrowLeft') {
          const prev =
            presentPlaylist[(idx - 1 + presentPlaylist.length) % presentPlaylist.length];
          if (prev) {
            setActivePresentKey(prev.key);
            if (prev.sheet.id === displayedSheetId) setSelectedFrameId(prev.frame.id);
          }
        } else if (event.key === 'Escape') {
          if (presentSheetMenuOpen) {
            setPresentSheetMenuOpen(false);
            return;
          }
          onTogglePresent(
            false,
            activePresentItem?.frame.code,
            activePresentItem?.sheet.id,
            { fromOverview: presentReturnToOverview },
          );
        }
        return;
      }

      if (event.key === 'Escape') {
        if (mobileMoreSheetOpen) {
          setMobileMoreSheetOpen(false);
          return;
        }
        if (interactiveFrameId || tweakFrameIdRef.current) {
          exitInteractiveAndTweak();
          return;
        }
        if (isFullscreen && !panel) {
          toggleFullscreenCanvas(false);
          announce('已退出全屏画布模式');
          return;
        }
        setConnectSourceId(null);
        setMultiSelectedIds([]);
        if (toolMode === 'connect') setToolMode('select');
      } else if (
        event.code === 'KeyF' &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !embedMode &&
        !panel
      ) {
        event.preventDefault();
        toggleFullscreenCanvas();
      } else if (event.code === 'Space' && !spaceHeld) {
        event.preventDefault();
        clearTweakSession(false);
        setInteractiveFrameId(null);
        setSpaceHeld(true);
      } else if (event.shiftKey && event.code === 'Digit1') {
        event.preventDefault();
        fitAllFrames();
      } else if (event.shiftKey && event.code === 'Digit2') {
        event.preventDefault();
        if (selectedFrame) {
          focusSingleFrame(selectedFrame.id);
        } else {
          fitReadingView();
        }
      } else if ((event.ctrlKey || event.metaKey) && event.code === 'Digit0') {
        event.preventDefault();
        userMovedCameraRef.current = true;
        const stageEl = stageRef.current;
        if (stageEl) {
          const r = stageEl.getBoundingClientRect();
          const cur = cameraRef.current;
          const cx = r.width / 2;
          const cy = r.height / 2;
          const wx = (cx - cur.x) / cur.zoom;
          const wy = (cy - cur.y) / cur.zoom;
          animateCameraTo(Math.round(cx - wx), Math.round(cy - wy), 1);
        } else {
          setZoom(1);
        }
      } else if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        (event.code === 'Equal' ||
          event.code === 'NumpadAdd' ||
          event.code === 'Minus' ||
          event.code === 'NumpadSubtract')
      ) {
        event.preventDefault();
        userMovedCameraRef.current = true;
        const factor =
          event.code === 'Equal' || event.code === 'NumpadAdd' ? 1.19 : 0.84;
        const clamped = Number(
          Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, cameraRef.current.zoom * factor)).toFixed(4),
        );
        const stageEl = stageRef.current;
        if (stageEl) {
          const r = stageEl.getBoundingClientRect();
          const cur = cameraRef.current;
          const cx = r.width / 2;
          const cy = r.height / 2;
          const wx = (cx - cur.x) / cur.zoom;
          const wy = (cy - cur.y) / cur.zoom;
          animateCameraTo(Math.round(cx - wx * clamped), Math.round(cy - wy * clamped), clamped);
        } else {
          setZoom(clamped);
        }
      } else if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.code === 'KeyE' && !embedMode) {
        event.preventDefault();
        onOpenPanel('export');
      } else if ((event.ctrlKey || event.metaKey) && event.code === 'KeyL' && selectedFrame) {
        event.preventDefault();
        const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&frame=${encodeURIComponent(selectedFrame.code)}`;
        void copyToClipboard(link);
        announce(
          `已复制画框直达深链：/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame.code}`,
        );
      } else if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        event.code === 'KeyZ' &&
        canWrite &&
        !embedMode
      ) {
        if (dragStateRef.current !== null || draggingFrame) return;
        event.preventDefault();
        if (event.shiftKey) {
          handleRedoGeometry();
        } else {
          handleUndoGeometry();
        }
      } else if (
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        event.code === 'KeyY' &&
        canWrite &&
        !embedMode
      ) {
        if (dragStateRef.current !== null || draggingFrame) return;
        event.preventDefault();
        handleRedoGeometry();
      } else if (event.altKey && event.code === 'KeyP') {
        event.preventDefault();
        if (allArtifactsOpen) {
          const filteredStart = overviewPresentStartRef.current;
          if (filteredStart) {
            onTogglePresent(true, filteredStart.frameCode, filteredStart.sheetId, {
              scope: presentSheets.length > 1 ? 'all' : 'sheet',
              fromOverview: true,
            });
            return;
          }
          const firstSheet = presentSheets.find(s => s.frames.length > 0);
          if (firstSheet && firstSheet.frames[0]) {
            onTogglePresent(true, firstSheet.frames[0].code, firstSheet.id, {
              scope: presentSheets.length > 1 ? 'all' : 'sheet',
              fromOverview: true,
            });
            return;
          }
        }
        onTogglePresent(true, selectedFrame?.code, displayedSheetId);
      }
    };

    const onKeyUp = (event: KeyboardEvent) => {
      if (event.code === 'Space') setSpaceHeld(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [
    presentMode,
    presentPlaylist,
    activePresentItem,
    presentSheets,
    presentReturnToOverview,
    presentSheetMenuOpen,
    mobileMoreSheetOpen,
    displayedSheetId,
    allArtifactsOpen,
    toolMode,
    spaceHeld,
    draggingFrame,
    interactiveFrameId,
    activeBoard,
    selectedFrame,
    projectId,
    shareOrigin,
    embedMode,
    isFullscreen,
    panel,
    canWrite,
    handleUndoGeometry,
    handleRedoGeometry,
    fitAllFrames,
    focusSingleFrame,
    animateCameraTo,
    onOpenPanel,
    onTogglePresent,
    toggleFullscreenCanvas,
    copyToClipboard,
    announce,
    clearTweakSession,
    exitInteractiveAndTweak,
  ]);

  const zoomAroundCenter = useCallback(
    (targetZoom: number) => {
      userMovedCameraRef.current = true;
      const clamped = Number(
        Math.min(MAX_CANVAS_ZOOM, Math.max(MIN_CANVAS_ZOOM, targetZoom)).toFixed(4),
      );
      const stageEl = stageRef.current;
      if (!stageEl) {
        setZoom(clamped);
        return;
      }
      const r = stageEl.getBoundingClientRect();
      const cur = cameraRef.current;
      const cx = r.width / 2;
      const cy = r.height / 2;
      const wx = (cx - cur.x) / cur.zoom;
      const wy = (cy - cur.y) / cur.zoom;
      animateCameraTo(Math.round(cx - wx * clamped), Math.round(cy - wy * clamped), clamped);
    },
    [animateCameraTo],
  );

  const applyPresetLayout = (mode: DesignBoardLayoutMode) => {
    const hasLinkedNotes = Boolean(activeBoard.notes?.some(n => n.linkedFrameId));
    const stageRect = stageRef.current?.getBoundingClientRect();
    const liveAspect =
      stageRect && stageRect.width > 120 && stageRect.height > 120
        ? stageRect.width / stageRect.height
        : 16 / 9;
    const arrangedFrames = arrangeBoardFrames(
      activeBoard.frames,
      mode,
      hasLinkedNotes,
      activeBoard.notes,
      liveAspect,
    );
    const arrangedNotes = alignNotesToFrames(arrangedFrames, activeBoard.notes);
    const unlockedPayloadFrames = arrangedFrames.map(f => ({ ...f, manualPos: false }));
    const nextBoardPayload: DesignBoardEntry = {
      ...activeBoard,
      defaultLayout: mode,
      frames: unlockedPayloadFrames,
      ...(arrangedNotes ? { notes: arrangedNotes } : {}),
    };
    pushGeometryUndo(
      activeBoard,
      `已切换排布 · ${describeBoardLayoutMode(mode)}`,
      { restoreCamera: true },
    );
    setManuallyPositionedFrameIds(prev => (prev.size > 0 ? new Set() : prev));
    setLayoutMode(mode);
    savePreferredBoardLayout(mode);
    commitGeometryBoardUpdate(nextBoardPayload, { immediate: true });
    announce(`已按「${describeBoardLayoutMode(mode)}」顺序重排全部 HTML 画面并立即保存`);
    window.requestAnimationFrame(() => fitAllFrames(arrangedFrames, arrangedNotes));
  };

  const appendSample1eFrame = () => {
    const existing = activeBoard.frames.find(f => f.code === '1e');
    if (existing) {
      focusSingleFrame(existing.id);
      return;
    }
    const maxX = Math.max(...activeBoard.frames.map(f => f.x + f.width), 48);
    const sampleRef = activeBoard.frames[0];
    const added: DesignBoardFrame = {
      id: `${activeBoard.id.toLowerCase()}-1e`,
      code: '1e',
      title: '方向四：七日产能读数',
      file: '1e-weekly-metrics.html',
      x: maxX + 28,
      y: sampleRef?.y ?? 28,
      width: sampleRef?.width ?? 375,
      height: sampleRef?.height ?? 660,
      template: 'mob-1e',
    };
    const nextFrames = [...activeBoard.frames, added];
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    });
    setSelectedFrameId(added.id);
    announce('已导入外部 1e-weekly-metrics.dc.html 画框并挂载至独立沙箱');
    window.requestAnimationFrame(() => fitAllFrames(nextFrames, activeBoard.notes));
  };

  const [importIssue, setImportIssue] = useState('');
  useEffect(() => setImportIssue(''), [activeBoard.id, projectId]);
  const latestBoardRef = useRef(activeBoard);
  latestBoardRef.current = activeBoard;

  const ingestImportedFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (!files.length) return;
    setImportIssue('');
    let workingBoard: DesignBoardEntry = {
      ...activeBoard,
      frames: [...activeBoard.frames],
      notes: activeBoard.notes ? [...activeBoard.notes] : undefined,
      edges: activeBoard.edges ? [...activeBoard.edges] : undefined,
    };
    let addedCount = 0;
    let firstNewFrameId: string | undefined;

    // Abort before committing any part of a stale multi-file import.
    const canImport = (source: BoardSource) => {
      if (!sameBoardSource(activeBoard, source) || source.sourceRevision === (activeBoard.revision ?? 1)) return true;
      setImportIssue('未导入。无法确认文件与当前草稿同版，请从最新导出合并改动，或导入新纸张对照。');
      return false;
    };
    const appendImportedBundle = (
      currentBoard: DesignBoardEntry,
      parsedBundle: Awaited<ReturnType<typeof parseBoardZipBytes>>,
    ): { nextBoard: DesignBoardEntry; added: number; firstFrameId?: string } => {
      if (!parsedBundle.frames.length) {
        return { nextBoard: currentBoard, added: 0 };
      }
      const isSameBoardReimport = sameBoardSource(currentBoard, parsedBundle);
      const usedNodeIds = new Set<string>([
        ...currentBoard.frames.map(f => f.id),
        ...(currentBoard.notes ?? []).map(n => n.id),
      ]);
      const usedCodes = new Set<string>(currentBoard.frames.map(f => f.code.toLowerCase()));
      const usedEdgeIds = new Set<string>((currentBoard.edges ?? []).map(e => e.id));
      const idMap = new Map<string, string>();
      const stamp = Date.now().toString(36);

      const allocId = (rawId: string, prefix: string) => {
        let candidate = rawId || `${prefix}-${stamp}`;
        let seq = 2;
        while (usedNodeIds.has(candidate)) {
          candidate = `${rawId || prefix}-${stamp}-${seq}`;
          seq += 1;
        }
        usedNodeIds.add(candidate);
        if (rawId) idMap.set(rawId, candidate);
        return candidate;
      };

      const allocClientCode = (rawCode: string, takenLower: Set<string>): string => {
        const base = (rawCode || '1a').trim().slice(0, 32) || '1a';
        if (!takenLower.has(base.toLowerCase())) return base;
        let seq = 2;
        while (true) {
          const suffix = `-${seq}`;
          const candidate = `${base.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
          if (!takenLower.has(candidate.toLowerCase())) return candidate;
          seq += 1;
        }
      };

      if (isSameBoardReimport) {
        const nextFrames = currentBoard.frames.map(f => ({ ...f }));
        const nextNotes = (currentBoard.notes ?? []).map(n => ({ ...n }));
        const nextEdges = (currentBoard.edges ?? []).map(e => ({ ...e }));
        const matchedFrameIndices = new Set<number>();
        const reservedFrameIndicesById = new Set<number>();
        for (const inc of parsedBundle.frames) {
          if (inc.id) {
            const idxById = nextFrames.findIndex(f => f.id === inc.id);
            if (idxById >= 0) reservedFrameIndicesById.add(idxById);
          }
        }
        const touchedTargetFrameIds = new Set<string>();
        let touched = 0;
        let firstTouchedId: string | undefined;

        for (const frame of parsedBundle.frames) {
          let hitIdx = frame.id
            ? nextFrames.findIndex((f, idx) => !matchedFrameIndices.has(idx) && f.id === frame.id)
            : -1;
          if (hitIdx < 0 && frame.code) {
            const lower = frame.code.toLowerCase();
            hitIdx = nextFrames.findIndex(
              (f, idx) =>
                !matchedFrameIndices.has(idx) &&
                !reservedFrameIndicesById.has(idx) &&
                f.code.toLowerCase() === lower,
            );
          }
          if (hitIdx >= 0) {
            matchedFrameIndices.add(hitIdx);
            const prev = nextFrames[hitIdx];
            if (frame.id) idMap.set(frame.id, prev.id);
            touchedTargetFrameIds.add(prev.id);
            const activeCodePeers = new Set(
              nextFrames
                .filter(
                  (_, idx) => idx !== hitIdx && (matchedFrameIndices.has(idx) || !reservedFrameIndicesById.has(idx)),
                )
                .map(f => f.code.toLowerCase()),
            );
            const nextCode = allocClientCode(frame.code?.trim() || prev.code, activeCodePeers);
            const resolvedTemplate =
              frame.template ?? (frame.templateCleared ? undefined : prev.template);
            const prevRendered = resolveBoardFrameSrcDoc(prev).trim();
            const projectedRendered = resolveBoardFrameSrcDoc({
              ...prev,
              code: nextCode,
              title: frame.title || prev.title,
              file: frame.file || prev.file,
            }).trim();
            const hasIncomingHtml = typeof frame.html === 'string';
            const incomingTrimmed = hasIncomingHtml ? frame.html!.trim() : '';
            const htmlUnchanged =
              Boolean(incomingTrimmed) &&
              (resolvedTemplate ?? undefined) === (prev.template ?? undefined) &&
              (incomingTrimmed === prevRendered || incomingTrimmed === projectedRendered);
            const preservedHtml = !hasIncomingHtml || htmlUnchanged ? prev.html : frame.html;
            nextFrames[hitIdx] = {
              id: prev.id,
              code: nextCode,
              title: frame.title || prev.title,
              file: frame.file || prev.file,
              x: frame.x,
              y: frame.y,
              width: frame.width,
              height: frame.height,
              ...(resolvedTemplate ? { template: resolvedTemplate } : {}),
              ...(preservedHtml !== undefined ? { html: preservedHtml } : {}),
              ...(prev.votes ? { votes: prev.votes } : {}),
              ...(prev.comments ? { comments: prev.comments } : {}),
            };
            if (!firstTouchedId) firstTouchedId = prev.id;
            touched += 1;
          } else {
            const nextId = allocId(frame.id, 'frame');
            touchedTargetFrameIds.add(nextId);
            const activeCodePeers = new Set(
              nextFrames
                .filter((_, idx) => matchedFrameIndices.has(idx) || !reservedFrameIndicesById.has(idx))
                .map(f => f.code.toLowerCase()),
            );
            const nextCode = allocClientCode(frame.code, activeCodePeers);
            matchedFrameIndices.add(nextFrames.length);
            const { templateCleared: _tc, ...cleanIncomingFrame } = frame;
            nextFrames.push({ ...cleanIncomingFrame, id: nextId, code: nextCode });
            if (!firstTouchedId) firstTouchedId = nextId;
            touched += 1;
          }
        }
        const matchedNoteIndices = new Set<number>();
        const reservedNoteIndicesById = new Set<number>();
        for (const incNote of parsedBundle.notes ?? []) {
          if (incNote.id) {
            const idxById = nextNotes.findIndex(n => n.id === incNote.id);
            if (idxById >= 0) reservedNoteIndicesById.add(idxById);
          }
        }
        for (const note of parsedBundle.notes ?? []) {
          const mappedFrameId = note.linkedFrameId ? idMap.get(note.linkedFrameId) ?? note.linkedFrameId : undefined;
          let noteIdx = note.id
            ? nextNotes.findIndex((n, idx) => !matchedNoteIndices.has(idx) && n.id === note.id)
            : -1;
          if (noteIdx < 0 && mappedFrameId && (!note.id || note.id === `note-${note.linkedFrameId}`)) {
            noteIdx = nextNotes.findIndex(
              (n, idx) =>
                !matchedNoteIndices.has(idx) &&
                !reservedNoteIndicesById.has(idx) &&
                n.linkedFrameId === mappedFrameId,
            );
          }
          if (noteIdx >= 0) {
            matchedNoteIndices.add(noteIdx);
            const prevNote = nextNotes[noteIdx];
            if (note.id) idMap.set(note.id, prevNote.id);
            nextNotes[noteIdx] = {
              id: prevNote.id,
              title: note.title,
              ...(note.definition ? { definition: note.definition } : {}),
              ...(note.approach ? { approach: note.approach } : {}),
              ...(note.tradeoff ? { tradeoff: note.tradeoff } : {}),
              ...(note.text ? { text: note.text } : {}),
              x: note.x,
              y: note.y,
              width: note.width,
              height: note.height,
              color: note.color ?? prevNote.color,
              ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
            };
          } else {
            const nextNoteId = allocId(note.id, 'note');
            matchedNoteIndices.add(nextNotes.length);
            nextNotes.push({
              ...note,
              id: nextNoteId,
              ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
            });
          }
        }
        const matchedEdgeIndices = new Set<number>();
        for (const [idx, edge] of (parsedBundle.edges ?? []).entries()) {
          const fromNode = idMap.get(edge.fromNode) ?? edge.fromNode;
          const toNode = idMap.get(edge.toNode) ?? edge.toNode;
          let edgeIdx = edge.id
            ? nextEdges.findIndex((e, eIdx) => !matchedEdgeIndices.has(eIdx) && e.id === edge.id)
            : -1;
          if (edgeIdx < 0) {
            edgeIdx = nextEdges.findIndex(
              (e, eIdx) => !matchedEdgeIndices.has(eIdx) && e.fromNode === fromNode && e.toNode === toNode,
            );
          }
          if (edgeIdx >= 0) {
            matchedEdgeIndices.add(edgeIdx);
            nextEdges[edgeIdx] = {
              id: nextEdges[edgeIdx].id,
              fromNode,
              toNode,
              ...(edge.label ? { label: edge.label } : {}),
            };
          } else {
            let nextEdgeId = edge.id || `edge-${stamp}-${idx + 1}`;
            let seq = 2;
            while (usedEdgeIds.has(nextEdgeId)) {
              nextEdgeId = `${edge.id || 'edge'}-${stamp}-${seq}`;
              seq += 1;
            }
            usedEdgeIds.add(nextEdgeId);
            matchedEdgeIndices.add(nextEdges.length);
            nextEdges.push({
              id: nextEdgeId,
              fromNode,
              toNode,
              ...(edge.label ? { label: edge.label } : {}),
            });
          }
        }
        let nextWinnerFrameId = currentBoard.winnerFrameId;
        if (parsedBundle.winnerFrameId) {
          const mappedWinner = idMap.get(parsedBundle.winnerFrameId) ?? parsedBundle.winnerFrameId;
          if (nextFrames.some(f => f.id === mappedWinner)) nextWinnerFrameId = mappedWinner;
        } else if (nextWinnerFrameId && touchedTargetFrameIds.has(nextWinnerFrameId)) {
          nextWinnerFrameId = undefined;
        }
        return {
          nextBoard: {
            ...currentBoard,
            ...(nextWinnerFrameId ? { winnerFrameId: nextWinnerFrameId } : { winnerFrameId: undefined }),
            frames: nextFrames,
            ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
            ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
          },
          added: touched,
          firstFrameId: firstTouchedId,
        };
      }

      let maxX = Math.max(...currentBoard.frames.map(f => f.x + f.width), 12);
      const startXOffset = currentBoard.frames.length > 0 ? maxX + 32 - (parsedBundle.frames[0]?.x ?? 0) : 0;
      const accumulatedFrames: DesignBoardFrame[] = [...currentBoard.frames];

      const relocatedFrames = parsedBundle.frames.map(frame => {
        const nextId = allocId(frame.id, 'frame');
        const nextCode = allocClientCode(frame.code, usedCodes);
        usedCodes.add(nextCode.toLowerCase());
        const hasNote = Boolean(parsedBundle.notes?.some(n => n.linkedFrameId === frame.id));
        const pos = parsedBundle.isDcHtml
          ? { x: Math.round(frame.x + startXOffset), y: frame.y }
          : computeNextGridFramePosition(
              accumulatedFrames,
              { width: frame.width, height: frame.height },
              hasNote,
            );
        if (parsedBundle.isDcHtml) {
          maxX = Math.max(maxX, pos.x + frame.width);
        }
        const { templateCleared: _tc, ...cleanIncomingFrame } = frame;
        const placed: DesignBoardFrame = {
          ...cleanIncomingFrame,
          id: nextId,
          code: nextCode,
          x: pos.x,
          y: pos.y,
        };
        accumulatedFrames.push(placed);
        return placed;
      });

      const relocatedNotes = parsedBundle.notes?.map(note => {
        const nextNoteId = allocId(note.id, 'note');
        const mappedFrameId = note.linkedFrameId ? idMap.get(note.linkedFrameId) ?? note.linkedFrameId : undefined;
        return {
          ...note,
          id: nextNoteId,
          ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
          x: parsedBundle.isDcHtml ? Math.round(note.x + startXOffset) : note.x,
        };
      });

      const relocatedEdges = parsedBundle.edges?.map((edge, idx) => {
        let nextEdgeId = edge.id || `edge-${stamp}-${idx + 1}`;
        let seq = 2;
        while (usedEdgeIds.has(nextEdgeId)) {
          nextEdgeId = `${edge.id || 'edge'}-${stamp}-${seq}`;
          seq += 1;
        }
        usedEdgeIds.add(nextEdgeId);
        return {
          ...edge,
          id: nextEdgeId,
          fromNode: idMap.get(edge.fromNode) ?? edge.fromNode,
          toNode: idMap.get(edge.toNode) ?? edge.toNode,
        };
      });

      return {
        nextBoard: {
          ...currentBoard,
          frames: [...currentBoard.frames, ...relocatedFrames],
          ...(relocatedNotes?.length ? { notes: [...(currentBoard.notes ?? []), ...relocatedNotes] } : {}),
          ...(relocatedEdges?.length ? { edges: [...(currentBoard.edges ?? []), ...relocatedEdges] } : {}),
        },
        added: relocatedFrames.length,
        firstFrameId: relocatedFrames[0]?.id,
      };
    };

    for (const file of files) {
      const lower = file.name.toLowerCase();
      if (lower.endsWith('.zip')) {
        try {
          const zipBytes = new Uint8Array(await file.arrayBuffer());
          const parsedZip = await parseBoardZipBytes(zipBytes, file.name, workingBoard.frames.length);
          if (!canImport(parsedZip)) return;
          const appended = appendImportedBundle(workingBoard, parsedZip);
          if (appended.added > 0) {
            workingBoard = appended.nextBoard;
            if (!firstNewFrameId && appended.firstFrameId) firstNewFrameId = appended.firstFrameId;
            addedCount += appended.added;
            announce(`已无损解压并导入标准 ZIP 草稿包 ${file.name}（${appended.added} 张画框）`);
          }
        } catch {
          announce(`ZIP 包 ${file.name} 解析失败，请核对是否包含有效 HTML 或 board.canvas`);
        }
        continue;
      }

      const content = await file.text();
      if (lower.endsWith('.canvas') || lower.endsWith('.json')) {
        try {
          const parsed = JSON.parse(content) as Partial<JsonCanvasDocument>;
          if (Array.isArray(parsed.nodes) || Array.isArray(parsed.edges)) {
            if (!canImport(canvasBoardSource(parsed))) return;
            workingBoard = applyJsonCanvasDocument(workingBoard, parsed);
            announce(`已应用 JSON Canvas 1.0 空间拓扑 ${file.name}`);
            continue;
          }
        } catch {
          /* ignore invalid json */
        }
      }
      const parsedBoard = parsePortableDcHtml(content, file.name, workingBoard.frames.length);
      if (!canImport(parsedBoard)) return;
      const appended = appendImportedBundle(workingBoard, parsedBoard);
      if (appended.added > 0) {
        workingBoard = appended.nextBoard;
        if (!firstNewFrameId && appended.firstFrameId) firstNewFrameId = appended.firstFrameId;
        addedCount += appended.added;
      }
    }

    if (latestBoardRef.current !== activeBoard) {
      setImportIssue('读取文件期间草稿有更新，请核对最新草稿后再导入。');
      return;
    }
    const finalized: DesignBoardEntry = {
      ...workingBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(workingBoard.frames),
    };
    onUpdateBoard(finalized);
    if (firstNewFrameId) setSelectedFrameId(firstNewFrameId);
    if (addedCount > 0) {
      announce(`已从本地导入 ${addedCount} 张 HTML 画框并完成独立沙箱挂载`);
    }
    window.requestAnimationFrame(() => fitAllFrames(finalized.frames, finalized.notes));
  };

  const handleImportClick = () => {
    if (isOfflineSandboxHost()) {
      appendSample1eFrame();
      return;
    }
    setImportIssue('');
    setMapIssue('');
    onOpenPanel('import');
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files?.length) {
      void ingestImportedFiles(event.target.files);
      event.target.value = '';
    }
  };

  const handleCanvasDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (!canWrite || embedMode) return;
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault();
      if (!dropActive) setDropActive(true);
    }
  };

  const handleCanvasDragLeave = () => {
    if (dropActive) setDropActive(false);
  };

  const handleCanvasDrop = (event: DragEvent<HTMLDivElement>) => {
    if (!canWrite || embedMode) return;
    setDropActive(false);
    if (event.dataTransfer?.files?.length) {
      event.preventDefault();
      void ingestImportedFiles(event.dataTransfer.files);
    }
  };

  const cycleViewportWidth = (frame: DesignBoardFrame) => {
    const orig = getFrameInitialSize(frame);
    const presets = buildViewportWidthPresets(frame, orig.width);
    const idx = presets.indexOf(frame.width);
    const nextWidth = idx >= 0 ? presets[(idx + 1) % presets.length]! : presets[0]!;
    if (nextWidth === frame.width) return;
    recordFrameInitialSize(frame);
    pushGeometryUndo(activeBoard, '已切换视口宽度');
    const nextFrames = activeBoard.frames.map(f =>
      f.id === frame.id ? { ...f, width: nextWidth } : f,
    );
    commitGeometryBoardUpdate(
      {
        ...activeBoard,
        deviceHint: summarizeBoardDeviceHint(nextFrames),
        frames: nextFrames,
      },
      { immediate: true },
    );
    announce(`已将画框 ${frame.code} 切换至视口宽度 ${nextWidth}px（可一键复原或按 Ctrl+Z 撤销）`);
  };

  const restoreFrameInitialSize = (frame: DesignBoardFrame) => {
    const orig = getFrameInitialSize(frame);
    if (frame.width === orig.width && frame.height === orig.height) return;
    pushGeometryUndo(activeBoard, '已复原画框尺寸');
    const nextFrames = activeBoard.frames.map(f =>
      f.id === frame.id ? { ...f, width: orig.width, height: orig.height } : f,
    );
    commitGeometryBoardUpdate(
      {
        ...activeBoard,
        deviceHint: summarizeBoardDeviceHint(nextFrames),
        frames: nextFrames,
      },
      { immediate: true },
    );
    announce(`已将画框 ${frame.code} 复原为原始尺寸 ${orig.width}×${orig.height}`);
  };

  const copyFrameDeepLink = (frame: DesignBoardFrame) => {
    setSelectedFrameId(frame.id);
    const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&frame=${encodeURIComponent(frame.code)}`;
    void copyToClipboard(link);
    announce(
      `已复制画框直达深链：/design?project=${projectId}&board=${activeBoard.id}&frame=${frame.code}`,
    );
  };

  // Add or open structured Claude-Design-style explanation sticky note above selected frame
  const openOrCreateNoteForSelected = () => {
    setNotesVisible(true);
    const anchor = selectedFrame ?? activeBoard.frames[0];
    const existing = anchor
      ? (activeBoard.notes ?? []).find(n => n.linkedFrameId === anchor.id)
      : undefined;
    if (existing) {
      setEditingNote({ ...existing });
      return;
    }
    const noteHeight = 148;
    const draft: DesignBoardNote = {
      id: anchor ? `note-${anchor.id}` : `note-${Date.now().toString(36)}`,
      title: anchor ? `${anchor.code} · ${anchor.title}` : '方案说明便签',
      definition: '这块屏幕回答「用户打开首屏 3 秒内最该处理哪一件事」',
      approach: '将进行中任务提至首屏主卡，次要应用收进底部快捷横滑条',
      tradeoff: '低频工具入口退居二线，需要依靠清晰的底部常驻导航兜底',
      x: anchor ? anchor.x : 40,
      y: anchor ? anchor.y - noteHeight - 18 : -166,
      width: anchor ? anchor.width : 375,
      height: noteHeight,
      color: 'neutral',
      ...(anchor ? { linkedFrameId: anchor.id } : {}),
    };
    setEditingNote(draft);
  };

  const saveEditingNote = () => {
    if (!editingNote) return;
    setNotesVisible(true);
    const existingNotes = activeBoard.notes ?? [];
    const idx = existingNotes.findIndex(n => n.id === editingNote.id);
    const nextNotes =
      idx >= 0
        ? existingNotes.map((n, i) => (i === idx ? editingNote : n))
        : [...existingNotes, editingNote];
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      notes: nextNotes,
    });
    setEditingNote(null);
    if (panel === 'note') onOpenPanel('');
    announce(`已保存方案说明便签「${editingNote.title}」并同步至 JSON Canvas 1.0`);
    window.requestAnimationFrame(() => fitAllFrames(activeBoard.frames, nextNotes));
  };

  const removeNote = (noteId: string) => {
    const nextNotes = (activeBoard.notes ?? []).filter(n => n.id !== noteId);
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      notes: nextNotes,
    });
    setEditingNote(null);
    if (panel === 'note') onOpenPanel('');
    announce('已移除方案说明便签');
  };

  // Flow Arrow Edge connection handler
  const handleFrameClickForConnect = (frame: DesignBoardFrame) => {
    setSelectedFrameId(frame.id);
    if (toolMode !== 'connect' || !canWrite || embedMode) return;
    if (!connectSourceId) {
      setConnectSourceId(frame.id);
      announce(`已选起点 ${frame.code}，请点击目标画框建立流程箭头连线`);
      return;
    }
    if (connectSourceId === frame.id) {
      setConnectSourceId(null);
      return;
    }
    const existingEdges = activeBoard.edges ?? [];
    const duplicate = existingEdges.find(
      e => e.fromNode === connectSourceId && e.toNode === frame.id,
    );
    const nextEdges: DesignBoardEdge[] = duplicate
      ? existingEdges.filter(e => e.id !== duplicate.id)
      : [
          ...existingEdges,
          {
            id: `edge-${connectSourceId}-${frame.id}`.slice(0, 60),
            fromNode: connectSourceId,
            toNode: frame.id,
            label: '方案演进',
          },
        ];
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      edges: nextEdges,
    });
    setConnectSourceId(null);
    setToolMode('select');
    announce(duplicate ? '已移除画框间流程连线' : `已建立流程箭头连线 -> ${frame.code}`);
  };

  const removeEdge = (edgeId: string) => {
    if (!canWrite || embedMode) return;
    const nextEdges = (activeBoard.edges ?? []).filter(e => e.id !== edgeId);
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      edges: nextEdges,
    });
    announce('已移除流程连线');
  };

  // Single-Frame Edit / Duplicate / Delete
  const saveEditingFrame = () => {
    if (!editingFrame) return;
    const prevFrame = activeBoard.frames.find(f => f.id === editingFrame.id);
    const clampedW = Math.min(2560, Math.max(240, Math.round(editingFrame.width)));
    const clampedH = Math.min(2400, Math.max(240, Math.round(editingFrame.height)));
    const sizeChanged = Boolean(prevFrame && (prevFrame.width !== clampedW || prevFrame.height !== clampedH));
    const nextFrames = activeBoard.frames.map(f =>
      f.id === editingFrame.id
        ? {
            ...f,
            code: editingFrame.code.trim() || f.code,
            title: editingFrame.title.trim() || f.title,
            width: clampedW,
            height: clampedH,
          }
        : f,
    );
    const nextBoardPayload: DesignBoardEntry = {
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    };
    if (sizeChanged && prevFrame) {
      recordFrameInitialSize(prevFrame);
      pushGeometryUndo(activeBoard, '已调整画框尺寸');
      commitGeometryBoardUpdate(nextBoardPayload, { immediate: true });
    } else {
      onUpdateBoard(nextBoardPayload);
    }
    setEditingFrame(null);
    if (panel === 'frame-edit') onOpenPanel('');
    announce(`已更新画框 ${editingFrame.code} 标题与视口尺寸`);
  };

  const duplicateFrame = (source: DesignBoardFrame) => {
    const copyCode = `${source.code}-副本`;
    const clone: DesignBoardFrame = {
      ...source,
      id: `${source.id}-copy-${Date.now().toString(36).slice(-4)}`,
      code: copyCode,
      title: `${source.title}（衍生变体）`,
      file: source.file.replace(/\.html?$/i, '-variant.html'),
      x: source.x + source.width + 28,
      y: source.y,
      votes: undefined,
      comments: undefined,
    };
    const nextFrames = [...activeBoard.frames, clone];
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      frames: nextFrames,
    });
    setSelectedFrameId(clone.id);
    setEditingFrame(null);
    if (panel === 'frame-edit') onOpenPanel('');
    announce(`已复制画框 ${source.code} 生成衍生变体 ${copyCode}`);
  };

  const deleteSingleFrame = (frameId: string) => {
    const nextFrames = activeBoard.frames.filter(f => f.id !== frameId);
    const nextNotes = activeBoard.notes?.filter(n => n.linkedFrameId !== frameId);
    const nextEdges = activeBoard.edges?.filter(e => e.fromNode !== frameId && e.toNode !== frameId);
    onUpdateBoard({
      ...activeBoard,
      updatedAt: new Date().toISOString(),
      deviceHint: summarizeBoardDeviceHint(nextFrames),
      winnerFrameId: activeBoard.winnerFrameId === frameId ? undefined : activeBoard.winnerFrameId,
      frames: nextFrames,
      notes: nextNotes ?? [],
      edges: nextEdges ?? [],
    });
    setSelectedFrameId(nextFrames[0]?.id ?? '');
    setEditingFrame(null);
    if (panel === 'frame-edit') onOpenPanel('');
    announce('已从当前纸张移除该画框及其关联连线');
  };

  // Frame-level voting, 1-line comment, winner selection & requirement promotion
  const executeFrameDecision = async (
    frame: DesignBoardFrame,
    input: BoardFrameDecisionInput,
  ): Promise<boolean> => {
    if (onDecideFrame && !isOfflineSandboxHost()) {
      try {
        const effectiveSheetId =
          input.sheetId ?? activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId;
        const remote = await onDecideFrame(frame.id, {
          ...input,
          ...(effectiveSheetId ? { sheetId: effectiveSheetId } : {}),
        });
        if (remote) {
          announce(
            input.action === 'promote-requirement'
              ? `已将胜出方案 ${frame.code} 转入正式待出稿需求 ${remote.promotedDesignKey ?? ''}`
              : input.action === 'select-winner'
                ? `已拍板选定画框 ${frame.code} 为本轮胜出方案`
                : input.action === 'comment'
                  ? `已记录对画框 ${frame.code} 的评审简评`
                  : `已更新画框 ${frame.code} 赞同票数`,
          );
          return true;
        }
        announce('画框决策未生效，请检查登录状态或权限后重试');
        return false;
      } catch (err) {
        announce(err instanceof Error ? err.message : '画框决策请求失败，请稍后重试');
        return false;
      }
    }

    // Optimistic / offline prototype state update (sheet-aware for cross-sheet Present mode)
    const now = new Date().toISOString();
    const currentDisplayedSheetId =
      activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId;
    const targetSheetId = input.sheetId ?? currentDisplayedSheetId;
    const allSheets = ensureBoardSheets(activeBoard);
    const targetSheet =
      (targetSheetId ? allSheets.find(s => s.id === targetSheetId) : undefined) ?? allSheets[0];
    const isTargetDisplayed =
      Boolean(targetSheet) && (!currentDisplayedSheetId || targetSheet.id === currentDisplayedSheetId);
    const sourceFrames = isTargetDisplayed ? activeBoard.frames : (targetSheet?.frames ?? []);
    if (!targetSheet || !sourceFrames.some(f => f.id === frame.id)) {
      announce('未在目标纸张找到该画框，决策未生效');
      return false;
    }

    let nextWinner = isTargetDisplayed ? activeBoard.winnerFrameId : targetSheet.winnerFrameId;
    let nextPromoted = activeBoard.promotedDesignKey;

    const nextTargetFrames = sourceFrames.map(f => {
      if (f.id !== frame.id) return f;
      let votes = f.votes ? [...f.votes] : [];
      let comments = f.comments ? [...f.comments] : [];
      if (input.action === 'vote') {
        const hit = votes.findIndex(v => v.actorId === actorId);
        if (hit >= 0) votes.splice(hit, 1);
        else votes.push({ actorId, label: actorLabel, votedAt: now });
      }
      if (input.comment?.trim()) {
        comments = [
          ...comments,
          {
            id: `bfc-${Date.now().toString(36)}`,
            actorId,
            label: actorLabel,
            body: input.comment.trim(),
            ...(input.visualPatch ? { visualPatch: input.visualPatch } : {}),
            createdAt: now,
          },
        ];
      }
      return {
        ...f,
        votes: votes.length ? votes : undefined,
        comments: comments.length ? comments : undefined,
      };
    });

    if (input.action === 'select-winner') {
      nextWinner = input.winner === false ? undefined : frame.id;
    } else if (input.action === 'promote-requirement') {
      nextWinner = frame.id;
      const mod = activeBoard.scope?.moduleId || 'design-board';
      nextPromoted = input.designKey || nextPromoted || `${mod}/${activeBoard.id.toLowerCase()}-${frame.code.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`;
    }

    const nextSheets = allSheets.map(s =>
      s.id === targetSheet.id
        ? { ...s, updatedAt: now, frames: nextTargetFrames, winnerFrameId: nextWinner }
        : s,
    );
    const nextBoard: DesignBoardEntry = {
      ...activeBoard,
      updatedAt: now,
      promotedDesignKey: nextPromoted,
      sheets: nextSheets,
      ...(isTargetDisplayed ? { winnerFrameId: nextWinner, frames: nextTargetFrames } : {}),
    };
    if (isTargetDisplayed) {
      onUpdateBoard(nextBoard);
    } else {
      rawOnUpdateBoard(nextBoard);
    }
    announce(
      input.action === 'promote-requirement'
        ? `已将拍板方案 ${frame.code} 一键生成正式待出稿需求（${nextPromoted}）`
        : input.action === 'select-winner'
          ? nextWinner
            ? `已拍板选定画框 ${frame.code} 为胜出方案`
            : `已取消画框 ${frame.code} 的拍板标记`
          : input.action === 'comment'
            ? `已添加对画框 ${frame.code} 的一句话评审意见`
            : `已更新画框 ${frame.code} 的赞同投票`,
    );
    return true;
  };

  const triggerDownload = (filename: string, body: string, mime: string) => {
    try {
      const blob = new Blob([body], { type: mime });
      triggerBlobDownload(filename, blob);
    } catch {
      /* sandboxed preview records receipt in status bar */
    }
  };

  const triggerBinaryDownload = (filename: string, bytes: Uint8Array, mime: string) => {
    try {
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      triggerBlobDownload(filename, new Blob([copy], { type: mime }));
    } catch {
      /* sandboxed preview records receipt in status bar */
    }
  };

  const triggerBlobDownload = (filename: string, blob: Blob) => {
    try {
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = filename;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 900);
    } catch {
      /* sandboxed preview records receipt in status bar */
    }
  };

  const handleRealSnapshotDownload = async () => {
    const isPdf = pngMode === 'pdf';
    const bg: 'dots' | 'solid' = pngMode === '2x-solid' ? 'solid' : 'dots';
    const targetSingle = exportScope === 'frame' ? selectedFrame : undefined;
    const suffix = targetSingle ? `-${targetSingle.code}` : '';
    const filename = isPdf
      ? `${activeBoard.id}${suffix}-review.pdf`
      : `${activeBoard.id}${suffix}-2x.png`;

    setExportingSnapshot(true);
    try {
      if (!isOfflineSandboxHost()) {
        const effectiveExportSheetId =
          activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId;
        const qs = new URLSearchParams({
          format: isPdf ? 'pdf' : 'png',
          bg,
          download: 'true',
          ...(effectiveExportSheetId ? { sheet: effectiveExportSheetId } : {}),
          ...(targetSingle ? { frame: targetSingle.code } : {}),
        });
        const endpoint = apiUrl(
          `/api/projects/${encodeURIComponent(projectId)}/design/boards/${encodeURIComponent(activeBoard.id)}/export?${qs.toString()}`,
        );
        const res = await fetch(endpoint, { credentials: 'include' });
        if (res.ok) {
          const blob = await res.blob();
          if (blob.size > 0) {
            triggerBlobDownload(filename, blob);
            announce(`已真实导出并下载 ${filename} (${Math.round(blob.size / 1024)} KiB)`);
            return;
          }
        }
      }
      // Browser-native binary PNG / PDF fallback (works 100% offline too)
      const blob = isPdf
        ? renderBrowserPdfBlob(activeBoard, targetSingle)
        : await renderBrowser2xBoardPngBlob(activeBoard, bg, targetSingle);
      triggerBlobDownload(filename, blob);
      announce(`已真实导出并下载 ${filename} (${Math.round(blob.size / 1024)} KiB)`);
    } catch {
      announce(`导出 ${filename} 失败，请重试`);
    } finally {
      setExportingSnapshot(false);
    }
  };

  const handleCreatePublicShare = async () => {
    setCreatingShare(true);
    try {
      if (onCreateShare && !isOfflineSandboxHost()) {
        try {
          const created = await onCreateShare(shareHours, shareLabel);
          if (created?.sharePath) {
            const fullUrl = `${shareOrigin}${created.sharePath}`;
            setLatestShareUrl(fullUrl);
            void copyToClipboard(fullUrl);
            announce(`已签发免登录只读分享链接并复制：${fullUrl}`);
            return;
          }
          announce('签发免登录只读分享链接未返回有效地址，请重试');
          return;
        } catch (err) {
          announce(err instanceof Error ? err.message : '签发免登录分享链接失败，请稍后重试');
          return;
        }
      }
      // Offline prototype preview deterministic receipt
      const demoToken = `${activeBoard.id.replace(/[^A-Z0-9]/gi, '').toLowerCase()}9f2a4c187e05a1b2c3d4e5f60718`.slice(
        0,
        32,
      );
      const now = new Date();
      const expiresAt = new Date(now.getTime() + shareHours * 3600 * 1000).toISOString();
      const demoRecord: DesignBoardShareRecord = {
        id: `BSH-${Math.random().toString(16).slice(2, 6).toUpperCase()}`,
        tokenHash: '',
        tokenPrefix: demoToken.slice(0, 8),
        label: shareLabel.trim() || undefined,
        createdAt: now.toISOString(),
        expiresAt,
        createdBy: { id: actorId, label: actorLabel },
      };
      onUpdateBoard({
        ...activeBoard,
        shares: [...(activeBoard.shares ?? []), demoRecord],
      });
      const fullUrl = `${shareOrigin}/b/${demoToken}`;
      setLatestShareUrl(fullUrl);
      void copyToClipboard(fullUrl);
      announce(`已签发免登录只读分享链接：${fullUrl}`);
    } finally {
      setCreatingShare(false);
    }
  };

  const handleRevokePublicShare = async (shareId: string) => {
    if (onRevokeShare && !isOfflineSandboxHost()) {
      try {
        await onRevokeShare(shareId);
        if (latestShareUrl) setLatestShareUrl('');
        announce(`已吊销免登录分享链接 ${shareId}，外部访问即刻失效`);
      } catch (err) {
        announce(err instanceof Error ? err.message : '吊销分享链接失败，请稍后重试');
      }
      return;
    }
    const now = new Date().toISOString();
    onUpdateBoard({
      ...activeBoard,
      shares: (activeBoard.shares ?? []).map(s =>
        s.id === shareId ? { ...s, revokedAt: now } : s,
      ),
    });
    setLatestShareUrl('');
    announce(`已吊销免登录分享链接 ${shareId}`);
  };

  const mcpServerJsonConfig = useMemo(
    () =>
      JSON.stringify(
        {
          mcpServers: {
            'cds-design-boards': {
              type: 'streamable-http',
              url: `${shareOrigin}/api/projects/${encodeURIComponent(projectId)}/design/boards-mcp`,
              headers: {
                Authorization: 'Bearer <YOUR_CDS_PROJECT_KEY>',
              },
            },
          },
        },
        null,
        2,
      ),
    [shareOrigin, projectId],
  );

  const scopedExportBoard = useMemo<DesignBoardEntry>(() => {
    if (exportScope !== 'frame' || !selectedFrame) return activeBoard;
    const scopedNotes = (activeBoard.notes ?? []).filter(n => n.linkedFrameId === selectedFrame.id);
    const allowedIds = new Set<string>([selectedFrame.id, ...scopedNotes.map(n => n.id)]);
    const scopedEdges = (activeBoard.edges ?? []).filter(
      e => allowedIds.has(e.fromNode) && allowedIds.has(e.toNode),
    );
    return {
      ...activeBoard,
      winnerFrameId: activeBoard.winnerFrameId === selectedFrame.id ? selectedFrame.id : undefined,
      frames: [selectedFrame],
      notes: scopedNotes.length ? scopedNotes : undefined,
      edges: scopedEdges.length ? scopedEdges : undefined,
    };
  }, [activeBoard, exportScope, selectedFrame]);

  const jsonCanvasString = useMemo(
    () => JSON.stringify(toJsonCanvasDocument(scopedExportBoard), null, 2),
    [scopedExportBoard],
  );

  const activeShares = useMemo(
    () => (activeBoard.shares ?? []).filter(s => !s.revokedAt),
    [activeBoard.shares],
  );

  const effectiveFrames = useMemo(
    () =>
      draftGeometry
        ? activeBoard.frames.map(f => {
            const g = draftGeometry.frames.get(f.id);
            return g ? { ...f, x: g.x, y: g.y, width: g.width, height: g.height } : f;
          })
        : activeBoard.frames,
    [activeBoard.frames, draftGeometry],
  );
  const effectiveNotes = useMemo(
    () =>
      draftGeometry && activeBoard.notes
        ? activeBoard.notes.map(n => {
            const g = draftGeometry.notes.get(n.id);
            return g ? { ...n, x: g.x, y: g.y } : n;
          })
        : activeBoard.notes,
    [activeBoard.notes, draftGeometry],
  );

  const allowPromoteToDesign = canPromoteDesign ?? canWrite;

  const reviewingTargetSheetId = reviewingFrameEntry?.sheet?.id ?? displayedSheetId;
  const reviewingIsWinner =
    Boolean(reviewingFrame && reviewingFrameEntry?.sheet?.winnerFrameId === reviewingFrame.id);

  const frameReviewDialogNode = reviewingFrame ? (
    <Dialog
      open
      onOpenChange={open => {
        if (!open) {
          setReviewingFrameId(null);
          setReviewingSheetId(null);
          if (panel === 'review') onOpenPanel('');
        }
      }}
    >
      <DialogContent
        className="ep-dialog dw-board-dialog"
        data-testid="board-frame-review-dialog"
      >
        <DialogTitle>
          画框选型简评与拍板 · {reviewingFrame.code} · {cleanFrameDisplayTitle(reviewingFrame.code, reviewingFrame.title)}
        </DialogTitle>
        <DialogDescription>
          围绕具体画框收集赞同票与一句话选型意见；拍板后可一键转入 CDS 正式待出稿需求。
        </DialogDescription>
        <div className="space-y-3 py-2">
          <div className="dw-row justify-between flex-wrap gap-2">
            <div className="dw-row gap-2">
              <button
                type="button"
                className="ep-button"
                onClick={() =>
                  void executeFrameDecision(reviewingFrame, {
                    action: 'vote',
                    sheetId: reviewingTargetSheetId,
                  })
                }
              >
                <ThumbsUp size={14} />
                赞同此方案 ({reviewingFrame.votes?.length ?? 0})
              </button>
              {canWrite && (
                <button
                  type="button"
                  className="ep-button"
                  onClick={() =>
                    void executeFrameDecision(reviewingFrame, {
                      action: 'select-winner',
                      winner: !reviewingIsWinner,
                      sheetId: reviewingTargetSheetId,
                    })
                  }
                >
                  <Award size={14} />
                  {reviewingIsWinner ? '已设为拍板胜出方案' : '设为拍板胜出方案'}
                </button>
              )}
            </div>
            {canWrite && allowPromoteToDesign && (
              <button
                type="button"
                data-testid="dialog-promote-requirement-btn"
                className="ep-button ep-button--primary"
                onClick={async () => {
                  if (
                    !(await executeFrameDecision(reviewingFrame, {
                      action: 'promote-requirement',
                      sheetId: reviewingTargetSheetId,
                    }))
                  ) {
                    return;
                  }
                  setReviewingFrameId(null);
                  setReviewingSheetId(null);
                  if (panel === 'review') onOpenPanel('');
                }}
              >
                {activeBoard.promotedDesignKey ? '用此方案更新原需求' : '以此方案发起正式稿需求'}
              </button>
            )}
          </div>

          <div className="space-y-1.5">
            <strong>评审一句话意见 ({reviewingFrame.comments?.length ?? 0})</strong>
            {(reviewingFrame.comments?.length ?? 0) === 0 ? (
              <p className="dw-muted">还没有简评，写下一句你的选型判断吧。</p>
            ) : (
              <div className="space-y-1.5">
                {(reviewingFrame.comments ?? []).map(c => (
                  <div key={c.id} className="db-share-item">
                    <div className="db-comment-body">
                      <strong>{c.label}</strong>　{c.body}
                      {c.visualPatch && <details>
                        <summary>完整微调与设计意图</summary>
                        <div style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
                          {formatBoardVisualTweakPatch({ boardId: activeBoard.id, frameCode: reviewingFrame.code,
                            frameTitle: reviewingFrame.title, ...c.visualPatch })}
                        </div>
                      </details>}
                    </div>
                    <small>{c.createdAt.slice(5, 16).replace('T', ' ')}</small>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="dw-row gap-2">
            <input
              type="text"
              aria-label="填写一句话简评"
              data-testid="frame-comment-input"
              className="flex-1"
              placeholder="例如：首屏待办队列主次最分明，建议按 1b 收敛正式稿"
              value={commentDraft}
              onChange={e => setCommentDraft(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && commentDraft.trim()) {
                  e.preventDefault();
                  void executeFrameDecision(reviewingFrame, {
                    action: 'comment',
                    comment: commentDraft.trim(),
                    sheetId: reviewingTargetSheetId,
                  });
                  setCommentDraft('');
                }
              }}
            />
            <button
              type="button"
              data-testid="submit-frame-comment-btn"
              className="ep-button ep-button--primary"
              disabled={!commentDraft.trim()}
              onClick={() => {
                void executeFrameDecision(reviewingFrame, {
                  action: 'comment',
                  comment: commentDraft.trim(),
                  sheetId: reviewingTargetSheetId,
                });
                setCommentDraft('');
              }}
            >
              <MessageSquare size={14} />
              提交简评
            </button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  ) : null;

  // =========================================================================
  // FULL-VIEWPORT IMMERSIVE THEATER PRESENT MODE (CLAUDE DESIGN / FIGMA PRESENT)
  // =========================================================================
  if (presentMode && activePresentItem) {
    const curtainPairItem = isCurtainActive ? activeCurtainItem : null;
    const currentPresentSheet = curtainPairItem ? curtainPairItem.sheet : activePresentItem.sheet;
    const currentPresentFrame = curtainPairItem ? curtainPairItem.pair.after : activePresentItem.frame;
    const currentIndex = Math.max(
      0,
      presentPlaylist.findIndex(item => item.key === activePresentItem.key),
    );
    const frameTotal = presentPlaylist.length;
    const curtainPairIdx = curtainPairItem
      ? Math.max(0, presentComparePairs.findIndex(item => item.key === curtainPairItem.key))
      : 0;
    const prevCurtainItem =
      curtainPairItem && presentComparePairs.length > 1
        ? presentComparePairs[(curtainPairIdx - 1 + presentComparePairs.length) % presentComparePairs.length]
        : undefined;
    const nextCurtainItem =
      curtainPairItem && presentComparePairs.length > 1
        ? presentComparePairs[(curtainPairIdx + 1) % presentComparePairs.length]
        : undefined;
    const handleSwitchPresentView = (nextView: 'slides' | 'curtain') => {
      if (nextView === 'curtain') {
        if (!presentComparePairs.length) return;
        const matched = presentComparePairs.find(
          item =>
            item.sheet.id === activePresentItem.sheet.id &&
            (item.pair.before.id === activePresentItem.frame.id ||
              item.pair.after.id === activePresentItem.frame.id),
        );
        const target = matched ?? presentComparePairs[0]!;
        setCurtainPairKey(target.key);
        setCurtainPct(50);
        setPresentViewMode('curtain');
        onTogglePresent(true, target.pair.after.code, target.sheet.id, {
          scope: effectivePresentScope,
          fromOverview: presentReturnToOverview,
          view: 'curtain',
        });
        return;
      }
      let nextFrameCode = currentPresentFrame.code;
      let nextSheetId = currentPresentSheet.id;
      if (curtainPairItem) {
        const afterKey = `${curtainPairItem.sheet.id}::${curtainPairItem.pair.after.id}`;
        if (presentPlaylist.some(item => item.key === afterKey)) {
          setActivePresentKey(afterKey);
        }
        nextFrameCode = curtainPairItem.pair.after.code;
        nextSheetId = curtainPairItem.sheet.id;
      }
      setPresentViewMode('slides');
      onTogglePresent(true, nextFrameCode, nextSheetId, {
        scope: effectivePresentScope,
        fromOverview: presentReturnToOverview,
        view: 'slides',
      });
    };
    const prevItem =
      frameTotal > 1
        ? presentPlaylist[(currentIndex - 1 + frameTotal) % frameTotal]
        : undefined;
    const nextItem =
      frameTotal > 1
        ? presentPlaylist[(currentIndex + 1) % frameTotal]
        : undefined;
    const jumpToPresentItem = (target: (typeof presentPlaylist)[number]) => {
      pendingSheetNarrowRef.current = null;
      setActivePresentKey(target.key);
      if (target.sheet.id === displayedSheetId) {
        setSelectedFrameId(target.frame.id);
      }
    };
    const availPresentW = Math.max(120, presentStageSize.w - (isMobile ? 24 : 128));
    const availPresentH = Math.max(120, presentStageSize.h - (curtainPairItem ? (isMobile ? 74 : 78) : 24));
    const stageTargetW = curtainPairItem
      ? Math.max(1, curtainPairItem.pair.before.width, curtainPairItem.pair.after.width)
      : currentPresentFrame.width;
    const stageTargetH = curtainPairItem
      ? Math.max(
          Math.ceil(curtainPairItem.pair.before.height * (stageTargetW / Math.max(1, curtainPairItem.pair.before.width))),
          Math.ceil(curtainPairItem.pair.after.height * (stageTargetW / Math.max(1, curtainPairItem.pair.after.width))),
        )
      : currentPresentFrame.height;
    const presentScale =
      presentFit === 'fit'
        ? Number(
            Math.min(
              1,
              Math.max(
                0.08,
                Math.min(
                  availPresentW / stageTargetW,
                  availPresentH / stageTargetH,
                ),
              ),
            ).toFixed(4),
          )
        : 1;
    const effectivePresentScale = Number((presentScale * presentZoom).toFixed(4));
    const scaledPresentW = Math.floor(stageTargetW * effectivePresentScale);
    const scaledPresentH = Math.floor(stageTargetH * effectivePresentScale);
    const cleanSelectedTitle = cleanFrameDisplayTitle(
      currentPresentFrame.code,
      currentPresentFrame.title,
    );
    const presentIsWinner = currentPresentSheet.winnerFrameId === currentPresentFrame.id;
    const presentVoteCount = currentPresentFrame.votes?.length ?? 0;
    const presentVotedByMe = Boolean(currentPresentFrame.votes?.some(v => v.actorId === actorId));
    const presentCommentCount = currentPresentFrame.comments?.length ?? 0;

    const currentPresentSheetIndex = Math.max(
      0,
      presentSheets.findIndex(s => s.id === currentPresentSheet.id),
    );
    const currentPresentSheetTitle = cleanBoardSheetTitle(
      currentPresentSheet.title,
      currentPresentSheetIndex,
    );
    const handleSelectPresentSheet = (targetSheetId: string) => {
      pendingSheetNarrowRef.current = null;
      setPresentSheetMenuOpen(false);
      if (targetSheetId === currentPresentSheet.id) return;
      if (effectivePresentScope === 'all') {
        if (curtainPairItem) {
          const firstPairInTarget = presentComparePairs.find(item => item.sheet.id === targetSheetId);
          if (firstPairInTarget) {
            selectCurtainPair(firstPairInTarget);
            const afterKey = `${firstPairInTarget.sheet.id}::${firstPairInTarget.pair.after.id}`;
            const afterSlide = presentPlaylist.find(item => item.key === afterKey);
            if (afterSlide) jumpToPresentItem(afterSlide);
            return;
          }
          const firstInTarget = presentPlaylist.find(item => item.sheet.id === targetSheetId);
          if (firstInTarget) {
            setPresentViewMode('slides');
            jumpToPresentItem(firstInTarget);
            onTogglePresent(true, firstInTarget.frame.code, firstInTarget.sheet.id, {
              scope: effectivePresentScope,
              fromOverview: presentReturnToOverview,
              view: 'slides',
            });
            return;
          }
        }
        const firstInTarget = presentPlaylist.find(item => item.sheet.id === targetSheetId);
        if (firstInTarget) {
          jumpToPresentItem(firstInTarget);
          return;
        }
      }
      if (canWrite && onUpdateSheet && !isOfflineSandboxHost()) {
        void onUpdateSheet(targetSheetId, { activate: true });
      } else if (onSelectSheetUrl && !isOfflineSandboxHost()) {
        onSelectSheetUrl(targetSheetId);
      } else {
        const switched = activateBoardSheet(activeBoard, targetSheetId);
        if (switched) {
          rawOnUpdateBoard(switched);
          if (!isOfflineSandboxHost()) onSelectSheetUrl?.(targetSheetId);
        }
      }
    };
    const handleSwitchPresentScopeAll = () => {
      pendingSheetNarrowRef.current = null;
      const stayKey = `${currentPresentSheet.id}::${currentPresentFrame.id}`;
      setPresentScope('all');
      setActivePresentKey(stayKey);
    };
    const handleSwitchPresentScopeSheet = () => {
      const stayKey = `${currentPresentSheet.id}::${currentPresentFrame.id}`;
      if (currentPresentSheet.id === displayedSheetId) {
        pendingSheetNarrowRef.current = null;
        setPresentScope('sheet');
        setActivePresentKey(stayKey);
        return;
      }
      // 先完成目标纸张切换再收窄播放列表，确保停留在当前放映画框而非跳回入口画面
      pendingSheetNarrowRef.current = { sheetId: currentPresentSheet.id, key: stayKey };
      if (canWrite && onUpdateSheet && !isOfflineSandboxHost()) {
        void onUpdateSheet(currentPresentSheet.id, { activate: true })
          .then(updated => {
            if (!updated && pendingSheetNarrowRef.current?.key === stayKey) {
              pendingSheetNarrowRef.current = null;
            }
          })
          .catch(() => {
            if (pendingSheetNarrowRef.current?.key === stayKey) {
              pendingSheetNarrowRef.current = null;
            }
          });
      } else if (onSelectSheetUrl && !isOfflineSandboxHost()) {
        onSelectSheetUrl(currentPresentSheet.id);
      } else {
        const switched = activateBoardSheet(activeBoard, currentPresentSheet.id);
        if (switched) {
          rawOnUpdateBoard(switched);
          onSelectSheetUrl?.(currentPresentSheet.id);
        } else {
          pendingSheetNarrowRef.current = null;
        }
      }
    };
    const handleCopyPresentLink = () => {
      const scopeSuffix = effectivePresentScope === 'all' ? '&scope=all' : '';
      const viewSuffix = curtainPairItem ? '&pview=curtain' : '';
      const sheetSuffix = presentSheets.length > 1 ? `&sheet=${encodeURIComponent(currentPresentSheet.id)}` : '';
      const link = `${shareOrigin}/design?project=${encodeURIComponent(projectId)}&board=${encodeURIComponent(activeBoard.id)}&mode=present${viewSuffix}${sheetSuffix}&frame=${encodeURIComponent(currentPresentFrame.code)}${scopeSuffix}`;
      void copyToClipboard(link);
      announce(
        `已复制演示链接：/design?project=${projectId}&board=${activeBoard.id}&mode=present${viewSuffix}${sheetSuffix}&frame=${currentPresentFrame.code}${scopeSuffix}`,
      );
    };
    const handleExitPresent = () =>
      onTogglePresent(false, currentPresentFrame.code, currentPresentSheet.id, {
        fromOverview: presentReturnToOverview,
      });

    const theaterNode = (
      <main
        ref={presentTheaterRef}
        className="cds-main db-present-theater"
        data-board-screen="present"
        data-present-scope={effectivePresentScope}
        aria-label="草稿逐帧演示舞台"
      >
        <RouteMotionCommit />
        {isMobile ? (
          <header className="db-present-header db-present-header--mobile" data-testid="present-mobile-topbar">
            <button
              type="button"
              className="db-m-btn db-m-btn--icon db-m-btn--ghost"
              data-testid="present-exit-btn"
              aria-label="退出演示"
              title="退出演示 (Esc)"
              onClick={handleExitPresent}
            >
              <ChevronLeft size={18} />
            </button>

            <button
              type="button"
              className="db-m-btn db-m-present-center-btn"
              data-testid="present-sheet-switcher"
              data-sheet-id={currentPresentSheet.id}
              aria-expanded={presentSheetMenuOpen}
              aria-haspopup="dialog"
              onClick={() => setPresentSheetMenuOpen(v => !v)}
              title="切换演示范围、纸张、缩放或复制演示链接"
            >
              <span className="db-m-present-center-title" data-testid="present-board-heading">
                {curtainPairItem
                  ? curtainPairItem.pair.label
                  : presentSheets.length > 1
                    ? currentPresentSheetTitle
                    : activeBoard.title}
              </span>
              <code className="db-present-counter-inline" data-testid="present-frame-counter">
                {curtainPairItem
                  ? `${curtainPairIdx + 1} / ${presentComparePairs.length}`
                  : `${currentIndex + 1} / ${frameTotal}`}
              </code>
              <ChevronDown size={13} className="shrink-0" />
            </button>

            {presentComparePairs.length > 0 && (
              <button
                type="button"
                className={`db-m-btn db-m-btn--icon${curtainPairItem ? ' db-m-btn--active' : ''}`}
                data-testid="present-mode-curtain-mobile"
                aria-label={curtainPairItem ? '切回逐屏放映' : '切换卷帘对比'}
                aria-pressed={Boolean(curtainPairItem)}
                title={curtainPairItem ? '切回逐屏放映' : '切换卷帘滑动针对比'}
                onClick={() => handleSwitchPresentView(curtainPairItem ? 'slides' : 'curtain')}
              >
                <Columns2 size={15} />
              </button>
            )}

            {!embedMode && (
              <div className="db-m-present-actions" role="group" aria-label="演示评审">
                <button
                  type="button"
                  className={`db-m-btn db-m-btn--icon${presentVotedByMe ? ' db-m-btn--active' : ''}`}
                  data-testid="present-vote-btn"
                  aria-label={`赞同${presentVoteCount > 0 ? ` ${presentVoteCount}` : ''}`}
                  aria-pressed={presentVotedByMe}
                  onClick={() =>
                    void executeFrameDecision(currentPresentFrame, {
                      action: 'vote',
                      sheetId: currentPresentSheet.id,
                    })
                  }
                >
                  <ThumbsUp size={15} />
                </button>
                <button
                  type="button"
                  className="db-m-btn db-m-btn--icon"
                  data-testid="present-comment-btn"
                  aria-label={`简评${presentCommentCount > 0 ? ` ${presentCommentCount}` : ''}`}
                  onClick={() => {
                    setReviewingSheetId(currentPresentSheet.id);
                    setReviewingFrameId(currentPresentFrame.id);
                    setCommentDraft('');
                  }}
                >
                  <MessageSquare size={15} />
                </button>
                {canWrite && (
                  <button
                    type="button"
                    className={`db-m-btn db-m-btn--icon${presentIsWinner ? ' db-dock-btn--winner' : ''}`}
                    data-testid="present-winner-btn"
                    aria-label={presentIsWinner ? '已拍板' : '拍板'}
                    aria-pressed={presentIsWinner}
                    onClick={() =>
                      void executeFrameDecision(currentPresentFrame, {
                        action: 'select-winner',
                        winner: !presentIsWinner,
                        sheetId: currentPresentSheet.id,
                      })
                    }
                  >
                    <Award size={15} />
                  </button>
                )}
              </div>
            )}
          </header>
        ) : (
          <header className="db-present-header db-present-header--desktop" data-testid="present-desktop-topbar">
            <div className="db-present-zone db-present-zone--lead">
              <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
              <strong
                className="db-present-title"
                data-testid="present-board-heading"
                title={`${activeBoard.id} · ${activeBoard.title}`}
              >
                {activeBoard.title}
              </strong>
            </div>

            <div className="db-present-zone db-present-zone--center">
              {presentComparePairs.length > 0 && (
                <div
                  className="db-present-mode-switch"
                  data-testid="present-mode-switch"
                  role="group"
                  aria-label="演示视图模式"
                >
                  <button
                    type="button"
                    className="db-present-scope-btn"
                    data-testid="present-mode-slides"
                    aria-pressed={!curtainPairItem}
                    onClick={() => handleSwitchPresentView('slides')}
                  >
                    逐屏放映
                  </button>
                  <button
                    type="button"
                    className="db-present-scope-btn db-present-scope-btn--curtain"
                    data-testid="present-mode-curtain"
                    aria-pressed={Boolean(curtainPairItem)}
                    title={`卷帘滑动针对比（${presentComparePairs.length} 组新旧对照）`}
                    onClick={() => handleSwitchPresentView('curtain')}
                  >
                    <Columns2 size={13} />
                    <span>卷帘对比</span>
                  </button>
                </div>
              )}

              {presentSheets.length > 1 && (
                <>
                  <div className="db-present-scope-switch" role="group" aria-label="演示范围">
                    <button
                      type="button"
                      className="db-present-scope-btn"
                      data-testid="present-scope-all"
                      aria-pressed={effectivePresentScope === 'all'}
                      title={`跨全部 ${presentSheets.length} 张纸连续放映共 ${totalPresentAllFrames} 屏`}
                      onClick={handleSwitchPresentScopeAll}
                    >
                      全部
                    </button>
                    <button
                      type="button"
                      className="db-present-scope-btn"
                      data-testid="present-scope-sheet"
                      aria-pressed={effectivePresentScope === 'sheet'}
                      title={`仅放映当前纸张（${currentPresentSheet.frames.length} 屏）`}
                      onClick={handleSwitchPresentScopeSheet}
                    >
                      当前
                    </button>
                  </div>

                  <div className="db-present-sheet-anchor" ref={presentSheetMenuRef}>
                    <button
                      type="button"
                      className="db-present-sheet-trigger"
                      data-testid="present-sheet-switcher"
                      data-sheet-id={currentPresentSheet.id}
                      aria-expanded={presentSheetMenuOpen}
                      aria-haspopup="listbox"
                      aria-label="切换演示纸张"
                      title={`${currentPresentSheetTitle}（${currentPresentSheetIndex + 1}/${presentSheets.length} · ${currentPresentSheet.frames.length} 屏）`}
                      onClick={() => setPresentSheetMenuOpen(v => !v)}
                    >
                      <Layers size={14} className="shrink-0" />
                      <span className="db-present-sheet-trigger-title">{currentPresentSheetTitle}</span>
                      <small className="db-sheet-index-hint">
                        {`${currentPresentSheetIndex + 1}/${presentSheets.length}`}
                      </small>
                      <ChevronDown size={13} className="db-board-select-arrow" />
                    </button>

                    {/* 顶栏的 backdrop-filter 会改变 fixed 的坐标系。挂到舞台，保留画板主题。 */}
                    {presentSheetMenuOpen && presentTheaterRef.current && createPortal(
                      <div
                        ref={presentSheetPanelRef}
                        style={presentSheetPosition}
                        className="db-present-sheet-popover"
                        data-testid="present-sheet-popover"
                        role="listbox"
                        aria-label="选择演示纸张"
                      >
                        <div className="db-present-sheet-popover-head">
                          <span>切换纸张</span>
                          <small className="db-sheet-index-hint">
                            {`${presentSheets.length} 张纸 · ${totalPresentAllFrames} 屏`}
                          </small>
                        </div>
                        <div className="db-present-sheet-popover-list">
                          {presentSheets.map((sheet, idx) => {
                            const active = sheet.id === currentPresentSheet.id;
                            const label = cleanBoardSheetTitle(sheet.title, idx);
                            return (
                              <button
                                key={sheet.id}
                                type="button"
                                role="option"
                                aria-selected={active}
                                data-testid={`present-sheet-option-${sheet.id}`}
                                className={`db-present-sheet-option${active ? ' db-present-sheet-option--on' : ''}`}
                                onClick={() => handleSelectPresentSheet(sheet.id)}
                              >
                                <span className="db-present-sheet-option-title">{label}</span>
                                <small className="db-sheet-index-hint">{`${sheet.frames.length} 屏`}</small>
                              </button>
                            );
                          })}
                        </div>
                      </div>,
                      presentTheaterRef.current,
                    )}
                  </div>
                </>
              )}

              <code
                className="db-present-counter"
                data-testid="present-frame-counter"
                title={curtainPairItem ? curtainPairItem.pair.label : cleanSelectedTitle}
              >
                {curtainPairItem
                  ? `${curtainPairIdx + 1} / ${presentComparePairs.length} 组`
                  : `${currentIndex + 1} / ${frameTotal}`}
              </code>
            </div>

            <div className="db-present-zone db-present-zone--actions">
              {!embedMode && presentIsWinner && (
                activeBoard.promotedDesignKey && onOpenBrief ? (
                  <button
                    type="button"
                    className="db-u-btn db-u-btn--soft"
                    data-testid="present-open-brief-btn"
                    onClick={() => onOpenBrief(activeBoard.promotedDesignKey!)}
                  >
                    看需求
                  </button>
                ) : canWrite && allowPromoteToDesign ? (
                  <button
                    type="button"
                    className="db-u-btn db-u-btn--soft"
                    data-testid="present-promote-btn"
                    onClick={() =>
                      void executeFrameDecision(currentPresentFrame, {
                        action: 'promote-requirement',
                        sheetId: currentPresentSheet.id,
                      })
                    }
                    title="以该胜出画面一键转为正式待出稿需求"
                  >
                    转需求
                  </button>
                ) : null
              )}

              {!embedMode && (
                <div className="db-present-decision-group" role="group" aria-label="演示选型与拍板">
                  <button
                    type="button"
                    className="db-u-btn db-u-btn--soft db-present-metric-btn"
                    data-testid="present-vote-btn"
                    aria-label={`赞同${presentVoteCount > 0 ? ` ${presentVoteCount}` : ''}`}
                    aria-pressed={presentVotedByMe}
                    onClick={() =>
                      void executeFrameDecision(currentPresentFrame, {
                        action: 'vote',
                        sheetId: currentPresentSheet.id,
                      })
                    }
                    title={`赞同${presentVoteCount > 0 ? `（已有 ${presentVoteCount} 票）` : ''}`}
                  >
                    <ThumbsUp size={15} />
                    {presentVoteCount > 0 && <span className="db-present-count-num">{presentVoteCount}</span>}
                  </button>
                  <button
                    type="button"
                    className="db-u-btn db-u-btn--soft db-present-metric-btn"
                    data-testid="present-comment-btn"
                    aria-label={`简评${presentCommentCount > 0 ? ` ${presentCommentCount}` : ''}`}
                    onClick={() => {
                      setReviewingSheetId(currentPresentSheet.id);
                      setReviewingFrameId(currentPresentFrame.id);
                      setCommentDraft('');
                    }}
                    title="查看或填写当前画面评审意见（不退出演示）"
                  >
                    <MessageSquare size={15} />
                    {presentCommentCount > 0 && <span className="db-present-count-num">{presentCommentCount}</span>}
                  </button>
                  {canWrite && (
                    <button
                      type="button"
                      className={`db-u-btn db-present-winner-btn ${presentIsWinner ? 'db-dock-btn--winner' : 'db-u-btn--soft'}`}
                      data-testid="present-winner-btn"
                      aria-label={presentIsWinner ? '已拍板' : '拍板'}
                      aria-pressed={presentIsWinner}
                      onClick={() =>
                        void executeFrameDecision(currentPresentFrame, {
                          action: 'select-winner',
                          winner: !presentIsWinner,
                          sheetId: currentPresentSheet.id,
                        })
                      }
                      title={presentIsWinner ? '已拍板为胜出方案（再次点击取消）' : '在演示中直接拍板选定此画面'}
                    >
                      <Award size={15} />
                      <span>{presentIsWinner ? '已拍板' : '拍板'}</span>
                    </button>
                  )}
                </div>
              )}

              {Math.abs(presentZoom - 1) > 0.005 ? (
                <button
                  type="button"
                  className="db-u-btn db-u-btn--soft db-present-fit-btn db-present-zoom-reset-btn"
                  data-testid="present-zoom-reset-btn"
                  aria-label={`当前缩放 ${Math.round(effectivePresentScale * 100)}%，点击复位为默认演示比例`}
                  onClick={() => setPresentZoom(1)}
                  title={`当前手动缩放 ${Math.round(effectivePresentScale * 100)}%，点击一键复位为默认演示比例`}
                >
                  {`${Math.round(effectivePresentScale * 100)}%`}
                </button>
              ) : (
                <button
                  type="button"
                  className="db-u-btn db-present-fit-btn"
                  data-testid="present-fit-toggle-btn"
                  aria-pressed={presentFit === 'fit'}
                  onClick={() => {
                    setPresentZoom(1);
                    setPresentFit(mode => (mode === 'fit' ? 'actual' : 'fit'));
                  }}
                  title={
                    presentFit === 'fit'
                      ? `当前适应舞台 ${Math.round(presentScale * 100)}%，点击切至 100% 原始像素`
                      : '当前 100% 原始像素，点击恢复适应舞台'
                  }
                >
                  {presentFit === 'fit' ? `${Math.round(presentScale * 100)}%` : '100%'}
                </button>
              )}

              <button
                type="button"
                className="db-u-btn db-u-btn--icon db-present-copy-btn"
                data-testid="present-copy-link-btn"
                aria-label="复制演示链接"
                title="复制当前演示画面的直达链接"
                onClick={handleCopyPresentLink}
              >
                <Link2 size={16} />
              </button>

              <button
                type="button"
                className="db-u-btn db-u-btn--primary db-present-exit-btn"
                data-testid="present-exit-btn"
                aria-label="退出演示"
                title="退出演示 (Esc)"
                onClick={handleExitPresent}
              >
                <X size={15} />
                <span>退出演示</span>
              </button>
            </div>
          </header>
        )}

        {isMobile && presentSheetMenuOpen && (
          <div
            className="db-mobile-sheet-backdrop"
            data-testid="present-mobile-sheet"
            role="dialog"
            aria-modal="true"
            aria-label="演示范围与纸张切换"
            onClick={() => setPresentSheetMenuOpen(false)}
          >
            <div className="db-mobile-bottom-sheet" onClick={e => e.stopPropagation()}>
              <span className="db-mobile-sheet-grab" aria-hidden="true" />
              <div className="db-mobile-sheet-head">
                <strong>演示范围与纸张切换</strong>
                <button
                  type="button"
                  className="db-m-btn db-m-btn--icon db-m-btn--ghost"
                  aria-label="关闭"
                  onClick={() => setPresentSheetMenuOpen(false)}
                >
                  <X size={16} />
                </button>
              </div>

              {presentSheets.length > 1 && (
                <>
                  <div className="db-present-scope-switch db-present-scope-switch--full" role="group" aria-label="演示范围">
                    <button
                      type="button"
                      className="db-present-scope-btn"
                      data-testid="present-scope-all"
                      aria-pressed={effectivePresentScope === 'all'}
                      onClick={handleSwitchPresentScopeAll}
                    >
                      {`全部 ${totalPresentAllFrames} 屏`}
                    </button>
                    <button
                      type="button"
                      className="db-present-scope-btn"
                      data-testid="present-scope-sheet"
                      aria-pressed={effectivePresentScope === 'sheet'}
                      onClick={handleSwitchPresentScopeSheet}
                    >
                      {`当前 ${currentPresentSheet.frames.length} 屏`}
                    </button>
                  </div>

                  <div className="db-mobile-sheet-list" role="listbox" aria-label="切换纸张">
                    {presentSheets.map((sheet, idx) => {
                      const active = sheet.id === currentPresentSheet.id;
                      return (
                        <button
                          key={sheet.id}
                          type="button"
                          role="option"
                          aria-selected={active}
                          className={`db-present-sheet-option${active ? ' db-present-sheet-option--on' : ''}`}
                          onClick={() => handleSelectPresentSheet(sheet.id)}
                        >
                          <span className="db-present-sheet-option-title">
                            {cleanBoardSheetTitle(sheet.title, idx)}
                          </span>
                          <small className="db-sheet-index-hint">{`${sheet.frames.length} 屏`}</small>
                        </button>
                      );
                    })}
                  </div>
                </>
              )}

              {!embedMode && presentIsWinner && (
                activeBoard.promotedDesignKey && onOpenBrief ? (
                  <button
                    type="button"
                    className="db-m-btn db-m-btn--primary"
                    data-testid="present-open-brief-btn"
                    onClick={() => {
                      setPresentSheetMenuOpen(false);
                      onOpenBrief(activeBoard.promotedDesignKey!);
                    }}
                  >
                    看需求
                  </button>
                ) : canWrite && allowPromoteToDesign ? (
                  <button
                    type="button"
                    className="db-m-btn db-m-btn--primary"
                    data-testid="present-promote-btn"
                    onClick={() => {
                      setPresentSheetMenuOpen(false);
                      void executeFrameDecision(currentPresentFrame, {
                        action: 'promote-requirement',
                        sheetId: currentPresentSheet.id,
                      });
                    }}
                  >
                    以胜出方案转需求
                  </button>
                ) : null
              )}

              <div className="db-mobile-sheet-foot-actions">
                <button
                  type="button"
                  className="db-m-btn"
                  data-testid="present-fit-toggle-btn"
                  aria-pressed={presentFit === 'fit'}
                  onClick={() => {
                    setPresentZoom(1);
                    setPresentFit(mode => (mode === 'fit' ? 'actual' : 'fit'));
                  }}
                >
                  {presentFit === 'fit' ? `适应舞台 ${Math.round(presentScale * 100)}%` : '100% 原始像素'}
                </button>
                <button
                  type="button"
                  className="db-m-btn"
                  data-testid="present-copy-link-btn"
                  onClick={() => {
                    handleCopyPresentLink();
                    setPresentSheetMenuOpen(false);
                  }}
                >
                  <Link2 size={15} />
                  <span>复制演示链接</span>
                </button>
              </div>
            </div>
          </div>
        )}

        <div ref={presentSpotlightRef} className="db-present-spotlight">
          {curtainPairItem ? (
            <>
              <button
                type="button"
                className="db-present-nav-arrow db-present-nav-arrow--prev"
                data-testid="present-prev-btn"
                aria-label="上一组对比"
                disabled={presentComparePairs.length <= 1}
                title={prevCurtainItem ? `上一组：${prevCurtainItem.pair.label}（[ 键）` : '当前仅一组对比'}
                onClick={() => {
                  if (prevCurtainItem) selectCurtainPair(prevCurtainItem);
                }}
              >
                <ChevronLeft size={isMobile ? 20 : 24} />
              </button>

              <div className="db-curtain-column" data-testid="board-curtain-stage">
                {(() => {
                  const orientBarWidth = Math.max(isMobile ? 316 : 420, scaledPresentW);
                  const compactOrient = isMobile || orientBarWidth < 640;
                  const scaleMismatch =
                    curtainPairItem.pair.before.width !== curtainPairItem.pair.after.width ||
                    curtainPairItem.pair.before.height !== curtainPairItem.pair.after.height;
                  const beforeTitleText = cleanFrameDisplayTitle(
                    curtainPairItem.pair.before.code,
                    curtainPairItem.pair.before.title,
                  );
                  const afterTitleText = cleanFrameDisplayTitle(
                    curtainPairItem.pair.after.code,
                    curtainPairItem.pair.after.title,
                  );
                  return (
                    <div
                      className="db-curtain-orient-bar"
                      data-testid="curtain-orient-bar"
                      data-compact={compactOrient ? 'true' : undefined}
                      style={{
                        width: `${orientBarWidth}px`,
                      }}
                    >
                      <button
                        type="button"
                        className="db-curtain-orient-side db-curtain-orient-side--before"
                        data-testid="curtain-orient-before"
                        onClick={() => setCurtainPct(100)}
                        title={`旧版 Before：${beforeTitleText}（点击拉到 100% 旧版）`}
                      >
                        <span className="db-curtain-role-pill">
                          旧版<span className="db-curtain-role-en"> Before</span>
                        </span>
                        <span className="db-curtain-side-title">{beforeTitleText}</span>
                      </button>

                      <div className="db-curtain-orient-center">
                        <div
                          className="db-curtain-preset-group"
                          data-testid="curtain-preset-group"
                          role="group"
                          aria-label="卷帘快捷位置"
                        >
                          <button
                            type="button"
                            className="db-curtain-preset-btn"
                            data-testid="curtain-preset-before"
                            aria-pressed={Math.round(curtainPct) >= 99}
                            onClick={() => setCurtainPct(100)}
                            title="显示 100% 旧版 Before（End）"
                          >
                            全旧
                          </button>
                          <button
                            type="button"
                            className="db-curtain-preset-btn"
                            data-testid="curtain-preset-half"
                            aria-pressed={Math.abs(curtainPct - 50) <= 1}
                            onClick={() => setCurtainPct(50)}
                            title="复位 50% 对半对比"
                          >
                            对半
                          </button>
                          <button
                            type="button"
                            className="db-curtain-preset-btn"
                            data-testid="curtain-preset-after"
                            aria-pressed={Math.round(curtainPct) <= 1}
                            onClick={() => setCurtainPct(0)}
                            title="显示 100% 新版 After（Home）"
                          >
                            全新
                          </button>
                        </div>

                        <code className="db-curtain-pct-readout" data-testid="curtain-pct-readout">
                          旧 {Math.round(curtainPct)}% / 新 {Math.round(100 - curtainPct)}%
                        </code>

                        {scaleMismatch && (
                          <span
                            className="db-curtain-scale-hint"
                            data-testid="curtain-scale-mismatch-hint"
                            title={`旧版 ${curtainPairItem.pair.before.width}×${curtainPairItem.pair.before.height} 与新版 ${curtainPairItem.pair.after.width}×${curtainPairItem.pair.after.height} 尺幅不一致，建议同尺度同视口提交以获得最佳卷帘对比体验`}
                          >
                            尺幅不同
                          </span>
                        )}
                      </div>

                      <button
                        type="button"
                        className="db-curtain-orient-side db-curtain-orient-side--after"
                        data-testid="curtain-orient-after"
                        onClick={() => setCurtainPct(0)}
                        title={`新版 After：${afterTitleText}（点击拉到 100% 新版）`}
                      >
                        <span className="db-curtain-side-title">{afterTitleText}</span>
                        <span className="db-curtain-role-pill db-curtain-role-pill--after">
                          新版<span className="db-curtain-role-en"> After</span>
                        </span>
                      </button>
                    </div>
                  );
                })()}

                <div
                  ref={curtainViewportRef}
                  className="db-curtain-viewport"
                  data-dragging={curtainDragging ? 'true' : undefined}
                  data-mobile-frame={stageTargetW <= 480 ? 'true' : undefined}
                  style={{
                    width: `${scaledPresentW}px`,
                    height: `${scaledPresentH}px`,
                  }}
                >
                  <div className="db-curtain-clip-box">
                    <div
                      className="db-curtain-layer db-curtain-layer--before"
                      data-testid="curtain-before-layer"
                    >
                      <div
                        className="db-curtain-frame-scaler"
                        style={{
                          width: `${curtainPairItem.pair.before.width}px`,
                          height: `${curtainPairItem.pair.before.height}px`,
                          transform: `scale(${Number((scaledPresentW / Math.max(1, curtainPairItem.pair.before.width)).toFixed(5))})`,
                        }}
                      >
                        <MemoBoardFrameIframe
                          key={`curtain-before-${curtainPairItem.pair.before.id}`}
                          frame={curtainPairItem.pair.before}
                          interactive={!curtainDragging}
                        />
                      </div>
                    </div>

                    <div
                      className="db-curtain-layer db-curtain-layer--after"
                      data-testid="curtain-after-layer"
                      style={{
                        clipPath: `inset(0 0 0 ${curtainPct}%)`,
                      }}
                    >
                      <div
                        className="db-curtain-frame-scaler"
                        style={{
                          width: `${curtainPairItem.pair.after.width}px`,
                          height: `${curtainPairItem.pair.after.height}px`,
                          transform: `scale(${Number((scaledPresentW / Math.max(1, curtainPairItem.pair.after.width)).toFixed(5))})`,
                        }}
                      >
                        <MemoBoardFrameIframe
                          key={`curtain-after-${curtainPairItem.pair.after.id}`}
                          frame={curtainPairItem.pair.after}
                          interactive={!curtainDragging}
                        />
                      </div>
                    </div>

                    {curtainDragging && (
                      <div className="db-curtain-drag-shield" aria-hidden="true" />
                    )}
                  </div>

                  {/* Sibling outside .db-curtain-clip-box so the 42px knob NEVER clips at 0% or 100% edges */}
                  <div
                    className="db-curtain-needle"
                    data-testid="board-curtain-needle"
                    style={{ left: `${curtainPct}%` }}
                    onPointerDown={event => {
                      event.preventDefault();
                      event.stopPropagation();
                      event.currentTarget.setPointerCapture(event.pointerId);
                      setCurtainDragging(true);
                      updateCurtainPctFromClientX(event.clientX);
                    }}
                    onPointerMove={event => {
                      if (!curtainDragging) return;
                      updateCurtainPctFromClientX(event.clientX);
                    }}
                    onPointerUp={event => {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                      }
                      setCurtainDragging(false);
                    }}
                    onPointerCancel={event => {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                      }
                      setCurtainDragging(false);
                    }}
                    onDoubleClick={() => setCurtainPct(50)}
                  >
                    <span className="db-curtain-needle-line" aria-hidden="true" />
                    <button
                      type="button"
                      role="slider"
                      className="db-curtain-knob"
                      data-testid="board-curtain-knob"
                      aria-label="左右拖动对比旧版与新版（双击复位 50%）"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(curtainPct)}
                      aria-valuetext={`旧版 ${Math.round(curtainPct)}%，新版 ${Math.round(100 - curtainPct)}%`}
                      title="左右拖动卷帘对比，双击复位 50%（键盘方向键微调）"
                      onKeyDown={event => {
                        const step = event.shiftKey ? 1 : 5;
                        if (event.key === 'ArrowLeft') {
                          event.preventDefault();
                          event.stopPropagation();
                          setCurtainPct(prev => Math.max(0, Math.round((prev - step) * 2) / 2));
                        } else if (event.key === 'ArrowRight') {
                          event.preventDefault();
                          event.stopPropagation();
                          setCurtainPct(prev => Math.min(100, Math.round((prev + step) * 2) / 2));
                        } else if (event.key === 'Home') {
                          event.preventDefault();
                          event.stopPropagation();
                          setCurtainPct(0);
                        } else if (event.key === 'End') {
                          event.preventDefault();
                          event.stopPropagation();
                          setCurtainPct(100);
                        }
                      }}
                    >
                      <ChevronLeft size={14} />
                      <ChevronRight size={14} />
                    </button>
                  </div>
                </div>
              </div>

              <button
                type="button"
                className="db-present-nav-arrow db-present-nav-arrow--next"
                data-testid="present-next-btn"
                aria-label="下一组对比"
                disabled={presentComparePairs.length <= 1}
                title={nextCurtainItem ? `下一组：${nextCurtainItem.pair.label}（] 键）` : '当前仅一组对比'}
                onClick={() => {
                  if (nextCurtainItem) selectCurtainPair(nextCurtainItem);
                }}
              >
                <ChevronRight size={isMobile ? 20 : 24} />
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="db-present-nav-arrow db-present-nav-arrow--prev"
                data-testid="present-prev-btn"
                aria-label="上一画面"
                disabled={frameTotal <= 1}
                title={
                  prevItem
                    ? `上一画面：${cleanFrameDisplayTitle(prevItem.frame.code, prevItem.frame.title)}（左方向键）`
                    : '当前仅一屏'
                }
                onClick={() => {
                  if (prevItem) jumpToPresentItem(prevItem);
                }}
              >
                <ChevronLeft size={isMobile ? 20 : 24} />
              </button>

              <div
                className="db-present-stage-box"
                style={{
                  width: `${scaledPresentW}px`,
                  height: `${scaledPresentH}px`,
                }}
              >
                <div
                  className="db-frame-viewport"
                  data-selected="true"
                  style={{
                    width: `${currentPresentFrame.width}px`,
                    height: `${currentPresentFrame.height}px`,
                    transform: effectivePresentScale !== 1 ? `scale(${effectivePresentScale})` : undefined,
                  }}
                >
                  <MemoBoardFrameIframe key={currentPresentFrame.id} frame={currentPresentFrame} interactive />
                </div>
              </div>

              <button
                type="button"
                className="db-present-nav-arrow db-present-nav-arrow--next"
                data-testid="present-next-btn"
                aria-label="下一画面"
                disabled={frameTotal <= 1}
                title={
                  nextItem
                    ? `下一画面：${cleanFrameDisplayTitle(nextItem.frame.code, nextItem.frame.title)}（右方向键）`
                    : '当前仅一屏'
                }
                onClick={() => {
                  if (nextItem) jumpToPresentItem(nextItem);
                }}
              >
                <ChevronRight size={isMobile ? 20 : 24} />
              </button>
            </>
          )}
        </div>

        <footer
          className="db-present-reel-dock"
          data-testid={curtainPairItem ? 'curtain-pair-reel' : 'present-filmstrip'}
          data-cds-fade-host="true"
          aria-label={curtainPairItem ? '卷帘对比分组列表' : '放映滚轮小地图'}
        >
          {curtainPairItem ? (
            <div
              className="db-present-reel-track db-curtain-pair-track"
              data-cds-scroll-fade="true"
              data-cds-fade-host-target="true"
              data-cds-own-wheel="true"
              role="tablist"
              aria-label="切换卷帘对比组"
            >
              {presentComparePairs.map((item, idx) => {
                const isCurrentPair = item.key === curtainPairItem.key;
                const pairWinner = item.sheet.winnerFrameId === item.pair.after.id;
                return (
                  <button
                    key={item.key}
                    type="button"
                    className="db-present-reel-card db-curtain-pair-card"
                    data-testid={`curtain-pair-tab-${idx + 1}`}
                    data-reel-state={isCurrentPair ? 'current' : 'upcoming'}
                    aria-pressed={isCurrentPair}
                    onClick={() => selectCurtainPair(item)}
                  >
                    <span className="db-curtain-pair-glyph" aria-hidden="true">
                      <Columns2 size={15} />
                    </span>
                    <span className="db-present-reel-copy">
                      <span className="db-present-reel-meta">
                        <code>{String(idx + 1).padStart(2, '0')}</code>
                        <span>{isCurrentPair ? '对比中' : '旧 vs 新'}</span>
                        {pairWinner && <span className="db-present-reel-winner">已拍板</span>}
                      </span>
                      <span className="db-present-reel-title">{item.pair.label}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
          <div
            ref={presentReelTrackRef}
            className="db-present-reel-track"
            data-cds-scroll-fade="true"
            data-cds-fade-host-target="true"
            data-cds-own-wheel="true"
            role="tablist"
            aria-label="演示放映滚轮序列"
          >
            {presentPlaylist.map((item, idx) => {
              const { sheet, sheetIndex, sheetTitle, frame, frameTitle, meta, isFirstInSheet } = item;
              const isCurrent = item.key === activePresentItem.key;
              const reelState: 'past' | 'current' | 'upcoming' =
                idx < currentIndex ? 'past' : isCurrent ? 'current' : 'upcoming';
              const stateText =
                reelState === 'past' ? '已放映' : reelState === 'current' ? '放映中' : '待放映';
              return (
                <Fragment key={item.key}>
                  {effectivePresentScope === 'all' && isFirstInSheet && (
                    <span
                      className="db-present-reel-sheet-sep"
                      title={`第 ${sheetIndex + 1} 组：${sheetTitle}`}
                    >
                      <span className="db-present-reel-sheet-sep-label">{sheetTitle}</span>
                    </span>
                  )}
                  <button
                    ref={isCurrent ? activePresentTabRef : undefined}
                    type="button"
                    className="db-present-reel-card"
                    data-testid={`present-tab-${frame.code}`}
                    data-sheet-id={sheet.id}
                    data-reel-state={reelState}
                    aria-pressed={isCurrent}
                    title={`${stateText}（${idx + 1}/${frameTotal}）· ${sheetTitle} · ${frame.code} ${frameTitle}`}
                    onMouseDown={event => {
                      if (event.button === 0) event.preventDefault();
                    }}
                    onClick={() => {
                      if (performance.now() < reelSuppressClickUntilRef.current) return;
                      jumpToPresentItem(item);
                    }}
                  >
                    <span
                      className="db-present-reel-thumb"
                      aria-hidden="true"
                      style={{
                        borderColor: meta.dark ? 'rgba(255,255,255,0.18)' : 'rgba(28,25,23,0.14)',
                      }}
                    >
                      <BoardFrameThumb
                        frame={frame}
                        meta={meta}
                        variant="reel"
                        fallbackTitle={frameTitle}
                      />
                    </span>
                    <span className="db-present-reel-copy">
                      <span className="db-present-reel-meta">
                        <code>{String(idx + 1).padStart(2, '0')}</code>
                        <span>{stateText}</span>
                        {sheet.winnerFrameId === frame.id && (
                          <span className="db-present-reel-winner">已拍板</span>
                        )}
                        {((frame.votes?.length ?? 0) > 0 || (frame.comments?.length ?? 0) > 0) && (
                          <span className="db-present-reel-counts">
                            {(frame.votes?.length ?? 0) > 0 ? `赞${frame.votes!.length}` : ''}
                            {(frame.votes?.length ?? 0) > 0 && (frame.comments?.length ?? 0) > 0 ? '·' : ''}
                            {(frame.comments?.length ?? 0) > 0 ? `评${frame.comments!.length}` : ''}
                          </span>
                        )}
                      </span>
                      <span className="db-present-reel-title">
                        {frameTitle}
                      </span>
                    </span>
                  </button>
                </Fragment>
              );
            })}
          </div>
          )}
          <span className="sr-only" data-testid="present-status-tip">
            {statusMessage}
          </span>
        </footer>
        {hudToast && (
          <div className="db-hud-pill" role="status" data-testid="board-hud-pill">
            {hudToast.kbd && <kbd className="db-hud-kbd">{hudToast.kbd}</kbd>}
            <span>{hudToast.msg}</span>
          </div>
        )}
        {frameReviewDialogNode}
      </main>
    );
    return typeof document !== 'undefined' && document.body
      ? createPortal(theaterNode, document.body)
      : theaterNode;
  }

  const liveCam = cameraRef.current;
  const gridStep = computeAdaptiveGridStep(liveCam.zoom);
  const gridModX = ((liveCam.x % gridStep) + gridStep) % gridStep;
  const gridModY = ((liveCam.y % gridStep) + gridStep) % gridStep;
  const gridInitOpacity =
    liveCam.zoom <= 0.88 ? 0 : Math.round(Math.min(1, (liveCam.zoom - 0.88) / 0.5) * 100) / 100;
  const initialInvZ =
    Math.abs(liveCam.zoom - 1) > 0.01
      ? Number((1 / Math.max(0.14, Math.min(2.2, liveCam.zoom))).toFixed(3))
      : 1;

  const frameById = new Map(effectiveFrames.map(f => [f.id, f]));
  const activeInteractiveFrame = interactiveFrameId ? frameById.get(interactiveFrameId) : undefined;
  const activeTweakFrame = tweakFrameId ? frameById.get(tweakFrameId) : undefined;
  const activeTweakList = activeTweakFrame ? tweaksByFrame[activeTweakFrame.id] ?? [] : [];
  const activeTweakIntent = activeTweakFrame ? tweakIntentsByFrame[activeTweakFrame.id] ?? '' : '';
  const isDrilledIn = Boolean(preDrillCamRef.current && zoom >= 1.85);

  const applySelectedElementTweak = (
    prop: keyof BoardElementMetrics,
    opts: { value?: number; delta?: number },
  ) => {
    if (!activeTweakFrame || !pickedElement) return;
    postFrameBridgeCmd(activeTweakFrame.id, {
      cmd: 'apply-tweak',
      elId: pickedElement.elId,
      prop,
      ...(typeof opts.value === 'number' ? { value: opts.value } : { delta: opts.delta ?? 0 }),
    });
  };

  const handleExportVisualTweakPatch = async (saveToComment: boolean) => {
    if (!activeTweakFrame) return;
    if (activeTweakList.length === 0 && !activeTweakIntent.trim()) {
      flashHud('提示', '请先点选画面元素调整样式或补充设计意图');
      return;
    }
    const patchText = formatBoardVisualTweakPatch({
      boardId: activeBoard.id,
      frameCode: activeTweakFrame.code,
      frameTitle: activeTweakFrame.title,
      tweaks: activeTweakList,
      intentNote: activeTweakIntent,
    });
    if (saveToComment && !embedMode && canWrite) {
      const intent = activeTweakIntent.trim();
      const tweaks = activeTweakList.filter(item => item.changedProps.length > 0);
      const saved = await executeFrameDecision(activeTweakFrame, {
        action: 'comment',
        comment: [tweaks.length ? `微调 ${tweaks.length} 处` : '设计意图', intent.length > 100 ? intent.slice(0, 100) + '…' : intent].filter(Boolean).join(' · '),
        visualPatch: { tweaks, intentNote: intent },
      });
      if (saved) flashHud('已保存', `已保存至 ${activeTweakFrame.code}，交接时将带上完整修改`);
      else flashHud('未保存', '修改仍在本页，请核对草稿后重试，或复制补丁留存');
      return;
    }
    await copyToClipboard(patchText);
    flashHud('已复制', '本次只复制到剪贴板，写入批注后可随画框交接。');
    announce(`已复制画框 ${activeTweakFrame.code} 的视觉微调补丁`);
  };
  void teams;
  void canManageOwnership;
  void actorId;
  void actorLabel;
  const boardSheets = useMemo<DesignBoardSheet[]>(() => ensureBoardSheets(activeBoard), [activeBoard]);
  const activeSheet = useMemo<DesignBoardSheet | undefined>(
    () => boardSheets.find(s => s.id === displayedSheetId) ?? boardSheets[0],
    [boardSheets, displayedSheetId],
  );
  const activeSheetIndex = Math.max(
    0,
    boardSheets.findIndex(s => s.id === activeSheet?.id),
  );
  const totalBoardFrameCount = useMemo(
    () => boardSheets.reduce((sum, s) => sum + s.frames.length, 0),
    [boardSheets],
  );

  // Sync per-sheet seen cursor only when the active sheet canvas is actually visible
  useEffect(() => {
    if (!activeSheet || allArtifactsOpen) return;
    setSheetSeenState(prev => {
      const next = markSheetSeenInState(prev, activeSheet.id, activeSheet.updatedAt);
      if (next !== prev) {
        writeBoardSheetSeenState(projectId, activeBoard.id, next, actorId);
      }
      return next;
    });
  }, [projectId, activeBoard.id, activeSheet?.id, activeSheet?.updatedAt, allArtifactsOpen, actorId]);

  useEffect(() => {
    const prev = prevBoardSyncRef.current;
    const nextRev = activeBoard.revision ?? 1;
    if (prev.boardId === activeBoard.id && nextRev > prev.revision) {
      const visibleActiveSheetId = allArtifactsOpen ? '' : (activeSheet?.id ?? '');
      const notices = detectBackgroundSheetUpdates(
        prev.sheets,
        boardSheets,
        visibleActiveSheetId,
        actorId,
      );
      if (notices.length > 0) {
        setAgentUpdateToast(notices[0]!);
      }
    }
    prevBoardSyncRef.current = {
      boardId: activeBoard.id,
      revision: nextRev,
      sheets: boardSheets,
    };
  }, [activeBoard.id, activeBoard.revision, boardSheets, activeSheet?.id, actorId, allArtifactsOpen]);

  const triggerFramePulse = useCallback((codes: readonly string[]) => {
    if (!codes.length) return;
    if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    setPulsingFrameCodes(codes.map(c => c.toLowerCase()));
    pulseTimerRef.current = window.setTimeout(() => {
      setPulsingFrameCodes([]);
      pulseTimerRef.current = null;
    }, 4200);
  }, []);

  useEffect(() => {
    return () => {
      if (pulseTimerRef.current !== null) window.clearTimeout(pulseTimerRef.current);
    };
  }, []);

  // Execute pending cross-sheet frame focus only after the target sheet is actually displayed
  useEffect(() => {
    const pending = pendingFocusTargetRef.current;
    if (!pending || allArtifactsOpen || displayedSheetId !== pending.sheetId) return;
    const hit = activeBoard.frames.find(
      f =>
        f.code.toLowerCase() === pending.frameCode.toLowerCase() ||
        f.id === pending.frameCode,
    );
    if (!hit) return;
    pendingFocusTargetRef.current = null;
    window.requestAnimationFrame(() => {
      focusSingleFrameRef.current(hit.id, true);
    });
  }, [displayedSheetId, activeBoard.frames, allArtifactsOpen]);

  const sheetFreshness = useMemo(
    () =>
      evaluateBoardSheetsFreshness(
        boardSheets,
        allArtifactsOpen ? '' : (activeSheet?.id ?? ''),
        sheetSeenState,
        actorId,
      ),
    [boardSheets, activeSheet?.id, sheetSeenState, actorId, allArtifactsOpen],
  );

  const orderedPopoverSheets = useMemo(() => {
    const list = boardSheets.map((sheet, idx) => ({
      sheet,
      idx,
      displayTitle: cleanBoardSheetTitle(sheet.title, idx),
      freshness: sheetFreshness.byId[sheet.id],
    }));
    if (sheetPopoverSort === 'recent') {
      list.sort((a, b) => {
        const aUnseen = a.freshness?.unseen ? 1 : 0;
        const bUnseen = b.freshness?.unseen ? 1 : 0;
        if (aUnseen !== bUnseen) return bUnseen - aUnseen;
        return b.sheet.updatedAt.localeCompare(a.sheet.updatedAt);
      });
    }
    return list;
  }, [boardSheets, sheetFreshness.byId, sheetPopoverSort]);

  const handleMarkAllSheetsRead = useCallback(() => {
    setSheetSeenState(prev => {
      const next = markAllSheetsSeenInState(prev, boardSheets);
      writeBoardSheetSeenState(projectId, activeBoard.id, next, actorId);
      return next;
    });
    setAgentUpdateToast(null);
    announce('已将本草稿所有稿纸标为已读');
  }, [boardSheets, projectId, activeBoard.id, actorId, announce]);

  const commitInlineDraftTitle = useCallback(() => {
    if (inlineTitleHandledRef.current) return;
    inlineTitleHandledRef.current = true;
    const clean = inlineTitleDraft.trim();
    setInlineTitleEditing(false);
    if (!canWrite || !clean || clean === activeBoard.title) {
      setInlineTitleDraft(activeBoard.title);
      return;
    }
    onUpdateBoard(
      {
        ...activeBoard,
        title: clean,
        updatedAt: new Date().toISOString(),
      },
      { immediate: true },
    );
    announce(`已更新草稿标题为「${clean}」`);
    flashHud('已保存', clean);
  }, [inlineTitleDraft, canWrite, activeBoard, onUpdateBoard, announce, flashHud]);

  const otherMergeableDrafts = useMemo(
    () => boards.filter(item => item.id !== activeBoard.id),
    [boards, activeBoard.id],
  );
  const isSheetsDialogOpen = panel === 'sheets' || panel === 'versions';

  const handleActivateSheet = async (
    targetSheetId: string,
    opts?: { focusFrameCode?: string; pulseCodes?: string[] },
  ): Promise<boolean> => {
    if (!targetSheetId) return false;
    const isSameSheet = targetSheetId === activeSheet?.id;
    if (!isSameSheet && sheetBusy) {
      return false;
    }

    const commitSeenAndPulse = (targetSheet: DesignBoardSheet | undefined) => {
      if (!targetSheet) return;
      setSheetSeenState(prev => {
        const next = markSheetSeenInState(prev, targetSheet.id, targetSheet.updatedAt);
        writeBoardSheetSeenState(projectId, activeBoard.id, next, actorId);
        return next;
      });
      if (agentUpdateToast?.sheetId === targetSheet.id) {
        setAgentUpdateToast(null);
      }
      const unseenCodes = collectUnseenSheetFrameCodes(
        targetSheet,
        sheetFreshness.byId[targetSheet.id],
        actorId,
      );
      const codesToPulse = Array.from(
        new Set([...(opts?.pulseCodes ?? []), ...unseenCodes]),
      );
      if (codesToPulse.length > 0) {
        triggerFramePulse(codesToPulse);
      }
    };

    const targetBefore = boardSheets.find(s => s.id === targetSheetId);

    if (isSameSheet) {
      setSheetPopoverOpen(false);
      setAllArtifactsOpen(false);
      commitSeenAndPulse(targetBefore);
      if (opts?.focusFrameCode) {
        const hit = activeBoard.frames.find(
          f =>
            f.code.toLowerCase() === opts.focusFrameCode!.toLowerCase() ||
            f.id === opts.focusFrameCode,
        );
        pendingFocusTargetRef.current = null;
        if (hit) {
          window.requestAnimationFrame(() => focusSingleFrameRef.current(hit.id, true));
        }
      }
      return true;
    }

    setSheetError('');
    if (canWrite && onUpdateSheet && !isOfflineSandboxHost()) {
      setSheetBusy(true);
      try {
        const updated = await onUpdateSheet(targetSheetId, { activate: true });
        if (!updated) {
          pendingFocusTargetRef.current = null;
          return false;
        }
        const targetMeta = ensureBoardSheets(updated).find(s => s.id === targetSheetId) ?? targetBefore;
        pendingFocusTargetRef.current = opts?.focusFrameCode
          ? { sheetId: targetSheetId, frameCode: opts.focusFrameCode }
          : null;
        setSheetPopoverOpen(false);
        setAllArtifactsOpen(false);
        commitSeenAndPulse(targetMeta);
        announce(`已切换至纸张「${targetMeta?.title ?? targetSheetId}」`);
        flashHud('纸张', `已切换至 ${targetMeta?.title ?? targetSheetId}`);
        return true;
      } catch (err) {
        pendingFocusTargetRef.current = null;
        setSheetError(err instanceof Error ? err.message : '切换纸张失败，请稍后重试');
        return false;
      } finally {
        setSheetBusy(false);
      }
    }

    if (onSelectSheetUrl && !isOfflineSandboxHost()) {
      pendingFocusTargetRef.current = opts?.focusFrameCode
        ? { sheetId: targetSheetId, frameCode: opts.focusFrameCode }
        : null;
      setSheetPopoverOpen(false);
      setAllArtifactsOpen(false);
      commitSeenAndPulse(targetBefore);
      onSelectSheetUrl(targetSheetId);
      announce(`已切换至纸张「${targetBefore?.title ?? targetSheetId}」`);
      return true;
    }

    const localSwitched = activateBoardSheet(activeBoard, targetSheetId);
    if (!localSwitched) {
      pendingFocusTargetRef.current = null;
      return false;
    }
    const targetMeta = ensureBoardSheets(localSwitched).find(s => s.id === targetSheetId) ?? targetBefore;
    pendingFocusTargetRef.current = opts?.focusFrameCode
      ? { sheetId: targetSheetId, frameCode: opts.focusFrameCode }
      : null;
    setSheetPopoverOpen(false);
    setAllArtifactsOpen(false);
    commitSeenAndPulse(targetMeta);
    rawOnUpdateBoard(localSwitched);
    announce(`已切换至纸张「${targetMeta?.title ?? targetSheetId}」`);
    return true;
  };

  const handlePresentFromOverview = async (
    sheetId: string,
    frameCode: string,
    scope: 'all' | 'sheet' = boardSheets.length > 1 ? 'all' : 'sheet',
  ) => {
    setSheetPopoverOpen(false);
    if (scope === 'all' && boardSheets.length > 1) {
      // 跨全部稿纸连播演示：无需先切写单纸状态，直接带 scope=all & fromOverview=true 进入全本演示，Esc 返回「全部稿件」
      onTogglePresent(true, frameCode, sheetId, { scope: 'all', fromOverview: true });
      return;
    }
    if (sheetId !== activeSheet?.id) {
      const usesReadOnlyUrlSwitch =
        !(canWrite && onUpdateSheet && !isOfflineSandboxHost()) &&
        Boolean(onSelectSheetUrl) &&
        !isOfflineSandboxHost();
      if (usesReadOnlyUrlSwitch) {
        const targetBefore = boardSheets.find(s => s.id === sheetId);
        if (targetBefore) {
          setSheetSeenState(prev => {
            const next = markSheetSeenInState(prev, targetBefore.id, targetBefore.updatedAt);
            writeBoardSheetSeenState(projectId, activeBoard.id, next, actorId);
            return next;
          });
          if (agentUpdateToast?.sheetId === targetBefore.id) {
            setAgentUpdateToast(null);
          }
        }
        onTogglePresent(true, frameCode, sheetId, { scope: 'sheet', fromOverview: true });
        return;
      }
      const switched = await handleActivateSheet(sheetId);
      if (!switched) return;
    }
    onTogglePresent(true, frameCode, sheetId, { scope: 'sheet', fromOverview: true });
  };

  const handleEnterPresentFromTopbar = () => {
    if (allArtifactsOpen) {
      const filteredStart = overviewPresentStartRef.current;
      if (filteredStart) {
        void handlePresentFromOverview(
          filteredStart.sheetId,
          filteredStart.frameCode,
          boardSheets.length > 1 ? 'all' : 'sheet',
        );
        return;
      }
      const firstSheet = boardSheets.find(s => s.frames.length > 0);
      if (firstSheet && firstSheet.frames[0]) {
        void handlePresentFromOverview(
          firstSheet.id,
          firstSheet.frames[0].code,
          boardSheets.length > 1 ? 'all' : 'sheet',
        );
        return;
      }
    }
    onTogglePresent(true, selectedFrame?.code, displayedSheetId);
  };

  const handleCreateSheet = async (fromSheetId?: string, explicitTitle?: string) => {
    if (!canWrite || sheetBusy) return;
    setSheetBusy(true);
    setSheetError('');
    const nextNum = boardSheets.length + 1;
    const rawInput = (explicitTitle ?? newSheetTitleDraft).trim();
    const cleanTitle = rawInput
      ? cleanBoardSheetTitle(rawInput, nextNum - 1)
      : fromSheetId
        ? `${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}（副本）`
        : defaultBoardSheetTitle(nextNum - 1);
    try {
      if (onCreateSheet && !isOfflineSandboxHost()) {
        const updated = await onCreateSheet(cleanTitle, fromSheetId);
        if (updated) {
          setNewSheetTitleDraft('');
          announce(`已在当前草稿新增纸张「${cleanTitle}」`);
          flashHud(`纸张 ${nextNum}`, cleanTitle);
          window.requestAnimationFrame(() => fitAllFrames(updated.frames, updated.notes));
        }
      } else {
        const now = new Date().toISOString();
        const sourceSheet = fromSheetId ? boardSheets.find(s => s.id === fromSheetId) : undefined;
        const nextSheetId = `sheet-${nextNum}-${Date.now().toString(36).slice(-3)}`;
        const clonedFrames = sourceSheet
          ? sourceSheet.frames.map(f => ({
              ...f,
              id: `${f.id}-${nextNum}`,
              votes: undefined,
              comments: undefined,
            }))
          : [];
        const newSheet: DesignBoardSheet = {
          id: nextSheetId,
          title: cleanTitle,
          order: boardSheets.length,
          createdAt: now,
          updatedAt: now,
          defaultLayout: sourceSheet?.defaultLayout ?? activeBoard.defaultLayout,
          deviceHint: summarizeBoardDeviceHint(clonedFrames),
          frames: clonedFrames,
          ...(sourceSheet?.notes?.length ? { notes: [...sourceSheet.notes] } : {}),
        };
        const switched = activateBoardSheet(
          {
            ...activeBoard,
            updatedAt: now,
            sheets: [...boardSheets, newSheet],
          },
          nextSheetId,
        );
        if (switched) rawOnUpdateBoard(switched);
        setNewSheetTitleDraft('');
        announce(`已在当前草稿新增纸张「${cleanTitle}」`);
        flashHud(`纸张 ${nextNum}`, cleanTitle);
      }
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : '新增纸张失败，请稍后重试');
    } finally {
      setSheetBusy(false);
    }
  };

  const handleRenameSheet = async (sheetId: string) => {
    const clean = renameSheetDraft.trim();
    if (!canWrite || !clean || sheetBusy) {
      setRenamingSheetId(null);
      return;
    }
    setSheetBusy(true);
    setSheetError('');
    try {
      if (onUpdateSheet && !isOfflineSandboxHost()) {
        const updated = await onUpdateSheet(sheetId, { title: clean });
        if (updated) {
          announce(`已将纸张重命名为「${clean}」`);
        }
      } else {
        const nextSheets = boardSheets.map(s => (s.id === sheetId ? { ...s, title: clean } : s));
        rawOnUpdateBoard({ ...activeBoard, sheets: nextSheets });
        announce(`已将纸张重命名为「${clean}」`);
      }
      setRenamingSheetId(null);
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : '重命名纸张失败，请稍后重试');
    } finally {
      setSheetBusy(false);
    }
  };

  const handleDeleteSheetById = async (sheetId: string) => {
    if (!canWrite || boardSheets.length <= 1 || sheetBusy) return;
    setSheetBusy(true);
    setSheetError('');
    try {
      if (onDeleteSheet && !isOfflineSandboxHost()) {
        const updated = await onDeleteSheet(sheetId);
        if (updated) {
          announce('已删除该纸张');
          window.requestAnimationFrame(() => fitAllFrames(updated.frames, updated.notes));
        }
      } else {
        const remaining = boardSheets.filter(s => s.id !== sheetId);
        const targetActive =
          activeBoard.activeSheetId === sheetId ? remaining[0]!.id : (activeBoard.activeSheetId ?? remaining[0]!.id);
        const switched = activateBoardSheet({ ...activeBoard, sheets: remaining }, targetActive);
        if (switched) rawOnUpdateBoard(switched);
        announce('已删除该纸张');
      }
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : '删除纸张失败，请稍后重试');
    } finally {
      setSheetBusy(false);
    }
  };

  const handleSaveDraftTitle = () => {
    const clean = draftTitleInput.trim();
    if (!canWrite || !clean || clean === activeBoard.title) return;
    onUpdateBoard(
      {
        ...activeBoard,
        title: clean,
        updatedAt: new Date().toISOString(),
      },
      { immediate: true },
    );
    announce(`已更新草稿标题为「${clean}」`);
    flashHud('已保存', clean);
  };

  const handleMergeOtherDraft = async () => {
    if (!canWrite || !mergeSourceBoardId || !onMergeDraft || sheetBusy) return;
    setSheetBusy(true);
    setSheetError('');
    try {
      const updated = await onMergeDraft(mergeSourceBoardId, mergeDeleteSource);
      if (updated) {
        const mergedId = mergeSourceBoardId;
        setMergeSourceBoardId('');
        setMergeDeleteSource(false);
        announce(
          mergeDeleteSource
            ? `已将草稿 ${mergedId} 的全部纸张并入当前草稿，并清理原重复草稿`
            : `已将草稿 ${mergedId} 并入当前草稿的新纸张`,
        );
        flashHud('已归并', `已并入 ${mergedId}`);
        window.requestAnimationFrame(() => fitAllFrames(updated.frames, updated.notes));
      }
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : '归并草稿失败，请稍后重试');
    } finally {
      setSheetBusy(false);
    }
  };

  const handleConfirmDeleteCurrentDraft = async () => {
    if (!canWrite || !onDeleteBoard || sheetBusy) return;
    setSheetBusy(true);
    setSheetError('');
    try {
      await onDeleteBoard(activeBoard.id);
    } catch (err) {
      setSheetError(err instanceof Error ? err.message : '删除草稿失败，请稍后重试');
    } finally {
      setSheetBusy(false);
    }
  };

  const rememberMapOrigin = (val: string) => {
    setMapOrigin(val);
    try {
      if (typeof window !== 'undefined' && window.localStorage && val.trim()) {
        window.localStorage.setItem(MAP_ORIGIN_STORAGE_KEY, val.trim());
      }
    } catch {
      /* ignore storage write error */
    }
  };

  const handleInspectMapShare = async () => {
    if (!onImportFromMap || !mapShareUrl.trim() || mapBusy) return;
    setMapBusy(true);
    setMapIssue('');
    try {
      const res = await onImportFromMap({
        action: 'inspect-share',
        shareUrl: mapShareUrl.trim(),
        ...(mapOrigin.trim() ? { mapOrigin: mapOrigin.trim() } : {}),
        ...(mapSharePassword.trim() ? { password: mapSharePassword.trim() } : {}),
      });
      const shareObj = (res?.share as Record<string, unknown> | undefined) ?? {};
      const sitesArr = Array.isArray(shareObj.sites)
        ? (shareObj.sites as Array<{ siteId: string; title: string; description?: string }>)
        : [];
      setMapSharePreview({
        title: typeof shareObj.title === 'string' ? shareObj.title : 'MAP 网页托管分享',
        shareType: typeof shareObj.shareType === 'string' ? shareObj.shareType : undefined,
        sites: sitesArr,
      });
    } catch (err) {
      setMapIssue(err instanceof Error ? err.message : '解析 MAP 分享链接失败，请检查链接或提取码');
    } finally {
      setMapBusy(false);
    }
  };

  const handleImportMapShare = async () => {
    if (!onImportFromMap || !mapShareUrl.trim() || mapBusy) return;
    setMapBusy(true);
    setMapIssue('');
    try {
      const res = await onImportFromMap({
        action: 'import-share',
        shareUrl: mapShareUrl.trim(),
        ...(mapOrigin.trim() ? { mapOrigin: mapOrigin.trim() } : {}),
        ...(mapSharePassword.trim() ? { password: mapSharePassword.trim() } : {}),
        boardId: activeBoard.id,
      });
      const updated = res?.board as DesignBoardEntry | undefined;
      const importedCount = Array.isArray(res?.frames) ? res.frames.length : 1;
      announce(`已从 MAP 网页托管导入 ${importedCount} 张画面到当前草稿`);
      flashHud('MAP 托管', `已导入 ${importedCount} 张网页画面`);
      onOpenPanel('');
      if (updated) {
        window.requestAnimationFrame(() => fitAllFrames(updated.frames, updated.notes));
      }
    } catch (err) {
      setMapIssue(err instanceof Error ? err.message : '从 MAP 分享链接导入失败，请检查地址与提取码');
    } finally {
      setMapBusy(false);
    }
  };

  const handleListMapPages = async () => {
    if (!onImportFromMap || !mapAccessKey.trim() || mapBusy) return;
    setMapBusy(true);
    setMapIssue('');
    try {
      const res = await onImportFromMap({
        action: 'list-pages',
        ...(mapOrigin.trim() ? { mapOrigin: mapOrigin.trim() } : {}),
        apiKey: mapAccessKey.trim(),
        ...(mapKeyword.trim() ? { keyword: mapKeyword.trim() } : {}),
      });
      const items = Array.isArray(res?.items) ? (res.items as MapHostedPageListItem[]) : [];
      setMapPages(items);
      setMapSelectedIds(items.slice(0, 1).map(item => item.siteId));
      if (!items.length) {
        setMapIssue('未查询到可导入的托管网页，请确认密钥归属人名下已有网页托管站点');
      }
    } catch (err) {
      setMapIssue(err instanceof Error ? err.message : '读取 MAP 网页托管列表失败，请核对地址与 sk-ak 密钥');
    } finally {
      setMapBusy(false);
    }
  };

  const handleImportSelectedMapPages = async () => {
    if (!onImportFromMap || !mapAccessKey.trim() || !mapSelectedIds.length || mapBusy) return;
    setMapBusy(true);
    setMapIssue('');
    try {
      const selectedPages = mapPages.filter(p => mapSelectedIds.includes(p.siteId));
      const titlesById = Object.fromEntries(selectedPages.map(p => [p.siteId, p.title]));
      const urlsById = Object.fromEntries(
        selectedPages.filter(p => typeof p.url === 'string' && p.url.trim()).map(p => [p.siteId, p.url!]),
      );
      const res = await onImportFromMap({
        action: 'import-pages',
        ...(mapOrigin.trim() ? { mapOrigin: mapOrigin.trim() } : {}),
        apiKey: mapAccessKey.trim(),
        siteIds: mapSelectedIds,
        titlesById,
        ...(Object.keys(urlsById).length ? { urlsById } : {}),
        boardId: activeBoard.id,
      });
      const updated = res?.board as DesignBoardEntry | undefined;
      const importedCount = Array.isArray(res?.frames) ? res.frames.length : mapSelectedIds.length;
      announce(`已从 MAP 网页托管批量导入 ${importedCount} 张画面`);
      flashHud('MAP 托管', `已导入 ${importedCount} 张托管网页`);
      onOpenPanel('');
      if (updated) {
        window.requestAnimationFrame(() => fitAllFrames(updated.frames, updated.notes));
      }
    } catch (err) {
      setMapIssue(err instanceof Error ? err.message : '导入选中的 MAP 托管网页失败，请稍后重试');
    } finally {
      setMapBusy(false);
    }
  };

  const availableSpecFrameworkIds = useMemo(() => {
    const ids = new Set<string>([
      ...frameworks.map(f => f.id),
      ...PRIMARY_SYSTEM_FRAMEWORK_IDS,
      'FW-FIELD-MOBILE',
    ]);
    return Array.from(ids);
  }, [frameworks]);
  const activeSpecProfile = useMemo(
    () => resolveFrameworkProfileById(specFrameworkId, frameworks),
    [specFrameworkId, frameworks],
  );
  const activeSpecTier = useMemo(
    () =>
      GOVERNANCE_TIERS.find(t => t.id === activeSpecProfile.defaultTier) ?? GOVERNANCE_TIERS[1],
    [activeSpecProfile.defaultTier],
  );

  const cycleInputMode = useCallback(() => {
    const order: DesignBoardInputMode[] = ['auto', 'trackpad', 'mouse'];
    const next = order[(order.indexOf(inputModeRef.current) + 1) % order.length];
    inputModeRef.current = next;
    wheelStreamRef.current = createBoardWheelStreamState();
    setInputMode(next);
    savePreferredBoardInputMode(next);
    if (next === 'trackpad') {
      flashHud('触控板模式', '双指任意方向滑动平移 · 双指捏合或 Cmd/Ctrl+滑动缩放');
      announce('已切换为触控板模式：双指滑动一律平移画布，双指捏合或 Cmd/Ctrl+滑动缩放');
    } else if (next === 'mouse') {
      flashHud('鼠标模式', '滚轮直接定点缩放 · 左键拖拽或 Shift+滚轮平移');
      announce('已切换为鼠标模式：滚轮直接缩放画布，按住拖拽或 Shift+滚轮平移');
    } else {
      flashHud('自动识别', '智能区分 Mac 触控板双指平移与滚轮鼠标缩放');
      announce('已切换为自动识别模式：Mac 触控板双指滑动平移、双指捏合缩放；滚轮鼠标直接缩放');
    }
  }, [announce, flashHud]);

  const renderRichSheetPopover = () => {
    if (!sheetPopoverOpen) return null;
    return (
      <AnchoredPopover
        open={sheetPopoverOpen}
        anchorRef={sheetPopoverRef}
        onDismiss={() => setSheetPopoverOpen(false)}
        widthRem={31.5}
        maxHeightRem={34}
        gap={7}
        role="region"
        className="db-sheet-popover"
        data-testid="board-sheet-popover"
        aria-label="稿纸切换与新旧状态管理"
      >
        <div className="db-sp-head">
          <span className="db-sp-summary">{`${boardSheets.length} 张稿纸 · 共 ${totalBoardFrameCount} 屏`}</span>
          <div className="db-sp-head-controls">
            <div className="db-sp-sort-seg" role="group" aria-label="稿纸列表排序">
              <button
                type="button"
                data-testid="sheet-popover-sort-recent"
                className={`db-sp-sort-btn${sheetPopoverSort === 'recent' ? ' db-sp-sort-btn--on' : ''}`}
                onClick={() => setSheetPopoverSort('recent')}
              >
                按最近更新
              </button>
              <button
                type="button"
                data-testid="sheet-popover-sort-order"
                className={`db-sp-sort-btn${sheetPopoverSort === 'order' ? ' db-sp-sort-btn--on' : ''}`}
                onClick={() => setSheetPopoverSort('order')}
              >
                按稿纸顺序
              </button>
            </div>
            {sheetFreshness.unseenOtherCount > 0 && (
              <button
                type="button"
                className="db-sp-mark-read"
                data-testid="sheet-popover-mark-all-read"
                onClick={handleMarkAllSheetsRead}
              >
                全部已读
              </button>
            )}
          </div>
        </div>

        <div className="db-sp-list" role="listbox" aria-label="本草稿全部稿纸">
          {orderedPopoverSheets.map(({ sheet, displayTitle, freshness }) => {
            const isCurrent = sheet.id === activeSheet?.id && !allArtifactsOpen;
            const isRenaming = renamingSheetId === sheet.id;
            const swatches = Array.from({ length: 4 }, (_, i) => {
              const f = sheet.frames[i];
              return f ? extractBoardFramePreviewMeta(f) : null;
            });
            return (
              <div
                key={sheet.id}
                role="option"
                tabIndex={isRenaming ? -1 : 0}
                aria-selected={isCurrent}
                data-testid={`sheet-popover-item-${sheet.id}`}
                data-unseen={freshness?.unseen ? 'true' : undefined}
                className={`db-sp-row${isCurrent ? ' db-sp-row--active' : ''}`}
                onClick={() => {
                  if (!isRenaming) void handleActivateSheet(sheet.id);
                }}
                onKeyDown={event => {
                  if (isRenaming || event.target !== event.currentTarget) return;
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    void handleActivateSheet(sheet.id);
                    return;
                  }
                  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault();
                    const listEl = event.currentTarget.closest('[role="listbox"]');
                    if (!listEl) return;
                    const options = Array.from(
                      listEl.querySelectorAll<HTMLElement>('[role="option"][tabindex="0"]'),
                    );
                    const idx = options.indexOf(event.currentTarget);
                    if (idx < 0 || options.length === 0) return;
                    const nextIdx =
                      event.key === 'ArrowDown'
                        ? (idx + 1) % options.length
                        : (idx - 1 + options.length) % options.length;
                    options[nextIdx]?.focus();
                  }
                }}
              >
                <span className="db-sp-dot-slot" aria-hidden="true">
                  {freshness?.unseen && <i className="db-dot-orange" />}
                </span>
                <span className="db-sp-thumb" aria-hidden="true">
                  {swatches.map((sw, swIdx) => (
                    <i
                      key={swIdx}
                      style={
                        sw
                          ? { background: sw.dark ? '#1f2430' : sw.accent, opacity: sw.dark ? 0.85 : 0.28 }
                          : undefined
                      }
                    />
                  ))}
                </span>
                <div className="db-sp-main">
                  {isRenaming ? (
                    <div
                      className="db-sp-rename-row"
                      onClick={event => event.stopPropagation()}
                      onKeyDown={event => {
                        if (event.key !== 'Escape') return;
                        event.preventDefault();
                        event.stopPropagation();
                        setRenamingSheetId(null);
                      }}
                    >
                      <input
                        type="text"
                        className="db-sp-rename-input"
                        data-testid={`sheet-popover-rename-input-${sheet.id}`}
                        value={renameSheetDraft}
                        autoFocus
                        onChange={event => setRenameSheetDraft(event.target.value)}
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            event.preventDefault();
                            event.stopPropagation();
                            void handleRenameSheet(sheet.id);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="db-sp-micro-btn"
                        disabled={sheetBusy}
                        onClick={() => void handleRenameSheet(sheet.id)}
                      >
                        <Check size={13} />
                      </button>
                    </div>
                  ) : (
                    <>
                      <div className="db-sp-name-line">
                        <span className="db-sp-name">{displayTitle}</span>
                        {freshness?.isNewest && <span className="db-pill-new">最新</span>}
                        {freshness?.unseen && freshness.byAgent && (
                          <span className="db-pill-agent">Agent 刚改</span>
                        )}
                        {sheet.winnerFrameId && <span className="db-pill-muted">已定版</span>}
                      </div>
                      <div
                        className={`db-sp-sub${freshness?.unseen ? ' db-sp-sub--fresh' : ''}`}
                      >
                        {sheet.lastChangeSummary || `${sheet.frames.length} 屏 · ${sheet.deviceHint}`}
                      </div>
                    </>
                  )}
                </div>
                <div className="db-sp-right">
                  <span
                    className={`db-sp-time${freshness?.freshLevel === 'hot' ? ' db-sp-time--fresh' : ''}`}
                  >
                    {freshness?.relativeTime ?? ''}
                  </span>
                  <span className="db-sp-count">{`${sheet.frames.length} 屏`}</span>
                </div>
                {canWrite && !isRenaming && (
                  <div
                    className="db-sp-row-actions"
                    onClick={event => event.stopPropagation()}
                  >
                    <button
                      type="button"
                      className="db-sp-micro-btn"
                      title="重命名此稿纸"
                      aria-label={`重命名 ${displayTitle}`}
                      onClick={() => {
                        setRenamingSheetId(sheet.id);
                        setRenameSheetDraft(displayTitle);
                      }}
                    >
                      <Edit3 size={13} />
                    </button>
                    <button
                      type="button"
                      className="db-sp-micro-btn"
                      title="复制一份新稿纸"
                      aria-label={`复制 ${displayTitle}`}
                      disabled={sheetBusy}
                      onClick={() => {
                        setSheetPopoverOpen(false);
                        void handleCreateSheet(sheet.id, `${displayTitle} 副本`);
                      }}
                    >
                      <Copy size={13} />
                    </button>
                    {boardSheets.length > 1 && (
                      <button
                        type="button"
                        className="db-sp-micro-btn db-sp-micro-btn--danger"
                        title="删除此稿纸"
                        aria-label={`删除 ${displayTitle}`}
                        disabled={sheetBusy}
                        onClick={() => void handleDeleteSheetById(sheet.id)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>

        <footer className="db-sp-foot">
          <div className="db-sp-foot-left">
            {canWrite && (
              <button
                type="button"
                className="db-sp-foot-btn"
                data-testid="board-quick-add-sheet-btn"
                disabled={sheetBusy}
                onClick={() => {
                  setSheetPopoverOpen(false);
                  void handleCreateSheet();
                }}
              >
                <Plus size={14} />
                <span>新建空白稿纸</span>
              </button>
            )}
            <button
              type="button"
              className="db-sp-foot-btn"
              data-testid="board-open-sheets-btn"
              onClick={() => {
                setSheetPopoverOpen(false);
                onOpenPanel('sheets');
              }}
            >
              <Layers size={14} />
              <span>管理与归并</span>
            </button>
          </div>
          <button
            type="button"
            className="db-sp-foot-btn db-sp-foot-btn--accent"
            data-testid="sheet-popover-open-all-btn"
            onClick={() => {
              setSheetPopoverOpen(false);
              setAllArtifactsOpen(true);
            }}
          >
            <span>{`全部稿件 ${totalBoardFrameCount}`}</span>
          </button>
        </footer>
      </AnchoredPopover>
    );
  };

  void onSelectBoard;

  const boardSectionNode = (
    <section
      ref={boardRootRef}
      className={`db-board-root flex-1${isFullscreen && !embedMode ? ' db-board-root--fullscreen' : ''}`}
      data-board-screen={`canvas-${activeBoard.id}`}
      data-fullscreen={isFullscreen || undefined}
      data-embed={embedMode || undefined}
      aria-label={`设计草稿 ${activeBoard.title}`}
    >
      <input
        ref={fileInputRef}
        type="file"
        accept=".html,.htm,.dc.html,.canvas,.json,.zip"
        multiple
        className="sr-only"
        aria-hidden="true"
        tabIndex={-1}
        onChange={handleFileInputChange}
      />

      {importIssue && (
        <div className="dw-message ep-error flex items-center justify-between gap-2" role="alert">
          <span>{importIssue}</span>
          <button type="button" className="ep-button shrink-0" onClick={() => setImportIssue('')}>关闭</button>
        </div>
      )}

      {/* Mobile-only compact header (< 768px) */}
      {isMobile && embedMode && (
        <header className="db-mobile-flow-bar db-mobile-flow-bar--embed" data-testid="board-mobile-topbar">
          <div className="db-mobile-flow-row db-mobile-flow-row--primary">
            <span className="db-topbar-tag" data-testid="board-embed-badge">免登录只读分享</span>
            <strong className="db-mobile-embed-title truncate">{activeBoard.id} · {activeBoard.title}</strong>
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline db-mobile-fill-ctrl"
              data-testid="embed-open-present-btn"
              onClick={() => onTogglePresent(true, selectedFrame?.code)}
            >
              <Play size={15} />
              <span>演示</span>
            </button>
          </div>
          {boardSheets.length > 1 && (
            <div className="db-mobile-flow-row db-mobile-flow-row--secondary">
              <span
                className="db-board-select-wrap db-sheet-select-wrap db-mobile-select-fill"
                title={`切换页面（当前：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}，共 ${boardSheets.length} 页）`}
              >
                <span className="db-board-select-display" aria-hidden="true">
                  <Layers size={14} className="shrink-0" />
                  <span className="db-board-select-title">
                    {cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}
                  </span>
                  <small className="db-sheet-index-hint">{activeSheetIndex + 1}/{boardSheets.length}</small>
                  <ChevronDown size={13} className="db-board-select-arrow" />
                </span>
                <select
                  aria-label="切换纸张"
                  data-testid="embed-sheet-switcher"
                  className="db-board-select"
                  value={activeSheet?.id ?? ''}
                  onChange={event => void handleActivateSheet(event.target.value)}
                >
                  {boardSheets.map((sheet, idx) => (
                    <option key={sheet.id} value={sheet.id}>
                      {cleanBoardSheetTitle(sheet.title, idx)}（{idx + 1}/{boardSheets.length} · {sheet.frames.length} 屏）
                    </option>
                  ))}
                </select>
              </span>
            </div>
          )}
        </header>
      )}
      {isMobile && !embedMode && (
        <>
          <header className="db-mobile-flow-bar db-mobile-flow-bar--v2" data-testid="board-mobile-topbar">
            <div className="db-mobile-flow-row db-mobile-flow-row--primary">
              {onBackToLibrary && (
                <button
                  type="button"
                  className="db-m-btn db-m-btn--icon db-m-btn--ghost"
                  data-testid="board-back-library-btn"
                  aria-label="返回《设计》主页"
                  onClick={onBackToLibrary}
                >
                  <ChevronLeft size={18} />
                </button>
              )}
              <div
                className="db-static-draft-title db-static-draft-title--mobile"
                data-testid="board-static-title"
                title={`${activeBoard.id} · ${activeBoard.title}`}
              >
                <span className="db-static-draft-name">{activeBoard.title}</span>
              </div>
              {activeSheetComparePairs.length > 0 && (
                <button
                  type="button"
                  className="db-m-btn db-m-btn--curtain"
                  data-testid="board-curtain-compare-btn"
                  title={`卷帘对比（${activeSheetComparePairs.length} 组新旧对照）`}
                  onClick={() => openCurtainCompare()}
                >
                  <Columns2 size={14} />
                  <span>对比</span>
                </button>
              )}
              <button
                type="button"
                className="db-m-btn db-m-btn--primary"
                data-testid="board-open-present-btn"
                onClick={handleEnterPresentFromTopbar}
              >
                <Play size={14} />
                <span>{allArtifactsOpen && boardSheets.length > 1 ? '演示全部' : '演示'}</span>
              </button>
              <button
                type="button"
                className="db-m-btn db-m-btn--icon"
                data-testid="board-mobile-more-btn"
                aria-label="更多草稿工具"
                aria-expanded={mobileMoreSheetOpen}
                onClick={() => setMobileMoreSheetOpen(true)}
              >
                <MoreHorizontal size={17} />
              </button>
            </div>

            <div className="db-mobile-flow-row db-mobile-flow-row--secondary">
              <div className="db-sheet-popover-anchor db-sheet-popover-anchor--mobile" ref={isMobile ? sheetPopoverRef : undefined}>
                <button
                  type="button"
                  className="db-sheet-trigger db-m-sheet-trigger"
                  data-testid="board-sheet-switcher"
                  aria-expanded={allArtifactsOpen ? undefined : sheetPopoverOpen}
                  aria-haspopup={allArtifactsOpen ? undefined : 'listbox'}
                  onClick={() => {
                    if (allArtifactsOpen) {
                      setAllArtifactsOpen(false);
                      setSheetPopoverOpen(false);
                      return;
                    }
                    setSheetPopoverOpen(v => !v);
                  }}
                  title={
                    allArtifactsOpen
                      ? `返回当前稿纸画布：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}`
                      : `切换或管理稿纸（当前：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}，共 ${boardSheets.length} 页）`
                  }
                >
                  <Layers size={14} className="shrink-0" />
                  <span className="db-sheet-trigger-title">
                    {allArtifactsOpen
                      ? '返回当前稿纸'
                      : cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}
                  </span>
                  <small className="db-sheet-index-hint">{`${activeSheetIndex + 1}/${boardSheets.length}`}</small>
                  {sheetFreshness.unseenOtherCount > 0 && (
                    <span
                      className="db-sheet-unread-dot-only"
                      data-testid="board-sheet-unread-badge"
                      title={`${sheetFreshness.unseenOtherCount} 页有新更新`}
                    >
                      <i className="db-dot-orange" />
                    </span>
                  )}
                  {!allArtifactsOpen && <ChevronDown size={13} className="db-board-select-arrow" />}
                </button>
                {!allArtifactsOpen && renderRichSheetPopover()}
              </div>

              <button
                type="button"
                className={`db-m-btn${allArtifactsOpen ? ' db-m-btn--active' : ''}`}
                data-testid="board-all-artifacts-btn"
                aria-pressed={allArtifactsOpen}
                onClick={() => {
                  setSheetPopoverOpen(false);
                  setAllArtifactsOpen(v => !v);
                }}
              >
                <LayoutGrid size={14} />
                <span>{`全部 ${totalBoardFrameCount}`}</span>
              </button>
            </div>
          </header>

          {mobileMoreSheetOpen && (
            <div
              className="db-mobile-sheet-backdrop"
              data-testid="board-mobile-more-sheet"
              role="dialog"
              aria-modal="true"
              aria-label="草稿工具与分享"
              onClick={() => setMobileMoreSheetOpen(false)}
            >
              <div className="db-mobile-bottom-sheet" onClick={e => e.stopPropagation()}>
                <span className="db-mobile-sheet-grab" aria-hidden="true" />
                <div className="db-mobile-sheet-head">
                  <strong>草稿工具与分享</strong>
                  <button
                    type="button"
                    className="db-m-btn db-m-btn--icon db-m-btn--ghost"
                    aria-label="关闭"
                    onClick={() => setMobileMoreSheetOpen(false)}
                  >
                    <X size={16} />
                  </button>
                </div>
                <div className="db-mobile-sheet-list">
                  {canWrite && (
                    <button
                      type="button"
                      className="db-present-sheet-option"
                      data-testid="board-import-html-btn"
                      onClick={() => {
                        setMobileMoreSheetOpen(false);
                        handleImportClick();
                      }}
                    >
                      <span className="db-mobile-sheet-item-lead">
                        <Upload size={15} />
                        <span>导入 HTML / 网页托管</span>
                      </span>
                      <small className="db-sheet-index-hint">新增画框</small>
                    </button>
                  )}
                  {!canWrite && onForkBoard && (
                    <button
                      type="button"
                      className="db-present-sheet-option"
                      data-testid="board-fork-personal-btn"
                      onClick={() => {
                        setMobileMoreSheetOpen(false);
                        void onForkBoard(activeBoard);
                      }}
                    >
                      <span className="db-mobile-sheet-item-lead">
                        <Copy size={15} />
                        <span>复制到我的个人空间</span>
                      </span>
                      <small className="db-sheet-index-hint">副本</small>
                    </button>
                  )}
                  <button
                    type="button"
                    className="db-present-sheet-option"
                    data-testid="board-open-spec-btn"
                    onClick={() => {
                      setMobileMoreSheetOpen(false);
                      onOpenPanel('spec');
                    }}
                  >
                    <span className="db-mobile-sheet-item-lead">
                      <BookOpen size={15} />
                      <span>迷你设计规范</span>
                    </span>
                    <small className="db-sheet-index-hint">色彩与字阶</small>
                  </button>
                  <button
                    type="button"
                    className="db-present-sheet-option"
                    data-testid="board-open-share-btn"
                    onClick={() => {
                      setMobileMoreSheetOpen(false);
                      onOpenPanel('share');
                    }}
                  >
                    <span className="db-mobile-sheet-item-lead">
                      <Share2 size={15} />
                      <span>深链与免登录分享</span>
                    </span>
                    <small className="db-sheet-index-hint">复制链接</small>
                  </button>
                  <button
                    type="button"
                    className="db-present-sheet-option"
                    data-testid="board-open-export-btn"
                    onClick={() => {
                      setMobileMoreSheetOpen(false);
                      onOpenPanel('export');
                    }}
                  >
                    <span className="db-mobile-sheet-item-lead">
                      <Download size={15} />
                      <span>导出 .dc.html / PNG / PDF</span>
                    </span>
                    <small className="db-sheet-index-hint">打包交付</small>
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Desktop Unified Non-Occluding Single Minimalist Studio Topbar */}
      {!isMobile && embedMode && (
        <header className="db-canvas-topbar db-canvas-topbar--studio" data-testid="board-embed-topbar">
          <div className="db-canvas-topbar-group" role="region" aria-label="免登录只读嵌入信息">
            <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
            <span className="db-topbar-tag" data-testid="board-embed-badge">免登录只读分享</span>
            <strong className="truncate">{activeBoard.id} · {activeBoard.title}</strong>
            {boardSheets.length > 1 && (
              <span className="db-board-select-wrap db-sheet-select-wrap" title={`当前页面：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}（${activeSheetIndex + 1}/${boardSheets.length}）`}>
                <span className="db-board-select-display" aria-hidden="true">
                  <Layers size={14} className="shrink-0" />
                  <span className="db-board-select-title">
                    {cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}
                  </span>
                  <small className="db-sheet-index-hint">{activeSheetIndex + 1}/{boardSheets.length}</small>
                  <ChevronDown size={13} className="db-board-select-arrow" />
                </span>
                <select
                  aria-label="切换纸张"
                  data-testid="embed-sheet-switcher"
                  className="db-board-select"
                  value={activeSheet?.id ?? ''}
                  onChange={event => void handleActivateSheet(event.target.value)}
                >
                  {boardSheets.map((sheet, idx) => (
                    <option key={sheet.id} value={sheet.id}>
                      {cleanBoardSheetTitle(sheet.title, idx)}（{idx + 1}/{boardSheets.length} · {sheet.frames.length} 屏）
                    </option>
                  ))}
                </select>
              </span>
            )}
          </div>
          <div className="db-canvas-topbar-group" role="toolbar" aria-label="只读嵌入操作">
            {activeSheetComparePairs.length > 0 && (
              <button
                type="button"
                className="db-dock-btn db-dock-btn--outline"
                data-testid="board-curtain-compare-btn"
                onClick={() => openCurtainCompare()}
              >
                <Columns2 size={15} />
                卷帘对比
              </button>
            )}
            <button
              type="button"
              className="db-dock-btn db-dock-btn--outline"
              data-testid="embed-open-present-btn"
              onClick={() => onTogglePresent(true, selectedFrame?.code)}
            >
              <Play size={17} />
              全屏演示
            </button>
          </div>
        </header>
      )}

      {!isMobile && !embedMode && (
        <header className="db-canvas-topbar db-canvas-topbar--studio" data-testid="board-canvas-topbar">
          <div className="db-canvas-topbar-group db-canvas-topbar-group--lead" role="navigation" aria-label="草稿与纸张导航">
            <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
            {onBackToLibrary && (
              <button
                type="button"
                className="db-u-btn db-topbar-back-v2"
                data-testid="board-back-library-btn"
                onClick={onBackToLibrary}
                title="返回《设计》主页（亦支持鼠标侧键返回）"
              >
                <ChevronLeft size={16} />
                <span className="db-topbar-back-label">返回</span>
              </button>
            )}

            {inlineTitleEditing && canWrite ? (
              <input
                type="text"
                className="db-static-title-input"
                data-testid="board-static-title-input"
                value={inlineTitleDraft}
                autoFocus
                maxLength={180}
                onChange={event => setInlineTitleDraft(event.target.value)}
                onCompositionStart={() => {
                  inlineTitleComposingRef.current = true;
                }}
                onCompositionEnd={() => {
                  inlineTitleComposingRef.current = false;
                }}
                onBlur={commitInlineDraftTitle}
                onKeyDown={event => {
                  if (inlineTitleComposingRef.current) return;
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    commitInlineDraftTitle();
                  }
                  if (event.key === 'Escape') {
                    event.preventDefault();
                    inlineTitleHandledRef.current = true;
                    setInlineTitleDraft(activeBoard.title);
                    setInlineTitleEditing(false);
                  }
                }}
              />
            ) : (
              <div
                className="db-static-draft-title"
                data-testid="board-static-title"
                title={
                  canWrite
                    ? `${activeBoard.title}（${activeBoard.id} · 双击原地改名）`
                    : `${activeBoard.title}（${activeBoard.id}）`
                }
                onDoubleClick={() => {
                  if (!canWrite) return;
                  inlineTitleHandledRef.current = false;
                  setInlineTitleDraft(activeBoard.title);
                  setInlineTitleEditing(true);
                }}
              >
                <span className="db-static-draft-name">{activeBoard.title}</span>
                <code className="db-static-draft-id">{activeBoard.id}</code>
              </div>
            )}

            <div className="db-topbar-nav-seg" role="group" aria-label="稿纸与全部稿件视图">
              <div className="db-sheet-popover-anchor" ref={!isMobile ? sheetPopoverRef : undefined}>
                <button
                  type="button"
                  className={`db-topbar-nav-item db-sheet-trigger-v2${!allArtifactsOpen ? ' db-topbar-nav-item--on' : ''}`}
                  data-testid="board-sheet-switcher"
                  aria-expanded={allArtifactsOpen ? undefined : sheetPopoverOpen}
                  aria-haspopup={allArtifactsOpen ? undefined : 'listbox'}
                  onClick={() => {
                    if (allArtifactsOpen) {
                      setAllArtifactsOpen(false);
                      setSheetPopoverOpen(false);
                      return;
                    }
                    setSheetPopoverOpen(v => !v);
                  }}
                  title={
                    allArtifactsOpen
                      ? `返回当前稿纸画布：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}`
                      : `切换稿纸、查看新旧与 Agent 改动或管理纸张（当前：${cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}，共 ${boardSheets.length} 页）`
                  }
                >
                  <Layers size={14} className="shrink-0" />
                  <span className="db-sheet-trigger-title">
                    {allArtifactsOpen
                      ? '返回当前稿纸'
                      : cleanBoardSheetTitle(activeSheet?.title, activeSheetIndex)}
                  </span>
                  <small className="db-sheet-index-hint">{`${activeSheetIndex + 1}/${boardSheets.length}`}</small>
                  {sheetFreshness.unseenOtherCount > 0 && (
                    <span
                      className="db-sheet-unread-pill"
                      data-testid="board-sheet-unread-badge"
                    >
                      <i className="db-dot-orange" aria-hidden="true" />
                      <span>{`${sheetFreshness.unseenOtherCount} 页有更新`}</span>
                    </span>
                  )}
                  {!allArtifactsOpen && <ChevronDown size={13} className="db-board-select-arrow" />}
                </button>
                {!allArtifactsOpen && renderRichSheetPopover()}
              </div>

              <button
                type="button"
                className={`db-topbar-nav-item db-all-trigger-btn${allArtifactsOpen ? ' db-topbar-nav-item--on' : ''}`}
                data-testid="board-all-artifacts-btn"
                aria-pressed={allArtifactsOpen}
                onClick={() => {
                  setSheetPopoverOpen(false);
                  setAllArtifactsOpen(v => !v);
                }}
                title="查看本草稿全部稿件（覆盖全部稿纸画面、便签评审与关联正式稿）"
              >
                <LayoutGrid size={14} />
                <span>全部</span>
                <small className="db-sheet-index-hint">{totalBoardFrameCount}</small>
              </button>
            </div>
          </div>

          <div className="db-canvas-topbar-group db-canvas-topbar-group--actions" role="toolbar" aria-label="草稿操作">
            {saveStatus !== 'idle' && (
              <span
                className="db-save-status-pill"
                data-status={saveStatus}
                data-testid="board-save-status"
                aria-live="polite"
              >
                {saveStatus === 'saving'
                  ? '保存中…'
                  : saveStatus === 'error'
                    ? '保存重试中'
                    : '已保存'}
              </span>
            )}

            {!canWrite && onForkBoard && (
              <button
                type="button"
                className="db-u-btn db-u-btn--soft db-topbar-wide-only"
                data-testid="board-fork-personal-btn"
                onClick={() => void onForkBoard(activeBoard)}
                title="复制一份到我的个人空间（免申请权限）"
              >
                <Copy size={15} />
                <span>复制副本</span>
              </button>
            )}

            {canWrite && (
              <button
                type="button"
                className="db-u-btn db-u-btn--icon db-topbar-wide-only"
                data-testid="board-import-html-btn"
                aria-label="导入 HTML / ZIP"
                onClick={handleImportClick}
                title="导入本地 HTML / .dc.html / .zip 或从 MAP 网页托管导入"
              >
                <Upload size={16} />
              </button>
            )}

            <button
              type="button"
              className="db-u-btn db-u-btn--icon db-topbar-wide-only"
              data-testid="board-open-spec-btn"
              aria-label="迷你设计规范"
              title="查看项目迷你设计规范（色彩体系、字阶、约束等级与一键提示词）"
              onClick={() => onOpenPanel('spec')}
            >
              <BookOpen size={16} />
            </button>

            <button
              type="button"
              className="db-u-btn db-u-btn--icon db-topbar-wide-only"
              data-testid="board-open-share-btn"
              aria-label="深链与免登录分享"
              title="帧级深链与免登录只读签名分享"
              onClick={() => onOpenPanel('share')}
            >
              <Share2 size={16} />
            </button>

            {activeSheetComparePairs.length > 0 && !allArtifactsOpen && (
              <button
                type="button"
                className="db-u-btn db-u-btn--curtain"
                data-testid="board-curtain-compare-btn"
                title={`一键开启卷帘滑动针对比（当前纸张含 ${activeSheetComparePairs.length} 组新旧对照）`}
                onClick={() => openCurtainCompare()}
              >
                <Columns2 size={14} />
                <span>卷帘对比</span>
                <small className="db-curtain-btn-count">{activeSheetComparePairs.length}</small>
              </button>
            )}

            <details ref={moreToolsRef} className="db-topbar-more-menu">
              <summary
                className="db-u-btn db-u-btn--icon db-u-btn--soft"
                data-testid="board-more-tools-trigger"
                aria-label="更多草稿工具"
                title="导出 / 导入 / 迷你设计规范 / 深链与只读分享"
              >
                <MoreHorizontal size={16} />
              </summary>
              <div className="db-topbar-more-popover" data-testid="board-more-tools-popover">
                <button
                  type="button"
                  className="db-zoom-pop-item"
                  data-testid="board-open-export-btn"
                  title="导出 .dc.html / .zip / 2x PNG / PDF 与 MCP 交接 (Ctrl+Shift+E)"
                  onClick={event => {
                    const det = event.currentTarget.closest('details');
                    if (det) det.open = false;
                    onOpenPanel('export');
                  }}
                >
                  <span className="db-mobile-sheet-item-lead"><Download size={14} /><span>导出 HTML / ZIP / 图片</span></span>
                  <small className="db-sheet-index-hint">Ctrl+Shift+E</small>
                </button>
                {canWrite && (
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      handleImportClick();
                    }}
                  >
                    <span className="db-mobile-sheet-item-lead"><Upload size={14} /><span>导入 HTML / 网页托管</span></span>
                  </button>
                )}
                {!canWrite && onForkBoard && (
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      void onForkBoard(activeBoard);
                    }}
                  >
                    <span className="db-mobile-sheet-item-lead"><Copy size={14} /><span>复制副本</span></span>
                  </button>
                )}
                <button
                  type="button"
                  className="db-zoom-pop-item"
                  onClick={event => {
                    const det = event.currentTarget.closest('details');
                    if (det) det.open = false;
                    onOpenPanel('spec');
                  }}
                >
                  <span className="db-mobile-sheet-item-lead"><BookOpen size={14} /><span>迷你设计规范</span></span>
                </button>
                <button
                  type="button"
                  className="db-zoom-pop-item"
                  onClick={event => {
                    const det = event.currentTarget.closest('details');
                    if (det) det.open = false;
                    onOpenPanel('share');
                  }}
                >
                  <span className="db-mobile-sheet-item-lead"><Share2 size={14} /><span>深链与只读分享</span></span>
                </button>
              </div>
            </details>

            <button
              type="button"
              className="db-u-btn db-u-btn--primary"
              data-testid="board-open-present-btn"
              title={
                allArtifactsOpen && boardSheets.length > 1
                  ? `跨全部 ${boardSheets.length} 张纸连续演示共 ${totalBoardFrameCount} 屏 (Alt+P)`
                  : '全屏逐帧默认可交互演示 (Alt+P)'
              }
              onClick={handleEnterPresentFromTopbar}
            >
              <Play size={14} />
              <span>
                {allArtifactsOpen && boardSheets.length > 1
                  ? `演示全部 ${totalBoardFrameCount} 屏`
                  : '演示'}
              </span>
            </button>
          </div>
        </header>
      )}

      {/* All-Artifacts Draft Overview (all sheets, notes, decisions, linked formal designs & shares) */}
      {!embedMode && allArtifactsOpen && (
        <BoardAllArtifactsView
          board={activeBoard}
          sheets={boardSheets}
          activeSheetId={activeSheet?.id ?? ''}
          currentActorId={actorId}
          freshnessById={sheetFreshness.byId}
          linkedDesigns={linkedDesigns}
          linkedRequirement={linkedRequirement}
          onOpenSheet={(sheetId, focusCode) =>
            void handleActivateSheet(sheetId, focusCode ? { focusFrameCode: focusCode } : undefined)
          }
          onPresentFrame={(sheetId, frameCode, scope) =>
            void handlePresentFromOverview(sheetId, frameCode, scope)
          }
          onOpenDesign={onOpenDesign}
          onOpenBrief={onOpenBrief}
          onOpenSharePanel={() => onOpenPanel('share')}
          onCloseOverview={() => setAllArtifactsOpen(false)}
          onStartTargetChange={target => {
            overviewPresentStartRef.current = target;
          }}
        />
      )}

      {/* Borderless 2D Pannable Studio Canvas (kept mounted via hidden when viewing All-Artifacts Overview so iframe state survives) */}
      <div
        ref={stageRef}
        className="db-canvas-stage"
        hidden={allArtifactsOpen}
        data-pannable={isMobile ? undefined : 'true'}
        data-hand={toolMode === 'hand' || spaceHeld || undefined}
        data-panning={panning || undefined}
        data-dragging={draggingFrame || undefined}
        data-drop-active={dropActive || undefined}
        data-notes-hidden={!isMobile && !notesVisible ? 'true' : undefined}
        onDragOver={handleCanvasDragOver}
        onDragLeave={handleCanvasDragLeave}
        onDrop={handleCanvasDrop}
      >
        {!isMobile && (
          <div
            ref={gridLayerRef}
            className="db-canvas-grid-layer"
            aria-hidden="true"
            style={{
              opacity: gridInitOpacity,
              backgroundSize: `${gridStep}px ${gridStep}px`,
              backgroundPosition: `${gridModX.toFixed(2)}px ${gridModY.toFixed(2)}px`,
            }}
          />
        )}

        {!isMobile && activeInteractiveFrame && !activeTweakFrame && (
          <div className="db-interact-banner" role="status" data-testid="board-interact-banner">
            <span>
              {`正在「${activeInteractiveFrame.code}」内交互 · 点空白处或按 Esc 返回画布`}
            </span>
            <button
              type="button"
              data-testid="banner-toggle-tweak-btn"
              onClick={() => toggleFrameTweakMode(activeInteractiveFrame.id)}
            >
              元素微调
            </button>
            <button type="button" onClick={exitInteractiveAndTweak}>
              退出交互 (Esc)
            </button>
          </div>
        )}

        {!isMobile && activeTweakFrame && (
          <aside
            className="db-tweak-capsule"
            data-testid="board-tweak-capsule"
            aria-label="元素视觉微调与智能体补丁"
          >
            <div className="db-tweak-head">
              <span className="db-tweak-title">
                <span className="db-tweak-dot" aria-hidden="true" />
                <span>{activeTweakFrame.code} · 元素微调</span>
              </span>
              <button
                type="button"
                className="db-tweak-btn"
                data-testid="tweak-close-btn"
                onClick={exitInteractiveAndTweak}
              >
                完成 Esc
              </button>
            </div>

            {!pickedElement ? (
              <div className="db-tweak-hint" data-testid="tweak-empty-hint">
                移动鼠标悬停画面，单击任意文字、按钮或卡片即可实时微调；双击元素直达 200% 精修视角。
              </div>
            ) : (
              <div className="db-tweak-body" data-testid="tweak-controls-body">
                <div className="db-tweak-target">
                  <div className="db-tweak-target-info">
                    <code className="db-tweak-sel" data-testid="tweak-picked-selector">
                      {pickedElement.selector}
                    </code>
                    <span className="db-tweak-txt">
                      {pickedElement.textLabel
                        ? `“${pickedElement.textLabel}”`
                        : `标签 <${pickedElement.tag}>`}
                    </span>
                  </div>
                  <button
                    type="button"
                    className="db-tweak-btn"
                    data-testid="tweak-drill-200-btn"
                    data-on={isDrilledIn ? 'true' : undefined}
                    onClick={() => {
                      if (isDrilledIn && preDrillCamRef.current) {
                        const prev = preDrillCamRef.current;
                        preDrillCamRef.current = null;
                        animateCameraTo(prev.x, prev.y, prev.zoom);
                        flashHud(`${Math.round(prev.zoom * 100)}%`, '已还原微调前画布视角');
                      } else {
                        postFrameBridgeCmd(activeTweakFrame.id, {
                          cmd: 'measure-picked',
                          elId: pickedElement.elId,
                        });
                        drillToPickedElement(activeTweakFrame.id, pickedElement);
                      }
                    }}
                  >
                    {isDrilledIn ? '还原视角' : '钻入 200%'}
                  </button>
                </div>

                <div className="db-tweak-row">
                  <span className="db-tweak-lbl">字号</span>
                  <div className="db-tweak-ctrls">
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('fontSize', { delta: -1 })}
                    >
                      -
                    </button>
                    <span className="db-tweak-val">{`${pickedElement.current.fontSize}px`}</span>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('fontSize', { delta: 1 })}
                    >
                      +
                    </button>
                  </div>
                </div>

                <div className="db-tweak-row">
                  <span className="db-tweak-lbl">字重</span>
                  <div className="db-tweak-ctrls">
                    {[400, 500, 600, 700].map(w => (
                      <button
                        key={w}
                        type="button"
                        className="db-tweak-btn"
                        data-on={pickedElement.current.fontWeight === w ? 'true' : undefined}
                        onClick={() => applySelectedElementTweak('fontWeight', { value: w })}
                      >
                        {w}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="db-tweak-row">
                  <span className="db-tweak-lbl">圆角</span>
                  <div className="db-tweak-ctrls">
                    {(
                      [
                        [0, '0'],
                        [8, '8'],
                        [14, '14'],
                        [999, '胶囊'],
                      ] as const
                    ).map(([radVal, radLbl]) => {
                      const matched =
                        radVal === 999
                          ? pickedElement.current.borderRadius >= 100
                          : pickedElement.current.borderRadius === radVal;
                      return (
                        <button
                          key={radVal}
                          type="button"
                          className="db-tweak-btn"
                          data-on={matched ? 'true' : undefined}
                          onClick={() =>
                            applySelectedElementTweak('borderRadius', { value: radVal })
                          }
                        >
                          {radLbl}
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="db-tweak-row">
                  <span className="db-tweak-lbl">内距</span>
                  <div className="db-tweak-ctrls">
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('padX', { delta: -2 })}
                    >
                      横-
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('padX', { delta: 2 })}
                    >
                      横+
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('padY', { delta: -2 })}
                    >
                      纵-
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('padY', { delta: 2 })}
                    >
                      纵+
                    </button>
                  </div>
                </div>

                <div className="db-tweak-row">
                  <span className="db-tweak-lbl">位移</span>
                  <div className="db-tweak-ctrls">
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('offsetX', { delta: -2 })}
                    >
                      左
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('offsetY', { delta: -2 })}
                    >
                      上
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('offsetY', { delta: 2 })}
                    >
                      下
                    </button>
                    <button
                      type="button"
                      className="db-tweak-btn"
                      onClick={() => applySelectedElementTweak('offsetX', { delta: 2 })}
                    >
                      右
                    </button>
                    <span className="db-tweak-val">
                      {`${pickedElement.current.offsetX},${pickedElement.current.offsetY}`}
                    </span>
                  </div>
                </div>
              </div>
            )}

            <input
              type="text"
              className="db-tweak-input"
              data-testid="tweak-intent-input"
              placeholder="补充一句设计意图（可选）"
              value={activeTweakIntent}
              onChange={e => {
                const val = e.target.value;
                setTweakIntentsByFrame(prev => ({
                  ...prev,
                  [activeTweakFrame.id]: val,
                }));
              }}
            />

            <div className="db-tweak-foot">
              <button
                type="button"
                className="db-tweak-btn"
                data-testid="tweak-reset-btn"
                onClick={() => {
                  postFrameBridgeCmd(activeTweakFrame.id, {
                    cmd: 'reset-tweaks',
                    scope: pickedElement ? 'element' : 'all',
                    elId: pickedElement?.elId,
                  });
                  flashHud('重置', pickedElement ? '已还原当前元素原始样式' : '已还原全部微调');
                }}
              >
                重置
              </button>
              <button
                type="button"
                className="db-tweak-btn"
                data-testid="tweak-copy-patch-btn"
                onClick={() => void handleExportVisualTweakPatch(false)}
              >
                复制补丁
              </button>
              {!embedMode && canWrite && (
                <button
                  type="button"
                  className="db-tweak-primary"
                  data-testid="tweak-save-comment-patch-btn"
                  data-has={activeTweakList.length > 0 || Boolean(activeTweakIntent.trim()) ? 'true' : undefined}
                  onClick={() => void handleExportVisualTweakPatch(true)}
                >
                  {activeTweakList.length > 0
                    ? `写入批注 (${activeTweakList.length})`
                    : '写入批注'}
                </button>
              )}
            </div>
          </aside>
        )}

        {!isMobile && hudToast && (
          <div className="db-hud-pill" role="status" data-testid="board-hud-pill">
            {hudToast.kbd && <kbd className="db-hud-kbd">{hudToast.kbd}</kbd>}
            <span>{hudToast.msg}</span>
          </div>
        )}

        {marquee && (marquee.w > 3 || marquee.h > 3) && (
          <div
            className="db-marquee-rect"
            data-testid="board-marquee-rect"
            style={{
              left: `${marquee.x}px`,
              top: `${marquee.y}px`,
              width: `${marquee.w}px`,
              height: `${marquee.h}px`,
            }}
          />
        )}

        {/* 2D Transformed World: SVG Flow Edges + Collapsible Notes + Sandboxed HTML Artboards */}
        <div
          ref={worldRef}
          className="db-canvas-world"
          style={{
            transform: `translate(${liveCam.x.toFixed(2)}px, ${liveCam.y.toFixed(2)}px) scale(${liveCam.zoom})`,
            ['--inv-z' as string]: String(initialInvZ),
          }}
        >
          {snapY !== null && <div className="db-snap-line" style={{ top: `${snapY}px` }} />}

          {/* JSON Canvas 1.0 SVG Flow Arrow Edges (non-adjacent edges curve smoothly below artboards) */}
          {!isMobile && (activeBoard.edges?.length ?? 0) > 0 && (
            <svg className="db-edges-svg" aria-hidden="true">
              <defs>
                <marker
                  id="db-edge-arrow"
                  viewBox="0 0 10 10"
                  refX="8"
                  refY="5"
                  markerWidth="6"
                  markerHeight="6"
                  orient="auto-start-reverse"
                >
                  <path d="M 0 1 L 10 5 L 0 9 z" fill="var(--db-sub)" />
                </marker>
              </defs>
              {(activeBoard.edges ?? []).map((edge, edgeIdx) => {
                const fromF = frameById.get(edge.fromNode);
                const toF = frameById.get(edge.toNode);
                if (!fromF || !toF) return null;
                const isAdjacentRight =
                  toF.x > fromF.x &&
                  toF.x - (fromF.x + fromF.width) <= 220 &&
                  Math.abs(toF.y - fromF.y) < 320;
                let d: string;
                if (isAdjacentRight) {
                  const x1 = fromF.x + fromF.width + 8;
                  const y1 = fromF.y + Math.round(fromF.height * 0.45);
                  const x2 = toF.x - 10;
                  const y2 = toF.y + Math.round(toF.height * 0.45);
                  const ctrl = Math.max(24, Math.round(Math.abs(x2 - x1) * 0.45));
                  d = `M ${x1} ${y1} C ${x1 + ctrl} ${y1}, ${x2 - ctrl} ${y2}, ${x2} ${y2}`;
                } else {
                  const x1 = Math.round(fromF.x + fromF.width * 0.5);
                  const y1 = fromF.y + fromF.height + 52;
                  const x2 = Math.round(toF.x + toF.width * 0.5);
                  const y2 = toF.y + toF.height + 52;
                  const arcDrop = 74 + (edgeIdx % 4) * 34;
                  const arcY = Math.max(y1, y2) + arcDrop;
                  d = `M ${x1} ${y1} C ${x1} ${arcY}, ${x2} ${arcY}, ${x2} ${y2}`;
                }
                return (
                  <path
                    key={edge.id}
                    d={d}
                    className="db-edge-path"
                    markerEnd="url(#db-edge-arrow)"
                  />
                );
              })}
            </svg>
          )}

          {!isMobile &&
            (activeBoard.edges ?? []).map((edge, edgeIdx) => {
              const fromF = frameById.get(edge.fromNode);
              const toF = frameById.get(edge.toNode);
              if (!fromF || !toF || !edge.label) return null;
              const isAdjacentRight =
                toF.x > fromF.x &&
                toF.x - (fromF.x + fromF.width) <= 220 &&
                Math.abs(toF.y - fromF.y) < 320;
              let mx: number;
              let my: number;
              if (isAdjacentRight) {
                mx = Math.round((fromF.x + fromF.width + toF.x) / 2);
                my = Math.round((fromF.y + fromF.height * 0.45 + toF.y + toF.height * 0.45) / 2);
              } else {
                const x1 = fromF.x + fromF.width * 0.5;
                const y1 = fromF.y + fromF.height + 52;
                const x2 = toF.x + toF.width * 0.5;
                const y2 = toF.y + toF.height + 52;
                const arcDrop = 74 + (edgeIdx % 4) * 34;
                const arcY = Math.max(y1, y2) + arcDrop;
                mx = Math.round((x1 + x2) / 2);
                my = Math.round(0.25 * ((y1 + y2) / 2) + 0.75 * arcY);
              }
              return (
                <button
                  key={`pill-${edge.id}`}
                  type="button"
                  className="db-edge-pill"
                  data-testid={`board-edge-pill-${edge.id}`}
                  style={{ left: `${mx}px`, top: `${my}px` }}
                  onClick={() => removeEdge(edge.id)}
                  title={canWrite && !embedMode ? '点击移除此流程连线' : edge.label}
                >
                  {edge.label}
                </button>
              );
            })}

          {/* Claude-Design-Style Multi-Line Structured Sticky Notes (JSON Canvas 1.0 type: "text") */}
          {(effectiveNotes ?? []).map(note => (
            <aside
              key={note.id}
              className="db-note-card"
              data-testid={`board-note-${note.id}`}
              data-note-drag={note.id}
              data-color={note.color ?? 'neutral'}
              data-wide={note.width >= 860 ? 'true' : undefined}
              data-multi-selected={multiSelectedIds.includes(note.id) ? 'true' : undefined}
              style={{
                left: `${note.x}px`,
                top: `${note.y}px`,
                width: `${note.width}px`,
                minHeight: `${note.height}px`,
              }}
            >
              <div className="db-note-head">
                <strong className="db-note-title" title={note.title}>
                  {note.title}
                </strong>
                {!embedMode && canWrite && (
                  <button
                    type="button"
                    className="db-frame-mini-btn"
                    data-testid={`edit-note-btn-${note.id}`}
                    onClick={() => setEditingNote({ ...note })}
                  >
                    编辑
                  </button>
                )}
              </div>
              <div className="db-note-body">
                {note.definition && (
                  <div className="db-note-row">
                    <span className="db-note-tag">定义</span>
                    <span className="db-note-row-copy">{note.definition}</span>
                  </div>
                )}
                {note.approach && (
                  <div className="db-note-row">
                    <span className="db-note-tag db-note-tag--how">怎么做的</span>
                    <span className="db-note-row-copy">{note.approach}</span>
                  </div>
                )}
                {note.tradeoff && (
                  <div className="db-note-row">
                    <span className="db-note-tag db-note-tag--cost">它的代价是什么</span>
                    <span className="db-note-row-copy">{note.tradeoff}</span>
                  </div>
                )}
                {note.text && !note.definition && (
                  <div className="db-note-row">
                    <span className="db-note-row-copy">{note.text}</span>
                  </div>
                )}
              </div>
            </aside>
          ))}

          {/* Sandboxed Multi-HTML Artboard Nodes */}
          {effectiveFrames.map((frame, frameIndex) => {
            const isWinner = activeBoard.winnerFrameId === frame.id;
            const voteCount = frame.votes?.length ?? 0;
            const votedByMe = Boolean(frame.votes?.some(v => v.actorId === actorId));
            const commentCount = frame.comments?.length ?? 0;
            const isConnectSource = connectSourceId === frame.id;
            const isThisFrameInteractive =
              isMobile ||
              (interactiveFrameId === frame.id &&
                toolMode === 'select' &&
                !spaceHeld &&
                !panning &&
                !draggingFrame &&
                marquee === null);
            const frameOrderLabel = String(frameIndex + 1).padStart(2, '0');
            const cleanTitle = cleanFrameDisplayTitle(frame.code, frame.title, frameIndex);
            const frameTweaks = tweaksByFrame[frame.id] ?? [];
            const maxHs = computeFrameMaxHeaderScale(frame.width);
            // 按画框宽度线性封顶操作条反缩放上限，确保 280px~2560px 任意缩放倍率下顶/底操作胶囊永不溢出画框宽度
            const maxHbs = Number(
              Math.min(3.45, Math.max(1.15, frame.width / 460)).toFixed(2),
            );
            const frameW = Math.max(1, frame.width);
            const frameH = Math.max(1, frame.height);
            const rawMobileScale = isMobile
              ? Math.min(1, Math.max(0.05, mobileStageWidth / frameW))
              : 1;
            const mobileNeedsScroll = isMobile && Math.round(frameH * rawMobileScale) > 880;
            const scrollbarGutter = mobileNeedsScroll ? 16 : 0;
            const mobileAvailW = Math.max(160, mobileStageWidth - scrollbarGutter);
            const mobileScale = isMobile
              ? Math.min(1, Math.max(0.05, mobileAvailW / frameW))
              : 1;
            const mobileScaledW = isMobile
              ? Math.max(1, Math.min(mobileAvailW, Math.round(frameW * mobileScale)))
              : frameW;
            const mobileViewportW = isMobile
              ? Math.min(mobileStageWidth, mobileScaledW + scrollbarGutter)
              : frameW;
            const mobileScaledH = isMobile ? Math.max(1, Math.round(frameH * mobileScale)) : frameH;
            const mobileViewportH = mobileNeedsScroll ? 820 : mobileScaledH;
            const mobileIsScaled = isMobile && mobileScale < 0.999;
            const isFrameViewportInteractive = mobileNeedsScroll ? false : isThisFrameInteractive;
            const frameRadius = isMobile
              ? frameW <= 440 && frameH >= 620
                ? '1.375rem'
                : '0.75rem'
              : frameW <= 440 && frameH >= 620
                ? '1.75rem'
                : '1.125rem';

            const origSize = getFrameInitialSize(frame);
            const isSizeModified =
              frame.width !== origSize.width || frame.height !== origSize.height;
            const isNarrowFrame = !isMobile && frameW < 560;
            const pairedCompare = frameComparePairMap.get(frame.id);

            return (
              <article
                key={frame.id}
                className="db-frame-node"
                data-frame-id={frame.id}
                data-testid={`board-frame-${frame.code}`}
                data-narrow-frame={isNarrowFrame ? 'true' : undefined}
                data-selected={
                  frame.id === selectedFrameId || isConnectSource ? 'true' : undefined
                }
                data-interactive={interactiveFrameId === frame.id ? 'true' : undefined}
                data-tweaking={tweakFrameId === frame.id ? 'true' : undefined}
                data-multi-selected={multiSelectedIds.includes(frame.id) ? 'true' : undefined}
                data-winner={isWinner ? 'true' : undefined}
                data-just-updated={
                  pulsingFrameCodes.includes(frame.code.toLowerCase()) ? 'true' : undefined
                }
                style={{
                  left: `${frame.x}px`,
                  top: `${frame.y}px`,
                  width: `${frame.width}px`,
                  ['--max-hs' as string]: String(maxHs),
                  ['--max-hbs' as string]: String(maxHbs),
                }}
                onMouseDown={() => handleFrameClickForConnect(frame)}
              >
                <header
                  className="db-frame-handle"
                  data-frame-drag={frame.id}
                  onDoubleClick={() =>
                    isMobile ? onTogglePresent(true, frame.code) : focusSingleFrame(frame.id)
                  }
                  title={isMobile ? '双击全屏查看该画面' : '按住顶栏拖拽摆位，双击居中聚焦'}
                >
                  <div className="dw-row min-w-0 gap-1.5">
                    <span
                      className="db-frame-code"
                      data-frame-code={frame.code}
                      title={`画框编号 ${frameOrderLabel}（内部代号：${frame.code}）`}
                    >
                      {frameOrderLabel}
                    </span>
                    <span className="db-frame-title" title={`${frame.title} (${frame.code})`}>
                      {cleanTitle}
                    </span>
                    {pairedCompare && (
                      <span
                        className="db-frame-meta-chip db-frame-meta-chip--compare"
                        data-role={pairedCompare.role}
                        data-testid={`frame-compare-role-${frame.code}`}
                        title={`对照分组：${pairedCompare.pair.label}`}
                      >
                        {pairedCompare.role === 'before' ? '旧版' : '新版'}
                      </span>
                    )}
                    {frameTweaks.length > 0 && (
                      <span
                        className="db-frame-meta-chip db-frame-meta-chip--tweak"
                        data-testid={`frame-tweak-chip-${frame.code}`}
                      >
                        {frameTweaks.length} 处微调
                      </span>
                    )}
                  </div>
                  <div className="dw-row db-frame-handle-actions flex-none gap-1">
                    {isMobile ? (
                      <>
                        <span className="db-frame-mobile-dims" aria-label={`原始尺寸 ${frameW}×${frameH}`}>
                          {frameW}×{frameH}
                        </span>
                        {pairedCompare && (
                          <button
                            type="button"
                            data-testid={`frame-curtain-compare-btn-${frame.code}`}
                            className="db-frame-mini-btn db-frame-mini-btn--compare"
                            onClick={() => openCurtainCompare(pairedCompare.pair, displayedSheetId)}
                            title={`一键卷帘对比：${pairedCompare.pair.label}`}
                          >
                            对比
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`frame-present-btn-${frame.code}`}
                          className="db-frame-mini-btn"
                          onClick={() => onTogglePresent(true, frame.code)}
                          title="全屏演示查看该画面"
                        >
                          全屏
                        </button>
                      </>
                    ) : (
                      <>
                        {!embedMode && canWrite ? (
                          <>
                            <button
                              type="button"
                              data-testid={`frame-viewport-btn-${frame.code}`}
                              className="db-frame-mini-btn db-frame-mini-btn--dims"
                              onClick={() => cycleViewportWidth(frame)}
                              title={`切换响应式视口宽度（原始 ${origSize.width}×${origSize.height}，支持 Ctrl+Z 撤销）`}
                              aria-label={`切换视口宽度，当前 ${frame.width}×${frame.height}`}
                            >
                              {frame.width}×{frame.height}
                            </button>
                            {isSizeModified && (
                              <button
                                type="button"
                                data-testid={`frame-reset-size-btn-${frame.code}`}
                                className="db-frame-mini-btn db-frame-mini-btn--icon db-frame-mini-btn--restore"
                                onClick={() => restoreFrameInitialSize(frame)}
                                title={`复原原始尺寸 ${origSize.width}×${origSize.height}`}
                                aria-label={`复原原始尺寸 ${origSize.width}×${origSize.height}`}
                              >
                                <RotateCcw size="1.05em" />
                              </button>
                            )}
                          </>
                        ) : (
                          <code className="db-frame-dims-static">
                            {frame.width}×{frame.height}
                          </code>
                        )}
                        {pairedCompare && (
                          <button
                            type="button"
                            data-testid={`frame-curtain-compare-btn-${frame.code}`}
                            className="db-frame-mini-btn db-frame-mini-btn--icon db-frame-mini-btn--compare"
                            onClick={() => openCurtainCompare(pairedCompare.pair, displayedSheetId)}
                            aria-label={`卷帘对比 ${pairedCompare.pair.label}`}
                            title={`一键卷帘滑动对比这一组（${pairedCompare.pair.label}）`}
                          >
                            <Columns2 size="1.05em" />
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`frame-tweak-btn-${frame.code}`}
                          className="db-frame-mini-btn db-frame-mini-btn--icon"
                          data-active={tweakFrameId === frame.id ? 'true' : undefined}
                          onClick={() =>
                            toggleFrameTweakMode(tweakFrameId === frame.id ? null : frame.id)
                          }
                          aria-label={tweakFrameId === frame.id ? '退出微调' : '微调'}
                          title={
                            tweakFrameId === frame.id
                              ? '退出画面精修微调'
                              : '点选画面内任意元素进行 200% 精修微调并生成智能体补丁'
                          }
                        >
                          <SlidersHorizontal size="1.05em" />
                        </button>
                        <button
                          type="button"
                          data-testid={`frame-interact-btn-${frame.code}`}
                          className="db-frame-mini-btn db-frame-mini-btn--icon"
                          data-active={
                            interactiveFrameId === frame.id && tweakFrameId !== frame.id
                              ? 'true'
                              : undefined
                          }
                          onClick={() => {
                            if (interactiveFrameId === frame.id && tweakFrameId !== frame.id) {
                              exitInteractiveAndTweak();
                            } else {
                              clearTweakSession(false);
                              setSelectedFrameId(frame.id);
                              setInteractiveFrameId(frame.id);
                              announce(
                                `已开启「${frame.code}」帧内交互模式，可直接点击画面内部按钮（按 Esc 返回画布平移）`,
                              );
                            }
                          }}
                          aria-label={
                            interactiveFrameId === frame.id && tweakFrameId !== frame.id
                              ? '退出交互'
                              : '交互'
                          }
                          title={
                            interactiveFrameId === frame.id && tweakFrameId !== frame.id
                              ? '退出画面内部交互（Esc）'
                              : '开启画面内部 DOM 交互（亦可直接单击画面）'
                          }
                        >
                          <MousePointerClick size="1.05em" />
                        </button>
                        <button
                          type="button"
                          data-testid={`frame-link-btn-${frame.code}`}
                          className="db-frame-mini-btn db-frame-mini-btn--icon"
                          onClick={() => copyFrameDeepLink(frame)}
                          aria-label="复制直达深链"
                          title="复制该画框直达深链 (Ctrl+L)"
                        >
                          <Link2 size="1.05em" />
                        </button>
                        <button
                          type="button"
                          data-testid={`frame-focus-btn-${frame.code}`}
                          className="db-frame-mini-btn db-frame-mini-btn--icon"
                          onClick={() => focusSingleFrame(frame.id)}
                          aria-label="居中聚焦"
                          title="居中聚焦该画框 (Shift+2)"
                        >
                          <Maximize2 size="1.05em" />
                        </button>
                      </>
                    )}
                  </div>
                </header>

                <div
                  className={`db-frame-viewport${isMobile ? ' db-frame-viewport--mobile-scaled' : ''}`}
                  data-mobile-scale={isMobile ? mobileScale.toFixed(4) : undefined}
                  data-mobile-scrollable={mobileNeedsScroll ? 'true' : undefined}
                  style={{
                    width: `${isMobile ? mobileViewportW : frame.width}px`,
                    height: `${isMobile ? mobileViewportH : frame.height}px`,
                    borderRadius: frameRadius,
                    ['--db-unfold-delay' as string]: `${Math.min(frameIndex, 5) * 38}ms`,
                  }}
                >
                  <div
                    className={isMobile ? 'db-frame-mobile-scale-box' : 'db-frame-desktop-fill'}
                    style={
                      isMobile
                        ? {
                            width: `${mobileScaledW}px`,
                            height: `${mobileScaledH}px`,
                          }
                        : undefined
                    }
                  >
                    <div
                      className={isMobile ? 'db-frame-mobile-scale-inner' : 'db-frame-desktop-fill'}
                      style={
                        isMobile
                          ? {
                              width: `${frameW}px`,
                              height: `${frameH}px`,
                              transform: mobileIsScaled ? `scale(${mobileScale})` : undefined,
                            }
                          : undefined
                      }
                    >
                      <MemoBoardFrameIframe frame={frame} interactive={isFrameViewportInteractive} />
                    </div>
                  </div>
                  {!isMobile && !isThisFrameInteractive && (
                    <div
                      className="db-frame-hit-shield"
                      data-frame-shield={frame.id}
                      onDoubleClick={event => {
                        event.stopPropagation();
                        setSelectedFrameId(frame.id);
                        setInteractiveFrameId(frame.id);
                        announce(
                          `已开启「${frame.code}」帧内交互模式，可直接点击画面内部按钮（按 Esc 返回画布平移）`,
                        );
                      }}
                      title="单击激活画面内部交互；拖拽或滚轮可自由平移缩放画布"
                    />
                  )}
                  {!isMobile && !embedMode && canWrite && (
                    <span
                      className="db-frame-resizer"
                      data-frame-resize={frame.id}
                      data-testid={`frame-resizer-${frame.code}`}
                      title="拖拽自由无级调整画框宽高"
                      aria-hidden="true"
                    >
                      <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                        <path d="M9 2L2 9M9 6L6 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                      </svg>
                    </span>
                  )}
                </div>

                {/* Frame-Level Voting, 1-Line Review Comment & Winner -> Formal Requirement Bar */}
                {!embedMode && (
                  <footer
                    className="db-frame-decision"
                    aria-label={`画框 ${frame.code} 选型拍板栏`}
                  >
                    <div className="dw-row gap-1">
                      <button
                        type="button"
                        className="db-frame-mini-btn db-frame-mini-btn--icon"
                        data-testid={`frame-vote-btn-${frame.code}`}
                        data-active={votedByMe ? 'true' : undefined}
                        onClick={() => void executeFrameDecision(frame, { action: 'vote' })}
                        aria-label={voteCount > 0 ? `赞同 ${voteCount}` : '赞同'}
                        title={votedByMe ? '已赞同此方案（点击取消）' : '为该方案投赞同票'}
                      >
                        <ThumbsUp size="1.02em" />
                        {voteCount > 0 && <span className="db-frame-btn-count">{voteCount}</span>}
                      </button>
                      <button
                        type="button"
                        className="db-frame-mini-btn db-frame-mini-btn--icon"
                        data-testid={`frame-comment-btn-${frame.code}`}
                        onClick={() => {
                          setReviewingFrameId(frame.id);
                          setCommentDraft('');
                        }}
                        aria-label={commentCount > 0 ? `评审简评 ${commentCount}` : '评审简评'}
                        title="查看或填写一句话评审简评"
                      >
                        <MessageSquare size="1.02em" />
                        {commentCount > 0 && <span className="db-frame-btn-count">{commentCount}</span>}
                      </button>
                      {canWrite && (
                        <button
                          type="button"
                          data-testid={`frame-edit-btn-${frame.code}`}
                          className="db-frame-mini-btn db-frame-mini-btn--icon"
                          onClick={() => setEditingFrame({ ...frame })}
                          aria-label="编辑画框"
                          title="单帧改名、复制变体或调整尺寸"
                        >
                          <Edit3 size="1.02em" />
                        </button>
                      )}
                    </div>

                    <div className="dw-row gap-1">
                      {canWrite ? (
                        <button
                          type="button"
                          className={`db-frame-mini-btn db-frame-mini-btn--cta ${isWinner ? 'db-frame-mini-btn--winner' : ''}`}
                          data-testid={`frame-winner-btn-${frame.code}`}
                          onClick={() =>
                            void executeFrameDecision(frame, {
                              action: 'select-winner',
                              winner: !isWinner,
                            })
                          }
                          title={isWinner ? '已定版拍板（点击取消）' : '拍板选定该方案'}
                        >
                          {isWinner ? <Check size="1em" /> : <Award size="1em" />}
                          <span>{isWinner ? '已拍板' : '拍板'}</span>
                        </button>
                      ) : (
                        isWinner && (
                          <span className="db-winner-pill">
                            <Check size="1em" />
                            <span>已拍板</span>
                          </span>
                        )
                      )}

                      {isWinner && (
                        activeBoard.promotedDesignKey && onOpenBrief ? (
                          <button
                            type="button"
                            className="db-frame-mini-btn db-frame-mini-btn--winner"
                            data-testid={`frame-open-brief-btn-${frame.code}`}
                            onClick={() => onOpenBrief(activeBoard.promotedDesignKey!)}
                          >
                            看需求
                          </button>
                        ) : canWrite && allowPromoteToDesign ? (
                          <button
                            type="button"
                            className="db-frame-mini-btn db-frame-mini-btn--winner"
                            data-testid={`frame-promote-btn-${frame.code}`}
                            onClick={() =>
                              void executeFrameDecision(frame, {
                                action: 'promote-requirement',
                              })
                            }
                            title="以该胜出画框一键生成 CDS 正式待出稿需求并建立轻引用（需设计稿写入权限）"
                          >
                            转需求
                          </button>
                        ) : null
                      )}
                    </div>
                  </footer>
                )}
              </article>
            );
          })}
        </div>

        <span className="sr-only" data-testid="board-status-readout" role="status">
          {statusMessage}
        </span>

        {!isMobile &&
          offscreenDirection &&
          (activeBoard.frames.length > 0 || (notesVisible && (activeBoard.notes?.length ?? 0) > 0)) && (
          <div className="db-offscreen-recovery-dock">
            <button
              type="button"
              className="db-offscreen-recovery-btn"
              data-testid="board-return-to-content-btn"
              onClick={() => fitAllFrames()}
            >
              <Compass size={15} />
              <span>画面在{offscreenDirection} · 回到全部画面</span>
              <kbd>Shift+1</kbd>
            </button>
          </div>
        )}

        {undoToast && canWrite && !embedMode && undoDepth > 0 && (
          <div className="db-undo-toast" data-testid="board-undo-toast" role="status" aria-live="polite">
            <span>{undoToast.label}</span>
            <button
              type="button"
              className="db-undo-toast-btn"
              data-testid="board-undo-toast-btn"
              onClick={handleUndoGeometry}
            >
              <Undo2 size={13} />
              <span>撤销</span>
              {!isMobile && <kbd>{isMacPlatformRef.current ? 'Cmd+Z' : 'Ctrl+Z'}</kbd>}
            </button>
          </div>
        )}

        {!isMobile && (
          /* Bottom Floating Row: FigJam Tool & Zoom Capsule + Collapsible Radar Minimap */
          <div className="db-float-bottom-row">
            <footer className="db-float-bar db-float-bar--bc" aria-label="画布工具与缩放">
              <button
                type="button"
                className="db-dock-btn"
                aria-label="交互与摆位"
                title="选择模式（单击画框交互，拖拽顶栏摆位，拖拽画面平移）"
                aria-pressed={toolMode === 'select'}
                onClick={() => {
                  setToolMode('select');
                  setConnectSourceId(null);
                }}
              >
                <MousePointer size={17} />
                选择
              </button>
              <button
                type="button"
                className="db-dock-btn"
                aria-pressed={toolMode === 'hand'}
                onClick={() => {
                  setInteractiveFrameId(null);
                  setToolMode('hand');
                  setConnectSourceId(null);
                }}
              >
                <Hand size={17} />
                抓手
              </button>
              {!embedMode && canWrite && (
                <>
                  <button
                    type="button"
                    className="db-dock-btn"
                    data-testid="board-add-note-btn"
                    onClick={openOrCreateNoteForSelected}
                    title="为当前画框添加或编辑「定义/做法/代价」说明便签"
                  >
                    <StickyNote size={17} />
                    便签
                  </button>
                  {undoDepth > 0 && (
                    <button
                      type="button"
                      className="db-dock-btn"
                      data-testid="board-dock-undo-btn"
                      onClick={handleUndoGeometry}
                      title={`撤销上次位置或排布修改（${isMacPlatformRef.current ? 'Cmd+Z' : 'Ctrl+Z'}）`}
                    >
                      <Undo2 size={16} />
                      撤销
                    </button>
                  )}
                  <button
                    type="button"
                    className="db-dock-btn"
                    data-testid="tool-connect-btn"
                    aria-pressed={toolMode === 'connect'}
                    onClick={() => {
                      const next = toolMode === 'connect' ? 'select' : 'connect';
                      setToolMode(next);
                      setConnectSourceId(null);
                      if (next === 'connect') {
                        announce('连线模式已开启：依次点击两张画框即可创建或取消流程箭头连线');
                      }
                    }}
                  >
                    <GitBranch size={17} />
                    连线
                  </button>
                </>
              )}

              <span className="db-float-divider" aria-hidden="true" />

              <button
                type="button"
                className="db-dock-btn db-dock-btn--icon"
                aria-label="缩小"
                onClick={() => zoomAroundCenter(cameraRef.current.zoom * 0.84)}
              >
                <Minus size={18} />
              </button>
              <details className="db-zoom-menu">
                <summary
                  className="db-zoom-menu-trigger"
                  data-testid="board-zoom-menu-trigger"
                  title="展开视角预设、说明开关与手势设置"
                >
                  <span ref={zoomReadoutRef} className="db-zoom-readout">
                    {Math.round(liveCam.zoom * 100)}%
                  </span>
                  <ChevronDown size={13} className="db-zoom-menu-chevron" aria-hidden />
                </summary>
                <div className="db-zoom-popover" data-testid="board-zoom-popover">
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    data-testid="board-fit-all-btn"
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      fitAllFrames();
                    }}
                  >
                    <span>适应屏幕</span>
                    <kbd>Shift+1</kbd>
                  </button>
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    data-testid="board-fit-reading-btn"
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      fitReadingView();
                    }}
                  >
                    <span>阅读视角</span>
                    <small>舒适局部比例</small>
                  </button>
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    aria-pressed={Math.round(zoom * 100) === 100}
                    onClick={event => {
                      const det = event.currentTarget.closest('details');
                      if (det) det.open = false;
                      zoomAroundCenter(1);
                    }}
                  >
                    <span>100% 原始像素</span>
                    <kbd>Ctrl+0</kbd>
                  </button>
                  {(activeBoard.notes?.length ?? 0) > 0 && (
                    <button
                      type="button"
                      className="db-zoom-pop-item"
                      data-testid="board-toggle-notes-btn"
                      aria-pressed={notesVisible}
                      onClick={() => {
                        const next = !notesVisible;
                        notesVisibleRef.current = next;
                        setNotesVisible(next);
                        window.requestAnimationFrame(() => fitAllFrames());
                      }}
                    >
                      <span>{notesVisible ? '隐藏说明便签' : '显示说明便签'}</span>
                      <small>{notesVisible ? '已显示' : '已收起'}</small>
                    </button>
                  )}
                  <div className="db-zoom-pop-sep" aria-hidden="true" />
                  <button
                    type="button"
                    className="db-zoom-pop-item"
                    data-testid="board-input-mode-btn"
                    aria-pressed={inputMode !== 'auto'}
                    onClick={cycleInputMode}
                  >
                    <span>手势输入</span>
                    <small>
                      {inputMode === 'trackpad'
                        ? '触控板模式'
                        : inputMode === 'mouse'
                          ? '鼠标模式'
                          : '自动识别'}
                    </small>
                  </button>
                  <div className="db-zoom-pop-foot">
                    <span className="db-frame-count" data-testid="board-frame-count">
                      共 {activeBoard.frames.length} 张 HTML
                    </span>
                  </div>
                </div>
              </details>
              <button
                type="button"
                className="db-dock-btn db-dock-btn--icon"
                aria-label="放大"
                onClick={() => zoomAroundCenter(cameraRef.current.zoom * 1.19)}
              >
                <Plus size={18} />
              </button>

              {!embedMode && (
                <>
                  <span className="db-float-divider" aria-hidden="true" />
                  <details className="db-zoom-menu db-layout-menu">
                    <summary
                      className="db-zoom-menu-trigger db-layout-menu-trigger"
                      data-testid="board-layout-menu-trigger"
                      title="切换画面自动排布方式（2×2 / 4×4 / 适屏 / 单行）"
                    >
                      {layoutMode === 'compare-2' ? (
                        <Grid2X2 size={14} />
                      ) : layoutMode === 'grid-4' ? (
                        <LayoutGrid size={14} />
                      ) : layoutMode === 'row' ? (
                        <Rows3 size={14} />
                      ) : (
                        <Maximize2 size={14} />
                      )}
                      <span>
                        {layoutMode === 'compare-2'
                          ? '排布 · 2×2'
                          : layoutMode === 'grid-4'
                            ? '排布 · 4×4'
                            : layoutMode === 'row'
                              ? '排布 · 单行'
                              : '排布 · 适屏'}
                      </span>
                      <ChevronDown size={13} className="db-zoom-menu-chevron" aria-hidden />
                    </summary>
                    <div className="db-zoom-popover db-layout-popover" data-testid="board-layout-popover">
                      <button
                        type="button"
                        className="db-zoom-pop-item"
                        data-testid="layout-preset-compare-2"
                        aria-label="2×2 双列对比排布"
                        aria-pressed={!hasManualPins && layoutMode === 'compare-2'}
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          applyPresetLayout('compare-2');
                        }}
                      >
                        <span className="db-mobile-sheet-item-lead"><Grid2X2 size={14} /><span>2×2 双列对比</span></span>
                        <small>前后对照</small>
                      </button>
                      <button
                        type="button"
                        className="db-zoom-pop-item"
                        data-testid="layout-preset-grid-4"
                        aria-label="4×4 四列矩阵排布"
                        aria-pressed={!hasManualPins && layoutMode === 'grid-4'}
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          applyPresetLayout('grid-4');
                        }}
                      >
                        <span className="db-mobile-sheet-item-lead"><LayoutGrid size={14} /><span>4×4 四列矩阵</span></span>
                        <small>多屏全览</small>
                      </button>
                      <button
                        type="button"
                        className="db-zoom-pop-item"
                        data-testid="layout-preset-grid"
                        aria-label="适屏智能排布"
                        aria-pressed={
                          !hasManualPins &&
                          (layoutMode === 'autofit' || layoutMode === 'grid' || layoutMode === 'freeform')
                        }
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          applyPresetLayout('autofit');
                        }}
                      >
                        <span className="db-mobile-sheet-item-lead"><Maximize2 size={14} /><span>适屏智能排布</span></span>
                        <small>自动铺满</small>
                      </button>
                      <button
                        type="button"
                        className="db-zoom-pop-item"
                        data-testid="layout-preset-row"
                        aria-label="单行流程排布"
                        aria-pressed={!hasManualPins && layoutMode === 'row'}
                        onClick={event => {
                          const det = event.currentTarget.closest('details');
                          if (det) det.open = false;
                          applyPresetLayout('row');
                        }}
                      >
                        <span className="db-mobile-sheet-item-lead"><Rows3 size={14} /><span>单行流程排布</span></span>
                        <small>2–5 步串联</small>
                      </button>
                    </div>
                  </details>
                </>
              )}
            </footer>

            {/* Collapsible Radar Minimap */}
            <div className="db-minimap-dock">
              {minimapOpen && (
                <div
                  className="db-minimap-panel"
                  data-testid="board-minimap-panel"
                  title="点击或按住拖拽小地图，精准平移画布视口"
                  onPointerDown={event => {
                    if (event.button !== 0) return;
                    const stageEl = stageRef.current;
                    if (!stageEl) return;
                    event.preventDefault();
                    event.stopPropagation();
                    stopCameraAnim();
                    const box = event.currentTarget.getBoundingClientRect();
                    minimapDragRef.current = { pointerId: event.pointerId, box };
                    try {
                      event.currentTarget.setPointerCapture(event.pointerId);
                    } catch {
                      /* ignore synthetic pointer capture failure */
                    }
                    const m = minimapMetricsRef.current;
                    const svgX = ((event.clientX - box.left) / Math.max(1, box.width)) * m.width;
                    const svgY = ((event.clientY - box.top) / Math.max(1, box.height)) * m.height;
                    const wx = (svgX - m.ox) / m.scale;
                    const wy = (svgY - m.oy) / m.scale;
                    const sRect = stageEl.getBoundingClientRect();
                    userMovedCameraRef.current = true;
                    applyCameraDom(
                      Math.round(sRect.width / 2 - wx * cameraRef.current.zoom),
                      Math.round(sRect.height / 2 - wy * cameraRef.current.zoom),
                      cameraRef.current.zoom,
                      false,
                    );
                  }}
                  onPointerMove={event => {
                    const drag = minimapDragRef.current;
                    if (!drag || drag.pointerId !== event.pointerId) return;
                    const stageEl = stageRef.current;
                    if (!stageEl) return;
                    const m = minimapMetricsRef.current;
                    const svgX = ((event.clientX - drag.box.left) / Math.max(1, drag.box.width)) * m.width;
                    const svgY = ((event.clientY - drag.box.top) / Math.max(1, drag.box.height)) * m.height;
                    const wx = (svgX - m.ox) / m.scale;
                    const wy = (svgY - m.oy) / m.scale;
                    const sRect = stageEl.getBoundingClientRect();
                    userMovedCameraRef.current = true;
                    applyCameraDom(
                      Math.round(sRect.width / 2 - wx * cameraRef.current.zoom),
                      Math.round(sRect.height / 2 - wy * cameraRef.current.zoom),
                      cameraRef.current.zoom,
                      false,
                    );
                  }}
                  onPointerUp={event => {
                    const drag = minimapDragRef.current;
                    if (!drag || drag.pointerId !== event.pointerId) return;
                    minimapDragRef.current = null;
                    try {
                      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
                        event.currentTarget.releasePointerCapture(event.pointerId);
                      }
                    } catch {
                      /* ignore */
                    }
                    flushCameraReactState();
                  }}
                  onPointerCancel={event => {
                    const drag = minimapDragRef.current;
                    if (!drag || drag.pointerId !== event.pointerId) return;
                    minimapDragRef.current = null;
                    flushCameraReactState();
                  }}
                >
                  {(() => {
                    const { width: mw, height: mh, scale, ox, oy } = minimapMetrics;
                    const cur = cameraRef.current;
                    const stageEl = stageRef.current;
                    const stageW = stageEl ? stageEl.clientWidth || stageEl.getBoundingClientRect().width : 1280;
                    const stageH = stageEl ? stageEl.clientHeight || stageEl.getBoundingClientRect().height : 720;
                    const rawVx = (-cur.x / Math.max(0.05, cur.zoom)) * scale + ox;
                    const rawVy = (-cur.y / Math.max(0.05, cur.zoom)) * scale + oy;
                    const rawVw = (stageW / Math.max(0.05, cur.zoom)) * scale;
                    const rawVh = (stageH / Math.max(0.05, cur.zoom)) * scale;
                    const vx = Math.max(1, Math.min(mw - 9, rawVx));
                    const vy = Math.max(1, Math.min(mh - 7, rawVy));
                    const vw = Math.max(8, Math.min(mw - vx - 1, rawVx + rawVw - vx));
                    const vh = Math.max(6, Math.min(mh - vy - 1, rawVy + rawVh - vy));
                    return (
                      <svg
                        width={mw}
                        height={mh}
                        viewBox={`0 0 ${mw} ${mh}`}
                        className="db-minimap-svg"
                        aria-hidden="true"
                      >
                        {(notesVisible ? activeBoard.notes ?? [] : []).map(n => (
                          <rect
                            key={`mm-n-${n.id}`}
                            className="db-minimap-note"
                            x={n.x * scale + ox}
                            y={n.y * scale + oy}
                            width={Math.max(3, n.width * scale)}
                            height={Math.max(2.5, n.height * scale)}
                            rx="1.5"
                          />
                        ))}
                        {activeBoard.frames.map(f => {
                          const isWin = activeBoard.winnerFrameId === f.id;
                          const isSel = selectedFrame?.id === f.id;
                          return (
                            <rect
                              key={`mm-f-${f.id}`}
                              className={
                                isWin || isSel
                                  ? 'db-minimap-frame db-minimap-frame--active'
                                  : 'db-minimap-frame'
                              }
                              x={f.x * scale + ox}
                              y={f.y * scale + oy}
                              width={Math.max(3, f.width * scale)}
                              height={Math.max(4, f.height * scale)}
                              rx="2"
                            />
                          );
                        })}
                        <rect
                          ref={minimapViewportRef}
                          className="db-minimap-viewport"
                          data-testid="board-minimap-viewport"
                          x={vx.toFixed(1)}
                          y={vy.toFixed(1)}
                          width={vw.toFixed(1)}
                          height={vh.toFixed(1)}
                          rx="3"
                        />
                      </svg>
                    );
                  })()}
                </div>
              )}
              <div className="db-float-bar" style={{ position: 'static', padding: '0.25rem 0.375rem' }}>
                <button
                  type="button"
                  className="db-dock-btn"
                  data-testid="board-minimap-toggle"
                  aria-pressed={minimapOpen}
                  onClick={() => setMinimapOpen(v => !v)}
                >
                  <MapIcon size={17} />
                  小地图
                </button>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Floating Agent/Collaborator Background Update Toast (mounted outside hidden .db-canvas-stage so it stays visible over All-Artifacts Overview too) */}
      {agentUpdateToast && !embedMode && (
        <div
          className="db-agent-update-toast"
          data-testid="board-agent-update-toast"
          role="status"
          aria-live="polite"
        >
          <i className="db-dot-orange" aria-hidden="true" />
          <span className="db-agent-update-copy">
            <strong>{agentUpdateToast.actorLabel}</strong>
            {` 刚更新了「${cleanBoardSheetTitle(agentUpdateToast.sheetTitle, 0)}」`}
            {agentUpdateToast.summary ? ` · ${agentUpdateToast.summary}` : ''}
          </span>
          <button
            type="button"
            className="db-agent-toast-cta"
            data-testid="agent-update-toast-jump"
            onClick={() =>
              void handleActivateSheet(agentUpdateToast.sheetId, {
                pulseCodes: agentUpdateToast.changedCodes,
              })
            }
          >
            去查看
          </button>
          <button
            type="button"
            className="db-agent-toast-dismiss"
            data-testid="agent-update-toast-dismiss"
            onClick={() => setAgentUpdateToast(null)}
          >
            忽略
          </button>
        </div>
      )}

      {/* Dialog 1: 4-Tier International Real Export & MCP / CLI Handoff */}
      {panel === 'export' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-export-dialog"
          >
            <DialogTitle>标准导出与智能体交接（兼容 Claude Design / FigJam / JSON Canvas 1.0 / MCP）</DialogTitle>
            <DialogDescription>
              零私有二进制格式锁定：全部支持真实文件下载（.dc.html / 标准源码 .zip / board.canvas / 2x PNG / 多页 PDF）与标准 MCP Server 直连。
            </DialogDescription>

            <div className="dw-row justify-between flex-wrap gap-2 py-2">
              <div className="dw-segments" aria-label="导出范围">
                <button
                  type="button"
                  data-testid="export-scope-all"
                  aria-pressed={exportScope === 'all'}
                  onClick={() => setExportScope('all')}
                >
                  当前纸张 ({activeBoard.frames.length} 张 HTML)
                </button>
                <button
                  type="button"
                  data-testid="export-scope-frame"
                  aria-pressed={exportScope === 'frame'}
                  onClick={() => setExportScope('frame')}
                >
                  当前选中画框 ({selectedFrame?.code ?? '1a'})
                </button>
              </div>
              <code>快捷键 Ctrl+Shift+E</code>
            </div>

            <div className="db-export-grid">
              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>1. 便携单文件草稿 (.dc.html)</strong>
                    <span className="db-topbar-tag">对标 Claude Design</span>
                  </div>
                  <small className="block">
                    封装全部 HTML 画框源码、便签连线与离线 2D 查看器，双击浏览器即开，亦可拖回 CDS 无损还原。
                  </small>
                </div>
                <div className="dw-row justify-between">
                  <code data-testid="export-dc-filename">
                    {exportScope === 'all'
                      ? `${activeBoard.id}.dc.html`
                      : `${activeBoard.id}-${selectedFrame?.code ?? '1a'}.html`}
                  </code>
                  <button
                    type="button"
                    data-testid="download-dc-html-btn"
                    className="ep-button ep-button--primary"
                    onClick={() => {
                      const fname =
                        exportScope === 'all'
                          ? `${activeBoard.id}.dc.html`
                          : `${activeBoard.id}-${selectedFrame?.code ?? '1a'}.html`;
                      const body = toPortableDcHtml(
                        activeBoard,
                        exportScope === 'frame' && selectedFrame
                          ? { singleFrameSelector: selectedFrame.id }
                          : undefined,
                      );
                      triggerDownload(fname, body, 'text/html;charset=utf-8');
                      setStatusMessage(`已按便携标准导出 ${fname}`);
                    }}
                  >
                    下载 .dc.html
                  </button>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>2. 标准多文件源码包 (.zip + Canvas)</strong>
                    <span className="db-topbar-tag">JSON Canvas 1.0</span>
                  </div>
                  <small className="block">
                    一键打包 frames/*.html、board.canvas、W3C DTCG tokens.json 与 README.md，支持拖入 .zip 双向还原。
                  </small>
                </div>
                <div className="dw-row justify-between gap-1.5 flex-wrap">
                  <code>{activeBoard.id}.zip</code>
                  <div className="dw-row gap-1.5 flex-wrap">
                    <button
                      type="button"
                      data-testid="download-board-zip-btn"
                      className="ep-button ep-button--primary"
                      onClick={() => {
                        const fname =
                          exportScope === 'frame' && selectedFrame
                            ? `${activeBoard.id}-${selectedFrame.code}.zip`
                            : `${activeBoard.id}.zip`;
                        const zipBytes = buildBoardZipBytes(scopedExportBoard);
                        triggerBinaryDownload(fname, zipBytes, 'application/zip');
                        setStatusMessage(`已导出标准多文件源码包 ${fname}`);
                      }}
                    >
                      下载 .zip
                    </button>
                    <button
                      type="button"
                      data-testid="download-json-canvas-btn"
                      className="ep-button"
                      onClick={() => {
                        const fname =
                          exportScope === 'frame' && selectedFrame
                            ? `${activeBoard.id}-${selectedFrame.code}.canvas`
                            : `${activeBoard.id}.canvas`;
                        triggerDownload(
                          fname,
                          jsonCanvasString,
                          'application/json;charset=utf-8',
                        );
                        setStatusMessage(`已导出 JSON Canvas 1.0 拓扑文件 ${fname}`);
                      }}
                    >
                      board.canvas
                    </button>
                    {!isOfflineSandboxHost() && (
                      <button
                        type="button"
                        data-testid="download-w3c-tokens-btn"
                        className="ep-button"
                        onClick={() => {
                          const fname =
                            exportScope === 'frame' && selectedFrame
                              ? `${activeBoard.id}-${selectedFrame.code}.tokens.json`
                              : `${activeBoard.id}.tokens.json`;
                          triggerDownload(
                            fname,
                            JSON.stringify(buildW3cDesignTokensJson(scopedExportBoard), null, 2),
                            'application/json;charset=utf-8',
                          );
                          setStatusMessage(`已导出 W3C DTCG 设计令牌 ${fname}`);
                        }}
                      >
                        tokens.json
                      </button>
                    )}
                  </div>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>3. 高清评审快照与多页 PDF 讲义</strong>
                    <small>对标 FigJam 真导出</small>
                  </div>
                  <small className="block">
                    真实下载 2x 高清 PNG（点阵/纯色底）或一帧一页 A4 横向 PDF 评审讲义；保留语义化 DOM 兼容 html.to.design。
                  </small>
                </div>
                <div className="dw-row justify-between gap-2">
                  <select
                    aria-label="快照格式"
                    value={pngMode}
                    onChange={event => setPngMode(event.target.value)}
                  >
                    <option value="2x-dots">2x PNG · 带点阵网格</option>
                    <option value="2x-solid">2x PNG · 纯色底</option>
                    <option value="pdf">多页 PDF 评审讲义</option>
                  </select>
                  <button
                    type="button"
                    data-testid="download-board-snapshot-btn"
                    className="ep-button"
                    disabled={exportingSnapshot}
                    onClick={() => void handleRealSnapshotDownload()}
                  >
                    {exportingSnapshot ? '正在生成...' : '下载快照'}
                  </button>
                </div>
              </div>

              <div className="db-export-card">
                <div className="space-y-1">
                  <div className="dw-row justify-between">
                    <strong>4. 标准 MCP Server 与 CLI 交接</strong>
                    <small>Claude / Cursor / Codex</small>
                  </div>
                  <small className="block">
                    支持标准 MCP Streamable HTTP 零脚本直连读写草稿与纸张，或通过 cdscli 按帧拉取胜出方案源码。
                  </small>
                </div>
                <div className="space-y-1.5">
                  <code className="block truncate" data-testid="export-cli-cmd">
                    cdscli design draft pull {activeBoard.id} --frame {selectedFrame?.code ?? '1b'}
                  </code>
                  <div className="dw-row justify-end gap-1.5">
                    <button
                      type="button"
                      data-testid="copy-mcp-config-btn"
                      className="ep-button"
                      onClick={() => {
                        void copyToClipboard(mcpServerJsonConfig);
                        setStatusMessage('已复制标准 MCP Server 配置 JSON（可直接粘贴至 Claude / Cursor）');
                      }}
                    >
                      复制 MCP 配置
                    </button>
                    <button
                      type="button"
                      data-testid="copy-agent-cli-btn"
                      className="ep-button"
                      onClick={() => {
                        const cmd = `cdscli design board pull ${activeBoard.id} --frame ${selectedFrame?.code ?? '1b'}`;
                        void copyToClipboard(cmd);
                        setStatusMessage(`已复制交接指令：${cmd}`);
                      }}
                    >
                      复制指令
                    </button>
                  </div>
                </div>
              </div>
            </div>

            <AgentAssistBar
              projectId={projectId}
              task="export-handoff"
              boardId={activeBoard.id}
              title="让 Agent 直接读取此草稿并落地代码"
              summary="复制提示词交给 Claude Code 或 Codex：接入 CDS 后自动拉取已拍板画面与便签说明并开始实现。"
              testId="export-dialog-agent-assist-btn"
            />

            <footer className="dw-row justify-between pt-2">
              <span data-testid="export-modal-receipt">{statusMessage}</span>
              <button type="button" className="ep-button" onClick={() => onOpenPanel('')}>
                完成
              </button>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 2: Frame Deep-Link & Expiring Signed Public Read-Only Share / Feishu Embed */}
      {panel === 'share' && (
        <Dialog open onOpenChange={open => !open && onOpenPanel('')}>
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-share-dialog"
          >
            <DialogTitle>帧级深链、免登录只读签名分享与飞书外部嵌入</DialogTitle>
            <DialogDescription>
              除成员直达深链外，支持签发带有效期、可随时吊销的免登录只读分享链接（/b/token），可直接嵌入飞书或外部文档。
            </DialogDescription>
            <div className="space-y-3 py-2">
              <label className="block space-y-1">
                <span className="font-semibold">1. 团队成员画框直达深链（需登录 CDS · 快捷键 Ctrl+L）：</span>
                <input
                  type="text"
                  readOnly
                  className="w-full"
                  value={`${shareOrigin}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`}
                />
              </label>

              {canWrite && (
                <div className="db-export-card space-y-2">
                  <div className="dw-row justify-between flex-wrap gap-2">
                    <strong>2. 免登录只读签名分享与外部 iframe 嵌入（无需登录 · 可随时吊销）</strong>
                    <span className="db-topbar-tag">Signed Token</span>
                  </div>
                  <div className="dw-row gap-2 flex-wrap">
                    <select
                      aria-label="分享有效期"
                      value={shareHours}
                      onChange={e => setShareHours(Number(e.target.value))}
                    >
                      <option value={24}>有效期 24 小时</option>
                      <option value={168}>有效期 7 天</option>
                      <option value={720}>有效期 30 天</option>
                    </select>
                    <input
                      type="text"
                      aria-label="分享用途备注"
                      className="flex-1 min-w-[11.25rem]"
                      placeholder="分享备注（如：飞书产品周会评审）"
                      value={shareLabel}
                      onChange={e => setShareLabel(e.target.value)}
                    />
                    <button
                      type="button"
                      data-testid="create-public-share-btn"
                      className="ep-button ep-button--primary"
                      disabled={creatingShare}
                      onClick={() => void handleCreatePublicShare()}
                    >
                      {creatingShare ? '签发中...' : '生成免登录分享链接'}
                    </button>
                  </div>

                  {latestShareUrl && (
                    <div className="space-y-1.5 pt-1">
                      <label className="block space-y-1">
                        <span>免登录只读访问地址（已自动复制）：</span>
                        <input
                          type="text"
                          readOnly
                          data-testid="public-share-url-input"
                          className="w-full"
                          value={latestShareUrl}
                        />
                      </label>
                      <label className="block space-y-1">
                        <span>飞书 / Notion / 外部文档免登录 iframe 嵌入代码：</span>
                        <input
                          type="text"
                          readOnly
                          data-testid="public-share-iframe-input"
                          className="w-full"
                          value={`<iframe src="${latestShareUrl}" width="100%" height="640" loading="lazy" allowfullscreen></iframe>`}
                        />
                      </label>
                    </div>
                  )}

                  {activeShares.length > 0 && (
                    <div className="space-y-1.5 pt-1">
                      <small className="font-semibold">生效中的免登录分享令牌（{activeShares.length}）：</small>
                      {activeShares.map(s => (
                        <div key={s.id} className="db-share-item" data-testid={`active-share-${s.id}`}>
                          <div>
                            <strong>{s.id}</strong>
                            {s.label ? ` · ${s.label}` : ''}
                            <small className="block">
                              前缀 {s.tokenPrefix}... · 有效期至 {s.expiresAt.slice(0, 16).replace('T', ' ')}
                            </small>
                          </div>
                          <button
                            type="button"
                            className="ep-button"
                            data-testid={`revoke-share-btn-${s.id}`}
                            onClick={() => void handleRevokePublicShare(s.id)}
                          >
                            吊销链接
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
            <footer className="dw-row justify-between gap-2">
              <span>{statusMessage}</span>
              <div className="dw-row gap-2">
                <button
                  type="button"
                  className="ep-button"
                  onClick={() => onOpenPanel('')}
                >
                  关闭
                </button>
                <button
                  type="button"
                  className="ep-button ep-button--primary"
                  onClick={() => {
                    const link =
                      latestShareUrl ||
                      `${shareOrigin}/design?project=${projectId}&board=${activeBoard.id}&frame=${selectedFrame?.code ?? '1a'}`;
                    void copyToClipboard(link);
                    announce(`已复制链接：${link}`);
                    onOpenPanel('');
                  }}
                >
                  复制链接并关闭
                </button>
              </div>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 3: Mini Design Framework Spec Drawer (Grounded in Real Project Frameworks) */}
      {panel === 'spec' && (
        <BoardDialog open onOpenChange={open => !open && onOpenPanel('')}>
          <BoardDialogContent
            frame
            className="ep-dialog dw-board-dialog db-mini-spec-dialog"
            data-testid="board-spec-dialog"
          >
            <div className="db-dialog-frame-head">
              <BoardDialogTitle>迷你设计规范 · 色彩体系、字阶纪律与开放拓扑</BoardDialogTitle>
              <BoardDialogDescription>
                直接引入项目权威框架（CDS / MAP / LLMGW / 移动现场），点击色卡即复制变量，一键复制给智能体的框架约束提示词。
              </BoardDialogDescription>

              <div className="db-mini-spec-bar">
                <div className="db-mini-spec-tabs" role="tablist" aria-label="切换设计框架">
                  {availableSpecFrameworkIds.map(fwId => {
                    const prof = resolveFrameworkProfileById(fwId, frameworks);
                    return (
                      <button
                        key={fwId}
                        type="button"
                        role="tab"
                        className="db-dock-btn"
                        data-testid={`mini-spec-fw-${fwId}`}
                        aria-selected={specFrameworkId === fwId}
                        aria-pressed={specFrameworkId === fwId}
                        onClick={() => setSpecFrameworkId(fwId)}
                      >
                        <span>{prof.systemName || fwId}</span>
                      </button>
                    );
                  })}
                </div>
                <div className="dw-row gap-1.5">
                  <span className="db-topbar-tag" data-testid="mini-spec-tier-badge">
                    约束：{activeSpecTier.name}
                  </span>
                  <button
                    type="button"
                    className="ep-button ep-button--primary"
                    data-testid="mini-spec-copy-prompt-btn"
                    onClick={() => {
                      const colorsText = [
                        ...activeSpecProfile.primaryColors,
                        ...activeSpecProfile.neutralColors.slice(0, 4),
                      ]
                        .map(c => `${c.name}(${c.cssVar}: 浅色 ${c.lightHex} / 深色 ${c.darkHex})`)
                        .join('；');
                      const rulesText = activeSpecProfile.principles
                        .slice(0, 4)
                        .map(p => `${p.title}：${p.body}`)
                        .join('；');
                      const prompt = [
                      `请遵循 ${activeSpecProfile.id} (${activeSpecProfile.displayTitle}) [${activeSpecTier.name}约束] 设计此草稿画面：`,
                      `定位：${activeSpecProfile.humanRecognitionOneLiner}`,
                      `核心色彩：${colorsText}`,
                      `关键纪律：${rulesText}`,
                    ].join('\n');
                    void copyToClipboard(prompt);
                    announce(`已复制 ${activeSpecProfile.id} 迷你设计规范提示词`);
                    flashHud(activeSpecProfile.id, '已复制框架规范提示词');
                  }}
                >
                  <Copy size={14} />
                  复制规范提示词
                </button>
              </div>
            </div>
            </div>

            <div className="db-dialog-frame-body">
            <div className="db-mini-spec-soul">
              <div>
                <strong>{activeSpecProfile.displayTitle}</strong>
                <p className="db-mini-spec-oneliner">{activeSpecProfile.humanRecognitionOneLiner}</p>
              </div>
              <div className="db-mini-spec-keywords">
                {activeSpecProfile.aestheticKeywords.slice(0, 4).map(kw => (
                  <span key={kw} className="db-topbar-tag">{kw}</span>
                ))}
              </div>
            </div>

            <div className="db-mini-spec-section">
              <div className="dw-row justify-between">
                <strong>核心色彩令牌（点击复制 CSS 变量与色值）</strong>
                <small>{activeSpecTier.scopeBadge}</small>
              </div>
              <div className="db-mini-swatch-grid">
                {[
                  ...activeSpecProfile.primaryColors,
                  ...activeSpecProfile.neutralColors.slice(0, 4),
                  ...activeSpecProfile.semanticColors.slice(0, 3),
                ]
                  .filter(Boolean)
                  .slice(0, 9)
                  .map(swatch => (
                    <button
                      key={`${activeSpecProfile.id}-${swatch.cssVar}-${swatch.name}`}
                      type="button"
                      className="db-mini-swatch-btn"
                      data-testid={`mini-spec-swatch-${swatch.cssVar}`}
                      onClick={() => {
                        const snippet = `${swatch.cssVar} (${swatch.lightHex})`;
                        void copyToClipboard(snippet);
                        announce(`已复制色卡令牌：${snippet}`);
                        flashHud(swatch.lightHex, `已复制 ${swatch.name}`);
                      }}
                      title={`${swatch.use} · 点击复制 ${swatch.cssVar}`}
                    >
                      <span
                        className="db-mini-swatch-dot"
                        style={{ backgroundColor: swatch.lightHex }}
                        aria-hidden="true"
                      />
                      <span className="db-mini-swatch-copy">
                        <strong>{swatch.name}</strong>
                        <code>{swatch.lightHex}</code>
                      </span>
                    </button>
                  ))}
              </div>
            </div>

            <div className="db-export-grid">
              <div className="db-export-card">
                <strong>字阶与阅读层级速查</strong>
                <div className="db-mini-spec-list">
                  {activeSpecProfile.typeScale.slice(0, 5).map(row => (
                    <div key={row.role} className="db-mini-spec-row">
                      <span>{row.role}</span>
                      <code>{row.sizeWeight}</code>
                    </div>
                  ))}
                </div>
              </div>

              <div className="db-export-card">
                <strong>核心交互与门禁红线</strong>
                <div className="db-mini-spec-list">
                  {activeSpecProfile.principles.slice(0, 4).map(item => (
                    <div key={item.no + item.title} className="db-mini-spec-rule">
                      <strong>{item.title}</strong>
                      <small>{item.body}</small>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <details className="db-mini-spec-fold">
              <summary>展开画布快捷键与实时 JSON Canvas 1.0 拓扑</summary>
              <div className="db-export-grid pt-2">
                <div className="space-y-1.5">
                  <strong>实时 board.canvas (JSON Canvas Spec 1.0)</strong>
                  <pre className="db-code-pre" data-testid="live-json-canvas-manifest">
                    {jsonCanvasString}
                  </pre>
                </div>
                <div className="db-export-card">
                  <strong>画布手势与快捷键</strong>
                  <div className="space-y-1">
                    <div className="dw-row justify-between">
                      <span>触控板双指滑动 / 捏合</span>
                      <code>平移 · 缩放</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>Shift + 空白处拖拽</span>
                      <code>框选多张画框</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>适应屏幕 / 聚焦单帧</span>
                      <code>Shift+1 / Shift+2</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>复制深链 / 标准导出</span>
                      <code>Ctrl+L / Ctrl+Shift+E</code>
                    </div>
                    <div className="dw-row justify-between">
                      <span>全屏逐帧演示</span>
                      <code>Alt + P</code>
                    </div>
                  </div>
                </div>
              </div>
            </details>
            </div>

            <footer className="db-dialog-frame-foot dw-row justify-between">
              <small className="dw-muted">{statusMessage}</small>
              <button
                type="button"
                className="ep-button"
                data-testid="close-spec-dialog-btn"
                onClick={() => onOpenPanel('')}
              >
                关闭
              </button>
            </footer>
          </BoardDialogContent>
        </BoardDialog>
      )}

      {/* Dialog 7: Draft Sheets & Duplicate-Draft Merge */}
      {isSheetsDialogOpen && (
        <BoardDialog open onOpenChange={open => { if (!open && !sheetBusy) onOpenPanel(''); }}>
          <BoardDialogContent
            className="ep-dialog dw-board-dialog db-modal-paper"
            data-testid="board-sheets-dialog"
          >
            <div className="db-modal-head-row">
              <div className="min-w-0">
                <BoardDialogTitle>草稿纸张管理</BoardDialogTitle>
                <BoardDialogDescription>
                  同一主题在一份草稿内用多张「纸张」管理不同轮次或方案。
                </BoardDialogDescription>
              </div>
              <span className="db-modal-id-pill" title={`当前草稿编号 ${activeBoard.id}`}>
                {activeBoard.id}
              </span>
            </div>

            {canWrite && (
              <div className="db-modal-inline-title">
                <input
                  type="text"
                  className="flex-1 min-w-[14rem]"
                  aria-label="草稿标题"
                  data-testid="draft-title-edit-input"
                  value={draftTitleInput}
                  onChange={e => setDraftTitleInput(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') {
                      e.preventDefault();
                      handleSaveDraftTitle();
                    }
                  }}
                />
                <button
                  type="button"
                  className="ep-button"
                  data-testid="draft-title-save-btn"
                  disabled={!draftTitleInput.trim() || draftTitleInput.trim() === activeBoard.title}
                  onClick={handleSaveDraftTitle}
                >
                  <Check size={14} />
                  保存标题
                </button>
              </div>
            )}

            {sheetError && (
              <div className="dw-message ep-error" role="alert" data-testid="board-sheet-error">
                {sheetError}
              </div>
            )}

            <section className="db-modal-focus-zone">
              <div className="dw-row justify-between flex-wrap gap-2">
                <strong className="db-modal-section-title">纸张列表 · 共 {boardSheets.length} 页</strong>
                {canWrite && activeSheet && (
                  <button
                    type="button"
                    data-testid="sheet-duplicate-active-btn"
                    className="ep-button"
                    disabled={sheetBusy}
                    onClick={() => void handleCreateSheet(activeSheet.id)}
                    title="复制当前纸张的全部画面与排版，在新纸张上安全改稿"
                  >
                    <Copy size={14} />
                    复制当前纸张
                  </button>
                )}
              </div>

              {canWrite && (
                <div className="dw-row gap-2 flex-wrap">
                  <input
                    type="text"
                    className="flex-1 min-w-[12rem]"
                    data-testid="sheet-title-input"
                    placeholder={`新纸张名称（留空默认 ${defaultBoardSheetTitle(boardSheets.length)}）`}
                    value={newSheetTitleDraft}
                    onChange={e => setNewSheetTitleDraft(e.target.value)}
                    onKeyDown={e => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void handleCreateSheet();
                      }
                    }}
                  />
                  <button
                    type="button"
                    data-testid="sheet-create-blank-btn"
                    className="ep-button ep-button--primary"
                    disabled={sheetBusy}
                    onClick={() => void handleCreateSheet()}
                  >
                    <Plus size={14} />
                    {sheetBusy ? '创建中...' : '新增纸张'}
                  </button>
                </div>
              )}

              <div className="space-y-2">
                {boardSheets.map((sheet, idx) => {
                  const isCurrent = sheet.id === activeSheet?.id;
                  const isRenaming = renamingSheetId === sheet.id;
                  const framePreviewTitles = sheet.frames
                    .slice(0, 3)
                    .map((f, fIdx) => cleanFrameDisplayTitle(f.code, f.title, fIdx))
                    .filter(Boolean);
                  return (
                    <div
                      key={sheet.id}
                      className={`db-share-item${isCurrent ? ' db-share-item--active' : ''}`}
                      data-testid={`board-sheet-row-${sheet.id}`}
                    >
                      <div className="space-y-0.5 min-w-0 flex-1">
                        <div className="dw-row gap-2 flex-wrap">
                          <span className="db-frame-code">{String(idx + 1).padStart(2, '0')}</span>
                          {isRenaming ? (
                            <span className="dw-row gap-1">
                              <input
                                type="text"
                                data-testid={`sheet-rename-input-${sheet.id}`}
                                value={renameSheetDraft}
                                onChange={e => setRenameSheetDraft(e.target.value)}
                                onKeyDown={e => {
                                  if (e.key === 'Enter') {
                                    e.preventDefault();
                                    void handleRenameSheet(sheet.id);
                                  }
                                  if (e.key === 'Escape') setRenamingSheetId(null);
                                }}
                              />
                              <button
                                type="button"
                                className="ep-button ep-button--primary"
                                data-testid={`sheet-rename-confirm-${sheet.id}`}
                                disabled={sheetBusy}
                                onClick={() => void handleRenameSheet(sheet.id)}
                              >
                                保存
                              </button>
                              <button
                                type="button"
                                className="ep-button"
                                onClick={() => setRenamingSheetId(null)}
                              >
                                取消
                              </button>
                            </span>
                          ) : (
                            <strong>{cleanBoardSheetTitle(sheet.title, idx)}</strong>
                          )}
                          {isCurrent && <span className="db-modal-active-pill">当前查看</span>}
                          <small className="dw-muted">{sheet.frames.length} 屏画面</small>
                        </div>
                        {framePreviewTitles.length > 0 && (
                          <small className="block dw-muted truncate">
                            {framePreviewTitles.join(' · ')}
                            {sheet.frames.length > 3 ? ` 等 ${sheet.frames.length} 屏` : ''}
                          </small>
                        )}
                      </div>
                      <div className="dw-row gap-1.5 shrink-0">
                        {!isCurrent && (
                          <button
                            type="button"
                            className="ep-button ep-button--primary"
                            data-testid={`sheet-activate-btn-${sheet.id}`}
                            disabled={sheetBusy}
                            onClick={() => void handleActivateSheet(sheet.id)}
                          >
                            切换至此纸
                          </button>
                        )}
                        {canWrite && !isRenaming && (
                          <button
                            type="button"
                            className="ep-button"
                            data-testid={`sheet-rename-btn-${sheet.id}`}
                            disabled={sheetBusy}
                            onClick={() => {
                              setRenamingSheetId(sheet.id);
                              setRenameSheetDraft(sheet.title);
                            }}
                          >
                            <Edit3 size={13} />
                            改名
                          </button>
                        )}
                        {canWrite && (
                          <button
                            type="button"
                            className="ep-button"
                            data-testid={`sheet-copy-btn-${sheet.id}`}
                            disabled={sheetBusy}
                            onClick={() => void handleCreateSheet(sheet.id, `${sheet.title}（副本）`)}
                          >
                            <Copy size={13} />
                            复制
                          </button>
                        )}
                        {canWrite && boardSheets.length > 1 && (
                          <button
                            type="button"
                            className="ep-button"
                            data-testid={`sheet-delete-btn-${sheet.id}`}
                            disabled={sheetBusy}
                            onClick={() => void handleDeleteSheetById(sheet.id)}
                          >
                            <Trash2 size={13} />
                            删除
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {canWrite && onMergeDraft && otherMergeableDrafts.length > 0 && (
              <details className="db-advanced-fold">
                <summary>归并其他重复草稿为新纸张</summary>
                <div className="db-advanced-fold-body space-y-2.5 pt-2.5">
                  <small className="block dw-muted">将另一份同题草稿的全部画面无损并入当前草稿</small>
                  <div className="dw-row gap-2 flex-wrap">
                    <select
                      aria-label="选择待并入的草稿"
                      data-testid="merge-source-draft-select"
                      className="flex-1 min-w-[14rem]"
                      value={mergeSourceBoardId}
                      onChange={e => setMergeSourceBoardId(e.target.value)}
                    >
                      <option value="">选择要并入当前草稿的其他草稿...</option>
                      {otherMergeableDrafts.map(other => (
                        <option key={other.id} value={other.id}>
                          {other.id} · {other.title}（{other.totalFrameCount ?? other.frames.length} 屏）
                        </option>
                      ))}
                    </select>
                    <label className="dw-row gap-1.5">
                      <input
                        type="checkbox"
                        data-testid="merge-delete-source-checkbox"
                        checked={mergeDeleteSource}
                        onChange={e => setMergeDeleteSource(e.target.checked)}
                      />
                      <span>并入后删除原重复草稿</span>
                    </label>
                    <button
                      type="button"
                      data-testid="merge-draft-submit-btn"
                      className="ep-button"
                      disabled={!mergeSourceBoardId || sheetBusy}
                      onClick={() => void handleMergeOtherDraft()}
                    >
                      并入为新纸张
                    </button>
                  </div>
                </div>
              </details>
            )}

            <footer className="dw-row justify-between gap-2 pt-1">
              <div className="dw-row gap-2">
                {canWrite && onDeleteBoard && !confirmDeleteDraft && (
                  <button
                    type="button"
                    className="db-modal-danger-link"
                    data-testid="draft-delete-trigger-btn"
                    onClick={() => setConfirmDeleteDraft(true)}
                  >
                    <Trash2 size={14} />
                    删除此草稿
                  </button>
                )}
                {canWrite && onDeleteBoard && confirmDeleteDraft && (
                  <>
                    <button
                      type="button"
                      className="ep-button ep-button--primary"
                      data-testid="draft-delete-confirm-btn"
                      disabled={sheetBusy}
                      onClick={() => void handleConfirmDeleteCurrentDraft()}
                    >
                      确认删除 {activeBoard.id}
                    </button>
                    <button
                      type="button"
                      className="ep-button"
                      disabled={sheetBusy}
                      onClick={() => setConfirmDeleteDraft(false)}
                    >
                      取消
                    </button>
                  </>
                )}
              </div>
              <button type="button" className="ep-button" disabled={sheetBusy} onClick={() => onOpenPanel('')}>
                关闭
              </button>
            </footer>
          </BoardDialogContent>
        </BoardDialog>
      )}

      {/* Dialog 8: Unified Local HTML/ZIP + MAP Web Hosting Direct Import */}
      {panel === 'import' && (
        <BoardDialog open onOpenChange={open => { if (!open && !mapBusy) onOpenPanel(''); }}>
          <BoardDialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-import-dialog"
          >
            <BoardDialogTitle>导入 HTML 画面或从 MAP 网页托管直连导入</BoardDialogTitle>
            <BoardDialogDescription>
              支持本地单文件 .html、便携草稿 .dc.html、多文件 .zip 包，或直接从 MAP 平台的「网页托管」通过分享链接 / 访问密钥一键导入画框到当前纸张，保持既有画面坐标不变。
            </BoardDialogDescription>

            <div className="dw-segments" role="tablist" aria-label="选择导入来源">
              <button
                type="button"
                role="tab"
                data-testid="import-tab-local"
                aria-selected={importTab === 'local'}
                aria-pressed={importTab === 'local'}
                onClick={() => setImportTab('local')}
              >
                <FileCode2 size={15} />
                本地 HTML / .dc.html / .zip
              </button>
              <button
                type="button"
                role="tab"
                data-testid="import-tab-map"
                aria-selected={importTab === 'map'}
                aria-pressed={importTab === 'map'}
                onClick={() => setImportTab('map')}
              >
                <Globe size={15} />
                从 MAP 网页托管导入
              </button>
            </div>

            {importTab === 'local' ? (
              <div className="space-y-3 py-2">
                <label className="db-dropzone cursor-pointer" data-testid="board-local-import-dropzone">
                  <span className="font-semibold">
                    点击选择或直接将 .html / .dc.html / .zip / .canvas 文件拖入画布
                  </span>
                  <small>
                    新增画面将自动排入下一个双排网格空位，绝不打乱你已摆好的既有画面坐标；同源 .dc.html 或 .zip 支持按帧无损合并更新。
                  </small>
                  <input
                    type="file"
                    className="sr-only"
                    data-testid="board-dialog-file-input"
                    accept=".html,.htm,.dc.html,.canvas,.json,.zip"
                    multiple
                    onChange={event => {
                      if (event.target.files?.length) {
                        const picked = Array.from(event.target.files);
                        event.target.value = '';
                        void ingestImportedFiles(picked).then(() => onOpenPanel(''));
                      }
                    }}
                  />
                </label>
                {importIssue && (
                  <div className="dw-message ep-error" role="alert">
                    {importIssue}
                  </div>
                )}
              </div>
            ) : (
              <div className="space-y-3 py-2">
                <div className="dw-row justify-between flex-wrap gap-2">
                  <div className="dw-segments" aria-label="MAP 网页托管导入方式">
                    <button
                      type="button"
                      data-testid="map-mode-share"
                      aria-pressed={mapMode === 'share'}
                      onClick={() => {
                        setMapMode('share');
                        setMapIssue('');
                      }}
                    >
                      分享链接直导（免密钥）
                    </button>
                    <button
                      type="button"
                      data-testid="map-mode-apikey"
                      aria-pressed={mapMode === 'apikey'}
                      onClick={() => {
                        setMapMode('apikey');
                        setMapIssue('');
                      }}
                    >
                      浏览我的托管站点（sk-ak 密钥）
                    </button>
                  </div>
                </div>

                {mapMode === 'share' ? (
                  <div className="db-export-card space-y-2.5">
                    <label className="block space-y-1">
                      <span className="font-semibold">MAP 网页托管分享链接（/s/wp/...）</span>
                      <input
                        type="url"
                        className="w-full"
                        data-testid="map-share-url-input"
                        placeholder="粘贴完整分享链接，例如 https://map.example.com/s/wp/abc123xyz"
                        value={mapShareUrl}
                        onChange={e => {
                          setMapShareUrl(e.target.value);
                          setMapSharePreview(null);
                        }}
                      />
                    </label>
                    <div className="dw-row gap-2 flex-wrap">
                      <input
                        type="password"
                        className="flex-1 min-w-[11rem]"
                        data-testid="map-share-password-input"
                        placeholder="访问提取码（公开分享链接留空即可）"
                        value={mapSharePassword}
                        onChange={e => setMapSharePassword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ep-button"
                        data-testid="map-inspect-share-btn"
                        disabled={mapBusy || !mapShareUrl.trim()}
                        onClick={() => void handleInspectMapShare()}
                      >
                        解析预览
                      </button>
                      <button
                        type="button"
                        className="ep-button ep-button--primary"
                        data-testid="map-import-share-submit-btn"
                        disabled={mapBusy || !mapShareUrl.trim() || !onImportFromMap}
                        onClick={() => void handleImportMapShare()}
                      >
                        {mapBusy ? '正在导入...' : '一键导入到当前纸张'}
                      </button>
                    </div>
                    {mapSharePreview && (
                      <div className="db-share-item" data-testid="map-share-preview-card">
                        <div>
                          <strong>{mapSharePreview.title}</strong>
                          <small className="block dw-muted">
                            包含 {mapSharePreview.sites?.length || 1} 个托管网页
                            {mapSharePreview.sites?.length
                              ? `：${mapSharePreview.sites.map(p => p.title).join('、')}`
                              : ''}
                          </small>
                        </div>
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="db-export-card space-y-2.5">
                    <div className="dw-row gap-2 flex-wrap">
                      <label className="block flex-1 min-w-[12rem] space-y-1">
                        <span className="font-semibold">MAP 平台地址</span>
                        <input
                          type="url"
                          className="w-full"
                          data-testid="map-origin-input"
                          placeholder="例如 https://map.example.com"
                          value={mapOrigin}
                          onChange={e => rememberMapOrigin(e.target.value)}
                        />
                      </label>
                      <label className="block flex-1 min-w-[13rem] space-y-1">
                        <span className="font-semibold">MAP 网页托管访问密钥</span>
                        <input
                          type="password"
                          className="w-full"
                          data-testid="map-access-key-input"
                          placeholder="sk-ak-...（仅用于本次服务端拉取，不落盘明文）"
                          value={mapAccessKey}
                          onChange={e => setMapAccessKey(e.target.value)}
                        />
                      </label>
                    </div>
                    <div className="dw-row gap-2 flex-wrap">
                      <input
                        type="text"
                        className="flex-1 min-w-[11rem]"
                        data-testid="map-keyword-input"
                        placeholder="按标题或文件夹筛选（可选）"
                        value={mapKeyword}
                        onChange={e => setMapKeyword(e.target.value)}
                      />
                      <button
                        type="button"
                        className="ep-button"
                        data-testid="map-list-pages-btn"
                        disabled={mapBusy || !mapAccessKey.trim() || !onImportFromMap}
                        onClick={() => void handleListMapPages()}
                      >
                        {mapBusy ? '读取中...' : '读取托管列表'}
                      </button>
                      <button
                        type="button"
                        className="ep-button ep-button--primary"
                        data-testid="map-import-pages-submit-btn"
                        disabled={mapBusy || !mapSelectedIds.length || !onImportFromMap}
                        onClick={() => void handleImportSelectedMapPages()}
                      >
                        {mapBusy ? '导入中...' : `导入选中网页 (${mapSelectedIds.length})`}
                      </button>
                    </div>
                    {mapPages.length > 0 && (
                      <div className="db-map-site-list" data-testid="map-hosted-pages-list">
                        {mapPages.map(page => {
                          const checked = mapSelectedIds.includes(page.siteId);
                          return (
                            <label key={page.siteId} className="db-map-site-row">
                              <input
                                type="checkbox"
                                data-testid={`map-site-checkbox-${page.siteId}`}
                                checked={checked}
                                onChange={e =>
                                  setMapSelectedIds(prev =>
                                    e.target.checked
                                      ? [...prev, page.siteId]
                                      : prev.filter(id => id !== page.siteId),
                                  )
                                }
                              />
                              <div className="min-w-0 flex-1">
                                <strong className="block truncate">{page.title}</strong>
                                <small className="block truncate dw-muted">
                                  {page.folder ? `目录：${page.folder} · ` : ''}
                                  {page.siteId}
                                </small>
                              </div>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}

                {mapIssue && (
                  <div className="dw-message ep-error" role="alert" data-testid="map-import-error">
                    {mapIssue}
                  </div>
                )}
              </div>
            )}

            <AgentAssistBar
              projectId={projectId}
              task="import-frames"
              boardId={activeBoard.id}
              title="让 Agent 帮你采集或生成新画面并推送到此草稿"
              summary="复制提示词交给 Agent：接入 CDS 后自动向你采集 HTML 文件或生成画面，追加到当前草稿。"
              testId="import-dialog-agent-assist-btn"
            />

            <footer className="dw-row justify-end">
              <button type="button" className="ep-button" disabled={mapBusy} onClick={() => onOpenPanel('')}>
                关闭
              </button>
            </footer>
          </BoardDialogContent>
        </BoardDialog>
      )}

      {/* Dialog 4: Structured Claude-Design-Style Sticky Note Editor */}
      {editingNote && (
        <Dialog
          open
          onOpenChange={open => {
            if (!open) {
              setEditingNote(null);
              if (panel === 'note') onOpenPanel('');
            }
          }}
        >
          <DialogContent className="ep-dialog dw-board-dialog" data-testid="board-note-dialog">
            <DialogTitle>编辑方案说明便签（JSON Canvas 1.0 标准文本节点）</DialogTitle>
            <DialogDescription>
              采用「定义 / 做法 / 代价」三段式结构化说明，帮助评审人在 3 秒内看懂每个方向的取舍。
            </DialogDescription>
            <div className="space-y-2.5 py-2">
              <div className="dw-row gap-2">
                <label className="block flex-1 space-y-1">
                  <span className="font-semibold">便签标题</span>
                  <input
                    type="text"
                    className="w-full"
                    data-testid="note-title-input"
                    value={editingNote.title}
                    onChange={e => setEditingNote({ ...editingNote, title: e.target.value })}
                  />
                </label>
              </div>
              <label className="block space-y-1">
                <span className="font-semibold">定义（这块屏幕本质是什么）</span>
                <input
                  type="text"
                  className="w-full"
                  data-testid="note-definition-input"
                  value={editingNote.definition ?? ''}
                  onChange={e => setEditingNote({ ...editingNote, definition: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-semibold">做法（核心信息层级怎么排的）</span>
                <input
                  type="text"
                  className="w-full"
                  data-testid="note-approach-input"
                  value={editingNote.approach ?? ''}
                  onChange={e => setEditingNote({ ...editingNote, approach: e.target.value })}
                />
              </label>
              <label className="block space-y-1">
                <span className="font-semibold">代价（已知边界与牺牲了什么）</span>
                <input
                  type="text"
                  className="w-full"
                  data-testid="note-tradeoff-input"
                  value={editingNote.tradeoff ?? ''}
                  onChange={e => setEditingNote({ ...editingNote, tradeoff: e.target.value })}
                />
              </label>
            </div>
            <footer className="dw-row justify-between pt-2">
              <button
                type="button"
                className="ep-button"
                onClick={() => removeNote(editingNote.id)}
              >
                <Trash2 size={14} />
                删除便签
              </button>
              <div className="dw-row gap-2">
                <button
                  type="button"
                  className="ep-button"
                  onClick={() => {
                    setEditingNote(null);
                    if (panel === 'note') onOpenPanel('');
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="save-note-btn"
                  className="ep-button ep-button--primary"
                  onClick={saveEditingNote}
                >
                  <Check size={14} />
                  保存便签
                </button>
              </div>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 5: Single-Frame Rename / Resize / Duplicate / Delete */}
      {editingFrame && (
        <Dialog
          open
          onOpenChange={open => {
            if (!open) {
              setEditingFrame(null);
              if (panel === 'frame-edit') onOpenPanel('');
            }
          }}
        >
          <DialogContent
            className="ep-dialog dw-board-dialog"
            data-testid="board-frame-edit-dialog"
          >
            <DialogTitle>编辑画框属性（支持单帧改名、精确宽高、复制变体与删除）</DialogTitle>
            <DialogDescription>
              也可以直接在画布上按住画框右下角拉伸手柄无级调整视口宽高。
            </DialogDescription>
            <div className="space-y-3 py-2">
              <div className="dw-row gap-2">
                <label className="block w-28 space-y-1">
                  <span className="font-semibold">画框代号</span>
                  <input
                    type="text"
                    className="w-full"
                    data-testid="edit-frame-code-input"
                    value={editingFrame.code}
                    onChange={e => setEditingFrame({ ...editingFrame, code: e.target.value })}
                  />
                </label>
                <label className="block flex-1 space-y-1">
                  <span className="font-semibold">画框标题</span>
                  <input
                    type="text"
                    className="w-full"
                    data-testid="edit-frame-title-input"
                    value={editingFrame.title}
                    onChange={e => setEditingFrame({ ...editingFrame, title: e.target.value })}
                  />
                </label>
              </div>
              <div className="dw-row gap-2">
                <label className="block flex-1 space-y-1">
                  <span className="font-semibold">视口宽度 (px)</span>
                  <input
                    type="number"
                    min={240}
                    max={2560}
                    className="w-full"
                    value={editingFrame.width}
                    onChange={e =>
                      setEditingFrame({ ...editingFrame, width: Number(e.target.value) || 375 })
                    }
                  />
                </label>
                <label className="block flex-1 space-y-1">
                  <span className="font-semibold">视口高度 (px)</span>
                  <input
                    type="number"
                    min={240}
                    max={2400}
                    className="w-full"
                    value={editingFrame.height}
                    onChange={e =>
                      setEditingFrame({ ...editingFrame, height: Number(e.target.value) || 660 })
                    }
                  />
                </label>
              </div>
              {(() => {
                const savedFrame = activeBoard.frames.find(f => f.id === editingFrame.id) ?? editingFrame;
                const initSz = getFrameInitialSize(savedFrame);
                if (editingFrame.width === initSz.width && editingFrame.height === initSz.height) {
                  return null;
                }
                return (
                  <div className="dw-row justify-end">
                    <button
                      type="button"
                      className="ep-button"
                      data-testid="edit-modal-reset-size-btn"
                      onClick={() =>
                        setEditingFrame({
                          ...editingFrame,
                          width: initSz.width,
                          height: initSz.height,
                        })
                      }
                    >
                      <RotateCcw size={13} />
                      还原原始尺寸（{initSz.width}×{initSz.height}）
                    </button>
                  </div>
                );
              })()}
            </div>
            <footer className="dw-row justify-between pt-2 flex-wrap gap-2">
              <div className="dw-row gap-2">
                <button
                  type="button"
                  className="ep-button"
                  data-testid="duplicate-frame-btn"
                  onClick={() => duplicateFrame(editingFrame)}
                >
                  <Copy size={14} />
                  复制为衍生变体
                </button>
                {activeBoard.frames.length > 1 && (
                  <button
                    type="button"
                    className="ep-button"
                    data-testid="delete-frame-btn"
                    onClick={() => deleteSingleFrame(editingFrame.id)}
                  >
                    <Trash2 size={14} />
                    删除此帧
                  </button>
                )}
              </div>
              <div className="dw-row gap-2">
                <button
                  type="button"
                  className="ep-button"
                  onClick={() => {
                    setEditingFrame(null);
                    if (panel === 'frame-edit') onOpenPanel('');
                  }}
                >
                  取消
                </button>
                <button
                  type="button"
                  data-testid="save-frame-edit-btn"
                  className="ep-button ep-button--primary"
                  onClick={saveEditingFrame}
                >
                  <Edit3 size={14} />
                  保存修改
                </button>
              </div>
            </footer>
          </DialogContent>
        </Dialog>
      )}

      {/* Dialog 6: Frame-Level Review Comments, Upvotes & Winner -> Formal Requirement */}
      {frameReviewDialogNode}
    </section>
  );

  return boardSectionNode;
}

export function DesignBoardCreateDialog({
  projectId,
  existingIds = [],
  systems,
  teams = [],
  actorLabel = '团队成员',
  actorId = 'member',
  onImportFromMap,
  onClose,
  onCreated,
}: {
  projectId: string;
  existingIds?: string[];
  systems: DesignSystem[];
  teams?: DesignTeamGroup[];
  actorLabel?: string;
  actorId?: string;
  onImportFromMap?: (payload: Record<string, unknown>) => Promise<Record<string, unknown>>;
  onClose: () => void;
  onCreated: (board: DesignBoardEntry) => void | Promise<void>;
}) {
  const [title, setTitle] = useState('');
  void teams;
  const [scopePair, setScopePair] = useState('__root__');
  const [tagsInput, setTagsInput] = useState('');
  const [sourceMode, setSourceMode] = useState<'local' | 'map'>('local');
  const [mapShareUrl, setMapShareUrl] = useState('');
  const [mapSharePassword, setMapSharePassword] = useState('');
  const [uploadedFileNames, setUploadedFileNames] = useState<string[]>([]);
  const [uploadedFrames, setUploadedFrames] = useState<DesignBoardFrame[] | null>(null);
  const [uploadedNotes, setUploadedNotes] = useState<DesignBoardNote[] | undefined>(undefined);
  const [uploadedEdges, setUploadedEdges] = useState<DesignBoardEdge[] | undefined>(undefined);
  const [dragActive, setDragActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [createError, setCreateError] = useState('');

  const preferredLayout = useMemo(() => readPreferredBoardLayout('grid'), []);

  const ingestCreateFileList = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    setCreateError('');
    setUploadedFileNames(list.map(f => f.name));
    const parsedBundles: ParsedPortableBoard[] = [];
    let totalFramesSoFar = 0;
    for (const file of list) {
      if (file.name.toLowerCase().endsWith('.zip')) {
        const parsedZip = await parseBoardZipBytes(
          new Uint8Array(await file.arrayBuffer()),
          file.name,
          totalFramesSoFar,
        );
        parsedBundles.push(parsedZip);
        totalFramesSoFar += parsedZip.frames.length;
        continue;
      }
      const content = await file.text();
      const parsed = parsePortableDcHtml(content, file.name, totalFramesSoFar);
      parsedBundles.push(parsed);
      totalFramesSoFar += parsed.frames.length;
    }
    const {
      title: autoTitle,
      frames: collected,
      notes: collectedNotes,
      edges: collectedEdges,
    } = mergeParsedPortableBoards(parsedBundles);
    if (!title.trim()) {
      const fallbackFileTitle = list[0]!.name.replace(/\.(?:dc\.html|html?|zip)$/i, '');
      setTitle(autoTitle || fallbackFileTitle);
    }
    if (collected.length) {
      const arranged = arrangeBoardFrames(
        collected,
        preferredLayout,
        collectedNotes.length > 0,
        collectedNotes,
      );
      setUploadedFrames(arranged);
      setUploadedNotes(collectedNotes.length ? alignNotesToFrames(arranged, collectedNotes) : []);
      setUploadedEdges(collectedEdges);
    }
  };

  const handleCreateFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    if (!event.target.files?.length) return;
    await ingestCreateFileList(event.target.files);
  };

  const commitCreate = async () => {
    setSubmitting(true);
    setCreateError('');
    try {
      const [systemId, moduleId] = scopePair.split('::');
      const scope: DesignModuleRef | undefined =
        scopePair !== '__root__' && systemId && moduleId ? { systemId, moduleId } : undefined;
      const modName =
        scopePair === '__root__'
          ? '未分组'
          : (systems.find(s => s.id === systemId)?.modules.find(m => m.id === moduleId)?.name ??
            '未分组');

      let framesToUse = uploadedFrames;
      let resolvedTitle = title.trim();
      if (sourceMode === 'map' && mapShareUrl.trim() && onImportFromMap) {
        const mapRes = await onImportFromMap({
          action: 'import-share',
          shareUrl: mapShareUrl.trim(),
          ...(mapSharePassword.trim() ? { password: mapSharePassword.trim() } : {}),
        });
        const importedFrames = Array.isArray(mapRes?.frames)
          ? (mapRes.frames as Array<{ code: string; title: string; file: string; html: string; width: number; height: number }>)
          : [];
        if (!importedFrames.length) {
          throw new Error('未能从该 MAP 网页托管链接读取到 HTML 画面');
        }
        const shareMeta = (mapRes?.share as Record<string, unknown> | undefined) ?? {};
        if (!resolvedTitle && typeof shareMeta.title === 'string' && shareMeta.title.trim()) {
          resolvedTitle = shareMeta.title.trim();
        }
        framesToUse = arrangeBoardFrames(
          importedFrames.map((f, idx) => ({
            id: `map-frame-${idx + 1}`,
            code: f.code || `1${String.fromCharCode(97 + (idx % 26))}`,
            title: f.title || `托管网页 ${idx + 1}`,
            file: f.file || `hosted-${idx + 1}.html`,
            x: 0,
            y: 0,
            width: f.width || 1280,
            height: f.height || 800,
            html: f.html,
          })),
          preferredLayout,
          false,
        );
      }

      const known = new Set(existingIds.map(v => v.toUpperCase()));
      let nextId = `BRD-${Math.random().toString(16).slice(2, 8).toUpperCase()}`;
      while (known.has(nextId)) {
        nextId = `BRD-${Math.random().toString(16).slice(2, 8).toUpperCase()}`;
      }
      const now = new Date().toISOString();
      const frames: DesignBoardFrame[] = framesToUse ?? [];
      const cleanTags = sanitizeBoardTags(tagsInput);
      const created: DesignBoardEntry = {
        id: nextId,
        projectId,
        title: resolvedTitle || '未命名草稿',
        ...(scope ? { scope } : {}),
        group: modName,
        createdAt: now,
        updatedAt: now,
        author: { id: actorId, label: actorLabel, kind: 'human' },
        visibility: 'team',
        ownerId: actorId,
        ownerLabel: actorLabel,
        ...(cleanTags.length ? { tags: cleanTags } : {}),
        defaultLayout: preferredLayout,
        deviceHint: frames.length ? summarizeBoardDeviceHint(frames) : '空白草稿画布',
        ...(uploadedNotes?.length ? { notes: uploadedNotes } : {}),
        ...(uploadedEdges?.length ? { edges: uploadedEdges } : {}),
        frames,
      };
      await onCreated(created);
    } catch (err) {
      setCreateError(err instanceof Error ? err.message : '新建设计草稿失败，请检查输入内容后重试');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open onOpenChange={open => !open && onClose()}>
      <DialogContent className="ep-dialog dw-board-dialog db-modal-paper" data-testid="new-board-dialog">
        <div className="dw-row gap-2.5">
          <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
          <div className="min-w-0">
            <DialogTitle>新建 / 上传草稿</DialogTitle>
            <DialogDescription>
              拖入 HTML 或 ZIP 即可立即进入全屏画布，留空名称会自动识别。
            </DialogDescription>
          </div>
        </div>
        <div className="space-y-3.5 pt-1">
          {sourceMode === 'local' ? (
            <label
              className="db-dropzone db-dropzone--hero cursor-pointer"
              data-testid="new-board-dropzone"
              data-active={dragActive || undefined}
              onDragOver={event => { event.preventDefault(); setDragActive(true); }}
              onDragLeave={() => setDragActive(false)}
              onDrop={event => {
                event.preventDefault();
                setDragActive(false);
                if (event.dataTransfer?.files?.length) {
                  void ingestCreateFileList(event.dataTransfer.files).catch(err => {
                    setCreateError(err instanceof Error ? err.message : '解析导入文件失败，请检查文件格式');
                  });
                }
              }}
            >
              <span className="db-dropzone-badge" aria-hidden="true">
                <Upload size={18} />
              </span>
              <strong className="db-dropzone-title">
                {uploadedFrames?.length
                  ? `已载入 ${uploadedFrames.length} 张 HTML（${uploadedFileNames.join('、')}）`
                  : '拖入或点击选择 HTML / ZIP 文件'}
              </strong>
              <small className="dw-muted">
                {uploadedFrames?.length
                  ? '点击下方「一步创建草稿」立即打开全屏画布'
                  : '支持多屏批量导入；留空则直接创建空白草稿画布'}
              </small>
              <input
                type="file"
                className="sr-only"
                accept=".html,.htm,.dc.html,.zip,text/html,application/zip"
                multiple
                onChange={event => {
                  void handleCreateFiles(event).catch(err => {
                    setCreateError(err instanceof Error ? err.message : '解析导入文件失败，请检查文件格式');
                  });
                }}
              />
            </label>
          ) : (
            <div className="db-modal-focus-zone space-y-2.5" data-testid="new-board-map-share-box">
              <label className="block space-y-1">
                <span className="font-semibold">MAP 网页托管分享链接（/s/wp/...）</span>
                <input
                  type="url"
                  className="w-full"
                  data-testid="new-board-map-share-input"
                  placeholder="粘贴 MAP 网页托管分享链接，创建后直接导入全部网页"
                  value={mapShareUrl}
                  onChange={e => setMapShareUrl(e.target.value)}
                />
              </label>
              <input
                type="password"
                className="w-full"
                placeholder="访问提取码（公开分享留空）"
                value={mapSharePassword}
                onChange={e => setMapSharePassword(e.target.value)}
              />
            </div>
          )}

          <label className="block space-y-1">
            <span className="db-modal-label">名称（可选）</span>
            <input
              type="text"
              data-testid="new-board-title-input"
              className="w-full"
              placeholder="输入草稿名称（留空自动取 HTML 标题或文件名）"
              value={title}
              onChange={event => setTitle(event.target.value)}
            />
          </label>

          <details className="db-advanced-fold">
            <summary>更多分类与导入方式（归属目录、#标签、从 MAP 网页托管导入）</summary>
            <div className="db-advanced-fold-body space-y-2.5 pt-2.5">
              <div className="dw-segments" role="tablist" aria-label="初始画面来源">
                <button
                  type="button"
                  role="tab"
                  data-testid="create-board-source-local"
                  aria-pressed={sourceMode === 'local'}
                  onClick={() => setSourceMode('local')}
                >
                  本地 HTML 或空白草稿
                </button>
                <button
                  type="button"
                  role="tab"
                  data-testid="create-board-source-map"
                  aria-pressed={sourceMode === 'map'}
                  onClick={() => setSourceMode('map')}
                >
                  从 MAP 网页托管导入
                </button>
              </div>
              <div className="dw-row gap-2 flex-wrap">
                <label className="block flex-1 min-w-[13rem] space-y-1">
                  <span className="font-semibold">归属目录（后续可随时拖拽移动）</span>
                  <select
                    className="w-full"
                    value={scopePair}
                    onChange={event => setScopePair(event.target.value)}
                  >
                    <option value="__root__">外层根目录（不进子文件夹）</option>
                    {systems.flatMap(sys =>
                      sys.modules.map(mod => (
                        <option key={`${sys.id}::${mod.id}`} value={`${sys.id}::${mod.id}`}>
                          {sys.name} / {mod.name}
                        </option>
                      )),
                    )}
                  </select>
                </label>
                <label className="block flex-1 min-w-[13rem] space-y-1">
                  <span className="font-semibold">专题标签（可选）</span>
                  <input
                    type="text"
                    data-testid="new-board-tags-input"
                    className="w-full"
                    placeholder="逗号分隔，例如：#移动端, #首屏改版"
                    value={tagsInput}
                    onChange={event => setTagsInput(event.target.value)}
                  />
                </label>
              </div>
            </div>
          </details>

          {createError && (
            <div className="dw-message ep-error" role="alert" data-testid="new-board-error">
              {createError}
            </div>
          )}

          <AgentAssistBar
            projectId={projectId}
            task="create-draft"
            title="让 Agent 帮你采集本地 HTML 或直接画出草稿"
            summary="复制发给 Claude Code 或 Codex：自动接入整个 CDS（免申请设计发布权），采集文件或按你的描述生成多方案草稿。"
            testId="new-board-agent-assist-btn"
          />

          <footer className="dw-row justify-end gap-2 pt-1">
            <button type="button" className="ep-button" disabled={submitting} onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              data-testid="submit-new-board-btn"
              className="ep-button ep-button--primary"
              disabled={submitting || (sourceMode === 'map' && !mapShareUrl.trim())}
              onClick={() => void commitCreate()}
            >
              {submitting ? '正在创建...' : '一步创建草稿'}
            </button>
          </footer>
        </div>
      </DialogContent>
    </Dialog>
  );
}
