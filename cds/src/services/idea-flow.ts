/**
 * 想法流程服务：每个项目一条不可变修订链，每次命令写一条修订（含改动后的完整想法和请求回执）。
 * 存储沿用 ProjectRevisionStore：Mongo 模式写 cds_idea_flow_commits，json 模式写 state 目录旁的文件。
 */
import { createHash } from 'node:crypto';
import { MongoProjectRevisionStore, type ProjectRevisionStore } from './project-revision-store.js';
import {
  applyIdeaCommand, ideaSyncState, parseIdeaCommand, rejectIdea, summarizeIdea,
  type IdeaCommandContext, type IdeaRequestActor,
} from './idea-flow-domain.js';
import {
  ideaGateOfPhase, type Idea, type IdeaBoard, type IdeaCheckReport, type IdeaDetail, type IdeaGate, type IdeaReceipt,
  type IdeaSyncState,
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
  Promise<Pick<IdeaCheckReport, 'commit' | 'phase' | 'gates' | 'passed' | 'total' | 'items'>>;

type State = { revision: number; ideas: Map<string, Idea>; receipts: Map<string, { fingerprint: string; receipt: IdeaReceipt }> };

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export class IdeaFlowService {
  private readonly cache = new Map<string, State>();

  constructor(private readonly store: IdeaFlowStore, private readonly options: {
    now?: () => Date;
    runCheck?: IdeaCheckRunner;
    personLabel?: (projectId: string, userId: string) => string | undefined;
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

  async detail(projectId: string, ideaId: string): Promise<IdeaDetail> {
    const idea = (await this.load(projectId)).ideas.get(ideaId);
    if (!idea) return rejectIdea(404, 'not_found', `没有想法 ${ideaId}`);
    const now = this.now();
    return { idea, summary: summarizeIdea(idea, now), sync: ideaSyncState(idea, now) };
  }

  async command(projectId: string, actor: IdeaRequestActor, input: unknown): Promise<IdeaReceipt> {
    const command = parseIdeaCommand(input);
    const key = hash([actor.kind, actor.id, command.requestId]);
    const fingerprint = hash(command);
    let serverCheck: IdeaCommandContext['serverCheck'];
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
          } catch (error) {
            rejectIdea(503, 'check_unavailable', `CDS 无法检查这个想法的仓库：${(error as Error).message || '未知原因'}`);
          }
        }
      }
      const idea = applyIdeaCommand(state.ideas, projectId, actor, command, {
        now: this.now(), serverCheck,
        personLabel: id => this.options.personLabel?.(projectId, id),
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
}

/** 看板排序：需要人处理的排前面。 */
function rank(summary: { status: string }): number {
  return ['reviewing', 'directive', 'closing', 'stalled', 'normal', 'paused', 'live'].indexOf(summary.status);
}
