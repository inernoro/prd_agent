import type { designAcceptancePolicy } from './design-acceptance-standard.mjs';
import type { DesignActivityRow, DesignControlView, DesignShipping } from './design-control.js';
import type { designHandoffPolicy, DesignHandoffPlan, DesignHandoffState } from './design-handoff.js';
import type { DesignAcceptancePlan, DesignCoverageRecord, DesignDimension, DesignFlow, DesignKnownIssue, DesignMethodId, DesignMethodSettings, DesignRegression, DesignSmoke } from './design-methods.js';
import type { DesignVisualRow } from './design-visual.js';
import type { DesignVerdict, DesignCellStatus } from '../services/design-acceptance.js';
import type { DesignQuestion, DesignQuestionWay } from './design-questions.js';
import type { AcceptanceJudgeType } from '../acceptance-types.js';
import type { DesignFrameworkGovernance } from './design-framework-profile.js';
import type { DesignBoardEntry } from './design-board.js';

export const designSlots = ['desktop-light', 'desktop-dark', 'phone-light', 'phone-dark'] as const;
export type DesignSlot = typeof designSlots[number];
export type DesignTheme = 'light' | 'dark';
export const designViewports = { desktop: { width: 1280, height: 800 }, phone: { width: 375, height: 812 } } as const;
export type DesignScreen = {
  id: string; name: string; route: string; viewport: 'desktop' | 'phone'; themes: DesignTheme[]; impl: string | null;
  readySelector?: string;
  entryActions?: string[];
  entryReadySelector?: string;
  entryTimeoutMs?: number;
};
export type DesignRule = {
  id: string; rule: string; how: 'measure' | 'screenshot' | 'human'; priority: 'high' | 'normal';
  slots: readonly DesignSlot[]; screenId?: string; expected?: string; dimension?: DesignDimension; requirementRef?: string;
  probe?: { type: 'horizontal-overflow'; tolerance?: number };
  interaction?: true;
};
export type DesignMaterial = { tokens?: Record<string, unknown>; rules?: string; components?: string; skeleton?: string };
export const designMaterialKeys = ['tokens', 'rules', 'components', 'skeleton'] as const;
export type DesignMaterialKey = typeof designMaterialKeys[number];
export type FrameworkResolutions = Partial<Record<DesignMaterialKey, 'keep' | 'adopt'>>;

export type DesignFrameworkCharter = {
  status: 'adopted' | 'draft' | 'deprecated';
  intent: string;
  problems: string[];
  nonGoals: string[];
  scope: { system: string; modules: string[] };
  owner: string;
  example?: { designId: string; version: number };
  ruleSources?: Array<{ rule: string; from: string; evidence: string }>;
  moduleDiffs?: Array<{ module: string; diff: string; reason: string; decision: 'module' | 'framework' | 'pending' }>;
};

export function comparableMaterial(value: unknown) {
  if (typeof value === 'string') return value.replace(/\r\n/g, '\n').trim();
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    return Object.fromEntries(Object.entries(item).sort(([left], [right]) => left.localeCompare(right)));
  });
}

export function frameworkMaterialCandidates(proposed: DesignMaterial, existing?: DesignMaterial) {
  return designMaterialKeys.flatMap(key => {
    if (proposed[key] === undefined) return [];
    const state = existing?.[key] === undefined ? 'new'
      : comparableMaterial(proposed[key]) === comparableMaterial(existing[key]) ? 'same' : 'conflict';
    return [{ key, state }];
  });
}
export type DesignNestedScroll = { status: 'passed' }
  | { status: 'failed' | 'unverified'; element: string; width: number; contentWidth: number };
export type DesignFrameworkMeasurement = {
  screenId: string; slot: 'phone-light' | 'phone-dark'; width: number; contentWidth: number;
  nestedScroll?: DesignNestedScroll;
};
export type DesignFrameworkCheck = {
  framework: string; frameworkVersion: number; sourceCommit: string;
  items: Array<{
    ruleId: string; name: string; status: 'passed' | 'failed' | 'unverified'; actual: string;
    measurements?: DesignFrameworkMeasurement[];
  }>;
};

