import { designContinuation, designRoleName, assignedFeedback, feedbackRecipient } from '../shared/design-continuation.js';
import { appendRecord, attachRecordTraces, deploymentItems, milestones, prepareCoedit, prepareRecord, proofRows, readTopics, type RecordIndex } from './design-record.js';
import { pendingMilestone, recordStage, type RecordFact } from '../shared/design-record.js';
import { designHandoffCaseLimit, designHandoffFailureMessages, designHandoffPolicy, designHandoffRetryDelays, designHandoffQuestionExpectation, type DesignHandoffCase, type DesignHandoffCaseResult, type DesignHandoffReceipt, type DesignHandoffState } from '../shared/design-handoff.js';
import type { DesignHandoffExecutor } from './design-handoff-browser.js';
import { randomUUID } from 'node:crypto';
import type { AcceptanceCase, AcceptanceTask } from '../acceptance-types.js';
import { AcceptanceError, type AcceptanceTaskService } from './acceptance-tasks.js';
import { matchesDesignTask, designActiveQuestionWays, designQuestionArtifactPrefix, designQuestionCases, designQuestionPlanEnabled, designQuestionWays, type DesignQuestion } from '../shared/design-questions.js';
import { designComparisonCases, designProgramAnswer, designSmokeAssertions, reviewOfProgramImage, verifiedDesignProgramRow } from './design-question-evidence.js';
import type { DesignSourceAnchor } from '../shared/design-fidelity.js';
import type {
  DesignCell, DesignComment, DesignEntry, DesignFramework, DesignFrameworkCheck, DesignLibraryOrganization, DesignMaterial, DesignReviewer, DesignReviewNotice, DesignRun, DesignScreen, DesignSlot, DesignSmokeEnvironment, DesignTeamGroup, DesignVersion, DesignWorkspace,
  DesignDelivery, DesignDeliveryFile, DesignFeedback, DesignFrameworkCharter, DesignImplementation, DesignIntake, DesignRequirement, DesignScope, DesignSharePreparation, DesignSystem, DesignThumbnailStatus, DesignUpgrade, DesignViewerState, FrameworkResolutions,
} from '../shared/design-workspace.js';
import type { DesignAuthor, DesignFeedbackAction, DesignFeedbackMessage, DesignFeedbackProof, DesignFeedbackStage, DesignInboxItem } from '../shared/design-workspace.js';
import type { PlanningActor, PlanningDesignLink } from '../shared/engineering-planning.js';
import { adoptedFrameworkVersion, currentDesignRun, designAcceptanceTarget, designDatasetRequired, designDemoImplementationPath, designExternalAppVisualBackfillAllowed, designFeedbackCategories, designImplementationTargetVersion, designMaterialKeys, designProgramEvidenceRequired, designSlots, designVersionGap, designViewports, frameworkInUse, frameworkMaterialCandidates, latestDesignFeedbackAt } from '../shared/design-workspace.js';
import { designAcceptancePolicy } from '../shared/design-acceptance-standard.mjs';
import { designControlView, type DesignActivityRow, type DesignControlHistory, type DesignShipping } from '../shared/design-control.js';
import type { DesignShippingFacts } from './design-shipping.js';
import { advanceDesignControl, controlSession, designControlNotice, isDesignControlType, requireDesignControl, type DesignControlType } from './design-control.js';
import type { AgentActivityStore } from './agent-activity-store.js';
import { latestDesignRecordAt } from '../shared/design-workspace.js';
import { checkFeedbackLanguage, completeFeedback, feedbackHandover, feedbackParts, feedbackProgramProof,
  feedbackTurnActions, feedbackTurnClock, feedbackTurnRoles } from '../shared/design-feedback.js';
import { concreteVisualEvidence, designProgramStatus, designSceneCoverage, designVisualKey, designVisualSlots, designVisualStandard, designVisualRequired, designVisualRuleShot, designVisualSummary,
  visualSlotTheme, type DesignVisualChecks, type DesignVisualRow } from '../shared/design-visual.js';
import { designEvidenceStatus, designKnownIssues, designMethodApplicable, designMethodPlanEnabled, designMethodsState,
  designObjectiveMethods, designObjectivePlanEnabled, designRuleApplicable, type DesignEvidenceStatus, type DesignKnownIssue,
  type DesignMethodSetting } from '../shared/design-methods.js';
import { evaluateDesignAcceptance } from './design-acceptance.js';
import { checkDesignFramework, type DesignFrameworkProbe } from './design-framework-check.js';
import { designFrameworkRules } from '../shared/design-framework-rules.js';
import type { DesignCoverCapture, DesignReferenceCapture, DesignReferenceTarget } from './design-framework-browser.js';
import type { DesignAcceptanceCapture, DesignCaptureOutcome, ProgramCaptureInput } from './design-acceptance-browser.js';
import { issueDesignShareHandoff, type DesignShareHandoffConfig } from './design-share-handoff.js';
import { compareDesignVersions } from './design-version-diff.js';
import {
  designCommit, designDigest, designId, designPngDimensions, designRecord, designScopeId, designSourcePath, invalidDesign, isDesignMp4, localDesignPath,
  parseDesignDimension, parseDesignHandoffPlan, parseDesignScope, parseFrameworkCharter, readArchivedDesignFile, readDesignFrameworkSource, readDesignPackage,
} from './design-package.js';
import { PlanningError, planningText, rejectPlanning } from './engineering-planning-input.js';
import { addReviewNotices, DesignReviewIndex, type DesignWorkspaceStore, type ReviewDirectory } from './design-review-notices.js';
import type { DesignLibraryDelta } from './design-library-store.js';
import { encodeLibrarySnapshot, recordLibraryRestore } from './design-library-checkpoint.js';
import type { ProjectRevisionAsset } from './project-revision-store.js';
import type { DesignBoardService } from './design-board.js';
import {
  BUILTIN_FRAMEWORK_PROFILES,
  DEFAULT_ACTIVE_GOVERNANCE_TIER,
  GOVERNANCE_TIERS,
  resolveFrameworkProfile,
  type CustomFrameworkBoard,
  type CustomFrameworkSection,
  type DesignFrameworkGovernance,
  type FrameworkProposalItem,
  type GovernanceTierId,
  type ModuleGovernanceBinding,
} from '../shared/design-framework-profile.js';

export type DesignActor = PlanningActor & {
  draftTask?: import('../types.js').DraftTask;
  checkDraftGrant?: () => void;
  feedbackTask?: { designId: string; version: number; binding: string; check: () => void };
  steward?: boolean; feedbackSupplement?: boolean; gitPublishOnly?: boolean; requireGitSource?: boolean; feedback?: boolean;
  designRole?: 'design-agent' | 'impl-agent';
  /** 签发或认领该 Agent Key 的已验证成员编号（个人画板默认绑定到该成员空间）。 */
  ownerUserId?: string;
  /** 请求头 X-CDS-Design-Session：同一把 Key 的两个会话靠它分开。 */
  controlSession?: string };
type Receipt = {
  projectId: string; reused: boolean;
  /** 写反馈不受控制权影响，但控制权已被收回时要让智能体知道。 */
  notice?: string;
  result: { type: string; designId?: string; parentLink?: DesignEntry['parentLink']; version?: number; id?: string; frameworkId?: string; targetProjectId?: string; runId?: string;
    state?: DesignSharePreparation['state']; sourceCommit?: string; designKey?: string; planId?: string; artifactId?: string; screenId?: string; slot?: DesignSlot;
    upgradeId?: string; implementedVersion?: number; previousCheck?: string | null;
    replayed?: NonNullable<DesignRun['programCases']>[string] };
};
type RequestReceipt = { key: string; fingerprint: string; result: Receipt['result'] };
export type DesignWorkspaceCommit = {
  projectId: string; revision: number; request: RequestReceipt; assets?: ProjectRevisionAsset[];
  design?: { id: string; parentLink?: DesignEntry['parentLink']; record?: RecordFact; designKey?: string; scope?: DesignScope; scopeCleared?: true; groupOverride?: string | null; version?: DesignVersion; comment?: DesignComment; run?: DesignRun; feedback?: DesignFeedback;
    control?: DesignControlHistory;
    frozen?: number; freeze?: NonNullable<DesignEntry['freezes']>[number]; unfreeze?: NonNullable<DesignEntry['unfreezes']>[number];
    pullRequest?: number; reviewRequested?: boolean;
    reviewers?: DesignReviewer[]; notifyReviewersAt?: string; sharePreparation?: DesignSharePreparation;
    implementation?: { version: number; screens: DesignImplementation[] };
    generatedRender?: { version: number; screenId: string; theme: 'light' | 'dark'; id: string; sha256: string };
    generatedCover?: { version: number; cover: NonNullable<DesignVersion['cover']> };
    handoffCheck?: { version: number; receipt: DesignHandoffReceipt };
    upgrade?: DesignUpgrade; enabledMethods?: DesignEntry['enabledMethods'];
    methodSetting?: { version: number; method: string; setting: DesignMethodSetting }; knownIssue?: DesignKnownIssue;
    question?: { version: number; value: DesignQuestion } };
  framework?: DesignFramework;
  frameworkRemoved?: string;
  frameworkGovernance?: DesignFrameworkGovernance;
  libraryOrganization?: DesignLibraryOrganization;
  designGroupOverrides?: Record<string, string | null>;
  system?: DesignSystem;
  viewing?: { actorId: string; state: DesignViewerState };
  brief?: { designKey: string; value: DesignRequirement | null };
};
type Changes = Pick<DesignWorkspaceCommit, 'assets' | 'design' | 'framework' | 'frameworkRemoved' | 'frameworkGovernance' | 'libraryOrganization' | 'designGroupOverrides' | 'system' | 'brief' | 'viewing'>;
type Preview = { commit: string; url: string };
type ArchivedFile = { archiveId: string; root: string; file: DesignDeliveryFile };
type ArtifactLocation = { revision: number; storedId: string; archived?: ArchivedFile; pngDigest?: string };
type WorkspaceState = {
  records: Map<string, RecordIndex>;
  /** 显式关联 PR 当时的实施目标。稿件级 pullRequest 本身会跨版本留存。 */
  recordLinkVersions: Map<string, number>;
  acceptanceActors: Map<string, ReadonlySet<string>>;
  revision: number; designs: Map<string, DesignEntry>; frameworks: Map<string, DesignFramework>;
  frameworkGovernance?: DesignFrameworkGovernance;
  libraryOrganization?: DesignLibraryOrganization;
  requests: Map<string, RequestReceipt>;
  assets: Map<string, { revision: number; pngDigest?: string }>;
  reviewNotices: Map<string, DesignReviewNotice[]>;
  requirements: Map<string, DesignRequirement>;
  systems: Map<string, DesignSystem>;
  viewers: Map<string, DesignViewerState>;
  controls: Map<string, DesignControlHistory>;
  deliveryFiles: Map<string, ArchivedFile>;
  /** Card snapshots only, never a source of attachment metadata. */
  imageRevisions?: Map<string, number>;
};
// This is a projection of the same card deltas as a cold replay. Never persist
// a WorkspaceState wholesale: it may include commands, assets and record bodies.
function librarySnapshot(projectId: string, state: WorkspaceState) {
  if (!state.imageRevisions || state.requests.size || state.assets.size || state.records.size || state.deliveryFiles.size) {
    throw new Error('expected library projection');
  }
  return {
    projectId, revision: state.revision, designs: [...state.designs], frameworks: [...state.frameworks],
    frameworkGovernance: state.frameworkGovernance, libraryOrganization: state.libraryOrganization,
    recordLinkVersions: [...state.recordLinkVersions], imageRevisions: [...state.imageRevisions],
    acceptanceActors: [...state.acceptanceActors].map(([id, actors]) => [id, [...actors]] as const),
    requirements: [...state.requirements], systems: [...state.systems], viewers: [...state.viewers],
    controls: [...state.controls], reviewNotices: [...state.reviewNotices],
  };
}

function restoreLibrary(projectId: string, saved: { revision: number; body: string }): WorkspaceState | undefined {
  const view: ReturnType<typeof librarySnapshot> = JSON.parse(saved.body);
  if (view.projectId !== projectId || view.revision !== saved.revision || !Number.isSafeInteger(view.revision)
      || view.revision < 1 || view.designs.some(([id, entry]) => entry.projectId !== projectId || entry.id !== id)) return;
  return {
    revision: view.revision, designs: new Map(view.designs), frameworks: new Map(view.frameworks),
    frameworkGovernance: view.frameworkGovernance, libraryOrganization: view.libraryOrganization,
    recordLinkVersions: new Map(view.recordLinkVersions), imageRevisions: new Map(view.imageRevisions),
    acceptanceActors: new Map(view.acceptanceActors.map(([id, actors]) => [id, new Set(actors)])),
    requirements: new Map(view.requirements), systems: new Map(view.systems), viewers: new Map(view.viewers),
    controls: new Map(view.controls), reviewNotices: new Map(view.reviewNotices),
    records: new Map(), requests: new Map(), assets: new Map(), deliveryFiles: new Map(),
  };
}

type Context = { projectId: string; actor: DesignActor; state: WorkspaceState; now: string };
type PreparedCapture = { binding: string; outcome: DesignCaptureOutcome;
  alternatives?: Awaited<ReturnType<DesignWorkspaceService['comparisonReferences']>> };
const captureGroupSize = 18;

/** A renderer that stops answering three times in a row is down and ends the run. One lost container is not:
 * the remaining rows continue, and the lost ones get one more try at the end. Returns false when the first row shows the renderer cannot start. */
export async function replayEach<T>(rows: readonly T[], take: (row: T, index: number, retry: boolean) => Promise<void>,
  fail: (error: PlanningError) => void, gate: readonly string[] = []): Promise<boolean> {
  const lost: T[] = [];
  let inARow = 0;
  const stops = (error: PlanningError) => error.status === 403 || error.status === 409 || error.status === 503;
  for (const [index, row] of rows.entries()) {
    try {
      await take(row, index, false);
      inARow = 0;
    } catch (error) {
      if (!(error instanceof PlanningError)) throw error;
      if (!index && gate.includes(error.code)) { fail(error); return false; }
      inARow = error.status === 503 ? inARow + 1 : 0;
      if (inARow === 1 || inARow === 2) { lost.push(row); continue; }
      fail(error);
      if (stops(error)) return true;
    }
  }
  for (const row of lost) {
    try { await take(row, -1, true); } catch (error) {
      if (!(error instanceof PlanningError)) throw error;
      fail(error);
      if (stops(error)) break;
    }
  }
  return true;
}

/** Render the next group while the current one is being saved. Groups never render at the same time, so they do not slow each other's timed checks. */
export function preparedGroups(render: (start: number) => Promise<Map<string, PreparedCapture>>, total: number) {
  type Group = { prepared: Map<string, PreparedCapture> } | { error: unknown };
  const begin = (start: number): Promise<Group> => render(start).then(prepared => ({ prepared }),
    error => error instanceof PlanningError ? { prepared: new Map<string, PreparedCapture>() } : { error });
  let next: { start: number; group: Promise<Group> } | undefined;
  return async (start: number) => {
    const group = await (next?.start === start ? next.group : begin(start));
    const following = start + captureGroupSize;
    next = following < total ? { start: following, group: begin(following) } : undefined;
    if ('error' in group) throw group.error;
    return group.prepared;
  };
}
const preparedResult = async (outcome: DesignCaptureOutcome) => {
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
};
type Update = { result: Receipt['result']; changes: Changes };
type DesignArtifact = { bytes: Buffer; mime: string; file?: DesignDeliveryFile; attachment?: string };
export type DesignWorkspaceRead = { summary: true; library?: true; deferAcceptance?: true } | { designId: string; version?: number; fromVersion?: number; contentOnly?: true };
export type DesignLibraryTimings = Partial<Record<'state' | 'signoffs' | 'installed' | 'activity' | 'boards', number>>;
type DesignPresentation = Pick<DesignVersion, 'demo' | 'videos' | 'goals' | 'demoData' | 'highlights' | 'highlightsHistory' | 'ways' | 'waysOff'>;

function versionPoints(version: DesignVersion, supplemental?: DesignVersion['highlights']) {
  const highlights = version.highlights ?? supplemental;
  if (!highlights) return {};
  const referenced = new Set(highlights.changes.flatMap(change => change.screens).concat(highlights.newScreens));
  return { highlights, highlightScreenNames: Object.fromEntries(version.screens.filter(screen => referenced.has(screen.id)).map(screen => [screen.id, screen.name])) };
}

const missing = (message: string): never => rejectPlanning(404, 'design_not_found', message);
const conflict = (message: string): never => rejectPlanning(409, 'design_conflict', message);
const intakeConflict = (message: string): never => rejectPlanning(409, 'design_intake_conflict', message);
const forbidden = (message: string): never => rejectPlanning(403, 'design_forbidden', message);
/** 独立复验没对上时，同条件最多拍几次；渲染偶发差 1 像素约一半机会，5 次后仍不一致才记差异 */
export const designRecheckAttempts = 5;
const identity = ({ id, label }: DesignActor) => ({ id, label });
const authorIdentity = ({ id, label, kind, designRole }: DesignActor): DesignAuthor =>
  ({ id, label, kind: kind === 'human' ? 'person' : designRole ?? 'agent' });
const feedbackStages: Partial<Record<DesignFeedbackAction, { from: DesignFeedbackStage[]; to: DesignFeedbackStage; status: DesignFeedback['status'] }>> = {
  take: { from: ['raised'], to: 'working', status: 'open' },
  deliver: { from: ['working', 'returned'], to: 'review', status: 'responded' },
  confirm: { from: ['review'], to: 'done', status: 'closed' },
  return: { from: ['review'], to: 'returned', status: 'open' },
};
const write = (actor: DesignActor) => {
  if (!actor.permissions.includes('write')) forbidden('当前身份无权写入稿件');
};
const canLeaveFeedback = (actor: DesignActor) => actor.feedback === true || actor.permissions.includes('write');
const writeFeedback = (actor: DesignActor) => {
  if (!canLeaveFeedback(actor)) forbidden('当前身份无权提交设计反馈，请使用本项目实施反馈或发布权限');
};
const review = (actor: DesignActor) => {
  if (actor.kind !== 'human' || !actor.permissions.includes('approve')) forbidden('此操作需要项目成员确认');
};
const canManageImplementation = (actor: DesignActor) =>
  actor.kind === 'agent' && actor.projectCollaborator === true && actor.permissions.includes('write');
const authored = (actor: DesignActor, resource: { id: string }) => {
  if (resource.id !== actor.id && !actor.steward) forbidden('需要原作者或项目管理者确认');
};
const number = (value: unknown, label: string, max = Number.MAX_SAFE_INTEGER): number => {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) return invalidDesign(`请填写有效的${label}`);
  return value;
};
const controlActor = (actor: DesignActor) => ({ who: authorIdentity(actor), human: actor.kind === 'human', steward: actor.kind === 'human' && actor.steward === true,
  ...(actor.controlSession ? { session: controlSession(actor.controlSession) } : {}) });
const optionalText = (value: unknown, label: string, max: number) => value === undefined ? undefined : planningText(value, label, max);
const requireProjectRead = (actor: DesignActor) => {
  if (!actor.permissions.includes('read')) missing('没有可访问的设计项目');
};
const replace = <T extends { id: string }>(rows: T[], row: T) => {
  const index = rows.findIndex(item => item.id === row.id);
  if (index < 0) rows.push(row);
  else rows[index] = row;
};

function configuredModule(state: WorkspaceState, scope: DesignScope) {
  const system = state.systems.get(scope.systemId);
  const module = system?.modules.find(row => row.id === scope.moduleId);
  if (!module) return invalidDesign('所选系统或模块未在当前项目登记，请先回读设计接入清单');
  return { system: system!, module };
}

function validateScope(state: WorkspaceState, scope: DesignScope) {
  const configured = configuredModule(state, scope);
  for (const related of scope.related ?? []) configuredModule(state, related);
  return configured;
}

function visibleSystems(state: WorkspaceState) {
  // 旧修订可能把未配置的框架存成 null。只在回执中省略该字段，保留原始修订和模块归属。
  const systems = structuredClone([...state.systems.values()]);
  for (const system of systems) {
    if (system.framework === null) delete system.framework;
    for (const item of system.modules) if (item.framework === null) delete item.framework;
  }
  return systems;
}

function visibleRequirements(state: WorkspaceState) {
  const scopes = new Map([...state.designs.values()].filter(row => row.designKey && row.scope).map(row => [row.designKey, row.scope!]));
  return structuredClone([...state.requirements.values()].map(row =>
    !row.scope && scopes.has(row.designKey) ? { ...row, scope: scopes.get(row.designKey) } : row));
}

function apply(state: WorkspaceState, commit: DesignWorkspaceCommit | DesignLibraryDelta) {
  state.revision = commit.revision;
  if ('request' in commit) {
    state.requests.set(commit.request.key, commit.request);
    const png = commit.design?.generatedCover?.cover ?? commit.design?.generatedRender;
    for (const asset of commit.assets ?? []) {
      state.assets.set(asset.id, { revision: commit.revision, pngDigest: png?.id === asset.id ? png.sha256 : undefined });
    }
  }
  if (commit.framework) state.frameworks.set(commit.framework.id, commit.framework);
  if (commit.frameworkRemoved) state.frameworks.delete(commit.frameworkRemoved);
  if (commit.frameworkGovernance) state.frameworkGovernance = structuredClone(commit.frameworkGovernance);
  if (commit.libraryOrganization) state.libraryOrganization = structuredClone(commit.libraryOrganization);
  if (commit.system) state.systems.set(commit.system.id, commit.system);
  if (commit.viewing) state.viewers.set(commit.viewing.actorId, commit.viewing.state);
  if (commit.brief) {
    if (commit.brief.value) state.requirements.set(commit.brief.designKey, commit.brief.value);
    else state.requirements.delete(commit.brief.designKey);
  }
  if (commit.design) {
    const update = commit.design;
    const images = state.imageRevisions;
    if (images) {
      if (update.generatedCover) images.set(update.generatedCover.cover.id, commit.revision);
      if (update.generatedRender) images.set(update.generatedRender.id, commit.revision);
      for (const views of Object.values(update.version?.renders ?? {})) {
        for (const image of Object.values(views)) if (image) images.set(image.id, commit.revision);
      }
    }
    const previous = state.designs.get(update.id);
    const design: DesignEntry = previous ? { ...previous, versions: [...previous.versions], comments: [...previous.comments], runs: [...previous.runs] }
      : { id: update.id, projectId: commit.projectId, versions: [], comments: [], runs: [] };
    state.designs.set(update.id, design);
    // 只索引稳定身份。保留原评审与被替换的填报人，不将初读本身计入。
    const run = update.run;
    const ids = [
      ...Object.values(run?.coverage ?? {}).map(row => row?.by),
      ...(run?.flows ?? []).map(row => row.by),
      ...(run?.smoke ?? []).map(row => row.by),
      ...Object.values(run?.regress ?? {}).map(row => row.by),
      ...Object.values(run?.methodSettings ?? {}).map(row => row?.by?.id),
      ...Object.values(run?.programEvidence ?? {}).flatMap(row => [row?.by, row?.review?.by]),
      ...(update.reviewers ?? []).map(row => row.id),
      ...(update.feedback?.attachments ?? []).map(row => row.author.id),
      update.upgrade?.startedBy, update.knownIssue?.by, update.methodSetting?.setting.by.id,
    ].filter((id): id is string => Boolean(id));
    const previousActors = state.acceptanceActors.get(update.id);
    if (ids.some(id => !previousActors?.has(id))) {
      state.acceptanceActors.set(update.id, new Set([...(previousActors ?? []), ...ids]));
    }
    if (update.record) {
      design.recordAt = update.record.at;
      state.records.set(update.id, appendRecord(state.records.get(update.id), update.record));
    } else if ('recordAt' in commit && commit.recordAt) {
      design.recordAt = commit.recordAt;
    }
    if (update.designKey !== undefined) design.designKey = update.designKey;
    if (update.scopeCleared) delete design.scope;
    else if (update.scope) design.scope = update.scope;
    if (update.groupOverride !== undefined) design.groupOverride = update.groupOverride;
    if (update.parentLink) design.parentLink = update.parentLink;
    if (update.version) {
      design.versions.push(update.version);
      const delivery = update.version.delivery;
      for (const file of delivery?.files ?? []) {
        state.deliveryFiles.set(file.id, { archiveId: delivery!.archiveId, root: delivery!.archiveRoot, file });
      }
    }
    if (update.control) state.controls.set(update.id, update.control);
    if (update.feedback) {
      design.feedback = [...(previous?.feedback ?? [])];
      replace(design.feedback, update.feedback);
    }
    if (update.implementation) {
      const { version, screens } = update.implementation;
      const bindings = new Map(previous?.implementations?.[version]?.map(row => [row.screenId, row]));
      for (const screen of screens) bindings.set(screen.screenId, screen);
      design.implementations = { ...previous?.implementations, [version]: [...bindings.values()] };
    }
    if (update.handoffCheck) {
      const { version, receipt } = update.handoffCheck;
      design.versions = design.versions.map(row => row.version === version ? { ...row, handoff: receipt } : row);
    }
    if (update.generatedCover) {
      const { version, cover } = update.generatedCover;
      design.versions = design.versions.map(row => row.version !== version ? row
        : row.cover ? { ...row, coverDark: cover } : { ...row, cover });
    }
    if (update.generatedRender) {
      const { version, screenId, theme, id, sha256 } = update.generatedRender;
      const prior = design.generatedRenders?.[version];
      design.generatedRenders = { ...design.generatedRenders,
        [version]: { ...prior, [screenId]: { ...prior?.[screenId], [theme]: { id, sha256 } } } };
    }
    if (update.comment) replace(design.comments, update.comment);
    if (update.run) {
      replace(design.runs, update.run);
      if (update.run.signed) design.implementedVersion = update.run.version;
    }
    if (update.frozen !== undefined) design.frozen = update.frozen;
    if (update.freeze) design.freezes = [...(design.freezes ?? []), update.freeze];
    if (update.unfreeze) {
      delete design.frozen;
      design.unfreezes = [...(design.unfreezes ?? []), update.unfreeze];
    }
    if (update.pullRequest !== undefined) design.pullRequest = update.pullRequest;
    if (update.upgrade) design.upgrade = update.upgrade;
    // Explicit PR links belong to the version selected at link time. Pausing a
    // freeze doesn't erase the link and it must never leak to a different version.
    if (update.run) state.recordLinkVersions.delete(update.id);
    else if (update.pullRequest !== undefined) {
      const linked = design.frozen ?? design.versions.at(-1)?.version;
      if (linked !== undefined) state.recordLinkVersions.set(update.id, linked);
    }
    if (update.enabledMethods) design.enabledMethods = update.enabledMethods;
    if (update.methodSetting) {
      const { version, method, setting } = update.methodSetting;
      design.methodSettings = { ...design.methodSettings, [version]: { ...design.methodSettings?.[version], [method]: setting } };
    }
    if (update.question) {
      const { version, value } = update.question;
      design.versionQuestions = { ...design.versionQuestions, [version]: [...(design.versionQuestions?.[version] ?? []), value] };
    }
    if (update.knownIssue) {
      design.knownIssues = [...(previous?.knownIssues ?? [])];
      replace(design.knownIssues, update.knownIssue);
    }
    if (update.reviewRequested !== undefined) {
      design.reviewRequested = update.reviewRequested && design.frozen !== design.versions.at(-1)?.version;
    }
    if (update.reviewers !== undefined) design.reviewers = update.reviewers;
    if (update.sharePreparation) design.sharePreparations = [...(design.sharePreparations ?? []), update.sharePreparation];
    if (update.notifyReviewersAt && design.reviewRequested) {
      addReviewNotices(state.reviewNotices, commit, design.reviewers ?? [], design.versions.at(-1)!);
    }
  }
  if (commit.designGroupOverrides) {
    for (const [did, overrideVal] of Object.entries(commit.designGroupOverrides)) {
      const existing = state.designs.get(did);
      if (existing) {
        state.designs.set(did, { ...existing, groupOverride: overrideVal });
      }
    }
  }
}

function registeredDesignPaths(design: DesignEntry): string[] {
  return [...new Set(design.versions.flatMap(version =>
    version.sourcePath && (version.sourceVerification === 'git' || version.sourceVerification === 'private-upload')
      ? [version.sourcePath] : []))];
}

function designIntakeKey(value: unknown) {
  const key = planningText(value, '设计接入标识', 129);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*\/[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key)) {
    return invalidDesign('设计接入标识须使用 module/draft 形式的小写字母、数字和连字符');
  }
  return key;
}

function readPublicationIntent(params: Record<string, unknown>, targetId: string | undefined, sourcePath: string | undefined) {
  const intent = params.intent;
  if (intent !== undefined && intent !== 'create' && intent !== 'revise') return invalidDesign('请明确选择新建 create 或续版 revise');
  const designKey = params.designKey === undefined ? undefined : designIntakeKey(params.designKey);
  let expectedVersion: number | undefined;
  if (params.expectedVersion !== undefined) {
    if (typeof params.expectedVersion !== 'string' || !/^[1-9][0-9]*$/.test(params.expectedVersion)) {
      return invalidDesign('续版须提交正整数 expectedVersion');
    }
    expectedVersion = number(Number(params.expectedVersion), '当前稿件版本');
  }
  if (!intent && (designKey || expectedVersion)) return invalidDesign('使用接入标识或基线版本时，须明确新建或续版');
  if (intent && sourcePath === undefined) return invalidDesign('设计接入须提供稿件的仓库相对目录 sourcePath');
  if (intent === 'create' && (!designKey || targetId || expectedVersion)) {
    return invalidDesign('新建须提供 designKey，稿件 ID 由 CDS 分配');
  }
  if (intent === 'revise' && (!targetId || !expectedVersion)) {
    return invalidDesign('续版须提供实际稿件 designId 和读取到的 expectedVersion');
  }
  return { intent, designKey, expectedVersion };
}

function feedbackBinding(version: DesignVersion) {
  return designDigest(JSON.stringify([version.version, version.createdAt, version.sha256, version.title]));
}

function versionOf(design: DesignEntry, value: unknown): DesignVersion {
  const version = number(value, '稿件版本');
  return design.versions.find(row => row.version === version) ?? missing('该稿件版本不存在');
}

function implementationVersion(entry: DesignEntry, version: DesignVersion): DesignVersion {
  const rows = entry.implementations?.[version.version];
  const generated = entry.generatedRenders?.[version.version];
  if (!rows?.length && !generated) return version;
  const bindings = new Map(rows?.map(row => [row.screenId, row]));
  const renders = generated ? { ...version.renders, ...Object.fromEntries(Object.entries(generated).map(([screen, themes]) =>
    [screen, { ...themes, ...version.renders?.[screen] }])) } : version.renders;
  return { ...version, renders, screens: version.screens.map(screen => {
    const binding = bindings.get(screen.id);
    return binding ? { ...screen, impl: binding.path, readySelector: binding.readySelector } : screen;
  }) };
}

function recordSource(entry: DesignEntry, signoff: DesignRun | null | undefined): DesignEntry {
  return { ...entry, versions: entry.versions.map(version => implementationVersion(entry, version)),
    currentSignoffRunId: signoff === undefined ? undefined : signoff?.id ?? null };
}

function designVersionSummary(version: DesignVersion, cover: boolean): DesignVersion {
  const { title, sourceCommit, sha256, createdAt, publisher, note, group, tags, decisionIds, resolves, scope,
    sourcePath, sourceVerification, framework, frameworkVersion } = version;
  const coverScreen = cover ? version.screens.find(screen => screen.viewport === 'desktop' && version.renders?.[screen.id])
    ?? version.screens.find(screen => version.renders?.[screen.id]) : undefined;
  return { version: version.version, title, sourceCommit, sha256, createdAt, publisher, note, group, tags, decisionIds,
    resolves, scope, sourcePath, sourceVerification, framework, frameworkVersion, prototypeId: '', rationale: '', spec: {}, ways: version.ways, waysOff: version.waysOff,
    screens: coverScreen ? [{ id: coverScreen.id, name: coverScreen.name, viewport: coverScreen.viewport,
      themes: coverScreen.themes, route: '', impl: null }] : [],
    acceptance: [], ...(cover && version.cover ? { cover: version.cover } : {}),
    ...(cover && version.coverDark ? { coverDark: version.coverDark } : {}),
    ...(coverScreen ? { renders: { [coverScreen.id]: version.renders![coverScreen.id] } } : {}) };
}

/** 还缺的下一张封面：先浅色，再同一屏的深色，列表跟着 CDS 的深浅选用。 */
function coverTarget(version: DesignVersion): DesignReferenceTarget | undefined {
  const firstStep = version.demo?.[0]?.screen;
  const screen = version.screens.find(row => row.id === (version.cover?.screenId ?? firstStep)) ?? version.screens[0];
  if (!screen) return undefined;
  if (version.cover) {
    return version.cover.theme === 'light' && !version.coverDark && screen.themes.includes('dark')
      ? { screen, theme: 'dark' } : undefined;
  }
  const theme = screen.themes.includes('light') ? 'light' : screen.themes[0];
  return theme ? { screen, theme } : undefined;
}

const coverActor: DesignActor = { kind: 'agent', id: 'service:design-cover', label: 'CDS 封面服务', permissions: ['read', 'write'] };

const handoffActor: DesignActor = { kind: 'agent', id: 'service:design-handoff', label: 'CDS 交接检查', permissions: ['read', 'write'] };

function handoffBinding(version: DesignVersion) {
  return designDigest(stableJson([designHandoffPolicy, version.sha256, version.prototypeSha256, version.handoffPlan]));
}

function currentHandoff(version: DesignVersion): DesignHandoffReceipt | undefined {
  const result = version.handoff;
  return result && 'policy' in result && result.status !== 'missing-model' && result.policy === designHandoffPolicy && result.binding === handoffBinding(version)
    ? result : undefined;
}

function readHandoffOutcome(observed: DesignHandoffCaseResult[] | undefined, caseId: string, steps: number): DesignHandoffCaseResult {
  const outcomes = Array.isArray(observed) ? observed.filter(row => row?.caseId === caseId) : [];
  const row = outcomes.length === 1 ? outcomes[0] : undefined;
  if (row?.status === 'passed') return { caseId, status: 'passed' };
  if (row?.status === 'failed' && Number.isInteger(row.step) && row.step >= 0 && row.step <= steps
    && (row.code === 'control' || row.code === 'expectation' || row.code === 'entry')) {
    return { caseId, status: 'failed', step: row.step, code: row.code };
  }
  if (row?.status === 'unavailable' && row.code === 'host-capability' && row.step && row.step <= steps) {
    return { caseId, status: 'unavailable', step: row.step, code: row.code };
  }
  return { caseId, status: 'unavailable', code: 'runtime' };
}

function designRunSummary(run: DesignRun, includeCells: boolean): DesignRun {
  const { id, version, pullRequest, target, commit, createdAt, verdict, previewUrl, signed, upgradeId } = run;
  return { id, version, pullRequest, target, commit, createdAt, verdict, previewUrl, signed, upgradeId, issues: {},
    cells: includeCells ? run.cells.map(({ itemId, slot, status }) => ({ itemId, slot, status, actual: '' })) : [] };
}

/** The picker needs adoption history and examples, but only a sample of the
 * newest material. Project before structuredClone, not after serialization. */
function libraryFramework(framework: DesignFramework): DesignFramework {
  return { ...framework, versions: framework.versions.map((version, index) => {
    const { version: number, title, sourceCommit, at, by, charter, adoption, material } = version;
    const identity = { version: number, title, sourceCommit, at, by, charter, adoption };
    if (index !== framework.versions.length - 1) return { ...identity, material: {} };
    const tokens = material.tokens;
    return { ...identity, libraryRuleCount: designFrameworkRules(material.rules ?? '').size,
      material: tokens ? { tokens: { colors: tokens.colors, type: tokens.type, typography: tokens.typography } } : {} };
  }) };
}

function draftRelations(state: WorkspaceState, entry: DesignEntry): Pick<DesignEntry, 'relations'> {
  const parent = entry.parentLink?.parentId && state.designs.get(entry.parentLink.parentId);
  const peer = (item: DesignEntry) => {
    const latest = item.versions.at(-1)!;
    const control = state.controls.get(item.id)?.current;
    return { designId: item.id, title: latest.title, latestVersion: latest.version,
      ...(control && { handoff: { role: designRoleName(control.holder), received: !!control.accepted } }),
      targetVersion: designImplementationTargetVersion(item), implementedVersion: item.implementedVersion,
      framework: latest.framework, frameworkVersion: latest.frameworkVersion };
  };
  const children = [...state.designs.values()].filter(row => row.parentLink?.parentId === entry.id).map(peer);
  return parent || children.length ? { relations: { ...(parent && { parent: peer(parent) }), children } } : {};
}

