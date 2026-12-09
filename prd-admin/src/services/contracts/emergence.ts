import type { ApiResponse } from '@/types/api';

// ── 数据类型 ──

/** 指到某份材料的某一段（从 1 数），带着引用那一刻的原文。没有权限看时 quote 为空 */
export type EmergenceRef = {
  materialId: string;
  paragraph: number;
  materialTitle: string;
  quote: string;
  hash: string;
};

/** 补的一句话：要求、限制一直带着，创意只用一次 */
export type EmergenceNoteKind = 'must' | 'limit' | 'idea';
export type EmergenceNote = { id: string; kind: EmergenceNoteKind; text: string };
/** 从上面哪一条继承来的 */
export type InheritedNote = EmergenceNote & { fromId: string; fromTitle: string };

/** 论点：一张牌问一件事。own 是自己放进来的 */
/** 推演的五类：崩（动根基）、推（往前推演）、攻（找破绽）、守（加固）、算（掂量）。服务端归类，第一类决定动效 */
export type EmergenceLensKind = 'break' | 'push' | 'attack' | 'guard' | 'weigh';
export type EmergenceLens = {
  id: string; deck: string; part?: string; code?: string; title: string; ask: string;
  breaks?: string; see?: string; fix?: string; severe?: boolean; source?: string; own?: boolean;
  /** 属于哪几类。早先存下的追问没有，按「算」处理 */
  kinds?: EmergenceLensKind[];
  /** 类别是自动归的，用户还没改过 */
  kindsGuessed?: boolean;
};
/** 论点清单。pinned 是置顶的几张，按置顶的先后 */
export type EmergenceLensList = { items: EmergenceLens[]; pinned: string[] };
/** 第一篇材料：什么都没放时，点涌现就从这篇长方向 */
export type EmergenceSample = { title: string; content: string; paragraphs: string[] };
/** 没处理、加固过、长成了方向、不算问题、没问出问题 */
export type EmergenceProbeState = 'open' | 'firm' | 'grown' | 'dropped' | 'clear';
/** 一次追问的结果。同一张论点对同一条方向只有一份 */
export type EmergenceProbe = {
  id: string; treeId: string; nodeId: string; lens: EmergenceLens;
  title: string; text: string; see: string; fix: string; state: EmergenceProbeState; createdAt: string;
};

export type EmergenceMaterialKind = 'document' | 'upload' | 'system' | 'seed';

export type EmergenceMaterial = {
  id: string;
  kind: EmergenceMaterialKind;
  title: string;
  storeId?: string;
  storeName?: string;
  entryId?: string;
  state: 'ok' | 'denied' | 'empty';
  message?: string;
  /** 一共几段 */
  paragraphs: number;
  /** 这次读到第几段。比总数少就是没读完 */
  readTo: number;
  /** 被目标或方向用到的是哪几段 */
  used: number[];
};

/** 打开一份原文：全部段落，和每一段的指纹 */
export type EmergenceMaterialText = {
  id: string;
  kind: EmergenceMaterialKind;
  title: string;
  storeId?: string;
  storeName?: string;
  entryId?: string;
  state: 'ok' | 'denied' | 'empty';
  message?: string;
  /** 能引用的段落，段号就是先后 */
  paragraphs: string[];
  hashes: string[];
  /** 标题，at 是排在第几段前面（从 0 数）。照样显示，没有段号 */
  headings?: { at: number; text: string; hash: string }[];
};

export type EmergenceNodeStatus = 'idea' | 'planned' | 'building' | 'done';

