import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { resolveMobileCompat } from '@/lib/mobileCompatibility';
import { HOME_APPS, MOBILE_APPS, MOBILE_CREATE, resolveHomeApps } from '@/lib/mobileEntries';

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

  it('山野手作图标的主体在高分屏直接绘制矢量，避免 WebKit 把整组投影和前景一起放大', () => {
    const icons = import.meta.glob<string>('../assets/shanye/*.svg', { eager: true, query: '?raw', import: 'default' });
    expect(Object.keys(icons).length).toBeGreaterThan(0);
    for (const [name, svg] of Object.entries(icons)) {
      expect(svg, name).toMatch(/<svg\b[^>]*\bviewBox=/);
      expect(svg, name).not.toMatch(/<image\b|<(?:g|svg)\b[^>]*\bfilter\s*=/i);
    }
  });

  it('常用应用按选择顺序恢复，排除失效、重复和无权入口', () => {
    const visible = HOME_APPS.filter((app) => app.key !== 'record');
    const keys = ['record', 'my-assets', 'my-assets', 'obsolete', 'report-agent'];
    expect(resolveHomeApps(keys, visible).map((app) => app.key)).toEqual(['my-assets', 'report-agent']);
    expect(resolveHomeApps(null, visible)).toEqual(MOBILE_APPS);
    expect(resolveHomeApps(['record'], visible)).toEqual(MOBILE_APPS);
    expect(resolveHomeApps(visible.map((app) => app.key), visible)).toEqual(visible.slice(0, 8));
    expect(resolveHomeApps([], [])).toEqual([]);
    expect(new Set(HOME_APPS.map((app) => app.key)).size).toBe(HOME_APPS.length);
  });

  it('浏览应用能直达持久对话，可添加到常用且不挤掉默认入口', () => {
    const chat = HOME_APPS.find((app) => app.key === 'chat-agent');
    expect(chat).toMatchObject({ title: '通用对话', route: '/chat' });
    expect(resolveMobileCompat('/chat')?.level).toBe('full');
    expect(resolveHomeApps(['chat-agent'], HOME_APPS)).toEqual([chat]);
    expect(resolveHomeApps(null, HOME_APPS)).toEqual(MOBILE_APPS);
    expect(resolveHomeApps(['chat-agent'], MOBILE_APPS)).not.toContain(chat);
  });

  it('周报和快速记日报直达各自的内容，避免被默认团队页截走', () => {
    expect(HOME_APPS.find((app) => app.key === 'report-agent')?.route).toBe('/report-agent?tab=report');
    expect(MOBILE_CREATE.find((app) => app.key === 'daily-log')?.route).toBe('/report-agent?tab=dailyLog');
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
