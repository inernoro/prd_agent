/**
 * filterPageTips / matchPageGuide 页面限定护栏。
 *
 * 根因(用户 2026-06-04 二次反馈「当前页面出现了其他页面的教程」):
 *   filterPageTips 旧实现里 `if (t.isTargeted) return true;` 把**被投递过**的 tip 无条件纳入,
 *   导致 /web-pages、/settings 等别页教程在每个页面的「本页教程」面板里冒出来。
 *   修复:被投递的 tip 若带 actionUrl,与普通教程一样按页面限定;仅无 actionUrl 的纯个人消息才不限页面。
 */
import { describe, expect, it } from 'vitest';
import type { DailyTip } from '@/services/real/dailyTips';
import { filterPageTips, handoffArrival, matchPageGuide, isUpdateTip, isUpdateReminderTip, isEmergenceLiveRoom, pickAutoOpenUpdateTip } from '../pageGuideMatch';

it('仅涌现会场和扫码参与期间暂停引导，回首页或普通树时恢复', () => {
  expect(isEmergenceLiveRoom('/emergence', '?join=room')).toBe(true);
  expect(isEmergenceLiveRoom('/emergence', '?mode=qr&live=room')).toBe(true);
  expect(isEmergenceLiveRoom('/emergence', '?tree=main')).toBe(false);
  expect(isEmergenceLiveRoom('/emergence', '')).toBe(false);
  expect(isEmergenceLiveRoom('/emergence', '?live=')).toBe(false);
  expect(isEmergenceLiveRoom('/other', '?join=room')).toBe(false);
});

const NONE = new Set<string>();

function tip(partial: Partial<DailyTip> & { id: string; actionUrl: string }): DailyTip {
  return {
    kind: 'card',
    title: partial.id,
    ...partial,
  } as DailyTip;
}

describe('从涌现交过来时不自动弹引导', () => {
  it('编号被页面读掉以后仍然算，离开这一页才作废；直接进来不受影响', () => {
    expect(handoffArrival(null, '/web-pages', '')).toBeNull();
    const at = handoffArrival(null, '/web-pages', '?emergenceWork=w1');
    expect(at).toBe('/web-pages');
    expect(handoffArrival(at, '/web-pages', '')).toBe('/web-pages');
    expect(handoffArrival(at, '/document-store', '')).toBeNull();
    expect(handoffArrival(null, '/document-store', '?store=s&entry=e&emergenceWork=w2')).toBe('/document-store');
  });
});

describe('filterPageTips —— 被投递(isTargeted)的页面教程必须按页面限定', () => {
  // 复刻截图场景:两条被投递的别页教程
  const navOrder = tip({
    id: 'nav-order-customize',
    sourceId: 'nav-order-customize',
    actionUrl: '/settings?tab=nav-order',
    isTargeted: true,
    autoAction: { steps: [{ selector: '#a', title: 's' }] },
  });
  const webObservability = tip({
    id: 'web-observability',
    sourceId: 'web-observability-update-2026w22',
    actionUrl: '/web-pages',
    isTargeted: true,
    autoAction: { steps: [{ selector: '#b', title: 's' }] },
  });
  const all = [navOrder, webObservability];

  it('在不相干页面(/document-store)不出现任何别页教程', () => {
    const got = filterPageTips(all, NONE, '/document-store', '');
    expect(got.map((t) => t.id)).toEqual([]);
  });

  it('网页托管教程只在 /web-pages 出现', () => {
    expect(filterPageTips(all, NONE, '/web-pages', '').map((t) => t.id)).toEqual([
      'web-observability',
    ]);
  });

  it('导航排序教程只在 /settings?tab=nav-order 出现(query 必须匹配)', () => {
    expect(filterPageTips(all, NONE, '/settings', '?tab=nav-order').map((t) => t.id)).toEqual([
      'nav-order-customize',
    ]);
    // 同 /settings 但不同 tab → 不出现(否则 account/skin tab 也弹导航排序教程)
    expect(filterPageTips(all, NONE, '/settings', '?tab=account').map((t) => t.id)).toEqual([]);
  });

  it('无 actionUrl 的被投递个人消息(如「为你修复」通知)不限页面,任意页保留', () => {
    const personal = tip({ id: 'fix-notice', actionUrl: '', isTargeted: true });
    expect(filterPageTips([personal], NONE, '/anything', '').map((t) => t.id)).toEqual([
      'fix-notice',
    ]);
  });

  it('已 dismiss 的被投递 tip 不再出现', () => {
    expect(filterPageTips(all, new Set(['web-observability']), '/web-pages', '')).toEqual([]);
  });
});