export type EmergenceNode = {
  id: string;
  treeId: string;
  parentId?: string;
  parentIds: string[];
  title: string;
  description: string;
  techPlan?: string;
  groundingContent: string;
  groundingRef?: string;
  bridgeAssumptions: string[];
  missingCapabilities: string[];
  nodeType: 'seed' | 'capability' | 'combination' | 'fantasy';
  valueScore: number;
  difficultyScore: number;
  status: EmergenceNodeStatus;
  tags: string[];
  createdAt: string;
  /** 下面几项旧节点没有 */
  refs?: EmergenceRef[];
  task?: string;
  audience?: string;
  unknown?: string;
  /** 原点专用：目标取自哪一段原文 */
  goalRef?: EmergenceRef | null;
  /** 原点专用：用户想要什么、材料里写的目标、两者没对上的地方。早先的原点没有 */
  asked?: string | null;
  stated?: string | null;
  gap?: string | null;
  main?: boolean;
  face?: number;
  wish?: string;
  wishKind?: EmergenceNoteKind;
  /** 原点专用：目标、想法还是点子。早先的没有 */
  drive?: EmergenceDrive | null;
  /** 直接涌现的方向从哪一边入手。模型没写或别的方式长出来的没有 */
  stance?: EmergenceStance | null;
  /** 往下拆的这一条回答上一级哪个问题。早先长出来的没有 */
  role?: EmergenceRole | null;
  /** 收进了「好想法」袋子 */
  kept?: boolean;
  notes?: EmergenceNote[];
  runId?: string;
};

export type EmergenceDrive = 'goal' | 'idea' | 'spark';
export type EmergenceStance = 'support' | 'diverge' | 'expand';
export type EmergenceRole = 'step' | 'evidence' | 'counter';

export type EmergenceMessage = {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  refs: EmergenceRef[];
  runId?: string;
  createdAt: string;
};

export type EmergenceRunKind = 'discuss' | 'launch' | 'explore' | 'root' | 'combine' | 'dream' | 'probe';

/** 一次生成现在的样子。每次推来的都是完整的，接上就是最新 */
export type EmergenceRun = {
  id: string;
  treeId: string;
  kind: EmergenceRunKind;
  status: 'Queued' | 'Running' | 'Done' | 'Error' | 'Cancelled';
  phase: 'read' | 'think' | 'origin' | 'spread';
  prompt?: string;
  nodeId?: string;
  /** 从袋子里挑出来接成一件的那几条 */
  nodeIds?: string[];
  picked: EmergenceRef[];
  liveText: string;
  /** 追问时，正在用的那张论点。还在挑的时候是空 */
  asking?: string;
  lensId?: string;
  deck?: string;
  draftTitle?: string;
  draftDescription?: string;
  thinkingTail?: string;
  expected: number;
  landed: number;
  resolvedModel?: string;
  resolvedPlatform?: string;
  estimateSeconds?: number;
  revision: number;
  notice?: string;
  createdAt: string;
  startedAt?: string;
};

export type EmergenceWorkKind = 'knowledge' | 'web' | 'video' | 'deck' | 'poster' | 'plan' | 'trial';
/** 未开始、生成中、等你确认、做好了、需要处理、做好过但被删了 */
export type EmergenceWorkState = 'draft' | 'running' | 'review' | 'done' | 'failed' | 'gone';

/** 要找人试的一件事。held：没问题、有问题，没试是空 */
export type EmergenceTrialRow = { id: string; ask: string; how: string; from: string; held?: boolean | null; /** 试出来怎样，或者弄清的答案 */ finding?: string | null };

export type EmergencePage = { id: string; siteUrl: string; entryFile?: string; wrappedAssetType?: string | null; contentShape?: 'self-contained-html' | 'multi-file'; requiresPreviewBridge?: boolean };

export type EmergenceWork = {
  id: string;
  treeId: string;
  nodeId: string;
  kind: EmergenceWorkKind;
  title: string;
  state: EmergenceWorkState;
  stateLabel: string;
  progress?: number;
  runId?: string;
  siteId?: string;
  entryId?: string;
  storeId?: string;
  storeName?: string;
  /** 海报画在哪块画布 */
  workspaceId?: string;
  /** 方案送出去的那份评审 */
  submissionId?: string;
  /** 海报画好的那张 */
  imageUrl?: string;
  /** 没有封面图的网页和演示：拿它缩成小图 */
  page?: EmergencePage | null;
  /** 短片来自哪个网页、哪一版 */
  upstream?: { workId?: string; siteId: string; title: string; versionAt?: string } | null;
  /** 试一次：几件事和结果。写回方向以后有 settledAt */
  rows?: EmergenceTrialRow[] | null;
  settledAt?: string | null;
  createdAt: string;
};

