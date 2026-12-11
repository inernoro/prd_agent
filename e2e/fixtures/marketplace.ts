import type { Page } from '@playwright/test';

/** 隔离的组件验收数据；全部 API 被截获，不创建真实 Key、不下载生产文件。 */
export async function installMarketplaceFixture(page: Page) {
  const titles = ['语雀操作技能', 'goal-pipeline-board', 'monthly-report', '健康检查 SKILL', 'html-ppt-skill',
    'document-expression-optimizer', 'findmapskills · 海鲜市场操作技能', 'pm-starter · 产品经理入门套装',
    'dev-starter · 开发入门套装', 'qa-starter · 测试与验收入门套装', 'acceptance-checklist · 真人验收清单',
    'conflict-resolution · Git 冲突解决'];
  const items = Array.from({ length: 24 }, (_, i) => ({
    id: `fixture-skill-${i}`, title: `${titles[i % titles.length]}${i >= titles.length ? ' · 进阶' : ''}`,
    description: '按仓库实际约定完成任务，支持检查、交付与结果验证。',
    version: i === 1 ? 'v2.0.0' : i === 2 ? null : '1.0.0', iconEmoji: '', coverImageUrl: null, previewUrl: null,
    ownerUserId: i % 3 === 0 ? 'official' : i % 4 === 0 ? 'fixture-viewer' : 'fixture-author', ownerUserName: i % 3 === 0 ? '官方' : '技能作者',
    tags: i % 2 === 0 ? ['工具', '开发'] : ['分析', '文档'],
    roles: i % 3 === 0 ? ['pm'] : ['dev'], forkCount: i, downloadCount: i, shareCount: 0,
    favoriteCount: i % 5 === 0 && i % 3 !== 0 ? 1 : 0, isFavoritedByCurrentUser: i % 5 === 0 && i % 3 !== 0, hasSkillMd: true,
    zipUrl: '', zipSizeBytes: 0, originalFileName: 'fixture.zip',
    createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-11-03T00:00:00Z', contentUpdatedAt: '2026-11-03T00:00:00Z' as string | null,
  }));
  const projectNames = new Map<string, Set<string>>();
  const emptyZip = Buffer.from([0x50, 0x4b, 0x05, 0x06, ...Array(18).fill(0)]);
  await page.addInitScript(() => localStorage.setItem('prd-admin-auth', JSON.stringify({
    state: { isAuthenticated: true, user: { userId: 'fixture-viewer', username: 'fixture-viewer', role: 'ADMIN' },
      token: 'fixture-not-a-real-token', isRoot: true, permissions: ['access'], permissionsLoaded: true,
      menuCatalog: [], menuCatalogLoaded: true }, version: 0,
  })));
  await page.route('**/api/**', async route => {
    const url = new URL(route.request().url());
    let data: unknown = { items: [], total: 0, tags: [], folders: [], teams: [] };
    if (url.pathname === '/api/authz/me') data = { userId: 'fixture-viewer', isRoot: true, effectivePermissions: ['access'], menuCatalog: [] };
    else if (url.pathname.includes('/changelog/')) data = { fragments: [], releases: [], items: [], dataSourceAvailable: false, hasMore: false };
    else if (url.pathname === '/api/official-skills/bundles') data = { roleLabels: { pm: '产品经理', dev: '开发', qa: '测试与验收' } };
    else if (url.pathname === '/api/marketplace/skills/tags') data = { tags: [{ tag: '工具', count: 12 }, { tag: '分析', count: 12 }] };
    else if (url.pathname === '/api/marketplace/skills') {
      const scope = url.searchParams.get('scope');
      const visible = items.filter(item => scope === 'mine' ? item.ownerUserId === 'fixture-viewer' : scope === 'favorites' ? item.isFavoritedByCurrentUser : true);
      data = { items: visible, total: visible.length, projectCounts: Object.fromEntries([...projectNames].map(([id, names]) => [id, names.size])) };
    }
    else if (url.pathname.endsWith('/fork') && url.pathname.startsWith('/api/marketplace/skills/')) {
      const item = items.find(item => url.pathname.includes(`/${item.id}/`))!;
      data = { item, downloadUrl: `data:application/zip;base64,${emptyZip.toString('base64')}`,
        projectDownloadUrl: `/api/open/marketplace/skills/${item.id}/download`, fileName: item.originalFileName };
    }
    else if (url.pathname.startsWith('/api/open/marketplace/skills/') && url.pathname.endsWith('/download')) {
      const item = items.find(item => url.pathname.includes(`/${item.id}/`))!;
      const project = route.request().headers()['x-marketplace-project'];
      if (project) {
        const names = projectNames.get(item.id) ?? new Set<string>();
        names.add(decodeURIComponent(project));
        projectNames.set(item.id, names);
      }
      await route.fulfill({ status: 200, contentType: 'application/zip', body: emptyZip });
      return;
    }
    else if (url.pathname.endsWith('/projects')) {
      const item = items.find(item => url.pathname.includes(`/${item.id}/`))!;
      data = { items: Array.from(projectNames.get(item.id) ?? [], projectName => ({
        projectName, version: item.version, lastDownloadedAt: item.contentUpdatedAt,
      })), hasMore: false };
    }
    else if (url.pathname === '/api/agent-api-keys') data = route.request().method() === 'POST'
      ? { apiKey: 'fixture-only-non-secret-key', item: {} }
      : { items: [], allowedScopes: ['marketplace.skills:read'] };
    else if (/\/(?:unfavorite|favorite)$/.test(url.pathname)) {
      const item = items.find(item => url.pathname.includes(`/${item.id}/`))!;
      item.isFavoritedByCurrentUser = !url.pathname.endsWith('/unfavorite');
      item.favoriteCount = item.isFavoritedByCurrentUser ? 1 : 0;
      data = { item };
    }
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data, error: null }) });
  });
  return items;
}