describe('pickAutoOpenUpdateTip —— 抽屉自动弹出严格按页(用户 2026-06-11 规则:推送只跟页面走)', () => {
  const pageGuide = tip({
    id: 'webpages-page-guide',
    sourceId: 'webpages-page-guide',
    automatic: 'onboarding',
    actionUrl: '/web-pages',
  });
  const updateTip = tip({
    id: 'web-update',
    sourceId: 'webpages-update-2026w24',
    automatic: 'update',
    actionUrl: '/web-pages',
  });
  const taskTip = tip({
    id: 'defect-full-flow',
    sourceId: 'defect-full-flow',
    actionUrl: '/defect-agent',
  });
  const NO_OPENED = new Set<string>();

  it('无教程页面(pageTips 为空)恒不弹 —— 根治「无教程页弹出全部教程」', () => {
    // 复刻 bug 场景:全量 tips 里有被 Track 埋点污染成 isTargeted 的别页教程
    const polluted = [{ ...updateTip, isTargeted: true }, { ...pageGuide, isTargeted: true }];
    const pageTips = filterPageTips(polluted, NONE, '/document-store', '');
    expect(pageTips).toEqual([]); // 别页教程不属于本页
    expect(pickAutoOpenUpdateTip(pageTips, NO_OPENED)).toBeNull(); // → 绝不自动弹
  });

  it('本页有未学会的更新教程(*-update-*) → 弹', () => {
    const pageTips = filterPageTips([updateTip, pageGuide], NONE, '/web-pages', '');
    expect(pickAutoOpenUpdateTip(pageTips, NO_OPENED)?.id).toBe('web-update');
  });

  it('保留教程的手动入口，只有服务端推荐的更新才弹出', () => {
    const manual = { ...updateTip, automatic: null };
    expect(filterPageTips([manual], NONE, '/web-pages')).toEqual([manual]);
    expect(pickAutoOpenUpdateTip([manual], NO_OPENED)).toBeNull();
    const newTask = { ...taskTip, automatic: 'update' as const };
    expect(pickAutoOpenUpdateTip([newTask], NO_OPENED)).toBe(newTask);
  });

  it('更新教程已学会 → 不弹', () => {
    const learned = { ...updateTip, learned: true };
    expect(pickAutoOpenUpdateTip([learned], NO_OPENED)).toBeNull();
  });

  it('本 session 已自动弹过(按 id 记忆) → 不再弹', () => {
    expect(pickAutoOpenUpdateTip([updateTip], new Set(['web-update']))).toBeNull();
  });

  it('page-guide / 普通任务教程不触发抽屉自动弹(新人路径走 Spotlight,任务教程走手动入口)', () => {
    expect(pickAutoOpenUpdateTip([pageGuide, taskTip], NO_OPENED)).toBeNull();
  });

  it('isTargeted 不再参与自动弹出决策(Track 埋点污染防护)', () => {
    const pollutedTask = { ...taskTip, isTargeted: true };
    expect(pickAutoOpenUpdateTip([pollutedTask], NO_OPENED)).toBeNull();
  });

  it('isUpdateTip:sourceId 带 -update- 或 sourceType=feature-release 才算更新教程', () => {
    expect(isUpdateTip(updateTip)).toBe(true);
    expect(isUpdateTip(tip({ id: 'x', actionUrl: '/a', sourceType: 'feature-release' }))).toBe(true);
    expect(isUpdateTip(pageGuide)).toBe(false);
    expect(isUpdateTip(taskTip)).toBe(false);
  });
});