/** 接手页一打开就看到的内容。交代只给智能体看，refs 才是可以写进作品的 */
export type EmergenceHandoff = {
  work: EmergenceWork;
  nodeTitle: string;
  originTitle?: string;
  rounds: number;
  description: string;
  task: string;
  audience: string;
  unknown?: string;
  notes: EmergenceNote[];
  refs: EmergenceRef[];
  legacyGrounding?: string;
  /** 预先写好的要求，用户可以改 */
  request: string;
};

export type EmergenceTree = {
  id: string;
  title: string;
  description?: string;
  isPublic: boolean;
  focus?: string;
  fedCount: number;
  useSystem: boolean;
  /** 旧入口建的树：有一份种子全文 */
  legacy: boolean;
  createdAt: string;
  updatedAt: string;
};

export type EmergenceDetail = {
  tree: EmergenceTree;
  canEdit: boolean;
  materials: EmergenceMaterial[];
  nodes: EmergenceNode[];
  messages: EmergenceMessage[];
  works: EmergenceWork[];
  /** 每条方向从上面继承来的要求和限制 */
  inherited?: Record<string, InheritedNote[]>;
  probes?: EmergenceProbe[];
  /** 最近一次追问没问成：原因，和再问一次要用的 */
  probeFailed?: { nodeId: string; lensId?: string; deck?: string; notice?: string } | null;
  /** 还在跑的那一次 */
  run?: EmergenceRun | null;
};

export type EmergenceTreeSummary = {
  id: string;
  title: string;
  nodeCount: number;
  directions: number;
  /** 封面上的那句原文 */
  quote: string;
  /** 做出来的几种，只带过去没开始做的不算 */
  works: EmergenceWorkKind[];
  /** 封面用的那件的样子：一张图，或者把页面缩小 */
  imageUrl?: string | null;
  page?: EmergencePage | null;
  updatedAt: string;
};

// ── 请求类型 ──

export type CreateEmergenceTreeInput = {
  title?: string;
  description?: string;
  /** 旧入口的种子全文。不给就是先圈材料 */
  seedContent?: string;
  seedSourceType?: string;
  seedSourceId?: string;
  /** 范围里带不带系统能力 */
  injectSystemCapabilities?: boolean;
};

export type UpdateEmergenceNodeInput = {
  title?: string;
  description?: string;
  task?: string;
  audience?: string;
  status?: EmergenceNodeStatus;
  /** 升为主方向，或者收回到上一级下面 */
  main?: boolean;
  addNote?: { kind: EmergenceNoteKind; text: string };
  removeNoteId?: string;
  /** 收进或拿出「好想法」袋子 */
  kept?: boolean;
};

export type UpdateEmergenceTreeInput = {
  useSystem?: boolean;
  focus?: string;
  goal?: string;
  /** 目标取自哪一段原文 */
  goalFrom?: { materialId: string; paragraph: number; hash: string };
  /** 原点是目标、想法还是点子 */
  drive?: EmergenceDrive;
};

export type StartEmergenceRunInput = {
  kind: EmergenceRunKind;
  prompt?: string;
  promptKind?: EmergenceNoteKind;
  nodeId?: string;
  lensId?: string;
  deck?: string;
  /** 选择台上留下的原文，「材料编号:段号」 */
  picked?: string[];
  focus?: string;
  /** 接起来时指定的那几条 */
  nodeIds?: string[];
};

// ── Contract 签名 ──

export type CreateEmergenceTreeContract = (
  input: CreateEmergenceTreeInput
) => Promise<ApiResponse<{ tree: { id: string; title: string } }>>;
