// 设计临时区服务。独立存储（自己的修订序列），不读也不写正式稿件的状态：
// 正式版本号、验收、定稿、签收、交接都碰不到这里的内容。
// 只保留会造成实际伤害的那一条判据：上传和写入的内容不能带凭据、真实邮箱或本部署的站点（和 G-08 同一份函数），
// 外加体积上限。转正不在这里发布：正式版本照常走完整门禁和真人自检，发布成功后在这里登记链接。
import { createHash, randomUUID } from 'node:crypto';
import {
  applyDesignScratchEvent, designScratchLimits, designScratchSummary,
  type DesignScratchEvent, type DesignScratchItem, type DesignScratchList, type DesignScratchStatus,
} from '../shared/design-scratch.js';
import type { DesignAuthor, DesignModuleRef, DesignSystem } from '../shared/design-workspace.js';
import { designPublicationGateLimit, inspectDesignPrivacy } from '../shared/design-publication-rules.mjs';
import { hostedDomain } from './design-publication-gate.js';
import { designId, designScopeId } from './design-package.js';
import { rejectPlanning } from './engineering-planning-input.js';
import type { ProjectRevisionAsset, ProjectRevisionStore } from './project-revision-store.js';
import type { DesignActor } from './design-workspace.js';

export type DesignScratchCommit = {
  projectId: string; revision: number; request: { key: string; fingerprint: string; result: DesignScratchReceipt['result'] };
  event: DesignScratchEvent; assets?: ProjectRevisionAsset[];
};
export type DesignScratchReceipt = { projectId: string; reused: boolean; result: { itemId: string; revision: number; number?: number; commentId?: string } };

type ScratchState = {
  revision: number; items: Map<string, DesignScratchItem>; requests: Map<string, DesignScratchCommit['request']>;
  /** 稿件版本的内容在哪一条修订里：itemId/number → [修订号, 资产编号] */
  assets: Map<string, [number, string]>;
};

const invalid = (message: string): never => rejectPlanning(400, 'invalid_design', message);
const forbidden = (message: string): never => rejectPlanning(403, 'design_forbidden', message);
const digest = (value: string | Buffer) => createHash('sha256').update(value).digest('hex');
const author = ({ id, label, kind, designRole }: DesignActor): DesignAuthor =>
  ({ id, label, kind: kind === 'human' ? 'person' : designRole ?? 'agent' });
const canWrite = (actor: DesignActor) => actor.permissions.includes('write');
const canComment = (actor: DesignActor) => canWrite(actor) || actor.feedback === true;
const controlChars = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u;
/** 写成赋值的凭据（Bearer 头、apiKey / secret / token / password = "…"）：和 gate.mjs 本地查的同一条 */
const assignedSecret = /(Bearer\s+[A-Za-z0-9._~+/-]{24,}|(?:api[_-]?key|secret|token|password|projectKey)["']?\s*[:=]\s*["'][A-Za-z0-9._~+/-]{16,}["'])/i;

function text(value: unknown, field: string, max: number, options: { optional?: boolean; empty?: boolean } = {}): string | undefined {
  if (value === undefined && options.optional) return undefined;
  if (typeof value !== 'string') return invalid(`${field}应为文字`);
  const trimmed = value.replace(/\r\n/g, '\n').trim();
  if ((!trimmed && !options.empty) || trimmed.length > max) return invalid(`${field}请填写 ${options.empty ? 0 : 1} 至 ${max} 个字`);
  if (controlChars.test(trimmed)) return invalid(`${field}含有不可见的控制字符`);
  return trimmed;
}
function object(value: unknown, fields: readonly string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('请提交 JSON 对象');
  const input = value as Record<string, unknown>;
  const extra = Object.keys(input).filter(key => !fields.includes(key));
  if (extra.length) invalid(`不支持的字段：${extra.join('、')}`);
  return input;
}
function positive(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) return invalid(`请填写有效的${field}`);
  return value;
}

export class DesignScratchService {
  private readonly latest = new Map<string, ScratchState>();

  constructor(private readonly store: ProjectRevisionStore<DesignScratchCommit>, private readonly deps: {
    publicBaseUrl?: string;
    now?: () => Date;
    /** 转正登记时核对正式版本存在：返回该稿件的最新正式版本号，没有这份稿件返回 undefined */
    formalLatestVersion?: (projectId: string, actor: DesignActor, designId: string) => Promise<number | undefined>;
    /** 项目登记的系统和模块（设计接入清单）。归属只能选这里有的 */
    systems?: (projectId: string, actor: DesignActor) => Promise<DesignSystem[]>;
  } = {}) {}

