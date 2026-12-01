import { expect, test } from '@playwright/test';

const tree = { id: 'test-tree', title: '涌现生成回归', nodeCount: 3, updatedAt: '2026-12-01T00:00:00Z' };

function node(id: string, title: string, parentId: string | null, dimension = 1) {
  return {
    id, title, parentId, dimension, treeId: tree.id,
    parentIds: parentId ? [parentId] : [], nodeType: parentId ? 'capability' : 'seed',
    description: '从种子内容继续探索', status: 'idea', valueScore: 4, difficultyScore: 2,
    groundingContent: '', tags: [], bridgeAssumptions: [], missingCapabilities: [],
  };
}

function generationStream(generatedNode: ReturnType<typeof node>) {
  return {
    contentType: 'text/event-stream',
    body: [
      'event: stage\ndata: {"message":"正在生成"}\n\n',
      `event: node\ndata: ${JSON.stringify(generatedNode)}\n\n`,
      'event: done\ndata: {"totalNew":1}\n\n',
    ].join(''),
  };
}

// 隔离浏览器回归：复用真实页面和点击事件，登录与生成接口使用测试数据。
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    sessionStorage.setItem('emergence.intro.seen', '1');
    localStorage.setItem('prd-admin-auth', JSON.stringify({ state: {
      isAuthenticated: true,
      user: { userId: 'test-user', username: 'test-user', displayName: '回归用户', role: 'ADMIN' },
      token: 'test-token', permissions: ['access', 'emergence-agent.use'], permissionsLoaded: true,
      isRoot: false, menuCatalog: [], menuCatalogLoaded: true,
    }, version: 0 }));
  });
  await page.route('**/api/**', async route => {
    const path = new URL(route.request().url()).pathname;
    let data: unknown = { items: [], total: 0 };
    if (path === '/api/authz/me') data = { effectivePermissions: ['access', 'emergence-agent.use'], menuCatalog: [] };
    if (path === '/api/emergence/trees') data = { items: [tree], total: 1 };
    if (path === `/api/emergence/trees/${tree.id}`) {
      data = { tree, nodes: [node('seed', '种子节点', null), node('child', '第二层节点', 'seed'), node('sibling', '另一条分支', 'seed')] };
    }
    await route.fulfill({ json: { success: true, data, error: null } });
  });
  await page.goto('/emergence');
  await page.getByRole('heading', { name: tree.title }).click();
  await expect(page.getByText('种子节点', { exact: true })).toBeVisible();
});

for (const { name, dimension, query } of [
  { name: '二维涌现', dimension: 2, query: '' },
  { name: '三维幻想', dimension: 3, query: '?fantasy=true' },
]) {
  test(`点击${name}发送生成请求并展示结果`, async ({ page }) => {
    const endpoint = `/api/emergence/trees/${tree.id}/emerge${query}`;
    const title = `${name}生成结果`;
    await page.route(url => url.pathname + url.search === endpoint, route => {
      expect(route.request().postDataJSON()).toEqual({});
      return route.fulfill(generationStream(node('combination', title, 'child', dimension)));
    });
    const trigger = page.getByRole('button', { name: '涌现', exact: true });
    const option = page.getByRole('button', { name: new RegExp(`^${name}`) });

    await trigger.click();
    await expect(option).toBeVisible();
    const bounds = await option.boundingBox();
    expect(bounds!.x).toBeGreaterThanOrEqual(0);
    expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(page.viewportSize()!.width);
    await page.keyboard.press('Escape');
    await expect(option).toBeHidden();

    await trigger.click();
    await page.getByText(tree.title, { exact: true }).click();
    await expect(option).toBeHidden();

    await trigger.click();
    await Promise.all([
      page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith(endpoint), { timeout: 5_000 }),
      option.click(),
    ]);
    await expect(page.getByText(title, { exact: true })).toBeVisible();
  });
}

test('第二层继续探索失败时提示重试，重试后生成第三层', async ({ page }) => {
  let attempts = 0;
  await page.route('**/api/emergence/nodes/child/explore', route => {
    expect(route.request().method()).toBe('POST');
    expect(route.request().postDataJSON()).toEqual({});
    attempts += 1;
    return attempts === 1
      ? route.fulfill({ status: 503 })
      : route.fulfill(generationStream(node('grandchild', '第三层节点', 'child')));
  });
  const explore = page.locator('.react-flow__node[data-id="child"]').getByRole('button', { name: '探索', exact: true });
  await explore.click();
  await expect(page.getByText('探索失败', { exact: true })).toBeVisible();
  await expect(page.getByText(/服务暂时不可用.*重试/)).toBeVisible();

  await explore.click();
  await expect(page.getByText('第三层节点', { exact: true })).toBeVisible();
  await expect(page.locator('.react-flow__edge[data-testid="rf__edge-child->grandchild"]')).toHaveCount(1);
  expect(attempts).toBe(2);
});

test('停止三维涌现后可以继续探索下一层', async ({ page }) => {
  const endpoint = `/api/emergence/trees/${tree.id}/emerge?fantasy=true`;
  let releaseEmerge = () => {};
  const pendingEmerge = new Promise<void>(resolve => { releaseEmerge = resolve; });
  await page.route(url => url.pathname + url.search === endpoint, async route => {
    await pendingEmerge;
    await route.abort().catch(() => {});
  });
  await page.route('**/api/emergence/nodes/child/explore', route =>
    route.fulfill(generationStream(node('grandchild', '第三层节点', 'child'))));

  try {
    await page.getByRole('button', { name: '涌现', exact: true }).click();
    await Promise.all([
      page.waitForRequest(req => req.method() === 'POST' && req.url().endsWith(endpoint), { timeout: 5_000 }),
      page.getByRole('button', { name: /^三维幻想/ }).click(),
    ]);
    const stop = page.getByRole('button', { name: '停止', exact: true });
    await stop.click();
    await expect(stop).toBeHidden();

    const child = page.locator('.react-flow__node[data-id="child"]');
    await child.getByRole('button', { name: '探索', exact: true }).click();
    await expect(page.getByText('第三层节点', { exact: true })).toBeVisible();
  } finally {
    releaseEmerge();
  }
});
