import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Browser } from 'playwright';
import type { DesignEntry, DesignScope } from '../shared/design-workspace.js';
import {
  alignNotesToFrames,
  applyJsonCanvasDocument,
  arrangeBoardFrames,
  attachBoardDesignReferences,
  buildBoardSheetSummaries,
  buildBoardZipBytes,
  buildW3cDesignTokensJson,
  canActorManageBoardOwnership,
  canActorMutateBoard,
  canActorShareBoard,
  canvasBoardSource,
  computeNextGridFramePosition,
  effectiveBoardVisibility,
  ensureBoardSheets,
  extractBoardFramePreviewMeta,
  hasPathologicalAgentCoordinates,
  isBoardVisibleInActorList,
  isDesignBoardLayoutMode,
  materializeBoardWithSheets,
  normalizeCompareGroup,
  normalizeCompareLabel,
  normalizeCompareRole,
  projectBoardLibraryCard,
  normalizeDraftTopicKey,
  parseBoardZipBytes,
  parsePortableDcHtml,
  pickBoardCoverTarget,
  projectBoardSheetView,
  renderBoardReviewDocumentHtml,
  resolveBoardFrameSrcDoc,
  sameBoardSource,
  sanitizeBoardTags,
  summarizeBoardDeviceHint,
  syncBoardSheetsFromActiveRoot,
  toJsonCanvasDocument,
  toPortableDcHtml,
  type BoardElementMetrics,
  type BoardVisualPatch,
  type DesignBoardActorBrief,
  type DesignBoardEdge,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardFrameComment,
  type DesignBoardFrameVote,
  type DesignBoardLayoutMode,
  type DesignBoardNote,
  type DesignBoardNoteColor,
  type DesignBoardShareRecord,
  type DesignBoardSheet,
  type DesignBoardSheetSummary,
  type DesignBoardTemplateKind,
  type DesignBoardVersionTag,
  type DesignBoardVisibility,
  type JsonCanvasDocument,
} from '../shared/design-board.js';
import {
  buildDesignSourceAnchor,
  compareDesignHtmlAgainstAnchor,
  type DesignFidelityDeviation,
  type DesignFidelityDimension,
  type DesignFidelityReport,
  type DesignSourceAnchor,
} from '../shared/design-fidelity.js';
import type { DesignActor } from './design-workspace.js';
import { parseDesignScope } from './design-package.js';
import { PlanningError, planningText, rejectPlanning } from './engineering-planning-input.js';
import type { ProjectRevisionStore } from './project-revision-store.js';
import type { ServerEventLogSink } from './server-event-log-store.js';

const MAX_BOARD_SHEETS = 24;
const MAX_BOARD_FRAMES = 40;
const MAX_BOARD_NOTES = 60;
const MAX_BOARD_TOTAL_BYTES = 12 * 1024 * 1024;
const MAX_BOARD_EDGES = 120;
const MAX_BOARD_SHARES = 30;
const MAX_BOARD_VERSIONS = 60;
const MAX_FRAME_HTML_BYTES = 512 * 1024;
const VALID_TEMPLATES = new Set<DesignBoardTemplateKind>([
  'mob-1a',
  'mob-1b',
  'mob-1c',
  'mob-1d',
  'mob-1e',
  'gw-split',
  'gw-matrix',
  'cds-tree',
  'cds-table',
  'cds-lanes',
]);
const VALID_NOTE_COLORS = new Set<DesignBoardNoteColor>(['neutral', 'violet', 'amber', 'emerald']);
const SECRET_LEAK_PATTERN =
  /(?:\bAI_ACCESS_KEY\s*=\s*\S+|\bcds[pu]_[A-Za-z0-9_-]{12,}|\bghp_[A-Za-z0-9]{20,}|\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,})/i;

export type DesignBoardExportFormat = 'dc-html' | 'canvas' | 'tokens' | 'zip' | 'png' | 'pdf';

export type DesignBoardImportedFrameReceiptMeta = {
  frameId: string;
  draftCode: string;
  sourceSiteId?: string;
};

export type DesignBoardReceiptResult = {
  type: string;
  boardId: string;
  sheetId?: string;
  sheetCount?: number;
  frameId?: string;
  frameCount?: number;
  noteId?: string;
  edgeId?: string;
  shareId?: string;
  designKey?: string;
  handoffRevision?: number;
  version?: number;
  rolledBackToVersion?: number;
  commitRevision?: number;
  commitStoreProjectId?: string;
  mergedFromBoardId?: string;
  mergedSourceRevision?: number;
  dedupedByTopic?: boolean;
  importedFrames?: DesignBoardImportedFrameReceiptMeta[];
};

type PendingBriefPromotion = {
  requestId: string;
  boardId: string;
  frameCode: string;
  designKey: string;
  title: string;
  requirements: string;
  scope?: DesignScope;
  sourceAnchor?: DesignSourceAnchor;
};

type RequestReceipt = {
  key: string;
  fingerprint: string;
  result: DesignBoardReceiptResult;
  pendingBriefPromotion?: PendingBriefPromotion;
};

export type DesignBoardCommit = {
  projectId: string;
  revision: number;
  request: RequestReceipt;
  board?: DesignBoardEntry;
  deletedBoardId?: string;
};

export type BoardCommitLocation = {
  storeProjectId: string;
  commitRevision: number;
};

export type BoardProjectState = {
  revision: number;
  boards: Map<string, DesignBoardEntry>;
  requests: Map<string, RequestReceipt>;
  deletedBoardIds?: Set<string>;
  boardCommitLocations?: Map<string, BoardCommitLocation>;
};

export interface DesignBoardStore extends ProjectRevisionStore<DesignBoardCommit> {
  /** A private snapshot, including every idempotency receipt, through a contiguous revision. */
  readCurrent?(projectId: string): Promise<BoardProjectState>;
}

export class InMemoryBoardRevisionStore implements ProjectRevisionStore<DesignBoardCommit> {
  private readonly history = new Map<string, DesignBoardCommit[]>();

  async read(projectId: string, after: number): Promise<DesignBoardCommit[]> {
    return (this.history.get(projectId) ?? [])
      .filter(row => row.revision > after)
      .map(row => structuredClone(row));
  }

  async append(commit: DesignBoardCommit): Promise<boolean> {
    const list = this.history.get(commit.projectId) ?? [];
    if (list.some(row => row.revision === commit.revision)) return false;
    list.push(structuredClone(commit));
    list.sort((a, b) => a.revision - b.revision);
    this.history.set(commit.projectId, list);
    return true;
  }
}

function requireRead(actor: DesignActor) {
  if (!actor?.permissions.includes('read')) {
    rejectPlanning(404, 'design_not_found', '没有可访问的设计项目');
  }
}

function requireFormalDesignWrite(actor: DesignActor) {
  requireRead(actor);
  if (!actor.permissions.includes('write')) {
    rejectPlanning(
      403,
      'design_write_required',
      '设计草稿无需申请权限，但转为正式设计稿需求需具备设计稿发布权限（design-publish）',
    );
  }
}

function checkDraftTarget(actor: DesignActor, projectId: string, board?: DesignBoardEntry) {
  const task = actor.draftTask;
  if (!task) return;
  actor.checkDraftGrant?.();
  if (!board || board.id !== task.boardId || board.projectId !== projectId || board.visibility === 'personal'
    || normalizeDraftTopicKey(board.topicKey) !== task.topicKey
    || (task.existing ? board.createdAt !== task.existing.createdAt : board.author.id !== actor.id)) {
    rejectPlanning(409, 'draft_target_changed', '原草稿已变更或不可用，已停止本次任务。');
  }
}

function requireBoardMutation(
  board: DesignBoardEntry,
  actor: DesignActor,
  knownDesigns: readonly DesignEntry[] = [],
) {
  requireRead(actor);
  const effectiveBoard = knownDesigns.length
    ? attachBoardDesignReferences([board], knownDesigns)[0]
    : board;
  if (!canActorMutateBoard(effectiveBoard, actor)) {
    rejectPlanning(
      403,
      'board_owner_required',
      '此画板为个人画板，仅创建者或归属人可修改；可复制为自己的个人画板后自由编辑',
    );
  }
}

// Run inside mutate's retry loop, after receipt replay, against the actual write target.
export function resolveBaseVersionRevision(
  board: DesignBoardEntry,
  body: Record<string, unknown>,
): number | undefined {
  if (body.baseVersion === undefined || body.baseVersion === null || body.baseVersion === '') {
    return undefined;
  }
  const ver = Number(body.baseVersion);
  if (!Number.isSafeInteger(ver) || ver < 1) {
    rejectPlanning(400, 'invalid_board_version', '基准版本号 baseVersion 须为正整数');
  }
  const hit = (board.versions ?? []).find(v => v.version === ver);
  if (!hit) {
    rejectPlanning(404, 'board_version_not_found', `画板 ${board.id} 中未找到标记版本 V${ver}`);
  }
  return hit!.boardRevision;
}

export function appendBoardVersionSnapshotTag(
  board: DesignBoardEntry,
  commitRevision: number,
  actor: DesignActor,
  now: string,
  rawTagVersion: unknown,
  rawVersionNote?: unknown,
  storeProjectId?: string,
): DesignBoardVersionTag | undefined {
  if (
    rawTagVersion === undefined ||
    rawTagVersion === null ||
    rawTagVersion === false ||
    (typeof rawTagVersion === 'string' && !rawTagVersion.trim())
  ) {
    return undefined;
  }
  const prior = board.versions ?? [];
  const nextVersion = prior.reduce((max, item) => Math.max(max, item.version), 0) + 1;
  const customLabel =
    typeof rawTagVersion === 'string' && rawTagVersion.trim() && rawTagVersion.trim().toLowerCase() !== 'true'
      ? planningText(rawTagVersion.trim(), '画板版本名称', 80)
      : `V${nextVersion}`;
  const note =
    typeof rawVersionNote === 'string' && rawVersionNote.trim()
      ? planningText(rawVersionNote.trim(), '画板版本说明', 300)
      : undefined;
  const actorKind: 'human' | 'agent' | undefined =
    actor.kind === 'human' || actor.kind === 'agent' ? actor.kind : undefined;
  const tag: DesignBoardVersionTag = {
    version: nextVersion,
    label: customLabel,
    ...(note ? { note } : {}),
    createdAt: now,
    author: {
      id: actor.id,
      label: actor.label,
      ...(actorKind ? { kind: actorKind } : {}),
    },
    commitRevision,
    ...(storeProjectId ? { storeProjectId } : {}),
    boardRevision: board.revision ?? 1,
    frameCount: board.frames.length,
    frameCodes: board.frames.map(f => f.code).slice(0, MAX_BOARD_FRAMES),
    defaultLayout: board.defaultLayout,
    ...(board.winnerFrameId ? { winnerFrameId: board.winnerFrameId } : {}),
  };
  const combined = [...prior, tag];
  board.versions =
    combined.length > MAX_BOARD_VERSIONS
      ? combined.slice(combined.length - MAX_BOARD_VERSIONS)
      : combined;
  return tag;
}

export function checkBoardRevision(board: DesignBoardEntry, body: Record<string, unknown>, required: boolean, sourceRevision?: number) {
  const baseVerRevision = resolveBaseVersionRevision(board, body);
  const expected = [body.expectedRevision, body.revision, sourceRevision, baseVerRevision].filter(v => v !== undefined && v !== null);
  const revision = board.revision ?? 1;
  if (required && !expected.length) {
    rejectPlanning(409, 'board_revision_required',
      `修改已有内容须先读取画板 ${board.id}，合并他人的改动后带上编辑前的修订号 expectedRevision。`);
  }
  if (expected.some(v => (typeof v !== 'number' && typeof v !== 'string') || Number(v) !== revision)) {
    rejectPlanning(409, 'board_revision_conflict',
      `画板 ${board.id} 当前为修订 v${revision}，本次未覆盖。请重新读取最新画板，合并后再提交。离线文件请基于最新导出修改。`);
  }
}

function requireBoardSharePermission(
  board: DesignBoardEntry,
  actor: DesignActor,
  knownDesigns: readonly DesignEntry[] = [],
) {
  requireRead(actor);
  const effectiveBoard = knownDesigns.length
    ? attachBoardDesignReferences([board], knownDesigns)[0]
    : board;
  if (!canActorShareBoard(effectiveBoard, actor)) {
    rejectPlanning(
      403,
      'board_owner_required',
      '只有画板创建者、归属人或具备写入权限的团队成员可以创建或吊销公开分享链接',
    );
  }
}

function sanitizeBoardVisibility(
  value: unknown,
  fallback: DesignBoardVisibility = 'team',
): DesignBoardVisibility {
  return value === 'team' ? 'team' : value === 'personal' ? 'personal' : fallback;
}

function sanitizeOptionalIdentity(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, maxLength) : undefined;
}

export function normalizeBoardId(value: unknown, label = '画板编号'): string {
  if (typeof value !== 'string') {
    rejectPlanning(400, 'invalid_board_id', `请提供有效的${label}`);
  }
  const trimmed = value.trim().toUpperCase();
  if (!/^BRD-[A-Z0-9]{4,16}$/.test(trimmed)) {
    rejectPlanning(400, 'invalid_board_id', `${label}格式须为 BRD-XXXX`);
  }
  return trimmed;
}