  private async scope(projectId: string, actor: DesignActor, value: unknown): Promise<DesignModuleRef | null | undefined> {
    if (value === undefined || value === null) return value;
    if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid('归属写成 { systemId, moduleId }');
    const input = object(value, ['systemId', 'moduleId']);
    const ref = { systemId: designScopeId(input.systemId, '系统编号'), moduleId: designScopeId(input.moduleId, '模块编号') };
    const systems = await this.deps.systems?.(projectId, actor) ?? [];
    const system = systems.find(row => row.id === ref.systemId);
    if (!system?.modules.some(row => row.id === ref.moduleId)) invalid('所选系统或模块没有在本项目登记，请在设计页的系统和模块里选');
    return ref;
  }

  private async load(projectId: string): Promise<ScratchState> {
    const base = this.latest.get(projectId);
    const commits = await this.store.read(projectId, base?.revision ?? 0);
    if (base && !commits.length) return base;
    const state: ScratchState = { revision: base?.revision ?? 0, items: new Map(base?.items), requests: new Map(base?.requests), assets: new Map(base?.assets) };
    for (const commit of commits) {
      if (commit.projectId !== projectId || commit.revision !== state.revision + 1) throw new Error('Design scratch history is inconsistent');
      state.revision = commit.revision;
      state.requests.set(commit.request.key, commit.request);
      if (commit.event.type === 'version') state.assets.set(`${commit.event.itemId}/${commit.event.number}`, [commit.revision, commit.event.assetId]);
      applyDesignScratchEvent(state.items, commit.event);
    }
    const cached = this.latest.get(projectId);
    if (cached && cached.revision > state.revision) return cached;
    this.latest.set(projectId, state);
    return state;
  }

  private privacy(parts: Array<[string, string | Buffer | undefined]>) {
    const files = new Map(parts.filter((part): part is [string, string | Buffer] => part[1] !== undefined)
      .map(([name, value]) => [name, Buffer.isBuffer(value) ? value : Buffer.from(value)]));
    const [first] = inspectDesignPrivacy(files, hostedDomain(this.deps.publicBaseUrl));
    if (first) rejectPlanning(400, 'G-08', `G-08 ${first.message.replace(/（[^（）]*）$/, '')}（临时区同样只收虚构数据）`);
    for (const [name, value] of files) {
      if (assignedSecret.test(value.toString('utf8'))) rejectPlanning(400, 'G-08', `G-08 ${name} 含有像密钥的字符串，请换成虚构数据`);
    }
  }

