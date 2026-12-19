/**
 * 想法流程服务：每个项目一条不可变修订链，每次命令写一条修订（含改动后的完整想法和请求回执）。
 * 存储沿用 ProjectRevisionStore：Mongo 模式写 cds_idea_flow_commits，json 模式写 state 目录旁的文件。
 */
import { createHash } from 'node:crypto';
import { MongoProjectRevisionStore, type ProjectRevisionStore } from './project-revision-store.js';
import {
  applyIdeaCommand, IDEA_BOARD_PRECHECK, IdeaError, ideaSyncState, mergeDraftChecks, parseIdeaCommand, rejectIdea, summarizeIdea,
  type IdeaBoardEffect, type IdeaCheckOutput, type IdeaCommandContext, type IdeaRequestActor,
} from './idea-flow-domain.js';
import {
  ideaBoardCommands, ideaGateOfPhase, type Idea, type IdeaBoard, type IdeaCommand, type IdeaDetail, type IdeaDraftBoard,
  type IdeaGate, type IdeaReceipt, type IdeaSyncState,
} from '../shared/idea-flow.js';

export type IdeaFlowCommit = {
  projectId: string;
  revision: number;
  request: { key: string; fingerprint: string; receipt: IdeaReceipt };
  ideas: Idea[];
};
export type IdeaFlowStore = ProjectRevisionStore<IdeaFlowCommit>;

export class MongoIdeaFlowStore extends MongoProjectRevisionStore<IdeaFlowCommit> {
  constructor(uri: string, database: string) { super(uri, database, 'cds_idea_flow_commits'); }
}

/** 服务端检查：在想法仓库的最新提交上跑本地同一份检查脚本，返回脚本的 JSON 结果。 */
export type IdeaCheckRunner = (input: { projectId: string; idea: Idea; gate: IdeaGate; sync: IdeaSyncState }) =>
  Promise<IdeaCheckOutput>;

/**
 * 想法用到的设计画板能力，由 server.ts 用 DesignBoardService 实现。写操作都带 requestId，
 * 想法命令重试时画板侧按同一编号复用结果，不会多建画板。read 找不到画板时返回 null。
 */
export type IdeaDraftFrame = { frameId: string; code: string; title: string };
export type IdeaBoardPort = {
  create(projectId: string, actor: IdeaRequestActor, input: { requestId: string; title: string; ownerId?: string; ownerLabel?: string }): Promise<IdeaDraftBoard>;
  adopt(projectId: string, actor: IdeaRequestActor, input: { requestId: string; boardId: string }): Promise<IdeaDraftBoard>;
  putFrame(projectId: string, actor: IdeaRequestActor, input: {
    requestId: string; boardId: string; code: string; title: string; html: string; width?: number; height?: number;
  }): Promise<IdeaDraftFrame>;
  pick(projectId: string, actor: IdeaRequestActor, input: { requestId: string; boardId: string; code: string; note: string }): Promise<IdeaDraftFrame>;
  read(projectId: string, boardId: string): Promise<IdeaDraftBoard | null>;
};