export type DesignDeliveryFile = {
  id: string;
  path: string;
  kind: 'manifest' | 'guide' | 'rationale' | 'document' | 'framework' | 'checks' | 'prototype' | 'render' | 'source' | 'attachment';
  size: number;
  sha256: string;
  text: boolean;
  headings?: string[];
};
export type DesignDelivery = {
  archiveId: string;
  archiveRoot: string;
  files: DesignDeliveryFile[];
  source?: string;
  frameworkDraft?: string;
  prototypeVersion?: number;
  date?: string;
  notes?: string;
  warnings: string[];
};
export type DesignDemoStep = { screen: string; title?: string; tip?: string };
export type DesignGoal = { id: string; goal: string; doneWhen: string; items: string[]; where?: string };
export type DesignDemoData = { files: string[]; sha256: string; note?: string };
export type DesignCaptureProvenance = { dataset?: string; commit?: string; capturedBy?: 'cds' };
export type DesignVideoChapter = { method: DesignMethodId; title: string; start: number };
export type DesignVideo = { page: 'accept'; file: string; artifactId: string; title: string; chapters: DesignVideoChapter[] };
export const designFeedbackCategories = ['reuse', 'implementation', 'gap', 'constraint', 'acceptance'] as const;
export type DesignFeedbackCategory = typeof designFeedbackCategories[number];
export type DesignAuthor = { id: string; label: string; kind?: 'person' | 'design-agent' | 'impl-agent' | 'agent' };
export type DesignFeedbackStage = 'raised' | 'working' | 'review' | 'returned' | 'done';
export type DesignFeedbackAction = 'take' | 'deliver' | 'confirm' | 'return' | 'verify' | 'reassign' | 'timeout' | 'assign';
export type DesignFeedbackSeat = 'raiser' | 'handler' | 'confirmer';
export type DesignFeedbackTurn = { no: number; round: number; seat: DesignFeedbackSeat; at: string; start?: { by: DesignAuthor; at: string } };
export type DesignFeedbackProof = { runId: string; screenId: string; slot: DesignSlot; imageId: string; commit: string };
export type DesignCoedit = {
  kind: 'coedit'; lead: string; baseVersion: number; screenId: string; region: string;
  outcome: 'pending' | 'combined' | 'kept' | 'replaced';
  sources: Array<{ thread: string; at: string }>; attachmentIds: string[];
};
export type DesignFeedbackMessage = DesignCoedit | { kind: 'answer'; lead: string; items: string[] }
  | { kind: 'propose'; lead: string; conclusion: string; scope: string }
  | { kind: 'evidence'; lead: string; runId: string; commit: string }
  | { kind: 'confirm'; lead: string };
export type DesignFeedbackTransition = { action: DesignFeedbackAction; body: string; author: DesignAuthor; at: string; proof?: DesignFeedbackProof;
  turn?: number; round?: number; seat?: DesignFeedbackSeat; next?: DesignFeedbackSeat; since?: string };
export type DesignInboxItem = { designId: string; feedbackId: string; version: number; title: string;
  stage: DesignFeedbackStage; stageAt: string; owed: number; stalledDays: number; turn?: number; overdue?: boolean; dueAt?: string };
export type DesignFeedbackAttachment = {
  id: string; title: string; size: number; sha256: string; author: DesignAuthor; at: string;
  version?: number; screenId?: string; slot?: DesignSlot;
};
export type DesignFeedback = {
  id: string;
  version: number;
  screenId?: string;
  category: DesignFeedbackCategory;
  title: string;
  body: string;
  evidence: string[];
  author: DesignAuthor;
  createdAt: string;
  status: 'open' | 'responded' | 'closed';
  handler?: DesignAuthor;
  confirmer?: DesignAuthor;
  stage?: DesignFeedbackStage;
  stageAt?: string;
  transitions?: DesignFeedbackTransition[];
  turn?: DesignFeedbackTurn;
  filePath?: string;
  attachments?: DesignFeedbackAttachment[];
  replies: Array<{ body: string; revision?: number; author: DesignAuthor; at: string; supplement?: true; message?: DesignFeedbackMessage }>;
  decisions: Array<{ decision: 'close' | 'reopen'; body: string; author: DesignAuthor; at: string }>;
};

