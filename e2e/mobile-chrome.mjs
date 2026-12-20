// node e2e/edge-audit.mjs --page <预览首页> --screens e2e/mobile-chrome.mjs --widths 320,390,430
// 使用可访问目标页的测试账号。只打开菜单，绝不提交表单或创建客户端。
import assert from 'node:assert/strict';

export const mobileChecks = [
  ['/', '.map-home'],
  ['/pr-review', 'nav [aria-label="PR 审查快捷操作"]', '添加 PR'],
  ['/mcp-console', '.mcp-tabs', '接入客户端'],
  ['/showcase', '[data-tour-id="showcase-search"]'],
  ['/admin-web-pages', 'select[aria-label="排序"]'],
  ['/web-pages', 'main input[type="text"], main input[type="search"], main input[placeholder]'],
  ['/team-activity', 'main select[aria-label="时间范围"]'],
  ['/logs', 'main [aria-label="日志视图"]'],
];

export async function checkChrome(page, path, action) {
  const nav = page.getByRole('navigation', { name: '主导航' });
  await nav.waitFor({ state: 'visible' });
  const buttons = nav.locator('button:visible');
  assert.equal(await buttons.count(), 5, path + ' 底栏入口缺失或重复');
  assert.equal(new URL(page.url()).pathname, path, '入口被重定向');
  const failures = await page.evaluate(() => {
    const errors = [];
    const rect = el => el.getBoundingClientRect();
    const dock = document.querySelector('nav.mobile-dock');
    const main = document.querySelector('main');
    if (main && rect(main).bottom > rect(dock).top + 1) errors.push('滚动区伸到底栏下方');
    for (const node of [document.documentElement, main]) {
      if (node && node.scrollWidth > node.clientWidth + 1) errors.push('页面横向溢出');
    }
    const selectors = [
      '.mobile-dock button', 'header.entry-shell-chrome button', '.mcp-tabs button',
      '[aria-label="筛选与管理"]', '[data-tour-id="showcase-tabs"] button',
    ];
    for (const button of document.querySelectorAll(selectors.join(','))) {
      const b = rect(button);
      if (!b.width || !b.height || getComputedStyle(button).visibility === 'hidden') continue;
      const label = button.getAttribute('aria-label') || button.innerText.trim();
      const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      if (b.left < -1 || b.right > innerWidth + 1 || b.bottom > innerHeight + 1 ||
          (!dock.contains(button) && b.bottom > rect(dock).top + 1) ||
          (!button.disabled && !button.contains(hit))) errors.push(label + ' 被裁切或遮挡');
      if (dock.contains(button) && (b.width < 44 || b.height < 44)) errors.push(label + ' 热区不足');
    }
    const tabs = document.querySelector('[data-tour-id="showcase-tabs"]');
    if (tabs && rect(tabs).height > 64) errors.push('作品分类或教程另占一排');
    return errors;
  });
  assert.deepEqual(failures, [], path + ' ' + failures.join('、'));
  if (action) {
    await nav.locator('.mobile-create-trigger:visible').tap();
    const dialog = page.getByRole('dialog').last();
    const entry = dialog.getByRole('button', { name: action, exact: true });
    await entry.waitFor({ state: 'visible' });
    assert.equal(await entry.count(), 1);
    await entry.tap({ trial: true });
    await dialog.getByRole('button', { name: '关闭', exact: true }).tap();
    await dialog.waitFor({ state: 'hidden' });
  }
}

export async function screens({ page, width, url, check }) {
  assert(width < 768, '请指定手机宽度');
  for (const [path, ready, action] of mobileChecks) {
    await page.goto(new URL(path, url).href, { waitUntil: 'domcontentloaded' });
    await page.locator(ready).first().waitFor({ state: 'visible' });
    await page.evaluate(() => document.fonts.ready);
    await checkChrome(page, path, action);
    await check(path, { scope: '.mobile-dock, header.entry-shell-chrome', states: ['静止'] });
  }
}