type State = { revision: number; ideas: Map<string, Idea>; receipts: Map<string, { fingerprint: string; receipt: IdeaReceipt }> };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class IdeaFlowService {
  private readonly cache = new Map<string, State>();

  constructor(private readonly store: IdeaFlowStore, private readonly options: {
    now?: () => Date;
    runCheck?: IdeaCheckRunner;
    personLabel?: (projectId: string, userId: string) => string | undefined;
    boards?: IdeaBoardPort;
  } = {}) {}

  private now() { return this.options.now?.() ?? new Date(); }

  private async load(projectId: string): Promise<State> {
    const cached = this.cache.get(projectId);
    const base: State = cached
      ? { revision: cached.revision, ideas: new Map(cached.ideas), receipts: new Map(cached.receipts) }
      : { revision: 0, ideas: new Map(), receipts: new Map() };
    for (const commit of await this.store.read(projectId, base.revision)) {
      if (commit.projectId !== projectId || commit.revision !== base.revision + 1) throw new Error('Idea history is incomplete');
      for (const idea of commit.ideas) base.ideas.set(idea.id, idea);
      base.receipts.set(commit.request.key, { fingerprint: commit.request.fingerprint, receipt: commit.request.receipt });
      base.revision = commit.revision;
    }
    const latest = this.cache.get(projectId);
    if (!latest || latest.revision <= base.revision) this.cache.set(projectId, base);
    return base;
  }

  async board(projectId: string, actor: IdeaRequestActor): Promise<IdeaBoard> {
    const state = await this.load(projectId);
    const now = this.now();
    const ideas = [...state.ideas.values()].map(idea => summarizeIdea(idea, now))
      .sort((a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt));
    return {
      projectId, ideas,
      viewer: { kind: actor.kind, id: actor.id, label: actor.label, canGovern: actor.kind === 'human' && actor.permissions.includes('approve') },
    };
  }

  async detail(projectId: string, ideaId: string, options: { board?: boolean } = {}): Promise<IdeaDetail> {
    const idea = (await this.load(projectId)).ideas.get(ideaId);
    if (!idea) return rejectIdea(404, 'not_found', `没有想法 ${ideaId}`);
    const now = this.now();
    const detail: IdeaDetail = { idea, summary: summarizeIdea(idea, now), sync: ideaSyncState(idea, now) };
    if (options.board && idea.board && this.options.boards) {
      detail.board = await this.options.boards.read(projectId, idea.board.id).catch(() => null);
    }
    return detail;
  }

  async command(projectId: string, actor: IdeaRequestActor, input: unknown): Promise<IdeaReceipt> {
    const command = parseIdeaCommand(input);
    const key = hash([actor.kind, actor.id, command.requestId]);
    const fingerprint = hash(command);
    let serverCheck: IdeaCommandContext['serverCheck'];
    let board: IdeaBoardEffect | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.load(projectId);
      const previous = state.receipts.get(key);
      if (previous) {
        if (previous.fingerprint !== fingerprint) rejectIdea(409, 'idempotency_conflict', '该请求编号已用于其他内容，请换一个请求编号');
        return { ...previous.receipt, reused: true };
      }
      // 服务端检查放在写入循环外：它要几秒，跑完再进同一套版本校验。只在命令本身合法时才跑。
      if (command.type === 'gate.request' && command.gate !== 'launch' && !serverCheck) {
        const idea = state.ideas.get(command.ideaId);
        if (idea && ideaGateOfPhase[idea.phase] === command.gate && this.options.runCheck) {
          try {
            serverCheck = await this.options.runCheck({ projectId, idea, gate: command.gate, sync: ideaSyncState(idea, this.now()) });
            if (this.options.boards) {
              const current = idea.board ? await this.options.boards.read(projectId, idea.board.id) : null;
              serverCheck = mergeDraftChecks(serverCheck, command.gate, idea, current);
            }
          } catch (error) {
            rejectIdea(503, 'check_unavailable', `CDS 无法检查这个想法的仓库：${(error as Error).message || '未知原因'}`);
          }
        }
      }
      const personLabel = (id: string) => this.options.personLabel?.(projectId, id);
      // 会写画板的命令：先用占位结果预检命令本身，过了才写画板，画板写入只做一次。
      if (!board && this.options.boards && ideaBoardCommands.includes(command.type)) {
        applyIdeaCommand(state.ideas, projectId, actor, command, { now: this.now(), personLabel, board: IDEA_BOARD_PRECHECK });
        board = await this.writeBoard(this.options.boards, projectId, actor, command, state.ideas, key, personLabel);
      }
      const idea = applyIdeaCommand(state.ideas, projectId, actor, command, {
        now: this.now(), serverCheck, personLabel, board,
      });
      const receipt: IdeaReceipt = { projectId, result: summarizeIdea(idea, this.now()), reused: false };
      const commit: IdeaFlowCommit = { projectId, revision: state.revision + 1, request: { key, fingerprint, receipt }, ideas: [idea] };
      if (await this.store.append(commit)) {
        const next: State = { revision: commit.revision, ideas: new Map(state.ideas).set(idea.id, idea),
          receipts: new Map(state.receipts).set(key, { fingerprint, receipt }) };
        const cached = this.cache.get(projectId);
        if (!cached || cached.revision < next.revision) this.cache.set(projectId, next);
        return receipt;
      }
    }
    return rejectIdea(409, 'write_contention', '项目正在接收其他更新，请用相同请求编号重试');
  }

  private async writeBoard(boards: IdeaBoardPort, projectId: string, actor: IdeaRequestActor, command: IdeaCommand,
    ideas: ReadonlyMap<string, Idea>, key: string, personLabel: (id: string) => string | undefined): Promise<IdeaBoardEffect> {
    const requestId = `idea-${key.slice(0, 40)}`;
    const linkedAt = this.now().toISOString();
    try {
      if (command.type === 'idea.register' || (command.type === 'idea.board' && !command.boardId)) {
        const idea = command.type === 'idea.register' ? undefined : ideas.get(command.ideaId);
        const name = command.type === 'idea.register' ? command.name : idea!.name;
        const sponsorId = command.type === 'idea.register'
          ? command.sponsorUserId ?? (actor.kind === 'human' ? actor.id : actor.ownerUserId)
          : idea?.sponsor?.id;
        const ownerLabel = sponsorId ? (sponsorId === actor.id ? actor.label : idea?.sponsor?.label ?? personLabel(sponsorId) ?? sponsorId) : undefined;
        const created = await boards.create(projectId, actor, { requestId, title: `想法草稿 · ${name}`,
          ...(sponsorId ? { ownerId: sponsorId, ownerLabel } : {}) });
        return { link: { id: created.id, linkedAt, via: 'created' } };
      }
      if (command.type === 'idea.board') {
        const adopted = await boards.adopt(projectId, actor, { requestId, boardId: command.boardId! });
        return { link: { id: adopted.id, linkedAt, via: 'adopted' } };
      }
      const boardId = ideas.get((command as { ideaId: string }).ideaId)!.board!.id;
      if (command.type === 'idea.draft') {
        return { frame: await boards.putFrame(projectId, actor, { requestId, boardId, code: command.code, title: command.title,
          html: command.html, ...(command.width ? { width: command.width } : {}), ...(command.height ? { height: command.height } : {}) }) };
      }
      if (command.type === 'idea.pick') return { frame: await boards.pick(projectId, actor, { requestId, boardId, code: command.code, note: command.note }) };
      return {};
    } catch (error) {
      if (error instanceof IdeaError) throw error;
      // 画板服务的拒绝（不存在、无权修改、超出大小）原样转给调用方；其余按暂时不可用处理。
      const failure = error as { status?: unknown; code?: unknown; message?: unknown };
      if (typeof failure.status === 'number' && failure.status >= 400 && failure.status < 500) {
        rejectIdea(failure.status, typeof failure.code === 'string' ? failure.code : 'board_rejected',
          typeof failure.message === 'string' && failure.message ? failure.message : '设计画板拒绝了这次写入');
      }
      return rejectIdea(503, 'board_unavailable', 'CDS 暂时无法写入设计画板，请稍后用原请求编号重试');
    }
  }
}

/** 看板排序：需要人处理的排前面。 */
function rank(summary: { status: string }): number {
  return ['reviewing', 'directive', 'closing', 'stalled', 'normal', 'paused', 'live'].indexOf(summary.status);
}
