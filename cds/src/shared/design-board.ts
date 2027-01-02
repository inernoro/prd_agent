/* CDS 设计草稿（类 Figma 多纸张 / 多 HTML 2D 画布）共享契约、高保真沙箱画面模板与国际开放标准转换器
 * 对齐开放标准：
 * 1. JSON Canvas Spec 1.0 (https://jsoncanvas.org) — 空间节点 (x, y, width, height) 与 file 引用
 * 2. Claude Design Portable .dc.html — 单文件自包含多画框离线可交互 HTML 包（双向无损导入导出）
 * 3. W3C Design Tokens Community Group (DTCG 2025.10) — $type / $value 标准设计令牌导出
 */
import { cdsHoleImage } from './cds-hole.js';
import type { DesignEntry, DesignScope } from './design-workspace.js';

export type DesignBoardTemplateKind =
  | 'mob-1a'
  | 'mob-1b'
  | 'mob-1c'
  | 'mob-1d'
  | 'mob-1e'
  | 'gw-split'
  | 'gw-matrix'
  | 'cds-tree'
  | 'cds-table'
  | 'cds-lanes';

export interface DesignBoardActorBrief {
  id: string;
  label: string;
  kind?: 'human' | 'agent';
}

export interface DesignBoardFrameVote {
  actorId: string;
  label: string;
  votedAt: string;
}

/** An authored edit is data, independent from the short comment used in lists. */
export type BoardVisualPatch = { tweaks: BoardVisualTweakItem[]; intentNote?: string };

export interface DesignBoardFrameComment {
  visualPatch?: BoardVisualPatch;
  id: string;
  actorId: string;
  label: string;
  body: string;
  createdAt: string;
}

export type DesignBoardFrameArchetype =
  | 'sidebar-table'
  | 'split-drawer'
  | 'mobile-cards'
  | 'kpi-dashboard'
  | 'form-flow'
  | 'editorial';

export interface DesignBoardFramePreviewMeta {
  bg?: string;
  surface?: string;
  accent?: string;
  ink?: string;
  dark?: boolean;
  archetype?: DesignBoardFrameArchetype;
  headings?: string[];
}

export type DesignBoardCompareRole = 'before' | 'after';

export interface DesignBoardComparePair {
  id: string;
  group: string;
  label: string;
  before: DesignBoardFrame;
  after: DesignBoardFrame;
  source: 'explicit' | 'inferred';
  index: number;
}

export interface DesignBoardFrame {
  id: string;
  code: string;
  title: string;
  file: string;
  /** 可选：发送者显式规定的阅读与排布顺序（正整数 1, 2, 3...，格式化排布时严格按顺序排列） */
  order?: number;
  x: number;
  y: number;
  width: number;
  height: number;
  template?: DesignBoardTemplateKind;
  /** 独立 HTML 源码（在 <iframe sandbox="allow-scripts"> 中硬隔离渲染） */
  html?: string;
  /** 人类在画布上显式拖拽摆位或调宽后持久化的锁定标记；刷新页面绝不因自动行高净空校正而篡改原位 */
  manualPos?: boolean;
  /** 可选：对照草稿分组标识（如 "home"、"cards"），同组 before/after 自动配成卷帘滑动对比组 */
  compareGroup?: string;
  /** 可选：对照关系角色（before 现状旧版 / after 改造新版） */
  compareRole?: DesignBoardCompareRole;
  /** 可选：对照场景中文标题（供顶栏与底部组条清晰标明对比目标） */
  compareLabel?: string;
  /** 列表摘要投影省去大体积 HTML 时的字节数、省略标记与真实视觉骨架摘要 */
  htmlBytes?: number;
  htmlOmitted?: boolean;
  previewMeta?: DesignBoardFramePreviewMeta;
  /** 画框级赞同投票（轻量选型拍板） */
  votes?: DesignBoardFrameVote[];
  /** 画框级一句话评审简评 */
  comments?: DesignBoardFrameComment[];
  /** 单帧最近内容更新时间戳与更新人（用于跨稿纸与画布内标出刚改过的画面） */
  updatedAt?: string;
  updatedBy?: DesignBoardActorBrief;
}

export type DesignBoardNoteColor = 'neutral' | 'violet' | 'amber' | 'emerald';

export interface DesignBoardNote {
  id: string;
  title: string;
  /** Claude Design 风格结构化三段：定义 / 做法 / 代价 */
  definition?: string;
  approach?: string;
  tradeoff?: string;
  /** 自由补充文本 */
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: DesignBoardNoteColor;
  /** 可选绑定画框 ID，自动排布时跟随在画框正上方 */
  linkedFrameId?: string;
}

export interface DesignBoardEdge {
  id: string;
  fromNode: string;
  toNode: string;
  label?: string;
}

export interface DesignBoardShareRecord {
  id: string;
  tokenHash: string;
  tokenPrefix: string;
  label?: string;
  createdAt: string;
  expiresAt: string;
  createdBy: { id: string; label: string };
  revokedAt?: string;
}

export type DesignBoardLayoutMode = 'row' | 'grid' | 'compare-2' | 'grid-4' | 'autofit' | 'freeform';

export const DESIGN_BOARD_LAYOUT_MODES: readonly DesignBoardLayoutMode[] = [
  'grid',
  'compare-2',
  'grid-4',
  'autofit',
  'row',
  'freeform',
] as const;

export function isDesignBoardLayoutMode(value: unknown): value is DesignBoardLayoutMode {
  return (
    value === 'grid' ||
    value === 'compare-2' ||
    value === 'grid-4' ||
    value === 'autofit' ||
    value === 'row' ||
    value === 'freeform'
  );
}

export function describeBoardLayoutMode(mode: DesignBoardLayoutMode): string {
  switch (mode) {
    case 'compare-2':
      return '2×2 双列对比';
    case 'grid-4':
      return '4×4 四列矩阵';
    case 'row':
      return '单行流程';
    case 'autofit':
    case 'freeform':
      return '适屏铺满';
    case 'grid':
    default:
      return '双排智能';
  }
}

export type DesignBoardVisibility = 'personal' | 'team';

export interface DesignBoardVersionTag {
  version: number;
  label: string;
  note?: string;
  createdAt: string;
  author: { id: string; label: string; kind?: 'human' | 'agent' };
  /** 指向修订存储中的精确不可变提交序号，支持 O(1) 无损回读与手动/智能体回滚 */
  commitRevision: number;
  /** 可选：该版本快照写入的物理修订槽位标识，用于同仓联合项目跨历史槽位精准定位 */
  storeProjectId?: string;
  boardRevision: number;
  frameCount: number;
  frameCodes: string[];
  defaultLayout: DesignBoardLayoutMode;
  winnerFrameId?: string;
}

export interface DesignBoardSheetSummary {
  id: string;
  title: string;
  order: number;
  frameCount: number;
  noteCount?: number;
  winnerFrameId?: string;
  updatedAt: string;
  updatedBy?: DesignBoardActorBrief;
  lastChangeSummary?: string;
  lastChangedFrameCodes?: string[];
  previewPalette?: Array<{ bg?: string; accent?: string; dark?: boolean }>;
}

export interface DesignBoardSheet {
  id: string;
  title: string;
  order: number;
  createdAt: string;
  updatedAt: string;
  updatedBy?: DesignBoardActorBrief;
  lastChangeSummary?: string;
  lastChangedFrameCodes?: string[];
  defaultLayout: DesignBoardLayoutMode;
  deviceHint: string;
  winnerFrameId?: string;
  notes?: DesignBoardNote[];
  edges?: DesignBoardEdge[];
  frames: DesignBoardFrame[];
}

export interface DesignBoardEntry {
  id: string;
  projectId: string;
  title: string;
  /** 会话或功能主题归并标识：同一对话或功能主题复用同一份草稿，多轮探索通过新增「纸张」承载 */
  topicKey?: string;
  scope?: DesignScope;
  group?: string;
  createdAt: string;
  updatedAt: string;
  /** 单调递增乐观锁修订号，防止浏览器旧快照覆盖外部智能体新增画框 */
  revision?: number;
  author: { id: string; label: string; kind?: 'human' | 'agent' };
  /** 草稿可见范围（权限默认随 CDS 项目共享） */
  visibility?: DesignBoardVisibility;
  /** 发起成员 ID（仅作溯源展示，不限制项目成员共享编辑） */
  ownerId?: string;
  ownerLabel?: string;
  /** 兼容保留字段 */
  teamId?: string;
  teamLabel?: string;
  /** 业务与专题标签（对齐 MAP 网页托管 #标签 筛选体系，支持与设计稿跨类型统一过滤） */
  tags?: string[];
  defaultLayout: DesignBoardLayoutMode;
  deviceHint: string;
  referencedByDesignId?: string;
  referencedByDesignIds?: string[];
  /** 拍板选定的胜出画框 ID */
  winnerFrameId?: string;
  /** 已一键转入正式待出稿需求的 designKey */
  promotedDesignKey?: string;
  /** JSON Canvas 1.0 text 方案说明便签节点（当前激活纸张镜像） */
  notes?: DesignBoardNote[];
  /** JSON Canvas 1.0 edges 流程箭头连线（当前激活纸张镜像） */
  edges?: DesignBoardEdge[];
  /** 免登录只读签名分享令牌记录（已脱敏） */
  shares?: DesignBoardShareRecord[];
  /** 历史兼容里程碑版本列表（新工作流已由多张「纸张 sheets」替代） */
  versions?: DesignBoardVersionTag[];
  /** 当前激活展示的纸张 ID（服务端持久化的激活纸张） */
  activeSheetId?: string;
  /** 当通过 ?sheet= 非持久化查询特定纸张时，记录当前顶层 frames 投影所属的纸张 ID（不影响服务端持久化 activeSheetId） */
  viewedSheetId?: string;
  /** 写操作或投影回显的目标纸张 ID */
  sheetId?: string;
  /** 草稿内的多张纸张（每张纸承载一套独立 2D 画布、HTML 画框、便签与连线） */
  sheets?: DesignBoardSheet[];
  /** 纸张总数（完整读取与列表摘要均提供） */
  sheetCount?: number;
  /** 全部纸张累计画面总数 */
  totalFrameCount?: number;
  /** 列表摘要投影下的轻量纸张目录 */
  sheetSummaries?: DesignBoardSheetSummary[];
  /** 标记当前对象是否为省去完整纸张与内联 HTML 的列表摘要投影 */
  summaryProjection?: boolean;
  /** 活跃纸张主封面摘要哈希（供前端不可变缓存请求 /boards/:boardId/cover?v=<coverDigest>） */
  coverDigest?: string;
  frames: DesignBoardFrame[];
}

export function normalizeCompareGroup(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return cleaned || undefined;
}

export function normalizeCompareRole(raw: unknown): DesignBoardCompareRole | undefined {
  if (typeof raw !== 'string') return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === 'before' || lower === 'old' || lower === '现状' || lower === '旧版') return 'before';
  if (lower === 'after' || lower === 'new' || lower === '改版' || lower === '改造后' || lower === '新版') return 'after';
  return undefined;
}

export function normalizeCompareLabel(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.replace(/\s+/g, ' ').trim().slice(0, 80);
  return cleaned || undefined;
}

function compareReadingOrder(a: DesignBoardFrame, b: DesignBoardFrame, indexMap: Map<string, number>): number {
  const ao = a.order ?? Number.POSITIVE_INFINITY;
  const bo = b.order ?? Number.POSITIVE_INFINITY;
  if (ao !== bo) return ao - bo;
  if (Math.abs(a.y - b.y) > 120) return a.y - b.y;
  if (a.x !== b.x) return a.x - b.x;
  return (indexMap.get(a.id) ?? 0) - (indexMap.get(b.id) ?? 0);
}

function deriveComparePairLabel(before: DesignBoardFrame, after: DesignBoardFrame, fallbackGroup: string): string {
  const explicit = after.compareLabel?.trim() || before.compareLabel?.trim();
  if (explicit) return explicit;
  const cleanTitle = (raw: string) =>
    raw
      .replace(/^\s*\d+\s*[-._·\s]*/, '')
      .replace(/\s*[·\-—(（]\s*(?:现状|旧版|改造后|改版后|新版|before|after)[^)）]*[)）]?\s*$/i, '')
      .replace(/\b(?:before|after)\b/gi, '')
      .replace(/(?:现状|旧版|改造后|改版后|新版)/g, '')
      .replace(/[·\-—]+$/g, '')
      .replace(/\s+/g, ' ')
      .trim();
  const candidate = cleanTitle(after.title) || cleanTitle(before.title);
  return candidate || fallbackGroup;
}

function parseImplicitCompareCode(code: string): { baseKey: string; role: DesignBoardCompareRole } | null {
  const trimmed = code.trim().toLowerCase();
  const bare = trimmed.match(/^(?:\d+[-_.])?(before|after)$/);
  if (bare) {
    return { baseKey: '', role: bare[1] as DesignBoardCompareRole };
  }
  const named = trimmed.match(/^(?:\d+[-_.])?(.+?)[-_](before|after)$/);
  if (named) {
    const baseKey = named[1].replace(/^[-_.]+|[-_.]+$/g, '');
    if (baseKey) return { baseKey, role: named[2] as DesignBoardCompareRole };
  }
  return null;
}

function inferTitleCompareRole(title: string): DesignBoardCompareRole | null {
  const hasBefore = /(?:现状|改造前|优化前|修改前|旧版(?!本)|\bbefore\b)/i.test(title);
  const hasAfter = /(?:改造后|改版后|优化后|修改后|(?<!更)新版(?!本)|\bafter\b)/i.test(title);
  if (hasBefore && !hasAfter) return 'before';
  if (hasAfter && !hasBefore) return 'after';
  return null;
}

/**
 * 解析一张草稿纸中的「旧版 Before vs 新版 After」卷帘对比组。
 * 优先级：
 * 1. 智能体或前端显式声明的 compareGroup + compareRole（最权威，与坐标和命名无关）；
 * 2. 向下兼容既有 /cds-contrast 历史草稿的 *-before / *-after 代号配对，以及同行相邻的「现状 Before / 改造后 After」标题配对。
 * 普通非对比草稿返回空数组，绝不误报。
 */
export function resolveBoardComparePairs(frames: readonly DesignBoardFrame[]): DesignBoardComparePair[] {
  if (frames.length < 2) return [];
  const indexMap = new Map<string, number>();
  frames.forEach((f, i) => indexMap.set(f.id, i));
  const ordered = [...frames].sort((a, b) => compareReadingOrder(a, b, indexMap));
  const usedIds = new Set<string>();
  const pairs: DesignBoardComparePair[] = [];

  // Pass 1: Explicit compareGroup + compareRole pairs
  const explicitGroups = new Map<string, { befores: DesignBoardFrame[]; afters: DesignBoardFrame[]; firstOrder: number }>();
  for (let i = 0; i < ordered.length; i += 1) {
    const f = ordered[i];
    const group = normalizeCompareGroup(f.compareGroup);
    const role = normalizeCompareRole(f.compareRole);
    if (!group || !role) continue;
    let bucket = explicitGroups.get(group);
    if (!bucket) {
      bucket = { befores: [], afters: [], firstOrder: i };
      explicitGroups.set(group, bucket);
    }
    if (role === 'before') bucket.befores.push(f);
    else bucket.afters.push(f);
  }
  const sortedExplicit = [...explicitGroups.entries()].sort((a, b) => a[1].firstOrder - b[1].firstOrder);
  for (const [group, bucket] of sortedExplicit) {
    const count = Math.min(bucket.befores.length, bucket.afters.length);
    for (let k = 0; k < count; k += 1) {
      const before = bucket.befores[k];
      const after = bucket.afters[k];
      usedIds.add(before.id);
      usedIds.add(after.id);
      pairs.push({
        id: `pair-${pairs.length + 1}-${group}`,
        group,
        label: deriveComparePairLabel(before, after, group),
        before,
        after,
        source: 'explicit',
        index: pairs.length,
      });
    }
  }

  // Pass 2: Backward-compatible *-before / *-after code pairs on remaining frames
  const remaining = ordered.filter(f => !usedIds.has(f.id) && !normalizeCompareGroup(f.compareGroup));
  const namedBuckets = new Map<string, { befores: DesignBoardFrame[]; afters: DesignBoardFrame[]; firstOrder: number }>();
  for (let i = 0; i < remaining.length; i += 1) {
    const f = remaining[i];
    const parsed = parseImplicitCompareCode(f.code);
    if (!parsed || !parsed.baseKey) continue;
    let bucket = namedBuckets.get(parsed.baseKey);
    if (!bucket) {
      bucket = { befores: [], afters: [], firstOrder: i };
      namedBuckets.set(parsed.baseKey, bucket);
    }
    if (parsed.role === 'before') bucket.befores.push(f);
    else bucket.afters.push(f);
  }
  const sortedNamed = [...namedBuckets.entries()].sort((a, b) => a[1].firstOrder - b[1].firstOrder);
  for (const [baseKey, bucket] of sortedNamed) {
    const count = Math.min(bucket.befores.length, bucket.afters.length);
    for (let k = 0; k < count; k += 1) {
      const before = bucket.befores[k];
      const after = bucket.afters[k];
      usedIds.add(before.id);
      usedIds.add(after.id);
      pairs.push({
        id: `pair-${pairs.length + 1}-${baseKey}`,
        group: baseKey,
        label: deriveComparePairLabel(before, after, baseKey),
        before,
        after,
        source: 'inferred',
        index: pairs.length,
      });
    }
  }

  // Pass 3: Same-row adjacent bare before/after code or Before/After title pair fallback
  const stillLeft = remaining.filter(f => !usedIds.has(f.id));
  for (let i = 0; i < stillLeft.length - 1; i += 1) {
    const a = stillLeft[i];
    const b = stillLeft[i + 1];
    if (usedIds.has(a.id) || usedIds.has(b.id)) continue;
    const codeA = parseImplicitCompareCode(a.code);
    const codeB = parseImplicitCompareCode(b.code);
    // Never pair mismatched named baseKeys like "home-before" + "cards-after"
    if (codeA?.baseKey || codeB?.baseKey) {
      if (!codeA?.baseKey || !codeB?.baseKey || codeA.baseKey !== codeB.baseKey) continue;
    }
    const roleA = codeA?.role ?? inferTitleCompareRole(a.title);
    const roleB = codeB?.role ?? inferTitleCompareRole(b.title);
    const sameRow = Math.abs(a.y - b.y) <= 140 && a.x < b.x;
    const sameDeviceClass = (a.width <= 480) === (b.width <= 480);
    if (roleA === 'before' && roleB === 'after' && sameRow && sameDeviceClass) {
      usedIds.add(a.id);
      usedIds.add(b.id);
      const group = `row-${pairs.length + 1}`;
      pairs.push({
        id: `pair-${pairs.length + 1}-${group}`,
        group,
        label: deriveComparePairLabel(a, b, `对比组 ${pairs.length + 1}`),
        before: a,
        after: b,
        source: 'inferred',
        index: pairs.length,
      });
      i += 1;
    }
  }

  return pairs.map((pair, idx) => ({ ...pair, index: idx }));
}

export type BoardCoverTarget =
  | { kind: 'pair'; before: DesignBoardFrame; after: DesignBoardFrame; pairCount: number }
  | { kind: 'single'; frame: DesignBoardFrame; pairCount: number }
  | { kind: 'empty'; pairCount: 0 };

/** 选择草稿库卡片真实封面的目标画面（胜出帧优先 -> 首组 Before/After 对照 -> 首屏主画面）。 */
export function pickBoardCoverTarget(
  board: Pick<DesignBoardEntry, 'frames' | 'winnerFrameId' | 'sheets' | 'activeSheetId'>,
): BoardCoverTarget {
  const activeSheet =
    !board.frames?.length && Array.isArray(board.sheets) && board.sheets.length > 0
      ? (board.sheets.find(s => s.id === board.activeSheetId) ?? board.sheets[0])
      : undefined;
  let frames = activeSheet ? (Array.isArray(activeSheet.frames) ? activeSheet.frames : []) : (board.frames ?? []);
  let winnerFrameId = activeSheet ? activeSheet.winnerFrameId : board.winnerFrameId;
  if (
    !frames.some(f => Boolean(f.html || f.template || f.htmlBytes)) &&
    Array.isArray(board.sheets) &&
    board.sheets.length > 0
  ) {
    const nonEmpty = board.sheets.find(
      s => Array.isArray(s.frames) && s.frames.some(f => Boolean(f.html || f.template || f.htmlBytes)),
    );
    if (nonEmpty) {
      frames = nonEmpty.frames ?? [];
      winnerFrameId = nonEmpty.winnerFrameId;
    }
  }
  const renderable = frames.filter(f => Boolean(f.html || f.template || f.htmlBytes));
  if (!renderable.length) return { kind: 'empty', pairCount: 0 };
  const pairs = resolveBoardComparePairs(frames);
  if (winnerFrameId) {
    const winner = renderable.find(f => f.id === winnerFrameId);
    if (winner) return { kind: 'single', frame: winner, pairCount: pairs.length };
  }
  const firstPair = pairs.find(
    p =>
      Boolean(p.before.html || p.before.template || p.before.htmlBytes) &&
      Boolean(p.after.html || p.after.template || p.after.htmlBytes) &&
      (p.before.width <= 480) === (p.after.width <= 480),
  );
  if (firstPair) {
    return { kind: 'pair', before: firstPair.before, after: firstPair.after, pairCount: pairs.length };
  }
  const idxMap = new Map<string, number>();
  renderable.forEach((f, i) => idxMap.set(f.id, i));
  const orderedRenderable = [...renderable].sort((a, b) => compareReadingOrder(a, b, idxMap));
  return { kind: 'single', frame: orderedRenderable[0]!, pairCount: pairs.length };
}

/**
 * 计算画板当前生效可见性：
 * 显式标记为 team、已被正式设计稿引用、或已转正式待出稿需求的画板自动视为团队共享（team）；
 * 其余画板默认为个人画板（personal），不污染团队共享《设计》主页与其他成员列表。
 */
export function effectiveBoardVisibility(
  _board: Pick<
    DesignBoardEntry,
    'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
): DesignBoardVisibility {
  // 画板权限默认随 CDS 项目走：拥有该项目（或同仓联合项目）权限的成员与项目凭据均共享可见与编辑，不按个人账号或自建子团队隔离
  return 'team';
}

export const MAX_BOARD_TAGS = 16;

