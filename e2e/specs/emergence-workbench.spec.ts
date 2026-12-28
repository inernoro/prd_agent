/**
 * 涌现工作台的几条几何约定，用固定数据，不连后端、不调模型：
 * 句子飞到哪就站在哪、选中的卡整个露出来、横滑的行看得出那头还有、竖图封面不裁。
 * 外圈有没有被切掉由 edge-audit 管，不在这里重复。
 */
import { expect, test, type Page } from '@playwright/test';
import { installEmergenceFixture } from '../fixtures/emergence.mjs';

type Box = { l: number; t: number; r: number; b: number };
const id = (name: string) => `[data-testid="${name}"]`;
const overlap = (a: Box, b: Box) => Math.min(a.r, b.r) - Math.max(a.l, b.l) > 1 && Math.min(a.b, b.b) - Math.max(a.t, b.t) > 1;
const apart = (boxes: Box[]) => boxes.flatMap((a, i) => boxes.slice(i + 1).map((b) => overlap(a, b))).every((hit) => !hit);

/** 记下首页那块画布要把每个字送到哪：它去量每个字的时候，量到的就是落点 */
const watchLanding = () => {
  const seen: Record<string, { l: number; t: number; r: number; b: number }> = {}, measure = Range.prototype.getBoundingClientRect;
  (window as unknown as { landing: typeof seen }).landing = seen;
  Range.prototype.getBoundingClientRect = function () {
    const r = measure.call(this), strip = this.startContainer.parentElement?.closest('.emw-strip');
    if (strip && r.width) { const key = strip.querySelector('p')!.textContent!, was = seen[key]; seen[key] = was ? { l: Math.min(was.l, r.left), t: Math.min(was.t, r.top), r: Math.max(was.r, r.right), b: Math.max(was.b, r.bottom) } : { l: r.left, t: r.top, r: r.right, b: r.bottom }; }
    return r;
  };
};
/** 每秒只给 10 帧，标题和句子在不在同一个地方 30 毫秒看一次 */
const watchOverlap = () => {
  const seen = { flew: 0, over: [] as string[] }; let from = 0;
  Object.assign(window, { seen, slow: () => { window.requestAnimationFrame = (f) => window.setTimeout(() => f(performance.now()), 100); window.cancelAnimationFrame = (n) => window.clearTimeout(n); } });
  window.setInterval(() => {
    const title = document.querySelector('.emw-gather-origin'), flying = document.querySelector('.emw[data-flying]');
    if (flying) { from ||= performance.now(); seen.flew = performance.now() - from; }
    if (!title?.textContent || Number(getComputedStyle(title).opacity) < 0.05) return;
    if (flying) seen.over.push('还在飞，标题就出来了');
    const range = document.createRange(); range.selectNodeContents(title);
    const a = range.getBoundingClientRect();
    for (const strip of Array.from(document.querySelectorAll<HTMLElement>('.emw-strip'))) {
      const b = strip.getBoundingClientRect();
      if (Number(strip.style.opacity) >= 0.05 && Math.min(a.right, b.right) > Math.max(a.left, b.left) && Math.min(a.bottom, b.bottom) > Math.max(a.top, b.top)) seen.over.push(`标题压着「${strip.textContent}」`);
    }
  }, 30);
};
/** 页面上的句子现在站在哪。放不下、没站出来的不算 */
const standing = (page: Page) => page.evaluate(() => {
  const core = document.querySelector('.emw-core')!.getBoundingClientRect();
  return { core: { x: core.x + core.width / 2, b: core.bottom }, strips: Array.from(document.querySelectorAll<HTMLElement>('.emw-strip')).filter((e) => e.dataset.out === undefined).map((e) => {
    const p = e.querySelector('p')!, range = document.createRange(); range.selectNodeContents(p);
    const r = range.getBoundingClientRect(); return { text: p.textContent!, opacity: Number(e.style.opacity), l: r.left, t: r.top, r: r.right, b: r.bottom };
  }) };
});
const home = async (page: Page) => { await page.goto('/emergence'); await page.locator(id('compose-launch')).waitFor(); await page.waitForTimeout(600); };
const stands = (at: Awaited<ReturnType<typeof standing>>, phone: boolean) => {
  expect(at.strips.length, '站出来的句子').toBeGreaterThanOrEqual(phone ? 3 : 6);
  expect(apart(at.strips), '句子互不重叠').toBe(true);
  if (phone) return expect(at.strips.every((s) => s.t > at.core.b), '都在太阳下面').toBe(true);
  expect(at.strips.filter((s) => s.r < at.core.x).length, '左边三句').toBe(3);
  expect(at.strips.filter((s) => s.l > at.core.x).length, '右边三句').toBe(3);
};