describe('isUpdateReminderTip / 轻微提醒更新走 Spotlight 气泡而非抽屉', () => {
  const reminder = tip({
    id: 'visual-paste',
    sourceId: 'visual-agent-paste-update-reminder',
    automatic: 'update',
    actionUrl: '/visual-agent',
    targetSelector: '[data-tour-id=visual-image-btn]',
  });
  const weeklyUpdate = tip({
    id: 'web-update',
    sourceId: 'webpages-update-2026w24',
    automatic: 'update',
    actionUrl: '/web-pages',
  });

  it('isUpdateReminderTip:仅 sourceId 含 -update-reminder 命中', () => {
    expect(isUpdateReminderTip(reminder)).toBe(true);
    expect(isUpdateReminderTip(weeklyUpdate)).toBe(false);
  });

  it('reminder 仍算 isUpdateTip(归类为更新),但被排除出抽屉自动展开(避免与气泡双弹)', () => {
    expect(isUpdateTip(reminder)).toBe(true);
    const pageTips = filterPageTips([reminder], NONE, '/visual-agent', '');
    expect(pageTips.map((t) => t.id)).toEqual(['visual-paste']); // 仍属本页教程,出现在列表/入口
    expect(pickAutoOpenUpdateTip(pageTips, new Set<string>())).toBeNull(); // 但抽屉路径不自动弹它
  });

  it('普通周更新教程不受影响,仍走抽屉自动展开', () => {
    const pageTips = filterPageTips([weeklyUpdate], NONE, '/web-pages', '');
    expect(pickAutoOpenUpdateTip(pageTips, new Set<string>())?.id).toBe('web-update');
  });
});

describe('matchPageGuide —— 仅本页未走完的 *-page-guide 才算「有教程」', () => {
  const guide = tip({
    id: 'webpages-page-guide',
    sourceId: 'webpages-page-guide',
    automatic: 'onboarding',
    actionUrl: '/web-pages',
    autoAction: { steps: [{ selector: '#a', title: 's' }] },
  });

  it('本页(/web-pages)命中', () => {
    expect(matchPageGuide([guide], NONE, '/web-pages', '')?.id).toBe('webpages-page-guide');
  });

  it('老用户仍可手动打开入门教程', () => {
    const manual = { ...guide, automatic: null };
    expect(matchPageGuide([manual], NONE, '/web-pages')).toBeNull();
    expect(filterPageTips([manual], NONE, '/web-pages')).toEqual([manual]);
  });

  it('别页(/literary-agent)不命中', () => {
    expect(matchPageGuide([guide], NONE, '/literary-agent', '')).toBeNull();
  });

  it('已学会(learned)不再算未走完', () => {
    const learned = { ...guide, learned: true };
    expect(matchPageGuide([learned], NONE, '/web-pages', '')).toBeNull();
  });

  it('actionUrl 带 hash 时仍按页面匹配,用于同路由内重置页面状态', () => {
    const docGuide = tip({
      id: 'document-store-page-guide',
      sourceId: 'document-store-page-guide',
      automatic: 'onboarding',
      actionUrl: '/document-store#guide-list',
      autoAction: { steps: [{ selector: '#a', title: 's' }] },
    });
    expect(filterPageTips([docGuide], NONE, '/document-store', '').map((t) => t.id)).toEqual([
      'document-store-page-guide',
    ]);
    expect(matchPageGuide([docGuide], NONE, '/document-store', '')?.id).toBe('document-store-page-guide');
  });
});
