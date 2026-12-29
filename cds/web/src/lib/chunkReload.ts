const CHUNK_RELOAD_STORAGE_KEY = 'cds:chunk-load-reload-at';
const CHUNK_RELOAD_COOLDOWN_MS = 5_000;

/**
 * 识别部署更新后常见的静态资源加载失败：
 * - 懒加载 JS 分块（Failed to fetch dynamically imported module / ChunkLoadError）
 * - Vite 懒加载 CSS 预加载失败（Unable to preload CSS for /assets/...css）
 * 这些错误本质上是旧 SPA 页面指向了新版本已替换的构建哈希，单次静默重载即可自愈。
 */
export function isDynamicImportFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /Failed to fetch dynamically imported module|error loading dynamically imported module|Importing a module script failed|ChunkLoadError|Loading chunk \d+ failed|Unable to preload CSS|Loading CSS chunk \d+ failed/i
    .test(message);
}

/**
 * 5 秒冷却窗口：防止网络断开导致无限刷新风暴；正常版本更新只需重载 1 次即可拿到新 HTML 与新哈希。
 */
export function shouldAutoReloadAfterChunkFailure(
  storage?: Pick<Storage, 'getItem' | 'setItem'>,
  now = Date.now(),
): boolean {
  const store = storage ?? (typeof window !== 'undefined' ? window.sessionStorage : undefined);
  if (!store) return false;
  try {
    const last = Number(store.getItem(CHUNK_RELOAD_STORAGE_KEY) || '0');
    if (Number.isFinite(last) && last > 0 && now - last < CHUNK_RELOAD_COOLDOWN_MS) {
      return false;
    }
    store.setItem(CHUNK_RELOAD_STORAGE_KEY, String(now));
    return true;
  } catch {
    return false;
  }
}

export function triggerChunkAutoReload(): boolean {
  if (typeof window === 'undefined') return false;
  if (!shouldAutoReloadAfterChunkFailure()) return false;
  window.location.reload();
  return true;
}

/**
 * 监听 Vite 原生 `vite:preloadError` 事件（覆盖动态分块 JS 与 CSS 预加载失败），
 * 在触发 React 渲染异常之前优先完成单次静默自愈。
 */
export function installVitePreloadRecovery(target: Pick<Window, 'addEventListener' | 'removeEventListener'> | undefined = typeof window !== 'undefined' ? window : undefined): () => void {
  if (!target) return () => {};
  const onPreloadError = (event: Event): void => {
    if (triggerChunkAutoReload()) {
      event.preventDefault();
    }
  };
  target.addEventListener('vite:preloadError', onPreloadError);
  return () => target.removeEventListener('vite:preloadError', onPreloadError);
}
