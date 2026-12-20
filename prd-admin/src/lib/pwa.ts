/**
 * PWA Service Worker 注册。
 *
 * sw.js 接收 Web Share Target 分享的截图，不缓存静态资源。
 * 独立试验预览仅为登录页导航提供网络错误页，身份校验始终由 CDS 浮窗发起。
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