for (const [name, viewport] of [['桌面', { width: 1440, height: 900 }], ['手机', { width: 390, height: 844 }]] as const) {
  const phone = name === '手机', landed = id(phone ? 'direction-list' : 'direction-map');
  test.describe(`${name}，系统开着减少动态`, () => {
    test.use({ viewport, hasTouch: phone, isMobile: phone, contextOptions: { reducedMotion: 'reduce' } });
    test.beforeEach(async ({ page }) => { await page.addInitScript(watchLanding); await installEmergenceFixture(page, { thinkMs: 9000 }); });

    test('精简输入框用加号选材料，关闭菜单不丢草稿，点「开始涌现」生成方向', async ({ page }) => {
      await home(page);
      const title = page.locator('[data-tour-id="emergence-hero-title"]');
      await expect(title).toBeVisible();
      await expect(title).toHaveText('一念起，万象生。');
      const add = page.getByRole('button', { name: '添加材料' }), question = page.getByTestId('question');
      await expect(page.getByTestId('compose-launch')).toHaveText('开始涌现');
      await question.fill('怎么写？');
      await add.click();
      await expect(page.getByRole('menuitem', { name: '选知识库' })).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(add).toBeFocused();
      await add.click();
      const chooser = page.waitForEvent('filechooser');
      await page.getByRole('menuitem', { name: '上传材料' }).click();
      await (await chooser).setFiles({ name: '空稿.md', mimeType: 'text/markdown', buffer: Buffer.from('') });
      await expect(page.getByTestId('upload-error')).toContainText('空稿.md');
      await threeSources(page);
      await expect(question).toHaveValue('怎么写？');
      await expect(page.getByTestId('suggestion')).toHaveCount(0);
      const sent = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/runs'));
      await page.getByRole('button', { name: '开始涌现', exact: true }).click();
      expect((await sent).postDataJSON()).toMatchObject({ kind: 'launch', focus: '怎么写？' });
      await expect(page.getByTestId('gather-stage')).toBeVisible();
    });

    test('精简输入框保留换行和回车提问', async ({ page }) => {
      await home(page);
      const question = page.getByTestId('question');
      await question.fill('新方案');
      await question.press('Shift+Enter');
      await question.pressSequentially('A');
      await expect(page.getByTestId('ask')).toBeVisible();
      const sent = page.waitForRequest(r => r.method() === 'POST' && r.url().endsWith('/runs'));
      await question.press('Enter');
      expect((await sent).postDataJSON()).toMatchObject({ kind: 'discuss', prompt: '新方案\nA' });
    });

    test('点引用只看原文，点问题原样追问，发送箭头只发草稿，涌现另点文字按钮', async ({ page }) => {
      const writes: { kind: string; prompt?: string; picked?: string[] }[] = [];
      page.on('request', req => {
        if (req.method() === 'POST' && req.url().endsWith('/runs')) writes.push(req.postDataJSON());
      });
      await home(page);
      await page.locator('.emw-recent [data-session="t-talk"]').click();
      const draft = page.getByRole('textbox', { name: '围绕材料提问' }), send = page.getByRole('button', { name: '发送问题' });
      const launch = page.getByRole('button', { name: '开始涌现', exact: true });
      await expect(send).toBeDisabled();
      await expect.poll(() => page.locator('.emw-core').evaluate(core => {
        const star = core.getBoundingClientRect(), log = document.querySelector('.emw-log')!.getBoundingClientRect();
        return star.bottom <= log.top || star.left >= log.right;
      })).toBe(true);
      await draft.fill('怎么改套餐说明？');
      await page.getByTestId('citation').first().click();
      await expect(page.getByTestId('point-quote')).toBeVisible();
      expect(writes).toHaveLength(0);

      const questions = page.getByRole('group', { name: '接着问' }).getByRole('button');
      const second = '客服先问哪一个问题，最能帮用户选对套餐？';
      await expect(questions).toHaveText(['哪项功能最容易让人选错套餐？', second, '怎么验证改版后用户能自己选对？']);
      await expect(page.locator('.emw-answer')).not.toContainText(second);
      if (phone) await questions.nth(1).tap();
      else await questions.nth(1).click();
      await expect(page.getByTestId('answer')).toHaveCount(2);
      expect(writes).toHaveLength(1);
      expect(writes[0]).toMatchObject({ kind: 'discuss', prompt: second });
      await expect(page.locator('.emw-user').last()).toHaveText(second);
      await expect(page.getByTestId('answer').last().getByTestId('follow-up')).toHaveText('如果三个人都要审稿，该选哪个套餐？');
      await expect(draft).toHaveValue('怎么改套餐说明？');
      await page.reload();
      await expect(draft).toHaveValue('怎么改套餐说明？');
      await send.click();
      await expect(page.getByTestId('answer')).toHaveCount(3);
      expect(writes[1]).toMatchObject({ kind: 'discuss', prompt: '怎么改套餐说明？' });
      await expect(draft).toHaveValue('');
      await expect(page.getByTestId('gather-stage')).toHaveCount(0);
      await launch.click();
      await expect(page.getByTestId('gather-stage')).toBeVisible();
      expect(writes.map(w => w.kind)).toEqual(['discuss', 'discuss', 'launch']);
      expect(writes[2].picked).toHaveLength(4);
    });

    test('首页滚动后仍能在星核中心展开星尘', async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: phone ? 480 : 520 });
      await home(page);
      await page.getByTestId('play-motion').click();
      const orbit = page.getByRole('button', { name: '展开星尘' });
      await expect(orbit).toBeVisible({ timeout: 20_000 });
      const fx = page.getByTestId('hero-fx');
      const top = (await fx.boundingBox())!.y;
      await page.locator('.emw-home').evaluate(el => { el.scrollTop = 64; });
      await expect.poll(async () => (await fx.boundingBox())!.y).toBeLessThan(top - 30);
      const center = await fx.evaluate(el => {
        const box = el.getBoundingClientRect(), css = getComputedStyle(el);
        return { x: box.left + parseFloat(css.getPropertyValue('--cx')), y: box.top + parseFloat(css.getPropertyValue('--cy')) };
      });
      const hit = (await orbit.boundingBox())!;
      expect(Math.abs(hit.y + hit.height / 2 - center.y)).toBeLessThan(1);
      await page.mouse.click(center.x, center.y);
      await expect(orbit).toHaveAttribute('aria-pressed', 'true');
    });

    test('点过「播放动效」就整页照常动，字飞到句子站着的地方', async ({ page }) => {
      await home(page);
      await expect(page.locator('body')).toHaveAttribute('data-emw-motion', 'still');
      await page.locator(id('play-motion')).click();
      await expect(page.locator('body')).toHaveAttribute('data-emw-motion', 'on');
      await expect(page.locator(`${id('hero-fx')}[data-ready]:not([data-still])`)).toBeAttached({ timeout: 20_000 });
      await page.locator(id('compose-launch')).click();
      await expect(page.locator(`.emw[data-flying] ${id('gather-stage')}`)).toBeAttached();
      await expect.poll(async () => (await standing(page)).strips.filter((s) => s.opacity > 0.95).length, { timeout: 20_000 }).toBeGreaterThanOrEqual(phone ? 3 : 6);
      await expect(async () => stands(await standing(page), phone)).toPass({ timeout: 2000 });
      const at = await standing(page), aim = await page.evaluate(() => (window as unknown as { landing: Record<string, Box> }).landing);
      for (const s of at.strips) {
        expect(aim[s.text], `「${s.text}」有落点`).toBeTruthy();
        for (const side of ['l', 't'] as const) expect(Math.abs(aim[s.text][side] - s[side]), `「${s.text}」的落点和站的地方一致`).toBeLessThan(4);
      }
      /* 模型还在想，站好的句子就开始往太阳里汇 */
      await expect.poll(() => page.evaluate(() => document.querySelector<HTMLElement>('.emw-gather')?.dataset.phase === 'pick' && Number(document.querySelector<HTMLElement>('.emw-strip')!.style.opacity) < 0.2), { timeout: 8000, intervals: [50] }).toBe(true);
      await expect(page.locator(landed)).toBeVisible({ timeout: 40_000 });
    });

    test('没点就都静着，句子也站对位置，写方向时不留淡字', async ({ page }) => {
      await home(page);
      await page.locator(id('compose-launch')).click();
      await page.locator(id('gather-stage')).waitFor();
      await expect.poll(async () => (await standing(page)).strips.every((s) => s.opacity > 0.95)).toBe(true);
      await expect(async () => stands(await standing(page), phone)).toPass({ timeout: 5000 });
      await expect(page.locator('.emw[data-flying]')).toHaveCount(0);
      expect(await page.evaluate(() => Array.from(document.querySelectorAll('.emw, .emw *')).flatMap((e) => e.getAnimations()).filter((a) => Number(a.effect?.getComputedTiming().duration) > 50).length), '没有在动的').toBe(0);
      await expect(page.locator(`${id('gather-stage')}:is([data-phase=origin], [data-phase=spread])`)).toBeAttached({ timeout: 30_000 });
      await expect.poll(async () => (await standing(page)).strips.every((s) => s.opacity === 0), { timeout: 700, intervals: [60] }).toBe(true);
      await expect(page.locator(landed)).toBeVisible({ timeout: 40_000 });
    });
  });
}

for (const [name, viewport] of [['桌面', { width: 1440, height: 900 }], ['手机', { width: 390, height: 844 }]] as const) test.describe(`${name}，每秒只有 10 帧`, () => {
  const phone = name === '手机';
  test.use({ viewport, hasTouch: phone, isMobile: phone });
  test('句子两秒左右就到，模型写得再快，标题也等句子收完才出来', async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem('emergence-hero-motion', 'on'));
    await page.addInitScript(watchOverlap);
    await installEmergenceFixture(page, { thinkMs: 600 });
    await page.goto('/emergence');
    await expect(page.locator(`${id('hero-fx')}[data-ready]`)).toBeAttached({ timeout: 20_000 });
    await page.evaluate(() => (window as unknown as { slow(): void }).slow());
    await page.locator(id('compose-launch')).click();
    await expect(page.locator('.emw[data-flying]')).toBeAttached();
    await expect(page.locator('.emw-gather-origin[data-on]')).toBeVisible({ timeout: 8000 });
    await expect(page.locator(id(phone ? 'direction-list' : 'direction-map'))).toBeVisible({ timeout: 40_000 });
    const seen = await page.evaluate(() => (window as unknown as { seen: { flew: number; over: string[] } }).seen);
    expect([...new Set(seen.over)]).toEqual([]);
    expect(seen.flew, '真的飞过').toBeGreaterThan(800);
    expect(seen.flew, '两秒左右到位').toBeLessThan(2800);
  });
});

test('没有显卡：一帧都不画，用静态图，点「播放动效」才画', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => {
    const open = HTMLCanvasElement.prototype.getContext, asked: string[] = [];
    Object.assign(window, { asked });
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: { failIfMajorPerformanceCaveat?: boolean }) {
      if (kind !== 'webgl2') return (open as (...a: unknown[]) => unknown).call(this, kind, options);
      if (options?.failIfMajorPerformanceCaveat) return null;
      asked.push(kind);
      return (open as (...a: unknown[]) => unknown).call(this, kind, options);
    } as never;
  });
  await installEmergenceFixture(page); await home(page);
  await page.waitForTimeout(1500);
  const fx = page.locator(id('hero-fx'));
  expect(await page.evaluate(() => (window as unknown as { asked: string[] }).asked)).toEqual([]);
  await expect(fx.locator('canvas')).toHaveCount(0);
  expect(await fx.locator('img').evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
  await page.locator(id('play-motion')).click();
  await expect(fx.locator('canvas')).toHaveCount(1, { timeout: 20_000 });
  await expect(page.locator(id('play-motion'))).toHaveCount(0);
});