function generateBoardId(existing: ReadonlyMap<string, unknown>): string {
  for (let attempt = 0; attempt < 16; attempt++) {
    const candidate = `BRD-${randomBytes(3).toString('hex').toUpperCase().slice(0, 6)}`;
    if (!existing.has(candidate)) return candidate;
  }
  return `BRD-${randomUUID().replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

function sanitizeLayoutMode(value: unknown, fallback: DesignBoardLayoutMode = 'row'): DesignBoardLayoutMode {
  return isDesignBoardLayoutMode(value) ? value : fallback;
}

function checkNoSecretInHtml(html: string) {
  if (SECRET_LEAK_PATTERN.test(html)) {
    rejectPlanning(422, 'board_secret_rejected', '画板 HTML 不得包含访问密钥或私有令牌');
  }
}

function toBoardActorBrief(actor: DesignActor): DesignBoardActorBrief {
  return {
    id: actor.id,
    label: actor.label || (actor.kind === 'agent' ? 'Agent' : '成员'),
    ...(actor.kind === 'human' || actor.kind === 'agent' ? { kind: actor.kind } : {}),
  };
}

function boardActorPrefix(actor: DesignActor): string {
  if (actor.kind === 'agent') return 'Agent ';
  const clean = (actor.label || '').trim();
  return clean ? `${clean} ` : '';
}

function formatChangedCodesLabel(codes: readonly string[]): string {
  const unique = [...new Set(codes.filter(Boolean))];
  if (unique.length === 0) return '';
  if (unique.length <= 2) return unique.join('、');
  return `${unique.slice(0, 2).join('、')} 等 ${unique.length} 屏`;
}

function summarizeSheetFrameDelta(
  prevSheet: DesignBoardSheet | undefined,
  nextFrames: readonly DesignBoardFrame[],
  nextNotes: readonly DesignBoardNote[] | undefined,
  nextLayout: DesignBoardLayoutMode,
  nextTitle: string,
  actor: DesignActor,
): { changed: boolean; summary?: string; changedCodes: string[] } {
  const prefix = boardActorPrefix(actor);
  if (!prevSheet) {
    const codes = nextFrames.map(f => f.code);
    return {
      changed: true,
      summary: nextFrames.length > 0 ? `${prefix}新建稿纸并写入 ${nextFrames.length} 屏` : `${prefix}新建空白稿纸`,
      changedCodes: codes,
    };
  }
  const prevById = new Map(prevSheet.frames.map(f => [f.id, f]));
  const prevByCode = new Map(prevSheet.frames.map(f => [f.code.toLowerCase(), f]));
  const contentChangedCodes: string[] = [];
  const addedCodes: string[] = [];
  let geometryChanged = false;
  for (const nf of nextFrames) {
    const pf = prevById.get(nf.id) ?? prevByCode.get(nf.code.toLowerCase());
    if (!pf) {
      addedCodes.push(nf.code);
      continue;
    }
    if (pf.html !== nf.html || pf.title !== nf.title || pf.code !== nf.code || pf.template !== nf.template) {
      contentChangedCodes.push(nf.code);
    } else if (pf.x !== nf.x || pf.y !== nf.y || pf.width !== nf.width || pf.height !== nf.height) {
      geometryChanged = true;
    }
  }
  const nextIdSet = new Set(nextFrames.map(f => f.id));
  const nextCodeSet = new Set(nextFrames.map(f => f.code.toLowerCase()));
  const removedCodes = prevSheet.frames
    .filter(pf => !nextIdSet.has(pf.id) && !nextCodeSet.has(pf.code.toLowerCase()))
    .map(pf => pf.code);
  const notesChanged = JSON.stringify(prevSheet.notes ?? []) !== JSON.stringify(nextNotes ?? []);
  const layoutChanged = prevSheet.defaultLayout !== nextLayout;
  const titleChanged = prevSheet.title !== nextTitle;
  const allTouched = [...addedCodes, ...contentChangedCodes];

  if (addedCodes.length > 0 && contentChangedCodes.length === 0) {
    return {
      changed: true,
      summary: `${prefix}新增了 ${formatChangedCodesLabel(addedCodes)}`,
      changedCodes: allTouched,
    };
  }
  if (allTouched.length > 0) {
    return {
      changed: true,
      summary: `${prefix}更新了 ${formatChangedCodesLabel(allTouched)}`,
      changedCodes: allTouched,
    };
  }
  if (removedCodes.length > 0) {
    return {
      changed: true,
      summary: `${prefix}移除了 ${formatChangedCodesLabel(removedCodes)}`,
      changedCodes: [],
    };
  }
  if (notesChanged) {
    return { changed: true, summary: `${prefix}更新了方案便签`, changedCodes: [] };
  }
  if (layoutChanged) {
    return { changed: true, summary: `${prefix}切换了排布方式`, changedCodes: [] };
  }
  if (geometryChanged) {
    return { changed: true, summary: `${prefix}调整了画框位置与尺寸`, changedCodes: [] };
  }
  if (titleChanged) {
    return { changed: true, summary: `${prefix}重命名为「${nextTitle}」`, changedCodes: [] };
  }
  return { changed: false, changedCodes: [] };
}

function sanitizeVotes(raw: unknown, fallback?: DesignBoardFrameVote[]): DesignBoardFrameVote[] | undefined {
  if (raw === undefined) return fallback ? structuredClone(fallback) : undefined;
  if (!Array.isArray(raw)) return undefined;
  const seen = new Set<string>();
  const out: DesignBoardFrameVote[] = [];
  for (const item of raw.slice(0, 100)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const actorId = typeof obj.actorId === 'string' && obj.actorId.trim() ? obj.actorId.trim().slice(0, 120) : '';
    if (!actorId || seen.has(actorId)) continue;
    seen.add(actorId);
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 64) : actorId;
    const votedAt = typeof obj.votedAt === 'string' && obj.votedAt.trim() ? obj.votedAt.trim().slice(0, 40) : new Date().toISOString();
    out.push({ actorId, label, votedAt });
  }
  return out.length ? out : undefined;
}

function parseVisualPatch(raw: unknown): BoardVisualPatch {
  const invalid = (): never => rejectPlanning(400, 'invalid_board_patch', '微调内容不完整，请保留原修改并重新保存');
  const obj = (item: unknown) => item && typeof item === 'object' && !Array.isArray(item)
    ? item as Record<string, unknown> : invalid();
  const text = (v: unknown, max: number, optional = false) =>
    typeof v === 'string' && v.length <= max && (optional || v.trim()) ? v : invalid();
  const patch = obj(raw);
  if (Buffer.byteLength(JSON.stringify(patch)) > 384 * 1024) {
    rejectPlanning(413, 'board_patch_too_large', '单次微调超过 384 KiB，未保存。请分组提交，不会截断。');
  }
  const keys = ['fontSize', 'fontWeight', 'borderRadius', 'padX', 'padY', 'offsetX', 'offsetY'] as const;
  const metrics = (v: unknown) => {
    const fields = obj(v);
    return Object.fromEntries(keys.map(k => [k, Number.isFinite(fields[k]) ? fields[k] : invalid()])) as unknown as BoardElementMetrics;
  };
  if (!Array.isArray(patch.tweaks)) return invalid();
  const intentNote = patch.intentNote == null ? '' : text(patch.intentNote, 8000, true);
  const tweaks = patch.tweaks.map(value => {
    const item = obj(value);
    const base = metrics(item.base), current = metrics(item.current);
    const changedProps = keys.filter(k => base[k] !== current[k]);
    if (!changedProps.length) return invalid();
    return { elId: text(item.elId, 256), selector: text(item.selector, 4096), tag: text(item.tag, 100),
      textLabel: text(item.textLabel, 2000, true), base, current, changedProps };
  });
  if (!tweaks.length && !intentNote.trim()) return invalid();
  const result = { tweaks, ...(intentNote ? { intentNote } : {}) };
  checkNoSecretInHtml(JSON.stringify(result));
  return result;
}

// Keep the ordinary discussion window bounded without discarding saved design adjustments.
function retainedComments(items: DesignBoardFrameComment[]) {
  const retained = items.filter((c, i) => c.visualPatch || i >= items.length - 60);
  if (Buffer.byteLength(JSON.stringify(retained)) > 2 * 1024 * 1024) {
    rejectPlanning(413, 'board_patch_total', '此画框的微调记录超过 2 MiB。原记录已保留，请在新画框继续。');
  }
  return retained;
}

function sanitizeComments(raw: unknown, fallback?: DesignBoardFrameComment[]): DesignBoardFrameComment[] | undefined {
  if (raw === undefined) return fallback ? structuredClone(fallback) : undefined;
  if (!Array.isArray(raw)) return undefined;
  const out: DesignBoardFrameComment[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const body = typeof obj.body === 'string' ? obj.body.trim().slice(0, 2000) : '';
    if (!body) continue;
    checkNoSecretInHtml(body);
    const id = typeof obj.id === 'string' && obj.id.trim() ? obj.id.trim().slice(0, 64) : `BFC-${randomUUID().slice(0, 8)}`;
    const actorId = typeof obj.actorId === 'string' && obj.actorId.trim() ? obj.actorId.trim().slice(0, 120) : 'member';
    const label = typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 64) : actorId;
    const createdAt =
      typeof obj.createdAt === 'string' && obj.createdAt.trim() ? obj.createdAt.trim().slice(0, 40) : new Date().toISOString();
    const previous = fallback?.find(c => c.id === id);
    // A list projection omits patch payloads. Never erase them on the next layout save.
    const visualPatch = previous?.visualPatch ?? (obj.visualPatch != null ? parseVisualPatch(obj.visualPatch) : undefined);
    out.push({ id, actorId, label, body, createdAt, ...(visualPatch ? { visualPatch } : {}) });
  }
  return out.length ? retainedComments(out) : undefined;
}

function sanitizeFrame(
  raw: unknown,
  index: number,
  previous?: DesignBoardFrame,
): DesignBoardFrame {
  if (!raw || typeof raw !== 'object') {
    rejectPlanning(400, 'invalid_board_frame', `第 ${index + 1} 张画框格式无效`);
  }
  const item = raw as Record<string, unknown>;
  const code =
    typeof item.code === 'string' && item.code.trim()
      ? item.code.trim().slice(0, 32)
      : previous?.code ?? `1${String.fromCharCode(97 + (index % 26))}`;
  const idRaw =
    typeof item.id === 'string' && item.id.trim()
      ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
      : previous?.id ?? `frame-${index + 1}-${code.replace(/[^a-zA-Z0-9_-]/g, '') || index + 1}`;
  const title =
    typeof item.title === 'string' && item.title.trim()
      ? planningText(item.title, '画框标题', 160)
      : previous?.title ?? `${code} 画面`;
  const rawFile =
    typeof item.file === 'string' && item.file.trim()
      ? item.file.trim().replace(/^.*[/\\]/, '').replace(/[^a-zA-Z0-9._-]/g, '-').slice(0, 96)
      : previous?.file ?? `${code}.html`;
  const file = /\.(?:dc\.)?html?$/i.test(rawFile) ? rawFile : `${rawFile}.html`;

  const x = Number.isFinite(Number(item.x)) ? Math.round(Number(item.x)) : previous?.x ?? 32 + index * 400;
  const y = Number.isFinite(Number(item.y)) ? Math.round(Number(item.y)) : previous?.y ?? 24;
  const width = Number.isFinite(Number(item.width))
    ? Math.min(2560, Math.max(200, Math.round(Number(item.width))))
    : previous?.width ?? 375;
  const height = Number.isFinite(Number(item.height))
    ? Math.min(2400, Math.max(200, Math.round(Number(item.height))))
    : previous?.height ?? 520;

  const template =
    item.template === null || item.template === ''
      ? undefined
      : typeof item.template === 'string' && VALID_TEMPLATES.has(item.template as DesignBoardTemplateKind)
        ? (item.template as DesignBoardTemplateKind)
        : previous?.template;

  let html: string | undefined;
  if (typeof item.html === 'string') {
    const bytes = Buffer.byteLength(item.html, 'utf8');
    if (bytes > MAX_FRAME_HTML_BYTES) {
      rejectPlanning(413, 'board_frame_too_large', `画框 ${code} HTML 超过 512 KiB 限制`);
    }
    checkNoSecretInHtml(item.html);
    html = item.html;
  } else if (item.html === null) {
    html = undefined;
  } else {
    html = previous?.html;
  }

  const order =
    item.order === null
      ? undefined
      : Number.isFinite(Number(item.order)) && Number(item.order) >= 1
        ? Math.min(9999, Math.max(1, Math.round(Number(item.order))))
        : previous?.order;
  const hasIncomingCoords =
    Number.isFinite(Number(item.x)) || Number.isFinite(Number(item.y));
  const coordsMoved =
    Boolean(previous) &&
    hasIncomingCoords &&
    (x !== previous!.x || y !== previous!.y);
  const manualPos =
    item.manualPos === null || item.manualPos === false
      ? undefined
      : item.manualPos === true
        ? true
        : coordsMoved
          ? undefined
          : previous?.manualPos
            ? true
            : undefined;
  const votes = sanitizeVotes(item.votes, previous?.votes);
  const comments = sanitizeComments(item.comments, previous?.comments);
  const compareGroup =
    item.compareGroup === null || item.compareGroup === ''
      ? undefined
      : item.compareGroup !== undefined
        ? normalizeCompareGroup(item.compareGroup)
        : previous?.compareGroup;
  const compareRole =
    item.compareRole === null || item.compareRole === ''
      ? undefined
      : item.compareRole !== undefined
        ? normalizeCompareRole(item.compareRole)
        : previous?.compareRole;
  let compareLabel: string | undefined;
  if (item.compareLabel === null || item.compareLabel === '') {
    compareLabel = undefined;
  } else if (item.compareLabel !== undefined) {
    compareLabel = normalizeCompareLabel(item.compareLabel);
    if (compareLabel) checkNoSecretInHtml(compareLabel);
  } else {
    compareLabel = previous?.compareLabel;
  }

  return {
    id: idRaw,
    code,
    title,
    file,
    ...(order !== undefined ? { order } : {}),
    x: Math.max(-32000, Math.min(120000, x)),
    y: Math.max(-32000, Math.min(120000, y)),
    width,
    height,
    ...(template ? { template } : {}),
    ...(html !== undefined ? { html } : {}),
    ...(manualPos ? { manualPos: true } : {}),
    ...(compareGroup ? { compareGroup } : {}),
    ...(compareRole ? { compareRole } : {}),
    ...(compareLabel ? { compareLabel } : {}),
    ...(votes ? { votes } : {}),
    ...(comments ? { comments } : {}),
    ...(previous?.updatedAt ? { updatedAt: previous.updatedAt } : {}),
    ...(previous?.updatedBy ? { updatedBy: { ...previous.updatedBy } } : {}),
  };
}

function sanitizeNote(raw: unknown, index: number, previous?: DesignBoardNote): DesignBoardNote {
  if (!raw || typeof raw !== 'object') {
    rejectPlanning(400, 'invalid_board_note', `第 ${index + 1} 张方案便签格式无效`);
  }
  const item = raw as Record<string, unknown>;
  const id =
    typeof item.id === 'string' && item.id.trim()
      ? item.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
      : previous?.id ?? `note-${index + 1}-${randomBytes(2).toString('hex')}`;
  const title =
    typeof item.title === 'string' && item.title.trim()
      ? planningText(item.title, '便签标题', 140)
      : previous?.title ?? `方案说明 ${index + 1}`;
  const optText = (val: unknown, fallback: string | undefined, max: number) => {
    if (val === null || val === '') return undefined;
    if (typeof val === 'string' && val.trim()) {
      const t = val.trim().slice(0, max);
      checkNoSecretInHtml(t);
      return t;
    }
    return fallback;
  };
  const definition = optText(item.definition, previous?.definition, 400);
  const approach = optText(item.approach, previous?.approach, 400);
  const tradeoff = optText(item.tradeoff, previous?.tradeoff, 400);
  const text = optText(item.text, previous?.text, 1000);
  const finiteNum = (val: unknown): number | undefined => {
    if (typeof val === 'number' && Number.isFinite(val)) return val;
    if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val))) return Number(val);
    return undefined;
  };
  const explicitX = finiteNum(item.x);
  const explicitY = finiteNum(item.y);
  const explicitW = finiteNum(item.width);
  const explicitH = finiteNum(item.height);
  const x = explicitX !== undefined ? Math.round(explicitX) : previous?.x ?? 40 + index * 400;
  const y = explicitY !== undefined ? Math.round(explicitY) : previous?.y ?? -160;
  const width = explicitW !== undefined
    ? Math.min(2560, Math.max(180, Math.round(explicitW)))
    : previous?.width ?? 375;
  const height = explicitH !== undefined
    ? Math.min(900, Math.max(88, Math.round(explicitH)))
    : previous?.height ?? 156;
  const color =
    typeof item.color === 'string' && VALID_NOTE_COLORS.has(item.color as DesignBoardNoteColor)
      ? (item.color as DesignBoardNoteColor)
      : previous?.color ?? 'neutral';
  const linkedFrameId =
    item.linkedFrameId === null || item.linkedFrameId === ''
      ? undefined
      : typeof item.linkedFrameId === 'string' && item.linkedFrameId.trim()
        ? item.linkedFrameId.trim().slice(0, 64)
        : previous?.linkedFrameId;

  return {
    id,
    title,
    ...(definition ? { definition } : {}),
    ...(approach ? { approach } : {}),
    ...(tradeoff ? { tradeoff } : {}),
    ...(text ? { text } : {}),
    x: Math.max(-32000, Math.min(120000, x)),
    y: Math.max(-32000, Math.min(120000, y)),
    width,
    height,
    color,
    ...(linkedFrameId ? { linkedFrameId } : {}),
  };
}

function sanitizeEdges(raw: unknown, fallback?: DesignBoardEdge[]): DesignBoardEdge[] | undefined {
  if (raw === undefined) return fallback ? structuredClone(fallback) : undefined;
  if (raw === null) return undefined;
  if (!Array.isArray(raw)) {
    rejectPlanning(400, 'invalid_board_edges', '画板连线列表格式无效');
  }
  if (raw.length > MAX_BOARD_EDGES) {
    rejectPlanning(422, 'board_too_many_edges', `单张画板最多支持 ${MAX_BOARD_EDGES} 条流程连线`);
  }
  const out: DesignBoardEdge[] = [];
  raw.forEach((item, idx) => {
    if (!item || typeof item !== 'object') return;
    const obj = item as Record<string, unknown>;
    const fromNode = typeof obj.fromNode === 'string' ? obj.fromNode.trim().slice(0, 64) : '';
    const toNode = typeof obj.toNode === 'string' ? obj.toNode.trim().slice(0, 64) : '';
    if (!fromNode || !toNode || fromNode === toNode) return;
    const id =
      typeof obj.id === 'string' && obj.id.trim()
        ? obj.id.trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
        : `edge-${idx + 1}-${fromNode.slice(0, 12)}-${toNode.slice(0, 12)}`;
    const label =
      typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim().slice(0, 64) : undefined;
    out.push({ id, fromNode, toNode, ...(label ? { label } : {}) });
  });
  return out.length ? out : undefined;
}

// readHistory replaces edited snapshots. Keep only the derived preview of an
// immutable frame, never a whole response, actor permissions or design links.
// projectBoardLibraryCard detaches these values before returning to a caller.
const framePreviews = new WeakMap<DesignBoardFrame, Pick<DesignBoardFrame, 'htmlBytes' | 'previewMeta'>>();
const boardCoverDigests = new WeakMap<DesignBoardEntry, string | null>();
const BOARD_COVER_RENDER_VERSION = 'v2';
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_IEND_TRAILER = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);

function isValidPngBuffer(buf: Buffer | null | undefined): buf is Buffer {
  if (!buf || buf.length < 32) return false;
  if (!buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  // Verify trailing IEND chunk (allows at most a few trailing padding bytes if any, standard PNG ends directly with IEND+CRC)
  const tailStart = Math.max(8, buf.length - 16);
  return buf.indexOf(PNG_IEND_TRAILER, tailStart) >= 8;
}

export interface DesignBoardCoverHealth {
  degraded: boolean;
  consecutiveFailures: number;
  totalFailures: number;
  totalSuccesses: number;
  lastFailureAt?: string;
  lastFailureReason?: string;
  lastFailureBoardId?: string;
}

function computeBoardCoverDigest(board: DesignBoardEntry): string | undefined {
  const cached = boardCoverDigests.get(board);
  if (cached !== undefined) return cached ?? undefined;
  const target = pickBoardCoverTarget(board);
  if (target.kind === 'empty') {
    boardCoverDigests.set(board, null);
    return undefined;
  }
  const hasher = createHash('sha256');
  hasher.update(`${BOARD_COVER_RENDER_VERSION}:${target.kind}:`);
  const frames = target.kind === 'pair' ? [target.before, target.after] : [target.frame];
  for (const frame of frames) {
    hasher.update(
      `${frame.id}|${frame.code}|${Math.round(frame.width)}x${Math.round(frame.height)}|${frame.template ?? ''}|`,
    );
    hasher.update(resolveBoardFrameSrcDoc(frame));
    hasher.update('\n---\n');
  }
  const digest = hasher.digest('hex').slice(0, 16);
  boardCoverDigests.set(board, digest);
  return digest;
}

function summarizeFrameForLibrary(frame: DesignBoardFrame): DesignBoardFrame {
  const comments = frame.comments?.map(({ visualPatch: _patch, ...comment }) => comment);
  if (!frame.html) return { ...frame, comments, previewMeta: extractBoardFramePreviewMeta(frame) };
  let preview = framePreviews.get(frame);
  if (!preview) {
    preview = { htmlBytes: Buffer.byteLength(frame.html, 'utf8'), previewMeta: extractBoardFramePreviewMeta(frame) };
    framePreviews.set(frame, preview);
  }
  const { html: _omitted, ...rest } = frame;
  return { ...rest, comments, htmlBytes: preview.htmlBytes, htmlOmitted: true, previewMeta: preview.previewMeta };
}

function sanitizeBoardForClient(board: DesignBoardEntry): DesignBoardEntry {
  const clone = materializeBoardWithSheets(structuredClone(board), ensureBoardSheets(board), board.activeSheetId);
  if (clone.shares) {
    clone.shares = clone.shares.map(s => ({
      ...s,
      tokenHash: '',
    }));
  }
  return clone;
}

function sanitizeFramesForPublicShare(frames: readonly DesignBoardFrame[]): DesignBoardFrame[] {
  return frames.map(f => ({
    id: f.id,
    code: f.code,
    title: f.title,
    file: f.file,
    ...(f.order !== undefined ? { order: f.order } : {}),
    x: f.x,
    y: f.y,
    width: f.width,
    height: f.height,
    ...(f.template ? { template: f.template } : {}),
    ...(f.html ? { html: f.html } : {}),
    ...(f.compareGroup ? { compareGroup: f.compareGroup } : {}),
    ...(f.compareRole ? { compareRole: f.compareRole } : {}),
    ...(f.compareLabel ? { compareLabel: f.compareLabel } : {}),
    ...(f.votes?.length
      ? { votes: f.votes.map((v, idx) => ({ actorId: `voter-${idx + 1}`, label: v.label, votedAt: v.votedAt })) }
      : {}),
    ...(f.comments?.length
      ? {
          comments: f.comments.map((c, idx) => ({
            id: c.id,
            actorId: `reviewer-${idx + 1}`,
            label: c.label,
            body: c.body,
            createdAt: c.createdAt,
          })),
        }
      : {}),
  }));
}

function sanitizeBoardForPublicShare(board: DesignBoardEntry): DesignBoardEntry {
  const rawSheets = ensureBoardSheets(board);
  const publicSheets: DesignBoardSheet[] = rawSheets.map((s, idx) => ({
    id: s.id,
    title: s.title,
    order: idx + 1,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    defaultLayout: s.defaultLayout,
    deviceHint: s.deviceHint,
    ...(s.winnerFrameId ? { winnerFrameId: s.winnerFrameId } : {}),
    ...(s.notes?.length ? { notes: structuredClone(s.notes) } : {}),
    ...(s.edges?.length ? { edges: structuredClone(s.edges) } : {}),
    frames: sanitizeFramesForPublicShare(s.frames),
  }));
  const basePublic: DesignBoardEntry = {
    id: board.id,
    projectId: board.projectId,
    title: board.title,
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    author: { id: 'shared', label: board.author.label },
    defaultLayout: board.defaultLayout,
    deviceHint: board.deviceHint,
    activeSheetId: board.activeSheetId,
    frames: [],
  };
  return materializeBoardWithSheets(basePublic, publicSheets, board.activeSheetId);
}

function defaultStarterFrames(boardId: string): DesignBoardFrame[] {
  const prefix = boardId.toLowerCase();
  return [
    {
      id: `${prefix}-a`,
      code: '方案 A',
      title: '方向一：基准主方案',
      file: 'direction-a.html',
      x: 32,
      y: 204,
      width: 480,
      height: 400,
      template: 'cds-tree',
    },
    {
      id: `${prefix}-b`,
      code: '方案 B',
      title: '方向二：对照探索方案',
      file: 'direction-b.html',
      x: 540,
      y: 204,
      width: 480,
      height: 400,
      template: 'cds-lanes',
    },
  ];
}

function fingerprintPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex');
}

function hashShareToken(token: string): string {
  return createHash('sha256').update(`cds-board-share:${token}`).digest('hex');
}

let sharedChromiumPromise: Promise<Browser | null> | null = null;

async function renderWithOfflineChromium(
  board: DesignBoardEntry,
  options: { format: 'png' | 'pdf'; background: 'dots' | 'solid'; frameSelector?: string },
): Promise<Buffer | null> {
  try {
    if (!sharedChromiumPromise) {
      sharedChromiumPromise = import('playwright')
        .then(async pw => {
          const launchArgs = ['--no-sandbox', '--disable-dev-shm-usage'];
          if (process.env.CDS_CHROMIUM_PATH) {
            return pw.chromium.launch({ headless: true, executablePath: process.env.CDS_CHROMIUM_PATH, args: launchArgs });
          }
          try {
            return await pw.chromium.launch({ headless: true, args: launchArgs });
          } catch {
            return pw.chromium.launch({ headless: true, channel: 'chrome', args: launchArgs });
          }
        })
        .catch(() => null);
    }
    const browser = await sharedChromiumPromise;
    if (!browser || !browser.isConnected()) {
      sharedChromiumPromise = null;
      return null;
    }
    const rendered = renderBoardReviewDocumentHtml(board, options);
    const scaleFactor =
      options.format === 'png' ? (rendered.width * rendered.height > 2_400_000 ? 1 : 2) : 1;
    const context = await browser.newContext({
      viewport: { width: rendered.width, height: rendered.height },
      deviceScaleFactor: scaleFactor,
    });
    try {
      // Hard SSRF & external network block inside snapshot context while preserving inline data: and srcdoc about: frames
      await context.route('**/*', route => {
        const url = route.request().url();
        if (url.startsWith('data:') || url.startsWith('about:')) {
          return route.continue();
        }
        return route.abort();
      });
      const page = await context.newPage();
      await page.setContent(rendered.html, { waitUntil: 'load', timeout: 12_000 });
      await page.waitForTimeout(200);
      if (options.format === 'pdf') {
        const pdfBytes = await page.pdf({
          format: 'A4',
          landscape: true,
          printBackground: true,
        });
        return Buffer.from(pdfBytes);
      }
      const pngBytes = await page.screenshot({
        type: 'png',
        fullPage: true,
      });
      return Buffer.from(pngBytes);
    } finally {
      await context.close().catch(() => {});
    }
  } catch {
    return null;
  }
}

const DESIGN_INTAKE_KEY_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/;

function normalizeIntakeSegment(raw: string, fallback: string, maxLength?: number): string {
  let slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (maxLength && slug.length > maxLength) {
    slug = slug.slice(0, maxLength).replace(/-+$/g, '');
  }
  return slug || fallback;
}

function composePromotedDesignKey(
  board: DesignBoardEntry,
  target: DesignBoardFrame,
  explicitKey: unknown,
): string {
  if (typeof explicitKey === 'string' && explicitKey.trim()) {
    const candidate = explicitKey.trim().toLowerCase();
    if (candidate.length > 129 || !DESIGN_INTAKE_KEY_PATTERN.test(candidate)) {
      rejectPlanning(400, 'invalid_design_key', '设计接入标识须使用 module/draft 形式的小写字母、数字和连字符');
    }
    return candidate;
  }
  if (board.promotedDesignKey) return board.promotedDesignKey;
  const moduleSlug = normalizeIntakeSegment(board.scope?.moduleId || 'design-board', 'design-board', 64);
  const boardSlug = normalizeIntakeSegment(board.id, 'board', 28);
  const frameSlug =
    normalizeIntakeSegment(target.code, '', 18) ||
    normalizeIntakeSegment(target.id, 'frame', 18);
  const draftSlug = normalizeIntakeSegment(`${boardSlug}-${frameSlug}`, boardSlug, 48);
  const composed = `${moduleSlug}/${draftSlug}`;
  if (composed.length > 129 || !DESIGN_INTAKE_KEY_PATTERN.test(composed)) {
    rejectPlanning(400, 'invalid_design_key', '设计接入标识须使用 module/draft 形式的小写字母、数字和连字符');
  }
  return composed;
}

function buildBriefPromotionInput(
  board: DesignBoardEntry,
  target: DesignBoardFrame,
  designKey: string,
  rawTitle: unknown,
  rawRequestId: unknown,
  revision: number,
  options?: { sheetId?: string; capturedAt?: string; boardRevision?: number },
): PendingBriefPromotion {
  const linkedNote = (board.notes ?? []).find(n => n.linkedFrameId === target.id);
  const fallbackTitle = `${board.title} · 拍板方案 ${target.code}（${target.title}）`.slice(0, 180).trim();
  const reqTitle =
    typeof rawTitle === 'string' && rawTitle.trim()
      ? planningText(rawTitle, '设计需求标题', 180)
      : planningText(fallbackTitle || board.title.slice(0, 180), '设计需求标题', 180);
  const resolvedSheetId = options?.sheetId || board.activeSheetId || 'sheet-1';
  const resolvedBoardRevision = options?.boardRevision ?? board.revision ?? 1;
  const resolvedCapturedAt = options?.capturedAt || board.updatedAt || new Date().toISOString();
  const sourceAnchor = buildDesignSourceAnchor({
    boardId: board.id,
    sheetId: resolvedSheetId,
    frameId: target.id,
    frameCode: target.code,
    frameTitle: target.title,
    boardRevision: resolvedBoardRevision,
    handoffRevision: revision,
    capturedAt: resolvedCapturedAt,
    width: target.width,
    height: target.height,
    html: resolveBoardFrameSrcDoc(target),
  });
  const reqBody = planningText(
    [
      `由设计草稿 ${board.id}（${board.title}）拍板选定画框 ${target.code} · ${target.title}（${target.width}×${target.height}，文件 ${target.file}）转入正式结构化设计稿需求。`,
      `关联草稿: ${board.id}`,
      `选定快照 R${revision} · 源锚点指纹 ${sourceAnchor.htmlSha256.slice(0, 12)} · ${target.comments?.filter(c => c.visualPatch).length ?? 0} 条微调。先读原画框、完整批注和设计意图，保留既有设计标识 ${designKey}。`,
      `cdscli design draft pull ${board.id} --handoff ${revision}`,
      ...(linkedNote?.definition ? [`方案定义：${linkedNote.definition}`] : []),
      ...(linkedNote?.approach ? [`实现做法：${linkedNote.approach}`] : []),
      ...(linkedNote?.tradeoff ? [`已知取舍：${linkedNote.tradeoff}`] : []),
      `查看草稿当前内容（可能已有后续改动）可用 cdscli design draft pull ${board.id} --frame ${target.code}`,
    ]
      .join('\n')
      .slice(0, 8_000),
    '设计需求说明',
    8_000,
  );
  const trimmedRequestId = typeof rawRequestId === 'string' && rawRequestId.trim() ? rawRequestId.trim() : '';
  const digestSource = trimmedRequestId
    ? `req:${board.id}:${target.id}:${designKey}:${trimmedRequestId}`
    : `rev:${board.id}:${target.id}:${designKey}:${board.revision ?? 1}`;
  const briefRequestId = `bpr-${createHash('sha256').update(digestSource).digest('hex').slice(0, 32)}`;
  return {
    requestId: briefRequestId,
    boardId: board.id,
    frameCode: target.code,
    designKey,
    title: reqTitle,
    requirements: reqBody,
    scope: board.scope,
    sourceAnchor,
  };
}

function allocateUniqueSheetId(
  existingSheets: readonly DesignBoardSheet[],
  preferred?: unknown,
): string {
  const used = new Set(existingSheets.map(s => s.id.toLowerCase()));
  const raw =
    typeof preferred === 'string' && preferred.trim()
      ? preferred.trim().replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 48)
      : '';
  const base = raw || `sheet-${existingSheets.length + 1}`;
  if (!used.has(base.toLowerCase())) return base;
  let seq = 2;
  while (seq < 200) {
    const candidate = `${base}-${seq}`;
    if (!used.has(candidate.toLowerCase())) return candidate;
    seq += 1;
  }
  return `sheet-${randomBytes(3).toString('hex')}`;
}

function resolveTargetSheetIndex(
  boardId: string,
  sheets: readonly DesignBoardSheet[],
  rawSheetId: unknown,
  activeSheetId?: string,
): number {
  if (typeof rawSheetId === 'string' && rawSheetId.trim()) {
    const sel = rawSheetId.trim();
    const lower = sel.toLowerCase();
    const byId = sheets.findIndex(s => s.id.toLowerCase() === lower);
    if (byId >= 0) return byId;
    if (/^[1-9][0-9]*$/.test(sel)) {
      const orderNum = Number(sel);
      const byOrder = sheets.findIndex((s, idx) => (s.order || idx + 1) === orderNum);
      if (byOrder >= 0) return byOrder;
    }
    const byTitle = sheets.findIndex(s => s.title.trim().toLowerCase() === lower);
    if (byTitle >= 0) return byTitle;
    rejectPlanning(404, 'board_sheet_not_found', `草稿 ${boardId} 中未找到纸张 ${sel}`);
  }
  const activeIdx = activeSheetId ? sheets.findIndex(s => s.id === activeSheetId) : -1;
  return activeIdx >= 0 ? activeIdx : 0;
}

function sanitizeIncomingSheetFramesAndNotes(
  rawFramesInput: readonly unknown[],
  defaultLayout: DesignBoardLayoutMode,
  prevFrames?: readonly DesignBoardFrame[],
  rawNotesInput?: readonly unknown[],
  rawEdgesInput?: unknown,
  shouldArrange: boolean | 'auto' = 'auto',
): {
  frames: DesignBoardFrame[];
  notes?: DesignBoardNote[];
  edges?: DesignBoardEdge[];
} {
  if (rawFramesInput.length > MAX_BOARD_FRAMES) {
    rejectPlanning(422, 'board_too_many_frames', `单张纸张最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
  }
  const prevByCode = new Map((prevFrames ?? []).map(f => [f.code.toLowerCase(), f]));
  const prevById = new Map((prevFrames ?? []).map(f => [f.id, f]));
  const usedIds = new Set<string>();
  let frames = rawFramesInput.map((raw, idx) => {
    const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
    const prev =
      (typeof obj.id === 'string' ? prevById.get(obj.id) : undefined) ??
      (typeof obj.code === 'string' ? prevByCode.get(obj.code.trim().toLowerCase()) : undefined);
    const sanitized = sanitizeFrame(raw, idx, prev);
    let finalId = sanitized.id;
    let seq = 2;
    while (usedIds.has(finalId)) {
      finalId = `${sanitized.id}-${seq}`;
      seq += 1;
    }
    usedIds.add(finalId);
    return finalId === sanitized.id ? sanitized : { ...sanitized, id: finalId };
  });

  let notes: DesignBoardNote[] | undefined;
  if (rawNotesInput) {
    if (rawNotesInput.length > MAX_BOARD_NOTES) {
      rejectPlanning(422, 'board_too_many_notes', `单张纸张最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
    }
    notes = rawNotesInput.map((n, idx) => sanitizeNote(n, idx));
  }
  let edges = sanitizeEdges(rawEdgesInput);

  const inlineNotes: DesignBoardNote[] = notes ? [...notes] : [];
  const inlineEdges: DesignBoardEdge[] = edges ? [...edges] : [];
  let addedInlineNotes = false;
  for (let idx = 0; idx < rawFramesInput.length; idx += 1) {
    const rawItem = rawFramesInput[idx];
    if (!rawItem || typeof rawItem !== 'object') continue;
    const itemObj = rawItem as Record<string, unknown>;
    const targetFrame = frames[idx]!;
    if (itemObj.note && typeof itemObj.note === 'object') {
      if (inlineNotes.length >= MAX_BOARD_NOTES) {
        rejectPlanning(422, 'board_too_many_notes', `单张纸张最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
      }
      const noteObj = itemObj.note as Record<string, unknown>;
      const noteHeight = Number.isFinite(Number(noteObj.height)) ? Math.round(Number(noteObj.height)) : 156;
      inlineNotes.push(
        sanitizeNote(
          {
            ...noteObj,
            title:
              typeof noteObj.title === 'string' && noteObj.title.trim()
                ? noteObj.title
                : `${targetFrame.code} · ${targetFrame.title}`,
            x: targetFrame.x,
            y: targetFrame.y - noteHeight - 16,
            width: targetFrame.width,
            height: noteHeight,
            linkedFrameId: targetFrame.id,
          },
          inlineNotes.length,
        ),
      );
      addedInlineNotes = true;
    }
    if (typeof itemObj.connectFrom === 'string' && itemObj.connectFrom.trim()) {
      const rawFrom = itemObj.connectFrom.trim();
      const fromSel = rawFrom.toLowerCase();
      const sourceFrame = frames.find(f => f.id.toLowerCase() === fromSel || f.code.toLowerCase() === fromSel);
      if (!sourceFrame) {
        rejectPlanning(400, 'board_edge_source_not_found', `未找到连线起点画框: ${rawFrom}`);
      }
      if (sourceFrame.id === targetFrame.id) {
        rejectPlanning(400, 'board_edge_self_loop', `画框不能连线指向自身: ${rawFrom}`);
      }
      const exists = inlineEdges.some(e => e.fromNode === sourceFrame.id && e.toNode === targetFrame.id);
      if (!exists) {
        if (inlineEdges.length >= MAX_BOARD_EDGES) {
          rejectPlanning(400, 'board_edge_limit_exceeded', `单张纸张最多支持 ${MAX_BOARD_EDGES} 条流程连线`);
        }
        inlineEdges.push({
          id: `edge-${sourceFrame.code}-${targetFrame.code}`.replace(/[^a-zA-Z0-9_-]/g, '-'),
          fromNode: sourceFrame.id,
          toNode: targetFrame.id,
          ...(typeof itemObj.edgeLabel === 'string' && itemObj.edgeLabel.trim()
            ? { label: itemObj.edgeLabel.trim().slice(0, 48) }
            : {}),
        });
      }
    }
  }
  if (inlineNotes.length > 0) notes = inlineNotes;
  if (inlineEdges.length > 0) edges = inlineEdges;

  const unpositionedFlags = rawFramesInput.map((r, idx) => {
    if (!r || typeof r !== 'object') return true;
    const obj = r as Record<string, unknown>;
    if (obj.x !== undefined || obj.y !== undefined) return false;
    const prev =
      (typeof obj.id === 'string' ? prevById.get(obj.id) : undefined) ??
      (typeof obj.code === 'string' ? prevByCode.get(obj.code.trim().toLowerCase()) : undefined);
    return !prev;
  });
  const anyUnpositioned = unpositionedFlags.some(Boolean);
  const allUnpositioned = unpositionedFlags.every(Boolean);

  // 若部分画框显式给了坐标、部分画框漏传 x/y，仅给漏传画框分配下一个无重叠槽位，绝不改写已提供坐标的画框
  if (frames.length > 1 && anyUnpositioned && !allUnpositioned) {
    const hasLinked = Boolean(notes?.some(n => n.linkedFrameId));
    const placed: DesignBoardFrame[] = frames.filter((_, idx) => !unpositionedFlags[idx]);
    frames = frames.map((frame, idx) => {
      if (!unpositionedFlags[idx]) return frame;
      const slot = computeNextGridFramePosition(
        placed,
        { width: frame.width, height: frame.height },
        hasLinked,
        defaultLayout,
      );
      const updatedFrame = { ...frame, x: slot.x, y: slot.y };
      placed.push(updatedFrame);
      return updatedFrame;
    });
    if (notes?.length) {
      notes = alignNotesToFrames(frames, notes);
    }
  }

  const pathologicalCoords =
    shouldArrange === 'auto' &&
    !frames.some(f => f.manualPos) &&
    hasPathologicalAgentCoordinates(frames, defaultLayout);
  if (
    frames.length > 0 &&
    (shouldArrange === true ||
      pathologicalCoords ||
      (shouldArrange === 'auto' && allUnpositioned && (frames.length > 1 || addedInlineNotes)))
  ) {
    const hasLinked = Boolean(notes?.some(n => n.linkedFrameId));
    frames = arrangeBoardFrames(frames, defaultLayout, hasLinked, notes);
    if (notes?.length) {
      notes = alignNotesToFrames(frames, notes);
    }
  }
  return {
    frames,
    ...(notes?.length ? { notes } : {}),
    ...(edges?.length ? { edges } : {}),
  };
}

function allocateUniqueFrameCode(rawCode: string, existingFrames: readonly DesignBoardFrame[]): string {
  const trimmed = rawCode.trim().slice(0, 32) || '1a';
  if (!existingFrames.some(f => f.code.toLowerCase() === trimmed.toLowerCase())) {
    return trimmed;
  }
  let n = 2;
  while (true) {
    const suffix = `-${n}`;
    const candidate = `${trimmed.slice(0, Math.max(1, 32 - suffix.length))}${suffix}`;
    if (!existingFrames.some(f => f.code.toLowerCase() === candidate.toLowerCase())) {
      return candidate;
    }
    n += 1;
  }
}

