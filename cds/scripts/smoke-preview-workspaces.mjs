import assert from 'node:assert/strict';
import { chromium, devices } from 'playwright';

const base = new URL(process.argv[2]);
const demo = 'preview-demo';
const projectPath = `/api/projects/${demo}`;
const planningLabel = '预览导航与加载反馈（演示）';
const designLabel = '工作区导航（演示稿）';
const browser = await chromium.launch({ executablePath: process.env.CDS_CHROMIUM_PATH });

async function menu(page, name, mobile) {
  if (mobile) {
    await page.getByRole('button', { name: '打开导航菜单' }).tap();
    await page.waitForFunction(() =>
      (document.querySelector('.cds-mobile-drawer.is-open .cds-mobile-drawer-panel')?.getBoundingClientRect().left ?? -1) >= -0.5);
  }
  const link = page.getByRole('link', { name, exact: true }).filter({ visible: true });
  await (mobile ? link.tap() : link.click());
}

async function workspace(page, name, endpoint, ready, mobile) {
  const response = page.waitForResponse(result => result.request().method() === 'GET'
    && new URL(result.url()).pathname === projectPath + '/' + endpoint, { timeout: 15_000 });
  await menu(page, name, mobile);
  const result = await response;
  assert.equal(result.status(), 200, `${name}菜单进入后读取工作区失败（HTTP ${result.status()}）`);
  assert.equal((await result.json()).projectId, demo);
  await ready.waitFor({ state: 'visible', timeout: 10_000 });
  assert.equal(await page.locator('main [role=alert]:visible').count(), 0, `${name}主路径出现用户可见错误`);
}

try {
  for (const mobile of [false, true]) {
    const context = await browser.newContext(mobile ? { ...devices['Pixel 7'] } : { viewport: { width: 1440, height: 900 } });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(12_000);
      await page.goto(new URL('/project-list', base).href);
      const projects = await context.request.get(new URL('/api/projects', base).href);
      assert.equal(projects.status(), 200);
      const { workspaceDemoProjectId, projects: options } = await projects.json();

      const decision = page.getByRole('button', { name: planningLabel });
      await workspace(page, '工程规划', 'planning', decision, mobile);
      assert.equal(workspaceDemoProjectId, demo, '项目列表和工作区必须声明同一个可读演示项目');
      assert.deepEqual(await page.getByRole('combobox', { name: '选择项目' }).locator('option').evaluateAll(rows =>
        rows.map(option => [option.value, option.disabled, option.selected])),
        [['', true, false], [demo, false, true]], '工程规划仅应列出禁用的占位项与当前会话可读的演示项目');
      await (mobile ? decision.tap() : decision.click());
      const record = page.getByRole('dialog', { name: planningLabel });
      await record.getByText('为什么这样定', { exact: true }).waitFor();
      await record.getByRole('button', { name: '关闭', exact: true }).click();
      await record.waitFor({ state: 'hidden' });

      const draft = page.getByRole('link', { name: designLabel, exact: true });
      await workspace(page, '设计', 'design', draft, mobile);
      const detail = page.waitForResponse(result => {
        const url = new URL(result.url());
        return url.pathname === projectPath + '/design' && url.searchParams.has('designId');
      }, { timeout: 12_000 });
      await (mobile ? draft.tap() : draft.click());
      assert.equal((await detail).status(), 200, '演示稿详情不可读');
      await page.getByRole('heading', { name: designLabel, exact: true }).waitFor({ state: 'visible' });
      await page.getByRole('region', { name: '设计说明' }).getByText('从项目列表进入工作区，加载结束后显示可阅读的正文。').waitFor();
      assert.equal(await page.locator('main [role=alert]:visible').count(), 0, '稿件详情出现用户可见错误');

      if (!mobile) {
        const other = options.find(project => project.id !== demo);
        assert.ok(other, '预览镜像应保留用来校验隔离的其他样本项目');
        const deniedPath = `/api/projects/${encodeURIComponent(other.id)}`;
        for (const endpoint of ['planning', 'design']) {
          const denied = await context.request.get(new URL(`${deniedPath}/${endpoint}`, base).href);
          assert.equal(denied.status(), 404, `匿名会话可以读取其他项目的 ${endpoint}`);
          const write = await context.request.post(new URL(`${projectPath}/${endpoint}/commands`, base).href, { data: {} });
          assert.equal(write.status(), 404, `只读演示项目接受了 ${endpoint} 写请求`);
        }
        const unknownDraft = await context.request.get(new URL(projectPath + '/design?designId=DSN-missing', base).href);
        assert.equal(unknownDraft.status(), 404, '未知稿件回退成了成功的稿件库');
      }
      console.log(`隔离预览 ${mobile ? '手机' : '桌面'}通过，决策回顾和设计稿件详情无页面错误`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
}