for (const width of [1280, 1024, 800]) test(`首次生成三条主方向时右侧栏不遮卡，整排操作可点 ${width}`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: width === 1024 ? 'light' : 'dark' });
  await installEmergenceFixture(page, { thinkMs: 300 });
  await home(page);
  await page.getByTestId('question').fill('写四项方案首页，怎么写？');
  await page.getByTestId('compose-launch').click();
  const side = page.getByRole('complementary', { name: '选定的方向' });
  const cards = page.locator('.react-flow__node-emergence');
  await expect(cards).toHaveCount(3, { timeout: 40000 });
  await expect(side).toHaveCount(width === 1280 ? 1 : 0);
  const measure = () => cards.evaluateAll(nodes => {
    const pane = document.querySelector('.react-flow__pane')!.getBoundingClientRect();
    return nodes.map(n => {
      const r = n.getBoundingClientRect();
      const actions = Array.from(n.querySelectorAll('footer button'), button => {
        const b = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      });
      return { left: r.left - pane.left, right: pane.right - r.right, top: r.top - pane.top, bottom: pane.bottom - r.bottom, width: r.width, actions };
    });
  });
  const checkVisible = () => expect(async () => {
    const row = await measure();
    expect(row).toHaveLength(3);
    for (const card of row) {
      expect(Math.min(card.left, card.right, card.top, card.bottom)).toBeGreaterThanOrEqual(10);
      expect(card.actions).toEqual([true, true]);
      expect(card.width).toBeGreaterThan(width === 800 ? 170 : 200);
    }
  }).toPass({ timeout: 5000 });
  await checkVisible();
  await page.screenshot({ path: testInfo.outputPath('opening.png') });
  // 历史记录首次进入没有选中卡。再展开详情，旧逻辑只保证被点开的那张可见。
  await page.reload();
  await expect(side).toHaveCount(0);
  await checkVisible();
  await cards.first().click();
  await expect(side).toBeVisible();
  await checkVisible();
  // fill 会自动滚到框里，先从原位确认长详情没有把编辑区撑出屏幕。
  await expect(page.getByTestId('note-text')).toBeInViewport({ ratio: .999 });
  await expect(page.getByTestId('say-go')).toBeInViewport({ ratio: .999 });
  await page.getByTestId('note-text').fill('第一张，暂不发送');
  await cards.last().click();
  await checkVisible();
  await expect(page.getByTestId('note-text')).toHaveValue('');
  await cards.first().click();
  await expect(page.getByTestId('note-text')).toHaveValue('第一张，暂不发送');
});

for (const width of [1280, 1024, 800]) test(`多层历史切回首排时三个主方向仍完整 ${width}`, async ({ page }) => {
  await page.setViewportSize({ width, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-deep');
  const roots = page.locator('.react-flow__node-emergence:is([data-id=a], [data-id=b], [data-id=c])');
  await expect(page.locator('.react-flow__node[data-id=d6a]')).toBeAttached();
  const check = () => expect.poll(() => roots.evaluateAll(cards => {
    const pane = document.querySelector('.react-flow__pane')!.getBoundingClientRect();
    return cards.length === 3 && cards.every(card => {
      const r = card.getBoundingClientRect();
      return r.width >= 170 && Math.min(r.left - pane.left, pane.right - r.right, r.top - pane.top, pane.bottom - r.bottom) >= 10
        && Array.from(card.querySelectorAll('h3, footer button')).every(el => {
          const b = el.getBoundingClientRect();
          return el.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
        });
    });
  })).toBe(true);
  // 桌面重开和第一次展开右栏时，原问题也应该露在顶部操作条下方。
  const checkTitle = () => expect.poll(() => page.locator('.emw-origin-title').evaluate(title =>
    title.getBoundingClientRect().top - document.querySelector('[data-testid="tree-card"]')!.getBoundingClientRect().bottom,
  )).toBeGreaterThanOrEqual(0);
  await check();
  if (width === 1280) await checkTitle();
  await roots.first().locator('h3').click();
  await expect(page.getByTestId('note-text')).toBeInViewport({ ratio: .999 });
  await check();
  if (width === 1280) await checkTitle();
  await page.getByRole('button', { name: '查看全图' }).click();
  await expect.poll(() => roots.first().evaluate(el => el.getBoundingClientRect().width)).toBeLessThan(125);
  await roots.last().locator('h3').click();
  await expect(page.getByTestId('direction-panel')).toHaveAttribute('data-direction', 'c');
  await check();
  // 手动缩放后换卡仍用当前比例。再次主动看全图，再回首卡时要能比较三个方向。
  const cardWidth = () => roots.first().evaluate(el => el.getBoundingClientRect().width);
  const initial = await cardWidth();
  await page.getByRole('button', { name: '缩小', exact: true }).click();
  await expect.poll(cardWidth).toBeLessThan(initial - 10);
  const smaller = await cardWidth();
  await roots.nth(1).locator('h3').click();
  await expect(page.getByTestId('direction-panel')).toHaveAttribute('data-direction', 'b');
  await expect.poll(cardWidth).toBeCloseTo(smaller, 0);
  await page.getByRole('button', { name: '放大', exact: true }).click();
  await expect.poll(cardWidth).toBeCloseTo(initial, 0);
  await page.getByRole('button', { name: '查看全图' }).click();
  await expect.poll(cardWidth).toBeLessThan(125);
  await roots.first().locator('h3').click();
  await expect(page.getByTestId('direction-panel')).toHaveAttribute('data-direction', 'a');
  await check();
});

test('全图点回一张方向恢复可读比例，再看全图可以回到总览', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-deep&node=d6a');
  const card = page.locator('.react-flow__node[data-id=d6a]');
  const whole = page.getByRole('button', { name: '查看全图' });
  const width = () => card.evaluate(el => el.getBoundingClientRect().width);
  await expect(card).toBeInViewport();
  await expect.poll(width).toBeGreaterThan(195);
  await whole.click();
  await expect.poll(width).toBeLessThan(125);
  const before = await width();
  await card.locator('h3').click();
  await expect.poll(width).toBeGreaterThan(195);
  await expect(card).toBeInViewport({ ratio: .99 });
  await whole.click();
  await expect.poll(width).toBeCloseTo(before, 0);
});

test('详情保留分段和原文，长字符串在手机上换行', async ({ page }) => {
  await installEmergenceFixture(page);
  const detail = '**/api/emergence/trees/t-map';
  const response = page.waitForResponse(detail);
  await page.goto('/emergence?tree=t-map&node=a');
  const { data } = await (await response).json();
  const description = '四项方案\n\n第一项\n第二项\n第三项\n第四项\n' + 'longword'.repeat(25);
  data.nodes.find((node: { id: string }) => node.id === 'a').description = description;
  await page.route(detail, route => route.fulfill({ json: { success: true, data, error: null } }));
  await page.reload();
  const body = page.getByTestId('direction-panel').locator('.emw-lead');
  for (const width of [1280, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await expect(body).toBeVisible();
    await expect(page.getByTestId('say-go')).toBeInViewport({ ratio: .999 });
    expect(await body.evaluate(el => el.textContent)).toBe(description);
    await expect(body).toHaveCSS('white-space', 'pre-wrap');
    expect(await body.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
});

test.describe('画布', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  for (const tree of ['t-map', 't-big']) test(`${tree}：点哪条，哪条连外圈和行星整个露出来，不压在浮着的东西下面`, async ({ page }) => {
    await installEmergenceFixture(page);
    /* 这条量的是「只看选中的这一支」：默认全部展开，先切过去 */
    await page.addInitScript(() => localStorage.setItem('emergence.expandAll', '0'));
    await page.goto(`/emergence?tree=${tree}`);
    await page.locator('.react-flow__node-emergence').first().waitFor();
    await page.waitForTimeout(900);
    /* 一次只展开一支：点到哪条，它下面那一层才出来。边点边把新出来的排进队里，记下它挂在谁下面；轮到它时那支已经收起，就先点开上一级 */
    const shownNow = () => page.locator('.react-flow__node-emergence').evaluateAll((list) => list.map((n) => (n as HTMLElement).dataset.id!));
    const up = new Map<string, string>(), top = new Set<string>();
    const learn = async () => { for (const [from, to] of await page.locator('.react-flow__edge').evaluateAll((list) => list.map((e) => ((e as HTMLElement).dataset.id ?? '').split('>')))) if (to && from === 'origin') top.add(to); else if (to && !up.has(to)) up.set(to, from); };
    /* 连线要等两头的卡量好尺寸才画，可能比卡晚一拍；这一支收起后连线也跟着没了，所以要趁它还开着，等每张露出来的卡都登记上挂在谁下面 */
    const settle = async () => expect.poll(async () => { await learn(); return (await shownNow()).filter((id) => !top.has(id) && !up.has(id)); }, { message: '这些卡露出来了，连向它们的线一直没画' }).toEqual([]);
    const reach = async (id: string): Promise<void> => {
      if (await page.locator(`.react-flow__node[data-id="${id}"]`).count()) return;
      const from = up.get(id);
      if (!from) throw new Error(`${id} 找不到挂在谁下面`);
      await reach(from);
      await page.locator(`.react-flow__node[data-id="${from}"]`).evaluate((n) => (n as HTMLElement).click());
      await expect(page.locator(`.react-flow__node[data-id="${id}"]`)).toBeAttached();
    };
    await settle();
    const nodes = await shownNow(), bad: string[] = [];
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      await reach(node);
      await page.locator(`.react-flow__node[data-id="${node}"]`).evaluate((n) => (n as HTMLElement).click());
      await expect(page.locator(`.react-flow__node[data-id="${node}"] > [data-selected]`)).toBeAttached();
      await page.waitForTimeout(700);
      bad.push(...await page.evaluate((n) => {
        const pane = document.querySelector('.react-flow')!.getBoundingClientRect(), el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${n}"] > *`)!, r = el.getBoundingClientRect(), ring = 3 * r.width / el.offsetWidth;
        const face = el.querySelector(':scope > .emw-planet')?.getBoundingClientRect(), a = { l: r.left - ring, r: r.right + ring, t: Math.min(r.top - ring, face?.top ?? Infinity), b: r.bottom + ring };
        const out = Object.entries({ 左: pane.left - a.l, 右: a.r - pane.right, 上: pane.top - a.t, 下: a.b - pane.bottom }).filter(([, v]) => v > 0.5).map(([side, v]) => `${n} 出${side}边 ${Math.round(v)}`);
        for (const [what, css] of [['操作条', '.emw-bar > div'], ['画布按钮', '.emw-mapbar > button'], ['小地图', '.emw-mini'], ['整理', '.emw-zoom']]) {
          for (const el of Array.from(document.querySelectorAll(css))) {
            const q = el.getBoundingClientRect();
            if (q.width && Math.min(a.r, q.right) - Math.max(a.l, q.left) > 0.5 && Math.min(a.b, q.bottom) - Math.max(a.t, q.top) > 0.5) { out.push(`${n} 被${what}压住`); break; }
          }
        }
        return out;
      }, node));
      await settle();
      for (const id of await shownNow()) if (!nodes.includes(id)) nodes.push(id);
    }
    expect(nodes.length).toBe(tree === 't-map' ? 8 : 23);
    expect(bad).toEqual([]);
  });
});

test('往下拆：每一层都是整卡，横着铺在上一级下面，一排行星各不一样；点哪支展开哪支', async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem('emergence.expandAll', '0'));
  await page.setViewportSize({ width: 1440, height: 900 });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-deep');
  const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  /* 进来展开的是最近拆出来的那一层，一路到第七层 */
  await expect(card('d6b')).toBeAttached();
  const rows = await page.evaluate(() => {
    const box = (id: string) => document.querySelector(`.react-flow__node[data-id="${id}"]`)!.getBoundingClientRect();
    return [1, 2, 3, 4, 5, 6].map(level => ['a', 'b', 'c'].map(k => {
      const id = `d${level}${k}`, el = document.querySelector(`.react-flow__node[data-id="${id}"] > article`)!, r = box(id);
      return { id, y: Math.round(r.top), w: Math.round(r.width), face: el.querySelector('.emw-planet')!.getAttribute('data-face'), full: Boolean(el.querySelector('.emw-need') && el.querySelector('.emw-scores')) };
    }));
  });
  const width = rows[0][0].w;
  for (const row of rows) {
    expect(new Set(row.map(c => c.y)).size, `${row[0].id} 那一排在同一高度`).toBe(1);
    expect(row.every(c => c.full && c.w === width), `${row[0].id} 那一排都是整卡、一样宽`).toBe(true);
    expect(new Set(row.map(c => c.face)).size, `${row[0].id} 那一排的行星各不一样`).toBe(3);
  }
  rows.slice(1).forEach((row, i) => expect(row[0].y, '一层比一层低').toBeGreaterThan(rows[i][0].y));
  /* 点同一层另一条：原来那支收起，它没有下一层就到它为止 */
  await card('d1a').evaluate(n => (n as HTMLElement).click());
  await expect(card('d2a')).toHaveCount(0);
  await expect(card('d1c')).toBeAttached();
  /* 再点回来，那一支又展开 */
  await card('d1b').evaluate(n => (n as HTMLElement).click());
  await expect(card('d2b')).toBeAttached();
  await expect(card('d3a')).toHaveCount(0);
  await expect(card('d1b').locator('[data-testid=kid-count]')).toHaveText('往下 3 条');
  /* 切到「全部展开」：每一支都出来，不用一条条点 */
  await page.locator(id('expand-toggle')).click();
  await expect(card('d2a')).toBeAttached();
  await expect(card('d3a')).toBeAttached();
});

