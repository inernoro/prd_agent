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
 * 后台增量刷新第 1 页时，将新增记录动态插入列表顶部，并原位更新已存在记录的状态/耗时/费用/任务汇总。
 * - 若新第 1 页与当前已加载记录存在交集（或不足一整页）：将新出现的记录按服务端时间倒序插入顶部，保留已向下滚动加载的历史页。
 * - 若新第 1 页满页且与当前记录完全无交集（说明离开期间产生了超过一整页的新请求）：直接替换为最新第 1 页，避免中间出现断层。
 * - 若无新增且重叠行字段未变化：原样返回 current 引用，避免无意义重排。
 */
export function mergeTopLogRows(
  current: LlmLogListItem[],
  incoming: LlmLogListItem[],
  pageSize: number,
): { rows: LlmLogListItem[]; prependedCount: number; resetToFirstPage: boolean } {
  if (current.length === 0) {
    return { rows: incoming, prependedCount: incoming.length, resetToFirstPage: true };
  }
  if (incoming.length === 0) {
    return { rows: [], prependedCount: 0, resetToFirstPage: true };
  }

  const existingIds = new Set(current.map((item) => item.id).filter(Boolean));
  const incomingById = new Map<string, LlmLogListItem>();
  let overlapCount = 0;
  const newTop: LlmLogListItem[] = [];

  for (const item of incoming) {
    if (item.id) incomingById.set(item.id, item);
    if (item.id && existingIds.has(item.id)) {
      overlapCount++;
    } else {
      newTop.push(item);
    }
  }

  if (incoming.length >= pageSize && overlapCount === 0) {
    return { rows: incoming, prependedCount: incoming.length, resetToFirstPage: true };
  }

  let anyExistingChanged = false;
  const updatedCurrent = current.map((item) => {
    const fresh = item.id ? incomingById.get(item.id) : undefined;
    if (!fresh) return item;
    if (JSON.stringify(fresh) !== JSON.stringify(item)) {
      anyExistingChanged = true;
      return fresh;
    }
    return item;
  });

  if (newTop.length === 0 && !anyExistingChanged) {
    return { rows: current, prependedCount: 0, resetToFirstPage: false };
  }

  return {
    rows: newTop.length > 0 ? [...newTop, ...updatedCurrent] : updatedCurrent,
    prependedCount: newTop.length,
    resetToFirstPage: false,
  };
}