export type DesignModuleRef = { systemId: string; moduleId: string };
export type DesignScope = DesignModuleRef & { related?: DesignModuleRef[] };
export type DesignSystem = {
  id: string; name: string; framework?: string;
  modules: Array<{ id: string; name: string; framework?: string; note?: string }>;
};

export type DesignCover = { id: string; sha256: string; screenId: string; theme: DesignTheme };
export type DesignHighlightSource = { kind: 'feedback' | 'comment'; id: string }
  | { kind: 'said'; at: string; by: string; quote: string; excerpt?: boolean };
export type DesignHighlights = {
  why: string;
  changes: Array<{ kind: 'add' | 'improve' | 'remove'; text: string; screens: string[] }>;
  newScreens: string[];
  sources: DesignHighlightSource[];
  late?: boolean;
};

export type DesignVersion = {
  version: number; title: string; sourceCommit: string; sha256: string; prototypeId: string; createdAt: string;
  sourcePath?: string; sourceVerification?: 'git' | 'declared' | 'private-upload'; prototypeSha256?: string;
  publisher: { id: string; label: string }; note?: string; screens: DesignScreen[]; acceptance: DesignRule[];
  rationale: string; spec: DesignMaterial; checks?: Record<string, unknown>; framework?: string; frameworkVersion?: number;
  frameworkCharter?: DesignFrameworkCharter;
  frameworkCheck?: DesignFrameworkCheck;
  group?: string; scope?: DesignScope; tags: string[]; decisionIds: string[]; resolves: Record<string, string>;
  renders?: Record<string, Partial<Record<DesignTheme, { id: string; sha256: string }>>>;
  cover?: DesignCover;
  /** 同一屏的深色封面；只有这一屏声明了深浅两套时才有。 */
  coverDark?: DesignCover;
  handoffPlan?: DesignHandoffPlan;
  handoff?: DesignHandoffState;
  /** 由模型写、但出稿时没有凭据、还没用真实模型跑过的内容。补齐前不能开始实施。 */
  modelGaps?: string[];
  /** 冻结的源草稿视觉与结构锚点（拍板转需求或声明 sourceBoard 时写入） */
  sourceAnchor?: import('./design-fidelity.js').DesignSourceAnchor;
  /** 本版正式稿相对于源草稿的保真对账报告（G-15 回执沉淀） */
  fidelityReport?: import('./design-fidelity.js').DesignFidelityReport;
  demo?: DesignDemoStep[];
  goals?: DesignGoal[];
  demoData?: DesignDemoData;
  videos?: DesignVideo[];
  acceptancePlan?: DesignAcceptancePlan;
  acceptanceMode?: 'objective';
  evidenceProtocol?: 'program-v1';
  risks?: DesignCoverageRecord[];
  delivery?: DesignDelivery;
  highlights?: DesignHighlights;
  highlightsHistory?: Record<number, DesignHighlights>;
  highlightScreenNames?: Record<string, string>;
  ways?: Array<{ id: string; version: number }>;
  waysOff?: Array<{ id: string; reason: string }>;
  roundPreview?: { total: number; fromVersion: number; proposedReuse: number; byWay: Record<string, number>; changedScreens?: string[] };
};

