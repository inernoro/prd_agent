/**
 * PWA Service Worker 注册。
 *
 * sw.js 接收 Web Share Target 分享的截图，不缓存静态资源。
 * 保持原生导航。在指定预览重开同一登录页时，仅并行发起当前页面的实时校验。
 */
export function registerPwaServiceWorker(): void {
  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
  // SW 需要安全上下文（https / localhost），非安全上下文注册会被浏览器拒绝，直接跳过
  if (typeof window !== 'undefined' && !window.isSecureContext) return;

  window.addEventListener('load', () => {
    const onFailure = (err: unknown) => {
      console.warn('[pwa] service worker 注册失败:', err);
    };
    try {
      // 不透明的沙箱中，读取 serviceWorker 本身就会同步抛出 SecurityError。
      navigator.serviceWorker.register('/sw.js').catch(onFailure);
    } catch (err) {
      onFailure(err);
    }
  });
}
