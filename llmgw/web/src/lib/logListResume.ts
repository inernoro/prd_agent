import type { LlmLogListItem, LogsMeta, LogsSummaryData, TimeseriesPoint } from './types';

// Only list summaries live briefly in this tab's JS memory (never localStorage).
// Payloads and credentials never enter this cache.
type Snapshot = { key: string; rows: LlmLogListItem[]; total: number; page: number; scrollTop: number; at: number };
export type LiveLogCacheEntry = {
  liveKey: string;
  rows: LlmLogListItem[];
  total: number;
  page: number;
  summary: LogsSummaryData | null;
  series: TimeseriesPoint[];
  scrollTop: number;
  at: number;
};

const SNAPSHOT_TTL_MS = 5 * 60_000;
const META_TTL_MS = 60_000;
const MAX_LIVE_ENTRIES = 12;

let snapshot: Snapshot | null = null;
const liveCache = new Map<string, LiveLogCacheEntry>();
const metaCache = new Map<string, { data: LogsMeta; at: number }>();

export function clearLogListResume() {
  snapshot = null;
  liveCache.clear();
  metaCache.clear();
}

export function saveLogListResume(value: Omit<Snapshot, 'at'>) {
  snapshot = { ...value, at: Date.now() };
}

export function readLogListResume(key: string) {
  if (!snapshot || snapshot.key !== key || Date.now() - snapshot.at > SNAPSHOT_TTL_MS) return null;
  return snapshot;
}

export function saveLiveLogCache(entry: Omit<LiveLogCacheEntry, 'at'>) {
  if (!entry.liveKey) return;
  if (liveCache.has(entry.liveKey)) liveCache.delete(entry.liveKey);
  liveCache.set(entry.liveKey, { ...entry, at: Date.now() });
  while (liveCache.size > MAX_LIVE_ENTRIES) {
    const oldest = liveCache.keys().next().value;
    if (oldest === undefined) break;
    liveCache.delete(oldest);
  }
}

export function readLiveLogCache(liveKey: string | null | undefined): LiveLogCacheEntry | null {
  if (!liveKey) return null;
  const hit = liveCache.get(liveKey);
  if (!hit) return null;
  if (Date.now() - hit.at > SNAPSHOT_TTL_MS) {
    liveCache.delete(liveKey);
    return null;
  }
  return hit;
}

export function saveCachedLogsMeta(scope: string, data: LogsMeta) {
  metaCache.set(scope, { data, at: Date.now() });
}

export function readCachedLogsMeta(scope: string): LogsMeta | null {
  const hit = metaCache.get(scope);
  if (!hit || Date.now() - hit.at > META_TTL_MS) {
    if (hit) metaCache.delete(scope);
    return null;
  }
  return hit.data;
}

/**
 * 后台增量刷新第 1 页时，将新增记录动态插入列表顶部、原位更新重叠行，并剔除已移出当前筛选或时间窗口的过期行。
 * - 若新第 1 页不足一整页（或已覆盖服务端 total）：新第 1 页即完整结果集，直接对齐并剔除离开筛选/窗口的旧记录。
 * - 若新第 1 页满页且与当前已加载记录存在交集：顶部至最深交集锚点之间严格采用新第 1 页（从而自动移除状态变更后不再匹配筛选的记录），
 *   交集锚点之后的已滚动加载历史页按最新时间下界 from 与 total 裁剪保留。
 * - 若新第 1 页满页且与当前记录完全无交集（说明离开期间产生了超过一整页的新请求）：直接替换为最新第 1 页，避免中间出现断层。
 * - 若最终序列与当前记录逐项完全一致：原样返回 current 引用，避免无意义重排。
 */
export function mergeTopLogRows(
  current: LlmLogListItem[],
  incoming: LlmLogListItem[],
  pageSize: number,
  options?: { from?: string; total?: number },
): { rows: LlmLogListItem[]; prependedCount: number; resetToFirstPage: boolean } {
  if (current.length === 0) {
    return { rows: incoming, prependedCount: incoming.length, resetToFirstPage: true };
  }
  if (incoming.length === 0) {
    return { rows: [], prependedCount: 0, resetToFirstPage: true };
  }

  const existingIds = new Set(current.map((item) => item.id).filter(Boolean));
  const incomingIds = new Set(incoming.map((item) => item.id).filter(Boolean));
  let overlapCount = 0;
  let newTopCount = 0;
  let seenFirstOverlap = false;

  for (const item of incoming) {
    if (item.id && existingIds.has(item.id)) {
      overlapCount++;
      seenFirstOverlap = true;
    } else if (!seenFirstOverlap) {
      newTopCount++;
    }
  }

  const isCompleteFirstPage = incoming.length < pageSize
    || (options?.total != null && incoming.length >= options.total);

  let nextRows: LlmLogListItem[];
  let resetToFirstPage = false;

  if (isCompleteFirstPage) {
    nextRows = incoming;
    resetToFirstPage = true;
  } else if (overlapCount === 0) {
    nextRows = incoming;
    resetToFirstPage = true;
  } else {
    let lastOverlapIndexInCurrent = -1;
    for (let i = current.length - 1; i >= 0; i--) {
      const id = current[i]?.id;
      if (id && incomingIds.has(id)) {
        lastOverlapIndexInCurrent = i;
        break;
      }
    }
    const fromMs = options?.from ? Date.parse(options.from) : NaN;
    const rawTail = lastOverlapIndexInCurrent >= 0 ? current.slice(lastOverlapIndexInCurrent + 1) : [];
    const filteredTail = rawTail.filter((item) => {
      if (item.id && incomingIds.has(item.id)) return false;
      if (Number.isFinite(fromMs) && item.startedAt) {
        const startedMs = Date.parse(item.startedAt);
        if (Number.isFinite(startedMs) && startedMs < fromMs) return false;
      }
      return true;
    });
    const combined = [...incoming, ...filteredTail];
    nextRows = options?.total != null && options.total >= 0 && combined.length > options.total
      ? combined.slice(0, options.total)
      : combined;
  }

  if (
    nextRows.length === current.length
    && nextRows.every((item, idx) => JSON.stringify(item) === JSON.stringify(current[idx]))
  ) {
    return { rows: current, prependedCount: 0, resetToFirstPage };
  }

  return {
    rows: nextRows,
    prependedCount: overlapCount === 0 ? incoming.length : newTopCount,
    resetToFirstPage,
  };
}
