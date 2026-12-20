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

// Only the isolated preview returned by CDS for this experiment. Never infer
// an issuer from the hostname, a query parameter, or a message from a page.
if (self.location.origin === 'https://map-login-parallel-codex-prd-agent.miduo.org') {
  const liveCheck = 'https://cds.miduo.org/api/hosted-sso/panel/session?bindingCheck=live';
  const navigations = new Map();
  // A recent widget request is only a scheduling hint. No identity, result,
  // page or return URL is saved between navigations.
  let recentClient = '';
  let recentAt = 0;
  let pauseUntil = 0;
  // A slow connection can keep both requests in flight beyond one frame.
  // Never extend the freshness limit of an already completed response.
  const pendingLimit = 1500;
  const responseLimit = 150;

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

  function visibleLogin(client, page) {
    return client?.type === 'window' && client.frameType === 'top-level' &&
      client.visibilityState === 'visible' && client.url === page;
  }

  async function onReopen(request, id, previous, start) {
    const client = await self.clients.get(previous).catch(() => undefined);
    // A cold open, cancelled navigation or a slow worker should not speculate.
    // Don't take ownership of the navigation. Only the browser can send
    // the original navigation metadata used by the preview proxy.
    if (!visibleLogin(client, request.url) || request.signal.aborted || recentClient !== previous ||
        performance.now() - start > 60 || navigations.size || performance.now() < pauseUntil) return;
    recentClient = '';
    const controller = new AbortController();
    const work = { page: request.url, deadline: start + pendingLimit, controller };
    function discard() {
      if (navigations.get(id) !== work) return;
      navigations.delete(id);
      clearTimeout(work.timer);
      controller.abort();
      // If the document didn't claim the check in time, let the widget
      // handle subsequent visits directly until the connection recovers.
      pauseUntil = performance.now() + 15000;
    }
    navigations.set(id, work);
    work.timer = setTimeout(discard, work.deadline - performance.now());
    request.signal.addEventListener('abort', discard, { once: true });
    work.response = fetch(liveCheck, {
      mode: 'cors', credentials: 'include', cache: 'no-store', redirect: 'error',
      referrerPolicy: 'no-referrer', priority: 'high', signal: controller.signal,
    });
    await work.response.then(() => {
      const now = performance.now();
      work.deadline = Math.min(work.deadline, now + responseLimit);
      if (navigations.get(id) !== work) return;
      clearTimeout(work.timer);
      work.timer = setTimeout(discard, Math.max(0, work.deadline - now));
    }, discard);
  }

  self.addEventListener('fetch', event => {
    const { request } = event;
    if (request.method !== 'GET') return;
    if (request.mode === 'navigate') {
      const id = event.resultingClientId;
      if (!id || !recentClient || !isLogin(request)) return;
      const now = performance.now();
      if (now >= pauseUntil && now - recentAt <= 15000) {
        event.waitUntil(onReopen(request, id, recentClient, now));
      }
      return;
    }
    if (!event.clientId || request.url !== liveCheck || request.destination !== '' ||
        request.mode !== 'cors' || request.credentials !== 'include' || request.redirect !== 'error' ||
        request.cache !== 'no-store' || request.integrity || request.headers.has('authorization') ||
        request.headers.has('range') || request.signal.aborted) return;
    recentClient = event.clientId;
    recentAt = performance.now();
    const work = navigations.get(event.clientId);
    if (!work) return;
    // Claim once, only by the new document. Re-focus and revocation checks
    // still go directly to the authority. Never parse or cache a response.
    navigations.delete(event.clientId);
    clearTimeout(work.timer);
    const abort = () => work.controller.abort();
    request.signal.addEventListener('abort', abort, { once: true });
    event.respondWith((async () => {
      const client = await self.clients.get(event.clientId).catch(() => undefined);
      if (request.signal.aborted) {
        abort();
        return Response.error();
      }
      if (!visibleLogin(client, work.page) || performance.now() >= work.deadline) {
        abort();
        pauseUntil = performance.now() + 15000;
        return fetch(request);
      }
      return work.response;
    })());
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
