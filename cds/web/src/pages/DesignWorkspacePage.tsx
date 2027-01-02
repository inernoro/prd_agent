import { DesignRelations } from './design-workspace/DesignRelations';
import { useExperienceReady } from '@/lib/experience-diagnostics';
import { useCallback, useEffect, useRef, useState, type DragEvent as ReactDragEvent, type FormEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { Link, useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Bell, Check, ChevronDown, ChevronLeft, Layers, Link2, Maximize, MoreHorizontal, PanelRightOpen, Upload, X } from 'lucide-react';
import { AppShell, TopBar, Workspace } from '@/components/layout/AppShell';
import { TopBarProjectSwitcher } from '@/components/layout/TopBarProjectSwitcher';
import { resolveScopedProjectId, useGlobalProjectScope } from '@/lib/globalProjectScope';
import { useAllProjectsDesign } from './design-workspace/useAllProjectsDesign';
import { CdsGem } from '@/components/brand/CdsGem';
import { MotionLink, RouteMotionCommit, rememberRouteFocus, setLastReturnedSurfaceCard, useCardOrigin, useCardGroupOrigin } from '@/components/layout/RouteMotion';
import { cardSnapshot } from '@/components/layout/CardVisit';
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { ContentLoading } from '@/components/skeletons/ContentLoading';
import { DesignBoardPresentSkeleton, DesignBoardStudioSkeleton, DesignWorkspaceSkeleton } from '@/components/skeletons/MenuWorkspaceSkeletons';
import { ApiError, apiRequest, apiUrl } from '@/lib/api';
import { requestAgentAccess } from '@/lib/agent-onboarding';
import type { DesignComment, DesignEntry, DesignReviewer, DesignScreen, DesignTheme, DesignUpgrade, DesignVersion, DesignViewerState, DesignWorkspace } from '../../../src/shared/design-workspace';
import { adoptedFrameworkVersion, currentDesignRun, designProgramEvidenceRequired, frameworkInUse, frameworkMaterialCandidates, isDesignRecordDelivery, latestDesignRecordAt, type DesignMaterialKey, type FrameworkResolutions } from '../../../src/shared/design-workspace';
import { workspaceProjects, type PlanningProject, type WorkspaceProjectList, usePlanningRead } from './engineering-planning/planning-ui';
import type { SidePin } from './design-workspace/DesignCanvas';
import { arrangeScreens, DesignDeliverySide, readScreenOrder, saveScreenOrder, type DesignFullView, type ScreenOrder, type SideTab } from './design-workspace/DesignDeliverySide';
import { DesignLegacyDeliverySide } from './design-workspace/DesignLegacyDeliverySide';
import { DesignRationale } from './design-workspace/DesignRationale';
import { DesignNeed, needTrace } from './design-workspace/DesignNeed';
import { DesignRequirementView } from './design-workspace/DesignRequirements';
import { DesignWays } from './design-workspace/DesignWays';
import { DesignControlBar } from './design-workspace/DesignControl';
import { HighlightStrip } from './design-workspace/DesignHighlights';
import { BoardCanvasGlyph, DesignLibrary, designStatusReminderSignature, libraryStatus, type BoardMetaPatch, type LibraryKindFilter } from './design-workspace/DesignLibrary';
import { AgentAssistBar } from './design-workspace/AgentAssistBar';
import type {
  BoardFrameDecisionInput,
  BoardPanelKind,
  BoardSaveStatus,
  BoardShareCreationResult,
  BoardUpdateOptions,
} from './design-workspace/DesignBoardCanvas';
import {
  alignNotesToFrames,
  arrangeBoardFrames,
  attachBoardDesignReferences,
  canActorManageBoardOwnership,
  canActorMutateBoard,
  isDesignBoardLayoutMode,
  isFullBoardSnapshot,
  mergeParsedPortableBoards,
  parseBoardZipBytes,
  parsePortableDcHtml,
  projectBoardSheetView,
  summarizeBoardDeviceHint,
  syncBoardSheetsFromActiveRoot,
  zipContainsDesignManifest,
  type DesignBoardEntry,
  type DesignBoardFrame,
  type DesignBoardLayoutMode,
  type DesignBoardListResponse,
  type ParsedPortableBoard,
} from '../../../src/shared/design-board';
import { DesignShareDialog } from './design-workspace/DesignShareDialog';
import { FrameworkBadge, frameworkTabs } from './design-workspace/DesignFrameworkCards';
import {
  DesignAcceptancePanel, DesignBoardCanvas, DesignBoardCreateDialog, DesignCanvas, DesignDeliveryPanel,
  DesignFrameworkView, DesignRecord, DesignReviewDialog, FrameworkFullscreenCanvas, RecordTimeline, useDesignPanelStatus,
} from './design-workspace/DesignPanels';
import type { BoardGeometryHistoryState } from './design-workspace/DesignBoardCanvas';
import { CopyDesignBuildPrompt, designBuildPrompt, DesignDemoOnboardingTutorial, DesignSkillsMenu, SkillGuide } from './design-workspace/SkillGuide';
import { defaultDesignScreen, designDate, designDetailPath, designFeedbackAwaitsViewer, designPath, designPublisherLabel, designSourceNames, designStatus, effectiveDesignFeedbackAt, emptyDesignViewer, failedBaseline, latestDesign, legacyRequirementGroup, materialNames, openReviews, scopePath, statusNames, type DesignCommand } from './design-workspace/design-ui';
import './engineering-planning/planning.css';
import './design-workspace/design.css';
import './design-workspace/design-v17-delivery.css';
import './design-workspace/design-v18.css';
import './design-workspace/design-v25.css';
import './design-workspace/design-v26-record.css';
import './design-workspace/design-board.css';

const tabs = [['delivery', '交付', '人和智能体'], ['accept', '验收', '人和智能体按规则执行'], ['log', '记录', '操作时自动写入']] as const;
const deliveryQuery = { full: '', part: '', fb: '', file: '', about: '', compare: '' };
type ReviewTarget = { projectId?: string; entryId: string; commentId: string; version: number; sourceVersion: number };
type LargeTarget = { projectId?: string; entryId: string; version: number; screenId?: string };
type ImplementationSwitchNotice = { designId: string; from: number; to: number; upgradeId: string; undoing: boolean };
type DesignWriteResult = { type?: string; designId?: string; frameworkId?: string; version?: number; upgradeId?: string };
const validSha = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

function frameworkVersionPath(project: string, version: DesignVersion) {
  return '/design?' + new URLSearchParams({ project, framework: version.framework!,
    ...(version.frameworkVersion ? { version: String(version.frameworkVersion) } : {}) });
}

function boardStateKey(projectId: string, boardId: string): string {
  return `${projectId}:${boardId}`;
}

export function mergeServerMetaIntoPendingDraft(
  pending: DesignBoardEntry,
  serverBoard: DesignBoardEntry,
  mode: 'put' | 'decide' | 'share' | 'import',
  allowAdvanceRevision = mode === 'put',
): DesignBoardEntry {
  const isProjectedNonActive = Boolean(
    pending.viewedSheetId &&
      serverBoard.activeSheetId &&
      pending.viewedSheetId !== serverBoard.activeSheetId,
  );
  const serverTargetSheet = isProjectedNonActive
    ? serverBoard.sheets?.find(s => s.id === pending.viewedSheetId)
    : undefined;
  const sourceServerFrames = serverTargetSheet ? serverTargetSheet.frames : serverBoard.frames;
  const sourceServerWinner = serverTargetSheet
    ? serverTargetSheet.winnerFrameId
    : serverBoard.winnerFrameId;
  const serverFramesById = new Map(sourceServerFrames.map(f => [f.id, f]));
  const serverFramesByCode = new Map(sourceServerFrames.map(f => [f.code.toLowerCase(), f]));
  const pendingIds = new Set(pending.frames.map(f => f.id));
  const usedCodes = new Set(pending.frames.map(f => f.code.toLowerCase()));
  const baseFrames = pending.frames.map(f => {
    const sf = serverFramesById.get(f.id) ?? serverFramesByCode.get(f.code.toLowerCase());
    if (!sf) return f;
    return mode === 'decide'
      ? { ...f, votes: sf.votes, comments: sf.comments }
      : { ...f, votes: sf.votes ?? f.votes, comments: sf.comments ?? f.comments };
  });
  const appendedFrames =
    mode === 'import'
      ? sourceServerFrames
          .filter(sf => !pendingIds.has(sf.id))
          .map(sf => {
            let uniqueCode = sf.code;
            let seq = 2;
            while (usedCodes.has(uniqueCode.toLowerCase())) {
              uniqueCode = `${sf.code}-${seq}`;
              seq += 1;
            }
            usedCodes.add(uniqueCode.toLowerCase());
            return uniqueCode === sf.code ? sf : { ...sf, code: uniqueCode };
          })
      : [];
  const frames = appendedFrames.length ? [...baseFrames, ...appendedFrames] : baseFrames;
  const mergedVisibility =
    mode === 'decide'
      ? (serverBoard.visibility ?? pending.visibility)
      : (pending.visibility ?? serverBoard.visibility);
  return syncBoardSheetsFromActiveRoot({
    ...pending,
    revision: allowAdvanceRevision ? (serverBoard.revision ?? pending.revision) : pending.revision,
    updatedAt: serverBoard.updatedAt,
    shares: serverBoard.shares,
    ...(pending.topicKey ?? serverBoard.topicKey ? { topicKey: pending.topicKey ?? serverBoard.topicKey } : {}),
    ...(pending.activeSheetId ?? serverBoard.activeSheetId
      ? { activeSheetId: pending.activeSheetId ?? serverBoard.activeSheetId }
      : {}),
    ...(pending.sheets ?? serverBoard.sheets ? { sheets: pending.sheets ?? serverBoard.sheets } : {}),
    ...(mergedVisibility ? { visibility: mergedVisibility } : {}),
    ...(pending.ownerId ?? serverBoard.ownerId ? { ownerId: pending.ownerId ?? serverBoard.ownerId } : {}),
    ...(pending.ownerLabel ?? serverBoard.ownerLabel ? { ownerLabel: pending.ownerLabel ?? serverBoard.ownerLabel } : {}),
    ...(pending.teamId !== undefined ? { teamId: pending.teamId } : serverBoard.teamId ? { teamId: serverBoard.teamId } : {}),
    ...(pending.teamLabel !== undefined ? { teamLabel: pending.teamLabel } : serverBoard.teamLabel ? { teamLabel: serverBoard.teamLabel } : {}),
    ...(serverBoard.versions ?? pending.versions ? { versions: serverBoard.versions ?? pending.versions } : {}),
    ...(mode === 'decide'
      ? {
          winnerFrameId: sourceServerWinner,
          promotedDesignKey: serverBoard.promotedDesignKey,
        }
      : {}),
    frames,
  });
}

const designList = cardSnapshot<{ path: string; projects: WorkspaceProjectList; summary: DesignWorkspace }>();

export function DesignWorkspacePage() {
  const [params, rawSetParams] = useSearchParams();
  const latestParamsRef = useRef(params);
  latestParamsRef.current = params;
  const setParams = useCallback(
    (
      nextInit: URLSearchParams | ((prev: URLSearchParams) => URLSearchParams),
      navigateOpts?: { replace?: boolean },
    ) => {
      const resolved =
        typeof nextInit === 'function' ? nextInit(latestParamsRef.current) : nextInit;
      if (resolved === latestParamsRef.current) return;
      latestParamsRef.current = resolved;
      rawSetParams(resolved, navigateOpts);
    },
    [rawSetParams],
  );
  const { key: locationKey, hash } = useLocation();
  const [reload, refresh] = useState(0);
  const [controlRevision, refreshControl] = useState(0);
  const refreshWorkspace = useCallback(() => refresh(value => value + 1), []);
  const [openGallery, setOpenGallery] = useState<string>();
  const [busy, setBusy] = useState(false);
  const writing = useRef(false);
  const [issue, setIssue] = useState('');
  const [notice, setNotice] = useState('');
  const [switchNotice, setSwitchNotice] = useState<ImplementationSwitchNotice>();
  const switchNoticeRef = useRef<HTMLParagraphElement>(null);
  const [canvasTheme, setCanvasTheme] = useState<DesignTheme>(() =>
    document.documentElement.dataset.theme === 'dark' ? 'dark' : 'light');
  const [upload, setUpload] = useState(false);
  const [assignReviewers, setAssignReviewers] = useState<string>();
  const [extract, setExtract] = useState(false);
  const [freezeTarget, setFreezeTarget] = useState<{ id: string; version: number; expectedUpgradeId?: string }>();
  const [freezeReason, setFreezeReason] = useState('');
  const [cancelUpgrade, setCancelUpgrade] = useState<{ id: string; entryId: string }>();
  const [cancelReason, setCancelReason] = useState('');
  const [selectedScene, setScene] = useState<{ draft: string; screen?: DesignScreen }>();
  const [screenOrder, setScreenOrder] = useState(readScreenOrder);
  const [allSideScreens, setAllSideScreens] = useState('');
  const changeScreenOrder = (value: ScreenOrder) => { setScreenOrder(value); saveScreenOrder(value); };
  const [unfreezeTarget, setUnfreeze] = useState<{ id: string; version: number }>();
  const [share, setShare] = useState(false);
  const [review, setReview] = useState<ReviewTarget>();
  const [large, setLarge] = useState<LargeTarget>();
  const returnFocus = useRef<HTMLElement | null>(null);
  const deliveryReturn = useRef<{ designId: string; version: number; origin: string; fields: Record<string, string> }>();
  const pending = useRef<{ key: string; id: string }>();
  const mode = params.get('mode') === 'list' ? 'list' : 'cards';
  const viewParam = params.get('view') ?? '';
  const group = params.get('group') ?? '';
  const tag = params.get('tag') ?? '';
  const system = params.get('system') ?? '';
  const module = params.get('module') ?? '';
  const team = params.get('team') ?? '';
  const focus = params.get('focus') ?? '';
  const search = params.get('q') ?? '';
  const status = libraryStatus(params.get('status') ?? params.get('filter'));
  const frameworkId = params.get('framework');
  const libraryFilter = viewParam === 'library' || viewParam === 'all' || viewParam === 'folders' || Boolean((group || tag || status || search || team || focus) && !params.has('tab') && !params.has('version'));
  const frameworkFilter = params.get('frameworkFilter') || (libraryFilter ? frameworkId : null) || '';
  const panels = useDesignPanelStatus(params, libraryFilter);
  const query = { search, group, tag, status, system, module, framework: frameworkFilter, view: viewParam, team, focus };

  const rawNavigate = useNavigate();
  const globalProjectScope = useGlobalProjectScope();
  const previousList = designList.usePrevious();
  const projects = usePlanningRead<WorkspaceProjectList>('/api/projects?view=workspace-picker', 0, previousList?.projects);
  const publicDemo = projects.data?.workspaceDemoProjectId !== undefined;
  const options = workspaceProjects(projects.data);
  const urlProjectParam = params.get('project');
  const draftId = params.get('design');
  const boardId = (params.get('board') || params.get('draft') || '').trim();
  const sheetParam = (params.get('sheet') || '').trim();
  const versionParam = params.get('version');
  const selectedVersion = Number(versionParam);
  const hasExplicitDetail = Boolean(
    draftId || boardId || frameworkId || params.has('brief') || params.has('full')
    || params.get('mode') === 'canvas' || viewParam === 'ways',
  );
  const scopedUrlOrGlobal = resolveScopedProjectId(urlProjectParam, globalProjectScope);
  const selector = publicDemo
    ? (urlProjectParam ?? options[0]?.id ?? '')
    : (scopedUrlOrGlobal || (hasExplicitDetail ? (options[0]?.id ?? '') : ''));
  const allProjectsMode = !publicDemo && !selector && !hasExplicitDetail && options.length > 0;
  const option = options.find(row => row.id === selector);
  // Never reuse a card projection in a full framework, brief, canvas or board.
  const libraryOnly = !draftId && !boardId && !frameworkId && !params.has('brief') && !params.has('full')
    && params.get('mode') !== 'canvas' && (!viewParam || viewParam === 'library' || viewParam === 'all' || viewParam === 'folders');
  // The design endpoint resolves the selector and checks access. Start deep-link reads
  // alongside the picker while waiting for its project scope before rendering.
  const loadPath = allProjectsMode || !selector || (publicDemo && !option) ? null : draftId
    ? designDetailPath(selector, draftId, Number.isSafeInteger(selectedVersion) && selectedVersion > 0 ? selectedVersion : undefined) + '&view=content'
    : designPath(selector) + (libraryOnly ? '?view=summary&projection=library&acceptance=detail' : '?view=summary');
  const source = usePlanningRead<DesignWorkspace>(loadPath, reload,
    previousList?.path === loadPath ? previousList.summary : undefined);
  const allProjectsDesign = useAllProjectsDesign(allProjectsMode, options, reload);
  const alias = usePlanningRead<PlanningProject>(!allProjectsMode && !publicDemo && !option && options.length && selector && source.error
    ? `/api/projects/${encodeURIComponent(selector)}` : null, reload);
  const [boardEdits, setBoardEdits] = useState<Record<string, DesignBoardEntry>>({});
  const [createdBoards, setCreatedBoards] = useState<DesignBoardEntry[]>([]);
  const boardGeometryHistoryRef = useRef<BoardGeometryHistoryState | null>(null);
  const [boardGeometryHistoryResetSeq, setBoardGeometryHistoryResetSeq] = useState(0);
  const clearBoardGeometryHistory = useCallback(() => {
    if (boardGeometryHistoryRef.current !== null) {
      boardGeometryHistoryRef.current = null;
      setBoardGeometryHistoryResetSeq(seq => seq + 1);
    }
  }, []);
  const isIsolatedOfflineCapture = () =>
    typeof window !== 'undefined' && (
      Boolean(window.location?.hostname?.endsWith('.invalid')) ||
      window.location?.protocol === 'about:' ||
      window.location?.origin === 'null' ||
      Boolean(typeof document !== 'undefined' && document?.querySelector?.('meta[name="cds-prototype-build"]'))
    );
  const resolvedProjectId = source.data?.projectId ?? alias.data?.id;
  const singleProject = option?.id ?? (publicDemo ? '' : options.find(row => row.id === resolvedProjectId)?.id ?? '');
  const project = allProjectsMode ? (allProjectsDesign.workspace?.projectId ?? options[0]?.id ?? '') : singleProject;
  const authorized = allProjectsMode ? Boolean(allProjectsDesign.workspace) : Boolean(singleProject);
  const workspace = allProjectsMode ? allProjectsDesign.workspace : (source.data?.projectId === singleProject ? source.data : undefined);
  const entry = workspace?.designs.find(row => row.id === draftId);
  const demo = publicDemo || entry?.readOnlyDemo === true;
  const offlineCapture = isIsolatedOfflineCapture();
  const boardsFallback = usePlanningRead<DesignBoardListResponse>(
    authorized && !demo && !draftId && !frameworkId && !params.has('brief') && workspace && workspace.boards === undefined
      && (Boolean(boardId) || offlineCapture)
      ? `${designPath(project)}/boards${offlineCapture ? '' : '?view=summary'}`
      : null,
    reload,
  );
  const boardSaveTimersRef = useRef<Record<string, number>>({});
  const boardSaveInFlightRef = useRef<Record<string, Promise<void> | undefined>>({});
  const pendingBoardDraftRef = useRef<Record<string, DesignBoardEntry>>({});
  const dirtyBoardRef = useRef<Record<string, DesignBoardEntry>>({});
  const inFlightSaveEntryRef = useRef<
    Record<string, { snapshot: DesignBoardEntry; payload: DesignBoardEntry & { requestId: string } }>
  >({});
  const latestServerRevisionRef = useRef<Record<string, number>>({});
  const syncedServerBoardHtmlRef = useRef<Record<string, Map<string, string>>>({});
  const [boardSaveStatusByKey, setBoardSaveStatusByKey] = useState<Record<string, BoardSaveStatus>>({});
  const recordSyncedBoardHtml = useCallback((bKey: string, board: DesignBoardEntry) => {
    const map = new Map<string, string>();
    const activeSheet =
      board.viewedSheetId ?? board.sheetId ?? board.activeSheetId ?? board.sheets?.[0]?.id ?? 'sheet-1';
    for (const f of board.frames ?? []) {
      if (!f.htmlOmitted && typeof f.html === 'string') {
        map.set(`${activeSheet}:${f.id}`, f.html);
      }
    }
    for (const s of board.sheets ?? []) {
      for (const f of s.frames ?? []) {
        if (!f.htmlOmitted && typeof f.html === 'string') {
          map.set(`${s.id}:${f.id}`, f.html);
        }
      }
    }
    if (map.size > 0) {
      syncedServerBoardHtmlRef.current[bKey] = map;
    }
  }, []);
  const sideMutationInFlightRef = useRef<Record<string, number>>({});
  const acquireSideMutationLock = useCallback((lockKey: string) => {
    sideMutationInFlightRef.current[lockKey] = (sideMutationInFlightRef.current[lockKey] ?? 0) + 1;
  }, []);
  const releaseSideMutationLock = useCallback((lockKey: string) => {
    const nextCount = (sideMutationInFlightRef.current[lockKey] ?? 1) - 1;
    if (nextCount <= 0) {
      delete sideMutationInFlightRef.current[lockKey];
    } else {
      sideMutationInFlightRef.current[lockKey] = nextCount;
    }
  }, []);
  const flushBoardSaveRef = useRef<(targetProject: string, targetBoardId: string) => Promise<boolean>>(async () => true);
  useEffect(() => () => {
    for (const [bKey, timer] of Object.entries(boardSaveTimersRef.current)) {
      window.clearTimeout(timer);
      delete boardSaveTimersRef.current[bKey];
      const sep = bKey.indexOf(':');
      if (sep > 0) {
        void flushBoardSaveRef.current(bKey.slice(0, sep), bKey.slice(sep + 1));
      }
    }
  }, []);
  useEffect(() => {
    if (!project || !workspace?.boards) return;
    const liveIds = new Set(workspace.boards.map(b => b.id));
    setCreatedBoards(prev => {
      const next = prev.filter(item => item.projectId !== project || !liveIds.has(item.id));
      return next.length === prev.length ? prev : next;
    });
  }, [project, workspace?.boards]);
  const serverBoards = workspace?.boards ?? (boardsFallback.data?.projectId === project ? boardsFallback.data.boards : []);
  const serverBoardIds = new Set(serverBoards.map(item => item.id));
  const rawBoards: DesignBoardEntry[] = [
    ...serverBoards,
    ...createdBoards.filter(item => item.projectId === project && !serverBoardIds.has(item.id)),
  ].filter((item, idx, arr) => arr.findIndex(other => other.id === item.id) === idx);
  designList.useRemember(
    libraryOnly && loadPath && projects.data && workspace
      ? { path: loadPath, projects: projects.data, summary: { ...workspace, boards: rawBoards } }
      : undefined,
  );
  const summaryBoard = !draftId && boardId ? rawBoards.find(item => item.id === boardId) : undefined;
  const boardsLoaded = Boolean(workspace && (workspace.boards !== undefined || !boardsFallback.loading));
  const earlyBoardProject = project || (!publicDemo ? selector : '');
  const activeBoardKey = earlyBoardProject && boardId ? boardStateKey(earlyBoardProject, boardId) : '';
  const cachedActiveEdit = activeBoardKey ? boardEdits[activeBoardKey] : undefined;
  const cachedActiveIsCurrentFull = Boolean(
    cachedActiveEdit &&
      isFullBoardSnapshot(cachedActiveEdit) &&
      (!summaryBoard ||
        summaryBoard.revision === undefined ||
        (cachedActiveEdit.revision ?? 0) >= summaryBoard.revision),
  );
  const hasFullSummaryBoard = Boolean(
    summaryBoard && isFullBoardSnapshot(summaryBoard),
  );
  const staleCachedBoardRevision =
    summaryBoard?.revision !== undefined &&
    cachedActiveEdit &&
    (cachedActiveEdit.revision ?? 0) < summaryBoard.revision
      ? summaryBoard.revision
      : 0;
  // Start board detail fetch immediately on frame 0 alongside workspace summary
  // so refreshing ?board=BRD-* never falls back to the list page while waiting.
  const needsFullBoard = Boolean(
    earlyBoardProject &&
      !demo &&
      !draftId &&
      boardId &&
      !offlineCapture &&
      !cachedActiveIsCurrentFull &&
      !hasFullSummaryBoard,
  );
  const boardDetailPath = needsFullBoard
    ? `${designPath(earlyBoardProject)}/boards/${encodeURIComponent(boardId)}`
    : null;
  const boardDetail = usePlanningRead<{
    projectId: string;
    board: DesignBoardEntry;
    actor?: {
      actorId: string;
      actorLabel?: string;
      ownerUserId?: string;
      human?: boolean;
      steward?: boolean;
      write?: boolean;
    };
  }>(
    boardDetailPath,
    reload + staleCachedBoardRevision,
  );
  const [retainedBoardDetails, setRetainedBoardDetails] = useState<
    Record<
      string,
      {
        projectId: string;
        board: DesignBoardEntry;
        actor?: {
          actorId: string;
          actorLabel?: string;
          ownerUserId?: string;
          human?: boolean;
          steward?: boolean;
          write?: boolean;
        };
      }
    >
  >({});
  useEffect(() => {
    const detail = boardDetail.data;
    if (!detail?.board?.id) return;
    setRetainedBoardDetails(prev => {
      const existing = prev[detail.board.id];
      if (
        existing &&
        existing.projectId === detail.projectId &&
        (existing.board.revision ?? 0) >= (detail.board.revision ?? 0) &&
        existing.board.activeSheetId === detail.board.activeSheetId &&
        existing.board.viewedSheetId === detail.board.viewedSheetId
      ) {
        return prev;
      }
      return { ...prev, [detail.board.id]: detail };
    });
  }, [boardDetail.data]);
  const activeBoardDetailData = boardDetail.data ?? (boardId ? retainedBoardDetails[boardId] : undefined);
  const effectiveBoardProject = project || activeBoardDetailData?.projectId || '';
  const hydratedDetail =
    activeBoardDetailData && (!project || activeBoardDetailData.projectId === project)
      ? activeBoardDetailData.board
      : undefined;
  useEffect(() => {
    if (!effectiveBoardProject) return;
    const candidates = hydratedDetail ? [hydratedDetail, ...rawBoards] : rawBoards;
    const fullUpdates = new Map<string, DesignBoardEntry>();
    const staleSummaryKeys = new Set<string>();
    for (const b of candidates) {
      const bKey = boardStateKey(effectiveBoardProject, b.id);
      const isClean =
        !boardSaveTimersRef.current[bKey] &&
        !boardSaveInFlightRef.current[bKey] &&
        !dirtyBoardRef.current[bKey] &&
        !pendingBoardDraftRef.current[bKey];
      if (!isClean || typeof b.revision !== 'number') continue;
      const isFullSnapshot = isFullBoardSnapshot(b);
      if (isFullSnapshot) {
        const known = latestServerRevisionRef.current[bKey] ?? 0;
        if (b.revision >= known && !fullUpdates.has(bKey)) {
          latestServerRevisionRef.current[bKey] = b.revision;
          recordSyncedBoardHtml(bKey, b);
          fullUpdates.set(bKey, b);
        }
      } else if (!fullUpdates.has(bKey)) {
        staleSummaryKeys.add(bKey);
      }
    }
    if (fullUpdates.size > 0 || staleSummaryKeys.size > 0) {
      if (
        activeBoardKey &&
        !dirtyBoardRef.current[activeBoardKey] &&
        !pendingBoardDraftRef.current[activeBoardKey] &&
        (fullUpdates.has(activeBoardKey) || staleSummaryKeys.has(activeBoardKey))
      ) {
        const incomingRev =
          fullUpdates.get(activeBoardKey)?.revision ??
          candidates.find(item => boardStateKey(effectiveBoardProject, item.id) === activeBoardKey)?.revision ??
          0;
        if (cachedActiveEdit && incomingRev > (cachedActiveEdit.revision ?? 0)) {
          clearBoardGeometryHistory();
        }
      }
      setBoardEdits(prev => {
        let mutated = false;
        const next = { ...prev };
        for (const [bKey, fullBoard] of fullUpdates) {
          const existing = prev[bKey];
          if (
            existing &&
            !dirtyBoardRef.current[bKey] &&
            !pendingBoardDraftRef.current[bKey] &&
            (fullBoard.revision ?? 0) > (existing.revision ?? 0)
          ) {
            next[bKey] = fullBoard;
            mutated = true;
          }
        }
        for (const bKey of staleSummaryKeys) {
          const existing = prev[bKey];
          const summaryItem = candidates.find(item => boardStateKey(effectiveBoardProject, item.id) === bKey);
          if (
            existing &&
            summaryItem &&
            !dirtyBoardRef.current[bKey] &&
            !pendingBoardDraftRef.current[bKey] &&
            (summaryItem.revision ?? 0) > (existing.revision ?? 0)
          ) {
            delete next[bKey];
            mutated = true;
          }
        }
        return mutated ? next : prev;
      });
    }
  }, [activeBoardKey, cachedActiveEdit, clearBoardGeometryHistory, effectiveBoardProject, hydratedDetail, rawBoards]);
  const boards: DesignBoardEntry[] = attachBoardDesignReferences(
    (hydratedDetail && !rawBoards.some(item => item.id === hydratedDetail.id)
      ? [hydratedDetail, ...rawBoards]
      : rawBoards.map(item => (hydratedDetail?.id === item.id ? hydratedDetail : item))
    ).map(item => {
      const itemProject = (allProjectsMode ? item.projectId : undefined) || effectiveBoardProject;
      const bKey = itemProject ? boardStateKey(itemProject, item.id) : '';
      const edited = bKey ? boardEdits[bKey] : undefined;
      if (!edited) return item;
      const isDirty = Boolean(dirtyBoardRef.current[bKey] || pendingBoardDraftRef.current[bKey]);
      if (!isDirty && (item.revision ?? 0) > (edited.revision ?? 0) && isFullBoardSnapshot(item)) {
        return item;
      }
      return edited;
    }),
    workspace?.designs ?? [],
  );
  const rawActiveBoard = !draftId && boardId ? boards.find(item => item.id === boardId) : undefined;
  const activeBoard =
    rawActiveBoard && sheetParam && isFullBoardSnapshot(rawActiveBoard)
      ? projectBoardSheetView(rawActiveBoard, sheetParam)
      : rawActiveBoard;
  const activeBoardReady = Boolean(activeBoard && isFullBoardSnapshot(activeBoard));
  const activeGeometrySessionKey =
    activeBoardReady && activeBoard
      ? `${workspace?.projectId ?? effectiveBoardProject}:${activeBoard.id}:${activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId ?? ''}`
      : '';
  useEffect(() => {
    if (!activeGeometrySessionKey || boardGeometryHistoryRef.current?.key !== activeGeometrySessionKey) {
      clearBoardGeometryHistory();
    }
  }, [activeGeometrySessionKey, clearBoardGeometryHistory]);
  const initialWorkspaceError = !workspace ? (projects.error || (authorized && source.error)) : undefined;
  const boardDeepLinkLoading = Boolean(
    !draftId &&
      boardId &&
      !activeBoardReady &&
      !initialWorkspaceError &&
      !boardDetail.error &&
      (projects.loading ||
        source.loading ||
        alias.loading ||
        boardsFallback.loading ||
        boardDetail.loading ||
        (authorized && !demo && !boardsLoaded)),
  );
  const requestedPresentMode = !draftId && Boolean(boardId) && params.get('mode') === 'present';
  const requestedEmbedMode = !draftId && Boolean(boardId) && params.get('embed') === '1';
  const kindParam = params.get('kind');
  const kindFilter: LibraryKindFilter =
    kindParam === 'design' ? 'design' : kindParam === 'board' || kindParam === 'draft' ? 'board' : 'all';
  const boardPresent = activeBoardReady && params.get('mode') === 'present';
  const boardEmbed = activeBoardReady && params.get('embed') === '1';
  const rawBoardPanel = params.get('panel') ?? '';
  const boardPanel: BoardPanelKind =
    rawBoardPanel === 'versions'
      ? 'sheets'
      : rawBoardPanel === 'export' || rawBoardPanel === 'share' || rawBoardPanel === 'spec'
        || rawBoardPanel === 'note' || rawBoardPanel === 'frame-edit' || rawBoardPanel === 'review'
        || rawBoardPanel === 'sheets' || rawBoardPanel === 'import'
        ? rawBoardPanel
        : '';
  const applyServerSideBoardUpdate = useCallback(
    (
      targetProject: string,
      serverBoard: DesignBoardEntry,
      mode: 'decide' | 'share' | 'import',
      prevCleanRevision?: number,
    ) => {
      const bKey = boardStateKey(targetProject, serverBoard.id);
      const isContiguousOwnCommit =
        prevCleanRevision !== undefined &&
        typeof serverBoard.revision === 'number' &&
        serverBoard.revision === prevCleanRevision + 1;
      const currentPending = pendingBoardDraftRef.current[bKey];
      if (currentPending) {
        if (isContiguousOwnCommit && typeof serverBoard.revision === 'number') {
          latestServerRevisionRef.current[bKey] = serverBoard.revision;
        }
        const merged = mergeServerMetaIntoPendingDraft(
          currentPending,
          serverBoard,
          mode,
          isContiguousOwnCommit,
        );
        pendingBoardDraftRef.current[bKey] = merged;
        dirtyBoardRef.current[bKey] = merged;
        setBoardEdits(prev => ({ ...prev, [bKey]: merged }));
        return merged;
      }
      const existingDirty = dirtyBoardRef.current[bKey];
      if (existingDirty) {
        if (isContiguousOwnCommit && typeof serverBoard.revision === 'number') {
          latestServerRevisionRef.current[bKey] = serverBoard.revision;
        }
        const merged = mergeServerMetaIntoPendingDraft(
          existingDirty,
          serverBoard,
          mode,
          isContiguousOwnCommit,
        );
        dirtyBoardRef.current[bKey] = merged;
        setBoardEdits(prev => ({ ...prev, [bKey]: merged }));
        return merged;
      }
      if (typeof serverBoard.revision === 'number') {
        latestServerRevisionRef.current[bKey] = serverBoard.revision;
      }
      recordSyncedBoardHtml(bKey, serverBoard);
      setBoardEdits(prev => ({ ...prev, [bKey]: serverBoard }));
      return serverBoard;
    },
    [recordSyncedBoardHtml],
  );

  const buildDeltaSavePayloadForKey = useCallback(
    (bKey: string, snapshot: DesignBoardEntry, opts?: { stripAllUnchanged?: boolean }): DesignBoardEntry => {
      const expectedRevision = latestServerRevisionRef.current[bKey] ?? snapshot.revision;
      const effectiveEditSheetId = snapshot.viewedSheetId ?? snapshot.sheetId ?? snapshot.activeSheetId;
      const { versions: _v, ...base } = snapshot;
      const rawPayload: DesignBoardEntry = {
        ...base,
        ...(effectiveEditSheetId ? { sheetId: effectiveEditSheetId } : {}),
        ...(expectedRevision !== undefined ? { revision: expectedRevision } : {}),
      };
      const syncedMap = syncedServerBoardHtmlRef.current[bKey];
      if (!syncedMap || syncedMap.size === 0) return rawPayload;
      const minStripChars = opts?.stripAllUnchanged || rawPayload.frames.length > 24 ? 0 : 1024;
      const sheetKeyForRoot = effectiveEditSheetId || rawPayload.sheets?.[0]?.id || 'sheet-1';
      const stripFrames = (frames: DesignBoardFrame[], sKey: string): DesignBoardFrame[] =>
        frames.map(f => {
          if (
            typeof f.html === 'string' &&
            f.html.length >= minStripChars &&
            syncedMap.get(`${sKey}:${f.id}`) === f.html
          ) {
            const { html: _h, ...light } = f;
            return light;
          }
          return f;
        });
      return {
        ...rawPayload,
        frames: stripFrames(rawPayload.frames, sheetKeyForRoot),
        ...(rawPayload.sheets?.length
          ? {
              sheets: rawPayload.sheets.map(s => ({
                ...s,
                frames: stripFrames(s.frames, s.id),
              })),
            }
          : {}),
      };
    },
    [],
  );

  const flushBoardSave = useCallback(async (targetProject: string, targetBoardId: string): Promise<boolean> => {
    const bKey = boardStateKey(targetProject, targetBoardId);
    if (!targetProject) return false;
    if (boardSaveInFlightRef.current[bKey]) {
      await boardSaveInFlightRef.current[bKey];
      return !dirtyBoardRef.current[bKey] && !pendingBoardDraftRef.current[bKey];
    }
    const snapshot = pendingBoardDraftRef.current[bKey];
    if (!snapshot) return !dirtyBoardRef.current[bKey];
    const payload = {
      ...buildDeltaSavePayloadForKey(bKey, snapshot),
      requestId: crypto.randomUUID(),
    };
    inFlightSaveEntryRef.current[bKey] = { snapshot, payload };
    let shouldFlushFollowup = false;
    let succeeded = false;
    setBoardSaveStatusByKey(prev => (prev[bKey] === 'saving' ? prev : { ...prev, [bKey]: 'saving' }));
    const task = (async () => {
      try {
        const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
          `${designPath(targetProject)}/boards/${encodeURIComponent(targetBoardId)}`,
          {
            method: 'PUT',
            body: payload,
          },
        );
        if (res?.board) {
          succeeded = true;
          recordSyncedBoardHtml(bKey, res.board);
          setIssue(prev =>
            prev.startsWith('草稿自动保存') || prev.startsWith('草稿保存失败') ? '' : prev,
          );
          if (typeof res.board.revision === 'number') {
            latestServerRevisionRef.current[bKey] = res.board.revision;
          }
          const currentPending = pendingBoardDraftRef.current[bKey];
          if (!currentPending || currentPending === snapshot) {
            delete pendingBoardDraftRef.current[bKey];
            delete dirtyBoardRef.current[bKey];
            setBoardEdits(prev => ({ ...prev, [bKey]: res.board }));
            setBoardSaveStatusByKey(prev => ({ ...prev, [bKey]: 'saved' }));
          } else {
            const merged = mergeServerMetaIntoPendingDraft(currentPending, res.board, 'put', true);
            pendingBoardDraftRef.current[bKey] = merged;
            dirtyBoardRef.current[bKey] = merged;
            setBoardEdits(prev => ({ ...prev, [bKey]: merged }));
            if (!boardSaveTimersRef.current[bKey]) {
              shouldFlushFollowup = true;
            }
          }
        }
      } catch (err) {
        setBoardSaveStatusByKey(prev => ({ ...prev, [bKey]: 'error' }));
        const currentPending = pendingBoardDraftRef.current[bKey];
        if (err instanceof ApiError && err.status === 409) {
          delete pendingBoardDraftRef.current[bKey];
          clearBoardGeometryHistory();
          setIssue(err.message || '草稿已由其他成员或智能体更新，本地修改已保留；请先导出备份后刷新页面同步最新内容');
        } else {
          if (!currentPending || currentPending === snapshot) {
            delete pendingBoardDraftRef.current[bKey];
          } else if (!boardSaveTimersRef.current[bKey]) {
            shouldFlushFollowup = true;
          }
          const rawMsg = err instanceof Error ? err.message : '';
          const isTransientNet =
            !(err instanceof ApiError) &&
            /failed to fetch|networkerror|load failed|aborted/i.test(rawMsg);
          setIssue(
            isTransientNet
              ? '草稿自动保存网络中断，本地排版与修改已保留在当前页面；请继续操作触发重试保存，或先打开导出面板备份，勿直接刷新页面'
              : rawMsg || '草稿保存失败，本地修改已保留，请稍后重试',
          );
        }
      } finally {
        delete inFlightSaveEntryRef.current[bKey];
        delete boardSaveInFlightRef.current[bKey];
      }
    })();
    boardSaveInFlightRef.current[bKey] = task;
    await task;
    if (shouldFlushFollowup) {
      return flushBoardSave(targetProject, targetBoardId);
    }
    return succeeded && !dirtyBoardRef.current[bKey];
  }, [buildDeltaSavePayloadForKey, clearBoardGeometryHistory, recordSyncedBoardHtml]);
  flushBoardSaveRef.current = flushBoardSave;

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const utf8ByteLength = (value: string): number => new TextEncoder().encode(value).byteLength;
    const dispatchedKeepalivePayloads = new Map<string, string>();
    const collectUnsavedBoardKeys = (): string[] =>
      Array.from(
        new Set([
          ...Object.keys(pendingBoardDraftRef.current),
          ...Object.keys(dirtyBoardRef.current),
        ]),
      );
    const dispatchUnloadSaves = (event?: BeforeUnloadEvent, isFinalPageHide = false) => {
      const unsavedKeys = collectUnsavedBoardKeys();
      if (!unsavedKeys.length) return;
      let hasOversizeUnsaved = false;
      for (const bKey of unsavedKeys) {
        const snapshot = pendingBoardDraftRef.current[bKey] ?? dirtyBoardRef.current[bKey];
        if (!snapshot) continue;
        const sep = bKey.indexOf(':');
        if (sep <= 0) continue;
        const targetProject = bKey.slice(0, sep);
        const targetBoardId = bKey.slice(sep + 1);
        const inFlightEntry = inFlightSaveEntryRef.current[bKey];
        let serialized = '';
        if (inFlightEntry && inFlightEntry.snapshot === snapshot) {
          const candidate = JSON.stringify(inFlightEntry.payload);
          if (utf8ByteLength(candidate) <= 60_000) {
            serialized = candidate;
          }
        }
        if (!serialized) {
          const deltaPayload = {
            ...buildDeltaSavePayloadForKey(bKey, snapshot, { stripAllUnchanged: true }),
            requestId: crypto.randomUUID(),
          };
          serialized = JSON.stringify(deltaPayload);
        }
        if (utf8ByteLength(serialized) <= 60_000) {
          if (boardSaveTimersRef.current[bKey]) {
            window.clearTimeout(boardSaveTimersRef.current[bKey]);
            delete boardSaveTimersRef.current[bKey];
          }
          if (isFinalPageHide) {
            delete pendingBoardDraftRef.current[bKey];
          }
          if (dispatchedKeepalivePayloads.get(bKey) !== serialized) {
            dispatchedKeepalivePayloads.set(bKey, serialized);
            try {
              void window.fetch(
                apiUrl(`${designPath(targetProject)}/boards/${encodeURIComponent(targetBoardId)}`),
                {
                  method: 'PUT',
                  credentials: 'include',
                  keepalive: true,
                  headers: { 'Content-Type': 'application/json' },
                  body: serialized,
                },
              );
            } catch {
              /* ignore unload network errors */
            }
          }
        } else {
          hasOversizeUnsaved = true;
        }
      }
      if (event && hasOversizeUnsaved && 'returnValue' in event) {
        event.preventDefault();
        event.returnValue = '';
      }
    };
    const onBeforeUnload = (event: BeforeUnloadEvent) => dispatchUnloadSaves(event, false);
    const onPageHide = () => dispatchUnloadSaves(undefined, true);
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
    };
  }, [buildDeltaSavePayloadForKey]);

  const ensureCleanBoardBeforeSideAction = useCallback(async (targetProject: string, targetBoardId: string): Promise<number | undefined> => {
    const bKey = boardStateKey(targetProject, targetBoardId);
    if (boardSaveTimersRef.current[bKey]) {
      window.clearTimeout(boardSaveTimersRef.current[bKey]);
      delete boardSaveTimersRef.current[bKey];
    }
    if (boardSaveInFlightRef.current[bKey]) {
      await boardSaveInFlightRef.current[bKey];
    }
    if (pendingBoardDraftRef.current[bKey]) {
      await flushBoardSave(targetProject, targetBoardId);
    }
    if (dirtyBoardRef.current[bKey] || pendingBoardDraftRef.current[bKey]) {
      throw new Error('当前草稿仍有未保存成功的本地修改，请先排除保存错误或刷新同步后再执行此操作');
    }
    return latestServerRevisionRef.current[bKey];
  }, [flushBoardSave]);

  const persistBoardUpdate = useCallback((updated: DesignBoardEntry, options?: BoardUpdateOptions) => {
    const targetProject = effectiveBoardProject || updated.projectId;
    if (!targetProject) return;
    const bKey = boardStateKey(targetProject, updated.id);
    if ((sideMutationInFlightRef.current[bKey] ?? 0) > 0) return;
    if (typeof updated.revision === 'number' && latestServerRevisionRef.current[bKey] === undefined) {
      latestServerRevisionRef.current[bKey] = updated.revision;
    }
    const knownRev = latestServerRevisionRef.current[bKey];
    const nextDraft: DesignBoardEntry = {
      ...updated,
      projectId: targetProject,
      ...(knownRev !== undefined ? { revision: knownRev } : {}),
    };
    dirtyBoardRef.current[bKey] = nextDraft;
    pendingBoardDraftRef.current[bKey] = nextDraft;
    setBoardEdits(prev => ({ ...prev, [bKey]: nextDraft }));
    if (isIsolatedOfflineCapture()) return;
    setBoardSaveStatusByKey(prev => (prev[bKey] === 'saving' ? prev : { ...prev, [bKey]: 'saving' }));
    if (boardSaveTimersRef.current[bKey]) {
      window.clearTimeout(boardSaveTimersRef.current[bKey]);
      delete boardSaveTimersRef.current[bKey];
    }
    if (options?.immediate) {
      void flushBoardSave(targetProject, updated.id);
      return;
    }
    boardSaveTimersRef.current[bKey] = window.setTimeout(() => {
      delete boardSaveTimersRef.current[bKey];
      void flushBoardSave(targetProject, updated.id);
    }, 80);
  }, [effectiveBoardProject, flushBoardSave]);

  const decideBoardFrame = useCallback(async (frameId: string, input: BoardFrameDecisionInput) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const prevCleanRev = await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
    const effectiveSheetId =
      input.sheetId ?? activeBoard.viewedSheetId ?? activeBoard.sheetId ?? activeBoard.activeSheetId;
    const bodyPayload: BoardFrameDecisionInput & { expectedRevision?: number } = {
      ...input,
      ...(effectiveSheetId ? { sheetId: effectiveSheetId } : {}),
      ...(input.visualPatch || input.action === 'promote-requirement'
        ? { expectedRevision: prevCleanRev ?? activeBoard.revision }
        : {}),
    };
    const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
      `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/frames/${encodeURIComponent(frameId)}/decide`,
      { method: 'POST', body: bodyPayload },
    );
    if (res?.board) {
      const merged = applyServerSideBoardUpdate(targetProject, res.board, 'decide', prevCleanRev);
      if (input.action === 'promote-requirement') {
        refreshWorkspace();
      }
      return merged;
    }
    return undefined;
  }, [activeBoard, applyServerSideBoardUpdate, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace]);

  const createBoardShare = useCallback(async (expiresInHours: number, label?: string): Promise<BoardShareCreationResult | undefined> => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const prevCleanRev = await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
    const res = await apiRequest<{
      projectId: string;
      board: DesignBoardEntry;
      share: BoardShareCreationResult['share'];
      token?: string;
      sharePath?: string;
    }>(`${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/shares`, {
      method: 'POST',
      body: { expiresInHours, label },
    });
    if (res?.board) {
      applyServerSideBoardUpdate(targetProject, res.board, 'share', prevCleanRev);
    }
    return res ? { share: res.share, token: res.token, sharePath: res.sharePath } : undefined;
  }, [activeBoard, applyServerSideBoardUpdate, effectiveBoardProject, ensureCleanBoardBeforeSideAction]);

  const revokeBoardShare = useCallback(async (shareId: string) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const prevCleanRev = await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
    const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
      `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/shares/${encodeURIComponent(shareId)}`,
      { method: 'DELETE' },
    );
    if (res?.board) {
      return applyServerSideBoardUpdate(targetProject, res.board, 'share', prevCleanRev);
    }
    return undefined;
  }, [activeBoard, applyServerSideBoardUpdate, effectiveBoardProject, ensureCleanBoardBeforeSideAction]);

  const libraryPatchQueueRef = useRef<Record<string, Promise<unknown>>>({});
  const patchBoardFromLibrary = useCallback(async (targetBoardId: string, patch: BoardMetaPatch): Promise<boolean> => {
    const targetProject = (allProjectsMode ? rawBoards.find(b => b.id === targetBoardId)?.projectId : undefined) || project;
    if (!targetProject || demo || isIsolatedOfflineCapture()) return false;
    const bKey = boardStateKey(targetProject, targetBoardId);
    const prev = libraryPatchQueueRef.current[bKey] ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(async () => {
        setIssue('');
        try {
          const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
            `${designPath(targetProject)}/boards/${encodeURIComponent(targetBoardId)}`,
            {
              method: 'PUT',
              body: patch,
            },
          );
          if (res?.board) {
            if (typeof res.board.revision === 'number') {
              latestServerRevisionRef.current[bKey] = res.board.revision;
            }
            setBoardEdits(cur => ({ ...cur, [bKey]: res.board }));
            refreshWorkspace();
          }
          return true;
        } catch (err) {
          setIssue(err instanceof Error ? err.message : '更新草稿标题、目录或标签失败，请稍后重试');
          return false;
        }
      });
    libraryPatchQueueRef.current[bKey] = run;
    return run;
  }, [allProjectsMode, demo, project, rawBoards, refreshWorkspace]);

  const deleteBoardById = useCallback(async (targetBoardId: string): Promise<boolean> => {
    const targetProject = (allProjectsMode ? rawBoards.find(b => b.id === targetBoardId)?.projectId : undefined) || effectiveBoardProject || project;
    if (!targetProject || demo || isIsolatedOfflineCapture()) return false;
    const bKey = boardStateKey(targetProject, targetBoardId);
    acquireSideMutationLock(bKey);
    try {
      if (boardSaveTimersRef.current[bKey]) {
        window.clearTimeout(boardSaveTimersRef.current[bKey]);
        delete boardSaveTimersRef.current[bKey];
      }
      delete pendingBoardDraftRef.current[bKey];
      delete dirtyBoardRef.current[bKey];
      setIssue('');
      await apiRequest(`${designPath(targetProject)}/boards/${encodeURIComponent(targetBoardId)}`, {
        method: 'DELETE',
      });
      setBoardEdits(prev => {
        const next = { ...prev };
        delete next[bKey];
        return next;
      });
      setCreatedBoards(prev => prev.filter(item => item.id !== targetBoardId));
      setRetainedBoardDetails(prev => {
        if (!prev[targetBoardId]) return prev;
        const next = { ...prev };
        delete next[targetBoardId];
        return next;
      });
      refreshWorkspace();
      if (boardId === targetBoardId) {
        onChange({ board: '', draft: '', sheet: '', frame: '', note: '', mode: '', panel: '' });
      }
      setNotice(`已删除草稿 ${targetBoardId}`);
      return true;
    } catch (err) {
      setIssue(err instanceof Error ? err.message : '删除草稿失败，请稍后重试');
      return false;
    } finally {
      releaseSideMutationLock(bKey);
    }
  }, [acquireSideMutationLock, allProjectsMode, boardId, demo, effectiveBoardProject, project, rawBoards, refreshWorkspace, releaseSideMutationLock]);

  const mergeBoardFromLibrary = useCallback(async (sourceBoardId: string, targetBoardId: string): Promise<boolean> => {
    const targetProject = (allProjectsMode ? rawBoards.find(b => b.id === targetBoardId)?.projectId : undefined) || effectiveBoardProject || project;
    if (!targetProject || demo || !sourceBoardId || !targetBoardId || sourceBoardId === targetBoardId || isIsolatedOfflineCapture()) {
      return false;
    }
    const targetLockKey = boardStateKey(targetProject, targetBoardId);
    const sourceLockKey = boardStateKey(targetProject, sourceBoardId);
    acquireSideMutationLock(targetLockKey);
    acquireSideMutationLock(sourceLockKey);
    try {
      setIssue('');
      await ensureCleanBoardBeforeSideAction(targetProject, targetBoardId);
      await ensureCleanBoardBeforeSideAction(targetProject, sourceBoardId);
      const res = await apiRequest<{ projectId: string; board: DesignBoardEntry; deletedSourceBoardId?: string }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(targetBoardId)}/merge`,
        {
          method: 'POST',
          body: { sourceBoardId, deleteSource: true, activate: true },
        },
      );
      if (res?.board) {
        if (typeof res.board.revision === 'number') {
          latestServerRevisionRef.current[targetLockKey] = res.board.revision;
        }
        delete pendingBoardDraftRef.current[targetLockKey];
        delete dirtyBoardRef.current[targetLockKey];
        delete pendingBoardDraftRef.current[sourceLockKey];
        delete dirtyBoardRef.current[sourceLockKey];
        setBoardEdits(prev => {
          const next = { ...prev, [targetLockKey]: res.board };
          delete next[sourceLockKey];
          return next;
        });
        setCreatedBoards(prev => prev.filter(item => item.id !== sourceBoardId));
        setRetainedBoardDetails(prev => {
          if (!prev[sourceBoardId]) return prev;
          const next = { ...prev };
          delete next[sourceBoardId];
          return next;
        });
        refreshWorkspace();
        setNotice(`已将草稿 ${sourceBoardId} 并入 ${targetBoardId}（转为新纸张）`);
        return true;
      }
      return false;
    } catch (err) {
      setIssue(err instanceof Error ? err.message : '并入草稿失败，请稍后重试');
      return false;
    } finally {
      releaseSideMutationLock(sourceLockKey);
      releaseSideMutationLock(targetLockKey);
    }
  }, [acquireSideMutationLock, allProjectsMode, demo, effectiveBoardProject, ensureCleanBoardBeforeSideAction, project, rawBoards, refreshWorkspace, releaseSideMutationLock]);

  const clearSheetUrlParam = useCallback(() => {
    setParams(
      prev => {
        if (!prev.has('sheet')) return prev;
        const next = new URLSearchParams(prev);
        next.delete('sheet');
        return next;
      },
      { replace: true },
    );
  }, [setParams]);

  const createBoardSheet = useCallback(async (title?: string, fromSheetId?: string) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const lockKey = boardStateKey(targetProject, activeBoard.id);
    acquireSideMutationLock(lockKey);
    try {
      await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
      const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/sheets`,
        {
          method: 'POST',
          body: {
            ...(title ? { title } : {}),
            ...(fromSheetId ? { fromSheetId } : {}),
            activate: true,
          },
        },
      );
      if (res?.board) {
        const bKey = boardStateKey(targetProject, res.board.id);
        if (typeof res.board.revision === 'number') {
          latestServerRevisionRef.current[bKey] = res.board.revision;
        }
        delete pendingBoardDraftRef.current[bKey];
        delete dirtyBoardRef.current[bKey];
        setBoardEdits(prev => ({ ...prev, [bKey]: res.board }));
        clearSheetUrlParam();
        refreshWorkspace();
        return res.board;
      }
      return undefined;
    } finally {
      releaseSideMutationLock(lockKey);
    }
  }, [acquireSideMutationLock, activeBoard, clearSheetUrlParam, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace, releaseSideMutationLock]);

  const updateBoardSheet = useCallback(async (
    sheetId: string,
    patch: { title?: string; activate?: boolean; order?: number },
  ) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const lockKey = boardStateKey(targetProject, activeBoard.id);
    acquireSideMutationLock(lockKey);
    try {
      await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
      const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/sheets/${encodeURIComponent(sheetId)}`,
        {
          method: 'PUT',
          body: patch,
        },
      );
      if (res?.board) {
        const bKey = boardStateKey(targetProject, res.board.id);
        if (typeof res.board.revision === 'number') {
          latestServerRevisionRef.current[bKey] = res.board.revision;
        }
        delete pendingBoardDraftRef.current[bKey];
        delete dirtyBoardRef.current[bKey];
        setBoardEdits(prev => ({ ...prev, [bKey]: res.board }));
        if (patch.activate) clearSheetUrlParam();
        refreshWorkspace();
        return res.board;
      }
      return undefined;
    } finally {
      releaseSideMutationLock(lockKey);
    }
  }, [acquireSideMutationLock, activeBoard, clearSheetUrlParam, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace, releaseSideMutationLock]);

  const deleteBoardSheet = useCallback(async (sheetId: string) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const lockKey = boardStateKey(targetProject, activeBoard.id);
    acquireSideMutationLock(lockKey);
    try {
      await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
      const res = await apiRequest<{ projectId: string; board: DesignBoardEntry }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/sheets/${encodeURIComponent(sheetId)}`,
        {
          method: 'DELETE',
        },
      );
      if (res?.board) {
        const bKey = boardStateKey(targetProject, res.board.id);
        if (typeof res.board.revision === 'number') {
          latestServerRevisionRef.current[bKey] = res.board.revision;
        }
        delete pendingBoardDraftRef.current[bKey];
        delete dirtyBoardRef.current[bKey];
        setBoardEdits(prev => ({ ...prev, [bKey]: res.board }));
        if (sheetParam && sheetParam === sheetId) clearSheetUrlParam();
        refreshWorkspace();
        return res.board;
      }
      return undefined;
    } finally {
      releaseSideMutationLock(lockKey);
    }
  }, [acquireSideMutationLock, activeBoard, clearSheetUrlParam, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace, releaseSideMutationLock, sheetParam]);

  const mergeIntoActiveBoard = useCallback(async (sourceBoardId: string, deleteSource = false) => {
    if (!activeBoard || !effectiveBoardProject || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const lockKey = boardStateKey(targetProject, activeBoard.id);
    acquireSideMutationLock(lockKey);
    try {
      await ensureCleanBoardBeforeSideAction(targetProject, activeBoard.id);
      const res = await apiRequest<{ projectId: string; board: DesignBoardEntry; deletedSourceBoardId?: string }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}/merge`,
        {
          method: 'POST',
          body: { sourceBoardId, deleteSource, activate: true },
        },
      );
      if (res?.board) {
        const bKey = boardStateKey(targetProject, res.board.id);
        if (typeof res.board.revision === 'number') {
          latestServerRevisionRef.current[bKey] = res.board.revision;
        }
        delete pendingBoardDraftRef.current[bKey];
        delete dirtyBoardRef.current[bKey];
        clearBoardGeometryHistory();
        setBoardEdits(prev => {
          const next = { ...prev, [bKey]: res.board };
          if (res.deletedSourceBoardId) {
            delete next[boardStateKey(targetProject, res.deletedSourceBoardId)];
          }
          return next;
        });
        if (res.deletedSourceBoardId) {
          setCreatedBoards(prev => prev.filter(item => item.id !== res.deletedSourceBoardId));
        }
        clearSheetUrlParam();
        refreshWorkspace();
        return res.board;
      }
      return undefined;
    } finally {
      releaseSideMutationLock(lockKey);
    }
  }, [acquireSideMutationLock, activeBoard, clearBoardGeometryHistory, clearSheetUrlParam, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace, releaseSideMutationLock]);

  const importBoardFromMap = useCallback(async (payload: Record<string, unknown>) => {
    if (!effectiveBoardProject) throw new Error('尚未选定目标项目');
    const targetBoardId = typeof payload.boardId === 'string' && payload.boardId ? payload.boardId : '';
    const lockKey = targetBoardId ? boardStateKey(effectiveBoardProject, targetBoardId) : '';
    if (lockKey) acquireSideMutationLock(lockKey);
    try {
      if (targetBoardId) {
        await ensureCleanBoardBeforeSideAction(effectiveBoardProject, targetBoardId);
      }
      const res = await apiRequest<Record<string, unknown>>(
        `${designPath(effectiveBoardProject)}/boards/map-import`,
        {
          method: 'POST',
          body: payload,
        },
      );
      const updatedBoard = res?.board as DesignBoardEntry | undefined;
      if (updatedBoard && updatedBoard.id) {
        const bKey = boardStateKey(effectiveBoardProject, updatedBoard.id);
        if (typeof updatedBoard.revision === 'number') {
          latestServerRevisionRef.current[bKey] = updatedBoard.revision;
        }
        delete pendingBoardDraftRef.current[bKey];
        delete dirtyBoardRef.current[bKey];
        if (updatedBoard.id === activeBoard?.id) {
          clearBoardGeometryHistory();
        }
        setBoardEdits(prev => ({ ...prev, [bKey]: updatedBoard }));
        refreshWorkspace();
        return { ...(res ?? {}), board: updatedBoard };
      }
      return res ?? {};
    } finally {
      if (lockKey) releaseSideMutationLock(lockKey);
    }
  }, [acquireSideMutationLock, activeBoard?.id, clearBoardGeometryHistory, effectiveBoardProject, ensureCleanBoardBeforeSideAction, refreshWorkspace, releaseSideMutationLock]);

  // Silent incremental board revision sync (replaces heavy WebSocket when external Agent pushes frames)
  useEffect(() => {
    if (demo || !effectiveBoardProject || !activeBoard || isIsolatedOfflineCapture()) return undefined;
    const targetProject = effectiveBoardProject;
    const activeKey = boardStateKey(targetProject, activeBoard.id);
    let cancelled = false;
    const pollOnce = () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        return;
      }
      if (
        boardSaveTimersRef.current[activeKey] ||
        boardSaveInFlightRef.current[activeKey] ||
        pendingBoardDraftRef.current[activeKey] ||
        dirtyBoardRef.current[activeKey]
      ) {
        return;
      }
      void apiRequest<{ projectId: string; board: DesignBoardEntry }>(
        `${designPath(targetProject)}/boards/${encodeURIComponent(activeBoard.id)}`,
        { headers: { 'x-cds-poll': 'true' } },
      )
        .then(res => {
          if (cancelled || !res?.board) return;
          const latestKnownRev = Math.max(
            activeBoard.revision ?? 0,
            latestServerRevisionRef.current[activeKey] ?? 0,
          );
          const isNewerRevision =
            typeof res.board.revision === 'number'
              ? res.board.revision > latestKnownRev
              : res.board.updatedAt > activeBoard.updatedAt;
          if (
            isNewerRevision &&
            !boardSaveTimersRef.current[activeKey] &&
            !boardSaveInFlightRef.current[activeKey] &&
            !pendingBoardDraftRef.current[activeKey] &&
            !dirtyBoardRef.current[activeKey]
          ) {
            if (typeof res.board.revision === 'number') {
              latestServerRevisionRef.current[activeKey] = res.board.revision;
            }
            clearBoardGeometryHistory();
            setBoardEdits(prev => ({ ...prev, [activeKey]: res.board }));
          }
        })
        .catch(() => {});
    };
    const timer = window.setInterval(pollOnce, 6000);
    const onVisibility = () => {
      if (document.visibilityState === 'visible') pollOnce();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [demo, activeBoard?.id, activeBoard?.revision, activeBoard?.updatedAt, clearBoardGeometryHistory, effectiveBoardProject]);
  useExperienceReady('design', `${params.get('project') ?? ''}:${draftId ?? (boardId || 'workspace')}`,
    Boolean(workspace || activeBoardReady) && !boardDeepLinkLoading && panels.ready, panels.failed);
  const coverPending = !draftId && workspace?.coverPending;
  useEffect(() => {
    if (!coverPending || source.loading || source.error) return;
    const timer = window.setTimeout(refreshWorkspace, 2500);
    return () => window.clearTimeout(timer);
  }, [coverPending, project, loadPath, source.loading, source.error, refreshWorkspace]);
  const permissions = workspace?.permissions;
  const openFeedbackCount = entry?.feedback?.filter(row => row.status !== 'closed').length ?? 0;
  const buildPrompt = entry ? designBuildPrompt(entry) : null;
  const requirementKey = params.get('brief');
  const requirement = workspace?.requirements?.find(row => row.designKey === requirementKey);
  const draftRequirement = entry?.designKey ? workspace?.requirements?.find(row => row.designKey === entry.designKey) : undefined;
  const assignment = workspace?.designs.find(row => row.id === assignReviewers);
  const framework = !libraryFilter && !entry ? workspace?.frameworks.find(row => row.id === frameworkId) : undefined;
  const hasExplicitProject = params.has('project');
  const workspaceLoadedForProject = workspace?.projectId === project;
  const hasMatchedFramework = Boolean(framework);
  const candidateProjectIds = options
    .map(item => item.id)
    .filter(id => Boolean(id) && id !== project)
    .join(',');
  useEffect(() => {
    if (
      hasExplicitProject ||
      demo ||
      !frameworkId ||
      libraryFilter ||
      draftId ||
      !workspaceLoadedForProject ||
      hasMatchedFramework ||
      !candidateProjectIds
    ) {
      return undefined;
    }
    const candidates = candidateProjectIds.split(',').filter(Boolean);
    let cancelled = false;
    void (async () => {
      for (const candidateId of candidates) {
        if (cancelled) return;
        try {
          const data = await apiRequest<DesignWorkspace>(`${designPath(candidateId)}?view=summary`);
          if (cancelled) return;
          if (data?.frameworks?.some(item => item.id === frameworkId)) {
            setParams(
              current => {
                if (current.has('project') || current.get('framework') !== frameworkId) return current;
                const next = new URLSearchParams(current);
                next.set('project', candidateId);
                return next;
              },
              { replace: true },
            );
            return;
          }
        } catch {
          /* skip inaccessible project */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    hasExplicitProject,
    demo,
    frameworkId,
    libraryFilter,
    draftId,
    workspaceLoadedForProject,
    hasMatchedFramework,
    candidateProjectIds,
    setParams,
  ]);
  const frameworkVersion = framework?.versions.find(row => row.version === Number(params.get('version')));
  const frameworkList = params.get('view') === 'frameworks';
  const waysLibrary = params.get('view') === 'ways';
  const version = entry?.versions.find(row => row.version === Number(versionParam)) ?? (entry ? latestDesign(entry) : undefined);
  const handoffBlocks = Boolean(version?.handoff && version.handoff.status !== 'passed' && version.handoff.status !== 'legacy'
    && entry?.frozen !== version.version);
  useEffect(() => {
    const retryAt = version?.handoff?.retryAt;
    if (version?.handoff?.status !== 'running' && !retryAt) return;
    const timer = window.setTimeout(refreshWorkspace, retryAt ? 15_000 : 1800);
    return () => window.clearTimeout(timer);
  }, [version?.handoff?.status, version?.handoff?.retryAt, refreshWorkspace, reload]);
  const canFreeze = permissions?.review && (!entry?.reviewers?.length || entry.reviewers.some(reviewer => reviewer.id === permissions.actorId));
  const canSwitch = canFreeze || permissions?.implementation;
  const canUnfreeze = permissions?.review && (permissions.steward || canFreeze);
  const activeUpgrade = entry?.upgrade?.status === 'active' ? entry.upgrade : undefined;
  const versionGap = entry?.versionGap;
  const panel = params.get('panel');
  const draftVisible = !demo && !requirementKey && !framework && Boolean(entry && version);
  const currentSwitch = draftVisible && switchNotice?.designId === entry?.id ? switchNotice : undefined;
  useEffect(() => {
    if (!currentSwitch) return;
    const frame = window.requestAnimationFrame(() => switchNoticeRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [currentSwitch]);
  const requestedBaseline = Number(params.get('baseline'));
  const linkedUnfreeze = draftVisible && canUnfreeze && panel === 'unfreeze' && entry && entry.frozen === requestedBaseline
    ? { id: entry.id, version: requestedBaseline } : undefined;
  const unfreeze = unfreezeTarget ?? linkedUnfreeze;
  const freeze: typeof freezeTarget = freezeTarget ?? (draftVisible && panel === 'freeze' && entry && version
    ? { id: entry.id, version: version.version } : undefined);
  const fromUpgradeId = freeze?.expectedUpgradeId;
  const canEditBaseline = fromUpgradeId ? canSwitch && activeUpgrade?.id === fromUpgradeId : canFreeze && !activeUpgrade;
  const showCandidates = draftVisible && permissions?.review && entry?.frozen === version?.version
    && (extract || (panel === 'framework-candidates' && (!versionParam || Number(versionParam) === version?.version)));
  const canAssign = permissions?.write && entry && (permissions.steward || latestDesign(entry).publisher.id === permissions.actorId);
  const pinnedFramework = workspace?.frameworks.find(row => row.id === version?.framework)?.versions.find(row => row.version === version?.frameworkVersion);
  const requestedTab = params.get('tab');
  /* V26（用户：反馈和资料不应该在交付，而是在记录；记录里要有一个能点进去看真正反馈的地方）：
   * 记录页两个视图——按版本（log 不写）和反馈和资料（log=delivery，part/fb/file 照旧）。旧地址 tab=delivery&full=delivery&part=… 打开记录里的反馈和资料。 */
  const recordDelivery = isDesignRecordDelivery(params, hash);
  const tab = requestedTab === 'accept' || requestedTab === 'delivery' && params.get('part') === 'checks' ? 'accept'
    : requestedTab === 'log' || recordDelivery ? 'log' : 'delivery';
  const roundSwitch = draftVisible && tab === 'accept' && entry && version && activeUpgrade?.targetVersion === version.version
    && !entry.runs.some(run => run.version === version.version) && activeUpgrade.replaces;
  const visibleSwitch = currentSwitch ?? (roundSwitch && entry && activeUpgrade ? {
    designId: entry.id, from: roundSwitch.targetVersion, to: activeUpgrade.targetVersion, upgradeId: activeUpgrade.id, undoing: false,
  } : undefined);
  const logView = recordDelivery ? 'delivery' : params.get('log') === 'versions' || params.get('thread') ? 'versions' : 'timeline';
  const recordTabs = (view: string) => onChange({ tab: 'log', log: view, part: '', fb: '', file: '', about: '', thread: '' }, true);
  const comparing = tab === 'delivery' && (requestedTab === 'diff' || params.get('compare') === '1');
  const requestedFull = params.get('full');
  const fullView: DesignFullView | undefined = tab !== 'delivery' ? undefined
    : requestedFull === 'need' || requestedFull === 'notes' || requestedFull === 'delivery' ? requestedFull
    : requestedTab === 'need' ? 'need'
    : requestedTab === 'rationale' || requestedTab === 'notes' || requestedTab === 'spec' ? 'notes' : undefined;
  const sideClosed = params.get('side') === 'off';
  const pane = params.get('pane');
  const sideTab: SideTab = pane === 'comments' || pane === 'points' || pane === 'deliver' ? pane : 'demo';
  const availablePanes = new Set(version?.screens.flatMap(({ route }) => route.startsWith('#/design?')
    ? new URLSearchParams(route.slice('#/design?'.length)).getAll('pane') : []));
  const guidedDelivery = Boolean(version?.screens.length && (
    version.demo?.length || version.goals?.length || designProgramEvidenceRequired(version)
    || (availablePanes.has('comments') && availablePanes.has('deliver'))
  ));
  const frameworkTab = frameworkTabs.find(value => value === params.get('tab')) ?? 'overview';
  const screenParam = params.get('screen') ?? undefined;
  const commentParam = params.get('comment') ?? undefined;
  /* V25：右栏「对话」和记录页右侧打开的是哪一条对话（f:反馈编号 或 c:评论编号），写进地址，刷新和分享都还在 */
  const threadParam = params.get('thread') ?? undefined;
  /* V26：「在画面上评论」的放置状态和位置放在页面上，画布画评论点，右栏「评论」写正文 */
  const [pinDraft, setPinDraft] = useState<SidePin>();
  useEffect(() => { setPinDraft(undefined); }, [entry?.id, version?.version]);
  const sceneDraft = entry && version ? `${entry.id}/${version.version}/${screenParam ?? ''}` : '';
  const screenOrderKey = entry && version ? entry.id + '/' + version.version : '';
  const allScreens = allSideScreens === screenOrderKey;
  const arranged = version?.highlights ? arrangeScreens(version, screenOrder, allScreens, screenParam) : undefined;
  const defaultScene = version && (screenParam ? defaultDesignScreen(version, screenParam)
    : arranged?.steps[0]?.screen ?? defaultDesignScreen(version));
  const scene = selectedScene?.draft === sceneDraft ? selectedScene.screen
    : defaultScene;
  /* V28：换了画面，在别的画面上点下的评论位置作废（A-74：切换画面或版本后草稿清除） */
  useEffect(() => { setPinDraft(undefined); }, [scene?.id]);
  const rememberScene = useCallback((screen?: DesignScreen) => setScene(current =>
    current?.draft === sceneDraft && current.screen === screen ? current : { draft: sceneDraft, screen }), [sceneDraft]);
  const compareFrom = Number(params.get('compareFrom') ?? params.get('from')) || undefined;
  const currentVersion = entry ? latestDesign(entry).version : undefined;
  const activeFeedback = permissions?.feedback ? entry?.feedback?.filter(row => designFeedbackAwaitsViewer(entry, row, permissions.actorId)).length : 0;
  const readKey = permissions?.actorId && project + '/' + permissions.actorId;
  const [read, setRead] = useState<{ key: string; viewer: DesignViewerState }>();
  const viewer = read?.key === readKey && read ? read.viewer : workspace?.viewer ?? emptyDesignViewer;
  const serverReading = Boolean(workspace?.viewer);
  const boardReadStorageKey = project ? `cds.design.viewed-boards.${project}.${permissions?.actorId ?? 'anon'}` : '';
  const [viewedBoardsState, setViewedBoardsState] = useState<{
    key: string;
    map: Record<string, { revision?: number; updatedAt: string }>;
  }>(() => ({ key: '', map: {} }));
  useEffect(() => {
    if (!boardReadStorageKey || typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(boardReadStorageKey);
      const parsed = raw ? (JSON.parse(raw) as Record<string, { revision?: number; updatedAt: string }>) : {};
      setViewedBoardsState({
        key: boardReadStorageKey,
        map: parsed && typeof parsed === 'object' ? parsed : {},
      });
    } catch {
      setViewedBoardsState({ key: boardReadStorageKey, map: {} });
    }
  }, [boardReadStorageKey]);
  const viewedBoards = viewedBoardsState.key === boardReadStorageKey ? viewedBoardsState.map : {};
  useEffect(() => {
    if (!boardReadStorageKey || draftId || !activeBoard || !activeBoardReady) return;
    setViewedBoardsState(prev => {
      const base = prev.key === boardReadStorageKey ? prev.map : {};
      const existing = base[activeBoard.id];
      if (
        existing &&
        existing.updatedAt === activeBoard.updatedAt &&
        existing.revision === activeBoard.revision
      ) {
        return prev.key === boardReadStorageKey ? prev : { key: boardReadStorageKey, map: base };
      }
      const nextMap = {
        ...base,
        [activeBoard.id]: {
          ...(activeBoard.revision !== undefined ? { revision: activeBoard.revision } : {}),
          updatedAt: activeBoard.updatedAt,
        },
      };
      if (typeof window !== 'undefined') {
        try {
          window.localStorage.setItem(boardReadStorageKey, JSON.stringify(nextMap));
        } catch {
          /* ignore quota errors */
        }
      }
      return { key: boardReadStorageKey, map: nextMap };
    });
  }, [boardReadStorageKey, draftId, activeBoard, activeBoardReady]);
  const markAllChangesRead = useCallback((scope?: { designIds: readonly string[]; boardIds: readonly string[] }) => {
    const allowedBoards = scope ? new Set(scope.boardIds) : null;
    if (boardReadStorageKey && (!allowedBoards || allowedBoards.size > 0)) {
      const targetBoards = allowedBoards ? boards.filter(b => allowedBoards.has(b.id)) : boards;
      if (targetBoards.length > 0) {
        setViewedBoardsState(prev => {
          const base = prev.key === boardReadStorageKey ? prev.map : {};
          const nextMap = { ...base };
          for (const b of targetBoards) {
            nextMap[b.id] = {
              ...(b.revision !== undefined ? { revision: b.revision } : {}),
              updatedAt: b.updatedAt,
            };
          }
          if (typeof window !== 'undefined') {
            try {
              window.localStorage.setItem(boardReadStorageKey, JSON.stringify(nextMap));
            } catch {
              /* ignore quota errors */
            }
          }
          return { key: boardReadStorageKey, map: nextMap };
        });
      }
    }
    if (!readKey || !workspace) return;
    const allowedDesigns = scope ? new Set(scope.designIds) : null;
    if (allowedDesigns && allowedDesigns.size === 0) return;
    const baseViewer = read?.key === readKey && read ? read.viewer : workspace.viewer ?? emptyDesignViewer;
    const unreadEntries: Array<{ projectId: string; id: string; version: number; feedbackAt?: string; recordAt?: string }> = [];
    const optimisticDesigns = { ...baseViewer.designs };
    const cachedSummaryDesigns = previousList?.summary?.projectId === project ? previousList.summary.designs : undefined;
    for (const item of workspace.designs) {
      if (item.readOnlyDemo) continue;
      if (allowedDesigns && !allowedDesigns.has(item.id)) continue;
      const itemProject = (allProjectsMode ? (allProjectsDesign.entryProjectByRef.get(item)?.id ?? allProjectsDesign.entryProjectMap[item.id]?.id) : undefined) || project;
      const latestVer = latestDesign(item).version;
      const cachedSummaryFeedbackAt = cachedSummaryDesigns?.find(row => row.id === item.id)?.librarySummary?.latestFeedbackAt;
      const fbAt = effectiveDesignFeedbackAt(item, cachedSummaryFeedbackAt);
      const recAt = latestDesignRecordAt(item) || undefined;
      const old = optimisticDesigns[item.id];
      if (
        !old ||
        old.version < latestVer ||
        (fbAt && fbAt > (old.feedbackAt ?? '')) ||
        (recAt && recAt > (old.recordAt ?? ''))
      ) {
        unreadEntries.push({ projectId: itemProject, id: item.id, version: latestVer, feedbackAt: fbAt, recordAt: recAt });
        optimisticDesigns[item.id] = {
          version: Math.max(old?.version ?? 0, latestVer),
          ...(fbAt ? { feedbackAt: fbAt } : old?.feedbackAt ? { feedbackAt: old.feedbackAt } : {}),
          ...(recAt ? { recordAt: recAt } : old?.recordAt ? { recordAt: old.recordAt } : {}),
        };
      }
    }
    if (unreadEntries.length === 0) return;
    setRead({
      key: readKey,
      viewer: { ...baseViewer, lastVisitAt: new Date().toISOString(), designs: optimisticDesigns },
    });
    if (serverReading && project) {
      void (async () => {
        for (const u of unreadEntries) {
          try {
            const targetProject = u.projectId || project;
            const res = await apiRequest<{ projectId: string; viewer: DesignViewerState }>(
              designPath(targetProject) + '/viewed',
              {
                method: 'POST',
                body: {
                  kind: 'design',
                  designId: u.id,
                  version: u.version,
                  ...(u.feedbackAt ? { feedbackAt: u.feedbackAt } : {}),
                  ...(u.recordAt ? { recordAt: u.recordAt } : {}),
                },
              },
            );
            if (res.projectId === targetProject) {
              setRead(cur => {
                if (cur && cur.key === readKey) {
                  return {
                    key: readKey,
                    viewer: {
                      ...res.viewer,
                      designs: { ...cur.viewer.designs, ...res.viewer.designs },
                    },
                  };
                }
                return { key: readKey, viewer: res.viewer };
              });
            }
          } catch {
            /* ignore transient network error */
          }
        }
      })();
    }
  }, [allProjectsDesign.entryProjectByRef, allProjectsDesign.entryProjectMap, allProjectsMode, boardReadStorageKey, boards, previousList, project, read, readKey, serverReading, workspace]);
  const dismissedStatusStorageKey = project ? `cds.design.dismissed-status.${project}.${permissions?.actorId ?? 'anon'}` : '';
  const [dismissedStatusState, setDismissedStatusState] = useState<{
    key: string;
    map: Record<string, string>;
  }>(() => ({ key: '', map: {} }));
  useEffect(() => {
    if (!dismissedStatusStorageKey || typeof window === 'undefined') return;
    try {
      const raw = window.localStorage.getItem(dismissedStatusStorageKey);
      const parsed = raw ? (JSON.parse(raw) as Record<string, string>) : {};
      setDismissedStatusState({
        key: dismissedStatusStorageKey,
        map: parsed && typeof parsed === 'object' ? parsed : {},
      });
    } catch {
      setDismissedStatusState({ key: dismissedStatusStorageKey, map: {} });
    }
  }, [dismissedStatusStorageKey]);
  const dismissedStatusMap = dismissedStatusState.key === dismissedStatusStorageKey ? dismissedStatusState.map : {};
  const dismissEntryStatusReminder = useCallback((targetEntry: DesignEntry) => {
    const signature = designStatusReminderSignature(targetEntry);
    if (dismissedStatusStorageKey) {
      setDismissedStatusState(prev => {
        const base = prev.key === dismissedStatusStorageKey ? prev.map : {};
        const nextMap = { ...base, [targetEntry.id]: signature };
        if (typeof window !== 'undefined') {
          try {
            window.localStorage.setItem(dismissedStatusStorageKey, JSON.stringify(nextMap));
          } catch {
            /* ignore quota errors */
          }
        }
        return { key: dismissedStatusStorageKey, map: nextMap };
      });
    }
    markAllChangesRead({ designIds: [targetEntry.id], boardIds: [] });
    setNotice('已消除当前状态提醒；有新版本或新交接动态时会再次提醒。');
  }, [dismissedStatusStorageKey, markAllChangesRead]);

  const preVisitRecordReadAtRef = useRef<{ key: string; at?: string }>();
  const activeVisitKey = entry ? `${readKey ?? ''}/${entry.id}` : '';
  if (entry && preVisitRecordReadAtRef.current?.key !== activeVisitKey) {
    preVisitRecordReadAtRef.current = {
      key: activeVisitKey,
      at: viewer.designs?.[entry.id]?.recordAt,
    };
  } else if (!entry && preVisitRecordReadAtRef.current) {
    preVisitRecordReadAtRef.current = undefined;
  }

  const isViewingLatestVersion = Boolean(version && currentVersion !== undefined && version.version >= currentVersion);
  const viewedVersion = draftVisible ? version?.version : undefined;
  const viewedDesign = draftVisible ? entry?.id : undefined;
  const summaryEntryForViewed = entry
    ? (previousList?.summary?.projectId === project
      ? previousList.summary.designs.find(row => row.id === entry.id)
      : undefined)
      ?? workspace?.designs.find(row => row.id === entry.id)
    : undefined;
  const viewedFeedback = draftVisible && entry && isViewingLatestVersion
    && (params.get('part') !== 'files' && !params.has('file'))
    ? effectiveDesignFeedbackAt(entry, summaryEntryForViewed?.librarySummary?.latestFeedbackAt)
    : undefined;
  const viewedRecord = draftVisible && entry && isViewingLatestVersion ? latestDesignRecordAt(entry) || undefined : undefined;
  const viewedBrief = requirement?.designKey;
  const viewedBriefAt = requirement?.sharedAt;
  const viewingLibrary = !requirementKey && !draftId && !boardId && !activeBoard && !framework && !frameworkList && !waysLibrary;
  const allProjectsVisitedKey = allProjectsMode && viewingLibrary && serverReading && allProjectsDesign.loadedProjectIds.length > 0
    ? allProjectsDesign.loadedProjectIds.join(',') : '';
  useEffect(() => {
    if (!allProjectsVisitedKey) return;
    const controller = new AbortController();
    for (const targetProject of allProjectsVisitedKey.split(',')) {
      if (!targetProject) continue;
      void apiRequest<{ projectId: string; viewer: DesignViewerState }>(designPath(targetProject) + '/viewed',
        { method: 'POST', body: { kind: 'library' }, signal: controller.signal }).catch(() => {});
    }
    return () => controller.abort();
  }, [allProjectsVisitedKey]);
  useEffect(() => {
    if (!readKey) return;
    const mark = viewedDesign && viewedVersion ? { kind: 'design', designId: viewedDesign, version: viewedVersion,
      ...(viewedFeedback ? { feedbackAt: viewedFeedback } : {}), ...(viewedRecord ? { recordAt: viewedRecord } : {}) }
      : viewedBrief && viewedBriefAt ? { kind: 'brief', designKey: viewedBrief, sharedAt: viewedBriefAt }
        : viewingLibrary && !allProjectsMode ? { kind: 'library' } : undefined;
    if (!mark) return;
    if (viewedDesign && viewedVersion || viewedBrief && viewedBriefAt) {
      setRead(current => {
        const base = current?.key === readKey ? current.viewer : workspace?.viewer ?? emptyDesignViewer;
        if (viewedDesign && viewedVersion) {
          const old = base.designs?.[viewedDesign];
          const feedbackAt = [old?.feedbackAt ?? '', viewedFeedback ?? ''].sort().at(-1);
          const recordAt = [old?.recordAt ?? '', viewedRecord ?? ''].sort().at(-1);
          const updated = { version: Math.max(old?.version ?? 0, viewedVersion), ...(feedbackAt ? { feedbackAt } : {}),
            ...(recordAt ? { recordAt } : {}) };
          return { key: readKey, viewer: { ...base, designs: { ...base.designs, [viewedDesign]: updated } } };
        }
        return { key: readKey, viewer: { ...base, briefs: { ...base.briefs, [viewedBrief!]: viewedBriefAt! } } };
      });
    }
    if (!serverReading) return;
    const controller = new AbortController();
    void apiRequest<{ projectId: string; viewer: DesignViewerState }>(designPath(project) + '/viewed',
      { method: 'POST', body: mark, signal: controller.signal }).then(result => {
      if (!controller.signal.aborted && result.projectId === project) {
        setRead(cur => (cur && cur.key === readKey && allProjectsMode
          ? { key: readKey, viewer: { ...cur.viewer, designs: { ...cur.viewer.designs, ...result.viewer.designs }, briefs: { ...cur.viewer.briefs, ...result.viewer.briefs } } }
          : { key: readKey, viewer: result.viewer }));
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [allProjectsMode, readKey, project, serverReading, viewedDesign, viewedVersion, viewedFeedback, viewedRecord, viewedBrief, viewedBriefAt, viewingLibrary]);
  const objectScope = entry?.scope ?? activeBoard?.scope ?? requirement?.scope;
  const objectSystem = workspace?.systems?.find(row => row.id === objectScope?.systemId);
  const objectModule = objectSystem?.modules.find(row => row.id === objectScope?.moduleId);
  const canvas = !demo && !!entry && tab === 'delivery';
  useEffect(() => {
    const source = deliveryReturn.current;
    if (!recordDelivery || !source || entry?.id !== source.designId || version?.version !== source.version) return;
    const frame = requestAnimationFrame(() => {
      const element = document.getElementById(source.origin);
      if (!element) return;
      for (let parent = element.closest('details'); parent; parent = parent.parentElement?.closest('details') ?? null) {
        parent.open = true;
      }
      element.scrollIntoView({ block: 'center' });
      element.focus({ preventScroll: true });
      deliveryReturn.current = undefined;
    });
    return () => cancelAnimationFrame(frame);
  }, [entry?.id, version?.version, recordDelivery]);
  const needsDetail = (id: string, version: number) =>
    !workspace?.designs.some(entry => entry.id === id && entry.versions.some(row => row.version === version && row.prototypeId));
  const modalProjectId = review?.projectId || project;
  const largeProjectId = large?.projectId || project;
  const modalSource = usePlanningRead<DesignWorkspace>(authorized && review && modalProjectId
    && (needsDetail(review.entryId, review.version) || needsDetail(review.entryId, review.sourceVersion))
    ? designDetailPath(modalProjectId, review.entryId, review.version, review.sourceVersion) : null, reload);
  const largeSource = usePlanningRead<DesignWorkspace>(authorized && large && largeProjectId && needsDetail(large.entryId, large.version)
    ? designDetailPath(largeProjectId, large.entryId, large.version) : null, reload);
  const modalEntry = (modalSource.data ?? workspace)?.designs.find(item => item.id === review?.entryId);
  const reviewComment = modalEntry?.comments.find(item => item.id === review?.commentId);
  const reviewVersion = modalEntry?.versions.find(item => item.version === review?.version);
  const largeEntry = (largeSource.data ?? workspace)?.designs.find(item => item.id === large?.entryId);
  const largeVersion = largeEntry?.versions.find(item => item.version === large?.version);
  /* 桌面端大屏里标题、工具和画面列表浮在画面上，2.5 秒不动就收起；动鼠标、按键、点一下就回来；移动端/窄屏禁止自动藏栏，确保退出按钮永驻可点 */
  const largeFull = useRef(false), largeTimer = useRef<number>();
  const [largeIdle, setLargeIdle] = useState(false);
  const wakeLarge = useCallback(() => {
    setLargeIdle(false);
    window.clearTimeout(largeTimer.current);
    const isNarrowOrTouch =
      typeof window !== 'undefined' &&
      (window.innerWidth < 768 ||
        (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches));
    if (isNarrowOrTouch) return;
    largeTimer.current = window.setTimeout(() => setLargeIdle(true), 2500);
  }, []);
  const largeOpen = Boolean(large);
  useEffect(() => {
    if (!largeOpen) return undefined;
    wakeLarge();
    /* 在全屏里按 Esc，浏览器先退出全屏、页面收不到按键：退出全屏就等于退出大屏 */
    const changed = () => {
      if (document.fullscreenElement) { largeFull.current = true; return; }
      if (!largeFull.current) return;
      largeFull.current = false; setLarge(undefined);
      window.requestAnimationFrame(() => returnFocus.current?.isConnected && returnFocus.current.focus());
    };
    document.addEventListener('fullscreenchange', changed);
    return () => { document.removeEventListener('fullscreenchange', changed); window.clearTimeout(largeTimer.current); setLargeIdle(false); };
  }, [largeOpen, wakeLarge]);
  const onChange = (fields: Record<string, string>, replace = false) => {
    setParams(current => {
      const next = new URLSearchParams(current);
      next.delete('recordProof');
      for (const [key, value] of Object.entries(fields)) {
        if (value) next.set(key, value);
        else next.delete(key);
      }
      return next;
    }, { replace });
    setIssue(''); setNotice('');
  };
  const dismissPanel = (name: string) => {
    if (panel !== name) return;
    const next = new URLSearchParams(params);
    next.delete('panel');
    next.delete('baseline');
    setParams(next, { replace: true });
  };
  const setControlOpen = useCallback((next: boolean) => setParams(current => {
    const updated = new URLSearchParams(current);
    if (next) updated.set('panel', 'control');
    else if (updated.get('panel') === 'control') updated.delete('panel');
    return updated;
  }, { replace: true }), [setParams]);
  const closeUnfreeze = () => { setUnfreeze(undefined); dismissPanel('unfreeze'); };
  const closeFreeze = () => { setFreezeTarget(undefined); setFreezeReason(''); dismissPanel('freeze'); };
  const selectEntry = (id: string) => {
    deliveryReturn.current = undefined;
    onChange({ design: id, board: '', draft: '', sheet: '', frame: '', kind: '', framework: '', brief: '', tab: '', version: '', view: '', overview: '', scope: '', screen: '', comment: '', compareFrom: '', from: '', panel: '', baseline: '', side: '', pane: '', run: '', check: '', log: '', ...deliveryQuery,
      ...(!id && !module && !group && entry ? (entry.scope ? { system: entry.scope.systemId, module: entry.scope.moduleId }
        : { group: latestDesign(entry).group ?? '' }) : {}) });
  };
  const effectiveBoardPermissions = permissions ?? activeBoardDetailData?.actor;
  const boardActor = effectiveBoardPermissions
    ? {
        id: effectiveBoardPermissions.actorId,
        ownerUserId: effectiveBoardPermissions.ownerUserId,
        kind: effectiveBoardPermissions.human !== false ? ('human' as const) : ('agent' as const),
        steward: Boolean(effectiveBoardPermissions.steward),
        permissions: ['read', ...(effectiveBoardPermissions.write ? ['write'] : [])],
      }
    : undefined;
  const canMutateActiveBoard = !demo && Boolean(activeBoard && boardActor && canActorMutateBoard(activeBoard, boardActor));
  const canManageActiveBoardOwnership = !demo && Boolean(activeBoard && boardActor && canActorManageBoardOwnership(activeBoard, boardActor));
  const canPromoteBoardToDesign = !demo && Boolean(effectiveBoardPermissions?.write);
  const forkPersonalBoard = async (sourceBoard: DesignBoardEntry) => {
    const targetProject = effectiveBoardProject;
    if (!targetProject || demo) return;
    setIssue('');
    try {
      const res = await apiRequest<{ projectId: string; board?: DesignBoardEntry }>(
        `${designPath(targetProject)}/boards`,
        {
          method: 'POST',
          body: {
            title: `${sourceBoard.title}（副本）`.slice(0, 180),
            ...(sourceBoard.scope ? { scope: sourceBoard.scope } : {}),
            ...(sourceBoard.group ? { group: sourceBoard.group } : {}),
            visibility: 'team',
            defaultLayout: sourceBoard.defaultLayout,
            frames: sourceBoard.frames.map(({ votes: _v, comments: _c, ...rest }) => rest),
            ...(sourceBoard.notes?.length ? { notes: sourceBoard.notes } : {}),
            ...(sourceBoard.edges?.length ? { edges: sourceBoard.edges } : {}),
          },
        },
      );
      if (res?.board) {
        const saved = res.board;
        if (typeof saved.revision === 'number') {
          latestServerRevisionRef.current[boardStateKey(targetProject, saved.id)] = saved.revision;
        }
        setCreatedBoards(prev => [saved, ...prev.filter(item => item.id !== saved.id)]);
        refreshWorkspace();
        onChange({ board: saved.id, draft: '', sheet: '', frame: '', note: '', mode: '', scope: '', from: '', overview: '', panel: '' });
        setNotice(`已复制为新草稿 ${saved.id}`);
      }
    } catch (err) {
      setIssue(err instanceof Error ? err.message : '复制草稿失败，请稍后重试');
    }
  };
  const selectFramework = (id: string, targetTab: (typeof frameworkTabs)[number] = 'overview') => {
    const fwProject = allProjectsMode ? (allProjectsDesign.frameworkProjectMap[id] || project) : '';
    onChange({
      ...(fwProject ? { project: fwProject } : {}),
      design: '', board: '', draft: '', sheet: '', frame: '', framework: id, tab: targetTab, version: '', view: '', overview: '', scope: '', from: '', compareFrom: '', panel: '', baseline: '', mode: '',
    });
  };
  const changeLibrary = (fields: Record<string, string>) => {
    const keepFrameworkFilter = frameworkId && libraryFilter && fields.framework !== '' && !fields.view;
    onChange(keepFrameworkFilter ? { ...fields, view: 'library' } : fields, Object.hasOwn(fields, 'q'));
  };
  const openReview = (row: DesignEntry, comment: DesignComment, version: DesignVersion) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const ownerId = allProjectsMode
      ? (allProjectsDesign.entryProjectByRef.get(row)?.id ?? allProjectsDesign.entryProjectMap[row.id]?.id ?? project)
      : project;
    setReview({ projectId: ownerId, entryId: row.id, commentId: comment.id, version: version.version, sourceVersion: comment.version });
  };
  const openLarge = (row: DesignEntry, targetVersion: DesignVersion) => {
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    /* 大屏就是真全屏：只能在这次点击里向浏览器要，离开点击就要不到了。浏览器不给（如 iPhone）就铺满窗口 */
    const root = document.documentElement;
    if (!document.fullscreenElement && root.requestFullscreen) root.requestFullscreen({ navigationUI: 'hide' }).catch(() => undefined);
    const activeScreenId = row.id === entry?.id && targetVersion.version === version?.version ? scene?.id : undefined;
    const ownerId = allProjectsMode
      ? (allProjectsDesign.entryProjectByRef.get(row)?.id ?? allProjectsDesign.entryProjectMap[row.id]?.id ?? project)
      : project;
    setLarge({ projectId: ownerId, entryId: row.id, version: targetVersion.version, ...(activeScreenId ? { screenId: activeScreenId } : {}) });
  };
  const replayFocus = () => window.requestAnimationFrame(() => returnFocus.current?.isConnected && returnFocus.current.focus());
  const closeLarge = () => {
    if (largeFull.current && document.fullscreenElement) document.exitFullscreen().catch(() => undefined);
    largeFull.current = false; setLarge(undefined); replayFocus();
  };
  const closeReview = () => { setReview(undefined); replayFocus(); };
  const openFull = (view: DesignFullView, fields?: Record<string, string>, trigger?: HTMLButtonElement) => {
    const menu = trigger?.closest<HTMLDetailsElement>('details[data-design-panel="design-info"]');
    const focused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    returnFocus.current = menu?.querySelector('summary') ?? focused;
    if (view === 'delivery') {
      onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', thread: '', ...(menu ? { panel: '', baseline: '' } : {}), ...fields });
      if (menu) menu.open = false;
      return;
    }
    onChange({ ...deliveryQuery, tab: 'delivery', full: view, compare: comparing ? '1' : '',
      ...(menu ? { panel: '', baseline: '' } : {}),
      screen: scene?.id ?? '', ...fields });
    if (menu) menu.open = false;
  };
  const closeFull = () => {
    onChange({ ...deliveryQuery, tab: 'delivery', compare: comparing ? '1' : '' });
    replayFocus();
  };

  const command = async (type: string, fields: Record<string, unknown>, onSaved?: (result?: DesignWriteResult) => void): Promise<boolean> => {
    if (writing.current) return false;
    writing.current = true;
    setBusy(true);
    setNotice(''); setIssue('');
    if (type !== 'implementation.switch') setSwitchNotice(undefined);
    const commandProject = allProjectsMode && typeof fields.designId === 'string'
      ? (allProjectsDesign.entryProjectMap[fields.designId]?.id || project)
      : project;
    const key = JSON.stringify([commandProject, type, fields]);
    const requestId = pending.current?.key === key ? pending.current.id : crypto.randomUUID();
    pending.current = { key, id: requestId };
    try {
      const endpoint = type === 'handoff.check' ? '/handoff/check' : type === 'feedback.attach' ? '/feedback/attachments'
        : type.startsWith('feedback.') || type.startsWith('turn.') || type.startsWith('control.') || ['brief.reply', 'brief.claim', 'brief.release'].includes(type) ? '/feedback' : '/commands';
      const response = await apiRequest<{ projectId: string; result?: DesignWriteResult }>(designPath(commandProject) + endpoint,
        { method: 'POST', body: { type, requestId, ...fields } });
      if (response.projectId !== commandProject) throw new Error('操作回执与当前项目不符');
      onSaved?.(response.result);
      pending.current = undefined;
      if (!onSaved) setNotice(type === 'reference.generate' ? '已提交补图，请在画廊查看进度。'
        : type === 'handoff.check' ? '已提交交接检查。' : '操作已保存');
      if (type !== 'reference.generate') {
        refreshWorkspace();
        refreshControl(value => value + 1);
      }
      return true;
    } catch (error) {
      setIssue(error instanceof Error ? error.message : '未能保存操作，请重试');
      if (type === 'implementation.switch' || type === 'framework.adopt' || type === 'design.parent') refreshWorkspace();
      return false;
    }
    finally { writing.current = false; setBusy(false); }
  };

  const switchImplementation = (designId: string, previous: Pick<DesignUpgrade, 'id' | 'targetVersion'>,
    to: number, reason?: string, undoing = false) => command('implementation.switch', {
    designId, version: to, expectedUpgradeId: previous.id, ...(reason ? { reason } : {}),
  }, result => {
    if (result?.type !== 'implementation.switch' || result.designId !== designId || result.version !== to || !result.upgradeId) {
      throw new Error('换版回执与当前稿件或实施版本不符');
    }
    setSwitchNotice({ designId, from: previous.targetVersion, to, upgradeId: result.upgradeId, undoing });
  });

  const frameworkOrigin = useCardGroupOrigin(frameworkId ? `framework:${frameworkId}:` : undefined);
  const sourceList = useCardOrigin(draftId ? `design:${draftId}` : boardId ? `board:${boardId}` :
    requirementKey ? `brief:${requirementKey}` : undefined) ?? frameworkOrigin;
  const libraryPath = sourceList ?? scopePath(project || options[0]?.id || effectiveBoardProject);
  const backFromBoard = useCallback(() => {
    // 左上角「返回」始终明确回到上级《设计》列表，绝不依赖脆弱的 history.go(-n) 步数，
    // 防止在演示/画布切换后退回演示页或一次跨越多个上级目录；同时保留卡片返回微高亮。
    if (boardId) setLastReturnedSurfaceCard(`board:${boardId}`);
    rawNavigate(libraryPath);
  }, [boardId, libraryPath, rawNavigate]);
  const [isMobileViewport, setIsMobileViewport] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  useEffect(() => {
    const sync = () => setIsMobileViewport(window.innerWidth < 768);
    sync();
    window.addEventListener('resize', sync);
    return () => window.removeEventListener('resize', sync);
  }, []);
  const folder = version?.group ?? activeBoard?.group ?? (requirement && workspace ? legacyRequirementGroup(requirement, workspace.designs) : undefined);
  const parent = activeBoard ? undefined
    : framework ? { name: '框架', href: scopePath(project) + '&view=frameworks' }
    : objectModule && objectScope ? { name: objectModule.name, href: scopePath(project, objectScope) }
    : folder && folder !== '未分组' ? { name: folder, href: scopePath(project, undefined, folder) }
    : undefined;
  const inDetail = authorized && Boolean(entry || activeBoard || (!draftId && boardId) || requirementKey || framework || frameworkList || waysLibrary || group || module);
  const unavailableProject = !allProjectsMode && !authorized && options.length > 0;
  const projectSwitcher = options.length > 0 && (
    <TopBarProjectSwitcher
      ariaLabel="设计项目"
      allowAll={!publicDemo}
      value={allProjectsMode ? '' : (authorized ? project : '')}
      unavailableValue={unavailableProject}
      placeholderLabel="选择设计项目"
      projects={options}
      className="dw-crumb-project-shell"
      selectClassName="dw-crumb-project"
      onChange={next => {
        if (!next) setParams(new URLSearchParams());
        else setParams(new URLSearchParams({ project: next }));
      }}
    />
  );
  const failingVersion = entry && failedBaseline(entry);
  const draftState = entry && designStatus(entry);
  const statusText = draftState === 'failed' && failingVersion
    ? `V${failingVersion} ${statusNames.failed}` : draftState === 'draft' && entry?.upgrade?.status === 'active'
      ? 'V' + entry.upgrade.targetVersion + ' 实施中' : draftState && statusNames[draftState];
  const locationNav = <nav className="cds-crumb dw-crumb" aria-label="位置" data-detail={inDetail || undefined}>
    <span className="dw-crumb-desktop">
      <span data-root="true">
        <MotionLink to="/project-list">CDS</MotionLink>
        <span aria-hidden="true" className="cds-crumb-divider" />
      </span>
      {inDetail ? <MotionLink to={libraryPath}>设计</MotionLink> : <span className={!projectSwitcher ? 'cds-crumb-active' : undefined}>设计</span>}
      {projectSwitcher && <><span aria-hidden="true" className="cds-crumb-divider" />{projectSwitcher}</>}
      {parent && parent.name !== '设计' && <><span aria-hidden="true" className="cds-crumb-divider" /><MotionLink className="dw-crumb-parent" to={parent.href}>{parent.name}</MotionLink></>}
      {waysLibrary && <><span aria-hidden="true" className="cds-crumb-divider" /><span className="cds-crumb-active" aria-current="page">验收方式</span></>}
      {activeBoard && !draftVisible && <>
        <span aria-hidden="true" className="cds-crumb-divider" />
        <MotionLink className="db-topbar-back" to={libraryPath}><ChevronLeft size={14} />返回主页</MotionLink>
        <span className="db-topbar-tag"><BoardCanvasGlyph size={12} />草稿</span>
        {!isMobileViewport && (
          <span className="db-board-select-wrap" title={`${activeBoard.id} · ${activeBoard.title}`}>
            <span className="db-board-select-display" aria-hidden="true">
              <code className="db-board-select-id">{activeBoard.id}</code>
              <span className="db-board-select-sep">·</span>
              <span className="db-board-select-title">{activeBoard.title}</span>
              <ChevronDown size={14} className="db-board-select-arrow" />
            </span>
            <select
              aria-label="切换草稿"
              data-testid="board-switcher"
              className="db-board-select"
              value={activeBoard.id}
              onChange={event => onChange({ board: event.target.value, draft: '', sheet: '', frame: '', mode: '', panel: '' })}
            >
              {boards.map(item => (
                <option key={item.id} value={item.id}>
                  {item.id} · {item.title}
                </option>
              ))}
            </select>
          </span>
        )}
        {!isMobileViewport && activeBoard.referencedByDesignId && (
          <button
            type="button"
            data-testid="board-referenced-by-chip"
            className="db-topbar-ref"
            onClick={() => selectEntry(activeBoard.referencedByDesignId!)}
          >
            <Link2 size={12} />
            已被设计稿 {activeBoard.referencedByDesignId} 引用
          </button>
        )}
        {!isMobileViewport && activeBoard.promotedDesignKey && (
          <span
            data-testid="board-promoted-brief-chip"
            className="db-topbar-ref"
          >
            已转需求 {activeBoard.promotedDesignKey}
          </span>
        )}
      </>}
      {!isMobileViewport && draftVisible && entry && version && <><span aria-hidden="true" className="cds-crumb-divider" /><span className="dw-crumb-draft" aria-current="page">
        <strong title={version.title}>{version.title}</strong><span className="dw-status" data-state={draftState}>{statusText}</span>
      </span></>}
    </span>
    {inDetail && <MotionLink className="dw-crumb-mobile" aria-label={parent?.name ?? '设计'} title={parent?.name ?? '设计'} to={parent?.href ?? libraryPath}><ChevronLeft size={15} />{parent?.name ?? '设计'}</MotionLink>}
  </nav>;
  const versionRun = entry?.runs.filter(run => run.version === version?.version).at(-1);
  const alertRun = entry && failingVersion && !versionRun ? currentDesignRun(entry) : versionRun;
  const acceptanceAlerts = alertRun?.cells.filter(cell => cell.status === 'failed') ?? [];
  const deployment = entry?.recordDeployment;
  const previousDeployment = alertRun && deployment?.status === 'changed'
    && deployment.version === alertRun.version && deployment.runId === alertRun.id;
  const commentTodos = permissions?.review && entry ? openReviews(entry).filter(({ comment }) =>
    permissions.steward || comment.author.id === permissions.actorId).length : 0;
  const requirementGaps = entry && version && draftRequirement ? needTrace(entry, version, draftRequirement).gaps : 0;
  const summaryTabLinks = entry && version && <nav className="dw-tablinks" aria-label="稿件标签">
    {tabs.map(([value, label, role]) => {
      const count = value === 'delivery' ? (activeFeedback ?? 0) + commentTodos + requirementGaps
        : value === 'accept' ? new Set(acceptanceAlerts.map(cell => cell.itemId)).size : undefined;
      const failedBase = value === 'accept' && count && alertRun && alertRun.version !== version.version
        ? alertRun.version : undefined;
      const prefix = failedBase ? `基线 V${failedBase} · ` : previousDeployment ? '上轮 ' : '';
      const badge = value === 'accept' ? `${prefix}${count} 项未过` : count;
      const details = value === 'delivery' ? count + ' 条待处理'
        : badge + (previousDeployment ? '，部署已变化，需重验' : '');
      return <button type="button" className="dw-tab" key={value} aria-current={tab === value} title={role}
        aria-label={count ? label + ' ' + details : undefined} onClick={() => {
          if (tab === value && !failedBase) { if (value === 'delivery' && fullView) closeFull(); return; }
          onChange({ tab: value, compareFrom: '', from: '', run: '', panel: '', screen: value === 'delivery' ? screenParam ?? '' : scene?.id ?? '',
            ...(failedBase ? { version: String(failedBase) } : {}), ...deliveryQuery });
        }}>
        {label}{count ? <small className="dw-tab-todo" data-count={count} data-negative={value === 'accept'} title={details}>{badge}</small> : null}
      </button>;
    })}
  </nav>;
  const canvasCommon = {
    command, canComment: Boolean(permissions?.review), canWrite: Boolean(permissions?.write),
    actorId: permissions?.actorId ?? '', steward: Boolean(permissions?.steward), commandBusy: busy,
    selectedTheme: canvasTheme, onThemeChange: setCanvasTheme, onThumbnailsUpdated: refreshWorkspace, revision: reload,
  };
  const switchFrom = activeUpgrade && canSwitch && tab === 'delivery' && !comparing && version && activeUpgrade.targetVersion !== version.version
    ? activeUpgrade : undefined;
  const versionOptions = entry && version ? [...entry.versions].reverse().map(row => {
    const implementation = activeUpgrade
      ? activeUpgrade.targetVersion === row.version ? ' · 正在实施'
        : row.version === version.version ? ` · 实施 V${activeUpgrade.targetVersion}` : ''
      : entry.frozen === row.version ? ' · 实施基线'
        : row.version === version.version && entry.frozen !== undefined ? ` · 基线 V${entry.frozen}` : '';
    return { version: row.version, label: `V${row.version}${row.version === currentVersion ? ' · 最新' : ''}${implementation}` };
  }) : [];
  const activeVersionLabel = versionOptions.find(row => row.version === version?.version)?.label ?? (version ? `V${version.version}` : '');
  // 窄屏复用公共顶栏的空余空间，稿件操作放在位置导航外，保留菜单与返回入口。
  const mobileDraft = isMobileViewport && draftVisible && inDetail;
  const copyAction = entry && tab === 'delivery' && <CopyDesignBuildPrompt key={buildPrompt?.path ?? entry.id} prompt={buildPrompt} />;
  const renderDraftActions = (reminder: ReactNode) => entry && version && <div className="dw-tools dw-draft-actions">
    <span className="dw-select-shell dw-version-select-shell" data-disabled={comparing || undefined}
      title={comparing ? '对比时请在画布选择左右版本' : undefined}>
      <span className="dw-select-shell-display" aria-hidden="true">
        <span className="dw-select-shell-text" data-version={`V${version.version}`}>{activeVersionLabel}</span>
        <span className="dw-select-shell-arrow" />
      </span>
      <select className="dw-version-select dw-select-shell-native" value={version.version} aria-label="稿件版本" disabled={comparing}
        title={comparing ? '对比时请在画布选择左右版本' : undefined}
        onChange={event => onChange({ version: event.target.value, screen: '', compareFrom: '', from: '', run: '', panel: '',
          ...deliveryQuery, ...(fullView === 'need' || fullView === 'notes' ? { full: fullView } : {}) })}>
        {versionOptions.map(row => <option key={row.version} value={row.version}>{row.label}</option>)}
      </select>
    </span>
    {!mobileDraft && copyAction}
    <button className="ep-button ep-icon-button" type="button" aria-label="大屏" title="大屏" onClick={() => openLarge(entry, version)}><Maximize /></button>
    <details className="ep-new dw-info" data-design-panel="design-info" open={panel === 'design-info' || undefined}
      onToggle={event => { if (!event.currentTarget.open) dismissPanel('design-info'); }}>
      <summary className="ep-button ep-icon-button" aria-label="更多稿件操作" title="稿件信息和更多操作" data-action="design-info"><MoreHorizontal /></summary>
      <div className="dw-info-body dw-info-panel" role="dialog" aria-label="稿件信息和操作">
        <header className="dw-row"><strong>{entry.id}</strong><small>V{version.version} · {designDate(version.createdAt)}</small></header>
        {reminder}
        <dl>
          <dt>稿件</dt><dd>{version.title}</dd>
          <DesignRelations key={entry.id + '/' + (entry.parentLink?.revision ?? 0)} entry={entry}
            write={!!permissions?.write && !demo} busy={busy} command={command} />
          <dt>发布</dt><dd>{designPublisherLabel(version.publisher.label)}</dd>
          <dt>来源</dt><dd><code>{version.sourceCommit.slice(0, 12)}</code> · {designSourceNames[version.sourceVerification ?? 'declared']}</dd>
          <dt>{activeUpgrade ? '实施' : '基线'}</dt><dd>{activeUpgrade ? `正在实施 V${activeUpgrade.targetVersion}`
            : entry.frozen === undefined ? '尚未定稿' : `实施基线 V${entry.frozen}`}</dd>
          <dt>已实现</dt><dd>{entry.implementedVersion === undefined ? '待首次签收' : `V${entry.implementedVersion}`}
            {versionGap?.direction === 'behind' && ` · 落后 ${versionGap.count} 版`}
            {versionGap?.direction === 'ahead' && ` · 待回退 ${versionGap.count} 版`}</dd>
          <dt>需求</dt><dd>{draftRequirement
            ? <button className="ep-link" type="button" onClick={event => openFull('need', undefined, event.currentTarget)}>查看来源需求</button> : '无交接记录'}</dd>
          <dt>框架</dt><dd>{version.framework ? <Link className="ep-link" to={frameworkVersionPath(project, version)}>
            <FrameworkBadge id={version.framework} version={version.frameworkVersion}
              adopted={adoptedFrameworkVersion(workspace?.frameworks.find(row => row.id === version.framework))} />
          </Link> : '未绑定框架'}</dd>
          <dt>评审人</dt><dd>{entry.reviewers?.map(reviewer => reviewer.label).join('、') || '待指定'}</dd>
          <dt>说明</dt><dd>{version.note || '本版未附发布说明'}
            {version.tags.length > 0 && <nav className="dw-draft-tags" aria-label="稿件分类">{version.tags.map(tag =>
              <Link className="ep-link" to={'/design?' + new URLSearchParams({ project, tag })} key={tag}>#{tag}</Link>)}</nav>}</dd>
          <dt>决策</dt><dd className="dw-draft-tags">{version.decisionIds.length ? version.decisionIds.map(id =>
            <Link className="ep-link" key={id} to={`/engineering-planning?project=${encodeURIComponent(project)}&kind=decision&item=${encodeURIComponent(id)}`}>{id}</Link>) : '未关联决策'}</dd>
        </dl>
        <SkillGuide designId={entry.id} version={version.version} buildPrompt={buildPrompt} handoffBlocks={handoffBlocks} />
        <footer className="dw-row">
          {version.handoff && version.handoff.status !== 'legacy' &&
            <button className="ep-button" type="button" onClick={event => openFull('delivery', { part: 'handoff' }, event.currentTarget)}>查看交接检查</button>}
          {canFreeze && !handoffBlocks && !activeUpgrade && entry.frozen !== version.version
            && <button className="ep-button" type="button" disabled={busy} data-action="freeze" onClick={() => setFreezeTarget({ id: entry.id, version: version.version })}>定为实施基线</button>}
          {canFreeze && !handoffBlocks && !activeUpgrade && (version.version === currentVersion || version.version === entry.frozen)
            && version.version !== entry.implementedVersion && <button className="ep-button" type="button" disabled={busy}
              data-action="start-upgrade" onClick={() => void command('implementation.start', {
                designId: entry.id, version: version.version, expectedBaseline: entry.frozen ?? null,
              })}>开始实施 V{version.version}</button>}
          {canFreeze && activeUpgrade && <button className="ep-button" type="button" disabled={busy}
            data-action="cancel-upgrade" onClick={() => setCancelUpgrade({ id: activeUpgrade.id, entryId: entry.id })}>结束实施 V{activeUpgrade.targetVersion}</button>}
          {permissions?.review && entry.frozen === version.version
            && <button className="ep-button" type="button" data-action="extract-framework" onClick={() => { setIssue(''); setExtract(true); }}><Layers />框架候选</button>}
          {canAssign && <button className="ep-button" type="button" onClick={() => setAssignReviewers(entry.id)}>设置评审人</button>}
          {canFreeze && version.sourceVerification === 'git' && (entry.frozen === version.version || entry.freezes?.some(row => row.version === version.version))
            && <button className="ep-button" type="button" onClick={() => setShare(true)}>固定版本分享</button>}
          {canUnfreeze && !activeUpgrade && entry.frozen !== undefined && <button className="ep-button dw-revoke-baseline" type="button" data-action="unfreeze"
            onClick={() => setUnfreeze({ id: entry.id, version: entry.frozen! })}>撤销定稿</button>}
        </footer>
      </div>
    </details>
  </div>;
  const timeline = tab === 'log' && logView === 'timeline';
  const renderDraftBar = (reminder: ReactNode) => entry && version &&
    <div className="dw-draft-bar">
      <div className="dw-draft-heading">
        <h1 title={version.title}>{version.title}</h1>
        <span className="dw-status" data-state={draftState}>
          {statusText?.startsWith(`V${version.version} `)
            ? <><span className="dw-same-version">V{version.version} </span>{statusText.slice(statusText.indexOf(' ') + 1)}</>
            : statusText}
        </span>
      </div>
      {renderDraftActions(reminder)}
    </div>;
  const renderDraftHeader = (reminder: ReactNode) => entry && version && <header className="dw-head dw-head--draft dw-head--v18">
    {!mobileDraft && renderDraftBar(reminder)}
    {mobileDraft && copyAction}
    <div className="dw-draft-tabbar">
      {summaryTabLinks}
      <DesignControlBar key={entry.id} entry={entry} actorId={permissions?.actorId} canWrite={Boolean(permissions?.write)} steward={Boolean(permissions?.steward)} busy={busy}
        command={(type, fields) => command(type, fields, () => { /* 结果就在这一条上，不另弹提示 */ })}
        open={panel === 'control'} onOpen={setControlOpen} detailsRevision={controlRevision} />
      {switchFrom ? <div className="dw-implementation-mark dw-switch">
        {handoffBlocks
          ? <button className="ep-button dw-switch-implementation" type="button" title={`V${version.version} 通过交接检查后可开始实施`}
            onClick={event => openFull('delivery', { part: 'handoff' }, event.currentTarget)}>查看交接检查</button>
          : <button className="ep-button dw-switch-implementation" type="button" disabled={busy} data-action="switch-upgrade"
            title={`结束 V${switchFrom.targetVersion} 的实施轮次，保留已有验收记录`}
            onClick={() => {
              if (version.version !== currentVersion) {
                setIssue(''); setFreezeReason('');
                setFreezeTarget({ id: entry.id, version: version.version, expectedUpgradeId: switchFrom.id });
              } else {
                void switchImplementation(entry.id, switchFrom, version.version);
              }
            }}>{busy ? '正在保存' : `改为实施 V${version.version}`}</button>}
      </div> : !guidedDelivery && entry.implementedVersion !== undefined &&
        <div className="dw-implementation-mark" aria-label="实现进度">
          <span>已实现 V{entry.implementedVersion}</span>
          {versionGap?.direction === 'behind' && <span data-gap="behind">落后 {versionGap.count} 版</span>}
          {versionGap?.direction === 'ahead' && <span data-gap="ahead">待回退 {versionGap.count} 版</span>}
        </div>}
    </div>
  </header>;
  const myOpenCommentReviews = permissions?.review && entry
    ? openReviews(entry).filter(({ comment }) => permissions.steward || comment.author.id === permissions.actorId)
    : [];
  const isEntryReminderDismissed = Boolean(
    entry && dismissedStatusMap[entry.id] === designStatusReminderSignature(entry),
  );
  const quickStatus = (() => {
    if (!draftVisible || !entry || !version || isEntryReminderDismissed) return null;
    const ctl = entry.control;
    const waitingMine = Boolean(
      ctl?.mine && ctl.state === 'waiting' && ctl.control?.holder.id === permissions?.actorId,
    );
    const workingMine = Boolean(ctl?.mine && ctl.control?.accepted);
    const isMyReview = Boolean(
      entry.reviewRequested && permissions?.review && entry.reviewers?.some(r => r.id === permissions.actorId),
    );
    const canClearReviewFlag = Boolean(entry.reviewRequested && (canAssign || permissions?.steward || canFreeze));

    let badge = '';
    let summary = '';
    let tone: 'action' | 'warn' = 'action';
    const actions: ReactNode[] = [];

    if (waitingMine && ctl?.control) {
      badge = '待你接手';
      summary = `${designPublisherLabel(ctl.control.from.label)}已将稿件交接给你，确认收到后即可开始推进。`;
      if (permissions?.write) {
        actions.push(
          <button
            key="accept-ctl"
            type="button"
            className="ep-button ep-button--primary"
            data-testid="quick-status-accept-control-btn"
            disabled={busy}
            onClick={() => void command('control.accept', { designId: entry.id, controlId: ctl.control!.id })}
          >
            <Check size={14} />
            收到，开始做
          </button>,
          <button
            key="pass-ctl"
            type="button"
            className="ep-button"
            disabled={busy}
            onClick={() => setControlOpen(true)}
          >
            转交他人
          </button>,
        );
      }
    } else if (myOpenCommentReviews.length > 0) {
      const firstReview = myOpenCommentReviews[0]!;
      badge = '待你复核';
      summary = `作者已回复并声明处理 ${myOpenCommentReviews.length} 条评审评论，可直接核对确认。`;
      actions.push(
        <button
          key="review-comment"
          type="button"
          className="ep-button ep-button--primary"
          data-testid="quick-status-open-review-btn"
          onClick={() => openReview(entry, firstReview.comment, firstReview.version)}
        >
          立即核对评论 ({myOpenCommentReviews.length})
        </button>,
      );
    } else if (entry.reviewRequested) {
      const latestRow = latestDesign(entry);
      const latestVer = currentVersion ?? latestRow.version;
      badge = isMyReview ? `V${latestVer} 待你评审` : `V${latestVer} 待评审`;
      summary = !isViewingLatestVersion
        ? `当前正在查看历史版本 V${version.version}；${designPublisherLabel(latestRow.publisher.label)}提请评审的是最新版 V${latestVer}。`
        : `${designPublisherLabel(latestRow.publisher.label)}提请评审 V${latestVer}${
            handoffBlocks ? '（需先完成交接检查）' : canFreeze ? '，可一键定为实施基线或结束待评审状态。' : '。'
          }`;
      if (!isViewingLatestVersion) {
        actions.push(
          <button
            key="jump-latest-review"
            type="button"
            className="ep-button ep-button--primary"
            data-testid="quick-status-jump-latest-btn"
            onClick={() =>
              onChange({
                version: String(latestVer),
                screen: '',
                compareFrom: '',
                from: '',
                run: '',
                panel: '',
                ...deliveryQuery,
              })
            }
          >
            查看待评审最新版 V{latestVer}
          </button>,
        );
      } else if (canFreeze && !handoffBlocks && !activeUpgrade && entry.frozen !== version.version) {
        actions.push(
          <button
            key="freeze-now"
            type="button"
            className="ep-button ep-button--primary"
            data-testid="quick-status-freeze-btn"
            disabled={busy}
            onClick={() => setFreezeTarget({ id: entry.id, version: version.version })}
          >
            <Check size={14} />
            评审通过 · 定为实施基线
          </button>,
        );
      } else if (handoffBlocks) {
        actions.push(
          <button
            key="check-handoff"
            type="button"
            className="ep-button"
            onClick={() => openFull('delivery', { part: 'handoff' })}
          >
            查看交接检查
          </button>,
        );
      }
      if (canClearReviewFlag) {
        actions.push(
          <button
            key="clear-review"
            type="button"
            className="ep-button"
            data-testid="quick-status-clear-review-btn"
            disabled={busy}
            onClick={() => void command('design.review', { designId: entry.id, requested: false })}
          >
            结束待评审状态
          </button>,
        );
      }
    } else if ((activeFeedback ?? 0) > 0) {
      badge = '反馈待回';
      summary = `有 ${activeFeedback} 条反馈交接指向你，点击可直达反馈列表回复。`;
      if (!recordDelivery) {
        actions.push(
          <button
            key="jump-feedback"
            type="button"
            className="ep-button ep-button--primary"
            data-testid="quick-status-jump-feedback-btn"
            onClick={() => onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', part: 'feedback', thread: '' })}
          >
            直达待回反馈 ({activeFeedback})
          </button>,
        );
      }
    } else if (failingVersion !== undefined) {
      badge = `V${failingVersion} 未通过`;
      tone = 'warn';
      summary = `实施基线 V${failingVersion} 存在未通过验收项，可前往验收页查看或消除此旧提醒。`;
      if (tab !== 'accept') {
        actions.push(
          <button
            key="jump-accept"
            type="button"
            className="ep-button ep-button--primary"
            data-testid="quick-status-jump-accept-btn"
            onClick={event => {
              const menu = event.currentTarget.closest<HTMLDetailsElement>('details[data-design-panel="design-info"]');
              if (menu) menu.open = false;
              onChange({ ...deliveryQuery, tab: 'accept', version: String(failingVersion), panel: '' });
            }}
          >
            查看未通过验收项
          </button>,
        );
      }
    } else if (workingMine && ctl?.control) {
      badge = '你在做';
      summary = `当前由你持有推进（${ctl.control.accepted?.doing || ctl.control.note || `V${version.version}`}）。`;
      if (permissions?.write) {
        actions.push(
          <button
            key="handover-ctl"
            type="button"
            className="ep-button ep-button--primary"
            onClick={() => setControlOpen(true)}
          >
            做完了，交出去
          </button>,
          <button
            key="finish-ctl"
            type="button"
            className="ep-button"
            data-testid="quick-status-finish-control-btn"
            disabled={busy}
            onClick={() => void command('control.finish', { designId: entry.id, controlId: ctl.control!.id })}
          >
            已完成，结束接力
          </button>,
        );
      }
    } else {
      return null;
    }

    const strip = (
      <section
        className="dw-quick-status-strip"
        data-tone={tone}
        data-testid="design-quick-status-strip"
        aria-label="当前待处理状态快捷操作"
      >
        <div className="dw-quick-status-lead">
          <span className="dw-quick-status-pill">
            <Bell size={12} aria-hidden />
            {badge}
          </span>
          <span>{summary}</span>
        </div>
        <div className="dw-quick-status-actions">
          {actions}
          <button
            type="button"
            className="ep-button"
            data-testid="dismiss-status-reminder-btn"
            onClick={() => dismissEntryStatusReminder(entry)}
            title="消除此稿件在左侧提醒栏与卡片上的待办/状态变更角标，直到发生新的版本或交接动态"
          >
            <X size={13} />
            知道了 · 消除提醒
          </button>
        </div>
      </section>
    );
    // 记录和验收页已展示失败状态，重复告警保留在稿件菜单。接手和评审操作仍然常驻。
    return { strip, inMenu: (timeline || tab === 'accept') && tone === 'warn' };
  })();
  const menuReminder = quickStatus?.inMenu ? quickStatus.strip : null;
  const draftHeader = renderDraftHeader(menuReminder);
  const breadcrumbs = <TopBar left={<>
    {locationNav}
    {mobileDraft && <div className="dw-surface dw-mobile-draft">{renderDraftBar(menuReminder)}</div>}
  </>} />;
  const quickStatusStrip = quickStatus?.inMenu ? null : quickStatus?.strip;
  const messages = <>
    {issue && <div className="dw-message ep-error" role="alert">{issue}</div>}
    {notice && <p className="dw-message" role="status">{notice}</p>}
    {visibleSwitch && <p className="dw-message dw-switch-notice" role="status" tabIndex={-1} ref={switchNoticeRef}>
      {visibleSwitch.undoing ? `已改回实施 V${visibleSwitch.to}。`
        : `已从 V${visibleSwitch.from} 改为实施 V${visibleSwitch.to}，V${visibleSwitch.from} 的验收记录${tab === 'accept' ? '已' : ''}保留。`}
      {!visibleSwitch.undoing && canSwitch && <button className="ep-link dw-switch-undo" type="button" data-action="undo-switch"
        disabled={busy || activeUpgrade?.id !== visibleSwitch.upgradeId}
        onClick={() => void switchImplementation(visibleSwitch.designId,
          { id: visibleSwitch.upgradeId, targetVersion: visibleSwitch.to }, visibleSwitch.from,
          `撤回实施切换：V${visibleSwitch.from} 改为 V${visibleSwitch.to}`, true)}>{tab === 'accept' ? '撤回' : '改回'} V{visibleSwitch.from}</button>}
    </p>}
  </>;
  const fullscreenFrameworkCanvas = params.get('mode') === 'canvas' && !draftId;
  if (fullscreenFrameworkCanvas) {
    const loadIssue = !workspace ? (projects.error || (authorized && source.error)) : undefined;
    const canvasFeedback = (
      <>
        {messages}
        {loadIssue && (
          <p role="alert" className="dw-message ep-error">
            {loadIssue}{' '}
            <button type="button" className="ep-button" onClick={() => refresh(value => value + 1)}>
              重试
            </button>
          </p>
        )}
      </>
    );
    const canvasNode = <FrameworkFullscreenCanvas workspace={workspace} command={command} feedback={canvasFeedback} />;
    return typeof document !== 'undefined' && document.body
      ? createPortal(canvasNode, document.body)
      : canvasNode;
  }
  if (boardDeepLinkLoading && (requestedPresentMode || requestedEmbedMode)) {
    const requestedFrame = params.get('frame') ?? '';
    const loadingStage = (
      <main
        className="cds-main db-present-theater"
        data-board-screen={requestedEmbedMode ? 'embed-loading' : 'present-loading'}
        data-testid="board-present-loading-shell"
        aria-label="正在打开草稿演示画面"
      >
        <header className="db-present-header">
          <div className="db-present-group">
            <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
            <span className="db-kind-pill db-kind-pill--board">
              {requestedEmbedMode ? '只读嵌入视图' : 'Present 演示模式'}
            </span>
            <strong>
              {boardId}
              {requestedFrame ? ` · ${requestedFrame}` : ''}
            </strong>
          </div>
        </header>
        <div className="db-present-spotlight">
          <DesignBoardPresentSkeleton
            boardId={boardId}
            frameCode={requestedFrame}
            embed={requestedEmbedMode}
          />
        </div>
      </main>
    );
    return typeof document !== 'undefined' && document.body
      ? createPortal(loadingStage, document.body)
      : loadingStage;
  }
  if (
    !requestedPresentMode &&
    !requestedEmbedMode &&
    (boardDeepLinkLoading ||
      (!workspace && !draftId && Boolean(boardId) && !initialWorkspaceError && (projects.loading || alias.loading || source.loading)))
  ) {
    const studioLoadingNode = (
      <div role="status" aria-label="正在读取草稿" aria-busy="true">
        <DesignBoardStudioSkeleton boardId={boardId} />
      </div>
    );
    return typeof document !== 'undefined' && document.body
      ? createPortal(studioLoadingNode, document.body)
      : studioLoadingNode;
  }
  if (boardEmbed && activeBoard && activeBoardReady) {
    const embedNode = (
      <main
        className="cds-main db-embed-shell"
        data-board-screen="embed"
        data-testid="board-embed-shell"
        aria-label="草稿免登录只读嵌入视图"
      >
        <DesignBoardCanvas
          projectId={workspace?.projectId ?? effectiveBoardProject}
          boards={boards}
          activeBoard={activeBoard}
          initialFrameCode={params.get('frame') ?? undefined}
          initialMinimapOpen={params.get('minimap') === '1'}
          initialPresentScope={params.get('scope') === 'all' ? 'all' : 'sheet'}
          initialPresentView={params.get('pview') === 'curtain' ? 'curtain' : 'slides'}
          presentReturnToOverview={params.get('from') === 'all'}
          presentMode={boardPresent}
          embedMode
          canWrite={false}
          panel=""
          onSelectBoard={() => {}}
          onOpenPanel={() => {}}
          onTogglePresent={(nextPresent, frameCode, nextSheetId, opts) =>
            onChange({
              mode: nextPresent ? 'present' : '',
              pview: nextPresent && opts?.view === 'curtain' ? 'curtain' : '',
              frame: frameCode ?? '',
              scope: nextPresent && opts?.scope === 'all' ? 'all' : '',
              from: nextPresent && opts?.fromOverview ? 'all' : '',
              ...(nextSheetId ? { sheet: nextSheetId } : {}),
            }, true)
          }
          onOpenDesign={designId => selectEntry(designId)}
          onUpdateBoard={next => {
            const targetProject = workspace?.projectId ?? effectiveBoardProject;
            if (!targetProject) return;
            const bKey = boardStateKey(targetProject, next.id);
            setBoardEdits(prev => ({ ...prev, [bKey]: next }));
          }}
        />
      </main>
    );
    return typeof document !== 'undefined' && document.body
      ? createPortal(embedNode, document.body)
      : embedNode;
  }

  if (!draftId && activeBoard && activeBoardReady) {
    if (boardPresent) {
      return (
        <DesignBoardCanvas
          projectId={workspace?.projectId ?? effectiveBoardProject}
          boards={boards}
          activeBoard={activeBoard}
          frameworks={workspace?.frameworks}
          teams={workspace?.libraryOrganization?.teams}
          initialFrameCode={params.get('frame') ?? undefined}
          initialPresentScope={params.get('scope') === 'all' ? 'all' : 'sheet'}
          initialPresentView={params.get('pview') === 'curtain' ? 'curtain' : 'slides'}
          presentReturnToOverview={params.get('from') === 'all'}
          presentMode
          canWrite={canMutateActiveBoard}
          canManageOwnership={canManageActiveBoardOwnership}
          canPromoteDesign={canPromoteBoardToDesign}
          actorId={effectiveBoardPermissions?.actorId ?? 'member'}
          actorLabel={
            effectiveBoardPermissions?.actorLabel ||
            (activeBoard.ownerId === effectiveBoardPermissions?.actorId && activeBoard.ownerLabel
              ? activeBoard.ownerLabel
              : activeBoard.author.id === effectiveBoardPermissions?.actorId
                ? activeBoard.author.label
                : '团队成员')
          }
          panel={boardPanel}
          onSelectBoard={nextId => onChange({ board: nextId, draft: '', sheet: '', frame: '', mode: '', pview: '', scope: '', from: '', overview: '', panel: '' })}
          onOpenPanel={nextPanel => onChange({ panel: nextPanel }, true)}
          onTogglePresent={(nextPresent, frameCode, nextSheetId, opts) => {
            if (nextPresent) {
              onChange({
                mode: 'present',
                pview: opts?.view === 'curtain' ? 'curtain' : '',
                frame: frameCode ?? '',
                panel: '',
                overview: '',
                scope: opts?.scope === 'all' ? 'all' : '',
                from: opts?.fromOverview ? 'all' : '',
                ...(nextSheetId ? { sheet: nextSheetId } : {}),
              }, true);
            } else {
              const returnOverview = opts?.fromOverview ?? params.get('from') === 'all';
              onChange({
                mode: '',
                pview: '',
                scope: '',
                from: '',
                panel: '',
                overview: returnOverview ? '1' : '',
                ...(frameCode !== undefined ? { frame: frameCode } : {}),
                ...(nextSheetId ? { sheet: nextSheetId } : {}),
              }, true);
            }
          }}
          onBackToLibrary={backFromBoard}
          onOpenDesign={designId => selectEntry(designId)}
          onOpenBrief={designKey => onChange({ board: '', draft: '', sheet: '', frame: '', mode: '', scope: '', from: '', overview: '', panel: '', brief: designKey })}
          onUpdateBoard={persistBoardUpdate}
          saveStatus={boardSaveStatusByKey[boardStateKey(workspace?.projectId ?? effectiveBoardProject, activeBoard.id)] ?? 'idle'}
          onForkBoard={forkPersonalBoard}
          onDecideFrame={decideBoardFrame}
          onCreateShare={createBoardShare}
          onRevokeShare={revokeBoardShare}
          onCreateSheet={createBoardSheet}
          onUpdateSheet={updateBoardSheet}
          onDeleteSheet={deleteBoardSheet}
          onSelectSheetUrl={nextSheetId => onChange({ sheet: nextSheetId }, true)}
          onMergeDraft={mergeIntoActiveBoard}
          onDeleteBoard={deleteBoardById}
          onImportFromMap={importBoardFromMap}
          geometryHistoryRef={boardGeometryHistoryRef}
          geometryHistoryResetSeq={boardGeometryHistoryResetSeq}
        />
      );
    }

    const linkedDesignIds = new Set<string>([
      ...(activeBoard.referencedByDesignIds ?? []),
      ...(activeBoard.referencedByDesignId ? [activeBoard.referencedByDesignId] : []),
    ]);
    const linkedDesigns = (workspace?.designs ?? [])
      .filter(d => linkedDesignIds.has(d.id))
      .map(d => {
        const latest = latestDesign(d);
        return {
          id: d.id,
          title: latest.title || d.designKey || d.id,
          status: statusNames[designStatus(d)] ?? designStatus(d),
          version: latest.version,
        };
      });
    const matchedReq = activeBoard.promotedDesignKey
      ? workspace?.requirements?.find(r => r.designKey === activeBoard.promotedDesignKey)
      : undefined;
    const linkedRequirement = matchedReq
      ? { designKey: matchedReq.designKey, title: matchedReq.title || matchedReq.designKey }
      : undefined;

    const studioNode = (
      <main
        className="cds-main db-studio-shell"
        data-board-screen={`studio-${activeBoard.id}`}
        data-testid="board-fullscreen-studio"
        aria-label={`设计草稿全屏工作台 ${activeBoard.title}`}
      >
        <RouteMotionCommit />
        {(issue || notice) && <div className="db-studio-messages">{messages}</div>}
        <DesignBoardCanvas
          projectId={workspace?.projectId ?? effectiveBoardProject}
          boards={boards}
          activeBoard={activeBoard}
          frameworks={workspace?.frameworks}
          teams={workspace?.libraryOrganization?.teams}
          linkedDesigns={linkedDesigns}
          linkedRequirement={linkedRequirement}
          initialFrameCode={params.get('frame') ?? undefined}
          initialNoteId={params.get('note') ?? undefined}
          initialMinimapOpen={params.get('minimap') === '1'}
          initialAllArtifactsOpen={params.get('overview') === '1'}
          onOverviewOpenChange={open => onChange({ overview: open ? '1' : '' }, true)}
          initialPresentScope={params.get('scope') === 'all' ? 'all' : 'sheet'}
          initialPresentView={params.get('pview') === 'curtain' ? 'curtain' : 'slides'}
          presentReturnToOverview={params.get('from') === 'all'}
          presentMode={false}
          fullscreenMode
          canWrite={canMutateActiveBoard}
          canManageOwnership={canManageActiveBoardOwnership}
          canPromoteDesign={canPromoteBoardToDesign}
          actorId={effectiveBoardPermissions?.actorId ?? 'member'}
          actorLabel={
            effectiveBoardPermissions?.actorLabel ||
            (activeBoard.ownerId === effectiveBoardPermissions?.actorId && activeBoard.ownerLabel
              ? activeBoard.ownerLabel
              : activeBoard.author.id === effectiveBoardPermissions?.actorId
                ? activeBoard.author.label
                : '团队成员')
          }
          panel={boardPanel}
          onSelectBoard={nextId => onChange({ board: nextId, draft: '', sheet: '', frame: '', note: '', minimap: '', mode: '', pview: '', scope: '', from: '', overview: '', panel: '' })}
          onOpenPanel={nextPanel => onChange({ panel: nextPanel, ...(nextPanel ? {} : { note: '' }) }, true)}
          onTogglePresent={(nextPresent, frameCode, nextSheetId, opts) => {
            if (nextPresent) {
              onChange({
                mode: 'present',
                pview: opts?.view === 'curtain' ? 'curtain' : '',
                frame: frameCode ?? '',
                panel: '',
                overview: '',
                scope: opts?.scope === 'all' ? 'all' : '',
                from: opts?.fromOverview ? 'all' : '',
                ...(nextSheetId ? { sheet: nextSheetId } : {}),
              }, true);
            } else {
              const returnOverview = opts?.fromOverview ?? params.get('from') === 'all';
              onChange({
                mode: '',
                pview: '',
                scope: '',
                from: '',
                panel: '',
                overview: returnOverview ? '1' : '',
                ...(frameCode !== undefined ? { frame: frameCode } : {}),
                ...(nextSheetId ? { sheet: nextSheetId } : {}),
              }, true);
            }
          }}
          onBackToLibrary={backFromBoard}
          onOpenDesign={designId => selectEntry(designId)}
          onOpenBrief={designKey => onChange({ board: '', draft: '', sheet: '', frame: '', mode: '', scope: '', from: '', overview: '', panel: '', brief: designKey })}
          onUpdateBoard={persistBoardUpdate}
          saveStatus={boardSaveStatusByKey[boardStateKey(workspace?.projectId ?? effectiveBoardProject, activeBoard.id)] ?? 'idle'}
          onForkBoard={forkPersonalBoard}
          onDecideFrame={decideBoardFrame}
          onCreateShare={createBoardShare}
          onRevokeShare={revokeBoardShare}
          onCreateSheet={createBoardSheet}
          onUpdateSheet={updateBoardSheet}
          onDeleteSheet={deleteBoardSheet}
          onSelectSheetUrl={nextSheetId => onChange({ sheet: nextSheetId }, true)}
          onMergeDraft={mergeIntoActiveBoard}
          onDeleteBoard={deleteBoardById}
          onImportFromMap={importBoardFromMap}
          geometryHistoryRef={boardGeometryHistoryRef}
          geometryHistoryResetSeq={boardGeometryHistoryResetSeq}
        />
      </main>
    );
    return typeof document !== 'undefined' && document.body
      ? createPortal(studioNode, document.body)
      : studioNode;
  }
  return <AppShell active="design" topbar={breadcrumbs} wide>
    <Workspace fluid className={`ep-workspace dw-workspace${entry && !demo ? ' dw-workspace--detail' : ''}${activeBoardReady || boardDeepLinkLoading ? ' cds-workspace--fill cds-workspace--bleed dw-board-workspace' : ''}${canvas ? ' cds-workspace--fill dw-workspace--canvas' : ''}${entry && tab === 'log' ? ' cds-workspace--fill dw-workspace--log' : ''}`}>
      {!draftVisible && messages}
      {!workspace ? (projects.error || (allProjectsMode ? allProjectsDesign.error : (authorized && source.error)))
        ? <p role="alert" className="dw-placeholder">{projects.error ?? (allProjectsMode ? allProjectsDesign.error : source.error)} <button type="button" className="ep-button" onClick={() => refresh(value => value + 1)}>重试</button></p>
        : projects.loading || alias.loading || (allProjectsMode ? allProjectsDesign.loading : source.loading) ? <DesignWorkspaceSkeleton search={params} />
        : <p className="dw-placeholder">{demo ? '请在页头选择只读演示项目。' : options.length ? '请先在页头选择设计项目，再打开「怎么做？」接入实施智能体。'
          : '当前没有可查看的设计项目。请项目负责人授予访问权限后，再接入实施智能体。'}</p>
      : demo && entry && version && tab === 'log' ? <>
        <nav className="flex flex-wrap items-center gap-2" aria-label="只读演示">
          <MotionLink className="ep-button" to={libraryPath}>返回稿件库</MotionLink>
          <button className="ep-button" type="button" onClick={() => onChange({ tab: '', log: '' })}>设计说明</button>
          <span className="ep-caption">{version.title} · 只读演示</span>
        </nav>
        <RecordTimeline key={entry.id} entry={entry} version={version} />
      </>
      : demo && entry && version ? <article className="dw-surface p-4 space-y-3">
        <MotionLink className="ep-button" to={`/design?project=${encodeURIComponent(project)}`}>返回稿件库</MotionLink>
        <header>
          <h1>{version.title}</h1>
          <p className="ep-caption">只读演示 · V{version.version}</p>
        </header>
        <p>{version.note}</p>
        <button className="ep-button" type="button" onClick={() => onChange({ tab: 'log', version: String(version.version) })}>查看记录</button>
        <section aria-label="设计说明">
          <h2>设计说明</h2>
          <p>{version.rationale}</p>
        </section>
      </article>
      : requirementKey ? <DesignRequirementView key={`${project}/${requirementKey}`} project={project} requirement={requirement} workspace={workspace} command={command} busy={busy} startOpen={panel === 'brief-start'} />
      : framework ? <DesignFrameworkView key={framework.id} framework={framework} revision={frameworkVersion} tab={frameworkTab} designs={workspace.designs}
        workspace={workspace} command={command}
        onTab={value => onChange({ tab: value })} busy={busy}
        onAdopt={workspace.permissions.review ? value => command('framework.adopt', { frameworkId: framework.id, version: value }, result => {
          if (result?.type !== 'framework.adopt' || result.frameworkId !== framework.id || result.version !== value) {
            throw new Error('未能确认采用结果，请刷新后核对项目正在使用的框架版本。');
          }
          setNotice(`项目已采用 ${framework.id} v${value}。已有稿件保留原版本。`);
        }) : undefined} />
      : entry && version ? <>
        {share && <DesignShareDialog key={`${entry.id}/${version.version}`} entry={entry} version={version} busy={busy} command={command} close={() => setShare(false)} />}
        {!timeline && <>{draftHeader}{quickStatusStrip}{messages}</>}
        {canvas && permissions && guidedDelivery && version.highlights && !fullView && <div className="dw-hl-top">
          <HighlightStrip version={version} onOpen={() => {
            onChange({ pane: 'points', side: '' }, true);
            requestAnimationFrame(() => document.querySelector('.dw-sp')?.scrollIntoView({ block: 'start' }));
          }} />
        </div>}
        {canvas && permissions ? <div className="dw-deliver" data-guided={guidedDelivery || undefined} data-side={sideClosed ? 'off' : undefined}>
          <div className="dw-canvas-slot" aria-hidden={Boolean(fullView) || undefined}>
            <DesignCanvas key={`${entry.id}/${version.version}/${commentParam ?? ''}/${compareFrom ?? ''}`} {...canvasCommon}
              entry={entry} version={version} active={!large && !review && !fullView}
              comparing={comparing} initialScreenId={comparing ? screenParam : defaultScene?.id} initialCommentId={commentParam} initialComparisonVersion={compareFrom}
              cornerTools onSceneChange={rememberScene} orderedScreenIds={arranged?.ids} galleryOpen={openGallery === `${entry.id}/${version.version}`}
              onGalleryChange={open => setOpenGallery(open ? `${entry.id}/${version.version}` : undefined)}
              onSelectScreen={id => onChange({ screen: id, comment: '' }, true)}
              onModeChange={(compare, screen, from) => onChange({ ...deliveryQuery, tab: 'delivery', compare: compare ? '1' : '',
                screen: screen ?? '', compareFrom: from === undefined ? '' : String(from), from: '' })}
              onReview={(comment, sourceVersion) => openReview(entry, comment, sourceVersion)}
              sideComments={guidedDelivery} sidePin={pinDraft} onSidePin={setPinDraft}
              onCommentOpen={id => onChange({ pane: 'comments', thread: 'c:' + id, side: '' }, true)} />
            {!fullView && deliveryReturn.current?.designId === entry.id && <button className="ep-button dw-delivery-back" type="button"
              aria-label="返回交付" title="返回交付" onClick={() => {
                const prior = deliveryReturn.current!;
                onChange({ ...deliveryQuery, ...prior.fields, tab: 'log', log: 'delivery', version: String(prior.version) });
              }}><ChevronLeft /><span>返回交付</span></button>}
          </div>
          {sideClosed ? <button className="ep-button dw-side-open" type="button" data-action="side-open"
            onClick={() => onChange({ side: '' })}><PanelRightOpen />{guidedDelivery ? '画面、要点和评论' : '打开右栏'}</button>
            : guidedDelivery ? <DesignDeliverySide key={`${entry.id}/${version.version}`} entry={entry} version={version} screenId={scene?.id}
              requirement={draftRequirement} permissions={permissions} tab={sideTab} theme={canvasTheme}
              onTab={value => onChange({ pane: value === 'demo' ? '' : value }, true)}
              open={openFull} onCollapse={() => onChange({ side: 'off' })}
              order={screenOrder} onOrder={changeScreenOrder} all={allScreens} onAll={all => setAllSideScreens(all ? screenOrderKey : '')}
              onVersion={(number, id) => {
                setOpenGallery(undefined);
                onChange({ version: String(number), screen: id ?? '', pane: 'points', comment: '', thread: '', compare: '', compareFrom: '' });
              }}
              onDiscussion={number => onChange({ tab: 'log', log: 'delivery', part: 'feedback', version: String(number), pane: '', fb: '', file: '', full: '' })}
              onOriginal={key => key.startsWith('f:')
                ? onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', part: 'feedback', fb: key.slice(2), pane: '', thread: '' })
                : onChange({ pane: 'comments', thread: key, side: '' })}
              onWrong={permissions.feedback ? number => onChange({ tab: 'log', log: 'delivery', part: 'feedback', version: String(number), pane: '',
                fb: 'new', about: 'highlights', file: '', full: '' }) : undefined}
              onScreen={id => {
                setOpenGallery(undefined);
                onChange({ screen: id, comment: '' }, true);
              }}
              command={command} busy={busy} thread={threadParam}
              onThread={key => onChange({ pane: 'comments', thread: key ?? '' }, true)}
              onPin={() => { setOpenGallery(undefined); setPinDraft({ placing: true }); }}
              draft={pinDraft && (pinDraft.placing || pinDraft.screenId === scene?.id) ? { ...pinDraft, screenName: scene?.name } : undefined}
              onDraftCancel={() => setPinDraft(undefined)}
              onDraftSubmit={async body => {
                if (!pinDraft?.point || !scene) return false;
                const ok = await command('comment.create', { designId: entry.id, version: version.version, screenId: scene.id, ...pinDraft.point, body });
                if (ok) setPinDraft(undefined);
                return Boolean(ok);
              }}
              onAccept={() => onChange({ ...deliveryQuery, tab: 'accept', screen: scene?.id ?? '' })} />
            : <DesignLegacyDeliverySide entry={entry} version={version} screen={scene} requirement={draftRequirement}
              permissions={permissions} onOpen={openFull} onCollapse={() => onChange({ side: 'off' })} />}
          {fullView && fullView !== 'delivery' && <DesignFullOverlay view={fullView} onClose={closeFull}>
            {fullView === 'need' ? <DesignNeed entry={entry} version={version} requirement={draftRequirement} />
              : <DesignRationale entry={entry} version={version} baseline={pinnedFramework} focusSpec={requestedTab === 'spec'} />}
          </DesignFullOverlay>}
        </div> : <>
          {tab === 'accept' && <DesignAcceptancePanel key={`${entry.id}/${version.version}`} entry={entry} version={version} busy={busy}
            canWrite={Boolean(permissions?.write)} canReview={Boolean(permissions?.review)}
            actorId={permissions?.actorId} projectWays={workspace.ways}
            canSign={Boolean(permissions?.sign ?? (permissions?.write && permissions?.review))}
            installedAcceptance={permissions?.installedAcceptance} requirement={draftRequirement} onOpen={(view, screen) => {
              if (view === 'need') openFull('need');
              else {
                setOpenGallery(undefined);
                onChange({ ...deliveryQuery, tab: 'delivery', screen: screen ?? '' });
              }
            }} onOpenPrototype={() => setOpenGallery(undefined)}
            onSetBaseline={canFreeze && !handoffBlocks && !activeUpgrade ? () => setFreezeTarget({ id: entry.id, version: version.version }) : undefined}
            command={command} onPreviewStale={refreshWorkspace} />}
          {timeline && <RecordTimeline key={entry.id + '/' + version.version}
            renderHeader={tools => <><div className="rt-bar">{draftHeader}{tools}</div>{quickStatusStrip}{messages}</>}
            entry={entry} version={version} requirement={draftRequirement} onView={recordTabs}
            onScreen={screen => onChange({ ...deliveryQuery, tab: 'delivery', screen, log: '', thread: '', comment: '', recordProof: '' })}
            initialProof={entry.runs.find(r => r.version === version.version && r.id === params.get('recordProof'))?.id}
            onProofVersion={r => onChange({ ...deliveryQuery, tab: 'log', version: String(r.version),
              recordProof: r.id, thread: '', screen: '', log: '' })}
            onAccept={() => onChange({ ...deliveryQuery, tab: 'accept', log: '', thread: '' })}
            onOriginal={(key, number) => onChange({ ...deliveryQuery, version: String(number), tab: 'log',
              ...(key.startsWith('f:') ? { log: 'delivery', part: 'feedback', fb: key.slice(2) } : { log: 'versions', thread: key }) })} />}
          {tab === 'log' && logView === 'delivery' && <nav className="dr-views" role="tablist" aria-label="记录">
            <button type="button" role="tab" aria-selected={false} onClick={() => recordTabs('')}>关键决策</button>
            <button type="button" role="tab" aria-selected={logView !== 'delivery'} data-log="versions"
              onClick={() => recordTabs('versions')}>按版本</button>
            <button type="button" role="tab" aria-label="反馈和资料" aria-selected={logView === 'delivery'} data-log="delivery"
              onClick={() => onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', thread: '' }, true)}>反馈和资料
              {openFeedbackCount > 0 && <small>{openFeedbackCount} 条反馈进行中</small>}</button>
            {params.get('part') === 'handoff' && <button type="button" className="ep-button" onClick={closeFull}>回到画面</button>}
          </nav>}
          {tab === 'log' && logView === 'delivery' && permissions && <div className="dr-delivery">
              <DesignDeliveryPanel key={`${entry.id}/${version.version}`} entry={entry} version={version}
                permissions={permissions} busy={busy} command={command} refresh={refreshWorkspace}
                openScreen={(selected, screen, origin) => {
                  const fields = Object.fromEntries(['screen', 'part', 'fb', 'file', 'about']
                    .flatMap(key => params.has(key) ? [[key, params.get(key)!]] : []));
                  const thread = origin.startsWith('delivery-feedback-') ? origin.slice('delivery-feedback-'.length) : undefined;
                  if (thread) Object.assign(fields, { part: 'feedback', fb: thread });
                  deliveryReturn.current = { designId: entry.id, version: version.version, origin, fields };
                  rememberRouteFocus(locationKey, origin);
                  onChange({ ...deliveryQuery, version: String(selected), tab: 'delivery', screen, log: '' });
                }}
                openVersion={selected => onChange({ version: String(selected), tab: 'log', log: 'delivery', screen: '',
                  part: 'files', fb: '', file: '', about: '' })} /></div>}
          {tab === 'log' && logView === 'versions' && <DesignRecord key={`${readKey}/${entry.id}`} entry={entry} version={version}
            readAt={preVisitRecordReadAtRef.current?.key === activeVisitKey ? preVisitRecordReadAtRef.current.at : viewer.designs?.[entry.id]?.recordAt} lead={<nav className="dr-views" role="tablist" aria-label="记录">
            <button type="button" role="tab" aria-selected={false} onClick={() => recordTabs('')}>关键决策</button>
            <button type="button" role="tab" aria-selected={logView === 'versions'} data-log="versions"
              onClick={() => recordTabs('versions')}>按版本</button>
            <button type="button" role="tab" aria-label="反馈和资料" aria-selected={logView !== 'versions'} data-log="delivery"
              onClick={() => onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', thread: '' }, true)}>反馈和资料
              {openFeedbackCount > 0 && <small>{openFeedbackCount} 条反馈进行中</small>}</button>
          </nav>}
            onPick={(selected, key) => onChange({ version: String(selected), thread: key ?? '' }, true)}
            thread={threadParam} onThread={key => onChange({ thread: key ?? '' }, true)}
            onReply={key => onChange({ ...deliveryQuery, tab: 'delivery', pane: 'comments', thread: key, side: '', screen: '' })}
            onOpen={key => key.startsWith('f:')
              ? onChange({ ...deliveryQuery, tab: 'log', log: 'delivery', part: 'feedback', fb: key.slice(2), thread: '' })
              : onChange({ ...deliveryQuery, tab: 'delivery', pane: 'comments', thread: key, side: '', screen: '' })} />}
        </>}
      </> : boardDeepLinkLoading ? <DesignBoardStudioSkeleton boardId={boardId} />
      : !draftId && boardId && boardDetail.error ? <p role="alert" className="dw-placeholder">
        {boardDetail.error}{' '}
        <button type="button" className="ep-button" onClick={() => refresh(value => value + 1)}>重试</button>{' '}
        <button type="button" className="ep-button" onClick={() => onChange({ board: '', draft: '', sheet: '', frame: '', note: '', minimap: '', mode: '', panel: '' })}>返回设计主页</button>
      </p>
      : waysLibrary ? <DesignWays workspace={workspace} way={params.get('way') ?? undefined}
        types={params.get('types') === '1'} canWrite={Boolean(permissions?.write)} onChange={fields => onChange(fields, true)} /> : <>
        {allProjectsMode && allProjectsDesign.failedProjects.length > 0 && (
          <div role="alert" data-testid="design-all-projects-partial-error" className="ep-error mb-3 flex flex-wrap items-center justify-between gap-2">
            <span>
              有 {allProjectsDesign.failedProjects.length} 个项目的设计库读取失败（{allProjectsDesign.failedProjects.map(p => `${p.name}：${p.error}`).join('；')}），下方仅展示已读通项目的稿件与草稿。
            </span>
            <button type="button" className="ep-button" onClick={refreshWorkspace}>重试读取</button>
          </div>
        )}
        <DesignLibrary workspace={workspace} boards={boards} kindFilter={kindFilter} query={query} onChange={changeLibrary} mode={mode}
          allProjectsMode={allProjectsMode}
          entryProjectByRef={allProjectsMode ? allProjectsDesign.entryProjectByRef : undefined}
          briefProjectByRef={allProjectsMode ? allProjectsDesign.briefProjectByRef : undefined}
          entryProjectMap={allProjectsMode ? allProjectsDesign.entryProjectMap : undefined}
          projectNamesById={allProjectsMode ? allProjectsDesign.projectNamesById : undefined}
          viewer={viewer} viewedBoards={viewedBoards} dismissedStatusMap={dismissedStatusMap} onMarkAllChangesRead={markAllChangesRead} frameworkList={frameworkList} onFramework={selectFramework}
          command={allProjectsMode ? undefined : command}
          onPatchBoard={patchBoardFromLibrary}
          onMergeBoard={allProjectsMode ? undefined : mergeBoardFromLibrary}
          onDeleteBoard={deleteBoardById}
          onOpenTutorial={() => onChange({ panel: 'tutorial' })}
          onReview={openReview} onLarge={openLarge} headerActions={demo ? <span className="ep-caption">只读演示</span> : allProjectsMode && options.length > 1 ? <>
            <button className="ep-button" type="button" disabled title="当前处于「全部项目」全景浏览模式；请先在顶栏切换到目标项目后再新建草稿"><BoardCanvasGlyph size={14} />新建草稿</button>
            {permissions?.write && <button className="ep-button ep-button--primary" type="button" disabled title="当前处于「全部项目」全景浏览模式；请先在顶栏切换到目标项目后再发布稿件"><Upload />发布稿件</button>}
          </> : <>
            <DesignSkillsMenu linked={panel === 'cli' || panel === 'skills'} projectId={workspace.projectId}
              dismiss={() => { if (panel === 'cli' || panel === 'skills') dismissPanel(panel); }} onAccess={() => requestAgentAccess('design-publish')} onOpenTutorial={() => onChange({ panel: 'tutorial' })} />
            {Boolean(permissions) && <button className="ep-button" type="button" data-testid="open-new-board-btn" title="免申请设计发布权限，上传 HTML 一步创建草稿并在内部新增纸张迭代" onClick={() => onChange({ panel: 'new-board' })}><BoardCanvasGlyph size={14} />新建草稿</button>}
            {permissions?.write && <button className="ep-button ep-button--primary" type="button" onClick={() => setUpload(true)}><Upload />发布稿件</button>}
          </>} />
      </>}
    </Workspace>
    {panel === 'tutorial' && workspace && (
      <DesignDemoOnboardingTutorial
        projectId={workspace.projectId}
        open
        onClose={() => dismissPanel('tutorial')}
        onOpenNewBoard={permissions ? () => onChange({ panel: 'new-board' }) : undefined}
      />
    )}
    {panel === 'new-board' && workspace && (
      <DesignBoardCreateDialog
        projectId={project}
        existingIds={boards.map(b => b.id)}
        systems={workspace.systems ?? []}
        teams={workspace.libraryOrganization?.teams}
        actorId={permissions?.actorId ?? 'member'}
        actorLabel={permissions?.actorLabel ?? '团队成员'}
        onImportFromMap={importBoardFromMap}
        onClose={() => dismissPanel('new-board')}
        onCreated={async created => {
          if (isIsolatedOfflineCapture()) {
            setCreatedBoards(prev => [
              created,
              ...prev.filter(item => !(item.projectId === created.projectId && item.id === created.id)),
            ]);
            onChange({ board: created.id, panel: '', kind: '' });
            return;
          }
          const createProject = project;
          const res = await apiRequest<{ projectId: string; board?: DesignBoardEntry }>(
            `${designPath(createProject)}/boards`,
            {
              method: 'POST',
              body: created,
            },
          );
          const saved = res.board ?? created;
          if (typeof saved.revision === 'number') {
            latestServerRevisionRef.current[boardStateKey(createProject, saved.id)] = saved.revision;
          }
          setCreatedBoards(prev => [
            saved,
            ...prev.filter(
              item => !(item.projectId === createProject && (item.id === saved.id || item.id === created.id)),
            ),
          ]);
          refreshWorkspace();
          onChange({ board: saved.id, panel: '', kind: '' });
        }}
      />
    )}
    {upload && <DesignUpload
      project={project}
      entries={workspace?.designs.filter(row => !row.readOnlyDemo) ?? []}
      existingBoardIds={boards.map(b => b.id)}
      actorId={permissions?.actorId ?? 'member'}
      actorLabel={permissions?.actorLabel ?? '团队成员'}
      close={() => setUpload(false)}
      onPublished={id => { setUpload(false); refreshWorkspace(); refreshControl(value => value + 1); selectEntry(id); }}
      onPublishedBoard={saved => {
        setUpload(false);
        if (typeof saved.revision === 'number') {
          latestServerRevisionRef.current[boardStateKey(project, saved.id)] = saved.revision;
        }
        setCreatedBoards(prev => [
          saved,
          ...prev.filter(item => !(item.projectId === project && item.id === saved.id)),
        ]);
        refreshWorkspace();
        onChange({ board: saved.id, draft: '', design: '', panel: '', kind: '' });
      }}
    />}
    {assignment && <DesignReviewerDialog key={`${project}/${assignment.id}`} project={project} entry={assignment} command={command}
      busy={busy} close={() => setAssignReviewers(undefined)} />}
    {large && <Dialog open onOpenChange={open => { if (!open) closeLarge(); }}>
      <DialogContent className="dw-stage ep-dialog" frame data-idle={largeIdle || undefined} onPointerMove={wakeLarge} onPointerDown={wakeLarge}
        onKeyDown={wakeLarge} onCloseAutoFocus={event => { event.preventDefault(); replayFocus(); }}>
        <header><div className="dw-stage-title-group"><CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden /><DialogTitle>{largeVersion ? `${largeVersion.title} · V${largeVersion.version}` : '大屏查看'}</DialogTitle></div><button className="ep-button" type="button" onClick={closeLarge}><X />退出大屏</button></header>
        <DialogDescription className="sr-only">方向键切换画面，按 C 显示评论，按 Esc 退出。</DialogDescription>
        {largeEntry && largeVersion?.prototypeId ? <DesignCanvas {...canvasCommon} entry={largeEntry} version={largeVersion} initialScreenId={large.screenId} comparing={false} active={!review} full onEscape={closeLarge}
          onReview={(comment, sourceVersion) => openReview(largeEntry, comment, sourceVersion)} />
          : largeSource.error ? <p role="alert" className="dw-placeholder">{largeSource.error} <button type="button" className="ep-button" onClick={refreshWorkspace}>重试</button></p>
          : <ContentLoading variant="table" label="正在打开大屏" />}
      </DialogContent>
    </Dialog>}
    {modalEntry && reviewComment && reviewVersion?.prototypeId && !modalSource.loading && <DesignReviewDialog entry={modalEntry} comment={reviewComment} version={reviewVersion}
      canReview={Boolean(permissions?.review && (permissions.steward || permissions.actorId === reviewComment.author.id))}
      command={command} busy={busy} onClose={closeReview} />}
    {review && (modalSource.loading || modalSource.error) && <Dialog open onOpenChange={open => { if (!open) closeReview(); }}><DialogContent>
      <DialogTitle>核对评论</DialogTitle>
      {modalSource.error ? <p role="alert">{modalSource.error} <button type="button" className="ep-button" onClick={refreshWorkspace}>重试</button></p>
        : <ContentLoading variant="table" label="正在读取评论画面" />}
    </DialogContent></Dialog>}
    {showCandidates && entry && version && workspace && <ExtractFramework key={`${entry.id}/${version.version}`} entry={entry} version={version} workspace={workspace} command={command}
      busy={busy} issue={issue} close={() => { setIssue(''); setExtract(false); dismissPanel('framework-candidates'); }} />}
    {draftVisible && canEditBaseline && !handoffBlocks && entry && version && freeze?.id === entry.id && freeze.version === version.version
      && entry.frozen !== version.version && <Dialog open onOpenChange={open => { if (!open && !busy) closeFreeze(); }}>
      <DialogContent className="dw-modal dw-surface" data-design-panel={fromUpgradeId ? 'switch' : 'freeze'}>
        <DialogTitle>{fromUpgradeId ? `改为实施 V${version.version}` : `将 V${version.version} 定为实施基线`}</DialogTitle>
        <DialogDescription>{fromUpgradeId ? `结束 V${activeUpgrade?.targetVersion} 的实施轮次，保留已有验收记录。`
          : entry.frozen === undefined ? '实现方将以此版本作为对照。' : `实施基线将从 V${entry.frozen} 移到 V${version.version}。`}</DialogDescription>
        {!fromUpgradeId && <ul className="dw-consequences">
          <li>原基线的验收和签收继续保留在原版本。</li>
          <li>本次定稿会记入稿件记录，保留操作者和时间。</li>
          <li>同一稿件可继续续版，续版不会移动实施基线。</li>
        </ul>}
        {(fromUpgradeId || version.version !== currentVersion) && <label>
          {fromUpgradeId ? `为什么实施 V${version.version}，不是最新的 V${currentVersion}` : '选择历史版本的理由'}
          <textarea value={freezeReason} required maxLength={1000} onChange={event => setFreezeReason(event.target.value)}
            aria-describedby={fromUpgradeId ? 'dw-historical-switch-reason' : undefined} />
          {fromUpgradeId && <small id="dw-historical-switch-reason">理由会随实施切换记录保存。</small>}
        </label>}
        <footer className="dw-row">
          <button className="ep-button" type="button" disabled={busy} onClick={closeFreeze}>取消</button>
          <button className="ep-button ep-button--primary" type="button" disabled={busy || Boolean(fromUpgradeId || version.version !== currentVersion) && !freezeReason.trim()} onClick={async () => {
            const selection = { designId: entry.id, version: version.version };
            const reason = freezeReason.trim();
            const saved = fromUpgradeId && activeUpgrade
              ? await switchImplementation(entry.id, activeUpgrade, version.version, reason)
              : await command('design.freeze', { ...selection, expectedBaseline: entry.frozen ?? null, ...(reason ? { reason } : {}) });
            if (saved) closeFreeze();
          }}>{fromUpgradeId ? `改为实施 V${version.version}` : '确认实施基线'}</button>
        </footer>
      </DialogContent>
    </Dialog>}
    {draftVisible && canUnfreeze && !activeUpgrade && unfreeze && entry?.id === unfreeze.id && entry.frozen === unfreeze.version
      && <Dialog open onOpenChange={open => { if (!open && !busy) closeUnfreeze(); }}>
      <DialogContent className="dw-modal dw-surface" data-design-panel="unfreeze">
        <DialogTitle>撤销 V{unfreeze.version} 定稿</DialogTitle>
        <DialogDescription>撤销后这份稿件没有实施基线，实现方会看到「未定稿」。</DialogDescription>
        <ul className="dw-consequences"><li>所有历史版本保留，可以随时重新定稿。</li><li>已有的做法验收和签收仍挂在 V{unfreeze.version} 上，可以追溯。</li><li>撤销记入稿件记录，写明谁在什么时候撤销。</li></ul>
        <footer className="dw-row">
          <button className="ep-button" type="button" disabled={busy} onClick={closeUnfreeze}>取消</button>
          <button className="ep-button ep-button--primary" type="button" disabled={busy} onClick={async () => {
            if (await command('design.unfreeze', { designId: unfreeze.id, version: unfreeze.version })) closeUnfreeze();
          }}>确认撤销定稿</button>
        </footer>
      </DialogContent>
    </Dialog>}
    {draftVisible && cancelUpgrade && activeUpgrade?.id === cancelUpgrade.id && entry?.id === cancelUpgrade.entryId && canFreeze &&
      <Dialog open onOpenChange={open => { if (!open && !busy) { setCancelUpgrade(undefined); setCancelReason(''); } }}>
        <DialogContent className="dw-modal dw-surface">
          <DialogTitle>结束实施 V{activeUpgrade.targetVersion}</DialogTitle>
          <DialogDescription>结束后可以开始实施别的版本，已记录的验收仍可回看。</DialogDescription>
          <label>结束原因<textarea value={cancelReason} onChange={event => setCancelReason(event.target.value)} maxLength={1000} required /></label>
          <footer className="dw-row">
            <button className="ep-button" type="button" disabled={busy} onClick={() => { setCancelUpgrade(undefined); setCancelReason(''); }}>取消</button>
            <button className="ep-button ep-button--primary" type="button" disabled={busy || !cancelReason.trim()} onClick={async () => {
              if (await command('implementation.cancel', { designId: entry.id, upgradeId: activeUpgrade.id, reason: cancelReason.trim() })) {
                setCancelUpgrade(undefined); setCancelReason('');
              }
            }}>结束实施 V{activeUpgrade.targetVersion}</button>
          </footer>
        </DialogContent>
      </Dialog>}
  </AppShell>;
}

const fullTitles: Record<DesignFullView, string> = { need: '原始需求与验收对照', notes: '说明全文', delivery: '反馈和资料' };

function DesignFullOverlay({ view, onClose, children }: { view: DesignFullView; onClose: () => void; children: ReactNode }) {
  const close = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  useEffect(() => {
    if (!panel.current?.contains(document.activeElement)) close.current?.focus({ preventScroll: true });
  }, [view]);
  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      const dialogOpen = [...document.querySelectorAll('[role="dialog"]')]
        .some(dialog => !dialog.closest('details:not([open])') && dialog.getClientRects().length > 0);
      if (dialogOpen) return;
      onClose();
    };
    window.addEventListener('keydown', escape);
    return () => window.removeEventListener('keydown', escape);
  }, [onClose]);
  return <section className="dw-overlay" aria-labelledby="dw-full-title" data-full-view={view} ref={panel}>
    <header><h2 id="dw-full-title">{fullTitles[view]}</h2><button ref={close} type="button" className="ep-button" onClick={onClose}>
      <ChevronLeft />回到画面</button></header>
    <div className="dw-overlay-body">{children}</div>
  </section>;
}

function DesignUpload({ project, entries, existingBoardIds = [], actorId = 'member', actorLabel = '团队成员', close, onPublished, onPublishedBoard }: {
  project: string;
  entries: DesignEntry[];
  existingBoardIds?: string[];
  actorId?: string;
  actorLabel?: string;
  close: () => void;
  onPublished: (id: string) => void;
  onPublishedBoard?: (board: DesignBoardEntry) => void;
}) {
  const [title, setTitle] = useState('');
  const [files, setFiles] = useState<File[]>([]);
  const [dragActive, setDragActive] = useState(false);
  const [formalPackageMode, setFormalPackageMode] = useState(false);
  const [commit, setCommit] = useState('');
  const [sourcePath, setSourcePath] = useState('');
  const [entry, setEntry] = useState('');
  const [note, setNote] = useState('');
  const [requestReview, setRequestReview] = useState(true);
  const [reviewerIds, setReviewerIds] = useState<string[]>();
  const [resolves, setResolves] = useState<Record<string, string>>({});
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [inspectingFiles, setInspectingFiles] = useState(false);
  const pickSeqRef = useRef(0);
  const previous = useRef<{ fingerprint: string; id: string }>();
  const existing = entries.find(row => row.id === entry);

  const primaryFile = files[0];
  const isSingleZip = files.length === 1 && Boolean(primaryFile?.name.toLowerCase().endsWith('.zip'));
  const useFormalZipPublish = Boolean(
    entry || formalPackageMode || (isSingleZip && Boolean(commit.trim())),
  );

  const handlePickedFiles = async (incoming: FileList | File[]) => {
    const picked = Array.from(incoming);
    if (!picked.length) return;
    const seq = ++pickSeqRef.current;
    setError('');
    setFiles(picked);
    const first = picked[0]!;
    const zipFiles = picked.filter(f => f.name.toLowerCase().endsWith('.zip'));
    if (zipFiles.length > 0) {
      setInspectingFiles(true);
      try {
        let anyFormalManifest = false;
        let firstZipBytes: Uint8Array | undefined;
        for (const zf of zipFiles) {
          const bytes = new Uint8Array(await zf.arrayBuffer());
          if (!firstZipBytes) firstZipBytes = bytes;
          if (zipContainsDesignManifest(bytes)) {
            anyFormalManifest = true;
            break;
          }
        }
        if (pickSeqRef.current !== seq) return;
        setFormalPackageMode(Boolean(entry) || anyFormalManifest);
        if (!anyFormalManifest && !entry && picked.length === 1 && firstZipBytes && !title.trim()) {
          const parsedZip = await parseBoardZipBytes(firstZipBytes, zipFiles[0]!.name, 0);
          if (pickSeqRef.current !== seq) return;
          if (parsedZip.title) setTitle(parsedZip.title);
        }
      } catch {
        if (pickSeqRef.current !== seq) return;
        setFormalPackageMode(true);
      } finally {
        if (pickSeqRef.current === seq) setInspectingFiles(false);
      }
      return;
    }
    setInspectingFiles(false);
    if (!entry) {
      setFormalPackageMode(false);
    }
    if (!title.trim()) {
      try {
        const htmlText = await first.text();
        if (pickSeqRef.current !== seq) return;
        const parsed = parsePortableDcHtml(htmlText, first.name, 0);
        setTitle(prev => prev.trim() ? prev : (parsed.title || first.name.replace(/\.(?:dc\.)?html?$/i, '')));
      } catch {
        if (pickSeqRef.current !== seq) return;
        setTitle(prev => prev.trim() ? prev : first.name.replace(/\.(?:dc\.)?html?$/i, ''));
      }
    }
  };

  const handleDrop = (event: ReactDragEvent<HTMLLabelElement>) => {
    event.preventDefault();
    setDragActive(false);
    if (event.dataTransfer?.files?.length) {
      void handlePickedFiles(event.dataTransfer.files);
    }
  };

  const submitQuickHtmlOrDraftZip = async () => {
    if (!files.length || busy || inspectingFiles) return;
    setBusy(true);
    setError('');
    try {
      const preferredLayout: DesignBoardLayoutMode = (() => {
        try {
          const saved =
            typeof window !== 'undefined'
              ? window.localStorage?.getItem('cds-board-preferred-layout') ??
                window.localStorage?.getItem('cds.design.board.preferred-layout')
              : null;
          if (isDesignBoardLayoutMode(saved)) return saved;
        } catch {
          /* ignore storage access errors */
        }
        return 'grid';
      })();
      const parsedBundles: ParsedPortableBoard[] = [];
      let totalFramesSoFar = 0;
      for (const item of files) {
        if (item.name.toLowerCase().endsWith('.zip')) {
          const zipBytes = new Uint8Array(await item.arrayBuffer());
          if (zipContainsDesignManifest(zipBytes)) {
            setFormalPackageMode(true);
            setError('所选 ZIP 含有 design.json 正式稿件清单，请单独选择该 ZIP 并填写 40 位 Git 提交校验发布。');
            return;
          }
          const parsedZip = await parseBoardZipBytes(zipBytes, item.name, totalFramesSoFar);
          parsedBundles.push(parsedZip);
          totalFramesSoFar += parsedZip.frames.length;
        } else {
          const parsedHtml = parsePortableDcHtml(await item.text(), item.name, totalFramesSoFar);
          parsedBundles.push(parsedHtml);
          totalFramesSoFar += parsedHtml.frames.length;
        }
      }
      const {
        title: inferredTitle,
        frames: collected,
        notes: collectedNotes,
        edges: collectedEdges,
        winnerFrameId,
      } = mergeParsedPortableBoards(parsedBundles);
      if (!collected.length) {
        setError('未从所选文件中解析出有效 HTML 画面；若为含 design.json 的正式稿件 ZIP，请展开下方高级选项填写 Git 提交。');
        return;
      }
      const arranged = arrangeBoardFrames(collected, preferredLayout, collectedNotes.length > 0, collectedNotes);
      const known = new Set(existingBoardIds.map(v => v.toUpperCase()));
      let nextId = `BRD-${Math.random().toString(16).slice(2, 8).toUpperCase()}`;
      while (known.has(nextId)) {
        nextId = `BRD-${Math.random().toString(16).slice(2, 8).toUpperCase()}`;
      }
      const now = new Date().toISOString();
      const payload: DesignBoardEntry = {
        id: nextId,
        projectId: project,
        title: title.trim() || inferredTitle || files[0]!.name.replace(/\.(?:dc\.html|html?|zip)$/i, '') || '未命名设计稿',
        group: '未分组',
        createdAt: now,
        updatedAt: now,
        author: { id: actorId, label: actorLabel, kind: 'human' },
        visibility: 'team',
        ownerId: actorId,
        ownerLabel: actorLabel,
        defaultLayout: preferredLayout,
        deviceHint: summarizeBoardDeviceHint(arranged),
        ...(winnerFrameId ? { winnerFrameId } : {}),
        ...(collectedNotes.length ? { notes: alignNotesToFrames(arranged, collectedNotes) } : {}),
        ...(collectedEdges.length ? { edges: collectedEdges } : {}),
        frames: arranged,
      };
      const res = await apiRequest<{ projectId: string; board?: DesignBoardEntry }>(
        `${designPath(project)}/boards`,
        { method: 'POST', body: payload },
      );
      onPublishedBoard?.(res?.board ?? payload);
    } catch (err) {
      setError(err instanceof Error ? err.message : '一步发布失败，请检查 HTML 或 ZIP 内容后重试');
    } finally {
      setBusy(false);
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!files.length || busy || inspectingFiles) return;
    if (!useFormalZipPublish) {
      await submitQuickHtmlOrDraftZip();
      return;
    }
    const file = primaryFile!;
    if (!isSingleZip || !file.name.toLowerCase().endsWith('.zip') || file.size > 4 * 1024 * 1024) {
      setError('续版或发布正式版本需选择单个 4 MiB 内的正式稿件 ZIP 包（含 design.json）；若只需一步发布 HTML 页面，请将续版目标设回「新稿件」并清空 Git 提交。');
      return;
    }
    if (!validSha.test(commit.trim())) {
      setError('发布正式版本包需填写 40 位完整 Git 提交哈希；若只想直接发 HTML 页面，请取消勾选正式包或交给下方 Agent 代发。');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const query = new URLSearchParams({ sourceCommit: commit.trim() });
      if (sourcePath.trim()) query.set('sourcePath', sourcePath.trim());
      if (entry) query.set('designId', entry);
      if (note.trim()) query.set('note', note.trim());
      if (requestReview) query.set('review', 'true');
      if (requestReview && reviewerIds) query.set('reviewerIds', JSON.stringify(reviewerIds));
      if (Object.keys(resolves).length) query.set('resolves', JSON.stringify(Object.fromEntries(Object.entries(resolves).filter(([, value]) => value.trim()))));
      const fingerprint = query.toString() + '/' + file.name + '/' + file.size + '/' + file.lastModified;
      const requestId = previous.current?.fingerprint === fingerprint ? previous.current.id : crypto.randomUUID();
      previous.current = { fingerprint, id: requestId };
      query.set('requestId', requestId);
      const result = await fetch(apiUrl(`${designPath(project)}/packages?${query}`), {
        method: 'POST', body: file, credentials: 'include', redirect: 'error', headers: { 'Content-Type': 'application/zip' },
      });
      const value = await result.json();
      if (!result.ok || value.projectId !== project || !value.result?.designId) throw new Error(value.message ?? '未收到有效发布回执');
      onPublished(value.result.designId);
    } catch (err) {
      setError(err instanceof Error ? err.message : '发布未确认，可沿用原稿件重试');
    } finally {
      setBusy(false);
    }
  };

  const submitReady = Boolean(
    !inspectingFiles && files.length > 0 && (!useFormalZipPublish || (isSingleZip && validSha.test(commit.trim()))),
  );

  return (
    <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
      <DialogContent className="ep-dialog dw-board-dialog dw-upload-dialog db-modal-paper" data-testid="design-upload-dialog">
        <div className="dw-row gap-2.5">
          <CdsGem mode="brand" detail="simple" className="db-brand-gem--sm" aria-hidden />
          <div className="min-w-0">
            <DialogTitle>发布设计稿件</DialogTitle>
            <DialogDescription>
              拖入 HTML 或正式稿件包 (.zip) 一步预览发布，名称可留空自动识别。
            </DialogDescription>
          </div>
        </div>
        <form className="space-y-3.5 pt-1" onSubmit={submit}>
          <label
            className="db-dropzone db-dropzone--hero cursor-pointer"
            data-testid="upload-design-dropzone"
            data-active={dragActive || undefined}
            onDragOver={event => { event.preventDefault(); setDragActive(true); }}
            onDragLeave={() => setDragActive(false)}
            onDrop={handleDrop}
          >
            <span className="db-dropzone-badge" aria-hidden="true">
              <Upload size={18} />
            </span>
            <strong className="db-dropzone-title">
              {files.length > 0
                ? `已选择：${files.map(f => f.name).join('、')}`
                : '拖入或点击选择 HTML / 稿件 .zip 文件'}
            </strong>
            <small className="dw-muted">
              {useFormalZipPublish
                ? files.length > 0 && !isSingleZip
                  ? entry
                    ? '当前已选续版目标，请换选单个含 design.json 的 .zip 稿件包（或将续版目标改回「新稿件」一步发 HTML）'
                    : '当前已勾选正式验收稿件包，请换选单个含 design.json 的 .zip 包（或取消勾选正式包以一步发 HTML）'
                  : '已启用正式版本包 (.zip) 校验发布，请核对下方 Git 提交哈希后发布'
                : files.length > 0
                  ? '可直接一步发布并进入全屏画布预览（免填 Git 哈希与目录配置）'
                  : '单文件或数张 HTML 一步直出预览；复杂打包也可直接交由下方 Agent 代办'}
            </small>
            <input
              type="file"
              className="sr-only"
              data-testid="upload-design-file-input"
              accept=".html,.htm,.dc.html,.zip,text/html,application/zip"
              multiple
              onChange={event => {
                if (event.target.files?.length) {
                  void handlePickedFiles(event.target.files);
                }
              }}
            />
          </label>

          {!useFormalZipPublish && (
            <label className="block space-y-1">
              <span className="db-modal-label">名称（可选）</span>
              <input
                type="text"
                data-testid="upload-design-title-input"
                className="w-full"
                placeholder="输入名称（留空自动取 HTML 标题或文件名）"
                value={title}
                onChange={event => setTitle(event.target.value)}
              />
            </label>
          )}

          {useFormalZipPublish && (
            <label className="block space-y-1">
              <span className="font-semibold">完整 Git 提交（40 位 SHA）</span>
              <input
                value={commit}
                className="w-full"
                placeholder="粘贴该正式稿件包对应的 40 位 Git Commit SHA"
                onChange={event => setCommit(event.target.value)}
                required
                autoComplete="off"
              />
            </label>
          )}

          <details className="db-advanced-fold" open={Boolean(entry) || undefined}>
            <summary>高级选项（续版正式稿件、Git 提交校验、发布说明、指定评审人）</summary>
            <div className="db-advanced-fold-body space-y-2.5 pt-2.5">
              {(isSingleZip || formalPackageMode) && !entry && (
                <label className="dw-row gap-2">
                  <input
                    type="checkbox"
                    checked={formalPackageMode}
                    onChange={event => setFormalPackageMode(event.target.checked)}
                  />
                  <span>按正式验收稿件包（含 design.json + Git 提交校验）发布</span>
                </label>
              )}
              <div className="dw-row gap-2 flex-wrap">
                <label className="block flex-1 min-w-[13rem] space-y-1">
                  <span className="font-semibold">续版目标（默认新建）</span>
                  <select
                    className="w-full"
                    value={entry}
                    onChange={event => {
                      const nextEntry = event.target.value;
                      setEntry(nextEntry);
                      if (nextEntry) setFormalPackageMode(true);
                      else if (!isSingleZip) setFormalPackageMode(false);
                      setResolves({});
                      setReviewerIds(undefined);
                    }}
                  >
                    <option value="">新稿件</option>
                    {entries.map(row => (
                      <option key={row.id} value={row.id}>
                        {row.id} · {latestDesign(row).title}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="block flex-1 min-w-[13rem] space-y-1">
                  <span className="font-semibold">仓库内稿件目录（可选）</span>
                  <input
                    className="w-full"
                    value={sourcePath}
                    maxLength={400}
                    placeholder="例如 design/members"
                    onChange={event => setSourcePath(event.target.value)}
                  />
                </label>
              </div>
              {!useFormalZipPublish && (
                <label className="block space-y-1">
                  <span className="font-semibold">完整 Git 提交（仅正式 .zip 稿件包必填）</span>
                  <input
                    className="w-full"
                    value={commit}
                    placeholder="40 位 Git Commit SHA（上传 HTML 免填）"
                    onChange={event => setCommit(event.target.value)}
                    autoComplete="off"
                  />
                </label>
              )}
              <label className="block space-y-1">
                <span className="font-semibold">发布说明（可选）</span>
                <textarea
                  className="w-full"
                  rows={2}
                  value={note}
                  placeholder="简要记录本次改动重点"
                  onChange={event => setNote(event.target.value)}
                  maxLength={1000}
                />
              </label>
              {useFormalZipPublish && (
                <>
                  <label className="dw-row gap-2">
                    <input
                      type="checkbox"
                      checked={requestReview}
                      onChange={event => setRequestReview(event.target.checked)}
                    />
                    <span>发布后提请评审</span>
                  </label>
                  {requestReview && (
                    <DesignReviewerPicker
                      project={project}
                      selected={reviewerIds ?? existing?.reviewers?.map(reviewer => reviewer.id) ?? []}
                      onChange={setReviewerIds}
                      busy={busy}
                    />
                  )}
                  {existing?.comments.filter(row => !row.closed).map(row => (
                    <label key={row.id} className="block space-y-1">
                      <span className="font-semibold">{row.body}</span>
                      <input
                        className="w-full"
                        value={resolves[row.id] ?? ''}
                        placeholder="填写本版处理说明"
                        onChange={event => setResolves({ ...resolves, [row.id]: event.target.value })}
                      />
                    </label>
                  ))}
                </>
              )}
            </div>
          </details>

          {error && <p role="alert" className="dw-message ep-error">{error}</p>}

          <AgentAssistBar
            projectId={project}
            task="upload-design"
            designId={entry || undefined}
            title="正在上传稿件？让 Agent 帮你采集并上传"
            summary="复制发给 Claude Code 或 Codex：自动接入整个 CDS，向你采集本地 HTML/设计文件、标题与 Git 信息并一键上传。"
            testId="upload-dialog-agent-assist-btn"
          />

          <footer className="dw-row justify-end gap-2 pt-1">
            <button type="button" className="ep-button" onClick={close} disabled={busy}>取消</button>
            <button
              type="submit"
              className="ep-button ep-button--primary"
              data-testid="submit-upload-design-btn"
              disabled={busy || !submitReady}
            >
              {busy ? '正在发布...' : useFormalZipPublish ? '发布正式稿件' : '一步发布'}
            </button>
          </footer>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DesignReviewerPicker({ project, selected, onChange, busy, onAvailableCount }: {
  project: string; selected: string[]; onChange: (ids: string[]) => void; busy: boolean; onAvailableCount?: (count: number) => void;
}) {
  const members = usePlanningRead<{ projectId: string; reviewers: DesignReviewer[] }>(designPath(project) + '/reviewers', 0);
  const reviewers = members.data?.projectId === project ? members.data.reviewers : [];
  useEffect(() => {
    if (!members.loading) onAvailableCount?.(reviewers.length);
  }, [members.loading, onAvailableCount, reviewers.length]);
  return <fieldset className="dw-reviewer-picker" disabled={busy}>
    <legend>评审人</legend>
    {members.loading ? <ContentLoading label="正在读取项目成员" /> : members.error ? <p role="alert">{members.error}</p>
      : reviewers.length ? <div>{reviewers.map(member => <label className="dw-row" key={member.id}>
        <input type="checkbox" checked={selected.includes(member.id)} disabled={selected.length >= 20 && !selected.includes(member.id)}
          onChange={event => onChange(event.target.checked ? [...selected, member.id] : selected.filter(id => id !== member.id))} />
        {member.label}
      </label>)}</div> : <p>当前项目没有可选成员。</p>}
  </fieldset>;
}

function DesignReviewerDialog({ project, entry, command, busy, close }: {
  project: string; entry: DesignEntry; command: DesignCommand; busy: boolean; close: () => void;
}) {
  const [selected, setSelected] = useState(entry.reviewers?.map(reviewer => reviewer.id) ?? []);
  const [availableCount, setAvailableCount] = useState<number | null>(null);
  const noReviewersSelectable = availableCount === 0 && (entry.reviewers?.length ?? 0) === 0 && selected.length === 0;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}><DialogContent className="dw-modal dw-surface">
    <DialogTitle>设置稿件评审人</DialogTitle>
    <DialogDescription>{latestDesign(entry).title} · V{latestDesign(entry).version}</DialogDescription>
    <form onSubmit={async event => {
      event.preventDefault();
      if (noReviewersSelectable) return;
      if (await command('design.review', { designId: entry.id, reviewerIds: selected })) close();
    }}>
      <DesignReviewerPicker project={project} selected={selected} onChange={setSelected} busy={busy} onAvailableCount={setAvailableCount} />
      <footer><button type="button" className="ep-button" onClick={close} disabled={busy}>取消</button>
        <button type="submit" className="ep-button ep-button--primary" disabled={busy || noReviewersSelectable}>保存评审人</button></footer>
    </form>
  </DialogContent></Dialog>;
}

function ExtractFramework({ entry, version, workspace, command, busy, issue, close }: {
  entry: DesignEntry; version: DesignVersion; workspace: DesignWorkspace; command: DesignCommand; busy: boolean; issue: string; close: () => void;
}) {
  const derivedId = `fw-${entry.id.toLowerCase()}`;
  const [step, setStep] = useState(1);
  const [id, setId] = useState(() => workspace.frameworks.some(row => row.id === version.framework) ? version.framework! : derivedId);
  const [title, setTitle] = useState(`${version.title.slice(0, 140)}框架`);
  const [excluded, setExcluded] = useState<DesignMaterialKey[]>([]);
  const current = workspace.frameworks.find(row => row.id === id)?.versions.at(-1);
  const candidates = frameworkMaterialCandidates(version.spec, current?.material);
  const changes = candidates.filter(row => row.state !== 'same').map(row => row.key);
  const keys = changes.filter(key => !excluded.includes(key));
  const shared = frameworkInUse(id, current, workspace.designs);
  const conflicts = candidates.filter(row => row.state === 'conflict').map(row => row.key);
  const [selection, setSelection] = useState<{ target: string; values: FrameworkResolutions }>();
  const target = id + '/' + (current?.version ?? 0);
  const choice = selection?.target === target ? selection.values : {};
  const undecided = shared ? conflicts.filter(key => !choice[key]) : [];
  const adopted = keys.filter(key => !shared || !conflicts.includes(key) || choice[key] === 'adopt');
  if (!candidates.length) return <Dialog open onOpenChange={open => { if (!open) close(); }}><DialogContent className="dw-modal dw-surface" data-design-panel="framework-candidates">
    <DialogTitle>没有可提取的规范</DialogTitle>
    <DialogDescription>{version.title} V{version.version} 没有附令牌、规则、组件或页面骨架。</DialogDescription>
    <p>在稿件包的 <code>spec/</code> 里加上 <code>tokens.json</code> 或 <code>rules.md</code>，下一版发布后再提取。也可以直接用 CLI 导入 Git 里的规范。</p>
    <footer><button className="ep-button" type="button" onClick={close}>知道了</button></footer>
  </DialogContent></Dialog>;
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}><DialogContent className="dw-modal dw-surface" data-design-panel="framework-candidates">
    <DialogTitle>{step === 1 ? '选择框架' : '确认采用规范'}</DialogTitle>
    <DialogDescription>第 {step} 步，共 2 步 · {version.title} V{version.version} 已自动提取 {candidates.length} 类规范</DialogDescription>
    <form onSubmit={async event => {
      event.preventDefault();
      if (step === 1) { setStep(2); return; }
      if (busy || !adopted.length || undecided.length) return;
      if (await command('framework.extract', { designId: entry.id, frameworkId: id, title: current ? undefined : title.trim(),
        version: version.version, expectedVersion: current?.version ?? 0, keys: adopted, ...(shared ? { resolutions: choice } : {}) })) close();
    }}>
      {step === 1 ? <>
        <label>采用到<select value={id} onChange={event => { setId(event.target.value); setExcluded([]); setSelection(undefined); }}>
          {!workspace.frameworks.some(row => row.id === derivedId) && <option value={derivedId}>新建本稿框架</option>}
          {workspace.frameworks.map(row => <option key={row.id} value={row.id}>{row.versions.at(-1)?.title}</option>)}
        </select></label>
        {!current && <label>框架名称<input value={title} maxLength={150} onChange={event => setTitle(event.target.value)} required /></label>}
        <p>自动提取了 {candidates.length} 类规范，请核对来源和内容。</p>
        <ul className="dw-candidates">{candidates.map(({ key, state }) => <li key={key}><strong>{materialNames[key]}</strong>
          <small>来自 {entry.id} V{version.version} · 规范 / {materialNames[key]} · 提交 <code>{version.sourceCommit.slice(0, 8)}</code></small>
          <span className="dw-fw-status" data-state={state === 'new' ? 'adopted' : state === 'conflict' ? 'draft' : 'unknown'}>{state === 'new' ? '新增' : state === 'conflict' ? '和目标不同' : '相同'}</span></li>)}</ul>
        {shared && <p className="dw-muted">目标框架已采用，和它不同的项下一步要逐项确认。</p>}
      </> : <>
        <p>{current?.title ?? title} · 将生成 V{(current?.version ?? 0) + 1}</p>
        <p>{changes.length ? `将采用 ${adopted.map(key => materialNames[key]).join('、') || '0 项规范'}` : '目标框架已包含这版的规范。'}</p>
        {shared && !!conflicts.length && <fieldset className="dw-conflicts"><legend>和已采用的 {current?.title} 冲突 {conflicts.length} 项，逐项选择</legend>
          {conflicts.map(key => <div className="dw-row" key={key}><strong>{materialNames[key]}</strong>
            <label><input type="radio" name={`c-${key}`} checked={choice[key] === 'keep'} onChange={() => setSelection({ target, values: { ...choice, [key]: 'keep' } })} />保留现有</label>
            <label><input type="radio" name={`c-${key}`} checked={choice[key] === 'adopt'} onChange={() => setSelection({ target, values: { ...choice, [key]: 'adopt' } })} />采用候选</label></div>)}
          {!!undecided.length && <small>还有 {undecided.length} 项没有选择</small>}</fieldset>}
        {!!changes.length && !shared && <details><summary>手动选择采用的规范</summary>
          {changes.map(key => <label className="dw-row" key={key}><input type="checkbox" checked={!excluded.includes(key)}
            onChange={event => setExcluded(event.target.checked ? excluded.filter(item => item !== key) : [...excluded, key])} />
            {materialNames[key]}</label>)}
        </details>}
      </>}
      {issue && <p className="ep-error" role="alert">{issue}</p>}
      <AgentAssistBar
        projectId={workspace.projectId}
        task="extract-framework"
        designId={entry.id}
        title="让 Agent 帮你结构化提炼框架"
        summary="复制提示词发给 Agent，自动扫描代码与设计稿提炼完整令牌、公共壳骨架与门禁规则。"
      />
      <footer><button className="ep-button" type="button" disabled={busy} onClick={step === 1 ? close : () => setStep(1)}>{step === 1 ? '取消' : '上一步'}</button>
        <button className="ep-button ep-button--primary" disabled={busy || (step === 2 && (!adopted.length || undecided.length > 0))}>{step === 1 ? '下一步' : busy ? '正在采用…' : '确认采用'}</button></footer>
    </form>
  </DialogContent></Dialog>;
}