export function designAcceptanceTarget(version: DesignVersion, rule: DesignRule, slot: DesignSlot): DesignScreen | undefined {
  const [viewport, theme] = slot.split('-') as ['desktop' | 'phone', DesignTheme];
  const matches = version.screens.filter(screen => screen.impl && screen.themes.includes(theme)
    && (rule.screenId ? screen.id === rule.screenId : screen.viewport === viewport));
  return new Set(matches.map(screen => JSON.stringify([screen.impl, screen.readySelector ?? null]))).size === 1
    ? matches[0] : undefined;
}
export type DesignComment = {
  id: string; version: number; screenId: string; body: string; x: number; y: number; createdAt: string;
  author: DesignAuthor; closed: boolean;
  replies: Array<{ body: string; createdAt: string; author: DesignAuthor; message?: DesignFeedbackMessage }>;
  reviews: Array<{ version: number; decision: 'resolved' | 'rejected'; body: string; by: string; at: string; author?: DesignAuthor }>;
};
export const designSmokeLimits = { browser: 3000, isolated: 6000 } as const;
export type DesignSmokeEnvironment = keyof typeof designSmokeLimits;
export const designSmokeFailures = {
  script: '实现页面加载时发生脚本错误',
  content: '实现页面未在进入时限内显示主要内容',
} as const;
export type DesignSmokeFailure = keyof typeof designSmokeFailures;

export type DesignCell = DesignCaptureProvenance & {
  itemId: string; slot: DesignSlot; status: DesignCellStatus; actual: string; imageId?: string; recordedBy?: string;
  debtId?: string; programProbe?: NonNullable<DesignRule['probe']>['type'];
  measured?: { width: number; height: number; theme: DesignTheme; path: string };
};
export type DesignProgramEvidence = DesignCaptureProvenance & {
  commit: string;
  fixtureDigest: string;
  digest: string;
  by: string;
  at: string;
  ruleObservations?: 'declared';
  review?: { by: string; at: string; matched: boolean; digest: string; fixtureDigest: string };
};

// The published program-evidence requirement is immutable. Older releases keep their acceptance contract.
export function designProgramEvidenceRequired(version: DesignVersion): boolean {
  return Boolean(version.demoData) || version.evidenceProtocol === 'program-v1' || version.acceptance.some(rule => rule.id === 'A-71'
    && rule.expected?.includes('证据只认程序产生') && rule.expected.includes('独立重跑'));
}

/**
 * Whether a formal design belongs to an external/sibling application outside CDS's own
 * `cds/web/dist` bundle (for example `FW-LLMGW`, `FW-MAP-ADMIN`, `FW-FIELD-MOBILE`).
 * CDS's built-in `installedWebDist` capture only renders CDS itself (`FW-CDS-UI` or legacy
 * unscoped CDS designs), so external-app designs allow live-preview visual backfill
 * (`acceptance.visual`) for slots that do not already carry CDS `programEvidence`.
 */
export function designExternalAppVisualBackfillAllowed(version: Pick<DesignVersion, 'framework'>): boolean {
  const framework = version.framework?.trim().toUpperCase();
  return Boolean(framework && framework !== 'FW-CDS-UI');
}

export function designDatasetRequired(version: DesignVersion): boolean {
  return Boolean(version.demoData) || version.acceptance.some(rule => rule.id === 'A-71' && rule.expected?.includes('demoData.sha256'));
}

// 接入时声明的内置取证入口要和实际离线回放使用同一条路径。
export const DESIGN_CAPTURE_PATH = '/design';
export const RELEASE_CAPTURE_PATH = '/release-center';
export const DESIGN_CAPTURE_PATHS: readonly string[] = [DESIGN_CAPTURE_PATH, RELEASE_CAPTURE_PATH];

export function designDemoImplementationPath(screen: DesignScreen): string | undefined {
  // 只有原设计工作台允许沿用演示入口。发布中心必须绑定实际项目的实施地址。
  return screen.route.startsWith(`#${DESIGN_CAPTURE_PATH}?`) ? screen.route.slice(1) : undefined;
}

export function isDesignRecordDelivery(params: URLSearchParams, hash = ''): boolean {
  const tab = params.get('tab');
  if (tab === 'log') return params.get('log') === 'delivery';
  return tab === 'delivery' && params.get('part') !== 'checks'
    && (params.get('full') === 'delivery' || params.has('part') || params.has('fb') || params.has('file') || hash.startsWith('#dw-'));
}

