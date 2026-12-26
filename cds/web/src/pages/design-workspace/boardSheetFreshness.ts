import type { DesignBoardFrame, DesignBoardSheet } from '../../../../src/shared/design-board';

export interface BoardSheetSeenState {
  baselineAt: string;
  seenBySheet: Record<string, string>;
}

export interface SheetFreshnessMeta {
  sheetId: string;
  unseen: boolean;
  isNewest: boolean;
  byAgent: boolean;
  relativeTime: string;
  freshLevel: 'hot' | 'recent' | 'older';
  /** ISO watermark before which edits on this sheet were already seen by the viewer. */
  seenCutoffIso?: string;
}

export interface BackgroundSheetUpdateNotice {
  sheetId: string;
  sheetTitle: string;
  actorLabel: string;
  byAgent: boolean;
  summary: string;
  changedCodes: string[];
  updatedAt: string;
}

const SHEET_SEEN_KEY_PREFIX = 'cds:board-sheet-seen:v1:';
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const TWO_HOURS_MS = 2 * 60 * 60 * 1000;

function storageKey(projectId: string, boardId: string): string {
  return `${SHEET_SEEN_KEY_PREFIX}${projectId}:${boardId}`;
}

function toTimestampMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

export function readBoardSheetSeenState(
  projectId: string,
  boardId: string,
  fallbackBaselineIso?: string,
): BoardSheetSeenState {
  const defaultBaseline = fallbackBaselineIso || new Date().toISOString();
  if (typeof window === 'undefined' || !window.localStorage) {
    return { baselineAt: defaultBaseline, seenBySheet: {} };
  }
  try {
    const raw = window.localStorage.getItem(storageKey(projectId, boardId));
    if (!raw) return { baselineAt: defaultBaseline, seenBySheet: {} };
    const parsed = JSON.parse(raw) as Partial<BoardSheetSeenState>;
    const seenBySheet: Record<string, string> = {};
    if (parsed.seenBySheet && typeof parsed.seenBySheet === 'object') {
      for (const [k, v] of Object.entries(parsed.seenBySheet)) {
        if (typeof v === 'string' && v.trim()) seenBySheet[k] = v;
      }
    }
    return {
      baselineAt:
        typeof parsed.baselineAt === 'string' && parsed.baselineAt.trim()
          ? parsed.baselineAt
          : defaultBaseline,
      seenBySheet,
    };
  } catch {
    return { baselineAt: defaultBaseline, seenBySheet: {} };
  }
}

export function writeBoardSheetSeenState(
  projectId: string,
  boardId: string,
  state: BoardSheetSeenState,
): void {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    window.localStorage.setItem(storageKey(projectId, boardId), JSON.stringify(state));
  } catch {
    // ignore quota / privacy mode storage errors
  }
}

export function markSheetSeenInState(
  state: BoardSheetSeenState,
  sheetId: string,
  updatedAt: string,
): BoardSheetSeenState {
  const prevSeen = state.seenBySheet[sheetId];
  if (prevSeen && toTimestampMs(prevSeen) >= toTimestampMs(updatedAt)) {
    return state;
  }
  return {
    ...state,
    seenBySheet: {
      ...state.seenBySheet,
      [sheetId]: updatedAt,
    },
  };
}

export function markAllSheetsSeenInState(
  state: BoardSheetSeenState,
  sheets: readonly DesignBoardSheet[],
  nowIso = new Date().toISOString(),
): BoardSheetSeenState {
  const nextSeen = { ...state.seenBySheet };
  for (const sheet of sheets) {
    const prevMs = toTimestampMs(nextSeen[sheet.id]);
    const sheetMs = toTimestampMs(sheet.updatedAt);
    nextSeen[sheet.id] = sheetMs >= prevMs ? sheet.updatedAt : nextSeen[sheet.id]!;
  }
  return {
    baselineAt: toTimestampMs(nowIso) > toTimestampMs(state.baselineAt) ? nowIso : state.baselineAt,
    seenBySheet: nextSeen,
  };
}

