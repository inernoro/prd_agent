/**
 * 从想法到上线：三期三门的共享类型与文案。服务端与 Web 共用，保持无 Node 依赖。
 *
 * 一个想法只能经门禁命令换期；进度只认这里，本地的 idea/idea.json 只是缓存。
 * 设计见 doc/design.cds.idea-flow.md，本地检查脚本见 .claude/skills/idea-to-ready。
 */

export const ideaPhases = ['start', 'iterate', 'launch', 'live', 'paused'] as const;
export type IdeaPhase = typeof ideaPhases[number];
export const ideaGates = ['start', 'iterate', 'launch'] as const;
export type IdeaGate = typeof ideaGates[number];
export const ideaStatuses = ['normal', 'stalled', 'closing', 'reviewing', 'directive', 'paused', 'live'] as const;
export type IdeaStatus = typeof ideaStatuses[number];
export const ideaDirectiveTypes = ['提醒', '收口', '冻结范围', '退回', '清洗', '暂停'] as const;
export type IdeaDirectiveType = typeof ideaDirectiveTypes[number];
export const ideaClosingChoices = ['A', 'B', 'C'] as const;
export type IdeaClosingChoice = typeof ideaClosingChoices[number];

export const ideaPhaseLabels: Record<IdeaPhase, string> = {
  start: '开始期', iterate: '迭代期', launch: '上线期', live: '已上线', paused: '暂停',
};
export const ideaGateLabels: Record<IdeaGate, string> = { start: '立项门', iterate: '开工门', launch: '上线门' };
export const ideaStatusLabels: Record<IdeaStatus, string> = {
  normal: '正常', stalled: '停滞', closing: '待收口', reviewing: '等审查', directive: '等执行纠偏', paused: '暂停', live: '已上线',
};
export const ideaClosingLabels: Record<IdeaClosingChoice, string> = {
  A: '按现在的版本申请过门', B: '缩小范围再申请过门', C: '暂停这个想法',
};
export const ideaDirectiveHints: Record<IdeaDirectiveType, string> = {
  提醒: '下次会话开头原样转达给发起人',
  收口: '下次会话第一件事是收口题',
  冻结范围: '一页纸和要办成的事变为只读，改动会被基础检查拦下',
  退回: '退回上一期，写明原因和要补的项',
  清洗: '下次会话执行清洗启动词',
  暂停: '想法进入暂停，推送不再生成预览',
};

/** 每期的门：开始期出立项门，迭代期出开工门，上线期出上线门。 */
export const ideaGateOfPhase: Partial<Record<IdeaPhase, IdeaGate>> = { start: 'start', iterate: 'iterate', launch: 'launch' };
export const ideaNextPhase: Record<IdeaGate, IdeaPhase> = { start: 'iterate', iterate: 'launch', launch: 'live' };

export type IdeaBudget = { startSessions: number; startDays: number; stallRounds: number; iterateRounds: number };
export const defaultIdeaBudget: IdeaBudget = { startSessions: 2, startDays: 3, stallRounds: 3, iterateRounds: 10 };

export type IdeaActor = { kind: 'human' | 'agent' | 'system'; id: string; label: string };
export type IdeaPerson = { id: string; label: string };

export type IdeaCheckStatus = 'pass' | 'fail' | 'pending' | 'skip';
export type IdeaCheckItem = { id: string; gate: string; title: string; status: IdeaCheckStatus; detail: string };
/** 一次检查结果：local 是本地脚本自报（只用于打分和发现打转），server 是 CDS 自己跑的（门禁以它为准）。 */
export type IdeaCheckReport = {
  source: 'local' | 'server'; at: string; by: IdeaActor; commit?: string; phase: string; gates: string[];
  passed: number; total: number; items: IdeaCheckItem[];
};
export type IdeaRound = { commit: string; at: string; passed: number; total: number };