export type DesignRun = {
  openedBy?: string; scope?: 'all' | 'changed';
  taskId?: string;
  id: string; version: number; pullRequest?: number; target?: 'installed'; commit: string; createdAt: string;
  cells: DesignCell[]; verdict: DesignVerdict; previewUrl: string;
  visual?: Record<`${string}/${DesignSlot}`, DesignVisualRow>;
  programEvidence?: Partial<Record<`${string}/${DesignSlot}`, DesignProgramEvidence>>;
  programCases?: Record<string, { actual: string; passed: boolean; artifactId: string; source: string; fixtureDigest: string }>;
  flows?: DesignFlow[];
  smoke?: DesignSmoke[];
  coverage?: Partial<Record<DesignDimension, DesignCoverageRecord>>;
  regress?: Record<string, DesignRegression>;
  enabledMethods?: string[];
  methodSettings?: DesignMethodSettings;
  upgradeId?: string;
  signed?: { by: string; at: string; verdict: 'passed' | 'conditional' };
  issues: Record<string, { id: string; pending: boolean }>;
};
export type DesignImplementation = {
  screenId: string; path: string; readySelector: string; by: string; at: string;
};
export type DesignReviewer = { id: string; label: string };
export type DesignSharePreparation = {
  id: string; version: number; sourceCommit: string; packageSha256: string;
  audience: 'public' | 'password'; expiresInHours: number;
  state: 'awaiting_human_confirmation'; preparedAt: string; preparedBy: DesignReviewer;
};
export type DesignShareHandoffReceipt = { preparationId: string; destination: string; grant: string; expiresAt: string };
export type DesignReviewNotice = {
  id: string; projectId: string; designId: string; version: number; title: string;
  createdAt: string; updatedAt: string; occurrences: number;
};
export type DesignUpgrade = {
  id: string; fromVersion?: number; targetVersion: number; startedAt: string; startedBy: string;
  status: 'active' | 'completed' | 'cancelled'; completedAt?: string; signoffRunId?: string; reason?: string;
  replaces?: { id: string; targetVersion: number };
};
export type DesignVersionGap = { direction: 'behind' | 'ahead' | 'aligned'; count: number };

export function designVersionGap(baseline?: number, implemented?: number): DesignVersionGap | undefined {
  if (baseline === undefined || implemented === undefined) return undefined;
  const difference = baseline - implemented;
  return { direction: difference > 0 ? 'behind' : difference < 0 ? 'ahead' : 'aligned', count: Math.abs(difference) };
}

// Only the child's parent link is stored. The two directions and their version labels
// are projected together when the reader opens a draft, never copied into a version.
export type DesignParentLink = { parentId: string | null; revision: number };
export type DesignPeer = {
  handoff?: { role: string; received: boolean };
  designId: string; title: string; latestVersion: number; targetVersion: number | null;
  implementedVersion?: number; framework?: string; frameworkVersion?: number;
};
export type DesignRelations = { parent?: DesignPeer; children: DesignPeer[] };

export type DesignEntry = {
  parentLink?: DesignParentLink;
  relations?: DesignRelations;
  readOnlyDemo?: true;
  recordTopics?: import('./design-record.js').RecordTopic[];
  /** 详情读取时由 CDS 核对。commit 仅指本次查到的实际部署，runId 指被比对的验收轮次。 */
  recordDeployment?: {
    version: number; target: 'installed' | 'preview' | 'unbound'; pullRequest?: number; commit?: string; runId?: string;
    status: 'verified' | 'changed' | 'unverified'; items: import('./design-record.js').RecordTrace['items'];
  };
  recordAt?: string;
  id: string; projectId: string; designKey?: string; versions: DesignVersion[]; frozen?: number; pullRequest?: number;
  scope?: DesignScope;
  /** 人工拖拽或文件夹整理后的文件夹覆写（null 表示移出到外层根目录未分组） */
  groupOverride?: string | null;
  comments: DesignComment[]; runs: DesignRun[]; feedback?: DesignFeedback[]; reviewRequested?: boolean;
  currentSignoffRunId?: string | null;
  reviewers?: DesignReviewer[];
  sharePreparations?: DesignSharePreparation[];
  freezes?: Array<{ version: number; by: string; at: string; reason?: string }>;
  unfreezes?: Array<{ version: number; by: string; at: string }>;
  implementations?: Record<number, DesignImplementation[]>;
  generatedRenders?: Record<number, NonNullable<DesignVersion['renders']>>;
  implementedVersion?: number;
  versionGap?: DesignVersionGap;
  control?: DesignControlView;
  /** 内容投影用独立的控制视图读取上线状态和活动记录。 */
  controlDetailsDeferred?: true;
  /** 只在读单份稿件时给出。 */
  shipping?: DesignShipping;
  activity?: DesignActivityRow[];
  upgrade?: DesignUpgrade;
  enabledMethods?: Record<number, string[]>;
  versionQuestions?: Record<number, DesignQuestion[]>;
  methodSettings?: Record<number, DesignMethodSettings>;
  knownIssues?: DesignKnownIssue[];
  librarySummary?: {
    publisherIds: string[];
    reviewVersions: Record<string, number>;
    baselineFramework?: Pick<DesignVersion, 'framework' | 'frameworkVersion'>;
    latestFeedbackAt?: string;
    feedbackAwaitingByActor?: Record<string, string>;
  };
};