function setDesignParent(input: Record<string, unknown>, state: WorkspaceState, entry: DesignEntry): Update {
  designRecord(input, '稿件关联', ['type', 'requestId', 'designId', 'parentId', 'expectedRevision', 'expectedVersion']);
  const version = entry.versions.at(-1)!.version;
  const link = entry.parentLink ?? { parentId: null, revision: 0 };
  const parentId = input.parentId === null ? null : designId(input.parentId, '主稿编号');
  if (input.expectedRevision !== link.revision || number(input.expectedVersion, '专项稿版本') !== version) {
    conflict('稿件版本或关联已更新，请回读最新稿和当前主稿后再操作');
  }
  // Recheck in the revision transaction, including on concurrent reciprocal links.
  const seen = new Set([entry.id]);
  let next = parentId;
  while (next !== null) {
    if (seen.has(next)) conflict('主稿不能是稿件自身或下属专项稿');
    seen.add(next);
    const target = state.designs.get(next) ?? missing('当前项目中找不到指定主稿');
    next = target.parentLink?.parentId ?? null;
  }
  const changed = parentId !== link.parentId;
  const parentLink = changed ? { parentId, revision: link.revision + 1 } : link;
  return { result: { type: 'design.parent', designId: entry.id, version, parentLink },
    changes: changed ? { design: { id: entry.id, parentLink } } : {} };
}

function libraryEntry(entry: DesignEntry, cardsOnly = false, control?: DesignEntry['control']): DesignEntry {
  const head = entry.versions.at(-1)!;
  const baseline = entry.versions.find(version => version.version === entry.frozen);
  const current = currentDesignRun(entry);
  const reviewVersions: Record<string, number> = Object.fromEntries(entry.versions.flatMap(version =>
    Object.keys(version.resolves ?? {}).map(comment => [comment, version.version] as const)));
  const latestFeedbackAt = latestDesignFeedbackAt(entry) || undefined;
  const feedbackAwaitingByActor: Record<string, string> = {};
  const entryForRecipient = control ? { ...entry, control } : entry;
  for (const fb of entry.feedback ?? []) {
    const holder = feedbackRecipient(entryForRecipient, fb);
    if (holder?.id && !feedbackAwaitingByActor[holder.id]) {
      feedbackAwaitingByActor[holder.id] = fb.author.label;
    }
  }
  return { ...entry, versions: [designVersionSummary(implementationVersion(entry, head), true)], runs: current ? [designRunSummary(current, false)] : [],
    ...(cardsOnly && { feedback: undefined }),
    implementations: undefined, generatedRenders: undefined,
    enabledMethods: entry.enabledMethods?.[head.version] ? { [head.version]: entry.enabledMethods[head.version] } : undefined,
    methodSettings: entry.methodSettings?.[head.version] ? { [head.version]: entry.methodSettings[head.version] } : undefined,
    versionQuestions: undefined, knownIssues: undefined, sharePreparations: undefined,
    librarySummary: { publisherIds: [...new Set(entry.versions.map(version => version.publisher.id))], reviewVersions,
      ...(baseline ? { baselineFramework: { framework: baseline.framework, frameworkVersion: baseline.frameworkVersion } } : {}),
      ...(latestFeedbackAt ? { latestFeedbackAt } : {}),
      ...(Object.keys(feedbackAwaitingByActor).length ? { feedbackAwaitingByActor } : {}) } };
}

function runOf(design: DesignEntry, value: unknown): DesignRun {
  const id = designId(value, '验收运行');
  return design.runs.find(row => row.id === id) ?? missing('该验收运行不存在');
}

function expectBaseline(entry: DesignEntry, value: unknown, required = false) {
  if (value === undefined) {
    if (required) invalidDesign('请先回读当前实施基线，并填入预期基线。尚无基线时填写 null。');
    return;
  }
  const expected = value === null ? null : number(value, '预期实施基线');
  if (expected !== (entry.frozen ?? null)) conflict('实施基线已经变化，请回读再操作');
}

function methodSelection(entry: DesignEntry, version: number, method: string, setting: DesignMethodSetting) {
  const prior = entry.enabledMethods?.[version] ?? [];
  const methods = setting.enabled ? [...new Set([...prior, method])] : prior.filter(id => id !== method);
  return { enabledMethods: { ...entry.enabledMethods, [version]: methods }, methodSetting: { version, method, setting } };
}

function newUpgrade(entry: DesignEntry, version: number, { actor, now }: Context): DesignUpgrade {
  return { id: `UPG-${randomUUID()}`, targetVersion: version, fromVersion: entry.implementedVersion,
    startedAt: now, startedBy: actor.id, status: 'active' };
}

function requireRunTarget(entry: DesignEntry, run: DesignRun) {
  if (run.version !== entry.frozen || (run.target !== 'installed' && run.pullRequest !== entry.pullRequest) || run.id !== entry.runs.at(-1)?.id
    || (entry.upgrade?.status === 'active' ? run.upgradeId !== entry.upgrade.id : Boolean(run.upgradeId))) {
    conflict('请对当前锁定版本与 PR 的最新验收运行补证据');
  }
}

function screenPath(version: DesignVersion, itemId: string, slot: DesignSlot) {
  const rule = version.acceptance.find(item => item.id === itemId)!;
  return designAcceptanceTarget(version, rule, slot)?.impl ?? null;
}

function ratio(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) return invalidDesign('评论坐标须在画面内');
  return value;
}

function image(value: unknown): ProjectRevisionAsset {
  const encoded = typeof value === 'string' ? value.match(/^data:image\/png;base64,([A-Za-z0-9+/]+={0,2})$/) : null;
  if (!encoded || encoded[1].length > 1024 * 1024 * 2) return invalidDesign('截图须为 1.5 MiB 以内的 PNG');
  const data = Buffer.from(encoded[1], 'base64');
  if (!designPngDimensions(data)) return invalidDesign('截图内容不是有效的 PNG');
  return { id: randomUUID(), mime: 'image/png', base64: data.toString('base64') };
}

function methodResult(row: Record<string, unknown>) {
  const { status } = row;
  if (status !== 'passed' && status !== 'failed' && status !== 'missing') return invalidDesign('请选择有效的验收结果');
  return { status: status as DesignEvidenceStatus, expected: planningText(row.expected, '预期结果', 800),
    actual: planningText(row.actual, '实际结果或缺失原因', 1200) };
}

function parseVisualChecks(value: unknown): DesignVisualChecks {
  const input = designRecord(value, '逐画面检查', designVisualStandard.map(([id]) => id));
  const checks: DesignVisualChecks = {};
  for (const [id] of designVisualStandard) {
    if (input[id] === undefined) continue;
    const check = designRecord(input[id], id, ['status', 'evidence']);
    const { status } = check;
    if (status !== 'passed' && status !== 'failed' && status !== 'missing') return invalidDesign(`${id} 检查结果无效`);
    const evidence = status === 'missing' && typeof check.evidence === 'string' && !check.evidence.trim()
      ? '' : planningText(check.evidence, `${id} 证据`, 2_000);
    if (status !== 'missing' && !concreteVisualEvidence(id, evidence)) {
      invalidDesign(`${id} 请写具体区域或测量结果；未核实可标为缺证据`);
    }
    checks[id] = { status, evidence };
  }
  return checks;
}

function visualImage(value: unknown, { width, height }: { width: number; height: number }) {
  const asset = image(value);
  const dimensions = designPngDimensions(Buffer.from(asset.base64!, 'base64'));
  if (dimensions?.width !== width || dimensions.height !== height) {
    invalidDesign(`逐画面图片尺寸须为 ${width} × ${height}`);
  }
  return asset;
}

function parseMaterial(value: unknown): DesignMaterial {
  const input = designRecord(value, '框架材料', [...designMaterialKeys]);
  const tokens = input.tokens === undefined ? undefined : designRecord(input.tokens, '设计令牌');
  if (tokens && JSON.stringify(tokens).length > 600_000) invalidDesign('设计令牌超过字数限制');
  return { tokens, rules: optionalText(input.rules, '规则', 64 * 1024),
    components: optionalText(input.components, '组件', 64 * 1024), skeleton: optionalText(input.skeleton, '骨架', 64 * 1024) };
}

function parseGovernanceTier(value: unknown): GovernanceTierId {
  if (value === 'strict' || value === 'standard' || value === 'loose') return value;
  return invalidDesign('请选择严格、标准或宽松约束等级');
}

function parseCustomFrameworkSection(value: unknown): CustomFrameworkSection {
  const row = designRecord(value, '自定义画板区块', [
    'id', 'kind', 'title', 'subtitle', 'cards', 'columns', 'rows', 'items', 'codeLanguage', 'codeSample', 'sandboxPrompt', 'ruleNote',
  ]);
  const id = designId(row.id, '自定义区块编号');
  const kind = row.kind;
  if (kind !== 'cards' && kind !== 'table' && kind !== 'kv' && kind !== 'code' && kind !== 'sandbox') {
    return invalidDesign('自定义区块类型须为 cards、table、kv、code 或 sandbox');
  }
  const title = planningText(row.title, '自定义区块标题', 120);
  const subtitle = optionalText(row.subtitle, '自定义区块副标题', 300);
  const ruleNote = optionalText(row.ruleNote, '自定义区块规则说明', 600);
  const cards = row.cards === undefined ? undefined : (() => {
    if (!Array.isArray(row.cards) || row.cards.length > 24) return invalidDesign('自定义卡片最多 24 项');
    return row.cards.map(item => {
      const card = designRecord(item, '自定义卡片', ['badge', 'title', 'body', 'rule']);
      return {
        ...(card.badge === undefined ? {} : { badge: planningText(card.badge, '卡片角标', 40) }),
        title: planningText(card.title, '卡片标题', 120),
        body: planningText(card.body, '卡片正文', 800),
        ...(card.rule === undefined ? {} : { rule: planningText(card.rule, '卡片规则', 300) }),
      };
    });
  })();
  const columns = row.columns === undefined ? undefined : (() => {
    if (!Array.isArray(row.columns) || !row.columns.length || row.columns.length > 10) return invalidDesign('自定义表头列数为 1 至 10 列');
    return row.columns.map(col => planningText(col, '表头列名', 60));
  })();
  const rows = row.rows === undefined ? undefined : (() => {
    if (!Array.isArray(row.rows) || row.rows.length > 40) return invalidDesign('自定义表格最多 40 行');
    return row.rows.map(cells => {
      if (!Array.isArray(cells) || cells.length > 10) return invalidDesign('自定义表格行单元格数量无效');
      return cells.map(cell => planningText(cell, '表格单元格', 500));
    });
  })();
  const items = row.items === undefined ? undefined : (() => {
    if (!Array.isArray(row.items) || row.items.length > 32) return invalidDesign('自定义键值项最多 32 条');
    return row.items.map(pair => {
      const kv = designRecord(pair, '自定义键值项', ['label', 'value']);
      return { label: planningText(kv.label, '键名', 80), value: planningText(kv.value, '键值', 500) };
    });
  })();
  return {
    id, kind, title,
    ...(subtitle ? { subtitle } : {}),
    ...(cards ? { cards } : {}),
    ...(columns ? { columns } : {}),
    ...(rows ? { rows } : {}),
    ...(items ? { items } : {}),
    ...(row.codeLanguage === undefined ? {} : { codeLanguage: planningText(row.codeLanguage, '代码语言', 40) }),
    ...(row.codeSample === undefined ? {} : { codeSample: planningText(row.codeSample, '代码示例', 8000) }),
    ...(row.sandboxPrompt === undefined ? {} : { sandboxPrompt: planningText(row.sandboxPrompt, '交互沙盒提示', 600) }),
    ...(ruleNote ? { ruleNote } : {}),
  };
}

function parseCustomFrameworkBoard(value: unknown): CustomFrameworkBoard {
  const board = designRecord(value, '自定义框架画板', ['no', 'shortTitle', 'eyebrow', 'headline', 'lead', 'brief', 'sections']);
  const no = planningText(board.no, '自定义画板编号', 8);
  if (!/^(?:0[5-9]|[1-9][0-9])$/.test(no)) return invalidDesign('自定义扩展画板编号须从 05 开始（如 05、06）');
  const shortTitle = planningText(board.shortTitle, '自定义画板短标题', 60);
  const briefObj = designRecord(board.brief, '画板导读便签', ['definition', 'howTo', 'costOfViolation']);
  if (!Array.isArray(board.sections) || !board.sections.length || board.sections.length > 12) {
    return invalidDesign('每张自定义画板须包含 1 至 12 个内容区块');
  }
  return {
    no,
    shortTitle,
    ...(board.eyebrow === undefined ? {} : { eyebrow: planningText(board.eyebrow, '画板眉标', 160) }),
    ...(board.headline === undefined ? {} : { headline: planningText(board.headline, '画板主标题', 180) }),
    ...(board.lead === undefined ? {} : { lead: planningText(board.lead, '画板导语', 600) }),
    brief: {
      definition: planningText(briefObj.definition, '导读定义', 300),
      howTo: planningText(briefObj.howTo, '导读用法', 300),
      costOfViolation: planningText(briefObj.costOfViolation, '违规代价', 300),
    },
    sections: board.sections.map(parseCustomFrameworkSection),
  };
}

function currentGovernance(state: WorkspaceState): DesignFrameworkGovernance {
  return structuredClone(state.frameworkGovernance ?? {
    activeTier: DEFAULT_ACTIVE_GOVERNANCE_TIER,
    bindings: [],
    proposals: [],
  });
}

function draftCharter(projectId: string, version: DesignVersion): DesignFrameworkCharter | undefined {
  if (version.frameworkCharter) return version.frameworkCharter;
  const intent = version.rationale.match(/^#{2,6}[ \t]+这(?:一)?版(?:要)?解决什么[^\r\n]*\r?\n(?:[ \t]*\r?\n)*[ \t]*(?:>[ \t]*)?([^\r\n#][^\r\n]*)/mu)?.[1]?.trim();
  return intent ? { status: 'draft', intent: intent.slice(0, 400), problems: [], nonGoals: [],
    scope: { system: projectId, modules: version.group ? [version.group] : [] }, owner: version.publisher.label } : undefined;
}

function stableJson(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item;
    const object = item as Record<string, unknown>;
    return Object.fromEntries(Object.keys(object).sort().map(key => [key, object[key]]));
  });
}

export class DesignWorkspaceService {
  private readonly reviewIndex = new DesignReviewIndex();
  private readonly latest = new Map<string, WorkspaceState>();
  private readonly coldLoads = new Map<string, Promise<WorkspaceState>>();
  private readonly libraries = new Map<string, WorkspaceState>();
  private readonly coldLibraries = new Map<string, Promise<WorkspaceState>>();
  private readonly presentations = new Map<string, Promise<DesignPresentation>>();
  private readonly referenceJobs = new Set<string>();
  private readonly completedReferenceJobs = new Set<string>();
  private readonly acceptanceJobs = new Set<string>();
  private readonly replayJobs = new Set<string>();
  private readonly feedbackTimers = new Map<string, { due: number; timer: ReturnType<typeof setTimeout> }>();
  private referenceQueue = Promise.resolve();
  private readonly coverJobs = new Set<string>();
  private readonly coverRetryAfter = new Map<string, number>();
  private coverQueue = Promise.resolve();
  private readonly frameworkLocks = new Map<string, Promise<void>>();

  constructor(private readonly store: DesignWorkspaceStore, private readonly deps: {
    readOnlyExample?: (projectId: string) => DesignEntry | undefined;
    reviewer?: (projectId: string, actorId: string, directory?: ReviewDirectory) => Promise<DesignReviewer | undefined>;
    feedbackAssignees?: (projectId: string) => Promise<DesignAuthor[]>;
    sourcePackage?: (projectId: string, commit: string, sourcePath: string) => Promise<Buffer | undefined>;
    frameworkProbe?: DesignFrameworkProbe;
    referenceCapture?: DesignReferenceCapture;
    captureCover?: DesignCoverCapture;
    handoff?: { check?: DesignHandoffExecutor; retryDelays?: readonly number[] };
    captureAcceptance?: DesignAcceptanceCapture;
    acceptanceTasks?: AcceptanceTaskService;
    resolvePreview?: (projectId: string, pullRequest: number, commit?: string) => Promise<Preview | undefined>;
    resolveInstalled?: (projectId: string, commit?: string) => Promise<Preview | undefined>;
    approvedPlanFor?: (projectId: string, planId: string) => Promise<Omit<DesignRequirement, 'designKey' | 'planId' | 'sharedAt'> | undefined>;
    findDebt?: (projectId: string, debtId: string, sourceRef: string) => Promise<boolean>;
    resolveDebtProposal?: (projectId: string, proposalId: string, sourceRef: string) => Promise<string | undefined>;
    createDebt?: (context: { projectId: string; actor: DesignActor; sourceRef: string; title: string; actual: string;
      version: number; pullRequest?: number; commit: string; expected: string; high: boolean }) =>
      Promise<{ id: string; pending: boolean }>;
    publicBaseUrl?: string;
    activity?: Pick<AgentActivityStore, 'latest' | 'forDesign'>;
    /** 这些 PR 合并了没有、主站部署的提交包含它们没有。没返回的 PR、为空的 included 都表示查不到。 */
    shipping?: (projectId: string, pullRequests: number[], installed?: Preview) => Promise<DesignShippingFacts>;
    boards?: DesignBoardService;
    now?: () => Date;
  } = {}) {}

  private readonly handoffJobs = new Set<string>();
  private handoffQueue = Promise.resolve();
  private readonly handoffRetries = new Map<string, { timer: NodeJS.Timeout; at: string }>();

  private handoffKey(projectId: string, id: string, version: number) {
    return JSON.stringify([projectId, id, version]);
  }

  private handoffStatus(projectId: string, entry: DesignEntry, version: DesignVersion): DesignHandoffState | undefined {
    if (!this.deps.handoff || !version.screens.length) return undefined;
    if (!version.handoffPlan && (entry.frozen === version.version || entry.freezes?.some(record => record.version === version.version))) {
      return { status: 'legacy' };
    }
    if (this.handoffJobs.has(this.handoffKey(projectId, entry.id, version.version))) return { status: 'running' };
    const receipt = currentHandoff(version);
    // A restart loses the timers. The latest version plans its wait again from the stored receipt. Older versions stay as they are.
    if (receipt?.status === 'unavailable' && version.version === entry.versions.at(-1)!.version && !this.handoffRetries.has(this.handoffKey(projectId, entry.id, version.version))) this.retryHandoff(projectId, entry.id, version);
    const retry = this.handoffRetries.get(this.handoffKey(projectId, entry.id, version.version));
    if (receipt?.status === 'passed' && version.modelGaps?.length) return { ...receipt, status: 'missing-model', gaps: version.modelGaps };
    if (receipt) return retry && receipt.status === 'unavailable' ? { ...receipt, retryAt: retry.at } : receipt;
    if (!version.handoffPlan) return { status: 'missing-plan' };
    return { status: this.deps.handoff.check ? 'pending' : 'unavailable', ...(retry ? { retryAt: retry.at } : {}) };
  }

  /** Plans the next automatic run. A busy host, not the draft, kept these scenes from finishing. */
  private retryHandoff(projectId: string, id: string, version: DesignVersion, checkId?: string): boolean {
    const key = this.handoffKey(projectId, id, version.version);
    const receipt = currentHandoff(version);
    const delays = this.deps.handoff?.retryDelays ?? designHandoffRetryDelays;
    const delay = delays[receipt?.attempt ?? 0];
    if (!this.deps.handoff?.check || delay === undefined || this.handoffRetries.has(key) || this.handoffRetries.size >= 200
      || (receipt && (receipt.status !== 'unavailable' || !receipt.cases.some(row => row.code === 'runtime')))) return false;
    const timer = setTimeout(() => {
      this.handoffRetries.delete(key);
      void this.load(projectId).then(state => {
        const latest = state.designs.get(id)?.versions.find(row => row.version === version.version);
        if (latest) this.queueHandoff(projectId, id, latest, checkId, (receipt?.attempt ?? 0) + (receipt ? 1 : 0));
      }).catch(() => console.warn('[design-handoff] Could not queue the automatic retry'));
    }, delay);
    timer.unref();
    this.handoffRetries.set(key, { timer, at: new Date((this.deps.now ?? (() => new Date()))().getTime() + delay).toISOString() });
    return true;
  }

  private requireHandoff(projectId: string, entry: DesignEntry, number: number) {
    const version = versionOf(entry, number);
    // Baselines established with the previous policy keep their historical eligibility.
    if (entry.frozen === number || (!version.handoffPlan && entry.freezes?.some(record => record.version === number))) return;
    if (version.modelGaps?.length) rejectPlanning(409, 'design_model_unproven',
      `${version.modelGaps.join('、')}还没用真实模型跑过。请设计方在同一稿件续版，补上真实模型的样例。`);
    const status = this.handoffStatus(projectId, entry, version)?.status;
    if (status && status !== 'passed' && status !== 'legacy') rejectPlanning(409, 'design_handoff_required',
      status === 'missing-plan' ? '交接检查缺少场景。请设计方在同一稿件发布补充交接场景的版本。'
        : '本版交接检查尚未通过。请查看交付页的检查结果并完成复验。');
  }

  private queueHandoff(projectId: string, id: string, version: DesignVersion, checkId: string = randomUUID(), attempt = 0): boolean {
    const execute = this.deps.handoff?.check;
    const plan = version.handoffPlan;
    if (!execute || !plan) return false;
    const key = this.handoffKey(projectId, id, version.version);
    if (this.handoffJobs.has(key) || currentHandoff(version)?.status === 'passed') return true;
    // A full queue waits for its turn by itself. Only an unbounded backlog is refused.
    if (this.handoffJobs.size >= 8) return this.handoffRetries.has(key) || this.retryHandoff(projectId, id, version, checkId);
    const planned = this.handoffRetries.get(key);
    if (planned) clearTimeout(planned.timer);
    this.handoffRetries.delete(key);
    this.handoffJobs.add(key);
    this.handoffQueue = this.handoffQueue.then(async () => {
      const binding = handoffBinding(version);
      const active = versionOf((await this.load(projectId)).designs.get(id) ?? missing('该稿件不存在'), version.version);
      if (handoffBinding(active) !== binding || currentHandoff(active)?.status === 'passed') return;
      const previous = currentHandoff(active);
      const before = new Map(previous?.cases.filter(row => row.status === 'passed').map(row => [row.caseId, row]));
      const remaining = plan.cases.filter(test => !before.has(test.id));
      let observed: DesignHandoffCaseResult[] | undefined;
      try {
        const { bytes } = await this.artifact(projectId, handoffActor, version.prototypeId);
        if (version.prototypeSha256 && designDigest(bytes) === version.prototypeSha256) {
          observed = await execute({ prototype: bytes, screens: version.screens, cases: remaining });
        }
      } catch { /* The platform failure is recorded as a retryable receipt below. */ }
      const cases = plan.cases.map(test => {
        const previous = before.get(test.id);
        if (previous) return previous;
        const result = readHandoffOutcome(observed, test.id, test.steps.length);
        return { ...result, title: test.title, screenId: test.screenId, theme: test.theme, ruleIds: test.ruleIds,
          ...(result.code ? { owner: result.status === 'failed' ? 'design' as const : 'cds' as const,
            message: designHandoffFailureMessages[result.code] } : {}) };
      });
      const receipt: DesignHandoffReceipt = { id: checkId, policy: designHandoffPolicy, binding, cases,
        status: cases.some(row => row.status === 'failed') ? 'failed'
          : cases.some(row => row.status === 'unavailable') ? 'unavailable' : 'passed',
        checkedAt: (this.deps.now ?? (() => new Date()))().toISOString(), ...(attempt ? { attempt } : {}) };
      await this.mutate(projectId, handoffActor, 'handoff-' + checkId, { id, version: version.version, receipt }, ({ state }) => {
        const current = versionOf(state.designs.get(id) ?? missing('该稿件不存在'), version.version);
        const result = { type: 'handoff.result', designId: id, version: version.version };
        if (handoffBinding(current) !== binding || currentHandoff(current)?.id !== previous?.id) return { result, changes: {} };
        return { result, changes: { design: { id, handoffCheck: { version: version.version, receipt } } } };
      });
      this.retryHandoff(projectId, id, { ...active, handoff: receipt });
    }).catch(() => console.warn('[design-handoff] Could not store the handoff receipt')).finally(() => this.handoffJobs.delete(key));
    return true;
  }

  private async requestHandoff(projectId: string, actor: DesignActor, requestId: string, input: Record<string, unknown>) {
    designRecord(input, '交接检查请求', ['type', 'requestId', 'designId', 'version']);
    const id = designId(input.designId, '稿件编号');
    const state = await this.load(projectId);
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    const version = versionOf(entry, input.version);
    write(actor);
    if (!version.handoffPlan) return conflict('请在同一稿件发布含交接场景的版本，再运行检查');
    if (!this.deps.handoff?.check) return rejectPlanning(503, 'design_handoff_unavailable', '交接检查环境暂不可用，请在具备隔离预览的 CDS 实例重试。');
    const receipt = await this.mutate(projectId, actor, requestId, input, ({ state: latest }) => {
      const current = versionOf(latest.designs.get(id) ?? missing('该稿件不存在'), version.version);
      return { result: { type: 'handoff.check', designId: id, version: version.version, id: randomUUID(),
        previousCheck: currentHandoff(current)?.id ?? null }, changes: {} };
    });
    const latest = versionOf((await this.load(projectId)).designs.get(id) ?? missing('该稿件不存在'), version.version);
    // Another request may already have completed this version. If admission failed, the same request can still queue it.
    if (receipt.result.previousCheck === (currentHandoff(latest)?.id ?? null) &&
      !this.queueHandoff(projectId, id, latest, receipt.result.id)) {
      return rejectPlanning(503, 'design_handoff_busy', '交接检查正在排队，请沿用原请求编号重试。');
    }
    return receipt;
  }

  private async load(projectId: string, cardsOnly = false): Promise<WorkspaceState> {
    // Never promote card data to the authoritative history. A detail scan in
    // progress must not hold up cards. Once complete, one full cache suffices.
    const cards = cardsOnly && !!this.store.readLibrary && !this.latest.has(projectId);
    const loads = cards ? this.coldLibraries : this.coldLoads;
    if ((cards ? this.libraries : this.latest).has(projectId)) return this.readHistory(projectId, cards);
    const pending = loads.get(projectId);
    if (pending) {
      await pending;
      // Read from the established revision so this request sees any newer commits.
      return this.readHistory(projectId, cards && !this.latest.has(projectId));
    }
    const load = this.readHistory(projectId, cards);
    loads.set(projectId, load);
    try {
      return await load;
    } finally {
      loads.delete(projectId);
    }
  }

  private async readHistory(projectId: string, cards: boolean): Promise<WorkspaceState> {
    const cache = cards ? this.libraries : this.latest;
    let base = cache.get(projectId);
    const cold = cards && !base;
    if (cold && this.store.loadLibrary) {
      try {
        const saved = await this.store.loadLibrary(projectId);
        if (saved) {
          try { base = restoreLibrary(projectId, saved); }
          finally { recordLibraryRestore(Boolean(base)); }
        }
      } catch { /* A checkpoint is disposable. Do not suppress any error from the real scan. */ }
    }
    const after = base?.revision ?? 0;
    const draft = (): WorkspaceState => ({ revision: after, requests: new Map(base?.requests),
      acceptanceActors: new Map(base?.acceptanceActors),
      recordLinkVersions: new Map(base?.recordLinkVersions),
      records: new Map(base?.records), designs: new Map(base?.designs), frameworks: new Map(base?.frameworks),
      frameworkGovernance: base?.frameworkGovernance ? structuredClone(base.frameworkGovernance) : undefined,
      libraryOrganization: base?.libraryOrganization ? structuredClone(base.libraryOrganization) : undefined,
      imageRevisions: cards ? new Map(base?.imageRevisions) : undefined,
      assets: new Map(base?.assets), reviewNotices: new Map(base?.reviewNotices),
      requirements: new Map(base?.requirements), systems: new Map(base?.systems), viewers: new Map(base?.viewers), controls: new Map(base?.controls), deliveryFiles: new Map(base?.deliveryFiles) });
    let next: WorkspaceState | undefined;
    const visit = (commit: DesignWorkspaceCommit | DesignLibraryDelta) => {
      if (commit.projectId !== projectId || commit.revision !== (next?.revision ?? after) + 1
        || (!cards && !('request' in commit))) throw new Error('Design revision history is inconsistent');
      apply(next ??= draft(), commit);
    };
    if (cards) await this.store.readLibrary!(projectId, after, visit);
    else if (!base && this.store.forEachRevision) await this.store.forEachRevision(projectId, after, undefined, visit);
    else for (const commit of await this.store.read(projectId, after)) visit(commit);
    const state = next ?? base ?? draft();
    // A concurrent detail read can win the memory cache. Save the independently
    // built card projection before returning that full state, never the full state itself.
    if (cold && this.store.saveLibrary && (!base || state.revision - after >= 512)) {
      void this.store.saveLibrary(projectId, state.revision, () => encodeLibrarySnapshot(librarySnapshot(projectId, state)))
        .catch(() => { /* History remains the source of truth. */ });
    }
    if (cards) {
      const full = this.latest.get(projectId);
      if (full) return full.revision >= state.revision ? full : state;
    }
    const cached = cache.get(projectId);
    if (cached && cached.revision > state.revision) return cached;
    cache.set(projectId, state);
    if (!cards) this.libraries.delete(projectId);
    return state;
  }

  private async withFrameworkLocks<T>(projectIds: readonly string[], fn: () => Promise<T>): Promise<T> {
    const ordered = [...new Set(projectIds)].sort();
    const runAt = async (index: number): Promise<T> => {
      if (index >= ordered.length) return fn();
      const pid = ordered[index];
      const prev = this.frameworkLocks.get(pid) ?? Promise.resolve();
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const chained = prev.then(() => gate);
      this.frameworkLocks.set(pid, chained);
      await prev;
      try {
        return await runAt(index + 1);
      } finally {
        release();
        if (this.frameworkLocks.get(pid) === chained) {
          this.frameworkLocks.delete(pid);
        }
      }
    };
    return runAt(0);
  }

  private async mutate(projectId: string, actor: DesignActor, requestId: string, input: unknown,
    build: (context: Context) => Update | Promise<Update>, authorize = write): Promise<Receipt> {
    requireProjectRead(actor);
    authorize(actor);
    const key = designDigest(JSON.stringify([actor.kind, actor.id, requestId]));
    const fingerprint = designDigest(stableJson(input));
    const at = (this.deps.now ?? (() => new Date()))().toISOString();
    for (let attempt = 0; attempt < 8; attempt++) {
      const state = await this.load(projectId);
      const task = actor.feedbackTask;
      if (task) {
        task.check();
        const entry = state.designs.get(task.designId);
        const version = entry?.versions.find(v => v.version === task.version);
        if (!entry || entry.projectId !== projectId || entry.readOnlyDemo || !version || feedbackBinding(version) !== task.binding) {
          return rejectPlanning(409, 'task_target_changed', '原稿件版本已变化，未提交反馈。');
        }
      }
      const former = state.requests.get(key);
      if (former) {
        if (former.fingerprint !== fingerprint) conflict('同一请求编号已经用于不同的内容');
        return { projectId, reused: true, result: former.result };
      }
      const { changes, result } = await build({ projectId, actor, state, now: at });
      task?.check();
      if (await this.store.append({ projectId, revision: state.revision + 1, ...changes, request: { key, fingerprint, result } })) {
        return { projectId, reused: false, result };
      }
    }
    return rejectPlanning(503, 'design_conflict', '稿件正在并发更新，请沿用原请求编号重试');
  }

  /** 同一份响应中的部署、签收和可验收权限都基于同一次查询，不跨请求缓存。 */
  private deploymentLookup(projectId: string) {
    const previews = new Map<number | 'installed', Promise<Preview | undefined>>();
    return (key: number | 'installed') => {
      let target = previews.get(key);
      if (!target) {
        target = this.resolveRunPreview(projectId, key === 'installed' ? { target: key } : { pullRequest: key }).catch(() => undefined);
        previews.set(key, target);
      }
      return target;
    };
  }

  private async recordDeployment(entry: DesignEntry, linkedVersion: number | undefined,
    lookup: ReturnType<DesignWorkspaceService['deploymentLookup']>): Promise<DesignEntry['recordDeployment']> {
    const target = designImplementationTargetVersion(entry);
    const version = entry.versions.find(row => row.version === target);
    if (!version) return;
    // 只取本次实施的最后一轮。改回旧 PR 时不复用先前同版运行，取消的实施轮也不能继续出示证据。
    const latest = entry.runs.filter(row => row.version === target && row.upgradeId === entry.upgrade?.id).at(-1);
    const run = latest && latest.id === currentDesignRun(entry)?.id && entry.upgrade?.status !== 'cancelled' ? latest : undefined;
    const key = run ? run.target ?? run.pullRequest : linkedVersion === version.version ? entry.pullRequest : undefined;
    const preview = key === undefined ? undefined : await lookup(key);
    const status = !preview ? 'unverified' : run && (preview.commit !== run.commit || preview.url !== run.previewUrl)
      ? 'changed' : 'verified';
    return { version: version.version, status,
      ...(typeof key === 'number' ? { target: 'preview', pullRequest: key } : { target: key ?? 'unbound' }),
      ...(preview && { commit: preview.commit }), ...(run && { runId: run.id }),
      items: deploymentItems(entry, implementationVersion(entry, version), status === 'verified' ? run : undefined) };
  }

  private async currentSignoffs(projectId: string, designs: readonly DesignEntry[], lookup = this.deploymentLookup(projectId)) {
    const signoffs = new Map<string, DesignRun | null>();
    await Promise.all(designs.map(async entry => {
      const run = currentDesignRun(entry);
      if (!run?.signed || run.version !== entry.implementedVersion) return;
      const key = run.target ?? run.pullRequest;
      if (key === undefined) return;
      const preview = await lookup(key);
      signoffs.set(entry.id, preview?.commit === run.commit && preview.url === run.previewUrl ? run : null);
    }));
    return signoffs;
  }

  async frameworksSnapshot(
    projectId: string,
    actor: DesignActor,
  ): Promise<Pick<DesignWorkspace, 'projectId' | 'frameworks' | 'frameworkGovernance'>> {
    requireProjectRead(actor);
    const state = await this.feedbackState(projectId);
    return {
      projectId,
      frameworks: structuredClone([...state.frameworks.values()]),
      ...(state.frameworkGovernance ? { frameworkGovernance: structuredClone(state.frameworkGovernance) } : {}),
    };
  }