test('拖动后整理就近对齐，保留同级顺序和缩放，重开仍按这个顺序显示', async ({ page }) => {
  await page.setViewportSize({ width: 1600, height: 960 });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-deep&node=d1b');
  const card = (id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
  const read = async () => Promise.all(['a', 'd1a', 'd1b', 'd1c'].map(async n => (await card(n).boundingBox())!));
  await expect(card('d1b')).toBeInViewport();
  await page.waitForTimeout(650);
  const [, left, middle] = await read();
  const y = middle.y + middle.height / 2;
  await page.mouse.move(middle.x + middle.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(left.x + left.width / 2 - 38, y + 29, { steps: 15 });
  await page.mouse.up();
  await expect.poll(async () => (await read())[2].x).toBeLessThan(left.x);
  await page.getByTestId('tidy').click();
  await page.waitForTimeout(550);
  const [parent, a, b, c] = await read();
  expect.soft(b.x, '第二张已拖到最左').toBeLessThan(a.x);
  expect.soft(a.x).toBeLessThan(c.x);
  expect.soft(b.width, '整理不缩成整棵树').toBeCloseTo(middle.width, 0);
  expect.soft((b.x + c.x) / 2, '三张卡对准上级').toBeCloseTo(parent.x, 0);
  expect.soft(a.x - b.x).toBeCloseTo(c.x - a.x, 0);
  await expect(card('d1b')).toBeInViewport();
  await page.getByTestId('tidy').click();
  await page.waitForTimeout(500);
  expect(await read()).toEqual([parent, a, b, c]);
  await page.reload();
  await expect(card('d1b')).toBeInViewport();
  const [, first, second] = await read();
  expect(second.x).toBeLessThan(first.x);
});

for (const scenario of ['正常完成', '重开同一方向', '刷新后没有新卡']) test(`三条主方向之后放开了想，${scenario}时仍能看全结果`, async ({ page }) => {
  const interrupted = scenario === '刷新后没有新卡', selected = scenario === '重开同一方向' ? 'c' : 'a';
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installEmergenceFixture(page);
  const detail = '**/api/emergence/trees/t-map';
  const response = page.waitForResponse(detail);
  await page.goto(`/emergence?tree=t-map&node=${selected}`);
  const { data } = await (await response).json();
  data.nodes = data.nodes.slice(0, 4);
  data.works = [];
  data.probes = [];
  await page.route(detail, route => route.fulfill({ json: { success: true, data, error: null } }));
  const run = { id: 'new-dream', treeId: 't-map', kind: 'dream', status: 'Running', phase: 'spread',
    revision: 1, picked: [], landed: 0, expected: 1, liveText: '', estimateSeconds: 30, createdAt: new Date().toISOString() };
  await page.route('**/api/emergence/trees/t-map/runs', route => {
    data.run = run;
    return route.fulfill({ json: { success: true, data: { treeId: run.treeId, run }, error: null } });
  });
  let finish!: () => void;
  const writing = new Promise<void>(resolve => { finish = resolve; });
  await page.route('**/api/emergence/runs/new-dream/**', async route => {
    await writing;
    if (!interrupted) data.nodes.push({ ...data.nodes[1], id: 'new-idea', title: '新的设想', nodeType: 'fantasy', parentId: 'a', parentIds: ['a', 'b', 'c'], runId: run.id });
    data.run = null;
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: {}\n\n' });
  });
  if (interrupted) data.run = run;
  await page.reload();
  const cards = page.locator('.react-flow__node-emergence');
  await expect(cards).toHaveCount(3, { timeout: 15000 });
  if (!interrupted) {
    await page.getByTestId('mix-dream').click();
    await page.getByTestId('dream-go').click();
  }
  try {
    await expect(page.getByTestId('growing')).toBeInViewport({ ratio: 0.999 });
    if (scenario === '重开同一方向') {
      await page.getByRole('button', { name: '收起方向' }).click();
      await cards.last().click();
      await expect(page.getByRole('complementary', { name: '选定的方向' })).toBeVisible();
    }
  } finally { finish(); }
  if (interrupted) {
    await expect(page.getByTestId('growing')).toHaveCount(0);
    for (const card of await cards.all()) await expect(card).toBeInViewport({ ratio: 0.999 });
    return;
  }
  const result = page.locator('.react-flow__node[data-id="new-idea"]');
  await expect(result).toBeAttached();
  // 覆盖首排数量变化后的延迟取景，不能在替换占位卡的第一帧就判定成功。
  await page.waitForTimeout(500);
  await expect(result).toBeInViewport({ ratio: 0.999 });
  await expect(page.locator(`.react-flow__node[data-id="${selected}"] > [data-selected]`)).toBeAttached();
});

async function startDeepExplore(page: Page) {
  await page.setViewportSize({ width: 1600, height: 960 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await installEmergenceFixture(page);
  const detail = '**/api/emergence/trees/t-deep';
  const response = page.waitForResponse(detail);
  await page.goto('/emergence?tree=t-deep&node=d6a');
  const { data } = await (await response).json();
  const run = { id: 'mini', treeId: 't-deep', nodeId: 'd6a', kind: 'explore', status: 'Running', phase: 'spread',
    revision: 1, picked: [], landed: 0, expected: 1, liveText: '', estimateSeconds: 30, createdAt: new Date().toISOString() };
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  await page.route(detail, route => route.fulfill({ json: { success: true, data, error: null } }));
  await page.route('**/api/emergence/trees/t-deep/runs', route => {
    data.run = run;
    return route.fulfill({ json: { success: true, data: { treeId: run.treeId, run }, error: null } });
  });
  await page.route('**/api/emergence/runs/mini/**', async route => {
    await done;
    data.nodes.push({ ...data.nodes.at(-1), id: 'result', parentId: 'd6a', parentIds: ['d6a'], runId: run.id });
    data.run = null;
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: done\ndata: {}\n\n' });
  });
  const explore = page.locator('[data-id="d6a"]').getByRole('button', { name: /^继续探索/ });
  await expect(explore).toBeInViewport();
  await Promise.all([page.waitForResponse('**/api/emergence/trees/t-deep/runs', { timeout: 5500 }), explore.click()]);
  await expect(page.getByTestId('growing')).toBeVisible();
  await page.waitForTimeout(450);
  return async () => {
    finish();
    const result = page.locator('.react-flow__node[data-id="result"]');
    await expect(result).toBeAttached();
    await page.waitForTimeout(500);
    return result;
  };
}

test('生成期间仅收起方向侧栏，完成时仍能看到整张新卡', async ({ page }) => {
  const finish = await startDeepExplore(page);
  await page.getByRole('button', { name: '收起方向' }).click();
  await expect(page.getByRole('complementary', { name: '选定的方向' })).toHaveCount(0);
  const result = await finish();
  const pane = (await page.locator('.react-flow__pane').boundingBox())!, box = (await result.boundingBox())!;
  expect(box.y).toBeGreaterThanOrEqual(pane.y);
  expect(box.y + box.height).toBeLessThanOrEqual(pane.y + pane.height - 92);
});

test('生成期间拖动小地图，完成时不再抢回视野', async ({ page }) => {
  const finish = await startDeepExplore(page);
  const viewport = () => page.locator('.react-flow__viewport').evaluate(el => el.style.transform);
  const before = await viewport(), mini = (await page.locator('.emw-mini svg').boundingBox())!;
  await page.mouse.move(mini.x + 65, mini.y + 74);
  await page.mouse.down();
  await page.mouse.move(mini.x + 65, mini.y + 16, { steps: 8 });
  await page.mouse.up();
  const held = await viewport();
  expect(held).not.toBe(before);
  await finish();
  expect(await viewport()).toBe(held);
});

const threeSources = async (page: Page) => {
  await page.getByTestId('add-material').click();
  await page.getByRole('menuitem', { name: '选知识库' }).click();
  await page.locator(id('picker-entry')).first().click();
  await page.locator(id('picker-entry')).nth(1).click();
  await page.locator(id('picker-store'), { hasText: '产品资料' }).getByText(/整库/).click();
  await page.locator(id('picker-apply')).click();
  await expect(page.locator(id('scope-material'))).toHaveCount(3);
};
test('桌面上建议的问题放不下就换行，每一条都完整', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installEmergenceFixture(page); await home(page); await threeSources(page);
  expect(await page.locator(id('suggestion')).evaluateAll((list) => list.map((b) => { const r = b.getBoundingClientRect(), box = b.closest('.emw-compose')!.getBoundingClientRect(); return r.left >= box.left && r.right <= box.right; }))).toEqual([true, true, true]);
});
test.describe('刷新恢复涌现草稿', () => {
  test.use({ viewport: { width: 1280, height: 720 }, contextOptions: { reducedMotion: 'reduce' } });
  test.beforeEach(async ({ page }) => { await installEmergenceFixture(page); });

  test('首页的原句保留到受理，讨论和画布互不串稿', async ({ page }) => {
    const question = page.getByTestId('question');
    await home(page);
    await question.fill('写四项方案首页，怎么写？');
    await page.reload();
    await expect(question).toHaveValue('写四项方案首页，怎么写？');
    await page.goto('/emergence?tree=t-map');
    await page.getByTestId('back-to-talk').click();
    await expect(question).toHaveValue('');
    await question.fill('  换一种表述\n保留第二行  ');
    await page.reload();
    await expect(question).toHaveValue('  换一种表述\n保留第二行  ');
    await question.clear();
    await page.getByTestId('new-session').click();
    await expect(question).toHaveValue('写四项方案首页，怎么写？');
    await page.getByTestId('compose-launch').click();
    await expect(page.getByTestId('emergence-workbench')).toHaveAttribute('data-mode', 'map', { timeout: 20000 });
    await page.getByTestId('new-session').click();
    await expect(question).toHaveValue('');
  });

  test('回车提问超过上限时解释原因，刷新后仍可继续编辑，不产生空画布或提交', async ({ page }) => {
    const writes: string[] = [];
    page.on('request', req => {
      if (req.method() === 'POST' && req.url().includes('/api/emergence/')) writes.push(req.url());
    });
    await home(page);
    const question = page.getByTestId('question');
    const text = '方'.repeat(1999) + '𠮷田。';
    await question.fill(text);
    await question.press('Enter');
    await expect(page.getByText(/未发送.*2000.*分段/)).toBeVisible();
    await expect(question).toHaveValue(text);
    await page.reload();
    await expect(question).toHaveValue(text);
    await question.fill('改短一些，保留𠮷田。');
    await expect(page.getByTestId('ask')).toBeEnabled();
    expect(writes).toEqual([]);
  });

  test('快速拒绝时双击和长按回车各只发一次，松开后仍能主动重试', async ({ page }) => {
    const writes: string[] = [];
    await page.route('**/api/emergence/trees/*/runs', async route => {
      const { focus, prompt } = route.request().postDataJSON();
      writes.push(prompt || focus);
      await route.fulfill({ status: 503, json: { success: false, data: null, error: { code: 'TEMPORARY_UNAVAILABLE', message: '未受理' } } });
    });
    await page.goto('/emergence?tree=t-talk');
    const question = page.getByTestId('question'), text = '方'.repeat(199) + '𠮷田。';
    await question.fill(text);
    for (const name of ['compose-launch', 'ask']) {
      const button = page.getByTestId(name), count = writes.length;
      await button.dblclick({ delay: 45 });
      await expect(button).toBeEnabled();
      expect(writes).toHaveLength(count + 1);
    }
    await question.focus();
    await page.keyboard.down('Enter');
    await expect.poll(() => writes.length).toBe(3);
    await expect(page.getByTestId('ask')).toBeEnabled();
    await page.keyboard.down('Enter');
    await page.keyboard.up('Enter');
    await question.press('Enter');
    await expect.poll(() => writes.length).toBe(4);
    await expect(page.getByTestId('ask')).toBeEnabled();
    await page.reload();
    await expect(question).toHaveValue(text);
    expect(writes).toEqual([text, text, text, text]);
  });

  test('回执断开时刷新不自动重发，同稿主动重试沿用请求编号，改动末尾才换编号', async ({ page }) => {
    const requests: { id: string; header: string; focus: string }[] = [];
    await page.route('**/api/emergence/trees/*/runs', async route => {
      const req = route.request(), { clientRequestId, focus } = req.postDataJSON();
      requests.push({ id: clientRequestId, header: req.headers()['idempotency-key'], focus });
      await route.abort('connectionreset');
    });
    await page.goto('/emergence?tree=t-talk');
    const question = page.getByTestId('question'), send = page.getByTestId('compose-launch');
    const text = '方'.repeat(199) + '𠮷田。';
    await question.fill(text);
    await send.click();
    await expect(send).toBeEnabled();
    await page.reload();
    await expect(question).toHaveValue(text);
    expect(requests).toHaveLength(1);
    await send.click();
    await expect(send).toBeEnabled();
    await question.fill(text + '改结尾');
    await send.click();
    await expect(send).toBeEnabled();
    expect(requests.map(r => r.focus)).toEqual([text, text, text + '改结尾']);
    expect(requests.every(r => r.id && r.id === r.header)).toBe(true);
    expect(requests[1].id).toBe(requests[0].id);
    expect(requests[2].id).not.toBe(requests[0].id);
  });

  test('生僻字跨过目标上限时，被拒后刷新保留全文，重试已受理但回执丢失时只读回结果', async ({ page }) => {
    const detail = '**/api/emergence/trees/t-talk';
    const first = page.waitForResponse(detail);
    await page.goto('/emergence?tree=t-talk');
    const data = (await (await first).json()).data;
    const prefix = '方'.repeat(197) + 'A，', text = prefix + '𠮷田。';
    const question = page.getByTestId('question'), send = page.getByTestId('compose-launch');
    const posted: string[] = [];
    await page.route('**/api/emergence/trees/*/runs', async route => {
      posted.push(route.request().postDataJSON().focus);
      if (posted.length === 1) return route.fulfill({
        status: 400, json: { success: false, data: null, error: { code: 'INVALID_FORMAT', message: '未受理' } },
      });
      // 第二次已经写入，浏览器没收到回执。刷新后只能通过实际目标和新卡片判断。
      data.tree.focus = prefix + '…';
      data.nodes = [
        { id: 'seed', nodeType: 'seed', title: '原点', notes: [], refs: [] },
        { id: 'a', nodeType: 'capability', runId: 'new', parentId: 'seed', parentIds: ['seed'], title: '首期范围',
          description: '跑通回访流程', bridgeAssumptions: [], missingCapabilities: [], notes: [], refs: [] },
      ];
      await page.route(detail, r => r.fulfill({ json: { success: true, data, error: null } }));
      await route.abort('connectionreset');
    });
    await question.fill(text);
    await send.click();
    await expect.poll(() => posted).toEqual([text]);
    await expect(send).toBeEnabled();
    await page.reload();
    await expect(question).toHaveValue(text);
    expect(posted).toEqual([text]);
    await send.click();
    await expect.poll(() => posted).toEqual([text, text]);
    await expect(send).toBeEnabled();
    await page.reload();
    await expect(page.getByTestId('direction-card')).toContainText('首期范围');
    await page.getByTestId('back-to-talk').click();
    await expect(question).toHaveValue('');
    expect(posted).toEqual([text, text]);
  });

  test('不同方向和目标各留一份，重载不生成、不记下，收起和手动清空也生效', async ({ page }) => {
    const writes: string[] = [];
    page.on('request', req => {
      if (req.method() !== 'GET' && /\/api\/emergence\/(trees\/[^/]+\/runs|nodes\/[^/]+)$/.test(new URL(req.url()).pathname)) writes.push(req.method());
    });
    const input = page.getByTestId('note-text');
    // 这张图还包含组合和设想，切到远处的节点时从全图选，刷新本身不做任何定位操作。
    const overview = page.getByRole('button', { name: '查看全图' });
    const choose = async (key: string) => {
      await overview.click();
      await page.locator(`[data-testid="direction-card"][data-id="${key}"] h3`).click();
    };
    await page.goto('/emergence?tree=t-map');
    await choose('a');
    await input.fill('怎么写？');
    await choose('c');
    await input.fill('先写一个真实案例');
    await page.getByTestId('note-limit').click();
    await page.reload();
    await expect(input).toHaveValue('先写一个真实案例');
    await expect(page.getByTestId('note-limit')).toHaveAttribute('aria-pressed', 'true');
    await choose('a');
    await expect(input).toHaveValue('怎么写？');
    await expect(page.getByTestId('note-limit')).toHaveAttribute('aria-pressed', 'false');
    await input.clear();
    await overview.click();
    await page.getByTestId('sun').click();
    const wish = page.getByTestId('root-wish');
    await wish.fill('补一个场景');
    await page.reload();
    await expect(wish).toHaveValue('补一个场景');
    await page.getByRole('button', { name: '收起目标' }).click();
    await page.reload();
    await expect(page.getByTestId('direction-map')).toBeVisible();
    await expect(wish).toHaveCount(0);
    await choose('a');
    await expect(input).toHaveValue('');
    await choose('c');
    await expect(input).toHaveValue('先写一个真实案例');
    expect(writes).toEqual([]);
  });
});

for (const [width, height, shortHeight] of [[320, 568, 356], [390, 844, 526], [430, 932, 590]]) test.describe(`手机涌现首屏 ${width}`, () => {
  test.use({ viewport: { width, height }, hasTouch: true, isMobile: true, contextOptions: { reducedMotion: 'reduce' } });
  test('长稿恢复后可视区域变矮，首页和带材料的讨论都能点到发送和开始涌现', async ({ page }) => {
    await installEmergenceFixture(page);
    const question = page.getByTestId('question'), launch = page.getByTestId('compose-launch');
    const actions = launch.or(page.getByTestId('ask'));
    const text = '方'.repeat(199) + '𠮷田。\n' + '正文'.repeat(5000);
    const writes: string[] = [];
    await page.route('**/api/emergence/trees/*/runs', async route => {
      writes.push(route.request().postDataJSON().focus);
      await route.fulfill({ status: 400, json: { success: false, data: null, error: { code: 'INVALID_FORMAT', message: '未受理' } } });
    });
    for (const path of ['/emergence', '/emergence?tree=t-talk']) {
      await page.setViewportSize({ width, height });
      await page.goto(path);
      await question.fill(text);
      await page.reload();
      await expect(question).toHaveValue(text);
      await question.tap();
      await page.setViewportSize({ width, height: shortHeight });
      // 点击前检查实际命中，避免 Playwright 自动滚动掩盖遮挡。
      await expect.poll(() => actions.evaluateAll(buttons =>
        document.documentElement.scrollWidth <= innerWidth && buttons.length === 2 && buttons.every(el => {
          const r = el.getBoundingClientRect();
          return [1, r.height - 1].every(y => el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + y)));
        })
      )).toBe(true);
      expect(writes).toEqual([]);
    }
    await launch.tap();
    await expect.poll(() => writes).toEqual([text]);
    await expect(launch).toBeEnabled();
    await page.reload();
    await expect(question).toHaveValue(text);
    expect(writes).toEqual([text]);
  });

  test('第十条收起后仍在原位，往返和提交被拒都保留草稿', async ({ page }) => {
    await installEmergenceFixture(page);
    await page.goto('/emergence?tree=t-deep');
    const list = page.getByTestId('direction-list'), item = list.getByTestId('direction-item').nth(9);
    const input = page.getByTestId('note-text');
    const close = page.getByRole('button', { name: '收起方向' });
    await item.evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
    const position = () => item.evaluate(el => el.getBoundingClientRect().top);
    const top = await position();
    expect(await list.evaluate(el => el.scrollTop)).toBeGreaterThan(200);
    await item.tap();
    await input.fill('手机上四项怎么写？');
    const limit = page.getByTestId('note-limit');
    await limit.tap();
    await expect(page.getByTestId('note-keep')).toBeInViewport({ ratio: .999 });
    const controls = page.getByTestId('composer').locator('.emw-say-box button');
    await expect(controls).toHaveCount(5);
    expect(await controls.evaluateAll(buttons => buttons.every(button => {
      const rect = button.getBoundingClientRect();
      const range = document.createRange();
      const label = Array.from(button.childNodes).find(node => node.nodeType === Node.TEXT_NODE);
      if (label) range.selectNodeContents(label);
      return rect.width >= 44 && rect.height >= 44 && rect.left >= 0 && rect.right <= innerWidth
        && (!label || range.getClientRects().length === 1);
    }))).toBe(true);
    if (width === 320) {
      await input.tap();
      await expect(page.getByTestId('note-tip').first()).toBeHidden();
    }
    await close.tap();
    await expect.poll(position).toBeCloseTo(top, 0);
    await item.tap();
    await expect(input).toHaveValue('手机上四项怎么写？');
    await expect(limit).toHaveAttribute('aria-pressed', 'true');
    await Promise.all([page.waitForResponse('**/trees/t-deep/runs'), page.getByTestId('say-go').tap()]);
    await expect(page.getByTestId('say-go')).toBeEnabled();
    await expect(input).toHaveValue('手机上四项怎么写？');
    await expect(limit).toHaveAttribute('aria-pressed', 'true');
    await page.reload();
    await expect(input).toHaveValue('手机上四项怎么写？');
    await expect(limit).toHaveAttribute('aria-pressed', 'true');
    await close.tap();
    await expect.poll(position).toBeCloseTo(top, 0);
    // 从屏幕边缘点进只露出标题的卡片。用原生坐标点击，避免自动滚动先把整卡露出。
    await item.evaluate(el => {
      const host = el.closest<HTMLElement>('[data-testid="direction-list"]')!;
      host.scrollTop += el.getBoundingClientRect().top - host.getBoundingClientRect().bottom + 36;
    });
    const edge = await position();
    const bounds = await item.boundingBox();
    await page.touchscreen.tap(bounds!.x + 24, edge + 18);
    await expect(input).toHaveValue('手机上四项怎么写？');
    await close.tap();
    await expect.poll(position).toBeCloseTo(edge, 0);
  });
  test('问题和最近记录在底栏上方，方向能读到末项，次要操作仍可用', async ({ page }) => {
    await installEmergenceFixture(page);
    await home(page);
    const workbench = page.getByTestId('emergence-workbench');
    const bottom = page.locator('nav:visible').last();
    const navTop = (await bottom.boundingBox())!.y;
    const bounds = async (selector: string) => workbench.locator(selector).first().evaluate(el => {
      const r = el.getBoundingClientRect();
      return { top: r.top, bottom: r.bottom, height: r.height, width: r.width };
    });
    expect((await bounds('.emw-compose')).height).toBeLessThanOrEqual(64);
    expect((await bounds('textarea')).width).toBeGreaterThanOrEqual(160);
    expect((await bounds('.emw-recent-cover')).top).toBeLessThan(navTop - 48);
    await expect(workbench.locator('.emw-top')).toHaveCount(0);
    await expect(workbench.locator('.emw-recent').getByTestId('all-history')).toBeVisible();
    await page.getByTestId('add-material').tap();
    await expect(page.getByRole('menuitem', { name: '上传材料' })).toBeVisible();
    await page.keyboard.press('Escape');
    await page.locator('.emw-recent [data-session="t-map"]').tap();
    const list = page.getByTestId('direction-list');
    await expect(list).toBeVisible();
    expect((await bounds(id('direction-item'))).bottom).toBeLessThan(navTop);
    for (const el of [list, workbench.locator('.emw-top-actions')]) {
      expect(await el.evaluate(e => e.scrollWidth - e.clientWidth)).toBeLessThanOrEqual(1);
    }
    await workbench.getByRole('button', { name: '更多操作' }).tap();
    const menu = page.getByRole('menu', { name: '更多操作' });
    await expect(menu.getByText('改回原文')).toBeVisible();
    await expect(menu.getByText('历史涌现')).toBeVisible();
    await page.keyboard.press('Escape');
    await list.getByTestId('open-sources').tap();
    await page.getByRole('button', { name: '收起目标' }).tap();
    await list.getByTestId('direction-item').first().tap();
    await page.getByRole('button', { name: '收起方向' }).tap();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect.poll(async () => (await bounds(id('mix-dream'))).bottom).toBeLessThanOrEqual(navTop);
    await list.getByTestId('mix-dream').tap();
    await expect(page.getByTestId('dream-go')).toBeVisible();
  });
});

test.describe('手机横滑的行', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test('那头还有就渐隐，滑到头渐隐收掉，最后一项完整', async ({ page }) => {
    await installEmergenceFixture(page); await home(page); await threeSources(page);
    for (const name of ['.emw-scope', '.emw-suggest', '.emw-recent .emw-history']) {
      const row = page.locator(name), mask = () => row.evaluate((e) => getComputedStyle(e).maskImage);
      await expect(row).toHaveAttribute('data-more', 'end');
      expect(await mask()).toContain('gradient');
      await row.evaluate((e) => { e.scrollLeft = e.scrollWidth; });
      await expect(row).toHaveAttribute('data-more', 'start');
      expect(await row.evaluate((e) => { const a = e.lastElementChild!.getBoundingClientRect(), b = e.getBoundingClientRect(); return b.right - a.right; }), '最后一项和边上留着空').toBeGreaterThanOrEqual(5);
    }
  });
});
test('竖图封面整张放进去，作品标签不压在图上', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installEmergenceFixture(page); await home(page);
  await page.locator(id('all-history')).click();
  const picture = page.locator(`${id('history')} .emw-cover > img[data-tall]`).first();
  await picture.scrollIntoViewIfNeeded();
  expect(await picture.evaluate((img: HTMLImageElement) => {
    const s = getComputedStyle(img), box = img.getBoundingClientRect(), width = box.height * img.naturalWidth / img.naturalHeight, right = box.right - 14, left = right - width;
    const tag = img.closest('.emw-cover')!.querySelector('.emw-cover-works')!.getBoundingClientRect();
    return { fit: s.objectFit, whole: width <= box.width, behind: Boolean(img.parentElement!.querySelector('.emw-behind')), clear: tag.right <= left };
  })).toEqual({ fit: 'contain', whole: true, behind: true, clear: true });
});