export function designImplementationTargetVersion(entry: Pick<DesignEntry, 'frozen' | 'upgrade'>): number | null {
  return entry.upgrade?.status === 'active' ? entry.upgrade.targetVersion : entry.frozen ?? null;
}

export function currentDesignRun(entry: DesignEntry): DesignRun | undefined {
  if (entry.frozen === undefined) return undefined;
  return entry.runs.slice().reverse().find(run => run.version === entry.frozen
    && (run.target === 'installed' || !!entry.pullRequest && run.pullRequest === entry.pullRequest)
    && (entry.upgrade?.status !== 'active' || run.upgradeId === entry.upgrade.id));
}
export type FrameworkRevision = {
  /** Computed for the library preview only. Full revisions carry the actual rules. */
  libraryRuleCount?: number;
  version: number; title: string; sourceCommit: string; at: string; by: string;
  sourcePath?: string; sourceVerification?: 'git' | 'declared';
  from?: { designId: string; version: number; projectId?: string }; material: DesignMaterial; note?: string;
  charter?: DesignFrameworkCharter;
  resolutions?: FrameworkResolutions;
  /** Omitted for legacy revisions. Null means published and awaiting adoption. */
  adoption?: { at: string; by: string } | null;
};
export type DesignFramework = { id: string; projectId: string; versions: FrameworkRevision[] };

export function adoptedFrameworkVersion(framework?: DesignFramework): number | undefined {
  return framework?.versions.filter(revision => revision.adoption !== null
    && (!revision.charter || revision.charter.status === 'adopted')).at(-1)?.version;
}

export function frameworkInUse(id: string, revision: FrameworkRevision | undefined, designs: Iterable<DesignEntry>) {
  if (!revision) return false;
  if (revision.adoption || revision.charter?.status === 'adopted') return true;
  for (const design of designs) {
    if (design.versions.at(-1)?.framework === id
      || design.versions.find(version => version.version === design.frozen)?.framework === id
      || design.librarySummary?.baselineFramework?.framework === id) return true;
  }
  return false;
}
/** Project members explicitly release one accepted requirement to the design workspace. */
export type DesignRequirement = {
  designKey: string; planId: string; planVersion: number; proposalId: string;
  title: string; requirements: string; sharedAt: string;
  scope?: DesignScope; owner?: DesignReviewer; assignee?: DesignReviewer;
  /** 从草稿拍板转入时自动冻结的不可变源锚点 */
  sourceAnchor?: import('./design-fidelity.js').DesignSourceAnchor;
  replies?: Array<{ id: string; author: DesignAuthor; body: string; at: string; planVersion: number }>;
};
export type DesignIntake = {
  actor?: { kind: NonNullable<DesignAuthor['kind']>; role: string };
  acceptancePolicy?: typeof designAcceptancePolicy;
  handoffPolicy?: typeof designHandoffPolicy;
  handoffCaseLimit?: number;
  protocolVersion: 1;
  projectId: string;
  permissions: { write: boolean; feedback?: boolean; frameworkPublish?: boolean; implementation?: boolean };
  systems?: DesignSystem[];
  keyFormat: 'module/draft';
  intents: readonly ['create', 'revise'];
  requirements: DesignRequirement[];
  designs: Array<{
    designId: string; designKey?: string; title: string; latestVersion: number;
    parentLink?: DesignParentLink;
    sourceCommit: string; sourcePaths: string[]; scope?: DesignScope; canRevise: boolean; openFeedbackCount?: number;
    baselineVersion?: number; implementationTargetVersion: number | null; handoffStatus?: DesignHandoffState['status'];
    implementedVersion?: number; versionGap?: DesignVersionGap; upgrade?: DesignUpgrade;
    versionHistory?: Array<{ version: number; sourceCommit: string }>;
  }>;
  frameworks: Array<{ id: string; title: string; latestVersion: number; adoptedVersion?: number }>;
  boards?: Array<{ id: string; title: string; frameCount: number; updatedAt: string; scope?: DesignScope }>;
};
export type DesignReadMark = { version: number; feedbackAt?: string; recordAt?: string };
export type DesignViewerState = {
  firstVisitAt?: string; lastVisitAt?: string;
  designs: Record<string, DesignReadMark>;
  briefs: Record<string, string>;
};

