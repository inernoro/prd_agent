/**
 * MAP 最小 Service Worker
 *
 * 接收 Web Share Target（manifest.webmanifest 的 share_target）的
 * POST /share-defect 请求 —— 把手机系统分享菜单送来的截图暂存进 Cache Storage，
 * 然后 303 重定向到缺陷提交面板（/defect-agent?action=submit&shared=1）。
 *
 * 刻意不做任何静态资源缓存：index.html / assets 走服务端 no-cache 策略，
 * 由 SW 缓存会引入发版后旧资源问题（见 .claude/rules/no-localstorage.md 同类教训）。
 * 前端消费入口：src/lib/sharedDefectFiles.ts（读取后即删，一次性）。
 */

const SHARE_CACHE = 'map-shared-defect-v1';
const SHARE_PATH = '/share-defect';
const SHARE_ENTRY_PREFIX = '/__shared-defect__/';

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Only the isolated preview. The official widget owns the entire live check.
// Never start a credentialed request for a navigation that may not commit.
if (self.location.origin === 'https://map-login-parallel-codex-prd-agent.miduo.org') {
  function isLogin(request) {
    if (request.destination !== 'document' || self.navigator.connection?.saveData ||
        request.headers.get('save-data') === 'on' || request.headers.has('purpose') ||
        request.headers.has('sec-purpose') || request.signal.aborted) return false;
    const page = new URL(request.url);
    if (page.origin !== self.location.origin || !/^\/login\/?$/.test(page.pathname) ||
        page.hash || (page.search && !/^\?returnUrl=[^&]*$/.test(page.search))) return false;
    const back = page.searchParams.get('returnUrl') || '/';
    if (!back.startsWith('/') || back.startsWith('//') || /\\|%5c|[\x00-\x1f]/i.test(back)) return false;
    const dest = new URL(back, page);
    return dest.origin === page.origin && !/^\/(?:_cds|api)\//.test(dest.pathname);
  }

  function unavailable() {
    return new Response(
      '<!doctype html><html lang="zh-CN"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width,initial-scale=1">' +
      '<title>暂时无法打开 MAP</title><style>body{display:grid;place-content:center;' +
      'min-height:90vh;margin:0;background:#141416;color:#f5f5f6;font:16px system-ui}' +
      'a{color:#ee967a}</style><main><p>登录页加载失败，请检查网络后重试。</p>' +
      '<a href="">重新打开</a></main></html>',
      { status: 503, headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
        'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
        'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff',
      } },
    );
  }

  async function openLogin(request) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const timer = setTimeout(cancel, 8000);
    request.signal.addEventListener('abort', cancel, { once: true });
    try {
      // Do not replace redirects, denials or the site's security headers.
      const response = await fetch(request, { signal: controller.signal });
      if (response.status === 204 || response.status === 205 ||
          (response.status === 200 && response.headers.get('Content-Length') === '0')) return unavailable();
      return response;
    } catch {
      return request.signal.aborted ? Response.error() : unavailable();
    } finally {
      clearTimeout(timer);
      request.signal.removeEventListener('abort', cancel);
    }
  }

  self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.mode === 'navigate' && request.method === 'GET' && isLogin(request)) {
      event.respondWith(openLogin(request));
    }
  });
}

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'POST' || new URL(event.request.url).pathname !== SHARE_PATH) {
    return;
  }

  event.respondWith(
    (async () => {
      try {
        const formData = await event.request.formData();
        const cache = await caches.open(SHARE_CACHE);

        // 清掉上一次分享未被消费的残留条目，保证每次分享相互隔离
        // （否则上次放弃的截图会混进本次分享一起带入提交面板）
        const staleKeys = await cache.keys();
        for (const staleReq of staleKeys) {
          if (new URL(staleReq.url).pathname.startsWith(SHARE_ENTRY_PREFIX)) {
            await cache.delete(staleReq);
          }
        }

        const stamp = Date.now();

        const files = formData.getAll('screenshots');
        let index = 0;
        for (const file of files) {
          if (!file || typeof file === 'string') continue;
          if (file.type && !file.type.startsWith('image/')) continue;
          const headers = new Headers({
            'Content-Type': file.type || 'image/png',
            'X-File-Name': encodeURIComponent(file.name || `screenshot-${stamp}-${index}.png`),
          });
          await cache.put(
            new Request(`${SHARE_ENTRY_PREFIX}${stamp}-${String(index).padStart(3, '0')}`),
            new Response(await file.arrayBuffer(), { headers })
          );
          index += 1;
        }

        const sharedText = ['title', 'text', 'url']
          .map((key) => formData.get(key))
          .filter((v) => typeof v === 'string' && v.trim())
          .join('\n');
        if (sharedText) {
          await cache.put(
            new Request(`${SHARE_ENTRY_PREFIX}text`),
            new Response(sharedText, { headers: { 'Content-Type': 'text/plain;charset=utf-8' } })
          );
        }
      } catch (err) {
        // 暂存失败也照常跳转 —— 用户至少落到提交面板，可手动补图
        console.warn('[sw] share-defect stash failed:', err);
      }
      return Response.redirect('/defect-agent?action=submit&shared=1', 303);
    })()
  );
});