function sanitizeAppliedCanvasResult(
  applied: ReturnType<typeof applyJsonCanvasDocument>,
  prevFrames: readonly DesignBoardFrame[],
  prevNotes: readonly DesignBoardNote[] | undefined,
): {
  frames: DesignBoardFrame[];
  notes?: DesignBoardNote[];
  edges?: DesignBoardEdge[];
  winnerFrameId?: string;
} {
  if (applied.frames.length > MAX_BOARD_FRAMES) {
    rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
  }
  const idMap = new Map<string, string>();
  const usedNodeIds = new Set<string>();
  const prevFramesById = new Map(prevFrames.map(f => [f.id, f]));
  const frames = applied.frames.map((item, idx) => {
    const sanitized = sanitizeFrame(item, idx, prevFramesById.get(item.id));
    let finalId = sanitized.id;
    let seq = 2;
    while (usedNodeIds.has(finalId)) {
      const suffix = `-${seq}`;
      finalId = `${sanitized.id.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
      seq += 1;
    }
    usedNodeIds.add(finalId);
    if (item.id) idMap.set(item.id, finalId);
    return finalId === sanitized.id ? sanitized : { ...sanitized, id: finalId };
  });

  const resolveMappedId = (rawRef: string) =>
    idMap.get(rawRef) ?? idMap.get(rawRef.replace(/[^a-zA-Z0-9_-]/g, '-')) ?? rawRef;

  let notes: DesignBoardNote[] | undefined;
  if (applied.notes) {
    if (applied.notes.length > MAX_BOARD_NOTES) {
      rejectPlanning(422, 'board_too_many_notes', `单张画板最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
    }
    const prevNotesById = new Map((prevNotes ?? []).map(n => [n.id, n]));
    notes = applied.notes.map((n, idx) => {
      const sanitized = sanitizeNote(n, idx, prevNotesById.get(n.id));
      let finalId = sanitized.id;
      let seq = 2;
      while (usedNodeIds.has(finalId)) {
        const suffix = `-${seq}`;
        finalId = `${sanitized.id.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
        seq += 1;
      }
      usedNodeIds.add(finalId);
      if (n.id) idMap.set(n.id, finalId);
      const mappedFrameId = sanitized.linkedFrameId ? resolveMappedId(sanitized.linkedFrameId) : undefined;
      return {
        ...sanitized,
        id: finalId,
        ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
      };
    });
  }

  const remappedRawEdges = applied.edges?.map(e => ({
    ...e,
    fromNode: resolveMappedId(e.fromNode),
    toNode: resolveMappedId(e.toNode),
  }));
  const edges = sanitizeEdges(remappedRawEdges);
  const winnerFrameId = applied.winnerFrameId ? resolveMappedId(applied.winnerFrameId) : undefined;
  return { frames, notes, edges, winnerFrameId };
}

export class DesignBoardService {
  private readonly cache = new Map<string, BoardProjectState>();
  private readonly coldLoads = new Map<string, Promise<BoardProjectState>>();
  private readonly ephemeralShareSecret = randomBytes(32);
  private readonly coverMemCache = new Map<string, Buffer>();
  private readonly coverInFlight = new Map<string, Promise<Buffer | null>>();
  private coverActiveCount = 0;
  private readonly coverWaitQueue: Array<() => void> = [];
  private coverDiskPrunePending = false;
  private coverConsecutiveFailures = 0;
  private coverTotalFailures = 0;
  private coverTotalSuccesses = 0;
  private coverLastFailureAt?: string;
  private coverLastFailureReason?: string;
  private coverLastFailureBoardId?: string;

  constructor(
    private readonly store: DesignBoardStore = new InMemoryBoardRevisionStore(),
    private readonly deps: {
      now?: () => Date;
      readDesigns?: (projectId: string, actor: DesignActor) => Promise<DesignEntry[]>;
      allowedAgentFolders?: (projectId: string, actor: DesignActor) => Promise<Set<string>>;
      knownProjects?: () => string[];
      /** 解析同仓联合项目组（返回 [canonicalProjectId, ...siblingProjectIds]，画板仅占主槽位存储且全组共享） */
      resolveJointProjectIds?: (projectId: string) => string[];
      promoteBrief?: (
        projectId: string,
        actor: DesignActor,
        input: {
          requestId: string;
          boardId: string;
          frameCode: string;
          designKey: string;
          title: string;
          requirements: string;
          scope?: DesignScope;
          sourceAnchor?: DesignSourceAnchor;
        },
      ) => Promise<unknown>;
      renderSnapshot?: (
        board: DesignBoardEntry,
        options: { format: 'png' | 'pdf'; background: 'dots' | 'solid'; frameSelector?: string; coverMode?: boolean },
      ) => Promise<Buffer | null>;
      /** 可选：草稿真实封面 PNG 磁盘缓存目录 */
      coverCacheDir?: string;
      /** 可选：服务端诊断事件日志（记录真实封面降级与故障原因） */
      serverEventLogStore?: ServerEventLogSink | null;
    } = {},
  ) {}

  getCoverHealth(): DesignBoardCoverHealth {
    return {
      degraded: this.coverConsecutiveFailures >= 2,
      consecutiveFailures: this.coverConsecutiveFailures,
      totalFailures: this.coverTotalFailures,
      totalSuccesses: this.coverTotalSuccesses,
      ...(this.coverLastFailureAt ? { lastFailureAt: this.coverLastFailureAt } : {}),
      ...(this.coverLastFailureReason ? { lastFailureReason: this.coverLastFailureReason } : {}),
      ...(this.coverLastFailureBoardId ? { lastFailureBoardId: this.coverLastFailureBoardId } : {}),
    };
  }

  private recordCoverDegradation(
    projectId: string,
    boardId: string,
    digest: string,
    reason: string,
  ): void {
    const nowIso = this.nowIso();
    this.coverConsecutiveFailures += 1;
    this.coverTotalFailures += 1;
    this.coverLastFailureAt = nowIso;
    this.coverLastFailureReason = reason;
    this.coverLastFailureBoardId = boardId;
    console.warn('[design-board-cover] cover render degraded', {
      projectId,
      boardId,
      digest,
      reason,
      consecutiveFailures: this.coverConsecutiveFailures,
    });
    this.deps.serverEventLogStore?.record({
      category: 'system',
      severity: this.coverConsecutiveFailures >= 2 ? 'error' : 'warn',
      source: 'design-board-cover',
      action: 'design-board.cover-degraded',
      message: `草稿 ${boardId} 真实封面渲染降级为 Editorial 兜底（${reason}，连续失败 ${this.coverConsecutiveFailures} 次）`,
      details: {
        projectId,
        boardId,
        digest,
        reason,
        consecutiveFailures: this.coverConsecutiveFailures,
        totalFailures: this.coverTotalFailures,
      },
    });
  }

  private nowIso(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  private jointGroupOf(projectId: string): { canonicalId: string; siblingIds: string[] } {
    const raw = (this.deps.resolveJointProjectIds?.(projectId) ?? [projectId]).filter(Boolean);
    const unique = raw.length ? [...new Set(raw)] : [projectId];
    return { canonicalId: unique[0]!, siblingIds: unique.slice(1) };
  }

  private async loadSingleStore(storeProjectId: string): Promise<BoardProjectState> {
    const base = this.cache.get(storeProjectId);
    if (base) return this.readHistory(storeProjectId, base);
    const pending = this.coldLoads.get(storeProjectId);
    if (pending) {
      // The first caller may already have passed the last row of its cursor.
      const snapshot = await pending;
      return this.readHistory(storeProjectId, this.cache.get(storeProjectId) ?? snapshot);
    }
    const load = this.readHistory(storeProjectId);
    this.coldLoads.set(storeProjectId, load);
    try {
      return await load;
    } finally {
      this.coldLoads.delete(storeProjectId);
    }
  }

  private async load(projectId: string): Promise<BoardProjectState> {
    const { canonicalId, siblingIds } = this.jointGroupOf(projectId);
    let primary = await this.loadSingleStore(canonicalId);
    if (!siblingIds.length) return primary;

    const loadSiblingsAndMerge = async (currentPrimary: BoardProjectState) => {
      const mergedBoards = new Map(currentPrimary.boards);
      const mergedLocations = new Map(currentPrimary.boardCommitLocations);
      const mergedRequests = new Map(currentPrimary.requests);
      const deleted = currentPrimary.deletedBoardIds ?? new Set<string>();
      const pendingCanonicalBackfills: Array<{ sibId: string; board: DesignBoardEntry }> = [];
      for (const sibId of siblingIds) {
        const sibState = await this.loadSingleStore(sibId);
        for (const [reqKey, reqVal] of sibState.requests) {
          if (!mergedRequests.has(reqKey)) {
            mergedRequests.set(
              reqKey,
              reqVal.result.commitRevision && !reqVal.result.commitStoreProjectId
                ? { ...reqVal, result: { ...reqVal.result, commitStoreProjectId: sibId } }
                : reqVal,
            );
          }
        }
        for (const [bid, sibBoard] of sibState.boards) {
          if (deleted.has(bid)) continue;
          const cur = mergedBoards.get(bid);
          if (!cur || sibBoard.updatedAt > cur.updatedAt) {
            const hydratedSibBoard: DesignBoardEntry = sibBoard.versions?.some(v => !v.storeProjectId)
              ? {
                  ...sibBoard,
                  versions: sibBoard.versions.map(v =>
                    v.storeProjectId ? v : { ...v, storeProjectId: sibId },
                  ),
                }
              : sibBoard;
            mergedBoards.set(bid, hydratedSibBoard);
            const sibLoc = sibState.boardCommitLocations?.get(bid);
            if (sibLoc) mergedLocations.set(bid, sibLoc);
            const primaryBoard = currentPrimary.boards.get(bid);
            if (!primaryBoard || sibBoard.updatedAt > primaryBoard.updatedAt) {
              pendingCanonicalBackfills.push({ sibId, board: hydratedSibBoard });
            }
          }
        }
      }
      return {
        state: {
          revision: currentPrimary.revision,
          boards: mergedBoards,
          requests: mergedRequests,
          deletedBoardIds: deleted,
          boardCommitLocations: mergedLocations,
        } satisfies BoardProjectState,
        pendingCanonicalBackfills,
      };
    };

    const firstPass = await loadSiblingsAndMerge(primary);
    if (firstPass.pendingCanonicalBackfills.length > 0 && canonicalId.startsWith('repo:')) {
      let nextRev = primary.revision;
      let primaryChanged = false;
      for (const item of firstPass.pendingCanonicalBackfills) {
        const migKey = `slot-migrate:${item.sibId}:${item.board.id}:${item.board.revision ?? 1}:${item.board.updatedAt}`;
        if (primary.requests.has(migKey)) continue;
        const migCommit: DesignBoardCommit = {
          projectId: canonicalId,
          revision: nextRev + 1,
          request: {
            key: migKey,
            fingerprint: fingerprintPayload({ sibId: item.sibId, boardId: item.board.id, rev: item.board.revision ?? 1 }),
            result: {
              type: 'board.slot-migrate',
              boardId: item.board.id,
              frameCount: item.board.frames.length,
            },
          },
          board: structuredClone(item.board),
        };
        if (await this.store.append(migCommit)) {
          nextRev += 1;
          primaryChanged = true;
        } else {
          primary = await this.loadSingleStore(canonicalId);
          nextRev = primary.revision;
          primaryChanged = true;
        }
      }
      if (primaryChanged) {
        primary = await this.loadSingleStore(canonicalId);
        return (await loadSiblingsAndMerge(primary)).state;
      }
    }
    return firstPass.state;
  }

  private async readHistory(projectId: string, base?: BoardProjectState): Promise<BoardProjectState> {
    let next: BoardProjectState;
    if (!base && this.store.readCurrent) {
      next = await this.store.readCurrent(projectId);
    } else {
      const commits = await this.store.read(projectId, base?.revision ?? 0);
      if (base && !commits.length) return this.cache.get(projectId) ?? base;
      // Never edit the snapshot an in-flight writer used to choose its revision.
      next = {
        revision: base?.revision ?? 0,
        boards: new Map(base?.boards),
        requests: new Map(base?.requests),
        deletedBoardIds: new Set(base?.deletedBoardIds),
        boardCommitLocations: new Map(base?.boardCommitLocations),
      };
      for (const commit of commits) {
        if (commit.projectId !== projectId || commit.revision !== next.revision + 1) {
          throw new Error('Board revision history is inconsistent');
        }
        next.revision = commit.revision;
        if (commit.request?.key) next.requests.set(commit.request.key, commit.request);
        if (commit.deletedBoardId) {
          next.boards.delete(commit.deletedBoardId);
          next.boardCommitLocations!.delete(commit.deletedBoardId);
          next.deletedBoardIds!.add(commit.deletedBoardId);
        } else if (commit.board) {
          const loadedBoard =
            Array.isArray(commit.board.sheets) && commit.board.sheets.length > 0
              ? materializeBoardWithSheets(commit.board, ensureBoardSheets(commit.board), commit.board.activeSheetId)
              : commit.board;
          next.boards.set(commit.board.id, loadedBoard);
          next.boardCommitLocations!.set(commit.board.id, {
            storeProjectId: projectId,
            commitRevision: commit.revision,
          });
          next.deletedBoardIds!.delete(commit.board.id);
        }
      }
      // Only copy surviving new boards. Unchanged boards are immutable between revisions.
      for (const [id, board] of next.boards) {
        if (base?.boards.get(id) !== board) next.boards.set(id, structuredClone(board));
      }
    }
    const current = this.cache.get(projectId);
    if (current && current.revision >= next.revision) return current;
    this.cache.set(projectId, next);
    return next;
  }

  private async mutate(
    projectId: string,
    actor: DesignActor,
    rawRequestId: unknown,
    payload: unknown,
    apply: (state: BoardProjectState, now: string, storeProjectId: string) => Promise<{
      result: DesignBoardReceiptResult;
      board?: DesignBoardEntry;
      deletedBoardId?: string;
      pendingBriefPromotion?: PendingBriefPromotion;
    }> | {
      result: DesignBoardReceiptResult;
      board?: DesignBoardEntry;
      deletedBoardId?: string;
      pendingBriefPromotion?: PendingBriefPromotion;
    },
    options?: {
      requestNamespace?: string;
      fingerprintOverride?: string;
    },
  ): Promise<{
    projectId: string;
    reused: boolean;
    board?: DesignBoardEntry;
    result: DesignBoardReceiptResult;
    pendingBriefPromotion?: PendingBriefPromotion;
  }> {
    const requestId =
      typeof rawRequestId === 'string' && rawRequestId.trim()
        ? rawRequestId.trim().slice(0, 120)
        : randomUUID();
    const namespacePrefix = options?.requestNamespace ? `${options.requestNamespace}:` : '';
    const requestKey = `${namespacePrefix}${actor.id}:${requestId}`;
    const fingerprint = options?.fingerprintOverride ?? fingerprintPayload(payload);

    const { canonicalId: storeProjectId } = this.jointGroupOf(projectId);
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.load(projectId);
      const prior = state.requests.get(requestKey);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          rejectPlanning(409, 'board_request_conflict', '同一 requestId 不能用于不同画板写入参数');
        }
        const savedBoard = state.boards.get(prior.result.boardId);
        checkDraftTarget(actor, projectId, savedBoard);
        return {
          projectId,
          reused: true,
          ...(savedBoard ? { board: sanitizeBoardForClient(savedBoard) } : {}),
          result: prior.result,
          ...(prior.pendingBriefPromotion ? { pendingBriefPromotion: prior.pendingBriefPromotion } : {}),
        };
      }

      const now = this.nowIso();
      const next = await apply(state, now, storeProjectId);
      const normalizedProjectId = next.board
        ? next.board.projectId.startsWith('repo:')
          ? projectId
          : next.board.projectId
        : undefined;
      // Avoid 2x active-sheet HTML duplication in persisted MongoDB/file commits:
      // sheets[] already stores every sheet's full frames/notes/edges, while loadSingleStore & sanitizeBoardForClient re-materialize root fields.
      const boardToPersist = next.board
        ? Array.isArray(next.board.sheets) && next.board.sheets.length > 0
          ? {
              ...next.board,
              projectId: normalizedProjectId!,
              notes: undefined,
              edges: undefined,
              frames: [],
            }
          : {
              ...next.board,
              projectId: normalizedProjectId!,
            }
        : undefined;
      if (boardToPersist) {
        const boardJsonBytes = Buffer.byteLength(JSON.stringify(boardToPersist), 'utf8');
        if (boardJsonBytes > MAX_BOARD_TOTAL_BYTES) {
          rejectPlanning(
            413,
            'board_total_size_exceeded',
            `单张画板聚合体积超出 ${Math.round(MAX_BOARD_TOTAL_BYTES / (1024 * 1024))} MiB 单文档存储上限，请精简内联资源或拆分至新画板`,
          );
        }
      }
      const commit: DesignBoardCommit = {
        projectId: storeProjectId,
        revision: state.revision + 1,
        request: {
          key: requestKey,
          fingerprint,
          result: next.result,
          ...(next.pendingBriefPromotion ? { pendingBriefPromotion: next.pendingBriefPromotion } : {}),
        },
        ...(boardToPersist ? { board: boardToPersist } : {}),
        ...(next.deletedBoardId ? { deletedBoardId: next.deletedBoardId } : {}),
      };
      checkDraftTarget(actor, projectId, boardToPersist);
      if (await this.store.append(commit)) {
        await this.loadSingleStore(storeProjectId);
        return {
          projectId,
          reused: false,
          ...(boardToPersist ? { board: sanitizeBoardForClient(boardToPersist) } : {}),
          result: next.result,
          ...(next.pendingBriefPromotion ? { pendingBriefPromotion: next.pendingBriefPromotion } : {}),
        };
      }
    }
    throw new PlanningError(503, 'board_busy', '自由画板写入繁忙，请沿用原 requestId 重试');
  }

  /** Resolve the actual target before a person approves. Never follow a changed topic after approval. */
  async draftTarget(projectId: string, topicKey: string, title: string): Promise<import('../types.js').DraftTask> {
    const state = await this.load(projectId);
    const matches = [...state.boards.values()].filter(b => normalizeDraftTopicKey(b.topicKey) === topicKey);
    const board = matches[0];
    if (matches.length > 1 || (board && (board.projectId !== projectId || board.visibility === 'personal'))) {
      rejectPlanning(409, 'draft_target_ambiguous', '无法唯一确定本项目的团队草稿，请先核实目标草稿。');
    }
    return {
      title, topicKey, boardId: board?.id ?? generateBoardId(state.boards),
      ...(board ? { existing: { title: board.title, createdAt: board.createdAt } } : {}),
    };
  }

  async list(
    projectId: string,
    actor: DesignActor,
    options?: { summary?: boolean; designs?: readonly DesignEntry[] },
  ): Promise<DesignBoardEntry[]> {
    requireRead(actor);
    const state = await this.load(projectId);
    if (!state.boards.size) return [];
    const ordered = [...state.boards.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .map(board => {
        if (!options?.summary) return sanitizeBoardForClient(board);
        const projected = projectBoardLibraryCard(board, summarizeFrameForLibrary);
        const coverDigest = computeBoardCoverDigest(board);
        return coverDigest ? { ...projected, coverDigest } : projected;
      });
    const designs =
      options?.designs ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    const attached = attachBoardDesignReferences(ordered, designs);
    return attached.filter(board => isBoardVisibleInActorList(board, actor));
  }

  async get(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    designs?: readonly DesignEntry[],
    rawVersion?: unknown,
    rawSheetId?: unknown,
  ): Promise<DesignBoardEntry> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    if (rawVersion !== undefined && rawVersion !== null && rawVersion !== '') {
      const snap = await this.getVersionSnapshot(projectId, actor, boardId, rawVersion, designs);
      return snap.board;
    }
    const state = await this.load(projectId);
    const found = state.boards.get(boardId);
    if (!found) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
    checkDraftTarget(actor, projectId, found);
    let clientBoard = sanitizeBoardForClient(found!);
    if (typeof rawSheetId === 'string' && rawSheetId.trim()) {
      const sheets = ensureBoardSheets(clientBoard);
      const sheetIdx = resolveTargetSheetIndex(boardId, sheets, rawSheetId, clientBoard.activeSheetId);
      clientBoard = projectBoardSheetView(clientBoard, sheets[sheetIdx]!.id);
    }
    const knownDesigns =
      designs ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    return attachBoardDesignReferences([clientBoard], knownDesigns)[0];
  }

  async create(
    projectId: string,
    actor: DesignActor,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    dedupedByTopic?: boolean;
    board: DesignBoardEntry;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (actor.draftTask) {
      const allowed = new Set(['title', 'topicKey', 'requestId', 'sheetTitle', 'frames', 'arrangeLayout',
        'defaultLayout', 'dcHtml', 'fileName', 'zipBase64', 'empty', 'reuseExisting', 'scope']);
      if (body.title !== actor.draftTask.title || normalizeDraftTopicKey(body.topicKey) !== actor.draftTask.topicKey
        || body.reuseExisting === false || Object.keys(body).some(key => !allowed.has(key))) {
        rejectPlanning(403, 'draft_task_scope', '请仅创建或续改申请中指定的草稿。');
      }
    }
    let zipParsed: Awaited<ReturnType<typeof parseBoardZipBytes>> | undefined;
    if (typeof body.zipBase64 === 'string' && body.zipBase64.trim()) {
      const zipBuf = Buffer.from(body.zipBase64.trim(), 'base64');
      if (zipBuf.length > 4 * 1024 * 1024) {
        rejectPlanning(413, 'board_zip_too_large', '导入的草稿 ZIP 包不得超过 4 MiB');
      }
      try {
        zipParsed = await parseBoardZipBytes(new Uint8Array(zipBuf));
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.startsWith('ZIP_UNCOMPRESSED_TOO_LARGE:') || msg.startsWith('ZIP_TOO_MANY_ENTRIES:')) {
          rejectPlanning(413, 'board_zip_too_large', '导入的草稿 ZIP 包解压后体积或条目数超出安全上限');
        }
        rejectPlanning(400, 'invalid_board_zip', msg || '无法解析导入的草稿 ZIP 包');
      }
      for (const f of zipParsed!.frames) {
        if (f.html) checkNoSecretInHtml(f.html);
      }
    }

    const preAllowedFolders =
      actor.kind === 'agent' && typeof body.group === 'string' && body.group.trim() && this.deps.allowedAgentFolders
        ? await this.deps.allowedAgentFolders(projectId, actor).catch(() => new Set<string>())
        : undefined;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];

    const receipt = await this.mutate(projectId, actor, body.requestId, body, (state, now, storeProjectId) => {
      const requestedId = typeof body.id === 'string' && body.id.trim() ? normalizeBoardId(body.id) : undefined;
      if (requestedId && state.boards.has(requestedId)) {
        rejectPlanning(409, 'board_already_exists', `设计草稿 ${requestedId} 已存在`);
      }

      const topicKey = normalizeDraftTopicKey(body.topicKey);
      const allowReuse = !requestedId && body.forceNew !== true && body.reuseExisting !== false;

      let importedFrames: DesignBoardFrame[] | undefined = zipParsed?.frames;
      let importedTitle: string | undefined = zipParsed?.title;
      let importedNotes: DesignBoardNote[] | undefined = zipParsed?.notes;
      let importedEdges: DesignBoardEdge[] | undefined = zipParsed?.edges;
      let importedWinnerId: string | undefined = zipParsed?.winnerFrameId;

      const provisionalId = actor.draftTask?.boardId ?? requestedId ?? generateBoardId(state.boards);
      if (!importedFrames && typeof body.dcHtml === 'string' && body.dcHtml.trim()) {
        checkNoSecretInHtml(body.dcHtml);
        const parsed = parsePortableDcHtml(
          body.dcHtml,
          typeof body.fileName === 'string' ? body.fileName : `${provisionalId}.dc.html`,
        );
        importedFrames = parsed.frames;
        importedTitle = parsed.title;
        importedNotes = parsed.notes;
        importedEdges = parsed.edges;
        importedWinnerId = parsed.winnerFrameId;
      }

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? planningText(body.title, '草稿标题', 180)
          : importedTitle
            ? planningText(importedTitle, '草稿标题', 180)
            : '未命名草稿';

      if (allowReuse && (topicKey || body.reuseExisting === true)) {
        const nowMs = new Date(now).getTime();
        const candidates = [...state.boards.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        const matchedExisting = topicKey
          ? candidates.find(b => normalizeDraftTopicKey(b.topicKey) === topicKey)
          : candidates.find(
              b =>
                b.author.id === actor.id &&
                b.title.trim().toLowerCase() === title.trim().toLowerCase() &&
                nowMs - new Date(b.updatedAt).getTime() <= 12 * 3600 * 1000,
            );
        if (actor.draftTask && (matchedExisting || actor.draftTask.existing || state.boards.has(provisionalId))) {
          checkDraftTarget(actor, projectId, matchedExisting);
        }
        if (matchedExisting) {
          requireBoardMutation(matchedExisting, actor, knownDesigns);
          const existingSheets = ensureBoardSheets(matchedExisting);
          const activeExistingSheet =
            existingSheets.find(s => s.id === matchedExisting.activeSheetId) ?? existingSheets[0]!;
          const defaultLayoutForReuse = sanitizeLayoutMode(body.defaultLayout, matchedExisting.defaultLayout || 'grid');
          const hasSuppliedFrames =
            (Array.isArray(body.frames) && body.frames.length > 0) ||
            Boolean(importedFrames && importedFrames.length > 0);
          const explicitSheetTitle =
            typeof body.sheetTitle === 'string' && body.sheetTitle.trim()
              ? planningText(body.sheetTitle, '纸张名称', 80)
              : undefined;
          const shouldOpenNewSheet =
            hasSuppliedFrames ||
            (activeExistingSheet.frames.length > 0 && body.reuseActiveSheet !== true);
          if (!shouldOpenNewSheet) {
            const updatedExistingSheets = explicitSheetTitle
              ? existingSheets.map(s =>
                  s.id === activeExistingSheet.id ? { ...s, title: explicitSheetTitle, updatedAt: now } : s,
                )
              : existingSheets;
            const refreshed: DesignBoardEntry = materializeBoardWithSheets(
              {
                ...matchedExisting,
                ...(topicKey ? { topicKey } : {}),
                updatedAt: now,
                revision: (matchedExisting.revision ?? 1) + 1,
              },
              updatedExistingSheets,
              matchedExisting.activeSheetId,
            );
            return {
              result: {
                type: 'board.create',
                boardId: matchedExisting.id,
                sheetId: refreshed.activeSheetId,
                sheetCount: updatedExistingSheets.length,
                frameCount: refreshed.frames.length,
                dedupedByTopic: true,
              },
              board: refreshed,
            };
          }
          if (existingSheets.length >= MAX_BOARD_SHEETS) {
            rejectPlanning(422, 'board_too_many_sheets', `单份草稿最多包含 ${MAX_BOARD_SHEETS} 张纸张`);
          }
          const rawSuppliedFrames = Array.isArray(body.frames) ? body.frames : (importedFrames ?? []);
          const rawSuppliedNotes = Array.isArray(body.notes) ? body.notes : importedNotes;
          const cleanSheetPayload = sanitizeIncomingSheetFramesAndNotes(
            rawSuppliedFrames,
            defaultLayoutForReuse,
            undefined,
            rawSuppliedNotes,
            body.edges !== undefined ? body.edges : importedEdges,
            body.arrangeLayout === true ? true : body.arrangeLayout === false ? false : 'auto',
          );
          const newSheetId = allocateUniqueSheetId(existingSheets);
          const newSheetTitle =
            explicitSheetTitle
              ? explicitSheetTitle
              : title !== matchedExisting.title
                ? title.slice(0, 80)
                : `纸张 ${existingSheets.length + 1}`;
          const actorBrief = toBoardActorBrief(actor);
          const stampedReuseFrames = cleanSheetPayload.frames.map(f => ({
            ...f,
            updatedAt: now,
            updatedBy: actorBrief,
          }));
          const newSheet: DesignBoardSheet = {
            id: newSheetId,
            title: newSheetTitle,
            order: existingSheets.length + 1,
            createdAt: now,
            updatedAt: now,
            updatedBy: actorBrief,
            lastChangeSummary:
              stampedReuseFrames.length > 0
                ? `${boardActorPrefix(actor)}新建稿纸并写入 ${stampedReuseFrames.length} 屏`
                : `${boardActorPrefix(actor)}新建空白稿纸`,
            ...(stampedReuseFrames.length > 0
              ? { lastChangedFrameCodes: stampedReuseFrames.map(f => f.code) }
              : {}),
            defaultLayout: defaultLayoutForReuse,
            deviceHint: summarizeBoardDeviceHint(stampedReuseFrames),
            ...(cleanSheetPayload.notes?.length ? { notes: cleanSheetPayload.notes } : {}),
            ...(cleanSheetPayload.edges?.length ? { edges: cleanSheetPayload.edges } : {}),
            frames: stampedReuseFrames,
          };
          const nextSheets = [...existingSheets, newSheet];
          const mergedExisting = materializeBoardWithSheets(
            {
              ...matchedExisting,
              ...(topicKey ? { topicKey } : {}),
              updatedAt: now,
              revision: (matchedExisting.revision ?? 1) + 1,
            },
            nextSheets,
            newSheetId,
          );
          return {
            result: {
              type: 'board.create',
              boardId: matchedExisting.id,
              sheetId: newSheetId,
              sheetCount: nextSheets.length,
              frameCount: newSheet.frames.length,
              dedupedByTopic: true,
            },
            board: mergedExisting,
          };
        }
      }

      const id = provisionalId;
      const scope: DesignScope | undefined = body.scope !== undefined ? parseDesignScope(body.scope) : undefined;
      const requestedGroup =
        typeof body.group === 'string' && body.group.trim()
          ? planningText(body.group, '草稿文件夹', 100).trim()
          : undefined;
      let group = requestedGroup && requestedGroup !== '未分组' ? requestedGroup : undefined;
      if (group && actor.kind === 'agent') {
        const humanBoardFolders = new Set<string>(preAllowedFolders ?? []);
        for (const b of state.boards.values()) {
          if (b.group && b.group !== '未分组' && b.author.kind === 'human') {
            humanBoardFolders.add(b.group);
          }
        }
        // 智能体禁止擅自制造新文件夹；若所传 group 不在已有人工文件夹中则自动归入外层根目录
        if (!humanBoardFolders.has(group)) {
          group = undefined;
        }
      }
      const defaultLayout = sanitizeLayoutMode(body.defaultLayout, 'grid');

      const rawFrames = Array.isArray(body.frames)
        ? body.frames
        : importedFrames ?? (body.empty === true ? [] : defaultStarterFrames(id));
      const rawNotes = Array.isArray(body.notes) ? body.notes : importedNotes;
      const cleanInitial = sanitizeIncomingSheetFramesAndNotes(
        rawFrames,
        defaultLayout,
        undefined,
        rawNotes,
        body.edges !== undefined ? body.edges : importedEdges,
        body.arrangeLayout === true ? true : body.arrangeLayout === false ? false : 'auto',
      );
      let frames = cleanInitial.frames;
      let notes = cleanInitial.notes;
      let edges = cleanInitial.edges;

      if (body.canvas && typeof body.canvas === 'object') {
        const tempBoard: DesignBoardEntry = {
          id,
          projectId,
          title,
          createdAt: now,
          updatedAt: now,
          author: { id: actor.id, label: actor.label },
          defaultLayout,
          deviceHint: '',
          ...(notes ? { notes } : {}),
          ...(edges ? { edges } : {}),
          frames,
        };
        const applied = applyJsonCanvasDocument(tempBoard, body.canvas as Partial<JsonCanvasDocument>);
        const cleanCanvas = sanitizeAppliedCanvasResult(applied, frames, notes);
        frames = cleanCanvas.frames;
        notes = cleanCanvas.notes;
        edges = cleanCanvas.edges;
        if (cleanCanvas.winnerFrameId) importedWinnerId = cleanCanvas.winnerFrameId;
      }
      if (body.arrangeLayout === true) {
        const hasLinked = Boolean(notes?.some(n => n.linkedFrameId));
        frames = arrangeBoardFrames(frames, defaultLayout, hasLinked, notes);
        notes = alignNotesToFrames(frames, notes);
      }

      const winnerCandidate =
        typeof body.winnerFrameId === 'string' && body.winnerFrameId.trim()
          ? body.winnerFrameId.trim()
          : importedWinnerId;
      const winnerFrameId =
        winnerCandidate && frames.some(f => f.id === winnerCandidate) ? winnerCandidate : undefined;

      const deviceHint =
        typeof body.deviceHint === 'string' && body.deviceHint.trim()
          ? planningText(body.deviceHint, '设备摘要', 80)
          : summarizeBoardDeviceHint(frames);
      const referencedByDesignId =
        typeof body.referencedByDesignId === 'string' && /^DSN-[A-Z0-9-]+$/i.test(body.referencedByDesignId.trim())
          ? body.referencedByDesignId.trim().toUpperCase()
          : undefined;
      const actorKind: 'human' | 'agent' | undefined =
        actor.kind === 'human' || actor.kind === 'agent' ? actor.kind : undefined;
      const visibility = sanitizeBoardVisibility(body.visibility, 'team');
      const explicitOwnerId = sanitizeOptionalIdentity(body.ownerId, 120);
      const explicitOwnerLabel = sanitizeOptionalIdentity(body.ownerLabel, 80);
      const inferredKeyOwnerId = sanitizeOptionalIdentity(actor.ownerUserId, 120);
      const ownerId =
        actorKind === 'human'
          ? actor.id
          : (explicitOwnerId ?? inferredKeyOwnerId);
      const ownerLabel =
        actorKind === 'human'
          ? actor.label
          : ownerId
            ? (explicitOwnerLabel ?? actor.label ?? ownerId)
            : undefined;
      const teamId = sanitizeOptionalIdentity(body.teamId, 80);
      const teamLabel = sanitizeOptionalIdentity(body.teamLabel, 80);
      const tags = sanitizeBoardTags(body.tags);

      const initialSheetTitle =
        typeof body.sheetTitle === 'string' && body.sheetTitle.trim()
          ? planningText(body.sheetTitle, '纸张名称', 80)
          : '纸张 1';
      const initialActorBrief = toBoardActorBrief(actor);
      const stampedInitialFrames = frames.map(f => ({
        ...f,
        updatedAt: now,
        updatedBy: initialActorBrief,
      }));
      const initialSheet: DesignBoardSheet = {
        id: 'sheet-1',
        title: initialSheetTitle,
        order: 1,
        createdAt: now,
        updatedAt: now,
        updatedBy: initialActorBrief,
        lastChangeSummary:
          stampedInitialFrames.length > 0
            ? `${boardActorPrefix(actor)}创建草稿并写入 ${stampedInitialFrames.length} 屏`
            : `${boardActorPrefix(actor)}创建空白草稿`,
        ...(stampedInitialFrames.length > 0
          ? { lastChangedFrameCodes: stampedInitialFrames.map(f => f.code) }
          : {}),
        defaultLayout,
        deviceHint,
        ...(winnerFrameId ? { winnerFrameId } : {}),
        ...(notes?.length ? { notes } : {}),
        ...(edges?.length ? { edges } : {}),
        frames: stampedInitialFrames,
      };

      const board: DesignBoardEntry = materializeBoardWithSheets(
        {
          id,
          projectId,
          title,
          ...(topicKey ? { topicKey } : {}),
          ...(scope ? { scope } : {}),
          ...(group ? { group } : {}),
          createdAt: now,
          updatedAt: now,
          revision: 1,
          author: {
            id: actor.id,
            label: actor.label,
            ...(actorKind ? { kind: actorKind } : {}),
          },
          visibility,
          ...(ownerId ? { ownerId } : {}),
          ...(ownerLabel ? { ownerLabel } : {}),
          ...(teamId ? { teamId } : {}),
          ...(teamLabel ? { teamLabel } : {}),
          ...(tags.length ? { tags } : {}),
          defaultLayout,
          deviceHint,
          ...(referencedByDesignId ? { referencedByDesignId } : {}),
          ...(winnerFrameId ? { winnerFrameId } : {}),
          ...(notes?.length ? { notes } : {}),
          ...(edges?.length ? { edges } : {}),
          frames,
        },
        [initialSheet],
        'sheet-1',
      );
      const tagged = appendBoardVersionSnapshotTag(
        board,
        state.revision + 1,
        actor,
        now,
        body.tagVersion,
        body.versionNote,
        storeProjectId,
      );
      return {
        result: {
          type: 'board.create',
          boardId: id,
          sheetId: 'sheet-1',
          sheetCount: 1,
          frameCount: frames.length,
          ...(tagged ? { version: tagged.version } : {}),
        },
        board,
      };
    });
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  private async readHistoricalCommitSnapshot(
    projectId: string,
    commitRevision: number | undefined,
    expectedBoardId?: string,
    preferredStoreProjectId?: string,
  ): Promise<DesignBoardEntry | undefined> {
    if (!commitRevision || !Number.isSafeInteger(commitRevision) || commitRevision < 1) {
      return undefined;
    }
    const { canonicalId, siblingIds } = this.jointGroupOf(projectId);
    const candidateStores = preferredStoreProjectId
      ? [preferredStoreProjectId]
      : [canonicalId, ...siblingIds];
    for (const storePid of candidateStores) {
      let commit: DesignBoardCommit | undefined;
      if (this.store.forEachRevision) {
        await this.store.forEachRevision(storePid, commitRevision - 1, commitRevision, row => {
          commit = row;
        });
      } else {
        commit = (await this.store.read(storePid, commitRevision - 1)).find(
          row => row.revision === commitRevision,
        );
      }
      if (commit?.board && (!expectedBoardId || commit.board.id === expectedBoardId)) {
        return Array.isArray(commit.board.sheets) && commit.board.sheets.length > 0
          ? materializeBoardWithSheets(commit.board, ensureBoardSheets(commit.board), commit.board.activeSheetId)
          : commit.board;
      }
    }
    return undefined;
  }

  private async reconstructMapImportReceipt(
    projectId: string,
    actor: DesignActor,
    state: BoardProjectState,
    result: DesignBoardReceiptResult,
    knownDesigns?: DesignEntry[],
  ): Promise<{
    board: DesignBoardEntry;
    frames: Array<{
      code: string;
      title: string;
      file: string;
      width: number;
      height: number;
      html: string;
      sourceSiteId?: string;
    }>;
  } | null> {
    const liveBoard = state.boards.get(result.boardId);
    if (!liveBoard) {
      rejectPlanning(404, 'board_not_found', `未找到自由画板 ${result.boardId}`);
    }
    const historicalBoard = await this.readHistoricalCommitSnapshot(
      projectId,
      result.commitRevision,
      result.boardId,
      result.commitStoreProjectId,
    );
    if (historicalBoard && historicalBoard.createdAt !== liveBoard!.createdAt) {
      rejectPlanning(409, 'board_request_conflict', '原导入目标画板已被删除重建，请使用新的 requestId 重新导入');
    }
    const frameSourceBoard = historicalBoard ?? liveBoard!;
    const designs =
      knownDesigns ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    const board = attachBoardDesignReferences([sanitizeBoardForClient(liveBoard!)], designs)[0]!;
    const metaList = result.importedFrames ?? [];
    const byId = new Map(frameSourceBoard.frames.map(f => [f.id, f]));
    const frames = metaList
      .map(meta => {
        const savedFrame = byId.get(meta.frameId);
        if (!savedFrame) return null;
        return {
          code: meta.draftCode,
          title: savedFrame.title,
          file: savedFrame.file,
          width: savedFrame.width,
          height: savedFrame.height,
          html: savedFrame.html ?? '',
          ...(meta.sourceSiteId ? { sourceSiteId: meta.sourceSiteId } : {}),
        };
      })
      .filter((f): f is NonNullable<typeof f> => f !== null);
    return { board, frames };
  }

  async findPersistedMapImportReceipt(
    projectId: string,
    actor: DesignActor,
    rawRequestId: string,
    expectedFingerprint: string,
  ): Promise<{
    board: DesignBoardEntry;
    frames: Array<{
      code: string;
      title: string;
      file: string;
      width: number;
      height: number;
      html: string;
      sourceSiteId?: string;
    }>;
  } | null> {
    requireRead(actor);
    const requestId = rawRequestId.trim().slice(0, 120);
    if (!requestId) return null;
    const state = await this.load(projectId);
    const prior = state.requests.get(`map-import:${actor.id}:${requestId}`);
    if (!prior) return null;
    if (prior.fingerprint !== expectedFingerprint) {
      rejectPlanning(409, 'board_request_conflict', '同一 requestId 不能用于不同的 MAP 导入请求参数');
    }
    return this.reconstructMapImportReceipt(projectId, actor, state, prior.result);
  }

  async appendImportedMapFrames(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    params: {
      requestId?: string;
      fingerprint?: string;
      drafts: Array<{
        code: string;
        title: string;
        file: string;
        width: number;
        height: number;
        html: string;
        sourceSiteId?: string;
      }>;
    },
  ): Promise<{
    reused: boolean;
    board: DesignBoardEntry;
    frames: Array<{
      code: string;
      title: string;
      file: string;
      width: number;
      height: number;
      html: string;
      sourceSiteId?: string;
    }>;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      params.requestId,
      { op: 'map.import', boardId, drafts: params.drafts },
      (state, now, storeProjectId) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = existing!;
        requireBoardMutation(current, actor, knownDesigns);
        const sheets = ensureBoardSheets(current);
        const targetIdx = resolveTargetSheetIndex(boardId, sheets, undefined, current.activeSheetId);
        const targetSheet = sheets[targetIdx]!;
        if (targetSheet.frames.length + params.drafts.length > MAX_BOARD_FRAMES) {
          rejectPlanning(422, 'board_too_many_frames', '导入后画面总数超出单张纸张 40 帧上限，请新增一张纸张后再导入');
        }
        const existingCodes = new Set(targetSheet.frames.map(f => f.code.toLowerCase()));
        const existingIds = new Set(targetSheet.frames.map(f => f.id));
        const hasLinkedNotes = Boolean(targetSheet.notes?.some(n => n.linkedFrameId));
        const isGrid = (targetSheet.defaultLayout ?? 'grid') === 'grid';
        const accumulated: DesignBoardFrame[] = targetSheet.frames.map(f => structuredClone(f));
        const importedMeta: DesignBoardImportedFrameReceiptMeta[] = [];

        for (const draft of params.drafts) {
          let code = draft.code;
          let seq = 1;
          while (existingCodes.has(code.toLowerCase())) {
            seq += 1;
            code = `M${targetSheet.frames.length + seq}`;
          }
          existingCodes.add(code.toLowerCase());

          let id = `frame-${code.toLowerCase().replace(/[^a-z0-9_-]/g, '') || randomUUID().slice(0, 6)}`;
          while (existingIds.has(id)) {
            id = `frame-${randomUUID().slice(0, 8)}`;
          }
          existingIds.add(id);

          const maxX = accumulated.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
          const nextPos = isGrid
            ? computeNextGridFramePosition(accumulated, { width: draft.width, height: draft.height }, hasLinkedNotes)
            : {
                x: accumulated.length ? maxX + 28 : 40,
                y: accumulated[0]?.y ?? 56,
              };
          const sanitized = sanitizeFrame(
            {
              id,
              code,
              title: draft.title,
              file: draft.file,
              x: nextPos.x,
              y: nextPos.y,
              width: draft.width,
              height: draft.height,
              html: draft.html,
            },
            accumulated.length,
          );
          accumulated.push(sanitized);
          importedMeta.push({
            frameId: sanitized.id,
            draftCode: draft.code,
            ...(draft.sourceSiteId ? { sourceSiteId: draft.sourceSiteId } : {}),
          });
        }

        const commitRev = state.revision + 1;
        sheets[targetIdx] = {
          ...targetSheet,
          updatedAt: now,
          deviceHint: summarizeBoardDeviceHint(accumulated),
          frames: accumulated,
        };
        const updated: DesignBoardEntry = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          targetSheet.id,
        );
        return {
          result: {
            type: 'board.map.import',
            boardId,
            sheetId: targetSheet.id,
            frameCount: accumulated.length,
            commitRevision: commitRev,
            commitStoreProjectId: storeProjectId,
            importedFrames: importedMeta,
          },
          board: updated,
        };
      },
      {
        requestNamespace: 'map-import',
        ...(params.fingerprint ? { fingerprintOverride: params.fingerprint } : {}),
      },
    );
    if (receipt.reused) {
      const state = await this.load(projectId);
      const recovered = await this.reconstructMapImportReceipt(projectId, actor, state, receipt.result, knownDesigns);
      if (recovered) {
        return { reused: true, board: recovered.board, frames: recovered.frames };
      }
    }
    const board = attachBoardDesignReferences([receipt.board!], knownDesigns)[0]!;
    return {
      reused: receipt.reused,
      board,
      frames: params.drafts.map(d => ({ ...d })),
    };
  }

  async update(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const preAllowedFolders =
      actor.kind === 'agent' && typeof body.group === 'string' && body.group.trim() && this.deps.allowedAgentFolders
        ? await this.deps.allowedAgentFolders(projectId, actor).catch(() => new Set<string>())
        : undefined;
    const receipt = await this.mutate(projectId, actor, body.requestId, { boardId, ...body }, (state, now, storeProjectId) => {
      const existing = state.boards.get(boardId);
      if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
      const current = existing!;
      requireBoardMutation(current, actor, knownDesigns);
      const effectiveCurrent = knownDesigns.length ? attachBoardDesignReferences([current], knownDesigns)[0] : current;
      const canManageOwnership = canActorManageBoardOwnership(effectiveCurrent, actor);
      const currentRev = current.revision ?? 1;
      const source = body.canvas ? canvasBoardSource(body.canvas as Partial<JsonCanvasDocument>) : {};
      const editsContent = ['frames', 'notes', 'edges', 'canvas', 'sheets'].some(k => body[k] !== undefined);
      checkBoardRevision(current, body, editsContent, sameBoardSource(current, source) ? source.sourceRevision : undefined);

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? planningText(body.title, '草稿标题', 180)
          : current.title;
      const topicKey =
        body.topicKey === null || body.topicKey === ''
          ? undefined
          : body.topicKey !== undefined
            ? normalizeDraftTopicKey(body.topicKey)
            : current.topicKey;
      const scope =
        body.scope === null
          ? undefined
          : body.scope !== undefined
            ? parseDesignScope(body.scope)
            : current.scope;
      let group =
        body.group === null || body.group === ''
          ? undefined
          : typeof body.group === 'string' && body.group.trim()
            ? planningText(body.group, '草稿文件夹', 100).trim()
            : current.group;
      if (group === '未分组') group = undefined;
      if (group && group !== current.group && actor.kind === 'agent') {
        const humanBoardFolders = new Set<string>(preAllowedFolders ?? []);
        for (const b of state.boards.values()) {
          if (b.group && b.group !== '未分组' && b.author.kind === 'human') {
            humanBoardFolders.add(b.group);
          }
        }
        if (!humanBoardFolders.has(group)) {
          group = current.group;
        }
      }

      let sheets = ensureBoardSheets(current);
      let nextActiveSheetId =
        typeof body.activeSheetId === 'string' && body.activeSheetId.trim()
          ? body.activeSheetId.trim()
          : current.activeSheetId ?? sheets[0]!.id;

      if (Array.isArray(body.sheets) && body.sheets.length > 0) {
        if (body.sheets.length > MAX_BOARD_SHEETS) {
          rejectPlanning(422, 'board_too_many_sheets', `单份草稿最多包含 ${MAX_BOARD_SHEETS} 张纸张`);
        }
        const prevSheetsById = new Map(sheets.map(s => [s.id, s]));
        const usedSheetIds = new Set<string>();
        sheets = body.sheets.map((rawSheet, sIdx) => {
          const sObj = rawSheet && typeof rawSheet === 'object' ? (rawSheet as Record<string, unknown>) : {};
          const rawId = typeof sObj.id === 'string' && sObj.id.trim() ? sObj.id.trim() : `sheet-${sIdx + 1}`;
          const prevSheet = prevSheetsById.get(rawId);
          let sheetId = rawId.replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 48) || `sheet-${sIdx + 1}`;
          let seq = 2;
          while (usedSheetIds.has(sheetId.toLowerCase())) {
            sheetId = `${sheetId}-${seq}`;
            seq += 1;
          }
          usedSheetIds.add(sheetId.toLowerCase());
          const sheetTitle =
            typeof sObj.title === 'string' && sObj.title.trim()
              ? planningText(sObj.title, '纸张名称', 80)
              : prevSheet?.title ?? `纸张 ${sIdx + 1}`;
          const sheetLayout = sanitizeLayoutMode(sObj.defaultLayout, prevSheet?.defaultLayout ?? current.defaultLayout);
          const prevFrameById = new Map((prevSheet?.frames ?? []).map(f => [f.id, f]));
          const prevFrameByCode = new Map((prevSheet?.frames ?? []).map(f => [f.code.toLowerCase(), f]));
          const rawSheetFrames = Array.isArray(sObj.frames) ? sObj.frames : (prevSheet?.frames ?? []);
          if (rawSheetFrames.length > MAX_BOARD_FRAMES) {
            rejectPlanning(422, 'board_too_many_frames', `纸张「${sheetTitle}」最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
          }
          const explicitClearSheetLocks =
            body.arrangeLayout === true ||
            (sheetLayout !== 'freeform' &&
              sheetLayout !== (prevSheet?.defaultLayout ?? current.defaultLayout) &&
              !rawSheetFrames.some(
                r => r && typeof r === 'object' && (r as Record<string, unknown>).manualPos === true,
              ));
          const sheetFrames = rawSheetFrames.map((rf, fIdx) => {
            const fObj = rf && typeof rf === 'object' ? (rf as Record<string, unknown>) : {};
            const pf =
              (typeof fObj.id === 'string' ? prevFrameById.get(fObj.id) : undefined) ??
              (typeof fObj.code === 'string' ? prevFrameByCode.get(fObj.code.toLowerCase()) : undefined);
            const sanitized = sanitizeFrame(rf, fIdx, pf);
            if (explicitClearSheetLocks && sanitized.manualPos) {
              const { manualPos: _cleared, ...unlocked } = sanitized;
              return unlocked;
            }
            return sanitized;
          });
          const prevNoteById = new Map((prevSheet?.notes ?? []).map(n => [n.id, n]));
          let sheetNotes = prevSheet?.notes;
          if (sObj.notes === null) sheetNotes = undefined;
          else if (Array.isArray(sObj.notes)) {
            if (sObj.notes.length > MAX_BOARD_NOTES) {
              rejectPlanning(422, 'board_too_many_notes', `单张纸张最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
            }
            sheetNotes = sObj.notes.map((rn, nIdx) => {
              const nObj = rn && typeof rn === 'object' ? (rn as Record<string, unknown>) : {};
              const pn = typeof nObj.id === 'string' ? prevNoteById.get(nObj.id) : undefined;
              return sanitizeNote(rn, nIdx, pn);
            });
          }
          const sheetEdges = sanitizeEdges(sObj.edges, prevSheet?.edges);
          const rawWinner =
            sObj.winnerFrameId === null || sObj.winnerFrameId === ''
              ? undefined
              : typeof sObj.winnerFrameId === 'string'
                ? sObj.winnerFrameId.trim()
                : prevSheet?.winnerFrameId;
          const sheetWinner = rawWinner && sheetFrames.some(f => f.id === rawWinner) ? rawWinner : undefined;
          const winnerChanged = (prevSheet?.winnerFrameId ?? undefined) !== sheetWinner;
          const edgesChanged = JSON.stringify(prevSheet?.edges ?? []) !== JSON.stringify(sheetEdges ?? []);
          const delta = summarizeSheetFrameDelta(
            prevSheet,
            sheetFrames,
            sheetNotes,
            sheetLayout,
            sheetTitle,
            actor,
          );
          const sheetMutated = delta.changed || winnerChanged || edgesChanged;
          const actorBrief = toBoardActorBrief(actor);
          const touchedSet = new Set(delta.changedCodes.map(c => c.toLowerCase()));
          const finalSheetFrames = sheetMutated && touchedSet.size > 0
            ? sheetFrames.map(f =>
                touchedSet.has(f.code.toLowerCase())
                  ? { ...f, updatedAt: now, updatedBy: actorBrief }
                  : f,
              )
            : sheetFrames;
          return {
            id: sheetId,
            title: sheetTitle,
            order: sIdx + 1,
            createdAt: prevSheet?.createdAt ?? now,
            updatedAt: sheetMutated ? now : (prevSheet?.updatedAt ?? now),
            ...(sheetMutated
              ? {
                  updatedBy: actorBrief,
                  lastChangeSummary:
                    delta.summary ??
                    (winnerChanged
                      ? `${boardActorPrefix(actor)}更新了定版拍板`
                      : `${boardActorPrefix(actor)}更新了连线`),
                  ...(delta.changedCodes.length ? { lastChangedFrameCodes: delta.changedCodes } : {}),
                }
              : {
                  ...(prevSheet?.updatedBy ? { updatedBy: prevSheet.updatedBy } : {}),
                  ...(prevSheet?.lastChangeSummary ? { lastChangeSummary: prevSheet.lastChangeSummary } : {}),
                  ...(prevSheet?.lastChangedFrameCodes?.length
                    ? { lastChangedFrameCodes: prevSheet.lastChangedFrameCodes }
                    : {}),
                }),
            defaultLayout: sheetLayout,
            deviceHint: summarizeBoardDeviceHint(finalSheetFrames),
            ...(sheetWinner ? { winnerFrameId: sheetWinner } : {}),
            ...(sheetNotes?.length ? { notes: sheetNotes } : {}),
            ...(sheetEdges?.length ? { edges: sheetEdges } : {}),
            frames: finalSheetFrames,
          };
        });
      }

      const prevActiveId = current.activeSheetId ?? sheets[0]!.id;
      const explicitEditSheetId =
        typeof body.sheetId === 'string' && body.sheetId.trim()
          ? body.sheetId
          : typeof body.viewedSheetId === 'string' && body.viewedSheetId.trim()
            ? body.viewedSheetId
            : undefined;
      const targetSheetEditsRoot =
        (!Array.isArray(body.sheets) || nextActiveSheetId === prevActiveId || explicitEditSheetId !== undefined) &&
        ['frames', 'notes', 'edges', 'canvas', 'defaultLayout', 'winnerFrameId', 'deviceHint'].some(
          k => body[k] !== undefined,
        );
      if (targetSheetEditsRoot) {
        const targetIdx = resolveTargetSheetIndex(
          boardId,
          sheets,
          explicitEditSheetId,
          prevActiveId,
        );
        const targetSheet = sheets[targetIdx]!;
        const byId = new Map(targetSheet.frames.map(f => [f.id, f]));
        const byCode = new Map(targetSheet.frames.map(f => [f.code.toLowerCase(), f]));
        const notesById = new Map((targetSheet.notes ?? []).map(n => [n.id, n]));
        const defaultLayout = sanitizeLayoutMode(body.defaultLayout, targetSheet.defaultLayout);

        let frames = targetSheet.frames;
        if (Array.isArray(body.frames)) {
          if (body.frames.length > MAX_BOARD_FRAMES) {
            rejectPlanning(422, 'board_too_many_frames', `单张纸张最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
          }
          const explicitClearLocks =
            body.arrangeLayout === true ||
            (defaultLayout !== 'freeform' &&
              !body.frames.some(
                r => r && typeof r === 'object' && (r as Record<string, unknown>).manualPos === true,
              ));
          frames = body.frames.map((raw, idx) => {
            const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
            const prev =
              (typeof obj.id === 'string' ? byId.get(obj.id) : undefined) ??
              (typeof obj.code === 'string' ? byCode.get(obj.code.toLowerCase()) : undefined);
            const sanitized = sanitizeFrame(raw, idx, prev);
            if (explicitClearLocks && sanitized.manualPos) {
              const { manualPos: _cleared, ...unlocked } = sanitized;
              return unlocked;
            }
            return sanitized;
          });
        }

        let notes = targetSheet.notes;
        if (body.notes === null) {
          notes = undefined;
        } else if (Array.isArray(body.notes)) {
          if (body.notes.length > MAX_BOARD_NOTES) {
            rejectPlanning(422, 'board_too_many_notes', `单张纸张最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
          }
          notes = body.notes.map((raw, idx) => {
            const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
            const prev = typeof obj.id === 'string' ? notesById.get(obj.id) : undefined;
            return sanitizeNote(raw, idx, prev);
          });
        }

        let edges = sanitizeEdges(body.edges, targetSheet.edges);
        let winnerFrameId =
          body.winnerFrameId === null || body.winnerFrameId === ''
            ? undefined
            : typeof body.winnerFrameId === 'string'
              ? body.winnerFrameId.trim()
              : targetSheet.winnerFrameId;

        if (body.canvas && typeof body.canvas === 'object') {
          const applied = applyJsonCanvasDocument(
            { ...current, frames, notes, edges },
            body.canvas as Partial<JsonCanvasDocument>,
          );
          const cleanCanvas = sanitizeAppliedCanvasResult(applied, frames, notes);
          frames = cleanCanvas.frames;
          notes = cleanCanvas.notes;
          edges = cleanCanvas.edges;
          if (cleanCanvas.winnerFrameId) winnerFrameId = cleanCanvas.winnerFrameId;
        }

        if (winnerFrameId && !frames.some(f => f.id === winnerFrameId)) {
          winnerFrameId = undefined;
        }

        const deviceHint =
          typeof body.deviceHint === 'string' && body.deviceHint.trim()
            ? planningText(body.deviceHint, '设备摘要', 80)
            : summarizeBoardDeviceHint(frames);

        const rootDelta = summarizeSheetFrameDelta(
          targetSheet,
          frames,
          notes,
          defaultLayout,
          targetSheet.title,
          actor,
        );
        const rootWinnerChanged = (targetSheet.winnerFrameId ?? undefined) !== winnerFrameId;
        const rootEdgesChanged = JSON.stringify(targetSheet.edges ?? []) !== JSON.stringify(edges ?? []);
        const rootMutated = rootDelta.changed || rootWinnerChanged || rootEdgesChanged;
        const rootActorBrief = toBoardActorBrief(actor);
        const rootTouchedSet = new Set(rootDelta.changedCodes.map(c => c.toLowerCase()));
        const stampedRootFrames = rootMutated && rootTouchedSet.size > 0
          ? frames.map(f =>
              rootTouchedSet.has(f.code.toLowerCase())
                ? { ...f, updatedAt: now, updatedBy: rootActorBrief }
                : f,
            )
          : frames;

        sheets[targetIdx] = {
          ...targetSheet,
          updatedAt: rootMutated ? now : targetSheet.updatedAt,
          ...(rootMutated
            ? {
                updatedBy: rootActorBrief,
                lastChangeSummary:
                  rootDelta.summary ??
                  (rootWinnerChanged
                    ? `${boardActorPrefix(actor)}更新了定版拍板`
                    : `${boardActorPrefix(actor)}更新了画布内容`),
                ...(rootDelta.changedCodes.length
                  ? { lastChangedFrameCodes: rootDelta.changedCodes }
                  : { lastChangedFrameCodes: undefined }),
              }
            : {}),
          defaultLayout,
          deviceHint,
          ...(winnerFrameId ? { winnerFrameId } : { winnerFrameId: undefined }),
          ...(notes?.length ? { notes } : { notes: undefined }),
          ...(edges?.length ? { edges } : { edges: undefined }),
          frames: stampedRootFrames,
        };
      } else if (typeof body.activeSheetId === 'string' && body.activeSheetId.trim()) {
        const switchIdx = resolveTargetSheetIndex(boardId, sheets, body.activeSheetId, current.activeSheetId);
        nextActiveSheetId = sheets[switchIdx]!.id;
      }

      if (!sheets.some(s => s.id === nextActiveSheetId)) {
        nextActiveSheetId = sheets[0]!.id;
      }

      const referencedByDesignId =
        body.referencedByDesignId === null
          ? undefined
          : typeof body.referencedByDesignId === 'string' && /^DSN-[A-Z0-9-]+$/i.test(body.referencedByDesignId.trim())
            ? body.referencedByDesignId.trim().toUpperCase()
            : current.referencedByDesignId;

      const visibility =
        body.visibility !== undefined
          ? sanitizeBoardVisibility(body.visibility, current.visibility ?? 'team')
          : (current.visibility ?? 'team');
      let ownerId =
        canManageOwnership && body.ownerId !== undefined
          ? (body.ownerId === null ? undefined : sanitizeOptionalIdentity(body.ownerId, 120))
          : current.ownerId;
      let ownerLabel =
        canManageOwnership && body.ownerLabel !== undefined
          ? (body.ownerLabel === null ? undefined : sanitizeOptionalIdentity(body.ownerLabel, 80))
          : current.ownerLabel;
      if (
        visibility === 'personal' &&
        !ownerId &&
        actor.kind === 'human' &&
        (body.visibility === 'personal' || current.author.id === actor.id)
      ) {
        ownerId = actor.id;
        ownerLabel = actor.label;
      }
      const canOrganizeTeamSpace =
        canManageOwnership || (effectiveBoardVisibility({ ...current, visibility }) === 'team' && actor.kind === 'human');
      const teamId =
        canOrganizeTeamSpace && body.teamId !== undefined
          ? (body.teamId === null || body.teamId === '' ? undefined : sanitizeOptionalIdentity(body.teamId, 80))
          : visibility === 'personal' && body.visibility === 'personal'
            ? undefined
            : current.teamId;
      const teamLabel =
        canOrganizeTeamSpace && body.teamLabel !== undefined
          ? (body.teamLabel === null || body.teamLabel === '' ? undefined : sanitizeOptionalIdentity(body.teamLabel, 80))
          : visibility === 'personal' && body.visibility === 'personal'
            ? undefined
            : current.teamLabel;
      const tags =
        body.tags === undefined
          ? current.tags
          : body.tags === null
            ? undefined
            : sanitizeBoardTags(body.tags);

      const ownerReassigned =
        Boolean(current.ownerId) &&
        canManageOwnership &&
        body.ownerId !== undefined &&
        ownerId !== current.ownerId;
      const nextAuthor =
        ownerReassigned && current.author.kind === 'agent' && ownerId
          ? { id: ownerId, label: ownerLabel ?? ownerId, kind: 'human' as const }
          : current.author;

      const updated: DesignBoardEntry = materializeBoardWithSheets(
        {
          ...current,
          author: nextAuthor,
          title,
          ...(topicKey ? { topicKey } : { topicKey: undefined }),
          ...(scope ? { scope } : { scope: undefined }),
          ...(group ? { group } : { group: undefined }),
          ...(visibility ? { visibility } : { visibility: undefined }),
          ...(ownerId ? { ownerId } : { ownerId: undefined }),
          ...(ownerLabel ? { ownerLabel } : { ownerLabel: undefined }),
          ...(teamId ? { teamId } : { teamId: undefined }),
          ...(teamLabel ? { teamLabel } : { teamLabel: undefined }),
          ...(tags?.length ? { tags } : { tags: undefined }),
          updatedAt: now,
          revision: currentRev + 1,
          ...(referencedByDesignId ? { referencedByDesignId } : { referencedByDesignId: undefined }),
        },
        sheets,
        nextActiveSheetId,
      );
      const tagged = appendBoardVersionSnapshotTag(
        updated,
        state.revision + 1,
        actor,
        now,
        body.tagVersion,
        body.versionNote,
        storeProjectId,
      );
      return {
        result: {
          type: 'board.update',
          boardId,
          sheetId: updated.activeSheetId,
          sheetCount: sheets.length,
          frameCount: updated.frames.length,
          ...(tagged ? { version: tagged.version } : {}),
        },
        board: updated,
      };
    });
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async upsertFrame(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

    let zipParsed: Awaited<ReturnType<typeof parseBoardZipBytes>> | undefined;
    if (typeof body.zipBase64 === 'string' && body.zipBase64.trim()) {
      const zipBuf = Buffer.from(body.zipBase64.trim(), 'base64');
      if (zipBuf.length > 4 * 1024 * 1024) {
        rejectPlanning(413, 'board_zip_too_large', '导入的画板 ZIP 包不得超过 4 MiB');
      }
      try {
        zipParsed = await parseBoardZipBytes(new Uint8Array(zipBuf));
      } catch (err) {
        const msg = err instanceof Error ? err.message : '';
        if (msg.startsWith('ZIP_UNCOMPRESSED_TOO_LARGE:') || msg.startsWith('ZIP_TOO_MANY_ENTRIES:')) {
          rejectPlanning(413, 'board_zip_too_large', '导入的画板 ZIP 包解压后体积或条目数超出安全上限');
        }
        rejectPlanning(400, 'invalid_board_zip', msg || '无法解析导入的画板 ZIP 包');
      }
      for (const f of zipParsed!.frames) {
        if (f.html) checkNoSecretInHtml(f.html);
      }
    }

    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(projectId, actor, body.requestId, { boardId, op: 'frame', ...body }, (state, now, storeProjectId) => {
      const existing = state.boards.get(boardId);
      if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
      const current = existing!;
      requireBoardMutation(current, actor, knownDesigns);
      const sheets = ensureBoardSheets(current);
      const targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
      const targetSheet = sheets[targetSheetIdx]!;
      const nextFrames = targetSheet.frames.map(f => structuredClone(f));
      let nextNotes = (targetSheet.notes ?? []).map(n => structuredClone(n));
      let nextEdges = (targetSheet.edges ?? []).map(e => structuredClone(e));

      const parsedBundle =
        zipParsed ??
        (typeof body.dcHtml === 'string' && body.dcHtml.trim()
          ? (() => {
              checkNoSecretInHtml(body.dcHtml);
              return parsePortableDcHtml(
                body.dcHtml,
                typeof body.file === 'string' ? body.file : 'imported.dc.html',
                nextFrames.length,
              );
            })()
          : undefined);

      if (parsedBundle) {
        let lastFrameId = nextFrames.at(-1)?.id;
        let nextWinnerFrameId = targetSheet.winnerFrameId;
        const isSameBoardReimport = body.mode !== 'append' && sameBoardSource(current, parsedBundle);
        checkBoardRevision(current, body, isSameBoardReimport, isSameBoardReimport ? parsedBundle.sourceRevision : undefined);
        const usedNodeIds = new Set<string>([...nextFrames.map(f => f.id), ...nextNotes.map(n => n.id)]);
        const bundleIdMap = new Map<string, string>();
        const allocateUniqueNodeId = (preferred: string, fallbackPrefix: string) => {
          const base = preferred.replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || fallbackPrefix;
          if (!usedNodeIds.has(base)) {
            usedNodeIds.add(base);
            return base;
          }
          let n = 2;
          while (true) {
            const suffix = `-${n}`;
            const candidate = `${base.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
            if (!usedNodeIds.has(candidate)) {
              usedNodeIds.add(candidate);
              return candidate;
            }
            n += 1;
          }
        };

        if (isSameBoardReimport) {
          const matchedFrameIndices = new Set<number>();
          const reservedFrameIndicesById = new Set<number>();
          for (const inc of parsedBundle.frames) {
            const incId = typeof inc.id === 'string' ? inc.id.trim() : '';
            if (incId) {
              const idxById = nextFrames.findIndex(f => f.id === incId);
              if (idxById >= 0) reservedFrameIndicesById.add(idxById);
            }
          }
          const touchedTargetFrameIds = new Set<string>();

          for (const incoming of parsedBundle.frames) {
            const incomingId = typeof incoming.id === 'string' ? incoming.id.trim() : '';
            const incomingCodeTrimmed = typeof incoming.code === 'string' ? incoming.code.trim() : '';
            const incomingCodeLower = incomingCodeTrimmed.toLowerCase();
            let hitIndex = incomingId
              ? nextFrames.findIndex((f, idx) => !matchedFrameIndices.has(idx) && f.id === incomingId)
              : -1;
            if (hitIndex < 0 && incomingCodeLower) {
              hitIndex = nextFrames.findIndex(
                (f, idx) =>
                  !matchedFrameIndices.has(idx) &&
                  !reservedFrameIndicesById.has(idx) &&
                  f.code.toLowerCase() === incomingCodeLower,
              );
            }
            if (hitIndex >= 0) {
              matchedFrameIndices.add(hitIndex);
              const prev = nextFrames[hitIndex];
              if (incomingId) bundleIdMap.set(incomingId, prev.id);
              touchedTargetFrameIds.add(prev.id);

              const activeCodePeers = nextFrames.filter(
                (_, idx) => idx !== hitIndex && (matchedFrameIndices.has(idx) || !reservedFrameIndicesById.has(idx)),
              );
              const desiredCode = incomingCodeTrimmed || prev.code;
              const resolvedCode = activeCodePeers.some(f => f.code.toLowerCase() === desiredCode.toLowerCase())
                ? allocateUniqueFrameCode(desiredCode, activeCodePeers)
                : desiredCode.slice(0, 32);

              const resolvedTemplate =
                incoming.template ?? (incoming.templateCleared ? undefined : prev.template);
              const prevRenderedSrcDoc = resolveBoardFrameSrcDoc(prev).trim();
              const projectedRenderedSrcDoc = resolveBoardFrameSrcDoc({
                ...prev,
                code: resolvedCode,
                title: incoming.title || prev.title,
                file: incoming.file || prev.file,
              }).trim();
              const hasIncomingHtml = typeof incoming.html === 'string';
              const incomingHtmlTrimmed = hasIncomingHtml ? incoming.html!.trim() : '';
              const templateUnchanged = (resolvedTemplate ?? undefined) === (prev.template ?? undefined);
              const htmlUnchangedFromExport =
                Boolean(incomingHtmlTrimmed) &&
                templateUnchanged &&
                (incomingHtmlTrimmed === prevRenderedSrcDoc || incomingHtmlTrimmed === projectedRenderedSrcDoc);

              const mergedFrame = sanitizeFrame(
                {
                  ...incoming,
                  id: prev.id,
                  code: resolvedCode,
                  template: resolvedTemplate ?? null,
                  html: !hasIncomingHtml || htmlUnchangedFromExport ? (prev.html ?? null) : incoming.html,
                },
                hitIndex,
                prev,
              );
              nextFrames[hitIndex] = mergedFrame;
              lastFrameId = mergedFrame.id;
            } else {
              if (nextFrames.length >= MAX_BOARD_FRAMES) {
                rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
              }
              const uniqueId = allocateUniqueNodeId(
                incomingId || `frame-${nextFrames.length + 1}`,
                `frame-${nextFrames.length + 1}`,
              );
              if (incomingId) bundleIdMap.set(incomingId, uniqueId);
              touchedTargetFrameIds.add(uniqueId);
              const activeCodePeers = nextFrames.filter(
                (_, idx) => matchedFrameIndices.has(idx) || !reservedFrameIndicesById.has(idx),
              );
              const uniqueCode = allocateUniqueFrameCode(incoming.code, activeCodePeers);
              const maxX = nextFrames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
              const hasExplicitPos = Number.isFinite(incoming.x) && Number.isFinite(incoming.y);
              const positioned = sanitizeFrame(
                {
                  ...incoming,
                  id: uniqueId,
                  code: uniqueCode,
                  x: hasExplicitPos ? incoming.x : nextFrames.length ? maxX + 24 : 32,
                  y: hasExplicitPos ? incoming.y : nextFrames[0]?.y ?? 24,
                },
                nextFrames.length,
              );
              matchedFrameIndices.add(nextFrames.length);
              nextFrames.push(positioned);
              lastFrameId = positioned.id;
            }
          }
          if (parsedBundle.notes?.length) {
            const matchedNoteIndices = new Set<number>();
            const reservedNoteIndicesById = new Set<number>();
            for (const incNote of parsedBundle.notes) {
              const incNoteId = typeof incNote.id === 'string' ? incNote.id.trim() : '';
              if (incNoteId) {
                const idxById = nextNotes.findIndex(n => n.id === incNoteId);
                if (idxById >= 0) reservedNoteIndicesById.add(idxById);
              }
            }
            for (const incomingNote of parsedBundle.notes) {
              const incomingNoteId = typeof incomingNote.id === 'string' ? incomingNote.id.trim() : '';
              const mappedFrameId = incomingNote.linkedFrameId
                ? (bundleIdMap.get(incomingNote.linkedFrameId) ?? incomingNote.linkedFrameId)
                : undefined;
              let noteHitIndex = incomingNoteId
                ? nextNotes.findIndex((n, idx) => !matchedNoteIndices.has(idx) && n.id === incomingNoteId)
                : -1;
              if (
                noteHitIndex < 0 &&
                mappedFrameId &&
                (!incomingNoteId || incomingNoteId === `note-${incomingNote.linkedFrameId}`)
              ) {
                noteHitIndex = nextNotes.findIndex(
                  (n, idx) =>
                    !matchedNoteIndices.has(idx) &&
                    !reservedNoteIndicesById.has(idx) &&
                    n.linkedFrameId === mappedFrameId,
                );
              }
              if (noteHitIndex >= 0) {
                matchedNoteIndices.add(noteHitIndex);
                const prevNote = nextNotes[noteHitIndex];
                if (incomingNoteId) bundleIdMap.set(incomingNoteId, prevNote.id);
                nextNotes[noteHitIndex] = sanitizeNote(
                  {
                    ...incomingNote,
                    id: prevNote.id,
                    definition: incomingNote.definition ?? null,
                    approach: incomingNote.approach ?? null,
                    tradeoff: incomingNote.tradeoff ?? null,
                    text: incomingNote.text ?? null,
                    color: incomingNote.color ?? prevNote.color,
                    linkedFrameId: mappedFrameId ?? null,
                  },
                  noteHitIndex,
                  prevNote,
                );
              } else if (nextNotes.length < MAX_BOARD_NOTES) {
                const uniqueNoteId = allocateUniqueNodeId(
                  incomingNoteId || `note-${nextNotes.length + 1}`,
                  `note-${nextNotes.length + 1}`,
                );
                if (incomingNoteId) bundleIdMap.set(incomingNoteId, uniqueNoteId);
                matchedNoteIndices.add(nextNotes.length);
                nextNotes.push(
                  sanitizeNote(
                    {
                      ...incomingNote,
                      id: uniqueNoteId,
                      ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
                    },
                    nextNotes.length,
                  ),
                );
              }
            }
          }
          if (parsedBundle.edges?.length) {
            const matchedEdgeIndices = new Set<number>();
            const usedEdgeIds = new Set<string>(nextEdges.map(e => e.id));
            for (let idx = 0; idx < parsedBundle.edges.length; idx += 1) {
              const e = parsedBundle.edges[idx];
              const fromNode = bundleIdMap.get(e.fromNode) ?? e.fromNode;
              const toNode = bundleIdMap.get(e.toNode) ?? e.toNode;
              let edgeHitIndex = e.id
                ? nextEdges.findIndex((item, eIdx) => !matchedEdgeIndices.has(eIdx) && item.id === e.id)
                : -1;
              if (edgeHitIndex < 0) {
                edgeHitIndex = nextEdges.findIndex(
                  (item, eIdx) =>
                    !matchedEdgeIndices.has(eIdx) && item.fromNode === fromNode && item.toNode === toNode,
                );
              }
              if (edgeHitIndex >= 0) {
                matchedEdgeIndices.add(edgeHitIndex);
                nextEdges[edgeHitIndex] = {
                  id: nextEdges[edgeHitIndex].id,
                  fromNode,
                  toNode,
                  ...(e.label ? { label: e.label } : {}),
                };
              } else {
                const baseEdgeId =
                  (e.id || `edge-${nextEdges.length + idx + 1}`).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) ||
                  `edge-${idx + 1}`;
                let edgeId = baseEdgeId;
                let seq = 2;
                while (usedEdgeIds.has(edgeId)) {
                  const suffix = `-${seq}`;
                  edgeId = `${baseEdgeId.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
                  seq += 1;
                }
                usedEdgeIds.add(edgeId);
                matchedEdgeIndices.add(nextEdges.length);
                nextEdges.push({
                  id: edgeId,
                  fromNode,
                  toNode,
                  ...(e.label ? { label: e.label } : {}),
                });
              }
            }
            nextEdges = sanitizeEdges(nextEdges) ?? [];
          }
          if (parsedBundle.winnerFrameId) {
            const mappedWinner = bundleIdMap.get(parsedBundle.winnerFrameId) ?? parsedBundle.winnerFrameId;
            if (nextFrames.some(f => f.id === mappedWinner)) {
              nextWinnerFrameId = mappedWinner;
            }
          } else if (nextWinnerFrameId && touchedTargetFrameIds.has(nextWinnerFrameId)) {
            nextWinnerFrameId = undefined;
          }
        } else {
          for (const incoming of parsedBundle.frames) {
            if (nextFrames.length >= MAX_BOARD_FRAMES) {
              rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
            }
            const uniqueId = allocateUniqueNodeId(incoming.id || `frame-${nextFrames.length + 1}`, `frame-${nextFrames.length + 1}`);
            if (incoming.id) bundleIdMap.set(incoming.id, uniqueId);
            const uniqueCode = allocateUniqueFrameCode(incoming.code, nextFrames);
            const maxX = nextFrames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
            const positioned = sanitizeFrame(
              { ...incoming, id: uniqueId, code: uniqueCode, x: nextFrames.length ? maxX + 24 : 32, y: nextFrames[0]?.y ?? 24 },
              nextFrames.length,
            );
            nextFrames.push(positioned);
            lastFrameId = positioned.id;
          }
          if (parsedBundle.notes?.length) {
            for (const incomingNote of parsedBundle.notes) {
              if (nextNotes.length >= MAX_BOARD_NOTES) break;
              const uniqueNoteId = allocateUniqueNodeId(incomingNote.id || `note-${nextNotes.length + 1}`, `note-${nextNotes.length + 1}`);
              if (incomingNote.id) bundleIdMap.set(incomingNote.id, uniqueNoteId);
              const mappedFrameId = incomingNote.linkedFrameId
                ? (bundleIdMap.get(incomingNote.linkedFrameId) ?? incomingNote.linkedFrameId)
                : undefined;
              nextNotes.push(
                sanitizeNote(
                  {
                    ...incomingNote,
                    id: uniqueNoteId,
                    ...(mappedFrameId ? { linkedFrameId: mappedFrameId } : {}),
                  },
                  nextNotes.length,
                ),
              );
            }
          }
          if (parsedBundle.edges?.length) {
            const usedEdgeIds = new Set<string>(nextEdges.map(e => e.id));
            const remappedEdges = parsedBundle.edges.map((e, idx) => {
              const baseEdgeId = (e.id || `edge-${nextEdges.length + idx + 1}`).replace(/[^A-Za-z0-9_-]/g, '-').slice(0, 40) || `edge-${idx + 1}`;
              let edgeId = baseEdgeId;
              let seq = 2;
              while (usedEdgeIds.has(edgeId)) {
                const suffix = `-${seq}`;
                edgeId = `${baseEdgeId.slice(0, Math.max(1, 48 - suffix.length))}${suffix}`;
                seq += 1;
              }
              usedEdgeIds.add(edgeId);
              return {
                ...e,
                id: edgeId,
                fromNode: bundleIdMap.get(e.fromNode) ?? e.fromNode,
                toNode: bundleIdMap.get(e.toNode) ?? e.toNode,
              };
            });
            nextEdges = sanitizeEdges([...nextEdges, ...remappedEdges]) ?? [];
          }
        }
        const bundleActorBrief = toBoardActorBrief(actor);
        const bundleDelta = summarizeSheetFrameDelta(
          targetSheet,
          nextFrames,
          nextNotes.length ? nextNotes : undefined,
          targetSheet.defaultLayout,
          targetSheet.title,
          actor,
        );
        const bundleWinnerChanged = (targetSheet.winnerFrameId ?? undefined) !== nextWinnerFrameId;
        const bundleEdgesChanged = JSON.stringify(targetSheet.edges ?? []) !== JSON.stringify(nextEdges);
        const bundleTouchedSet = new Set(bundleDelta.changedCodes.map(c => c.toLowerCase()));
        const stampedBundleFrames = bundleTouchedSet.size > 0
          ? nextFrames.map(f =>
              bundleTouchedSet.has(f.code.toLowerCase())
                ? { ...f, updatedAt: now, updatedBy: bundleActorBrief }
                : f,
            )
          : nextFrames;
        const bundleSummary =
          bundleDelta.summary ??
          (bundleWinnerChanged
            ? `${boardActorPrefix(actor)}更新了定版拍板`
            : bundleEdgesChanged
              ? `${boardActorPrefix(actor)}更新了连线`
              : `${boardActorPrefix(actor)}导入了便携画板包`);
        sheets[targetSheetIdx] = {
          ...targetSheet,
          updatedAt: now,
          updatedBy: bundleActorBrief,
          lastChangeSummary: bundleSummary,
          ...(bundleDelta.changedCodes.length
            ? { lastChangedFrameCodes: bundleDelta.changedCodes }
            : { lastChangedFrameCodes: undefined }),
          deviceHint: summarizeBoardDeviceHint(stampedBundleFrames),
          ...(nextWinnerFrameId ? { winnerFrameId: nextWinnerFrameId } : { winnerFrameId: undefined }),
          ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
          frames: stampedBundleFrames,
        };
        const updated: DesignBoardEntry = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          body.activateSheet === false ? current.activeSheetId : targetSheet.id,
        );
        const tagged = appendBoardVersionSnapshotTag(
          updated,
          state.revision + 1,
          actor,
          now,
          body.tagVersion,
          body.versionNote,
          storeProjectId,
        );
        return {
          result: {
            type: 'board.frame.upsert',
            boardId,
            sheetId: targetSheet.id,
            frameId: lastFrameId,
            frameCount: nextFrames.length,
            ...(tagged ? { version: tagged.version } : {}),
          },
          board: updated,
        };
      }

      const codeKey = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
      const idKey = typeof body.id === 'string' ? body.id.trim() : '';
      const byId = idKey ? nextFrames.findIndex(f => f.id === idKey) : -1;
      const byCode = codeKey ? nextFrames.findIndex(f => f.code.toLowerCase() === codeKey) : -1;
      if (idKey && byCode >= 0 && byId !== byCode) {
        rejectPlanning(409, 'board_frame_conflict', '画框 ID 与代号不匹配，请重新读取草稿并确认要修改的画框');
      }
      const hitIndex = byId >= 0 ? byId : byCode;
      checkBoardRevision(current, body, hitIndex >= 0);
      let targetFrame: DesignBoardFrame;
      if (hitIndex >= 0) {
        const prevHit = nextFrames[hitIndex]!;
        const patchedRaw: Record<string, unknown> = { ...prevHit, ...body };
        const agentMovedX =
          body.x !== undefined &&
          Number.isFinite(Number(body.x)) &&
          Math.round(Number(body.x)) !== prevHit.x;
        const agentMovedY =
          body.y !== undefined &&
          Number.isFinite(Number(body.y)) &&
          Math.round(Number(body.y)) !== prevHit.y;
        if (
          body.manualPos === undefined &&
          (agentMovedX || agentMovedY) &&
          actor.kind === 'agent'
        ) {
          patchedRaw.manualPos = false;
        }
        targetFrame = sanitizeFrame(patchedRaw, hitIndex, prevHit);
        nextFrames[hitIndex] = targetFrame;
      } else {
        if (nextFrames.length >= MAX_BOARD_FRAMES) {
          rejectPlanning(422, 'board_too_many_frames', `单张纸张最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面，请新增纸张后继续写入`);
        }
        const maxX = nextFrames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
        const defaultWidth = Number.isFinite(Number(body.width))
          ? Math.min(2560, Math.max(240, Math.round(Number(body.width))))
          : (targetSheet.frames[0]?.width ?? 375);
        const defaultHeight = Number.isFinite(Number(body.height))
          ? Math.min(3200, Math.max(200, Math.round(Number(body.height))))
          : (targetSheet.frames[0]?.height ?? 520);
        const hasLinkedNotes = Boolean(body.note) || nextNotes.some(n => n.linkedFrameId);
        const sheetLayout = targetSheet.defaultLayout ?? 'grid';
        const nextSlot =
          body.x === undefined && body.y === undefined
            ? computeNextGridFramePosition(
                nextFrames,
                { width: defaultWidth, height: defaultHeight },
                hasLinkedNotes,
                sheetLayout,
              )
            : {
                x: nextFrames.length ? maxX + 28 : 40,
                y: nextFrames[0]?.y ?? (body.note ? 204 : 56),
              };
        targetFrame = sanitizeFrame(
          {
            width: defaultWidth,
            height: defaultHeight,
            ...body,
            x: body.x !== undefined ? body.x : nextSlot.x,
            y: body.y !== undefined ? body.y : nextSlot.y,
          },
          nextFrames.length,
        );
        if (nextFrames.some(f => f.id === targetFrame.id || f.code.toLowerCase() === targetFrame.code.toLowerCase())) {
          rejectPlanning(409, 'board_frame_conflict', '新增画框的 ID 或代号重复，请重新读取草稿后指定不同的代号');
        }
        nextFrames.push(targetFrame);
      }

      // Optional Claude-Design-style companion sticky note positioned right above the frame
      if (body.note && typeof body.note === 'object') {
        const noteObj = body.note as Record<string, unknown>;
        const existingNoteIdx = nextNotes.findIndex(n => n.linkedFrameId === targetFrame.id);
        const noteHeight = Number.isFinite(Number(noteObj.height)) ? Math.round(Number(noteObj.height)) : 156;
        const rawNote = {
          ...noteObj,
          title:
            typeof noteObj.title === 'string' && noteObj.title.trim()
              ? noteObj.title
              : `${targetFrame.code} · ${targetFrame.title}`,
          x: targetFrame.x,
          y: targetFrame.y - noteHeight - 16,
          width: targetFrame.width,
          height: noteHeight,
          linkedFrameId: targetFrame.id,
        };
        if (existingNoteIdx >= 0) {
          nextNotes[existingNoteIdx] = sanitizeNote(rawNote, existingNoteIdx, nextNotes[existingNoteIdx]);
        } else if (nextNotes.length < MAX_BOARD_NOTES) {
          nextNotes.push(sanitizeNote(rawNote, nextNotes.length));
        }
      }

      if (typeof body.connectFrom === 'string' && body.connectFrom.trim()) {
        const fromSel = body.connectFrom.trim().toLowerCase();
        const sourceFrame = nextFrames.find(
          f => f.id.toLowerCase() === fromSel || f.code.toLowerCase() === fromSel,
        );
        if (sourceFrame && sourceFrame.id !== targetFrame.id) {
          const exists = nextEdges.some(
            e => e.fromNode === sourceFrame.id && e.toNode === targetFrame.id,
          );
          if (!exists && nextEdges.length < MAX_BOARD_EDGES) {
            nextEdges.push({
              id: `edge-${sourceFrame.code}-${targetFrame.code}`.replace(/[^a-zA-Z0-9_-]/g, '-'),
              fromNode: sourceFrame.id,
              toNode: targetFrame.id,
              ...(typeof body.edgeLabel === 'string' && body.edgeLabel.trim()
                ? { label: body.edgeLabel.trim().slice(0, 48) }
                : {}),
            });
          }
        }
      }

      let arrangedNextFrames = nextFrames;
      if (
        actor.kind === 'agent' &&
        body.arrangeLayout !== false &&
        !arrangedNextFrames.some(f => f.manualPos) &&
        hasPathologicalAgentCoordinates(arrangedNextFrames, targetSheet.defaultLayout ?? 'grid')
      ) {
        const hasLinked = nextNotes.some(n => n.linkedFrameId);
        arrangedNextFrames = arrangeBoardFrames(
          arrangedNextFrames,
          targetSheet.defaultLayout ?? 'grid',
          hasLinked,
          nextNotes,
        );
        if (nextNotes.length) {
          nextNotes = alignNotesToFrames(arrangedNextFrames, nextNotes) ?? nextNotes;
        }
      }

      const upsertActorBrief = toBoardActorBrief(actor);
      const stampedUpsertFrames = arrangedNextFrames.map(f =>
        f.id === targetFrame.id ? { ...f, updatedAt: now, updatedBy: upsertActorBrief } : f,
      );
      const isNewUpsertFrame = hitIndex < 0;
      sheets[targetSheetIdx] = {
        ...targetSheet,
        updatedAt: now,
        updatedBy: upsertActorBrief,
        lastChangeSummary: `${boardActorPrefix(actor)}${isNewUpsertFrame ? '新增' : '更新'}了 ${targetFrame.code}${targetFrame.title ? `（${targetFrame.title.slice(0, 24)}）` : ''}`,
        lastChangedFrameCodes: [targetFrame.code],
        deviceHint: summarizeBoardDeviceHint(stampedUpsertFrames),
        ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
        ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
        frames: stampedUpsertFrames,
      };
      const updated: DesignBoardEntry = materializeBoardWithSheets(
        {
          ...current,
          updatedAt: now,
          revision: (current.revision ?? 1) + 1,
        },
        sheets,
        body.activateSheet === false ? current.activeSheetId : targetSheet.id,
      );
      const tagged = appendBoardVersionSnapshotTag(
        updated,
        state.revision + 1,
        actor,
        now,
        body.tagVersion,
        body.versionNote,
        storeProjectId,
      );
      return {
        result: {
          type: 'board.frame.upsert',
          boardId,
          sheetId: targetSheet.id,
          frameId: targetFrame.id,
          frameCount: nextFrames.length,
          ...(tagged ? { version: tagged.version } : {}),
        },
        board: updated,
      };
    });
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  /**
   * 整页替换目标纸张上的画框集合，或当 asNewSheet === true 时直接新增一张纸张承载新一轮方案。
   */
  async replaceFrames(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (!Array.isArray(body.frames) || body.frames.length < 1) {
      rejectPlanning(400, 'invalid_board_frames', '整页替换须提供至少 1 张 HTML 画框');
    }
    if (body.frames.length > MAX_BOARD_FRAMES) {
      rejectPlanning(422, 'board_too_many_frames', `单张纸张最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
    }
    if (body.asNewSheet === true) {
      const sheetCreated = await this.createSheet(projectId, actor, boardId, {
        requestId: body.requestId,
        expectedRevision: body.expectedRevision,
        title: body.sheetTitle ?? (typeof body.tagVersion === 'string' ? body.tagVersion : undefined),
        defaultLayout: body.defaultLayout,
        frames: body.frames,
        activate: body.activateSheet !== false,
      });
      return {
        projectId: sheetCreated.projectId,
        reused: sheetCreated.reused,
        board: sheetCreated.board,
        result: sheetCreated.result,
      };
    }
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { boardId, op: 'frames.replace', ...body },
      (state, now, storeProjectId) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = existing!;
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);

        const baseForReplace = structuredClone(current);
        if (body.tagVersion !== undefined && body.tagVersion !== false && body.tagVersion !== null) {
          const latestTaggedBoardRev = (baseForReplace.versions ?? []).at(-1)?.boardRevision;
          const prevLoc = state.boardCommitLocations?.get(boardId);
          if (
            baseForReplace.frames.length > 0 &&
            prevLoc &&
            latestTaggedBoardRev !== (baseForReplace.revision ?? 1)
          ) {
            const nextAutoVer = (baseForReplace.versions ?? []).reduce((m, v) => Math.max(m, v.version), 0) + 1;
            appendBoardVersionSnapshotTag(
              baseForReplace,
              prevLoc.commitRevision,
              actor,
              now,
              `V${nextAutoVer} 迭代前留档`,
              undefined,
              prevLoc.storeProjectId,
            );
          }
        }

        const sheets = ensureBoardSheets(baseForReplace);
        const targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, baseForReplace.activeSheetId);
        const targetSheet = sheets[targetSheetIdx]!;
        const prevByCode = new Map(targetSheet.frames.map(f => [f.code.toLowerCase(), f]));
        const usedCodes = new Set<string>();
        const usedIds = new Set<string>();
        let nextFrames = (body.frames as unknown[]).map((raw, idx) => {
          const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          const codeLower = typeof obj.code === 'string' ? obj.code.trim().toLowerCase() : '';
          const prev = codeLower ? prevByCode.get(codeLower) : undefined;
          const sanitized = sanitizeFrame(raw, idx, prev);
          if (usedCodes.has(sanitized.code.toLowerCase())) {
            rejectPlanning(409, 'board_frame_conflict', `画框代号重复：${sanitized.code}`);
          }
          usedCodes.add(sanitized.code.toLowerCase());
          let finalId = sanitized.id;
          let seq = 2;
          while (usedIds.has(finalId)) {
            finalId = `${sanitized.id}-${seq}`;
            seq += 1;
          }
          usedIds.add(finalId);
          return finalId === sanitized.id ? sanitized : { ...sanitized, id: finalId };
        });

        let nextNotes: DesignBoardNote[] = [];
        const nextEdges: DesignBoardEdge[] = [];
        for (let idx = 0; idx < (body.frames as unknown[]).length; idx += 1) {
          const rawItem = (body.frames as unknown[])[idx];
          if (!rawItem || typeof rawItem !== 'object') continue;
          const itemObj = rawItem as Record<string, unknown>;
          const targetFrame = nextFrames[idx]!;
          if (itemObj.note && typeof itemObj.note === 'object' && nextNotes.length < MAX_BOARD_NOTES) {
            const noteObj = itemObj.note as Record<string, unknown>;
            const noteHeight = Number.isFinite(Number(noteObj.height)) ? Math.round(Number(noteObj.height)) : 156;
            nextNotes.push(
              sanitizeNote(
                {
                  ...noteObj,
                  title:
                    typeof noteObj.title === 'string' && noteObj.title.trim()
                      ? noteObj.title
                      : `${targetFrame.code} · ${targetFrame.title}`,
                  x: targetFrame.x,
                  y: targetFrame.y - noteHeight - 16,
                  width: targetFrame.width,
                  height: noteHeight,
                  linkedFrameId: targetFrame.id,
                },
                nextNotes.length,
              ),
            );
          }
          if (typeof itemObj.connectFrom === 'string' && itemObj.connectFrom.trim()) {
            const fromSel = itemObj.connectFrom.trim().toLowerCase();
            const sourceFrame = nextFrames.find(
              f => f.id.toLowerCase() === fromSel || f.code.toLowerCase() === fromSel,
            );
            if (sourceFrame && sourceFrame.id !== targetFrame.id && nextEdges.length < MAX_BOARD_EDGES) {
              nextEdges.push({
                id: `edge-${sourceFrame.code}-${targetFrame.code}`.replace(/[^a-zA-Z0-9_-]/g, '-'),
                fromNode: sourceFrame.id,
                toNode: targetFrame.id,
                ...(typeof itemObj.edgeLabel === 'string' && itemObj.edgeLabel.trim()
                  ? { label: itemObj.edgeLabel.trim().slice(0, 48) }
                  : {}),
              });
            }
          }
        }

        const nextLayout = sanitizeLayoutMode(body.defaultLayout, targetSheet.defaultLayout);
        const allUnpositioned = (body.frames as unknown[]).every(
          r =>
            !r ||
            typeof r !== 'object' ||
            ((r as Record<string, unknown>).x === undefined && (r as Record<string, unknown>).y === undefined),
        );
        const pathologicalAgentReplace =
          body.arrangeLayout !== false &&
          actor.kind === 'agent' &&
          !nextFrames.some(f => f.manualPos) &&
          hasPathologicalAgentCoordinates(nextFrames, nextLayout);
        if ((body.arrangeLayout !== false && allUnpositioned) || body.arrangeLayout !== false || pathologicalAgentReplace) {
          const hasLinked = nextNotes.some(n => n.linkedFrameId);
          nextFrames = arrangeBoardFrames(nextFrames, nextLayout, hasLinked, nextNotes);
          if (nextNotes.length) {
            nextNotes = alignNotesToFrames(nextFrames, nextNotes) ?? nextNotes;
          }
        }

        const nextWinner =
          targetSheet.winnerFrameId && nextFrames.some(f => f.id === targetSheet.winnerFrameId)
            ? targetSheet.winnerFrameId
            : undefined;
        const nextTitle =
          typeof body.title === 'string' && body.title.trim()
            ? planningText(body.title, '草稿标题', 180)
            : current.title;
        const nextSheetTitle =
          typeof body.sheetTitle === 'string' && body.sheetTitle.trim()
            ? planningText(body.sheetTitle, '纸张名称', 80)
            : targetSheet.title;

        const replaceActorBrief = toBoardActorBrief(actor);
        const replaceDelta = summarizeSheetFrameDelta(
          targetSheet,
          nextFrames,
          nextNotes.length ? nextNotes : undefined,
          nextLayout,
          nextSheetTitle,
          actor,
        );
        const replaceWinnerChanged = (targetSheet.winnerFrameId ?? undefined) !== nextWinner;
        const replaceEdgesChanged =
          JSON.stringify(targetSheet.edges ?? []) !== JSON.stringify(nextEdges);
        const replaceMutated = replaceDelta.changed || replaceWinnerChanged || replaceEdgesChanged;
        const replaceCodes = replaceDelta.changedCodes;
        const replaceTouchedSet = new Set(replaceCodes.map(c => c.toLowerCase()));
        const stampedReplaceFrames =
          replaceMutated && replaceTouchedSet.size > 0
            ? nextFrames.map(f =>
                replaceTouchedSet.has(f.code.toLowerCase())
                  ? { ...f, updatedAt: now, updatedBy: replaceActorBrief }
                  : f,
              )
            : nextFrames;
        sheets[targetSheetIdx] = {
          ...targetSheet,
          title: nextSheetTitle,
          defaultLayout: nextLayout,
          updatedAt: replaceMutated ? now : targetSheet.updatedAt,
          ...(replaceMutated
            ? {
                updatedBy: replaceActorBrief,
                lastChangeSummary:
                  replaceDelta.summary ??
                  (replaceWinnerChanged
                    ? `${boardActorPrefix(actor)}更新了定版拍板`
                    : `${boardActorPrefix(actor)}更新了连线`),
                ...(replaceCodes.length
                  ? { lastChangedFrameCodes: replaceCodes }
                  : { lastChangedFrameCodes: undefined }),
              }
            : {
                ...(targetSheet.updatedBy ? { updatedBy: targetSheet.updatedBy } : {}),
                ...(targetSheet.lastChangeSummary ? { lastChangeSummary: targetSheet.lastChangeSummary } : {}),
                ...(targetSheet.lastChangedFrameCodes?.length
                  ? { lastChangedFrameCodes: targetSheet.lastChangedFrameCodes }
                  : { lastChangedFrameCodes: undefined }),
              }),
          deviceHint: summarizeBoardDeviceHint(stampedReplaceFrames),
          ...(nextWinner ? { winnerFrameId: nextWinner } : { winnerFrameId: undefined }),
          ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
          frames: stampedReplaceFrames,
        };

        const updated: DesignBoardEntry = materializeBoardWithSheets(
          {
            ...baseForReplace,
            title: nextTitle,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          body.activateSheet === false ? baseForReplace.activeSheetId : targetSheet.id,
        );
        const tagged = appendBoardVersionSnapshotTag(
          updated,
          state.revision + 1,
          actor,
          now,
          body.tagVersion,
          body.versionNote,
          storeProjectId,
        );
        return {
          result: {
            type: 'board.frames.replace',
            boardId,
            sheetId: targetSheet.id,
            frameCount: nextFrames.length,
            ...(tagged ? { version: tagged.version } : {}),
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async deleteFrame(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawFrameSelector: unknown,
    input?: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const selector = typeof rawFrameSelector === 'string' ? rawFrameSelector.trim().toLowerCase() : '';
    if (!selector) {
      rejectPlanning(400, 'invalid_board_frame', '请提供要移除的画框代号或 ID');
    }
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { boardId, op: 'frame.delete', selector, ...body },
      (state, now, storeProjectId) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = existing!;
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        let targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
        let target = sheets[targetSheetIdx]!.frames.find(
          f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector,
        );
        if (!target && body.sheetId === undefined) {
          for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
            const candidate = sheets[sIdx]!.frames.find(
              f => f.id.toLowerCase() === selector || f.code.toLowerCase() === selector,
            );
            if (candidate) {
              targetSheetIdx = sIdx;
              target = candidate;
              break;
            }
          }
        }
        if (!target) {
          rejectPlanning(404, 'board_frame_not_found', `草稿 ${boardId} 中未找到画框 ${String(rawFrameSelector)}`);
        }
        const targetSheet = sheets[targetSheetIdx]!;
        let nextFrames = targetSheet.frames.filter(f => f.id !== target!.id).map(f => structuredClone(f));
        let nextNotes = (targetSheet.notes ?? [])
          .filter(n => n.linkedFrameId !== target!.id)
          .map(n => structuredClone(n));
        const removedNodeIds = new Set<string>([
          target!.id,
          ...(targetSheet.notes ?? []).filter(n => n.linkedFrameId === target!.id).map(n => n.id),
        ]);
        const nextEdges = (targetSheet.edges ?? [])
          .filter(e => !removedNodeIds.has(e.fromNode) && !removedNodeIds.has(e.toNode))
          .map(e => structuredClone(e));
        const hasHumanPinned = nextFrames.some(f => f.manualPos);
        const isStructuredGridMode =
          targetSheet.defaultLayout === 'grid' ||
          targetSheet.defaultLayout === 'compare-2' ||
          targetSheet.defaultLayout === 'grid-4' ||
          targetSheet.defaultLayout === 'autofit';
        const shouldAutoCompact =
          body.arrangeLayout === true ||
          (body.arrangeLayout !== false && !hasHumanPinned && isStructuredGridMode);
        if (shouldAutoCompact && nextFrames.length > 0) {
          const hasLinked = nextNotes.some(n => n.linkedFrameId);
          nextFrames = arrangeBoardFrames(nextFrames, targetSheet.defaultLayout, hasLinked, nextNotes);
          if (nextNotes.length) {
            nextNotes = alignNotesToFrames(nextFrames, nextNotes) ?? nextNotes;
          }
        }
        const nextWinner = targetSheet.winnerFrameId === target!.id ? undefined : targetSheet.winnerFrameId;
        sheets[targetSheetIdx] = {
          ...targetSheet,
          updatedAt: now,
          updatedBy: toBoardActorBrief(actor),
          lastChangeSummary: `${boardActorPrefix(actor)}移除了画面 ${target!.code}`,
          lastChangedFrameCodes: undefined,
          deviceHint: summarizeBoardDeviceHint(nextFrames),
          ...(nextWinner ? { winnerFrameId: nextWinner } : { winnerFrameId: undefined }),
          ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
          frames: nextFrames,
        };
        const updated: DesignBoardEntry = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          current.activeSheetId,
        );
        const tagged = appendBoardVersionSnapshotTag(
          updated,
          state.revision + 1,
          actor,
          now,
          body.tagVersion,
          body.versionNote,
          storeProjectId,
        );
        return {
          result: {
            type: 'board.frame.delete',
            boardId,
            sheetId: targetSheet.id,
            frameId: target!.id,
            frameCount: nextFrames.length,
            ...(tagged ? { version: tagged.version } : {}),
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async decideFrame(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawFrameSelector: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const selector =
      typeof rawFrameSelector === 'string' && rawFrameSelector.trim()
        ? rawFrameSelector.trim()
        : rejectPlanning(400, 'invalid_board_frame', '请指定要投票或拍板的画框代号');
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const action = typeof body.action === 'string' ? body.action.trim() : 'vote';
    if (!['vote', 'comment', 'select-winner', 'promote-requirement'].includes(action)) {
      rejectPlanning(400, 'invalid_board_decision', '画框决策动作须为 vote、comment、select-winner 或 promote-requirement');
    }
    if (action === 'promote-requirement') {
      requireFormalDesignWrite(actor);
    }
    const knownDesigns =
      (action === 'select-winner' || action === 'promote-requirement') && this.deps.readDesigns
        ? await this.deps.readDesigns(projectId, actor).catch(() => [])
        : [];

    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'decide', boardId, selector, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        if (action === 'select-winner' || action === 'promote-requirement') {
          requireBoardMutation(current, actor, knownDesigns);
        }
        const sheets = ensureBoardSheets(current);
        let targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
        let frame = sheets[targetSheetIdx]!.frames.find(
          f => f.id.toLowerCase() === selector.toLowerCase() || f.code.toLowerCase() === selector.toLowerCase(),
        );
        if (!frame && body.sheetId === undefined) {
          for (let sIdx = 0; sIdx < sheets.length; sIdx += 1) {
            const candidate = sheets[sIdx]!.frames.find(
              f => f.id.toLowerCase() === selector.toLowerCase() || f.code.toLowerCase() === selector.toLowerCase(),
            );
            if (candidate) {
              targetSheetIdx = sIdx;
              frame = candidate;
              break;
            }
          }
        }
        if (!frame) rejectPlanning(404, 'board_frame_not_found', `草稿 ${boardId} 中未找到画框 ${selector}`);
        const target = frame!;
        const targetSheet = sheets[targetSheetIdx]!;

        const visualPatch = body.visualPatch == null ? undefined : parseVisualPatch(body.visualPatch);
        if (visualPatch && action !== 'comment') rejectPlanning(400, 'invalid_board_patch', '微调请随批注保存');
        if (body.expectedRevision !== undefined && body.expectedRevision !== (current.revision ?? 1)) {
          rejectPlanning(409, 'board_revision_conflict', '草稿已更新。先核对当前方案，再保存修改。');
        }
        if (action === 'vote') {
          const votes = [...(target.votes ?? [])];
          const existingIdx = votes.findIndex(v => v.actorId === actor.id);
          if (existingIdx >= 0 && body.vote !== true) {
            votes.splice(existingIdx, 1);
          } else if (existingIdx < 0 && body.vote !== false) {
            votes.push({ actorId: actor.id, label: actor.label, votedAt: now });
          }
          target.votes = votes.length ? votes : undefined;
        }

        if (typeof body.comment === 'string' && body.comment.trim()) {
          const commentText = planningText(body.comment, '画框简评', 2000);
          checkNoSecretInHtml(commentText);
          target.comments = retainedComments([
            ...(target.comments ?? []),
            {
              id: `BFC-${randomUUID().slice(0, 8)}`,
              actorId: actor.id,
              label: actor.label,
              body: commentText,
              ...(visualPatch ? { visualPatch } : {}),
              createdAt: now,
            },
          ]);
        } else if (action === 'comment') {
          rejectPlanning(400, 'invalid_board_comment', '请填写画框评审简评内容');
        }

        if (action === 'select-winner') {
          targetSheet.winnerFrameId = body.winner === false ? undefined : target.id;
        }

        let designKey: string | undefined;
        let briefPromotion: PendingBriefPromotion | undefined;
        if (action === 'promote-requirement') {
          targetSheet.winnerFrameId = target.id;
          current.visibility = 'team';
          const projectedForBrief = materializeBoardWithSheets(current, sheets, targetSheet.id);
          designKey = composePromotedDesignKey(projectedForBrief, target, body.designKey);
          briefPromotion = buildBriefPromotionInput(
            projectedForBrief,
            target,
            designKey,
            body.title,
            body.requestId,
            state.revision + 1,
            {
              sheetId: targetSheet.id,
              capturedAt: now,
              boardRevision: (current.revision ?? 1) + 1,
            },
          );
          current.promotedDesignKey = designKey;
        }

        const decideActorBrief = toBoardActorBrief(actor);
        target.updatedAt = now;
        target.updatedBy = decideActorBrief;
        targetSheet.updatedAt = now;
        targetSheet.updatedBy = decideActorBrief;
        targetSheet.lastChangeSummary =
          action === 'promote-requirement'
            ? `${boardActorPrefix(actor)}已将 ${target.code} 转为正式需求`
            : action === 'select-winner'
              ? `${boardActorPrefix(actor)}${body.winner === false ? '取消了' : '拍板定版了'} ${target.code}`
              : action === 'comment'
                ? `${boardActorPrefix(actor)}评论了 ${target.code}`
                : `${boardActorPrefix(actor)}为 ${target.code} 投出赞同`;
        targetSheet.lastChangedFrameCodes = [target.code];
        const preferredActive =
          action === 'promote-requirement' || action === 'select-winner' ? targetSheet.id : current.activeSheetId;
        const materialized = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          preferredActive,
        );
        return {
          result: {
            type: `board.frame.${action}`,
            boardId,
            sheetId: targetSheet.id,
            frameId: target.id,
            frameCount: materialized.frames.length,
            ...(designKey ? { designKey, handoffRevision: state.revision + 1 } : {}),
          },
          board: materialized,
          ...(briefPromotion ? { pendingBriefPromotion: briefPromotion } : {}),
        };
      },
    );

    if (action === 'promote-requirement' && this.deps.promoteBrief) {
      let promotion = receipt.pendingBriefPromotion;
      if (!promotion && receipt.board) {
        const targetFrame = receipt.board.frames.find(
          f =>
            f.id === receipt.result.frameId ||
            f.id.toLowerCase() === selector.toLowerCase() ||
            f.code.toLowerCase() === selector.toLowerCase(),
        );
        const resolvedKey = receipt.result.designKey ?? receipt.board.promotedDesignKey;
        if (targetFrame && resolvedKey && receipt.result.handoffRevision) {
          promotion = buildBriefPromotionInput(
            receipt.board,
            targetFrame,
            resolvedKey,
            body.title,
            body.requestId,
            receipt.result.handoffRevision!,
            {
              sheetId: receipt.result.sheetId ?? receipt.board.activeSheetId,
              capturedAt: receipt.board.updatedAt,
              boardRevision: receipt.board.revision ?? 1,
            },
          );
        }
      }
      if (promotion) {
        await this.deps.promoteBrief(projectId, actor, promotion);
      }
    }
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: receipt.board!,
      result: receipt.result,
    };
  }

  async listSheets(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
  ): Promise<{
    projectId: string;
    boardId: string;
    activeSheetId: string;
    revision: number;
    sheets: DesignBoardSheetSummary[];
  }> {
    const board = await this.get(projectId, actor, rawBoardId);
    const sheets = ensureBoardSheets(board);
    const activeSheetId = board.activeSheetId ?? sheets[0]!.id;
    return {
      projectId,
      boardId: board.id,
      activeSheetId,
      revision: board.revision ?? 1,
      sheets: buildBoardSheetSummaries(sheets),
    };
  }

  async createSheet(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    sheet: DesignBoardSheet;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'sheet.create', boardId, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        if (sheets.length >= MAX_BOARD_SHEETS) {
          rejectPlanning(422, 'board_too_many_sheets', `单份草稿最多包含 ${MAX_BOARD_SHEETS} 张纸张`);
        }
        const newSheetId = allocateUniqueSheetId(sheets, body.id ?? body.sheetId);
        let defaultLayout = sanitizeLayoutMode(body.defaultLayout, current.defaultLayout || 'grid');
        let frames: DesignBoardFrame[] = [];
        let notes: DesignBoardNote[] | undefined;
        let edges: DesignBoardEdge[] | undefined;
        let fallbackTitle = `纸张 ${sheets.length + 1}`;

        if (typeof body.fromSheetId === 'string' && body.fromSheetId.trim()) {
          const srcIdx = resolveTargetSheetIndex(boardId, sheets, body.fromSheetId, current.activeSheetId);
          const srcSheet = sheets[srcIdx]!;
          defaultLayout = sanitizeLayoutMode(body.defaultLayout, srcSheet.defaultLayout);
          fallbackTitle = `${srcSheet.title} 副本`.slice(0, 80);
          const idRemap = new Map<string, string>();
          const shortNewSheet = newSheetId.slice(0, 28);
          frames = srcSheet.frames.map((f, fIdx) => {
            const cloned = structuredClone(f);
            const cleanCode = (cloned.code.toLowerCase().replace(/[^a-z0-9_-]/g, '-') || String(fIdx + 1)).slice(0, 16);
            const freshId = `${shortNewSheet}-f${fIdx + 1}-${cleanCode}`;
            idRemap.set(cloned.id, freshId);
            cloned.id = freshId;
            return cloned;
          });
          notes = srcSheet.notes?.length
            ? srcSheet.notes.map((n, nIdx) => {
                const cn = structuredClone(n);
                const freshNoteId = `${shortNewSheet}-n${nIdx + 1}`;
                idRemap.set(cn.id, freshNoteId);
                cn.id = freshNoteId;
                if (cn.linkedFrameId && idRemap.has(cn.linkedFrameId)) {
                  cn.linkedFrameId = idRemap.get(cn.linkedFrameId);
                }
                return cn;
              })
            : undefined;
          edges = srcSheet.edges?.length
            ? srcSheet.edges.map((e, eIdx) => {
                const ce = structuredClone(e);
                ce.id = `${shortNewSheet}-e${eIdx + 1}`;
                if (idRemap.has(ce.fromNode)) ce.fromNode = idRemap.get(ce.fromNode)!;
                if (idRemap.has(ce.toNode)) ce.toNode = idRemap.get(ce.toNode)!;
                return ce;
              })
            : undefined;
          if (Array.isArray(body.frames) && body.frames.length > 0) {
            const cleanExtra = sanitizeIncomingSheetFramesAndNotes(
              body.frames,
              defaultLayout,
              undefined,
              Array.isArray(body.notes) ? body.notes : undefined,
              body.edges,
              false,
            );
            const extraIdRemap = new Map<string, string>();
            for (const incoming of cleanExtra.frames) {
              const existIdx = frames.findIndex(f => f.code.toLowerCase() === incoming.code.toLowerCase());
              if (existIdx >= 0) {
                const keptId = frames[existIdx]!.id;
                extraIdRemap.set(incoming.id, keptId);
                frames[existIdx] = {
                  ...frames[existIdx]!,
                  ...incoming,
                  id: keptId,
                  x: frames[existIdx]!.x,
                  y: frames[existIdx]!.y,
                };
              } else {
                if (frames.length >= MAX_BOARD_FRAMES) {
                  rejectPlanning(422, 'board_too_many_frames', `单张纸张最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
                }
                const nextPos = computeNextGridFramePosition(
                  frames,
                  { width: incoming.width, height: incoming.height },
                  Boolean(notes?.length || cleanExtra.notes?.length),
                );
                const extraCode = (incoming.code.toLowerCase().replace(/[^a-z0-9_-]/g, '-') || 'item').slice(0, 16);
                const mintedId = `${shortNewSheet}-f${frames.length + 1}-${extraCode}`;
                extraIdRemap.set(incoming.id, mintedId);
                frames.push({
                  ...incoming,
                  id: mintedId,
                  x: nextPos.x,
                  y: nextPos.y,
                });
              }
            }
            const resolveRemappedNodeId = (ref: string): string =>
              extraIdRemap.get(ref) ??
              idRemap.get(ref) ??
              frames.find(f => f.code.toLowerCase() === ref.toLowerCase())?.id ??
              ref;
            if (cleanExtra.notes?.length) {
              const remappedNotes = cleanExtra.notes.map((n, nIdx) => ({
                ...n,
                id: `${shortNewSheet}-xn${nIdx + 1}`,
                ...(n.linkedFrameId
                  ? { linkedFrameId: resolveRemappedNodeId(n.linkedFrameId) }
                  : {}),
              }));
              notes = [...(notes ?? []), ...remappedNotes].slice(0, MAX_BOARD_NOTES);
            }
            if (cleanExtra.edges?.length) {
              const remappedEdges = cleanExtra.edges.map((e, eIdx) => ({
                ...e,
                id: `${shortNewSheet}-xe${eIdx + 1}`,
                fromNode: resolveRemappedNodeId(e.fromNode),
                toNode: resolveRemappedNodeId(e.toNode),
              }));
              edges = [...(edges ?? []), ...remappedEdges].slice(0, MAX_BOARD_EDGES);
            }
            if (body.arrangeLayout === true) {
              const hasLinked = Boolean(notes?.some(n => n.linkedFrameId));
              frames = arrangeBoardFrames(frames, defaultLayout, hasLinked, notes);
              if (notes?.length) notes = alignNotesToFrames(frames, notes) ?? notes;
            }
          }
        } else if (Array.isArray(body.frames)) {
          const rawNotes = Array.isArray(body.notes) ? body.notes : undefined;
          const clean = sanitizeIncomingSheetFramesAndNotes(
            body.frames,
            defaultLayout,
            undefined,
            rawNotes,
            body.edges,
            body.arrangeLayout !== false,
          );
          frames = clean.frames;
          notes = clean.notes;
          edges = clean.edges;
        }

        const title =
          typeof body.title === 'string' && body.title.trim()
            ? planningText(body.title, '纸张名称', 80)
            : fallbackTitle;
        const createSheetActorBrief = toBoardActorBrief(actor);
        const stampedCreatedFrames = frames.map(f => ({
          ...f,
          updatedAt: now,
          updatedBy: createSheetActorBrief,
        }));
        const newSheet: DesignBoardSheet = {
          id: newSheetId,
          title,
          order: sheets.length + 1,
          createdAt: now,
          updatedAt: now,
          updatedBy: createSheetActorBrief,
          lastChangeSummary:
            stampedCreatedFrames.length > 0
              ? `${boardActorPrefix(actor)}新建稿纸并写入 ${stampedCreatedFrames.length} 屏`
              : `${boardActorPrefix(actor)}新建空白稿纸`,
          ...(stampedCreatedFrames.length > 0
            ? { lastChangedFrameCodes: stampedCreatedFrames.map(f => f.code) }
            : {}),
          defaultLayout,
          deviceHint: summarizeBoardDeviceHint(stampedCreatedFrames),
          ...(notes?.length ? { notes } : {}),
          ...(edges?.length ? { edges } : {}),
          frames: stampedCreatedFrames,
        };
        const nextSheets = [...sheets, newSheet];
        const nextActiveId = body.activate === false ? (current.activeSheetId ?? sheets[0]!.id) : newSheetId;
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          nextSheets,
          nextActiveId,
        );
        return {
          result: {
            type: 'board.sheet.create',
            boardId,
            sheetId: newSheetId,
            sheetCount: nextSheets.length,
            frameCount: frames.length,
          },
          board: updated,
        };
      },
    );
    const safeBoard = receipt.board!;
    const createdSheet =
      ensureBoardSheets(safeBoard).find(s => s.id === receipt.result.sheetId) ??
      ensureBoardSheets(safeBoard).at(-1)!;
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: safeBoard,
      sheet: createdSheet,
      result: receipt.result,
    };
  }

  async updateSheet(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawSheetId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    sheet: DesignBoardSheet;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'sheet.update', boardId, rawSheetId, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        const targetIdx = resolveTargetSheetIndex(boardId, sheets, rawSheetId, current.activeSheetId);
        const target = sheets[targetIdx]!;

        const nextTitle =
          typeof body.title === 'string' && body.title.trim()
            ? planningText(body.title, '纸张名称', 80)
            : target.title;
        const nextLayout = sanitizeLayoutMode(body.defaultLayout, target.defaultLayout);
        let nextFrames = target.frames;
        let nextNotes = target.notes;
        if (body.arrangeLayout === true && nextFrames.length > 0) {
          const hasLinked = Boolean(nextNotes?.some(n => n.linkedFrameId));
          nextFrames = arrangeBoardFrames(nextFrames, nextLayout, hasLinked, nextNotes);
          if (nextNotes?.length) {
            nextNotes = alignNotesToFrames(nextFrames, nextNotes) ?? nextNotes;
          }
        }
        const sheetMetaMutated =
          nextTitle !== target.title ||
          nextLayout !== target.defaultLayout ||
          body.arrangeLayout === true;
        const updatedSheet: DesignBoardSheet = {
          ...target,
          title: nextTitle,
          defaultLayout: nextLayout,
          updatedAt: sheetMetaMutated ? now : target.updatedAt,
          ...(sheetMetaMutated
            ? {
                updatedBy: toBoardActorBrief(actor),
                lastChangeSummary:
                  nextTitle !== target.title
                    ? `${boardActorPrefix(actor)}重命名为「${nextTitle}」`
                    : `${boardActorPrefix(actor)}调整了排布方式`,
                lastChangedFrameCodes: undefined,
              }
            : {}),
          deviceHint: summarizeBoardDeviceHint(nextFrames),
          ...(nextNotes?.length ? { notes: nextNotes } : { notes: undefined }),
          frames: nextFrames,
        };
        sheets[targetIdx] = updatedSheet;

        if (body.order !== undefined && Number.isFinite(Number(body.order))) {
          const desiredIndex = Math.max(0, Math.min(sheets.length - 1, Math.round(Number(body.order)) - 1));
          if (desiredIndex !== targetIdx) {
            const [picked] = sheets.splice(targetIdx, 1);
            sheets.splice(desiredIndex, 0, picked!);
          }
        }
        const reordered = sheets.map((s, idx) => ({ ...s, order: idx + 1 }));
        const nextActiveId =
          body.activate === true ? updatedSheet.id : (current.activeSheetId ?? reordered[0]!.id);
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          reordered,
          nextActiveId,
        );
        return {
          result: {
            type: 'board.sheet.update',
            boardId,
            sheetId: updatedSheet.id,
            sheetCount: reordered.length,
            frameCount: updatedSheet.frames.length,
          },
          board: updated,
        };
      },
    );
    const safeBoard = receipt.board!;
    const outSheet =
      ensureBoardSheets(safeBoard).find(s => s.id === receipt.result.sheetId) ??
      ensureBoardSheets(safeBoard)[0]!;
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: safeBoard,
      sheet: outSheet,
      result: receipt.result,
    };
  }

  async deleteSheet(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawSheetId: unknown,
    input?: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'sheet.delete', boardId, rawSheetId, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        if (sheets.length <= 1) {
          rejectPlanning(
            422,
            'board_last_sheet_protected',
            '草稿至少保留 1 张纸张；如需删除整份草稿请直接删除草稿',
          );
        }
        const targetIdx = resolveTargetSheetIndex(boardId, sheets, rawSheetId, current.activeSheetId);
        const removed = sheets[targetIdx]!;
        const remaining = sheets.filter((_, idx) => idx !== targetIdx).map((s, idx) => ({ ...s, order: idx + 1 }));
        const nextActiveId =
          current.activeSheetId === removed.id
            ? remaining[Math.min(targetIdx, remaining.length - 1)]!.id
            : (current.activeSheetId ?? remaining[0]!.id);
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          remaining,
          nextActiveId,
        );
        return {
          result: {
            type: 'board.sheet.delete',
            boardId,
            sheetId: removed.id,
            sheetCount: remaining.length,
            frameCount: updated.frames.length,
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async mergeDraft(
    projectId: string,
    actor: DesignActor,
    rawTargetBoardId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    deletedSourceBoardId?: string;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const targetBoardId = normalizeBoardId(rawTargetBoardId, '目标草稿编号');
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const sourceBoardId = normalizeBoardId(
      body.sourceDraftId ?? body.fromDraftId ?? body.sourceBoardId ?? body.fromBoardId,
      '来源草稿编号',
    );
    if (targetBoardId === sourceBoardId) {
      rejectPlanning(400, 'invalid_board_merge', '不能将草稿并入自身');
    }
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'board.merge', targetBoardId, sourceBoardId, activate: body.activate, deleteSource: body.deleteSource },
      (state, now) => {
        const targetExisting = state.boards.get(targetBoardId);
        if (!targetExisting) rejectPlanning(404, 'board_not_found', `未找到目标草稿 ${targetBoardId}`);
        const sourceExisting = state.boards.get(sourceBoardId);
        if (!sourceExisting) rejectPlanning(404, 'board_not_found', `未找到来源草稿 ${sourceBoardId}`);
        requireBoardMutation(targetExisting!, actor, knownDesigns);
        if (body.deleteSource === true) {
          requireBoardMutation(sourceExisting!, actor, knownDesigns);
        }
        const targetCurrent = structuredClone(targetExisting!);
        const targetSheets = ensureBoardSheets(targetCurrent);
        const sourceSheets = ensureBoardSheets(sourceExisting!);
        if (targetSheets.length + sourceSheets.length > MAX_BOARD_SHEETS) {
          rejectPlanning(422, 'board_too_many_sheets', `并入后纸张总数超出 ${MAX_BOARD_SHEETS} 张上限`);
        }
        const accumulatedSheets = [...targetSheets];
        let firstImportedSheetId: string | undefined;
        for (const srcSheet of sourceSheets) {
          const newId = allocateUniqueSheetId(accumulatedSheets);
          if (!firstImportedSheetId) firstImportedSheetId = newId;
          const composedTitle =
            sourceSheets.length === 1
              ? sourceExisting!.title.slice(0, 80)
              : `${sourceExisting!.title} · ${srcSheet.title}`.slice(0, 80);
          const idRemap = new Map<string, string>();
          const clonedSrc = structuredClone(srcSheet);
          const shortNewId = newId.slice(0, 28);
          const remappedFrames = clonedSrc.frames.map((f, fIdx) => {
            const cleanCode = (f.code.toLowerCase().replace(/[^a-z0-9_-]/g, '-') || String(fIdx + 1)).slice(0, 16);
            const freshId = `${shortNewId}-f${fIdx + 1}-${cleanCode}`;
            idRemap.set(f.id, freshId);
            return { ...f, id: freshId };
          });
          const remappedNotes = clonedSrc.notes?.length
            ? clonedSrc.notes.map((n, nIdx) => {
                const freshNoteId = `${shortNewId}-n${nIdx + 1}`;
                idRemap.set(n.id, freshNoteId);
                return {
                  ...n,
                  id: freshNoteId,
                  ...(n.linkedFrameId
                    ? { linkedFrameId: idRemap.get(n.linkedFrameId) ?? n.linkedFrameId }
                    : {}),
                };
              })
            : undefined;
          const remappedEdges = clonedSrc.edges?.length
            ? clonedSrc.edges.map((e, eIdx) => ({
                ...e,
                id: `${shortNewId}-e${eIdx + 1}`,
                fromNode: idRemap.get(e.fromNode) ?? e.fromNode,
                toNode: idRemap.get(e.toNode) ?? e.toNode,
              }))
            : undefined;
          const remappedWinner = clonedSrc.winnerFrameId
            ? (idRemap.get(clonedSrc.winnerFrameId) ?? clonedSrc.winnerFrameId)
            : undefined;
          const mergeActorBrief = toBoardActorBrief(actor);
          const stampedMergedFrames = remappedFrames.map(f => ({
            ...f,
            updatedAt: now,
            updatedBy: mergeActorBrief,
          }));
          accumulatedSheets.push({
            ...clonedSrc,
            id: newId,
            title: composedTitle,
            order: accumulatedSheets.length + 1,
            updatedAt: now,
            updatedBy: mergeActorBrief,
            lastChangeSummary: `${boardActorPrefix(actor)}从 ${sourceBoardId} 归并导入 ${stampedMergedFrames.length} 屏`,
            ...(stampedMergedFrames.length
              ? { lastChangedFrameCodes: stampedMergedFrames.map(f => f.code) }
              : {}),
            ...(remappedWinner ? { winnerFrameId: remappedWinner } : { winnerFrameId: undefined }),
            ...(remappedNotes?.length ? { notes: remappedNotes } : { notes: undefined }),
            ...(remappedEdges?.length ? { edges: remappedEdges } : { edges: undefined }),
            frames: stampedMergedFrames,
          });
        }
        const nextActive =
          body.activate === false
            ? (targetCurrent.activeSheetId ?? accumulatedSheets[0]!.id)
            : (firstImportedSheetId ?? targetCurrent.activeSheetId);
        const updated = materializeBoardWithSheets(
          {
            ...targetCurrent,
            updatedAt: now,
            revision: (targetCurrent.revision ?? 1) + 1,
          },
          accumulatedSheets,
          nextActive,
        );
        return {
          result: {
            type: 'board.merge',
            boardId: targetBoardId,
            sheetId: firstImportedSheetId,
            sheetCount: accumulatedSheets.length,
            frameCount: updated.frames.length,
            mergedFromBoardId: sourceBoardId,
            mergedSourceRevision: sourceExisting!.revision ?? 1,
          },
          board: updated,
        };
      },
    );
    let deletedSourceBoardId: string | undefined;
    if (body.deleteSource === true) {
      const delRes = await this.remove(
        projectId,
        actor,
        sourceBoardId,
        typeof body.requestId === 'string' && body.requestId.trim()
          ? `${body.requestId.trim()}:delete-source`
          : undefined,
        {
          expectedRevision: receipt.result.mergedSourceRevision,
          skipIfRevisionChanged: true,
        },
      );
      if (
        delRes.result.type === 'board.delete' ||
        (receipt.reused && delRes.result.type === 'board.delete.noop')
      ) {
        deletedSourceBoardId = sourceBoardId;
      }
    }
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: receipt.board!,
      ...(deletedSourceBoardId ? { deletedSourceBoardId } : {}),
      result: receipt.result,
    };
  }

  async upsertNote(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    if (!body.note && !body.edge) {
      rejectPlanning(400, 'invalid_board_note', '请提供 note 方案便签或 edge 流程连线');
    }
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'note.upsert', boardId, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        const sheets = ensureBoardSheets(current);
        const targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
        const targetSheet = sheets[targetSheetIdx]!;
        const nextNotes = [...(targetSheet.notes ?? [])];
        const nextEdges = [...(targetSheet.edges ?? [])];
        let editsExisting = false;
        let touchedNoteId: string | undefined;
        let touchedEdgeId: string | undefined;

        if (body.note && typeof body.note === 'object') {
          const n = body.note as Record<string, unknown>;
          const optFinite = (val: unknown): number | undefined => {
            if (typeof val === 'number' && Number.isFinite(val)) return Math.round(val);
            if (typeof val === 'string' && val.trim() !== '' && Number.isFinite(Number(val))) return Math.round(Number(val));
            return undefined;
          };
          const explicitLinkedSel = typeof n.linkedFrameId === 'string' ? n.linkedFrameId.trim().toLowerCase() : '';
          let linkedFrame = explicitLinkedSel
            ? targetSheet.frames.find(f => f.id.toLowerCase() === explicitLinkedSel || f.code.toLowerCase() === explicitLinkedSel)
            : undefined;
          const explicitId = typeof n.id === 'string' && n.id.trim() ? n.id.trim() : '';
          let noteId = explicitId;
          if (!noteId) {
            if (linkedFrame) {
              noteId = `note-${linkedFrame.id}`;
            } else {
              let seq = nextNotes.length + 1;
              while (nextNotes.some(item => item.id === `note-${seq}`)) seq += 1;
              noteId = `note-${seq}`;
            }
          }
          const existingIdx = nextNotes.findIndex(item => item.id === noteId);
          const prior = existingIdx >= 0 ? nextNotes[existingIdx] : undefined;
          if (!linkedFrame && n.linkedFrameId === undefined && prior?.linkedFrameId) {
            const priorSel = prior.linkedFrameId.trim().toLowerCase();
            linkedFrame = targetSheet.frames.find(f => f.id.toLowerCase() === priorSel || f.code.toLowerCase() === priorSel);
          }
          editsExisting = existingIdx >= 0;
          if (!editsExisting && nextNotes.length >= MAX_BOARD_NOTES) {
            rejectPlanning(422, 'board_too_many_notes', `单张纸张最多容纳 ${MAX_BOARD_NOTES} 张方案便签`);
          }
          const explicitX = optFinite(n.x);
          const explicitY = optFinite(n.y);
          const explicitW = optFinite(n.width);
          const explicitH = optFinite(n.height);
          const height = Math.min(900, Math.max(88, explicitH ?? prior?.height ?? 156));
          if (linkedFrame && explicitY === undefined && !prior && linkedFrame.y - height - 20 < 40) {
            const shiftY = height + 20 + 48 - linkedFrame.y;
            targetSheet.frames = targetSheet.frames.map(f => ({ ...f, y: f.y + shiftY }));
            for (let ni = 0; ni < nextNotes.length; ni += 1) {
              nextNotes[ni] = { ...nextNotes[ni]!, y: nextNotes[ni]!.y + shiftY };
            }
            linkedFrame = targetSheet.frames.find(f => f.id === linkedFrame!.id) ?? linkedFrame;
          }
          const sanitized = sanitizeNote(
            {
              ...(prior ?? {}),
              ...n,
              id: noteId,
              title: typeof n.title === 'string' && n.title.trim() ? n.title : (prior?.title ?? '方案说明便签'),
              x: explicitX ?? prior?.x ?? (linkedFrame ? linkedFrame.x : 40 + nextNotes.length * 400),
              y: explicitY ?? prior?.y ?? (linkedFrame ? linkedFrame.y - height - 20 : 48),
              width: explicitW ?? prior?.width ?? (linkedFrame ? linkedFrame.width : 375),
              height,
              ...(linkedFrame ? { linkedFrameId: linkedFrame.id } : {}),
            },
            existingIdx >= 0 ? existingIdx : nextNotes.length,
            prior,
          );
          touchedNoteId = sanitized.id;
          if (existingIdx >= 0) nextNotes[existingIdx] = sanitized;
          else nextNotes.push(sanitized);
        }

        if (body.edge && typeof body.edge === 'object') {
          const e = body.edge as Record<string, unknown>;
          const fromCode = String(e.fromFrameCode ?? e.fromNode ?? '').trim().toLowerCase();
          const toCode = String(e.toFrameCode ?? e.toNode ?? '').trim().toLowerCase();
          const fromF = targetSheet.frames.find(f => f.code.toLowerCase() === fromCode || f.id.toLowerCase() === fromCode);
          const toF = targetSheet.frames.find(f => f.code.toLowerCase() === toCode || f.id.toLowerCase() === toCode);
          if (!fromF || !toF) {
            rejectPlanning(404, 'board_frame_not_found', '未找到连线起点或终点画框');
          }
          if (fromF!.id === toF!.id) {
            rejectPlanning(400, 'board_edge_self_loop', '画框不能连线指向自身');
          }
          const hasExplicitEdgeId = typeof e.id === 'string' && Boolean(e.id.trim());
          const edgeId = hasExplicitEdgeId
            ? String(e.id).trim().replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 64)
            : `edge-${fromF!.code}-${toF!.code}`.replace(/[^a-zA-Z0-9_-]/g, '-');
          const existingEdgeIdx = hasExplicitEdgeId
            ? nextEdges.findIndex(item => item.id === edgeId)
            : nextEdges.findIndex(item => item.id === edgeId || (item.fromNode === fromF!.id && item.toNode === toF!.id));
          const nextLabel = typeof e.label === 'string' && e.label.trim() ? e.label.trim().slice(0, 64) : undefined;
          if (existingEdgeIdx >= 0) {
            editsExisting = true;
            const prevEdge = nextEdges[existingEdgeIdx]!;
            touchedEdgeId = prevEdge.id;
            nextEdges[existingEdgeIdx] = {
              ...prevEdge,
              fromNode: fromF!.id,
              toNode: toF!.id,
              ...(nextLabel !== undefined ? { label: nextLabel } : {}),
            };
            for (let ei = nextEdges.length - 1; ei >= 0; ei -= 1) {
              if (ei !== existingEdgeIdx && nextEdges[ei]!.fromNode === fromF!.id && nextEdges[ei]!.toNode === toF!.id) {
                nextEdges.splice(ei, 1);
              }
            }
          } else {
            if (nextEdges.length >= MAX_BOARD_EDGES) {
              rejectPlanning(422, 'board_too_many_edges', `单张纸张最多支持 ${MAX_BOARD_EDGES} 条流程连线`);
            }
            touchedEdgeId = edgeId;
            nextEdges.push({
              id: edgeId,
              fromNode: fromF!.id,
              toNode: toF!.id,
              ...(nextLabel ? { label: nextLabel } : {}),
            });
          }
        }

        checkBoardRevision(current, body, editsExisting);
        sheets[targetSheetIdx] = {
          ...targetSheet,
          updatedAt: now,
          updatedBy: toBoardActorBrief(actor),
          lastChangeSummary: `${boardActorPrefix(actor)}更新了方案便签与连线`,
          ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
        };
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          current.activeSheetId,
        );
        return {
          result: {
            type: 'board.note.upsert',
            boardId,
            sheetId: targetSheet.id,
            ...(touchedNoteId ? { noteId: touchedNoteId } : {}),
            ...(touchedEdgeId ? { edgeId: touchedEdgeId } : {}),
            frameCount: updated.frames.length,
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async deleteNote(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawNoteSelector: unknown,
    input?: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const selector = typeof rawNoteSelector === 'string' ? rawNoteSelector.trim().toLowerCase() : '';
    if (!selector) rejectPlanning(400, 'invalid_board_note', '请提供要删除的便签 ID 或关联画框代号');
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'note.delete', boardId, selector, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        const targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
        const targetSheet = sheets[targetSheetIdx]!;
        const frameByCode = targetSheet.frames.find(
          f => f.code.toLowerCase() === selector || f.id.toLowerCase() === selector,
        );
        const targetNote = (targetSheet.notes ?? []).find(
          n =>
            n.id.toLowerCase() === selector ||
            (n.linkedFrameId && n.linkedFrameId.toLowerCase() === selector) ||
            (frameByCode && n.linkedFrameId === frameByCode.id),
        );
        if (!targetNote) {
          rejectPlanning(404, 'board_note_not_found', `草稿 ${boardId} 中未找到便签 ${String(rawNoteSelector)}`);
        }
        const nextNotes = (targetSheet.notes ?? []).filter(n => n.id !== targetNote!.id);
        const nextEdges = (targetSheet.edges ?? []).filter(
          e => e.fromNode !== targetNote!.id && e.toNode !== targetNote!.id,
        );
        sheets[targetSheetIdx] = {
          ...targetSheet,
          updatedAt: now,
          updatedBy: toBoardActorBrief(actor),
          lastChangeSummary: `${boardActorPrefix(actor)}移除了方案便签`,
          ...(nextNotes.length ? { notes: nextNotes } : { notes: undefined }),
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
        };
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          current.activeSheetId,
        );
        return {
          result: {
            type: 'board.note.delete',
            boardId,
            sheetId: targetSheet.id,
            noteId: targetNote!.id,
            frameCount: updated.frames.length,
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async deleteEdge(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawEdgeSelector: unknown,
    input?: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const selector = typeof rawEdgeSelector === 'string' ? rawEdgeSelector.trim().toLowerCase() : '';
    if (!selector) rejectPlanning(400, 'invalid_board_edges', '请提供要删除的连线 ID');
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'edge.delete', boardId, selector, ...body },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        const sheets = ensureBoardSheets(current);
        const targetSheetIdx = resolveTargetSheetIndex(boardId, sheets, body.sheetId, current.activeSheetId);
        const targetSheet = sheets[targetSheetIdx]!;
        const targetEdge = (targetSheet.edges ?? []).find(e => e.id.toLowerCase() === selector);
        if (!targetEdge) {
          rejectPlanning(404, 'board_edge_not_found', `草稿 ${boardId} 中未找到连线 ${String(rawEdgeSelector)}`);
        }
        const nextEdges = (targetSheet.edges ?? []).filter(e => e.id !== targetEdge!.id);
        sheets[targetSheetIdx] = {
          ...targetSheet,
          updatedAt: now,
          ...(nextEdges.length ? { edges: nextEdges } : { edges: undefined }),
        };
        const updated = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          sheets,
          current.activeSheetId,
        );
        return {
          result: {
            type: 'board.edge.delete',
            boardId,
            sheetId: targetSheet.id,
            edgeId: targetEdge!.id,
            frameCount: updated.frames.length,
          },
          board: updated,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async createShare(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    share: DesignBoardShareRecord;
    token?: string;
    sharePath?: string;
    apiPath?: string;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const rawHours = body.expiresInHours !== undefined ? Number(body.expiresInHours) : 168;
    if (!Number.isFinite(rawHours) || rawHours < 1 || rawHours > 24 * 90) {
      rejectPlanning(400, 'invalid_share_expiry', '免登录分享有效期须在 1 至 2160 小时（90 天）之间');
    }
    const expiresInHours = Math.round(rawHours);
    const label =
      typeof body.label === 'string' && body.label.trim()
        ? planningText(body.label, '分享备注', 80)
        : undefined;

    const trimmedRequestId =
      typeof body.requestId === 'string' && body.requestId.trim()
        ? body.requestId.trim().slice(0, 120)
        : undefined;
    const { canonicalId: shareStorePid } = this.jointGroupOf(projectId);
    const replayKey = trimmedRequestId ? `${shareStorePid}:${actor.id}:${trimmedRequestId}` : undefined;
    const deterministicToken = replayKey
      ? createHmac('sha256', this.ephemeralShareSecret).update(replayKey).digest('hex').slice(0, 32)
      : undefined;
    let committedAttemptToken: string | undefined;
    let committedAttemptShare: DesignBoardShareRecord | undefined;

    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'share.create', boardId, expiresInHours, label },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardSharePermission(current, actor, knownDesigns);
        const nowMs = new Date(now).getTime();
        const activeShares = (current.shares ?? []).filter(
          s => !s.revokedAt && new Date(s.expiresAt).getTime() > nowMs,
        );
        if (activeShares.length >= MAX_BOARD_SHARES) {
          rejectPlanning(422, 'board_too_many_shares', `单张画板最多保留 ${MAX_BOARD_SHARES} 条有效分享链接`);
        }

        const token = deterministicToken ?? randomBytes(16).toString('hex');
        const shareId = deterministicToken
          ? `BSH-${createHmac('sha256', this.ephemeralShareSecret).update(`id:${replayKey}`).digest('hex').slice(0, 8).toUpperCase()}`
          : `BSH-${randomBytes(4).toString('hex').toUpperCase()}`;
        const expiresAt = new Date(new Date(now).getTime() + expiresInHours * 3600 * 1000).toISOString();
        const record: DesignBoardShareRecord = {
          id: shareId,
          tokenHash: hashShareToken(token),
          tokenPrefix: token.slice(0, 8),
          ...(label ? { label } : {}),
          createdAt: now,
          expiresAt,
          createdBy: { id: actor.id, label: actor.label },
        };
        committedAttemptToken = token;
        committedAttemptShare = { ...record, tokenHash: '' };
        current.shares = [...(current.shares ?? []), record];
        current.updatedAt = now;
        current.revision = (current.revision ?? 1) + 1;
        return {
          result: { type: 'board.share.create', boardId, shareId },
          board: current,
        };
      },
    );

    const rawStoredShare = this.cache
      .get(shareStorePid)
      ?.boards.get(boardId)
      ?.shares?.find(s => s.id === receipt.result.shareId);
    const candidateToken = receipt.reused ? deterministicToken : committedAttemptToken;
    const resolvedToken =
      candidateToken && rawStoredShare && rawStoredShare.tokenHash === hashShareToken(candidateToken)
        ? candidateToken
        : undefined;

    const safeBoard = receipt.board!;
    const shareOut =
      (!receipt.reused ? committedAttemptShare : undefined) ??
      safeBoard.shares?.find(s => s.id === receipt.result.shareId) ?? {
        id: receipt.result.shareId ?? 'BSH-REUSED',
        tokenHash: '',
        tokenPrefix: '',
        createdAt: safeBoard.updatedAt,
        expiresAt: safeBoard.updatedAt,
        createdBy: { id: actor.id, label: actor.label },
      };

    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: safeBoard,
      share: shareOut,
      result: receipt.result,
      ...(resolvedToken
        ? {
            token: resolvedToken,
            sharePath: `/b/${resolvedToken}`,
            apiPath: `/api/public/design-boards/${resolvedToken}`,
          }
        : {}),
    };
  }

  async revokeShare(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawShareId: unknown,
    rawRequestId?: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const shareId =
      typeof rawShareId === 'string' && /^BSH-[A-Z0-9_-]{4,32}$/i.test(rawShareId.trim())
        ? rawShareId.trim().toUpperCase()
        : rejectPlanning(400, 'invalid_share_id', '请提供有效的分享链接编号 BSH-XXXX');

    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      rawRequestId,
      { op: 'share.revoke', boardId, shareId },
      (state, now) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardSharePermission(current, actor, knownDesigns);
        const target = (current.shares ?? []).find(s => s.id.toUpperCase() === shareId);
        if (!target) rejectPlanning(404, 'board_share_not_found', `未找到分享记录 ${shareId}`);
        target!.revokedAt = target!.revokedAt ?? now;
        current.updatedAt = now;
        current.revision = (current.revision ?? 1) + 1;
        return {
          result: { type: 'board.share.revoke', boardId, shareId },
          board: current,
        };
      },
    );
    return {
      ...receipt,
      board: receipt.board!,
      ...(receipt.result.dedupedByTopic ? { dedupedByTopic: true } : {}),
    };
  }

  async resolvePublicShare(
    rawToken: unknown,
    extraProjectIds: readonly string[] = [],
  ): Promise<{
    projectId: string;
    board: DesignBoardEntry;
    share: { id: string; expiresAt: string; label?: string };
  }> {
    if (typeof rawToken !== 'string' || !/^[a-f0-9]{32}$/.test(rawToken.trim())) {
      rejectPlanning(404, 'board_share_not_found', '未找到对应的公开自由画板分享链接');
    }
    const token = rawToken.trim();
    const targetHash = hashShareToken(token);
    const now = this.nowIso();

    const knownRealProjects = [...(this.deps.knownProjects?.() ?? []), ...extraProjectIds];
    const candidateProjects = new Set<string>([
      ...knownRealProjects,
      ...[...this.cache.keys()].filter(k => !k.startsWith('repo:')),
      ...this.cache.keys(),
    ]);

    for (const pid of candidateProjects) {
      const state = await this.load(pid);
      for (const board of state.boards.values()) {
        const hit = (board.shares ?? []).find(s => s.tokenHash === targetHash);
        if (!hit) continue;
        if (hit.revokedAt || hit.expiresAt <= now) {
          rejectPlanning(410, 'board_share_expired', '此画板分享链接已过期或已被创建者吊销');
        }
        const resolvedPid = pid.startsWith('repo:') && !board.projectId.startsWith('repo:') ? board.projectId : pid;
        return {
          projectId: resolvedPid,
          board: sanitizeBoardForPublicShare(board),
          share: {
            id: hit.id,
            expiresAt: hit.expiresAt,
            ...(hit.label ? { label: hit.label } : {}),
          },
        };
      }
    }
    return rejectPlanning(404, 'board_share_not_found', '未找到对应的公开自由画板分享链接');
  }

  async remove(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawRequestId?: unknown,
    options?: { expectedRevision?: number; skipIfRevisionChanged?: boolean },
  ): Promise<{ projectId: string; reused: boolean; result: DesignBoardReceiptResult }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      rawRequestId,
      { op: 'delete', boardId, ...(options?.expectedRevision !== undefined ? { expectedRevision: options.expectedRevision } : {}) },
      state => {
        const existing = state.boards.get(boardId);
        if (!existing) {
          if (options?.skipIfRevisionChanged) {
            return { result: { type: 'board.delete.noop', boardId } };
          }
          rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
        }
        requireBoardMutation(existing!, actor, knownDesigns);
        if (
          options?.expectedRevision !== undefined &&
          (existing!.revision ?? 1) !== options.expectedRevision
        ) {
          if (options.skipIfRevisionChanged) {
            return { result: { type: 'board.delete.skipped_changed', boardId } };
          }
          rejectPlanning(409, 'board_revision_conflict', '草稿已被并发修改，已终止删除以保护新增内容');
        }
        return {
          result: { type: 'board.delete', boardId },
          deletedBoardId: boardId,
        };
      },
    );
    return { projectId: receipt.projectId, reused: receipt.reused, result: receipt.result };
  }

  async renameGroupAcrossBoards(
    projectId: string,
    actor: DesignActor,
    fromGroup: string,
    toGroup: string | null,
  ): Promise<number> {
    requireRead(actor);
    if (actor.kind !== 'human') return 0;
    const cleanFrom = fromGroup.trim();
    const cleanTo = toGroup && toGroup.trim() && toGroup.trim() !== '未分组' ? toGroup.trim() : null;
    if (!cleanFrom || cleanFrom === cleanTo) return 0;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const state = await this.load(projectId);
    const targetIds = [...state.boards.values()]
      .filter(board => {
        if (board.scope || (board.group ?? '') !== cleanFrom) return false;
        const eff = knownDesigns.length ? attachBoardDesignReferences([board], knownDesigns)[0] : board;
        return canActorMutateBoard(eff, actor);
      })
      .map(board => board.id);
    let moved = 0;
    for (const targetId of targetIds) {
      const receipt = await this.mutate(
        projectId,
        actor,
        undefined,
        { boardId: targetId, fromGroup: cleanFrom, toGroup: cleanTo },
        (curState, now) => {
          const cur = curState.boards.get(targetId);
          if (!cur || cur.scope || (cur.group ?? '') !== cleanFrom) {
            return { result: { type: 'board.update' as const, boardId: targetId, frameCount: 0 } };
          }
          const eff = knownDesigns.length ? attachBoardDesignReferences([cur], knownDesigns)[0] : cur;
          if (!canActorMutateBoard(eff, actor)) {
            return { result: { type: 'board.update' as const, boardId: targetId, frameCount: 0 } };
          }
          const updated: DesignBoardEntry = {
            ...cur,
            ...(cleanTo ? { group: cleanTo } : { group: undefined }),
            updatedAt: now,
            revision: (cur.revision ?? 1) + 1,
          };
          return {
            result: { type: 'board.update' as const, boardId: updated.id, frameCount: 1 },
            board: updated,
          };
        },
      );
      moved += receipt.result.frameCount ?? 0;
    }
    return moved;
  }

  async renameOrClearTeamAcrossBoards(
    projectId: string,
    actor: DesignActor,
    teamId: string,
    nextLabel: string | null,
  ): Promise<number> {
    requireRead(actor);
    if (actor.kind !== 'human') return 0;
    const cleanTeamId = teamId.trim();
    const cleanLabel = nextLabel && nextLabel.trim() ? nextLabel.trim().slice(0, 80) : null;
    if (!cleanTeamId) return 0;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const state = await this.load(projectId);
    const targetIds = [...state.boards.values()]
      .filter(board => {
        if ((board.teamId ?? '') !== cleanTeamId) return false;
        if (cleanLabel !== null && board.teamLabel === cleanLabel) return false;
        const eff = knownDesigns.length ? attachBoardDesignReferences([board], knownDesigns)[0] : board;
        return canActorMutateBoard(eff, actor);
      })
      .map(board => board.id);
    let touched = 0;
    for (const targetId of targetIds) {
      const receipt = await this.mutate(
        projectId,
        actor,
        undefined,
        { boardId: targetId, teamId: cleanTeamId, nextTeamLabel: cleanLabel },
        (curState, now) => {
          const cur = curState.boards.get(targetId);
          if (!cur || (cur.teamId ?? '') !== cleanTeamId) {
            return { result: { type: 'board.update' as const, boardId: targetId, frameCount: 0 } };
          }
          if (cleanLabel !== null && cur.teamLabel === cleanLabel) {
            return { result: { type: 'board.update' as const, boardId: targetId, frameCount: 0 } };
          }
          const eff = knownDesigns.length ? attachBoardDesignReferences([cur], knownDesigns)[0] : cur;
          if (!canActorMutateBoard(eff, actor)) {
            return { result: { type: 'board.update' as const, boardId: targetId, frameCount: 0 } };
          }
          const updated: DesignBoardEntry = {
            ...cur,
            ...(cleanLabel !== null
              ? { teamId: cleanTeamId, teamLabel: cleanLabel }
              : { teamId: undefined, teamLabel: undefined }),
            updatedAt: now,
            revision: (cur.revision ?? 1) + 1,
          };
          return {
            result: { type: 'board.update' as const, boardId: updated.id, frameCount: 1 },
            board: updated,
          };
        },
      );
      touched += receipt.result.frameCount ?? 0;
    }
    return touched;
  }

  async listVersions(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
  ): Promise<{
    projectId: string;
    boardId: string;
    currentRevision: number;
    versions: DesignBoardVersionTag[];
  }> {
    const board = await this.get(projectId, actor, rawBoardId);
    return {
      projectId,
      boardId: board.id,
      currentRevision: board.revision ?? 1,
      versions: [...(board.versions ?? [])].sort((a, b) => b.version - a.version),
    };
  }

  async getVersionSnapshot(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawVersion: unknown,
    designs?: readonly DesignEntry[],
  ): Promise<{
    projectId: string;
    boardId: string;
    versionTag: DesignBoardVersionTag;
    board: DesignBoardEntry;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const versionNum = Number(rawVersion);
    if (!Number.isSafeInteger(versionNum) || versionNum < 1) {
      rejectPlanning(400, 'invalid_board_version', '画板版本号须为正整数');
    }
    const state = await this.load(projectId);
    const current = state.boards.get(boardId);
    if (!current) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
    const tag = (current!.versions ?? []).find(v => v.version === versionNum);
    if (!tag) {
      rejectPlanning(404, 'board_version_not_found', `画板 ${boardId} 中未找到版本 V${versionNum}`);
    }
    const { canonicalId, siblingIds } = this.jointGroupOf(projectId);
    const candidateStores = tag!.storeProjectId
      ? [tag!.storeProjectId]
      : [...new Set([current!.projectId, canonicalId, ...siblingIds].filter(Boolean))];
    let commit: DesignBoardCommit | undefined;
    for (const storePid of candidateStores) {
      if (this.store.forEachRevision) {
        await this.store.forEachRevision(storePid, tag!.commitRevision - 1, tag!.commitRevision, row => {
          commit = row;
        });
      } else {
        commit = (await this.store.read(storePid, tag!.commitRevision - 1)).find(
          row => row.revision === tag!.commitRevision,
        );
      }
      if (
        commit?.board?.id === boardId &&
        commit.board.createdAt === current!.createdAt &&
        (commit.board.revision ?? 1) === tag!.boardRevision
      ) {
        break;
      }
      commit = undefined;
    }
    const historical = commit?.board;
    if (!historical || historical.id !== boardId || historical.createdAt !== current!.createdAt) {
      rejectPlanning(404, 'board_version_snapshot_missing', `版本 V${versionNum} 的历史快照已不存在`);
    }
    const knownDesigns =
      designs ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    const merged: DesignBoardEntry = {
      ...sanitizeBoardForClient(historical!),
      versions: structuredClone(current!.versions ?? []),
    };
    return {
      projectId,
      boardId,
      versionTag: structuredClone(tag!),
      board: attachBoardDesignReferences([merged], knownDesigns)[0],
    };
  }

  async createVersion(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    version: DesignBoardVersionTag;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      { op: 'version.create', boardId, label: body.label, note: body.note, expectedRevision: body.expectedRevision },
      (state, now, storeProjectId) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);
        current.updatedAt = now;
        current.revision = (current.revision ?? 1) + 1;
        const labelArg =
          typeof body.label === 'string' && body.label.trim() ? body.label.trim() : true;
        const createdTag = appendBoardVersionSnapshotTag(
          current,
          state.revision + 1,
          actor,
          now,
          labelArg,
          body.note,
          storeProjectId,
        )!;
        return {
          result: {
            type: 'board.version.create',
            boardId,
            frameCount: current.frames.length,
            version: createdTag.version,
          },
          board: current,
        };
      },
    );
    const safeBoard = receipt.board!;
    const versionOut =
      (safeBoard.versions ?? []).find(v => v.version === receipt.result.version) ??
      (safeBoard.versions ?? []).at(-1)!;
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: safeBoard,
      version: versionOut,
      result: receipt.result,
    };
  }

  async rollbackVersion(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawVersion: unknown,
    input?: unknown,
  ): Promise<{
    projectId: string;
    reused: boolean;
    board: DesignBoardEntry;
    rolledBackTo: DesignBoardVersionTag;
    result: DesignBoardReceiptResult;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const knownDesigns = this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : [];
    const snapshotInfo = await this.getVersionSnapshot(projectId, actor, boardId, rawVersion, knownDesigns);
    const targetSnap = snapshotInfo.board;
    const targetTag = snapshotInfo.versionTag;

    const receipt = await this.mutate(
      projectId,
      actor,
      body.requestId,
      {
        op: 'version.rollback',
        boardId,
        targetVersion: targetTag.version,
        tagVersion: body.tagVersion,
        note: body.note,
      },
      (state, now, storeProjectId) => {
        const existing = state.boards.get(boardId);
        if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
        const current = structuredClone(existing!);
        requireBoardMutation(current, actor, knownDesigns);
        checkBoardRevision(current, body, false);

        const restoredSheets = ensureBoardSheets(targetSnap).map(s => ({
          ...structuredClone(s),
          frames: s.frames.map(f => {
            const { htmlOmitted: _ho, htmlBytes: _hb, previewMeta: _pm, ...clean } = f;
            return clean;
          }),
        }));
        const nextBoard: DesignBoardEntry = materializeBoardWithSheets(
          {
            ...current,
            updatedAt: now,
            revision: (current.revision ?? 1) + 1,
          },
          restoredSheets,
          targetSnap.activeSheetId,
        );
        const autoTag = appendBoardVersionSnapshotTag(
          nextBoard,
          state.revision + 1,
          actor,
          now,
          body.tagVersion,
          body.note ?? `回滚至 V${targetTag.version}（${targetTag.label}）`,
          storeProjectId,
        );
        return {
          result: {
            type: 'board.version.rollback',
            boardId,
            frameCount: nextBoard.frames.length,
            rolledBackToVersion: targetTag.version,
            ...(autoTag ? { version: autoTag.version } : {}),
          },
          board: nextBoard,
        };
      },
    );
    return {
      projectId: receipt.projectId,
      reused: receipt.reused,
      board: receipt.board!,
      rolledBackTo: targetTag,
      result: receipt.result,
    };
  }

  /** Read only the selected frame of an actual promotion in this project. */
  async handoffSnapshot(projectId: string, actor: DesignActor, rawBoardId: unknown, revision: number) {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const missing = (): never => rejectPlanning(404, 'board_handoff_missing', '选定画框快照不存在，请回读原需求');
    if (!Number.isSafeInteger(revision) || revision < 1) return missing();
    const state = await this.load(projectId);
    const current = state.boards.get(boardId);
    if (!current) return missing();
    const { canonicalId, siblingIds } = this.jointGroupOf(projectId);
    const handoffStores = [...new Set([canonicalId, ...siblingIds, current.projectId].filter(Boolean))];
    let commit: DesignBoardCommit | undefined;
    let matchedStorePid = canonicalId;
    for (const storePid of handoffStores) {
      let candidate: DesignBoardCommit | undefined;
      if (this.store.forEachRevision) {
        await this.store.forEachRevision(storePid, revision - 1, revision, row => { candidate = row; });
      } else {
        candidate = (await this.store.read(storePid, revision - 1)).find(row => row.revision === revision);
      }
      if (
        candidate?.projectId === storePid &&
        candidate.revision === revision &&
        candidate.board?.id === boardId &&
        candidate.board.createdAt === current.createdAt &&
        candidate.request.result.type === 'board.frame.promote-requirement' &&
        Boolean(candidate.request.pendingBriefPromotion)
      ) {
        commit = candidate;
        matchedStorePid = storePid;
        break;
      }
    }
    const board = commit?.board;
    if (!board || board.id !== boardId || board.createdAt !== current.createdAt ||
        commit?.projectId !== matchedStorePid || commit.revision !== revision ||
        commit.request.result.type !== 'board.frame.promote-requirement' || !commit.request.pendingBriefPromotion) return missing();
    const sheets = ensureBoardSheets(board);
    const recordedSheetId = commit.request.result.sheetId;
    const targetSheet = recordedSheetId
      ? sheets.find(s => s.id === recordedSheetId)
      : (sheets.find(
          s =>
            s.winnerFrameId === commit!.request.result.frameId &&
            s.frames.some(row => row.id === commit!.request.result.frameId),
        ) ??
        sheets.find(s => s.frames.some(row => row.id === commit!.request.result.frameId)) ??
        sheets[0]);
    if (!targetSheet) return missing();
    const frame = targetSheet.frames.find(row => row.id === commit!.request.result.frameId);
    const sheetWinner = recordedSheetId
      ? targetSheet.winnerFrameId
      : (targetSheet.winnerFrameId ?? board.winnerFrameId);
    if (!frame || frame.id !== sheetWinner) return missing();
    const resolvedHtml = resolveBoardFrameSrcDoc(frame);
    const sourceAnchor =
      commit.request.pendingBriefPromotion.sourceAnchor ??
      buildDesignSourceAnchor({
        boardId,
        sheetId: targetSheet.id,
        frameId: frame.id,
        frameCode: frame.code,
        frameTitle: frame.title,
        boardRevision: board.revision ?? 1,
        handoffRevision: revision,
        capturedAt: board.updatedAt,
        width: frame.width,
        height: frame.height,
        html: resolvedHtml,
      });
    return {
      boardId,
      revision,
      boardRevision: board.revision,
      designKey: commit.request.result.designKey,
      sourceAnchor,
      frame: { ...structuredClone(frame), html: resolvedHtml },
      notes: (targetSheet.notes ?? board.notes)?.filter(row => row.linkedFrameId === frame.id) ?? [],
    };
  }

  /**
   * 对照草稿（冻结 handoff 快照或当前指定画框）校验候选 HTML/正式稿渲染页的保真度。
   * 仅只读计算，不修改草稿状态；可供 G-15 本地脚本、MCP 与前端实时自查复用。
   */
  async checkBoardFidelity(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{
    projectId: string;
    boardId: string;
    anchor: DesignSourceAnchor;
    report: DesignFidelityReport;
  }> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' && !Array.isArray(input) ? input : {}) as Record<string, unknown>;
    const candidateHtml =
      typeof body.candidateHtml === 'string'
        ? body.candidateHtml
        : typeof body.html === 'string'
          ? body.html
          : '';
    if (!candidateHtml.trim()) {
      rejectPlanning(400, 'invalid_fidelity_html', '请提供待对账的候选页面 HTML（candidateHtml）');
    }
    if (Buffer.byteLength(candidateHtml, 'utf8') > 2 * 1024 * 1024) {
      rejectPlanning(413, 'fidelity_html_too_large', '待对账 HTML 超过 2 MiB 上限');
    }

    const rawHandoff = body.handoffRevision ?? body.handoff;
    const handoffRev =
      typeof rawHandoff === 'number' && Number.isSafeInteger(rawHandoff) && rawHandoff >= 1
        ? rawHandoff
        : typeof rawHandoff === 'string' && /^[1-9][0-9]*$/.test(rawHandoff.trim())
          ? Number(rawHandoff.trim())
          : undefined;

    let anchor: DesignSourceAnchor;
    if (handoffRev !== undefined) {
      const snap = await this.handoffSnapshot(projectId, actor, boardId, handoffRev);
      anchor = snap.sourceAnchor;
    } else {
      const board = await this.get(projectId, actor, boardId, undefined, undefined, body.sheetId);
      const rawSel =
        typeof body.frameCode === 'string' && body.frameCode.trim()
          ? body.frameCode.trim().toLowerCase()
          : typeof body.frameId === 'string' && body.frameId.trim()
            ? body.frameId.trim().toLowerCase()
            : '';
      const target = rawSel
        ? board.frames.find(f => f.code.toLowerCase() === rawSel || f.id.toLowerCase() === rawSel)
        : (board.frames.find(f => f.id === board.winnerFrameId) ?? board.frames[0]);
      if (!target) {
        rejectPlanning(404, 'board_frame_not_found', `草稿 ${boardId} 中未找到匹配画框`);
      }
      anchor = buildDesignSourceAnchor({
        boardId: board.id,
        sheetId: board.viewedSheetId ?? board.sheetId ?? board.activeSheetId ?? 'sheet-1',
        frameId: target!.id,
        frameCode: target!.code,
        frameTitle: target!.title,
        boardRevision: board.revision ?? 1,
        handoffRevision: 0,
        capturedAt: board.updatedAt,
        width: target!.width,
        height: target!.height,
        html: resolveBoardFrameSrcDoc(target!),
      });
    }

    const validDims = new Set<DesignFidelityDimension>(['layout', 'copy', 'palette', 'borders', 'visual']);
    const deviations: DesignFidelityDeviation[] = [];
    if (Array.isArray(body.deviations)) {
      for (const raw of body.deviations.slice(0, 24)) {
        if (!raw || typeof raw !== 'object') continue;
        const row = raw as Record<string, unknown>;
        const dim = typeof row.dimension === 'string' ? row.dimension.trim() : '';
        if (!validDims.has(dim as DesignFidelityDimension)) continue;
        deviations.push({
          ...(typeof row.screenId === 'string' && row.screenId.trim() ? { screenId: row.screenId.trim().slice(0, 64) } : {}),
          ...(typeof row.driftId === 'string' && row.driftId.trim() ? { driftId: row.driftId.trim().slice(0, 64) } : {}),
          dimension: dim as DesignFidelityDimension,
          what: typeof row.what === 'string' ? row.what.trim().slice(0, 240) : '',
          why: typeof row.why === 'string' ? row.why.trim().slice(0, 400) : '',
        });
      }
    }

    const visualSimilarity =
      typeof body.visualSimilarity === 'number' && Number.isFinite(body.visualSimilarity)
        ? body.visualSimilarity
        : undefined;
    const minScore =
      typeof body.minScore === 'number' && Number.isFinite(body.minScore)
        ? body.minScore
        : undefined;
    const prototypeDigest =
      typeof body.prototypeDigest === 'string' && /^[a-f0-9]{64}$/i.test(body.prototypeDigest.trim())
        ? body.prototypeDigest.trim().toLowerCase()
        : undefined;
    const width = typeof body.width === 'number' && Number.isFinite(body.width) ? body.width : undefined;
    const height = typeof body.height === 'number' && Number.isFinite(body.height) ? body.height : undefined;
    const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : undefined;
    const screenId = typeof body.screenId === 'string' && body.screenId.trim() ? body.screenId.trim().slice(0, 64) : undefined;

    const report = compareDesignHtmlAgainstAnchor(anchor, candidateHtml, {
      width,
      height,
      title,
      screenId,
      deviations,
      visualSimilarity,
      minScore,
      prototypeDigest,
      checkedAt: this.nowIso(),
    });
    return {
      projectId,
      boardId,
      anchor,
      report,
    };
  }

  async exportBoard(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    format: DesignBoardExportFormat = 'dc-html',
    frameSelector?: string,
    options?: { background?: 'dots' | 'solid'; sheetId?: string },
  ): Promise<{ filename: string; mime: string; content?: string; bytes?: Buffer; base64?: string }> {
    const board = await this.get(projectId, actor, rawBoardId, undefined, undefined, options?.sheetId);
    const selector = frameSelector?.trim();
    let targetFrame: DesignBoardFrame | undefined;
    if (selector) {
      targetFrame = board.frames.find(
        f =>
          f.id.toLowerCase() === selector.toLowerCase() ||
          f.code.toLowerCase() === selector.toLowerCase() ||
          f.file.toLowerCase() === selector.toLowerCase(),
      );
      if (!targetFrame) {
        rejectPlanning(404, 'board_frame_not_found', `画板 ${board.id} 中未找到画框 ${selector}`);
      }
    }

    const suffix = targetFrame ? `-${targetFrame.code.replace(/[^a-zA-Z0-9_-]/g, '') || targetFrame.id}` : '';
    const scopedNotes = targetFrame
      ? (board.notes ?? []).filter(n => n.linkedFrameId === targetFrame!.id)
      : board.notes;
    const scopedNodeIds = targetFrame
      ? new Set<string>([targetFrame.id, ...(scopedNotes ?? []).map(n => n.id)])
      : undefined;
    const scopedEdges =
      targetFrame && scopedNodeIds
        ? (board.edges ?? []).filter(e => scopedNodeIds.has(e.fromNode) && scopedNodeIds.has(e.toNode))
        : board.edges;
    const scopedBoard: DesignBoardEntry = targetFrame
      ? {
          ...board,
          frames: [targetFrame],
          notes: scopedNotes?.length ? scopedNotes : undefined,
          edges: scopedEdges?.length ? scopedEdges : undefined,
          winnerFrameId: board.winnerFrameId === targetFrame.id ? targetFrame.id : undefined,
        }
      : board;

    if (format === 'canvas') {
      return {
        filename: `${board.id}${suffix}.canvas`,
        mime: 'application/json; charset=utf-8',
        content: JSON.stringify(toJsonCanvasDocument(scopedBoard), null, 2) + '\n',
      };
    }
    if (format === 'tokens') {
      return {
        filename: `${board.id}${suffix}.tokens.json`,
        mime: 'application/json; charset=utf-8',
        content: JSON.stringify(buildW3cDesignTokensJson(scopedBoard), null, 2) + '\n',
      };
    }
    if (format === 'zip') {
      const zipBytes = Buffer.from(buildBoardZipBytes(scopedBoard));
      return {
        filename: `${board.id}${suffix}.zip`,
        mime: 'application/zip',
        bytes: zipBytes,
        base64: zipBytes.toString('base64'),
      };
    }
    if (format === 'png') {
      const bg = options?.background === 'solid' ? 'solid' : 'dots';
      const renderer = this.deps.renderSnapshot ?? renderWithOfflineChromium;
      const pngBytes = await renderer(scopedBoard, { format: 'png', background: bg, frameSelector: selector });
      if (!pngBytes) {
        return rejectPlanning(
          503,
          'board_export_renderer_unavailable',
          '当前环境离线浏览器渲染器暂不可用，无法导出真实画面 PNG 快照；请改用便携 .dc.html 或标准 .zip 导出完整源码包',
        );
      }
      return {
        filename: `${board.id}${suffix}-2x.png`,
        mime: 'image/png',
        bytes: pngBytes,
        base64: pngBytes.toString('base64'),
      };
    }
    if (format === 'pdf') {
      const renderer = this.deps.renderSnapshot ?? renderWithOfflineChromium;
      const pdfBytes = await renderer(scopedBoard, { format: 'pdf', background: 'solid', frameSelector: selector });
      if (!pdfBytes) {
        return rejectPlanning(
          503,
          'board_export_renderer_unavailable',
          '当前环境离线浏览器渲染器暂不可用，无法导出真实画面 PDF 评审讲义；请改用便携 .dc.html 或标准 .zip 导出完整源码包',
        );
      }
      return {
        filename: `${board.id}${suffix}-review.pdf`,
        mime: 'application/pdf',
        bytes: pdfBytes,
        base64: pdfBytes.toString('base64'),
      };
    }

    if (targetFrame) {
      return {
        filename: `${board.id}-${targetFrame.code.replace(/[^a-zA-Z0-9_-]/g, '') || targetFrame.id}.html`,
        mime: 'text/html; charset=utf-8',
        content: toPortableDcHtml(board, { singleFrameSelector: targetFrame.id }),
      };
    }
    return {
      filename: `${board.id}.dc.html`,
      mime: 'text/html; charset=utf-8',
      content: toPortableDcHtml(board),
    };
  }

  private rememberCoverInMem(cacheKey: string, bytes: Buffer): void {
    const MAX_MEM_COVERS = 64;
    if (this.coverMemCache.has(cacheKey)) {
      this.coverMemCache.delete(cacheKey);
    }
    this.coverMemCache.set(cacheKey, bytes);
    while (this.coverMemCache.size > MAX_MEM_COVERS) {
      const oldest = this.coverMemCache.keys().next().value;
      if (oldest === undefined) break;
      this.coverMemCache.delete(oldest);
    }
  }

  private coverDiskFilePath(boardId: string, digest: string): string | undefined {
    const dir = this.deps.coverCacheDir?.trim();
    if (!dir) return undefined;
    const safeBoard = boardId.toLowerCase().replace(/[^a-z0-9_-]/g, '');
    const safeDigest = digest.toLowerCase().replace(/[^a-f0-9]/g, '');
    if (!safeBoard || !safeDigest) return undefined;
    return path.join(dir, `${safeBoard}-${safeDigest}.png`);
  }

  private scheduleCoverDiskPrune(): void {
    const dir = this.deps.coverCacheDir?.trim();
    if (!dir || this.coverDiskPrunePending) return;
    this.coverDiskPrunePending = true;
    const MAX_DISK_COVERS = 240;
    void (async () => {
      try {
        const names = (await readdir(dir)).filter(name => name.endsWith('.png'));
        if (names.length <= MAX_DISK_COVERS) return;
        const stats = await Promise.all(
          names.map(async name => {
            const full = path.join(dir, name);
            const info = await stat(full).catch(() => null);
            return info ? { full, mtimeMs: info.mtimeMs } : null;
          }),
        );
        const valid = stats.filter((row): row is { full: string; mtimeMs: number } => Boolean(row));
        valid.sort((a, b) => a.mtimeMs - b.mtimeMs);
        const excess = valid.slice(0, Math.max(0, valid.length - MAX_DISK_COVERS));
        await Promise.all(excess.map(item => unlink(item.full).catch(() => {})));
      } catch {
        /* best-effort cache prune */
      } finally {
        this.coverDiskPrunePending = false;
      }
    })();
  }

  async renderBoardCoverPng(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
  ): Promise<
    | { status: 'ok'; bytes: Buffer; digest: string }
    | { status: 'busy' | 'empty' | 'unavailable'; digest?: string }
  > {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const state = await this.load(projectId);
    const found = state.boards.get(boardId);
    if (!found) rejectPlanning(404, 'board_not_found', `未找到设计草稿 ${boardId}`);
    checkDraftTarget(actor, projectId, found);
    const digest = computeBoardCoverDigest(found!);
    if (!digest) return { status: 'empty' };

    const cacheKey = `${found!.id}:${digest}`;
    const memHit = this.coverMemCache.get(cacheKey);
    if (memHit) {
      this.rememberCoverInMem(cacheKey, memHit);
      return { status: 'ok', bytes: memHit, digest };
    }

    const diskPath = this.coverDiskFilePath(found!.id, digest);
    if (diskPath) {
      const diskBytes = await readFile(diskPath).catch(() => null);
      if (isValidPngBuffer(diskBytes)) {
        this.rememberCoverInMem(cacheKey, diskBytes);
        return { status: 'ok', bytes: diskBytes, digest };
      }
      if (diskBytes) {
        // Remove corrupted or truncated partial cache file instead of serving it
        await unlink(diskPath).catch(() => {});
      }
    }

    const renderer = this.deps.renderSnapshot;
    if (!renderer) {
      return { status: 'unavailable', digest };
    }

    const existing = this.coverInFlight.get(cacheKey);
    if (existing) {
      const bytes = await existing;
      return bytes ? { status: 'ok', bytes, digest } : { status: 'unavailable', digest };
    }

    const MAX_CONCURRENT_COVERS = 2;
    const MAX_QUEUED_COVERS = 12;
    if (this.coverActiveCount >= MAX_CONCURRENT_COVERS && this.coverWaitQueue.length >= MAX_QUEUED_COVERS) {
      return { status: 'busy', digest };
    }

    // Reserve concurrency slot synchronously before awaiting to prevent overshoot under burst arrivals
    let waitForSlot: Promise<void> | undefined;
    if (this.coverActiveCount < MAX_CONCURRENT_COVERS) {
      this.coverActiveCount += 1;
    } else {
      waitForSlot = new Promise<void>(resolve => {
        this.coverWaitQueue.push(resolve);
      });
    }

    const boardForRender = sanitizeBoardForClient(found!);
    const task = (async (): Promise<Buffer | null> => {
      if (waitForSlot) {
        await waitForSlot;
      }
      try {
        const bytes = await renderer(boardForRender, {
          format: 'png',
          background: 'solid',
          coverMode: true,
        });
        const rawLen = bytes?.length ?? 0;
        if (isValidPngBuffer(bytes)) {
          this.coverConsecutiveFailures = 0;
          this.coverTotalSuccesses += 1;
          this.rememberCoverInMem(cacheKey, bytes);
          if (diskPath && this.deps.coverCacheDir) {
            await mkdir(this.deps.coverCacheDir, { recursive: true }).catch(() => {});
            const tmpPath = `${diskPath}.${randomBytes(4).toString('hex')}.tmp`;
            try {
              await writeFile(tmpPath, bytes);
              await rename(tmpPath, diskPath);
            } catch {
              await unlink(tmpPath).catch(() => {});
            }
            this.scheduleCoverDiskPrune();
          }
          return bytes;
        }
        this.recordCoverDegradation(
          projectId,
          found!.id,
          digest,
          rawLen > 0 ? `invalid_png_bytes(${rawLen})` : 'empty_renderer_output',
        );
        return null;
      } catch (err) {
        const msg = err instanceof Error ? err.message.slice(0, 160) : 'renderer_exception';
        this.recordCoverDegradation(projectId, found!.id, digest, msg || 'renderer_exception');
        return null;
      } finally {
        const nextWaiter = this.coverWaitQueue.shift();
        if (nextWaiter) {
          // Transfer slot atomically to queued waiter without decrementing active count
          nextWaiter();
        } else {
          this.coverActiveCount = Math.max(0, this.coverActiveCount - 1);
        }
      }
    })();

    this.coverInFlight.set(cacheKey, task);
    try {
      const bytes = await task;
      return bytes ? { status: 'ok', bytes, digest } : { status: 'unavailable', digest };
    } finally {
      this.coverInFlight.delete(cacheKey);
    }
  }
}
