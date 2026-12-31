/* 轻量级前端内存 SWR 缓存（仅驻留当前标签页 JS 内存，绝不写入 localStorage，绝不保存请求正文或凭据）。
 * 切回概览或请求记录时立即渲染上次结果，仅在后台静默刷新并在标题旁展示轻量刷新图标。 */

export type ViewCacheEntry<T> = {
  value: T;
  updatedAt: number;
  freshUntil: number;
  staleUntil: number;
};

export type ViewCacheHit<T> = {
  value: T;
  fresh: boolean;
  updatedAt: number;
};

export type ViewCacheOptions = {
  freshMs?: number;
  staleMs?: number;
};

const DEFAULT_FRESH_MS = 25_000;
const DEFAULT_STALE_MS = 5 * 60_000;
const MAX_CACHE_ENTRIES = 64;

const store = new Map<string, ViewCacheEntry<unknown>>();

function trimCapacity() {
  while (store.size > MAX_CACHE_ENTRIES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    store.delete(oldestKey);
  }
}

export function readViewCache<T>(key: string | null | undefined, now = Date.now()): ViewCacheHit<T> | null {
  if (!key) return null;
  const entry = store.get(key);
  if (!entry) return null;
  if (now > entry.staleUntil) {
    store.delete(key);
    return null;
  }
  // LRU 触碰
  store.delete(key);
  store.set(key, entry);
  return {
    value: entry.value as T,
    fresh: now <= entry.freshUntil,
    updatedAt: entry.updatedAt,
  };
}

export function writeViewCache<T>(key: string | null | undefined, value: T, options?: ViewCacheOptions, now = Date.now()): void {
  if (!key) return;
  const freshMs = Math.max(0, options?.freshMs ?? DEFAULT_FRESH_MS);
  const staleMs = Math.max(freshMs, options?.staleMs ?? DEFAULT_STALE_MS);
  if (store.has(key)) store.delete(key);
  store.set(key, {
    value,
    updatedAt: now,
    freshUntil: now + freshMs,
    staleUntil: now + staleMs,
  });
  trimCapacity();
}

export function invalidateViewCache(prefix?: string): void {
  if (!prefix) {
    store.clear();
    return;
  }
  for (const key of [...store.keys()]) {
    if (key.startsWith(prefix)) store.delete(key);
  }
}

export function clearViewCache(): void {
  store.clear();
}

export function buildOverviewCacheKey(
  tenantId: string | undefined,
  role: string | undefined,
  username: string | undefined,
  range: string,
  fixedFrom?: string | null,
  fixedTo?: string | null,
): string {
  return JSON.stringify([
    'overview',
    tenantId ?? 'default',
    role ?? '',
    username ?? '',
    range,
    fixedFrom ?? '',
    fixedTo ?? '',
  ]);
}

export function buildBucketDetailCacheKey(
  tenantId: string | undefined,
  role: string | undefined,
  username: string | undefined,
  fromIso: string,
  toIso: string,
): string {
  return JSON.stringify([
    'overview-bucket',
    tenantId ?? 'default',
    role ?? '',
    username ?? '',
    fromIso,
    toIso,
  ]);
}

export function buildLogsMetaCacheKey(tenantScope: string): string {
  return `logs-meta:${tenantScope}`;
}

export function buildLogsSessionsCacheKey(tenantScope: string, paramsKey: string): string {
  return `logs-sessions:${tenantScope}:${paramsKey}`;
}