  async workspace(projectId: string, actor: DesignActor, projection?: DesignWorkspaceRead,
    timing?: DesignLibraryTimings): Promise<DesignWorkspace> {
    requireProjectRead(actor);
    const measure = async <T>(name: keyof DesignLibraryTimings, read: () => Promise<T>) => {
      if (!timing) return read();
      const start = performance.now();
      try { return await read(); }
      finally { timing[name] = Math.max(0, Math.round(performance.now() - start)); }
    };
    const cardsOnly = !!(projection && 'summary' in projection && projection.library);
    const state = await measure('state', () => this.feedbackState(projectId, cardsOnly));
    const detail = projection && 'designId' in projection ? projection : undefined;
    // 仅在已授权的成员读视图追加示例。真实同名稿件优先，示例不进入存储、封面队列或写入流程。
    const candidate = actor.kind === 'human' && projection ? this.deps.readOnlyExample?.(projectId) : undefined;
    const example = candidate?.projectId === projectId && !state.designs.has(candidate.id)
      ? { ...candidate, readOnlyDemo: true as const } : undefined;
    if (example && detail?.designId === example.id && detail.fromVersion === undefined) {
      if (detail.version !== undefined) versionOf(example, detail.version);
      return { projectId, designs: [example], frameworks: [],
        permissions: { actorId: actor.id, write: false, review: false, sign: false, steward: false } };
    }
    const entries = detail ? [state.designs.get(detail.designId) ?? missing('该稿件不存在')]
      : [...state.designs.values()].sort((a, b) => b.versions.at(-1)!.createdAt.localeCompare(a.versions.at(-1)!.createdAt));
    let coverPending = false;
    if (projection && 'summary' in projection) {
      for (const entry of entries) {
        if (this.queueCover(projectId, entry.id, entry.versions.at(-1)!)) coverPending = true;
      }
    }
    const lookup = this.deploymentLookup(projectId);
    const recordTopics = detail ? readTopics(state.records.get(detail.designId)) : undefined;
    // The library has no acceptance picker. Signed cards still check their live target.
    // The board projection only depends on the authorized revision above.
    const deferAcceptance = projection && 'summary' in projection && projection.library && projection.deferAcceptance;
    const boardService = this.deps.boards;
    const [signoffs, installed, activity, recordDeployment, boards] = await Promise.all([
      measure('signoffs', () => this.currentSignoffs(projectId, entries, lookup)),
      deferAcceptance ? undefined : measure('installed', () => lookup('installed')),
      measure('activity', () => this.recentActivity(projectId)),
      detail && this.recordDeployment({ ...entries[0], recordTopics }, state.recordLinkVersions.get(detail.designId), lookup),
      !detail && boardService ? measure('boards', () => boardService.list(projectId, actor, {
        summary: Boolean(projection && 'summary' in projection),
        designs: [...state.designs.values()],
      })) : undefined,
    ]);
    const visible = await Promise.all(entries.map(async entry => {
      if (projection && 'summary' in projection) return libraryEntry(entry, cardsOnly, this.controlOf(state, entry.id, activity));
      const expanded = detail ? new Set([
        detail.version === undefined ? entry.versions.at(-1)!.version : versionOf(entry, detail.version).version,
        ...(detail.fromVersion === undefined ? [] : [versionOf(entry, detail.fromVersion).version]),
      ]) : undefined;
      const head = entry.versions.at(-1)!;
      const backfill = expanded ? (await this.readPresentation(projectId, state, head)).highlightsHistory : undefined;
      return { ...entry,
        versions: await Promise.all(entry.versions.map(async version => {
          if (expanded && !expanded.has(version.version)) return { ...designVersionSummary(version, false), ...versionPoints(version, backfill?.[version.version]) };
          const applied = implementationVersion(entry, version);
          const handoff = this.handoffStatus(projectId, entry, applied);
          const presentation = expanded ? await this.readPresentation(projectId, state, applied) : {};
          const result = { ...applied, ...presentation };
          const roundPreview = detail && result.version === (detail.version ?? head.version) && !entry.runs.some(run => run.version === result.version)
            ? await this.designRoundPreview({ actor, projectId, state, now: '' }, entry, result) : undefined;
          return { ...result, highlightsHistory: undefined, ...versionPoints(result, backfill?.[version.version]),
            ...(handoff ? { handoff } : {}), ...(roundPreview ? { roundPreview } : {}) };
        })),
        runs: expanded ? entry.runs.map(run => expanded.has(run.version) ? run : designRunSummary(run, true)) : entry.runs };
    }));
    let extras: Pick<DesignEntry, 'shipping' | 'activity' | 'controlDetailsDeferred'> = {};
    if (detail?.contentOnly) {
      extras = { controlDetailsDeferred: true };
    } else if (detail) {
      const [shipping, activity] = await Promise.all([
        this.shippingOf(projectId, entries[0], installed), this.designActivity(projectId, detail.designId),
      ]);
      extras = { shipping, activity };
    }
    const designs: DesignEntry[] = structuredClone(visible.map(entry => {
      const run = signoffs.get(entry.id);
      return { ...entry, ...extras,
        ...(detail && draftRelations(state, entry)),
        ...(recordDeployment && { recordDeployment }),
        ...(recordTopics?.length ? { recordTopics:
          attachRecordTraces({ ...recordSource(entries[0], run), recordDeployment }, recordTopics) } : {}),
        control: { ...this.controlOf(state, entry.id, activity), mine: state.controls.get(entry.id)?.current?.holder.id === actor.id }, versionGap: designVersionGap(entry.frozen, entry.implementedVersion),
        ...(run === undefined ? {} : { currentSignoffRunId: run?.id ?? null }) };
    }));
    if (example && !detail) designs.push(libraryEntry({ ...example, recordTopics: undefined }, cardsOnly));
    const templates = this.deps.acceptanceTasks?.listTemplates(projectId) ?? [];
    const judgeTypes = [...new Map(templates.flatMap(template => template.judgeTypes ?? []).map(type => [type.id, type])).values()];
    const ways = [...designQuestionWays, ...templates.flatMap(template => template.designWay
      ? [{ ...template.designWay, questionCount: template.cases.filter(item => item.environments.includes('cds')).length }] : [])];
    const frameworks = [...state.frameworks.values()];
    return { projectId, designs, frameworks: structuredClone(cardsOnly ? frameworks.map(libraryFramework) : frameworks),
      ...(boards?.length ? { boards } : {}),
      ...(ways.length ? { ways } : {}), ...(judgeTypes.length ? { judgeTypes } : {}),
      ...(coverPending ? { coverPending: true } : {}),
      requirements: visibleRequirements(state),
      ...(state.systems.size ? { systems: visibleSystems(state) } : {}),
      ...(state.frameworkGovernance ? { frameworkGovernance: structuredClone(state.frameworkGovernance) } : {}),
      ...(state.libraryOrganization ? { libraryOrganization: structuredClone(state.libraryOrganization) } : {}),
      ...(actor.kind === 'human' ? { viewer: structuredClone(state.viewers.get(actor.id) ?? { designs: {}, briefs: {} }) } : {}),
      permissions: { write: actor.permissions.includes('write'), feedback: canLeaveFeedback(actor), visual: !actor.gitPublishOnly && actor.permissions.includes('write'), review: actor.kind === 'human' && actor.permissions.includes('approve'),
        ...(canManageImplementation(actor) ? { implementation: true } : {}),
        frameworkPublish: actor.permissions.includes('write'),
      ...(this.deps.handoff && actor.permissions.includes('write') ? { handoffCheck: true } : {}),
        sign: actor.kind === 'human' && actor.permissions.includes('write'),
        ...((actor.gitPublishOnly || actor.projectCollaborator || actor.kind === 'human' && actor.permissions.includes('approve')) ? { programRecheck: true } : {}),
        ...(installed ? { installedAcceptance: true } : {}),
        steward: actor.steward === true, human: actor.kind === 'human', feedbackSupplement: actor.kind === 'human' && actor.feedbackSupplement === true, actorId: actor.id, actorLabel: actor.label,
        ...(actor.ownerUserId ? { ownerUserId: actor.ownerUserId } : {}) } };
  }

  async verifyAcceptanceTask(task: AcceptanceTask, writable: boolean): Promise<void> {
    if (!task.designId) return;
    const entry = (await this.load(task.projectId)).designs.get(task.designId);
    const run = entry?.runs.find(row => row.taskId === task.id);
    if (!entry || !run || !matchesDesignTask(task, entry, run)) {
      return missing('未找到关联的设计验收运行');
    }
    if (!writable) return;
    if (run.signed) conflict('该验收运行已经签收');
    if (entry.runs.at(-1)?.id !== run.id) conflict('请选择当前验收运行提交证据');
    requireRunTarget(entry, run);
    await this.requireCurrentPreview(task.projectId, entry, run);
  }

  async thumbnailStatus(projectId: string, actor: DesignActor, id: string, versionNumber: number): Promise<DesignThumbnailStatus> {
    requireProjectRead(actor);
    const key = `${projectId}/${id}/${versionNumber}`;
    const wasRunning = this.referenceJobs.has(key);
    const entry = (await this.load(projectId)).designs.get(id) ?? missing('该稿件不存在');
    const version = implementationVersion(entry, versionOf(entry, versionNumber));
    const renders = version.renders ?? {};
    let total = 0;
    let completed = 0;
    for (const screen of version.screens) {
      total += screen.themes.length;
      completed += screen.themes.filter(theme => renders[screen.id]?.[theme]).length;
    }
    let state: DesignThumbnailStatus['state'] = 'idle';
    if (completed === total) state = 'ready';
    else if (entry.runs.some(run => run.version === versionNumber && run.signed)) state = 'locked';
    else if (!this.deps.referenceCapture) state = 'unavailable';
    else if (wasRunning || this.referenceJobs.has(key)) state = 'running';
    else if (this.completedReferenceJobs.has(key)) state = 'incomplete';
    else {
      this.queueReferences(projectId, coverActor, id, versionNumber);
      if (this.referenceJobs.has(key)) state = 'running';
    }
    return { designId: id, version: versionNumber, total, completed, state, renders: structuredClone(renders) };
  }

  private readPresentation(projectId: string, state: WorkspaceState, version: DesignVersion): Promise<DesignPresentation> {
    const delivery = version.delivery;
    const saved = { demo: version.demo, videos: version.videos, goals: version.goals, demoData: version.demoData,
      highlights: version.highlights, highlightsHistory: version.highlightsHistory, ways: version.ways, waysOff: version.waysOff };
    const needsDataset = designDatasetRequired(version) && !version.demoData;
    if (!delivery || !this.store.readAsset || (!needsDataset && (version.demo || version.videos) && (version.highlights
      || !delivery.files.some(file => file.path === 'highlights.json') && delivery.prototypeVersion === undefined))) {
      return Promise.resolve(saved);
    }
    const { archiveId, files } = delivery;
    const revision = state.assets.get(archiveId)?.revision;
    if (revision === undefined) return Promise.resolve(saved);
    const key = projectId + '/' + archiveId;
    const cached = this.presentations.get(key);
    if (cached) return cached;
    const result = (async () => {
      const asset = await this.store.readAsset!(projectId, revision, archiveId);
      if (!asset?.base64) return saved;
      const bytes = Buffer.from(asset.base64, 'base64');
      if (designDigest(bytes) !== version.sha256) return saved;
      const { demo, videos, goals, demoData, highlights, highlightsHistory, ways, waysOff } = await readDesignPackage(bytes);
      return { demo: saved.demo ?? demo, goals: saved.goals ?? goals, demoData: saved.demoData ?? demoData,
        highlights: saved.highlights ?? highlights, highlightsHistory: saved.highlightsHistory ?? highlightsHistory,
        ways: saved.ways ?? ways, waysOff: saved.waysOff ?? waysOff, videos: saved.videos ?? videos?.flatMap(video => {
        const artifactId = files.find(file => file.path === video.file)?.id;
        return artifactId ? [{ ...video, artifactId }] : [];
      }) };
    })().catch(() => {
      this.presentations.delete(key);
      return saved;
    });
    if (this.presentations.size >= 64) this.presentations.delete(this.presentations.keys().next().value!);
    this.presentations.set(key, result);
    return result;
  }

  async intake(projectId: string, actor: DesignActor): Promise<DesignIntake> {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    const canWrite = actor.permissions.includes('write');
    // 项目协作可以共享写权限。沿用交接记录的身份，不公开账号和凭据名称。
    const author = authorIdentity(actor);
    return {
      actor: { kind: author.kind ?? 'agent', role: designRoleName(author) },
      protocolVersion: 1, projectId, permissions: { write: canWrite, feedback: canLeaveFeedback(actor), frameworkPublish: canWrite,
        ...(canManageImplementation(actor) ? { implementation: true } : {}) },
      keyFormat: 'module/draft', intents: ['create', 'revise'], acceptancePolicy: designAcceptancePolicy,
      ...(this.deps.handoff ? { handoffPolicy: designHandoffPolicy, handoffCaseLimit: designHandoffCaseLimit } : {}),
      requirements: visibleRequirements(state),
      ...(state.systems.size ? { systems: visibleSystems(state) } : {}),
      designs: [...state.designs.values()].map(entry => {
        const latest = entry.versions.at(-1)!;
        return { designId: entry.id, designKey: entry.designKey, title: latest.title, latestVersion: latest.version,
          sourceCommit: latest.sourceCommit, sourcePaths: registeredDesignPaths(entry),
          ...(entry.parentLink && { parentLink: { ...entry.parentLink } }),
          baselineVersion: entry.frozen, implementationTargetVersion: designImplementationTargetVersion(entry),
          implementedVersion: entry.implementedVersion, upgrade: entry.upgrade,
          handoffStatus: this.handoffStatus(projectId, entry, latest)?.status,
          versionGap: designVersionGap(entry.frozen, entry.implementedVersion),
          versionHistory: entry.versions.map(({ version, sourceCommit }) => ({ version, sourceCommit })),
          ...(entry.scope ? { scope: structuredClone(entry.scope) } : {}),
          canRevise: canWrite,
          openFeedbackCount: entry.feedback?.filter(item => item.status !== 'closed').length ?? 0 };
      }),
      frameworks: [...state.frameworks.values()].map(frame => {
        const latest = frame.versions.at(-1)!;
        const adoptedVersion = adoptedFrameworkVersion(frame);
        return { id: frame.id, title: latest.title, latestVersion: latest.version,
          ...(adoptedVersion ? { adoptedVersion } : {}) };
      }),
      ...(this.deps.boards
        ? await this.deps.boards
            .list(projectId, actor, { summary: true, designs: [...state.designs.values()] })
            .then(rows =>
              rows.length
                ? {
                    boards: rows.map(b => ({
                      id: b.id,
                      title: b.title,
                      frameCount: b.frames.length,
                      updatedAt: b.updatedAt,
                      ...(b.scope ? { scope: structuredClone(b.scope) } : {}),
                    })),
                  }
                : {},
            )
        : {}),
    };
  }

  async designEntries(projectId: string, actor: DesignActor): Promise<DesignEntry[]> {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    return [...state.designs.values()];
  }

  /**
   * 返回项目中已由人工或系统模块登记的合法文件夹名称集合。
   * 智能体（actor.kind === 'agent'）仅允许归入已有文件夹，禁止擅自制造新文件夹污染设计库。
   */
  async allowedFoldersForAgent(projectId: string, actor: DesignActor): Promise<Set<string>> {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    return collectKnownProjectFolders(state);
  }

