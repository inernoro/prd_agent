import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { DesignEntry, DesignScope } from '../shared/design-workspace.js';
import {
  applyJsonCanvasDocument,
  arrangeBoardFrames,
  attachBoardDesignReferences,
  buildW3cDesignTokensJson,
  parsePortableDcHtml,
  summarizeBoardDeviceHint,
  toJsonCanvasDocument,
  toPortableDcHtml,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardLayoutMode,
  type DesignBoardTemplateKind,
  type JsonCanvasDocument,
} from '../shared/design-board.js';
import type { DesignActor } from './design-workspace.js';
import { parseDesignScope } from './design-package.js';
import { PlanningError, planningText, rejectPlanning } from './engineering-planning-input.js';
import type { ProjectRevisionStore } from './project-revision-store.js';

const MAX_BOARD_FRAMES = 40;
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
const SECRET_LEAK_PATTERN =
  /(?:\bAI_ACCESS_KEY\s*=\s*\S+|\bcds[pu]_[A-Za-z0-9_-]{12,}|\bghp_[A-Za-z0-9]{20,}|\bsk-(?:ant|proj)-[A-Za-z0-9_-]{16,})/i;

export type DesignBoardReceiptResult = {
  type: string;
  boardId: string;
  frameId?: string;
  frameCount?: number;
};

type RequestReceipt = {
  key: string;
  fingerprint: string;
  result: DesignBoardReceiptResult;
};

export type DesignBoardCommit = {
  projectId: string;
  revision: number;
  request: RequestReceipt;
  board?: DesignBoardEntry;
  deletedBoardId?: string;
};

type BoardProjectState = {
  revision: number;
  boards: Map<string, DesignBoardEntry>;
  requests: Map<string, RequestReceipt>;
};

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

function requireWrite(actor: DesignActor) {
  requireRead(actor);
  if (!actor.permissions.includes('write')) {
    rejectPlanning(403, 'design_write_required', '当前凭据没有画板写入权限');
  }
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
  return value === 'row' || value === 'grid' || value === 'freeform' ? value : fallback;
}

function checkNoSecretInHtml(html: string) {
  if (SECRET_LEAK_PATTERN.test(html)) {
    rejectPlanning(422, 'board_secret_rejected', '画板 HTML 不得包含访问密钥或私有令牌');
  }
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
    typeof item.template === 'string' && VALID_TEMPLATES.has(item.template as DesignBoardTemplateKind)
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

  return {
    id: idRaw,
    code,
    title,
    file,
    x: Math.max(-8000, Math.min(16000, x)),
    y: Math.max(-8000, Math.min(16000, y)),
    width,
    height,
    ...(template ? { template } : {}),
    ...(html !== undefined ? { html } : {}),
  };
}

function summarizeBoardForLibrary(board: DesignBoardEntry): DesignBoardEntry {
  return {
    ...board,
    frames: board.frames.map(frame => {
      if (!frame.html) return { ...frame };
      const htmlBytes = Buffer.byteLength(frame.html, 'utf8');
      const { html: _omitted, ...rest } = frame;
      return {
        ...rest,
        htmlBytes,
        htmlOmitted: true,
      };
    }),
  };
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
      y: 24,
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
      y: 24,
      width: 480,
      height: 400,
      template: 'cds-lanes',
    },
  ];
}

function fingerprintPayload(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value ?? {})).digest('hex');
}

export class DesignBoardService {
  private readonly cache = new Map<string, BoardProjectState>();

  constructor(
    private readonly store: ProjectRevisionStore<DesignBoardCommit> = new InMemoryBoardRevisionStore(),
    private readonly deps: {
      now?: () => Date;
      readDesigns?: (projectId: string, actor: DesignActor) => Promise<DesignEntry[]>;
    } = {},
  ) {}

  private nowIso(): string {
    return (this.deps.now ?? (() => new Date()))().toISOString();
  }