export function latestDesignFeedbackAt(entry: DesignEntry): string {
  let latest = '';
  for (const item of entry.feedback ?? []) {
    for (const at of [item.createdAt, item.replies.at(-1)?.at, item.decisions.at(-1)?.at, item.attachments?.at(-1)?.at, item.stageAt]) {
      if (at && at > latest) latest = at;
    }
  }
  return latest;
}

// 旧稿与精简读取可能未携带 resolves。缺省表示未声明，不能据此生成记录或允许核对。
export function latestDesignRecordAt(entry: DesignEntry): string {
  let latest = latestDesignFeedbackAt(entry);
  if (entry.recordAt && entry.recordAt > latest) latest = entry.recordAt;
  for (const item of entry.comments) {
    for (const at of [item.createdAt, item.replies.at(-1)?.createdAt, item.reviews.at(-1)?.at]) {
      if (at && at > latest) latest = at;
    }
  }
  for (const version of entry.versions) if (version.createdAt > latest && Object.keys(version.resolves ?? {}).length) latest = version.createdAt;
  return latest;
}

export type DesignThumbnailStatus = {
  designId: string; version: number;
  state: 'unavailable' | 'idle' | 'running' | 'incomplete' | 'ready' | 'locked';
  total: number; completed: number;
  renders: NonNullable<DesignVersion['renders']>;
};

export type DesignTeamGroup = {
  id: string;
  label: string;
  createdBy?: string;
  createdAt?: string;
};

export type DesignLibraryOrganization = {
  /** 人工显式创建或重命名的文件夹目录（智能体不可擅自新增未登记文件夹） */
  folders?: string[];
  /** 项目下的团队空间列表（画板可自由移入指定团队） */
  teams?: DesignTeamGroup[];
  /** 文件夹重命名或解散移出外层的映射（key 为旧文件夹名，value 为新文件夹名或 null 外层根目录） */
  folderAliases?: Record<string, string | null>;
};

export type DesignWorkspace = {
  ways?: DesignQuestionWay[];
  judgeTypes?: AcceptanceJudgeType[];
  projectId: string; designs: DesignEntry[]; frameworks: DesignFramework[];
  boards?: DesignBoardEntry[];
  libraryOrganization?: DesignLibraryOrganization;
  coverPending?: boolean;
  requirements?: DesignRequirement[];
  systems?: DesignSystem[];
  frameworkGovernance?: DesignFrameworkGovernance;
  viewer?: DesignViewerState;
  permissions: { write: boolean; feedback?: boolean; feedbackSupplement?: boolean; frameworkPublish?: boolean; handoffCheck?: boolean; visual?: boolean; review: boolean; sign?: boolean; human?: boolean;
    installedAcceptance?: boolean; programRecheck?: boolean; implementation?: boolean; steward: boolean; actorId: string; actorLabel?: string; ownerUserId?: string };
};
