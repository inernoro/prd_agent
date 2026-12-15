import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright';
import { expect, it } from 'vitest';

it('详情各区独立就绪，切换会话丢弃旧读，版本只在所有者查看部署时读取和轮询', async () => {
  const bundle = await build({
    stdin: {
      resolveDir: path.resolve('web'), loader: 'tsx',
      contents: `
        import { createRoot } from 'react-dom/client';
        import { MemoryRouter } from 'react-router-dom';
        import { ConsoleAuthContext } from './src/lib/consoleAuthContext';
        import { BranchDetailDrawer } from './src/components/BranchDetailDrawer';
        const root = createRoot(document.getElementById('root'));
        window.show = (id, owner) => root.render(
          <MemoryRouter>
            <ConsoleAuthContext.Provider value={{status:{enabled:true,user:{isSystemOwner:owner}},pending:false}}>
              <BranchDetailDrawer open projectId="p" branchId={id} previewMode="multi" onClose={()=>{}} />
            </ConsoleAuthContext.Provider>
          </MemoryRouter>);
        window.show('a', true);
      `,
    },
    alias: { '@': path.resolve('web/src') },
    define: { 'process.env.NODE_ENV': '"production"', 'import.meta.env': '{}' },
    loader: { '.css': 'empty', '.svg': 'dataurl' }, jsx: 'automatic', bundle: true, write: false,
  });
  const browser = await chromium.launch(process.env.CDS_CHROMIUM_PATH
    ? { executablePath: process.env.CDS_CHROMIUM_PATH } : { channel: 'chrome' });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(8_000);
    const errors: string[] = [];
    const calls: string[] = [];
    const now = new Date().toISOString();
    let failing = false;
    let runs = 0;
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', async route => {
      const { pathname, searchParams } = new URL(route.request().url());
      if (pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<div id="root"></div><script src="/fixture.js"></script>' });
      if (pathname === '/fixture.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: bundle.outputFiles[0].text });
      calls.push(pathname);
      const branchId = searchParams.get('branch');
      const respond = (json: unknown, status = 200) => route.fulfill({ status, json });
      if (pathname === '/api/branches') return respond({ branches: [{ id: branchId, branch: 'branch-' + branchId,
        projectId: 'p', status: 'running', services: {}, createdAt: now, currentVersionId: 'v-' + branchId }] });
      // 保持请求在途，直到关闭总览或切换分支。不能阻塞其它区块或堆叠轮询。
      if (pathname.endsWith('/subdomain-aliases')) return;
      if (pathname === '/api/deployment-versions') {
        if (branchId === 'a') return;
        if (failing) return respond({ error: 'unavailable' }, 503);
        return respond({ versions: [{ id: 'v-' + branchId, profiles: [{ reusable: true }], createdAt: now, commitSha: 'abcdef0' }] });
      }
      if (pathname === '/api/deployment-runs') return respond({ runs: [{ id: 'run-' + branchId + '-' + (++runs),
        branchId, projectId: 'p', trigger: 'manual', status: 'running', eventCount: 1, startedAt: now, updatedAt: now }] });
      if (pathname.endsWith('/service-graph')) return respond({ graph: { nodes: [], edges: [] } });
      if (pathname.endsWith('/activity-logs')) return respond({ logs: [{ id: 'log', type: 'deploy', note: 'activity visible', at: now }] });
      if (pathname.endsWith('/logs')) return respond({ logs: [] });
      if (pathname.endsWith('/profile-overrides')) return respond({ profiles: [] });
      if (pathname.endsWith('/resources')) return respond({ resources: [] });
      return respond({ services: [] });
    });
    const tab = (name: string) => page.locator('.cds-branch-detail-tabs').getByRole('button', { name, exact: true }).click();
    const show = (id: string, owner: boolean) => page.evaluate(([id, owner]) => {
      (window as unknown as { show: (id: string, owner: boolean) => void }).show(id, owner);
    }, [id, owner] as const);
    await page.goto('http://127.0.0.1/');
    await page.getByText('branch-a', { exact: true }).first().waitFor();
    await page.getByText('正在读取入口', { exact: true }).waitFor();
    expect(await page.getByText('尚无入口').count()).toBe(0);
    await tab('日志');
    await page.getByText('activity visible').waitFor();
    expect(calls).toContain('/api/branches/a/subdomain-aliases');
    expect(calls.some(url => /deployment-(versions|runs)|resources$|profile-overrides$/.test(url))).toBe(false);
    await tab('部署与版本');
    await page.getByTitle(/^run-a-/).waitFor();
    await expect.poll(() => runs, { timeout: 8_000 }).toBeGreaterThanOrEqual(2);
    expect(calls.filter(url => url === '/api/deployment-versions')).toHaveLength(1);
    expect(await page.getByText(/还没有构建记录/).count()).toBe(0);
    await show('b', true);
    await page.getByText('branch-b', { exact: true }).first().waitFor();
    await tab('部署与版本');
    const deploy = page.getByRole('button', { name: '重新部署此版本' });
    await deploy.waitFor();
    expect(await deploy.isEnabled()).toBe(true);
    expect(await page.getByTitle(/^run-a/).count()).toBe(0);
    failing = true;
    await page.getByText(/版本记录读取失败/).waitFor();
    expect(await deploy.isDisabled()).toBe(true);
    failing = false;
    await page.getByRole('button', { name: '重试读取' }).click();
    await expect.poll(() => deploy.isEnabled()).toBe(true);
    const offset = calls.length;
    await show('c', false);
    await page.getByText('branch-c', { exact: true }).first().waitFor();
    await tab('部署与版本');
    await page.getByTitle(/^run-c/).waitFor();
    await page.getByText(/不可变部署版本仅系统所有者可用/).waitFor();
    await tab('数据存储');
    await expect.poll(() => calls.slice(offset)).toContain('/api/branches/c/resources');
    expect(calls.slice(offset)).not.toContain('/api/deployment-versions');
    expect(errors).toEqual([]);
  } finally {
    await browser.close();
  }
}, 45_000);