test('做成海报就在涌现页里画：要求已写好，默认竖版，画完在原地看，不跳走', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-map');
  const sent: string[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/image-gen/runs')) sent.push(r.postDataJSON()?.size); });
  await page.locator(`${id('work-node')}[data-kind="poster"]`).first().click();
  const sheet = page.locator(id('poster-sheet'));
  await expect(sheet).toBeVisible();
  await expect(page.locator(id('poster-prompt'))).toHaveValue(/做一张一屏的选择页/);
  await expect(page.locator(id('poster-size'))).toHaveValue('832x1248');
  await page.locator(id('poster-draw')).click();
  await expect(page.locator(id('poster-drawing'))).toBeVisible();
  await expect(page.locator(id('poster-preview'))).toBeVisible({ timeout: 15000 });
  await expect(page.locator(id('poster-draw'))).toHaveText(/再画一张/);
  expect(sent).toEqual(['832x1248']);
  expect(new URL(page.url()).pathname).toBe('/emergence');
});

test('合成好想法失败，袋子开放并保留选中的两条', async ({ page }) => {
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-map');
  const keep = (direction: string) => page.locator(`.react-flow__node[data-id="${direction}"]`).getByTestId('keep');
  for (const direction of ['a', 'b']) {
    await expect(keep(direction)).toBeAttached();
    await keep(direction).evaluate((button: HTMLButtonElement) => button.click());
    await expect(keep(direction)).toHaveAttribute('aria-pressed', 'true');
  }
  await page.getByTestId('bag').click();
  const bag = page.getByTestId('bag-panel');
  const choices = bag.getByTestId('bag-item');
  await choices.nth(0).click();
  await choices.nth(1).click();
  const responsePromise = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().endsWith('/trees/t-map/runs'));
  await bag.getByTestId('bag-join').click();
  const response = await responsePromise;
  expect(response.request().postDataJSON()).toMatchObject({ kind: 'combine', nodeIds: ['a', 'b'] });
  await expect(bag.getByTestId('bag-join')).toBeEnabled();
  await expect(bag.locator('[data-testid="bag-item"][aria-pressed="true"]')).toHaveCount(2);
});