export type IdeaDirective = {
  id: string; type: IdeaDirectiveType; text: string; issuedAt: string; issuedBy: IdeaActor; baseline?: string;
  active: boolean; ackedAt?: string; ackNote?: string; ackedBy?: IdeaActor; withdrawnAt?: string;
};
export type IdeaWaiver = { gate: IdeaGate; item: string; reason: string; by: IdeaActor; at: string };
export type IdeaGateRecord = {
  gate: IdeaGate; status: 'requested' | 'passed' | 'returned'; requestedAt: string; requestedBy: IdeaActor;
  check?: IdeaCheckReport; confirmation?: { by: IdeaActor; at: string; note?: string };
  review?: { by: IdeaActor; at: string; verdict: 'pass' | 'return'; note: string; estimate?: string };
};
export type IdeaClosing = { choice: IdeaClosingChoice; note: string; at: string; by: IdeaActor; phase: IdeaPhase };
export type IdeaEvent = { at: string; actor: IdeaActor; kind: string; text: string };

/**
 * 设计草稿进 CDS：每个想法在所属项目里有一张团队可见的自由画板（BRD-…）。
 * 开始期的方向稿、迭代期的原型页面都经想法接口推到这张画板上，过门时由 CDS 核对画板本身，
 * 不信本地文件里写的编号。画板内容归设计画板服务存，想法这里只记链接和每张草稿最近一次推送。
 */
export type IdeaBoardLink = { id: string; linkedAt: string; via: 'created' | 'adopted' };
/** 每个画框代号只留最近一次推送；phase 记推送时所处的期，开工门只认本期推送的原型页面。 */
export type IdeaDraftRecord = { code: string; title: string; frameId: string; at: string; by: IdeaActor; phase: IdeaPhase; commit?: string };
export type IdeaDirection = { code: string; title: string; frameId: string; note: string; at: string; by: IdeaActor };
/** 设计画板服务给出的画板摘要（不含画面 HTML）。 */
export type IdeaDraftBoard = {
  id: string; title: string; revision: number; updatedAt: string; winnerFrameId?: string;
  frames: Array<{ id: string; code: string; title: string }>;
};
/** 画框代号：画板按它定位画框，同一代号再推一次就是覆盖。 */
export const IDEA_DRAFT_CODE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
export const IDEA_DRAFT_HTML_LIMIT = 512 * 1024;

export type Idea = {
  id: string; projectId: string; name: string; branch?: string; sponsor?: IdeaPerson;
  createdAt: string; createdBy: IdeaActor; updatedAt: string; version: number;
  phase: IdeaPhase; pausedFrom?: IdeaPhase; phaseSince: string;
  budget: IdeaBudget;
  /** 本期已开的会话：两小时内的重复开工算同一个会话。 */
  sessions: { count: number; lastAt?: string };
  /** 收口选 B 时追加的余量，换期清零。 */
  bonus: { sessions: number; days: number; rounds: number };
  /** 停滞窗口从本期第几轮开始数（收口选 B 后重新数）。 */
  stallFrom: number;
  rounds: IdeaRound[];
  lastReport?: IdeaCheckReport;
  directives: IdeaDirective[];
  waivers: IdeaWaiver[];
  gates: IdeaGateRecord[];
  closings: IdeaClosing[];
  events: IdeaEvent[];
  /** 设计草稿画板；早于这项功能登记的想法没有，补一张用 idea.board。 */
  board?: IdeaBoardLink;
  drafts?: IdeaDraftRecord[];
  /** 开始期选定的方向（画板上的胜出画框）。 */
  direction?: IdeaDirection;
};

/** 需要收口时系统算好的推荐项：页面把它标亮，发起人一眼就能选。只是建议，选哪项仍由发起人定。 */
export type IdeaClosingAdvice = { choice: IdeaClosingChoice; reason: string };
/**
 * 「新建想法」的接入进度：本地执行接入命令后，CDS 收到一条带想法编号的授权申请，
 * 批准、领取凭据、开出第一个会话依次点亮。canApprove 表示当前查看的人能就地批准。
 */
