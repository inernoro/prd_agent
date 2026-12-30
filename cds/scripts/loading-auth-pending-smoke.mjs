/**
 * 登录状态返回慢时，项目列表的等待轮廓：未知身份不画管理操作；确认过的浏览器从第一帧就画对，身份到达前后不跳动。
 * 三次打开共用一个浏览器上下文，响应全部合成。
 */
import assert from 'node:assert/strict';

const skeleton = 'main .cds-workspace [aria-label="加载项目列表"]';
const actions = `${skeleton} .cds-project-inventory-actions`;
/** 只有确认过的系统所有者才有这个导航，它出现即代表登录状态已经生效。 */
const ownerNav = page => page.locator('a.cds-rail-item[aria-label="CDS 系统设置"]').first();
const memberNav = page => page.locator('a.cds-rail-item[aria-label="发布中心"]').first();

export async function verifyProjectListAuthPending(browser, base) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 940 } });
  try {
    const visit = async owner => {
      let release;
      const auth = new Promise(resolve => { release = resolve; });
      const page = await context.newPage();
      // 页面代码和业务数据始终不返回，整个过程只有登录状态在变。
      await page.route('**/assets/ProjectListPage-*.js', () => {});
      await page.route('**/api/**', async route => {
        if (!new URL(route.request().url()).pathname.endsWith('/api/auth/status')) return;
        await auth;
        await route.fulfill({ json: { authenticated: true, enabled: true, mode: 'basic', user: { id: 'fixture-viewer', name: '合成验收账号', isSystemOwner: owner } } });
      });
      await page.goto(`${base}/project-list`, { waitUntil: 'commit' });
      await page.locator(skeleton).waitFor();
      const read = () => page.locator(skeleton).evaluate(element => ({ html: element.outerHTML, height: element.getBoundingClientRect().height }));
      const pending = await read();
      assert.equal(await memberNav(page).count(), 0, 'unresolved authentication must not expose member navigation');
      assert.equal(await page.locator('.cds-agent-access-entry, .cds-bug-report-entry').count(), 0);
      assert.equal(await ownerNav(page).count(), 0, 'unresolved authentication must not expose owner navigation');
      assert.equal(await page.locator(`${skeleton} button:not([disabled])`).count(), 0, 'the waiting contour must stay inert');
      const arrived = page.waitForResponse(response => response.url().endsWith('/api/auth/status'));
      release();
      await arrived;
      await memberNav(page).waitFor();
      if (owner) await ownerNav(page).waitFor();
      else await page.waitForFunction(selector => !document.querySelector(selector), actions);
      assert.equal(await ownerNav(page).count(), owner ? 1 : 0);
      const resolved = await read();
      assert.equal(await page.locator(actions).count(), owner ? 1 : 0);
      await page.close();
      return { pending, resolved };
    };

    const first = await visit(true);
    assert(!first.pending.html.includes('cds-project-inventory-actions'), 'an unknown viewer must not see management contours');
    const returning = await visit(true);
    assert.deepEqual(returning.pending, returning.resolved, 'a returning owner must keep one contour while authentication resolves');
    await visit(false);
    const member = await visit(false);
    assert.deepEqual(member.pending, member.resolved, 'a returning member must keep one contour while authentication resolves');
  } finally { await context.close(); }
}