test('论点已有三类时保留原来的第一类，要先移除一类才能换', async ({ page }) => {
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-map');
  await page.getByTestId('deck-pick').click();
  await page.getByRole('menuitemradio', { name: /我的评分表/ }).click();
  const settings = page.getByRole('button', { name: '改「换成反对者」属于哪几类推演' });
  await settings.evaluate((button: HTMLButtonElement) => button.click());
  const option = (kind: string) => page.locator(`[data-testid="kind-option"][data-kind="${kind}"]`);
  await option('weigh').click();
  await expect(option('weigh')).toHaveAttribute('aria-pressed', 'true');
  await expect(option('break')).toBeDisabled();
  await expect(option('attack')).toHaveAttribute('aria-pressed', 'true');
  await option('guard').click();
  await expect(option('break')).toBeEnabled();
  await option('break').click();
  await expect(option('break')).toHaveAttribute('aria-pressed', 'true');
  await expect(option('attack')).toHaveAttribute('aria-pressed', 'true');
});

test('待处理数包括原点追问，点击能打开原点里的问题', async ({ page }) => {
  await installEmergenceFixture(page, { withOriginProbe: true });
  await page.goto('/emergence?tree=t-map');
  const todo = page.getByTestId('todo');
  await expect(todo).toHaveText('待处理 2');
  await todo.click();
  await expect(page.getByTestId('origin-panel').getByTestId('probe')).toContainText('原点还有一个问题');
});

