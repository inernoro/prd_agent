import { describe, expect, it, vi } from 'vitest';
import { detailCard, detailEntityKeyFromLocation, fallbackSurfaceIdFromEntityKey, historyMotion, isConsoleHref, isSameDocumentFragment, setLastReturnedSurfaceCard, waitForReturnCard } from '../../web/src/components/layout/RouteMotion.js';
import { CardVisits } from '../../web/src/components/layout/CardVisit.js';
import { cardWindow, surfaceCamera, SURFACE_MOTION } from '../../web/src/lib/surfaceMotion.js';
import { investigationPrompt } from '../../web/src/pages/status/MonitorSampleEvidence.js';
import type { UptimeTargetSummary } from '../../web/src/lib/monitorCenter.js';
describe('共享镜头与调查事实', () => {
  it('同一任务的多个日程卡片使用各自的历史来源，详情关闭只返回发起的那个列表', () => {
    const entries = new Map([
      ['first', { key: 'week', url: '/tasks?view=week', cardId: 'job:42:agenda:100:run' }],
      ['second', { key: 'next-week', url: '/tasks?view=week', cardId: 'job:42:agenda:200:run' }],
      ['dialog', { key: 'overview', url: '/planning', cardId: 'planning:trunk:decision', dialog: true }],
    ]);
    expect(historyMotion(entries, 'first', 'week')).toEqual({ cardId: 'job:42:agenda:100:run', reverse: true });
    expect(historyMotion(entries, 'next-week', 'second')).toEqual({ cardId: 'job:42:agenda:200:run', reverse: false });
    expect(historyMotion(entries, 'first', 'next-week')).toBeNull();
    expect(historyMotion(entries, 'dialog', 'overview')).toEqual({ cardId: 'planning:trunk:decision', reverse: true });
  });
  it('首帧只有列表骨架时短暂等待原卡片，超时和连续导航都会解除监听', () => {
    vi.useFakeTimers();
    let notify: (() => void) | undefined;
    vi.stubGlobal('MutationObserver', class {
      constructor(callback: () => void) { notify = callback; }
      observe() {}
      disconnect() { notify = undefined; }
    });
    try {
      const skip = vi.fn(), root = {} as Node;
      let visible = false;
      waitForReturnCard(root, () => visible, skip);
      notify?.();
      expect(notify).toBeDefined();
      visible = true;
      notify?.();
      expect(notify).toBeUndefined();
      waitForReturnCard(root, () => false, skip)();
      vi.advanceTimersByTime(300);
      expect(skip).not.toHaveBeenCalled();
      waitForReturnCard(root, () => false, skip);
      vi.advanceTimersByTime(300);
      expect(skip).toHaveBeenCalledTimes(1);
      expect(notify).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });
  it('只复用从卡片离开的那次访问，快速前进后退不会取错列表，缓存有上限', () => {
    const visits = new CardVisits(), slot = Symbol(), scope = { user: { id: 'one' } };
    const original = visits.enter();
    original.current.set(slot, { scope, value: 'pinned' });
    visits.leave('first', original);
    original.current.clear();
    expect(visits.enter().previous).toBeUndefined();
    expect(visits.enter('other').previous).toBeUndefined();
    expect(new CardVisits().enter('first').previous).toBeUndefined();
    expect(visits.enter('first').previous?.get(slot)?.value).toBe('pinned');
    expect(visits.enter('first').previous).toBeUndefined();
    for (let i = 0; i < 5; i++) {
      const page = visits.enter();
      page.current.set(slot, { scope, value: i });
      visits.leave(String(i), page);
    }
    expect(visits.enter('0').previous).toBeUndefined();
    expect(visits.enter('4').previous?.get(slot)?.value).toBe(4);
  });
  it('同一条历史路径双向关联，同 URL 的新访问和跨层跳转不复用旧卡片', () => {
    const visits = new Map([
      ['map', { key: 'projects', url: '/project-list', cardId: 'project:map' }],
      ['imp', { key: 'other-list', url: '/project-list', cardId: 'project:imp' }],
    ]);
    expect(historyMotion(visits, 'projects', 'map')).toEqual({ cardId: 'project:map', reverse: false });
    expect(historyMotion(visits, 'map', 'projects')).toEqual({ cardId: 'project:map', reverse: true });
    expect(historyMotion(visits, 'map', 'other-list')).toBeNull();
    expect(historyMotion(visits, 'imp', 'projects')).toBeNull();
  });
  it('侧栏、移动菜单、普通链接和无来源刷新都不能触发卡片过渡', () => {
    const card = { closest: (selector: string) => selector === '.cds-main' ? {} : null };
    const source = (rail: boolean, linked: boolean) => ({
      closest: (selector: string) => selector.includes('.cds-rail') ? rail && {} : linked ? card : null,
    }) as unknown as Element;
    expect(detailCard(null)).toBeNull();
    expect(detailCard(source(true, true))).toBeNull();
    expect(detailCard(source(false, false))).toBeNull();
    expect(detailCard(source(false, true))).toBe(card);
  });
  it('详情从原卡片实际边界展开，扣除左栏顶栏，宽高比不一致时不拉伸', () => {
    const area = { x: 72, y: 60, w: 1000, h: 800 };
    const card = { x: 172, y: 260, w: 250, h: 120 };
    expect(cardWindow(card, area)).toEqual({
      transform: 'translate(100px,160px) scale(0.25)',
      clipPath: 'inset(160px 0px round 56px)',
    });
    expect(cardWindow({ ...card, w: 0 }, area)).toBeUndefined();
    expect(cardWindow(card, { ...area, h: 0 })).toBeUndefined();
  });
  it('同页锚点保留原生滚动，跨页、查询条件变化和外站不冒充同一文档', () => {
    const here = 'https://console.invalid/status/project-a?view=detail#checks';
    for (const href of ['#delivery', '#', '/status/project-a?view=detail#inspections']) expect(isSameDocumentFragment(href, here)).toBe(true);
    for (const href of ['/status/project-b#checks', '/status/project-a?view=other#checks', 'https://external.invalid/status/project-a?view=detail#checks', '/status/project-a?view=detail']) expect(isSameDocumentFragment(href, here)).toBe(false);
  });
  it('沿用原稿几何，在视口内居中连续缩放，最大放大2.2而无垂直回弹', () => {
    const pose = surfaceCamera({ x: 200, y: 100, w: 200, h: 100 }, 1000, 500);
    expect(pose.zoom).toBe('translate(-360px,-180px) scale(2.2)');
    expect(pose.collapsed).toBe('translate(200px,100px) scale(0.2)');
    expect(SURFACE_MOTION).toMatchObject({ enter: 520, exit: 460 });
  });
  it('无效来源尺寸不产生Infinity或NaN', () => {
    expect(JSON.stringify(surfaceCamera({ x: 0, y: 0, w: 0, h: 0 }, 1000, 500))).not.toMatch(/Infinity|NaN/);
  });
  it('调查提示词含实例、环境与真实保留窗口，不复制秘密或伪造旧请求', () => {
    const target = { id: 'id', name: '订单检查', environmentLabel: '预发', intervalSeconds: 300, observeMode: 'active', probeUrl: 'https://secret.example/?token=do-not-copy' } as UptimeTargetSummary;
    const prompt = investigationPrompt(target, [{ t: 1_800_000_000_000, up: false, ms: 10, code: 200, exchange: { request: { method: 'GET', url: 'secret-url' }, note: 'not copied' } }], 'https://cds.example');
    expect(prompt).toContain('https://cds.example'); expect(prompt).toContain('预发'); expect(prompt).toContain('HTTP 200');
    expect(prompt).toContain('不代表固定20分钟'); expect(prompt).toContain('不可推测'); expect(prompt).not.toMatch(/do-not-copy|secret-url/);
  });
  it('已登记控制台路由可连续进入，登录、API、外站与未知入口保留原生行为', () => {
    expect(isConsoleHref('/branches/project-a')).toBe(true); expect(isConsoleHref('/cds-settings#activity')).toBe(true);
    for (const href of ['/login', '/api/healthz', 'https://external.example/status', '//external-example/status'.replace('-', '.'), '/unknown-route']) expect(isConsoleHref(href)).toBe(false);
  });

  it('设计稿与草稿详情返回识别稳定实体卡片，支持子页签切换或刷新后仍精准落回原卡片并记录微标记', () => {
    expect(detailEntityKeyFromLocation('/design', '?project=prd-agent&design=DSN-123&tab=accept')).toBe('design:DSN-123');
    expect(detailEntityKeyFromLocation('/design', '?project=prd-agent&board=BRD-9F2A&mode=present')).toBe('board:BRD-9F2A');
    expect(detailEntityKeyFromLocation('/design', '?project=prd-agent&brief=KEY-1')).toBe('brief:KEY-1');
    expect(detailEntityKeyFromLocation('/design', '?project=prd-agent')).toBeUndefined();
    expect(detailEntityKeyFromLocation('/design', '?project=prd-agent&view=folders')).toBeUndefined();
    expect(fallbackSurfaceIdFromEntityKey('board:BRD-9F2A')).toBe('board:BRD-9F2A');
    expect(fallbackSurfaceIdFromEntityKey('design:DSN-123')).toBe('design:DSN-123');
    expect(fallbackSurfaceIdFromEntityKey('framework:FW-CDS-UI')).toBeUndefined();
    setLastReturnedSurfaceCard('board:BRD-9F2A');
    setLastReturnedSurfaceCard(null);
  });
});
