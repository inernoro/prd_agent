import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { MOBILE_APPS, MOBILE_CREATE, MOBILE_CREATION_APPS, mobileCreationTools } from '@/lib/mobileEntries';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(src, file), 'utf8');
const routes = read('app/App.tsx') + read('app/navRegistry.tsx');

/** 手机常用功能：首页图标一下到，底部「+」两下就能开始做（R-25）。 */
describe('手机入口', () => {
  it('每个入口都有真实页面，而且手机上能用', () => {
    for (const { title, route } of [...MOBILE_APPS, ...MOBILE_CREATION_APPS, ...MOBILE_CREATE]) {
      const pathname = route.split('?')[0];
      expect(new RegExp(`path(=|: )['"]/?${pathname.slice(1)}['"]`).test(routes), `${title} ${pathname}`).toBe(true);
      expect(resolveMobileCompat(pathname)?.level, title).not.toBe('pc-only');
    }
  });

  it('手机首页和百宝箱共享授权与直达入口，底部传网页继续新建', () => {
    const visible = (permissions: string[], root = false) =>
      mobileCreationTools(BUILTIN_TOOLS, permissions, root).map(({ app, tool }) => {
        expect(tool).toMatchObject({ routePath: app.route, name: app.title, agentKey: app.key });
        return app.route;
      });
    expect(visible([])).toEqual([]);
    expect(visible(['access'])).toEqual(['/quick-creation-agent']);
    expect(visible(['web-pages.read'])).toEqual(['/web-pages']);
    expect(visible(['access', 'web-pages.read'])).toEqual(['/quick-creation-agent', '/web-pages']);
    expect(visible([], true)).toEqual(visible(['super']));
    expect(visible([], true)).toHaveLength(2);
    expect(MOBILE_CREATE.find((app) => app.key === 'web')?.route).toBe('/web-pages?new=1');
  });

  it('两处都刚好两行，不重复', () => {
    for (const list of [MOBILE_APPS, MOBILE_CREATE]) {
      expect(list).toHaveLength(8);
      expect(new Set(list.map((item) => item.key)).size).toBe(8);
    }
  });

  it('「+」里带参数的落地，目标页真的会用掉它', () => {
    const consumers: Record<string, [string, string]> = {
      'quickRecord=1': ['pages/document-store/documentStoreDeepLink.ts', "QUICK_RECORD_QUERY_PARAM = 'quickRecord'"],
      'quickDoc=1': ['pages/document-store/documentStoreDeepLink.ts', "QUICK_DOC_QUERY_PARAM = 'quickDoc'"],
      'action=submit': ['pages/defect-agent/defectDeepLink.ts', "get('action') === 'submit'"],
      'tab=dailyLog': ['pages/report-agent/ReportAgentPage.tsx', "requestedTab === 'dailyLog'"],
      '/literary-agent?new=1': ['pages/literary-agent/LiteraryAgentWorkspaceListPage.tsx', "useOneShotParam('new'"],
      '/web-pages?new=1': ['pages/WebPagesPage.tsx', "useOneShotParam('new'"],
    };
    for (const { title, route } of MOBILE_CREATE.filter((item) => item.route.includes('?'))) {
      const consumer = consumers[route.split('?')[1]] ?? consumers[route];
      expect(consumer, title).toBeTruthy();
      expect(read(consumer[0]), title).toContain(consumer[1]);
    }
  });
});
