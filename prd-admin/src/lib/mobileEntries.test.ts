import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { HOME_APPS, MOBILE_APPS, MOBILE_CREATE, MOBILE_CREATION_APPS, mobileCreationTools, resolveHomeApps } from '@/lib/mobileEntries';
import { BUILTIN_TOOLS } from '@/stores/toolboxStore';

const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (file: string) => readFileSync(path.join(src, file), 'utf8');
const routes = read('app/App.tsx') + read('app/navRegistry.tsx');

/** 手机常用功能：首页图标一下到，底部「+」两下就能开始做（R-25）。 */
describe('手机入口', () => {
  it('每个入口都有真实页面，而且手机上能用', () => {
    for (const { title, route } of [...HOME_APPS, ...MOBILE_CREATE]) {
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

  it('常用应用按选择顺序恢复，排除失效、重复和无权入口', () => {
    const visible = HOME_APPS.filter((app) => app.key !== 'record');
    const keys = ['record', 'my-assets', 'my-assets', 'obsolete', 'report-agent'];
    expect(resolveHomeApps(keys, visible).map((app) => app.key)).toEqual(['my-assets', 'report-agent']);
    const defaults = [...MOBILE_CREATION_APPS, ...MOBILE_APPS].slice(0, 8);
    expect(resolveHomeApps(null, visible)).toEqual(defaults);
    expect(resolveHomeApps(null, MOBILE_APPS)).toEqual(MOBILE_APPS);
    expect(resolveHomeApps(['record'], visible)).toEqual(defaults);
    expect(resolveHomeApps(visible.map((app) => app.key), visible)).toEqual(visible.slice(0, 8));
    expect(resolveHomeApps([], [])).toEqual([]);
    expect(HOME_APPS).toHaveLength(13);
    expect(new Set(HOME_APPS.map((app) => app.key)).size).toBe(HOME_APPS.length);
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
