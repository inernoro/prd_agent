import { useEffect, useState, useSyncExternalStore } from 'react';
import { apiRequest } from './api';

export const GLOBAL_PROJECT_SCOPE_KEY = 'cds:global-project-scope:v1';
const GLOBAL_PROJECT_SCOPE_EVENT = 'cds:global-project-scope-change';

export interface ScopedProjectOption {
  id: string;
  name: string;
  aliasName?: string;
}

/**
 * 读取用户主动钉选的全局项目作用域：
 * - `''`（默认）表示「全部项目」，任何模块首次进入都不自动锁死到首个项目；
 * - 非空项目 ID 表示用户在任意模块顶栏主动切换过项目，切换其他模块与刷新页面时保持记忆，
 *   直到用户在任意模块顶栏手动切回「全部项目」。
 */
export function readGlobalProjectScope(storage?: Pick<Storage, 'getItem'>): string {
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    const raw = store?.getItem(GLOBAL_PROJECT_SCOPE_KEY);
    return typeof raw === 'string' ? raw.trim() : '';
  } catch {
    return '';
  }
}

export function writeGlobalProjectScope(
  projectId: string,
  storage?: Pick<Storage, 'setItem' | 'removeItem'>,
): void {
  const normalized = projectId.trim();
  try {
    const store = storage ?? (typeof window !== 'undefined' ? window.localStorage : undefined);
    if (store) {
      if (normalized) store.setItem(GLOBAL_PROJECT_SCOPE_KEY, normalized);
      else store.removeItem(GLOBAL_PROJECT_SCOPE_KEY);
    }
  } catch {
    // Storage persistence is best-effort only.
  }
  if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    window.dispatchEvent(new CustomEvent(GLOBAL_PROJECT_SCOPE_EVENT, { detail: normalized }));
  }
}

export function subscribeGlobalProjectScope(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  const onCustom = (): void => listener();
  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || event.key === GLOBAL_PROJECT_SCOPE_KEY) {
      listener();
    }
  };
  window.addEventListener(GLOBAL_PROJECT_SCOPE_EVENT, onCustom);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(GLOBAL_PROJECT_SCOPE_EVENT, onCustom);
    window.removeEventListener('storage', onStorage);
  };
}

export function useGlobalProjectScope(): string {
  return useSyncExternalStore(
    subscribeGlobalProjectScope,
    () => readGlobalProjectScope(),
    () => readGlobalProjectScope(),
  );
}

/**
 * 统一解析某模块的有效项目作用域：
 * - 若 URL 显式携带 `?project=all` 或 `?project=` -> 视为「全部项目」(`''`)；
 * - 若 URL 显式携带 `?project=<id>` -> 尊重当前深链所指项目；
 * - 若 URL 未携带 `?project=` -> 沿用全局记忆（默认 `''` 即「全部项目」）。
 */
export function resolveScopedProjectId(urlProjectParam: string | null, globalScope: string): string {
  if (urlProjectParam !== null) {
    const trimmed = urlProjectParam.trim();
    if (!trimmed || trimmed.toLowerCase() === 'all') return '';
    return trimmed;
  }
  return globalScope.trim();
}

export function displayProjectName(project: ScopedProjectOption): string {
  return (project.aliasName || project.name || project.id).trim();
}

let cachedProjects: ScopedProjectOption[] | null = null;
let inflightProjectsRequest: Promise<ScopedProjectOption[] | null> | null = null;

/**
 * 供没有自带项目列表请求的页面（如监控中心等）轻量复用 `/api/projects`。
 * 同会话内仅缓存成功响应并自动去重；请求失败时不缓存空结果，并在恢复联网或重新激活页面时自动重试。
 */
export function useAccessibleProjects(enabled = true): {
  projects: ScopedProjectOption[];
  loading: boolean;
  failed: boolean;
  retry: () => void;
} {
  const [projects, setProjects] = useState<ScopedProjectOption[]>(() => cachedProjects ?? []);
  const [loading, setLoading] = useState<boolean>(() => enabled && cachedProjects === null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    if (cachedProjects !== null) {
      setProjects(cachedProjects);
      setLoading(false);
      setFailed(false);
      return undefined;
    }
    setLoading(true);
    setFailed(false);
    const req =
      inflightProjectsRequest ??
      apiRequest<{ projects?: ScopedProjectOption[] }>('/api/projects')
        .then((res) => {
          const next = Array.isArray(res.projects) ? res.projects : [];
          cachedProjects = next;
          return next;
        })
        .catch(() => null)
        .finally(() => {
          inflightProjectsRequest = null;
        });
    inflightProjectsRequest = req;
    void req.then((list) => {
      if (cancelled) return;
      if (list !== null) {
        setProjects(list);
        setFailed(false);
      } else {
        setFailed(true);
      }
      setLoading(false);
    });
    return () => {
      cancelled = true;
    };
  }, [enabled, attempt]);

  useEffect(() => {
    if (!enabled || !failed || typeof window === 'undefined') return undefined;
    const onRecover = () => {
      if (document.visibilityState === 'visible') setAttempt((n) => n + 1);
    };
    window.addEventListener('online', onRecover);
    document.addEventListener('visibilitychange', onRecover);
    return () => {
      window.removeEventListener('online', onRecover);
      document.removeEventListener('visibilitychange', onRecover);
    };
  }, [enabled, failed]);

  return { projects, loading, failed, retry: () => setAttempt((n) => n + 1) };
}
