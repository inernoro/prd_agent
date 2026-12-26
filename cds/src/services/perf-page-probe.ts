import type { Browser, BrowserContext } from 'playwright';
import { designBrowserPath, launchDesignBrowser } from './design-framework-browser.js';
import type { PerfPageProbe } from './perf.js';
import { PERF_MARKER_HEADER } from './perf-traffic.js';

const PAGE_TIMEOUT_MS = 20_000;

/** 页面里引用的私网 / 本机地址一律不放行：复测只打 CDS 解析出的预览地址，不当内网扫描器。 */
export function isPrivatePerfHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host === '0.0.0.0' || host === '::' || host === '::1') return true;
  if (/^(fc|fd)[0-9a-f]{2}:/.test(host) || host.startsWith('fe80:') || host.startsWith('::ffff:')) return true;
  const v4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!v4) return false;
  const [a, b] = [Number(v4[1]), Number(v4[2])];
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)
    || (a === 100 && b >= 64 && b <= 127);
}

/** 最大内容绘制；无头浏览器取不到时退回 DOMContentLoaded。 */
const readPaint = `new Promise(resolve => {
  let lcp = 0;
  try {
    new PerformanceObserver(list => { for (const e of list.getEntries()) lcp = Math.max(lcp, e.startTime); })
      .observe({ type: 'largest-contentful-paint', buffered: true });
  } catch {}
  setTimeout(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    resolve(lcp || (nav ? nav.domContentLoadedEventEnd : 0));
  }, 150);
})`;

/**
 * 用 CDS 自带的无头浏览器打开分支预览页面。
 * 探针请求头只发给预览站点本身，不带给页面引用的第三方资源。
 * 这台 CDS 没装浏览器时返回 undefined，复测会把页面标成「需浏览器实测」。
 */
export function createPerfPageProbe(executablePath?: string, launch: (path: string) => Promise<Browser> = launchDesignBrowser): PerfPageProbe | undefined {
  const browserPath = designBrowserPath(executablePath);
  if (!browserPath) return undefined;
  return {
    async open({ headers, signal }) {
      const browser = await launch(browserPath);
      const stop = () => { void browser.close().catch(() => {}); };
      signal.addEventListener('abort', stop, { once: true });
      let context: BrowserContext;
      let origin = '';
      try {
        context = await browser.newContext({ viewport: { width: 1440, height: 900 }, serviceWorkers: 'block' });
        await context.route('**/*', async route => {
          const url = new URL(route.request().url());
          if (url.origin === origin) { await route.continue({ headers: { ...route.request().headers(), ...headers, [PERF_MARKER_HEADER]: '1' } }); return; }
          if (!/^https?:$/.test(url.protocol) || isPrivatePerfHost(url.hostname)) { await route.abort('blockedbyclient'); return; }
          await route.continue();
        });
      } catch (error) {
        signal.removeEventListener('abort', stop);
        await browser.close().catch(() => {});
        throw error;
      }
      return {
        async measure(target) {
          origin = new URL(target).origin;
          const page = await context.newPage();
          let lastNavigation = target;
          page.on('request', request => {
            if (request.isNavigationRequest() && request.frame() === page.mainFrame()) lastNavigation = request.url();
          });
          const leftSite = '页面跳到了其他站点（多半是登录页），请配置 CDS_PERF_PROBE_HEADER';
          try {
            const response = await page.goto(target, { waitUntil: 'load', timeout: PAGE_TIMEOUT_MS });
            if (new URL(page.url()).origin !== origin) return { reason: leftSite };
            const status = response?.status() ?? 0;
            if (status === 401 || status === 403) return { reason: `页面需要登录（HTTP ${status}），请配置 CDS_PERF_PROBE_HEADER` };
            if (status >= 400) return { reason: `页面返回 HTTP ${status}` };
            const ms = Number(await page.evaluate(readPaint));
            return ms > 0 ? { ms } : { reason: '页面没有报告绘制时间' };
          } catch (error) {
            if (new URL(lastNavigation).origin !== origin) return { reason: leftSite };
            const message = error instanceof Error ? error.message : '';
            return { reason: /timeout/i.test(message) ? `页面 ${PAGE_TIMEOUT_MS / 1000} 秒内没有加载完成` : '浏览器没能打开这个页面' };
          } finally {
            await page.close().catch(() => {});
          }
        },
        async close() {
          signal.removeEventListener('abort', stop);
          await browser.close().catch(() => {});
        },
      };
    },
  };
}