export function normalizeBoardTagToken(raw: string): string {
  return raw.trim().replace(/^#+/, '').trim();
}

/**
 * 规范化画板标签数组：按中英文逗号或换行切分，先去除空白再剥离前导 #、截断单标签长度至 32 字符、剔除系统内部 board:* 引用标签、忽略大小写去重，最多保留 16 个标签。
 */
export function sanitizeBoardTags(raw: unknown): string[] {
  if (raw === null || raw === undefined) return [];
  const pieces: string[] = Array.isArray(raw)
    ? raw.filter((item): item is string => typeof item === 'string')
    : typeof raw === 'string'
      ? raw.split(/[,，\r\n]+/)
      : [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const piece of pieces) {
    const cleaned = normalizeBoardTagToken(piece).slice(0, 32);
    if (!cleaned || /^board:/i.test(cleaned)) continue;
    const lower = cleaned.toLowerCase();
    if (seen.has(lower)) continue;
    seen.add(lower);
    out.push(cleaned);
    if (out.length >= MAX_BOARD_TAGS) break;
  }
  return out;
}

export function isAgentAuthoredBoard(
  board: Pick<DesignBoardEntry, 'author' | 'ownerId'>,
): boolean {
  if (board.ownerId?.trim()) return false;
  return board.author.kind === 'agent' || /^(?:agent:|project-key:)/i.test(board.author.id);
}

export function isBoardOwnedByActor(
  board: Pick<DesignBoardEntry, 'author' | 'ownerId'>,
  actorId?: string,
  ownerUserId?: string,
): boolean {
  const cleanActor = actorId?.trim();
  const cleanOwnerUser = ownerUserId?.trim();
  if (!cleanActor && !cleanOwnerUser) return false;
  const assignedOwner = board.ownerId?.trim();
  if (assignedOwner) {
    return Boolean(
      (cleanActor && assignedOwner === cleanActor) ||
        (cleanOwnerUser && assignedOwner === cleanOwnerUser),
    );
  }
  return Boolean(
    (cleanActor && board.author.id === cleanActor) ||
      (cleanOwnerUser && board.author.id === cleanOwnerUser),
  );
}

export function isHumanIsolatedPersonalBoard(
  _board: Pick<
    DesignBoardEntry,
    'author' | 'ownerId' | 'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
): boolean {
  return false;
}

export function isBoardVisibleInActorList(
  _board: Pick<
    DesignBoardEntry,
    'author' | 'ownerId' | 'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
  actor: { id?: string; ownerUserId?: string; kind?: 'human' | 'agent'; steward?: boolean; permissions?: readonly string[] },
): boolean {
  if (!actor) return false;
  if (actor.permissions && !actor.permissions.includes('read')) return false;
  return Boolean(actor.id?.trim() || actor.ownerUserId?.trim() || actor.steward || actor.permissions?.includes('read'));
}

export function canActorManageBoardOwnership(
  _board: Pick<
    DesignBoardEntry,
    'author' | 'ownerId' | 'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
  actor: { id?: string; ownerUserId?: string; kind?: 'human' | 'agent'; steward?: boolean; permissions?: readonly string[] },
): boolean {
  return Boolean(actor?.permissions?.includes('read'));
}

export function canActorMutateBoard(
  _board: Pick<
    DesignBoardEntry,
    'author' | 'ownerId' | 'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
  actor: { id?: string; ownerUserId?: string; kind?: 'human' | 'agent'; steward?: boolean; permissions?: readonly string[] },
): boolean {
  return Boolean(actor?.permissions?.includes('read'));
}

export function canActorShareBoard(
  _board: Pick<
    DesignBoardEntry,
    'author' | 'ownerId' | 'visibility' | 'referencedByDesignId' | 'referencedByDesignIds' | 'promotedDesignKey'
  >,
  actor: { id?: string; ownerUserId?: string; kind?: 'human' | 'agent'; steward?: boolean; permissions?: readonly string[] },
): boolean {
  return Boolean(actor?.permissions?.includes('read'));
}

export interface DesignBoardListResponse {
  projectId: string;
  boards: DesignBoardEntry[];
}

export interface JsonCanvasFileNode {
  id: string;
  type: 'file';
  file: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  x_cds: {
    boardId: string;
    revision?: number;
    code: string;
    sandbox: string;
    template?: DesignBoardTemplateKind | null;
    compareGroup?: string;
    compareRole?: DesignBoardCompareRole;
    compareLabel?: string;
    winner?: boolean;
    voteCount?: number;
  };
}

export interface JsonCanvasTextNode {
  id: string;
  type: 'text';
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  color?: string;
  x_cds?: {
    boardId: string;
    noteColor?: DesignBoardNoteColor;
    linkedFrameId?: string;
    title?: string;
    definition?: string;
    approach?: string;
    tradeoff?: string;
  };
}

export type JsonCanvasNode = JsonCanvasFileNode | JsonCanvasTextNode;

export interface JsonCanvasEdge {
  id: string;
  fromNode: string;
  toNode: string;
  fromSide?: 'top' | 'right' | 'bottom' | 'left';
  toSide?: 'top' | 'right' | 'bottom' | 'left';
  label?: string;
}

export interface JsonCanvasDocument {
  nodes: JsonCanvasNode[];
  edges: JsonCanvasEdge[];
}

export function formatBoardNoteMarkdown(note: DesignBoardNote): string {
  const lines: string[] = [];
  if (note.title.trim()) lines.push(`### ${note.title.trim()}`);
  if (note.definition?.trim()) lines.push(`- 定义：${note.definition.trim()}`);
  if (note.approach?.trim()) lines.push(`- 做法：${note.approach.trim()}`);
  if (note.tradeoff?.trim()) lines.push(`- 代价：${note.tradeoff.trim()}`);
  if (note.text?.trim()) lines.push(note.text.trim());
  return lines.join('\n');
}

export function parseBoardNoteMarkdown(
  rawText: string,
  fallbackTitle = '方案说明便签',
): Pick<DesignBoardNote, 'title' | 'definition' | 'approach' | 'tradeoff' | 'text'> {
  const lines = String(rawText ?? '')
    .split(/\r?\n/)
    .map(l => l.trim())
    .filter(Boolean);
  let title = fallbackTitle;
  let definition: string | undefined;
  let approach: string | undefined;
  let tradeoff: string | undefined;
  const freeLines: string[] = [];

  for (const line of lines) {
    const heading = /^#{1,4}\s+(.+)$/.exec(line);
    if (heading) {
      title = heading[1].trim();
      continue;
    }
    const defMatch = /^[-*]\s*定义[:：]\s*(.+)$/.exec(line);
    if (defMatch) {
      definition = defMatch[1].trim();
      continue;
    }
    const appMatch = /^[-*]\s*(?:做法|怎么做的)[:：]\s*(.+)$/.exec(line);
    if (appMatch) {
      approach = appMatch[1].trim();
      continue;
    }
    const trdMatch = /^[-*]\s*(?:代价|它的代价是什么)[:：]\s*(.+)$/.exec(line);
    if (trdMatch) {
      tradeoff = trdMatch[1].trim();
      continue;
    }
    freeLines.push(line);
  }

  return {
    title,
    ...(definition ? { definition } : {}),
    ...(approach ? { approach } : {}),
    ...(tradeoff ? { tradeoff } : {}),
    ...(freeLines.length ? { text: freeLines.join('\n') } : {}),
  };
}

const NOTE_COLOR_TO_CANVAS: Record<DesignBoardNoteColor, string> = {
  neutral: '1',
  amber: '3',
  emerald: '4',
  violet: '6',
};

export function toJsonCanvasDocument(board: DesignBoardEntry): JsonCanvasDocument {
  const fileNodes: JsonCanvasFileNode[] = board.frames.map(frame => ({
    id: frame.id,
    type: 'file',
    file: `frames/${frame.file}`,
    label: `${frame.code} · ${frame.title}`,
    x: Math.round(frame.x),
    y: Math.round(frame.y),
    width: Math.round(frame.width),
    height: Math.round(frame.height),
    x_cds: {
      boardId: board.id,
      revision: board.revision ?? 1,
      code: frame.code,
      sandbox: 'allow-scripts',
      template: frame.template ?? null,
      ...(frame.compareGroup ? { compareGroup: frame.compareGroup } : {}),
      ...(frame.compareRole ? { compareRole: frame.compareRole } : {}),
      ...(frame.compareLabel ? { compareLabel: frame.compareLabel } : {}),
      ...(board.winnerFrameId === frame.id ? { winner: true } : {}),
      ...(frame.votes?.length ? { voteCount: frame.votes.length } : {}),
    },
  }));

  const textNodes: JsonCanvasTextNode[] = (board.notes ?? []).map(note => ({
    id: note.id,
    type: 'text',
    text: formatBoardNoteMarkdown(note),
    x: Math.round(note.x),
    y: Math.round(note.y),
    width: Math.round(note.width),
    height: Math.round(note.height),
    ...(note.color ? { color: NOTE_COLOR_TO_CANVAS[note.color] } : {}),
    x_cds: {
      boardId: board.id,
      ...(note.color ? { noteColor: note.color } : {}),
      ...(note.linkedFrameId ? { linkedFrameId: note.linkedFrameId } : {}),
      title: note.title,
      ...(note.definition ? { definition: note.definition } : {}),
      ...(note.approach ? { approach: note.approach } : {}),
      ...(note.tradeoff ? { tradeoff: note.tradeoff } : {}),
    },
  }));

  const edges: JsonCanvasEdge[] = (board.edges ?? []).map(edge => ({
    id: edge.id,
    fromNode: edge.fromNode,
    toNode: edge.toNode,
    fromSide: 'right',
    toSide: 'left',
    ...(edge.label ? { label: edge.label } : {}),
  }));

  return {
    nodes: [...fileNodes, ...textNodes],
    edges,
  };
}

export function applyJsonCanvasDocument(
  board: DesignBoardEntry,
  canvas: Partial<JsonCanvasDocument>,
): DesignBoardEntry {
  const nodes = Array.isArray(canvas.nodes) ? canvas.nodes : [];
  const rawEdges = Array.isArray(canvas.edges) ? canvas.edges : undefined;
  if (!nodes.length && !rawEdges) return board;

  const byId = new Map(board.frames.map(frame => [frame.id, frame]));
  const byFile = new Map(board.frames.map(frame => [`frames/${frame.file}`, frame]));
  const notesById = new Map((board.notes ?? []).map(note => [note.id, note]));

  const nextFrames: DesignBoardFrame[] = [];
  const nextNotes: DesignBoardNote[] = [];
  const usedFrameIds = new Set<string>();
  let detectedWinnerId = board.winnerFrameId;
  let hasTextNodes = false;

  nodes.forEach((rawNode, idx) => {
    if (!rawNode || typeof rawNode !== 'object') return;
    if ((rawNode as JsonCanvasTextNode).type === 'text') {
      hasTextNodes = true;
      const tNode = rawNode as JsonCanvasTextNode;
      const noteId =
        typeof tNode.id === 'string' && tNode.id.trim() ? tNode.id.trim() : `note-${idx + 1}`;
      const existingNote = notesById.get(noteId);
      const parsedMd = parseBoardNoteMarkdown(
        typeof tNode.text === 'string' ? tNode.text : '',
        tNode.x_cds?.title || existingNote?.title || `说明便签 ${nextNotes.length + 1}`,
      );
      const rawColor = tNode.x_cds?.noteColor;
      const color: DesignBoardNoteColor =
        rawColor === 'violet' || rawColor === 'amber' || rawColor === 'emerald' || rawColor === 'neutral'
          ? rawColor
          : existingNote?.color ?? 'neutral';
      nextNotes.push({
        id: noteId,
        title: tNode.x_cds?.title || parsedMd.title,
        definition: tNode.x_cds?.definition ?? parsedMd.definition ?? existingNote?.definition,
        approach: tNode.x_cds?.approach ?? parsedMd.approach ?? existingNote?.approach,
        tradeoff: tNode.x_cds?.tradeoff ?? parsedMd.tradeoff ?? existingNote?.tradeoff,
        text: parsedMd.text ?? existingNote?.text,
        x: Number.isFinite(tNode.x) ? Math.round(tNode.x) : existingNote?.x ?? 40,
        y: Number.isFinite(tNode.y) ? Math.round(tNode.y) : existingNote?.y ?? -160,
        width: Number.isFinite(tNode.width)
          ? Math.min(1200, Math.max(180, Math.round(tNode.width)))
          : existingNote?.width ?? 375,
        height: Number.isFinite(tNode.height)
          ? Math.min(900, Math.max(96, Math.round(tNode.height)))
          : existingNote?.height ?? 148,
        color,
        ...(tNode.x_cds?.linkedFrameId || existingNote?.linkedFrameId
          ? { linkedFrameId: tNode.x_cds?.linkedFrameId ?? existingNote?.linkedFrameId }
          : {}),
      });
      return;
    }

    const node = rawNode as JsonCanvasFileNode;
    const rawId = typeof node.id === 'string' && node.id.trim() ? node.id.trim() : `frame-${idx + 1}`;
    const rawFile = typeof node.file === 'string' ? node.file.trim() : '';
    const existing =
      byId.get(rawId) ??
      byId.get(rawId.replace(/[^a-zA-Z0-9_-]/g, '-')) ??
      (rawFile ? byFile.get(rawFile) : undefined);
    const code =
      (typeof node.x_cds?.code === 'string' && node.x_cds.code.trim()) ||
      existing?.code ||
      `1${String.fromCharCode(97 + (nextFrames.length % 26))}`;
    const labelText = typeof node.label === 'string' ? node.label.trim() : '';
    const cleanedTitle = labelText.includes('·')
      ? labelText.split('·').slice(1).join('·').trim()
      : labelText || existing?.title || `画面 ${nextFrames.length + 1}`;
    const fileBase = rawFile ? rawFile.replace(/^frames\//, '') : existing?.file || `${code}.html`;
    const x = Number.isFinite(node.x) ? Math.round(node.x) : existing?.x ?? 40 + nextFrames.length * 420;
    const y = Number.isFinite(node.y) ? Math.round(node.y) : existing?.y ?? 28;
    const width = Number.isFinite(node.width)
      ? Math.min(2560, Math.max(220, Math.round(node.width)))
      : existing?.width ?? 375;
    const height = Number.isFinite(node.height)
      ? Math.min(2400, Math.max(220, Math.round(node.height)))
      : existing?.height ?? 660;

    const frameId = existing?.id ?? rawId;
    if (node.x_cds?.winner === true) detectedWinnerId = frameId;
    const hasExplicitTemplateProp = Boolean(
      node.x_cds && typeof node.x_cds === 'object' && 'template' in node.x_cds,
    );
    const resolvedTemplate = hasExplicitTemplateProp
      ? node.x_cds.template ?? undefined
      : existing?.template;
    const resolvedCompareGroup =
      normalizeCompareGroup(node.x_cds?.compareGroup) ?? existing?.compareGroup;
    const resolvedCompareRole =
      normalizeCompareRole(node.x_cds?.compareRole) ?? existing?.compareRole;
    const resolvedCompareLabel =
      normalizeCompareLabel(node.x_cds?.compareLabel) ?? existing?.compareLabel;
    usedFrameIds.add(frameId);
    const { template: _prevTemplate, ...existingWithoutTemplate } = existing ?? ({} as Partial<DesignBoardFrame>);
    nextFrames.push({
      ...existingWithoutTemplate,
      id: frameId,
      code,
      title: cleanedTitle,
      file: fileBase,
      x,
      y,
      width,
      height,
      ...(resolvedTemplate ? { template: resolvedTemplate } : {}),
      ...(resolvedCompareGroup ? { compareGroup: resolvedCompareGroup } : {}),
      ...(resolvedCompareRole ? { compareRole: resolvedCompareRole } : {}),
      ...(resolvedCompareLabel ? { compareLabel: resolvedCompareLabel } : {}),
    });
  });

  for (const leftover of board.frames) {
    if (!usedFrameIds.has(leftover.id)) nextFrames.push(leftover);
  }

  const nextEdges: DesignBoardEdge[] | undefined = rawEdges
    ? rawEdges
        .filter(e => e && typeof e.fromNode === 'string' && typeof e.toNode === 'string')
        .map((e, index) => ({
          id: typeof e.id === 'string' && e.id.trim() ? e.id.trim() : `edge-${index + 1}`,
          fromNode: e.fromNode.trim(),
          toNode: e.toNode.trim(),
          ...(typeof e.label === 'string' && e.label.trim() ? { label: e.label.trim() } : {}),
        }))
    : board.edges;

  return {
    ...board,
    frames: nodes.length ? nextFrames : board.frames,
    ...(hasTextNodes ? { notes: nextNotes } : {}),
    ...(nextEdges !== undefined ? { edges: nextEdges } : {}),
    ...(detectedWinnerId ? { winnerFrameId: detectedWinnerId } : {}),
  };
}

export function buildW3cDesignTokensJson(board: DesignBoardEntry): Record<string, unknown> {
  const frameColors: Record<string, Record<string, { $type: 'color'; $value: string }>> = {};
  const frameViewports: Record<string, Record<string, { $type: 'dimension'; $value: string }>> = {};
  for (const frame of board.frames) {
    const baseKey = frame.code.replace(/[^a-zA-Z0-9_-]/g, '') || frame.id;
    const frameKey = Object.hasOwn(frameViewports, baseKey) ? `${baseKey}-${frame.id}` : baseKey;
    frameViewports[frameKey] = {
      width: { $type: 'dimension', $value: `${Math.round(frame.width)}px` },
      height: { $type: 'dimension', $value: `${Math.round(frame.height)}px` },
    };
    const html = frame.html ?? '';
    const extracted: Record<string, { $type: 'color'; $value: string }> = {};
    const varRegex = /--([a-zA-Z0-9_-]+)\s*:\s*(#[0-9a-fA-F]{3,8})\b/g;
    let match: RegExpExecArray | null;
    while ((match = varRegex.exec(html)) !== null) {
      extracted[match[1]] = { $type: 'color', $value: match[2].toLowerCase() };
    }
    if (Object.keys(extracted).length > 0) {
      frameColors[frameKey] = extracted;
    }
  }
  return {
    $schema: 'https://tr.designtokens.org/format/',
    meta: {
      boardId: board.id,
      title: board.title,
      exportedAt: board.updatedAt,
      frameCodes: board.frames.map(f => f.code),
    },
    color: {
      canvas: {
        surfaceLight: { $type: 'color', $value: '#eeeff3' },
        surfaceDark: { $type: 'color', $value: '#101218' },
        boardAccent: { $type: 'color', $value: '#7c3aed' },
        designAccent: { $type: 'color', $value: '#2563eb' },
      },
      ...(Object.keys(frameColors).length > 0 ? { frames: frameColors } : {}),
    },
    dimension: {
      gridStep: { $type: 'dimension', $value: '24px' },
      frameRadius: { $type: 'dimension', $value: '16px' },
      ...(Object.keys(frameViewports).length > 0 ? { frames: frameViewports } : {}),
    },
  };
}

function escapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function unescapeHtmlAttr(raw: string): string {
  return raw
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function encodeBase64Utf8(text: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(text, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(text);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64Utf8(b64: string): string {
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(b64, 'base64').toString('utf8');
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder('utf8').decode(bytes);
}

export function buildDefaultFrameHtml(frame: Pick<DesignBoardFrame, 'code' | 'title' | 'file' | 'width' | 'height'>): string {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</title>
</head>
<body style="margin:0;padding:18px;background:#ffffff;color:#0f172a;font:14px/1.5 Inter,system-ui,sans-serif;">
  <header style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;">
    <strong>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</strong>
    <code style="font-size:12px;color:#6d28d9;">${Math.round(frame.width)}x${Math.round(frame.height)}</code>
  </header>
  <div style="padding:14px;border-radius:10px;background:#f7f8fb;border:1px solid rgba(15,23,42,0.12);">
    <p style="margin:0;color:#334155;">便携画框文件：${escapeHtmlAttr(frame.file)}</p>
  </div>
</body>
</html>`;
}

const FRAME_BASE_CSS = `
*{box-sizing:border-box;margin:0;padding:0}
html,body{width:100%;height:100%;overflow-x:hidden;overflow-y:auto;font-family:'Inter Variable','Inter',-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased}
button{font-family:inherit;cursor:pointer;border:none;background:none;color:inherit}
.mono{font-family:'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,'PingFang SC','Microsoft YaHei',monospace;font-variant-numeric:tabular-nums}
.shell{width:100%;min-height:100%;padding:16px;display:flex;flex-direction:column;justify-content:space-between;gap:12px;position:relative}
.row{display:flex;align-items:center;justify-content:space-between;gap:8px}
.toast{position:fixed;left:12px;right:12px;bottom:12px;padding:7px 11px;border-radius:9px;background:rgba(124,58,237,0.94);color:#fff;font-size:12px;font-weight:600;box-shadow:0 8px 20px rgba(0,0,0,0.35);opacity:0;pointer-events:none;transform:translateY(6px);transition:all .18s ease;z-index:50;text-align:center}
.toast.on{opacity:1;transform:translateY(0)}
`;

const FRAME_TOAST_JS = `
var __t;
function ping(msg){
  var el=document.getElementById('toast');
  if(!el)return;
  el.textContent=msg;
  el.classList.add('on');
  clearTimeout(__t);
  __t=setTimeout(function(){el.classList.remove('on');},1900);
}
`;

function wrapStandaloneDoc(title: string, extraCss: string, bodyHtml: string, extraJs = ''): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><meta name="viewport" content="width=device-width,initial-scale=1"/><title>${escapeHtmlAttr(title)}</title><style>${FRAME_BASE_CSS}${extraCss}</style></head><body>${bodyHtml}<div id="toast" class="toast" role="status"></div><script>${FRAME_TOAST_JS}${extraJs}</script></body></html>`;
}

export function resolveBoardFrameSrcDoc(frame: DesignBoardFrame): string {
  const custom = frame.html?.trim();
  if (custom) {
    if (/^(?:<!doctype\s+html|<html[\s>])/i.test(custom)) {
      return custom;
    }
    return wrapStandaloneDoc(
      `${frame.code} · ${frame.title}`,
      `body{background:#ffffff;color:#0f172a}`,
      `<div class="shell">${custom}</div>`,
    );
  }

  if (!frame.template) {
    return buildDefaultFrameHtml(frame);
  }

  const kind = frame.template;

  if (kind === 'mob-1a') {
    const apps: Array<[string, string]> = [
      ['知识库', '128 篇'],
      ['周报', '第 35 周'],
      ['生图', '4 张新'],
      ['缺陷', '3 待确认'],
      ['市场', '19 技能'],
      ['早报', '今日已更'],
      ['更新', 'V2.4'],
      ['评审', '2 进行中'],
    ];
    const tiles = apps
      .map(
        ([name, sub]) =>
          `<button type="button" class="tile" onclick="ping('1a 宫格点击：进入「${name}」')"><span class="ico">${name.slice(0, 1)}</span><span class="t-name">${name}</span><span class="t-sub">${sub}</span></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#121214;color:#f5f5f4}
      .pill{padding:2px 8px;border-radius:6px;background:rgba(255,255,255,0.07);color:#d6d3d1;font-size:11px}
      .sec-lbl{font-size:12px;font-weight:600;color:#a8a29e;margin-bottom:8px}
      .card{border-radius:14px;padding:13px;background:#1a1a1e;border:1px solid rgba(255,255,255,0.08);margin-bottom:16px}
      .btn-cont{padding:5px 11px;border-radius:8px;background:rgba(255,255,255,0.11);color:#fff;font-size:12px;font-weight:600}
      .btn-cont:hover{background:rgba(255,255,255,0.18)}
      .subline{margin-top:10px;padding-top:9px;border-top:1px solid rgba(255,255,255,0.06);font-size:11px;color:#78716c}
      .grid4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:8px}
      .tile{border-radius:12px;padding:10px 4px;background:#18181c;border:1px solid rgba(255,255,255,0.06);display:flex;flex-direction:column;align-items:center;gap:6px;transition:background .15s}
      .tile:hover{background:#222227}
      .ico{width:34px;height:34px;border-radius:9px;background:rgba(255,255,255,0.07);border:1px solid rgba(255,255,255,0.11);color:#e7e5e4;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:13px}
      .t-name{font-size:12px;font-weight:600;color:#e7e5e4}
      .t-sub{font-size:10.5px;color:#78716c;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:100%}
      .foot{border-radius:13px;padding:12px 14px;background:#18181c;border:1px solid rgba(255,255,255,0.07)}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#a8a29e;margin-bottom:14px">
            <span class="mono">09:41 · MAP Mobile</span>
            <span class="pill">现状 1:1 基准</span>
          </div>
          <div class="sec-lbl">继续上次</div>
          <div class="card">
            <div class="row">
              <div style="min-width:0">
                <div style="font-size:13px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">支付回调重试机制 PRD</div>
                <div style="font-size:12px;color:#a8a29e;margin-top:3px">缺陷智能体 · 3/5 已确认</div>
              </div>
              <button type="button" class="btn-cont" onclick="ping('1a 画面交互：继续上次未完成需求')">继续</button>
            </div>
            <div class="row subline">
              <span>登录页视觉走查配图</span><span>2 小时前</span>
            </div>
          </div>
          <div class="row" style="margin-bottom:9px;font-size:12px">
            <span style="font-weight:600;color:#d6d3d1">常用应用</span>
            <span style="color:#a8a29e;font-weight:500">全部 8</span>
          </div>
          <div class="grid4">${tiles}</div>
        </div>
        <div class="foot row">
          <div>
            <div style="font-size:11.5px;color:#a8a29e">本周团队调用</div>
            <div class="mono" style="font-size:15px;font-weight:700;color:#fff;margin-top:2px">1,420 次</div>
          </div>
          <div style="text-align:right">
            <div style="font-size:12.5px;font-weight:600;color:#d6d3d1">+18.4%</div>
            <div style="font-size:11px;color:#78716c;margin-top:2px">每个成员都有 AI 团队</div>
          </div>
        </div>
      </div>`,
    );
  }

  if (kind === 'mob-1b') {
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#121213;color:#f5f5f4}
      .tag{padding:2px 8px;border-radius:6px;background:rgba(255,255,255,0.07);color:#d6d3d1;font-size:11px;font-weight:600}
      .hero{border-radius:16px;padding:14px;background:#1b1817;border:1px solid rgba(194,94,54,0.38);margin-bottom:15px}
      .dot{width:7px;height:7px;border-radius:50%;background:#d97757;display:inline-block;margin-right:6px}
      .bar{width:100%;height:5px;border-radius:99px;background:rgba(255,255,255,0.1);overflow:hidden;margin:11px 0 12px}
      .bar-in{height:100%;border-radius:99px;background:#c25e36;transition:width .25s ease}
      .cta{width:100%;height:36px;border-radius:10px;background:#b8522b;color:#fff;font-size:12.5px;font-weight:600}
      .cta:hover{background:#c25e36}
      .q-item{border-radius:12px;padding:11px 12px;background:#19191c;border:1px solid rgba(255,255,255,0.07);margin-bottom:8px;cursor:pointer}
      .q-item:hover{background:#212126}
      .dock4{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px}
      .mini{height:33px;border-radius:9px;background:rgba(255,255,255,0.05);border:1px solid rgba(255,255,255,0.07);font-size:12px;font-weight:500;color:#d6d3d1}
      .mini:hover{background:rgba(255,255,255,0.11)}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#a8a29e;margin-bottom:10px">
            <span class="mono">星期二 · 09:42</span>
            <span class="tag">工作队列优先</span>
          </div>
          <div style="font-size:19px;font-weight:700;letter-spacing:-0.01em;margin-bottom:13px">今天有 <span style="color:#d97757">3</span> 件事在等你</div>
          <div class="hero">
            <div class="row" style="font-size:12px;margin-bottom:7px">
              <span style="color:#d97757;font-weight:600;display:inline-flex;align-items:center"><span class="dot"></span>正在进行</span>
              <span class="mono" style="color:#a8a29e">已跑 12m</span>
            </div>
            <div style="font-size:14px;font-weight:700;margin-bottom:4px">支付回调重试机制 PRD</div>
            <div id="q-sub" style="font-size:12px;color:#d6d3d1">缺陷智能体 · 5 条待确认中已处理 3 条</div>
            <div class="bar"><div id="q-bar" class="bar-in" style="width:68%"></div></div>
            <button id="q-btn" type="button" class="cta" onclick="stepQueue()">继续处理第 4 条确认项 -></button>
          </div>
          <div style="font-size:12px;font-weight:600;color:#a8a29e;margin-bottom:8px">在等你 · 2</div>
          <div class="q-item row" onclick="ping('1b 队列项：打开 V2.4 缺陷收效拍板')">
            <div>
              <div style="font-size:12.5px;font-weight:600">V2.4 缺陷收效核对</div>
              <div style="font-size:11.5px;color:#a8a29e;margin-top:2px">3 条待你拍板 · 1 小时前</div>
            </div>
            <span style="font-size:12px;color:#d6d3d1;font-weight:500">处理 -></span>
          </div>
          <div class="q-item row" onclick="ping('1b 队列项：审阅第 35 周周报草稿')">
            <div>
              <div style="font-size:12.5px;font-weight:600">第 35 周周报草稿已生成</div>
              <div style="font-size:11.5px;color:#a8a29e;margin-top:2px">周报秘书 · 昨天 18:40</div>
            </div>
            <span style="font-size:12px;color:#a8a29e">审阅 -></span>
          </div>
        </div>
        <div>
          <div style="font-size:11.5px;color:#78716c;margin-bottom:7px">快捷应用横滑条</div>
          <div class="dock4">
            <button type="button" class="mini" onclick="ping('1b 快捷启动：知识库')">知识库</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：周报')">周报</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：生图')">生图</button>
            <button type="button" class="mini" onclick="ping('1b 快捷启动：缺陷')">缺陷</button>
          </div>
        </div>
      </div>`,
      `
      var adv=false;
      function stepQueue(){
        adv=!adv;
        document.getElementById('q-bar').style.width=adv?'84%':'68%';
        document.getElementById('q-sub').textContent=adv?'缺陷智能体 · 5 条待确认中已处理 4 条':'缺陷智能体 · 5 条待确认中已处理 3 条';
        document.getElementById('q-btn').textContent=adv?'已推进至 84% · 点击回看':'继续处理第 4 条确认项 ->';
        ping(adv?'1b 交互：已推进至 84%':'1b 交互：已切回 68% 队列视图');
      }
      `,
    );
  }

  if (kind === 'mob-1c') {
    const agents: Array<[string, string, string]> = [
      ['质检员', '3 待确认', '今日收敛 5 条缺陷'],
      ['周报秘书', '草稿就绪', '第 35 周 · 昨天 18:40'],
      ['知识馆长', '在岗', '归档 4 份评审纪要'],
      ['架构侦探', '在岗', '完成 2 次调用链追踪'],
    ];
    const cards = agents
      .map(
        ([role, badge, desc]) =>
          `<button type="button" class="ag-card" data-role="${role}" onclick="pickAgent('${role}','${desc}')"><div class="row" style="margin-bottom:8px"><span style="width:7px;height:7px;border-radius:50%;background:#a8a29e"></span><span style="font-size:11px;padding:2px 6px;border-radius:5px;background:rgba(255,255,255,0.07);color:#d6d3d1;font-weight:500">${badge}</span></div><div style="font-size:13px;font-weight:700;color:#f5f5f4;margin-bottom:3px">${role}</div><div style="font-size:11.5px;color:#a8a29e;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">${desc}</div></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#121315;color:#f5f5f4}
      .stage{border-radius:16px;padding:14px;background:#1b1a1c;border:1px solid rgba(255,255,255,0.14);margin-bottom:13px}
      .ava{width:34px;height:34px;border-radius:10px;background:rgba(217,119,87,0.18);color:#e29578;display:flex;align-items:center;justify-content:center;font-weight:700;font-size:13px;flex:none}
      .bar{width:100%;height:5px;border-radius:99px;background:rgba(255,255,255,0.1);overflow:hidden;margin-top:11px}
      .bar-in{width:75%;height:100%;border-radius:99px;background:#d97757}
      .grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:9px}
      .ag-card{border-radius:13px;padding:11px;text-align:left;background:#191a1e;border:1px solid rgba(255,255,255,0.08);transition:border-color .15s,background .15s}
      .ag-card:hover{background:#212228}
      .foot{border-radius:12px;padding:10px 13px;background:#18191d;border:1px solid rgba(255,255,255,0.07);font-size:12px}
      `,
      `<div class="shell">
        <div>
          <div style="font-size:12px;font-weight:500;color:#a8a29e;margin-bottom:4px">每个成员，都有一支 AI 团队</div>
          <div class="row" style="margin-bottom:13px">
            <span style="font-size:19px;font-weight:700">你的团队</span>
            <span class="mono" style="font-size:12px;color:#d6d3d1;font-weight:500">8 位在岗 · 1 位运行中</span>
          </div>
          <div class="stage">
            <div class="row">
              <div style="display:flex;align-items:center;gap:10px;min-width:0">
                <span id="ag-ava" class="ava">视</span>
                <div style="min-width:0">
                  <div id="ag-name" style="font-size:13px;font-weight:700">视觉设计师</div>
                  <div id="ag-desc" style="font-size:11.5px;color:#a8a29e;margin-top:2px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis">正在出图：百宝箱深浅双主题卡 3/4</div>
                </div>
              </div>
              <span class="mono" style="font-size:12px;color:#a8a29e;flex:none">约 40s</span>
            </div>
            <div class="bar"><div class="bar-in"></div></div>
          </div>
          <div class="grid2">${cards}</div>
        </div>
        <div class="foot row">
          <span style="color:#a8a29e">点选任意工位可切换主舞台值守预览</span>
          <span class="mono" style="color:#d6d3d1;font-weight:600">在岗 8/8</span>
        </div>
      </div>`,
      `
      function pickAgent(role,desc){
        document.getElementById('ag-name').textContent=role;
        document.getElementById('ag-desc').textContent='当前值守：'+desc;
        var ava=document.getElementById('ag-ava');
        ava.textContent=role.slice(0,1);
        document.querySelectorAll('.ag-card').forEach(function(b){
          b.style.borderColor=b.dataset.role===role?'rgba(255,255,255,0.32)':'rgba(255,255,255,0.08)';
        });
        ping('1c 工位切换：已聚焦「'+role+'」');
      }
      `,
    );
  }

  if (kind === 'mob-1d') {
    const chips: Array<[string, string]> = [
      ['周报整理', '把 V2.4 本周已修复的 14 个缺陷整理成客户可懂的周报摘要'],
      ['缺陷排查', '拉取分享链接里的阻塞缺陷并按模块列出修复优先级'],
      ['生图补齐', '扫描百宝箱里缺少深色模式的卡片并生成对应配图'],
      ['知识归档', '将今天的设计评审结论同步到产品知识库目录'],
    ];
    const chipHtml = chips
      .map(
        ([lbl, txt]) =>
          `<button type="button" class="chip" onclick="setPrompt('${txt}')">${lbl}</button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#f7f5f0;color:#1c1917;transition:background .2s,color .2s}
      body.dark{background:#121316;color:#f4f4f5}
      .t-btn{padding:5px 10px;border-radius:8px;background:#ffffff;border:1px solid rgba(28,25,23,0.14);font-size:11.5px;font-weight:600;color:#1c1917}
      body.dark .t-btn{background:#1c1e24;border-color:rgba(255,255,255,0.14);color:#f4f4f5}
      .box{border-radius:16px;padding:14px;background:#ffffff;border:1px solid rgba(28,25,23,0.13);box-shadow:0 4px 14px rgba(28,25,23,0.04);margin-bottom:14px}
      body.dark .box{background:#1b1d23;border-color:rgba(255,255,255,0.12);box-shadow:none}
      .sub{color:#78716c;font-size:12px}
      body.dark .sub{color:#a1a1aa}
      .line{border-top:1px solid rgba(28,25,23,0.11)}
      body.dark .line{border-top-color:rgba(255,255,255,0.11)}
      .send{padding:6px 13px;border-radius:9px;background:#1c1917;color:#fff;font-size:12px;font-weight:600}
      body.dark .send{background:#f4f4f5;color:#18181b}
      .chips{display:flex;flex-wrap:wrap;gap:7px}
      .chip{padding:6px 11px;border-radius:9px;background:#ffffff;border:1px solid rgba(28,25,23,0.13);font-size:12px;font-weight:500}
      body.dark .chip{background:#1b1d23;border-color:rgba(255,255,255,0.13);color:#e4e4e7}
      `,
      `<div class="shell">
        <div>
          <div class="row" style="margin-bottom:20px">
            <span class="mono" style="font-size:12px;font-weight:700;letter-spacing:0.05em">MAP · PROMPT</span>
            <button id="theme-btn" type="button" class="t-btn" onclick="flipPaper()">暖纸浅色 · 切深墨</button>
          </div>
          <div style="font-size:12px;font-weight:500;color:#9a3412;margin-bottom:5px">每个成员，都有一支 AI 团队</div>
          <div style="font-size:22px;font-weight:700;letter-spacing:-0.015em;margin-bottom:16px">今天要做什么？</div>
          <div class="box">
            <div id="p-txt" style="font-size:13px;line-height:1.55;min-height:56px;font-weight:500;margin-bottom:10px">把 V2.4 本周已修复的 14 个缺陷整理成客户可懂的周报摘要</div>
            <div class="row line" style="padding-top:10px">
              <span class="sub">说一句话，自动路由对应智能体</span>
              <button type="button" class="send" onclick="ping('1d 派活发送：已路由给周报秘书与缺陷智能体')">立即派活</button>
            </div>
          </div>
          <div class="sub" style="font-weight:500;margin-bottom:8px">或者点胶囊一键填词：</div>
          <div class="chips">${chipHtml}</div>
        </div>
        <div class="row line sub" style="padding-top:12px">
          <span>最近派活：V2.3 缺陷收效</span>
          <span class="mono">12 分钟前</span>
        </div>
      </div>`,
      `
      function setPrompt(t){
        document.getElementById('p-txt').textContent=t;
        ping('1d 胶囊填词已更新');
      }
      function flipPaper(){
        var d=document.body.classList.toggle('dark');
        document.getElementById('theme-btn').textContent=d?'深墨暗色 · 切暖纸':'暖纸浅色 · 切深墨';
        ping(d?'1d 已切换为深墨暗色态':'1d 已切换为暖纸浅色态');
      }
      `,
    );
  }

  if (kind === 'mob-1e') {
    const bars = [44, 62, 54, 82, 72, 104, 94];
    const days = ['一', '二', '三', '四', '五', '六', '日'];
    const cols = bars
      .map(
        (h, i) =>
          `<div style="flex:1;display:flex;flex-direction:column;align-items:center;gap:7px"><div style="width:100%;height:${h}px;border-radius:6px 6px 2px 2px;background:${i === 5 ? '#e7e5e4' : 'rgba(231,229,228,0.24)'}"></div><span class="mono" style="font-size:11px;color:#a8a29e">${days[i]}</span></div>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#131417;color:#f5f5f4}`,
      `<div class="shell">
        <div>
          <div class="row" style="font-size:12px;color:#d6d3d1;margin-bottom:14px">
            <span class="mono">导入自 .dc.html · 1e</span>
            <span style="padding:2px 8px;border-radius:6px;background:rgba(255,255,255,0.08);border:1px solid rgba(255,255,255,0.14)">七日产能读数</span>
          </div>
          <div style="font-size:12px;color:#a8a29e">近 7 日 AI 团队交付闭环</div>
          <div class="mono" style="font-size:24px;font-weight:700;margin:6px 0 16px">148 <span style="font-size:12.5px;font-weight:500;color:#a8a29e">件已完成 (+24%)</span></div>
          <div style="border-radius:16px;padding:16px;background:#1b1c21;border:1px solid rgba(255,255,255,0.1);margin-bottom:14px">
            <div style="display:flex;align-items:flex-end;justify-content:space-between;gap:9px;height:136px;padding-top:12px">${cols}</div>
          </div>
          <div style="border-radius:12px;padding:12px;background:#191a1f;border:1px solid rgba(255,255,255,0.07);font-size:12px;color:#d6d3d1;line-height:1.5">
            缺陷一次闭环率 <strong>94.2%</strong> · 设计交接通过率 <strong>88.5%</strong>
          </div>
        </div>
        <div style="border-radius:12px;padding:11px 13px;background:#191a1f;border:1px solid rgba(255,255,255,0.07);font-size:12px;color:#a8a29e">
          兼容外部导入的 <code class="mono" style="color:#f5f5f4">.html / .dc.html</code>，独立沙箱隔离渲染。
        </div>
      </div>`,
    );
  }

  if (kind === 'gw-split') {
    const rows: Array<[string, string, string, string, string, number]> = [
      ['req_98f2a1', 'claude-opus-4-6', '200 OK', '1.42s', '3,840 tok', 340],
      ['req_98f29c', 'gemini-2.5-pro', '200 OK', '0.89s', '1,920 tok', 210],
      ['req_98f290', 'deepseek-r1', '429 Retry->OK', '2.31s', '4,110 tok', 460],
      ['req_98f284', 'claude-sonnet-4-5', '200 OK', '0.64s', '1,280 tok', 175],
    ];
    const listHtml = rows
      .map(
        (r, idx) =>
          `<button type="button" class="tr-row${idx === 0 ? ' active' : ''}" data-idx="${idx}" onclick="pickTrace(${idx},'${r[0]}','${r[1]}',${r[5]})"><div class="row" style="margin-bottom:5px"><code class="mono" style="color:#f4f4f5;font-weight:600;font-size:12.5px">${r[0]}</code><span class="mono" style="font-size:12px;font-weight:600;color:${r[2].includes('429') ? '#fdba74' : '#a1a1aa'}">${r[2]}</span></div><div class="row" style="font-size:12px;color:#71717a"><span>模型：${r[1]}</span><span class="mono">${r[3]} · ${r[4]}</span></div></button>`,
      )
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `
      body{background:#121316;color:#f4f4f5}
      .hdr{padding-bottom:12px;margin-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.09)}
      .badge{padding:3px 8px;border-radius:6px;background:rgba(255,255,255,0.08);color:#e4e4e7;font-size:12px;font-weight:600}
      .cols{display:grid;grid-template-columns:7fr 5fr;gap:12px;flex:1;min-height:0}
      .list{display:flex;flex-direction:column;gap:8px}
      .tr-row{border-radius:12px;padding:12px;text-align:left;background:#191b20;border:1px solid rgba(255,255,255,0.08);transition:all .14s}
      .tr-row:hover{background:#20232a}
      .tr-row.active{background:#20232a;border-color:rgba(255,255,255,0.34)}
      .audit{border-radius:12px;padding:14px;background:#0e0f12;border:1px solid rgba(255,255,255,0.1);display:flex;flex-direction:column;justify-content:space-between;font-size:12.5px;line-height:1.7}
      `,
      `<div class="shell" style="justify-content:flex-start">
        <div class="row hdr">
          <div style="display:flex;align-items:center;gap:9px">
            <span class="badge">LLMGW · 方案 A</span>
            <span style="font-size:14px;font-weight:700">双栏流式调用链与上游原始回执审计台</span>
          </div>
          <span class="mono" style="font-size:12px;color:#a1a1aa;font-weight:500">RPM 412 · P95 1.38s</span>
        </div>
        <div class="cols">
          <div class="list">${listHtml}</div>
          <div class="audit mono">
            <div>
              <div style="color:#a1a1aa;font-weight:600;margin-bottom:8px">// 上游脱敏响应审计证据</div>
              <div id="audit-body" style="color:#e4e4e7">
                traceId: "req_98f2a1"<br/>
                upstreamModel: "claude-opus-4-6"<br/>
                ttftMs: 340<br/>
                streamChunks: 94<br/>
                auditStored: true
              </div>
            </div>
            <div style="color:#a1a1aa;padding-top:10px;border-top:1px solid rgba(255,255,255,0.09);font-size:11.5px">点左侧任意请求行实时切换回执</div>
          </div>
        </div>
      </div>`,
      `
      function pickTrace(idx,id,model,ttft){
        document.querySelectorAll('.tr-row').forEach(function(b){
          b.classList.toggle('active',Number(b.dataset.idx)===idx);
        });
        document.getElementById('audit-body').innerHTML='traceId: "'+id+'"<br/>upstreamModel: "'+model+'"<br/>ttftMs: '+ttft+'<br/>streamChunks: 94<br/>auditStored: true';
        ping('方案 A：已切换至 '+id+' 上游审计证据');
      }
      `,
    );
  }

  if (kind === 'gw-matrix') {
    const kpis: Array<[string, string, string]> = [
      ['总吞吐 RPM', '412 / min', '+14% 峰值'],
      ['全局首字 P95', '248 ms', '较昨日 -32ms'],
      ['自动故障转移', '2 次无感接管', '429 零透出'],
      ['缓存命中节省', '18.6%', '今日省 142k tok'],
    ];
    const channels: Array<[string, string, string, boolean]> = [
      ['Anthropic 主通道', '99.94%', '310ms TTFT · 权重 60%', false],
      ['Vertex Gemini 通道', '99.88%', '205ms TTFT · 权重 30%', false],
      ['备用故障转移池', '待命热备', '自动接管 429 · 权重 10%', true],
    ];
    const kpiHtml = kpis
      .map(
        ([k, v, sub]) =>
          `<div style="border-radius:12px;padding:11px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.09)"><div style="font-size:11.5px;color:#a1a1aa">${k}</div><div class="mono" style="font-size:15px;font-weight:700;color:#fff;margin-top:4px">${v}</div><div style="font-size:11px;color:#a1a1aa;margin-top:3px">${sub}</div></div>`,
      )
      .join('');
    const chHtml = channels
      .map(([name, sla, lat, warm]) => {
        const barCol = warm ? '#d97757' : '#d4d4d8';
        return `<div style="border-radius:13px;padding:14px;background:#181a20;border:1px solid rgba(255,255,255,0.1);display:flex;flex-direction:column;gap:8px;cursor:pointer" onclick="ping('方案 B：查看「${name}」实时熔断阈值')"><div class="row"><span style="width:7px;height:7px;border-radius:50%;background:${warm ? '#d97757' : '#86efac'}"></span><span class="mono" style="font-size:12px;font-weight:600;color:#e4e4e7">${sla}</span></div><div style="font-size:13px;font-weight:700">${name}</div><div class="mono" style="font-size:11.5px;color:#a1a1aa">${lat}</div><div style="height:48px;border-radius:8px;background:rgba(0,0,0,0.28);padding:6px;display:flex;align-items:flex-end;gap:6px"><span style="flex:1;height:16px;border-radius:3px;background:${barCol};opacity:0.25"></span><span style="flex:1;height:26px;border-radius:3px;background:${barCol};opacity:0.4"></span><span style="flex:1;height:21px;border-radius:3px;background:${barCol};opacity:0.35"></span><span style="flex:1;height:34px;border-radius:3px;background:${barCol};opacity:0.62"></span><span style="flex:1;height:30px;border-radius:3px;background:${barCol};opacity:0.85"></span></div></div>`;
      })
      .join('');
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#121316;color:#f4f4f5}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:12px;border-bottom:1px solid rgba(255,255,255,0.09)">
          <div style="display:flex;align-items:center;gap:9px">
            <span style="padding:3px 8px;border-radius:6px;background:rgba(255,255,255,0.08);color:#e4e4e7;font-size:12px;font-weight:600">LLMGW · 方案 B</span>
            <span style="font-size:14px;font-weight:700">供应商拓扑路由矩阵与自动降级热力台</span>
          </div>
          <span class="mono" style="font-size:12px;color:#a1a1aa;font-weight:500">3 通道健康 · 0 阻断</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px">${kpiHtml}</div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:12px">${chHtml}</div>
        <div class="row" style="border-radius:11px;padding:10px 14px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.07);font-size:12px">
          <span style="color:#a1a1aa">对比焦点：方案 A 强于单次流式排障，方案 B 强于全局路由权重与熔断态势</span>
          <span class="mono" style="color:#e4e4e7;font-weight:600">宽屏 HTML 画框</span>
        </div>
      </div>`,
    );
  }

  if (kind === 'cds-table') {
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#131418;color:#f4f4f5}table{width:100%;border-collapse:collapse;font-size:12px}th,td{padding:10px 8px;text-align:left;border-bottom:1px solid rgba(255,255,255,0.08)}th{color:#a1a1aa;font-weight:600}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.09)">
          <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
          <span class="mono" style="font-size:12px;color:#a1a1aa">${escapeHtmlAttr(frame.file)}</span>
        </div>
        <table>
          <thead><tr><th>分支</th><th>运行 SHA</th><th>容器</th><th>状态</th></tr></thead>
          <tbody>
            <tr><td class="mono" style="color:#f4f4f5">main</td><td class="mono">d5610b7</td><td>3/3</td><td style="color:#d4d4d8">基线健康</td></tr>
            <tr><td class="mono" style="color:#e4e4e7">feat/figjam-board</td><td class="mono">0598cce</td><td>2/2</td><td style="color:#d4d4d8">预览就绪</td></tr>
            <tr><td class="mono" style="color:#a1a1aa">fix/loading-skeleton</td><td class="mono">98a41c2</td><td>0/2</td><td style="color:#71717a">已合并 #2283</td></tr>
          </tbody>
        </table>
        <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.09);font-size:12px;color:#a1a1aa">
          <span>早期高密表格方案永久独立留存</span>
          <span style="color:#d4d4d8">已被 DSN-88B310 引用</span>
        </div>
      </div>`,
    );
  }

  if (kind === 'cds-lanes') {
    return wrapStandaloneDoc(
      frame.title,
      `body{background:#131418;color:#f4f4f5}.lane{border-radius:11px;padding:10px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);display:flex;flex-direction:column;gap:8px}`,
      `<div class="shell">
        <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.09)">
          <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
          <span class="mono" style="font-size:12px;color:#a1a1aa">${escapeHtmlAttr(frame.file)}</span>
        </div>
        <div style="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:9px;flex:1;align-items:stretch;padding:4px 0">
          <div class="lane"><div style="font-size:11.5px;color:#d4d4d8;font-weight:600">构建部署中 · 1</div><div style="border-radius:8px;padding:9px;background:#1c1e24;font-size:11.5px">chore/token-sync<div class="mono" style="color:#a1a1aa;margin-top:4px">镜像打包 42s</div></div></div>
          <div class="lane"><div style="font-size:11.5px;color:#e4e4e7;font-weight:600">预览就绪 · 2</div><div style="border-radius:8px;padding:9px;background:#1c1e24;border:1px solid rgba(255,255,255,0.16);font-size:11.5px">feat/figjam-board<div class="mono" style="color:#d4d4d8;margin-top:4px">2 容器绿灯</div></div></div>
          <div class="lane"><div style="font-size:11.5px;color:#e4e4e7;font-weight:600">主干基线 · 1</div><div style="border-radius:8px;padding:9px;background:#1c1e24;border:1px solid rgba(255,255,255,0.16);font-size:11.5px">main<div class="mono" style="color:#d4d4d8;margin-top:4px">d5610b7 稳定</div></div></div>
        </div>
        <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.09);font-size:12px;color:#a1a1aa">
          <span>三泳道阶段看板探索草图独立留存</span>
          <span style="color:#d4d4d8">已被 DSN-88B310 引用</span>
        </div>
      </div>`,
    );
  }

  return wrapStandaloneDoc(
    frame.title,
    `body{background:#131418;color:#f4f4f5}`,
    `<div class="shell">
      <div class="row" style="padding-bottom:10px;border-bottom:1px solid rgba(255,255,255,0.09)">
        <span style="font-size:13px;font-weight:700">${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)}</span>
        <span class="mono" style="font-size:12px;color:#a1a1aa">${escapeHtmlAttr(frame.file)}</span>
      </div>
      <div style="display:flex;flex-direction:column;gap:10px;margin:auto 0;padding:8px 0">
        <div class="row" style="border-radius:12px;padding:13px;background:#1b1d23;border:1px solid rgba(255,255,255,0.2);font-size:12.5px">
          <span style="font-weight:700;color:#f4f4f5">main (基线运行中)</span>
          <span class="mono" style="color:#d4d4d8">d5610b7 · 绿灯</span>
        </div>
        <div class="row" style="border-radius:12px;padding:13px;margin-left:22px;background:#191b20;border:1px solid rgba(255,255,255,0.12);font-size:12.5px">
          <span style="font-weight:600;color:#e4e4e7">feat/figjam-board-canvas</span>
          <span class="mono" style="color:#a1a1aa">预览就绪 · 2 容器</span>
        </div>
        <div class="row" style="border-radius:12px;padding:13px;margin-left:22px;background:rgba(255,255,255,0.04);border:1px solid rgba(255,255,255,0.08);font-size:12.5px">
          <span style="color:#a1a1aa">fix/loading-skeleton</span>
          <span class="mono" style="color:#71717a">已合并 #2283</span>
        </div>
      </div>
      <div class="row" style="padding-top:10px;border-top:1px solid rgba(255,255,255,0.09);font-size:12px;color:#a1a1aa">
        <span>早期探索草图永久独立留存在本画板</span>
        <span style="color:#d4d4d8">已被 DSN-88B310 引用</span>
      </div>
    </div>`,
  );
}

export interface BoardElementMetrics {
  fontSize: number;
  fontWeight: number;
  borderRadius: number;
  padX: number;
  padY: number;
  offsetX: number;
  offsetY: number;
}

export interface BoardVisualTweakItem {
  elId: string;
  selector: string;
  tag: string;
  textLabel: string;
  base: BoardElementMetrics;
  current: BoardElementMetrics;
  changedProps: Array<keyof BoardElementMetrics>;
}

export interface BoardPickedElementSnapshot extends BoardVisualTweakItem {
  rect: { x: number; y: number; width: number; height: number };
  drillRequested?: boolean;
}

export function formatBoardVisualTweakPatch(params: {
  boardId: string;
  frameCode: string;
  frameTitle?: string;
  tweaks: readonly BoardVisualTweakItem[];
  intentNote?: string;
}): string {
  const activeTweaks = params.tweaks.filter(item => item.changedProps.length > 0);
  const cleanTitle = params.frameTitle
    ? cleanPortableFrameTitle(params.frameCode, params.frameTitle)
    : '';
  const header = `[视觉微调补丁 · ${params.boardId} / ${params.frameCode}${cleanTitle ? ` ${cleanTitle}` : ''}]`;
  const lines: string[] = [header];

  activeTweaks.forEach((item, index) => {
    const b = item.base;
    const c = item.current;
    const decls: string[] = [];
    if (c.fontSize !== b.fontSize) {
      decls.push(`font-size: ${c.fontSize}px (原 ${b.fontSize}px)`);
    }
    if (c.fontWeight !== b.fontWeight) {
      decls.push(`font-weight: ${c.fontWeight} (原 ${b.fontWeight})`);
    }
    if (c.borderRadius !== b.borderRadius) {
      const nextR = c.borderRadius >= 999 ? '999px' : `${c.borderRadius}px`;
      const prevR = b.borderRadius >= 999 ? '999px' : `${b.borderRadius}px`;
      decls.push(`border-radius: ${nextR} (原 ${prevR})`);
    }
    if (c.padX !== b.padX) {
      decls.push(`padding-inline: ${c.padX}px (原 ${b.padX}px)`);
    }
    if (c.padY !== b.padY) {
      decls.push(`padding-block: ${c.padY}px (原 ${b.padY}px)`);
    }
    if (c.offsetX !== b.offsetX || c.offsetY !== b.offsetY) {
      decls.push(`translate: ${c.offsetX}px ${c.offsetY}px`);
    }
    const labelPart = item.textLabel ? ` ("${item.textLabel}")` : '';
    lines.push(`- 目标 ${index + 1}: \`${item.selector}\`${labelPart}`);
    if (decls.length > 0) {
      lines.push(`  ${decls.join('; ')}`);
    }
  });

  const cleanIntent = params.intentNote?.trim();
  if (cleanIntent) {
    lines.push(`- 设计意图: ${cleanIntent}`);
  }
  return lines.join('\n');
}

export interface BoardProtoNavInput {
  navKind?: 'placeholder' | 'route' | 'external' | 'form';
  href?: string;
  frameHint?: string;
  label?: string;
  isNav?: boolean;
}

export function resolveBoardSiblingFrameTarget<
  T extends Pick<DesignBoardFrame, 'id' | 'code' | 'title' | 'file'>,
>(
  frames: readonly T[],
  currentFrameId: string,
  input: BoardProtoNavInput,
): { kind: 'switch' | 'current'; frame: T } | null {
  if (!frames.length) return null;

  const matchExplicitToken = (raw: string): T | undefined => {
    const token = raw.trim();
    if (!token || token === '#') return undefined;
    const lower = token.toLowerCase();
    if (
      lower.startsWith('javascript:') ||
      lower.startsWith('http://') ||
      lower.startsWith('https://') ||
      lower.startsWith('//') ||
      lower.startsWith('mailto:') ||
      lower.startsWith('tel:')
    ) {
      return undefined;
    }
    const qIdx = token.indexOf('?');
    if (qIdx >= 0) {
      const qs = token.slice(qIdx + 1).split('#')[0];
      const sp = new URLSearchParams(qs);
      const qFrame = sp.get('frame')?.trim();
      if (qFrame) {
        const qLower = qFrame.toLowerCase();
        const byParam = frames.find(
          f => f.id.toLowerCase() === qLower || f.code.toLowerCase() === qLower,
        );
        if (byParam) return byParam;
      }
    }
    const cleanPath = token
      .split('#')[0]
      .split('?')[0]
      .replace(/^(?:\.\/|\/)+/, '')
      .replace(/^frames\//i, '')
      .trim();
    if (!cleanPath) return undefined;
    const pathLower = cleanPath.toLowerCase();
    const stemLower = pathLower.replace(/\.dc\.html$/i, '').replace(/\.html?$/i, '');
    return frames.find(f => {
      const fId = f.id.toLowerCase();
      const fCode = f.code.toLowerCase();
      const fFile = f.file.replace(/^frames\//i, '').toLowerCase();
      const fStem = fFile.replace(/\.dc\.html$/i, '').replace(/\.html?$/i, '');
      return (
        fId === pathLower ||
        fCode === pathLower ||
        fCode === stemLower ||
        fFile === pathLower ||
        fStem === stemLower
      );
    });
  };

  const explicitHit =
    (input.frameHint ? matchExplicitToken(input.frameHint) : undefined) ??
    (input.href ? matchExplicitToken(input.href) : undefined);
  if (explicitHit) {
    return {
      kind: explicitHit.id === currentFrameId ? 'current' : 'switch',
      frame: explicitHit,
    };
  }

  if (input.isNav && input.label) {
    const rawLabel = input.label.replace(/\s+/g, ' ').trim();
    const strippedDigits = rawLabel.replace(/\s*\d+(?:\.\d+)?[kKmM%]?$/, '').trim();
    const candidates = [strippedDigits, rawLabel].filter(s => s.length >= 2 && s.length <= 20);
    let bestFrame: T | undefined;
    let bestScore = 0;

    for (const cand of candidates) {
      const candLower = cand.toLowerCase();
      for (const frame of frames) {
        const cleanTitle = cleanPortableFrameTitle(frame.code, frame.title);
        const segments = cleanTitle
          .split(/[·/｜|—\-:：]/)
          .map(seg => seg.trim())
          .filter(Boolean);
        let score = 0;
        if (cleanTitle.toLowerCase() === candLower) {
          score = 100;
        } else if (segments.some(seg => seg.toLowerCase() === candLower)) {
          // Prefer root/overview screen (fewer sub-state segments) over sub-state detail screens
          score = Math.max(40, 88 - Math.max(0, segments.length - 1) * 12);
        }
        if (score > 0 && frame.id !== currentFrameId) {
          score += 3;
        }
        if (score > bestScore) {
          bestScore = score;
          bestFrame = frame;
        }
      }
      if (bestFrame) break;
    }

    if (bestFrame) {
      return {
        kind: bestFrame.id === currentFrameId ? 'current' : 'switch',
        frame: bestFrame,
      };
    }
  }

  return null;
}

export type DesignBoardInputMode = 'auto' | 'trackpad' | 'mouse';

export interface BoardWheelEventSample {
  deltaX: number;
  deltaY: number;
  deltaMode: number;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  /** Chromium / WebKit legacy wheelDeltaY (notched mouse wheel = non-zero multiple of 120; Mac trackpad precise scroll = -3 * deltaY). */
  wheelDeltaY?: number;
  /** Monotonic timestamp in ms (performance.now() or WheelEvent.timeStamp). */
  timeStamp?: number;
  /** True on macOS / MacBook / Magic Trackpad platforms. */
  isMac?: boolean;
}

export interface BoardWheelStreamState {
  device: 'trackpad' | 'mouse' | null;
  lastEventAt: number;
  lastTrackpadAt: number;
  streakCount: number;
}

export interface ClassifiedBoardWheelResult {
  action: 'zoom' | 'pan';
  source: 'pinch' | 'trackpad' | 'mouse';
  normX: number;
  normY: number;
  panDx: number;
  panDy: number;
  zoomSensitivity: number;
}

export function createBoardWheelStreamState(): BoardWheelStreamState {
  return {
    device: null,
    lastEventAt: -Infinity,
    lastTrackpadAt: -Infinity,
    streakCount: 0,
  };
}

export function detectMacLikePlatform(nav?: {
  platform?: string;
  userAgent?: string;
  maxTouchPoints?: number;
}): boolean {
  const source =
    nav ??
    (typeof navigator !== 'undefined'
      ? {
          platform: navigator.platform,
          userAgent: navigator.userAgent,
          maxTouchPoints: navigator.maxTouchPoints,
        }
      : undefined);
  if (!source) return false;
  const plat = String(source.platform ?? '');
  const ua = String(source.userAgent ?? '');
  if (/Mac|iPod|iPhone|iPad/i.test(plat)) return true;
  if (/Macintosh|Mac OS X/i.test(ua)) return true;
  return false;
}

/**
 * Shared Apple Mac trackpad pinch sensitivity & Present mode zoom bounds
 * (SSOT per `.claude/rules/gesture-unification.md`).
 */
export const BOARD_FINE_PINCH_SENSITIVITY = 0.015;
export const BOARD_COARSE_PINCH_SENSITIVITY = 0.0065;
export const BOARD_PINCH_MAX_STEP = 0.28;
export const MIN_PRESENT_ZOOM = 0.5;
export const MAX_PRESENT_ZOOM = 3;

export function computeBoardPinchZoomStep(deltaY: number, deltaMode = 0): number {
  const normDy = deltaMode === 1 ? deltaY * 18 : deltaMode === 2 ? deltaY * 120 : deltaY;
  const finePinch = deltaMode === 0 && Math.abs(normDy) < 28;
  const sensitivity = finePinch ? BOARD_FINE_PINCH_SENSITIVITY : BOARD_COARSE_PINCH_SENSITIVITY;
  return Math.max(-BOARD_PINCH_MAX_STEP, Math.min(BOARD_PINCH_MAX_STEP, -normDy * sensitivity));
}

export function computeNextPresentZoom(currentZoom: number, deltaY: number, deltaMode = 0): number {
  const step = computeBoardPinchZoomStep(deltaY, deltaMode);
  return Number(Math.min(MAX_PRESENT_ZOOM, Math.max(MIN_PRESENT_ZOOM, currentZoom * Math.exp(step))).toFixed(4));
}

export function computeNextPresentZoomByRatio(currentZoom: number, scaleRatio: number): number {
  if (!Number.isFinite(scaleRatio) || scaleRatio <= 0) return currentZoom;
  return Number(Math.min(MAX_PRESENT_ZOOM, Math.max(MIN_PRESENT_ZOOM, currentZoom * scaleRatio)).toFixed(4));
}

/**
 * Classifies a 2D canvas wheel event so Apple Mac trackpads (two-finger 2D pan + two-finger pinch zoom)
 * and physical notched mouse wheels (wheel zoom + drag/Shift+wheel pan) coexist without mid-swipe conflict.
 */
export function classifyBoardWheelEvent(
  sample: BoardWheelEventSample,
  state: BoardWheelStreamState,
  mode: DesignBoardInputMode = 'auto',
): ClassifiedBoardWheelResult {
  const unitScale = sample.deltaMode === 1 ? 18 : sample.deltaMode === 2 ? 240 : 1;
  const normX = sample.deltaX * unitScale;
  const normY = sample.deltaY * unitScale;
  const now =
    typeof sample.timeStamp === 'number' && Number.isFinite(sample.timeStamp)
      ? sample.timeStamp
      : state.lastEventAt > -Infinity
        ? state.lastEventAt + 16
        : 0;

  if (sample.ctrlKey || sample.metaKey) {
    if (sample.deltaMode === 0 && Math.abs(normY) < 28 && sample.ctrlKey && !sample.metaKey) {
      state.lastTrackpadAt = now;
    }
    const finePinch = sample.deltaMode === 0 && Math.abs(normY) < 28;
    return {
      action: 'zoom',
      source: 'pinch',
      normX,
      normY,
      panDx: 0,
      panDy: 0,
      zoomSensitivity: finePinch ? BOARD_FINE_PINCH_SENSITIVITY : BOARD_COARSE_PINCH_SENSITIVITY,
    };
  }

  if (mode === 'trackpad') {
    state.device = 'trackpad';
    state.lastEventAt = now;
    state.lastTrackpadAt = now;
    const shiftHoriz = Boolean(sample.shiftKey) && normX === 0;
    return {
      action: 'pan',
      source: 'trackpad',
      normX,
      normY,
      panDx: shiftHoriz ? normY : normX,
      panDy: shiftHoriz ? 0 : normY,
      zoomSensitivity: 0.0016,
    };
  }

  if (mode === 'mouse') {
    state.device = 'mouse';
    state.lastEventAt = now;
    const shiftHoriz = Boolean(sample.shiftKey);
    const dominantHoriz = Math.abs(normX) > Math.abs(normY) && Math.abs(normX) > 0;
    if (shiftHoriz || dominantHoriz) {
      return {
        action: 'pan',
        source: 'mouse',
        normX,
        normY,
        panDx: shiftHoriz && normX === 0 ? normY : normX,
        panDy: shiftHoriz && normX === 0 ? 0 : normY,
        zoomSensitivity: 0.0016,
      };
    }
    return {
      action: 'zoom',
      source: 'mouse',
      normX,
      normY,
      panDx: 0,
      panDy: 0,
      zoomSensitivity: 0.0016,
    };
  }

  const dt = now - state.lastEventAt;
  if (!(dt >= 0 && dt <= 280)) {
    state.device = null;
    state.streakCount = 0;
  }
  state.lastEventAt = now;
  state.streakCount += 1;

  if (sample.deltaMode !== 0) {
    state.device = 'mouse';
  } else {
    const hasHoriz = Math.abs(sample.deltaX) > 0;
    const hasSubPixel = !Number.isInteger(sample.deltaX) || !Number.isInteger(sample.deltaY);
    const hasFinePixelOnset = Math.abs(sample.deltaY) < 48;
    const hasPreciseLegacyDelta =
      typeof sample.wheelDeltaY === 'number' &&
      sample.wheelDeltaY !== 0 &&
      Math.abs(sample.wheelDeltaY) % 120 !== 0;
    const isMacPixelWithoutLegacy = Boolean(sample.isMac) && sample.wheelDeltaY === undefined;
    const hasTrackpadSignature =
      hasHoriz || hasSubPixel || hasFinePixelOnset || hasPreciseLegacyDelta || isMacPixelWithoutLegacy;

    if (hasTrackpadSignature) {
      state.device = 'trackpad';
      state.lastTrackpadAt = now;
    } else if (state.device === 'trackpad') {
      // Keep entire gesture + momentum locked in 2D pan even when fast vertical swipes cross >= 48px with deltaX === 0.
      state.lastTrackpadAt = now;
    } else if (now - state.lastTrackpadAt >= 0 && now - state.lastTrackpadAt <= 520) {
      state.device = 'trackpad';
      state.lastTrackpadAt = now;
    } else {
      state.device = 'mouse';
    }
  }

  if (state.device === 'mouse') {
    if (sample.shiftKey) {
      return {
        action: 'pan',
        source: 'mouse',
        normX,
        normY,
        panDx: normX === 0 ? normY : normX,
        panDy: 0,
        zoomSensitivity: 0.0016,
      };
    }
    return {
      action: 'zoom',
      source: 'mouse',
      normX,
      normY,
      panDx: 0,
      panDy: 0,
      zoomSensitivity: 0.0016,
    };
  }

  const shiftHoriz = Boolean(sample.shiftKey) && normX === 0;
  return {
    action: 'pan',
    source: 'trackpad',
    normX,
    normY,
    panDx: shiftHoriz ? normY : normX,
    panDy: shiftHoriz ? 0 : normY,
    zoomSensitivity: 0.0016,
  };
}

export function buildBoardFrameRuntimeBridge(
  channelKey: '__cdsPortableBridge' | '__cdsBoardBridge',
  frameId: string,
  attrTag = 'data-cds-portable-bridge',
): string {
  const styleBlock = `<style ${attrTag}>html,body{overscroll-behavior:none;overscroll-behavior-x:none;scrollbar-width:none}html::-webkit-scrollbar,body::-webkit-scrollbar{width:0;height:0}html[data-cds-inspect="1"],html[data-cds-inspect="1"] *{cursor:crosshair!important}[data-cds-tweaked="1"]{outline:1px dashed rgba(224,93,38,0.52);outline-offset:1px}html:not([data-cds-inspect="1"]) [data-cds-tweaked="1"]{outline:none}</style>`;
  const scriptBody = `(function(){
var CH=${JSON.stringify(channelKey)},fid=${JSON.stringify(frameId)};
var inspectOn=false,seq=0,records={},pickedId=null,hoverEl=null;
var uiRoot=null,hoverBox=null,pickBox=null,pickBadge=null;
var PROP_KEYS=['fontSize','fontWeight','borderRadius','padX','padY','offsetX','offsetY'];
function send(payload){
  var msg={frameId:fid};msg[CH]=true;
  for(var k in payload){if(Object.prototype.hasOwnProperty.call(payload,k))msg[k]=payload[k];}
  window.parent.postMessage(msg,'*');
}
function collapseWs(raw){
  var parts=String(raw||'').split('\\n').join(' ').split('\\r').join(' ').split('\\t').join(' ').split(' ');
  var out=[];for(var i=0;i<parts.length;i++){if(parts[i])out.push(parts[i]);}
  return out.join(' ');
}
function cleanToken(s){
  var str=String(s||'').trim();if(!str)return '';
  for(var i=0;i<str.length;i++){
    var c=str.charCodeAt(i);
    var ok=(c>=48&&c<=57)||(c>=65&&c<=90)||(c>=97&&c<=122)||c===45||c===95;
    if(!ok)return '';
  }
  return str;
}
function segFor(el){
  var tag=(el.tagName||'div').toLowerCase();
  var id=cleanToken(el.id);
  if(id&&id.indexOf('cds-')!==0)return tag+'#'+id;
  var cls=[];
  if(el.classList){
    for(var i=0;i<el.classList.length&&cls.length<2;i++){
      var tk=cleanToken(el.classList[i]);
      if(tk&&tk.indexOf('cds-')!==0&&tk!=='on'&&tk!=='active')cls.push(tk);
    }
  }
  var base=tag+(cls.length?'.'+cls.join('.'):'');
  var p=el.parentElement;
  if(p){
    var sameTag=[],sameBase=0;
    for(var j=0;j<p.children.length;j++){
      var sib=p.children[j];
      if(sib.tagName===el.tagName){
        sameTag.push(sib);
        var matchCls=true;
        for(var c=0;c<cls.length;c++){if(!sib.classList||!sib.classList.contains(cls[c])){matchCls=false;break;}}
        if(matchCls)sameBase++;
      }
    }
    if(sameTag.length>1&&sameBase>1){
      var idx=sameTag.indexOf(el);
      if(idx>=0)base+=':nth-of-type('+(idx+1)+')';
    }
  }
  return base;
}
function isUniqueSelector(sel){
  try{return document.querySelectorAll(sel).length===1;}catch(_){return false;}
}
function buildSelector(el){
  var parts=[],cur=el,depth=0;
  while(cur&&cur!==document.body&&cur!==document.documentElement&&depth<5){
    var s=segFor(cur);
    parts.unshift(s);
    var cand=parts.join(' > ');
    if(s.indexOf('#')>=0||isUniqueSelector(cand))return cand;
    cur=cur.parentElement;
    depth++;
  }
  return parts.join(' > ')||segFor(el);
}
function extractLabel(el){
  var txt=collapseWs(el.innerText||el.textContent||el.getAttribute('aria-label')||el.getAttribute('title')||'');
  return txt.length>24?txt.slice(0,24)+'...':txt;
}
function normWeight(raw){
  if(raw==='bold')return 700;
  if(raw==='normal')return 400;
  var n=parseInt(String(raw||'400'),10);
  if(!n||isNaN(n))return 400;
  return Math.max(300,Math.min(900,Math.round(n/100)*100));
}
function ensureUi(){
  if(uiRoot)return;
  uiRoot=document.createElement('div');
  uiRoot.setAttribute('data-cds-inspect-ui','1');
  uiRoot.style.cssText='position:fixed;inset:0;pointer-events:none;z-index:2147483646;display:none';
  hoverBox=document.createElement('div');
  hoverBox.setAttribute('data-cds-inspect-ui','1');
  hoverBox.style.cssText='position:fixed;border:1px dashed rgba(37,99,235,0.82);background:rgba(37,99,235,0.045);border-radius:3px;display:none;pointer-events:none';
  pickBox=document.createElement('div');
  pickBox.setAttribute('data-cds-inspect-ui','1');
  pickBox.style.cssText='position:fixed;border:1.5px solid #2563eb;box-shadow:0 0 0 1px rgba(255,255,255,0.9);border-radius:3px;display:none;pointer-events:none';
  var corners=[['-3.5px','','','-3.5px'],['-3.5px','-3.5px','',''],['','','-3.5px','-3.5px'],['','-3.5px','-3.5px','']];
  for(var i=0;i<corners.length;i++){
    var c=document.createElement('span');
    c.style.cssText='position:absolute;width:6px;height:6px;background:#ffffff;border:1.5px solid #2563eb;border-radius:1.5px';
    if(corners[i][0])c.style.top=corners[i][0];
    if(corners[i][1])c.style.right=corners[i][1];
    if(corners[i][2])c.style.bottom=corners[i][2];
    if(corners[i][3])c.style.left=corners[i][3];
    pickBox.appendChild(c);
  }
  pickBadge=document.createElement('span');
  pickBadge.style.cssText='position:absolute;left:-1px;top:-19px;padding:1px 5px;border-radius:4px;background:#2563eb;color:#ffffff;font:600 10px/1.35 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:nowrap;box-shadow:0 2px 6px rgba(37,99,235,0.25)';
  pickBox.appendChild(pickBadge);
  uiRoot.appendChild(hoverBox);
  uiRoot.appendChild(pickBox);
  (document.documentElement||document.body).appendChild(uiRoot);
}
function placeBox(box,el){
  if(!box)return;
  if(!el||!el.isConnected){box.style.display='none';return;}
  var r=el.getBoundingClientRect();
  if(r.width<2&&r.height<2){box.style.display='none';return;}
  box.style.display='block';
  box.style.left=Math.round(r.left)+'px';
  box.style.top=Math.round(r.top)+'px';
  box.style.width=Math.max(4,Math.round(r.width))+'px';
  box.style.height=Math.max(4,Math.round(r.height))+'px';
}
function syncBoxes(){
  if(!uiRoot)return;
  uiRoot.style.display=inspectOn?'block':'none';
  if(!inspectOn){
    if(hoverBox)hoverBox.style.display='none';
    if(pickBox)pickBox.style.display='none';
    return;
  }
  var pickedRec=pickedId?records[pickedId]:null;
  if(hoverEl&&(!pickedRec||hoverEl!==pickedRec.el))placeBox(hoverBox,hoverEl);
  else if(hoverBox)hoverBox.style.display='none';
  if(pickedRec&&pickedRec.el){
    placeBox(pickBox,pickedRec.el);
    if(pickBadge){
      var r=pickedRec.el.getBoundingClientRect();
      pickBadge.textContent=pickedRec.tag+' · '+Math.round(r.width)+'x'+Math.round(r.height);
      pickBadge.style.top=r.top<22?'2px':'-19px';
    }
  }else if(pickBox){
    pickBox.style.display='none';
  }
}
function validTarget(raw){
  if(!raw||!(raw instanceof Element))return null;
  if(raw.closest('[data-cds-inspect-ui]')||raw.closest('#toast'))return null;
  var tag=(raw.tagName||'').toLowerCase();
  if(!tag||tag==='html'||tag==='body'||tag==='script'||tag==='style'||tag==='head')return null;
  if(tag==='svg'||tag==='path'||tag==='circle'||tag==='rect'||tag==='line'||tag==='polyline'||tag==='polygon'||tag==='g'){
    var host=raw.closest('button,a,[role="button"],div,span');
    if(host&&host!==document.body&&host!==document.documentElement)return host;
  }
  return raw;
}
function parseTranslatePair(raw){
  var s=String(raw||'').trim();
  if(!s||s==='none')return [0,0];
  var parts=collapseWs(s).split(' ');
  var x=Math.round(parseFloat(parts[0])||0);
  var y=parts.length>1?Math.round(parseFloat(parts[1])||0):0;
  return [x,y];
}
function ensureRecord(el){
  var existingId=el.getAttribute('data-cds-el-id');
  if(existingId&&records[existingId])return records[existingId];
  var id='el-'+(++seq);
  el.setAttribute('data-cds-el-id',id);
  var cs=window.getComputedStyle(el);
  var tr=parseTranslatePair(cs.translate);
  var base={
    fontSize:Math.max(8,Math.round(parseFloat(cs.fontSize)||14)),
    fontWeight:normWeight(cs.fontWeight),
    borderRadius:Math.max(0,Math.min(999,Math.round(parseFloat(cs.borderTopLeftRadius||cs.borderRadius)||0))),
    padX:Math.max(0,Math.round(((parseFloat(cs.paddingLeft)||0)+(parseFloat(cs.paddingRight)||0))/2)),
    padY:Math.max(0,Math.round(((parseFloat(cs.paddingTop)||0)+(parseFloat(cs.paddingBottom)||0))/2)),
    offsetX:tr[0],
    offsetY:tr[1]
  };
  var rec={
    el:el,
    elId:id,
    tag:(el.tagName||'div').toLowerCase(),
    selector:buildSelector(el),
    textLabel:extractLabel(el),
    orig:{
      fontSize:el.style.fontSize,
      fontWeight:el.style.fontWeight,
      borderRadius:el.style.borderRadius,
      paddingLeft:el.style.paddingLeft,
      paddingRight:el.style.paddingRight,
      paddingTop:el.style.paddingTop,
      paddingBottom:el.style.paddingBottom,
      translate:el.style.translate||''
    },
    base:base,
    cur:{
      fontSize:base.fontSize,
      fontWeight:base.fontWeight,
      borderRadius:base.borderRadius,
      padX:base.padX,
      padY:base.padY,
      offsetX:base.offsetX,
      offsetY:base.offsetY
    }
  };
  records[id]=rec;
  return rec;
}
function changedFor(rec){
  var out=[];
  for(var i=0;i<PROP_KEYS.length;i++){
    var k=PROP_KEYS[i];
    if(rec.cur[k]!==rec.base[k])out.push(k);
  }
  return out;
}
function serializeRec(rec,withRect){
  if(!rec)return null;
  rec.textLabel=extractLabel(rec.el);
  var obj={
    elId:rec.elId,
    selector:rec.selector,
    tag:rec.tag,
    textLabel:rec.textLabel,
    base:{fontSize:rec.base.fontSize,fontWeight:rec.base.fontWeight,borderRadius:rec.base.borderRadius,padX:rec.base.padX,padY:rec.base.padY,offsetX:rec.base.offsetX,offsetY:rec.base.offsetY},
    current:{fontSize:rec.cur.fontSize,fontWeight:rec.cur.fontWeight,borderRadius:rec.cur.borderRadius,padX:rec.cur.padX,padY:rec.cur.padY,offsetX:rec.cur.offsetX,offsetY:rec.cur.offsetY},
    changedProps:changedFor(rec)
  };
  if(withRect){
    var r=rec.el.getBoundingClientRect();
    obj.rect={x:Math.round(r.left*10)/10,y:Math.round(r.top*10)/10,width:Math.round(r.width*10)/10,height:Math.round(r.height*10)/10};
  }
  return obj;
}
function serializeAllDirty(){
  var list=[];
  for(var k in records){
    if(Object.prototype.hasOwnProperty.call(records,k)){
      var rec=records[k];
      if(rec&&rec.el&&rec.el.isConnected&&changedFor(rec).length>0){
        list.push(serializeRec(rec,false));
      }
    }
  }
  return list;
}
function syncRecDom(rec){
  var el=rec.el,b=rec.base,c=rec.cur,o=rec.orig;
  el.style.fontSize=c.fontSize!==b.fontSize?c.fontSize+'px':o.fontSize;
  el.style.fontWeight=c.fontWeight!==b.fontWeight?String(c.fontWeight):o.fontWeight;
  el.style.borderRadius=c.borderRadius!==b.borderRadius?(c.borderRadius>=999?'999px':c.borderRadius+'px'):o.borderRadius;
  if(c.padX!==b.padX){el.style.paddingLeft=c.padX+'px';el.style.paddingRight=c.padX+'px';}
  else{el.style.paddingLeft=o.paddingLeft;el.style.paddingRight=o.paddingRight;}
  if(c.padY!==b.padY){el.style.paddingTop=c.padY+'px';el.style.paddingBottom=c.padY+'px';}
  else{el.style.paddingTop=o.paddingTop;el.style.paddingBottom=o.paddingBottom;}
  if(c.offsetX!==b.offsetX||c.offsetY!==b.offsetY){el.style.translate=c.offsetX+'px '+c.offsetY+'px';}
  else{el.style.translate=o.translate;}
  if(changedFor(rec).length>0)el.setAttribute('data-cds-tweaked','1');
  else el.removeAttribute('data-cds-tweaked');
}
function clampProp(prop,v){
  if(prop==='fontSize')return Math.max(8,Math.min(96,Math.round(v)));
  if(prop==='fontWeight')return Math.max(300,Math.min(900,Math.round(v/100)*100));
  if(prop==='borderRadius')return Math.max(0,Math.min(999,Math.round(v)));
  if(prop==='padX'||prop==='padY')return Math.max(0,Math.min(120,Math.round(v)));
  if(prop==='offsetX'||prop==='offsetY')return Math.max(-240,Math.min(240,Math.round(v)));
  return v;
}
function resetRecord(rec){
  if(!rec)return;
  rec.cur={fontSize:rec.base.fontSize,fontWeight:rec.base.fontWeight,borderRadius:rec.base.borderRadius,padX:rec.base.padX,padY:rec.base.padY,offsetX:rec.base.offsetX,offsetY:rec.base.offsetY};
  syncRecDom(rec);
}
function setInspect(on){
  inspectOn=Boolean(on);
  ensureUi();
  if(inspectOn)document.documentElement.setAttribute('data-cds-inspect','1');
  else{
    document.documentElement.removeAttribute('data-cds-inspect');
    hoverEl=null;
  }
  syncBoxes();
  var activeRec=pickedId?records[pickedId]:null;
  send({kind:'inspect-state',enabled:inspectOn,picked:activeRec?serializeRec(activeRec,true):null,tweaks:serializeAllDirty()});
}
window.addEventListener('pointermove',function(e){
  if(!inspectOn)return;
  var hit=validTarget(e.target);
  if(hit!==hoverEl){hoverEl=hit;syncBoxes();}
},true);
var clickMutationSeq=0,clickStartSeq=-1,navObs=null;
function ensureNavObserver(){
  if(navObs||typeof MutationObserver==='undefined'||!document.documentElement)return;
  navObs=new MutationObserver(function(list){
    for(var i=0;i<list.length;i++){
      var r=list[i],tg=r.target;
      if(tg&&tg.nodeType===1&&tg.closest&&tg.closest('[data-cds-inspect-ui]'))continue;
      if(r.type==='childList'){
        if((r.addedNodes&&r.addedNodes.length>0)||(r.removedNodes&&r.removedNodes.length>0)){clickMutationSeq++;return;}
      }else if(r.type==='attributes'&&tg&&tg.getAttribute){
        if(tg.getAttribute(r.attributeName)!==r.oldValue){clickMutationSeq++;return;}
      }else if(r.type==='characterData'&&tg){
        if(tg.nodeValue!==r.oldValue){clickMutationSeq++;return;}
      }
    }
  });
  navObs.observe(document.documentElement,{subtree:true,childList:true,attributes:true,attributeOldValue:true,characterData:true,characterDataOldValue:true});
}
window.addEventListener('click',function(e){
  if(!inspectOn){
    ensureNavObserver();
    clickStartSeq=clickMutationSeq;
    return;
  }
  var hit=validTarget(e.target);
  if(!hit)return;
  e.preventDefault();
  e.stopPropagation();
  if(e.stopImmediatePropagation)e.stopImmediatePropagation();
  var rec=ensureRecord(hit);
  pickedId=rec.elId;
  hoverEl=null;
  syncBoxes();
  send({kind:'element-picked',picked:serializeRec(rec,true),tweaks:serializeAllDirty()});
},true);
window.addEventListener('click',function(e){
  if(inspectOn)return;
  var t=e.target;
  if(!t||!(t instanceof Element))return;
  var a=t.closest('a[href],area[href]');
  if(!a)return;
  var rawHref=String(a.getAttribute('href')||'').trim();
  var lowerHref=rawHref.toLowerCase();
  var frameHint=String(a.getAttribute('data-cds-frame')||a.getAttribute('data-frame')||'').trim();
  var wasPrevented=e.defaultPrevented;
  var domChanged=clickStartSeq>=0&&clickMutationSeq!==clickStartSeq;
  e.preventDefault();
  if(wasPrevented)return;
  if(!frameHint&&rawHref.length>1&&rawHref.charAt(0)==='#'){
    var targetId=rawHref.slice(1);
    try{targetId=decodeURIComponent(targetId);}catch(_){}
    var anchorEl=document.getElementById(targetId)||(document.getElementsByName?document.getElementsByName(targetId)[0]:null)||null;
    if(anchorEl&&anchorEl.scrollIntoView){
      anchorEl.scrollIntoView({behavior:'smooth',block:'start'});
      return;
    }
  }
  if(domChanged&&!frameHint)return;
  var isPlaceholder=!rawHref||rawHref==='#'||lowerHref.indexOf('javascript:')===0;
  var isExternal=lowerHref.indexOf('http://')===0||lowerHref.indexOf('https://')===0||lowerHref.indexOf('//')===0||lowerHref.indexOf('mailto:')===0||lowerHref.indexOf('tel:')===0;
  var isNav=Boolean(a.closest('nav,[role="tablist"],[role="navigation"],.fw-sidebar,.sidebar,.tabs,.nav,aside[aria-label*="导航"],aside[class*="side"],aside[class*="nav"]'));
  send({
    kind:'proto-nav',
    navKind:isExternal?'external':(isPlaceholder&&!frameHint?'placeholder':'route'),
    href:rawHref,
    frameHint:frameHint,
    label:extractLabel(a),
    isNav:isNav
  });
},false);
window.addEventListener('submit',function(e){
  if(e.defaultPrevented)return;
  e.preventDefault();
  var f=e.target instanceof Element?e.target:null;
  send({
    kind:'proto-nav',
    navKind:'form',
    href:f?String(f.getAttribute('action')||'').trim():'',
    frameHint:f?String(f.getAttribute('data-cds-frame')||f.getAttribute('data-frame')||'').trim():'',
    label:f?extractLabel(f):'',
    isNav:false
  });
},false);
window.addEventListener('dblclick',function(e){
  if(!inspectOn)return;
  var hit=validTarget(e.target);
  if(!hit)return;
  e.preventDefault();
  e.stopPropagation();
  if(e.stopImmediatePropagation)e.stopImmediatePropagation();
  var rec=ensureRecord(hit);
  pickedId=rec.elId;
  syncBoxes();
  var snap=serializeRec(rec,true);
  snap.drillRequested=true;
  send({kind:'element-picked',picked:snap,tweaks:serializeAllDirty()});
},true);
window.addEventListener('scroll',function(){if(inspectOn)syncBoxes();},true);
window.addEventListener('resize',function(){if(inspectOn)syncBoxes();});
window.addEventListener('keydown',function(e){
  if(e.key==='Escape'){send({kind:'escape'});return;}
  if((e.key==='ArrowLeft'||e.key==='ArrowRight')&&!e.altKey&&!e.ctrlKey&&!e.metaKey){
    var ae=document.activeElement;
    var tag=ae&&ae.tagName?ae.tagName.toLowerCase():'';
    var editing=tag==='input'||tag==='textarea'||tag==='select'||Boolean(ae&&ae.isContentEditable);
    if(!editing){send({kind:'arrow-step',key:e.key});}
  }
});
var lastClientX=null,lastClientY=null;
window.addEventListener('pointerdown',function(){send({kind:'frame-pointerdown'});},true);
window.addEventListener('pointermove',function(e){
  if(typeof e.clientX==='number'&&typeof e.clientY==='number'){lastClientX=e.clientX;lastClientY=e.clientY;}
},{passive:true});
var safariPinchActive=false,safariPinchLastAt=0;
function isSafariBridgePinchActive(){
  if(!safariPinchActive)return false;
  if(Date.now()-safariPinchLastAt>1500){safariPinchActive=false;lastSafariGs=1;return false;}
  return true;
}
window.addEventListener('blur',function(){safariPinchActive=false;lastSafariGs=1;});
window.addEventListener('wheel',function(e){
  if(e.ctrlKey||e.metaKey){
    e.preventDefault();
    if(isSafariBridgePinchActive())return;
    send({kind:'pinch',deltaY:e.deltaY,deltaMode:e.deltaMode,clientX:e.clientX,clientY:e.clientY});
  }
},{passive:false});
var lastSafariGs=1;
window.addEventListener('gesturestart',function(e){
  e.preventDefault();
  safariPinchActive=true;
  safariPinchLastAt=Date.now();
  lastSafariGs=(typeof e.scale==='number'&&e.scale>0)?e.scale:1;
},{passive:false});
window.addEventListener('gesturechange',function(e){
  e.preventDefault();
  safariPinchLastAt=Date.now();
  var s=(typeof e.scale==='number'&&e.scale>0)?e.scale:1;
  var ratio=lastSafariGs>0?(s/lastSafariGs):1;
  lastSafariGs=s;
  if(Math.abs(ratio-1)>0.0005){
    var hasEvPt=typeof e.clientX==='number'&&typeof e.clientY==='number'&&(e.clientX!==0||e.clientY!==0);
    var cx=hasEvPt?e.clientX:(lastClientX!==null?lastClientX:0);
    var cy=hasEvPt?e.clientY:(lastClientY!==null?lastClientY:0);
    send({kind:'safari-pinch',scaleRatio:ratio,clientX:cx,clientY:cy});
  }
},{passive:false});
window.addEventListener('gestureend',function(e){
  e.preventDefault();
  safariPinchActive=false;
  safariPinchLastAt=0;
  lastSafariGs=1;
},{passive:false});
window.addEventListener('message',function(ev){
  var d=ev&&ev.data;
  if(!d||typeof d!=='object'||d.__cdsBridgeCmd!==true||d.frameId!==fid)return;
  if(d.cmd==='set-inspect'){setInspect(Boolean(d.enabled));}
  else if(d.cmd==='measure-picked'){
    var mRec=(d.elId&&records[d.elId])||(pickedId&&records[pickedId])||null;
    if(mRec){syncBoxes();send({kind:'element-picked',picked:serializeRec(mRec,true),tweaks:serializeAllDirty()});}
  }
  else if(d.cmd==='apply-tweak'){
    var rec=(d.elId&&records[d.elId])||(pickedId&&records[pickedId])||null;
    if(!rec||!d.prop||PROP_KEYS.indexOf(d.prop)<0)return;
    var baseVal=typeof d.value==='number'?d.value:rec.cur[d.prop]+(Number(d.delta)||0);
    rec.cur[d.prop]=clampProp(d.prop,baseVal);
    syncRecDom(rec);
    syncBoxes();
    send({kind:'tweaks-updated',picked:serializeRec(rec,true),tweaks:serializeAllDirty()});
  }
  else if(d.cmd==='reset-tweaks'){
    if(d.scope==='all'){
      for(var k in records){if(Object.prototype.hasOwnProperty.call(records,k))resetRecord(records[k]);}
    }else{
      var rTarget=(d.elId&&records[d.elId])||(pickedId&&records[pickedId])||null;
      resetRecord(rTarget);
    }
    syncBoxes();
    var curRec=pickedId?records[pickedId]:null;
    send({kind:'tweaks-updated',picked:curRec?serializeRec(curRec,true):null,tweaks:serializeAllDirty()});
  }
});
send({kind:'bridge-ready'});
})();`;
  return `${styleBlock}<script ${attrTag}>${scriptBody}</script>`;
}

function injectPortableFrameBridge(srcDoc: string, frameId: string): string {
  const bridge = buildBoardFrameRuntimeBridge('__cdsPortableBridge', frameId, 'data-cds-portable-bridge');
  const lastBodyIdx = srcDoc.toLowerCase().lastIndexOf('</body>');
  if (lastBodyIdx >= 0) {
    return `${srcDoc.slice(0, lastBodyIdx)}${bridge}${srcDoc.slice(lastBodyIdx)}`;
  }
  return `${srcDoc}${bridge}`;
}

function stripPortableFrameBridge(srcDoc: string): string {
  return srcDoc
    .replace(/<style\s+data-cds-portable-bridge>[\s\S]*?<\/style>/gi, '')
    .replace(/<script\s+data-cds-portable-bridge>[\s\S]*?<\/script>/gi, '');
}

function cleanPortableFrameTitle(code: string, rawTitle: string): string {
  const trimmed = rawTitle.trim();
  const escaped = code.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  if (!escaped) return trimmed;
  const stripped = trimmed.replace(new RegExp(`^${escaped}(?:\\s*[·:\\-—]\\s*|\\s+)`, 'i'), '').trim();
  return stripped || trimmed;
}

export function toPortableDcHtml(
  board: DesignBoardEntry,
  options?: { singleFrameSelector?: string; readOnlyShare?: boolean; expiresAt?: string },
): string {
  const selector = options?.singleFrameSelector?.trim().toLowerCase();
  const targetFrames = selector
    ? board.frames.filter(
        f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector || f.file.toLowerCase() === selector,
      )
    : board.frames;
  const effectiveFrames = targetFrames.length ? targetFrames : board.frames;

  if (selector && effectiveFrames.length === 1 && !options?.readOnlyShare) {
    return effectiveFrames[0].html?.trim()
      ? effectiveFrames[0].html
      : resolveBoardFrameSrcDoc(effectiveFrames[0]);
  }

  const effectiveFrameIds = new Set(effectiveFrames.map(f => f.id));
  const effectiveNotes = options?.singleFrameSelector
    ? (board.notes ?? []).filter(note => note.linkedFrameId && effectiveFrameIds.has(note.linkedFrameId))
    : board.notes ?? [];
  const effectiveEdges = options?.singleFrameSelector
    ? (board.edges ?? []).filter(e => effectiveFrameIds.has(e.fromNode) && effectiveFrameIds.has(e.toNode))
    : board.edges;

  const scopedBoard: DesignBoardEntry = {
    ...board,
    frames: effectiveFrames,
    notes: effectiveNotes.length ? effectiveNotes : undefined,
    edges: effectiveEdges?.length ? effectiveEdges : undefined,
  };
  const manifestJson = JSON.stringify(toJsonCanvasDocument(scopedBoard), null, 2).replace(/<\//g, '<\\/');
  const noteByFrameId = new Map<string, DesignBoardNote>();
  const usedNoteIds = new Set<string>();
  for (const n of effectiveNotes) {
    if (n.linkedFrameId && !noteByFrameId.has(n.linkedFrameId) && !usedNoteIds.has(n.id)) {
      noteByFrameId.set(n.linkedFrameId, n);
      usedNoteIds.add(n.id);
    }
  }
  for (const f of effectiveFrames) {
    if (!noteByFrameId.has(f.id)) {
      const nearby = effectiveNotes.find(
        n =>
          !n.linkedFrameId &&
          !usedNoteIds.has(n.id) &&
          Math.abs(n.x - f.x) < 120 &&
          n.y < f.y &&
          f.y - n.y < 320,
      );
      if (nearby) {
        noteByFrameId.set(f.id, nearby);
        usedNoteIds.add(nearby.id);
      }
    }
  }
  const linkedFrameByNoteId = new Map<string, string>();
  for (const [fid, note] of noteByFrameId) {
    linkedFrameByNoteId.set(note.id, fid);
  }

  const notesHtml = effectiveNotes
    .map(note => {
      const nw = Math.round(note.width);
      const colItems = [
        note.definition ? `<div class="note-col"><strong class="note-lbl">定义</strong><span>${escapeHtmlAttr(note.definition)}</span></div>` : '',
        note.approach ? `<div class="note-col"><strong class="note-lbl">做法</strong><span>${escapeHtmlAttr(note.approach)}</span></div>` : '',
        note.tradeoff ? `<div class="note-col"><strong class="note-lbl note-lbl--cost">代价</strong><span>${escapeHtmlAttr(note.tradeoff)}</span></div>` : '',
        note.text ? `<div class="note-col"><span>${escapeHtmlAttr(note.text)}</span></div>` : '',
      ].filter(Boolean);
      const rows = colItems.join('');
      const boundFid = note.linkedFrameId || linkedFrameByNoteId.get(note.id);
      const linkedAttr = boundFid ? ` data-linked-frame-id="${escapeHtmlAttr(boundFid)}"` : '';
      const isWideGrid = nw >= 760 && colItems.length >= 2;
      const wideAttr = isWideGrid ? ' data-wide="true"' : '';
      const colsVar = isWideGrid ? `--note-cols:${Math.min(3, colItems.length)};` : '';
      return `    <aside data-note-id="${escapeHtmlAttr(note.id)}"${linkedAttr}${wideAttr} class="note-card" style="position:absolute;left:${Math.round(note.x)}px;top:${Math.round(note.y)}px;width:${nw}px;${colsVar}">
      <div class="note-card-title">${escapeHtmlAttr(note.title)}</div>
      <div class="note-card-rows">${rows}</div>
    </aside>`;
    })
    .join('\n');

  const framesHtml = effectiveFrames
    .map(frame => {
      const htmlBody = resolveBoardFrameSrcDoc(frame);
      const encodedPayload = encodeBase64Utf8(htmlBody);
      const bridgedBody = injectPortableFrameBridge(htmlBody, frame.id);
      const srcDocAttr = escapeHtmlAttr(bridgedBody);
      const isWinner = board.winnerFrameId === frame.id;
      const voteBadge = frame.votes?.length ? ` · 赞同 ${frame.votes.length}` : '';
      const commentCount = frame.comments?.length ?? 0;
      const commentChip = commentCount > 0 ? `<span class="meta-chip" title="已有 ${commentCount} 条评审批注">批注 ${commentCount}</span>` : '';
      const winnerBadge = isWinner ? `<span class="winner-chip">已拍板</span>` : '';
      const w = Math.round(frame.width);
      const h = Math.round(frame.height);
      const isMobileShape = w <= 440 && h >= 620;
      const radiusPx = isMobileShape ? 28 : 18;
      const maxHs = Math.max(2.75, Math.min(8.6, Number((w / 145).toFixed(2))));
      const maxHbs = w >= 720 ? 5.2 : 2.25;
      const narrowAttr = w <= 480 ? ' data-narrow="true"' : '';
      const cleanTitle = cleanPortableFrameTitle(frame.code, frame.title);
      const linkedNote = noteByFrameId.get(frame.id);
      const notePeekBtn = linkedNote
        ? `<button type="button" class="mini-btn" data-peek-note="${escapeHtmlAttr(linkedNote.id)}" title="查看或收起此画面的方案说明">说明</button>`
        : '';
      return `    <section class="${isWinner ? 'is-winner' : ''}" data-artboard-id="${escapeHtmlAttr(frame.code)}" data-frame-id="${escapeHtmlAttr(frame.id)}" data-file="${escapeHtmlAttr(frame.file)}" data-title="${escapeHtmlAttr(frame.title)}" data-clean-title="${escapeHtmlAttr(cleanTitle)}" data-x="${Math.round(frame.x)}" data-y="${Math.round(frame.y)}" data-width="${w}" data-height="${h}"${narrowAttr}${frame.template ? ` data-template="${escapeHtmlAttr(frame.template)}"` : ''}${frame.compareGroup ? ` data-compare-group="${escapeHtmlAttr(frame.compareGroup)}"` : ''}${frame.compareRole ? ` data-compare-role="${escapeHtmlAttr(frame.compareRole)}"` : ''}${frame.compareLabel ? ` data-compare-label="${escapeHtmlAttr(frame.compareLabel)}"` : ''} style="position:absolute;left:${Math.round(frame.x)}px;top:${Math.round(frame.y)}px;width:${w}px;--max-hs:${maxHs};--max-hbs:${maxHbs};">
      <header class="frame-head" data-focus-dbl="${escapeHtmlAttr(frame.id)}" title="按住任意位置拖移画布；双击标题居中聚焦此画面">
        <span class="frame-head-title"><span class="frame-dot"></span><span class="frame-code">${escapeHtmlAttr(frame.code)}</span><span class="frame-name">${escapeHtmlAttr(cleanTitle)}</span>${winnerBadge}${commentChip}<span class="meta-chip meta-chip--tweak" data-tweak-chip="${escapeHtmlAttr(frame.id)}" style="display:none"></span></span>
        <span class="frame-head-actions">
          <span class="frame-dim">${w}x${h}${escapeHtmlAttr(voteBadge)}</span>
          ${notePeekBtn}
          <button type="button" class="mini-btn" data-toggle-tweak="${escapeHtmlAttr(frame.id)}" data-frame-code="${escapeHtmlAttr(frame.code)}" title="点选画面内任意元素进行 200% 精修微调并复制智能体补丁">微调</button>
          <button type="button" class="mini-btn" data-toggle-interact="${escapeHtmlAttr(frame.id)}" data-frame-code="${escapeHtmlAttr(frame.code)}" title="进入或退出画面内部按钮点击交互（也可直接双击画面）">交互</button>
          <button type="button" class="mini-btn" data-focus-btn="${escapeHtmlAttr(frame.id)}" title="平滑居中聚焦此画面">聚焦</button>
        </span>
      </header>
      <div class="frame-viewport" style="width:${w}px;height:${h}px;border-radius:${radiusPx}px;">
        <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" scrolling="no" title="${escapeHtmlAttr(frame.title)}" srcdoc="${srcDocAttr}"></iframe>
        <div class="frame-shield" data-frame-shield="${escapeHtmlAttr(frame.id)}" data-frame-code="${escapeHtmlAttr(frame.code)}" title="按住任意位置丝滑拖移画布，滚轮无级缩放；双击进入画面内部点击交互"></div>
      </div>
      <script type="text/plain" data-cds-frame-b64="${escapeHtmlAttr(frame.id)}">${encodedPayload}</script>
    </section>`;
    })
    .join('\n');

  const shareTooltip = options?.readOnlyShare
    ? `免登录只读分享视图${options.expiresAt ? ` · 有效期至 ${escapeHtmlAttr(options.expiresAt.slice(0, 16).replace('T', ' '))}` : ''}`
    : '便携离线画板 (.dc.html)';
  const shareBanner = options?.readOnlyShare
    ? `<span class="brand-tag" title="${shareTooltip}">只读分享</span>`
    : `<span class="brand-tag" title="${shareTooltip}">离线画板</span>`;
  const hasNotes = effectiveNotes.length > 0;
  const notesToggleBtn = hasNotes
    ? `<button type="button" class="seg-btn" id="btn-notes-toggle" aria-pressed="false" title="显示或收起画布方案说明便签">说明</button><span class="cap-sep"></span>`
    : '';

  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="cds-board-format" content="dc-html-1.0" />
  <meta name="cds-board-id" content="${escapeHtmlAttr(board.id)}" />
  <meta name="cds-board-title" content="${escapeHtmlAttr(board.title)}" />
  <link rel="icon" type="image/png" href="${cdsHoleImage}" />
  <title>${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</title>
  <style>
    *{box-sizing:border-box}
    html,body{margin:0;width:100%;height:100%;overflow:hidden;overscroll-behavior:none;overscroll-behavior-x:none;background:#f2f0ea;color:#1c1917;font-family:'Inter Variable',Inter,-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;-webkit-font-smoothing:antialiased;text-rendering:geometricPrecision}
    #stage{position:relative;width:100%;height:100%;background:#f2f0ea;cursor:grab;overflow:hidden;touch-action:none;overscroll-behavior:none;user-select:none;-webkit-user-select:none}
    #grid-layer{position:absolute;inset:0;pointer-events:none;background-image:radial-gradient(rgba(28,25,23,0.14) 1.1px,transparent 1.1px);background-size:24px 24px;opacity:0}
    #stage.panning,#stage.panning *{cursor:grabbing!important}
    #stage.panning iframe,#stage.moving iframe{pointer-events:none!important}
    #world,#world *{user-select:none;-webkit-user-select:none;-webkit-user-drag:none}
    #world{position:absolute;left:0;top:0;transform-origin:0 0;--inv-z:1}
    #stage.moving #world{will-change:transform}
    .topbar{position:fixed;top:14px;left:16px;right:16px;z-index:20;display:flex;align-items:center;justify-content:space-between;gap:12px;pointer-events:none;user-select:none;-webkit-user-select:none}
    .capsule{pointer-events:auto;display:inline-flex;align-items:center;gap:8px;padding:6px 12px;border-radius:999px;background:rgba(255,255,255,0.93);border:1px solid rgba(28,25,23,0.09);box-shadow:0 8px 24px rgba(28,25,23,0.07),0 1px 2px rgba(28,25,23,0.04);backdrop-filter:blur(14px)}
    .capsule--ctrl{gap:3px;padding:4px 6px}
    .brand-id{font-size:13px;font-weight:700;letter-spacing:-0.01em;color:#1c1917;white-space:nowrap}
    .brand-sep{width:1px;height:13px;background:rgba(28,25,23,0.14);flex:none}
    .brand-title{font-size:13px;font-weight:600;color:#292524;max-width:min(44vw,460px);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .brand-tag{padding:2px 8px;border-radius:999px;background:#f3f1eb;border:1px solid rgba(28,25,23,0.09);color:#57534e;font-size:11px;font-weight:600;white-space:nowrap}
    .cap-sep{width:1px;height:14px;margin:0 3px;background:rgba(28,25,23,0.12);flex:none}
    .seg-btn{border:0;background:transparent;color:#44403c;padding:5px 10px;border-radius:999px;font-size:12px;font-weight:600;cursor:pointer;transition:background .14s ease,color .14s ease}
    .seg-btn:hover{background:rgba(28,25,23,0.06);color:#1c1917}
    .seg-btn[aria-pressed="true"]{background:#ebe8e0;color:#1c1917}
    .zoom-btn{border:0;background:rgba(28,25,23,0.045);color:#1c1917;padding:5px 10px;border-radius:999px;font:650 12px/1 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-variant-numeric:tabular-nums;min-width:50px;text-align:center;cursor:pointer;transition:background .14s ease}
    .zoom-btn:hover{background:rgba(28,25,23,0.09)}
    .note-card{padding:13px 16px;border-radius:14px;background:rgba(255,255,255,0.92);border:1px solid rgba(28,25,23,0.1);box-shadow:0 12px 28px -8px rgba(28,25,23,0.08);backdrop-filter:blur(10px);font-size:12.5px;line-height:1.55;color:#292524;transition:opacity .18s ease,transform .18s ease}
    .note-card[data-wide="true"]{padding:15px 18px;font-size:14.5px;line-height:1.52}
    .note-card-title{font-weight:700;font-size:1.05em;margin-bottom:6px;color:#1c1917}
    .note-card-rows{display:flex;flex-direction:column;gap:5px}
    .note-card[data-wide="true"] .note-card-rows{display:grid;grid-template-columns:repeat(var(--note-cols,3),minmax(0,1fr));gap:16px;align-items:start}
    .note-col{display:flex;flex-direction:column;gap:2px;min-width:0}
    .note-lbl{font-size:0.86em;font-weight:700;color:#57534e}
    .note-lbl--cost{color:#9a3412}
    body.notes-folded .note-card:not(.note-peek){opacity:0;pointer-events:none;transform:translateY(6px)}
    body:not(.notes-folded) [data-peek-note]{display:none}
    section[data-artboard-id]{--hs:min(var(--inv-z,1),var(--max-hs,5));--hbs:min(var(--inv-z,1),var(--max-hbs,3.2))}
    .frame-head{position:relative;display:flex;align-items:center;justify-content:space-between;gap:calc(10px * var(--hs,1));min-height:calc(24px * var(--hs,1));padding:0 calc(2px * var(--hs,1));margin-bottom:calc(8px * var(--hs,1));background:transparent;border:0;font-family:'Inter Variable',Inter,-apple-system,BlinkMacSystemFont,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;font-size:calc(13px * var(--hs,1));line-height:1.35;color:#44403c}
    .frame-head-title{min-width:0;max-width:100%;display:inline-flex;align-items:center;gap:calc(5px * var(--hs,1));overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .frame-dot{display:none;width:calc(6.5px * var(--hs,1));height:calc(6.5px * var(--hs,1));border-radius:999px;background:#78716c;flex:none;transition:background .15s ease,transform .15s ease}
    .frame-code{font:500 calc(11.5px * var(--hs,1))/1.25 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,'PingFang SC','Microsoft YaHei',monospace;letter-spacing:-0.01em;color:#78716c;padding:0;background:transparent;flex:none}
    .frame-code::after{content:'/';margin-left:calc(5px * var(--hs,1));opacity:0.38}
    .frame-name{color:#44403c;font-weight:560;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;transition:color .15s ease}
    section:hover .frame-name,section.is-winner .frame-name,section.is-interactive .frame-name{color:#1c1917}
    section.is-winner .frame-dot{display:inline-block;background:#16a34a}
    section.is-interactive .frame-dot{display:inline-block;background:#e05d26;transform:scale(1.12)}
    .winner-chip{margin-left:calc(2px * var(--hs,1));padding:calc(1.5px * var(--hs,1)) calc(7px * var(--hs,1));border-radius:999px;background:#dcfce7;color:#15803d;font-size:calc(11px * var(--hs,1));font-weight:700;flex:none}
    .meta-chip{margin-left:calc(2px * var(--hs,1));padding:calc(1.5px * var(--hs,1)) calc(7px * var(--hs,1));border-radius:999px;background:rgba(28,25,23,0.065);color:#44403c;font-size:calc(11px * var(--hs,1));font-weight:600;flex:none}
    .meta-chip--tweak{background:#ffedd5;color:#c2410c;border:1px solid rgba(224,93,38,0.24)}
    .frame-head-actions{display:inline-flex;align-items:center;gap:calc(5px * var(--hbs,1));flex:none;transition:opacity .15s ease,transform .15s ease}
    section[data-narrow="true"] .frame-dim{display:none}
    @media (hover:hover) and (pointer:fine){
      .frame-head-actions{position:absolute;right:0;top:50%;opacity:0;pointer-events:none;transform:translateY(-46%);padding-left:calc(18px * var(--hbs,1));background:linear-gradient(90deg,rgba(242,240,234,0) 0%,#f2f0ea 18%,#f2f0ea 100%)}
      section:hover .frame-head-actions,section:focus-within .frame-head-actions,section.is-interactive .frame-head-actions,section.has-peek .frame-head-actions{opacity:1;pointer-events:auto;transform:translateY(-50%)}
    }
    .frame-dim{font:500 calc(11px * var(--hbs,1))/1 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,monospace;color:#57534e;margin-right:calc(2px * var(--hbs,1))}
    .mini-btn{border:1px solid rgba(28,25,23,0.13);background:rgba(255,255,255,0.94);color:#292524;padding:calc(2.5px * var(--hbs,1)) calc(8.5px * var(--hbs,1));border-radius:999px;font-size:calc(11px * var(--hbs,1));font-weight:600;cursor:pointer;line-height:1.35;box-shadow:0 1px 2px rgba(28,25,23,0.04);transition:background .14s ease,border-color .14s ease,color .14s ease}
    .mini-btn:hover{background:#ffffff;border-color:rgba(28,25,23,0.28);color:#1c1917}
    .mini-btn[data-active="true"]{background:#e05d26;border-color:#e05d26;color:#ffffff}
    .frame-viewport{position:relative;overflow:hidden;background:#ffffff;border:0;box-shadow:0 28px 60px -14px rgba(28,25,23,0.13),0 6px 18px -4px rgba(28,25,23,0.05),0 0 0 1px rgba(28,25,23,0.075);transition:box-shadow .18s ease}
    section:hover .frame-viewport{box-shadow:0 32px 68px -14px rgba(28,25,23,0.16),0 8px 22px -4px rgba(28,25,23,0.06),0 0 0 1px rgba(28,25,23,0.15)}
    section.is-winner .frame-viewport{box-shadow:0 0 0 2px #1c1917,0 28px 60px -14px rgba(28,25,23,0.14)}
    .frame-viewport iframe{width:100%;height:100%;border:0;display:block;pointer-events:none;user-select:none;background:#ffffff}
    section.is-interactive .frame-viewport{box-shadow:0 0 0 2px #e05d26,0 32px 68px -12px rgba(28,25,23,0.18)}
    section.is-tweak .frame-viewport{box-shadow:0 0 0 2px #2563eb,0 32px 68px -12px rgba(37,99,235,0.18)}
    section.is-interactive .frame-viewport iframe{pointer-events:auto}
    #stage.panning .frame-viewport iframe{pointer-events:none!important}
    .frame-shield{position:absolute;inset:0;z-index:4;cursor:grab;background:transparent}
    section.is-interactive .frame-shield{display:none}
    #interact-banner{position:fixed;top:60px;left:50%;transform:translateX(-50%);z-index:24;display:none;align-items:center;gap:8px;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.94);color:#1c1917;border:1px solid rgba(28,25,23,0.12);font-size:12px;font-weight:600;box-shadow:0 10px 26px rgba(28,25,23,0.1);backdrop-filter:blur(12px);user-select:none;-webkit-user-select:none}
    #interact-banner.visible{display:inline-flex}
    #interact-banner button{border:1px solid rgba(28,25,23,0.14);background:#f5f4ef;color:#1c1917;padding:2px 9px;border-radius:999px;font-size:11px;font-weight:600;cursor:pointer}
    #interact-banner button:hover{background:#eae8e1}
    #interact-banner button[data-active="true"]{background:#ebe8e0;border-color:rgba(28,25,23,0.28)}
    #tweak-capsule{position:fixed;top:60px;right:16px;width:280px;z-index:25;display:none;flex-direction:column;gap:9px;padding:12px 13px;border-radius:18px;background:rgba(255,255,255,0.95);border:1px solid rgba(28,25,23,0.1);box-shadow:0 22px 48px -12px rgba(28,25,23,0.14),0 2px 6px rgba(28,25,23,0.04);backdrop-filter:blur(16px);color:#1c1917;font-size:12px;user-select:none;-webkit-user-select:none}
    #tweak-capsule.visible{display:flex}
    .tw-head{display:flex;align-items:center;justify-content:space-between;gap:8px}
    .tw-title{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:700;color:#1c1917}
    .tw-dot{width:7px;height:7px;border-radius:999px;background:#2563eb;flex:none}
    .tw-hint{padding:10px 11px;border-radius:12px;background:#f5f3ed;border:1px dashed rgba(28,25,23,0.14);color:#57534e;font-size:11.5px;line-height:1.5}
    .tw-target{display:flex;align-items:center;justify-content:space-between;gap:6px;padding:6px 8px;border-radius:10px;background:#f5f3ed;border:1px solid rgba(28,25,23,0.08)}
    .tw-target-info{min-width:0;display:flex;flex-direction:column;gap:2px}
    .tw-sel{font:600 11px/1.25 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,monospace;color:#1d4ed8;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .tw-txt{font-size:11px;color:#57534e;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
    .tw-body{display:flex;flex-direction:column;gap:7px}
    .tw-row{display:flex;align-items:center;justify-content:space-between;gap:6px}
    .tw-lbl{font-size:11.5px;font-weight:600;color:#57534e;flex:none;min-width:34px}
    .tw-ctrls{display:inline-flex;align-items:center;gap:4px;flex-wrap:nowrap}
    .tw-btn{border:1px solid rgba(28,25,23,0.12);background:#ffffff;color:#292524;min-width:26px;height:24px;padding:0 7px;border-radius:7px;font-size:11px;font-weight:600;cursor:pointer;display:inline-flex;align-items:center;justify-content:center;transition:background .12s ease,border-color .12s ease}
    .tw-btn:hover{background:#f5f3ed;border-color:rgba(28,25,23,0.24);color:#1c1917}
    .tw-btn[data-on="true"]{background:#ebe8e0;border-color:rgba(28,25,23,0.3);color:#1c1917;font-weight:700}
    .tw-val{font:600 11px/1 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,monospace;color:#1c1917;min-width:38px;text-align:center}
    .tw-input{width:100%;height:28px;padding:0 9px;border-radius:8px;border:1px solid rgba(28,25,23,0.12);background:#faf9f5;color:#1c1917;font:500 11.5px/1 Inter,system-ui,sans-serif;outline:none;user-select:text;-webkit-user-select:text}
    .tw-input:focus{border-color:rgba(28,25,23,0.34);background:#ffffff}
    .tw-foot{display:flex;align-items:center;justify-content:space-between;gap:6px;padding-top:4px;border-top:1px solid rgba(28,25,23,0.08)}
    .tw-primary{flex:1;height:28px;padding:0 10px;border-radius:999px;border:1px solid rgba(28,25,23,0.16);background:#ebe8e0;color:#1c1917;font-size:11.5px;font-weight:700;cursor:pointer;transition:background .14s ease}
    .tw-primary:hover{background:#e2ded3}
    .tw-primary[data-has="true"]{background:#e05d26;border-color:#e05d26;color:#ffffff}
    .tw-primary[data-has="true"]:hover{background:#c94e1c}
    #hud-pill{position:fixed;bottom:18px;left:50%;transform:translate(-50%,8px);z-index:26;display:inline-flex;align-items:center;gap:7px;padding:5px 12px;border-radius:999px;background:rgba(255,255,255,0.95);border:1px solid rgba(28,25,23,0.11);box-shadow:0 10px 26px rgba(28,25,23,0.09);backdrop-filter:blur(14px);color:#1c1917;font-size:12px;font-weight:600;opacity:0;pointer-events:none;transition:opacity .18s ease,transform .18s ease}
    #hud-pill.on{opacity:1;transform:translate(-50%,0)}
    .hud-kbd{padding:1px 6px;border-radius:5px;background:#f3f1eb;border:1px solid rgba(28,25,23,0.16);box-shadow:0 1.5px 0 rgba(28,25,23,0.12);font:700 10.5px/1.35 'JetBrains Mono Variable','JetBrains Mono',SFMono-Regular,Menlo,Monaco,Consolas,monospace;color:#1c1917}
  </style>
</head>
<body class="${hasNotes ? 'notes-folded' : ''}">
  <div class="topbar">
    <div class="capsule">
      <svg viewBox="0 0 192 192" width="20" height="20" role="img" aria-label="CDS" style="flex:none;display:block"><image width="192" height="192" href="${cdsHoleImage}"/></svg>
      <span class="brand-id">${escapeHtmlAttr(board.id)}</span>
      <span class="brand-sep" aria-hidden="true"></span>
      <span class="brand-title" title="${escapeHtmlAttr(board.title)}">${escapeHtmlAttr(board.title)}</span>
      ${shareBanner}
    </div>
    <div class="capsule capsule--ctrl">
      ${notesToggleBtn}
      <button type="button" class="seg-btn" id="btn-reading" title="舒适双屏阅读视角">阅读</button>
      <button type="button" class="seg-btn" id="btn-fit-all" title="完整鸟瞰全部画面">全览</button>
      <button type="button" class="zoom-btn" id="btn-zoom-100" title="点击恢复 100% 原始比例"><span id="zoom-lbl">85%</span></button>
    </div>
  </div>
  <div id="interact-banner" role="status">
    <span id="interact-banner-text">正在画面内部交互 · 按 Esc 或点空白处返回画布拖移</span>
    <button type="button" id="btn-banner-tweak">元素微调</button>
    <button type="button" id="btn-exit-interact">退出交互 (Esc)</button>
  </div>
  <aside id="tweak-capsule" aria-label="元素视觉微调与智能体补丁">
    <div class="tw-head">
      <span class="tw-title"><span class="tw-dot"></span><span id="tw-frame-lbl">元素微调</span></span>
      <button type="button" class="tw-btn" id="tw-close-btn" title="退出微调并还原视角 (Esc)">完成 Esc</button>
    </div>
    <div id="tw-empty" class="tw-hint">移动鼠标悬停画面，单击任意文字、按钮或卡片即可实时微调；双击元素直达 200% 精修视角。</div>
    <div id="tw-controls" class="tw-body" style="display:none">
      <div class="tw-target">
        <div class="tw-target-info">
          <code class="tw-sel" id="tw-sel-code">div</code>
          <span class="tw-txt" id="tw-sel-txt">已选元素</span>
        </div>
        <button type="button" class="tw-btn" id="tw-drill-btn" title="平滑钻入 200% 元素级像素对齐视角">钻入 200%</button>
      </div>
      <div class="tw-row">
        <span class="tw-lbl">字号</span>
        <div class="tw-ctrls">
          <button type="button" class="tw-btn" data-tw-prop="fontSize" data-tw-delta="-1">-</button>
          <span class="tw-val" id="tw-val-fs">14px</span>
          <button type="button" class="tw-btn" data-tw-prop="fontSize" data-tw-delta="1">+</button>
        </div>
      </div>
      <div class="tw-row">
        <span class="tw-lbl">字重</span>
        <div class="tw-ctrls" id="tw-weight-group">
          <button type="button" class="tw-btn" data-tw-prop="fontWeight" data-tw-val="400">400</button>
          <button type="button" class="tw-btn" data-tw-prop="fontWeight" data-tw-val="500">500</button>
          <button type="button" class="tw-btn" data-tw-prop="fontWeight" data-tw-val="600">600</button>
          <button type="button" class="tw-btn" data-tw-prop="fontWeight" data-tw-val="700">700</button>
        </div>
      </div>
      <div class="tw-row">
        <span class="tw-lbl">圆角</span>
        <div class="tw-ctrls" id="tw-radius-group">
          <button type="button" class="tw-btn" data-tw-prop="borderRadius" data-tw-val="0">0</button>
          <button type="button" class="tw-btn" data-tw-prop="borderRadius" data-tw-val="8">8</button>
          <button type="button" class="tw-btn" data-tw-prop="borderRadius" data-tw-val="14">14</button>
          <button type="button" class="tw-btn" data-tw-prop="borderRadius" data-tw-val="999">胶囊</button>
        </div>
      </div>
      <div class="tw-row">
        <span class="tw-lbl">内距</span>
        <div class="tw-ctrls">
          <button type="button" class="tw-btn" data-tw-prop="padX" data-tw-delta="-2" title="缩窄左右内距">横-</button>
          <button type="button" class="tw-btn" data-tw-prop="padX" data-tw-delta="2" title="加宽左右内距">横+</button>
          <button type="button" class="tw-btn" data-tw-prop="padY" data-tw-delta="-2" title="缩减上下内距">纵-</button>
          <button type="button" class="tw-btn" data-tw-prop="padY" data-tw-delta="2" title="增加上下内距">纵+</button>
        </div>
      </div>
      <div class="tw-row">
        <span class="tw-lbl">位移</span>
        <div class="tw-ctrls">
          <button type="button" class="tw-btn" data-tw-prop="offsetX" data-tw-delta="-2" title="左移 2px">左</button>
          <button type="button" class="tw-btn" data-tw-prop="offsetY" data-tw-delta="-2" title="上移 2px">上</button>
          <button type="button" class="tw-btn" data-tw-prop="offsetY" data-tw-delta="2" title="下移 2px">下</button>
          <button type="button" class="tw-btn" data-tw-prop="offsetX" data-tw-delta="2" title="右移 2px">右</button>
          <span class="tw-val" id="tw-val-off">0,0</span>
        </div>
      </div>
    </div>
    <input type="text" class="tw-input" id="tw-intent" placeholder="补充一句设计意图（可选）" />
    <div class="tw-foot">
      <button type="button" class="tw-btn" id="tw-reset-btn">重置</button>
      <button type="button" class="tw-primary" id="tw-copy-btn">复制智能体补丁</button>
    </div>
  </aside>
  <div id="hud-pill" role="status" aria-live="polite"><kbd class="hud-kbd" id="hud-kbd"></kbd><span id="hud-msg"></span></div>
  <div id="stage">
    <div id="grid-layer" aria-hidden="true"></div>
    <div id="world">
${notesHtml}
${framesHtml}
    </div>
  </div>
  <script type="application/json" id="json-canvas-manifest">${manifestJson}</script>
  <script>
    (function(){
      var BOARD_ID=${JSON.stringify(board.id)};
      var stage=document.getElementById('stage'),gridLayer=document.getElementById('grid-layer'),world=document.getElementById('world'),lbl=document.getElementById('zoom-lbl');
      var banner=document.getElementById('interact-banner'),bannerTxt=document.getElementById('interact-banner-text'),btnBannerTweak=document.getElementById('btn-banner-tweak');
      var twCap=document.getElementById('tweak-capsule'),twFrameLbl=document.getElementById('tw-frame-lbl'),twEmpty=document.getElementById('tw-empty'),twCtrls=document.getElementById('tw-controls');
      var twSelCode=document.getElementById('tw-sel-code'),twSelTxt=document.getElementById('tw-sel-txt'),twDrillBtn=document.getElementById('tw-drill-btn');
      var twValFs=document.getElementById('tw-val-fs'),twValOff=document.getElementById('tw-val-off'),twIntent=document.getElementById('tw-intent'),twCopyBtn=document.getElementById('tw-copy-btn');
      var hudPill=document.getElementById('hud-pill'),hudKbd=document.getElementById('hud-kbd'),hudMsg=document.getElementById('hud-msg'),hudTimer=0;
      var panX=48,panY=76,zoom=0.82,drag=null,applyRaf=0,animRaf=0,inertiaRaf=0,settleTimer=0,lastGridStep=0,lastGridOp=-1,lastInvZ=-1;
      var userMoved=false,spaceHeld=false,activeFrameId=null,tweakFrameId=null,pickedSnap=null,tweaksByFrame={},intentByFrame={},preDrillCam=null;
      var reducedMotion=Boolean(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches);

      function flashHud(kbdText,msgText){
        if(!hudPill||!hudMsg)return;
        if(hudKbd){
          hudKbd.textContent=kbdText||'';
          hudKbd.style.display=kbdText?'inline-block':'none';
        }
        hudMsg.textContent=msgText||'';
        hudPill.classList.add('on');
        clearTimeout(hudTimer);
        hudTimer=setTimeout(function(){hudPill.classList.remove('on');},1750);
      }
      function notesVisible(){return !document.body.classList.contains('notes-folded');}
      function clearSelection(){
        try{var s=window.getSelection&&window.getSelection();if(s&&s.rangeCount)s.removeAllRanges();}catch(_){}
      }
      function computeStep(z){
        var s=24*z;while(s<16)s*=2;while(s>48)s/=2;return Number(s.toFixed(2));
      }
      function scheduleRasterSettle(){
        clearTimeout(settleTimer);
        settleTimer=setTimeout(function(){
          if(drag||animRaf||inertiaRaf)return;
          stage.classList.remove('moving');
          world.style.transform='translate('+panX.toFixed(2)+'px,'+panY.toFixed(2)+'px) scale('+zoom.toFixed(5)+')';
        },110);
      }
      function flushApply(isMoving){
        applyRaf=0;
        var invZ=Math.abs(zoom-1)>0.01?Number((1/Math.max(0.14,Math.min(2.2,zoom))).toFixed(3)):1;
        if(invZ!==lastInvZ){lastInvZ=invZ;world.style.setProperty('--inv-z',String(invZ));}
        if(isMoving){
          stage.classList.add('moving');
          world.style.transform='translate3d('+panX.toFixed(2)+'px,'+panY.toFixed(2)+'px,0) scale('+zoom.toFixed(5)+')';
          scheduleRasterSettle();
        }else{
          stage.classList.remove('moving');
          world.style.transform='translate('+panX.toFixed(2)+'px,'+panY.toFixed(2)+'px) scale('+zoom.toFixed(5)+')';
        }
        if(gridLayer){
          var op=zoom<=0.88?0:Math.min(1,(zoom-0.88)/0.5);
          var opRound=Math.round(op*100)/100;
          if(opRound!==lastGridOp){lastGridOp=opRound;gridLayer.style.opacity=String(opRound);}
          if(opRound>0){
            var step=computeStep(zoom);
            if(step!==lastGridStep){lastGridStep=step;gridLayer.style.backgroundSize=step+'px '+step+'px';}
            var mx=((panX%step)+step)%step,my=((panY%step)+step)%step;
            gridLayer.style.backgroundPosition=mx.toFixed(2)+'px '+my.toFixed(2)+'px';
          }
        }
        if(lbl)lbl.textContent=Math.round(zoom*100)+'%';
      }
      function scheduleApply(){if(!applyRaf)applyRaf=requestAnimationFrame(function(){flushApply(true);});}
      function stopMotion(){
        if(animRaf){cancelAnimationFrame(animRaf);animRaf=0;}
        if(inertiaRaf){cancelAnimationFrame(inertiaRaf);inertiaRaf=0;}
      }
      function animateTo(tx,ty,tz,immediate){
        stopMotion();
        tz=Math.max(0.12,Math.min(2,tz));
        if(immediate||reducedMotion){panX=tx;panY=ty;zoom=tz;flushApply(false);return;}
        var sx=panX,sy=panY,sz=zoom,t0=performance.now(),dur=200;
        if(Math.abs(tx-sx)<0.5&&Math.abs(ty-sy)<0.5&&Math.abs(tz-sz)<0.002){panX=tx;panY=ty;zoom=tz;flushApply(false);return;}
        function tick(now){
          var p=Math.min(1,(now-t0)/dur),e=1-Math.pow(1-p,3);
          panX=sx+(tx-sx)*e;panY=sy+(ty-sy)*e;zoom=sz+(tz-sz)*e;
          flushApply(p<1);
          animRaf=p<1?requestAnimationFrame(tick):0;
        }
        animRaf=requestAnimationFrame(tick);
      }

      function cssEsc(s){return window.CSS&&CSS.escape?CSS.escape(s):String(s).split('"').join('');}
      function postBridgeCmd(fid,payload){
        if(!fid)return;
        var ifr=world.querySelector('section[data-frame-id="'+cssEsc(fid)+'"] iframe');
        if(ifr&&ifr.contentWindow){
          var msg={__cdsBridgeCmd:true,frameId:fid};
          for(var k in payload){if(Object.prototype.hasOwnProperty.call(payload,k))msg[k]=payload[k];}
          ifr.contentWindow.postMessage(msg,'*');
        }
      }
      function updateFrameTweakBadge(fid){
        var chip=world.querySelector('[data-tweak-chip="'+cssEsc(fid)+'"]');
        if(!chip)return;
        var list=tweaksByFrame[fid]||[];
        if(list.length>0){
          chip.style.display='inline-flex';
          chip.textContent=list.length+' 处微调';
        }else{
          chip.style.display='none';
          chip.textContent='';
        }
      }
      function syncTweakPanel(){
        if(!twCap)return;
        var on=Boolean(tweakFrameId);
        twCap.classList.toggle('visible',on);
        if(btnBannerTweak)btnBannerTweak.setAttribute('data-active',on?'true':'false');
        if(!on)return;
        var sec=world.querySelector('section[data-frame-id="'+cssEsc(tweakFrameId)+'"]');
        var code=sec?(sec.getAttribute('data-artboard-id')||''):'';
        if(twFrameLbl)twFrameLbl.textContent=(code?code+' · ':'')+'元素微调';
        var list=tweaksByFrame[tweakFrameId]||[];
        var curIntent=intentByFrame[tweakFrameId]||'';
        if(twIntent&&twIntent.value!==curIntent)twIntent.value=curIntent;
        var hasIntent=Boolean(curIntent.trim());
        if(twCopyBtn){
          twCopyBtn.textContent=list.length>0?'复制智能体补丁 ('+list.length+')':'复制智能体补丁';
          twCopyBtn.setAttribute('data-has',(list.length>0||hasIntent)?'true':'false');
        }
        if(!pickedSnap){
          if(twEmpty)twEmpty.style.display='block';
          if(twCtrls)twCtrls.style.display='none';
          return;
        }
        if(twEmpty)twEmpty.style.display='none';
        if(twCtrls)twCtrls.style.display='flex';
        if(twSelCode)twSelCode.textContent=pickedSnap.selector||pickedSnap.tag;
        if(twSelTxt)twSelTxt.textContent=pickedSnap.textLabel?('“'+pickedSnap.textLabel+'”'):('标签 <'+pickedSnap.tag+'>');
        if(twDrillBtn){
          var drilled=Boolean(preDrillCam&&zoom>=1.85);
          twDrillBtn.textContent=drilled?'还原视角':'钻入 200%';
          twDrillBtn.setAttribute('data-on',drilled?'true':'false');
        }
        var cur=pickedSnap.current;
        if(twValFs)twValFs.textContent=cur.fontSize+'px';
        if(twValOff)twValOff.textContent=cur.offsetX+','+cur.offsetY;
        document.querySelectorAll('#tw-weight-group [data-tw-val]').forEach(function(b){
          b.setAttribute('data-on',Number(b.getAttribute('data-tw-val'))===cur.fontWeight?'true':'false');
        });
        document.querySelectorAll('#tw-radius-group [data-tw-val]').forEach(function(b){
          var v=Number(b.getAttribute('data-tw-val'));
          var match=(v===999&&cur.borderRadius>=100)||(v<999&&cur.borderRadius===v);
          b.setAttribute('data-on',match?'true':'false');
        });
      }

      function drillToPicked(snap){
        if(!tweakFrameId||!snap||!snap.rect)return;
        var vp=world.querySelector('section[data-frame-id="'+cssEsc(tweakFrameId)+'"] .frame-viewport');
        if(!vp)return;
        if(!preDrillCam)preDrillCam={x:panX,y:panY,zoom:zoom};
        userMoved=true;
        var vr=vp.getBoundingClientRect();
        var sx=vr.left+(snap.rect.x+snap.rect.width/2)*zoom;
        var sy=vr.top+(snap.rect.y+snap.rect.height/2)*zoom;
        var wx=(sx-panX)/zoom,wy=(sy-panY)/zoom;
        var tz=2;
        var availCenterX=Math.max(200,(window.innerWidth-296)/2);
        var availCenterY=Math.max(160,(window.innerHeight+24)/2);
        animateTo(availCenterX-wx*tz,availCenterY-wy*tz,tz,false);
        flashHud('200%','元素级像素对齐视角 · 按 Esc 还原');
        setTimeout(syncTweakPanel,210);
      }

      function setInteractiveFrame(fid,enableTweak){
        var prevTweak=tweakFrameId;
        activeFrameId=fid||null;
        tweakFrameId=(activeFrameId&&enableTweak)?activeFrameId:null;
        if(prevTweak&&prevTweak!==tweakFrameId){
          postBridgeCmd(prevTweak,{cmd:'set-inspect',enabled:false});
          pickedSnap=null;
        }
        if(!tweakFrameId&&preDrillCam){
          var restore=preDrillCam;
          preDrillCam=null;
          animateTo(restore.x,restore.y,restore.zoom,false);
        }
        var secs=world.querySelectorAll('section[data-frame-id]');
        var activeCode='';
        secs.forEach(function(sec){
          var id=sec.getAttribute('data-frame-id');
          var on=Boolean(activeFrameId&&id===activeFrameId);
          var twOn=Boolean(tweakFrameId&&id===tweakFrameId);
          sec.classList.toggle('is-interactive',on);
          sec.classList.toggle('is-tweak',twOn);
          var ifr=sec.querySelector('iframe');
          if(ifr)ifr.setAttribute('scrolling',on?'auto':'no');
          var btn=sec.querySelector('[data-toggle-interact]');
          if(btn){
            btn.setAttribute('data-active',(on&&!twOn)?'true':'false');
            btn.textContent=on?'退出交互':'交互';
          }
          var tBtn=sec.querySelector('[data-toggle-tweak]');
          if(tBtn){
            tBtn.setAttribute('data-active',twOn?'true':'false');
            tBtn.textContent=twOn?'退出微调':'微调';
          }
          if(on)activeCode=sec.getAttribute('data-artboard-id')||'';
        });
        if(tweakFrameId){
          postBridgeCmd(tweakFrameId,{cmd:'set-inspect',enabled:true});
        }
        if(banner){
          var showBanner=Boolean(activeFrameId&&!tweakFrameId);
          banner.classList.toggle('visible',showBanner);
          if(showBanner&&bannerTxt){
            bannerTxt.textContent='正在「'+activeCode+'」画面内部交互 · 按 Esc 或点击空白处返回画布自由拖移';
          }
        }
        syncTweakPanel();
      }

      function buildPatchText(fid){
        var sec=world.querySelector('section[data-frame-id="'+cssEsc(fid)+'"]');
        var code=sec?(sec.getAttribute('data-artboard-id')||fid):fid;
        var title=sec?(sec.getAttribute('data-clean-title')||sec.getAttribute('data-title')||''):'';
        var list=tweaksByFrame[fid]||[];
        var lines=['[视觉微调补丁 · '+BOARD_ID+' / '+code+(title?' '+title:'')+']'];
        for(var i=0;i<list.length;i++){
          var it=list[i],b=it.base,c=it.current,ds=[];
          if(c.fontSize!==b.fontSize)ds.push('font-size: '+c.fontSize+'px (原 '+b.fontSize+'px)');
          if(c.fontWeight!==b.fontWeight)ds.push('font-weight: '+c.fontWeight+' (原 '+b.fontWeight+')');
          if(c.borderRadius!==b.borderRadius){
            var nr=c.borderRadius>=999?'999px':(c.borderRadius+'px');
            var pr=b.borderRadius>=999?'999px':(b.borderRadius+'px');
            ds.push('border-radius: '+nr+' (原 '+pr+')');
          }
          if(c.padX!==b.padX)ds.push('padding-inline: '+c.padX+'px (原 '+b.padX+'px)');
          if(c.padY!==b.padY)ds.push('padding-block: '+c.padY+'px (原 '+b.padY+'px)');
          if(c.offsetX!==b.offsetX||c.offsetY!==b.offsetY)ds.push('translate: '+c.offsetX+'px '+c.offsetY+'px');
          var bt=String.fromCharCode(96);
          lines.push('- 目标 '+(i+1)+': '+bt+it.selector+bt+(it.textLabel?(' ("'+it.textLabel+'")'):''));
          if(ds.length)lines.push('  '+ds.join('; '));
        }
        var note=(intentByFrame[fid]||'').trim();
        if(note)lines.push('- 设计意图: '+note);
        return lines.join('\\n');
      }
      function copyText(txt){
        if(navigator.clipboard&&navigator.clipboard.writeText){
          navigator.clipboard.writeText(txt).catch(function(){fallbackCopy(txt);});
        }else{
          fallbackCopy(txt);
        }
      }
      function fallbackCopy(txt){
        try{
          var ta=document.createElement('textarea');
          ta.value=txt;ta.style.cssText='position:fixed;left:-9999px;top:0';
          document.body.appendChild(ta);ta.select();document.execCommand('copy');ta.remove();
        }catch(_){}
      }

      window.setZoom=function(z,immediate){
        userMoved=true;
        preDrillCam=null;
        var nz=Math.max(0.12,Math.min(2,z));
        var cx=window.innerWidth/2,cy=window.innerHeight/2;
        var wx=(cx-panX)/zoom,wy=(cy-panY)/zoom;
        animateTo(cx-wx*nz,cy-wy*nz,nz,Boolean(immediate));
      };

      function fitNodes(nodeList,maxZoom,immediate){
        if(!nodeList||!nodeList.length){flushApply(false);return;}
        preDrillCam=null;
        var minX=1e9,minY=1e9,maxX=-1e9,maxY=-1e9,minSecY=1e9,minNoteY=1e9;
        nodeList.forEach(function(n){
          var x=parseFloat(n.style.left)||0,y=parseFloat(n.style.top)||0;
          var isSec=n.tagName==='SECTION';
          var w=isSec?(parseFloat(n.getAttribute('data-width'))||n.offsetWidth||375):(n.offsetWidth||300);
          var h=isSec?((parseFloat(n.getAttribute('data-height'))||660)+34):(n.offsetHeight||156);
          if(isSec&&y<minSecY)minSecY=y;
          if(!isSec&&y<minNoteY)minNoteY=y;
          if(x<minX)minX=x;if(y<minY)minY=y;if(x+w>maxX)maxX=x+w;if(y+h>maxY)maxY=y+h;
        });
        var hasTopNote=minNoteY<minSecY;
        var headReserve=hasTopNote?8:32;
        var cw=Math.max(240,maxX-minX),ch=Math.max(240,maxY-minY);
        var aw=Math.max(240,window.innerWidth-72),ah=Math.max(220,window.innerHeight-92-headReserve);
        var nz=Math.max(0.12,Math.min(maxZoom||1.04,Math.min(aw/cw,ah/ch)));
        var tx=(window.innerWidth-cw*nz)/2-minX*nz;
        var totalScreenH=ch*nz+headReserve;
        var ty=60+headReserve+(window.innerHeight-88-totalScreenH)/2-minY*nz;
        animateTo(tx,ty,nz,Boolean(immediate));
      }

      window.fitAll=function(immediate){
        var sel=notesVisible()?'section[data-artboard-id],aside[data-note-id]':'section[data-artboard-id]';
        var nodes=Array.prototype.slice.call(world.querySelectorAll(sel));
        fitNodes(nodes,1.04,immediate);
      };

      window.fitReading=function(immediate){
        var secs=Array.prototype.slice.call(world.querySelectorAll('section[data-artboard-id]'));
        if(!secs.length){window.fitAll(immediate);return;}
        secs.sort(function(a,b){
          var ay=parseFloat(a.style.top)||0,by=parseFloat(b.style.top)||0;
          if(Math.abs(ay-by)>120)return ay-by;
          return (parseFloat(a.style.left)||0)-(parseFloat(b.style.left)||0);
        });
        var hasWide=secs.some(function(s){return (parseFloat(s.getAttribute('data-width'))||s.offsetWidth||0)>=720;});
        var slice=secs.slice(0,hasWide?Math.min(2,secs.length):Math.min(4,secs.length));
        if(!notesVisible()){fitNodes(slice,1.0,immediate);return;}
        var minX=1e9,maxX=-1e9;
        slice.forEach(function(s){
          var x=parseFloat(s.style.left)||0,w=parseFloat(s.getAttribute('data-width'))||s.offsetWidth||375;
          if(x<minX)minX=x;if(x+w>maxX)maxX=x+w;
        });
        var notes=Array.prototype.slice.call(world.querySelectorAll('aside[data-note-id]')).filter(function(n){
          var nx=parseFloat(n.style.left)||0,nw=n.offsetWidth||300;
          return nx+nw>=minX-120&&nx<=maxX+120;
        });
        fitNodes(slice.concat(notes),1.0,immediate);
      };

      function focusFrameById(fid,explicitNoteEl){
        var sec=world.querySelector('section[data-frame-id="'+cssEsc(fid)+'"]');
        if(!sec)return;
        userMoved=true;
        if(explicitNoteEl){fitNodes([sec,explicitNoteEl],1.02,false);return;}
        if(!notesVisible()){
          var peeked=Array.prototype.slice.call(world.querySelectorAll('aside.note-peek[data-linked-frame-id="'+cssEsc(fid)+'"]'));
          fitNodes([sec].concat(peeked),1.02,false);
          return;
        }
        var fx=parseFloat(sec.style.left)||0;
        var notes=Array.prototype.slice.call(world.querySelectorAll('aside[data-note-id]')).filter(function(n){
          if(n.getAttribute('data-linked-frame-id')===fid)return true;
          if(n.getAttribute('data-linked-frame-id'))return false;
          var nx=parseFloat(n.style.left)||0;
          return Math.abs(nx-fx)<120;
        });
        fitNodes([sec].concat(notes),1.02,false);
      }

      stage.addEventListener('dragstart',function(e){e.preventDefault();});
      stage.addEventListener('selectstart',function(e){e.preventDefault();});

      world.addEventListener('click',function(e){
        var t=e.target;
        if(!(t instanceof Element))return;
        var peekBtn=t.closest('[data-peek-note]');
        if(peekBtn){
          e.stopPropagation();
          var nid=peekBtn.getAttribute('data-peek-note');
          var noteEl=world.querySelector('aside[data-note-id="'+cssEsc(nid)+'"]');
          var secEl=peekBtn.closest('section[data-frame-id]');
          if(noteEl){
            var on=!noteEl.classList.contains('note-peek');
            noteEl.classList.toggle('note-peek',on);
            peekBtn.setAttribute('data-active',on?'true':'false');
            if(secEl){
              secEl.classList.toggle('has-peek',on);
              if(on)focusFrameById(secEl.getAttribute('data-frame-id'),noteEl);
            }
          }
          return;
        }
        var twBtn=t.closest('[data-toggle-tweak]');
        if(twBtn){
          e.stopPropagation();
          var tfid=twBtn.getAttribute('data-toggle-tweak');
          if(tweakFrameId===tfid){setInteractiveFrame(null,false);}
          else{setInteractiveFrame(tfid,true);}
          return;
        }
        var intBtn=t.closest('[data-toggle-interact]');
        if(intBtn){
          e.stopPropagation();
          var fid=intBtn.getAttribute('data-toggle-interact');
          setInteractiveFrame(activeFrameId===fid&&!tweakFrameId?null:fid,false);
          return;
        }
        var focBtn=t.closest('[data-focus-btn]');
        if(focBtn){
          e.stopPropagation();
          focusFrameById(focBtn.getAttribute('data-focus-btn'));
        }
      });

      world.addEventListener('dblclick',function(e){
        var t=e.target;
        if(!(t instanceof Element)||t.closest('button'))return;
        var shield=t.closest('[data-frame-shield]');
        if(shield){
          e.preventDefault();
          e.stopPropagation();
          setInteractiveFrame(shield.getAttribute('data-frame-shield'),false);
          return;
        }
        var head=t.closest('[data-focus-dbl]');
        if(head){
          e.preventDefault();
          e.stopPropagation();
          focusFrameById(head.getAttribute('data-focus-dbl'));
        }
      });

      var touchPts={},pinch=null;
      function touchPair(){
        var keys=Object.keys(touchPts);
        if(keys.length<2)return null;
        return [touchPts[keys[0]],touchPts[keys[1]]];
      }

      stage.addEventListener('pointerdown',function(e){
        var t=e.target;
        if(!(t instanceof Element))return;
        if(t.closest('.capsule,#interact-banner,#tweak-capsule,button,input'))return;
        if(e.pointerType==='touch'){
          touchPts[e.pointerId]={x:e.clientX,y:e.clientY};
          var pair=touchPair();
          if(pair){
            if(drag){
              var oldId=drag.id;
              drag=null;
              stage.classList.remove('panning');
              try{if(stage.hasPointerCapture(oldId))stage.releasePointerCapture(oldId);}catch(_){}
            }
            stopMotion();
            userMoved=true;
            var d0=Math.max(12,Math.hypot(pair[1].x-pair[0].x,pair[1].y-pair[0].y));
            var mx=(pair[0].x+pair[1].x)/2,my=(pair[0].y+pair[1].y)/2;
            pinch={d0:d0,z0:zoom,wx:(mx-panX)/zoom,wy:(my-panY)/zoom};
            return;
          }
        }
        if(drag||pinch)return;
        var handMode=spaceHeld||e.button===1;
        var isMacPlat=/Mac|iPod|iPhone|iPad/i.test(navigator.platform||'')||/Macintosh|Mac OS X/i.test(navigator.userAgent||'');
        if(e.pointerType==='mouse'&&(e.button!==0&&e.button!==1||(isMacPlat&&e.button===0&&e.ctrlKey)))return;
        if(activeFrameId){
          var sec=t.closest('section[data-frame-id]');
          if(!sec||sec.getAttribute('data-frame-id')!==activeFrameId||handMode){
            setInteractiveFrame(null,false);
          }else if(t.closest('iframe')){
            return;
          }
        }
        e.preventDefault();
        clearSelection();
        stopMotion();
        drag={
          id:e.pointerId,
          sx:e.clientX,
          sy:e.clientY,
          ox:panX,
          oy:panY,
          moved:false,
          startedWithButtons:typeof e.buttons==='number'&&e.buttons>0,
          samples:[{x:e.clientX,y:e.clientY,t:performance.now()}]
        };
      });

      window.addEventListener('pointermove',function(e){
        if(e.pointerType==='touch'&&touchPts[e.pointerId]){
          touchPts[e.pointerId]={x:e.clientX,y:e.clientY};
          if(pinch){
            var pair=touchPair();
            if(pair){
              var d1=Math.max(12,Math.hypot(pair[1].x-pair[0].x,pair[1].y-pair[0].y));
              var mx=(pair[0].x+pair[1].x)/2,my=(pair[0].y+pair[1].y)/2;
              var nz=Math.max(0.12,Math.min(2,pinch.z0*(d1/pinch.d0)));
              zoom=nz;
              panX=mx-pinch.wx*nz;
              panY=my-pinch.wy*nz;
              scheduleApply();
            }
            return;
          }
        }
        if(!drag||e.pointerId!==drag.id)return;
        if(drag.startedWithButtons&&e.pointerType==='mouse'&&typeof e.buttons==='number'&&e.buttons===0){
          endDrag(e);
          return;
        }
        var dx=e.clientX-drag.sx,dy=e.clientY-drag.sy;
        if(!drag.moved&&Math.hypot(dx,dy)<2.5)return;
        if(!drag.moved){
          drag.moved=true;
          userMoved=true;
          try{stage.setPointerCapture(e.pointerId);}catch(_){}
          stage.classList.add('panning');
          clearSelection();
        }
        panX=drag.ox+dx;
        panY=drag.oy+dy;
        var now=performance.now();
        drag.samples.push({x:e.clientX,y:e.clientY,t:now});
        while(drag.samples.length>6||(drag.samples.length>2&&now-drag.samples[0].t>90)){
          drag.samples.shift();
        }
        scheduleApply();
      });

      function endDrag(e){
        if(e&&e.type==='lostpointercapture'&&e.target!==stage)return;
        if(e&&e.type!=='lostpointercapture'&&e.pointerId!==undefined&&touchPts[e.pointerId]){
          delete touchPts[e.pointerId];
          if(pinch&&!touchPair())pinch=null;
        }
        if(!drag||(e&&e.pointerId!==undefined&&e.pointerId!==drag.id))return;
        var finished=drag;
        drag=null;
        stopMotion();
        stage.classList.remove('panning');
        if(e&&e.pointerId!==undefined){
          try{if(stage.hasPointerCapture(e.pointerId))stage.releasePointerCapture(e.pointerId);}catch(_){}
        }
        if(finished.moved&&!reducedMotion&&finished.samples.length>=2){
          var first=finished.samples[0],last=finished.samples[finished.samples.length-1];
          var now=performance.now(),dt=last.t-first.t;
          if(dt>=8&&now-last.t<65){
            var vx=Math.max(-64,Math.min(64,((last.x-first.x)/dt)*16.667));
            var vy=Math.max(-64,Math.min(64,((last.y-first.y)/dt)*16.667));
            if(Math.hypot(vx,vy)>1.6){
              var prevT=now;
              var glide=function(ts){
                var frameDt=Math.min(48,Math.max(1,ts-prevT));
                prevT=ts;
                var scale=frameDt/16.667;
                panX+=vx*scale;
                panY+=vy*scale;
                var decay=Math.pow(0.91,scale);
                vx*=decay;
                vy*=decay;
                flushApply(true);
                if(Math.hypot(vx,vy)>=0.22){
                  inertiaRaf=requestAnimationFrame(glide);
                }else{
                  inertiaRaf=0;
                  flushApply(false);
                }
              };
              inertiaRaf=requestAnimationFrame(glide);
              return;
            }
          }
        }
        flushApply(false);
      }

      window.addEventListener('pointerup',endDrag);
      window.addEventListener('pointercancel',endDrag);
      stage.addEventListener('lostpointercapture',endDrag);
      stage.addEventListener('contextmenu',function(){if(drag)endDrag();});

      var wheelStream={device:null,lastAt:-1e9,lastTrackpadAt:-1e9};
      var isMacHost=/Mac|iPod|iPhone|iPad/i.test(navigator.platform||'')||/Macintosh|Mac OS X/i.test(navigator.userAgent||'');
      var safariPinchActive=false,safariLastScale=1,safariCooldownUntil=0,movingClearTimer=0;
      function markStageMoving(){
        stage.classList.add('moving');
        if(movingClearTimer)clearTimeout(movingClearTimer);
        movingClearTimer=setTimeout(function(){movingClearTimer=0;stage.classList.remove('moving');},95);
      }

      stage.addEventListener('gesturestart',function(e){
        e.preventDefault();
        stopMotion();
        userMoved=true;
        safariPinchActive=true;
        safariLastScale=(typeof e.scale==='number'&&e.scale>0)?e.scale:1;
        markStageMoving();
      },{passive:false});
      stage.addEventListener('gesturechange',function(e){
        e.preventDefault();
        if(!safariPinchActive)return;
        var s=(typeof e.scale==='number'&&e.scale>0)?e.scale:1;
        var ratio=safariLastScale>0?(s/safariLastScale):1;
        safariLastScale=s;
        if(Math.abs(ratio-1)<=0.0005)return;
        var nz=Math.max(0.12,Math.min(2,zoom*ratio));
        var hasEvPt=typeof e.clientX==='number'&&typeof e.clientY==='number'&&(e.clientX!==0||e.clientY!==0);
        var cx=hasEvPt?e.clientX:window.innerWidth/2;
        var cy=hasEvPt?e.clientY:window.innerHeight/2;
        var wx=(cx-panX)/zoom,wy=(cy-panY)/zoom;
        zoom=nz;panX=cx-wx*nz;panY=cy-wy*nz;
        markStageMoving();
        scheduleApply();
      },{passive:false});
      stage.addEventListener('gestureend',function(e){
        e.preventDefault();
        safariPinchActive=false;
        safariLastScale=1;
        safariCooldownUntil=performance.now()+120;
      },{passive:false});
      window.addEventListener('blur',function(){
        safariPinchActive=false;
        safariLastScale=1;
      });

      stage.addEventListener('wheel',function(e){
        e.preventDefault();
        var now=performance.now();
        var isPinch=Boolean(e.ctrlKey||e.metaKey);
        if(safariPinchActive||(!isPinch&&now<safariCooldownUntil))return;
        stopMotion();
        userMoved=true;
        markStageMoving();
        var unit=e.deltaMode===1?18:(e.deltaMode===2?240:1);
        var normX=e.deltaX*unit,normY=e.deltaY*unit;
        if(isPinch){
          if(e.deltaMode===0&&Math.abs(normY)<28&&e.ctrlKey&&!e.metaKey)wheelStream.lastTrackpadAt=now;
          var pSens=(e.deltaMode===0&&Math.abs(normY)<28)?0.015:0.0065;
          var pStep=Math.max(-0.28,Math.min(0.28,-normY*pSens));
          var pNz=Math.max(0.12,Math.min(2,zoom*Math.exp(pStep)));
          var pWx=(e.clientX-panX)/zoom,pWy=(e.clientY-panY)/zoom;
          zoom=pNz;panX=e.clientX-pWx*pNz;panY=e.clientY-pWy*pNz;
          scheduleApply();
          return;
        }
        var dt=now-wheelStream.lastAt;
        if(!(dt>=0&&dt<=280))wheelStream.device=null;
        wheelStream.lastAt=now;
        if(e.deltaMode!==0){
          wheelStream.device='mouse';
        }else{
          var wd=typeof e.wheelDeltaY==='number'?e.wheelDeltaY:undefined;
          var hasTpSig=Math.abs(e.deltaX)>0||!Number.isInteger(e.deltaX)||!Number.isInteger(e.deltaY)||Math.abs(e.deltaY)<48||(typeof wd==='number'&&wd!==0&&Math.abs(wd)%120!==0)||(isMacHost&&wd===undefined);
          if(hasTpSig||wheelStream.device==='trackpad'||(now-wheelStream.lastTrackpadAt>=0&&now-wheelStream.lastTrackpadAt<=520)){
            wheelStream.device='trackpad';
            wheelStream.lastTrackpadAt=now;
          }else{
            wheelStream.device='mouse';
          }
        }
        var domHoriz=Math.abs(normX)>Math.abs(normY)&&Math.abs(normX)>0;
        if(wheelStream.device==='mouse'&&!e.shiftKey&&!domHoriz){
          var stepClamp=Math.max(-0.22,Math.min(0.22,-normY*0.0016));
          var nz=Math.max(0.12,Math.min(2,zoom*Math.exp(stepClamp)));
          var wx=(e.clientX-panX)/zoom,wy=(e.clientY-panY)/zoom;
          zoom=nz;panX=e.clientX-wx*nz;panY=e.clientY-wy*nz;
        }else{
          var dx=(e.shiftKey&&normX===0)?normY:normX;
          var dy=(e.shiftKey&&normX===0)?0:normY;
          panX-=dx;panY-=dy;
        }
        scheduleApply();
      },{passive:false});

      function handleEscapeKey(){
        if(activeFrameId){
          var hadDrill=Boolean(preDrillCam);
          setInteractiveFrame(null,false);
          flashHud('Esc',hadDrill?'已退出元素微调并还原视角':'已返回全画布自由拖移');
        }
      }
      window.addEventListener('keydown',function(e){
        var tag=e.target&&e.target.tagName?e.target.tagName.toLowerCase():'';
        if(tag==='input'||tag==='textarea')return;
        if(e.code==='Space'&&!spaceHeld){spaceHeld=true;}
        if(e.key==='Escape'){handleEscapeKey();}
      });
      window.addEventListener('keyup',function(e){
        if(e.code==='Space'){spaceHeld=false;}
      });
      window.addEventListener('blur',function(){
        spaceHeld=false;
        touchPts={};
        pinch=null;
        if(drag)endDrag();
      });
      window.addEventListener('message',function(ev){
        var d=ev&&ev.data;
        if(!d||typeof d!=='object'||d.__cdsPortableBridge!==true)return;
        if(d.kind==='bridge-ready'&&d.frameId&&tweakFrameId===d.frameId){
          postBridgeCmd(d.frameId,{cmd:'set-inspect',enabled:true});
        }
        else if(d.kind==='escape'){handleEscapeKey();}
        else if(d.kind==='proto-nav'){
          var secs=Array.prototype.slice.call(world.querySelectorAll('section[data-frame-id]'));
          var targetSec=null;
          function stripHtmlExt(v){
            if(v.slice(-8)==='.dc.html')return v.slice(0,-8);
            if(v.slice(-5)==='.html')return v.slice(0,-5);
            if(v.slice(-4)==='.htm')return v.slice(0,-4);
            return v;
          }
          function cleanRelPath(v){
            var p=v.split('#')[0].split('?')[0].toLowerCase();
            while(p.indexOf('./')===0)p=p.slice(2);
            while(p.charAt(0)==='/')p=p.slice(1);
            if(p.indexOf('frames/')===0)p=p.slice(7);
            return p;
          }
          var hint=String(d.frameHint||d.href||'').trim();
          var lowerHint=hint.toLowerCase();
          if(hint&&hint!=='#'&&lowerHint.indexOf('javascript:')!==0&&lowerHint.indexOf('http://')!==0&&lowerHint.indexOf('https://')!==0){
            var cleanH=cleanRelPath(hint);
            var stemH=stripHtmlExt(cleanH);
            for(var si=0;si<secs.length;si++){
              var sc=secs[si],sfid=(sc.getAttribute('data-frame-id')||'').toLowerCase(),scode=(sc.getAttribute('data-artboard-id')||'').toLowerCase(),sfile=cleanRelPath(sc.getAttribute('data-file')||''),sstem=stripHtmlExt(sfile);
              if(cleanH&&(sfid===cleanH||scode===cleanH||scode===stemH||sfile===cleanH||sstem===stemH)){targetSec=sc;break;}
            }
          }
          if(!targetSec&&d.isNav&&d.label){
            var rawL=String(d.label||'').trim().toLowerCase();
            var endIdx=rawL.length;
            while(endIdx>0&&'0123456789.km% '.indexOf(rawL.charAt(endIdx-1))>=0)endIdx--;
            var baseL=(endIdx>=2?rawL.slice(0,endIdx):rawL).trim();
            if(baseL.length>=2){
              var seps=['·','/','|','—','-',':','：'];
              for(var ni=0;ni<secs.length;ni++){
                var nsc=secs[ni],nt=(nsc.getAttribute('data-clean-title')||nsc.getAttribute('data-title')||'');
                for(var di=0;di<seps.length;di++)nt=nt.split(seps[di]).join('\\n');
                var segs=nt.split('\\n');
                for(var gi=0;gi<segs.length;gi++){if(segs[gi].trim().toLowerCase()===baseL){targetSec=nsc;break;}}
                if(targetSec)break;
              }
            }
          }
          if(targetSec){
            var tfid=targetSec.getAttribute('data-frame-id'),tcode=targetSec.getAttribute('data-artboard-id')||'',ttitle=targetSec.getAttribute('data-clean-title')||targetSec.getAttribute('data-title')||'';
            if(tfid&&tfid!==d.frameId){
              setInteractiveFrame(tfid,false);
              focusFrameById(tfid);
              flashHud(tcode,'已跳转至关联画面「'+ttitle+'」');
            }else{
              flashHud(tcode||'当前','当前已在此画面');
            }
          }else{
            var lblTxt=d.label?('「'+d.label+'」'):'';
            flashHud('原型占位',d.isNav&&lblTxt?('当前画板未包含'+lblTxt+'独立画面，已保留在当前帧'):(lblTxt?(lblTxt+'为静态原型占位链接，已保留在当前帧'):'静态原型占位链接，已保留在当前帧'));
          }
        }
        else if(d.kind==='element-picked'||d.kind==='tweaks-updated'||d.kind==='inspect-state'){
          if(typeof d.frameId==='string'&&Array.isArray(d.tweaks)){
            tweaksByFrame[d.frameId]=d.tweaks;
            updateFrameTweakBadge(d.frameId);
          }
          if(d.frameId===tweakFrameId){
            if(d.picked!==undefined)pickedSnap=d.picked;
            syncTweakPanel();
            if(d.kind==='element-picked'&&d.picked&&d.picked.drillRequested){
              drillToPicked(d.picked);
            }
          }
        }
        else if(d.kind==='pinch'&&typeof d.deltaY==='number'){
          stopMotion();
          userMoved=true;
          var sx=window.innerWidth/2,sy=window.innerHeight/2;
          if(typeof d.frameId==='string'&&typeof d.clientX==='number'&&typeof d.clientY==='number'){
            var vp=world.querySelector('section[data-frame-id="'+cssEsc(d.frameId)+'"] .frame-viewport');
            if(vp){var vr=vp.getBoundingClientRect();sx=vr.left+d.clientX*zoom;sy=vr.top+d.clientY*zoom;}
          }
          var ny=d.deltaMode===1?d.deltaY*18:(d.deltaMode===2?d.deltaY*120:d.deltaY);
          var pSens=(d.deltaMode===0&&Math.abs(ny)<28)?0.015:0.0065;
          var nz=Math.max(0.12,Math.min(2,zoom*Math.exp(Math.max(-0.28,Math.min(0.28,-ny*pSens)))));
          var wx=(sx-panX)/zoom,wy=(sy-panY)/zoom;
          zoom=nz;panX=sx-wx*nz;panY=sy-wy*nz;
          markStageMoving();
          scheduleApply();
        }
        else if(d.kind==='safari-pinch'&&typeof d.scaleRatio==='number'&&d.scaleRatio>0){
          stopMotion();
          userMoved=true;
          var ssx=window.innerWidth/2,ssy=window.innerHeight/2;
          if(typeof d.frameId==='string'&&typeof d.clientX==='number'&&typeof d.clientY==='number'){
            var svp=world.querySelector('section[data-frame-id="'+cssEsc(d.frameId)+'"] .frame-viewport');
            if(svp){var svr=svp.getBoundingClientRect();ssx=svr.left+d.clientX*zoom;ssy=svr.top+d.clientY*zoom;}
          }
          var snz=Math.max(0.12,Math.min(2,zoom*d.scaleRatio));
          var swx=(ssx-panX)/zoom,swy=(ssy-panY)/zoom;
          zoom=snz;panX=ssx-swx*snz;panY=ssy-swy*snz;
          markStageMoving();
          scheduleApply();
        }
      });

      if(twCap){
        twCap.addEventListener('click',function(e){
          var t=e.target;
          if(!(t instanceof Element)||!tweakFrameId)return;
          var propBtn=t.closest('[data-tw-prop]');
          if(propBtn&&pickedSnap){
            var prop=propBtn.getAttribute('data-tw-prop');
            var hasVal=propBtn.hasAttribute('data-tw-val');
            if(hasVal){
              postBridgeCmd(tweakFrameId,{cmd:'apply-tweak',elId:pickedSnap.elId,prop:prop,value:Number(propBtn.getAttribute('data-tw-val'))});
            }else{
              postBridgeCmd(tweakFrameId,{cmd:'apply-tweak',elId:pickedSnap.elId,prop:prop,delta:Number(propBtn.getAttribute('data-tw-delta'))||0});
            }
          }
        });
      }
      if(twDrillBtn)twDrillBtn.addEventListener('click',function(){
        if(!tweakFrameId||!pickedSnap)return;
        if(preDrillCam&&zoom>=1.85){
          var prev=preDrillCam;
          preDrillCam=null;
          animateTo(prev.x,prev.y,prev.zoom,false);
          flashHud(Math.round(prev.zoom*100)+'%','已还原微调前画布视角');
          setTimeout(syncTweakPanel,210);
        }else{
          postBridgeCmd(tweakFrameId,{cmd:'measure-picked',elId:pickedSnap.elId});
          drillToPicked(pickedSnap);
        }
      });
      var twCloseBtn=document.getElementById('tw-close-btn');
      if(twCloseBtn)twCloseBtn.addEventListener('click',function(){handleEscapeKey();});
      var twResetBtn=document.getElementById('tw-reset-btn');
      if(twResetBtn)twResetBtn.addEventListener('click',function(){
        if(!tweakFrameId)return;
        postBridgeCmd(tweakFrameId,{cmd:'reset-tweaks',scope:pickedSnap?'element':'all',elId:pickedSnap?pickedSnap.elId:undefined});
        flashHud('重置',pickedSnap?'已还原当前元素的原始样式':'已还原当前画面的全部微调');
      });
      if(twIntent)twIntent.addEventListener('input',function(){
        if(tweakFrameId)intentByFrame[tweakFrameId]=twIntent.value;
        syncTweakPanel();
      });
      if(twCopyBtn)twCopyBtn.addEventListener('click',function(){
        if(!tweakFrameId)return;
        var list=tweaksByFrame[tweakFrameId]||[];
        var note=(intentByFrame[tweakFrameId]||'').trim();
        if(!list.length&&!note){
          flashHud('提示','请先点选画面元素调整样式或输入设计意图');
          return;
        }
        var patch=buildPatchText(tweakFrameId);
        copyText(patch);
        flashHud('已复制','已复制 '+(list.length||1)+' 项视觉微调补丁，可直接发给智能体');
      });
      if(btnBannerTweak)btnBannerTweak.addEventListener('click',function(){
        if(!activeFrameId)return;
        setInteractiveFrame(activeFrameId,!tweakFrameId);
      });

      var btnNotes=document.getElementById('btn-notes-toggle');
      var btnReading=document.getElementById('btn-reading');
      var btnFit=document.getElementById('btn-fit-all');
      var btn100=document.getElementById('btn-zoom-100');
      var btnExitInt=document.getElementById('btn-exit-interact');
      if(btnNotes)btnNotes.addEventListener('click',function(){
        var folded=document.body.classList.toggle('notes-folded');
        btnNotes.setAttribute('aria-pressed',folded?'false':'true');
        if(folded){
          world.querySelectorAll('.note-peek').forEach(function(n){n.classList.remove('note-peek');});
          world.querySelectorAll('[data-peek-note]').forEach(function(b){b.setAttribute('data-active','false');});
          world.querySelectorAll('section.has-peek').forEach(function(s){s.classList.remove('has-peek');});
        }
        window.fitAll(false);
        flashHud('说明',folded?'已收起方案说明便签':'已展开全部方案说明便签');
      });
      if(btnReading)btnReading.addEventListener('click',function(){userMoved=true;window.fitReading(false);flashHud('阅读','舒适双屏精读视角');});
      if(btnFit)btnFit.addEventListener('click',function(){userMoved=false;window.fitAll(false);flashHud('全览','已居中鸟瞰全部画面');});
      if(btn100)btn100.addEventListener('click',function(){window.setZoom(1,false);flashHud('100%','已恢复 1:1 原始像素比例');});
      if(btnExitInt)btnExitInt.addEventListener('click',function(){handleEscapeKey();});

      requestAnimationFrame(function(){if(!userMoved)window.fitAll(true);});
      window.addEventListener('resize',function(){if(!userMoved&&!drag)window.fitAll(true);});
    })();
  </script>
</body>
</html>`;
}

export type ParsedPortableBoardFrame = DesignBoardFrame & {
  templateCleared?: boolean;
};

export interface BoardSource {
  sourceBoardId?: string;
  sourceRevision?: number;
}

// One import can contain several frames. Never infer a shared revision from just the first one.
function commonBoardSource(sources: BoardSource[]): BoardSource {
  const sourceBoardId = sources[0]?.sourceBoardId?.trim();
  if (!sourceBoardId || sources.some(s => s.sourceBoardId?.trim().toUpperCase() !== sourceBoardId.toUpperCase())) return {};
  const revisions = new Set(sources.map(s => s.sourceRevision));
  const revision = sources[0].sourceRevision;
  // Missing on every node means legacy. Mixed or malformed metadata cannot match any real revision.
  if (revisions.size === 1 && revision === undefined) return { sourceBoardId };
  return { sourceBoardId, sourceRevision: revisions.size === 1 && Number.isSafeInteger(revision) && revision! > 0 ? revision : 0 };
}

export function canvasBoardSource(canvas: Partial<JsonCanvasDocument>): BoardSource {
  if (!Array.isArray(canvas.nodes)) return {};
  return commonBoardSource(canvas.nodes.filter(n => n?.type === 'file').map(n => ({
    sourceBoardId: typeof n.x_cds?.boardId === 'string' ? n.x_cds.boardId : undefined,
    sourceRevision: n.x_cds?.revision,
  })));
}

export function sameBoardSource(board: DesignBoardEntry, source: BoardSource) {
  return source.sourceBoardId?.trim().toUpperCase() === board.id.toUpperCase();
}

export interface ParsedPortableBoard extends BoardSource {
  title?: string;
  isDcHtml: boolean;
  frames: ParsedPortableBoardFrame[];
  notes?: DesignBoardNote[];
  edges?: DesignBoardEdge[];
  winnerFrameId?: string;
}

function readAttr(attrs: string, name: string): string | undefined {
  const regex = new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i');
  const match = regex.exec(attrs);
  return match ? unescapeHtmlAttr(match[1]) : undefined;
}

export function parsePortableDcHtml(
  rawHtml: string,
  fallbackFileName = 'frame.html',
  startIndex = 0,
): ParsedPortableBoard {
  const html = String(rawHtml ?? '').trim();
  if (!html) return { isDcHtml: false, frames: [] };

  const boardIdMeta = /<meta\s+name="cds-board-id"\s+content="([^"]*)"/i.exec(html);
  let sourceRevision: number | undefined;
  let sourceBoardId = boardIdMeta ? unescapeHtmlAttr(boardIdMeta[1]).trim() || undefined : undefined;
  const boardTitleMeta = /<meta\s+name="cds-board-title"\s+content="([^"]*)"/i.exec(html);
  const docTitleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const docTitle = boardTitleMeta
    ? unescapeHtmlAttr(boardTitleMeta[1]).trim()
    : docTitleMatch
      ? unescapeHtmlAttr(docTitleMatch[1].replace(/\s+/g, ' ').trim())
      : undefined;

  const sectionRegex = /<section\b([^>]*\bdata-artboard-id\s*=\s*"[^"]*"[^>]*)>([\s\S]*?)<\/section>/gi;
  const b64Map = new Map<string, string>();
  const b64Regex = /<script\s+type="text\/plain"\s+data-cds-frame-b64="([^"]+)"[^>]*>([\s\S]*?)<\/script>/gi;
  let b64Match: RegExpExecArray | null;
  while ((b64Match = b64Regex.exec(html)) !== null) {
    try {
      b64Map.set(unescapeHtmlAttr(b64Match[1]), decodeBase64Utf8(b64Match[2].trim()));
    } catch {
      /* ignore malformed b64 block */
    }
  }

  const parsedFrames: ParsedPortableBoardFrame[] = [];
  let secMatch: RegExpExecArray | null;
  while ((secMatch = sectionRegex.exec(html)) !== null) {
    const attrs = secMatch[1];
    const inner = secMatch[2];
    const idx = startIndex + parsedFrames.length;
    const code = readAttr(attrs, 'data-artboard-id') || `1${String.fromCharCode(97 + (idx % 26))}`;
    const id = readAttr(attrs, 'data-frame-id') || `frame-${idx + 1}-${code.replace(/[^a-z0-9_-]/gi, '') || idx}`;
    const file = readAttr(attrs, 'data-file') || `${code}.html`;
    const title = readAttr(attrs, 'data-title') || `${code} 画面`;
    const x = Number(readAttr(attrs, 'data-x'));
    const y = Number(readAttr(attrs, 'data-y'));
    const width = Number(readAttr(attrs, 'data-width'));
    const height = Number(readAttr(attrs, 'data-height'));
    const template = readAttr(attrs, 'data-template') as DesignBoardTemplateKind | undefined;
    const compareGroup = normalizeCompareGroup(readAttr(attrs, 'data-compare-group'));
    const compareRole = normalizeCompareRole(readAttr(attrs, 'data-compare-role'));
    const compareLabel = normalizeCompareLabel(readAttr(attrs, 'data-compare-label'));

    let frameHtml = b64Map.get(id);
    if (!frameHtml) {
      const iframeSrcDoc = /<iframe\b[^>]*\bsrcdoc="([^"]*)"/i.exec(inner);
      if (iframeSrcDoc) {
        frameHtml = stripPortableFrameBridge(unescapeHtmlAttr(iframeSrcDoc[1]));
      } else {
        const cleanedInner = inner
          .replace(/^\s*<header[\s\S]*?<\/header>\s*/i, '')
          .replace(/<script\s+type="text\/plain"\s+data-cds-frame-b64="[^"]*"[\s\S]*?<\/script>/gi, '')
          .trim();
        frameHtml = cleanedInner.startsWith('<!doctype') || cleanedInner.startsWith('<html')
          ? cleanedInner
          : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><title>${escapeHtmlAttr(title)}</title></head><body style="margin:0;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${cleanedInner}</body></html>`;
      }
    }

    parsedFrames.push({
      id,
      code,
      title,
      file,
      x: Number.isFinite(x) ? Math.round(x) : 40 + idx * 410,
      y: Number.isFinite(y) ? Math.round(y) : 28,
      width: Number.isFinite(width) && width >= 200 ? Math.round(width) : 375,
      height: Number.isFinite(height) && height >= 200 ? Math.round(height) : 660,
      ...(template ? { template } : { templateCleared: true }),
      ...(compareGroup ? { compareGroup } : {}),
      ...(compareRole ? { compareRole } : {}),
      ...(compareLabel ? { compareLabel } : {}),
      html: frameHtml,
    });
  }

  if (parsedFrames.length > 0) {
    let notes: DesignBoardNote[] | undefined;
    let edges: DesignBoardEdge[] | undefined;
    let winnerFrameId: string | undefined;
    const manifestMatch =
      /<script\s+type="application\/json"\s+id="json-canvas-manifest"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
    if (manifestMatch) {
      try {
        const parsedCanvas = JSON.parse(manifestMatch[1]) as Partial<JsonCanvasDocument>;
        const origin = canvasBoardSource(parsedCanvas);
        if (origin.sourceBoardId && parsedCanvas.nodes?.filter(n => n?.type === 'file').length === parsedFrames.length) {
          sourceBoardId ??= origin.sourceBoardId;
          sourceRevision = sourceBoardId.toUpperCase() === origin.sourceBoardId.toUpperCase() ? origin.sourceRevision : 0;
        }
        const temp = applyJsonCanvasDocument(
          {
            id: 'BRD-IMPORT',
            projectId: 'import',
            title: docTitle || '导入画板',
            createdAt: '',
            updatedAt: '',
            author: { id: 'import', label: '导入' },
            defaultLayout: 'row',
            deviceHint: '',
            frames: parsedFrames,
          },
          parsedCanvas,
        );
        notes = temp.notes;
        edges = temp.edges;
        winnerFrameId = temp.winnerFrameId;
      } catch {
        /* ignore invalid embedded canvas manifest */
      }
    }
    return {
      ...(sourceBoardId ? { sourceBoardId, sourceRevision } : {}),
      title: docTitle,
      isDcHtml: true,
      frames: parsedFrames,
      ...(notes?.length ? { notes } : {}),
      ...(edges?.length ? { edges } : {}),
      ...(winnerFrameId ? { winnerFrameId } : {}),
    };
  }

  const cleanFile = fallbackFileName.replace(/^.*[/\\]/, '').trim() || 'imported-frame.html';
  const baseStem = cleanFile.replace(/\.(?:dc\.)?html?$/i, '');
  const code = `1${String.fromCharCode(97 + (startIndex % 26))}`;
  const isMobileHint = /width\s*=\s*375|max-width\s*:\s*(?:375|390|414|430)px|mobile|phone|移动端/i.test(html);
  const width = isMobileHint ? 375 : 560;
  const height = isMobileHint ? 660 : 430;
  const wrappedHtml = /<html[\s>]/i.test(html)
    ? html
    : `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width, initial-scale=1" /><title>${escapeHtmlAttr(docTitle || baseStem)}</title></head><body style="margin:0;padding:16px;background:#ffffff;color:#0f172a;font-family:Inter,system-ui,sans-serif;">${html}</body></html>`;

  return {
    title: docTitle || baseStem,
    isDcHtml: false,
    frames: [
      {
        id: `frame-${startIndex + 1}-${baseStem.replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || startIndex + 1}`,
        code,
        title: docTitle || baseStem || '导入 HTML 画面',
        file: cleanFile.endsWith('.html') || cleanFile.endsWith('.htm') ? cleanFile : `${cleanFile}.html`,
        x: 40 + startIndex * (width + 28),
        y: 28,
        width,
        height,
        html: wrappedHtml,
      },
    ],
  };
}

export function computeOptimalGridColumns(frames: readonly Pick<DesignBoardFrame, 'width' | 'height'>[]): number {
  const count = frames.length;
  if (count <= 1) return 1;
  if (count <= 4) return 2;
  const avgW = frames.reduce((sum, f) => sum + (f.width || 640), 0) / count;
  const avgH = frames.reduce((sum, f) => sum + (f.height || 520), 0) / count;
  if (avgW >= 720) {
    // 宽屏桌面画框默认双排（5-6 屏采用 3x2 双排，7+ 屏按 16:9 屏幕比例限制 2-3 列，绝不一字排开超出屏幕）
    if (count <= 6) return Math.min(3, Math.ceil(count / 2));
    return Math.max(2, Math.min(3, Math.round(Math.sqrt((count * 1.72 * avgH) / Math.max(320, avgW)))));
  }
  // 窄屏移动画框按 16:9 屏幕比例采用 3-4 列双排矩阵
  if (count <= 6) return 3;
  return Math.max(3, Math.min(4, Math.round(Math.sqrt((count * 1.72 * avgH) / Math.max(240, avgW)))));
}

export function computeFrameMaxHeaderScale(frameWidth: number): number {
  return Math.max(2.8, Math.min(4.6, Number((Math.max(240, frameWidth) / 240).toFixed(2))));
}

function estimateCounterScaledChromeClearance(frame: Pick<DesignBoardFrame, 'width'>): number {
  // DesignBoardCanvas 顶栏 (.db-frame-handle 1.75rem + 顶距 0.42rem) 位于画框视口上方，
  // 底栏 (.db-frame-decision) 悬浮于第一行画框下方；按全缩放范围 [0.14, 2.0] 预留充足安全净空，
  // 确保大屏鸟瞰缩放（如 25%-35%）下第一行底栏与第二行标题之间始终留有舒适视觉呼吸距离、零挤压重叠。
  const maxInvZ = 1 / 0.14;
  const maxHs = computeFrameMaxHeaderScale(frame.width);
  const hs = Math.min(maxInvZ, maxHs);
  return Math.ceil((1.75 + 0.42) * 16 * hs);
}

function framesOverlapHorizontally(
  a: Pick<DesignBoardFrame, 'x' | 'width'>,
  b: Pick<DesignBoardFrame, 'x' | 'width'>,
): boolean {
  return Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x) > 16;
}

/**
 * 对已保存的多行草稿执行非破坏性行间安全净空校正：
 * 第一行（顶行）y 坐标保持 100% 原值不变；无水平列重叠的同行错落画框保持原相对高度不拆行；
 * 仅当下方行确实位于上方列底边下方且垂直距离过近（导致第二行标题贴住第一行底边或选型栏）时，
 * 自动按行整体下移补足安全呼吸距离，保持同行画框相对对齐不变。
 */
export function ensureSafeRowVerticalClearance(
  frames: readonly DesignBoardFrame[],
  ignoreFrameIds?: ReadonlySet<string>,
): DesignBoardFrame[] {
  if (frames.length <= 1) return [...frames];
  const indexed = frames.map((frame, index) => ({ frame, index })).sort((a, b) => a.frame.y - b.frame.y || a.frame.x - b.frame.x);
  const rows: Array<Array<{ frame: DesignBoardFrame; index: number }>> = [];
  for (const item of indexed) {
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      const rowTop = Math.min(...lastRow.map(r => r.frame.y));
      const rowBottom = Math.max(...lastRow.map(r => r.frame.y + r.frame.height));
      const overlapsLastRowHorizontally = lastRow.some(r => framesOverlapHorizontally(r.frame, item.frame));
      const sameVisualRow =
        !overlapsLastRowHorizontally &&
        (Math.abs(item.frame.y - rowTop) <= 44 ||
          item.frame.y < rowTop + Math.max(120, (rowBottom - rowTop) * 0.55));
      if (sameVisualRow) {
        lastRow.push(item);
        continue;
      }
    }
    rows.push([item]);
  }
  if (rows.length <= 1) return [...frames];

  const yShiftById = new Map<string, number>();
  const adjustedById = new Map<string, number>();
  for (const item of rows[0]!) {
    adjustedById.set(item.frame.id, item.frame.y);
  }
  for (let r = 1; r < rows.length; r += 1) {
    const currentRow = rows[r]!;
    let rowDelta = 0;
    for (let prevR = 0; prevR < r; prevR += 1) {
      for (const upperItem of rows[prevR]!) {
        const upper = upperItem.frame;
        const upperY = adjustedById.get(upper.id) ?? upper.y;
        const upperBottom = upperY + upper.height;
        for (const cur of currentRow) {
          const cf = cur.frame;
          if (cf.manualPos || ignoreFrameIds?.has(cf.id)) continue;
          if (!framesOverlapHorizontally(cf, upper)) continue;
          // 仅校正真正排布在上一行底边下方的紧凑行，不干预用户故意叠放的卡片组
          if (cf.y < upper.y + upper.height - 24) continue;
          const minSafeGap = Math.max(upper.width, cf.width) >= 720 ? 256 : 172;
          const neededShift = upperBottom + minSafeGap - cf.y;
          if (neededShift > rowDelta) {
            rowDelta = neededShift;
          }
        }
      }
    }
    const delta = Math.max(0, Math.ceil(rowDelta));
    for (const item of currentRow) {
      const isPinned = Boolean(item.frame.manualPos || ignoreFrameIds?.has(item.frame.id));
      const effectiveDelta = isPinned ? 0 : delta;
      if (effectiveDelta > 0) yShiftById.set(item.frame.id, effectiveDelta);
      adjustedById.set(item.frame.id, item.frame.y + effectiveDelta);
    }
  }
  if (yShiftById.size === 0) return [...frames];
  return frames.map(frame => {
    const shift = yShiftById.get(frame.id);
    return shift ? { ...frame, y: frame.y + shift } : frame;
  });
}

/**
 * 按发送者显式声明的 `order` 或自然编号前缀（如 `01-list`、`02-detail`）稳定顺序排列画框；
 * 未声明序号时严格保留发送者提交的原始顺序，绝不因最短列瀑布流打乱前后次序。
 */
export function orderBoardFramesSequentially<T extends Pick<DesignBoardFrame, 'code' | 'order'>>(
  frames: readonly T[],
): T[] {
  if (frames.length <= 1) return [...frames];
  const hasExplicitOrder = frames.some(
    f => typeof f.order === 'number' && Number.isFinite(f.order),
  );
  if (hasExplicitOrder) {
    return frames
      .map((frame, index) => ({ frame, index }))
      .sort((a, b) => {
        const oa =
          typeof a.frame.order === 'number' && Number.isFinite(a.frame.order)
            ? a.frame.order
            : Number.MAX_SAFE_INTEGER;
        const ob =
          typeof b.frame.order === 'number' && Number.isFinite(b.frame.order)
            ? b.frame.order
            : Number.MAX_SAFE_INTEGER;
        return oa - ob || a.index - b.index;
      })
      .map(item => item.frame);
  }
  const parsedCodes = frames.map((frame, index) => {
    const match = /^\s*(\d{1,4})([a-z])?(?:[-_.\s/:·]|$)/i.exec(frame.code ?? '');
    return {
      frame,
      index,
      num: match ? Number(match[1]) : NaN,
      sub: match?.[2]?.toLowerCase() ?? '',
    };
  });
  if (parsedCodes.every(item => Number.isFinite(item.num))) {
    return parsedCodes
      .sort((a, b) => a.num - b.num || a.sub.localeCompare(b.sub) || a.index - b.index)
      .map(item => item.frame);
  }
  return [...frames];
}

function layoutOrthogonalGrid(
  orderedFrames: readonly DesignBoardFrame[],
  cols: number,
  gapX: number,
  baseGapY: number,
  headroomForFrame: (frame: DesignBoardFrame) => number,
): { arranged: DesignBoardFrame[]; spanWidth: number; spanHeight: number } {
  const safeCols = Math.max(1, Math.min(orderedFrames.length, cols));
  const rows = Math.ceil(orderedFrames.length / safeCols);
  const colWidths = new Array<number>(safeCols).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  const rowChromes = new Array<number>(rows).fill(84);
  const rowHeadrooms = new Array<number>(rows).fill(0);
  orderedFrames.forEach((frame, index) => {
    const col = index % safeCols;
    const row = Math.floor(index / safeCols);
    colWidths[col] = Math.max(colWidths[col], frame.width);
    rowHeights[row] = Math.max(rowHeights[row], frame.height);
    rowChromes[row] = Math.max(rowChromes[row], estimateCounterScaledChromeClearance(frame));
    rowHeadrooms[row] = Math.max(rowHeadrooms[row], headroomForFrame(frame));
  });
  const colOffsets = new Array<number>(safeCols).fill(40);
  for (let c = 1; c < safeCols; c += 1) {
    colOffsets[c] = colOffsets[c - 1] + colWidths[c - 1] + gapX;
  }
  const row0Top = rowHeadrooms[0] > 0 ? Math.max(256, rowHeadrooms[0] + 20) : 56;
  const rowOffsets = new Array<number>(rows).fill(row0Top);
  for (let r = 1; r < rows; r += 1) {
    rowOffsets[r] =
      rowOffsets[r - 1] + rowHeights[r - 1] + rowChromes[r - 1] + baseGapY + rowHeadrooms[r];
  }
  const arranged = orderedFrames.map((frame, index) => {
    const col = index % safeCols;
    const row = Math.floor(index / safeCols);
    const { manualPos: _mp, ...cleanFrame } = frame;
    return {
      ...cleanFrame,
      x: colOffsets[col],
      y: rowOffsets[row],
    };
  });
  const lastCol = safeCols - 1;
  const lastRow = rows - 1;
  const spanWidth = Math.max(1, colOffsets[lastCol] + colWidths[lastCol] - colOffsets[0]);
  const spanHeight = Math.max(
    1,
    rowOffsets[lastRow] + rowHeights[lastRow] + rowChromes[lastRow] - (rowOffsets[0] - rowHeadrooms[0]),
  );
  return { arranged, spanWidth, spanHeight };
}

export function arrangeBoardFrames(
  frames: DesignBoardFrame[],
  mode: DesignBoardLayoutMode,
  hasLinkedNotes = false,
  notes?: readonly DesignBoardNote[],
  viewportAspect = 16 / 9,
): DesignBoardFrame[] {
  const orderedFrames = orderBoardFramesSequentially(frames);
  const hasWideDesktop = orderedFrames.some(f => f.width >= 800);
  const gapX = hasWideDesktop ? 56 : 32;
  const noteReserveByFrameId = new Map<string, number>();
  let anyActualLinkedNote = false;
  if (notes?.length) {
    const frameById = new Map(orderedFrames.map(f => [f.id, f]));
    for (const note of notes) {
      if (!note.linkedFrameId) continue;
      const target = frameById.get(note.linkedFrameId);
      if (!target) continue;
      anyActualLinkedNote = true;
      const minReadableH = target.width >= 860 ? 156 : 186;
      const effectiveH = Math.max(minReadableH, note.height || minReadableH);
      const prev = noteReserveByFrameId.get(target.id) ?? 0;
      if (effectiveH + 36 > prev) {
        noteReserveByFrameId.set(target.id, effectiveH + 36);
      }
    }
  }
  const fallbackNotePad = hasLinkedNotes && !anyActualLinkedNote ? 236 : 0;
  const headroomForFrame = (frame: DesignBoardFrame): number =>
    noteReserveByFrameId.get(frame.id) ?? fallbackNotePad;
  const maxHeadroom = orderedFrames.reduce((acc, f) => Math.max(acc, headroomForFrame(f)), 0);
  const topY = maxHeadroom > 0 ? Math.max(256, maxHeadroom + 20) : 56;
  const baseGapY = hasWideDesktop ? 104 : 76;
  if (mode === 'row') {
    let cursorX = 40;
    return orderedFrames.map(frame => {
      const { manualPos: _mp, ...cleanFrame } = frame;
      const next = { ...cleanFrame, x: cursorX, y: topY };
      cursorX += frame.width + gapX;
      return next;
    });
  }
  if (mode === 'compare-2') {
    const cols = Math.min(2, Math.max(1, orderedFrames.length));
    return layoutOrthogonalGrid(orderedFrames, cols, gapX, baseGapY, headroomForFrame).arranged;
  }
  if (mode === 'grid-4') {
    const cols = Math.min(4, Math.max(1, orderedFrames.length));
    return layoutOrthogonalGrid(orderedFrames, cols, gapX, baseGapY, headroomForFrame).arranged;
  }
  if (mode === 'grid') {
    const cols = computeOptimalGridColumns(orderedFrames);
    return layoutOrthogonalGrid(orderedFrames, cols, gapX, baseGapY, headroomForFrame).arranged;
  }
  // 适屏铺满（autofit / freeform · Viewport-Filling Orthogonal Sequential Grid）：
  // 严格横平竖直 + 从左到右、从上到下顺序排列（零错位、零抖动、绝不乱序），
  // 按当前屏幕可视宽高比动态求解最铺满可视面积的列数矩阵，同时限制最大列数防止多屏排成细长蚂蚁条。
  if (orderedFrames.length <= 1) {
    return orderedFrames.map(frame => {
      const { manualPos: _mp, ...cleanFrame } = frame;
      return { ...cleanFrame, x: 40, y: topY };
    });
  }
  const targetAspect =
    Number.isFinite(viewportAspect) && viewportAspect > 0.2
      ? Math.min(4.5, Math.max(0.35, viewportAspect))
      : 16 / 9;
  if (orderedFrames.length === 2) {
    const cols2 = targetAspect < 0.85 ? 1 : 2;
    return layoutOrthogonalGrid(orderedFrames, cols2, gapX, baseGapY, headroomForFrame).arranged;
  }
  const gridCols = computeOptimalGridColumns(orderedFrames);
  const maxAutofitCols = Math.min(
    orderedFrames.length - 1,
    hasWideDesktop ? 6 : 8,
  );
  const sumFrameArea = orderedFrames.reduce((acc, f) => acc + f.width * f.height, 0);
  const candidates: Array<{
    cols: number;
    score: number;
    arranged: DesignBoardFrame[];
  }> = [];
  for (let cols = 1; cols <= Math.max(1, maxAutofitCols); cols += 1) {
    const candidate = layoutOrthogonalGrid(orderedFrames, cols, gapX, baseGapY, headroomForFrame);
    const fitScale = Math.min(
      targetAspect / Math.max(1, candidate.spanWidth),
      1 / Math.max(1, candidate.spanHeight),
    );
    const rows = Math.ceil(orderedFrames.length / cols);
    const cellFullness = orderedFrames.length / (cols * rows);
    const renderedArea = sumFrameArea * fitScale * fitScale * (0.86 + 0.14 * cellFullness);
    candidates.push({ cols, score: renderedArea, arranged: candidate.arranged });
  }
  candidates.sort((a, b) => b.score - a.score);
  const chosen = candidates.find(item => item.cols !== gridCols) ?? candidates[0]!;
  return chosen.arranged;
}

export function resolveGridColumnsForLayoutMode(
  frames: readonly Pick<DesignBoardFrame, 'width' | 'height'>[],
  mode: DesignBoardLayoutMode = 'grid',
): number {
  const count = Math.max(1, frames.length);
  if (mode === 'compare-2') return Math.min(2, count);
  if (mode === 'grid-4') return Math.min(4, count);
  if (mode === 'row') return count;
  if (mode === 'autofit' || mode === 'freeform') {
    if (count <= 2) return count;
    if (count <= 4) return 2;
    if (count <= 9) return 3;
    return 4;
  }
  return computeOptimalGridColumns(frames);
}

/**
 * 为新追加的未定位画框计算下一个结构化网格空位，绝不改动任何已有画框的保存坐标，也绝不向右无限排到视口天边。
 */
export function computeNextGridFramePosition(
  existingFrames: readonly DesignBoardFrame[],
  newSize: { width: number; height: number },
  hasLinkedNote = false,
  mode: DesignBoardLayoutMode = 'grid',
): { x: number; y: number } {
  if (!existingFrames.length) {
    return { x: 40, y: hasLinkedNote ? 256 : 56 };
  }
  const allProbe = [...existingFrames, { width: newSize.width, height: newSize.height }];
  const gapX = allProbe.some(f => f.width >= 800) ? 56 : 32;
  if (mode === 'row') {
    const maxRight = Math.max(...existingFrames.map(f => f.x + f.width), 8);
    const rowY = existingFrames[0]?.y ?? (hasLinkedNote ? 256 : 56);
    return { x: Math.round(maxRight + gapX), y: rowY };
  }
  const cols = resolveGridColumnsForLayoutMode(allProbe, mode);
  const baseGapY = allProbe.some(f => f.width >= 800) ? 104 : 76;
  const notePad = hasLinkedNote ? 192 : 0;
  const chromeClearance = estimateCounterScaledChromeClearance(newSize);
  const baseX = Math.max(40, Math.min(...existingFrames.map(f => f.x), 40));
  const baseY = Math.max(56, Math.min(...existingFrames.map(f => f.y), hasLinkedNote ? 256 : 56));
  const cellW = Math.max(newSize.width, ...existingFrames.map(f => f.width)) + gapX;
  // 按既有画框的实际行高逐行推算 rowTopY（Y 相差 80px 内归为同一视觉行），
  // 杜绝单张 2300px 手机长图把所有桌面行的行距统统撑大或导致同行内产生阶梯错位。
  const sortedByY = [...existingFrames].sort((a, b) => a.y - b.y || a.x - b.x);
  const rowBands: Array<{ topY: number; maxSpanBottom: number }> = [];
  for (const f of sortedByY) {
    const fSpanBottom = f.y + f.height + estimateCounterScaledChromeClearance(f);
    const hitBand = rowBands.find(b => Math.abs(f.y - b.topY) <= 80);
    if (hitBand) {
      hitBand.maxSpanBottom = Math.max(hitBand.maxSpanBottom, fSpanBottom);
    } else {
      rowBands.push({ topY: f.y, maxSpanBottom: fSpanBottom });
    }
  }
  const fallbackRowStep =
    newSize.height + chromeClearance + baseGapY + notePad;
  const resolveRowTopY = (rowIndex: number): number => {
    if (rowIndex === 0) return rowBands[0]?.topY ?? baseY;
    if (rowIndex < rowBands.length) return rowBands[rowIndex]!.topY;
    let curY =
      rowBands.length > 0
        ? Math.round(rowBands[rowBands.length - 1]!.maxSpanBottom + baseGapY + notePad)
        : baseY;
    for (let r = rowBands.length; r < rowIndex; r += 1) {
      curY += fallbackRowStep;
    }
    return Math.round(curY);
  };

  const overlapsExisting = (candX: number, candY: number) =>
    existingFrames.some(
      f =>
        candX < f.x + f.width + 20 &&
        candX + newSize.width + 20 > f.x &&
        candY < f.y + f.height + 64 &&
        candY + newSize.height + 64 > f.y,
    );

  for (let slot = 0; slot < existingFrames.length + 48; slot += 1) {
    const col = slot % cols;
    const row = Math.floor(slot / cols);
    const candX = Math.round(baseX + col * cellW);
    const candY = resolveRowTopY(row);
    if (!overlapsExisting(candX, candY)) {
      return { x: candX, y: candY };
    }
  }
  const maxBottom = Math.max(
    ...existingFrames.map(f => f.y + f.height + estimateCounterScaledChromeClearance(f)),
    baseY,
  );
  return { x: baseX, y: Math.round(maxBottom + baseGapY + notePad) };
}

/**
 * 检测智能体提交的一组未锁定画框是否存在病态坐标（如严重重叠、删帧后孤悬两万像素外的离群空洞、超宽单行溢出），
 * 命中时后端可自动按纸张结构化布局重排，确保即使智能体算不出有效坐标也能整齐呈现；人类手工锁定（manualPos）的画板永不触发。
 */
export function hasPathologicalAgentCoordinates(
  frames: readonly DesignBoardFrame[],
  mode: DesignBoardLayoutMode = 'grid',
): boolean {
  if (frames.length <= 1) return false;
  if (frames.some(f => f.manualPos)) return false;

  // 1. 严重二维重叠检测（面积重叠超过较小画框 20%）
  for (let i = 0; i < frames.length; i += 1) {
    const a = frames[i]!;
    for (let j = i + 1; j < frames.length; j += 1) {
      const b = frames[j]!;
      const ix = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
      const iy = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
      if (ix > 24 && iy > 24) {
        const minArea = Math.max(1, Math.min(a.width * a.height, b.width * b.height));
        if ((ix * iy) / minArea > 0.2) return true;
      }
    }
  }

  // 2. 孤岛离群检测（任一画框距所有其他画框的边缘最近距离超过 3600px，或顶行前部空出 >5000px 大黑洞）
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  for (let i = 0; i < frames.length; i += 1) {
    const a = frames[i]!;
    minX = Math.min(minX, a.x);
    minY = Math.min(minY, a.y);
    maxX = Math.max(maxX, a.x + a.width);
    let nearestGap = Infinity;
    for (let j = 0; j < frames.length; j += 1) {
      if (i === j) continue;
      const b = frames[j]!;
      const dx = Math.max(0, a.x - (b.x + b.width), b.x - (a.x + a.width));
      const dy = Math.max(0, a.y - (b.y + b.height), b.y - (a.y + a.height));
      nearestGap = Math.min(nearestGap, Math.hypot(dx, dy));
    }
    if (nearestGap > 3600) return true;
  }

  // 顶行左上角空洞检测（例如前排画框被删光，仅剩 x > 5000 的孤立顶行画框，其余画框全在 y > 2000）
  const topBandFrames = frames.filter(f => f.y <= minY + 320);
  if (topBandFrames.length > 0 && Math.min(...topBandFrames.map(f => f.x)) - minX > 4800) {
    return true;
  }

  // 非单行模式下超过 6 张画框却横向拉成超过 13500px 的超长单条
  if (mode !== 'row' && frames.length > 6 && maxX - minX > 13500) {
    return true;
  }

  return false;
}

export type OffscreenCompassDirection =
  | '左上方'
  | '上方'
  | '右上方'
  | '左侧'
  | '右侧'
  | '左下方'
  | '下方'
  | '右下方';

export interface BoardCameraVisibilityReport {
  visibleFrameCount: number;
  hasVisibleFrame: boolean;
  compassDirection: OffscreenCompassDirection;
}

function computeBoardVisibilitySafeBox(stageW: number, stageH: number) {
  const safeLeft = Math.min(24, stageW * 0.05);
  const safeTop = Math.min(16, stageH * 0.04);
  const safeRight = Math.max(safeLeft + 40, stageW - Math.min(24, stageW * 0.05));
  const safeBottom = Math.max(safeTop + 40, stageH - Math.min(72, stageH * 0.45));
  return {
    safeLeft,
    safeTop,
    safeRight,
    safeBottom,
    safeW: Math.max(1, safeRight - safeLeft),
    safeH: Math.max(1, safeBottom - safeTop),
  };
}

function computeBoardItemRequiredOverlap(
  sw: number,
  sh: number,
  safeW: number,
  safeH: number,
): { minReqW: number; minReqH: number } {
  const minReqW = Math.min(64, sw, safeW, Math.max(Math.min(14, sw), sw * 0.3));
  const minReqH = Math.min(64, sh, safeH, Math.max(Math.min(14, sh), sh * 0.3));
  return { minReqW, minReqH };
}

/**
 * 评估指定相机镜头在当前视口下能看到多少张画框（或可见便签）；当 0 项可见时给出内容所在的八方位指引。
 * 用于：1) 刷新恢复 localStorage 镜头时校验是否整屏落空；2) 画布实时越界「回到全部画面」方位胶囊。
 */
export function evaluateBoardCameraVisibility(
  cam: { x: number; y: number; zoom: number },
  stageW: number,
  stageH: number,
  frames: readonly Pick<DesignBoardFrame, 'x' | 'y' | 'width' | 'height'>[],
  notes?: readonly Pick<DesignBoardNote, 'x' | 'y' | 'width' | 'height'>[],
): BoardCameraVisibilityReport {
  const targets: ReadonlyArray<{ x: number; y: number; width: number; height: number }> = [
    ...frames,
    ...(notes ?? []),
  ];
  if (!targets.length || stageW <= 0 || stageH <= 0 || !(cam.zoom > 0)) {
    return { visibleFrameCount: targets.length, hasVisibleFrame: true, compassDirection: '右下方' };
  }
  const { safeLeft, safeTop, safeRight, safeBottom, safeW, safeH } =
    computeBoardVisibilitySafeBox(stageW, stageH);
  let visibleFrameCount = 0;
  let sumCx = 0;
  let sumCy = 0;
  for (const item of targets) {
    const sx0 = cam.x + item.x * cam.zoom;
    const sy0 = cam.y + item.y * cam.zoom;
    const sx1 = cam.x + (item.x + item.width) * cam.zoom;
    const sy1 = cam.y + (item.y + item.height) * cam.zoom;
    const { minReqW, minReqH } = computeBoardItemRequiredOverlap(
      Math.max(0, sx1 - sx0),
      Math.max(0, sy1 - sy0),
      safeW,
      safeH,
    );
    const ix = Math.min(safeRight, sx1) - Math.max(safeLeft, sx0);
    const iy = Math.min(safeBottom, sy1) - Math.max(safeTop, sy0);
    if (ix + 0.5 >= minReqW && iy + 0.5 >= minReqH) {
      visibleFrameCount += 1;
    }
    sumCx += (sx0 + sx1) / 2;
    sumCy += (sy0 + sy1) / 2;
  }
  const avgSx = sumCx / targets.length - stageW / 2;
  const avgSy = sumCy / targets.length - stageH / 2;
  const absX = Math.abs(avgSx);
  const absY = Math.abs(avgSy);
  let compassDirection: OffscreenCompassDirection = '右下方';
  if (absX > absY * 1.85) {
    compassDirection = avgSx < 0 ? '左侧' : '右侧';
  } else if (absY > absX * 1.85) {
    compassDirection = avgSy < 0 ? '上方' : '下方';
  } else if (avgSx < 0 && avgSy < 0) {
    compassDirection = '左上方';
  } else if (avgSx >= 0 && avgSy < 0) {
    compassDirection = '右上方';
  } else if (avgSx < 0 && avgSy >= 0) {
    compassDirection = '左下方';
  } else {
    compassDirection = '右下方';
  }
  return {
    visibleFrameCount,
    hasVisibleFrame: visibleFrameCount > 0,
    compassDirection,
  };
}

/**
 * 借鉴 Figma / tldraw 的画布平移软边界约束：
 * 与 evaluateBoardCameraVisibility 共用完全一致的安全可视区与最小交叠判据，向全部可见画框与便签的
 * 有效相机矩形集合做最近欧氏投影：任何已可见的概览/边缘镜头 0 偏移放行，越界镜头精确锚定在最近内容边缘。
 */
export function clampBoardCameraToContent(
  cam: { x: number; y: number; zoom: number },
  stageW: number,
  stageH: number,
  frames: readonly Pick<DesignBoardFrame, 'x' | 'y' | 'width' | 'height'>[],
  notes?: readonly Pick<DesignBoardNote, 'x' | 'y' | 'width' | 'height'>[],
): { x: number; y: number } {
  const targets: ReadonlyArray<{ x: number; y: number; width: number; height: number }> = [
    ...frames,
    ...(notes ?? []),
  ];
  if (!targets.length || stageW < 120 || stageH < 120 || !(cam.zoom > 0)) {
    return { x: cam.x, y: cam.y };
  }
  const { safeLeft, safeTop, safeRight, safeBottom, safeW, safeH } =
    computeBoardVisibilitySafeBox(stageW, stageH);

  let bestX = cam.x;
  let bestY = cam.y;
  let bestDist2 = Infinity;

  for (const item of targets) {
    const sw = Math.max(0, item.width * cam.zoom);
    const sh = Math.max(0, item.height * cam.zoom);
    const { minReqW, minReqH } = computeBoardItemRequiredOverlap(sw, sh, safeW, safeH);
    const minCamX = safeLeft + minReqW - (item.x + item.width) * cam.zoom;
    const maxCamX = safeRight - minReqW - item.x * cam.zoom;
    const minCamY = safeTop + minReqH - (item.y + item.height) * cam.zoom;
    const maxCamY = safeBottom - minReqH - item.y * cam.zoom;

    const cx =
      minCamX <= maxCamX
        ? Math.min(maxCamX, Math.max(minCamX, cam.x))
        : (minCamX + maxCamX) / 2;
    const cy =
      minCamY <= maxCamY
        ? Math.min(maxCamY, Math.max(minCamY, cam.y))
        : (minCamY + maxCamY) / 2;

    const dx = cam.x - cx;
    const dy = cam.y - cy;
    const dist2 = dx * dx + dy * dy;
    if (dist2 === 0) {
      return { x: cam.x, y: cam.y };
    }
    if (dist2 < bestDist2) {
      bestDist2 = dist2;
      bestX = cx;
      bestY = cy;
    }
  }

  return { x: bestX, y: bestY };
}

const SAFE_PREVIEW_COLOR = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}(?:[\s,]+\d{1,3}){2}(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\)|hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?(?:[\s,]+\d{1,3}(?:\.\d+)?%){2}(?:\s*[,/]\s*(?:0|1|0?\.\d+|\d{1,3}%))?\s*\))$/i;
const BARE_HSL_TRIPLE = /^(\d{1,3}(?:\.\d+)?)\s+(\d{1,3}(?:\.\d+)?%)\s+(\d{1,3}(?:\.\d+)?%)$/;

function extractCssVarMap(headSlice: string): Map<string, string> {
  const vars = new Map<string, string>();
  const re = /(--[a-zA-Z0-9_-]+)\s*:\s*([^;}\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(headSlice)) !== null) {
    const key = m[1].toLowerCase();
    if (!vars.has(key)) {
      vars.set(key, m[2].trim().replace(/!important/gi, '').trim());
    }
  }
  return vars;
}

function resolveCssColorExpr(raw: string | undefined, vars: Map<string, string>, depth = 0): string | undefined {
  if (!raw || depth > 4) return undefined;
  let expr = raw.trim().replace(/!important/gi, '').trim();
  if (!expr) return undefined;

  // 解开 hsl(var(--surface-base)) / hsl(var(--surface-base) / 0.9) 写法
  const hslVarMatch = expr.match(/^hsla?\(\s*var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)(?:\s*[,/]\s*([^)]+))?\s*\)$/i);
  if (hslVarMatch) {
    const target = vars.get(hslVarMatch[1].toLowerCase()) ?? hslVarMatch[2]?.trim();
    if (target) {
      const triple = target.match(BARE_HSL_TRIPLE);
      if (triple) {
        const alpha = hslVarMatch[3]?.trim();
        expr = alpha ? `hsl(${triple[1]} ${triple[2]} ${triple[3]} / ${alpha})` : `hsl(${triple[1]} ${triple[2]} ${triple[3]})`;
      } else {
        return resolveCssColorExpr(target, vars, depth + 1);
      }
    }
  }

  // 解开直接 var(--bg-page, #faf9f5) 写法
  const directVarMatch = expr.match(/^var\(\s*(--[a-zA-Z0-9_-]+)(?:\s*,\s*([^)]+))?\s*\)$/i);
  if (directVarMatch) {
    const target = vars.get(directVarMatch[1].toLowerCase()) ?? directVarMatch[2]?.trim();
    return resolveCssColorExpr(target, vars, depth + 1);
  }

  // 裸 HSL 三元组（如 --surface-base: 30 28% 96%）自动包成合法 hsl(...)
  const bareTriple = expr.match(BARE_HSL_TRIPLE);
  if (bareTriple) {
    expr = `hsl(${bareTriple[1]} ${bareTriple[2]} ${bareTriple[3]})`;
  }

  return SAFE_PREVIEW_COLOR.test(expr) ? expr : undefined;
}

function isPreviewColorDark(color: string | undefined): boolean | undefined {
  if (!color) return undefined;
  const trimmed = color.trim();
  const hex = trimmed.match(/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/);
  if (hex) {
    const h = hex[1].length === 3 ? hex[1].split('').map(c => c + c).join('') : hex[1];
    const r = parseInt(h.slice(0, 2), 16);
    const g = parseInt(h.slice(2, 4), 16);
    const b = parseInt(h.slice(4, 6), 16);
    const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return lum < 0.36;
  }
  const rgb = trimmed.match(/^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})/i);
  if (rgb) {
    const lum = (0.299 * Number(rgb[1]) + 0.587 * Number(rgb[2]) + 0.114 * Number(rgb[3])) / 255;
    return lum < 0.36;
  }
  const hsl = trimmed.match(/^hsla?\(\s*\d{1,3}(?:\.\d+)?(?:deg)?[\s,]+\d{1,3}(?:\.\d+)?%[\s,]+(\d{1,3}(?:\.\d+)?)%/i);
  if (hsl) {
    return Number(hsl[1]) < 38;
  }
  return undefined;
}

/**
 * 从画框 HTML 源码或内置模板中提取轻量真实视觉摘要（主背景、表面色、强调色、布局结构与真实标题词），
 * 供设计库外层缩略图、全部稿件卡片与演示小地图在加载前或省略正文时依然呈现每张画框真实的配色与轮廓（永不输出空白 undefined 色值）。
 */
export function extractBoardFramePreviewMeta(
  frame: Pick<DesignBoardFrame, 'code' | 'title' | 'file' | 'width' | 'height' | 'template' | 'html' | 'previewMeta'>,
): DesignBoardFramePreviewMeta {
  const withDefaultColors = (meta: DesignBoardFramePreviewMeta): DesignBoardFramePreviewMeta => {
    const dark = Boolean(meta.dark);
    return {
      ...meta,
      dark,
      bg: meta.bg || (dark ? '#14161c' : '#f5f2ec'),
      surface: meta.surface || (dark ? '#1e212b' : '#ffffff'),
      accent: meta.accent || (dark ? '#fb923c' : '#e05d26'),
      ink: meta.ink || (dark ? '#f4f4f5' : '#292524'),
    };
  };
  if (frame.previewMeta && !frame.html) return withDefaultColors(frame.previewMeta);
  const html = frame.html ?? '';
  if (!html) {
    const tpl = frame.template ?? '';
    const isMob = tpl.startsWith('mob-') || frame.width <= 460;
    const isGw = tpl.startsWith('gw-');
    const dark = (isMob || isGw) ? frame.code.toLowerCase() !== '1d' : false;
    return withDefaultColors({
      dark,
      bg: dark ? '#14161c' : '#f5f2ec',
      surface: dark ? '#1e212b' : '#ffffff',
      accent: isGw ? '#7c3aed' : isMob ? '#d97757' : '#e05d26',
      ink: dark ? '#f4f4f5' : '#1c1917',
      archetype: isMob ? 'mobile-cards' : tpl === 'gw-split' ? 'split-drawer' : tpl === 'cds-lanes' ? 'kpi-dashboard' : 'sidebar-table',
      headings: [frame.title.slice(0, 18)],
    });
  }
  const headSlice = html.slice(0, 24_000);
  const cssVars = extractCssVarMap(headSlice);
  const bgVar =
    headSlice.match(/--(?:surface-base|bg-page|bg-canvas|bg-base|bg-root|page-bg|surface-0|bg)\s*:\s*([^;}\n]+)/i)?.[1] ??
    headSlice.match(/body\s*\{[^}]*?\bbackground(?:-color)?\s*:\s*([^;}\n]+)/i)?.[1] ??
    headSlice.match(/<(?:body|html)\b[^>]*?\bstyle=['"][^'"]*?\bbackground(?:-color)?\s*:\s*([^;'"\n]+)/i)?.[1] ??
    headSlice.match(/<(?:body|html)\b[^>]*?\bclass=['"][^'"]*?\bbg-\[(#[0-9a-fA-F]{3,8})\]/i)?.[1];
  const surfaceVar =
    headSlice.match(/--(?:surface-raised|bg-card|bg-surface|card-bg|surface-1|panel-bg|card)\s*:\s*([^;}\n]+)/i)?.[1];
  const accentVar =
    headSlice.match(/--(?:primary|accent|brand|cta|color-primary|theme-accent)\s*:\s*([^;}\n]+)/i)?.[1] ??
    headSlice.match(/\.(?:btn-primary|primary|cta)[^{]*\{[^}]*?\bbackground(?:-color)?\s*:\s*([^;}\n]+)/i)?.[1];
  const inkVar =
    headSlice.match(/--(?:foreground|text-primary|ink|fg|text-main)\s*:\s*([^;}\n]+)/i)?.[1] ??
    headSlice.match(/body\s*\{[^}]*?(?:^|[;\s])color\s*:\s*([^;}\n]+)/i)?.[1] ??
    headSlice.match(/<(?:body|html)\b[^>]*?\bstyle=['"][^'"]*?(?:^|[;\s'"])color\s*:\s*([^;'"\n]+)/i)?.[1];

  const bg = resolveCssColorExpr(bgVar, cssVars);
  const surface = resolveCssColorExpr(surfaceVar, cssVars);
  const accent = resolveCssColorExpr(accentVar, cssVars);
  const ink = resolveCssColorExpr(inkVar, cssVars);
  const explicitDark =
    /<html[^>]*data-theme=['"]dark['"]/i.test(headSlice.slice(0, 1200)) ||
    /class=['"][^'"]*\b(?:dark|bg-(?:slate|zinc|neutral|stone|gray)-(?:900|950)|bg-black)\b/i.test(headSlice.slice(0, 1500));
  const dark = explicitDark || (isPreviewColorDark(bg) ?? (/dark/i.test(frame.file) || /深色|暗色|夜间/.test(frame.title)));

  let archetype: DesignBoardFrameArchetype = 'editorial';
  if (frame.width <= 460) {
    archetype = 'mobile-cards';
  } else if (/<table[\s>]/i.test(headSlice) && /<(?:aside|nav)[\s>]/i.test(headSlice)) {
    archetype = 'sidebar-table';
  } else if (/(?:drawer|inspector|detail-pane|split)/i.test(headSlice) && /<aside[\s>]/i.test(headSlice)) {
    archetype = 'split-drawer';
  } else if (/(?:kpi|metric|chart|stat-card)/i.test(headSlice) || (headSlice.match(/<svg[\s>]/gi)?.length ?? 0) >= 3) {
    archetype = 'kpi-dashboard';
  } else if (/<form[\s>]/i.test(headSlice) || (headSlice.match(/<(?:input|select|textarea)[\s>]/gi)?.length ?? 0) >= 3) {
    archetype = 'form-flow';
  } else if (/<(?:aside|nav)[\s>]/i.test(headSlice)) {
    archetype = 'sidebar-table';
  }

  const headings: string[] = [];
  const tagRe = /<(?:h1|h2|h3)\b[^>]*>([\s\S]*?)<\/(?:h1|h2|h3)>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(headSlice)) !== null && headings.length < 3) {
    const plain = match[1]
      .replace(/<[^>]+>/g, ' ')
      .replace(/&[a-zA-Z0-9#]+;/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (plain.length >= 2 && !headings.includes(plain.slice(0, 18))) {
      headings.push(plain.slice(0, 18));
    }
  }
  if (!headings.length && frame.title.trim()) {
    headings.push(frame.title.trim().slice(0, 18));
  }

  return withDefaultColors({
    dark,
    ...(bg ? { bg } : {}),
    ...(surface ? { surface } : {}),
    ...(accent ? { accent } : {}),
    ...(ink ? { ink } : {}),
    archetype,
    ...(headings.length ? { headings } : {}),
  });
}

export function alignNotesToFrames(
  frames: readonly DesignBoardFrame[],
  notes: readonly DesignBoardNote[] | undefined,
): DesignBoardNote[] | undefined {
  if (!notes?.length) return notes ? [...notes] : undefined;
  const frameById = new Map(frames.map(f => [f.id, f]));
  return notes.map(note => {
    const target = note.linkedFrameId ? frameById.get(note.linkedFrameId) : undefined;
    if (!target) return { ...note };
    const minReadableH = target.width >= 860 ? 156 : 186;
    const effectiveH = Math.max(minReadableH, note.height || minReadableH);
    return {
      ...note,
      x: target.x,
      y: target.y - effectiveH - 22,
      width: target.width,
      height: effectiveH,
    };
  });
}

export function buildBoardReadmeMarkdown(board: DesignBoardEntry): string {
  const winner = board.frames.find(f => f.id === board.winnerFrameId);
  const lines = [
    `# ${board.id} · ${board.title}`,
    '',
    `- 项目：\`${board.projectId}\``,
    `- 更新时间：\`${board.updatedAt}\``,
    `- 画面数量：${board.frames.length} 张独立 HTML`,
    ...(winner ? [`- 已拍板胜出方案：**${winner.code} · ${winner.title}** (\`frames/${winner.file}\`)`] : []),
    ...(board.promotedDesignKey ? [`- 关联正式待出稿需求：\`${board.promotedDesignKey}\``] : []),
    '',
    '## 目录清单',
    '',
    '- `board.canvas` — 符合 JSON Canvas 1.0 国际标准的二维空间坐标、方案说明便签与流程箭头连线',
    '- `tokens.json` — 符合 W3C DTCG 2025.10 规范的设计令牌文件',
    '- `frames/*.html` — 每张画框独立自包含的标准 HTML5 源码',
    '',
    '## 画框与评审摘要',
    '',
  ];
  for (const frame of board.frames) {
    const tag = board.winnerFrameId === frame.id ? ' [已拍板]' : '';
    const votes = frame.votes?.length ? ` · 赞同 ${frame.votes.length}` : '';
    lines.push(`- **${frame.code} · ${frame.title}**${tag} (\`frames/${frame.file}\`, ${frame.width}×${frame.height}${votes})`);
    for (const c of frame.comments ?? []) {
      lines.push(`  - 评 (${c.label})：${c.body}`);
    }
  }
  if (board.notes?.length) {
    lines.push('', '## 方案说明便签', '');
    for (const note of board.notes) {
      lines.push(formatBoardNoteMarkdown(note), '');
    }
  }
  lines.push(
    '',
    '## 智能体拉取指令',
    '',
    '```bash',
    `cdscli design board pull ${board.id}${winner ? ` --frame ${winner.code}` : ''}`,
    '```',
    '',
  );
  return lines.join('\n');
}

const SHARED_CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function computeCrc32Bytes(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) {
    crc = SHARED_CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU16LE(buf: Uint8Array, offset: number, val: number) {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
}

function writeU32LE(buf: Uint8Array, offset: number, val: number) {
  buf[offset] = val & 0xff;
  buf[offset + 1] = (val >>> 8) & 0xff;
  buf[offset + 2] = (val >>> 16) & 0xff;
  buf[offset + 3] = (val >>> 24) & 0xff;
}

function readU16LE(buf: Uint8Array, offset: number): number {
  return buf[offset] | (buf[offset + 1] << 8);
}

function readU32LE(buf: Uint8Array, offset: number): number {
  return (
    (buf[offset] |
      (buf[offset + 1] << 8) |
      (buf[offset + 2] << 16) |
      (buf[offset + 3] << 24)) >>>
    0
  );
}

/**
 * 构建跨端（浏览器 + Node 均零外部依赖）的标准 PKZIP 源码包：
 * 包含 board.canvas、tokens.json、README.md 以及 frames/<file>.html
 */
export function buildBoardZipBytes(board: DesignBoardEntry): Uint8Array {
  const enc = new TextEncoder();
  const usedFiles = new Set<string>();
  const normalizedFrames = board.frames.map((frame, idx) => {
    const clean = frame.file.replace(/^.*[/\\]/, '').replace(/[^a-zA-Z0-9._-]/g, '-') || `frame-${idx + 1}.html`;
    let uniqueFile = clean;
    if (usedFiles.has(`frames/${uniqueFile}`)) {
      let suffix = idx + 1;
      while (usedFiles.has(`frames/${suffix}-${clean}`)) {
        suffix += 1;
      }
      uniqueFile = `${suffix}-${clean}`;
    }
    usedFiles.add(`frames/${uniqueFile}`);
    return uniqueFile === frame.file ? frame : { ...frame, file: uniqueFile };
  });
  const normalizedBoard: DesignBoardEntry = { ...board, frames: normalizedFrames };
  const files: Array<{ name: string; bytes: Uint8Array }> = [
    {
      name: 'board.canvas',
      bytes: enc.encode(JSON.stringify(toJsonCanvasDocument(normalizedBoard), null, 2) + '\n'),
    },
    {
      name: 'tokens.json',
      bytes: enc.encode(JSON.stringify(buildW3cDesignTokensJson(normalizedBoard), null, 2) + '\n'),
    },
    {
      name: 'README.md',
      bytes: enc.encode(buildBoardReadmeMarkdown(normalizedBoard)),
    },
    ...normalizedFrames.map(frame => ({
      name: `frames/${frame.file}`,
      bytes: enc.encode(resolveBoardFrameSrcDoc(frame)),
    })),
  ];

  const localChunks: Uint8Array[] = [];
  const centralChunks: Uint8Array[] = [];
  let offset = 0;

  for (const entry of files) {
    const nameBytes = enc.encode(entry.name);
    const data = entry.bytes;
    const crc = computeCrc32Bytes(data);

    const local = new Uint8Array(30 + nameBytes.length + data.length);
    writeU32LE(local, 0, 0x04034b50);
    writeU16LE(local, 4, 20);
    writeU16LE(local, 6, 0x0800);
    writeU16LE(local, 8, 0); // Store (method 0)
    writeU16LE(local, 10, 0);
    writeU16LE(local, 12, (46 << 9) | (12 << 5) | 15);
    writeU32LE(local, 14, crc);
    writeU32LE(local, 18, data.length);
    writeU32LE(local, 22, data.length);
    writeU16LE(local, 26, nameBytes.length);
    writeU16LE(local, 28, 0);
    local.set(nameBytes, 30);
    local.set(data, 30 + nameBytes.length);
    localChunks.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    writeU32LE(central, 0, 0x02014b50);
    writeU16LE(central, 4, 20);
    writeU16LE(central, 6, 20);
    writeU16LE(central, 8, 0x0800);
    writeU16LE(central, 10, 0);
    writeU16LE(central, 12, 0);
    writeU16LE(central, 14, (46 << 9) | (12 << 5) | 15);
    writeU32LE(central, 16, crc);
    writeU32LE(central, 20, data.length);
    writeU32LE(central, 24, data.length);
    writeU16LE(central, 28, nameBytes.length);
    writeU16LE(central, 30, 0);
    writeU16LE(central, 32, 0);
    writeU16LE(central, 34, 0);
    writeU16LE(central, 36, 0);
    writeU32LE(central, 38, 0);
    writeU32LE(central, 42, offset);
    central.set(nameBytes, 46);
    centralChunks.push(central);

    offset += local.length;
  }

  const centralSize = centralChunks.reduce((acc, c) => acc + c.length, 0);
  const end = new Uint8Array(22);
  writeU32LE(end, 0, 0x06054b50);
  writeU16LE(end, 4, 0);
  writeU16LE(end, 6, 0);
  writeU16LE(end, 8, files.length);
  writeU16LE(end, 10, files.length);
  writeU32LE(end, 12, centralSize);
  writeU32LE(end, 16, offset);
  writeU16LE(end, 20, 0);

  const out = new Uint8Array(offset + centralSize + end.length);
  let pos = 0;
  for (const c of localChunks) {
    out.set(c, pos);
    pos += c.length;
  }
  for (const c of centralChunks) {
    out.set(c, pos);
    pos += c.length;
  }
  out.set(end, pos);
  return out;
}

const MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 8 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 120;

async function inflateRawBytes(compressed: Uint8Array, maxOutputBytes = MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES): Promise<Uint8Array> {
  if (typeof DecompressionStream !== 'undefined') {
    const ds = new DecompressionStream('deflate-raw');
    const reader = ds.readable.getReader();
    const writer = ds.writable.getWriter();
    const writePromise = (async () => {
      try {
        await writer.write(compressed as unknown as BufferSource);
        await writer.close();
      } catch {
        // Reader cancellation on oversized stream rejects pending writer; readTask surfaces the cap error
      }
    })();
    const readTask = (async () => {
      const chunks: Uint8Array[] = [];
      let total = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxOutputBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`ZIP_UNCOMPRESSED_TOO_LARGE:${total}`);
        }
        chunks.push(value);
      }
      const merged = new Uint8Array(total);
      let pos = 0;
      for (const chunk of chunks) {
        merged.set(chunk, pos);
        pos += chunk.byteLength;
      }
      return merged;
    })();
    const [output] = await Promise.all([readTask, writePromise]);
    return output;
  }
  throw new Error('当前运行环境不支持 deflate-raw 解压');
}

/**
 * 合并多份 `.dc.html` / `.html` / 草稿 `.zip` 解析包：
 * 按包建立局部节点 ID 与 code 唯一映射，并同步重映射每个包内部便签的 `linkedFrameId`、连线的 `fromNode/toNode` 与 `winnerFrameId`，
 * 杜绝跨草稿相同画框 ID（如 `frame-1-index`）导致的便签错绑与连线串位。
 */
export function mergeParsedPortableBoards(
  bundles: readonly ParsedPortableBoard[],
): {
  title: string;
  frames: DesignBoardFrame[];
  notes: DesignBoardNote[];
  edges: DesignBoardEdge[];
  winnerFrameId?: string;
} {
  const reservedNodeIds = new Set<string>();
  const reservedEdgeIds = new Set<string>();
  const reservedCodeTokens = new Set<string>();
  for (const bundle of bundles) {
    for (const frame of bundle.frames) {
      if (frame.id?.trim()) reservedNodeIds.add(frame.id.trim());
      if (frame.code?.trim()) reservedCodeTokens.add(frame.code.trim().toLowerCase());
      const fileStem = frame.file
        ?.replace(/^.*[/\\]/, '')
        .replace(/\.(?:dc\.)?html?$/i, '')
        .trim()
        .toLowerCase();
      if (fileStem) reservedCodeTokens.add(fileStem);
    }
    for (const note of bundle.notes ?? []) {
      if (note.id?.trim()) reservedNodeIds.add(note.id.trim());
    }
    for (const edge of bundle.edges ?? []) {
      if (edge.id?.trim()) reservedEdgeIds.add(edge.id.trim());
    }
  }

  const usedNodeIds = new Set<string>();
  const usedEdgeIds = new Set<string>();
  const usedCodes = new Set<string>();
  const frames: DesignBoardFrame[] = [];
  const notes: DesignBoardNote[] = [];
  const edges: DesignBoardEdge[] = [];
  let title = '';
  let winnerFrameId: string | undefined;

  const allocUniqueId = (preferred: string | undefined, prefix: string, bundleIdx: number): string => {
    const trimmed = (preferred ?? '').trim();
    if (trimmed && !usedNodeIds.has(trimmed)) {
      usedNodeIds.add(trimmed);
      return trimmed;
    }
    const base = trimmed || `${prefix}-${bundleIdx + 1}`;
    let candidate = `${base}-b${bundleIdx + 1}`;
    let seq = 2;
    while (usedNodeIds.has(candidate) || reservedNodeIds.has(candidate)) {
      candidate = `${base}-b${bundleIdx + 1}-${seq}`;
      seq += 1;
    }
    usedNodeIds.add(candidate);
    return candidate;
  };

  const allocUniqueCode = (preferred: string | undefined, totalIndex: number): string => {
    const trimmed = (preferred ?? '').trim();
    if (trimmed && !usedCodes.has(trimmed.toLowerCase())) {
      usedCodes.add(trimmed.toLowerCase());
      return trimmed;
    }
    const base = trimmed || `1${String.fromCharCode(97 + (totalIndex % 26))}`;
    for (let i = 0; i < 260; i += 1) {
      const group = Math.floor(i / 26) + 1;
      const candidate = `${group}${String.fromCharCode(97 + (i % 26))}`;
      const lower = candidate.toLowerCase();
      if (!usedCodes.has(lower) && !reservedCodeTokens.has(lower)) {
        usedCodes.add(lower);
        return candidate;
      }
    }
    let seq = 2;
    let fallback = `${base}-${seq}`;
    while (usedCodes.has(fallback.toLowerCase()) || reservedCodeTokens.has(fallback.toLowerCase())) {
      seq += 1;
      fallback = `${base}-${seq}`;
    }
    usedCodes.add(fallback.toLowerCase());
    return fallback;
  };

  bundles.forEach((bundle, bundleIdx) => {
    if (!title && bundle.title) title = bundle.title;
    const localNodeMap = new Map<string, string>();
    const localCodeMap = new Map<string, string>();

    for (const frame of bundle.frames) {
      const nextId = allocUniqueId(frame.id, 'frame', bundleIdx);
      const nextCode = allocUniqueCode(frame.code, frames.length);
      localNodeMap.set(frame.id, nextId);
      if (frame.code) localCodeMap.set(frame.code.toLowerCase(), nextId);
      frames.push({ ...frame, id: nextId, code: nextCode });
    }

    for (const note of bundle.notes ?? []) {
      const nextId = allocUniqueId(note.id, 'note', bundleIdx);
      localNodeMap.set(note.id, nextId);
    }

    for (const note of bundle.notes ?? []) {
      const nextId = localNodeMap.get(note.id)!;
      const rawTarget = note.linkedFrameId;
      const mappedTarget = rawTarget
        ? localNodeMap.get(rawTarget) ?? localCodeMap.get(rawTarget.toLowerCase()) ?? rawTarget
        : undefined;
      notes.push({
        ...note,
        id: nextId,
        ...(mappedTarget ? { linkedFrameId: mappedTarget } : {}),
      });
    }

    for (let eIdx = 0; eIdx < (bundle.edges ?? []).length; eIdx += 1) {
      const edge = bundle.edges![eIdx]!;
      const trimmedEdgeId = (edge.id ?? '').trim();
      let nextEdgeId: string;
      if (trimmedEdgeId && !usedEdgeIds.has(trimmedEdgeId)) {
        nextEdgeId = trimmedEdgeId;
      } else {
        const baseEdgeId = trimmedEdgeId || `edge-${bundleIdx + 1}-${eIdx + 1}`;
        nextEdgeId = `${baseEdgeId}-b${bundleIdx + 1}`;
        let seq = 2;
        while (usedEdgeIds.has(nextEdgeId) || reservedEdgeIds.has(nextEdgeId)) {
          nextEdgeId = `${baseEdgeId}-b${bundleIdx + 1}-${seq}`;
          seq += 1;
        }
      }
      usedEdgeIds.add(nextEdgeId);
      const fromNode =
        localNodeMap.get(edge.fromNode) ?? localCodeMap.get(edge.fromNode.toLowerCase()) ?? edge.fromNode;
      const toNode =
        localNodeMap.get(edge.toNode) ?? localCodeMap.get(edge.toNode.toLowerCase()) ?? edge.toNode;
      edges.push({ ...edge, id: nextEdgeId, fromNode, toNode });
    }

    if (!winnerFrameId && bundle.winnerFrameId) {
      winnerFrameId =
        localNodeMap.get(bundle.winnerFrameId) ??
        localCodeMap.get(bundle.winnerFrameId.toLowerCase()) ??
        bundle.winnerFrameId;
    }
  });

  return {
    title,
    frames,
    notes,
    edges,
    ...(winnerFrameId ? { winnerFrameId } : {}),
  };
}

/**
 * 从 ZIP 中央目录精确检查归档是否包含根级或单层顶目录 `design.json` 正式稿件清单，
 * 不依赖条目写入先后顺序，也不会被较大 HTML 内容（> 64 KiB）或正文提及字样误判。
 */
export function zipContainsDesignManifest(zipBytes: Uint8Array): boolean {
  if (zipBytes.length < 22) return false;
  const dec = new TextDecoder('utf-8');
  let eocdOffset = -1;
  const minScan = Math.max(0, zipBytes.length - 65558);
  for (let i = zipBytes.length - 22; i >= minScan; i--) {
    if (readU32LE(zipBytes, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) return false;
  const entryCount = readU16LE(zipBytes, eocdOffset + 10);
  let cdPos = readU32LE(zipBytes, eocdOffset + 16);
  for (let idx = 0; idx < entryCount && cdPos + 46 <= zipBytes.length; idx++) {
    if (readU32LE(zipBytes, cdPos) !== 0x02014b50) break;
    const nameLen = readU16LE(zipBytes, cdPos + 28);
    const extraLen = readU16LE(zipBytes, cdPos + 30);
    const commentLen = readU16LE(zipBytes, cdPos + 32);
    if (cdPos + 46 + nameLen > zipBytes.length) break;
    const rawName = dec
      .decode(zipBytes.subarray(cdPos + 46, cdPos + 46 + nameLen))
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    if (rawName === 'design.json' || /^[^/]+\/design\.json$/i.test(rawName)) {
      return true;
    }
    cdPos += 46 + nameLen + extraLen + commentLen;
  }
  return false;
}

/**
 * 解析拖入或上传的标准画板 .zip 包（支持 Store 与 Deflate 压缩条目），还原 board.canvas 与 frames/*.html
 */
export async function parseBoardZipBytes(
  zipBytes: Uint8Array,
  fallbackTitle = '导入 ZIP 画板',
  startIndex = 0,
): Promise<ParsedPortableBoard> {
  const dec = new TextDecoder('utf-8');
  let eocdOffset = -1;
  const minScan = Math.max(0, zipBytes.length - 65558);
  for (let i = zipBytes.length - 22; i >= minScan; i--) {
    if (readU32LE(zipBytes, i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) throw new Error('无效的 ZIP 归档文件');

  const entryCount = readU16LE(zipBytes, eocdOffset + 10);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new Error(`ZIP_TOO_MANY_ENTRIES:${entryCount}`);
  }
  let cdPos = readU32LE(zipBytes, eocdOffset + 16);
  const textEntries = new Map<string, string>();
  let totalUncompressedBytes = 0;

  for (let idx = 0; idx < entryCount && cdPos + 46 <= zipBytes.length; idx++) {
    if (readU32LE(zipBytes, cdPos) !== 0x02014b50) break;
    const method = readU16LE(zipBytes, cdPos + 10);
    const compSize = readU32LE(zipBytes, cdPos + 20);
    const uncompSizeHint = readU32LE(zipBytes, cdPos + 24);
    const nameLen = readU16LE(zipBytes, cdPos + 28);
    const extraLen = readU16LE(zipBytes, cdPos + 30);
    const commentLen = readU16LE(zipBytes, cdPos + 32);
    const localOffset = readU32LE(zipBytes, cdPos + 42);
    const rawName = dec
      .decode(zipBytes.subarray(cdPos + 46, cdPos + 46 + nameLen))
      .replace(/\\/g, '/')
      .replace(/^\/+/, '');
    cdPos += 46 + nameLen + extraLen + commentLen;

    if (!rawName || rawName.endsWith('/') || rawName.includes('..')) continue;
    if (!/\.(?:html?|canvas|json|md)$/i.test(rawName)) continue;
    if (localOffset + 30 > zipBytes.length) continue;
    if (readU32LE(zipBytes, localOffset) !== 0x04034b50) continue;

    const remainingTotal = MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES - totalUncompressedBytes;
    const entryBudget = Math.min(MAX_ZIP_ENTRY_UNCOMPRESSED_BYTES, remainingTotal);
    if (entryBudget <= 0 || uncompSizeHint > entryBudget) {
      throw new Error(`ZIP_UNCOMPRESSED_TOO_LARGE:${uncompSizeHint}`);
    }

    const lNameLen = readU16LE(zipBytes, localOffset + 26);
    const lExtraLen = readU16LE(zipBytes, localOffset + 28);
    const dataStart = localOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataEnd > zipBytes.length) continue;

    const rawSlice = zipBytes.subarray(dataStart, dataEnd);
    let plain: Uint8Array;
    if (method === 0) {
      if (rawSlice.byteLength > entryBudget) {
        throw new Error(`ZIP_UNCOMPRESSED_TOO_LARGE:${rawSlice.byteLength}`);
      }
      plain = rawSlice;
    } else if (method === 8) {
      plain = await inflateRawBytes(rawSlice, entryBudget);
    } else {
      continue;
    }
    totalUncompressedBytes += plain.byteLength;
    textEntries.set(rawName, dec.decode(plain));
  }

  let canvasDoc: Partial<JsonCanvasDocument> | undefined;
  for (const [name, body] of textEntries) {
    if (name.endsWith('.canvas') || /(?:^|\/)board\.canvas$/i.test(name)) {
      try {
        canvasDoc = JSON.parse(body) as Partial<JsonCanvasDocument>;
        break;
      } catch {
        /* ignore malformed canvas */
      }
    }
  }

  let readmeTitle: string | undefined;
  for (const [name, body] of textEntries) {
    if (/(?:^|\/)readme\.md$/i.test(name)) {
      const h1 = /^#\s+(?:BRD-[A-Z0-9-]+\s*·\s*)?(.+)$/m.exec(body);
      if (h1) {
        readmeTitle = h1[1].trim();
      }
      break;
    }
  }

  const htmlByPath = new Map<string, string>();
  for (const [name, body] of textEntries) {
    if (/\.html?$/i.test(name)) {
      htmlByPath.set(name, body);
      const base = name.replace(/^.*frames\//i, 'frames/');
      htmlByPath.set(base, body);
      htmlByPath.set(name.replace(/^.*\//, ''), body);
    }
  }

  if (canvasDoc && Array.isArray(canvasDoc.nodes)) {
    const fileNodes = canvasDoc.nodes.filter((n): n is JsonCanvasFileNode => n?.type === 'file');
    const clearedTemplateIds = new Set<string>();
    const seedFrames: DesignBoardFrame[] = fileNodes.map((n, i) => {
      const cleanBase = (n.file || `frame-${i + 1}.html`).replace(/^frames\//, '');
      const matchedHtml =
        htmlByPath.get(n.file) ?? htmlByPath.get(`frames/${cleanBase}`) ?? htmlByPath.get(cleanBase);
      const code = n.x_cds?.code || `1${String.fromCharCode(97 + ((startIndex + i) % 26))}`;
      const label = typeof n.label === 'string' ? n.label : code;
      const title = label.includes('·') ? label.split('·').slice(1).join('·').trim() : label;
      const frameId = n.id || `frame-${startIndex + i + 1}`;
      if (n.x_cds && typeof n.x_cds === 'object' && 'template' in n.x_cds && n.x_cds.template === null) {
        clearedTemplateIds.add(frameId);
      }
      return {
        id: frameId,
        code,
        title,
        file: cleanBase,
        x: Number.isFinite(n.x) ? Math.round(n.x) : 40 + i * 410,
        y: Number.isFinite(n.y) ? Math.round(n.y) : 204,
        width: Number.isFinite(n.width) ? Math.round(n.width) : 375,
        height: Number.isFinite(n.height) ? Math.round(n.height) : 660,
        ...(n.x_cds?.template ? { template: n.x_cds.template } : {}),
        ...(normalizeCompareGroup(n.x_cds?.compareGroup) ? { compareGroup: normalizeCompareGroup(n.x_cds?.compareGroup) } : {}),
        ...(normalizeCompareRole(n.x_cds?.compareRole) ? { compareRole: normalizeCompareRole(n.x_cds?.compareRole) } : {}),
        ...(normalizeCompareLabel(n.x_cds?.compareLabel) ? { compareLabel: normalizeCompareLabel(n.x_cds?.compareLabel) } : {}),
        ...(matchedHtml ? { html: matchedHtml } : {}),
      };
    });
    const applied = applyJsonCanvasDocument(
      {
        id: 'BRD-ZIP',
        projectId: 'import',
        title: readmeTitle || fallbackTitle,
        createdAt: '',
        updatedAt: '',
        author: { id: 'import', label: '导入' },
        defaultLayout: 'row',
        deviceHint: '',
        frames: seedFrames,
      },
      canvasDoc,
    );
    const framesWithClearFlag: ParsedPortableBoardFrame[] = applied.frames.map(f =>
      clearedTemplateIds.has(f.id) ? { ...f, templateCleared: true } : f,
    );
    return {
      ...canvasBoardSource(canvasDoc),
      title: readmeTitle || fallbackTitle,
      isDcHtml: true,
      frames: framesWithClearFlag,
      ...(applied.notes?.length ? { notes: applied.notes } : {}),
      ...(applied.edges?.length ? { edges: applied.edges } : {}),
      ...(applied.winnerFrameId ? { winnerFrameId: applied.winnerFrameId } : {}),
    };
  }

  const standaloneFrames: DesignBoardFrame[] = [];
  const sources: BoardSource[] = [];
  for (const [name, body] of textEntries) {
    if (!/\.html?$/i.test(name)) continue;
    const parsed = parsePortableDcHtml(body, name, startIndex + standaloneFrames.length);
    sources.push(parsed.isDcHtml ? parsed : {});
    standaloneFrames.push(...parsed.frames);
  }
  return {
    ...commonBoardSource(sources),
    title: readmeTitle || fallbackTitle,
    isDcHtml: standaloneFrames.length > 1,
    frames: standaloneFrames,
  };
}

/**
 * 构建用于服务端 Playwright 2x PNG 光栅化或多页 PDF 评审讲义导出的自包含 HTML 文档
 */
export function renderBoardReviewDocumentHtml(
  board: DesignBoardEntry,
  options: { format: 'png' | 'pdf'; background?: 'dots' | 'solid'; frameSelector?: string; coverMode?: boolean },
): { html: string; width: number; height: number } {
  if (options.format === 'png' && options.coverMode) {
    const coverW = 800;
    const coverH = 500;
    const target = pickBoardCoverTarget(board);
    if (target.kind === 'pair') {
      const beforeW = Math.max(200, Math.round(target.before.width || 1440));
      const beforeH = Math.max(200, Math.round(target.before.height || 900));
      const afterW = Math.max(200, Math.round(target.after.width || 1440));
      const afterH = Math.max(200, Math.round(target.after.height || 900));
      const fw = Math.max(beforeW, afterW);
      const fh = Math.max(
        Math.ceil(beforeH * (fw / beforeW)),
        Math.ceil(afterH * (fw / afterW)),
      );
      const isPhone = beforeW <= 480 && afterW <= 480;
      const boxScale = isPhone
        ? Math.min((coverH - 36) / fh, (coverW - 120) / fw)
        : coverW / fw;
      const scaledW = isPhone ? Math.max(1, Math.round(fw * boxScale)) : coverW;
      const scaledH = isPhone ? Math.max(1, Math.round(fh * boxScale)) : coverH;
      const beforeScale = scaledW / beforeW;
      const afterScale = scaledW / afterW;
      const beforeSrc = escapeHtmlAttr(resolveBoardFrameSrcDoc(target.before));
      const afterSrc = escapeHtmlAttr(resolveBoardFrameSrcDoc(target.after));
      const darkBackdrop = Boolean(extractBoardFramePreviewMeta(target.after).dark);
      const outerBg = darkBackdrop ? '#12151d' : '#ede9df';
      const frameBoxStyle = isPhone
        ? `position:relative;width:${scaledW}px;height:${scaledH}px;border-radius:18px;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,${darkBackdrop ? '0.52' : '0.16'}),0 0 0 1px rgba(${darkBackdrop ? '255,255,255,0.14' : '28,25,23,0.12'});`
        : `position:relative;width:${coverW}px;height:${coverH}px;overflow:hidden;`;
      const beforeIframeStyle = `position:absolute;top:0;left:0;width:${beforeW}px;height:${beforeH}px;border:0;transform:scale(${Number(beforeScale.toFixed(6))});transform-origin:0 0;background:${darkBackdrop ? '#12151d' : '#ffffff'};`;
      const afterIframeStyle = `position:absolute;top:0;left:0;width:${afterW}px;height:${afterH}px;border:0;transform:scale(${Number(afterScale.toFixed(6))});transform-origin:0 0;background:${darkBackdrop ? '#12151d' : '#ffffff'};`;
      return {
        width: coverW,
        height: coverH,
        html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><style>*{box-sizing:border-box}html,body{margin:0;width:${coverW}px;height:${coverH}px;overflow:hidden;background:${outerBg};display:flex;align-items:${isPhone ? 'center' : 'flex-start'};justify-content:center;}</style></head><body>
          <div style="${frameBoxStyle}">
            <div style="position:absolute;inset:0;clip-path:inset(0 50% 0 0);"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" scrolling="no" srcdoc="${beforeSrc}" style="${beforeIframeStyle}"></iframe></div>
            <div style="position:absolute;inset:0;clip-path:inset(0 0 0 50%);"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" scrolling="no" srcdoc="${afterSrc}" style="${afterIframeStyle}"></iframe></div>
            <div style="position:absolute;top:0;bottom:0;left:50%;width:2px;margin-left:-1px;background:#e05d26;box-shadow:0 0 0 1px rgba(255,255,255,0.72),0 2px 10px rgba(0,0,0,0.28);z-index:5;"></div>
          </div>
        </body></html>`,
      };
    }
    if (target.kind === 'single') {
      const f = target.frame;
      const fw = Math.max(200, Math.round(f.width || 1440));
      const fh = Math.max(200, Math.round(f.height || 900));
      const isPhone = fw <= 480;
      const scale = isPhone
        ? Math.min((coverH - 36) / fh, (coverW - 120) / fw)
        : coverW / fw;
      const scaledW = Math.max(1, Math.round(fw * scale));
      const scaledH = Math.max(1, Math.round(fh * scale));
      const src = escapeHtmlAttr(resolveBoardFrameSrcDoc(f));
      const darkBackdrop = Boolean(extractBoardFramePreviewMeta(f).dark);
      const outerBg = darkBackdrop ? '#12151d' : '#ede9df';
      const boxStyle = isPhone
        ? `position:relative;width:${scaledW}px;height:${scaledH}px;border-radius:18px;overflow:hidden;box-shadow:0 10px 28px rgba(0,0,0,${darkBackdrop ? '0.52' : '0.16'}),0 0 0 1px rgba(${darkBackdrop ? '255,255,255,0.14' : '28,25,23,0.12'});`
        : `position:relative;width:${coverW}px;height:${coverH}px;overflow:hidden;`;
      const iframeStyle = `position:absolute;top:0;left:0;width:${fw}px;height:${fh}px;border:0;transform:scale(${Number(scale.toFixed(6))});transform-origin:0 0;background:${darkBackdrop ? '#12151d' : '#ffffff'};`;
      return {
        width: coverW,
        height: coverH,
        html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><style>*{box-sizing:border-box}html,body{margin:0;width:${coverW}px;height:${coverH}px;overflow:hidden;background:${outerBg};display:flex;align-items:${isPhone ? 'center' : 'flex-start'};justify-content:center;}</style></head><body>
          <div style="${boxStyle}"><iframe sandbox="allow-scripts" referrerpolicy="no-referrer" scrolling="no" srcdoc="${src}" style="${iframeStyle}"></iframe></div>
        </body></html>`,
      };
    }
  }

  const selector = options.frameSelector?.trim().toLowerCase();
  const targetFrames = selector
    ? board.frames.filter(
        f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector || f.file.toLowerCase() === selector,
      )
    : board.frames;
  const frames = targetFrames.length ? targetFrames : board.frames;
  const notes = selector
    ? (board.notes ?? []).filter(n => n.linkedFrameId && frames.some(f => f.id === n.linkedFrameId))
    : board.notes ?? [];

  if (options.format === 'pdf') {
    const pages = frames
      .map((frame, index) => {
        const linked = notes.find(n => n.linkedFrameId === frame.id);
        const isWinner = board.winnerFrameId === frame.id;
        const srcDocAttr = escapeHtmlAttr(resolveBoardFrameSrcDoc(frame));
        const rawW = Math.max(1, Math.round(frame.width));
        const rawH = Math.max(1, Math.round(frame.height));
        const maxStageW = 940;
        const maxStageH = linked ? 410 : 510;
        const pdfZoom = Number(Math.min(1, maxStageW / rawW, maxStageH / rawH).toFixed(4));
        const scaledW = Math.max(1, Math.round(rawW * pdfZoom));
        const scaledH = Math.max(1, Math.round(rawH * pdfZoom));
        return `<section class="pdf-page">
          <header class="pdf-head">
            <div>
              <div class="eyebrow">${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)} · 第 ${index + 1}/${frames.length} 页</div>
              <h1>${escapeHtmlAttr(frame.code)} · ${escapeHtmlAttr(frame.title)} ${isWinner ? '<span class="win">已拍板胜出方案</span>' : ''}</h1>
            </div>
            <div class="meta">${rawW}×${rawH} · ${escapeHtmlAttr(frame.file)}${frame.votes?.length ? ` · 赞同 ${frame.votes.length}` : ''}</div>
          </header>
          ${
            linked
              ? `<div class="note-box">
                  <strong>${escapeHtmlAttr(linked.title)}</strong>
                  ${linked.definition ? `<div><b>定义：</b>${escapeHtmlAttr(linked.definition)}</div>` : ''}
                  ${linked.approach ? `<div><b>做法：</b>${escapeHtmlAttr(linked.approach)}</div>` : ''}
                  ${linked.tradeoff ? `<div><b>代价：</b>${escapeHtmlAttr(linked.tradeoff)}</div>` : ''}
                  ${linked.text ? `<div>${escapeHtmlAttr(linked.text)}</div>` : ''}
                </div>`
              : ''
          }
          <div class="frame-stage">
            <div style="width:${scaledW}px;height:${scaledH}px;position:relative;overflow:hidden;border-radius:14px;">
              <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${srcDocAttr}" style="width:${rawW}px;height:${rawH}px;border-radius:16px;border:1px solid rgba(15,23,42,0.18);background:#111319;display:block;transform:scale(${pdfZoom});transform-origin:0 0;"></iframe>
            </div>
          </div>
        </section>`;
      })
      .join('\n');

    return {
      width: 1200,
      height: 900,
      html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><link rel="icon" type="image/png" href="${cdsHoleImage}"/><title>${escapeHtmlAttr(board.id)} PDF 评审讲义</title>
      <style>
        @page{size:A4 landscape;margin:12mm}
        *{box-sizing:border-box}
        body{margin:0;background:#ffffff;color:#0f172a;font-family:Inter,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif}
        .pdf-page{page-break-after:always;break-after:page;page-break-inside:avoid;break-inside:avoid;padding:12px 16px;display:flex;flex-direction:column;gap:10px;height:184mm;max-height:184mm;overflow:hidden}
        .pdf-page:last-child{page-break-after:auto;break-after:auto}
        .pdf-head{flex:none;display:flex;justify-content:space-between;align-items:flex-end;gap:12px;border-bottom:1px solid #e2e8f0;padding-bottom:8px}
        .eyebrow{font-size:11.5px;color:#57534e;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
        h1{margin:3px 0 0;font-size:17px;line-height:1.25;max-height:44px;overflow:hidden}
        .win{display:inline-block;vertical-align:middle;padding:2px 8px;border-radius:6px;background:#f4f2ec;border:1px solid #d6d3cd;color:#1c1917;font-size:11px}
        .meta{flex:none;font-size:12px;color:#57534e;font-family:monospace;white-space:nowrap}
        .note-box{flex:none;padding:8px 12px;border-radius:10px;background:#faf9f5;border:1px solid #d6d3cd;font-size:11.5px;line-height:1.42;display:grid;gap:2px;max-height:88px;overflow:hidden}
        .frame-stage{flex:1;min-height:0;overflow:hidden;display:flex;align-items:center;justify-content:center;background:#efede7;border-radius:16px;padding:12px}
      </style></head><body>${pages}</body></html>`,
    };
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const f of frames) {
    minX = Math.min(minX, f.x);
    minY = Math.min(minY, f.y);
    maxX = Math.max(maxX, f.x + f.width);
    maxY = Math.max(maxY, f.y + f.height + 50);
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
    maxX = 800;
    maxY = 600;
  }
  const pad = 44;
  const headerH = 56;
  const naturalWidth = Math.max(520, Math.round(maxX - minX + pad * 2));
  const naturalHeight = Math.max(480, Math.round(maxY - minY + pad * 2 + headerH));
  const fitScale = Math.min(1, 3600 / naturalWidth, 2600 / naturalHeight);
  const width = Math.max(320, Math.round(naturalWidth * fitScale));
  const height = Math.max(240, Math.round(naturalHeight * fitScale));
  const offsetX = pad - minX;
  const offsetY = pad + headerH - minY;
  const bgCss =
    options.background === 'solid'
      ? 'background:#f6f5f0;'
      : 'background-color:#efede7;background-image:radial-gradient(rgba(28,25,23,0.15) 1.2px,transparent 1.2px);background-size:24px 24px;';

  const notesDom = notes
    .map(
      n => `<div style="position:absolute;left:${Math.round(n.x + offsetX)}px;top:${Math.round(n.y + offsetY)}px;width:${Math.round(n.width)}px;padding:11px 13px;border-radius:13px;background:#faf9f5;border:1px solid rgba(28,25,23,0.18);box-shadow:0 6px 18px rgba(28,25,23,0.06);font-size:11.5px;line-height:1.45;color:#292524;">
      <div style="font-weight:700;margin-bottom:4px;color:#1c1917;">${escapeHtmlAttr(n.title)}</div>
      ${n.definition ? `<div><b style="color:#78716c">定义：</b>${escapeHtmlAttr(n.definition)}</div>` : ''}
      ${n.approach ? `<div><b style="color:#78716c">做法：</b>${escapeHtmlAttr(n.approach)}</div>` : ''}
      ${n.tradeoff ? `<div><b style="color:#9a3412">代价：</b>${escapeHtmlAttr(n.tradeoff)}</div>` : ''}
      ${n.text ? `<div>${escapeHtmlAttr(n.text)}</div>` : ''}
    </div>`,
    )
    .join('\n');

  const framesDom = frames
    .map(f => {
      const isWinner = board.winnerFrameId === f.id;
      return `<div style="position:absolute;left:${Math.round(f.x + offsetX)}px;top:${Math.round(f.y + offsetY)}px;width:${Math.round(f.width)}px;">
        <div style="display:flex;justify-content:space-between;align-items:center;padding:5px 10px;margin-bottom:8px;border-radius:9px;background:rgba(255,255,255,0.95);border:1px solid ${isWinner ? '#1c1917' : 'rgba(28,25,23,0.14)'};font-size:12px;font-weight:600;">
          <span><b>${escapeHtmlAttr(f.code)}</b> · ${escapeHtmlAttr(f.title)}${isWinner ? ' [已拍板]' : ''}</span>
          <span style="color:#78716c;font-size:11px;">${Math.round(f.width)}×${Math.round(f.height)}</span>
        </div>
        <iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escapeHtmlAttr(resolveBoardFrameSrcDoc(f))}" style="width:${Math.round(f.width)}px;height:${Math.round(f.height)}px;border-radius:16px;border:${isWinner ? '1.5px solid #1c1917' : '1px solid rgba(28,25,23,0.18)'};background:#141416;display:block;"></iframe>
      </div>`;
    })
    .join('\n');

  const scaleCss =
    fitScale < 1
      ? `transform:scale(${Number(fitScale.toFixed(6))});transform-origin:0 0;`
      : '';

  return {
    width,
    height,
    html: `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"/><link rel="icon" type="image/png" href="${cdsHoleImage}"/><style>*{box-sizing:border-box}html,body{margin:0;width:${width}px;height:${height}px;overflow:hidden;${bgCss}font-family:Inter,-apple-system,'PingFang SC','Microsoft YaHei',sans-serif;color:#0f172a}</style></head><body>
      <div style="position:relative;width:${naturalWidth}px;height:${naturalHeight}px;${scaleCss}">
        <div style="position:absolute;top:16px;left:24px;display:inline-flex;align-items:center;gap:8px;padding:6px 14px;border-radius:99px;background:rgba(255,255,255,0.94);border:1px solid rgba(15,23,42,0.12);font-size:13px;font-weight:700;"><svg viewBox="0 0 192 192" width="18" height="18" aria-label="CDS" style="flex:none;display:block"><image width="192" height="192" href="${cdsHoleImage}"/></svg>${escapeHtmlAttr(board.id)} · ${escapeHtmlAttr(board.title)}</div>
        ${notesDom}
        ${framesDom}
      </div>
    </body></html>`,
  };
}

export function summarizeBoardDeviceHint(frames: readonly Pick<DesignBoardFrame, 'width' | 'height'>[]): string {
  if (!frames.length) return '空白草稿';
  const mobileCount = frames.filter(f => f.width <= 440).length;
  const wideCount = frames.length - mobileCount;
  const first = frames[0];
  const dim = first && 'height' in first && first.height ? ` · ${first.width}×${first.height}` : '';
  if (mobileCount > 0 && wideCount === 0) return `${frames.length} 张移动端 HTML${dim}`;
  if (wideCount > 0 && mobileCount === 0) return `${frames.length} 张桌面宽屏 HTML${dim}`;
  return `${frames.length} 张跨端 HTML`;
}

export function normalizeDraftTopicKey(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw
    .trim()
    .toLowerCase()
    .replace(/[\s·|/:：—–-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 96);
  return normalized || undefined;
}

export function isFullBoardSnapshot(
  board: Pick<DesignBoardEntry, 'summaryProjection' | 'frames'> | null | undefined,
): boolean {
  if (!board || board.summaryProjection) return false;
  return !board.frames.some(frame => frame.htmlOmitted);
}

/**
 * 去除画框标题中与代号重复的前缀（例如 code="5b" 且 title="5b 概览（深色）" -> "概览（深色）"），避免顶栏显示 "5b 5b 概览"。
 */
export function stripDuplicateFrameCodePrefix(code: string, title: string): string {
  const cleanCode = String(code ?? '').trim();
  const cleanTitle = String(title ?? '').trim();
  if (!cleanCode || !cleanTitle) return cleanTitle;
  const lowerCode = cleanCode.toLowerCase();
  const lowerTitle = cleanTitle.toLowerCase();
  if (lowerTitle === lowerCode) return cleanTitle;
  if (lowerTitle.startsWith(lowerCode)) {
    const rest = cleanTitle.slice(cleanCode.length).replace(/^[\s·/:：—–-]+/, '').trim();
    if (rest) return rest;
  }
  return cleanTitle;
}

export function defaultBoardSheetTitle(indexZeroBased: number): string {
  return `纸张 ${Math.max(1, indexZeroBased + 1)}`;
}

/**
 * 规范化草稿内页面（纸张）的展示与持久化名称：
 * - 未命名或历史默认名（如「第 1 张纸」）统一回退为默认名 `纸张 1`、`纸张 2`；
 * - 已取真实方案名但误带冗余前缀（如「纸张 2 · 双栏分屏优化」「第 2 张 · 改版方案」「第一张纸 · 基准」）自动剥离前缀，直接呈现真实名称。
 */
export function cleanBoardSheetTitle(rawTitle: string | undefined | null, indexZeroBased = 0): string {
  const trimmed = (rawTitle ?? '').trim();
  if (!trimmed) return defaultBoardSheetTitle(indexZeroBased);
  const legacyDefault = /^(?:纸张\s*(\d+)|第\s*(\d+)\s*张(?:纸(?:张)?)?)$/u.exec(trimmed);
  if (legacyDefault) {
    const parsedNum = Number(legacyDefault[1] || legacyDefault[2]);
    return `纸张 ${Number.isFinite(parsedNum) && parsedNum >= 1 ? parsedNum : Math.max(1, indexZeroBased + 1)}`;
  }
  let cur = trimmed;
  const prefixRe =
    /^(?:纸张\s*\d+(?:\s*\/\s*\d+)?|第\s*(?:\d+|[一二三四五六七八九十百]+)\s*张(?:纸(?:张)?)?)\s*(?:[·/:：—–-]+|\s+)\s*/u;
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cur.replace(prefixRe, '').trim();
    if (!next || next === cur) break;
    cur = next;
  }
  return cur || trimmed;
}

type BoardSheetSource = Pick<
  DesignBoardEntry,
  | 'createdAt'
  | 'updatedAt'
  | 'defaultLayout'
  | 'deviceHint'
  | 'winnerFrameId'
  | 'notes'
  | 'edges'
  | 'frames'
  | 'sheets'
  | 'activeSheetId'
>;

export function ensureBoardSheets(board: BoardSheetSource): DesignBoardSheet[] {
  return normalizeBoardSheets(board, structuredClone);
}

// Only the synchronous library projection borrows immutable input. Editor and
// persistence callers keep the existing detached materialization.
const borrow = <T>(value: T): T => value;

function normalizeBoardSheets(board: BoardSheetSource, copy: typeof borrow): DesignBoardSheet[] {
  if (Array.isArray(board.sheets) && board.sheets.length > 0) {
    const sorted = [...board.sheets]
      .map((sheet, idx) => ({
        ...copy(sheet),
        id: sheet.id?.trim() || `sheet-${idx + 1}`,
        title: cleanBoardSheetTitle(sheet.title, idx),
        order: Number.isFinite(sheet.order) ? sheet.order : idx + 1,
        createdAt: sheet.createdAt || board.createdAt,
        updatedAt: sheet.updatedAt || board.updatedAt,
        defaultLayout: sheet.defaultLayout || board.defaultLayout || 'grid',
        deviceHint: sheet.deviceHint || summarizeBoardDeviceHint(sheet.frames ?? []),
        frames: Array.isArray(sheet.frames) ? sheet.frames : [],
      }))
      .sort((a, b) => a.order - b.order);
    return sorted.map((sheet, idx) => ({ ...sheet, title: cleanBoardSheetTitle(sheet.title, idx), order: idx + 1 }));
  }
  return [
    {
      id: board.activeSheetId?.trim() || 'sheet-1',
      title: defaultBoardSheetTitle(0),
      order: 1,
      createdAt: board.createdAt,
      updatedAt: board.updatedAt,
      defaultLayout: board.defaultLayout || 'grid',
      deviceHint: board.deviceHint || summarizeBoardDeviceHint(board.frames ?? []),
      ...(board.winnerFrameId ? { winnerFrameId: board.winnerFrameId } : {}),
      ...(board.notes?.length ? { notes: copy(board.notes) } : {}),
      ...(board.edges?.length ? { edges: copy(board.edges) } : {}),
      frames: copy(board.frames ?? []),
    },
  ];
}

export function buildBoardSheetSummaries(sheets: readonly DesignBoardSheet[]): DesignBoardSheetSummary[] {
  return sheets.map((sheet, idx) => {
    const palette = sheet.frames.slice(0, 4).map(f => ({
      ...(f.previewMeta?.bg ? { bg: f.previewMeta.bg } : {}),
      ...(f.previewMeta?.accent ? { accent: f.previewMeta.accent } : {}),
      ...(f.previewMeta?.dark ? { dark: true } : {}),
    }));
    const hasPalette = palette.some(p => p.bg || p.accent || p.dark);
    return {
      id: sheet.id,
      title: cleanBoardSheetTitle(sheet.title, idx),
      order: idx + 1,
      frameCount: sheet.frames.length,
      ...(sheet.notes?.length ? { noteCount: sheet.notes.length } : {}),
      ...(sheet.winnerFrameId ? { winnerFrameId: sheet.winnerFrameId } : {}),
      updatedAt: sheet.updatedAt,
      ...(sheet.updatedBy ? { updatedBy: { ...sheet.updatedBy } } : {}),
      ...(sheet.lastChangeSummary ? { lastChangeSummary: sheet.lastChangeSummary } : {}),
      ...(sheet.lastChangedFrameCodes?.length
        ? { lastChangedFrameCodes: [...sheet.lastChangedFrameCodes] }
        : {}),
      ...(hasPalette ? { previewPalette: palette } : {}),
    };
  });
}

export function materializeBoardWithSheets(
  board: DesignBoardEntry,
  rawSheets: readonly DesignBoardSheet[],
  preferredActiveSheetId?: string,
): DesignBoardEntry {
  return materializeSheets(board, rawSheets, preferredActiveSheetId, structuredClone);
}

function materializeSheets(
  board: DesignBoardEntry,
  rawSheets: readonly DesignBoardSheet[],
  preferredActiveSheetId: string | undefined,
  copy: typeof borrow,
): DesignBoardEntry {
  const sheets = (rawSheets.length > 0 ? rawSheets : ensureBoardSheets(board)).map((sheet, idx) => ({
    ...copy(sheet),
    id: sheet.id?.trim() || `sheet-${idx + 1}`,
    title: cleanBoardSheetTitle(sheet.title, idx),
    order: idx + 1,
    defaultLayout: sheet.defaultLayout || board.defaultLayout || 'grid',
    deviceHint: summarizeBoardDeviceHint(sheet.frames ?? []),
    ...(sheet.winnerFrameId && (sheet.frames ?? []).some(f => f.id === sheet.winnerFrameId)
      ? { winnerFrameId: sheet.winnerFrameId }
      : { winnerFrameId: undefined }),
    ...(sheet.notes?.length ? { notes: sheet.notes } : { notes: undefined }),
    ...(sheet.edges?.length ? { edges: sheet.edges } : { edges: undefined }),
    frames: sheet.frames ?? [],
  }));
  const targetId = preferredActiveSheetId?.trim() || board.activeSheetId?.trim() || sheets[0]!.id;
  const active = sheets.find(sheet => sheet.id === targetId) ?? sheets[0]!;
  const totalFrameCount = sheets.reduce((sum, sheet) => sum + sheet.frames.length, 0);
  const {
    summaryProjection: _omitSummary,
    viewedSheetId: _omitViewed,
    sheetId: _omitSheetId,
    ...rest
  } = board;
  return {
    ...rest,
    activeSheetId: active.id,
    sheets,
    sheetCount: sheets.length,
    totalFrameCount,
    sheetSummaries: buildBoardSheetSummaries(sheets),
    defaultLayout: active.defaultLayout,
    deviceHint: active.deviceHint,
    ...(active.winnerFrameId ? { winnerFrameId: active.winnerFrameId } : { winnerFrameId: undefined }),
    ...(active.notes?.length ? { notes: copy(active.notes) } : { notes: undefined }),
    ...(active.edges?.length ? { edges: copy(active.edges) } : { edges: undefined }),
    frames: copy(active.frames),
  };
}

/** Apply exactly the editor's sheet ordering, selection and counters. Only
 * detach the compact result, never the discarded sheets or frame bodies. */
export function projectBoardLibraryCard(
  board: DesignBoardEntry,
  summarizeFrame: (frame: DesignBoardFrame) => DesignBoardFrame,
): DesignBoardEntry {
  const sheets = normalizeBoardSheets(board, borrow);
  const view = materializeSheets(board, sheets, board.activeSheetId, borrow);
  return structuredClone({
    ...view,
    sheets: undefined,
    summaryProjection: true,
    frames: view.frames.map(summarizeFrame),
    ...(view.shares?.length ? {
      shares: view.shares.map(s => ({
        id: s.id, tokenHash: '', tokenPrefix: s.tokenPrefix,
        ...(s.label ? { label: s.label } : {}),
        createdAt: s.createdAt, expiresAt: s.expiresAt, createdBy: s.createdBy,
        ...(s.revokedAt ? { revokedAt: s.revokedAt } : {}),
      })),
    } : {}),
  });
}

/**
 * 在不篡改服务端持久化 activeSheetId 的前提下，将指定纸张投影到顶层 frames/notes/edges 供只读或指定纸张编辑使用。
 */
export function projectBoardSheetView(
  board: DesignBoardEntry,
  targetSheetId: string,
): DesignBoardEntry {
  const sheets = ensureBoardSheets(board);
  const canonical = materializeBoardWithSheets(board, sheets, board.activeSheetId);
  const cleanSelector = targetSheetId.trim();
  const lower = cleanSelector.toLowerCase();
  const asNum = /^\d+$/.test(cleanSelector) ? Number(cleanSelector) : NaN;
  const target =
    canonical.sheets?.find(s => s.id.toLowerCase() === lower) ??
    (Number.isFinite(asNum) && asNum >= 1 && asNum <= (canonical.sheets?.length ?? 0)
      ? canonical.sheets?.[asNum - 1]
      : undefined) ??
    canonical.sheets?.find(s => s.title.trim().toLowerCase() === lower) ??
    canonical.sheets?.[0]!;
  if (!target || target.id === canonical.activeSheetId) {
    return {
      ...canonical,
      viewedSheetId: canonical.activeSheetId,
      sheetId: canonical.activeSheetId,
    };
  }
  return {
    ...canonical,
    activeSheetId: canonical.activeSheetId,
    viewedSheetId: target.id,
    sheetId: target.id,
    defaultLayout: target.defaultLayout,
    deviceHint: target.deviceHint,
    ...(target.winnerFrameId ? { winnerFrameId: target.winnerFrameId } : { winnerFrameId: undefined }),
    ...(target.notes?.length ? { notes: structuredClone(target.notes) } : { notes: undefined }),
    ...(target.edges?.length ? { edges: structuredClone(target.edges) } : { edges: undefined }),
    frames: structuredClone(target.frames),
  };
}

/**
 * 将顶层当前画布（frames / notes / edges / defaultLayout / winnerFrameId）回写同步至当前正在展示或激活的纸张。
 */
export function syncBoardSheetsFromActiveRoot(board: DesignBoardEntry): DesignBoardEntry {
  const sheets = ensureBoardSheets(board);
  const storedActiveId = board.activeSheetId?.trim() || sheets[0]!.id;
  const rootTargetId =
    board.viewedSheetId?.trim() || board.sheetId?.trim() || storedActiveId;
  const targetIdx = Math.max(0, sheets.findIndex(sheet => sheet.id === rootTargetId));
  const currentTarget = sheets[targetIdx]!;
  sheets[targetIdx] = {
    ...currentTarget,
    updatedAt: board.updatedAt || currentTarget.updatedAt,
    defaultLayout: board.defaultLayout || currentTarget.defaultLayout,
    deviceHint: summarizeBoardDeviceHint(board.frames),
    ...(board.winnerFrameId && board.frames.some(f => f.id === board.winnerFrameId)
      ? { winnerFrameId: board.winnerFrameId }
      : { winnerFrameId: undefined }),
    ...(board.notes?.length ? { notes: structuredClone(board.notes) } : { notes: undefined }),
    ...(board.edges?.length ? { edges: structuredClone(board.edges) } : { edges: undefined }),
    frames: structuredClone(board.frames),
  };
  const materialized = materializeBoardWithSheets(board, sheets, storedActiveId);
  if (board.viewedSheetId && currentTarget.id !== materialized.activeSheetId) {
    return projectBoardSheetView(materialized, currentTarget.id);
  }
  return materialized;
}

/**
 * 切换当前草稿激活的纸张：先保存当前顶层画布至原激活纸张，再将目标纸张投影到顶层画布。
 */
export function activateBoardSheet(board: DesignBoardEntry, nextSheetId: string): DesignBoardEntry {
  const synced = syncBoardSheetsFromActiveRoot(board);
  const sheets = ensureBoardSheets(synced);
  const target = sheets.find(sheet => sheet.id === nextSheetId.trim()) ?? sheets[0]!;
  return materializeBoardWithSheets(synced, sheets, target.id);
}

export function sourceBoardIdOfVersion(note?: string, tags?: string[]): string | undefined {
  for (const tag of tags ?? []) {
    const match = /^(?:board|draft):(BRD-[A-Z0-9-]+)$/i.exec(tag.trim());
    if (match) return match[1].toUpperCase();
  }
  const inNote = /(?:关联画板|关联草稿|引自画板|引自草稿)[:：\s]*(BRD-[A-Z0-9-]+)/i.exec(note ?? '');
  return inNote ? inNote[1].toUpperCase() : undefined;
}

export function attachBoardDesignReferences(
  boards: readonly DesignBoardEntry[],
  designs: readonly DesignEntry[],
): DesignBoardEntry[] {
  if (!boards.length) return [];
  const refsByBoard = new Map<string, string[]>();
  for (const entry of designs) {
    const seenForEntry = new Set<string>();
    for (const ver of entry.versions) {
      const boardId = sourceBoardIdOfVersion(ver.note, ver.tags);
      if (boardId) seenForEntry.add(boardId);
    }
    for (const boardId of seenForEntry) {
      const list = refsByBoard.get(boardId) ?? [];
      list.push(entry.id);
      refsByBoard.set(boardId, list);
    }
  }
  return boards.map(board => {
    const dynamicRefs = refsByBoard.get(board.id.toUpperCase()) ?? [];
    const merged = [
      ...(board.referencedByDesignId ? [board.referencedByDesignId] : []),
      ...(board.referencedByDesignIds ?? []),
      ...dynamicRefs,
    ].filter((value, index, arr) => Boolean(value) && arr.indexOf(value) === index);
    return {
      ...board,
      ...(merged[0] ? { referencedByDesignId: merged[0], referencedByDesignIds: merged } : {}),
    };
  });
}
