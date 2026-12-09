/**
 * 涌现的全部画面，走到选中、打开、拖动这些状态再查。用固定数据，不连后端。
 *   node e2e/edge-audit.mjs --page http://127.0.0.1:8000/emergence --screens e2e/edge-audit-emergence.mjs --scope ".emw, [role=dialog], [data-edge-scope]" --out <目录>
 * EDGE_ONLY=首页,讨论 只跑名字里带这些词的几屏。
 */
import { installEmergenceFixture } from './fixtures/emergence.mjs';

/** 一屏没走完就记下来，接着走别的，最后一起报 */
const only = process.env.EDGE_ONLY?.split(',');
export async function screens({ page, check: audit, phone, url }) {
  const t = (id) => page.locator(`[data-testid="${id}"]`), wait = (ms) => page.waitForTimeout(ms), tap = async (l) => { await l.first().scrollIntoViewIfNeeded().catch(() => {}); await l.first().click(); await wait(350); };
  const broken = [], group = async (name, fn) => {
    if (only && !only.some((w) => name.includes(w))) return;
    try { await fn((sub, o) => audit(sub ? `${name}，${sub}` : name, o)); } catch (error) { broken.push(`「${name}」${String(error.message).replace(/\s+/g, " ").slice(0, 160)}`); }
  };
  const go = async (path) => { await page.goto(new URL(path, url).href); await wait(1200); };
  const still = { states: ['静止'] };
  await installEmergenceFixture(page);

  await group('首页', async (check) => {
    await go('/emergence'); await t('launch').waitFor(); await wait(800);
    await check('没放材料');
    await t('question').fill('同事能不能一起改同一份稿子？'); await check('打了字'); await t('question').fill('');
    await page.locator('.emw-home').evaluate((e) => { e.scrollTop = e.scrollHeight; }); await wait(200); await check('滚到底', still);
  });
  await group('选材料弹窗', async (check) => {
    await go('/emergence'); await tap(t('open-picker')); await t('picker-entry').first().waitFor(); await tap(t('picker-entry')); await tap(t('picker-entry').nth(1)); await check('勾了两篇');
    await page.locator('[role=dialog] input').first().fill('套餐'); await wait(700); await check('查找', still); await page.locator('[role=dialog] input').first().fill(''); await wait(600);
    await tap(page.locator('[data-testid=picker-store]', { hasText: '产品资料' }).getByText(/整库/)); await tap(t('picker-apply')); await t('scope-material').nth(2).waitFor(); await wait(900);
    await group('首页', async () => { await audit('首页，放了三份'); await page.locator('.emw-scope').evaluate((e) => { e.scrollLeft = 9999; }); await audit('首页，材料行滑到头', still); });
    await tap(page.locator('.emw-chip button', { hasText: '产品访谈' })); await wait(500); await check('放好以后在首页看原文');
  });
  await group('讨论', async (check) => {
    await go('/emergence?tree=t-talk'); await t('answer-points').waitFor(); await check('');
    await tap(t('citation').first()); await t('point-quote').waitFor(); await check('就地看原文');
    await tap(t('read-context')); await t('source-reader').first().waitFor(); await check('看原文'); await page.keyboard.press('Escape'); if (!phone) await page.locator('[aria-label="关闭原文"]').click().catch(() => {});
  });
  await group('选择台', async (check) => {
    /* 只有一个输入框：拿一条要点填进去，右下角就是「用这句开始涌现」 */
    await go('/emergence?tree=t-talk'); await t('take-point').first().waitFor(); await tap(t('take-point').first()); await t('compose-launch').waitFor(); await check('拿一条要点涌现');
  });
  await group('汇聚', async (check) => { await go('/emergence?tree=t-run'); await t('gather-stage').waitFor(); await wait(1300); await check('', { states: ['静止', '悬停', '聚焦'] }); });

  const open = async (tree) => { await go(`/emergence?tree=${tree}`); await (phone ? t('direction-list') : t('direction-map')).waitFor(); await wait(1500); };
  const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
  /* 往下拆的卡很矮，点在卡里面的上半截 */
  const pick = async (id) => { const box = await node(id).boundingBox(); await node(id).click({ position: { x: box.width * 0.6, y: Math.min(60, box.height * 0.45) } }); await wait(900); };
  if (phone) await group('方向列表', async (check) => {
    await open('t-map'); await check('');
    for (const [i, name] of [[0, '第一条'], [1, '第二条']]) { await tap(t('direction-item').nth(i)); await t('direction-panel').waitFor(); await check(`打开${name}`); await page.locator('.emw-panel-body').evaluate((e) => { e.scrollTop = e.scrollHeight; }); await check(`${name}滚到底`, still); await page.locator('[aria-label="收起方向"]').click(); await wait(300); }
    await tap(t('open-sources')); await t('origin-panel').waitFor(); await tap(t('root-ref')); await check('目标面板，点中一段');
  });
  else {
    await group('方向画布', async (check) => {
      await open('t-map'); await check('静止');
      for (const [id, name] of [['a', '选中最左边的'], ['b', '选中中间的'], ['c', '选中右边的'], ['b2', '选中往下拆的'], ['join', '选中组合'], ['dream', '选中设想']]) {
        await page.keyboard.press('Escape'); await tap(t('tidy')); await wait(500); await pick(id); await check(name, id === 'a' || id === 'c' ? undefined : still);
      }
      await page.locator('.emw-panel-body').evaluate((e) => { e.scrollTop = e.scrollHeight; }); await check('右侧面板滚到底', still);
    });
    await group('操作条靠近四边', async (check) => {
      await open('t-map'); await node('a').click({ position: { x: 120, y: 60 } }); await wait(900);
      const pane = await page.locator('.react-flow__pane').boundingBox();
      for (const [name, dx, dy] of [['左', -1, 0], ['上', 0, -1], ['右', 1, 0], ['下', 0, 1]]) {
        const n = await node('a').boundingBox(), to = { x: dx < 0 ? pane.x + 4 : dx > 0 ? pane.x + pane.width - n.width - 4 : n.x, y: dy < 0 ? pane.y + 44 : dy > 0 ? pane.y + pane.height - 70 : n.y };
        await page.mouse.move(pane.x + pane.width / 2, pane.y + pane.height - 12); await page.mouse.wheel((n.x - to.x) / 0.8, (n.y - to.y) / 0.8); await wait(500); await check(`靠${name}边`, still);
      }
    });
    await group('论点', async (check) => {
      await open('t-map'); await check('论点栏', { states: ['静止', '悬停', '聚焦', '按下'] });
      const lens = t('lens').nth(1), from = await lens.boundingBox(), to = await node('b').boundingBox();
      await page.mouse.move(from.x + 24, from.y + 24); await page.mouse.down(); await page.mouse.move(from.x + 70, from.y + 60, { steps: 4 }); await page.mouse.move(to.x + 110, to.y + 80, { steps: 6 }); await wait(300); await check('拖到一条方向上', { states: ['静止'], keepMouse: true });
      await page.mouse.move(8, 400, { steps: 3 }); await page.mouse.up(); await page.keyboard.press('Escape'); await wait(300);
      await lens.click(); await wait(300); await node('b').hover({ position: { x: 80, y: 60 } }); await check('拿着一张，指着方向', { states: ['静止'], keepMouse: true }); await page.keyboard.press('Escape');
    });
    await group('精简卡', async (check) => {
      await open('t-big'); await check(''); await tap(t('tidy')); await wait(600); await check('整棵', still); await pick('r6'); await check('选中最右边的', still);
      for (let i = 0; i < 9; i++) await page.locator('[aria-label="放大"]').click(); await wait(400); await check('放到最大', still); for (let i = 0; i < 22; i++) await page.locator('[aria-label="缩小"]').click(); await wait(400); await check('缩到最小', still);
    });
    await group('太阳面板', async (check) => { await open('t-map'); await t('sun').click(); await t('origin-panel').waitFor(); await tap(t('root-ref')); await wait(400); await check('点中一段'); });
  }
  await group('找人试', async (check) => { await open('t-map'); if (phone) await tap(page.locator('[data-testid=list-work][data-kind=trial]')); else await page.locator('[data-testid=work-node][data-kind=trial]').click(); await t('trial').waitFor(); await wait(400); await check(''); });
  await group('导出', async (check) => { if (phone) return; await open('t-map'); await t('export').click(); await t('export-text').waitFor(); await check(''); });
  await group('历史', async (check) => {
    await go('/emergence'); await t('all-history').click(); await page.locator('[data-testid=history] [data-testid=history-item]').first().waitFor(); await wait(500); await check('');
    await page.locator('[data-testid=history] [aria-label^="删除"]').first().click(); await wait(500); await check('删除确认');
  });
  await group('放进论点', async (check) => { await open('t-map'); if (phone) { await tap(t('direction-item')); } await tap(t('lens-add')); await wait(500); await check(''); });
  await group('接手', async (check) => {
    for (const [name, path] of [['网页', '/web-pages?emergenceWork=w-web'], ['短片', '/quick-creation-agent?emergenceWork=w-video'], ['海报', '/visual-agent/ws?emergenceWork=w-poster'], ['方案', '/review-agent/submit?emergenceWork=w-plan']]) {
      await go(path); await wait(1800);
      const ours = ['.emw-handoff', '.emw-handoff-bar', '.emw-plan', '[data-testid=poster-handoff]', '[data-testid=plan-page]'].join(', ');
      if (!await page.locator(ours).count()) { broken.push(`「接手，${name}页」没有出现涌现带过去的部分`); continue; }
      await check(`${name}页`, { scope: ours });
      const trace = t('handoff-trace'); if (await trace.count() && await trace.first().isVisible()) { await trace.first().click(); await wait(700); await check(`${name}页，出处`, { scope: '[role=dialog]:has([data-testid=trace])' }); await page.keyboard.press('Escape'); }
    }
  });
  if (broken.length) throw new Error(broken.join('；'));
}