  private async load(projectId: string): Promise<BoardProjectState> {
    let state = this.cache.get(projectId);
    if (!state) {
      state = {
        revision: 0,
        boards: new Map(),
        requests: new Map(),
      };
    }
    const commits = await this.store.read(projectId, state.revision);
    for (const commit of commits) {
      state.revision = commit.revision;
      if (commit.request?.key) state.requests.set(commit.request.key, commit.request);
      if (commit.deletedBoardId) {
        state.boards.delete(commit.deletedBoardId);
      } else if (commit.board) {
        state.boards.set(commit.board.id, structuredClone(commit.board));
      }
    }
    this.cache.set(projectId, state);
    return state;
  }

  private async mutate(
    projectId: string,
    actor: DesignActor,
    rawRequestId: unknown,
    payload: unknown,
    apply: (state: BoardProjectState, now: string) => {
      result: DesignBoardReceiptResult;
      board?: DesignBoardEntry;
      deletedBoardId?: string;
    },
  ): Promise<{ projectId: string; reused: boolean; board?: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    const requestId =
      typeof rawRequestId === 'string' && rawRequestId.trim()
        ? rawRequestId.trim().slice(0, 120)
        : randomUUID();
    const requestKey = `${actor.id}:${requestId}`;
    const fingerprint = fingerprintPayload(payload);

    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.load(projectId);
      const prior = state.requests.get(requestKey);
      if (prior) {
        if (prior.fingerprint !== fingerprint) {
          rejectPlanning(409, 'board_request_conflict', '同一 requestId 不能用于不同画板写入参数');
        }
        const savedBoard = state.boards.get(prior.result.boardId);
        return {
          projectId,
          reused: true,
          ...(savedBoard ? { board: structuredClone(savedBoard) } : {}),
          result: prior.result,
        };
      }

      const now = this.nowIso();
      const next = apply(state, now);
      const commit: DesignBoardCommit = {
        projectId,
        revision: state.revision + 1,
        request: { key: requestKey, fingerprint, result: next.result },
        ...(next.board ? { board: next.board } : {}),
        ...(next.deletedBoardId ? { deletedBoardId: next.deletedBoardId } : {}),
      };
      if (await this.store.append(commit)) {
        await this.load(projectId);
        return {
          projectId,
          reused: false,
          ...(next.board ? { board: structuredClone(next.board) } : {}),
          result: next.result,
        };
      }
    }
    throw new PlanningError(503, 'board_busy', '自由画板写入繁忙，请沿用原 requestId 重试');
  }

  async list(
    projectId: string,
    actor: DesignActor,
    options?: { summary?: boolean; designs?: readonly DesignEntry[] },
  ): Promise<DesignBoardEntry[]> {
    requireRead(actor);
    const state = await this.load(projectId);
    const ordered = [...state.boards.values()]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id))
      .map(board => (options?.summary ? summarizeBoardForLibrary(board) : structuredClone(board)));
    const designs =
      options?.designs ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    return attachBoardDesignReferences(ordered, designs);
  }

  async get(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    designs?: readonly DesignEntry[],
  ): Promise<DesignBoardEntry> {
    requireRead(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const state = await this.load(projectId);
    const found = state.boards.get(boardId);
    if (!found) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
    const knownDesigns =
      designs ?? (this.deps.readDesigns ? await this.deps.readDesigns(projectId, actor).catch(() => []) : []);
    return attachBoardDesignReferences([structuredClone(found!)], knownDesigns)[0];
  }

  async create(
    projectId: string,
    actor: DesignActor,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireWrite(actor);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const receipt = await this.mutate(projectId, actor, body.requestId, body, (state, now) => {
      const requestedId = typeof body.id === 'string' && body.id.trim() ? normalizeBoardId(body.id) : undefined;
      if (requestedId && state.boards.has(requestedId)) {
        rejectPlanning(409, 'board_already_exists', `自由画板 ${requestedId} 已存在`);
      }
      const id = requestedId ?? generateBoardId(state.boards);

      let importedFrames: DesignBoardFrame[] | undefined;
      let importedTitle: string | undefined;
      if (typeof body.dcHtml === 'string' && body.dcHtml.trim()) {
        checkNoSecretInHtml(body.dcHtml);
        const parsed = parsePortableDcHtml(
          body.dcHtml,
          typeof body.fileName === 'string' ? body.fileName : `${id}.dc.html`,
        );
        importedFrames = parsed.frames;
        importedTitle = parsed.title;
      }

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? planningText(body.title, '画板标题', 180)
          : importedTitle
            ? planningText(importedTitle, '画板标题', 180)
            : '未命名自由画板';
      const scope: DesignScope | undefined = body.scope !== undefined ? parseDesignScope(body.scope) : undefined;
      const group =
        typeof body.group === 'string' && body.group.trim()
          ? planningText(body.group, '画板文件夹', 100)
          : undefined;
      const defaultLayout = sanitizeLayoutMode(body.defaultLayout, 'row');

      const rawFrames = Array.isArray(body.frames)
        ? body.frames
        : importedFrames ?? defaultStarterFrames(id);
      if (rawFrames.length > MAX_BOARD_FRAMES) {
        rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
      }
      let frames = rawFrames.map((item, idx) => sanitizeFrame(item, idx));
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
          frames,
        };
        frames = applyJsonCanvasDocument(tempBoard, body.canvas as Partial<JsonCanvasDocument>).frames;
      }
      if (body.arrangeLayout === true) {
        frames = arrangeBoardFrames(frames, defaultLayout);
      }

      const deviceHint =
        typeof body.deviceHint === 'string' && body.deviceHint.trim()
          ? planningText(body.deviceHint, '设备摘要', 80)
          : summarizeBoardDeviceHint(frames);
      const referencedByDesignId =
        typeof body.referencedByDesignId === 'string' && /^DSN-[A-Z0-9-]+$/i.test(body.referencedByDesignId.trim())
          ? body.referencedByDesignId.trim().toUpperCase()
          : undefined;

      const board: DesignBoardEntry = {
        id,
        projectId,
        title,
        ...(scope ? { scope } : {}),
        ...(group ? { group } : {}),
        createdAt: now,
        updatedAt: now,
        author: { id: actor.id, label: actor.label },
        defaultLayout,
        deviceHint,
        ...(referencedByDesignId ? { referencedByDesignId } : {}),
        frames,
      };
      return {
        result: { type: 'board.create', boardId: id, frameCount: frames.length },
        board,
      };
    });
    return { ...receipt, board: receipt.board! };
  }

  async update(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireWrite(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
    const receipt = await this.mutate(projectId, actor, body.requestId, { boardId, ...body }, (state, now) => {
      const existing = state.boards.get(boardId);
      if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
      const current = existing!;
      const byId = new Map(current.frames.map(f => [f.id, f]));
      const byCode = new Map(current.frames.map(f => [f.code.toLowerCase(), f]));

      const title =
        typeof body.title === 'string' && body.title.trim()
          ? planningText(body.title, '画板标题', 180)
          : current.title;
      const scope =
        body.scope === null
          ? undefined
          : body.scope !== undefined
            ? parseDesignScope(body.scope)
            : current.scope;
      const group =
        body.group === null
          ? undefined
          : typeof body.group === 'string' && body.group.trim()
            ? planningText(body.group, '画板文件夹', 100)
            : current.group;
      const defaultLayout = sanitizeLayoutMode(body.defaultLayout, current.defaultLayout);

      let frames = current.frames;
      if (Array.isArray(body.frames)) {
        if (body.frames.length > MAX_BOARD_FRAMES) {
          rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
        }
        frames = body.frames.map((raw, idx) => {
          const obj = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
          const prev =
            (typeof obj.id === 'string' ? byId.get(obj.id) : undefined) ??
            (typeof obj.code === 'string' ? byCode.get(obj.code.toLowerCase()) : undefined);
          return sanitizeFrame(raw, idx, prev);
        });
      }

      if (body.canvas && typeof body.canvas === 'object') {
        frames = applyJsonCanvasDocument({ ...current, frames }, body.canvas as Partial<JsonCanvasDocument>).frames;
      }

      const deviceHint =
        typeof body.deviceHint === 'string' && body.deviceHint.trim()
          ? planningText(body.deviceHint, '设备摘要', 80)
          : summarizeBoardDeviceHint(frames);
      const referencedByDesignId =
        body.referencedByDesignId === null
          ? undefined
          : typeof body.referencedByDesignId === 'string' && /^DSN-[A-Z0-9-]+$/i.test(body.referencedByDesignId.trim())
            ? body.referencedByDesignId.trim().toUpperCase()
            : current.referencedByDesignId;

      const updated: DesignBoardEntry = {
        ...current,
        title,
        ...(scope ? { scope } : { scope: undefined }),
        ...(group ? { group } : { group: undefined }),
        updatedAt: now,
        defaultLayout,
        deviceHint,
        ...(referencedByDesignId ? { referencedByDesignId } : { referencedByDesignId: undefined }),
        frames,
      };
      return {
        result: { type: 'board.update', boardId, frameCount: frames.length },
        board: updated,
      };
    });
    return { ...receipt, board: receipt.board! };
  }

  async upsertFrame(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    input: unknown,
  ): Promise<{ projectId: string; reused: boolean; board: DesignBoardEntry; result: DesignBoardReceiptResult }> {
    requireWrite(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const body = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;

    const receipt = await this.mutate(projectId, actor, body.requestId, { boardId, op: 'frame', ...body }, (state, now) => {
      const existing = state.boards.get(boardId);
      if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
      const current = existing!;
      const nextFrames = current.frames.map(f => ({ ...f }));

      // Multi-artboard .dc.html import or single HTML file import
      if (typeof body.dcHtml === 'string' && body.dcHtml.trim()) {
        checkNoSecretInHtml(body.dcHtml);
        const parsed = parsePortableDcHtml(
          body.dcHtml,
          typeof body.file === 'string' ? body.file : 'imported.dc.html',
          nextFrames.length,
        );
        let lastFrameId = nextFrames.at(-1)?.id;
        for (const incoming of parsed.frames) {
          const hitIndex = nextFrames.findIndex(
            f => f.id === incoming.id || f.code.toLowerCase() === incoming.code.toLowerCase(),
          );
          if (hitIndex >= 0) {
            nextFrames[hitIndex] = sanitizeFrame(
              { ...nextFrames[hitIndex], ...incoming },
              hitIndex,
              nextFrames[hitIndex],
            );
            lastFrameId = nextFrames[hitIndex].id;
          } else {
            if (nextFrames.length >= MAX_BOARD_FRAMES) {
              rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
            }
            const maxX = nextFrames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
            const positioned = sanitizeFrame(
              { ...incoming, x: nextFrames.length ? maxX + 24 : 32, y: nextFrames[0]?.y ?? 24 },
              nextFrames.length,
            );
            nextFrames.push(positioned);
            lastFrameId = positioned.id;
          }
        }
        const updated: DesignBoardEntry = {
          ...current,
          updatedAt: now,
          deviceHint: summarizeBoardDeviceHint(nextFrames),
          frames: nextFrames,
        };
        return {
          result: { type: 'board.frame.upsert', boardId, frameId: lastFrameId, frameCount: nextFrames.length },
          board: updated,
        };
      }

      const codeKey = typeof body.code === 'string' ? body.code.trim().toLowerCase() : '';
      const idKey = typeof body.id === 'string' ? body.id.trim() : '';
      const hitIndex = nextFrames.findIndex(
        f => (idKey && f.id === idKey) || (codeKey && f.code.toLowerCase() === codeKey),
      );
      let frameId: string;
      if (hitIndex >= 0) {
        const merged = sanitizeFrame({ ...nextFrames[hitIndex], ...body }, hitIndex, nextFrames[hitIndex]);
        nextFrames[hitIndex] = merged;
        frameId = merged.id;
      } else {
        if (nextFrames.length >= MAX_BOARD_FRAMES) {
          rejectPlanning(422, 'board_too_many_frames', `单张画板最多容纳 ${MAX_BOARD_FRAMES} 张 HTML 画面`);
        }
        const maxX = nextFrames.reduce((acc, f) => Math.max(acc, f.x + f.width), 8);
        const defaultWidth = current.frames[0]?.width ?? 375;
        const defaultHeight = current.frames[0]?.height ?? 520;
        const added = sanitizeFrame(
          {
            width: defaultWidth,
            height: defaultHeight,
            ...body,
            x: body.x !== undefined ? body.x : nextFrames.length ? maxX + 24 : 32,
            y: body.y !== undefined ? body.y : nextFrames[0]?.y ?? 24,
          },
          nextFrames.length,
        );
        nextFrames.push(added);
        frameId = added.id;
      }

      const updated: DesignBoardEntry = {
        ...current,
        updatedAt: now,
        deviceHint: summarizeBoardDeviceHint(nextFrames),
        frames: nextFrames,
      };
      return {
        result: { type: 'board.frame.upsert', boardId, frameId, frameCount: nextFrames.length },
        board: updated,
      };
    });
    return { ...receipt, board: receipt.board! };
  }

  async remove(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    rawRequestId?: unknown,
  ): Promise<{ projectId: string; reused: boolean; result: DesignBoardReceiptResult }> {
    requireWrite(actor);
    const boardId = normalizeBoardId(rawBoardId);
    const receipt = await this.mutate(projectId, actor, rawRequestId, { op: 'delete', boardId }, state => {
      const existing = state.boards.get(boardId);
      if (!existing) rejectPlanning(404, 'board_not_found', `未找到自由画板 ${boardId}`);
      if (!actor.steward && existing!.author.id !== actor.id) {
        rejectPlanning(403, 'board_owner_required', '只有画板创建者或系统所有者可以删除该画板');
      }
      return {
        result: { type: 'board.delete', boardId },
        deletedBoardId: boardId,
      };
    });
    return { projectId: receipt.projectId, reused: receipt.reused, result: receipt.result };
  }

  async exportBoard(
    projectId: string,
    actor: DesignActor,
    rawBoardId: unknown,
    format: 'dc-html' | 'canvas' | 'tokens' = 'dc-html',
    frameSelector?: string,
  ): Promise<{ filename: string; mime: string; content: string }> {
    const board = await this.get(projectId, actor, rawBoardId);
    if (format === 'canvas') {
      return {
        filename: `${board.id}.canvas`,
        mime: 'application/json; charset=utf-8',
        content: JSON.stringify(toJsonCanvasDocument(board), null, 2) + '\n',
      };
    }
    if (format === 'tokens') {
      return {
        filename: `${board.id}.tokens.json`,
        mime: 'application/json; charset=utf-8',
        content: JSON.stringify(buildW3cDesignTokensJson(board), null, 2) + '\n',
      };
    }
    const selector = frameSelector?.trim();
    if (selector) {
      const target = board.frames.find(
        f =>
          f.id.toLowerCase() === selector.toLowerCase() ||
          f.code.toLowerCase() === selector.toLowerCase() ||
          f.file.toLowerCase() === selector.toLowerCase(),
      );
      if (!target) {
        rejectPlanning(404, 'board_frame_not_found', `画板 ${board.id} 中未找到画框 ${selector}`);
      }
      return {
        filename: `${board.id}-${target!.code.replace(/[^a-zA-Z0-9_-]/g, '') || target!.id}.html`,
        mime: 'text/html; charset=utf-8',
        content: toPortableDcHtml(board, { singleFrameSelector: target!.id }),
      };
    }
    return {
      filename: `${board.id}.dc.html`,
      mime: 'text/html; charset=utf-8',
      content: toPortableDcHtml(board),
    };
  }
}