export type IdeaConnectStatus = {
  request: { id: string; status: 'pending' | 'approved' | 'rejected' | 'expired' | 'cancelled'; agentName: string;
    createdAt: string; decidedAt?: string; delivered: boolean } | null;
  sessions: number;
  canApprove: boolean;
};
export type IdeaBudgetUse = { used: number; limit: number; unit: 'session' | 'round'; days: number; dayLimit?: number; exhausted: boolean };
export type IdeaSummary = {
  id: string; projectId: string; name: string; branch?: string; sponsor?: IdeaPerson;
  phase: IdeaPhase; status: IdeaStatus; daysInPhase: number; budget?: IdeaBudgetUse;
  score?: { passed: number; total: number }; trend: number[]; missing: string[];
  pendingDirectives: IdeaDirective[]; openGate?: IdeaGateRecord; closingRequired: boolean; advice?: IdeaClosingAdvice;
  boardId?: string; drafts: number; direction?: Pick<IdeaDirection, 'code' | 'title'>;
  updatedAt: string; version: number;
};
/** 写进本地 idea/idea.json 的形状，本地检查脚本按它判定指令和冻结。 */
export type IdeaSyncState = {
  idea: string; name: string; phase: IdeaPhase; status: IdeaStatus;
  score: { passed: number; total: number } | null;
  budget: { used: number; limit: number; unit: 'session' | 'round' } | null;
  closingRequired: boolean;
  directives: Array<Pick<IdeaDirective, 'id' | 'type' | 'text' | 'issuedAt' | 'baseline' | 'active' | 'ackedAt' | 'ackNote'>>;
  missing: string[];
  /** 想法的设计草稿画板编号；本地检查用它核对「选定方向」写的是不是这张画板。 */
  board: string | null;
  syncedAt: string;
};

export type IdeaBoard = {
  projectId: string; ideas: IdeaSummary[];
  viewer: { kind: IdeaActor['kind']; id: string; label: string; canGovern: boolean };
};
/** board：undefined 表示还没有画板，null 表示画板已被删除或读不到。 */
export type IdeaDetail = { idea: Idea; summary: IdeaSummary; sync: IdeaSyncState; board?: IdeaDraftBoard | null };

type WithIdea = { requestId: string; ideaId: string; expectedVersion?: number };
export type IdeaCommand =
  | { type: 'idea.register'; requestId: string; name: string; branch?: string; sponsorUserId?: string }
  | (WithIdea & { type: 'idea.session' })
  | (WithIdea & { type: 'idea.report'; report: Pick<IdeaCheckReport, 'commit' | 'phase' | 'gates' | 'passed' | 'total' | 'items'> })
  | (WithIdea & { type: 'directive.ack'; directiveId: string; note: string })
  | (WithIdea & { type: 'gate.request'; gate: IdeaGate })
  | (WithIdea & { type: 'idea.decide'; choice: IdeaClosingChoice; note: string })
  | (WithIdea & { type: 'idea.board'; boardId?: string })
  | (WithIdea & { type: 'idea.draft'; code: string; title: string; html: string; width?: number; height?: number; commit?: string })
  | (WithIdea & { type: 'idea.pick'; code: string; note: string })
  | (WithIdea & { type: 'gate.confirm'; gate: IdeaGate; note?: string })
  | (WithIdea & { type: 'gate.review'; gate: IdeaGate; verdict: 'pass' | 'return'; note: string; estimate?: string })
  | (WithIdea & { type: 'gate.waive'; gate: IdeaGate; item: string; reason: string })
  | (WithIdea & { type: 'directive.issue'; directiveType: IdeaDirectiveType; text: string; baseline?: string })
  | (WithIdea & { type: 'directive.withdraw'; directiveId: string })
  | (WithIdea & { type: 'idea.budget'; budget: Partial<IdeaBudget> })
  | (WithIdea & { type: 'idea.resume' })
  | (WithIdea & { type: 'idea.update'; name?: string; branch?: string; sponsorUserId?: string });
export type IdeaCommandType = IdeaCommand['type'];

/** 本地会话（Agent 凭据）能发的命令；其余是流程治理，只能由已登录的成员在 CDS 上操作。 */
export const ideaAgentCommands: readonly IdeaCommandType[] = [
  'idea.register', 'idea.session', 'idea.report', 'directive.ack', 'gate.request', 'idea.decide',
  'idea.board', 'idea.draft', 'idea.pick',
];
/** 会写设计画板的命令：服务层先写画板，再把结果记进想法。 */
export const ideaBoardCommands: readonly IdeaCommandType[] = ['idea.register', 'idea.board', 'idea.draft', 'idea.pick'];
export type IdeaReceipt = { projectId: string; result: IdeaSummary; reused: boolean };