  async viewed(projectId: string, actor: DesignActor, value: unknown) {
    requireProjectRead(actor);
    if (actor.kind !== 'human') forbidden('只有当前登录成员可以保存自己的阅读进度');
    const input = designRecord(value, '设计阅读进度');
    const kind = input.kind;
    const now = (this.deps.now ?? (() => new Date()))();
    // The library projection contains the complete viewer rows. A visit
    // can be a no-op, but a real write must still check full receipts in mutate.
    const base = await this.load(projectId, kind === 'library' && this.libraries.has(projectId));
    const previous = base.viewers.get(actor.id);
    let build: (state: WorkspaceState, next: DesignViewerState) => void;
    let identity: string[];
    if (kind === 'library') {
      designRecord(input, '设计库阅读进度', ['kind']);
      if (previous?.lastVisitAt && now.getTime() - Date.parse(previous.lastVisitAt) < 60 * 60_000) {
        return { projectId, viewer: structuredClone(previous) };
      }
      identity = ['library', String(Math.floor(now.getTime() / (60 * 60_000)))];
      build = (_state, next) => { next.firstVisitAt ??= now.toISOString(); next.lastVisitAt = [next.lastVisitAt ?? '', now.toISOString()].sort().at(-1); };
    } else if (kind === 'design') {
      designRecord(input, '稿件阅读进度', ['kind', 'designId', 'version', 'feedbackAt', 'recordAt']);
      const id = designId(input.designId, '稿件编号');
      const version = number(input.version, '稿件版本');
      const at = input.feedbackAt === undefined ? undefined : planningText(input.feedbackAt, '反馈时间', 30);
      if (at && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at) || !Number.isFinite(Date.parse(at))
        || new Date(at).toISOString() !== at)) invalidDesign('反馈时间不正确');
      const recordTime = optionalText(input.recordAt, '记录阅读时间', 30);
      if (recordTime && (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/.test(recordTime)
        || !Number.isFinite(Date.parse(recordTime)))) invalidDesign('记录阅读时间不正确');
      const recordAt = recordTime ? new Date(recordTime).toISOString() : undefined;
      identity = ['design', id, String(version), at ?? '', ...(recordAt ? [recordAt] : [])];
      build = (state, next) => {
        const draft = state.designs.get(id) ?? missing('该稿件不存在');
        versionOf(draft, version);
        if (at && at > latestDesignFeedbackAt(draft)) invalidDesign('反馈阅读时间超出当前稿件记录');
        const latestRecord = Date.parse(latestDesignRecordAt(draft));
        if (recordAt && (!Number.isFinite(latestRecord) || Date.parse(recordAt) > latestRecord)) {
          invalidDesign('记录阅读时间超出当前稿件记录');
        }
        const stored = next.designs[id];
        next.designs[id] = { version: Math.max(version, stored?.version ?? 0),
          ...(at || stored?.feedbackAt ? { feedbackAt: [at ?? '', stored?.feedbackAt ?? ''].sort().at(-1) } : {}),
          ...(recordAt || stored?.recordAt ? { recordAt: [recordAt ?? '', stored?.recordAt ?? ''].sort().at(-1) } : {}) };
      };
    } else if (kind === 'brief') {
      designRecord(input, '需求阅读进度', ['kind', 'designKey', 'sharedAt']);
      const designKey = designIntakeKey(input.designKey);
      const at = planningText(input.sharedAt, '交接时间', 30);
      const visible = base.requirements.get(designKey) ?? missing('该需求不存在');
      if (visible.sharedAt !== at) conflict('需求已重新交接，请刷新后阅读');
      identity = ['brief', designKey, at];
      build = (state, next) => {
        const brief = state.requirements.get(designKey) ?? missing('该需求不存在');
        if (brief.sharedAt !== at) conflict('需求已重新交接，请刷新后阅读');
        next.briefs[designKey] = at;
      };
    } else {
      return invalidDesign('请选择设计库、稿件或需求阅读记录');
    }
    await this.mutate(projectId, actor, 'read-' + designDigest(JSON.stringify(identity)), input, ({ state }) => {
      const next = structuredClone(state.viewers.get(actor.id) ?? { designs: {}, briefs: {} });
      build(state, next);
      return { result: { type: 'viewed' }, changes: { viewing: { actorId: actor.id, state: next } } };
    }, requireProjectRead);
    const state = await this.load(projectId);
    return { projectId, viewer: structuredClone(state.viewers.get(actor.id) ?? { designs: {}, briefs: {} }) };
  }

  reviewNotices(projectId: string, actor: DesignActor): Promise<DesignReviewNotice[]> {
    return this.reviewInbox([{ projectId, actor }]);
  }

  async reviewInbox(scope: readonly { projectId: string; actor: DesignActor }[]): Promise<DesignReviewNotice[]> {
    // Admission is per request and per project. Never use an old inbox as proof of membership.
    const directory: ReviewDirectory = new Map();
    const grants = await Promise.all(scope.map(async ({ projectId, actor }) =>
      actor.kind === 'human' && actor.permissions.includes('read') && actor.permissions.includes('approve')
        && (await this.deps.reviewer?.(projectId, actor.id, directory))?.id === actor.id));
    const allowed = scope.filter((_, i) => grants[i]);
    if (this.store.readReviewsMany || this.store.readReviews) return this.reviewIndex.list(allowed, this.store);
    return (await Promise.all(allowed.map(async ({ projectId, actor }) => {
      const state = await this.load(projectId);
      return (state.reviewNotices.get(actor.id) ?? []).filter(notice =>
        state.designs.get(notice.designId)?.reviewers?.some(reviewer => reviewer.id === actor.id));
    }))).flat();
  }

  private async reviewers(projectId: string, value: unknown): Promise<DesignReviewer[]> {
    if (!Array.isArray(value) || value.length > 20) return invalidDesign('请选择最多 20 位项目成员作为评审人');
    const ids = [...new Set(value.map(id => designId(id, '评审账号')))].sort();
    return Promise.all(ids.map(async id => {
      const person = await this.deps.reviewer?.(projectId, id);
      return person?.id === id ? person : invalidDesign('评审人必须是当前项目的有效人类成员');
    }));
  }

  async planningLinks(projectId: string): Promise<PlanningDesignLink[]> {
    const state = await this.load(projectId);
    const entries = [...state.designs.values()];
    const signoffs = await this.currentSignoffs(projectId, entries);
    return entries.map(entry => {
      const latest = entry.versions.at(-1)!;
      const run = signoffs.get(entry.id);
      return { id: entry.id, title: latest.title, version: latest.version, decisionIds: [...latest.decisionIds],
        frozen: entry.frozen, ...(run ? { signed: { runId: run.id, pullRequest: run.pullRequest, target: run.target, commit: run.commit } } : {}) };
    });
  }

  async planningDesignEntry(projectId: string, designId: string): Promise<DesignEntry | undefined> {
    const state = await this.load(projectId);
    const entry = state.designs.get(designId);
    return entry ? structuredClone(entry) : undefined;
  }

  /** Library projections only suggest where to look. Resolve the actual
   * attachment from the committed row, never from a summary or a client. */
  private async imageLocation(projectId: string, id: string, revision: number): Promise<ArtifactLocation | undefined> {
    if (!this.store.forEachRevision) return;
    let commit: DesignWorkspaceCommit | undefined;
    await this.store.forEachRevision(projectId, revision - 1, revision, row => {
      if (commit || row.projectId !== projectId || row.revision !== revision || !row.request) {
        throw new Error('Design revision history is inconsistent');
      }
      commit = row;
    });
    const change = commit?.design;
    if (!change) return;
    const direct = change.generatedCover?.cover ?? change.generatedRender;
    if (direct?.id === id && commit?.assets?.some(a => a.id === id && a.mime === 'image/png')) {
      return { revision, storedId: id, pngDigest: direct.sha256 };
    }
    const delivery = change.version?.delivery;
    const file = delivery?.files.find(f => f.id === id && f.kind === 'render');
    if (file && delivery && commit?.assets?.some(a => a.id === delivery.archiveId && a.mime === 'application/zip')) {
      return { revision, storedId: delivery.archiveId, archived: { archiveId: delivery.archiveId, root: delivery.archiveRoot, file } };
    }
  }

  private async artifactLocation(projectId: string, id: string): Promise<ArtifactLocation> {
    // Published files have server-generated immutable IDs. A known asset
    // from full history does not require another tail poll for every image.
    const full = this.latest.get(projectId);
    if (!full) {
      const hint = this.libraries.get(projectId)?.imageRevisions?.get(id);
      const image = hint && await this.imageLocation(projectId, id, hint);
      if (image) return image;
    }
    const state = full && (full.assets.has(id) || full.deliveryFiles.has(id)) ? full : await this.load(projectId);
    const archived = state.deliveryFiles.get(id);
    const storedId = archived?.archiveId ?? id;
    const source = state.assets.get(storedId) ?? missing('该稿件附件不存在');
    return { ...source, storedId, archived };
  }

  async artifact(projectId: string, actor: DesignActor, artifactId: string): Promise<DesignArtifact> {
    requireProjectRead(actor);
    const { storedId, revision, archived, pngDigest } = await this.artifactLocation(projectId, artifactId);
    const asset = await this.store.readAsset?.(projectId, revision, storedId);
    if (!asset?.base64 || asset.id !== storedId) return missing('该稿件附件不存在');
    const bytes = Buffer.from(asset.base64, 'base64');
    if (pngDigest && (asset.mime !== 'image/png' || designDigest(bytes) !== pngDigest)) return missing('该版本附件不可读');
    if (!archived) return { mime: asset.mime, bytes, ...(asset.mime === 'application/zip' ? { attachment: 'design-package.zip' } : {}) };

    const { file } = archived;
    const content = await readArchivedDesignFile(bytes, archived.root + file.path);
    if (!content || designDigest(content) !== file.sha256) return missing('该版本附件不可读');
    if (file.kind === 'prototype') return { mime: 'text/html; charset=utf-8', bytes: content, file };
    if (file.kind === 'render' || (/\.png$/i.test(file.path) && designPngDimensions(content))) {
      return { mime: 'image/png', bytes: content, file };
    }
    if (/\.mp4$/i.test(file.path) && isDesignMp4(content)) return { mime: 'video/mp4', bytes: content, file };
    return { mime: file.text ? 'text/plain; charset=utf-8' : 'application/octet-stream', bytes: content, file,
      attachment: file.path.split('/').at(-1)! };
  }

  async diff(projectId: string, actor: DesignActor, designIdValue: string, from: number, to: number) {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    const entry = state.designs.get(designIdValue) ?? missing('该稿件不存在');
    return { projectId, designId: entry.id, ...compareDesignVersions(versionOf(entry, from), versionOf(entry, to)) };
  }

  async installed(projectId: string, actor: DesignActor) {
    requireProjectRead(actor);
    const target = await this.deps.resolveInstalled?.(projectId);
    if (!target) return missing('当前项目没有可验收的主用 CDS 构建');
    return { projectId, ...target };
  }

  private async resolveRunPreview(projectId: string, run: Pick<DesignRun, 'target' | 'pullRequest'>, commit?: string): Promise<Preview | undefined> {
    if (run.target === 'installed') return this.deps.resolveInstalled?.(projectId, commit);
    if (run.pullRequest !== undefined) return this.deps.resolvePreview?.(projectId, run.pullRequest, commit);
  }

  async publish(projectId: string, actor: DesignActor, query: Record<string, unknown>, bytes: Buffer) {
    requireProjectRead(actor);
    write(actor);
    const params = designRecord(query, '发布参数', ['requestId', 'designId', 'sourceCommit', 'sourcePath', 'note',
      'resolves', 'review', 'reviewerIds', 'requireGit', 'intent', 'designKey', 'expectedVersion', 'sourceMode']);
    const requestId = designId(params.requestId, '请求编号');
    const sourceCommit = designCommit(params.sourceCommit);
    const sourcePath = params.sourcePath === undefined ? undefined : designSourcePath(params.sourcePath);
    const targetId = params.designId === undefined ? undefined : designId(params.designId, '稿件编号');
    const { intent, designKey, expectedVersion } = readPublicationIntent(params, targetId, sourcePath);
    if (params.sourceMode !== undefined && params.sourceMode !== 'private') invalidDesign('私有归档须使用 sourceMode=private');
    const privateUpload = params.sourceMode === 'private';
    if (privateUpload && (!intent || sourcePath === undefined || sourcePath === '.')) {
      invalidDesign('私有归档须明确新稿或续版，并指定稿件子目录');
    }
    if (params.requireGit !== undefined && params.requireGit !== 'true') invalidDesign('Git 来源校验须使用 requireGit=true');
    if (privateUpload && params.requireGit === 'true') invalidDesign('私有归档和 Git 来源校验请选择一种');
    const requireGit = !privateUpload && Boolean(intent || actor.gitPublishOnly || actor.requireGitSource || params.requireGit === 'true');
    const note = optionalText(params.note, '发布说明', 1000);
    const loaded = await readDesignPackage(bytes, { publication: true });
    if (loaded.project !== projectId) invalidDesign('稿件包项目与当前 CDS 项目不符');
    if (intent === 'create' && loaded.packageId) invalidDesign('新稿的清单须省略稿件 id，由 CDS 分配');
    const selectedId = targetId ?? loaded.packageId;
    if (selectedId && loaded.packageId && selectedId !== loaded.packageId) invalidDesign('稿件包编号与目标稿件不符');
    let resolves: Record<string, string> = {};
    if (params.resolves !== undefined) {
      try { resolves = designRecord(JSON.parse(planningText(params.resolves, '评论处理声明', 12_000)), '评论处理声明') as Record<string, string>; }
      catch { return invalidDesign('评论处理声明须为评论编号和说明组成的 JSON 对象'); }
      if (Object.keys(resolves).length > 30) invalidDesign('一次发布最多处理 30 条评论');
      resolves = Object.fromEntries(Object.entries(resolves).map(([id, explanation]) =>
        [designId(id, '评论编号'), planningText(explanation, '处理说明', 1000)]));
    }
    if (params.review !== undefined && params.review !== 'true') invalidDesign('请求评审须使用 review=true');
    let reviewerIds: unknown;
    if (params.reviewerIds !== undefined) {
      try { reviewerIds = JSON.parse(planningText(params.reviewerIds, '评审账号', 3500)); }
      catch { return invalidDesign('评审账号须是 JSON 数组'); }
    }
    const archiveId = randomUUID();
    const frameworkChecks = new Map<string, DesignFrameworkCheck>();
    // Legacy receipts fingerprinted the ZIP bytes. Intake v1 reuses the Git package's file digest across repacking.
    const packageFingerprint = intent ? loaded.filesSha256 : loaded.sha256;
    const receipt = await this.mutate(projectId, actor, requestId, { type: 'package', selectedId, sourceCommit, sourcePath, note, sha256: packageFingerprint, resolves,
      review: params.review, reviewerIds, ...(intent ? { intent, designKey, expectedVersion } : {}),
      ...(requireGit ? { requireGit } : {}), ...(privateUpload ? { sourceMode: 'private' } : {}) },
      async ({ state, now }) => {
        const id = selectedId ?? `DSN-${randomUUID().slice(0, 8).toUpperCase()}`;
        const existing = state.designs.get(id);
        const previous = existing?.versions.at(-1);
        if (targetId && !existing) missing('需要更新的稿件不存在，请先读设计接入清单');
        requireDesignControl(state.controls.get(id), controlActor(actor));
        if (expectedVersion !== undefined && previous?.version !== expectedVersion) {
          intakeConflict(`稿件 ${id} 当前是 V${previous?.version}。请回读与原版本的差异，合并后按最新版续发`);
        }
        if (previous && expectedVersion === undefined && previous.publisher.id !== actor.id && !actor.steward) {
          intakeConflict(`稿件 ${id} 当前是 V${previous.version}。请使用 intent=revise 并带上该版本作为 expectedVersion`);
        }
        const programEvidence = Boolean(loaded.demoData || loaded.evidenceProtocol || previous && designProgramEvidenceRequired(previous));
        if (previous && designDatasetRequired(previous) && !loaded.demoData) {
          invalidDesign('原稿已启用演示数据摘要校验，续版须声明本版的演示数据及经校验的摘要');
        }
        if (programEvidence && !['src/fixtures.ts', 'src/data-design.ts'].every(path => loaded.delivery.index.some(file => file.path === path))) {
          invalidDesign('原稿使用程序取证，续版需保留两份虚构演示数据源');
        }
        if (designKey && existing?.designKey && existing.designKey !== designKey) {
          intakeConflict(`稿件 ${id} 已绑定设计接入标识 ${existing.designKey}`);
        }
        if (designKey) {
          const keyOwner = [...state.designs.values()].find(entry => entry.id !== id && entry.designKey === designKey);
          if (keyOwner) intakeConflict(`接入标识已登记为稿件 ${keyOwner.id}。请先读取并按当前版本续发`);
        }
        if (sourcePath !== undefined && (!existing || !registeredDesignPaths(existing).includes(sourcePath))) {
          const matches = [...state.designs.values()].filter(entry => entry.id !== id && registeredDesignPaths(entry).includes(sourcePath));
          if (matches.length) {
            const candidates = matches.slice(0, 5).map(entry => `${entry.id}@V${entry.versions.at(-1)!.version}`).join('、');
            intakeConflict(`稿件目录已登记为 ${candidates}。请先读设计接入清单并确认目标版本`);
          }
        }
        if (!existing && !intent && actor.kind === 'agent' && state.designs.size > 0) {
          intakeConflict('项目已有设计稿。请先读设计接入清单，按稿件 ID 续版，或用 intent=create 和独立设计接入标识新建');
        }
        if (existing?.versions.some(version => version.sourceCommit === sourceCommit)) conflict('该稿件已经发布过此提交');
        const brief = state.requirements.get(designKey ?? existing?.designKey ?? '');
        const effectiveSourceAnchor = brief?.sourceAnchor ?? loaded.sourceAnchor ?? previous?.sourceAnchor;
        loaded.validatePublicationGate({ history: existing?.versions ?? [], designId: existing?.id, sourceCommit,
          publicBaseUrl: this.deps.publicBaseUrl,
          ...(effectiveSourceAnchor ? { sourceAnchor: effectiveSourceAnchor } : {}) });
        const reviewers = reviewerIds === undefined ? existing?.reviewers : await this.reviewers(projectId, reviewerIds);
        if (!existing && brief?.assignee && brief.assignee.id !== actor.id && !actor.steward) {
          intakeConflict('此需求已分配给出稿人，请先在原需求完成交接');
        }
        const sharedScope = brief?.scope;
        const registeredScope = existing?.scope ?? sharedScope;
        if (loaded.scope && registeredScope && (loaded.scope.systemId !== registeredScope.systemId || loaded.scope.moduleId !== registeredScope.moduleId)) {
          intakeConflict('稿件已有主归属。请沿用该系统和模块，或请项目管理者调整归属后再续版');
        }
        const scope = loaded.scope ?? registeredScope;
        const configured = scope && validateScope(state, scope);
        const framework = loaded.framework ?? previous?.framework ?? configured?.module.framework ?? configured?.system.framework;
        const frame = framework ? state.frameworks.get(framework) : undefined;
        const revisions = frame?.versions;
        const inheritedVersion = adoptedFrameworkVersion(frame);
        const latestFramework = revisions?.at(-1);
        const frameworkVersion = loaded.frameworkVersion ?? (previous?.framework === framework ? previous?.frameworkVersion : undefined)
          ?? (loaded.framework && latestFramework?.adoption !== null ? latestFramework?.version : inheritedVersion);
        const frameworkRevision = revisions?.find(revision => revision.version === frameworkVersion);
        if (!frameworkRevision && latestFramework?.adoption === null && frameworkVersion === undefined) {
          invalidDesign('这个框架尚无已采用版本。试用时请在稿件清单指定 frameworkVersion');
        }
        if (framework && !frameworkRevision) invalidDesign('稿件引用的框架版本不在当前项目');
        if (Object.keys(resolves).some(threadId => !existing?.comments.some(comment => comment.id === threadId && !comment.closed)
          && !existing?.feedback?.some(thread => thread.id === threadId && thread.status !== 'closed'))) {
          invalidDesign('只能声明处理此稿件仍开放的评论或反馈');
        }
        const { title, sha256, rationale, screens, acceptance, spec, checks, group: rawLoadedGroup, tags, decisionIds } = loaded;
        const knownFolders = collectKnownProjectFolders(state);
        const group =
          actor.kind === 'agent' &&
          rawLoadedGroup &&
          rawLoadedGroup !== previous?.group &&
          !knownFolders.has(rawLoadedGroup)
            ? previous?.group
            : rawLoadedGroup;
        const source = !privateUpload && sourcePath && await this.deps.sourcePackage?.(projectId, sourceCommit, sourcePath);
        if (requireGit && !source) rejectPlanning(409, 'design_git_source_required', '项目 Git 尚无法核验此稿件的提交和目录，请同步已提交的稿件再发布。');
        if (source && (await readDesignPackage(source)).filesSha256 !== loaded.filesSha256) conflict('上传内容与项目 Git 中的提交和目录不一致');
        let frameworkCheck: DesignFrameworkCheck | undefined;
        if (framework && frameworkRevision) {
          const key = framework + '/' + frameworkRevision.version;
          frameworkCheck = frameworkChecks.get(key) ?? await checkDesignFramework(framework,
            frameworkRevision, sourceCommit, loaded.prototype, screens, this.deps.frameworkProbe);
          frameworkChecks.set(key, frameworkCheck);
        }
        // Keep one private archive per revision. Preview and screenshot IDs point into
        // this archive, so large packages do not store the same bytes twice.
        const { index, prototype, ...manifest } = loaded.delivery;
        const files = index.map(file => ({ ...file, id: randomUUID() }));
        const byPath = new Map(files.map(file => [file.path, file]));
        const prototypeId = byPath.get(prototype)!.id;
        const delivery: DesignDelivery = { archiveId, files, ...manifest };
        const assets: ProjectRevisionAsset[] = [{ id: archiveId, mime: 'application/zip', base64: bytes.toString('base64') }];
        const renders: NonNullable<DesignVersion['renders']> = {};
        for (const capture of loaded.renders) {
          const { id } = byPath.get(`screens/${capture.screenId}.${capture.theme}.png`)!;
          const themes = renders[capture.screenId] ??= {};
          themes[capture.theme] = { id, sha256: capture.sha256 };
        }
        const acceptanceMode = loaded.acceptanceMode ?? (designAcceptancePolicy.methods.every(method =>
          loaded.acceptancePlan?.[method.id] !== undefined) || loaded.ways !== undefined || loaded.highlights !== undefined ? 'objective' : undefined);
        const registered = [...designQuestionWays, ...(this.deps.acceptanceTasks?.listTemplates(projectId) ?? []).flatMap(template =>
          template.designWay ? [template.designWay] : [])];
        if (loaded.ways?.some(way => !registered.some(row => row.id === way.id && row.version === way.version))
          || loaded.waysOff?.some(way => !registered.some(row => row.id === way.id))) invalidDesign('验收方式或所引用的版本尚未登记到本项目');
        const version: DesignVersion = { version: (previous?.version ?? 0) + 1, title, sourceCommit, sha256, prototypeId,
          prototypeSha256: byPath.get(prototype)!.sha256, delivery,
          sourcePath, sourceVerification: privateUpload ? 'private-upload' : source ? 'git' : 'declared',
          createdAt: now, publisher: authorIdentity(actor), rationale, screens, acceptance, spec, checks, framework, frameworkVersion, group, tags, decisionIds, resolves, note,
          ...(scope ? { scope } : {}),
          ...(loaded.frameworkCharter ? { frameworkCharter: loaded.frameworkCharter } : {}),
          ...(loaded.acceptancePlan ? { acceptancePlan: loaded.acceptancePlan } : {}),
          ...(acceptanceMode ? { acceptanceMode } : {}),
          ...(programEvidence ? { evidenceProtocol: 'program-v1' as const } : {}),
          ...(loaded.goals ? { goals: loaded.goals } : {}),
          ...(loaded.demoData ? { demoData: loaded.demoData } : {}),
          ...(loaded.highlights ? { highlights: loaded.highlights } : {}),
          ...(loaded.highlightsHistory ? { highlightsHistory: loaded.highlightsHistory } : {}),
          ...(loaded.ways ? { ways: loaded.ways } : {}),
          ...(loaded.waysOff ? { waysOff: loaded.waysOff } : {}),
          ...(loaded.demo ? { demo: loaded.demo } : {}),
          ...(loaded.videos ? { videos: loaded.videos.map(video => ({ ...video, artifactId: byPath.get(video.file)!.id })) } : {}),
          ...(loaded.risks ? { risks: loaded.risks } : {}),
          ...(frameworkCheck ? { frameworkCheck } : {}),
          ...(loaded.handoffPlan ? { handoffPlan: loaded.handoffPlan } : {}),
          ...(effectiveSourceAnchor ? { sourceAnchor: effectiveSourceAnchor } : {}),
          ...(loaded.fidelityReport ? { fidelityReport: loaded.fidelityReport } : {}),
          ...(loaded.modelGaps.length ? { modelGaps: loaded.modelGaps } : {}),
          ...(loaded.renders.length ? { renders } : {}) };
        return { result: { type: 'package', designId: id, version: version.version },
          changes: { design: { id, version, reviewers, ...(scope ? { scope } : {}), ...(designKey && !existing?.designKey ? { designKey } : {}),
            reviewRequested: Boolean(reviewers?.length) || params.review === 'true' || Boolean(existing?.frozen),
            ...(reviewers?.length ? { notifyReviewersAt: now } : {}) }, assets } };
      });
    if (receipt.result.designId && receipt.result.version) {
      this.queueReferences(projectId, actor, receipt.result.designId, receipt.result.version);
      if (this.deps.handoff?.check && loaded.handoffPlan) {
        const { designId: id, version } = receipt.result;
        void this.load(projectId).then(state => {
          const published = state.designs.get(id)?.versions.find(row => row.version === version);
          if (published && !currentHandoff(published)) this.queueHandoff(projectId, id, published);
        }).catch(() => console.warn('[design-handoff] Failed to queue a published draft'));
      }
      if (this.deps.captureCover) {
        const { designId: id, version } = receipt.result;
        const queuePublishedCover = async () => {
          const entry = (await this.load(projectId)).designs.get(id);
          const published = entry?.versions.find(row => row.version === version);
          if (published) this.queueCover(projectId, id, published);
        };
        void queuePublishedCover().catch(() => console.warn('[design-cover] Failed to queue a published version'));
      }
    }
    return receipt;
  }

  private queueCover(projectId: string, id: string, version: DesignVersion): boolean {
    const capture = this.deps.captureCover;
    const target = coverTarget(version);
    if (!capture || !target) return false;
    const key = `${projectId}/${id}/${version.version}`;
    if (this.coverJobs.has(key)) return true;
    if ((this.coverRetryAfter.get(key) ?? 0) > Date.now() || this.coverJobs.size >= 16) return false;
    this.coverJobs.add(key);
    this.coverQueue = this.coverQueue.then(async () => {
      for (;;) {
        const entry = (await this.load(projectId)).designs.get(id);
        const next = entry && coverTarget(versionOf(entry, version.version));
        if (!next) break;
        if (!await this.generateCover(projectId, id, version, next, capture)) break;
      }
      this.coverRetryAfter.delete(key);
    }).catch(() => {
      this.coverRetryAfter.delete(key);
      this.coverRetryAfter.set(key, Date.now() + 60_000);
      if (this.coverRetryAfter.size > 64) this.coverRetryAfter.delete(this.coverRetryAfter.keys().next().value!);
      console.warn('[design-cover] Could not generate cover', { projectId, designId: id, version: version.version });
    }).finally(() => this.coverJobs.delete(key));
    return true;
  }

  private async generateCover(projectId: string, id: string, version: DesignVersion, target: DesignReferenceTarget, capture: DesignCoverCapture): Promise<boolean> {
    const prototype = await this.artifact(projectId, coverActor, version.prototypeId);
    const prototypeSha = designDigest(prototype.bytes);
    if (version.prototypeSha256 && prototypeSha !== version.prototypeSha256) throw new Error('Cover source digest mismatch');
    const captureOnce = () => capture(prototype.bytes, target).catch(() => undefined);
    const bytes = await captureOnce() ?? await captureOnce();
    const dimensions = bytes && designPngDimensions(bytes);
    const view = designViewports[target.screen.viewport];
    if (!bytes || !dimensions || dimensions.width !== view.width || dimensions.height !== view.height) {
      throw new Error('Cover capture is unavailable');
    }
    const cover = { id: randomUUID(), sha256: designDigest(bytes), screenId: target.screen.id, theme: target.theme };
    const token = { designId: id, version: version.version, prototypeSha, screenId: cover.screenId, theme: cover.theme };
    let saved = false;
    await this.mutate(projectId, coverActor, 'design-cover-' + designDigest(stableJson(token)), token, ({ state }) => {
      const current = state.designs.get(id) ?? missing('该稿件不存在');
      const check = versionOf(current, version.version);
      const result = { type: 'cover.generated', designId: id, version: version.version, screenId: cover.screenId };
      const wanted = coverTarget(check);
      saved = wanted?.theme === cover.theme && wanted.screen.id === cover.screenId && check.prototypeId === version.prototypeId;
      if (!saved) return { result, changes: {} };
      return { result, changes: {
        assets: [{ id: cover.id, mime: 'image/png', base64: bytes.toString('base64') }],
        design: { id, generatedCover: { version: version.version, cover } },
      } };
    });
    return saved;
  }

  private queueReferences(projectId: string, actor: DesignActor, id: string, versionNumber: number) {
    const capture = this.deps.referenceCapture;
    const key = `${projectId}/${id}/${versionNumber}`;
    if (!capture || this.referenceJobs.has(key) || this.referenceJobs.size >= 8) return;
    this.referenceJobs.add(key);
    this.referenceQueue = this.referenceQueue.then(async () => {
      const isSigned = (draft: DesignEntry) => draft.runs.some(run => run.version === versionNumber && run.signed);
      const entry = (await this.load(projectId)).designs.get(id);
      if (!entry || isSigned(entry)) return;
      const version = implementationVersion(entry, versionOf(entry, versionNumber));
      const targets = version.screens.flatMap(screen => screen.themes.filter(theme => !version.renders?.[screen.id]?.[theme])
        .map(theme => ({ screen, theme })));
      if (!targets.length) return;
      const prototype = await this.artifact(projectId, actor, version.prototypeId);
      if (!version.prototypeSha256 || designDigest(prototype.bytes) !== version.prototypeSha256) return;
      const pending = new Map(targets.map(target => [`${target.screen.id}/${target.theme}`, target]));
      for (let attempt = 0; attempt < 2 && pending.size; attempt++) {
        if (attempt > 0) {
          const current = (await this.load(projectId)).designs.get(id);
          if (!current || isSigned(current)) return;
        }
        try {
          for await (const image of capture(prototype.bytes, [...pending.values()], attempt > 0)) {
            const slot = `${image.screen.id}/${image.theme}`;
            const target = pending.get(slot);
            if (!target) continue;
            const { screen, theme } = target;
            const dimensions = designPngDimensions(image.bytes);
            if (!dimensions || dimensions.width !== designViewports[screen.viewport].width
              || dimensions.height !== designViewports[screen.viewport].height) continue;
            const token = { designId: id, version: versionNumber, screenId: screen.id, theme, prototype: version.prototypeSha256 };
            const requestId = 'design-reference-' + designDigest(stableJson(token));
            const sha256 = designDigest(image.bytes);
            const asset = { id: randomUUID(), mime: 'image/png', base64: image.bytes.toString('base64') };
            await this.mutate(projectId, actor, requestId, token, ({ state }) => {
              const current = state.designs.get(id) ?? missing('该稿件不存在');
              const check = implementationVersion(current, versionOf(current, versionNumber));
              const result = { type: 'reference.generated', designId: id, version: versionNumber, screenId: screen.id };
              if (isSigned(current)) return rejectPlanning(409, 'design_capture_locked', '已签收版本保留原有对照图');
              if (check.renders?.[screen.id]?.[theme]) return { result, changes: {} };
              return { result, changes: { assets: [asset], design: { id,
                generatedRender: { version: versionNumber, screenId: screen.id, theme, id: asset.id, sha256 } } } };
            });
            pending.delete(slot);
          }
        } catch (error) {
          if (error instanceof PlanningError && error.code === 'design_capture_locked') return;
          console.warn('[design] Thumbnail capture interrupted', { projectId, designId: id, version: versionNumber, missing: pending.size });
        }
      }
      if (pending.size) {
        console.warn('[design] Thumbnail generation incomplete', { projectId, designId: id, version: versionNumber, missing: pending.size });
      }
    }).catch(() => {
      // Publication already succeeded. Missing thumbnails stay visible and can be retried.
      console.warn('[design] Thumbnail generation failed', { projectId, designId: id, version: versionNumber });
    }).finally(() => {
      this.completedReferenceJobs.delete(key);
      this.completedReferenceJobs.add(key);
      if (this.completedReferenceJobs.size > 64) {
        this.completedReferenceJobs.delete(this.completedReferenceJobs.values().next().value!);
      }
      this.referenceJobs.delete(key);
    });
  }

  async feedbackAssignees(projectId: string, actor: DesignActor, withActivity = false) {
    writeFeedback(actor);
    const people = await this.deps.feedbackAssignees?.(projectId) ?? [];
    const activity = withActivity ? await this.recentActivity(projectId) : undefined;
    return { projectId, items: people.filter(person => person.id !== actor.id).map(person => {
      const activeAt = person.kind !== 'person' ? activity?.get(person.id)?.activeAt : undefined;
      return activeAt ? { ...person, activeAt } : person;
    }) };
  }

  async feedbackInbox(projectId: string, actor: DesignActor) {
    requireProjectRead(actor);
    const state = await this.feedbackState(projectId);
    const now = this.clockNow();
    const items: DesignInboxItem[] = [];
    for (const entry of state.designs.values()) {
      for (const thread of entry.feedback ?? []) {
        const { stage, since, holder, owed, stalledDays, clock } =
          assignedFeedback({ control: this.controlOf(state, entry.id, undefined) }, thread, now);
        if (holder?.id === actor.id) items.push({ designId: entry.id, feedbackId: thread.id, version: thread.version,
          title: thread.title, stage, stageAt: since, owed, stalledDays,
          ...(clock ? { turn: clock.turn.no, overdue: clock.overdue, dueAt: new Date(clock.dueAt).toISOString() } : {}) });
      }
    }
    items.sort((first, second) => Number(Boolean(second.overdue)) - Number(Boolean(first.overdue))
      || second.stalledDays - first.stalledDays || first.stageAt.localeCompare(second.stageAt));
    return { projectId, items };
  }

  private feedbackMessage(entry: DesignEntry, actor: DesignActor, value: unknown, version: DesignVersion, body: string, thread?: DesignFeedback): DesignFeedbackMessage {
    const message = designRecord(value, '回复类型');
    const lead = planningText(message.lead, '一句话', 80);
    const problem = checkFeedbackLanguage(lead, body).problems[0];
    if (problem) invalidDesign(problem);
    const common = ['kind', 'lead'];
    switch (message.kind) {
      case 'coedit':
        if (!thread) return invalidDesign('请在原反馈里补充同页改动');
        return prepareCoedit(entry, version, thread, message, lead);
      case 'answer': {
        designRecord(message, '答复', [...common, 'items']);
        const items = Array.isArray(message.items) ? [...new Set(message.items)] : [];
        if (!items.length || items.length > 60 || items.some(item => !version.acceptance.some(rule => rule.id === item))) {
          invalidDesign('请选择回复所针对版本的验收项');
        }
        return { kind: message.kind, lead, items };
      }
      case 'propose': {
        designRecord(message, '提议约定', [...common, 'conclusion', 'scope']);
        const conclusion = planningText(message.conclusion, '约定结论', 300);
        const scope = planningText(message.scope, '约定范围', 300);
        const error = checkFeedbackLanguage(lead, [body, conclusion, scope].join('\n')).problems[0];
        if (error) invalidDesign(error);
        return { kind: message.kind, lead, conclusion, scope };
      }
      case 'evidence': {
        designRecord(message, '证据', [...common, 'runId', 'commit']);
        const run = runOf(entry, message.runId);
        const commit = planningText(message.commit, '实现提交', 40).toLowerCase();
        if (!/^[0-9a-f]{7,40}$/.test(commit) || !run.commit.startsWith(commit) || run.version !== version.version) {
          invalidDesign('证据运行、提交和稿件版本须一致');
        }
        return { kind: message.kind, lead, runId: run.id, commit: run.commit };
      }
      case 'confirm':
        designRecord(message, '确认约定', common);
        if (actor.kind !== 'human') forbidden('约定须由项目成员确认');
        return { kind: message.kind, lead };
      default:
        return invalidDesign('请选择答复、提议约定、证据或确认约定');
    }
  }

  private transitionFeedback(entry: DesignEntry, thread: DesignFeedback, input: Record<string, unknown>, actor: DesignActor, now: string): DesignFeedback {
    const action = input.action as DesignFeedbackAction;
    if (typeof action !== 'string' || !Object.hasOwn(feedbackStages, action)) {
      return invalidDesign('请选择接手、交付、确认完结或退回');
    }
    if (thread.turn) return conflict('请按当前处理顺序开始，再提交这一步');
    const next = feedbackStages[action]!;
    if (!thread.stage || thread.stage !== input.expectedStage || !next.from.includes(thread.stage)) {
      return conflict('交接状态已经变化，请刷新反馈后重试');
    }
    const { holder, owed } = feedbackHandover(thread, Date.parse(now));
    if (holder?.id !== actor.id || action === 'confirm' && actor.kind !== 'human') {
      return forbidden('请由当前轮到的项目成员或交接方推进反馈');
    }
    const body = planningText(input.body, '交接说明', 80);
    const problem = checkFeedbackLanguage(body, '').problems[0];
    if (problem) invalidDesign(problem);
    let proof: DesignFeedbackProof | undefined;
    if (action === 'deliver' || action === 'confirm') {
      const fields = designRecord(input.proof, '本次运行截图', ['runId', 'screenId', 'slot']);
      const run = runOf(entry, fields.runId);
      const screenId = designId(fields.screenId, '证据画面');
      const slot = designSlots.find(value => value === fields.slot) ?? invalidDesign('请选择截图视口和主题');
      proof = feedbackProgramProof(entry, thread, run, screenId, slot)
        ?? invalidDesign('请引用本稿相应画面的 CDS 程序截图');
    } else if (input.proof !== undefined) invalidDesign('接手与退回不提交截图');
    if (action !== 'take' && owed > 0) conflict('请先回复尚未回答的往来消息');
    return { ...thread, stage: next.to, stageAt: now, status: next.status,
      transitions: [...(thread.transitions ?? []), { action, body, author: authorIdentity(actor), at: now, ...(proof ? { proof } : {}) }] };
  }

  private clockNow() { return (this.deps.now ?? (() => new Date()))().getTime(); }

  private async feedbackState(projectId: string, cardsOnly = false) {
    let state = await this.load(projectId, cardsOnly);
    const now = this.clockNow();
    const due = [...state.designs.values()].flatMap(entry => (entry.feedback ?? []).flatMap(thread => {
      const clock = feedbackTurnClock(thread, now);
      return clock?.holder && clock.turn.seat !== 'confirmer'
        ? [{ designId: entry.id, feedbackId: thread.id, step: clock.turn.no, at: clock.dueAt }] : [];
    })).sort((first, second) => first.at - second.at);
    const expired = due.filter(row => row.at <= now);
    const service: DesignActor = { kind: 'agent', id: 'service:design-feedback', label: 'CDS', permissions: ['read', 'write'] };
    for (const row of expired.slice(0, 32)) {
      const requestId = 'feedback-timeout-' + designDigest(stableJson(row)).slice(0, 40);
      await this.mutate(projectId, service, requestId, row, ({ state: current, now: recordedAt }) => {
        const feedback = current.designs.get(row.designId)?.feedback?.find(thread => thread.id === row.feedbackId);
        const clock = feedback && feedbackTurnClock(feedback, Date.parse(recordedAt));
        const result = { type: 'turn.timeout', designId: row.designId, id: row.feedbackId };
        if (!feedback || !clock?.overdue || clock.turn.no !== row.step || clock.turn.seat === 'confirmer' || !clock.roles.confirmer) {
          return { result, changes: {} };
        }
        const at = new Date(clock.dueAt).toISOString();
        return { result, changes: { design: { id: row.designId, feedback: {
          ...feedback, stage: 'review', stageAt: at, status: 'responded',
          turn: { no: row.step + 1, round: clock.turn.round, seat: 'confirmer', at },
          transitions: [...(feedback.transitions ?? []), { action: 'timeout', body: (clock.holder?.label ?? '处理人') + ' 超时，转给确认人。',
            author: authorIdentity(service), at, turn: row.step, round: clock.turn.round, seat: clock.turn.seat, next: 'confirmer', since: clock.turn.at }],
        } } } };
      });
    }
    if (expired.length) state = await this.load(projectId);
    const nextAt = expired.length > 32 ? now + 1000 : due.find(row => row.at > now)?.at;
    const old = this.feedbackTimers.get(projectId);
    if (old?.due !== nextAt) {
      if (old) clearTimeout(old.timer);
      this.feedbackTimers.delete(projectId);
      if (nextAt !== undefined) {
        const timer = setTimeout(() => {
          this.feedbackTimers.delete(projectId);
          void this.feedbackState(projectId).catch(() => { /* next authorized read retries rollover */ });
        }, Math.max(1, nextAt - now));
        timer.unref();
        this.feedbackTimers.set(projectId, { due: nextAt, timer });
      }
    }
    return state;
  }

  private async advanceFeedbackTurn(type: 'turn.start' | 'turn.finish' | 'turn.assign', input: Record<string, unknown>, context: Context,
    entry: DesignEntry, thread: DesignFeedback): Promise<DesignFeedback> {
    const { actor, projectId, now } = context;
    const common = ['type', 'requestId', 'designId', 'feedbackId'];
    const who = authorIdentity(actor);
    const body = optionalText(input.body, '处理说明', 80);
    const problem = body && checkFeedbackLanguage(body, '').problems[0];
    if (problem) invalidDesign(problem);
    if (type === 'turn.assign') {
      designRecord(input, '登记交接方', [...common, 'handlerId', 'body']);
      if (thread.turn || thread.stage === 'done' || thread.status === 'closed') conflict('该反馈已进入正式交接或已完结');
      const confirmer = feedbackTurnRoles(thread).confirmer;
      if (actor.kind !== 'human' || confirmer && confirmer.id !== actor.id || !confirmer && !actor.steward) forbidden('请由确认人补上交接方');
      const members = (await this.feedbackAssignees(projectId, actor)).items;
      const handler = members.find(row => row.id === input.handlerId) ?? invalidDesign('请选择当前项目的处理人');
      return { ...thread, handler, confirmer: confirmer ?? who, stage: 'raised', stageAt: now, status: 'open',
        turn: { seat: 'handler', no: 1, round: 0, at: now },
        transitions: [...(thread.transitions ?? []), { action: 'assign', author: who, body: body ?? '补上处理人和确认人。', at: now, turn: 0, next: 'handler' }] };
    }
    designRecord(input, '推进当前反馈', type === 'turn.start'
      ? [...common, 'turn', 'body'] : [...common, 'turn', 'action', 'body', 'proof', 'ruleId', 'handlerId']);
    const clock = feedbackTurnClock(thread, Date.parse(now));
    if (!clock?.holder || thread.stage === 'done' || input.turn !== clock.turn.no) return conflict('反馈处理步骤已经推进，请刷新后继续');
    const { turn } = clock;
    if (clock.holder.id !== actor.id || clock.overdue && turn.seat !== 'confirmer') forbidden('还没轮到你，请回读当前处理人');
    if (type === 'turn.start') {
      if (turn.start) conflict('这一步已经有人开始处理');
      if (thread.stage === 'raised' && !body) invalidDesign('请用一句话写下打算怎么处理');
      const changes = thread.stage === 'raised' ? { stage: 'working' as const, stageAt: now,
        transitions: [...(thread.transitions ?? []), { action: 'take' as const, body: body!, at: now, author: who, round: turn.round, seat: turn.seat }] } : {};
      return { ...thread, ...changes, turn: { ...turn, start: { by: who, at: now } } };
    }
    const action = feedbackTurnActions(thread).find(value => value === input.action) ?? invalidDesign('请选择当前处理步骤允许的动作');
    if (!turn.start || turn.start.by.id !== actor.id || !body) return conflict('先开始这一步，再写一句处理结果');
    let proof: DesignFeedbackProof | undefined;
    let handler = thread.handler;
    const latest = designImplementationTargetVersion(entry) ?? entry.versions.at(-1)!.version;
    if (action === 'deliver' || action === 'confirm' || action === 'verify') {
      const history = thread.transitions ?? [];
      const cutoff = history.map(row => row.action === 'return' || row.action === 'reassign').lastIndexOf(true);
      const previous = history.slice(cutoff + 1).reverse().find(row => row.round === turn.round && row.proof)?.proof;
      const fields = input.proof === undefined && action === 'confirm' ? previous
        : designRecord(input.proof, '本次运行证据', ['runId', 'screenId', 'slot']);
      if (!fields) return invalidDesign('本轮还没有可用的交付证据');
      const run = runOf(entry, fields.runId);
      const screenId = designId(fields.screenId, '证据画面'), slot = designSlots.find(value => value === fields.slot);
      const current = await this.resolveRunPreview(projectId, run);
      proof = slot && feedbackProgramProof(entry, thread, run, screenId, slot);
      if (!proof || run.version !== latest || current?.commit !== run.commit || current.url !== run.previewUrl) {
        return conflict('请引用本轮实施版本和当前部署的程序截图');
      }
      const recheck = run.programEvidence?.[designVisualKey(screenId, slot!)]?.review;
      if (action === 'verify' && (!recheck?.matched || recheck.by !== actor.id)) forbidden('请先由当前身份完成相同条件的独立复验');
    } else {
      if (input.proof !== undefined) invalidDesign('改交或退回请写清未满足的验收项');
      if (!versionOf(entry, latest).acceptance.some(rule => rule.id === input.ruleId)) invalidDesign('请选择尚未满足的验收项');
      if (action === 'reassign' && input.handlerId !== undefined) {
        handler = (await this.feedbackAssignees(projectId, actor)).items.find(row => row.id === input.handlerId)
          ?? invalidDesign('请选择当前项目的处理人');
      }
    }
    if (action === 'confirm' && actor.kind !== 'human') forbidden('请由确认人签收完结');
    const round = turn.round + Number(action === 'return');
    const next = action === 'confirm' ? undefined : action === 'deliver' ? (thread.author.kind === 'person' ? 'confirmer' : 'raiser')
      : action === 'verify' || action === 'return' && round >= 3 ? 'confirmer' : 'handler';
    const stage: DesignFeedbackStage = next === undefined ? 'done' : next !== 'handler' ? 'review' : 'returned';
    return { ...thread, handler, stage, stageAt: now, status: stage === 'done' ? 'closed' : stage === 'review' ? 'responded' : 'open',
      turn: next ? { no: turn.no + 1, seat: next, round, at: now } : turn,
      transitions: [...(thread.transitions ?? []), { action, body: input.ruleId ? body + ' · ' + input.ruleId : body,
        at: now, author: who, turn: turn.no, round: turn.round, seat: turn.seat, next, since: turn.at, ...(proof ? { proof } : {}) }] };
  }

  async records(projectId: string, actor: DesignActor, id: string, topic?: string) {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    const run = currentDesignRun(entry);
    const target = designImplementationTargetVersion(entry);
    const version = target && versionOf(entry, target);
    const index = state.records.get(id);
    const lookup = this.deploymentLookup(projectId);
    const [signoffs, recordDeployment] = await Promise.all([
      this.currentSignoffs(projectId, [entry], lookup),
      this.recordDeployment({ ...entry, recordTopics: Array.from(index?.values() ?? []) }, state.recordLinkVersions.get(id), lookup),
    ]);
    const rows = attachRecordTraces({ ...recordSource(entry, signoffs.get(id)), recordDeployment }, readTopics(index, topic, !topic), index?.values());
    const runsById = new Map(entry.runs.map(item => [item.id, item]));
    return structuredClone({ projectId, designId: id, target, upgrade: entry.upgrade,
      goals: version ? milestones(version) : [], run: run && version ? { id: run.id, commit: run.commit, dataset: version.demoData?.sha256,
        images: proofRows(version, run).map(({ key, shot, proof }) => ({ key, imageId: shot?.imageId, matched: proof?.review?.matched })) } : undefined,
      topics: rows.map(row => {
        const proofRun = row.proof && runsById.get(row.proof.round);
        return { ...row, stage: recordStage(row, proofRun?.version === row.start.version ? proofRun : undefined) };
      }) });
  }

  async feedbackTarget(projectId: string, id: string, revision: number) {
    const entry = (await this.load(projectId)).designs.get(designId(id, '稿件编号'));
    const version = entry?.versions.find(v => v.version === revision);
    if (!entry || entry.projectId !== projectId || entry.readOnlyDemo || !version) {
      return rejectPlanning(409, 'feedback_version_required', '请核对项目、稿件编号和原稿版本。');
    }
    return { label: version.title, binding: feedbackBinding(version) };
  }

  async feedback(projectId: string, actor: DesignActor, value: unknown): Promise<Receipt> {
    const input = designRecord(value, '设计反馈');
    const type = input.type;
    if (actor.feedbackTask) {
      const task = actor.feedbackTask;
      task.check();
      if (input.designId !== task.designId || !(
        (type === 'feedback.create' && input.version === task.version && input.handlerId === undefined && input.confirmerId === undefined)
        || (type === 'feedback.reply' && input.revision === undefined && input.supplement === undefined && input.message === undefined)
      )) return rejectPlanning(403, 'feedback_task_scope', '仅允许在已批准的稿件版本上提出或回复反馈，不能指派成员或变更阶段。');
    }
    if (type === 'record.append') {
      designRecord(input, '提交记录', ['type', 'designId', 'requestId', 'fact']);
      const id = designId(input.designId, '稿件编号');
      const requestId = designId(input.requestId, '请求编号');
      const body = designRecord(input.fact, '记录');
      if (requestId !== body.request) invalidDesign('请沿用记录中的请求编号');
      return this.mutate(projectId, actor, requestId, input, async ({ state, now }) => {
        const entry = state.designs.get(id) ?? missing('该稿件不存在');
        const version = versionOf(entry, body.version);
        const fact = prepareRecord(entry, version, state.records.get(id) ?? new Map(), actor, authorIdentity(actor), now, body);
        if (fact.commit && fact.kind !== '回复') await this.requireCurrentPreview(projectId, entry, runOf(entry, fact.round));
        if (fact.kind === '初读') {
          if (state.acceptanceActors.get(id)?.has(actor.id)) forbidden('请换一位未参与该稿件验收的读者');
          // 检查项的判定与退回保存在验收任务中，未必出现在稿件的图证或讨论里。
          for (const run of entry.runs) {
            if (!run.taskId) continue;
            let task: AcceptanceTask | undefined;
            try { task = this.deps.acceptanceTasks?.getTask(run.taskId); }
            catch (error) {
              if (!(error instanceof AcceptanceError && error.code === 'task_not_found')) throw error;
            }
            if (!task) return conflict('无法核对原验收任务，请联系项目负责人恢复任务后再提交初读');
            // 旧运行没有 openedBy，发起人只保存在任务中。
            const participated = task.startedBy === actor.id || Object.values(task.results).some(result =>
              result.events?.some(event => event.by === actor.id) || [result, ...(result.attempts ?? [])].some(attempt =>
                attempt.judgedBy === actor.id || attempt.submittedBy === actor.id || attempt.comparisonReview?.capturedBy === actor.id));
            if (participated) forbidden('请换一位未参与该稿件验收的读者');
          }
        }
        return { result: { type, designId: id, id: fact.id, version: fact.version }, changes: { design: { id, record: fact } } };
      }, writeFeedback);
    }
    if (type === 'brief.claim' || type === 'brief.release') {
      designRecord(input, '设计需求认领', ['type', 'requestId', 'designKey', 'expectedVersion']);
      const requestId = designId(input.requestId, '请求编号');
      const designKey = designIntakeKey(input.designKey);
      const expectedVersion = number(input.expectedVersion, '需求版本');
      return this.mutate(projectId, actor, requestId, input, ({ state }) => {
        const brief = state.requirements.get(designKey) ?? missing('请先读取接入清单中的设计需求');
        if (brief.planVersion !== expectedVersion) conflict('需求已更新，请重新读取接入清单');
        if (type === 'brief.claim' && brief.assignee && brief.assignee.id !== actor.id) {
          conflict('此需求已有出稿人，请先在原需求说明交接');
        }
        if (type === 'brief.release' && brief.assignee?.id !== actor.id && !actor.steward) {
          forbidden('出稿人或项目管理者可以交回这条需求');
        }
        if ([...state.designs.values()].some(row => row.designKey === designKey)) conflict('此需求已出稿，请回读原稿');
        const assignee = type === 'brief.claim' ? identity(actor) : undefined;
        return { result: { type, id: 'BCL-' + designDigest(designKey).slice(0, 24), designKey, planId: brief.planId, version: expectedVersion },
          changes: { brief: { designKey, value: { ...brief, assignee } } } };
      });
    }
    if (type === 'brief.reply') {
      designRecord(input, '回复设计需求', ['type', 'requestId', 'designKey', 'expectedVersion', 'body']);
      const requestId = designId(input.requestId, '请求编号');
      const designKey = designIntakeKey(input.designKey);
      const expectedVersion = number(input.expectedVersion, '需求版本');
      const body = planningText(input.body, '需求回复', 4_000);
      return this.mutate(projectId, actor, requestId, input, ({ state, now }) => {
        const requirement = state.requirements.get(designKey) ?? missing('请先读取接入清单中的设计需求');
        if (requirement.planVersion !== expectedVersion) conflict('需求已更新，请重新读取接入清单');
        const id = `BRP-${randomUUID()}`;
        const reply = { id, author: authorIdentity(actor), body, at: now, planVersion: expectedVersion };
        return { result: { type, id, designKey, planId: requirement.planId, version: expectedVersion },
          changes: { brief: { designKey, value: { ...requirement, replies: [...(requirement.replies ?? []), reply] } } } };
      }, writeFeedback);
    }
    if (isDesignControlType(type)) return this.control(type, input, projectId, actor);
    const turnAction = type === 'turn.start' || type === 'turn.finish' || type === 'turn.assign';
    if (!turnAction && type !== 'feedback.create' && type !== 'feedback.reply' && type !== 'feedback.resolve' && type !== 'feedback.attach' && type !== 'feedback.stage') {
      return invalidDesign('请选择提交反馈、回复、附图或确认处理');
    }
    const requestId = designId(input.requestId, '请求编号');
    const designIdValue = designId(input.designId, '稿件编号');
    const common = ['type', 'requestId', 'designId'];
    if (turnAction) { requireProjectRead(actor); writeFeedback(actor); await this.feedbackState(projectId); }
    const receipt = await this.mutate(projectId, actor, requestId, input, async context => {
      const { state, now } = context;
      const entry = state.designs.get(designIdValue) ?? missing('该稿件不存在');
      if (type === 'feedback.create') {
        designRecord(input, '提交设计反馈', [...common, 'version', 'category', 'title', 'body', 'screenId', 'filePath', 'evidence', 'handlerId', 'confirmerId']);
        const version = versionOf(entry, input.version);
        const category = designFeedbackCategories.find(kind => kind === input.category) ?? invalidDesign('请选择有效的反馈分类');
        const screenId = input.screenId === undefined ? undefined : designId(input.screenId, '反馈画面');
        if (screenId && !version.screens.some(screen => screen.id === screenId)) invalidDesign('所选版本没有这个画面');
        const filePath = input.filePath === undefined ? undefined : designSourcePath(input.filePath);
        if (filePath && !version.delivery?.files.some(file => file.path === filePath)) invalidDesign('所选版本没有这个交付文件');
        if (input.evidence !== undefined && (!Array.isArray(input.evidence) || input.evidence.length > 8)) invalidDesign('证据最多八条');
        const evidence = (input.evidence as unknown[] | undefined)?.map(row => planningText(row, '反馈证据', 1_000)) ?? [];
        const handlerId = input.handlerId === undefined ? undefined : designId(input.handlerId, '交接方');
        const candidates = handlerId ? (await this.feedbackAssignees(projectId, actor)).items : [];
        const handler = handlerId ? candidates.find(person => person.id === handlerId)
          ?? invalidDesign('请选择当前项目中可接手的交接方') : undefined;
        const delegated = handler && actor.kind === 'agent';
        if (!delegated && input.confirmerId !== undefined) invalidDesign('只有智能体发起的交接反馈需要另指定确认人');
        const confirmer = delegated ? candidates.find(person => person.id === input.confirmerId && person.kind === 'person' && person.id !== handlerId)
          ?? invalidDesign('请指定当前项目中与交接方不同的真人确认人') : undefined;
        const body = planningText(input.body, '反馈正文', 4_000);
        if (handler && !completeFeedback(feedbackParts(body))) invalidDesign('请分别写明「诉求」和「怎么算解决」');
        const initializeTurn = handler && designQuestionPlanEnabled(await this.programVersion(projectId, state, version));
        const feedback: DesignFeedback = { id: `FDB-${randomUUID()}`, version: version.version, screenId, category, evidence,
          ...(filePath ? { filePath } : {}),
          ...(handler ? { handler, stage: 'raised', stageAt: now, transitions: [] } : {}),
          ...(initializeTurn ? { turn: { seat: 'handler', no: 1, round: 0, at: now } } : {}),
          ...(confirmer ? { confirmer } : {}),
          title: planningText(input.title, '反馈标题', 180), body,
          author: authorIdentity(actor), createdAt: now, status: 'open', replies: [], decisions: [] };
        return { result: { type, designId: entry.id, id: feedback.id, version: version.version },
          changes: { design: { id: entry.id, feedback } } };
      }
      const feedbackId = designId(input.feedbackId, '反馈编号');
      const thread = entry.feedback?.find(item => item.id === feedbackId) ?? missing('该反馈不存在');
      if (actor.feedbackTask && thread.version !== actor.feedbackTask.version) {
        return rejectPlanning(403, 'feedback_task_scope', '这条反馈不属于获批版本。');
      }
      if (turnAction) {
        if (type === 'turn.finish') requireDesignControl(state.controls.get(entry.id), controlActor(actor));
        const feedback = await this.advanceFeedbackTurn(type, input, context, entry, thread);
        return { result: { type, designId: entry.id, id: feedbackId, version: thread.version }, changes: { design: { id: entry.id, feedback } } };
      }
      if (type === 'feedback.stage') {
        designRecord(input, '推进反馈交接', [...common, 'feedbackId', 'expectedStage', 'action', 'body', 'proof']);
        const feedback = this.transitionFeedback(entry, thread, input, actor, now);
        return { result: { type, designId: entry.id, id: feedbackId, version: thread.version },
          changes: { design: { id: entry.id, feedback } } };
      }
      if (type === 'feedback.attach') {
        designRecord(input, '添加反馈附件', [...common, 'feedbackId', 'title', 'image', 'version', 'screenId', 'slot']);
        const attachments = thread.attachments ?? [];
        const title = planningText(input.title, '附件说明', 180);
        const version = versionOf(entry, input.version ?? thread.version);
        const screenId = input.screenId === undefined
          ? version.version === thread.version ? thread.screenId : undefined
          : designId(input.screenId, '证据画面');
        const screen = version.screens.find(row => row.id === screenId);
        if (screenId && !screen) invalidDesign('所选版本没有这个画面');
        const slot = input.slot === undefined ? undefined : designSlots.find(value => value === input.slot) ?? invalidDesign('不支持的证据视口和主题');
        if (slot && (!screen || !screen.themes.some(theme => slot === `${screen.viewport}-${theme}`))) invalidDesign('证据视口和主题不适用于所选画面');
        const asset = image(input.image);
        const content = Buffer.from(asset.base64!, 'base64');
        const sha256 = designDigest(content);
        const existing = attachments.find(row => row.sha256 === sha256 && row.title === title && (row.version ?? thread.version) === version.version
          && (row.screenId ?? ((row.version ?? thread.version) === thread.version ? thread.screenId : undefined)) === screenId && row.slot === slot);
        const result = { type, designId: entry.id, id: feedbackId, version: version.version, artifactId: existing?.id ?? asset.id };
        if (existing) return { result, changes: {} };
        if (attachments.length >= 32) conflict('此反馈已有 32 张证据图');
        return { result, changes: { assets: [asset], design: { id: entry.id, feedback: { ...thread, attachments: [...attachments,
          { id: asset.id, title, size: content.length, sha256, author: authorIdentity(actor), at: now, version: version.version, screenId, slot }] } } } };
      }
      const body = planningText(input.body, '处理说明', 4_000);
      const feedback = { ...thread };
      if (type === 'feedback.reply') {
        designRecord(input, '回复设计反馈', [...common, 'feedbackId', 'body', 'revision', 'supplement', 'message']);
        if (input.supplement !== undefined) {
          if (input.supplement !== true || input.revision !== undefined || input.message !== undefined) invalidDesign('补写诉求时请保留反馈原版本');
          if (actor.kind !== 'human' || !actor.feedbackSupplement) authored(actor, thread.author);
          if (completeFeedback(feedbackParts(thread.body))) conflict('原反馈已经写明诉求和完成标准');
          if (!completeFeedback(feedbackParts(body))) invalidDesign('请分别写明「诉求」和「怎么算解决」');
          feedback.replies = [...thread.replies, { body, supplement: true, author: authorIdentity(actor), at: now }];
        } else {
          if (thread.status === 'closed') conflict('请由反馈者或项目管理者重开后再回复');
          const revision = input.revision === undefined ? undefined : versionOf(entry, input.revision);
          if (revision) {
            if (revision.version < thread.version) invalidDesign('回复引用的版本不能早于反馈版本');
          }
          if (thread.stage && input.message === undefined) invalidDesign('请为此交接反馈填写回复类型和一句话');
          const message = input.message === undefined ? undefined : this.feedbackMessage(entry, actor, input.message,
            revision ?? versionOf(entry, thread.version), body, thread);
          if (message?.kind === 'confirm' && thread.stage && actor.id !== (thread.confirmer?.id ?? thread.author.id)) {
            forbidden('请由反馈提出方或指定确认人确认约定');
          }
          feedback.replies = [...thread.replies, { body, revision: revision?.version, author: authorIdentity(actor), at: now,
            ...(message ? { message } : {}) }];
          if (message?.kind !== 'coedit' && !thread.stage && actor.id !== thread.author.id) feedback.status = 'responded';
        }
      } else {
        designRecord(input, '确认设计反馈', [...common, 'feedbackId', 'body', 'decision']);
        if (thread.stage) conflict('请选择反馈交接条中的当前操作');
        authored(actor, thread.author);
        const decision = input.decision;
        if (decision !== 'close' && decision !== 'reopen') return invalidDesign('请选择确认关闭或重新打开');
        if ((decision === 'close') === (thread.status === 'closed')) conflict('反馈已是所选状态，请先回读当前反馈');
        feedback.status = decision === 'close' ? 'closed' : 'open';
        feedback.decisions = [...thread.decisions, { decision, body, author: authorIdentity(actor), at: now }];
      }
      return { result: { type, designId: entry.id, id: feedbackId, version: thread.version },
        changes: { design: { id: entry.id, feedback } } };
    }, writeFeedback);
    if (turnAction || type === 'feedback.create') await this.feedbackState(projectId);
    if (actor.feedbackTask) {
      const updated = (await this.load(projectId)).designs.get(designIdValue);
      const saved = updated?.feedback?.find(f => f.id === receipt.result.id && f.version === actor.feedbackTask!.version);
      actor.feedbackTask.check();
      if (!saved || !updated?.versions.some(v => v.version === saved.version && feedbackBinding(v) === actor.feedbackTask!.binding)) {
        return rejectPlanning(409, 'feedback_unconfirmed', '暂未核对到原稿反馈，请使用原请求编号继续。');
      }
      return receipt;
    }
    const notice = designControlNotice((await this.load(projectId)).controls.get(designIdValue), controlActor(actor));
    return notice ? { ...receipt, notice } : receipt;
  }

  /** 读写记录只是辅助：读不到时按「没有动静」算，不挡住稿件。 */
  private async recentActivity(projectId: string) {
    return this.deps.activity?.latest(projectId).catch(() => undefined);
  }

  private async designActivity(projectId: string, id: string): Promise<DesignActivityRow[]> {
    const rows = await this.deps.activity?.forDesign(projectId, id, 20).catch(() => undefined) ?? [];
    return rows.map(row => ({ at: row.at, by: row.actor, write: row.kind !== 'read', text: row.text, times: row.count, ok: row.ok }));
  }

  /** 五步都从数据算：实施版本、PR、验收、合并、上线。合并了不等于上线。 */
  private async shippingOf(projectId: string, entry: DesignEntry, installed?: Preview): Promise<DesignShipping> {
    const version = designImplementationTargetVersion(entry) ?? undefined;
    const byVersion = new Map<number, number>();
    for (const run of entry.runs) if (run.pullRequest) byVersion.set(run.version, run.pullRequest);
    const numbers = [...new Set([...byVersion.values(), ...(entry.pullRequest ? [entry.pullRequest] : [])])];
    const facts = numbers.length || installed ? await this.deps.shipping?.(projectId, numbers, installed).catch(() => undefined) : undefined;
    const fact = (number?: number) => number === undefined ? undefined : facts?.pullRequests.get(number);
    const merged = (number?: number) => { const row = fact(number); return row?.state === 'merged' ? row : undefined; };
    // 关联的 PR 已经随旧版合并，而这一版还没查过，那它不是这一版的 PR。
    const stale = entry.pullRequest !== undefined && [...byVersion].some(([row, number]) => row !== version && number === entry.pullRequest) && Boolean(merged(entry.pullRequest));
    const pullRequest = version === undefined ? undefined : byVersion.get(version) ?? (stale ? undefined : entry.pullRequest);
    const run = version === undefined ? undefined : entry.runs.filter(row => row.version === version).at(-1);
    const merge = merged(pullRequest), mergedAt = merge?.mergedAt;
    if (version !== undefined && pullRequest !== undefined) byVersion.set(version, pullRequest);
    const landed = [...byVersion].map(([row, number]) => ({ version: row, fact: merged(number) }));
    const onSite = landed.filter(row => row.fact?.included && row.version <= (version ?? 0)
      && (!merge?.deployments || merge.deployments.every(target => row.fact?.deployments?.some(app => app.app === target.app))))
      .sort((a, b) => b.version - a.version)[0];
    const current = onSite?.version;
    const done = merge?.included === true;
    // A CDS acceptance run does not prove that any other application was deployed.
    const known = done || merge?.included !== undefined
      || (version === undefined || fact(pullRequest)?.state === 'open') && Boolean(installed && facts);
    const at = onSite?.fact?.deployedAt ?? (!merge?.deployments ? facts?.installedAt : undefined);
    return { ...(version === undefined ? {} : { version }), ...(pullRequest === undefined ? {} : { pullRequest }),
      acceptance: !run ? 'none' : run.verdict === 'passed' || run.signed ? 'passed' : 'failed',
      mergeState: mergedAt || done ? 'merged' : pullRequest === undefined || fact(pullRequest)?.state === 'open' ? 'open' : 'unknown',
      ...(mergedAt ? { merged: { at: mergedAt } } : {}),
      ...(merge?.deployments ? { deployments: merge.deployments } : {}),
      ...(known ? { live: { done, ...(current === undefined ? {} : { version: current }), ...(at ? { at } : {}) } } : {}) };
  }

  private controlOf(state: WorkspaceState, id: string, activity: Awaited<ReturnType<AgentActivityStore['latest']>> | undefined) {
    const history = state.controls.get(id);
    const holder = history?.current?.holder.id;
    return designControlView(history, this.clockNow(), holder ? activity?.get(holder)?.activeAt : undefined);
  }

  /** 给智能体和页面查「谁在做什么、停没停」。只有名称、角色、状态、对象和时间，不含权限。 */
  async controls(projectId: string, actor: DesignActor, id?: string) {
    requireProjectRead(actor);
    const state = await this.load(projectId);
    const activity = await this.recentActivity(projectId);
    const entries = id === undefined ? [...state.designs.values()] : [state.designs.get(id) ?? missing('该稿件不存在')];
    let details: Pick<DesignEntry, 'shipping' | 'activity'> = {};
    let deployment: DesignEntry['recordDeployment'];
    if (id !== undefined) {
      const lookup = this.deploymentLookup(projectId);
      const [history, shipping, current] = await Promise.all([
        this.designActivity(projectId, id), lookup('installed').then(preview => this.shippingOf(projectId, entries[0], preview)),
        this.recordDeployment(entries[0], state.recordLinkVersions.get(id), lookup),
      ]);
      details = { activity: history, shipping };
      deployment = current;
    }
    return { projectId, actorId: actor.id,
      items: entries.filter(entry => id !== undefined || state.controls.has(entry.id)).map(entry => ({
        designId: entry.id, title: entry.versions.at(-1)!.title, version: entry.versions.at(-1)!.version,
        mine: state.controls.get(entry.id)?.current?.holder.id === actor.id, ...this.controlOf(state, entry.id, activity) })),
      ...details,
      ...(id !== undefined && { continuation: designContinuation({ ...entries[0], ...draftRelations(state, entries[0]), recordDeployment: deployment }, this.controlOf(state, id, activity), authorIdentity(actor)) }),
      agents: [...activity?.values() ?? []].map(({ last, activeAt }) => ({ actor: last.actor, activeAt,
        last: { at: last.at, kind: last.kind, text: last.text, object: last.object, ok: last.ok } }))
        .sort((a, b) => b.last.at.localeCompare(a.last.at)) };
  }

  private async control(type: DesignControlType, input: Record<string, unknown>, projectId: string, actor: DesignActor): Promise<Receipt> {
    const requestId = designId(input.requestId, '请求编号');
    const id = designId(input.designId, '稿件编号');
    const activity = await this.recentActivity(projectId);
    const advance = ({ state, now }: Context) => {
      const entry = state.designs.get(id) ?? missing('该稿件不存在');
      const history = state.controls.get(id);
      const holder = history?.current?.holder.id;
      return advanceDesignControl(type, input, { history, actor: controlActor(actor), now, feedback: entry.feedback ?? [],
        activeAt: holder ? activity?.get(holder)?.activeAt : undefined,
        members: async () => await this.deps.feedbackAssignees?.(projectId) ?? [] });
    };
    if (type === 'control.beat') {
      // 报到会反复发，只核对身份，不写进只增不减的修订记录；动静由读写记录留下。
      requireProjectRead(actor); writeFeedback(actor);
      const history = await advance({ projectId, actor, state: await this.load(projectId), now: new Date(this.clockNow()).toISOString() });
      return { projectId, reused: false, result: { type, designId: id, id: history.current!.id } };
    }
    const receipt = await this.mutate(projectId, actor, requestId, input, async context => {
      const control = await advance(context);
      const changes: NonNullable<DesignWorkspaceCommit['design']> = { id, control };
      // 交接对应一条正式反馈时，收到就是这条反馈的「开始处理」，不让同一件事点两次。
      const current = control.current;
      const entry = context.state.designs.get(id)!;
      const thread = type === 'control.accept' ? entry.feedback?.find(row => row.id === current?.feedbackId) : undefined;
      const clock = thread && feedbackTurnClock(thread, Date.parse(context.now));
      if (thread && clock?.holder?.id === actor.id && !clock.overdue && !clock.turn.start) {
        changes.feedback = await this.advanceFeedbackTurn('turn.start', { type: 'turn.start', requestId, designId: id, feedbackId: thread.id,
          turn: clock.turn.no, body: current!.accepted!.doing }, context, entry, thread);
      }
      return { result: { type, designId: id, id: current?.id ?? control.events.at(-1)!.controlId }, changes: { design: changes } };
    }, writeFeedback);
    return receipt;
  }

  async command(projectId: string, actor: DesignActor, value: unknown) {
    const input = designRecord(value, '设计命令');
    const type = planningText(input.type, '命令类型', 60);
    const requestId = designId(input.requestId, '请求编号');
    if (type === 'handoff.check') return this.requestHandoff(projectId, actor, requestId, input);
    if (type === 'acceptance.answer') return this.replayDesignQuestions(input, projectId, actor, requestId);
    if (type === 'acceptance.capture' || type === 'acceptance.recheck') {
      return this.captureProgramAcceptance(type, input, projectId, actor, requestId);
    }
    if (type === 'reference.generate') {
      designRecord(input, '生成稿件缩略图', ['type', 'requestId', 'designId', 'version']);
      if (!actor.projectCollaborator) review(actor);
      if (!this.deps.referenceCapture) rejectPlanning(503, 'design_capture_unavailable', '自动生成缩略图暂不可用，可在画廊直接打开原型。');
      const id = designId(input.designId, '稿件编号');
      if (this.referenceJobs.size >= 8 && !this.referenceJobs.has(`${projectId}/${id}/${input.version}`)) {
        rejectPlanning(503, 'design_capture_busy', '正在为其他稿件截图，请稍候沿用原请求编号重试。');
      }
      const receipt = await this.mutate(projectId, actor, requestId, input, ({ state }) => {
        const entry = state.designs.get(id) ?? missing('该稿件不存在');
        const version = versionOf(entry, input.version);
        if (entry.runs.some(run => run.version === version.version && run.signed)) conflict('已签收版本保留原有对照图');
        return { result: { type, designId: id, version: version.version }, changes: {} };
      });
      this.queueReferences(projectId, actor, id, receipt.result.version!);
      return receipt;
    }
    if (type === 'brief.share' || type === 'brief.revoke') {
      if (!actor.projectCollaborator) {
        review(actor);
        if (!actor.steward) forbidden('请由项目管理者确认将此需求交给设计');
      }
      return this.mutate(projectId, actor, requestId, input, context => this.updateRequirement(type, input, context));
    }
    if (type === 'scope.register' || type === 'scope.assign') {
      if (!actor.projectCollaborator) {
        review(actor);
        if (!actor.steward) forbidden('请由项目管理者配置设计归属');
      }
      return this.mutate(projectId, actor, requestId, input, context => this.updateScope(type, input, context));
    }
    if (type === 'share.prepare') {
      requireProjectRead(actor);
      review(actor);
    }
    if (type === 'folder.create' || type === 'folder.rename' || type === 'folder.dissolve'
      || type === 'team.create' || type === 'team.rename' || type === 'team.delete') {
      requireProjectRead(actor);
      if (actor.kind !== 'human') forbidden('仅登录成员可创建、重命名或调整文件夹与团队空间，智能体不得擅自新建文件夹');
      if (!actor.steward) write(actor);
      return this.mutate(projectId, actor, requestId, input, context => this.libraryOrganizationCommand(type, input, context), a => {
        requireProjectRead(a);
        if (!a.steward) write(a);
      });
    }
    if (type === 'design.folder.move') {
      requireProjectRead(actor);
      if (actor.kind !== 'human') forbidden('仅登录成员可拖拽或移动稿件所属文件夹');
      if (!actor.steward) write(actor);
      return this.mutate(projectId, actor, requestId, input, context => this.moveDesignFolderCommand(input, context), a => {
        requireProjectRead(a);
        if (!a.steward) write(a);
      });
    }
    if (type.startsWith('framework.')) {
      return this.withFrameworkLocks([projectId], () =>
        this.mutate(projectId, actor, requestId, input, async context => {
          if (type === 'framework.import' || type === 'framework.extract') return this.framework(type, input, context);
          if (type === 'framework.adopt') return this.adoptFramework(input, context);
          if (type === 'framework.delete') return this.deleteFramework(input, context);
          if (type === 'framework.governance.tier' || type === 'framework.governance.bind'
            || type === 'framework.proposal.create' || type === 'framework.proposal.status'
            || type === 'framework.custom.board') {
            return this.frameworkGovernanceCommand(type, input, context);
          }
          return invalidDesign('未知的框架命令');
        }),
      );
    }
    const receipt = await this.mutate(projectId, actor, requestId, input, async context => {
      const id = designId(input.designId, '稿件编号');
      const entry = context.state.designs.get(id) ?? missing('该稿件不存在');
      if (type.startsWith('comment.')) return this.comment(type, input, context, entry);
      requireDesignControl(context.state.controls.get(id), controlActor(actor));
      if (type === 'acceptance.enable' || type === 'acceptance.disable') return this.setMethod(type, input, context, entry);
      if (type === 'acceptance.question') return this.addDesignQuestion(input, context, entry);
      if (type.startsWith('acceptance.')) {
        try { return await this.acceptance(type, input, context, entry); }
        catch (error) {
          if (error instanceof AcceptanceError) return rejectPlanning(error.status, error.code, error.message);
          throw error;
        }
      }
      if (type === 'implementation.bind') return this.bindImplementation(input, context, entry);
      if (type === 'implementation.start' || type === 'implementation.switch' || type === 'implementation.cancel') {
        return this.upgrade(type, input, context, entry);
      }
      if (type === 'known.create') return this.recordKnownIssue(input, context, entry);
      if (type === 'share.prepare') return this.prepareShare(input, context, entry);
      const result = { type, designId: id };
      if (type === 'design.parent') return setDesignParent(input, context.state, entry);
      if (type === 'design.review') {
        designRecord(input, '稿件评审请求', ['type', 'requestId', 'designId', 'reviewerIds', 'requested']);
        if (input.requested !== undefined && typeof input.requested !== 'boolean') {
          return invalidDesign('稿件评审请求状态无效');
        }
        const canEndAssignedReview = input.requested === false && input.reviewerIds === undefined
          && actor.permissions.includes('approve')
          && (!entry.reviewers?.length || entry.reviewers.some(reviewer => reviewer.id === actor.id));
        if (!actor.projectCollaborator && !canEndAssignedReview) {
          authored(actor, entry.versions.at(-1)!.publisher);
        }
        const hasReviewerPatch = input.reviewerIds !== undefined;
        const reviewers = hasReviewerPatch ? await this.reviewers(projectId, input.reviewerIds) : entry.reviewers;
        const currentVersion = entry.versions.at(-1)!.version;
        const reviewRequested = input.requested === false
          ? false
          : input.requested === true
            ? entry.frozen !== currentVersion
            : entry.frozen !== currentVersion && (reviewers?.length ?? 0) > 0;
        return {
          result: { ...result, version: currentVersion },
          changes: {
            design: {
              id,
              ...(hasReviewerPatch ? { reviewers: reviewers ?? [] } : {}),
              reviewRequested,
              ...(reviewRequested ? { notifyReviewersAt: context.now } : {}),
            },
          },
        };
      }
      if (type === 'design.freeze') {
        designRecord(input, '定稿请求', ['type', 'requestId', 'designId', 'version', 'reason', 'expectedBaseline']);
        await this.reviewBaseline(context, entry);
        expectBaseline(entry, input.expectedBaseline, canManageImplementation(actor));
        const version = versionOf(entry, input.version).version;
        const reason = optionalText(input.reason, '基线变更理由', 1000);
        if (entry.upgrade?.status === 'active' && entry.upgrade.targetVersion !== version) {
          conflict(`正在实施 V${entry.upgrade.targetVersion}。请使用「改为实施 V${version}」切换版本。`);
        }
        if (entry.frozen === version) return { result: { ...result, version }, changes: {} };
        if (entry.versions.at(-1)!.version !== version && !reason) conflict('选择历史版本作为基线时，请说明回退或固定版本的理由');
        this.requireHandoff(projectId, entry, version);
        return { result: { ...result, version }, changes: { design: { id, frozen: version,
          freeze: { version, at: context.now, by: actor.label, ...(reason ? { reason } : {}) }, reviewRequested: false } } };
      }
      if (type === 'design.unfreeze') {
        designRecord(input, '撤销定稿请求', ['type', 'requestId', 'designId', 'version']);
        if (!canManageImplementation(actor)) {
          review(actor);
          if (!actor.steward && entry.reviewers?.length && (!entry.reviewers.some(reviewer => reviewer.id === actor.id)
            || !await this.deps.reviewer?.(projectId, actor.id))) forbidden('请由此稿件的指定评审人或系统管理员撤销定稿');
        }
        const version = versionOf(entry, input.version).version;
        if (entry.frozen !== version) conflict('当前定稿已变化，请刷新稿件后再操作');
        if (entry.upgrade?.status === 'active') conflict('升级目标已锁定，请先完成签收或取消本次升级');
        return { result: { ...result, version }, changes: { design: { id,
          unfreeze: { version, at: context.now, by: actor.label }, reviewRequested: Boolean(entry.reviewers?.length) } } };
      }
      if (type === 'design.link') {
        designRecord(input, '关联 PR 请求', ['type', 'requestId', 'designId', 'pullRequest']);
        review(actor);
        const pullRequest = number(input.pullRequest, '拉取请求');
        if (!(await this.deps.resolvePreview?.(projectId, pullRequest))) conflict('当前项目的该拉取请求没有可验证的预览');
        return { result, changes: { design: { id, pullRequest } } };
      }
      return invalidDesign('不支持的设计命令');
    });
    if (type === 'acceptance.start' && !receipt.reused && receipt.result.runId) {
      const entry = (await this.load(projectId)).designs.get(receipt.result.designId!);
      const run = entry?.runs.find(row => row.id === receipt.result.runId);
      const task = run?.taskId && this.deps.acceptanceTasks?.getTask(run.taskId);
      if (task && task.carryFrom) {
        const replayId = 'retake-' + designDigest(stableJson([projectId, run!.id])).slice(0, 40);
        void this.replayDesignQuestions({ type: 'acceptance.answer', requestId: replayId, designId: entry!.id,
          runId: run!.id, items: task.carryFrom.items }, projectId, actor, replayId, true).catch(() => { /* typed run remains available for replay */ });
      }
    }
    return receipt;
  }

  private async reviewBaseline({ actor, projectId }: Context, entry: DesignEntry) {
    if (canManageImplementation(actor)) return;
    review(actor);
    if (entry.reviewers?.length && (!entry.reviewers.some(reviewer => reviewer.id === actor.id)
      || !await this.deps.reviewer?.(projectId, actor.id))) forbidden('请由此稿件的指定评审人定稿');
  }

  private async upgrade(type: 'implementation.start' | 'implementation.switch' | 'implementation.cancel', input: Record<string, unknown>, context: Context, entry: DesignEntry): Promise<Update> {
    const { actor, now } = context;
    const id = entry.id;
    if (type === 'implementation.cancel') {
      designRecord(input, '取消实施升级', ['type', 'requestId', 'designId', 'upgradeId', 'reason']);
      if (actor.steward) review(actor);
      else await this.reviewBaseline(context, entry);
      const reason = planningText(input.reason, '取消升级理由', 1000);
      const active = entry.upgrade;
      if (active?.status !== 'active' || active.id !== input.upgradeId) return conflict('当前没有这条锁定的升级');
      return { result: { type, designId: id, version: active.targetVersion, upgradeId: active.id }, changes: {
        design: { id, upgrade: { ...active, status: 'cancelled', completedAt: now, reason } },
      } };
    }

    const switching = type === 'implementation.switch';
    designRecord(input, switching ? '切换实施版本' : '开始实施升级', ['type', 'requestId', 'designId', 'version',
      ...(switching ? ['expectedUpgradeId', 'reason'] : ['expectedBaseline'])]);
    await this.reviewBaseline(context, entry);
    const active = entry.upgrade?.status === 'active' ? entry.upgrade : undefined;
    const latest = entry.versions.at(-1)!.version;
    let version: number;
    let replaces: DesignUpgrade['replaces'];
    let reason: string | undefined;
    if (switching) {
      version = versionOf(entry, number(input.version, '要实施的版本')).version;
      const expected = designId(input.expectedUpgradeId, '原实施轮次');
      reason = optionalText(input.reason, '切换实施版本的理由', 1000);
      if (!active) return conflict('当前没有进行中的实施。请刷新后从所选版本开始实施。');
      if (active.targetVersion === version && (active.id === expected || active.replaces?.id === expected)) {
        return { result: { type, designId: id, version, upgradeId: active.id }, changes: {} };
      }
      if (active.id !== expected) return conflict('实施轮次已经变化。请刷新稿件并核对当前实施版本。');
      if (version !== latest && !reason) conflict('改为实施历史版本时，请填写理由');
      replaces = { id: active.id, targetVersion: active.targetVersion };
      reason ??= `实施版本从 V${active.targetVersion} 改为 V${version}`;
    } else {
      expectBaseline(entry, input.expectedBaseline, canManageImplementation(actor));
      version = input.version === undefined ? active?.targetVersion ?? latest : versionOf(entry, input.version).version;
      if (active) {
        if (version !== active.targetVersion) conflict(`正在实施 V${active.targetVersion}。请使用「改为实施 V${version}」切换版本。`);
        return { result: { type, designId: id, version, upgradeId: active.id }, changes: {} };
      }
      if (version !== latest && version !== entry.frozen) conflict('锁定历史目标前，请先说明理由并设为实施基线');
    }
    this.requireHandoff(context.projectId, entry, version);
    const upgrade = { ...newUpgrade(entry, version, context), ...(replaces ? { replaces } : {}) };
    return { result: { type, designId: id, version, upgradeId: upgrade.id }, changes: {
      design: { id, upgrade, ...(entry.frozen === version ? {} : {
        frozen: version, freeze: { version, at: now, by: actor.label, ...(reason ? { reason } : {}) }, reviewRequested: false,
      }) },
    } };
  }

  private bindImplementation(input: Record<string, unknown>, { actor, now }: Context, entry: DesignEntry): Update {
    const shared = canManageImplementation(actor);
    if (!shared) review(actor);
    designRecord(input, '实现画面定位', ['type', 'requestId', 'designId', 'version', 'screens']);
    const version = implementationVersion(entry, versionOf(entry, input.version));
    if (shared && designImplementationTargetVersion(entry) !== version.version) conflict('请绑定当前实施目标版本的画面');
    const runs = entry.runs.filter(run => run.version === version.version);
    const latest = runs.at(-1);
    if (latest && (!(designVisualRequired(version, latest) || designMethodPlanEnabled(version)) || runs.some(run => run.signed))) {
      conflict('已有验收记录，请在新版本更新画面定位');
    }
    if (!Array.isArray(input.screens) || !input.screens.length || input.screens.length > version.screens.length) {
      return invalidDesign('请选择这一版的画面并填写实际页面地址');
    }
    const seen = new Set<string>();
    const screens = input.screens.map(value => {
      const row = designRecord(value, '实现画面', ['screenId', 'path', 'readySelector']);
      const screenId = designId(row.screenId, '画面编号');
      if (seen.has(screenId)) invalidDesign('同一次操作不能重复指定画面');
      const screen = version.screens.find(screen => screen.id === screenId) ?? missing('该版本没有此画面');
      if (runs.length && screen.impl) conflict('已有验收记录，只能补充尚未绑定的画面');
      if (designVisualSlots(screen).some(slot => latest?.programEvidence?.[designVisualKey(screenId, slot)])) {
        conflict('此画面已经取证，请创建新的验收运行后再补绑定');
      }
      seen.add(screenId);
      return { screenId, path: localDesignPath(row.path), readySelector: planningText(row.readySelector, '画面就绪选择器', 300), by: actor.label, at: now };
    });
    return { result: { type: 'implementation.bind', designId: entry.id, version: version.version },
      changes: { design: { id: entry.id, implementation: { version: version.version, screens } } } };
  }

  private updateScope(type: 'scope.register' | 'scope.assign', input: Record<string, unknown>, { state }: Context): Update {
    if (type === 'scope.assign') {
      designRecord(input, '稿件归属', ['type', 'requestId', 'designId', 'systemId', 'moduleId', 'related']);
      const id = designId(input.designId, '稿件编号');
      const entry = state.designs.get(id) ?? missing('该稿件不存在');
      const scope = parseDesignScope({ systemId: input.systemId, moduleId: input.moduleId, related: input.related });
      validateScope(state, scope);
      const shared = entry.designKey && state.requirements.get(entry.designKey)?.scope;
      if (shared && (scope.systemId !== shared.systemId || scope.moduleId !== shared.moduleId)) {
        conflict('同一接入标识的稿件与已交接需求须归到同一模块');
      }
      return { result: { type, designId: id }, changes: { design: { id, scope } } };
    }
    designRecord(input, '登记设计归属', ['type', 'requestId', 'systemId', 'systemName', 'moduleId', 'moduleName', 'framework', 'note']);
    const id = designScopeId(input.systemId, '系统编号');
    const prior = state.systems.get(id);
    const name = input.systemName === undefined && prior ? prior.name : planningText(input.systemName, '系统名称', 80);
    const framework = input.framework == null ? undefined : designId(input.framework, '框架编号');
    if (framework && adoptedFrameworkVersion(state.frameworks.get(framework)) === undefined) {
      invalidDesign('默认框架须在当前项目有可采用版本');
    }
    const modules = [...(prior?.modules ?? [])];
    const system: DesignSystem = { id, name, modules, ...(prior?.framework ? { framework: prior.framework } : {}) };
    if (input.moduleId === undefined) {
      if (input.moduleName !== undefined || input.note !== undefined) invalidDesign('请提供模块编号');
      if (input.framework !== undefined) system.framework = framework;
    } else {
      const moduleId = designScopeId(input.moduleId, '模块编号');
      const former = modules.find(row => row.id === moduleId);
      const moduleName = input.moduleName === undefined && former ? former.name : planningText(input.moduleName, '模块名称', 80);
      const note = input.note === null ? undefined : optionalText(input.note, '模块适用说明', 1000) ?? former?.note;
      replace(modules, { id: moduleId, name: moduleName,
        framework: input.framework === undefined ? former?.framework : framework, ...(note ? { note } : {}) });
    }
    return { result: { type, id }, changes: { system } };
  }

  private async updateRequirement(type: 'brief.share' | 'brief.revoke', input: Record<string, unknown>,
    { projectId, actor, state, now }: Context): Promise<Update> {
    designRecord(input, '设计需求交接', ['type', 'requestId', 'planId', 'designKey', 'expectedVersion',
      ...(type === 'brief.share' ? ['systemId', 'moduleId'] : [])]);
    const designKey = designIntakeKey(input.designKey);
    const planId = designId(input.planId, '计划编号');
    const expectedVersion = number(input.expectedVersion, '计划版本');
    const prior = state.requirements.get(designKey);
    const result = { type, designKey, planId, version: expectedVersion };
    if (type === 'brief.revoke') {
      if (!prior || prior.planId !== planId) return missing('未找到这条已交给设计的需求');
      if (prior.planVersion !== expectedVersion) return conflict('共享需求的版本已更新，请刷新后再操作');
      return { result, changes: { brief: { designKey, value: null } } };
    }
    if (prior && prior.planId !== planId) return conflict('此设计接入标识已关联另一条需求，请先核对原交接记录');
    if ([...state.requirements.values()].some(row => row.planId === planId && row.designKey !== designKey)) {
      return conflict('此计划已经交给设计，请沿用已有的接入标识');
    }
    const approved = await this.deps.approvedPlanFor?.(projectId, planId);
    if (!approved) return missing('此项目没有已确认并附原文的计划');
    if (approved.planVersion !== expectedVersion) return conflict('计划已更新，请刷新计划并核对要共享的版本');
    const draftScope = [...state.designs.values()].find(row => row.designKey === designKey)?.scope;
    const selected = input.systemId === undefined && input.moduleId === undefined ? undefined
      : parseDesignScope({ systemId: input.systemId, moduleId: input.moduleId });
    const scope = selected ?? prior?.scope ?? draftScope;
    if (scope) validateScope(state, scope);
    if (draftScope && scope && (scope.systemId !== draftScope.systemId || scope.moduleId !== draftScope.moduleId)) {
      conflict('同一接入标识的稿件与已交接需求须归到同一模块');
    }
    if (prior?.planVersion === expectedVersion && !selected) return { result, changes: {} };
    return { result, changes: { brief: { designKey, value: { ...prior, ...approved, designKey, planId,
      sharedAt: prior?.planVersion === expectedVersion ? prior.sharedAt : now, owner: prior?.owner ?? identity(actor),
      ...(scope ? { scope } : {}) } } } };
  }

  private prepareShare(input: Record<string, unknown>, { actor, now }: Context, entry: DesignEntry): Update {
    designRecord(input, '准备分享', ['type', 'requestId', 'designId', 'version', 'sourceCommit', 'packageSha256', 'audience', 'expiresInHours']);
    const version = versionOf(entry, input.version);
    if (entry.frozen !== version.version && !entry.freezes?.some(row => row.version === version.version)) {
      conflict('请先定稿要分享的版本');
    }
    if (version.sourceVerification !== 'git' || version.sourceCommit !== designCommit(input.sourceCommit)
      || version.sha256 !== input.packageSha256) conflict('请使用 Git 已核实的稿件提交与内容摘要');
    const audience = input.audience;
    if (audience !== 'public' && audience !== 'password') return invalidDesign('请选择分享受众');
    const expiresInHours = number(input.expiresInHours, '分享有效小时数', 365 * 24);
    const prepared: DesignSharePreparation = {
      id: `SHARE-${randomUUID()}`, version: version.version, sourceCommit: version.sourceCommit, packageSha256: version.sha256,
      audience, expiresInHours, state: 'awaiting_human_confirmation', preparedAt: now, preparedBy: identity(actor),
    };
    return { result: { type: 'share.prepare', designId: entry.id, id: prepared.id, version: prepared.version,
      sourceCommit: prepared.sourceCommit, state: prepared.state },
      changes: { design: { id: entry.id, sharePreparation: prepared } } };
  }

  async shareHandoff(projectId: string, actor: DesignActor, preparationId: string, body: unknown,
    config: DesignShareHandoffConfig | undefined) {
    requireProjectRead(actor);
    review(actor);
    const input = designRecord(body, '分享交接', ['designId']);
    const id = designId(input.designId, '稿件编号');
    const state = await this.load(projectId);
    const design = state.designs.get(id) ?? missing('该稿件不存在');
    const preparation = design.sharePreparations?.find(row => row.id === preparationId) ?? missing('没有这条分享准备记录');
    const version = versionOf(design, preparation.version);
    if (design.reviewers?.length && !design.reviewers.some(reviewer => reviewer.id === actor.id)) forbidden('请由稿件的指定评审人交接');
    if (version.sourceVerification !== 'git' || version.sourceCommit !== preparation.sourceCommit || version.sha256 !== preparation.packageSha256
      || (design.frozen !== version.version && !design.freezes?.some(row => row.version === version.version))) {
      conflict('要分享的版本已不符合原定稿记录');
    }
    if (!config) return rejectPlanning(503, 'design_share_unavailable', '当前实例尚未接入 MAP 真人确认');
    const binding = config.resolve(projectId, id, version.version, actor.id) ?? forbidden('该版本与当前评审人暂无 MAP 对应授权');
    const prototype = await this.artifact(projectId, actor, version.prototypeId);
    return issueDesignShareHandoff(config, binding, projectId, id, preparation, designDigest(prototype.bytes));
  }

  async promoteBoardFrameBrief(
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
  ): Promise<Receipt> {
    const requestId = designId(input.requestId, '请求编号');
    const designKey = designIntakeKey(input.designKey);
    const boardId = designId(input.boardId, '画板编号');
    const frameCode = planningText(input.frameCode, '画框代号', 32);
    const title = planningText(input.title, '设计需求标题', 180);
    const requirements = planningText(input.requirements, '设计需求说明', 8_000);
    return this.mutate(projectId, actor, requestId, { op: 'board.promoteBrief', ...input }, ({ state, now }) => {
      const prior = state.requirements.get(designKey);
      const nextVersion = (prior?.planVersion ?? 0) + 1;
      let validScope: DesignScope | undefined = input.scope ?? prior?.scope;
      if (validScope && state.systems.size > 0) {
        const sys = state.systems.get(validScope.systemId);
        if (!sys || !sys.modules.some(m => m.id === validScope!.moduleId)) {
          validScope = undefined;
        }
      }
      const value: DesignRequirement = {
        designKey,
        planId: boardId,
        planVersion: nextVersion,
        proposalId: `BPR-${boardId}-${frameCode.replace(/[^A-Za-z0-9_-]/g, '') || 'WIN'}`,
        title,
        requirements,
        sharedAt: now,
        owner: prior?.owner ?? identity(actor),
        ...(prior?.assignee ? { assignee: prior.assignee } : {}),
        ...(prior?.replies ? { replies: prior.replies } : {}),
        ...(validScope ? { scope: validScope } : {}),
        ...(input.sourceAnchor ? { sourceAnchor: input.sourceAnchor } : prior?.sourceAnchor ? { sourceAnchor: prior.sourceAnchor } : {}),
      };
      return {
        result: {
          type: 'brief.promote_from_board',
          designKey,
          planId: boardId,
          version: nextVersion,
        },
        changes: { brief: { designKey, value } },
      };
    });
  }

  private comment(type: string, input: Record<string, unknown>, { actor, now }: Context, entry: DesignEntry): Update {
    let comment: DesignComment;
    if (type === 'comment.create') {
      designRecord(input, '评论请求', ['type', 'requestId', 'designId', 'version', 'screenId', 'body', 'x', 'y']);
      review(actor);
      const version = versionOf(entry, input.version);
      const screenId = designId(input.screenId, '画面编号');
      if (!version.screens.some(screen => screen.id === screenId)) missing('该版本没有此画面');
      comment = { id: `C-${randomUUID()}`, version: version.version, screenId, body: planningText(input.body, '评论正文', 4000),
        x: ratio(input.x), y: ratio(input.y), createdAt: now, author: authorIdentity(actor), closed: false, replies: [], reviews: [] };
    } else {
      const id = designId(input.commentId, '评论编号');
      const original = entry.comments.find(row => row.id === id) ?? missing('该评论不存在');
      if (original.closed) conflict('该评论已经关闭');
      comment = structuredClone(original);
      if (type === 'comment.reply') {
        designRecord(input, '回复请求', ['type', 'requestId', 'designId', 'commentId', 'body', 'message']);
        if (comment.replies.length >= 100) conflict('这条评论已有 100 条回复');
        const body = planningText(input.body, '回复正文', 4000);
        const message = input.message === undefined ? undefined : this.feedbackMessage(entry, actor, input.message, versionOf(entry, comment.version), body);
        if (message?.kind === 'confirm') authored(actor, comment.author);
        comment.replies.push({ body, author: authorIdentity(actor), createdAt: now, ...(message ? { message } : {}) });
      } else if (type === 'comment.review') {
        designRecord(input, '核对评论请求', ['type', 'requestId', 'designId', 'commentId', 'version', 'decision', 'body']);
        review(actor);
        authored(actor, comment.author);
        const version = versionOf(entry, input.version);
        const declaration = entry.versions.slice().reverse().find(row => Object.hasOwn(row.resolves ?? {}, id));
        if (!declaration || declaration.version !== version.version || comment.reviews.some(row => row.version === version.version)) {
          conflict('请核对最新声明处理此评论的版本');
        }
        const decision = input.decision;
        if (decision !== 'resolved' && decision !== 'rejected') return invalidDesign('请选择关闭或退回评论');
        const body = optionalText(input.body, '核对说明', 2000) ?? '';
        if (decision === 'rejected' && !body) invalidDesign('退回时请写明仍需修改的地方');
        comment.reviews.push({ version: version.version, decision, body, at: now, by: actor.id, author: authorIdentity(actor) });
        comment.closed = decision === 'resolved';
      } else return invalidDesign('不支持的评论命令');
    }
    return { result: { type, designId: entry.id, id: comment.id }, changes: { design: { id: entry.id, comment } } };
  }

  private async requireCurrentRun(context: Context, entry: DesignEntry, run: DesignRun, commit: unknown) {
    if (context.actor.gitPublishOnly) forbidden('请使用具备验收写权限的项目凭据');
    if (designCommit(commit) !== run.commit) conflict('证据提交与验收运行不符');
    await this.requireCurrentPreview(context.projectId, entry, run);
  }

  private async requireCurrentPreview(projectId: string, entry: DesignEntry, run: DesignRun) {
    requireRunTarget(entry, run);
    const current = await this.resolveRunPreview(projectId, run, run.commit);
    /* 找不到这一轮提交对应的预览：多半是主站换了提交，也可能是一时没读到。两种都说清楚 */
    if (!current) return conflict('预览已经变化，请对新提交重跑；主站没换提交的，稍后再点一次');
    if (current.commit !== run.commit || current.url !== run.previewUrl) conflict('预览已经变化，请对新提交重跑');
  }

  private async programVersion(projectId: string, state: WorkspaceState, version: DesignVersion): Promise<DesignVersion> {
    const presentation = await this.readPresentation(projectId, state, version);
    return { ...version, ...presentation };
  }

  private captureScene(version: DesignVersion, run: DesignRun, screen: DesignScreen, slot: DesignSlot) {
    const path = screen.impl ?? designDemoImplementationPath(screen) ?? conflict('请补绑定该画面再取证');
    const preview = run.target !== 'installed' && run.pullRequest !== undefined
      ? { pullRequest: run.pullRequest, url: run.previewUrl } : undefined;
    const rules = version.acceptance.filter(rule => rule.slots.includes(slot)
      && (rule.screenId === screen.id || !rule.screenId && designAcceptanceTarget(version, rule, slot)?.id === screen.id));
    return { path, preview, rules, binding: stableJson([screen, path, rules, ...(preview ? [preview] : [])]) };
  }

  private smokeItem(run: DesignRun, screen: DesignScreen, slot: DesignSlot, environment: DesignSmokeEnvironment, items?: readonly string[]) {
    const task = run.taskId ? this.deps.acceptanceTasks?.getTask(run.taskId) : undefined;
    return task?.cases.find(item => item.wayId === 'smoke' && !item.programCase
      && item.screenId === screen.id && item.assertions[1]?.standard?.max !== undefined && (item.slot ?? designVisualSlots(screen)[0]) === slot
      && (!item.smokeEnvironment || item.smokeEnvironment === environment)
      && (!items || items.includes(item.caseId)) && (!task.results[item.caseId] || task.results[item.caseId].status === 'not-run'));
  }

  private async captureRequest(projectId: string, actor: DesignActor, entry: DesignEntry, run: DesignRun, version: DesignVersion,
    screen: DesignScreen, slot: DesignSlot, { path, preview, rules }: ReturnType<DesignWorkspaceService['captureScene']>, measureSmoke: boolean) {
    const alternatives = run.taskId ? await this.comparisonReferences(projectId, actor, entry, run, screen.id, slot) : undefined;
    const prototype = await this.artifact(projectId, actor, version.prototypeId);
    const input: ProgramCaptureInput = { prototype: prototype.bytes, screen: { ...screen, impl: path }, theme: visualSlotTheme(slot), rules, commit: run.commit,
      version, projectId, ...(preview ? { preview } : {}), ...(measureSmoke ? { measureSmoke: true } : {}),
      ...(alternatives?.length ? { comparisonImages: alternatives.map(({ source, png, fixtureDigest }) => ({ source, png, fixtureDigest })) } : {}) };
    return { input, alternatives };
  }

  /**
   * Render a group of waiting screens together. The results are still saved one by one through the ordinary capture command,
   * which checks the run, the deployed build and the screen binding again. A screen without an outcome is captured on its own.
   */
  private async prepareCaptures(projectId: string, actor: DesignActor, id: string, runId: string,
    targets: ReadonlyArray<{ screenId: string; slot: DesignSlot }>, items?: readonly string[], retakeOnly = false): Promise<Map<string, PreparedCapture>> {
    const prepared = new Map<string, PreparedCapture>();
    const capture = this.deps.captureAcceptance;
    if (!capture?.batch || !targets.length) return prepared;
    const state = await this.load(projectId);
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    const run = runOf(entry, runId);
    const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
    const requests = [];
    for (const { screenId, slot } of targets) {
      const screen = version.screens.find(value => value.id === screenId);
      const visualKey = designVisualKey(screenId, slot);
      if (!screen || run.programEvidence?.[visualKey]
        || (designExternalAppVisualBackfillAllowed(version) && run.visual?.[visualKey]?.imageId)) continue;
      const scene = this.captureScene(version, run, screen, slot);
      const item = retakeOnly ? undefined : this.smokeItem(run, screen, slot, capture.smokeEnvironment ?? 'browser', items);
      requests.push({ key: designVisualKey(screenId, slot), binding: scene.binding,
        ...await this.captureRequest(projectId, actor, entry, run, version, screen, slot, scene, Boolean(item)) });
    }
    const outcomes = await capture.batch(requests.map(request => request.input));
    for (const [index, { key, binding, alternatives }] of requests.entries()) {
      const outcome = outcomes[index];
      if (outcome) prepared.set(key, { binding, alternatives, outcome });
    }
    return prepared;
  }

  private async captureProgramAcceptance(type: 'acceptance.capture' | 'acceptance.recheck', input: Record<string, unknown>,
    projectId: string, actor: DesignActor, requestId: string, items?: readonly string[], retakeOnly = false, prepared?: PreparedCapture): Promise<Receipt> {
    designRecord(input, '程序取证请求', ['type', 'requestId', 'designId', 'runId', 'screenId', 'slot']);
    requireProjectRead(actor);
    const id = designId(input.designId, '稿件编号');
    const screenId = designId(input.screenId, '画面编号');
    const slot = designSlots.find(value => value === input.slot) ?? invalidDesign('请选择画面的视口和主题');
    const recheck = type === 'acceptance.recheck';
    const capture = this.deps.captureAcceptance;
    const smokeEnvironment = capture?.smokeEnvironment ?? 'browser';
    let pendingSmoke: { run: DesignRun; item: AcceptanceCase; versionHash: string } | undefined;
    // Limit Chromium work across projects while storage CAS and idempotent request receipts remain authoritative.
    const key = JSON.stringify([projectId, id, input.runId, screenId, slot]);
    if (this.acceptanceJobs.size >= 2 || this.acceptanceJobs.has(key)) {
      return rejectPlanning(503, 'design_capture_busy', '有截图正在生成，请稍候沿用原请求编号重试。');
    }
    this.acceptanceJobs.add(key);
    let result: ReturnType<DesignAcceptanceCapture> | undefined;
    let retake: (() => ReturnType<DesignAcceptanceCapture>) | undefined;
    let binding: string | undefined;
    let alternatives: Awaited<ReturnType<DesignWorkspaceService['comparisonReferences']>> | undefined;
    try {
      const receipt = await this.mutate(projectId, actor, requestId, input, async ({ state, now }) => {
        const entry = state.designs.get(id) ?? missing('该稿件不存在');
        const run = structuredClone(runOf(entry, input.runId));
        const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
        if ((!designProgramEvidenceRequired(version) && !run.taskId) || run.signed) conflict('请选择要求程序取证的未签收运行');
        if (designDatasetRequired(version) && !version.demoData) conflict('稿件演示数据摘要尚未校验，请设计方核对本版私有归档');
        if (recheck) {
          if (!actor.projectCollaborator && version.publisher.id !== actor.id && !(actor.kind === 'human' && actor.permissions.includes('approve')
            && entry.reviewers?.some(reviewer => reviewer.id === actor.id))) forbidden('请由稿件作者或受邀评审人独立复验');
        } else if (actor.gitPublishOnly) forbidden('请使用项目实施权限运行取证');
        if (designProgramStatus(version, run).invalid) {
          conflict('本次运行的独立复验出现差异，请创建新运行');
        }
        await this.requireCurrentPreview(projectId, entry, run);
        const screen = version.screens.find(value => value.id === screenId) ?? missing('画面不在当前版本');
        if (!designVisualSlots(screen).includes(slot)) invalidDesign('视口和主题不在画面清单中');
        const rowKey = designVisualKey(screenId, slot);
        const previous = run.programEvidence?.[rowKey];
        if (recheck && !previous) conflict('实现方需先生成此画面的程序证据');
        if (recheck && (previous?.by === actor.id || run.openedBy === actor.id)) forbidden('请由不同身份独立复验');
        if (recheck && previous?.ruleObservations !== 'declared') {
          conflict('此图证使用历史判定规则。原有取证和判定已保留，请在新一轮复验。');
        }
        if (!recheck && previous) conflict('此画面已取证，保留原证据供独立复验');
        if (!recheck && designExternalAppVisualBackfillAllowed(version) && run.visual?.[rowKey]?.imageId) {
          conflict('此画面已有外部真实预览实拍，不能被内置程序取证覆盖');
        }
        if (!capture) return rejectPlanning(503, 'design_capture_unavailable', '本实例的程序取证浏览器暂不可用。请在提供取证的 CDS 构建中运行。');
        const scene = this.captureScene(version, run, screen, slot);
        const { path, rules, binding: captureBinding } = scene;
        if (!result) {
          const item = recheck || retakeOnly ? undefined : this.smokeItem(run, screen, slot, smokeEnvironment, items);
          if (item) pendingSmoke = { run, item, versionHash: version.sha256 };
          if (prepared?.binding === captureBinding) {
            alternatives = prepared.alternatives;
            result = preparedResult(prepared.outcome);
          } else {
            const request = await this.captureRequest(projectId, actor, entry, run, version, screen, slot, scene, Boolean(item));
            alternatives = request.alternatives;
            if (recheck) retake = () => capture({ ...request.input, fresh: true });
            result = retake ? retake() : capture(request.input);
          }
          binding = captureBinding;
        }
        if (binding !== captureBinding) conflict('画面绑定或规则已经变化，请重新取证');
        let value = await result;
        await this.requireCurrentPreview(projectId, entry, run);
        if (!value) return rejectPlanning(422, 'design_capture_incomplete', '未能进入原型和实现的同一画面。请核对绑定和进入状态后重试。');
        const digestOf = (shot: NonNullable<typeof value>) => designDigest(stableJson([run.commit, version.sha256,
          ...(version.demoData ? [version.demoData.sha256] : []), captureBinding, shot.fixtureDigest,
          designDigest(shot.reference), designDigest(shot.implementation), shot.checks, shot.rules,
          ...(run.taskId && shot.pixelDifference !== undefined ? [shot.pixelDifference, shot.comparisons ?? {}] : []),
          ...(shot.layoutIssues !== undefined && (!recheck || run.visual?.[rowKey]?.layoutIssues !== undefined) ? [shot.layoutIssues] : []),
          ...(shot.smokeFailure ? [shot.smokeFailure] : [])]));
        let digest = digestOf(value);
        // A fresh browser can rasterise a frozen prototype one sub-pixel differently. Retake under the same
        // conditions before recording a mismatch: forged or genuinely different evidence still never matches.
        for (let attempt = 1; recheck && previous && !previous.review && retake && digest !== previous.digest
          && attempt < designRecheckAttempts; attempt += 1) {
          const again = await retake();
          await this.requireCurrentPreview(projectId, entry, run);
          if (!again) break;
          value = again;
          digest = digestOf(value);
        }
        const fixtureDigest = value.fixtureDigest;
        if (!/^[0-9a-f]{64}$/.test(fixtureDigest)) throw new Error('Invalid program fixture digest');
        const provenance = { dataset: version.demoData?.sha256 ?? fixtureDigest, commit: run.commit, capturedBy: 'cds' as const };
        const assets: ProjectRevisionAsset[] = [];
        if (recheck && previous) {
          if (previous.review) conflict('此画面已有独立复验记录');
          const matched = previous.commit === run.commit && previous.fixtureDigest === fixtureDigest && previous.digest === digest;
          run.programEvidence = { ...run.programEvidence, [rowKey]: { ...previous,
            review: { by: actor.id, at: now, matched, digest, fixtureDigest } } };
        } else {
          const dimensions = designViewports[screen.viewport];
          const measured = { ...dimensions, theme: visualSlotTheme(slot), path };
          const reference = visualImage(`data:image/png;base64,${value.reference.toString('base64')}`, dimensions);
          const implementation = visualImage(`data:image/png;base64,${value.implementation.toString('base64')}`, dimensions);
          const comparisons = Object.fromEntries((alternatives ?? []).flatMap(({ source, png: _png, fixtureDigest: before, ...ref }) => {
            const percentage = value.comparisons?.[source];
            return before === fixtureDigest && percentage !== undefined ? [[source, { ...ref, percentage }]] : [];
          }));
          assets.push(reference, implementation);
          run.programEvidence = { ...run.programEvidence, [rowKey]: { ...provenance, fixtureDigest, digest, by: actor.id, at: now, ruleObservations: 'declared' } };
          run.visual = { ...run.visual, [rowKey]: { checks: value.checks, imageId: implementation.id,
            referenceImageId: reference.id, measured, by: 'CDS 程序', at: now, ...provenance, smokeEnvironment,
            ...(value.smokeFailure ? { smokeFailure: value.smokeFailure } : {}),
            ...(value.readyMs === undefined ? {} : { readyMs: value.readyMs }),
            ...(value.takenAt ? { takenAt: value.takenAt } : {}),
            ...(value.pixelDifference === undefined ? {} : { pixelDifference: value.pixelDifference }),
            ...(value.layoutIssues === undefined ? {} : { layoutIssues: value.layoutIssues }),
            ...(run.taskId ? { imageSha256: designDigest(value.implementation), comparisons } : {}) } };
          for (const rule of rules) {
            const cell = run.cells.find(row => row.itemId === rule.id && row.slot === slot)!;
            const observed = value.rules[rule.id];
            cell.status = observed?.status ?? 'unverified';
            if (rule.how === 'measure' && rule.probe && observed && observed.status !== 'unverified') cell.programProbe = rule.probe.type;
            else delete cell.programProbe;
            cell.actual = observed?.actual ?? '已生成同条件图证，规则仍待验证';
            cell.imageId = implementation.id;
            cell.measured = measured;
            cell.recordedBy = 'CDS 程序';
            Object.assign(cell, provenance);
          }
        }
        this.evaluateRun(version, run, entry);
        return { result: { type, designId: id, runId: run.id, version: run.version, screenId, slot },
          changes: { assets, design: { id, run } } };
      }, recheck ? requireProjectRead : write);
      if (!recheck) await this.syncDesignAnswers(projectId, id, receipt.result.runId!, items, retakeOnly);
      return receipt;
    } catch (error) {
      const failure = error instanceof PlanningError && (error.code === 'design_capture_smoke_script' ? 'script'
        : error.code === 'design_capture_smoke_content' ? 'content' : undefined);
      if (failure && pendingSmoke) {
        const { run, item, versionHash } = pendingSmoke;
        const entry = (await this.load(projectId)).designs.get(id) ?? missing('该稿件不存在');
        const current = runOf(entry, run.id);
        await this.requireCurrentPreview(projectId, entry, current);
        const assertions = designSmokeAssertions(item, smokeEnvironment, undefined, failure);
        if (assertions) await this.deps.acceptanceTasks!.recordDesignProgramAnswers(run.taskId!, run.commit, [{
          caseId: item.caseId, sourceId: designDigest(stableJson([run.commit, versionHash, screenId, slot, smokeEnvironment, failure])),
          assertions, evidence: assertions.map(assertion => ({
            kind: 'trace', caption: assertion.actual, assertionId: assertion.id, commit: run.commit,
          })),
        }]);
      }
      throw error;
    } finally {
      this.acceptanceJobs.delete(key);
    }
  }

  private async comparisonReferences(projectId: string, actor: DesignActor, entry: DesignEntry, run: DesignRun, screenId: string, slot: DesignSlot) {
    const earlier = entry.runs.slice(0, entry.runs.findIndex(row => row.id === run.id)).reverse();
    const tasks = this.deps.acceptanceTasks;
    const carry = run.taskId && tasks ? tasks.getTask(run.taskId).carryFrom : undefined;
    const target = versionOf(entry, run.version);
    const key = designVisualKey(screenId, slot);
    const oldRecord = run.programEvidence?.[key] && run.visual?.[key];
    const approved = !oldRecord && tasks ? earlier.find(row => {
      if (!row.taskId || row.version >= run.version) return false;
      const latest = versionOf(entry, row.version);
      if (latest.framework !== target.framework || latest.frameworkVersion !== target.frameworkVersion) return false;
      if (latest.demoData?.sha256 !== target.demoData?.sha256) return false;
      const proof = verifiedDesignProgramRow(latest, row, screenId, slot);
      const answer = tasks.getTask(row.taskId).results['compare/' + key];
      return proof && !designProgramStatus(latest, row).invalid && answer?.status === 'pass' && answer.comparisonReview
        && answer.judgedBy && answer.judgedBy !== answer.comparisonReview.capturedBy && answer.judgedAt
        && answer.evidence.some(record => record.commit === row.commit && record.url === designQuestionArtifactPrefix(projectId) + proof.image);
    }) : undefined;
    const choices = [
      ['last', approved || earlier.find(row => row.id === carry?.runId) || earlier.find(row => row.version < run.version) || earlier[0]],
      ['production', earlier.find(row => row.target === 'installed' && row.signed)],
    ] as const;
    const references = await Promise.all(choices.map(async ([source, fallback]) => {
      const saved = oldRecord ? oldRecord.comparisons?.[source] : undefined;
      const row = oldRecord ? earlier.find(row => row.id === saved?.runId) : fallback;
      if (!row) return;
      const version = versionOf(entry, row.version);
      const proof = verifiedDesignProgramRow(version, row, screenId, slot);
      if (!proof || designProgramStatus(version, row).invalid) return;
      const asset = await this.artifact(projectId, actor, proof.image).catch(() => undefined);
      if (asset?.mime !== 'image/png' || asset.bytes.length > 1536 * 1024) return;
      return { source, png: asset.bytes.toString('base64'), fixtureDigest: proof.source.fixtureDigest,
        imageId: proof.image, commit: row.commit, runId: row.id, version: row.version,
        ...(source === 'last' && (row === approved || saved?.approved) ? { approved: true as const } : {}) };
    }));
    return references.filter((row): row is NonNullable<typeof row> => Boolean(row));
  }

  private async syncDesignAnswers(projectId: string, id: string, runId: string, items?: readonly string[], retakeOnly = false) {
    const state = await this.load(projectId);
    const entry = state.designs.get(id);
    const run = entry?.runs.find(row => row.id === runId);
    const tasks = this.deps.acceptanceTasks;
    if (!entry || !run?.taskId || !tasks || run.signed) return;
    const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
    if (designProgramStatus(version, run).invalid) return;
    const task = tasks.getTask(run.taskId);
    const carry = task.carryFrom;
    const sourceRun = carry && entry.runs.find(row => row.id === carry.runId);
    const sourceTask = sourceRun && carry && tasks.getTask(carry.taskId);
    const candidates = new Set(carry?.items);
    const coverage = designSceneCoverage(version, run);
    const answers = task.cases.flatMap(item => {
      if (items && !items.includes(item.caseId)) return [];
      if (retakeOnly && !candidates.has(item.caseId)) return [];
      const answer = designProgramAnswer(version, run, task, item, coverage);
      const currentResult = task.results[item.caseId];
      if (candidates.has(item.caseId) && (!currentResult || currentResult.status === 'not-run') && !currentResult?.versus
        && item.screenId && item.slot && sourceRun && sourceTask && carry) {
        const key = designVisualKey(item.screenId, item.slot as DesignSlot);
        const earlier = sourceRun.visual?.[key];
        const current = run.visual?.[key];
        const captured = run.programEvidence?.[key];
        const before = sourceRun.programEvidence?.[key];
        if (captured && before && captured.fixtureDigest === before.fixtureDigest && current?.imageId && current.imageSha256
          && earlier?.imageId && earlier.imageSha256 === current.imageSha256) {
          const from = { taskId: carry.taskId, version: carry.version };
          if (answer?.assertions.every(assertion => assertion.passed)) return [{ ...answer, from }];
          const prior = item.wayId === 'human' && reviewOfProgramImage(sourceTask.results[item.caseId], projectId, earlier.imageId, sourceRun.commit);
          if (prior) return [{ caseId: item.caseId, from, sourceId: captured.digest, assertions: prior.assertions,
            evidence: prior.evidence.map(row => ({ ...row, commit: run.commit, url: designQuestionArtifactPrefix(projectId) + current.imageId })) }];
        }
      }
      return retakeOnly || !answer ? [] : [answer];
    });
    if (answers.length) await tasks.recordDesignProgramAnswers(task.id, run.commit, answers);
  }

  private caseScene(version: DesignVersion, programCase: DesignHandoffCase) {
    const screen = version.screens.find(screen => screen.id === programCase.screenId) ?? missing('检查项的画面不存在');
    return { screen, path: screen.impl ?? designDemoImplementationPath(screen) ?? conflict('请补绑定检查项的实现画面') };
  }

  private async caseRequest(projectId: string, actor: DesignActor, run: DesignRun, version: DesignVersion,
    programCase: DesignHandoffCase): Promise<ProgramCaptureInput> {
    const { screen, path } = this.caseScene(version, programCase);
    const prototype = await this.artifact(projectId, actor, version.prototypeId);
    const preview = run.target !== 'installed' && run.pullRequest !== undefined ? { pullRequest: run.pullRequest, url: run.previewUrl } : undefined;
    return { prototype: prototype.bytes, screen: { ...screen, impl: path }, theme: programCase.theme, rules: [],
      commit: run.commit, projectId, version, programCase, ...(preview ? { preview } : {}) };
  }

  private async prepareCases(projectId: string, actor: DesignActor, id: string, runId: string, cases: readonly DesignHandoffCase[]) {
    const prepared = new Map<string, PreparedCapture>();
    const capture = this.deps.captureAcceptance;
    if (!capture?.batch || !cases.length) return prepared;
    const state = await this.load(projectId);
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    const run = runOf(entry, runId);
    const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
    const waiting = cases.filter(item => !run.programCases?.[item.id]);
    const inputs = await Promise.all(waiting.map(item => this.caseRequest(projectId, actor, run, version, item)));
    const outcomes = await capture.batch(inputs);
    for (const [index, item] of waiting.entries()) {
      const outcome = outcomes[index];
      if (outcome) prepared.set(item.id, { binding: this.caseScene(version, item).path, outcome });
    }
    return prepared;
  }

  private async replayDesignCase(projectId: string, actor: DesignActor, designId: string, runId: string,
    programCase: DesignHandoffCase, requestId: string, item?: AcceptanceCase, prepared?: PreparedCapture) {
    const capture = this.deps.captureAcceptance;
    if (!capture) return rejectPlanning(503, 'design_capture_unavailable', '隔离执行环境暂不可用，请沿用本轮重试');
    const key = stableJson([projectId, runId, programCase.id]);
    if (this.acceptanceJobs.size >= 2 || this.acceptanceJobs.has(key)) {
      return rejectPlanning(503, 'design_capture_busy', '其他画面正在执行，请稍候重试');
    }
    this.acceptanceJobs.add(key);
    let execution: ReturnType<DesignAcceptanceCapture> | undefined;
    let capturedPath: string | undefined;
    try {
      const receipt = await this.mutate(projectId, actor, requestId, { type: 'program.question', designId, runId, sceneId: programCase.id },
        async ({ state }) => {
          const entry = state.designs.get(designId) ?? missing('该稿件不存在');
          const run = structuredClone(runOf(entry, runId));
          if (!run.taskId || run.signed) conflict('请选择检查项已锁定、还没签收的验收运行');
          await this.requireCurrentPreview(projectId, entry, run);
          const existing = run.programCases?.[programCase.id];
          if (existing && !item) return { result: { type: 'program.question', designId, runId, replayed: existing }, changes: {} };
          const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
          const path = this.caseScene(version, programCase).path;
          const screen = version.screens.find(screen => screen.id === programCase.screenId)!;
          if (!execution) {
            capturedPath = path;
            execution = prepared?.binding === path ? preparedResult(prepared.outcome)
              : capture(await this.caseRequest(projectId, actor, run, version, programCase));
          }
          if (capturedPath !== path) conflict('实现画面地址已经变化，请重新运行');
          const value = await execution;
          await this.requireCurrentPreview(projectId, entry, run);
          const observed = value?.played;
          const outcome = readHandoffOutcome(observed ? [observed.result] : undefined, programCase.id, programCase.steps.length);
          if (outcome.status === 'unavailable' || !observed || !value) return rejectPlanning(422, 'design_question_unavailable',
            '隔离环境未能复跑这项检查，可交给智能体通过真实入口执行并提交证据');
          const actual = outcome.status === 'passed' ? '已重放锁定步骤，结果符合各步断言'
            : `第 ${outcome.step} 步。 ${designHandoffFailureMessages[outcome.code]}`;
          const screenshot = visualImage('data:image/png;base64,' + observed.image, designViewports[screen.viewport]);
          const replayed = {
            artifactId: screenshot.id, actual, passed: outcome.status === 'passed', fixtureDigest: value.fixtureDigest,
            source: designDigest(stableJson([run.commit, version.sha256, value.fixtureDigest, programCase, outcome, observed.image])),
          };
          run.programCases = { ...run.programCases, [programCase.id]: replayed };
          return { result: { type: 'program.question', designId, runId, replayed }, changes: { assets: [screenshot], design: { id: designId, run } } };
        });
      if (!item) return;
      const state = await this.load(projectId);
      const entry = state.designs.get(designId) ?? missing('该稿件不存在');
      const run = runOf(entry, runId);
      await this.requireCurrentPreview(projectId, entry, run);
      const proof = receipt.result.replayed!;
      const path = '/api/projects/' + encodeURIComponent(projectId) + '/design/artifacts/' + encodeURIComponent(proof.artifactId);
      await this.deps.acceptanceTasks!.recordDesignProgramAnswers(run.taskId!, run.commit, [{
        caseId: item.caseId, sourceId: proof.source, assertions: [{ id: 'observed', actual: proof.actual, passed: proof.passed }],
        evidence: [{ kind: 'image', url: path, caption: proof.actual, assertionId: 'observed', commit: run.commit }],
      }]);
    } finally { this.acceptanceJobs.delete(key); }
  }

  private async replayDesignQuestions(input: Record<string, unknown>, projectId: string, actor: DesignActor, requestId: string, retakeOnly = false) {
    designRecord(input, '重放验收检查项', ['type', 'requestId', 'designId', 'runId', 'items']);
    requireProjectRead(actor);
    write(actor);
    if (actor.gitPublishOnly) forbidden('请使用具备验收写权限的项目凭据');
    const id = designId(input.designId, '稿件编号');
    const state = await this.load(projectId);
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    const run = runOf(entry, input.runId);
    const tasks = this.deps.acceptanceTasks;
    if (!run.taskId || !tasks || run.signed) return conflict('请选择检查项已锁定、还没签收的验收运行');
    await this.requireCurrentPreview(projectId, entry, run);
    const task = tasks.getTask(run.taskId);
    const version = await this.programVersion(projectId, state, implementationVersion(entry, versionOf(entry, run.version)));
    let requested: Set<string> | undefined;
    if (input.items !== undefined) {
      if (!Array.isArray(input.items) || !input.items.length || input.items.length > task.cases.length) invalidDesign('请选择本轮要重放的检查项');
      requested = new Set((input.items as unknown[]).map(value => planningText(value, '检查项编号', 300)));
      if ([...requested].some(id => !task.cases.some(item => item.caseId === id))) invalidDesign('有检查项不在本轮范围');
    }
    const waiting = task.cases.filter(item => (!requested || requested.has(item.caseId))
      && (!task.results[item.caseId] || task.results[item.caseId].status === 'not-run'));
    const captures = new Map<string, { screenId: string; slot: DesignSlot }>();
    const byScreen = new Map(version.screens.map(screen => [screen.id, screen]));
    for (const item of waiting) {
      const needsImage = ['smoke', 'compare', 'visual'].includes(item.wayId ?? '')
        || item.wayId === 'human' && task.carryFrom?.items.includes(item.caseId);
      if (item.programCase || !item.screenId || !needsImage) continue;
      const screen = byScreen.get(item.screenId);
      const slots = screen ? designVisualSlots(screen) : [];
      const slot = item.slot ? slots.find(value => value === item.slot) : slots[0];
      const visualKey = slot ? designVisualKey(item.screenId, slot) : undefined;
      if (slot && visualKey && !run.programEvidence?.[visualKey]
        && !(designExternalAppVisualBackfillAllowed(version) && run.visual?.[visualKey]?.imageId)) {
        captures.set(visualKey, { screenId: item.screenId, slot });
      }
    }
    const key = projectId + '/' + run.id;
    if (!this.replayJobs.has(key) && this.replayJobs.size >= 2) {
      return rejectPlanning(503, 'design_capture_busy', '其他运行正在取证，请稍后重试');
    }
    const receipt = await this.mutate(projectId, actor, requestId, input, () => ({
      result: { type: 'acceptance.answer', designId: id, runId: run.id, version: run.version }, changes: {},
    }));
    if ((!receipt.reused || task.replay?.finishedAt === undefined) && !this.replayJobs.has(key) && waiting.length) {
      this.replayJobs.add(key);
      const replay = { id: designDigest(stableJson([actor.id, requestId])), requested: waiting.length,
        startedAt: (this.deps.now ?? (() => new Date()))().toISOString() };
      try {
        await tasks.recordDesignReplay(task.id, replay);
      } catch (error) {
        this.replayJobs.delete(key);
        throw error;
      }
      void (async () => {
        let problem: string | undefined;
        try {
          if (task.scope === 'changed') await this.syncDesignAnswers(projectId, id, run.id, [...(requested ?? waiting.map(item => item.caseId))], retakeOnly);
          // Try one screen before spending time on the rest, then render the others in groups.
          const queue = [...captures.values()];
          const groups = preparedGroups(start => this.prepareCaptures(projectId, actor, id, run.id, queue.slice(start, start + captureGroupSize),
            requested && [...requested], retakeOnly), queue.length);
          let prepared = new Map<string, PreparedCapture>();
          const fail = (error: PlanningError) => { problem ??= error.message; };
          const started = await replayEach(queue, async (capture, index, retry) => {
            const captureId = 'replay-' + designDigest(stableJson([replay.id, capture, ...(retry ? ['retry'] : [])])).slice(0, 40);
            if (index > 0 && (index - 1) % captureGroupSize === 0) prepared = await groups(index);
            await this.captureProgramAcceptance('acceptance.capture', {
              type: 'acceptance.capture', requestId: captureId, designId: id, runId: run.id, ...capture,
            }, projectId, actor, captureId, requested && [...requested], retakeOnly,
            retry ? undefined : prepared.get(designVisualKey(capture.screenId, capture.slot)));
          }, fail, ['design_capture_reference_timeout', 'design_capture_reference_unavailable', 'design_capture_unavailable']);
          if (!started) return;
          if (!retakeOnly) {
            const scenes = new Map<string, { scene: DesignHandoffCase; item?: AcceptanceCase }>();
            for (const item of waiting) for (const scene of designComparisonCases(version, item)) scenes.set(scene.id, { scene });
            for (const item of waiting) if (item.programCase) scenes.set(item.programCase.id, { scene: item.programCase, item });
            const rows = [...scenes.values()];
            const groups = preparedGroups(start => this.prepareCases(projectId, actor, id, run.id,
              rows.slice(start, start + captureGroupSize).map(row => row.scene)), rows.length);
            let ready = new Map<string, PreparedCapture>();
            await replayEach(rows, async ({ scene, item }, index, retry) => {
              const caseRequest = 'replay-question-' + designDigest(stableJson([replay.id, scene.id, ...(retry ? ['retry'] : [])])).slice(0, 40);
              if (index >= 0 && index % captureGroupSize === 0) ready = await groups(index);
              await this.replayDesignCase(projectId, actor, id, run.id, scene, caseRequest, item, retry ? undefined : ready.get(scene.id));
            }, fail);
          }
          await this.syncDesignAnswers(projectId, id, run.id, requested && [...requested], retakeOnly);
        } catch {
          problem ??= '程序重放未完成，请沿用本轮重试';
        } finally {
          try {
            const completed = tasks.getTask(task.id);
            const remaining = waiting.filter(item => !['pass', 'fail', 'judging'].includes(completed.results[item.caseId]?.status ?? '')).length;
            await tasks.recordDesignReplay(task.id, { ...replay, remaining, ...(problem ? { problem } : {}),
              finishedAt: (this.deps.now ?? (() => new Date()))().toISOString() });
          } finally { this.replayJobs.delete(key); }
        }
      })().catch(() => { /* answers already saved before replay status can be retried */ });
    }
    return receipt;
  }

  private async setMethod(type: 'acceptance.enable' | 'acceptance.disable', input: Record<string, unknown>, { actor, now, projectId, state }: Context, entry: DesignEntry): Promise<Update> {
    const enabled = type === 'acceptance.enable';
    const fields = ['type', 'requestId', 'designId', 'version', 'method'];
    designRecord(input, '设置验收手段', enabled ? fields : [...fields, 'reason']);
    if (!actor.projectCollaborator) review(actor);
    const version = await this.programVersion(projectId, state, versionOf(entry, input.version));
    if (entry.frozen !== version.version || !designObjectivePlanEnabled(version)) conflict('请选择使用分手段验收的当前实施基线');
    const catalogue = [...designQuestionWays, ...(this.deps.acceptanceTasks?.listTemplates(projectId) ?? []).flatMap(template =>
      template.designWay ? [template.designWay] : [])];
    const legacyMethod = designObjectiveMethods.find(([id]) => id === input.method)?.[0];
    const method = catalogue.find(row => row.id === input.method)?.id ?? legacyMethod ?? invalidDesign('无法识别这个验收手段');
    const reason = enabled ? undefined : planningText(input.reason, '停用理由', 1000);
    const result = { type, designId: entry.id, version: version.version, id: method };
    const currentRun = currentDesignRun(entry);
    const useQuestions = designQuestionPlanEnabled(version) || currentRun?.taskId || !legacyMethod || !version.acceptancePlan;
    const active = useQuestions && method !== 'debt'
      ? designActiveQuestionWays(entry, version, undefined, catalogue).some(way => way.id === method)
      : legacyMethod !== undefined && designMethodApplicable(version, legacyMethod, entry);
    if (enabled === active) return { result, changes: {} };
    if (!useQuestions && enabled && legacyMethod && version.acceptancePlan?.[legacyMethod]?.applicable === false) conflict('请先更新稿件中该手段的不适用声明');
    if (currentRun?.signed) conflict('本次运行已签收，请先为该版本开始新的验收运行');
    const setting = { enabled, at: now, by: identity(actor), ...(reason ? { reason } : {}) };
    const selection = methodSelection(entry, version.version, method, setting);
    const methodSettings = { ...entry.methodSettings,
      [version.version]: { ...entry.methodSettings?.[version.version], [method]: setting } };
    const run = currentRun && !currentRun.taskId ? structuredClone(currentRun) : undefined;
    if (run) this.evaluateRun(implementationVersion(entry, version), run, { ...entry, enabledMethods: selection.enabledMethods, methodSettings });
    return { result, changes: { design: { id: entry.id, ...selection,
      ...(run ? { run } : {}) } } };
  }

  private async addDesignQuestion(input: Record<string, unknown>, { actor, projectId, now }: Context, entry: DesignEntry): Promise<Update> {
    designRecord(input, '新增验收检查项', ['type', 'requestId', 'designId', 'version', 'method', 'title', 'path', 'action', 'expected', 'scenarioId', 'screenId', 'ruleId', 'steps']);
    if (actor.gitPublishOnly) forbidden('请使用具备验收写权限的项目凭据');
    const version = versionOf(entry, input.version);
    if (entry.frozen !== version.version) conflict('请选择当前实施版本');
    const method = designId(input.method, '验收方式');
    if (!['smoke', 'flow', 'regress'].includes(method)) invalidDesign('请选择可以手写检查项的验收方式');
    const enable = !designActiveQuestionWays(entry, version).some(way => way.id === method);
    if (enable && !actor.projectCollaborator) review(actor);
    const path = localDesignPath(input.path) ?? invalidDesign('请填写项目内的页面或接口路径');
    const expected = planningText(input.expected, '预期', 1000);
    const title = planningText(input.title, '检查项', 200);
    const id = method + '/question-' + designDigest(stableJson([entry.id, actor.id, input.requestId])).slice(0, 24);
    if ((entry.versionQuestions?.[version.version]?.length ?? 0) >= 200) invalidDesign('自定义检查项最多 200 条');
    if (input.scenarioId !== undefined && input.steps !== undefined) invalidDesign('请选择现有场景或提供一组步骤');
    const declared = input.scenarioId !== undefined
      ? version.handoffPlan?.cases.find(row => row.id === input.scenarioId) ?? invalidDesign('该版没有此交接场景') : undefined;
    const screenId = declared?.screenId ?? input.screenId;
    const screen = version.screens.find(row => row.id === screenId);
    const ruleId = input.ruleId ?? declared?.ruleIds[0];
    const rule = version.acceptance.find(row => row.id === ruleId && (!row.screenId || row.screenId === screenId));
    if (declared && !declared.ruleIds.includes(ruleId as string)) invalidDesign('场景没有覆盖选择的验收项');
    if (!rule || !screen || !declared && !input.steps) return invalidDesign('请选择画面、验收项和用于试查的原型步骤');
    const programCase = parseDesignHandoffPlan({ cases: [{
      id: id.split('/').at(-1), title: title.slice(0, 120), screenId: screen.id,
      ruleIds: [rule.id], theme: declared?.theme, steps: declared?.steps ?? input.steps,
    }] }, version.screens, [rule]).cases[0];
    const step = programCase.steps.at(-1);
    const assertion = designHandoffQuestionExpectation(step)!;
    if (assertion.editable && step?.action === 'expect') step.equals = expected;
    else if (assertion.value !== expected) conflict(`请按这组步骤填写可试查的预期「${assertion.value}」`);
    const check = this.deps.handoff?.check;
    if (!check) return rejectPlanning(503, 'design_handoff_unavailable', '试查环境暂不可用，保留原检查项重试');
    const prototype = await this.artifact(projectId, actor, version.prototypeId);
    const proof = readHandoffOutcome(await check({ prototype: prototype.bytes, screens: version.screens, cases: [programCase] }),
      programCase.id, programCase.steps.length);
    if (proof.status !== 'passed') return conflict(proof.status === 'failed'
      ? `原型试查第 ${proof.step} 步未通过，请修正步骤再登记` : '原型试查未完成，请沿用原检查项重试');
    const value: DesignQuestion = { id, wayId: method, title, expect: expected, expected, path, type: 'equal', state: 'idle',
      screenId: screen.id, slot: `${screen.viewport}-${programCase.theme}`, ruleIds: programCase.ruleIds, programCase,
      steps: [{ action: planningText(input.action, '操作步骤', 1000), expected }] };
    const selection = enable ? methodSelection(entry, version.version, method, { enabled: true, at: now, by: identity(actor) }) : undefined;
    return { result: { type: 'acceptance.question', designId: entry.id, version: version.version, id },
      changes: { design: { id: entry.id, ...selection, question: { version: version.version, value } } } };
  }

  private recordKnownIssue(input: Record<string, unknown>, { actor, now }: Context, entry: DesignEntry): Update {
    designRecord(input, '登记历史易错', ['type', 'requestId', 'designId', 'problem', 'sources', 'how', 'check', 'screenIds']);
    if (actor.gitPublishOnly) forbidden('请使用具备验收写权限的项目凭据');
    const problem = planningText(input.problem, '历史问题', 250);
    const how = planningText(input.how, '复查手段', 250);
    const check = planningText(input.check, '复查方法', 1800);
    if (!Array.isArray(input.sources) || !input.sources.length || input.sources.length > 50) return invalidDesign('请提供 1 至 50 个历史问题来源');
    const sources = new Map<string, DesignKnownIssue['sources'][number]>();
    const normalized = problem.toLocaleLowerCase().replace(/\s+/g, ' ');
    const former = entry.knownIssues?.find(row => row.problem.toLocaleLowerCase().replace(/\s+/g, ' ') === normalized);
    for (const source of former?.sources ?? []) sources.set(`${source.kind}/${source.ref}`, source);
    for (const value of input.sources) {
      const source = designRecord(value, '问题来源', ['kind', 'ref', 'count']);
      const { kind } = source;
      if (kind !== 'defect' && kind !== 'ticket' && kind !== 'feedback') return invalidDesign('请选择缺陷、工单或反馈作为来源');
      const ref = designId(source.ref, '问题来源编号');
      const key = `${kind}/${ref}`;
      const count = number(source.count, '历史问题出现次数', 10_000);
      sources.set(key, { kind, ref, count: Math.max(count, sources.get(key)?.count ?? 0) });
    }
    if (sources.size > 100) return invalidDesign('单条历史问题最多关联 100 个来源');
    if (!Array.isArray(input.screenIds) || input.screenIds.length > 100) return invalidDesign('请提供适用的画面编号数组');
    const screenIds = [...new Set(input.screenIds.map(value => designId(value, '适用画面编号')))];
    if (screenIds.some(id => !entry.versions.some(version => version.screens.some(screen => screen.id === id)))) {
      invalidDesign('适用画面不属于当前稿件');
    }
    const knownIssue: DesignKnownIssue = { id: former?.id ?? `K-${randomUUID()}`, problem: former?.problem ?? problem,
      how: former?.how ?? how, check: former?.check ?? check, sources: [...sources.values()],
      screenIds: !screenIds.length || former?.screenIds.length === 0 ? [] : [...new Set([...(former?.screenIds ?? []), ...screenIds])],
      at: former?.at ?? now, by: former?.by ?? actor.id };
    const current = currentDesignRun(entry);
    const run = current && !current.signed ? structuredClone(current) : undefined;
    if (run) {
      const knownIssues = [...(entry.knownIssues ?? [])];
      replace(knownIssues, knownIssue);
      this.evaluateRun(versionOf(entry, run.version), run, { ...entry, knownIssues });
    }
    return { result: { type: 'known.create', designId: entry.id, id: knownIssue.id }, changes: { design: { id: entry.id, knownIssue, run } } };
  }

  private async recordCoverage(input: Record<string, unknown>, context: Context, entry: DesignEntry, version: DesignVersion, run: DesignRun) {
    designRecord(input, 'MECE 覆盖回填', ['type', 'requestId', 'designId', 'runId', 'commit', 'dimension', 'risk', 'ruleIds', 'reason']);
    await this.requireCurrentRun(context, entry, run, input.commit);
    if (!designObjectivePlanEnabled(version) || !designMethodApplicable(version, 'mece', entry)) conflict('请先启用当前版本的 MECE 覆盖');
    const dimension = parseDesignDimension(input.dimension);
    const reason = optionalText(input.reason, '该维度不适用的理由', 1200);
    if (reason) review(context.actor);
    if (!Array.isArray(input.ruleIds) || input.ruleIds.length > version.acceptance.length) return invalidDesign('请提供覆盖该维度风险的验收项编号');
    const ruleIds = [...new Set(input.ruleIds.map(value => designId(value, '验收项编号')))];
    if (ruleIds.some(id => !version.acceptance.some(rule => rule.id === id))) invalidDesign('覆盖记录引用了当前版本不存在的验收项');
    if (Boolean(reason) === Boolean(ruleIds.length)) invalidDesign('请填写风险及验收项，或写明本维度不适用的理由');
    if (reason && version.risks?.some(risk => risk.dimension === dimension && !risk.reason)) conflict('该维度已有稿件声明的风险，须保留对应验收项');
    const risk = reason ? '' : planningText(input.risk, '需要覆盖的风险', 1200);
    run.coverage = { ...run.coverage, [dimension]: { dimension, risk, ruleIds, reason, at: context.now, by: context.actor.id } };
    return dimension;
  }

  private async recordRegression(input: Record<string, unknown>, context: Context, entry: DesignEntry, version: DesignVersion, run: DesignRun) {
    designRecord(input, '历史易错回填', ['type', 'requestId', 'designId', 'runId', 'commit', 'issueId', 'status', 'evidence']);
    await this.requireCurrentRun(context, entry, run, input.commit);
    const issueId = designId(input.issueId, '历史易错编号');
    if (!designObjectivePlanEnabled(version) || !designKnownIssues(entry, version, run).some(issue => issue.id === issueId)) {
      return missing('当前版本没有该历史易错项');
    }
    const { status } = input;
    if (status !== 'passed' && status !== 'failed' && status !== 'missing') return invalidDesign('请选择有效的复查结果');
    const evidence = planningText(input.evidence, '历史易错复查证据', 2000);
    run.regress = { ...run.regress, [issueId]: { status, evidence, by: context.actor.id, at: context.now } };
    return issueId;
  }

  private async recordMethod(method: 'flow' | 'smoke', input: Record<string, unknown>, context: Context, entry: DesignEntry,
    version: DesignVersion, run: DesignRun) {
    designRecord(input, '验收手段回填', ['type', 'requestId', 'designId', 'runId', 'commit', method]);
    await this.requireCurrentRun(context, entry, run, input.commit);
    if (!designMethodPlanEnabled(version)) conflict('该版本尚未采用分手段验收');
    if (!designMethodApplicable(version, method, entry)) conflict('请先启用当前版本的这个验收手段');

    const common = ['id', 'title', 'dimension'];
    const fields = ['expected', 'actual', 'status'];
    const row = designRecord(input[method], '验收记录', method === 'flow' ? [...common, 'role', 'steps'] : [...common, 'target', 'path', ...fields]);
    const item = { id: designId(row.id, '验收记录编号'), title: planningText(row.title, '验收标题', 180),
      dimension: parseDesignDimension(row.dimension), by: context.actor.label, at: context.now };
    if (method === 'flow') {
      if (!Array.isArray(row.steps) || !row.steps.length || row.steps.length > 20) return invalidDesign('请提供 1 至 20 个编号流程步骤');
      const steps = row.steps.map(data => {
        const step = designRecord(data, '流程步骤', ['action', ...fields]);
        return { action: planningText(step.action, '步骤操作', 600), ...methodResult(step) };
      });
      run.flows ??= [];
      if (run.flows.length >= 60 && !run.flows.some(value => value.id === item.id)) return invalidDesign('当前运行最多记录 60 条流程');
      replace(run.flows, { ...item, role: planningText(row.role, '操作角色', 120), steps,
        status: designEvidenceStatus(steps.map(step => step.status)) });
    } else {
      const { target } = row;
      if (target !== 'page' && target !== 'api') return invalidDesign('请选择页面或接口冒烟');
      run.smoke ??= [];
      if (run.smoke.length >= 60 && !run.smoke.some(value => value.id === item.id)) return invalidDesign('当前运行最多记录 60 条冒烟结果');
      replace(run.smoke, { ...item, ...methodResult(row), target, path: localDesignPath(row.path) });
    }
    return item.id;
  }

  private async recordVisual(input: Record<string, unknown>, context: Context, entry: DesignEntry, version: DesignVersion,
    run: DesignRun, assets: ProjectRevisionAsset[]) {
    designRecord(input, '逐画面验收回填', ['type', 'requestId', 'designId', 'runId', 'commit', 'screenId', 'slot',
      'checks', 'image', 'referenceImage', 'measured']);
    await this.requireCurrentRun(context, entry, run, input.commit);

    const screenId = designId(input.screenId, '验收画面');
    const screen = version.screens.find(row => row.id === screenId) ?? missing('此版本没有该画面');
    const slot = designVisualSlots(screen).find(value => value === input.slot) ?? invalidDesign('此画面未声明所选视口和主题');
    const theme = visualSlotTheme(slot);
    const dimensions = designViewports[screen.viewport];
    const key = designVisualKey(screenId, slot);
    if (designProgramEvidenceRequired(version) && run.programEvidence?.[key]) {
      conflict('此画面已有程序生成的验收证据，不能被外部实拍覆盖');
    }
    const former = run.visual?.[key];
    const checks = parseVisualChecks(input.checks);
    const replacingImages = input.image !== undefined || input.referenceImage !== undefined;
    if (!replacingImages && !Object.keys(checks).length) invalidDesign('请提交截图或至少一项检查结果');
    const row: DesignVisualRow = { ...former, checks: replacingImages ? checks : { ...former?.checks, ...checks },
      by: context.actor.label, at: context.now };
    if (input.referenceImage !== undefined) {
      if (version.renders?.[screenId]?.[theme]) invalidDesign('该画面已有随稿发布的对照图');
      const reference = visualImage(input.referenceImage, dimensions);
      assets.push(reference);
      row.referenceImageId = reference.id;
    }
    if (input.image !== undefined) {
      if (!screen.impl) conflict('请为画面绑定实现地址后重跑');
      const measured = designRecord(input.measured, '实拍条件', ['width', 'height', 'theme', 'path']);
      if (measured.width !== dimensions.width || measured.height !== dimensions.height
        || measured.theme !== theme || localDesignPath(measured.path) !== screen.impl) {
        invalidDesign('实拍路径、视口或主题与画面声明不符');
      }
      const screenshot = visualImage(input.image, dimensions);
      assets.push(screenshot);
      row.imageId = screenshot.id;
      row.measured = { ...dimensions, theme, path: screen.impl! };
    } else {
      if (input.measured !== undefined) invalidDesign('请同时提交实拍图片和实拍条件');
      if (!row.imageId) {
        const evidence = designVisualRuleShot(version, screen, slot, run);
        if (evidence) {
          row.imageId = evidence.imageId;
          row.measured = evidence.measured;
          row.checks = checks;
        }
      }
    }

    run.visual = { ...run.visual, [key]: row };
    return { screenId, slot, version: run.version };
  }

  private designQuestionContract(entry: DesignEntry, version: DesignVersion, actorId: string) {
    const templates = this.deps.acceptanceTasks?.listTemplates(entry.projectId) ?? [];
    const ways = designActiveQuestionWays(entry, version, undefined, [...designQuestionWays, ...templates.flatMap(template =>
      template.designWay ? [template.designWay] : [])]);
    return { ways, cases: designQuestionCases(entry, version, actorId, ways, templates, undefined, this.deps.captureAcceptance?.smokeEnvironment) };
  }

  private async designRoundPreview(context: Context, entry: DesignEntry, version: DesignVersion): Promise<DesignVersion['roundPreview']> {
    if (!designQuestionPlanEnabled(version) || !entry.runs.some(run => run.taskId)) return;
    const { cases } = this.designQuestionContract(entry, version, context.actor.id);
    const plan = await this.designCarryPlan(context, entry, version, cases);
    if (!plan) return;
    const { carry, changedScreens } = plan;
    const proposed = new Set(carry.items);
    const byWay: Record<string, number> = {};
    for (const row of cases) if (!proposed.has(row.caseId) && row.wayId) byWay[row.wayId] = (byWay[row.wayId] ?? 0) + 1;
    return { total: cases.length, fromVersion: carry.version, proposedReuse: proposed.size, byWay, changedScreens };
  }

  private async designCarryPlan(context: Pick<Context, 'projectId' | 'state'>, entry: DesignEntry, target: DesignVersion,
    cases: AcceptanceCase[]): Promise<{ carry: NonNullable<AcceptanceTask['carryFrom']>; changedScreens: string[] } | undefined> {
    const tasks = this.deps.acceptanceTasks;
    if (!tasks) return;
    const priorRun = entry.runs.slice().reverse().find(run => {
      if (!run.taskId || run.version > target.version || !Object.keys(run.programEvidence ?? {}).length) return false;
      const version = implementationVersion(entry, versionOf(entry, run.version));
      return !designProgramStatus(version, run).invalid;
    });
    if (!priorRun?.taskId) return;
    const priorVersion = implementationVersion(entry, versionOf(entry, priorRun.version));
    if (priorVersion.framework !== target.framework || priorVersion.frameworkVersion !== target.frameworkVersion) return;
    const prior = tasks.getTask(priorRun.taskId);
    const wrong = tasks.designWrongQuestions(context.projectId, entry.id, new Set(entry.runs.flatMap(row => row.taskId ? [row.taskId] : [])));
    const priorCases = new Map(prior.cases.map(item => [item.caseId, item]));
    const diff = compareDesignVersions(priorVersion, target);
    const changed = new Set(diff.screens.added.map(row => row.id));
    for (const row of diff.screens.changed) if (row.id) changed.add(row.id);
    for (const row of entry.versions.filter(row => row.version > priorRun.version && row.version <= target.version)) {
      const points = row.version === target.version ? target.highlights : row.highlights ?? target.highlightsHistory?.[row.version]
        ?? (await this.readPresentation(context.projectId, context.state, row)).highlights;
      if (!points && priorVersion.prototypeSha256 !== target.prototypeSha256) return;
      for (const id of points?.newScreens ?? []) changed.add(id);
      for (const item of points?.changes ?? []) for (const id of item.screens) changed.add(id);
    }
    const changedScreens = target.screens.filter(screen => changed.has(screen.id)).map(screen => screen.id);
    if (changedScreens.length * 2 > target.screens.length) return;
    // MongoDB persists unset expected values and standards as null. Compare only these optional fields as absent.
    const signature = (row: AcceptanceCase) => stableJson([row.title, row.wayVersion,
      row.assertions.map(assertion => ({
        ...assertion, expected: assertion.expected ?? undefined, standard: assertion.standard ?? undefined,
      })),
      row.steps, row.ruleIds, row.screenId, row.slot]);
    const items = cases.filter(item => {
      const former = priorCases.get(item.caseId);
      const result = prior.results[item.caseId];
      if (!former || !item.screenId || !item.slot || changed.has(item.screenId) || !result || result.status !== 'pass'
        || result.versus && result.versus !== 'design' || wrong.has(item.caseId) || signature(former) !== signature(item)) return false;
      const proof = verifiedDesignProgramRow(priorVersion, priorRun, item.screenId, item.slot as DesignSlot);
      if (!proof?.row.imageSha256) return false;
      if (item.wayId === 'human') return Boolean(reviewOfProgramImage(result, context.projectId, proof.image, priorRun.commit));
      return ['compare', 'visual'].includes(item.wayId ?? '') && result.submittedBy === 'cds:program';
    }).map(item => item.caseId);
    return items.length ? { carry: { taskId: prior.id, runId: priorRun.id, version: priorRun.version, items }, changedScreens } : undefined;
  }

  private async acceptance(type: string, input: Record<string, unknown>, context: Context, entry: DesignEntry): Promise<Update> {
    const { actor, projectId, now } = context;
    const id = entry.id;
    let run: DesignRun;
    let upgrade: DesignUpgrade | undefined;
    const assets: ProjectRevisionAsset[] = [];
    let target: { screenId?: string; slot?: DesignSlot; version?: number; id?: string } | undefined;
    if (type === 'acceptance.start') {
      designRecord(input, '发起验收请求', ['type', 'requestId', 'designId', 'version', 'pullRequest', 'commit', 'target', 'scope']);
      const version = await this.programVersion(projectId, context.state, implementationVersion(entry, versionOf(entry, input.version)));
      if (entry.frozen !== version.version) conflict('请先定稿要验收的版本');
      if (actor.gitPublishOnly) forbidden('请使用具备验收写权限的项目凭据');
      if (!version.acceptance.length && !designMethodPlanEnabled(version)) conflict('这一版尚未声明验收项');
      const explicitQuestionPlan = Boolean(version.highlights || version.ways || version.waysOff);
      const requestedScope = input.scope ?? (explicitQuestionPlan || (designQuestionPlanEnabled(version) && this.deps.acceptanceTasks) ? 'changed' : undefined);
      if (requestedScope !== undefined && requestedScope !== 'all' && requestedScope !== 'changed') return invalidDesign('请选择全部检查项或有变化的检查项');
      if (input.target !== undefined && input.target !== 'installed') return invalidDesign('请选择主用 CDS 或有效的 PR 预览');
      const installed = input.target === 'installed';
      if (installed && input.pullRequest !== undefined) return invalidDesign('主用 CDS 与 PR 预览只能选择一个');
      const pullRequest = installed ? undefined : number(input.pullRequest ?? entry.pullRequest, '拉取请求');
      const commit = input.commit === undefined ? undefined : designCommit(input.commit);
      const preview = pullRequest === undefined ? await this.deps.resolveInstalled?.(projectId, commit)
        : await this.deps.resolvePreview?.(projectId, pullRequest, commit);
      if (!preview || (commit && commit !== preview.commit)) return conflict('当前预览没有部署到指定提交');
      const cells = version.acceptance.flatMap(item => item.slots.map((slot): DesignCell => {
        const hasRoute = screenPath(version, item.id, slot);
        return { itemId: item.id, slot, status: hasRoute ? 'unverified' : 'missing',
          actual: hasRoute ? '尚未执行' : '画面清单没有声明唯一匹配的实现地址' };
      }));
      upgrade = entry.upgrade?.status === 'active' ? entry.upgrade : newUpgrade(entry, version.version, context);
      const roundKey = designDigest(stableJson([projectId, id, version.version, actor.id, input.requestId]));
      if (requestedScope && entry.upgrade?.status !== 'active') upgrade.id = 'UPG-' + roundKey.slice(0, 32);
      if (requestedScope && upgrade.targetVersion !== version.version) conflict('先切换到要验收的实施版本');
      const taskId = requestedScope ? 'atask_' + roundKey.slice(0, 40) : undefined;
      let effectiveScope: DesignRun['scope'] = requestedScope === 'all' || requestedScope === 'changed' ? requestedScope : undefined;
      if (requestedScope && taskId) {
        const tasks = this.deps.acceptanceTasks;
        if (!tasks) return rejectPlanning(503, 'acceptance_task_unavailable', '验收中心暂不可用');
        const plan = this.designQuestionContract(entry, version, actor.id);
        const { ways } = plan;
        const wrong = tasks.designWrongQuestions(projectId, id, new Set(entry.runs.flatMap(row => row.taskId ? [row.taskId] : [])));
        let cases: AcceptanceCase[] = plan.cases.map(item => ({ ...item, wrongVersion: wrong.get(item.caseId) }));
        if (!cases.length) conflict('这一版还没有可锁定的检查项');
        if (ways.some(way => way.project && !cases.some(item => item.wayId === way.id))) conflict('项目验收方式还没有检查项，请在方式库补齐后开始');
        const carryFrom = requestedScope === 'changed' ? (await this.designCarryPlan(context, entry, version, cases))?.carry : undefined;
        if (carryFrom) {
          const candidates = new Set(carryFrom.items);
          cases = cases.map(item => item.wayId === 'compare' && candidates.has(item.caseId) ? { ...item, versus: 'last' } : item);
        }
        effectiveScope = carryFrom ? 'changed' : 'all';
        await tasks.ensureDesignTask({ id: taskId, projectId, designId: id, version: version.version,
          upgradeId: upgrade.id, commit: preview.commit, scope: carryFrom ? 'changed' : 'all', cases, ways, carryFrom,
          title: version.title + ' V' + version.version, actorId: actor.id, actorLabel: actor.label });
      }
      run = { id: taskId ? 'RUN-' + roundKey.slice(0, 32) : `RUN-${randomUUID()}`, ...(taskId ? { taskId } : {}),
        version: version.version, ...(installed ? { target: 'installed' as const } : { pullRequest }), commit: preview.commit,
        previewUrl: preview.url, createdAt: now, openedBy: actor.id, scope: effectiveScope, cells, verdict: 'needs_evidence', issues: {}, upgradeId: upgrade.id };
    } else {
      run = structuredClone(runOf(entry, input.runId));
      const version = await this.programVersion(projectId, context.state, implementationVersion(entry, versionOf(entry, run.version)));
      if (run.signed) conflict('该运行已经签收，请创建新运行');
      requireRunTarget(entry, run);
      if (type === 'acceptance.judge' || type === 'acceptance.return' || type === 'acceptance.reask' || type === 'acceptance.versus') {
        const tasks = this.deps.acceptanceTasks, taskId = run.taskId;
        if (!tasks || !taskId) return conflict('请选择检查项已锁定的验收运行');
        if (type === 'acceptance.judge' && !actor.projectCollaborator) review(actor);
        await this.requireCurrentPreview(projectId, entry, run);
        const itemId = planningText(input.itemId, '检查项编号', 300);
        if (type === 'acceptance.judge') {
          designRecord(input, '判定请求', ['type', 'requestId', 'designId', 'runId', 'itemId', 'state', 'actual']);
          if (tasks.getTask(taskId).results[itemId]?.comparisonReview && designProgramStatus(version, run).invalid) {
            conflict('这次运行的程序图证未通过独立复验，请新建验收运行后再判定');
          }
          const state = input.state === 'passed' ? 'pass' : input.state === 'failed' ? 'fail' : invalidDesign('请选择通过或没通过');
          await tasks.judgeDesignCase(taskId, itemId, actor.id, state, input.actual, String(input.requestId), actor.label);
        } else if (type === 'acceptance.return') {
          designRecord(input, '退回检查项', ['type', 'requestId', 'designId', 'runId', 'itemId', 'reason']);
          await tasks.returnDesignCase(taskId, itemId, actor.id, input.reason, String(input.requestId));
        } else if (type === 'acceptance.reask') {
          designRecord(input, '重新查', ['type', 'requestId', 'designId', 'runId', 'itemId', 'note']);
          await tasks.reaskDesignCase(taskId, itemId, actor.id, input.note, String(input.requestId));
        } else {
          designRecord(input, '更换检查项对照', ['type', 'requestId', 'designId', 'runId', 'itemId', 'versus']);
          const { versus } = input;
          if (versus !== 'design' && versus !== 'last' && versus !== 'production') return invalidDesign('请选择设计稿、上一版或正式版');
          const item = tasks.getTask(taskId).cases.find(row => row.caseId === itemId);
          const screenId = item?.screenId;
          const slot = designSlots.find(value => value === item?.slot);
          if (versus !== 'design' && (!screenId || !slot || !run.visual?.[designVisualKey(screenId, slot)]?.comparisons?.[versus])) {
            conflict('这张画面暂无同数据、同视口的可比较实拍');
          }
          await tasks.changeDesignComparison(taskId, itemId, actor.id, versus, String(input.requestId));
        }
        return { result: { type, designId: id, runId: run.id, version: run.version }, changes: {} };
      }
      const programRequired = designProgramEvidenceRequired(version);
      const allowExternalVisualBackfill = type === 'acceptance.visual'
        && designExternalAppVisualBackfillAllowed(version);
      if (programRequired && !allowExternalVisualBackfill
        && ['acceptance.record', 'acceptance.visual', 'acceptance.flow', 'acceptance.smoke', 'acceptance.regress'].includes(type)) {
        conflict('该版本使用程序生成的验收证据。请运行程序取证，补充说明可记在反馈中');
      }
      if (type === 'acceptance.record') {
        designRecord(input, '验收回填', ['type', 'requestId', 'designId', 'runId', 'commit', 'cells']);
        await this.requireCurrentRun(context, entry, run, input.commit);
        if (!Array.isArray(input.cells) || input.cells.length < 1 || input.cells.length > 4) return invalidDesign('请提交 1 至 4 个验收结果');
        const seen = new Set<string>();
        for (const value of input.cells) {
          const next = designRecord(value, '验收格', ['itemId', 'slot', 'status', 'actual', 'image', 'debtId', 'measured']);
          const itemId = designId(next.itemId, '验收项编号');
          const rule = version.acceptance.find(row => row.id === itemId) ?? missing('验收项不存在');
          if (!designRuleApplicable(version, rule, entry, run)) conflict('请先启用这条验收项对应的手段');
          const cell = run.cells.find(row => row.itemId === itemId && row.slot === next.slot) ?? missing('此验收项未声明这个视口或主题');
          const key = `${cell.itemId}/${cell.slot}`;
          if (seen.has(key)) invalidDesign('不能重复写入同一验收格');
          seen.add(key);
          const status = next.status;
          if (status !== 'passed' && status !== 'failed' && status !== 'missing' && status !== 'unverified') return invalidDesign('验收状态无效');
          const previousActual = cell.actual;
          cell.actual = planningText(next.actual, '实际结果或缺失原因', 2000);
          const expectedPath = screenPath(version, itemId, cell.slot);
          const assessed = status === 'passed' || status === 'failed';
          if (assessed && rule.how === 'human') review(actor);
          const reuseShot = assessed && next.image === undefined && next.measured === undefined && cell.imageId && cell.measured?.path === expectedPath;
          if (reuseShot) {
            cell.recordedBy = actor.label;
          } else if (assessed || (status === 'unverified' && next.image !== undefined)) {
            if (!expectedPath) conflict('请为当前验收格绑定实现地址后重跑');
            const screenshot = image(next.image);
            const measured = designRecord(next.measured, '实测视口', ['width', 'height', 'theme', 'path']);
            const width = number(measured.width, '视口宽度', 8192), height = number(measured.height, '视口高度', 8192);
            const theme = cell.slot.endsWith('-light') ? 'light' : 'dark';
            const png = Buffer.from(screenshot.base64!, 'base64');
            if (png.readUInt32BE(16) !== width || png.readUInt32BE(20) !== height
              || measured.theme !== theme || localDesignPath(measured.path) !== expectedPath
              || (cell.slot.startsWith('phone-') ? width < 320 || width > 479 : width < 900)) invalidDesign('证据路径、视口或主题与验收格不符');
            assets.push(screenshot);
            cell.imageId = screenshot.id;
            cell.measured = { width, height, theme, path: expectedPath! };
            if (assessed) cell.recordedBy = actor.label;
            else delete cell.recordedBy;
          } else {
            delete cell.imageId;
            delete cell.measured;
            delete cell.recordedBy;
          }
          const debtId = next.debtId === undefined ? (status === cell.status && previousActual === cell.actual ? cell.debtId : undefined)
            : designId(next.debtId, '债务编号');
          if (debtId && !(await this.deps.findDebt?.(projectId, debtId, `${id}/${run.id}/${itemId}`))) {
            invalidDesign('请引用此验收项关联的已入账债务');
          }
          cell.debtId = status === 'passed' ? undefined : debtId;
          cell.status = status;
        }
      } else if (type === 'acceptance.visual') {
        target = await this.recordVisual(input, context, entry, version, run, assets);
      } else if (type === 'acceptance.flow' || type === 'acceptance.smoke') {
        const method = type === 'acceptance.flow' ? 'flow' : 'smoke';
        target = { id: await this.recordMethod(method, input, context, entry, version, run), version: run.version };
      } else if (type === 'acceptance.coverage') {
        target = { id: await this.recordCoverage(input, context, entry, version, run), version: run.version };
      } else if (type === 'acceptance.regress') {
        target = { id: await this.recordRegression(input, context, entry, version, run), version: run.version };
      } else if (type === 'acceptance.debt') {
        designRecord(input, '记债请求', ['type', 'requestId', 'designId', 'runId', 'itemId']);
        const itemId = designId(input.itemId, '验收项编号');
        const rule = version.acceptance.find(row => row.id === itemId) ?? missing('验收项不存在');
        const issues = run.cells.filter(cell => cell.itemId === itemId && cell.status !== 'passed');
        if (!issues.length) conflict('本验收项全部适用场景已通过');
        const sourceRef = `${id}/${run.id}/${itemId}`;
        let issue = run.issues[itemId];
        if (!issue) {
          if (!this.deps.createDebt) return rejectPlanning(503, 'design_unavailable', '工程债务暂不可用');
          issue = await this.deps.createDebt({ projectId, actor, sourceRef, title: `设计验收 ${rule.rule}`.slice(0, 120),
            actual: issues.map(cell => `${cell.slot} ${cell.actual}`).join('\n').slice(0, 3400),
            version: run.version, pullRequest: run.pullRequest, commit: run.commit, expected: rule.expected ?? rule.rule, high: rule.priority === 'high' });
          run.issues[itemId] = issue;
        }
        const debtId = issue.pending ? await this.deps.resolveDebtProposal?.(projectId, issue.id, sourceRef) : issue.id;
        if (debtId && await this.deps.findDebt?.(projectId, debtId, sourceRef)) {
          for (const cell of issues) cell.debtId = debtId;
          run.issues[itemId] = { id: debtId, pending: false };
        }
      } else if (type === 'acceptance.sign') {
        designRecord(input, '签收请求', ['type', 'requestId', 'designId', 'runId']);
        if (actor.kind !== 'human') forbidden('此操作需要有写权限的项目成员签收');
        await this.requireCurrentRun(context, entry, run, run.commit);
        if (designDatasetRequired(version) && !version.demoData) conflict('稿件演示数据摘要尚未校验，请设计方核对本版私有归档');
        const topics = context.state.records.get(id);
        if (topics && pendingMilestone([...topics.values()], run)) {
          conflict('本轮还有里程碑缺少交图、独立复验或接手结论，请核对记录');
        }
        const task = run.taskId && this.deps.acceptanceTasks ? this.deps.acceptanceTasks.getTask(run.taskId) : undefined;
        if (run.taskId && (!task || task.commit !== run.commit || task.version !== run.version
          || task.upgradeId !== run.upgradeId || task.summary.gate !== 'pass')) {
          conflict('还有锁定的检查项未通过，请查完、判定并处理退回后签收');
        }
        this.evaluateRun(version, run, entry);
        if (programRequired) {
          const proof = designProgramStatus(version, run);
          if (proof.invalidProvenance) conflict('程序证据缺少或无法核对数据集、实现提交或取证来源');
          if (proof.invalid) conflict('独立复验出现差异，本次验收已作废');
          if (!task && (!proof.total || proof.captured < proof.total)) conflict('还缺程序生成的同条件图证，请完成程序取证');
          if (proof.reviewed < (task ? proof.captured : proof.total)) conflict('请由设计方完成相同条件的独立复验');
          if (!task && (designVisualSummary(version, run).remaining || run.verdict !== 'passed')) {
            conflict('请完成逐画面程序检查与适用验收项后签收');
          }
        }
        if (!task && designMethodPlanEnabled(version)) {
          const { blockers } = designMethodsState(version, run, entry);
          if (blockers.length) conflict(`以下验收手段尚未通过：${blockers.map(method => method.name).join('、')}`);
        } else if (!task && designVisualRequired(version, run) && designVisualSummary(version, run).remaining) {
          conflict('还有画面缺少同条件对照图、实拍或检查证据，完成逐画面对照后再签收');
        }
        if (task) run.verdict = 'passed';
        if (run.verdict !== 'passed' && run.verdict !== 'conditional') return conflict('验收通过或有条件通过后才能签收');
        for (const cell of run.cells) {
          if (cell.debtId && !(await this.deps.findDebt?.(projectId, cell.debtId, `${id}/${run.id}/${cell.itemId}`))) {
            conflict('关联的正式债务已经变化，请重新核对');
          }
        }
        if (designObjectivePlanEnabled(version)) {
          run.enabledMethods = [...(entry.enabledMethods?.[run.version] ?? [])];
          run.methodSettings = structuredClone(entry.methodSettings?.[run.version] ?? {});
        }
        if (task) await this.deps.acceptanceTasks!.sealDesignTask(task.id, run.commit);
        run.signed = { at: now, by: actor.id, verdict: run.verdict };
        if (entry.upgrade?.status === 'active') {
          upgrade = { ...entry.upgrade, status: 'completed', completedAt: now, signoffRunId: run.id };
        }
      } else return invalidDesign('不支持的验收命令');
      if (!run.signed) this.evaluateRun(version, run, entry);
    }
    return { result: { type, designId: id, runId: run.id, ...target,
      ...(run.taskId && type === 'acceptance.start' ? { version: run.version } : {}),
      ...(run.signed ? { version: run.version, implementedVersion: run.version } : {}), ...(upgrade ? { upgradeId: upgrade.id } : {}) }, changes: {
      assets, design: { id, run, ...(upgrade ? { upgrade } : {}),
        ...(type === 'acceptance.start' && run.pullRequest !== undefined ? { pullRequest: run.pullRequest } : {}) },
    } };
  }

  private evaluateRun(version: DesignVersion, run: DesignRun, entry: DesignEntry) {
    const proof = designProgramEvidenceRequired(version) ? designProgramStatus(version, run) : undefined;
    if (proof) {
      const protocol = version.acceptance.find(rule => rule.id === 'A-71' && rule.expected?.includes('证据只认程序产生'));
      if (protocol) for (const cell of run.cells.filter(row => row.itemId === protocol.id)) {
        cell.status = proof.invalid ? 'failed' : proof.total > 0 && proof.reviewed === proof.total ? 'passed' : 'unverified';
        cell.actual = proof.invalid ? '程序证据或独立复验不一致，整次运行作废'
          : `已生成 ${proof.captured}/${proof.total} 对同条件图证，独立复验一致 ${proof.reviewed}/${proof.total} 对`;
        if (cell.status === 'passed' && version.demoData) {
          Object.assign(cell, { dataset: version.demoData.sha256, commit: run.commit, capturedBy: 'cds' });
        }
      }
    }
    const rules = version.acceptance.filter(rule => designRuleApplicable(version, rule, entry, run));
    run.verdict = evaluateDesignAcceptance(rules.map(rule => ({ id: rule.id, priority: rule.priority,
      cells: run.cells.filter(cell => cell.itemId === rule.id).map(cell => ({ ...cell, applicable: true })) })));
    const methodPlan = designMethodPlanEnabled(version);
    if (methodPlan) {
      const { required, blockers } = designMethodsState(version, run, entry);
      if (blockers.some(method => method.status === 'failed')) run.verdict = 'failed';
      else if (blockers.length && run.verdict !== 'failed') run.verdict = 'needs_evidence';
      else if (!rules.length && required.length) run.verdict = 'passed';
    }
    if (proof || !methodPlan && designVisualRequired(version, run)) {
      const visual = designVisualSummary(version, run);
      if (visual.failed) run.verdict = 'failed';
      else if (visual.remaining && run.verdict !== 'failed') run.verdict = 'needs_evidence';
    }
    if (proof) {
      if (proof.invalid) run.verdict = 'failed';
      else if ((proof.captured !== proof.total || proof.reviewed !== proof.total) && run.verdict !== 'failed') {
        run.verdict = 'needs_evidence';
      }
    }
  }

  async publishFramework(projectId: string, actor: DesignActor, value: unknown) {
    const input = designRecord(value, '发布框架');
    if (input.type !== 'framework.publish') return invalidDesign('请提交框架发布请求');
    const requestId = designId(input.requestId, '请求编号');
    return this.withFrameworkLocks([projectId], () =>
      this.mutate(projectId, actor, requestId, input, context => this.framework('framework.publish', input, context)),
    );
  }

  private frameworkGovernanceCommand(
    type: 'framework.governance.tier' | 'framework.governance.bind' | 'framework.proposal.create' | 'framework.proposal.status' | 'framework.custom.board',
    input: Record<string, unknown>,
    { projectId, actor, state, now }: Context,
  ): Update {
    const stamp = now.slice(5, 16).replace('T', ' ');
    if (type === 'framework.governance.tier') {
      designRecord(input, '切换框架约束等级', ['type', 'requestId', 'tier', 'bindingId']);
      const tier = parseGovernanceTier(input.tier);
      const bindingId = input.bindingId === undefined ? 'bind-framework-studio' : designId(input.bindingId, '约束绑定编号');
      const governance = currentGovernance(state);
      governance.activeTier = tier;
      const tierMeta = GOVERNANCE_TIERS.find(item => item.id === tier)!;
      governance.bindings = governance.bindings.map(binding => binding.id !== bindingId ? binding : {
        ...binding,
        tier,
        parallelFrameworks: tier === 'loose' ? binding.parallelFrameworks : [],
        gateSummary: `当前【${tierMeta.name}】模式 · ${tierMeta.gatePolicy}`,
        updatedAt: stamp,
        owner: actor.label,
      });
      return { result: { type, id: tier }, changes: { frameworkGovernance: governance } };
    }
    if (type === 'framework.governance.bind') {
      designRecord(input, '保存框架约束绑定', [
        'type', 'requestId', 'id', 'targetType', 'systemLabel', 'moduleName', 'title', 'designId',
        'versionLabel', 'tier', 'primaryFramework', 'primaryVersion', 'parallelFrameworks', 'supplements', 'refactorScope', 'gateSummary',
      ]);
      const tier = parseGovernanceTier(input.tier);
      const targetType = input.targetType === '模块' || input.targetType === '稿件' ? input.targetType : invalidDesign('绑定对象类型须为模块或稿件');
      const primaryFramework = designId(input.primaryFramework, '主框架编号');
      const primaryVersion = input.primaryVersion === undefined ? 1 : number(input.primaryVersion, '主框架版本', 999);
      const parallelFrameworks = input.parallelFrameworks === undefined ? [] : (() => {
        if (!Array.isArray(input.parallelFrameworks) || input.parallelFrameworks.length > 8) return invalidDesign('并行框架最多 8 套');
        return [...new Set(input.parallelFrameworks.map(fw => designId(fw, '并行框架编号')).filter(fw => fw !== primaryFramework))];
      })();
      if (tier !== 'loose' && parallelFrameworks.length > 0) {
        invalidDesign('仅宽松模式允许绑定多套并行框架');
      }
      const supplements = input.supplements === undefined ? [] : (() => {
        if (!Array.isArray(input.supplements) || input.supplements.length > 20) return invalidDesign('模块增补项最多 20 条');
        return input.supplements.map(item => planningText(item, '模块增补说明', 300));
      })();
      if (tier === 'strict' && supplements.length > 0) {
        invalidDesign('严格模式不允许私自登记模块增补项，请改走补充框架提议');
      }
      const tierMeta = GOVERNANCE_TIERS.find(item => item.id === tier)!;
      const binding: ModuleGovernanceBinding = {
        id: input.id === undefined ? `bind-${randomUUID().slice(0, 8)}` : designId(input.id, '约束绑定编号'),
        targetType,
        systemLabel: planningText(input.systemLabel ?? 'CDS', '所属系统标签', 40),
        moduleName: planningText(input.moduleName, '模块或稿件路径', 120),
        title: planningText(input.title, '职责标题', 180),
        ...(input.designId === undefined ? {} : { designId: designId(input.designId, '关联稿件编号') }),
        versionLabel: planningText(input.versionLabel ?? 'V1 · 当前生效', '版本标签', 60),
        tier,
        primaryFramework,
        primaryVersion,
        parallelFrameworks,
        supplements,
        ...(input.refactorScope === undefined ? {} : { refactorScope: planningText(input.refactorScope, '重构范围说明', 400) }),
        gateSummary: optionalText(input.gateSummary, '门禁结论', 300) ?? `【${tierMeta.name}】模式 · ${tierMeta.gatePolicy}`,
        updatedAt: stamp,
        owner: actor.label,
      };
      const governance = currentGovernance(state);
      replace(governance.bindings, binding);
      return { result: { type, id: binding.id, frameworkId: primaryFramework }, changes: { frameworkGovernance: governance } };
    }
    if (type === 'framework.proposal.create') {
      designRecord(input, '提交补充框架提议', [
        'type', 'requestId', 'frameworkId', 'pillar', 'title', 'fromDesign', 'fromTier', 'targetVersion', 'summary', 'customBoard',
      ]);
      const frameworkId = designId(input.frameworkId, '目标框架编号');
      const fromTier = input.fromTier === undefined ? 'strict' : parseGovernanceTier(input.fromTier);
      const customBoard = input.customBoard === undefined ? undefined : parseCustomFrameworkBoard(input.customBoard);
      const governance = currentGovernance(state);
      const nextIndex = 101 + governance.proposals.length;
      const id = governance.proposals.some(p => p.id === `FWP-${nextIndex}`)
        ? `FWP-${randomUUID().slice(0, 6).toUpperCase()}`
        : `FWP-${nextIndex}`;
      const proposal: FrameworkProposalItem = {
        id,
        frameworkId,
        pillar: planningText(input.pillar ?? (customBoard ? `${customBoard.no} ${customBoard.shortTitle}` : '03 组件规范'), '目标画板分栏', 80),
        title: planningText(input.title, '提议标题', 160),
        fromDesign: planningText(input.fromDesign ?? '当前工作台', '来源稿件或模块', 120),
        fromTier,
        author: actor.label,
        createdAt: stamp,
        status: 'pending',
        targetVersion: planningText(input.targetVersion ?? '下一修订版', '目标合入版本', 40),
        summary: planningText(input.summary, '提议说明与复用场景', 1000),
        ...(customBoard ? { customBoard } : {}),
      };
      governance.proposals = [proposal, ...governance.proposals];
      return { result: { type, id, frameworkId }, changes: { frameworkGovernance: governance } };
    }
    if (type === 'framework.proposal.status') {
      designRecord(input, '更新框架提议状态', ['type', 'requestId', 'proposalId', 'status']);
      const proposalId = designId(input.proposalId, '提议编号');
      const status = input.status;
      if (status !== 'pending' && status !== 'accepted' && status !== 'merged') {
        return invalidDesign('提议状态须为 pending、accepted 或 merged');
      }
      const governance = currentGovernance(state);
      const found = governance.proposals.find(item => item.id === proposalId) ?? missing('未找到该框架补充提议');
      found.status = status;
      return { result: { type, id: proposalId, frameworkId: found.frameworkId }, changes: { frameworkGovernance: governance } };
    }
    // framework.custom.board：在线为特殊框架追加/更新/移除 05+ 自定义扩展画板或豁免不适用的标准小节
    designRecord(input, '更新特殊框架自定义画板', ['type', 'requestId', 'frameworkId', 'baseVersion', 'board', 'removeNo', 'disabledSections']);
    const frameworkId = designId(input.frameworkId, '框架编号');
    const baseVersion = input.baseVersion === undefined ? undefined : number(input.baseVersion, '基准框架版本', 999);
    const board = input.board === undefined ? undefined : parseCustomFrameworkBoard(input.board);
    const removeNo = input.removeNo === undefined ? undefined : planningText(input.removeNo, '移除画板编号', 8);
    const disabledSections = input.disabledSections === undefined ? undefined : (() => {
      const record = designRecord(input.disabledSections, '豁免标准小节清单');
      const entries = Object.entries(record);
      if (entries.length > 32) invalidDesign('豁免小节最多 32 项');
      return Object.fromEntries(entries.map(([key, reason]) => [
        planningText(key, '豁免小节标识', 80),
        planningText(reason, '豁免理由', 300),
      ]));
    })();
    if (!board && !removeNo && !disabledSections) {
      invalidDesign('请提供要保存的自定义画板、要移除的画板编号或豁免小节清单');
    }
    const existing = state.frameworks.get(frameworkId);
    const builtin = BUILTIN_FRAMEWORK_PROFILES[frameworkId];
    if (!existing && !builtin) missing('当前项目没有该框架');
    const latest = existing?.versions.at(-1);
    if (baseVersion !== undefined && (latest?.version ?? 0) !== baseVersion) {
      conflict('当前查看的是历史框架版本，请切换到最新版本后再编辑扩展画板');
    }
    const resolved = structuredClone(
      existing && latest
        ? resolveFrameworkProfile(existing, latest)
        : builtin!,
    );
    let nextBoards = [...(resolved.customBoards ?? [])];
    if (removeNo) nextBoards = nextBoards.filter(item => item.no !== removeNo);
    if (board) {
      const idx = nextBoards.findIndex(item => item.no === board.no);
      if (idx < 0) nextBoards.push(board);
      else nextBoards[idx] = board;
      nextBoards.sort((a, b) => a.no.localeCompare(b.no));
    }
    const nextDisabled = disabledSections !== undefined ? disabledSections : resolved.disabledSections;
    resolved.customBoards = nextBoards.length ? nextBoards : undefined;
    resolved.disabledSections = nextDisabled && Object.keys(nextDisabled).length ? nextDisabled : undefined;
    resolved.customPermission = resolved.customPermission ?? {
      allowCustomBoards: true,
      allowSectionExemption: true,
      customScopeNote: '已启用特殊框架自定义扩展权限（05+ 专属画板与标准小节显式豁免）。',
    };
    const {
      customBoards: _staleBoards,
      disabledSections: _staleDisabled,
      ...restTokens
    } = latest?.material.tokens ?? {};
    const hasProfileInLatest = Boolean(
      latest?.material.tokens?.profile &&
        typeof latest.material.tokens.profile === 'object' &&
        !Array.isArray(latest.material.tokens.profile),
    );
    const nextTokens =
      !existing || hasProfileInLatest
        ? { ...restTokens, profile: resolved }
        : {
            ...restTokens,
            ...(nextBoards.length ? { customBoards: nextBoards } : {}),
            ...(nextDisabled && Object.keys(nextDisabled).length ? { disabledSections: nextDisabled } : {}),
          };
    if (JSON.stringify(nextTokens).length > 600_000) invalidDesign('设计令牌超过字数限制');
    const note = board
      ? `更新自定义扩展画板 ${board.no} · ${board.shortTitle}`
      : removeNo
        ? `移除自定义扩展画板 ${removeNo}`
        : '更新特殊框架小节豁免清单';
    const nextVersion = (latest?.version ?? 0) + 1;
    const nextCharter: DesignFrameworkCharter | undefined = latest?.charter
      ? { ...latest.charter, status: 'draft' }
      : builtin
        ? {
            status: 'draft',
            intent: builtin.charterSummary.intent,
            problems: [...builtin.charterSummary.problems],
            nonGoals: [...builtin.charterSummary.nonGoals],
            scope: {
              system: builtin.systemName,
              modules: [builtin.charterSummary.scopeText],
            },
            owner: builtin.charterSummary.owner,
          }
        : undefined;
    const appendedRevision = {
      version: nextVersion,
      title: latest?.title ?? builtin!.displayTitle,
      sourceCommit: latest?.sourceCommit ?? '0000000000000000000000000000000000000000',
      sourceVerification: 'declared' as const,
      at: now,
      by: actor.id,
      note,
      material: { ...(latest?.material ?? {}), tokens: nextTokens },
      ...(nextCharter ? { charter: nextCharter } : {}),
      adoption: null,
    };
    const updatedFramework: DesignFramework = {
      id: frameworkId,
      projectId,
      versions: [...(existing?.versions ?? []), appendedRevision],
    };
    return {
      result: { type, frameworkId, version: appendedRevision.version, id: board?.no ?? removeNo ?? frameworkId },
      changes: { framework: updatedFramework },
    };
  }

  private adoptFramework(input: Record<string, unknown>, { actor, state, now }: Context): Update {
    review(actor);
    designRecord(input, '采用框架', ['type', 'requestId', 'frameworkId', 'version']);
    const id = designId(input.frameworkId, '框架编号');
    const version = number(input.version, '框架版本');
    const framework = state.frameworks.get(id) ?? missing('当前项目没有该框架');
    const latest = framework.versions.at(-1)!;
    if (latest.version !== version) conflict('框架已经变化，请重新核对最新版本后采用');
    if (latest.adoption !== null) conflict('请选择待采用的框架版本');
    const revision = { ...latest, adoption: { at: now, by: actor.id },
      ...(latest.charter ? { charter: { ...latest.charter, status: 'adopted' as const } } : {}) };
    return { result: { type: 'framework.adopt', frameworkId: id, version },
      changes: { framework: { ...framework, versions: [...framework.versions.slice(0, -1), revision] } } };
  }

  private assertFrameworkRemovable(id: string, state: WorkspaceState): DesignFramework {
    const existing = state.frameworks.get(id) ?? missing('当前项目没有该框架');
    if (frameworkInUse(id, undefined, state.designs.values())
      || [...state.designs.values()].some(entry => entry.versions.some(v => v.framework === id))) {
      conflict('当前项目仍有设计稿引用该框架，请先解绑后再迁移或移除');
    }
    if ([...state.systems.values()].some(sys => sys.framework === id || sys.modules.some(m => m.framework === id))) {
      conflict('当前项目仍有系统或模块默认绑定该框架，请先解绑后再迁移或移除');
    }
    return existing;
  }

  private removeFrameworkChanges(id: string, state: WorkspaceState): Changes {
    const governance = state.frameworkGovernance ? structuredClone(state.frameworkGovernance) : undefined;
    let governanceChanged = false;
    if (governance) {
      const beforeBindings = governance.bindings.length;
      governance.bindings = governance.bindings
        .filter(b => b.primaryFramework !== id)
        .map(b => {
          const nextParallel = b.parallelFrameworks.filter(pf => pf !== id);
          if (nextParallel.length !== b.parallelFrameworks.length) governanceChanged = true;
          return { ...b, parallelFrameworks: nextParallel };
        });
      if (governance.bindings.length !== beforeBindings) governanceChanged = true;
      const beforeProposals = governance.proposals.length;
      governance.proposals = governance.proposals.filter(p => p.frameworkId !== id);
      if (governance.proposals.length !== beforeProposals) governanceChanged = true;
    }
    return {
      frameworkRemoved: id,
      ...(governanceChanged && governance ? { frameworkGovernance: governance } : {}),
    };
  }

  private deleteFramework(input: Record<string, unknown>, { actor, state }: Context): Update {
    review(actor);
    designRecord(input, '移除项目框架', ['type', 'requestId', 'frameworkId']);
    const id = designId(input.frameworkId, '框架编号');
    const existing = this.assertFrameworkRemovable(id, state);
    return {
      result: { type: 'framework.delete', frameworkId: existing.id },
      changes: this.removeFrameworkChanges(existing.id, state),
    };
  }

  async moveFramework(
    projectId: string,
    actor: DesignActor,
    targetProjectId: string,
    targetActor: DesignActor,
    value: unknown,
  ): Promise<Receipt> {
    requireProjectRead(actor);
    write(actor);
    review(actor);
    requireProjectRead(targetActor);
    write(targetActor);
    review(targetActor);

    const input = designRecord(value, '迁移项目框架', ['type', 'requestId', 'frameworkId', 'targetProjectId']);
    if (input.type !== 'framework.move') return invalidDesign('请提交框架迁移请求');
    const requestId = designId(input.requestId, '请求编号');
    const id = designId(input.frameworkId, '框架编号');
    if (targetProjectId === projectId) return invalidDesign('目标项目不能与当前项目相同');

    const key = designDigest(JSON.stringify([actor.kind, actor.id, requestId]));
    const fingerprint = designDigest(stableJson(input));

    return this.withFrameworkLocks([projectId, targetProjectId], async () => {
      const preSource = await this.load(projectId);
      const former = preSource.requests.get(key);
      if (former) {
        if (former.fingerprint !== fingerprint) conflict('同一请求编号已经用于不同的内容');
        return { projectId, reused: true, result: former.result };
      }
      const existing = this.assertFrameworkRemovable(id, preSource);
      const sourceVersionsSnapshot = stableJson(existing.versions);
      const migratedVersions = structuredClone(existing.versions).map(rev => {
        let nextRev = rev.from
          ? { ...rev, from: { ...rev.from, projectId: rev.from.projectId ?? projectId } }
          : rev;
        if (nextRev.charter?.example) {
          const { example: _drop, ...restCharter } = nextRev.charter;
          nextRev = { ...nextRev, charter: restCharter };
        }
        return nextRev;
      });
      const targetKey = designDigest(
        JSON.stringify(['move-target', projectId, actor.kind, actor.id, requestId]),
      );

      // 1. 双项目框架锁保护下，在目标项目校验无同名框架（仅允许同一 requestId 中断重试续接）并写入全部修订历史
      let targetCommitted = false;
      for (let attempt = 0; attempt < 8; attempt++) {
        const targetState = await this.load(targetProjectId);
        const targetExisting = targetState.frameworks.get(id);
        const priorTargetReq = targetState.requests.get(targetKey);
        if (priorTargetReq) {
          if (
            priorTargetReq.fingerprint !== fingerprint ||
            !targetExisting ||
            stableJson(targetExisting.versions) !== stableJson(migratedVersions)
          ) {
            conflict('同一迁移请求编号在目标项目状态不一致，请更换请求编号后核对重试');
          }
          targetCommitted = true;
          break;
        }
        if (targetExisting) {
          conflict('目标项目已存在同名框架，请先核对后再迁移');
        }
        const targetResult = {
          type: 'framework.move',
          frameworkId: id,
          targetProjectId,
          version: migratedVersions.at(-1)?.version,
        };
        if (
          await this.store.append({
            projectId: targetProjectId,
            revision: targetState.revision + 1,
            framework: { id, projectId: targetProjectId, versions: migratedVersions },
            request: { key: targetKey, fingerprint, result: targetResult },
          })
        ) {
          targetCommitted = true;
          break;
        }
      }
      if (!targetCommitted) {
        return rejectPlanning(503, 'design_conflict', '目标项目正在并发更新，请沿用原请求编号重试');
      }

      // 2. 目标项目确认完整落盘且仍持有双项目框架锁期间，从源项目移除并清理关联治理台账
      return this.mutate(projectId, actor, requestId, input, ({ state }) => {
        const srcExisting = this.assertFrameworkRemovable(id, state);
        if (stableJson(srcExisting.versions) !== sourceVersionsSnapshot) {
          conflict('迁移期间源项目框架版本已发生变化，为防丢失新版本已中止删除源框架，请核对后重试');
        }
        return {
          result: {
            type: 'framework.move',
            frameworkId: srcExisting.id,
            targetProjectId,
            version: srcExisting.versions.at(-1)?.version,
          },
          changes: this.removeFrameworkChanges(srcExisting.id, state),
        };
      });
    });
  }

  private async framework(type: 'framework.publish' | 'framework.import' | 'framework.extract',
    input: Record<string, unknown>, { projectId, actor, state, now }: Context): Promise<Update> {
    if (type !== 'framework.publish') review(actor);
    const fromMaterial = type !== 'framework.extract';
    const id = designId(input.frameworkId, '框架编号');
    const previous = state.frameworks.get(id);
    const current = previous?.versions.at(-1);
    if (input.expectedVersion !== (current?.version ?? 0)) conflict('框架已经变化，请重新读取当前版本');
    const sourcePath = input.sourcePath === undefined ? undefined : designSourcePath(input.sourcePath);
    const note = optionalText(input.note, '框架变更说明', 1000);
    let material: DesignMaterial;
    let from: { designId: string; version: number } | undefined;
    let sourceCommit: string;
    let derivedTitle: string | undefined;
    let charter = current?.charter;
    const resolutions: FrameworkResolutions = {};
    if (fromMaterial) {
      designRecord(input, '框架材料提交', ['type', 'requestId', 'frameworkId', 'expectedVersion', 'sourceCommit', 'sourcePath', 'title', 'material', 'charter', 'note']);
      material = parseMaterial(input.material);
      sourceCommit = designCommit(input.sourceCommit);
      if (input.charter !== undefined) charter = parseFrameworkCharter(input.charter);
    } else {
      designRecord(input, '提取框架', ['type', 'requestId', 'frameworkId', 'expectedVersion', 'sourceCommit', 'sourcePath', 'title', 'designId', 'version', 'keys', 'resolutions', 'note']);
      const designIdValue = designId(input.designId, '稿件编号');
      const design = state.designs.get(designIdValue) ?? missing('该稿件不存在');
      const version = versionOf(design, input.version);
      if (design.frozen !== version.version) conflict('只能提取定稿版本');
      sourceCommit = input.sourceCommit === undefined ? version.sourceCommit : designCommit(input.sourceCommit);
      derivedTitle = `${version.title.slice(0, 140)}框架`;
      const keys = input.keys ?? designMaterialKeys;
      if (!Array.isArray(keys) || !keys.length || keys.some(key => !designMaterialKeys.some(item => item === key))) return invalidDesign('请选择要提取的令牌、组件、规则或骨架');
      const candidates = frameworkMaterialCandidates(version.spec, current?.material);
      const conflicts = candidates.filter(row => row.state === 'conflict').map(row => row.key);
      const choices = input.resolutions === undefined ? {} : designRecord(input.resolutions, '候选冲突选择', conflicts);
      for (const key of conflicts) {
        const choice = choices[key];
        if (choice === undefined) continue;
        if (choice !== 'keep' && choice !== 'adopt') return invalidDesign('请选择保留现有或采用候选');
        if (choice === 'adopt' && !keys.includes(key)) return invalidDesign('选择采用的冲突项必须包含在本次材料里');
        resolutions[key] = choice;
      }
      if ((frameworkInUse(id, current, state.designs.values())
        || (current?.adoption === null && adoptedFrameworkVersion(previous) !== undefined))
        && conflicts.some(key => !resolutions[key])) {
        conflict('框架正在使用，请逐项确认保留现有或采用候选');
      }
      material = { ...current?.material };
      const selected = candidates.filter(({ key, state }) => state !== 'same' && keys.includes(key) && resolutions[key] !== 'keep');
      if (!selected.length) conflict('勾选的条目已存在，或稿件没有这些材料');
      for (const { key } of selected) {
        Object.assign(material, { [key]: version.spec[key] });
      }
      from = { designId: designIdValue, version: version.version };
      if (!current) charter = draftCharter(projectId, version);
    }
    if (previous?.versions.some(version => version.sourceCommit === sourceCommit
      && (input.sourceCommit !== undefined || stableJson(version.material) === stableJson(material)))) {
      conflict('该框架已经导入过此提交');
    }
    if (!designMaterialKeys.some(key => material[key] !== undefined)) invalidDesign('框架至少需要一种设计材料');
    const version = (current?.version ?? 0) + 1;
    const title = planningText(input.title === undefined ? current?.title ?? derivedTitle : input.title, '框架名称', 150);
    const archive = sourcePath && await this.deps.sourcePackage?.(projectId, sourceCommit, sourcePath);
    if (archive) {
      let reference: Awaited<ReturnType<typeof readDesignFrameworkSource>>;
      try { reference = await readDesignFrameworkSource(archive); }
      catch { return conflict('项目 Git 中的目录缺少可读取的框架材料'); }
      const normalize = (spec: DesignMaterial) => stableJson(Object.fromEntries(Object.entries(spec).map(([key, value]) =>
        [key, typeof value === 'string' ? value.replace(/\r\n/g, '\n').trim() : value])));
      if (normalize(reference.material) !== normalize(material)) conflict('框架材料与项目 Git 中的提交和目录不一致');
      if (fromMaterial) {
        if (input.charter !== undefined && stableJson(reference.charter) !== stableJson(charter)) {
          conflict('框架初衷与范围和项目 Git 中的文件不一致');
        }
        if (reference.charter) charter = reference.charter;
      }
    }
    const exampleRef = charter?.example;
    if (exampleRef) {
      const example = state.designs.get(exampleRef.designId);
      if (!example?.versions.some(row => row.version === exampleRef.version)) missing('当前项目没有该示意稿版本');
    }
    if (type === 'framework.publish') {
      // Preserve the pending state when an older service reads this revision after rollback.
      charter = { ...(charter ?? { intent: '设计初衷待补充', problems: [], nonGoals: [],
        scope: { system: projectId, modules: [] }, owner: '待指定' }), status: 'draft' };
    }
    const revision = { version, title, sourceCommit, sourcePath, sourceVerification: archive ? 'git' as const : 'declared' as const,
      at: now, by: actor.id, from, material, note, ...(charter ? { charter } : {}),
      ...(type === 'framework.publish' || (type === 'framework.extract' && current?.adoption === null) ? { adoption: null } : {}),
      ...(Object.keys(resolutions).length ? { resolutions } : {}) };
    return { result: { type, frameworkId: id, version },
      changes: { framework: { id, projectId, versions: [...(previous?.versions ?? []), revision] } } };
  }

  private libraryOrganizationCommand(
    type: 'folder.create' | 'folder.rename' | 'folder.dissolve' | 'team.create' | 'team.rename' | 'team.delete',
    input: Record<string, unknown>,
    { actor, state, now }: Context,
  ): Update {
    const current: DesignLibraryOrganization = state.libraryOrganization
      ? structuredClone(state.libraryOrganization)
      : {};
    const folders = [...(current.folders ?? [])];
    const teams: DesignTeamGroup[] = [...(current.teams ?? [])];
    const aliases: Record<string, string | null> = { ...(current.folderAliases ?? {}) };
    const pinnedDesignOverrides: Record<string, string | null> = {};
    const reclaimFolderAlias = (folderName: string, skipIfMappedTo?: string) => {
      if (!Object.hasOwn(aliases, folderName)) return;
      const mapped = aliases[folderName];
      if (mapped !== folderName && (skipIfMappedTo === undefined || mapped !== skipIfMappedTo)) {
        for (const entry of state.designs.values()) {
          if (entry.scope || entry.groupOverride === null) continue;
          const rawGroup = (entry.groupOverride ?? entry.versions.at(-1)?.group)?.trim();
          if (rawGroup === folderName) {
            pinnedDesignOverrides[entry.id] = mapped ?? null;
          }
        }
      }
      delete aliases[folderName];
    };

    if (type === 'folder.create') {
      const name = planningText(input.name, '文件夹名称', 80).trim();
      if (!name || name === '未分组') invalidDesign('请输入有效的文件夹名称');
      if (folders.length >= 80 && !folders.includes(name)) conflict('单项目自定义文件夹数量已达上限');
      reclaimFolderAlias(name);
      if (!folders.includes(name)) folders.push(name);
    } else if (type === 'folder.rename') {
      const fromGroup = planningText(input.fromGroup ?? input.from, '原文件夹名称', 80).trim();
      const toGroup = planningText(input.toGroup ?? input.to, '新文件夹名称', 80).trim();
      if (!fromGroup || !toGroup || toGroup === '未分组') invalidDesign('请输入有效的新文件夹名称');
      if (fromGroup !== toGroup) {
        reclaimFolderAlias(toGroup, fromGroup);
        const idx = folders.indexOf(fromGroup);
        if (idx >= 0) {
          if (folders.includes(toGroup)) folders.splice(idx, 1);
          else folders[idx] = toGroup;
        } else if (!folders.includes(toGroup)) {
          folders.push(toGroup);
        }
        aliases[fromGroup] = toGroup;
        for (const [k, v] of Object.entries(aliases)) {
          if (v === fromGroup) aliases[k] = toGroup;
        }
        if (aliases[toGroup] === toGroup || aliases[toGroup] === null) {
          delete aliases[toGroup];
        }
      }
    } else if (type === 'folder.dissolve') {
      const group = planningText(input.group ?? input.name, '文件夹名称', 80).trim();
      if (!group) invalidDesign('请指定要移出解散的文件夹');
      const nextFolders = folders.filter(item => item !== group);
      folders.length = 0;
      folders.push(...nextFolders);
      for (const entry of state.designs.values()) {
        if (entry.scope || entry.groupOverride === null) continue;
        const rawGroup = (entry.groupOverride ?? entry.versions.at(-1)?.group)?.trim();
        if (!rawGroup) continue;
        const effectiveGroup = Object.hasOwn(aliases, rawGroup) ? aliases[rawGroup] : rawGroup;
        if (effectiveGroup === group) {
          pinnedDesignOverrides[entry.id] = null;
        }
      }
      aliases[group] = null;
      for (const [k, v] of Object.entries(aliases)) {
        if (v === group) aliases[k] = null;
      }
    } else if (type === 'team.create') {
      const label = planningText(input.label, '团队名称', 60).trim();
      if (!label) invalidDesign('请输入有效的团队名称');
      if (teams.length >= 40) conflict('单项目团队空间数量已达上限');
      const rawId = typeof input.teamId === 'string' && input.teamId.trim()
        ? input.teamId.trim().toLowerCase().replace(/[^a-z0-9_-]/g, '-').slice(0, 48)
        : `team-${randomUUID().slice(0, 6).toLowerCase()}`;
      const id = rawId || `team-${randomUUID().slice(0, 6).toLowerCase()}`;
      if (teams.some(t => t.id === id || t.label === label)) conflict('同名或同编号的团队已存在');
      teams.push({ id, label, createdBy: actor.id, createdAt: now });
      return {
        result: { type, id },
        changes: {
          libraryOrganization: {
            ...(folders.length ? { folders } : {}),
            ...(teams.length ? { teams } : {}),
            ...(Object.keys(aliases).length ? { folderAliases: aliases } : {}),
          },
        },
      };
    } else if (type === 'team.rename') {
      const teamId = planningText(input.teamId, '团队编号', 60).trim();
      const label = planningText(input.label, '团队新名称', 60).trim();
      const target = teams.find(t => t.id === teamId);
      if (!target) missing('未找到要重命名的团队空间');
      if (teams.some(t => t.id !== teamId && t.label === label)) conflict('同名团队已存在');
      target!.label = label;
    } else if (type === 'team.delete') {
      const teamId = planningText(input.teamId, '团队编号', 60).trim();
      const idx = teams.findIndex(t => t.id === teamId);
      if (idx >= 0) teams.splice(idx, 1);
    }

    return {
      result: { type },
      changes: {
        libraryOrganization: {
          ...(folders.length ? { folders } : {}),
          ...(teams.length ? { teams } : {}),
          ...(Object.keys(aliases).length ? { folderAliases: aliases } : {}),
        },
        ...(Object.keys(pinnedDesignOverrides).length ? { designGroupOverrides: pinnedDesignOverrides } : {}),
      },
    };
  }

  private moveDesignFolderCommand(input: Record<string, unknown>, { actor, state }: Context): Update {
    const id = designId(input.designId, '稿件编号');
    const entry = state.designs.get(id) ?? missing('该稿件不存在');
    if (entry.readOnlyDemo) forbidden('只读演示稿件不可移动');
    if (input.scope !== undefined && input.scope !== null) {
      if (!actor.steward) forbidden('请由项目管理者调整正式模块归属');
      const scope = parseDesignScope(input.scope);
      validateScope(state, scope);
      return {
        result: { type: 'design.folder.move', designId: id },
        changes: { design: { id, scope, groupOverride: null } },
      };
    }
    if (entry.scope && !actor.steward) {
      forbidden('请由项目管理者调整已绑定正式模块的稿件归属');
    }
    const rawGroup = typeof input.group === 'string' ? input.group.trim() : '';
    if (!rawGroup || rawGroup === '未分组') {
      return {
        result: { type: 'design.folder.move', designId: id },
        changes: { design: { id, scopeCleared: true, groupOverride: null } },
      };
    }
    const targetGroup = planningText(rawGroup, '目标文件夹', 80);
    const currentOrg = state.libraryOrganization ? structuredClone(state.libraryOrganization) : {};
    const folders = [...(currentOrg.folders ?? [])];
    const aliases: Record<string, string | null> = { ...(currentOrg.folderAliases ?? {}) };
    const pinnedDesignOverrides: Record<string, string | null> = {};
    let orgMutated = false;
    if (!folders.includes(targetGroup)) {
      folders.push(targetGroup);
      orgMutated = true;
    }
    if (Object.hasOwn(aliases, targetGroup)) {
      const mapped = aliases[targetGroup];
      if (mapped !== targetGroup) {
        for (const d of state.designs.values()) {
          if (d.id === id || d.scope || d.groupOverride === null) continue;
          const dRawGroup = (d.groupOverride ?? d.versions.at(-1)?.group)?.trim();
          if (dRawGroup === targetGroup) {
            pinnedDesignOverrides[d.id] = mapped ?? null;
          }
        }
      }
      delete aliases[targetGroup];
      orgMutated = true;
    }
    return {
      result: { type: 'design.folder.move', designId: id },
      changes: {
        design: { id, scopeCleared: true, groupOverride: targetGroup },
        ...(Object.keys(pinnedDesignOverrides).length ? { designGroupOverrides: pinnedDesignOverrides } : {}),
        ...(orgMutated
          ? {
              libraryOrganization: {
                ...currentOrg,
                folders,
                ...(Object.keys(aliases).length ? { folderAliases: aliases } : { folderAliases: undefined }),
              },
            }
          : {}),
      },
    };
  }
}

function resolveEffectiveDesignEntryGroup(
  entry: DesignEntry,
  aliases?: Record<string, string | null>,
): string | undefined {
  if (entry.groupOverride === null) return undefined;
  const raw = (entry.groupOverride ?? entry.versions.at(-1)?.group)?.trim();
  if (!raw || raw === '未分组') return undefined;
  if (aliases && Object.hasOwn(aliases, raw)) {
    const mapped = aliases[raw];
    return mapped && mapped !== '未分组' ? mapped : undefined;
  }
  return raw;
}

function collectKnownProjectFolders(state: WorkspaceState): Set<string> {
  const known = new Set<string>();
  const aliases = state.libraryOrganization?.folderAliases;
  for (const folder of state.libraryOrganization?.folders ?? []) {
    if (folder && folder !== '未分组') known.add(folder);
  }
  for (const system of state.systems.values()) {
    for (const mod of system.modules) {
      if (mod.name && mod.name !== '未分组') known.add(mod.name);
    }
  }
  for (const design of state.designs.values()) {
    const g = resolveEffectiveDesignEntryGroup(design, aliases);
    if (g) known.add(g);
  }
  return known;
}