test('海报提交未返回时，连续点击只发起一次生成', async ({ page }) => {
  await installEmergenceFixture(page, { posterSubmitMs: 900 });
  await page.goto('/emergence?tree=t-map');
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/image-gen/runs')) requests.push(r.url());
  });
  await page.locator(`${id('work-node')}[data-kind="poster"]`).first().click();
  const draw = page.getByTestId('poster-draw');
  await expect(draw).toBeEnabled();
  await draw.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(draw).toBeDisabled({ timeout: 500 });
  await expect(page.getByTestId('poster-preview')).toBeVisible({ timeout: 15000 });
  expect(requests).toHaveLength(1);
});

test('生成海报时刷新，重开后跟进原任务直至显示图片', async ({ page }) => {
  await installEmergenceFixture(page, { posterDrawMs: 6000 });
  await page.goto('/emergence?tree=t-map');
  const poster = page.locator(`${id('work-node')}[data-kind="poster"]`).first();
  const requests: string[] = [];
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().includes('/image-gen/runs')) requests.push(r.url());
  });
  await poster.click();
  await Promise.all([
    page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('/image-gen/runs')),
    page.getByTestId('poster-draw').click(),
  ]);
  await page.reload();
  await poster.click();
  await expect(page.getByTestId('poster-drawing')).toContainText('正在画', { timeout: 3000 });
  await expect(page.getByTestId('poster-draw')).toBeDisabled();
  await expect(page.getByTestId('poster-preview')).toBeVisible({ timeout: 15000 });
  expect(requests).toHaveLength(1);
});

