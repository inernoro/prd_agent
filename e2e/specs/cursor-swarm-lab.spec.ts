import { devices, expect, test } from '@playwright/test';

const lab = '/_dev/cursor-swarm';

test('视频进度入场默认静止，可跳过和慢放重播', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.goto(lab);
  const canvas = page.frameLocator('iframe[title="快速创作视频进度"]');
  const building = canvas.locator('html[data-agent-build-run="building"]');
  const play = page.getByRole('button', { name: '播放入场' });
  const replay = page.getByRole('button', { name: '重播' });

  await expect(canvas.getByRole('heading', { name: '架构决策记录' })).toBeVisible();
  await expect(canvas.locator('[data-qc="stage-title"]')).toHaveText('正在绘制');
  await expect(building).toHaveCount(0);
  await play.click();
  await expect(building).toHaveCount(1);
  await expect(canvas.locator('.agent-build-agent')).toHaveCount(6);
  await expect(canvas.locator('.agent-build-hud')).toBeHidden();
  await page.getByRole('button', { name: '跳过' }).click();
  await expect(building).toHaveCount(0);

  const process = canvas.locator('[data-qc="process-toggle"]');
  await process.click();
  await expect(process).toHaveAttribute('aria-expanded', 'true');
  await page.getByLabel('速度').selectOption('slow');
  await replay.click();
  await expect(building).toHaveCount(1);
  await page.getByRole('button', { name: '跳过' }).focus();
  await page.keyboard.press('Escape');
  await expect(replay).toBeEnabled();
  await expect(building).toHaveCount(0);

  await replay.click();
  await expect(building).toHaveCount(1);
  const bounds = await page.locator('iframe').boundingBox();
  expect(bounds).not.toBeNull();
  await page.mouse.click(bounds!.x + 10, bounds!.y + 10);
  await expect(replay).toBeEnabled();
  await expect(canvas.locator('.agent-build-stage')).toHaveCount(0);
});

test('手机系统减少动态效果时直接展示可操作的进度页', async ({ browser }, testInfo) => {
  const context = await browser.newContext({ ...devices['iPhone 13'], reducedMotion: 'reduce', baseURL: testInfo.project.use.baseURL });
  try {
    const page = await context.newPage();
    await page.goto(lab);
    const canvas = page.frameLocator('iframe[title="快速创作视频进度"]');
    await expect(page.getByLabel('减少动态效果')).toBeChecked();
    await expect(page.getByRole('button', { name: '播放入场' })).toBeDisabled();
    await expect(canvas.getByRole('heading', { name: '架构决策记录' })).toBeVisible();
    await expect(canvas.locator('html[data-agent-build-run]')).toHaveCount(0);
    const process = canvas.locator('[data-qc="process-toggle"]');
    await process.tap();
    await expect(process).toHaveAttribute('aria-expanded', 'true');
  } finally {
    await context.close();
  }
});