export function formatRelativeSheetTime(iso?: string, nowMs = Date.now()): string {
  const ts = toTimestampMs(iso);
  if (!ts) return '未知时间';
  const diffMs = Math.max(0, nowMs - ts);
  const diffMin = Math.floor(diffMs / 60_000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const target = new Date(ts);
  const nowDate = new Date(nowMs);
  const startOfToday = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
  const startOfYesterday = startOfToday - TWENTY_FOUR_HOURS_MS;
  const hh = String(target.getHours()).padStart(2, '0');
  const mm = String(target.getMinutes()).padStart(2, '0');
  if (ts >= startOfYesterday && ts < startOfToday) {
    return `昨天 ${hh}:${mm}`;
  }
  const diffDays = Math.floor(diffMs / TWENTY_FOUR_HOURS_MS);
  if (diffDays <= 6) return `${diffDays} 天前`;
  return `${target.getMonth() + 1}月${target.getDate()}日`;
}

export function evaluateBoardSheetsFreshness(
  sheets: readonly DesignBoardSheet[],
  activeSheetId: string,
  seenState: BoardSheetSeenState,
  currentActorId?: string,
  nowMs = Date.now(),
): {
  newestSheetId: string | null;
  byId: Record<string, SheetFreshnessMeta>;
  unseenOtherCount: number;
} {
  let newestSheetId: string | null = null;
  let maxUpdatedMs = -1;
  if (sheets.length > 1) {
    for (const sheet of sheets) {
      const ms = toTimestampMs(sheet.updatedAt);
      if (ms > maxUpdatedMs) {
        maxUpdatedMs = ms;
        newestSheetId = sheet.id;
      }
    }
  }

  const activeSheet = sheets.find(s => s.id === activeSheetId);
  const activeUpdatedMs = toTimestampMs(activeSheet?.updatedAt);
  const baselineMs = toTimestampMs(seenState.baselineAt);
  const byId: Record<string, SheetFreshnessMeta> = {};
  let unseenOtherCount = 0;

  for (const sheet of sheets) {
    const updatedMs = toTimestampMs(sheet.updatedAt);
    const byAgent = sheet.updatedBy?.kind === 'agent';
    const isSelfHumanEdit =
      Boolean(currentActorId) &&
      sheet.updatedBy?.id === currentActorId &&
      sheet.updatedBy?.kind !== 'agent';
    const seenIso = seenState.seenBySheet[sheet.id];
    const seenMs = toTimestampMs(seenIso);

    let unseen = false;
    let seenCutoffIso: string | undefined = seenIso || undefined;
    if (sheet.id !== activeSheetId && !isSelfHumanEdit && updatedMs > 0) {
      if (seenIso) {
        unseen = updatedMs > seenMs;
        seenCutoffIso = seenIso;
      } else {
        const newerThanBaseline = baselineMs > 0 && updatedMs > baselineMs;
        const freshAgentAheadOfActive =
          byAgent &&
          activeUpdatedMs > 0 &&
          updatedMs > activeUpdatedMs &&
          nowMs - updatedMs <= TWENTY_FOUR_HOURS_MS;
        unseen = newerThanBaseline || freshAgentAheadOfActive;
        if (newerThanBaseline) {
          seenCutoffIso = seenState.baselineAt;
        } else if (freshAgentAheadOfActive) {
          seenCutoffIso = activeSheet?.updatedAt;
        }
      }
    }
    if (unseen) unseenOtherCount += 1;

    const ageMs = updatedMs > 0 ? Math.max(0, nowMs - updatedMs) : Number.MAX_SAFE_INTEGER;
    const freshLevel: 'hot' | 'recent' | 'older' =
      unseen || ageMs <= TWO_HOURS_MS
        ? 'hot'
        : ageMs <= TWENTY_FOUR_HOURS_MS
          ? 'recent'
          : 'older';

    byId[sheet.id] = {
      sheetId: sheet.id,
      unseen,
      isNewest: newestSheetId === sheet.id,
      byAgent,
      relativeTime: formatRelativeSheetTime(sheet.updatedAt, nowMs),
      freshLevel,
      ...(seenCutoffIso ? { seenCutoffIso } : {}),
    };
  }

  return { newestSheetId, byId, unseenOtherCount };
}

/**
 * Determine whether a specific frame should be treated as newly updated ("刚更新") for the viewer.
 * When the sheet is unseen and the frame carries its own updatedAt timestamp, compare directly
 * against the viewer's per-sheet seen cutoff so sequential single-frame upserts (A then B) or a
 * subsequent note-only edit never hide earlier unread frames, while already-reviewed frames stay quiet.
 */
export function isBoardFrameFresh(
  sheet: DesignBoardSheet,
  frame: DesignBoardFrame,
  fresh: SheetFreshnessMeta | undefined,
  currentActorId?: string,
): boolean {
  const codeLower = frame.code.toLowerCase();
  const hasExplicitCodes = Boolean(sheet.lastChangedFrameCodes?.length);
  const inChangedCodes = Boolean(
    sheet.lastChangedFrameCodes?.some(c => c.toLowerCase() === codeLower),
  );
  if (fresh?.unseen) {
    const sheetEditedBySelfHuman =
      Boolean(currentActorId) &&
      sheet.updatedBy?.id === currentActorId &&
      sheet.updatedBy?.kind !== 'agent';
    if (inChangedCodes && !sheetEditedBySelfHuman) {
      return true;
    }

    const isSelfHumanFrameEdit =
      Boolean(currentActorId) &&
      frame.updatedBy?.id === currentActorId &&
      frame.updatedBy?.kind !== 'agent';
    if (isSelfHumanFrameEdit) return false;

    const frameMs = toTimestampMs(frame.updatedAt);
    const cutoffMs = toTimestampMs(fresh.seenCutoffIso);
    if (frameMs > 0 && cutoffMs > 0) {
      return frameMs > cutoffMs;
    }
    if (hasExplicitCodes) return inChangedCodes;
    if (frameMs > 0 && toTimestampMs(sheet.updatedAt) === frameMs) return true;
    return !sheet.lastChangeSummary;
  }
  if (fresh?.freshLevel === 'hot' && inChangedCodes && sheet.updatedBy?.kind === 'agent') {
    return true;
  }
  return false;
}

export function collectUnseenSheetFrameCodes(
  sheet: DesignBoardSheet,
  fresh: SheetFreshnessMeta | undefined,
  currentActorId?: string,
): string[] {
  if (!fresh?.unseen) return [];
  const codes = sheet.frames
    .filter(frame => isBoardFrameFresh(sheet, frame, fresh, currentActorId))
    .map(frame => frame.code);
  return codes.length > 0 ? codes : (sheet.lastChangedFrameCodes ?? []);
}

export function detectBackgroundSheetUpdates(
  prevSheets: readonly DesignBoardSheet[],
  nextSheets: readonly DesignBoardSheet[],
  activeSheetId: string,
  currentActorId?: string,
): BackgroundSheetUpdateNotice[] {
  const prevById = new Map(prevSheets.map(s => [s.id, s]));
  const notices: BackgroundSheetUpdateNotice[] = [];

  for (const next of nextSheets) {
    if (next.id === activeSheetId) continue;
    const prev = prevById.get(next.id);
    const isNewSheet = !prev;
    const prevMs = toTimestampMs(prev?.updatedAt);
    const nextMs = toTimestampMs(next.updatedAt);
    const updated = isNewSheet || nextMs > prevMs;
    if (!updated) continue;

    const byAgent = next.updatedBy?.kind === 'agent';
    const isSelfHuman =
      Boolean(currentActorId) &&
      next.updatedBy?.id === currentActorId &&
      !byAgent;
    if (isSelfHuman) continue;

    notices.push({
      sheetId: next.id,
      sheetTitle: next.title,
      actorLabel: byAgent ? 'Agent' : next.updatedBy?.label || '协作者',
      byAgent,
      summary:
        next.lastChangeSummary ||
        (isNewSheet ? `新增稿纸（${next.frames.length} 屏）` : `更新了内容（${next.frames.length} 屏）`),
      changedCodes: next.lastChangedFrameCodes ?? [],
      updatedAt: next.updatedAt,
    });
  }

  return notices.sort((a, b) => toTimestampMs(b.updatedAt) - toTimestampMs(a.updatedAt));
}