test('海报自适应模型可以生成，请求省略尺寸字段和尺寸标记', async ({ page }) => {
  await installEmergenceFixture(page, { posterAdaptive: true });
  await page.goto('/emergence?tree=t-map');
  await page.locator(`${id('work-node')}[data-kind="poster"]`).first().click();
  await expect(page.getByTestId('poster-size')).toHaveCount(0);
  const draw = page.getByTestId('poster-draw');
  await expect(draw).toBeEnabled();
  await expect(page.getByTestId('poster-sheet').getByText('自适应', { exact: true })).toBeVisible();
  const requestPromise = page.waitForRequest((r) => r.method() === 'POST' && r.url().includes('/image-gen/runs'));
  await draw.click();
  const body = (await requestPromise).postDataJSON();
  expect(body).not.toHaveProperty('size');
  expect(body.userMessageContent).toEqual(body.prompt);
  await expect(page.getByTestId('poster-preview')).toBeVisible({ timeout: 15000 });
});

test('放开了想先问一句往哪放开：写了就带上，不写照旧', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  await installEmergenceFixture(page);
  await page.goto('/emergence?tree=t-map');
  const sent: Record<string, unknown>[] = [];
  page.on('request', (r) => { if (r.method() === 'POST' && /\/trees\/[^/]+\/runs$/.test(r.url())) sent.push(r.postDataJSON()); });
  await page.locator(id('mix-dream')).click();
  await expect(page.locator(id('dream-ask'))).toBeVisible();
  await expect(page.locator(id('dream-wish'))).toBeFocused();
  await expect(page.locator(id('dream-go'))).toHaveText(/开始想/);
  await page.locator(id('dream-wish')).fill('门店里的大屏');
  await expect(page.locator(id('dream-go'))).toHaveText(/往这边想/);
  await page.keyboard.press('Enter');
  await expect(page.locator(id('dream-ask'))).toHaveCount(0);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ kind: 'dream', prompt: '门店里的大屏' });
  await page.locator(id('mix-dream')).click();
  await page.locator(id('dream-go')).click();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]).toMatchObject({ kind: 'dream' }); expect(sent[1]).not.toHaveProperty('prompt');
});

for (const [name, viewport] of [
  ['桌面', { width: 1440, height: 900 }],
  ['手机', { width: 390, height: 844 }],
] as const) {
  test.describe(name + '最近涌现', () => {
    const mobile = name === '手机';
    test.use({ viewport, hasTouch: mobile, isMobile: mobile, contextOptions: { reducedMotion: 'reduce' } });

    test('纯聊天保留原问题，画布封面展开方向，作品显示在封面下方', async ({ page }) => {
      await installEmergenceFixture(page);
      await home(page);
      const recent = page.getByRole('region', { name: '最近涌现' });
      const chat = recent.locator('[data-session="t-talk"]');
      const session = recent.locator('[data-session="t-map"]');
      const cover = session.getByTestId('recent-canvas');
      await expect(chat.getByTestId('recent-question')).toContainText('两篇文章哪里矛盾？');
      await expect(chat.getByTestId('recent-question')).not.toContainText('你能再举个例子吗？');
      const screenshot = cover.locator('img');
      await expect(screenshot).toHaveAttribute('alt', '画布方向依次为 问人数的选择器、选完直接给客服看、把差别写成一句话、客服用的两问一答、不用选的套餐', { timeout: 15000 });
      const image = await screenshot.evaluate(async (img: HTMLImageElement) => {
        await img.decode();
        const response = await fetch(img.src);
        const blob = await response.blob();
        return { w: img.naturalWidth, h: img.naturalHeight, type: blob.type, bytes: blob.size };
      });
      expect(image).toMatchObject({ w: 1280, h: 800, type: 'image/webp' });
      expect(image.bytes).toBeGreaterThan(5000);
      await expect(cover.locator('iframe')).toHaveCount(0);
      const works = session.locator('.emw-recent-works');
      await expect(works).toHaveText('网页、海报、方案、知识库条目');
      if (mobile) {
        const strip = recent.locator('.emw-history');
        expect(await strip.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
        await session.scrollIntoViewIfNeeded();
      }
      const coverBox = (await cover.boundingBox())!;
      const worksBox = (await works.boundingBox())!;
      expect(worksBox.y).toBeGreaterThan(coverBox.y + coverBox.height);
      const remove = session.locator('xpath=..').getByRole('button', { name: /^删除/ });
      const removeBox = (await remove.boundingBox())!;
      expect(removeBox.y, '删除不压在缩略图上').toBeGreaterThanOrEqual(coverBox.y + coverBox.height);
      if (mobile) await session.tap();
      else await session.click();
      await expect(page.getByTestId('emergence-workbench')).toHaveAttribute('data-session-id', 't-map');
      if (mobile) {
        await page.getByTestId('mix-dream').tap();
        await expect(page.getByTestId('dream-go')).toHaveText(/开始想/);
      }
    });

    test('删除第二张后第五张补位，第一张的截图仍然可见', async ({ page }) => {
      await installEmergenceFixture(page);
      const items = Array.from({ length: 5 }, (_, i) => ({
        id: `t-map-${i}`, title: `画布 ${i}`, directions: 3, nodeCount: 6, quote: '', works: [], updatedAt: '2026-12-04T00:00:00Z',
      }));
      await page.route(url => url.pathname === '/api/emergence/trees', route => route.fulfill({
        status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: { items, total: items.length }, error: null }),
      }));
      await home(page);
      const recent = page.getByRole('region', { name: '最近涌现' });
      const images = recent.getByTestId('recent-canvas').locator('img');
      await expect(images).toHaveCount(4, { timeout: 20000 });
      const first = await images.first().getAttribute('src');
      const second = recent.locator('[data-session="t-map-1"]');
      if (!mobile) await second.hover();
      await second.locator('..').getByRole('button', { name: /^删除 / }).click();
      await page.getByRole('button', { name: '删除', exact: true }).click();
      await expect(recent.locator('[data-session="t-map-4"] img')).toBeVisible({ timeout: 10000 });
      await expect(images).toHaveCount(4);
      await expect(recent.locator('[data-session="t-map-0"] img')).toHaveAttribute('src', first!);
    });

    test('取消保留会话，确认删除后刷新仍不显示', async ({ page }) => {
      await installEmergenceFixture(page);
      await home(page);
      const recent = page.getByRole('region', { name: '最近涌现' });
      const card = recent.locator('[data-session="t-talk"]');
      const remove = card.locator('..').getByRole('button', { name: /^删除 / });
      const deletes: string[] = [];
      page.on('request', (request) => {
        if (request.method() === 'DELETE' && request.url().endsWith('/trees/t-talk')) deletes.push(request.url());
      });
      if (!mobile) await card.hover();
      await remove.click();
      const cancel = page.getByRole('button', { name: '留着', exact: true });
      await cancel.click();
      await expect(card).toBeVisible();
      expect(deletes).toHaveLength(0);
      await remove.click();
      await page.getByRole('button', { name: '删除', exact: true }).click();
      await expect(card).toHaveCount(0);
      expect(deletes).toHaveLength(1);
      await page.reload();
      await expect(recent.getByTestId('history-item').first()).toBeVisible();
      await expect(card).toHaveCount(0);
    });
  });
}