  private async write(projectId: string, actor: DesignActor, requestId: unknown, input: unknown,
    build: (state: ScratchState, now: string) => Promise<{ event: DesignScratchEvent; assets?: ProjectRevisionAsset[]; result: DesignScratchReceipt['result'] }>,
  ): Promise<DesignScratchReceipt> {
    const request = requestId === undefined ? randomUUID() : designId(requestId, '请求编号');
    const key = digest(JSON.stringify([actor.kind, actor.id, request]));
    const fingerprint = digest(JSON.stringify(input));
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.load(projectId);
      const former = state.requests.get(key);
      if (former) {
        if (former.fingerprint !== fingerprint) rejectPlanning(409, 'design_conflict', '同一请求编号已经用于不同的内容');
        return { projectId, reused: true, result: former.result };
      }
      const now = (this.deps.now ?? (() => new Date()))().toISOString();
      const { event, assets, result } = await build(state, now);
      if (await this.store.append({ projectId, revision: state.revision + 1, request: { key, fingerprint, result }, event, ...(assets ? { assets } : {}) })) {
        return { projectId, reused: false, result };
      }
    }
    return rejectPlanning(503, 'design_conflict', '临时区正在并发更新，请沿用原请求编号重试');
  }

  private item(state: ScratchState, itemId: unknown): DesignScratchItem {
    const id = designId(itemId, '临时稿编号');
    return state.items.get(id) ?? rejectPlanning(404, 'design_not_found', '这份临时稿不存在');
  }

  async list(projectId: string, actor: DesignActor): Promise<DesignScratchList> {
    const state = await this.load(projectId);
    const items = [...state.items.values()].sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)).map(designScratchSummary);
    return { projectId, permissions: { write: canWrite(actor), comment: canComment(actor) }, items,
      systems: await this.deps.systems?.(projectId, actor) ?? [] };
  }

  async detail(projectId: string, _actor: DesignActor, itemId: unknown): Promise<DesignScratchItem> {
    return structuredClone(this.item(await this.load(projectId), itemId));
  }

  async create(projectId: string, actor: DesignActor, body: unknown) {
    if (!canWrite(actor)) forbidden('当前身份无权写入临时区');
    const input = object(body, ['requestId', 'title', 'notes', 'designId', 'designKey', 'scope']);
    const scope = await this.scope(projectId, actor, input.scope ?? undefined);
    const title = text(input.title, '标题', designScratchLimits.title)!;
    const notes = text(input.notes ?? '', '想法', designScratchLimits.notes, { empty: true })!;
    const linked = input.designId === undefined ? undefined : designId(input.designId, '稿件编号');
    const designKey = text(input.designKey, '设计接入标识', 120, { optional: true });
    if (designKey && !/^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/.test(designKey)) invalid('设计接入标识写成 模块/稿件，例如 home/landing');
    this.privacy([['标题', title], ['想法', notes]]);
    return this.write(projectId, actor, input.requestId, { create: input }, async (state, now) => {
      if (state.items.size >= designScratchLimits.itemsPerProject) invalid(`临时区最多 ${designScratchLimits.itemsPerProject} 份，请先把不用的收起后整理`);
      const itemId = `TMP-${randomUUID().slice(0, 8).toUpperCase()}`;
      return { event: { type: 'create', itemId, at: now, by: author(actor), title, notes,
        ...(linked ? { designId: linked } : {}), ...(designKey ? { designKey } : {}), ...(scope ? { scope } : {}) }, result: { itemId, revision: 1 } };
    });
  }

  async edit(projectId: string, actor: DesignActor, itemId: unknown, body: unknown) {
    if (!canWrite(actor)) forbidden('当前身份无权修改临时区');
    const input = object(body, ['requestId', 'title', 'notes', 'baseRevision', 'scope']);
    const title = text(input.title, '标题', designScratchLimits.title, { optional: true });
    const notes = input.notes === undefined ? undefined : text(input.notes, '想法', designScratchLimits.notes, { empty: true });
    const scope = await this.scope(projectId, actor, input.scope);
    if (title === undefined && notes === undefined && scope === undefined) invalid('请提交要修改的标题、想法或归属');
    const baseRevision = positive(input.baseRevision, '修改号（baseRevision）');
    this.privacy([['标题', title], ['想法', notes]]);
    return this.write(projectId, actor, input.requestId, { edit: itemId, input }, async (state, now) => {
      const item = this.item(state, itemId);
      if (item.revision !== baseRevision) {
        rejectPlanning(409, 'design_scratch_stale', `这份临时稿已被 ${item.records.at(-1)?.by.label ?? '别人'} 改到第 ${item.revision} 次修改，请刷新后在新内容上再改`);
      }
      const sameScope = scope === undefined || (scope === null ? !item.scope
        : item.scope?.systemId === scope.systemId && item.scope.moduleId === scope.moduleId);
      if ((title === undefined || title === item.title) && (notes === undefined || notes === item.notes) && sameScope) invalid('内容没有变化');
      return { event: { type: 'edit', itemId: item.id, at: now, by: author(actor),
        ...(title !== undefined && title !== item.title ? { title } : {}),
        ...(notes !== undefined && notes !== item.notes ? { notes } : {}),
        ...(sameScope ? {} : { scope }) }, result: { itemId: item.id, revision: item.revision + 1 } };
    });
  }

  async addVersion(projectId: string, actor: DesignActor, itemId: unknown, body: unknown) {
    if (!canWrite(actor)) forbidden('当前身份无权上传临时稿件');
    const input = object(body, ['requestId', 'html', 'label', 'note']);
    if (typeof input.html !== 'string' || !input.html.trim()) invalid('请上传单文件 HTML 原型（html）');
    const html = Buffer.from(input.html as string);
    if (html.length > designPublicationGateLimit) rejectPlanning(400, 'G-09', `G-09 原型 ${(html.length / 1048576).toFixed(2)} MiB，超过上限 3.8 MiB`);
    if (!/<(?:!doctype html|html|head|body|main|div)\b/i.test(input.html as string)) invalid('原型要是可打开的 HTML');
    const label = text(input.label, '稿件标签', designScratchLimits.label, { optional: true });
    const note = text(input.note, '稿件说明', designScratchLimits.note, { optional: true });
    this.privacy([['原型', html], ['稿件标签', label], ['稿件说明', note]]);
    const sha256 = digest(html);
    return this.write(projectId, actor, input.requestId, { version: itemId, sha256, label, note }, async (state, now) => {
      const item = this.item(state, itemId);
      if (item.versions.length >= designScratchLimits.versionsPerItem) invalid(`一份临时稿最多 ${designScratchLimits.versionsPerItem} 稿，请新建一份继续`);
      const number = (item.versions.at(-1)?.number ?? 0) + 1;
      const assetId = randomUUID();
      return { event: { type: 'version', itemId: item.id, at: now, by: author(actor), number, assetId, size: html.length, sha256,
        ...(label ? { label } : {}), ...(note ? { note } : {}) },
      assets: [{ id: assetId, mime: 'text/html', base64: html.toString('base64') }], result: { itemId: item.id, revision: item.revision, number } };
    });
  }

  async comment(projectId: string, actor: DesignActor, itemId: unknown, body: unknown) {
    if (!canComment(actor)) forbidden('当前身份无权在临时区评论');
    const input = object(body, ['requestId', 'body', 'versionNumber']);
    const content = text(input.body, '评论', designScratchLimits.comment)!;
    const versionNumber = input.versionNumber === undefined ? undefined : positive(input.versionNumber, '稿件序号');
    // Comments are kept forever in the process record, so they are held to the same privacy check as titles and notes.
    this.privacy([['评论', content]]);
    return this.write(projectId, actor, input.requestId, { comment: itemId, input }, async (state, now) => {
      const item = this.item(state, itemId);
      if (item.comments.length >= designScratchLimits.commentsPerItem) invalid('这份临时稿的评论已满，请新建一份继续');
      if (versionNumber && !item.versions.some(row => row.number === versionNumber)) invalid(`没有第 ${versionNumber} 稿`);
      const commentId = `C-${randomUUID().slice(0, 8)}`;
      return { event: { type: 'comment', itemId: item.id, at: now, by: author(actor), commentId, body: content,
        ...(versionNumber ? { versionNumber } : {}) }, result: { itemId: item.id, revision: item.revision, commentId } };
    });
  }

  async setStatus(projectId: string, actor: DesignActor, itemId: unknown, body: unknown) {
    if (!canWrite(actor)) forbidden('当前身份无权整理临时区');
    const input = object(body, ['requestId', 'status']);
    if (input.status !== 'open' && input.status !== 'archived') invalid('状态只能是 open 或 archived');
    const status = input.status as DesignScratchStatus;
    return this.write(projectId, actor, input.requestId, { status: itemId, value: status }, async (state, now) => {
      const item = this.item(state, itemId);
      if (item.status === status) invalid(status === 'archived' ? '这份临时稿已经收起' : '这份临时稿已经是打开的');
      return { event: { type: 'status', itemId: item.id, at: now, by: author(actor), status }, result: { itemId: item.id, revision: item.revision } };
    });
  }

  /** 正式版本已经按完整门禁发布成功后，在临时稿上登记它转成了哪一版。这里不发布任何东西 */
  async promote(projectId: string, actor: DesignActor, itemId: unknown, body: unknown) {
    if (!canWrite(actor)) forbidden('当前身份无权登记转正');
    const input = object(body, ['requestId', 'designId', 'version']);
    const formalId = designId(input.designId, '正式稿件编号');
    const version = positive(input.version, '正式版本号');
    const latest = await this.deps.formalLatestVersion?.(projectId, actor, formalId);
    if (latest === undefined || version > latest) {
      rejectPlanning(409, 'design_scratch_promote_missing', `正式稿件 ${formalId} 还没有 V${version}。先用 release.mjs check 走完整门禁和真人自检，正式发布成功后再登记`);
    }
    return this.write(projectId, actor, input.requestId, { promote: itemId, formalId, version }, async (state, now) => {
      const item = this.item(state, itemId);
      // A scratch item linked to a formal draft can only be promoted into that draft.
      if (item.designId && item.designId !== formalId) {
        rejectPlanning(409, 'design_scratch_promote_mismatch', `这份临时稿关联的是正式稿件 ${item.designId}，不能登记成 ${formalId} 的转正`);
      }
      // Promotion moves forward only: a repeat may name a newer version of the same draft, never an older or another one.
      if (item.promoted && (item.promoted.designId !== formalId || version <= item.promoted.version)) {
        rejectPlanning(409, 'design_scratch_promote_stale', item.promoted.designId !== formalId
          ? `这份临时稿已经转为 ${item.promoted.designId} V${item.promoted.version}，不能再登记到另一份稿件`
          : `这份临时稿已经登记到 ${formalId} V${item.promoted.version}，只能再登记更新的版本`);
      }
      return { event: { type: 'promote', itemId: item.id, at: now, by: author(actor), designId: formalId, version }, result: { itemId: item.id, revision: item.revision } };
    });
  }

  async prototype(projectId: string, _actor: DesignActor, itemId: unknown, number: number): Promise<Buffer> {
    const state = await this.load(projectId);
    const item = this.item(state, itemId);
    const location = state.assets.get(`${item.id}/${number}`);
    if (!location) return rejectPlanning(404, 'design_not_found', `没有第 ${number} 稿`);
    const asset = await this.store.readAsset?.(projectId, location[0], location[1]);
    if (!asset?.base64) return rejectPlanning(503, 'design_unavailable', '暂时读不到这一稿的内容，请稍后重试');
    return Buffer.from(asset.base64, 'base64');
  }
}
