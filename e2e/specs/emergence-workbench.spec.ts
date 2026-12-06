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
const home = async (page: Page) => { await page.goto('/emergence'); await page.locator(id('launch')).waitFor(); await page.waitForTimeout(600); };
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

    test('点过「播放动效」就整页照常动，字飞到句子站着的地方', async ({ page }) => {
      await home(page);
      await expect(page.locator('body')).toHaveAttribute('data-emw-motion', 'still');
      await page.locator(id('play-motion')).click();
      await expect(page.locator('body')).toHaveAttribute('data-emw-motion', 'on');
      await expect(page.locator(`${id('hero-fx')}[data-ready]:not([data-still])`)).toBeAttached({ timeout: 20_000 });
      await page.locator(id('launch')).click();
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
      await page.locator(id('launch')).click();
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
    await page.locator(id('launch')).click();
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

test.describe('画布', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  for (const tree of ['t-map', 't-big']) test(`${tree}：点哪条，哪条连外圈和行星整个露出来，不压在浮着的东西下面`, async ({ page }) => {
    await installEmergenceFixture(page);
    await page.goto(`/emergence?tree=${tree}`);
    /* 进来默认是分栏，整棵树的图在「全貌」 */
    await page.getByRole('group', { name: '方向的看法' }).getByRole('button', { name: '全貌' }).click();
    await page.locator('.react-flow__node-emergence').first().waitFor();
    await page.waitForTimeout(900);
    const nodes = await page.locator('.react-flow__node-emergence').evaluateAll((list) => list.map((n) => (n as HTMLElement).dataset.id!)), bad: string[] = [];
    for (const node of nodes) {
      await page.locator(`.react-flow__node[data-id="${node}"]`).evaluate((n) => (n as HTMLElement).click());
      await expect(page.locator(`.react-flow__node[data-id="${node}"] > [data-selected]`)).toBeAttached();
      await page.waitForTimeout(700);
      bad.push(...await page.evaluate((n) => {
        const pane = document.querySelector('.react-flow')!.getBoundingClientRect(), el = document.querySelector<HTMLElement>(`.react-flow__node[data-id="${n}"] > *`)!, r = el.getBoundingClientRect(), ring = 3 * r.width / el.offsetWidth;
        const face = el.querySelector(':scope > .emw-planet')?.getBoundingClientRect(), a = { l: r.left - ring, r: r.right + ring, t: Math.min(r.top - ring, face?.top ?? Infinity), b: r.bottom + ring };
        const out = Object.entries({ 左: pane.left - a.l, 右: a.r - pane.right, 上: pane.top - a.t, 下: a.b - pane.bottom }).filter(([, v]) => v > 0.5).map(([side, v]) => `${n} 出${side}边 ${Math.round(v)}`);
        for (const [what, css] of [['操作条', '.emw-bar > div'], ['说明', '.emw-tree'], ['小地图', '.emw-mini'], ['整理', '.emw-zoom']]) {
          const q = document.querySelector(css)?.getBoundingClientRect();
          if (q?.width && Math.min(a.r, q.right) - Math.max(a.l, q.left) > 0.5 && Math.min(a.b, q.bottom) - Math.max(a.t, q.top) > 0.5) out.push(`${n} 被${what}压住`);
        }
        return out;
      }, node));
    }
    expect(nodes.length).toBeGreaterThan(7);
    expect(bad).toEqual([]);
  });
});

test.describe('分栏', () => {
  test.use({ viewport: { width: 1280, height: 800 } });
  test('一路往下点，每一层都一样宽、字完整；点路径退回去', async ({ page }) => {
    await installEmergenceFixture(page);
    await page.goto('/emergence?tree=t-deep');
    const cols = page.locator('.emw-drill .emw-col');
    await expect(cols.first()).toBeVisible({ timeout: 20_000 });
    /* 每次点最右一列的第一条，直到最右一列是空的（还没往下想） */
    for (let depth = 0; depth < 12; depth++) {
      const next = cols.last().locator('[data-testid=direction-card]:not([data-ghost]) .emw-cc-open').first();
      if (!await next.count()) break;
      const before = await cols.count();
      await next.click();
      await expect(cols).toHaveCount(before + 1);
    }
    await expect(cols.last().locator('[data-testid=explore-here]')).toBeVisible();
    const deep = await cols.count();
    expect(deep, '七层都排开，最右是第七层下面还没想的那一层').toBe(8);
    const widths = await cols.evaluateAll((list) => list.map((c) => Math.round(c.getBoundingClientRect().width)));
    expect(new Set(widths).size, `每层一样宽：${widths.join(',')}`).toBe(1);
    const clipped = await page.locator('.emw-drill .emw-cc-open > :is(h3, p)').evaluateAll((list) => list.filter((e) => e.scrollHeight > e.clientHeight + 1 || e.scrollWidth > e.clientWidth + 1).map((e) => e.textContent));
    expect(clipped, '卡里没有被截断的字').toEqual([]);
    /* 最右一列滑到了眼前 */
    const lastBox = await cols.last().boundingBox(), pane = await page.locator('.emw-cols').boundingBox();
    expect(lastBox!.x + lastBox!.width).toBeLessThanOrEqual(pane!.x + pane!.width + 1);
    await page.locator('.emw-path > span').first().locator('button').click();
    await expect(cols).toHaveCount(2);
  });
});

const threeSources = async (page: Page) => {
  await page.locator(id('open-picker')).click();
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
